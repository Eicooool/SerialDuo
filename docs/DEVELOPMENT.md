# 开发与发布

仓库提供[英文使用说明](../README.md)和[中文使用说明](../README.zh-CN.md)。构建便携版时会将两版合并为一份离线 `README.md`，保留语言切换链接并移除演示动图。本文说明如何在 Windows x64 上运行、验证和打包 SerialDuo。

## 本地开发

安装 Node.js 24、Rust stable MSVC、MSVC C++ 工具链、Windows SDK 和 WebView2 运行时。在仓库根目录打开 PowerShell。

```powershell
npm ci
npm run tauri dev
```

Tauri 会启动 Vite，开发地址为 `127.0.0.1:1420`。如需验证串口、剪贴板或系统对话框，请在 Tauri 窗口操作。单独运行 `npm run dev` 只启动前端服务。

从 2.2 起，同一 Windows 账户下的开发版、安装版、便携版和 MCPB 共用一个后台。再次启动桌面程序会唤起已有窗口。调试前先确认已有窗口和采集任务可以结束。后台、日志及日志选项位于 `%LOCALAPPDATA%\SerialDuo`，窗口偏好、串口配置、快捷指令和 WebView2 数据留在程序目录。详见[日志与配置](../README.zh-CN.md#日志与配置)。

| 修改内容 | 从这里开始 |
| --- | --- |
| 窗口布局、串口选择、后台状态与重连 | [App.tsx](../src/App.tsx)、[useHub.ts](../src/ui/useHub.ts)、[reconnect.ts](../src/ui/reconnect.ts) |
| 终端输出、历史搜索、键盘直输和指令发送 | [TerminalPanel.tsx](../src/TerminalPanel.tsx)、[terminal/](../src/terminal/) |
| 前端调用与 Tauri 命令、托盘行为 | [bridge.ts](../src/bridge.ts)、[desktop.rs](../src-tauri/src/desktop.rs) |
| 进程入口、CLI 命令、后台连接与 MCP 工具定义 | [main.rs](../src-tauri/src/main.rs)、[cli.rs](../src-tauri/src/cli.rs)、[service.rs](../src-tauri/src/service.rs)、[mcp.rs](../src-tauri/src/mcp.rs)、[tools.rs](../src-tauri/src/mcp/tools.rs) |
| 设备、读写、独占、Telnet 与长输出采集 | [hub.rs](../src-tauri/src/hub.rs)、[hub/](../src-tauri/src/hub/) |
| 配置、日志容量、历史检索与导出 | [config.rs](../src-tauri/src/config.rs)、[journal.rs](../src-tauri/src/journal.rs) |

## 纯 CLI 构建

Windows x64 上只需 Rust stable MSVC、MSVC C++ 工具链和 Windows SDK。以下命令不需要 Node.js、前端资源或 WebView2。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/portable.ps1 -Cli
.\portable\serialduo-cli\serialduo-cli.exe --help
cargo test --locked --release --no-default-features --target x86_64-pc-windows-msvc --manifest-path src-tauri/Cargo.toml
```

默认的 `desktop` feature 启用 Tauri 和窗口，`custom-protocol` 同时启用 `desktop`。CLI 打包脚本（也可用 `npm run cli`）关闭默认 feature，显式指定 Windows x64 目标，把 `src-tauri/target/x86_64-pc-windows-msvc/release/SerialDuo.exe` 复制为 `portable/serialduo-cli/serialduo-cli.exe`。这样不会覆盖 NSIS 和 MCPB 使用的 `target/release/SerialDuo.exe`。分发包 `portable/serialduo-cli-<版本>-windows-x64.zip` 只含程序、双语 README 和许可证。

## 验证

安装依赖后，可分别运行以下检查。前端构建会更新 `dist/`，带 `custom-protocol` 的 Rust 构建使用该目录中的资源。

```powershell
npm test
npm run build
cargo test --locked --release --features custom-protocol --manifest-path src-tauri/Cargo.toml
```

- 前端单元测试覆盖日志解码、清屏游标、发送格式、终端跟随、串口排序与筛选、断开限制和重连判断。构建还会执行 TypeScript 类型检查。
- Rust 测试使用内存串口、回环 Telnet 和临时目录，覆盖读写、独占、采集、配置和历史日志。
- 打包 CLI 并构建桌面版后，运行 `node --test tests/cli.test.mjs`。[CLI 集成测试](../tests/cli.test.mjs) 使用临时 `LOCALAPPDATA`，验证冷查询、重复启停、两个版本轮流启动和复用后台、磁盘日志翻页、MCP 延迟启动及异常连接。只枚举设备，不打开物理串口。
- [便携版集成测试](../tests/portable.test.mjs) 需要先运行 `npm run portable`。测试为所有子进程指定同一个临时 `LOCALAPPDATA`，避免连接或停止日常使用的后台。测试将程序复制到两个目录，模拟便携版和 MCPB 并发启动，核对 `instance_id`、工具参数、初始串口状态和共享历史，再检查残留连接文件与后台重启。完整执行顺序见 [Windows 测试工作流](../.github/workflows/test.yml)。

### 界面与设备检查

| 场景 | 操作与预期 |
| --- | --- |
| 语言与主题 | 打开全局设置，切换语言和主题，放弃更改应保留原设置。保存后检查主窗口、托盘菜单、标题栏和终端，重开窗口应保留选择。切换 Windows 明暗设置时，仅跟随系统模式应同步变化。切换过程中草稿、暂停和串口连接应保留，TX 不应增加。 |
| 侧栏与草稿 | 在 A 输入未发送的草稿，筛选 B 或右键 B 后取消。工作区仍为 A，选中行高度不变。显式切到 B 再回 A，展开指令发送，草稿应保留。 |
| 离线保留 | 仅置顶的串口离线启动时仍可查历史。取消置顶后应恢复原先的手动保留设置。重插后只显示一项。 |
| 滚动到末尾 | 分别在键盘直输关闭和开启时持续追加多屏内容。点击某行、上翻或定位搜索结果后，画面应停留在原处。连续点击两次“滚动到末尾”仍跟随新输出。 |
| 键盘直输 | 在可写的模拟串口上确认默认关闭直输。点击顶栏“键盘直输”后，在输出区键入或粘贴应发送到当前串口。切换串口、更换会话或搜索历史后，直输应关闭，TX 不应自行增加。 |
| 焦点与暂停 | 开启直输后依次按 `Ctrl+F`、`Ctrl+K`、`Esc`，再输入一个字符。字符应留在侧栏，TX 不增加。暂停后在输出区键入或粘贴，TX 不增加。切换串口再切回同一会话，应保留暂停状态。 |
| 编辑草稿时搜索 | 同时开启“键盘直输”和“指令发送”，在草稿框按 `Ctrl+F`，再按 `Esc` 退出搜索。继续键入的内容应留在草稿框，TX 不增加。 |
| 搜索与菜单 | 搜索和换行符菜单再次单击应收起。按 `Ctrl+F` 后选择“搜索历史”，也可右键串口选择“搜索历史”。已连接时，按 `Esc`、关闭搜索或点击“返回实时”均应回到实时输出。串口没有活动会话时，`Ctrl+F` 应直接打开历史搜索。 |
| 日志容量 | 在全局设置中检查默认值 8 MiB。输入空值、小数、0 或 129 时无法保存，1 和 128 均可保存。重启后台后，用 `list_ports` 的 `log_capacity_mib` 核对生效值。 |
| 历史查询 | 已连接时用 `Ctrl+F` 搜索实时输出，确认没有发起历史查询。切换到历史后立即查询。300 毫秒内返回时不显示“正在查找…”和占位图标。慢查询会显示提示，完成后显示结果。 |
| 历史翻页 | 用超过 400 条的模拟日志测试空白查询和关键词查询。每页最多 200 条，向上滚动到顶部时自动补入更早的记录，原可见内容位置保持不变。同一时间戳的多行不能重复或漏读。输入只在最早一页出现的关键词，应可直接找到。 |
| 查询期间切换或清屏 | 在查询结束前返回实时、切换串口或按 `Ctrl+L`。旧请求的结果和定时提示都不能覆盖新界面。实时输出与历史搜索的清屏位置应相互独立，导出仍可读取清屏前保留的接收记录。 |
| 跨目录启动 | 从不同目录依次启动桌面程序，确认只有一个窗口。分别测试桌面版先启动和 MCPB 先启动两种顺序，核对 `list_ports` 中的串口状态与日志目录，并用 `search_history` 查找窗口收到的记录。 |
| 版本差异 | 内部协议兼容时应提示版本差异并复用后台。不兼容时应报错，原后台继续运行。确认串口均已关闭，用原版本手动停止后台，再启动新版。 |
| 多客户端共享 | 在测试设备上连接桌面窗口和本机 Telnet。分配写入独占后，其他客户端应能继续读取，写入应被拒绝，解锁后不补发。 |
| 真机连接 | 用已确认型号和串口参数的测试设备核实波特率、DTR/RTS、热插拔和自动重连。更换设备前先关闭重连。 |

记录验证结果时分开说明自动化测试、模拟界面和真机检查。硬件驱动和控制线行为需要实机验证。

## 构建安装包、便携版和 MCPB

打包前核对 [package.json](../package.json)、[Cargo.toml](../src-tauri/Cargo.toml) 和 [tauri.conf.json](../src-tauri/tauri.conf.json) 的版本，检查窗口标题和两个锁文件是否同步。

### 何时发布 MCPB

桌面版和 CLI 都内置 `mcp` 入口。独立的 MCPB、MCP Registry 和 Glama 按需更新。每次发版前，对照上次发布 MCPB 的标签检查累计改动。

- 仅调整界面、CLI 命令或一般性能时，跳过 MCPB 打包和目录更新。保留上次发布的清单版本以及 [server.json](../server.json) 中的版本、下载地址和 SHA-256。
- 工具名称、说明、参数、返回结构、行为或安装方式变化时，同步发布 MCPB。涉及共享后台、串口读写或日志格式时，验证旧 MCPB 与新后台的兼容性。影响 MCP 的安全问题、数据丢失风险或不兼容变更应及时发布。

### Windows 安装包

运行 `npm run setup` 生成 `src-tauri/target/release/bundle/nsis/SerialDuo_<版本>_x64-setup.exe`。首次打包需要联网下载 NSIS 工具。安装包使用当前用户目录，目标电脑缺少 WebView2 时需要联网下载运行时。打包不会改写便携版目录。

交互安装时分别选择中文和英文，核对欢迎页及新目录首次启动的界面语言。[安装脚本](../src-tauri/installer/hooks.nsh) 仅在设置文件不存在时写入所选语言。在原目录重装时，验证已有的 `config/settings.json` 保持不变。

### 便携版

在新目录首次启动时，Windows 显示语言为简体中文的用户应看到中文，其他用户应看到英语。手动切换语言并保存，重启后应保留选择。

[打包脚本](../scripts/portable.ps1) 会更新 `portable/SerialDuo/` 下的程序、README 和许可证，并重新生成同版本 ZIP。先确认串口任务已结束，停止后台，退出使用该程序的窗口和 MCP 会话。

```powershell
npm run portable
node --test tests/portable.test.mjs
```

用 `portable/SerialDuo/SerialDuo.exe` 或根目录的 `SerialDuo.cmd` 启动。需要桌面和开始菜单入口时运行 [shortcut.ps1](../scripts/shortcut.ps1)。

便携版只分发 `portable/SerialDuo-<版本>-windows-x64.zip`。确认压缩包仅含 `SerialDuo.exe`、`README.md` 和 `LICENSE`。程序目录和用户数据目录可能包含配置、命令、后台凭据和串口日志，不可直接打包。

### MCPB

本次需要发布 MCPB 时，将 [MCPB 清单](../packaging/mcpb/manifest.json) 的版本与本次桌面版对齐。完成 `npm run portable` 后，在仓库根目录运行[打包脚本](../scripts/mcpb.ps1)。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/mcpb.ps1
```

脚本核对版本，并逐个校验包内的 `manifest.json`、`LICENSE` 和 `server/SerialDuo.exe`。产物位于 `build/<版本>/serialduo-mcp-win32.mcpb`，脚本会输出 SHA-256。

1. 将 `server.json` 的版本、带标签的下载链接和 `fileSha256` 更新为本次发布的值。验证客户端无需选择程序路径，调用 `list_ports` 即可连接后台。退出 MCP 会话后后台可能仍在运行，按[退出与更新](../README.zh-CN.md#退出与更新)手动停止。
2. 在 GitHub Release 上传同一份 MCPB，核对公开下载的 SHA-256，再运行 `mcp-publisher publish` 并核对 MCP Registry 收录的版本。
3. 将 Glama 的构建提交切换到该标签对应的提交。使用 `--no-default-features` 构建，核对 `initialize` 的版本和 `tools/list`，再检查工具评分。Linux 构建仅供检查工具定义，实际打开 COM 口需要 Windows。
