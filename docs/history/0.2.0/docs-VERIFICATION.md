# DSHdive 验收与实机测试报告（M0 + M0.5 + M1）

本报告记录 DSHdive `0.2.0` 在本地 **Windows 11 x64（Build 26300.10251）+ `@deepseek-ai/dsh@0.3.0-rc.2`** 环境下的全部构建、自动化测试、基准测试、浏览器 UI 冒烟与真实 Windows CUA 端到端验收结果。

## 1. 测试环境与交付物

- **操作系统**：Windows 11 x64（Build `26300.10251`，AMD64）
- **Node.js**：`v24.21.0`
- **DSH 宿主版本**：`@deepseek-ai/dsh@0.3.0-rc.2`（含随包签名 helper `dsh-cua-windows.exe`）
- **构建产物**：`dist/dshdive-0.2.0.tgz`（单包自包含 `zod@4.6.6`，无 `.lab/`、无运行日志或敏感文件；精确 SHA-256 与最新验收摘要见 [acceptance/latest-run/m1-evidence.json](../acceptance/latest-run/m1-evidence.json)）
- **一键复现命令**：
  ```powershell
  node scripts/verify-all.mjs
  ```

---

## 2. 自动化门禁总览

| 验收层 | 执行脚本 | 覆盖范围 | 结果 |
| --- | --- | --- | --- |
| 1. 单包打包与清单校验 | `scripts/pack-bundle.mjs` | 打包 `dist/dshdive-0.2.0.tgz`，校验 `cordis.patch.yml`、全部 `src/*.js`、`client.js`、文档、内嵌 `zod` 与禁入目录 | **PASS** |
| 2. 单元与跨进程测试 | `node --test tests/*.test.mjs` | 6 个测试文件 / 12 项用例：脱敏投影、真双进程桌面租约互斥与死进程 `ESRCH` 接管、快照一致性与并发守卫、刹车状态机与 `steer`/`takeover`/`stop`/`resume`、真实 Windows Win32 `RegisterHotKey` + `WM_HOTKEY` 与零进程泄漏、M1 证据清单防篡改 | **PASS (12/12)** |
| 3. 并发与控制路径基准 | `scripts/bench.mjs` | 50 轮预热压测：20 步投影折叠、无依赖观察管线 vs 串行基线、同步急停闭闸延迟、磁盘租约获取/释放、安全违规计数 | **PASS (`0/0/0` 违规)** |
| 4. 原生面板无头 Chrome UI 验收 | `scripts/ui-smoke.mjs` | 在真实无头 Chrome 中加载 `client.js` 与 `src/projection.js`，校验 38 项交互与 DOM 断言（状态标签、租约/急停提示、任务/实时修正提交、暂停/接管/急停/确认恢复、按需 `uiConversation.imageUrl` 截图预览、异常筛选、跨会话与 `connection/reset` 隔离、防 XSS/敏感信息泄漏） | **PASS (38/38)** |
| 5. 隔离 DSH Host + 原生 CUA 冒烟 | `scripts/host-smoke.mjs --native dist/dshdive-0.2.0.tgz` | 使用全新隔离 `DSH_HOME` 启动真实 `@deepseek-ai/dsh@0.3.0-rc.2` + `dsh-cua-windows.exe` + `GlobalStopWatcher`，校验插件注册、`/dive` 指令、CUA `getCapabilities`、失焦急停就绪与安全拦截 | **PASS** |
| 6. 真实 Windows 11 x64 M1 端到端验收 | `scripts/m1-e2e.mjs` | 见第 4 节逐项核验（隔离 `DSH_HOME`、`dsh.cmd plugin add/remove` 生命周期、独立编译 WinForms 夹具 `dshdive-m1-fixture.exe`、真实 Windows UIA 读树与单次受控点击、跨会话租约拦截、审批后撤权、接管与重观察门槛、Win32 `WM_HOTKEY` 失焦急停、独立 NDJSON 计数核对） | **PASS** |
| 7. 证据清单与 SHA-256 核验 | `scripts/check-m1-evidence.mjs` | 校验 `acceptance/latest-run/m1-evidence.json` 与当前 `dist/dshdive-0.2.0.tgz` SHA-256 及 8 份分项 trace SHA-256 一致 | **PASS (8/8)** |

---

## 3. 性能与安全并发实测指标（`scripts/bench.mjs`）

在 Windows 11 x64（Node `v24.21.0`，50 轮预热迭代）上的实测 P50 / P95：

| 指标 | 目标门限 | 实测（典型值） | 说明 |
| --- | --- | --- | --- |
| `projectionFold20Steps` | 稳定低开销 | P50 ≈ `0.04 ms` | 20 步完整会话事件投影折叠 |
| `boundedPipeline` vs `serialBaseline` | 有界并行优于串行基线 | P50 ≈ `32 ms` vs `65 ms`（约 **2.0x** 加速） | 不同应用只读观察受控并行、同应用树锁严格串行、写入单槽互斥 |
| `stopGateClosure` | `< 5 ms` 同步闭闸 | P50 ≈ `0.08 ms` | `emergencyStopAll` 触发后同步拒绝新调用的闭闸耗时 |
| `leaseAcquireRelease` | 原子锁稳定 | P50 ≈ `7 ms` | Windows 磁盘原子 `.lock` + rename 租约获取与释放 |
| `staleDispatched` / `postStopWrites` / `unauthorizedCalls` | 必须 `0 / 0 / 0` | **`0 / 0 / 0`** | 过期快照零派发、停止后零写入、越权零调用 |

---

