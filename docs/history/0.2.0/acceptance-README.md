# DSHdive Windows 11 x64 M1 验收套件

本目录包含面向 **Windows 11 x64 + DSH `0.3.0-rc.2`** 的隔离实机验收夹具与证据产物：

- `Fixture.cs` / `Fixture.ps1`：低风险、无个人数据的临时 WinForms 测试窗口（`DSHdive M1 Fixture - A`），仅包含一个计数器标签和按钮，独立将 `shown` / `increment` / `closed` 写入本地 NDJSON 日志用于客观核对单次操作次数。自动化脚本 `scripts/m1-e2e.mjs` 会通过 Windows 自带 `.NET Framework csc.exe` 将 `Fixture.cs` 编译为独立 GUI 进程 `dshdive-m1-fixture.exe`，确保与 `powershell.exe` 权限完全隔离。
- `latest-run/m1-evidence.json` 及各分项脱敏 trace：由 `node scripts/m1-e2e.mjs` 在隔离 `DSH_HOME` 中运行真实 `@deepseek-ai/dsh@0.3.0-rc.2` 与随包 Windows CUA helper（`dsh-cua-windows.exe`）后生成，包含发布包 SHA-256 与各分项 trace 文件 SHA-256。

## 一键复现验收

```powershell
# 打包并执行全部 M0 + M0.5 + M1 验收门禁
node scripts/verify-all.mjs

# 或单独运行真实 Windows 11 x64 M1 端到端验收
node scripts/m1-e2e.mjs
```

> 验收过程全程使用 `.lab/` 下的临时隔离 `DSH_HOME`，不读写用户日常 `~/.dsh` 配置、凭据、个人会话或个人工作窗口，测试结束自动关闭测试窗口并清理临时目录。
