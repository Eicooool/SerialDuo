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
pub(super) fn reparse(meta: &fs::Metadata) -> bool {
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
