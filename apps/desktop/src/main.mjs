import { z } from 'zod';
import { app, BrowserWindow, dialog, ipcMain, Menu, net, powerMonitor, protocol, session, shell, nativeTheme } from 'electron';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { join, dirname, basename, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { migrationWizard } from './migration-wizard.mjs';
import { migrationMessages } from './migration-locale.mjs';
import { createUpdates } from './updates.mjs';
import { createSkillCenterProxy, SKILL_CENTER_ADMIN_BASE, SKILL_CENTER_FALLBACK_BASES } from './skill-center-proxy.mjs';
import { launchUpdater } from './update-install.mjs';
import { Host, ownedURL, proxyRequest, videoPlayback } from './host.mjs';
import { resolveHostEnv } from './environment.mjs';
import { messages, localeFor } from './locale.mjs';
import { commandPath } from './command.mjs';
import { showCommandGuide } from './command-guide.mjs';
import { permissionGranted } from './permissions.mjs';
import { buildFilmOpenUrl, buildSmokeFilmPackage, directorReturnLinkFromArgv, landFilmProject, prepareFilmReturn, receiveReturnedFilm, sha256File } from './xingefilm-bridge.mjs';
import { releasesUrl } from './releases.mjs';
import { execFileSync } from 'node:child_process';
import { importLegacyWorkspace, isolatedHostEnv, legacyWorkspace, resolveUserData } from './workspace-isolation.mjs';

app.setName('心哥导演台');
const desktopChrome = ['darwin', 'win32'].includes(process.platform);
const captionHeight = 48;
const here = dirname(fileURLToPath(import.meta.url));
const runtime = app.isPackaged ? join(process.resourcesPath, 'runtime') : join(here, '..', 'runtime');
// Build stamp written by CI into src/build-info.json before packaging, so
// the window title proves which build is actually running (an old instance
// still holding the single-instance lock otherwise looks like the new exe
// "did not update").
const buildInfo = (() => { try { return JSON.parse(readFileSync(join(here, 'build-info.json'), 'utf8')); } catch { return {}; } })();
const buildStamp = [buildInfo.version ? `v${buildInfo.version}` : null,
  buildInfo.builtAt ? String(buildInfo.builtAt).slice(0, 10) : null,
  buildInfo.commit ? String(buildInfo.commit).slice(0, 7) : null].filter(Boolean).join(' · ');
const smokeRun = process.argv.includes('--smoke');
// Never trust an inherited OPENDIRECTOR_DESKTOP_DATA in a packaged build:
// the separately installed OpenDirector sets it for its own Host, and
// inheriting it put our data inside the original's userdata folder.
const resolvedData = resolveUserData({ packaged: app.isPackaged, smoke: smokeRun,
  appData: app.getPath('appData') });
const isolated = resolvedData.source === 'env' ? resolvedData.dir : null;
// Portable single-file exe: data lives beside the exe (data/) so the
// whole app is one folder the
// user can move. When that folder is not writable, fall back to AppData.
// Installed builds use their own XinGeDirector userData directory so a
// separately installed OpenDirector cannot share the single-instance lock,
// logs or workspace with 心哥导演台.
const portableDir = resolvedData.exeDir;
let portableData = null;
let portableDataError = null;
if (!isolated && portableDir) {
  try {
    portableData = resolvedData.dir;
    mkdirSync(portableData, { recursive: true });
    writeFileSync(join(portableData, '.write-test'), '');
  } catch (error) { portableData = null; portableDataError = error; }
}
// Packaged Windows build with neither wrapper variables nor a folder-form
// exe path (temp extraction without the wrapper) cannot put data beside the
// exe. Never fall back silently — the user must see where data actually is.
const portableEnvMissing = !isolated && resolvedData.source === 'fallback' && app.isPackaged && process.platform === 'win32';
app.setPath('userData', isolated ?? portableData ?? join(app.getPath('appData'), 'XinGeDirector'));
protocol.registerSchemesAsPrivileged([{ scheme: 'opendirector', privileges: {
  standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true,
} }]);
let host;
const playback = videoPlayback();
let window;
let splash;
let migration;
let workspace;
let migrationAvailable = false;
let preferredLegacyProject;
let managingCommand = false;
let exporting = false;
const pendingFilmReturns = [];
const filmReturnDownloads = new Map();
let filmReturnRendererReady = false;
let filmReturnChain = Promise.resolve();
let quitting = false;
let quitPending = false;
let locale = localeFor(app.getLocale());
const text = () => messages[locale];
const userData = app.getPath('userData');
const logs = join(userData, 'logs');
const deferredMigration = join(userData, 'legacy-migration-deferred');
let migrationDeferred = false;
mkdirSync(logs, { recursive: true });
setImmediate(() => {
  log.write(`Build: ${buildStamp || 'dev'} execPath: ${process.execPath}\n`);
  log.write(`Data directory: ${userData} (source: ${resolvedData.source})\n`);
  if (resolvedData.ignoredEnv) log.write(`Ignored inherited OPENDIRECTOR_DESKTOP_DATA=${resolvedData.ignoredEnv} (packaged build keeps data beside its own exe)\n`);
  if (portableDataError) log.write(`Portable data folder beside the exe failed: ${portableDataError.message}; using ${userData}\n`);
  if (portableEnvMissing) log.write(`PORTABLE_EXECUTABLE_DIR/FILE not set; data is in ${userData}, not beside the exe\n`);
});
const logFile = join(logs, 'desktop.log');
const log = createWriteStream(logFile, { flags: 'a', mode: 0o600 });
try { locale = localeFor(readFileSync(join(userData, 'locale'), 'utf8')); }
catch (error) {
  if (error.code !== 'ENOENT') log.write(`Locale read failed: ${error.message}\n`);
  else try { locale = localeFor(readFileSync(join(app.getPath('appData'), 'OpenDirector', 'locale'), 'utf8')); } catch {}
}

try { migrationDeferred = readFileSync(deferredMigration, 'utf8') === 'true'; }
catch (error) { if (error.code !== 'ENOENT') log.write('Legacy migration preference could not be read\n'); }

// Auto-update only for the Windows folder form: the exe itself sits in the
// app folder with data/ beside it, so program files can be swapped in
// place. The single-file portable form (wrapper variables set, inner exe in
// a temp folder) and installed/dev forms keep the manual-download reminder.
const folderForm = app.isPackaged && process.platform === 'win32' &&
  resolvedData.source === 'execPath' && portableData && portableDir &&
  dirname(process.execPath) === portableDir;
let pendingUpdatePlan = null;
// Which network stack reaches the outside world on this machine:
// 'system-proxy' (Chromium/net.fetch, follows PAC/TUN/system proxy like
// the browser) or 'direct' (Node fetch). Remembered across launches so
// every user environment converges on its working channel.
const channelFile = join(userData, 'network-channel.json');
let preferredChannel = '';
try { preferredChannel = JSON.parse(readFileSync(channelFile, 'utf8')).channel || ''; } catch {}
function rememberChannel(name) {
  preferredChannel = name;
  try { writeFileSync(channelFile, JSON.stringify({ channel: name })); } catch {}
}
const channelFetch = {
  'system-proxy': (url, options) => net.fetch(url, options),
  direct: (url, options) => fetch(url, options),
};
async function multiChannelFetch(url, options) {
  const order = preferredChannel === 'direct'
    ? ['direct', 'system-proxy'] : ['system-proxy', 'direct'];
  let lastError;
  for (const name of order) {
    try {
      const response = await channelFetch[name](url, options);
      if (preferredChannel !== name) rememberChannel(name);
      return response;
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      lastError = error;
    }
  }
  throw lastError;
}
const updates = createUpdates({
  directory: userData, packaged: app.isPackaged, current: app.getVersion(),
  // Node fetch ignores the Windows system proxy, so on machines where
  // direct egress to the mirror/GitHub is blocked the update download sits
  // at 0% while the browser (which uses the system proxy) downloads fine.
  // Electron net.fetch goes through Chromium's network stack and honors
  // the system proxy; fall back to Node fetch only if it errors outright.
  fetchImpl: multiChannelFetch,
  log: message => log.write(`Updates: ${message}\n`),
  notify: snapshot => {
    if (window && !window.isDestroyed()) window.webContents.send('updates:changed', snapshot);
  },
  install: folderForm ? {
    appDir: portableDir,
    exeName: basename(process.execPath),
    // Record the plan and enter the normal quit flow (running-work dialog
    // included). The updater process is launched from before-quit only
    // after quitting is confirmed.
    restart: plan => { pendingUpdatePlan = plan; app.quit(); },
  } : null,
});

// 心哥成片台 returns a rendered film through xingedirector://return links.
// Registration is separate from the internal opendirector://app scheme.
const returnDevArgs = process.defaultApp && process.argv[1]
  ? [process.execPath, [join(here, '..')]] : [];
try { app.setAsDefaultProtocolClient('xingedirector', ...returnDevArgs); }
catch { log.write('Return protocol registration failed\n'); }
app.on('open-url', (event, url) => {
  if (typeof url === 'string' && url.toLowerCase().startsWith('xingedirector://')) {
    event.preventDefault();
    queueReturnedFilm(url);
  }
});

const quitRequest = process.argv.find(arg => arg.startsWith('--opendirector-quit='));
const instanceIdentity = { buildStamp, execPath: process.execPath };
if (!app.requestSingleInstanceLock(quitRequest ? { quitRequest, ...instanceIdentity } : instanceIdentity) || quitRequest) app.quit();
else {
  app.on('second-instance', (_event, argv, _directory, data) => {
    const returnLink = directorReturnLinkFromArgv(argv);
    if (returnLink) return queueReturnedFilm(returnLink);
    if (!data?.quitRequest) {
      showMainWindow();
      // A newer exe in another folder shares this data dir's lock and only
      // focuses this (old) window. Say so instead of looking un-updated.
      if (data?.buildStamp && buildStamp && data.buildStamp !== buildStamp) {
        log.write(`Second instance is a different build (${data.buildStamp} at ${data.execPath}); this window is ${buildStamp}\n`);
        void dialog.showMessageBox(liveWindow() ?? undefined, { type: 'warning', title: text().app,
          message: text().oldInstance.replace('{build}', buildStamp), buttons: [text().close] });
      }
      return;
    }
    if (host?.child.pid && data.quitRequest === `--opendirector-quit=${process.pid},${host.child.pid}`) app.quit();
  });
  const initialReturnLink = directorReturnLinkFromArgv(process.argv);
  if (initialReturnLink) queueReturnedFilm(initialReturnLink);
  app.on('activate', showMainWindow);
  app.whenReady().then(start).catch(fatal);
}

function liveWindow() {
  return window && !window.isDestroyed() ? window : null;
}

function showMainWindow() {
  if (quitting) return;
  const current = liveWindow();
  if (current) { current.show(); current.focus(); return; }
  // Host still starting: surface the splash instead of doing nothing, so a
  // second double-click visibly lands on the already-running instance.
  if (splash && !splash.isDestroyed()) { splash.show(); splash.focus(); }
}

// The main window only exists after the Host is ready, which can take a
// while on first portable extraction. Show a splash immediately so the
// user sees the app starting instead of double-clicking again.
function showSplash() {
  if (splash && !splash.isDestroyed()) return;
  splash = new BrowserWindow({ width: 420, height: 180, resizable: false,
    minimizable: false, maximizable: false, title: buildStamp ? `${text().app} ${buildStamp}` : text().app,
    autoHideMenuBar: true, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
  splash.on('closed', () => { splash = undefined; });
  const html = `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;height:100vh;display:flex;flex-direction:column;gap:14px;align-items:center;
      justify-content:center;background:#141414;color:#eceef2;font:15px system-ui,sans-serif}
    .bar{width:220px;height:4px;border-radius:2px;background:#2c2c30;overflow:hidden}
    .bar i{display:block;height:100%;width:40%;border-radius:2px;background:#e8b34b;
      animation:slide 1.2s ease-in-out infinite alternate}
    @keyframes slide{from{transform:translateX(-60%)}to{transform:translateX(210%)}}
  </style><div>${text().starting}</div><div class="bar"><i></i></div>`;
  void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function closeSplash() {
  if (splash && !splash.isDestroyed()) splash.destroy();
  splash = undefined;
}

function queueReturnedFilm(url) {
  filmReturnChain = filmReturnChain.then(async () => {
    try {
      const result = await receiveReturnedFilm(url, { baseDir: join(userData, 'film-returns') });
      const downloadToken = randomUUID();
      filmReturnDownloads.set(downloadToken, { ...result, createdAt: Date.now() });
      const payload = {
        path: result.path,
        title: result.title,
        byteSize: result.byteSize,
        url: `opendirector://app/_returned/${downloadToken}`,
      };
      const current = liveWindow();
      if (filmReturnRendererReady && current) {
        current.webContents.send('desktop:film-returned', payload);
      } else {
        // No canvas is listening (home screen / cold start): queue for
        // the next project open, but say so — a silent queue looks like
        // the return vanished.
        pendingFilmReturns.push(payload);
        log.write(`Returned film queued until a project opens: ${result.path}\n`);
        if (!process.argv.includes('--smoke')) {
          void dialog.showMessageBox(liveWindow() ?? undefined, {
            type: 'info', title: text().app,
            message: text().filmReturnQueued
              .replace('{title}', result.title).replace('{path}', result.path),
            buttons: [text().close],
          });
        }
      }
      showMainWindow();
    } catch {
      // Any web page can fire the protocol; invalid or forged links are
      // dropped silently instead of popping dialogs or focusing the app.
      log.write('Returned film link rejected\n');
    }
  }).catch(() => {});
}

function destroyMainWindow() {
  liveWindow()?.destroy();
}

function trusted(event) {
  const current = liveWindow();
  return !!current && event.sender === current.webContents && event.senderFrame === current.webContents.mainFrame && ownedURL(event.senderFrame.url);
}
ipcMain.on('desktop:locale', (event, value) => {
  if (!trusted(event) || !['en-US', 'zh-CN'].includes(value)) return;
  locale = value;
  writeFileSync(join(userData, 'locale'), value, { mode: 0o600 });
  migration?.localize();
  menu();
});
ipcMain.on('desktop:theme', (event, value) => {
  if (trusted(event) && ['light', 'dark'].includes(value)) { nativeTheme.themeSource = value;
    if (process.platform === 'win32') window.setTitleBarOverlay(windowsCaption());
    applyBackdrop(); }
});
ipcMain.on('desktop:session', (event, value) => {
  const parsed = z.uuid().safeParse(value);
  if (trusted(event) && parsed.success) host.registerSession(parsed.data);
});
ipcMain.handle('desktop:video-playback', (event, project, asset, revision) => {
  if (trusted(event)) return playback.issue(project, asset, revision);
});
ipcMain.on('desktop:legacy-project', (event, value) => {
  const parsed = z.uuid().safeParse(value);
  if (trusted(event) && parsed.success) preferredLegacyProject ??= parsed.data;
});
ipcMain.on('desktop:exporting', (event, value) => {
  if (trusted(event) && typeof value === 'boolean') exporting = value;
});
ipcMain.handle('desktop:open-xingefilm', async (event, request) => {
  if (!trusted(event)) throw new Error('Untrusted sender');
  const landed = await landFilmProject(request, { baseDir: join(userData, 'film-projects') });
  try {
    // Standalone form: 心哥成片台 is a separate app; wake it through its
    // xingefilm:// protocol with the one-time token in the landed project.
    await shell.openExternal(buildFilmOpenUrl(landed.path, landed.token));
    return { path: landed.path, opened: true };
  } catch (error) {
    throw new Error(
      `心哥成片台 could not be opened (${error.message}); project saved at ${landed.path}`);
  }
});
let contactWindow;
function openContactWindow() {
  if (contactWindow && !contactWindow.isDestroyed()) {
    contactWindow.show(); contactWindow.focus(); return contactWindow;
  }
  contactWindow = new BrowserWindow({ width: 460, height: 680, resizable: false,
    minimizable: false, maximizable: false, title: text().contact, autoHideMenuBar: true,
    parent: liveWindow() ?? undefined,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
  contactWindow.on('closed', () => { contactWindow = undefined; });
  contactWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contactWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('https:')) { event.preventDefault(); void shell.openExternal(url); }
    else if (!url.startsWith('file:')) event.preventDefault();
  });
  void contactWindow.loadFile(join(here, 'contact.html'))
    .catch(error => log.write(`Contact window load failed: ${error.message}\n`));
  return contactWindow;
}
ipcMain.handle('desktop:contact', event => {
  if (!trusted(event)) throw new Error('Untrusted sender');
  openContactWindow();
  return true;
});
ipcMain.on('desktop:film-returned-unready', event => {
  if (!trusted(event)) { log.write('Film return unready rejected (untrusted sender)\n'); return; }
  filmReturnRendererReady = false;
  log.write('Film return renderer unready\n');
});
ipcMain.on('desktop:film-returned-ready', event => {
  if (!trusted(event)) { log.write('Film return ready rejected (untrusted sender)\n'); return; }
  filmReturnRendererReady = true;
  log.write('Film return renderer ready\n');
  const current = liveWindow();
  if (!current) return;
  for (const payload of pendingFilmReturns.splice(0)) {
    current.webContents.send('desktop:film-returned', payload);
  }
});

function migrationAction() {
  return { label: migrationMessages[locale].title, click: () => migration?.open(),
    enabled: !!migration && migrationAvailable };
}

// Skill Center account/catalog/run calls proxy through Chromium's network
// stack (net.fetch) so they follow the machine's proxy setup like the
// browser does; Python/Node direct egress failed on the user's PC.
const skillCenterProxy = createSkillCenterProxy({
  // Every base through both stacks: system-proxy first (browser-like),
  // direct for no-proxy users, fallback bases for regions where
  // workers.dev is unreachable. Working channel is remembered.
  channels: [SKILL_CENTER_ADMIN_BASE, ...SKILL_CENTER_FALLBACK_BASES].flatMap(base => [
    { name: `system-proxy:${base}`, base, fetchImpl: channelFetch['system-proxy'] },
    { name: `direct:${base}`, base, fetchImpl: channelFetch.direct },
  ]),
  preferredChannel: preferredChannel
    ? `${preferredChannel}:${SKILL_CENTER_ADMIN_BASE}` : '',
  onChannelSuccess: name => rememberChannel(name.split(':')[0]),
  resolveSavedKey: async () => {
    if (!host?.url) return '';
    const response = await fetch(`${host.url}/api/skill-center/saved-key`, {
      headers: { 'X-OpenDirector-Request': '1', 'X-OpenDirector-Desktop-Internal': '1' },
    });
    if (!response.ok) return '';
    const data = await response.json().catch(() => ({}));
    return typeof data.apiKey === 'string' ? data.apiKey : '';
  },
  log: message => log.write(`${message}\n`),
});
ipcMain.handle('skill-center:request', (event, payload) => {
  if (!trusted(event)) throw new Error('Untrusted sender');
  return skillCenterProxy.request(payload);
});

ipcMain.handle('updates:snapshot', event => trusted(event) && updates.snapshot());
ipcMain.handle('updates:check', event => trusted(event) && updates.check());
ipcMain.handle('updates:automatic', (event, value) =>
  trusted(event) && typeof value === 'boolean' && updates.setAutomatic(value));
ipcMain.handle('updates:skip', (event, version) =>
  trusted(event) && typeof version === 'string' && updates.skip(version));
ipcMain.handle('updates:install', (event, version) =>
  trusted(event) && typeof version === 'string' && updates.install(version));
ipcMain.handle('updates:open', async (event, kind, version) => {
  if (!trusted(event) || !['download', 'release', 'releases'].includes(kind)) return false;
  const url = updates.target(kind, version);
  if (!url) return false;
  try {
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
});

function checkUpdatesItem() {
  return { id: 'check-updates', label: text().checkUpdates, click: () => {
    if (!window || window.isDestroyed()) return;
    window.show();
    window.webContents.send('updates:menu');
    void updates.check();
  } };
}

function commandAction() {
  return { label: text().command, click: manageCommand };
}

function desktopActions() {
  return [
    { label: text().contact, click: () => openContactWindow() },

    migrationAction(),
    commandAction(),
    { label: text().data, enabled: !!workspace, click: () => shell.openPath(workspace) },
    { label: text().logs, click: () => shell.openPath(logs) },
  ];
}

ipcMain.on('desktop:more', event => {
  if (trusted(event) && desktopChrome) Menu.buildFromTemplate(desktopActions()).popup({ window });
});

function windowsCaption() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { height: captionHeight, color: dark ? '#141414' : '#f7f8fa', symbolColor: dark ? '#eceef2' : '#30343c' };
}

function menu() {
  const editing = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'].map(role => ({ role, label: text()[role] }));
  const view = [
    { role: 'togglefullscreen', label: text().fullscreen },
    { role: 'toggleDevTools', label: text().devtools },
  ];
  const quit = { label: text().quit, accelerator: 'CmdOrCtrl+Q', click: () => app.quit() };
  const shortcuts = [...editing, ...view, quit].map(item => ({ ...item, visible: false, acceleratorWorksWhenHidden: true }));
  if (process.platform === 'win32') {
    Menu.setApplicationMenu(Menu.buildFromTemplate(shortcuts));
    return;
  }
  const about = { role: 'about', label: text().app };
  Menu.setApplicationMenu(Menu.buildFromTemplate(process.platform === 'darwin' ? [
    { label: text().app, submenu: [about, checkUpdatesItem(), migrationAction(), commandAction(), quit, ...shortcuts.slice(0, -1)] },
  ] : [
    { label: text().app, submenu: [about, ...desktopActions(), quit] },
    { label: text().edit, submenu: editing },
    { label: text().view, submenu: view },
  ]));
}

async function manageCommand() {
  if (managingCommand) return;
  managingCommand = true;
  try {
    await showCommandGuide({
      show: options => dialog.showMessageBox(window, options),
      text: text(),
      destination: commandPath(homedir()),
      launcher: join(runtime, 'bin', process.platform === 'win32' ? 'opendirector.cmd' : 'opendirector'),
      log,
    });
  } finally {
    managingCommand = false;
  }
}

async function start() {
  showSplash();
  if (portableDataError || portableEnvMissing) {
    const detail = portableDataError
      ? text().portableDataFailed.replace('{path}', join(portableDir, 'data')).replace('{error}', portableDataError.message)
      : text().portableEnvMissing;
    void dialog.showMessageBox(splash && !splash.isDestroyed() ? splash : undefined, { type: 'warning', title: text().app,
      message: text().portableDataFallback.replace('{path}', userData), detail,
      buttons: [text().close] });
  }
  void updates.start();
  powerMonitor.on('resume', updates.resume);
  app.once('will-quit', updates.stop);
  menu();
  const manifest = JSON.parse(readFileSync(join(runtime, 'manifest.json'), 'utf8'));
  if (typeof manifest.python !== 'string' || manifest.python.startsWith('/') || manifest.python.split(/[\\/]/).includes('..')) throw new Error('Invalid runtime Python path');
  if (manifest.version !== 1 || manifest.platform !== process.platform || manifest.arch !== process.arch) throw new Error('Runtime platform does not match this application');
  const resolvedEnv = await resolveHostEnv({ runtimeBin: join(runtime, 'bin'), log });
  // Isolated workspace (userData/workspace): never share ~/.opendirector or
  // the legacy project-location preference with a separate OpenDirector
  // install. First run copies existing projects/settings over; the original
  // directory is left untouched.
  await importLegacyWorkspace({ workspace: join(userData, 'workspace'), legacy: legacyWorkspace(), log: m => log.write(m) });
  const hostEnv = isolatedHostEnv(resolvedEnv, userData, m => log.write(m));
  hostEnv.OPENDIRECTOR_DESKTOP_USER_DATA = userData;
  host = new Host({ python: join(runtime, manifest.python), log,
    env: { ...hostEnv, OPENDIRECTOR_DESKTOP_EXECUTABLE: process.execPath }, updates,
    onExit: () => { if (!quitting) void fatal(new Error(text().interrupted)); },
  });
  ({ workspace, migrationAvailable } = await host.ready);
  const ownedSession = session.fromPartition('persist:opendirector');
  ownedSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    permissionGranted(permission, requestingOrigin));
  ownedSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const live = liveWindow();
    const renderer = live !== null && contents === live.webContents && details.isMainFrame;
    callback(renderer && (permission === 'fullscreen' ?
      ownedURL(details.requestingUrl) : permissionGranted(permission, details.requestingUrl)));
  });
  let projectSubscription;
  ownedSession.protocol.handle('opendirector', request => {
    const returned = new URL(request.url).pathname.match(/^\/_returned\/([0-9a-f-]{36})$/i);
    if (returned && request.method === 'GET') {
      const entry = filmReturnDownloads.get(returned[1]);
      if (!entry || Date.now() - entry.createdAt > 30 * 60 * 1000) {
        filmReturnDownloads.delete(returned[1]);
        return new Response(null, { status: 404 });
      }
      // One-time: a replayed fetch of the same address must not import
      // the same film into the canvas twice.
      filmReturnDownloads.delete(returned[1]);
      const types = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
      return new Response(Readable.toWeb(createReadStream(entry.path)), {
        headers: {
          'content-type': types[extname(entry.path).toLowerCase()] ?? 'application/octet-stream',
          'content-length': String(entry.byteSize),
          'cache-control': 'no-store',
        },
      });
    }
    return proxyRequest(request, host, async (url, options) => {
      const pathname = new URL(url).pathname;
      if (options.method === 'GET' && /^\/api\/creation\/projects\/[^/]+\/subscribe$/.test(pathname)) {
        // Chromium can leave the upstream stream open after the renderer switches projects.
        projectSubscription?.abort();
        projectSubscription = new AbortController();
        options.signal = AbortSignal.any([options.signal, projectSubscription.signal]);
      }
      // Electron net.fetch buffers request streams internally. The private Host
      // upload uses Node fetch to send the body incrementally over loopback.
      // Asset reads use it too so large response bodies reach the renderer.
      const assetMedia = options.method === 'GET' &&
        /^\/api\/creation\/projects\/[^/]+\/assets\/[^/]+\/content$/.test(pathname);
      return options.duplex || assetMedia ? fetch(url, options) : net.fetch(url, options);
    }, playback);
  });
  ownedSession.on('will-download', (_event, item) => item.setSaveDialogOptions({ title: text().save }));
  window = new BrowserWindow({ width: 1440, height: 960, minWidth: 800, minHeight: 600, show: false, title: buildStamp ? `心哥导演台 ${buildStamp}` : '心哥导演台',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 },
      vibrancy: 'sidebar', visualEffectState: 'active', backgroundColor: '#00000000' } : {}),
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: windowsCaption() } : {}),
    webPreferences: { session: ownedSession, preload: join(here, 'preload.cjs'), nodeIntegration: false,
      contextIsolation: true, sandbox: true, webSecurity: true },
  });
  window.on('closed', () => {
    projectSubscription?.abort();
    window = undefined;
  });
  if (process.platform === 'win32') window.setMenuBarVisibility(false);
  if (desktopChrome) {
    const fullscreen = value => liveWindow()?.webContents.send('desktop:fullscreen', value);
    window.on('enter-full-screen', () => fullscreen(true));
    window.on('leave-full-screen', () => fullscreen(false));
    window.webContents.on('did-finish-load', () => { if (liveWindow()) fullscreen(window.isFullScreen()); });
    if (process.platform === 'darwin') {
      for (const event of ['minimize', 'hide', 'restore', 'show']) window.on(event, applyBackdrop);
    }
  }
  const traceURL = url => {
    const target = new URL(url);
    return ownedURL(url) && target.pathname === '/' && target.searchParams.has('traceProject');
  };
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (traceURL(url)) {
      const trace = new BrowserWindow({
        parent: window, width: 1100, height: 760,
        webPreferences: { session: ownedSession, nodeIntegration: false,
          contextIsolation: true, sandbox: true, webSecurity: true },
      });
      if (process.platform !== 'darwin') trace.removeMenu();
      trace.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      trace.webContents.on('will-navigate', (event, target) => {
        if (!traceURL(target)) event.preventDefault();
      });
      void trace.loadURL(url).catch(error => {
        log.write(`Trace window failed: ${error.message}\n`);
        if (!trace.isDestroyed()) trace.destroy();
      });
    } else if (new URL(url).protocol === 'https:') {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  window.webContents.on('did-start-loading', () => { filmReturnRendererReady = false; });
  window.webContents.on('will-navigate', (event, url) => { if (!ownedURL(url)) event.preventDefault(); });
  window.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    exporting = false;
    log.write(`Renderer exited: reason=${reason} exitCode=${exitCode}\n`);
  });
  window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
  migration = migrationWizard({
    parent: window, host, getLocale: () => locale, log,
    preferredProject: () => preferredLegacyProject,
    deferred: () => migrationDeferred,
    setDeferred: value => {
      if (value === migrationDeferred) return;
      migrationDeferred = value;
      try { writeFileSync(deferredMigration, String(value), { mode: 0o600 }); }
      catch { log.write('Legacy migration preference could not be saved\n'); }
    },
    onPublished: () => setImmediate(() => {
      liveWindow()?.webContents.send('desktop:migration-done');
    }),
    onClose: () => { if (!quitting) liveWindow()?.focus(); },
  });
  menu();
  await window.loadURL('opendirector://app/');
  if (quitting || !liveWindow()) { closeSplash(); return; }
  closeSplash();
  showMainWindow();
  if (migrationAvailable && !process.argv.includes('--smoke')) {
    void migration.open({ automatic: true });
  }
  if (process.argv.includes('--smoke')) {
    try {
      // Portable first run has a fresh data/ folder: no seeded model config
      // or media fixtures, so the full onboarding smoke cannot complete.
      // Basic mode verifies what the single-file form must prove on its own:
      // Host ready, workbench interactive, no built-in film runtime, and
      // userData beside the exe. The unpacked build runs the full smoke.
      const basic = process.env.OPENDIRECTOR_DESKTOP_SMOKE_BASIC === '1';
      const result = basic ? await smokeBasic() : await (async () => {
        const { smokeWindow } = await import('../scripts/smoke-window.mjs');
        return smokeWindow({ window, host, getLocale: () => locale });
      })();
      if (app.isPackaged) {
        // smokeWindow ends by closing (hiding) the window to prove the
        // Host survives; the standalone checks click like a real user, so
        // they need a visible window.
        window.show();
        window.focus();
        Object.assign(result, await smokeStandalone(basic));
      }
      for (const event of ['activate', 'second-instance']) {
        window.hide();
        app.emit(event);
        if (!window.isVisible()) throw new Error('Live window did not reopen on ' + event);
      }
      quitting = true;
      destroyMainWindow();
      app.emit('activate');
      app.emit('second-instance');
      result.reactivationDuringShutdown = true;
      if (!(await host.stop())) throw new Error('Host exited without confirming session cleanup');
      log.write(`smoke ${JSON.stringify(result)}\n`, error => app.exit(error ? 1 : 0));
    } catch (error) {
      log.write('Desktop smoke test failed\n');
      // CI receives assertion details on stderr. The persistent log contains
      // only a fixed message because errors can include Host response data.
      console.error(error);
      quitting = true;
      destroyMainWindow();
      await host.stop();
      app.exit(1);
    }
  }
}

