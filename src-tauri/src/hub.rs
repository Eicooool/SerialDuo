mod capture;
mod device;
mod error;
mod hotplug;
mod port;
mod raw_tcp;
pub mod schema;
mod stream;
mod telnet;
#[cfg(test)]
mod tests;
mod trigger;
mod vt;

use crate::{
    config::{self, LogConfig, Shared},
    journal, VERSION,
};
pub(crate) use capture::{open_file, reparse, safe_dir};
pub(crate) use device::inventory;
pub use error::{blocking, ErrorCode, ErrorPayload, Result};
use parking_lot::{Mutex, RwLock};
pub(crate) use port::decode;
use port::Port;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
pub use stream::{Events, StreamFrame};
use tokio::sync::{Notify, Semaphore};
use tokio_util::sync::CancellationToken;
use ErrorCode::*;

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Clone)]
pub struct Request {
    pub owner: String,
    pub id: u64,
    pub cancel: CancellationToken,
    pub received: Arc<std::sync::atomic::AtomicU64>,
}
impl Request {
    pub fn cancelled(&self) -> ErrorPayload {
        ErrorPayload::cancelled(self.id)
    }
    fn check(&self) -> Result<()> {
        if self.cancel.is_cancelled() {
            return Err(self.cancelled());
        }
        Ok(())
    }
    fn denied(&self, port: &str, policy: &str, op: &str) -> ErrorPayload {
        PermissionDenied.error(
            "Permission denied",
            json!({"port":port,"policy":policy,"op":op}),
        )
    }
}

