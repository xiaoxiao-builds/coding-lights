use std::io;
#[cfg(not(unix))]
use std::io::Read;
use std::time::Instant;

const LIMIT: usize = 64 * 1024;

pub fn read(deadline: Instant) -> io::Result<Vec<u8>> {
    read_bounded(deadline, LIMIT)
}

pub fn read_bounded(deadline: Instant, limit: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    consume(deadline, limit, |chunk| bytes.extend_from_slice(chunk))?;
    Ok(bytes)
}

pub fn discard(deadline: Instant) -> io::Result<()> {
    consume(deadline, LIMIT, |_| ())
}

#[cfg(unix)]
fn consume(deadline: Instant, limit: usize, mut on_chunk: impl FnMut(&[u8])) -> io::Result<()> {
    let mut buffer = [0; 4096];
    let mut total = 0;
    loop {
        let millis = deadline.checked_duration_since(Instant::now())
            .ok_or(io::ErrorKind::TimedOut)?.as_millis().max(1) as libc::c_int;
        let mut poll = libc::pollfd { fd: libc::STDIN_FILENO, events: libc::POLLIN, revents: 0 };
        // The hook has one reader, so no other consumer can drain the ready pipe.
        match unsafe { libc::poll(&mut poll, 1, millis) } {
            0 => return Err(io::ErrorKind::TimedOut.into()),
            result if result < 0 => {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted { continue }
                return Err(error);
            }
            _ => {}
        }
        // Read the descriptor directly. StdinLock can prefetch beyond the readiness check.
        let count = unsafe { libc::read(libc::STDIN_FILENO, buffer.as_mut_ptr().cast(), buffer.len()) };
        if count < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted { continue }
            return Err(error);
        }
        let count = count as usize;
        if count == 0 { return Ok(()) }
        total += count;
        if total > limit { return Err(io::ErrorKind::InvalidData.into()) }
        on_chunk(&buffer[..count]);
    }
}

#[cfg(not(unix))]
fn consume(deadline: Instant, limit: usize, mut on_chunk: impl FnMut(&[u8])) -> io::Result<()> {
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = io::stdin().take(limit as u64 + 1).read_to_end(&mut bytes).map(|_| bytes);
        let _ = send.send(result);
    });
    let remaining = deadline.checked_duration_since(Instant::now()).ok_or(io::ErrorKind::TimedOut)?;
    let bytes = receive.recv_timeout(remaining).map_err(|_| io::ErrorKind::TimedOut)??;
    if bytes.len() > limit { return Err(io::ErrorKind::InvalidData.into()) }
    on_chunk(&bytes);
    Ok(())
}

pub use coding_lights_native_helper::strict_json_object as json;

use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use std::{collections::HashSet, fmt};

// Discard values while still enforcing JSON structure and unique keys at every depth.
pub(crate) struct SkipJson;

impl<'de> DeserializeSeed<'de> for SkipJson {
    type Value = ();
    fn deserialize<D: de::Deserializer<'de>>(self, decoder: D) -> Result<(), D::Error> {
        decoder.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for SkipJson {
    type Value = ();
    fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("JSON")
    }
    fn visit_bool<E: de::Error>(self, _: bool) -> Result<(), E> { Ok(()) }
    fn visit_i64<E: de::Error>(self, _: i64) -> Result<(), E> { Ok(()) }
    fn visit_u64<E: de::Error>(self, _: u64) -> Result<(), E> { Ok(()) }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<(), E> { Ok(()) }
    fn visit_str<E: de::Error>(self, _: &str) -> Result<(), E> { Ok(()) }
    fn visit_unit<E: de::Error>(self) -> Result<(), E> { Ok(()) }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while seq.next_element_seed(SkipJson)?.is_some() {}
        Ok(())
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let mut keys = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            unique(&mut keys, key)?;
            map.next_value_seed(SkipJson)?;
        }
        Ok(())
    }
}

pub(crate) fn unique<E: de::Error>(keys: &mut HashSet<String>, key: String) -> Result<(), E> {
    if !keys.insert(key) { return Err(E::custom("duplicate key")); }
    Ok(())
}
