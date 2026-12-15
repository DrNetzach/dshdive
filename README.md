# DSHdive

**让 DSH 实时看见、理解并操作你的桌面。**

> [!IMPORTANT]
> **当前进度（2026-12-15）：0.3.0 · 只读预览。M1 未放行。**
> 这份安装包会在所在 profile 全局拦截受管 CUA 写入；不注册全局热键，不执行自动桌面输入。它现在是**观察与安全控制面预览**，不是可以自己动手的桌面代理。
>
> 目标环境：Windows 11 x64、Node.js ≥ 22.19、DSH 0.3.0-rc.2 的本机 profile。插件不修改 DSH 核心，无需单独的常驻服务。

## 📍 现在到哪了

| 里程碑 | 目标 | 状态 | 截至 0.3.0 的实际情况 |
|---|---|---|---|
| **M0** 技术审计与最小验证 | 锁定宿主能力，跑通插件加载与只读观察 | 🟡 部分完成 | 已对齐 DSH 0.3.0-rc.2，审计见 [DSH_INTEGRATION_AUDIT.md](docs/DSH_INTEGRATION_AUDIT.md)；隔离 Host 冒烟通过。**实机授权截图 / 控件树读取未取得证据**：原生 CUA helper 在验收环境启动失败（Win32 1314） |
| **M0.5** 并发与控制权验证 | 租约、快照一致性、停止与接管 | 🟡 部分完成 | 22 项非实机测试全过（租约、跨进程互斥、断线、票据、停止竞态、窗口绑定、乱序截图等）；受控路径只用测试替身验证。物理热键注册失败（`register-failed-5`），真实浏览器链路未测 |
| **M1** DSH 插件 MVP | 面板 + 文字任务/修正/暂停/接管/恢复 + **受控桌面写入** | 🔴 **未放行** | 面板、命令、租约、快照守卫、受控分支代码都在；但分发入口 `readOnly = !fixture` **固定只读**，正式包 `canWrite()` 恒为 false。缺真实 Windows 写入 E2E、撤权清帧、持键释放、断线恢复等证据 |
| **M2** 实时视觉 HUD | 悬浮胶囊、窗口描边、箭头/圈选/文字标注、多屏 DPI | ⬜ 未开始 | 目前全部信息只在 DSH 会话分栏内展示，没有跨应用悬浮层或标注 |
| **M3** 语音与实时打断 | Push-to-talk、ASR、TTS、流式转写、语音修正 | ⬜ 未开始 | 目前只有文字任务/修正与面板按钮 |
| **M4** 连续视觉与性能 | Windows Graphics Capture、帧缓冲、变化检测、关键帧、区域裁剪与隐私遮罩 | ⬜ 未开始 | 现为按需截图 + 控件树。现有并发数据只是固定延迟的模拟基准，**不构成真实加速承诺** |
| **M5** 产品化 | 向导、升级/卸载、崩溃恢复、诊断导出、多屏/UAC、完整 E2E | ⬜ 未开始 | 仅 Windows 11 x64 + DSH 0.3.0-rc.2 精确版本可用 |

### 2026-12-15 实装进展

- 已在 Windows 11 x64 的 **DSH Desktop 0.3.0-rc.2** 上，通过插件页把 `dshdive-0.3.0.tgz` 装入 `desktop` profile 并启用。
- 桌面端插件列表可见 **dshdive** 开关已开启；新会话输入 `/dive` 出现命令补全（「DSHdive · 实时桌面观察、任务修正、人工接管与急停控制」）。这证明客户端注册与 Host 插件加载成立。
- **仍未验证**：在该桌面端完成真实授权截图、控件树读取、受控写入、真实物理急停。安装成功不改变 M1 状态。
- 注意：DSH 0.3.0-rc.2 的 `dsh.cmd plugin --profile desktop …` 会被拒绝（desktop profile 由 Electron 独占管理），要装桌面端请走插件页，见下方安装。

### 离 Skydive 的公开能力还差什么

Skydive 是 OpenAI 在 2026-12-14 公布的 ChatGPT 桌面端实时电脑操作界面（首批 macOS，Windows 后续）。公开卖点是整桌面实时视频流直送模型、语音音频 token 流、同模型 Default 档快 17 倍 / Fastest 档快 26 倍、OSWorld 2.1 平均约 2 分钟、屏幕标注教学、敏感操作前确认与双击 Esc 停止。DSHdive 与它的差距按优先级是：

1. **能真正动手**：先让受控写入通过 M1 实机放行，而不是固定只读。
2. **实时闭环**：连续视觉采集 + 低延迟的模型动作循环。DSHdive 目前按需截图、复用 DSH 模型路由；连续视觉与关键帧在 M4，且计划明确不假设拥有未公开的实时模型接口。
3. **语音与流式打断**：语音/文字随时切换、边说边改方向；DSHdive 只有文字指令，语音在 M3，物理急停尚未注册。
4. **屏幕 HUD 与标注**：直接在屏幕上圈点、绘图、写字；Overlay Engine 在 M2，当前只有会话分栏。
5. **动作策略与基准**：Skydive 用为电脑操作优化的模型并公布端到端数据；DSHdive 不自带模型、不训练动作策略，目前也没有自家 OSWorld 类实测数据。
6. **产品化**：M5 全部未开始。

