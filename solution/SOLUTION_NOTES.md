# 参考解说明（SOLUTION_NOTES · v1.1.0）

1. **D1 · IPC 并发竞态、乐观锁与严格输入校验（`vaultStore.js` + `ipcHandlers.js`）**
   - 根因：基线版本直接异步读文件 → `await` 写入延时 → 覆盖写文件，并发调用出现 Lost Update；`expectedRevision` 被忽略；允许重复 ID 创建；`pinned: "false"` 被隐式转换为 `true`。
   - 修复：使用串行 Promise 链互斥锁（`runExclusive`）保护全部写操作并维护内存权威快照与单调 `revision`；校验 `expectedRevision` 不一致时返回 `CONFLICT`，删除后更新返回 `NOT_FOUND`；拒绝重复 ID（`DUPLICATE_ID`）；严格校验 `pinned` 为布尔值及全部字段类型（否则 `INVALID_INPUT`）。
   - 替代等价实现（`meta_tests/alt_solution/`）：改用显式 FIFO `pendingQueue` + `draining` 互斥器与同步 WAL + 原子替换，同样通过全部 `17/17` 验证。

2. **D2 · Electron 沙箱、真实启动入口、IPC 边界与路径逃逸（`main.js` / `security.js` / `preload.cjs` / `ipcHandlers.js` / `pathGuard.js` / `renderer/*`）**
   - 根因：`nodeIntegration: true` / `contextIsolation: false` / `sandbox: false` / `webSecurity: false`；`npm start` 未真实启动 Electron；`preload` 未实际调用桥接初始化；`pathGuard.js` 存在前缀伪造与**悬空符号链接**漏洞；缺少 `favicon.svg` 与 `alt_solution/src/renderer/styles.css`。
   - 修复：
     - 锁定 `electron@45.8.2`（`workspace/package-lock.json`），`main.js` 接入真实 `app.whenReady()` 生命周期；新增沙箱兼容 CommonJS `preload.cjs` 调用 `contextBridge.exposeInMainWorld('clipVault', api)`，不泄露原始 `ipcRenderer` 或通用 `invoke`。
     - `pathGuard.js` 改为 `fs.lstatSync` + 逐级目录分量校验 + `readlinkSync`/`realpathSync`，阻止 `../`、前缀伪造、空字节、已有/悬空文件与目录符号链接，实机 `clip:export` 返回 `PATH_ESCAPE` 且不创建外部文件。
     - 补齐严格 CSP `<meta>` 并在真实 Chromium 与真实 Electron `v45.8.2` 中实测拦截内联 `<script>`、内联 `onerror`、弹窗与渲染进程发起的 `will-navigate` 外链跳转。
     - 补齐三套目录的 `styles.css` 与 `favicon.svg`，验证零 404 与零控制台报错。

3. **D3 · Schema 校验、WAL 提交语义、崩溃恢复与损坏隔离（`vaultStore.js` + `renderer/app.js`）**
   - 根因：直接 `writeFile` 覆写 `vault.json`；缺少 `title` 的非法结构被当作合法数据导致搜索崩溃；WAL 写入后主文件原子 `rename` 前 `SIGKILL` 未在重启时重放。
   - 修复：
     - 严格校验 `Vault` 与每条 `Clip` 的必填字段、类型及 ID 唯一性；非法主文件隔离重命名为 `vault.json.corrupt.<ts>`。
     - 明确提交协议：先 `appendWalSynced()`（写入并 `fsync`）再执行临时文件 + `fsync` + 原子 `rename` 并更新 `vault.json.bak`。提供 `CLIPVAULT_CRASH_AFTER_WAL_SYNC=1` 测试钩子在真实子进程中触发 `SIGKILL` 回归验证。
     - 启动时无论主文件是否有效，均检查并按 `revision` 升序幂等重放待处理 WAL（跳过截断尾行），覆盖“合法旧主文件 + 新 WAL”、“损坏主文件 + 备份 + WAL”、“截断 WAL”与“连续中断”。
     - `getRecoveryInfo()` 返回真实恢复元数据（`source: 'primary+wal' | 'primary+wal_sanitized' | 'backup+wal' | 'backup' | ...`、`walQuarantinedFile`、`corruptWalLines`），渲染器据此展示恢复横幅。

4. **`v1.2.0` 增量修补（第二轮复测两项遗漏）**
   - **P0 · 无换行符 WAL 坏尾拼接与连续崩溃丢数据（`vaultStore.js`）**：启动时校验每一行及末尾 `\n`；若存在坏行或缺失 `\n`，先隔离拷贝至 `vault.wal.corrupt.<ts>.jsonl` 再原子重写清空 `vault.wal.jsonl`，并在 `appendWalSynced`/`appendWalSync` 追加前检测末字节（非 `\n` 时强制前置 `\n` 再写入并 `fsync`）；同时在 `vault.json` 原子 `rename` 后执行父目录 `fsync`。`reference` 与 `alt_solution` 均通过 `CRASH-05`。
   - **P1 · 校验与写入间 TOCTOU 目录/叶子符号链接替换竞态（`pathGuard.js` + `ipcHandlers.js`）**：新增 `writeSafeExportFile()`，在 Linux 下通过 `/proc/self/fd/<dirfd>/<segment>` + `O_DIRECTORY | O_NOFOLLOW` 固定目录 inode，核验 `readlinkSync('/proc/self/fd/<dirfd>')` 未变化且未逃逸后，再经 `O_CREAT | O_EXCL | O_NOFOLLOW`（`reference` 临时文件 + `fsync` + 原子 `rename`）或 `O_TRUNC | O_NOFOLLOW`（`alt_solution`）写入并 `fsync`。`clip:export` 先读取快照再直接调用 `writeSafeExportFile`，消除 `await` 间隙。`reference` 与 `alt_solution` 均通过 `SEC-08`。
