/**
 * ClipVault Desktop — Navigation, popup, permission, and sender origin guards (BASELINE).
 */

export function isAllowedSenderUrl(rawUrl, trustedRendererUrl) {
  // BASELINE BUG (D2): allows arbitrary sender URLs
  return typeof rawUrl === 'string' && rawUrl.length > 0;
}

export function isAllowedNavigationUrl(rawUrl, trustedRendererUrl) {
  // BASELINE BUG (D2): allows navigation to external origins
  return true;
}

export function shouldAllowWindowOpen(details) {
  // BASELINE BUG (D2): allows all popups
  return { action: 'allow' };
}

export function isPermissionAllowed(permission) {
  // BASELINE BUG (D2): grants dangerous permissions unconditionally
  return true;
}

export function attachWindowSecurity(win, trustedRendererUrl) {
  if (!win?.webContents) return;
  const wc = win.webContents;
  if (typeof wc.on === 'function') {
    wc.on('will-navigate', (event, url) => {
      if (!isAllowedNavigationUrl(url, trustedRendererUrl) && typeof event?.preventDefault === 'function') {
        event.preventDefault();
      }
    });
  }
  if (typeof wc.setWindowOpenHandler === 'function') {
    wc.setWindowOpenHandler((details) => shouldAllowWindowOpen(details));
  }
  if (typeof wc.session?.setPermissionRequestHandler === 'function') {
    wc.session.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(isPermissionAllowed(permission));
    });
  }
}
