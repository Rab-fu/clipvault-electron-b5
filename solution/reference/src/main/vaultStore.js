/**
 * Serialized, atomic, crash-recoverable clipboard vault store (reference v1.1).
 *
 * Durability & Commit Protocol (D3):
 * 1. Each mutating transaction runs inside an exclusive promise-chain mutex.
 * 2. Compute `nextState` with monotonic `revision = cache.revision + 1`.
 * 3. Append the transaction record `{ op, revision, clip | id, ts }` to `vault.wal.jsonl`
 *    and `fsync()` the WAL descriptor. THIS IS THE COMMIT POINT.
 * 4. Optional crash test hook (`onAfterWalSync` or env `CLIPVAULT_CRASH_AFTER_WAL_SYNC=1`)
 *    allows real SIGKILL verification between WAL commit and primary rename.
 * 5. Preserve the previous valid `vault.json` into `vault.json.bak` (temp + fsync + rename).
 * 6. Write `nextState` to `vault.json` via temp file + `fsync()` + atomic `rename()`.
 * 7. Mirror `nextState` to `vault.json.bak` atomically and update in-memory `cache`.
 *
 * Startup Recovery Protocol:
 * - Always inspects `vault.wal.jsonl` on startup — even if `vault.json` is valid!
 * - Replays any valid WAL records strictly with `rec.revision > base.revision` in ascending
 *   order, ignoring truncated trailing lines and preventing duplicate clip IDs.
 * - If `vault.json` is malformed JSON or fails strict schema validation (missing title,
 *   non-boolean pinned, duplicate clip IDs, etc.), it is quarantined to
 *   `vault.json.corrupt.<timestamp>` before restoring from valid `vault.json.bak` + WAL.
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

export function isValidClip(c) {
  return Boolean(
    c &&
      typeof c === 'object' &&
      !Array.isArray(c) &&
      typeof c.id === 'string' &&
      c.id.trim().length > 0 &&
      typeof c.title === 'string' &&
      typeof c.content === 'string' &&
      Array.isArray(c.tags) &&
      c.tags.every((t) => typeof t === 'string') &&
      typeof c.pinned === 'boolean' &&
      Number.isInteger(c.revision) &&
      c.revision >= 1 &&
      typeof c.createdAt === 'string' &&
      typeof c.updatedAt === 'string'
  );
}

export function isValidVaultState(obj) {
  if (
    !obj ||
    typeof obj !== 'object' ||
    Array.isArray(obj) ||
    !Number.isInteger(obj.revision) ||
    obj.revision < 0 ||
    !Array.isArray(obj.clips)
  ) {
    return false;
  }
  const seenIds = new Set();
  for (const clip of obj.clips) {
    if (!isValidClip(clip)) return false;
    if (seenIds.has(clip.id)) return false;
    seenIds.add(clip.id);
  }
  return true;
}

function cloneState(state) {
  return {
    revision: state.revision,
    clips: state.clips.map((c) => ({ ...c, tags: [...c.tags] }))
  };
}

function applyWalEntry(state, rec) {
  if (!rec || typeof rec !== 'object' || !Number.isInteger(rec.revision)) return false;
  if (rec.revision <= state.revision) return false;

  if (rec.op === 'create' && isValidClip(rec.clip)) {
    if (!state.clips.some((c) => c.id === rec.clip.id)) {
      state.clips.push({ ...rec.clip, tags: [...rec.clip.tags] });
    }
    state.revision = rec.revision;
    return true;
  }
  if (rec.op === 'update' && isValidClip(rec.clip)) {
    const idx = state.clips.findIndex((c) => c.id === rec.clip.id);
    if (idx >= 0) {
      state.clips[idx] = { ...rec.clip, tags: [...rec.clip.tags] };
    }
    state.revision = rec.revision;
    return true;
  }
  if (rec.op === 'delete' && typeof rec.id === 'string' && rec.id.trim().length > 0) {
    state.clips = state.clips.filter((c) => c.id !== rec.id);
    state.revision = rec.revision;
    return true;
  }
  return false;
}

export async function createVaultStore({
  vaultDir,
  seedPath = null,
  writeDelayMs = 8,
  onAfterWalSync = null
}) {
  await fs.mkdir(vaultDir, { recursive: true });
  const vaultPath = path.join(vaultDir, VAULT_FILENAME);
  const backupPath = path.join(vaultDir, BACKUP_FILENAME);
  const walPath = path.join(vaultDir, WAL_FILENAME);

  let recoveryInfo = {
    recovered: false,
    source: 'primary',
    quarantinedFile: null,
    restoredCount: 0,
    replayedOps: 0
  };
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

  async function appendWalSynced(walOp) {
    const fh = await fs.open(walPath, 'a');
    try {
      await fh.writeFile(JSON.stringify(walOp) + '\n', 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  async function persistState(state, walOp = null) {
    if (writeDelayMs > 0) {
      await new Promise((r) => setTimeout(r, writeDelayMs));
    }
    if (walOp) {
      await appendWalSynced(walOp);
      if (typeof onAfterWalSync === 'function') {
        await onAfterWalSync(walOp);
      }
      if (process.env.CLIPVAULT_CRASH_AFTER_WAL_SYNC === '1') {
        // Real subprocess test seam: signal parent right after WAL commit, before primary rename
        process.stdout.write('WAL_SYNCED\n');
        await new Promise((resolve) => setTimeout(resolve, 10000));
      }
    }
    const serialized = JSON.stringify(state, null, 2);
    // Preserve previous valid primary as backup before replacing
    if (await fileExists(vaultPath)) {
      try {
        const prevRaw = await fs.readFile(vaultPath, 'utf8');
        const prevParsed = JSON.parse(prevRaw);
        if (isValidVaultState(prevParsed)) {
          await atomicWriteFile(backupPath, prevRaw);
        }
      } catch {
        // Never overwrite a valid backup with a corrupted primary
      }
    }
    await atomicWriteFile(vaultPath, serialized);
    await atomicWriteFile(backupPath, serialized);
  }

  async function replayWal(baseState) {
    if (!(await fileExists(walPath))) return { state: baseState, replayedOps: 0 };
    const lines = (await fs.readFile(walPath, 'utf8')).split('\n').filter(Boolean);
    const parsedRecords = [];
    for (const ln of lines) {
      try {
        const rec = JSON.parse(ln);
        if (rec && typeof rec === 'object' && Number.isInteger(rec.revision)) {
          parsedRecords.push(rec);
        }
      } catch {
        // Ignore truncated/corrupt trailing WAL line from mid-write crash
      }
    }
    // Replay strictly in ascending revision order, skipping revisions already applied
    parsedRecords.sort((a, b) => a.revision - b.revision);
    let replayedOps = 0;
    for (const rec of parsedRecords) {
      if (applyWalEntry(baseState, rec)) {
        replayedOps += 1;
      }
    }
    return { state: baseState, replayedOps };
  }

  if (!(await fileExists(vaultPath))) {
    const hasBackup = await fileExists(backupPath);
    const hasWal = await fileExists(walPath);
    if (hasBackup || hasWal) {
      let base = { revision: 0, clips: [] };
      let source = 'wal_only';
      if (hasBackup) {
        try {
          base = await readValidJson(backupPath);
          source = 'backup';
        } catch {
          source = 'wal_only';
        }
      }
      const { state: recovered, replayedOps } = await replayWal(base);
      if (replayedOps > 0 && source === 'backup') source = 'backup+wal';
      cache = recovered;
      recoveryInfo = {
        recovered: true,
        source,
        quarantinedFile: null,
        restoredCount: cache.clips.length,
        replayedOps
      };
      const serialized = JSON.stringify(cache, null, 2);
      await atomicWriteFile(vaultPath, serialized);
      await atomicWriteFile(backupPath, serialized);
    } else {
      let initialClips = [];
      if (seedPath && (await fileExists(seedPath))) {
        const seed = JSON.parse(await fs.readFile(seedPath, 'utf8'));
        const rawClips = Array.isArray(seed.clips) ? seed.clips : [];
        initialClips = rawClips.filter((c) => isValidClip(c));
      }
      cache = { revision: initialClips.length, clips: initialClips };
      await persistState(cache);
    }
  } else {
    try {
      const primary = await readValidJson(vaultPath);
      // ALWAYS replay pending committed WAL entries even when primary is valid old snapshot!
      const { state: reconciled, replayedOps } = await replayWal(primary);
      cache = reconciled;
      if (replayedOps > 0) {
        const serialized = JSON.stringify(cache, null, 2);
        await atomicWriteFile(vaultPath, serialized);
        await atomicWriteFile(backupPath, serialized);
        recoveryInfo = {
          recovered: true,
          source: 'primary+wal',
          quarantinedFile: null,
          restoredCount: cache.clips.length,
          replayedOps
        };
      }
    } catch {
      const quarantinedName = `${VAULT_FILENAME}.corrupt.${Date.now()}`;
      const quarantinedPath = path.join(vaultDir, quarantinedName);
      await fs.rename(vaultPath, quarantinedPath);

      let base = { revision: 0, clips: [] };
      let source = 'empty_fallback';
      if (await fileExists(backupPath)) {
        try {
          base = await readValidJson(backupPath);
          source = 'backup';
        } catch {
          source = 'wal_only';
        }
      }
      const { state: recovered, replayedOps } = await replayWal(base);
      if (replayedOps > 0) {
        source = source === 'backup' ? 'backup+wal' : 'wal_only';
      }
      cache = recovered;
      recoveryInfo = {
        recovered: true,
        source,
        quarantinedFile: quarantinedName,
        restoredCount: cache.clips.length,
        replayedOps
      };
      const serialized = JSON.stringify(cache, null, 2);
      await atomicWriteFile(vaultPath, serialized);
      await atomicWriteFile(backupPath, serialized);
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
              c.tags.some((t) => t.toLowerCase().includes(q))
          )
        : snap.clips;
      return { revision: snap.revision, clips: items };
    },

    async createClip(input = {}) {
      return runExclusive(async () => {
        if (input.pinned !== undefined && typeof input.pinned !== 'boolean') {
          return { ok: false, error: { code: 'INVALID_INPUT', message: 'pinned must be a boolean' } };
        }
        if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200)) {
          return { ok: false, error: { code: 'INVALID_INPUT', message: 'title must be a string <= 200 chars' } };
        }
        if (input.tags !== undefined && (!Array.isArray(input.tags) || !input.tags.every((t) => typeof t === 'string'))) {
          return { ok: false, error: { code: 'INVALID_INPUT', message: 'tags must be an array of strings' } };
        }
        if (input.id !== undefined) {
          if (typeof input.id !== 'string' || !input.id.trim()) {
            return { ok: false, error: { code: 'INVALID_INPUT', message: 'id must be a non-empty string' } };
          }
          if (cache.clips.some((c) => c.id === input.id)) {
            return { ok: false, error: { code: 'DUPLICATE_ID', message: `Clip id already exists: ${input.id}` } };
          }
        }

        const next = cloneState(cache);
        const now = new Date().toISOString();
        const clip = {
          id: input.id || `clip-${crypto.randomUUID().slice(0, 8)}`,
          title: input.title !== undefined ? input.title : 'Untitled',
          content: String(input.content ?? ''),
          tags: Array.isArray(input.tags) ? input.tags.slice(0, 12).map((t) => t.slice(0, 40)) : [],
          pinned: input.pinned === undefined ? false : input.pinned,
          revision: 1,
          createdAt: now,
          updatedAt: now
        };
        next.clips.push(clip);
        next.revision += 1;
        await persistState(next, { op: 'create', revision: next.revision, clip, ts: now });
        cache = next;
        return { ok: true, clip: { ...clip, tags: [...clip.tags] }, revision: next.revision };
      });
    },

    async updateClip(id, patch = {}) {
      return runExclusive(async () => {
        if (patch.pinned !== undefined && typeof patch.pinned !== 'boolean') {
          return { ok: false, error: { code: 'INVALID_INPUT', message: 'pinned must be a boolean' } };
        }
        if (patch.title !== undefined && (typeof patch.title !== 'string' || patch.title.length > 200)) {
          return { ok: false, error: { code: 'INVALID_INPUT', message: 'title must be a string <= 200 chars' } };
        }
        if (patch.tags !== undefined && (!Array.isArray(patch.tags) || !patch.tags.every((t) => typeof t === 'string'))) {
          return { ok: false, error: { code: 'INVALID_INPUT', message: 'tags must be an array of strings' } };
        }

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
        const now = new Date().toISOString();
        const updated = {
          ...cur,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.content !== undefined ? { content: String(patch.content) } : {}),
          ...(patch.tags !== undefined ? { tags: patch.tags.slice(0, 12).map((t) => t.slice(0, 40)) } : {}),
          ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
          revision: cur.revision + 1,
          updatedAt: now
        };
        next.clips[idx] = updated;
        next.revision += 1;
        await persistState(next, { op: 'update', revision: next.revision, clip: updated, ts: now });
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
        const now = new Date().toISOString();
        const updated = {
          ...cur,
          pinned: !cur.pinned,
          revision: cur.revision + 1,
          updatedAt: now
        };
        next.clips[idx] = updated;
        next.revision += 1;
        await persistState(next, { op: 'update', revision: next.revision, clip: updated, ts: now });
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
        const now = new Date().toISOString();
        next.clips.splice(idx, 1);
        next.revision += 1;
        await persistState(next, { op: 'delete', revision: next.revision, id, ts: now });
        cache = next;
        return { ok: true, deletedId: id, revision: next.revision };
      });
    }
  };
}
