use super::*;
use crate::config::Shared;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};

fn event(n: u64, kind: EventKind, end: u64) -> JournalEvent {
    JournalEvent {
        v: 2,
        seq: n,
        epoch: "test".into(),
        boot_id: 3,
        ts_ms: 1700000000000 + n as i64 / 100,
        kind,
        stream_end: end,
        base64: String::new(),
        source: if kind == EventKind::Tx {
            "mcp:test:12345678".into()
        } else {
            String::new()
        },
        client_name: None,
        meta: None,
    }
}
fn cfg(tmp: &tempfile::TempDir) -> LogConfig {
    Shared::default().logs(tmp.path())
}
fn size(dir: &Path) -> u64 {
    segments(&dir.join("COM1/segments"))
        .unwrap()
        .iter()
        .map(|f| f.1)
        .sum()
}

#[test]
fn saturated_journal_drops_events_and_reports_the_count() {
    let (sender, rx) = mpsc::sync_channel(1);
    let journal = Journal {
        sender,
        worker: None,
        health: Health::default(),
    };
    assert_eq!(journal.record(event(1, EventKind::Rx, 1), b"a"), 0);
    assert_eq!(journal.record(event(2, EventKind::Rx, 2), b"b"), 1);
    assert_eq!(journal.status().0, 1);
    drop(rx);
    assert_eq!(journal.record(event(3, EventKind::Rx, 3), b"c"), 2);
}

#[test]
fn tiny_packets_are_coalesced_without_loss() {
    let temp = tempfile::tempdir().unwrap();
    let logs = cfg(&temp);
    let (j, _, _) = Journal::new(logs.clone(), "COM1").unwrap();
    let mut end = 0;
    for n in 1..=100_000u64 {
        let len = (n - 1) % 64 + 1;
        end += len;
        j.record(event(n, EventKind::Rx, end), &[b'A'; 64][..len as usize]);
        if n % 2048 == 0 {
            j.sync(None).unwrap().blocking_recv().unwrap().unwrap();
        }
    }
    drop(j);
    assert!(size(&logs.root) < end * 2);
    let mut total = 0;
    let mut next_seq = 1;
    history::test_records(&logs.root, |e, bytes| {
        let first = e
            .meta
            .as_ref()
            .map_or(e.seq, |meta| meta["first_seq"].as_u64().unwrap());
        assert_eq!(first, next_seq);
        next_seq = e.seq + 1;
        total += bytes.len() as u64;
        assert_eq!(e.stream_end, total);
    });
    assert_eq!(total, end);
    let (_j, seq, boot) = Journal::new(logs, "COM1").unwrap();
    assert_eq!((seq, boot), (100000, 3));
}

#[test]
fn rotation_with_concurrent_search_and_export_100_rounds() {
    let tmp = tempfile::tempdir().unwrap();
    let mut logs = cfg(&tmp);
    logs.capacity = 1 << 20;
    logs.segment = 256 << 10;
    let (j, _, _) = Journal::new(logs.clone(), "COM1").unwrap();
    let root = logs.root.clone();
    let mut data = [b'a'; 4096];
    data[4095] = b'\n';
    let mut n = 0;
    let mut write_segment = || {
        for _ in 0..48 {
            n += 1;
            j.record(event(n, EventKind::Rx, n * 4096), &data);
        }
        j.sync(None).unwrap().blocking_recv().unwrap().unwrap();
        assert_eq!(j.status().0, 0, "{:?}", j.status().1);
    };
    write_segment();
    let first = open_shared(&segment(&root.join("COM1/segments"), 1), false).unwrap();
    let cursor = search(&root, &json!({"port":"COM1","limit":1})).unwrap()["before"].clone();
    let running = AtomicBool::new(true);
    thread::scope(|scope| {
        let reader = scope.spawn(|| {
            let mut rounds = 0;
            while running.load(Ordering::Acquire) || rounds < 100 {
                let result = search(&root, &json!({"port":"COM1","limit":2})).unwrap();
                assert!(!result["lines"].as_array().unwrap().is_empty());
                rounds += 1;
            }
        });
        let export = scope.spawn(|| {
            let mut rounds = 0;
            while running.load(Ordering::Acquire) || rounds < 100 {
                export_log(
                    &root,
                    &json!({"port":"COM1","destination":tmp.path().join("snapshot.txt")}),
                )
                .unwrap();
                rounds += 1;
            }
        });
        for _ in 0..100 {
            write_segment();
        }
        running.store(false, Ordering::Release);
        reader.join().unwrap();
        export.join().unwrap();
    });
    drop(j);
    assert!(size(&root) <= logs.capacity);
    let mut row = Vec::new();
    io::BufRead::read_until(&mut io::BufReader::new(first), b'\n', &mut row).unwrap();
    assert_eq!(serde_json::from_slice::<JournalEvent>(&row).unwrap().seq, 1);
    assert_eq!(
        search(&root, &json!({"port":"COM1","before":cursor}))
            .unwrap_err()
            .code,
        hub::ErrorCode::HistoryChanged
    );
}

