use crate::{err, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
#[cfg(windows)]
use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;

pub fn home() -> Result<PathBuf> {
    let root = std::env::current_exe().map_err(err)?;
    Ok(root.parent().ok_or("无法确定程序目录")?.to_owned())
}

pub fn write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

const PORT_KEYS: &[&str] = &["aliases", "pins", "top", "configs", "baud"];
const DEFAULTS: &str = r#"{
    "defaults":{"baudrate":115200,"bytesize":8,"parity":"N","stopbits":1,"flow_control":"none","rts":false,"dtr":false},
    "language":"zh-CN","theme":"light",
    "directory":"","encoding":"utf-8","font_size":13,"daily":false,"tray":false,"reconnect":false,
    "error_words":["ERROR"],"warning_words":["WARN"],
    "pins":[],"top":[],"aliases":{},"configs":{},
    "baud":{"COM6":1500000,"COM9":1500000,"COM10":1500000,"COM11":1500000},
    "presets":["","",""]
}"#;

fn filename(key: &str) -> &'static str {
    if PORT_KEYS.contains(&key) {
        "ports.json"
    } else if key == "presets" {
        "commands.json"
    } else {
        "settings.json"
    }
}

fn supported_ui_choice(key: &str, value: &Value) -> bool {
    match key {
        "language" => matches!(value.as_str(), Some("zh-CN" | "en")),
        "theme" => matches!(value.as_str(), Some("light" | "dark" | "system")),
        _ => true,
    }
}

fn initial_language(ui_language: u16) -> &'static str {
    match ui_language {
        0x0004 | 0x0804 | 0x1004 => "zh-CN", // zh-Hans, zh-CN, zh-SG
        _ => "en",
    }
}

pub fn read(dir: &Path) -> Result<Value> {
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
    validate(&prefs)?;
    Ok(prefs)
}

pub fn log_dir(root: &Path, prefs: &Value) -> PathBuf {
    match prefs["directory"].as_str() {
        Some(path) if !path.is_empty() => PathBuf::from(path),
        _ => root.join("logs"),
    }
}

fn validate(p: &Value) -> Result<()> {
    let defaults: Value = serde_json::from_str(DEFAULTS).unwrap();
    for (k, v) in defaults.as_object().unwrap() {
        if std::mem::discriminant(&p[k]) != std::mem::discriminant(v)
            || !supported_ui_choice(k, &p[k])
        {
            return Err(format!("设置项 {k} 格式错误"));
        }
    }
    let path = p["directory"].as_str().unwrap();
    if !path.is_empty() && !Path::new(path).is_absolute() {
        return Err("日志目录必须是绝对路径".into());
    }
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

pub fn save(root: &Path, prefs: &Value) -> Result<()> {
    validate(prefs)?;
    for file in ["settings.json", "ports.json", "commands.json"] {
        let path = root.join("config").join(file);
        let mut data = json!({});
        for (key, value) in prefs.as_object().unwrap() {
            if filename(key) == file {
                data[key] = value.clone();
            }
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
        read(root).unwrap()["language"],
        initial_language(unsafe { GetUserDefaultUILanguage() })
    );
    for (language, seed) in [
        ("zh-CN", include_str!("../installer/chinese.json")),
        ("en", include_str!("../installer/english.json")),
    ] {
        write_file(&path, seed.as_bytes()).unwrap();
        let prefs = read(root).unwrap();
        assert_eq!(prefs["language"], language);
        save(root, &prefs).unwrap();
        assert_eq!(read(root).unwrap()["language"], language);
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
        let prefs = read(root).unwrap();
        assert_eq!(prefs["language"], "zh-CN");
        assert_eq!(prefs["theme"], "light");
        assert_eq!(prefs["tray"], true);
    }
    let mut prefs = read(root).unwrap();
    prefs["language"] = json!("en");
    for theme in ["dark", "system"] {
        prefs["theme"] = json!(theme);
        save(root, &prefs).unwrap();
        assert_eq!(read(root).unwrap(), prefs);
    }
    for key in ["language", "theme"] {
        let mut invalid = prefs.clone();
        invalid[key] = json!("unknown");
        assert!(save(root, &invalid).is_err());
        assert_eq!(read(root).unwrap(), prefs);
    }
}

#[test]
fn portable_save_does_not_mix_settings_and_commands() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut prefs = read(root).unwrap();
    prefs["presets"][0] = json!("help");
    prefs["tray"] = json!(true);
    save(root, &prefs).unwrap();
    assert_eq!(read(root).unwrap(), prefs);
    assert!(!fs::read_to_string(root.join("config/settings.json"))
        .unwrap()
        .contains("help"));
    prefs["defaults"]["baudrate"] = json!(0);
    assert!(save(root, &prefs).is_err());
    assert_eq!(read(root).unwrap()["defaults"]["baudrate"], 115200);
}
