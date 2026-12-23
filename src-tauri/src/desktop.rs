use crate::{
    config, err,
    hub::{self, blocking, Result},
    service::{self, ErrorCode, ErrorPayload, RpcClient, StreamClient, StreamFrame},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use parking_lot::RwLock;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Theme, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tokio::{
    sync::{mpsc, watch, Mutex},
    time::{sleep, sleep_until, Instant},
};

struct Backend {
    connection: Mutex<Connection>,
    hidden: watch::Sender<bool>,
    settings: RwLock<Value>,
    quitting: AtomicBool,
}

#[derive(Default)]
struct Connection {
    rpc: Option<Arc<RpcClient>>,
    stopped: bool,
}

struct TrayItems {
    show: MenuItem<Wry>,
    exit: MenuItem<Wry>,
}

fn appearance(prefs: &Value) -> (Option<Theme>, &'static str, &'static str) {
    let theme = match prefs["theme"].as_str() {
        Some("system") => None,
        Some("dark") => Some(Theme::Dark),
        _ => Some(Theme::Light),
    };
    if prefs["language"] == "en" {
        (theme, "Open main window", "Quit")
    } else {
        (theme, "打开主窗口", "退出")
    }
}

fn apply_appearance(window: &WebviewWindow, prefs: &Value) {
    let (theme, show, exit) = appearance(prefs);
    let tray = window.state::<TrayItems>();
    *window.state::<Backend>().settings.write() = prefs.clone();
    let _ = window.set_theme(theme);
    let _ = tray.show.set_text(show);
    let _ = tray.exit.set_text(exit);
}

impl Connection {
    async fn connect(&mut self, app: &AppHandle, start: bool) -> Result<Arc<RpcClient>> {
        if let Some(rpc) = self.rpc.as_ref().filter(|rpc| !rpc.is_closed()) {
            return Ok(rpc.clone());
        }
        // A health probe must never restart a service stopped by the user or CLI.
        let launch = start || (!self.stopped && self.rpc.is_none());
        let rpc = match RpcClient::connect("gui", service::client_info("gui"), launch).await {
            Ok(Some(client)) => Arc::new(client),
            Ok(None) => {
                return Err(ErrorCode::ServiceStopping.error("Service is offline", json!({})))
            }
            Err(mut e) => {
                if e.code == ErrorCode::ProtocolIncompatible && e.details["service_protocol"] == 1 {
                    if let Ok(status) = service::legacy(false).await {
                        e.details["open"] = status["open"].clone();
                    }
                }
                return Err(e);
            }
        };
        let mut hidden = app.state::<Backend>().hidden.subscribe();
        let stream = subscribe(&mut hidden).await?;
        tauri::async_runtime::spawn(forward(app.clone(), rpc.clone(), stream, hidden));
        self.rpc = Some(rpc.clone());
        self.stopped = false;
        Ok(rpc)
    }

    async fn stop(&mut self, force: bool) -> Result<()> {
        if let Some(rpc) = self.rpc.as_ref().filter(|rpc| !rpc.is_closed()) {
            rpc.stop(force).await?;
        }
        self.stopped = true;
        self.rpc = None;
        Ok(())
    }
}

async fn service_action(app: &AppHandle, args: &Value) -> Result<Value> {
    let state = app.state::<Backend>();
    let mut conn = state.connection.lock().await;
    let force = args["force"] == true;
    match args["action"].as_str() {
        Some("stop_legacy") => return service::legacy(true).await,
        Some("stop") => {
            conn.stop(force).await?;
            return Ok(json!({"stopped":true}));
        }
        Some("restart") => conn.stop(force).await?,
        Some("start") => (),
        Some("reload") => {
            let rpc = conn.connect(app, false).await?;
            drop(conn);
            return rpc.call("reload_config", json!({})).await;
        }
        _ => return Err(ErrorPayload::invalid("action", "unknown service action")),
    }
    conn.connect(app, true).await?;
    Ok(json!({"running":true}))
}

fn open_logs(args: Value) -> Result<Value> {
    let home = config::user_home()?;
    let mut dir = config::load(&home)?.logs(&home).root;
    if let Some(port) = args["port"].as_str() {
        let name = hub::name(port)?;
        hub::safe_dir(&dir, &name, "segments", true)?;
        dir.push(name);
    } else {
        std::fs::create_dir_all(&dir)?;
    }
    Command::new("explorer.exe").arg(dir).spawn()?;
    Ok(Value::Null)
}

#[tauri::command]
async fn ipc_call(window: WebviewWindow, op: String, args: Value) -> Result<Value> {
    let app = window.app_handle();
    match op.as_str() {
        "stop" => return Err(ErrorPayload::invalid("op", "use service_action")),
        "service_action" => return service_action(app, &args).await,
        "open_logs" => return blocking(move || open_logs(args)).await,
        _ => (),
    }
    let state = app.state::<Backend>();
    // Serialize the handshake only. A long execute/export never owns this lock.
    let rpc = state.connection.lock().await.connect(app, false).await?;
    let prefs = matches!(op.as_str(), "save_settings" | "save_config_bundle")
        .then(|| args.get("settings").cloned())
        .flatten();
    let value = rpc.call(&op, args).await?;
    if op == "get_config_bundle" {
        apply_appearance(&window, &value["settings"]);
    } else if let Some(settings) = prefs {
        apply_appearance(&window, &settings);
    }
    Ok(value)
}

fn filter(hidden: &mut watch::Receiver<bool>) -> Value {
    let mode = if *hidden.borrow_and_update() {
        "alerts_only"
    } else {
        "full"
    };
    json!({"ports":["*"],"events":["*"],"mode":mode})
}

async fn subscribe(hidden: &mut watch::Receiver<bool>) -> Result<StreamClient> {
    let mut stream = StreamClient::connect_stream("gui", service::client_info("gui")).await?;
    stream.subscribe(filter(hidden)).await?;
    Ok(stream)
}

const BATCH_BYTES: usize = 16 * 1024;

#[derive(Default, Serialize)]
struct Batch {
    port: String,
    epoch: String,
    cursor: String,
    lost_bytes: u64,
    #[serde(skip_serializing_if = "is_zero")]
    overflow_dropped_chunks: u64,
    events: Vec<Value>,
    #[serde(skip)]
    bytes: usize,
    #[serde(skip)]
    received: u64,
}
fn is_zero(v: &u64) -> bool {
    *v == 0
}

impl Batch {
    fn flush(&mut self, app: &AppHandle) {
        if self.events.is_empty() && self.overflow_dropped_chunks == 0 && self.lost_bytes == 0 {
            return;
        }
        let _ = app.emit("serialduo://stream", &*self);
        self.events.clear();
        self.bytes = 0;
        self.overflow_dropped_chunks = 0;
        self.lost_bytes = 0;
    }

    fn push(&mut self, mut data: Value) {
        let end = data["stream_end"].as_u64().unwrap_or_default();
        if data["kind"] == "rx" {
            // The subscription is established before catch-up, so both can contain these bytes.
            if end <= self.received {
                return;
            }
            self.received = end;
        }
        if end >= self.received {
            self.cursor = data["cursor_end"]
                .take()
                .as_str()
                .unwrap_or_default()
                .to_string();
        }
        if let Some(obj) = data.as_object_mut() {
            for key in ["v", "epoch", "stream_end", "cursor_end"] {
                obj.remove(key);
            }
        }
        self.bytes += data["base64"].as_str().map_or(0, str::len) + 128;
        self.events.push(data);
    }

    fn replay(&mut self, page: &Value, target: u64, boot_id: &Value) -> Result<()> {
        let Some((epoch, end)) = cursor(&page["cursor"]) else {
            return Err("Missing replay cursor".into());
        };
        if epoch != self.epoch || end <= self.received {
            return Err("Stale replay cursor".into());
        }
        let bytes = STANDARD
            .decode(page["base64"].as_str().unwrap_or_default())
            .map_err(|_| "Invalid replay data")?;
        // A busy ring may have advanced between list_ports and read_output. Bytes after
        // the snapshot are already on the live subscription, sometimes in a single frame.
        let start = end.saturating_sub(bytes.len() as u64);
        let next = end.min(target);
        self.lost_bytes += start.min(next).saturating_sub(self.received);
        let len = next.saturating_sub(start) as usize;
        let mut offset = 0;
        for span in page["spans"].as_array().into_iter().flatten() {
            if offset >= len {
                break;
            }
            let n = span["len"].as_u64().unwrap_or(0).min((len - offset) as u64) as usize;
            self.events.push(
                json!({"kind":"rx","seq":span["seq"].as_u64().unwrap_or_default(),
                "boot_id":span.get("boot_id").unwrap_or(boot_id),"ts_ms":span["ts_ms"],
                "base64":STANDARD.encode(&bytes[offset..offset+n])}),
            );
            offset += n;
        }
        if offset < len {
            self.events.push(
                json!({"kind":"rx","seq":page["seq"].as_u64().unwrap_or_default(),"boot_id":boot_id,"ts_ms":page["first_ts_ms"],
                "base64":STANDARD.encode(&bytes[offset..len])}),
            );
        }
        self.received = next;
        self.cursor = format!("{}:{next}", self.epoch);
        Ok(())
    }

    async fn catch_up(&mut self, rpc: &RpcClient, app: &AppHandle, snapshot: &Value) -> Result<()> {
        let target = snapshot["rx_bytes"].as_u64().unwrap_or_default();
        while self.received < target {
            let max = (target - self.received).min(BATCH_BYTES as u64);
            let page = rpc.call("read_output",json!({
                "port":self.port,"expected_epoch":self.epoch,"cursor":format!("{}:{}",self.epoch,self.received),
                "include_base64":true,"include_spans":true,"align_utf8":false,"strip_ansi":false,"max_bytes":max
            })).await?;
            self.replay(&page, target, &snapshot["boot_id"])?;
            self.flush(app);
        }
        Ok(())
    }
}

fn cursor(value: &Value) -> Option<(&str, u64)> {
    let (epoch, n) = value.as_str()?.split_once(':')?;
    Some((epoch, n.parse().ok()?))
}

type Batches = HashMap<String, Batch>;

fn batch<'a>(app: &AppHandle, batches: &'a mut Batches, port: &str, epoch: &str) -> &'a mut Batch {
    let b = batches.entry(port.into()).or_default();
    if b.epoch != epoch {
        b.flush(app);
        *b = Batch {
            port: port.to_owned(),
            epoch: epoch.to_owned(),
            ..Default::default()
        };
    }
    b
}

