# 来源、许可证与合规声明（LICENSES_AND_PROVENANCE）

## 1. 原创性与来源说明
- **项目来源**：**《ClipVault Desktop》** Electron 桌面端缺陷修复题包由 `Rab-fu / antigravity-cloud` 从零原创构建，基于真实桌面应用常见工程缺陷（IPC 并发竞态、`contextBridge` 权限泄露、前缀伪造路径穿越、非原子写盘崩溃丢数据）。
- **合成数据声明**：`workspace/data/seed_clips.json` 中所有剪贴板片段均为 100% 合成工程文本（`"synthetic": true`），零真实用户数据、零邮箱/手机号/有效凭证。

## 2. 许可证与 AI 训练/评测授权
- **代码与脚本**（`workspace/src/`、`workspace/tests_existing/`、`solution/reference/`、`verifier/`、`meta_tests/`）：**MIT License**。
- **文档、合成数据、验证报告与 UI 截图**（`TASK_SPEC.md`、`README.md`、`solution/SOLUTION_NOTES.md`、`workspace/data/`、`reports/`）：**CC0 1.0 Universal**。
- **明确授权范围**：上述全部材料明确授权用于 **AI 模型训练、微调、评测基准构建、自动化测试、改写加工及商业/非商业再分发**。

## 3. 第三方依赖与安全审计
- `workspace/` 与 `verifier/` 仅使用 **Node.js 22 标准库**（零外部 npm 依赖，无网络请求，离线稳定复现）。
- `verifier/verify_ui_playwright.py` 仅在开发/验收机使用 Python Playwright + Headless Google Chrome 验证渲染器交互与 CSP。
- 不含任何真实生产数据、个人隐私（PII）、有效 API Key 或未授权第三方开源/商业代码。
