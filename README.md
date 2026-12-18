# SerialDuo

**English** · [简体中文](README.zh-CN.md) · [Download for Windows x64](https://github.com/Eicooool/SerialDuo/releases/latest)

[![CI](https://github.com/Eicooool/SerialDuo/actions/workflows/test.yml/badge.svg)](https://github.com/Eicooool/SerialDuo/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/Eicooool/SerialDuo)](https://github.com/Eicooool/SerialDuo/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg)](#quick-start)
[![Eicooool/SerialDuo MCP server](https://glama.ai/mcp/servers/Eicooool/SerialDuo/badges/score.svg)](https://glama.ai/mcp/servers/Eicooool/SerialDuo)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/eicooool/serialduo)

**Share one serial port with your AI assistant.**

Your board just rebooted. You type `uptime` while your assistant searches the logs for the last `watchdog` event. You both see the board’s reply without disconnecting the terminal or pasting thousands of log lines into chat.

![Simulated COM6 session. A developer sends uptime while an AI assistant finds a watchdog reset in the logs over MCP. Both see the same reply of 8 seconds.](docs/serialduo-demo-en.gif)

SerialDuo is a **serial terminal for Windows x64** available as an installer or a portable ZIP. Its local service opens the COM port once. The desktop app, Telnet clients such as WindTerm, and AI assistants such as Codex all share that connection. AI assistants connect through the Model Context Protocol (MCP).

- **Read at your own pace.** Pause or clear your display while your assistant keeps reading. You can both search saved logs after unplugging the board.
- **Hand off write access without reconnecting.** All sessions can write by default. Give one session exclusive write access and everyone else can still see the replies.
- **Preview long responses.** With [capture enabled](#capture-long-output), `execute` saves responses over 64 KiB to a local file. On success, your assistant gets the file path and a preview of the beginning and end.

[Quick start](#quick-start) · [Command line](#command-line) · [Codex](#set-up-codex) · [WindTerm](#connect-windterm) · [Terminal guide](#terminal-guide) · [MCP tools](#mcp-tools) · [FAQ](#faq) · [Build from source](#build-from-source)

## Quick start

Run `SerialDuo_<version>_x64-setup.exe` and choose **English** or **中文(简体)**. Setup installs for the current user in `%LOCALAPPDATA%\SerialDuo` by default. A new profile uses the language you chose. Reinstalling in the same folder keeps your saved preferences.

> The installer is not code-signed yet, so Windows SmartScreen may warn on first run. Choose **More info → Run anyway**.

For the portable desktop version, extract the ZIP to a writable local folder and make sure the WebView2 Runtime is installed. On first launch, SerialDuo uses Simplified Chinese if that is your Windows display language. Otherwise it uses English. It saves this choice in the portable folder.

For command-line or MCP use, download `serialduo-cli-<version>-windows-x64.zip` from [Releases](https://github.com/Eicooool/SerialDuo/releases) or [build the standalone CLI](#build-from-source). Extract the ZIP and run `serialduo-cli.exe --help`. It runs without the desktop app or WebView2.

### Connect your board

1. Launch SerialDuo from the Start menu or double-click `SerialDuo.exe` in the portable folder.
2. Press `Ctrl+K` to search by COM port, hardware description, or alias. Select your device. If another terminal already has that COM port open, disconnect it first. You can [reconnect through Telnet](#connect-windterm) once SerialDuo opens the port.
3. **Opening a port or toggling DTR or RTS can reset the board.** Check the device, baud rate, and [other port settings](#port-settings-and-reconnection). Click **Connect** (连接串口). The terminal shows live output by default.

**Change the app language** by pressing `Ctrl+,`, choosing **English** or **简体中文** under **Language** (界面语言), and clicking **Save** (保存).

### Command line

Open PowerShell in the extracted folder. With no arguments, `serialduo-cli.exe` prints help and `SerialDuo.exe` opens the desktop window. Both support the same commands and share the service, ports and logs for your Windows account.

```powershell
.\serialduo-cli.exe ports
$state = .\serialduo-cli.exe status | ConvertFrom-Json
$state.running
.\serialduo-cli.exe status COM6
```

**Updating scripts** — `ports` and `status` never start the service. A stopped service used to cause a nonzero exit. Both queries now succeed with exit code `0`, `running: false` and `open: []`. Check `running` in the JSON response. The `ports` command also lists detected devices in `available`. For `status COM6`, `open` is a boolean and `connected` indicates whether the device is still connected. Connection failures, incompatible protocols and invalid arguments produce an error on stderr and a nonzero exit code.

| Command | Behavior |
| --- | --- |
| `start`, `stop` | Reuse a running service or stop an idle one. Repeating either command succeeds. Stop fails while ports are open. |
| `open COM6 --baudrate 115200` | Start the service if needed. Check device and settings first. Opening a port or toggling DTR or RTS can reset the board. |
| `read COM6`, `tail COM6` | Read an open port. Use `--cursor` with `read` to resume. The `tail` command streams one JSON line per nonempty chunk starting at the oldest buffered data. Press Ctrl+C to exit. |
| `send COM6 "uptime"` | Write the exact UTF-8 text once to an open port, without a newline. A successful write does not prove execution. |
| `search COM6 "error" --limit 20` | Start the service if needed and search saved logs even after the port closes. Repeat with the same keyword and pass the returned `before` to `--before` until it is `null`. CLI and MCP tokens use different formats. Keep each token with the interface that issued it. |
| `close COM6` | Close the shared port after all users have finished. |
| `mcp` | Start an MCP session over stdio. Initialization and tool listing leave the service stopped until a tool needs it. |

### Set up Codex

Starting with 2.2, one desktop window and multiple MCP sessions share a service per Windows account, even across folders and [compatible versions](#exit-and-update).

Add this entry to your Codex `config.toml`. Set `command` to the absolute path of `SerialDuo.exe` or `serialduo-cli.exe`, then restart the MCP session.

```toml
[mcp_servers.serialduo]
command = 'C:\Tools\SerialDuo\SerialDuo.exe'
args = ["mcp"]
```

### Other MCP clients

**MCPB on Windows x64.** Download `serialduo-mcp-win32.mcpb` from the [most recent release that includes it](https://github.com/Eicooool/SerialDuo/releases) and install it in a compatible client. The bundle includes `SerialDuo.exe` and may have an earlier version than the desktop app. The service can keep running after an MCP session ends. See [how to stop it](#exit-and-update).

For manual setup, configure your client to run `SerialDuo.exe mcp` over stdio. In Claude Code, run the following command.

```powershell
claude mcp add serialduo -- C:\Tools\SerialDuo\SerialDuo.exe mcp
```

For Cursor, edit `~/.cursor/mcp.json`. For Claude Desktop, edit `claude_desktop_config.json`.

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

VS Code (`.vscode/mcp.json`) uses the same shape with a `servers` key instead of `mcpServers`.

### Try a read-only log search

To reserve write access for yourself, click **Shared write** (共享写入) in the upper right. Next to **This window** (本窗口), select **Exclusive** (独占写入). The service will reject writes to this port from every other session.

Try this prompt in Codex, replacing COM6 with your port.

> Use SerialDuo to check whether COM6 is connected. If it isn’t, stop. If it is, report the baud rate and local Telnet address, then show the five most recent lines containing watchdog, with their UTC timestamps and original text. Keep this read-only. Don’t open or close any ports, change settings, or send any characters.

Even if the search finds no matches, the baud rate and Telnet address should match the desktop window. New output keeps appearing while Codex searches. When you want the assistant to send a command, [hand off write access](#hand-off-write-access).

## Share a serial port

```text
Desktop  ───────────┐
WindTerm ── Telnet ─┼── SerialDuo service ── COM6 ── Board
Codex    ── MCP ────┘
```

### Connect WindTerm

Right-click the connected port and choose **Copy Telnet address** (复制 Telnet 地址). Create a Telnet session in WindTerm using that address. SerialDuo tries port 2300 plus the COM number, so COM6 usually maps to `127.0.0.1:2306`. If the port is busy, SerialDuo picks another one. Use the address shown in the window. Wait for the welcome message and Telnet negotiation to finish before typing Chinese characters.

### Hand off write access

Click **Shared write** (共享写入) or **Exclusive write** (独占写入) in the upper right to open **Connections** (连接管理). If someone holds the write lock, click **Unlock** (解除独占) first. Then grant exclusive access to the desktop window, a specific Telnet client, or an MCP session. You can also disconnect individual Telnet clients here.

Other sessions can keep reading while the lock is held. The service rejects their writes immediately and never replays them. The lock is released when the holder disconnects or the serial connection drops.

**Check for a partially typed command before handing over control.** Shared input can interleave, and pressing Enter may run a command someone else started. A successful write, an echoed command, or a matching prompt alone cannot tell you whether the command took effect. After a timeout or disconnect, check the device state before retrying.

## Terminal guide

### Port settings and reconnection

On startup, SerialDuo lists ports without opening them. Launching it again brings the existing window forward. Press `F5` to refresh or `F2` to rename a port. Searching filters the list. Click a result or press `Enter` to switch ports. Pinned ports stay visible offline. Unpinning restores the previous offline visibility setting.

| Client | Initial baud rate | Other defaults |
| --- | --- | --- |
| Desktop app | 1500000 for COM6, COM9, COM10, and COM11. 115200 for other ports. | 8N1, no flow control, DTR and RTS low |
| MCP `open_port` | 115200. Specify the baud rate explicitly. | 8N1, no flow control, DTR and RTS low |

Saved port settings take precedence in the desktop app. Press `Ctrl+,` to open **Settings** (全局设置).

Choose **Language** (Simplified Chinese or English) and **Theme** (Light, Dark, or System), then click **Save**. System follows Windows as it switches between light and dark. The default theme is Light. Changing these options keeps active connections and terminal encoding intact.

Automatic reconnection only applies to ports this window opened and then lost unexpectedly. SerialDuo cancels a reconnect attempt if a known hardware ID changes. Different devices can report the same ID, so turn off automatic reconnection before swapping boards.

### Read and send data

| Task | How to do it |
| --- | --- |
| Follow live output | Click a log line or scroll up to hold your place. Click **Scroll to end** (滚动到末尾) to follow new output again. With direct input off, right-click the output area to toggle timestamps or hex display. |
| Pause the display | Pausing blocks direct input. Click **Resume** (继续) to continue. The service keeps collecting data. Each port has a 1 MiB live buffer that overwrites the oldest bytes when full. |
| Search live output | On a connected port, press `Ctrl+F` and type a keyword. By default, the search covers only the live output retained in this window. Press `Enter` for the next match or `Shift+Enter` for the previous one. Press `Esc` to close the search bar or `Ctrl+L` to clear the current view. |
| Search history | Select **Search history** (搜索历史) in the search bar or the port’s right-click menu. Without an active session, `Ctrl+F` opens history directly. Type a keyword and press `Enter` to search retained output on disk, or leave it blank to browse all entries. Scroll to the top to load older entries or matches, up to 200 per page. Press `Esc` to exit, or click **Back to live** (返回实时) while connected. |
| Export received data | Right-click a port and choose **Export log** (导出日志). SerialDuo decodes the received bytes using the window’s encoding and saves UTF-8 text as `.log` or `.txt`. |
| Edit before sending | Click **Commands** (指令发送) on the terminal toolbar to open the editor. Press `Enter` to send one line, `Shift+Enter` to insert a line break, or `Ctrl+Enter` to send multiple lines. The window keeps a separate draft for each port. Use ↑ and ↓ to recall up to 50 commands successfully written to that port. |
| Type directly | **Direct input** (键盘直输) on the toolbar is off by default. Turn it on to send keystrokes and pasted text from the output area straight to the port when you have write access. Switching ports, starting a new session, or searching history turns it off. |

Text commands end in CRLF by default. You can choose LF or no line ending. In HEX mode, enter pairs of hexadecimal digits, one pair per byte. HEX mode defaults to no line ending. Clicking a saved command fills the editor so you can review it before sending. The desktop window supports UTF-8, GB18030, and Latin-1 independently of Telnet and MCP.

**Clearing the screen affects only this window.** Each port keeps separate clear points for live output and history searches. Clearing a view leaves disk logs, other clients’ read positions, exports, and MCP history results intact.

## MCP tools

Call `list_ports` first. Check `available` for detected devices and `open` for ports the service already manages. If the target is open, use `port_status` to check its settings and write access. Only call `open_port` when you need to open a new connection. For example, after confirming that the board on COM6 uses 1500000 baud, pass these arguments to `open_port`.

```json
{"port":"COM6","baudrate":1500000}
```

| Tool | Behavior |
| --- | --- |
| `list_ports`, `port_status` | Inspect detected devices, open ports, connected clients, and write locks. `list_ports` never opens a port. |
| `open_port`, `close_port` | Reuse an open port with matching settings. The service rejects conflicting settings. Closing a port affects everyone using it. |
| `read_output` | Omit `cursor` to start at the oldest byte in the live buffer. For new output only, start with `cursor_end` from `port_status`. Pass the returned `cursor` to the next read and check `has_more` and `bytes_lost`. Get a fresh cursor after reopening the port. |
| `search_history` | Search saved device output, even after disconnecting. Matching is literal and case-insensitive, with UTC timestamps. Each page defaults to 100 matches, up to 500. Pass the returned `before` token with the same port and keyword for older matches. A null `before` marks the oldest page. |
| `send`, `send_bytes` | `send` writes text in the specified encoding without adding a newline. For raw bytes, pass Base64-encoded data in `base64_data` to `send_bytes`. |
| `execute` | Write text plus a line ending and wait for the literal string in `expect`. The default line ending is `\r`. Set `timeout` to a value from 0.1 to 120 seconds. It defaults to 10 seconds. |
| `lock_port`, `unlock_port` | Acquire or release exclusive write access for the current MCP session. Release the lock as soon as you finish. |

### Capture long output

Starting in 2.1.0, `execute` accepts a boolean `capture` option. If you omit it or set it to `false`, the response includes up to the last 65,536 bytes. `bytes_lost` counts both gaps in the input and bytes trimmed from the beginning.

To save a longer response, set `capture` to `true`. Before using this example, confirm that the device, command, and shell prompt match your setup.

```json
{"port":"COM6","text":"dmesg","expect":"msh />","capture":true}
```

Capture starts at the receive position just before the write. It includes the rest of the chunk containing the match. The returned `cursor` points past that chunk. Asynchronous logs and echoes from other clients can appear in the capture. `additional_writes_observed` counts other writes during the operation.

| Bytes received with capture enabled | Where to find the data |
| --- | --- |
| Up to 65,536 | Read `text` or `base64` directly. `capture_path` is `null` and `saved_bytes` is 0. |
| Over 65,536 | After a successful save, resolve `capture_path` relative to `log_directory` from `list_ports` to find the raw file. `preview.head` and `preview.tail` show the first and last 1,024 bytes. A preview boundary can split a multibyte character. |

Check `outcome` to see how the wait ended. Its value is `matched`, `timeout`, or `disconnected`. A timeout or disconnect still returns or saves the data read so far. Check `capture_complete` separately. A value of `true` means there were no gaps and all bytes read were returned or saved.

With capture enabled, two fields replace `bytes_lost`. `rx_gap_bytes` counts missing input bytes and `preview_omitted_bytes` counts bytes left out of the preview. For example, if the service receives and saves 70,462 consecutive bytes, `received_bytes` and `saved_bytes` both equal 70,462. The preview omits 68,414 bytes and the input gap is zero. If saving fails, check `capture_error`.

Each capture is limited to 128 MiB. Capture files can take up to 512 MiB per port. The service cannot save a new file that would exceed either limit. Captures are separate from the log capacity limit, so move or delete old captures as needed.

## Exit and update

| Goal | What to do |
| --- | --- |
| Close the window and keep collecting data | Click **×** in the upper right. Depending on your settings, the window closes or minimizes to the system tray. The service keeps running. |
| Release one port | Check that everyone is finished, disconnect Telnet clients, wait for active commands and writes to finish, and release any lock held by another session. Click **Disconnect** (断开连接). |
| Stop or restart the service | Disconnect all ports and cancel pending reconnects. Open **…** in the lower left and choose **Stop service** (停止后台) or **Restart service** (重启后台服务). |
| Quit immediately | Right-click the tray icon and choose **Quit** (退出). This closes the window and service without confirmation, disconnects every port and Telnet client, and cancels queued writes. An active write may stop partway through. |

**Using only MCPB?** The `stop` command fails if any ports are open. Check `open` in the `list_ports` response and close each port with `close_port` once everyone has finished. End your MCP sessions, then stop the service from PowerShell.

```powershell
& "$env:LOCALAPPDATA\SerialDuo\runtime\SerialDuo-service.exe" stop
```

**Upgrading from 2.1.x.** Stop each old service from its original folder before replacing the executable. Exit old MCP sessions and update their launch paths. Version 2.2 cannot detect a 2.1.x service running from a different folder. It does not migrate settings or logs. Note any custom log folder before opening the new version and select it again after upgrading.

**Upgrading from 2.2.0.** Once capture has finished and all ports are closed, end old MCP sessions and stop the old service. Update all desktop copies and MCP bundles before restarting. History paging and custom log capacity require service version 2.2.1 or later. Opening the 2.2.0 desktop app can reset the capacity setting, and the old service can trim larger logs to the previous 8 MiB limit.

**Mixing versions from 2.2 onward.** When versions differ but the internal service protocol is compatible, SerialDuo reuses the running service. The desktop app shows a warning and `list_ports` returns `version_warning`. An incompatible protocol blocks the connection. Use the original version to stop the service manually, then start the new version. A version mismatch never triggers an automatic upgrade or restart.

## Logs and settings

Open **…** in the lower left and choose **Open log folder** (打开日志目录). Starting with 2.2, all copies under the same Windows account share the following paths under `%LOCALAPPDATA%\SerialDuo`.

| Path | Contents |
| --- | --- |
| `config/logging.json` | Log folder (defaults to `logs/`) and per-port log capacity (`log_capacity_mib`) |
| `logs/COMx/events.jsonl` | Port events. `rx` records incoming data. `tx` records a write attempt and its source. A failed write adds a `tx_error` event. |
| `logs/COMx/previous.jsonl` | Legacy log, still available for search and export and excluded from the current log limit |
| `logs/COMx/captures/*.log` | Raw bytes saved by individual MCP captures |
| `runtime/` | Service lock, connection credentials, `SerialDuo-service.exe`, `serve-error.log` and `gui-error.log` |

Each desktop copy keeps these files next to its own executable.

| Path | Contents |
| --- | --- |
| `config/settings.json` | Default port settings and window preferences |
| `config/ports.json` | Per-port settings, aliases, pinned ports, and offline visibility |
| `config/commands.json` | Three saved command slots |
| `runtime/webview/` | WebView2 data, including where each view was cleared |

In **Settings → Log storage → Log capacity**, enter a whole number from 1 to 128 MiB. The default is 8 MiB. The limit applies separately to each port’s `events.jsonl`. If the next event would exceed the limit, SerialDuo drops the oldest records, keeps the latest complete records up to about 90% of the limit, then appends the new event.

Restart the service to apply folder or capacity changes. Existing logs stay in their original location. If you lower the limit, the next write trims any oversized file for that port. Check `log_capacity_mib` in the `list_ports` response for the active limit.

The management interface and Telnet endpoints listen only on the loopback address. **Keep Telnet ports local and both folders private.** Settings, logs, and echoed input can contain credentials. Base64 provides no encryption. Keep passwords out of saved commands. Distribute only packages created by the build scripts.

## FAQ

**Can I see what the assistant sent?**

If the device echoes input, you’ll usually see the command in the terminal. When echo is off, the live view has no separate display of assistant input. To review a write attempt, find its `tx` record in the [event log](#logs-and-settings). `source` identifies the session and `base64` holds the bytes it tried to send. A failed write also generates a `tx_error` record.

**Why are several SerialDuo.exe processes still running after I close the window?**

Each `SerialDuo.exe mcp` process handles a separate stdio session. They share one `SerialDuo-service.exe` process. Initializing MCP and listing tools do not start the service. Calling a tool starts it on demand. Quitting from the tray stops the service, but the MCP host can keep its sessions alive. Ending an MCP session leaves open ports connected. Check `open` in the `list_ports` response to see which ports the service holds.

**Why does an export contain more lines than my history search results?**

History starts with the newest page. Scroll up to load more, or search directly for a keyword even if it occurs before the most recent 200 entries. Each page returns up to 4,096 characters per line and 65,536 characters in total. History searches match each received line, including ANSI control sequences sent by the device and excluding timestamps added by the app. History regular expressions do not support lookaround or backreferences. The keyword and the point where you cleared the view also affect which lines appear. An export reads all received records still on disk.

For MCP, a non-null `before` means older matches are available. The `incomplete` flag indicates a gap or a clipped line. Either condition sets `truncated` to `true`. If older logs are overwritten and the page token expires, start a fresh search.

**What if the service won’t start?**

Check that `%LOCALAPPDATA%\SerialDuo\runtime` is writable and look for `serve-error.log` there. For window issues, also check `gui-error.log` in that folder and make sure the desktop app can write to its own folder. Remove sensitive information before sharing error reports.

## Build from source

On Windows x64, install stable Rust for MSVC, the MSVC C++ build tools and the Windows SDK. From the repository root, run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/portable.ps1 -Cli` to build `portable/serialduo-cli/serialduo-cli.exe` and its ZIP. If npm is installed, `npm run cli` runs the same script.

For desktop builds, also install Node.js 24 and run these commands from the repository root.

```powershell
npm ci
npm run setup
```

The installer appears in `src-tauri/target/release/bundle/nsis/`. To build the ZIP in `portable/`, run `npm run portable`. See `docs/DEVELOPMENT.md` in the source repository for development, testing, and release instructions in Chinese.

## License

SerialDuo follows the usage model of [dongqifan/serial-hub_mcp at cd6781b](https://github.com/dongqifan/serial-hub_mcp/tree/cd6781b1ba9c5b2a27e4f33cf2bb7354b4d08cc0) and is released under the [MIT License](LICENSE).
