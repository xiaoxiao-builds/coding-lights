pub use coding_lights_core::connector::{
    is_reserved_connector_label, is_valid_connector_name, is_valid_event_name, is_valid_tool_id,
    ConnectorManifest, CONNECTOR_INPUT_LIMIT, CONNECTOR_LIMIT, CONNECTOR_SUFFIX,
    LIFECYCLE_STATUSES,
};
use coding_lights_core::hosts::{connector_completion_id, connector_task_id, sha256_hex, ToolRegistry};
use coding_lights_core::ingress::validate_incoming_event;
use coding_lights_core::model::Decision;
use coding_lights_core::projections::{build_desktop_projects, live_rows};
use coding_lights_core::reduce::reduce_event;
use coding_lights_core::store::CoreStore;
use coding_lights_core::types::{event_conflict_code, status_to_color, EventPlatform};
pub use coding_lights_os_lite::connectors::{
    is_strict_private_dir, normalize_connector_label_key, parse_connector,
    scan_verified_custom_connectors, scan_verified_custom_connectors_strict, ConnectorScanError,
};
use coding_lights_os_lite::private_files::{
    parse_strict_json, read_private_text_file_status, PrivateReadStatus,
};
use coding_lights_os_lite::workspace::resolve_project_identity;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs::{self, Metadata};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

pub const CONNECT_GUIDE_MD: &str = include_str!("../../../docs/CONNECT.md");
pub const EXAMPLE_MANIFEST_JSON: &str =
    include_str!("../../../skills/coding-lights-platform-parity/references/connector.example.json");
const STANDALONE_REPORTER_MJS: &str = include_str!("standalone_reporter.mjs");

/// Strict ASCII identifier `[A-Za-z0-9_.:-]+` (1..=256 bytes).
fn is_valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn is_valid_connector_tty(raw: &str) -> bool {
    let rest = raw.strip_prefix("/dev/").unwrap_or(raw);
    let Some(digits) = rest.strip_prefix("ttys") else {
        return false;
    };
    (3..=6).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
}

/// Converts a structured connector observation line into the canonical Coding Lights event JSON,
/// with bit-for-bit SHA-256 `task_id` and `completion_id` compatibility (`tests/fixtures/identity-compat.json`).
pub fn build_observation_event(config: &ConnectorManifest, text: &str) -> Result<Value, &'static str> {
    let val = parse_strict_json(text, false)?;
    let obj = val.as_object().ok_or("Invalid structured observation")?;
    const ALLOWED: [&str; 5] = ["event", "session", "cwd", "completion", "tty"];
    if !obj.keys().all(|k| ALLOWED.contains(&k.as_str())) {
        return Err("Invalid structured observation");
    }
    let event_name = obj
        .get("event")
        .and_then(Value::as_str)
        .ok_or("Invalid structured observation")?;
    let status = config
        .events
        .get(event_name)
        .ok_or("Invalid structured observation")?;
    let session = obj
        .get("session")
        .and_then(Value::as_str)
        .filter(|s| is_valid_identifier(s))
        .ok_or("Invalid structured observation")?;
    let cwd = obj
        .get("cwd")
        .and_then(Value::as_str)
        .ok_or("Invalid structured observation")?;
    let cwd_path = Path::new(cwd);
    if !cwd_path.is_absolute() || !fs::metadata(cwd_path).is_ok_and(|m| m.is_dir()) {
        return Err("Invalid structured observation");
    }
    let tty = match obj.get("tty") {
        None => None,
        Some(Value::String(s)) if is_valid_connector_tty(s) => {
            Some(s.strip_prefix("/dev/").unwrap_or(s).to_owned())
        }
        _ => return Err("Invalid structured observation"),
    };
    let done = status == "waiting_confirm";
    let completion = match obj.get("completion") {
        Some(Value::String(s)) if done && is_valid_identifier(s) => Some(s.as_str()),
        None if !done => None,
        _ => return Err("Invalid result identity"),
    };
    let project = resolve_project_identity(cwd).ok_or("Invalid project")?;
    let task_id = connector_task_id(&config.id, &project.project_id, session);

    let mut ev = json!({
        "agent": config.id,
        "via": "connector",
        "platform": if cfg!(windows) { "windows" } else { "macos" },
        "project_id": project.project_id,
        "task_id": task_id,
        "workspace": {
            "project_name": project.project_name,
            "cwd": project.project_path,
        },
    });
    if let Some(t) = tty {
        ev["session"] = json!({ "surface": "terminal", "terminal_tty": t });
    }
    match status.as_str() {
        "presence" => {
            ev["kind"] = json!("session");
            ev["op"] = json!("presence");
            ev["scope"] = json!("project");
        }
        "inactive" => {
            ev["kind"] = json!("session");
            ev["op"] = json!("end");
        }
        "running" => {
            ev["kind"] = json!("turn");
            ev["op"] = json!("begin");
        }
        "waiting_approval" => {
            ev["kind"] = json!("turn");
            ev["op"] = json!("attention");
            ev["attention"] = json!("approval");
        }
        "waiting_input" => {
            ev["kind"] = json!("turn");
            ev["op"] = json!("attention");
            ev["attention"] = json!("input");
        }
        "waiting_confirm" => {
            let cid = connector_completion_id(&task_id, completion.expect("validated"));
            ev["kind"] = json!("turn");
            ev["op"] = json!("reply");
            ev["completion_id"] = json!(cid);
        }
        "idle" => {
            ev["kind"] = json!("turn");
            ev["op"] = json!("idle");
        }
        "failed" => {
            ev["kind"] = json!("turn");
            ev["op"] = json!("fail");
            ev["failure"] = json!("failed");
        }
        _ => return Err("Unsupported connector lifecycle status"),
    }
    Ok(ev)
}

