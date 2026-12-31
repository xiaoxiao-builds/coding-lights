#[derive(Debug, PartialEq, Eq)]
pub struct TerminalIdentity {
    pub pid: u32,
    pub tty: String,
    pub started_at_ms: u64,
}

#[cfg(not(target_os = "macos"))]
pub fn claude_terminal_identity() -> Option<TerminalIdentity> {
    None
}

#[cfg(not(target_os = "macos"))]
pub fn terminal_tty() -> Option<String> {
    None
}

#[cfg(not(target_os = "macos"))]
pub fn orchestrator_agent(_self_agent: &str) -> Option<&'static str> {
    None
}

#[derive(Debug, PartialEq, Eq)]
pub enum AntigravitySource {
    Desktop,
    Terminal(String),
    BackgroundCli,
    NestedCli,
    Unknown,
}

#[cfg(not(target_os = "macos"))]
pub fn antigravity_source() -> (AntigravitySource, Option<&'static str>, Option<String>) {
    (AntigravitySource::Unknown, None, None)
}

#[derive(Debug, PartialEq, Eq)]
pub enum CodexSource {
    Desktop,
    Terminal(TerminalIdentity),
    DelegatedBackground(&'static str),
    Unknown,
}

#[cfg(not(target_os = "macos"))]
pub fn codex_source() -> (CodexSource, Option<String>) { (CodexSource::Unknown, None) }

#[cfg(target_os = "macos")]
pub use macos::{codex_source, antigravity_source, claude_terminal_identity, orchestrator_agent, terminal_tty};

#[cfg(target_os = "macos")]
mod macos {
    use super::{AntigravitySource, CodexSource, TerminalIdentity};
    use coding_lights_os_lite::process::{
        BsdProcessIdentity as Identity, MAX_ORCHESTRATOR_ANCESTORS, is_claude_cli,
        is_interactive_terminal_ancestor, is_strict_terminal_host,
        hook_delegation_orchestrator_from_executable as orchestrator_agent_from_executable,
        read_owned_process_identity as read_identity,
        read_process_executable as read_executable, resolve_tty_device_name as terminal_name,
        sanitize_tty, tty_device_node as tty_node,
    };
    use std::ffi::CStr;
    use std::mem::{MaybeUninit, size_of};
    use std::os::fd::{AsRawFd, RawFd};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    const MAX_ANCESTORS: usize = 8;

    fn normalize_tty(value: &str) -> Option<String> {
        sanitize_tty(value)
    }

