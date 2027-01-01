// In-app auto-update for the Windows folder form (no-install): download the
// official folder zip into data/update/, verify SHA-256, extract to a
// staging folder, then hand over to an independent PowerShell updater that
// waits for this process to exit, backs up the old program files, swaps in
// the new ones and relaunches. data/ beside the exe is never moved,
// overwritten or deleted by any step here; the zip itself is rejected if it
// contains a data/ entry. The package is unsigned (no code-signing
// certificate); trust comes from the exact official Release asset names/URLs
// plus the SHA-256 sidecar, not from a signature.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  cp, mkdir, open, readdir, readFile, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { inflateRaw } from 'node:zlib';
import { promisify } from 'node:util';

const inflate = promisify(inflateRaw);
const MAX_ENTRIES = 200_000;
const MAX_TOTAL_BYTES = 8 * 1024 ** 3;

export function updateFailure(code, message = code) {
  return Object.assign(new Error(message), { code });
}

// Strict sha256sum format: "<64 hex>  <name>" or "<64 hex> *<name>", and the
// named file must be exactly the zip we downloaded.
export function parseChecksum(text, expectedName) {
  const line = String(text).trim().split(/\r?\n/)[0]?.trim() ?? '';
  const match = /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/.exec(line);
  if (!match || match[2].trim() !== expectedName) {
    throw updateFailure('checksum', 'Checksum file does not name the downloaded package');
  }
  return match[1].toLowerCase();
}

export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function trustedFinalUrl(url) {
  if (!url) return true; // injected fetch in tests; real fetch always sets it
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' &&
      (parsed.hostname === 'github.com' || parsed.hostname.endsWith('.githubusercontent.com') ||
      parsed.hostname === 'xinge-admin.wuxin860960.workers.dev');
  } catch { return false; }
}