/// Generates the standalone Node.js `bind(helper)` sender module for a connector manifest.
pub fn generate_node_sender(config: &ConnectorManifest) -> String {
    let reporter = STANDALONE_REPORTER_MJS
        .replacen("export function createReporter", "function createReporter", 1);
    let id_json = serde_json::to_string(&config.id).expect("id serializes");
    let events_json = serde_json::to_string(&config.events).expect("events serialize");
    format!(
        "{reporter}\nexport function bind(helper) {{\n  const send = createReporter(helper, {id_json});\n  const handlers = Object.create(null);\n  for (const [event, status] of Object.entries({events_json})) {{\n    handlers[event] = row => {{\n      const {{session, cwd, completion, tty}} = row ?? {{}};\n      const done = status === \"waiting_confirm\";\n      if (done && !completion) return;\n      send({{event, session, cwd, tty, completion: done ? completion : undefined}});\n    }};\n  }}\n  return handlers;\n}}\n"
    )
}

/// Offline connector verification directly against `crates/core` (zero Node.js, zero network!).
/// Verifies a connector manifest offline against the pure-Rust state core.
pub fn check_connector_offline<W: Write>(
    config: &ConnectorManifest,
    out: &mut W,
) -> Result<(), &'static str> {
    let mut nonce = [0u8; 16];
    getrandom::getrandom(&mut nonce).map_err(|_| "randomness failed")?;
    let temp_cwd = std::env::temp_dir().join(format!("cl-example-{:032x}", u128::from_be_bytes(nonce)));
    fs::create_dir(&temp_cwd).map_err(|_| "temp dir creation failed")?;
    let cwd_str = temp_cwd.to_string_lossy().into_owned();

    let result = run_offline_check_in_dir(config, &cwd_str, out);
    let _ = fs::remove_dir(&temp_cwd);
    result
}

