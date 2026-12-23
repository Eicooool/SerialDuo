mod activity;
mod config_bundle;
mod devices;
mod sequence;
mod v23;

use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::LazyLock;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::thread;
static RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| crate::runtime().unwrap());
fn request(owner: &str) -> Request {
    Request {
        owner: owner.into(),
        id: 1,
        cancel: CancellationToken::new(),
        received: Default::default(),
    }
}
fn connect(hub: &Hub, id: &str) {
    hub.connect(id, json!({"id":id,"name":id,"role":"mcp"}));
}
fn open(hub: &Hub, device: Arc<Memory>, args: Value) -> Result<Value> {
    RUNTIME.block_on(hub.open(NAME, &args, &request("gui"), move |_, _| Ok(device)))
}

use std::time::{Duration, Instant};

const NAME: &str = "COM65535";

struct Memory {
    rx: Mutex<mpsc::Receiver<io::Result<Vec<u8>>>>,
    writes: Mutex<Vec<Vec<u8>>>,
    blocked: AtomicBool,
    partial: AtomicBool,
}

impl Device for Memory {
    fn read(&self, data: &mut [u8]) -> io::Result<usize> {
        match self.rx.lock().recv_timeout(Duration::from_millis(10)) {
            Ok(message) => {
                let bytes = message?;
                data[..bytes.len()].copy_from_slice(&bytes);
                Ok(bytes.len())
            }
            Err(_) => Ok(0),
        }
    }

    fn write(&self, data: &[u8], _: Duration, _: &CancellationToken) -> io::Result<usize> {
        wait(|| !self.blocked.load(Ordering::SeqCst));
        self.writes.lock().push(data.to_vec());
        Ok(data.len() - usize::from(self.partial.load(Ordering::SeqCst)))
    }
}

fn wait(mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(
            start.elapsed() < Duration::from_secs(4),
            "test operation timed out"
        );
        thread::sleep(Duration::from_millis(2));
    }
}

struct Rig {
    hub: Hub,
    device: Arc<Memory>,
    input: mpsc::Sender<io::Result<Vec<u8>>>,
    dir: tempfile::TempDir,
}

impl Rig {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let hub = Hub::new(dir.path().to_owned(), Shared::default());
        let (input, rx) = mpsc::channel();
        let device = Arc::new(Memory {
            rx: Mutex::new(rx),
            writes: Mutex::default(),
            blocked: AtomicBool::new(false),
            partial: AtomicBool::new(false),
        });
        assert!(hub.idle());
        let opened = open(&hub, device.clone(), json!({})).unwrap();
        assert_eq!(opened["created"], true);
        assert_eq!(
            opened["log_path"],
            json!(dir.path().join("logs").join(NAME).join("segments"))
        );
        assert!(!hub.idle());
        Self {
            hub,
            device,
            input,
            dir,
        }
    }

    fn call(&self, owner: &str, op: &str, mut args: Value) -> Result<Value> {
        args["port"] = json!(NAME);
        if matches!(op, "read_output" | "execute") {
            args["include_base64"] = json!(true);
        }
        RUNTIME.block_on(self.hub.call(&request(owner), op, &args))
    }

    fn state(&self) -> Value {
        self.call("gui", "port_status", json!({})).unwrap()
    }

    fn feed(&self, data: &[u8]) {
        for bytes in data.chunks(4096) {
            self.input.send(Ok(bytes.to_vec())).unwrap();
        }
    }

    fn execute_buffered(&self, data: &[u8], mut args: Value) -> Value {
        args["text"] = json!("dmesg");
        args["timeout"] = json!(3);
        // 先记录写入游标，再让 RX 到齐，保证读块边界和缓冲覆盖量可复现。
        self.device.blocked.store(true, Ordering::SeqCst);
        thread::scope(|scope| {
            let pending = scope.spawn(|| self.call("mcp:a", "execute", args).unwrap());
            wait(|| self.state()["write_in_progress"] == true);
            self.feed(data);
            let suffix = format!(":{}", data.len());
            wait(|| {
                self.state()["cursor_end"]
                    .as_str()
                    .unwrap()
                    .ends_with(&suffix)
            });
            self.device.blocked.store(false, Ordering::SeqCst);
            let result = pending.join().unwrap();
            assert_eq!(result["cursor"], self.state()["cursor_end"]);
            assert_eq!(self.device.writes.lock().concat(), b"dmesg\r");
            result
        })
    }

    fn check_file(&self, result: &Value, data: &[u8]) {
        let path = result["capture_path"].as_str().unwrap();
        assert!(path.starts_with("COM65535/captures/") && path.ends_with(".log"));
        assert_eq!(result["saved_bytes"], data.len());
        assert!(std::fs::read(self.dir.path().join("logs").join(path)).unwrap() == data);
        assert!(result.get("text").is_none() && result.get("base64").is_none());
    }

    fn client(&self) -> TcpStream {
        let mut stream = TcpStream::connect(self.state()["telnet"].as_str().unwrap()).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        stream.read_exact(&mut [0; 15]).unwrap();
        stream
    }
}

fn receive_until(stream: &mut TcpStream, needle: &[u8]) {
    let mut bytes = Vec::new();
    let mut b = [0; 1];
    while !bytes.ends_with(needle) {
        stream.read_exact(&mut b).unwrap();
        bytes.push(b[0]);
        assert!(bytes.len() < 8192);
    }
}

#[test]
fn live_profile_edits_rebind_the_same_open_device_until_explicitly_disabled() {
    let rig = Rig::new();
    config::migrate(&rig.dir.path().join("app"), rig.dir.path(), false).unwrap();
    let before = rig.state();
    let profile = json!({"id":"board","alias":"Work bench","match":{"port_fallback":NAME},
        "serial":before["config"]});
    let save = |value: Value| {
        rig.call("gui", "save_profiles", json!({"profiles":value}))
            .unwrap()
    };
    save(json!([profile]));
    assert_eq!(rig.state()["profile_id"], "board");
    assert_eq!(rig.state()["epoch"], before["epoch"]);
    save(json!([]));
    assert!(rig.state()["profile_id"].is_null());
    rig.call("gui", "close_port", json!({})).unwrap();
    open(&rig.hub, rig.device.clone(), json!({"apply_profile":false})).unwrap();
    save(json!([profile]));
    assert!(rig.state()["profile_id"].is_null());
}