#[test]
fn no_newline_128_mib_stream_has_bounded_lines_and_export() {
    let tmp = tempfile::tempdir().unwrap();
    let mut logs = cfg(&tmp);
    logs.capacity = 256 << 20;
    logs.segment = 4 << 20;
    let (j, _, _) = Journal::new(logs.clone(), "COM1").unwrap();
    let data = [b'x'; 4096];
    for n in 1..=32768 {
        j.record(event(n, EventKind::Rx, n * 4096), &data);
        if n % 2048 == 0 {
            j.sync(None).unwrap().blocking_recv().unwrap().unwrap();
        }
    }
    drop(j);
    let page = search(&logs.root, &json!({"port":"COM1"})).unwrap();
    assert_eq!(page["lines"].as_array().unwrap().len(), 4);
    for line in page["lines"].as_array().unwrap() {
        assert_eq!(line["text"].as_str().unwrap().len(), 16384);
        assert_eq!(line["soft_wrapped"], true);
    }
    let path = tmp.path().join("output.txt");
    let result = export_log(
        &logs.root,
        &json!({"port":"COM1","destination":path,"include_timestamps":false}),
    )
    .unwrap();
    assert_eq!(result["lines"], 8192);
    assert_eq!(path.metadata().unwrap().len(), (128 << 20) + 8192 * 2);
}

#[test]
fn legacy_corruption_filters_and_export() {
    let tmp = tempfile::tempdir().unwrap();
    let logs = cfg(&tmp);
    let dir = logs.root.join("COM1");
    fs::create_dir_all(&dir).unwrap();
    let old = |bytes: &[u8], end: u64| json!({"epoch":"a","kind":"rx","time":"2020-01-01T00:00:00Z","end":end,"base64":STANDARD.encode(bytes),"source":""});
    let text = "测试".as_bytes();
    fs::write(
        dir.join("previous.jsonl"),
        format!("{}\n", old(&text[..2], 2)),
    )
    .unwrap();
    fs::write(
        dir.join("events.jsonl"),
        format!(
            "{}\nbad json\n{}\n",
            old(&text[2..], 6),
            json!({"epoch":"a","kind":"rx","ts_ms":1,"end":99,"base64":"!?"})
        ),
    )
    .unwrap();
    let (j, _, _) = Journal::new(logs.clone(), "COM1").unwrap();
    let bytes = b"\x1b[31mERROR\x1b[0m\nok\n";
    j.record(event(1, EventKind::Rx, bytes.len() as u64), bytes);
    j.record(event(2, EventKind::Tx, bytes.len() as u64), b"command");
    drop(j);
    let first = search(&logs.root, &json!({"port":"COM1","keyword":"测试"})).unwrap();
    assert_eq!(first["lines"][0]["text"], "测试");
    assert_eq!(first["incomplete"], true);
    let mut args = json!({"port":"COM1","regex":true,"keyword":"^error$","before":null,"boot_id":3,
        "after":"2023-01-01T00:00:00Z","before_time":1800000000000i64});
    assert_eq!(
        search(&logs.root, &args).unwrap()["lines"][0]["text"],
        "ERROR"
    );
    args["sensitive"] = json!(true);
    assert_eq!(search(&logs.root, &args).unwrap()["lines"], json!([]));
    args["keyword"] = json!("command");
    args["source"] = json!("mcp:");
    args["kinds"] = json!(["tx"]);
    assert_eq!(
        search(&logs.root, &args).unwrap()["lines"][0]["text"],
        "command"
    );
    for ext in ["jsonl", "log", "txt", "md"] {
        let path = tmp.path().join(format!("out.{ext}"));
        export_log(
            &logs.root,
            &json!({"port":"COM1","destination":path,"format":ext}),
        )
        .unwrap();
        let out = fs::read_to_string(path).unwrap();
        assert!(out.contains("测试") && out.contains("ERROR") && out.contains("command"));
    }
    assert!(search(&logs.root, &json!({"port":"../COM1"})).is_err());
}

