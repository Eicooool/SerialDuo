use std::collections::{BTreeMap, VecDeque};
use std::net::{Shutdown, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{atomic::AtomicUsize, Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use encoding_rs::Encoding;
use serde_json::{json, Value};
use uuid::Uuid;

use super::{capture::Output, telnet, text, Config, Device, Result};
use crate::journal::Journal;

const CAPACITY: usize = 1 << 20;
pub(super) const PAGE: usize = 65_536;
pub(super) const LOCKED: &str = "Write lock held by another session; bytes were not sent";

#[derive(Default)]
struct State {
    device: Option<Arc<dyn Device>>,
    journal: Option<Journal>,
    error: Option<String>,
    bytes: VecDeque<u8>,
    end: u64,
    sequence: u64,
    executing: usize,
    writing: bool,
    ticket: u64,
    queue: VecDeque<(u64, String)>,
    clients: BTreeMap<String, TcpStream>,
    owner: Option<String>,
}

impl State {
    fn start(&self) -> u64 {
        self.end - self.bytes.len() as u64
    }

    fn leave(&mut self, owner: &str) {
        if self.owner.as_deref() == Some(owner) {
            self.owner = None;
        }
        self.queue.retain(|(_, id)| id != owner);
        if let Some(stream) = self.clients.remove(owner) {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }

    fn stop(&mut self) {
        if let Some(device) = self.device.take() {
            device.cancel();
        }
        self.owner = None;
        self.queue.clear();
        for stream in self.clients.values() {
            let _ = stream.shutdown(Shutdown::Both);
        }
        self.clients.clear();
    }
}

pub(super) struct Port {
    pub name: String,
    pub epoch: String,
    pub config: Config,
    telnet: u16,
    log_path: PathBuf,
    state: Mutex<State>,
    changed: Condvar,
    workers: Mutex<Vec<JoinHandle<()>>>,
}

pub(super) struct Chunk {
    pub bytes: Vec<u8>,
    pub next: u64,
    pub lost: u64,
    pub more: bool,
    pub connected: bool,
    error: Option<String>,
}

impl Port {
    pub fn start(
        name: &str,
        config: Config,
        device: Arc<dyn Device>,
        dir: &Path,
        log_capacity_mib: u64,
        count: Arc<AtomicUsize>,
    ) -> Result<Arc<Self>> {
        let epoch = Uuid::new_v4().simple().to_string();
        let listener =
            telnet::bind(name).map_err(|e| format!("Cannot listen on localhost: {e}"))?;
        let telnet = listener.local_addr().map_err(|e| e.to_string())?.port();
        let journal = Journal::new(dir, name, &epoch, log_capacity_mib)?;
        journal.record("open", &[], 0);
        let port = Arc::new(Self {
            name: name.to_owned(),
            epoch,
            config,
            telnet,
            log_path: dir.join(name).join("events.jsonl"),
            state: Mutex::new(State {
                device: Some(device.clone()),
                journal: Some(journal),
                ..State::default()
            }),
            changed: Condvar::new(),
            workers: Mutex::default(),
        });
        let rx = Arc::clone(&port);
        let reader = thread::Builder::new()
            .name(format!("{name}-rx"))
            .spawn(move || rx.receive(device))
            .map_err(|e| e.to_string())?;
        port.workers.lock().unwrap().push(reader);
        let server = Arc::clone(&port);
        match thread::Builder::new()
            .name(format!("{name}-telnet"))
            .spawn(move || telnet::serve(server, listener, count))
        {
            Ok(worker) => port.workers.lock().unwrap().push(worker),
            Err(e) => {
                port.close(None)?;
                return Err(e.to_string());
            }
        }
        Ok(port)
    }

    fn receive(&self, device: Arc<dyn Device>) {
        let mut bytes = [0; 4096];
        while self.connected() {
            let result = device.read(&mut bytes);
            let mut s = self.state.lock().unwrap();
            if s.device.is_none() {
                break;
            }
            match result {
                Ok(0) => continue,
                Ok(n) => {
                    let data = &bytes[..n];
                    let discard = (s.bytes.len() + n).saturating_sub(CAPACITY);
                    s.bytes.drain(..discard);
                    s.bytes.extend(data);
                    s.end += n as u64;
                    s.journal.as_ref().unwrap().record("rx", data, s.end);
                }
                Err(e) => {
                    s.error = Some(e.to_string());
                    s.journal.as_ref().unwrap().record("disconnect", &[], s.end);
                    s.stop();
                }
            }
            self.changed.notify_all();
        }
    }

    pub fn connected(&self) -> bool {
        self.state.lock().unwrap().device.is_some()
    }

    pub fn close(&self, owner: Option<&str>) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if let Some(owner) = owner {
            if !state.clients.is_empty() || state.executing != 0 {
                return Err("Port has terminal clients or active execute calls".into());
            }
            if state.writing || !state.queue.is_empty() {
                return Err("Port has pending serial writes".into());
            }
            if state.owner.as_deref().is_some_and(|lock| lock != owner) {
                return Err("Release the write lock before closing this port".into());
            }
        }
        state.stop();
        let journal = state.journal.take();
        if let Some(log) = &journal {
            log.record("close", &[], state.end);
        }
        self.changed.notify_all();
        drop(state);
        for worker in self.workers.lock().unwrap().drain(..) {
            let _ = worker.join();
        }
        Ok(())
    }

    pub fn add_client(&self, id: &str, stream: TcpStream) -> Result<u64> {
        let mut state = self.state.lock().unwrap();
        if state.device.is_none() {
            return Err("Serial port disconnected".into());
        }
        if state.clients.len() >= 16 {
            return Err("Too many terminal clients".into());
        }
        state.clients.insert(id.to_string(), stream);
        Ok(state.end.saturating_sub(4096))
    }

    pub fn has_client(&self, id: &str) -> bool {
        self.state.lock().unwrap().clients.contains_key(id)
    }

    pub fn disconnect_client(&self, id: &str) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if !state.clients.contains_key(id) {
            return Err("Telnet client is no longer connected".into());
        }
        state.leave(id);
        self.changed.notify_all();
        Ok(())
    }

    pub fn leave(&self, owner: &str) {
        self.state.lock().unwrap().leave(owner);
        self.changed.notify_all();
    }

    pub fn change_lock(
        &self,
        owner: &str,
        target: &str,
        acquire: bool,
        online: bool,
    ) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if acquire {
            if state.device.is_none() {
                return Err("Serial port disconnected".into());
            }
            if target != "gui" && !online && !state.clients.contains_key(target) {
                return Err("The selected client is no longer online".into());
            }
            if let Some(other) = &state.owner {
                if other != target {
                    return Err(format!("Write lock held by {other}. Unlock first."));
                }
                return Ok(());
            }
            if state.writing || !state.queue.is_empty() {
                return Err("Port has pending serial writes".into());
            }
            state.owner = Some(target.to_string());
        } else {
            if state
                .owner
                .as_deref()
                .is_some_and(|current| current != owner && owner != "gui")
            {
                return Err("Only the lock owner or GUI can release the write lock".into());
            }
            state.owner = None;
        }
        Ok(())
    }

    pub fn snapshot(&self) -> Value {
        let state = self.state.lock().unwrap();
        let clients: Vec<_> = state
            .clients
            .iter()
            .map(|(id, socket)| {
                let address = socket
                    .peer_addr()
                    .map(|addr| addr.to_string())
                    .unwrap_or_default();
                json!({"id":id,"address":address})
            })
            .collect();
        let (dropped, error) = state
            .journal
            .as_ref()
            .map(Journal::status)
            .unwrap_or_default();
        json!({
            "port":self.name,"config":self.config,"connected":state.device.is_some(),"error":state.error,
            "input_mode": if state.owner.is_some() {"locked"} else {"shared"}, "write_lock":state.owner,
            "active_executions":state.executing, "write_sequence":state.sequence,
            "cursor_start": self.cursor(state.start()), "cursor_end": self.cursor(state.end),
            "telnet":format!("127.0.0.1:{}",self.telnet), "terminal_clients":clients.len(),"clients":clients,
            "pending_writes":state.queue.len(), "write_in_progress":state.writing,
            "log_path":self.log_path, "journal_dropped_events":dropped,"journal_error":error,
        })
    }

    fn cursor(&self, offset: u64) -> String {
        format!("{}:{offset}", self.epoch)
    }

    pub fn read(&self, offset: Option<u64>, max: usize, wait: Duration) -> Result<Chunk> {
        let mut state = self.state.lock().unwrap();
        let offset = offset.unwrap_or_else(|| state.start());
        if offset > state.end {
            return Err("Cursor is outside this stream".into());
        }
        if !wait.is_zero() && offset == state.end {
            state = self
                .changed
                .wait_timeout_while(state, wait, |s| s.end == offset && s.device.is_some())
                .unwrap()
                .0;
        }
        let lost = state.start().saturating_sub(offset);
        let begin = offset + lost;
        let pos = (begin - state.start()) as usize;
        let bytes: Vec<u8> = state
            .bytes
            .range(pos..(pos + max).min(state.bytes.len()))
            .copied()
            .collect();
        let next = begin + bytes.len() as u64;
        Ok(Chunk {
            bytes,
            next,
            lost,
            more: next < state.end,
            connected: state.device.is_some(),
            error: state.error.clone(),
        })
    }

    pub fn read_output(&self, args: &Value) -> Result<Value> {
        let offset = if args["cursor"].is_null() {
            None
        } else {
            let (epoch, index) = text(args, "cursor", None)?
                .split_once(':')
                .ok_or("Invalid cursor")?;
            if epoch != self.epoch {
                return Err("Cursor belongs to an earlier port opening; read without cursor to resynchronize.".into());
            }
            Some(index.parse::<u64>().map_err(|_| "Invalid cursor")?)
        };
        let max = args
            .get("max_bytes")
            .map_or(Some(16384), Value::as_u64)
            .filter(|n| (1..=65536).contains(n))
            .ok_or("max_bytes must be 1..65536")?;
        let seconds = args
            .get("wait_seconds")
            .map_or(Some(0.), Value::as_f64)
            .filter(|n| (0.0..=30.).contains(n))
            .ok_or("wait_seconds must be 0..30")?;
        let encoding = text(args, "encoding", Some("utf-8"))?;
        decode(&[], encoding)?;
        let data = self.read(offset, max as usize, Duration::from_secs_f64(seconds))?;
        Ok(json!({
            "port":self.name, "base64":STANDARD.encode(&data.bytes),"text":decode(&data.bytes,encoding)?,
            "cursor":self.cursor(data.next),"bytes_lost":data.lost,"has_more":data.more,
            "connected":data.connected,"error":data.error
        }))
    }

    pub fn write(&self, owner: &str, data: &[u8]) -> Result<(u64, u64)> {
        if !(1..=PAGE).contains(&data.len()) {
            return Err("Send 1..65536 bytes".into());
        }
        let mut state = self.state.lock().unwrap();
        if state.device.is_none() {
            return Err("Serial port is disconnected".into());
        }
        if owner.starts_with("human:") && !state.clients.contains_key(owner) {
            return Err("Telnet client disconnected".into());
        }
        if state.owner.as_deref().is_some_and(|holder| owner != holder) {
            return Err(LOCKED.into());
        }
        if state.queue.len() >= 64 {
            return Err("Serial write queue is full; bytes were not sent".into());
        }
        // Queue callers, not buffers, so a departing owner can cancel all pending input.
        state.ticket += 1;
        let ticket = state.ticket;
        state.queue.push_back((ticket, owner.to_owned()));
        while state.writing || state.queue.front().map(|x| x.0) != Some(ticket) {
            if !state.queue.iter().any(|x| x.0 == ticket) {
                return Err("Session ended; queued bytes were not sent".into());
            }
            state = self.changed.wait(state).unwrap();
        }
        state.queue.pop_front();
        let device = state.device.clone().ok_or("Serial port is disconnected")?;
        state.writing = true;
        state.sequence += 1;
        let (cursor, seq) = (state.end, state.sequence);
        state
            .journal
            .as_ref()
            .unwrap()
            .record_tx("tx", data, cursor, owner);
        drop(state);
        let result = match device.write(data) {
            Ok(n) if n == data.len() => Ok((cursor, seq)),
            Ok(_) => Err("Partial serial write; terminal state is unknown".to_string()),
            Err(e) => Err(format!("Serial write failed; do not retry blindly: {e}")),
        };
        drop(device);
        let mut state = self.state.lock().unwrap();
        state.writing = false;
        if result.is_err() {
            if let Some(journal) = &state.journal {
                journal.record_tx("tx_error", &[], cursor, owner);
            }
        }
        self.changed.notify_all();
        result
    }

    pub fn execute(&self, owner: &str, args: &Value) -> Result<Value> {
        let capture = args
            .get("capture")
            .map_or(Some(false), Value::as_bool)
            .ok_or("capture must be a boolean")?;
        let expected = text(args, "expect", None)?;
        if !(1..=2048).contains(&expected.chars().count()) {
            return Err("Provide a literal expect string (1..2048 chars)".into());
        }
        let timeout = args
            .get("timeout")
            .map_or(Some(10.), Value::as_f64)
            .filter(|v| (0.1..=120.).contains(v))
            .ok_or("timeout must be 0.1..120s")?;
        let encoding = text(args, "encoding", Some("utf-8"))?;
        let needle = encode(expected, encoding)?;
        let data = encode(
            &format!(
                "{}{}",
                text(args, "text", None)?,
                text(args, "newline", Some("\r"))?
            ),
            encoding,
        )?;
        self.state.lock().unwrap().executing += 1;
        let result = (|| {
            let (mut cursor, seq) = self.write(owner, &data)?;
            let deadline = Instant::now() + Duration::from_secs_f64(timeout);
            let mut output = Output::new(capture.then(|| self.log_path.parent().unwrap()));
            let outcome = loop {
                let Some(wait) = deadline.checked_duration_since(Instant::now()) else {
                    break "timeout";
                };
                let chunk = self.read(Some(cursor), PAGE, wait)?;
                cursor = chunk.next;
                if output.push(&chunk.bytes, chunk.lost, &needle) {
                    break "matched";
                }
                if !chunk.connected && !chunk.more {
                    break "disconnected";
                }
            };
            let state = self.state.lock().unwrap();
            let mut response = json!({"outcome": outcome,
                "cursor":self.cursor(cursor), "input_mode":if state.owner.is_some() {"locked"} else {"shared"},
                "shared_output":true,"additional_writes_observed":state.sequence-seq,
                "warning":"Shared terminal output; a match is not proof this command finished or succeeded."});
            drop(state);
            output.finish(encoding, &mut response)?;
            Ok(response)
        })();
        self.state.lock().unwrap().executing -= 1;
        result
    }
}