#[test]
fn configuration_and_reuse_are_strict() {
    for invalid in ["COM0", "COM65536", "COM01", "COM+9", "foo", "../COM10"] {
        assert!(name(invalid).is_err());
    }
    assert_eq!(name(" com123 ").unwrap(), "COM123");
    for bad in [
        json!({"baudrate":0}),
        json!({"parity":"F"}),
        json!({"bytesize":9}),
        json!({"stopbits":1.4}),
        json!({"flow_control":"bad"}),
        json!({"rts":1}),
        json!({"unknown":0}),
        json!([]),
    ] {
        assert!(Config::parse(&json!({"config":bad}), &json!(Config::default())).is_err());
    }
    let rig = Rig::new();
    assert_eq!(
        open(&rig.hub, rig.device.clone(), json!({})).unwrap()["created"],
        false
    );
    assert!(open(
        &rig.hub,
        rig.device.clone(),
        json!({"config":{"baudrate":9600}})
    )
    .is_err());
    assert!(open(&rig.hub, rig.device.clone(), json!({"hwid":""})).is_err());
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn independent_cursors_overflow_encoding_and_stale_operations() {
    let rig = Rig::new();
    let old = rig.state()["cursor_start"].clone();
    let epoch = old.as_str().unwrap().split(':').next().unwrap();
    rig.feed(b"abc");
    let read = || {
        rig.call(
            "gui",
            "read_output",
            json!({"cursor":old,"wait_seconds":1,"max_bytes":2}),
        )
        .unwrap()
    };
    let a = read();
    assert_eq!(a, read());
    assert_eq!(a["text"], "ab");
    assert_eq!(a["has_more"], true);
    rig.feed(&vec![0x80; 1 << 20]);
    wait(|| rig.state()["cursor_start"] == format!("{epoch}:3"));
    let overflow = rig
        .call(
            "gui",
            "read_output",
            json!({"cursor":old,"max_bytes":1,"encoding":"latin-1"}),
        )
        .unwrap();
    assert_eq!(overflow["bytes_lost"], 3);
    assert_eq!(overflow["text"], "\u{80}");
    assert_eq!(overflow["base64"], "gA==");
    for bad in [
        json!({"cursor":format!("{epoch}:9999999")}),
        json!({"max_bytes":65537}),
        json!({"wait_seconds":31}),
        json!({"encoding":"invalid"}),
    ] {
        assert!(rig.call("gui", "read_output", bad).is_err());
    }
    rig.call("gui", "close_port", json!({"expected_epoch":epoch}))
        .unwrap();
    assert!(rig.hub.idle());
    open(&rig.hub, rig.device.clone(), json!({})).unwrap();
    assert!(rig
        .call("gui", "read_output", json!({"cursor":old}))
        .is_err());
    for op in ["send", "lock_port", "unlock_port", "close_port"] {
        assert!(rig
            .call("gui", op, json!({"expected_epoch":epoch,"text":"stale"}))
            .is_err());
    }
    assert!(rig.device.writes.lock().is_empty());
    let text = "中文";
    assert_eq!(
        decode(&port::encode(text, "gb18030").unwrap(), "gb18030").unwrap(),
        text
    );
    assert!(port::encode(text, "latin-1").is_err());
}

#[test]
fn closing_the_port_flushes_raw_rx_and_tx_with_the_correct_source() {
    let rig = Rig::new();
    rig.feed(b"\xff\0");
    let data = rig
        .call("gui", "read_output", json!({"wait_seconds":1}))
        .unwrap();
    assert_eq!(data["base64"], "/wA=");
    connect(&rig.hub, "mcp:one");
    rig.call("mcp:one", "send", json!({"base64":"AP8="}))
        .unwrap();
    rig.call("gui", "close_port", json!({})).unwrap();
    let log = std::fs::read_to_string(
        rig.dir
            .path()
            .join("logs")
            .join(NAME)
            .join("segments/seg-0000000001.jsonl"),
    )
    .unwrap();
    let rows: Vec<Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(rows
        .iter()
        .any(|row| row["kind"] == "rx" && row["base64"] == "/wA="));
    assert!(rows
        .iter()
        .any(|row| row["kind"] == "tx" && row["base64"] == "AP8=" && row["source"] == "mcp:one"));
    assert_eq!(rows.last().unwrap()["kind"], "close");
}

#[test]
fn shutdown_disconnects_telnet_and_interrupts_an_exclusive_execute() {
    let rig = Rig::new();
    let mut telnet = rig.client();
    connect(&rig.hub, "mcp:a");
    rig.call("mcp:a", "lock_port", json!({})).unwrap();
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            rig.call(
                "mcp:a",
                "execute",
                json!({"text":"cmd","expect":"ready","timeout":3}),
            )
            .unwrap()
        });
        wait(|| rig.state()["write_sequence"] == 1);
        assert!(rig.call("gui", "close_port", json!({})).is_err());
        rig.hub.shutdown();
        assert_eq!(pending.join().unwrap()["outcome"], "disconnected");
    });
    assert!(rig.hub.idle());
    assert_eq!(Arc::strong_count(&rig.device), 1);
    assert_eq!(telnet.read(&mut [0]).unwrap(), 0);
    let log = std::fs::read_to_string(
        rig.dir
            .path()
            .join("logs")
            .join(NAME)
            .join("segments/seg-0000000001.jsonl"),
    )
    .unwrap();
    let last: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(last["kind"], "close");
}

#[test]
fn mcp_exclusivity_does_not_block_readers_or_buffer_denied_writes() {
    let rig = Rig::new();
    connect(&rig.hub, "mcp:a");
    connect(&rig.hub, "mcp:b");
    assert!(rig
        .call("mcp:b", "lock_port", json!({"target":"mcp:a"}))
        .is_err());
    assert!(rig
        .call("gui", "lock_port", json!({"target":"mcp:absent"}))
        .is_err());
    rig.call("gui", "lock_port", json!({"target":"mcp:a"}))
        .unwrap();
    assert_eq!(rig.state()["write_lock"], "mcp:a");
    assert!(rig.call("mcp:b", "unlock_port", json!({})).is_err());
    assert!(rig.call("gui", "send", json!({"text":"held"})).is_err());
    assert!(rig
        .call("mcp:b", "execute", json!({"text":"held","expect":"prompt"}))
        .is_err());
    rig.feed(b"live");
    assert_eq!(
        rig.call("mcp:b", "read_output", json!({"wait_seconds":1}))
            .unwrap()["text"],
        "live"
    );
    rig.call("mcp:a", "send", json!({"base64":"AP8="})).unwrap();
    rig.call("gui", "unlock_port", json!({})).unwrap();
    rig.call("mcp:b", "lock_port", json!({})).unwrap();
    rig.hub.disconnect("mcp:b");
    assert!(rig.state()["write_lock"].is_null());
    rig.call("gui", "send", json!({"text":"open"})).unwrap();
    assert_eq!(
        *rig.device.writes.lock(),
        vec![vec![0, 255], b"open".to_vec()]
    );
}

