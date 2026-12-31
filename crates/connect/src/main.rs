use coding_lights_connect::connector::{
    approve_connector, build_observation_event, check_connector_offline, connector_path,
    generate_node_sender, parse_connector, read_approved_connector, remove_owned_connector_file,
    scan_verified_custom_connectors_strict, CONNECTOR_INPUT_LIMIT, CONNECT_GUIDE_MD,
    EXAMPLE_MANIFEST_JSON,
};
use coding_lights_connect::hardware::{
    install_signal_handlers, run_demo, run_preview_live, run_simulate, run_watch,
    HARDWARE_GUIDE_MD, HARDWARE_INTERVAL_MS,
};
use coding_lights_connect::http_client::loopback_request;
use coding_lights_os_lite::private_files::{
    parse_strict_json, read_access_token_file, ACCESS_TOKEN_FILE_NAME,
};
use coding_lights_os_lite::workspace::account_home;
use serde_json::{json, Value};
use std::fs;
use std::io::{self, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

const OFFICIAL_PORT: u16 = 8765;
const DEV_PORT: u16 = 18765;

fn main() -> ExitCode {
    #[cfg(unix)]
    unsafe {
        // SAFETY: Setting restrictive umask before any filesystem write.
        libc::umask(0o077);
    }

    let args: Vec<String> = std::env::args().skip(1).collect();
    let is_hardware = args.first().map(String::as_str) == Some("hardware");
    if run(&args).is_ok() {
        ExitCode::SUCCESS
    } else {
        // Never echo host input, file contents, paths or credentials.
        let msg = if is_hardware {
            "Hardware output unavailable. See connect hardware guide."
        } else {
            "Connector rejected. Check the app version, file ownership and event mapping. See connect guide."
        };
        let _ = writeln!(io::stderr(), "{msg}");
        ExitCode::FAILURE
    }
}

fn run(args: &[String]) -> Result<(), ()> {
    if args.len() > 3 {
        return Err(());
    }
    let action = args.first().map(String::as_str).ok_or(())?;
    let value = args.get(1).map(String::as_str);
    let profile = args.get(2).map(String::as_str);

    if action == "hardware" {
        return run_hardware(value, profile);
    }
    if action == "guide" && value.is_none() {
        io::stdout()
            .write_all(CONNECT_GUIDE_MD.as_bytes())
            .map_err(|_| ())?;
        return Ok(());
    }
    if action == "draft"
        && let (Some(id), Some(name)) = (value, profile)
        && !io::stdin().is_terminal()
    {
        let raw = read_bounded_stdin()?;
        let events = parse_strict_json(&raw, false).map_err(|_| ())?;
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "id": id,
                "name": name,
                "events": events,
            }))
            .map_err(|_| ())?
        );
        if text.len() > CONNECTOR_INPUT_LIMIT {
            return Err(());
        }
        let parsed = parse_connector(&text).map_err(|_| ())?;
        check_connector_offline(&parsed, &mut io::stderr()).map_err(|_| ())?;
        io::stdout().write_all(text.as_bytes()).map_err(|_| ())?;
        return Ok(());
    }
    if action == "sender"
        && let Some(manifest_file) = value
        && profile.is_none()
    {
        let config = read_manifest_file(Path::new(manifest_file))?;
        check_connector_offline(&config, &mut io::stderr()).map_err(|_| ())?;
        let js = generate_node_sender(&config);
        io::stdout().write_all(js.as_bytes()).map_err(|_| ())?;
        return Ok(());
    }
    if action == "check" && profile.is_none() {
        let config = match value {
            Some(file) => read_manifest_file(Path::new(file))?,
            None => parse_connector(EXAMPLE_MANIFEST_JSON).map_err(|_| ())?,
        };
        check_connector_offline(&config, &mut io::stdout()).map_err(|_| ())?;
        return Ok(());
    }
    if action == "list"
        && let Some(support_arg) = value
        && profile.is_none()
    {
        let support_path = if support_arg == "installed" {
            #[cfg(target_os = "macos")]
            {
                account_home()
                    .ok_or(())?
                    .join("Library/Application Support/CodingLights")
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Err(());
            }
        } else {
            PathBuf::from(support_arg)
        };
        let report = scan_verified_custom_connectors_strict(&support_path).map_err(|err| {
            let _ = writeln!(io::stderr(), "connect list: {}", err.as_str());
        })?;
        let ids: Vec<String> = report
            .connectors
            .into_iter()
            .map(|item| item.manifest.id)
            .collect();
        let encoded = serde_json::to_string(&ids).map_err(|_| ())?;
        writeln!(io::stdout(), "{encoded}").map_err(|_| ())?;
        return Ok(());
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (value, profile);
        return Err(());
    }

    #[cfg(target_os = "macos")]
    {
        let (Some(val), Some(prof)) = (value, profile) else {
            return Err(());
        };
        let home = account_home().ok_or(())?;
        let app_support = home.join("Library/Application Support/CodingLights");
        let installed = prof == "installed";
        let support = if installed {
            app_support
        } else {
            PathBuf::from(prof)
        };
        if action == "enable" {
            let config = read_manifest_file(Path::new(val))?;
            check_connector_offline(&config, &mut io::stdout()).map_err(|_| ())?;
            approve_connector(&support, &config).map_err(|_| ())?;
            let _ = writeln!(
                io::stdout(),
                "Enabled on next app launch. No host settings changed."
            );
            return Ok(());
        }
        if action == "disable" {
            let target = connector_path(&support, val).map_err(|_| ())?;
            remove_owned_connector_file(&target).map_err(|_| ())?;
            let _ = writeln!(
                io::stdout(),
                "Local approval removed. Restart the app to forget the tool."
            );
            return Ok(());
        }
        if action != "send" || io::stdin().is_terminal() {
            return Err(());
        }
        let text = read_bounded_stdin()?;
        let port = if installed {
            OFFICIAL_PORT
        } else {
            std::env::var("CODING_LIGHT_DAEMON_PORT")
                .ok()
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|&p| p > 0)
                .unwrap_or(DEV_PORT)
        };
        send_observation(val, &support, &text, port)
    }
}

