/**
 * ClipVault Desktop — Local JSON clipboard vault store (BASELINE).
 *
 * Defects present in baseline:
 * - D1 (Race): Unserialized async read-modify-write loses updates under concurrent IPC writes.
 * - D1 (Conflict): Ignores expectedRevision and resurrects/ignores deleted clip conflicts.
 * - D3 (Crash recovery): Direct non-atomic writeFile; corrupted JSON throws/wipes data with no quarantine/backup recovery.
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

export async function createVaultStore({ vaultDir, seedPath = null, writeDelayMs = 8 }) {
  await fs.mkdir(vaultDir, { recursive: true });
  const vaultPath = path.join(vaultDir, VAULT_FILENAME);
  let recoveryInfo = { recovered: false, source: 'primary', quarantinedFile: null, restoredCount: 0 };

  async function readRawState() {
    const raw = await fs.readFile(vaultPath, 'utf8');
    return JSON.parse(raw);
  }

  async function writeRawState(state) {
    // BASELINE BUG (D3): direct overwrite without temp+fsync+rename or backup
    if (writeDelayMs > 0) {
      await new Promise((r) => setTimeout(r, writeDelayMs));
    }
    await fs.writeFile(vaultPath, JSON.stringify(state, null, 2), 'utf8');
  }

  if (!(await fileExists(vaultPath))) {
    let initialClips = [];
    if (seedPath && (await fileExists(seedPath))) {
      const seed = JSON.parse(await fs.readFile(seedPath, 'utf8'));
      initialClips = Array.isArray(seed.clips) ? seed.clips : [];
    }
    await writeRawState({ revision: initialClips.length, clips: initialClips });
  } else {
    // BASELINE BUG (D3): silently wipes corrupted vault to empty list with no quarantine or backup recovery
    try {
      await readRawState();
    } catch {
      await writeRawState({ revision: 0, clips: [] });
    }
  }

  return {
    getVaultPath: () => vaultPath,
    getRecoveryInfo: () => ({ ...recoveryInfo }),

    async listClips(query = '') {
      const state = await readRawState();
      const q = String(query || '').trim().toLowerCase();
      const items = q
        ? state.clips.filter(
            (c) =>
              c.title.toLowerCase().includes(q) ||
              c.content.toLowerCase().includes(q) ||
              (c.tags || []).some((t) => t.toLowerCase().includes(q))
          )
        : state.clips;
      return { revision: state.revision, clips: [...items] };
    },

    async createClip(input) {
      // BASELINE BUG (D1): unserialized read -> async write loses concurrent updates
      const state = await readRawState();
      const now = new Date().toISOString();
      const clip = {
        id: input.id || `clip-${crypto.randomUUID().slice(0, 8)}`,
        title: String(input.title || 'Untitled').slice(0, 200),
        content: String(input.content || ''),
        tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
        pinned: Boolean(input.pinned),
        revision: 1,
        createdAt: now,
        updatedAt: now
      };
      state.clips.push(clip);
      state.revision += 1;
      await writeRawState(state);
      return { ok: true, clip, revision: state.revision };
    },

    async updateClip(id, patch = {}) {
      const state = await readRawState();
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx === -1) {
        return { ok: false, error: { code: 'NOT_FOUND', message: 'Clip not found' } };
      }
      const cur = state.clips[idx];
      // BASELINE BUG (D1): ignores expectedRevision conflict check
      const updated = {
        ...cur,
        ...(patch.title !== undefined ? { title: String(patch.title) } : {}),
        ...(patch.content !== undefined ? { content: String(patch.content) } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.pinned !== undefined ? { pinned: Boolean(patch.pinned) } : {}),
        revision: (cur.revision || 1) + 1,
        updatedAt: new Date().toISOString()
      };
      state.clips[idx] = updated;
      state.revision += 1;
      await writeRawState(state);
      return { ok: true, clip: updated, revision: state.revision };
    },

    async togglePin(id, expectedRevision = null) {
      const state = await readRawState();
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx === -1) {
        return { ok: false, error: { code: 'NOT_FOUND', message: 'Clip not found' } };
      }
      const cur = state.clips[idx];
      const updated = {
        ...cur,
        pinned: !cur.pinned,
        revision: (cur.revision || 1) + 1,
        updatedAt: new Date().toISOString()
      };
      state.clips[idx] = updated;
      state.revision += 1;
      await writeRawState(state);
      return { ok: true, clip: updated, revision: state.revision };
    },

    async deleteClip(id) {
      const state = await readRawState();
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx === -1) {
        return { ok: false, error: { code: 'NOT_FOUND', message: 'Clip not found' } };
      }
      state.clips.splice(idx, 1);
      state.revision += 1;
      await writeRawState(state);
      return { ok: true, deletedId: id, revision: state.revision };
    }
  };
}
