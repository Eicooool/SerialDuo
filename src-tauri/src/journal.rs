mod history;
#[cfg(test)]
mod tests;
use crate::{
    config::LogConfig,
    hub::{self, ErrorPayload, Result},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::DateTime;
pub use history::{export_log, matcher, search, strip_ansi, visit};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{self, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

// On Windows, opening a segment while it is being unlinked can fail with access denied.
#[cfg(windows)]
static SEGMENT_SNAPSHOT: parking_lot::RwLock<()> = parking_lot::RwLock::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    Rx,
    Tx,
    TxError,
    Open,
    Close,
    Disconnect,
    Suspend,
    Resume,
    Boot,
    Marker,
    ConfigChange,
    LockChange,
    SecurityReject,
}

fn timestamp<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<i64, D::Error> {
    let v = Value::deserialize(d)?;
    time_ms(&v).ok_or_else(|| serde::de::Error::custom("Invalid timestamp"))
}
fn time_ms(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| {
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()
            .map(|t| t.timestamp_millis())
    })
}
fn default_v1() -> u8 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JournalEvent {
    #[serde(default = "default_v1")]
    pub v: u8,
    #[serde(default)]
    pub seq: u64,
    pub epoch: String,
    #[serde(default)]
    pub boot_id: u32,
    #[serde(alias = "time", deserialize_with = "timestamp")]
    pub ts_ms: i64,
    pub kind: EventKind,
    #[serde(alias = "end")]
    pub stream_end: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub base64: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

fn segments(dir: &Path) -> io::Result<VecDeque<(u64, u64)>> {
    let mut files = VecDeque::new();
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(files),
        Err(e) => return Err(e),
    };
    for item in entries {
        let entry = item?;
        let name = entry.file_name();
        let Some(n) = name
            .to_str()
            .and_then(|s| s.strip_prefix("seg-")?.strip_suffix(".jsonl"))
            .and_then(|s| s.parse::<u64>().ok())
        else {
            continue;
        };
        if n > 0 && name == format!("seg-{n:010}.jsonl").as_str() && entry.file_type()?.is_file() {
            match entry.metadata() {
                Ok(m) => files.push_back((n, m.len())),
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            }
        }
    }
    files.make_contiguous().sort_unstable();
    Ok(files)
}
fn segment(dir: &Path, n: u64) -> PathBuf {
    dir.join(format!("seg-{n:010}.jsonl"))
}

fn open_shared(path: &Path, append: bool) -> io::Result<File> {
    if fs::symlink_metadata(path).is_ok_and(|m| hub::reparse(&m)) {
        return Err(io::Error::other("Unsafe journal file"));
    }
    let mut options = OpenOptions::new();
    options.read(true).append(append).create(append);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        options
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    if hub::reparse(&file.metadata()?) {
        return Err(io::Error::other("Unsafe journal file"));
    }
    Ok(file)
}

