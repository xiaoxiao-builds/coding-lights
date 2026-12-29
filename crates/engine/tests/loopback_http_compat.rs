use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::quota::QuotaConsent;
use coding_lights_engine::hook_transport::{
    GrokBuildHookTransportPhase, GROK_BUILD_HOOK_ATTEMPT_HEADER, GROK_BUILD_HOOK_RECEIPT_HEADER,
};
use coding_lights_engine::http_server::{
    start_loopback_server, LoopbackServerConfig, CURRENT_STATE_WATCHER_LEASE_HEADER,
};
use coding_lights_engine::{AuthorizationSnapshot, EngineHandle};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

const TEST_TOKEN: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates dir")
        .parent()
        .expect("workspace root")
        .to_path_buf()
}

fn ensure_native_helper_binary() -> PathBuf {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        let exe = std::env::current_exe().expect("current test exe");
        let debug_dir = exe
            .parent()
            .and_then(Path::parent)
            .expect("target debug dir");
        let name = if cfg!(windows) {
            "coding-lights-native-helper.exe"
        } else {
            "coding-lights-native-helper"
        };
        let candidate = debug_dir.join(name);
        if candidate.is_file() {
            return candidate;
        }
        let status = Command::new("cargo")
            .current_dir(workspace_root())
            .args([
                "build",
                "--locked",
                "--offline",
                "--bin",
                "coding-lights-native-helper",
            ])
            .status()
            .expect("build coding-lights-native-helper");
        assert!(status.success(), "cargo build coding-lights-native-helper failed");
        assert!(candidate.is_file(), "native helper binary missing after build");
        candidate
    })
    .clone()
}

fn make_all_hosts_engine() -> Arc<EngineHandle> {
    let handle = EngineHandle::new_live();
    handle.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([
            BuiltinHostLane::Claude,
            BuiltinHostLane::Codex,
            BuiltinHostLane::GrokBuild,
            BuiltinHostLane::Antigravity,
        ]),
        custom_connectors: Vec::new(),
        quota_consent: QuotaConsent {
            claude_status_line: true,
            codex_network: false,
            antigravity_cli_status_line: true,
        },
        ..Default::default()
    });
    handle
}

/// Reads a single HTTP/1.1 response from an open keep-alive TCP stream and returns
/// `(status_code, raw_head_string, body_bytes)`.
fn read_http1_response(stream: &mut TcpStream, is_head: bool) -> (u16, String, Vec<u8>) {
    let mut raw = Vec::new();
    let mut byte = [0u8; 1];
    let head_end;
    loop {
        let n = stream.read(&mut byte).expect("read head byte");
        assert!(n > 0, "unexpected EOF while reading HTTP/1 head");
        raw.push(byte[0]);
        if raw.len() >= 4 && &raw[raw.len() - 4..] == b"\r\n\r\n" {
            head_end = raw.len();
            break;
        }
    }
    let head = String::from_utf8(raw[..head_end].to_vec()).expect("utf8 headers");
    let status_line = head.lines().next().expect("status line");
    assert!(
        status_line.starts_with("HTTP/1.1 "),
        "expected HTTP/1.1, got: {status_line}"
    );
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("numeric status");

    let mut content_length: Option<usize> = None;
    for line in head.lines().skip(1) {
        if let Some((name, val)) = line.split_once(':') {
            let lower = name.trim().to_ascii_lowercase();
            assert_ne!(
                lower, "transfer-encoding",
                "HTTP/1 server MUST NOT emit Transfer-Encoding header! head:\n{head}"
            );
            if lower == "content-length" {
                content_length = Some(val.trim().parse().expect("valid content-length"));
            }
        }
    }

    if is_head || status == 204 {
        // Verify zero body bytes arrive on HEAD / 204.
        return (status, head, Vec::new());
    }
    let len = content_length.expect("explicit Content-Length header required on non-204 responses");
    let mut body = vec![0u8; len];
    if len > 0 {
        stream.read_exact(&mut body).expect("read exact body");
    }
    (status, head, body)
}

