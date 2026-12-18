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
    use std::ffi::CStr;
    use std::mem::{MaybeUninit, size_of};
    use std::os::fd::{AsRawFd, RawFd};
    use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
    use std::path::Path;

    const PROC_PIDTBSDINFO: libc::c_int = 3;
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;
    const MAX_ANCESTORS: usize = 8;
    const MAX_ORCHESTRATOR_ANCESTORS: usize = 16;
    const NO_DEVICE: u32 = u32::MAX;
    const PROCESS_IN_EXIT: u32 = 4;

    unsafe extern "C" {
        fn devname_r(
            device: libc::dev_t,
            mode: libc::mode_t,
            buffer: *mut libc::c_char,
            length: libc::c_int,
        ) -> *mut libc::c_char;
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct Identity {
        pid: u32,
        ppid: u32,
        uid: libc::uid_t,
        tty_device: Option<u32>,
        foreground: bool,
        birth: (u64, u64),
    }

    fn read_identity(pid: u32, uid: libc::uid_t) -> Option<Identity> {
        let native_pid = libc::pid_t::try_from(pid).ok()?;
        let mut buffer = MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let capacity = size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: The flavor writes one BSD record into this aligned buffer.
        let length = unsafe {
            libc::proc_pidinfo(
                native_pid,
                PROC_PIDTBSDINFO,
                0,
                buffer.as_mut_ptr().cast(),
                capacity,
            )
        };
        if length != capacity {
            return None;
        }
        // SAFETY: proc_pidinfo confirmed a complete BSD record.
        let row = unsafe { buffer.assume_init() };
        if row.pbi_pid != pid
            || row.pbi_ppid == pid
            || row.pbi_uid != uid
            || row.pbi_ruid != uid
            || !matches!(row.pbi_status, 2..=4)
            || row.pbi_flags & PROCESS_IN_EXIT != 0
            || row.pbi_start_tvsec == 0
            || row.pbi_start_tvusec >= 1_000_000
        {
            return None;
        }
        Some(Identity {
            pid,
            ppid: row.pbi_ppid,
            uid,
            tty_device: (row.e_tdev != NO_DEVICE).then_some(row.e_tdev),
            foreground: row.pbi_pgid != 0 && row.pbi_pgid == row.e_tpgid,
            birth: (row.pbi_start_tvsec, row.pbi_start_tvusec),
        })
    }

    fn read_executable(pid: u32) -> Option<String> {
        let native_pid = libc::pid_t::try_from(pid).ok()?;
        let mut buffer = [0u8; PROC_PIDPATHINFO_MAXSIZE];
        // SAFETY: The buffer is valid for the declared capacity.
        let length = unsafe {
            libc::proc_pidpath(native_pid, buffer.as_mut_ptr().cast(), buffer.len() as u32)
        };
        if length <= 0 || length as usize >= buffer.len() {
            return None;
        }
        let path = CStr::from_bytes_until_nul(&buffer).ok()?.to_str().ok()?;
        (path.starts_with('/') && path.len() == length as usize).then(|| path.to_owned())
    }

    fn is_claude_cli(executable: &str) -> bool {
        let lower = executable.to_ascii_lowercase();
        let filename = lower.rsplit('/').next();
        matches!(filename, Some("claude" | "claude.exe"))
            && !lower.contains("coding_lights")
            && !lower.contains("coding-lights")
            && !lower.contains("/claude.app/")
    }

    fn is_interactive_terminal_ancestor(executable: &str) -> bool {
        let lower = executable.trim().to_ascii_lowercase();
        let base = lower.rsplit('/').next().unwrap_or("");
        if lower.is_empty() {
            return false;
        }
        lower.contains("/terminal.app/contents/macos/terminal")
            || base == "terminal"
            || lower.contains("/iterm.app/contents/macos/iterm2")
            || lower.contains("/iterm2.app/contents/macos/iterm2")
            || base == "iterm2"
            || base.starts_with("itermserver")
            || lower.contains("ptyhost")
            || lower.contains("helper (pty)")
            || lower.contains("node-pty")
            || lower.contains("cursor helper")
            || lower.contains("grok build helper")
            || lower.contains("antigravity helper")
            || lower.contains("code helper")
            || lower.contains("electron helper")
            || matches!(
                base,
                "warp" | "ghostty" | "alacritty" | "kitty" | "wezterm" | "wezterm-gui" | "tmux" | "screen"
            )
    }

    fn is_versioned_claude_binary(lower: &str, base: &str) -> bool {
        (lower.contains("/claude/versions/") || lower.contains("/claude-code/versions/"))
            && base.as_bytes().first().is_some_and(u8::is_ascii_digit)
            && base.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    }

    fn orchestrator_agent_from_executable(executable: &str) -> Option<&'static str> {
        let lower = executable.trim().to_ascii_lowercase();
        let base = lower.rsplit('/').next().unwrap_or("");
        if lower.is_empty()
            || lower.contains("coding_lights")
            || lower.contains("coding-lights")
        {
            return None;
        }
        if base == "agy"
            || (lower.contains("/antigravity.app/contents/macos/") && base == "antigravity")
            || (lower.contains("/antigravity.app/") && base.starts_with("language_server"))
            || (lower.contains("antigravity") && base.starts_with("language_server_macos"))
        {
            return Some("antigravity");
        }
        if base == "codex" {
            return Some("codex-desktop");
        }
        if base == "claude" || is_versioned_claude_binary(&lower, base) {
            return Some("claude-code");
        }
        if base == "cursor-agent" || base == "grok-build" {
            return Some("grok-build");
        }
        None
    }

    fn normalize_tty(value: &str) -> Option<&str> {
        let value = value.trim();
        let tty = value.strip_prefix("/dev/").unwrap_or(value);
        let is_valid = !tty.is_empty() && tty.len() <= 64
            && tty.split('/').all(|part| {
                !part.is_empty()
                    && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
            });
        is_valid.then_some(tty)
    }

    fn tty_node(tty: &str) -> Option<std::fs::Metadata> {
        // The expected kernel names are Darwin ttys, the console and PTY slave names.
        // Never treat other character devices (such as null or the PTY master) as ttys.
        if let Some(pts) = tty.strip_prefix("pts/") {
            if pts.is_empty() || !pts.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            if !std::fs::symlink_metadata("/dev/pts").ok()?.is_dir() {
                return None;
            }
        } else if tty != "console"
            && !(tty.starts_with("tty") && tty.len() > 3 && !tty.contains('/'))
        {
            return None;
        }
        let node = std::fs::symlink_metadata(Path::new("/dev").join(tty)).ok()?;
        node.file_type().is_char_device().then_some(node)
    }

    fn terminal_name(device: u32) -> Option<String> {
        let mut buffer = [0u8; 128];
        // SAFETY: devname_r writes into the supplied caller buffer.
        let result = unsafe {
            devname_r(
                device as libc::dev_t,
                libc::S_IFCHR,
                buffer.as_mut_ptr().cast(),
                buffer.len() as libc::c_int,
            )
        };
        if result.is_null() {
            return None;
        }
        let tty = normalize_tty(CStr::from_bytes_until_nul(&buffer).ok()?.to_str().ok()?)?;
        (tty_node(tty)?.rdev() == u64::from(device)).then(|| tty.to_owned())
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
        (tty_node(tty)?.rdev() == u64::from(status.st_rdev as u32)).then(|| tty.to_owned())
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
                tty_node(name)?;
                Some(name.to_owned())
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
            } else if is_interactive_terminal_ancestor(path) {
                terminal_host = true;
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

    fn ancestors(stop_at: impl Fn(&str) -> bool) -> Option<(Vec<(Identity, String)>, bool)> {
        let (pid, uid) = unsafe { (libc::getpid(), libc::geteuid()) };
        let mut child = read_identity(pid as u32, uid)?;
        let mut ancestors = Vec::new();
        let mut complete = child.ppid <= 1;
        for _ in 0..MAX_ORCHESTRATOR_ANCESTORS {
            if complete { break; }
            let Some(parent) = read_identity(child.ppid, uid) else { break; };
            let Some(path) = read_executable(parent.pid) else { break; };
            if parent.birth > child.birth || read_identity(parent.pid, uid) != Some(parent)
                || read_executable(parent.pid).as_deref() != Some(path.as_str()) {
                return None;
            }
            complete = parent.ppid <= 1 || stop_at(&path);
            ancestors.push((parent, path));
            child = parent;
        }
        if ancestors.iter().any(|(row, path)| read_identity(row.pid, uid) != Some(*row)
            || read_executable(row.pid).as_ref() != Some(path)) { return None; }
        Some((ancestors, complete))
    }

    // Bind a background invocation to the CLI we actually observed, never to
    // a hook helper (short-lived) or to the desktop process hosting its parent.
    fn worker_instance(rows: &[(Identity, String)], executable: &str) -> Option<String> {
        let (cli, _) = rows.iter().find(|(_, path)| path.rsplit('/').next() == Some(executable))?;
        Some(format!("{}:{}", cli.pid, cli.birth.0 * 1000 + cli.birth.1 / 1000))
    }

    pub fn antigravity_source() -> (AntigravitySource, Option<&'static str>, Option<String>) {
        let Some((rows, complete)) = ancestors(|path|
            is_interactive_terminal_ancestor(path) && !is_antigravity_app_helper(path))
        else { return (AntigravitySource::Unknown, None, None); };
        let (source, parent) = classify_antigravity_source(&rows, complete, fd_character_device, retained_outputs, terminal_name);
        (source, parent, worker_instance(&rows, "agy"))
    }

    fn codex_desktop_host(path: &str) -> bool {
        let lower = path.to_ascii_lowercase();
        lower.ends_with("/codex.app/contents/macos/codex") || lower.ends_with("/chatgpt.app/contents/macos/chatgpt")
    }

    fn codex_terminal_host(path: &str) -> bool {
        let lower = path.to_ascii_lowercase();
        let base = lower.rsplit('/').next().unwrap_or("");
        lower.ends_with("/terminal.app/contents/macos/terminal")
            || lower.ends_with("/iterm2.app/contents/macos/iterm2")
            || lower.ends_with("/iterm.app/contents/macos/iterm2")
            || base.starts_with("itermserver")
            || lower.contains("ptyhost")
            || lower.contains("helper (pty)")
            || lower.contains("node-pty")
            || lower.contains("cursor helper")
            || lower.contains("grok build helper")
            || lower.contains("antigravity helper")
            || lower.contains("code helper")
            || lower.contains("electron helper")
            || matches!(base, "tmux" | "screen" | "ghostty" | "wezterm" | "wezterm-gui" | "kitty" | "alacritty" | "warp")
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
                if !executor_pty && codex_terminal_host(path)
                    && let Some(device) = cli.tty_device
                    && [libc::STDIN_FILENO, libc::STDOUT_FILENO].iter().all(|&fd| fd_device(cli.pid, fd) == Some(device))
                    && let Some(tty) = terminal(device) {
                    return CodexSource::Terminal(TerminalIdentity {
                        pid: cli.pid, tty, started_at_ms: cli.birth.0 * 1000 + cli.birth.1 / 1000,
                    });
                }
            }
        }
        CodexSource::Unknown
    }

    pub fn codex_source() -> (CodexSource, Option<String>) {
        let Some((rows, _)) = ancestors(codex_desktop_host) else { return (CodexSource::Unknown, None); };
        (classify_codex(&rows, terminal_name, fd_character_device), worker_instance(&rows, "codex"))
    }

    fn resolve_binding(
        own: Identity,
        mut lookup: impl FnMut(u32) -> Option<Identity>,
        mut executable: impl FnMut(u32) -> Option<String>,
        mut terminal: impl FnMut(u32) -> Option<String>,
    ) -> Option<TerminalIdentity> {
        let mut chain = Vec::with_capacity(MAX_ANCESTORS + 1);
        let mut terminal_device = own.tty_device;
        chain.push(own);

        for _ in 0..MAX_ANCESTORS {
            let child = chain.last()?;
            let pid = child.ppid;
            if pid <= 1 || chain.iter().any(|row| row.pid == pid) {
                return None;
            }
            let candidate = lookup(pid)?;
            if candidate.pid != pid || candidate.uid != child.uid || candidate.birth > child.birth {
                return None;
            }
            if let Some(device) = candidate.tty_device {
                if terminal_device.is_some_and(|expected| expected != device) {
                    return None;
                }
                terminal_device = Some(device);
            }

            let path = executable(pid)?;
            if candidate != lookup(pid)? || path != executable(pid)? {
                return None;
            }

            let binding = if is_claude_cli(&path) {
                let tty = terminal(candidate.tty_device?)?;
                Some(TerminalIdentity {
                    pid,
                    tty,
                    started_at_ms: candidate.birth.0.checked_mul(1000)?,
                })
            } else {
                None
            };
            chain.push(candidate);
            if let Some(binding) = binding {
                // Paths, ancestry, and device identity must survive the complete probe.
                for row in &chain {
                    if *row != lookup(row.pid)? {
                        return None;
                    }
                }
                if path != executable(pid)?
                    || terminal(terminal_device?)? != binding.tty
                    || *chain.last()? != lookup(pid)?
                {
                    return None;
                }
                return Some(binding);
            }
        }
        None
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
        let mut chain = Vec::with_capacity(MAX_ORCHESTRATOR_ANCESTORS + 1);
        chain.push(own);
        let mut outermost: Option<&'static str> = None;

        for _ in 0..MAX_ORCHESTRATOR_ANCESTORS {
            let child = chain.last()?;
            let pid = child.ppid;
            if pid <= 1 || chain.iter().any(|row| row.pid == pid) {
                break;
            }
            let Some(candidate) = lookup(pid) else {
                break;
            };
            if candidate.pid != pid || candidate.uid != child.uid || candidate.birth > child.birth {
                break;
            }
            let Some(path) = executable(pid) else {
                break;
            };
            if lookup(pid).as_ref() != Some(&candidate) || executable(pid).as_deref() != Some(path.as_str()) {
                break;
            }
            if is_interactive_terminal_ancestor(&path) {
                break;
            }
            if let Some(matched) = orchestrator_agent_from_executable(&path)
                && matched != self_agent
            {
                outermost = Some(matched);
            }
            chain.push(candidate);
        }
        outermost
    }

    pub fn orchestrator_agent(self_agent: &str) -> Option<&'static str> {
        // SAFETY: These process metadata calls take no pointers and have no side effects.
        let (pid, uid) = unsafe { (libc::getpid(), libc::geteuid()) };
        let pid = u32::try_from(pid).ok()?;
        resolve_orchestrator(
            read_identity(pid, uid)?,
            self_agent,
            |ancestor| read_identity(ancestor, uid),
            read_executable,
        )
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
            assert_eq!(normalize_tty(" /dev/ttys007 "), Some("ttys007"));
            assert_eq!(normalize_tty("/dev/pts/44"), Some("pts/44"));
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
    }
}
