/**
 * ClipVault Desktop — Export/import path confinement helper (BASELINE).
 */
import path from 'node:path';

export function resolveSafeExportPath(allowedRoot, requestedPath) {
  // BASELINE BUG (D2): vulnerable to prefix spoof (/tmp/safe-evil), null bytes, and symlink escape
  const base = path.resolve(allowedRoot);
  const target = path.resolve(base, String(requestedPath || ''));
  if (!target.startsWith(base)) {
    const err = new Error('Path outside export root');
    err.code = 'PATH_ESCAPE';
    throw err;
  }
  return target;
}
