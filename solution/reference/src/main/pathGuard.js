/**
 * Safe export/import path confinement (v1.2 — TOCTOU-free write phase).
 *
 * - `resolveSafeExportPath(root, rel)` validates path syntax, traversal (..),
 *   prefix spoof (/tmp/safe-evil), null bytes, absolute paths, existing symlink
 *   escapes, and dangling symlink escapes via lstat + segment walk + realpath.
 * - `writeSafeExportFile(root, rel, content, opts)` eliminates check-then-use
 *   races by pinning directory file descriptors step-by-step on Linux via
 *   `/proc/self/fd/<dirfd>/<segment>` with `O_DIRECTORY | O_NOFOLLOW` and writing
 *   to a temp file opened with `O_CREAT | O_EXCL | O_NOFOLLOW` + fsync + atomic
 *   rename anchored to the pinned parent `dirfd`. Even if a directory or leaf
 *   is swapped for a symlink between validation and write, the kernel refuses
 *   to follow the symlink or writes strictly within the pinned genuine inode —
 *   NEVER creating or modifying files outside `allowedRoot`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HAS_PROC_SELF_FD = fs.existsSync('/proc/self/fd');
const O_DIR_NOFOLLOW =
  fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW || 0);
const O_FILE_CREATE_EXCL_NOFOLLOW =
  fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

function makeEscapeError(msg) {
  const err = new Error(msg);
  err.code = 'PATH_ESCAPE';
  return err;
}

function isWithinRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function validateRelativeSegments(requestedPath) {
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
    throw makeEscapeError('Invalid export path');
  }
  if (requestedPath.includes('\0')) {
    throw makeEscapeError('Null byte in export path');
  }
  if (path.isAbsolute(requestedPath)) {
    throw makeEscapeError('Absolute export paths are forbidden');
  }
  // Reject any '..' traversal segments outright before normalizing
  const parts = requestedPath.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== '.');
  if (parts.length === 0) {
    throw makeEscapeError('Export path must reference a file inside root');
  }
  for (const seg of parts) {
    if (seg === '..') {
      throw makeEscapeError('Parent traversal (..) escapes allowed export root');
    }
    if (seg.includes('\0')) {
      throw makeEscapeError('Null byte in export path segment');
    }
  }
  return parts;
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
  const segments = validateRelativeSegments(requestedPath);

  fs.mkdirSync(allowedRoot, { recursive: true });
  const realRoot = fs.realpathSync(path.resolve(allowedRoot));

  let current = realRoot;
  for (const seg of segments) {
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
        // Strictly reject dangling or escaping symlinks (and keep non-escaping check consistent)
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

function isSymlinkOpenError(err) {
  const c = err?.code;
  return c === 'ELOOP' || c === 'ENOTDIR' || c === 'EISDIR';
}

function openDirNoFollow(dirPath) {
  try {
    return fs.openSync(dirPath, O_DIR_NOFOLLOW);
  } catch (err) {
    if (isSymlinkOpenError(err)) {
      throw makeEscapeError(`Symlink or non-directory blocked in export path: ${dirPath}`);
    }
    throw err;
  }
}

function writeViaPinnedDirFd(realRoot, segments, content, onBeforeWrite) {
  const parentSegments = segments.slice(0, -1);
  const leafName = segments[segments.length - 1];

  // Validate upfront with resolveSafeExportPath as first line of defense
  const expectedPath = resolveSafeExportPath(realRoot, segments.join(path.sep));

  // Optional test seam simulating directory/symlink swap AFTER validation and BEFORE write
  if (typeof onBeforeWrite === 'function') {
    onBeforeWrite({ allowedRoot: realRoot, targetPath: expectedPath, stage: 'after_validate' });
  }

  // Re-anchor on genuine root fd using O_DIRECTORY | O_NOFOLLOW at EVERY step
  const rootFd = openDirNoFollow(realRoot);
  let curFd = rootFd;
  const openedFds = [rootFd];

  try {
    for (const seg of parentSegments) {
      const childRef = `/proc/self/fd/${curFd}/${seg}`;
      let nextFd;
      try {
        nextFd = openDirNoFollow(childRef);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          try {
            fs.mkdirSync(childRef, { recursive: false, mode: 0o700 });
          } catch (mkErr) {
            if (mkErr?.code !== 'EEXIST') throw mkErr;
          }
          // Re-open with O_DIRECTORY | O_NOFOLLOW (never trusts mkdir blindly)
          nextFd = openDirNoFollow(childRef);
        } else {
          throw err;
        }
      }
      openedFds.push(nextFd);
      curFd = nextFd;
    }

    // Verify leaf is not an existing symlink or directory before writing
    const leafRef = `/proc/self/fd/${curFd}/${leafName}`;
    try {
      const st = fs.lstatSync(leafRef);
      if (st.isSymbolicLink() || st.isDirectory()) {
        throw makeEscapeError('Refusing to overwrite symlink or directory in export path');
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    // Optional test seam simulating race right after parentDir fd is pinned
    if (typeof onBeforeWrite === 'function') {
      onBeforeWrite({ allowedRoot: realRoot, targetPath: expectedPath, stage: 'after_pin' });
    }

    // Verify pinned dir inode still resolves to the exact expected dir inside realRoot
    // (guards against both rename-outside-root and rename-out + symlink-swap attacks)
    const expectedParentDir = parentSegments.length > 0 ? path.join(realRoot, ...parentSegments) : realRoot;
    try {
      const pinnedRealDir = fs.readlinkSync(`/proc/self/fd/${curFd}`);
      if (
        pinnedRealDir.endsWith(' (deleted)') ||
        pinnedRealDir !== expectedParentDir ||
        (pinnedRealDir !== realRoot && !isWithinRoot(realRoot, pinnedRealDir))
      ) {
        throw makeEscapeError('Pinned export directory changed or escaped allowed root');
      }
    } catch (err) {
      if (err?.code === 'PATH_ESCAPE') throw err;
    }

    const tmpName = `.export.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
    const tmpRef = `/proc/self/fd/${curFd}/${tmpName}`;
    let fileFd = null;
    try {
      fileFd = fs.openSync(tmpRef, O_FILE_CREATE_EXCL_NOFOLLOW, 0o600);
      fs.writeFileSync(fileFd, content, 'utf8');
      fs.fsyncSync(fileFd);
      fs.closeSync(fileFd);
      fileFd = null;

      // Re-check leaf right before atomic rename anchored to curFd
      try {
        const stAfter = fs.lstatSync(leafRef);
        if (stAfter.isSymbolicLink() || stAfter.isDirectory()) {
          throw makeEscapeError('Leaf replaced with symlink or directory before rename');
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }

      fs.renameSync(tmpRef, leafRef);
      try {
        fs.fsyncSync(curFd);
      } catch {
        // Ignore fsync EINVAL on unsupported filesystems
      }
    } catch (err) {
      if (fileFd !== null) {
        try { fs.closeSync(fileFd); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(tmpRef); } catch { /* ignore */ }
      if (isSymlinkOpenError(err)) {
        throw makeEscapeError(`Symlink blocked during export write: ${err.message}`);
      }
      throw err;
    }

    return path.join(realRoot, ...segments);
  } finally {
    for (let i = openedFds.length - 1; i >= 0; i -= 1) {
      try { fs.closeSync(openedFds[i]); } catch { /* ignore */ }
    }
  }
}

