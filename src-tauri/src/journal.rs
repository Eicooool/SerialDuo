use crate::{config, err, hub, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    hash::{DefaultHasher, Hasher},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{
        mpsc::{self, SyncSender},
        Arc, Mutex,
    },
    thread,
};

const MIB: u64 = 1024 * 1024;
#[derive(Serialize, Deserialize)]
struct Event {
    epoch: String,
    time: DateTime<Utc>,
    kind: String,
    end: u64,
    base64: String,
    source: String,
}

type Health = Arc<Mutex<(u64, Option<String>)>>;
pub struct Journal {
    epoch: String,
    sender: Option<SyncSender<Event>>,
    worker: Option<thread::JoinHandle<()>>,
    health: Health,
}

fn append(dir: &Path, event: &Event, capacity: u64) -> io::Result<()> {
    let path = dir.join("events.jsonl");
    let mut data = serde_json::to_vec(event)?;
    data.push(b'\n');
    let room = capacity
        .checked_sub(data.len() as u64)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "单条记录超过日志容量"))?;
    let mut log = OpenOptions::new()
        .read(true)
        .append(true)
        .create(true)
        .open(&path)?;
    if log.metadata()?.len() <= room {
        return log.write_all(&data);
    }

    let keep = (capacity * 9 / 10).min(room);
    // 从保留区前一个字节开始找换行，避免丢掉恰好从边界开始的完整记录。
    log.seek(SeekFrom::End(-(keep as i64) - 1))?;
    let mut tail = BufReader::with_capacity(256 * 1024, log.take(keep + 1));
    tail.skip_until(b'\n')?;
    config::write_atomic(&path, move |file| {
        io::copy(&mut tail, file)?;
        file.write_all(&data)
    })
}

impl Journal {
    pub fn new(root: &Path, port: &str, epoch: &str, log_capacity_mib: u64) -> Result<Self> {
        let dir = root.join(hub::name(port)?);
        fs::create_dir_all(&dir).map_err(err)?;
        let capacity = log_capacity_mib * MIB;
        let (sender, rx) = mpsc::sync_channel(256);
        let health = Health::default();
        let status = health.clone();
        let worker = thread::Builder::new()
            .spawn(move || {
                for event in rx {
                    if let Err(e) = append(&dir, &event, capacity) {
                        let mut h = status.lock().unwrap();
                        h.0 += 1;
                        h.1 = Some(err(e));
                    }
                }
            })
            .map_err(err)?;
        Ok(Self {
            sender: Some(sender),
            worker: Some(worker),
            epoch: epoch.into(),
            health,
        })
    }
    pub fn record(&self, kind: &str, data: &[u8], end: u64) {
        self.record_tx(kind, data, end, "")
    }
    pub fn record_tx(&self, kind: &str, data: &[u8], end: u64, owner: &str) {
        let event = Event {
            epoch: self.epoch.clone(),
            time: Utc::now(),
            kind: kind.into(),
            base64: STANDARD.encode(data),
            end,
            source: owner.into(),
        };
        if self.sender.as_ref().unwrap().try_send(event).is_err() {
            self.health.lock().unwrap().0 += 1;
        }
    }
    pub fn status(&self) -> (u64, Option<String>) {
        self.health.lock().unwrap().clone()
    }
}

impl Drop for Journal {
    fn drop(&mut self) {
        self.sender.take();
        let _ = self.worker.take().unwrap().join();
    }
}

// 两个文件按时间顺序共用字节偏移。单个接收事件可以包含多行相同时间戳的输出。
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    offset: u64,
    index: usize,
    tag: u64,
}

fn logs(root: &Path, port: &str) -> Result<Vec<(fs::File, u64)>> {
    let dir = root.join(hub::name(port)?);
    let mut files = Vec::new();
    for path in ["previous.jsonl", "events.jsonl"] {
        let file = match fs::File::open(dir.join(path)) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(err(e)),
        };
        let len = file.metadata().map_err(err)?.len();
        files.push((file, len));
    }
    Ok(files)
}

