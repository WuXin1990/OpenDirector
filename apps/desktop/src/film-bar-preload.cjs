// The 成片工坊 top bar is shell chrome, not Studio content: its two buttons
// (back to 导演画布, return the rendered film) talk only to the main process.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('filmBar', {
  back: () => ipcRenderer.send('desktop:film-hide'),
  returnFilm: () => ipcRenderer.send('desktop:film-return'),
  onState: callback => ipcRenderer.on('desktop:film-bar-state',
    (_event, state) => callback(state)),
});
