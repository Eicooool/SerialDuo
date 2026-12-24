use crate::{err, hub::schema::validate, Result};
use serde_json::{json, Value};
mod transaction;
use std::{
    collections::BTreeSet,
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};
use transaction::lock;
pub use transaction::update;

pub fn home() -> Result<PathBuf> {
    env::current_exe()
        .map_err(err)?
        .parent()
        .map(Path::to_owned)
        .ok_or("Cannot locate executable directory".into())
}

pub fn user_home() -> Result<PathBuf> {
    let exe = home()?;
    let root = if let Some(path) = env::var_os("SERIALDUO_HOME") {
        PathBuf::from(path)
    } else if exe.join(".portable").is_file()
        && exe.join(".portable").metadata().map_err(err)?.len() == 0
    {
        exe.join("data")
    } else if let Some(local) = env::var_os("LOCALAPPDATA") {
        PathBuf::from(local).join("SerialDuo")
    } else {
        #[cfg(windows)]
        return Err("LOCALAPPDATA is not set".into());
        #[cfg(not(windows))]
        PathBuf::from(env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or(
            PathBuf::from(env::var_os("HOME").ok_or("HOME is not set")?).join(".local/share"),
        ))
        .join("serialduo")
    };
    if !root.is_absolute() {
        return Err("Data directory must be absolute".into());
    }
    Ok(root)
}

pub fn write_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_atomic(path, |file| file.write_all(bytes))
}
pub fn write_atomic(
    path: &Path,
    write: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> io::Result<()> {
    stage(path, write)?.persist(path)?;
    Ok(())
}
fn stage(
    path: &Path,
    write: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> io::Result<tempfile::NamedTempFile> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    write(temp.as_file_mut())?;
    temp.as_file().sync_all()?;
    Ok(temp)
}

pub static PROFILE_SCHEMA: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("hub/profiles.schema.json")).unwrap());
pub fn serial_schema() -> &'static Value {
    &PROFILE_SCHEMA["properties"]["profiles"]["items"]["properties"]["serial"]
}

#[derive(Clone, Debug)]
pub struct LogConfig {
    pub root: PathBuf,
    pub capacity: u64,
    pub segment: u64,
    pub quota: u64,
    pub lru: bool,
}

#[derive(Clone, Debug)]
pub struct Shared {
    pub settings: Value,
    pub profiles: Value,
    pub logging: Value,
    pub commands: Value,
}
impl Default for Shared {
    fn default() -> Self {
        Self {
            settings: serde_json::from_str(
                r#"{
  "version": 3,
  "defaults": {
    "baudrate": 115200,
    "bytesize": 8,
    "parity": "N",
    "stopbits": 1,
    "flow_control": "none",
    "dtr": false,
    "rts": false
  },
  "language": "zh-CN",
  "theme": "system",
  "shortcut_scheme": "terminal_first",
  "encoding": "utf-8",
  "font_size": 13,
  "ai_activity": true,
  "ai_command_intent": true,
  "ai_annotations": true,
  "ai_findings": true,
  "tray": false,
  "tray_quit_behavior": "ask",
  "default_permission_policy": "shared",
  "dangerous_command_patterns": [
    "(?i)(?:\\b(?:flash_erase|mkfs|format|erase_all|reboot|poweroff|shutdown|halt|ubiformat|wipefs|blkdiscard|saveenv|fastboot)\\b|\\b(?:nand|sf|mmc|mtd)\\s+erase\\b|\\bdd\\s+if=|\\brm\\s+-rf\\s+/|\\bAT&F\\b)"
  ],
  "approve_hardware_controls": true,
  "merge_preset_highlight_words": true,
  "custom_highlights": [],
  "approval_timeout_seconds": 30,
  "lock_ttl_seconds": 300,
  "idle_shutdown_seconds": 600,
  "error_words": [
    "ERROR",
    "PANIC",
    "ASSERT",
    "FATAL"
  ],
  "warning_words": [
    "WARN",
    "WARNING"
  ]
}"#,
            )
            .unwrap(),
            logging: json!({"version":3,"directory":"","log_capacity_mib":32,"segment_size_mib":4,"capture_quota_mib":512,"capture_eviction":"lru"}),
            profiles: json!({"version":3,"profiles":[]}),
            commands: json!({"version":3,"commands":[]}),
        }
    }
}

