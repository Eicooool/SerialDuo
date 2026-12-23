# Contributing

Thanks for your interest in SerialDuo. See the [development guide](docs/DEVELOPMENT.md) for the build requirements, integration tests and packaging steps.

- For bug reports, include the SerialDuo version, package type, device and serial settings. Strip credentials and private data from any logs you attach.
- Keep pull requests focused. From a clean checkout, build the frontend before testing the embedded desktop.

  ```powershell
  npm ci
  npm test
  npm run build
  cargo test --locked --no-default-features --manifest-path src-tauri/Cargo.toml
  cargo test --locked --features custom-protocol --manifest-path src-tauri/Cargo.toml
  ```

- Keep the [English](README.md) and [Simplified Chinese](README.zh-CN.md) guides in sync. Both ship in the portable ZIPs.