struct Ring {
    dir: PathBuf,
    cfg: LogConfig,
    files: VecDeque<(u64, u64)>,
    pending_deletes: VecDeque<u64>,
    writer: Option<BufWriter<File>>,
    dirty: usize,
    last_flush: Instant,
}
impl Ring {
    fn open(cfg: LogConfig, port: &str) -> io::Result<(Self, u64, u32)> {
        let dir = hub::safe_dir(&cfg.root, port, "segments", true)?;
        let mut files = segments(&dir)?;
        let mut last = None;
        let mut complete = true;
        for &(n, len) in files.iter().rev() {
            if len == 0 {
                continue;
            }
            let mut file = open_shared(&segment(&dir, n), false)?;
            let start = len.saturating_sub(262144);
            file.seek(SeekFrom::Start(start))?;
            let mut tail = Vec::new();
            file.read_to_end(&mut tail)?;
            if Some(n) == files.back().map(|p| p.0) {
                complete = tail.ends_with(b"\n");
            }
            last = tail
                .rsplit(|b| *b == b'\n')
                .find_map(|row| serde_json::from_slice::<JournalEvent>(row).ok());
            if last.is_some() {
                break;
            }
        }
        let (seq, boot) = last.map(|v| (v.seq, v.boot_id)).unwrap_or_default();
        if !complete || files.back().is_none_or(|&(_, size)| size >= cfg.segment) {
            files.push_back((files.back().map_or(1, |p| p.0 + 1), 0));
        }
        let writer = BufWriter::with_capacity(
            65536,
            open_shared(&segment(&dir, files.back().unwrap().0), true)?,
        );
        let mut ring = Self {
            cfg,
            dir,
            files,
            pending_deletes: VecDeque::new(),
            writer: Some(writer),
            dirty: 0,
            last_flush: Instant::now(),
        };
        ring.trim()?;
        Ok((ring, seq, boot))
    }
    fn trim(&mut self) -> io::Result<()> {
        let mut total = self.files.iter().map(|p| p.1).sum::<u64>();
        while self.files.len() > 1 && total > self.cfg.capacity {
            let (n, size) = self.files.pop_front().unwrap();
            total -= size;
            self.pending_deletes.push_back(n);
        }
        for _ in 0..self.pending_deletes.len() {
            let n = self.pending_deletes.pop_front().unwrap();
            #[cfg(windows)]
            let _guard = SEGMENT_SNAPSHOT.write();
            match fs::remove_file(segment(&self.dir, n)) {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33)) => {
                    self.pending_deletes.push_back(n)
                }
                Err(e) => {
                    self.pending_deletes.push_back(n);
                    return Err(e);
                }
            }
        }
        Ok(())
    }
    fn flush(&mut self, sync: bool) -> io::Result<()> {
        if let Some(writer) = self.writer.as_mut() {
            writer.flush()?;
            if sync {
                writer.get_ref().sync_data()?;
            }
        }
        self.dirty = 0;
        self.last_flush = Instant::now();
        Ok(())
    }
    fn write(&mut self, mut event: JournalEvent, bytes: &[u8]) -> io::Result<()> {
        if !bytes.is_empty() {
            event.base64 = STANDARD.encode(bytes);
        }
        let mut row = serde_json::to_vec(&event)?;
        row.push(b'\n');
        let len = row.len() as u64;
        let (n, size) = *self.files.back().unwrap();
        if self.writer.is_none() || size > 0 && size + len > self.cfg.segment {
            self.flush(true)?;
            self.writer.take();
            let file = open_shared(&segment(&self.dir, n + 1), true)?;
            self.writer = Some(BufWriter::with_capacity(65536, file));
            self.files.push_back((n + 1, 0));
        }
        self.writer.as_mut().unwrap().write_all(&row)?;
        self.files.back_mut().unwrap().1 += len;
        self.dirty += row.len();
        if self.dirty >= 16384
            || event.kind != EventKind::Rx
            || self.last_flush.elapsed() >= Duration::from_millis(50)
        {
            self.flush(false)?;
        }
        if self.files.len() > 1
            && (size == 0
                || size + len > self.cfg.segment
                || self.files.iter().map(|p| p.1).sum::<u64>() > self.cfg.capacity)
        {
            self.trim()?;
        }
        Ok(())
    }
}

type Ack = oneshot::Sender<io::Result<()>>;
enum JournalCmd {
    Event(JournalEvent, Vec<u8>),
    Flush(Ack),
    Reconfigure(LogConfig, Ack),
    Shutdown,
}

