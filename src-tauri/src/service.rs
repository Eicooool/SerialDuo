use crate::{config, err, hub::Hub, journal, Result, VERSION};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

type Channel = BufReader<TcpStream>;
const MAX_FRAME: u64 = 2 * 1024 * 1024;
fn receive(reader: &mut impl BufRead) -> Result<Value> {
    let mut buf = Vec::new();
    reader
        .take(MAX_FRAME)
        .read_until(b'\n', &mut buf)
        .map_err(err)?;
    if buf.last() != Some(&b'\n') {
        return Err("后台通信中断或消息过长".into());
    }
    serde_json::from_slice(&buf).map_err(err)
}
fn send(channel: &mut Channel, value: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&value).map_err(err)?;
    bytes.push(b'\n');
    if bytes.len() as u64 > MAX_FRAME {
        return Err("消息过长".into());
    }
    channel.get_mut().write_all(&bytes).map_err(err)
}

struct Server {
    root: PathBuf,
    dir: PathBuf,
    daily: bool,
    endpoint: Value,
    hub: Hub,
    stopping: Mutex<bool>,
    gui: Mutex<()>,
    clients: AtomicUsize,
}

impl Server {
    fn dispatch(&self, owner: &str, op: &str, args: &Value) -> Result<Value> {
        if !args.is_object() {
            return Err("参数必须是对象".into());
        }
        let stopping = self.stopping.lock().unwrap();
        if *stopping {
            return Err("后台正在停止".into());
        }
        if op == "open_port" {
            return self.hub.call(owner, op, args);
        }
        drop(stopping);
        if op == "search_history" {
            return journal::search(&self.dir, args);
        }
        let mut out = self.hub.call(owner, op, args)?;
        if op == "list_ports" {
            out["instance_id"] = self.endpoint["instance_id"].clone();
            out["version"] = json!(VERSION);
            out["log_directory"] = json!(self.dir);
            out["default_log_directory"] = json!(self.root.join("logs"));
            out["daily_logs"] = json!(self.daily);
        }
        Ok(out)
    }

    fn handle(&self, socket: TcpStream) -> Result<()> {
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .map_err(err)?;
        socket
            .set_write_timeout(Some(Duration::from_secs(10)))
            .map_err(err)?;
        let mut channel = BufReader::new(socket);
        let hello = receive(&mut channel)?;
        if hello["secret"] != self.endpoint["secret"] {
            return Err("无效的后台凭据".into());
        }
        let role = hello["role"].as_str().ok_or("缺少客户端类型")?;
        let _gui;
        let owner = match role {
            "gui" => {
                _gui = self.gui.try_lock().map_err(|_| "主窗口已连接")?;
                "gui".into()
            }
            "cli" | "mcp" => format!("{}:{}", role, Uuid::new_v4().simple()),
            _ => return Err("无效的客户端".into()),
        };
        channel.get_ref().set_read_timeout(None).map_err(err)?;
        self.hub.connect(&owner);
        let session = (|| {
            send(
                &mut channel,
                json!({"owner":owner,"instance_id":self.endpoint["instance_id"],"execute_capture":true}),
            )?;
            loop {
                let request = receive(&mut channel)?;
                let op = request["op"].as_str().ok_or("缺少操作名")?;
                if op == "stop" && role != "mcp" {
                    let mut stopping = self.stopping.lock().unwrap();
                    let force = role == "gui" && request["args"]["force"] == true;
                    if !force && !self.hub.idle() {
                        send(&mut channel, json!({"error":"请先断开所有串口"}))?;
                        continue;
                    }
                    *stopping = true;
                    send(&mut channel, json!({"ok":{"stopped":true}}))?;
                    return Ok(());
                }
                let reply = match self.dispatch(&owner, op, &request["args"]) {
                    Ok(value) => json!({"ok":value}),
                    Err(message) => json!({"error":message}),
                };
                send(&mut channel, reply)?;
                if *self.stopping.lock().unwrap() {
                    return Ok(());
                }
            }
        })();
        self.hub.disconnect(&owner);
        session
    }
}

