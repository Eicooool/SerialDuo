pub use crate::hub::{ErrorCode, ErrorPayload, StreamFrame};
use crate::{
    config,
    hub::{blocking, Hub, Request, Result},
    VERSION,
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Read, Seek},
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::{
        tcp::{OwnedReadHalf, OwnedWriteHalf},
        TcpListener, TcpStream,
    },
    sync::{mpsc, oneshot, Semaphore},
    task::JoinSet,
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use ErrorCode::*;

pub const PROTOCOL: u32 = 2;
pub const MAX_FRAME: usize = 4 * 1024 * 1024;
type Reader = BufReader<OwnedReadHalf>;
const HANDSHAKE: Duration = Duration::from_secs(3);
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn unavailable(message: impl ToString) -> ErrorPayload {
    ServiceStopping.error(message.to_string(), json!({}))
}
fn check_version(peer: &Value) -> Result<Option<String>> {
    let version = peer["version"].as_str().unwrap_or_default();
    if peer["protocol"] != PROTOCOL || version.is_empty() {
        return Err(ProtocolIncompatible.error(
            "Incompatible service protocol. Stop the v2 service with serialduo-cli stop --legacy before upgrading.",
            json!({"service_protocol":peer["protocol"],"service_version":version,"client_protocol":PROTOCOL}),
        ));
    }
    Ok((version != VERSION)
        .then(|| format!("Client {VERSION} and service {version} use the same protocol.")))
}
pub async fn line(reader: &mut (impl AsyncBufRead + Unpin), buf: &mut Vec<u8>) -> io::Result<bool> {
    let n = reader
        .take(MAX_FRAME.saturating_sub(buf.len()) as u64)
        .read_until(b'\n', buf)
        .await?;
    if n == 0 && buf.is_empty() {
        return Ok(false);
    }
    if buf.last() != Some(&b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Incomplete or oversized frame",
        ));
    }
    Ok(true)
}
async fn receive(reader: &mut Reader, buf: &mut Vec<u8>) -> Result<Value> {
    if !line(reader, buf).await? {
        return Err(unavailable("IPC connection closed"));
    }
    let v = serde_json::from_slice(buf)?;
    buf.clear();
    Ok(v)
}
async fn send(writer: &mut (impl AsyncWrite + Unpin), value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    if bytes.len() > MAX_FRAME {
        return Err("Frame exceeds 4 MiB".into());
    }
    timeout(Duration::from_secs(10), async {
        writer.write_all(&bytes).await?;
        writer.flush().await
    })
    .await
    .map_err(unavailable)??;
    Ok(())
}
fn reply(id: u64, result: Result<Value>) -> Value {
    match result {
        Ok(data) => json!({"req_id":id,"ok":data}),
        Err(e) => json!({"req_id":id,"error":e}),
    }
}
fn slug(name: &str) -> String {
    let s = name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .to_ascii_lowercase();
    if s.is_empty() {
        "client".into()
    } else {
        s.chars().take(48).collect()
    }
}
struct Server {
    endpoint: Value,
    hub: Hub,
    shutdown: CancellationToken,
    gui: Mutex<HashSet<String>>,
    clients: Arc<Semaphore>,
    activity: Mutex<Instant>,
}
impl Server {
    fn hello(&self, hello: &Value) -> Result<(String, String, Value)> {
        if hello["secret"] != self.endpoint["secret"] {
            return Err(AuthFailed.error("Invalid service credentials", json!({})));
        }
        if check_version(hello).is_err() {
            return Err(ProtocolIncompatible.error("Incompatible client protocol", json!({"service_protocol":PROTOCOL,"service_version":VERSION,"client_protocol":hello["protocol"]})));
        }
        let role = hello["role"].as_str().ok_or("Missing role")?;
        let mode = hello["mode"]
            .as_str()
            .filter(|s| matches!(*s, "rpc" | "stream"))
            .ok_or("Expected rpc or stream")?;
        let client = &hello["client_info"];
        if !client.is_object()
            || client["name"]
                .as_str()
                .is_none_or(|s| s.is_empty() || s.len() > 256)
            || !client["version"].is_null() && !client["version"].is_string()
            || !client["pid"].is_null() && !client["pid"].is_u64()
            || !client["label"].is_null() && !client["label"].is_string()
        {
            return Err("Invalid client_info".into());
        }
        let name = client["name"].as_str().unwrap();
        let uuid = Uuid::new_v4().simple().to_string();
        let owner = match role {
            "gui" => "gui".to_owned(),
            "cli" => format!("cli:{uuid}"),
            "mcp" => format!("mcp:{}:{}", slug(name), &uuid[..8]),
            _ => return Err("Unknown client role".into()),
        };
        if self.shutdown.is_cancelled() {
            return Err(unavailable("Service is stopping"));
        }
        if role == "gui" && !self.gui.lock().insert(mode.into()) {
            return Err(
                GuiAlreadyConnected.error("Desktop is already connected", json!({"mode":mode}))
            );
        }
        let info = json!({"id":owner,"role":role,"name":name,"version":client["version"],"pid":client["pid"],"label":client["label"],"connected_at_ms":now()});
        Ok((owner, mode.into(), info))
    }
    async fn handle(self: Arc<Self>, socket: TcpStream) -> Result<()> {
        socket.set_nodelay(true)?;
        let (read, mut write) = socket.into_split();
        let mut reader = BufReader::new(read);
        let mut buf = Vec::new();
        let permit = self.clients.clone().try_acquire_owned();
        let hello = tokio::select! {
            result = timeout(HANDSHAKE, receive(&mut reader, &mut buf)) => result,
            _ = self.shutdown.cancelled() => return send(&mut write, &json!({"error":unavailable("Service is stopping")})).await,
        }
        .map_err(|_| ErrorPayload::invalid("hello", "handshake timeout"))
        .and_then(|v| v)
        .and_then(|v| {
            if permit.is_err() {
                return Err(TooManyClients.error("Client limit reached", json!({"limit":128})));
            }
            self.hello(&v)
        });
        let (owner, mode, info) = match hello {
            Ok(conn) => conn,
            Err(e) => {
                send(&mut write, &json!({"error":e})).await?;
                return Ok(());
            }
        };
        let welcome = json!({"owner":owner,"instance_id":self.endpoint["instance_id"],"protocol":PROTOCOL,
            "version":VERSION,"capabilities":["rpc","stream","cancel","journal_v2"],"server_time_ms":now()});
        *self.activity.lock() = Instant::now();
        if mode == "rpc" {
            self.hub.connect(&owner, info);
        }
        let run = async {
            send(&mut write, &welcome).await?;
            if mode == "rpc" {
                self.rpc(&owner, reader, write).await
            } else {
                self.stream(&owner, reader, write).await
            }
        };
        let result = tokio::select! {
            outcome = run => outcome,
            _ = self.shutdown.cancelled() => Ok(()),
        };
        if mode == "rpc" {
            self.hub.disconnect(&owner);
        } else {
            self.hub.sessions.events.remove(&owner);
        }
        if owner == "gui" {
            self.gui.lock().remove(&mode);
        }
        result
    }
    async fn rpc(
        self: &Arc<Self>,
        owner: &str,
        mut reader: Reader,
        mut writer: OwnedWriteHalf,
    ) -> Result<()> {
        let mut tasks = JoinSet::new();
        let mut pending = HashMap::<u64, Request>::new();
        let mut buf = Vec::new();
        let session = self.shutdown.child_token();
        let result = async {
            loop {
                tokio::select! {
                    _=session.cancelled()=>break,
                    Some(done)=tasks.join_next(),if !tasks.is_empty()=>{
                        let (id,result)=done.map_err(unavailable)?;
                        pending.remove(&id);
                        send(&mut writer,&reply(id,result)).await?;
                    }
                    frame=receive(&mut reader,&mut buf)=>{
                        let v=frame?;
                        let Some(id)=v["req_id"].as_u64() else{
                            send(&mut writer,&json!({"req_id":null,"error":ErrorPayload::invalid("req_id","expected unsigned integer")})).await?;
                            continue;
                        };
                        *self.activity.lock()=Instant::now();
                        let op=v["op"].as_str().unwrap_or("").to_owned();
                        let args=v["args"].clone();
                        let mut stop=false;
                        let immediate=if pending.contains_key(&id) || !args.is_object() || op.is_empty(){
                            Err("Invalid or duplicate request".into())
                        }else if op=="cancel"{
                            if let Some(target)=args["target_req_id"].as_u64(){
                                let token=pending.get(&target);
                                if let Some(t)=token{t.cancel.cancel();}
                                Ok(json!({"cancelled":token.is_some()}))
                            }else{Err("Missing target_req_id".into())}
                        }else if op=="progress"{
                            let received=args["target_req_id"].as_u64().and_then(|id|pending.get(&id)).map(|r|r.received.load(std::sync::atomic::Ordering::Relaxed));
                            Ok(json!({"received_bytes":received}))
                        }else if op=="stop"{
                            if args.get("force").is_some_and(|v| !v.is_boolean()) {
                                Err(ErrorPayload::invalid("force", "expected boolean"))
                            }else if owner.starts_with("mcp:"){Err(PermissionDenied.error("Cannot stop from MCP",json!({"op":"stop","port":"","policy":"shared"})))}
                            else{self.hub.stop(args["force"]==true).map(|_|{stop=true;json!({"stopped":true})})}
                        }else if pending.len()>=128{
                            Err(TooManyClients.error("Too many active requests",json!({"limit":128})))
                        }else{
                            let server=self.clone();
                            let req=Request{owner:owner.into(),id,cancel:session.child_token(),received:Default::default()};
                            pending.insert(id,req.clone());
                            tasks.spawn(async move{
                                let mut result=server.hub.call(&req,&op,&args).await;
                                if op=="list_ports"{
                                    if let Ok(out)=&mut result{out["instance_id"]=server.endpoint["instance_id"].clone();}
                                }
                                (id,result)
                            });
                            continue;
                        };
                        let sent=send(&mut writer,&reply(id,immediate)).await;
                        if stop{self.shutdown.cancel();break;}
                        sent?;
                    }
                }
            }
            Ok(())
        }
        .await;
        session.cancel();
        while tasks.join_next().await.is_some() {}
        result
    }
    async fn stream(
        &self,
        owner: &str,
        mut reader: Reader,
        mut writer: OwnedWriteHalf,
    ) -> Result<()> {
        let events = &self.hub.sessions.events;
        let stop = self.shutdown.child_token();
        let mut frames: Option<mpsc::Receiver<Arc<StreamFrame>>> = None;
        let mut buf = Vec::new();
        let mut heartbeat = tokio::time::interval(Duration::from_secs(30));
        heartbeat.tick().await;
        let mut pong = Instant::now();
        loop {
            tokio::select! {
                _=stop.cancelled()=>break,
                _=heartbeat.tick()=>{
                    if pong.elapsed()>=Duration::from_secs(90){break;}
                    send(&mut writer,&json!({"event":"ping","ts_ms":now()})).await?;
                }
                frame=receive(&mut reader,&mut buf)=>{
                    let v=frame?;
                    if v["op"]=="pong"{pong=Instant::now();continue;}
                    let id=v["req_id"].as_u64().unwrap_or(0);
                    let result=if v["op"]=="subscribe" {
                        events.subscribe(owner,v["args"].clone(),stop.clone()).map(|rx|{frames=Some(rx);json!({"subscribed":true})})
                    }else{Err("Expected subscribe or pong".into())};
                    send(&mut writer,&reply(id,result)).await?;
                }
                Some(frame)=async{frames.as_mut().unwrap().recv().await},if frames.is_some()=>{
                    events.drain(owner);
                    send(&mut writer,&json!(&*frame)).await?;
                }
            }
        }
        Ok(())
    }
}

