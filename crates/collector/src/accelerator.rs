use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Notify;

pub const MAX_WATCHED_FILES: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcceleratorHealth {
    Active,
    Unavailable,
    Idle,
}

/// Native OS file watcher accelerator (`notify` -> FSEvents on macOS / ReadDirectoryChangesW on Windows).
/// Strictly classified as an Accelerator: ANY initialization or runtime failure
/// degrades cleanly to polling and NEVER turns the global light red!
pub struct FileWatchAccelerator {
    watcher: Option<RecommendedWatcher>,
    watched: BTreeSet<PathBuf>,
    health: AcceleratorHealth,
}

impl FileWatchAccelerator {
    pub fn new(wake: Arc<Notify>) -> Self {
        Self::with_on_event(move || wake.notify_one())
    }

    pub fn with_on_event(on_event: impl Fn() + Send + Sync + 'static) -> Self {
        Self::with_on_event_paths(move |_| on_event())
    }

    pub fn with_on_event_paths(on_event: impl Fn(&[PathBuf]) + Send + Sync + 'static) -> Self {
        let result = RecommendedWatcher::new(
            move |event: notify::Result<Event>| {
                if let Ok(ev) = event {
                    on_event(&ev.paths);
                }
            },
            Config::default(),
        );
        match result {
            Ok(watcher) => Self {
                watcher: Some(watcher),
                watched: BTreeSet::new(),
                health: AcceleratorHealth::Idle,
            },
            Err(_) => Self {
                watcher: None,
                watched: BTreeSet::new(),
                health: AcceleratorHealth::Unavailable,
            },
        }
    }

    pub fn health(&self) -> AcceleratorHealth {
        self.health
    }

    pub fn sync_files(&mut self, files: &[PathBuf]) {
        self.sync_paths(files, &[]);
    }

    /// Synchronize watched regular files and optional non-recursive parent directories (e.g.
    /// watching `support_dir` so atomic `rename()` / `unlink()` of `runtime.json` triggers
    /// immediate consent reconciliation).
    pub fn sync_paths(&mut self, files: &[PathBuf], dirs: &[PathBuf]) {
        let Some(ref mut watcher) = self.watcher else {
            self.health = AcceleratorHealth::Unavailable;
            return;
        };
        let mut desired = BTreeSet::new();
        for path in files.iter().take(MAX_WATCHED_FILES) {
            if path.is_absolute()
                && std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
            {
                desired.insert(path.clone());
            }
        }
        for dir in dirs.iter().take(MAX_WATCHED_FILES) {
            if dir.is_absolute()
                && std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
            {
                desired.insert(dir.clone());
            }
        }
        let to_remove: Vec<PathBuf> = self.watched.difference(&desired).cloned().collect();
        for path in to_remove {
            let _ = watcher.unwatch(&path);
            self.watched.remove(&path);
        }
        let mut any_failed = false;
        for path in desired {
            if self.watched.contains(&path) {
                continue;
            }
            if watcher.watch(&path, RecursiveMode::NonRecursive).is_ok() {
                self.watched.insert(path);
            } else {
                any_failed = true;
            }
        }
        self.health = if any_failed && self.watched.is_empty() {
            AcceleratorHealth::Unavailable
        } else if self.watched.is_empty() {
            AcceleratorHealth::Idle
        } else {
            AcceleratorHealth::Active
        };
    }

    pub fn clear(&mut self) {
        if let Some(ref mut watcher) = self.watcher {
            for path in std::mem::take(&mut self.watched) {
                let _ = watcher.unwatch(&path);
            }
        }
        if self.watcher.is_some() {
            self.health = AcceleratorHealth::Idle;
        }
    }
}

/// Optional Grok Build workspace wake Unix socket accelerator (`grok-wake-v2/w.sock` + `b.sock`).
/// Failure to bind or accept records `AcceleratorHealth::Unavailable` (`wake-unavailable`) and
/// falls back to polling without ever turning core monitoring red!
pub struct GrokWakeSocketServer {
    #[cfg(target_os = "macos")]
    inner: Option<macos_wake::RunningWake>,
    health: AcceleratorHealth,
}