pub fn serve() -> Result<()> {
    let root = config::home()?;
    let runtime = root.join("runtime");
    fs::create_dir_all(&runtime).map_err(err)?;
    let lock = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(runtime.join("service.lock"))
        .map_err(err)?;
    fs2::FileExt::try_lock_exclusive(&lock).map_err(|_| "该目录的后台已在运行")?;
    let prefs = config::read(&root)?;
    let dir = config::log_dir(&root, &prefs);
    fs::create_dir_all(&dir).map_err(err)?;
    let daily = prefs["daily"] == true;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(err)?;
    listener.set_nonblocking(true).map_err(err)?;
    let endpoint = json!({"instance_id":Uuid::new_v4().to_string(),"port":listener.local_addr().map_err(err)?.port(),"secret":Uuid::new_v4().to_string()});
    let path = runtime.join("service.json");
    config::write_file(&path, &serde_json::to_vec(&endpoint).map_err(err)?).map_err(err)?;
    let server = Arc::new(Server {
        hub: Hub::new(dir.clone(), daily),
        root,
        dir,
        daily,
        endpoint,
        stopping: Mutex::new(false),
        gui: Mutex::new(()),
        clients: AtomicUsize::new(0),
    });
    while !*server.stopping.lock().unwrap() {
        match listener.accept() {
            Ok((socket, _)) => {
                if server.clients.load(Ordering::Relaxed) >= 128 {
                    continue;
                }
                socket.set_nonblocking(false).map_err(err)?;
                server.clients.fetch_add(1, Ordering::Relaxed);
                let state = server.clone();
                if thread::Builder::new()
                    .spawn(move || {
                        let _ = state.handle(socket);
                        state.clients.fetch_sub(1, Ordering::Relaxed);
                    })
                    .is_err()
                {
                    server.clients.fetch_sub(1, Ordering::Relaxed);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(25))
            }
            Err(e) => return Err(err(e)),
        }
    }
    // MCP 会话仍可能持有 Server，不能等最后一个连接退出才释放设备和日志。
    drop(listener);
    server.hub.shutdown();
    fs::remove_file(path).map_err(err)?;
    Ok(())
}

pub struct Client {
    role: &'static str,
    socket: Option<Channel>,
    execute_capture: bool,
}

impl Client {
    pub fn new(role: &'static str) -> Self {
        Self {
            role,
            socket: None,
            execute_capture: false,
        }
    }
    fn connect(&mut self) -> Result<()> {
        let bytes =
            fs::read(config::home()?.join("runtime/service.json")).map_err(|_| "后台未启动")?;
        let endpoint: Value = serde_json::from_slice(&bytes).map_err(err)?;
        let port = endpoint["port"]
            .as_u64()
            .filter(|p| (1..=65535).contains(p))
            .ok_or("无效的后台地址")?;
        let stream = TcpStream::connect_timeout(
            &(Ipv4Addr::LOCALHOST, port as u16).into(),
            Duration::from_secs(1),
        )
        .map_err(err)?;
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .map_err(err)?;
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(err)?;
        let mut channel = BufReader::new(stream);
        send(
            &mut channel,
            json!({"role":self.role,"secret":endpoint["secret"]}),
        )?;
        let response = receive(&mut channel)?;
        if response["instance_id"] != endpoint["instance_id"] || !response["owner"].is_string() {
            return Err("后台身份验证失败".into());
        }
        channel
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(140)))
            .map_err(err)?;
        self.execute_capture = response["execute_capture"] == true;
        self.socket = Some(channel);
        Ok(())
    }
    pub fn start(&mut self) -> Result<()> {
        if self.socket.is_some() || self.connect().is_ok() {
            return Ok(());
        }
        let mut process = Command::new(std::env::current_exe().map_err(err)?)
            .arg("serve")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(err)?;
        let start = Instant::now();
        loop {
            thread::sleep(Duration::from_millis(50));
            if self.connect().is_ok() {
                return Ok(());
            }
            if start.elapsed() > Duration::from_secs(5)
                || (start.elapsed() > Duration::from_millis(500)
                    && process.try_wait().map_err(err)?.is_some())
            {
                return Err("无法启动后台，请检查目录写入权限和 runtime/serve-error.log".into());
            }
        }
    }
    pub fn stop(&mut self, force: bool) -> Result<()> {
        let path = config::home()?.join("runtime/service.json");
        if force && !path.exists() {
            return Ok(());
        }
        self.call("stop", json!({"force":force}))?;
        self.socket = None;
        for _ in 0..100 {
            if !path.exists() {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(30));
        }
        Err("等待后台停止超时".into())
    }
    pub fn call(&mut self, op: &str, args: Value) -> Result<Value> {
        if self.socket.is_none() {
            self.connect()?;
        }
        if op == "execute" && args["capture"] == true && !self.execute_capture {
            return Err("请先重启后台以支持长日志采集，指令未发送".into());
        }
        // 发送中断时无法判断驱动是否收到数据。清理连接，绝不自动重放。
        let mut channel = self.socket.take().unwrap();
        send(&mut channel, json!({"op":op,"args":args}))?;
        let response = receive(&mut channel)?;
        self.socket = Some(channel);
        if let Some(message) = response["error"].as_str() {
            return Err(message.to_owned());
        }
        response.get("ok").cloned().ok_or("无效的后台响应".into())
    }
}

#[test]
fn frame_limit_and_incomplete_requests() {
    assert!(receive(&mut &b"{}"[..]).is_err());
    assert_eq!(receive(&mut &b"{}\n"[..]).unwrap(), json!({}));
    assert!(receive(&mut &vec![b'x'; MAX_FRAME as usize][..]).is_err());
}