// 保留分包之间的半行和多字节字符，遇到重新打开或缺口时结束当前行。
fn lines(
    files: &mut [(fs::File, u64)],
    start: u64,
    before: Option<Cursor>,
    after: Option<DateTime<Utc>>,
    hex: bool,
    encoding: &str,
    mut emit: impl FnMut(Cursor, DateTime<Utc>, String),
) -> Result<bool> {
    hub::decode(&[], encoding)?;
    let mut partial = Vec::new();
    let mut time = Utc::now();
    let mut cursor = Cursor::default();
    let mut last: Option<(String, u64)> = None;
    let mut gap = false;
    // 从文件中间开始时第一行可能缺少开头，扩大查询窗口后再判断它是否匹配。
    let mut skip = start > 0;
    let mut flush = |buf: &mut Vec<u8>, cursor, time| -> Result<()> {
        if !buf.is_empty() {
            if skip {
                skip = false;
                buf.clear();
                return Ok(());
            }
            let text = if hex {
                const DIGITS: &[u8; 16] = b"0123456789ABCDEF";
                let mut value = String::with_capacity(buf.len() * 3);
                for &byte in buf.iter() {
                    if !value.is_empty() {
                        value.push(' ');
                    }
                    value.push(DIGITS[(byte >> 4) as usize] as char);
                    value.push(DIGITS[(byte & 15) as usize] as char);
                }
                value
            } else {
                hub::decode(buf, encoding)?
            };
            emit(cursor, time, text);
            buf.clear();
        }
        Ok(())
    };
    let mut offset = 0;
    let mut row = Vec::new();
    'files: for (file, len) in files {
        let skip_bytes = start.saturating_sub(offset).min(*len);
        offset += skip_bytes;
        if skip_bytes == *len {
            continue;
        }
        file.seek(SeekFrom::Start(skip_bytes)).map_err(err)?;
        let mut reader = BufReader::new(file.take(*len - skip_bytes));
        if skip_bytes > 0 {
            offset += reader.skip_until(b'\n').map_err(err)? as u64;
        }
        loop {
            row.clear();
            if reader.read_until(b'\n', &mut row).map_err(err)? == 0 {
                break;
            }
            let pos = offset;
            offset += row.len() as u64;
            if before.is_some_and(|c| pos > c.offset) {
                break 'files;
            }
            let Ok(event) = serde_json::from_slice::<Event>(&row) else {
                gap = true;
                continue;
            };
            if event.kind != "rx" || after.is_some_and(|t| event.time <= t) {
                continue;
            }
            let Ok(mut data) = STANDARD.decode(event.base64) else {
                gap = true;
                continue;
            };
            if let Some((epoch, end)) = &last {
                let lost = end.checked_add(data.len() as u64) != Some(event.end);
                if *epoch != event.epoch || lost {
                    gap |= *epoch == event.epoch && lost;
                    flush(&mut partial, cursor, time)?;
                }
            } else if start == 0 && after.is_none() && event.end != data.len() as u64 {
                gap = true;
            }
            last = Some((event.epoch, event.end));
            // 覆盖旧日志后同一文件位置可能对应别的事件，拒绝拼接错页。
            let mut tag = DefaultHasher::new();
            tag.write(&row);
            let tag = tag.finish();
            let stop = before.filter(|c| c.offset == pos);
            if let Some(c) = stop {
                if c.tag != tag || c.index >= data.len() {
                    break 'files;
                }
                data.truncate(c.index);
            }
            for (index, byte) in data.into_iter().enumerate() {
                if partial.is_empty() {
                    time = event.time;
                    cursor = Cursor {
                        offset: pos,
                        index,
                        tag,
                    };
                }
                if !hex && matches!(byte, b'\r' | b'\n') {
                    flush(&mut partial, cursor, time)?;
                } else {
                    partial.push(byte);
                    if hex && partial.len() == 16 {
                        flush(&mut partial, cursor, time)?;
                    }
                }
            }
            if stop.is_some() {
                flush(&mut partial, cursor, time)?;
                return Ok(gap);
            }
        }
    }
    if before.is_some() {
        return Err("历史记录已变更，请重新查询。History changed. Search again.".into());
    }
    flush(&mut partial, cursor, time)?;
    Ok(gap)
}

