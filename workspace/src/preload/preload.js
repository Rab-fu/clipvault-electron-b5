/**
 * ClipVault Desktop — Preload bridge (BASELINE — leaks raw ipcRenderer.invoke).
 */
export function buildPreloadApi(ipcRenderer) {
  // BASELINE BUG (D2): exposes raw arbitrary channel invocation & ipcRenderer reference
  return {
    ipcRenderer,
    invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    listClips: (query) => ipcRenderer.invoke('clip:list', query),
    createClip: (payload) => ipcRenderer.invoke('clip:create', payload),
    updateClip: (payload) => ipcRenderer.invoke('clip:update', payload),
    deleteClip: (id) => ipcRenderer.invoke('clip:delete', { id }),
    togglePin: (id, expectedRevision) => ipcRenderer.invoke('clip:togglePin', { id, expectedRevision }),
    exportClips: (filename) => ipcRenderer.invoke('clip:export', { filename }),
    getRecoveryInfo: () => ipcRenderer.invoke('vault:recoveryInfo')
  };
}

export async function initPreload(contextBridge, ipcRenderer) {
  contextBridge.exposeInMainWorld('clipVault', buildPreloadApi(ipcRenderer));
}
