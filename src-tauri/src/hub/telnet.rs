use super::{
    ErrorCode::{PortDisconnected, PortNotOpen, PortSuspended, ServiceStopping},
    Port, Request,
};
use serde_json::json;
use std::{io, net::Ipv4Addr, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::Instant,
};
use uuid::Uuid;

const IAC: u8 = 255;
const DO: u8 = 253;
const DONT: u8 = 254;
const WILL: u8 = 251;
const WONT: u8 = 252;
const BINARY: u8 = 0;
const ECHO: u8 = 1;
const SGA: u8 = 3;
const BREAK: u8 = 243;
const HTTP: [&[u8]; 10] = [
    b"GET ",
    b"POST ",
    b"PUT ",
    b"DELETE ",
    b"HEAD ",
    b"OPTIONS ",
    b"PATCH ",
    b"CONNECT ",
    b"TRACE ",
    b"PRI * HTTP/",
];

#[derive(Default)]
struct CrossProtocolGuard {
    pending: Vec<u8>,
    deadline: Option<Instant>,
    approved: bool,
}
impl CrossProtocolGuard {
    fn release(&mut self) -> Vec<u8> {
        self.approved = true;
        self.deadline = None;
        std::mem::take(&mut self.pending)
    }
    fn feed(&mut self, mut bytes: Vec<u8>) -> Option<Vec<u8>> {
        if self.approved || bytes.is_empty() {
            return Some(bytes);
        }
        self.deadline
            .get_or_insert_with(|| Instant::now() + Duration::from_millis(150));
        for (i, &b) in bytes.iter().enumerate() {
            self.pending.push(b);
            if HTTP.contains(&self.pending.as_slice()) {
                return None;
            }
            if self.pending.len() == 16 || !HTTP.iter().any(|p| p.starts_with(&self.pending)) {
                let mut data = self.release();
                data.extend_from_slice(&bytes[i + 1..]);
                return Some(data);
            }
        }
        bytes.clear();
        Some(bytes)
    }
}

pub(super) fn bind(preferred: u16) -> io::Result<TcpListener> {
    let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, preferred))
        .or_else(|_| std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)))?;
    listener.set_nonblocking(true)?;
    TcpListener::from_std(listener)
}

