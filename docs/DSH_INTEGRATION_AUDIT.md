# DSH 集成审查 · 0.3.0

2026-12-15 在 Windows 上核对。DeepSeek Harness Desktop 随附 primary-runtime 的 desktopVersion 和 PATH 中的 dsh.cmd 均为 0.3.0-rc.2。桌面运行时 Node 为 24.22.3，系统 Node 为 24.21.0。宿主版本按 package.json 精确限制。

| 接口 | 用途 | 验证边界 |
|---|---|---|
| Cordis bundle 与 Client graph | 加载入口和会话分栏 | CLI Web 隔离 profile 已加载，未在个人 Electron 会话安装 |
| commands、sessionProjections | 命令回执、工具事件、附件引用 | 原生 Host 冒烟和投影回归 |
| tools.guard、tools/execute | 审批后复核、派发与清理 | 真实 Host 拒绝受管写入，受控路径使用替身测试 |
| webServer.register | 同源本机控制票据和心跳 | Host 注册与模拟请求测试，真实浏览器全链路待验 |
| Windows Computer Use | 授权应用、窗口、截图和输入 | 当前环境的原生辅助程序启动失败，未完成实机验收 |

当前宿主的命令回调没有直接提供客户端身份，控制命令需先由已认证本机面板申请票据。Web 路由随插件释放。面板不会绕过 DSH 获取截图。Windows 桌面版运行时版本匹配不代表桌面壳已通过完整交互验收。
