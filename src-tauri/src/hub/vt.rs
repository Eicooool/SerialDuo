use std::collections::VecDeque;

// RX already lives in the 1 MiB port ring. Keep only TX insertion points for mixed snapshots.
#[derive(Default)]
pub(super) struct Transmit {
    events: VecDeque<(u64, Vec<u8>)>,
    size: usize,
}
impl Transmit {
    pub fn append(&mut self, offset: u64, bytes: &[u8]) {
        self.size += bytes.len();
        self.events.push_back((offset, bytes.to_vec()));
        while self.size > 1 << 20 || self.events.len() > 4096 {
            self.size -= self.events.pop_front().unwrap().1.len();
        }
    }
    pub fn mixed(&self, rx: &VecDeque<u8>, start: u64) -> Vec<u8> {
        let mut input = Vec::with_capacity(rx.len() + self.size);
        let mut before = 0;
        for (offset, bytes) in &self.events {
            if *offset < start {
                continue;
            }
            let pos = (*offset - start) as usize;
            input.extend(rx.range(before..pos));
            input.extend(bytes);
            before = pos;
        }
        input.extend(rx.range(before..));
        input
    }
}

pub(super) fn render(input: &str, count: usize, strip: bool) -> (Vec<String>, String) {
    let mut rows: VecDeque<Vec<char>> = VecDeque::from([Vec::new()]);
    let (mut x, mut y) = (0usize, 0usize);
    let mut iter = input.chars().peekable();
    while let Some(ch) = iter.next() {
        match ch {
            '\r' => x = 0,
            '\n' => {
                x = 0;
                if y + 1 == rows.len() {
                    rows.push_back(Vec::new());
                    if rows.len() > count + 1 {
                        rows.pop_front();
                    } else {
                        y += 1;
                    }
                } else {
                    y += 1;
                }
            }
            '\x08' | '\x7f' => x = x.saturating_sub(1),
            '\t' => x = (x + 8) & !7,
            '\x1b' if strip => match iter.next() {
                Some('[') => {
                    let mut params = String::new();
                    for c in iter.by_ref() {
                        if !('@'..='~').contains(&c) {
                            if params.len() < 48 {
                                params.push(c);
                            }
                            continue;
                        }
                        let mut params = params
                            .split(';')
                            .map(|n| n.parse::<usize>().unwrap_or(0).min(4096));
                        let n = params.next().unwrap_or(0);
                        let line = &mut rows[y];
                        match c {
                            'A' => y = y.saturating_sub(n.max(1)),
                            'B' => y = (y + n.max(1)).min(rows.len() - 1),
                            'C' => x += n.max(1),
                            'D' => x = x.saturating_sub(n.max(1)),
                            'G' => x = n.saturating_sub(1),
                            'H' | 'f' => {
                                y = n.saturating_sub(1).min(count);
                                x = params.next().unwrap_or(1).saturating_sub(1);
                                while rows.len() <= y {
                                    rows.push_back(Vec::new());
                                }
                            }
                            'K' => match n {
                                1 => line.iter_mut().take(x + 1).for_each(|c| *c = ' '),
                                2 => line.clear(),
                                _ => line.truncate(x),
                            },
                            'J' if n >= 2 => {
                                rows.clear();
                                rows.push_back(Vec::new());
                                x = 0;
                                y = 0;
                            }
                            'J' => {
                                line.truncate(x);
                                rows.truncate(y + 1);
                            }
                            _ => (),
                        }
                        break;
                    }
                }
                Some(']') => {
                    while let Some(c) = iter.next() {
                        if c == '\x07' || c == '\x1b' && iter.next_if_eq(&'\\').is_some() {
                            break;
                        }
                    }
                }
                _ => (),
            },
            c if c.is_control() && (strip || c != '\x1b') => (),
            c => {
                let line = &mut rows[y];
                if x < 4096 {
                    if line.len() <= x {
                        line.resize(x + 1, ' ');
                    }
                    line[x] = c;
                    x += 1;
                }
            }
        }
        x = x.min(4096);
    }
    let trailing = rows.remove(y).unwrap().into_iter().collect();
    let lines = rows.into_iter().map(|v| v.into_iter().collect()).collect();
    (lines, trailing)
}

#[test]
fn snapshots_keep_prompt_and_apply_overwrites() {
    assert_eq!(
        render(
            "old\nprogress 99%\rDone\x1b[K\nabc\x08!\r\n\x1b[31m# \x1b[m",
            2,
            true
        ),
        (vec!["Done".into(), "ab!".into()], "# ".into())
    );
    assert_eq!(
        render("hidden\x1b[2J\x1b[Hnew\x1b]0;title\x07", 10, true).1,
        "new"
    );
    assert_eq!(render("a\x1b[31mb", 2, false).1, "a\x1b[31mb");
}
