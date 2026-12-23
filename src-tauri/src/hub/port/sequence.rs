use super::*;

// Drop the device handle before waking a close/suspend waiting for the writer.
struct WriteGuard(Arc<Port>);
impl Drop for WriteGuard {
    fn drop(&mut self) {
        let mut state = self.0.state.lock();
        state.writing = false;
        self.0.writer_idle.notify_all();
        self.0.changed.notify_waiters();
    }
}

pub(super) struct Writer {
    pub(super) device: Arc<dyn Device>,
    pub(super) req: Request,
    pub(super) cursor: u64,
    pub(super) seq: u64,
    baud: u32,
    interruption: CancellationToken,
    authority: CancellationToken,
    guard: WriteGuard,
}

impl Writer {
    pub(super) fn new(port: &Arc<Port>, req: &Request, state: &State) -> Self {
        Self {
            device: state.device.as_ref().unwrap().clone(),
            req: req.clone(),
            cursor: state.end,
            seq: state.sequence,
            baud: state.config.baudrate,
            interruption: state.interruption.clone(),
            authority: state.authority.clone(),
            guard: WriteGuard(port.clone()),
        }
    }
    pub(super) fn port(&self) -> &Port {
        &self.guard.0
    }
    pub(super) fn check(&self) -> Result<()> {
        self.req.check()?;
        if self.req.owner != "gui" && self.authority.is_cancelled() {
            return Err(self.req.cancelled());
        }
        if self.interruption.is_cancelled() {
            let port = self.port();
            return Err(port.not_connected(&port.state.lock()));
        }
        Ok(())
    }
    pub(super) fn pause(&self, ms: u64) -> Result<()> {
        if ms > 0 {
            tokio::runtime::Handle::current().block_on(async {
                tokio::select! {
                    _=tokio::time::sleep(Duration::from_millis(ms))=>(),
                    _=self.req.cancel.cancelled()=>(),
                    _=self.interruption.cancelled()=>(),
                    _=self.authority.cancelled(), if self.req.owner != "gui"=>(),
                }
            });
        }
        self.check()
    }
    pub(super) fn transmit(
        &self,
        data: &[u8],
        seq: u64,
        exec: Option<&str>,
        intent: Option<&CommandIntent>,
        (char_ms, line_ms): (u64, u64),
    ) -> Result<()> {
        let port = self.port();
        let req = &self.req;
        let mut deadline = Instant::now() + wire_time(data.len(), self.baud);
        let mut written = 0;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Result<()> {
            while written < data.len() {
                self.check()?;
                let end = if char_ms > 0 {
                    written + 1
                } else if line_ms > 0 {
                    data[written..]
                        .iter()
                        .position(|b| matches!(b, b'\r' | b'\n'))
                        .map_or(data.len(), |i| {
                            let end = written + i + 1;
                            end + usize::from(
                                data[end - 1] == b'\r' && data.get(end) == Some(&b'\n'),
                            )
                        })
                } else {
                    data.len()
                };
                let wait = deadline
                    .checked_duration_since(Instant::now())
                    .ok_or_else(|| ErrorPayload::io(&port.name, "Serial write timed out"))?;
                let n = self
                    .device
                    .write(&data[written..end], wait, &req.cancel)
                    .map_err(|e| {
                        if req.cancel.is_cancelled() {
                            req.cancelled()
                        } else {
                            ErrorPayload::io(&port.name, e)
                        }
                    })?;
                if n == 0 || n > end - written {
                    return Err(ErrorPayload::io(
                        &port.name,
                        "Serial write made no progress",
                    ));
                }
                written += n;
                if written < data.len() {
                    let line_end = data[written - 1] == b'\n'
                        || data[written - 1] == b'\r' && data[written] != b'\n';
                    let ms = char_ms + if line_end { line_ms } else { 0 };
                    if ms > 0 {
                        let before = Instant::now();
                        self.pause(ms)?;
                        deadline += before.elapsed();
                    }
                }
            }
            Ok(())
        }))
        .unwrap_or_else(|_| Err(ErrorPayload::io(&port.name, "Serial writer panicked")));
        let mut s = port.state.lock();
        s.tx_bytes += written as u64;
        if written > 0 {
            s.track_input(&data[..written]);
        }
        let mut meta =
            json!({"bytes_written":written,"total_bytes":data.len(),"write_sequence":seq});
        if let Some(intent) = intent {
            intent.attach(port, &mut meta);
        }
        if let Some(id) = exec {
            meta["exec_id"] = json!(id);
        }
        match result {
            Ok(()) => {
                s.renew(&req.owner);
                port.record(&mut s, Kind::Tx, data, &req.owner, Some(meta));
                Ok(())
            }
            Err(e) => {
                let error = if written > 0 {
                    PartialWrite.error("Partial serial write. Do not retry automatically", json!({"port":port.name,"bytes_written":written,"total_bytes":data.len(),"cause":e.message}))
                } else {
                    e
                };
                meta["code"] = json!(error.code);
                meta["message"] = json!(error.message);
                port.record(
                    &mut s,
                    Kind::TxError,
                    &data[..written],
                    &req.owner,
                    Some(meta),
                );
                Err(error)
            }
        }
    }
}
enum Step {
    Send {
        data: Vec<u8>,
        repeat: u64,
        delay: u64,
    },
    Wait {
        pattern: regex::bytes::Regex,
        timeout: Duration,
    },
    Hardware(hardware::Action),
    Sleep(u64),
}

