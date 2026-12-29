use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
use std::time::{Duration, Instant};

const MAX_HEAD_BYTES: usize = 16 * 1024;

pub struct HttpReply {
    pub status: u16,
    pub body: Vec<u8>,
}

/// Lightweight synchronous loopback-only HTTP/1.1 client (zero Tokio, zero Reqwest, zero redirects).
pub fn loopback_request(
    method: &str,
    port: u16,
    path: &str,
    token: &str,
    body: Option<&[u8]>,
    timeout: Duration,
    max_response_bytes: usize,
) -> io::Result<HttpReply> {
    if port == 0 {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    let deadline = Instant::now() + timeout;
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into();
    let mut stream = TcpStream::connect_timeout(&addr, remaining(deadline)?)?;
    stream.set_nodelay(true)?;

    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n"
    );
    if let Some(payload) = body {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        ));
        let mut wire = req.into_bytes();
        wire.extend_from_slice(payload);
        write_all_deadline(&mut stream, &wire, deadline)?;
    } else {
        req.push_str("\r\n");
        write_all_deadline(&mut stream, req.as_bytes(), deadline)?;
    }

    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    let (header_end, status, content_length) = loop {
        let n = read_deadline(&mut stream, &mut chunk, deadline)?;
        if n == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        raw.extend_from_slice(&chunk[..n]);
        if raw.len() > MAX_HEAD_BYTES + max_response_bytes {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut parsed = httparse::Response::new(&mut headers);
        match parsed
            .parse(&raw)
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?
        {
            httparse::Status::Partial if raw.len() < MAX_HEAD_BYTES => continue,
            httparse::Status::Complete(end) if end <= MAX_HEAD_BYTES => {
                let code = parsed.code.ok_or(io::ErrorKind::InvalidData)?;
                let mut cl: Option<usize> = None;
                for h in parsed.headers {
                    if h.name.eq_ignore_ascii_case("transfer-encoding") {
                        return Err(io::Error::from(io::ErrorKind::InvalidData));
                    }
                    if h.name.eq_ignore_ascii_case("content-length") {
                        let s = std::str::from_utf8(h.value)
                            .map_err(|_| io::ErrorKind::InvalidData)?
                            .trim();
                        let len: usize = s.parse().map_err(|_| io::ErrorKind::InvalidData)?;
                        if len > max_response_bytes {
                            return Err(io::Error::from(io::ErrorKind::InvalidData));
                        }
                        cl = Some(len);
                    }
                }
                break (end, code, cl);
            }
            _ => return Err(io::Error::from(io::ErrorKind::InvalidData)),
        }
    };

    let mut body_out = raw.split_off(header_end);
    if let Some(expected) = content_length {
        if body_out.len() > expected {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        while body_out.len() < expected {
            let need = (expected - body_out.len()).min(chunk.len());
            let n = read_deadline(&mut stream, &mut chunk[..need], deadline)?;
            if n == 0 {
                return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
            }
            body_out.extend_from_slice(&chunk[..n]);
        }
    } else {
        loop {
            let n = read_deadline(&mut stream, &mut chunk, deadline)?;
            if n == 0 {
                break;
            }
            if body_out.len() + n > max_response_bytes {
                return Err(io::Error::from(io::ErrorKind::InvalidData));
            }
            body_out.extend_from_slice(&chunk[..n]);
        }
    }

    Ok(HttpReply {
        status,
        body: body_out,
    })
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| io::Error::from(io::ErrorKind::TimedOut))
}

fn write_all_deadline(stream: &mut TcpStream, mut bytes: &[u8], deadline: Instant) -> io::Result<()> {
    while !bytes.is_empty() {
        stream.set_write_timeout(Some(remaining(deadline)?))?;
        match stream.write(bytes) {
            Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero)),
            Ok(n) => bytes = &bytes[n..],
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn read_deadline(stream: &mut TcpStream, buf: &mut [u8], deadline: Instant) -> io::Result<usize> {
    loop {
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        match stream.read(buf) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            other => return other,
        }
    }
}
