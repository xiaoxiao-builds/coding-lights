use coding_lights_core::protocol_ts::render_typescript_protocol;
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
        _ => {
            eprintln!("coding-lights-engine headless CLI");
            eprintln!("  --print-ts-protocol           Print generated TypeScript protocol contract");
            eprintln!("  --check-ts-protocol <path>    Verify generated protocol file matches Rust");
            ExitCode::SUCCESS
        }
    }
}
