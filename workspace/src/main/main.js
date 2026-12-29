/**
 * ClipVault Desktop — Electron main process bootstrap (BASELINE — contains security defects).
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attachWindowSecurity } from './security.js';
import { registerIpcHandlers } from './ipcHandlers.js';
import { createVaultStore } from './vaultStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RENDERER_HTML_PATH = path.resolve(__dirname, '../renderer/index.html');
export const PRELOAD_CJS_PATH = path.resolve(__dirname, '../preload/preload.cjs');
export const PRELOAD_JS_PATH = path.resolve(__dirname, '../preload/preload.js');
export const TRUSTED_RENDERER_URL = pathToFileURL(RENDERER_HTML_PATH).toString();

export function getSecureWebPreferences(preloadPath = PRELOAD_CJS_PATH) {
  // BASELINE BUG (D2): insecure Electron webPreferences
  return {
    preload: preloadPath,
    contextIsolation: false,
    nodeIntegration: true,
    nodeIntegrationInWorker: true,
    sandbox: false,
    webSecurity: false,
    allowRunningInsecureContent: true,
    enableRemoteModule: true
  };
}

export async function startApp(electron, opts = {}) {
  const { app, BrowserWindow, ipcMain } = electron;
  const userDataDir = opts.userDataDir || process.env.CLIPVAULT_USER_DATA || app.getPath('userData');
  const exportRootDir = opts.exportRootDir || path.join(userDataDir, 'exports');

  const store = await createVaultStore({
    vaultDir: userDataDir,
    seedPath: opts.seedPath || path.resolve(__dirname, '../../data/seed_clips.json')
  });

  registerIpcHandlers({
    ipcMain,
    store,
    exportRootDir,
    trustedOriginUrl: TRUSTED_RENDERER_URL
  });

  const win = new BrowserWindow({
    width: 1120,
    height: 720,
    show: opts.show !== false && process.env.CLIPVAULT_HEADLESS !== '1',
    title: 'ClipVault Desktop',
    webPreferences: getSecureWebPreferences(opts.preloadPath || PRELOAD_CJS_PATH)
  });

  attachWindowSecurity(win, TRUSTED_RENDERER_URL);
  await win.loadFile(RENDERER_HTML_PATH);
  return { win, store };
}

// Launch real Electron lifecycle when invoked via `npm start` (`electron .`)
const isElectronMain = Boolean(process.versions.electron) && process.type === 'browser';
if (isElectronMain) {
  const electron = await import('electron');
  const { app } = electron;
  app.whenReady().then(async () => {
    await startApp(electron);
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
