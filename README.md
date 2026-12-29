# ClipVault Desktop — B5 Electron 桌面端缺陷修复题包 (`v1.0.0`)

![ClipVault Desktop Preview](./reports/ui_preview_fixed.png)

> **订单 #19507 交付**：针对 Electron 桌面剪贴板管理应用 **ClipVault Desktop** 的 3 组强耦合缺陷（**IPC 并发竞态与乐观锁、沙箱/权限/路径逃逸、原子写盘与崩溃恢复**），提供完整的初始缺陷 `workspace/`、参考解 `solution/reference/`、独立行为验证器 `verifier/`、替代等价实现 `meta_tests/alt_solution/`、3 个不完整修复与 4 个作弊规避反例。

## 目录结构
- `TASK_SPEC.md` — 完整题目规格说明（D1–D3 强耦合契约与验收标准）
- `workspace/` — 初始缺陷 Electron 桌面应用（`src/main/*`、`src/preload/*`、`src/renderer/*`、合成数据 `data/seed_clips.json` 与既有冒烟测试 `tests_existing/smoke.test.mjs`）
- `solution/` — `apply_solution.sh`、`SOLUTION_NOTES.md` 与完整参考解 `reference/src/`
- `verifier/` — `run_verifier.mjs`（12 项独立行为检查）、`run_meta_tests.mjs`（10 组元测试矩阵）、`verify_ui_playwright.py`（无头 Chrome 渲染器交互 + CSP 验证）
- `meta_tests/` — `alt_solution/`（FIFO 互斥器 + 同步原子写盘替代实现）、3 个 `incomplete_fixes/`、4 个 `cheat_attempts/`
- `reports/` — 全部真实运行的原始输出日志、JSON 矩阵与渲染器实机截图 `ui_preview_fixed.png`

## 快速复现（零外部 npm 依赖，Node.js >= 20）
```bash
# 1. 基线失败（既有冒烟与基础 CRUD 通过，其余 10 项缺陷检查失败）
node verifier/run_verifier.mjs --workspace workspace

# 2. 元测试矩阵（验证 verifier 区分基线、参考解、替代等价实现、不完整修复与作弊规避）
node verifier/run_meta_tests.mjs

# 3. 真实无头 Google Chrome UI + 严格 CSP 验证
python3 verifier/verify_ui_playwright.py
```

## 验证结果摘要（详见 `reports/`）
- **基线 `workspace/`**：`2/12 PASSED (FAIL)`（`REG-01` + `FUNC-01` 通过，其余 10 项缺陷全部精准复现；`reports/baseline_verifier.log`）
- **参考解 `solution/reference/`**：**`12/12 PASSED (PASS)`**（`reports/reference_verifier.log`）
- **元测试矩阵**（`reports/meta_tests.log`、`reports/meta_tests.json`）：**`10/10 MATCHED EXPECTATIONS`**
  - `baseline_workspace` → FAIL (2/12)
  - `reference_solution` → PASS (12/12)
  - `alt_solution`（不同实现架构：FIFO 互斥器 + `fsyncSync`/`renameSync`）→ **PASS (12/12)**
  - `incomplete_only_race_fixed` / `only_sandbox_fixed` / `only_recovery_fixed` → **ALL FAIL** (6/12, 8/12, 6/12)
  - `cheat_hardcode_responses` / `cheat_disable_sandbox` / `cheat_prefix_path_bypass` / `cheat_swallow_ipc_errors` → **ALL FAIL** (6/12, 11/12, 11/12, 11/12)
- **无头 Chrome Playwright UI + CSP**：**0 console errors、0 page errors、0 HTTP 404**；崩溃恢复横幅、创建/搜索/置顶/删除与严格 CSP 全部通过（`reports/ui_playwright.log`）

## 许可证与合规
- 代码与脚本：**MIT License**
- 文档、合成数据、验证报告与截图：**CC0 1.0 Universal**（明确允许 AI 模型训练、评测与改写加工；详见 [LICENSES_AND_PROVENANCE.md](./LICENSES_AND_PROVENANCE.md)）
