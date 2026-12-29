//! Isolated on-demand SQLite snapshot reader (`database-reader`).
//! - Zero persistent state, zero credentials/tokens, zero network access.
//! - Only binary in the workspace linking bundled `rusqlite`.
//! - Safe to hard-kill (`SIGKILL`) on caller timeout; stale `0700` leases are recovered by scope.

mod antigravity;
mod codex;
mod grok_build;
mod sqlite_open;

use coding_lights_os_lite::reader_protocol::{
    ReaderRequest, ReaderResponse, MAX_READER_REQUEST_BYTES,
};
use std::io::{self, Read, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    #[cfg(unix)]
    unsafe {
        // SAFETY: Setting restrictive umask before any filesystem operation.
        libc::umask(0o077);
    }

    // Install a redacted panic hook so unexpected panics never leak host paths or metadata.
    std::panic::set_hook(Box::new(|_| {
        let _ = writeln!(io::stderr(), "database-reader internal panic");
    }));

    let mut raw = Vec::new();
    let read_result = io::stdin()
        .take((MAX_READER_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut raw);
    if read_result.is_err() || raw.len() > MAX_READER_REQUEST_BYTES {
        emit(&ReaderResponse::Error {
            code: "input_invalid".to_owned(),
        });
        return ExitCode::FAILURE;
    }

    let Ok(request) = serde_json::from_slice::<ReaderRequest>(&raw) else {
        emit(&ReaderResponse::Error {
            code: "input_invalid".to_owned(),
        });
        return ExitCode::FAILURE;
    };

    let response = match request {
        ReaderRequest::AntigravityAttention(req) => ReaderResponse::AntigravityAttention(
            Box::new(antigravity::inspect_antigravity_attention(&req)),
        ),
        ReaderRequest::CodexStateDb(req) => {
            ReaderResponse::CodexStateDb(codex::inspect_codex_state_db(&req))
        }
        ReaderRequest::CodexGlobalState(req) => {
            ReaderResponse::CodexGlobalState(codex::inspect_codex_global_state(&req))
        }
        ReaderRequest::GrokBuildMetadata(req) => {
            ReaderResponse::GrokBuildMetadata(grok_build::inspect_grok_build_metadata(&req))
        }
    };

    if emit(&response) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn emit(response: &ReaderResponse) -> bool {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, response).is_ok()
        && stdout.write_all(b"\n").is_ok()
        && stdout.flush().is_ok()
}
