# Changelog

## 0.2.0 (2026-12-15) — M0 + M0.5 + M1 完整交付

### 新增
- **跨进程与跨会话桌面租约（`src/lease.js`）**：基于独占锁文件、原子重命名、TTL 续租、死进程 `ESRCH` 接管与单调代次（fencing epoch）实现单桌面单控制者仲裁。
- **有界并发与快照一致性守卫（`src/snapshot-guard.js`）**：按 `(sessionId, appHandle)` 串行化 `getState` 及控件元素操作；全局单路桌面写入槽；过期 `snapshotId` / 窗口不一致拒绝；恢复后强制先重新观察（`requireReobserve`）；操作后重新观察验证追踪（`verified`）。
- **Windows 失焦系统级急停（`src/global-stop.js`）**：基于 Win32 `RegisterHotKey` 隐藏消息循环注册 `Ctrl+Alt+Esc`（冲突自动回退 `Ctrl+Shift+Pause`），无轮询、随插件退出自动销毁；未就绪时自动降级只读模式。
- **完整状态机与控制指令（`src/safety.js`、`src/host.js`）**：支持 `IDLE`/`OBSERVING`/`EXECUTING`/`VERIFYING`/`INTERRUPTING`/`PAUSED`/`MANUAL_CONTROL`/`STOPPING`/`FAILED` 全状态流转；新增 `/dive task`、`/dive steer`、`/dive pause`、`/dive takeover`、`/dive stop`、`/dive resume`（含 `--force` 未知状态解冻）、`/dive inspect-apps`；覆盖直接 `cua`、`cua_run_code` 与 PTC 嵌套子调用及审批后撤权。
- **升级原生会话面板（`client.js`）**：复用 DSH 主题变量，新增任务下发/实时修正输入框、状态/租约/急停/验证标签、暂停/接管/急停/恢复按钮、确认弹窗与重连隔离。
- **完整测试、基准与实机验收套件**：`tests/*.test.mjs`、`scripts/bench.mjs`、`scripts/ui-smoke.mjs`、`scripts/host-smoke.mjs`、`scripts/m1-e2e.mjs`、`scripts/pack-bundle.mjs`、`acceptance/Fixture.ps1`。

## 0.2.0-preview.1 (2026-12-15)
- 初始 DSH 原生投影（`sessionProjections`）、`/dive` 指令、`SessionBrakes` 与会话面板原型。
