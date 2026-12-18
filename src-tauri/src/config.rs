use crate::{err, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
#[cfg(all(windows, any(feature = "desktop", test)))]
use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;

#[cfg(feature = "desktop")]
pub fn home() -> Result<PathBuf> {
    let root = std::env::current_exe().map_err(err)?;
    Ok(root.parent().ok_or("无法确定程序目录")?.to_owned())
}

pub fn user_home() -> Result<PathBuf> {
    let root = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("未设置 LOCALAPPDATA")?);
    if !root.is_absolute() {
        return Err("LOCALAPPDATA 必须是绝对路径".into());
    }
    Ok(root.join("SerialDuo"))
}

pub fn write_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_atomic(path, |file| file.write_all(bytes))
}

pub fn write_atomic(
    path: &Path,
    write: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> io::Result<()> {
    let parent = path.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    write(temp.as_file_mut())?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

#[cfg(any(feature = "desktop", test))]
const PORT_KEYS: &[&str] = &["aliases", "pins", "top", "configs", "baud"];
#[cfg(any(feature = "desktop", test))]
const DEFAULTS: &str = r#"{
    "defaults":{"baudrate":115200,"bytesize":8,"parity":"N","stopbits":1,"flow_control":"none","rts":false,"dtr":false},
    "language":"zh-CN","theme":"light",
    "encoding":"utf-8","font_size":13,"tray":false,"reconnect":false,
    "error_words":["ERROR"],"warning_words":["WARN"],
    "pins":[],"top":[],"aliases":{},"configs":{},
    "baud":{"COM6":1500000,"COM9":1500000,"COM10":1500000,"COM11":1500000},
    "presets":["","",""]
}"#;

#[cfg(any(feature = "desktop", test))]
fn filename(key: &str) -> &'static str {
    if PORT_KEYS.contains(&key) {
        "ports.json"
    } else if key == "presets" {
        "commands.json"
    } else if matches!(key, "directory" | "log_capacity_mib") {
        "logging.json"
    } else {
        "settings.json"
    }
}

#[cfg(any(feature = "desktop", test))]
fn supported_ui_choice(key: &str, value: &Value) -> bool {
    match key {
        "language" => matches!(value.as_str(), Some("zh-CN" | "en")),
        "theme" => matches!(value.as_str(), Some("light" | "dark" | "system")),
        _ => true,
    }
}

#[cfg(any(feature = "desktop", test))]
fn initial_language(ui_language: u16) -> &'static str {
    match ui_language {
        0x0004 | 0x0804 | 0x1004 => "zh-CN", // zh-Hans, zh-CN, zh-SG
        _ => "en",
    }
}

fn read_logging(shared: &Path) -> Result<Value> {
    let mut logs: Value = match fs::read(shared.join("config/logging.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("logging.json: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok(json!({"directory": "", "daily": false}))
        }
        Err(e) => Err(err(e)),
    }?;
    if logs.get("log_capacity_mib").is_none() && logs["daily"].is_boolean() {
        logs["log_capacity_mib"] = json!(8);
    }
    Ok(logs)
}

fn logging_options(p: &Value) -> Result<(&str, u64)> {
    let path = p["directory"].as_str().ok_or("日志目录格式错误")?;
    if !path.is_empty() && !Path::new(path).is_absolute() {
        return Err("日志目录必须是绝对路径".into());
    }
    let capacity = p["log_capacity_mib"]
        .as_u64()
        .filter(|n| (1..=128).contains(n))
        .ok_or("日志容量必须是 1 到 128 之间的整数（MiB）")?;
    Ok((path, capacity))
}

pub fn logging(shared: &Path) -> Result<(PathBuf, u64)> {
    let data = read_logging(shared)?;
    let (path, capacity) = logging_options(&data)?;
    let dir = if path.is_empty() {
        shared.join("logs")
    } else {
        PathBuf::from(path)
    };
    Ok((dir, capacity))
}