impl Port {
    fn sequence_steps(&self, args: &Value) -> Result<(Vec<Step>, Vec<u8>)> {
        let items = args["steps"]
            .as_array()
            .filter(|items| (1..=32).contains(&items.len()))
            .ok_or_else(|| ErrorPayload::invalid("steps", "expected 1..32 steps"))?;
        let mut steps = Vec::with_capacity(items.len());
        let mut bytes = Vec::new();
        for item in items {
            let op = text(item, "op", None)?;
            let fields: &[&str] = match op {
                "send" => &["text", "newline", "repeat", "delay_ms"],
                "wait_for" => &["pattern", "regex", "timeout_ms"],
                "control_lines" => &["dtr", "rts", "preset"],
                "send_break" | "sleep" => &["duration_ms"],
                _ => return Err(ErrorPayload::invalid("op", "unsupported sequence step")),
            };
            for key in item.as_object().unwrap().keys() {
                if key != "op" && !fields.contains(&key.as_str()) {
                    return Err(ErrorPayload::invalid(key, "unknown step argument"));
                }
            }
            steps.push(match op {
                "send" => {
                    let newline = text(item, "newline", Some("\r"))?;
                    if !matches!(newline, "" | "\r" | "\n" | "\r\n") {
                        return Err(ErrorPayload::invalid("newline", "invalid line ending"));
                    }
                    let data = format!("{}{newline}", text(item, "text", Some(""))?).into_bytes();
                    let repeat = number(item, "repeat", 1, 256, 1)?;
                    if data.is_empty() || bytes.len() + data.len() * repeat as usize > PAGE {
                        return Err(ErrorPayload::invalid(
                            "steps",
                            "send must be nonempty and total input at most 65536 bytes",
                        ));
                    }
                    for _ in 0..repeat {
                        bytes.extend_from_slice(&data);
                    }
                    Step::Send {
                        data,
                        repeat,
                        delay: number(item, "delay_ms", 0, 120000, 0)?,
                    }
                }
                "wait_for" => {
                    let raw = text(item, "pattern", None)?;
                    if !(1..=2048).contains(&raw.chars().count()) {
                        return Err(ErrorPayload::invalid(
                            "pattern",
                            "expected 1..2048 characters",
                        ));
                    }
                    let expression = match item.get("regex") {
                        None | Some(Value::Bool(false)) => regex::escape(raw),
                        Some(Value::Bool(true)) => raw.to_owned(),
                        _ => return Err(ErrorPayload::invalid("regex", "expected boolean")),
                    };
                    Step::Wait {
                        pattern: regex::bytes::Regex::new(&expression)
                            .map_err(|e| ErrorPayload::invalid("pattern", e))?,
                        timeout: Duration::from_millis(number(
                            item,
                            "timeout_ms",
                            1,
                            120000,
                            3000,
                        )?),
                    }
                }
                "sleep" => Step::Sleep(number(item, "duration_ms", 1, 120000, 0)?),
                _ => Step::Hardware(self.hardware_action(op, item)?),
            });
        }
        Ok((steps, bytes))
    }

    pub async fn run_sequence(self: &Arc<Self>, req: &Request, args: &Value) -> Result<Value> {
        let timeout = seconds(args, "timeout", 0.1, 120., 15.)?;
        let intent = CommandIntent::parse(args)?;
        let (steps, bytes) = self.sequence_steps(args)?;
        let execution =
            self.begin_execution(req, "run_sequence", args, timeout, Some(&intent), None)?;
        let local = &execution.req;
        let id = execution.id.clone();
        let work = async {
            let writer = self
                .reserve(local, "run_sequence", &bytes, args, Some(&intent))
                .await?;
            blocking(move || writer.run(steps, &id, &intent)).await
        };
        tokio::pin!(work);
        // A timeout must cancel and join the writer, including any break/reset cleanup.
        let result = tokio::select! {
            biased;
            result = &mut work => result,
            _ = tokio::time::sleep(timeout) => { local.cancel.cancel(); work.await },
            _ = execution.authority.cancelled() => { local.cancel.cancel(); work.await },
        };
        match result {
            Err(e) if e.code != OperationCancelled => Err(e),
            _ if req.cancel.is_cancelled() => Err(req.cancelled()),
            Err(_) => Ok(self.sequence_result(false, vec![])),
            result => result,
        }
    }