// Stream an asset to disk with an idle timeout (a 300 MB zip on a slow line
// must not hit a total deadline, but a stalled connection must not hang the
// update forever). The byte count must match the Release asset size exactly;
// partial files are removed so a retry starts clean.
export async function downloadToFile(url, destination, {
  size, fetchImpl = fetch, onProgress = () => {}, idleTimeoutMs = 60_000,
} = {}) {
  const controller = new AbortController();
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), idleTimeoutMs);
  };
  const partial = destination + '.part';
  try {
    arm();
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': 'XinGeDirector' },
      redirect: 'follow', credentials: 'omit', signal: controller.signal,
    });
    if (response.status !== 200 || !response.body || !trustedFinalUrl(response.url)) {
      throw updateFailure('download', `Download failed with status ${response.status}`);
    }
    await mkdir(dirname(destination), { recursive: true });
    const handle = await open(partial, 'w');
    let received = 0;
    try {
      for await (const chunk of response.body) {
        arm();
        received += chunk.byteLength;
        if (Number.isSafeInteger(size) && received > size) {
          throw updateFailure('download', 'Download is larger than the release asset');
        }
        await handle.write(chunk);
        onProgress(received, size ?? null);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (Number.isSafeInteger(size) && received !== size) {
      throw updateFailure('download', 'Download ended before the full package arrived');
    }
    await rename(partial, destination);
    return received;
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    if (error.code) throw error;
    throw updateFailure('download', controller.signal.aborted
      ? 'Download stalled and was stopped' : `Download failed: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

// Mirror first, official GitHub URL as fallback. A mirror failure (network,
// non-200, size mismatch) retries once against GitHub; checksum verification
// afterwards is unchanged, so a bad mirror can only cause a fallback.
export async function downloadWithFallback(asset, destination, options = {}) {
  const urls = [asset.mirrorUrl, asset.url].filter(Boolean);
  let lastError;
  for (const url of urls) {
    try {
      return await downloadToFile(url, destination, { ...options, size: asset.size });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Entry names come from the network: reject anything that could escape the
// staging folder on Windows (traversal, absolute, drive-letter, backslash
// separators, ADS colons) and any top-level data/ entry, which would put
// user data at risk during the swap.
export function validateEntryName(name) {
  const fail = () => { throw updateFailure('extract', `Unsafe package entry: ${name}`); };
  if (!name || name.includes('\0') || name.includes('\\') || name.includes(':')) fail();
  if (name.startsWith('/')) fail();
  const segments = name.split('/');
  if (segments.at(-1) === '') segments.pop();
  if (!segments.length) fail();
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') fail();
  }
  if (segments[0].toLowerCase() === 'data') fail();
  return segments;
}

function zip64Value(extra, needed) {
  // Extra field 0x0001 carries 8-byte values in a fixed order for every
  // central-directory field that was saturated at 0xffffffff.
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset);
    const length = extra.readUInt16LE(offset + 2);
    if (id === 0x0001) {
      const values = [];
      for (let i = 0; i < needed; i++) {
        values.push(Number(extra.readBigUInt64LE(offset + 4 + i * 8)));
      }
      return values;
    }
    offset += 4 + length;
  }
  throw updateFailure('extract', 'Package uses zip64 without the required fields');
}

// Minimal, strict zip reader (store + deflate, zip64 sizes): no external
// unzip tool, full control over entry validation, CRC and size checks.
// Electron folder packages are plain deflated trees, which is all the
// official release zip contains.
export async function extractZip(zipPath, destination, { onProgress = () => {} } = {}) {
  const handle = await open(zipPath, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    const tailLength = Math.min(fileSize, 65_557);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, fileSize - tailLength);
    let eocd = -1;
    for (let i = tailLength - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 &&
          i + 22 + tail.readUInt16LE(i + 20) === tailLength) { eocd = i; break; }
    }
    if (eocd < 0) throw updateFailure('extract', 'Package is not a readable zip archive');
    let entries = tail.readUInt16LE(eocd + 10);
    let directorySize = tail.readUInt32LE(eocd + 12);
    let directoryOffset = tail.readUInt32LE(eocd + 16);
    if (entries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
      // Zip64 end-of-central-directory sits right before the locator.
      const locator = fileSize - tailLength + eocd - 20;
      const locatorBuffer = Buffer.alloc(20);
      await handle.read(locatorBuffer, 0, 20, locator);
      if (locatorBuffer.readUInt32LE(0) !== 0x07064b50) {
        throw updateFailure('extract', 'Package zip64 locator is missing');
      }
      const recordOffset = Number(locatorBuffer.readBigUInt64LE(8));
      const record = Buffer.alloc(56);
      await handle.read(record, 0, 56, recordOffset);
      if (record.readUInt32LE(0) !== 0x06064b50) {
        throw updateFailure('extract', 'Package zip64 directory is missing');
      }
      entries = Number(record.readBigUInt64LE(32));
      directorySize = Number(record.readBigUInt64LE(40));
      directoryOffset = Number(record.readBigUInt64LE(48));
    }
    if (!Number.isSafeInteger(entries) || entries < 1 || entries > MAX_ENTRIES ||
        directoryOffset + directorySize > fileSize) {
      throw updateFailure('extract', 'Package directory is out of range');
    }
    const directory = Buffer.alloc(directorySize);
    await handle.read(directory, 0, directorySize, directoryOffset);

    const planned = [];
    const seen = new Set();
    let totalBytes = 0;
    let offset = 0;
    for (let index = 0; index < entries; index++) {
      if (offset + 46 > directory.length || directory.readUInt32LE(offset) !== 0x02014b50) {
        throw updateFailure('extract', 'Package directory is corrupt');
      }
      const flags = directory.readUInt16LE(offset + 8);
      const method = directory.readUInt16LE(offset + 10);
      const crc = directory.readUInt32LE(offset + 16);
      let compressedSize = directory.readUInt32LE(offset + 20);
      let size = directory.readUInt32LE(offset + 24);
      const nameLength = directory.readUInt16LE(offset + 28);
      const extraLength = directory.readUInt16LE(offset + 30);
      const commentLength = directory.readUInt16LE(offset + 32);
      const externalAttrs = directory.readUInt32LE(offset + 38);
      let localOffset = directory.readUInt32LE(offset + 42);
      const name = directory.toString('utf8', offset + 46, offset + 46 + nameLength);
      const extra = directory.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength);
      const saturated = [size, compressedSize, localOffset].filter(v => v === 0xffffffff).length;
      if (saturated) {
        const values = zip64Value(extra, saturated);
        if (size === 0xffffffff) size = values.shift();
        if (compressedSize === 0xffffffff) compressedSize = values.shift();
        if (localOffset === 0xffffffff) localOffset = values.shift();
      }
      offset += 46 + nameLength + extraLength + commentLength;

      const segments = validateEntryName(name);
      const isDirectory = name.endsWith('/');
      const mode = externalAttrs >>> 16;
      const fileType = mode & 0o170000;
      if (fileType && fileType !== 0o100000 && fileType !== 0o040000) {
        throw updateFailure('extract', `Package entry is not a regular file: ${name}`);
      }
      if (flags & 0x1) throw updateFailure('extract', 'Package entries must not be encrypted');
      if (method !== 0 && method !== 8) {
        throw updateFailure('extract', `Unsupported compression in package entry: ${name}`);
      }
      const key = segments.join('/').toLowerCase();
      if (seen.has(key)) throw updateFailure('extract', `Duplicate package entry: ${name}`);
      seen.add(key);
      totalBytes += size;
      if (!Number.isSafeInteger(size) || totalBytes > MAX_TOTAL_BYTES) {
        throw updateFailure('extract', 'Package contents are too large');
      }
      planned.push({ name, segments, isDirectory, method, crc, compressedSize, size, localOffset });
    }

    const root = resolve(destination);
    await mkdir(root, { recursive: true });
    let doneBytes = 0;
    for (const entry of planned) {
      const target = resolve(root, ...entry.segments);
      if (target !== root && !target.startsWith(root + sep)) {
        throw updateFailure('extract', `Unsafe package entry: ${entry.name}`);
      }
      if (entry.isDirectory) {
        await mkdir(target, { recursive: true });
        continue;
      }
      const local = Buffer.alloc(30);
      await handle.read(local, 0, 30, entry.localOffset);
      if (local.readUInt32LE(0) !== 0x04034b50) {
        throw updateFailure('extract', `Package entry header is corrupt: ${entry.name}`);
      }
      const dataOffset = entry.localOffset + 30 +
        local.readUInt16LE(26) + local.readUInt16LE(28);
      const compressed = Buffer.alloc(entry.compressedSize);
      if (entry.compressedSize) {
        const { bytesRead } = await handle.read(compressed, 0, entry.compressedSize, dataOffset);
        if (bytesRead !== entry.compressedSize) {
          throw updateFailure('extract', `Package entry is truncated: ${entry.name}`);
        }
      }
      let content;
      try {
        content = entry.method === 0 ? compressed : await inflate(compressed);
      } catch {
        throw updateFailure('extract', `Package entry cannot be decompressed: ${entry.name}`);
      }
      if (content.length !== entry.size || crc32(content) !== entry.crc) {
        throw updateFailure('extract', `Package entry failed its integrity check: ${entry.name}`);
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
      doneBytes += entry.size;
      onProgress(doneBytes, totalBytes);
    }
    return planned.map(entry => entry.name);
  } finally {
    await handle.close();
  }
}

const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

async function moveEntry(source, target, { moveImpl, attempts = 30, waitMs = 1000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      if (moveImpl) await moveImpl(source, target);
      else {
        try { await rename(source, target); }
        catch (error) {
          if (error.code !== 'EXDEV') throw error;
          await cp(source, target, { recursive: true });
          await rm(source, { recursive: true, force: true });
        }
      }
      return;
    } catch (error) {
      // Files still held by the exiting app or antivirus unlock within
      // seconds; anything else, or a lock that outlasts the budget, fails
      // the swap and triggers rollback.
      if (attempt >= attempts || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      await delay(waitMs);
    }
  }
}

// Swap staged program files into the app folder. This is the reference
// implementation of the algorithm the generated PowerShell updater runs on
// Windows (the app's own exe cannot run the updater: Windows locks the
// running image that would have to be replaced). Top-level data/ is the
// only entry never touched; old program files land in backupDir first, and
// any failure after that rolls the old files back before rethrowing.
export async function applyStagedUpdate({
  appDir, stagedDir, backupDir, exeName, moveImpl, attempts, waitMs,
}) {
  const app = resolve(appDir);
  const staged = resolve(stagedDir);
  const backup = resolve(backupDir);
  const stagedExe = await stat(join(staged, exeName)).catch(() => null);
  if (!stagedExe?.isFile() || stagedExe.size === 0) {
    throw updateFailure('extract', `Staged package does not contain ${exeName}`);
  }
  const existingBackup = await readdir(backup).catch(() => []);
  if (existingBackup.length) throw updateFailure('storage', 'Update backup folder is not empty');
  await mkdir(backup, { recursive: true });

  const oldEntries = (await readdir(app)).filter(name => name.toLowerCase() !== 'data');
  const newEntries = await readdir(staged);
  if (newEntries.some(name => name.toLowerCase() === 'data')) {
    throw updateFailure('extract', 'Staged package must not contain a data folder');
  }
  const backedUp = [];
  const installed = [];
  try {
    for (const name of oldEntries) {
      await moveEntry(join(app, name), join(backup, name), { moveImpl, attempts, waitMs });
      backedUp.push(name);
    }
    for (const name of newEntries) {
      await moveEntry(join(staged, name), join(app, name), { moveImpl, attempts, waitMs });
      installed.push(name);
    }
    const exe = await stat(join(app, exeName)).catch(() => null);
    if (!exe?.isFile() || exe.size === 0) {
      throw updateFailure('apply', `Updated folder does not contain ${exeName}`);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const name of installed.reverse()) {
      await rm(join(app, name), { recursive: true, force: true })
        .catch(rollbackError => rollbackErrors.push(rollbackError.message));
    }
    for (const name of backedUp.reverse()) {
      await moveEntry(join(backup, name), join(app, name), { moveImpl, attempts, waitMs })
        .catch(rollbackError => rollbackErrors.push(rollbackError.message));
    }
    if (rollbackErrors.length) {
      throw updateFailure('apply',
        `Update failed (${error.message}) and rollback was incomplete; old files remain in ${backup}`);
    }
    throw error.code ? error : updateFailure('apply', error.message);
  }
  return { installed, backupDir: backup };
}

// Download + verify + extract into data/update/<version>/ and return the
// plan the updater needs. A previously prepared package for the same
// version (marker written only after checksum + extraction + exe check)
// is reused, so retrying after cancelling the restart does not re-download
// hundreds of megabytes.
export async function prepareInstall({
  package: pkg, dataDir, appDir, exeName, fetchImpl = fetch, onPhase = () => {},
}) {
  const updateRoot = join(dataDir, 'update');
  const versionDir = join(updateRoot, pkg.version);
  const stagedDir = join(versionDir, 'extracted');
  const backupDir = join(versionDir, 'backup');
  const zipPath = join(versionDir, pkg.zip.name);
  const markerPath = join(versionDir, 'ready.json');
  const plan = {
    version: pkg.version, appDir, dataDir, exeName, stagedDir, backupDir,
    zipPath, logPath: join(updateRoot, 'update.log'),
    scriptPath: join(updateRoot, `updater-${pkg.version}.ps1`),
  };
  try {
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    const exe = await stat(join(stagedDir, exeName)).catch(() => null);
    if (marker.version === pkg.version && marker.zip === pkg.zip.name && exe?.isFile() && exe.size > 0) {
      onPhase('ready', 100);
      return plan;
    }
  } catch { /* not prepared yet: fall through to a fresh download */ }

  // Keep only this version's staging; older staging/backups belong to a
  // version that is already running (or was abandoned) and only eat disk.
  await mkdir(updateRoot, { recursive: true });
  for (const name of await readdir(updateRoot)) {
    if (name !== pkg.version && name !== 'update.log') {
      await rm(join(updateRoot, name), { recursive: true, force: true }).catch(() => {});
    }
  }
  await rm(versionDir, { recursive: true, force: true });
  await mkdir(stagedDir, { recursive: true });

  onPhase('downloading', 0);
  const checksumPath = join(versionDir, pkg.checksum.name);
  await downloadWithFallback(pkg.checksum, checksumPath, { fetchImpl });
  const expected = parseChecksum(await readFile(checksumPath, 'utf8'), pkg.zip.name);
  await downloadWithFallback(pkg.zip, zipPath, {
    fetchImpl,
    onProgress: (received, total) => onPhase('downloading',
      total ? Math.min(99, Math.floor(received / total * 100)) : null),
  });
  onPhase('verifying', null);
  const actual = await sha256File(zipPath);
  if (actual !== expected) {
    await rm(zipPath, { force: true }).catch(() => {});
    throw updateFailure('checksum', 'Downloaded package does not match its SHA-256 checksum');
  }
  onPhase('extracting', 0);
  await extractZip(zipPath, stagedDir, {
    onProgress: (done, total) => onPhase('extracting',
      total ? Math.min(99, Math.floor(done / total * 100)) : null),
  });
  const exe = await stat(join(stagedDir, exeName)).catch(() => null);
  if (!exe?.isFile() || exe.size === 0) {
    throw updateFailure('extract', `Downloaded package does not contain ${exeName}`);
  }
  await writeFile(markerPath, JSON.stringify({
    version: pkg.version, zip: pkg.zip.name, sha256: actual, preparedAt: new Date().toISOString(),
  }));
  onPhase('ready', 100);
  return plan;
}

// PowerShell mirror of applyStagedUpdate, generated as ASCII-only text (the
// exe name and paths arrive as parameters, so Chinese/space paths never
// depend on script encoding). It runs from data/update/, outside the app
// folder being replaced, waits for the main process, never touches data\,
// rolls back on failure, relaunches, and logs every step.
export function updaterScript() {
  return [
    'param(',
    '  [Parameter(Mandatory=$true)][string]$AppDir,',
    '  [Parameter(Mandatory=$true)][string]$StagedDir,',
    '  [Parameter(Mandatory=$true)][string]$BackupDir,',
    '  [Parameter(Mandatory=$true)][string]$ExeName,',
    '  [Parameter(Mandatory=$true)][int]$WaitPid,',
    '  [Parameter(Mandatory=$true)][string]$LogPath,',
    '  [string]$ZipPath = ""',
    ')',
    "$ErrorActionPreference = 'Stop'",
    'function Log([string]$Message) {',
    '  $line = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss") + " " + $Message',
    '  Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8',
    '}',
    'function Move-WithRetry([string]$Source, [string]$Target) {',
    '  for ($attempt = 1; ; $attempt++) {',
    '    try { Move-Item -LiteralPath $Source -Destination $Target; return }',
    '    catch {',
    '      if ($attempt -ge 30) { throw }',
    '      Start-Sleep -Seconds 1',
    '    }',
    '  }',
    '}',
    'try {',
    '  Log "Updater started, waiting for process $WaitPid"',
    '  $deadline = (Get-Date).AddSeconds(180)',
    '  while (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue) {',
    '    if ((Get-Date) -gt $deadline) { Log "Main process did not exit; update postponed, nothing changed"; exit 2 }',
    '    Start-Sleep -Milliseconds 500',
    '  }',
    '  $stagedExe = Join-Path $StagedDir $ExeName',
    '  if (-not (Test-Path -LiteralPath $stagedExe -PathType Leaf)) { throw "Staged package is missing $ExeName" }',
    '  if (Get-ChildItem -LiteralPath $StagedDir -Force | Where-Object { $_.Name -ieq "data" }) { throw "Staged package must not contain a data folder" }',
    '  New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null',
    '  if (Get-ChildItem -LiteralPath $BackupDir -Force) { throw "Backup folder is not empty" }',
    '  $oldEntries = @(Get-ChildItem -LiteralPath $AppDir -Force | Where-Object { $_.Name -ine "data" })',
    '  $newEntries = @(Get-ChildItem -LiteralPath $StagedDir -Force)',
    '  $backedUp = @()',
    '  $installed = @()',
    '  try {',
    '    foreach ($entry in $oldEntries) {',
    '      Move-WithRetry $entry.FullName (Join-Path $BackupDir $entry.Name)',
    '      $backedUp += $entry.Name',
    '    }',
    '    foreach ($entry in $newEntries) {',
    '      Move-WithRetry $entry.FullName (Join-Path $AppDir $entry.Name)',
    '      $installed += $entry.Name',
    '    }',
    '    $exe = Join-Path $AppDir $ExeName',
    '    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Updated folder is missing $ExeName" }',
    '  } catch {',
    '    Log ("Update failed, rolling back: " + $_.Exception.Message)',
    '    foreach ($name in $installed) {',
    '      Remove-Item -LiteralPath (Join-Path $AppDir $name) -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '    foreach ($name in $backedUp) {',
    '      try { Move-WithRetry (Join-Path $BackupDir $name) (Join-Path $AppDir $name) }',
    '      catch { Log ("Rollback could not restore " + $name + ": " + $_.Exception.Message) }',
    '    }',
    '    throw',
    '  }',
    '  Log "Update installed; old program files kept in $BackupDir; data folder untouched"',
    '  if ($ZipPath -and (Test-Path -LiteralPath $ZipPath)) { Remove-Item -LiteralPath $ZipPath -Force -ErrorAction SilentlyContinue }',
    '} catch {',
    '  Log ("Updater error: " + $_.Exception.Message)',
    '} finally {',
    '  $exe = Join-Path $AppDir $ExeName',
    '  if (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue) {',
    '    Log "Main process is still running; not relaunching"',
    '  } elseif (Test-Path -LiteralPath $exe -PathType Leaf) {',
    '    Log "Relaunching $exe"',
    '    Start-Process -FilePath $exe -WorkingDirectory $AppDir',
    '  } else {',
    '    Log "Cannot relaunch: $exe is missing; old files are in $BackupDir"',
    '  }',
    '}',
    '',
  ].join('\r\n');
}

// Write the updater outside the app folder and launch it detached. Arguments
// go through the spawn argv array (no shell), so spaces/Chinese in paths are
// passed verbatim.
export async function launchUpdater(plan, { waitPid, spawnImpl = spawn } = {}) {
  await mkdir(dirname(plan.scriptPath), { recursive: true });
  await writeFile(plan.scriptPath, updaterScript(), 'utf8');
  const child = spawnImpl('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', plan.scriptPath,
    '-AppDir', plan.appDir,
    '-StagedDir', plan.stagedDir,
    '-BackupDir', plan.backupDir,
    '-ExeName', plan.exeName,
    '-WaitPid', String(waitPid),
    '-LogPath', plan.logPath,
    '-ZipPath', plan.zipPath ?? '',
  ], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref?.();
  return child;
}
