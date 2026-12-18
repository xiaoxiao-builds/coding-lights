use std::io;
use std::path::Path;
use std::time::Instant;

#[cfg(target_os = "macos")]
pub fn send(support: &Path, deadline: Instant) -> io::Result<()> {
    use std::fs;
    use std::io::Write;
    use std::net::Shutdown;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    use std::os::unix::net::UnixStream;

    type SocketIdentity = (u64, u64, u32, i64, i64);

    fn snapshot(support: &Path) -> io::Result<[SocketIdentity; 3]> {
        let directory = support.join("grok-wake-v2");
        let dir = fs::symlink_metadata(&directory)?;
        let socket = fs::symlink_metadata(directory.join("w.sock"))?;
        let alias = fs::symlink_metadata(directory.join("b.sock"))?;
        let uid = unsafe { libc::geteuid() };
        if !dir.is_dir() || dir.uid() != uid || dir.mode() & 0o7777 != 0o700
            || socket.dev() != alias.dev() || socket.ino() != alias.ino()
            || [&socket, &alias].iter().any(|value| {
                !value.file_type().is_socket() || value.uid() != uid
                    || value.mode() & 0o7777 != 0o600 || value.nlink() != 2
            })
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok([dir, socket, alias].map(|value| {
            (value.dev(), value.ino(), value.mode(), value.ctime(), value.ctime_nsec())
        }))
    }

    let socket_path = support.join("grok-wake-v2/w.sock");
    let bytes = socket_path.as_os_str().as_bytes();
    if bytes.len() > 102 || bytes.contains(&0) { return Err(io::ErrorKind::InvalidInput.into()) }
    let identity = snapshot(support)?;
    // The ABI socket struct accepts zero-filled sun_path with an explicit NUL and length.
    let mut address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    address.sun_family = libc::AF_UNIX as libc::sa_family_t;
    let length = std::mem::offset_of!(libc::sockaddr_un, sun_path) + bytes.len() + 1;
    address.sun_len = length as u8;
    for (target, byte) in address.sun_path.iter_mut().zip(bytes) {
        *target = *byte as libc::c_char;
    }

    let descriptor = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if descriptor < 0 { return Err(io::Error::last_os_error()) }
    let mut stream = unsafe { UnixStream::from_raw_fd(descriptor) };
    if unsafe { libc::fcntl(stream.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    stream.set_nonblocking(true)?;
    let connected = unsafe {
        libc::connect(stream.as_raw_fd(), (&address as *const libc::sockaddr_un).cast(), length as libc::socklen_t)
    };
    if connected < 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::EINPROGRESS) { return Err(error) }
        let millis = deadline.checked_duration_since(Instant::now()).ok_or(io::ErrorKind::TimedOut)?
            .as_millis().clamp(1, 250) as libc::c_int;
        let mut poll = libc::pollfd { fd: stream.as_raw_fd(), events: libc::POLLOUT, revents: 0 };
        if unsafe { libc::poll(&mut poll, 1, millis) } != 1 || poll.revents & libc::POLLOUT == 0 {
            return Err(io::ErrorKind::TimedOut.into());
        }
        if let Some(error) = stream.take_error()? { return Err(error) }
    }
    let mut uid = 0;
    let mut gid = 0;
    if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } < 0
        || uid != unsafe { libc::geteuid() } || identity != snapshot(support)? || Instant::now() >= deadline
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    stream.write_all(&[0x01])?;
    stream.shutdown(Shutdown::Write)
}

#[cfg(not(target_os = "macos"))]
pub fn send(_support: &Path, _deadline: Instant) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}
