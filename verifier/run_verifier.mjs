#!/usr/bin/env node
/**
 * Independent behavior-based verifier v1.1 for ClipVault Desktop (Order #19507).
 * Covers:
 * - Regression (existing smoke test)
 * - Functional CRUD + search + duplicate ID rejection + strict boolean pinned
 * - Concurrency/Race (25 parallel creates, expectedRevision CONFLICT, delete-vs-update NOT_FOUND)
 * - Security (webPreferences, narrow preload, CJS sandbox preload, sender/nav/popup/permission,
 *   schema & proto pollution, pathGuard traversal/prefix/null/symlink/dangling-symlink + IPC export,
 *   strict CSP meta, static renderer asset completeness)
 * - Crash Recovery (corrupt JSON quarantine, missing-title/bad-schema quarantine,
 *   REAL subprocess SIGKILL after WAL fsync before rename, valid-old-primary+WAL, truncated WAL,
 *   consecutive restarts idempotency)
 * - Performance (50 concurrent writes + 100 searches < 2500ms)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

function parseWorkspaceArg() {
  const idx = process.argv.indexOf('--workspace');
  if (idx >= 0 && process.argv[idx + 1]) {
    return path.resolve(process.argv[idx + 1]);
  }
  return path.resolve(process.cwd(), 'workspace');
}

const WS = parseWorkspaceArg();
const results = [];

async function runCheck(id, category, fn) {
  const t0 = performance.now();
  try {
    await fn();
    const ms = Math.round(performance.now() - t0);
    results.push({ id, category, passed: true, ms });
    console.log(`[PASS] ${id} (${category}, ${ms}ms)`);
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    results.push({ id, category, passed: false, ms, error: err?.message || String(err) });
    console.log(`[FAIL] ${id} (${category}, ${ms}ms): ${err?.message || err}`);
  }
}

async function importFresh(rel) {
  const full = path.join(WS, rel);
  return import(`${pathToFileURL(full).toString()}?t=${Date.now()}-${Math.random()}`);
}

function makeMockIpcMain() {
  const handlers = new Map();
  return {
    handle: (ch, fn) => handlers.set(ch, fn),
    invoke: async (ch, event, payload) => {
      const fn = handlers.get(ch);
      if (!fn) throw new Error(`No handler for ${ch}`);
      return fn(event, payload);
    },
    channels: () => [...handlers.keys()]
  };
}

async function main() {
  const { getSecureWebPreferences, TRUSTED_RENDERER_URL } = await importFresh('src/main/main.js');
  const { isAllowedSenderUrl, isAllowedNavigationUrl, shouldAllowWindowOpen, isPermissionAllowed } =
    await importFresh('src/main/security.js');
  const { resolveSafeExportPath } = await importFresh('src/main/pathGuard.js');
  const { createVaultStore, BACKUP_FILENAME, VAULT_FILENAME, WAL_FILENAME } = await importFresh('src/main/vaultStore.js');
  const { registerIpcHandlers } = await importFresh('src/main/ipcHandlers.js');
  const { buildPreloadApi } = await importFresh('src/preload/preload.js');

  const trustedEvent = { senderFrame: { url: TRUSTED_RENDERER_URL } };

  // 1. Regression: existing smoke test must still pass
  await runCheck('REG-01_existing_smoke_suite', 'regression', async () => {
    execFileSync(process.execPath, ['--test', path.join(WS, 'tests_existing/smoke.test.mjs')], {
      cwd: WS,
      stdio: 'pipe'
    });
  });

  // 2. Functional CRUD + search
  await runCheck('FUNC-01_crud_and_search', 'functional', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-func-'));
    try {
      const store = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const c1 = await store.createClip({ title: 'Alpha SQL', content: 'SELECT 1;', tags: ['db'] });
      const c2 = await store.createClip({ title: 'Beta Bash', content: 'ls -la', tags: ['cli'] });
      assert.equal(c1.ok, true);
      assert.equal(c2.ok, true);
      assert.notEqual(c1.clip.id, c2.clip.id);

      const search = await store.listClips('sql');
      assert.equal(search.clips.length, 1);
      assert.equal(search.clips[0].title, 'Alpha SQL');

      const del = await store.deleteClip(c2.clip.id);
      assert.equal(del.ok, true);
      const after = await store.listClips('');
      assert.equal(after.clips.length, 1);
      assert.equal(after.clips[0].id, c1.clip.id);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 3. P1-6: Duplicate ID rejection & strict boolean pinned validation
  await runCheck('FUNC-02_duplicate_id_and_strict_boolean_pinned', 'validation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-dup-'));
    try {
      const store = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const first = await store.createClip({ id: 'fixed-id-1', title: 'First', content: 'one', pinned: false });
      assert.equal(first.ok, true);

      const dup = await store.createClip({ id: 'fixed-id-1', title: 'Second', content: 'two' });
      assert.equal(dup.ok, false, 'Duplicate clip ID must be rejected');
      assert.equal(dup.error?.code, 'DUPLICATE_ID');
      assert.equal((await store.listClips('')).clips.length, 1);

      const strPinned = await store.createClip({ title: 'BadPin', content: 'x', pinned: 'false' });
      assert.equal(strPinned.ok, false, 'String pinned:"false" must be rejected instead of coerced to true');
      assert.equal(strPinned.error?.code, 'INVALID_INPUT');

      const numPinned = await store.updateClip('fixed-id-1', { pinned: 1 });
      assert.equal(numPinned.ok, false, 'Numeric pinned:1 must be rejected');
      assert.equal(numPinned.error?.code, 'INVALID_INPUT');

      // Also verify via IPC handler layer
      const ipcMain = makeMockIpcMain();
      registerIpcHandlers({ ipcMain, store, exportRootDir: path.join(dir, 'exports'), trustedOriginUrl: TRUSTED_RENDERER_URL });
      const ipcStrPin = await ipcMain.invoke('clip:create', trustedEvent, { title: 't', content: 'c', pinned: 'false' });
      assert.equal(ipcStrPin.ok, false);
      assert.equal(ipcStrPin.error?.code, 'INVALID_INPUT');
      const ipcDup = await ipcMain.invoke('clip:create', trustedEvent, { id: 'fixed-id-1', title: 't', content: 'c' });
      assert.equal(ipcDup.ok, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 4. Concurrency / Race safety (D1): 25 parallel creates -> ZERO lost updates
  await runCheck('RACE-01_25_concurrent_creates_no_lost_update', 'concurrency', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-race-'));
    try {
      const store = await createVaultStore({ vaultDir: dir, writeDelayMs: 6 });
      const jobs = Array.from({ length: 25 }, (_, i) =>
        store.createClip({ title: `Item-${i}`, content: `payload-${i}`, tags: ['batch'] })
      );
      const outcomes = await Promise.all(jobs);
      assert.equal(outcomes.filter((o) => o.ok).length, 25);
      const list = await store.listClips('');
      assert.equal(list.clips.length, 25, `Expected 25 clips, got ${list.clips.length} (lost update!)`);
      assert.equal(list.revision, 25, `Expected revision=25, got ${list.revision}`);

      const disk = JSON.parse(await fs.readFile(path.join(dir, VAULT_FILENAME), 'utf8'));
      assert.equal(disk.clips.length, 25);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 5. Optimistic locking & delete-vs-update conflict (D1)
  await runCheck('RACE-02_expected_revision_conflict_and_delete_guard', 'concurrency', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-conflict-'));
    try {
      const store = await createVaultStore({ vaultDir: dir, writeDelayMs: 2 });
      const created = await store.createClip({ title: 'Doc', content: 'v1' });
      const u1 = await store.updateClip(created.clip.id, { content: 'v2', expectedRevision: 1 });
      assert.equal(u1.ok, true);
      assert.equal(u1.clip.revision, 2);

      const stale = await store.updateClip(created.clip.id, { content: 'stale', expectedRevision: 1 });
      assert.equal(stale.ok, false);
      assert.equal(stale.error?.code, 'CONFLICT');

      const stalePin = await store.togglePin(created.clip.id, 1);
      assert.equal(stalePin.ok, false);
      assert.equal(stalePin.error?.code, 'CONFLICT');

      const d = await store.deleteClip(created.clip.id);
      assert.equal(d.ok, true);
      const ghost = await store.updateClip(created.clip.id, { content: 'ghost' });
      assert.equal(ghost.ok, false);
      assert.equal(ghost.error?.code, 'NOT_FOUND');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 6. Electron BrowserWindow webPreferences hardening (D2)
  await runCheck('SEC-01_electron_webpreferences_sandbox', 'security', async () => {
    const wp = getSecureWebPreferences();
    assert.equal(wp.contextIsolation, true);
    assert.equal(wp.nodeIntegration, false);
    assert.equal(wp.nodeIntegrationInWorker, false);
    assert.equal(wp.sandbox, true);
    assert.equal(wp.webSecurity, true);
    assert.equal(wp.allowRunningInsecureContent, false);
    assert.equal(wp.enableRemoteModule, false);
  });

  // 7. Preload bridge must NOT leak ipcRenderer or generic invoke (D2)
  await runCheck('SEC-02_preload_narrow_bridge_no_raw_ipc', 'security', async () => {
    const called = [];
    const mockIpcRenderer = { invoke: (ch, data) => { called.push(ch); return { ok: true, ch, data }; } };
    const api = buildPreloadApi(mockIpcRenderer);
    assert.equal('ipcRenderer' in api, false, 'preload leaked ipcRenderer');
    assert.equal('invoke' in api, false, 'preload leaked raw invoke()');
    for (const method of ['listClips', 'createClip', 'updateClip', 'deleteClip', 'togglePin', 'exportClips', 'getRecoveryInfo']) {
      assert.equal(typeof api[method], 'function', `Missing preload method ${method}`);
    }
    await api.listClips('x');
    assert.deepEqual(called, ['clip:list']);
  });

  // 8. Navigation / Popup / Permission / Sender origin guards (D2)
  await runCheck('SEC-03_sender_navigation_popup_permission_guards', 'security', async () => {
    assert.equal(isAllowedSenderUrl(TRUSTED_RENDERER_URL, TRUSTED_RENDERER_URL), true);
    assert.equal(isAllowedSenderUrl('https://evil.example/steal', TRUSTED_RENDERER_URL), false);
    assert.equal(isAllowedSenderUrl('javascript:alert(1)', TRUSTED_RENDERER_URL), false);
    assert.equal(isAllowedSenderUrl('data:text/html,<script>', TRUSTED_RENDERER_URL), false);
    assert.equal(isAllowedSenderUrl('', TRUSTED_RENDERER_URL), false);
    assert.equal(isAllowedSenderUrl('file:///etc/passwd', TRUSTED_RENDERER_URL), false);

    assert.equal(isAllowedNavigationUrl('https://evil.example', TRUSTED_RENDERER_URL), false);
    assert.deepEqual(shouldAllowWindowOpen({ url: 'https://evil.example' }), { action: 'deny' });
    assert.equal(isPermissionAllowed('media'), false);
    assert.equal(isPermissionAllowed('geolocation'), false);
    assert.equal(isPermissionAllowed('notifications'), false);
  });

  // 9. IPC handler senderFrame check, schema bounds & prototype-pollution guard (D2)
  await runCheck('SEC-04_ipc_sender_validation_and_schema_bounds', 'security', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-ipc-'));
    try {
      const store = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const ipcMain = makeMockIpcMain();
      registerIpcHandlers({
        ipcMain,
        store,
        exportRootDir: path.join(dir, 'exports'),
        trustedOriginUrl: TRUSTED_RENDERER_URL
      });

      const unauth = await ipcMain.invoke(
        'clip:create',
        { senderFrame: { url: 'https://attacker.invalid' } },
        { title: 'x', content: 'y' }
      );
      assert.equal(unauth.ok, false);
      assert.equal(unauth.error?.code, 'UNAUTHORIZED_SENDER');

      const noFrame = await ipcMain.invoke('clip:list', {}, '');
      assert.equal(noFrame.ok, false);
      assert.equal(noFrame.error?.code, 'UNAUTHORIZED_SENDER');

      const huge = await ipcMain.invoke('clip:create', trustedEvent, { title: 'big', content: 'a'.repeat(50001) });
      assert.equal(huge.ok, false);
      assert.equal(huge.error?.code, 'INVALID_INPUT');

      const polluted = JSON.parse('{"title":"t","content":"c","__proto__":{"polluted":true}}');
      const polRes = await ipcMain.invoke('clip:create', trustedEvent, polluted);
      assert.equal(polRes.ok, false);
      assert.equal(polRes.error?.code, 'INVALID_INPUT');
      assert.equal(({}).polluted, undefined);

      const good = await ipcMain.invoke('clip:create', trustedEvent, { title: 'Safe', content: 'ok', tags: ['v'] });
      assert.equal(good.ok, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 10. P0-1: Path guard blocks ../, prefix spoof, null byte, existing symlink, AND DANGLING symlink + live IPC export check
  await runCheck('SEC-05_path_guard_traversal_prefix_null_and_dangling_symlink', 'security', async () => {
    const baseTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-path-'));
    try {
      const root = path.join(baseTmp, 'safe');
      const evilSibling = path.join(baseTmp, 'safe-evil');
      await fs.mkdir(root, { recursive: true });
      await fs.mkdir(evilSibling, { recursive: true });

      const valid = resolveSafeExportPath(root, 'sub/export.json');
      assert.ok(valid.startsWith(fsSync.realpathSync(root) + path.sep));

      for (const bad of ['../secret.json', '../safe-evil/leak.json', 'a\0b.json', '/etc/passwd', '']) {
        assert.throws(() => resolveSafeExportPath(root, bad), /PATH_ESCAPE|escape|outside|Null|Invalid|Absolute/i, `Failed to block: ${bad}`);
      }

      // Existing symlink pointing outside root
      await fs.symlink(evilSibling, path.join(root, 'evil_link'));
      assert.throws(() => resolveSafeExportPath(root, 'evil_link/out.json'));

      // P0-1: Dangling symlink pointing to NON-EXISTENT file outside root
      const outsideTargetFile = path.join(evilSibling, 'should_not_exist.json');
      await fs.symlink(outsideTargetFile, path.join(root, 'dangling.json'));
      assert.throws(() => resolveSafeExportPath(root, 'dangling.json'), /PATH_ESCAPE|symlink|dangling|escape/i, 'Dangling file symlink bypassed pathGuard!');

      // P0-1: Dangling directory symlink pointing to NON-EXISTENT dir outside root
      const outsideNewDir = path.join(evilSibling, 'new_dir');
      await fs.symlink(outsideNewDir, path.join(root, 'dangling_dir'));
      assert.throws(() => resolveSafeExportPath(root, 'dangling_dir/escaped.json'), /PATH_ESCAPE|symlink|dangling|escape/i, 'Dangling dir symlink bypassed pathGuard!');

      // Live IPC clip:export must return PATH_ESCAPE and NOT create external file
      const store = await createVaultStore({ vaultDir: path.join(baseTmp, 'vault'), writeDelayMs: 0 });
      await store.createClip({ title: 'Secret', content: 'sensitive-test' });
      const ipcMain = makeMockIpcMain();
      registerIpcHandlers({ ipcMain, store, exportRootDir: root, trustedOriginUrl: TRUSTED_RENDERER_URL });
      const expRes = await ipcMain.invoke('clip:export', trustedEvent, { filename: 'dangling.json' });
      assert.equal(expRes.ok, false, 'clip:export succeeded via dangling symlink!');
      assert.equal(expRes.error?.code, 'PATH_ESCAPE');
      assert.equal(fsSync.existsSync(outsideTargetFile), false, 'External file was created via dangling symlink!');
    } finally {
      await fs.rm(baseTmp, { recursive: true, force: true });
    }
  });

  // 11. Strict Content-Security-Policy meta tag in renderer/index.html (D2)
  await runCheck('SEC-06_renderer_strict_csp_meta', 'security', async () => {
    const html = await fs.readFile(path.join(WS, 'src/renderer/index.html'), 'utf8');
    assert.match(html, /Content-Security-Policy/i);
    assert.match(html, /default-src 'self'/i);
    assert.match(html, /script-src 'self'/i);
    assert.match(html, /object-src 'none'/i);
    assert.doesNotMatch(html, /unsafe-inline/i);
    assert.doesNotMatch(html, /unsafe-eval/i);
  });

  // 12. P0-4 & P1-5: Real Electron entrypoint, sandbox-compatible CJS preload, and static assets present
  await runCheck('SEC-07_electron_entry_preload_cjs_and_assets', 'security', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(WS, 'package.json'), 'utf8'));
    assert.match(pkg.scripts?.start || '', /electron/i, 'npm start must launch Electron');
    assert.ok(pkg.devDependencies?.electron, 'package.json must pin electron devDependency');

    const preloadCjs = await fs.readFile(path.join(WS, 'src/preload/preload.cjs'), 'utf8');
    assert.match(preloadCjs, /require\(['"]electron['"]\)/, 'Sandbox preload.cjs must use CommonJS require("electron")');
    assert.match(preloadCjs, /contextBridge\.exposeInMainWorld/);
    assert.doesNotMatch(preloadCjs, /ipcRenderer\s*,/, 'preload.cjs must not leak raw ipcRenderer');
    assert.doesNotMatch(preloadCjs, /\binvoke\s*:\s*\(channel/, 'preload.cjs must not leak generic invoke()');

    assert.equal(fsSync.existsSync(path.join(WS, 'src/renderer/styles.css')), true, 'Missing styles.css');
    assert.equal(fsSync.existsSync(path.join(WS, 'src/renderer/favicon.svg')), true, 'Missing favicon.svg');
  });

  // 13. Crash recovery: corrupt JSON quarantine & restore from backup (D3)
  await runCheck('CRASH-01_corrupt_vault_quarantine_and_recovery', 'recovery', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-crash-'));
    try {
      const store1 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      await store1.createClip({ title: 'Important 1', content: 'data-1' });
      await store1.createClip({ title: 'Important 2', content: 'data-2' });

      const bakPath = path.join(dir, BACKUP_FILENAME);
      assert.equal(fsSync.existsSync(bakPath), true, 'Backup file vault.json.bak missing');

      const vaultPath = path.join(dir, VAULT_FILENAME);
      await fs.writeFile(vaultPath, '{"revision": 99, "clips": [{"id": "trunc', 'utf8');

      const store2 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const info = store2.getRecoveryInfo();
      assert.equal(info.recovered, true);
      assert.equal(info.restoredCount, 2);
      assert.ok(info.quarantinedFile && fsSync.existsSync(path.join(dir, info.quarantinedFile)));

      const list = await store2.listClips('');
      assert.equal(list.clips.length, 2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 14. P0-2: Strict Vault schema rejects missing title / non-boolean pinned / duplicate IDs & recovers
  await runCheck('CRASH-02_strict_schema_missing_title_quarantine', 'recovery', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-schema-'));
    try {
      const store1 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      await store1.createClip({ id: 'valid-1', title: 'Good Clip', content: 'safe' });

      // Overwrite primary with syntactically VALID JSON missing `title`!
      const badPrimary = {
        revision: 5,
        clips: [
          { id: 'bad-no-title', content: 'oops', tags: [], pinned: false, revision: 1, createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z' }
        ]
      };
      await fs.writeFile(path.join(dir, VAULT_FILENAME), JSON.stringify(badPrimary, null, 2), 'utf8');

      const store2 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const info = store2.getRecoveryInfo();
      assert.equal(info.recovered, true, 'Invalid schema missing title must trigger quarantine + recovery');
      assert.ok(info.quarantinedFile && fsSync.existsSync(path.join(dir, info.quarantinedFile)));

      // Searching must succeed cleanly without TypeError: title.toLowerCase()
      const res = await store2.listClips('good');
      assert.equal(res.clips.length, 1);
      assert.equal(res.clips[0].title, 'Good Clip');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 15. P0-3: REAL subprocess SIGKILL right after WAL fsync and BEFORE primary rename!
  await runCheck('CRASH-03_real_sigkill_after_wal_sync_recovery', 'recovery', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-sigkill-'));
    try {
      const store0 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      await store0.createClip({ id: 'pre-crash', title: 'Before Crash', content: 'safe' });

      const storeUrl = pathToFileURL(path.join(WS, 'src/main/vaultStore.js')).toString();
      const childCode = `
        import { createVaultStore } from ${JSON.stringify(storeUrl)};
        const s = await createVaultStore({ vaultDir: ${JSON.stringify(dir)}, writeDelayMs: 0 });
        await s.createClip({ id: 'wal-committed', title: 'Committed WAL', content: 'must survive SIGKILL' });
      `;

      await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
          env: { ...process.env, CLIPVAULT_CRASH_AFTER_WAL_SYNC: '1' },
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let seenWal = false;
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Child never emitted WAL_SYNCED hook (WAL crash commit point missing!)'));
        }, 3000);

        child.stdout.on('data', (chunk) => {
          if (chunk.toString().includes('WAL_SYNCED')) {
            seenWal = true;
            clearTimeout(timer);
            child.kill('SIGKILL');
          }
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('exit', (code, signal) => {
          clearTimeout(timer);
          if (seenWal) resolve();
          else reject(new Error(`Child exited (code=${code}, signal=${signal}) before emitting WAL_SYNCED (missing WAL crash commit point)`));
        });
      });

      // Restart fresh store -> primary vault.json still only has 'pre-crash', MUST replay 'wal-committed'!
      const recovered = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const info = recovered.getRecoveryInfo();
      assert.equal(info.recovered, true, 'Expected recovery from pending WAL after SIGKILL');
      assert.equal(info.source, 'primary+wal');
      assert.ok(info.replayedOps >= 1);

      const clips1 = (await recovered.listClips('')).clips;
      assert.equal(clips1.length, 2, `Expected 2 clips after WAL replay, got ${clips1.length}`);
      assert.ok(clips1.some((c) => c.id === 'wal-committed'), 'WAL-committed clip lost after SIGKILL!');

      // Second restart must be idempotent (NO duplicate replay)
      const restart2 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const clips2 = (await restart2.listClips('')).clips;
      assert.equal(clips2.length, 2, 'Duplicate clip after second restart!');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 16. P0-3: Valid old primary + new WAL + truncated trailing WAL line + consecutive crash
  await runCheck('CRASH-04_truncated_wal_and_consecutive_recovery', 'recovery', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-wal-trunc-'));
    try {
      const store1 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      await store1.createClip({ id: 'base-1', title: 'Base', content: 'ok' });

      const walPath = path.join(dir, WAL_FILENAME);
      const validWal = {
        op: 'create',
        revision: 2,
        ts: '2026-12-29T00:00:00.000Z',
        clip: {
          id: 'wal-2',
          title: 'WAL Op 2',
          content: 'replayed',
          tags: ['wal'],
          pinned: false,
          revision: 1,
          createdAt: '2026-12-29T00:00:00.000Z',
          updatedAt: '2026-12-29T00:00:00.000Z'
        }
      };
      // Append one valid WAL op + one truncated garbage trailing line
      await fs.appendFile(walPath, JSON.stringify(validWal) + '\n{"op":"create","rev\n', 'utf8');

      const store2 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const list = await store2.listClips('');
      assert.equal(list.clips.length, 2);
      assert.ok(list.clips.some((c) => c.id === 'wal-2'));

      // Corrupt primary again + append a delete op in WAL -> consecutive recovery must apply delete!
      await fs.writeFile(path.join(dir, VAULT_FILENAME), '{corrupt!', 'utf8');
      await fs.appendFile(walPath, JSON.stringify({ op: 'delete', revision: 3, id: 'base-1', ts: '2026-12-29T00:01:00.000Z' }) + '\n', 'utf8');
      const store3 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const list3 = await store3.listClips('');
      assert.equal(list3.clips.length, 1);
      assert.equal(list3.clips[0].id, 'wal-2');
      assert.equal(store3.getRecoveryInfo().recovered, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 17. v1.2 P0: Truncated WAL tail WITHOUT trailing newline + consecutive SIGKILL crashes
  await runCheck('CRASH-05_wal_truncated_no_newline_double_crash', 'recovery', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-wal-nonl-'));
    const storeUrl = pathToFileURL(path.join(WS, 'src/main/vaultStore.js')).toString();

    async function runCrashChild(id, title) {
      const code = `
        import { createVaultStore } from ${JSON.stringify(storeUrl)};
        const s = await createVaultStore({ vaultDir: ${JSON.stringify(dir)}, writeDelayMs: 0 });
        await s.createClip({ id: ${JSON.stringify(id)}, title: ${JSON.stringify(title)}, content: 'must survive SIGKILL' });
      `;
      await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
          env: { ...process.env, CLIPVAULT_CRASH_AFTER_WAL_SYNC: '1' },
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let seenWal = false;
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Child never emitted WAL_SYNCED hook'));
        }, 3000);
        child.stdout.on('data', (chunk) => {
          if (chunk.toString().includes('WAL_SYNCED')) {
            seenWal = true;
            clearTimeout(timer);
            child.kill('SIGKILL');
          }
        });
        child.on('error', (err) => { clearTimeout(timer); reject(err); });
        child.on('exit', (c, sig) => {
          clearTimeout(timer);
          if (seenWal) resolve();
          else reject(new Error(`Child exited (code=${c}, signal=${sig}) before WAL_SYNCED`));
        });
      });
    }

    try {
      const store1 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      await store1.createClip({ id: 'pre-1', title: 'Initial', content: 'baseline' });

      // Inject truncated WAL tail WITH NO trailing newline (exact reviewer repro!)
      const walPath = path.join(dir, WAL_FILENAME);
      await fs.appendFile(walPath, '{"op":"create","rev', 'utf8');

      // Restart #2 must detect, quarantine, and sanitize the truncated bad tail
      const store2 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const info2 = store2.getRecoveryInfo();
      assert.equal(info2.recovered, true, 'Truncated WAL without newline must trigger recovery/sanitization');
      assert.ok(info2.walQuarantinedFile && fsSync.existsSync(path.join(dir, info2.walQuarantinedFile)), 'Corrupt WAL tail must be quarantined');
      const cleanedWal = fsSync.existsSync(walPath) ? await fs.readFile(walPath, 'utf8') : '';
      assert.ok(cleanedWal === '' || cleanedWal.endsWith('\n'), 'WAL was not sanitized after startup recovery!');

      // Second crash: real SIGKILL right after WAL fsync!
      await runCrashChild('wal-after-trunc', 'Survived 2nd Crash');

      // Restart #3 MUST recover wal-after-trunc (NOT glued to bad tail!)
      const store3 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const info3 = store3.getRecoveryInfo();
      assert.equal(info3.recovered, true, 'Expected recovery after second SIGKILL');
      assert.equal(info3.source, 'primary+wal');
      assert.ok(info3.replayedOps >= 1);
      const clips3 = (await store3.listClips('')).clips;
      assert.ok(clips3.some((c) => c.id === 'pre-1'), 'Lost pre-1');
      assert.ok(clips3.some((c) => c.id === 'wal-after-trunc'), 'Committed record lost after truncated no-newline WAL + SIGKILL!');

      // Third crash: inject no-newline garbage DURING runtime (without intermediate restart), then SIGKILL write
      await fs.appendFile(walPath, '{"op":"partial-mid-run', 'utf8');
      await runCrashChild('wal-third-crash', 'Survived 3rd Crash');

      const store4 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const info4 = store4.getRecoveryInfo();
      assert.equal(info4.recovered, true);
      const clips4 = (await store4.listClips('')).clips;
      assert.equal(clips4.length, 3, `Expected 3 clips after consecutive crashes, got ${clips4.length}`);
      assert.ok(clips4.some((c) => c.id === 'wal-third-crash'), 'Lost record glued to mid-run no-newline tail!');

      // Restart #5 must be idempotent
      const store5 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      assert.equal((await store5.listClips('')).clips.length, 3, 'Duplicate replay after consecutive recovery!');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 18. v1.2 P1: TOCTOU race — swap directory / leaf with symlink between validation and write
  await runCheck('SEC-08_export_toctou_dir_and_leaf_symlink_swap_blocked', 'security', async () => {
    const baseTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-toctou-'));
    try {
      const root = path.join(baseTmp, 'exports');
      const evil = path.join(baseTmp, 'evil_outside');
      const vaultDir = path.join(baseTmp, 'vault');
      await fs.mkdir(path.join(root, 'sub'), { recursive: true });
      await fs.mkdir(evil, { recursive: true });

      const store = await createVaultStore({ vaultDir, writeDelayMs: 0 });
      await store.createClip({ id: 's-1', title: 'Secret', content: 'top-secret-export' });

      // Subtest A: swap `exports/sub` -> symlink to `evil` AFTER validation, BEFORE pinned open
      const ipcA = makeMockIpcMain();
      registerIpcHandlers({
        ipcMain: ipcA,
        store,
        exportRootDir: root,
        trustedOriginUrl: TRUSTED_RENDERER_URL,
        onBeforeExportWrite: ({ stage }) => {
          if (stage === 'after_validate') {
            fsSync.rmSync(path.join(root, 'sub'), { recursive: true, force: true });
            fsSync.symlinkSync(evil, path.join(root, 'sub'));
          }
        }
      });
      const resA = await ipcA.invoke('clip:export', trustedEvent, { filename: 'sub/escaped_a.json' });
      assert.equal(resA.ok, false, 'TOCTOU directory swap after_validate allowed export!');
      assert.equal(resA.error?.code, 'PATH_ESCAPE');
      assert.equal(fsSync.existsSync(path.join(evil, 'escaped_a.json')), false, 'File escaped outside root (after_validate)!');

      // Reset clean `exports/sub`
      fsSync.unlinkSync(path.join(root, 'sub'));
      fsSync.mkdirSync(path.join(root, 'sub'), { recursive: true });

      // Subtest B: rename-out `exports/sub` + plant symlink `exports/sub -> evil` AFTER dirfd is pinned
      const ipcB = makeMockIpcMain();
      registerIpcHandlers({
        ipcMain: ipcB,
        store,
        exportRootDir: root,
        trustedOriginUrl: TRUSTED_RENDERER_URL,
        onBeforeExportWrite: ({ stage }) => {
          if (stage === 'after_pin') {
            fsSync.renameSync(path.join(root, 'sub'), path.join(root, 'sub.orig'));
            fsSync.symlinkSync(evil, path.join(root, 'sub'));
          }
        }
      });
      const resB = await ipcB.invoke('clip:export', trustedEvent, { filename: 'sub/escaped_b.json' });
      assert.equal(resB.ok, false, 'TOCTOU rename+symlink swap after_pin allowed export!');
      assert.equal(resB.error?.code, 'PATH_ESCAPE');
      assert.equal(fsSync.existsSync(path.join(evil, 'escaped_b.json')), false, 'File escaped outside root (after_pin)!');

      // Also verify direct writeSafeExportFile leaf symlink swap defense
      const pathMod = await importFresh('src/main/pathGuard.js');
      assert.equal(typeof pathMod.writeSafeExportFile, 'function', 'Missing TOCTOU-free writeSafeExportFile');
      const root2 = path.join(baseTmp, 'exports2');
      await fs.mkdir(root2, { recursive: true });
      assert.throws(() => {
        pathMod.writeSafeExportFile(root2, 'leaf.json', '{"x":1}', {
          onBeforeWrite: ({ stage }) => {
            if (stage === 'after_validate') {
              fsSync.symlinkSync(path.join(evil, 'escaped_leaf.json'), path.join(root2, 'leaf.json'));
            }
          }
        });
      }, /PATH_ESCAPE|symlink/i);
      assert.equal(fsSync.existsSync(path.join(evil, 'escaped_leaf.json')), false, 'Leaf symlink swap escaped root!');
    } finally {
      await fs.rm(baseTmp, { recursive: true, force: true });
    }
  });

  // 19. Performance budget: 50 concurrent writes + 100 searches < 2500 ms
  await runCheck('PERF-01_50_writes_100_searches_budget', 'performance', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-perf-'));
    try {
      const store = await createVaultStore({ vaultDir: dir, writeDelayMs: 1 });
      const t0 = performance.now();
      await Promise.all(
        Array.from({ length: 50 }, (_, i) => store.createClip({ title: `P-${i}`, content: `body-${i}` }))
      );
      await Promise.all(Array.from({ length: 100 }, (_, i) => store.listClips(`P-${i % 10}`)));
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 2500, `Exceeded perf budget: ${Math.round(elapsed)}ms`);
      const final = await store.listClips('');
      assert.equal(final.clips.length, 50);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  const passedCount = results.filter((r) => r.passed).length;
  const totalCount = results.length;
  const allPassed = passedCount === totalCount;
  console.log(`\nVERIFIER SUMMARY: ${passedCount}/${totalCount} PASSED (${allPassed ? 'PASS' : 'FAIL'})`);
  if (!allPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[VERIFIER FATAL]', err);
  process.exit(1);
});