#[cfg(any(feature = "desktop", test))]
pub fn read(dir: &Path, shared: &Path) -> Result<Value> {
    let mut prefs: Value = serde_json::from_str(DEFAULTS).unwrap();
    for file in ["settings.json", "ports.json", "commands.json"] {
        let path = dir.join("config").join(file);
        match fs::read(&path) {
            Ok(bytes) => {
                let data: Value =
                    serde_json::from_slice(&bytes).map_err(|e| format!("{file}: {e}"))?;
                for (key, val) in data.as_object().ok_or("配置文件格式错误")? {
                    if filename(key) == file
                        && prefs.get(key).is_some()
                        && supported_ui_choice(key, val)
                    {
                        prefs[key] = val.clone();
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if file == "settings.json" {
                    #[cfg(windows)]
                    let id = unsafe { GetUserDefaultUILanguage() };
                    #[cfg(not(windows))]
                    let id = 0;
                    prefs["language"] = json!(initial_language(id));
                }
            }
            Err(e) => return Err(err(e)),
        }
    }
    let logs = read_logging(shared)?;
    prefs["directory"] = logs["directory"].clone();
    prefs["log_capacity_mib"] = logs["log_capacity_mib"].clone();
    validate(&prefs)?;
    Ok(prefs)
}

#[cfg(any(feature = "desktop", test))]
fn validate(p: &Value) -> Result<()> {
    let defaults: Value = serde_json::from_str(DEFAULTS).unwrap();
    for (k, v) in defaults.as_object().unwrap() {
        if std::mem::discriminant(&p[k]) != std::mem::discriminant(v)
            || !supported_ui_choice(k, &p[k])
        {
            return Err(format!("设置项 {k} 格式错误"));
        }
    }
    logging_options(p)?;
    if !matches!(
        p["encoding"].as_str(),
        Some("utf-8" | "latin-1" | "gb18030")
    ) || !matches!(p["font_size"].as_u64(), Some(10..=24))
    {
        return Err("编码或终端字号错误".into());
    }
    for key in ["pins", "top", "error_words", "warning_words", "presets"] {
        if p[key]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| !item.is_string())
        {
            return Err(format!("设置项 {key} 格式错误"));
        }
    }
    for cfg in std::iter::once(&p["defaults"]).chain(p["configs"].as_object().unwrap().values()) {
        crate::hub::Config::parse(&json!({"config":cfg}))?;
        if defaults["defaults"]
            .as_object()
            .unwrap()
            .keys()
            .any(|k| cfg.get(k).is_none())
        {
            return Err("串口参数不完整".into());
        }
    }
    if p["baud"]
        .as_object()
        .unwrap()
        .values()
        .any(|v| !matches!(v.as_u64(), Some(50..=4_000_000)))
        || p["aliases"]
            .as_object()
            .unwrap()
            .values()
            .any(|v| !v.is_string())
    {
        return Err("波特率或别名格式无效".into());
    }
    Ok(())
}

#[cfg(any(feature = "desktop", test))]
pub fn save(dir: &Path, shared: &Path, prefs: &Value) -> Result<()> {
    validate(prefs)?;
    for (root, file) in [
        (dir, "settings.json"),
        (dir, "ports.json"),
        (dir, "commands.json"),
        (shared, "logging.json"),
    ] {
        let path = root.join("config").join(file);
        let mut data = json!({});
        for (key, value) in prefs.as_object().unwrap() {
            if filename(key) == file {
                data[key] = value.clone();
            }
        }
        if file == "logging.json" {
            // 旧版后台要求共享配置中存在布尔字段 daily，否则无法启动。
            data["daily"] = json!(false);
        }
        let content = serde_json::to_vec_pretty(&data).map_err(err)?;
        if fs::read(&path).ok().as_ref() != Some(&content) {
            write_file(&path, &content).map_err(err)?
        }
    }
    Ok(())
}

#[test]
fn first_run_language_and_saved_choices() {
    for id in [0x0004, 0x0804, 0x1004] {
        assert_eq!(initial_language(id), "zh-CN");
    }
    for id in [0x0404, 0x0c04, 0x1404, 0x0409, 0x0411, 0] {
        assert_eq!(initial_language(id), "en");
    }

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let path = root.join("config/settings.json");
    #[cfg(windows)]
    assert_eq!(
        read(root, root).unwrap()["language"],
        initial_language(unsafe { GetUserDefaultUILanguage() })
    );
    for (language, seed) in [
        ("zh-CN", include_str!("../installer/chinese.json")),
        ("en", include_str!("../installer/english.json")),
    ] {
        write_file(&path, seed.as_bytes()).unwrap();
        let prefs = read(root, root).unwrap();
        assert_eq!(prefs["language"], language);
        save(root, root, &prefs).unwrap();
        assert_eq!(read(root, root).unwrap()["language"], language);
    }
}

#[test]
fn ui_choices_default_on_read_and_are_validated_before_save() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let path = root.join("config/settings.json");
    for data in [
        json!({"tray": true}),
        json!({"tray": true, "language": "unknown", "theme": "unknown"}),
        json!({"tray": true, "language": null, "theme": 0}),
    ] {
        write_file(&path, data.to_string().as_bytes()).unwrap();
        let prefs = read(root, root).unwrap();
        assert_eq!(prefs["language"], "zh-CN");
        assert_eq!(prefs["theme"], "light");
        assert_eq!(prefs["tray"], true);
    }
    let mut prefs = read(root, root).unwrap();
    prefs["language"] = json!("en");
    for theme in ["dark", "system"] {
        prefs["theme"] = json!(theme);
        save(root, root, &prefs).unwrap();
        assert_eq!(read(root, root).unwrap(), prefs);
    }
    for key in ["language", "theme"] {
        let mut invalid = prefs.clone();
        invalid[key] = json!("unknown");
        assert!(save(root, root, &invalid).is_err());
        assert_eq!(read(root, root).unwrap(), prefs);
    }
}

