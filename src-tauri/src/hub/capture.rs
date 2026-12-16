use super::{decode, port::PAGE, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Local;
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::Path,
    sync::Mutex,
};
use tempfile::NamedTempFile;
use uuid::Uuid;

const PREVIEW: usize = 1024;
const FILE_LIMIT: u64 = 128 << 20;
const PORT_LIMIT: u64 = 512 << 20;

#[derive(Default)]
pub(super) struct Output<'a> {
    port_dir: Option<&'a Path>,
    received: u64,
    gaps: u64,
    overlap: usize,
    tail: Vec<u8>,
    head: Vec<u8>,
    file: Option<NamedTempFile>,
    error: Option<String>,
}

impl<'a> Output<'a> {
    pub fn new(port_dir: Option<&'a Path>) -> Self {
        Self {
            port_dir,
            ..Self::default()
        }
    }

    pub fn push(&mut self, bytes: &[u8], lost: u64, needle: &[u8]) -> bool {
        self.received += bytes.len() as u64;
        self.gaps += lost;
        if lost > 0 {
            self.overlap = 0;
        }
        let from = self.tail.len() - self.overlap;
        self.tail.extend_from_slice(bytes);
        let matched = self.tail[from..].windows(needle.len()).any(|w| w == needle);
        self.overlap = (self.overlap + bytes.len()).min(needle.len() - 1);

        let mut keep = PAGE;
        if let Some(dir) = self.port_dir.filter(|_| self.received > PAGE as u64) {
            if self.error.is_none() {
                if let Err(e) = self.append(dir, bytes) {
                    self.error = Some(e.to_string());
                    self.file = None;
                }
            }
            keep = PREVIEW.max(self.overlap);
        }
        self.tail.drain(..self.tail.len().saturating_sub(keep));
        matched
    }

    fn append(&mut self, dir: &Path, bytes: &[u8]) -> io::Result<()> {
        if self.received > FILE_LIMIT {
            return Err(io::Error::other("Capture exceeds 128 MiB"));
        }
        if let Some(file) = &mut self.file {
            return file.write_all(bytes);
        }
        // 首次超限时，tail 仍包含发送后读到的全部前缀和当前块。
        self.head.extend_from_slice(&self.tail[..PREVIEW]);
        let root = dir.parent().unwrap().canonicalize()?;
        let dir = root.join(dir.file_name().unwrap());
        if dir.canonicalize()? != dir {
            return Err(io::Error::other("Invalid port log directory"));
        }
        let folder = dir.join("captures");
        fs::create_dir_all(&folder)?;
        if folder.canonicalize()? != folder {
            return Err(io::Error::other("Invalid capture directory"));
        }
        let mut file = NamedTempFile::new_in(folder)?;
        file.write_all(&self.tail)?;
        self.file = Some(file);
        Ok(())
    }

    pub fn finish(mut self, encoding: &str, out: &mut Value) -> Result<()> {
        if self.port_dir.is_none() || self.received <= PAGE as u64 {
            out["text"] = json!(decode(&self.tail, encoding)?);
            out["base64"] = json!(STANDARD.encode(&self.tail));
        }
        let Some(dir) = self.port_dir else {
            out["bytes_lost"] = json!(self.gaps + self.received - self.tail.len() as u64);
            return Ok(());
        };
        let mut path = None;
        if let Some(file) = self.file {
            match publish(file, self.received, PORT_LIMIT) {
                Ok(name) => {
                    path = Some(format!(
                        "{}/captures/{name}",
                        dir.file_name().unwrap().to_string_lossy()
                    ))
                }
                Err(e) => self.error = Some(e.to_string()),
            }
        }
        let mut omitted = 0;
        if self.received > PAGE as u64 {
            let tail = &self.tail[self.tail.len() - PREVIEW..];
            out["preview"] =
                json!({"head":decode(&self.head, encoding)?, "tail":decode(tail, encoding)?});
            omitted = self.received - (2 * PREVIEW) as u64;
        }
        out["received_bytes"] = json!(self.received);
        out["rx_gap_bytes"] = json!(self.gaps);
        out["preview_omitted_bytes"] = json!(omitted);
        out["saved_bytes"] = json!(if path.is_some() { self.received } else { 0 });
        out["capture_path"] = json!(path);
        out["capture_error"] = json!(self.error);
        out["capture_complete"] = json!(self.gaps == 0 && self.error.is_none());
        Ok(())
    }
}

fn publish(file: NamedTempFile, received: u64, limit: u64) -> io::Result<String> {
    file.as_file().sync_all()?;
    if file.as_file().metadata()?.len() != received {
        return Err(io::Error::other("Capture length mismatch"));
    }
    // 串行核算和发布，避免并发命令同时用掉同一份剩余容量。
    static PUBLISH: Mutex<()> = Mutex::new(());
    let _guard = PUBLISH.lock().unwrap();
    let dir = file.path().parent().unwrap();
    let mut total = received;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.path().extension().is_some_and(|e| e == "log") {
            total = total.saturating_add(entry.metadata()?.len());
            if total > limit {
                return Err(io::Error::other(
                    "Capture quota exceeded. Move or remove old .log files.",
                ));
            }
        }
    }
    let name = format!(
        "{}-{}.log",
        Local::now().format("%Y%m%d-%H%M%S"),
        Uuid::new_v4().simple()
    );
    let dest = dir.join(&name);
    file.persist_noclobber(dest).map_err(|e| e.error)?;
    Ok(name)
}

#[test]
fn expect_cannot_span_a_gap() {
    let mut output = Output::new(None);
    assert!(!output.push(b"ab", 0, b"abcd"));
    assert!(!output.push(b"c", 1, b"abcd"));
    assert!(!output.push(b"d", 0, b"abcd"));
    assert!(output.push(b"abcd", 0, b"abcd"));
}

#[test]
fn failed_publication_preserves_existing_files_and_discards_temp() {
    let dir = tempfile::tempdir().unwrap();
    let old = dir.path().join("old.log");
    fs::write(&old, b"keep").unwrap();
    for received in [2, 3] {
        let mut file = NamedTempFile::new_in(dir.path()).unwrap();
        file.write_all(b"new").unwrap();
        assert!(publish(file, received, 6).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert_eq!(fs::read(&old).unwrap(), b"keep");
    }
}
