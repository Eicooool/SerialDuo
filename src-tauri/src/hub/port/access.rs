use super::*;
use regex::Regex;

pub(super) struct Access {
    pub(super) settings: Value,
    timeout: u64,
    pub(super) ttl: u64,
    danger: Vec<(String, Regex)>,
}

impl Access {
    pub(super) fn new(settings: &Value) -> Result<Self> {
        let mut danger = Vec::new();
        for rule in settings["dangerous_command_patterns"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let pattern = rule.as_str().ok_or("Expected a command pattern")?;
            // A word boundary after '/' or '=' misses an end of line and absolute paths.
            let effective = if pattern
                == r"(?i)\b(flash_erase|mkfs|dd\s+if=|rm\s+-rf\s+/|format|erase_all)\b"
            {
                r"(?i)\b((flash_erase|mkfs|format|erase_all)\b|dd\s+if=|rm\s+-rf\s+/)"
            } else {
                pattern
            };
            danger.push((
                pattern.into(),
                Regex::new(effective)
                    .map_err(|e| ErrorPayload::invalid("dangerous_command_patterns", e))?,
            ));
        }
        Ok(Self {
            settings: settings.clone(),
            timeout: settings["approval_timeout_seconds"].as_u64().unwrap_or(30),
            ttl: settings["lock_ttl_seconds"].as_u64().unwrap_or(300),
            danger,
        })
    }
}

impl State {
    pub(super) fn renew(&mut self, owner: &str) {
        if self.owner.as_deref() == Some(owner) && self.lock_ttl > 0 {
            self.expires_at_ms = Some(now() + self.lock_ttl);
        }
    }
    pub(super) fn track_input(&mut self, bytes: &[u8]) {
        for &b in bytes {
            match b {
                b'\r' | b'\n' | 3 | 21 => self.input_line.clear(),
                8 | 127 => {
                    self.input_line.pop();
                }
                _ => self.input_line.push(b),
            }
        }
        self.input_line
            .drain(..self.input_line.len().saturating_sub(4096));
    }
}