trait Device: Send + Sync {
    fn read(&self, bytes: &mut [u8]) -> io::Result<usize>;
    fn write(
        &self,
        bytes: &[u8],
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> io::Result<usize>;
    fn set_break(&self, _active: bool) -> io::Result<()> {
        Ok(())
    }
    fn configure(&self, _config: &Config) -> io::Result<()> {
        Ok(())
    }
    fn control(&self, _dtr: Option<bool>, _rts: Option<bool>) -> io::Result<()> {
        Ok(())
    }
    fn cancel(&self) {}
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Config {
    baudrate: u32,
    bytesize: u8,
    parity: String,
    stopbits: f64,
    flow_control: String,
    dtr: bool,
    rts: bool,
}
impl Default for Config {
    fn default() -> Self {
        serde_json::from_value(Shared::default().settings["defaults"].take()).unwrap()
    }
}
impl Config {
    fn parse(args: &Value, base: &Value) -> Result<Self> {
        let mut v = base.clone();
        let fields = config::serial_schema()["properties"].as_object().unwrap();
        if let Some(nested) = args.get("config") {
            for (k, value) in nested.as_object().ok_or("config must be an object")? {
                v[k] = value.clone();
            }
        }
        for key in fields.keys() {
            if let Some(value) = args.get(key) {
                v[key] = value.clone();
            }
        }
        schema::validate(config::serial_schema(), &v, "config")?;
        Ok(serde_json::from_value(v)?)
    }
}

pub(crate) fn name(value: &str) -> Result<String> {
    let value = value.trim().to_ascii_uppercase();
    if let Some(number) = value.strip_prefix("COM") {
        if number
            .parse::<u16>()
            .is_ok_and(|n| n > 0 && n.to_string() == number)
        {
            return Ok(value);
        }
    }
    Err(ErrorPayload::invalid(
        "port",
        "use COM1..COM65535 or a unique device profile",
    ))
}
pub(crate) fn text<'a>(args: &'a Value, key: &str, default: Option<&'a str>) -> Result<&'a str> {
    match args.get(key) {
        Some(v) => v.as_str(),
        None => default,
    }
    .ok_or_else(|| ErrorPayload::invalid(key, "expected string"))
}
fn number(args: &Value, key: &str, min: u64, max: u64, default: u64) -> Result<u64> {
    args.get(key)
        .map_or(Some(default), Value::as_u64)
        .filter(|n| (min..=max).contains(n))
        .ok_or_else(|| ErrorPayload::invalid(key, format!("expected {min}..{max}")))
}
fn seconds(args: &Value, key: &str, min: f64, max: f64, default: f64) -> Result<Duration> {
    args.get(key)
        .map_or(Some(default), Value::as_f64)
        .filter(|n| (min..=max).contains(n))
        .map(Duration::from_secs_f64)
        .ok_or_else(|| ErrorPayload::invalid(key, format!("expected {min}..{max} seconds")))
}

enum PortSlot {
    Opening(Arc<Notify>),
    Open(Arc<Port>),
    Closing(Arc<Notify>),
}

pub struct Sessions {
    pub events: Events,
    pub clients: Mutex<BTreeMap<String, Value>>,
    terminals: Arc<Semaphore>,
    approvals: Mutex<BTreeMap<String, tokio::sync::oneshot::Sender<Option<u64>>>>,
}
impl Default for Sessions {
    fn default() -> Self {
        Self {
            events: Events::default(),
            clients: Mutex::default(),
            terminals: Arc::new(Semaphore::new(128)),
            approvals: Mutex::default(),
        }
    }
}
impl Sessions {
    fn label(&self, owner: &str) -> String {
        self.clients
            .lock()
            .get(owner)
            .and_then(|v| v["name"].as_str())
            .unwrap_or(owner)
            .into()
    }
}
pub struct Hub {
    root: PathBuf,
    cfg: Arc<RwLock<Arc<Shared>>>,
    ports: Mutex<BTreeMap<String, PortSlot>>,
    pub sessions: Arc<Sessions>,
    stopped: AtomicBool,
    config_edit: Arc<tokio::sync::RwLock<()>>,
}
impl Hub {
    pub fn new(root: PathBuf, cfg: Shared) -> Self {
        Self {
            root,
            cfg: Arc::new(RwLock::new(Arc::new(cfg))),
            ports: Mutex::default(),
            sessions: Arc::default(),
            stopped: AtomicBool::new(false),
            config_edit: Default::default(),
        }
    }
    fn logs(&self) -> LogConfig {
        self.cfg.read().logs(&self.root)
    }
    fn opened(&self) -> Vec<Arc<Port>> {
        self.ports
            .lock()
            .values()
            .filter_map(|s| {
                if let PortSlot::Open(p) = s {
                    Some(p.clone())
                } else {
                    None
                }
            })
            .collect()
    }
    fn get(&self, name: &str) -> Option<Arc<Port>> {
        if let Some(PortSlot::Open(p)) = self.ports.lock().get(name) {
            Some(p.clone())
        } else {
            None
        }
    }
    pub fn connect(&self, owner: &str, info: Value) {
        self.sessions
            .clients
            .lock()
            .insert(owner.into(), info.clone());
        self.sessions
            .events
            .emit("client", "", json!({"connected":true,"client":info}));
    }
    pub fn disconnect(&self, owner: &str) {
        let info = self.sessions.clients.lock().remove(owner);
        for port in self.opened() {
            port.leave(owner);
        }
        self.sessions
            .events
            .emit("client", "", json!({"connected":false,"client":info}));
    }
    pub fn idle_shutdown_seconds(&self) -> u64 {
        self.cfg.read().settings["idle_shutdown_seconds"]
            .as_u64()
            .unwrap()
    }
    pub fn idle(&self) -> bool {
        self.ports.lock().is_empty()
    }
    pub fn stop(&self, force: bool) -> Result<()> {
        let ports = self.ports.lock();
        if !force && !ports.is_empty() {
            return Err(PortBusy.error(
                "Close active ports or explicitly force shutdown",
                json!({"port":ports.keys().next(),"blockers":ports.keys().collect::<Vec<_>>()}),
            ));
        }
        self.stopped.store(true, Ordering::Release);
        Ok(())
    }
    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::Release);
        let ports = std::mem::take(&mut *self.ports.lock());
        for slot in ports.into_values() {
            match slot {
                PortSlot::Open(p) => {
                    let _ = p.close(None);
                }
                PortSlot::Opening(n) | PortSlot::Closing(n) => n.notify_waiters(),
            }
        }
    }

    pub fn tick(&self) {
        let time = now();
        for port in self.opened() {
            port.tick(time);
        }
    }

