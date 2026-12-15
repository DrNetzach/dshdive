# DSHdive · DSH 原生集成审计报告（M0 / M0.5 / M1）

- **审计日期**：2026-12-15
- **审计宿主环境**：Windows 11 x64（Build 26300.10251，AMD64）、Node.js `v24.21.0`、.NET SDK `6.0.418`、Git `2.55.0.windows.5`
- **锁定目标 DSH 版本**：`@deepseek-ai/dsh@0.3.0-rc.2`（本机全局 CLI 路径 `%APPDATA%\npm\node_modules\@deepseek-ai\dsh`）
- **本机其它 Desktop 安装备注**：本机 `%LOCALAPPDATA%\Programs\DeepSeek Harness` 存在旧版 `0.2.1-rc.3`（内置运行时不包含 `0.3.0-rc.2` 对应 CUA/SessionPanel 扩展点，**不在本包兼容范围内**；本包 `engines.dsh` 明确锁定 `0.3.0-rc.2`，实机验收基于本机真实 `@deepseek-ai/dsh@0.3.0-rc.2` 与其随包 Windows CUA helper `dsh-cua-windows.exe`）。

---

## 1. 已验证的 DSH `0.3.0-rc.2` 真实源码与公开扩展点

所有结论均基于本机已安装的 `@deepseek-ai/dsh@0.3.0-rc.2` 源码核验，未依赖任何未公开私有 HTTP 接口，未修改 DSH 核心代码，未复制或竞争注册 CUA Provider。

| 能力域 | 真实源码路径（相对于 `@deepseek-ai/dsh/node_modules/@deepseek-ai/`） | 核验结论 | DSHdive 的原生接入方式 |
| --- | --- | --- | --- |
| 单包与启停 | `cordis-plugin-loader`、`dsh-plugin-manager`、`package.json` (`dsh.bundle.patch`) | `dsh.bundle.patch: "./cordis.patch.yml"` 在 `dsh plugin add/remove` 时由官方插件管理自动装载、配置合成与卸载；`ctx.effect` 保证停用/热重载/卸载时逆序清理。 | [package.json](../package.json) + [cordis.patch.yml](../cordis.patch.yml) 单包交付，打包 `zod@4.6.6`（`bundleDependencies`），无独立伴侣。 |
| 会话面板插槽 | `dsh-client-ui-session-panel/src/client/index.ts`、`slots.ts`、`dsh-client-ui-session/src/client/index.ts` | `conversation.session.panel.section` 为 `scope: 'session'` 插槽；`dsh-client-ui-session` 通过 `SessionStandardProps` 向组件注入 `sessionId`、`useSession`、`useProjection`、`useAccess`。 | [client.js](../client.js) 经 `window.__ModuleLoader__.load` 复用 DSH React 注册分栏，按 `sessionId` + `connection/reset` 代次隔离状态。 |
| 宿主→客户端实时推送 | `dsh-session-projection/src/index.ts`、`dsh-api-session-controller/src/control.ts` | `ctx.sessionProjections.register(def)` 在会话事件提交时同步折叠，并经 `SessionControlController` 自动流式推送给 `useProjection(key)`，断线重连自动发送全量基线。 | [src/projection.js](../src/projection.js) 注册 `dshdive`（`stateVersion: 2`），仅保存有限方法词表、计数、验证态、校验后的 `ImageAttachmentRef` 与白名单指令回执。 |
| 客户端→宿主控制 | `dsh-commands/src/index.ts` | `ctx.commands.register` 注册 `/dive` 命令；客户端经 `ctx.remote.commands.execute(sessionId, line, [])` 调用；`recordInput: false` 防止命令入参重复落盘。 | [src/host.js](../src/host.js) 注册 `/dive status | task | steer | pause | takeover | stop | resume | inspect-apps | clear`。 |
| 工具策略与执行拦截 | `dsh-tools/src/pipeline.ts`、`dsh-tool-registry-ptc/src/index.ts` | `ToolExecutionPipeline.prepare()` 在 `tools/pre-execute` 与用户审批（`serviceAsk`）**之后**执行 `ctx.tools.checkGuards(exec)`；`dispatch()` 执行 `ctx.waterfall(..., 'tools/execute', ...)`。关键发现：**`PtcToolRegistry` 为 `cua_run_code` 内部每次子调用实例化同一 `ToolExecutionPipeline(ctx)`**，因此全局 `ctx.tools.guard` 和 `tools/execute` 同时覆盖直接 `cua`、外层 `cua_run_code` 与 PTC 内部嵌套 `cua` 子调用！ | [src/safety.js](../src/safety.js) 双层拦截（`tools.guard` + `tools/execute`），外层 `cua_run_code` 绑定熔断信号但不占单步写入互斥锁，嵌套 `cua` 逐次受检并进入树锁/写入槽，无死锁且彻底封堵审批后撤权竞态。 |
| CUA 授权、事件与持键清理 | `dsh-cua/src/index.ts`、`application-access.ts`、`access.ts`、`tool-registration.ts`、`held-inputs.ts`、`protocol.ts` | `ApplicationAccess.select/run` 负责按会话/持久应用审批与撤权取消；`cua/operation-submit` 仅发布脱敏的 `{ sessionId, method, target: { appId, appName, windowId } }`，不含输入原文；`ctx.cuaPrograms.releaseInputs(agent)` 可触发原生 `releaseHeldInputs` 清理持键。 | DSHdive 仅监听 `cua/operation-submit` 更新目标应用名称（绝不订阅含键盘文本的 `cua/operation-prepare`），停止/接管/打断时调用 `cuaPrograms.releaseInputs(agent)`，失败或超时即转 `FAILED` 冻结所有 CUA 写入。 |
| 截图附件授权加载 | `dsh-cua/src/index.ts`、`dsh-client-ui-conversation/src/client/conversation/assembly.ts`、`historical-images.ts` | CUA `screenshot` 经 `admitEncodedImages` 存入 `attachments` 并随 `tool/result` 返回 `ImageAttachmentRef`；客户端经 `ctx.uiConversation.imageUrl(sessionId, ref)` 按会话缓存加载并随会话释放自动 `URL.revokeObjectURL`。 | 面板默认折叠截图，仅在用户主动点击「查看最近截图」时校验 `sha256` 引用并调用 `uiConversation.imageUrl`，切换会话立即清空。 |
| Windows 原生 Provider | `dsh-cua-windows/src/index.ts`、`native-runtime.ts`、`native/bin/win-x64/dsh-cua-windows.exe` | 随包附带 x64 原生 helper，支持 `getCapabilities`、`listApps`、`getApp`、`listWindows`、`getState`、`screenshot`、`invoke`、`click` 等 25 项能力及 `heldInputState`。 | 100% 复用官方 `cua-windows`，不自造键鼠引擎；为弥补 DSH CUA 不独占桌面的限制，插件补充跨进程 `DesktopLeaseManager` 与 `SnapshotGuard`。 |

