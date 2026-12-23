mod access;
mod activity;
mod execute;
mod hardware;
mod incident;
mod plot;
mod sequence;
use super::capture::Output;
use super::*;
use crate::journal::{EventKind as Kind, Journal, JournalEvent};
use activity::{Activity, CommandIntent};
use base64::{engine::general_purpose::STANDARD, Engine};
#[cfg(not(windows))]
use encoding_rs::Encoding;
use std::{
    collections::VecDeque,
    thread::{self, JoinHandle},
    time::Instant,
};
use uuid::Uuid;
const CAPACITY: usize = 1 << 20;
pub(super) const PAGE: usize = 65536;

#[derive(Default)]
struct State {
    config: Config,
    hwid: Value,
    usb_location: Value,
    usb_interface: Value,
    profile: Value,
    match_profile: bool,
    boot_patterns: Vec<String>,
    device: Option<Arc<dyn Device>>,
    journal: Option<Journal>,
    last_overflow: Option<Instant>,
    error: Option<ErrorPayload>,
    bytes: VecDeque<u8>,
    end: u64,
    tx_bytes: u64,
    tx: vt::Transmit,
    watcher: Option<trigger::Watcher>,
    plot: plot::Plot,
    last_ts: i64,
    sequence: u64,
    seq: u64,
    boot_id: u32,
    rx_marks: VecDeque<RxMark>,
    boot_line: Vec<u8>,
    last_pattern: Option<Instant>,
    executing: BTreeMap<String, (Value, CancellationToken)>,
    ai_activities: BTreeMap<String, Activity>,
    ai_reads: BTreeMap<(String, u64), Value>,
    suspended: Option<hardware::Suspension>,
    interruption: CancellationToken,
    authority: CancellationToken,
    grants: BTreeMap<String, i64>,
    lock_ttl: i64,
    acquired_at_ms: i64,
    expires_at_ms: Option<i64>,
    input_line: Vec<u8>,
    writing: bool,
    ticket: u64,
    queue: VecDeque<(u64, String)>,
    clients: BTreeMap<String, (Value, CancellationToken)>,
    owner: Option<String>,
    policy: String,
}
impl State {
    fn start(&self) -> u64 {
        self.end - self.bytes.len() as u64
    }
    fn leave(&mut self, owner: &str) {
        if self.owner.as_deref() == Some(owner) {
            self.owner = None;
            self.expires_at_ms = None;
            std::mem::take(&mut self.authority).cancel();
        }
        self.grants.remove(owner);
        self.ai_activities.remove(owner);
        self.ai_reads.retain(|(client, _), _| client != owner);
        self.queue.retain(|(_, id)| id != owner);
        if let Some((_, stop)) = self.clients.remove(owner) {
            stop.cancel();
        }
    }
    fn stop(&mut self) {
        if let Some(device) = self.device.take() {
            device.cancel();
        }
        self.owner = None;
        self.expires_at_ms = None;
        self.interruption.cancel();
        self.ai_activities.clear();
        self.ai_reads.clear();
        self.queue.clear();
        for (_, (_, cancel)) in std::mem::take(&mut self.clients) {
            cancel.cancel();
        }
    }
}
pub(super) struct Port {
    pub name: String,
    pub epoch: String,
    access: RwLock<access::Access>,
    transition: Mutex<()>,
    telnet: Option<String>,
    telnet_mode: String,
    raw_tcp: Option<String>,
    logs: RwLock<LogConfig>,
    state: Mutex<State>,
    changed: Notify,
    writer_idle: parking_lot::Condvar,
    rx: Mutex<Option<JoinHandle<()>>>,
    pub stopped: CancellationToken,
    pub sessions: Arc<Sessions>,
    automatic: tokio::sync::mpsc::Sender<(Value, Value)>,
}
pub(super) struct Chunk {
    pub bytes: Vec<u8>,
    pub next: u64,
    pub lost: u64,
    pub more: bool,
    pub connected: bool,
    pub suspended: bool,
    error: Option<ErrorPayload>,
    spans: Vec<RxSpan>,
}

struct RxMark {
    end: u64,
    ts_ms: i64,
    seq: u64,
    boot_id: u32,
}