function applyBackdrop() {
  if (process.platform !== 'darwin' || !window || window.isDestroyed()) return;
  if (window.isMinimized() || !window.isVisible()) {
    window.setVibrancy(null);
    window.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#202022' : '#eeeef1');
  } else {
    window.setVibrancy('sidebar');
    window.setBackgroundColor('#00000000');
  }
}

// Packaged standalone smoke: the split form must prove, in order, that
// there is no 成片工坊 switch and no bundled film runtime/sidecar, the
// update source is 心哥's own repository, the contact window shows the
// WeChat QR and 心哥 entries, a timeline-export package lands readable
// for the separate 心哥成片台, and a rendered film returned through
// xingedirector:// imports into the open director project.
async function smokeStandalone(basic) {
  const receipt = {};
  const mouseClick = (webContents, point) => {
    webContents.sendInputEvent({ type: 'mouseMove', ...point });
    webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
    webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
  };
  const until = async (check, message, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let value = null;
      try { value = await check(); } catch { /* not yet */ }
      if (value) return value;
      if (Date.now() > deadline) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  // No bundled film runtime in the package, ever: the standalone form
  // must not silently grow the sidecar back.
  const filmRuntime = join(process.resourcesPath, 'film');
  if (existsSync(filmRuntime)) {
    throw new Error(`Bundled film runtime present in standalone package: ${filmRuntime}`);
  }
  receipt.noFilmRuntime = true;
  if (!releasesUrl.startsWith('https://github.com/WuXin1990/OpenDirector/')) {
    throw new Error(`Update source is not 心哥's repository: ${releasesUrl}`);
  }
  receipt.updateSource = releasesUrl;
  // No switch in the UI and no showFilmStudio on the bridge.
  const bridgeState = await window.webContents.executeJavaScript(`(() => ({
    showFilmStudio: typeof window.opendirectorDesktop?.showFilmStudio,
    showContact: typeof window.opendirectorDesktop?.showContact,
    openInXinGeFilm: typeof window.opendirectorDesktop?.openInXinGeFilm,
    switchGroup: !!document.querySelector(
      '[role="group"][aria-label="成片工坊"], [role="group"][aria-label="Film studio"]'),
  }))()`);
  if (bridgeState.showFilmStudio !== 'undefined' || bridgeState.switchGroup) {
    throw new Error(`Film studio switch still present: ${JSON.stringify(bridgeState)}`);
  }
  if (bridgeState.showContact !== 'function' || bridgeState.openInXinGeFilm !== 'function') {
    throw new Error(`Contact / send-to-film bridge missing: ${JSON.stringify(bridgeState)}`);
  }
  receipt.standaloneNoFilmSwitch = true;
  // Contact window: real mouse on the topbar button when a project is
  // open (full smoke), direct open on the welcome screen (basic). The
  // QR image must actually decode and the 心哥 entries must be present.
  if (!basic) {
    const point = await until(() => window.webContents.executeJavaScript(`(() => {
      const button = document.querySelector('.cw-topbar button[data-xinge-contact]');
      if (!button || button.disabled) return null;
      const r = button.getBoundingClientRect();
      const pt = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      return button.contains(document.elementFromPoint(pt.x, pt.y)) ? pt : null;
    })()`), 'Contact button is not reachable by mouse', 30_000);
    mouseClick(window.webContents, point);
    receipt.contactClick = 'mouse';
  } else {
    openContactWindow();
    receipt.contactClick = 'direct-basic';
  }
  await until(() => contactWindow && !contactWindow.isDestroyed()
    && contactWindow.webContents.getURL().endsWith('contact.html'),
    'Contact window did not open');
  const contactState = await until(async () => {
    const state = await contactWindow.webContents.executeJavaScript(`(() => {
      const img = document.querySelector('img[data-wechat-qr]');
      return {
        qrLoaded: !!img && img.complete && img.naturalWidth > 0,
        qrWidth: img?.naturalWidth ?? 0,
        text: document.body.innerText,
        links: [...document.querySelectorAll('a')].map(a => a.href),
      };
    })()`);
    return state.qrLoaded ? state : null;
  }, 'WeChat QR did not load in contact window');
  for (const needle of ['心哥｜一个人做AI漫剧', 'xingeapi.traesite.cn', 'WuXin1990']) {
    if (!contactState.text.includes(needle)) {
      throw new Error(`Contact window missing ${needle}: ${contactState.text.slice(0, 300)}`);
    }
  }
  if (!contactState.links.includes('https://xingeapi.traesite.cn/')
      || !contactState.links.includes('https://github.com/WuXin1990')) {
    throw new Error(`Contact links wrong: ${JSON.stringify(contactState.links)}`);
  }
  receipt.contactWindow = { qrWidth: contactState.qrWidth };
  contactWindow.close();
  // Seed a 1s clip with the bundled ffmpeg: the timeline package's asset
  // and (as the rendered film) the return import's source.
  const smokeDir = join(userData, 'smoke-standalone');
  mkdirSync(join(smokeDir, 'assets'), { recursive: true });
  const clip = join(smokeDir, 'assets', 'clip.mp4');
  const ffmpeg = join(runtime, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const encode = codec => execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=1',
    '-c:v', codec, '-pix_fmt', 'yuv420p', clip], { timeout: 30_000 });
  try { encode('libx264'); } catch { encode('mpeg4'); }
  receipt.ffmpegSample = true;
  const clipBytes = readFileSync(clip);
  // Timeline package landing: the package shape the timeline exporter
  // produces, landed through landFilmProject exactly as 送到成片台精修
  // does before waking 心哥成片台. Readable means film.html carries no
  // placing props the film app rejects and every manifest asset hash
  // matches the landed bytes.
  const landed = await landFilmProject(
    { title: 'smoke-timeline', zip: buildSmokeFilmPackage(clipBytes) },
    { baseDir: join(userData, 'film-projects') });
  const filmHtml = readFileSync(join(landed.path, 'film.html'), 'utf8');
  if (/position\s*:\s*absolute/.test(filmHtml)) {
    throw new Error('Landed film.html carries position:absolute the film app rejects');
  }
  const manifest = JSON.parse(readFileSync(join(landed.path, 'xinge-project.json'), 'utf8'));
  if (manifest.format !== 'xinge-bridge' || !Array.isArray(manifest.assets) || !manifest.assets.length) {
    throw new Error(`Landed manifest invalid: ${JSON.stringify(manifest).slice(0, 200)}`);
  }
  for (const asset of manifest.assets) {
    const landedHash = await sha256File(join(landed.path, ...asset.path.split('/')));
    if (landedHash !== asset.sha256) {
      throw new Error(`Landed asset hash mismatch: ${asset.path}`);
    }
  }
  const openRequest = JSON.parse(
    readFileSync(join(landed.path, 'exchange', 'open-request.json'), 'utf8'));
  if (openRequest.format !== 'xinge-bridge-open' || openRequest.token !== landed.token) {
    throw new Error('Open request token does not match the launch link token');
  }
  receipt.timelineFilmLanding = true;
  if (!basic) {
    // Return import: prepareFilmReturn writes the same exchange request
    // 心哥成片台 writes; the xingedirector:// receiver validates token,
    // path, size, hash and expiry, then the renderer imports it into
    // the open project, proven by the film fingerprint in its assets.
    mkdirSync(join(landed.path, 'exports'), { recursive: true });
    const returnFile = join(landed.path, 'exports', 'smoke-return.mp4');
    writeFileSync(returnFile, clipBytes);
    const fingerprint = 'sha256:' + await sha256File(returnFile);
    const link = await prepareFilmReturn(landed.path);
    if (!link) throw new Error('No rendered film to return from the landed timeline project');
      const canvasProbe = () => window.webContents.executeJavaScript(`(() => {
        const workspace = document.querySelector('.cw-workspace');
        return {
          url: location.href,
          topbar: !!document.querySelector('.cw-topbar'),
          reactFlow: !!document.querySelector('.react-flow'),
          ariaBusy: workspace?.getAttribute('aria-busy') ?? null,
          sidebar: workspace?.dataset.desktopSidebar ?? null,
          homeCards: document.querySelectorAll('.od-home-project').length,
          homeEnabled: document.querySelectorAll('.od-home-project:not(:disabled)').length,
          dialog: document.querySelector('dialog[open]')?.innerText?.slice(0, 200) ?? null,
          bodyTail: document.body.innerText.slice(-400),
        };
      })()`);
      let clickAttempts = 0;
      let lastClickAt = 0;
      let lastTarget = null;
      try {
        await until(async () => {
          const state = await canvasProbe();
          if (filmReturnRendererReady && state.topbar && state.reactFlow
            && state.ariaBusy === 'false') return state;
          if (Date.now() - lastClickAt < 5_000) return false;
          const target = await window.webContents.executeJavaScript(`(() => {
            const selectors = [
              '.od-home-project:not(:disabled)',
              '.od-library-item > button:first-child:not(:disabled)',
              '.od-project-sidebar nav button.od-sidebar-project-select:not(:disabled):not([aria-current="page"])',
            ];
            for (const selector of selectors) {
              const el = document.querySelector(selector);
              if (!el) continue;
              const r = el.getBoundingClientRect();
              if (!r.width || !r.height) continue;
              const p = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              if (p.x < 0 || p.y < 0 || p.x >= innerWidth || p.y >= innerHeight) {
                el.scrollIntoView({ block: 'center' });
                return null;
              }
              if (!el.contains(document.elementFromPoint(p.x, p.y))) continue;
              return { ...p, selector, text: el.innerText?.trim().slice(0, 80) ?? '',
                rect: { x: Math.round(r.x), y: Math.round(r.y),
                  width: Math.round(r.width), height: Math.round(r.height) } };
            }
            return null;
          })()`);
          if (target) {
            clickAttempts += 1;
            lastClickAt = Date.now();
            lastTarget = target;
            mouseClick(window.webContents, target);
          }
          return false;
        }, 'Canvas did not become ready for film return import', 60_000);
      } catch (error) {
        const state = await canvasProbe().catch(() => null);
        throw new Error(`${error.message}; rendererReady=${filmReturnRendererReady}`
          + ` clickAttempts=${clickAttempts} lastTarget=${JSON.stringify(lastTarget)}`
          + ` state=${JSON.stringify(state)}`);
      }
      receipt.filmReturnCanvasClicks = clickAttempts;
      queueReturnedFilm(link);
      const headers = { 'X-OpenDirector-Request': '1' };
      let seenAssets = [];
      try {
        await until(async () => {
          const list = await (await fetch(`${host.url}/api/creation/projects`, { headers })).json();
          seenAssets = [];
          for (const project of list.projects ?? []) {
            const detail = await (await fetch(
              `${host.url}/api/creation/projects/${project.id}`, { headers })).json();
            for (const asset of detail.assets ?? []) {
              seenAssets.push(`${asset.name ?? asset.id}:${String(asset.fingerprint ?? '').slice(0, 19)}`);
              if (asset.fingerprint === fingerprint) return true;
            }
          }
          return false;
        }, 'Returned film was not imported into a director project', 30_000);
      } catch (error) {
        // Say where the chain stopped instead of a bare timeout: was
        // the one-time request consumed, did the film land in
        // film-returns, what does the renderer show, which assets exist.
        const listing = dir => { try { return readdirSync(dir).join(','); } catch { return 'missing'; } };
        const toast = await window.webContents.executeJavaScript(
          `document.body.innerText.slice(-600)`).catch(() => 'unavailable');
        throw new Error(`${error.message}; exchange=[${listing(join(landed.path, 'exchange'))}]`
          + ` film-returns=[${listing(join(userData, 'film-returns'))}]`
          + ` rendererReady=${filmReturnRendererReady} pending=${pendingFilmReturns.length}`
          + ` assets=[${seenAssets.join(',')}] rendererText=${JSON.stringify(toast)}`);
      }
      receipt.filmReturnImport = true;

  }
  return receipt;
}