fn lock_file(path: &Path) -> Result<fs::File> {
    Ok(fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?)
}
fn try_lock(path: &Path) -> Result<Option<fs::File>> {
    let file = lock_file(path)?;
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(file)),
        Err(e) if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn startup_lock(runtime: &Path) -> Result<fs::File> {
    fs::create_dir_all(runtime)?;
    let file = lock_file(&runtime.join("start.lock"))?;
    fs2::FileExt::lock_exclusive(&file)?;
    Ok(file)
}

pub async fn serve(idle_timeout: Option<u64>, background: bool) -> Result<()> {
    let root = config::user_home()?;
    let runtime = root.join("runtime");
    let startup = if !background {
        Some(startup_lock(&runtime)?)
    } else {
        None
    };
    let _lock = try_lock(&runtime.join("service.lock"))?
        .ok_or_else(|| unavailable("Service is already running"))?;
    // Background startup already migrated from the launching executable's directory.
    if !background {
        config::migrate(&config::home()?, &root, false)?;
    }
    let cfg = config::load(&root)?;
    fs::create_dir_all(cfg.logs(&root).root)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(unavailable)?;
    let endpoint = json!({"instance_id":Uuid::new_v4().to_string(),"pid":std::process::id(),"started_at_ms":now(),
        "port":listener.local_addr()?.port(),"secret":secret.iter().map(|b|format!("{b:02x}")).collect::<String>(),"version":VERSION,"protocol":PROTOCOL});
    let path = runtime.join("service.json");
    config::write_file(&path, &serde_json::to_vec(&endpoint)?)?;
    drop(startup);
    let server = Arc::new(Server {
        hub: Hub::new(root, cfg),
        endpoint,
        shutdown: CancellationToken::new(),
        gui: Mutex::default(),
        clients: Arc::new(Semaphore::new(128)),
        activity: Mutex::new(Instant::now()),
    });
    let mut clients = JoinSet::new();
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tokio::task::spawn_blocking(move || clean_images(&runtime.join("bin")));
    let interrupt = tokio::signal::ctrl_c();
    tokio::pin!(interrupt);
    loop {
        tokio::select! {
            _=server.shutdown.cancelled()=>break,
            Ok(())=&mut interrupt=>break,
            _=tick.tick()=>{
                server.hub.tick();
                let idle = idle_timeout.unwrap_or_else(||server.hub.idle_shutdown_seconds());
                if !server.gui.lock().is_empty() || !server.hub.idle(){*server.activity.lock()=Instant::now();}
                else if idle>0 && server.activity.lock().elapsed()>=Duration::from_secs(idle){break;}
            }
            Some(result)=clients.join_next(),if !clients.is_empty()=>{if let Err(e)=result{eprintln!("Client task failed: {e}");}}
            result=listener.accept()=>match result{
                Ok((socket,_))=>{clients.spawn(server.clone().handle(socket));}
                Err(e)=>{eprintln!("Accept failed: {e}");sleep(Duration::from_millis(100)).await;}
            }
        }
    }
    drop(listener);
    server.shutdown.cancel();
    let hub = server.clone();
    let shutdown = tokio::task::spawn_blocking(move || hub.hub.shutdown());
    let _ = timeout(Duration::from_secs(10), async {
        while clients.join_next().await.is_some() {}
        let _ = shutdown.await;
    })
    .await;
    fs::remove_file(path)?;
    Ok(())
}

