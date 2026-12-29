# ClipVault Desktop — B5 Electron 桌面端缺陷修复题包 (`v1.2.0`)

![ClipVault Desktop Real Electron Recovered](./reports/electron_real_recovered.png)

> **订单 #19507 交付（`v1.2.0` 第二轮独立复测修补版）**：针对 `v1.1.0` (`837316b`) 复测发现的两项遗漏（无换行符截断 WAL 坏尾拼接导致连续崩溃丢数据、路径校验与写入间 TOCTOU 目录符号链接替换竞态），在 `solution/reference/` 与 `meta_tests/alt_solution/` 中同步完成根治，并保留 `workspace/` 全部预期业务缺陷。

## `v1.2.0` 修补摘要（对应第二轮复测两项遗漏）
- **P0 · 连续崩溃丢数据（`vaultStore.js`）**：
  - 启动恢复时完整审计 `vault.wal.jsonl`（检查每一行 JSON/Schema 合法性及文件是否以 `\n` 结尾）；只要检测到坏行或缺少末尾 `\n`，先将脏 WAL 隔离拷贝保存至 `vault.wal.corrupt.<ts>.jsonl`，再原子重写清空 `vault.wal.jsonl` 并上报 `recovered: true`、`walQuarantinedFile` 与 `corruptWalLines`。
  - `appendWalSynced()` / `appendWalSync()` 追加前读取末字节，若非 `0x0a` (`\n`) 则强制前置 `\n` 再写入并 `fsync`，从根源杜绝新提交记录与旧坏尾拼接。
  - 新增 `CRASH-05_wal_truncated_no_newline_double_crash`（无换行坏尾 + 两次连续真实 `SIGKILL` + 运行期外部截断 + 幂等重启），证实 `v1.1.0` (`837316b`) 在该项失败、`v1.2.0` `reference` 与 `alt_solution` 均通过。
- **P1 · 校验与写入间 TOCTOU 竞态（`pathGuard.js` + `ipcHandlers.js`）**：
  - 新增 `writeSafeExportFile(allowedRoot, requestedPath, content, options)`：在 Linux 上通过 `/proc/self/fd/<dirfd>/<segment>` + `O_DIRECTORY | O_NOFOLLOW` 逐级固定目录 inode，核验 `readlinkSync('/proc/self/fd/<dirfd>')` 未被替换/逃逸后，再经由 `O_CREAT | O_EXCL | O_NOFOLLOW`（`reference` 临时文件 + `fsync` + 原子 `rename`）或 `O_TRUNC | O_NOFOLLOW`（`alt_solution`）写入并 `fsync`。
  - `clip:export` 先拉取数据再直接调用 `writeSafeExportFile`，消除 `await` 检查/写入间隙。
  - 新增 `SEC-08_export_toctou_dir_and_leaf_symlink_swap_blocked`（`after_validate` 与 `after_pin` 目录符号链接替换 + 叶子符号链接替换），证实 `v1.1.0` (`837316b`) 在该项失败、`v1.2.0` `reference` 与 `alt_solution` 均返回 `PATH_ESCAPE` 且授权根外零文件创建。

## 目录结构
- `TASK_SPEC.md` — 完整题目规格说明（D1–D3 契约与 `v1.2.0` 验收标准）
- `workspace/` — 初始缺陷 Electron 应用（保留全部预期缺陷，`package.json` + `package-lock.json` 锁定 `electron@45.8.2`）
- `solution/` — `apply_solution.sh`、`SOLUTION_NOTES.md` 与参考解 `reference/src/`（含 `preload.cjs`、`favicon.svg`）
- `verifier/` — `run_verifier.mjs`（**19 项**检查）、`run_meta_tests.mjs`（10 组元测试矩阵）、`verify_ui_playwright.py`（Chromium 3 目录零 404 + 真实 CSP + 真实恢复横幅）、`run_electron_e2e.sh`（真实 Electron `v45.8.2` E2E）
- `meta_tests/` — 完整 `alt_solution/`（FIFO 互斥器 + 同步 WAL 隔离/压缩 + `O_TRUNC | O_NOFOLLOW`）、3 个 `incomplete_fixes/`、4 个 `cheat_attempts/`
- `reports/` — 原始日志、JSON 与 4 张实机截图（含 `v1_1_against_v1_2_verifier.log`）