async fn catch_up(app: &AppHandle, rpc: &RpcClient, batches: &mut Batches) {
    let Ok(inv) = rpc.call("list_ports", json!({})).await else {
        return;
    };
    let _ = app.emit("serialduo://inventory", &inv);
    if let Some(open) = inv["open"].as_array() {
        batches.retain(|p, _| open.iter().any(|s| s["port"] == *p));
        for s in open {
            if let (Some(port), Some(epoch)) = (s["port"].as_str(), s["epoch"].as_str()) {
                let b = batch(app, batches, port, epoch);
                let _ = b.catch_up(rpc, app, s).await;
            }
        }
    }
}

fn dispatch(app: &AppHandle, batches: &mut Batches, dirty: &mpsc::Sender<()>, frame: StreamFrame) {
    match frame.event.as_str() {
        "port_state" | "client" | "service" => {
            let _ = dirty.try_send(());
        }
        "approval_request" | "approval_resolved" => {
            let _ = app.emit("serialduo://approval", &frame.data);
        }
        "trigger" => {
            let _ = app.emit("serialduo://trigger", &frame.data);
        }
        "lock_revoked" | "suspend_timeout_warning" => {
            let _ = app.emit("serialduo://notice", &frame);
        }
        "auto_reconnected" | "devices_changed" | "journal_overflow" => {
            let _ = dirty.try_send(());
            let _ = app.emit("serialduo://notice", &frame);
        }
        "rx_overflow" => {
            if let Some((epoch, end)) = cursor(&frame.data["cursor_end"]) {
                let b = batch(app, batches, &frame.port, epoch);
                b.flush(app);
                b.lost_bytes = end.saturating_sub(b.received);
                b.received = b.received.max(end);
                b.cursor = format!("{epoch}:{}", b.received);
                b.overflow_dropped_chunks = frame.data["dropped_chunks"].as_u64().unwrap_or(1);
                b.flush(app);
            }
        }
        _ => {
            if frame.event == "security_reject" {
                let _ = app.emit("serialduo://notice", &frame);
            }
            let Some(epoch) = frame.data["epoch"].as_str() else {
                return;
            };
            let b = batch(app, batches, &frame.port, epoch);
            b.push(frame.data);
            if frame.event == "close" {
                b.flush(app);
                batches.remove(&frame.port);
                let _ = dirty.try_send(());
            } else if b.bytes >= BATCH_BYTES {
                b.flush(app);
            }
        }
    }
}

