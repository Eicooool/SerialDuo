use super::*;
use regex::Regex;
use std::{collections::HashMap, fs, io, path::Path, sync::LazyLock};
use uuid::Uuid;

pub(super) struct Watcher {
    line: Vec<u8>,
    seen: u64,
    encoding: String,
    rules: Vec<(Regex, Value)>,
    errors: Regex,
    warnings: Regex,
    pub error_count: u64,
    pub warning_count: u64,
}
fn words(settings: &Value, key: &str) -> Result<Regex> {
    let list = settings[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|w| !w.is_empty())
        .map(regex::escape)
        .collect::<Vec<_>>();
    let pattern = if list.is_empty() {
        r"\b\B".to_string()
    } else {
        format!("(?i)({})", list.join("|"))
    };
    Regex::new(&pattern).map_err(|e| ErrorPayload::invalid(key, e))
}
impl Watcher {
    pub fn new(profile: &Value, settings: &Value) -> Result<Self> {
        let mut rules = Vec::new();
        for rule in profile["triggers"].as_array().into_iter().flatten() {
            if rule["enabled"] == false {
                continue;
            }
            let pat = text(rule, "pattern", None)?;
            if pat.is_empty() {
                continue;
            }
            let expr = if rule["regex"] == true {
                pat.into()
            } else {
                regex::escape(pat)
            };
            rules.push((
                Regex::new(&expr).map_err(|e| ErrorPayload::invalid("pattern", e))?,
                rule.clone(),
            ));
        }
        Ok(Self {
            line: Vec::new(),
            seen: 0,
            rules,
            encoding: profile["encoding"]
                .as_str()
                .or_else(|| settings["encoding"].as_str())
                .unwrap_or("utf-8")
                .to_string(),
            errors: words(settings, "error_words")?,
            warnings: words(settings, "warning_words")?,
            error_count: 0,
            warning_count: 0,
        })
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Vec<(Value, String)> {
        let mut hits = Vec::new();
        for chunk in bytes.split_inclusive(|b| matches!(*b, b'\r' | b'\n')) {
            self.line.extend_from_slice(chunk);
            let end = chunk.last().is_some_and(|b| matches!(*b, b'\r' | b'\n'))
                || self.line.len() >= 16384;
            if end || !self.rules.is_empty() {
                let raw = decode(&self.line, &self.encoding)
                    .unwrap_or_else(|_| String::from_utf8_lossy(&self.line).into_owned());
                let line = journal::strip_ansi(raw.trim_end_matches(['\r', '\n']));
                if !line.is_empty() {
                    if self.seen & 1 == 0 && self.errors.is_match(&line) {
                        self.error_count += 1;
                        self.seen |= 1;
                    }
                    if self.seen & 2 == 0 && self.warnings.is_match(&line) {
                        self.warning_count += 1;
                        self.seen |= 2;
                    }
                    for (i, (regex, rule)) in self.rules.iter().enumerate() {
                        let bit = 4u64 << i;
                        if self.seen & bit == 0 && regex.is_match(&line) {
                            self.seen |= bit;
                            hits.push((rule.clone(), line.chars().take(512).collect()));
                        }
                    }
                }
            }
            if end {
                self.line.clear();
                self.seen = 0;
            }
        }
        hits
    }
}
pub(super) fn marker(args: &Value) -> Result<Value> {
    let label = text(args, "label", None)?;
    let note = text(args, "note", Some(""))?;
    let severity = text(args, "severity", Some("info"))?;
    if !(1..=64).contains(&label.chars().count()) {
        return Err(ErrorPayload::invalid("label", "expected 1..64 characters"));
    }
    if note.chars().count() > 512 {
        return Err(ErrorPayload::invalid(
            "note",
            "expected at most 512 characters",
        ));
    }
    if !matches!(severity, "info" | "warn" | "error") {
        return Err(ErrorPayload::invalid(
            "severity",
            "expected info, warn or error",
        ));
    }
    Ok(json!({"label":label,"note":note,"severity":severity}))
}

// Compare line multiplicities so one inserted diagnostic cannot shift the entire boot.
pub(super) fn diff(
    root: &Path,
    port: &str,
    current: u64,
    args: &Value,
    settings: &Value,
) -> Result<Value> {
    static STAMP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\s*\[\s*[0-9]+(?:\.[0-9]+)?\]\s*").unwrap());
    let a = number(
        args,
        "boot_a",
        0,
        u32::MAX as u64,
        current.saturating_sub(1),
    )?;
    let b = number(args, "boot_b", 0, u32::MAX as u64, current)?;
    let limit = number(args, "max_diffs", 1, 200, 80)? as usize;
    let errors = words(settings, "error_words")?;
    let mut prev = HashMap::<String, usize>::new();
    let (mut diffs, mut new_errors) = (Vec::new(), Vec::new());
    let mut truncated = false;
    let mut totals = [0, 0];
    let mut remaining = 8 * 1024 * 1024usize;
    for (index, id) in [a, b].into_iter().enumerate() {
        let params = json!({"port":port,"boot_id":id,"encoding":text(args,"encoding",Some("utf-8"))?,"strip_ansi":args["strip_ansi"]!=false});
        truncated |= journal::visit(root, &params, false, |line| {
            let value = line["text"].as_str().unwrap();
            let value = if args["ignore_timestamps"] == false {
                value
            } else {
                STAMP.find(value).map_or(value, |m| &value[m.end()..])
            };
            totals[index] += 1;
            if index == 0 {
                if let Some(n) = prev.get_mut(value) {
                    *n += 1;
                } else if remaining >= value.len() + 64 {
                    remaining -= value.len() + 64;
                    prev.insert(value.to_owned(), 1);
                } else {
                    truncated = true;
                }
            } else if let Some(n) = prev.get_mut(value).filter(|v| **v > 0) {
                *n -= 1;
            } else {
                let sample = value.chars().take(1024).collect::<String>();
                if errors.is_match(value) && new_errors.len() < limit {
                    new_errors.push(sample.clone());
                }
                if diffs.len() < limit {
                    diffs.push(json!({"kind":"added","text":sample}));
                } else {
                    truncated = true;
                }
            }
            Ok(true)
        })?;
    }
    let mut removed = prev
        .into_iter()
        .filter(|(_, n)| *n != 0)
        .collect::<Vec<_>>();
    removed.sort_unstable();
    for (value, n) in removed {
        if diffs.len() == limit {
            truncated = true;
            break;
        }
        diffs.push(
            json!({"kind":"removed","text":value.chars().take(1024).collect::<String>(),"count":n}),
        );
    }
    Ok(
        json!({"port":port,"boot_a":a,"boot_b":b,"lines_a":totals[0],"lines_b":totals[1],"new_errors":new_errors,"diffs":diffs,"truncated":truncated}),
    )
}

pub(super) fn bundle(
    root: &Path,
    snapshot: Value,
    profile: Value,
    meta: Value,
    settings: Value,
) -> Result<Value> {
    let port = text(&snapshot, "port", None)?;
    let boot = snapshot["boot_id"].as_u64().unwrap_or(0);
    let ts = now();
    let id = format!("{}-{}", ts, &Uuid::new_v4().simple().to_string()[..12]);
    let uri = format!("serialduo://incidents/{id}");
    let mut lines = Vec::new();
    let args = json!({"port":port,"kinds":["rx","tx","tx_error","disconnect","boot","marker"],"encoding":profile["encoding"].as_str().unwrap_or("utf-8")});
    journal::visit(root, &args, true, |mut line| {
        if let Some(s) = line["text"].as_str() {
            line["text"] = json!(s.chars().take(1024).collect::<String>());
        }
        lines.push(line);
        Ok(lines.len() < 200)
    })?;
    lines.reverse();
    let summary = diff(
        root,
        port,
        boot,
        &json!({"max_diffs":20,"encoding":args["encoding"]}),
        &settings,
    )?;
    let related = capture::list(root, port)?
        .into_iter()
        .filter(|entry| entry["ts_ms"].as_i64().unwrap_or_default() >= ts - 1_800_000)
        .map(|v| v["capture_id"].clone())
        .collect::<Vec<_>>();
    let mut markdown=format!("# {}\n\n{} · {} · {} · boot {} · {}\n\n{}\n\n## Serial settings\n\n```json\n{}\n```\n\n## New errors since boot {}\n\n",
        meta["label"].as_str().unwrap(),port,profile["alias"].as_str().unwrap_or(""),meta["severity"].as_str().unwrap(),
        boot,ts,meta["note"].as_str().unwrap(),snapshot["config"],boot.saturating_sub(1));
    let errors = summary["new_errors"].as_array().unwrap();
    if errors.is_empty() {
        markdown.push_str("No new errors detected.\n");
    }
    for error in errors {
        markdown.push_str(&format!("- {}\n", error.as_str().unwrap()));
    }
    markdown.push_str("\n## Recent timeline\n\n");
    for line in &lines {
        markdown.push_str(&format!(
            "    {} {} {} {}\n",
            line["time"].as_str().unwrap_or_default(),
            line["kind"].as_str().unwrap(),
            line["source"].as_str().unwrap_or_default(),
            line["text"].as_str().unwrap().replace(['\r', '\n'], " ")
        ));
    }
    if !related.is_empty() {
        markdown.push_str("\n## Related captures\n\n");
        for v in &related {
            let cap = v.as_str().unwrap();
            markdown.push_str(&format!(
                "- [{cap}](serialduo://port/{port}/capture/{cap})\n"
            ));
        }
    }
    let data = json!({"incident_id":id,"uri":uri,"created_at_ms":ts,"port":port,"profile":profile,"profile_alias":profile["alias"],"config":snapshot["config"],
        "label":meta["label"],"note":meta["note"],"severity":meta["severity"],"recent_timeline":lines,"boot_summary":summary,"related_captures":related,"markdown":markdown});
    let path = safe_dir(root, port, "incidents", true)?.join(format!("{id}.json"));
    config::write_file(&path, &serde_json::to_vec(&data)?)?;
    Ok(data)
}

pub(super) fn incidents(root: &Path, id: Option<&str>) -> Result<Value> {
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{13}-[a-f0-9]{12}$").unwrap());
    if id.is_some_and(|id| id != "latest" && !ID.is_match(id)) {
        return Err(ErrorPayload::invalid(
            "incident_id",
            "invalid incident identifier",
        ));
    }
    let mut files = BTreeMap::new();
    let matches = |name: &str| id.is_none_or(|v| v == "latest" || v == name);
    if root.exists() {
        for item in fs::read_dir(root)? {
            let Some(port) = item?.file_name().to_str().and_then(|s| super::name(s).ok()) else {
                continue;
            };
            let dir = match safe_dir(root, &port, "incidents", false) {
                Ok(path) => path,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            for item in fs::read_dir(dir)? {
                let path = item?.path();
                if let Some(stem) = path
                    .file_name()
                    .and_then(|s| s.to_str()?.strip_suffix(".json"))
                    .filter(|s| ID.is_match(s) && matches(s))
                {
                    files.insert(stem.to_string(), path);
                    if files.len() > 50 {
                        files.pop_first();
                    }
                }
            }
        }
    }
    let mut index = Vec::new();
    for (key, path) in files.into_iter().rev() {
        let file = capture::open_file(&path)?;
        if file.metadata()?.len() > 4 << 20 {
            continue;
        }
        let Ok(mut data) = serde_json::from_reader::<_, Value>(io::BufReader::new(file)) else {
            continue;
        };
        if data["incident_id"] != key || !data["markdown"].is_string() {
            continue;
        }
        if id.is_some() {
            return Ok(data);
        }
        data.as_object_mut().unwrap().retain(|k, _| {
            matches!(
                k.as_str(),
                "incident_id"
                    | "uri"
                    | "created_at_ms"
                    | "port"
                    | "profile_alias"
                    | "label"
                    | "severity"
                    | "note"
            )
        });
        index.push(data);
    }
    if id.is_some() {
        return Err(ErrorPayload::invalid("incident_id", "incident not found"));
    }
    Ok(json!({"incidents":index}))
}
