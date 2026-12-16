use super::Port;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpListener, TcpStream};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::Duration;
use uuid::Uuid;

const IAC: u8 = 255;
const DO: u8 = 253;
const DONT: u8 = 254;
const WILL: u8 = 251;
const WONT: u8 = 252;
const BINARY: u8 = 0;
const ECHO: u8 = 1;
const SGA: u8 = 3;

pub(super) fn bind(name: &str) -> io::Result<TcpListener> {
    let number = name[3..].parse::<u16>().unwrap();
    let preferred = number.checked_add(2300).unwrap_or(0);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, preferred))
        .or_else(|_| TcpListener::bind((Ipv4Addr::LOCALHOST, 0)))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

pub(super) fn serve(port: Arc<Port>, listener: TcpListener, count: Arc<AtomicUsize>) {
    while port.connected() {
        let (mut stream, _) = match listener.accept() {
            Ok(client) => client,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => {
                thread::sleep(Duration::from_millis(25));
                continue;
            }
        };
        if stream.set_nonblocking(false).is_err()
            || stream.set_nodelay(true).is_err()
            || stream
                .set_write_timeout(Some(Duration::from_secs(5)))
                .is_err()
        {
            continue;
        }
        if count.fetch_add(1, Ordering::Relaxed) >= 128 {
            count.fetch_sub(1, Ordering::Relaxed);
            continue;
        }
        let owner = format!("human:{}", Uuid::new_v4().simple());
        let Ok(socket) = stream.try_clone() else {
            count.fetch_sub(1, Ordering::Relaxed);
            continue;
        };
        let cursor = match port.add_client(&owner, socket) {
            Ok(cursor) => cursor,
            Err(e) => {
                let _ = writeln!(stream, "[hub] {e}\r");
                count.fetch_sub(1, Ordering::Relaxed);
                continue;
            }
        };
        let (p, id, active) = (port.clone(), owner.clone(), count.clone());
        if thread::Builder::new()
            .name(format!("{}-input", port.name))
            .spawn(move || {
                let _ = session(&p, &id, stream, cursor);
                p.leave(&id);
                active.fetch_sub(1, Ordering::Relaxed);
            })
            .is_err()
        {
            port.leave(&owner);
            count.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

fn session(port: &Port, id: &str, mut stream: TcpStream, mut cursor: u64) -> io::Result<()> {
    stream.write_all(&[
        IAC, WILL, ECHO, IAC, WILL, SGA, IAC, DO, SGA, IAC, WILL, BINARY, IAC, DO, BINARY,
    ])?;
    write!(stream,"\r\n[hub] Connected to {} in SHARED READ/WRITE mode.\r\n[hub] Input/output may mix. Write locks are managed in SerialDuo; no takeover keys.\r\n", port.name)?;
    let writer = Mutex::new(stream.try_clone()?);
    thread::scope(|scope| {
        let output = thread::Builder::new()
            .name(format!("{}-output", port.name))
            .spawn_scoped(scope, || {
                while let Ok(data) = port.read(Some(cursor), 16384, Duration::from_millis(250)) {
                    cursor = data.next;
                    let mut socket = writer.lock().unwrap();
                    if data.lost > 0
                        && write!(socket, "\r\n[hub] Lost {} buffered bytes.\r\n", data.lost)
                            .is_err()
                    {
                        break;
                    }
                    if !data.bytes.is_empty() && socket.write_all(&escaped(data.bytes)).is_err() {
                        break;
                    }
                    if !data.connected && !data.more {
                        break;
                    }
                    if !port.has_client(id) {
                        break;
                    }
                }
                let _ = writer.lock().unwrap().shutdown(Shutdown::Both);
            })?;
        let mut decoder = Decoder::default();
        let mut input = [0; 1024];
        while let Ok(n) = stream.read(&mut input) {
            if n == 0 {
                break;
            }
            let (payload, replies) = decoder.feed(&input[..n]);
            if !replies.is_empty() && writer.lock().unwrap().write_all(&replies).is_err() {
                break;
            }
            if !payload.is_empty() {
                if let Err(e) = port.write(id, &payload) {
                    if write!(*writer.lock().unwrap(), "\r\n[hub] {e}\r\n").is_err()
                        || e != super::port::LOCKED
                    {
                        // Never forward a trailing Enter from a paste after a partial write.
                        break;
                    }
                }
            }
        }
        port.leave(id);
        let _ = output.join();
        Ok(())
    })
}

fn escaped(bytes: Vec<u8>) -> Vec<u8> {
    if !bytes.contains(&IAC) {
        return bytes;
    }
    let mut out = Vec::with_capacity(bytes.len());
    for b in bytes {
        out.push(b);
        if b == IAC {
            out.push(b);
        }
    }
    out
}

#[derive(Clone, Copy, Default)]
enum Mode {
    #[default]
    Data,
    Command,
    Option(u8),
    Sub,
    SubCommand,
}

#[derive(Default)]
struct Decoder {
    mode: Mode,
    after_cr: bool,
}

impl Decoder {
    fn feed(&mut self, input: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let mut data = Vec::new();
        let mut replies = Vec::new();
        for &b in input {
            self.mode = match (self.mode, b) {
                (Mode::Data, IAC) => Mode::Command,
                (Mode::Data, _) | (Mode::Command, IAC) => {
                    // CR LF and CR NUL can span TCP packets or Telnet options.
                    if !(self.after_cr && matches!(b, b'\n' | 0)) {
                        data.push(b);
                    }
                    self.after_cr = b == b'\r';
                    Mode::Data
                }
                (Mode::Command, WILL | DO | WONT | DONT) => Mode::Option(b),
                (Mode::Command, 250) => Mode::Sub,
                (Mode::Command, _) => Mode::Data,
                (Mode::Option(cmd), _) => {
                    if cmd == WILL && !matches!(b, BINARY | SGA) {
                        replies.extend([IAC, DONT, b]);
                    }
                    if cmd == DO && !matches!(b, BINARY | ECHO | SGA) {
                        replies.extend([IAC, WONT, b]);
                    }
                    Mode::Data
                }
                (Mode::Sub, IAC) => Mode::SubCommand,
                (Mode::SubCommand, 240) => Mode::Data,
                (Mode::Sub | Mode::SubCommand, _) => Mode::Sub,
            }
        }
        (data, replies)
    }
}

#[test]
fn split_telnet_controls_do_not_leak_into_serial_input() {
    let mut decoder = Decoder::default();
    assert_eq!(decoder.feed(b"\n\0serial\r\xff").0, b"\n\0serial\r");
    assert_eq!(
        decoder.feed(&[WILL, 42, 0, IAC, 250, 24, 1, IAC]),
        (vec![], vec![IAC, DONT, 42])
    );
    assert_eq!(
        decoder.feed(&[240, IAC, IAC, b'\r', b'\n', 3]).0,
        [IAC, b'\r', 3]
    );
    assert_eq!(escaped(vec![0, 255, 1]), [0, 255, 255, 1]);
}