async fn inventories(app: AppHandle, rpc: Arc<RpcClient>, mut dirty: mpsc::Receiver<()>) {
    while dirty.recv().await.is_some() {
        sleep(Duration::from_millis(50)).await;
        let _ = dirty.try_recv();
        if let Ok(inv) = rpc.call("list_ports", json!({})).await {
            let _ = app.emit("serialduo://inventory", &inv);
        }
    }
}

async fn forward(
    app: AppHandle,
    rpc: Arc<RpcClient>,
    mut stream: StreamClient,
    mut hidden: watch::Receiver<bool>,
) {
    let (dirty, rx) = mpsc::channel(1);
    tokio::spawn(inventories(app.clone(), rpc.clone(), rx));
    let mut batches = Batches::new();
    let mut flush = None;
    loop {
        if !*hidden.borrow() {
            catch_up(&app, &rpc, &mut batches).await;
        }
        loop {
            tokio::select! {
                _ = rpc.disconnected() => return,
                _ = sleep_until(flush.unwrap_or_else(Instant::now)), if flush.is_some() => {
                    for b in batches.values_mut() { b.flush(&app); }
                    flush = None;
                }
                changed = hidden.changed() => {
                    if changed.is_err() { return; }
                    for b in batches.values_mut() { b.flush(&app); }
                    if stream.subscribe(filter(&mut hidden)).await.is_err() { break; }
                    if !*hidden.borrow() { catch_up(&app,&rpc,&mut batches).await; }
                }
                frame = stream.next_event() => {
                    let Some(frame) = frame else { break; };
                    dispatch(&app,&mut batches,&dirty,frame);
                    flush.get_or_insert_with(|| Instant::now()+Duration::from_millis(16));
                }
            }
        }
        for b in batches.values_mut() {
            b.flush(&app);
        }
        drop(stream);
        let mut delay = Duration::from_millis(100);
        loop {
            tokio::select! {
                _ = rpc.disconnected() => return,
                _ = sleep(delay) => (),
            }
            if let Ok(next) = subscribe(&mut hidden).await {
                stream = next;
                break;
            }
            delay = (delay * 2).min(Duration::from_secs(5));
        }
    }
}