fn run_offline_check_in_dir<W: Write>(
    config: &ConnectorManifest,
    cwd: &str,
    out: &mut W,
) -> Result<(), &'static str> {
    let mut registry = ToolRegistry::new();
    registry.register_extension(config.id.clone(), config.name.clone());
    let mut store = CoreStore::default();
    store.sync_tool_info(&registry);
    let jump_secret = [0x42u8; 32];
    let default_platform = if cfg!(windows) {
        EventPlatform::Windows
    } else {
        EventPlatform::Macos
    };
    let mut now_ms: i64 = 1_780_308_000_000;
    let mut seed_seq: u64 = 0;

    let apply_event = |store: &mut CoreStore,
                       payload: &Value,
                       seed_seq: &mut u64,
                       now_ms: &mut i64|
     -> Result<(), Option<&'static str>> {
        *seed_seq += 1;
        *now_ms += 100;
        let seed = sha256_hex(format!("connect-check:{seed_seq}").as_bytes());
        store.advance_commit_seed(&seed[..32]);
        let obs = validate_incoming_event(payload, &registry, default_platform, *now_ms)
            .map_err(|_| None)?;
        match reduce_event(store, &obs, *now_ms) {
            Decision::Apply { changes, .. } => {
                store.apply_changes(*changes, *now_ms);
                Ok(())
            }
            Decision::Ignore { outcome } if outcome.ok => Ok(()),
            Decision::Ignore { outcome } => Err(event_conflict_code(outcome.error.as_deref())),
            Decision::Reject { error, .. } => Err(event_conflict_code(Some(error.as_str()))),
        }
    };

    let verify = |store: &CoreStore, body: &Value, expected_status: &str, ts: i64| -> Result<Option<coding_lights_core::types::DesktopTask>, &'static str> {
        let rows = live_rows(store, ts, false, None);
        let projects = build_desktop_projects(store, &registry, &rows, &BTreeSet::new(), &jump_secret);
        let agent = body["agent"].as_str().unwrap_or("");
        let task_id = body["task_id"].as_str().unwrap_or("");
        let found = projects
            .into_iter()
            .flat_map(|p| p.tasks.into_iter())
            .find(|t| t.agent == agent && t.task_id == task_id);
        if expected_status == "inactive" {
            if found.is_some() {
                return Err("expected inactive task to be removed");
            }
            return Ok(None);
        }
        let task = found.ok_or("expected task missing from projection")?;
        if task.current_status != expected_status
            || task.current_color != status_to_color(expected_status)
        {
            return Err("task status or color mismatch");
        }
        Ok(Some(task))
    };

    let start_event = config
        .events
        .iter()
        .find(|(_, s)| s.as_str() == "running")
        .map(|(k, _)| k.clone());

    for (event_name, status) in &config.events {
        let observe = |name: &str, session: &str, completion: Option<&str>| -> Result<Value, &'static str> {
            let mut row = json!({ "event": name, "cwd": cwd, "session": session });
            if let Some(c) = completion {
                row["completion"] = json!(c);
            }
            build_observation_event(config, &row.to_string())
        };

        let payload = observe(
            event_name,
            event_name,
            (status == "waiting_confirm").then_some("result-1"),
        )?;

        if status == "inactive" {
            let begin = json!({
                "kind": "turn",
                "op": "begin",
                "via": "connector",
                "agent": payload["agent"],
                "platform": payload["platform"],
                "project_id": payload["project_id"],
                "task_id": payload["task_id"],
                "workspace": payload["workspace"],
            });
            apply_event(&mut store, &begin, &mut seed_seq, &mut now_ms)
                .map_err(|_| "begin failed")?;
            verify(&store, &begin, "running", now_ms)?;
        }

        apply_event(&mut store, &payload, &mut seed_seq, &mut now_ms)
            .map_err(|_| "event failed")?;
        let task_opt = verify(&store, &payload, status, now_ms)?;
        let color_str = task_opt
            .as_ref()
            .map_or("removed", |t| t.current_color.as_str());
        let _ = writeln!(out, "{event_name} {status} {color_str}");

        if status == "waiting_approval" || status == "waiting_input" {
            let task = task_opt.as_ref().ok_or("missing attention task")?;
            let viewed = json!({
                "agent": config.id,
                "platform": default_platform.as_str(),
                "project_id": task.project_id,
                "task_id": task.task_id,
                "kind": "read_receipt",
                "op": "viewed",
                "via": "desktop",
                "expected_generation": task.generation,
                "surface": "desktop",
            });
            let conflict = apply_event(&mut store, &viewed, &mut seed_seq, &mut now_ms);
            if conflict.err().flatten().is_none() {
                return Err("expected 409 conflict on viewed reply for attention");
            }
            verify(&store, &payload, status, now_ms)?;
        }

        if status != "waiting_confirm" {
            continue;
        }
        let task = task_opt.as_ref().ok_or("missing completion task")?;
        let sibling_session = sha256_hex(
            serde_json::to_string(&("sibling", event_name))
                .expect("tuple")
                .as_bytes(),
        );
        let sibling = observe(event_name, &sibling_session, Some("result-1"))?;
        apply_event(&mut store, &sibling, &mut seed_seq, &mut now_ms)
            .map_err(|_| "sibling failed")?;
        verify(&store, &sibling, "waiting_confirm", now_ms)?;

        let ack = json!({
            "agent": config.id,
            "platform": default_platform.as_str(),
            "project_id": task.project_id,
            "task_id": task.task_id,
            "kind": "read_receipt",
            "op": "viewed",
            "via": "desktop",
            "expected_generation": task.generation,
            "completion_id": task.completion_id,
            "surface": "desktop",
        });
        apply_event(&mut store, &ack, &mut seed_seq, &mut now_ms).map_err(|_| "ack failed")?;
        verify(&store, &payload, "confirmed", now_ms)?;
        verify(&store, &sibling, "waiting_confirm", now_ms)?;

        // Replay of acknowledged completion must remain quiet (confirmed).
        apply_event(&mut store, &payload, &mut seed_seq, &mut now_ms)
            .map_err(|_| "replay failed")?;
        verify(&store, &payload, "confirmed", now_ms)?;

        if let Some(ref start_ev) = start_event {
            let running_ev = observe(start_ev, event_name, None)?;
            apply_event(&mut store, &running_ev, &mut seed_seq, &mut now_ms)
                .map_err(|_| "running restart failed")?;
            verify(&store, &running_ev, "running", now_ms)?;
        }

        let next_reply = observe(event_name, event_name, Some("result-2"))?;
        apply_event(&mut store, &next_reply, &mut seed_seq, &mut now_ms)
            .map_err(|_| "next reply failed")?;
        verify(&store, &next_reply, "waiting_confirm", now_ms)?;

        // Stale ack MUST conflict (409) and leave task waiting_confirm.
        let stale = apply_event(&mut store, &ack, &mut seed_seq, &mut now_ms);
        if stale.err().flatten().is_none() {
            return Err("expected 409 conflict for stale ack");
        }
        verify(&store, &payload, "waiting_confirm", now_ms)?;
        let _ = writeln!(
            out,
            "{event_name} replay quiet, next reply yellow, stale receipt rejected, other session still yellow"
        );
    }

    let mapped: BTreeSet<&str> = config.events.values().map(String::as_str).collect();
    let mapped_list: Vec<&str> = mapped.iter().copied().collect();
    let missing: Vec<&str> = LIFECYCLE_STATUSES
        .iter()
        .copied()
        .filter(|s| !mapped.contains(*s))
        .collect();
    let _ = writeln!(out, "Offline checks passed for {}", mapped_list.join(", "));
    if !missing.is_empty() {
        let _ = writeln!(out, "Not mapped by this connector {}", missing.join(", "));
    }
    let _ = writeln!(
        out,
        "Still unverified in the host: event delivery, automatic read receipts and exact session navigation."
    );
    let _ = writeln!(
        out,
        "Ask the owner before enabling a connector or changing host settings."
    );
    Ok(())
}