fn image_digest(source: &mut fs::File) -> io::Result<[u8; 32]> {
    let mut sha = Sha256::new();
    let mut buf = vec![0u8; 65536];
    loop {
        let n = source.read(&mut buf)?;
        if n == 0 {
            break;
        }
        sha.update(&buf[..n]);
    }
    Ok(sha.finalize().into())
}
fn service_image(runtime: &Path) -> Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let sibling = exe.with_file_name("serialduo-mcp.exe");
    let path = if sibling.is_file() { sibling } else { exe };
    let mut source = crate::hub::open_file(&path)?;
    let digest = image_digest(&mut source)?;
    let hash = digest[..4]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let dir = runtime.join("bin");
    fs::create_dir_all(&dir)?;
    if crate::hub::reparse(&fs::symlink_metadata(&dir)?) {
        return Err(unavailable("Unsafe service cache directory"));
    }
    let target = dir.join(format!("service-{VERSION}-{hash}.exe"));
    if target.try_exists()? {
        let mut cached = crate::hub::open_file(&target).map_err(unavailable)?;
        if cached.metadata()?.len() != source.metadata()?.len()
            || image_digest(&mut cached)? != digest
        {
            return Err(unavailable("Invalid cached service image digest"));
        }
    } else {
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        source.rewind()?;
        io::copy(&mut source, &mut tmp)?;
        #[cfg(unix)]
        tmp.as_file()
            .set_permissions(source.metadata()?.permissions())?;
        tmp.persist_noclobber(&target).map_err(|e| e.error)?;
    }
    Ok(target)
}
fn clean_images(dir: &Path) {
    if !fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir() && !crate::hub::reparse(&m)) {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut images = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let (ver, hash) = name
                .strip_prefix("service-")?
                .strip_suffix(".exe")?
                .rsplit_once('-')?;
            if hash.len() != 8
                || !hash.bytes().all(|b| b.is_ascii_hexdigit())
                || !ver.contains('.')
                || !e.file_type().ok()?.is_file()
            {
                return None;
            }
            Some((e.metadata().ok()?.modified().ok()?, e.path()))
        })
        .collect::<Vec<_>>();
    images.sort_unstable();
    let current = std::env::current_exe().ok();
    for (_, path) in images.into_iter().rev().skip(2) {
        if current.as_ref() != Some(&path) {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(windows)]
fn launch(image: &Path, runtime: &Path, role: &str) -> io::Result<()> {
    use std::{
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE},
        Security::SECURITY_ATTRIBUTES,
        Storage::FileSystem::{CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING},
        System::Threading::*,
    };
    let exe = image
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let cwd = runtime
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let mut cmd = format!("SerialDuo serve --background {role}")
        .encode_utf16()
        .chain([0])
        .collect::<Vec<_>>();
    let attrs = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    // HANDLE_LIST requires TRUE. The only inheritable handle in the list is our private NUL.
    unsafe {
        let raw = CreateFileW(
            [78, 85, 76, 0].as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &attrs,
            OPEN_EXISTING,
            0,
            null_mut(),
        );
        if raw == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let nul = OwnedHandle::from_raw_handle(raw);
        let handles = [nul.as_raw_handle()];
        let mut size = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
            return Err(io::Error::last_os_error());
        }
        let info = STARTUPINFOEXW {
            StartupInfo: STARTUPINFOW {
                cb: size_of::<STARTUPINFOEXW>() as u32,
                dwFlags: STARTF_USESTDHANDLES,
                hStdInput: raw,
                hStdOutput: raw,
                hStdError: raw,
                ..Default::default()
            },
            lpAttributeList: list,
        };
        let mut child = PROCESS_INFORMATION::default();
        let ok = UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            handles.as_ptr().cast(),
            size_of_val(&handles),
            null_mut(),
            null(),
        ) != 0
            && CreateProcessW(
                exe.as_ptr(),
                cmd.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                null(),
                cwd.as_ptr(),
                &info.StartupInfo,
                &mut child,
            ) != 0;
        let error = io::Error::last_os_error();
        DeleteProcThreadAttributeList(list);
        if !ok {
            return Err(error);
        }
        CloseHandle(child.hThread);
        CloseHandle(child.hProcess);
    }
    Ok(())
}
#[cfg(not(windows))]
fn launch(image: &Path, runtime: &Path, role: &str) -> io::Result<()> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(image)
        .args(["serve", "--background", role])
        .current_dir(runtime)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