pub(crate) fn decode(bytes: &[u8], encoding: &str) -> Result<String> {
    match encoding.to_ascii_lowercase().as_str() {
        "latin-1" | "latin1" | "iso-8859-1" => Ok(bytes.iter().map(|&b| char::from(b)).collect()),
        "ascii" | "us-ascii" => Ok(bytes
            .iter()
            .map(|&b| {
                if b.is_ascii() {
                    char::from(b)
                } else {
                    '\u{fffd}'
                }
            })
            .collect()),
        _ => Ok(Encoding::for_label(encoding.as_bytes())
            .ok_or("Unknown encoding")?
            .decode_without_bom_handling(bytes)
            .0
            .into_owned()),
    }
}

pub(super) fn encode(text: &str, encoding: &str) -> Result<Vec<u8>> {
    match encoding.to_ascii_lowercase().as_str() {
        "latin-1" | "latin1" | "iso-8859-1" => text
            .chars()
            .map(|c| {
                u8::try_from(c as u32)
                    .map_err(|_| "Character is not representable in Latin-1".into())
            })
            .collect(),
        "ascii" | "us-ascii" if !text.is_ascii() => {
            Err("Character is not representable in ASCII".into())
        }
        _ => {
            let codec = Encoding::for_label(encoding.as_bytes()).ok_or("Unknown encoding")?;
            if codec.output_encoding() != codec {
                return Err("Unsupported output encoding".into());
            }
            let (data, _, errors) = codec.encode(text);
            if errors {
                return Err("Text cannot be represented in selected encoding".into());
            }
            Ok(data.into_owned())
        }
    }
}