function writeViaFallbackWalk(realRoot, segments, content, onBeforeWrite) {
  const expectedPath = resolveSafeExportPath(realRoot, segments.join(path.sep));
  if (typeof onBeforeWrite === 'function') {
    onBeforeWrite({ allowedRoot: realRoot, targetPath: expectedPath, stage: 'after_validate' });
  }
  const parentSegments = segments.slice(0, -1);
  const leafName = segments[segments.length - 1];
  let current = realRoot;
  for (const seg of parentSegments) {
    current = path.join(current, seg);
    if (!isWithinRoot(realRoot, current)) throw makeEscapeError('Export parent escaped root');
    try {
      fs.mkdirSync(current, { recursive: false, mode: 0o700 });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    const st = fs.lstatSync(current);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw makeEscapeError('Symlink or non-directory blocked in export parent');
    }
    const realCur = fs.realpathSync(current);
    if (!isWithinRoot(realRoot, realCur)) {
      throw makeEscapeError('Export parent resolved outside root');
    }
    current = realCur;
  }
  const finalTarget = path.join(current, leafName);
  try {
    const st = fs.lstatSync(finalTarget);
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw makeEscapeError('Symlink or directory blocked at export target');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const tmpPath = path.join(current, `.export.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`);
  const fd = fs.openSync(tmpPath, O_FILE_CREATE_EXCL_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, finalTarget);
  return finalTarget;
}

export function writeSafeExportFile(allowedRoot, requestedPath, content, options = {}) {
  const segments = validateRelativeSegments(requestedPath);
  fs.mkdirSync(allowedRoot, { recursive: true });
  const realRoot = fs.realpathSync(path.resolve(allowedRoot));

  if (HAS_PROC_SELF_FD) {
    return writeViaPinnedDirFd(realRoot, segments, content, options.onBeforeWrite);
  }
  return writeViaFallbackWalk(realRoot, segments, content, options.onBeforeWrite);
}