#[derive(Serialize)]
struct RxSpan {
    offset: usize,
    len: usize,
    ts_ms: i64,
    seq: u64,
    boot_id: u32,
}

impl Chunk {
    fn lines(&self, encoding: &str, strip: bool) -> Result<Vec<Value>> {
        let mut rows = Vec::new();
        let mut start = 0;
        let mut spans = self.spans.iter();
        let mut span = spans.next();
        while start < self.bytes.len() {
            let end = self.bytes[start..]
                .iter()
                .position(|b| matches!(b, b'\r' | b'\n'))
                .map_or(self.bytes.len(), |n| start + n);
            while span.is_some_and(|s| start >= s.offset + s.len) {
                span = spans.next();
            }
            let s = span.ok_or("Missing RX metadata")?;
            let raw = decode(&self.bytes[start..end], encoding)?;
            rows.push(json!({"seq":s.seq,"boot_id":s.boot_id,"ts_ms":s.ts_ms,
                "text":if strip { journal::strip_ansi(&raw) } else { raw }}));
            start = end
                + if self.bytes[end..].starts_with(b"\r\n") {
                    2
                } else {
                    1
                };
        }
        Ok(rows)
    }
}

pub(super) fn wire_time(len: usize, baud: u32) -> Duration {
    Duration::from_millis(((len as u64 * 15_000).div_ceil(baud.max(50) as u64) + 3000).max(5000))
}
impl Port {
    pub(super) fn identity(&self) -> Value {
        let state = self.state.lock();
        json!({"port":self.name,"hwid":state.hwid,"usb_location":state.usb_location,
            "usb_interface":state.usb_interface})
    }
    pub(super) fn reconnect_args(&self) -> Option<(Value, Value)> {
        let s = self.state.lock();
        if s.device.is_some()
            || s.suspended.is_some()
            || s.error.is_none()
            || s.profile["auto_reconnect"] != true
        {
            return None;
        }
        let mut args = json!({"config":s.config,"hwid":s.hwid,"permission_policy":s.policy});
        // Never enable a listener or write access that the original session disabled.
        if self.raw_tcp.is_none() {
            args["raw_tcp"] = json!(false);
        }
        if self.telnet_mode == "disabled"
            || (self.telnet_mode == "read_only" && s.profile["telnet_mode"] != "disabled")
        {
            args["telnet_mode"] = json!(self.telnet_mode);
        }
        Some((s.profile.clone(), args))
    }
    pub(super) fn has_profile(&self, id: &Value) -> bool {
        self.state.lock().profile["id"] == *id
    }
    fn boot_patterns(patterns: &Value) -> Vec<String> {
        let default = &config::PROFILE_SCHEMA["properties"]["profiles"]["items"]["properties"]
            ["boot_patterns"]["default"];
        patterns
            .as_array()
            .unwrap_or_else(|| default.as_array().unwrap())
            .iter()
            .filter_map(|p| p.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
            .collect()
    }
    pub fn start(
        name: String,
        config: Config,
        device: Arc<dyn Device>,
        logs: LogConfig,
        sessions: Arc<Sessions>,
        options: Value,
        hwid: Value,
    ) -> Result<Arc<Self>> {
        let mode = text(&options, "telnet_mode", Some("shared"))?;
        let fixed = options["telnet_fixed_port"].as_u64().unwrap_or_default() as u16;
        let telnet = (mode != "disabled")
            .then(|| telnet::bind(fixed))
            .transpose()?;
        let raw = (options["raw_tcp"] == true)
            .then(|| telnet::bind(0))
            .transpose()?;
        let (journal, seq, boot_id) = Journal::new(logs.clone(), &name)?;
        let (automatic, rx) = tokio::sync::mpsc::channel(32);
        let port = Arc::new(Self {
            automatic,
            name,
            epoch: Uuid::new_v4().simple().to_string(),
            access: RwLock::new(access::Access::new(&options["settings"])?),
            transition: Mutex::default(),
            telnet_mode: mode.to_owned(),
            telnet: telnet
                .as_ref()
                .map(|l| l.local_addr().map(|a| a.to_string()))
                .transpose()?,
            raw_tcp: raw
                .as_ref()
                .map(|l| l.local_addr().map(|a| a.to_string()))
                .transpose()?,
            logs: RwLock::new(logs),
            sessions,
            state: Mutex::new(State {
                config,
                hwid,
                usb_location: options["usb_location"].clone(),
                usb_interface: options["usb_interface"].clone(),
                profile: options["profile"].clone(),
                match_profile: options["match_profile"] == true,
                boot_patterns: Self::boot_patterns(&options["boot_patterns"]),
                device: Some(device.clone()),
                journal: Some(journal),
                watcher: Some(trigger::Watcher::new(
                    &options["profile"],
                    &options["settings"],
                )?),
                seq,
                boot_id,
                policy: text(&options, "permission_policy", Some("shared"))?.into(),
                ..State::default()
            }),
            changed: Notify::new(),
            writer_idle: parking_lot::Condvar::new(),
            stopped: CancellationToken::new(),
            rx: Mutex::default(),
        });
        {
            let mut s = port.state.lock();
            s.boot_id += 1;
            port.record(&mut s, Kind::Open, &[], "", None);
            port.record(
                &mut s,
                Kind::Boot,
                &[],
                "",
                Some(json!({"reason":"port_open"})),
            );
        }
        port.watch_incidents(rx);
        port.start_rx(device)?;
        if let Some(listener) = telnet {
            telnet::serve(port.clone(), listener, false, mode == "read_only", true);
        }
        if let Some(listener) = raw {
            raw_tcp::serve(
                port.clone(),
                listener,
                options["raw_tcp_http_guard"] != false,
            );
        }
        Ok(port)
    }
    fn start_rx(self: &Arc<Self>, device: Arc<dyn Device>) -> Result<()> {
        let port = self.clone();
        let worker = thread::Builder::new()
            .name(format!("{}-rx", self.name))
            .spawn(move || {
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| port.receive(device)))
                    .is_err()
                {
                    let mut s = port.state.lock();
                    port.disconnect(&mut s, "RX worker panicked");
                }
            })?;
        *self.rx.lock() = Some(worker);
        Ok(())
    }
    fn changed_state(&self, state: &State) {
        if self.sessions.events.active() {
            self.sessions
                .events
                .emit("port_state", &self.name, self.snapshot_locked(state));
        }
        self.changed.notify_waiters();
    }
    fn record(&self, s: &mut State, kind: Kind, bytes: &[u8], owner: &str, meta: Option<Value>) {
        s.seq += 1;
        let mut e = JournalEvent {
            v: 2,
            seq: s.seq,
            epoch: self.epoch.clone(),
            boot_id: s.boot_id,
            ts_ms: now(),
            kind,
            stream_end: s.end,
            base64: String::new(),
            source: owner.into(),
            client_name: (!owner.is_empty()).then(|| self.label(s, owner)),
            meta,
        };
        s.last_ts = e.ts_ms;
        if matches!(kind, Kind::Tx | Kind::TxError) && !bytes.is_empty() {
            s.tx.append(s.end, bytes);
        }
        if kind == Kind::Rx {
            while s.rx_marks.front().is_some_and(|m| m.end <= s.start()) {
                s.rx_marks.pop_front();
            }
            s.rx_marks.push_back(RxMark {
                end: s.end,
                ts_ms: e.ts_ms,
                seq: e.seq,
                boot_id: e.boot_id,
            });
        }
        if self.sessions.events.active() {
            e.base64 = STANDARD.encode(bytes);
            let mut data = json!(e);
            if bytes.is_empty() {
                data.as_object_mut().unwrap().remove("base64");
            }
            data["cursor_end"] = json!(self.cursor(s.end));
            if kind == Kind::SecurityReject {
                data.as_object_mut()
                    .unwrap()
                    .extend(e.meta.as_ref().unwrap().as_object().unwrap().clone());
            }
            self.sessions.events.send(StreamFrame {
                event: data["kind"].as_str().unwrap().into(),
                port: self.name.clone(),
                ts_ms: e.ts_ms,
                data,
            });
            e.base64.clear();
        }
        if let Some(j) = &s.journal {
            let dropped = j.record(e, bytes);
            if dropped > 0
                && s.last_overflow
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(5))
            {
                s.last_overflow = Some(Instant::now());
                self.sessions.events.emit(
                    "journal_overflow",
                    &self.name,
                    json!({"journal_dropped_events":dropped}),
                );
            }
        }
    }
    pub fn reject(&self, peer: &str, raw: bool) {
        let mut s = self.state.lock();
        self.record(
            &mut s,
            Kind::SecurityReject,
            &[],
            "",
            Some(json!({"protocol":if raw{"raw_tcp"}else{"telnet"},"reason":"http","peer":peer})),
        );
    }
    fn boot(&self, s: &mut State, reason: &str) {
        s.boot_id += 1;
        self.record(s, Kind::Boot, &[], "", Some(json!({"reason":reason})));
        self.changed_state(s);
    }
    fn disconnect(&self, s: &mut State, reason: impl std::fmt::Display) {
        s.error = Some(ErrorPayload::io(&self.name, reason));
        self.record(s, Kind::Disconnect, &[], "", Some(json!({"error":s.error})));
        // Mark the disconnect before interrupting executions so they can drain buffered RX.
        self.stopped.cancel();
        s.stop();
        self.changed_state(s);
    }
    fn receive(&self, device: Arc<dyn Device>) {
        let mut bytes = [0; 4096];
        while self.state.lock().device.is_some() {
            let result = device.read(&mut bytes);
            let mut s = self.state.lock();
            if s.device.is_none() {
                break;
            }
            match result {
                Ok(0) => {
                    self.watch(&mut s, &[]);
                    continue;
                }
                Ok(n) => {
                    let data = &bytes[..n];
                    let discard = (s.bytes.len() + n).saturating_sub(CAPACITY);
                    s.bytes.drain(..discard);
                    s.bytes.extend(data);
                    s.end += n as u64;
                    let prev = s.boot_line.len();
                    s.boot_line.extend_from_slice(data);
                    if s.last_pattern
                        .is_none_or(|t| t.elapsed() > Duration::from_secs(3))
                        && s.boot_patterns.iter().any(|p| {
                            s.boot_line[prev.saturating_sub(p.len() - 1)..]
                                .windows(p.len())
                                .any(|v| v == p.as_bytes())
                        })
                    {
                        s.last_pattern = Some(Instant::now());
                        self.boot(&mut s, "pattern_match");
                    }
                    let trim = s.boot_line.len().saturating_sub(512);
                    s.boot_line.drain(..trim);
                    self.record(&mut s, Kind::Rx, data, "", None);
                    self.watch(&mut s, data);
                }
                Err(e) => self.disconnect(&mut s, e),
            }
            self.changed.notify_waiters();
        }
    }

    pub async fn sync(&self, cfg: Option<LogConfig>) -> Result<()> {
        let rx = self
            .state
            .lock()
            .journal
            .as_ref()
            .ok_or("Journal is closed")?
            .sync(cfg.clone())?;
        rx.await.map_err(|e| ErrorPayload::io(&self.name, e))??;
        if let Some(cfg) = cfg {
            *self.logs.write() = cfg;
        }
        Ok(())
    }
    fn busy(&self, s: &State, owner: &str) -> Result<()> {
        let mut blockers = Vec::new();
        if !s.clients.is_empty() {
            blockers.push("telnet");
        }
        if !s.executing.is_empty() {
            blockers.push("execute");
        }
        if s.writing || !s.queue.is_empty() {
            blockers.push("write_queue");
        }
        if s.owner.as_deref().is_some_and(|o| o != owner) {
            blockers.push("write_lock");
        }
        if blockers.is_empty() {
            Ok(())
        } else {
            Err(PortBusy.error(
                "Port has active clients or operations",
                json!({"port":self.name,"blockers":blockers}),
            ))
        }
    }
    pub fn close(&self, owner: Option<&str>) -> Result<()> {
        let _transition = self.transition.lock();
        {
            let mut s = self.state.lock();
            if let Some(o) = owner {
                self.busy(&s, o)?;
            }
            self.stopped.cancel();
            s.stop();
            self.changed_state(&s);
        }
        if let Some(rx) = self.rx.lock().take() {
            let _ = rx.join();
        }
        let mut s = self.state.lock();
        while s.writing {
            self.writer_idle.wait(&mut s);
        }
        self.record(&mut s, Kind::Close, &[], "", None);
        let journal = s.journal.take();
        drop(s);
        drop(journal);
        Ok(())
    }
    pub fn add_client(
        &self,
        id: &str,
        info: Value,
        stop: CancellationToken,
        raw: bool,
    ) -> Result<u64> {
        let mut s = self.state.lock();
        if s.device.is_none() {
            return Err(self.not_connected(&s));
        }
        if s.clients.len() >= 16 {
            return Err(TooManyClients.error("Terminal client limit reached", json!({"limit":16})));
        }
        s.clients.insert(id.to_owned(), (info, stop));
        self.changed_state(&s);
        Ok(if raw {
            s.end
        } else {
            s.end.saturating_sub(4096)
        })
    }
    pub fn disconnect_client(&self, id: &str) -> Result<()> {
        if !self.state.lock().clients.contains_key(id) {
            return Err("Unknown terminal client".into());
        }
        self.leave(id);
        Ok(())
    }
    pub fn leave(&self, owner: &str) {
        let mut s = self.state.lock();
        let changed = s.clients.contains_key(owner) || s.ai_activities.contains_key(owner);
        let reads = s.ai_reads.len();
        let released = s.owner.as_deref() == Some(owner);
        s.leave(owner);
        if released {
            self.lock_event(&mut s, owner);
        } else if changed || reads != s.ai_reads.len() {
            self.changed_state(&s);
        }
        self.changed.notify_waiters();
    }
    fn label(&self, s: &State, owner: &str) -> String {
        s.clients
            .get(owner)
            .and_then(|v| v.0["name"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| self.sessions.label(owner))
    }
    pub async fn screen(&self, args: &Value) -> Result<Value> {
        let count = number(args, "lines", 1, 200, 50)? as usize;
        let encoding = text(args, "encoding", Some("utf-8"))?.to_owned();
        let strip = args["strip_ansi"] != false;
        let (bytes, mut out) = {
            let s = self.state.lock();
            let bytes = if args["include_tx"] == false {
                s.bytes.iter().copied().collect()
            } else {
                s.tx.mixed(&s.bytes, s.start())
            };
            (
                bytes,
                json!({"port":self.name,"connected":s.device.is_some(),"suspended":s.suspended.is_some(),"boot_id":s.boot_id,
            "cursor_end":self.cursor(s.end),"input_mode":if s.owner.is_some(){"locked"}else{"shared"},"write_lock":s.owner}),
            )
        };
        blocking(move || {
            let (lines, trailing) = vt::render(&decode(&bytes, &encoding)?, count, strip);
            out["lines"] = json!(lines);
            out["trailing_line"] = json!(trailing);
            Ok(out)
        })
        .await
    }
    pub fn snapshot(&self) -> Value {
        self.snapshot_locked(&self.state.lock())
    }
    fn snapshot_locked(&self, s: &State) -> Value {
        let (dropped, error) = s.journal.as_ref().map(Journal::status).unwrap_or_default();
        let time = now();
        let mut clients = s.clients.values().map(|p| p.0.clone()).collect::<Vec<_>>();
        clients.extend(
            self.sessions
                .clients
                .lock()
                .values()
                .filter(|c| c["role"] == "mcp")
                .cloned(),
        );
        json!({"port":self.name,"config":s.config,"epoch":self.epoch,"hwid":s.hwid,"connected":s.device.is_some(),
            "suspended":s.suspended.is_some(),"suspend_reason":s.suspended.as_ref().map(|v|&v.reason),"error":s.error,"profile_id":s.profile["id"],"profile_alias":s.profile["alias"],
            "boot_id":s.boot_id,"permission_policy":s.policy,
            "input_mode":if s.owner.is_some(){"locked"}else{"shared"},"write_lock":s.owner,
            "write_lock_name":s.owner.as_deref().map(|id|self.label(s,id)),"write_lock_expires_at_ms":s.expires_at_ms,
            "active_executions":s.executing.values().map(|v|&v.0).collect::<Vec<_>>(),"write_sequence":s.sequence,
            "ai_activities":s.ai_activities.values().filter(|a|a.expires_at_ms > time).collect::<Vec<_>>(),
            "ai_reads":s.ai_reads.values().collect::<Vec<_>>(),
            "cursor_start":self.cursor(s.start()),"cursor_end":self.cursor(s.end),"rx_bytes":s.end,"tx_bytes":s.tx_bytes,
            "telnet":self.telnet,"raw_tcp":self.raw_tcp,"terminal_clients":s.clients.len(),"clients":clients,
            "pending_writes":s.queue.len(),"write_in_progress":s.writing,
            "log_path":self.logs.read().root.join(&self.name).join("segments"),"journal_dropped_events":dropped,"journal_error":error,
            "recent_alerts":{"errors":s.watcher.as_ref().unwrap().error_count,"warnings":s.watcher.as_ref().unwrap().warning_count,"reboots":s.boot_id.saturating_sub(1)}})
    }
    fn cursor(&self, n: u64) -> String {
        format!("{}:{n}", self.epoch)
    }
    fn offset(&self, args: &Value) -> Result<Option<u64>> {
        if args["cursor"].is_null() {
            return Ok(None);
        }
        let v = &args["cursor"];
        let offset = v
            .as_str()
            .and_then(|s| s.split_once(':'))
            .and_then(|(epoch, n)| {
                if epoch == self.epoch {
                    n.parse::<u64>().ok()
                } else {
                    None
                }
            });
        offset
            .filter(|n| *n <= self.state.lock().end)
            .map(Some)
            .ok_or_else(|| {
                InvalidCursor.error(
                    "Invalid or stale live cursor",
                    json!({"port":self.name,"cursor":v}),
                )
            })
    }
    pub async fn read(
        &self,
        offset: u64,
        max: usize,
        wait: Duration,
        req: &Request,
        align: bool,
    ) -> Result<Chunk> {
        let until = tokio::time::Instant::now() + wait;
        let mut wait_at = offset;
        loop {
            let changed = self.changed.notified();
            req.check()?;
            {
                let s = self.state.lock();
                if s.end != wait_at || s.device.is_none() || until <= tokio::time::Instant::now() {
                    let lost = s.start().saturating_sub(offset);
                    let begin = offset + lost;
                    let pos = (begin - s.start()) as usize;
                    let mut bytes = s
                        .bytes
                        .range(pos..(pos + max).min(s.bytes.len()))
                        .copied()
                        .collect::<Vec<_>>();
                    let mut incomplete = false;
                    if align {
                        if let Err(e) = std::str::from_utf8(&bytes) {
                            if e.error_len().is_none() {
                                // Retain incomplete live characters without spinning on an unchanged cursor.
                                let at_end = pos + bytes.len() == s.bytes.len();
                                incomplete = at_end && s.device.is_some() && bytes.len() < max;
                                if incomplete || (!at_end && e.valid_up_to() > 0) {
                                    bytes.truncate(e.valid_up_to());
                                    if bytes.is_empty() && until > tokio::time::Instant::now() {
                                        wait_at = s.end;
                                        continue;
                                    }
                                }
                            }
                        }
                    }
                    let next = begin + bytes.len() as u64;
                    let mut spans = Vec::new();
                    let mut cursor = begin;
                    let first = s.rx_marks.partition_point(|m| m.end <= begin);
                    for mark in s.rx_marks.range(first..) {
                        if cursor >= next {
                            break;
                        }
                        let end = mark.end.min(next);
                        spans.push(RxSpan {
                            offset: (cursor - begin) as usize,
                            len: (end - cursor) as usize,
                            ts_ms: mark.ts_ms,
                            seq: mark.seq,
                            boot_id: mark.boot_id,
                        });
                        cursor = end;
                    }
                    return Ok(Chunk {
                        bytes,
                        next,
                        lost,
                        more: !incomplete && next < s.end,
                        connected: s.device.is_some(),
                        suspended: s.suspended.is_some(),
                        error: s.error.clone(),
                        spans,
                    });
                }
            }
            tokio::select! {_=changed=>(),_=tokio::time::sleep_until(until)=>(),_=req.cancel.cancelled()=>return Err(req.cancelled())}
        }
    }
    pub async fn read_output(&self, req: &Request, args: &Value) -> Result<Value> {
        let mut offset = self
            .offset(args)?
            .unwrap_or_else(|| self.state.lock().start());
        let mut max = number(args, "max_bytes", 1, 65536, 16384)? as usize;
        // A page of one-byte frames with both metadata arrays must fit the 4 MiB IPC limit.
        if args["include_line_meta"] == true || args["include_spans"] == true {
            max = max.min(16384);
        }
        if args.get("tail_lines").is_some() {
            let mut remaining = number(args, "tail_lines", 1, 10000, 0)?;
            let s = self.state.lock();
            for i in (0..s.bytes.len().saturating_sub(1)).rev() {
                if s.bytes[i] == b'\n' || s.bytes[i] == b'\r' && s.bytes[i + 1] != b'\n' {
                    remaining -= 1;
                    if remaining == 0 {
                        offset = offset.max(s.start() + i as u64 + 1);
                        break;
                    }
                }
            }
        }
        let seconds = seconds(args, "wait_seconds", 0., 30., 0.)?;
        let idle = Duration::from_millis(number(args, "idle_ms", 0, 5000, 0)?);
        let encoding = text(args, "encoding", Some("utf-8"))?;
        let align = encoding == "utf-8" && args["align_utf8"] != false;
        let deadline = Instant::now() + seconds + idle;
        let mut chunk = self.read(offset, max, seconds, req, align).await?;
        if !idle.is_zero() && !chunk.bytes.is_empty() && !chunk.more {
            while chunk.bytes.len() < max && chunk.connected && Instant::now() < deadline {
                let extra = self
                    .read(
                        chunk.next,
                        max - chunk.bytes.len(),
                        idle.min(deadline.saturating_duration_since(Instant::now())),
                        req,
                        align,
                    )
                    .await?;
                if extra.bytes.is_empty() {
                    break;
                }
                chunk = self.read(offset, max, Duration::ZERO, req, align).await?;
                if chunk.more {
                    break;
                }
            }
        }
        let text = decode(&chunk.bytes, encoding)?;
        let mut out = json!({"port":self.name,"text":if args["strip_ansi"]!=false{journal::strip_ansi(&text)}else{text},
            "cursor":self.cursor(chunk.next),"bytes_lost":chunk.lost,"has_more":chunk.more,
            "connected":chunk.connected,"suspended":chunk.suspended,"error":chunk.error,
            "first_ts_ms":chunk.spans.first().map(|s|s.ts_ms),"last_ts_ms":chunk.spans.last().map(|s|s.ts_ms)});
        if args["include_line_meta"] == true {
            out["lines"] = Value::Array(chunk.lines(encoding, args["strip_ansi"] != false)?);
        }
        if args["include_base64"] == true {
            out["base64"] = json!(STANDARD.encode(&chunk.bytes));
        }
        if args["include_spans"] == true {
            out["spans"] = json!(chunk.spans);
        }
        Ok(out)
    }

    pub async fn write(
        self: &Arc<Self>,
        req: &Request,
        op: &str,
        data: Vec<u8>,
        exec: Option<&str>,
    ) -> Result<(u64, u64)> {
        self.write_with_intent(req, op, data, exec, None, &Value::Null)
            .await
    }
    async fn write_with_intent(
        self: &Arc<Self>,
        req: &Request,
        op: &str,
        data: Vec<u8>,
        exec: Option<&str>,
        intent: Option<CommandIntent>,
        args: &Value,
    ) -> Result<(u64, u64)> {
        if !(1..=PAGE).contains(&data.len()) {
            return Err("Encoded input must be 1..65536 bytes".into());
        }
        let delay = if matches!(op, "send" | "send_bytes") && !args.is_null() {
            let s = self.state.lock();
            let configured = |key: &str| s.profile[key].as_u64().unwrap_or(0);
            (
                number(
                    args,
                    "char_delay_ms",
                    0,
                    100,
                    configured("send_delay_char_ms"),
                )?,
                number(
                    args,
                    "line_delay_ms",
                    0,
                    2000,
                    configured("send_delay_line_ms"),
                )?,
            )
        } else {
            (0, 0)
        };
        let writer = self
            .reserve(req, op, &data, &Value::Null, intent.as_ref())
            .await?;
        let exec = exec.map(str::to_owned);
        blocking(move || {
            writer.transmit(&data, writer.seq, exec.as_deref(), intent.as_ref(), delay)?;
            Ok((writer.cursor, writer.seq))
        })
        .await
    }
    pub async fn send(self: &Arc<Self>, req: &Request, op: &str, args: &Value) -> Result<Value> {
        let encoding = text(args, "encoding", Some("utf-8"))?;
        let data = if op == "send_bytes" || args.get("base64").is_some() {
            let key = if op == "send_bytes" {
                "base64_data"
            } else {
                "base64"
            };
            STANDARD
                .decode(text(args, key, None)?)
                .map_err(|e| ErrorPayload::invalid(key, e))?
        } else {
            let input = text(args, "text", if op == "execute" { None } else { Some("") })?;
            let newline = text(
                args,
                "newline",
                Some(if op == "execute" { "\r" } else { "" }),
            )?;
            encode(&format!("{input}{newline}"), encoding)?
        };
        if op != "execute" {
            let written = data.len();
            let intent = CommandIntent::parse(args)?;
            let (_, seq) = self
                .write_with_intent(req, op, data, None, Some(intent), args)
                .await?;
            let end = self.state.lock().end;
            return Ok(
                json!({"port":self.name,"written":written,"write_sequence":seq,"cursor_end":self.cursor(end)}),
            );
        }
        self.execute(req, args, Some(data)).await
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
        "utf-8" | "utf8" => Ok(String::from_utf8_lossy(bytes).into_owned()),
        #[cfg(windows)]
        "gb18030" | "gbk" => gb18030::decode(bytes),
        #[cfg(windows)]
        _ => Err("Unknown encoding".into()),
        #[cfg(not(windows))]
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
        "utf-8" | "utf8" | "ascii" | "us-ascii" => Ok(text.as_bytes().to_vec()),
        #[cfg(windows)]
        "gb18030" | "gbk" => gb18030::encode(text),
        #[cfg(windows)]
        _ => Err("Unknown encoding".into()),
        #[cfg(not(windows))]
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
#[cfg(windows)]
mod gb18030 {
    use super::*;
    use windows_sys::Win32::Globalization::{MultiByteToWideChar, WideCharToMultiByte};
    const GB18030: u32 = 54936;
    pub(super) fn decode(input: &[u8]) -> Result<String> {
        if input.is_empty() {
            return Ok(String::new());
        }
        let mut output = vec![0u16; input.len()];
        let n = unsafe {
            MultiByteToWideChar(
                GB18030,
                0,
                input.as_ptr(),
                input.len() as i32,
                output.as_mut_ptr(),
                output.len() as i32,
            )
        };
        if n == 0 {
            return Err(ErrorPayload::invalid(
                "encoding",
                io::Error::last_os_error(),
            ));
        }
        Ok(String::from_utf16_lossy(&output[..n as usize]))
    }
    pub(super) fn encode(input: &str) -> Result<Vec<u8>> {
        if input.is_empty() {
            return Ok(Vec::new());
        }
        let wide = input.encode_utf16().collect::<Vec<_>>();
        let mut output = vec![0; wide.len() * 4];
        let n = unsafe {
            WideCharToMultiByte(
                GB18030,
                0,
                wide.as_ptr(),
                wide.len() as i32,
                output.as_mut_ptr(),
                output.len() as i32,
                std::ptr::null(),
                std::ptr::null_mut(),
            )
        };
        if n == 0 {
            return Err(ErrorPayload::invalid(
                "encoding",
                io::Error::last_os_error(),
            ));
        }
        output.truncate(n as usize);
        Ok(output)
    }
}
