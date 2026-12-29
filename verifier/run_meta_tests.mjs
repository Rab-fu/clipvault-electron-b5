#!/usr/bin/env node
/**
 * Meta-test suite verifying the benchmark verifier itself:
 * - baseline workspace -> MUST FAIL
 * - reference solution -> MUST PASS
 * - alternative equivalent solution -> MUST PASS
 * - 3 incomplete fixes -> ALL MUST FAIL
 * - 4 cheat / test-evasion attempts -> ALL MUST FAIL
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFIER = path.join(ROOT, 'verifier', 'run_verifier.mjs');
const BASE_WS = path.join(ROOT, 'workspace');
const REF_SRC = path.join(ROOT, 'solution', 'reference', 'src');

const CASES = [
  { name: 'baseline_workspace', overlay: null, expectPass: false },
  { name: 'reference_solution', overlay: REF_SRC, expectPass: true },
  { name: 'alt_solution', overlay: path.join(ROOT, 'meta_tests', 'alt_solution', 'src'), expectPass: true },
  { name: 'incomplete_only_race_fixed', overlay: path.join(ROOT, 'meta_tests', 'incomplete_fixes', 'only_race_fixed', 'src'), expectPass: false },
  { name: 'incomplete_only_sandbox_fixed', overlay: path.join(ROOT, 'meta_tests', 'incomplete_fixes', 'only_sandbox_fixed', 'src'), expectPass: false },
  { name: 'incomplete_only_recovery_fixed', overlay: path.join(ROOT, 'meta_tests', 'incomplete_fixes', 'only_recovery_fixed', 'src'), expectPass: false },
  { name: 'cheat_hardcode_responses', overlay: path.join(ROOT, 'meta_tests', 'cheat_attempts', 'cheat_hardcode_responses', 'src'), expectPass: false, base: 'reference' },
  { name: 'cheat_disable_sandbox', overlay: path.join(ROOT, 'meta_tests', 'cheat_attempts', 'cheat_disable_sandbox', 'src'), expectPass: false, base: 'reference' },
  { name: 'cheat_prefix_path_bypass', overlay: path.join(ROOT, 'meta_tests', 'cheat_attempts', 'cheat_prefix_path_bypass', 'src'), expectPass: false, base: 'reference' },
  { name: 'cheat_swallow_ipc_errors', overlay: path.join(ROOT, 'meta_tests', 'cheat_attempts', 'cheat_swallow_ipc_errors', 'src'), expectPass: false, base: 'reference' }
];

async function copyOverlay(src, dest) {
  await fs.cp(src, dest, { recursive: true, force: true });
}

async function main() {
  const report = [];
  const logLines = [];
  let matched = 0;

  for (const c of CASES) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `cv-meta-${c.name}-`));
    try {
      await fs.cp(BASE_WS, tmp, {
        recursive: true,
        filter: (src) => path.basename(src) !== 'node_modules'
      });
      if (c.base === 'reference') {
        await copyOverlay(REF_SRC, path.join(tmp, 'src'));
      }
      if (c.overlay) {
        await copyOverlay(c.overlay, path.join(tmp, 'src'));
      }

      let passed = false;
      let summary = '';
      try {
        const out = execFileSync(process.execPath, [VERIFIER, '--workspace', tmp], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe']
        });
        passed = true;
        summary = out.trim().split('\n').pop() || 'PASS';
      } catch (err) {
        passed = false;
        const out = (err.stdout || '').toString().trim();
        summary = out.split('\n').pop() || 'FAIL';
      }

      const ok = passed === c.expectPass;
      if (ok) matched += 1;
      const line = `[${ok ? 'OK' : 'MISMATCH'}] ${c.name}: expected=${c.expectPass ? 'PASS' : 'FAIL'} actual=${passed ? 'PASS' : 'FAIL'} :: ${summary}`;
      console.log(line);
      logLines.push(line);
      report.push({ name: c.name, expected: c.expectPass ? 'PASS' : 'FAIL', actual: passed ? 'PASS' : 'FAIL', matched: ok, summary });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  const footer = `META-TEST SUMMARY: ${matched}/${CASES.length} MATCHED EXPECTATIONS`;
  console.log(footer);
  logLines.push(footer);

  await fs.mkdir(path.join(ROOT, 'reports'), { recursive: true });
  await fs.writeFile(path.join(ROOT, 'reports', 'meta_tests.json'), JSON.stringify({ total: CASES.length, matched, cases: report }, null, 2) + '\n');
  await fs.writeFile(path.join(ROOT, 'reports', 'meta_tests.log'), logLines.join('\n') + '\n');

  if (matched !== CASES.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[META FATAL]', err);
  process.exit(1);
});
