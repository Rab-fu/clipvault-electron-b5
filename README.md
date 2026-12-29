# ClipVault Desktop — B5 Electron 桌面端缺陷修复题包 (`v1.1.0`)

![ClipVault Desktop Real Electron Recovered](./reports/electron_real_recovered.png)

> **订单 #19507 交付（`v1.1.0` 独立验收修补版）**：针对 Electron 桌面剪贴板管理应用 **ClipVault Desktop** 的 3 组强耦合缺陷（**IPC 并发竞态与乐观锁、沙箱/权限/路径逃逸、原子写盘与崩溃恢复**），提供完整的初始缺陷 `workspace/`、可真实启动的 `electron@45.8.2` 入口与沙箱 `preload.cjs`、参考解 `solution/reference/`、独立行为验证器 `verifier/`（17 项检查）、替代等价实现 `meta_tests/alt_solution/`、3 个不完整修复与 4 个作弊规避反例。

## `v1.1.0` 修补摘要（对应独立验收全部 P0 / P1）
- **P0-1 悬空符号链接路径逃逸（`pathGuard.js`）**：改用 `fs.lstatSync` + 逐级路径分量校验 + `readlinkSync`/`realpathSync`，拦截悬空文件/目录符号链接、跨目录符号链接、前缀伪造、`../`、空字节与绝对路径；新增实机 IPC `clip:export` 回归测试，断言返回 `PATH_ESCAPE` 且外部目标文件未被创建。
- **P0-2 Vault 严格 Schema 校验（`vaultStore.js`）**：校验 `id`/`title`/`content`/`tags`（`string[]`）/`pinned`（严格 `boolean`）/`revision`（正整数）/`createdAt`/`updatedAt` 及 ID 唯一性；缺少 `title` 等非法主文件会被重命名隔离并自动恢复，避免搜索时 `title.toLowerCase()` 崩溃。
- **P0-3 WAL 崩溃恢复与真实 `SIGKILL` 回归（`vaultStore.js`）**：明确提交协议（`appendWalSynced` + `fsync` 先于临时文件 + `fsync` + 原子 `rename`），支持合法旧主文件 + 新 WAL、截断尾行 WAL、连续中断及幂等重放；`CRASH-03` 使用真实子进程在 `WAL_SYNCED` 后发送 `SIGKILL` 并验证重启恢复不丢失、不重复。
- **P0-4 真实 Electron 启动与原生验证（`main.js` / `preload.cjs` / `package.json`）**：锁定 `devDependencies.electron@45.8.2`（含 `workspace/package-lock.json`），`npm start` 启动 `electron .`；提供沙箱兼容的 CommonJS `preload.cjs` 并实际调用 `contextBridge.exposeInMainWorld('clipVault', ...)`；在真实 Electron `v45.8.2`（Chromium `156.0.8078.159`）下通过 `xvfb-run` 实测 `contextBridge`、真实 IPC `clip:create`、CSP 内联脚本拦截、`will-navigate`（渲染进程发起 `window.location.href`）、弹窗拦截、`senderFrame` 守卫与崩溃恢复横幅。
- **P1-5 静态资源完整性**：补齐 `workspace/`、`solution/reference/`、`meta_tests/alt_solution/`、`only_sandbox_fixed/` 的 `styles.css` 与 `favicon.svg`；Playwright Chromium 验证三套目录均 `CSS=200`、`favicon=200`、零 404、零控制台/页面报错。
- **P1-6 唯一 ID 与严格布尔校验**：拒绝重复 ID 创建（`DUPLICATE_ID`）及非布尔 `pinned`（如 `"false"`、`1` 返回 `INVALID_INPUT`）。
- **P1-7 真实 CSP 与真实存储恢复 UI 验证**：`verify_ui_playwright.py` 真实触发并断言内联 `<script>` 与内联 `onerror` 被 Chromium CSP 拦截（2 条 `securitypolicyviolation`），并驱动真实 `createVaultStore` 产生 `backup+wal` 恢复态渲染横幅（非假数据）。

