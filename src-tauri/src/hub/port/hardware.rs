use super::*;

pub(super) struct Suspension {
    pub reason: String,
    pub holder: String,
    pub since_ms: i64,
    pub expires_at_ms: i64,
    pub warned: bool,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Step {
    dtr: Option<bool>,
    rts: Option<bool>,
    hold_ms: u64,
}
pub(super) enum Action {
    Break(u64),
    Control(Vec<Step>, bool),
    Configure(Config),
}
fn steps(args: &Value) -> Result<(Vec<Step>, bool)> {
    let lines = args.get("dtr").is_some() || args.get("rts").is_some();
    if u8::from(lines)
        + u8::from(args.get("preset").is_some())
        + u8::from(args.get("steps").is_some())
        != 1
    {
        return Err("Provide control lines, a preset or steps".into());
    }
    if let Some(p) = args.get("preset") {
        let pulse = |dtr, rts, hold_ms| Step {
            dtr: Some(dtr),
            rts: Some(rts),
            hold_ms,
        };
        let mut steps = match p.as_str() {
            Some("esp32_reset") => vec![pulse(false, true, 100)],
            Some("esp32_bootloader") => vec![pulse(false, true, 100), pulse(true, false, 100)],
            Some("stm32_reset" | "rts_reset") => vec![pulse(false, true, 150)],
            Some("dtr_reset") => vec![pulse(true, false, 150)],
            _ => return Err(ErrorPayload::invalid("preset", "unknown reset preset")),
        };
        steps.push(pulse(false, false, 50));
        return Ok((steps, true));
    }
    if lines {
        let flag = |k: &str| {
            args.get(k)
                .map(|v| {
                    v.as_bool()
                        .ok_or_else(|| ErrorPayload::invalid(k, "expected boolean"))
                })
                .transpose()
        };
        return Ok((
            vec![Step {
                dtr: flag("dtr")?,
                rts: flag("rts")?,
                hold_ms: 0,
            }],
            false,
        ));
    }
    let steps: Vec<Step> = serde_json::from_value(args["steps"].clone())?;
    if !(1..=64).contains(&steps.len())
        || steps
            .iter()
            .any(|s| !(10..=2000).contains(&s.hold_ms) || s.dtr.is_none() && s.rts.is_none())
    {
        return Err(ErrorPayload::invalid(
            "steps",
            "expected 1..64 pulses with a line and hold_ms 10..2000",
        ));
    }
    Ok((steps, true))
}

impl Port {
    pub async fn terminal_read(&self, cursor: u64, req: &Request) -> Result<Chunk> {
        loop {
            let changed = self.changed.notified();
            let chunk = self
                .read(cursor, 16384, Duration::from_secs(3600), req, false)
                .await?;
            if !chunk.suspended || !chunk.bytes.is_empty() {
                return Ok(chunk);
            }
            tokio::select! {_=changed=>(),_=req.cancel.cancelled()=>return Err(req.cancelled())}
        }
    }
    pub async fn send_break(self: &Arc<Self>, req: &Request, duration: u64) -> Result<Value> {
        self.hardware(req, "send_break", &json!({"duration_ms":duration}))
            .await
    }
    pub async fn hardware(
        self: &Arc<Self>,
        req: &Request,
        op: &str,
        args: &Value,
    ) -> Result<Value> {
        let action = self.hardware_action(op, args)?;
        let writer = self.reserve(req, op, &[], args, None).await?;
        let result = blocking(move || writer.apply(action)).await;
        self.changed_state(&self.state.lock());
        result
    }