fn object_schema(properties: Value) -> Value {
    let keys = properties.as_object().unwrap().keys().collect::<Vec<_>>();
    json!({"type":"object","required":keys,"properties":properties,"additionalProperties":false})
}

const DEFAULT_ON: [&str; 6] = [
    "ai_activity",
    "ai_command_intent",
    "ai_annotations",
    "ai_findings",
    "approve_hardware_controls",
    "merge_preset_highlight_words",
];

const OLD_DANGER_PATTERN: &str =
    r"(?i)\b(flash_erase|mkfs|dd\s+if=|rm\s+-rf\s+/|format|erase_all)\b";

fn fill(schema: &Value, v: &mut Value) {
    if let Some(obj) = v.as_object_mut() {
        for (k, spec) in schema["properties"].as_object().into_iter().flatten() {
            if let Some(d) = spec.get("default") {
                obj.entry(k).or_insert_with(|| d.clone());
            }
            if let Some(child) = obj.get_mut(k) {
                fill(spec, child);
            }
        }
    } else if let Some(items) = v.as_array_mut() {
        for item in items {
            fill(&schema["items"], item);
        }
    }
}

impl Shared {
    pub fn logs(&self, root: &Path) -> LogConfig {
        let v = &self.logging;
        let capacity = v["log_capacity_mib"].as_u64().unwrap() << 20;
        let path = v["directory"].as_str().unwrap();
        LogConfig {
            root: if path.is_empty() {
                root.join("logs")
            } else {
                PathBuf::from(path)
            },
            capacity,
            segment: (v["segment_size_mib"].as_u64().unwrap() << 20)
                .clamp(256 << 10, 16 << 20)
                .min(capacity / 2),
            quota: v["capture_quota_mib"].as_u64().unwrap() << 20,
            lru: v["capture_eviction"] == "lru",
        }
    }
    pub fn devices(&self) -> &[Value] {
        self.profiles["profiles"].as_array().unwrap()
    }

