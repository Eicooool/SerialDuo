#![cfg_attr(windows, windows_subsystem = "windows")]
#![allow(non_snake_case)]
mod config;
mod desktop;
mod hub;
mod journal;
mod mcp;
mod service;
use serde_json::{json, Value};
use std::{env, fmt::Display, process::ExitCode};

type Result<T> = std::result::Result<T, String>;
const VERSION: &str = env!("CARGO_PKG_VERSION");
fn err(e: impl Display) -> String {
    e.to_string()
}

fn main() -> ExitCode {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let command = args.first().map(String::as_str).unwrap_or("gui");
    #[cfg(windows)]
    if !matches!(command, "gui" | "serve" | "mcp") {
        unsafe {
            windows_sys::Win32::System::Console::AttachConsole(u32::MAX);
        }
    }
    let result = match command {
        "gui" => desktop::run(),
        "serve" => service::serve(),
        "mcp" => mcp::run(),
        _ => cli(&args),
    };
    if let Err(message) = result {
        if matches!(command, "serve" | "gui") {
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

fn cli(args: &[String]) -> Result<()> {
    let port = || args.get(1).ok_or("需要指定串口，如 COM3");
    let (op, params) = match args[0].as_str() {
        "ports" | "status" if args.len() == 1 || args[1] == "--json" => ("list_ports", json!({})),
        "status" if args.len() == 2 => ("port_status", json!({"port":port()?})),
        "open" => {
            let name = port()?;
            let mut config = json!({});
            let mut options = args[2..].iter();
            while let Some(flag) = options.next() {
                let key = flag.strip_prefix("--").ok_or("无效选项")?.replace('-', "_");
                config[&key] = match key.as_str() {
                    "rts" | "dtr" => Value::Bool(true),
                    "parity" | "flow_control" => json!(options.next().ok_or("缺少选项值")?),
                    "baudrate" | "bytesize" | "stopbits" => {
                        serde_json::from_str(options.next().ok_or("缺少选项值")?).map_err(err)?
                    }
                    _ => return Err(format!("无效选项 {flag}")),
                };
            }
            ("open_port", json!({"port":name,"config":config}))
        }
        "close" if args.len() == 2 => ("close_port", json!({"port":port()?})),
        "stop" if args.len() == 1 => ("stop", json!({})),
        "--version" | "-V" => {
            println!("SerialDuo {VERSION}");
            return Ok(());
        }
        "--help" | "-h" => {
            println!("SerialDuo [gui | serve | mcp | ports | status [COMx] | open COMx [--baudrate N] | close COMx | stop]");
            return Ok(());
        }
        _ => return Err("未知命令，请使用 --help 查看".into()),
    };
    let mut c = service::Client::new("cli");
    if op == "open_port" {
        c.start()?;
    }
    if op == "stop" {
        c.stop(false)?;
        println!("{}", json!({"stopped":true}));
        return Ok(());
    }
    let value = c.call(op, params)?;
    println!("{}", serde_json::to_string_pretty(&value).map_err(err)?);
    Ok(())
}
