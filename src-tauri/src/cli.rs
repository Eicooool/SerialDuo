use crate::{
    hub::{ErrorCode, ErrorPayload, Result},
    service,
};
use serde_json::json;
use std::process::ExitCode;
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
#[cfg(any(not(feature = "headless-gui-subsystem"), feature = "desktop"))]
pub use console::run;
#[cfg(any(not(feature = "headless-gui-subsystem"), feature = "desktop"))]
mod console {
    use super::*;
    use crate::{config, hub, service::RpcClient, VERSION};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::Value;
    use std::io::{self, Write};
    struct Options {
        command: String,
        op: &'static str,
        args: Value,
        format: String,
        quiet: bool,
        from_end: bool,
        sub: Vec<String>,
    }

    fn parse(input: &[String]) -> Result<Options> {
        let mut parts = input.iter().map(String::as_str).peekable();
        let mut command = "";
        let mut positional = Vec::new();
        let mut format = "json";
        let mut quiet = false;
        let mut args = json!({});
        let mut from = None;
        let mut sub = Vec::new();
        while let Some(arg) = parts.next() {
            if arg == "--" {
                if matches!(command, "lock" | "wrap") {
                    sub = parts.map(str::to_owned).collect();
                } else if command.is_empty() {
                    command = parts.next().ok_or("Missing command")?;
                    positional.extend(parts);
                } else {
                    positional.extend(parts);
                }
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
                } else if command == "export" && matches!(kind, "txt" | "log" | "md" | "jsonl") {
                    args["format"] = json!(kind);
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
            let numeric = |v: &str| {
                v.parse::<serde_json::Number>()
                    .map(Value::Number)
                    .map_err(|_| ErrorPayload::invalid(flag, "expected number"))
            };
            let value = match (command, key.as_str()) {
                ("open", "dtr" | "rts") | ("reconfig", "dtr" | "rts") => {
                    if matches!(parts.peek(), Some(&"0" | &"1")) {
                        json!(parts.next() == Some("1"))
                    } else {
                        json!(true)
                    }
                }
                ("control", "dtr" | "rts") => json!(match next()? {
                    "1" => true,
                    "0" => false,
                    _ => return Err(ErrorPayload::invalid(flag, "expected 0 or 1")),
                }),
                ("open", "raw_tcp")
                | ("stop" | "close" | "suspend" | "wrap" | "daemon", "force")
                | ("stop", "legacy")
                | ("migrate", "dry_run")
                | ("search" | "captures", "sensitive" | "regex")
                | ("search", "hex_view")
                | ("send", "stdin")
                | ("wait" | "execute", "capture")
                | ("execute", "exclusive")
                | ("lock", "hold")
                | ("tail" | "export", "include_tx")
                | ("export", "include_lifecycle") => json!(true),
                ("open" | "reconfig", "baudrate" | "bytesize" | "stopbits")
                | ("read", "max_bytes" | "wait_seconds" | "idle_ms")
                | ("execute" | "wait", "idle_ms" | "timeout")
                | ("search" | "export", "boot_id")
                | ("search" | "captures", "limit")
                | (
                    "captures",
                    "context_lines" | "offset_bytes" | "max_bytes" | "keep" | "older_than_days",
                )
                | ("diff-boots", "max_diffs") => numeric(next()?)?,
                ("suspend" | "wrap", "timeout") => {
                    key = "timeout_seconds".into();
                    numeric(next()?)?
                }
                ("lock", "ttl") => {
                    key = "ttl_seconds".into();
                    numeric(next()?)?
                }
                ("break", "ms") => {
                    key = "duration_ms".into();
                    numeric(next()?)?
                }
                ("diff-boots", "a" | "b") => {
                    key = format!("boot_{key}");
                    numeric(next()?)?
                }
                ("open", "permission") => {
                    key = "permission_policy".into();
                    json!(next()?)
                }
                ("open" | "reconfig", "parity" | "flow_control")
                | ("open", "hwid" | "telnet_mode")
                | (
                    "close" | "send" | "execute" | "reconfig" | "control" | "break" | "resume"
                    | "suspend" | "lock" | "unlock" | "wrap",
                    "expected_epoch",
                )
                | (
                    "read" | "send" | "search" | "tail" | "wait" | "execute" | "export"
                    | "captures" | "diff-boots",
                    "encoding",
                )
                | ("control", "preset")
                | ("send", "hex" | "base64")
                | ("wrap" | "suspend", "reason")
                | ("execute" | "wait", "expect" | "expect_regex")
                | ("search", "source" | "before")
                | ("marker", "note" | "severity") => json!(next()?),
                ("read" | "tail" | "wait", "cursor") => {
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
                ("tail" | "export", "timestamps") => {
                    key = "include_timestamps".into();
                    json!(true)
                }
                ("read" | "execute" | "wait" | "captures", "base64") => {
                    key = "include_base64".into();
                    json!(true)
                }
                (
                    "read" | "search" | "execute" | "wait" | "export" | "captures" | "diff-boots",
                    "raw_ansi",
                ) => {
                    key = "strip_ansi".into();
                    json!(false)
                }
                ("execute", "no_ignore_echo") => {
                    key = "ignore_echo".into();
                    json!(false)
                }
                ("resume" | "wrap", "no_verify_hwid") => {
                    key = "verify_hwid".into();
                    json!(false)
                }
                ("marker", "incident") => {
                    key = "create_incident".into();
                    json!(true)
                }
                ("send" | "execute", "newline") => json!(match next()? {
                    "cr" => "\r",
                    "lf" => "\n",
                    "crlf" => "\r\n",
                    "none" => "",
                    _ => return Err("Invalid newline".into()),
                }),
                ("search", "kinds") | ("execute" | "wait", "expect_any") => {
                    json!(next()?.split(',').collect::<Vec<_>>())
                }
                ("search" | "export", "after" | "before_time") => {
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
        let mut op = match command {
            "ports" => "list_ports",
            "start" => "start",
            "stop" => "stop",
            "migrate" => "migrate",
            "daemon" => match pos.next() {
                Some("status") => "status",
                Some("restart") => "restart",
                Some("reload") => "reload_config",
                _ => return Err("Expected daemon status, restart or reload".into()),
            },
            "profiles" => match pos.next() {
                Some("list") => "list_profiles",
                Some("show") => "show_profile",
                _ => return Err("Expected profiles list or show".into()),
            },
            "captures" => match pos.next() {
                Some("list") => "list_captures",
                Some("read") => "read_capture",
                Some("search") => "search_capture",
                Some("prune") => "prune_captures",
                _ => return Err("Expected captures list, read, search or prune".into()),
            },
            "status" if pos.len() == 0 => "status",
            "status" => "port_status",
            "open" => "open_port",
            "close" => "close_port",
            "reconfig" => "reconfigure_port",
            "control" => "control_lines",
            "break" => "send_break",
            "suspend" => "suspend_port",
            "resume" => "resume_port",
            "wrap" => "wrap",
            "search" => "search_history",
            "export" => "export_log",
            "send" => "send",
            "wait" => "wait_for",
            "execute" => "execute",
            "read" | "tail" => "read_output",
            "lock" => "lock_port",
            "unlock" => "unlock_port",
            "marker" => "add_marker",
            "diff-boots" => "diff_boots",
            _ => return Err("Unknown command. See --help".into()),
        };
        if !matches!(
            op,
            "list_ports"
                | "start"
                | "stop"
                | "status"
                | "migrate"
                | "list_profiles"
                | "show_profile"
                | "restart"
                | "reload_config"
        ) {
            args["port"] = json!(pos.next().ok_or("Missing port")?);
        }
        match op {
            "stop" if args["force"] == true && args["legacy"] == true => {
                return Err("Legacy shutdown cannot be forced".into())
            }
            "status" | "reload_config" if args["force"] == true => {
                return Err("Only restart accepts --force".into())
            }
            "show_profile" => args["profile"] = json!(pos.next().ok_or("Missing profile")?),
            "send" => {
                let text = pos.next();
                let sources = ["hex", "base64", "stdin"]
                    .iter()
                    .filter(|s| args.get(**s).is_some())
                    .count();
                if sources > 1 || sources > 0 && text.is_some() {
                    return Err("Use only one input source".into());
                }
                if sources == 0 {
                    args["text"] = json!(text.unwrap_or(""));
                } else {
                    op = "send_bytes";
                }
            }
            "execute" => args["text"] = json!(pos.next().ok_or("Missing command text")?),
            "search_history" => args["keyword"] = json!(pos.next().unwrap_or("")),
            "add_marker" => args["label"] = json!(pos.next().ok_or("Missing label")?),
            "export_log" => {
                args["destination"] = json!(std::path::absolute(
                    pos.next().ok_or("Missing destination")?
                )?)
            }
            "read_capture" | "search_capture" => {
                args["capture_id"] = json!(pos.next().ok_or("Missing capture ID")?);
                if op == "search_capture" {
                    args["keyword"] = json!(pos.next().ok_or("Missing keyword")?);
                } else if let Some(offset) = pos.next() {
                    args["offset_bytes"] =
                        json!(offset.parse::<u64>().map_err(|_| "Invalid offset")?);
                }
            }
            "suspend_port" if !args["reason"].is_string() => return Err("Missing --reason".into()),
            "wrap" if sub.is_empty() => return Err("Expected -- followed by a command".into()),
            "lock_port" if sub.is_empty() != (args["hold"] == true) => {
                return Err("Use --hold or -- followed by a CLI command".into())
            }
            _ => (),
        }
        if pos.next().is_some() {
            return Err("Unexpected positional argument".into());
        }
        if format == "raw" && matches!(op, "read_output" | "execute" | "wait_for" | "read_capture")
        {
            args["include_base64"] = json!(true);
            if op == "read_output" {
                args["align_utf8"] = json!(false);
            }
        }
        Ok(Options {
            command: command.into(),
            op,
            args,
            format: format.into(),
            quiet,
            from_end: from.unwrap_or(true),
            sub,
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

    fn binary_input(args: &Value) -> Result<Value> {
        use std::io::Read;
        let mut data = if let Some(hex) = args["hex"].as_str() {
            let bytes = hex
                .bytes()
                .filter(|b| !b.is_ascii_whitespace())
                .collect::<Vec<_>>();
            if bytes.len() % 2 != 0 {
                return Err("Hex input needs pairs of digits".into());
            }
            let digit = |b: u8| (b as char).to_digit(16).ok_or("Invalid hex digit");
            let mut data = Vec::new();
            for pair in bytes.as_chunks::<2>().0 {
                data.push((digit(pair[0])? * 16 + digit(pair[1])?) as u8);
            }
            data
        } else if let Some(base64) = args["base64"].as_str() {
            STANDARD
                .decode(base64)
                .map_err(|e| ErrorPayload::invalid("base64", e))?
        } else {
            let mut bytes = Vec::new();
            io::stdin().lock().take(65537).read_to_end(&mut bytes)?;
            bytes
        };
        if let Some(newline) = args["newline"].as_str() {
            data.extend(newline.as_bytes());
        }
        if !(1..=65536).contains(&data.len()) {
            return Err("Input must contain 1..65536 bytes".into());
        }
        let mut out = json!({"port":args["port"],"base64_data":STANDARD.encode(data)});
        if let Some(epoch) = args.get("expected_epoch") {
            out["expected_epoch"] = epoch.clone();
        }
        Ok(out)
    }
    fn emit_tail(opt: &Options, mut data: Value, kind: &str, ts: &Value) -> Result<()> {
        if opt.quiet {
            return Ok(());
        }
        if opt.args["include_tx"] == true {
            data["kind"] = json!(kind);
        }
        if opt.args["include_timestamps"] == true {
            data["ts_ms"] = ts.clone();
            if opt.format != "json" {
                print!("[{ts}] ");
            }
        }
        print(&data, &opt.format)
    }
    async fn tail(client: &RpcClient, opt: &Options) -> Result<Value> {
        let target = client
            .call("port_status", json!({"port":opt.args["port"]}))
            .await?;
        let port = &target["port"];
        let mut stream =
            service::StreamClient::connect_stream("cli", service::client_info("cli")).await?;
        let mut events = vec!["rx", "rx_overflow", "resume", "close", "disconnect"];
        if opt.args["include_tx"] == true {
            events.push("tx");
        }
        stream
            .subscribe(json!({"ports":[port],"events":events}))
            .await?;
        let mut args = opt.args.clone();
        args["port"] = port.clone();
        if opt.from_end {
            args["cursor"] = target["cursor_end"].clone();
        }
        loop {
            let out = client.call("read_output", args.clone()).await?;
            if out["first_ts_ms"].is_number() {
                let ts = out["first_ts_ms"].clone();
                emit_tail(opt, out.clone(), "rx", &ts)?;
            }
            args["cursor"] = out["cursor"].clone();
            if out["has_more"] == true {
                continue;
            }
            if out["connected"] != true && out["suspended"] != true {
                return Err(PortDisconnected.error(
                    "Port disconnected",
                    json!({"port":port,"last_error":out["error"]}),
                ));
            }
            loop {
                let event = stream
                    .next_event()
                    .await
                    .ok_or_else(|| ServiceStopping.error("Event stream ended", json!({})))?;
                if event.event == "close" {
                    return Err(PortNotOpen.error("Port closed", json!({"port":port})));
                }
                if event.event != "tx" {
                    if event.event == "rx" && event.data["cursor_end"] == args["cursor"] {
                        continue;
                    }
                    break;
                }
                let bytes = STANDARD
                    .decode(event.data["base64"].as_str().unwrap_or_default())
                    .map_err(|e| ErrorPayload::io(port.as_str().unwrap(), e))?;
                let text = hub::decode(&bytes, args["encoding"].as_str().unwrap_or("utf-8"))?;
                let mut out = json!({"port":port,"text":text,"source":event.data["source"]});
                if opt.format == "raw" {
                    out["base64"] = event.data["base64"].clone();
                }
                emit_tail(opt, out, "tx", &json!(event.ts_ms))?;
            }
        }
    }
    async fn call(client: &RpcClient, opt: &Options) -> Result<Value> {
        if opt.command == "tail" {
            return tail(client, opt).await;
        }
        let args = if opt.op == "send_bytes" {
            binary_input(&opt.args)?
        } else {
            opt.args.clone()
        };
        if opt.op == "port_status" {
            return match client.call(opt.op, args).await {
                Ok(mut v) => {
                    v["running"] = json!(true);
                    v["open"] = json!(true);
                    Ok(v)
                }
                Err(e) if e.code == PortNotOpen => Ok(
                    json!({"running":true,"open":false,"connected":false,"port":opt.args["port"]}),
                ),
                Err(e) => Err(e),
            };
        }
        client.call(opt.op, args).await
    }

    async fn wrap(client: &RpcClient, opt: &Options) -> Result<i32> {
        let mut suspend = opt.args.clone();
        let target = client
            .call("port_status", json!({"port":suspend["port"]}))
            .await?;
        if suspend.get("expected_epoch").is_none() {
            suspend["expected_epoch"] = target["epoch"].clone();
        }
        suspend["port"] = target["port"].clone();
        if suspend.get("reason").is_none() {
            suspend["reason"] = json!("External tool");
        }
        let resume = json!({"port":target["port"],"expected_epoch":target["epoch"],"verify_hwid":opt.args["verify_hwid"]!=false});
        let signal = tokio::signal::ctrl_c();
        tokio::pin!(signal);
        let id = client.next_id();
        let request = client.call_id(id, "suspend_port", suspend);
        tokio::pin!(request);
        let interrupted = tokio::select! {
            result=&mut request=>{result?;false}
            Ok(())=&mut signal=>{let _=client.cancel(id).await;request.await?;true}
        };
        let code = async {
            if interrupted {
                return Ok(130);
            }
            let mut child = tokio::process::Command::new(&opt.sub[0])
                .args(&opt.sub[1..])
                .kill_on_drop(true)
                .spawn()?;
            tokio::select! {
                result=child.wait()=>Ok(result?.code().unwrap_or(130)),
                Ok(())=&mut signal=>{let _=child.start_kill();child.wait().await?;Ok(130)}
            }
        }
        .await;
        let attached = client.call("resume_port", resume).await;
        if let Err(e) = attached {
            let _ = error(&[String::from("--format"), opt.format.clone()], e);
            if matches!(code, Ok(0)) {
                return Ok(4);
            }
        }
        code
    }
    async fn locked(client: &RpcClient, opt: &Options) -> Result<i32> {
        let mut args = opt.args.clone();
        let hold = args.as_object_mut().unwrap().remove("hold").is_some();
        let status = client
            .call("port_status", json!({"port":args["port"]}))
            .await?;
        let mut nested = if hold { None } else { Some(parse(&opt.sub)?) };
        if let Some(ref mut inner) = nested {
            if !inner.args["port"].is_string()
                || matches!(
                    inner.op,
                    "lock_port" | "unlock_port" | "close_port" | "open_port"
                )
            {
                return Err("Expected a port command that preserves the lock".into());
            }
            let other = client
                .call("port_status", json!({"port":inner.args["port"]}))
                .await?;
            if other["epoch"] != status["epoch"] {
                return Err("Subcommand must use the locked port".into());
            }
            inner.args["port"] = status["port"].clone();
            if inner.args.get("expected_epoch").is_none() {
                inner.args["expected_epoch"] = status["epoch"].clone();
            }
        }
        args["port"] = status["port"].clone();
        if args.get("expected_epoch").is_none() {
            args["expected_epoch"] = status["epoch"].clone();
        }
        let mut locked = client.call("lock_port", args.clone()).await?;
        let result = async {
            if let Some(inner) = nested {
                if inner.op == "wrap" {
                    return wrap(client, &inner).await;
                }
                let out = tokio::select! {
                    v=call(client,&inner)=>v?,
                    Ok(())=tokio::signal::ctrl_c()=>return Err(ErrorPayload::cancelled(0)),
                };
                if !opt.quiet && !inner.quiet {
                    print(&out, if inner.format == "json" { &opt.format } else { &inner.format })?;
                }
                return Ok(outcome(&out));
            }
            if !opt.quiet {
                print(&locked, &opt.format)?;
            }
            loop {
                let delay = (locked["expires_at_ms"].as_i64().unwrap_or_default() - chrono::Utc::now().timestamp_millis()).max(1000) / 2;
                tokio::select! {
                    Ok(())=tokio::signal::ctrl_c()=>return Ok(130),
                    _=tokio::time::sleep(std::time::Duration::from_millis(delay as u64))=>locked=client.call("lock_port",args.clone()).await?,
                }
            }
        }
        .await;
        let unlocked = client
            .call(
                "unlock_port",
                json!({"port":status["port"],"expected_epoch":status["epoch"]}),
            )
            .await;
        let result = result?;
        unlocked?;
        Ok(result)
    }

    fn outcome(out: &Value) -> i32 {
        match out["outcome"].as_str() {
            Some("timeout") => 6,
            Some("disconnected" | "suspended") => 4,
            Some("cancelled") => 130,
            _ => 0,
        }
    }

    fn offline() -> Result<config::Shared> {
        let root = config::user_home()?;
        if root.join("config/schema_version").is_file() {
            Ok(config::load(&root)?)
        } else {
            Ok(config::Shared::default())
        }
    }

    async fn dispatch(opt: &Options) -> Result<i32> {
        let op = opt.op;
        let force = opt.args["force"] == true;
        let out = if op == "migrate" {
            config::migrate(
                &config::home()?,
                &config::user_home()?,
                opt.args["dry_run"] == true,
            )?
        } else if op == "stop" && opt.args["legacy"] == true {
            service::legacy(true).await?
        } else {
            let start = matches!(
                op,
                "start"
                    | "open_port"
                    | "search_history"
                    | "export_log"
                    | "list_captures"
                    | "prune_captures"
                    | "read_capture"
                    | "search_capture"
                    | "diff_boots"
            );
            let mut client = RpcClient::connect("cli", service::client_info("cli"), start).await?;
            if matches!(op, "stop" | "restart") {
                if let Some(c) = client.take() {
                    c.stop(force).await?;
                }
                if op == "restart" {
                    client = Some(
                        RpcClient::connect_or_start("cli", service::client_info("cli")).await?,
                    );
                }
            }
            match op {
                "stop" => json!({"running":false,"stopped":true}),
                "status" | "list_ports" | "start" | "restart" => {
                    let mut data = if let Some(c) = &client {
                        c.call("list_ports", json!({})).await?
                    } else {
                        json!({"open":[],"available":config::with_profiles(hub::inventory()?,offline()?.devices())})
                    };
                    data["running"] = json!(client.is_some());
                    data
                }
                "list_profiles" | "show_profile" => {
                    let profiles = if let Some(c) = &client {
                        c.call("list_profiles", json!({})).await?
                    } else {
                        offline()?.profiles
                    };
                    if op == "show_profile" {
                        config::find_profile(
                            profiles["profiles"].as_array().unwrap(),
                            opt.args["profile"].as_str().unwrap(),
                        )?
                        .clone()
                    } else {
                        profiles
                    }
                }
                "port_status" if client.is_none() => {
                    json!({"running":false,"open":false,"connected":false,"port":opt.args["port"]})
                }
                "reload_config" if client.is_none() => {
                    return Err(ServiceStopping.error("Service is offline", json!({})))
                }
                _ => {
                    let client = client.ok_or_else(|| {
                        PortNotOpen.error("Port is not open", json!({"port":opt.args["port"]}))
                    })?;
                    if op == "wrap" {
                        return wrap(&client, opt).await;
                    }
                    if op == "lock_port" {
                        return locked(&client, opt).await;
                    }
                    tokio::select! {
                        v=call(&client,opt)=>v?,
                        Ok(())=tokio::signal::ctrl_c()=>return Err(ErrorPayload::cancelled(0)),
                    }
                }
            }
        };
        if !opt.quiet {
            print(&out, &opt.format)?;
        }
        Ok(outcome(&out))
    }
    pub async fn run(args: &[String]) -> Result<i32> {
        match args.first().map(String::as_str).unwrap_or("--help") {
            "--version" | "-V" => {
                println!("SerialDuo {VERSION}");
                return Ok(0);
            }
            "--help" | "-h" => {
                println!(
                    "serialduo-cli [--format json|text|raw] [--home DIR] [--quiet] <command>
  serve [--idle-timeout SEC] | mcp | start | stop [--force] [--legacy]
  daemon status | restart [--force] | reload    migrate [--dry-run]
  ports | profiles list | profiles show ID | status [COMx]
  open COMx [--baudrate N] [--bytesize N] [--parity N|E|O|M|S] [--stopbits N]
       [--flow-control none|rtscts|xonxoff] [--dtr] [--rts] [--hwid ID]
       [--permission read_only|approve_write|shared|exclusive] [--telnet-mode disabled|read_only|shared] [--raw-tcp]
  reconfig COMx [serial options] | close COMx [--force] [--expected-epoch E]
  suspend COMx --reason TEXT [--timeout SEC] [--force] | resume COMx [--no-verify-hwid]
  control COMx [--dtr 0|1] [--rts 0|1] [--preset NAME] | break COMx [--ms N]
  wrap COMx [--reason TEXT] [--timeout SEC] [--no-verify-hwid] [--force] -- CMD ...
  send COMx [TEXT | --hex HEX | --base64 B64 | --stdin] [--newline none|cr|lf|crlf] [--encoding ENC]
  execute COMx TEXT | wait COMx [--cursor TOKEN]
       (--expect STR | --expect-regex RE | --expect-any A,B | --idle-ms N) [--timeout SEC]
       [--capture] [--raw-ansi] [--base64] [--encoding ENC] [--exclusive] [--no-ignore-echo]
  read COMx [--cursor TOKEN] [--max-bytes N] [--wait-seconds SEC] [--idle-ms N] [--base64]
  tail COMx [--from-end|--from-start|--cursor TOKEN] [--raw|--text|--json] [--timestamps] [--include-tx]
  lock COMx [--ttl SEC] (--hold | -- CLI_SUBCOMMAND ...) | unlock COMx
  search COMx [KEYWORD] [--regex] [--sensitive] [--kinds rx,tx] [--source PREFIX] [--boot-id N]
       [--after TIME] [--before-time TIME] [--before TOKEN] [--hex-view] [--raw-ansi] [--limit N]
  export COMx PATH [--format txt|log|jsonl|md] [--timestamps] [--include-tx] [--include-lifecycle] [--boot-id N]
  captures list COMx | read COMx ID [--offset-bytes N] [--max-bytes N]
  captures search COMx ID KEYWORD [--regex] [--context-lines N] [--limit N]
  captures prune COMx [--keep N] [--older-than-days N]
  marker COMx LABEL [--note TEXT] [--severity info|warn|error] [--incident]
  diff-boots COMx [--a N] [--b N] [--max-diffs N]
COMx accepts a unique profile alias or ID. Use -- before a literal argument beginning with --."
                );
                return Ok(0);
            }
            _ => {}
        }
        let opt = parse(args)?;
        dispatch(&opt).await
    }

    #[test]
    fn every_error_has_a_stable_exit_code() {
        let groups: &[(u8, &[ErrorCode])] = &[
            (1, &[DeviceIoError, CaptureQuotaExceeded]),
            (2, &[InvalidParams, InvalidCursor]),
            (
                3,
                &[
                    ProtocolIncompatible,
                    AuthFailed,
                    GuiAlreadyConnected,
                    TooManyClients,
                    ServiceStopping,
                ],
            ),
            (
                4,
                &[
                    PortNotOpen,
                    PortDisconnected,
                    PortSuspended,
                    PortBusy,
                    WriteQueueFull,
                    HwidMismatch,
                    EpochMismatch,
                    PortAlreadyOpenConflict,
                    HistoryChanged,
                    CaptureNotFound,
                ],
            ),
            (
                5,
                &[
                    PermissionDenied,
                    WriteLocked,
                    ApprovalDenied,
                    ApprovalTimeout,
                ],
            ),
            (7, &[PartialWrite]),
            (130, &[OperationCancelled]),
        ];
        let mut names = std::collections::BTreeSet::new();
        for (status, errors) in groups {
            for e in *errors {
                assert_eq!(exit_code(*e), *status);
                names.insert(json!(e).to_string());
            }
        }
        assert_eq!(names.len(), 25);
        assert_eq!(outcome(&json!({"outcome":"timeout"})), 6);
    }
}
