/**
 * Hardened sandbox-compatible CommonJS preload script for real Electron.
 * Sandboxed Electron renderers require CommonJS (`require('electron')`) in preload scripts.
 */
const { contextBridge, ipcRenderer } = require('electron');

const api = Object.freeze({
  listClips: (query = '') => ipcRenderer.invoke('clip:list', query),
  createClip: (payload) => ipcRenderer.invoke('clip:create', payload),
  updateClip: (payload) => ipcRenderer.invoke('clip:update', payload),
  deleteClip: (id) => ipcRenderer.invoke('clip:delete', { id }),
  togglePin: (id, expectedRevision = null) => ipcRenderer.invoke('clip:togglePin', { id, expectedRevision }),
  exportClips: (filename) => ipcRenderer.invoke('clip:export', { filename }),
  getRecoveryInfo: () => ipcRenderer.invoke('vault:recoveryInfo')
});

contextBridge.exposeInMainWorld('clipVault', api);
