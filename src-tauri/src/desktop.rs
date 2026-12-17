use crate::{config, err, journal, service::Client, Result};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    process::Command,
    sync::{Arc, Mutex},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Theme, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry,
};

type Backend = Arc<Mutex<Option<Client>>>;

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
    let _ = window.set_theme(theme);
    let _ = tray.show.set_text(show);
    let _ = tray.exit.set_text(exit);
}

fn quit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // 先取走客户端，避免正在启动的窗口或重连任务在退出时又拉起后台。
        let Some(mut client) = app.state::<Backend>().lock().unwrap().take() else {
            return;
        };
        if let Err(message) = client.stop(true) {
            if let Ok(root) = config::user_home() {
                let _ = std::fs::write(root.join("runtime/gui-error.log"), message);
            }
        }
        app.exit(0);
    });
}

#[tauri::command]
fn settings(window: WebviewWindow) -> Result<Value> {
    let root = config::home()?;
    let shared = config::user_home()?;
    let prefs = config::read(&root, &shared)?;
    config::save(&root, &shared, &prefs)?;
    apply_appearance(&window, &prefs);
    Ok(prefs)
}

#[tauri::command]
fn save_settings(window: WebviewWindow, prefs: Value) -> Result<()> {
    config::save(&config::home()?, &config::user_home()?, &prefs)?;
    apply_appearance(&window, &prefs);
    Ok(())
}

#[tauri::command]
async fn rpc(state: tauri::State<'_, Backend>, op: String, args: Value) -> Result<Value> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if op == "stop" {
            return Err("请使用后台管理菜单".into());
        }
        backend
            .lock()
            .map_err(err)?
            .as_mut()
            .ok_or("正在退出")?
            .call(&op, args)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
async fn service(app: AppHandle, state: tauri::State<'_, Backend>, action: String) -> Result<()> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = backend.lock().map_err(err)?;
        let client = guard.as_mut().ok_or("正在退出")?;
        match action.as_str() {
            "restart" => {
                client.stop(false)?;
                client.start()
            }
            "start" => client.start(),
            "stop" => {
                client.stop(false)?;
                app.exit(0);
                Ok(())
            }
            _ => Err("未知的后台操作".into()),
        }
    })
    .await
    .map_err(err)?
}

fn logs(state: &Backend) -> Result<PathBuf> {
    let info = state
        .lock()
        .map_err(err)?
        .as_mut()
        .ok_or("正在退出")?
        .call("list_ports", json!({}))?;
    Ok(PathBuf::from(
        info["log_directory"].as_str().ok_or("无法确定日志目录")?,
    ))
}

#[tauri::command]
fn open_logs(state: tauri::State<'_, Backend>) -> Result<()> {
    let dir = logs(&state)?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    Command::new("explorer.exe").arg(dir).spawn().map_err(err)?;
    Ok(())
}

#[tauri::command]
async fn export_log(
    state: tauri::State<'_, Backend>,
    port: String,
    destination: PathBuf,
    encoding: String,
) -> Result<()> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        journal::export(&logs(&backend)?, &port, &encoding, &destination)
    })
    .await
    .map_err(err)?
}

fn restore(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

pub fn run() -> Result<()> {
    let root = config::home()?;
    let shared = config::user_home()?;
    let data = root.join("runtime/webview");
    // 配置读取失败时仍打开窗口，由前端显示错误并允许重试。
    let (theme, show_label, exit_label) =
        appearance(&config::read(&root, &shared).unwrap_or_default());
    std::fs::create_dir_all(&data).map_err(err)?;
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| restore(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(Arc::new(Mutex::new(Some(Client::new("gui")))))
        .invoke_handler(tauri::generate_handler![
            settings,
            save_settings,
            rpc,
            service,
            open_logs,
            export_log
        ])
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
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if config::read(&root, &shared).is_ok_and(|p| p["tray"] == true)
                    && window.hide().is_ok()
                {
                    api.prevent_close();
                }
            }
        })
        .run(tauri::generate_context!())
        .map_err(err)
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
