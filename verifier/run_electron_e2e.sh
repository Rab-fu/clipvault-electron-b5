#!/usr/bin/env bash
set -euo pipefail

# Runs REAL Electron v45.8.2 binary under xvfb-run against a temp patched workspace
# verifying sandbox/contextIsolation, preload.cjs, real IPC create, CSP inline-script block,
# popup block, will-navigate block, and REAL crash recovery banner + screenshots.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ELECTRON_BIN="${ROOT}/workspace/node_modules/.bin/electron"
REPORTS="${ROOT}/reports"
mkdir -p "${REPORTS}"

if [ ! -x "${ELECTRON_BIN}" ]; then
  echo "[FAIL] Electron binary not found at ${ELECTRON_BIN}. Run npm install in workspace/." >&2
  exit 1
fi

TMP_APP="$(mktemp -d)"
TMP_DATA_NORM="$(mktemp -d)"
TMP_DATA_REC="$(mktemp -d)"
trap 'rm -rf "${TMP_APP}" "${TMP_DATA_NORM}" "${TMP_DATA_REC}"' EXIT

cp -r "${ROOT}/workspace/package.json" "${ROOT}/workspace/data" "${ROOT}/workspace/src" "${TMP_APP}/"
ln -s "${ROOT}/workspace/node_modules" "${TMP_APP}/node_modules"
bash "${ROOT}/solution/apply_solution.sh" "${TMP_APP}"

echo "=== 1. Real Electron (normal state) ==="
CLIPVAULT_USER_DATA="${TMP_DATA_NORM}" \
CLIPVAULT_HEADLESS=1 \
CLIPVAULT_E2E_DUMP="${REPORTS}/electron_real_normal.json" \
CLIPVAULT_E2E_SCREENSHOT="${REPORTS}/electron_real_normal.png" \
xvfb-run -a "${ELECTRON_BIN}" --no-sandbox --disable-gpu "${TMP_APP}"

echo "=== 2. Seed REAL corrupted vault.json + valid backup + pending WAL ==="
node --input-type=module -e "
import fs from 'node:fs/promises';
import path from 'node:path';
import { createVaultStore, VAULT_FILENAME, WAL_FILENAME } from '${TMP_APP}/src/main/vaultStore.js';
const dir = '${TMP_DATA_REC}';
const s = await createVaultStore({ vaultDir: dir, writeDelayMs: 0 });
await s.createClip({ id: 'e-1', title: 'Primary Clip', content: 'persisted cleanly', tags: ['electron'], pinned: true });
await s.createClip({ id: 'e-2', title: 'Second Clip', content: 'also backed up', tags: ['backup'], pinned: false });
// Corrupt primary vault.json (missing title) AND append pending WAL record
await fs.writeFile(path.join(dir, VAULT_FILENAME), JSON.stringify({ revision: 9, clips: [{ id: 'bad', content: 'no title', tags: [], pinned: false, revision: 1, createdAt: 'x', updatedAt: 'x' }] }), 'utf8');
const walOp = {
  op: 'create',
  revision: 3,
  ts: '2026-12-29T03:00:00.000Z',
  clip: { id: 'e-3-wal', title: 'WAL Committed Clip', content: 'replayed after real Electron restart', tags: ['wal', 'crash'], pinned: false, revision: 1, createdAt: '2026-12-29T03:00:00.000Z', updatedAt: '2026-12-29T03:00:00.000Z' }
};
await fs.appendFile(path.join(dir, WAL_FILENAME), JSON.stringify(walOp) + '\n', 'utf8');
"

echo "=== 3. Real Electron (recovered state) ==="
CLIPVAULT_USER_DATA="${TMP_DATA_REC}" \
CLIPVAULT_HEADLESS=1 \
CLIPVAULT_E2E_DUMP="${REPORTS}/electron_real_recovered.json" \
CLIPVAULT_E2E_SCREENSHOT="${REPORTS}/electron_real_recovered.png" \
xvfb-run -a "${ELECTRON_BIN}" --no-sandbox --disable-gpu "${TMP_APP}"

echo "=== 4. Assert real Electron probe results ==="
node --input-type=module -e "
import assert from 'node:assert/strict';
import fs from 'node:fs';
const norm = JSON.parse(fs.readFileSync('${REPORTS}/electron_real_normal.json', 'utf8'));
const rec = JSON.parse(fs.readFileSync('${REPORTS}/electron_real_recovered.json', 'utf8'));

for (const [label, r] of [['normal', norm], ['recovered', rec]]) {
  const d = r.domProbe;
  assert.equal(d.hasClipVault, true, label + ': missing window.clipVault');
  assert.equal(d.hasNodeRequire, false, label + ': node require leaked!');
  assert.equal(d.hasProcess, false, label + ': node process leaked!');
  assert.equal(d.leakedIpc, false, label + ': ipcRenderer/invoke leaked!');
  assert.equal(d.cspInlineRan, false, label + ': inline script ran despite CSP!');
  assert.ok(d.cspViolation, label + ': missing CSP violation event');
  assert.equal(d.popupBlocked, true, label + ': popup was NOT blocked!');
  assert.equal(r.willNavigateEvents >= 1, true, label + ': will-navigate event never fired!');
  assert.equal(r.willNavigateBlocked, true, label + ': will-navigate event was NOT prevented!');
  assert.equal(r.navBlocked, true, label + ': external navigation was NOT blocked!');
  assert.equal(r.finalUrl.startsWith('file:'), true, label + ': finalUrl left trusted file:// origin: ' + r.finalUrl);
  assert.equal(r.unauthorizedSenderRejected, true, label + ': unauthorized sender URL was not rejected');
  assert.equal(r.trustedSenderAccepted, true, label + ': trusted sender URL was not accepted');
  assert.equal(d.createOk, true, label + ': real IPC clip:create failed!');
  assert.equal(d.afterCount, d.beforeCount + 1, label + ': UI did not refresh after real IPC create');
  console.log('[PASS] Real Electron', label, 'v' + r.electronVersion, '(Chrome', r.chromeVersion + ') before=' + d.beforeCount, 'after=' + d.afterCount, 'willNavBlocked=' + r.willNavigateBlocked, 'navEvents=' + r.willNavigateEvents, 'popupBlocked=' + d.popupBlocked);
}
assert.equal(norm.recoveryInfo.recovered, false);
assert.equal(norm.domProbe.bannerHidden, true);
assert.equal(rec.recoveryInfo.recovered, true);
assert.equal(rec.recoveryInfo.source, 'backup+wal');
assert.equal(rec.domProbe.bannerHidden, false);
assert.match(rec.domProbe.bannerText, /Recovered 3 clip\(s\) from backup\+wal/);
console.log('[PASS] Real Electron recovery banner verified:', rec.domProbe.bannerText);
console.log('[OK] Real Electron E2E verification PASSED.');
"
