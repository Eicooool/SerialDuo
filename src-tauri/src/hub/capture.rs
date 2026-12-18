use super::{decode, port::PAGE, ErrorCode::*, ErrorPayload, Result};
use crate::{config::LogConfig, journal::strip_ansi};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Local;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};
use tempfile::NamedTempFile;
use uuid::Uuid;

const PREVIEW: usize = 1024;
const FILE_LIMIT: u64 = 128 << 20;
static PUBLISH: Mutex<()> = Mutex::new(());

pub(crate) fn safe_dir(root: &Path, port: &str, leaf: &str, create: bool) -> io::Result<PathBuf> {
    if super::name(port).ok().as_deref() != Some(port) {
        return Err(io::Error::other("Invalid port path"));
    }
    if create {
        fs::create_dir_all(root)?;
    }
    let base = root.canonicalize()?;
    let mut path = base.clone();
    for component in [port, leaf] {
        path.push(component);
        if create {
            match fs::create_dir(&path) {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(e),
            }
        }
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_dir() || reparse(&meta) {
            return Err(io::Error::other("Unsafe log directory"));
        }
        let actual = path.canonicalize()?;
        #[cfg(windows)]
        let valid = actual.as_os_str().eq_ignore_ascii_case(path.as_os_str());
        #[cfg(not(windows))]
        let valid = actual == path;
        if !valid {
            return Err(io::Error::other("Invalid log directory"));
        }
        path = actual;
    }
    Ok(root.join(port).join(leaf))
}
pub(crate) fn reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

pub(super) fn entries(dir: &Path) -> io::Result<Vec<(SystemTime, PathBuf, u64)>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if !path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("log"))
        {
            continue;
        }
        let meta = fs::symlink_metadata(&path)?;
        if meta.is_file() && !reparse(&meta) {
            files.push((meta.modified()?, path, meta.len()));
        }
    }
    files.sort_unstable();
    Ok(files)
}

fn quota(limit: u64) -> ErrorPayload {
    CaptureQuotaExceeded.error("Capture quota exceeded", json!({"limit_bytes":limit}))
}
fn publish(
    file: NamedTempFile,
    received: u64,
    limit: u64,
    lru: bool,
) -> Result<(String, Vec<String>)> {
    file.as_file().sync_all()?;
    if file.as_file().metadata()?.len() != received {
        return Err(io::Error::other("Capture length mismatch").into());
    }
    if received > limit.min(FILE_LIMIT) {
        return Err(quota(limit.min(FILE_LIMIT)));
    }
    let _guard = PUBLISH.lock();
    let dir = file.path().parent().unwrap();
    let files = entries(dir)?;
    let mut total = received + files.iter().map(|f| f.2).sum::<u64>();
    let mut evicted = Vec::new();
    if total > limit && !lru {
        return Err(quota(limit));
    }
    let id = format!(
        "{}-{}",
        Local::now().format("%Y%m%d-%H%M%S"),
        Uuid::new_v4().simple()
    );
    let path = dir.join(format!("{id}.log"));
    file.persist_noclobber(&path).map_err(|e| e.error)?;
    for (_, old, size) in files {
        if total <= limit {
            break;
        }
        if let Err(e) = fs::remove_file(&old) {
            let _ = fs::remove_file(&path);
            return Err(e.into());
        }
        total -= size;
        evicted.push(old.file_stem().unwrap().to_string_lossy().into_owned());
    }
    Ok((id, evicted))
}

