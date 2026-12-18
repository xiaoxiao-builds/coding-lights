use super::OFFICIAL_DESKTOP_BUNDLE_ID;
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};

const SOURCE_DESKTOP_BUNDLE_ID: &str = "dev.coding-lights.source";
const SOURCE_DESKTOP_SINGLETON_PORT: u16 = 47_831;
const OFFICIAL_DESKTOP_SINGLETON_PORT: u16 = 47_832;

pub(super) struct DesktopSingletonGuard {
    _socket: UdpSocket,
}

fn desktop_singleton_addr(bundle_id: &str) -> Result<SocketAddrV4, &'static str> {
    let port = match bundle_id {
        SOURCE_DESKTOP_BUNDLE_ID => SOURCE_DESKTOP_SINGLETON_PORT,
        OFFICIAL_DESKTOP_BUNDLE_ID => OFFICIAL_DESKTOP_SINGLETON_PORT,
        _ => return Err("desktop bundle identifier has no singleton namespace"),
    };
    Ok(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
}

pub(super) fn acquire(bundle_id: &str) -> Result<Option<DesktopSingletonGuard>, String> {
    let addr = desktop_singleton_addr(bundle_id).map_err(str::to_string)?;
    acquire_at(addr)
}

pub(super) fn acquire_at(addr: SocketAddrV4) -> Result<Option<DesktopSingletonGuard>, String> {
    match UdpSocket::bind(addr) {
        Ok(socket) => Ok(Some(DesktopSingletonGuard { _socket: socket })),
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => Ok(None),
        Err(error) => Err(format!(
            "desktop singleton kernel lease at {addr} could not be acquired: {error}"
        )),
    }
}

#[cfg(test)]
mod desktop_singleton_tests {
    use super::{acquire, acquire_at, desktop_singleton_addr};
    use std::{
        net::{Ipv4Addr, SocketAddr, UdpSocket},
        sync::{mpsc, Arc, Barrier},
        thread,
    };

    #[test]
    fn source_and_official_identities_have_distinct_singleton_endpoints() {
        let endpoint = |config: &str| {
            let value: serde_json::Value = serde_json::from_str(config).unwrap();
            desktop_singleton_addr(value["identifier"].as_str().unwrap()).unwrap()
        };
        let source = endpoint(include_str!("../tauri.conf.json"));
        let official = endpoint(include_str!("../tauri.official.conf.json"));

        assert_ne!(source, official);
        assert_eq!(*source.ip(), Ipv4Addr::LOCALHOST);
        assert_eq!(*official.ip(), Ipv4Addr::LOCALHOST);
        assert!(acquire("invalid.identity").is_err());
    }

    #[test]
    fn concurrent_cold_starts_allow_exactly_one_singleton_owner() {
        const CONTENDERS: usize = 12;
        let probe = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = match probe.local_addr().unwrap() {
            SocketAddr::V4(addr) => addr,
            SocketAddr::V6(_) => unreachable!("fixture binds IPv4 loopback"),
        };
        drop(probe);
        let start = Arc::new(Barrier::new(CONTENDERS + 1));
        let release = Arc::new(Barrier::new(CONTENDERS + 1));
        let (result_tx, result_rx) = mpsc::channel();
        let handles = (0..CONTENDERS)
            .map(|_| {
                let start = Arc::clone(&start);
                let release = Arc::clone(&release);
                let result_tx = result_tx.clone();
                thread::spawn(move || {
                    start.wait();
                    let guard = acquire_at(addr).unwrap();
                    result_tx.send(guard.is_some()).unwrap();
                    release.wait();
                    drop(guard);
                })
            })
            .collect::<Vec<_>>();
        drop(result_tx);

        start.wait();
        let acquired = (0..CONTENDERS)
            .map(|_| result_rx.recv().unwrap())
            .filter(|acquired| *acquired)
            .count();
        assert_eq!(acquired, 1);

        release.wait();
        for handle in handles {
            handle.join().unwrap();
        }

        let reacquired = acquire_at(addr).unwrap();
        assert!(
            reacquired.is_some(),
            "dropping the owner must release the kernel registration"
        );
    }
}
