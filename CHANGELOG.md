# Changelog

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
