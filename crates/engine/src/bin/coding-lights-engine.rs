use coding_lights_core::protocol_ts::render_typescript_protocol;
use coding_lights_engine::Engine;
use serde_json::Value;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--print-ts-protocol") => {
            print!("{}", render_typescript_protocol());
            ExitCode::SUCCESS
        }
        Some("--check-ts-protocol") => {
            let Some(path) = args.get(1) else {
                eprintln!("Usage: coding-lights-engine --check-ts-protocol <path>");
                return ExitCode::FAILURE;
            };
            let target = PathBuf::from(path);
            match std::fs::read_to_string(&target) {
                Ok(content) if content == render_typescript_protocol() => ExitCode::SUCCESS,
                Ok(_) => {
                    eprintln!("TypeScript protocol out of date: {}", target.display());
                    ExitCode::FAILURE
                }
                Err(err) => {
                    eprintln!("Failed to read {}: {err}", target.display());
                    ExitCode::FAILURE
                }
            }
        }
        Some("--replay-jsonl") => replay_jsonl(),
        _ => {
            eprintln!("coding-lights-engine headless CLI");
            eprintln!("  --print-ts-protocol           Print generated TypeScript protocol contract");
            eprintln!("  --check-ts-protocol <path>    Verify generated protocol file matches Rust");
            eprintln!("  --replay-jsonl                Replay JSONL events from stdin and emit snapshots");
            ExitCode::SUCCESS
        }
    }
}

fn replay_jsonl() -> ExitCode {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    let mut engine = Engine::new(0);
    for line in stdin.lock().lines() {
        let Ok(raw) = line else {
            return ExitCode::FAILURE;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
            eprintln!("Invalid JSONL input");
            return ExitCode::FAILURE;
        };
        let now_ms = parsed
            .get("now_ms")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if let Some(event) = parsed.get("event") {
            let out = engine.process_raw_event(event, now_ms);
            let row = serde_json::json!({
                "ok": out.decision.ok,
                "error": out.decision.error,
                "completed_project_id": out.completed_project_id,
                "revision": out.snapshot.revision,
                "global_color": out.snapshot.global_color,
            });
            if writeln!(stdout, "{row}").is_err() {
                return ExitCode::FAILURE;
            }
        } else if parsed.get("tick").and_then(Value::as_bool) == Some(true) {
            let res = engine.tick(now_ms);
            let row = serde_json::json!({
                "tick": true,
                "changed": res.changed,
                "revision": res.snapshot.revision,
                "global_color": res.snapshot.global_color,
            });
            if writeln!(stdout, "{row}").is_err() {
                return ExitCode::FAILURE;
            }
        }
    }
    ExitCode::SUCCESS
}
