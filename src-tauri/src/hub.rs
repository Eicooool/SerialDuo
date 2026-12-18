mod capture;
mod device;
mod port;
mod telnet;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::PathBuf;
use std::sync::{atomic::AtomicUsize, Arc, Mutex};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub(crate) use device::inventory;
pub(crate) use port::decode;
use port::Port;

type Result<T> = std::result::Result<T, String>;

trait Device: Send + Sync {
    fn read(&self, bytes: &mut [u8]) -> io::Result<usize>;
    fn write(&self, bytes: &[u8]) -> io::Result<usize>;
    fn cancel(&self) {}
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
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
        Self {
            baudrate: 115200,
            bytesize: 8,
            parity: "N".into(),
            stopbits: 1.,
            flow_control: "none".into(),
            dtr: false,
            rts: false,
        }
    }
}

impl Config {
    pub(crate) fn parse(args: &Value) -> Result<Self> {
        let config: Self = match args.get("config") {
            Some(value) if value.is_object() => {
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?
            }
            Some(_) => return Err("config must be an object".into()),
            None => Self::default(),
        };
        if !(50..=4_000_000).contains(&config.baudrate) {
            return Err("baudrate must be 50..4000000".into());
        }
        if !(5..=8).contains(&config.bytesize)
            || !matches!(config.parity.as_str(), "N" | "E" | "O" | "M" | "S")
        {
            return Err("Invalid bytesize or parity".into());
        }
        if ![1., 1.5, 2.].contains(&config.stopbits)
            || !matches!(config.flow_control.as_str(), "none" | "rtscts" | "xonxoff")
        {
            return Err("Invalid stopbits or flow_control".into());
        }
        Ok(config)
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
    Err("Use a Windows COM name, for example COM3 (COM1..COM65535).".into())
}

fn text<'a>(args: &'a Value, key: &str, default: Option<&'a str>) -> Result<&'a str> {
    match args.get(key) {
        Some(value) => value.as_str(),
        None => default,
    }
    .ok_or_else(|| format!("{key} must be a string"))
}

pub struct Hub {
    ports: Mutex<BTreeMap<String, Arc<Port>>>,
    clients: Mutex<BTreeSet<String>>,
    telnet_count: Arc<AtomicUsize>,
    log_dir: PathBuf,
    log_capacity_mib: u64,
}

impl Hub {
    pub fn new(log_dir: PathBuf, log_capacity_mib: u64) -> Self {
        Self {
            ports: Mutex::default(),
            clients: Mutex::default(),
            telnet_count: Arc::default(),
            log_dir,
            log_capacity_mib,
        }
    }

    pub fn connect(&self, owner: &str) {
        if owner.starts_with("mcp:") {
            self.clients.lock().unwrap().insert(owner.to_string());
        }
    }

    pub fn disconnect(&self, owner: &str) {
        self.clients.lock().unwrap().remove(owner);
        for port in self.ports.lock().unwrap().values() {
            port.leave(owner);
        }
    }

    pub fn idle(&self) -> bool {
        self.ports.lock().unwrap().is_empty()
    }

    pub fn shutdown(&self) {
        let ports = std::mem::take(&mut *self.ports.lock().unwrap());
        for port in ports.into_values() {
            let _ = port.close(None);
        }
    }

    fn open(
        &self,
        name: &str,
        args: &Value,
        create: impl FnOnce(&Config) -> Result<Arc<dyn Device>>,
    ) -> Result<Value> {
        let config = Config::parse(args)?;
        if let Some(hwid) = args.get("hwid") {
            if hwid.as_str().is_none_or(str::is_empty)
                || !device::inventory()?
                    .iter()
                    .any(|p| p["port"] == name && p["hwid"] == *hwid)
            {
                return Err(format!("{name} hardware changed or is no longer present"));
            }
        }
        let mut ports = self.ports.lock().unwrap();
        if let Some(port) = ports.get(name) {
            if port.config != config {
                return Err(
                    "Port is already open with different parameters; no settings were changed."
                        .into(),
                );
            }
            let mut state = port.snapshot();
            state["created"] = json!(false);
            return Ok(state);
        }
        if ports.len() >= 32 {
            return Err("At most 32 ports may be open".into());
        }
        let device = create(&config)?;
        let port = Port::start(
            name,
            config,
            device,
            &self.log_dir,
            self.log_capacity_mib,
            self.telnet_count.clone(),
        )?;
        let mut state = port.snapshot();
        state["created"] = json!(true);
        ports.insert(name.to_owned(), port);
        Ok(state)
    }

    pub fn call(&self, owner: &str, op: &str, args: &Value) -> Result<Value> {
        if op == "list_ports" {
            let available = device::inventory()?;
            let open: Vec<Value> = self
                .ports
                .lock()
                .unwrap()
                .values()
                .map(|p| p.snapshot())
                .collect();
            return Ok(json!({
                "available": available, "open": open, "mcp_clients": *self.clients.lock().unwrap(),
                "log_capacity_mib": self.log_capacity_mib
            }));
        }
        let name = name(text(args, "port", None)?)?;
        if op == "open_port" {
            return self.open(&name, args, |cfg| device::open(&name, cfg));
        }
        let mut ports = self.ports.lock().unwrap();
        let port = ports
            .get(&name)
            .ok_or_else(|| format!("{name} is not open. Call open_port first."))?
            .clone();
        if (op == "disconnect_client" || args.get("expected_epoch").is_some())
            && args["expected_epoch"].as_str() != Some(&port.epoch)
        {
            return Err("Serial port was reopened. Refresh its status before continuing.".into());
        }
        if op == "close_port" {
            port.close(Some(owner))?;
            ports.remove(&name);
            return Ok(json!({"closed": name}));
        }
        drop(ports);
        match op {
            "port_status" => Ok(port.snapshot()),
            "read_output" => port.read_output(args),
            "send" => {
                let data = if args.get("base64").is_some() {
                    STANDARD
                        .decode(text(args, "base64", None)?)
                        .map_err(|e| e.to_string())?
                } else {
                    port::encode(
                        text(args, "text", None)?,
                        text(args, "encoding", Some("utf-8"))?,
                    )?
                };
                let (_, seq) = port.write(owner, &data)?;
                let mut status = port.snapshot();
                status["written"] = json!(data.len());
                status["write_sequence"] = json!(seq);
                Ok(status)
            }
            "execute" => port.execute(owner, args),
            "disconnect_client" if owner == "gui" => {
                let id = text(args, "client_id", None)?;
                port.disconnect_client(id)?;
                Ok(json!({"disconnected":id}))
            }
            "lock_port" | "unlock_port" => {
                let target = text(args, "target", Some(owner))?;
                if owner != "gui" && target != owner {
                    return Err("Only the GUI can change another session's write lock".into());
                }
                let clients = self.clients.lock().unwrap();
                port.change_lock(owner, target, op == "lock_port", clients.contains(target))?;
                Ok(port.snapshot())
            }
            _ => Err("Unknown operation".into()),
        }
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.shutdown();
    }
}
