use super::*;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Default)]
pub(super) struct Plot(BTreeMap<String, Series>);

#[derive(Default)]
struct Series {
    count: u64,
    min: f64,
    max: f64,
    mean: f64,
    recent: VecDeque<(i64, f64)>,
}

impl Plot {
    pub(super) fn feed(&mut self, line: &str, ts: i64) {
        static PREFIX: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)(?:^|[\s\]])PLOT:").unwrap());
        static NAME: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$").unwrap());
        if !line.contains(':') {
            return;
        }
        let Some(prefix) = PREFIX.find(line) else {
            return;
        };
        let mut unnamed = 0;
        for part in line[prefix.end()..].split([',', ';', '\t']) {
            let (key, raw) = part.split_once('=').unwrap_or(("", part));
            let Ok(value) = raw.trim().parse::<f64>() else {
                continue;
            };
            if !value.is_finite() {
                continue;
            }
            let name = if key.is_empty() && !part.contains('=') {
                let id = format!("ch{unnamed}");
                unnamed += 1;
                id
            } else if NAME.is_match(key.trim()) {
                key.trim().to_owned()
            } else {
                continue;
            };
            if self.0.len() == 64 && !self.0.contains_key(&name) {
                continue;
            }
            let s = self.0.entry(name).or_default();
            s.count += 1;
            s.min = if s.count == 1 {
                value
            } else {
                s.min.min(value)
            };
            s.max = if s.count == 1 {
                value
            } else {
                s.max.max(value)
            };
            let weight = 1. / s.count as f64;
            s.mean = s.mean * (1. - weight) + value * weight;
            if s.recent.len() == 30 {
                s.recent.pop_front();
            }
            s.recent.push_back((ts, value));
        }
    }
}

impl Port {
    pub fn plot_stats(&self) -> Value {
        let state = self.state.lock();
        let series = state
            .plot
            .0
            .iter()
            .map(|(name, s)| {
                let (ts, last) = s.recent.back().unwrap();
                let recent = s
                    .recent
                    .iter()
                    .map(|(ts, v)| json!({"ts_ms":ts,"value":v}))
                    .collect::<Vec<_>>();
                json!({"name":name,"count":s.count,"min":s.min,"max":s.max,"mean":s.mean,
                "last":last,"last_ts_ms":ts,"recent":recent})
            })
            .collect::<Vec<_>>();
        json!({"port":self.name,"series":series})
    }
}
