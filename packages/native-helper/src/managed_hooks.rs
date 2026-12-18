//! Pure merge and validation of only the Coding Lights entries in host settings.
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};

use serde_json::{Map, Value, json};

pub const CLAUDE_EVENTS: &[&str] = &[
    "SessionStart", "CwdChanged", "Notification", "PermissionRequest", "PreToolUse",
    "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "SubagentStart",
    "SubagentStop", "TeammateIdle", "Stop", "StopFailure", "SessionEnd",
];
pub const CODEX_EVENTS: &[&str] = &[
    "SessionStart", "UserPromptSubmit", "PreModelRequest", "PreToolUse", "PostToolUse", "Stop", "Interrupt", "SessionEnd",
];
pub const GROK_BUILD_EVENTS: &[&str] = &[
    "beforeSubmitPrompt", "sessionStart", "preToolUse", "postToolUse",
    "afterAgentThought", "stop", "sessionEnd", "workspaceOpen",
];

pub const ANTIGRAVITY_EVENTS: &[&str] = &[
    "SessionStart", "PreInvocation", "PostToolUse", "PostInvocation", "Stop",
];

pub const SETTINGS_MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Host {
    Codex,
    Claude,
    ClaudeWithQuota,
    AntigravityCli,
    GrokBuild,
    Antigravity,
}

impl Host {
    pub fn filename(self) -> &'static str {
        match self {
            Self::Claude | Self::ClaudeWithQuota | Self::AntigravityCli => "settings.json",
            Self::Codex | Self::GrokBuild | Self::Antigravity => "hooks.json",
        }
    }

    pub fn events(self) -> &'static [&'static str] {
        match self {
            Self::Claude | Self::ClaudeWithQuota => CLAUDE_EVENTS,
            Self::AntigravityCli => &[],
            Self::GrokBuild => GROK_BUILD_EVENTS,
            Self::Codex => CODEX_EVENTS,
            Self::Antigravity => ANTIGRAVITY_EVENTS,
        }
    }
}

/// Exact previously authorized paths supplied by the coordinating transaction.
/// Ownership is never inferred from a basename or a scan of a release directory.
#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyPaths {
    pub claude_dispatcher: Option<PathBuf>,
    pub claude_interpreters: Vec<PathBuf>,
    pub claude_scripts: Vec<PathBuf>,
    pub grok_build_nodes: Vec<PathBuf>,
    pub grok_build_scripts: Vec<PathBuf>,
}

pub struct HookCommands {
    helper: PathBuf,
    legacy: LegacyPaths,
}

impl HookCommands {
    pub fn new(helper: &Path, legacy: LegacyPaths) -> io::Result<Self> {
        if helper.file_name().is_none_or(|name| name != "coding-lights-native-helper") {
            return Err(invalid("managed executable name is invalid"));
        }
        for path in std::iter::once(helper)
            .chain(legacy.claude_dispatcher.iter().map(PathBuf::as_path))
            .chain(legacy.claude_interpreters.iter().map(PathBuf::as_path))
            .chain(legacy.claude_scripts.iter().map(PathBuf::as_path))
            .chain(legacy.grok_build_nodes.iter().map(PathBuf::as_path))
            .chain(legacy.grok_build_scripts.iter().map(PathBuf::as_path))
        {
            if !absolute_command_path(path) {
                return Err(invalid("managed executable path is invalid"));
            }
        }
        Ok(Self { helper: helper.to_owned(), legacy })
    }

    pub fn helper(&self) -> &Path { &self.helper }

    pub(crate) fn status_command(&self, host: Host) -> String {
        let source = if host == Host::AntigravityCli { "antigravity" } else { "claude" };
        format!("{} 'statusline' '{}'", shell_quote(self.helper.to_str().expect("checked UTF-8")), source)
    }

    fn claude_group(&self, event: &str) -> Value {
        let mut group = json!({
            "hooks": [{
                "type": "command",
                "command": self.helper,
                "args": ["hook", "claude", event],
                "async": true,
                "timeout": 10,
            }],
        });
        match event {
            "PreToolUse" => group["matcher"] = json!("AskUserQuestion|ExitPlanMode"),
            "PostToolUse" | "PostToolUseFailure" => group["matcher"] = json!(".*"),
            _ => (),
        }
        group
    }