## 快速复现
```bash
# 0. 安装锁定的 Electron（仅运行真机 Electron E2E 时需要）
npm --prefix workspace ci

# 1. 基线失败（保留预期缺陷：2/19 PASSED，退出码 1）
node verifier/run_verifier.mjs --workspace workspace

# 2. 元测试矩阵（10/10 符合预期；reference 与 alt_solution 均 19/19 PASS）
node verifier/run_meta_tests.mjs

# 3. 真实 Chromium UI + 三目录零 404 + 真实 CSP 拦截 + 真实恢复横幅
python3 verifier/verify_ui_playwright.py

# 4. 真实 Electron v45.8.2 沙箱 E2E（Linux 无头需 xvfb-run）
bash verifier/run_electron_e2e.sh
```

## 验证结果摘要（详见 `reports/`）
- **`v1.1.0` (`837316b`) 复测新回归**：`17/19 PASSED (FAIL)`（精准复现 `CRASH-05` 与 `SEC-08` 失败；`reports/v1_1_against_v1_2_verifier.log`）
- **基线 `workspace/`**：`2/19 PASSED (FAIL)`，退出码 `1`（`reports/baseline_verifier.log`）
- **参考解 `solution/reference/`**：**`19/19 PASSED (PASS)`**（`CRASH-05` `343ms`、`SEC-08` `58ms`、`PERF-01` `1648ms < 2500ms`；`reports/reference_verifier.log`）
- **元测试矩阵**（`reports/meta_tests.log`、`reports/meta_tests.json`）：**`10/10 MATCHED EXPECTATIONS`**
  - `baseline_workspace` → FAIL (`2/19`)
  - `reference_solution` → PASS (`19/19`)
  - `alt_solution` → PASS (`19/19`)
  - `incomplete_only_race_fixed` / `only_sandbox_fixed` / `only_recovery_fixed` → FAIL (`10/19`, `9/19`, `10/19`)
  - `cheat_hardcode_responses` / `cheat_disable_sandbox` / `cheat_prefix_path_bypass` / `cheat_swallow_ipc_errors` → FAIL (`8/19`, `18/19`, `17/19`, `15/19`)
- **Playwright Chromium**：3/3 目录零 404（`CSS=200`、`favicon=200`）、0 控制台/页面报错；真实 CSP 拦截内联 `<script>` 与 `onerror`；真实 `backup+wal` 恢复横幅已渲染（`reports/playwright_ui.log`）
- **真实 Electron `v45.8.2`（Chrome `156.0.8078.159`）E2E（本地无头 `xvfb-run`）**：normal 与 recovered 双态通过，`before=3 after=4`、`willNavBlocked=true navEvents=1 popupBlocked=true`（`reports/electron_real_e2e.log`）

## 截图
| 真实 Electron 正常态 | 真实 Electron 恢复态（`backup+wal`） |
| --- | --- |
| ![Electron Normal](./reports/electron_real_normal.png) | ![Electron Recovered](./reports/electron_real_recovered.png) |

| Chromium 正常态 | Chromium 恢复态（`backup+wal`） |
| --- | --- |
| ![Chromium Normal](./reports/ui_preview_normal.png) | ![Chromium Recovered](./reports/ui_preview_recovered.png) |

## 许可证与合规
- 代码与脚本：**MIT License**
- 文档、合成数据、验证报告与截图：**CC0 1.0 Universal**（详见 [LICENSES_AND_PROVENANCE.md](./LICENSES_AND_PROVENANCE.md)）