    async fn resolve(&self, key: &str) -> Result<String> {
        if let Ok(port) = name(key) {
            return Ok(port);
        }
        let cfg = self.cfg.read().clone();
        let profile = config::find_profile(cfg.devices(), key)?;
        let mut hits = self
            .opened()
            .into_iter()
            .filter(|p| p.has_profile(&profile["id"]))
            .map(|p| p.name.clone())
            .collect::<std::collections::BTreeSet<_>>();
        for device in config::with_profiles(blocking(inventory).await?, cfg.devices()) {
            if device["profile"]["id"] == profile["id"] {
                hits.insert(device["port"].as_str().unwrap().into());
            }
        }
        if hits.len() != 1 {
            return Err(ErrorPayload::invalid(
                "port",
                "profile must identify exactly one online device",
            ));
        }
        Ok(hits.pop_first().unwrap())
    }

    async fn open(
        &self,
        name: &str,
        args: &Value,
        req: &Request,
        create: impl FnOnce(&str, &Config) -> Result<Arc<dyn Device>> + Send + 'static,
    ) -> Result<Value> {
        let devices = blocking(inventory).await?;
        let info = if let Some(current) = self.get(name) {
            current.identity()
        } else {
            devices
                .iter()
                .find(|d| d["port"] == name)
                .cloned()
                .unwrap_or_else(|| json!({"port":name}))
        };
        self.open_device(&info, &devices, args, req, create, None)
            .await
    }