impl Port {
    pub fn update_access(&self, cfg: &Shared) -> Result<()> {
        let access = Access::new(&cfg.settings)?;
        let id = self.state.lock().profile["id"].clone();
        let profile = cfg
            .devices()
            .iter()
            .find(|p| p["id"] == id)
            .unwrap_or(&Value::Null);
        let mut watcher = trigger::Watcher::new(profile, &cfg.settings)?;
        let mut state = self.state.lock();
        let mut current = self.access.write();
        let profile_changed = state.profile != *profile;
        if profile_changed
            || current.settings["dangerous_command_patterns"]
                != cfg.settings["dangerous_command_patterns"]
        {
            std::mem::take(&mut state.authority).cancel();
            state.grants.clear();
        }
        if profile_changed {
            state.boot_patterns = Self::boot_patterns(&profile["boot_patterns"]);
            state.profile = profile.clone();
        }
        if profile_changed
            || ["error_words", "warning_words", "encoding"]
                .iter()
                .any(|&k| current.settings[k] != cfg.settings[k])
        {
            let previous = state.watcher.as_ref().unwrap();
            watcher.error_count = previous.error_count;
            watcher.warning_count = previous.warning_count;
            state.watcher = Some(watcher);
        }
        *current = access;
        if profile_changed {
            self.changed_state(&state);
        }
        Ok(())
    }
    fn locked(&self, s: &State) -> ErrorPayload {
        WriteLocked.error("Write lock required, bytes were not sent",json!({"port":self.name,"holder":s.owner,
            "holder_name":s.owner.as_deref().map(|id|self.label(s,id)),"expires_at_ms":s.expires_at_ms}))
    }
    pub(super) fn not_connected(&self, s: &State) -> ErrorPayload {
        if let Some(v) = &s.suspended {
            return PortSuspended.error(
                "Serial device is suspended",
                json!({"port":self.name,"reason":v.reason,"holder":v.holder,"since_ms":v.since_ms}),
            );
        }
        PortDisconnected.error(
            "Serial device is disconnected",
            json!({"port":self.name,"last_error":s.error}),
        )
    }
    pub(super) fn writable(&self, s: &State, req: &Request, op: &str) -> Result<()> {
        req.check()?;
        if s.device.is_none() && !(op == "resume_port" && s.suspended.is_some()) {
            return Err(self.not_connected(s));
        }
        if req.owner != "gui" && s.policy == "read_only" {
            return Err(req.denied(&self.name, &s.policy, op));
        }
        if (s.owner.is_some() || s.policy == "exclusive") && s.owner.as_deref() != Some(&req.owner)
        {
            return Err(self.locked(s));
        }
        Ok(())
    }
    pub(super) fn lock_event(&self, s: &mut State, actor: &str) -> Value {
        let out = json!({"port":self.name,"input_mode":if s.owner.is_some(){"locked"}else{"shared"},"write_lock":s.owner,"expires_at_ms":s.expires_at_ms,"connected":s.device.is_some()});
        self.record(s,Kind::LockChange,&[],actor,Some(json!({"owner":s.owner,"client_name":s.owner.as_deref().map(|o|self.label(s,o)),
            "acquired_at_ms":s.owner.as_ref().map(|_|s.acquired_at_ms),"expires_at_ms":s.expires_at_ms,"permission_policy":s.policy})));
        self.changed_state(s);
        out
    }
    pub(super) fn set_holder(&self, s: &mut State, target: Option<&str>, ttl: u64) {
        if s.owner.as_deref() != target {
            std::mem::take(&mut s.authority).cancel();
        }
        s.owner = target.map(str::to_owned);
        s.acquired_at_ms = now();
        s.lock_ttl = ttl as i64 * 1000;
        s.expires_at_ms = (ttl > 0).then_some(s.acquired_at_ms + s.lock_ttl);
    }
    pub fn change_lock(&self, req: &Request, op: &str, args: &Value) -> Result<Value> {
        let mut s = self.state.lock();
        let target = text(args, "target", Some(&req.owner))?;
        let takeover = args["force_takeover"] == true;
        if req.owner != "gui" && (target != req.owner || takeover) {
            return Err(req.denied(&self.name, &s.policy, op));
        }
        if op == "lock_port" {
            if s.device.is_none() && s.suspended.is_none() {
                return Err(self.not_connected(&s));
            }
            if req.owner != "gui" && s.policy == "read_only" {
                return Err(req.denied(&self.name, &s.policy, op));
            }
            if !takeover && s.owner.as_deref().is_some_and(|h| h != target) {
                return Err(self.locked(&s));
            }
            if target != req.owner
                && !s.clients.contains_key(target)
                && !self.sessions.clients.lock().contains_key(target)
            {
                return Err("Client is offline".into());
            }
            if s.writing || (!takeover && !s.queue.is_empty()) {
                return Err(PortBusy.error(
                    "Pending serial writes",
                    json!({"port":self.name,"blockers":["write_queue"]}),
                ));
            }
            let ttl = number(args, "ttl_seconds", 10, 3600, self.access.read().ttl)?;
            if takeover {
                if let Some(h) = s.owner.as_deref().filter(|o| *o != target) {
                    self.sessions.events.emit(
                        "lock_revoked",
                        &self.name,
                        json!({"previous_holder":h,"new_holder":target}),
                    );
                }
                s.policy = "exclusive".into();
                s.grants.clear();
            }
            self.set_holder(
                &mut s,
                Some(target),
                if target == "gui" && args.get("ttl_seconds").is_none() {
                    0
                } else {
                    ttl
                },
            );
        } else {
            if (req.owner != "gui" || args.get("target").is_some())
                && s.owner.as_deref().is_some_and(|o| o != target)
            {
                return Err(self.locked(&s));
            }
            self.set_holder(&mut s, None, 0);
        }
        Ok(self.lock_event(&mut s, &req.owner))
    }
    pub fn set_policy(&self, req: &Request, args: &Value) -> Result<Value> {
        let mut s = self.state.lock();
        if req.owner != "gui" {
            return Err(req.denied(&self.name, &s.policy, "set_permission_policy"));
        }
        let policy = text(args, "policy", None)?;
        if !matches!(
            policy,
            "read_only" | "approve_write" | "shared" | "exclusive"
        ) {
            return Err(ErrorPayload::invalid("policy", "unknown permission policy"));
        }
        std::mem::take(&mut s.authority).cancel();
        s.policy = policy.into();
        s.grants.clear();
        self.changed_state(&s);
        Ok(json!({"port":self.name,"permission_policy":policy}))
    }
    pub fn tick(&self) {
        let mut s = self.state.lock();
        let time = now();
        s.grants.retain(|_, t| *t > time);
        if s.expires_at_ms.is_some_and(|t| t <= time) {
            self.set_holder(&mut s, None, 0);
            self.lock_event(&mut s, "");
        }
        if let Some(v) = s.suspended.as_mut() {
            if !v.warned && v.expires_at_ms <= time {
                v.warned = true;
                self.sessions.events.emit(
                    "suspend_timeout_warning",
                    &self.name,
                    json!({"reason":v.reason,"since_ms":v.since_ms}),
                );
            }
        }
    }
    pub(super) async fn approve(
        &self,
        req: &Request,
        op: &str,
        summary: &str,
        len: usize,
        rule: Option<&str>,
    ) -> Result<()> {
        let id = format!("apr_{}", Uuid::new_v4().simple());
        let timeout = self.access.read().timeout;
        let denied = |reason: &str| {
            ApprovalDenied.error(
                "Write approval denied",
                json!({"approval_id":id,"reason":reason}),
            )
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        let (client_name, interruption, authority, notes) = {
            let s = self.state.lock();
            self.writable(&s, req, op)?;
            (
                self.label(&s, &req.owner),
                s.interruption.clone(),
                s.authority.clone(),
                s.profile["notes"].clone(),
            )
        };
        self.sessions.approvals.lock().insert(id.clone(), tx);
        let data = json!({"approval_id":id,"port":self.name,"owner":req.owner,"client_name":client_name,"op":op,
            "summary":summary.chars().take(512).collect::<String>(),"byte_len":len,"matched_danger_rule":rule,
            "profile_notes":notes,"expires_at_ms":now()+timeout as i64*1000});
        let Some(gui) = self.sessions.events.request_approval(&self.name, data) else {
            self.sessions.approvals.lock().remove(&id);
            return Err(denied("no_gui"));
        };
        let result = tokio::select! {
            biased;
            _=req.cancel.cancelled()=>Err(req.cancelled()),
            _=self.stopped.cancelled()=>Err(self.not_connected(&self.state.lock())),
            _=gui.cancelled()=>Err(denied("no_gui")),
            _=authority.cancelled()=>Err(self.writable(&self.state.lock(),req,op).err().unwrap_or_else(||req.cancelled())),
            _=interruption.cancelled(),if op!="resume_port"=>Err(self.not_connected(&self.state.lock())),
            answer=rx=>answer.ok().flatten().ok_or_else(||denied("user_rejected")),
            _=tokio::time::sleep(Duration::from_secs(timeout))=>Err(ApprovalTimeout.error("Write approval timed out",json!({"approval_id":id,"timeout_seconds":timeout}))),
        };
        self.sessions.approvals.lock().remove(&id);
        self.sessions.events.emit(
            "approval_resolved",
            &self.name,
            json!({"approval_id":id,"resolved":true}),
        );
        let minutes = result?;
        let mut s = self.state.lock();
        self.writable(&s, req, op)?;
        if authority.is_cancelled() {
            return Err(req.cancelled());
        }
        if minutes > 0 {
            s.grants
                .insert(req.owner.clone(), now() + minutes as i64 * 60000);
        }
        Ok(())
    }
    pub(super) fn needs_approval(&self, s: &State, req: &Request) -> bool {
        req.owner != "gui"
            && s.policy == "approve_write"
            && !s.grants.get(&req.owner).is_some_and(|v| *v > now())
    }

    // Inspect the actual bytes at the head of the queue so split writes cannot bypass a rule.
    pub(super) async fn reserve(
        &self,
        req: &Request,
        op: &str,
        data: &[u8],
        controls: &Value,
    ) -> Result<(Arc<dyn Device>, u64, u64, u32)> {
        let ticket = {
            let mut s = self.state.lock();
            self.writable(&s, req, op)?;
            if s.queue.len() >= 64 {
                return Err(WriteQueueFull.error(
                    "Serial write queue is full",
                    json!({"port":self.name,"limit":64}),
                ));
            }
            if op == "reconfigure_port" && (s.writing || !s.queue.is_empty()) {
                return Err(PortBusy.error(
                    "Pending serial writes",
                    json!({"port":self.name,"blockers":["write_queue"]}),
                ));
            }
            s.ticket += 1;
            let ticket = s.ticket;
            s.queue.push_back((ticket, req.owner.clone()));
            ticket
        };
        let mut approved = false;
        let result = loop {
            let changed = self.changed.notified();
            let prompt = {
                let mut s = self.state.lock();
                if let Err(e) = self.writable(&s, req, op) {
                    break Err(e);
                }
                if !s.queue.iter().any(|(t, _)| *t == ticket) {
                    break Err(req.cancelled());
                }
                if !s.writing && s.queue.front().unwrap().0 == ticket {
                    let summary = if data.is_empty() {
                        controls.to_string()
                    } else {
                        String::from_utf8_lossy(data).into_owned()
                    };
                    let rule = if req.owner != "gui" && !approved && !data.is_empty() {
                        let combined =
                            format!("{}{summary}", String::from_utf8_lossy(&s.input_line));
                        self.access
                            .read()
                            .danger
                            .iter()
                            .find(|(_, re)| re.is_match(&summary) || re.is_match(&combined))
                            .map(|(rule, _)| rule.clone())
                    } else {
                        None
                    };
                    if !approved && (rule.is_some() || self.needs_approval(&s, req)) {
                        Some((summary, rule))
                    } else {
                        s.queue.pop_front();
                        s.writing = true;
                        if !data.is_empty() {
                            s.sequence += 1;
                        }
                        break Ok((
                            s.device.as_ref().unwrap().clone(),
                            s.end,
                            s.sequence,
                            s.config.baudrate,
                        ));
                    }
                } else {
                    None
                }
            };
            if let Some((summary, rule)) = prompt {
                if let Err(e) = self
                    .approve(req, op, &summary, data.len(), rule.as_deref())
                    .await
                {
                    break Err(e);
                }
                approved = true;
            } else {
                tokio::select! {_=changed=>(),_=req.cancel.cancelled()=>()}
            }
        };
        if result.is_err() {
            self.state.lock().queue.retain(|(t, _)| *t != ticket);
            self.changed.notify_waiters();
        }
        result
    }
}