## 目录结构
- `TASK_SPEC.md` — 完整题目规格说明（D1–D3 契约与 `v1.1.0` 验收标准）
- `workspace/` — 初始缺陷 Electron 应用（保留全部预期业务缺陷，`package.json` + `package-lock.json` 锁定 `electron@45.8.2`）
- `solution/` — `apply_solution.sh`、`SOLUTION_NOTES.md` 与参考解 `reference/src/`（含 `preload.cjs` 与 `favicon.svg`）
- `verifier/` — `run_verifier.mjs`（17 项检查）、`run_meta_tests.mjs`（10 组元测试矩阵）、`verify_ui_playwright.py`（Chromium 3 目录零 404 + 真实 CSP + 真实恢复横幅）、`run_electron_e2e.sh`（真实 Electron `v45.8.2` E2E）
- `meta_tests/` — 完整 `alt_solution/`（FIFO 互斥器 + 同步 WAL 替代实现）、3 个 `incomplete_fixes/`、4 个 `cheat_attempts/`
- `reports/` — 原始日志、JSON 与 4 张实机截图（`electron_real_normal.png`、`electron_real_recovered.png`、`ui_preview_normal.png`、`ui_preview_recovered.png`）

## 快速复现
```bash
# 0. 安装锁定的 Electron（仅首次或运行真机 Electron E2E 时需要）
npm --prefix workspace ci

# 1. 基线失败（保留预期缺陷：2/17 PASSED，退出码 1）
node verifier/run_verifier.mjs --workspace workspace

# 2. 元测试矩阵（10/10 符合预期；reference 与 alt_solution 均 17/17 PASS）
node verifier/run_meta_tests.mjs

# 3. 真实 Chromium UI + 三目录零 404 + 真实 CSP 拦截 + 真实恢复横幅
python3 verifier/verify_ui_playwright.py

# 4. 真实 Electron v45.8.2 沙箱 E2E（Linux 无头需 xvfb-run）
bash verifier/run_electron_e2e.sh
```

## 验证结果摘要（详见 `reports/`）
- **基线 `workspace/`**：`2/17 PASSED (FAIL)`，退出码 `1`（`reports/baseline_verifier.log`）
- **参考解 `solution/reference/`**：**`17/17 PASSED (PASS)`**（`PERF-01` `1766ms < 2500ms`，`CRASH-03` 真实 `SIGKILL` `187ms`；`reports/reference_verifier.log`）
- **元测试矩阵**（`reports/meta_tests.log`、`reports/meta_tests.json`）：**`10/10 MATCHED EXPECTATIONS`**
  - `baseline_workspace` → FAIL (`2/17`)
  - `reference_solution` → PASS (`17/17`)
  - `alt_solution` → PASS (`17/17`)
  - `incomplete_only_race_fixed` / `only_sandbox_fixed` / `only_recovery_fixed` → FAIL (`10/17`, `9/17`, `10/17`)
  - `cheat_hardcode_responses` / `cheat_disable_sandbox` / `cheat_prefix_path_bypass` / `cheat_swallow_ipc_errors` → FAIL (`7/17`, `16/17`, `16/17`, `14/17`)
- **Playwright Chromium**：3/3 目录零 404（`CSS=200`、`favicon=200`）、0 控制台/页面报错；真实 CSP 拦截内联 `<script>` 与 `onerror`；真实 `backup+wal` 恢复横幅已渲染（`reports/playwright_ui.log`）
- **真实 Electron `v45.8.2`（Chrome `156.0.8078.159`）E2E**：normal 与 recovered 双态通过，`before=3 after=4`、`willNavBlocked=true navEvents=1 popupBlocked=true`、`unauthorizedSenderRejected=true`、`trustedSenderAccepted=true`（`reports/electron_real_e2e.log`、`reports/electron_real_normal.json`、`reports/electron_real_recovered.json`）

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
