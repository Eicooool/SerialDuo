mod capture;
mod device;
mod error;
mod port;
mod raw_tcp;
pub mod schema;
mod stream;
mod telnet;
#[cfg(test)]
mod tests;

use crate::{
    config::{self, LogConfig, Shared},
    journal, VERSION,
};
pub(crate) use capture::safe_dir;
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
}
impl Default for Sessions {
    fn default() -> Self {
        Self {
            events: Events::default(),
            clients: Mutex::default(),
            terminals: Arc::new(Semaphore::new(128)),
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
    cfg: RwLock<Arc<Shared>>,
    ports: Mutex<BTreeMap<String, PortSlot>>,
    pub sessions: Arc<Sessions>,
    stopped: AtomicBool,
}
impl Hub {
    pub fn new(root: PathBuf, cfg: Shared) -> Self {
        Self {
            root,
            cfg: RwLock::new(Arc::new(cfg)),
            ports: Mutex::default(),
            sessions: Arc::default(),
            stopped: AtomicBool::new(false),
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

    async fn open(
        &self,
        name: &str,
        args: &Value,
        req: &Request,
        create: impl FnOnce(&str, &Config) -> Result<Arc<dyn Device>> + Send + 'static,
    ) -> Result<Value> {
        let cfg = self.cfg.read().clone();
        let config = Config::parse(args, &cfg.settings["defaults"])?;
        let notify = loop {
            let wait = {
                let mut ports = self.ports.lock();
                if self.stopped.load(Ordering::Acquire) {
                    return Err(ServiceStopping.error("Service is stopping", json!({})));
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
        let options = args.clone();
        let sessions = self.sessions.clone();
        let logs = self.logs();
        let token = req.clone();
        let opened = blocking(move || {
            token.check()?;
            let hwid = if options.get("hwid").is_some() {
                let id = inventory()?
                    .into_iter()
                    .find(|v| v["port"] == port_name)
                    .map(|v| v["hwid"].clone())
                    .unwrap_or_default();
                if id != options["hwid"] || !id.is_string() {
                    return Err(HwidMismatch.error(
                        "Hardware ID changed",
                        json!({"port":port_name,"expected_hwid":options["hwid"],"actual_hwid":id}),
                    ));
                }
                id
            } else {
                Value::Null
            };
            let device = create(&port_name, &config)?;
            Port::start(port_name, config, device, logs, sessions, options, hwid)
        })
        .await;
        let mut ports = self.ports.lock();
        ports.remove(name);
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
        port.changed_state();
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
        if op == "list_ports" {
            let available = blocking(inventory).await?;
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
        if op == "reload_config" {
            if req.owner.starts_with("mcp:") {
                return Err(req.denied("", "", op));
            }
            let root = self.root.clone();
            let cfg = blocking(move || Ok(config::load(&root)?)).await?;
            let logs = cfg.logs(&self.root);
            for p in self.opened() {
                p.sync(Some(logs.clone())).await?;
            }
            *self.cfg.write() = Arc::new(cfg);
            return Ok(json!({"reloaded":true}));
        }
        let name = name(text(args, "port", None)?)?;
        if op == "open_port" {
            return self.open(&name, args, req, device::open).await;
        }
        let port = self.get(&name);
        if matches!(op, "search_history" | "export_log") {
            if op == "export_log" && req.owner.starts_with("mcp:") {
                return Err(req.denied(&name, "", op));
            }
            if let Some(p) = port {
                p.sync(None).await?;
            }
            let root = self.logs().root;
            let mut params = args.clone();
            params["port"] = json!(name);
            let search = op == "search_history";
            return blocking(move || {
                if search {
                    journal::search(&root, &params)
                } else {
                    journal::export_log(&root, &params)
                }
            })
            .await;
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
            "read_output" => port.read_output(req, args).await,
            "send" | "send_bytes" | "execute" => port.send(req, op, args).await,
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
