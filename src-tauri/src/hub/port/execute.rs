use super::*;

struct Conditions {
    literals: Vec<String>,
    regex: Option<regex::Regex>,
    idle: Option<Duration>,
}
impl Conditions {
    fn parse(args: &Value) -> Result<Self> {
        let mut literals = Vec::new();
        let pattern = |v: &Value| {
            v.as_str()
                .filter(|s| (1..=2048).contains(&s.chars().count()))
                .map(str::to_owned)
                .ok_or_else(|| ErrorPayload::invalid("expect", "expected 1..2048 characters"))
        };
        if let Some(v) = args.get("expect") {
            literals.push(pattern(v)?);
        }
        if let Some(v) = args.get("expect_any") {
            for value in v
                .as_array()
                .filter(|a| (1..=64).contains(&a.len()))
                .ok_or("Expected 1..64 patterns")?
            {
                literals.push(pattern(value)?);
            }
        }
        let regex = if let Some(v) = args.get("expect_regex") {
            Some(
                regex::Regex::new(&pattern(v)?)
                    .map_err(|e| ErrorPayload::invalid("expect_regex", e))?,
            )
        } else {
            None
        };
        let idle = if args.get("idle_ms").is_some() {
            Some(Duration::from_millis(number(
                args, "idle_ms", 50, 30000, 0,
            )?))
        } else {
            None
        };
        if literals.is_empty() && regex.is_none() && idle.is_none() {
            return Err(ErrorPayload::invalid(
                "expect",
                "at least one match or idle condition is required",
            ));
        }
        Ok(Self {
            literals,
            regex,
            idle,
        })
    }
    fn overlap(&self) -> usize {
        if self.regex.is_some() {
            MATCH_SUFFIX
        } else {
            self.literals
                .iter()
                .map(|s| s.chars().count())
                .max()
                .unwrap_or(0)
                * 4
                + 64
        }
    }
    fn matches(&self, value: &str, trimmed: bool) -> Option<&str> {
        let start = if trimmed {
            value.chars().next().map_or(0, char::len_utf8)
        } else {
            0
        };
        self.literals
            .iter()
            .filter_map(|s| value.find(s).map(|pos| (pos, s.as_str())))
            .chain(
                self.regex
                    .iter()
                    .filter_map(|r| r.find_at(value, start).map(|m| (m.start(), r.as_str()))),
            )
            .min_by_key(|(pos, _)| *pos)
            .map(|(_, pattern)| pattern)
    }
}

// Keep cross-chunk context for the largest supported UTF-8 literal.
pub(super) const MATCH_SUFFIX: usize = 2048 * 4 + 64;

// Filter before trimming so a split CSI or OSC cannot become a visible prompt.
#[derive(Clone, Copy, Default)]
enum Ansi {
    #[default]
    Text,
    Escape,
    Csi,
    Osc,
}
impl Ansi {
    fn visible(&mut self, byte: u8) -> bool {
        use Ansi::*;
        *self = match (*self, byte) {
            (_, 0x1b) => Escape,
            (Osc, 7) => Text,
            (Osc, _) => Osc,
            (Escape, b'[') => Csi,
            (Escape, b']') => Osc,
            (Escape, 0x20..=0x2f) => Escape,
            (Escape, 0x30..=0x7e) => Text,
            (Csi, 0x20..=0x3f) => Csi,
            (Csi, 0x40..=0x7e) => Text,
            _ => {
                *self = Text;
                return true;
            }
        };
        false
    }
}

pub(super) struct Execution<'a> {
    port: &'a Port,
    lock: Option<i64>,
    pub(super) id: String,
    pub(super) req: Request,
    interruption: CancellationToken,
    pub(super) authority: CancellationToken,
    initial: (u64, u64),
}
impl Drop for Execution<'_> {
    fn drop(&mut self) {
        let mut s = self.port.state.lock();
        s.executing.remove(&self.id);
        if s.lock_ttl > 0
            && self.lock == Some(s.acquired_at_ms)
            && s.owner.as_deref() == Some(&self.req.owner)
        {
            self.port.set_holder(&mut s, None, 0);
            self.port.lock_event(&mut s, &self.req.owner);
        } else {
            self.port.changed_state(&s);
        }
    }
}