DSHdive 的定位是本地优先、可审计、随时可停、可人工接管的受控桌面操作，而不是去复制闭源实现。完整设计见 [DSHdive-Project-Plan.md](DSHdive-Project-Plan.md)。

## 0.3.0 只读预览已提供的能力

- 在 DSH 会话分栏查看 Computer Use 调用、原生授权截图引用和控制状态。
- `/dive status` 查看只读状态；`/dive pause`、`/dive stop`、`/dive inspect-apps`、`/dive clear` 可直接使用。
- 在本机面板下发文字任务或修正、选择已观察的窗口、暂停/停止/人工接管/显式恢复确认。提交成功表示已入队；修正会取消当前任务，等候输入清理后再提交；恢复不会续跑旧任务。
- 控制面骨架：跨进程桌面租约与代次 fence、一次性 3 秒控制票据、2 秒心跳 / 6.5 秒失联冻结、人工接管期间冻结其他受管 Host、快照一致性守卫、旧截图/错窗口/失效元素快照不能确认动作、停止结果未知时冻结。投影只保留脱敏状态与截图引用，不保存输入原文、剪贴板或原始控件树。
- 单包内置 zod 4.6.6。

只读预览的限制（必须知道）：

- 会拦截受管 CUA 写入；阻止可能启动程序的 `getApp`，以及包含未知代码的 `cua_run_code`。新会话可能无法取得应用句柄，此时仅能查看可用的发现结果及已有会话记录。没有可用的授权内容时不会生成模拟截图。
- 不注册全局热键，不执行自动桌面输入。命令行、文件等其他 DSH 工具仍按宿主权限运行。
- 同一会话只接受一个面板。出现“控制端已断开”时，确认使用 localhost、127.0.0.1 或 [::1] 上已认证的本机所有者连接，关闭重复面板再重新打开。
- 有新鲜且已获授权的窗口观察时才能选择目标窗口；绑定只会收窄后续受管观察范围，解除绑定或恢复后需要重新观察。其他工具不在该范围内。
- 停止、暂停、接管或断线后，须在本机面板显式确认恢复；只读包恢复后仍然禁止桌面写入。

## 安装

### 方案 A：DSH 桌面端（desktop profile）

1. 安装并启动 DSH Desktop 0.3.0-rc.2。该 profile 由桌面端独占管理，**不要**用 `dsh.cmd plugin --profile desktop`（会被拒绝）。
2. 打开 **插件 → 添加插件**，填入 `dshdive-0.3.0.tgz` 的本地绝对路径，点击安装；完成后点 **立即启用**。
3. 新会话输入 `/dive status`，或在会话分栏打开 DSHdive 面板。

2026-12-15 在 Windows 11 x64 上实测：安装成功、dshdive 开关开启、`/dive` 命令补全出现。**该只读包会在 desktop profile 全局拦截受管 CUA 写入**；不想要时在插件页关闭或卸载即可。

### 方案 B：独立 profile（CLI / 本机 Web，推荐试用方式）

在下载的 tgz 所在目录运行。源码工程中的安装包位于 dist 目录。

```powershell
dsh.cmd --version
dsh.cmd --profile dive-preview-030 --from-default-profile web --dump-config
dsh.cmd plugin --profile dive-preview-030 add .\dshdive-0.3.0.tgz
dsh.cmd --profile dive-preview-030
```

打开 DSH 给出的本机 Web 地址，在会话分栏选择 DSHdive，用 `/dive status` 检查只读状态。各控制动词的票据与恢复规则见上。

## 卸载

桌面端：在 **插件** 页关闭或卸载 dshdive。独立 profile：

```powershell
dsh.cmd plugin --profile dive-preview-030 remove dshdive
```

## 从源码验证

源码归档包含已打包的 zod。源码根目录执行 `npm.cmd run verify:preview`，完成打包、非实机测试、离线面板、隔离宿主、CLI 安装生命周期和模拟并发基准。该命令只验收只读预览。

`npm.cmd test` 含真实 Windows 快捷键测试。`npm.cmd run verify` 是独立的 M1 严格检查，缺少任意必测项都会失败。详见 [验收范围](docs/VERIFICATION.md) 和 [安全说明](docs/SAFETY.md)。

## 文档

- [验收范围与证据边界](docs/VERIFICATION.md) —— 已测什么、没测什么、为什么 M1 未放行
- [安全边界](docs/SAFETY.md)
- [DSH 集成审计](docs/DSH_INTEGRATION_AUDIT.md)
- [更新记录](CHANGELOG.md)
- [项目启动与技术实施方案](DSHdive-Project-Plan.md)
- [0.2.0 历史说明](docs/history/0.2.0/README.md)（其中的“验收通过”结论已撤回，仅作追溯）
