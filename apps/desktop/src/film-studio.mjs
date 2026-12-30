// Built-in 心哥成片台 (XinGe Film Studio) sidecar.
//
// One installer, one window: the film engine ships inside this app as a
// sidecar under resources/film/ (assembled in CI by
// scripts/assemble-film-runtime.mjs from WuXin1990/XinGeFilm) and runs as a
// local Studio server the shell embeds as the 成片工坊 view. The user never
// installs or sees a second application.
//
// Runtime layout contract (resources/film/, or XINGE_FILM_RUNTIME in dev):
//   manifest.json                  { version: 1, commit, node, server }
//   node/node[.exe]                bundled Node.js the server runs on
//   openfilm/                      the openfilm package: studio/server,
//                                  studio/ui/dist, src, plugins, library…
//   ffmpeg/                        optional ffmpeg/ffprobe for rendering
//
// Studio contract (verified against the XinGeFilm sources): starting
// studio/server/main.mjs supervises the server, which advertises
// { pid, origin, pagesOrigin, key } in $OPENFILM_HOME/run.json;
// GET /api/health answers { product: 'openfilm-studio', … };
// POST /api/open { path, fallback } with header x-studio-key opens a
// project folder and answers { project, url, pages }.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, extname, isAbsolute, join } from 'node:path';

const HEALTH_TIMEOUT_MS = 30_000;
const MAX_RESTARTS = 3;

function readManifest(runtimeDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(runtimeDir, 'manifest.json'), 'utf8'));
    return manifest && typeof manifest === 'object' ? manifest : {};
  } catch { return {}; }
}

/** Where the bundled Node and Studio server entry live, or null when absent. */
export function filmRuntimeLayout(runtimeDir, platform = process.platform) {
  if (!runtimeDir) return null;
  const manifest = readManifest(runtimeDir);
  const pick = (named, fallback) => {
    if (typeof named === 'string' && named) return isAbsolute(named) ? named : join(runtimeDir, named);
    return join(runtimeDir, fallback);
  };
  const node = pick(manifest.node, join('node', platform === 'win32' ? 'node.exe' : 'node'));
  const server = pick(manifest.server, join('node_modules', 'openfilm', 'studio', 'server', 'main.mjs'));
  // The server entry is the runtime; a missing bundled Node is not fatal
  // because the shell can run the server on Electron's own Node
  // (ELECTRON_RUN_AS_NODE). Portable extraction drops node.exe into a temp
  // folder where antivirus tools commonly quarantine it, which used to make
  // the whole 成片工坊 report "not installed" on real machines while CI
  // (which only checked manifest.json) stayed green.
  if (!existsSync(server)) return null;
  const ffmpegDir = join(runtimeDir, 'ffmpeg');
  return {
    node: existsSync(node) ? node : null, server,
    commit: typeof manifest.commit === 'string' ? manifest.commit : null,
    ffmpegDir: existsSync(ffmpegDir) ? ffmpegDir : null,
  };
}

/** Why the runtime is (un)available, for the desktop log. */
export function filmRuntimeDiagnosis(runtimeDir, platform = process.platform) {
  if (!runtimeDir) return { runtimeDir: null, manifest: false, node: false, server: false };
  const manifest = readManifest(runtimeDir);
  const pick = (named, fallback) => {
    if (typeof named === 'string' && named) return isAbsolute(named) ? named : join(runtimeDir, named);
    return join(runtimeDir, fallback);
  };
  const node = pick(manifest.node, join('node', platform === 'win32' ? 'node.exe' : 'node'));
  const server = pick(manifest.server, join('node_modules', 'openfilm', 'studio', 'server', 'main.mjs'));
  return {
    runtimeDir,
    manifest: existsSync(join(runtimeDir, 'manifest.json')),
    node: existsSync(node), nodePath: node,
    server: existsSync(server), serverPath: server,
  };
}

/**
 * The newest rendered film in a project folder (root or exports/), never a
 * source asset. Returns { file, relative, byteSize } or null.
 */
