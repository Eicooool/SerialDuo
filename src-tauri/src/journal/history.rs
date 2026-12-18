use super::*;
use crate::{
    config,
    hub::{text, ErrorCode::*},
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{SecondsFormat, Utc};
use regex::{Regex, RegexBuilder};
use serde_json::json;
use std::{
    io::{BufRead, BufReader},
    sync::LazyLock,
};

const MAX_ROW: usize = 256 * 1024;
const WRAP: usize = 16384;

pub fn strip_ansi(s: &str) -> String {
    static ESC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\|$)|[ -/]*[0-~])")
            .unwrap()
    });
    ESC.replace_all(s, "").into_owned()
}
pub fn matcher(args: &Value) -> Result<Regex> {
    let q = text(args, "keyword", Some(""))?;
    let expression = if args["regex"] == true {
        q.to_owned()
    } else {
        regex::escape(q)
    };
    RegexBuilder::new(&expression)
        .case_insensitive(args["sensitive"] != true)
        .build()
        .map_err(|e| ErrorPayload::invalid("keyword", e))
}
fn bound(args: &Value, key: &str) -> Result<Option<i64>> {
    if args[key].is_null() {
        return Ok(None);
    }
    time_ms(&args[key])
        .map(Some)
        .ok_or_else(|| ErrorPayload::invalid(key, "expected RFC3339 or Unix milliseconds"))
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    s: i64,
    o: u64,
    i: usize,
    t: u64,
}
impl Cursor {
    fn parse(args: &Value) -> Result<Option<Self>> {
        if args["before"].is_null() {
            return Ok(None);
        }
        let cursor = args["before"]
            .as_str()
            .and_then(|s| s.strip_prefix("v2:"))
            .filter(|s| s.len() < 256)
            .and_then(|s| URL_SAFE_NO_PAD.decode(s).ok())
            .and_then(|b| serde_json::from_slice::<Self>(&b).ok())
            .filter(|c| c.s >= -1 && c.i <= MAX_ROW);
        cursor.map(Some).ok_or_else(|| {
            InvalidCursor.error(
                "Invalid history cursor",
                json!({"port":args["port"],"cursor":args["before"]}),
            )
        })
    }
    fn token(self) -> String {
        format!(
            "v2:{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&self).unwrap())
        )
    }
}
fn tag(row: &[u8]) -> u64 {
    row.iter().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x100000001b3)
    })
}

