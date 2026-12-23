use super::*;

const JSON: &str = "application/json";
const PLAIN: &str = "text/plain";
const MD: &str = "text/markdown";
const RESOURCES: [(&str, &str, &str); 9] = [
    ("ports", "Serial ports", JSON),
    ("profiles", "Device profiles", JSON),
    ("commands", "Command presets", JSON),
    ("port/{port}/plot", "Plot statistics", JSON),
    ("port/{port}/screen", "Terminal screen", PLAIN),
    ("port/{port}/captures", "Saved captures", JSON),
    ("port/{port}/capture/{capture_id}", "Capture preview", PLAIN),
    ("incidents", "Recent incidents", JSON),
    ("incidents/{incident_id}", "Incident report", MD),
];
pub(super) fn list(templates: bool) -> Value {
    let entries = RESOURCES
        .iter()
        .filter(|(route, ..)| route.contains('{') == templates)
        .map(|(route, name, mime)| {
            let mut entry = json!({"name":name,"mimeType":mime});
            entry[if templates { "uriTemplate" } else { "uri" }] =
                json!(format!("serialduo://{route}"));
            entry
        })
        .collect::<Vec<_>>();
    if templates {
        json!({"resourceTemplates":entries})
    } else {
        json!({"resources":entries})
    }
}
fn decode(segment: &str) -> Option<String> {
    let mut out = Vec::new();
    let mut bytes = segment.bytes();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let hi = (bytes.next()? as char).to_digit(16)?;
            let lo = (bytes.next()? as char).to_digit(16)?;
            out.push((hi * 16 + lo) as u8);
        } else {
            out.push(b);
        }
    }
    let s = String::from_utf8(out).ok()?;
    (!s.is_empty() && !s.contains(['\\', '/', '?', '#', '\0']) && !matches!(s.as_str(), "." | ".."))
        .then_some(s)
}
impl Call {
    pub(super) async fn resource(&self) -> Value {
        let uri = self.params["uri"].as_str().unwrap_or_default();
        let Some(parts) = uri
            .strip_prefix("serialduo://")
            .and_then(|u| u.split('/').map(decode).collect::<Option<Vec<_>>>())
        else {
            return error(&self.id, -32602, "Invalid resource URI");
        };
        let segments = parts.iter().map(String::as_str).collect::<Vec<_>>();
        let (op, args, mime) = match segments.as_slice() {
            ["ports"] => ("list_ports", json!({}), JSON),
            ["profiles"] => ("list_profiles", json!({}), JSON),
            ["commands"] => ("list_commands", json!({}), JSON),
            ["port", port, "plot"] => ("get_plot_stats", json!({"port":port}), JSON),
            ["port", port, "screen"] => (
                "get_screen_snapshot",
                json!({"port":port,"lines":80}),
                PLAIN,
            ),
            ["port", port, "captures"] => ("list_captures", json!({"port":port}), JSON),
            ["port", port, "capture", id] => (
                "capture_summary",
                json!({"port":port,"capture_id":id}),
                PLAIN,
            ),
            ["incidents"] => ("list_incidents", json!({}), JSON),
            ["incidents", id] => ("read_incident", json!({"incident_id":id}), MD),
            _ => return error(&self.id, -32002, "Resource not found"),
        };
        let data = match self.invoke(op, args).await {
            Ok(v) => v,
            Err(e) => return error(&self.id, -32002, &e.to_string()),
        };
        let text = match op {
            "get_screen_snapshot" => data["lines"]
                .as_array()
                .into_iter()
                .flatten()
                .chain([&data["trailing_line"]])
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n"),
            "capture_summary" => data["text"].as_str().unwrap_or_default().to_owned(),
            "read_incident" => data["markdown"].as_str().unwrap_or_default().to_owned(),
            _ => data.to_string(),
        };
        response(
            &self.id,
            json!({"contents":[{"uri":uri,"mimeType":mime,"text":text}]}),
        )
    }
}
#[test]
fn resource_identifiers_are_not_file_paths() {
    assert_eq!(decode("%E7%AB%AF%E5%8F%A3%20A").as_deref(), Some("端口 A"));
    for bad in ["%2E.", "..", "a%2Fb", "%ff", "%", "%00", "foo?x", "%5c", ""] {
        assert!(decode(bad).is_none());
    }
}
