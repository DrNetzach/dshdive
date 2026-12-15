# DSHdive 安全、权限与隐私边界（M1）

## 1. 权限与执行边界

1. **绝不绕过 DSH 原生 CUA 授权**：DSHdive 不注册第二套 CUA Provider、不直接操控鼠标键盘、不调用未公开私有 HTTP 接口。所有桌面访问均经 DSH 原生 `@deepseek-ai/dsh-cua` 的 `ApplicationAccess` 审批链，未授权应用无法被观察或操作。
2. **双层拦截覆盖全部执行路径**：
   - `ctx.tools.guard`（同步阶段，运行于 `tools/pre-execute` 与用户审批之后）：捕获审批等待期间发生的暂停、接管、急停与租约冲突。
   - `ctx.on('tools/execute', ..., { global: true })`：覆盖直接 `cua`、`cua_run_code` 外层以及 PTC（`PtcToolRegistry`）内部的每一次嵌套 `cua` 子调用；在派发前复核代次、租约与快照一致性，并将受控 `AbortController` 熔断信号接入 `exec.signal`。
3. **失焦系统级急停为自动写入前置门槛**：
   - Windows 11 x64 启动时注册 Win32 `RegisterHotKey`（默认 `Ctrl+Alt+Esc`，冲突回退 `Ctrl+Shift+Pause`）。
   - 若系统级全局急停未能成功注册，DSHdive **自动降级为只读观察模式**，放行只读观察方法（`getCapabilities`、`listApps`、`listWindows`、`getState`、`screenshot` 等），拦截一切桌面写入与 `cua_run_code`。
4. **单桌面单控制者租约**：所有会改变窗口、焦点或输入状态的动作必须持有跨进程桌面租约；多会话或多 DSH 进程同时请求时仅一个持有者成功，其余直接拒绝；过期或已退出进程由新控制者通过 `ESRCH` 校验接管，旧代次（stale epoch）永不可复活。

## 2. 停止、人工接管与未知状态冻结

- **同步闭闸优先**：收到 `pause`、`takeover`、`stop` 或 `Ctrl+Alt+Esc` 全局急停时，先同步置位闸门、推进 `epoch`、中止在途信号并释放桌面租约，再异步取消 Agent、等待空闲并调用 `ctx.get('cuaPrograms')?.releaseInputs(agent)` 释放持键。
- **不承诺输入回滚**：已送达操作系统的鼠标/键盘事件无法自动撤销，界面与回执明确提示用户核对桌面。
- **未知状态强制冻结**：若停止超时（默认 4 秒）或 `releaseInputs` 清理失败，会话立即进入 `FAILED`（`uncertain = true`）并冻结全部 CUA 调用，普通 `/dive resume` 会被拒绝，仅在人工检查确认后执行 `/dive resume --force` 方可解除。
- **人工接管与恢复重观察**：进入 `MANUAL_CONTROL` 后 AI 无法抢回控制权；显式 `resume` 后强制置位 `requireReobserve = true` 并注入系统提醒，在完成一次新的 `getState` 或 `screenshot` 之前拒绝任何写入动作，禁止沿用旧坐标。

## 3. 隐私与最小化记录

- `src/projection.js` 使用严格的 Zod schema 与有限方法名白名单，**永不持久化**：
  - `typeText`、`paste`、`pressKey` 的文本或按键内容；
  - 密码框、剪贴板载荷、原始 Accessibility Tree 文本、本地文件路径；
  - 未经白名单校验的 Host 错误堆栈。
- 截图不通过 JSON 传输无限制 Base64，仅保存校验后的 DSH `ImageAttachmentRef`（`sha256` 摘要、MIME、尺寸），并仅在用户于对应会话主动点击「查看最近截图」时通过 `ctx.uiConversation.imageUrl(sessionId, ref)` 按需加载。
- 切换会话或连接重置（`connection/reset`）时自动卸载面板状态并清除当前预览引用，绝不跨会话泄漏画面或控制权，且重连不会自动恢复控制。
