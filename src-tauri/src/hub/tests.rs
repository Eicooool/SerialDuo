use super::*;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::thread;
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
        match self
            .rx
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_millis(10))
        {
            Ok(message) => {
                let bytes = message?;
                data[..bytes.len()].copy_from_slice(&bytes);
                Ok(bytes.len())
            }
            Err(_) => Ok(0),
        }
    }

    fn write(&self, data: &[u8]) -> io::Result<usize> {
        wait(|| !self.blocked.load(Ordering::SeqCst));
        self.writes.lock().unwrap().push(data.to_vec());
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
        let hub = Hub::new(dir.path().to_owned(), false);
        let (input, rx) = mpsc::channel();
        let device = Arc::new(Memory {
            rx: Mutex::new(rx),
            writes: Mutex::default(),
            blocked: AtomicBool::new(false),
            partial: AtomicBool::new(false),
        });
        assert!(hub.idle());
        let opened = hub.open(NAME, &json!({}), |_| Ok(device.clone())).unwrap();
        assert_eq!(opened["created"], true);
        assert_eq!(
            opened["log_path"],
            json!(dir.path().join(NAME).join("events.jsonl"))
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
        self.hub.call(owner, op, &args)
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
            assert_eq!(self.device.writes.lock().unwrap().concat(), b"dmesg\r");
            result
        })
    }

    fn check_file(&self, result: &Value, data: &[u8]) {
        let path = result["capture_path"].as_str().unwrap();
        assert!(path.starts_with("COM65535/captures/") && path.ends_with(".log"));
        assert_eq!(result["saved_bytes"], data.len());
        assert!(std::fs::read(self.dir.path().join(path)).unwrap() == data);
        assert!(result.get("text").is_none() && result.get("base64").is_none());
    }

    fn client(&self) -> TcpStream {
        let mut stream = TcpStream::connect(self.state()["telnet"].as_str().unwrap()).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        receive_until(&mut stream, b"no takeover keys.\r\n");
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
        assert!(Config::parse(&json!({"config":bad})).is_err());
    }
    let rig = Rig::new();
    assert_eq!(
        rig.hub.open(NAME, &json!({}), |_| panic!()).unwrap()["created"],
        false
    );
    assert!(rig
        .hub
        .open(NAME, &json!({"config":{"baudrate":9600}}), |_| panic!())
        .is_err());
    assert!(rig
        .hub
        .open(NAME, &json!({"hwid":""}), |_| panic!())
        .is_err());
    assert!(rig.device.writes.lock().unwrap().is_empty());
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
    rig.hub
        .open(NAME, &json!({}), |_| Ok(rig.device.clone()))
        .unwrap();
    assert!(rig
        .call("gui", "read_output", json!({"cursor":old}))
        .is_err());
    for op in ["send", "lock_port", "unlock_port", "close_port"] {
        assert!(rig
            .call("gui", op, json!({"expected_epoch":epoch,"text":"stale"}))
            .is_err());
    }
    assert!(rig.device.writes.lock().unwrap().is_empty());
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
    rig.hub.connect("mcp:one");
    rig.call("mcp:one", "send", json!({"base64":"AP8="}))
        .unwrap();
    rig.call("gui", "close_port", json!({})).unwrap();
    let log = std::fs::read_to_string(rig.dir.path().join(NAME).join("events.jsonl")).unwrap();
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
    rig.hub.connect("mcp:a");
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
    let log = std::fs::read_to_string(rig.dir.path().join(NAME).join("events.jsonl")).unwrap();
    let last: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(last["kind"], "close");
}

#[test]
fn mcp_exclusivity_does_not_block_readers_or_buffer_denied_writes() {
    let rig = Rig::new();
    rig.hub.connect("mcp:a");
    rig.hub.connect("mcp:b");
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
        *rig.device.writes.lock().unwrap(),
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
        assert_eq!(rig.state()["active_executions"], 2);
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
        .contains("Partial"));
    assert_eq!(rig.state()["active_executions"], 0);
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
        rig.device.writes.lock().unwrap().concat(),
        b"cmd\rcmd\rtest\rlast\r"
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
    assert!(rig.device.writes.lock().unwrap().is_empty());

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
        assert!(!rig.dir.path().join(NAME).join("captures").exists());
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
            assert!(!rig.dir.path().join(NAME).join("captures").exists());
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
    let blocked = rig.dir.path().join(NAME).join("captures");
    std::fs::write(&blocked, b"occupied").unwrap();
    let failure = rig.execute_buffered(&data[data.len() - 70_001..], args);
    assert_eq!(failure["outcome"], "matched");
    assert_eq!(failure["rx_gap_bytes"], 0);
    assert_eq!(failure["capture_complete"], false);
    assert!(failure["capture_error"].is_string());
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
        assert_eq!(rig.device.writes.lock().unwrap().concat(), b"cmd\rother");
        rig.check_file(&result, &data);
    }
}

#[test]
fn cancelled_waiter_is_not_written_and_serial_rx_remains_live() {
    let rig = Rig::new();
    rig.device.blocked.store(true, Ordering::SeqCst);
    rig.hub.connect("mcp:a");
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
    assert_eq!(rig.device.writes.lock().unwrap().concat(), b"first");
}

#[test]
fn telnet_clients_observe_exclusive_writes_and_release_on_disconnect() {
    let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let number = occupied.local_addr().unwrap().port();
    if number > 2300 {
        let fallback = telnet::bind(&format!("COM{}", number - 2300)).unwrap();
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
    wait(|| rig.device.writes.lock().unwrap().concat() == b"\nabc\r");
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
    wait(|| rig.device.writes.lock().unwrap().concat() == b"\nabc\rb\r");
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
    assert_eq!(rig.state()["error"], "unplugged");
    rig.call("gui", "close_port", json!({})).unwrap();
}