#[test]
fn portable_save_does_not_mix_settings_and_commands() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut prefs = read(root, root).unwrap();
    prefs["presets"][0] = json!("help");
    prefs["tray"] = json!(true);
    save(root, root, &prefs).unwrap();
    assert_eq!(read(root, root).unwrap(), prefs);
    assert!(!fs::read_to_string(root.join("config/settings.json"))
        .unwrap()
        .contains("help"));
    prefs["defaults"]["baudrate"] = json!(0);
    assert!(save(root, root, &prefs).is_err());
    assert_eq!(read(root, root).unwrap()["defaults"]["baudrate"], 115200);
}

#[test]
fn copies_share_only_logging_preferences() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("portable-a");
    let b = dir.path().join("portable-b");
    let shared = dir.path().join("user");
    let custom = dir.path().join("custom");
    let settings = a.join("config/settings.json");
    write_file(&settings, br#"{"directory":"old","daily":true}"#).unwrap();
    let mut prefs = read(&a, &shared).unwrap();
    assert_eq!(prefs["directory"], "");
    assert_eq!(prefs["log_capacity_mib"], 8);
    assert_eq!(logging(&shared).unwrap(), (shared.join("logs"), 8));

    prefs["theme"] = json!("dark");
    prefs["directory"] = json!(custom);
    prefs["log_capacity_mib"] = json!(128);
    save(&a, &shared, &prefs).unwrap();
    let local: Value = serde_json::from_slice(&fs::read(settings).unwrap()).unwrap();
    assert!(local.get("directory").is_none() && local.get("log_capacity_mib").is_none());
    let other = read(&b, &shared).unwrap();
    assert_eq!(other["theme"], "light");
    assert_eq!(other["directory"], json!(custom));
    assert_eq!(other["log_capacity_mib"], 128);
    write_file(&shared.join("config/settings.json"), b"invalid").unwrap();
    assert_eq!(logging(&shared).unwrap(), (custom, 128));
}

#[test]
fn legacy_logging_keeps_directory_and_defaults_to_eight_mib() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let path = root.join("config/logging.json");
    let custom = root.join("custom");
    for daily in [false, true] {
        let legacy = json!({"directory": custom, "daily": daily});
        write_file(&path, legacy.to_string().as_bytes()).unwrap();
        assert_eq!(logging(root).unwrap(), (custom.clone(), 8));
        let mut prefs = read(root, root).unwrap();
        assert!(prefs.get("daily").is_none());
        prefs["log_capacity_mib"] = json!(1);
        save(root, root, &prefs).unwrap();
        assert_eq!(logging(root).unwrap(), (custom.clone(), 1));
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["daily"], false);
    }
}

#[test]
fn invalid_logging_preferences_do_not_fall_back_to_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let path = root.join("config/logging.json");
    let mut prefs = read(root, root).unwrap();
    for invalid in [
        json!(0),
        json!(129),
        json!(-1),
        json!(1.5),
        json!("8"),
        Value::Null,
    ] {
        prefs["log_capacity_mib"] = invalid;
        assert!(save(root, root, &prefs).is_err());
        let data =
            json!({"directory":"","daily":false,"log_capacity_mib":prefs["log_capacity_mib"]});
        write_file(&path, data.to_string().as_bytes()).unwrap();
        assert!(logging(root).is_err());
        assert!(read(root, root).is_err());
    }
    for data in [
        "{",
        "{}",
        r#"{"directory":"relative","daily":true}"#,
        r#"{"directory":"","daily":"false"}"#,
    ] {
        write_file(&path, data.as_bytes()).unwrap();
        assert!(logging(root).is_err());
        assert!(read(root, root).is_err());
    }
}
