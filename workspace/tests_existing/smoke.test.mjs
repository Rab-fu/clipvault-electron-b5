import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createVaultStore } from '../src/main/vaultStore.js';

test('smoke: creates, lists, updates, pins, and deletes a clip sequentially', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipvault-smoke-'));
  try {
    const store = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
    const created = await store.createClip({ title: 'Hello', content: 'echo hi', tags: ['sh'] });
    assert.equal(created.ok, true);

    const list1 = await store.listClips('hello');
    assert.equal(list1.clips.length, 1);

    const upd = await store.updateClip(created.clip.id, { title: 'Hello 2' });
    assert.equal(upd.ok, true);
    assert.equal(upd.clip.title, 'Hello 2');

    const pin = await store.togglePin(created.clip.id, upd.clip.revision);
    assert.equal(pin.ok, true);
    assert.equal(pin.clip.pinned, true);

    const del = await store.deleteClip(created.clip.id);
    assert.equal(del.ok, true);
    const list2 = await store.listClips('');
    assert.equal(list2.clips.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
