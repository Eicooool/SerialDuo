use super::*;

#[cfg(windows)]
#[test]
fn device_change_broadcast_reaches_the_daemon_and_stops_cleanly() {
    use std::ptr::{null, null_mut};
    use windows_sys::{core::w, Win32::UI::WindowsAndMessaging::*};
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    let stop = CancellationToken::new();
    hotplug::windows::watch(tx, stop.clone());
    wait(|| unsafe {
        let mut window = null_mut();
        loop {
            window = FindWindowExW(null_mut(), window, w!("SerialDuo.DeviceChange"), null());
            if window.is_null() {
                return false;
            }
            let mut pid = 0;
            GetWindowThreadProcessId(window, &mut pid);
            if pid == std::process::id() {
                return PostMessageW(window, WM_DEVICECHANGE, DBT_DEVNODES_CHANGED as usize, 0)
                    != 0;
            }
        }
    });
    wait(|| rx.try_recv().is_ok());
    stop.cancel();
    wait(|| rx.is_closed());
}

#[test]
fn shared_usb_identity_does_not_spread_a_profile_across_channels() {
    let hwid = "USB VID:PID=1A86:55D5 SER=0123456789";
    let mut devices = ["COM10", "COM11", "COM6", "COM9"]
        .map(|port| json!({"port":port,"hwid":hwid,"usb_location":"Hub 1"}));
    let profile = |port: &str| {
        json!({
            "id":port.to_lowercase(),"alias":port,"serial":Config::default(),"pinned":true,
            "last_seen_port":"COM11","match":{"hwid_exact":hwid,"usb_location":"Hub 1",
            "vid_pid":"1A86:55D5","port_fallback":port}
        })
    };
    let mut cfg = Shared::default();
    cfg.profiles["profiles"] = json!([profile("COM6")]);
    let single = config::with_profiles(
        vec![devices[1].clone()],
        &[profile("COM6"), profile("COM11")],
    );
    assert_eq!(single[0]["profile"]["alias"], "COM11");
    for dev in config::with_profiles(devices.to_vec(), cfg.devices()) {
        assert_eq!(dev["profile"].is_null(), dev["port"] != "COM6");
    }

    let tmp = tempfile::tempdir().unwrap();
    let hub = Hub::new(tmp.path().into(), cfg.clone());
    let opened = RUNTIME
        .block_on(hub.open_device(
            &devices[0],
            &devices,
            &json!({"telnet_mode":"disabled"}),
            &request("gui"),
            |_, _| Ok(Arc::new(device::Loopback::default())),
            None,
        ))
        .unwrap();
    assert!(opened["profile_id"].is_null());
    let port = hub.get("COM10").unwrap();
    devices.reverse();
    cfg.profiles["profiles"] = json!([profile("COM6"), profile("COM10")]);
    for dev in config::with_profiles(devices.to_vec(), cfg.devices()) {
        if dev["port"] == "COM6" || dev["port"] == "COM10" {
            assert_eq!(dev["profile"]["alias"], dev["port"]);
        } else {
            assert!(dev["profile"].is_null());
        }
    }
    port.prepare_access(&cfg, &devices).unwrap()();
    assert_eq!(port.snapshot()["profile_alias"], "COM10");
    cfg.profiles["profiles"] = json!([profile("COM6")]);
    port.prepare_access(&cfg, &devices).unwrap()();
    assert!(port.snapshot()["profile_id"].is_null());
}

#[test]
fn unique_serial_follows_port_changes_but_weaker_keys_cannot_override_conflicts() {
    let hwid = "USB VID:PID=1234:5678 SER=board";
    let mut profiles = [json!({"match":{"hwid_exact":hwid,"usb_location":"Hub 1",
        "vid_pid":"1234:5678","port_fallback":"COM6"}})];
    assert!(config::resolve_profile(&profiles, "COM10", hwid, Some("Hub 2"), &[]).is_some());
    let other = "USB VID:PID=1234:5678 SER=other";
    assert!(config::resolve_profile(&profiles, "COM10", other, Some("Hub 1"), &[]).is_none());
    profiles[0]["match"]["hwid_exact"] = Value::Null;
    assert!(config::resolve_profile(&profiles, "COM10", other, Some("Hub 2"), &[]).is_none());
}

