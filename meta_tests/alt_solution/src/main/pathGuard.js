/**
 * Alternative TOCTOU-free export confinement implementation (v1.2).
 * Uses the same kernel O_DIRECTORY|O_NOFOLLOW + /proc/self/fd pinning invariant
 * with a direct O_CREAT|O_TRUNC|O_NOFOLLOW write (distinct from reference temp+rename).
 */
import fs from 'node:fs';
import path from 'node:path';

const USE_PROC_FD = fs.existsSync('/proc/self/fd');
const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW || 0);
const FILE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0);

function escapeErr(msg) {
  const e = new Error(msg);
  e.code = 'PATH_ESCAPE';
  return e;
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function parseRelParts(requested) {
  if (typeof requested !== 'string' || !requested.trim()) throw escapeErr('Invalid path');
  if (requested.includes('\0')) throw escapeErr('Null byte forbidden');
  if (path.isAbsolute(requested)) throw escapeErr('Absolute path forbidden');
  const parts = requested.split(/[\\/]+/).filter((s) => s && s !== '.');
  if (parts.length === 0) throw escapeErr('Empty target path');
  if (parts.some((s) => s === '..')) throw escapeErr('Parent traversal (..) escapes allowed export root');
  return parts;
}

function checkLink(linkPath, parent, root, depth = 0) {
  if (depth > 8) throw escapeErr('Symlink loop');
  const raw = fs.readlinkSync(linkPath);
  const abs = path.resolve(parent, raw);
  if (abs !== root && !inside(root, abs)) throw escapeErr('Symlink escapes root');
  let st;
  try { st = fs.lstatSync(abs); } catch (err) {
    throw escapeErr(err?.code === 'ENOENT' ? 'Dangling symlink forbidden' : `Symlink check failed: ${err.message}`);
  }
  if (st.isSymbolicLink()) return checkLink(abs, path.dirname(abs), root, depth + 1);
  const real = fs.realpathSync(abs);
  if (real !== root && !inside(root, real)) throw escapeErr('Resolved symlink escapes root');
  return real;
}

export function resolveSafeExportPath(allowedRoot, requestedPath) {
  const parts = parseRelParts(requestedPath);
  fs.mkdirSync(allowedRoot, { recursive: true });
  const root = fs.realpathSync(path.resolve(allowedRoot));
  let cur = root;
  for (const seg of parts) {
    const next = path.resolve(cur, seg);
    if (next === root || !inside(root, next)) throw escapeErr('Path escapes root');
    let st = null;
    try { st = fs.lstatSync(next); } catch (err) { if (err?.code !== 'ENOENT') throw escapeErr(err.message); }
    if (st) {
      if (st.isSymbolicLink()) { cur = checkLink(next, cur, root); continue; }
      const real = fs.realpathSync(next);
      if (real !== root && !inside(root, real)) throw escapeErr('Segment escapes root');
      cur = real;
    } else {
      cur = next;
    }
  }
  if (cur === root || !inside(root, cur)) throw escapeErr('Final path escapes root');
  return cur;
}

function asPathEscape(err) {
  if (err?.code === 'ELOOP' || err?.code === 'ENOTDIR' || err?.code === 'EISDIR') {
    throw escapeErr(`Symlink or directory conflict: ${err.message}`);
  }
  throw err;
}

export function writeSafeExportFile(allowedRoot, requestedPath, content, options = {}) {
  const parts = parseRelParts(requestedPath);
  fs.mkdirSync(allowedRoot, { recursive: true });
  const root = fs.realpathSync(path.resolve(allowedRoot));
  const expected = resolveSafeExportPath(root, parts.join(path.sep));

  if (typeof options.onBeforeWrite === 'function') {
    options.onBeforeWrite({ allowedRoot: root, targetPath: expected, stage: 'after_validate' });
  }

  const dirs = parts.slice(0, -1);
  const leaf = parts[parts.length - 1];

  if (!USE_PROC_FD) {
    let cur = root;
    for (const seg of dirs) {
      cur = path.join(cur, seg);
      if (!inside(root, cur)) throw escapeErr('Parent escapes root');
      try { fs.mkdirSync(cur, { recursive: false, mode: 0o700 }); } catch (e) { if (e?.code !== 'EEXIST') throw e; }
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) throw escapeErr('Parent symlink blocked');
      cur = fs.realpathSync(cur);
      if (!inside(root, cur)) throw escapeErr('Parent realpath escaped root');
    }
    const target = path.join(cur, leaf);
    let fd;
    try { fd = fs.openSync(target, FILE_FLAGS, 0o600); } catch (e) { asPathEscape(e); }
    try { fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return target;
  }

  const fds = [];
  let curFd;
  try {
    try { curFd = fs.openSync(root, DIR_FLAGS); } catch (e) { asPathEscape(e); }
    fds.push(curFd);
    for (const seg of dirs) {
      const ref = `/proc/self/fd/${curFd}/${seg}`;
      let nextFd;
      try {
        nextFd = fs.openSync(ref, DIR_FLAGS);
      } catch (e) {
        if (e?.code === 'ENOENT') {
          try { fs.mkdirSync(ref, { recursive: false, mode: 0o700 }); } catch (mk) { if (mk?.code !== 'EEXIST') throw mk; }
          try { nextFd = fs.openSync(ref, DIR_FLAGS); } catch (e2) { asPathEscape(e2); }
        } else {
          asPathEscape(e);
        }
      }
      fds.push(nextFd);
      curFd = nextFd;
    }

    if (typeof options.onBeforeWrite === 'function') {
      options.onBeforeWrite({ allowedRoot: root, targetPath: expected, stage: 'after_pin' });
    }

    const expectedParent = dirs.length > 0 ? path.join(root, ...dirs) : root;
    const pinnedDir = fs.readlinkSync(`/proc/self/fd/${curFd}`);
    if (pinnedDir.endsWith(' (deleted)') || pinnedDir !== expectedParent || (pinnedDir !== root && !inside(root, pinnedDir))) {
      throw escapeErr('Pinned export directory replaced or escaped root');
    }

    const leafRef = `/proc/self/fd/${curFd}/${leaf}`;
    let fileFd;
    try {
      fileFd = fs.openSync(leafRef, FILE_FLAGS, 0o600);
    } catch (e) {
      asPathEscape(e);
    }
    try {
      fs.writeFileSync(fileFd, content, 'utf8');
      fs.fsyncSync(fileFd);
    } finally {
      fs.closeSync(fileFd);
    }
    return path.join(root, ...parts);
  } finally {
    for (let i = fds.length - 1; i >= 0; i -= 1) {
      try { fs.closeSync(fds[i]); } catch { /* ignore */ }
    }
  }
}