#[derive(Default)]
pub(super) struct Output {
    capture: Option<(LogConfig, String)>,
    pub received: u64,
    gaps: u64,
    pub tail: Vec<u8>,
    head: Vec<u8>,
    file: Option<NamedTempFile>,
    error: Option<ErrorPayload>,
}
impl Output {
    pub fn new(capture: Option<(LogConfig, String)>) -> Self {
        Self {
            capture,
            ..Self::default()
        }
    }
    pub fn push(&mut self, bytes: &[u8], lost: u64) {
        self.received += bytes.len() as u64;
        self.gaps += lost;
        if self.head.len() < PREVIEW {
            self.head
                .extend_from_slice(&bytes[..bytes.len().min(PREVIEW - self.head.len())]);
        }
        self.tail.extend_from_slice(bytes);
        if self.capture.is_some() && self.error.is_none() {
            if let Err(e) = self.append(bytes) {
                self.file = None;
                self.error = Some(e);
            }
        }
        self.tail.drain(..self.tail.len().saturating_sub(PAGE));
    }
    fn append(&mut self, bytes: &[u8]) -> Result<()> {
        if self.received > FILE_LIMIT {
            return Err(quota(FILE_LIMIT));
        }
        if let Some(f) = self.file.as_mut() {
            f.write_all(bytes)?;
        } else if self.received > PAGE as u64 {
            let (cfg, port) = self.capture.as_ref().unwrap();
            let mut f = NamedTempFile::new_in(safe_dir(&cfg.root, port, "captures", true)?)?;
            f.write_all(&self.tail)?;
            self.file = Some(f);
        }
        Ok(())
    }
    pub fn finish(mut self, args: &Value, out: &mut Value) -> Result<()> {
        let encoding = super::text(args, "encoding", Some("utf-8"))?;
        let render = |data: &[u8]| -> Result<String> {
            let s = decode(data, encoding)?;
            Ok(if args["strip_ansi"] != false {
                strip_ansi(&s)
            } else {
                s
            })
        };
        out["received_bytes"] = json!(self.received);
        out["rx_gap_bytes"] = json!(self.gaps);
        if self.capture.is_none() || self.received <= PAGE as u64 {
            out["text"] = json!(render(&self.tail)?);
            if args["include_base64"] == true {
                out["base64"] = json!(STANDARD.encode(&self.tail));
            }
        }
        let Some((cfg, port)) = self.capture else {
            out["bytes_lost"] = json!(self.gaps + self.received - self.tail.len() as u64);
            return Ok(());
        };
        let mut omitted = 0;
        if self.received > PAGE as u64 {
            let tail = &self.tail[self.tail.len() - PREVIEW..];
            out["preview"] = json!({"head":render(&self.head)?,"tail":render(tail)?});
            omitted = self.received - (2 * PREVIEW) as u64;
        }
        let mut saved = None;
        let mut evicted = vec![];
        if let Some(file) = self.file {
            match publish(file, self.received, cfg.quota, cfg.lru) {
                Ok((id, removed)) => {
                    saved = Some(id);
                    evicted = removed;
                }
                Err(e) => self.error = Some(e),
            }
        }
        let path = saved.as_ref().map(|id| format!("{port}/captures/{id}.log"));
        out["preview_omitted_bytes"] = json!(omitted);
        out["saved_bytes"] = json!(if saved.is_some() { self.received } else { 0 });
        out["capture_id"] = json!(saved);
        out["capture_path"] = json!(path);
        out["capture_abs_path"] = json!(saved.map(|id| cfg
            .root
            .join(port)
            .join("captures")
            .join(format!("{id}.log"))));
        out["evicted_captures"] = json!(evicted);
        out["capture_error"] = json!(self.error);
        out["capture_complete"] = json!(self.gaps == 0 && self.error.is_none());
        Ok(())
    }
}