pub fn search(root: &Path, args: &Value) -> Result<Value> {
    let port = hub::name(args["port"].as_str().ok_or("需要串口名")?)?;
    let key = args
        .get("keyword")
        .map_or(Some(""), Value::as_str)
        .filter(|v| v.chars().count() <= 256)
        .ok_or("关键词最多 256 字符")?;
    let limit = args
        .get("limit")
        .map_or(Some(100), Value::as_u64)
        .filter(|n| (1..=500).contains(n))
        .ok_or("limit must be 1..500")?;
    let flag = |name: &str| {
        args.get(name)
            .map_or(Some(false), Value::as_bool)
            .ok_or_else(|| format!("{name} must be a boolean"))
    };
    let source = if flag("regex")? {
        key.to_owned()
    } else {
        regex::escape(key)
    };
    let pattern = regex::RegexBuilder::new(&source)
        .case_insensitive(!flag("sensitive")?)
        .build()
        .map_err(err)?;
    let before = match args.get("before") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|s| s.len() <= 128)
                .and_then(|s| serde_json::from_str::<Cursor>(s).ok())
                .ok_or("Invalid history cursor")?,
        ),
    };
    let after = args["after"]
        .as_str()
        .map(str::parse)
        .transpose()
        .map_err(err)?;
    let mut files = logs(root, &port)?;
    let end = before.map_or_else(|| files.iter().map(|(_, len)| len).sum(), |c| c.offset);
    let hex = args["hex_view"] == true;
    // HEX 从每段连续数据的首字节开始分组，必须从头恢复对齐。
    let mut window = if hex { end } else { 64 * 1024 };
    loop {
        let start = end.saturating_sub(window);
        let mut rows = std::collections::VecDeque::new();
        let mut more = false;
        let mut size = 0;
        let gap = lines(
            &mut files,
            start,
            before,
            after,
            hex,
            args["encoding"].as_str().unwrap_or("utf-8"),
            |cursor, time, line| {
                let Some(hit) = pattern.find(&line) else {
                    return;
                };
                let clipped = line.len() > 4096 && line.chars().take(4097).count() > 4096;
                let text = if clipped {
                    let start = line[..hit.start()]
                        .char_indices()
                        .rev()
                        .nth(1900)
                        .map_or(0, |(i, _)| i);
                    line[start..].chars().take(4096).collect()
                } else {
                    line
                };
                let count = text.chars().count();
                size += count;
                rows.push_back((count, cursor, clipped, time, text));
                while rows.len() > limit as usize || size > 65536 {
                    size -= rows.pop_front().unwrap().0;
                    more = true;
                }
            },
        )?;
        if !more && start > 0 {
            window = window.saturating_mul(4);
            continue;
        }
        let before = more.then(|| serde_json::to_string(&rows.front().unwrap().1).unwrap());
        let incomplete = gap || rows.iter().any(|row| row.2);
        let lines: Vec<_> = rows
            .into_iter()
            .map(|(_, _, _, time, text)| json!({"time":time,"text":text}))
            .collect();
        return Ok(json!({"port":port,"lines":lines,"before":before,
        "incomplete":incomplete,"truncated":more || incomplete}));
    }
}