#[test]
fn shared_vid_pid_keeps_unbound_policy_and_respects_other_devices_stronger_keys() {
    let generic = "USB VID:PID=1234:5678";
    let hwid = "USB VID:PID=1234:5678 SER=board";
    let devices = [
        json!({"port":"COM6","hwid":hwid,"usb_location":"Hub 1"}),
        json!({"port":"COM10","hwid":generic}),
    ];
    let profiles = [
        json!({"id":"board","match":{"hwid_exact":hwid,"vid_pid":"1234:5678","port_fallback":"COM10"}}),
        json!({"id":"location","match":{"usb_location":"Hub 1","vid_pid":"1234:5678","port_fallback":"COM10"}}),
        json!({"id":"policy","permission_policy":"read_only","match":{"vid_pid":"1234:5678"},"last_seen_port":"COM6"}),
    ];
    let matched = config::resolve_profile(&profiles, "COM10", generic, None, &devices).unwrap();
    assert_eq!(matched["permission_policy"], "read_only");
    assert!(config::resolve_profile(&profiles[..2], "COM10", generic, None, &devices).is_none());
    let location_only = [json!({"match":{"hwid_exact":hwid,"usb_location":"Hub 2"}})];
    assert!(
        config::resolve_profile(&location_only, "COM10", generic, Some("Hub 2"), &devices)
            .is_none()
    );
}

#[test]
fn unplugging_a_pinned_sibling_keeps_the_model_wide_policy() {
    let hwid = "USB VID:PID=1A86:7523";
    let profiles = [
        json!({"id":"pin","match":{"vid_pid":"1A86:7523","port_fallback":"COM10"},"last_seen_port":"COM10","pinned":true}),
        json!({"id":"family","match":{"vid_pid":"1A86:7523"},"permission_policy":"read_only","telnet_mode":"disabled"}),
    ];
    let devices = ["COM9", "COM10"].map(|port| json!({"port":port,"hwid":hwid}));
    for available in [&devices[..], &devices[..1]] {
        assert_eq!(
            config::resolve_profile(&profiles, "COM9", hwid, None, available),
            Some(&profiles[1])
        );
    }
    assert_eq!(
        config::resolve_profile(&profiles, "COM10", hwid, None, &devices),
        Some(&profiles[0])
    );
}

#[test]
fn reconnect_requires_original_identity_and_a_matching_device() {
    let adapter = "USB VID:PID=1234:5678";
    let original = json!({"port":NAME,"hwid":adapter,"usb_location":"Hub 1"});
    let mut profile = json!({"auto_reconnect":true, "match":{
        "vid_pid":"1234:5678", "hwid_exact":adapter,"port_fallback":NAME
    }});
    assert!(!hotplug::matches(&profile, &original, &original));
    profile["match"]["usb_location"] = json!("Hub 1");
    assert!(hotplug::matches(&profile, &original, &original));
    for different in [
        json!({"port":NAME,"hwid":adapter,"usb_location":"Hub 2"}),
        json!({"port":NAME,"hwid":"USB VID:PID=1234:1122","usb_location":"Hub 1"}),
        json!({"port":NAME,"hwid":adapter}),
    ] {
        assert!(!hotplug::matches(&profile, &original, &different));
        assert!(!hotplug::matches(&profile, &different, &original));
    }
    profile["match"]["hwid_exact"] = json!("USB VID:PID=1234:5678 SER=board");
    assert!(!hotplug::matches(&profile, &original, &original));
    let board = json!({"hwid":profile["match"]["hwid_exact"], "port":"COM1"});
    let moved = json!({"hwid":board["hwid"], "port":"COM2"});
    assert!(hotplug::matches(&profile, &board, &moved));
    profile["auto_reconnect"] = json!(false);
    assert!(!hotplug::matches(&profile, &board, &moved));
}

