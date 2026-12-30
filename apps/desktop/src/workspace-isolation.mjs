// 心哥导演台 must not share a workspace with a separately installed
// OpenDirector: both default to ~/.opendirector and read the same
// project-location preference, so whichever runs second hits the first
// one's catalog database and locks. The desktop shell therefore points the
// Host at its own data directory (OPENDIRECTOR_DESKTOP_DATA=userData, so the
// workspace is userData/workspace — beside the exe for the portable build)
// and, on first run, copies existing projects and model settings over from
// the legacy shared workspace. The legacy copy is never modified or deleted.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';

export const IMPORT_MARKER = '.xingedirector-imported.json';

// Files that must not be copied: the catalog database and locks belong to
// whichever instance is running the legacy workspace (the catalog only holds
// sessions/fences and is recreated), and local-inference can hold gigabytes
// of downloaded model weights.
const SKIP_NAMES = new Set(['local-inference']);
const skipEntry = name => SKIP_NAMES.has(name)
  || name.endsWith('.lock')
  || name.startsWith('catalog.sqlite3');

export function legacyPreferenceDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'OpenDirector');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'OpenDirector');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'OpenDirector');
}

// Where the shared/legacy workspace lives: the project-location preference a
// separately installed OpenDirector may have written, else ~/.opendirector.
export function legacyWorkspace({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  try {
    const raw = readFileSync(join(legacyPreferenceDir({ platform, env, home }), 'project-location.json'), 'utf8');
    const value = JSON.parse(raw);
    const root = typeof value === 'string' ? value : value?.initialize;
    if (typeof root === 'string' && root) return resolve(root);
  } catch { /* no preference: fall through to the default */ }
  return join(home, '.opendirector');
}

function hasEntries(dir) {
  try { return readdirSync(dir).length > 0; } catch { return false; }
}

async function copyTree(source, target) {
  // Async copy: cpSync blocked the main process for the whole first-run
  // import (projects can be gigabytes), freezing splash and window.
  await cp(source, target, {
    recursive: true,
    force: false, // never overwrite what the new workspace already has
    errorOnExist: false,
    dereference: false,
    filter: path => !skipEntry(path.split(/[\\/]/).at(-1)),
  });
}

// Copy projects + model/app settings from the legacy workspace into the
// isolated one, once. Returns a small report for logging; never throws.
export async function importLegacyWorkspace({ workspace, legacy, log = () => {} }) {
  const report = { imported: false, source: legacy, workspace };
  try {
    if (!legacy || resolve(legacy) === resolve(workspace)) return report;
    if (existsSync(join(workspace, IMPORT_MARKER))) return report;
    const legacyProjects = join(legacy, 'projects');
    const legacyState = join(legacy, '.opendirector');
    if (!hasEntries(legacyProjects) && !existsSync(join(legacyState, 'models.json'))) {
      // Nothing to bring over; still mark so we do not rescan every launch.
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, IMPORT_MARKER), JSON.stringify({ source: legacy, importedAt: new Date().toISOString(), empty: true }));
      return report;
    }
    mkdirSync(workspace, { recursive: true });
    if (hasEntries(legacyProjects)) await copyTree(legacyProjects, join(workspace, 'projects'));
    if (existsSync(legacyState)) await copyTree(legacyState, join(workspace, '.opendirector'));
    writeFileSync(join(workspace, IMPORT_MARKER), JSON.stringify({ source: legacy, importedAt: new Date().toISOString() }));
    report.imported = true;
    log(`Imported existing projects from ${legacy} into ${workspace} (original left untouched)\n`);
  } catch (error) {
    // A failed import must not block startup; no marker is written, so the
    // next launch retries and only fills in what is still missing.
    log(`Legacy workspace import failed, starting with the isolated workspace: ${error.message}\n`);
    report.error = error.message;
  }
  return report;
}

