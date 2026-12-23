use super::*;
use std::future::Future;

pub(super) fn description<'a>(args: &'a Value, key: &str, limit: usize) -> Result<&'a str> {
    let value = text(args, key, None)?;
    if value.trim().is_empty() || value.chars().count() > limit {
        return Err(ErrorPayload::invalid(
            key,
            format!("expected 1..{limit} characters of non-blank text"),
        ));
    }
    Ok(value)
}

pub(super) struct CommandIntent {
    purpose: Option<String>,
    expected_result: Option<String>,
}

impl CommandIntent {
    pub(super) fn parse(args: &Value) -> Result<Self> {
        let optional = |key| {
            args.get(key)
                .map(|_| description(args, key, 256).map(str::to_owned))
                .transpose()
        };
        Ok(Self {
            purpose: optional("purpose")?,
            expected_result: optional("expected_result")?,
        })
    }

    pub(super) fn attach(&self, port: &Port, target: &mut Value) {
        if (self.purpose.is_none() && self.expected_result.is_none())
            || port.access.read().settings["ai_command_intent"] == false
        {
            return;
        }
        if let Some(value) = &self.purpose {
            target["purpose"] = json!(value);
        }
        if let Some(value) = &self.expected_result {
            target["expected_result"] = json!(value);
        }
    }
}

#[derive(Serialize)]
pub(super) struct Activity {
    owner: String,
    client_name: String,
    message: String,
    pub(super) expires_at_ms: i64,
}

struct ReadGuard<'a> {
    port: &'a Port,
    key: (String, u64),
}

impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.port.state.lock();
        if state.ai_reads.remove(&self.key).is_some() {
            self.port.changed_state(&state);
        }
    }
}

impl Port {
    pub(super) fn require_ai_report(&self, op: &str) -> Result<()> {
        let key = match op {
            "report_activity" => "ai_activity",
            "annotate_log" => "ai_annotations",
            "report_finding" => "ai_findings",
            _ => return Ok(()),
        };
        if self.access.read().settings[key] == false {
            return Err(PermissionDenied.error(
                format!("{op} is disabled in settings"),
                json!({"port":self.name,"op":op,"setting":key}),
            ));
        }
        Ok(())
    }

    pub(super) fn require_mcp(&self, req: &Request, op: &str) -> Result<()> {
        req.check()?;
        if !req.owner.starts_with("mcp:")
            || !self
                .sessions
                .clients
                .lock()
                .get(&req.owner)
                .is_some_and(|client| client["role"] == "mcp")
        {
            return Err(req.denied(&self.name, "", op));
        }
        Ok(())
    }

    pub async fn observe_read(
        &self,
        req: &Request,
        op: &str,
        work: impl Future<Output = Result<Value>>,
    ) -> Result<Value> {
        if !req.owner.starts_with("mcp:") || !matches!(op, "read_output" | "search_history") {
            return work.await;
        }
        let observe = async {
            tokio::time::sleep(Duration::from_millis(180)).await;
            let _read = {
                let mut state = self.state.lock();
                if self.stopped.is_cancelled()
                    || self.access.read().settings["ai_activity"] == false
                    || self.require_mcp(req, op).is_err()
                {
                    return;
                }
                let key = (req.owner.clone(), req.id);
                let info = json!({"owner":req.owner,"client_name":self.sessions.label(&req.owner),"op":op});
                state.ai_reads.insert(key.clone(), info);
                self.changed_state(&state);
                ReadGuard { port: self, key }
            };
            req.cancel.cancelled().await;
        };
        // Cancelling the indicator leaves the read's own cancellation behavior intact.
        tokio::pin!(work);
        tokio::select! {
            biased;
            result = &mut work => result,
            _ = observe => work.await,
        }
    }

    pub fn report_activity(&self, req: &Request, args: &Value) -> Result<Value> {
        // Serialize registration with leave so a disconnected session cannot reappear.
        let mut state = self.state.lock();
        self.require_mcp(req, "report_activity")?;
        if self.stopped.is_cancelled() {
            return Err(self.not_connected(&state));
        }
        let done = match args.get("done") {
            None => false,
            Some(Value::Bool(value)) => *value,
            Some(_) => return Err(ErrorPayload::invalid("done", "expected boolean")),
        };
        if done {
            if args.get("message").is_some() || args.get("ttl_seconds").is_some() {
                return Err(ErrorPayload::invalid(
                    "done",
                    "omit message and ttl_seconds when clearing activity",
                ));
            }
            if state.ai_activities.remove(&req.owner).is_some() {
                self.changed_state(&state);
            }
        } else {
            self.require_ai_report("report_activity")?;
            let message = description(args, "message", 160)?;
            let ttl = number(args, "ttl_seconds", 5, 300, 60)?;
            let activity = Activity {
                owner: req.owner.clone(),
                client_name: self.sessions.label(&req.owner),
                message: message.to_owned(),
                expires_at_ms: now() + ttl as i64 * 1000,
            };
            state.ai_activities.insert(req.owner.clone(), activity);
            self.changed_state(&state);
        }
        Ok(json!({"port":self.name,"active":!done}))
    }
}
