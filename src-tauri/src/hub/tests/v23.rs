use super::*;

#[test]
fn gui_exclusive_takes_and_releases_only_its_own_lock() {
    let rig = Rig::new();
    let policy = |args| rig.call("gui", "set_permission_policy", args).unwrap();
    let lock = policy(json!({"policy":"exclusive"}));
    assert_eq!(lock["write_lock"], "gui");
    assert_eq!(lock["write_lock_name"], "gui");
    assert_eq!(lock["input_mode"], "locked");
    assert_eq!(lock.get("write_lock_expires_at_ms"), Some(&Value::Null));
    rig.call("gui", "send", json!({"text":"ok"})).unwrap();
    assert_eq!(
        policy(json!({"policy":"shared","release_lock":false}))["write_lock"],
        "gui"
    );
    policy(json!({"policy":"exclusive"}));
    assert_eq!(policy(json!({"policy":"shared"}))["input_mode"], "shared");
    assert!(policy(json!({"policy":"exclusive","take_lock":false}))["write_lock"].is_null());
    policy(json!({"policy":"shared"}));
    rig.call("cli:a", "lock_port", json!({})).unwrap();
    for label in ["exclusive", "shared"] {
        assert_eq!(policy(json!({"policy":label}))["write_lock"], "cli:a");
    }
}

#[test]
fn exclusive_policy_outlives_a_temporary_sequence_lock() {
    let rig = Rig::new();
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            rig.call(
                "gui",
                "run_sequence",
                json!({
                    "exclusive":true,"steps":[{"op":"sleep","duration_ms":2000}]
                }),
            )
        });
        wait(|| rig.state()["write_in_progress"] == true);
        let state = rig
            .call(
                "gui",
                "set_permission_policy",
                json!({"policy":"exclusive"}),
            )
            .unwrap();
        assert!(state["write_lock_expires_at_ms"].is_null());
        assert_eq!(pending.join().unwrap().unwrap()["completed"], false);
        rig.call("gui", "send", json!({"text":"ok"})).unwrap();
    });
}

#[test]
fn policy_change_cancels_pending_bytes_of_a_paced_write() {
    let rig = Rig::new();
    thread::scope(|scope| {
        let pending = scope.spawn(|| {
            rig.call(
                "mcp:a",
                "send",
                json!({
                    "text":"first\r\nsecond","line_delay_ms":2000
                }),
            )
        });
        wait(|| !rig.device.writes.lock().is_empty());
        rig.call(
            "gui",
            "set_permission_policy",
            json!({"policy":"read_only"}),
        )
        .unwrap();
        let error = pending.join().unwrap().unwrap_err();
        assert_eq!(error.code, PartialWrite);
        assert_eq!(error.details["bytes_written"], 7);
        assert_eq!(rig.device.writes.lock().concat(), b"first\r\n");
    });
}

#[test]
fn shared_hardware_and_dangerous_writes_fail_closed() {
    let rig = Rig::new();
    for (op, args) in [
        ("control_lines", json!({"preset":"esp32_reset"})),
        ("reconfigure_port", json!({"baudrate":9600})),
        ("send_break", json!({})),
        ("suspend_port", json!({"reason":"test"})),
        (
            "run_sequence",
            json!({"steps":[{"op":"send","text":"hello"},{"op":"send_break"}]}),
        ),
        (
            "run_sequence",
            json!({"steps":[{"op":"send","text":"rebX\u{8}","newline":""},{"op":"send","text":"oot"}]}),
        ),
    ] {
        assert_eq!(
            rig.call("cli:a", op, args).unwrap_err().code,
            ApprovalDenied,
            "{op}"
        );
    }
    for text in [
        "reboot",
        "poweroff",
        "shutdown",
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
        "AT&F",
    ] {
        assert_eq!(
            rig.call("mcp:a", "send", json!({"text":text}))
                .unwrap_err()
                .code,
            ApprovalDenied,
            "{text}"
        );
    }
    assert!(rig.device.writes.lock().is_empty());
    let mut cfg = Shared::default();
    cfg.settings["approve_hardware_controls"] = json!(false);
    rig.hub.get(NAME).unwrap().update_access(&cfg).unwrap();
    rig.call("cli:a", "control_lines", json!({"dtr":true}))
        .unwrap();
}

