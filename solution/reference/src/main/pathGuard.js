/**
 * Safe export/import path confinement blocking traversal, prefix spoof, null bytes, and symlinks.
 */
import fs from 'node:fs';
import path from 'node:path';

function makeEscapeError(msg) {
  const err = new Error(msg);
  err.code = 'PATH_ESCAPE';
  return err;
}

function isWithinRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function resolveSafeExportPath(allowedRoot, requestedPath) {
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
    throw makeEscapeError('Invalid export path');
  }
  if (requestedPath.includes('\0')) {
    throw makeEscapeError('Null byte in export path');
  }
  if (path.isAbsolute(requestedPath)) {
    throw makeEscapeError('Absolute export paths are forbidden');
  }

  fs.mkdirSync(allowedRoot, { recursive: true });
  const realRoot = fs.realpathSync(path.resolve(allowedRoot));
  const candidate = path.resolve(realRoot, requestedPath);

  if (!isWithinRoot(realRoot, candidate)) {
    throw makeEscapeError('Export path escapes allowed root');
  }

  // Check deepest existing ancestor (or candidate itself) against symlink escapes
  let checkPath = candidate;
  while (!fs.existsSync(checkPath)) {
    const parent = path.dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }
  const realCheck = fs.realpathSync(checkPath);
  if (realCheck !== realRoot && !isWithinRoot(realRoot, realCheck)) {
    throw makeEscapeError('Symlink escapes allowed export root');
  }

  return candidate;
}
