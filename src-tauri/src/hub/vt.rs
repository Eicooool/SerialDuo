use std::collections::{BTreeMap, VecDeque};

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

#[derive(Default)]
struct Row {
    cells: Vec<char>,
    // Store SGR at column boundaries so escape bytes never consume terminal cells.
    styles: BTreeMap<usize, String>,
}
impl Row {
    fn truncate(&mut self, x: usize) {
        self.cells.truncate(x);
        self.styles.split_off(&(x + 1));
    }
    fn text(self) -> String {
        let mut out = String::with_capacity(self.cells.len());
        let mut cells = self.cells.into_iter();
        let mut start = 0;
        for (x, style) in self.styles {
            out.extend(cells.by_ref().take(x - start));
            out.push_str(&style);
            start = x;
        }
        out.extend(cells);
        out
    }
}

pub(super) fn render(input: &str, count: usize, strip: bool) -> (Vec<String>, String) {
    let mut rows = VecDeque::from([Row::default()]);
    let (mut x, mut y) = (0usize, 0usize);
    let mut iter = input.chars().peekable();
    while let Some(ch) = iter.next() {
        match ch {
            '\r' => x = 0,
            '\n' => {
                x = 0;
                if y + 1 == rows.len() {
                    rows.push_back(Row::default());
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
            '\x1b' => match iter.next() {
                Some('[') => {
                    let mut params = String::new();
                    for c in iter.by_ref() {
                        if !('@'..='~').contains(&c) {
                            if params.len() < 48 {
                                params.push(c);
                            }
                            continue;
                        }
                        if c == 'm' && !strip {
                            let style = rows[y].styles.entry(x).or_default();
                            style.push_str("\x1b[");
                            style.push_str(&params);
                            style.push('m');
                            break;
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
                                    rows.push_back(Row::default());
                                }
                            }
                            'K' => match n {
                                1 => {
                                    line.cells.iter_mut().take(x + 1).for_each(|c| *c = ' ');
                                    line.styles = line.styles.split_off(&(x + 1));
                                }
                                2 => *line = Row::default(),
                                _ => line.truncate(x),
                            },
                            'J' if n >= 2 => {
                                rows.clear();
                                rows.push_back(Row::default());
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
            c if c.is_control() => (),
            c => {
                let line = &mut rows[y].cells;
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
    let trailing = rows.remove(y).unwrap().text();
    let lines = rows.into_iter().map(Row::text).collect();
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

#[test]
fn snapshots_keep_sgr_without_counting_it_as_visible_columns() {
    let input = "old\x1b[2J\x1b[H\x1b[31mabc\x1b[2GX\x1b[C\x1b[0m!\x1b]0;title\x07\nY\x1b[3GZ";
    assert_eq!(
        render(input, 2, false),
        (vec!["\x1b[31maXc\x1b[0m!".into()], "Y Z".into())
    );
    assert_eq!(render(input, 2, true), (vec!["aXc!".into()], "Y Z".into()));
    assert_eq!(render("ab\x1b[1mcd\rX\x1b[K", 2, false).1, "X");
    assert_eq!(
        render("\x1b[1m\x1b[32m#\x1b[m", 2, false).1,
        "\x1b[1m\x1b[32m#\x1b[m"
    );
}
