import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attachWindowSecurity } from './security.js';
import { registerIpcHandlers } from './ipcHandlers.js';
import { createVaultStore } from './vaultStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RENDERER_HTML_PATH = path.resolve(__dirname, '../renderer/index.html');
export const PRELOAD_JS_PATH = path.resolve(__dirname, '../preload/preload.js');
export const TRUSTED_RENDERER_URL = pathToFileURL(RENDERER_HTML_PATH).toString();

export function getSecureWebPreferences(preloadPath = PRELOAD_JS_PATH) {
  return {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    enableRemoteModule: false
  };
}

export async function startApp(electron, opts = {}) {
  const { app, BrowserWindow, ipcMain } = electron;
  const userDataDir = opts.userDataDir || app.getPath('userData');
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
    title: 'ClipVault Desktop',
    webPreferences: getSecureWebPreferences()
  });

  attachWindowSecurity(win, TRUSTED_RENDERER_URL);
  await win.loadFile(RENDERER_HTML_PATH);
  return { win, store };
}