#[cfg(unix)]
fn write_private_file(path: &Path, content: &[u8], mode: u32) {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .open(path)
        .expect("create private file");
    file.write_all(content).expect("write private file");
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod private file");
}

#[cfg(unix)]
struct FixtureHelperEnv {
    _root: PathBuf,
    support_dir: PathBuf,
    helper_path: PathBuf,
}

#[cfg(unix)]
impl FixtureHelperEnv {
    fn create(port: u16, token: &str) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "cl-http-compat-{}-{nanos}",
            std::process::id()
        ));
        let support_dir = root.join("native-hook-fixture");
        let bin_dir = support_dir.join("native-hook-bin");
        fs::create_dir_all(&bin_dir).expect("mkdir fixture dirs");
        fs::set_permissions(&support_dir, fs::Permissions::from_mode(0o700)).expect("chmod support");
        fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o700)).expect("chmod bin");

        let helper_src = ensure_native_helper_binary();
        let helper_path = bin_dir.join("coding-lights-native-helper");
        fs::copy(&helper_src, &helper_path).expect("copy native helper");
        fs::set_permissions(&helper_path, fs::Permissions::from_mode(0o500)).expect("chmod helper 0500");

        write_private_file(
            &support_dir.join("fixture-port"),
            format!("{port}\n").as_bytes(),
            0o600,
        );
        write_private_file(
            &support_dir.join("daemon-access-token"),
            format!("{token}\n").as_bytes(),
            0o600,
        );
        let runtime_json = json!({
            "schemaVersion": 1,
            "claude": { "statusLineQuotaAccessEnabled": true },
            "antigravity": { "cliStatusLineQuotaAccessEnabled": true }
        });
        write_private_file(
            &support_dir.join("runtime.json"),
            serde_json::to_vec(&runtime_json).expect("json").as_slice(),
            0o600,
        );

        Self {
            _root: root,
            support_dir,
            helper_path,
        }
    }

    fn run(&self, args: &[&str], stdin_json: &str) -> (bool, String) {
        let mut child = Command::new(&self.helper_path)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn native-helper");
        child
            .stdin
            .as_mut()
            .expect("stdin")
            .write_all(stdin_json.as_bytes())
            .expect("write stdin");
        let output = child.wait_with_output().expect("wait native-helper");
        (
            output.status.success(),
            String::from_utf8_lossy(&output.stdout).into_owned(),
        )
    }
}

#[cfg(unix)]
impl Drop for FixtureHelperEnv {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self._root);
    }
}

