# Changelog

## 2.3.2 — 2026-12-24

- Fixed profile matching on multi-port USB adapters such as the CH344. You can pin and unpin each port independently, even when the ports report the same USB serial number and location.
- When two ports share a model-wide profile, unplugging a pinned port leaves the other port's access policy in effect.
- The sidebar and tabs now show the port name once unless you set a custom alias. A default name from another port no longer appears before the active port.
- Aligned the sidebar header and status bar with the terminal in both light and dark themes. Narrower sidebars leave more room for the service status.

## 2.3.1 — 2026-12-23

- Fixed a race that could report a disconnected serial device as suspended and leave buffered bytes out of a capture.
- Fixed intermittent access errors when searching or exporting history while SerialDuo rotates logs on Windows.
- The Windows desktop tests now pass WebView2 debugging options through the test window configuration. The release checks verify that the packaged desktop has no debugging port configured.

## 2.3.0 — 2026-12-23

- The desktop, CLI and MCP clients share one IPC v2 service. Close active ports in the old service before upgrading from 2.2.x or earlier. SerialDuo backs up and migrates existing configuration on first start.
- The desktop streams terminal output, approvals, trigger matches and connection changes. Stopping the service keeps the window open.
- Use device profiles, write policies and timed locks to share a port. Suspend it for flashing and resume the same session afterwards.
- The segmented journal retains RX, TX and lifecycle events. Logs from earlier releases remain readable. The CLI and all 26 MCP tools can run without WebView2.
- Track MCP activity per port, review the purpose and expected result of a write, and open AI annotations and findings in live output or history. Each feature has its own switch under Settings → AI collaboration.
- Telnet now uses a dynamically assigned loopback port by default. Copy the current address from the permission menu or read `telnet` from `status`. Raw TCP is optional.
- Use `execute` and `wait` to automate a serial session, `wrap` to hand the port to another program and `diff-boots` to compare startup logs. Nine MCP resource types expose ports, profiles, command presets, plot statistics, screen snapshots, captures and incidents.

## 2.2.2 — 2026-12-18

- The standalone Windows x64 CLI runs without WebView2. Open ports, read or follow output, send text and search saved history from scripts. The desktop executable supports the same commands.
- `ports` and `status` now exit successfully when the service is stopped. Check `running` in the JSON response. Neither query starts the service.
- All 11 MCP tools now describe their inputs, structured results and side effects. Tool names and required arguments are unchanged. The MCPB ships with this release and will be updated as needed.

## 2.2.1 — 2026-12-18

- The terminal opens on live output. Use **Direct input** to send keystrokes or **Commands** to edit before sending. On a connected port, `Ctrl+F` starts in the live view.
- Choose **Search history** to search all retained output since the last clear. Scroll up to load earlier entries or matches without losing your place. The desktop app loads up to 200 lines per page.
- Set the log capacity per port from 1 to 128 MiB. The default is 8 MiB. This replaces daily rotation. Existing `previous.jsonl` files remain searchable and exportable.
- MCP clients can pass the `before` token from `search_history` to fetch older matches. The new `incomplete` flag reports gaps and clipped lines.
- After capture ends, stop the 2.2.0 service and update all desktop and MCPB copies. Older versions can reset custom capacity settings and trim larger logs to the old limit.

## 2.2.0 — 2026-12-17

- One desktop window and multiple MCP sessions share a service per Windows account across installation folders. Compatible versions can connect with a warning. An incompatible service must be stopped manually with the original version.
- The Windows x64 MCPB includes `SerialDuo.exe`. No separate installation or path selection is required.
- Logs and logging preferences are shared under `%LOCALAPPDATA%\SerialDuo` by default. Desktop preferences, port settings and commands stay with each copy.
- Before upgrading from 2.1.x, stop each old service in its original folder. Settings and logs are not migrated automatically. Reapply any custom log path and rotation settings.

## 2.1.1 — 2026-12-17

- On first launch, the portable app uses Simplified Chinese when it is the Windows display language and English otherwise. It remembers that choice.
- Setup uses the language selected during installation. Reinstalling or upgrading keeps saved language preferences.

## 2.1.0 — 2026-12-16

First public release. (Earlier 1.x–2.0 versions were internal builds, which is why the public history starts at 2.1.0.)

- Share one Windows COM port between the desktop terminal, local Telnet clients (e.g. WindTerm), and AI assistants over MCP
- Per-session read position and searchable saved history, available after disconnect
- Shared write by default, with exclusive write handoff to a chosen session
- Long `execute` output captured to a local file with head/tail preview
- Installer and portable ZIP for Windows x64; English and Simplified Chinese UI
