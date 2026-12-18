use crate::{err, hub, service::Client, Result, VERSION};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use std::io::{self, Write};

fn request(command: &str, args: &[String]) -> Result<(&'static str, Value)> {
    let mut params = json!({});
    let mut options = args.iter().skip(1).peekable();
    let op = match command {
        "ports" if args.is_empty() || args == ["--json"] => return Ok(("list_ports", params)),
        "status" if args.is_empty() || args == ["--json"] => return Ok(("status", params)),
        "start" if args.is_empty() => return Ok(("start", params)),
        "stop" if args.is_empty() => return Ok(("stop", params)),
        "status" => "port_status",
        "open" => "open_port",
        "close" => "close_port",
        "read" => "read_output",
        "tail" => {
            params["wait_seconds"] = json!(5);
            "read_output"
        }
        "send" => {
            params["text"] = json!(options.next().ok_or("请指定要发送的文本")?);
            "send"
        }
        "search" => {
            if options.peek().is_some_and(|s| !s.starts_with("--")) {
                params["keyword"] = json!(options.next());
            }
            "search_history"
        }
        _ => return Err("未知命令或参数，请使用 --help 查看".into()),
    };
    let port = hub::name(args.first().ok_or("需要指定串口，如 COM3")?)?;
    while let Some(flag) = options.next() {
        let key = flag.strip_prefix("--").ok_or("无效选项")?.replace('-', "_");
        params[&key] = match (command, key.as_str()) {
            ("open", "rts" | "dtr") => Value::Bool(true),
            ("open", "parity" | "flow_control") | ("read", "cursor") => {
                json!(options.next().ok_or("缺少选项值")?)
            }
            ("search", "before") => {
                let token = options.next().ok_or("缺少选项值")?;
                let bytes = URL_SAFE_NO_PAD
                    .decode(token)
                    .map_err(|_| "无效的翻页参数")?;
                Value::String(String::from_utf8(bytes).map_err(|_| "无效的翻页参数")?)
            }
            ("open", "baudrate" | "bytesize" | "stopbits")
            | ("read", "max_bytes" | "wait_seconds")
            | ("search", "limit") => {
                Value::Number(options.next().ok_or("缺少选项值")?.parse().map_err(err)?)
            }
            _ => return Err(format!("无效选项 {flag}")),
        };
    }
    if command == "open" {
        params = json!({"config":params});
    }
    params["port"] = json!(port);
    Ok((op, params))
}

fn dispatch(client: &mut Client, op: &str, params: Value) -> Result<Value> {
    if op == "stop" {
        client.stop(false)?;
        return Ok(json!({"stopped":true,"running":false}));
    }
    let running = client.attach(matches!(op, "start" | "open_port" | "search_history"))?;
    if matches!(op, "start" | "list_ports" | "status" | "port_status") {
        let mut info = if running {
            client.call("list_ports", json!({}))?
        } else {
            json!({"open":[]})
        };
        if !running && op == "list_ports" {
            info["available"] = json!(hub::inventory()?);
        }
        info["running"] = json!(running);
        if op != "port_status" {
            return Ok(info);
        }
        // Older services return an error for port_status on a closed port.
        let port = &params["port"];
        let entry = info["open"]
            .as_array()
            .ok_or("无效的串口列表")?
            .iter()
            .find(|p| p["port"] == *port);
        let mut status = entry
            .cloned()
            .unwrap_or_else(|| json!({"port":port,"connected":false}));
        status["open"] = json!(entry.is_some());
        status["running"] = json!(running);
        if let Some(warning) = info.get("version_warning") {
            status["version_warning"] = warning.clone();
        }
        return Ok(status);
    }
    if !running {
        return Err(format!(
            "{} 未打开，请先使用 open。",
            params["port"].as_str().unwrap_or_default()
        ));
    }
    let mut value = client.call(op, params)?;
    // Windows PowerShell 5.1 strips quotes from JSON cursors passed as native arguments.
    if op == "search_history" {
        if let Some(token) = value["before"].as_str() {
            value["before"] = json!(URL_SAFE_NO_PAD.encode(token));
        }
    }
    Ok(value)
}

