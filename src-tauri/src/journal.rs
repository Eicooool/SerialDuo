use crate::{config::write_file, err, hub, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Local, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::Path,
    sync::{
        mpsc::{self, SyncSender},
        Arc, Mutex,
    },
    thread,
};

const MIB: usize = 1024 * 1024;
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

fn append(dir: &Path, event: &Event, daily: bool) -> std::io::Result<()> {
    let path = dir.join("events.jsonl");
    let mut data = serde_json::to_vec(event)?;
    data.push(b'\n');
    if let Ok(meta) = path.metadata() {
        if daily
            && DateTime::<Local>::from(meta.modified()?).date_naive()
                != event.time.with_timezone(&Local).date_naive()
        {
            fs::rename(&path, dir.join("previous.jsonl"))?;
        } else if meta.len() + data.len() as u64 > 8 * MIB as u64 {
            let old = fs::read(&path)?;
            let tail = &old[old.len().saturating_sub(7 * MIB)..];
            if let Some(i) = tail.iter().position(|c| *c == b'\n') {
                return write_file(&path, &[&tail[i + 1..], &data].concat());
            }
            return write_file(&path, &data);
        }
    }
    OpenOptions::new()
        .append(true)
        .create(true)
        .open(path)?
        .write_all(&data)
}

impl Journal {
    pub fn new(root: &Path, port: &str, epoch: &str, daily: bool) -> Result<Self> {
        let dir = root.join(hub::name(port)?);
        fs::create_dir_all(&dir).map_err(err)?;
        let (sender, rx) = mpsc::sync_channel(256);
        let health = Health::default();
        let status = health.clone();
        let worker = thread::Builder::new()
            .spawn(move || {
                for event in rx {
                    if let Err(e) = append(&dir, &event, daily) {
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

// 保留分包之间的半行和多字节字符，遇到重新打开或缺口时结束当前行。
fn lines(
    root: &Path,
    port: &str,
    after: Option<DateTime<Utc>>,
    hex: bool,
    encoding: &str,
    mut emit: impl FnMut(DateTime<Utc>, String),
) -> Result<bool> {
    let dir = root.join(hub::name(port)?);
    hub::decode(&[], encoding)?;
    let mut partial = Vec::new();
    let mut time = Utc::now();
    let mut last: Option<(String, u64)> = None;
    let mut gap = false;
    let mut flush = |buf: &mut Vec<u8>, time| -> Result<()> {
        if !buf.is_empty() {
            let text = if hex {
                buf.iter()
                    .map(|c| format!("{c:02X}"))
                    .collect::<Vec<_>>()
                    .join(" ")
            } else {
                hub::decode(buf, encoding)?
            };
            emit(time, text);
            buf.clear();
        }
        Ok(())
    };
    for path in ["previous.jsonl", "events.jsonl"] {
        let file = match fs::File::open(dir.join(path)) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(err(e)),
        };
        for row in BufReader::new(file).split(b'\n') {
            let Ok(event) = serde_json::from_slice::<Event>(&row.map_err(err)?) else {
                gap = true;
                continue;
            };
            if event.kind != "rx" || after.is_some_and(|t| event.time <= t) {
                continue;
            }
            let Ok(data) = STANDARD.decode(event.base64) else {
                gap = true;
                continue;
            };
            if let Some((epoch, end)) = &last {
                let lost = end.checked_add(data.len() as u64) != Some(event.end);
                if *epoch != event.epoch || lost {
                    gap |= *epoch == event.epoch && lost;
                    flush(&mut partial, time)?;
                }
            } else if after.is_none() && event.end != data.len() as u64 {
                gap = true;
            }
            last = Some((event.epoch, event.end));
            for byte in data {
                if partial.is_empty() {
                    time = event.time;
                }
                if !hex && matches!(byte, b'\r' | b'\n') {
                    flush(&mut partial, time)?;
                } else {
                    partial.push(byte);
                    if hex && partial.len() == 16 {
                        flush(&mut partial, time)?;
                    }
                }
            }
        }
    }
    flush(&mut partial, time)?;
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
    let pattern = regex::RegexBuilder::new(&regex::escape(key))
        .case_insensitive(true)
        .build()
        .map_err(err)?;
    let after = args["after"]
        .as_str()
        .map(str::parse)
        .transpose()
        .map_err(err)?;
    let mut rows = std::collections::VecDeque::new();
    let mut truncated = false;
    let mut size = 0;
    let gap = lines(
        root,
        &port,
        after,
        args["hex_view"] == true,
        args["encoding"].as_str().unwrap_or("utf-8"),
        |time, line| {
            let Some(hit) = pattern.find(&line) else {
                return;
            };
            let start = if line.chars().take(4097).count() > 4096 {
                truncated = true;
                line[..hit.start()]
                    .char_indices()
                    .rev()
                    .nth(1900)
                    .map_or(0, |(i, _)| i)
            } else {
                0
            };
            let text: String = line[start..].chars().take(4096).collect();
            let count = text.chars().count();
            size += count;
            rows.push_back((count, json!({"time":time,"text":text})));
            while rows.len() > limit as usize || size > 65536 {
                size -= rows.pop_front().unwrap().0;
                truncated = true;
            }
        },
    )?;
    Ok(
        json!({"port":port,"lines":rows.into_iter().map(|(_,row)|row).collect::<Vec<_>>(),"truncated":truncated||gap}),
    )
}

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
    lines(root, port, None, false, encoding, |_, s| {
        bytes.extend_from_slice(s.as_bytes());
        bytes.extend_from_slice(b"\r\n");
    })?;
    write_file(path, &bytes).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_handles_chunks_gaps_clear_and_export() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        {
            let j = Journal::new(root, "COM1", "a", false).unwrap();
            j.record("rx", &"测试".as_bytes()[..2], 2);
            j.record_tx("tx", b"SECRET", 2, "gui");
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
    fn daily_rotation_keeps_only_last_record_day() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("events.jsonl");
        let last = dir.path().join("previous.jsonl");
        fs::write(&current, b"yesterday\n").unwrap();
        fs::write(&last, b"older\n").unwrap();
        let yesterday = std::time::SystemTime::now() - std::time::Duration::from_secs(36 * 3600);
        fs::File::options()
            .write(true)
            .open(&current)
            .unwrap()
            .set_modified(yesterday)
            .unwrap();
        let event = Event {
            epoch: "a".into(),
            time: Utc::now(),
            kind: "open".into(),
            end: 0,
            base64: "".into(),
            source: "".into(),
        };
        append(dir.path(), &event, true).unwrap();
        append(dir.path(), &event, true).unwrap();
        assert_eq!(fs::read_to_string(last).unwrap(), "yesterday\n");
        assert_eq!(fs::read_to_string(current).unwrap().lines().count(), 2);
    }

    #[test]
    fn rotation_keeps_whole_events() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("events.jsonl");
        let line = b"1234567\n";
        fs::write(&path, line.repeat(MIB)).unwrap();
        let event = Event {
            epoch: "a".into(),
            time: Utc::now(),
            kind: "open".into(),
            end: 0,
            base64: "".into(),
            source: "".into(),
        };
        append(dir.path(), &event, false).unwrap();
        let bytes = fs::read(path).unwrap();
        assert!(bytes.starts_with(line) && bytes.len() < 8 * MIB);
    }
}