#[test]
fn concurrent_execution_matches_shared_response_and_reports_other_writes() {
    let rig = Rig::new();
    let run = || {
        rig.call(
            "gui",
            "execute",
            json!({"text":"cmd","expect":"ready","timeout":3}),
        )
        .unwrap()
    };
    thread::scope(|scope| {
        let first = scope.spawn(run);
        wait(|| rig.state()["write_sequence"] == 1);
        let second = scope.spawn(run);
        wait(|| rig.state()["write_sequence"] == 2);
        assert_eq!(
            rig.state()["active_executions"].as_array().unwrap().len(),
            2
        );
        assert!(rig.call("gui", "close_port", json!({})).is_err());
        rig.feed(b"rea");
        rig.feed(b"dy");
        let a = first.join().unwrap();
        let b = second.join().unwrap();
        assert_eq!(a["outcome"], "matched");
        assert_eq!(a["additional_writes_observed"], 1);
        assert_eq!(b["text"], "ready");
        assert_eq!(b["additional_writes_observed"], 0);
    });
    rig.device.partial.store(true, Ordering::SeqCst);
    assert!(rig
        .call("gui", "execute", json!({"text":"test","expect":"ready"}))
        .unwrap_err()
        .message
        .contains("Partial"));
    assert_eq!(
        rig.state()["active_executions"].as_array().unwrap().len(),
        0
    );
    rig.device.partial.store(false, Ordering::SeqCst);
    let result = rig
        .call(
            "gui",
            "execute",
            json!({"text":"last","expect":"miss","timeout":0.1}),
        )
        .unwrap();
    assert_eq!(result["outcome"], "timeout");
    assert_eq!(
        rig.device.writes.lock().concat(),
        b"cmd\rcmd\rtest\r\rlast\r"
    );
}

#[test]
fn execute_keeps_the_legacy_tail_unless_capture_is_requested() {
    let rig = Rig::new();
    assert!(rig
        .call(
            "mcp:a",
            "execute",
            json!({"text":"cmd","expect":">","timeout":0.1,"capture":"true"})
        )
        .is_err());
    assert!(rig.device.writes.lock().is_empty());

    let mut data = vec![b'x'; 70_462 - 6];
    data.extend_from_slice(b"msh />");
    for args in [
        json!({"expect":"msh />"}),
        json!({"expect":"msh />","capture":false}),
    ] {
        let rig = Rig::new();
        let result = rig.execute_buffered(&data, args);
        assert_eq!(result["outcome"], "matched");
        assert_eq!(result["bytes_lost"], 4_926);
        assert!(result.get("capture_path").is_none());
        assert!(STANDARD.decode(result["base64"].as_str().unwrap()).unwrap() == data[4_926..]);
        assert!(!rig
            .dir
            .path()
            .join("logs")
            .join(NAME)
            .join("captures")
            .exists());
    }
}

#[test]
fn capture_spills_only_above_64k_and_matches_across_byte_boundaries() {
    for len in [65_536, 65_537, 70_462] {
        let rig = Rig::new();
        let prompt = "中文msh />";
        let mut data = vec![b'A'; (len - prompt.len()).min(65_535)];
        data.extend_from_slice(prompt.as_bytes());
        data.resize(len, b'Z');
        let result = rig.execute_buffered(&data, json!({"expect":prompt,"capture":true}));
        assert_eq!(result["outcome"], "matched");
        assert_eq!(result["received_bytes"], len);
        assert_eq!(result["rx_gap_bytes"], 0);
        assert!(result.get("bytes_lost").is_none());
        assert_eq!(result["capture_complete"], true);
        assert_eq!(result.get("capture_error"), Some(&Value::Null));
        if len == 65_536 {
            assert!(!rig
                .dir
                .path()
                .join("logs")
                .join(NAME)
                .join("captures")
                .exists());
            assert_eq!(result["preview_omitted_bytes"], 0);
            assert_eq!(result["saved_bytes"], 0);
            assert_eq!(result.get("capture_path"), Some(&Value::Null));
            assert!(result["text"] == std::str::from_utf8(&data).unwrap());
            assert!(result["base64"] == STANDARD.encode(&data));
        } else {
            rig.check_file(&result, &data);
            assert_eq!(result["preview_omitted_bytes"], len - 2048);
            assert_eq!(result["preview"]["head"], "A".repeat(1024));
            assert_eq!(
                result["preview"]["tail"],
                std::str::from_utf8(&data[len - 1024..]).unwrap()
            );
        }
    }
}

#[test]
fn capture_reports_rx_overrun_and_storage_failure_separately() {
    let mut data = vec![0xff; (1 << 20) + 17];
    *data.last_mut().unwrap() = b'>';
    let args = json!({"expect":">","capture":true});
    let rig = Rig::new();
    let gap = rig.execute_buffered(&data, args.clone());
    assert_eq!(gap["rx_gap_bytes"], 17);
    assert_eq!(gap["received_bytes"], 1 << 20);
    assert_eq!(gap["capture_complete"], false);
    assert!(gap["capture_error"].is_null());
    rig.check_file(&gap, &data[17..]);

    let rig = Rig::new();
    let blocked = rig.dir.path().join("logs").join(NAME).join("captures");
    std::fs::write(&blocked, b"occupied").unwrap();
    let failure = rig.execute_buffered(&data[data.len() - 70_001..], args);
    assert_eq!(failure["outcome"], "matched");
    assert_eq!(failure["rx_gap_bytes"], 0);
    assert_eq!(failure["capture_complete"], false);
    assert!(failure["capture_error"].is_object());
    assert!(failure["capture_path"].is_null());
    assert_eq!(failure["saved_bytes"], 0);
    assert_eq!(std::fs::read(blocked).unwrap(), b"occupied");
}

