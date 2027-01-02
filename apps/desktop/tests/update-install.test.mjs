import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { deflateRawSync } from "node:zlib";
import { selectRelease } from "../src/update-feed.mjs";
import {
  applyStagedUpdate, crc32, downloadToFile, extractZip, launchUpdater,
  parseChecksum, prepareInstall, updaterScript, validateEntryName, withNoAsar,
} from "../src/update-install.mjs";
import { createUpdates } from "../src/updates.mjs";

const run = promisify(execFile);
const releases = "https://github.com/WuXin1990/OpenDirector/releases";
const EXE = "心哥导演台.exe";

// Minimal zip writer (store/deflate) so tests build real packages, including
// deliberately hostile entries, without external tools.
function makeZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const content = Buffer.from(entry.content ?? "", "utf8");
    const method = entry.method ?? (content.length > 8 ? 8 : 0);
    const compressed = method === 8 ? deflateRawSync(content) : content;
    const crc = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, compressed);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x800, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(content.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, eocd]);
}

function folderZip(version = "0.1.12") {
  return makeZip([
    { name: EXE, content: `new exe ${version} `.repeat(20) },
    { name: "resources/app.asar", content: "new asar ".repeat(50) },
    { name: "resources/runtime/bin/tool.exe", content: "tool ".repeat(20) },
    { name: "locales/zh-CN.pak", content: "locale" },
  ]);
}

function releaseEntry({ version = "0.1.12", zip = folderZip(version), exe = true, checksum = true, patch = {} } = {}) {
  const zipName = `XinGeDirector-windows-v${version}.zip`;
  const digest = createHash("sha256").update(zip).digest("hex");
  const checksumText = `${digest}  ${zipName}\n`;
  const assets = [];
  if (exe) {
    const name = `XinGeDirector-v${version}-win-x64-unsigned.exe`;
    assets.push({ name, state: "uploaded", size: 1234, browser_download_url: `${releases}/download/v${version}/${name}` });
  }
  assets.push({
    name: zipName, state: "uploaded", size: zip.length,
    browser_download_url: `${releases}/download/v${version}/${encodeURIComponent(zipName)}`,
  });
  if (checksum) {
    assets.push({
      name: `${zipName}.sha256`, state: "uploaded", size: Buffer.byteLength(checksumText),
      browser_download_url: `${releases}/download/v${version}/${encodeURIComponent(`${zipName}.sha256`)}`,
    });
  }
  return {
    entry: {
      tag_name: `v${version}`, draft: false, prerelease: false, body: "更新说明 notes",
      html_url: `${releases}/tag/v${version}`, assets, ...patch,
    },
    zip, zipName, digest, checksumText,
  };
}

const cacheOf = entries => [{ etag: null, next: false, entries }];

test("folder package selection requires exact names, URLs, checksum and a newer stable release", () => {
  const { entry, zipName } = releaseEntry();
  const offer = selectRelease(cacheOf([entry]), "0.1.11", "win32", "x64");
  assert.equal(offer.status, "available");
  assert.equal(offer.compatible, "0.1.12");
  assert.equal(offer.package.version, "0.1.12");
  assert.equal(offer.package.zip.name, zipName);
  assert.equal(offer.package.zip.url, `https://github.com/WuXin1990/OpenDirector/releases/download/v0.1.12/${zipName}`);
  assert.equal(offer.download, `https://api.xinge-studio.com/dl/director/v0.1.12/${zipName}`); // manual download via mirror
  assert.equal(offer.package.zip.mirrorUrl, offer.download);

  // No checksum sidecar: still notified via the legacy exe, never auto-installed.
  const noChecksum = selectRelease(cacheOf([releaseEntry({ checksum: false }).entry]), "0.1.11", "win32", "x64");
  assert.equal(noChecksum.status, "available");
  assert.equal(noChecksum.package, null);

  // Zip only (no legacy exe): offered, manual download falls back to the zip.
  const zipOnly = selectRelease(cacheOf([releaseEntry({ exe: false }).entry]), "0.1.11", "win32", "x64");
  assert.equal(zipOnly.status, "available");
  assert.equal(zipOnly.download, zipOnly.package.zip.mirrorUrl);

  // Draft / prerelease / same version / downgrade never offer a package.
  for (const patch of [{ draft: true }, { prerelease: true }]) {
    assert.throws(
      () => selectRelease(cacheOf([releaseEntry({ patch }).entry]), "0.1.11", "win32", "x64"),
      { code: "invalid" });
  }
  assert.equal(selectRelease(cacheOf([entry]), "0.1.12", "win32", "x64").package, null);
  assert.equal(selectRelease(cacheOf([entry]), "0.2.0", "win32", "x64").status, "current");

  // Tampered asset URL or name disqualifies the package (exe still offered).
  const tampered = releaseEntry().entry;
  tampered.assets[1] = { ...tampered.assets[1], browser_download_url: "https://evil.example/pkg.zip" };
  assert.equal(selectRelease(cacheOf([tampered]), "0.1.11", "win32", "x64").package, null);
  const renamed = releaseEntry().entry;
  renamed.assets[1] = { ...renamed.assets[1], name: "XinGeDirector-windows-v0.1.99.zip" };
  assert.equal(selectRelease(cacheOf([renamed]), "0.1.11", "win32", "x64").package, null);
});