#[cfg(any(feature = "desktop", test))]
pub fn export(root: &Path, port: &str, encoding: &str, path: &Path) -> Result<()> {
    if !path.is_absolute()
        || !matches!(
            path.extension()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase)
                .as_deref(),
            Some("log" | "txt")
        )
    {
        return Err("请选择 .log 或 .txt 文件".into());
    }
    let mut bytes = Vec::new();
    lines(
        &mut logs(root, port)?,
        0,
        None,
        None,
        false,
        encoding,
        |_, _, s| {
            bytes.extend_from_slice(s.as_bytes());
            bytes.extend_from_slice(b"\r\n");
        },
    )?;
    config::write_file(path, &bytes).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_handles_chunks_gaps_clear_and_export() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        {
            let j = Journal::new(root, "COM1", "a", 8).unwrap();
            j.record("rx", &"测试".as_bytes()[..2], 2);
            j.record_tx("tx", b"SECRET", 2, "gui");
        }
        let current = root.join("COM1/events.jsonl");
        fs::rename(&current, current.with_file_name("previous.jsonl")).unwrap();
        {
            let j = Journal::new(root, "COM1", "a", 8).unwrap();
            j.record("rx", &"测试".as_bytes()[2..], 6);
            j.record("rx", b"error", 14);
        }
        let args = json!({"port":"com1"});
        let response = search(root, &args).unwrap();
        assert_eq!(response["lines"][0]["text"], "测试");
        assert_eq!(response["truncated"], true);
        let response = search(root, &json!({"port":"COM1","keyword":"ERROR"})).unwrap();
        assert_eq!(response["lines"][0]["text"], "error");
        let after = search(root, &json!({"port":"COM1","after":Utc::now()})).unwrap();
        assert_eq!(after["lines"], json!([]));
        let file = root.join("rx.log");
        export(root, "COM1", "utf-8", &file).unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), "测试\r\nerror\r\n");
        assert!(search(root, &json!({"port":"../COM1"})).is_err());
    }

    #[test]
    fn pages_split_one_event_without_repeats_when_new_output_arrives() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let data: String = (0..450).map(|i| format!("rx{i}\r\n")).collect();
        Journal::new(root, "COM1", "a", 1).unwrap().record(
            "rx",
            data.as_bytes(),
            data.len() as u64,
        );
        let mut args = json!({"port":"COM1","limit":200,"keyword":"RX"});
        let page = search(root, &args).unwrap();
        assert_eq!(page["lines"][0]["text"], "rx250");
        assert_eq!(page["truncated"], true);
        assert_eq!(page["incomplete"], false);
        args["before"] = page["before"].clone();
        Journal::new(root, "COM1", "b", 1)
            .unwrap()
            .record("rx", b"rx450\n", 6);
        let older = search(root, &args).unwrap();
        assert_eq!(older["lines"][0]["text"], "rx50");
        assert_eq!(older["lines"][199]["text"], "rx249");
        args["before"] = older["before"].clone();
        let first = search(root, &args).unwrap();
        assert_eq!(first["lines"].as_array().unwrap().len(), 50);
        assert_eq!(first["lines"][0]["text"], "rx0");
        assert!(first["before"].is_null());
        assert_eq!(first["truncated"], false);
        fs::write(root.join("COM1/events.jsonl"), b"").unwrap();
        assert!(search(root, &args).is_err());
        for invalid in [json!(0), json!(""), json!("bad cursor")] {
            args["before"] = invalid;
            assert!(search(root, &args).is_err());
        }
    }

    #[test]
    fn search_expands_past_the_tail_and_respects_clear_and_match_options() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let clear = Utc::now();
        let mut event = Event {
            epoch: "a".into(),
            time: clear,
            kind: "rx".into(),
            end: 6,
            base64: STANDARD.encode(b"old00\n"),
            source: String::new(),
        };
        let port = root.join("COM1");
        fs::create_dir(&port).unwrap();
        append(&port, &event, MIB).unwrap();
        event.time += chrono::Duration::seconds(1);
        event.end += 6;
        event.base64 = STANDARD.encode(b"Old01\n");
        append(&port, &event, MIB).unwrap();
        fs::rename(port.join("events.jsonl"), port.join("previous.jsonl")).unwrap();
        let data = "later\n".repeat(600);
        event.base64 = STANDARD.encode(data.as_bytes());
        for _ in 0..20 {
            event.end += data.len() as u64;
            append(&port, &event, MIB).unwrap();
        }
        let mut args = json!({"port":"COM1","keyword":"^old[0-9]+","limit":1});
        assert_eq!(search(root, &args).unwrap()["lines"], json!([]));
        args["regex"] = json!(true);
        let hits = search(root, &args).unwrap();
        assert_eq!(hits["lines"][0]["text"], "Old01");
        args["before"] = hits["before"].clone();
        assert_eq!(search(root, &args).unwrap()["lines"][0]["text"], "old00");
        args["before"] = Value::Null;
        args["after"] = json!(clear);
        assert_eq!(search(root, &args).unwrap()["lines"][0]["text"], "Old01");
        args["sensitive"] = json!(true);
        assert_eq!(search(root, &args).unwrap()["lines"], json!([]));
        args["keyword"] = json!("[");
        assert!(search(root, &args).is_err());
        let mut args = json!({"port":"COM1","limit":500});
        for _ in 0..24 {
            let page = search(root, &args).unwrap();
            assert_eq!(page["lines"].as_array().unwrap().len(), 500);
            assert_eq!(page["incomplete"], false);
            args["before"] = page["before"].clone();
        }
        let first = search(root, &args).unwrap();
        assert_eq!(first["lines"].as_array().unwrap().len(), 2);
        assert!(first["before"].is_null());
        for flag in ["sensitive", "regex"] {
            let mut invalid = json!({"port":"COM1"});
            invalid[flag] = json!(1);
            assert!(search(root, &invalid).is_err());
        }
    }

    #[test]
    fn page_boundaries_respect_character_budget_split_packets_and_hex_alignment() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let data = ("中".repeat(4096) + "\n").repeat(17);
        let j = Journal::new(root, "COM1", "a", 1).unwrap();
        let mut end = 0;
        for chunk in data.as_bytes().chunks(4093) {
            end += chunk.len() as u64;
            j.record("rx", chunk, end);
        }
        drop(j);
        let all = search(root, &json!({"port":"COM1"})).unwrap();
        assert_eq!(all["lines"].as_array().unwrap().len(), 16);
        assert_eq!(all["incomplete"], false);
        let first = search(root, &json!({"port":"COM1","before":all["before"]})).unwrap();
        assert_eq!(first["lines"].as_array().unwrap().len(), 1);
        assert_eq!(first["lines"][0]["text"], "中".repeat(4096));
        let mut hex = json!({"port":"COM1","hex_view":true,"limit":1});
        let last = search(root, &hex).unwrap();
        assert_eq!(last["lines"][0]["text"], "0A");
        hex["before"] = last["before"].clone();
        let prev = search(root, &hex).unwrap();
        assert_eq!(
            prev["lines"][0]["text"],
            "AD E4 B8 AD E4 B8 AD E4 B8 AD E4 B8 AD E4 B8 AD"
        );
    }

    #[test]
    fn reduced_capacity_keeps_recent_whole_events() {
        let dir = tempfile::tempdir().unwrap();
        let j = Journal::new(dir.path(), "COM1", "a", 1).unwrap();
        let path = dir.path().join("COM1/events.jsonl");
        let row = b"1234567\n";
        fs::write(&path, row.repeat(2 * MIB as usize / row.len())).unwrap();
        j.record("open", &[], 0);
        drop(j);

        let bytes = fs::read(path).unwrap();
        let kept = row.repeat(MIB as usize * 9 / 10 / row.len());
        assert!(bytes.starts_with(&kept) && bytes.len() <= MIB as usize);
        let last: Event = serde_json::from_slice(&bytes[kept.len()..]).unwrap();
        assert_eq!(last.kind, "open");
    }

    #[test]
    fn rotation_reserves_room_for_the_new_event() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.jsonl");
        let event = Event {
            epoch: "a".into(),
            time: Utc::now(),
            kind: "open".into(),
            end: 0,
            base64: "".into(),
            source: "".into(),
        };
        let mut row = serde_json::to_vec(&event).unwrap();
        row.push(b'\n');
        let capacity = 2 * row.len() as u64;
        fs::write(&path, [b"old\n".as_slice(), &row].concat()).unwrap();
        append(dir.path(), &event, capacity).unwrap();
        assert_eq!(fs::read(&path).unwrap(), row.repeat(2));
        assert!(append(dir.path(), &event, 1).is_err());
        assert_eq!(fs::read(path).unwrap(), row.repeat(2));
    }
}
