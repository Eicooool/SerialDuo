use serde_json::{json, Value};
use std::sync::LazyLock;

// Require stable result fields only. Compatible services can add fields such as version_warning.
fn object(properties: Value) -> Value {
    let required = properties.as_object().unwrap().keys().collect::<Vec<_>>();
    json!({"type":"object", "properties":properties, "required":required})
}

fn tool(
    name: &str,
    title: &str,
    description: &str,
    annotations: &Value,
    properties: Value,
    required: &[&str],
    mut output: Value,
) -> Value {
    output["properties"]["version_warning"] = json!({
        "type":"string", "description":"Present when the shared service runs a different compatible version."
    });
    json!({
        "name":name, "title":title, "description":description, "annotations":annotations,
        "inputSchema":{"type":"object", "properties":properties, "required":required, "additionalProperties":false},
        "outputSchema":output
    })
}

pub(super) static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    let query = json!({"readOnlyHint":true, "openWorldHint":false});
    let access = json!({"readOnlyHint":false, "destructiveHint":true, "idempotentHint":true, "openWorldHint":false});
    let hardware = json!({"readOnlyHint":false, "destructiveHint":true, "idempotentHint":false, "openWorldHint":true});

    let string = json!({"type":"string"});
    let nullable = json!({"type":["string","null"]});
    let count = json!({"type":"integer","minimum":0});
    let flag = json!({"type":"boolean"});
    let mode = json!({"type":"string","enum":["shared","locked"]});
    let com = |description: &str| {
        json!({
            "type":"string", "pattern":"^[cC][oO][mM][1-9][0-9]{0,4}$", "description":description
        })
    };
    let port = com("Managed Windows port from list_ports.open, e.g. COM6 (COM1 to COM65535). Verify the device before use.");

    let config = object(json!({
        "baudrate":count, "bytesize":count, "parity":string, "stopbits":{"type":"number"},
        "flow_control":string, "dtr":flag, "rts":flag
    }));
    let owner = json!({"type":["string","null"],"description":"Exclusive writer ID, or null for shared writes."});
    let status = object(json!({
        "port":string, "connected":flag, "error":nullable, "config":config,
        "input_mode":mode, "write_lock":owner,
        "pending_writes":count, "write_in_progress":flag, "active_executions":count, "write_sequence":count,
        "cursor_start":{"type":"string","description":"Oldest byte still in the live buffer."},
        "cursor_end":{"type":"string","description":"Pass to read_output to wait for new bytes."},
        "telnet":string, "terminal_clients":count,
        "clients":{"type":"array","items":object(json!({"id":string,"address":string}))},
        "log_path":string, "journal_dropped_events":count, "journal_error":nullable
    }));
    // Other operations also return a snapshot. Advertise just the fields relevant to each call.
    let lock =
        object(json!({"port":string, "input_mode":mode, "write_lock":owner, "connected":flag}));
    let written = object(json!({
        "port":string, "write_sequence":count,
        "written":{"type":"integer","minimum":1,"maximum":65536,"description":"Bytes accepted by the serial driver."}
    }));
    let managed = json!({
        "port":string, "connected":flag, "config":config, "telnet":string, "write_lock":owner, "cursor_end":string
    });
    let mut inventory = object(json!({
        "available":{"type":"array","items":object(json!({"port":string,"description":string,"hwid":string}))},
        "open":{"type":"array","items":object(managed.clone())}, "mcp_clients":{"type":"array","items":string},
        "instance_id":string, "version":string, "log_directory":string, "default_log_directory":string,
        "daily_logs":flag
    }));
    let mut opened = managed;
    opened["created"] =
        json!({"type":"boolean","description":"True for a new connection, false for reuse."});

    // The 2.2.0 service omits log capacity and history paging fields.
    inventory["properties"]["log_capacity_mib"] =
        json!({"type":"integer","minimum":1,"maximum":128});
    let mut history = object(json!({
        "port":string,
        "lines":{"type":"array","items":object(json!({"time":{"type":"string","format":"date-time"},"text":string}))},
        "truncated":{"type":"boolean","description":"More matches exist or the result is incomplete."}
    }));
    history["properties"]["before"] = json!({"type":["string","null"],"description":"Token for older matches, null on the oldest page."});
    history["properties"]["incomplete"] =
        json!({"type":"boolean","description":"A log gap or a clipped line affects this page."});

    let data = json!({"type":"string","contentEncoding":"base64","description":"Raw received bytes in standard Base64."});
    let outcome = json!({
        "type":"object",
        "required":["outcome","cursor","input_mode","shared_output","warning","additional_writes_observed"],
        "properties":{
            "outcome":{"type":"string","enum":["matched","timeout","disconnected"]},
            "cursor":{"type":"string","description":"Resume read_output after the last chunk, including any bytes past the match."},
            "input_mode":mode, "shared_output":flag, "warning":string,
            "additional_writes_observed":{"type":"integer","minimum":0,"description":"Later write attempts on the shared port during this call."},
            "text":string, "base64":data,
            "bytes_lost":{"type":"integer","minimum":0,"description":"Without capture, missing bytes plus any prefix trimmed from the 64 KiB tail."},
            "received_bytes":count, "rx_gap_bytes":count, "saved_bytes":count, "preview_omitted_bytes":count,
            "capture_path":{"type":["string","null"],"description":"Saved file relative to list_ports.log_directory, or null if no file was saved."},
            "capture_error":nullable,
            "capture_complete":{"type":"boolean","description":"All received bytes returned or saved without gaps, independent of outcome."},
            "preview":object(json!({"head":string,"tail":string}))
        }
    });

    vec![
        tool(
            "list_ports", "List Windows serial ports",
            "List Windows COM devices before opening a port. Returns available devices with hardware IDs, managed ports, MCP clients and log settings. \
             Lists may be empty. This can start the local service without opening hardware. Use port_status to inspect one managed port.",
            &query, json!({}), &[], inventory,
        ),
        tool(
            "open_port", "Open or reuse a serial port",
            "Open a shared Windows COM port after checking list_ports. A new connection starts logging and local Telnet without sending input. \
             DTR/RTS may reset the device. Matching settings reuse the port. Conflicts fail without reconfiguration. \
             Check connected even when created is false.",
            &hardware,
            json!({
                "port":com("Requested Windows port from list_ports.available, e.g. COM6 (COM1 to COM65535). Check its hardware ID first."),
                "baudrate":{"type":"integer","minimum":50,"maximum":4000000,"default":115200,
                    "description":"Device line speed in baud. Match the board explicitly, even if the desktop uses a different default."},
                "bytesize":{"type":"integer","minimum":5,"maximum":8,"default":8,
                    "description":"Data bits per character, excluding parity and stop bits. Use 8 for 8N1."},
                "parity":{"type":"string","enum":["N","E","O","M","S"],"default":"N",
                    "description":"Use N for no parity, E for even, O for odd, M for mark or S for space."},
                "stopbits":{"type":"number","enum":[1,1.5,2],"default":1,
                    "description":"Stop bits per character. The adapter must support this combination with bytesize."},
                "flow_control":{"type":"string","enum":["none","rtscts","xonxoff"],"default":"none",
                    "description":"Choose none, hardware RTS/CTS handshaking or software XON/XOFF to match the device."},
                "rts":{"type":"boolean","default":false,
                    "description":"Assert Request To Send on open. Hardware flow control manages RTS automatically. A transition can reset the board."},
                "dtr":{"type":"boolean","default":false,
                    "description":"Assert Data Terminal Ready on open. A transition can reset or change the boot mode of some boards."}
            }),
            &["port"], object(opened),
        ),
        tool(
            "port_status", "Inspect one managed serial port",
            "Inspect one shared COM port before writing or closing. Returns connection, settings, clients, write lock, queue and cursors \
             without sending or consuming bytes. Unmanaged ports return an error. Use list_ports for discovery or read_output with cursor_end for new data.",
            &query, json!({"port":port}), &["port"], status,
        ),
        tool(
            "read_output", "Read live serial output",
            "Read live serial output from the shared 1 MiB buffer without advancing other readers. Works under a write lock. \
             Continue with cursor while has_more is true. Check bytes_lost for gaps and use base64 across split characters. \
             For saved logs or closed ports, use search_history.",
            &query,
            json!({
                "port":port,
                "cursor":{"type":["string","null"],
                    "description":"Pass the cursor from read_output or execute, or port_status.cursor_end for new bytes only. Omit or pass null for the oldest retained byte. Discard after reopen."},
                "max_bytes":{"type":"integer","minimum":1,"maximum":65536,"default":16384,
                    "description":"Maximum raw bytes per page. A page may end inside a character."},
                "wait_seconds":{"type":"number","minimum":0,"maximum":30,"default":0,
                    "description":"At the live end, wait up to this many seconds for data or disconnection. Zero polls immediately. An empty page is valid."},
                "encoding":{"type":"string","default":"utf-8",
                    "description":"Decoder for text, e.g. utf-8, gb18030 or latin-1. Invalid sequences may become replacement characters. Raw base64 is unchanged."}
            }),
            &["port"],
            object(json!({"port":string, "base64":data, "text":string, "cursor":string,
                "bytes_lost":count, "has_more":flag, "connected":flag, "error":nullable})),
        ),
        tool(
            "search_history", "Search saved serial output",
            "Search saved serial output even after disconnect. Use read_output for live data. The newest page comes first, with lines in UTC chronological order. \
             Follow before until null. Older services omit before and cannot page. Check incomplete for gaps or clipping.",
            &query,
            json!({
                "port":com("Windows port that recorded the log, e.g. COM6 (COM1 to COM65535). It may be offline or reassigned."),
                "keyword":{"type":"string","maxLength":256,"default":"",
                    "description":"Case-insensitive literal substring of received text, e.g. watchdog. Omit or leave empty to browse all lines. Timestamps are excluded."},
                "limit":{"type":"integer","minimum":1,"maximum":500,"default":100,
                    "description":"Maximum matches per page. Each line is capped at 4,096 characters and the page at 65,536 characters."},
                "before":{"type":"string","minLength":1,"maxLength":128,
                    "description":"Omit on the first page. Reuse the returned token unchanged with the same port and keyword. Restart without it if log trimming invalidates the token."}
            }),
            &["port"], history,
        ),
        tool(
            "send", "Write serial text",
            "Write text once to an open COM port without adding a newline. Use send_bytes for binary data or execute to await a reply. \
             Another session's lock rejects the write. Returns the byte count and write_sequence after the driver accepts the data. \
             Failure may leave partial input. Never retry automatically.",
            &hardware,
            json!({
                "port":port,
                "text":{"type":"string","minLength":1,"maxLength":65536,
                    "description":"Exact text to transmit, 1 to 65,536 encoded bytes. Include a line ending only if intended. Enter can execute pending input."},
                "encoding":{"type":"string","default":"utf-8",
                    "description":"Device character set, e.g. utf-8, ascii, latin-1 or gb18030. Unrepresentable text fails before writing."}
            }),
            &["port","text"], written.clone(),
        ),
        tool(
            "send_bytes", "Write raw serial bytes",
            "Decode Base64 and write the raw bytes once to an open COM port without appending a newline. Use send for text. \
             Another session's lock rejects the write. Returns the byte count and write_sequence without waiting for a reply. \
             Failure may leave a partial write. Never retry automatically.",
            &hardware,
            json!({
                "port":port,
                "base64_data":{"type":"string","contentEncoding":"base64","minLength":4,"maxLength":87384,
                    "description":"Standard Base64 with required padding and no whitespace. Decoded length must be 1 to 65,536 bytes. AAE= represents the two bytes 00 01."}
            }),
            &["port","base64_data"], written,
        ),
        tool(
            "execute", "Write a serial command and wait for a match",
            "Send a serial command and wait for a literal marker. Returns outcome and shared output. Use send to skip waiting. \
             Check port_status for locks and the terminal for unfinished input. Other sessions can trigger a match. \
             Verify success separately. Timeout sends no interrupt. Never retry automatically.",
            &hardware,
            json!({
                "port":port,
                "text":{"type":"string","maxLength":65536,
                    "description":"Command before the suffix. Together with newline it must encode to 1 to 65,536 bytes. An empty command can submit pending input."},
                "expect":{"type":"string","minLength":1,"maxLength":2048,
                    "description":"Case-sensitive literal marker to find in received bytes, e.g. a known prompt. Regex is unsupported. Echo can also match."},
                "newline":{"type":"string","default":"\r","maxLength":65536,
                    "description":"Suffix appended once to text. Defaults to carriage return. Use an empty string for no suffix or \\r\\n for CRLF."},
                "encoding":{"type":"string","default":"utf-8",
                    "description":"Codec for text, newline, expect and the decoded response, e.g. utf-8 or gb18030. Raw capture bytes are unchanged."},
                "timeout":{"type":"number","minimum":0.1,"maximum":120,"default":10,
                    "description":"Seconds to wait after the write. The outcome can be matched, timeout or disconnected. Output may still be returned in all three cases."},
                "capture":{"type":"boolean","default":false,
                    "description":"False returns the last 64 KiB. True returns up to 64 KiB inline and saves longer output locally with a preview (128 MiB per file). Check capture_complete and capture_error. Files may contain secrets."}
            }),
            &["port","text","expect"], outcome,
        ),
        tool(
            "lock_port", "Reserve serial writes for this session",
            "Reserve writes on an open COM port for this session. Other sessions can read but their writes are rejected. \
             Competing locks or pending writes cause an error. Repeating your own lock is safe. Returns status with write_lock. \
             Call unlock_port after the sequence. Disconnecting also releases the lock.",
            &access, json!({"port":port}), &["port"], lock.clone(),
        ),
        tool(
            "unlock_port", "Restore shared serial writes",
            "Release this session's write lock after lock_port. The port stays open and rejected writes are never replayed. \
             An unlocked port stays shared. Another owner's lock causes an error. Check write_lock in the returned status. \
             Use port_status to inspect access without changing it.",
            &access, json!({"port":port}), &["port"], lock,
        ),
        tool(
            "close_port", "Close a shared serial port",
            "Close an idle COM port for all sessions and return its name in closed. Confirm everyone is finished and check port_status first. \
             Telnet clients, active execute calls, unfinished writes or another owner's lock prevent closure. \
             Use unlock_port to share writes without disconnecting.",
            &hardware, json!({"port":port}), &["port"], object(json!({"closed":string})),
        ),
    ]
});