test("checksum parsing is strict about digest and file name", () => {
  const digest = "a".repeat(64);
  assert.equal(parseChecksum(`${digest}  pkg.zip\n`, "pkg.zip"), digest);
  assert.equal(parseChecksum(`${digest.toUpperCase()} *pkg.zip`, "pkg.zip"), digest);
  for (const text of [`${digest}  other.zip`, "xyz  pkg.zip", `${digest}pkg.zip`, ""]) {
    assert.throws(() => parseChecksum(text, "pkg.zip"), { code: "checksum" });
  }
});

test("entry names reject traversal, absolute paths, backslashes and data/", () => {
  for (const name of ["../evil.exe", "a/../../evil", "/abs.exe", "C:/evil.exe", "a\\..\\evil",
    "data/secret.txt", "DATA/x", "a//b", "./x", "x:y"]) {
    assert.throws(() => validateEntryName(name), { code: "extract" }, name);
  }
  assert.deepEqual(validateEntryName("resources/runtime/工具.exe"), ["resources", "runtime", "工具.exe"]);
});

test("extractZip writes a valid package and rejects hostile or corrupt ones", async t => {
  const root = await mkdtemp(join(tmpdir(), "od-extract-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const good = join(root, "good.zip");
  await writeFile(good, folderZip());
  const dest = join(root, "out dir 中文");
  const names = await extractZip(good, dest);
  assert.ok(names.includes(EXE));
  assert.match(await readFile(join(dest, EXE), "utf8"), /new exe 0\.1\.12/);
  assert.equal(await readFile(join(dest, "locales/zh-CN.pak"), "utf8"), "locale");

  const hostile = [
    [{ name: "../evil.txt", content: "x" }],
    [{ name: "data/evil.txt", content: "x" }],
    [{ name: "link", content: "/etc/passwd", mode: 0o120777 }],
    [{ name: "dup.txt", content: "1" }, { name: "DUP.txt", content: "2" }],
    [{ name: EXE, content: "x", method: 99 }],
  ];
  for (const [index, entries] of hostile.entries()) {
    const path = join(root, `hostile-${index}.zip`);
    await writeFile(path, makeZip(entries));
    await assert.rejects(extractZip(path, join(root, `hostile-out-${index}`)), { code: "extract" });
  }
  assert.equal(await stat(join(root, "evil.txt")).catch(() => null), null);

  const corrupt = Buffer.from(folderZip());
  corrupt[60] ^= 0xff; // break the first entry's compressed data (CRC/deflate)
  const corruptPath = join(root, "corrupt.zip");
  await writeFile(corruptPath, corrupt);
  await assert.rejects(extractZip(corruptPath, join(root, "corrupt-out")), { code: "extract" });
});

test("downloadToFile enforces size, removes partials and reports progress", async t => {
  const root = await mkdtemp(join(tmpdir(), "od-download-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const payload = Buffer.alloc(100_000, 7);
  const progress = [];
  const ok = await downloadToFile("https://github.com/x/y.zip", join(root, "y.zip"), {
    size: payload.length,
    fetchImpl: async () => new Response(payload),
    onProgress: received => progress.push(received),
  });
  assert.equal(ok, payload.length);
  assert.equal(progress.at(-1), payload.length);

  await assert.rejects(downloadToFile("https://github.com/x/y.zip", join(root, "short.zip"), {
    size: payload.length + 1, fetchImpl: async () => new Response(payload),
  }), { code: "download" });
  assert.ok((await readdir(root)).includes("short.zip.part")); // kept for resume

  const interrupted = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(10));
      controller.error(new Error("connection reset"));
    },
  });
  await assert.rejects(downloadToFile("https://github.com/x/y.zip", join(root, "cut.zip"), {
    size: 100, fetchImpl: async () => new Response(interrupted),
  }), { code: "download" });
  assert.ok((await readdir(root)).includes("cut.zip.part")); // kept for resume

  await assert.rejects(downloadToFile("https://github.com/x/y.zip", join(root, "missing.zip"), {
    size: 1, fetchImpl: async () => new Response("no", { status: 404 }),
  }), { code: "download" });
});

