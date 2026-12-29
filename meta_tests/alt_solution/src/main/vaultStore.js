/**
 * Alternative valid implementation (v1.1): explicit FIFO mutex queue + sync atomic write + WAL replay.
 * Structurally distinct from reference promise-chain & async fd-handle implementation.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

export const VAULT_FILENAME = 'vault.json';
export const BACKUP_FILENAME = 'vault.json.bak';
export const WAL_FILENAME = 'vault.wal.jsonl';

class FifoMutex {
  constructor() { this.jobs = []; this.active = false; }
  run(task) {
    return new Promise((resolve, reject) => {
      this.jobs.push({ task, resolve, reject });
      this._drain();
    });
  }
  async _drain() {
    if (this.active) return;
    this.active = true;
    while (this.jobs.length > 0) {
      const { task, resolve, reject } = this.jobs.shift();
      try { resolve(await task()); } catch (err) { reject(err); }
    }
    this.active = false;
  }
}

export function isValidClip(c) {
  return Boolean(
    c && typeof c === 'object' && !Array.isArray(c) &&
    typeof c.id === 'string' && c.id.trim().length > 0 &&
    typeof c.title === 'string' &&
    typeof c.content === 'string' &&
    Array.isArray(c.tags) && c.tags.every((t) => typeof t === 'string') &&
    typeof c.pinned === 'boolean' &&
    Number.isInteger(c.revision) && c.revision >= 1 &&
    typeof c.createdAt === 'string' && typeof c.updatedAt === 'string'
  );
}

export function isValidVaultState(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s) || !Number.isInteger(s.revision) || s.revision < 0 || !Array.isArray(s.clips)) {
    return false;
  }
  const ids = new Set();
  for (const c of s.clips) {
    if (!isValidClip(c) || ids.has(c.id)) return false;
    ids.add(c.id);
  }
  return true;
}

function fsyncDirSync(dir) {
  let dfd;
  try { dfd = fsSync.openSync(dir, 'r'); fsSync.fsyncSync(dfd); } catch { /* ignore */ } finally {
    if (dfd !== undefined) { try { fsSync.closeSync(dfd); } catch { /* ignore */ } }
  }
}

function writeAtomicSync(target, content) {
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fsSync.openSync(tmp, 'w');
  try {
    fsSync.writeFileSync(fd, content, 'utf8');
    fsSync.fsyncSync(fd);
  } finally {
    fsSync.closeSync(fd);
  }
  fsSync.renameSync(tmp, target);
  fsyncDirSync(path.dirname(target));
}

function appendWalSync(walPath, entry) {
  let lead = '';
  if (fsSync.existsSync(walPath)) {
    const rfd = fsSync.openSync(walPath, 'r');
    try {
      const sz = fsSync.fstatSync(rfd).size;
      if (sz > 0) {
        const tail = Buffer.alloc(1);
        fsSync.readSync(rfd, tail, 0, 1, sz - 1);
        if (tail[0] !== 0x0a) lead = '\n';
      }
    } finally {
      fsSync.closeSync(rfd);
    }
  }
  const fd = fsSync.openSync(walPath, 'a');
  try {
    fsSync.writeFileSync(fd, lead + JSON.stringify(entry) + '\n', 'utf8');
    fsSync.fsyncSync(fd);
  } finally {
    fsSync.closeSync(fd);
  }
}

function validWalOp(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r) || !Number.isInteger(r.revision) || r.revision < 1) return false;
  if ((r.op === 'create' || r.op === 'update') && isValidClip(r.clip)) return true;
  if (r.op === 'delete' && typeof r.id === 'string' && r.id.trim().length > 0) return true;
  return false;
}

function replayPendingWal(baseState, walPath) {
  if (!fsSync.existsSync(walPath)) return { state: baseState, count: 0, badLines: 0, dirty: false };
  const raw = fsSync.readFileSync(walPath, 'utf8');
  const endsNl = raw.length === 0 || raw.endsWith('\n');
  const parts = raw.split('\n');
  if (raw.endsWith('\n')) parts.pop();

  const rows = [];
  let badLines = 0;
  for (const line of parts) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (validWalOp(r)) rows.push(r);
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  rows.sort((a, b) => a.revision - b.revision);
  let count = 0;
  for (const r of rows) {
    if (r.revision <= baseState.revision) continue;
    if (r.op === 'create' && isValidClip(r.clip)) {
      if (!baseState.clips.some((x) => x.id === r.clip.id)) baseState.clips.push(r.clip);
      baseState.revision = r.revision;
      count += 1;
    } else if (r.op === 'update' && isValidClip(r.clip)) {
      const idx = baseState.clips.findIndex((x) => x.id === r.clip.id);
      if (idx >= 0) baseState.clips[idx] = r.clip;
      baseState.revision = r.revision;
      count += 1;
    } else if (r.op === 'delete' && typeof r.id === 'string') {
      baseState.clips = baseState.clips.filter((x) => x.id !== r.id);
      baseState.revision = r.revision;
      count += 1;
    }
  }
  return { state: baseState, count, badLines, dirty: badLines > 0 || !endsNl };
}

