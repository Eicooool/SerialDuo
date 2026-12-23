use super::*;

#[test]
fn sequence_validates_and_checks_all_steps_before_touching_the_device() {
    let rig = Rig::new();
    let run = |step: Value| {
        rig.call(
            "mcp:a",
            "run_sequence",
            json!({
                "steps":[{"op":"send","text":"safe"},step]
            }),
        )
        .unwrap_err()
        .code
    };
    for step in [
        json!({"op":"send","repeat":0}),
        json!({"op":"send","text":"a".repeat(256),"repeat":256}),
        json!({"op":"send","base64_data":"eA=="}),
        json!({"op":"wait_for","pattern":"(","regex":true}),
        json!({"op":"control_lines","rts":"off"}),
        json!({"op":"sleep"}),
        json!({"op":"invalid"}),
    ] {
        assert_eq!(run(step), InvalidParams);
    }
    assert_eq!(run(json!({"op":"send","text":"reboot"})), ApprovalDenied);
    assert_eq!(
        run(json!({"op":"control_lines","dtr":true})),
        ApprovalDenied
    );
    assert_eq!(run(json!({"op":"send_break"})), ApprovalDenied);
    assert!(rig.device.writes.lock().is_empty());
    assert_eq!(rig.state()["active_executions"], json!([]));
}

#[test]
fn sequence_reserves_one_queue_slot_and_consumes_only_the_matched_response() {
    let rig = Rig::new();
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            rig.call(
                "gui",
                "run_sequence",
                json!({"steps":[
                    {"op":"control_lines","dtr":true},
                    {"op":"send_break","duration_ms":50},
                    {"op":"send","text":"start"},
                    {"op":"wait_for","pattern":"Hit any key|prompt","regex":true},
                    {"op":"wait_for","pattern":"=>"},
                    {"op":"sleep","duration_ms":5},
                    {"op":"send","repeat":2,"delay_ms":5}
                ]}),
            )
            .unwrap()
        });
        wait(|| rig.state()["write_sequence"] == 1);
        let queued = scope.spawn(|| rig.call("gui", "send", json!({"text":"next"})).unwrap());
        wait(|| rig.state()["pending_writes"] == 1);
        rig.feed(b"Hit any key...");
        rig.feed(b" => ");
        let done = pending.join().unwrap();
        assert_eq!(done["completed"], true);
        assert_eq!(done["steps_run"], 7);
        assert_eq!(done["results"][3]["outcome"], "matched");
        assert_eq!(done["results"][4]["outcome"], "matched");
        assert_eq!(queued.join().unwrap()["write_sequence"], 4);
    });
    assert_eq!(rig.device.writes.lock().concat(), b"start\r\r\rnext");
}

