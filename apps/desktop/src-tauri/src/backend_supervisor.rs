// The worker owns both Child handles. Only the App owns their stdin writers.
use super::daemon_probe::{daemon_port, loopback_json, post_loopback_json};
use std::{
    env, io::{self, BufReader, Read, Write},
    os::unix::process::CommandExt,
    path::PathBuf, process::{Child, Command, Stdio},
    sync::{mpsc::{self, Receiver, Sender}, Arc, Mutex}, thread,
    time::{Duration, Instant},
};

const BACKOFF: [u64; 4] = [2, 5, 15, 30];

struct Retry {
    failures: usize,
    next: Instant,
}

impl Retry {
    fn new() -> Self { Self { failures: 0, next: Instant::now() } }

    fn failed(&mut self, uptime: Duration) {
        if uptime >= Duration::from_secs(300) { self.failures = 0; }
        self.next = Instant::now() + Duration::from_secs(BACKOFF[self.failures]);
        self.failures = (self.failures + 1).min(BACKOFF.len() - 1);
    }
}

fn resolve_dev_node(root: &std::path::Path) -> Option<PathBuf> {
    if let Some(explicit) = env::var_os("CODING_LIGHT_NODE_BIN").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(explicit));
    }
    if let Some(paths) = env::var_os("PATH") {
        for dir in env::split_paths(&paths) {
            let candidate = dir.join("node");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let local = root.join(".toolchain/javascript/node/bin/node");
    if local.is_file() {
        return Some(local);
    }
    None
}

pub(super) struct Config {
    root: PathBuf,
    node: PathBuf,
    support: PathBuf,
    token: PathBuf,
    config: PathBuf,
    port: u16,
    bundled_helper: Option<(PathBuf, String)>,
    search_roots: Option<std::ffi::OsString>,
}

impl Config {
    pub(super) fn load(official: bool) -> Result<Self, String> {
        let current = env::current_exe().map_err(|_| "runtime-unavailable")?;
        let contents = current.parent().filter(|p| p.ends_with("Contents/MacOS"))
            .and_then(|p| p.parent()).filter(|p| p.parent().and_then(|app| app.extension())
                == Some(std::ffi::OsStr::new("app")));
        let bundled = contents.map(|p| p.join("Resources/runtime")).filter(|p| p.is_dir());
        let root = match (env::var_os("CODING_LIGHT_RUNTIME_ROOT"), bundled) {
            (Some(root), _) => PathBuf::from(root),
            (None, Some(root)) => root,
            (None, None) if !official && contents.is_none() => PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize()
                .map_err(|_| "runtime-unavailable")?,
            _ => return Err("runtime-unavailable".into()),
        };
        let bundled_helper = if root.ends_with("Contents/Resources/runtime") {
            let binding = root.join("config/native-helper.sha256");
            if binding.canonicalize().ok().as_ref() != Some(&binding)
                || !binding.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() == 65) {
                return Err("runtime-unavailable".into());
            }
            let digest = std::fs::read_to_string(binding)
                .map_err(|_| "runtime-unavailable")?;
            let digest = digest.strip_suffix('\n').ok_or("runtime-unavailable")?;
            if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
                return Err("runtime-unavailable".into());
            }
            Some((root.join("native-helper/coding-lights-native-helper"), digest.to_owned()))
        } else { None };
        let node = if bundled_helper.is_some() { root.join("bin/node") } else {
            resolve_dev_node(&root).ok_or("runtime-unavailable")?
        };
        let support = super::coding_lights_app_support_dir()?;
        let token = super::daemon_access::daemon_access_token_path()?;
        let config = env::var_os("CODING_LIGHT_RUNTIME_CONFIG_FILE").map(PathBuf::from)
            .unwrap_or_else(|| support.join(crate::runtime_config::RUNTIME_CONFIG_FILE));
        if !root.is_absolute() || !node.is_absolute() || !config.is_absolute()
            || token != support.join("daemon-access-token")
            || env::var_os("CODING_LIGHT_ACCESS_TOKEN").is_some_and(|value| !value.is_empty()) {
            return Err("runtime-unavailable".into());
        }
        super::runtime_config::prepare_backend_support(&support)?;
        let search_roots = if bundled_helper.is_some() {
            Some(super::runtime_config::installed_search_roots(&support)?)
        } else { env::var_os("CODING_LIGHT_PROJECT_SEARCH_ROOTS") };
        Ok(Self { root, node, support, token, config, bundled_helper, search_roots, port: daemon_port(official) })
    }

    fn spawn(&self, daemon: bool) -> io::Result<Managed> {
        let mut command = Command::new(&self.node);
        command.current_dir(&self.root).process_group(0)
            .arg(self.root.join(if daemon { "packages/daemon/dist/server.js" }
                else { "packages/platform/src/macos/monitor-supervisor.mjs" }))
            .arg("--parent-eof").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("CODING_LIGHT_RUNTIME_ROOT", &self.root)
            .env("CODING_LIGHT_APP_SUPPORT_DIR", &self.support)
            .env("CODING_LIGHT_SUPPORT_DIR", &self.support)
            .env("CODING_LIGHT_ACCESS_TOKEN_FILE", &self.token)
            .env("CODING_LIGHT_RUNTIME_CONFIG_FILE", &self.config)
            .env("CODING_LIGHT_DAEMON_PORT", self.port.to_string())
            .env("CODING_LIGHT_DAEMON_URL", format!("http://127.0.0.1:{}/event", self.port))
            .env("CODING_LIGHT_DAEMON_EVENT_URL", format!("http://127.0.0.1:{}/event", self.port))
            .env("CODING_LIGHT_PS_BIN", "/bin/ps").env("CODING_LIGHT_LSOF_BIN", "/usr/sbin/lsof")
            .env("CODING_LIGHT_SCUTIL_BIN", "/usr/bin/scutil").env("CODING_LIGHT_LOCKF_BIN", "/usr/bin/lockf");
        for key in ["HOME", "TMPDIR", "CODING_LIGHT_RUNTIME_PROFILE",
            "CODING_LIGHT_NATIVE_HELPER", "CODING_LIGHT_NATIVE_HELPER_SHA256"] {
            if let Some(value) = env::var_os(key) { command.env(key, value); }
        }
        if let Some(roots) = &self.search_roots { command.env("CODING_LIGHT_PROJECT_SEARCH_ROOTS", roots); }
        if let Some((path, digest)) = &self.bundled_helper {
            command.env("CODING_LIGHT_NATIVE_HELPER", path).env("CODING_LIGHT_NATIVE_HELPER_SHA256", digest);
        }
        if daemon && self.port == 18765 { command.arg("--allow-development-origins"); }
        if !daemon { command.arg("--claude-publisher-support").arg(&self.support); }
        let mut child = command.spawn()?;
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        thread::spawn(move || drain_notices(stdout, tx));
        Ok(Managed { child, lines, started: Instant::now() })
    }

    fn healthy(&self) -> bool {
        loopback_json(&self.token, self.port, "/health").is_some_and(|value|
            value["ok"] == true && matches!(value["status"].as_str(), Some("running" | "degraded")))
    }

    fn report_monitor_unhealthy(&self) -> bool {
        post_loopback_json(
            &self.token,
            self.port,
            "/monitor-health",
            r#"{"lane":"monitor","healthy":false}"#,
        )
    }
}