    fn codex_group(&self, event: &str) -> Value {
        let mut group = json!({"hooks": [{
            "type": "command",
            "command": format!("{} 'hook' 'codex' {}", shell_quote(self.helper.to_str().expect("checked UTF-8")), shell_quote(event)),
            "async": event != "SessionEnd",
            "timeout": 3
        }]});
        match event {
            "PreToolUse" => group["matcher"] = json!("request_user_input"),
            "PostToolUse" => group["matcher"] = json!(".*"),
            _ => (),
        }
        group
    }

    fn grok_build_command(&self, event: &str) -> Value {
        let executable = self.helper.to_str().expect("checked UTF-8");
        json!({"command": format!("{} 'hook' 'grok-build' {}", shell_quote(executable), shell_quote(event))})
    }

    fn antigravity_namespace(&self) -> Value {
        let executable = self.helper.to_str().expect("checked UTF-8");
        let hooks = ANTIGRAVITY_EVENTS.iter().map(|&event| {
            let handler = json!({
                "type": "command",
                "command": format!("{} 'hook' 'antigravity' {}", shell_quote(executable), shell_quote(event)),
                "timeout": 1,
            });
            let handlers = if event == "PostToolUse" {
                json!([{ "matcher": "*", "hooks": [handler] }])
            } else {
                json!([handler])
            };
            (event.to_owned(), handlers)
        }).collect::<Map<_, _>>();
        Value::Object(hooks)
    }

    fn owns_claude(&self, entry: &Value) -> io::Result<bool> {
        let command = entry.get("command").and_then(Value::as_str).unwrap_or("");
        let args = entry.get("args").and_then(Value::as_array);
        let helper = self.helper.to_str().expect("checked UTF-8");
        if command == helper {
            let exact = entry.get("type").and_then(Value::as_str) == Some("command")
                && args.is_some_and(|args| args.len() == 3
                    && args[0] == "hook" && args[1] == "claude"
                    && args[2].as_str().is_some_and(|event| CLAUDE_EVENTS.contains(&event)));
            return if exact { Ok(true) } else { Err(invalid("malformed managed Claude entry")) };
        }

        let dispatcher = self.legacy.claude_dispatcher.as_ref().and_then(|path| path.to_str());
        // The retired dispatcher was also accepted in the standalone managed shape.
        if Some(command) == dispatcher {
            return Ok(true);
        }
        let Some(args) = args else { return Ok(false) };
        let references_legacy = args.iter().filter_map(Value::as_str).any(|argument|
            Some(argument) == dispatcher || contains_path(&self.legacy.claude_scripts, argument));
        if !references_legacy {
            return Ok(false);
        }
        if entry.get("type").and_then(Value::as_str) != Some("command")
            || !contains_path(&self.legacy.claude_interpreters, command)
        {
            return Err(invalid("untrusted Claude migration command"));
        }
        let recognized = match args.as_slice() {
            [isolated, no_bytecode, no_site, path, event] => isolated == "-I" && no_bytecode == "-B"
                && no_site == "-S" && dispatcher.is_some_and(|known| path.as_str() == Some(known))
                && event.as_str().is_some_and(is_claude_legacy_event),
            [isolated, no_bytecode, path, event] => isolated == "-I" && no_bytecode == "-B"
                && dispatcher.is_some_and(|known| path.as_str() == Some(known))
                && event.as_str().is_some_and(is_claude_legacy_event),
            [script] => script.as_str().is_some_and(|name| contains_path(&self.legacy.claude_scripts, name)),
            _ => false,
        };
        if recognized { Ok(true) } else { Err(invalid("malformed Claude migration reference")) }
    }

    fn owns_grok_build(&self, entry: &Value) -> io::Result<bool> {
        let Some(command) = entry.get("command").and_then(Value::as_str) else { return Ok(false) };
        let helper = self.helper.to_str().expect("checked UTF-8");
        let owns_path = |token: &str| token == helper || contains_path(&self.legacy.grok_build_scripts, token);
        let Some(tokens) = parse_quoted_command(command) else {
            let decoded = command.replace("'\\''", "'");
            let known_reference = std::iter::once(helper)
                .chain(self.legacy.grok_build_scripts.iter().filter_map(|path| path.to_str()))
                .any(|path| contains_command_reference(&decoded, path));
            return if known_reference { Err(invalid("malformed managed Grok Build reference")) } else { Ok(false) };
        };
        if !tokens.iter().any(|token| owns_path(token)) {
            return Ok(false);
        }
        let exact = match tokens.as_slice() {
            [executable, hook, host, event] => executable == helper && hook == "hook"
                && host == "grok-build" && GROK_BUILD_EVENTS.contains(&event.as_str()),
            [node, script] => contains_path(&self.legacy.grok_build_nodes, node)
                && contains_path(&self.legacy.grok_build_scripts, script),
            _ => false,
        };
        if exact { Ok(true) } else { Err(invalid("untrusted Grok Build migration command")) }
    }
}