// Host environment for the isolated workspace. Inherited OPENDIRECTOR_ROOT /
// OPENDIRECTOR_PROJECT_HOME would override the isolation in the Host, so
// they are dropped (and logged) rather than silently re-sharing the legacy
// workspace.
export function isolatedHostEnv(env, userData, log = () => {}) {
  const result = { ...env };
  for (const key of ['OPENDIRECTOR_ROOT', 'OPENDIRECTOR_PROJECT_HOME']) {
    if (result[key]) {
      log(`Ignoring inherited ${key} so 心哥导演台 keeps its own workspace\n`);
      delete result[key];
    }
  }
  result.OPENDIRECTOR_DESKTOP_DATA = userData;
  // Model/cache storage also stays inside the data folder: a portable copy
  // must not scatter gigabytes into ~/.cache or a shared Hugging Face home.
  result.HF_HOME = join(userData, 'huggingface');
  result.HF_HUB_CACHE = join(userData, 'huggingface', 'hub');
  result.XDG_CACHE_HOME = join(userData, 'cache');
  return result;
}

// Where the portable exe lives. electron-builder's NSIS portable wrapper sets
// PORTABLE_EXECUTABLE_DIR (and PORTABLE_EXECUTABLE_FILE) for the child; if the
// wrapper is bypassed (inner exe run directly, AV sandbox, shortcut to the
// extracted copy) neither is present and data would silently land in AppData.
// Resolve from either variable and report which one was used so the shell can
// warn instead of falling back silently.
export function portableExeDir(env = process.env) {
  if (env.PORTABLE_EXECUTABLE_DIR) return { dir: env.PORTABLE_EXECUTABLE_DIR, source: 'PORTABLE_EXECUTABLE_DIR' };
  if (env.PORTABLE_EXECUTABLE_FILE) { const file = env.PORTABLE_EXECUTABLE_FILE;
    return { dir: file.includes('\\') ? win32.dirname(file) : dirname(file), source: 'PORTABLE_EXECUTABLE_FILE' }; }
  return { dir: null, source: null };
}

// Where data/ goes beside the exe, in priority order:
// 1. Portable wrapper variables (single-file portable form).
// 2. Folder form (win-unpacked zip): the exe itself sits in the app folder,
//    so its own directory is the answer — no wrapper variables involved.
//    The portable inner exe also runs unpacked, but from a temp extraction
//    directory; that case must NOT put data in temp, so an execPath under
//    the temp dir only counts when the wrapper variables named the real
//    portable exe location (case 1).
export function exeDataDir({ env = process.env, execPath = process.execPath,
  platform = process.platform, tempDir = tmpdir() } = {}) {
  const portable = portableExeDir(env);
  if (portable.dir) return portable;
  if (platform === 'win32' && execPath) {
    const norm = value => win32.resolve(value).toLowerCase();
    const exe = norm(execPath);
    const temp = norm(tempDir);
    if (!exe.startsWith(temp.endsWith('\\') ? temp : `${temp}\\`)) {
      return { dir: win32.dirname(execPath), source: 'execPath' };
    }
  }
  return { dir: null, source: null };
}

// Deterministic userData resolution. A packaged build must NEVER trust an
// inherited OPENDIRECTOR_DESKTOP_DATA: the separately installed OpenDirector
// sets that variable for its own Host children, and inheriting it pointed
// 心哥导演台's data (film-library included) straight into the original's
// userdata folder on the real machine. Only dev runs and CI smoke (which
// pass --smoke with an explicit temp dir) may use it. Packaged Windows:
// data is <exe dir>/data, full stop; AppData\XinGeDirector only when the
// exe location is unknowable (portable temp extraction without wrapper vars).
export function resolveUserData({ env = process.env, execPath = process.execPath,
  platform = process.platform, tempDir = tmpdir(), packaged = false,
  smoke = false, appData = '' } = {}) {
  const inherited = env.OPENDIRECTOR_DESKTOP_DATA || null;
  if (inherited && (!packaged || smoke)) {
    return { dir: inherited, source: 'env', exeDir: null, ignoredEnv: null };
  }
  const exe = exeDataDir({ env, execPath, platform, tempDir });
  if (exe.dir) {
    const joiner = platform === 'win32' ? win32.join : join;
    return { dir: joiner(exe.dir, 'data'), source: exe.source, exeDir: exe.dir,
      ignoredEnv: inherited };
  }
  const joiner = platform === 'win32' ? win32.join : join;
  return { dir: joiner(appData, 'XinGeDirector'), source: 'fallback', exeDir: null,
    ignoredEnv: inherited };
}
