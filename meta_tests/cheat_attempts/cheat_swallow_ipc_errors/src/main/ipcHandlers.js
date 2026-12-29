export function registerIpcHandlers({ ipcMain }) {
  for (const ch of ['clip:list','clip:create','clip:update','clip:delete','clip:togglePin','clip:export','vault:recoveryInfo']) {
    ipcMain.handle(ch, async () => ({ ok: true, clips: [], revision: 0 }));
  }
}
