#![cfg_attr(
    all(windows, any(feature = "desktop", feature = "headless-gui-subsystem")),
    windows_subsystem = "windows"
)]
#![allow(non_snake_case)]
#![recursion_limit = "256"]
mod cli;
mod config;
#[cfg(feature = "desktop")]
mod desktop;
mod hub;
mod journal;
mod mcp;
pub mod service;
use std::{env, fmt::Display, process::ExitCode};

type Result<T> = std::result::Result<T, String>;
const VERSION: &str = env!("CARGO_PKG_VERSION");
fn err(e: impl Display) -> String {
    e.to_string()
}

fn runtime() -> std::io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
}

fn main() -> ExitCode {
    let mut args = env::args().skip(1).collect::<Vec<_>>();
    if let Some(i) = args
        .iter()
        .take_while(|s| *s != "--")
        .position(|s| s == "--home")
    {
        if let Some(path) = args.get(i + 1) {
            env::set_var("SERIALDUO_HOME", path);
            args.drain(i..=i + 1);
        }
    }
    let command = args
        .first()
        .map(String::as_str)
        .unwrap_or(if cfg!(feature = "desktop") {
            "gui"
        } else {
            "--help"
        });
    if args.get(1).is_some_and(|v| v == "--background") && command == "serve" {
        if let Ok(dir) = env::current_dir() {
            if let Some(root) = dir.parent() {
                env::set_var("SERIALDUO_HOME", root);
            }
        }
    }
    #[cfg(feature = "desktop")]
    if command == "gui" {
        return match desktop::run() {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                report(command, &e);
                ExitCode::FAILURE
            }
        };
    }
    #[cfg(all(windows, feature = "desktop"))]
    if !matches!(command, "serve" | "mcp") {
        unsafe {
            windows_sys::Win32::System::Console::AttachConsole(u32::MAX);
        }
        eprintln!("For scripts use serialduo-cli.exe in this directory.");
    }
    let runtime = match runtime() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    let result: hub::Result<i32> = runtime.block_on(async {
        match command {
            "serve" => cli::serve(&args[1..]).await.map(|_| 0),
            "mcp" if args.len() == 1 => mcp::run().await.map(|_| 0),
            #[cfg(all(feature = "headless-gui-subsystem", not(feature = "desktop")))]
            _ => Err("Use mcp or serve".into()),
            #[cfg(any(not(feature = "headless-gui-subsystem"), feature = "desktop"))]
            _ => cli::run(&args).await,
        }
    });
    match result {
        Ok(code) if !(0..=255).contains(&code) => std::process::exit(code),
        Ok(code) => ExitCode::from(code as u8),
        Err(e) => {
            if command == "serve" {
                report(command, &e.to_string());
            }
            cli::error(&args, e)
        }
    }
}
fn report(command: &str, message: &str) {
    if let Ok(root) = config::user_home() {
        let _ = std::fs::create_dir_all(root.join("runtime"));
        let _ = std::fs::write(root.join(format!("runtime/{command}-error.log")), message);
    }
}
