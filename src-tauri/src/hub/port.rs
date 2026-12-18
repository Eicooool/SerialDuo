use super::capture::Output;
use super::*;
use crate::journal::{EventKind as Kind, Journal, JournalEvent};
use base64::{engine::general_purpose::STANDARD, Engine};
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
    device: Option<Arc<dyn Device>>,
    journal: Option<Journal>,
    error: Option<ErrorPayload>,
    bytes: VecDeque<u8>,
    end: u64,
    tx_bytes: u64,
    sequence: u64,
    seq: u64,
    boot_id: u32,
    rx_marks: VecDeque<(u64, i64)>,
    boot_line: Vec<u8>,
    last_pattern: Option<Instant>,
    executing: BTreeMap<String, Value>,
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
        }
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
        self.queue.clear();
        for (_, (_, cancel)) in std::mem::take(&mut self.clients) {
            cancel.cancel();
        }
    }
}
pub(super) struct Port {
    pub name: String,
    pub epoch: String,
    hwid: Value,
    telnet: Option<String>,
    raw_tcp: Option<String>,
    logs: RwLock<LogConfig>,
    state: Mutex<State>,
    changed: Notify,
    writer_idle: parking_lot::Condvar,
    rx: Mutex<Option<JoinHandle<()>>>,
    pub stopped: CancellationToken,
    pub sessions: Arc<Sessions>,
    boot_patterns: Vec<String>,
}
pub(super) struct Chunk {
    pub bytes: Vec<u8>,
    pub next: u64,
    pub lost: u64,
    pub more: bool,
    pub connected: bool,
    error: Option<ErrorPayload>,
    spans: Vec<Value>,
}

