use coding_lights_os_lite::reader_protocol::{
    AntigravityAttentionRequest, AntigravityAttentionResponse, CodexGlobalStateRequest,
    CodexGlobalStateResponse, CodexStateDbRequest, CodexStateDbResponse, GrokBuildMetadataRequest,
    GrokBuildMetadataResponse, ReaderRequest, ReaderResponse, MAX_READER_RESPONSE_BYTES,
};
use coding_lights_os_lite::sqlite_snapshot::recover_stale_leases;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::watch;

pub const DEFAULT_READER_TIMEOUT: Duration = Duration::from_millis(2_500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerError {
    Timeout,
    Cancelled,
    SpawnFailed,
    KillFailed,
    ReapTimeout,
    ProtocolFailed,
    OversizedOutput,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait DatabaseReaderClient: Send + Sync {
    fn execute<'a>(
        &'a self,
        scope: &'static str,
        request: ReaderRequest,
        timeout: Duration,
        cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>>;

    fn antigravity_attention<'a>(
        &'a self,
        req: AntigravityAttentionRequest,
        timeout: Duration,
        cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'a, Result<AntigravityAttentionResponse, WorkerError>> {
        Box::pin(async move {
            match self
                .execute(
                    "antigravity",
                    ReaderRequest::AntigravityAttention(req),
                    timeout,
                    cancel,
                )
                .await?
            {
                ReaderResponse::AntigravityAttention(resp) => Ok(*resp),
                _ => Err(WorkerError::ProtocolFailed),
            }
        })
    }

    fn codex_state_db<'a>(
        &'a self,
        req: CodexStateDbRequest,
        timeout: Duration,
        cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'a, Result<CodexStateDbResponse, WorkerError>> {
        Box::pin(async move {
            match self
                .execute("codex", ReaderRequest::CodexStateDb(req), timeout, cancel)
                .await?
            {
                ReaderResponse::CodexStateDb(resp) => Ok(resp),
                _ => Err(WorkerError::ProtocolFailed),
            }
        })
    }

    fn codex_global_state<'a>(
        &'a self,
        req: CodexGlobalStateRequest,
        timeout: Duration,
        cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'a, Result<CodexGlobalStateResponse, WorkerError>> {
        Box::pin(async move {
            match self
                .execute(
                    "codex",
                    ReaderRequest::CodexGlobalState(req),
                    timeout,
                    cancel,
                )
                .await?
            {
                ReaderResponse::CodexGlobalState(resp) => Ok(resp),
                _ => Err(WorkerError::ProtocolFailed),
            }
        })
    }

    fn grok_build_metadata<'a>(
        &'a self,
        req: GrokBuildMetadataRequest,
        timeout: Duration,
        cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'a, Result<GrokBuildMetadataResponse, WorkerError>> {
        Box::pin(async move {
            match self
                .execute(
                    "grok-build",
                    ReaderRequest::GrokBuildMetadata(req),
                    timeout,
                    cancel,
                )
                .await?
            {
                ReaderResponse::GrokBuildMetadata(resp) => Ok(resp),
                _ => Err(WorkerError::ProtocolFailed),
            }
        })
    }
}

/// Spawns the isolated `database-reader` binary per call with stripped environment,
/// hard wall-clock timeout, immediate `SIGKILL` + child reap on timeout/cancellation,
/// and scoped stale snapshot lease cleanup.
#[derive(Debug, Clone)]
pub struct SubprocessDatabaseReader {
    binary_path: PathBuf,
    extra_args: Vec<String>,
}

impl SubprocessDatabaseReader {
    pub fn new(binary_path: impl Into<PathBuf>) -> Self {
        Self {
            binary_path: binary_path.into(),
            extra_args: Vec::new(),
        }
    }

    pub fn with_args(binary_path: impl Into<PathBuf>, extra_args: Vec<String>) -> Self {
        Self {
            binary_path: binary_path.into(),
            extra_args,
        }
    }

    pub fn binary_path(&self) -> &PathBuf {
        &self.binary_path
    }
}

impl DatabaseReaderClient for SubprocessDatabaseReader {
    fn execute<'a>(
        &'a self,
        scope: &'static str,
        request: ReaderRequest,
        timeout: Duration,
        mut cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>> {
        Box::pin(async move {
            if *cancel.borrow() {
                return Err(WorkerError::Cancelled);
            }
            let payload =
                serde_json::to_vec(&request).map_err(|_| WorkerError::ProtocolFailed)?;

            let mut cmd = Command::new(&self.binary_path);
            cmd.args(&self.extra_args)
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("LC_ALL", "C")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if let Ok(tmpdir) = std::env::var("TMPDIR") {
                cmd.env("TMPDIR", tmpdir);
            }
            let mut child = cmd.spawn().map_err(|_| WorkerError::SpawnFailed)?;

            let mut stdin = child.stdin.take().ok_or(WorkerError::SpawnFailed)?;
            let mut stdout = child.stdout.take().ok_or(WorkerError::SpawnFailed)?;

            let io_fut = async move {
                stdin
                    .write_all(&payload)
                    .await
                    .map_err(|_| WorkerError::ProtocolFailed)?;
                let _ = stdin.shutdown().await;
                drop(stdin);

                let mut buf = Vec::new();
                let mut limited = (&mut stdout).take((MAX_READER_RESPONSE_BYTES + 1) as u64);
                limited
                    .read_to_end(&mut buf)
                    .await
                    .map_err(|_| WorkerError::ProtocolFailed)?;
                if buf.len() > MAX_READER_RESPONSE_BYTES {
                    return Err(WorkerError::OversizedOutput);
                }
                Ok(buf)
            };

            let outcome = tokio::select! {
                res = io_fut => res,
                _ = tokio::time::sleep(timeout) => Err(WorkerError::Timeout),
                _ = wait_cancelled(&mut cancel) => Err(WorkerError::Cancelled),
            };

            match outcome {
                Ok(bytes) => {
                    let status = tokio::time::timeout(Duration::from_millis(250), child.wait())
                        .await
                        .ok()
                        .and_then(Result::ok);
                    if status.is_none_or(|s| !s.success()) {
                        let kill_res = child.start_kill();
                        let reap_res =
                            tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
                        let _ = recover_stale_leases(Some(&[scope]));
                        let reaped_ok = matches!(reap_res, Ok(Ok(_)));
                        if kill_res.is_err() && status.is_none() && !reaped_ok {
                            return Err(WorkerError::KillFailed);
                        }
                        if !reaped_ok {
                            return Err(WorkerError::ReapTimeout);
                        }
                        return Err(WorkerError::ProtocolFailed);
                    }
                    serde_json::from_slice::<ReaderResponse>(&bytes)
                        .map_err(|_| WorkerError::ProtocolFailed)
                }
                Err(err) => {
                    // Hard kill (`SIGKILL`) + bounded mandatory reap + scoped stale 0700 lease cleanup.
                    let kill_res = child.start_kill();
                    let reap_res =
                        tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
                    let _ = recover_stale_leases(Some(&[scope]));
                    let reaped_ok = matches!(reap_res, Ok(Ok(_)));
                    if kill_res.is_err() && !reaped_ok {
                        return Err(WorkerError::KillFailed);
                    }
                    if !reaped_ok {
                        return Err(WorkerError::ReapTimeout);
                    }
                    Err(err)
                }
            }
        })
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    while !*rx.borrow() {
        if rx.changed().await.is_err() {
            break;
        }
    }
}
