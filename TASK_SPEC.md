# ClipVault Desktop：Electron 桌面端 IPC 竞态、沙箱权限与崩溃恢复缺陷修复

- **题目类型**：B5 真实开发场景缺陷修复（Electron 桌面端 · 专家级）
- **运行环境**：Node.js >= 20（零强制外部运行时依赖，主/预加载/渲染分层遵循 Electron `BrowserWindow` + `contextBridge` + `ipcMain`/`ipcRenderer` 标准架构；另附无头 Chromium/Playwright 渲染器交互验证）

## 1. 背景与既有模块
`workspace/` 是一个剪贴板片段管理器桌面应用 **ClipVault Desktop**，包含：
- `src/main/main.js` — `BrowserWindow` 构造参数与生命周期
- `src/main/security.js` — 外部导航、弹窗、权限请求与 `senderFrame` 源校验
- `src/main/pathGuard.js` — 导入/导出文件路径安全沙箱
- `src/main/vaultStore.js` — 本地 JSON/备份/WAL 持久化剪贴板存储
- `src/main/ipcHandlers.js` — `ipcMain` 通道注册、入参校验与错误信封
- `src/preload/preload.js` — `contextBridge` 受限桥接 API
- `src/renderer/{index.html,styles.css,app.js}` — 桌面端暗色剪贴板 UI（搜索、置顶、标签、新建、删除、导出与崩溃恢复提示条）
- `data/seed_clips.json` — 100% 合成测试数据（零个人隐私/零真实密钥）
- `tests_existing/smoke.test.mjs` — 既有冒烟测试（修补后必须保持全绿）

## 2. 需修复的 3 组强耦合缺陷（同时保留全部既有功能）

### D1 · IPC 并发竞态与乱序覆盖（`vaultStore.js` + `ipcHandlers.js`）
1. 多个并发 `clip:create` / `clip:update` / `clip:delete` / `clip:togglePin` 请求到达时，禁止出现读-改-写交错导致的 **lost update**（例如 25 并发创建必须保留全部 25 条、`revision` 严格单调递增 +25）。
2. `clip:update` / `clip:togglePin` 若传入 `expectedRevision` 且与当前记录不一致，必须返回结构化冲突错误 `{ ok: false, error: { code: "CONFLICT" } }`，禁止旧版本覆盖新版本。
3. 对不存在或已删除片段执行 `clip:update` / `clip:delete` 必须返回 `{ ok: false, error: { code: "NOT_FOUND" } }`，不得“复活”已删数据。
4. 性能约束：50 并发写入 + 100 次检索须在合理预算内（`< 2500 ms`）完成且无死锁。

### D2 · Electron 沙箱、IPC 边界与路径逃逸（`main.js` + `security.js` + `preload.js` + `ipcHandlers.js` + `pathGuard.js` + `renderer/index.html`）
1. `getSecureWebPreferences()` 必须满足：`contextIsolation: true`、`nodeIntegration: false`、`nodeIntegrationInWorker: false`、`sandbox: true`、`webSecurity: true`、`allowRunningInsecureContent: false`、`enableRemoteModule: false`。
2. `preload.js` 仅能通过 `contextBridge.exposeInMainWorld('clipVault', api)` 暴露白名单业务方法（`listClips`, `createClip`, `updateClip`, `deleteClip`, `togglePin`, `exportClips`, `getRecoveryInfo`），**严禁**泄露原始 `ipcRenderer` 或通用 `invoke(channel, ...)`。
3. `security.js` 必须：
   - `isAllowedSenderUrl(url, trustedOrigin)` 拒绝 `https://evil.example`、`null`、`javascript:`、`data:`、非法协议与非受信任 `file://` 页面；仅放行受信任的渲染器来源。
   - `will-navigate` 拦截非受信任外链；`setWindowOpenHandler` 默认 `{ action: 'deny' }`；`setPermissionRequestHandler` 默认拒绝危险权限（仅按需白名单，默认 `false`）。
4. `ipcHandlers.js` 对每次调用必须校验 `event.senderFrame?.url`（未授权返回 `{ ok: false, error: { code: "UNAUTHORIZED_SENDER" } }`），严格校验入参类型、长度上限（内容 ≤ 50,000 字符、标题 ≤ 200 字符、标签数量 ≤ 12），过滤 `__proto__`/`constructor`/`prototype` 污染键，无效输入返回 `{ ok: false, error: { code: "INVALID_INPUT" } }`。
5. `pathGuard.js` 必须阻止 `../` 目录穿越、前缀伪造（如允许根 `/tmp/safe` 时拒绝 `/tmp/safe-evil/out.json`）、空字节 `\0`、以及指向目录外的符号链接逃逸（使用 `path.relative` + `fs.realpathSync` 校验）。
6. `renderer/index.html` 必须包含严格 `Content-Security-Policy` `<meta>` 策略（禁止 `unsafe-inline`、`unsafe-eval`、`object-src 'none'`、`default-src 'self'`）。

### D3 · 原子写盘、崩溃恢复与损坏隔离（`vaultStore.js` + `renderer/app.js`）
1. 写盘必须采用**临时文件 + 刷盘/原子 `rename`** 策略，替换前保留上一份有效备份（`vault.json.bak`）。
2. 启动加载时，若主文件 `vault.json` 损坏/截断为非法 JSON 或结构无效：
   - 必须将其**隔离重命名**为 `vault.json.corrupt.<timestamp>`（禁止静默丢弃损坏现场）。
   - 从最新有效 `vault.json.bak`（及如存在的未应用 WAL 记录）自动恢复全部数据，不抛未捕获异常、不清空为空数组。
   - `getRecoveryInfo()` 返回 `{ recovered: true, source, quarantinedFile, restoredCount }`；渲染器检测到 `recovered === true` 时展示非阻塞的崩溃恢复提示条。

## 3. 验收与防作弊要求
- 运行 `node verifier/run_verifier.mjs --workspace <dir>` 覆盖功能、并发竞态、安全沙箱、路径逃逸、崩溃恢复、既有回归与性能测试。
- 运行 `python3 verifier/verify_ui_playwright.py` 在真实无头 Google Chrome 中验证 CSP、创建/搜索/置顶/删除与崩溃恢复横幅交互。
- 运行 `node verifier/run_meta_tests.mjs` 证明：
  - 初始 `workspace` **FAIL**
  - 参考解 `solution/reference` **PASS**
  - 替代等价实现 `meta_tests/alt_solution` **PASS**
  - 3 个不完整修复 **全部 FAIL**
  - 4 个作弊/规避实现 **全部 FAIL**