fn run_hardware(action: Option<&str>, profile: Option<&str>) -> Result<(), ()> {
    let action = action.ok_or(())?;
    install_signal_handlers();
    if action == "watch" && profile == Some("installed") && cfg!(target_os = "macos") {
        let home = account_home().ok_or(())?;
        let support = home.join("Library/Application Support/CodingLights");
        return run_watch(&support, OFFICIAL_PORT, &mut io::stdout(), None).map_err(|_| ());
    }
    if profile.is_some() {
        return Err(());
    }
    match action {
        "simulate" => run_simulate(
            &mut io::stdout(),
            Duration::from_millis(HARDWARE_INTERVAL_MS),
        )
        .map_err(|_| ()),
        "guide" => io::stdout()
            .write_all(HARDWARE_GUIDE_MD.as_bytes())
            .map_err(|_| ()),
        "demo" => run_demo(&mut io::stdout()).map_err(|_| ()),
        "preview" if !io::stdin().is_terminal() => {
            let reader = io::BufReader::new(io::stdin());
            run_preview_live(reader, &mut io::stdout()).map_err(|_| ())
        }
        _ => Err(()),
    }
}

fn read_manifest_file(path: &Path) -> Result<coding_lights_connect::connector::ConnectorManifest, ()> {
    let meta = fs::symlink_metadata(path).map_err(|_| ())?;
    if !meta.is_file() || meta.len() > CONNECTOR_INPUT_LIMIT as u64 {
        return Err(());
    }
    let raw = fs::read_to_string(path).map_err(|_| ())?;
    parse_connector(&raw).map_err(|_| ())
}

fn read_bounded_stdin() -> Result<String, ()> {
    let mut buf = Vec::new();
    io::stdin()
        .take((CONNECTOR_INPUT_LIMIT + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|_| ())?;
    if buf.len() > CONNECTOR_INPUT_LIMIT {
        return Err(());
    }
    String::from_utf8(buf).map_err(|_| ())
}

fn send_observation(id: &str, support: &Path, text: &str, port: u16) -> Result<(), ()> {
    if port == 0 || text.len() > CONNECTOR_INPUT_LIMIT {
        return Err(());
    }
    let manifest = read_approved_connector(support, id).map_err(|_| ())?;
    let payload = build_observation_event(&manifest, text).map_err(|_| ())?;
    let body = serde_json::to_vec(&payload).map_err(|_| ())?;
    let token = read_access_token_file(&support.join(ACCESS_TOKEN_FILE_NAME)).map_err(|_| ())?;
    let reply = loopback_request(
        "POST",
        port,
        "/event",
        &token,
        Some(&body),
        Duration::from_millis(1000),
        64 * 1024,
    )
    .map_err(|_| ())?;
    if !(200..300).contains(&reply.status) {
        return Err(());
    }
    let parsed: Value = serde_json::from_slice(&reply.body).map_err(|_| ())?;
    if parsed.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(())
    } else {
        Err(())
    }
}