#[test]
fn opening_with_another_profile_cannot_grant_network_writes() {
    let tmp = tempfile::tempdir().unwrap();
    let mut cfg = Shared::default();
    cfg.profiles["profiles"] = json!([
        {"id":"safe","alias":"Safe board","serial":cfg.settings["defaults"],"match":{"port_fallback":NAME},"telnet_mode":"read_only","raw_tcp":false},
        {"id":"other","alias":"Other board","serial":cfg.settings["defaults"],"match":{"port_fallback":"COM1"},"raw_tcp":true,"telnet_mode":"shared"}
    ]);
    let hub = Hub::new(tmp.path().into(), cfg);
    for args in [
        json!({"raw_tcp":true}),
        json!({"telnet_mode":"shared"}),
        json!({"apply_profile":false}),
        json!({"profile":"other"}),
    ] {
        let error = RUNTIME
            .block_on(hub.open(NAME, &args, &request("mcp:a"), |_, _| unreachable!()))
            .unwrap_err();
        assert_eq!(error.code, PermissionDenied, "{args}");
    }
}

#[test]
fn telnet_still_receives_after_rejection() {
    let rig = Rig::new();
    let mut client = rig.client();
    client.write_all(b"reboot\r").unwrap();
    receive_until(&mut client, b"APPROVAL_DENIED");
    rig.feed(b"still connected");
    receive_until(&mut client, b"still connected");
    assert!(rig.device.writes.lock().is_empty());
}

#[test]
fn read_tail_and_plot_preserve_split_frames() {
    let rig = Rig::new();
    rig.feed(b"first\r\nPLO");
    wait(|| rig.state()["rx_bytes"] == 10);
    rig.feed(b"T:t=1.5,bad=NaN\r\nPLOT:t=2.5\nlast");
    wait(|| rig.state()["rx_bytes"].as_u64().unwrap() > 10);
    let page = rig
        .call(
            "gui",
            "read_output",
            json!({"tail_lines":3,"include_spans":true,"include_line_meta":true}),
        )
        .unwrap();
    assert_eq!(page["text"], "PLOT:t=1.5,bad=NaN\r\nPLOT:t=2.5\nlast");
    assert_eq!(page["spans"][0]["len"], 3);
    assert_ne!(page["spans"][0]["seq"], page["spans"][1]["seq"]);
    assert_eq!(page["lines"][0]["seq"], page["spans"][0]["seq"]);
    assert_eq!(page["lines"][1]["seq"], page["spans"][1]["seq"]);
    assert_eq!(page["lines"][2]["text"], "last");
    assert_eq!(page["lines"][2]["boot_id"], 1);
    let stats = rig.call("gui", "get_plot_stats", json!({})).unwrap();
    assert_eq!(stats["series"].as_array().unwrap().len(), 1);
    let s = &stats["series"][0];
    assert_eq!(s["count"], 2);
    assert_eq!(s["mean"], 2.0);
    assert_eq!(s["last"], 2.5);
    assert_eq!(s["recent"][0]["value"], 1.5);
}

#[test]
fn closed_port_incidents_are_filtered_and_deleted_safely() {
    let rig = Rig::new();
    rig.feed(b"diagnostic\n");
    wait(|| rig.state()["rx_bytes"] == 11);
    rig.call("gui", "close_port", json!({})).unwrap();
    let bundle = rig
        .call("gui", "create_incident_bundle", json!({"label":"offline"}))
        .unwrap();
    assert!(bundle["markdown"].as_str().unwrap().contains("diagnostic"));
    assert_eq!(bundle["boot_summary"]["boot_b"], 1);
    let id = &bundle["incident_id"];
    let other = RUNTIME
        .block_on(
            rig.hub
                .call(&request("gui"), "list_incidents", &json!({"port":"COM1"})),
        )
        .unwrap();
    assert_eq!(other["incidents"], json!([]));
    assert_eq!(
        rig.call("gui", "list_incidents", json!({"limit":0}))
            .unwrap_err()
            .code,
        InvalidParams
    );
    let delete = |owner, id: Value| rig.call(owner, "delete_incident", json!({"incident_id":id}));
    assert_eq!(
        delete("mcp:a", id.clone()).unwrap_err().code,
        PermissionDenied
    );
    for bad in ["latest", "../x", "..\\other"] {
        assert_eq!(delete("gui", json!(bad)).unwrap_err().code, InvalidParams);
    }
    let list = || {
        rig.call("cli:a", "list_incidents", json!({"limit":1}))
            .unwrap()
    };
    assert_eq!(list()["incidents"][0]["incident_id"], *id);
    assert_eq!(delete("cli:a", id.clone()).unwrap()["deleted"], *id);
    assert_eq!(list()["incidents"], json!([]));
}
