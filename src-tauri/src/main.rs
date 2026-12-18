#![cfg_attr(all(windows, feature = "desktop"), windows_subsystem = "windows")]
#![allow(non_snake_case)]
mod cli;
mod config;
#[cfg(feature = "desktop")]
mod desktop;
mod hub;
mod journal;
mod mcp;
mod service;
use std::{env, fmt::Display, process::ExitCode};

type Result<T> = std::result::Result<T, String>;
const VERSION: &str = env!("CARGO_PKG_VERSION");
fn err(e: impl Display) -> String {
    e.to_string()
}

fn main() -> ExitCode {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let desktop = cfg!(feature = "desktop");
    let command =
        args.first()
            .map(String::as_str)
            .unwrap_or(if desktop { "gui" } else { "--help" });
    #[cfg(all(windows, feature = "desktop"))]
    if !matches!(command, "gui" | "serve" | "mcp") {
        unsafe {
            windows_sys::Win32::System::Console::AttachConsole(u32::MAX);
        }
    }
    let result = match command {
        #[cfg(feature = "desktop")]
        "gui" => desktop::run(),
        "serve" => service::serve(),
        "mcp" => mcp::run(),
        _ => cli::run(&args, desktop),
    };
    if let Err(message) = result {
        if command == "serve" || (desktop && command == "gui") {
            if let Ok(root) = config::user_home() {
                let _ = std::fs::create_dir_all(root.join("runtime"));
                let _ = std::fs::write(root.join(format!("runtime/{command}-error.log")), &message);
            }
        }
        eprintln!("{message}");
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}