pub(super) fn wire_time(len: usize, baud: u32) -> Duration {
    Duration::from_millis(((len as u64 * 15_000).div_ceil(baud.max(50) as u64) + 3000).max(5000))
}
impl Port {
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
        let patterns = options["boot_patterns"]
            .as_array()
            .cloned()
            .unwrap_or_else(|| {
                json!(["U-Boot ", "Booting Linux", "rst:0x", "RT-Thread"])
                    .as_array()
                    .unwrap()
                    .clone()
            });
        let port = Arc::new(Self {
            name,
            epoch: Uuid::new_v4().simple().to_string(),
            hwid,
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
                device: Some(device.clone()),
                journal: Some(journal),
                seq,
                boot_id,
                policy: text(&options, "permission_policy", Some("shared"))?.into(),
                ..State::default()
            }),
            boot_patterns: patterns
                .into_iter()
                .filter_map(|p| p.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                .collect(),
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
    pub fn changed_state(&self) {
        self.sessions
            .events
            .emit("port_state", &self.name, json!({"epoch":self.epoch}));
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
        if kind == Kind::Rx {
            if s.rx_marks.back().is_some_and(|m| m.1 == e.ts_ms) {
                s.rx_marks.pop_back();
            }
            while s.rx_marks.front().is_some_and(|m| m.0 <= s.start()) || s.rx_marks.len() >= 1000 {
                s.rx_marks.pop_front();
            }
            s.rx_marks.push_back((s.end, e.ts_ms));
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
            j.record(e, bytes);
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
        self.changed_state();
    }
    fn disconnect(&self, s: &mut State, reason: impl std::fmt::Display) {
        s.error = Some(ErrorPayload::io(&self.name, reason));
        self.record(s, Kind::Disconnect, &[], "", Some(json!({"error":s.error})));
        s.stop();
        self.stopped.cancel();
        self.changed_state();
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
                Ok(0) => continue,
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
                        && self.boot_patterns.iter().any(|p| {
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
        {
            let mut s = self.state.lock();
            if let Some(o) = owner {
                self.busy(&s, o)?;
            }
            self.stopped.cancel();
            s.stop();
            self.changed_state();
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
        self.changed_state();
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
        let changed = s.clients.contains_key(owner) || s.owner.as_deref() == Some(owner);
        s.leave(owner);
        if changed {
            self.changed_state();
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
    fn locked(&self, s: &State) -> ErrorPayload {
        WriteLocked.error(
            "Write lock held by another session, bytes were not sent",
            json!({"port":self.name,"holder":s.owner,
            "holder_name":s.owner.as_deref().map(|id|self.label(s,id)),"expires_at_ms":null}),
        )
    }
    fn not_connected(&self, s: &State) -> ErrorPayload {
        PortDisconnected.error(
            "Serial device is disconnected",
            json!({"port":self.name,"last_error":s.error}),
        )
    }
    fn writable(&self, s: &State, req: &Request, op: &str) -> Result<()> {
        req.check()?;
        if s.device.is_none() {
            return Err(self.not_connected(s));
        }
        if req.owner != "gui" && matches!(s.policy.as_str(), "read_only" | "approve_write") {
            return Err(req.denied(&self.name, &s.policy, op));
        }
        if (s.owner.is_some() || s.policy == "exclusive") && s.owner.as_deref() != Some(&req.owner)
        {
            return Err(self.locked(s));
        }
        Ok(())
    }
    pub fn change_lock(&self, req: &Request, op: &str, args: &Value) -> Result<Value> {
        let mut s = self.state.lock();
        let target = text(args, "target", Some(&req.owner))?;
        if req.owner != "gui" && target != req.owner {
            return Err(req.denied(&self.name, &s.policy, op));
        }
        if op == "lock_port" {
            self.writable(&s, req, op)?;
            if target != req.owner
                && !s.clients.contains_key(target)
                && !self.sessions.clients.lock().contains_key(target)
            {
                return Err("Client is offline".into());
            }
            if s.writing || !s.queue.is_empty() {
                return Err(PortBusy.error(
                    "Pending serial writes",
                    json!({"port":self.name,"blockers":["write_queue"]}),
                ));
            }
            s.owner = Some(target.into());
        } else {
            if req.owner != "gui" && s.owner.as_ref().is_some_and(|id| id != &req.owner) {
                return Err(self.locked(&s));
            }
            s.owner = None;
        }
        let out = json!({"port":self.name,"input_mode":if s.owner.is_some(){"locked"}else{"shared"},"write_lock":s.owner,"expires_at_ms":null,"connected":s.device.is_some()});
        self.record(&mut s, Kind::LockChange, &[], &req.owner, Some(out.clone()));
        self.changed_state();
        Ok(out)
    }
    pub fn snapshot(&self) -> Value {
        let s = self.state.lock();
        let (dropped, error) = s.journal.as_ref().map(Journal::status).unwrap_or_default();
        let mut clients = s.clients.values().map(|p| p.0.clone()).collect::<Vec<_>>();
        clients.extend(
            self.sessions
                .clients
                .lock()
                .values()
                .filter(|c| c["role"] == "mcp")
                .cloned(),
        );
        json!({"port":self.name,"config":s.config,"epoch":self.epoch,"hwid":self.hwid,"connected":s.device.is_some(),
            "suspended":false,"suspend_reason":null,"error":s.error,"profile_id":null,"profile_alias":null,
            "boot_id":s.boot_id,"permission_policy":s.policy,
            "input_mode":if s.owner.is_some(){"locked"}else{"shared"},"write_lock":s.owner,
            "write_lock_name":s.owner.as_deref().map(|id|self.label(&s,id)),"write_lock_expires_at_ms":null,
            "active_executions":s.executing.values().collect::<Vec<_>>(),"write_sequence":s.sequence,
            "cursor_start":self.cursor(s.start()),"cursor_end":self.cursor(s.end),"rx_bytes":s.end,"tx_bytes":s.tx_bytes,
            "telnet":self.telnet,"raw_tcp":self.raw_tcp,"terminal_clients":s.clients.len(),"clients":clients,
            "pending_writes":s.queue.len(),"write_in_progress":s.writing,
            "log_path":self.logs.read().root.join(&self.name).join("segments"),"journal_dropped_events":dropped,"journal_error":error,
            "recent_alerts":{"errors":0,"warnings":0,"reboots":s.boot_id.saturating_sub(1)}})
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
        loop {
            let changed = self.changed.notified();
            req.check()?;
            {
                let s = self.state.lock();
                if s.end != offset || s.device.is_none() || until <= tokio::time::Instant::now() {
                    let lost = s.start().saturating_sub(offset);
                    let begin = offset + lost;
                    let pos = (begin - s.start()) as usize;
                    let mut bytes = s
                        .bytes
                        .range(pos..(pos + max).min(s.bytes.len()))
                        .copied()
                        .collect::<Vec<_>>();
                    if align && pos + bytes.len() < s.bytes.len() {
                        if let Err(e) = std::str::from_utf8(&bytes) {
                            if e.error_len().is_none() && e.valid_up_to() > 0 {
                                bytes.truncate(e.valid_up_to());
                            }
                        }
                    }
                    let next = begin + bytes.len() as u64;
                    let mut spans = Vec::new();
                    let mut cursor = begin;
                    for &(end, ts) in &s.rx_marks {
                        if cursor >= next {
                            break;
                        }
                        if end > cursor {
                            spans.push(json!({"offset":cursor-begin,"len":end.min(next)-cursor,"ts_ms":ts}));
                            cursor = end.min(next);
                        }
                    }
                    return Ok(Chunk {
                        bytes,
                        next,
                        lost,
                        more: next < s.end,
                        connected: s.device.is_some(),
                        error: s.error.clone(),
                        spans,
                    });
                }
            }
            tokio::select! {_=changed=>(),_=tokio::time::sleep_until(until)=>(),_=req.cancel.cancelled()=>return Err(req.cancelled())}
        }
    }
    pub async fn read_output(&self, req: &Request, args: &Value) -> Result<Value> {
        let offset = self
            .offset(args)?
            .unwrap_or_else(|| self.state.lock().start());
        let max = number(args, "max_bytes", 1, 65536, 16384)? as usize;
        let seconds = seconds(args, "wait_seconds", 0., 30., 0.)?;
        let idle = Duration::from_millis(number(args, "idle_ms", 0, 5000, 0)?);
        let encoding = text(args, "encoding", Some("utf-8"))?;
        let align = encoding == "utf-8" && args["align_utf8"] != false;
        let mut chunk = self.read(offset, max, seconds, req, align).await?;
        if !idle.is_zero() && !chunk.bytes.is_empty() && !chunk.more {
            while chunk.bytes.len() < max && chunk.connected {
                let extra = self
                    .read(chunk.next, max - chunk.bytes.len(), idle, req, align)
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
            "connected":chunk.connected,"suspended":false,"error":chunk.error,
            "first_ts_ms":chunk.spans.first().map(|s|&s["ts_ms"]),"last_ts_ms":chunk.spans.last().map(|s|&s["ts_ms"])});
        if args["include_base64"] == true {
            out["base64"] = json!(STANDARD.encode(&chunk.bytes));
        }
        if args["include_spans"] == true {
            out["spans"] = json!(chunk.spans);
        }
        Ok(out)
    }

    async fn reserve(&self, req: &Request, op: &str) -> Result<(Arc<dyn Device>, u64, u64, u32)> {
        let ticket = {
            let mut s = self.state.lock();
            self.writable(&s, req, op)?;
            if s.queue.len() >= 64 {
                return Err(WriteQueueFull.error(
                    "Serial write queue is full",
                    json!({"port":self.name,"limit":64}),
                ));
            }
            s.ticket += 1;
            let ticket = s.ticket;
            s.queue.push_back((ticket, req.owner.clone()));
            ticket
        };
        loop {
            let changed = self.changed.notified();
            {
                let mut s = self.state.lock();
                if let Err(e) = self.writable(&s, req, op) {
                    s.queue.retain(|(t, _)| *t != ticket);
                    self.changed.notify_waiters();
                    return Err(e);
                }
                if !s.queue.iter().any(|(t, _)| *t == ticket) {
                    return Err(req.cancelled());
                }
                if !s.writing && s.queue.front().unwrap().0 == ticket {
                    s.queue.pop_front();
                    s.writing = true;
                    if op != "send_break" {
                        s.sequence += 1;
                    }
                    return Ok((
                        s.device.as_ref().unwrap().clone(),
                        s.end,
                        s.sequence,
                        s.config.baudrate,
                    ));
                }
            }
            tokio::select! {_=changed=>(),_=req.cancel.cancelled()=>()}
        }
    }

    pub async fn write(
        self: &Arc<Self>,
        req: &Request,
        op: &str,
        data: Vec<u8>,
        exec: Option<&str>,
    ) -> Result<(u64, u64)> {
        if !(1..=PAGE).contains(&data.len()) {
            return Err("Encoded input must be 1..65536 bytes".into());
        }
        let (device, cursor, seq, baud) = self.reserve(req, op).await?;
        let port = self.clone();
        let req = req.clone();
        let exec = exec.map(str::to_owned);
        blocking(move||{
            let deadline=Instant::now()+wire_time(data.len(),baud);
            let mut written=0;
            let result=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||->Result<()>{
                while written<data.len(){
                    req.check()?;
                    if port.stopped.is_cancelled(){return Err(req.cancelled());}
                    let wait=deadline.checked_duration_since(Instant::now()).ok_or_else(||ErrorPayload::io(&port.name,"Serial write timed out"))?;
                    let n=device.write(&data[written..],wait,&req.cancel).map_err(|e|if req.cancel.is_cancelled(){req.cancelled()}else{ErrorPayload::io(&port.name,e)})?;
                    if n==0 || n>data.len()-written{return Err(ErrorPayload::io(&port.name,"Serial write made no progress"));}
                    written+=n;
                }
                Ok(())
            })).unwrap_or_else(|_|Err(ErrorPayload::io(&port.name,"Serial writer panicked")));
            drop(device);
            let mut s=port.state.lock();
            s.writing=false;port.writer_idle.notify_all();
            s.tx_bytes+=written as u64;
            let mut meta=json!({"bytes_written":written,"total_bytes":data.len(),"write_sequence":seq});
            if let Some(id)=exec{meta["exec_id"]=json!(id);}
            let result=match result{
                Ok(())=>{
                    port.record(&mut s,Kind::Tx,&data,&req.owner,Some(meta));
                    Ok((cursor,seq))
                }
                Err(e)=>{
                    let error=if written>0{PartialWrite.error("Partial serial write. Do not retry automatically",json!({"port":port.name,"bytes_written":written,"total_bytes":data.len(),"cause":e.message}))}else{e};
                    meta["code"]=json!(error.code);
                    meta["message"]=json!(error.message);
                    port.record(&mut s,Kind::TxError,&data[..written],&req.owner,Some(meta));
                    Err(error)
                }
            };
            port.changed.notify_waiters();
            result
        }).await
    }
    pub async fn send_break(self: &Arc<Self>, req: &Request, duration: u64) -> Result<Value> {
        let (device, _, _, _) = self.reserve(req, "send_break").await?;
        let port = self.clone();
        blocking(move||{
            let result=device.set_break(true).and_then(|_|{
                thread::sleep(Duration::from_millis(duration));
                device.set_break(false)
            });
            drop(device);
            let mut s=port.state.lock();
            s.writing=false;port.writer_idle.notify_all();
            port.changed.notify_waiters();
            result.map_err(|e|ErrorPayload::io(&port.name,e))?;
            port.boot(&mut s,"uart_break");
            Ok(json!({"port":port.name,"duration_ms":duration,"boot_id":s.boot_id,"cursor_end":port.cursor(s.end)}))
        }).await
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
            let (_, seq) = self.write(req, op, data, None).await?;
            let end = self.state.lock().end;
            return Ok(
                json!({"port":self.name,"written":written,"write_sequence":seq,"cursor_end":self.cursor(end)}),
            );
        }
        let timeout = seconds(args, "timeout", 0.1, 120., 10.)?;
        let expect = text(args, "expect", None)?;
        if !(1..=2048).contains(&expect.chars().count()) {
            return Err("Invalid expect length".into());
        }
        if args.get("capture").is_some_and(|v| !v.is_boolean()) {
            return Err("capture must be a boolean".into());
        }
        let id = Uuid::new_v4().simple().to_string();
        self.state.lock().executing.insert(id.clone(),json!({"exec_id":id,"owner":req.owner,"client_name":self.sessions.label(&req.owner),
            "command_preview":args["text"].as_str().unwrap_or("").chars().take(128).collect::<String>(),"started_at_ms":now(),"expect_summary":expect}));
        self.changed_state();
        let result=async{
            let (mut cursor,seq)=self.write(req,op,data,Some(&id)).await?;
            let mut output=Output::new((args["capture"]==true).then(||(self.logs.read().clone(),self.name.clone())));
            let deadline=Instant::now()+timeout;
            let mut previous=Vec::new();
            let outcome=loop{
                let wait=deadline.saturating_duration_since(Instant::now());
                let chunk=self.read(cursor,PAGE,wait,req,false).await?;
                cursor=chunk.next;
                if chunk.lost>0{previous.clear();}
                previous.extend_from_slice(&chunk.bytes);
                output.push(&chunk.bytes,chunk.lost);
                let value=decode(&previous,encoding)?;
                let value=if args["strip_ansi"]==false{value}else{journal::strip_ansi(&value)};
                if value.contains(expect){break "matched";}
                previous.drain(..previous.len().saturating_sub(8192));
                if !chunk.more {
                    if !chunk.connected{break "disconnected";}
                    if Instant::now()>=deadline{break "timeout";}
                }
            };
            let mut response={
                let s=self.state.lock();
                json!({"outcome":outcome,"matched_pattern":(outcome=="matched").then_some(expect),"cursor":self.cursor(cursor),
                    "input_mode":if s.owner.is_some(){"locked"}else{"shared"},"shared_output":true,
                    "additional_writes_observed":s.sequence-seq,"warning":"Shared output cannot prove command completion or success."})
            };
            let options=args.clone();
            blocking(move||{output.finish(&options,&mut response)?;Ok(response)}).await
        }.await;
        self.state.lock().executing.remove(&id);
        self.changed_state();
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
