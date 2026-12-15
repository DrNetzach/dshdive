# DSHdive

**让 DeepSeek Harness (DSH) 实时看见、理解并受控操作你的桌面。**

DSHdive 是面向 **DSH `0.3.0-rc.2`**（Windows 11 x64）的**原生单包插件（Bundle）**，不修改 DSH 核心、不注册竞争 CUA Provider、不依赖独立桌面伴侣程序。通过 DSH 原生会话面板（`conversation.session.panel.section`）、`sessionProjections`、`commands`、`tools.guard`、`tools/execute` 与跨进程桌面租约，完整交付 **M0 + M0.5 + M1** 受控桌面交互能力。

## 核心能力（v0.2.0 · M1）

- **原生会话面板（`client.js`）**：嵌入 DSH 会话右侧面板，实时展示 `DiveState` 状态（就绪 / 观察中 / 执行中 / 待验证 / 已暂停 / 人工接管 / 停止中 / 结果未知）、全局急停状态、桌面租约归属、目标应用、动作后验证状态、脱敏时间线与按需加载的授权关键帧截图。
- **文本任务与实时修正**：直接在面板或聊天栏通过 `/dive task <任务>` 下发任务，执行中通过 `/dive steer <修正>` 安全打断、释放受控输入、要求重新观察并提交修正指令。
- **人机共控与人工接管**：随时一键 `暂停`（`/dive pause`）、`人工接管`（`/dive takeover`，进入 `MANUAL_CONTROL`，AI 不会自动抢回鼠标或焦点）、`急停`（`/dive stop`）与带确认的 `恢复 AI`（`/dive resume`，强制重新观察后方可继续写入）。
- **系统级失焦急停**：在 Windows 11 x64 自动注册 Win32 全局热键 `Ctrl+Alt+Esc`（冲突时自动回退 `Ctrl+Shift+Pause`），即使 DSH 处于后台失焦状态也能立即冻结所有 CUA 写入、释放租约与受控输入；若全局急停未能就绪，自动降级为只读观察模式。
- **跨进程单控租约与快照守卫**：跨会话、跨进程原子锁文件（含死进程 PID 接管与单调代次 fencing）保证同一桌面同一时刻最多一个自动输入控制者；按 `(session, appHandle)` 串行化 `getState` 与控件动作，防止同应用双窗口快照覆写与过期元素派发；同时覆盖直接 `cua`、`cua_run_code` 与 PTC 嵌套子调用。
- **严格隐私脱敏**：投影与日志仅保存有限方法词表、计数、耗时、校验后的 `sha256` 附件引用和短应用名，绝不记录 `typeText`、`paste` 原文、剪贴板、密码或原始控件树内容。

## 安装与卸载（DSH 0.3.0-rc.2）

> 建议先在隔离测试 profile 体验，确认满足需求后再安装到日常 profile。

```powershell
# 1. 在隔离 profile 安装发布包
dsh.cmd --profile dshdive-m1 --from-default-profile web --dump-config
dsh.cmd plugin --profile dshdive-m1 add .\dist\dshdive-0.2.0.tgz

# 2. 启动 DSH（确保在插件页启用了原生 Computer Use）
dsh.cmd --profile dshdive-m1

# 3. 卸载（立即清理租约、监听与全局热键）
dsh.cmd plugin --profile dshdive-m1 remove dshdive
```

## `/dive` 指令一览

| 指令 | 作用 |
| --- | --- |
| `/dive status` | 查看当前状态、CUA 加载、全局急停热键、桌面租约与计数 |
| `/dive task <任务>` | 向当前会话下发桌面任务（遵循 DSH 原生 CUA 授权） |
| `/dive steer <修正>` | 保存修正指令、打断当前执行、释放输入并重新观察后继续 |
| `/dive pause` | 暂停本会话新的 CUA 调用并释放租约 |
| `/dive takeover` | 进入 `MANUAL_CONTROL` 人工接管，AI 不自动抢回控制权 |
| `/dive stop` | 紧急停止当前任务、取消队列、释放受控输入与租约 |
| `/dive resume` | 人工确认后恢复 AI（强制先重新观察；未知状态需 `--force`） |
| `/dive inspect-apps` | 查看当前已授权 / 已拒绝的 CUA 应用列表（仅名称与计数） |
| `/dive clear` | 清空面板时间线（保留 DSH 原始会话历史与附件） |

## 本地开发与全量验收

环境要求：Windows 11 x64、Node.js `>=22.19.0`、本地已安装 `@deepseek-ai/dsh@0.3.0-rc.2`。

```powershell
node scripts/verify-all.mjs
```

一键执行：单包打包校验 → 单元测试（投影/跨进程租约/快照守卫/刹车状态机/Win32 全局急停）→ 并发与控制路径基准测试 → 无头 Chrome 面板 UI 验收 → 隔离 DSH Host + Windows CUA 冒烟 → 真实 Windows 11 x64 WinForms 夹具 M1 端到端验收。

相关文档：
- 安全与权限模型：[docs/SAFETY.md](docs/SAFETY.md)
- DSH 集成审计：[docs/DSH_INTEGRATION_AUDIT.md](docs/DSH_INTEGRATION_AUDIT.md)
- M0 / M0.5 / M1 实机验收记录：[docs/VERIFICATION.md](docs/VERIFICATION.md)
- 变更记录：[CHANGELOG.md](CHANGELOG.md)
