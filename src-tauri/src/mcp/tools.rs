use crate::config::serial_schema;
use serde_json::{json, Value};
use std::sync::LazyLock;

fn object(properties: Value) -> Value {
    let required = properties.as_object().unwrap().keys().collect::<Vec<_>>();
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}
fn array(items: Value) -> Value {
    json!({"type":"array","items":items})
}
fn extend(mut target: Value, extra: Value) -> Value {
    target
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    target
}
fn optional(mut schema: Value, props: Value) -> Value {
    schema["properties"] = extend(schema["properties"].take(), props);
    schema
}

pub(super) static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    let string = json!({"type":"string"});
    let nullable = json!({"type":["string","null"]});
    let count = json!({"type":"integer","minimum":0});
    let maybe_int = json!({"type":["integer","null"]});
    let flag = json!({"type":"boolean"});
    let yes = json!({"type":"boolean","default":true});
    let no = json!({"type":"boolean","default":false});
    let range = |min: u64, max: u64, default: u64| json!({"type":"integer","minimum":min,"maximum":max,"default":default});
    let mode = json!({"type":"string","enum":["shared","locked"]});
    let policy = json!({"type":"string","enum":["read_only","approve_write","shared","exclusive"]});
    let port = json!({"type":"string","minLength":1,"description":"COM name or unique device profile alias or ID. Check the hardware before use."});
    let encoding = json!({"type":"string","enum":["utf-8","gb18030","latin-1"],"default":"utf-8"});
    let epoch =
        json!({"type":"string","description":"Reject a stale operation after reopening the port."});
    let decode = json!({"encoding":encoding,"strip_ansi":yes,"include_base64":no});
    let config = serial_schema();
    let client = optional(
        object(
            json!({"id":string,"role":{"type":"string","enum":["gui","mcp","cli","telnet","raw_tcp"]},"name":string}),
        ),
        json!({"version":nullable,"pid":maybe_int,"address":nullable,"connected_at_ms":count,"label":nullable}),
    );
    use crate::hub::ErrorCode::*;
    let codes = [
        ProtocolIncompatible,
        AuthFailed,
        GuiAlreadyConnected,
        TooManyClients,
        InvalidParams,
        PortNotOpen,
        PortAlreadyOpenConflict,
        PortDisconnected,
        PortSuspended,
        PortBusy,
        HwidMismatch,
        EpochMismatch,
        WriteLocked,
        PermissionDenied,
        ApprovalDenied,
        ApprovalTimeout,
        WriteQueueFull,
        PartialWrite,
        DeviceIoError,
        InvalidCursor,
        HistoryChanged,
        CaptureNotFound,
        CaptureQuotaExceeded,
        OperationCancelled,
        ServiceStopping,
    ];
    let mut error = object(
        json!({"code":{"type":"string","enum":codes},"message":string,"retryable":flag,"details":{"type":"object"}}),
    );
    error["type"] = json!(["object", "null"]);
    let active = optional(
        object(
            json!({"exec_id":string,"owner":string,"client_name":string,"command_preview":string,"started_at_ms":count}),
        ),
        json!({"expect_summary":nullable,"op":{"type":"string","enum":["execute","wait_for","run_sequence"]},
            "purpose":nullable,"expected_result":nullable}),
    );
    let activity =
        object(json!({"owner":string,"client_name":string,"message":string,"expires_at_ms":count}));
    let managed = json!({"port":string,"connected":flag,"suspended":flag,"epoch":string,"config":config,"profile_alias":nullable,
        "permission_policy":policy,"telnet":nullable,"raw_tcp":nullable,"cursor_end":string});
    let status = object(extend(
        managed.clone(),
        json!({"error":error,"hwid":nullable,"profile_id":nullable,"boot_id":count,"suspend_reason":nullable,
        "input_mode":mode,"write_lock":nullable,"write_lock_name":nullable,"write_lock_expires_at_ms":maybe_int,
        "cursor_start":string,"rx_bytes":count,"tx_bytes":count,"write_sequence":count,"pending_writes":count,
        "write_in_progress":flag,"active_executions":array(active),"terminal_clients":count,"clients":array(client.clone()),
        "log_path":string,"journal_dropped_events":count,"journal_error":error,"recent_alerts":object(json!({"errors":count,"warnings":count,"reboots":count}))}),
    ));
    let read_activity = object(json!({"owner":string,"client_name":string,
        "op":{"type":"string","enum":["read_output","search_history"]}}));
    let status = optional(
        status,
        json!({"ai_activities":array(activity),"ai_reads":array(read_activity),"usb_location":nullable}),
    );
    let mut profile = object(json!({"id":string,"alias":string,"notes":string,"baudrate":count}));
    profile["type"] = json!(["object", "null"]);
    let inventory = object(
        json!({"protocol":{"const":2},"instance_id":string,"version":string,"log_directory":string,
        "default_log_directory":string,"log_capacity_mib":count,"open":array(status.clone()),"mcp_clients":array(client),
        "available":array(optional(object(json!({"port":string,"description":string,"hwid":string,"profile":profile})),json!({"usb_location":nullable})))}),
    );
    let lock = object(
        json!({"port":string,"input_mode":mode,"write_lock":nullable,"expires_at_ms":maybe_int,"connected":flag}),
    );
    let written =
        object(json!({"port":string,"written":count,"write_sequence":count,"cursor_end":string}));
    let read = optional(
        object(
            json!({"port":string,"text":string,"cursor":string,"bytes_lost":count,"has_more":flag,"connected":flag,
        "suspended":flag,"first_ts_ms":maybe_int,"last_ts_ms":maybe_int,"error":error}),
        ),
        json!({"base64":string,
            "spans":array(object(json!({"offset":count,"len":count,"seq":count,"ts_ms":count,"boot_id":count}))),
            "lines":array(object(json!({"seq":count,"boot_id":count,"ts_ms":count,"text":string})))}),
    );
    let line = object(
        json!({"seq":count,"boot_id":count,"time":string,"ts_ms":{"type":"integer"},"kind":string,"source":string,
        "client_name":nullable,"text":string,"soft_wrapped":flag,"meta":{"type":["object","null"]}}),
    );
    let history = object(
        json!({"port":string,"lines":array(line),"before":nullable,"incomplete":flag,"truncated":flag}),
    );
    let time = json!({"type":["integer","string","null"]});
    let search = json!({"keyword":{"type":"string","maxLength":256,"default":""},"regex":no,"sensitive":no,
        "kinds":array(json!({"type":"string","enum":["all","rx","tx","tx_error","open","close","disconnect","suspend","resume","boot","marker","config_change","lock_change","security_reject"]})),
        "source":nullable,"boot_id":maybe_int,"after":time,"before_time":time,"before":{"type":["string","null"],"pattern":"^v2:[A-Za-z0-9_-]+$","maxLength":256},
        "encoding":encoding,"hex_view":no,"strip_ansi":yes,"limit":range(1,500,100)});
    let outcome = optional(
        object(
            json!({"outcome":{"type":"string","enum":["matched","idle","timeout","disconnected","suspended","cancelled"]},
        "matched_pattern":nullable,"cursor":string,"input_mode":mode,"shared_output":flag,"additional_writes_observed":count,"warning":string}),
        ),
        json!({"text":string,"base64":string,"bytes_lost":count,"received_bytes":count,"rx_gap_bytes":count,
            "capture_id":nullable,"capture_path":nullable,"capture_abs_path":nullable,"capture_complete":flag,"capture_error":error,
            "saved_bytes":count,"preview_omitted_bytes":count,"evicted_captures":array(string.clone()),"preview":object(json!({"head":string,"tail":string}))}),
    );
    let mut tools = Vec::new();
    let mut add = |name: &str,
                   description: &str,
                   fields: Value,
                   required: &[&str],
                   mut output: Value| {
        let read_only = matches!(
            name,
            "list_ports"
                | "port_status"
                | "read_output"
                | "search_history"
                | "wait_for"
                | "read_capture"
                | "search_capture"
                | "get_screen_snapshot"
                | "diff_boots"
        );
        let mut properties = fields;
        let mut required = required.to_vec();
        if name != "list_ports" {
            properties["port"] = port.clone();
            if name != "open_port" {
                required.push("port");
            }
        }
        for (key, field) in properties.as_object_mut().unwrap() {
            if field.get("description").is_none() {
                field["description"] = json!(key.replace('_', " "));
            }
        }
        output["properties"]["version_warning"] = string.clone();
        let mut input = json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
        let any: &[&str] = match name {
            "execute" | "wait_for" => &["expect", "expect_regex", "expect_any", "idle_ms"],
            "open_port" => &["port", "profile", "hwid"],
            "control_lines" => &["dtr", "rts", "preset", "steps"],
            "reconfigure_port" => &[
                "baudrate",
                "bytesize",
                "parity",
                "flow_control",
                "stopbits",
                "dtr",
                "rts",
            ],
            _ => &[],
        };
        if !any.is_empty() {
            input["anyOf"] = json!(any
                .iter()
                .map(|k| json!({"required":[k]}))
                .collect::<Vec<_>>());
        }
        if name == "report_activity" {
            input["anyOf"] = json!([
                {"required":["message"],"additionalProperties":false,
                    "properties":{"port":{},"expected_epoch":{},"message":{},"ttl_seconds":{}}},
                {"required":["done"],"additionalProperties":false,
                    "properties":{"port":{},"expected_epoch":{},"done":{}}}
            ]);
        }
        let report = matches!(name, "report_activity" | "annotate_log" | "report_finding");
        tools.push(json!({"name":name,"title":name.replace('_'," "),"description":description,
            "annotations":{"readOnlyHint":read_only,"destructiveHint":!read_only && !report && name!="add_marker",
                "idempotentHint":read_only || matches!(name,"lock_port"|"unlock_port"),"openWorldHint":!read_only && !report},
            "inputSchema":input,"outputSchema":output}));
    };
    let serial = config["properties"].clone();
    add(
        "list_ports",
        "Discover available hardware and shared connections without opening a port.",
        json!({"auto_start_service":yes}),
        &[],
        inventory,
    );
    add(
        "open_port",
        "Open or reuse a port. DTR and RTS may reset hardware. Conflicting settings are rejected.",
        extend(
            serial.clone(),
            json!({"hwid":string,"profile":string,"apply_profile":yes,"permission_policy":policy,
            "telnet_mode":{"enum":["disabled","read_only","shared"]},"raw_tcp":flag}),
        ),
        &[],
        object(extend(managed, json!({"created":flag}))),
    );
    add(
        "port_status",
        "Inspect hardware settings, clients, locks, live cursors, active operations and reported AI activity.",
        json!({}),
        &[],
        status,
    );
    add("read_output","Read a live buffer page. Continue with cursor, check bytes_lost, and request Base64 for exact bytes.",
        extend(decode.clone(),json!({"cursor":nullable,"max_bytes":range(1,65536,16384),"wait_seconds":{"type":"number","minimum":0,"maximum":30,"default":0},
            "idle_ms":range(0,5000,0),"align_utf8":yes,"include_spans":no,"include_line_meta":no,
            "tail_lines":{"type":"integer","minimum":1,"maximum":10000,"description":"Start at the last N live lines, subject to the page size."}})),&[],read);
    add(
        "search_history",
        "Search saved logs, including closed ports. Pass before unchanged for older pages.",
        search,
        &[],
        history,
    );
    let write_fields = json!({
        "expected_epoch":epoch,
        "purpose":{"type":"string","minLength":1,"maxLength":256,"description":"Explain the reason for this write to people sharing the port."},
        "expected_result":{"type":"string","minLength":1,"maxLength":256,"description":"Describe what you expect to observe. This prediction does not control matching or verify success."}
    });
    let paced = extend(
        write_fields.clone(),
        json!({"char_delay_ms":range(0,100,0),"line_delay_ms":range(0,2000,0)}),
    );
    add("send","Write text and optional line ending once. Enter can execute pending input. Never retry uncertain writes.",
        extend(paced.clone(),json!({"text":{"type":"string","maxLength":65536,"default":""},"newline":{"enum":["","\r","\n","\r\n"],"default":""},"encoding":encoding})),&[],written.clone());
    add(
        "send_bytes",
        "Write exact Base64-decoded bytes once. No line ending is added.",
        extend(
            paced,
            json!({"base64_data":{"type":"string","minLength":4,"maxLength":87384,"contentEncoding":"base64"}}),
        ),
        &["base64_data"],
        written,
    );
    let pattern = json!({"type":"string","minLength":1,"maxLength":2048});
    let wait = extend(
        decode.clone(),
        json!({"expect":pattern,"expect_regex":pattern,
        "expect_any":{"type":"array","minItems":1,"maxItems":64,"items":pattern},
        "idle_ms":{"type":"integer","minimum":50,"maximum":30000},"capture":no,
        "timeout":{"type":"number","minimum":0.1,"maximum":120,"default":15}}),
    );
    add("execute","Write once and watch for a literal, regex, any marker or idle gap. Device echo is ignored by default. A match does not prove execution. Never retry automatically.",
        extend(extend(wait.clone(),write_fields.clone()),json!({"text":{"type":"string","maxLength":65536},"newline":{"enum":["","\r","\n","\r\n"],"default":"\r"},
            "timeout":{"type":"number","minimum":0.1,"maximum":120,"default":10},"ignore_echo":yes,
            "exclusive":no})),&["text"],outcome.clone());
    add(
        "lock_port",
        "Reserve writes for this session. Other sessions can still read.",
        json!({"ttl_seconds":range(10,3600,300),"expected_epoch":epoch}),
        &[],
        lock.clone(),
    );
    add(
        "unlock_port",
        "Release this session's write lock.",
        json!({"expected_epoch":epoch}),
        &[],
        lock,
    );
    add(
        "close_port",
        "Close the physical port for all clients only if idle.",
        json!({"expected_epoch":epoch}),
        &[],
        object(json!({"closed":string})),
    );
    let mut waited = optional(outcome, json!({"writes_observed":count}));
    waited["required"]
        .as_array_mut()
        .unwrap()
        .push(json!("writes_observed"));
    add(
        "wait_for",
        "Watch without writing. By default only new RX after this request is considered.",
        extend(wait, json!({"cursor":nullable})),
        &[],
        waited,
    );
    let steps = json!({"type":"array","minItems":1,"maxItems":64,"items":{"type":"object","additionalProperties":false,
        "properties":{"dtr":flag,"rts":flag,"hold_ms":{"type":"integer","minimum":10,"maximum":2000}},
        "required":["hold_ms"],"anyOf":[{"required":["dtr"]},{"required":["rts"]}]}});
    add("control_lines","Drive modem lines or apply reset pulses. Verify board wiring first. RTS is unavailable under RTS/CTS.",
        json!({"dtr":flag,"rts":flag,"preset":{"type":"string","enum":["esp32_reset","esp32_bootloader","stm32_reset","dtr_reset","rts_reset"]},"steps":steps,"expected_epoch":epoch}),&[],
        object(json!({"port":string,"dtr":flag,"rts":flag,"boot_id":count,"cursor_end":string})));
    add(
        "send_break",
        "Assert UART BREAK for a bounded interval. The target may reset or enter a debug mode.",
        json!({"duration_ms":range(50,2000,250),"expected_epoch":epoch}),
        &[],
        object(json!({"port":string,"duration_ms":count,"boot_id":count,"cursor_end":string})),
    );
    add(
        "reconfigure_port",
        "Change serial settings on an idle handle without reopening the session.",
        extend(serial, json!({"expected_epoch":epoch})),
        &[],
        object(json!({"port":string,"previous_config":config,"config":config,"connected":flag})),
    );
    add("suspend_port","Release the physical port for flashing. Keep history, clients and the lock. The timeout only warns.",
        json!({"reason":{"type":"string","minLength":1,"maxLength":128},"timeout_seconds":range(10,3600,300),"expected_epoch":epoch}),
        &["reason"],object(json!({"port":string,"suspended":{"const":true},"hwid":nullable,"cursor_end":string,"expires_at_ms":count})));
    add(
        "resume_port",
        "Reopen a suspended port and verify its hardware identity before attaching.",
        json!({"verify_hwid":yes,"expected_epoch":epoch}),
        &[],
        object(
            json!({"port":string,"suspended":{"const":false},"connected":{"const":true},"hwid":nullable,"cursor_end":string}),
        ),
    );
    let capture = json!({"type":"string","pattern":"^[0-9]{8}-[0-9]{6}-[a-f0-9]{32}$"});
    add(
        "read_capture",
        "Page through saved bytes by capture ID. Set include_base64 for lossless binary reads.",
        extend(
            decode,
            json!({"capture_id":capture,"offset_bytes":{"type":"integer","minimum":0,"default":0},"max_bytes":range(1,65536,16384)}),
        ),
        &["capture_id"],
        optional(
            object(
                json!({"port":string,"capture_id":capture,"offset_bytes":count,"next_offset_bytes":count,"total_bytes":count,"has_more":flag,"text":string}),
            ),
            json!({"base64":string}),
        ),
    );
    let hit = object(
        json!({"line_number":count,"byte_offset":count,"text":string,"before":array(string.clone()),"after":array(string.clone())}),
    );
    add(
        "search_capture",
        "Search a saved capture with surrounding lines and byte offsets.",
        json!({"capture_id":capture,"keyword":{"type":"string","minLength":1,"maxLength":256},"regex":no,"sensitive":no,"context_lines":range(0,10,2),
            "limit":range(1,200,50),"encoding":encoding,"strip_ansi":yes}),
        &["capture_id", "keyword"],
        object(
            json!({"port":string,"capture_id":capture,"total_matches":count,"truncated":flag,"matches":array(hit)}),
        ),
    );
    add("get_screen_snapshot","Read normalized screen lines and the unterminated prompt. Disable include_tx to see only device output.",
        json!({"lines":range(1,200,50),"include_tx":yes,"strip_ansi":yes,"encoding":encoding}),&[],
        object(json!({"port":string,"connected":flag,"suspended":flag,"boot_id":count,"cursor_end":string,"input_mode":mode,"write_lock":nullable,
            "lines":array(string.clone()),"trailing_line":string})));
    let diff = optional(
        object(json!({"kind":{"enum":["added","removed"]},"text":string})),
        json!({"count":count}),
    );
    add("diff_boots","Compare RX across boot cycles. Defaults to the preceding and current boots, ignoring kernel timestamps.",
        json!({"boot_a":count,"boot_b":count,"ignore_timestamps":yes,"strip_ansi":yes,"max_diffs":range(1,200,80),"encoding":encoding}),&[],
        object(json!({"port":string,"boot_a":count,"boot_b":count,"lines_a":count,"lines_b":count,"new_errors":array(string.clone()),"diffs":array(diff),"truncated":flag})));
    let marker = object(
        json!({"port":string,"seq":count,"boot_id":count,"ts_ms":count,
        "incident_id":nullable,"incident_resource_uri":nullable}),
    );
    let severity = json!({"type":"string","enum":["info","warn","error"],"default":"info"});
    add("add_marker","Bookmark the shared journal without writing serial data. Optionally create an incident resource.",
        json!({"label":{"type":"string","minLength":1,"maxLength":64},"note":{"type":"string","maxLength":512},
        "severity":severity,"create_incident":no}),&["label"],marker.clone());
    add(
        "report_activity",
        "Share a brief status for this session on an open port. It expires automatically. Pass done=true without message or TTL to clear it. Sends no serial input.",
        json!({"message":{"type":"string","minLength":1,"maxLength":160,"description":"What you are doing now and why."},
            "ttl_seconds":range(5,300,60),"done":{"type":"boolean","const":true},"expected_epoch":epoch}),
        &[],
        object(json!({"port":string,"active":flag})),
    );
    let finding = json!({
        "label":{"type":"string","minLength":1,"maxLength":120,"description":"A concise summary of the observation."},
        "note":{"type":"string","minLength":1,"maxLength":1024,"description":"Explain the evidence, impact and any uncertainty."},
        "severity":severity,"expected_epoch":epoch
    });
    let positive = json!({"type":"integer","minimum":1});
    add(
        "annotate_log",
        "Annotate one RX line on an open port. Copy seq, boot_id and a unique excerpt from the same search_history result using UTF-8 and strip_ansi=true. Sends no serial input.",
        extend(finding.clone(), json!({"seq":positive,"boot_id":positive,
            "quote":{"type":"string","minLength":1,"maxLength":240,"description":"A verbatim substring that uniquely identifies the RX line."}})),
        &["seq", "boot_id", "quote", "label"],
        marker.clone(),
    );
    add(
        "report_finding",
        "Save an important finding in the shared journal of an open port. Cite the evidence and distinguish observations from hypotheses. Use annotate_log for a specific RX line. Sends no serial input.",
        finding,
        &["label", "note"],
        marker,
    );
    let mut control = optional(
        object(json!({"op":{"const":"control_lines"}})),
        json!({"dtr":flag,"rts":flag,"preset":{"enum":["esp32_reset","esp32_bootloader","stm32_reset","dtr_reset","rts_reset"]}}),
    );
    control["anyOf"] = json!([{"required":["dtr"]},{"required":["rts"]},{"required":["preset"]}]);
    let step = json!({"type":"object","anyOf":[
        optional(object(json!({"op":{"const":"send"}})), json!({"text":{"type":"string","maxLength":65536},
            "newline":{"enum":["","\r","\n","\r\n"],"default":"\r"},"repeat":range(1,256,1),"delay_ms":range(0,120000,0)})),
        optional(object(json!({"op":{"const":"wait_for"},"pattern":pattern})), json!({"regex":no,"timeout_ms":range(1,120000,3000)})),
        control,
        optional(object(json!({"op":{"const":"send_break"}})),json!({"duration_ms":range(50,2000,250)})),
        object(json!({"op":{"const":"sleep"},"duration_ms":{"type":"integer","minimum":1,"maximum":120000}}))
    ]});
    add("run_sequence","Run ordered serial steps without interleaved writes. Check the target and approval first. Timeout stops remaining steps and cannot undo prior writes. Never retry automatically.",
        extend(write_fields,json!({"steps":{"type":"array","minItems":1,"maxItems":32,"items":step},
            "exclusive":no,"timeout":{"type":"number","minimum":0.1,"maximum":120,"default":15}})),&["steps"],
        object(json!({"port":string,"completed":flag,"steps_run":count,"results":array(json!({"type":"object"})),"cursor_end":string})));
    tools
});
