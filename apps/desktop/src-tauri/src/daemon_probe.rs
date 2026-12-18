// Desktop probes read only the authenticated loopback daemon. Process
// supervision is separate so an externally started Windows daemon works too.
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    time::{Duration, Instant},
};

pub(super) fn loopback_json(token_path: &std::path::Path, port: u16, path: &str) -> Option<serde_json::Value> {
    let token = super::daemon_access::read_daemon_access_token_file(token_path).ok()?;
    let timeout = Duration::from_millis(750);
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut socket = TcpStream::connect_timeout(&addr, timeout).ok()?;
    socket.set_write_timeout(Some(timeout)).ok()?;
    write!(socket, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").ok()?;
    let deadline = Instant::now() + timeout;
    let mut response = Vec::new();
    let mut block = [0; 1024];
    loop {
        socket.set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?)).ok()?;
        let n = socket.read(&mut block).ok()?;
        if n == 0 { break; }
        if response.len() + n > 8192 { return None; }
        response.extend_from_slice(&block[..n]);
    }
    let (header, body) = std::str::from_utf8(&response).ok()?.split_once("\r\n\r\n")?;
    if !header.starts_with("HTTP/1.1 200 ") { return None; }
    serde_json::from_str(body).ok()
}

#[cfg(target_os = "macos")]
pub(super) fn post_loopback_json(token_path: &std::path::Path, port: u16, path: &str, payload: &str) -> bool {
    let Ok(token) = super::daemon_access::read_daemon_access_token_file(token_path) else { return false; };
    let timeout = Duration::from_millis(750);
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let Ok(mut socket) = TcpStream::connect_timeout(&addr, timeout) else { return false; };
    if socket.set_write_timeout(Some(timeout)).is_err() || socket.set_read_timeout(Some(timeout)).is_err() {
        return false;
    }
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len(),
    );
    if socket.write_all(request.as_bytes()).is_err() { return false; }
    let mut response = [0u8; 64];
    socket.read(&mut response).ok().is_some_and(|n| response[..n].starts_with(b"HTTP/1.1 200 "))
}

#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ActivitySummary {
    pub(super) has_pending_attention: bool,
    pub(super) all_green_running: bool,
    pub(super) has_active_tool: bool,
}

pub(super) fn activity_summary(official: bool) -> Option<ActivitySummary> {
    let value = loopback_json(&super::daemon_access::daemon_access_token_path().ok()?, daemon_port(official), "/activity-summary")?;
    serde_json::from_value(value).ok()
}

pub(super) fn daemon_port(official: bool) -> u16 { if official { 8765 } else { 18765 } }
