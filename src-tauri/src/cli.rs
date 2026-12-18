use crate::{
    config,
    hub::{self, ErrorCode, ErrorPayload, Result},
    service::{self, RpcClient},
    VERSION,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    process::ExitCode,
};
use ErrorCode::*;

fn exit_code(code: ErrorCode) -> u8 {
    match code {
        DeviceIoError | CaptureQuotaExceeded => 1,
        InvalidParams | InvalidCursor => 2,
        ProtocolIncompatible | AuthFailed | GuiAlreadyConnected | TooManyClients
        | ServiceStopping => 3,
        PortNotOpen
        | PortDisconnected
        | PortSuspended
        | PortBusy
        | WriteQueueFull
        | HwidMismatch
        | EpochMismatch
        | PortAlreadyOpenConflict
        | HistoryChanged
        | CaptureNotFound => 4,
        PermissionDenied | WriteLocked | ApprovalDenied | ApprovalTimeout => 5,
        PartialWrite => 7,
        OperationCancelled => 130,
    }
}
pub fn error(args: &[String], e: ErrorPayload) -> ExitCode {
    if args
        .windows(2)
        .any(|v| v[0] == "--format" && matches!(v[1].as_str(), "text" | "raw"))
    {
        eprintln!("{e}");
    } else {
        eprintln!("{}", json!({"error":e}));
    }
    ExitCode::from(exit_code(e.code))
}

pub async fn serve(args: &[String]) -> Result<()> {
    match args {
        [] => service::serve(Some(0), false).await,
        [k, v] if k == "--idle-timeout" => {
            service::serve(
                Some(
                    v.parse::<u64>()
                        .ok()
                        .filter(|s| *s <= 86400)
                        .ok_or("Invalid idle timeout")?,
                ),
                false,
            )
            .await
        }
        [k, v] if k == "--background" && matches!(v.as_str(), "gui" | "cli" | "mcp") => {
            service::serve((v == "gui").then_some(0), true).await
        }
        _ => Err("Usage: serve [--idle-timeout SEC]".into()),
    }
}
struct Options {
    command: String,
    op: &'static str,
    args: Value,
    format: String,
    quiet: bool,
    from_end: bool,
}
fn parse(input: &[String]) -> Result<Options> {
    let mut parts = input.iter().map(String::as_str).peekable();
    let mut command = "";
    let mut positional = Vec::new();
    let mut format = "json";
    let mut quiet = false;
    let mut args = json!({});
    let mut from = None;
    while let Some(arg) = parts.next() {
        if arg == "--" {
            positional.extend(parts);
            break;
        }
        if arg == "--quiet" {
            quiet = true;
            continue;
        }
        if arg == "--format" {
            let kind = parts.next().ok_or("Missing format")?;
            if matches!(kind, "json" | "text" | "raw") {
                format = kind;
            } else {
                return Err("Invalid format".into());
            }
            continue;
        }
        if command.is_empty() {
            command = arg;
            continue;
        }
        let Some(flag) = arg.strip_prefix("--") else {
            positional.push(arg);
            continue;
        };
        let mut key = flag.replace('-', "_");
        let mut next = || {
            parts
                .next()
                .ok_or_else(|| ErrorPayload::invalid(flag, "missing option value"))
        };
        let value = match (command, key.as_str()) {
            ("open", "dtr" | "rts" | "raw_tcp")
            | ("stop" | "close", "force")
            | ("migrate", "dry_run")
            | ("search", "sensitive" | "regex" | "hex_view") => json!(true),
            ("open", "baudrate" | "bytesize" | "stopbits")
            | ("read", "max_bytes" | "wait_seconds" | "idle_ms")
            | ("search", "limit" | "boot_id") => Value::Number(
                next()?
                    .parse()
                    .map_err(|_| ErrorPayload::invalid(flag, "expected number"))?,
            ),
            ("open", "permission") => {
                key = "permission_policy".into();
                json!(next()?)
            }
            ("open", "parity" | "flow_control" | "hwid" | "telnet_mode")
            | ("close" | "send", "expected_epoch")
            | ("read" | "send" | "search" | "tail", "encoding")
            | ("search", "source" | "before") => json!(next()?),
            ("read" | "tail", "cursor") => {
                if from.replace(false).is_some() {
                    return Err("Conflicting cursor flags".into());
                }
                json!(next()?)
            }
            ("tail", "from_end" | "from_start") => {
                if from.replace(flag == "from-end").is_some() {
                    return Err("Conflicting cursor flags".into());
                }
                continue;
            }
            ("tail", "raw" | "text" | "json") => {
                format = flag;
                continue;
            }
            ("read", "base64") => {
                key = "include_base64".into();
                json!(true)
            }
            ("read" | "search", "raw_ansi") => {
                key = "strip_ansi".into();
                json!(false)
            }
            ("send", "newline") => json!(match next()? {
                "cr" => "\r",
                "lf" => "\n",
                "crlf" => "\r\n",
                "none" => "",
                _ => return Err("Invalid newline".into()),
            }),
            ("search", "kinds") => json!(next()?.split(',').collect::<Vec<_>>()),
            ("search", "after" | "before_time") => {
                let v = next()?;
                v.parse::<i64>().map_or_else(|_| json!(v), |n| json!(n))
            }
            _ => return Err(ErrorPayload::invalid(flag, "unknown option")),
        };
        if args.get(&key).is_some() {
            return Err(ErrorPayload::invalid(flag, "duplicate option"));
        }
        args[key] = value;
    }
    let mut pos = positional.into_iter();
    let op = match command {
        "ports" => "list_ports",
        "start" => "start",
        "stop" => "stop",
        "migrate" => "migrate",
        "status" if pos.len() == 0 => "status",
        "status" => "port_status",
        "open" => "open_port",
        "close" => "close_port",
        "search" => "search_history",
        "send" => "send",
        "read" | "tail" => "read_output",
        _ => return Err("Unknown command. See --help".into()),
    };
    if !matches!(op, "list_ports" | "start" | "stop" | "status" | "migrate") {
        args["port"] = json!(pos.next().ok_or("Missing port")?);
    }
    if command == "send" {
        args["text"] = json!(pos.next().unwrap_or(""));
    }
    if command == "search" {
        args["keyword"] = json!(pos.next().unwrap_or(""));
    }
    if pos.next().is_some() {
        return Err("Unexpected positional argument".into());
    }
    if command == "tail" {
        args["wait_seconds"] = json!(5);
    }
    if format == "raw" && op == "read_output" {
        args["include_base64"] = json!(true);
        args["align_utf8"] = json!(false);
    }
    Ok(Options {
        command: command.into(),
        op,
        args,
        format: format.into(),
        quiet,
        from_end: from.unwrap_or(true),
    })
}
fn print(out: &Value, format: &str) -> Result<()> {
    let mut stdout = io::stdout().lock();
    match format {
        "raw" if out["base64"].is_string() => stdout.write_all(
            &STANDARD
                .decode(out["base64"].as_str().unwrap())
                .map_err(|e| ErrorPayload::invalid("base64", e))?,
        )?,
        "text" | "raw" if out["text"].is_string() => {
            stdout.write_all(out["text"].as_str().unwrap().as_bytes())?
        }
        "text" if out["lines"].is_array() => {
            for line in out["lines"].as_array().unwrap() {
                writeln!(stdout, "{}", line["text"].as_str().unwrap_or(""))?;
            }
        }
        "text" => writeln!(stdout, "{out:#}")?,
        _ => writeln!(stdout, "{out}")?,
    }
    stdout.flush()?;
    Ok(())
}