    async fn open_device(
        &self,
        info: &Value,
        devices: &[Value],
        args: &Value,
        req: &Request,
        create: impl FnOnce(&str, &Config) -> Result<Arc<dyn Device>> + Send + 'static,
        replace: Option<Arc<Port>>,
    ) -> Result<Value> {
        let _edit = self.config_edit.read().await;
        req.check()?;
        let cfg = self.cfg.read().clone();
        let name = text(info, "port", None)?;
        let hwid = info["hwid"].clone();
        if args
            .get("hwid")
            .is_some_and(|expected| !expected.is_string() || expected != &hwid)
        {
            return Err(HwidMismatch.error(
                "Hardware ID changed",
                json!({"port":name,"expected_hwid":args["hwid"],"actual_hwid":hwid}),
            ));
        }
        let detect = |devices: &[Value]| {
            config::resolve_profile(
                cfg.devices(),
                name,
                hwid.as_str().unwrap_or(""),
                info["usb_location"].as_str(),
                devices,
            )
        };
        let mut detected = detect(devices);
        if let Some(previous) = &replace {
            // Only a verified USB interface can identify a moved channel among identical siblings.
            if detected.is_none() && !info["usb_interface"].is_null() {
                detected = detect(&[]);
            }
            if !detected.is_some_and(|p| {
                previous.has_profile(&p["id"]) && hotplug::matches(p, &previous.identity(), info)
            }) {
                return Err(HwidMismatch.error("Reconnect target changed", json!({"port":name})));
            }
        }
        let profile = if let Some(key) = args.get("profile") {
            Some(config::find_profile(
                cfg.devices(),
                key.as_str().ok_or("Expected profile ID or alias")?,
            )?)
        } else if args["apply_profile"] == false {
            None
        } else {
            detected
        };
        let base = profile
            .map(|p| &p["serial"])
            .unwrap_or(&cfg.settings["defaults"]);
        let config = Config::parse(args, base)?;
        let mut options = json!({"profile":profile,"settings":cfg.settings,"usb_location":info["usb_location"],
            "usb_interface":info["usb_interface"],
            "match_profile":args.get("profile").is_none() && args["apply_profile"] != false});
        let properties = &config::PROFILE_SCHEMA["properties"]["profiles"]["items"]["properties"];
        for key in [
            "permission_policy",
            "telnet_mode",
            "raw_tcp",
            "raw_tcp_http_guard",
            "telnet_fixed_port",
            "boot_patterns",
        ] {
            if let Some(v) = args.get(key).or_else(|| profile.and_then(|p| p.get(key))) {
                schema::validate(&properties[key], v, key)?;
                if !v.is_null() {
                    options[key] = v.clone();
                }
            }
        }
        let policy = detected
            .and_then(|p| p["permission_policy"].as_str())
            .unwrap_or(cfg.settings["default_permission_policy"].as_str().unwrap());
        if options["permission_policy"].is_null() {
            options["permission_policy"] = json!(policy);
        }
        if req.owner != "gui" && policy != "shared" && options["permission_policy"] != policy {
            return Err(req.denied(name, policy, "open_port"));
        }
        if req.owner != "gui" {
            let allowed = detected.unwrap_or(&Value::Null);
            let telnet_level = |v: &Value| match v.as_str() {
                Some("disabled") => 0,
                Some("read_only") => 1,
                _ => 2,
            };
            if args.get("raw_tcp_http_guard").is_some()
                || options["raw_tcp"] == true
                    && (allowed["raw_tcp"] != true
                        || options["raw_tcp_http_guard"] == false
                            && allowed["raw_tcp_http_guard"] != false)
                || telnet_level(&options["telnet_mode"]) > telnet_level(&allowed["telnet_mode"])
            {
                return Err(req.denied(name, policy, "open_port"));
            }
        }

        let notify = loop {
            let wait = {
                let mut ports = self.ports.lock();
                if self.stopped.load(Ordering::Acquire) {
                    return Err(ServiceStopping.error("Service is stopping", json!({})));
                }
                if let Some(old) = &replace {
                    if !matches!(ports.get(&old.name), Some(PortSlot::Open(p)) if Arc::ptr_eq(p, old))
                        || (name != old.name && ports.contains_key(name))
                    {
                        return Err(PortBusy.error("Session changed", json!({"port":name})));
                    }
                    // Reserve both names across re-enumeration, including COM number changes.
                    let n = Arc::new(Notify::new());
                    ports.insert(old.name.clone(), PortSlot::Closing(n.clone()));
                    ports.insert(name.into(), PortSlot::Opening(n.clone()));
                    break n;
                }
                match ports.get(name) {
                    Some(PortSlot::Open(port)) => {
                        let port = port.clone();
                        drop(ports);
                        let mut state = port.snapshot();
                        if state["config"] != json!(config) {
                            return Err(PortAlreadyOpenConflict.error("Port is open with different settings",json!({"port":name,"current_config":state["config"],"requested_config":config})));
                        }
                        if args.get("hwid").is_some_and(|h| h != &state["hwid"]) {
                            return Err(HwidMismatch.error("Hardware ID changed",json!({"port":name,"expected_hwid":args["hwid"],"actual_hwid":state["hwid"]})));
                        }
                        state["created"] = json!(false);
                        return Ok(state);
                    }
                    Some(PortSlot::Opening(n) | PortSlot::Closing(n)) => n.clone().notified_owned(),
                    None => {
                        if ports.len() >= 32 {
                            return Err(PortBusy.error(
                                "Open port limit reached",
                                json!({"port":name,"blockers":["port_limit"],"limit":32}),
                            ));
                        }
                        let n = Arc::new(Notify::new());
                        ports.insert(name.into(), PortSlot::Opening(n.clone()));
                        break n;
                    }
                }
            };
            tokio::select! {_=wait=>(),_=req.cancel.cancelled()=>return Err(req.cancelled())}
        };
        let port_name = name.to_owned();

        let sessions = self.sessions.clone();
        let logs = self.logs();
        let token = req.clone();
        let previous = replace.clone();
        let opened = blocking(move || {
            token.check()?;
            let device = create(&port_name, &config)?;
            if let Some(old) = previous {
                old.close(None)?;
            }
            Port::start(port_name, config, device, logs, sessions, options, hwid)
        })
        .await;
        let mut ports = self.ports.lock();
        ports.remove(name);
        if let Some(old) = replace {
            ports.remove(&old.name);
            if opened.is_err() && !self.stopped.load(Ordering::Acquire) {
                ports.insert(old.name.clone(), PortSlot::Open(old));
            }
        }
        notify.notify_waiters();
        let port = opened?;
        if self.stopped.load(Ordering::Acquire) || req.cancel.is_cancelled() {
            drop(ports);
            let _ = port.close(None);
            req.check()?;
            return Err(ServiceStopping.error("Service is stopping", json!({})));
        }
        ports.insert(name.into(), PortSlot::Open(port.clone()));
        drop(ports);
        let mut out = port.snapshot();
        out["created"] = json!(true);
        if let Some(profile) = profile.filter(|p| p["last_seen_port"] != name) {
            let id = profile["id"].as_str().unwrap().to_owned();
            let root = self.root.clone();
            let name = name.to_owned();
            let config = self.cfg.clone();
            let edit = self.config_edit.clone();
            tokio::task::spawn_blocking(move || {
                let _edit = edit.blocking_write();
                if let Err(e) = config::remember_port(&root, &id, &name) {
                    eprintln!("Cannot update last_seen_port: {e}");
                    return;
                }
                let mut cfg = config.write();
                if let Some(p) = Arc::make_mut(&mut cfg).profiles["profiles"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|p| p["id"] == id)
                {
                    p["last_seen_port"] = json!(name);
                }
            });
        }
        self.sessions.events.emit("port_state", name, out.clone());
        Ok(out)
    }
    async fn close(&self, port: Arc<Port>, req: &Request, force: bool) -> Result<Value> {
        let name = &port.name;
        if force && req.owner != "gui" && !req.owner.starts_with("cli:") {
            return Err(req.denied(name, "", "close_port"));
        }
        let notify = Arc::new(Notify::new());
        {
            let mut ports = self.ports.lock();
            if !matches!(ports.get(name),Some(PortSlot::Open(p)) if Arc::ptr_eq(p,&port)) {
                return Err(
                    PortBusy.error("Port is closing", json!({"port":name,"blockers":["close"]}))
                );
            }
            ports.insert(name.clone(), PortSlot::Closing(notify.clone()));
        }
        let p = port.clone();
        let owner = (!force).then(|| req.owner.clone());
        let closed = blocking(move || p.close(owner.as_deref())).await;
        let mut ports = self.ports.lock();
        if closed.is_ok() {
            ports.remove(name);
        } else {
            ports.insert(name.clone(), PortSlot::Open(port.clone()));
        }
        notify.notify_waiters();
        closed?;
        Ok(json!({"closed":name}))
    }

