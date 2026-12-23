use super::{now, ErrorPayload, Result};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StreamFrame {
    pub event: String,
    pub ts_ms: i64,
    #[serde(default)]
    pub port: String,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub data: Value,
}

struct Subscriber {
    filter: Value,
    tx: mpsc::Sender<Arc<StreamFrame>>,
    dropped: BTreeMap<String, (Value, u64)>,
    cancel: CancellationToken,
}
impl Subscriber {
    fn accepts(&self, frame: &StreamFrame) -> bool {
        let matches = |key: &str, v: &str| {
            self.filter[key]
                .as_array()
                .is_none_or(|a| a.iter().any(|s| s == "*" || s == v))
        };
        (frame.port.is_empty() || matches("ports", &frame.port))
            && matches("events", &frame.event)
            && !(self.filter["mode"] == "alerts_only"
                && matches!(frame.event.as_str(), "rx" | "tx"))
    }
    fn overflow(&mut self) {
        while let Some((port, (cursor, count))) = self.dropped.first_key_value() {
            let notice = StreamFrame {
                event: "rx_overflow".into(),
                ts_ms: now(),
                port: port.clone(),
                data: json!({"cursor_end":cursor,"dropped_chunks":count}),
            };
            if self.tx.try_send(Arc::new(notice)).is_err() {
                break;
            }
            self.dropped.pop_first();
        }
    }
}

#[derive(Default)]
pub struct Events(Mutex<BTreeMap<String, Subscriber>>);
impl Events {
    fn validate(args: &Value) -> Result<()> {
        if !args.is_object()
            || args
                .get("mode")
                .is_some_and(|v| !matches!(v.as_str(), Some("full" | "alerts_only")))
            || ["ports", "events"].iter().any(|k| {
                args.get(k).is_some_and(|v| {
                    v.as_array()
                        .is_none_or(|a| a.iter().any(|v| !v.is_string()))
                })
            })
        {
            return Err(ErrorPayload::invalid(
                "subscribe",
                "invalid mode, events or ports",
            ));
        }
        Ok(())
    }
    pub fn update_filter(&self, id: &str, args: Value) -> Result<()> {
        Self::validate(&args)?;
        // Keep queued approvals and overflow notices when the window goes to the tray.
        self.0
            .lock()
            .get_mut(id)
            .ok_or("Subscription closed")?
            .filter = args;
        Ok(())
    }
    pub fn subscribe(
        &self,
        id: &str,
        args: Value,
        cancel: CancellationToken,
    ) -> Result<mpsc::Receiver<Arc<StreamFrame>>> {
        Self::validate(&args)?;
        let (tx, rx) = mpsc::channel(512);
        self.0.lock().insert(
            id.into(),
            Subscriber {
                filter: args,
                tx,
                dropped: BTreeMap::new(),
                cancel,
            },
        );
        Ok(rx)
    }
    pub fn remove(&self, id: &str) {
        if let Some(old) = self.0.lock().remove(id) {
            old.cancel.cancel();
        }
    }
    pub fn request_approval(&self, port: &str, data: Value) -> Option<CancellationToken> {
        let guard = self.0.lock();
        let gui = guard.get("gui")?;
        let frame = StreamFrame {
            event: "approval_request".into(),
            ts_ms: now(),
            port: port.into(),
            data,
        };
        if gui.cancel.is_cancelled() || !gui.accepts(&frame) {
            return None;
        }
        gui.tx.try_send(Arc::new(frame)).ok()?;
        Some(gui.cancel.clone())
    }
    pub fn drain(&self, id: &str) {
        if let Some(sub) = self.0.lock().get_mut(id) {
            sub.overflow();
        }
    }
    pub fn active(&self) -> bool {
        !self.0.lock().is_empty()
    }
    pub fn emit(&self, event: &str, port: &str, data: Value) {
        self.send(StreamFrame {
            event: event.into(),
            port: port.into(),
            ts_ms: now(),
            data,
        });
    }
    pub fn send(&self, frame: StreamFrame) {
        let frame = Arc::new(frame);
        for (id, sub) in self.0.lock().iter_mut() {
            if frame.event.starts_with("approval_") && id != "gui" || !sub.accepts(&frame) {
                continue;
            }
            if frame.event == "rx" && (sub.tx.capacity() <= 8 || !sub.dropped.is_empty()) {
                let entry = sub.dropped.entry(frame.port.clone()).or_default();
                entry.0 = frame.data["cursor_end"].clone();
                entry.1 += 1;
                continue;
            }
            if sub.tx.try_send(frame.clone()).is_err() {
                sub.cancel.cancel();
            }
        }
    }
}

#[test]
fn minimizing_preserves_approvals_and_the_gui_subscription() {
    let events = Events::default();
    let mut rx = events
        .subscribe("gui", json!({"mode":"full"}), CancellationToken::new())
        .unwrap();
    let first = events.request_approval("COM1", json!({"id":1})).unwrap();
    events
        .update_filter("gui", json!({"mode":"alerts_only"}))
        .unwrap();
    events.emit("rx", "COM1", Value::Null);
    events.emit("tx", "COM1", Value::Null);
    let second = events.request_approval("COM1", json!({"id":2})).unwrap();
    events.update_filter("gui", json!({"mode":"full"})).unwrap();
    events.emit("rx", "COM1", Value::Null);
    assert_eq!(rx.try_recv().unwrap().data["id"], 1);
    assert_eq!(rx.try_recv().unwrap().data["id"], 2);
    assert_eq!(rx.try_recv().unwrap().event, "rx");
    assert!(!first.is_cancelled() && !second.is_cancelled());
    events.remove("gui");
    assert!(first.is_cancelled() && second.is_cancelled());
}

#[test]
fn overflow_is_signalled_without_blocking_the_producer() {
    let events = Events::default();
    let mut stream = events
        .subscribe("test", json!({"mode":"full"}), CancellationToken::new())
        .unwrap();
    for n in 1..=900 {
        events.emit("rx", "COM1", json!({"cursor_end":n}));
    }
    events.emit("marker", "COM1", json!({}));
    events.drain("test");
    let mut received = 0;
    let mut dropped = 0;
    let mut marker = false;
    while let Ok(frame) = stream.try_recv() {
        match frame.event.as_str() {
            "rx" => received += 1,
            "rx_overflow" => {
                assert_eq!(frame.data["cursor_end"], 900);
                dropped = frame.data["dropped_chunks"].as_u64().unwrap();
            }
            "marker" => marker = true,
            _ => panic!(),
        }
    }
    assert!(marker && dropped > 0);
    assert_eq!(received + dropped, 900);
}