fn absolute_command_path(path: &Path) -> bool {
    path.to_str().is_some_and(|value| {
        value.starts_with('/') && value.len() <= 4096 && !value.chars().any(char::is_control)
            && value[1..].split('/').all(|name| !matches!(name, "" | "." | ".."))
            && path.components().skip(1).all(|part| matches!(part, Component::Normal(_)))
    })
}

fn contains_path(paths: &[PathBuf], value: &str) -> bool {
    paths.iter().any(|path| path.to_str() == Some(value))
}

fn is_claude_legacy_event(event: &str) -> bool {
    CLAUDE_EVENTS.contains(&event) || event == "MessageDisplay"
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn parse_quoted_command(mut input: &str) -> Option<Vec<String>> {
    let mut tokens = Vec::new();
    loop {
        input = input.strip_prefix('\'')?;
        let mut token = String::new();
        loop {
            let (quoted, rest) = input.split_once('\'')?;
            token.push_str(quoted);
            if let Some(rest) = rest.strip_prefix("\\''") {
                token.push('\'');
                input = rest;
            } else {
                input = rest;
                break;
            }
        }
        tokens.push(token);
        if input.is_empty() { return Some(tokens) }
        if !input.starts_with(' ') { return None }
        input = input.trim_start_matches(' ');
    }
}

fn contains_command_reference(command: &str, pathname: &str) -> bool {
    fn boundary(ch: char) -> bool {
        ch.is_whitespace() || matches!(ch, '\'' | '"' | ';' | '&' | '|' | '(' | ')')
    }
    command.match_indices(pathname).any(|(offset, _)| {
        command[..offset].chars().next_back().is_none_or(boundary)
            && command[offset + pathname.len()..].chars().next().is_none_or(boundary)
    })
}

fn invalid(label: &'static str) -> io::Error {
    io::Error::new(ErrorKind::InvalidData, label)
}

// serde_json's ordinary numbers can round decimal tokens beyond f64 precision.
// Compare the exact decimal represented by each original token before allowing
// a rewrite, while leaving the Hook request parser and its hot path untouched.
fn require_preserved_numbers(bytes: &[u8]) -> io::Result<()> {
    let mut cursor = 0;
    let mut quoted = false;
    while let Some(&part) = bytes.get(cursor) {
        match part {
            b'"' => {
                quoted = !quoted;
                cursor += 1;
            }
            b'\\' if quoted => cursor += 2,
            b'-' | b'0'..=b'9' if !quoted => {
                let end = bytes[cursor..].iter().position(|&part| {
                    !matches!(part, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
                }).map_or(bytes.len(), |offset| cursor + offset);
                let raw = &bytes[cursor..end];
                let text = std::str::from_utf8(raw).map_err(|_| invalid("invalid settings number"))?;
                let number: serde_json::Number = serde_json::from_slice(raw)?;
                let decimal = decimal_identity(text);
                if decimal.is_none() || decimal != decimal_identity(&number.to_string()) {
                    return Err(invalid("rewriting settings would change the precision of a number"));
                }
                cursor = end;
            }
            _ => cursor += 1,
        }
    }
    Ok(())
}

fn decimal_identity(number: &str) -> Option<(bool, String, i64)> {
    let negative = number.starts_with('-');
    let unsigned = number.strip_prefix('-').unwrap_or(number);
    let (mantissa, exponent) = match unsigned.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, exponent.parse::<i64>().ok()?),
        None => (unsigned, 0),
    };
    let (integer, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let coefficient = format!("{integer}{fraction}");
    let coefficient = coefficient.trim_start_matches('0');
    if coefficient.is_empty() {
        return Some((negative, String::new(), 0));
    }
    let significant = coefficient.trim_end_matches('0');
    let exponent = exponent.checked_sub(fraction.len() as i64)?
        .checked_add((coefficient.len() - significant.len()) as i64)?;
    Some((negative, significant.to_owned(), exponent))
}

/// Absent and existing empty are distinct. This operation never reads host paths.
pub fn merge(
    host: Host,
    prior: Option<&[u8]>,
    commands: &HookCommands,
) -> io::Result<Merge> {
    edit(host, prior, commands, true)
}

pub(crate) fn edit(host: Host, prior: Option<&[u8]>, commands: &HookCommands, install: bool) -> io::Result<Merge> {
    if prior.is_some_and(|bytes| bytes.len() > SETTINGS_MAX_BYTES) {
        return Err(invalid("managed settings exceeds supported size"));
    }
    let mut settings = crate::strict_json_object(prior.unwrap_or(b"{}"))?;
    let original = settings.clone();
    let root = settings.as_object_mut().ok_or_else(|| invalid("managed settings root is not an object"))?;
    if matches!(host, Host::Claude | Host::ClaudeWithQuota | Host::AntigravityCli) {
        let agy = host == Host::AntigravityCli;
        let command = commands.status_command(host);
        let enabled = install && host != Host::Claude;
        let mut desired = json!({ "type": "command", "command": command });
        if agy { desired["stack_with_default"] = json!(true); }
        if let Some(line) = root.get_mut("statusLine").and_then(Value::as_object_mut) {
            if line.get("command") == desired.get("command") {
                if enabled {
                    line.insert("type".into(), json!("command"));
                    if agy { line.insert("stack_with_default".into(), json!(true)); }
                } else {
                    // A host may normalize the file or add its own statusLine preferences.
                    for (key, value) in desired.as_object().unwrap() {
                        if line.get(key) == Some(value) { line.remove(key); }
                    }
                    if line.is_empty() { root.remove("statusLine"); }
                }
            } else if !install && line.get("command").and_then(Value::as_str).is_some_and(|text| {
                let decoded = text.replace("'\\''", "'");
                contains_command_reference(&decoded, commands.helper().to_str().expect("checked UTF-8"))
            }) {
                return Err(invalid("custom status line still references the managed helper"));
            }
        } else if enabled && !root.contains_key("statusLine") {
            root.insert("statusLine".into(), desired);
        }
        if agy { return serialize_edit(settings, original, prior); }
    }
    if host == Host::Antigravity {
        let desired = commands.antigravity_namespace();
        if root.get("coding-lights").is_some_and(|existing| *existing != desired) {
            return Err(invalid("Antigravity hook namespace conflict"));
        }
        if install {
            root.insert("coding-lights".to_owned(), desired);
        } else {
            root.remove("coding-lights");
        }
        return serialize_edit(settings, original, prior);
    }
    if !install && root.get("hooks").is_none_or(Value::is_null) {
        return serialize_edit(settings, original, prior);
    }
    if host == Host::GrokBuild && (install || root.contains_key("version")) {
        let version = root.entry("version").or_insert(json!(1));
        if version.as_u64() != Some(1) {
            return Err(invalid("unsupported Grok Build hook schema"));
        }
    }
    let hooks = root.entry("hooks").or_insert_with(|| json!({}));
    if hooks.is_null() { *hooks = json!({}) }
    let hooks = hooks.as_object_mut().ok_or_else(|| invalid("managed hooks is not an object"))?;
    let managed = host.events();
    let mut already_installed = Vec::new();
    let managed_group = |event: &str| match host {
        Host::Claude | Host::ClaudeWithQuota => commands.claude_group(event),
        Host::Codex => commands.codex_group(event),
        Host::GrokBuild => commands.grok_build_command(event),
        Host::Antigravity | Host::AntigravityCli => unreachable!("Antigravity uses a separate namespace"),
    };
    for (event, groups) in &mut *hooks {
        let desired = (install && managed.contains(&event.as_str())).then(|| managed_group(event));
        let Some(groups) = groups.as_array_mut() else {
            if managed.contains(&event.as_str()) {
                return Err(invalid("managed Hook event must contain a list"));
            }
            continue;
        };
        let mut total_owned = 0;
        let mut preserved = Vec::with_capacity(groups.len());
        for group in groups.drain(..) {
            let owned = if Some(&group) == desired.as_ref() {
                // A later third-party append leaves the managed entry valid.
                already_installed.push(event.clone());
                preserved.push(group);
                1
            } else if host == Host::Codex {
                let (kept, owned, exact) = strip_codex_group(group, event, commands, install)?;
                if install && exact && owned == 1 { already_installed.push(event.clone()); }
                preserved.extend(kept);
                owned
            } else if matches!(host, Host::Claude | Host::ClaudeWithQuota) {
                if let Some(nested) = group.get("hooks")
                    && !nested.is_array()
                    && managed.contains(&event.as_str())
                {
                    return Err(invalid("managed Claude group must contain a Hook list"));
                }
                let (kept, owned) = strip_claude_group(group, commands)?;
                preserved.extend(kept);
                owned
            } else if commands.owns_grok_build(&group)? {
                1
            } else {
                preserved.push(group);
                0
            };
            total_owned += owned;
            if (install || host == Host::Codex) && total_owned > 1 {
                return Err(invalid("duplicate managed Hook within an event"));
            }
        }
        *groups = preserved;
    }
    if install {
        for &event in managed {
            if already_installed.iter().any(|present| present == event) { continue }
            let group = managed_group(event);
            // Existing entries for each managed event have already been type checked.
            match hooks.entry(event).or_insert_with(|| json!([])) {
                Value::Array(groups) => groups.push(group),
                _ => return Err(invalid("managed Hook event must contain a list")),
            }
        }
    }
    serialize_edit(settings, original, prior)
}

fn serialize_edit(settings: Value, original: Value, prior: Option<&[u8]>) -> io::Result<Merge> {
    let changed = settings != original;
    let content = if changed {
        if let Some(prior) = prior {
            require_preserved_numbers(prior)?;
        }
        let mut bytes = serde_json::to_vec_pretty(&settings)?;
        bytes.push(b'\n');
        if bytes.len() > SETTINGS_MAX_BYTES {
            return Err(invalid("merged settings exceeds supported size"));
        }
        bytes
    } else {
        prior.unwrap_or(b"{}").to_vec()
    };
    Ok(Merge { content, changed })
}

fn strip_codex_group(mut group: Value, event: &str, commands: &HookCommands, install: bool) -> io::Result<(Option<Value>, usize, bool)> {
    let desired = commands.codex_group(event);
    let helper = commands.helper.to_str().expect("checked UTF-8");
    let references_helper = |handler: &Value| handler["command"].as_str().is_some_and(|command|
        contains_command_reference(&command.replace("'\\''", "'"), helper));
    if references_helper(&group) { return Err(invalid("invalid managed Codex group")); }
    let matcher_matches = group.get("matcher") == desired.get("matcher");
    let Some(entries) = group.get_mut("hooks").and_then(Value::as_array_mut) else {
        return if CODEX_EVENTS.contains(&event) { Err(invalid("invalid Codex hook group")) } else { Ok((Some(group), 0, false)) };
    };
    let mut owned = 0;
    let mut all_exact = matcher_matches;
    for handler in entries.iter().filter(|handler| references_helper(handler)) {
        let valid_managed = handler.get("type").and_then(Value::as_str) == Some("command")
            && handler.get("command").and_then(Value::as_str).and_then(parse_quoted_command).is_some_and(|tokens| {
                matches!(tokens.as_slice(), [executable, hook, host, ev]
                    if executable == helper && hook == "hook" && host == "codex"
                        && (CODEX_EVENTS.contains(&ev.as_str()) || (event == "PermissionRequest" && ev == event)))
            });
        if !valid_managed {
            return Err(invalid("modified managed Codex hook"));
        }
        if !CODEX_EVENTS.contains(&event) || handler != &desired["hooks"][0] {
            all_exact = false;
        }
        owned += 1;
    }
    if install && owned > 0 && all_exact {
        return Ok((Some(group), owned, true));
    }
    if owned == 0 {
        return Ok((Some(group), 0, false));
    }
    entries.retain(|handler| !references_helper(handler));
    let empty_owned = entries.is_empty()
        && group.as_object().is_some_and(|object| object.keys().all(|key| key == "hooks" || key == "matcher"));
    Ok(((!empty_owned).then_some(group), owned, false))
}

fn strip_claude_group(mut group: Value, commands: &HookCommands) -> io::Result<(Option<Value>, usize)> {
    let Some(entries) = group.get_mut("hooks").and_then(Value::as_array_mut) else {
        return if commands.owns_claude(&group)? { Ok((None, 1)) } else { Ok((Some(group), 0)) };
    };
    let mut owned = 0;
    let mut preserved = Vec::with_capacity(entries.len());
    for candidate in entries.drain(..) {
        if commands.owns_claude(&candidate)? { owned += 1; }
        else { preserved.push(candidate); }
    }
    if owned != 0 && preserved.is_empty() {
        // Group-level fields belong to the user too. Remove the empty group only
        // when its sole remaining meaning was the managed command and matcher.
        let standard_keys = group.as_object().is_some_and(|value: &Map<String, Value>|
            value.keys().all(|key| key == "hooks" || key == "matcher"));
        if standard_keys {
            return Ok((None, owned));
        }
    } else if let Some(target) = group.get_mut("hooks") {
        *target = Value::Array(preserved);
        return Ok((Some(group), owned));
    }
    Ok((Some(group), owned))
}

pub struct Merge {
    pub content: Vec<u8>,
    pub changed: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    const HELPER: &str = "/synthetic/O'Brien/native-hook-bin/coding-lights-native-helper";

    fn fixture() -> HookCommands {
        HookCommands::new(Path::new(HELPER), LegacyPaths {
            claude_dispatcher: Some(PathBuf::from("/synthetic/previous/dispatcher.py")),
            claude_interpreters: vec![PathBuf::from("/synthetic/previous/python3.13")],
            claude_scripts: vec![PathBuf::from("/synthetic/previous/stop.py")],
            grok_build_nodes: vec![PathBuf::from("/synthetic/previous/node")],
            grok_build_scripts: vec![PathBuf::from("/synthetic/previous/status.mjs")],
        }).unwrap()
    }

    #[test]
    fn status_line_install_upgrade_revoke_and_remove_preserve_user_fields() {
        let commands = fixture();
        for host in [Host::ClaudeWithQuota, Host::AntigravityCli] {
            let third = br#"{"statusLine":{"command":"user-status"},"model":"user-model"}"#;
            let install = merge(host, Some(third), &commands).unwrap();
            assert_eq!(crate::strict_json_object(&install.content).unwrap()["statusLine"]["command"], "user-status");
            let install = merge(host, None, &commands).unwrap();
            assert!(!merge(host, Some(&install.content), &commands).unwrap().changed);
            let mut user = crate::strict_json_object(&install.content).unwrap();
            if host == Host::AntigravityCli { assert_eq!(user["statusLine"]["stack_with_default"], true); }
            user["statusLine"]["padding"] = json!(0);
            user["model"] = json!("user-model");
            let mut dependent = user.clone();
            dependent["statusLine"]["command"] = json!(format!("{} | local-formatter", commands.status_command(host)));
            let dependent = serde_json::to_vec(&dependent).unwrap();
            assert!(edit(host, Some(&dependent), &commands, false).is_err());
            let bytes = serde_json::to_vec(&user).unwrap();
            let removed = edit(host, Some(&bytes), &commands, false).unwrap();
            let current = crate::strict_json_object(&removed.content).unwrap();
            assert_eq!(current["statusLine"], json!({"padding":0}));
            assert_eq!(current["model"], "user-model");
            assert!(!edit(host, Some(&removed.content), &commands, false).unwrap().changed);
            if host == Host::ClaudeWithQuota {
                let revoked = merge(Host::Claude, Some(&bytes), &commands).unwrap();
                let current = crate::strict_json_object(&revoked.content).unwrap();
                assert_eq!(current["statusLine"], json!({"padding":0}));
                assert!(!current["hooks"]["Stop"].as_array().unwrap().is_empty());
            }
        }
    }

    #[test]
    fn claude_mixed_upgrade_keeps_third_party_groups_and_validates_all_events() {
        let commands = fixture();
        let old = json!({"type":"command","command":"/synthetic/previous/python3.13",
            "args":["-I","-B","-S","/synthetic/previous/dispatcher.py","PreToolUse"]});
        let sibling = json!({"type":"command","command":"third-party","async":false});
        let custom = json!({"matcher":"Custom", "custom":"external", "hooks":[old, sibling.clone()]});
        let before = json!({"extra":true, "hooks":{"PreToolUse":[custom], "Other":[null]}});
        let updated = merge(Host::Claude, Some(&serde_json::to_vec(&before).unwrap()), &commands).unwrap();
        assert!(updated.changed);
        let after = crate::strict_json_object(&updated.content).unwrap();
        assert_eq!(after["extra"], true);
        assert_eq!(after["hooks"]["Other"], json!([null]));
        assert_eq!(after["hooks"]["PreToolUse"][0],
            json!({"matcher":"Custom", "custom":"external", "hooks":[sibling]}));
        for &event in CLAUDE_EVENTS {
            let last = after["hooks"][event].as_array().unwrap().last().unwrap();
            let command = &last["hooks"][0];
            assert_eq!(command["command"], HELPER);
            assert_eq!(command["args"], json!(["hook", "claude", event]));
            assert_eq!(command["async"], true);
            assert_eq!(command["timeout"], 10);
            match event {
                "PreToolUse" => assert_eq!(last["matcher"], "AskUserQuestion|ExitPlanMode"),
                "PostToolUse" | "PostToolUseFailure" => assert_eq!(last["matcher"], ".*"),
                _ => assert!(last.get("matcher").is_none()),
            }
        }
        let second = merge(Host::Claude, Some(&updated.content), &commands).unwrap();
        assert!(!second.changed);
        assert_eq!(second.content, updated.content);
    }

    #[test]
    fn grok_build_native_ownership_uses_exact_quoted_tokens_and_preserves_nearby_paths() {
        let commands = fixture();
        let unrelated = json!({"command":"'node' '/elsewhere/status.mjs'", "size":3});
        let legacy = json!({"command":"'/synthetic/previous/node' '/synthetic/previous/status.mjs'"});
        let before = json!({"version":1,"hooks":{"stop":[unrelated.clone(),legacy]},"custom": "complete"});
        let after = merge(Host::GrokBuild, Some(&serde_json::to_vec(&before).unwrap()), &commands).unwrap();
        let settings = crate::strict_json_object(&after.content).unwrap();
        assert_eq!(settings["hooks"]["stop"][0], unrelated);
        for &event in GROK_BUILD_EVENTS {
            let command = settings["hooks"][event].as_array().unwrap().last().unwrap();
            assert_eq!(parse_quoted_command(command["command"].as_str().unwrap()).unwrap(),
                [HELPER, "hook", "grok-build", event]);
        }
        assert!(!merge(Host::GrokBuild, Some(&after.content), &commands).unwrap().changed);
    }

    #[test]
    fn antigravity_owns_only_its_exact_five_event_namespace() {
        let commands = fixture();
        let third_party = json!({"other integration": {"PreToolUse": [{"type": "command", "command": "third-party"}]}});
        let prior = serde_json::to_vec(&third_party).unwrap();
        let installed = merge(Host::Antigravity, Some(&prior), &commands).unwrap();
        let settings = crate::strict_json_object(&installed.content).unwrap();
        assert_eq!(settings["other integration"], third_party["other integration"]);
        let ours = settings["coding-lights"].as_object().unwrap();
        assert_eq!(ours.len(), 5);
        assert!(!ours.contains_key("PreToolUse"));
        for &event in ANTIGRAVITY_EVENTS {
            let item = &ours[event][0];
            let handler = if event == "PostToolUse" {
                assert_eq!(item["matcher"], "*");
                &item["hooks"][0]
            } else {
                item
            };
            assert_eq!(handler["type"], "command");
            assert_eq!(handler["timeout"], 1);
            assert_eq!(parse_quoted_command(handler["command"].as_str().unwrap()).unwrap(),
                [HELPER, "hook", "antigravity", event]);
        }
        assert!(!merge(Host::Antigravity, Some(&installed.content), &commands).unwrap().changed);
        let removed = edit(Host::Antigravity, Some(&installed.content), &commands, false).unwrap();
        assert_eq!(crate::strict_json_object(&removed.content).unwrap(), third_party);
        assert!(!edit(Host::Antigravity, Some(&removed.content), &commands, false).unwrap().changed);
        for action in [true, false] {
            assert!(edit(Host::Antigravity, Some(br#"{"coding-lights":{"Stop":[]}}"#), &commands, action).is_err());
        }
    }

    #[test]
    fn codex_replaces_only_our_ambiguous_permission_observer() {
        let commands = fixture();
        let sibling = json!({"type":"command", "command":"third-party"});
        let mut old = commands.codex_group("PermissionRequest");
        old["hooks"].as_array_mut().unwrap().push(sibling.clone());
        let original = serde_json::to_vec(&json!({"hooks":{"PermissionRequest":[old]}})).unwrap();
        for install in [true, false] {
            let result = edit(Host::Codex, Some(&original), &commands, install).unwrap();
            let settings = crate::strict_json_object(&result.content).unwrap();
            assert_eq!(settings["hooks"]["PermissionRequest"], json!([{"hooks":[sibling]}]));
            assert_eq!(settings["hooks"]["PreModelRequest"].is_array(), install);
        }
    }

    #[test]
    fn codex_manages_exact_events_and_keeps_siblings() {
        let commands = fixture();
        let original = br#"{"hooks":{"Stop":[{"hooks":[{"command":"third-party","type":"command"}]}]},"custom":true}"#;
        let update = merge(Host::Codex, Some(original), &commands).unwrap();
        let settings = crate::strict_json_object(&update.content).unwrap();
        assert_eq!(settings["hooks"].as_object().unwrap().len(), CODEX_EVENTS.len());
        assert!(!merge(Host::Codex, Some(&update.content), &commands).unwrap().changed);
        for &event in CODEX_EVENTS {
            let group = settings["hooks"][event].as_array().unwrap().last().unwrap();
            let handler = &group["hooks"][0];
            assert_eq!(handler["timeout"], 3);
            assert_eq!(handler["async"], event != "SessionEnd");
            let expected_matcher = match event {
                "PreToolUse" => Some("request_user_input"),
                "PostToolUse" => Some(".*"),
                _ => None,
            };
            assert_eq!(group["matcher"].as_str(), expected_matcher);
            assert_eq!(parse_quoted_command(handler["command"].as_str().unwrap()).unwrap(), [HELPER, "hook", "codex", event]);
        }
        // Upgrading an older valid managed Codex hook definition (e.g. different timeout) replaces cleanly.
        let mut older = settings.clone();
        older["hooks"]["Stop"][1]["hooks"][0]["timeout"] = json!(5);
        let upgraded = merge(Host::Codex, Some(&serde_json::to_vec(&older).unwrap()), &commands).unwrap();
        assert!(upgraded.changed);
        assert_eq!(crate::strict_json_object(&upgraded.content).unwrap()["hooks"]["Stop"][1]["hooks"][0]["timeout"], 3);
        let mut duplicate = settings.clone();
        duplicate["hooks"]["Stop"].as_array_mut().unwrap().push(commands.codex_group("Stop"));
        for install in [true, false] {
            assert!(edit(Host::Codex, Some(&serde_json::to_vec(&duplicate).unwrap()), &commands, install).is_err());
        }
        let removed = edit(Host::Codex, Some(&update.content), &commands, false).unwrap();
        let clean = crate::strict_json_object(&removed.content).unwrap();
        assert_eq!(clean["hooks"]["Stop"], crate::strict_json_object(original).unwrap()["hooks"]["Stop"]);
        assert_eq!(clean["custom"], true);
    }

    #[test]
    fn malformed_duplicate_or_fake_managed_commands_stop_before_merge() {
        let commands = fixture();
        assert!(merge(Host::Claude, Some(br#"{"hooks":{},"hooks":{}}"#), &commands).is_err());
        assert!(merge(Host::Claude, Some(br#"{"hooks":{"Stop":"invalid"}}"#), &commands).is_err());
        assert!(merge(Host::GrokBuild, Some(br#"{"version":2}"#), &commands).is_err());
        let fake = json!({"hooks":{"stop":[{"command":"'/different/node' '/synthetic/previous/status.mjs'"}]}});
        assert!(merge(Host::GrokBuild, Some(&serde_json::to_vec(&fake).unwrap()), &commands).is_err());
        let fake = json!({"hooks":{"Stop":[{"hooks":[{
            "type":"command","command":"/elsewhere/python3.13",
            "args":["-I","-B","-S","/synthetic/previous/dispatcher.py","Stop"]
        }]}]}});
        assert!(merge(Host::Claude, Some(&serde_json::to_vec(&fake).unwrap()), &commands).is_err());
        let twice = commands.claude_group("Stop");
        let duplicate = json!({"hooks":{"Stop":[twice.clone(), twice]}});
        assert!(merge(Host::Claude, Some(&serde_json::to_vec(&duplicate).unwrap()), &commands).is_err());
    }

    #[test]
    fn rewrites_safe_decimal_forms_but_refuses_rounding_third_party_values() {
        let commands = fixture();
        for host in [Host::Claude, Host::GrokBuild] {
            let safe = br#"{"user":[1E-02, 1.2300, 18446744073709551615, "\"12345678901234567890"]}"#;
            assert!(merge(host, Some(safe), &commands).unwrap().changed);
            for prior in [
                br#"{"user":18446744073709551616}"#.as_slice(),
                br#"{"user":0.1234567890123456789}"#.as_slice(),
                br#"{"user":1e-5000}"#.as_slice(),
            ] {
                assert!(merge(host, Some(prior), &commands).is_err());
            }
        }
    }
}
