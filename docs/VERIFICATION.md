# DSHdive 0.3.0 验收范围

**仅供只读预览。M1 未放行。** 2026-12-15 在隔离环境复测，未操作个人桌面或安装到日用 profile。

| 检查 | 结果或限制 |
|---|---|
| 22 项非实机测试 | 覆盖租约、跨进程互斥、断线、失效票据、停止与修正竞态、窗口绑定、乱序截图和证据校验 |
| 面板 | 37 条模拟 DOM 断言通过，涵盖任务、修正、暂停、接管、恢复确认、截图按需加载和切换会话。浏览器未取得有效测试结果，窄屏布局待验 |
| 真实 DSH Web Host | 使用临时 DSH_HOME 加载包，检查 Client 注册、Agent、命令、只读保护和投影 |
| CLI | 使用隔离 pnpm 离线缓存检查安装、禁用配置、重新启用和移除。热停用与卸载后原生监听清理仍需实测 |
| Windows 热键 | 当前隔离环境 RegisterHotKey 返回 register-failed-5。受控验收阻断 |
| 原生 CUA | 系统及桌面随附 Node 均返回 Win32 1314，原生 helper 无法创建生命周期 Job。未取得本版真实截图、计数器操作或真实物理热键证据 |
| 并发 | 脚本用固定延迟模拟并行读取与串行写入，预热 10 次，采样 50 次。结果不可用作真实模型加速承诺 |

## 复现与正式放行

- `npm.cmd run verify:preview` 只对只读包给出结果，明确排除 native-hotkey.test.mjs。安装记录按版本写入 acceptance/preview-0.3.0。
- `npm.cmd run smoke:ui` 需要可用的 Chrome 或 Edge。`npm.cmd run smoke:native` 需要 DSH 的 Windows CUA helper 能创建 Job。
- `npm.cmd run accept:m1` 限活动 Windows Default 桌面的独立计数夹具。它在临时 profile 替换测试入口、模拟控制面板并发送合成消息，单列为开发测试，不能作为正式放行依据。
- `npm.cmd run verify` 检查真实热键、浏览器、原生 Host 和独立的未改动候选包证据。严格校验只接受活动 Default 桌面、schema 2、八组全部实测的 JSON 记录。清单和每组记录必须绑定同一 runId、候选包 SHA-256、检查 ID 和逐项事实。未测字段、布尔值不一致、旧包或旧格式一律拒绝。
- 正式受控版还须在活动桌面采集未改动候选包的实际客户端身份隔离、真实撤权清帧、失焦物理快捷键、持键释放与断线恢复等证据。当前不生成正式放行清单。旧 latest-run 仅为 0.2.0 历史记录。