pub fn connector_directory(support: &Path, create: bool) -> io::Result<PathBuf> {
    if !support.is_absolute() || !is_strict_private_dir(support) {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "Expected private app support folder",
        ));
    }
    let dir = support.join("connectors");
    if create && fs::symlink_metadata(&dir).is_err() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&dir)?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir(&dir)?;
        }
    }
    if !is_strict_private_dir(&dir) {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "Expected private connector folder",
        ));
    }
    Ok(dir)
}

pub fn connector_path(support: &Path, id: &str) -> io::Result<PathBuf> {
    if !is_valid_tool_id(id) {
        return Err(io::Error::new(ErrorKind::InvalidInput, "Invalid connector ID"));
    }
    Ok(connector_directory(support, false)?.join(format!("{id}{CONNECTOR_SUFFIX}")))
}

pub fn read_approved_connector(support: &Path, id: &str) -> Result<ConnectorManifest, &'static str> {
    let path = connector_path(support, id).map_err(|_| "Missing or unsafe connector")?;
    let text = match read_private_text_file_status(&path, CONNECTOR_INPUT_LIMIT) {
        PrivateReadStatus::Read(t) => t,
        _ => return Err("Missing or unsafe connector"),
    };
    let manifest = parse_connector(&text)?;
    if manifest.id != id {
        return Err("Mismatched connector ID");
    }
    Ok(manifest)
}

