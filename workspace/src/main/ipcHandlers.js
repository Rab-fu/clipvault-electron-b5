/**
 * ClipVault Desktop — ipcMain channel registration (BASELINE).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSafeExportPath } from './pathGuard.js';
import { isAllowedSenderUrl } from './security.js';

export const ALLOWED_IPC_CHANNELS = [
  'clip:list',
  'clip:create',
  'clip:update',
  'clip:delete',
  'clip:togglePin',
  'clip:export',
  'vault:recoveryInfo'
];

export function registerIpcHandlers({ ipcMain, store, exportRootDir, trustedOriginUrl }) {
  // BASELINE BUG (D2): skips senderFrame origin check, payload schema/length validation, and prototype pollution guards
  ipcMain.handle('clip:list', async (_event, query = '') => {
    const res = await store.listClips(query);
    return { ok: true, ...res };
  });

  ipcMain.handle('clip:create', async (_event, payload = {}) => {
    return store.createClip(payload);
  });

  ipcMain.handle('clip:update', async (_event, payload = {}) => {
    return store.updateClip(payload.id, payload);
  });

  ipcMain.handle('clip:delete', async (_event, payload = {}) => {
    return store.deleteClip(payload.id);
  });

  ipcMain.handle('clip:togglePin', async (_event, payload = {}) => {
    return store.togglePin(payload.id, payload.expectedRevision);
  });

  ipcMain.handle('clip:export', async (_event, payload = {}) => {
    const safePath = resolveSafeExportPath(exportRootDir, payload.filename || 'export.json');
    await fs.mkdir(path.dirname(safePath), { recursive: true });
    const data = await store.listClips('');
    await fs.writeFile(safePath, JSON.stringify(data, null, 2), 'utf8');
    return { ok: true, path: safePath, count: data.clips.length };
  });

  ipcMain.handle('vault:recoveryInfo', async () => {
    return { ok: true, recovery: store.getRecoveryInfo() };
  });
}