// Each notice latches until this child exits. Bound both the line and the
// queue, but keep draining the pipe so unrelated output cannot break it.
fn drain_notices(stdout: impl Read, tx: Sender<&'static str>) {
    let mut pending = vec!["listening", "publisher-unavailable", "wake-unavailable"];
    let mut line = Vec::with_capacity(128);
    for byte in BufReader::new(stdout).bytes().map_while(Result::ok) {
        if byte != b'\n' {
            if line.len() < 128 { line.push(byte); }
            continue;
        }
        let value = line.strip_suffix(b"\r").unwrap_or(&line);
        if let Some(index) = pending.iter().position(|s| s.as_bytes() == value) {
            if tx.send(pending.swap_remove(index)).is_err() { break; }
        }
        line.clear();
    }
}

struct Managed {
    child: Child,
    lines: Receiver<&'static str>,
    started: Instant,
}

impl Managed {
    // Observe termination without reaping. The PID remains reserved as our
    // process-group identity until remaining helpers have been signalled.
    fn exit_status(&self) -> io::Result<Option<i32>> {
        loop {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let result = unsafe {
                libc::waitid(libc::P_PID, self.child.id(), &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT)
            };
            if result == 0 {
                if info.si_pid == 0 { return Ok(None); }
                // Only a normal exit can report the daemon's port conflict code.
                return Ok(Some(if info.si_code == libc::CLD_EXITED { info.si_status } else { -1 }));
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted { return Err(error); }
        }
    }

    fn stop(mut self) {
        drop(self.child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match self.exit_status() {
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
                Err(error) if error.raw_os_error() == Some(libc::ECHILD) => return,
                _ => break,
            }
        }
        unsafe { libc::kill(-(self.child.id() as i32), libc::SIGKILL); }
        let _ = self.child.wait();
    }

}

enum WorkerCommand {
    Stop,
    Wake(&'static str),
}

pub(super) struct Supervisor {
    worker: Mutex<Option<(Sender<WorkerCommand>, thread::JoinHandle<()>)>>,
    notice: Arc<Mutex<&'static str>>,
}

impl Supervisor {
    pub(super) fn start(config: Result<Config, String>, changed: impl Fn() + Send + 'static) -> Self {
        let notice = Arc::new(Mutex::new(""));
        let state = notice.clone();
        let (tx, commands) = mpsc::channel();
        let worker = thread::spawn(move || {
            let report = |value| {
                let mut current = state.lock().unwrap();
                if *current != value {
                    *current = value;
                    drop(current);
                    changed();
                }
            };
            match config {
                Ok(config) => supervise(&config, commands, report),
                Err(_) => report("runtime-unavailable"),
            }
        });
        Self { worker: Mutex::new(Some((tx, worker))), notice }
    }