pub fn approve_connector(support: &Path, config: &ConnectorManifest) -> io::Result<PathBuf> {
    let dir = connector_directory(support, true)?;
    // Serialize concurrent approvals on Unix via exclusive flock on the connectors directory
    // so two simultaneous calls cannot race past CONNECTOR_LIMIT (32) or collide on labels.
    #[cfg(unix)]
    let _dir_lock = {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;
        let lock_file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&dir)?;
        // SAFETY: Valid open directory descriptor locked with exclusive flock; unlocked on drop.
        if unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX) } != 0 {
            return Err(io::Error::last_os_error());
        }
        lock_file
    };

    let scan = scan_verified_custom_connectors_strict(support).map_err(|err| match err {
        ConnectorScanError::LimitExceeded => io::Error::other("connector limit reached"),
        other => io::Error::new(ErrorKind::PermissionDenied, other.as_str()),
    })?;
    let new_id_key = normalize_connector_label_key(&config.id);
    let new_name_key = normalize_connector_label_key(&config.name);
    let mut seen_labels = BTreeSet::new();
    for existing in &scan.connectors {
        seen_labels.insert(normalize_connector_label_key(&existing.manifest.id));
        seen_labels.insert(normalize_connector_label_key(&existing.manifest.name));
    }
    if seen_labels.contains(&new_id_key) || seen_labels.contains(&new_name_key) {
        return Err(io::Error::new(
            ErrorKind::AlreadyExists,
            "connector id or display name conflicts with an already approved connector",
        ));
    }
    if scan.raw_connector_entry_count >= CONNECTOR_LIMIT {
        return Err(io::Error::other("connector limit reached"));
    }
    let file_path = dir.join(format!("{}{CONNECTOR_SUFFIX}", config.id));
    let bytes = serde_json::to_vec(config).map_err(io::Error::other)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&file_path)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&file_path)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
    }
    Ok(file_path)
}

/// Quarantine-staged safe removal of an owned single-link connector file
/// Safely removes a user-owned connector file with inode-verified quarantine rollback.
pub fn remove_owned_connector_file(file: &Path) -> io::Result<()> {
    let before = inspect_owned_file(file)?;
    let parent = file.parent().ok_or(ErrorKind::InvalidInput)?;
    let mut nonce = [0u8; 8];
    getrandom::getrandom(&mut nonce).map_err(|_| io::Error::other("randomness failed"))?;
    let quarantine = parent.join(format!(".cl-rm-{:016x}", u64::from_be_bytes(nonce)));
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&quarantine)?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(&quarantine)?;
    }
    let staged = quarantine.join("target");
    if let Err(err) = fs::rename(file, &staged) {
        let _ = fs::remove_dir(&quarantine);
        return Err(err);
    }
    let verified = inspect_owned_file(&staged)
        .ok()
        .is_some_and(|after| same_identity_across_rename(&before, &after));
    if !verified {
        let _ = fs::hard_link(&staged, file).and_then(|()| {
            let _ = fs::remove_file(&staged);
            fs::remove_dir(&quarantine)
        });
        return Err(io::Error::new(ErrorKind::PermissionDenied, "File ownership mismatch"));
    }
    fs::remove_file(&staged)?;
    fs::remove_dir(&quarantine)?;
    Ok(())
}

fn inspect_owned_file(file: &Path) -> io::Result<Metadata> {
    let meta = fs::symlink_metadata(file)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !meta.is_file() || meta.nlink() != 1 || meta.uid() != unsafe { libc::geteuid() } {
            return Err(io::Error::new(ErrorKind::PermissionDenied, "File ownership mismatch"));
        }
    }
    #[cfg(not(unix))]
    {
        if !meta.is_file() {
            return Err(io::Error::new(ErrorKind::PermissionDenied, "File ownership mismatch"));
        }
    }
    Ok(meta)
}

fn same_identity_across_rename(before: &Metadata, after: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        before.dev() == after.dev()
            && before.ino() == after.ino()
            && before.mode() == after.mode()
            && before.uid() == after.uid()
            && before.nlink() == after.nlink()
            && before.size() == after.size()
            && before.mtime() == after.mtime()
            && before.mtime_nsec() == after.mtime_nsec()
    }
    #[cfg(not(unix))]
    {
        before.len() == after.len() && before.modified().ok() == after.modified().ok()
    }
}