async fn discover(role: &str, start: bool) -> Result<Option<Value>> {
    if !matches!(role, "mcp" | "cli" | "gui") {
        return Err("Invalid client role".into());
    }
    let root = config::user_home()?;
    let runtime = root.join("runtime");
    let dir = runtime.clone();
    let _startup = blocking(move || startup_lock(&dir)).await?;
    let path = runtime.join("service.json");
    if let Some(lock) = try_lock(&runtime.join("service.lock"))? {
        if !start {
            return Ok(None);
        }
        if path.try_exists()? {
            fs::remove_file(&path)?;
        }
        let directory = runtime.clone();
        let (config, image) = tokio::join!(
            blocking(move || Ok(config::migrate(&config::home()?, &root, false)?)),
            blocking(move || service_image(&directory)),
        );
        config?;
        let image = image?;
        drop(lock);
        launch(&image, &runtime, role).map_err(unavailable)?;
        let started = Instant::now();
        let mut backoff = 2;
        while !path.try_exists()? {
            if started.elapsed() > Duration::from_secs(8) {
                return Err(unavailable(format!(
                    "Cannot start service. Check {}",
                    runtime.join("serve-error.log").display()
                )));
            }
            sleep(Duration::from_millis(backoff)).await;
            let cap = if started.elapsed() < Duration::from_millis(300) {
                8
            } else {
                100
            };
            backoff = (backoff * 2).min(cap);
        }
    }
    let endpoint: Value =
        serde_json::from_slice(&fs::read(path).map_err(unavailable)?).map_err(unavailable)?;
    Ok(Some(endpoint))
}

