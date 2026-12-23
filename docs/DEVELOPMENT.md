# 开发与发布

[English README](../README.md) · [中文使用说明](../README.zh-CN.md) · [Windows 与 Linux 测试工作流](../.github/workflows/test.yml)

## 本地开发

Windows x64 桌面开发需要 Node.js 24、Rust stable MSVC、MSVC C++ 工具链、Windows SDK 和 WebView2 运行时。在仓库根目录打开 PowerShell。

```powershell
npm ci
npm run tauri dev
```

Tauri 会在 `127.0.0.1:1420` 启动 Vite。只运行 `npm run dev` 可在浏览器使用[模拟后台](../src/bridge.mock.ts)检查终端、审批和历史。验证系统剪贴板、文件对话框、真实 IPC 或设备行为时使用 Tauri 窗口。

默认数据目录为 `%LOCALAPPDATA%\SerialDuo`。开发版和发布版连接到同一目录时会共享后台。为避免干扰日常会话，可在专用 PowerShell 窗口中先执行 `$env:SERIALDUO_HOME = Join-Path $env:TEMP 'SerialDuo-dev'`，再从该窗口启动需要互通的客户端。单独的数据目录无法隔离对同一个物理串口的占用。

| 修改内容 | 入口 |
| --- | --- |
| 窗口、连接状态、分屏与会话 | [App.tsx](../src/App.tsx)、[hubStore.ts](../src/store/hubStore.ts)、[sessionPool.ts](../src/store/sessionPool.ts)、[layoutStore.ts](../src/store/layoutStore.ts) |
| 终端、发送、搜索、快捷键 | [UnifiedTerminal.tsx](../src/terminal/UnifiedTerminal.tsx)、[SenderBar.tsx](../src/terminal/SenderBar.tsx)、[search.worker.ts](../src/terminal/search.worker.ts)、[shortcuts.ts](../src/ui/shortcuts.ts) |
| Tauri 命令、IPC v2 请求和订阅 | [bridge.ts](../src/bridge.ts)、[desktop.rs](../src-tauri/src/desktop.rs)、[service.rs](../src-tauri/src/service.rs) |
| 程序入口、CLI、MCP 工具和资源 | [main.rs](../src-tauri/src/main.rs)、[cli.rs](../src-tauri/src/cli.rs)、[mcp.rs](../src-tauri/src/mcp.rs)、[tools.rs](../src-tauri/src/mcp/tools.rs)、[resources.rs](../src-tauri/src/mcp/resources.rs) |
| 串口、写入权限、硬件控制、Telnet 和 Raw TCP | [hub.rs](../src-tauri/src/hub.rs)、[hub/](../src-tauri/src/hub/)、[port/access.rs](../src-tauri/src/hub/port/access.rs)、[port/hardware.rs](../src-tauri/src/hub/port/hardware.rs) |
| 配置迁移、设备档案、日志与导出 | [config.rs](../src-tauri/src/config.rs)、[profiles.schema.json](../src-tauri/src/hub/profiles.schema.json)、[journal.rs](../src-tauri/src/journal.rs)、[history.rs](../src-tauri/src/journal/history.rs) |
| 长输出采集、屏幕快照、触发和现场 | [capture.rs](../src-tauri/src/hub/capture.rs)、[vt.rs](../src-tauri/src/hub/vt.rs)、[trigger.rs](../src-tauri/src/hub/trigger.rs) |

## 三种 Windows 构型

| 程序 | Rust 选项 | 用途 |
| --- | --- | --- |
| `SerialDuo.exe` | 默认 `desktop`，发布加 `custom-protocol` | 桌面窗口、内嵌前端、兼容 CLI 与 MCP 入口 |
| `serialduo-cli.exe` | `--no-default-features` | 控制台、脚本、stdio MCP |
| `serialduo-mcp.exe` | `--no-default-features --features headless-gui-subsystem` | Windows GUI 子系统，使用重定向的 stdio，无控制台窗口 |

