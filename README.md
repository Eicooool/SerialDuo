# SerialDuo

**English** · [简体中文](README.zh-CN.md) · [Windows x64 releases](https://github.com/Eicooool/SerialDuo/releases)

[![CI](https://github.com/Eicooool/SerialDuo/actions/workflows/test.yml/badge.svg)](https://github.com/Eicooool/SerialDuo/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/Eicooool/SerialDuo)](https://github.com/Eicooool/SerialDuo/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg)](#quick-start)
[![Eicooool/SerialDuo MCP server](https://glama.ai/mcp/servers/Eicooool/SerialDuo/badges/score.svg)](https://glama.ai/mcp/servers/Eicooool/SerialDuo)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/eicooool/serialduo)

**Share a Windows serial port with your terminal, scripts and AI assistant.**

Keep the serial port open in SerialDuo while Codex reads the same output over MCP. With write approval enabled, you can review each proposed command, approve a single write and check the reply at the same prompt. The CLI and WindTerm can join the session too.

![On COM6, a ping fails. The operator enables write approval and allows one Ethernet check. Codex annotates the missing link. After the cable is reseated, the gateway replies in 0.8 ms.](docs/serialduo-demo-en.gif)

*Simulated session in SerialDuo 2.3.0.* The purple `TX · Codex` row identifies the command sent by the MCP client. Click its annotation beside `Link detected: no` to see the original device reply.

[Quick start](#quick-start) · [Codex](#set-up-codex) · [CLI](#command-line) · [WindTerm](#connect-windterm) · [Write access](#write-access) · [Terminal](#terminal-guide) · [MCP tools](#mcp-tools) · [Upgrading](#exit-and-update)

## Quick start

Download [SerialDuo 2.3.2 for Windows x64](https://github.com/Eicooool/SerialDuo/releases/tag/v2.3.2) or [build from source](#build-from-source). If you use 2.2.x or earlier, read [Exit and update](#exit-and-update) before upgrading.

| For | 2.3.2 package | Getting started |
| --- | --- | --- |
| Everyday desktop use | `SerialDuo_2.3.2_x64-setup.exe` | Install and launch from the Start menu |
| A desktop and scripts in one folder | `SerialDuo-2.3.2-windows-x64.zip` | Extract and run `SerialDuo.exe`. The CLI and MCP executables are alongside it |
| Scripts and headless machines | `serialduo-cli-2.3.2-windows-x64.zip` | Extract and run `serialduo-cli.exe --help` |
| An MCPB host | `serialduo-mcp-win32.mcpb` | Import the bundle in your client. It includes `server/serialduo-mcp.exe` |

The desktop needs the WebView2 Runtime. The standalone CLI and MCP server run without it. Portable and installed copies share user data by default. See [Logs and settings](#logs-and-settings) to keep data beside the executable.

### Open a port and share it

1. **Identify the board.** Click **+** beside the tabs. Selecting an idle port connects immediately. To check settings first, expand the left sidebar from the top right, browse with the arrow keys and verify the port and hardware ID before pressing Enter. Opening a port or changing DTR/RTS can reset some boards.
2. **Set the baud rate.** Click the number in the top bar to change it without disconnecting. The desktop remembers successful changes by port and hardware ID. New devices default to 115200, 8N1, no flow control and DTR/RTS off.
3. **Choose who can write.** Before connecting an assistant, open **Shared** in the top bar and select **Read-only** or **Approve write**. The **Collab** tab on the right lists connected clients and the current policy.
4. **Send a command.** Edit it in the bottom sender or type directly into the focused terminal. Direct input is on by default. Check the prompt first, since a single Enter can run pending input.

The bottom **Direct / Read-only** switch controls direct keyboard input in this window. To restrict external clients, use the [write policy](#write-access) in the top bar.

**Switch tabs to keep capturing.** Closing a connected tab with **×** disconnects that port for everyone and stops capture. Saved history remains searchable.

### Command line

Open PowerShell in the extracted folder. Replace `COM6` and the baud rate with your device’s values. If the desktop already opened the port, skip `open` and check the active settings and permissions with `status`.

```powershell
$sd = '.\serialduo-cli.exe'
& $sd ports
& $sd open COM6 --baudrate 115200 --permission approve_write
& $sd status COM6
& $sd read COM6 --max-bytes 4096
& $sd search COM6 watchdog --limit 20
```

`ports` and `status` leave a stopped service alone and report `running: false` with exit code 0. Use `profiles list` to find a device profile. You can substitute a unique alias or profile ID for `COM6`. Check the hardware identity after moving an adapter.

Run these examples individually. The first two assume a Linux shell on the board and need desktop approval under the policy above. `send` adds no line ending by default. `execute` appends CR, ignores command echo and waits for a match. `wait` watches new output by default.

```powershell
& $sd send COM6 'cat /proc/uptime' --newline cr
& $sd execute COM6 'dmesg | grep -i reset' --expect 'reset cause' --timeout 10 --capture
& $sd wait COM6 --expect 'ready' --timeout 30
& $sd marker COM6 'watchdog reset' --severity warn --incident
& $sd export COM6 .\boot.log --format log --timestamps --include-tx
```

- `& $sd tail COM6 --from-end` follows new output. Use `--from-start` to begin at the oldest bytes in the live buffer or `--raw` to flush the byte stream directly to stdout. Press `Ctrl+C` to stop following.
- `& $sd lock COM6 --ttl 60 -- send COM6 'uptime' --newline cr` holds a write lock for one command in the same session. Approval rules still apply.
- `reconfig` changes serial parameters, `control` sets DTR/RTS and `break` sends BREAK. Check the board’s wiring and boot mode first. Run `& $sd --help` for all options.

Output defaults to JSON. Exit codes are `0` for success, `1` for I/O or quota errors, `2` for arguments or cursors, `3` for service or protocol errors, `4` for port, history or capture state, `5` for permissions, locks or approvals, `6` for wait timeouts, `7` for partial writes and `130` for cancellation. For `PARTIAL_WRITE` inspect `error.details.bytes_written` and `total_bytes`. Check the board before retrying a timeout or partial write. A retry can execute a command twice.

### Set up Codex

Add this entry to your Codex `config.toml`, set the absolute path and restart the MCP session. The desktop package includes `serialduo-mcp.exe`, which runs without a console window. If you have only the CLI, substitute `serialduo-cli.exe` and keep the `mcp` argument.

```toml
[mcp_servers.serialduo]
command = 'C:\Tools\SerialDuo\serialduo-mcp.exe'
args = ["mcp"]
```

Try a read-only task first to confirm that the assistant can find the expected logs.

> Use only `list_ports` and `search_history`. Find recent watchdog events for COM6, group them by `boot_id` and report the last warning before each timeout. Leave the port state unchanged and send no input.

To try the Ethernet check shown above, first confirm that COM6 is at a Linux shell prompt, the board has `ethtool` and the interface is `eth0`. Select **Approve write** and keep the desktop open.

> Check the last failed ping on COM6. Request approval to run only `ethtool eth0 | grep "Link detected"`. Explain what the command checks. Annotate the reply with `annotate_log` and leave the network settings unchanged.

Other stdio clients can launch the same executable. Here is an example for clients that use `mcpServers`. Change the outer key to `servers` if your client uses that format.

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

### Connect WindTerm

Connect the device in SerialDuo and copy the Telnet address from the permission menu at the top right. Create a **Telnet** session in WindTerm using `127.0.0.1` and the assigned port. The default port can change every time you reopen the device. Scripts can read `telnet` from `status COM6`.

For a plain byte stream, add `--raw-tcp` when opening the port and connect to the returned `raw_tcp` address. Use `--telnet-mode read_only` to restrict Telnet writes or `disabled` to turn it off. Both listeners bind to loopback and reject initial HTTP requests by default, recording a `security_reject` event. Keep the endpoints off untrusted networks.

## Write access

The permission menu shows connected clients, the current write lock and local endpoints. The default policy for a new configuration is `shared`.

| Policy | Who can write |
| --- | --- |
| `read_only` | The desktop operator can write. External clients can observe |
| `approve_write` | Review the client, port and request in the banner. Allow once with `Alt+Y`, deny with `Alt+N` or grant that session 10 minutes |
| `shared` | Clients take turns writing through a queue. Everyone sees the same replies |
| `exclusive` | Only the lock holder can write. Everyone else can read |

External input that matches a high-risk command rule requires approval even during a temporary grant or a shared session. If approval is required and no desktop is available, or no one responds within the default 30 seconds, the request fails. Rules only catch configured patterns. Read the command before approving it.

An external write lock defaults to a 300-second lease. Use the stop button at the top of a terminal pane to cancel the task shown there. When it is the only task and belongs to an external client, the button also requests a write lock takeover. `Ctrl+Shift+E` requests a takeover and cancels all running tasks on the active port. A successful takeover switches to exclusive access. To resume collaboration, release the lock and restore the desired policy. Bytes already sent to the device cannot be recalled.

## Terminal guide

| Action | Default shortcut | Behavior |
| --- | --- | --- |
| Command palette | `Ctrl+Shift+K` | Search for a port, an action or a saved command. `Ctrl+K` also works outside direct input. With the default shortcuts, `Ctrl+K` in the live terminal sends `0x0B` to the device. |
| Sender | `Ctrl+Shift+B` | Toggle the sender or reopen it with **Send** in the status bar. Enter sends one line, Ctrl+Enter sends multiline text. HEX, repeat and the command library share a 65,536-byte limit per send including the line ending |
| Direct input | `Ctrl+Shift+I` | `Ctrl+C` copies a selection or sends `0x03`. `Ctrl+V` normalizes line endings to CR and asks before pastes over 4 KiB. Esc goes to the device |
| Find / History | `Ctrl+Shift+F` / `Ctrl+Shift+H` | Search the current view or filter saved events by boot, event type, keyword or regex |
| Split | `Ctrl+\` | Compare two ports side by side or vertically. Broadcast applies to the sender and command library. Direct input goes only to the active port |
| Incident | `Ctrl+Shift+M` | Save port settings, recent events, a boot summary and references to related captures |

The block cursor follows device output and previews your typing until the board echoes it. If the terminal loses focus, the first Enter refocuses it and returns to the bottom. Holding that key sends nothing. Once focused, Enter sends a carriage return and Tab sends `0x09`. Search fields, the sender and dialogs keep their own Enter actions.

- **More → Show inline TX** shows MCP commands in purple and CLI, Telnet and Raw TCP writes in plain text. Standalone carriage returns and line feeds remain in HEX and history without taking up a live row.
- **More → Local echo (show GUI TX)** adds desktop writes to the live view when inline TX is visible. Local echo is off by default. Board echoes still appear as RX, so enabling both can display a command twice.
- **History** remains available after a disconnect. Verify the board before reconnecting.

### Hand the port to a flasher

`& $sd suspend COM6 --reason flashing` releases the physical handle and retains the clients, live buffer and history. Use `& $sd resume COM6` when the other tool finishes. SerialDuo cannot record output while the port is suspended.

To automate the handoff, use `& $sd wrap COM6 -- flasher.exe --port COM6`. Replace the example after `--` with the actual program and its arguments. When the child exits, SerialDuo tries to reopen the port and check its hardware ID. After a successful resume, `wrap` returns the child’s exit code. A suspension timeout raises a warning. If you see `HWID_MISMATCH`, verify that the original device is attached.

## MCP tools

The stdio server offers 26 tools, request cancellation and progress notifications. Initialization and tool discovery leave the serial port closed. Text reads default to `strip_ansi: true` and `include_base64: false`.

| Task | Tools |
| --- | --- |
| Discover and manage devices | `list_ports`, `port_status`, `open_port`, `close_port` |
| Read, search and compare | `read_output`, `search_history`, `get_screen_snapshot`, `diff_boots` |
| Send and wait | `send`, `send_bytes`, `execute`, `wait_for`, `run_sequence` |
| Coordinate access | `lock_port`, `unlock_port`, `suspend_port`, `resume_port` |
| Control hardware | `control_lines`, `send_break`, `reconfigure_port` |
| Review captures and record incidents | `read_capture`, `search_capture`, `add_marker` |
| Collaborate in the terminal | `report_activity`, `annotate_log`, `report_finding` |

In **Settings → AI collaboration**, toggle live activity, command intent and expected results, inline log annotations, or findings and notifications independently. All four default to on. Saving applies the changes to all ports. Turning a feature off stops new reports and hides its content in the terminal. Turn it back on to see saved records. Serial traffic, approvals and danger warnings are unaffected.

**Follow an investigation.** Click the activity indicator at the top of a terminal pane to see MCP command requests, waits and longer reads for that port. Clients can describe their work with `report_activity`. The message expires after 60 seconds by default. Pass `done: true` to clear it early. Try this prompt on an already open port.

> Check the current boot on COM6 for I²C timeouts. Use report_activity to describe your task and search_history to find the relevant RX lines. If you find evidence, cite it with annotate_log and use report_finding to separate observations from possible causes. Clear your activity when done. Send no serial input.

These three tools send no bytes to the device. For an annotation, use the `boot_id`, `seq` and a unique `quote` from the same UTF-8 RX line. Click an annotation to inspect the quote and locate the source. Annotations and findings are saved as local history markers. Error findings also trigger a notification. Keep credentials out of notes.

Clients can include `purpose` and `expected_result` with `send`, `send_bytes` and `execute`. The approval banner and TX details show these client-supplied descriptions. Check the command, approval scope and actual device response independently.

**Live output and history.** `read_output` uses a 1 MiB live buffer. Pass `cursor` unchanged on the next read and check `bytes_lost`. `search_history` also works on closed ports. To page back, pass the returned `before` token (`v2:…`) with the same filters. The CLI equivalents are `read --cursor` and `search --before`. The two cursors are distinct. Restart the search without a token after `HISTORY_CHANGED`.

**Long output.** With `capture: true`, `execute` and `wait_for` save a file only once output exceeds 64 KiB. Check `preview`, `capture_complete`, `capture_error` and `rx_gap_bytes`, then page or search by `capture_id`. `capture_path` is relative to the log root and `capture_abs_path` is absolute. The CLI offers `--capture` and `captures list/read/search/prune`.

**Incidents.** Profile triggers can mark an event or save an incident automatically. To create one manually, call `add_marker` with `create_incident: true` and read the returned `incident_resource_uri`. Clients can access nine resource types.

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

## Exit and update

The service can continue recording after a window or MCP session closes. A service started by the CLI or MCP exits after 600 idle seconds by default when no desktop is connected and no ports are managed. A service launched by the desktop or with plain `serve` stays up by default.

- **Updating 2.3.x** — Check `status` and coordinate with other users. Close each port with `close COM6`, run `stop`, then exit the desktop and MCP clients before replacing the files. `stop --force` interrupts all sessions.
- **Upgrading from 2.2.x or earlier** — Close ports in the old version and exit the old clients. SerialDuo 2.3.x uses IPC v2 and cannot reuse the older service protocol. To migrate portable settings, place the new executable beside the old `config\` folder before first launch. SerialDuo does not scan other extraction folders. You can run these commands before opening the window.

```powershell
.\serialduo-cli.exe stop --legacy
.\serialduo-cli.exe migrate --dry-run
.\serialduo-cli.exe migrate
```

`stop --legacy` only stops a legacy service with no active ports. Migration also runs automatically on first start. It reads the data and executable directories, backs up the original JSON under `config\backup-v2\` and preserves explicit settings. Running migration again preserves settings that already use schema version 3.

## Logs and settings

Clients under the same Windows account default to `%LOCALAPPDATA%\SerialDuo`. An empty `.portable` file beside the executable selects the adjacent `data\` folder. An absolute path set with `SERIALDUO_HOME` or `--home` takes precedence. Point all clients at the same directory to share a session.

| Default path | Contents |
| --- | --- |
| `config/settings.json`, `config/profiles.json` | Window and serial defaults, permissions, device matching, aliases and triggers |
| `config/commands.json`, `config/logging.json` | Command library, log location, segment size and capture quota |
| `logs/COM6/segments/` | RX, bytes actually written, their sources and port events. Defaults to 32 MiB per port in 4 MiB segments. Legacy `previous.jsonl` and `events.jsonl` remain searchable read-only |
| `logs/COM6/captures/`, `logs/COM6/incidents/` | Long output and incident reports. Captures have a 128 MiB file limit and a 512 MiB default quota with least-recently-used eviction |
| `runtime/` | Service credentials, versioned service executables and WebView2 data |

Review commands, device replies, identifiers and credentials before sharing logs. Distribute the release packages and keep personal `data\` and `runtime\` folders private.

## Build from source

On Windows x64, install stable Rust for MSVC, the MSVC C++ build tools and the Windows SDK. For desktop builds, add Node.js 24 and WebView2. To build just the CLI, run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/portable.ps1 -Cli`.

```powershell
npm ci
npm run portable
npm run cli
npm run setup
```

The [development guide](https://github.com/Eicooool/SerialDuo/blob/main/docs/DEVELOPMENT.md) covers the simulated UI, tests for all three builds and MCPB packaging.

## License

SerialDuo follows the usage model of [dongqifan/serial-hub_mcp @ cd6781b](https://github.com/dongqifan/serial-hub_mcp/tree/cd6781b1ba9c5b2a27e4f33cf2bb7354b4d08cc0) and is released under the [MIT License](LICENSE).