// The upgrade path speaks only the v1 inventory and graceful-stop subset.
pub async fn legacy(stop: bool) -> Result<Value> {
    let Some(endpoint) = discover("cli", false).await? else {
        return Ok(json!({"running":false,"open":[],"stopped":stop}));
    };
    if endpoint["protocol"] != 1
        || !endpoint["version"]
            .as_str()
            .is_some_and(|s| s.starts_with("2."))
    {
        return Err(ProtocolIncompatible.error("Expected a SerialDuo 2.x service", json!({"service_protocol":endpoint["protocol"],"service_version":endpoint["version"],"client_protocol":1})));
    }
    let port = endpoint["port"]
        .as_u64()
        .filter(|n| (1..=65535).contains(n))
        .ok_or_else(|| unavailable("Invalid legacy service port"))?;
    if !endpoint["instance_id"].is_string() || !endpoint["secret"].is_string() {
        return Err(unavailable("Invalid legacy endpoint"));
    }
    let runtime = config::user_home()?.join("runtime");
    let dir = runtime.clone();
    let _lock = blocking(move || startup_lock(&dir)).await?;
    let mut data = timeout(Duration::from_secs(10), async {
        let socket = TcpStream::connect((Ipv4Addr::LOCALHOST, port as u16))
            .await
            .map_err(unavailable)?;
        let (read, mut write) = socket.into_split();
        let mut reader = BufReader::new(read);
        send(
            &mut write,
            &json!({"role":"cli","protocol":1,"version":VERSION,"secret":endpoint["secret"]}),
        )
        .await?;
        let reply = receive(&mut reader, &mut Vec::new()).await?;
        if reply["instance_id"] != endpoint["instance_id"]
            || reply["protocol"] != 1
            || !reply["owner"].is_string()
        {
            return Err(AuthFailed.error("Legacy service identity mismatch", json!({})));
        }
        send(&mut write, &json!({"op":"list_ports","args":{}})).await?;
        let mut status = receive(&mut reader, &mut Vec::new()).await?["ok"].take();
        let ports = status["open"]
            .as_array()
            .ok_or_else(|| unavailable("Invalid legacy inventory"))?;
        if stop {
            let names = ports.iter().map(|p| p["port"].clone()).collect::<Vec<_>>();
            let busy = || {
                PortBusy.error(
                    "Close active legacy ports first",
                    json!({"port":names.first(),"blockers":names}),
                )
            };
            if !ports.is_empty() {
                return Err(busy());
            }
            send(&mut write, &json!({"op":"stop","args":{"force":false}})).await?;
            if receive(&mut reader, &mut Vec::new()).await?["ok"]["stopped"] != true {
                return Err(busy());
            }
        }
        status["running"] = json!(!stop);
        Ok(status)
    })
    .await
    .map_err(unavailable)??;
    if stop {
        wait_stopped(&runtime).await?;
        data["stopped"] = json!(true);
    }
    Ok(data)
}