type Health = Arc<Mutex<(u64, Option<ErrorPayload>)>>;
pub struct Journal {
    sender: SyncSender<JournalCmd>,
    worker: Option<thread::JoinHandle<()>>,
    health: Health,
}
fn worker(mut ring: Ring, port: &str, rx: Receiver<JournalCmd>, health: &Health) {
    use JournalCmd::*;
    let mut next = None;
    let mut retry = Instant::now();
    let report = |result: io::Result<()>| {
        if let Err(e) = result {
            let mut h = health.lock();
            h.0 += 1;
            h.1 = Some(ErrorPayload::io(port, e));
        }
    };
    loop {
        if !ring.pending_deletes.is_empty() && retry.elapsed() >= Duration::from_secs(1) {
            report(ring.trim());
            retry = Instant::now();
        }
        let cmd = if let Some(cmd) = next.take() {
            cmd
        } else if ring.dirty == 0 && ring.pending_deletes.is_empty() {
            rx.recv().unwrap_or(Shutdown)
        } else {
            match rx.recv_timeout(Duration::from_millis(20)) {
                Ok(c) => c,
                Err(RecvTimeoutError::Disconnected) => Shutdown,
                Err(RecvTimeoutError::Timeout) => {
                    if ring.dirty > 0 && ring.last_flush.elapsed() >= Duration::from_millis(50) {
                        report(ring.flush(false));
                    }
                    continue;
                }
            }
        };
        match cmd {
            Event(mut event, mut bytes) => {
                if event.kind == EventKind::Rx {
                    while bytes.len() < 4096 {
                        match rx.try_recv() {
                            Ok(Event(e, b))
                                if e.kind == EventKind::Rx
                                    && e.epoch == event.epoch
                                    && e.boot_id == event.boot_id
                                    && e.seq == event.seq + 1
                                    && e.ts_ms.abs_diff(event.ts_ms) <= 10
                                    && b.len() + bytes.len() <= 4096
                                    && event.stream_end + b.len() as u64 == e.stream_end =>
                            {
                                // Live rows keep their individual sequence numbers after disk coalescing.
                                if event.meta.is_none() {
                                    event.meta = Some(serde_json::json!({"first_seq":event.seq}));
                                }
                                bytes.extend_from_slice(&b);
                                event.stream_end = e.stream_end;
                                event.seq = e.seq;
                            }
                            Ok(other) => {
                                next = Some(other);
                                break;
                            }
                            Err(_) => break,
                        }
                    }
                }
                report(ring.write(event, &bytes));
            }
            Flush(tx) => {
                let _ = tx.send(ring.flush(false));
            }
            Reconfigure(cfg, tx) => {
                let result = ring.flush(true).and_then(|_| {
                    if ring.cfg.root != cfg.root {
                        ring = Ring::open(cfg, port)?.0;
                    } else {
                        ring.cfg = cfg;
                        ring.trim()?;
                    }
                    Ok(())
                });
                let _ = tx.send(result);
            }
            Shutdown => {
                report(ring.flush(true));
                break;
            }
        }
    }
}
impl Journal {
    pub fn new(cfg: LogConfig, port: &str) -> Result<(Self, u64, u32)> {
        let (ring, seq, boot) = Ring::open(cfg, port).map_err(|e| ErrorPayload::io(port, e))?;
        let (sender, rx) = mpsc::sync_channel(4096);
        let health = Health::default();
        let status = health.clone();
        let name = port.to_owned();
        let worker = thread::Builder::new()
            .name(format!("{port}-journal"))
            .spawn(move || {
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    worker(ring, &name, rx, &status)
                }))
                .is_err()
                {
                    status.lock().1 = Some(ErrorPayload::io(&name, "Journal worker panicked"));
                }
            })?;
        Ok((
            Self {
                sender,
                worker: Some(worker),
                health,
            },
            seq,
            boot,
        ))
    }
    pub fn record(&self, event: JournalEvent, bytes: &[u8]) -> u64 {
        if self
            .sender
            .try_send(JournalCmd::Event(event, bytes.to_vec()))
            .is_err()
        {
            let mut health = self.health.lock();
            health.0 += 1;
            return health.0;
        }
        0
    }
    pub fn sync(&self, config: Option<LogConfig>) -> Result<oneshot::Receiver<io::Result<()>>> {
        let (tx, rx) = oneshot::channel();
        let cmd = match config {
            Some(c) => JournalCmd::Reconfigure(c, tx),
            None => JournalCmd::Flush(tx),
        };
        match self.sender.try_send(cmd) {
            Ok(()) => (),
            Err(mpsc::TrySendError::Disconnected(_)) => {
                return Err(ErrorPayload::io("", "Journal worker stopped"))
            }
            Err(mpsc::TrySendError::Full(cmd)) => {
                // Never wait for disk space while the caller holds the port state lock.
                let sender = self.sender.clone();
                tokio::task::spawn_blocking(move || {
                    let _ = sender.send(cmd);
                });
            }
        }
        Ok(rx)
    }
    pub fn status(&self) -> (u64, Option<ErrorPayload>) {
        self.health.lock().clone()
    }
}
impl Drop for Journal {
    fn drop(&mut self) {
        let _ = self.sender.send(JournalCmd::Shutdown);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
