# SerialDuo

[English](README.md) · **简体中文** · [下载 Windows x64 版](https://github.com/Eicooool/SerialDuo/releases/latest)

[![CI](https://github.com/Eicooool/SerialDuo/actions/workflows/test.yml/badge.svg)](https://github.com/Eicooool/SerialDuo/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/Eicooool/SerialDuo)](https://github.com/Eicooool/SerialDuo/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg)](#quick-start)

**一个串口，人和 AI 一起调试。**

开发板又重启了。你在终端里敲下 `uptime`，AI 同时回查上一次的 `watchdog` 记录。你们都能看到设备的响应，不用轮流让出 COM 口，也不用把几千行日志粘进对话框。

![模拟调试同一个 COM6。左侧在 SerialDuo 发送 uptime，右侧 AI 通过 MCP 查到看门狗复位记录，双方都读到 uptime: 8 s。](docs/serialduo-demo.gif)

SerialDuo 是面向嵌入式开发的 **Windows x64 串口工具**，提供安装版和便携版。后台只需打开一次物理串口，桌面窗口、WindTerm 等本机 Telnet 终端和支持 MCP 的 AI 助手就能共用这条连接。

- **各按自己的进度读日志。** 你暂停显示或清屏，AI 仍能跟进新输出。拔掉设备后，双方还能查已保存的接收记录。
- **交接写入，不用重连。** 默认共享写入。指定一个会话独占写入后，其他会话仍能看设备响应。
- **长日志先看首尾。** 为 `execute` [开启采集](#采集长输出)后，超过 64 KiB 的输出会写入本机文件。保存成功时，AI 拿到文件路径和首尾预览。

[快速上手](#快速上手) · [命令行](#命令行) · [接入 Codex](#接入-codex) · [接入 WindTerm](#接入-windterm) · [查看与发送](#查看与发送) · [MCP 工具](#mcp-工具) · [常见问题](#常见问题) · [源码构建](#源码与许可)

## 快速上手

运行 `SerialDuo_<版本>_x64-setup.exe`，选择 **中文(简体)** 或 **English**。安装程序默认安装到当前用户的 `%LOCALAPPDATA%\SerialDuo`。首次安装时应用沿用所选语言，在原目录重装会保留已有设置。

> 安装包暂未做代码签名，首次运行时 Windows SmartScreen 可能弹出警告，点击**更多信息 → 仍要运行**即可。

使用桌面便携版时，将 ZIP 解压到可写的本地目录，并确认已安装 WebView2 运行时。首次启动时，如果 Windows 显示语言为简体中文，界面就用简体中文，其他语言均使用英语。程序会在便携目录中保存这项选择。

只用命令行或 MCP 时，可以从 [Releases](https://github.com/Eicooool/SerialDuo/releases) 下载 `serialduo-cli-<版本>-windows-x64.zip`，解压后运行 `serialduo-cli.exe --help`，无需安装桌面版或 WebView2。也可以[从源码构建](#源码与许可)。

### 连接设备

1. 从开始菜单启动 SerialDuo，或双击便携版目录中的 `SerialDuo.exe`。
2. 按 `Ctrl+K` 搜索串口号、硬件描述或别名，选中目标串口。如果 WindTerm 等终端正在占用这个 COM 口，先断开原连接，稍后改用[本机 Telnet](#接入-windterm)。
3. 打开串口或切换 DTR、RTS 可能使设备复位。核对设备、波特率和[其他串口参数](#串口参数与重连)后，点击 **连接串口**。终端默认实时显示设备发来的数据。

### 命令行

在解压目录打开 PowerShell。直接运行 `serialduo-cli.exe` 会显示帮助。`SerialDuo.exe` 支持相同的命令，无参数时打开桌面窗口。两个版本共用当前 Windows 账户的后台、串口和日志。

```powershell
.\serialduo-cli.exe ports
$state = .\serialduo-cli.exe status | ConvertFrom-Json
$state.running
.\serialduo-cli.exe status COM6
```

**脚本兼容性**　`ports` 和 `status` 不启动后台。以前后台未运行时查询会失败，现在查询成功退出码为 `0`，请改读 `running`。后台未运行时两者返回 `running: false` 和 `open: []`，`ports` 还会枚举系统串口并返回 `available`。`status COM6` 的 `open` 是布尔值，`connected` 表示设备是否仍连接。连接失败、协议不兼容和参数错误会写入标准错误并返回非零退出码。

| 命令 | 行为 |
| --- | --- |
| `start`、`stop` | 可重复执行。已有后台时复用，已停止时再次停止也成功。还有串口打开时拒绝停止。 |
| `open COM6 --baudrate 115200` | 按需启动后台。请先核实设备和参数，打开串口或切换 DTR、RTS 可能使设备复位。 |
| `read COM6`、`tail COM6` | 只读已打开的串口。`read` 可用 `--cursor` 接续上次读取。`tail` 从缓冲区起点持续输出，每个非空数据块一行 JSON，按 Ctrl+C 结束。 |
| `send COM6 "uptime"` | 向已打开的串口原样写入 UTF-8 文本，不追加换行，不自动重试。写入成功不代表命令已执行。 |
| `search COM6 "error" --limit 20` | 按需启动后台。串口关闭后仍可查磁盘日志。用相同关键词和 `--before` 传回上一页的 `before`，直到该值为 `null`。CLI 和 MCP 的翻页参数格式不同，请在各自的接口内使用。 |
| `close COM6` | 关闭所有会话共用的串口，请确认其他人已用完。 |
| `mcp` | 通过标准输入输出提供 MCP。仅初始化和列出工具不会启动后台，实际调用工具时按需启动。 |

### 接入 Codex

从 2.2 起，同一 Windows 账户下，一个桌面窗口和多个 MCP 会话共用一个后台。程序可以放在不同目录，[版本不同但协议兼容](#退出与更新)时也能共用。

在 Codex 的 `config.toml` 中加入以下配置。将 `command` 换成 `SerialDuo.exe` 或 `serialduo-cli.exe` 的绝对路径，再重启对应的 MCP 会话。

```toml
[mcp_servers.serialduo]
command = 'C:\Tools\SerialDuo\SerialDuo.exe'
args = ["mcp"]
```

### 接入其他 MCP 客户端

**通过 MCPB 安装。** 在 [Releases](https://github.com/Eicooool/SerialDuo/releases) 中找到最近一次包含 `serialduo-mcp-win32.mcpb` 的发布，下载后用支持 MCPB 的 Windows x64 客户端安装。包内自带 `SerialDuo.exe`，版本可能早于桌面版。退出 MCP 会话后，后台仍可能运行，参见[停止方法](#退出与更新)。

手动配置时，让客户端通过 stdio 运行 `SerialDuo.exe mcp`。在 Claude Code 中执行以下命令。

```powershell
claude mcp add serialduo -- C:\Tools\SerialDuo\SerialDuo.exe mcp
```

Cursor 用户编辑 `~/.cursor/mcp.json`，Claude Desktop 用户编辑 `claude_desktop_config.json`。

```json
{
  "mcpServers": {
    "serialduo": {
      "command": "C:\\Tools\\SerialDuo\\SerialDuo.exe",
      "args": ["mcp"]
    }
  }
}
```

VS Code（`.vscode/mcp.json`）结构相同，只是键名用 `servers` 而不是 `mcpServers`。

### 让 Codex 查一次日志

要把写入权留在自己手里，点击右上角的 **共享写入**，在 **本窗口** 这一行选择 **独占写入**。这样后台会拒绝其他会话向该串口写入。

把 COM6 换成实际串口号，将下面这段话发给 Codex。

> 用 SerialDuo 确认 COM6 是否已连接。未连接就停下。已连接的话，告诉我波特率和本机 Telnet 地址，再列出最近 5 条包含 watchdog 的接收记录，附上 UTC 时间和原文。全程只读，不要开关串口、更改参数或发送任何字符。

即使没有命中 `watchdog`，Codex 报出的波特率和 Telnet 地址也应与窗口一致。查历史期间，窗口会继续显示设备的新输出。需要让 AI 发命令时，再[交接写入权](#交接写入权)。

## 共享串口

```text
Desktop  ───────────┐
WindTerm ── Telnet ─┼── SerialDuo 后台 ── COM6 ── 开发板
Codex    ── MCP ────┘
```

### 接入 WindTerm

右键已连接的串口，选择 **复制 Telnet 地址**。在 WindTerm 里新建 Telnet 连接，填入该地址。COM6 通常对应 `127.0.0.1:2306`。端口优先使用 2300 加串口编号，冲突时会自动分配，请以窗口显示为准。等欢迎行和协商结束后再输入中文。

### 交接写入权

点击右上角的 **共享写入** 或 **独占写入**，打开 **连接管理**。如果已有会话独占写入，先 **解除独占**，再为本窗口、指定的 Telnet 客户端或 MCP 会话选择 **独占写入**。这里也可以断开指定的 Telnet 客户端。

独占期间其他会话仍可读取，后台会拒绝它们的写入，解锁后不会补发。持有者断开会话或串口断开时会释放独占。

**交接前先看终端里有没有半条命令。** 共享输入可能交错，回车可能执行其他人尚未完成的输入。写入成功、看到回显或匹配到提示符都不能证明命令执行成功。超时或断连后先核实设备状态，避免重复发送。

## 查看与发送

### 串口参数与重连

启动时只枚举串口，重复启动会唤起已有窗口。按 `F5` 刷新，按 `F2` 重命名。搜索时只筛选列表，单击结果或按 `Enter` 切换串口。置顶的串口离线后仍会显示，取消置顶后恢复原有的离线保留设置。

| 入口 | 初始波特率 | 其他默认参数 |
| --- | --- | --- |
| 桌面窗口 | COM6、COM9、COM10、COM11 为 1500000，其余为 115200 | 8N1、无流控、DTR 和 RTS 均为低电平 |
| MCP 的 `open_port` | 115200，建议显式指定 | 8N1、无流控、DTR 和 RTS 均为低电平 |

桌面窗口优先使用已保存的串口参数。按 `Ctrl+,` 打开全局设置。自动重连只适用于本窗口主动打开后意外掉线的设备。已知硬件标识发生变化时会取消重连。不同设备可能报告相同标识，更换设备前请关闭自动重连。

在全局设置首行选择**界面语言**（简体中文、English）和**主题**（浅色、深色、跟随系统），点击**保存**即可生效。默认主题为浅色。选择跟随系统后，界面会随 Windows 的明暗设置切换。更改语言和主题不会断开串口或改变终端编码。

### 终端操作

| 任务 | 操作 |
| --- | --- |
| 查看实时输出 | 点击日志行或手动上翻可停在当前位置，点击 **滚动到末尾** 恢复跟随新输出。关闭键盘直输时，右键输出区可切换时间戳和 HEX 显示。 |
| 暂停显示 | 暂停时无法通过键盘直输发送内容，点 **继续** 恢复。后台继续采集，每路实时缓冲区为 1 MiB，写满后会覆盖最早的数据。 |
| 搜索实时输出 | 在已连接的串口上按 `Ctrl+F`，直接输入关键词。默认只查当前窗口保留的实时输出。`Enter` / `Shift+Enter` 查找下一个或上一个匹配项。`Esc` 关闭搜索，`Ctrl+L` 清除当前显示。 |
| 搜索历史 | 在搜索栏选择 **搜索历史**，也可从串口右键菜单进入。没有活动会话时，`Ctrl+F` 直接打开历史搜索。输入关键词并按 `Enter` 可检索磁盘上保留的接收记录，留空则查看全部。每次最多加载 200 条，向上滚动到顶部会自动加载更早的记录或匹配项。按 `Esc` 退出，已连接时也可点击 **返回实时**。 |
| 导出接收日志 | 右键串口选择 **导出日志**，保存为 `.log` 或 `.txt`。程序按窗口编码解码接收数据，导出为 UTF-8 文本。 |
| 编辑后发送 | 点击终端顶栏的 **指令发送** 展开编辑框。单行按 `Enter` 发送，`Shift+Enter` 换行，多行按 `Ctrl+Enter` 发送。切换串口时，当前窗口按串口保留未发送的草稿。↑ / ↓ 可回看该串口最近 50 条成功写入的指令。 |
| 直接输入 | 顶栏的 **键盘直输** 默认关闭。有写入权限时，开启直输即可将输出区内键入或粘贴的内容直接发往串口。切换串口、开始新会话或搜索历史都会关闭直输。 |

文本发送默认追加 CRLF，也可选择 LF 或不追加。勾选 HEX 后默认不追加换行，按字节输入成对的十六进制数字。点击已保存的快捷指令只会填入编辑框，确认后再发送。窗口编码支持 UTF-8、GB18030 和 Latin-1，独立于 Telnet 和 MCP。

**清屏只影响本机窗口。** 每个串口分别保存实时输出和历史搜索的清屏位置。清屏不会删除磁盘日志，也不会改变其他客户端的读取位置、导出内容或 MCP 历史结果。

## MCP 工具

先调用 `list_ports` 查看 `available` 和 `open`。如果目标已打开，先用 `port_status` 核对参数和写入权限。需要新开时再调用 `open_port`。以 COM6 为例，确认设备使用 1500000 波特率后，可传入以下参数。

```json
{"port":"COM6","baudrate":1500000}
```

| 工具 | 使用要点 |
| --- | --- |
| `list_ports`、`port_status` | 查看可用设备、已打开的串口、客户端和写入锁。`list_ports` 不打开硬件。 |
| `open_port`、`close_port` | 已打开的串口可按相同参数复用，参数冲突会被拒绝。关闭会影响所有使用者。 |
| `read_output` | 首次省略 `cursor` 可从缓冲区最早保留的位置读起。只想看新输出时，传入 `port_status` 返回的 `cursor_end` 作为起点。后续传回上次读取的 `cursor`，检查 `has_more` 和 `bytes_lost`。串口重开后需重新获取游标。 |
| `search_history` | 断开后仍可检索已保存的接收记录。按字面关键词匹配，忽略大小写，时间戳为 UTC。每页默认 100 行，最多 500 行。保持串口和关键词不变，将返回的 `before` 原样传入下一次查询即可获取更早的匹配行。`before` 为 `null` 时已到最早一页。 |
| `send`、`send_bytes` | `send` 按指定编码写文本，不自动换行。`send_bytes` 使用 `base64_data` 传入原始字节。 |
| `execute` | 写入文本和换行符，再等待输出中出现指定的字面字符串。默认追加 `\r`，用 `timeout` 设置超时，范围为 0.1 至 120 秒，默认 10 秒。 |
| `lock_port`、`unlock_port` | 为当前 MCP 会话申请或释放写入独占，操作完成后及时释放。 |

### 采集长输出

从 2.1.0 起，`execute` 支持布尔参数 `capture`。省略或设为 `false` 时只返回末尾最多 65,536 字节，`bytes_lost` 包括读取缺口和裁掉的前缀。需要保存长输出时，可在确认目标设备、命令和提示符后使用以下参数。

```json
{"port":"COM6","text":"dmesg","expect":"msh />","capture":true}
```

采集从写入前的接收位置开始，包含匹配所在数据块的剩余字节。`cursor` 指向该块之后。异步日志和其他客户端的回显可能混入，`additional_writes_observed` 记录期间观察到的额外写入次数。

| 开启采集后的接收量 | 如何读取结果 |
| --- | --- |
| 不超过 65,536 字节 | 直接读取 `text` 或 `base64`。`capture_path` 为 `null`，`saved_bytes` 为 0。 |
| 超过 65,536 字节 | 保存成功后，将 `capture_path` 拼接到 `list_ports` 返回的 `log_directory` 下即可找到原始文件。`preview.head` 和 `preview.tail` 分别显示首尾 1,024 字节，边界字符可能被截断。 |

`outcome` 表示等待结果，取值为 `matched`、`timeout` 或 `disconnected`。超时或断连也会保留已读内容。要判断采集是否完整，请另查 `capture_complete`。它为真时，接收过程无读取缺口，已读内容也已全部返回或保存。

开启采集后，`rx_gap_bytes` 和 `preview_omitted_bytes` 替代 `bytes_lost`，分别表示读取缺口和预览省略量。例如，连续收到 70,462 字节且文件保存成功时，`received_bytes` 和 `saved_bytes` 均为 70,462。预览省略了 68,414 字节，实际读取缺口为 0。保存失败时检查 `capture_error`。

单次采集上限为 128 MiB，每个串口的采集文件合计上限为 512 MiB。超出配额时新文件无法保存。采集文件不计入日志容量，请按需移走或删除旧文件。

## 退出与更新

| 目的 | 操作与影响 |
| --- | --- |
| 关闭窗口，继续采集 | 点击右上角 **×**。根据设置，窗口会关闭或收起到托盘，后台继续运行。 |
| 释放一个串口 | 确认其他人已结束使用，断开 Telnet 客户端，等待执行和写入完成，解除其他会话的独占，再点击 **断开连接**。 |
| 正常停止或重启后台 | 断开所有串口并取消重连，在左下角 **…** 选择 **停止后台** 或 **重启后台服务**。 |
| 立即退出 | 右键托盘图标选择 **退出**。无需确认，窗口和后台会退出，所有串口及 Telnet 连接都会断开，排队写入会取消，正在发送的内容可能只写入一部分。 |

**只安装了 MCPB 时如何停止后台？** 如果还有串口打开，`stop` 会报错。先查看 `list_ports` 返回的 `open`，确认各方都已用完，再用 `close_port` 逐一关闭。退出 MCP 会话后，在 PowerShell 中运行以下命令。

```powershell
& "$env:LOCALAPPDATA\SerialDuo\runtime\SerialDuo-service.exe" stop
```

**从 2.1.x 升级。** 替换程序前，先在每个原目录用旧版程序停止后台，退出旧版 MCP 会话并更新启动路径。2.2 无法自动检测其他目录的 2.1.x 后台，也不会自动迁移旧配置或日志。若要沿用自定义日志目录，请先记下路径，升级后重新选择。

**从 2.2.0 升级。** 等采集结束、所有串口断开后，退出旧版 MCP 会话并停止旧后台。更新所有桌面程序和 MCPB，再启动新版。历史翻页和自定义日志容量需要 2.2.1 或更新的后台。再次打开 2.2.0 桌面程序可能重置日志容量，旧后台也可能按原来的 8 MiB 上限覆盖记录。

**从 2.2 起混用不同版本。** 若内部通信协议兼容，程序会复用正在运行的后台。桌面窗口会提示版本差异，`list_ports` 会返回 `version_warning`。若协议不兼容，连接会报错。请用原版本手动停止后台，再启动新版。程序不会因版本差异强制升级或自动重启后台。

## 日志与配置

通过左下角 **… → 打开日志目录** 查看当前日志。从 2.2 起，同一 Windows 账户下的所有副本共享以下数据，路径均相对于 `%LOCALAPPDATA%\SerialDuo`。

| 路径 | 内容 |
| --- | --- |
| `config/logging.json` | 日志目录（默认为 `logs/`）和每个串口的日志容量（`log_capacity_mib`） |
| `logs/COMx/events.jsonl` | 当前串口的收发事件。`rx` 表示接收，`tx` 记录写入尝试和来源，写入失败时另记 `tx_error` |
| `logs/COMx/previous.jsonl` | 旧版留下的日志，仍可搜索和导出，不计入当前日志容量 |
| `logs/COMx/captures/*.log` | MCP 按次保存的原始接收字节 |
| `runtime/` | 后台锁、连接凭据、后台副本 `SerialDuo-service.exe`、错误日志 `serve-error.log` 和 `gui-error.log` |

每份桌面程序仍在自己的程序目录中保存以下数据。

| 路径 | 内容 |
| --- | --- |
| `config/settings.json` | 默认串口参数和窗口偏好 |
| `config/ports.json` | 各串口的配置、别名、置顶和离线保留设置 |
| `config/commands.json` | 三个快捷指令槽 |
| `runtime/webview/` | WebView2 数据，包括清屏位置 |

在 **全局设置 → 日志存储 → 日志容量** 中填写 1～128 之间的整数，默认 8 MiB。各串口的 `events.jsonl` 独立计算容量。下一条记录写入后若会超限，程序会覆盖最早的记录，保留约占容量 90% 的最新完整记录，再追加新记录。

更改目录或容量后，重启后台生效。旧日志不会自动迁移。若调小容量，超过新上限的文件会在下次写入时缩减。可用 `list_ports` 返回的 `log_capacity_mib` 核对当前生效的容量。

后台管理连接和 Telnet 只监听本机回环地址。请勿转发 Telnet 端口或分享上述两个目录。配置、日志和回显可能包含凭据，Base64 不提供加密。请勿将密码存入快捷指令。分发时只使用构建脚本生成的包。

## 常见问题

**能看到 AI 刚才发了什么命令吗？**

设备开启回显时，通常能在终端看到命令。设备关闭回显时，实时窗口不会单独显示 AI 的输入。要核对写入尝试，请查看[事件日志](#日志与配置)中的 `tx` 记录。`source` 标明会话，`base64` 保存发送的字节，写入失败时另有 `tx_error` 记录。

**为什么退出窗口后还有多个 SerialDuo.exe 进程？**

每个 `SerialDuo.exe mcp` 进程对应一个独立的标准输入输出会话。多个会话共用一个 `SerialDuo-service.exe` 后台。仅初始化或列出工具不会启动后台，实际调用工具时可按需启动。托盘退出会停止当前后台，MCP 宿主仍可保留会话。结束 MCP 会话也不会自动关闭已打开的串口。要确认设备占用情况，请检查 `list_ports` 返回的 `open`。

**为什么历史搜索结果比导出内容少？**

历史搜索先显示最近一页，向上滚动可继续查看。即使目标行早于最近 200 条记录，也可以直接输入关键词查询。每行最多显示 4,096 个字符，每页合计最多 65,536 个字符。历史搜索按原始接收内容逐行匹配，包含设备发出的 ANSI 控制序列，排除窗口添加的时间戳。历史正则不支持环视和反向引用。清屏位置和关键词也会限制显示范围，导出会读取磁盘上仍保留的接收记录。

MCP 返回的 `before` 表示还有更早的匹配项，`incomplete` 表示日志有缺口或单行被截断。任一情况都会使 `truncated` 为 `true`。翻页期间若旧日志被覆盖导致查询位置失效，请重新搜索。

**后台无法启动怎么办？**

确认 `%LOCALAPPDATA%\SerialDuo\runtime` 可写，检查其中的 `serve-error.log`。窗口启动或退出异常时，再检查同一目录中的 `gui-error.log`，并确保桌面程序所在目录可写。分享错误信息前请先移除敏感内容。

## 源码与许可

在 Windows x64 上准备 Rust stable MSVC、MSVC C++ 工具链和 Windows SDK。在仓库根目录运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/portable.ps1 -Cli` 即可生成 `portable/serialduo-cli/serialduo-cli.exe` 和对应 ZIP。已有 npm 时也可以运行 `npm run cli`。

桌面版还需要 Node.js 24。在仓库根目录运行以下命令。

```powershell
npm ci
npm run setup
```

安装包位于 `src-tauri/target/release/bundle/nsis/`。运行 `npm run portable` 可在 `portable/` 生成便携版 ZIP。开发、测试和发布步骤见源码仓库中的 `docs/DEVELOPMENT.md`。

本项目沿用 [dongqifan/serial-hub_mcp 的 cd6781b 版本](https://github.com/dongqifan/serial-hub_mcp/tree/cd6781b1ba9c5b2a27e4f33cf2bb7354b4d08cc0) 的使用方式，采用 [MIT 许可证](LICENSE)。
