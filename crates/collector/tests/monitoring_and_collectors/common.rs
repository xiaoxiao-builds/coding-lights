use coding_lights_collector::worker::{BoxFuture, DatabaseReaderClient, WorkerError};
use coding_lights_engine::{Engine, EngineHandle};
use coding_lights_os_lite::process::{
    CwdObservation, ProcessEnumerator, ProcessRow, ProcessSnapshot, ProcessSnapshotCoverage,
};
use coding_lights_os_lite::reader_protocol::{ReaderRequest, ReaderResponse};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

pub(crate) struct TempDir {
    pub(crate) path: PathBuf,
}

impl TempDir {
    pub(crate) fn new(prefix: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let base = fs::canonicalize(std::env::temp_dir()).expect("canonicalize temp_dir");
        let path = base.join(format!("{prefix}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).expect("chmod temp dir");
        }
        Self { path }
    }
}

pub(crate) fn write_private_file(path: &std::path::Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    fs::write(path, bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
}

pub(crate) fn write_private_json(path: &std::path::Path, value: &Value) {
    write_private_file(path, &serde_json::to_vec(value).unwrap());
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub(crate) struct MockProcessEnumerator {
    pub(crate) snapshot: Mutex<ProcessSnapshot>,
    pub(crate) cwd_map: Mutex<BTreeMap<u32, CwdObservation>>,
}

impl MockProcessEnumerator {
    pub(crate) fn complete(rows: Vec<ProcessRow>) -> Self {
        Self {
            snapshot: Mutex::new(ProcessSnapshot {
                collected_at_ms: 0,
                completed_at_ms: 0,
                coverage: ProcessSnapshotCoverage::Complete,
                rows,
            }),
            cwd_map: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn partial(rows: Vec<ProcessRow>) -> Self {
        Self {
            snapshot: Mutex::new(ProcessSnapshot {
                collected_at_ms: 0,
                completed_at_ms: 0,
                coverage: ProcessSnapshotCoverage::Partial,
                rows,
            }),
            cwd_map: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn set_cwd(&self, pid: u32, obs: CwdObservation) {
        self.cwd_map.lock().unwrap().insert(pid, obs);
    }
}

impl ProcessEnumerator for MockProcessEnumerator {
    fn enumerate_snapshot(&self, now_ms: i64) -> ProcessSnapshot {
        let mut s = self.snapshot.lock().unwrap().clone();
        s.collected_at_ms = now_ms;
        s.completed_at_ms = now_ms;
        s
    }

    fn observe_cwd(&self, row: &ProcessRow) -> CwdObservation {
        self.cwd_map
            .lock()
            .unwrap()
            .get(&row.pid)
            .cloned()
            .unwrap_or(CwdObservation::WindowsCwdUnavailable)
    }

    fn is_pid_alive(&self, pid: u32) -> bool {
        self.snapshot
            .lock()
            .unwrap()
            .rows
            .iter()
            .any(|r| r.pid == pid && !r.is_zombie_or_exiting())
    }
}

pub(crate) struct MockReaderClient {
    pub(crate) handler:
        Arc<dyn Fn(ReaderRequest) -> Result<ReaderResponse, WorkerError> + Send + Sync>,
}

impl DatabaseReaderClient for MockReaderClient {
    fn execute<'a>(
        &'a self,
        _scope: &'static str,
        request: ReaderRequest,
        _timeout: Duration,
        _cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>> {
        let res = (self.handler)(request);
        Box::pin(async move { res })
    }
}

pub(crate) fn make_manual_engine(start_ms: i64) -> (Arc<EngineHandle>, Arc<AtomicI64>) {
    let clock = Arc::new(AtomicI64::new(start_ms));
    let clock_clone = clock.clone();
    let handle = EngineHandle::from_engine(
        Engine::new(start_ms),
        Arc::new(move || clock_clone.load(Ordering::SeqCst)),
    );
    (handle, clock)
}

pub(crate) fn make_engine(start_ms: i64) -> (Arc<EngineHandle>, Arc<AtomicI64>) {
    let clock = Arc::new(AtomicI64::new(start_ms));
    let c = clock.clone();
    let engine = Engine::with_seed("engine-collector-test", [0x5au8; 32], start_ms);
    let handle = EngineHandle::from_engine(engine, Arc::new(move || c.load(Ordering::SeqCst)));
    (handle, clock)
}