#[test]
fn sequence_timeout_and_cancel_release_lock_and_skip_later_steps() {
    let rig = Rig::new();
    let run = |timeout: f64| {
        rig.call(
            "mcp:a",
            "run_sequence",
            json!({"exclusive":true,"timeout":timeout,
        "steps":[{"op":"sleep","duration_ms":10000},{"op":"send","text":"late"}]}),
        )
        .unwrap()
    };
    assert_eq!(run(0.1)["completed"], false);
    thread::scope(|scope| {
        let pending = scope.spawn(|| run(15.0));
        wait(|| rig.state()["write_in_progress"] == true);
        assert_eq!(rig.state()["write_lock"], "mcp:a");
        assert_eq!(
            rig.call("gui", "send", json!({"text":"blocked"}))
                .unwrap_err()
                .code,
            WriteLocked
        );
        assert_eq!(
            rig.call("gui", "cancel_execution", json!({})).unwrap()["cancelled"],
            1
        );
        assert_eq!(pending.join().unwrap()["completed"], false);
    });
    let missed = rig
        .call(
            "gui",
            "run_sequence",
            json!({"steps":[
                {"op":"wait_for","pattern":"absent","timeout_ms":10},
                {"op":"send","text":"late"}
            ]}),
        )
        .unwrap();
    assert_eq!(missed["completed"], false);
    assert_eq!(missed["results"][0]["outcome"], "timeout");
    assert_eq!(rig.state()["write_in_progress"], false);
    assert!(rig.state()["write_lock"].is_null());
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn send_delays_are_bounded_and_keep_one_logical_write() {
    let rig = Rig::new();
    for args in [
        json!({"text":"a","char_delay_ms":101}),
        json!({"text":"b","line_delay_ms":2001}),
    ] {
        assert_eq!(
            rig.call("gui", "send", args).unwrap_err().code,
            InvalidParams
        );
    }
    let start = Instant::now();
    let out = rig
        .call(
            "gui",
            "send_bytes",
            json!({"base64_data":STANDARD.encode(b"a\r\nb"),"char_delay_ms":5,"line_delay_ms":10}),
        )
        .unwrap();
    assert!(start.elapsed() >= Duration::from_millis(25));
    assert_eq!(out["write_sequence"], 1);
    assert_eq!(rig.device.writes.lock().len(), 4);
    assert_eq!(rig.device.writes.lock().concat(), b"a\r\nb");
    assert_eq!(rig.state()["tx_bytes"], 4);
}

#[test]
fn sequence_one_approval_covers_hardware_and_split_dangerous_input() {
    let rig = Rig::new();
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
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            rig.call(
                "mcp:a",
                "run_sequence",
                json!({
                    "purpose":"reset board", "timeout":3, "steps":[
                        {"op":"send","text":"re","newline":""},
                        {"op":"send","text":"boot"},
                        {"op":"control_lines","dtr":true}
                    ]
                }),
            )
            .unwrap()
        });
        let event = stream.blocking_recv().unwrap();
        assert_eq!(event.data["op"], "run_sequence");
        assert_eq!(event.data["purpose"], "reset board");
        assert!(event.data["matched_danger_rule"].is_string());
        assert!(event.data["summary"]
            .as_str()
            .unwrap()
            .contains("control_lines"));
        assert!(rig.device.writes.lock().is_empty());
        rig.call(
            "gui",
            "resolve_approval",
            json!({"approval_id":event.data["approval_id"],"decision":"allow_once"}),
        )
        .unwrap();
        assert_eq!(pending.join().unwrap()["completed"], true);
        assert_eq!(stream.blocking_recv().unwrap().event, "approval_resolved");
        assert!(stream.try_recv().is_err());
    });
    assert_eq!(rig.device.writes.lock().concat(), b"reboot\r");
}

#[test]
fn cancelling_a_line_delay_reports_the_exact_partial_write_and_releases_the_queue() {
    let rig = Rig::new();
    let req = request("gui");
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            RUNTIME.block_on(rig.hub.call(
                &req,
                "send",
                &json!({
                    "port":NAME,"text":"first\r\nsecond","line_delay_ms":2000
                }),
            ))
        });
        wait(|| !rig.device.writes.lock().is_empty());
        req.cancel.cancel();
        let error = pending.join().unwrap().unwrap_err();
        assert_eq!(error.code, PartialWrite);
        assert_eq!(error.details["bytes_written"], 7);
    });
    assert_eq!(rig.device.writes.lock().concat(), b"first\r\n");
    assert_eq!(rig.state()["write_in_progress"], false);
}

#[test]
fn execute_skips_a_long_echo_and_split_crlf_before_an_anchored_match() {
    let rig = Rig::new();
    let req = request("gui");
    let command = "q".repeat(16_000);
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            RUNTIME
                .block_on(rig.hub.call(
                    &req,
                    "execute",
                    &json!({
                        "port":NAME, "text":command, "expect_regex":"^ready", "timeout":3
                    }),
                ))
                .unwrap()
        });
        wait(|| rig.state()["write_sequence"] == 1);
        rig.feed(format!("{command}\r").as_bytes());
        wait(|| req.received.load(Ordering::Relaxed) == 16_001);
        rig.feed(b"\nrea");
        wait(|| req.received.load(Ordering::Relaxed) == 16_005);
        rig.feed(b"dy");
        assert_eq!(pending.join().unwrap()["outcome"], "matched");
    });
}

#[test]
fn execute_filters_ansi_before_trimming_the_match_window() {
    let mut data = vec![b'x'; port::PAGE - 78];
    data.extend_from_slice(b"\x1b[31m");
    data.extend([b'x'; 73]);
    data.extend_from_slice(b"end");
    let result = Rig::new().execute_buffered(&data, json!({"expect_any":["31m","end"]}));
    assert_eq!(result["matched_pattern"], "end");

    let mut data = b"re\x1b]0;".to_vec();
    data.resize(port::PAGE, b'x');
    data.extend_from_slice(b"\x1b\\ady");
    let result = Rig::new().execute_buffered(&data, json!({"expect":"ready"}));
    assert_eq!(result["outcome"], "matched");

    let raw = Rig::new().execute_buffered(b"\x1b[31m", json!({"expect":"31m","strip_ansi":false}));
    assert_eq!(raw["outcome"], "matched");
}