impl Port {
    pub(super) fn begin_execution(
        &self,
        req: &Request,
        op: &str,
        args: &Value,
        timeout: Duration,
        intent: Option<&CommandIntent>,
        expect: Option<&str>,
    ) -> Result<Execution<'_>> {
        let id = Uuid::new_v4().simple().to_string();
        let local = Request {
            cancel: req.cancel.child_token(),
            ..req.clone()
        };
        let mut s = self.state.lock();
        let mut lock = None;
        if op != "wait_for" {
            self.writable(&s, req, op)?;
            if args["exclusive"] == true && s.owner.is_none() {
                if s.writing || !s.queue.is_empty() {
                    return Err(PortBusy.error(
                        "Pending serial writes",
                        json!({"port":self.name,"blockers":["write_queue"]}),
                    ));
                }
                self.set_holder(
                    &mut s,
                    Some(&req.owner),
                    self.access.read().ttl.max(timeout.as_secs() + 1),
                );
                lock = Some(s.acquired_at_ms);
                self.lock_event(&mut s, &req.owner);
            }
        }
        let command = args["text"]
            .as_str()
            .or_else(|| {
                args["steps"]
                    .as_array()?
                    .iter()
                    .find_map(|step| step["text"].as_str())
            })
            .unwrap_or("");
        let mut info = json!({"exec_id":id,"owner":req.owner,"client_name":self.sessions.label(&req.owner),"op":op,
            "command_preview":command.chars().take(128).collect::<String>(),"started_at_ms":now(),"expect_summary":expect});
        if let Some(intent) = intent {
            intent.attach(self, &mut info);
        }
        s.executing.insert(id.clone(), (info, local.cancel.clone()));
        self.changed_state(&s);
        Ok(Execution {
            port: self,
            lock,
            id,
            req: local,
            initial: (s.end, s.sequence),
            interruption: s.interruption.clone(),
            authority: s.authority.clone(),
        })
    }

    pub fn cancel_execution(&self, req: &Request, args: &Value) -> Result<Value> {
        let s = self.state.lock();
        let mut count = 0;
        for (id, (info, token)) in &s.executing {
            if args.get("exec_id").is_none_or(|v| v == id)
                && (req.owner == "gui" || info["owner"] == req.owner)
            {
                token.cancel();
                count += 1;
            }
        }
        Ok(json!({"port":self.name,"cancelled":count}))
    }

    pub async fn execute(
        self: &Arc<Self>,
        req: &Request,
        args: &Value,
        data: Option<Vec<u8>>,
    ) -> Result<Value> {
        let wait_only = data.is_none();
        let intent = data
            .as_ref()
            .map(|_| CommandIntent::parse(args))
            .transpose()?;
        let encoding = text(args, "encoding", Some("utf-8"))?;
        decode(&[], encoding)?;
        let timeout = seconds(
            args,
            "timeout",
            0.1,
            120.,
            if wait_only { 15. } else { 10. },
        )?;
        let conditions = Conditions::parse(args)?;
        let command = args["text"].as_str().unwrap_or("");
        let mut echo = !wait_only && args["ignore_echo"] != false && !command.is_empty();
        let wire_command = if echo {
            encode(command, encoding)?
        } else {
            Vec::new()
        };
        let offset = if wait_only { self.offset(args)? } else { None };
        let execution = self.begin_execution(
            req,
            if wait_only { "wait_for" } else { "execute" },
            args,
            timeout,
            intent.as_ref(),
            conditions
                .literals
                .first()
                .map(String::as_str)
                .or_else(|| conditions.regex.as_ref().map(regex::Regex::as_str)),
        )?;
        let initial = (offset.unwrap_or(execution.initial.0), execution.initial.1);
        let local = &execution.req;
        let interruption = &execution.interruption;
        let mut output = Output::new(
            (args["capture"] == true).then(|| (self.logs.read().clone(), self.name.clone())),
        );
        let (mut cursor, seq) = if let Some(data) = data {
            match self
                .write_with_intent(local, "execute", data, Some(&execution.id), intent, args)
                .await
            {
                Ok(v) => v,
                Err(e)
                    if e.code != PartialWrite
                        && (interruption.is_cancelled() || local.cancel.is_cancelled()) =>
                {
                    initial
                }
                Err(e) => return Err(e),
            }
        } else {
            initial
        };
        let deadline = Instant::now() + timeout;
        let mut last = Instant::now();
        let overlap = conditions.overlap();
        let mut previous = Vec::new();
        let mut ansi = Ansi::default();
        let strip = args["strip_ansi"] != false;
        let mut trimmed = false;
        let mut matched = None;
        let mut drain_to = None;
        let outcome = loop {
            req.check()?;
            if local.cancel.is_cancelled() {
                break "cancelled";
            }
            if interruption.is_cancelled() && !self.stopped.is_cancelled() {
                break "suspended";
            }
            let until = conditions
                .idle
                .map(|ms| (last + ms).min(deadline))
                .unwrap_or(deadline);
            let wait = until.saturating_duration_since(Instant::now());
            let chunk = match self.read(cursor, PAGE, wait, local, false).await {
                Ok(chunk) => chunk,
                Err(e) if e.code == OperationCancelled && !req.cancel.is_cancelled() => {
                    break "cancelled"
                }
                Err(e) => return Err(e),
            };
            cursor = chunk.next;
            if chunk.lost > 0 {
                previous.clear();
                ansi = Ansi::default();
                trimmed = true;
                echo = false;
            }
            if !chunk.bytes.is_empty() {
                last = Instant::now();
                output.push(&chunk.bytes, chunk.lost);
                req.received.store(output.received, Ordering::Relaxed);
            }
            if !chunk.bytes.is_empty()
                && (!conditions.literals.is_empty() || conditions.regex.is_some())
            {
                let start = previous.len();
                if strip && (!matches!(ansi, Ansi::Text) || chunk.bytes.contains(&0x1b)) {
                    previous.extend(chunk.bytes.iter().copied().filter(|&b| ansi.visible(b)));
                } else {
                    previous.extend_from_slice(&chunk.bytes);
                }
                // Delay decoding a long partial echo until it differs or the terminator arrives.
                let prefix = echo
                    && wire_command
                        .get(start..)
                        .is_some_and(|tail| tail.starts_with(&previous[start..]));
                if echo
                    && previous.starts_with(&wire_command)
                    && matches!(previous.get(wire_command.len()), Some(b'\r' | b'\n'))
                {
                    let skip = wire_command.len()
                        + previous[wire_command.len()..]
                            .iter()
                            .take_while(|b| matches!(b, b'\r' | b'\n'))
                            .count();
                    if skip < previous.len() {
                        previous.drain(..skip);
                        echo = false;
                    }
                }
                let value = if prefix {
                    String::new()
                } else {
                    decode(&previous, encoding)?
                };
                let value = if echo {
                    if command.starts_with(&value) {
                        ""
                    } else if let Some(tail) = value
                        .strip_prefix(command)
                        .filter(|v| v.starts_with(['\r', '\n']))
                    {
                        tail.trim_start_matches(['\r', '\n'])
                    } else {
                        echo = false;
                        &value
                    }
                } else {
                    &value
                };
                matched = conditions.matches(value, trimmed);
                if matched.is_some() {
                    break "matched";
                }
                if previous.len() > overlap && (!echo || !value.is_empty()) {
                    previous.drain(..previous.len() - overlap);
                    trimmed = true;
                    echo = false;
                }
            }
            if chunk.suspended {
                break "suspended";
            }
            if !chunk.more && !chunk.connected {
                break "disconnected";
            }
            if !chunk.more && conditions.idle.is_some_and(|ms| last.elapsed() >= ms) {
                break "idle";
            }
            if Instant::now() >= deadline {
                // Drain exactly the data available at the deadline even on a continuously busy UART.
                let end = drain_to.get_or_insert_with(|| self.state.lock().end);
                if cursor >= *end {
                    break "timeout";
                }
            }
            if chunk.more {
                tokio::task::yield_now().await;
            }
        };
        let mut response = {
            let s = self.state.lock();
            let writes = s.sequence.saturating_sub(seq);
            let mut out = json!({"outcome":outcome,"matched_pattern":matched,"cursor":self.cursor(cursor),
                    "input_mode":if s.owner.is_some(){"locked"}else{"shared"},"shared_output":true,
                    "additional_writes_observed":writes,"warning":"Shared output cannot prove command completion or success."});
            if wait_only {
                out["writes_observed"] = json!(writes);
            }
            out
        };
        let options = args.clone();
        blocking(move || {
            output.finish(&options, &mut response)?;
            Ok(response)
        })
        .await
    }
}