impl GrokWakeSocketServer {
    pub async fn start(support_dir: &Path, wake: Arc<Notify>) -> Self {
        #[cfg(target_os = "macos")]
        {
            match macos_wake::start_server(support_dir, wake).await {
                Ok(running) => Self {
                    inner: Some(running),
                    health: AcceleratorHealth::Active,
                },
                Err(_) => Self {
                    inner: None,
                    health: AcceleratorHealth::Unavailable,
                },
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (support_dir, wake);
            Self {
                health: AcceleratorHealth::Unavailable,
            }
        }
    }

    pub fn health(&self) -> AcceleratorHealth {
        self.health
    }

    pub async fn shutdown(self) {
        #[cfg(target_os = "macos")]
        if let Some(inner) = self.inner {
            inner.shutdown().await;
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_wake {
    use super::*;
    use std::fs::{self, DirBuilder};
    use std::io;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    use tokio::io::AsyncReadExt;
    use tokio::net::UnixListener;
    use tokio::sync::oneshot;

    const WAKE_BYTE: u8 = 0x01;

    pub struct RunningWake {
        w_sock: PathBuf,
        b_sock: PathBuf,
        sock_identity: (u64, u64),
        stop_tx: Option<oneshot::Sender<()>>,
        join: tokio::task::JoinHandle<()>,
    }

    impl RunningWake {
        pub async fn shutdown(mut self) {
            if let Some(tx) = self.stop_tx.take() {
                let _ = tx.send(());
            }
            let _ = self.join.await;
            // Only unlink sockets that STILL match our own created inode (never clobber a newer instance!).
            for path in [&self.w_sock, &self.b_sock] {
                if let Ok(meta) = fs::symlink_metadata(path)
                    && (meta.dev(), meta.ino()) == self.sock_identity
                {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }

    pub async fn start_server(support_dir: &Path, wake: Arc<Notify>) -> io::Result<RunningWake> {
        let dir = support_dir.join("grok-wake-v2");
        let w_sock = dir.join("w.sock");
        let b_sock = dir.join("b.sock");
        if w_sock.as_os_str().as_bytes().len() > 102 || b_sock.as_os_str().as_bytes().len() > 102 {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let uid = unsafe { libc::geteuid() };
        let parent_meta = fs::symlink_metadata(support_dir)?;
        if !parent_meta.is_dir() || parent_meta.uid() != uid || (parent_meta.mode() & 0o022) != 0 {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        match DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
        let dir_meta = fs::symlink_metadata(&dir)?;
        if !dir_meta.is_dir() || dir_meta.uid() != uid || (dir_meta.mode() & 0o7777) != 0o700 {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        // Probe if another live instance owns `w.sock` BEFORE unlinking (never hijack a live peer!).
        if std::os::unix::net::UnixStream::connect(&w_sock).is_ok() {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                "active wake server already owns endpoint",
            ));
        }
        let _ = fs::remove_file(&w_sock);
        let _ = fs::remove_file(&b_sock);
        let listener = UnixListener::bind(&b_sock)?;
        fs::set_permissions(&b_sock, fs::Permissions::from_mode(0o600))?;
        let b_meta = fs::symlink_metadata(&b_sock)?;
        let sock_identity = (b_meta.dev(), b_meta.ino());
        fs::hard_link(&b_sock, &w_sock)?;

        let (stop_tx, mut stop_rx) = oneshot::channel();
        let join = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accepted = listener.accept() => {
                        let Ok((mut stream, _)) = accepted else {
                            continue;
                        };
                        let wake_tx = wake.clone();
                        tokio::spawn(async move {
                            let mut peer_uid: libc::uid_t = 0;
                            let mut peer_gid: libc::gid_t = 0;
                            // SAFETY: getpeereid reads kernel credentials of connected Unix socket.
                            let peer_ok = unsafe {
                                libc::getpeereid(stream.as_raw_fd(), &mut peer_uid, &mut peer_gid)
                            } == 0 && peer_uid == uid;
                            if !peer_ok {
                                return;
                            }
                            let mut buf = [0u8; 2];
                            if let Ok(Ok(1)) = tokio::time::timeout(
                                std::time::Duration::from_millis(250),
                                stream.read(&mut buf),
                            )
                            .await
                                && buf[0] == WAKE_BYTE
                            {
                                wake_tx.notify_one();
                            }
                        });
                    }
                }
            }
        });

        Ok(RunningWake {
            w_sock,
            b_sock,
            sock_identity,
            stop_tx: Some(stop_tx),
            join,
        })
    }
}