async fn dispatch(opt: &mut Options) -> Result<Value> {
    let op = opt.op;
    if op == "migrate" {
        return Ok(config::migrate(
            &config::home()?,
            &config::user_home()?,
            opt.args["dry_run"] == true,
        )?);
    }
    let start = matches!(op, "start" | "open_port" | "search_history");
    let client = RpcClient::connect("cli", service::client_info("cli"), start).await?;
    if op == "stop" {
        if let Some(c) = client {
            c.stop(opt.args["force"] == true).await?;
        }
        return Ok(json!({"running":false,"stopped":true}));
    }
    if matches!(op, "status" | "list_ports" | "start") {
        let mut data = if let Some(c) = &client {
            c.call("list_ports", json!({})).await?
        } else {
            json!({"open":[],"available":hub::inventory()?})
        };
        data["running"] = json!(client.is_some());
        return Ok(data);
    }
    if op == "port_status" {
        if let Some(c) = &client {
            match c.call(op, opt.args.clone()).await {
                Ok(mut v) => {
                    v["running"] = json!(true);
                    v["open"] = json!(true);
                    return Ok(v);
                }
                Err(e) if e.code == PortNotOpen => (),
                Err(e) => return Err(e),
            }
        }
        return Ok(
            json!({"running":client.is_some(),"open":false,"connected":false,"port":opt.args["port"]}),
        );
    }
    let client = client
        .ok_or_else(|| PortNotOpen.error("Port is not open", json!({"port":opt.args["port"]})))?;
    if opt.command == "tail" {
        if opt.from_end {
            opt.args["cursor"] = client
                .call("port_status", json!({"port":opt.args["port"]}))
                .await?["cursor_end"]
                .clone();
        }
        loop {
            let data = client.call(op, opt.args.clone()).await?;
            if data["first_ts_ms"].is_number() && !opt.quiet {
                print(&data, &opt.format)?;
            }
            opt.args["cursor"] = data["cursor"].clone();
            if data["connected"] != true && data["has_more"] != true {
                return Err(PortDisconnected.error(
                    "Port disconnected",
                    json!({"port":opt.args["port"],"last_error":data["error"]}),
                ));
            }
        }
    }
    client.call(op, opt.args.clone()).await
}
pub async fn run(args: &[String]) -> Result<u8> {
    match args.first().map(String::as_str).unwrap_or("--help") {
        "--version" | "-V" => {
            println!("SerialDuo {VERSION}");
            return Ok(0);
        }
        "--help" | "-h" => {
            println!("serialduo-cli [--format json|text|raw] [--home DIR] [--quiet] <command>
  serve | mcp | start | stop [--force] | migrate [--dry-run] | ports | status [COMx]
  open COMx [--baudrate N] | close COMx [--force] | send COMx TEXT
  read COMx [--cursor TOKEN] | tail COMx [--from-end|--from-start|--cursor TOKEN] [--raw|--text|--json]
  search COMx [KEYWORD] [--before TOKEN] [--limit N]");
            return Ok(0);
        }
        _ => {}
    }
    let mut opt = parse(args)?;
    let data = tokio::select! {
        v=dispatch(&mut opt)=>v?,
        Ok(())=tokio::signal::ctrl_c()=>return Err(ErrorPayload::cancelled(0)),
    };
    if !opt.quiet {
        print(&data, &opt.format)?;
    }
    Ok(if data["outcome"] == "timeout" { 6 } else { 0 })
}
