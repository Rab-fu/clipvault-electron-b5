/**
 * Hardened navigation, popup, permission, and senderFrame origin guards.
 */
function normalizeUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'file:') {
      return `${parsed.protocol}//${parsed.pathname}`;
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function isAllowedSenderUrl(rawUrl, trustedRendererUrl) {
  const candidate = normalizeUrl(rawUrl);
  const trusted = normalizeUrl(trustedRendererUrl);
  if (!candidate || !trusted) return false;
  return candidate === trusted;
}

export function isAllowedNavigationUrl(rawUrl, trustedRendererUrl) {
  return isAllowedSenderUrl(rawUrl, trustedRendererUrl);
}

export function shouldAllowWindowOpen(_details) {
  return { action: 'deny' };
}

const ALLOWED_PERMISSIONS = new Set([]);

export function isPermissionAllowed(permission) {
  return ALLOWED_PERMISSIONS.has(String(permission || ''));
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
