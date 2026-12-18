use crate::{config, err, hub::Hub, journal, Result, VERSION};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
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
const PROTOCOL: u32 = 1;
const MAX_FRAME: u64 = 2 * 1024 * 1024;

fn check_version(peer: &Value) -> Result<Option<String>> {
    let version = peer["version"].as_str().unwrap_or("unknown");
    if peer["protocol"] != PROTOCOL || version.is_empty() || !peer["version"].is_string() {
        return Err(format!(
            "后台协议不兼容（本机 {VERSION}，对端 {version}）。请用原版本停止后台后重试。Incompatible service protocol. Stop the service with its original version."
        ));
    }
    Ok((version != VERSION).then(|| format!(
        "客户端 {VERSION} 与后台 {version} 版本不同，协议兼容。Client {VERSION} and service {version} use the same protocol."
    )))
}

fn try_lock(path: &Path) -> Result<Option<fs::File>> {
    let file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(err)?;
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(file)),
        Err(e) if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(None),
        Err(e) => Err(err(e)),
    }
}

fn startup_lock(runtime: &Path) -> Result<fs::File> {
    fs::create_dir_all(runtime).map_err(err)?;
    let path = runtime.join("start.lock");
    let start = Instant::now();
    loop {
        if let Some(file) = try_lock(&path)? {
            return Ok(file);
        }
        if start.elapsed() >= Duration::from_secs(8) {
            return Err("等待后台启动或停止超时".into());
        }
        thread::sleep(Duration::from_millis(25));
    }
}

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
            out["daily_logs"] = json!(false);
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
        if let Err(message) = check_version(&hello) {
            return send(&mut channel, json!({"error":message}));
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
                json!({"owner":owner,"instance_id":self.endpoint["instance_id"],"execute_capture":true,
                       "version":VERSION,"protocol":PROTOCOL}),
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
    let root = config::user_home()?;
    let runtime = root.join("runtime");
    fs::create_dir_all(&runtime).map_err(err)?;
    let _lock = try_lock(&runtime.join("service.lock"))?.ok_or("当前用户的后台已在运行")?;
    let (dir, log_capacity_mib) = config::logging(&root)?;
    fs::create_dir_all(&dir).map_err(err)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(err)?;
    listener.set_nonblocking(true).map_err(err)?;
    let endpoint = json!({
        "instance_id":Uuid::new_v4().to_string(),"port":listener.local_addr().map_err(err)?.port(),
        "secret":Uuid::new_v4().to_string(),"version":VERSION,"protocol":PROTOCOL
    });
    let path = runtime.join("service.json");
    config::write_file(&path, &serde_json::to_vec(&endpoint).map_err(err)?).map_err(err)?;
    let server = Arc::new(Server {
        hub: Hub::new(dir.clone(), log_capacity_mib),
        root,
        dir,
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
    version_warning: Option<String>,
}

impl Client {
    pub fn new(role: &'static str) -> Self {
        Self {
            role,
            socket: None,
            execute_capture: false,
            version_warning: None,
        }
    }
    fn connect(&mut self, path: &Path) -> Result<()> {
        let bytes = fs::read(path).map_err(err)?;
        let endpoint: Value = serde_json::from_slice(&bytes).map_err(err)?;
        check_version(&endpoint)?;
        if !endpoint["secret"].is_string() || !endpoint["instance_id"].is_string() {
            return Err("无效的后台连接信息".into());
        }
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
            json!({"role":self.role,"secret":endpoint["secret"],"version":VERSION,"protocol":PROTOCOL}),
        )?;
        let response = receive(&mut channel)?;
        if let Some(message) = response["error"].as_str() {
            return Err(message.to_owned());
        }
        if response["instance_id"] != endpoint["instance_id"] || !response["owner"].is_string() {
            return Err("后台身份验证失败".into());
        }
        self.version_warning = check_version(&response)?;
        channel
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(140)))
            .map_err(err)?;
        self.execute_capture = response["execute_capture"] == true;
        self.socket = Some(channel);
        Ok(())
    }
    pub fn start(&mut self) -> Result<()> {
        self.attach(true).map(|_| ())
    }
    // Only a free service lock proves the service is stopped. Connection failures are errors.
    pub(crate) fn attach(&mut self, start: bool) -> Result<bool> {
        if self.socket.is_some() {
            return Ok(true);
        }
        let runtime = config::user_home()?.join("runtime");
        // 启动锁覆盖从检查后台到子进程公布地址的间隙。
        let _startup = startup_lock(&runtime)?;
        let path = runtime.join("service.json");
        let Some(lock) = try_lock(&runtime.join("service.lock"))? else {
            self.connect(&path)?;
            return Ok(true);
        };
        if !start {
            return Ok(false);
        }
        if path.try_exists().map_err(err)? {
            fs::remove_file(&path).map_err(err)?;
        }
        // 扩展宿主可在 MCP 会话结束后替换整个包，后台不能占用包内文件或目录。
        let executable = runtime.join("SerialDuo-service.exe");
        let source = std::env::current_exe().map_err(err)?;
        if source != executable {
            let bytes = fs::read(source).map_err(err)?;
            // Windows 在旧进程退出期间可能仍占用映像。相同文件可以直接再次启动。
            if fs::read(&executable).ok().as_ref() != Some(&bytes) {
                config::write_file(&executable, &bytes).map_err(err)?;
            }
        }
        drop(lock);
        let mut daemon = Command::new(executable);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::{
                Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE},
                System::{Console::*, Threading::CREATE_NO_WINDOW},
            };
            // Redirecting stdio alone leaves inherited pipe handles open and callers waiting for EOF.
            for id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
                unsafe {
                    let handle = GetStdHandle(id);
                    if !handle.is_null()
                        && handle != INVALID_HANDLE_VALUE
                        && SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) == 0
                    {
                        return Err(err(std::io::Error::last_os_error()));
                    }
                }
            }
            daemon.creation_flags(CREATE_NO_WINDOW);
        }
        let mut process = daemon
            .current_dir(&runtime)
            .arg("serve")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(err)?;
        let started = Instant::now();
        loop {
            thread::sleep(Duration::from_millis(50));
            if path.try_exists().map_err(err)? {
                self.connect(&path)?;
                return Ok(true);
            }
            if started.elapsed() > Duration::from_secs(5)
                || process.try_wait().map_err(err)?.is_some()
            {
                return Err(format!(
                    "无法启动后台，请检查 {}",
                    runtime.join("serve-error.log").display()
                ));
            }
        }
    }
    pub fn stop(&mut self, force: bool) -> Result<()> {
        let runtime = config::user_home()?.join("runtime");
        // 同一把锁覆盖连接和停止，避免并发 stop 向已退出的后台重复发送。
        let _startup = startup_lock(&runtime)?;
        let lock = runtime.join("service.lock");
        if try_lock(&lock)?.is_some() {
            self.socket = None;
            return Ok(());
        }
        if self.socket.is_none() {
            self.connect(&runtime.join("service.json"))?;
        }
        self.call("stop", json!({"force":force}))?;
        self.socket = None;
        for _ in 0..100 {
            if try_lock(&lock)?.is_some() {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(30));
        }
        Err("等待后台停止超时".into())
    }
    pub fn call(&mut self, op: &str, args: Value) -> Result<Value> {
        if !self.attach(false)? {
            return Err("后台未启动".into());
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
        let mut data = response.get("ok").cloned().ok_or("无效的后台响应")?;
        // The 2.2.0 service silently ignores newer history arguments.
        if op == "search_history"
            && data.get("before").is_none()
            && (args["before"].is_string() || args["regex"] == true || args["sensitive"] == true)
        {
            return Err("此查询需要新版后台。请在采集结束后用新版重启后台。Restart the service with the updated app after capture ends.".into());
        }
        if let Some(message) = &self.version_warning {
            if data.is_object() && (self.role != "gui" || op == "list_ports") {
                data["version_warning"] = json!(message);
            }
        }
        Ok(data)
    }
}

#[test]
fn frame_limit_and_incomplete_requests() {
    assert!(receive(&mut &b"{}"[..]).is_err());
    assert_eq!(receive(&mut &b"{}\n"[..]).unwrap(), json!({}));
    assert!(receive(&mut &vec![b'x'; MAX_FRAME as usize][..]).is_err());
}

#[test]
fn service_protocol_is_independent_of_release_version() {
    assert_eq!(
        check_version(&json!({"protocol":PROTOCOL,"version":VERSION})).unwrap(),
        None
    );
    let other = format!("{VERSION}-test");
    let warning = check_version(&json!({"protocol":PROTOCOL,"version":other}))
        .unwrap()
        .unwrap();
    assert!(warning.contains(&other) && warning.contains(VERSION));
    for peer in [
        json!({}),
        json!({"version":"2.1.1"}),
        json!({"version":VERSION,"protocol":PROTOCOL+1}),
    ] {
        assert!(check_version(&peer).unwrap_err().contains("协议不兼容"));
    }
}