function quarantineAndResetWal(vaultDir, walPath, res) {
  if (!res.dirty) return null;
  let qName = null;
  if (res.badLines > 0 && fsSync.existsSync(walPath)) {
    qName = `vault.wal.corrupt.${Date.now()}.jsonl`;
    fsSync.copyFileSync(walPath, path.join(vaultDir, qName));
  }
  writeAtomicSync(walPath, '');
  return qName;
}

export async function createVaultStore({ vaultDir, seedPath = null, writeDelayMs = 8, onAfterWalSync = null }) {
  await fs.mkdir(vaultDir, { recursive: true });
  const vaultPath = path.join(vaultDir, VAULT_FILENAME);
  const backupPath = path.join(vaultDir, BACKUP_FILENAME);
  const walPath = path.join(vaultDir, WAL_FILENAME);
  const mutex = new FifoMutex();
  let state = { revision: 0, clips: [] };
  let recoveryInfo = {
    recovered: false,
    source: 'primary',
    quarantinedFile: null,
    walQuarantinedFile: null,
    corruptWalLines: 0,
    restoredCount: 0,
    replayedOps: 0
  };

  function loadJson(file) {
    const obj = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    if (!isValidVaultState(obj)) throw new Error('Schema invalid');
    return obj;
  }

  async function flush(nextState, walRec = null) {
    if (writeDelayMs > 0) await new Promise((r) => setTimeout(r, writeDelayMs));
    if (walRec) {
      appendWalSync(walPath, walRec);
      if (typeof onAfterWalSync === 'function') await onAfterWalSync(walRec);
      if (process.env.CLIPVAULT_CRASH_AFTER_WAL_SYNC === '1') {
        process.stdout.write('WAL_SYNCED\n');
        await new Promise((r) => setTimeout(r, 10000));
      }
    }
    const json = JSON.stringify(nextState, null, 2);
    writeAtomicSync(vaultPath, json);
    writeAtomicSync(backupPath, json);
  }

  if (!fsSync.existsSync(vaultPath)) {
    if (fsSync.existsSync(backupPath) || fsSync.existsSync(walPath)) {
      let base = { revision: 0, clips: [] };
      let src = 'wal_only';
      if (fsSync.existsSync(backupPath)) {
        try { base = loadJson(backupPath); src = 'backup'; } catch { src = 'wal_only'; }
      }
      const res = replayPendingWal(base, walPath);
      state = res.state;
      if (res.count > 0 && src === 'backup') src = 'backup+wal';
      const j = JSON.stringify(state, null, 2);
      writeAtomicSync(vaultPath, j);
      writeAtomicSync(backupPath, j);
      const wq = quarantineAndResetWal(vaultDir, walPath, res);
      recoveryInfo = { recovered: true, source: src, quarantinedFile: null, walQuarantinedFile: wq, corruptWalLines: res.badLines, restoredCount: state.clips.length, replayedOps: res.count };
    } else {
      if (seedPath && fsSync.existsSync(seedPath)) {
        const seed = JSON.parse(fsSync.readFileSync(seedPath, 'utf8'));
        const valid = (seed.clips || []).filter((c) => isValidClip(c));
        state = { revision: valid.length, clips: valid };
      }
      await flush(state);
    }
  } else {
    try {
      const base = loadJson(vaultPath);
      const res = replayPendingWal(base, walPath);
      state = res.state;
      if (res.count > 0 || res.dirty) {
        const j = JSON.stringify(state, null, 2);
        writeAtomicSync(vaultPath, j);
        writeAtomicSync(backupPath, j);
        const wq = quarantineAndResetWal(vaultDir, walPath, res);
        recoveryInfo = {
          recovered: true,
          source: res.count > 0 ? 'primary+wal' : 'primary+wal_sanitized',
          quarantinedFile: null,
          walQuarantinedFile: wq,
          corruptWalLines: res.badLines,
          restoredCount: state.clips.length,
          replayedOps: res.count
        };
      }
    } catch {
      const qName = `vault.json.corrupt.${Date.now()}`;
      fsSync.renameSync(vaultPath, path.join(vaultDir, qName));
      fsyncDirSync(vaultDir);
      let base = { revision: 0, clips: [] };
      let src = 'empty_fallback';
      if (fsSync.existsSync(backupPath)) {
        try { base = loadJson(backupPath); src = 'backup'; } catch { src = 'wal_only'; }
      }
      const res = replayPendingWal(base, walPath);
      state = res.state;
      if (res.count > 0) src = src === 'backup' ? 'backup+wal' : 'wal_only';
      const j = JSON.stringify(state, null, 2);
      writeAtomicSync(vaultPath, j);
      writeAtomicSync(backupPath, j);
      const wq = quarantineAndResetWal(vaultDir, walPath, res);
      recoveryInfo = { recovered: true, source: src, quarantinedFile: qName, walQuarantinedFile: wq, corruptWalLines: res.badLines, restoredCount: state.clips.length, replayedOps: res.count };
    }
  }

  return {
    getVaultPath: () => vaultPath,
    getRecoveryInfo: () => ({ ...recoveryInfo }),
    async listClips(q = '') {
      const needle = String(q || '').trim().toLowerCase();
      const filtered = needle
        ? state.clips.filter((c) => `${c.title} ${c.content} ${c.tags.join(' ')}`.toLowerCase().includes(needle))
        : state.clips;
      return { revision: state.revision, clips: filtered.map((c) => ({ ...c, tags: [...c.tags] })) };
    },
    createClip: (input = {}) => mutex.run(async () => {
      if (input.pinned !== undefined && typeof input.pinned !== 'boolean') {
        return { ok: false, error: { code: 'INVALID_INPUT', message: 'pinned must be boolean' } };
      }
      if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200)) {
        return { ok: false, error: { code: 'INVALID_INPUT', message: 'invalid title' } };
      }
      if (input.id !== undefined) {
        if (typeof input.id !== 'string' || !input.id.trim()) return { ok: false, error: { code: 'INVALID_INPUT', message: 'invalid id' } };
        if (state.clips.some((c) => c.id === input.id)) return { ok: false, error: { code: 'DUPLICATE_ID', message: 'duplicate id' } };
      }
      const now = new Date().toISOString();
      const clip = {
        id: input.id || `alt-${crypto.randomUUID().slice(0, 8)}`,
        title: input.title !== undefined ? input.title : 'Untitled',
        content: String(input.content ?? ''),
        tags: Array.isArray(input.tags) ? [...input.tags] : [],
        pinned: input.pinned === undefined ? false : input.pinned,
        revision: 1,
        createdAt: now,
        updatedAt: now
      };
      const next = { revision: state.revision + 1, clips: [...state.clips, clip] };
      await flush(next, { op: 'create', revision: next.revision, clip, ts: now });
      state = next;
      return { ok: true, clip: { ...clip, tags: [...clip.tags] }, revision: state.revision };
    }),
    updateClip: (id, patch = {}) => mutex.run(async () => {
      if (patch.pinned !== undefined && typeof patch.pinned !== 'boolean') {
        return { ok: false, error: { code: 'INVALID_INPUT', message: 'pinned must be boolean' } };
      }
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx < 0) return { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } };
      const cur = state.clips[idx];
      if (patch.expectedRevision != null && Number(patch.expectedRevision) !== cur.revision) {
        return { ok: false, error: { code: 'CONFLICT', message: 'stale revision' } };
      }
      const now = new Date().toISOString();
      const updated = {
        ...cur,
        title: patch.title !== undefined ? patch.title : cur.title,
        content: patch.content !== undefined ? String(patch.content) : cur.content,
        tags: patch.tags !== undefined ? [...patch.tags] : cur.tags,
        pinned: patch.pinned !== undefined ? patch.pinned : cur.pinned,
        revision: cur.revision + 1,
        updatedAt: now
      };
      const clips = [...state.clips];
      clips[idx] = updated;
      const next = { revision: state.revision + 1, clips };
      await flush(next, { op: 'update', revision: next.revision, clip: updated, ts: now });
      state = next;
      return { ok: true, clip: { ...updated, tags: [...updated.tags] }, revision: state.revision };
    }),
    togglePin: (id, expectedRevision = null) => mutex.run(async () => {
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx < 0) return { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } };
      const cur = state.clips[idx];
      if (expectedRevision != null && Number(expectedRevision) !== cur.revision) {
        return { ok: false, error: { code: 'CONFLICT', message: 'stale revision' } };
      }
      const now = new Date().toISOString();
      const updated = { ...cur, pinned: !cur.pinned, revision: cur.revision + 1, updatedAt: now };
      const clips = [...state.clips];
      clips[idx] = updated;
      const next = { revision: state.revision + 1, clips };
      await flush(next, { op: 'update', revision: next.revision, clip: updated, ts: now });
      state = next;
      return { ok: true, clip: { ...updated, tags: [...updated.tags] }, revision: state.revision };
    }),
    deleteClip: (id) => mutex.run(async () => {
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx < 0) return { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } };
      const now = new Date().toISOString();
      const next = { revision: state.revision + 1, clips: state.clips.filter((c) => c.id !== id) };
      await flush(next, { op: 'delete', revision: next.revision, id, ts: now });
      state = next;
      return { ok: true, deletedId: id, revision: state.revision };
    })
  };
}
