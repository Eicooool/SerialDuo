use super::*;

#[test]
fn disabling_activity_clears_reports_and_read_indicators_without_cancelling_io() {
    let rig = Rig::new();
    connect(&rig.hub, "mcp:a");
    let report = |args| rig.call("mcp:a", "report_activity", args);
    report(json!({"message":"Inspect logs"})).unwrap();
    let port = rig.hub.get(NAME).unwrap();
    let mut cfg = Shared::default();
    cfg.settings["ai_activity"] = json!(false);
    thread::scope(|scope| {
        let pending = scope.spawn(|| rig.call("mcp:a", "read_output", json!({"wait_seconds":3})));
        wait(|| !port.snapshot()["ai_reads"].as_array().unwrap().is_empty());
        port.update_access(&cfg).unwrap();
        assert_eq!(port.snapshot()["ai_reads"], json!([]));
        assert_eq!(port.snapshot()["ai_activities"], json!([]));
        rig.feed(b"ok");
        assert_eq!(pending.join().unwrap().unwrap()["text"], "ok");
    });
    let denied = report(json!({"message":"Inspect logs"})).unwrap_err();
    assert_eq!(denied.code, PermissionDenied);
    assert_eq!(denied.details["setting"], "ai_activity");
    assert_eq!(report(json!({"done":true})).unwrap()["active"], false);
    port.update_access(&Shared::default()).unwrap();
    assert_eq!(port.snapshot()["ai_activities"], json!([]));
    assert_eq!(report(json!({"message":"Ready"})).unwrap()["active"], true);
}

