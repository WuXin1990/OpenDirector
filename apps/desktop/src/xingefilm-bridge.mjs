import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inflateRaw } from 'node:zlib';
import { promisify } from 'node:util';

const inflate = promisify(inflateRaw);

export const MAX_FILM_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_FILM_ZIP_ENTRIES = 10_000;
export const MAX_FILM_UNCOMPRESSED_BYTES = 8 * 1024 * 1024 * 1024;

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Folder-safe project title: no separators, Windows-illegal characters or trailing dots. */
export function sanitizeProjectTitle(title) {
  const cleaned = String(title ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  const limited = Array.from(cleaned).slice(0, 64).join('').replace(/[. ]+$/g, '');
  return limited || 'timeline';
}

function stamp(date) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function filmProjectDirName(title, date = new Date()) {
  return `${sanitizeProjectTitle(title)}-${stamp(date)}`;
}

/** Agreed launch link with 心哥成片台; the token is verified against exchange/open-request.json. */
export function buildFilmOpenUrl(projectPath, token) {
  return `xingefilm://open?project=${encodeURIComponent(projectPath)}&token=${encodeURIComponent(token)}`;
}

function validateEntryPath(name) {
  if (!name || name.includes('\\') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    throw new Error(`Unsafe zip entry path: ${name}`);
  }
  const segments = name.split('/');
  const body = name.endsWith('/') ? segments.slice(0, -1) : segments;
  if (!body.length || body.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Unsafe zip entry path: ${name}`);
  }
}

/**
 * Parse the central directory of a zip produced by the timeline exporter.
 * Only store (0) and deflate (8) entries are accepted; anything else,
 * encrypted, symlinked, duplicated or path-escaping is rejected before
 * a single byte is written to disk.
 */
export function parseFilmZip(buffer) {
  if (buffer.length < 22) throw new Error('Film package is not a zip file');
  let eocd = -1;
  const scanStart = Math.max(0, buffer.length - (22 + 0xffff));
  for (let offset = buffer.length - 22; offset >= scanStart; offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50 &&
        offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('Film package is not a zip file');
  const count = buffer.readUInt16LE(eocd + 10);
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error('ZIP64 film packages are not supported');
  }
  if (!count || count > MAX_FILM_ZIP_ENTRIES) {
    throw new Error(`Film package entry count out of range: ${count}`);
  }
  if (directoryOffset + directorySize > eocd) throw new Error('Film package directory is corrupt');

  const entries = [];
  const seen = new Set();
  let totalUncompressed = 0;
  let offset = directoryOffset;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > eocd || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Film package directory is corrupt');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const externalAttributes = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > eocd) {
      throw new Error('Film package directory is corrupt');
    }
    let name;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(nameStart, nameEnd));
    } catch {
      throw new Error('Film package entry name is not valid UTF-8');
    }
    validateEntryPath(name);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate zip entry: ${name}`);
    seen.add(key);
    if (flags & 1) throw new Error(`Encrypted zip entry is not supported: ${name}`);
    if (method !== 0 && method !== 8) {
      throw new Error(`Unsupported zip compression method ${method}: ${name}`);
    }
    const unixMode = (externalAttributes >>> 16) & 0o170000;
    if (unixMode === 0o120000) throw new Error(`Symlink zip entry is not supported: ${name}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('ZIP64 film packages are not supported');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_FILM_UNCOMPRESSED_BYTES) {
      throw new Error('Film package uncompressed size exceeds the limit');
    }
    entries.push({ name, method, crc, compressedSize, uncompressedSize, localOffset,
      directory: name.endsWith('/') });
    offset = nameEnd + extraLength + commentLength;
  }
  return entries;
}

async function entryData(buffer, entry) {
  const offset = entry.localOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) {
    throw new Error(`Film package entry is corrupt: ${entry.name}`);
  }
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) throw new Error(`Film package entry is corrupt: ${entry.name}`);
  const compressed = buffer.subarray(dataStart, dataEnd);
  let data;
  if (entry.method === 0) {
    data = Buffer.from(compressed);
  } else {
    try {
      data = await inflate(compressed, { maxOutputLength: entry.uncompressedSize });
    } catch (error) {
      throw new Error(`Film package entry cannot be inflated: ${entry.name} (${error.message})`);
    }
  }
  if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc) {
    throw new Error(`Film package entry failed its integrity check: ${entry.name}`);
  }
  return data;
}

export async function extractFilmZip(buffer, destination) {
  const entries = parseFilmZip(buffer);
  for (const entry of entries) {
    const target = join(destination, ...entry.name.split('/').filter(Boolean));
    if (entry.directory) {
      await mkdir(target, { recursive: true });
      continue;
    }
    const data = await entryData(buffer, entry);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data, { flag: 'wx' });
  }
  return entries;
}

async function requireFile(path, label) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new Error(`Film package is missing ${label}`);
}

/**
 * Land the exported package under <baseDir>/<title>-<timestamp>/ (the shell
 * passes userData/film-projects so portable data stays beside the exe; the
 * legacy ~/XinGeFilm Projects default remains for tests/tools).
 * and ask 心哥成片台 to open it. The one-time token in
 * exchange/open-request.json proves the request came from this export.
 * If launching fails the unpacked project stays on disk and the error
 * names its path, so the user can open the folder manually.
 */
export async function landFilmProject(request, { homeDir, baseDir, now = new Date(), uuid = randomUUID }) {
  const title = request?.title;
  const zip = request?.zip;
  if (typeof title !== 'string' || title.length > 500) {
    throw new Error('Film package title is invalid');
  }
  const buffer = zip instanceof ArrayBuffer ? Buffer.from(zip)
    : ArrayBuffer.isView(zip) ? Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength)
    : null;
  if (!buffer || !buffer.length || buffer.length > MAX_FILM_ZIP_BYTES) {
    throw new Error('Film package size is out of range');
  }
  parseFilmZip(buffer);

  const base = baseDir ?? join(homeDir, 'XinGeFilm Projects');
  await mkdir(base, { recursive: true });
  const name = filmProjectDirName(title, now);
  let destination = join(base, name);
  for (let suffix = 2; ; suffix++) {
    try {
      await mkdir(destination);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      destination = join(base, `${name}-${suffix}`);
    }
  }

  try {
    await extractFilmZip(buffer, destination);
    await requireFile(join(destination, 'film.html'), 'film.html');
    await requireFile(join(destination, 'xinge-project.json'), 'xinge-project.json');
  } catch (error) {
    await rm(destination, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  const token = uuid();
  await mkdir(join(destination, 'exchange'), { recursive: true });
  await writeFile(join(destination, 'exchange', 'open-request.json'), JSON.stringify({
    format: 'xinge-bridge-open',
    version: 1,
    token,
    createdAt: now.toISOString(),
    source: '心哥导演台',
  }, null, 2) + '\n', { flag: 'wx' });

  return { path: destination, token };
}

export async function openInXinGeFilm(request, { homeDir, openExternal, now = new Date(), uuid = randomUUID }) {
  const { path: destination, token } = await landFilmProject(request, { homeDir, now, uuid });
  try {
    await openExternal(buildFilmOpenUrl(destination, token));
  } catch (error) {
    throw new Error(
      `XinGe Film Studio could not be opened (${error.message}); project saved at ${destination}`);
  }
  return { path: destination };
}


export const DIRECTOR_RETURN_PROTOCOL = 'xingedirector';
const RETURN_MAX_AGE_MS = 30 * 60 * 1000;
const RETURN_CLOCK_SKEW_MS = 5 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETURN_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);

function isAbsoluteProjectPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000 &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    (value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value));
}

/** Strict parse of xingedirector://return?project=<abs path>&token=<uuid>. */
export function parseDirectorReturnUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== `${DIRECTOR_RETURN_PROTOCOL}:` || url.hostname !== 'return' ||
      url.username || url.password || url.port || url.hash) return null;
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 2 || !keys.includes('project') || !keys.includes('token')) return null;
  const project = url.searchParams.get('project');
  const token = url.searchParams.get('token');
  if (!isAbsoluteProjectPath(project) || !UUID_RE.test(token ?? '')) return null;
  return { project, token };
}

export function directorReturnLinkFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  return argv.find(arg => typeof arg === 'string' &&
    arg.toLowerCase().startsWith(`${DIRECTOR_RETURN_PROTOCOL}://`)) ?? null;
}

async function readJsonFile(path, maxBytes, label) {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
    throw new Error(`Returned film ${label} is missing or invalid`);
  }
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(`Returned film ${label} is not valid JSON`);
  }
}

