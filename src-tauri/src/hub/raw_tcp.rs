use super::{telnet, Port};
use std::sync::Arc;
use tokio::net::TcpListener;

pub(super) fn serve(port: Arc<Port>, listener: TcpListener, guard: bool) {
    telnet::serve(port, listener, true, false, guard);
}
