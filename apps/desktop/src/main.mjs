import { z } from 'zod';
import { app, BrowserWindow, dialog, ipcMain, Menu, net, powerMonitor, protocol, session, shell, nativeTheme, WebContentsView } from 'electron';
import { createReadStream, createWriteStream, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { join, dirname, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { migrationWizard } from './migration-wizard.mjs';
import { migrationMessages } from './migration-locale.mjs';
import { createUpdates } from './updates.mjs';
import { Host, ownedURL, proxyRequest, videoPlayback } from './host.mjs';
import { resolveHostEnv } from './environment.mjs';
import { messages, localeFor } from './locale.mjs';
import { commandPath } from './command.mjs';
import { showCommandGuide } from './command-guide.mjs';
import { permissionGranted } from './permissions.mjs';
import { buildFilmOpenUrl, directorReturnLinkFromArgv, landFilmProject, receiveReturnedFilm } from './xingefilm-bridge.mjs';
import { buildSmokeFilmPackage, createFilmStudio, filmRuntimeDiagnosis, prepareFilmReturn, sha256File } from './film-studio.mjs';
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
// Portable single-file exe: data lives beside the exe (data/, holding both
// the director userData and film-studio/) so the whole app is one folder the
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
// Built-in 成片工坊: the film engine is a sidecar inside this one app.
const filmRuntimeDir = process.env.XINGE_FILM_RUNTIME
  ?? (app.isPackaged ? join(process.resourcesPath, 'film') : join(here, '..', 'film-runtime'));
const filmStudio = createFilmStudio({
  runtimeDir: filmRuntimeDir,
  dataDir: join(userData, 'film-studio'),
  extraPathDirs: [join(runtime, 'bin')],
  log: message => log.write(`${message}\n`),
});
let filmView;
let filmBarView;
let filmProjectPath = null;
const FILM_BAR_HEIGHT = 44;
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

const updates = createUpdates({
  directory: userData, packaged: app.isPackaged, current: app.getVersion(),
  log: message => log.write(`Updates: ${message}\n`),
  notify: snapshot => {
    if (window && !window.isDestroyed()) window.webContents.send('updates:changed', snapshot);
  },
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
      // A return means "back to the director": if the studio view is up
      // (an external return link while editing there), switch back so the
      // import is actually seen instead of landing behind the film view.
      hideFilmStudio();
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
  // The film bar's labels are baked into its URL; reload it so a language
  // switch does not leave the bar in the old language for the whole run.
  if (filmBarLoaded && filmBarView && !filmBarView.webContents.isDestroyed()) {
    void filmBarView.webContents.loadURL(filmBarUrl())
      .catch(error => log.write(`Film bar reload failed: ${error.message}\n`));
  }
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
  const seq = ++filmShowSeq;
  const landed = await landFilmProject(request, { baseDir: join(userData, 'film-projects') });
  filmProjectPath = landed.path;
  try {
    // One software: open inside the built-in 成片工坊 view, no second app.
    const opened = await filmStudio.openProject(landed.path);
    // The user switched back while the project was landing/opening:
    // respect that instead of pulling the film view up again.
    if (seq === filmShowSeq) await showFilmStudio(opened.url, seq);
    return { path: landed.path, internal: true };
  } catch (error) {
    log.write(`Built-in film studio unavailable: ${error.message}\n`);
  }
  try {
    await shell.openExternal(buildFilmOpenUrl(landed.path, landed.token));
    return { path: landed.path, internal: false };
  } catch (error) {
    throw new Error(
      `XinGe Film Studio could not be opened (${error.message}); project saved at ${landed.path}`);
  }
});
// Shared by the topbar switch and the application menu, so both attach
// the bar immediately, both can be cancelled by switching back while the
// sidecar starts, and neither re-opens the film view after a cancel.
async function requestFilmStudio() {
  const seq = ++filmShowSeq;
  // Attach the bar/view immediately so the click visibly lands while the
  // sidecar starts (first start can take seconds); back works throughout.
  try { ensureFilmViews(); filmBarView?.webContents.send('desktop:film-bar-state', { note: 'starting' }); } catch {}
  const ready = await filmStudio.ensureStarted().catch(error => {
    log.write(`Built-in film studio failed: ${error.message}\n`);
    return filmStudio.status();
  });
  if (seq !== filmShowSeq) return { available: true, cancelled: true };
  if (!ready.available || !ready.running) {
    log.write(`Built-in film studio unavailable: ${JSON.stringify(filmRuntimeDiagnosis(filmRuntimeDir))}\n`);
    hideFilmStudio();
    return { available: false };
  }
  await showFilmStudio(filmStudio.studioUrl(), seq);
  return { available: true };
}
ipcMain.handle('desktop:film-show', async event => {
  if (!trusted(event)) throw new Error('Untrusted sender');
  return requestFilmStudio();
});
ipcMain.on('desktop:film-hide', event => {
  log.write(`Film bar back via IPC (trusted sender: ${event.sender === filmBarView?.webContents})\n`);
  if (event.sender === filmBarView?.webContents) hideFilmStudio();
});
let filmReturning = false;
function returnFilmFromBar() {
  // 连点回传 must not race two return requests over the same file (the
  // second overwrites the first's token and one import is rejected).
  if (filmReturning) return;
  filmReturning = true;
  void (async () => {
    let returned = false;
    try {
      filmBarView?.webContents.send('desktop:film-bar-state', { note: 'returning' });
      // The project on screen wins: it may have been created/opened
      // inside 成片工坊 and never sent from the director timeline, in
      // which case filmProjectPath is stale or null and the old code
      // silently did nothing.
      const current = await filmStudio.currentProject(filmView?.webContents.getURL())
        .catch(() => null);
      const projectPath = current?.path ?? filmProjectPath;
      if (!projectPath) {
        filmBarView?.webContents.send('desktop:film-bar-state', { note: 'openFirst' });
        return;
      }
      filmProjectPath = projectPath;
      const link = await prepareFilmReturn(projectPath, {
        exportsDir: filmStudio.exportsDir, projectName: current?.name ?? null,
      }).catch(error => {
        log.write(`Film return preparation failed: ${error.message}\n`);
        return null;
      });
      if (!link) {
        filmBarView?.webContents.send('desktop:film-bar-state', { note: 'noFilm' });
        return;
      }
      returned = true;
      hideFilmStudio();
      queueReturnedFilm(link);
    } finally {
      filmReturning = false;
      // Clear only the "returning" note; a no-film/open-first note must
      // stay on the bar for the user to read.
      if (returned) filmBarView?.webContents.send('desktop:film-bar-state', { note: null });
    }
  })();
}
ipcMain.on('desktop:film-return', event => {
  if (event.sender === filmBarView?.webContents) returnFilmFromBar();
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


function filmBarUrl() {
  const zh = locale === 'zh-CN';
  const label = zh
    ? { back: '← 导演画布', title: '成片工坊', ret: '回传成片到导演台', none: '还没有渲染好的成片，先在成片工坊导出', starting: '正在启动成片工坊…', openFirst: '先打开一个项目，再回传成片', returning: '正在回传成片…', unavailable: '内置成片工坊运行时未安装' }
    : { back: '← Director canvas', title: 'Film studio', ret: 'Return film to director', none: 'No rendered film yet; export in the film studio first', starting: 'Starting film studio…', openFirst: 'Open a project first, then return its film', returning: 'Returning film…', unavailable: 'The built-in film studio runtime is not installed' };
  // Reserve room for the native caption buttons so 回传 is not covered.
  if (process.platform === 'win32') label.captionPad = '150';
  const url = pathToFileURL(join(here, 'film-bar.html'));
  url.search = new URLSearchParams(label).toString();
  return url.toString();
}

// The bar must NOT sit in the top caption strip: on Windows the hidden
// title bar + overlay owns that non-client area and swallows clicks meant
// for the child view (back/return looked dead on the real machine while
// every synthetic test passed). Offset the bar below the caption height;
// the strip above keeps showing the director topbar.
const FILM_BAR_TOP = process.platform === 'win32' ? captionHeight
  : process.platform === 'darwin' ? 40 : 0;
function layoutFilmViews() {
  const current = liveWindow();
  if (!current || !filmView) return;
  const { width, height } = current.getContentBounds();
  filmBarView?.setBounds({ x: 0, y: FILM_BAR_TOP, width, height: FILM_BAR_HEIGHT });
  const filmTop = FILM_BAR_TOP + FILM_BAR_HEIGHT;
  filmView.setBounds({ x: 0, y: filmTop, width, height: Math.max(0, height - filmTop) });
}

let filmBarLoaded = false;
let filmShowSeq = 0;
// Set when the studio page failed to load or its renderer died: the next
// switch must reload it even though the address is unchanged, or the
// user is stuck on a blank view that no amount of switching fixes.
let filmViewBroken = false;
const escapeBypass = new WeakSet();
function ensureFilmViews() {
  const current = liveWindow();
  if (!current) throw new Error('Main window is not ready');
  if (!filmView) {
    const filmSession = session.fromPartition('persist:film-studio');
    filmView = new WebContentsView({ webPreferences: {
      session: filmSession, nodeIntegration: false, contextIsolation: true,
      sandbox: true, webSecurity: true } });
    filmView.webContents.setWindowOpenHandler(({ url: target }) => {
      if (target.startsWith('https:')) void shell.openExternal(target);
      return { action: 'deny' };
    });
    filmView.webContents.on('will-navigate', (event, target) => {
      if (!/^http:\/\/127\.0\.0\.1:\d+(\/|$)/.test(target)) event.preventDefault();
    });
    filmView.webContents.on('did-finish-load', () => { filmViewBroken = false; });
    filmView.webContents.on('did-fail-load', (_event, errorCode, _desc, _url, isMainFrame) => {
      // -3 is ERR_ABORTED: a load replaced by a newer switch, not a failure.
      if (isMainFrame && errorCode !== -3) filmViewBroken = true;
    });
    filmView.webContents.on('render-process-gone', (_event, { reason }) => {
      filmViewBroken = true;
      log.write(`Film studio renderer exited: ${reason}\n`);
    });
    filmBarView = new WebContentsView({ webPreferences: {
      preload: join(here, 'film-bar-preload.cjs'), nodeIntegration: false,
      contextIsolation: true, sandbox: true } });
    filmBarView.webContents.on('console-message', (_event, _level, message) =>
      log.write(`Film bar: ${message}\n`));
    filmBarView.webContents.on('preload-error', (_event, preloadPath, error) =>
      log.write(`Film bar preload failed (${preloadPath}): ${error.message}\n`));
    filmBarView.webContents.on('render-process-gone', (_event, { reason }) => {
      // Without this the bar stays dead (back/return unclickable) for the
      // rest of the run: filmBarLoaded would never reload it.
      filmBarLoaded = false;
      log.write(`Film bar renderer exited: ${reason}\n`);
      if (liveWindow()?.contentView.children.includes(filmBarView)) {
        filmBarLoaded = true;
        void filmBarView.webContents.loadURL(filmBarUrl())
          .catch(error => { filmBarLoaded = false; log.write(`Film bar reload failed: ${error.message}\n`); });
      }
    });
    filmBarView.webContents.on('will-navigate', (event, target) => {
      if (target.startsWith('xingebar://back')) { event.preventDefault(); log.write('Film bar back via navigation fallback\n'); hideFilmStudio(); }
      else if (target.startsWith('xingebar://return')) {
        event.preventDefault();
        returnFilmFromBar();
      }
    });
    const escapeBack = (event, input) => {
      if (input.type !== 'keyDown' || input.key !== 'Escape'
        || !filmView || !liveWindow()?.contentView.children.includes(filmView)) return;
      const sender = event.sender;
      if (escapeBypass.has(sender)) { escapeBypass.delete(sender); return; }
      event.preventDefault();
      // Escape belongs to the editor first when a dialog/menu is open, a
      // text field has focus, or a preview is fullscreen: swallowing it
      // to switch views made those impossible to dismiss with Escape.
      // Ask the page, and hand the key back when it is the page's.
      void sender.executeJavaScript(`(() => {
        const el = document.activeElement;
        if (document.fullscreenElement) return true;
        if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return true;
        return [...document.querySelectorAll('dialog[open], [role="dialog"], [role="menu"], [role="listbox"]')]
          .some(node => node.getClientRects().length > 0);
      })()`).then(pageOwnsEscape => {
        if (pageOwnsEscape && !sender.isDestroyed()) {
          escapeBypass.add(sender);
          sender.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
          sender.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        } else {
          log.write('Film studio hidden via Escape\n');
          hideFilmStudio();
        }
      }).catch(() => { log.write('Film studio hidden via Escape\n'); hideFilmStudio(); });
    };
    filmView.webContents.on('before-input-event', escapeBack);
    filmBarView.webContents.on('before-input-event', escapeBack);
    liveWindow()?.webContents.on('before-input-event', escapeBack);
  }
  // Attach BEFORE any page load: awaiting loadURL first meant a slow
  // sidecar/page left the switch looking dead (卡死) with no feedback,
  // and a load that never finishes hung the switch forever.
  const children = current.contentView.children;
  if (!children.includes(filmView) || !children.includes(filmBarView)) {
    // Re-attach in order (bar on top) whichever of the two is missing;
    // checking only the film view left a missing bar missing forever.
    if (children.includes(filmBarView)) current.contentView.removeChildView(filmBarView);
    if (!children.includes(filmView)) current.contentView.addChildView(filmView);
    current.contentView.addChildView(filmBarView);
  }
  layoutFilmViews();
  current.show();
  current.focus();
  if (!filmBarLoaded) {
    filmBarLoaded = true;
    void filmBarView.webContents.loadURL(filmBarUrl())
      .catch(error => { filmBarLoaded = false; log.write(`Film bar load failed: ${error.message}\n`); });
  }
  return current;
}

async function showFilmStudio(url, seq = ++filmShowSeq) {
  ensureFilmViews();
  filmBarView?.webContents.send('desktop:film-bar-state', { note: 'starting' });
  if (url && (filmView.webContents.getURL() !== url || filmViewBroken)) {
    filmViewBroken = false;
    // Never let a hung page load hang the switch: race a timeout, the
    // view is already attached and keeps loading in place.
    await Promise.race([
      filmView.webContents.loadURL(url).catch(error =>
        log.write(`Film studio load failed: ${error.message}\n`)),
      new Promise(resolve => setTimeout(resolve, 15_000)),
    ]);
  }
  if (seq !== filmShowSeq) return; // user already switched back
  filmBarView?.webContents.send('desktop:film-bar-state', { note: null });
  filmView.webContents.focus();
}

function hideFilmStudio() {
  filmShowSeq += 1;
  const current = liveWindow();
  if (current && filmView
    && (current.contentView.children.includes(filmView)
      || current.contentView.children.includes(filmBarView))) {
    log.write('Hiding film studio, back to director canvas\n');
    if (current.contentView.children.includes(filmBarView)) {
      current.contentView.removeChildView(filmBarView);
    }
    if (current.contentView.children.includes(filmView)) {
      current.contentView.removeChildView(filmView);
    }
  }
  current?.webContents.focus();
}

function migrationAction() {
  return { label: migrationMessages[locale].title, click: () => migration?.open(),
    enabled: !!migration && migrationAvailable };
}

ipcMain.handle('updates:snapshot', event => trusted(event) && updates.snapshot());
ipcMain.handle('updates:check', event => trusted(event) && updates.check());
ipcMain.handle('updates:automatic', (event, value) =>
  trusted(event) && typeof value === 'boolean' && updates.setAutomatic(value));
ipcMain.handle('updates:skip', (event, version) =>
  trusted(event) && typeof version === 'string' && updates.skip(version));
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
    { label: text().directorCanvas, click: () => hideFilmStudio() },
    { label: text().filmStudio, click: () => {
      void requestFilmStudio()
        .then(result => {
          if (!result.available) {
            void dialog.showMessageBox(liveWindow() ?? undefined, {
              type: 'warning', title: text().filmStudio,
              message: locale === 'zh-CN'
                ? '内置成片工坊运行时未安装，请使用完整安装包'
                : 'The built-in film studio runtime is not installed; use the full installer',
              buttons: [text().close],
            });
          }
        })
        .catch(error => log.write(`Built-in film studio failed: ${error.message}\n`));
    } },
    checkUpdatesItem(),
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
  const backShortcut = { label: text().directorCanvas, accelerator: 'CmdOrCtrl+Shift+B',
    click: () => hideFilmStudio() };
  const shortcuts = [...editing, ...view, backShortcut, quit].map(item => ({ ...item, visible: false, acceleratorWorksWhenHidden: true }));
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
  window.on('resize', layoutFilmViews);
  window.on('closed', () => {
    projectSubscription?.abort();
    filmView = undefined;
    filmBarView = undefined;
    filmBarLoaded = false;
    filmViewBroken = false;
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
      // Host ready, workbench interactive, built-in film runtime present,
      // and userData beside the exe. The unpacked build runs the full smoke.
      const basic = process.env.OPENDIRECTOR_DESKTOP_SMOKE_BASIC === '1';
      const result = basic ? await smokeBasic() : await (async () => {
        const { smokeWindow } = await import('../scripts/smoke-window.mjs');
        return smokeWindow({ window, host, getLocale: () => locale });
      })();
      if (app.isPackaged) {
        // smokeWindow ends by closing (hiding) the window to prove the
        // Host survives; the film switch clicks must land on a visible
        // window like a real user's, not a hidden one.
        window.show();
        window.focus();
        Object.assign(result, await smokeFilmStudio(basic));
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

// Packaged film-studio smoke: one sidecar session proving, in order, the
// real-mouse switch roundtrip (topbar 成片工坊 button in, film-bar back
// button out), a film project actually opening, a timeline-export package
// landing and opening, optionally a real render to MP4 (gated: first run
// may download the renderer's headless Chromium), and the rendered film
// returning into the director project as an imported asset.
async function smokeFilmStudio(basic) {
  const receipt = {};
  const mouseClick = (webContents, point) => {
    webContents.sendInputEvent({ type: 'mouseMove', ...point });
    webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
    webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
  };
  const until = async (check, message, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // check may be synchronous (view attached? URL matches?): calling
      // .catch on its boolean/undefined result threw TypeError and killed
      // the whole smoke at the first sync check.
      let value = null;
      try { value = await check(); } catch { /* not yet */ }
      if (value) return value;
      if (Date.now() > deadline) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  try {
    const childCount = window.contentView.children.length;
    for (let round = 0; round < 2; round += 1) {
      if (basic) {
        // Basic mode sits on the welcome screen: no topbar switch exists
        // yet, so show the studio directly. The back click below is
        // still real mouse input at the bar button's actual rect.
        const ready = await filmStudio.ensureStarted();
        if (!ready.available || !ready.running) {
          throw new Error(`Built-in film studio did not start: ${JSON.stringify(filmRuntimeDiagnosis(filmRuntimeDir))}`);
        }
        await showFilmStudio(filmStudio.studioUrl());
        receipt.filmSwitchForward = 'direct-basic';
      } else {
        // Real mouse on the topbar switch (not showFilmStudio() called
        // directly, not DOM click): the first click also starts the
        // sidecar through the same IPC the user triggers.
        const point = await until(() => window.webContents.executeJavaScript(`(() => {
          const group = document.querySelector(
            '.cw-topbar [role="group"][aria-label="成片工坊"], .cw-topbar [role="group"][aria-label="Film studio"]');
          const button = group?.querySelector('button[aria-pressed="false"]');
          if (!button || button.disabled) return null;
          const r = button.getBoundingClientRect();
          const p = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          return button.contains(document.elementFromPoint(p.x, p.y)) ? p : null;
        })()`), 'Film studio switch button is not reachable by mouse', 30_000);
        mouseClick(window.webContents, point);
        receipt.filmSwitchForward = 'mouse';
      }
      await until(() => filmView && window.contentView.children.includes(filmView),
        `Film view not attached after switch (round ${round})`, 30_000);
      const ready = await filmStudio.ensureStarted();
      if (!ready.available || !ready.running || !ready.origin) {
        throw new Error(`Built-in film studio did not start: ${JSON.stringify(filmRuntimeDiagnosis(filmRuntimeDir))}`);
      }
      await until(() => filmView.webContents.getURL().startsWith(ready.origin),
        `Film view did not load the studio origin (round ${round}): ${filmView?.webContents.getURL() ?? 'no film view'}`);
      // Real mouse input at the back button's actual rect (not DOM
      // click, not Escape fallback: Escape masked a dead back button in
      // CI while the real machine could not switch back at all).
      const rect = await until(() => filmBarView.webContents.executeJavaScript(
        `(() => { const el = document.getElementById('back');
           if (!el) return null;
           const r = el.getBoundingClientRect();
           return r.width ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null; })()`),
        'Film bar back button did not appear');
      mouseClick(filmBarView.webContents, rect);
      await until(() => !window.contentView.children.includes(filmView),
        `Back button did not switch back (round ${round})`, 10_000);
    }
    if (window.contentView.children.length !== childCount) {
      throw new Error('View count grew across switch roundtrips');
    }
    receipt.filmSwitchBack = true;
    receipt.filmStudio = true;
    await filmStudio.verifyProjectOpen();
    receipt.filmProjectOpen = true;

    // Seed a 1s clip with the bundled ffmpeg: it is the timeline
    // package's asset, the render's source, and (unrendered) the film
    // returned below, so each step consumes the previous step's output.
    const smokeDir = filmStudio.smokeProjectDir();
    mkdirSync(join(smokeDir, 'assets'), { recursive: true });
    const clip = join(smokeDir, 'assets', 'clip.mp4');
    const ffmpeg = join(runtime, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    const encode = codec => execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=1',
      '-c:v', codec, '-pix_fmt', 'yuv420p', clip], { timeout: 30_000 });
    try { encode('libx264'); } catch { encode('mpeg4'); }
    receipt.ffmpegSample = true;
    const clipBytes = readFileSync(clip);

    // Timeline export landing: the package shape the timeline exporter
    // produces, landed through landFilmProject and opened in Studio.
    const landed = await landFilmProject(
      { title: 'smoke-timeline', zip: buildSmokeFilmPackage(clipBytes) },
      { baseDir: join(userData, 'film-projects') });
    filmProjectPath = landed.path;
    // Readable, not just opened: /api/open answers an id even when
    // Studio judges the film unreadable, which is how a package whose
    // clip style carried position:absolute passed this step and only
    // failed later, at return import.
    await filmStudio.verifyProjectReadable(landed.path);
    receipt.timelineFilmLanding = true;

    let filmFile = null;
    if (!basic && process.env.OPENDIRECTOR_DESKTOP_SMOKE_RENDER === '1') {
      const rendered = await filmStudio.renderSampleFilm();
      filmFile = rendered.file;
      receipt.filmRender = { relative: rendered.relative, byteSize: rendered.byteSize };
    }
    if (!basic) {
      // Return import: prepareFilmReturn + the xingedirector:// receiver
      // + renderer import into the current project, proven by the film's
      // fingerprint appearing among the project's assets.
      if (!filmFile) {
        mkdirSync(join(smokeDir, 'exports'), { recursive: true });
        filmFile = join(smokeDir, 'exports', 'smoke-return.mp4');
        writeFileSync(filmFile, clipBytes);
      }
      // Return from the landed timeline project itself (the render
      // sample lives in the smoke project; copy its film over), so
      // send → readable in Studio → return → import is one chain on
      // one project, as the user's 送到成片台精修 → 回传 is.
      mkdirSync(join(landed.path, 'exports'), { recursive: true });
      const returnFile = join(landed.path, 'exports', 'smoke-return.mp4');
      writeFileSync(returnFile, readFileSync(filmFile));
      const fingerprint = 'sha256:' + await sha256File(returnFile);
      const link = await prepareFilmReturn(landed.path);
      if (!link) throw new Error('No rendered film to return from the landed timeline project');
      // The return imports into the open project: the renderer only
      // registers its film-returned listener inside the canvas, so
      // returning from the home screen queues forever (run24). Walk
      // the user's real path — open a project first (real mouse on
      // the home project card when on home), wait for the canvas
      // listener and a ready document, then return.
      //
      // Run25 sat here for the full timeout: the old code clicked the
      // first element matching a combined selector exactly once —
      // which can be a disabled card (home busy / canvas switching),
      // the already-current sidebar project (a no-op reopen that
      // never re-registers a mount-only listener), or a card whose
      // click was swallowed — then waited blind. Now: only enabled,
      // visible, non-current targets are clicked, a click that does
      // not transition is retried like a user would (every 5s, final
      // assertions unchanged), readiness means topbar + react-flow +
      // workspace aria-busy=false (ready && !switching; the old
      // save-status presence proved neither), and a timeout reports
      // the page state and last click target instead of a bare line.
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
  } finally {
    await filmStudio.stop();
  }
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
  // The 成片工坊 sidecar start/health/project-open proof runs right after
  // this in smokeFilmStudio (basic mode included): checking only
  // manifest.json let a broken runtime pass CI and fail on real machines.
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
        if (response !== 1) return;
      }
      quitting = true;
      migration?.destroy();
      destroyMainWindow();
      await filmStudio.stop();
      await host?.stop();
      app.quit();
    } finally { quitPending = false; }
  })();
});