function validateReturnRelativeFile(file) {
  if (typeof file !== 'string' || !file || file.length > 1000 || file.includes('\\') ||
      file.startsWith('/') || /^[a-zA-Z]:/.test(file) || /[\u0000-\u001f\u007f]/.test(file)) {
    throw new Error('Returned film file path is invalid');
  }
  const segments = file.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('Returned film file path escapes the project');
  }
  const extension = extname(file).toLowerCase();
  if (!RETURN_EXTENSIONS.has(extension)) {
    throw new Error('Returned film file type is not supported');
  }
  return extension;
}

export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function insideDirectory(directory, target) {
  const rel = relative(directory, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Validate a one-time return request from 心哥成片台 and copy the film into
 * ~/XinGeDirector Returns/. Any mismatch rejects without copying: the link
 * alone is never trusted, because any web page can fire the protocol.
 */
export async function receiveReturnedFilm(url, { homeDir, baseDir, now = new Date(), uuid = randomUUID } = {}) {
  const link = parseDirectorReturnUrl(url);
  if (!link) throw new Error('Returned film link is invalid');
  if (!homeDir && !baseDir) throw new Error('Returned film destination is unavailable');

  const projectInfo = await lstat(link.project).catch(() => null);
  if (!projectInfo?.isDirectory()) throw new Error('Returned film project is missing');
  const project = await realpath(link.project);

  const manifest = await readJsonFile(join(project, 'xinge-project.json'), 1024 * 1024, 'project manifest');
  if (manifest?.format !== 'xinge-bridge') {
    throw new Error('Returned film project manifest is invalid');
  }

  const exchange = join(project, 'exchange');
  const requestPath = join(exchange, 'return-request.json');
  const request = await readJsonFile(requestPath, 64 * 1024, 'return request');
  if (request?.format !== 'xinge-bridge-return' || request.version !== 1 ||
      request.source !== '心哥成片台' || typeof request.token !== 'string' ||
      request.token.toLowerCase() !== link.token.toLowerCase()) {
    throw new Error('Returned film request does not match the link');
  }
  const createdAt = Date.parse(request.createdAt);
  const age = now.getTime() - createdAt;
  if (!Number.isFinite(createdAt) || age > RETURN_MAX_AGE_MS || age < -RETURN_CLOCK_SKEW_MS) {
    throw new Error('Returned film request has expired');
  }
  if (typeof request.title !== 'string' || request.title.length > 500 ||
      !Number.isSafeInteger(request.byteSize) || request.byteSize < 0 ||
      typeof request.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(request.sha256)) {
    throw new Error('Returned film request metadata is invalid');
  }
  const extension = validateReturnRelativeFile(request.file);
  const sourceCandidate = resolve(project, ...request.file.split('/'));
  if (!insideDirectory(project, sourceCandidate)) {
    throw new Error('Returned film file path escapes the project');
  }
  const sourceInfo = await lstat(sourceCandidate).catch(() => null);
  if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink()) {
    throw new Error('Returned film file is missing');
  }
  const source = await realpath(sourceCandidate);
  if (!insideDirectory(project, source)) {
    throw new Error('Returned film file path escapes the project');
  }
  if (sourceInfo.size !== request.byteSize) {
    throw new Error('Returned film size does not match the request');
  }
  const sha256 = await sha256File(source);
  if (sha256 !== request.sha256.toLowerCase()) {
    throw new Error('Returned film checksum does not match the request');
  }

  // Claim the one-time request before copying so a replayed link, including
  // a concurrent one, cannot receive the same film twice.
  const claimedPath = join(exchange, `return-request.json.returning-${uuid()}`);
  try {
    await rename(requestPath, claimedPath);
  } catch {
    throw new Error('Returned film request was already consumed');
  }

  const title = sanitizeProjectTitle(
    request.title.replace(/\.(?:mp4|mov|webm)$/i, '') || basename(request.file, extension));
  const base = baseDir ?? join(homeDir, 'XinGeDirector Returns');
  let destination;
  let receiptPath;
  try {
    await mkdir(base, { recursive: true });
    const stem = `${title}-${stamp(now)}`;
    for (let suffix = 1; ; suffix++) {
      const name = suffix === 1 ? stem : `${stem}-${suffix}`;
      destination = join(base, `${name}${extension}`);
      receiptPath = join(base, `${name}.return.json`);
      try {
        await copyFile(source, destination, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        throw error;
      }
      try {
        const copied = await lstat(destination);
        if (copied.size !== request.byteSize || await sha256File(destination) !== sha256) {
          throw new Error('Returned film copy failed its integrity check');
        }
        await writeFile(receiptPath, JSON.stringify({
          format: 'xinge-bridge-return-receipt',
          version: 1,
          title: request.title || title,
          sourceProject: project,
          sourceFile: request.file,
          path: destination,
          sha256,
          byteSize: request.byteSize,
          receivedAt: now.toISOString(),
        }, null, 2) + '\n', { flag: 'wx' });
        break;
      } catch (error) {
        await rm(destination, { force: true }).catch(() => {});
        if (error.code === 'EEXIST') continue;
        throw error;
      }
    }
  } catch (error) {
    await rename(claimedPath, requestPath).catch(() => {});
    throw error;
  }

  let consumedPath = join(exchange, 'return-request.json.returned');
  try {
    await rename(claimedPath, consumedPath);
  } catch {
    consumedPath = join(exchange, `return-request.json.returned-${uuid()}`);
    await rename(claimedPath, consumedPath).catch(() => {});
  }
  return {
    path: destination,
    receiptPath,
    title: request.title || title,
    byteSize: request.byteSize,
    sha256,
    sourceProject: project,
  };
}

/** Newest rendered film in a project folder (root or exports/), never a source asset. */
function latestFilmIn(dir, relativePrefix) {
  let best = null;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return null; }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(mp4|mov|webm)$/i.test(entry.name)) continue;
    const file = join(dir, entry.name);
    try {
      const info = statSync(file);
      if (!info.size) continue;
      if (!best || info.mtimeMs > best.mtimeMs) {
        best = { file, name: entry.name,
          relative: relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name,
          byteSize: info.size, mtimeMs: info.mtimeMs };
      }
    } catch { /* vanished meanwhile */ }
  }
  return best;
}