    fn validate(&mut self) -> Result<()> {
        let range = |lo: u64, hi: u64| json!({"type":"integer","minimum":lo,"maximum":hi});
        let strings = json!({"type":"array","items":{"type":"string"}});
        let profile = &PROFILE_SCHEMA["properties"]["profiles"]["items"]["properties"];
        let mut settings = object_schema(json!({
            "version":{"const":3},"defaults":serial_schema(),"language":{"enum":["zh-CN","en"]},
            "theme":{"enum":["light","dark","system"]},"shortcut_scheme":{"enum":["terminal_first","legacy"]},
            "encoding":profile["encoding"],"font_size":range(10,24),"tray":{"type":"boolean"},
            "tray_quit_behavior":{"enum":["ask","close_window_keep_service","stop_if_idle","force_stop"]},
            "default_permission_policy":{"enum":["read_only","approve_write","shared","exclusive"]},
            "dangerous_command_patterns":strings,"approval_timeout_seconds":range(10,300),
            "lock_ttl_seconds":range(10,3600),"idle_shutdown_seconds":range(0,86400),
            "error_words":strings,"warning_words":strings
        }));
        // Older v3 settings omit these preferences. Keep all existing fields required.
        for key in DEFAULT_ON {
            settings["properties"][key] = json!({"type":"boolean","default":true});
        }
        let highlight = object_schema(json!({
            "id":{"type":"string"},"name":{"type":"string"},"pattern":{"type":"string"},
            "regex":{"type":"boolean"},"case_sensitive":{"type":"boolean"},"enabled":{"type":"boolean"},
            "color":{"enum":["red","amber","green","blue","purple","cyan"]}
        }));
        settings["properties"]["custom_highlights"] =
            json!({"type":"array","maxItems":32,"default":[],"items":highlight});
        let logs = object_schema(json!({"version":{"const":3},"directory":{"type":"string"},
            "log_capacity_mib":range(1,1024),"segment_size_mib":range(1,16),"capture_quota_mib":range(64,4096),
            "capture_eviction":{"enum":["lru","reject"]}}));
        let cmd = object_schema(json!({"id":{"type":"string"},"name":{"type":"string"},
            "profile_id":{"type":["null","string"]},"payload":{"type":"string"},"format":{"enum":["text","hex"]},
            "newline":profile["line_ending"],"send_immediately":{"type":"boolean"},"delay_ms":range(0,5000),"tags":strings}));
        let commands =
            object_schema(json!({"version":{"const":3},"commands":{"type":"array","items":cmd}}));
        for (name, schema, value) in [
            ("settings", &settings, &self.settings),
            ("logging", &logs, &self.logging),
            ("profiles", &*PROFILE_SCHEMA, &self.profiles),
            ("commands", &commands, &self.commands),
        ] {
            validate(schema, value, name).map_err(|e| format!("{name}.json: {e}"))?;
        }
        let path = self.logging["directory"].as_str().unwrap();
        if !path.is_empty() && !Path::new(path).is_absolute() {
            return Err("Log directory must be absolute".into());
        }
        let legacy = self.settings.get("approve_hardware_controls").is_none();
        for pat in self.settings["dangerous_command_patterns"]
            .as_array_mut()
            .unwrap()
        {
            // Upgrade the shipped rule in older v3 files without changing user-defined expressions.
            if legacy && *pat == OLD_DANGER_PATTERN {
                *pat = Self::default().settings["dangerous_command_patterns"][0].take();
            }
            regex::Regex::new(pat.as_str().unwrap()).map_err(err)?;
        }
        fill(&settings, &mut self.settings);
        fill(&PROFILE_SCHEMA, &mut self.profiles);
        let mut ids = BTreeSet::new();
        for p in self.devices() {
            if !ids.insert(p["id"].as_str().unwrap()) {
                return Err("Duplicate profile ID".into());
            }
            for t in p["triggers"].as_array().unwrap() {
                if t["regex"] == true {
                    regex::Regex::new(t["pattern"].as_str().unwrap()).map_err(err)?;
                }
            }
        }
        for cmd in self.commands["commands"].as_array().unwrap() {
            if cmd["profile_id"].as_str().is_some_and(|s| !ids.contains(s)) {
                return Err("Unknown command profile_id".into());
            }
        }
        Ok(())
    }
    fn files(&self) -> [(&'static str, &Value); 4] {
        [
            ("settings", &self.settings),
            ("profiles", &self.profiles),
            ("commands", &self.commands),
            ("logging", &self.logging),
        ]
    }
    fn save(&mut self, dir: &Path) -> Result<()> {
        self.validate()?;
        for (file, v) in self.files() {
            let path = dir.join(format!("{file}.json"));
            let bytes = serde_json::to_vec_pretty(v).map_err(err)?;
            if fs::read(&path).ok().as_ref() != Some(&bytes) {
                write_file(&path, &bytes).map_err(err)?;
            }
        }
        Ok(())
    }
}
fn load_json(path: &Path) -> Result<Value> {
    let bytes = fs::read(path).map_err(err)?;
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
        .map_err(|e| format!("{}: {e}", path.display()))
}
fn read(dir: &Path) -> Result<Shared> {
    Ok(Shared {
        settings: load_json(&dir.join("settings.json"))?,
        profiles: load_json(&dir.join("profiles.json"))?,
        commands: load_json(&dir.join("commands.json"))?,
        logging: load_json(&dir.join("logging.json"))?,
    })
}
pub fn load(root: &Path) -> Result<Shared> {
    let dir = root.join("config");
    let _lock = lock(&dir)?;
    let mut cfg = read(&dir)?;
    cfg.validate()?;
    Ok(cfg)
}

fn copy_fields(dest: &mut Value, source: &Value, keys: &[&str]) {
    for &key in keys {
        if let Some(v) = source.get(key) {
            dest[key] = v.clone();
        }
    }
}

fn upgrade(cfg: &mut Shared, ports: &Value, presets: &Value, reconnect: bool) -> Result<()> {
    let mut names = BTreeSet::new();
    let pinned = |name: &str| {
        ["top", "pins"]
            .iter()
            .any(|k| ports[k].as_array().into_iter().flatten().any(|p| p == name))
    };
    for key in ["configs", "aliases", "baud"] {
        if let Some(v) = ports.get(key) {
            names.extend(
                v.as_object()
                    .ok_or("Expected port map")?
                    .keys()
                    .map(String::as_str),
            );
        }
    }
    for key in ["top", "pins"] {
        if let Some(v) = ports.get(key) {
            for p in v.as_array().ok_or("Expected pinned array")? {
                names.insert(p.as_str().ok_or("Expected port name")?);
            }
        }
    }
    for port in names {
        let name = crate::hub::name(port).map_err(err)?;
        let alias = ports["aliases"][port].as_str().filter(|v| !v.is_empty());
        let baud = &ports["baud"][port];
        let serial = &ports["configs"][port];
        let legacy_default =
            matches!(name.as_str(), "COM6" | "COM9" | "COM10" | "COM11") && baud == 1500000;
        if serial.is_null()
            && alias.is_none()
            && !pinned(port)
            && (baud.is_null() || legacy_default)
        {
            continue;
        }
        let mut config = cfg.settings["defaults"].clone();
        if !serial.is_null() {
            config = serial.clone();
        } else if !baud.is_null() {
            config["baudrate"] = baud.clone();
        }
        let id = name.to_ascii_lowercase();
        if cfg.devices().iter().any(|p| p["id"] == id) {
            continue;
        }
        cfg.profiles["profiles"].as_array_mut().ok_or("Invalid profiles")?.push(json!({
            "id":id,"alias":alias.unwrap_or(&name),"match":{"port_fallback":name},"pinned":pinned(port),
            "auto_reconnect":reconnect,"serial":config,"encoding":cfg.settings["encoding"]
        }));
    }
    if !presets.is_null() {
        for (i, item) in presets
            .as_array()
            .ok_or("Expected presets array")?
            .iter()
            .enumerate()
        {
            let payload = item.as_str().ok_or("Expected text preset")?;
            if !payload.is_empty() {
                cfg.commands["commands"].as_array_mut().ok_or("Invalid commands")?.push(json!({
                    "id":format!("cmd_{}",i+1),"name":payload.chars().take(20).collect::<String>(),"profile_id":null,
                    "payload":payload,"format":"text","newline":"\r\n","send_immediately":false,"delay_ms":0,"tags":[]
                }));
            }
        }
    }
    Ok(())
}

fn version(dir: &Path) -> Result<u32> {
    match fs::read_to_string(dir.join("schema_version")) {
        Ok(v) => v.trim().parse().map_err(err),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(err(e)),
    }
}

pub fn migrate(exe: &Path, root: &Path, dry: bool) -> Result<Value> {
    let dir = root.join("config");
    let _lock = if dry && dir.join("migration.lock").is_file() {
        let file = fs::File::open(dir.join("migration.lock")).map_err(err)?;
        file.lock_shared().map_err(err)?;
        Some(file)
    } else if dry {
        None
    } else {
        fs::create_dir_all(&dir).map_err(err)?;
        Some(lock(&dir)?)
    };
    let v = version(&dir)?;
    if v > 3 {
        return Err("Unsupported newer configuration version".into());
    }
    if v == 3 {
        read(&dir)?.validate()?;
        return Ok(json!({"migrated":false,"schema_version":3,"dry_run":dry}));
    }
    let mut cfg = Shared::default();
    let mut old = json!({});
    let backup = dir.join("backup-v2");
    for (base, label) in [(root, "shared"), (exe, "executable")] {
        let src = base.join("config");
        if !src.try_exists().map_err(err)? || (label == "executable" && root == exe) {
            continue;
        }
        for entry in fs::read_dir(src).map_err(err)? {
            let entry = entry.map_err(err)?;
            let path = entry.path();
            if path
                .extension()
                .is_none_or(|ext| !ext.eq_ignore_ascii_case("json"))
                || !entry.file_type().map_err(err)?.is_file()
            {
                continue;
            }
            let dest = backup.join(label).join(entry.file_name());
            if !dry && !dest.try_exists().map_err(err)? {
                write_file(&dest, &fs::read(&path).map_err(err)?).map_err(err)?;
            }
            let key = path
                .file_stem()
                .unwrap()
                .to_string_lossy()
                .to_ascii_lowercase();
            if !matches!(
                key.as_str(),
                "ports" | "commands" | "settings" | "logging" | "profiles"
            ) {
                continue;
            }
            if key == "logging" && old.get(&key).is_some() {
                continue;
            }
            let value = load_json(if dest.exists() { &dest } else { &path })?;
            if !value.is_object() {
                return Err(format!("Expected object in {key}.json"));
            }
            if value["version"].as_u64().is_some_and(|n| n > 3) {
                return Err("Unsupported newer configuration version".into());
            }
            old[&key] = value;
        }
    }
    for (key, v) in [
        ("settings", &mut cfg.settings),
        ("profiles", &mut cfg.profiles),
        ("commands", &mut cfg.commands),
        ("logging", &mut cfg.logging),
    ] {
        if old[key]["version"] == 3 {
            *v = old[key].clone();
        }
    }
    copy_fields(
        &mut cfg.settings,
        &old["settings"],
        &[
            "defaults",
            "language",
            "theme",
            "encoding",
            "font_size",
            "tray",
            "error_words",
            "warning_words",
        ],
    );
    let reconnect = old["settings"]["reconnect"] == true;
    if !old["logging"].is_null() {
        if old["logging"]["log_capacity_mib"].is_null() && old["logging"]["daily"].is_boolean() {
            cfg.logging["log_capacity_mib"] = json!(8);
        }
        copy_fields(
            &mut cfg.logging,
            &old["logging"],
            &["directory", "log_capacity_mib"],
        );
    }
    if !cfg.profiles["profiles"].is_array() {
        return Err("Invalid profiles".into());
    }
    upgrade(
        &mut cfg,
        &old["ports"],
        &old["commands"]["presets"],
        reconnect,
    )?;
    if dry {
        cfg.validate()?;
    } else {
        cfg.save(&dir)?;
        write_file(&dir.join("schema_version"), b"3").map_err(err)?;
    }
    Ok(
        json!({"migrated":!dry,"dry_run":dry,"schema_version":3,"profiles":cfg.devices().len(),
        "commands":cfg.commands["commands"].as_array().unwrap().len(),"auto_reconnect":reconnect,"backup":backup}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migration_is_idempotent_and_retains_real_legacy_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("app");
        let root = tmp.path().join("user");
        let path = exe.join("config/ports.json");
        let mut serial = Shared::default().settings["defaults"].clone();
        serial["baudrate"] = json!(1500000);
        let ports = json!({"configs":{"COM6":serial},"baud":{"COM6":1500000,"COM9":1500000,"COM10":9600,"COM11":1500000},
            "aliases":{"COM11":"board"},"pins":["COM3"],"top":["COM6"]});
        write_file(&path, ports.to_string().as_bytes()).unwrap();
        write_file(
            &exe.join("config/settings.json"),
            br#"{"language":"en","reconnect":true}"#,
        )
        .unwrap();
        write_file(
            &exe.join("config/commands.json"),
            br#"{"presets":["","help",""]}"#,
        )
        .unwrap();
        write_file(
            &root.join("config/logging.json"),
            br#"{"directory":"","daily":true}"#,
        )
        .unwrap();
        assert_eq!(migrate(&exe, &root, true).unwrap()["profiles"], 4);
        assert!(!root.join("config/schema_version").exists());
        migrate(&exe, &root, false).unwrap();
        assert_eq!(migrate(&exe, &root, false).unwrap()["migrated"], false);
        assert_eq!(load_json(&path).unwrap(), ports);
        assert_eq!(
            load_json(&root.join("config/backup-v2/executable/ports.json")).unwrap(),
            ports
        );
        let cfg = load(&root).unwrap();
        assert_eq!(cfg.logging["log_capacity_mib"], 8);
        assert!(cfg.logging.get("daily").is_none());
        assert_eq!(cfg.settings["language"], "en");
        assert_eq!(cfg.commands["commands"][0]["newline"], "\r\n");
        assert!(cfg
            .devices()
            .iter()
            .all(|p| p["auto_reconnect"] == true && p["id"] != "com9"));
        let com6 = cfg.devices().iter().find(|d| d["id"] == "com6").unwrap();
        assert_eq!(com6["pinned"], true);
        assert_eq!(com6["serial"]["baudrate"], 1500000);
    }

    #[test]
    fn v3_defaults_only_fill_missing_preferences() {
        let mut cfg = Shared::default();
        cfg.settings
            .as_object_mut()
            .unwrap()
            .remove("custom_highlights");
        for key in DEFAULT_ON {
            assert_eq!(
                cfg.settings.as_object_mut().unwrap().remove(key),
                Some(json!(true))
            );
        }
        cfg.validate().unwrap();
        assert_eq!(cfg.settings, Shared::default().settings);
        for key in DEFAULT_ON {
            cfg.settings[key] = json!("false");
            assert!(cfg.validate().is_err());
            cfg.settings[key] = json!(false);
            cfg.validate().unwrap();
            assert_eq!(cfg.settings[key], false);
        }
        cfg.settings["defaults"]
            .as_object_mut()
            .unwrap()
            .remove("dtr");
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn old_rules_upgrade_without_rewriting_custom_expressions() {
        let mut cfg = Shared::default();
        let custom = r"(?i)\bflash_custom\b";
        cfg.settings
            .as_object_mut()
            .unwrap()
            .remove("approve_hardware_controls");
        cfg.settings["dangerous_command_patterns"] = json!([OLD_DANGER_PATTERN, custom]);
        cfg.validate().unwrap();
        let rules = &cfg.settings["dangerous_command_patterns"];
        assert_eq!(rules[1], custom);
        let danger = regex::Regex::new(rules[0].as_str().unwrap()).unwrap();
        for input in [
            "rm -rf /",
            "dd if=/dev/zero",
            "reboot",
            "poweroff",
            "shutdown -r",
            "halt",
            "nand erase",
            "sf erase",
            "mmc erase",
            "mtd erase",
            "ubiformat",
            "wipefs",
            "blkdiscard",
            "saveenv",
            "fastboot",
            "at&f",
        ] {
            assert!(danger.is_match(input), "{input}");
        }
        assert!(!danger.is_match("rebooted"));
        cfg.settings["dangerous_command_patterns"] = json!([]);
        cfg.validate().unwrap();
        assert_eq!(cfg.settings["dangerous_command_patterns"], json!([]));
    }

    #[test]
    fn v3_highlights_check_colors_and_limit() {
        let mut cfg = Shared::default();
        let rule = json!({"id":"r1","name":"I2C","pattern":"nack","regex":true,
            "case_sensitive":false,"enabled":true,"color":"cyan"});
        cfg.settings["custom_highlights"] = json!([rule]);
        cfg.validate().unwrap();
        cfg.settings["custom_highlights"][0]["color"] = json!("orange");
        assert!(cfg.validate().is_err());
        cfg.settings["custom_highlights"] = json!(vec![rule; 33]);
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn validate_all_four_files_before_committing() {
        let mut cfg = Shared::default();
        cfg.validate().unwrap();
        let mut profile =
            json!({"id":"board","match":{},"serial":cfg.settings["defaults"],"alias":"dev"});
        cfg.profiles["profiles"] = json!([profile]);
        cfg.validate().unwrap();
        assert_eq!(cfg.devices()[0]["raw_tcp_http_guard"], true);
        assert_eq!(cfg.devices()[0]["match"]["usb_location"], Value::Null);
        assert_eq!(cfg.devices()[0]["local_echo"], false);
        assert_eq!(cfg.devices()[0]["send_delay_char_ms"], 0);
        assert_eq!(cfg.devices()[0]["send_delay_line_ms"], 0);
        for (k, v) in [
            ("triggers", json!([{}])),
            ("id", json!("X")),
            ("serial", json!({"baudrate":115200})),
            ("match", json!({"port_fallback":"../COM4"})),
            ("match", json!({"usb_location":0})),
            ("local_echo", json!(0)),
            ("send_delay_char_ms", json!(101)),
            ("send_delay_line_ms", json!(2001)),
            ("unknown", json!(false)),
            ("permission_policy", json!("public")),
        ] {
            let mut bad = cfg.clone();
            bad.profiles["profiles"][0][k] = v;
            assert!(bad.validate().is_err(), "{k}");
        }
        profile["match"] = json!({"vid_pid":"0123:abCd"});
        cfg.profiles["profiles"] = json!([profile]);
        assert!(cfg.validate().is_err());
        for k in [
            "approval_timeout_seconds",
            "lock_ttl_seconds",
            "idle_shutdown_seconds",
            "dangerous_command_patterns",
        ] {
            let mut bad = Shared::default();
            bad.settings[k] = json!(-1);
            assert!(bad.validate().is_err());
        }
        let mut bad = Shared::default();
        bad.commands["commands"] = json!([{"id":"bad","delay_ms":5001}]);
        assert!(bad.validate().is_err());
        for k in [
            "directory",
            "log_capacity_mib",
            "segment_size_mib",
            "capture_quota_mib",
            "capture_eviction",
            "daily",
        ] {
            let mut bad = Shared::default();
            bad.logging[k] = json!(0);
            assert!(bad.validate().is_err());
        }
    }
}

pub(crate) fn has_serial(hwid: &str) -> bool {
    hwid.split_whitespace()
        .any(|v| v.strip_prefix("SER=").is_some_and(|s| !s.is_empty()))
}
fn vid_pid(hwid: &str) -> Option<&str> {
    hwid.split_whitespace()
        .find_map(|s| s.strip_prefix("VID:PID="))
}
pub fn resolve_profile<'a>(
    profiles: &'a [Value],
    port: &str,
    hwid: &str,
    usb_location: Option<&str>,
    devices: &[Value],
) -> Option<&'a Value> {
    let others = devices.iter().filter(|d| d["port"] != port);
    let other_hwid = |id: &str| others.clone().any(|d| d["hwid"] == id);
    let other_location = |location: &str| {
        others
            .clone()
            .any(|d| d["usb_location"].as_str().map(str::trim) == Some(location))
    };
    let serial = has_serial(hwid);
    if serial {
        let exact = profiles.iter().filter(|p| p["match"]["hwid_exact"] == hwid);
        if let Some(p) = preferred(exact, port, other_hwid(hwid)) {
            return Some(p);
        }
    }
    let compatible = profiles.iter().filter(|p| {
        let exact = p["match"]["hwid_exact"].as_str().unwrap_or_default();
        !has_serial(exact) || exact == hwid || (!serial && !other_hwid(exact))
    });
    let location = usb_location.map(str::trim).filter(|s| !s.is_empty());
    if let Some(location) = location {
        let matches = compatible
            .clone()
            .filter(|p| p["match"]["usb_location"] == location);
        if let Some(p) = preferred(matches, port, other_location(location)) {
            return Some(p);
        }
    }
    if let Some(id) = vid_pid(hwid) {
        let id = id.to_ascii_uppercase();
        let matches = compatible.filter(|p| {
            let saved = p["match"]["usb_location"].as_str().unwrap_or_default();
            p["match"]["vid_pid"] == id
                && (saved.is_empty()
                    || location == Some(saved)
                    || (location.is_none() && !other_location(saved)))
        });
        // A model-wide template still applies when the pinned sibling is unplugged.
        let shared = matches.clone().any(|p| {
            ["hwid_exact", "usb_location", "port_fallback"]
                .iter()
                .all(|&key| p["match"][key].as_str().is_none_or(str::is_empty))
        }) || others.clone().any(|d| {
            d["hwid"]
                .as_str()
                .and_then(vid_pid)
                .is_some_and(|v| v.eq_ignore_ascii_case(&id))
        });
        if let Some(p) = preferred(matches, port, shared) {
            return Some(p);
        }
    }
    profiles.iter().find(|p| {
        p["match"]["port_fallback"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(port))
            && ["hwid_exact", "usb_location", "vid_pid"]
                .iter()
                .all(|&key| p["match"][key].as_str().is_none_or(str::is_empty))
    })
}
fn preferred<'a>(
    matches: impl Iterator<Item = &'a Value>,
    port: &str,
    shared: bool,
) -> Option<&'a Value> {
    // Composite UARTs may have overwritten last_seen_port. Keep unbound policies available.
    let matches = matches
        .filter(|p| {
            !shared
                || p["match"]["port_fallback"]
                    .as_str()
                    .is_none_or(|s| s.is_empty() || s == port)
        })
        .collect::<Vec<_>>();
    if matches.len() == 1 {
        return Some(matches[0]);
    }
    matches
        .iter()
        .copied()
        .find(|p| p["match"]["port_fallback"] == port)
        .or_else(|| matches.into_iter().find(|p| p["last_seen_port"] == port))
}
pub fn find_profile<'a>(profiles: &'a [Value], key: &str) -> crate::hub::Result<&'a Value> {
    let mut matches = profiles
        .iter()
        .filter(|p| p["alias"] == key || p["id"] == key);
    let profile = matches
        .next()
        .ok_or_else(|| crate::hub::ErrorPayload::invalid("profile", "unknown alias or ID"))?;
    if matches.next().is_some() {
        return Err(crate::hub::ErrorPayload::invalid(
            "profile",
            "ambiguous alias or ID",
        ));
    }
    Ok(profile)
}
pub fn with_profiles(mut devices: Vec<Value>, profiles: &[Value]) -> Vec<Value> {
    for i in 0..devices.len() {
        let v = &devices[i];
        let p = resolve_profile(
            profiles,
            v["port"].as_str().unwrap(),
            v["hwid"].as_str().unwrap(),
            v["usb_location"].as_str(),
            &devices,
        );
        let v = &mut devices[i];
        v.as_object_mut().unwrap().remove("usb_interface");
        v["profile"]=json!(p.map(|p|json!({"id":p["id"],"alias":p["alias"],"notes":p["notes"],"baudrate":p["serial"]["baudrate"]})));
    }
    devices
}
pub fn remember_port(root: &Path, id: &str, port: &str) -> Result<()> {
    let dir = root.join("config");
    let _lock = lock(&dir)?;
    let mut cfg = read(&dir)?;
    cfg.validate()?;
    if let Some(profile) = cfg.profiles["profiles"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|p| p["id"] == id && p["last_seen_port"] != port)
    {
        profile["last_seen_port"] = json!(port);
        let data = serde_json::to_vec_pretty(&cfg.profiles).map_err(err)?;
        write_file(&dir.join("profiles.json"), &data).map_err(err)?;
    }
    Ok(())
}
impl Shared {
    pub fn bundle(&self) -> Value {
        json!({"settings":self.settings,"logging":self.logging,"commands":self.commands["commands"],"profiles":self.profiles["profiles"]})
    }
    pub fn list_commands(&self, args: &Value) -> crate::hub::Result<Value> {
        let profile = crate::hub::text(args, "profile_id", Some(""))?;
        let mut commands = self.commands["commands"].clone();
        if !profile.is_empty() {
            commands
                .as_array_mut()
                .unwrap()
                .retain(|cmd| cmd["profile_id"].is_null() || cmd["profile_id"] == profile);
        }
        Ok(json!({"commands":commands}))
    }
}
#[test]
fn hardware_priority_and_ambiguous_names() {
    let hwid = "USB VID:PID=1234:5678 SER=42";
    let generic = "USB VID:PID=1234:5678";
    let profiles = [
        json!({"id":"fallback","match":{"port_fallback":"COM4"}}),
        json!({"id":"no_serial","alias":"board","match":{"vid_pid":"1234:5678","hwid_exact":generic},"last_seen_port":"COM3"}),
        json!({"id":"same_type","alias":"board","match":{"vid_pid":"1234:5678","port_fallback":"COM4"}}),
        json!({"id":"location","match":{"usb_location":"Hub 1","port_fallback":"COM9"}}),
        json!({"id":"exact","match":{"hwid_exact":hwid}}),
    ];
    assert_eq!(
        resolve_profile(&profiles, "COM4", hwid, Some("Hub 1"), &[]).unwrap()["id"],
        "exact"
    );
    assert_eq!(
        resolve_profile(&profiles, "COM4", generic, Some("Hub 1"), &[]).unwrap()["id"],
        "location"
    );
    assert_eq!(
        resolve_profile(&profiles, "COM4", generic, None, &[]).unwrap()["id"],
        "same_type"
    );
    assert_eq!(
        resolve_profile(&profiles, "COM3", generic, Some(" "), &[]).unwrap()["id"],
        "no_serial"
    );
    assert_eq!(
        resolve_profile(&profiles, "COM4", "Serial:COM4", None, &[]).unwrap()["id"],
        "fallback"
    );
    assert!(resolve_profile(&profiles, "COM9", generic, None, &[]).is_none());
    assert!(find_profile(&profiles, "board").is_err());
}
