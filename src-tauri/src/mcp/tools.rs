use crate::config::serial_schema;
use serde_json::{json, Value};
use std::sync::LazyLock;

fn object(properties: Value) -> Value {
    let required = properties.as_object().unwrap().keys().collect::<Vec<_>>();
    json!({"type":"object","properties":properties,"required":required})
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
    let client = object(json!({"id":string,"role":string,"name":string}));
    let mut error = object(
        json!({"code":string,"message":string,"retryable":flag,"details":{"type":"object"}}),
    );
    error["type"] = json!(["object", "null"]);
    let active = object(
        json!({"exec_id":string,"owner":string,"client_name":string,"command_preview":string,"started_at_ms":count}),
    );
    let managed = json!({"port":string,"connected":flag,"suspended":flag,"epoch":string,"config":config,"profile_alias":nullable,
        "permission_policy":policy,"telnet":nullable,"raw_tcp":nullable,"cursor_end":string});
    let status = object(extend(
        managed.clone(),
        json!({"error":error,"profile_id":nullable,"boot_id":count,"suspend_reason":nullable,
        "input_mode":mode,"write_lock":nullable,"write_lock_name":nullable,"write_lock_expires_at_ms":maybe_int,
        "cursor_start":string,"rx_bytes":count,"tx_bytes":count,"write_sequence":count,"pending_writes":count,
        "write_in_progress":flag,"active_executions":array(active),"terminal_clients":count,"clients":array(client.clone()),
        "log_path":string,"journal_dropped_events":count,"journal_error":error,"recent_alerts":object(json!({"errors":count,"warnings":count,"reboots":count}))}),
    ));
    let inventory = object(
        json!({"protocol":{"const":2},"instance_id":string,"version":string,"log_directory":string,
        "default_log_directory":string,"log_capacity_mib":count,"open":array(status.clone()),"mcp_clients":array(client),
        "available":array(object(json!({"port":string,"description":string,"hwid":string})))}),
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
        json!({"base64":string}),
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
            "evicted_captures":array(string.clone()),"preview":object(json!({"head":string,"tail":string}))}),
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
            required.push("port");
        }
        for (key, field) in properties.as_object_mut().unwrap() {
            if field.get("description").is_none() {
                field["description"] = json!(key.replace('_', " "));
            }
        }
        output["properties"]["version_warning"] = string.clone();
        tools.push(json!({"name":name,"title":name.replace('_'," "),"description":description,
            "annotations":{"readOnlyHint":read_only,"destructiveHint":!read_only && name!="add_marker",
                "idempotentHint":read_only || matches!(name,"lock_port"|"unlock_port"),"openWorldHint":!read_only},
            "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false},"outputSchema":output}));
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
            serial,
            json!({"hwid":string,"profile":string,"apply_profile":yes,"permission_policy":policy,
            "telnet_mode":{"enum":["disabled","read_only","shared"]},"raw_tcp":flag}),
        ),
        &[],
        object(extend(managed, json!({"created":flag}))),
    );
    add(
        "port_status",
        "Inspect hardware settings, client identities, locks and live cursors.",
        json!({}),
        &[],
        status,
    );
    add("read_output","Read a live buffer page. Continue with cursor, check bytes_lost, and request Base64 for exact bytes.",
        extend(decode.clone(),json!({"cursor":nullable,"max_bytes":range(1,65536,16384),"wait_seconds":{"type":"number","minimum":0,"maximum":30,"default":0},
            "idle_ms":range(0,5000,0),"align_utf8":yes,"include_spans":no})),&[],read);
    add(
        "search_history",
        "Search saved logs, including closed ports. Pass before unchanged for older pages.",
        search,
        &[],
        history,
    );
    add("send","Write text and optional line ending once. Enter can execute pending input. Never retry uncertain writes.",
        json!({"text":{"type":"string","maxLength":65536,"default":""},"newline":{"enum":["","\r","\n","\r\n"],"default":""},"encoding":encoding,"expected_epoch":epoch}),&[],written.clone());
    add(
        "send_bytes",
        "Write exact Base64-decoded bytes once. No line ending is added.",
        json!({"base64_data":{"type":"string","minLength":4,"maxLength":87384,"contentEncoding":"base64"},"expected_epoch":epoch}),
        &["base64_data"],
        written,
    );
    add("execute","Write once and watch shared RX. A match does not prove execution. Never retry automatically.",
        extend(decode,json!({"text":{"type":"string","maxLength":65536},"newline":{"enum":["","\r","\n","\r\n"],"default":"\r"},
            "expect":{"type":"string","minLength":1,"maxLength":2048},"timeout":{"type":"number","minimum":0.1,"maximum":120,"default":10},
            "capture":no,"expected_epoch":epoch})),&["text","expect"],outcome);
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
    tools
});