#[test]
fn stable_cursor_through_appends_and_hex_boundaries() {
    let tmp = tempfile::tempdir().unwrap();
    let logs = cfg(&tmp);
    let data = (0..450).map(|i| format!("rx{i}\r\n")).collect::<String>();
    let (j, _, _) = Journal::new(logs.clone(), "COM1").unwrap();
    j.record(event(1, EventKind::Rx, data.len() as u64), data.as_bytes());
    drop(j);
    let mut args = json!({"port":"COM1","limit":200});
    for i in [250, 50, 0] {
        let page = search(&logs.root, &args).unwrap();
        assert_eq!(page["lines"][0]["text"], format!("rx{i}"));
        args["before"] = page["before"].clone();
        if i == 250 {
            let (j, _, _) = Journal::new(logs.clone(), "COM1").unwrap();
            j.record(event(2, EventKind::Rx, data.len() as u64 + 5), b"more\n");
        }
    }
    assert!(args["before"].is_null());
    for v in [json!(0), json!("old"), json!("v2:bad!")] {
        args["before"] = v;
        assert_eq!(
            search(&logs.root, &args).unwrap_err().code,
            hub::ErrorCode::InvalidCursor
        );
    }
    let hex = search(
        &logs.root,
        &json!({"port":"COM1","hex_view":true,"limit":2}),
    )
    .unwrap();
    assert_eq!(hex["lines"][0]["text"].as_str().unwrap().len(), 47);
}

#[test]
fn utf8_soft_wrap_never_splits_a_character_or_exceeds_16_kib() {
    let tmp = tempfile::tempdir().unwrap();
    let logs = cfg(&tmp);
    let input = "中🌊".repeat(8000);
    let (j, _, _) = Journal::new(logs.clone(), "COM1").unwrap();
    let mut end = 0;
    for (i, chunk) in input.as_bytes().chunks(4093).enumerate() {
        end += chunk.len();
        j.record(event(i as u64, EventKind::Rx, end as u64), chunk);
    }
    drop(j);
    let page = search(&logs.root, &json!({"port":"COM1"})).unwrap();
    let lines = page["lines"].as_array().unwrap();
    assert!(lines
        .iter()
        .all(|l| l["text"].as_str().unwrap().len() <= 16384));
    assert_eq!(
        lines
            .iter()
            .map(|l| l["text"].as_str().unwrap())
            .collect::<String>(),
        input
    );
    let dest = tmp.path().join("test.txt");
    export_log(
        &logs.root,
        &json!({"port":"COM1","destination":dest,"include_timestamps":false}),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(dest)
            .unwrap()
            .lines()
            .collect::<String>(),
        input
    );
}

#[test]
fn failed_rotation_can_retry_on_a_smaller_record() {
    let tmp = tempfile::tempdir().unwrap();
    let mut logs = cfg(&tmp);
    logs.segment = 1024;
    let (mut ring, _, _) = Ring::open(logs, "COM1").unwrap();
    ring.write(event(1, EventKind::Rx, 1), b"a").unwrap();
    let next = segment(&ring.dir, 2);
    fs::create_dir(&next).unwrap();
    assert!(ring
        .write(event(2, EventKind::Rx, 1025), &[b'x'; 1024])
        .is_err());
    fs::remove_dir(&next).unwrap();
    ring.write(event(3, EventKind::Rx, 1026), b"b").unwrap();
    ring.flush(true).unwrap();
    assert_eq!(
        serde_json::from_slice::<JournalEvent>(&fs::read(next).unwrap())
            .unwrap()
            .seq,
        3
    );
}