#[test]
fn capture_retains_bytes_when_execution_times_out_or_disconnects() {
    let data = vec![0x80; 65_537];
    for outcome in ["timeout", "disconnected"] {
        let rig = Rig::new();
        let result = thread::scope(|scope| {
            let pending = scope.spawn(|| {
                rig.call(
                    "mcp:a",
                    "execute",
                    json!({"text":"cmd","expect":"ready","timeout":0.5,"capture":true}),
                )
                .unwrap()
            });
            wait(|| rig.state()["write_sequence"] == 1);
            rig.call("gui", "send", json!({"text":"other"})).unwrap();
            rig.feed(&data);
            if outcome == "disconnected" {
                rig.input.send(Err(io::Error::other("unplugged"))).unwrap();
            }
            pending.join().unwrap()
        });
        assert_eq!(result["outcome"], outcome);
        assert_eq!(result["capture_complete"], true);
        assert_eq!(result["additional_writes_observed"], 1);
        assert_eq!(rig.device.writes.lock().concat(), b"cmd\rother");
        rig.check_file(&result, &data);
    }
}

#[test]
fn cancelled_waiter_is_not_written_and_serial_rx_remains_live() {
    let rig = Rig::new();
    rig.device.blocked.store(true, Ordering::SeqCst);
    connect(&rig.hub, "mcp:a");
    thread::scope(|scope| {
        let first = scope.spawn(|| rig.call("gui", "send", json!({"text":"first"})));
        wait(|| rig.state()["write_in_progress"] == true);
        let second = scope.spawn(|| rig.call("mcp:a", "send", json!({"text":"cancel"})));
        wait(|| rig.state()["pending_writes"] == 1);
        assert!(rig.call("gui", "close_port", json!({})).is_err());
        assert!(rig.call("gui", "lock_port", json!({})).is_err());
        rig.feed(b"live");
        assert_eq!(
            rig.call("gui", "read_output", json!({"wait_seconds":1}))
                .unwrap()["text"],
            "live"
        );
        rig.hub.disconnect("mcp:a");
        assert!(second.join().unwrap().is_err());
        rig.device.blocked.store(false, Ordering::SeqCst);
        assert!(first.join().unwrap().is_ok());
    });
    assert_eq!(rig.device.writes.lock().concat(), b"first");
}

#[test]
fn telnet_clients_observe_exclusive_writes_and_release_on_disconnect() {
    let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let number = occupied.local_addr().unwrap().port();
    {
        let _rt = RUNTIME.enter();
        let fallback = telnet::bind(number).unwrap();
        assert_ne!(number, fallback.local_addr().unwrap().port());
    }
    let rig = Rig::new();
    let mut first = rig.client();
    let mut second = rig.client();
    let state = rig.state();
    assert_eq!(state["terminal_clients"], 2);
    let epoch = state["cursor_end"]
        .as_str()
        .unwrap()
        .split(':')
        .next()
        .unwrap();
    let addr = first.local_addr().unwrap().to_string();
    let id = &state["clients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["address"] == addr)
        .unwrap()["id"];
    assert!(rig.call("gui", "close_port", json!({})).is_err());
    rig.call("gui", "lock_port", json!({"target":id})).unwrap();
    first.write_all(b"\nabc\r\n").unwrap();
    second.write_all(b"denied").unwrap();
    receive_until(&mut second, b"bytes were not sent");
    rig.feed(&[0xff, b'o', b'k']);
    receive_until(&mut second, b"\xff\xffok");
    receive_until(&mut first, b"\xff\xffok");
    wait(|| rig.device.writes.lock().concat() == b"\nabc\r");
    assert!(rig
        .call("gui", "disconnect_client", json!({"client_id":id}))
        .is_err());
    rig.call(
        "gui",
        "disconnect_client",
        json!({"client_id":id,"expected_epoch":epoch}),
    )
    .unwrap();
    assert!(rig.state()["write_lock"].is_null());
    second.write_all(b"b\r\0").unwrap();
    wait(|| rig.device.writes.lock().concat() == b"\nabc\rb\r");
    let other = rig.state()["clients"][0]["id"].clone();
    rig.call("gui", "lock_port", json!({"target":other}))
        .unwrap();
    drop(second);
    wait(|| rig.state()["write_lock"].is_null());
    assert_eq!(rig.state()["terminal_clients"], 0);
    let _last = rig.client();
    rig.call("gui", "lock_port", json!({})).unwrap();
    rig.input.send(Err(io::Error::other("unplugged"))).unwrap();
    wait(|| rig.state()["connected"] == false);
    assert_eq!(rig.state()["terminal_clients"], 0);
    assert!(rig.state()["write_lock"].is_null());
    assert_eq!(rig.state()["error"]["details"]["os_error"], "unplugged");
    rig.call("gui", "close_port", json!({})).unwrap();
}

#[test]
fn slow_open_does_not_block_another_port_and_limits_are_enforced() {
    let rig = Rig::new();
    let (start, entered) = mpsc::channel();
    let (release, wait) = mpsc::channel();
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            RUNTIME.block_on(
                rig.hub
                    .open("COM2", &json!({}), &request("gui"), move |_, _| {
                        start.send(()).unwrap();
                        wait.recv_timeout(Duration::from_secs(4)).unwrap();
                        Ok(Arc::new(device::Loopback::default()))
                    }),
            )
        });
        entered.recv().unwrap();
        assert_eq!(rig.state()["connected"], true);
        release.send(()).unwrap();
        pending.join().unwrap().unwrap();
    });
    for i in 3..=33 {
        let result = RUNTIME.block_on(rig.hub.open(
            &format!("COM{i}"),
            &json!({"telnet_mode":"disabled"}),
            &request("gui"),
            |_, _| Ok(Arc::new(device::Loopback::default())),
        ));
        if i == 33 {
            assert_eq!(result.unwrap_err().details["limit"], 32);
        } else {
            result.unwrap();
        }
    }
    let peers = (0..16).map(|_| rig.client()).collect::<Vec<_>>();
    let port = rig.hub.get(NAME).unwrap();
    assert_eq!(
        port.add_client("excess", json!({}), CancellationToken::new(), false)
            .unwrap_err()
            .code,
        ErrorCode::TooManyClients
    );
    assert_eq!(rig.hub.sessions.terminals.available_permits(), 112);
    let _rest = rig
        .hub
        .sessions
        .terminals
        .clone()
        .try_acquire_many_owned(112)
        .unwrap();
    assert!(rig.hub.sessions.terminals.try_acquire().is_err());
    drop(peers);
}