fn quit(app: &AppHandle) {
    let state = app.state::<Backend>();
    if state.quitting.swap(true, Ordering::AcqRel) {
        return;
    }
    let settings = state.settings.read().clone();
    let app = app.clone();
    match settings["tray_quit_behavior"].as_str() {
        Some("close_window_keep_service") => app.exit(0),
        Some("stop_if_idle" | "force_stop") => {
            tauri::async_runtime::spawn(async move {
                let force = settings["tray_quit_behavior"] == "force_stop";
                let state = app.state::<Backend>();
                let result = state.connection.lock().await.stop(force).await;
                if let Err(e) = result {
                    if force || e.code != ErrorCode::PortBusy {
                        state.quitting.store(false, Ordering::Release);
                        app.dialog()
                            .message(e.to_string())
                            .title("SerialDuo")
                            .show(|_| {});
                        return;
                    }
                }
                app.exit(0);
            });
        }
        _ => {
            let message = if settings["language"] == "en" {
                "Quit the desktop app? The service and open ports will keep running."
            } else {
                "退出桌面应用？后台服务和已打开的串口将继续运行。"
            };
            app.dialog()
                .message(message)
                .title("SerialDuo")
                .buttons(MessageDialogButtons::OkCancel)
                .show(move |ok| {
                    if ok {
                        app.exit(0);
                    } else {
                        app.state::<Backend>()
                            .quitting
                            .store(false, Ordering::Release);
                    }
                });
        }
    }
}

