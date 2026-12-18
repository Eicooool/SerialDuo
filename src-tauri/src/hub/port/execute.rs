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
    fn matches(&self, value: &str) -> Option<&str> {
        self.literals
            .iter()
            .filter_map(|s| value.find(s).map(|pos| (pos, s.as_str())))
            .chain(
                self.regex
                    .iter()
                    .filter_map(|r| r.find(value).map(|m| (m.start(), r.as_str()))),
            )
            .min_by_key(|(pos, _)| *pos)
            .map(|(_, pattern)| pattern)
    }
}

impl Port {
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
        let offset = if wait_only { self.offset(args)? } else { None };
        let id = Uuid::new_v4().simple().to_string();
        let local = Request {
            cancel: req.cancel.child_token(),
            ..req.clone()
        };
        let (initial, interruption, lock) = {
            let mut s = self.state.lock();
            let mut lock = None;
            if !wait_only {
                self.writable(&s, req, "execute")?;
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
            let info = json!({"exec_id":id,"owner":req.owner,"client_name":self.sessions.label(&req.owner),
                "command_preview":command.chars().take(128).collect::<String>(),"started_at_ms":now(),
                "expect_summary":conditions.literals.first().map(String::as_str).or_else(||conditions.regex.as_ref().map(regex::Regex::as_str))});
            s.executing.insert(id.clone(), (info, local.cancel.clone()));
            self.changed_state(&s);
            (
                (offset.unwrap_or(s.end), s.sequence),
                s.interruption.clone(),
                lock,
            )
        };
        let result = async {
            let mut output = Output::new((args["capture"] == true).then(|| (self.logs.read().clone(), self.name.clone())));
            let (mut cursor, seq) = if let Some(data) = data {
                match self.write(&local, "execute", data, Some(&id)).await {
                    Ok(v) => v,
                    Err(e) if e.code != PartialWrite && (interruption.is_cancelled() || local.cancel.is_cancelled()) => initial,
                    Err(e) => return Err(e),
                }
            } else {
                initial
            };
            let deadline = Instant::now() + timeout;
            let mut last = Instant::now();
            let mut previous = Vec::new();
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
                let until = conditions.idle.map(|ms| (last + ms).min(deadline)).unwrap_or(deadline);
                let wait = until.saturating_duration_since(Instant::now());
                let chunk = match self.read(cursor, PAGE, wait, &local, false).await {
                    Ok(chunk) => chunk,
                    Err(e) if e.code == OperationCancelled && !req.cancel.is_cancelled() => break "cancelled",
                    Err(e) => return Err(e),
                };
                cursor = chunk.next;
                if chunk.lost > 0 {
                    previous.clear();
                    echo = false;
                }
                if !chunk.bytes.is_empty() {
                    last = Instant::now();
                    previous.extend_from_slice(&chunk.bytes);
                    output.push(&chunk.bytes, chunk.lost);
                    req.received.store(output.received, Ordering::Relaxed);
                    let value = decode(&previous, encoding)?;
                    let value = if args["strip_ansi"] == false { value } else { journal::strip_ansi(&value) };
                    let value = if echo {
                        if command.starts_with(&value) {
                            ""
                        } else if let Some(tail) = value.strip_prefix(command).filter(|v| v.starts_with(['\r', '\n'])) {
                            tail.trim_start_matches(['\r', '\n'])
                        } else {
                            echo = false;
                            &value
                        }
                    } else {
                        &value
                    };
                    matched = conditions.matches(value);
                    if matched.is_some() {
                        break "matched";
                    }
                    if previous.len() > PAGE {
                        previous.drain(..previous.len() - PAGE);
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
        .await;
        let mut s = self.state.lock();
        s.executing.remove(&id);
        if lock == Some(s.acquired_at_ms) && s.owner.as_deref() == Some(&req.owner) {
            self.set_holder(&mut s, None, 0);
            self.lock_event(&mut s, &req.owner);
        } else {
            self.changed_state(&s);
        }
        result
    }
}