#[test]
fn telnet_and_raw_http_are_rejected_before_writing_and_logged() {
    let rig = Rig::new();
    rig.call("gui", "close_port", json!({})).unwrap();
    let state = open(&rig.hub, rig.device.clone(), json!({"raw_tcp":true})).unwrap();
    for endpoint in ["telnet", "raw_tcp"] {
        for prefix in [
            "GET ",
            "POST ",
            "PATCH ",
            "PUT ",
            "DELETE ",
            "HEAD ",
            "OPTIONS ",
            "TRACE ",
            "CONNECT ",
            "PRI * HTTP/",
        ] {
            let mut peer = TcpStream::connect(state[endpoint].as_str().unwrap()).unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            if endpoint == "telnet" {
                peer.read_exact(&mut [0; 15]).unwrap();
                peer.write_all(&[255, 251, 0]).unwrap();
            }
            peer.write_all(&prefix.as_bytes()[..1]).unwrap();
            peer.write_all(format!("{} HTTP/1.1\r\n\r\nreboot\r\n", &prefix[1..]).as_bytes())
                .unwrap();
            let result = peer.read(&mut [0]);
            assert!(matches!(result, Ok(0)) || result.is_err());
        }
    }
    assert!(rig.device.writes.lock().is_empty());
    let log = rig
        .call(
            "gui",
            "search_history",
            json!({"kinds":["security_reject"]}),
        )
        .unwrap();
    assert_eq!(log["lines"].as_array().unwrap().len(), 20);
    rig.feed(b"past");
    wait(|| rig.state()["rx_bytes"] == 4);
    let mut peer = TcpStream::connect(state["raw_tcp"].as_str().unwrap()).unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    peer.write_all(b"\xff\r\n\0").unwrap();
    wait(|| rig.device.writes.lock().concat() == b"\xff\r\n\0");
    rig.feed(b"\xff\xffAB");
    let mut bytes = [0; 4];
    peer.read_exact(&mut bytes).unwrap();
    assert_eq!(&bytes, b"\xff\xffAB");
    let mut cfg = Shared::default();
    cfg.settings["approve_hardware_controls"] = json!(false);
    rig.hub.get(NAME).unwrap().update_access(&cfg).unwrap();
    let mut telnet = rig.client();
    telnet
        .write_all(b"\xff\xfb\0\xff\xfd\0\r\n\r\0\xff\xff\xff\xf3")
        .unwrap();
    wait(|| rig.state()["boot_id"] == 3);
    assert_eq!(rig.device.writes.lock().concat(), b"\xff\r\n\0\r\n\r\0\xff");
}

#[test]
fn partial_write_is_audited_without_success_and_reports_precise_count() {
    let rig = Rig::new();
    rig.device.partial.store(true, Ordering::Release);
    let e = rig
        .call("gui", "send", json!({"text":"12345"}))
        .unwrap_err();
    assert_eq!(e.code, PartialWrite);
    assert_eq!(e.details["bytes_written"], 4);
    assert_eq!(e.details["total_bytes"], 5);
    let log = rig
        .call("gui", "search_history", json!({"kinds":["tx","tx_error"]}))
        .unwrap();
    assert_eq!(log["lines"].as_array().unwrap().len(), 1);
    assert_eq!(log["lines"][0]["text"], "1234");
    assert_eq!(log["lines"][0]["meta"]["code"], "PARTIAL_WRITE");
    for baud in [50, 9600, 115200, 1500000, 4000000] {
        for len in [1, 16384, 65536] {
            assert!(port::wire_time(len, baud).as_millis() >= 5000);
            assert!(
                port::wire_time(len, baud).as_millis() >= len as u128 * 15000 / baud as u128 + 3000
            );
        }
    }
}

#[test]
fn queue_is_bounded_and_cancelled_waiters_never_reach_the_driver() {
    let rig = Rig::new();
    rig.device.blocked.store(true, Ordering::Release);
    let port = rig.hub.get(NAME).unwrap();
    let write = |cancel: CancellationToken| {
        let p = port.clone();
        RUNTIME.spawn(async move {
            let req = Request {
                owner: "gui".into(),
                id: 42,
                cancel,
                received: Default::default(),
            };
            p.write(&req, "send", vec![1], None).await
        })
    };
    let first = write(CancellationToken::new());
    wait(|| rig.state()["write_in_progress"] == true);
    let cancel = CancellationToken::new();
    let queue = (0..64).map(|_| write(cancel.clone())).collect::<Vec<_>>();
    wait(|| rig.state()["pending_writes"] == 64);
    let err = rig
        .call("gui", "send", json!({"text":"blocked"}))
        .unwrap_err();
    assert_eq!(err.code, WriteQueueFull);
    cancel.cancel();
    for task in queue {
        assert_eq!(
            RUNTIME.block_on(task).unwrap().unwrap_err().code,
            OperationCancelled
        );
    }
    rig.device.blocked.store(false, Ordering::Release);
    RUNTIME.block_on(first).unwrap().unwrap();
    assert_eq!(rig.device.writes.lock().len(), 1);
}

#[test]
fn short_writes_continue_until_all_bytes_are_accepted() {
    struct Fragments(Mutex<Vec<u8>>);
    impl Device for Fragments {
        fn read(&self, _: &mut [u8]) -> io::Result<usize> {
            thread::sleep(Duration::from_millis(1));
            Ok(0)
        }
        fn write(&self, data: &[u8], _: Duration, _: &CancellationToken) -> io::Result<usize> {
            let count = data.len().min(31);
            self.0.lock().extend_from_slice(&data[..count]);
            Ok(count)
        }
    }
    let tmp = tempfile::tempdir().unwrap();
    let hub = Hub::new(tmp.path().into(), Shared::default());
    let device = Arc::new(Fragments(Mutex::default()));
    let copy = device.clone();
    RUNTIME
        .block_on(hub.open(
            NAME,
            &json!({"baudrate":50}),
            &request("gui"),
            move |_, _| Ok(copy),
        ))
        .unwrap();
    let data = (0..=255).cycle().take(65536).collect::<Vec<u8>>();
    let out = RUNTIME
        .block_on(hub.call(
            &request("gui"),
            "send_bytes",
            &json!({"port":NAME,"base64_data":STANDARD.encode(&data)}),
        ))
        .unwrap();
    assert_eq!(out["written"], 65536);
    assert_eq!(*device.0.lock(), data);
}

