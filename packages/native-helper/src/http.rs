use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
use std::time::{Duration, Instant};

const HEAD_LIMIT: usize = 16 * 1024;
const BODY_LIMIT: usize = 1024 * 1024;

pub enum Request<'a> {
    Receipt(&'a str, &'static str),
    Event(Option<&'a str>),
    Delegation,
    Quota,
    QuotaAccess(bool),
}

pub struct Response {
    pub status: u16,
    pub reusable: bool,
}

impl Response {
    pub fn accepted(&self) -> bool { (200..300).contains(&self.status) }
}

pub struct Connection {
    stream: TcpStream,
    port: u16,
    token: String,
}

impl Connection {
    pub fn open(port: u16, token: &str, deadline: Instant) -> io::Result<Self> {
        let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into();
        let stream = TcpStream::connect_timeout(&address, remaining(deadline)?)?;
        stream.set_nodelay(true)?;
        Ok(Self { stream, port, token: token.to_owned() })
    }

    pub fn request(&mut self, request: Request<'_>, body: &[u8], deadline: Instant) -> io::Result<Response> {
        let (line, metadata, head) = match request {
            Request::Receipt(attempt, phase) => (
                "HEAD /projects HTTP/1.1", format!("x-coding-lights-grok-build-hook-receipt: {attempt}:{phase}\r\n"), true,
            ),
            Request::QuotaAccess(claude) => (if claude {
                "HEAD /quota/claude-code HTTP/1.1"
            } else { "HEAD /quota/antigravity HTTP/1.1" }, String::new(), true),
            Request::Delegation => ("POST /delegation HTTP/1.1", format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len()), false),
            Request::Quota => ("POST /quota HTTP/1.1", format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len()), false),
            Request::Event(attempt) => {
                let mut metadata = format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len());
                if let Some(attempt) = attempt {
                    metadata.push_str(&format!("x-coding-lights-grok-build-hook-attempt: {attempt}\r\n"));
                }
                ("POST /event HTTP/1.1", metadata, false)
            }
        };
        let headers = format!(
            "{line}\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nConnection: keep-alive\r\n{metadata}\r\n",
            self.port, self.token
        );
        if head {
            self.write_with_deadline(headers.as_bytes(), deadline)?;
        } else {
            let mut packet = headers.into_bytes();
            packet.extend_from_slice(body);
            self.write_with_deadline(&packet, deadline)?;
        }
        self.read_response(head, deadline)
    }

    fn write_with_deadline(&mut self, mut bytes: &[u8], deadline: Instant) -> io::Result<()> {
        while !bytes.is_empty() {
            self.stream.set_write_timeout(Some(remaining(deadline)?))?;
            match self.stream.write(bytes) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(count) => bytes = &bytes[count..],
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn read_response(&mut self, head: bool, deadline: Instant) -> io::Result<Response> {
        let mut prefix = Vec::new();
        let mut buffer = [0; 4096];
        let (header_end, body_length, response) = loop {
            let count = self.read_with_deadline(&mut buffer, deadline)?;
            prefix.extend_from_slice(&buffer[..count]);
            let mut headers = [httparse::EMPTY_HEADER; 64];
            let mut parsed = httparse::Response::new(&mut headers);
            let header_end = match parsed.parse(&prefix).map_err(|_| io::ErrorKind::InvalidData)? {
                httparse::Status::Partial if prefix.len() < HEAD_LIMIT => continue,
                httparse::Status::Complete(length) if length <= HEAD_LIMIT => length,
                _ => return Err(io::ErrorKind::InvalidData.into()),
            };
            let status = parsed.code.filter(|code| (200..=599).contains(code)).ok_or(io::ErrorKind::InvalidData)?;
            let mut reusable = parsed.version == Some(1);
            let mut content_length = None;
            for field in parsed.headers {
                if field.name.eq_ignore_ascii_case("connection") {
                    let connection = std::str::from_utf8(field.value).map_err(|_| io::ErrorKind::InvalidData)?;
                    if connection.split(',').any(|part| part.trim().eq_ignore_ascii_case("close")) {
                        reusable = false;
                    }
                }
                if field.name.eq_ignore_ascii_case("transfer-encoding") {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if field.name.eq_ignore_ascii_case("content-length") {
                    if content_length.is_some() {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    content_length = Some(parse_length(field.value)?);
                }
            }
            let body_length = if head || status == 204 || status == 304 {
                0
            } else {
                content_length.filter(|length| *length <= BODY_LIMIT).ok_or(io::ErrorKind::InvalidData)?
            };
            break (header_end, body_length, Response { status, reusable });
        };
        let mut left = body_length.checked_sub(prefix.len() - header_end).ok_or(io::ErrorKind::InvalidData)?;
        while left > 0 {
            let bound = left.min(buffer.len());
            left -= self.read_with_deadline(&mut buffer[..bound], deadline)?;
        }
        Ok(response)
    }

    fn read_with_deadline(&mut self, buffer: &mut [u8], deadline: Instant) -> io::Result<usize> {
        loop {
            self.stream.set_read_timeout(Some(remaining(deadline)?))?;
            match self.stream.read(buffer) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                result => return result,
            }
        }
    }
}

fn parse_length(value: &[u8]) -> io::Result<usize> {
    let value = std::str::from_utf8(value).map_err(|_| io::ErrorKind::InvalidData)?.trim();
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    value.parse::<usize>().ok()
        .ok_or_else(|| io::ErrorKind::InvalidData.into())
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline.checked_duration_since(Instant::now()).filter(|duration| !duration.is_zero())
        .ok_or_else(|| io::ErrorKind::TimedOut.into())
}