只构建 CLI 需要 Rust、MSVC 和 Windows SDK。以下命令可在没有 Node.js、前端资源或 WebView2 的环境中执行。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/portable.ps1 -Cli
.\portable\serialduo-cli\serialduo-cli.exe --help
```

[无头构建脚本](../scripts/headless.ps1)使用 `x86_64-pc-windows-msvc` 目标，检查 PE 子系统和文件大小，再将两种产物分别复制到 `build/<版本>/`。两次编译共用目标目录，应依次执行。

## 验证

先生成 `dist/` 再测试内嵌前端。使用仓库提供的工具链时，可在 PowerShell 中执行 `. .\scripts\headless.ps1`，让当前会话找到 `build/toolchain` 下的 Cargo。

```powershell
node scripts/check-version.mjs
npm test
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --locked --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
cargo test --locked --no-default-features --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --no-default-features --features headless-gui-subsystem --manifest-path src-tauri/Cargo.toml
cargo test --locked --features custom-protocol --manifest-path src-tauri/Cargo.toml
```

Linux CI 安装 `libudev-dev` 和 `pkg-config` 后运行无默认 feature 的 Rust 测试。Windows 的串口驱动、WebView2 和 PE 子系统仍需在 Windows 验证。

### 集成测试

先完成下文的 CLI、桌面便携版和 MCPB 打包，再运行以下命令。测试使用独立的临时数据目录。

```powershell
node --test tests/desktop.test.mjs
$env:SERIALDUO_DESKTOP_EXE = (Resolve-Path 'portable/SerialDuo/SerialDuo.exe').Path
node --test tests/cli.test.mjs tests/portable.test.mjs
```

- [CLI 与 MCP](../tests/cli.test.mjs) 使用 `test-loopback` 的内存串口 `COM65535`，验证迁移、协议、审批、取消、26 个工具、9 类资源、采集和导出。
- [桌面联调](../tests/desktop.test.mjs) 以内嵌前端、独立应用标识和 WebView2 测试窗口验证 Tauri、IPC v2 及 MCP 会话。运行前设置 `$env:SERIALDUO_BENCHMARK = '1'` 会附加 1.5 Mbps、60 秒的渲染压测。
- [便携包](../tests/portable.test.mjs) 对照发布程序验证 ZIP 和 MCPB 内容、前端资源、子系统、交替冷启动、共享后台与数据目录优先级。发布程序不能启用 `test-loopback`。
- 旧版进程升级用例仅在存在 `build/2.2.2/serialduo-cli-2.2.2-windows-x64.zip` 时注册。[测试辅助代码](../tests/support.mjs) 校验旧包身份。缺少该归档时，单独注明没有跑旧版进程互操作。

### 手动检查

| 场景 | 检查要点 |
| --- | --- |
| 终端 | 切换语言、主题、串口和分屏后核对草稿与滚动位置。关闭 TX 显示后仍应看到设备的 RX 回显 |
| 键盘与审批 | 用内存串口检查直输下的 Ctrl+C、粘贴和 Esc。确认拒绝、超时和无人审批时没有字节发出，接管后旧会话不能继续写入 |
| 历史与日志 | 新配置默认每端口 32 MiB、每段 4 MiB。检查跨启动翻页、切换端口时丢弃过期结果、轮转时并发查询和导出 |
| 升级 | 旧后台忙时保留会话。验证首次迁移备份、二次启动幂等和旧日志查询。重装不应覆盖用户已保存的设置 |
| 真机 | 在确认型号、接线、串口参数的测试板上验证高波特率收发、DTR/RTS、BREAK、断线后重连及烧录暂放。分别记录模拟和实机结果 |

## 打包与发布

先退出使用待替换文件的桌面窗口、控制台和 MCP 进程。若需保留工作目录中的程序，可通过 [portable.ps1](../scripts/portable.ps1) 的 `-OutputDirectory` 指定单独的输出目录。`-Setup` 配合该选项会同时生成同一构建的桌面 ZIP。

```powershell
npm run cli
npm run portable
npm run setup
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/mcpb.ps1 -UpdateMetadata
```

| 发布文件 | 生成位置与核对内容 |
| --- | --- |
| `SerialDuo_<版本>_x64-setup.exe` | `src-tauri/target/release/bundle/nsis/`。检查安装语言、桌面程序、CLI、MCP 和许可证 |
| `SerialDuo-<版本>-windows-x64.zip` | `portable/`。仅含三份可执行文件、`README.md` 和 `LICENSE` |
| `serialduo-cli-<版本>-windows-x64.zip` | `portable/`。仅含 `serialduo-cli.exe`、`README.md` 和 `LICENSE` |
| `serialduo-mcp-win32.mcpb` | `build/<版本>/`。仅含 `server/serialduo-mcp.exe`、`manifest.json` 和 `LICENSE` |

1. 同步版本、锁文件、[更新记录](../CHANGELOG.md)、[MCPB 清单](../packaging/mcpb/manifest.json)和 [server.json](../server.json) 的版本与下载标签。打包后再次运行 `node scripts/check-version.mjs` 并检查工作区差异。
2. 中英文 README 分别引用 [英文演示](serialduo-demo-en.gif)和[中文演示](serialduo-demo.gif)。录制使用模拟会话，在画面里标明演示数据。保留独立一行的 Markdown 图片和随后的空行，打包脚本会合并两份说明、改写语言链接并移除动图引用。
3. [mcpb.ps1](../scripts/mcpb.ps1) 的 `-UpdateMetadata` 会更新 `server.json` 的 `fileSha256`。`build/<版本>/SHA256SUMS.txt` 只记录 MCPB。若发布四个包的校验和，请在单独的发布目录中按最终文件生成，签名或重新压缩后重新计算。
4. 仅分发上表文件和校验清单。检查 ZIP 中的离线说明，确认没有附带个人配置、命令、日志、服务凭据或测试截图。发布前区分已完成的自动化验证、真机检查和签名状态。
5. 发布后核对公开下载的 MCPB 哈希与 `server.json` 一致，再按需更新 MCP Registry 和 Glama。验证客户端能初始化并列出 26 个工具和 9 类资源。