    fn sequence_result(&self, completed: bool, results: Vec<Value>) -> Value {
        json!({"port":self.name, "completed":completed, "steps_run":results.len(), "results":results,
            "cursor_end":self.cursor(self.state.lock().end)})
    }
}

impl Writer {
    fn run(&self, steps: Vec<Step>, id: &str, intent: &CommandIntent) -> Result<Value> {
        let port = self.port();
        let config = port.state.lock().config.clone();
        for step in &steps {
            if let Step::Hardware(action) = step {
                action.validate(&config)?;
            }
        }
        let mut results = Vec::with_capacity(steps.len());
        let mut cursor = self.cursor;
        for step in steps {
            let outcome = (|| -> Result<Value> {
                self.check()?;
                match step {
                    Step::Send {
                        data,
                        repeat,
                        delay,
                    } => {
                        cursor = port.state.lock().end;
                        for i in 0..repeat {
                            let send = self.pause(if i == 0 { 0 } else { delay }).and_then(|_| {
                                let seq = {
                                    let mut state = port.state.lock();
                                    state.sequence += 1;
                                    state.sequence
                                };
                                self.transmit(&data, seq, Some(id), Some(intent), (0, 0))
                            });
                            if let Err(e) = send {
                                if i == 0 {
                                    return Err(e);
                                }
                                let written = i * data.len() as u64
                                    + e.details["bytes_written"].as_u64().unwrap_or(0);
                                return Err(PartialWrite.error("Repeated send interrupted. Do not retry automatically",
                                    json!({"port":port.name,"bytes_written":written,"total_bytes":repeat * data.len() as u64,"cause":e.message})));
                            }
                        }
                        Ok(json!({"op":"send","written":data.len() * repeat as usize}))
                    }
                    Step::Sleep(ms) => {
                        self.pause(ms)?;
                        Ok(json!({"op":"sleep","duration_ms":ms}))
                    }
                    Step::Hardware(action) => {
                        cursor = port.state.lock().end;
                        self.apply(action)
                    }
                    Step::Wait { pattern, timeout } => {
                        let matched = tokio::runtime::Handle::current().block_on(self.wait(
                            &mut cursor,
                            &pattern,
                            timeout,
                        ))?;
                        Ok(
                            json!({"op":"wait_for","outcome":if matched {"matched"} else {"timeout"}, "cursor":port.cursor(cursor)}),
                        )
                    }
                }
            })();
            match outcome {
                Ok(value) => {
                    let timed_out = value["outcome"] == "timeout";
                    results.push(value);
                    if timed_out {
                        return Ok(port.sequence_result(false, results));
                    }
                }
                Err(e) if e.code == OperationCancelled => {
                    return Ok(port.sequence_result(false, results))
                }
                Err(mut e) => {
                    e.details["steps_run"] = json!(results.len());
                    return Err(e);
                }
            }
        }
        Ok(port.sequence_result(true, results))
    }

    async fn wait(
        &self,
        cursor: &mut u64,
        pattern: &regex::bytes::Regex,
        timeout: Duration,
    ) -> Result<bool> {
        let deadline = Instant::now() + timeout;
        let mut bytes = Vec::new();
        let mut trimmed = false;
        loop {
            let wait = deadline.saturating_duration_since(Instant::now());
            let chunk = self
                .port()
                .read(*cursor, PAGE, wait, &self.req, false)
                .await?;
            self.check()?;
            if chunk.lost > 0 {
                return Err(InvalidCursor.error(
                    "Serial data was lost during a sequence",
                    json!({"port":self.port().name,"bytes_lost":chunk.lost}),
                ));
            }
            bytes.extend_from_slice(&chunk.bytes);
            *cursor = chunk.next;
            self.req
                .received
                .fetch_add(chunk.bytes.len() as u64, Ordering::Relaxed);
            if let Some(found) = pattern.find_at(&bytes, usize::from(trimmed)) {
                // Preserve the rest of this RX chunk for the next wait.
                *cursor -= (bytes.len() - found.end()) as u64;
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            if bytes.len() > execute::MATCH_SUFFIX {
                bytes.drain(..bytes.len() - execute::MATCH_SUFFIX);
                trimmed = true;
            }
        }
    }
}