#[test]
fn external_writes_fail_closed_and_session_grants_never_bypass_danger_rules() {
    let rig = Rig::new();
    let policy = |label: &str| {
        rig.call("gui", "set_permission_policy", json!({"policy":label}))
            .unwrap();
    };
    let send = |text: &str| rig.call("mcp:test", "send", json!({"text":text}));
    policy("read_only");
    assert_eq!(send("noop").unwrap_err().code, PermissionDenied);
    assert_eq!(
        rig.call("cli:a", "send_break", json!({})).unwrap_err().code,
        PermissionDenied
    );
    assert_eq!(
        rig.call(
            "mcp:test",
            "set_permission_policy",
            json!({"policy":"shared"})
        )
        .unwrap_err()
        .code,
        PermissionDenied
    );
    policy("approve_write");
    assert_eq!(send("echo 1").unwrap_err().details["reason"], "no_gui");
    policy("shared");
    for text in [
        "mkfs.ext4",
        "flash_erase",
        "rm -rf /",
        "dd if=/dev/zero",
        "FORMAT",
        "erase_all",
    ] {
        assert_eq!(send(text).unwrap_err().code, ApprovalDenied);
    }
    assert!(rig.device.writes.lock().is_empty());
    send("flash_").unwrap();
    assert_eq!(send("erase\r").unwrap_err().code, ApprovalDenied);
    rig.call("gui", "send", json!({"text":"\r"})).unwrap();
    policy("approve_write");
    let mut stream = rig
        .hub
        .sessions
        .events
        .subscribe(
            "gui",
            json!({"events":["approval_request","approval_resolved"]}),
            CancellationToken::new(),
        )
        .unwrap();
    let mut decide = |text: &str, decision: &str, danger: bool| {
        thread::scope(|scope| {
            let pending = scope.spawn(|| send(text));
            let event = stream.blocking_recv().unwrap();
            assert_eq!(event.event, "approval_request");
            assert_eq!(event.data["matched_danger_rule"].is_string(), danger);
            let decision = json!({"approval_id":event.data["approval_id"],"decision":decision});
            assert_eq!(
                rig.call("cli:other", "resolve_approval", decision.clone())
                    .unwrap_err()
                    .code,
                PermissionDenied
            );
            rig.call("gui", "resolve_approval", decision).unwrap();
            assert_eq!(stream.blocking_recv().unwrap().event, "approval_resolved");
            pending.join().unwrap()
        })
    };
    assert_eq!(
        decide("noop", "deny", false).unwrap_err().details["reason"],
        "user_rejected"
    );
    decide("once\r", "allow_once", false).unwrap();
    decide("start\r", "allow_session", false).unwrap();
    send("ok\r").unwrap();
    assert_eq!(
        decide("mkfs\r", "deny", true).unwrap_err().code,
        ApprovalDenied
    );
    rig.hub.disconnect("mcp:test");
    thread::scope(|scope| {
        let pending = scope.spawn(|| send("disconnected"));
        assert_eq!(stream.blocking_recv().unwrap().event, "approval_request");
        rig.hub.sessions.events.remove("gui");
        assert_eq!(
            pending.join().unwrap().unwrap_err().details["reason"],
            "no_gui"
        );
    });
    assert_eq!(
        rig.device.writes.lock().concat(),
        b"flash_\ronce\rstart\rok\r"
    );
    assert_eq!(rig.state()["pending_writes"], 0);
}

#[test]
fn exclusive_takeover_is_atomic_while_idle() {
    let rig = Rig::new();
    let lock = rig
        .call("mcp:a", "lock_port", json!({"ttl_seconds":10}))
        .unwrap();
    let before = lock["expires_at_ms"].as_i64().unwrap();
    assert!(before > now() + 8000);
    assert_eq!(
        rig.call("cli:b", "lock_port", json!({"force_takeover":true}))
            .unwrap_err()
            .code,
        PermissionDenied
    );
    thread::sleep(Duration::from_millis(12));
    rig.call("mcp:a", "send", json!({"text":"test"})).unwrap();
    assert!(rig.state()["write_lock_expires_at_ms"].as_i64().unwrap() > before);
    let mut rx = rig
        .hub
        .sessions
        .events
        .subscribe(
            "observer",
            json!({"events":["lock_revoked"]}),
            CancellationToken::new(),
        )
        .unwrap();
    let takeover = rig
        .call("gui", "lock_port", json!({"force_takeover":true}))
        .unwrap();
    assert!(takeover["expires_at_ms"].is_null());
    assert_eq!(rig.state()["permission_policy"], "exclusive");
    assert_eq!(
        rx.blocking_recv().unwrap().data,
        json!({"previous_holder":"mcp:a","new_holder":"gui"})
    );
    assert_eq!(
        rig.call("mcp:a", "send", json!({"text":"never"}))
            .unwrap_err()
            .code,
        WriteLocked
    );
    rig.call("gui", "send", json!({"text":"ok"})).unwrap();
}

