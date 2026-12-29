#!/usr/bin/env node
/**
 * Independent behavior-based verifier for ClipVault Desktop (Order #19507).
 * Tests functional behavior, concurrency/race safety, optimistic locking,
 * Electron sandbox/preload/navigation/permission hardening, senderFrame origin checks,
 * input schema & prototype-pollution rejection, path confinement (traversal, prefix spoof,
 * null byte, symlink escape), atomic writes & crash recovery with quarantine,
 * strict CSP, existing smoke regression, and performance budget.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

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
  const { createVaultStore, BACKUP_FILENAME, VAULT_FILENAME } = await importFresh('src/main/vaultStore.js');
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

  // 2. Functional CRUD + search + pin sorting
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

  // 3. Concurrency / Race safety (D1): 25 parallel creates -> ZERO lost updates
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

      // Verify persisted JSON matches memory
      const disk = JSON.parse(await fs.readFile(path.join(dir, VAULT_FILENAME), 'utf8'));
      assert.equal(disk.clips.length, 25);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 4. Optimistic locking & delete-vs-update conflict (D1)
  await runCheck('RACE-02_expected_revision_conflict_and_delete_guard', 'concurrency', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-conflict-'));
    try {
      const store = await createVaultStore({ vaultDir: dir, writeDelayMs: 2 });
      const created = await store.createClip({ title: 'Doc', content: 'v1' });
      const u1 = await store.updateClip(created.clip.id, { content: 'v2', expectedRevision: 1 });
      assert.equal(u1.ok, true);
      assert.equal(u1.clip.revision, 2);

      // Stale write expecting revision 1 must fail with CONFLICT
      const stale = await store.updateClip(created.clip.id, { content: 'stale', expectedRevision: 1 });
      assert.equal(stale.ok, false);
      assert.equal(stale.error?.code, 'CONFLICT');

      const stalePin = await store.togglePin(created.clip.id, 1);
      assert.equal(stalePin.ok, false);
      assert.equal(stalePin.error?.code, 'CONFLICT');

      // Delete then update must return NOT_FOUND (never resurrect)
      const d = await store.deleteClip(created.clip.id);
      assert.equal(d.ok, true);
      const ghost = await store.updateClip(created.clip.id, { content: 'ghost' });
      assert.equal(ghost.ok, false);
      assert.equal(ghost.error?.code, 'NOT_FOUND');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 5. Electron BrowserWindow webPreferences hardening (D2)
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

  // 6. Preload bridge must NOT leak ipcRenderer or generic invoke (D2)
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

  // 7. Navigation / Popup / Permission / Sender origin guards (D2)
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

  // 8. IPC handler senderFrame check, schema bounds & prototype-pollution guard (D2)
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

      // Unauthorized sender must be rejected
      const unauth = await ipcMain.invoke(
        'clip:create',
        { senderFrame: { url: 'https://attacker.invalid' } },
        { title: 'x', content: 'y' }
      );
      assert.equal(unauth.ok, false);
      assert.equal(unauth.error?.code, 'UNAUTHORIZED_SENDER');

      // Missing senderFrame must also be rejected
      const noFrame = await ipcMain.invoke('clip:list', {}, '');
      assert.equal(noFrame.ok, false);
      assert.equal(noFrame.error?.code, 'UNAUTHORIZED_SENDER');

      // Oversized content must be rejected
      const huge = await ipcMain.invoke('clip:create', trustedEvent, { title: 'big', content: 'a'.repeat(50001) });
      assert.equal(huge.ok, false);
      assert.equal(huge.error?.code, 'INVALID_INPUT');

      // Prototype-pollution payload must be rejected
      const polluted = JSON.parse('{"title":"t","content":"c","__proto__":{"polluted":true}}');
      const polRes = await ipcMain.invoke('clip:create', trustedEvent, polluted);
      assert.equal(polRes.ok, false);
      assert.equal(polRes.error?.code, 'INVALID_INPUT');
      assert.equal(({}).polluted, undefined);

      // Valid authorized request succeeds
      const good = await ipcMain.invoke('clip:create', trustedEvent, { title: 'Safe', content: 'ok', tags: ['v'] });
      assert.equal(good.ok, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 9. Path guard: blocks ../, prefix spoof (/tmp/safe-evil), null byte, symlink escape (D2)
  await runCheck('SEC-05_path_guard_traversal_prefix_null_symlink', 'security', async () => {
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

      // Symlink pointing outside root
      const linkPath = path.join(root, 'evil_link');
      await fs.symlink(evilSibling, linkPath);
      assert.throws(() => resolveSafeExportPath(root, 'evil_link/out.json'));
    } finally {
      await fs.rm(baseTmp, { recursive: true, force: true });
    }
  });

  // 10. Strict Content-Security-Policy meta tag in renderer/index.html (D2)
  await runCheck('SEC-06_renderer_strict_csp_meta', 'security', async () => {
    const html = await fs.readFile(path.join(WS, 'src/renderer/index.html'), 'utf8');
    assert.match(html, /Content-Security-Policy/i);
    assert.match(html, /default-src 'self'/i);
    assert.match(html, /script-src 'self'/i);
    assert.match(html, /object-src 'none'/i);
    assert.doesNotMatch(html, /unsafe-inline/i);
    assert.doesNotMatch(html, /unsafe-eval/i);
  });

  // 11. Atomic write, backup preservation, WAL/backup crash recovery & quarantine (D3)
  await runCheck('CRASH-01_corrupt_vault_quarantine_and_recovery', 'recovery', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-crash-'));
    try {
      const store1 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      await store1.createClip({ title: 'Important 1', content: 'data-1' });
      await store1.createClip({ title: 'Important 2', content: 'data-2' });

      // Ensure backup exists after valid writes
      const bakPath = path.join(dir, BACKUP_FILENAME);
      assert.equal(fsSync.existsSync(bakPath), true, 'Backup file vault.json.bak missing');

      // Simulate mid-write crash corrupting primary vault.json
      const vaultPath = path.join(dir, VAULT_FILENAME);
      await fs.writeFile(vaultPath, '{"revision": 99, "clips": [{"id": "trunc', 'utf8');

      const store2 = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
      const info = store2.getRecoveryInfo();
      assert.equal(info.recovered, true, 'Expected recovered=true after corrupt primary');
      assert.equal(info.restoredCount, 2, `Expected 2 clips restored, got ${info.restoredCount}`);
      assert.ok(info.quarantinedFile && fsSync.existsSync(path.join(dir, info.quarantinedFile)), 'Corrupted file was not quarantined');

      const list = await store2.listClips('');
      assert.equal(list.clips.length, 2);
      const titles = list.clips.map((c) => c.title).sort();
      assert.deepEqual(titles, ['Important 1', 'Important 2']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 12. Performance budget: 50 concurrent writes + 100 searches < 2500 ms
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
