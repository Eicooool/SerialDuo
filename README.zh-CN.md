# SerialDuo

[English](README.md) · **简体中文** · [Windows x64 下载](https://github.com/Eicooool/SerialDuo/releases)

[![CI](https://github.com/Eicooool/SerialDuo/actions/workflows/test.yml/badge.svg)](https://github.com/Eicooool/SerialDuo/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/Eicooool/SerialDuo)](https://github.com/Eicooool/SerialDuo/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg)](#快速上手)

**一个串口，终端、脚本和 AI 都能用。**

在 Windows 上用 SerialDuo 打开开发板串口，Codex 就能通过 MCP 和你一起看输出。开启写入审批后，你可以先核对它要发的命令，只放行这一次，再在同一个终端里查看回复、动手复测。命令行和 WindTerm 也能加入这个会话。

![COM6 上 ping 网关失败。用户开启写入审批，允许 Codex 检查一次网口。Codex 批注链路断开，用户插紧网线后复测，网关在 0.8 ms 内回复。](docs/serialduo-demo.gif)

*SerialDuo 2.3.0 模拟会话。* 紫色的 `TX · Codex` 标出 MCP 客户端发出的命令。点击 `Link detected: no` 旁的批注图标，可以核对设备原始回复。

[快速上手](#快速上手) · [接入 Codex](#接入-codex) · [命令行](#命令行) · [接入 WindTerm](#接入-windterm) · [写入权限](#写入权限) · [查看与发送](#查看与发送) · [MCP 工具](#mcp-工具) · [从旧版升级](#退出与更新)

## 快速上手

下载 [SerialDuo 2.3.1 Windows x64 版](https://github.com/Eicooool/SerialDuo/releases/tag/v2.3.1)，或[从源码构建](#源码与许可)。从 2.2.x 及更早版本升级时，请先看[退出与更新](#退出与更新)。

| 使用场景 | 2.3.1 文件 | 启动方式 |
| --- | --- | --- |
| 日常桌面调试 | `SerialDuo_2.3.1_x64-setup.exe` | 安装后从开始菜单打开 |
| 免安装，桌面和脚本一起用 | `SerialDuo-2.3.1-windows-x64.zip` | 解压后运行 `SerialDuo.exe`，同目录有 CLI 和 MCP |
| 脚本、自动化或无桌面环境 | `serialduo-cli-2.3.1-windows-x64.zip` | 解压后运行 `serialduo-cli.exe --help` |
| 支持 MCPB 的客户端 | `serialduo-mcp-win32.mcpb` | 在客户端导入，内含 `server/serialduo-mcp.exe` |

桌面窗口需要 WebView2 运行时。独立 CLI 和 MCP 无需 WebView2。免安装版默认与安装版共享数据，随程序携带数据的方法见[日志与配置](#日志与配置)。

### 连接并共享串口

1. **确认设备。** 点击标签页旁的「+」，选中空闲串口就会立即连接。想先检查参数，可从右上角展开左侧串口栏，用方向键浏览，核对端口号和硬件 ID 后按 Enter 连接。打开串口或切换 DTR/RTS 可能让部分板卡复位。
2. **设置波特率。** 点击顶栏的波特率数字即可在线改速，无需断开。桌面端按端口号和硬件 ID 记住成功应用的波特率。新设备默认使用 115200、8N1、无流控，DTR 与 RTS 关闭。
3. **设置写入权限。** 接入 AI 前，点击顶栏的「共享」，选择「只读观测」或「写入审批」。右侧「协作」页可查看当前策略和在线客户端。
4. **发送命令。** 可以在底部发送栏编辑后发送，也能聚焦终端直接输入。默认开启直输，按键前先检查提示符，单独按 Enter 也可能执行之前留下的命令。

底部的「直输 / 只读」只控制本窗口的键盘直输。要限制外部客户端，请修改顶栏的[写入权限](#写入权限)。

**切换标签页会保留连接。** 点「×」关闭已连接的标签页会断开所有客户端对该串口的访问并停止采集，已保存的历史仍可搜索。

### 命令行

在解压目录打开 PowerShell。以下示例假设目标为 `COM6`，请按实际设备修改。已连接时可跳过 `open`，用 `status` 确认现有参数和权限。

```powershell
$sd = '.\serialduo-cli.exe'
& $sd ports
& $sd open COM6 --baudrate 115200 --permission approve_write
& $sd status COM6
& $sd read COM6 --max-bytes 4096
& $sd search COM6 watchdog --limit 20
```

`ports` 和 `status` 不会启动后台。后台未运行时返回 `running: false`，退出码为 0。用 `profiles list` 查看设备档案。命令中的 `COM6` 也可替换为唯一的档案别名或 ID，换 USB 接口后仍需核对硬件身份。

下列示例可单独运行。前两条适用于 Linux 控制台，开启审批时需要在桌面确认。`send` 默认不追加换行，`execute` 默认追加 CR，忽略命令回显并等待匹配。`wait` 默认从调用时开始观察新输出。

```powershell
& $sd send COM6 'cat /proc/uptime' --newline cr
& $sd execute COM6 'dmesg | grep -i reset' --expect 'reset cause' --timeout 10 --capture
& $sd wait COM6 --expect 'ready' --timeout 30
& $sd marker COM6 'watchdog reset' --severity warn --incident
& $sd export COM6 .\boot.log --format log --timestamps --include-tx
```

- `& $sd tail COM6 --from-end` 跟随新数据，`--from-start` 从实时缓冲区起点开始，`--raw` 直接输出并刷新字节流。按 `Ctrl+C` 结束跟随。
- `& $sd lock COM6 --ttl 60 -- send COM6 'uptime' --newline cr` 在同一会话里持锁发送，命令结束后释放。锁不能跳过审批。
- `reconfig` 调整串口参数，`control` 控制 DTR/RTS，`break` 发送 BREAK。先核对板卡接线和启动方式。完整参数见 `& $sd --help`。

默认输出 JSON。退出码 `0` 表示成功，`1` 表示 I/O 或配额错误，`2` 表示参数或游标错误，`3` 表示服务或协议错误，`4` 表示端口、历史或采集状态异常，`5` 表示权限、写锁或审批失败，`6` 表示等待超时，`7` 表示部分写入，`130` 表示取消。收到 `PARTIAL_WRITE` 时，先看 `error.details.bytes_written` 和 `total_bytes`。超时或部分写入后请核对设备状态，自动重发可能重复执行命令。

### 接入 Codex

在 Codex 的 `config.toml` 加入以下配置。把路径改为本机绝对路径，重新连接 MCP 会话。桌面包中的 `serialduo-mcp.exe` 不弹控制台窗口。仅下载 CLI 时，把程序名换成 `serialduo-cli.exe`，保留 `mcp` 参数。

```toml
[mcp_servers.serialduo]
command = 'C:\Tools\SerialDuo\serialduo-mcp.exe'
args = ["mcp"]
```

第一次可以先让助手查历史，确认它读到的是目标设备的日志。

> 只用 `list_ports` 和 `search_history` 查 COM6 最近的 watchdog 记录，按 `boot_id` 分组，列出每次超时前最后一条警告。保持串口开关状态不变，不要写入设备。

要试用上面的网口检查，先确认 COM6 已进入 Linux Shell，板上有 `ethtool`，且目标网口为 `eth0`。选择「写入审批」并保持桌面窗口打开。

> 查看 COM6 上最近一次 ping 失败的记录。只申请执行 `ethtool eth0 | grep "Link detected"`，说明检查目的。收到回复后用 `annotate_log` 批注原文，不要修改网络配置。

其他支持 stdio 的客户端也可使用同一个可执行文件。采用 `mcpServers` 配置格式时可参考下例。使用 `servers` 的客户端请替换外层键名。

```json
{
  "mcpServers": {
    "serialduo": {
      "command": "C:\\Tools\\SerialDuo\\serialduo-mcp.exe",
      "args": ["mcp"]
    }
  }
}
```

### 接入 WindTerm

在 SerialDuo 连接设备，点击右上角权限按钮复制 Telnet 地址。在 WindTerm 新建 **Telnet** 会话，填入 `127.0.0.1` 和复制到的端口号。关闭串口后再打开，默认会重新分配端口。脚本可读取 `status COM6` 返回的 `telnet`。

需要透明字节流时，在打开串口时加 `--raw-tcp`，连接 `raw_tcp` 返回的地址。Telnet 可用 `--telnet-mode read_only` 限制写入或用 `disabled` 关闭。两种端点都只监听本机，默认拦截首包 HTTP 请求并记录 `security_reject`。不要把端口转发到不受信任的网络。

## 写入权限

在权限菜单查看当前连接的客户端、写锁和本机端点。新配置默认使用 `shared`。

| 策略 | 谁可以写入 |
| --- | --- |
| `read_only` 只读观测 | 保留桌面操作者的写入权，禁止外部客户端写入 |
| `approve_write` 写入审批 | 外部写入先显示客户端、端口和请求内容。可用 `Alt+Y` 允许一次，`Alt+N` 拒绝，或放行该会话 10 分钟 |
| `shared` 共享写入 | 多个客户端按队列写入，回复都来自同一串口 |
| `exclusive` 独占写入 | 仅写锁持有者可写，其他客户端仍可读 |

外部输入命中高危命令规则时，即使处于共享模式或临时放行期也要审批。需要审批但没有桌面在线，或默认 30 秒内无人响应，请求会被拒绝。规则只能识别已配置的模式，请在授权前检查实际命令。

外部写锁默认租期 300 秒。点击串口窗口顶部活动提示中的停止按钮，可中止该窗口显示的任务。如果它是唯一的任务且来自外部客户端，还会尝试接管写锁。`Ctrl+Shift+E` 会尝试接管当前串口并中止该口的全部运行任务。接管成功后切到独占策略。恢复协作时，释放写锁并切回所需策略。已经发到设备的字节无法撤回。

## 查看与发送

| 操作 | 默认快捷键 | 用法 |
| --- | --- | --- |
| 命令面板 | `Ctrl+Shift+K` | 搜索串口、操作或预设命令。焦点在直输区外时也可用 `Ctrl+K`。默认快捷键方案下，在直输区按 `Ctrl+K` 会向设备发送 `0x0B` |
| 发送栏 | `Ctrl+Shift+B` | 显示或隐藏发送栏，也可点击状态栏的「发送」重新展开。单行按 Enter，多行按 Ctrl+Enter。支持 HEX、定时发送和命令库，含行尾最多 65,536 字节 |
| 键盘直输 | `Ctrl+Shift+I` | `Ctrl+C` 有选区时复制，否则发送 `0x03`。`Ctrl+V` 将换行转为 CR，超过 4 KiB 会确认。Esc 发送到设备 |
| 查找 / 历史 | `Ctrl+Shift+F` / `Ctrl+Shift+H` | 查找当前内容，或按启动编号、事件类型、关键字和正则检索已保存的记录 |
| 分屏 | `Ctrl+\` | 左右或上下对照两个端口。广播只作用于发送栏和命令库，键盘直输只发往当前串口 |
| 保存现场 | `Ctrl+Shift+M` | 保存串口配置、最近事件、启动摘要和相关采集引用 |

方块光标跟随设备输出，在设备回显前预览你输入的文字。直输区失焦后，第一次按 Enter 只聚焦当前串口并回到底部，长按也不会发送。已聚焦时，Enter 发送回车，Tab 发送 `0x09`。搜索框、发送栏和对话框保留各自的回车操作。

- **更多 → 显示内联 TX 块** 会用紫色标出 MCP 命令，CLI、Telnet 和 Raw TCP 写入以普通文本显示。单独的回车和换行在实时区不占一行，仍可在 HEX 和历史中查看。
- **更多 → 本机回显（显示 GUI TX）** 可在内联 TX 开启时显示桌面端发出的内容。本机回显默认关闭。设备回显仍作为 RX 显示，两者同时开启时，同一条命令可能出现两次。
- **历史** 在断开后仍可查询。重新连接前请核对设备身份。

### 烧录时暂放串口

`& $sd suspend COM6 --reason flashing` 释放物理句柄，保留客户端、实时缓冲和历史。外部工具结束后用 `& $sd resume COM6` 恢复。暂放期间 SerialDuo 无法采集设备输出。

也可用 `& $sd wrap COM6 -- flasher.exe --port COM6` 包住整个操作。将 `--` 后的示例换成实际工具及其参数。子进程退出后，SerialDuo 尝试重新打开并核对硬件 ID。恢复成功后，`wrap` 返回子进程退出码。暂放超时只提醒。若出现 `HWID_MISMATCH`，请先确认接回的是原设备。

## MCP 工具

MCP 通过 stdio 提供 26 个工具，支持取消在途请求和进度通知。只做初始化和列举工具不会打开串口。文本读取默认 `strip_ansi: true`、`include_base64: false`。

| 任务 | 工具 |
| --- | --- |
| 查看设备和会话 | `list_ports`、`port_status`、`open_port`、`close_port` |
| 读取、搜索和对比 | `read_output`、`search_history`、`get_screen_snapshot`、`diff_boots` |
| 发送和等待 | `send`、`send_bytes`、`execute`、`wait_for`、`run_sequence` |
| 协调写入与暂放 | `lock_port`、`unlock_port`、`suspend_port`、`resume_port` |
| 控制硬件 | `control_lines`、`send_break`、`reconfigure_port` |
| 回看长输出与故障现场 | `read_capture`、`search_capture`、`add_marker` |
| AI 协同调试 | `report_activity`、`annotate_log`、`report_finding` |

**全局设置 → AI 协同** 中可分别开关实时工作状态、命令目的与预期结果、日志行内批注、分析结论与通知。四项默认开启，保存后对所有串口生效。关闭后停止接收对应信息，并隐藏终端里的已有内容。重新开启即可查看已保存的记录。串口收发、写入审批和高危警告保持原样。

**在终端里跟进 AI 调试。** 点击串口窗口顶部的活动提示，可展开查看该串口的 MCP 执行请求、等待输出和耗时读取。客户端还可以用 `report_activity` 说明当前任务，默认 60 秒后隐藏，传入 `done: true` 可提前清除。以下请求适合在已经打开的端口试用。

> 请检查 COM6 本次启动的 I²C 超时。用 report_activity 说明正在检查什么，用 search_history 找到相关 RX 行。如果有明确证据，用 annotate_log 批注原文，再用 report_finding 汇总观察结果和仍需验证的原因。最后清除活动状态。不要向串口发送任何内容。

三个协同工具都不会向设备写入字节。批注需要同一条 UTF-8 原始接收记录的 `boot_id`、`seq` 和能唯一定位该行的 `quote`。点击批注可以查看引文和定位原文。批注和发现会作为标记保存在本机历史中，错误级发现还会触发通知。避免在说明中写入凭据。

客户端调用 `send`、`send_bytes` 或 `execute` 时可以提供 `purpose` 和 `expected_result`。审批栏和 TX 详情显示这些说明。预期结果来自客户端，仍需核对实际命令、设备回复和审批范围。

**实时与历史分页。** `read_output` 从 1 MiB 实时缓冲区读取。将 `cursor` 原样传给下一次读取，检查 `bytes_lost`。`search_history` 支持已关闭的端口。用响应中的 `before`（`v2:…`）和相同筛选条件查更早一页。CLI 对应 `read --cursor` 和 `search --before`。两种游标不能互换。遇到 `HISTORY_CHANGED` 时，去掉旧游标重查。

**长输出。** `execute` 或 `wait_for` 设置 `capture: true` 后，超过 64 KiB 的输出才会保存为文件。先看 `preview`、`capture_complete`、`capture_error` 和 `rx_gap_bytes`，再用 `capture_id` 分页或检索。`capture_path` 相对日志根目录，`capture_abs_path` 为绝对路径。CLI 对应 `--capture` 与 `captures list/read/search/prune`。

**故障现场。** 设备档案中的触发规则可自动添加标记或生成现场。手动调用 `add_marker` 时传入 `create_incident: true`，用返回的 `incident_resource_uri` 读取报告。客户端可访问以下九类资源。

```text
serialduo://ports
serialduo://profiles
serialduo://commands
serialduo://port/{port}/plot
serialduo://port/{port}/screen
serialduo://port/{port}/captures
serialduo://port/{port}/capture/{capture_id}
serialduo://incidents
serialduo://incidents/{incident_id}
```

## 退出与更新

关闭窗口或结束 MCP 会话后，后台可能还在采集。CLI 或 MCP 拉起的后台默认在没有桌面连接、没有受管端口且空闲 600 秒后退出。桌面拉起的后台和直接运行的 `serve` 默认不自动退出。

- **更新 2.3.x** 时，先用 `status` 查看占用，和其他使用者确认后用 `close COM6` 逐个关闭端口，再执行 `stop`，退出桌面和 MCP 客户端后替换程序。`stop --force` 会中断所有会话。
- **从 2.2.x 及更早版本升级** 时，先在旧版关闭串口、退出旧客户端。SerialDuo 2.3.x 使用 IPC v2，不能复用旧协议。若需迁移旧便携配置，请在首次启动前让新版程序与旧 `config\` 目录相邻。新版不会搜索其他解压目录。可在启动窗口前执行下列命令。

```powershell
.\serialduo-cli.exe stop --legacy
.\serialduo-cli.exe migrate --dry-run
.\serialduo-cli.exe migrate
```

`stop --legacy` 只停止没有活动端口的旧后台。首次启动也会自动迁移。迁移器读取数据目录和程序目录中的旧配置，将原始 JSON 备份到 `config\backup-v2\`，保留显式设置。重复运行不会覆盖已采用第 3 版配置格式的设置。

## 日志与配置

同一 Windows 账户下的客户端默认使用 `%LOCALAPPDATA%\SerialDuo`。在程序旁创建空文件 `.portable` 可改用同目录的 `data\`。`SERIALDUO_HOME` 或命令行 `--home` 可指定绝对路径，优先于 `.portable`。要共用会话，请确保各客户端指向同一目录。

| 默认位置 | 内容 |
| --- | --- |
| `config/settings.json`、`config/profiles.json` | 窗口与串口默认值、权限、设备匹配、别名和触发规则 |
| `config/commands.json`、`config/logging.json` | 命令库、日志目录、分段大小和采集配额 |
| `logs/COM6/segments/` | RX、实际写入的 TX、来源和端口事件。默认每端口 32 MiB，每段 4 MiB。旧 `previous.jsonl` 和 `events.jsonl` 仍可只读检索 |
| `logs/COM6/captures/`、`logs/COM6/incidents/` | 长输出和故障现场。采集文件上限 128 MiB，默认配额 512 MiB，超额优先淘汰最近最少使用的文件 |
| `runtime/` | 后台连接凭据、按版本和哈希隔离的程序副本及 WebView2 数据 |

分享日志前，请检查命令、回显、设备标识和凭据。分发程序时只使用发布包，避免把自己的 `data\` 或 `runtime\` 上传。

## 源码与许可

Windows x64 开发需要 Rust stable MSVC、MSVC C++ 工具链和 Windows SDK。构建桌面版还需 Node.js 24 和 WebView2。只构建 CLI 时可直接运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/portable.ps1 -Cli`。

```powershell
npm ci
npm run portable
npm run cli
npm run setup
```

[开发与发布指南](https://github.com/Eicooool/SerialDuo/blob/main/docs/DEVELOPMENT.md) 说明如何运行模拟界面、测试三种构型并打包 MCPB。SerialDuo 的使用方式参考了 [dongqifan/serial-hub_mcp @ cd6781b](https://github.com/dongqifan/serial-hub_mcp/tree/cd6781b1ba9c5b2a27e4f33cf2bb7354b4d08cc0)，采用 [MIT 许可](LICENSE)。
