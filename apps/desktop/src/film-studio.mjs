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
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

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
export function findLatestRenderedFilm(projectDir) {
  let best = null;
  for (const sub of ['', 'exports']) {
    let entries;
    try { entries = readdirSync(join(projectDir, sub), { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(mp4|mov|webm)$/i.test(entry.name)) continue;
      const file = join(projectDir, sub, entry.name);
      try {
        const stat = statSync(file);
        if (!best || stat.mtimeMs > best.mtimeMs) {
          best = { file, relative: sub ? `${sub}/${entry.name}` : entry.name,
            byteSize: stat.size, mtimeMs: stat.mtimeMs };
        }
      } catch { /* vanished meanwhile */ }
    }
  }
  return best && { file: best.file, relative: best.relative, byteSize: best.byteSize };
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
export async function prepareFilmReturn(projectDir, { now = new Date(), uuid = randomUUID } = {}) {
  const film = findLatestRenderedFilm(projectDir);
  if (!film) return null;
  let title = projectDir.split(/[\\/]/).filter(Boolean).pop() ?? 'film';
  try {
    const manifest = JSON.parse(readFileSync(join(projectDir, 'xinge-project.json'), 'utf8'));
    if (typeof manifest.title === 'string' && manifest.title) title = manifest.title;
  } catch { /* folder name stands */ }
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

export function createFilmStudio({
  runtimeDir, dataDir, log = () => {}, extraPathDirs = [],
  spawnImpl = spawn, fetchImpl = fetch, env = process.env,
  // Electron's own binary, run as Node when the bundled node is missing.
  fallbackNode = process.execPath,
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
        if (run?.origin && run?.key) {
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

  function launch() {
    const found = layout();
    if (!found) return false;
    mkdirSync(dataDir, { recursive: true });
    const pathDirs = [found.ffmpegDir, ...extraPathDirs].filter(Boolean);
    const node = found.node ?? fallbackNode;
    if (!found.node) log('film-studio: bundled node missing, using Electron runtime as Node');
    child = spawnImpl(node, [found.server], {
      cwd: dataDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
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
      },
    });
    child.stdout?.on('data', chunk => log(`film-studio: ${String(chunk).trim()}`));
    child.stderr?.on('data', chunk => log(`film-studio: ${String(chunk).trim()}`));
    child.once('exit', (code) => {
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
      await waitHealthy(Date.now() + HEALTH_TIMEOUT_MS);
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
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error ?? `Film studio answered ${res.status}`);
    const url = body?.url ? new URL(body.url, origin).href : studioUrl();
    return { origin, url, project: body?.project ?? null };
  }

  // Smoke proof that a project actually opens: the film plugin's opened
  // hook must add a rev, or the UI reports "Studio did not return the
  // project." Health alone passed while that was broken.
  async function verifyProjectOpen() {
    // Beside the Studio home, where landed projects go: Studio refuses
    // any project folder inside OPENFILM_HOME ("Studio keeps its own
    // files there"), so a smoke project inside dataDir can never open.
    const dir = join(dirname(dataDir), 'film-projects', 'smoke-project');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'film.html'), '<!doctype html><title>smoke</title>');
    const opened = await openProject(dir);
    const id = opened.project?.id;
    if (!id) throw new Error(`Film studio open returned no project id: ${JSON.stringify(opened.project)}`);
    const res = await fetchImpl(`${origin}/api/projects/${encodeURIComponent(id)}`,
      { headers: { 'x-studio-key': key } });
    const body = await res.json().catch(() => null);
    if (!res.ok || typeof body?.rev !== 'string' || !body?.project) {
      throw new Error(`Film studio project read missing rev (status ${res.status}, keys ${body ? Object.keys(body).join(',') : 'none'})`);
    }
    return true;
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
      try { current.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
    });
  }

  return { status, ensureStarted, openProject, studioUrl, verifyProjectOpen, stop };
}