async fn handshake(
    role: &str,
    mode: &str,
    info: Value,
    endpoint: &Value,
) -> Result<(Reader, OwnedWriteHalf, Option<String>)> {
    check_version(endpoint)?;
    let port = endpoint["port"]
        .as_u64()
        .filter(|n| (1..=65535).contains(n))
        .ok_or_else(|| unavailable("Invalid service port"))?;
    if !endpoint["secret"].is_string() || !endpoint["instance_id"].is_string() {
        return Err(unavailable("Invalid service endpoint"));
    }
    let mut client_info = client_info(role);
    if let Some(info) = info.as_object() {
        client_info.as_object_mut().unwrap().extend(info.clone());
    }
    timeout(HANDSHAKE, async {
        let socket = TcpStream::connect((Ipv4Addr::LOCALHOST, port as u16)).await.map_err(unavailable)?;
        socket.set_nodelay(true)?;
        let (read, mut write) = socket.into_split();
        let mut reader = BufReader::new(read);
        send(&mut write, &json!({"role":role,"mode":mode,"protocol":PROTOCOL,"version":VERSION,"secret":endpoint["secret"],"client_info":client_info})).await?;
        let value = receive(&mut reader, &mut Vec::new()).await?;
        if let Some(error) = value.get("error") {
            return Err(serde_json::from_value(error.clone())?);
        }
        if value["instance_id"] != endpoint["instance_id"] || !value["owner"].is_string() {
            return Err(AuthFailed.error("Service identity mismatch", json!({})));
        }
        Ok((reader, write, check_version(&value)?))
    })
    .await
    .map_err(unavailable)?
}
pub fn client_info(role: &str) -> Value {
    json!({"name":match role{"gui"=>"SerialDuo Desktop","mcp"=>"MCP",_=>"SerialDuo CLI"},"version":VERSION,"pid":std::process::id(),"label":null})
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>;
pub struct RpcClient {
    writer: tokio::sync::Mutex<OwnedWriteHalf>,
    pending: Pending,
    next: AtomicU64,
    closed: CancellationToken,
    version_warning: Option<String>,
}
impl Drop for RpcClient {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}
impl RpcClient {
    pub async fn connect_or_start(role: &str, client_info: Value) -> Result<Self> {
        Self::connect(role, client_info, true)
            .await?
            .ok_or_else(|| unavailable("Service not running"))
    }
    pub async fn connect(role: &str, client_info: Value, start: bool) -> Result<Option<Self>> {
        let Some(endpoint) = discover(role, start).await? else {
            return Ok(None);
        };
        let (mut reader, writer, version_warning) =
            handshake(role, "rpc", client_info, &endpoint).await?;
        let pending = Pending::default();
        let requests = pending.clone();
        let closed = CancellationToken::new();
        let stop = closed.clone();
        tokio::spawn(async move {
            let mut buf = Vec::new();
            loop {
                tokio::select! {
                    _=stop.cancelled()=>break,
                    frame=receive(&mut reader,&mut buf)=>{
                        let Ok(mut v)=frame else{break;};
                        let Some(id)=v["req_id"].as_u64() else{break;};
                        if let Some(tx)=requests.lock().remove(&id){
                            let result=match v.get_mut("error"){
                                Some(e)=>Err(serde_json::from_value(e.take()).unwrap_or_else(|_|unavailable("Invalid error payload"))),
                                None=>v.get_mut("ok").map(Value::take).ok_or_else(||unavailable("Invalid service response"))
                            };
                            let _=tx.send(result);
                        }
                    }
                }
            }
            stop.cancel();
            requests.lock().clear();
        });
        Ok(Some(Self {
            writer: tokio::sync::Mutex::new(writer),
            pending,
            next: AtomicU64::new(1),
            closed,
            version_warning,
        }))
    }
    pub fn is_closed(&self) -> bool {
        self.closed.is_cancelled()
    }
    pub fn next_id(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }
    pub async fn call(&self, op: &str, args: Value) -> Result<Value> {
        self.call_id(self.next_id(), op, args).await
    }
    pub async fn call_id(&self, id: u64, op: &str, args: Value) -> Result<Value> {
        if self.is_closed() {
            return Err(unavailable("Service disconnected"));
        }
        let seconds = match op {
            "execute" | "send" | "send_bytes" => 20_100,
            "read_output" => args["wait_seconds"].as_f64().unwrap_or(0.).clamp(0., 30.) as u64 + 40,
            "wait_for" => args["timeout"].as_f64().unwrap_or(15.).clamp(0., 120.) as u64 + 10,
            "export_log" | "search_history" => 600,
            "stop" | "cancel" => 10,
            _ => 330,
        };
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock();
            if pending.contains_key(&id) {
                return Err("Duplicate req_id".into());
            }
            pending.insert(id, tx);
        }
        let result = async {
            let mut writer = self.writer.lock().await;
            send(&mut *writer, &json!({"req_id":id,"op":op,"args":args})).await?;
            drop(writer);
            let mut data = timeout(Duration::from_secs(seconds), rx)
                .await
                .map_err(unavailable)?
                .map_err(|_| unavailable("Service disconnected"))??;
            if let Some(warning) = &self.version_warning {
                if data.is_object() {
                    data["version_warning"] = json!(warning);
                }
            }
            Ok(data)
        }
        .await;
        self.pending.lock().remove(&id);
        result
    }
    pub async fn cancel(&self, req_id: u64) -> Result<Value> {
        self.call("cancel", json!({"target_req_id":req_id})).await
    }
    pub async fn stop(&self, force: bool) -> Result<()> {
        let runtime = config::user_home()?.join("runtime");
        let dir = runtime.clone();
        let _lock = blocking(move || startup_lock(&dir)).await?;
        self.call("stop", json!({"force":force})).await?;
        wait_stopped(&runtime).await
    }
}