#[test]
fn quick_non_mcp_and_disabled_reads_do_not_publish_state() {
    let rig = Rig::new();
    connect(&rig.hub, "mcp:a");
    let stream = rig
        .hub
        .sessions
        .events
        .subscribe(
            "gui",
            json!({"events":["port_state"]}),
            CancellationToken::new(),
        )
        .unwrap();
    rig.call("mcp:a", "read_output", json!({})).unwrap();
    rig.call("gui", "read_output", json!({"wait_seconds":0.22}))
        .unwrap();
    let mut cfg = Shared::default();
    cfg.settings["ai_activity"] = json!(false);
    rig.hub.get(NAME).unwrap().update_access(&cfg).unwrap();
    rig.call("mcp:a", "read_output", json!({"wait_seconds":0.22}))
        .unwrap();
    assert!(stream.is_empty());
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn slow_reads_are_scoped_to_request_and_independent_of_reported_activity() {
    let rig = Rig::new();
    connect(&rig.hub, "mcp:a");
    connect(&rig.hub, "mcp:b");
    rig.call(
        "mcp:a",
        "report_activity",
        json!({"message":"Inspect logs"}),
    )
    .unwrap();
    let port = rig.hub.get(NAME).unwrap();
    let mut stream = rig
        .hub
        .sessions
        .events
        .subscribe(
            "gui",
            json!({"events":["port_state"]}),
            CancellationToken::new(),
        )
        .unwrap();
    RUNTIME.block_on(async {
        let a = request("mcp:a");
        let second = Request {
            id: 2,
            ..request("mcp:a")
        };
        let b = request("mcp:b");
        let args = json!({"port":NAME,"wait_seconds":3});
        let mut live = Box::pin(rig.hub.call(&a, "read_output", &args));
        let mut search =
            Box::pin(port.observe_read(&second, "search_history", std::future::pending()));
        let mut other = Box::pin(port.observe_read(&b, "search_history", std::future::pending()));
        tokio::select! {
            result = &mut live => panic!("Read finished before indicators appeared: {result:?}"),
            _ = &mut search => unreachable!(),
            _ = &mut other => unreachable!(),
            _ = async { for _ in 0..3 { stream.recv().await.unwrap(); } } => {}
        }
        let state = port.snapshot();
        assert_eq!(
            state["ai_reads"],
            json!([
                {"owner":"mcp:a","client_name":"mcp:a","op":"read_output"},
                {"owner":"mcp:a","client_name":"mcp:a","op":"search_history"},
                {"owner":"mcp:b","client_name":"mcp:b","op":"search_history"}
            ])
        );
        assert_eq!(state["ai_activities"][0]["message"], "Inspect logs");
        assert_eq!(state["active_executions"], json!([]));
        assert_eq!(state["input_mode"], "shared");
        a.cancel.cancel();
        assert_eq!(live.await.unwrap_err().code, OperationCancelled);
        assert_eq!(port.snapshot()["ai_reads"].as_array().unwrap().len(), 2);
        drop(search);
        assert_eq!(port.snapshot()["ai_reads"], json!([state["ai_reads"][2]]));
        rig.hub.disconnect("mcp:b");
        assert_eq!(port.snapshot()["ai_reads"], json!([]));
        assert_eq!(port.snapshot()["ai_activities"], state["ai_activities"]);
    });
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn only_registered_mcp_sessions_can_report_activity() {
    let rig = Rig::new();
    rig.hub.connect("mcp:wrong", json!({"role":"cli"}));
    connect(&rig.hub, "cli:other");
    for id in ["gui", "cli:other", "mcp:wrong", "mcp:unknown"] {
        let err = rig
            .call(
                id,
                "report_activity",
                json!({"message":"test","owner":"mcp:a"}),
            )
            .unwrap_err();
        assert_eq!(err.code, PermissionDenied);
    }
    connect(&rig.hub, "mcp:a");
    for invalid in [
        json!({}),
        json!({"message":"  "}),
        json!({"message":false}),
        json!({"message":"中".repeat(161)}),
        json!({"message":"test","ttl_seconds":4}),
        json!({"message":"test","ttl_seconds":301}),
        json!({"message":"test","ttl_seconds":5.5}),
        json!({"message":"test","done":true}),
        json!({"message":"test","done":"false"}),
        json!({"ttl_seconds":5,"done":true}),
    ] {
        let err = rig.call("mcp:a", "report_activity", invalid).unwrap_err();
        assert_eq!(err.code, InvalidParams);
    }
    assert_eq!(rig.state()["ai_activities"], json!([]));
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn read_only_activity_replaces_expires_and_clears_by_owner() {
    let rig = Rig::new();
    rig.hub
        .connect("mcp:a", json!({"role":"mcp","name":"Client A"}));
    connect(&rig.hub, "mcp:b");
    rig.call(
        "gui",
        "set_permission_policy",
        json!({"policy":"read_only"}),
    )
    .unwrap();
    let mut stream = rig
        .hub
        .sessions
        .events
        .subscribe(
            "gui",
            json!({"events":["port_state"]}),
            CancellationToken::new(),
        )
        .unwrap();
    let report = |owner, args| rig.call(owner, "report_activity", args).unwrap();
    let mut next = || stream.try_recv().unwrap().data["ai_activities"].clone();
    let start = now();
    assert_eq!(
        report(
            "mcp:a",
            json!({"message":"读取状态","owner":"mcp:b","client_name":"other"})
        ),
        json!({"port":NAME,"active":true})
    );
    let first = next();
    assert_eq!(first[0]["owner"], "mcp:a");
    assert_eq!(first[0]["client_name"], "Client A");
    let expiry = first[0]["expires_at_ms"].as_i64().unwrap();
    assert!((start + 60_000..=now() + 60_000).contains(&expiry));
    report("mcp:a", json!({"message":"查".repeat(160),"ttl_seconds":5}));
    let updated = next();
    assert_eq!(updated.as_array().unwrap().len(), 1);
    assert_eq!(updated[0]["message"], "查".repeat(160));
    report("mcp:b", json!({"message":"Review","ttl_seconds":300}));
    let both = next();
    assert_eq!(both.as_array().unwrap().len(), 2);
    let expiry = updated[0]["expires_at_ms"].as_i64().unwrap();
    let port = rig.hub.get(NAME).unwrap();
    port.tick(expiry - 1);
    assert_eq!(rig.state()["ai_activities"], both);
    port.tick(expiry);
    assert_eq!(next(), json!([both[1]]));
    report("mcp:a", json!({"message":"Review"}));
    assert_eq!(next().as_array().unwrap().len(), 2);
    assert_eq!(
        report("mcp:b", json!({"done":true,"owner":"mcp:a"})),
        json!({"port":NAME,"active":false})
    );
    assert_eq!(next()[0]["owner"], "mcp:a");
    rig.hub.disconnect("mcp:a");
    assert_eq!(next(), json!([]));
    assert_eq!(
        rig.call("mcp:a", "report_activity", json!({"message":"stale"}))
            .unwrap_err()
            .code,
        PermissionDenied
    );
    assert_eq!(rig.state()["write_sequence"], 0);
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn invalid_intent_fails_before_queueing_or_acquiring_an_exclusive_lock() {
    let rig = Rig::new();
    for (op, args) in [
        ("send", json!({"text":"check","purpose":"  "})),
        (
            "send_bytes",
            json!({"base64_data":"AQ==","expected_result":null}),
        ),
        (
            "execute",
            json!({"text":"check","exclusive":true,"expect":"ok","purpose":false}),
        ),
        (
            "execute",
            json!({"text":"check","exclusive":true,"expect":"ok","expected_result":"中".repeat(257)}),
        ),
    ] {
        assert_eq!(rig.call("mcp:a", op, args).unwrap_err().code, InvalidParams);
    }
    let state = rig.state();
    assert_eq!(state["pending_writes"], 0);
    assert_eq!(state["active_executions"], json!([]));
    assert_eq!(state["input_mode"], "shared");
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn approval_active_execution_and_tx_share_intent_but_only_command_bytes_are_sent() {
    let rig = Rig::new();
    connect(&rig.hub, "mcp:a");
    rig.call(
        "gui",
        "set_permission_policy",
        json!({"policy":"approve_write"}),
    )
    .unwrap();
    let mut stream = rig
        .hub
        .sessions
        .events
        .subscribe(
            "gui",
            json!({"events":["approval_request","tx"]}),
            CancellationToken::new(),
        )
        .unwrap();
    let args = json!({"text":"status","idle_ms":50,"purpose":"状态查询","expected_result":"ready"});
    thread::scope(|scope| {
        let pending = scope.spawn(|| rig.call("mcp:a", "execute", args.clone()));
        wait(|| !stream.is_empty());
        let approval = stream.try_recv().unwrap();
        let active = rig.state()["active_executions"][0].clone();
        rig.call(
            "gui",
            "resolve_approval",
            json!({"approval_id":approval.data["approval_id"],"decision":"allow_once"}),
        )
        .unwrap();
        assert_eq!(pending.join().unwrap().unwrap()["outcome"], "idle");
        let tx = stream.try_recv().unwrap();
        assert_eq!(approval.event, "approval_request");
        assert_eq!(approval.data["summary"], "status\r");
        assert_eq!(active["op"], "execute");
        assert_eq!(tx.event, "tx");
        assert_eq!(tx.data["meta"]["exec_id"], active["exec_id"]);
        for info in [&approval.data, &active, &tx.data["meta"]] {
            assert_eq!(info["purpose"], args["purpose"]);
            assert_eq!(info["expected_result"], args["expected_result"]);
        }
        let pending = scope.spawn(|| rig.call("mcp:a", "wait_for", json!({"expect":"ready"})));
        wait(|| rig.state()["active_executions"][0]["op"] == "wait_for");
        rig.feed(b"ready");
        assert_eq!(pending.join().unwrap().unwrap()["outcome"], "matched");
    });
    assert_eq!(rig.device.writes.lock().concat(), b"status\r");
}

#[test]
fn disabling_intent_preserves_pending_and_future_approvals() {
    let rig = Rig::new();
    connect(&rig.hub, "mcp:a");
    let mut events = rig
        .hub
        .sessions
        .events
        .subscribe(
            "gui",
            json!({"events":["approval_request","tx"]}),
            CancellationToken::new(),
        )
        .unwrap();
    let args = json!({"text":"format","idle_ms":50,"purpose":"Check","expected_result":"OK"});
    let mut cfg = Shared::default();
    cfg.settings["ai_command_intent"] = json!(false);
    for already_disabled in [false, true] {
        thread::scope(|scope| {
            let pending = scope.spawn(|| rig.call("mcp:a", "execute", args.clone()));
            wait(|| !events.is_empty());
            let approval = events.try_recv().unwrap();
            assert_eq!(approval.event, "approval_request");
            assert!(approval.data["matched_danger_rule"].is_string());
            assert_eq!(approval.data["purpose"].is_null(), already_disabled);
            rig.hub.get(NAME).unwrap().update_access(&cfg).unwrap();
            let active = &rig.state()["active_executions"][0];
            assert_eq!(active["command_preview"], "format");
            assert!(active["purpose"].is_null() && active["expected_result"].is_null());
            rig.call(
                "gui",
                "resolve_approval",
                json!({
                    "approval_id":approval.data["approval_id"], "decision":"allow_once"
                }),
            )
            .unwrap();
            assert_eq!(pending.join().unwrap().unwrap()["outcome"], "idle");
            let tx = events.try_recv().unwrap();
            assert_eq!(tx.event, "tx");
            assert_eq!(tx.data["meta"]["exec_id"], active["exec_id"]);
            assert!(
                tx.data["meta"]["purpose"].is_null()
                    && tx.data["meta"]["expected_result"].is_null()
            );
        });
    }
    assert_eq!(rig.device.writes.lock().concat(), b"format\rformat\r");
}

#[test]
fn send_and_partial_binary_write_preserve_optional_intent_in_history() {
    let rig = Rig::new();
    rig.call(
        "mcp:a",
        "send",
        json!({"text":"read","purpose":"查".repeat(256)}),
    )
    .unwrap();
    rig.device.partial.store(true, Ordering::Release);
    let err = rig
        .call(
            "mcp:a",
            "send_bytes",
            json!({"base64_data":"QUJD","expected_result":"ACK"}),
        )
        .unwrap_err();
    assert_eq!(err.code, PartialWrite);
    let history = |kind| {
        rig.call("gui", "search_history", json!({"kinds":[kind]}))
            .unwrap()["lines"][0]
            .clone()
    };
    let tx = history("tx");
    assert_eq!(tx["meta"]["purpose"], "查".repeat(256));
    assert!(tx["meta"].get("expected_result").is_none());
    let error = history("tx_error");
    assert_eq!(error["meta"]["expected_result"], "ACK");
    assert!(error["meta"].get("purpose").is_none());
    assert_eq!(error["meta"]["bytes_written"], 2);
}