test("downloadToFile chunks with Range, retries a failed chunk and resumes from .part", async t => {
  const root = await mkdtemp(join(tmpdir(), "od-chunk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const payload = Buffer.from(Array.from({ length: 2500 }, (_, i) => i % 251));
  const ranges = [];
  let failOnce = true;
  const rangeServer = async (url, options) => {
    const range = options.headers.Range;
    ranges.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = Number(match[1]); const end = Number(match[2]);
    if (start === 1000 && failOnce) { failOnce = false; return new Response("boom", { status: 500 }); }
    return new Response(payload.subarray(start, end + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${payload.length}` },
    });
  };
  const dest = join(root, "pkg.zip");
  const got = await downloadToFile("https://github.com/x/pkg.zip", dest, {
    size: payload.length, fetchImpl: rangeServer, chunkBytes: 1000, retryDelayMs: 0,
  });
  assert.equal(got, payload.length);
  assert.deepEqual(await readFile(dest), payload);
  assert.deepEqual(ranges, ["bytes=0-999", "bytes=1000-1999", "bytes=1000-1999", "bytes=2000-2499"]);

  // Resume: a .part with the first chunk already on disk is not re-fetched.
  const dest2 = join(root, "pkg2.zip");
  await writeFile(dest2 + ".part", payload.subarray(0, 1000));
  ranges.length = 0;
  await downloadToFile("https://github.com/x/pkg.zip", dest2, {
    size: payload.length, fetchImpl: rangeServer, chunkBytes: 1000, retryDelayMs: 0,
  });
  assert.deepEqual(await readFile(dest2), payload);
  assert.deepEqual(ranges, ["bytes=1000-1999", "bytes=2000-2499"]);

  // Server ignoring Range (200 whole body) still resumes by skipping bytes.
  const dest3 = join(root, "pkg3.zip");
  await writeFile(dest3 + ".part", payload.subarray(0, 1000));
  await downloadToFile("https://github.com/x/pkg.zip", dest3, {
    size: payload.length, chunkBytes: 1000, retryDelayMs: 0,
    fetchImpl: async () => new Response(payload),
  });
  assert.deepEqual(await readFile(dest3), payload);
});

async function fakeApp(t) {
  const root = await mkdtemp(join(tmpdir(), "心哥 更新 test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appDir = join(root, "心哥导演台 文件夹");
  const dataDir = join(appDir, "data");
  await mkdir(join(appDir, "resources"), { recursive: true });
  await mkdir(join(dataDir, "workspace"), { recursive: true });
  await writeFile(join(appDir, EXE), "old exe");
  await writeFile(join(appDir, "resources/app.asar"), "old asar");
  await writeFile(join(appDir, "old-only.txt"), "removed in new version");
  await writeFile(join(dataDir, "workspace/project.json"), '{"keep":true}');
  await writeFile(join(dataDir, "settings.json"), "user settings");
  return { root, appDir, dataDir };
}

function packageFor({ entry }) {
  const offer = selectRelease(cacheOf([entry]), "0.1.11", "win32", "x64");
  return offer.package;
}

function assetFetch({ entry, zip, checksumText }, { corruptZip = false } = {}) {
  const byUrl = new Map([
    [entry.assets.at(-2).browser_download_url, corruptZip ? Buffer.concat([zip, Buffer.from("x")]) : zip],
    [entry.assets.at(-1).browser_download_url, Buffer.from(checksumText)],
  ]);
  // Corrupt download must still match the declared size to reach checksum.
  if (corruptZip) {
    const broken = Buffer.from(zip);
    broken[40] ^= 0xff;
    byUrl.set(entry.assets.at(-2).browser_download_url, broken);
  }
  return async url => {
    const body = byUrl.get(String(url));
    return body ? new Response(body) : new Response("missing", { status: 404 });
  };
}

test("prepareInstall downloads, verifies, extracts into data/update and reuses staging", async t => {
  const { appDir, dataDir } = await fakeApp(t);
  const fixture = releaseEntry();
  const phases = [];
  const plan = await prepareInstall({
    package: packageFor(fixture), dataDir, appDir, exeName: EXE,
    fetchImpl: assetFetch(fixture), onPhase: phase => phases.push(phase),
  });
  assert.ok(phases.includes("downloading") && phases.includes("verifying") && phases.includes("extracting"));
  assert.match(await readFile(join(plan.stagedDir, EXE), "utf8"), /new exe/);
  assert.equal(await readFile(join(dataDir, "workspace/project.json"), "utf8"), '{"keep":true}');

  // Second run reuses the verified staging without any network.
  const again = await prepareInstall({
    package: packageFor(fixture), dataDir, appDir, exeName: EXE,
    fetchImpl: async () => { throw new Error("offline"); },
  });
  assert.equal(again.stagedDir, plan.stagedDir);
});

test("prepareInstall rejects a checksum mismatch and keeps the old version intact", async t => {
  const { appDir, dataDir } = await fakeApp(t);
  const fixture = releaseEntry();
  await assert.rejects(prepareInstall({
    package: packageFor(fixture), dataDir, appDir, exeName: EXE,
    fetchImpl: assetFetch(fixture, { corruptZip: true }),
  }), { code: "checksum" });
  assert.equal(await readFile(join(appDir, EXE), "utf8"), "old exe");
  assert.equal(await readFile(join(dataDir, "settings.json"), "utf8"), "user settings");
});

test("simulated old-to-new update preserves data, backs up old files, drops removed files", async t => {
  const { root, appDir, dataDir } = await fakeApp(t);
  const fixture = releaseEntry();
  const plan = await prepareInstall({
    package: packageFor(fixture), dataDir, appDir, exeName: EXE, fetchImpl: assetFetch(fixture),
  });
  // Run the swap from a separate process outside the app folder, like the
  // independent updater does after the main process exits.
  const runner = join(root, "run-updater.mjs");
  const moduleUrl = new URL("../src/update-install.mjs", import.meta.url).href;
  await writeFile(runner, `
    import { applyStagedUpdate } from ${JSON.stringify(moduleUrl)};
    const [appDir, stagedDir, backupDir, exeName] = process.argv.slice(2);
    await applyStagedUpdate({ appDir, stagedDir, backupDir, exeName });
  `);
  await run(process.execPath, [runner, appDir, plan.stagedDir, plan.backupDir, EXE]);
  assert.match(await readFile(join(appDir, EXE), "utf8"), /new exe 0\.1\.12/);
  assert.match(await readFile(join(appDir, "resources/app.asar"), "utf8"), /new asar/);
  assert.equal(await stat(join(appDir, "old-only.txt")).catch(() => null), null);
  assert.equal(await readFile(join(dataDir, "workspace/project.json"), "utf8"), '{"keep":true}');
  assert.equal(await readFile(join(dataDir, "settings.json"), "utf8"), "user settings");
  assert.equal(await readFile(join(plan.backupDir, EXE), "utf8"), "old exe");
  assert.equal(await readFile(join(plan.backupDir, "old-only.txt"), "utf8"), "removed in new version");
});

test("failed swap rolls the old program files back and never touches data", async t => {
  const { appDir, dataDir } = await fakeApp(t);
  const fixture = releaseEntry();
  const plan = await prepareInstall({
    package: packageFor(fixture), dataDir, appDir, exeName: EXE, fetchImpl: assetFetch(fixture),
  });
  let moves = 0;
  const { rename } = await import("node:fs/promises");
  await assert.rejects(applyStagedUpdate({
    appDir, stagedDir: plan.stagedDir, backupDir: plan.backupDir, exeName: EXE,
    attempts: 1,
    moveImpl: async (source, target) => {
      moves++;
      // Fail while installing the second new entry (after backup + 1 install).
      if (source.startsWith(plan.stagedDir) && moves > 5) {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      await rename(source, target);
    },
  }), { code: "ENOSPC" });
  assert.equal(await readFile(join(appDir, EXE), "utf8"), "old exe");
  assert.equal(await readFile(join(appDir, "resources/app.asar"), "utf8"), "old asar");
  assert.equal(await readFile(join(appDir, "old-only.txt"), "utf8"), "removed in new version");
  assert.equal(await readFile(join(dataDir, "workspace/project.json"), "utf8"), '{"keep":true}');
});

test("updater script waits, excludes data, rolls back, relaunches; launch passes argv verbatim", async t => {
  const script = updaterScript();
  for (const needle of ["WaitPid", '$_.Name -ine "data"', "rolling back", "Start-Process",
    "Move-WithRetry", "BackupDir", "data folder untouched"]) {
    assert.ok(script.includes(needle), needle);
  }
  assert.ok(!/[^\x00-\x7f]/.test(script), "script stays ASCII; Chinese paths arrive as parameters");

  const { root, appDir, dataDir } = await fakeApp(t);
  const calls = [];
  const plan = {
    version: "0.1.12", appDir, dataDir, exeName: EXE,
    stagedDir: join(dataDir, "update/0.1.12/extracted"),
    backupDir: join(dataDir, "update/0.1.12/backup"),
    zipPath: join(dataDir, "update/0.1.12/pkg.zip"),
    logPath: join(dataDir, "update/update.log"),
    scriptPath: join(dataDir, "update/updater-0.1.12.ps1"),
  };
  await launchUpdater(plan, {
    waitPid: 4242,
    spawnImpl: (command, args, options) => {
      calls.push([command, args, options]);
      return { unref() {} };
    },
  });
  assert.equal(calls[0][0], "powershell.exe");
  assert.ok(calls[0][1].includes(appDir)); // space + Chinese path as one argv entry
  assert.ok(calls[0][1].includes("4242"));
  assert.equal(calls[0][2].detached, true);
  assert.equal(await readFile(plan.scriptPath, "utf8"), script);
  assert.ok(dirname(plan.scriptPath).startsWith(dataDir));
  void root;
});

test("createUpdates install flow: phases, restart plan, failure keeps manual download", async t => {
  const { appDir, dataDir } = await fakeApp(t);
  const fixture = releaseEntry();
  const download = assetFetch(fixture);
  t.mock.method(globalThis, "fetch", async url =>
    String(url).startsWith("https://api.github.com/")
      ? Response.json([fixture.entry], { headers: { ETag: '"feed"' } })
      : download(url));
  const events = [];
  const restarts = [];
  const app = createUpdates({
    directory: dataDir, current: "0.1.11", packaged: true, platform: "win32", arch: "x64",
    notify: value => events.push(value), log: () => {},
    install: { appDir, exeName: EXE, restart: plan => restarts.push(plan) },
  });
  t.after(() => app.stop());
  await app.start();
  const checked = await app.check();
  assert.equal(checked.status, "available");
  assert.equal(checked.canInstall, true);
  assert.equal(app.target("download", "0.1.12"), "https://api.xinge-studio.com/dl/director/v0.1.12/XinGeDirector-windows-v0.1.12.zip");

  const done = await app.install("0.1.12");
  assert.equal(done.install.phase, "restarting");
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0].version, "0.1.12");
  assert.ok(events.some(event => event.install.phase === "downloading"));
  assert.ok(events.some(event => event.install.phase === "extracting"));

  // Cancelling the quit returns to ready; installing again reuses staging.
  app.restartCancelled();
  assert.equal((await app.snapshot()).install.phase, "ready");
  await app.install("0.1.12");
  assert.equal(restarts.length, 2);

  // Wrong version is refused without touching anything.
  const refused = await app.install("9.9.9");
  assert.equal(refused.install.phase, "failed");
  assert.equal(refused.install.error, "unsupported");
  assert.equal(await readFile(join(appDir, EXE), "utf8"), "old exe");
});

test("extractZip stages resources/app.asar with the Electron asar fs shim disabled", async t => {
  const root = await mkdtemp(join(tmpdir(), "xinge-asar-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const zipPath = join(root, "pkg.zip");
  await writeFile(zipPath, makeZip([
    { name: EXE, content: "exe-bytes" },
    { name: "resources/app.asar", content: "asar-bytes-".repeat(64) },
  ]));
  const before = process.noAsar;
  const names = await extractZip(zipPath, join(root, "out"));
  assert.ok(names.includes("resources/app.asar"));
  assert.equal(await readFile(join(root, "out", "resources", "app.asar"), "utf8"),
    "asar-bytes-".repeat(64));
  assert.equal(process.noAsar, before);
  // The shim must be off while staging work runs, and restored after.
  let seen;
  await withNoAsar(async () => { seen = process.noAsar; });
  assert.equal(seen, true);
  assert.equal(process.noAsar, before);
});