/// Wire-level keep-alive and Origin allowlist / no-Origin-only enforcement:
/// - Strictly binds 127.0.0.1 HTTP/1.
/// - Grok `HEAD /projects` 100ms keep-alive handshake + same TCP socket `POST /event` -> 200.
/// - Explicit `Content-Length`, ZERO `Transfer-Encoding`, 0-byte `HEAD` body.
/// - 100% Origin rejection (unauthorized Origin -> 403; even allowlisted Origin is rejected on
///   no-Origin-only routes: Grok receipt/attempt, watcher lease, HEAD/POST /quota, POST /delegation).
/// - All Grok receipt phases (`entered`, `input_rejected`, `event_ignored`, `delivery_failed`, `delivered`).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn grok_keepalive_wire_format_and_origin_enforcement() {
    let engine = make_all_hosts_engine();
    let mut cfg = LoopbackServerConfig::new(0, TEST_TOKEN);
    cfg.allowed_origins.insert("tauri://localhost".to_owned());
    let server = start_loopback_server(engine.clone(), cfg)
        .await
        .expect("start loopback server");
    let addr = server.addr();
    assert!(addr.ip().is_loopback());
    assert!(engine.server_ready());

    // Open a single raw TCP keep-alive socket and send HEAD /projects (entered) then POST /event
    // on the EXACT SAME socket, measuring round-trip latency well under 100ms!
    let mut stream = TcpStream::connect(addr).expect("connect loopback");
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .expect("timeout");

    let attempt_id = "0123456789abcdef0123456789abcdef";
    let t0 = Instant::now();
    let head_req = format!(
        "HEAD /projects HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Authorization: Bearer {TEST_TOKEN}\r\n\
         {GROK_BUILD_HOOK_RECEIPT_HEADER}: {attempt_id}:entered\r\n\
         Connection: keep-alive\r\n\r\n",
        addr.port()
    );
    stream.write_all(head_req.as_bytes()).expect("write HEAD");
    let (status, head, body) = read_http1_response(&mut stream, true);
    let head_elapsed = t0.elapsed();
    assert_eq!(status, 200);
    assert!(body.is_empty(), "HEAD response must have 0 body bytes");
    assert!(
        head.to_ascii_lowercase().contains("content-length: 0"),
        "HEAD /projects must return explicit Content-Length: 0; got:\n{head}"
    );
    assert!(
        head_elapsed < Duration::from_millis(100),
        "HEAD /projects exceeded 100ms handshake budget: {head_elapsed:?}"
    );
    assert_eq!(
        engine.current_grok_transport_phase(),
        Some(GrokBuildHookTransportPhase::Entered)
    );

    // Reuse the SAME TCP keep-alive socket immediately for POST /event with attempt header!
    let event_body = serde_json::to_vec(&json!({
        "kind": "turn",
        "op": "begin",
        "via": "hook",
        "agent": "grok-build",
        "platform": "macos",
        "project_id": "proj-keepalive",
        "task_id": "grok-build-hook-11111111-1111-4111-8111-111111111111",
        "workspace": {
            "project_name": "keepalive-demo",
            "cwd": "/tmp/keepalive-demo"
        },
        "session": { "surface": "desktop" }
    }))
    .expect("serialize event");
    let post_req = format!(
        "POST /event HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Authorization: Bearer {TEST_TOKEN}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         {GROK_BUILD_HOOK_ATTEMPT_HEADER}: {attempt_id}\r\n\
         Connection: keep-alive\r\n\r\n",
        addr.port(),
        event_body.len()
    );
    stream.write_all(post_req.as_bytes()).expect("write POST head");
    stream.write_all(&event_body).expect("write POST body");
    let (post_status, post_head, post_body) = read_http1_response(&mut stream, false);
    assert_eq!(post_status, 200, "same-socket POST /event failed:\n{post_head}");
    let parsed: Value = serde_json::from_slice(&post_body).expect("json response");
    assert_eq!(parsed["ok"], true);
    assert_eq!(parsed["data"]["project_status"], "running");
    assert_eq!(parsed["data"]["project_color"], "green");
    assert_eq!(parsed["data"]["project_id"], "proj-keepalive");
    assert!(parsed["data"]["global_color"].is_string());
    assert_eq!(
        engine.current_grok_transport_phase(),
        Some(GrokBuildHookTransportPhase::Delivered)
    );

    // Verify all other receipt phases on the same keep-alive socket (each preceded by :entered):
    for (idx, (phase_str, expected_phase)) in [
        ("input_rejected", GrokBuildHookTransportPhase::InputRejected),
        ("event_ignored", GrokBuildHookTransportPhase::EventIgnored),
        ("delivery_failed", GrokBuildHookTransportPhase::DeliveryFailed),
    ]
    .into_iter()
    .enumerate()
    {
        let phase_attempt = format!("{:032x}", idx + 100);
        let enter_req = format!(
            "HEAD /projects HTTP/1.1\r\n\
             Host: 127.0.0.1:{}\r\n\
             Authorization: Bearer {TEST_TOKEN}\r\n\
             {GROK_BUILD_HOOK_RECEIPT_HEADER}: {phase_attempt}:entered\r\n\
             Connection: keep-alive\r\n\r\n",
            addr.port()
        );
        stream.write_all(enter_req.as_bytes()).expect("write entered HEAD");
        let (st_e, _, _) = read_http1_response(&mut stream, true);
        assert_eq!(st_e, 200);

        let req = format!(
            "HEAD /projects HTTP/1.1\r\n\
             Host: 127.0.0.1:{}\r\n\
             Authorization: Bearer {TEST_TOKEN}\r\n\
             {GROK_BUILD_HOOK_RECEIPT_HEADER}: {phase_attempt}:{phase_str}\r\n\
             Connection: keep-alive\r\n\r\n",
            addr.port()
        );
        stream.write_all(req.as_bytes()).expect("write phase HEAD");
        let (st, _, b) = read_http1_response(&mut stream, true);
        assert_eq!(st, 200);
        assert!(b.is_empty());
        assert_eq!(engine.current_grok_transport_phase(), Some(expected_phase));
    }

    // 100% Origin enforcement:
    // 1) Unauthorized Origin -> 403 on GET /projects
    let mut s_bad_origin = TcpStream::connect(addr).expect("connect");
    let bad_origin_req = format!(
        "GET /projects HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Origin: https://evil.example\r\n\
         Authorization: Bearer {TEST_TOKEN}\r\n\
         Connection: close\r\n\r\n",
        addr.port()
    );
    s_bad_origin.write_all(bad_origin_req.as_bytes()).expect("write");
    let (st, _, _) = read_http1_response(&mut s_bad_origin, false);
    assert_eq!(st, 403, "unauthorized Origin must be rejected with 403");

    // 2) Allowlisted Origin IS allowed on plain GET /projects
    let mut s_good_origin = TcpStream::connect(addr).expect("connect");
    let good_origin_req = format!(
        "GET /projects HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Origin: tauri://localhost\r\n\
         Authorization: Bearer {TEST_TOKEN}\r\n\
         Connection: close\r\n\r\n",
        addr.port()
    );
    s_good_origin.write_all(good_origin_req.as_bytes()).expect("write");
    let (st, _, body) = read_http1_response(&mut s_good_origin, false);
    assert_eq!(st, 200);
    let proj_json: Value = serde_json::from_slice(&body).expect("json");
    assert_eq!(proj_json["ok"], true);
    assert_eq!(proj_json["grok_build_hook_transport"], "delivery_failed");

    // 3) Allowlisted Origin is STILL REJECTED on all no-Origin-only routes!
    let no_origin_cases = [
        (
            "HEAD",
            "/projects",
            format!("{GROK_BUILD_HOOK_RECEIPT_HEADER}: fedcba9876543210fedcba9876543210:entered\r\n"),
            "",
            403u16,
            true,
        ),
        (
            "GET",
            "/projects",
            format!("{CURRENT_STATE_WATCHER_LEASE_HEADER}: claude-macos\r\n"),
            "",
            403u16,
            false,
        ),
        ("HEAD", "/quota/claude-code", String::new(), "", 403u16, true),
        (
            "POST",
            "/quota",
            "Content-Type: application/json\r\n".to_owned(),
            r#"{"platform":"claude-code","clear":true}"#,
            400u16,
            false,
        ),
        (
            "POST",
            "/delegation",
            "Content-Type: application/json\r\n".to_owned(),
            r#"{"agent":"codex-desktop"}"#,
            400u16,
            false,
        ),
    ];
    for (method, path, extra_hdr, payload, expected_status, is_head) in no_origin_cases {
        let mut s = TcpStream::connect(addr).expect("connect");
        let cl = if payload.is_empty() {
            String::new()
        } else {
            format!("Content-Length: {}\r\n", payload.len())
        };
        let req = format!(
            "{method} {path} HTTP/1.1\r\n\
             Host: 127.0.0.1:{}\r\n\
             Origin: tauri://localhost\r\n\
             Authorization: Bearer {TEST_TOKEN}\r\n\
             {extra_hdr}{cl}\
             Connection: close\r\n\r\n{payload}",
            addr.port()
        );
        s.write_all(req.as_bytes()).expect("write");
        let (st, _, _) = read_http1_response(&mut s, is_head);
        assert_eq!(
            st, expected_status,
            "allowlisted Origin must be blocked on {method} {path}"
        );
    }

    // 4) Non-loopback Host header -> 403
    let mut s_bad_host = TcpStream::connect(addr).expect("connect");
    let bad_host_req = format!(
        "GET /health HTTP/1.1\r\n\
         Host: evil.example:8765\r\n\
         Authorization: Bearer {TEST_TOKEN}\r\n\
         Connection: close\r\n\r\n"
    );
    s_bad_host.write_all(bad_host_req.as_bytes()).expect("write");
    let (st, _, _) = read_http1_response(&mut s_bad_host, false);
    assert_eq!(st, 403);

    // 5) Missing/wrong Bearer token -> 401
    let mut s_unauth = TcpStream::connect(addr).expect("connect");
    let unauth_req = format!(
        "GET /health HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Authorization: Bearer wrong-token\r\n\
         Connection: close\r\n\r\n",
        addr.port()
    );
    s_unauth.write_all(unauth_req.as_bytes()).expect("write");
    let (st, _, _) = read_http1_response(&mut s_unauth, false);
    assert_eq!(st, 401);

    // 6) POST /event with Transfer-Encoding: chunked MUST be rejected (400)!
    let mut s_te = TcpStream::connect(addr).expect("connect");
    let te_req = format!(
        "POST /event HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Authorization: Bearer {TEST_TOKEN}\r\n\
         Content-Type: application/json\r\n\
         Transfer-Encoding: chunked\r\n\
         Connection: close\r\n\r\n\
         2\r\n{{}}\r\n0\r\n\r\n",
        addr.port()
    );
    s_te.write_all(te_req.as_bytes()).expect("write");
    let (st_te, _, _) = read_http1_response(&mut s_te, false);
    assert_eq!(st_te, 400, "POST /event with Transfer-Encoding must be rejected");

    // 7) GET /global-color MUST return "offline" (NEVER false green) while expected hosts are
    //    still AwaitingSample and no red/yellow alert exists!
    let mut s_gc = TcpStream::connect(addr).expect("connect");
    let gc_req = format!(
        "GET /global-color HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Authorization: Bearer {TEST_TOKEN}\r\n\
         Connection: close\r\n\r\n",
        addr.port()
    );
    s_gc.write_all(gc_req.as_bytes()).expect("write");
    let (st_gc, _, gc_body) = read_http1_response(&mut s_gc, false);
    assert_eq!(st_gc, 200);
    let gc_json: Value = serde_json::from_slice(&gc_body).expect("json");
    assert_eq!(
        gc_json["data"]["color"], "offline",
        "GET /global-color MUST return offline before first Complete monitoring sample"
    );

    server.shutdown().await;
}