    pub async fn call(&self, req: &Request, op: &str, args: &Value) -> Result<Value> {
        req.check()?;
        if !args.is_object() {
            return Err("args must be an object".into());
        }
        if self.stopped.load(Ordering::Acquire) {
            return Err(ServiceStopping.error("Service is stopping", json!({})));
        }
        for (key, value) in args.as_object().unwrap() {
            if matches!(
                key.as_str(),
                "force"
                    | "force_takeover"
                    | "verify_hwid"
                    | "apply_profile"
                    | "capture"
                    | "exclusive"
                    | "ignore_echo"
                    | "strip_ansi"
                    | "include_base64"
                    | "include_spans"
                    | "include_line_meta"
                    | "take_lock"
                    | "release_lock"
                    | "align_utf8"
                    | "include_tx"
                    | "regex"
                    | "sensitive"
                    | "hex_view"
                    | "ignore_timestamps"
                    | "create_incident"
                    | "include_timestamps"
                    | "include_lifecycle"
            ) && !value.is_boolean()
            {
                return Err(ErrorPayload::invalid(key, "expected boolean"));
            }
        }
        if op == "list_ports" {
            let available =
                config::with_profiles(blocking(inventory).await?, self.cfg.read().devices());
            let open: Vec<_> = self.opened().into_iter().map(|p| p.snapshot()).collect();
            let clients = self.sessions.clients.lock();
            let mcp = clients
                .values()
                .filter(|c| c["role"] == "mcp")
                .collect::<Vec<_>>();
            let logs = self.logs();
            return Ok(
                json!({"protocol":2,"version":VERSION,"available":available,"open":open,"mcp_clients":mcp,
                "log_directory":logs.root,"default_log_directory":self.root.join("logs"),"log_capacity_mib":logs.capacity>>20}),
            );
        }
        if op == "resolve_approval" {
            if req.owner != "gui" {
                return Err(req.denied("", "", op));
            }
            let id = text(args, "approval_id", None)?;
            let decision = match text(args, "decision", None)? {
                "allow_once" => Some(0),
                "deny" => None,
                "allow_session" => Some(number(args, "grant_minutes", 1, 60, 10)?),
                _ => return Err("Invalid approval decision".into()),
            };
            self.sessions
                .approvals
                .lock()
                .remove(id)
                .ok_or("Unknown or expired approval")?
                .send(decision)
                .map_err(|_| "Expired approval")?;
            return Ok(json!({"approval_id":id,"resolved":true}));
        }
        if matches!(op, "list_incidents" | "read_incident") {
            let root = self.logs().root;
            let id = if op == "read_incident" {
                Some(text(args, "incident_id", None)?.to_owned())
            } else {
                None
            };
            let filter = if args.get("port").is_some() {
                Some(name(text(args, "port", None)?)?)
            } else {
                None
            };
            let limit = number(args, "limit", 1, 200, 50)? as usize;
            return blocking(move || {
                trigger::incidents(&root, id.as_deref(), filter.as_deref(), limit)
            })
            .await;
        }
        if op == "list_commands" {
            return self.cfg.read().list_commands(args);
        }
        if op == "list_profiles" {
            return Ok(self.cfg.read().profiles.clone());
        }
        if op == "get_config_bundle" && req.owner == "gui" {
            return Ok(self.cfg.read().bundle());
        }
        if matches!(op, "reload_config" | "delete_profile") || op.starts_with("save_") {
            if req.owner != "gui" && !(op == "reload_config" && req.owner.starts_with("cli:")) {
                return Err(req.denied("", "", op));
            }
            let _edit = self.config_edit.write().await;
            req.check()?;
            let root = self.root.clone();
            let op_name = op.to_owned();
            let args = args.clone();
            let (cfg, reply, pending) =
                blocking(move || Ok(config::update(&root, &op_name, &args)?)).await?;
            let previous = self.cfg.read().clone();
            let ports = self.opened();
            let mut changes = Vec::new();
            if op == "reload_config"
                || previous.settings != cfg.settings
                || previous.profiles != cfg.profiles
            {
                let devices = if ports.is_empty() || cfg.devices().is_empty() {
                    Vec::new()
                } else {
                    blocking(inventory).await?
                };
                for p in &ports {
                    changes.push(p.prepare_access(&cfg, &devices)?);
                }
            }
            let mut switched = 0;
            let commit = async {
                if op == "reload_config" || previous.logging != cfg.logging {
                    for p in &ports {
                        p.sync(Some(cfg.logs(&self.root))).await?;
                        switched += 1;
                    }
                }
                blocking(move || Ok(pending.commit()?)).await
            }
            .await;
            if let Err(err) = commit {
                for p in &ports[..switched] {
                    if let Err(e) = p.sync(Some(previous.logs(&self.root))).await {
                        eprintln!("Cannot restore logging for {}: {e}", p.name);
                    }
                }
                return Err(err);
            }
            for apply in changes {
                apply();
            }
            *self.cfg.write() = Arc::new(cfg);
            self.sessions
                .events
                .emit("service", "", json!({"action":op}));
            return Ok(reply);
        }
        let name = if let Some(key) = args["port"].as_str().or_else(|| {
            (op == "open_port")
                .then(|| args["profile"].as_str())
                .flatten()
        }) {
            self.resolve(key).await?
        } else if op == "open_port" && args["hwid"].is_string() {
            let mut matches = blocking(inventory)
                .await?
                .into_iter()
                .filter(|d| d["hwid"] == args["hwid"]);
            let first = matches
                .next()
                .filter(|_| matches.next().is_none())
                .ok_or_else(|| {
                    ErrorPayload::invalid("hwid", "expected exactly one online device")
                })?;
            name(text(&first, "port", None)?)?
        } else {
            return Err(ErrorPayload::invalid("port", "missing port"));
        };
        if op == "open_port" {
            return self.open(&name, args, req, device::open).await;
        }
        let port = self.get(&name);
        if op == "delete_incident" {
            if req.owner != "gui" && !req.owner.starts_with("cli:") {
                return Err(req.denied(&name, "", op));
            }
            let id = text(args, "incident_id", None)?.to_owned();
            let root = self.logs().root;
            return blocking(move || trigger::delete_incident(&root, &name, &id)).await;
        }
        if op == "create_incident_bundle" && port.is_none() && args.get("expected_epoch").is_none()
        {
            let meta = trigger::marker(args)?;
            let cfg = self.cfg.read().clone();
            let root = cfg.logs(&self.root).root;
            return blocking(move || trigger::offline_bundle(&root, &name, &cfg, meta)).await;
        }
        if matches!(
            op,
            "read_capture"
                | "search_capture"
                | "list_captures"
                | "prune_captures"
                | "capture_summary"
        ) {
            if op == "prune_captures" && req.owner.starts_with("mcp:") {
                return Err(req.denied(&name, "", op));
            }
            let root = self.logs().root;
            let mut args = args.clone();
            args["port"] = json!(name);
            let op = op.to_owned();
            let req = req.clone();
            return blocking(move || capture::call(&root, &op, &args, &req)).await;
        }
        if op == "diff_boots" {
            let root = self.logs().root;
            let settings = self.cfg.read().settings.clone();
            let mut params = args.clone();
            params["port"] = json!(name);
            if let Some(p) = port {
                p.sync(None).await?;
            }
            return blocking(move || {
                let boot = journal::search(&root, &json!({"port":name,"limit":1,"kinds":["all"]}))?
                    ["lines"][0]["boot_id"]
                    .as_u64()
                    .unwrap_or(0);
                trigger::diff(&root, &name, boot, &params, &settings)
            })
            .await;
        }
        if matches!(op, "search_history" | "export_log") {
            if op == "export_log" && req.owner.starts_with("mcp:") {
                return Err(req.denied(&name, "", op));
            }
            if let Some(p) = &port {
                p.sync(None).await?;
            }
            let root = self.logs().root;
            let mut params = args.clone();
            params["port"] = json!(name);
            let search = op == "search_history";
            let work = blocking(move || {
                if search {
                    journal::search(&root, &params)
                } else {
                    journal::export_log(&root, &params)
                }
            });
            return match port {
                Some(p) if search => p.observe_read(req, op, work).await,
                _ => work.await,
            };
        }
        let port =
            port.ok_or_else(|| PortNotOpen.error("Port is not open", json!({"port":name})))?;
        if (op == "disconnect_client" || args.get("expected_epoch").is_some())
            && args["expected_epoch"] != port.epoch
        {
            return Err(EpochMismatch.error("Port was reopened",json!({"port":name,"expected_epoch":args["expected_epoch"],"current_epoch":port.epoch})));
        }
        match op {
            "close_port" => self.close(port, req, args["force"] == true).await,
            "port_status" => Ok(port.snapshot()),
            "report_activity" => port.report_activity(req, args),
            "add_marker" | "create_incident_bundle" | "annotate_log" | "report_finding" => {
                port.marker(req, op, args).await
            }
            "get_screen_snapshot" => port.screen(args).await,
            "get_plot_stats" => Ok(port.plot_stats()),
            "set_permission_policy" => port.set_policy(req, args),
            "cancel_execution" => port.cancel_execution(req, args),
            "read_output" => {
                port.observe_read(req, op, port.read_output(req, args))
                    .await
            }
            "send" | "send_bytes" | "execute" => port.send(req, op, args).await,
            "run_sequence" => port.run_sequence(req, args).await,
            "wait_for" => port.execute(req, args, None).await,
            "control_lines" | "reconfigure_port" => port.hardware(req, op, args).await,
            "suspend_port" | "resume_port" => port.transition(req, op, args).await,
            "send_break" => {
                port.send_break(req, number(args, "duration_ms", 50, 2000, 250)?)
                    .await
            }
            "disconnect_client" if req.owner == "gui" => {
                let id = text(args, "client_id", None)?;
                port.disconnect_client(id)?;
                Ok(json!({"disconnected":id}))
            }
            "lock_port" | "unlock_port" => port.change_lock(req, op, args),
            _ => Err(ErrorPayload::invalid("op", "unknown operation")),
        }
    }
}
impl Drop for Hub {
    fn drop(&mut self) {
        self.shutdown();
    }
}