pub(super) fn serve(
    port: Arc<Port>,
    listener: TcpListener,
    raw: bool,
    read_only: bool,
    guard: bool,
) {
    tokio::spawn(async move {
        loop {
            let socket = tokio::select! {
                _=port.stopped.cancelled()=>break,
                res=listener.accept()=>match res{
                    Ok((socket,_))=>socket,
                    Err(_)=>{tokio::time::sleep(Duration::from_millis(100)).await;continue;}
                }
            };
            let Ok(permit) = port.sessions.terminals.clone().try_acquire_owned() else {
                continue;
            };
            let Ok(peer) = socket.peer_addr() else {
                continue;
            };
            let role = if raw { "raw_tcp" } else { "telnet" };
            let id = format!("{role}:{}", Uuid::new_v4().simple());
            let stop = port.stopped.child_token();
            let info = json!({"id":id,"role":role,"name":peer.to_string(),"address":peer.to_string(),"connected_at_ms":super::now()});
            let Ok(cursor) = port.add_client(&id, info, stop.clone(), raw) else {
                continue;
            };
            let port = port.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let request = Request {
                    owner: id,
                    id: 0,
                    cancel: stop.clone(),
                    received: Default::default(),
                };
                let _ = session(&port, &request, socket, cursor, raw, read_only, guard).await;
                port.leave(&request.owner);
            });
        }
    });
}
async fn session(
    port: &Arc<Port>,
    req: &Request,
    mut socket: TcpStream,
    mut cursor: u64,
    raw: bool,
    read_only: bool,
    enabled: bool,
) -> io::Result<()> {
    socket.set_nodelay(true)?;
    if !raw {
        socket
            .write_all(&[
                IAC, WILL, ECHO, IAC, WILL, SGA, IAC, DO, SGA, IAC, WILL, BINARY, IAC, DO, BINARY,
            ])
            .await?;
    }
    let peer = socket.peer_addr()?.to_string();
    let mut decoder = Decoder::default();
    let mut guard = CrossProtocolGuard {
        approved: !enabled,
        ..Default::default()
    };
    let mut input = [0; 4096];
    loop {
        let mut breaks = Vec::new();
        let deadline = guard.deadline;
        let payload = tokio::select! {
            _=req.cancel.cancelled()=>break,
            _=async {if let Some(t)=deadline{tokio::time::sleep_until(t).await;}},if deadline.is_some()=>guard.release(),
            data=port.terminal_read(cursor,req)=>{
                let Ok(chunk)=data else{break;};
                cursor=chunk.next;
                if !chunk.bytes.is_empty(){
                    let bytes=if raw{chunk.bytes}else{escaped(chunk.bytes)};
                    tokio::time::timeout(Duration::from_secs(5),socket.write_all(&bytes)).await.map_err(io::Error::other)??;
                }
                if !chunk.connected && !chunk.more{break;}
                continue;
            }
            n=socket.read(&mut input)=>{
                let n=n?;
                if n==0{break;}
                let data=if raw{input[..n].to_vec()}else{
                    let (data,replies)=decoder.feed(&input[..n]);
                    if !replies.is_empty(){socket.write_all(&replies).await?;}
                    breaks=std::mem::take(&mut decoder.breaks);
                    data
                };
                let count=guard.pending.len();
                let Some(data)=guard.feed(data) else{port.reject(&peer,raw);break;};
                for i in &mut breaks{*i=(*i+count).min(data.len());}
                data
            }
        };
        if read_only {
            continue;
        }
        let mut from = 0;
        let mut error = None;
        for (index, to) in breaks.iter().copied().chain([payload.len()]).enumerate() {
            if to > from {
                if let Err(e) = port
                    .write(req, "send_bytes", payload[from..to].to_vec(), None)
                    .await
                {
                    error = Some(e);
                    break;
                }
            }
            if index < breaks.len() {
                if let Err(e) = port.send_break(req, 250).await {
                    error = Some(e);
                    break;
                }
            }
            from = to;
        }
        if let Some(e) = error {
            if e.code == PortSuspended {
                continue;
            }
            if raw {
                break;
            }
            socket
                .write_all(format!("\r\n[hub] {e}\r\n").as_bytes())
                .await?;
            if matches!(e.code, PortNotOpen | PortDisconnected | ServiceStopping) {
                break;
            }
        }
    }
    Ok(())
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
    client_binary: bool,
    breaks: Vec<usize>,
}
impl Decoder {
    fn feed(&mut self, input: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let mut data = Vec::new();
        let mut replies = Vec::new();
        for &b in input {
            self.mode = match (self.mode, b) {
                (Mode::Data, IAC) => Mode::Command,
                (Mode::Data, _) | (Mode::Command, IAC) => {
                    if self.client_binary || !(self.after_cr && matches!(b, b'\n' | 0)) {
                        data.push(b);
                    }
                    self.after_cr = b == b'\r' && !self.client_binary;
                    Mode::Data
                }
                (Mode::Command, WILL | DO | WONT | DONT) => Mode::Option(b),
                (Mode::Command, 250) => Mode::Sub,
                (Mode::Command, BREAK) => {
                    self.breaks.push(data.len());
                    Mode::Data
                }
                (Mode::Command, _) => Mode::Data,
                (Mode::Option(cmd), _) => {
                    if b == BINARY && matches!(cmd, WILL | WONT) {
                        self.client_binary = cmd == WILL;
                        self.after_cr = false;
                    }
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
fn http_prefixes_never_reach_serial() {
    for method in HTTP {
        let mut guard = CrossProtocolGuard::default();
        for &b in &method[..method.len() - 1] {
            assert_eq!(guard.feed(vec![b]), Some(vec![]));
        }
        assert!(guard.feed(vec![*method.last().unwrap()]).is_none());
    }
    let mut g = CrossProtocolGuard::default();
    assert!(g.feed(b"G".to_vec()).unwrap().is_empty());
    assert_eq!(g.feed(b"IT".to_vec()).unwrap(), b"GIT");
}

#[test]
fn split_controls_binary_and_break() {
    let mut d = Decoder::default();
    assert_eq!(d.feed(b"\n\0serial\r\xff").0, b"\n\0serial\r");
    assert_eq!(
        d.feed(&[WILL, 42, 0, IAC, 250, 24, 1, IAC]),
        (vec![], vec![IAC, DONT, 42])
    );
    assert_eq!(d.feed(&[240, IAC, IAC, b'\r', b'\n', 3]).0, [IAC, b'\r', 3]);
    d.feed(&[IAC, DO, BINARY, IAC, WILL, BINARY]);
    assert_eq!(d.feed(b"\r\n\r\0\xff\xff\xff\xf3").0, b"\r\n\r\0\xff");
    assert_eq!(d.breaks, [5]);
    d.feed(&[IAC, WONT, BINARY]);
    assert_eq!(d.feed(b"\r\n").0, b"\r");
    assert_eq!(escaped(vec![0, 255, 1]), [0, 255, 255, 1]);
}