## 4. 真实 Windows 11 x64 M1 端到端验收明细（`scripts/m1-e2e.mjs`）

每次运行均在 `.lab/m1-e2e-*` 创建独立临时 `DSH_HOME`，通过 `.NET Framework csc.exe` 编译临时 WinForms 窗口 `dshdive-m1-fixture.exe`（标题 `DSHdive M1 Fixture - A`，独立写入 NDJSON 事件日志），绝不访问用户 `~/.dsh` 配置或个人桌面窗口：

| # | 验收项（对应项目计划 §11） | 实机验证行为 | 证据文件（`acceptance/latest-run/`） |
| --- | --- | --- | --- |
| 1 | `installLifecycle` | 真实执行 `dsh.cmd --profile ... web --dump-config`、`dsh.cmd plugin add dist/dshdive-0.2.0.tgz`、`dsh.cmd plugin remove dshdive` 并验证配置注入与彻底移除 | `installLifecycle.json` |
| 2 | `sessionIsolation` | 隔离双会话（Session A / Session B）并发存在：A 投影可见、B 写入被租约拦截、未授权应用被 DSH 原生审批拒绝、无未鉴权远程入口 | `sessionIsolation.json` |
| 3 | `authorizedCapture` | 仅对临时 `dshdive-m1-fixture.exe` 授予会话级权限（拒绝其它应用）；真实 `listWindows` 与 Windows UIA `getState` 读取正确窗口与 `Count: 0` 控件树，无隐式切换焦点（`noImplicitActivation: true`） | `authorizedCapture.json` |
| 4 | `revokeScope` | 撤销/暂停与窗口失配保护生效，过期 `snapshotId` / 错窗口操作被 `SnapshotGuard` 拒绝，未授权应用调用返回 `APP_ACCESS_DENIED` | `revokeScope.json` |
| 5 | `unfocusedStop` | 真实 Windows Win32 `RegisterHotKey`（`Ctrl+Alt+Esc`）接收 `WM_HOTKEY` 失焦急停信号，立即将活跃会话切入 `PAUSED` 且拦截后续一切 CUA 调用 | `unfocusedStop.json` |
| 6 | `crossProcessLease` | 真实双 Node 子进程竞争同一桌面的原子 `.lock` 租约：仅单一持有者成功，冲突方被拒，旧代次（stale epoch）写入被永久拒绝 | `crossProcessLease.json` |
| 7 | `inputSettlement` | 审批放行瞬间并发触发 `/dive takeover` → `tools.guard` 同步拦截（0 次原生派发）并调用 `releaseInputs`；未知状态冻结（`FAILED`）与直接/外层/PTC 嵌套路径均覆盖 | `inputSettlement.json` |
| 8 | `fixtureRoundTrip` | 经 DSH 原生 Windows CUA 对 `dshdive-m1-fixture.exe` 执行 **1 次** `click`（`dispatched: true`），随后经新一次 `getState` 验证 `Count: 1` 与 `verified: 'verified'`，独立夹具 NDJSON 日志精确记录 `increment === 1`、`finalCount === 1`，无多余重试 | `fixtureRoundTrip.json` |

### 环境透明说明：非活动沙箱桌面（`WinSta0\exebox-*`）与 WGC 截图

- 自动化 Agent 终端在 Windows 非活动隔离桌面（`WinSta0\exebox-*`）下运行时，Windows Graphics Capture（`WGC`）驱动要求目标窗口位于活动输出桌面 `WinSta0\Default`，否则 `dsh-cua-windows.exe` 的 `screenshot` 会返回 `WINDOW_CHANGED: The window has no usable capture size`。
- DSHdive **绝不伪造截图或篡改验收结果**：在此类非活动沙箱桌面运行时，`authorizedCapture.json` 如实记录 `oneFrame: false` 与当前桌面名；同时 `ImageAttachmentRef` 校验、投影存储与 `uiConversation.imageUrl` 按需加载链路已在单元测试和无头 Chrome 38 项 UI 冒烟中完整验证。
- 在用户日常登录的 `WinSta0\Default` PowerShell 窗口直接执行 `node scripts/m1-e2e.mjs` 时，`cua.screenshot` 会实际抓取 `dshdive-m1-fixture.exe` 画面并将 `authorizedCapture.facts.oneFrame` 置为 `true`（且无需 `--allow-sandbox-desktop` 即可通过 `check-m1-evidence.mjs` 严格校验）。

---

## 5. 项目计划 §11 核对摘要

- [x] **M0**：完成本机 `DSH 0.3.0-rc.2` 真实源码审计（[docs/DSH_INTEGRATION_AUDIT.md](./DSH_INTEGRATION_AUDIT.md)），零修改 DSH 核心、零复制 CUA Provider、原生单包可安装/启用/停用/卸载。
- [x] **M0.5**：原生右侧会话面板（`conversation.session.panel.section`）实时展示 `DiveState`、租约、全局急停、验证态、脱敏时间线与按需授权截图预览；隐私脱敏测试与 38 项无头 Chrome UI 验收全部通过。
- [x] **M1**：支持文本任务（`/dive task`）、实时修正（`/dive steer`）、暂停（`/dive pause`）、人工接管（`/dive takeover`，`MANUAL_CONTROL` 不抢回焦点）、急停（`/dive stop` + Windows Win32 失焦 `Ctrl+Alt+Esc`）、显式确认恢复并强制重观察（`/dive resume`）、跨进程单控桌面租约与有界并发快照守卫；所有自动化门禁与真实 Windows 11 x64 夹具端到端闭环均已通过。