struct Segment {
    id: i64,
    file: File,
    len: u64,
}
fn files(root: &Path, port: &str) -> Result<Vec<Segment>> {
    let dir = root.join(hub::name(port)?);
    for path in [&dir, &dir.join("segments")] {
        if fs::symlink_metadata(path).is_ok_and(|m| !m.is_dir() || hub::reparse(&m)) {
            return Err(io::Error::other("Unsafe journal directory").into());
        }
    }
    let mut paths = vec![
        (-1, dir.join("previous.jsonl")),
        (0, dir.join("events.jsonl")),
    ];
    let folder = dir.join("segments");
    for (seq, _) in segments(&folder)? {
        paths.push((seq as i64, segment(&folder, seq)));
    }
    let mut files = Vec::new();
    for (id, path) in paths {
        match open_shared(&path, false) {
            Ok(file) => {
                let len = file.metadata()?.len();
                files.push(Segment { id, file, len });
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 303)) && !path.exists() => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(files)
}

// Keep only the row crossing a block boundary when scanning backwards.
fn backwards(
    file: &mut File,
    mut end: u64,
    mut visit: impl FnMut(u64, &[u8]) -> Result<bool>,
) -> Result<bool> {
    let mut tail = Vec::new();
    let mut buf = vec![0u8; 65536];
    while end > 0 {
        let n = buf.len().min(end as usize);
        end -= n as u64;
        file.seek(SeekFrom::Start(end))?;
        file.read_exact(&mut buf[..n])?;
        let mut stop = n;
        for i in (0..n).rev().filter(|i| buf[*i] == b'\n') {
            let piece = &buf[i + 1..stop];
            if tail.is_empty() {
                if !piece.is_empty() && !visit(end + i as u64 + 1, piece)? {
                    return Ok(false);
                }
            } else {
                if tail.len() < MAX_ROW {
                    tail.splice(..0, piece.iter().copied());
                }
                if !visit(end + i as u64 + 1, &tail)? {
                    return Ok(false);
                }
                tail.clear();
            }
            stop = i;
        }
        if tail.len() < MAX_ROW {
            tail.splice(..0, buf[..stop].iter().copied());
        }
    }
    if !tail.is_empty() {
        return visit(0, &tail);
    }
    Ok(true)
}

fn records(
    root: &Path,
    port: &str,
    reverse: bool,
    before: Option<Cursor>,
    mut visit: impl FnMut(Cursor, &JournalEvent, &[u8]) -> Result<bool>,
) -> Result<bool> {
    let mut files = files(root, port)?;
    let changed = || HistoryChanged.error("The history segment has changed", json!({"port":port}));
    if reverse {
        files.reverse();
    }
    let mut gap = false;
    let mut found = before.is_none();
    for Segment {
        id,
        mut file,
        mut len,
    } in files
    {
        if let Some(c) = before {
            if id > c.s {
                continue;
            }
            if !found {
                if id != c.s || c.o >= len {
                    return Err(changed());
                }
                file.seek(SeekFrom::Start(c.o))?;
                let mut row = Vec::new();
                BufReader::new((&mut file).take(MAX_ROW as u64)).read_until(b'\n', &mut row)?;
                if row.last() == Some(&b'\n') {
                    row.pop();
                }
                if tag(&row) != c.t {
                    return Err(changed());
                }
                len = c.o + row.len() as u64;
                found = true;
            }
        }
        let mut row = |offset: u64, line: &[u8]| -> Result<bool> {
            let Ok(event) = serde_json::from_slice::<JournalEvent>(line) else {
                gap = true;
                return Ok(true);
            };
            let Ok(mut bytes) = STANDARD.decode(&event.base64) else {
                gap = true;
                return Ok(true);
            };
            if let Some(c) = before.filter(|c| c.s == id && c.o == offset) {
                if c.i >= bytes.len().max(1) {
                    return Err(changed());
                }
                if c.i == 0 {
                    return Ok(true);
                }
                let removed = bytes.len() - c.i;
                bytes.truncate(c.i);
                let mut e = event;
                e.stream_end = e.stream_end.saturating_sub(removed as u64);
                return visit(
                    Cursor {
                        s: id,
                        o: offset,
                        i: 0,
                        t: c.t,
                    },
                    &e,
                    &bytes,
                );
            }
            visit(
                Cursor {
                    s: id,
                    o: offset,
                    i: 0,
                    t: if reverse { tag(line) } else { 0 },
                },
                &event,
                &bytes,
            )
        };
        if reverse {
            if !backwards(&mut file, len, &mut row)? {
                break;
            }
        } else {
            let mut reader = BufReader::with_capacity(65536, file.take(len));
            let mut buf = Vec::new();
            let mut offset = 0;
            while offset < len {
                buf.clear();
                let n = (&mut reader)
                    .take(MAX_ROW as u64)
                    .read_until(b'\n', &mut buf)?;
                if n == 0 {
                    break;
                }
                if n == MAX_ROW && !buf.ends_with(b"\n") {
                    offset += (n + reader.skip_until(b'\n')?) as u64;
                    if !row(offset, b"")? {
                        return Ok(true);
                    }
                    continue;
                }
                if !row(offset, &buf)? {
                    return Ok(gap);
                }
                offset += n as u64;
            }
        }
    }
    if !found {
        return Err(changed());
    }
    Ok(gap)
}

fn row_value(e: &JournalEvent, text: String, wrapped: bool) -> Value {
    json!({"seq":e.seq,"boot_id":e.boot_id,"time":DateTime::<Utc>::from_timestamp_millis(e.ts_ms)
        .unwrap_or_default().to_rfc3339_opts(SecondsFormat::Millis,true),"ts_ms":e.ts_ms,"kind":e.kind,
        "source":e.source,"client_name":e.client_name,"text":text,"soft_wrapped":wrapped,"meta":e.meta})
}

fn scan(
    root: &Path,
    args: &Value,
    reverse: bool,
    mut emit: impl FnMut(Cursor, Value) -> Result<bool>,
) -> Result<bool> {
    let port = text(args, "port", None)?;
    let encoding = text(args, "encoding", Some("utf-8"))?;
    hub::decode(&[], encoding)?;
    let after = bound(args, "after")?;
    let until = bound(args, "before_time")?;
    let kinds = if let Some(k) = args.get("kinds") {
        k.clone()
    } else {
        json!(["rx"])
    };
    let all = kinds == json!(["all"]);
    let kinds = if all {
        Vec::new()
    } else {
        serde_json::from_value::<Vec<EventKind>>(kinds)?
    };
    let source = args["source"].as_str();
    let hex = args["hex_view"] == true;
    let clean = args["strip_ansi"] != false;
    let query = matcher(args)?;
    let mut partial = Vec::with_capacity(WRAP);
    let mut first = Cursor::default();
    let mut origin = None;
    let mut last: Option<(String, u64, u32)> = None;
    let mut incomplete = false;
    let flush = |emit: &mut dyn FnMut(Cursor, Value) -> Result<bool>,
                 buf: &mut Vec<u8>,
                 start: Cursor,
                 event: Option<&JournalEvent>,
                 wrapped: bool|
     -> Result<bool> {
        if buf.is_empty() {
            return Ok(true);
        }
        if reverse {
            buf.reverse();
        }
        let value = if hex {
            buf.iter()
                .map(|b| format!("{b:02X}"))
                .collect::<Vec<_>>()
                .join(" ")
        } else {
            hub::decode(buf, encoding)?
        };
        buf.clear();
        let text = if clean { strip_ansi(&value) } else { value };
        if !query.is_match(&text) {
            return Ok(true);
        }
        emit(start, row_value(event.unwrap(), text, wrapped))
    };
    let bad = records(
        root,
        port,
        reverse,
        Cursor::parse(args)?,
        |cursor, e, data| {
            if (!all && !kinds.contains(&e.kind))
                || args["boot_id"]
                    .as_u64()
                    .is_some_and(|b| u64::from(e.boot_id) != b)
                || after.is_some_and(|t| e.ts_ms <= t)
                || until.is_some_and(|t| e.ts_ms >= t)
                || source.is_some_and(|s| {
                    if s.ends_with(':') {
                        !e.source.starts_with(s)
                    } else {
                        e.source != s
                    }
                })
            {
                return Ok(true);
            }
            let start = e.stream_end.saturating_sub(data.len() as u64);
            if let Some((epoch, end, boot)) = &last {
                let lost = *end != if reverse { e.stream_end } else { start };
                if *epoch != e.epoch || *boot != e.boot_id || lost || e.kind != EventKind::Rx {
                    incomplete |= *epoch == e.epoch && lost && e.kind == EventKind::Rx;
                    if !flush(&mut emit, &mut partial, first, origin.as_ref(), false)? {
                        return Ok(false);
                    }
                }
            }
            if e.kind != EventKind::Rx {
                last = None;
                let value = if data.is_empty() {
                    e.meta.as_ref().map(|m| m.to_string()).unwrap_or_default()
                } else {
                    hub::decode(data, encoding)?
                };
                let text = if clean { strip_ansi(&value) } else { value };
                return if query.is_match(&text) {
                    emit(cursor, row_value(e, text, false))
                } else {
                    Ok(true)
                };
            }
            last = Some((
                e.epoch.clone(),
                if reverse { start } else { e.stream_end },
                e.boot_id,
            ));
            let mut new_event = true;
            for j in 0..data.len() {
                let i = if reverse { data.len() - 1 - j } else { j };
                let b = data[i];
                let separator = !hex && matches!(b, b'\r' | b'\n');
                // Reserve enough space for the next UTF-8 scalar, even across records.
                let wrap = !hex
                    && (partial.len() >= WRAP
                        || (encoding == "utf-8"
                            && partial.len() > WRAP - 4
                            && if reverse {
                                b & 0xc0 == 0x80 && partial.last().is_some_and(|v| v & 0xc0 != 0x80)
                            } else {
                                partial.len() + b.leading_ones() as usize > WRAP && b >= 0xc0
                            }));
                let boundary = hex && (start + i as u64 + u64::from(reverse)).is_multiple_of(16);
                if separator || wrap || boundary {
                    if !flush(
                        &mut emit,
                        &mut partial,
                        first,
                        origin.as_ref(),
                        wrap && !separator,
                    )? {
                        return Ok(false);
                    }
                    if separator {
                        continue;
                    }
                }
                if partial.is_empty() || reverse {
                    first = Cursor { i, ..cursor };
                    if new_event || origin.is_none() {
                        let mut meta = e.clone();
                        meta.base64.clear();
                        origin = Some(meta);
                        new_event = false;
                    }
                }
                partial.push(b);
            }
            Ok(true)
        },
    )?;
    flush(&mut emit, &mut partial, first, origin.as_ref(), false)?;
    Ok(incomplete || bad)
}

pub fn visit(
    root: &Path,
    args: &Value,
    reverse: bool,
    mut emit: impl FnMut(Value) -> Result<bool>,
) -> Result<bool> {
    scan(root, args, reverse, |_, line| emit(line))
}

pub fn search(root: &Path, args: &Value) -> Result<Value> {
    let limit = args
        .get("limit")
        .map_or(Some(100), Value::as_u64)
        .filter(|n| (1..=500).contains(n))
        .ok_or("limit must be 1..500")? as usize;
    let mut rows = Vec::new();
    let mut remaining = 65536usize;
    let mut before = None;
    let mut more = false;
    let mut clipped = false;
    let incomplete = scan(root, args, true, |cursor, mut value| {
        let s = value["text"].as_str().unwrap();
        let count = s.chars().count();
        if rows.len() >= limit || count > remaining && !rows.is_empty() {
            more = true;
            return Ok(false);
        }
        if count > remaining {
            value["text"] = json!(s.chars().take(remaining).collect::<String>());
            clipped = true;
        }
        remaining = remaining.saturating_sub(count);
        rows.push(value);
        before = Some(cursor);
        Ok(true)
    })? || clipped;
    rows.reverse();
    Ok(
        json!({"port":args["port"],"lines":rows,"before":before.filter(|_|more).map(Cursor::token),
        "incomplete":incomplete,"truncated":more||incomplete}),
    )
}

pub fn export_log(root: &Path, args: &Value) -> Result<Value> {
    let port = hub::name(text(args, "port", None)?)?;
    let path = Path::new(text(args, "destination", None)?);
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let format = text(args, "format", Some(&ext))?;
    if !path.is_absolute()
        || !matches!(format, "txt" | "log" | "md" | "jsonl")
        || !matches!(ext.as_str(), "txt" | "log" | "md" | "jsonl")
    {
        return Err("Select an absolute .txt, .log, .md or .jsonl destination".into());
    }
    if let (Ok(parent), Ok(logs)) = (path.parent().unwrap().canonicalize(), root.canonicalize()) {
        if parent
            .strip_prefix(&logs)
            .ok()
            .and_then(|p| p.iter().next())
            .is_some_and(|p| hub::name(&p.to_string_lossy()).is_ok())
        {
            return Err("Cannot overwrite managed port data".into());
        }
    }
    let mut query = args.clone();
    query["port"] = json!(port);
    let mut kinds = vec![EventKind::Rx];
    if args["include_tx"] != false {
        kinds.extend([EventKind::Tx, EventKind::TxError]);
    }
    if args["include_lifecycle"] == true {
        kinds.extend([
            EventKind::Open,
            EventKind::Close,
            EventKind::Disconnect,
            EventKind::Boot,
            EventKind::Resume,
            EventKind::Suspend,
            EventKind::ConfigChange,
            EventKind::LockChange,
            EventKind::Marker,
            EventKind::SecurityReject,
        ]);
    }
    query["kinds"] = json!(kinds);
    let mut count = 0;
    let mut incomplete = false;
    config::write_atomic(path, |file| {
        let mut writer = BufWriter::with_capacity(65536, file);
        if format == "md" {
            writeln!(writer, "# {port}\n\n```text")?;
        }
        incomplete = scan(root, &query, false, |_, v| {
            if format == "jsonl" {
                serde_json::to_writer(&mut writer, &v)?;
                writeln!(writer)?;
            } else {
                if args["include_timestamps"] != false {
                    write!(writer, "[{}] ", v["time"].as_str().unwrap())?;
                }
                if v["kind"] != "rx" {
                    write!(
                        writer,
                        "[{} {}] ",
                        v["kind"].as_str().unwrap(),
                        v["source"].as_str().unwrap()
                    )?;
                }
                write!(writer, "{}\r\n", v["text"].as_str().unwrap())?;
            }
            count += 1;
            Ok(true)
        })
        .map_err(|e| io::Error::other(e.to_string()))?;
        if format == "md" {
            writeln!(writer, "```")?;
        }
        writer.flush()
    })?;
    Ok(json!({"port":port,"destination":path,"lines":count,"incomplete":incomplete}))
}

#[cfg(test)]
pub(super) fn test_records(root: &Path, mut check: impl FnMut(&JournalEvent, &[u8])) {
    records(root, "COM1", false, None, |_, e, b| {
        check(e, b);
        Ok(true)
    })
    .unwrap();
}
