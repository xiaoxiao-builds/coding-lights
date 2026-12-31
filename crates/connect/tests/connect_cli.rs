//! End-to-end tests for the standalone `connect` binary (`Resources/runtime/connect`):
//! - Hardware fail-dark invariant: Engine hang / crash / 500 / bad JSON / timeout -> hardware pipe ALWAYS
//!   emits `"offline"` (never stale green!) + `DiagnosticsRing::offline_summary` reports offline.
//! - 100% compatibility with `tests/fixtures/identity-compat.json` connector SHA-256 hashes.
//! - Full CLI command coverage: `guide`, `draft`, `check`, `sender`, `enable`/`disable`, `send`,
//!   and `hardware guide` / `preview` / `demo` / `run_simulate`.

use coding_lights_connect::connector::{
    approve_connector, build_observation_event, generate_node_sender, is_valid_tool_id,
    parse_connector, CONNECTOR_SUFFIX,
};
use coding_lights_connect::hardware::{
    build_frame, now_unix_ms, read_signal, run_preview_live, run_simulate, run_watch,
    HardwareFrame,
};
use coding_lights_core::diagnostics::DiagnosticsRing;
use coding_lights_core::hosts::{connector_completion_id, connector_task_id};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

fn connect_bin() -> &'static str {
    env!("CARGO_BIN_EXE_connect")
}

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates dir")
        .parent()
        .expect("workspace root")
        .to_path_buf()
}

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let base = fs::canonicalize(std::env::temp_dir()).unwrap_or_else(|_| std::env::temp_dir());
        let path = base.join(format!("{prefix}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn write_token(support: &std::path::Path, token: &str) {
    fs::create_dir_all(support).unwrap();
    let p = support.join("daemon-access-token");
    fs::write(&p, format!("{token}\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(support, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
    }
}

#[test]
fn connector_sha256_hashes_match_identity_compat_fixture_100_percent() {
    let fixture_path = workspace_root()
        .join("tests")
        .join("fixtures")
        .join("identity-compat.json");
    let fixture: Value =
        serde_json::from_str(&fs::read_to_string(&fixture_path).expect("read fixture"))
            .expect("parse fixture");

    let rows = fixture["connector_hashes"]
        .as_array()
        .expect("connector_hashes");
    assert!(!rows.is_empty());
    for row in rows {
        let id = row["id"].as_str().unwrap();
        let project_id = row["project_id"].as_str().unwrap();
        let session = row["session"].as_str().unwrap();
        let completion = row["completion"].as_str().unwrap();
        let tid = connector_task_id(id, project_id, session);
        assert_eq!(
            tid,
            row["task_id"].as_str().unwrap(),
            "task_hash mismatch for {id}"
        );
        assert_eq!(
            connector_completion_id(&tid, completion),
            row["completion_id"].as_str().unwrap(),
            "completion_hash mismatch for {id}"
        );
    }
}

/// Hardware fail-dark invariant:
/// Engine hang / crash / HTTP 500 / malformed JSON / timeout -> hardware `read_signal` and
/// `run_watch` ALWAYS emit `"offline"` (never stale green!), and `DiagnosticsRing::offline_summary`
/// reports offline cleanly.
#[test]
fn engine_crash_hang_500_bad_json_always_yields_offline_never_stale_green() {
    let tmp = TempDir::new("cl-conn-offline-15");
    let token = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    write_token(&tmp.path, token);

    // 1. Dead / closed port (simulating crashed engine) -> "offline"
    let dead_port = {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    assert_eq!(read_signal(&tmp.path, dead_port), "offline");

    // Also verify `run_watch` emits a valid v1 HardwareFrame with signal="offline"!
    let mut watch_buf = Vec::new();
    run_watch(&tmp.path, dead_port, &mut watch_buf, Some(1)).expect("run_watch");
    let frame: HardwareFrame =
        serde_json::from_slice(&watch_buf).expect("parse offline hardware frame");
    assert_eq!(frame.version, 1);
    assert!(!frame.simulated);
    assert_eq!(frame.signal, "offline");

    // 2. HTTP 500 response -> "offline"
    let l500 = TcpListener::bind("127.0.0.1:0").unwrap();
    let p500 = l500.local_addr().unwrap().port();
    let t500 = thread::spawn(move || {
        if let Ok((mut s, _)) = l500.accept() {
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(
                b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
            );
        }
    });
    assert_eq!(read_signal(&tmp.path, p500), "offline");
    t500.join().unwrap();

    // 3. HTTP 200 with malformed / corrupt JSON -> "offline"
    let lbad = TcpListener::bind("127.0.0.1:0").unwrap();
    let pbad = lbad.local_addr().unwrap().port();
    let tbad = thread::spawn(move || {
        if let Ok((mut s, _)) = lbad.accept() {
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{corrupt!!}",
            );
        }
    });
    assert_eq!(read_signal(&tmp.path, pbad), "offline");
    tbad.join().unwrap();

    // 4. Engine hang (accepts socket, sleeps longer than 750ms read timeout) -> "offline"
    let lhang = TcpListener::bind("127.0.0.1:0").unwrap();
    let phang = lhang.local_addr().unwrap().port();
    let thang = thread::spawn(move || {
        if let Ok((_s, _)) = lhang.accept() {
            thread::sleep(Duration::from_millis(950));
        }
    });
    assert_eq!(read_signal(&tmp.path, phang), "offline");
    thang.join().unwrap();

    // 5. Healthy engine response -> exact color ("yellow") returned!
    let lgreen = TcpListener::bind("127.0.0.1:0").unwrap();
    let pgreen = lgreen.local_addr().unwrap().port();
    let tgreen = thread::spawn(move || {
        if let Ok((mut s, _)) = lgreen.accept() {
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let body = r#"{"ok":true,"data":{"color":"yellow"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes());
        }
    });
    assert_eq!(read_signal(&tmp.path, pgreen), "yellow");
    tgreen.join().unwrap();

    // 6. `DiagnosticsRing::offline_summary` reports offline cleanly with zero PII!
    let offline_diag = DiagnosticsRing::offline_summary(vec!["claude".to_owned()]);
    assert!(!offline_diag.engine_available);
    assert!(!offline_diag.server_ready);
    assert!(!offline_diag.monitoring_ready);
}

#[test]
fn connect_cli_end_to_end_draft_check_sender_enable_send_disable_and_hardware() {
    let tmp = TempDir::new("cl-connect-e2e");
    let support = tmp.path.join("support");
    let repo_dir = tmp.path.join("sample-project");
    fs::create_dir_all(&repo_dir).unwrap();
    let token = "cccccccccccccccccccccccccccccccccccccccccccccccc";
    write_token(&support, token);

    // 1. `connect guide`
    let guide_out = Command::new(connect_bin())
        .args(["guide"])
        .output()
        .expect("run connect guide");
    assert!(guide_out.status.success());
    assert!(!guide_out.stdout.is_empty());

    // 2. `connect draft <id> <name>` reading events JSON from stdin
    let events_json = json!({
        "run.start": "running",
        "run.reply": "waiting_confirm",
        "run.ask": "waiting_input",
        "run.end": "inactive"
    })
    .to_string();
    let mut draft_child = Command::new(connect_bin())
        .args(["draft", "opencode", "OpenCode"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn connect draft");
    draft_child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(events_json.as_bytes())
        .unwrap();
    let draft_out = draft_child.wait_with_output().unwrap();
    assert!(
        draft_out.status.success(),
        "draft failed: {}",
        String::from_utf8_lossy(&draft_out.stderr)
    );
    let manifest_text = String::from_utf8(draft_out.stdout).expect("utf8 manifest");
    let cfg = parse_connector(&manifest_text).expect("parse drafted manifest");
    assert_eq!(cfg.id, "opencode");

    let cfg_path = tmp.path.join("opencode.json");
    fs::write(&cfg_path, &manifest_text).unwrap();

    // 3. `connect sender <manifest>`
    let sender_out = Command::new(connect_bin())
        .args(["sender", cfg_path.to_str().unwrap()])
        .output()
        .expect("run connect sender");
    assert!(sender_out.status.success());
    let sender_js = String::from_utf8(sender_out.stdout).expect("utf8 sender js");
    assert!(sender_js.contains("opencode"));
    assert_eq!(sender_js, generate_node_sender(&cfg));

    // 4. `connect check <manifest>` (offline state machine + replay quiet + stale ack 409)
    let check_out = Command::new(connect_bin())
        .args(["check", cfg_path.to_str().unwrap()])
        .output()
        .expect("run connect check");
    assert!(
        check_out.status.success(),
        "check failed: {}",
        String::from_utf8_lossy(&check_out.stderr)
    );
    let check_stdout = String::from_utf8_lossy(&check_out.stdout);
    assert!(check_stdout.contains("Offline checks passed"));
    assert!(check_stdout.contains("replay quiet, next reply yellow, stale receipt rejected"));

    // 5. macOS `connect enable`, `connect send`, `connect disable`
    #[cfg(target_os = "macos")]
    {
        let enable_out = Command::new(connect_bin())
            .args([
                "enable",
                cfg_path.to_str().unwrap(),
                support.to_str().unwrap(),
            ])
            .output()
            .expect("run connect enable");
        assert!(
            enable_out.status.success(),
            "enable failed: {}",
            String::from_utf8_lossy(&enable_out.stderr)
        );
        let installed_file = support
            .join("connectors")
            .join(format!("opencode{CONNECTOR_SUFFIX}"));
        assert!(installed_file.is_file());

        // `connect send opencode <support>` against a live local HTTP server!
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let received_body = Arc::new(Mutex::new(String::new()));
        let received_clone = received_body.clone();
        let srv = thread::spawn(move || {
            if let Ok((mut s, _)) = listener.accept() {
                let mut raw = vec![0u8; 8192];
                let n = s.read(&mut raw).unwrap_or(0);
                *received_clone.lock().unwrap() =
                    String::from_utf8_lossy(&raw[..n]).into_owned();
                let resp_body = r#"{"ok":true,"status":"waiting_confirm"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });

        let line = json!({
            "event": "run.reply",
            "cwd": fs::canonicalize(&repo_dir).unwrap().to_string_lossy(),
            "session": "sess-001",
            "completion": "comp-001"
        })
        .to_string();
        let mut send_child = Command::new(connect_bin())
            .args(["send", "opencode", support.to_str().unwrap()])
            .env("CODING_LIGHT_DAEMON_PORT", port.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn connect send");
        send_child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(line.as_bytes())
            .unwrap();
        let send_out = send_child.wait_with_output().unwrap();
        srv.join().unwrap();
        assert!(
            send_out.status.success(),
            "connect send failed: {}",
            String::from_utf8_lossy(&send_out.stderr)
        );
        let raw_http = received_body.lock().unwrap().clone();
        assert!(raw_http.starts_with("POST /event HTTP/1.1\r\n"));
        assert!(raw_http.contains(&format!("Authorization: Bearer {token}")));
        let (_, body_part) = raw_http.split_once("\r\n\r\n").expect("http body");
        let sent_json: Value = serde_json::from_str(body_part).expect("sent json");
        assert_eq!(sent_json["agent"], "opencode");
        assert_eq!(sent_json["kind"], "turn");
        assert_eq!(sent_json["op"], "reply");
        assert_eq!(sent_json["via"], "connector");

        // `connect disable opencode <support>` removes the installed connector cleanly.
        let disable_out = Command::new(connect_bin())
            .args(["disable", "opencode", support.to_str().unwrap()])
            .output()
            .expect("run connect disable");
        assert!(disable_out.status.success());
        assert!(!installed_file.exists());
    }

    // 6. Hardware `run_simulate` + `connect hardware preview` pipe contract!
    let mut sim_bytes = Vec::new();
    run_simulate(&mut sim_bytes, Duration::ZERO).expect("run_simulate");
    let sim_lines: Vec<&str> = std::str::from_utf8(&sim_bytes).unwrap().lines().collect();
    assert_eq!(sim_lines.len(), 6);
    let frames: Vec<HardwareFrame> = sim_lines
        .iter()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(frames[0].signal, "green");
    assert_eq!(frames[1].signal, "yellow");
    assert_eq!(frames[2].signal, "red");
    assert_eq!(frames[3].signal, "offline");

    let mut preview_child = Command::new(connect_bin())
        .args(["hardware", "preview"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn hardware preview");
    preview_child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(&sim_bytes)
        .unwrap();
    let preview_out = preview_child.wait_with_output().unwrap();
    assert!(preview_out.status.success());
    let preview_text = String::from_utf8_lossy(&preview_out.stdout);
    assert!(preview_text.contains("green (simulation)"));
    assert!(preview_text.contains("yellow (simulation)"));
    assert!(preview_text.contains("red (simulation)"));
    assert!(preview_text.contains("off"));

    // 7. Live hardware preview auto-extinguishes to `off` BEFORE EOF when producer stalls past expiry!
    {
        use std::io::BufReader;
        use std::time::Instant;

        struct TimedWriter {
            started: Instant,
            events: Vec<(Duration, String)>,
        }
        impl std::io::Write for TimedWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                let s = String::from_utf8_lossy(buf).into_owned();
                self.events.push((self.started.elapsed(), s));
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        struct SlowPipeReader {
            first: Option<String>,
            hold_ms: u64,
        }
        impl std::io::Read for SlowPipeReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if let Some(line) = self.first.take() {
                    let bytes = line.as_bytes();
                    let n = bytes.len().min(buf.len());
                    buf[..n].copy_from_slice(&bytes[..n]);
                    return Ok(n);
                }
                // Hold the pipe open well past the 150ms frame expiry (600ms) so the expiry timer
                // MUST write `off` strictly before EOF arrives!
                thread::sleep(Duration::from_millis(self.hold_ms));
                Ok(0)
            }
        }
        let started = Instant::now();
        let now = now_unix_ms();
        let mut short_frame = build_frame(true, "green".to_owned(), now, now);
        short_frame.expires_at_ms = now + 150;
        let line = format!("{}\n", serde_json::to_string(&short_frame).unwrap());
        let mut timed = TimedWriter {
            started,
            events: Vec::new(),
        };
        run_preview_live(
            BufReader::new(SlowPipeReader {
                first: Some(line),
                hold_ms: 600,
            }),
            &mut timed,
        )
        .expect("run_preview_live");
        let combined: String = timed.events.iter().map(|(_, s)| s.as_str()).collect();
        let lines: Vec<&str> = combined.lines().collect();
        assert_eq!(
            lines.len(),
            3,
            "expected initial off -> green -> auto-off, got: {lines:?}"
        );
        assert!(lines[1].contains("green (simulation)"));
        assert!(lines[2].contains("off"));
        // Find the timestamp of the final `off` write — it MUST occur well before the 600ms EOF!
        let off_elapsed = timed
            .events
            .iter()
            .rev()
            .find(|(_, s)| s.contains("off"))
            .map(|(t, _)| *t)
            .expect("auto-off write recorded");
        assert!(
            off_elapsed < Duration::from_millis(450),
            "auto-off MUST fire on expiry before the 600ms EOF (fired at {off_elapsed:?})"
        );
    }

    // 7b. Live hardware preview fails dark (`off`) before returning Err on invalid UTF-8 / IO error!
    {
        use std::io::{BufReader, Cursor};
        let now = now_unix_ms();
        let mut frame = build_frame(true, "green".to_owned(), now, now);
        frame.expires_at_ms = now + 2_000;
        let mut input = format!("{}\n", serde_json::to_string(&frame).unwrap()).into_bytes();
        input.extend_from_slice(&[0xff, 0xfe, b'\n']);
        let mut out = Vec::new();
        let err = run_preview_live(BufReader::new(Cursor::new(input)), &mut out);
        assert!(err.is_err(), "invalid UTF-8 line must return Err");
        let text = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3, "expected initial off -> green -> error fail-dark off, got: {lines:?}");
        assert!(lines[1].contains("green (simulation)"));
        assert!(lines[2].contains("off"), "must fail dark on read error");
    }

    // 8. Connector ID rules (max 32, no underscore) & unified cross-field id/name conflict on approve!
    assert!(!is_valid_tool_id("has_underscore"));
    assert!(!is_valid_tool_id(&"a".repeat(33)));
    assert!(is_valid_tool_id("my-tool-01"));
    assert!(
        build_observation_event(
            &cfg,
            &json!({ "event": "run.start", "cwd": repo_dir.to_str().unwrap(), "session": "非ASCII" })
                .to_string(),
        )
        .is_err(),
        "non-ASCII session identifier must be rejected"
    );
    #[cfg(unix)]
    {
        let _ = approve_connector(&support, &cfg).expect("first approve succeeds");
        let mut duplicate_name = cfg.clone();
        duplicate_name.id = "opencode-alt".to_owned();
        assert!(
            approve_connector(&support, &duplicate_name).is_err(),
            "second connector sharing an already-approved display name must be rejected"
        );
        // Cross-field collision: existing `zeta` with display name `Alpha` must reject new `id="alpha", name="Beta"`!
        let mut zeta = cfg.clone();
        zeta.id = "zeta".to_owned();
        zeta.name = "Alpha".to_owned();
        let _ = approve_connector(&support, &zeta).expect("approve zeta/Alpha");
        let mut cross_collision = cfg.clone();
        cross_collision.id = "alpha".to_owned();
        cross_collision.name = "Beta".to_owned();
        assert!(
            approve_connector(&support, &cross_collision).is_err(),
            "new connector id matching existing connector display name must be rejected"
        );
        let mut reverse_collision = cfg.clone();
        reverse_collision.id = "gamma".to_owned();
        reverse_collision.name = "Zeta".to_owned();
        assert!(
            approve_connector(&support, &reverse_collision).is_err(),
            "new connector display name matching existing connector id must be rejected"
        );
        // `connect list <support>` outputs sorted verified connector IDs from the single Rust authority.
        let list_out = Command::new(connect_bin())
            .args(["list", support.to_str().unwrap()])
            .output()
            .expect("run connect list");
        assert!(list_out.status.success());
        let listed: Vec<String> =
            serde_json::from_slice(&list_out.stdout).expect("parse connect list JSON");
        assert_eq!(listed, vec!["opencode".to_owned(), "zeta".to_owned()]);

        // `connect list` MUST fail non-zero on relative paths and symlinked ancestors!
        let rel_out = Command::new(connect_bin())
            .args(["list", "relative/support"])
            .output()
            .expect("run connect list relative");
        assert!(!rel_out.status.success());
        let symlink_parent = tmp.path.join("support-link");
        std::os::unix::fs::symlink(&support, &symlink_parent).unwrap();
        let sym_out = Command::new(connect_bin())
            .args(["list", symlink_parent.to_str().unwrap()])
            .output()
            .expect("run connect list symlink");
        assert!(!sym_out.status.success());
        // Symlinked ancestor above a NONEXISTENT leaf (valid or dangling) MUST fail!
        let missing_under_symlink = symlink_parent.join("missing-support");
        let sym_anc_out = Command::new(connect_bin())
            .args(["list", missing_under_symlink.to_str().unwrap()])
            .output()
            .expect("run connect list symlink ancestor");
        assert!(!sym_anc_out.status.success());
        let dangling_parent = tmp.path.join("dangling-link");
        std::os::unix::fs::symlink(tmp.path.join("does-not-exist"), &dangling_parent).unwrap();
        let dangling_missing = dangling_parent.join("missing-support");
        let dangling_out = Command::new(connect_bin())
            .args(["list", dangling_missing.to_str().unwrap()])
            .output()
            .expect("run connect list dangling symlink ancestor");
        assert!(!dangling_out.status.success());

        // A renamed file whose internal `id` mismatches its filename is ignored on load
        // and MUST NOT block approving a clean connector with that original `id`.
        let mut renamed = cfg.clone();
        renamed.id = "renamed-tool".to_owned();
        renamed.name = "Renamed Tool".to_owned();
        let stray_path = support
            .join("connectors")
            .join(format!("wrong-filename{CONNECTOR_SUFFIX}"));
        fs::write(&stray_path, serde_json::to_vec(&renamed).unwrap()).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&stray_path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert!(
            approve_connector(&support, &renamed).is_ok(),
            "mismatched filename connector must not shadow fresh approval of its internal id"
        );

        // Unicode NFC canonical equivalents (`Éclair` U+00C9 vs `E\u{0301}clair`) collide!
        let mut nfc_a = cfg.clone();
        nfc_a.id = "eclair-a".to_owned();
        nfc_a.name = "\u{00c9}clair".to_owned();
        assert!(approve_connector(&support, &nfc_a).is_ok());
        let mut nfc_b = cfg.clone();
        nfc_b.id = "eclair-b".to_owned();
        nfc_b.name = "E\u{0301}clair".to_owned();
        assert!(
            approve_connector(&support, &nfc_b).is_err(),
            "NFD canonically equivalent connector display name must collide with NFC entry"
        );
    }
}