#[test]
fn hardware_control_suspend_and_hwid_failure_preserve_the_session() {
    let rig = Rig::new();
    let start = rig.state();
    rig.feed(b"sample");
    wait(|| rig.state()["rx_bytes"] == 6);
    let reconfigured = rig
        .call(
            "gui",
            "reconfigure_port",
            json!({"baudrate":9600,"flow_control":"rtscts"}),
        )
        .unwrap();
    assert_eq!(reconfigured["config"]["baudrate"], 9600);
    assert_eq!(
        rig.call("gui", "control_lines", json!({"rts":true}))
            .unwrap_err()
            .code,
        InvalidParams
    );
    rig.call("gui", "reconfigure_port", json!({"flow_control":"none"}))
        .unwrap();
    let output = rig
        .call(
            "gui",
            "control_lines",
            json!({"steps":[{"dtr":true,"rts":false,"hold_ms":10}]}),
        )
        .unwrap();
    assert_eq!(output["dtr"], true);
    assert_eq!(output["boot_id"], 2);
    assert_eq!(
        rig.call("gui", "send_break", json!({"duration_ms":50}))
            .unwrap()["boot_id"],
        3
    );
    let mut telnet = rig.client();
    thread::scope(|scope| {
        let pending = scope.spawn(|| rig.call("mcp:b", "wait_for", json!({"expect":"never"})));
        wait(|| rig.state()["active_executions"].as_array().unwrap().len() == 1);
        assert_eq!(
            rig.call("cli:a", "suspend_port", json!({"reason":"test"}))
                .unwrap_err()
                .code,
            PortBusy
        );
        assert_eq!(
            rig.call(
                "mcp:a",
                "suspend_port",
                json!({"force":true,"reason":"test"})
            )
            .unwrap_err()
            .code,
            PermissionDenied
        );
        let response = rig
            .call("gui", "suspend_port", json!({"reason":"test","force":true}))
            .unwrap();
        assert_eq!(response["suspended"], true);
        assert_eq!(pending.join().unwrap().unwrap()["outcome"], "suspended");
    });
    telnet.write_all(b"no").unwrap();
    let output = rig.call("cli:reader", "read_output", json!({})).unwrap();
    assert_eq!(output["text"], "sample");
    assert_eq!(output["suspended"], true);
    assert_eq!(output["connected"], false);
    assert_eq!(
        rig.call("gui", "send", json!({"text":"x"}))
            .unwrap_err()
            .code,
        PortSuspended
    );
    assert_eq!(rig.state()["epoch"], start["epoch"]);
    assert_eq!(rig.state()["telnet"], start["telnet"]);
    assert_eq!(rig.state()["terminal_clients"], 1);
    #[cfg(not(feature = "test-loopback"))]
    {
        assert_eq!(
            rig.call("gui", "resume_port", json!({})).unwrap_err().code,
            HwidMismatch
        );
        assert_eq!(rig.state()["suspended"], true);
    }
}
#[test]
fn waits_are_read_only_echo_is_ignored_and_exclusive_is_scoped() {
    let rig = Rig::new();
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            rig.call(
                "mcp:a",
                "execute",
                json!({"text":"ready","expect_regex":"rea.dy|ready","exclusive":true}),
            )
        });
        wait(|| rig.state()["write_sequence"] == 1);
        assert_eq!(rig.state()["write_lock"], "mcp:a");
        rig.feed(b"ready\r\n");
        wait(|| rig.state()["rx_bytes"] == 7);
        assert!(!pending.is_finished());
        rig.feed(b"\x1b[33mready\x1b[0m");
        assert_eq!(pending.join().unwrap().unwrap()["outcome"], "matched");
    });
    assert!(rig.state()["write_lock"].is_null());
    let cursor = rig.state()["cursor_start"].clone();
    let out = rig
        .call(
            "mcp:a",
            "wait_for",
            json!({"expect_any":["missing","ready"],"cursor":cursor}),
        )
        .unwrap();
    assert_eq!(out["matched_pattern"], "ready");
    assert_eq!(out["writes_observed"], 0);
    let out = rig
        .call("mcp:a", "wait_for", json!({"idle_ms":50}))
        .unwrap();
    assert_eq!(out["outcome"], "idle");
    assert_eq!(rig.device.writes.lock().len(), 1);
}

#[test]
fn closing_one_blocked_driver_does_not_hold_other_ports() {
    struct SlowClose {
        entered: mpsc::Sender<()>,
        gate: Mutex<mpsc::Receiver<()>>,
    }
    impl Device for SlowClose {
        fn read(&self, _: &mut [u8]) -> io::Result<usize> {
            thread::sleep(Duration::from_millis(1));
            Ok(0)
        }
        fn write(&self, data: &[u8], _: Duration, _: &CancellationToken) -> io::Result<usize> {
            Ok(data.len())
        }
        fn cancel(&self) {
            self.entered.send(()).unwrap();
            self.gate
                .lock()
                .recv_timeout(Duration::from_secs(4))
                .unwrap();
        }
    }
    let rig = Rig::new();
    let (tx, rx) = mpsc::channel();
    let (unlock, gate) = mpsc::channel();
    RUNTIME
        .block_on(
            rig.hub
                .open("COM2", &json!({}), &request("gui"), move |_, _| {
                    Ok(Arc::new(SlowClose {
                        entered: tx,
                        gate: Mutex::new(gate),
                    }))
                }),
        )
        .unwrap();
    thread::scope(|scope| {
        let close = scope.spawn(|| {
            RUNTIME.block_on(
                rig.hub
                    .call(&request("gui"), "close_port", &json!({"port":"COM2"})),
            )
        });
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(
            rig.call("cli:other", "send", json!({"text":"ok"})).unwrap()["written"],
            2
        );
        assert_eq!(rig.state()["connected"], true);
        unlock.send(()).unwrap();
        assert_eq!(close.join().unwrap().unwrap()["closed"], "COM2");
    });
}

#[test]
fn write_deadline_is_bounded_at_all_supported_wire_rates() {
    for len in [1, 64, 16384, 65536] {
        for baud in [50, 9600, 115200, 1500000, 3000000, 4000000] {
            let expected = ((len as u64 * 15000).div_ceil(baud as u64) + 3000).max(5000);
            assert_eq!(port::wire_time(len, baud), Duration::from_millis(expected));
        }
    }
}

#[test]
fn old_cursors_keep_their_actual_rx_timestamps_and_boot_patterns_debounce() {
    let rig = Rig::new();
    rig.feed(b"U-Bo");
    wait(|| rig.state()["rx_bytes"] == 4);
    let first = rig.call("mcp:test", "read_output", json!({})).unwrap();
    thread::sleep(Duration::from_millis(20));
    rig.feed(b"ot 2025\r\nBooting Linux\r\n");
    wait(|| rig.state()["boot_id"] == 2);
    let all = rig
        .call("mcp:test", "read_output", json!({"include_spans":true}))
        .unwrap();
    assert_eq!(all["first_ts_ms"], first["first_ts_ms"]);
    assert!(all["last_ts_ms"].as_i64().unwrap() > all["first_ts_ms"].as_i64().unwrap());
    assert_eq!(all["spans"][0]["len"], 4);
    assert_eq!(all["spans"][1]["offset"], 4);
    let events = rig
        .call("cli:test", "search_history", json!({"kinds":["boot"]}))
        .unwrap();
    assert_eq!(events["lines"].as_array().unwrap().len(), 2);
    assert_eq!(events["lines"][1]["meta"]["reason"], "pattern_match");
}

#[test]
fn driver_break_is_always_cleared_on_cancel_and_control_rolls_back() {
    #[derive(Default)]
    struct Lines {
        state: Mutex<Vec<String>>,
    }
    impl Device for Lines {
        fn read(&self, _: &mut [u8]) -> io::Result<usize> {
            thread::sleep(Duration::from_millis(2));
            Ok(0)
        }
        fn write(&self, _: &[u8], _: Duration, _: &CancellationToken) -> io::Result<usize> {
            unreachable!()
        }
        fn set_break(&self, on: bool) -> io::Result<()> {
            self.state.lock().push(format!("break {on}"));
            Ok(())
        }
        fn control(&self, dtr: Option<bool>, rts: Option<bool>) -> io::Result<()> {
            self.state.lock().push(format!("lines {dtr:?} {rts:?}"));
            Ok(())
        }
    }
    let rig = Rig::new();
    let lines = Arc::new(Lines::default());
    let driver = lines.clone();
    RUNTIME
        .block_on(
            rig.hub
                .open("COM2", &json!({}), &request("gui"), move |_, _| Ok(driver)),
        )
        .unwrap();
    for (op, args, n) in [
        ("send_break", json!({"port":"COM2","duration_ms":2000}), 1),
        (
            "control_lines",
            json!({"port":"COM2","steps":[{"dtr":true,"hold_ms":2000}]}),
            3,
        ),
    ] {
        let req = request("gui");
        thread::scope(|scope| {
            let pending = scope.spawn(|| RUNTIME.block_on(rig.hub.call(&req, op, &args)));
            wait(|| lines.state.lock().len() == n);
            req.cancel.cancel();
            assert_eq!(
                pending.join().unwrap().unwrap_err().code,
                OperationCancelled
            );
        });
    }
    assert_eq!(
        *lines.state.lock(),
        [
            "break true",
            "break false",
            "lines Some(true) None",
            "lines Some(false) Some(false)"
        ]
    );
    assert_eq!(
        rig.hub.get("COM2").unwrap().snapshot()["write_in_progress"],
        false
    );
}

