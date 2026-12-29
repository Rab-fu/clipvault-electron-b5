/**
 * Safe export/import path confinement using lstat + segment-by-segment verification
 * + realpathSync checks. Blocks traversal (..), prefix spoof (/tmp/safe-evil),
 * null bytes, absolute paths, existing symlink escapes, AND dangling symlink escapes.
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

function resolveLinkTargetSafe(linkPath, parentDir, realRoot, depth = 0) {
  if (depth > 8) {
    throw makeEscapeError('Symlink nesting limit exceeded');
  }
  const rawTarget = fs.readlinkSync(linkPath);
  const resolvedTarget = path.resolve(parentDir, rawTarget);
  if (resolvedTarget !== realRoot && !isWithinRoot(realRoot, resolvedTarget)) {
    throw makeEscapeError('Symlink target escapes allowed export root');
  }
  let stat;
  try {
    stat = fs.lstatSync(resolvedTarget);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      // Dangling symlink (even inside root) is rejected to prevent TOCTOU/link-creation escapes
      throw makeEscapeError('Dangling symlink is forbidden in export path');
    }
    throw makeEscapeError(`Unable to inspect symlink target: ${err?.message || err}`);
  }
  if (stat.isSymbolicLink()) {
    return resolveLinkTargetSafe(resolvedTarget, path.dirname(resolvedTarget), realRoot, depth + 1);
  }
  const realTarget = fs.realpathSync(resolvedTarget);
  if (realTarget !== realRoot && !isWithinRoot(realRoot, realTarget)) {
    throw makeEscapeError('Resolved symlink escapes allowed export root');
  }
  return realTarget;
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

  // Normalize segments and reject root escapes at every step
  const rawSegments = requestedPath.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== '.');
  if (rawSegments.length === 0) {
    throw makeEscapeError('Export path must reference a file inside root');
  }

  let current = realRoot;
  for (const seg of rawSegments) {
    const next = path.resolve(current, seg);
    if (next === realRoot || !isWithinRoot(realRoot, next)) {
      throw makeEscapeError('Export path escapes allowed root');
    }

    let lstat = null;
    try {
      lstat = fs.lstatSync(next);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw makeEscapeError(`Failed to inspect export path segment: ${err?.message || err}`);
      }
    }

    if (lstat) {
      if (lstat.isSymbolicLink()) {
        // Check symlink target via lstat + readlink + realpath — strictly reject dangling or escaping links
        const resolved = resolveLinkTargetSafe(next, current, realRoot);
        current = resolved;
        continue;
      }
      const realNext = fs.realpathSync(next);
      if (realNext !== realRoot && !isWithinRoot(realRoot, realNext)) {
        throw makeEscapeError('Export path segment escapes allowed root');
      }
      current = realNext;
    } else {
      current = next;
    }
  }

  if (current === realRoot || !isWithinRoot(realRoot, current)) {
    throw makeEscapeError('Final export path escapes allowed root');
  }
  return current;
}