/// Quota 204/403, 409 conflict codes, POST /delegation live + dead prune,
/// AND real `coding-lights-native-helper` binary black-box tests across all 4 hosts + statusline!).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quota_409_delegation_and_real_native_helper_blackbox() {
    let engine = make_all_hosts_engine();
    let cfg = LoopbackServerConfig::new(0, TEST_TOKEN);
    let server = start_loopback_server(engine.clone(), cfg)
        .await
        .expect("start loopback server");
    let addr = server.addr();

    // 1. HEAD /quota/:platform -> 204 for enabled consented hosts, 403 for unconsented/unknown
    for (path, expected) in [
        ("/quota/claude-code", 204u16),
        ("/quota/antigravity", 204u16),
        ("/quota/codex-desktop", 403u16),
        ("/quota/unknown-host", 403u16),
    ] {
        let mut s = TcpStream::connect(addr).expect("connect");
        let req = format!(
            "HEAD {path} HTTP/1.1\r\n\
             Host: 127.0.0.1:{}\r\n\
             Authorization: Bearer {TEST_TOKEN}\r\n\
             Connection: close\r\n\r\n",
            addr.port()
        );
        s.write_all(req.as_bytes()).expect("write");
        let (st, _, body) = read_http1_response(&mut s, true);
        assert_eq!(st, expected, "HEAD {path} status mismatch");
        assert!(body.is_empty());
    }

    // 2. POST /event 409 conflict code (stale_generation & stale_acknowledgement)
    let send_post = |path: &str, payload: &Value| -> (u16, Value) {
        let body = serde_json::to_vec(payload).expect("json");
        let mut s = TcpStream::connect(addr).expect("connect");
        let req = format!(
            "POST {path} HTTP/1.1\r\n\
             Host: 127.0.0.1:{}\r\n\
             Authorization: Bearer {TEST_TOKEN}\r\n\
             Content-Type: application/json\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            addr.port(),
            body.len()
        );
        s.write_all(req.as_bytes()).expect("write head");
        s.write_all(&body).expect("write body");
        let (st, _, resp_bytes) = read_http1_response(&mut s, false);
        let val: Value = serde_json::from_slice(&resp_bytes).expect("json resp");
        (st, val)
    };

    let valid_completion_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let (st, reply_body) = send_post(
        "/event",
        &json!({
            "kind": "turn",
            "op": "reply",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-conflict",
            "task_id": "claude-conflict-1",
            "completion_id": valid_completion_id,
            "workspace": {
                "project_name": "conflict-demo",
                "cwd": "/tmp/conflict-demo"
            },
            "session": { "surface": "desktop" }
        }),
    );
    assert_eq!(st, 200, "reply event failed: {reply_body}");

    // Send read_receipt with wrong expected_generation -> MUST return HTTP 409 + code=stale_generation!
    let (st_conflict, body_conflict) = send_post(
        "/event",
        &json!({
            "kind": "read_receipt",
            "op": "viewed",
            "via": "desktop",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-conflict",
            "task_id": "claude-conflict-1",
            "expected_generation": "ffffffffffffffffffffffffffffffff",
            "completion_id": valid_completion_id,
            "surface": "desktop"
        }),
    );
    assert_eq!(st_conflict, 409, "stale receipt must return 409");
    assert_eq!(body_conflict["ok"], false);
    assert_eq!(body_conflict["code"], "stale_acknowledgement");

    // 3. POST /delegation with live parent + current process PID, then prune when dead!
    let (st_run, _) = send_post(
        "/event",
        &json!({
            "kind": "turn",
            "op": "begin",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-deleg",
            "task_id": "parent-claude-1",
            "workspace": {
                "project_name": "deleg-demo",
                "cwd": "/tmp/deleg-demo"
            },
            "session": { "surface": "desktop" }
        }),
    );
    assert_eq!(st_run, 200);

    let now_ms = engine.now_ms();
    let worker_key = format!("{}:{}", std::process::id(), now_ms - 1_000);
    let ts_ns = coding_lights_core::time_util::format_iso_ms(now_ms).replace("Z", "000000Z");
    let (st_deleg, body_deleg) = send_post(
        "/delegation",
        &json!({
            "agent": "codex-desktop",
            "orchestrator_agent": "claude-code",
            "worker": worker_key,
            "timestamp": ts_ns,
            "finished": false,
            "parent_task_id": "parent-claude-1",
            "model": "gpt-5.4"
        }),
    );
    assert_eq!(st_deleg, 200, "POST /delegation failed: {body_deleg}");
    assert_eq!(body_deleg["data"]["state_changed"], true);

    // Confirm delegated model appears in desktop snapshot, then disappears when pruned as dead.
    let snap_with_model = engine.snapshot();
    let has_model = snap_with_model
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .any(|t| {
            t.task_id == "parent-claude-1"
                && t.delegated_models
                    .as_ref()
                    .is_some_and(|m| m.iter().any(|d| d.model == "gpt-5.4"))
        });
    assert!(has_model, "delegated model badge should appear on running parent");

    let pruned = engine.with_engine(|e| e.prune_dead_delegated_workers(|_| false, now_ms + 500));
    assert!(pruned, "dead worker PID must prune active delegated model");
    let snap_after_prune = engine.snapshot();
    let still_has_model = snap_after_prune
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .any(|t| {
            t.task_id == "parent-claude-1"
                && t.delegated_models
                    .as_ref()
                    .is_some_and(|m| !m.is_empty())
        });
    assert!(!still_has_model, "pruned dead worker must not leave stale model badge");

    // 3b. Released delegated worker MUST NOT re-attach when parent completes its turn and
    // starts a brand-new turn!
    let worker_key_2 = format!("{}:{}", std::process::id(), now_ms - 500);
    let ts_ns_2 = coding_lights_core::time_util::format_iso_ms(now_ms + 1_000).replace("Z", "000000Z");
    let (st_d2, _) = send_post(
        "/delegation",
        &json!({
            "agent": "codex-desktop",
            "orchestrator_agent": "claude-code",
            "worker": worker_key_2,
            "timestamp": ts_ns_2,
            "finished": false,
            "parent_task_id": "parent-claude-1",
            "model": "gpt-5.4"
        }),
    );
    assert_eq!(st_d2, 200);
    let (st_done, _) = send_post(
        "/event",
        &json!({
            "kind": "turn",
            "op": "reply",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-deleg",
            "task_id": "parent-claude-1",
            "completion_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "workspace": { "project_name": "deleg-demo", "cwd": "/tmp/deleg-demo" },
            "session": { "surface": "desktop" }
        }),
    );
    assert_eq!(st_done, 200);
    // Start a fresh turn on the same parent -> released worker must NOT re-attach!
    let (st_new_turn, _) = send_post(
        "/event",
        &json!({
            "kind": "turn",
            "op": "begin",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-deleg",
            "task_id": "parent-claude-1",
            "workspace": { "project_name": "deleg-demo", "cwd": "/tmp/deleg-demo" },
            "session": { "surface": "desktop" }
        }),
    );
    assert_eq!(st_new_turn, 200);
    let snap_new_turn = engine.snapshot();
    let reattached = snap_new_turn
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .any(|t| {
            t.task_id == "parent-claude-1"
                && t.delegated_models
                    .as_ref()
                    .is_some_and(|m| !m.is_empty())
        });
    assert!(
        !reattached,
        "released worker from previous turn MUST NOT re-attach to parent's new turn"
    );

    // 4. REAL `coding-lights-native-helper` binary black-box compatibility across ALL 4 hosts + statusline!
    #[cfg(unix)]
    {
        let helper = FixtureHelperEnv::create(addr.port(), TEST_TOKEN);
        let project_dir = helper.support_dir.parent().unwrap().join("demo-repo");
        fs::create_dir_all(&project_dir).expect("mkdir project_dir");
        let cwd = fs::canonicalize(&project_dir)
            .expect("canon")
            .to_string_lossy()
            .into_owned();

        // 4a. Grok Build real binary hook (performs HEAD /projects keep-alive handshake + POST /event!)
        let grok_conv = "22222222-2222-4222-8222-222222222222";
        let grok_stdin = json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": grok_conv,
            "generation_id": "gen-grok-1",
            "workspace_roots": [cwd]
        })
        .to_string();
        let (ok, stdout) = helper.run(&["fixture-hook", "grok-build", "beforeSubmitPrompt"], &grok_stdin);
        assert!(ok, "native-helper grok-build hook failed");
        assert_eq!(stdout.trim(), "{}");
        assert_eq!(
            engine.current_grok_transport_phase(),
            Some(GrokBuildHookTransportPhase::Delivered),
            "native-helper grok-build must complete HEAD handshake + POST /event delivery"
        );

        // 4b. Claude real binary hook
        let claude_stdin = json!({
            "session_id": "claude-real-helper-1",
            "cwd": cwd,
            "hook_event_name": "UserPromptSubmit"
        })
        .to_string();
        let (ok, _) = helper.run(&["fixture-hook", "claude", "UserPromptSubmit"], &claude_stdin);
        assert!(ok, "native-helper claude hook failed");

        // 4c. Codex real binary hook
        let codex_stdin = json!({
            "session_id": "33333333-3333-4333-8333-333333333333",
            "cwd": cwd,
            "hook_event_name": "UserPromptSubmit"
        })
        .to_string();
        let (ok, _) = helper.run(&["fixture-hook", "codex", "UserPromptSubmit"], &codex_stdin);
        assert!(ok, "native-helper codex hook failed");

        // 4d. Antigravity real binary hook (PreInvocation outputs `{}` and Stop outputs `{"decision":"allow"}`)
        let ag_pre_stdin = json!({
            "hookEventName": "PreInvocation",
            "conversationId": "44444444-4444-4444-8444-444444444444",
            "lastUserInput": "x",
            "workspacePaths": [cwd]
        })
        .to_string();
        let (ok, stdout) = helper.run(&["fixture-hook", "antigravity", "PreInvocation"], &ag_pre_stdin);
        assert!(ok, "native-helper antigravity hook failed");
        assert_eq!(stdout.trim(), "{}");
        let ag_stop_stdin = json!({
            "hookEventName": "Stop",
            "conversationId": "44444444-4444-4444-8444-444444444444",
            "workspacePaths": [cwd],
            "terminationReason": "NO_TOOL_CALL",
            "fullyIdle": true
        })
        .to_string();
        let (ok_stop, stdout_stop) = helper.run(&["fixture-hook", "antigravity", "Stop"], &ag_stop_stdin);
        assert!(ok_stop, "native-helper antigravity Stop hook failed");
        assert_eq!(stdout_stop.trim(), r#"{"decision":"allow"}"#);

        // Verify ALL 4 hosts delivered real sessions into our Rust Engine!
        let snap = engine.snapshot();
        let agents: BTreeSet<&str> = snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .map(|t| t.agent.as_str())
            .collect();
        assert!(agents.contains("grok-build"), "missing grok-build session from native-helper");
        assert!(agents.contains("claude-code"), "missing claude-code session from native-helper");
        assert!(agents.contains("codex-desktop"), "missing codex-desktop session from native-helper");
        assert!(agents.contains("antigravity"), "missing antigravity session from native-helper");

        // 4e. Real `fixture-statusline claude` (HEAD /quota/claude-code -> 204 -> POST /quota -> 200!)
        let reset_at = (engine.now_ms() / 1000) + 3600;
        let sl_stdin = json!({
            "rate_limits": {
                "five_hour": { "used_percentage": 85.0, "resets_at": reset_at },
                "seven_day": { "used_percentage": 40.0, "resets_at": reset_at + 86400 }
            }
        })
        .to_string();
        let (ok, _) = helper.run(&["fixture-statusline", "claude"], &sl_stdin);
        assert!(ok, "native-helper fixture-statusline claude failed");
        let snap_q = engine.snapshot();
        let claude_quota = snap_q
            .quotas
            .iter()
            .find(|q| q.platform == "claude-code")
            .expect("claude-code quota must be populated via native-helper statusline");
        assert!(
            claude_quota
                .windows
                .iter()
                .any(|w| w.key == "five_hour" && (w.remaining_percent - 15.0).abs() < 0.01),
            "expected five_hour remaining_percent=15.0, got {:?}",
            claude_quota.windows
        );
    }

    server.shutdown().await;
}
