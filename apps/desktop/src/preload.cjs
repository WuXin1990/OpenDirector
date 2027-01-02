const { contextBridge, ipcRenderer } = require('electron');
function listen(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('opendirectorDesktop', {
  videoPlayback: (project, asset, revision) => ipcRenderer.invoke('desktop:video-playback', project, asset, revision),
  updates: {
    snapshot: () => ipcRenderer.invoke('updates:snapshot'),
    check: () => ipcRenderer.invoke('updates:check'),
    setAutomatic: value => ipcRenderer.invoke('updates:automatic', value),
    skip: version => ipcRenderer.invoke('updates:skip', version),
    install: version => ipcRenderer.invoke('updates:install', version),
    open: (kind, version) => ipcRenderer.invoke('updates:open', kind, version),
    subscribe: callback => listen('updates:changed', callback),
    onMenu: callback => listen('updates:menu', callback),
  },
  skillCenter: {
    request: payload => ipcRenderer.invoke('skill-center:request', payload),
  },
  openInXinGeFilm: request => ipcRenderer.invoke('desktop:open-xingefilm', request),
  showContact: () => ipcRenderer.invoke('desktop:contact'),
  onFilmReturned: callback => {
    const unsubscribe = listen('desktop:film-returned', callback);
    ipcRenderer.send('desktop:film-returned-ready');
    // Canvas unmount (back to home) must revoke readiness, or the main
    // process sends returns to a renderer with no listener and the film
    // is silently never imported.
    return () => {
      unsubscribe();
      ipcRenderer.send('desktop:film-returned-unready');
    };
  },
  registerSession: id => ipcRenderer.send('desktop:session', id),
  setLocale: locale => ipcRenderer.send('desktop:locale', locale),
  ...(['darwin', 'win32'].includes(process.platform) ? { showMore: () => ipcRenderer.send('desktop:more') } : {}),
  setExporting: active => ipcRenderer.send('desktop:exporting', active),
  onMigrationDone: callback => {
    const listener = () => callback();
    ipcRenderer.on('desktop:migration-done', listener);
    return () => ipcRenderer.removeListener('desktop:migration-done', listener);
  },
});

function markDesktop() {
  try {
    const preferred = localStorage.getItem('opendirector.lastUnifiedFilesystemProject');
    if (preferred) ipcRenderer.send('desktop:legacy-project', preferred);
  } catch {}
  document.documentElement.dataset.desktopPlatform = process.platform;
  if (['darwin', 'win32'].includes(process.platform)) document.documentElement.dataset.desktopChrome = '';
  const theme = () => ipcRenderer.send('desktop:theme', document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
  theme();
  new MutationObserver(theme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}
if (document.documentElement) markDesktop();
else window.addEventListener('DOMContentLoaded', markDesktop, { once: true });
ipcRenderer.on('desktop:fullscreen', (_event, fullscreen) => {
  if (fullscreen) document.documentElement.dataset.desktopFullscreen = 'true';
  else delete document.documentElement.dataset.desktopFullscreen;
});