    fn descriptor_tty(descriptor: RawFd) -> Option<String> {
        // SAFETY: fstat initializes the stack buffer only when it succeeds.
        let mut status = MaybeUninit::<libc::stat>::uninit();
        if unsafe { libc::isatty(descriptor) } != 1
            || unsafe { libc::fstat(descriptor, status.as_mut_ptr()) } != 0
        {
            return None;
        }
        // SAFETY: fstat succeeded and returned the descriptor identity.
        let status = unsafe { status.assume_init() };
        let mut buffer = [0u8; 128];
        // SAFETY: ttyname_r receives a writable buffer of the requested length.
        if unsafe { libc::ttyname_r(descriptor, buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
            return None;
        }
        let tty = normalize_tty(CStr::from_bytes_until_nul(&buffer).ok()?.to_str().ok()?)?;
        (tty_node(&tty)?.rdev() == u64::from(status.st_rdev as u32)).then_some(tty)
    }

    fn controlling_tty() -> Option<String> {
        let control = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open("/dev/tty")
            .ok()?;
        descriptor_tty(control.as_raw_fd()).or_else(|| {
            // Some systems name the open descriptor /dev/tty. Resolve that alias
            // to the controlling device from this process's own kernel metadata.
            if unsafe { libc::isatty(control.as_raw_fd()) } != 1 {
                return None;
            }
            let (pid, uid) = unsafe { (libc::getpid(), libc::geteuid()) };
            let pid = u32::try_from(pid).ok()?;
            let own = read_identity(pid, uid)?;
            let tty = terminal_name(own.tty_device?)?;
            (read_identity(pid, uid)? == own).then_some(tty)
        })
    }

    fn choose_terminal_tty(
        environment: impl Fn(&str) -> Option<String>,
        resolve: impl Fn(&str) -> Option<String>,
        descriptor: impl Fn(RawFd) -> Option<String>,
        controlling: impl FnOnce() -> Option<String>,
    ) -> Option<String> {
        ["TTY", "SSH_TTY"]
            .into_iter()
            .find_map(|name| resolve(environment(name)?.as_str()))
            .or_else(|| descriptor(libc::STDERR_FILENO))
            .or_else(|| descriptor(libc::STDOUT_FILENO))
            .or_else(controlling)
    }

    pub fn terminal_tty() -> Option<String> {
        choose_terminal_tty(
            |name| std::env::var(name).ok(),
            |value| {
                let name = normalize_tty(value)?;
                tty_node(&name)?;
                Some(name)
            },
            descriptor_tty,
            controlling_tty,
        )
    }

    fn is_antigravity_desktop_host(path: &str) -> bool {
        let lower = path.to_ascii_lowercase();
        let base = lower.rsplit('/').next().unwrap_or("");
        lower.ends_with("/antigravity.app/contents/macos/antigravity")
            || (lower.contains("/antigravity.app/contents/") && base == "language_server")
            || ((lower.contains("/antigravity.app/contents/") || lower.contains("/antigravity/"))
                && base.starts_with("language_server_macos"))
    }

    fn is_antigravity_app_helper(path: &str) -> bool {
        let lower = path.to_ascii_lowercase();
        lower.contains("/antigravity.app/contents/frameworks/")
            && lower.rsplit('/').next().is_some_and(|name| name.starts_with("antigravity helper"))
    }

    // sys/proc_info.h: PROC_PIDFDVNODEINFO returns proc_fileinfo followed by vnode_info.
    #[repr(C)]
    struct ProcFileInfo {
        open_flags: u32,
        status: u32,
        offset: libc::off_t,
        file_type: i32,
        guard_flags: u32,
    }

    #[repr(C)]
    struct VnodeFdInfo {
        file: ProcFileInfo,
        vnode: libc::vnode_info,
    }

    fn vnode_stat(pid: u32, fd: RawFd) -> Option<libc::vinfo_stat> {
        const PROC_PIDFDVNODEINFO: libc::c_int = 1;
        let mut info = MaybeUninit::<VnodeFdInfo>::uninit();
        let size = size_of::<VnodeFdInfo>() as libc::c_int;
        // SAFETY: this flavor returns a fixed-size vnode record without a path or file contents.
        let length = unsafe { libc::proc_pidfdinfo(pid.try_into().ok()?, fd, PROC_PIDFDVNODEINFO,
            info.as_mut_ptr().cast(), size) };
        if length != size { return None; }
        // SAFETY: the complete vnode record was returned.
        Some(unsafe { info.assume_init() }.vnode.vi_stat)
    }

    fn fd_character_device(pid: u32, fd: RawFd) -> Option<u32> {
        let stat = vnode_stat(pid, fd)?;
        (stat.vst_mode & libc::S_IFMT == libc::S_IFCHR).then_some(stat.vst_rdev)
    }

    // agy can move both original terminal outputs aside and send fd 1 and 2
    // to one regular file. Check the retained devices without reading paths,
    // file contents or arguments. A single inherited stderr is insufficient.
    fn retained_outputs(pid: u32, device: u32) -> bool {
        let (Some(out), Some(err)) = (vnode_stat(pid, 1), vnode_stat(pid, 2)) else { return false; };
        if out.vst_mode & libc::S_IFMT != libc::S_IFREG
            || (out.vst_dev, out.vst_ino) != (err.vst_dev, err.vst_ino) { return false; }
        let mut fds = [libc::proc_fdinfo { proc_fd: -1, proc_fdtype: 0 }; 256];
        let capacity = std::mem::size_of_val(&fds) as libc::c_int;
        // SAFETY: PIDLISTFDS writes at most capacity bytes of fixed-size records.
        let n = unsafe { libc::proc_pidinfo(pid as _, libc::PROC_PIDLISTFDS, 0, fds.as_mut_ptr().cast(), capacity) };
        if n <= 0 || n > capacity { return false; }
        fds[..n as usize / size_of::<libc::proc_fdinfo>()].iter()
            .filter(|fd| fd.proc_fd > 2 && fd.proc_fdtype == libc::PROX_FDTYPE_VNODE as u32)
            .filter(|fd| fd_character_device(pid, fd.proc_fd) == Some(device))
            .nth(1).is_some()
    }

    fn classify_antigravity_source(
        ancestors: &[(Identity, String)],
        complete: bool,
        fd_device: impl Fn(u32, RawFd) -> Option<u32>,
        saved_outputs: impl Fn(u32, u32) -> bool,
        terminal: impl Fn(u32) -> Option<String>,
    ) -> (AntigravitySource, Option<&'static str>) {
        let mut agy = None;
        let mut desktop = false;
        let mut orchestrator = None;
        let mut terminal_host = false;
        let mut synthetic_pty = false;
        for (process, path) in ancestors {
            if path.rsplit('/').next() == Some("agy") {
                if agy.is_some() { return (AntigravitySource::NestedCli, None); }
                agy = Some(process);
            } else if agy.is_some() && path == "/usr/bin/script" {
                synthetic_pty = true;
            } else if is_antigravity_app_helper(path) {
                // An IDE terminal can be interactive, but its helper can also sit below an executor.
                terminal_host |= agy.is_some();
            } else if is_strict_terminal_host(path) {
                terminal_host = true;
                break;
            } else if is_interactive_terminal_ancestor(path) {
                // Non-strict terminal name (e.g. bare /tmp/Terminal) cannot prove an interactive
                // terminal host, but still terminates outer delegation attribution.
                break;
            } else if is_antigravity_desktop_host(path) {
                desktop = true;
            } else if let Some(agent) = orchestrator_agent_from_executable(path).filter(|agent| *agent != "antigravity") {
                orchestrator = Some(agent);
            }
        }
        let source = match agy {
            Some(cli) => match cli.tty_device {
                Some(device) if !synthetic_pty && orchestrator.is_none()
                    && fd_device(cli.pid, libc::STDIN_FILENO) == Some(device)
                    && (fd_device(cli.pid, libc::STDOUT_FILENO) == Some(device)
                        || (cli.foreground && saved_outputs(cli.pid, device))) => {
                    if terminal_host && complete {
                        terminal(device).filter(|tty| tty.strip_prefix("tty").is_some_and(|suffix|
                            !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_alphanumeric())))
                            .map_or(AntigravitySource::Unknown, AntigravitySource::Terminal)
                    } else { AntigravitySource::Unknown }
                }
                _ => AntigravitySource::BackgroundCli,
            },
            None if desktop && complete => AntigravitySource::Desktop,
            None => AntigravitySource::Unknown,
        };
        (source, orchestrator)
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum WalkAction {
        Continue,
        StopComplete,
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum WalkStop {
        Complete,
        Incomplete,
    }

    fn walk_ancestors(
        own: Identity,
        max_steps: usize,
        lookup: &mut impl FnMut(u32) -> Option<Identity>,
        executable: &mut impl FnMut(u32) -> Option<String>,
        mut on_step: impl FnMut(Identity, &str) -> Result<WalkAction, ()>,
    ) -> Option<(Vec<(Identity, String)>, WalkStop)> {
        let mut ancestors: Vec<(Identity, String)> = Vec::with_capacity(max_steps);
        let mut child = own;
        let mut complete = child.ppid <= 1;

        for _ in 0..max_steps {
            if complete {
                break;
            }
            let pid = child.ppid;
            if pid <= 1 || pid == own.pid || ancestors.iter().any(|(row, _)| row.pid == pid) {
                return None;
            }
            let Some(parent) = lookup(pid) else {
                return Some((ancestors, WalkStop::Incomplete));
            };
            if parent.pid != pid
                || parent.uid != child.uid
                || parent.birth > child.birth
                || parent.ppid == parent.pid
                || parent.ppid == own.pid
                || ancestors.iter().any(|(row, _)| row.pid == parent.ppid)
            {
                return None;
            }
            let Some(path) = executable(pid) else {
                return Some((ancestors, WalkStop::Incomplete));
            };
            if lookup(pid) != Some(parent) || executable(pid).as_deref() != Some(path.as_str()) {
                return None;
            }
            let action = on_step(parent, &path).ok()?;
            complete = parent.ppid <= 1 || action == WalkAction::StopComplete;
            ancestors.push((parent, path));
            child = parent;
        }
        Some((
            ancestors,
            if complete { WalkStop::Complete } else { WalkStop::Incomplete },
        ))
    }

    fn verify_ancestors(
        own: Identity,
        rows: &[(Identity, String)],
        verify_own: bool,
        lookup: &mut impl FnMut(u32) -> Option<Identity>,
        executable: &mut impl FnMut(u32) -> Option<String>,
    ) -> bool {
        if verify_own && lookup(own.pid) != Some(own) {
            return false;
        }
        !rows
            .iter()
            .any(|(row, path)| lookup(row.pid) != Some(*row) || executable(row.pid).as_ref() != Some(path))
    }

    #[cfg(test)]
    fn ancestors_with(
        own: Identity,
        stop_at: impl Fn(&str) -> bool,
        mut lookup: impl FnMut(u32) -> Option<Identity>,
        mut executable: impl FnMut(u32) -> Option<String>,
    ) -> Option<(Vec<(Identity, String)>, bool)> {
        let (rows, stop) = walk_ancestors(
            own,
            MAX_ORCHESTRATOR_ANCESTORS,
            &mut lookup,
            &mut executable,
            |_, path| {
                Ok(if stop_at(path) {
                    WalkAction::StopComplete
                } else {
                    WalkAction::Continue
                })
            },
        )?;
        if !verify_ancestors(own, &rows, false, &mut lookup, &mut executable) {
            return None;
        }
        Some((rows, stop == WalkStop::Complete))
    }

    // Bind a background invocation to the CLI we actually observed, never to
    // a hook helper (short-lived) or to the desktop process hosting its parent.
    fn worker_instance(rows: &[(Identity, String)], executable: &str) -> Option<String> {
        let (cli, _) = rows.iter().find(|(_, path)| path.rsplit('/').next() == Some(executable))?;
        Some(format!("{}:{}", cli.pid, cli.birth.0 * 1000 + cli.birth.1 / 1000))
    }

    fn resolve_antigravity_source_with(
        own: Identity,
        mut lookup: impl FnMut(u32) -> Option<Identity>,
        mut executable: impl FnMut(u32) -> Option<String>,
        fd_device: impl Fn(u32, RawFd) -> Option<u32>,
        saved_outputs: impl Fn(u32, u32) -> bool,
        terminal: impl Fn(u32) -> Option<String>,
    ) -> (AntigravitySource, Option<&'static str>, Option<String>) {
        let Some((rows, stop)) = walk_ancestors(
            own,
            MAX_ORCHESTRATOR_ANCESTORS,
            &mut lookup,
            &mut executable,
            |_, path| {
                Ok(if is_interactive_terminal_ancestor(path) && !is_antigravity_app_helper(path) {
                    WalkAction::StopComplete
                } else {
                    WalkAction::Continue
                })
            },
        ) else {
            return (AntigravitySource::Unknown, None, None);
        };
        let (source, parent) = classify_antigravity_source(
            &rows,
            stop == WalkStop::Complete,
            fd_device,
            saved_outputs,
            terminal,
        );
        let worker = worker_instance(&rows, "agy");
        if !verify_ancestors(own, &rows, true, &mut lookup, &mut executable) {
            return (AntigravitySource::Unknown, None, None);
        }
        (source, parent, worker)
    }

    pub fn antigravity_source() -> (AntigravitySource, Option<&'static str>, Option<String>) {
        let (pid, uid) = unsafe { (libc::getpid(), libc::geteuid()) };
        let Some(own) = u32::try_from(pid).ok().and_then(|pid| read_identity(pid, uid)) else {
            return (AntigravitySource::Unknown, None, None);
        };
        resolve_antigravity_source_with(
            own,
            |ancestor| read_identity(ancestor, uid),
            read_executable,
            fd_character_device,
            retained_outputs,
            terminal_name,
        )
    }

    fn codex_desktop_host(path: &str) -> bool {
        let lower = path.to_ascii_lowercase();
        lower.ends_with("/codex.app/contents/macos/codex") || lower.ends_with("/chatgpt.app/contents/macos/chatgpt")
    }

    fn codex_terminal_host(path: &str) -> bool {
        is_strict_terminal_host(path)
    }

    fn classify_codex(rows: &[(Identity, String)], terminal: impl Fn(u32) -> Option<String>,
        fd_device: impl Fn(u32, RawFd) -> Option<u32>) -> CodexSource {
        let mut cli: Option<&Identity> = None;
        let mut executor_pty = false;
        for (row, path) in rows {
            if codex_desktop_host(path) { return CodexSource::Desktop; }
            if path.rsplit('/').next() == Some("codex") {
                cli.get_or_insert(row);
                continue;
            }
            if let Some(cli) = cli {
                let lower = path.to_ascii_lowercase();
                if lower.ends_with("/cursor.app/contents/macos/cursor")
                    || lower.ends_with("/grok build.app/contents/macos/cursor")
                    || lower.ends_with("/grok build.app/contents/macos/grok build")
                {
                    return CodexSource::DelegatedBackground("grok-build");
                }
                if let Some(agent) = orchestrator_agent_from_executable(path).filter(|a| *a != "codex-desktop") {
                    return CodexSource::DelegatedBackground(agent);
                }
                executor_pty |= path == "/usr/bin/script";
                if codex_terminal_host(path) {
                    if !executor_pty
                        && let Some(device) = cli.tty_device
                        && [libc::STDIN_FILENO, libc::STDOUT_FILENO].iter().all(|&fd| fd_device(cli.pid, fd) == Some(device))
                        && let Some(tty) = terminal(device)
                    {
                        return CodexSource::Terminal(TerminalIdentity {
                            pid: cli.pid, tty, started_at_ms: cli.birth.0 * 1000 + cli.birth.1 / 1000,
                        });
                    }
                    // Insufficient terminal evidence at a non-IDE-helper terminal boundary
                    // stops outer delegation attribution instead of blaming an outer app.
                    if !is_antigravity_app_helper(path) {
                        break;
                    }
                } else if is_interactive_terminal_ancestor(path) {
                    break;
                }
            }
        }
        CodexSource::Unknown
    }

    fn resolve_codex_source_with(
        own: Identity,
        mut lookup: impl FnMut(u32) -> Option<Identity>,
        mut executable: impl FnMut(u32) -> Option<String>,
        terminal: impl Fn(u32) -> Option<String>,
        fd_device: impl Fn(u32, RawFd) -> Option<u32>,
    ) -> (CodexSource, Option<String>) {
        let Some((rows, _)) = walk_ancestors(
            own,
            MAX_ORCHESTRATOR_ANCESTORS,
            &mut lookup,
            &mut executable,
            |_, path| {
                Ok(if codex_desktop_host(path) {
                    WalkAction::StopComplete
                } else {
                    WalkAction::Continue
                })
            },
        ) else {
            return (CodexSource::Unknown, None);
        };
        let source = classify_codex(&rows, terminal, fd_device);
        let worker = worker_instance(&rows, "codex");
        if !verify_ancestors(own, &rows, true, &mut lookup, &mut executable) {
            return (CodexSource::Unknown, None);
        }
        (source, worker)
    }

    pub fn codex_source() -> (CodexSource, Option<String>) {
        let (pid, uid) = unsafe { (libc::getpid(), libc::geteuid()) };
        let Some(own) = u32::try_from(pid).ok().and_then(|pid| read_identity(pid, uid)) else {
            return (CodexSource::Unknown, None);
        };
        resolve_codex_source_with(
            own,
            |ancestor| read_identity(ancestor, uid),
            read_executable,
            terminal_name,
            fd_character_device,
        )
    }

    fn resolve_binding(
        own: Identity,
        mut lookup: impl FnMut(u32) -> Option<Identity>,
        mut executable: impl FnMut(u32) -> Option<String>,
        mut terminal: impl FnMut(u32) -> Option<String>,
    ) -> Option<TerminalIdentity> {
        let mut terminal_device = own.tty_device;
        let mut matched: Option<TerminalIdentity> = None;

        let (ancestors, _) = walk_ancestors(
            own,
            MAX_ANCESTORS,
            &mut lookup,
            &mut executable,
            |candidate, path| {
                if let Some(device) = candidate.tty_device {
                    if terminal_device.is_some_and(|expected| expected != device) {
                        return Err(());
                    }
                    terminal_device = Some(device);
                }
                if is_claude_cli(path) {
                    let tty = terminal(candidate.tty_device.ok_or(())?).ok_or(())?;
                    // Claude process task IDs intentionally use epoch-second precision to match claude-watcher.mjs.
                    let started_at_ms = candidate.birth.0.checked_mul(1000).ok_or(())?;
                    matched = Some(TerminalIdentity {
                        pid: candidate.pid,
                        tty,
                        started_at_ms,
                    });
                    return Ok(WalkAction::StopComplete);
                }
                Ok(WalkAction::Continue)
            },
        )?;

        let binding = matched?;
        // Paths, ancestry, and device identity must survive the complete probe.
        if lookup(own.pid) != Some(own) {
            return None;
        }
        for (row, _) in &ancestors {
            if lookup(row.pid) != Some(*row) {
                return None;
            }
        }
        let (matched_row, matched_path) = ancestors.last()?;
        if executable(matched_row.pid).as_deref() != Some(matched_path.as_str())
            || terminal(terminal_device?)? != binding.tty
            || lookup(matched_row.pid) != Some(*matched_row)
        {
            return None;
        }
        Some(binding)
    }

    pub fn claude_terminal_identity() -> Option<TerminalIdentity> {
        // SAFETY: These process metadata calls take no pointers and have no side effects.
        let (pid, uid) = unsafe { (libc::getpid(), libc::geteuid()) };
        let pid = u32::try_from(pid).ok()?;
        resolve_binding(
            read_identity(pid, uid)?,
            |ancestor| read_identity(ancestor, uid),
            read_executable,
            terminal_name,
        )
    }

    fn resolve_orchestrator(
        own: Identity,
        self_agent: &str,
        mut lookup: impl FnMut(u32) -> Option<Identity>,
        mut executable: impl FnMut(u32) -> Option<String>,
    ) -> Option<&'static str> {
        let mut outermost: Option<&'static str> = None;
        let (rows, _) = walk_ancestors(
            own,
            MAX_ORCHESTRATOR_ANCESTORS,
            &mut lookup,
            &mut executable,
            |_, path| {
                if is_interactive_terminal_ancestor(path) {
                    return Ok(WalkAction::StopComplete);
                }
                if let Some(matched) = orchestrator_agent_from_executable(path)
                    && matched != self_agent
                {
                    outermost = Some(matched);
                }
                Ok(WalkAction::Continue)
            },
        )?;
        let outermost = outermost?;
        if rows
            .iter()
            .any(|(row, path)| lookup(row.pid) != Some(*row) || executable(row.pid).as_ref() != Some(path))
        {
            return None;
        }
        Some(outermost)
    }

    pub fn orchestrator_agent(self_agent: &str) -> Option<&'static str> {
        // SAFETY: These process metadata calls take no pointers and have no side effects.
        let (pid, uid) = unsafe { (libc::getpid(), libc::geteuid()) };
        let pid = u32::try_from(pid).ok()?;
        let own = read_identity(pid, uid)?;
        let result = resolve_orchestrator(
            own,
            self_agent,
            |ancestor| read_identity(ancestor, uid),
            read_executable,
        )?;
        (read_identity(pid, uid) == Some(own)).then_some(result)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn row(pid: u32, ppid: u32, birth: (u64, u64)) -> Identity {
            Identity {
                pid,
                ppid,
                uid: 501,
                tty_device: Some(7),
                foreground: true,
                birth,
            }
        }

        fn own() -> Identity {
            row(41, 40, (1_793_514_600, 876_543))
        }

        #[test]
        fn codex_surface_requires_host_and_terminal_birth_and_rejects_executor_ptys() {
            let cli = (own(), "/bin/codex".to_owned());
            let app = (row(40, 1, (2, 1)), "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT".to_owned());
            let terminal = (app.0, "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal".to_owned());
            let agy = (app.0, "/usr/local/bin/agy".to_owned());
            let device = |_| Some("ttys003".to_owned());
            assert_eq!(classify_codex(&[cli.clone(), app], device, |_, _| Some(7)), CodexSource::Desktop);
            assert_eq!(classify_codex(std::slice::from_ref(&cli), device, |_, _| Some(7)), CodexSource::Unknown);
            assert_eq!(classify_codex(&[cli.clone(), agy, terminal.clone()], device, |_, _| Some(7)), CodexSource::DelegatedBackground("antigravity"));
            assert_eq!(classify_codex(&[cli, terminal], device, |_, _| Some(7)), CodexSource::Terminal(TerminalIdentity {
                pid: 41, tty: "ttys003".into(), started_at_ms: 1_793_514_600_876,
            }));
        }

        #[test]
        fn terminal_fallback_order_uses_only_the_first_valid_source() {
            let environment = |name: &str| Some(name.to_owned());
            let resolved = |value: &str| match value {
                "TTY" => Some("ttys001".to_owned()),
                "SSH_TTY" => Some("ttys002".to_owned()),
                _ => None,
            };
            assert_eq!(
                choose_terminal_tty(environment, resolved, |_| panic!("unexpected stdio probe"), || panic!("unexpected controlling tty probe")).as_deref(),
                Some("ttys001")
            );
            assert_eq!(
                choose_terminal_tty(environment, |name| (name != "TTY").then(|| resolved(name)).flatten(), |_| panic!("unexpected stdio probe"), || None).as_deref(),
                Some("ttys002")
            );

            for (stderr, stdout, controlling, expected) in [
                (Some("ttys003"), Some("ttys004"), Some("ttys005"), Some("ttys003")),
                (None, Some("ttys004"), Some("ttys005"), Some("ttys004")),
                (None, None, Some("ttys005"), Some("ttys005")),
                (None, None, None, None),
            ] {
                let terminal = choose_terminal_tty(|_| None, |_| None, |fd| {
                    (if fd == libc::STDERR_FILENO { stderr } else { stdout }).map(str::to_owned)
                }, || controlling.map(str::to_owned));
                assert_eq!(terminal.as_deref(), expected);
            }
        }

        #[test]
        fn tty_name_normalization_removes_only_the_device_prefix() {
            assert_eq!(normalize_tty(" /dev/ttys007 ").as_deref(), Some("ttys007"));
            assert_eq!(normalize_tty("/dev/pts/44").as_deref(), Some("pts/44"));
            for bad in ["", "/tmp/ttys007", "/dev/../ttys007", "tty//name", "tty bad", "tty\0name"] {
                assert!(normalize_tty(bad).is_none(), "{bad:?}");
            }
        }

        #[test]
        fn kernel_identity_reads_the_complete_record_of_the_test_process() {
            // SAFETY: These calls only report the test process identity.
            let (pid, uid) = unsafe { (libc::getpid(), libc::geteuid()) };
            let pid = u32::try_from(pid).expect("positive test process ID");
            let identity = read_identity(pid, uid).expect("complete kernel process record");
            assert_eq!(identity.pid, pid);
            assert_eq!(identity.uid, uid);
            assert!(identity.birth.0 > 0);
            assert!(identity.birth.1 < 1_000_000);
            assert!(read_executable(pid).is_some());
        }

        #[test]
        fn complete_identity_uses_epoch_seconds_only_for_the_public_key() {
            let binding = resolve_binding(
                own(),
                |pid| match pid {
                    41 => Some(own()),
                    40 => Some(row(40, 1, (1_793_514_600, 234_567))),
                    _ => None,
                },
                |_| Some("/synthetic/bin/claude".into()),
                |device| (device == 7).then(|| "ttys002".into()),
            );
            assert_eq!(
                binding,
                Some(TerminalIdentity {
                    pid: 40,
                    tty: "ttys002".into(),
                    started_at_ms: 1_793_514_600_000,
                }),
            );
        }

        #[test]
        fn same_second_pid_reuse_and_contradictory_devices_are_ambiguous() {
            let mut reads = 0;
            let replaced = resolve_binding(
                own(),
                |pid| {
                    reads += 1;
                    Some(row(pid, 1, (1_793_514_600, reads)))
                },
                |_| Some("/synthetic/bin/claude".into()),
                |_| Some("ttys002".into()),
            );
            assert!(replaced.is_none());

            let conflicting = resolve_binding(
                own(),
                |pid| {
                    Some(Identity {
                        tty_device: Some(8),
                        ..row(pid, 1, (1, 0))
                    })
                },
                |_| Some("/synthetic/bin/claude".into()),
                |_| Some("ttys002".into()),
            );
            assert!(conflicting.is_none());
        }

        #[test]
        fn desktop_permission_failure_and_long_chains_do_not_bind() {
            assert!(!is_claude_cli("/Applications/Claude.app/Contents/MacOS/Claude"));
            let lookup_failure = resolve_binding(
                own(),
                |_| None,
                |_| unreachable!(),
                |_| unreachable!(),
            );
            assert!(lookup_failure.is_none());

            let mut reads = 0;
            let too_deep = resolve_binding(
                own(),
                |pid| Some(row(pid, pid - 1, (1, u64::from(pid)))),
                |_| {
                    reads += 1;
                    Some("/synthetic/bin/bash".into())
                },
                |_| unreachable!(),
            );
            assert!(too_deep.is_none());
            assert_eq!(reads, MAX_ANCESTORS * 2);
        }

        #[test]
        fn orchestrator_resolution_uses_outermost_executor_and_stops_at_interactive_terminals() {
            let nested = resolve_orchestrator(
                row(50, 49, (100, 0)),
                "claude-code",
                |pid| match pid {
                    49 => Some(row(49, 48, (90, 0))),
                    48 => Some(row(48, 47, (80, 0))),
                    47 => Some(row(47, 46, (70, 0))),
                    46 => Some(row(46, 1, (60, 0))),
                    _ => None,
                },
                |pid| match pid {
                    49 => Some("/bin/sh".into()),
                    48 => Some("/usr/local/bin/codex".into()),
                    47 => Some("/bin/zsh".into()),
                    46 => Some("/Applications/Antigravity.app/Contents/Resources/bin/language_server".into()),
                    _ => None,
                },
            );
            assert_eq!(nested, Some("antigravity"));

            let in_ide_pty = resolve_orchestrator(
                row(60, 59, (100, 0)),
                "claude-code",
                |pid| match pid {
                    59 => Some(row(59, 58, (90, 0))),
                    58 => Some(row(58, 57, (80, 0))),
                    57 => Some(row(57, 1, (70, 0))),
                    _ => None,
                },
                |pid| match pid {
                    59 => Some("/bin/zsh".into()),
                    58 => Some("/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)".into()),
                    57 => Some("/Applications/Cursor.app/Contents/MacOS/Cursor".into()),
                    _ => None,
                },
            );
            assert_eq!(in_ide_pty, None);

            let in_antigravity_helper = resolve_orchestrator(
                row(65, 64, (100, 0)),
                "codex-desktop",
                |pid| match pid {
                    64 => Some(row(64, 63, (90, 0))),
                    63 => Some(row(63, 62, (80, 0))),
                    62 => Some(row(62, 1, (70, 0))),
                    _ => None,
                },
                |pid| match pid {
                    64 => Some("/bin/zsh".into()),
                    63 => Some("/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper".into()),
                    62 => Some("/Applications/Antigravity.app/Contents/MacOS/Antigravity".into()),
                    _ => None,
                },
            );
            assert_eq!(in_antigravity_helper, None);

            let terminal_claude_spawning_grok_build = resolve_orchestrator(
                row(70, 69, (100, 0)),
                "grok-build",
                |pid| match pid {
                    69 => Some(row(69, 68, (90, 0))),
                    68 => Some(row(68, 67, (80, 0))),
                    67 => Some(row(67, 1, (70, 0))),
                    _ => None,
                },
                |pid| match pid {
                    69 => Some("/usr/local/bin/claude".into()),
                    68 => Some("/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal".into()),
                    67 => Some("/Applications/Antigravity.app/Contents/MacOS/Antigravity".into()),
                    _ => None,
                },
            );
            assert_eq!(terminal_claude_spawning_grok_build, Some("claude-code"));

            let generic_language_server = resolve_orchestrator(
                row(80, 79, (100, 0)),
                "codex-desktop",
                |pid| match pid {
                    79 => Some(row(79, 1, (90, 0))),
                    _ => None,
                },
                |pid| match pid {
                    79 => Some("/usr/local/bin/language_server".into()),
                    _ => None,
                },
            );
            assert_eq!(generic_language_server, None);

            let codex_resource_node = resolve_orchestrator(
                row(82, 81, (100, 0)),
                "claude-code",
                |pid| match pid {
                    81 => Some(row(81, 1, (90, 0))),
                    _ => None,
                },
                |pid| match pid {
                    81 => Some("/Applications/Codex.app/Contents/Resources/node".into()),
                    _ => None,
                },
            );
            assert_eq!(codex_resource_node, None);

            let codex_tools_node = resolve_orchestrator(
                row(84, 83, (100, 0)),
                "claude-code",
                |pid| match pid {
                    83 => Some(row(83, 1, (90, 0))),
                    _ => None,
                },
                |pid| match pid {
                    83 => Some("/Applications/Codex.app/Contents/Resources/codex-tools/node".into()),
                    _ => None,
                },
            );
            assert_eq!(codex_tools_node, None);
        }

        #[test]
        fn vnode_probe_returns_only_character_device_numbers() {
            let pid = std::process::id();
            let null = std::fs::File::open("/dev/null").unwrap();
            assert_eq!(fd_character_device(pid, null.as_raw_fd()), Some(null.metadata().unwrap().rdev() as u32));
            let file = std::fs::File::open(std::env::current_exe().unwrap()).unwrap();
            assert_eq!(fd_character_device(pid, file.as_raw_fd()), None);
            let (read, write) = std::io::pipe().unwrap();
            assert_eq!(fd_character_device(pid, read.as_raw_fd()), None);
            assert_eq!(fd_character_device(pid, write.as_raw_fd()), None);
        }

        #[test]
        fn inherited_tty_requires_both_cli_descriptors_and_no_outer_executor() {
            use AntigravitySource::*;
            let cli = row(80, 81, (100, 0));
            let helper = "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper";
            let mut chain = vec![(cli, "/bin/agy".into()), (own(), helper.into()),
                (own(), "/Applications/Antigravity.app/Contents/MacOS/Antigravity".into())];
            let classify = |chain: &[(Identity, String)], devices: [Option<u32>; 2]| {
                classify_antigravity_source(chain, true, |pid, fd| {
                    assert_eq!(pid, cli.pid);
                    devices[fd as usize]
                }, |_, _| false, |_| Some("ttys001".into()))
            };
            assert_eq!(classify(&chain, [Some(7), Some(7)]), (Terminal("ttys001".into()), None));
            for devices in [[None, Some(7)], [Some(7), None], [Some(8), Some(7)], [Some(7), Some(8)], [Some(8), None]] {
                assert_eq!(classify(&chain, devices), (BackgroundCli, None));
            }
            chain.push((own(), "/bin/codex".into()));
            assert_eq!(classify(&chain, [Some(7), Some(7)]), (BackgroundCli, Some("codex-desktop")));
        }

        #[test]
        fn antigravity_retained_outputs_require_a_foreground_cli_without_an_executor() {
            use AntigravitySource::*;
            let mut chain = vec![(own(), "/bin/agy".into()), (own(), "/bin/tmux".into())];
            let classify = |rows: &[(Identity, String)], stdin, saved| {
                classify_antigravity_source(rows, true, |_, fd| if fd == 0 { stdin } else { None },
                    |_, _| saved, |_| Some("ttys001".into())).0
            };
            assert_eq!(classify(&chain, Some(7), true), Terminal("ttys001".into()));
            assert_eq!(classify(&chain, None, true), BackgroundCli);
            assert_eq!(classify(&chain, Some(7), false), BackgroundCli);
            chain[0].0.foreground = false;
            assert_eq!(classify(&chain, Some(7), true), BackgroundCli);
            chain[0].0.foreground = true;
            chain.insert(1, (own(), "/bin/codex".into()));
            assert_eq!(classify(&chain, Some(7), true), BackgroundCli);
        }

        #[test]
        fn antigravity_uses_the_cli_device_and_verified_host_chain() {
            use AntigravitySource::*;
            let agy = "/usr/local/bin/agy";
            let app = "/Applications/Antigravity.app/Contents/MacOS/Antigravity";
            let server = "/Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm";
            let term = "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal";
            let helper = "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper";
            let classify = |paths: &[&str], tty: Option<u32>, complete| {
                let chain = paths.iter().map(|path| {
                    let mut process = own();
                    process.tty_device = if *path == agy { tty } else { None };
                    (process, path.to_string())
                }).collect::<Vec<_>>();
                classify_antigravity_source(&chain, complete, |_, _| tty, |_, _| false, |dev| (dev == 7).then(|| "ttys001".into())).0
            };
            assert_eq!(classify(&[server, app], None, true), Desktop);
            assert_eq!(classify(&[helper, app], None, true), Desktop);
            assert_eq!(classify(&[server, helper, agy], None, true), BackgroundCli);
            assert_eq!(classify(&[server, agy, term], Some(7), true), Terminal("ttys001".into()));
            assert_eq!(classify(&[agy, term, agy], Some(7), true), Terminal("ttys001".into()));
            assert_eq!(classify(&[server, agy, app], None, true), BackgroundCli);
            assert_eq!(classify(&[agy, term], None, true), BackgroundCli);
            assert_eq!(classify(&[agy, "/bin/codex", term], Some(7), true), BackgroundCli);
            assert_eq!(classify(&[server, agy, "/usr/bin/script", term], Some(7), true), BackgroundCli);
            assert_eq!(classify(&[agy, "/bin/zsh", agy], None, true), NestedCli);
            assert_eq!(classify(&[agy, term], Some(9), true), Unknown);
            assert_eq!(classify(&[agy], Some(7), false), Unknown);
            assert_eq!(classify(&[server], None, false), Unknown);
            assert_eq!(classify(&["/bin/sh"], None, true), Unknown);
        }

        #[test]
        fn codex_recognizes_versioned_iterm_and_ide_terminal_helpers_without_misclassifying_executors() {
            let classify = |paths: &[&str], tty: Option<u32>| {
                let chain = paths.iter().enumerate().map(|(idx, path)| {
                    let mut p = row(100 + idx as u32, 101 + idx as u32, (1_800_000_000, 0));
                    p.tty_device = if path.ends_with("/codex") { tty } else { None };
                    (p, (*path).to_string())
                }).collect::<Vec<_>>();
                classify_codex(&chain, |dev| (dev == 7).then(|| "ttys001".into()), |_, _| tty)
            };
            assert!(matches!(
                classify(&["/usr/local/bin/codex", "/bin/zsh", "/Applications/iTerm.app/Contents/MacOS/iTermServer-3.5.11"], Some(7)),
                CodexSource::Terminal(ref t) if t.tty == "ttys001"
            ));
            assert!(matches!(
                classify(&["/usr/local/bin/codex", "/bin/zsh", "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper", "/Applications/Antigravity.app/Contents/MacOS/Antigravity"], Some(7)),
                CodexSource::Terminal(ref t) if t.tty == "ttys001"
            ));
            assert!(matches!(
                classify(&["/usr/local/bin/codex", "/bin/zsh", "/Applications/Grok Build.app/Contents/Frameworks/Grok Build Helper.app/Contents/MacOS/Grok Build Helper", "/Applications/Grok Build.app/Contents/MacOS/Cursor"], Some(7)),
                CodexSource::Terminal(ref t) if t.tty == "ttys001"
            ));
            assert_eq!(
                classify(&["/usr/local/bin/codex", "/bin/zsh", "/Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm", "/Applications/Antigravity.app/Contents/MacOS/Antigravity"], Some(7)),
                CodexSource::DelegatedBackground("antigravity")
            );
            assert_eq!(
                classify(&["/usr/local/bin/codex", "/bin/zsh", "/Applications/Grok Build.app/Contents/MacOS/Cursor"], Some(7)),
                CodexSource::DelegatedBackground("grok-build")
            );
            assert_eq!(
                classify(&["/usr/local/bin/codex", "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"], None),
                CodexSource::Desktop
            );
        }

        #[test]
        fn versioned_claude_cli_binds_while_app_bundle_and_cycles_fail_closed() {
            assert!(is_claude_cli("/Users/fixture/.local/share/claude/versions/2.1.45"));
            assert!(is_claude_cli("/Users/fixture/.local/share/claude-code/versions/2.1.45-beta_1"));
            assert!(!is_claude_cli("/Applications/Claude.app/Contents/Resources/claude/versions/2.1.45"));
            assert!(!is_claude_cli("/Users/fixture/.local/share/claude/versions/2.1.45/helper"));
            assert!(!is_claude_cli("/Users/fixture/coding-lights/claude/versions/2.1.45"));

            // Versioned Claude binary binds with epoch-second precision.
            let binding = resolve_binding(
                own(),
                |pid| match pid {
                    41 => Some(own()),
                    40 => Some(row(40, 1, (1_793_514_600, 654_321))),
                    _ => None,
                },
                |_| Some("/Users/fixture/.local/share/claude/versions/2.1.45".into()),
                |device| (device == 7).then(|| "ttys005".into()),
            );
            assert_eq!(
                binding,
                Some(TerminalIdentity {
                    pid: 40,
                    tty: "ttys005".into(),
                    started_at_ms: 1_793_514_600_000,
                }),
            );

            // Cycle protection fails closed across ancestors_with, resolve_binding, and resolve_orchestrator,
            // including when the cyclic parent itself matches a stop condition (versioned Claude CLI).
            let cyclic_lookup = |pid: u32| match pid {
                50 => Some(row(50, 51, (100, 0))),
                51 => Some(row(51, 50, (100, 0))),
                _ => None,
            };
            assert!(ancestors_with(row(50, 51, (100, 0)), |_| false, cyclic_lookup, |_| Some("/bin/zsh".into())).is_none());
            assert!(resolve_binding(row(50, 51, (100, 0)), cyclic_lookup, |_| Some("/bin/zsh".into()), |_| Some("ttys001".into())).is_none());
            assert!(resolve_binding(
                row(50, 51, (100, 0)),
                cyclic_lookup,
                |_| Some("/Users/fixture/.local/share/claude/versions/2.1.45".into()),
                |_| Some("ttys001".into()),
            ).is_none());
            assert!(resolve_orchestrator(row(50, 51, (100, 0)), "claude-code", cyclic_lookup, |_| Some("/usr/local/bin/codex".into())).is_none());

            // Shared terminal matcher keeps bare names for delegation-stop only, not strict terminal host.
            assert!(is_interactive_terminal_ancestor("/tmp/Terminal"));
            assert!(!is_strict_terminal_host("/tmp/Terminal"));
            assert!(!codex_terminal_host("/tmp/Terminal"));
            assert!(is_interactive_terminal_ancestor("/tmp/iTerm2"));
            assert!(!codex_terminal_host("/tmp/iTerm2"));
            assert!(codex_terminal_host("/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"));
            assert!(!is_interactive_terminal_ancestor("/tmp/Terminal.app/Contents/MacOS/Terminal/evil"));
            assert!(!codex_terminal_host("/tmp/Terminal.app/Contents/MacOS/Terminal/evil"));
        }

        #[test]
        fn strict_terminal_vs_delegation_stop_and_post_probe_stability_fail_closed() {
            use std::cell::Cell;

            // 1. Antigravity: bare /tmp/Terminal does NOT qualify as Terminal and stops outer delegation.
            let agy_bare_term = vec![
                (row(80, 79, (100, 0)), "/usr/local/bin/agy".into()),
                (row(79, 78, (90, 0)), "/tmp/Terminal".into()),
                (row(78, 1, (80, 0)), "/usr/local/bin/codex".into()),
            ];
            assert_eq!(
                classify_antigravity_source(&agy_bare_term, true, |_, _| Some(7), |_, _| false, |_| Some("ttys001".into())),
                (AntigravitySource::Unknown, None),
            );

            // 2. Codex: three cases — valid strict terminal, insufficient terminal / bare terminal stops
            // outer executor attribution, and /usr/bin/script executor PTY returns Unknown (not Terminal).
            let cli = (row(90, 89, (100, 0)), "/usr/local/bin/codex".into());
            let strict_term = (row(89, 88, (90, 0)), "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal".into());
            let bare_term = (row(89, 88, (90, 0)), "/tmp/Terminal".into());
            let outer_agy = (row(88, 1, (80, 0)), "/usr/local/bin/agy".into());
            let script = (row(89, 88, (95, 0)), "/usr/bin/script".into());
            // Case A: strict terminal + matching fds -> Terminal
            assert!(matches!(
                classify_codex(&[cli.clone(), strict_term.clone(), outer_agy.clone()], |_| Some("ttys002".into()), |_, _| Some(7)),
                CodexSource::Terminal(ref t) if t.tty == "ttys002"
            ));
            // Case B1: strict terminal with missing fd proof -> Unknown (does NOT claim outer_agy)
            assert_eq!(
                classify_codex(&[cli.clone(), strict_term.clone(), outer_agy.clone()], |_| Some("ttys002".into()), |_, _| None),
                CodexSource::Unknown,
            );
            // Case B2: bare /tmp/Terminal with matching fds -> Unknown (neither Terminal nor outer_agy)
            assert_eq!(
                classify_codex(&[cli.clone(), bare_term, outer_agy.clone()], |_| Some("ttys002".into()), |_, _| Some(7)),
                CodexSource::Unknown,
            );
            // Case C: /usr/bin/script executor PTY beneath Terminal.app -> Unknown (not Terminal)
            assert_eq!(
                classify_codex(&[cli, script, strict_term], |_| Some("ttys002".into()), |_, _| Some(7)),
                CodexSource::Unknown,
            );

            // 3. Post-classification stability re-check catches PID/birth drift during fd/tty probing.
            let mutated = Cell::new(false);
            let codex_res = resolve_codex_source_with(
                row(200, 199, (100, 0)),
                |pid| match pid {
                    200 => Some(row(200, 199, (100, 0))),
                    199 => Some(row(199, 198, if mutated.get() { (101, 0) } else { (90, 0) })),
                    198 => Some(row(198, 1, (80, 0))),
                    _ => None,
                },
                |pid| match pid {
                    199 => Some("/usr/local/bin/codex".into()),
                    198 => Some("/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal".into()),
                    _ => None,
                },
                |_| {
                    mutated.set(true);
                    Some("ttys003".into())
                },
                |_, _| Some(7),
            );
            assert_eq!(codex_res, (CodexSource::Unknown, None));

            mutated.set(false);
            let agy_res = resolve_antigravity_source_with(
                row(210, 209, (100, 0)),
                |pid| match pid {
                    210 => Some(row(210, 209, (100, 0))),
                    209 => Some(row(209, 208, if mutated.get() { (101, 0) } else { (90, 0) })),
                    208 => Some(row(208, 1, (80, 0))),
                    _ => None,
                },
                |pid| match pid {
                    209 => Some("/usr/local/bin/agy".into()),
                    208 => Some("/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal".into()),
                    _ => None,
                },
                |_, _| Some(7),
                |_, _| false,
                |_| {
                    mutated.set(true);
                    Some("ttys004".into())
                },
            );
            assert_eq!(agy_res, (AntigravitySource::Unknown, None, None));
        }

        #[test]
        fn hook_delegation_classifier_matches_strict_helper_boundaries() {
            // Regression guard: IDE wrappers and `openai-codex` must NOT trigger Hook
            // delegation drops, while `Codex.app/Contents/Resources/codex` MUST be recognized.
            assert_eq!(
                orchestrator_agent_from_executable("/Applications/Cursor.app/Contents/MacOS/Cursor"),
                None
            );
            assert_eq!(
                orchestrator_agent_from_executable("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"),
                None
            );
            assert_eq!(
                orchestrator_agent_from_executable("/opt/homebrew/bin/openai-codex"),
                None
            );
            assert_eq!(
                orchestrator_agent_from_executable("/Applications/Codex.app/Contents/Resources/codex"),
                Some("codex-desktop")
            );
            assert_eq!(
                orchestrator_agent_from_executable("/usr/local/bin/cursor-agent"),
                Some("grok-build")
            );

            // Claude Hook beneath Cursor.app or ChatGPT.app without a terminal boundary must NOT
            // be misclassified as delegated (which would drop approval/input notifications).
            let check_parent = |parent_exe: &str| {
                let exe = parent_exe.to_owned();
                resolve_orchestrator(
                    row(100, 99, (100, 0)),
                    "claude-code",
                    |pid| match pid {
                        100 => Some(row(100, 99, (100, 0))),
                        99 => Some(row(99, 1, (90, 0))),
                        _ => None,
                    },
                    move |pid| match pid {
                        100 => Some("/usr/local/bin/claude".to_owned()),
                        99 => Some(exe.clone()),
                        _ => None,
                    },
                )
            };
            assert_eq!(check_parent("/Applications/Cursor.app/Contents/MacOS/Cursor"), None);
            assert_eq!(check_parent("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"), None);
            assert_eq!(check_parent("/opt/homebrew/bin/openai-codex"), None);
            assert_eq!(
                check_parent("/Applications/Codex.app/Contents/Resources/codex"),
                Some("codex-desktop")
            );
        }
    }
}