    pub(super) fn hardware_action(&self, op: &str, args: &Value) -> Result<Action> {
        Ok(match op {
            "send_break" => Action::Break(number(args, "duration_ms", 50, 2000, 250)?),
            "control_lines" => {
                let (steps, reset) = steps(args)?;
                Action::Control(steps, reset)
            }
            _ => {
                if !config::serial_schema()["properties"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .any(|k| args.get(k).is_some())
                    && args.get("config").is_none()
                {
                    return Err("Missing serial parameters".into());
                }
                let cfg = Config::parse(args, &json!(self.state.lock().config))?;
                if cfg.flow_control == "rtscts"
                    && (args.get("rts").is_some() || args["config"].get("rts").is_some())
                {
                    return Err(ErrorPayload::invalid(
                        "rts",
                        "RTS is owned by hardware flow control",
                    ));
                }
                Action::Configure(cfg)
            }
        })
    }

    fn can_suspend(&self, s: &State, force: bool) -> Result<()> {
        if !force {
            let mut blockers = Vec::new();
            if s.writing || !s.queue.is_empty() {
                blockers.push("write_queue");
            }
            if !s.executing.is_empty() {
                blockers.push("execute");
            }
            if !blockers.is_empty() {
                return Err(PortBusy.error(
                    "Port has pending operations",
                    json!({"port":self.name,"blockers":blockers}),
                ));
            }
        }
        Ok(())
    }
}

impl Action {
    pub(super) fn validate(&self, cfg: &Config) -> Result<()> {
        if cfg.flow_control == "rtscts"
            && matches!(self, Self::Control(steps, _) if steps.iter().any(|v| v.rts.is_some()))
        {
            return Err(ErrorPayload::invalid(
                "rts",
                "RTS is owned by hardware flow control",
            ));
        }
        Ok(())
    }
}

impl sequence::Writer {
    pub(super) fn apply(&self, action: Action) -> Result<Value> {
        let p = self.port();
        let req = &self.req;
        let device = &self.device;
        let before = p.state.lock().config.clone();
        action.validate(&before)?;
        let mut cfg = before.clone();
        let io_error = |e| ErrorPayload::io(&p.name, e);
        self.check()?;
        match &action {
            Action::Break(ms) => {
                device.set_break(true).map_err(io_error)?;
                let result = self.pause(*ms);
                device.set_break(false).map_err(io_error)?;
                result?;
            }
            Action::Control(steps, _) => {
                for step in steps {
                    if let Err(e) = device
                        .control(step.dtr, step.rts)
                        .map_err(io_error)
                        .and_then(|_| self.pause(step.hold_ms))
                    {
                        device
                            .control(
                                Some(before.dtr),
                                (before.flow_control != "rtscts").then_some(before.rts),
                            )
                            .map_err(io_error)?;
                        return Err(e);
                    }
                    if let Some(v) = step.dtr {
                        cfg.dtr = v;
                    }
                    if let Some(v) = step.rts {
                        cfg.rts = v;
                    }
                }
            }
            Action::Configure(next) => {
                if let Err(e) = device.configure(next) {
                    device.configure(&before).map_err(io_error)?;
                    return Err(io_error(e));
                }
                cfg = next.clone();
            }
        }
        let mut s = p.state.lock();
        s.renew(&req.owner);
        s.config = cfg;
        let response = match action {
            Action::Break(ms) => {
                p.boot(&mut s, "uart_break");
                json!({"port":p.name,"duration_ms":ms,"boot_id":s.boot_id,"cursor_end":p.cursor(s.end)})
            }
            Action::Control(_, reset) => {
                if reset || before.dtr && !s.config.dtr || before.rts && !s.config.rts {
                    p.boot(&mut s, "hardware_reset");
                }
                json!({"port":p.name,"dtr":s.config.dtr,"rts":s.config.rts,"boot_id":s.boot_id,"cursor_end":p.cursor(s.end)})
            }
            Action::Configure(_) => {
                let data = json!({"port":p.name,"previous_config":before,"config":s.config,"connected":s.device.is_some()});
                p.record(
                    &mut s,
                    Kind::ConfigChange,
                    &[],
                    &req.owner,
                    Some(data.clone()),
                );
                data
            }
        };
        Ok(response)
    }
}

impl Port {
    pub async fn transition(
        self: &Arc<Self>,
        req: &Request,
        op: &str,
        args: &Value,
    ) -> Result<Value> {
        let force = args["force"] == true;
        if force && req.owner != "gui" && !req.owner.starts_with("cli:") {
            return Err(req.denied(&self.name, &self.state.lock().policy, op));
        }
        let suspend = op == "suspend_port";
        let timeout = number(args, "timeout_seconds", 10, 3600, 300)?;
        let reason = if suspend {
            text(args, "reason", None)?
        } else {
            "resume"
        };
        if !(1..=128).contains(&reason.chars().count()) {
            return Err(ErrorPayload::invalid(
                "reason",
                "expected 1..128 characters",
            ));
        }
        let approval = {
            let s = self.state.lock();
            self.writable(&s, req, op)?;
            if !suspend && s.suspended.is_none() {
                return Err("Port is not suspended".into());
            }
            if suspend {
                self.can_suspend(&s, force)?;
            }
            self.needs_approval(&s, req, op)
        };
        if approval {
            self.approve(req, op, reason, 0, None, None).await?;
        }
        let reason = reason.to_owned();
        let verify = args["verify_hwid"] != false;
        let p = self.clone();
        let req = req.clone();
        let op = op.to_owned();
        blocking(move || {
            let _transition = p.transition.lock();
            let mut s = p.state.lock();
            p.writable(&s, &req, &op)?;
            if !approval && p.needs_approval(&s, &req, &op) {
                return Err(req.denied(&p.name, &s.policy, &op));
            }
            if suspend {
                p.can_suspend(&s, force)?;
                let since_ms = now();
                let expires_at_ms = since_ms + timeout as i64 * 1000;
                s.suspended = Some(Suspension {
                    reason: reason.clone(),
                    holder: req.owner.clone(),
                    since_ms,
                    expires_at_ms,
                    warned: false,
                });
                s.interruption.cancel();
                s.queue.clear();
                if let Some(device) = s.device.take() {
                    device.cancel();
                }
                p.changed.notify_waiters();
                drop(s);
                if let Some(rx) = p.rx.lock().take() {
                    let _ = rx.join();
                }
                let mut s = p.state.lock();
                while s.writing {
                    p.writer_idle.wait(&mut s);
                }
                p.record(&mut s, Kind::Suspend, &[], &req.owner, Some(json!({"reason":reason,"expires_at_ms":expires_at_ms})));
                p.changed_state(&s);
                return Ok(json!({"port":p.name,"suspended":true,"hwid":s.hwid,"cursor_end":p.cursor(s.end),"expires_at_ms":expires_at_ms}));
            }
            if s.suspended.is_none() {
                return Err("Port is not suspended".into());
            }
            let cfg = s.config.clone();
            let expected = s.hwid.clone();
            let location = s.usb_location.clone();
            let interface = s.usb_interface.clone();
            drop(s);
            let info = inventory()?.into_iter().find(|d| d["port"] == p.name).unwrap_or_default();
            let actual = info["hwid"].clone();
            let moved = !location.is_null() && location != info["usb_location"]
                && !config::has_serial(expected.as_str().unwrap_or_default());
            if verify && (actual.is_null() || expected != actual || moved || interface != info["usb_interface"]) {
                return Err(HwidMismatch.error("Hardware ID changed", json!({"port":p.name,"expected_hwid":expected,"actual_hwid":actual})));
            }
            req.check()?;
            let device = if verify { device::reopen(&info, &cfg) } else { device::open(&p.name, &cfg) };
            let mut s = p.state.lock();
            s.suspended = None;
            s.interruption = CancellationToken::new();
            let result = device.and_then(|device| {
                s.device = Some(device.clone());
                p.start_rx(device)
            });
            if let Err(e) = result {
                p.disconnect(&mut s, &e);
                return Err(e);
            }
            s.hwid = actual.clone();
            s.usb_location = info["usb_location"].clone();
            s.usb_interface = info["usb_interface"].clone();
            s.renew(&req.owner);
            s.boot_line.clear();
            s.last_pattern = None;
            p.record(&mut s, Kind::Resume, &[], &req.owner, Some(json!({"hwid":actual})));
            p.changed_state(&s);
            Ok(json!({"port":p.name,"suspended":false,"connected":true,"hwid":actual,"cursor_end":p.cursor(s.end)}))
        })
        .await
    }
}

#[test]
fn reset_timings_are_exact() {
    for (preset, want) in [
        ("esp32_reset", vec![(false, true, 100), (false, false, 50)]),
        (
            "esp32_bootloader",
            vec![(false, true, 100), (true, false, 100), (false, false, 50)],
        ),
        ("stm32_reset", vec![(false, true, 150), (false, false, 50)]),
        ("rts_reset", vec![(false, true, 150), (false, false, 50)]),
        ("dtr_reset", vec![(true, false, 150), (false, false, 50)]),
    ] {
        let (steps, reset) = steps(&json!({"preset":preset})).unwrap();
        assert!(reset);
        assert_eq!(
            steps
                .iter()
                .map(|s| (s.dtr.unwrap(), s.rts.unwrap(), s.hold_ms))
                .collect::<Vec<_>>(),
            want
        );
    }
}
