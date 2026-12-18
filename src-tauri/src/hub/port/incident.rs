use super::*;
impl Port {
    pub(super) fn watch(&self, s: &mut State, bytes: &[u8]) {
        let hits = s.watcher.as_mut().unwrap().feed(bytes);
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
    pub async fn marker(&self, req: &Request, op: &str, args: &Value) -> Result<Value> {
        let meta = trigger::marker(args)?;
        if op == "create_incident_bundle" {
            return self.incident(meta).await;
        }
        let mut out = {
            let mut s = self.state.lock();
            self.record(&mut s, Kind::Marker, &[], &req.owner, Some(meta.clone()));
            json!({"port":self.name,"seq":s.seq,"boot_id":s.boot_id,"ts_ms":s.last_ts,"incident_id":null,"incident_resource_uri":null})
        };
        if args["create_incident"] == true {
            let bundle = self.incident(meta).await?;
            out["incident_id"] = bundle["incident_id"].clone();
            out["incident_resource_uri"] = bundle["uri"].clone();
        }
        Ok(out)
    }
}
