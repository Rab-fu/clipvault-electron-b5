/**
 * Hardened preload bridge exposing ONLY allow-listed domain operations.
 * Raw ipcRenderer and generic invoke() are strictly withheld.
 */
export function buildPreloadApi(ipcRenderer) {
  return Object.freeze({
    listClips: (query = '') => ipcRenderer.invoke('clip:list', query),
    createClip: (payload) => ipcRenderer.invoke('clip:create', payload),
    updateClip: (payload) => ipcRenderer.invoke('clip:update', payload),
    deleteClip: (id) => ipcRenderer.invoke('clip:delete', { id }),
    togglePin: (id, expectedRevision = null) => ipcRenderer.invoke('clip:togglePin', { id, expectedRevision }),
    exportClips: (filename) => ipcRenderer.invoke('clip:export', { filename }),
    getRecoveryInfo: () => ipcRenderer.invoke('vault:recoveryInfo')
  });
}

export async function initPreload(contextBridge, ipcRenderer) {
  contextBridge.exposeInMainWorld('clipVault', buildPreloadApi(ipcRenderer));
}
