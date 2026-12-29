# 参考解说明（SOLUTION_NOTES）

1. **D1 · IPC 并发竞态与乐观锁（`vaultStore.js`）**
   - 根因：基线版本直接异步读文件 → `await` 写入延时 → 覆盖写文件，并发调用出现严重的 Lost Update；`expectedRevision` 被忽略。
   - 修复：使用串行 Promise 链互斥锁（`runExclusive`）保护全部写操作并维护内存权威快照与单调 `revision`；校验 `expectedRevision` 不一致时返回 `CONFLICT`，删除后更新返回 `NOT_FOUND`。
   - 替代等价实现（见 `meta_tests/alt_solution/`）：改用显式 FIFO `pendingQueue` + `draining` 互斥器与 `fs.promises.writeFile` 原子替换同样通过全部验证。

2. **D2 · Electron 沙箱、IPC 边界与路径逃逸（`main.js` / `security.js` / `preload.js` / `ipcHandlers.js` / `pathGuard.js` / `renderer/index.html`）**
   - 根因：`nodeIntegration: true` / `contextIsolation: false` / `sandbox: false` / `webSecurity: false`；`preload.js` 泄露原始 `ipcRenderer` 与通用 `invoke`；`ipcHandlers.js` 未校验 `senderFrame.url` 与入参 Schema；`pathGuard.js` 使用有前缀伪造漏洞的 `startsWith`。
   - 修复：全部收紧为最小权限安全基线；使用 `path.relative` + `fs.realpathSync` 防御 `../`、前缀伪造（`/tmp/safe-evil`）、空字节与符号链接逃逸；添加严格 CSP `<meta>`。

3. **D3 · 原子写盘与崩溃恢复（`vaultStore.js` + `renderer/app.js`）**
   - 根因：直接 `writeFile` 覆写 `vault.json`，崩溃截断后启动直接将主库重置为空数组。
   - 修复：采用临时文件 + `fsync` + 原子 `rename` 写盘并维护 `vault.json.bak` 与 `vault.wal.jsonl`；加载损坏文件时先重命名隔离为 `vault.json.corrupt.<ts>`，再从备份与未应用 WAL 恢复数据，并通过 `getRecoveryInfo()` 在渲染器展示恢复横幅。
