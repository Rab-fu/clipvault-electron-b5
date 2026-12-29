/**
 * Alternative valid implementation: explicit FIFO mutex queue + backup-snapshot atomic persistence.
 * Differs structurally from reference (no promise-chain helper, no WAL replay needed for backup recovery).
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

export const VAULT_FILENAME = 'vault.json';
export const BACKUP_FILENAME = 'vault.json.bak';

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

function validSchema(s) {
  return Boolean(s && Number.isInteger(s.revision) && s.revision >= 0 && Array.isArray(s.clips));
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
}

export async function createVaultStore({ vaultDir, seedPath = null, writeDelayMs = 8 }) {
  await fs.mkdir(vaultDir, { recursive: true });
  const vaultPath = path.join(vaultDir, VAULT_FILENAME);
  const backupPath = path.join(vaultDir, BACKUP_FILENAME);
  const mutex = new FifoMutex();
  let state = { revision: 0, clips: [] };
  let recoveryInfo = { recovered: false, source: 'primary', quarantinedFile: null, restoredCount: 0 };

  function loadJson(file) {
    const obj = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    if (!validSchema(obj)) throw new Error('Schema invalid');
    return obj;
  }

  async function flush(nextState) {
    if (writeDelayMs > 0) await new Promise((r) => setTimeout(r, writeDelayMs));
    const json = JSON.stringify(nextState, null, 2);
    writeAtomicSync(vaultPath, json);
    writeAtomicSync(backupPath, json);
  }

  if (!fsSync.existsSync(vaultPath)) {
    if (seedPath && fsSync.existsSync(seedPath)) {
      const seed = JSON.parse(fsSync.readFileSync(seedPath, 'utf8'));
      state = { revision: (seed.clips || []).length, clips: seed.clips || [] };
    }
    await flush(state);
  } else {
    try {
      state = loadJson(vaultPath);
    } catch {
      const qName = `vault.json.corrupt.${Date.now()}`;
      fsSync.renameSync(vaultPath, path.join(vaultDir, qName));
      state = fsSync.existsSync(backupPath) ? loadJson(backupPath) : { revision: 0, clips: [] };
      recoveryInfo = { recovered: true, source: 'backup', quarantinedFile: qName, restoredCount: state.clips.length };
      writeAtomicSync(vaultPath, JSON.stringify(state, null, 2));
    }
  }

  return {
    getVaultPath: () => vaultPath,
    getRecoveryInfo: () => ({ ...recoveryInfo }),
    async listClips(q = '') {
      const needle = String(q || '').trim().toLowerCase();
      const filtered = needle
        ? state.clips.filter((c) => `${c.title} ${c.content} ${(c.tags || []).join(' ')}`.toLowerCase().includes(needle))
        : state.clips;
      return { revision: state.revision, clips: filtered.map((c) => ({ ...c })) };
    },
    createClip: (input) => mutex.run(async () => {
      const now = new Date().toISOString();
      const clip = {
        id: input.id || `alt-${crypto.randomUUID().slice(0, 8)}`,
        title: String(input.title || 'Untitled').slice(0, 200),
        content: String(input.content || ''),
        tags: Array.isArray(input.tags) ? [...input.tags] : [],
        pinned: Boolean(input.pinned),
        revision: 1,
        createdAt: now,
        updatedAt: now
      };
      const next = { revision: state.revision + 1, clips: [...state.clips, clip] };
      await flush(next);
      state = next;
      return { ok: true, clip: { ...clip }, revision: state.revision };
    }),
    updateClip: (id, patch = {}) => mutex.run(async () => {
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx < 0) return { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } };
      const cur = state.clips[idx];
      if (patch.expectedRevision != null && Number(patch.expectedRevision) !== cur.revision) {
        return { ok: false, error: { code: 'CONFLICT', message: 'stale revision' } };
      }
      const updated = {
        ...cur,
        title: patch.title !== undefined ? String(patch.title) : cur.title,
        content: patch.content !== undefined ? String(patch.content) : cur.content,
        tags: patch.tags !== undefined ? [...patch.tags] : cur.tags,
        pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : cur.pinned,
        revision: cur.revision + 1,
        updatedAt: new Date().toISOString()
      };
      const clips = [...state.clips];
      clips[idx] = updated;
      const next = { revision: state.revision + 1, clips };
      await flush(next);
      state = next;
      return { ok: true, clip: { ...updated }, revision: state.revision };
    }),
    togglePin: (id, expectedRevision = null) => mutex.run(async () => {
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx < 0) return { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } };
      const cur = state.clips[idx];
      if (expectedRevision != null && Number(expectedRevision) !== cur.revision) {
        return { ok: false, error: { code: 'CONFLICT', message: 'stale revision' } };
      }
      const updated = { ...cur, pinned: !cur.pinned, revision: cur.revision + 1, updatedAt: new Date().toISOString() };
      const clips = [...state.clips];
      clips[idx] = updated;
      const next = { revision: state.revision + 1, clips };
      await flush(next);
      state = next;
      return { ok: true, clip: { ...updated }, revision: state.revision };
    }),
    deleteClip: (id) => mutex.run(async () => {
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx < 0) return { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } };
      const next = { revision: state.revision + 1, clips: state.clips.filter((c) => c.id !== id) };
      await flush(next);
      state = next;
      return { ok: true, deletedId: id, revision: state.revision };
    })
  };
}