export function findLatestRenderedFilm(projectDir) {
  const candidates = [latestFilmIn(projectDir, ''), latestFilmIn(join(projectDir, 'exports'), 'exports')]
    .filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const best = candidates[0];
  return best ? { file: best.file, relative: best.relative, byteSize: best.byteSize } : null;
}

/**
 * Write the one-time return request for a rendered film inside a bridge
 * project and return the xingedirector:// link. 心哥成片台 (the separate
 * app) performs the same exchange when the user returns a film; the
 * director shell uses this in smoke to prove the receiving chain.
 */
export async function prepareFilmReturn(projectDir, { now = new Date(), uuid = randomUUID } = {}) {
  let title = projectDir.split(/[\\/]/).filter(Boolean).pop() || 'film';
  let manifest = null;
  try {
    const parsed = JSON.parse(readFileSync(join(projectDir, 'xinge-project.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') manifest = parsed;
    if (typeof manifest?.title === 'string' && manifest.title) title = manifest.title;
  } catch { /* no bridge manifest yet */ }
  const film = findLatestRenderedFilm(projectDir);
  if (!film) return null;
  if (manifest?.format !== 'xinge-bridge') {
    writeFileSync(join(projectDir, 'xinge-project.json'), JSON.stringify({
      ...(manifest ?? {}), format: 'xinge-bridge', version: 1, title,
    }, null, 2) + '\n');
  }
  const token = uuid();
  mkdirSync(join(projectDir, 'exchange'), { recursive: true });
  writeFileSync(join(projectDir, 'exchange', 'return-request.json'), JSON.stringify({
    format: 'xinge-bridge-return', version: 1, token,
    createdAt: now.toISOString(), source: '心哥成片台',
    file: film.relative, sha256: await sha256File(film.file),
    byteSize: film.byteSize, title,
  }, null, 2) + '\n');
  return `xingedirector://return?project=${encodeURIComponent(projectDir)}&token=${token}`;
}

// Minimal timeline-export package (film.html + assets/clip.mp4 +
// xinge-project.json + conversion report), store-only zip, mirroring
// exportTimelineFilmPackage's layout for the packaged smoke.
export function buildSmokeFilmPackage(clipBytes) {
  const entries = [
    ['film.html', Buffer.from([
      '<!doctype html>',
      '<html lang="zh-CN"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=320, height=180">',
      '<title>smoke-timeline</title></head>',
      '<body style="margin:0;background:#000;overflow:hidden">',
      '  <section title="smoke">',
      '    <video id="clip" src="assets/clip.mp4#t=0,1" at="0" title="clip"',
      '      style="left:0;top:0;width:320px;height:180px;object-fit:contain"></video>',
      '  </section>',
      '</body></html>',
      '',
    ].join('\n'), 'utf8')],
    ['assets/clip.mp4', clipBytes],
    ['xinge-project.json', Buffer.from(JSON.stringify({
      format: 'xinge-bridge', version: 1, title: 'smoke-timeline',
      fps: 30, width: 320, height: 180, duration: 1,
      assets: [{ path: 'assets/clip.mp4', kind: 'video',
        sha256: createHash('sha256').update(clipBytes).digest('hex'),
        byteSize: clipBytes.length }],
      clips: [{ clipId: 'clip', kind: 'video', at: 0, duration: 1,
        inPoint: 0, outPoint: 1, assetPath: 'assets/clip.mp4' }],
    }, null, 2) + '\n', 'utf8')],
    ['exchange/conversion-report.json', Buffer.from(JSON.stringify({
      format: 'xinge-conversion-report', version: 1,
      preserved: ['track-order-and-mute', 'clip-order-and-timeline-start'],
      downgraded: [], warnings: [],
    }, null, 2) + '\n', 'utf8')],
  ];
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, raw] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    const directory = Buffer.alloc(46 + nameBytes.length);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x0800, 8);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(raw.length, 20);
    directory.writeUInt32LE(raw.length, 24);
    directory.writeUInt16LE(nameBytes.length, 28);
    directory.writeUInt32LE(offset, 42);
    nameBytes.copy(directory, 46);
    parts.push(local, raw);
    central.push(directory);
    offset += local.length + raw.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}
