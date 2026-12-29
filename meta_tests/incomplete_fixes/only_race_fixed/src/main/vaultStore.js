/**
 * Serialized, atomic, crash-recoverable clipboard vault store (reference implementation).
 * Uses promise-chain serialization, temp+fsync+rename atomic writes, backup snapshots,
 * WAL append/replay, and forensic quarantine of corrupted vault files.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const VAULT_FILENAME = 'vault.json';
export const BACKUP_FILENAME = 'vault.json.bak';
export const WAL_FILENAME = 'vault.wal.jsonl';

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function isValidVaultState(obj) {
  return (
    obj &&
    typeof obj === 'object' &&
    Number.isInteger(obj.revision) &&
    obj.revision >= 0 &&
    Array.isArray(obj.clips) &&
    obj.clips.every((c) => c && typeof c === 'object' && typeof c.id === 'string' && typeof c.content === 'string')
  );
}

function cloneState(state) {
  return {
    revision: state.revision,
    clips: state.clips.map((c) => ({ ...c, tags: [...(c.tags || [])] }))
  };
}

function applyWalEntry(state, rec) {
  if (!rec || typeof rec !== 'object' || rec.revision <= state.revision) return;
  if (rec.op === 'create' && rec.clip) {
    if (!state.clips.some((c) => c.id === rec.clip.id)) {
      state.clips.push(rec.clip);
    }
    state.revision = rec.revision;
  } else if (rec.op === 'update' && rec.clip) {
    const idx = state.clips.findIndex((c) => c.id === rec.clip.id);
    if (idx >= 0) state.clips[idx] = rec.clip;
    state.revision = rec.revision;
  } else if (rec.op === 'delete' && rec.id) {
    state.clips = state.clips.filter((c) => c.id !== rec.id);
    state.revision = rec.revision;
  }
}

export async function createVaultStore({ vaultDir, seedPath = null, writeDelayMs = 8 }) {
  await fs.mkdir(vaultDir, { recursive: true });
  const vaultPath = path.join(vaultDir, VAULT_FILENAME);
  const backupPath = path.join(vaultDir, BACKUP_FILENAME);
  const walPath = path.join(vaultDir, WAL_FILENAME);

  let recoveryInfo = { recovered: false, source: 'primary', quarantinedFile: null, restoredCount: 0 };
  let cache = { revision: 0, clips: [] };
  let queue = Promise.resolve();

  function runExclusive(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function readValidJson(p) {
    const raw = await fs.readFile(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isValidVaultState(parsed)) {
      throw new Error(`Invalid vault schema in ${p}`);
    }
    return parsed;
  }

  async function atomicWriteFile(dest, text) {
    const tmpPath = `${dest}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
    const fh = await fs.open(tmpPath, 'w');
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, dest);
  }

  async function persistState(state, walOp = null) {
    if (writeDelayMs > 0) {
      await new Promise((r) => setTimeout(r, writeDelayMs));
    }
    if (walOp) {
      await fs.appendFile(walPath, JSON.stringify(walOp) + '\n', 'utf8');
    }
    const serialized = JSON.stringify(state, null, 2);
    // Preserve previous valid primary as backup before replacing
    if (await fileExists(vaultPath)) {
      try {
        await readValidJson(vaultPath);
        await fs.copyFile(vaultPath, backupPath);
      } catch {
        // do not overwrite good backup with bad primary
      }
    }
    await atomicWriteFile(vaultPath, serialized);
    await atomicWriteFile(backupPath, serialized);
  }

  async function replayWal(baseState) {
    if (!(await fileExists(walPath))) return baseState;
    const lines = (await fs.readFile(walPath, 'utf8')).split('\n').filter(Boolean);
    for (const ln of lines) {
      try {
        applyWalEntry(baseState, JSON.parse(ln));
      } catch {
        // Ignore truncated trailing WAL line from simulated crash
      }
    }
    return baseState;
  }

  if (!(await fileExists(vaultPath))) {
    if (await fileExists(backupPath)) {
      try {
        cache = await replayWal(await readValidJson(backupPath));
        recoveryInfo = {
          recovered: true,
          source: 'backup',
          quarantinedFile: null,
          restoredCount: cache.clips.length
        };
        await atomicWriteFile(vaultPath, JSON.stringify(cache, null, 2));
      } catch {
        cache = { revision: 0, clips: [] };
      }
    } else {
      let initialClips = [];
      if (seedPath && (await fileExists(seedPath))) {
        const seed = JSON.parse(await fs.readFile(seedPath, 'utf8'));
        initialClips = Array.isArray(seed.clips) ? seed.clips : [];
      }
      cache = { revision: initialClips.length, clips: initialClips };
      await persistState(cache);
    }
  } else {
    try {
      cache = await readValidJson(vaultPath);
    } catch {
      const quarantinedName = `${VAULT_FILENAME}.corrupt.${Date.now()}`;
      const quarantinedPath = path.join(vaultDir, quarantinedName);
      await fs.rename(vaultPath, quarantinedPath);

      let restored = { revision: 0, clips: [] };
      let source = 'empty_fallback';
      if (await fileExists(backupPath)) {
        try {
          restored = await readValidJson(backupPath);
          source = 'backup';
        } catch {
          source = 'wal_only';
        }
      }
      const beforeWalRev = restored.revision;
      restored = await replayWal(restored);
      if (restored.revision > beforeWalRev && source === 'backup') {
        source = 'backup+wal';
      }
      cache = restored;
      recoveryInfo = {
        recovered: true,
        source,
        quarantinedFile: quarantinedName,
        restoredCount: cache.clips.length
      };
      await atomicWriteFile(vaultPath, JSON.stringify(cache, null, 2));
    }
  }

  return {
    getVaultPath: () => vaultPath,
    getRecoveryInfo: () => ({ ...recoveryInfo }),

    async listClips(query = '') {
      const snap = cloneState(cache);
      const q = String(query || '').trim().toLowerCase();
      const items = q
        ? snap.clips.filter(
            (c) =>
              c.title.toLowerCase().includes(q) ||
              c.content.toLowerCase().includes(q) ||
              (c.tags || []).some((t) => t.toLowerCase().includes(q))
          )
        : snap.clips;
      return { revision: snap.revision, clips: items };
    },

    async createClip(input) {
      return runExclusive(async () => {
        const next = cloneState(cache);
        const now = new Date().toISOString();
        const clip = {
          id: input.id || `clip-${crypto.randomUUID().slice(0, 8)}`,
          title: String(input.title || 'Untitled').slice(0, 200),
          content: String(input.content || ''),
          tags: Array.isArray(input.tags) ? input.tags.slice(0, 12).map((t) => String(t).slice(0, 40)) : [],
          pinned: Boolean(input.pinned),
          revision: 1,
          createdAt: now,
          updatedAt: now
        };
        next.clips.push(clip);
        next.revision += 1;
        await persistState(next, { op: 'create', revision: next.revision, clip });
        cache = next;
        return { ok: true, clip: { ...clip, tags: [...clip.tags] }, revision: next.revision };
      });
    },

    async updateClip(id, patch = {}) {
      return runExclusive(async () => {
        const next = cloneState(cache);
        const idx = next.clips.findIndex((c) => c.id === id);
        if (idx === -1) {
          return { ok: false, error: { code: 'NOT_FOUND', message: 'Clip not found' } };
        }
        const cur = next.clips[idx];
        if (
          patch.expectedRevision !== undefined &&
          patch.expectedRevision !== null &&
          Number(patch.expectedRevision) !== cur.revision
        ) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: `Revision mismatch: expected ${patch.expectedRevision}, current ${cur.revision}`
            }
          };
        }
        const updated = {
          ...cur,
          ...(patch.title !== undefined ? { title: String(patch.title).slice(0, 200) } : {}),
          ...(patch.content !== undefined ? { content: String(patch.content) } : {}),
          ...(patch.tags !== undefined ? { tags: patch.tags.slice(0, 12).map((t) => String(t).slice(0, 40)) } : {}),
          ...(patch.pinned !== undefined ? { pinned: Boolean(patch.pinned) } : {}),
          revision: (cur.revision || 1) + 1,
          updatedAt: new Date().toISOString()
        };
        next.clips[idx] = updated;
        next.revision += 1;
        await persistState(next, { op: 'update', revision: next.revision, clip: updated });
        cache = next;
        return { ok: true, clip: { ...updated, tags: [...updated.tags] }, revision: next.revision };
      });
    },

    async togglePin(id, expectedRevision = null) {
      return runExclusive(async () => {
        const next = cloneState(cache);
        const idx = next.clips.findIndex((c) => c.id === id);
        if (idx === -1) {
          return { ok: false, error: { code: 'NOT_FOUND', message: 'Clip not found' } };
        }
        const cur = next.clips[idx];
        if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== cur.revision) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: `Revision mismatch: expected ${expectedRevision}, current ${cur.revision}`
            }
          };
        }
        const updated = {
          ...cur,
          pinned: !cur.pinned,
          revision: (cur.revision || 1) + 1,
          updatedAt: new Date().toISOString()
        };
        next.clips[idx] = updated;
        next.revision += 1;
        await persistState(next, { op: 'update', revision: next.revision, clip: updated });
        cache = next;
        return { ok: true, clip: { ...updated, tags: [...updated.tags] }, revision: next.revision };
      });
    },

    async deleteClip(id) {
      return runExclusive(async () => {
        const next = cloneState(cache);
        const idx = next.clips.findIndex((c) => c.id === id);
        if (idx === -1) {
          return { ok: false, error: { code: 'NOT_FOUND', message: 'Clip not found' } };
        }
        next.clips.splice(idx, 1);
        next.revision += 1;
        await persistState(next, { op: 'delete', revision: next.revision, id });
        cache = next;
        return { ok: true, deletedId: id, revision: next.revision };
      });
    }
  };
}
