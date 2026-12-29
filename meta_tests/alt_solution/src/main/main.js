import path from 'node:path';
import fs from 'node:fs/promises';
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
  return { win, store, exportRootDir };
}

async function runRealElectronProbe(win, store, app) {
  const dumpPath = process.env.CLIPVAULT_E2E_DUMP;
  const shotPath = process.env.CLIPVAULT_E2E_SCREENSHOT;
  if (!dumpPath) return;

  // Wait for renderer initial load + recovery banner render
  await new Promise((r) => setTimeout(r, 600));

  const domProbe = await win.webContents.executeJavaScript(`
    (async () => {
      const hasClipVault = typeof window.clipVault === 'object' && window.clipVault !== null;
      const hasNodeRequire = typeof window.require !== 'undefined';
      const hasProcess = typeof window.process !== 'undefined';
      const leakedIpc = hasClipVault && ('ipcRenderer' in window.clipVault || 'invoke' in window.clipVault);
      const bannerText = document.getElementById('recovery-banner')?.innerText || '';
      const bannerHidden = document.getElementById('recovery-banner')?.classList.contains('hidden') ?? true;
      const beforeCount = document.querySelectorAll('#clip-list .clip-card').length;

      // Test inline script blocked by CSP
      window.__CSP_INLINE_RAN__ = false;
      const s = document.createElement('script');
      s.textContent = 'window.__CSP_INLINE_RAN__ = true;';
      let cspViolation = null;
      document.addEventListener('securitypolicyviolation', (ev) => {
        cspViolation = { violatedDirective: ev.violatedDirective, blockedURI: ev.blockedURI };
      }, { once: true });
      document.head.appendChild(s);
      await new Promise((r) => setTimeout(r, 80));

      // Test popup blocked by setWindowOpenHandler
      const popup = window.open('https://evil.example/popup', '_blank');

      // Test real IPC create through contextBridge
      const createRes = await window.clipVault.createClip({
        title: 'Electron Real IPC Clip',
        content: 'verified under real Electron sandbox',
        tags: ['electron', 'live'],
        pinned: false
      });
      // Re-trigger search/refresh UI by typing empty search
      const search = document.getElementById('search-input');
      search.value = '';
      search.dispatchEvent(new Event('input'));
      await new Promise((r) => setTimeout(r, 200));
      const afterCount = document.querySelectorAll('#clip-list .clip-card').length;

      return {
        hasClipVault,
        hasNodeRequire,
        hasProcess,
        leakedIpc,
        bannerText,
        bannerHidden,
        beforeCount,
        afterCount,
        createOk: Boolean(createRes?.ok),
        cspInlineRan: Boolean(window.__CSP_INLINE_RAN__),
        cspViolation,
        popupBlocked: popup === null
      };
    })()
  `);

  // Test real will-navigate guard against external origin
  let navBlocked = false;
  try {
    await win.webContents.loadURL('https://evil.example/blocked');
  } catch {
    navBlocked = true;
  }
  const finalUrl = win.webContents.getURL();
  if (finalUrl.startsWith('https://evil.example')) {
    navBlocked = false;
  } else {
    navBlocked = true;
  }

  // Test sender URL guard directly on registered store/renderer origin
  if (shotPath) {
    // Reload clean trusted view before screenshot if needed
    if (!win.webContents.getURL().startsWith('file:')) {
      await win.loadFile(RENDERER_HTML_PATH);
      await new Promise((r) => setTimeout(r, 300));
    }
    const img = await win.webContents.capturePage();
    await fs.writeFile(shotPath, img.toPNG());
  }

  const report = {
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    recoveryInfo: store.getRecoveryInfo(),
    domProbe,
    navBlocked,
    finalUrl
  };
  await fs.writeFile(dumpPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  app.quit();
}

// Launch real Electron lifecycle when executed by the Electron binary
const isElectronMain = Boolean(process.versions.electron) && process.type === 'browser';
if (isElectronMain) {
  const electron = await import('electron');
  const { app, BrowserWindow } = electron;

  app.whenReady().then(async () => {
    const { win, store } = await startApp(electron);
    if (process.env.CLIPVAULT_E2E_DUMP) {
      await runRealElectronProbe(win, store, app);
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