#[test]
fn reconnect_retries_only_disconnected_sessions_and_replaces_the_epoch() {
    let rig = Rig::new();
    rig.call("gui", "close_port", json!({})).unwrap();
    config::migrate(&rig.dir.path().join("app"), rig.dir.path(), false).unwrap();
    let profile = json!({"id":"board","alias":"Lab","match":{"usb_location":"Hub 1"},
        "serial":Config::default(),"auto_reconnect":true,"last_seen_port":NAME});
    rig.call("gui", "save_profiles", json!({"profiles":[profile]}))
        .unwrap();
    let original = json!({"port":NAME,"hwid":"USB VID:PID=1234:5678","usb_location":"Hub 1","usb_interface":0});
    let listed = config::with_profiles(vec![original.clone()], rig.hub.cfg.read().devices());
    assert_eq!(listed[0]["profile"]["id"], "board");
    assert!(listed[0].get("usb_interface").is_none());
    let mut moved = original.clone();
    moved["port"] = json!("COM12");
    let dev = rig.device.clone();
    let before = RUNTIME
        .block_on(rig.hub.open_device(
            &original,
            std::slice::from_ref(&original),
            &json!({"telnet_mode":"disabled","baudrate":9600}),
            &request("gui"),
            move |_, _| Ok(dev),
            None,
        ))
        .unwrap();
    let token = CancellationToken::new();
    let mut events = rig
        .hub
        .sessions
        .events
        .subscribe(
            "observer",
            json!({"events":["auto_reconnected"]}),
            token.clone(),
        )
        .unwrap();
    let loopback = |_: &Value, _: &Config| -> Result<Arc<dyn Device>> {
        Ok(Arc::new(device::Loopback::default()))
    };
    let candidate = std::slice::from_ref(&moved);
    RUNTIME.block_on(rig.hub.reconnect(candidate, &token, loopback));
    rig.input.send(Err(io::Error::other("unplugged"))).unwrap();
    wait(|| rig.state()["connected"] == false);
    let mut sibling = original.clone();
    sibling["usb_interface"] = json!(2);
    RUNTIME.block_on(
        rig.hub
            .reconnect(std::slice::from_ref(&sibling), &token, loopback),
    );
    RUNTIME.block_on(
        rig.hub
            .reconnect(&[original, moved.clone()], &token, loopback),
    );
    RUNTIME.block_on(
        rig.hub
            .reconnect(candidate, &token, |_, _| Err("driver busy".into())),
    );
    assert_eq!(rig.state()["epoch"], before["epoch"]);
    assert!(events.try_recv().is_err());
    RUNTIME.block_on(
        rig.hub
            .reconnect(&[sibling, moved.clone()], &token, loopback),
    );
    assert!(rig.hub.get(NAME).is_none());
    let state = rig.hub.get("COM12").unwrap().snapshot();
    assert_eq!(state["connected"], true);
    assert_eq!(state["profile_id"], "board");
    assert_eq!(state["config"]["baudrate"], 9600);
    assert!(state["telnet"].is_null());
    assert_ne!(state["epoch"], before["epoch"]);
    let event = events.try_recv().unwrap();
    assert_eq!(event.port, "COM12");
    assert_eq!(event.data, json!({"epoch":state["epoch"],"alias":"Lab"}));
    wait(|| rig.hub.cfg.read().devices()[0]["last_seen_port"] == "COM12");
    rig.hub.shutdown();
    RUNTIME.block_on(rig.hub.reconnect(candidate, &token, loopback));
    assert!(rig.hub.idle());
}