    pub(super) fn notice(&self) -> &'static str { *self.notice.lock().unwrap() }

    pub(super) fn wake_lane(&self, lane: &'static str) {
        let worker = self.worker.lock().unwrap_or_else(|error| error.into_inner());
        if let Some((tx, _)) = worker.as_ref() {
            let _ = tx.send(WorkerCommand::Wake(lane));
        }
    }

    pub(super) fn stop(&self) {
        let mut worker = self.worker.lock().unwrap();
        if let Some((tx, join)) = worker.take() {
            let _ = tx.send(WorkerCommand::Stop);
            let _ = join.join();
        }
    }
}

fn forward_wake(monitor: &mut Option<Managed>, lane: &'static str) {
    if let Some(child) = monitor.as_mut() {
        if let Some(stdin) = child.child.stdin.as_mut() {
            let _ = writeln!(stdin, "wake {lane}");
            let _ = stdin.flush();
        }
    }
}

fn supervise(config: &Config, commands: Receiver<WorkerCommand>, report: impl Fn(&'static str)) {
    let mut daemon: Option<Managed> = None;
    let mut monitor: Option<Managed> = None;
    let mut daemon_retry = Retry::new();
    let mut monitor_retry = Retry::new();
    let mut listening = false;
    let mut wake_failed = false;
    let mut publisher_failed = false;
    let mut pending_monitor_unhealthy = false;
    let drain_commands = |monitor: &mut Option<Managed>| -> bool {
        loop {
            match commands.try_recv() {
                Ok(WorkerCommand::Wake(lane)) => forward_wake(monitor, lane),
                Ok(WorkerCommand::Stop) | Err(mpsc::TryRecvError::Disconnected) => return true,
                Err(mpsc::TryRecvError::Empty) => return false,
            }
        }
    };
    loop {
        if drain_commands(&mut monitor) { break; }
        if daemon.is_none() && Instant::now() >= daemon_retry.next {
            match config.spawn(true) {
                Ok(child) => daemon = Some(child),
                Err(_) => { report("runtime-unavailable"); daemon_retry.failed(Duration::ZERO); }
            }
        }
        if let Some(child) = daemon.as_mut() {
            let exit = child.exit_status();
            let mut failure = match exit {
                Ok(Some(98)) => Some("port-occupied"),
                Ok(None) => None,
                _ => Some("daemon-exited"),
            };
            if failure.is_none() && !listening {
                if child.lines.try_recv() == Ok("listening") {
                    listening = config.healthy() && matches!(child.exit_status(), Ok(None));
                    if listening { child.started = Instant::now(); }
                    else { failure = Some("health-failed"); }
                } else if child.started.elapsed() >= Duration::from_secs(10) {
                    failure = Some("health-failed");
                }
            }
            if let Some(error) = failure {
                report(error);
                if let Some(old) = monitor.take() { old.stop(); }
                let old = daemon.take().unwrap();
                daemon_retry.failed(old.started.elapsed());
                old.stop();
                listening = false;
                pending_monitor_unhealthy = false;
                monitor_retry = Retry::new();
            }
        }
        if drain_commands(&mut monitor) { break; }
        if listening && pending_monitor_unhealthy && monitor.is_none() && config.report_monitor_unhealthy() {
            pending_monitor_unhealthy = false;
        }
        if listening && !pending_monitor_unhealthy && monitor.is_none() && Instant::now() >= monitor_retry.next {
            match config.spawn(false) {
                Ok(child) => {
                    monitor = Some(child);
                    wake_failed = false;
                    publisher_failed = false;
                    // Never clear monitor degradation merely because the child spawned;
                    // the monitor clears it after completing a real healthy poll.
                    report("");
                }
                Err(_) => {
                    pending_monitor_unhealthy = !config.report_monitor_unhealthy();
                    report("monitor-exited");
                    monitor_retry.failed(Duration::ZERO);
                }
            }
        }
        if let Some(child) = monitor.as_mut() {
            for line in child.lines.try_iter() {
                match line {
                    "publisher-unavailable" => publisher_failed = true,
                    "wake-unavailable" => wake_failed = true,
                    _ => continue,
                }
                report(match (publisher_failed, wake_failed) {
                    (true, true) => "publisher-and-wake-unavailable",
                    (true, false) => "publisher-unavailable",
                    _ => "wake-unavailable",
                });
            }
            if !matches!(child.exit_status(), Ok(None)) {
                pending_monitor_unhealthy = !config.report_monitor_unhealthy();
                report("monitor-exited");
                let old = monitor.take().unwrap();
                monitor_retry.failed(old.started.elapsed());
                old.stop();
            }
        }
        match commands.recv_timeout(Duration::from_millis(250)) {
            Ok(WorkerCommand::Wake(lane)) => forward_wake(&mut monitor, lane),
            Ok(WorkerCommand::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
    if let Some(child) = monitor { child.stop(); }
    if let Some(child) = daemon { child.stop(); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead;

    #[test]
    fn long_or_repeated_child_output_cannot_hide_later_notices() {
        let (tx, rx) = mpsc::channel();
        let output = "publisher-unavailable\n".repeat(1000)
            + &"x".repeat(8192) + "listening\n\x00\nwake-unavailable\r\n";
        drain_notices(output.as_bytes(), tx);
        assert_eq!(rx.into_iter().collect::<Vec<_>>(), ["publisher-unavailable", "wake-unavailable"]);
    }

    // Launched as a separate process by the lifecycle fixture so that SIGKILL
    // actually closes the kernel lease and both writers, without running Drop.
    #[test]
    #[ignore = "child entry of the managed_backend_lifecycle test"]
    fn isolated_app_host() {
        let value = |key| env::var(key).unwrap();
        let addr = value("CL_FIXTURE_LEASE").parse().unwrap();
        let _lease = crate::desktop_singleton::acquire_at(addr).unwrap().expect("fixture lease busy");
        let mut config = Config::load(false).expect("resolve isolated App backend");
        if env::var_os("CODING_LIGHT_RUNTIME_ROOT").is_none() {
            assert!(config.bundled_helper.is_some());
            assert_eq!(config.node, config.root.join("bin/node"));
        }
        config.port = value("CL_FIXTURE_PORT").parse().unwrap();
        let worker = Supervisor::start(Ok(config), || {});
        for line in io::stdin().lock().lines() {
            match line.unwrap().as_str() {
                "hide" => {
                    let mut island = crate::IslandState::default();
                    island.hide_main();
                    assert!(island.manually_hidden && !island.signal_ready);
                    println!("HIDDEN");
                }
                "status" => println!("STATUS {}", worker.notice()),
                "quit" => break,
                _ => panic!("unexpected fixture command"),
            }
        }
        worker.stop();
        worker.stop();
    }

    #[test]
    fn managed_backend_lifecycle() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap();
        let node = resolve_dev_node(&root).expect("Node 24+ is required for backend lifecycle tests");
        let status = Command::new(&node)
            .arg(root.join("packages/platform/test/fixtures/app-lifecycle.mjs"))
            .arg(env::current_exe().unwrap()).env("CODING_LIGHT_NODE_BIN", node.as_os_str())
            .status().expect("start the managed runtime fixture");
        assert!(status.success(), "managed backend lifecycle fixture failed");
    }

    #[test]
    fn relocated_app_runs_bundled_backend() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap();
        let node = resolve_dev_node(&root).expect("Node 24+ is required for relocated App tests");
        let status = Command::new(&node)
            .arg(root.join("tests/sealed-install.test.mjs")).arg("--app-host")
            .arg(env::current_exe().unwrap()).status().expect("start relocated App fixture");
        assert!(status.success(), "relocated App failed");
    }

    #[test]
    fn child_retry_caps_and_resets_after_five_stable_minutes() {
        let mut retry = Retry::new();
        for (uptime, seconds) in [(0, 2), (299, 5), (0, 15), (0, 30), (0, 30), (300, 2)] {
            retry.failed(Duration::from_secs(uptime));
            let left = retry.next.saturating_duration_since(Instant::now());
            assert!(left <= Duration::from_secs(seconds) && left > Duration::from_secs(seconds - 1));
        }
    }
}
