use super::*;

#[test]
fn profile_and_commands_are_saved_and_removed_together() {
    let rig = Rig::new();
    let root = rig.dir.path();
    config::migrate(&root.join("app"), root, false).unwrap();
    let before = rig.state();
    let command = |id: &str, profile: Option<&str>| {
        json!({"id":id,"name":id,"profile_id":profile,"payload":"help","format":"text",
            "newline":"\r","send_immediately":false,"delay_ms":0,"tags":[]})
    };
    let global = command("global", None);
    let local = command("local", Some("board"));
    let other = command("other", Some("spare"));
    let args = json!({
        "profiles":[
            {"id":"board","alias":"Bench","match":{"port_fallback":NAME},"serial":before["config"],
             "local_echo":true,"send_delay_char_ms":100,"send_delay_line_ms":2000},
            {"id":"spare","alias":"Spare","match":{},"serial":before["config"]}
        ],
        "commands":[global,local,other]
    });
    for op in ["save_config_bundle", "delete_profile"] {
        assert_eq!(
            rig.call("mcp:a", op, args.clone()).unwrap_err().code,
            PermissionDenied
        );
    }
    let saved = rig.call("gui", "save_config_bundle", args.clone()).unwrap();
    assert_eq!(saved, json!({"saved":true}));
    assert_eq!(rig.state()["profile_id"], "board");
    let filtered = rig
        .call("mcp:a", "list_commands", json!({"profile_id":"board"}))
        .unwrap();
    assert_eq!(filtered["commands"], json!([global, local]));
    let all = rig.call("mcp:a", "list_commands", json!({})).unwrap();
    assert_eq!(all["commands"], args["commands"]);
    let current = || rig.call("gui", "get_config_bundle", json!({})).unwrap();
    let valid = current();
    assert_eq!(config::load(root).unwrap().bundle(), valid);
    assert!(rig
        .call("gui", "save_config_bundle", json!({"profiles":[]}))
        .is_err());
    for input in [
        json!({"profile_id":"missing"}),
        json!({"profile_id":"board","command_action":"invalid"}),
    ] {
        assert!(rig.call("gui", "delete_profile", input).is_err());
    }
    assert_eq!(current(), valid);
    assert_eq!(config::load(root).unwrap().bundle(), valid);

    let deleted = rig
        .call("gui", "delete_profile", json!({"profile_id":"board"}))
        .unwrap();
    assert_eq!(deleted, json!({"deleted":"board","affected_commands":1}));
    assert!(rig.state()["profile_id"].is_null());
    assert_eq!(rig.state()["epoch"], before["epoch"]);
    assert_eq!(
        current()["commands"],
        json!([global, command("local", None), other])
    );
    let removed = rig
        .call(
            "gui",
            "delete_profile",
            json!({"profile_id":"spare","command_action":"delete"}),
        )
        .unwrap();
    assert_eq!(removed, json!({"deleted":"spare","affected_commands":1}));
    assert_eq!(
        current()["commands"],
        json!([global, command("local", None)])
    );
    assert_eq!(config::load(root).unwrap().bundle(), current());
}

#[test]
fn failed_logging_reload_discards_all_staged_sections() {
    let rig = Rig::new();
    let root = rig.dir.path();
    config::migrate(&root.join("app"), root, false).unwrap();
    let before = config::load(root).unwrap().bundle();
    let mut changed = before.clone();
    changed["logging"]["directory"] = json!(root.join("config/settings.json"));
    changed["settings"]["font_size"] = json!(17);
    assert!(rig.call("gui", "save_config_bundle", changed).is_err());
    assert_eq!(config::load(root).unwrap().bundle(), before);
    assert_eq!(
        rig.call("gui", "get_config_bundle", json!({})).unwrap(),
        before
    );
}
