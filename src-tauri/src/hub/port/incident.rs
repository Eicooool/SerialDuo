use super::*;
impl Port {
    pub(super) fn watch(&self, s: &mut State, bytes: &[u8]) {
        let hits = s
            .watcher
            .as_mut()
            .unwrap()
            .feed(bytes, |line| s.plot.feed(line, s.last_ts));
        for (rule, line) in hits {
            let meta = json!({"label":rule["name"],"note":line,"severity":rule["severity"],"rule_id":rule["id"]});
            if rule["auto_marker"] == true {
                self.record(s, Kind::Marker, &[], "trigger", Some(meta.clone()));
            }
            let mut hit = json!({"port":self.name,"boot_id":s.boot_id,"ts_ms":s.last_ts,"rule_id":rule["id"],
                "rule_name":rule["name"],"severity":rule["severity"],"matched_line":line,"incident_id":null});
            if rule["auto_incident"] == true {
                if self.automatic.try_send((hit.clone(), meta)).is_ok() {
                    continue;
                }
                hit["error"] = json!("Incident queue is full");
            }
            self.sessions.events.emit("trigger", &self.name, hit);
        }
    }
    pub(super) fn watch_incidents(
        self: &Arc<Self>,
        mut rx: tokio::sync::mpsc::Receiver<(Value, Value)>,
    ) {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            while let Some((mut hit, meta)) = rx.recv().await {
                let Some(port) = weak.upgrade() else {
                    break;
                };
                match port.incident(meta).await {
                    Ok(bundle) => hit["incident_id"] = bundle["incident_id"].clone(),
                    Err(e) => hit["error"] = json!(e),
                }
                port.sessions.events.emit("trigger", &port.name, hit);
            }
        });
    }
    async fn incident(&self, meta: Value) -> Result<Value> {
        let (snapshot, profile) = {
            let s = self.state.lock();
            (self.snapshot_locked(&s), s.profile.clone())
        };
        let settings = self.access.read().settings.clone();
        self.sync(None).await?;
        let root = self.logs.read().root.clone();
        blocking(move || trigger::bundle(&root, snapshot, profile, meta, settings)).await
    }
    async fn ai_marker(&self, req: &Request, op: &str, args: &Value) -> Result<Value> {
        self.require_mcp(req, op)?;
        self.require_ai_report(op)?;
        let label = activity::description(args, "label", 120)?;
        let note = if op == "report_finding" || args.get("note").is_some() {
            activity::description(args, "note", 1024)?
        } else {
            ""
        };
        let severity = text(args, "severity", Some("info"))?;
        if !matches!(severity, "info" | "warn" | "error") {
            return Err(ErrorPayload::invalid(
                "severity",
                "expected info, warn or error",
            ));
        }
        let mut meta = json!({"label":label,"note":note,"severity":severity,"ai_kind":"finding"});
        if op == "report_finding" {
            return Ok(meta);
        }

        let seq = number(args, "seq", 1, self.state.lock().seq, 0)?;
        let boot = number(args, "boot_id", 1, u32::MAX.into(), 0)?;
        let quote = activity::description(args, "quote", 240)?;
        self.sync(None).await?;
        let root = self.logs.read().root.clone();
        let query = json!({"port":self.name,"kinds":["rx"]});
        let request = req.clone();
        let snippet = quote.to_owned();
        // One serial read can contain several lines. Accept only one matching RX line.
        let first_seq = blocking(move || {
            let mut found = None;
            journal::visit(&root, &query, true, |line| {
                request.check()?;
                let current = line["seq"].as_u64().unwrap_or(0);
                if current == seq
                    && line["boot_id"] == boot
                    && line["text"].as_str().is_some_and(|s| s.contains(&snippet))
                {
                    if found.is_some() {
                        return Err(ErrorPayload::invalid(
                            "quote",
                            "ambiguous RX line, use a more specific quote",
                        ));
                    }
                    found = Some(line["meta"]["first_seq"].as_u64().unwrap_or(seq));
                }
                Ok(current >= seq)
            })?;
            found.ok_or_else(|| {
                ErrorPayload::invalid("quote", "no matching RX line, check search_history")
            })
        })
        .await?;
        meta["ai_kind"] = json!("annotation");
        meta["target_seq"] = json!(seq);
        if first_seq < seq {
            meta["target_first_seq"] = json!(first_seq);
        }
        meta["target_boot_id"] = json!(boot);
        meta["quote"] = json!(quote);
        Ok(meta)
    }

    pub async fn marker(&self, req: &Request, op: &str, args: &Value) -> Result<Value> {
        let meta = if matches!(op, "annotate_log" | "report_finding") {
            self.ai_marker(req, op, args).await?
        } else {
            trigger::marker(args)?
        };
        if op == "create_incident_bundle" {
            return self.incident(meta).await;
        }
        let mut out = {
            let mut s = self.state.lock();
            req.check()?;
            // The user may disable annotations while the journal is being searched.
            self.require_ai_report(op)?;
            if s.journal.is_none() {
                return Err(PortNotOpen.error("Port is closed", json!({"port":self.name})));
            }
            self.record(&mut s, Kind::Marker, &[], &req.owner, Some(meta.clone()));
            json!({"port":self.name,"seq":s.seq,"boot_id":s.boot_id,"ts_ms":s.last_ts,"incident_id":null,"incident_resource_uri":null})
        };
        if op == "add_marker" && args["create_incident"] == true {
            let bundle = self.incident(meta).await?;
            out["incident_id"] = bundle["incident_id"].clone();
            out["incident_resource_uri"] = bundle["uri"].clone();
        }
        Ok(out)
    }
}