fn valid_id(id: &str) -> bool {
    static CAPTURE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^[0-9]{8}-[0-9]{6}-[a-f0-9]{32}$").unwrap()
    });
    CAPTURE.is_match(id)
}
pub(super) fn list(root: &Path, port: &str) -> Result<Vec<Value>> {
    let dir = match safe_dir(root, port, "captures", false) {
        Ok(path) => path,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut output = Vec::new();
    for (time, path, len) in entries(&dir)?.into_iter().rev() {
        let Some(id) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| valid_id(s))
        else {
            continue;
        };
        output.push(json!({"capture_id":id,"total_bytes":len,"ts_ms":chrono::DateTime::<chrono::Utc>::from(time).timestamp_millis(),
            "capture_path":format!("{port}/captures/{id}.log"),"capture_abs_path":path}));
    }
    Ok(output)
}
pub(crate) fn open_file(path: &Path) -> io::Result<fs::File> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || reparse(&meta) {
        return Err(io::Error::other("Unsafe file"));
    }
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path)?;
    let opened = file.metadata()?;
    if !opened.is_file() || reparse(&opened) {
        return Err(io::Error::other("Unsafe file"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != opened.dev() || meta.ino() != opened.ino() {
            return Err(io::Error::other("File identity changed"));
        }
    }
    Ok(file)
}
pub(super) fn call(root: &Path, op: &str, args: &Value, req: &super::Request) -> Result<Value> {
    use super::{number, text};
    use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
    let port = text(args, "port", None)?;
    if op == "list_captures" {
        return Ok(json!({"port":port,"captures":list(root,port)?}));
    }
    if op == "prune_captures" {
        let keep = number(
            args,
            "keep",
            0,
            1000000,
            if args.get("older_than_days").is_some() {
                0
            } else {
                10
            },
        )?;
        let days = number(args, "older_than_days", 0, 365000, 0)?;
        let before = super::now() - (days as i64) * 86_400_000;
        let _guard = PUBLISH.lock();
        let mut removed = Vec::new();
        for entry in list(root, port)?.into_iter().skip(keep as usize) {
            req.check()?;
            if entry["ts_ms"].as_i64().unwrap() <= before {
                let dir = safe_dir(root, port, "captures", false)?;
                let id = entry["capture_id"].as_str().unwrap();
                fs::remove_file(dir.join(format!("{id}.log")))?;
                removed.push(entry["capture_id"].clone());
            }
        }
        return Ok(json!({"port":port,"removed":removed}));
    }
    let id = text(args, "capture_id", None)?;
    if !valid_id(id) {
        return Err(ErrorPayload::invalid(
            "capture_id",
            "invalid capture identifier",
        ));
    }
    let mut file = safe_dir(root, port, "captures", false)
        .and_then(|p| open_file(&p.join(format!("{id}.log"))))
        .map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                CaptureNotFound.error("Capture not found", json!({"port":port,"capture_id":id}))
            } else {
                ErrorPayload::io(port, e)
            }
        })?;
    let len = file.metadata()?.len();
    if len > FILE_LIMIT {
        return Err(quota(FILE_LIMIT));
    }
    let encoding = text(args, "encoding", Some("utf-8"))?;
    let render = |data: &[u8]| -> Result<String> {
        let s = decode(data, encoding)?;
        Ok(if args["strip_ansi"] != false {
            strip_ansi(&s)
        } else {
            s
        })
    };
    let mut result = json!({"port":port,"capture_id":id});
    if op != "search_capture" {
        let offset = number(args, "offset_bytes", 0, len, 0)?;
        let max = number(args, "max_bytes", 1, PAGE as u64, 16384)?;
        file.seek(SeekFrom::Start(offset))?;
        let summary = op == "capture_summary";
        let mut bytes = vec![0; (len - offset).min(if summary { 4096 } else { max }) as usize];
        file.read_exact(&mut bytes)?;
        let next = offset + bytes.len() as u64;
        result["total_bytes"] = json!(len);
        let mut body = render(&bytes)?;
        if summary {
            if next < len {
                let start = next.max(len.saturating_sub(4096));
                if start > next {
                    body.push_str("\n…\n");
                }
                file.seek(SeekFrom::Start(start))?;
                bytes.resize((len - start) as usize, 0);
                file.read_exact(&mut bytes)?;
                body.push_str(&render(&bytes)?);
            }
            result["text"]=json!(format!("{id} ({len} bytes)\n{body}\nUse read_capture or search_capture for the full capture."));
        } else {
            result["text"] = json!(body);
            result["offset_bytes"] = json!(offset);
            result["next_offset_bytes"] = json!(next);
            result["has_more"] = json!(next < len);
            if args["include_base64"] == true {
                result["base64"] = json!(STANDARD.encode(bytes));
            }
        }
        return Ok(result);
    }
    if !(1..=256).contains(&text(args, "keyword", None)?.chars().count()) {
        return Err(ErrorPayload::invalid(
            "keyword",
            "expected 1..256 characters",
        ));
    }
    let query = crate::journal::matcher(args)?;
    let context = number(args, "context_lines", 0, 10, 2)? as usize;
    let limit = number(args, "limit", 1, 200, 50)? as usize;
    let mut reader = BufReader::with_capacity(PAGE, file);
    let mut before = std::collections::VecDeque::new();
    let mut hits: Vec<Value> = Vec::new();
    let (mut total, mut line_no, mut offset) = (0u64, 1u64, 0u64);
    let mut line = Vec::new();
    let mut budget = 256 * 1024usize;
    let mut matched_line = false;
    let mut first_chunk = String::new();
    let mut line_start = 0;
    // A 256-character literal can span two reads. Keep overlap without buffering a whole line.
    while offset < len {
        req.check()?;
        let n = reader
            .by_ref()
            .take((len - offset).min(PAGE as u64))
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        let body = render(&line)?;
        let body = body.trim_end_matches(['\n', '\r']);
        if offset == line_start && context != 0 {
            first_chunk = body.chars().take(4096).collect();
            for hit in hits.iter_mut().rev().take(context) {
                if line_no <= hit["line_number"].as_u64().unwrap() + context as u64
                    && budget >= first_chunk.len()
                {
                    budget -= first_chunk.len();
                    hit["after"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(first_chunk));
                }
            }
        }
        if !matched_line {
            if let Some(found) = query.find(body) {
                total += 1;
                matched_line = true;
                let start = body.floor_char_boundary(found.start().saturating_sub(1024));
                let shown = body[start..].chars().take(4096).collect::<String>();
                let cost = shown.len() + before.iter().map(String::len).sum::<usize>();
                if hits.len() < limit && budget >= cost {
                    budget -= cost;
                    hits.push(json!({"line_number":line_no,"byte_offset":line_start,"text":shown,"before":before,"after":[]}));
                }
            }
        }
        offset += n as u64;
        if line.last() == Some(&b'\n') {
            if context > 0 {
                if before.len() == context {
                    before.pop_front();
                }
                before.push_back(std::mem::take(&mut first_chunk));
            }
            line_no += 1;
            line_start = offset;
            matched_line = false;
            line.clear();
        } else {
            line.drain(..line.len().saturating_sub(4096));
        }
    }
    result["total_matches"] = json!(total);
    result["truncated"] = json!(total > hits.len() as u64);
    result["matches"] = json!(hits);
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mixed_case_capture_folder_and_lru() {
        let tmp = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        fs::create_dir_all(tmp.path().join("com3/Captures")).unwrap();
        let dir = safe_dir(tmp.path(), "COM3", "captures", true).unwrap();
        let old = dir.join("old.log");
        fs::write(&old, b"old").unwrap();
        let create = || {
            let mut f = NamedTempFile::new_in(&dir).unwrap();
            f.write_all(b"new").unwrap();
            f
        };
        assert!(publish(create(), 2, 6, true).is_err());
        assert_eq!(
            publish(create(), 3, 5, false).unwrap_err().code,
            CaptureQuotaExceeded
        );
        assert_eq!(fs::read(&old).unwrap(), b"old");
        let (id, removed) = publish(create(), 3, 5, true).unwrap();
        assert_eq!(removed, ["old"]);
        assert_eq!(fs::read(dir.join(format!("{id}.log"))).unwrap(), b"new");
        assert!(safe_dir(tmp.path(), "../COM3", "captures", true).is_err());
        let f = NamedTempFile::new_in(&dir).unwrap();
        f.as_file().set_len(FILE_LIMIT + 1).unwrap();
        assert_eq!(
            publish(f, FILE_LIMIT + 1, 512 << 20, true)
                .unwrap_err()
                .code,
            CaptureQuotaExceeded
        );
    }
    #[test]
    fn search_keeps_context_and_matches_across_pages() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = safe_dir(tmp.path(), "COM3", "captures", true).unwrap();
        let id = "20261217-100000-0123456789abcdef0123456789abcdef";
        fs::write(
            dir.join(format!("{id}.log")),
            format!(
                "before\n{}跨页标记{}\nafter",
                "x".repeat(PAGE - 2),
                "q".repeat(PAGE)
            ),
        )
        .unwrap();
        let args = json!({"port":"COM3","capture_id":id,"keyword":"跨页标记","context_lines":1});
        let req = super::super::Request {
            owner: "cli:test".into(),
            id: 1,
            cancel: Default::default(),
            received: Default::default(),
        };
        let out = call(tmp.path(), "search_capture", &args, &req).unwrap();
        assert_eq!(out["total_matches"], 1);
        let hit = &out["matches"][0];
        assert!(hit["text"].as_str().unwrap().contains("跨页标记"));
        assert_eq!(hit["line_number"], 2);
        assert_eq!(hit["byte_offset"], 7);
        assert_eq!(hit["before"], json!(["before"]));
        assert_eq!(hit["after"], json!(["after"]));
    }

    #[test]
    fn default_quota_evicts_only_oldest() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for i in 0..4 {
            let f = fs::File::create(dir.join(format!("cap{i}.log"))).unwrap();
            f.set_len(FILE_LIMIT).unwrap();
            f.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(100 + i))
                .unwrap();
        }
        let mut f = NamedTempFile::new_in(dir).unwrap();
        f.write_all(b"new").unwrap();
        assert_eq!(publish(f, 3, 512 << 20, true).unwrap().1, ["cap0"]);
        assert_eq!(entries(dir).unwrap().len(), 4);
    }
}