async function smokeBasic() {
  const deadline = Date.now() + 60_000;
  let health;
  for (;;) {
    health = await window.webContents.executeJavaScript(`(async () => {
      const r = await fetch('/api/health', {headers: {'X-OpenDirector-Request': '1'}});
      const body = await r.json();
      return { status: body.status, buttons: document.querySelectorAll('button').length,
        bridge: !!window.opendirectorDesktop };
    })()`).catch(() => null);
    if (health?.status === 'ok' && health.buttons > 2 && health.bridge) break;
    if (Date.now() > deadline) throw new Error(`Basic smoke workbench not ready: ${JSON.stringify(health)}`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  // The standalone-form proof (no film switch/runtime, contact window,
  // timeline package landing) runs right after this in smokeStandalone.
  if (portableDir && portableData && userData !== portableData) {
    throw new Error(`Portable userData is not beside the exe: ${userData}`);
  }
  return { basic: true, portable: Boolean(portableDir), portableData: Boolean(portableData),
    reactivationDuringShutdown: false };
}

async function fatal(error) {
  if (quitting) return;
  closeSplash();
  log.write(`Host failure: ${error.message}\n`);
  migration?.destroy();
  await host?.stop();
  if (process.argv.includes('--smoke')) { console.error(error); app.exit(1); return; }
  await dialog.showMessageBox({ type: 'error', message: text().startup, detail: `${error.message}\n${logFile}`, buttons: [text().close] });
  quitting = true;
  app.quit();
}

// Keep Electron alive until the explicit quit path finishes stopping the Host.
app.on('window-all-closed', () => {});

// Last-resort cleanup: never leave an orphaned Host holding the local-model
// lock after the main process goes away.
app.on('will-quit', () => {
  closeSplash();
  if (host?.child && host.child.exitCode === null) host.child.kill('SIGKILL');
});

app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  if (quitPending) return;
  quitPending = true;
  void (async () => {
    try {
      const state = await host?.inspect();
      if (exporting || state === null || state && (state.agents || state.generations || state.tools)) {
        const { response } = await dialog.showMessageBox({ type: 'warning', message: text().running,
          buttons: [text().cancel, text().quit], defaultId: 0, cancelId: 0 });
        if (response !== 1) {
          // Update package stays staged; no updater was launched.
          pendingUpdatePlan = null;
          updates.restartCancelled();
          return;
        }
      }
      if (pendingUpdatePlan) {
        const plan = pendingUpdatePlan;
        pendingUpdatePlan = null;
        try {
          await launchUpdater(plan, { waitPid: process.pid });
          log.write(`Update ${plan.version} prepared; independent updater launched, quitting to install\n`);
        } catch (error) {
          log.write(`Could not launch updater for ${plan.version}: ${error.message}\n`);
          updates.restartFailed();
          await dialog.showMessageBox({ type: 'error', title: text().app,
            message: text().updateLaunchFailed, detail: plan.logPath, buttons: [text().close] });
          return;
        }
      }
      quitting = true;
      migration?.destroy();
      destroyMainWindow();
      await host?.stop();
      app.quit();
    } finally { quitPending = false; }
  })();
});