fn visibility(app: &AppHandle, hidden: bool) {
    app.state::<Backend>().hidden.send_if_modified(|v| {
        let changed = *v != hidden;
        *v = hidden;
        changed
    });
}

fn restore(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        visibility(app, false);
    }
}

pub fn run() -> crate::Result<()> {
    let root = config::user_home()?;
    let data = root.join("runtime/webview");
    let settings = config::load(&root).unwrap_or_default().settings;
    let (theme, show_label, exit_label) = appearance(&settings);
    std::fs::create_dir_all(&data).map_err(err)?;
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| restore(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(Backend {
            connection: Default::default(),
            settings: RwLock::new(settings),
            hidden: watch::channel(false).0,
            quitting: AtomicBool::new(false),
        })
        .invoke_handler(tauri::generate_handler![ipc_call])
        .setup(move |app| {
            let show = MenuItem::with_id(app, "show", show_label, true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "quit", exit_label, true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &exit])?;
            app.manage(TrayItems { show, exit });
            WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .theme(theme)
                .data_directory(data)
                .build()?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().ok_or("缺少程序图标")?.clone())
                .tooltip("SerialDuo")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => restore(app),
                    "quit" => quit(app),
                    _ => (),
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        restore(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    let state = app.state::<Backend>();
                    if !state.quitting.load(Ordering::Acquire)
                        && state.settings.read()["tray"] == true
                        && window.hide().is_ok()
                    {
                        api.prevent_close();
                        visibility(app, true);
                    }
                }
                WindowEvent::Resized(_) => {
                    visibility(
                        app,
                        window.is_minimized().unwrap_or(false)
                            || !window.is_visible().unwrap_or(true),
                    );
                }
                _ => (),
            }
        })
        .run(tauri::generate_context!())
        .map_err(err)
}

#[test]
fn restore_preserves_rx_timestamps_and_deduplicates_queued_frames() {
    let mut batch = Batch {
        port: "COM1".into(),
        epoch: "ep".into(),
        ..Default::default()
    };
    batch
        .replay(
            &json!({"cursor":"ep:9","bytes_lost":3,"base64":STANDARD.encode(b"abcdef"),
        "spans":[{"offset":0,"len":2,"ts_ms":501,"seq":11,"boot_id":1},{"offset":2,"len":4,"ts_ms":502,"seq":13,"boot_id":2}]}),
            7,
            &json!(2),
        )
        .unwrap();
    assert_eq!(batch.lost_bytes, 3);
    assert_eq!(batch.cursor, "ep:7");
    batch.push(json!({"kind":"rx","stream_end":7,"cursor_end":"ep:7"}));
    batch.push(json!({"kind":"tx","stream_end":7,"cursor_end":"ep:7","base64":"IQ=="}));
    batch.push(
        json!({"kind":"rx","stream_end":9,"cursor_end":"ep:9","base64":STANDARD.encode(b"ef")}),
    );
    let out = json!(batch);
    assert_eq!(out["events"].as_array().unwrap().len(), 4);
    assert_eq!(out["events"][0]["ts_ms"], 501);
    assert_eq!(out["events"][1]["ts_ms"], 502);
    assert_eq!(out["events"][0]["seq"], 11);
    assert_eq!(out["events"][0]["boot_id"], 1);
    assert_eq!(out["events"][1]["seq"], 13);
    assert_eq!(out["events"][1]["base64"], STANDARD.encode(b"cd"));
    assert_eq!(out["events"][2]["kind"], "tx");
    assert_eq!(out["cursor"], "ep:9");
    assert!(out.get("received").is_none() && out.get("overflow_dropped_chunks").is_none());
}

#[test]
fn native_appearance_tracks_language_and_theme_independently() {
    assert_eq!(
        appearance(&Value::Null),
        (Some(Theme::Light), "打开主窗口", "退出")
    );
    assert_eq!(
        appearance(&json!({"language": "en", "theme": "system"})),
        (None, "Open main window", "Quit")
    );
    assert_eq!(
        appearance(&json!({"language": "zh-CN", "theme": "dark"})),
        (Some(Theme::Dark), "打开主窗口", "退出")
    );
}