function latestFilmIn(dir, relativePrefix, accept = () => true) {
  let best = null;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return null; }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(mp4|mov|webm)$/i.test(entry.name) || !accept(entry.name)) continue;
    const file = join(dir, entry.name);
    try {
      const stat = statSync(file);
      // A zero-byte file is a render/export that has only just created its
      // output; returning it would import an empty film.
      if (!stat.size) continue;
      if (!best || stat.mtimeMs > best.mtimeMs) {
        best = { file, name: entry.name,
          relative: relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name,
          byteSize: stat.size, mtimeMs: stat.mtimeMs };
      }
    } catch { /* vanished meanwhile */ }
  }
  return best;
}

export function findLatestRenderedFilm(projectDir) {
  const candidates = [
    latestFilmIn(projectDir, ''),
    latestFilmIn(join(projectDir, 'exports'), 'exports'),
  ].filter(Boolean);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const best = candidates[0];
  return best ? { file: best.file, relative: best.relative, byteSize: best.byteSize } : null;
}

export async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Write the one-time return request for a rendered film and return the
 * xingedirector:// link the shell feeds its existing return receiver.
 */
export async function prepareFilmReturn(projectDir,
  { now = new Date(), uuid = randomUUID, exportsDir = null, projectName = null } = {}) {
  let title = projectName || projectDir.split(/[\\/]/).filter(Boolean).pop() || 'film';
  let manifest = null;
  try {
    const parsed = JSON.parse(readFileSync(join(projectDir, 'xinge-project.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') manifest = parsed;
    if (typeof manifest?.title === 'string' && manifest.title) title = manifest.title;
  } catch { /* a Studio-native project has no bridge manifest yet */ }
  let film = findLatestRenderedFilm(projectDir);
  // Studio's Export dialog does not write into the project: it writes to the
  // exports folder (OPENFILM_EXPORTS, inside our data folder), named after
  // the project. A render action writes beside film.html instead. Look in
  // both places and take the newest, or an exported film is reported as
  // "not rendered yet" (or a stale render is returned in its place).
  if (exportsDir) {
    const stems = [...new Set([title, projectName,
      projectDir.split(/[\\/]/).filter(Boolean).pop()].filter(Boolean))];
    const exported = latestFilmIn(exportsDir, null, name => {
      const stem = basename(name, extname(name));
      return stems.some(wanted => stem === wanted
        || stem.startsWith(`${wanted} `) || stem.startsWith(`${wanted}-`));
    });
    const inProject = film ? statSync(film.file).mtimeMs : -1;
    if (exported && exported.mtimeMs > inProject) {
      // The return receiver only accepts a file inside the project, so the
      // exported film is copied into the project's exports/ first.
      const dir = join(projectDir, 'exports');
      mkdirSync(dir, { recursive: true });
      let name = exported.name;
      for (let suffix = 2; existsSync(join(dir, name)); suffix += 1) {
        name = `${basename(exported.name, extname(exported.name))}-${suffix}${extname(exported.name)}`;
      }
      copyFileSync(exported.file, join(dir, name));
      film = { file: join(dir, name), relative: `exports/${name}`, byteSize: exported.byteSize };
    }
  }
  if (!film) return null;
  // The receiver refuses a project without a bridge manifest. A project
  // created inside 成片工坊 (not sent from the director timeline) has none,
  // so write it now instead of letting the return be rejected after the
  // view has already switched back.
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

// A minimal timeline-export package (film.html + assets/clip.mp4 +
// xinge-project.json + conversion report), store-only zip, mirroring
// exportTimelineFilmPackage's layout. The shell smoke lands it through
// the real landFilmProject + Studio open path; package generation itself
// is covered by tests/web/timeline/timelineFilmExport.test.ts.
export function buildSmokeFilmPackage(clipBytes) {
  const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let crc = index;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    return crc >>> 0;
  });
  const crc32 = buffer => {
    let crc = 0xffffffff;
    for (const byte of buffer) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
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

export function createFilmStudio({
  runtimeDir, dataDir, log = () => {}, extraPathDirs = [],
  spawnImpl = spawn, fetchImpl = fetch, env = process.env,
  // Electron's own binary, run as Node when the bundled node is missing.
  fallbackNode = process.execPath,
  platform = process.platform, healthTimeoutMs = HEALTH_TIMEOUT_MS,
  execFileImpl = execFile,
} = {}) {
  let child = null;
  let origin = null;
  let key = null;
  let stopping = false;
  let restarts = 0;
  let starting = null;

  const layout = () => filmRuntimeLayout(runtimeDir);
  const status = () => ({
    available: !!layout(),
    running: !!child && !!origin,
    origin,
    commit: layout()?.commit ?? null,
  });

  async function waitHealthy(deadline) {
    while (Date.now() < deadline) {
      if (!child) throw new Error('Film studio exited while starting');
      try {
        const run = JSON.parse(readFileSync(join(dataDir, 'run.json'), 'utf8'));
        // Only our own loopback sidecar: a stale or foreign run.json must
        // never steer the shell (or its key) at another origin.
        if (run?.key && /^http:\/\/127\.0\.0\.1:\d+$/.test(run?.origin ?? '')) {
          const res = await fetchImpl(`${run.origin}/api/health`,
            { signal: AbortSignal.timeout(1500) });
          const said = res.ok ? await res.json().catch(() => null) : null;
          if (said?.product === 'openfilm-studio') {
            origin = run.origin;
            key = run.key;
            return;
          }
        }
      } catch { /* not up yet */ }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('Film studio did not start in time');
  }

  // The one environment every film-engine process (Studio sidecar, render
  // CLI) runs in, so isolation cannot drift between entry points.
  function sidecarEnv(found, node) {
    const pathDirs = [found.ffmpegDir, ...extraPathDirs].filter(Boolean);
    return {
        // Strip every inherited OPENFILM_* variable: a separately installed
        // original OpenFilm (or its CLI) must not steer this sidecar's home,
        // library, account or community endpoints.
        ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('OPENFILM_'))),
        // Harmless for a real Node binary; makes the Electron binary act
        // as Node for the server and anything it spawns via OPENFILM_NODE.
        ELECTRON_RUN_AS_NODE: '1',
        // Its own home: never the official OpenFilm ~/.openfilm, and its
        // exports land beside its state instead of the user's desktop.
        OPENFILM_HOME: dataDir,
        OPENFILM_SHARED_HOME: dataDir,
        // Without these the Studio defaults its project library to
        // ~/Videos/OpenFilm/Projects — the original OpenFilm's library,
        // shared with it. Lock library/saved/skills/exports/trash inside
        // our own data folder. The library itself must sit beside the
        // Studio home, not inside it: Studio refuses to open or create a
        // project anywhere under OPENFILM_HOME ("Studio keeps its own
        // files there"), so a library inside dataDir makes every new
        // project fail.
        OPENFILM_LIBRARY: join(dirname(dataDir), 'film-library', 'Projects'),
        OPENFILM_SAVED: join(dataDir, 'Saved'),
        OPENFILM_SKILLS: join(dataDir, 'Skills'),
        OPENFILM_EXPORTS: join(dataDir, 'exports'),
        OPENFILM_TRASH_DIR: join(dataDir, 'trash'),
        OPENFILM_LIBRARY_CACHE: join(dataDir, 'library-cache'),
        OPENFILM_DISABLE_ACCOUNT_VIEW: '1',
        OPENFILM_NO_STATS: '1',
        OPENFILM_STUDIO_PORT: '0',
        OPENFILM_NO_UPDATE_CHECK: '1',
        OPENFILM_NODE: node,
        ...(pathDirs.length
          ? { PATH: [...pathDirs, env.PATH ?? ''].join(delimiter) } : {}),
    };
  }

  function launch() {
    const found = layout();
    if (!found) return false;
    mkdirSync(dataDir, { recursive: true });
    // A previous run's run.json (app killed, sidecar orphaned) would let
    // waitHealthy connect to that stale origin/key before the new server
    // advertises itself. The new server rewrites it when it is up.
    rmSync(join(dataDir, 'run.json'), { force: true });
    const node = found.node ?? fallbackNode;
    if (!found.node) log('film-studio: bundled node missing, using Electron runtime as Node');
    child = spawnImpl(node, [found.server], {
      cwd: dataDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sidecarEnv(found, node),
    });
    const proc = child;
    proc.stdout?.on('data', chunk => log(`film-studio: ${String(chunk).trim()}`));
    proc.stderr?.on('data', chunk => log(`film-studio: ${String(chunk).trim()}`));
    proc.once('exit', (code) => {
      // An old process exiting late (stop() timed out, a replacement was
      // already launched) must not clear the replacement's state.
      if (child !== proc) return;
      const wasRunning = !!origin;
      child = null;
      origin = null;
      key = null;
      if (stopping) return;
      log(`film-studio exited (${code ?? 'signal'})`);
      // The server's own supervisor already restarts its worker; this only
      // covers the supervisor itself ending, and only a few times.
      if (wasRunning && restarts < MAX_RESTARTS) {
        restarts += 1;
        setTimeout(() => { if (!stopping && !child) void ensureStarted().catch(() => {}); }, 1000)
          .unref?.();
      }
    });
    return true;
  }

  async function ensureStarted() {
    if (child && origin) return status();
    if (!layout()) return { ...status(), available: false };
    starting ??= (async () => {
      stopping = false;
      if (!child && !launch()) return status();
      try {
        await waitHealthy(Date.now() + healthTimeoutMs);
      } catch (error) {
        // A child that never became healthy would otherwise be kept and
        // re-waited on for the full timeout on every switch, forever.
        // Kill it so the next attempt launches a fresh server.
        const hung = child;
        child = null;
        origin = null;
        key = null;
        try { hung?.kill('SIGKILL'); } catch { /* already gone */ }
        throw error;
      }
      restarts = 0;
      return status();
    })().finally(() => { starting = null; });
    return starting;
  }

  /** The editor address to embed, signed in with the sidecar's key. */
  function studioUrl() {
    return origin && key ? `${origin}/?key=${encodeURIComponent(key)}` : null;
  }

  async function openProject(projectDir) {
    const ready = await ensureStarted();
    if (!ready.available || !origin) {
      throw new Error('Built-in film studio runtime is not installed');
    }
    const res = await fetchImpl(`${origin}/api/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studio-key': key },
      body: JSON.stringify({ path: projectDir, fallback: 0 }),
      // A hung sidecar must not hang the switch (and the timeline button)
      // forever with no way back.
      signal: AbortSignal.timeout(60_000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error ?? `Film studio answered ${res.status}`);
    const url = body?.url ? new URL(body.url, origin).href : studioUrl();
    return { origin, url, project: body?.project ?? null };
  }

  // Beside the Studio home, where landed projects go: Studio refuses any
  // project folder inside OPENFILM_HOME ("Studio keeps its own files
  // there"), so a smoke project inside dataDir can never open.
  const smokeProjectDir = () => join(dirname(dataDir), 'film-projects', 'smoke-project');

  // Smoke proof that a project actually opens: the film plugin's opened
  // hook must add a rev, or the UI reports "Studio did not return the
  // project." Health alone passed while that was broken.
  // Smoke proof that a project's film.html actually reads in Studio:
  // /api/open answers a project id even for a film Studio judges
  // unreadable (e.g. a clip style carrying position:absolute), so the
  // opened hook's readback must carry a doc and no problems, not just
  // a rev. The timeline landing check relied on the id alone and let
  // an unreadable package through to the return step.
  async function verifyProjectReadable(dir) {
    const opened = await openProject(dir);
    const id = opened.project?.id;
    if (!id) throw new Error(`Film studio open returned no project id: ${JSON.stringify(opened.project)}`);
    const res = await fetchImpl(`${origin}/api/projects/${encodeURIComponent(id)}`,
      { headers: { 'x-studio-key': key }, signal: AbortSignal.timeout(15_000) });
    const body = await res.json().catch(() => null);
    if (!res.ok || typeof body?.rev !== 'string' || !body?.project) {
      throw new Error(`Film studio project read missing rev (status ${res.status}, keys ${body ? Object.keys(body).join(',') : 'none'})`);
    }
    const problems = Array.isArray(body.problems) ? body.problems : [];
    if (!body.doc || problems.length) {
      throw new Error(`Film studio cannot read the film in ${dir}: ${problems.slice(0, 3).join(' | ') || 'no doc in project readback'}`);
    }
    return opened;
  }

  async function verifyProjectOpen() {
    const dir = smokeProjectDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'film.html'), '<!doctype html><title>smoke</title>');
    await verifyProjectReadable(dir);
    return true;
  }

  // Smoke proof that the film engine really renders: run the bundled CLI
  // (`openfilm film render`) in the smoke project, whose film.html cuts a
  // 1s clip the caller seeded at assets/clip.mp4, and require a new MP4
  // beside it. Gated by the caller (first run may download the headless
  // Chromium the renderer draws with, so CI opts in explicitly).
  async function renderSampleFilm({ timeoutMs = 150_000 } = {}) {
    const found = layout();
    if (!found) throw new Error('Built-in film studio runtime is not installed');
    const dir = smokeProjectDir();
    mkdirSync(join(dir, 'assets'), { recursive: true });
    if (!existsSync(join(dir, 'assets', 'clip.mp4'))) {
      throw new Error('Smoke render clip missing: assets/clip.mp4');
    }
    writeFileSync(join(dir, 'film.html'), [
      '<!doctype html>',
      '<html lang="zh-CN"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=320, height=180">',
      '<title>smoke-render</title></head>',
      '<body style="margin:0;background:#000;overflow:hidden">',
      '  <section title="smoke">',
      '    <video id="clip" src="assets/clip.mp4#t=0,1" at="0" title="clip"',
      '      style="left:0;top:0;width:320px;height:180px;object-fit:contain"></video>',
      '  </section>',
      '</body></html>',
      '',
    ].join('\n'));
    const before = findLatestRenderedFilm(dir);
    const cli = join(dirname(found.server), '..', '..', 'bin', 'openfilm.mjs');
    if (!existsSync(cli)) throw new Error(`Film CLI missing from runtime: ${cli}`);
    const node = found.node ?? fallbackNode;
    const output = await new Promise((resolve, reject) => {
      const proc = spawnImpl(node, [cli, 'film', 'render'], {
        cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: sidecarEnv(found, node),
      });
      let text = '';
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* already gone */ }
        reject(new Error(`Film render timed out after ${timeoutMs} ms:\n${text.slice(-2000)}`));
      }, timeoutMs);
      proc.stdout?.on('data', chunk => { text += chunk; });
      proc.stderr?.on('data', chunk => { text += chunk; });
      proc.once('error', error => { clearTimeout(timer); reject(error); });
      proc.once('close', code => {
        clearTimeout(timer);
        if (code === 0) resolve(text);
        else reject(new Error(`Film render exited ${code}:\n${text.slice(-2000)}`));
      });
    });
    const rendered = findLatestRenderedFilm(dir);
    if (!rendered || rendered.byteSize === 0
      || (before && rendered.file === before.file && rendered.byteSize === before.byteSize)) {
      throw new Error(`Film render produced no new MP4: ${output.slice(-2000)}`);
    }
    return rendered;
  }

  /**
   * The project the embedded view is showing, from its address
   * (/projects/<id>) resolved through Studio's own project list, or null
   * when the view is on the projects list / home. This is what makes
   * 回传 work for a project created or opened inside 成片工坊, not only
   * for one sent over from the director timeline.
   */
  async function currentProject(viewUrl) {
    let id = null;
    try {
      id = new URL(viewUrl).pathname.match(/^\/projects\/([^/]+)/)?.[1] ?? null;
    } catch { /* no view yet */ }
    if (!id || !origin || !key) return null;
    const res = await fetchImpl(`${origin}/api/projects`,
      { headers: { 'x-studio-key': key }, signal: AbortSignal.timeout(15_000) });
    const body = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(body?.projects)) return null;
    const project = body.projects.find(entry => entry?.id === decodeURIComponent(id));
    return project?.path
      ? { id: project.id, path: project.path, name: project.name ?? null }
      : null;
  }

  async function stop() {
    stopping = true;
    const current = child;
    child = null;
    origin = null;
    key = null;
    if (!current) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => { try { current.kill('SIGKILL'); } catch {} resolve(); }, 5000);
      current.once('exit', () => { clearTimeout(timer); resolve(); });
      if (platform === 'win32' && current.pid) {
        // SIGTERM on Windows terminates only the supervisor process; its
        // Studio worker (and any render browser/ffmpeg under it) would be
        // orphaned, holding the port, run.json and project locks into the
        // next launch. Kill the whole tree.
        execFileImpl('taskkill', ['/PID', String(current.pid), '/T', '/F'],
          { windowsHide: true }, () => {});
      } else {
        try { current.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
      }
    });
  }

  return { status, ensureStarted, openProject, studioUrl, verifyProjectOpen, verifyProjectReadable,
    renderSampleFilm, smokeProjectDir, currentProject,
    exportsDir: join(dataDir, 'exports'), stop };
}