async fn wait_stopped(runtime: &Path) -> Result<()> {
    let begin = Instant::now();
    let mut delay = 2;
    while try_lock(&runtime.join("service.lock"))?.is_none() {
        if begin.elapsed() > Duration::from_secs(11) {
            return Err(unavailable("Timed out stopping service"));
        }
        sleep(Duration::from_millis(delay)).await;
        delay = (delay * 2).min(100);
    }
    Ok(())
}

pub struct StreamClient {
    reader: Reader,
    writer: OwnedWriteHalf,
    buf: Vec<u8>,
    queue: std::collections::VecDeque<StreamFrame>,
}
impl StreamClient {
    pub async fn connect_stream(role: &str, client_info: Value) -> Result<Self> {
        let endpoint = discover(role, true)
            .await?
            .ok_or_else(|| unavailable("Service not running"))?;
        let (reader, writer, _) = handshake(role, "stream", client_info, &endpoint).await?;
        Ok(Self {
            reader,
            writer,
            buf: Vec::new(),
            queue: Default::default(),
        })
    }
    async fn read(&mut self) -> Result<Value> {
        loop {
            let v = receive(&mut self.reader, &mut self.buf).await?;
            if v["event"] != "ping" {
                return Ok(v);
            }
            send(&mut self.writer, &json!({"op":"pong"})).await?;
        }
    }
    pub async fn subscribe(&mut self, args: Value) -> Result<()> {
        send(
            &mut self.writer,
            &json!({"req_id":1,"op":"subscribe","args":args}),
        )
        .await?;
        loop {
            let v = self.read().await?;
            if v.get("error").is_some() {
                return Err(serde_json::from_value(v["error"].clone())?);
            }
            if v["req_id"] == 1 {
                return Ok(());
            }
            self.queue.push_back(serde_json::from_value(v)?);
        }
    }
    pub async fn next_event(&mut self) -> Option<StreamFrame> {
        if let Some(f) = self.queue.pop_front() {
            return Some(f);
        }
        serde_json::from_value(self.read().await.ok()?).ok()
    }
}

#[cfg(feature = "desktop")]
pub struct Client {
    role: &'static str,
    runtime: tokio::runtime::Runtime,
    socket: Option<RpcClient>,
}
#[cfg(feature = "desktop")]
impl Client {
    pub fn new(role: &'static str) -> Self {
        Self {
            role,
            runtime: crate::runtime().expect("desktop IPC runtime"),
            socket: None,
        }
    }
    pub fn start(&mut self) -> crate::Result<()> {
        if self.socket.as_ref().is_none_or(RpcClient::is_closed) {
            self.socket = Some(
                self.runtime
                    .block_on(RpcClient::connect_or_start(
                        self.role,
                        client_info(self.role),
                    ))
                    .map_err(crate::err)?,
            );
        }
        Ok(())
    }
    pub fn stop(&mut self, force: bool) -> crate::Result<()> {
        if let Some(client) = self.socket.take() {
            self.runtime
                .block_on(client.stop(force))
                .map_err(crate::err)?;
        }
        Ok(())
    }
    pub fn call(&mut self, op: &str, args: Value) -> crate::Result<Value> {
        self.start()?;
        self.runtime
            .block_on(self.socket.as_ref().unwrap().call(op, args))
            .map_err(crate::err)
    }
}
