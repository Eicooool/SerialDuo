# Contributing

Thanks for your interest in SerialDuo.

- **Bugs and ideas**: open an issue. Include your SerialDuo version, package type (installer/portable/source), and device/port settings. Strip credentials and private data from any logs you attach.
- **Pull requests**: keep changes focused. Run the test suite before submitting:

  ```powershell
  npm test
  cargo test --locked --release --features custom-protocol --manifest-path src-tauri/Cargo.toml
  ```

- **Docs**: user-facing text exists in English (`README.md`) and Simplified Chinese (`README.zh-CN.md`); please update both when you change one.
- Build requirements are listed in the README's "Build from source" section.