#[test]
fn delayed_waiter_drains_all_ready_pages_after_its_deadline() {
    use std::{
        future::Future,
        task::{Context, Waker},
    };
    let rig = Rig::new();
    let req = request("cli:deadline");
    let args = json!({"port":NAME,"expect":"ready","timeout":0.1});
    let mut pending = Box::pin(rig.hub.call(&req, "wait_for", &args));
    {
        let _guard = RUNTIME.enter();
        assert!(pending
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending());
    }
    let mut data = vec![b'x'; port::PAGE * 3];
    data.extend_from_slice(b"ready");
    rig.feed(&data);
    wait(|| rig.state()["rx_bytes"] == data.len());
    thread::sleep(Duration::from_millis(110));
    let result = RUNTIME.block_on(pending).unwrap();
    assert_eq!(result["outcome"], "matched");
    assert_eq!(result["received_bytes"], data.len());
    assert_eq!(result["cursor"], rig.state()["cursor_end"]);
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn live_utf8_defers_incomplete_characters_without_losing_raw_bytes() {
    let rig = Rig::new();
    rig.feed(b"x\xe4\xb8");
    wait(|| rig.state()["rx_bytes"] == 3);
    let head = rig.call("gui", "read_output", json!({})).unwrap();
    assert_eq!(head["text"], "x");
    assert_eq!(head["has_more"], false);
    let cursor = &head["cursor"];
    let incomplete = rig
        .call("gui", "read_output", json!({"cursor":cursor}))
        .unwrap();
    assert_eq!(incomplete["cursor"], *cursor);
    assert_eq!(incomplete["has_more"], false);
    let raw = rig
        .call(
            "gui",
            "read_output",
            json!({"cursor":cursor,"align_utf8":false}),
        )
        .unwrap();
    assert_eq!(raw["base64"], STANDARD.encode(b"\xe4\xb8"));
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            rig.call(
                "gui",
                "read_output",
                json!({"cursor":cursor,"wait_seconds":1}),
            )
            .unwrap()
        });
        thread::sleep(Duration::from_millis(30));
        rig.feed(b"\xad");
        assert_eq!(pending.join().unwrap()["text"], "中");
    });
}

#[test]
fn ai_notes_reference_one_rx_line_and_never_write_the_device() {
    let rig = Rig::new();
    let owner = "mcp:analyst";
    connect(&rig.hub, owner);
    rig.call(
        "gui",
        "set_permission_policy",
        json!({"policy":"read_only"}),
    )
    .unwrap();
    let bytes = b"uart ok\r\nuart \x1b[31mtimeout\x1b[0m\r\n";
    rig.feed(bytes);
    wait(|| rig.state()["rx_bytes"] == bytes.len());
    let search = rig
        .call(owner, "search_history", json!({"keyword":"timeout"}))
        .unwrap();
    let row = &search["lines"][0];
    let args = json!({"seq":row["seq"],"boot_id":row["boot_id"],"quote":"uart timeout",
        "label":"Missing response","note":"Inspect the TX pin","severity":"warn"});
    for update in [
        json!({"quote":"uart"}),
        json!({"quote":"not present"}),
        json!({"boot_id":999}),
        json!({"quote":" "}),
        json!({"seq":0}),
        json!({"severity":"fatal"}),
        json!({"label":"X".repeat(121)}),
    ] {
        let mut bad = args.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(update.as_object().unwrap().clone());
        assert_eq!(
            rig.call(owner, "annotate_log", bad).unwrap_err().code,
            InvalidParams
        );
    }
    assert_eq!(
        rig.call("gui", "annotate_log", args.clone())
            .unwrap_err()
            .code,
        PermissionDenied
    );
    assert!(rig
        .call(owner, "report_finding", json!({"label":"No detail"}))
        .is_err());
    let port = rig.hub.get(NAME).unwrap();
    let mut cfg = Shared::default();
    let details = json!({"label":"UART issue","note":"One timeout, root cause unconfirmed","severity":"error"});
    cfg.settings["ai_findings"] = json!(false);
    port.update_access(&cfg).unwrap();
    let denied = rig
        .call(owner, "report_finding", details.clone())
        .unwrap_err();
    assert_eq!(denied.code, PermissionDenied);
    assert_eq!(denied.details["setting"], "ai_findings");
    let annotation = rig.call(owner, "annotate_log", args.clone()).unwrap();
    cfg.settings["ai_findings"] = json!(true);
    cfg.settings["ai_annotations"] = json!(false);
    port.update_access(&cfg).unwrap();
    let denied = rig.call(owner, "annotate_log", args).unwrap_err();
    assert_eq!(denied.code, PermissionDenied);
    assert_eq!(denied.details["setting"], "ai_annotations");
    let finding = rig.call(owner, "report_finding", details).unwrap();
    let history = rig
        .call(owner, "search_history", json!({"kinds":["marker"]}))
        .unwrap();
    let lines = history["lines"].as_array().unwrap();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[1]["seq"], finding["seq"]);
    assert_eq!(lines[1]["meta"]["ai_kind"], "finding");
    assert_eq!(lines[0]["seq"], annotation["seq"]);
    assert_eq!(lines[0]["source"], owner);
    assert_eq!(lines[0]["meta"]["ai_kind"], "annotation");
    assert_eq!(lines[0]["meta"]["target_seq"], row["seq"]);
    assert_eq!(lines[0]["meta"]["target_boot_id"], row["boot_id"]);
    assert_eq!(lines[0]["meta"]["quote"], "uart timeout");
    assert!(rig.device.writes.lock().is_empty());
}