---

## 2. 宿主差距与最小安全补齐方案

1. **宿主未提供系统级失焦急停快捷键**：`dsh-client-shortcuts/src/native.ts` 仅覆盖窗口聚焦时的应用内快捷键，不能在 DSH 失焦时中断桌面输入。
   - **已实施补齐（[src/global-stop.js](../src/global-stop.js)）**：Windows 11 x64 下由插件在自身生命周期内拉起隐藏的 Win32 `RegisterHotKey` 消息循环（`Ctrl+Alt+Esc`，冲突回退 `Ctrl+Shift+Pause`），零 CPU 轮询、监听 `stdin` EOF 与父进程 PID 退出即销毁；若系统策略阻止注册，Host 自动降级为只读模式并拒绝全部 CUA 写入。
2. **宿主未提供跨会话/跨进程单控桌面租约**：DSH 文档明确说明 CUA Provider 不为单个 Session 独占桌面。
   - **已实施补齐（[src/lease.js](../src/lease.js)）**：基于独占 `.lock` 文件、原子替换、TTL 续租、死进程 `ESRCH` 接管与单调 fencing epoch 实现跨会话与跨进程桌面互斥，所有写入与焦点变更动作必须持锁。
3. **同应用多窗口并发读树导致快照 ID 互相覆盖**：
   - **已实施补齐（[src/snapshot-guard.js](../src/snapshot-guard.js)）**：对 `(sessionId, appHandle)` 的 `getState` 与控件动作严格串行，并校验 `windowId` / `snapshotId` / `treeRevision`；同时在暂停/接管/打断恢复后强制 `requireReobserve`，禁止沿用旧坐标。

---

## 3. 安全与发布边界声明

- 本插件**永远不代替用户授予应用权限**，所有目标应用均由 DSH 原生 CUA 弹窗审批。
- 已送达操作系统的鼠标/键盘输入无法回滚；急停与人工接管保证**同步阻止后续新派发**、取消在途调用、释放租约与受控持键，无法确认时自动进入 `FAILED` 冻结态。
- 实测数据与验收清单见 [docs/VERIFICATION.md](./VERIFICATION.md)。