pub(crate) fn run(args: &[String], desktop: bool) -> Result<()> {
    let mut args = args.iter();
    let command = args.next().map(String::as_str).unwrap_or("--help");
    let mut client = Client::new("cli");
    let mut out = io::stdout().lock();
    match command {
        "--version" | "-V" => return writeln!(out, "SerialDuo {VERSION}").map_err(err),
        "--help" | "-h" => {
            let name = if desktop {
                "SerialDuo"
            } else {
                "serialduo-cli"
            };
            let gui = if desktop { "gui | " } else { "" };
            return writeln!(
                out,
                "{name} <command>
  {gui}serve | mcp | start | stop | ports | status [COMx] | close COMx
  --help | --version
  open COMx [--baudrate N] [--bytesize N] [--parity N|E|O|M|S] [--stopbits N]
            [--flow-control none|rtscts|xonxoff] [--dtr] [--rts]
  read COMx [--cursor TOKEN] [--max-bytes N] [--wait-seconds N]
  tail COMx                          Stream JSON lines until disconnected
  send COMx TEXT                     Send UTF-8 without a newline
  search COMx [KEYWORD] [--limit N] [--before TOKEN]

ports and status never start the service. Check running in the JSON result.
A stopped service now returns exit 0 with running=false. Connection errors still exit 1.
status COMx reports open=true or false. start and stop can be repeated.
open and search start the service as needed. read, tail and send require an open port.
mcp starts the service on the first tool call. serve runs it in the foreground."
            )
            .map_err(err);
        }
        _ => {}
    }
    let (op, mut params) = request(command, args.as_slice())?;
    if command != "tail" {
        let value = dispatch(&mut client, op, params)?;
        return writeln!(out, "{value:#}").map_err(err);
    }
    loop {
        let chunk = dispatch(&mut client, op, params.clone())?;
        if chunk["base64"] != "" {
            writeln!(out, "{chunk}").map_err(err)?;
        }
        if chunk["connected"] != true && chunk["has_more"] != true {
            return Err(chunk["error"].as_str().unwrap_or("串口已断开").into());
        }
        params["cursor"] = json!(chunk["cursor"].as_str().ok_or("后台未返回读取游标")?);
    }
}

#[test]
fn cli_arguments_use_shared_service_fields() {
    let parse =
        |cmd, args: &[&str]| request(cmd, &args.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    assert_eq!(
        parse("ports", &["--json"]).unwrap(),
        ("list_ports", json!({}))
    );
    assert_eq!(parse("status", &[]).unwrap(), ("status", json!({})));
    assert_eq!(parse("status", &["--json"]).unwrap(), ("status", json!({})));
    assert_eq!(parse("status", &["COM3"]).unwrap().0, "port_status");
    assert_eq!(parse("start", &[]).unwrap(), ("start", json!({})));
    assert_eq!(parse("stop", &[]).unwrap(), ("stop", json!({})));
    assert!(parse("stop", &["COM3"]).is_err());
    assert_eq!(
        parse("open", &["com3", "--baudrate", "1500000", "--dtr"]).unwrap(),
        (
            "open_port",
            json!({"port":"COM3","config":{"baudrate":1500000,"dtr":true}})
        )
    );
    assert_eq!(
        parse(
            "read",
            &["COM3", "--cursor", "abc:12", "--wait-seconds", "0.5"]
        )
        .unwrap(),
        (
            "read_output",
            json!({"port":"COM3","cursor":"abc:12","wait_seconds":0.5})
        )
    );
    assert_eq!(
        parse(
            "search",
            &["COM3", "错误", "--limit", "3", "--before", "dG9rZW4"]
        )
        .unwrap(),
        (
            "search_history",
            json!({"port":"COM3","keyword":"错误","limit":3,"before":"token"})
        )
    );
    assert_eq!(parse("send", &["COM3", "a b "]).unwrap().1["text"], "a b ");
    assert!(parse("send", &["COM3", "a", "b"]).is_err());
    assert!(parse("read", &["COM3", "--dtr"]).is_err());
    assert!(parse("search", &["COM3", "--limit"]).is_err());
    assert!(parse("tail", &[]).is_err());
}
