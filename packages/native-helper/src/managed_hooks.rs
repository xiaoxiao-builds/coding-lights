//! Pure merge and validation of only the Coding Lights entries in host settings.
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};

use serde_json::{Map, Value, json};

use coding_lights_os_lite::private_files::parse_strict_json_object as strict_json_object;

pub const CLAUDE_EVENTS: &[&str] = &[
    "SessionStart", "CwdChanged", "Notification", "PermissionRequest", "PermissionDenied",
    "PreToolUse", "Elicitation", "ElicitationResult", "UserPromptSubmit", "PostToolUse",
    "PostToolUseFailure", "SubagentStart", "SubagentStop", "TeammateIdle", "Stop",
    "StopFailure", "SessionEnd",
];
pub const CODEX_EVENTS: &[&str] = &[
    "SessionStart", "UserPromptSubmit", "PreModelRequest", "PreToolUse", "PermissionRequest",
    "PostToolUse", "Stop", "Interrupt", "SessionEnd",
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

pub struct HookCommands {
    helper: PathBuf,
}

impl HookCommands {
    pub fn new(helper: &Path) -> io::Result<Self> {
        if helper.file_name().is_none_or(|name| name != "coding-lights-native-helper") {
            return Err(invalid("managed executable name is invalid"));
        }
        if !absolute_command_path(helper) {
            return Err(invalid("managed executable path is invalid"));
        }
        Ok(Self { helper: helper.to_owned() })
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
            "PreToolUse" => group["matcher"] = json!("request_user_input|request_user_input_async"),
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

    fn owns_claude(&self, entry: &Value, outer_event: &str) -> io::Result<bool> {
        let command = entry.get("command").and_then(Value::as_str).unwrap_or("");
        let helper = self.helper.to_str().expect("checked UTF-8");
        if command != helper {
            return Ok(false);
        }
        let args = entry.get("args").and_then(Value::as_array);
        let exact = CLAUDE_EVENTS.contains(&outer_event)
            && entry.get("type").and_then(Value::as_str) == Some("command")
            && args.is_some_and(|args| args.len() == 3
                && args[0] == "hook" && args[1] == "claude"
                && args[2].as_str() == Some(outer_event));
        if exact { Ok(true) } else { Err(invalid("malformed managed Claude entry")) }
    }

    fn owns_grok_build(&self, entry: &Value, outer_event: &str) -> io::Result<bool> {
        let Some(command) = entry.get("command").and_then(Value::as_str) else { return Ok(false) };
        let helper = self.helper.to_str().expect("checked UTF-8");
        let quoted = shell_quote(helper);
        let Some(tokens) = parse_quoted_command(command) else {
            return if text_references_helper(command, helper, &quoted) {
                Err(invalid("malformed managed Grok Build reference"))
            } else {
                Ok(false)
            };
        };
        if !tokens.iter().any(|token| token == helper) {
            return Ok(false);
        }
        let exact = matches!(
            tokens.as_slice(),
            [executable, hook, host, event]
                if executable == helper && hook == "hook"
                    && host == "grok-build"
                    && GROK_BUILD_EVENTS.contains(&outer_event)
                    && event == outer_event
        );
        if exact { Ok(true) } else { Err(invalid("malformed managed Grok Build command")) }
    }
}

fn absolute_command_path(path: &Path) -> bool {
    path.to_str().is_some_and(|value| {
        value.starts_with('/') && value.len() <= 4096 && !value.chars().any(char::is_control)
            && value[1..].split('/').all(|name| !matches!(name, "" | "." | ".."))
            && path.components().skip(1).all(|part| matches!(part, Component::Normal(_)))
    })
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
    if let Some(bytes) = prior {
        // Reuse the exact read-only ownership & reference gate before mutating anything.
        inspect(host, bytes, commands)?;
    }
    let mut settings = strict_json_object(prior.unwrap_or(b"{}"))?;
    let original = settings.clone();
    let root = settings.as_object_mut().ok_or_else(|| invalid("managed settings root is not an object"))?;
    if matches!(host, Host::Claude | Host::ClaudeWithQuota | Host::AntigravityCli) {
        let agy = host == Host::AntigravityCli;
        let command = commands.status_command(host);
        let fixed = commands.helper().to_str().expect("checked UTF-8");
        let quoted = shell_quote(fixed);
        let enabled = install && host != Host::Claude;
        let mut desired = json!({ "type": "command", "command": command });
        if agy { desired["stack_with_default"] = json!(true); }
        if let Some(line) = root.get_mut("statusLine").and_then(Value::as_object_mut) {
            if line.get("command") == desired.get("command") {
                if enabled {
                    if line.get("type").is_some_and(|v| v != "command") {
                        return Err(invalid("conflicting statusLine type"));
                    }
                    line.insert("type".into(), json!("command"));
                    if agy && !line.contains_key("stack_with_default") {
                        line.insert("stack_with_default".into(), json!(true));
                    }
                } else {
                    // A host may normalize the file or add its own statusLine preferences.
                    for (key, value) in desired.as_object().unwrap() {
                        if line.get(key) == Some(value) { line.remove(key); }
                    }
                    if line.is_empty() { root.remove("statusLine"); }
                }
            } else if enabled && !line.contains_key("command") {
                if line.values().any(|value| value_references_helper(value, fixed, &quoted)) {
                    return Err(invalid("custom status line still references the managed helper"));
                }
                if line.get("type").is_some_and(|v| v != "command") {
                    return Err(invalid("conflicting statusLine type"));
                }
                line.insert("type".into(), json!("command"));
                line.insert("command".into(), json!(command));
                // Preserve any explicit user preference (e.g. stack_with_default: false).
                if agy && !line.contains_key("stack_with_default") {
                    line.insert("stack_with_default".into(), json!(true));
                }
            } else if line.values().any(|value| value_references_helper(value, fixed, &quoted))
                || line.get("command").and_then(Value::as_str).is_some_and(|text| {
                    let decoded = text.replace("'\\''", "'");
                    contains_command_reference(&decoded, fixed)
                })
            {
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
                if group.get("hooks").is_some_and(|nested| !nested.is_array())
                    && managed.contains(&event.as_str())
                {
                    return Err(invalid("managed Claude group must contain a Hook list"));
                }
                let (kept, owned) = strip_claude_group(group, event, commands)?;
                preserved.extend(kept);
                owned
            } else if commands.owns_grok_build(&group, event)? {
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
    let quoted = shell_quote(helper);
    let references_helper = |handler: &Value| handler["command"].as_str().is_some_and(|command|
        text_references_helper(command, helper, &quoted));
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
                        && ev == event
                        && CODEX_EVENTS.contains(&event))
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

fn strip_claude_group(mut group: Value, event: &str, commands: &HookCommands) -> io::Result<(Option<Value>, usize)> {
    let Some(entries) = group.get_mut("hooks").and_then(Value::as_array_mut) else {
        return if commands.owns_claude(&group, event)? { Ok((None, 1)) } else { Ok((Some(group), 0)) };
    };
    let mut owned = 0;
    let mut preserved = Vec::with_capacity(entries.len());
    for candidate in entries.drain(..) {
        if commands.owns_claude(&candidate, event)? { owned += 1; }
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

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Inspection {
    pub managed: bool,
    pub foreign: bool,
    pub status_line_foreign: bool,
}

fn shell_unquote_candidate(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    let mut in_single = false;
    let mut in_double = false;
    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                out.push(ch);
            }
        } else if in_double {
            match ch {
                '"' => in_double = false,
                '\\' => {
                    if let Some(next) = chars.next() {
                        if matches!(next, '"' | '\\' | '$' | '`') {
                            out.push(next);
                        } else {
                            out.push('\\');
                            out.push(next);
                        }
                    }
                }
                other => out.push(other),
            }
        } else {
            match ch {
                '\'' => in_single = true,
                '"' => in_double = true,
                '\\' => {
                    if let Some(next) = chars.next() {
                        out.push(next);
                    }
                }
                other => out.push(other),
            }
        }
    }
    out
}

fn text_references_helper(text: &str, fixed: &str, quoted: &str) -> bool {
    if text.contains(fixed) || text.contains(quoted) {
        return true;
    }
    let mut current = text.to_owned();
    for _ in 0..4 {
        let next = shell_unquote_candidate(&current);
        if next == current {
            break;
        }
        if next.contains(fixed) {
            return true;
        }
        current = next;
    }
    false
}

fn value_references_helper(value: &Value, fixed: &str, quoted: &str) -> bool {
    match value {
        Value::String(text) => text_references_helper(text, fixed, quoted),
        Value::Array(items) => items.iter().any(|item| value_references_helper(item, fixed, quoted)),
        Value::Object(map) => map.values().any(|item| value_references_helper(item, fixed, quoted)),
        _ => false,
    }
}

fn object_other_fields_reference_helper(value: &Value, skip_key: &str, fixed: &str, quoted: &str) -> bool {
    value.as_object().is_some_and(|map| {
        map.iter().any(|(key, item)| key != skip_key && value_references_helper(item, fixed, quoted))
    })
}

/// Read-only inspection of a host settings file against the exact managed schemas
/// owned by this module. Any unrecognized or malformed helper reference returns Err.
pub fn inspect(host: Host, bytes: &[u8], commands: &HookCommands) -> io::Result<Inspection> {
    if bytes.len() > SETTINGS_MAX_BYTES {
        return Err(invalid("managed settings exceeds supported size"));
    }
    let doc = strict_json_object(bytes)?;
    let root = doc.as_object().ok_or_else(|| invalid("managed settings root is not an object"))?;
    let fixed = commands.helper.to_str().ok_or_else(|| invalid("invalid helper path"))?;
    let quoted = shell_quote(fixed);
    let references = |s: &str| text_references_helper(s, fixed, &quoted);
    let mut result = Inspection::default();

    if host == Host::AntigravityCli {
        let expected = commands.status_command(Host::AntigravityCli);
        for (key, value) in root {
            if key == "statusLine" {
                if let Some(cmd) = value.get("command").and_then(Value::as_str) {
                    if references(cmd) {
                        if cmd != expected
                            || value.get("type").is_some_and(|v| v != "command")
                            || object_other_fields_reference_helper(value, "command", fixed, &quoted)
                        {
                            return Err(invalid("conflicting Antigravity CLI statusLine"));
                        }
                        result.managed = true;
                    } else {
                        if value_references_helper(value, fixed, &quoted) {
                            return Err(invalid("conflicting Antigravity CLI statusLine"));
                        }
                        result.foreign = true;
                    }
                } else if value_references_helper(value, fixed, &quoted) {
                    return Err(invalid("conflicting Antigravity CLI statusLine"));
                }
            } else if value_references_helper(value, fixed, &quoted) {
                return Err(invalid("unexpected helper reference in Antigravity CLI settings"));
            }
        }
        return Ok(result);
    }

    if host == Host::Antigravity {
        let desired = commands.antigravity_namespace();
        for (key, value) in root {
            if key == "coding-lights" {
                if *value != desired {
                    return Err(invalid("conflicting Antigravity hook namespace"));
                }
                result.managed = true;
            } else {
                if value_references_helper(value, fixed, &quoted) {
                    return Err(invalid("unexpected helper reference in Antigravity settings"));
                }
                result.foreign = true;
            }
        }
        return Ok(result);
    }

    if host == Host::GrokBuild {
        if root.get("version").is_some_and(|version| version.as_u64() != Some(1)) {
            return Err(invalid("unsupported Grok Build hook schema"));
        }
        for (key, value) in root {
            if key != "hooks" && key != "version" && value_references_helper(value, fixed, &quoted) {
                return Err(invalid("unexpected helper reference in Grok Build settings"));
            }
        }
        if doc["hooks"].is_null() {
            return Ok(result);
        }
        let hooks = doc["hooks"].as_object().ok_or_else(|| invalid("Grok Build hooks is not an object"))?;
        for (event, entries) in hooks {
            let mut count = 0;
            let entries = entries.as_array().ok_or_else(|| invalid("Grok Build hook event is not a list"))?;
            for entry in entries {
                let command = entry["command"].as_str().unwrap_or_default();
                if !references(command) {
                    if value_references_helper(entry, fixed, &quoted) {
                        return Err(invalid("unexpected helper reference in Grok Build entry"));
                    }
                    result.foreign = true;
                    continue;
                }
                let exact = GROK_BUILD_EVENTS.contains(&event.as_str())
                    && command == format!("{quoted} 'hook' 'grok-build' '{event}'")
                    && entry.as_object().is_some_and(|map| map.len() == 1);
                if !exact || count != 0 {
                    return Err(invalid("conflicting Grok Build hook entry"));
                }
                count += 1;
                result.managed = true;
            }
        }
        return Ok(result);
    }

    let is_claude = matches!(host, Host::Claude | Host::ClaudeWithQuota);
    for (key, value) in root {
        if key != "hooks" && key != "statusLine" && value_references_helper(value, fixed, &quoted) {
            return Err(invalid("unexpected helper reference in managed settings"));
        }
    }
    if let Some(status_line) = root.get("statusLine").filter(|v| !v.is_null()) {
        if let Some(cmd) = status_line.get("command").and_then(Value::as_str) {
            if references(cmd) {
                if !is_claude
                    || cmd != commands.status_command(Host::Claude)
                    || status_line.get("type").is_some_and(|v| v != "command")
                    || object_other_fields_reference_helper(status_line, "command", fixed, &quoted)
                {
                    return Err(invalid("conflicting statusLine helper reference"));
                }
                result.managed = true;
            } else {
                if value_references_helper(status_line, fixed, &quoted) {
                    return Err(invalid("conflicting statusLine helper reference"));
                }
                if is_claude {
                    result.status_line_foreign = true;
                }
            }
        } else if value_references_helper(status_line, fixed, &quoted) {
            return Err(invalid("conflicting statusLine helper reference"));
        }
    }
    if doc["hooks"].is_null() {
        return Ok(result);
    }
    let hooks = doc["hooks"].as_object().ok_or_else(|| invalid("managed hooks is not an object"))?;
    for (event, groups) in hooks {
        let mut count = 0;
        let groups = groups.as_array().ok_or_else(|| invalid("managed hook event is not a list"))?;
        for group in groups {
            if group.get("hooks").is_some()
                && object_other_fields_reference_helper(group, "hooks", fixed, &quoted)
            {
                return Err(invalid("unexpected helper reference on hook group"));
            }
            let entries = match group.get("hooks") {
                Some(v) => v.as_array().ok_or_else(|| invalid("hook group entries not a list"))?.as_slice(),
                None if is_claude => std::slice::from_ref(group),
                None => return Err(invalid("missing hooks array in Codex hook group")),
            };
            for hook in entries {
                let command = hook["command"].as_str().unwrap_or_default();
                if !references(command) {
                    // A wrapper can call the fixed helper through its arguments or other fields.
                    // Do not revoke it or withdraw the binary out from under it.
                    if value_references_helper(hook, fixed, &quoted) {
                        return Err(invalid("wrapper hook references helper"));
                    }
                    result.foreign = true;
                    continue;
                }
                let exact = if is_claude {
                    CLAUDE_EVENTS.contains(&event.as_str())
                        && command == fixed
                        && hook["args"] == json!(["hook", "claude", event])
                        && !object_other_fields_reference_helper(hook, "command", fixed, &quoted)
                } else {
                    CODEX_EVENTS.contains(&event.as_str())
                        && command == format!("{quoted} 'hook' 'codex' '{event}'")
                        && !object_other_fields_reference_helper(hook, "command", fixed, &quoted)
                };
                if !exact || hook["type"] != "command" || count != 0 {
                    return Err(invalid("conflicting managed hook entry"));
                }
                count += 1;
                result.managed = true;
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HELPER: &str = "/synthetic/O'Brien/native-hook-bin/coding-lights-native-helper";

    fn fixture() -> HookCommands {
        HookCommands::new(Path::new(HELPER)).unwrap()
    }

    #[test]
    fn status_line_install_upgrade_revoke_and_remove_preserve_user_fields() {
        let commands = fixture();
        for host in [Host::ClaudeWithQuota, Host::AntigravityCli] {
            let third = br#"{"statusLine":{"command":"user-status"},"model":"user-model"}"#;
            let install = merge(host, Some(third), &commands).unwrap();
            assert_eq!(strict_json_object(&install.content).unwrap()["statusLine"]["command"], "user-status");
            let install = merge(host, None, &commands).unwrap();
            assert!(!merge(host, Some(&install.content), &commands).unwrap().changed);
            let mut user = strict_json_object(&install.content).unwrap();
            if host == Host::AntigravityCli { assert_eq!(user["statusLine"]["stack_with_default"], true); }
            user["statusLine"]["padding"] = json!(0);
            user["model"] = json!("user-model");
            let mut dependent = user.clone();
            dependent["statusLine"]["command"] = json!(format!("{} | local-formatter", commands.status_command(host)));
            let dependent = serde_json::to_vec(&dependent).unwrap();
            assert!(edit(host, Some(&dependent), &commands, false).is_err());
            let bytes = serde_json::to_vec(&user).unwrap();
            let removed = edit(host, Some(&bytes), &commands, false).unwrap();
            let current = strict_json_object(&removed.content).unwrap();
            assert_eq!(current["statusLine"], json!({"padding":0}));
            assert_eq!(current["model"], "user-model");
            assert!(!edit(host, Some(&removed.content), &commands, false).unwrap().changed);
            if host == Host::ClaudeWithQuota {
                let revoked = merge(Host::Claude, Some(&bytes), &commands).unwrap();
                let current = strict_json_object(&revoked.content).unwrap();
                assert_eq!(current["statusLine"], json!({"padding":0}));
                assert!(!current["hooks"]["Stop"].as_array().unwrap().is_empty());
            }
        }
    }

    #[test]
    fn claude_mixed_upgrade_keeps_third_party_groups_and_validates_all_events() {
        let commands = fixture();
        let old = json!({"type":"command","command":HELPER,"args":["hook","claude","PreToolUse"],"timeout":5});
        let sibling = json!({"type":"command","command":"third-party","async":false});
        let custom = json!({"matcher":"Custom", "custom":"external", "hooks":[old, sibling.clone()]});
        let before = json!({"extra":true, "hooks":{"PreToolUse":[custom], "Other":[null]}});
        let updated = merge(Host::Claude, Some(&serde_json::to_vec(&before).unwrap()), &commands).unwrap();
        assert!(updated.changed);
        let after = strict_json_object(&updated.content).unwrap();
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
        let before = json!({"version":1,"hooks":{"stop":[unrelated.clone()]},"custom": "complete"});
        let after = merge(Host::GrokBuild, Some(&serde_json::to_vec(&before).unwrap()), &commands).unwrap();
        let settings = strict_json_object(&after.content).unwrap();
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
        let settings = strict_json_object(&installed.content).unwrap();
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
        assert_eq!(strict_json_object(&removed.content).unwrap(), third_party);
        assert!(!edit(Host::Antigravity, Some(&removed.content), &commands, false).unwrap().changed);
        for action in [true, false] {
            assert!(edit(Host::Antigravity, Some(br#"{"coding-lights":{"Stop":[]}}"#), &commands, action).is_err());
        }
    }

    #[test]
    fn codex_manages_permission_request_and_keeps_siblings() {
        let commands = fixture();
        let sibling = json!({"type":"command", "command":"third-party"});
        let mut old = commands.codex_group("PermissionRequest");
        old["hooks"].as_array_mut().unwrap().push(sibling.clone());
        let original = serde_json::to_vec(&json!({"hooks":{"PermissionRequest":[old]}})).unwrap();
        let installed = edit(Host::Codex, Some(&original), &commands, true).unwrap();
        let installed_settings = strict_json_object(&installed.content).unwrap();
        assert_eq!(installed_settings["hooks"]["PermissionRequest"].as_array().unwrap().len(), 1);
        assert_eq!(installed_settings["hooks"]["PermissionRequest"][0]["hooks"].as_array().unwrap().len(), 2);
        assert!(installed_settings["hooks"]["PreModelRequest"].is_array());
        let removed = edit(Host::Codex, Some(&installed.content), &commands, false).unwrap();
        let removed_settings = strict_json_object(&removed.content).unwrap();
        assert_eq!(removed_settings["hooks"]["PermissionRequest"], json!([{"hooks":[sibling]}]));
        assert!(removed_settings["hooks"]["PreModelRequest"].as_array().is_none_or(Vec::is_empty));
    }

    #[test]
    fn codex_manages_exact_events_and_keeps_siblings() {
        let commands = fixture();
        let original = br#"{"hooks":{"Stop":[{"hooks":[{"command":"third-party","type":"command"}]}]},"custom":true}"#;
        let update = merge(Host::Codex, Some(original), &commands).unwrap();
        let settings = strict_json_object(&update.content).unwrap();
        assert_eq!(settings["hooks"].as_object().unwrap().len(), CODEX_EVENTS.len());
        assert!(!merge(Host::Codex, Some(&update.content), &commands).unwrap().changed);
        for &event in CODEX_EVENTS {
            let group = settings["hooks"][event].as_array().unwrap().last().unwrap();
            let handler = &group["hooks"][0];
            assert_eq!(handler["timeout"], 3);
            assert_eq!(handler["async"], event != "SessionEnd");
            let expected_matcher = match event {
                "PreToolUse" => Some("request_user_input|request_user_input_async"),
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
        assert_eq!(strict_json_object(&upgraded.content).unwrap()["hooks"]["Stop"][1]["hooks"][0]["timeout"], 3);
        let mut duplicate = settings.clone();
        duplicate["hooks"]["Stop"].as_array_mut().unwrap().push(commands.codex_group("Stop"));
        for install in [true, false] {
            assert!(edit(Host::Codex, Some(&serde_json::to_vec(&duplicate).unwrap()), &commands, install).is_err());
        }
        let removed = edit(Host::Codex, Some(&update.content), &commands, false).unwrap();
        let clean = strict_json_object(&removed.content).unwrap();
        assert_eq!(clean["hooks"]["Stop"], strict_json_object(original).unwrap()["hooks"]["Stop"]);
        assert_eq!(clean["custom"], true);
    }

    #[test]
    fn malformed_duplicate_or_fake_managed_commands_stop_before_merge() {
        let commands = fixture();
        assert!(merge(Host::Claude, Some(br#"{"hooks":{},"hooks":{}}"#), &commands).is_err());
        assert!(merge(Host::Claude, Some(br#"{"hooks":{"Stop":"invalid"}}"#), &commands).is_err());
        assert!(merge(Host::GrokBuild, Some(br#"{"version":2}"#), &commands).is_err());
        let fake = json!({"hooks":{"stop":[{"command":format!("{} 'hook' 'grok-build' 'unknown'", shell_quote(HELPER))}]}});
        assert!(merge(Host::GrokBuild, Some(&serde_json::to_vec(&fake).unwrap()), &commands).is_err());
        let fake = json!({"hooks":{"Stop":[{"hooks":[{
            "type":"command","command":HELPER,"args":["hook","claude","UnknownEvent"]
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

    #[test]
    fn inspect_enforces_event_allowlist_and_status_line_wrapper_references() {
        let commands = fixture();
        // Unknown Claude and Codex events with self-consistent commands must be rejected by inspect().
        let unknown_claude = json!({"hooks":{"UnknownEvent":[{"hooks":[{
            "type":"command","command":HELPER,"args":["hook","claude","UnknownEvent"]
        }]}]}});
        assert!(inspect(Host::Claude, &serde_json::to_vec(&unknown_claude).unwrap(), &commands).is_err());

        let unknown_codex = json!({"hooks":{"UnknownEvent":[{"hooks":[{
            "type":"command","command":format!("{} 'hook' 'codex' 'UnknownEvent'", shell_quote(HELPER))
        }]}]}});
        assert!(inspect(Host::Codex, &serde_json::to_vec(&unknown_codex).unwrap(), &commands).is_err());

        // Legacy Codex PermissionRequest hook remains recognized as managed so repair/remove works.
        let legacy_codex = json!({"hooks":{"PermissionRequest":[commands.codex_group("PermissionRequest")]}});
        assert!(inspect(Host::Codex, &serde_json::to_vec(&legacy_codex).unwrap(), &commands).unwrap().managed);

        // Wrapper statusLine referencing helper in args must be flagged as conflict for both Claude and AntigravityCli.
        let wrapper_status = json!({"statusLine":{"type":"command","command":"custom-wrapper","args":[HELPER]}});
        let bytes = serde_json::to_vec(&wrapper_status).unwrap();
        assert!(inspect(Host::Claude, &bytes, &commands).is_err());
        assert!(inspect(Host::AntigravityCli, &bytes, &commands).is_err());
        assert!(edit(Host::Claude, Some(&bytes), &commands, false).is_err());
        assert!(edit(Host::AntigravityCli, Some(&bytes), &commands, false).is_err());
    }

    #[test]
    fn status_line_reenable_restores_command_while_preserving_user_padding() {
        let commands = fixture();
        for host in [Host::ClaudeWithQuota, Host::AntigravityCli] {
            let prior = br#"{"statusLine":{"padding":0},"model":"user-model"}"#;
            let enabled = merge(host, Some(prior), &commands).unwrap();
            assert!(enabled.changed);
            let parsed = strict_json_object(&enabled.content).unwrap();
            assert_eq!(parsed["statusLine"]["command"], commands.status_command(host));
            assert_eq!(parsed["statusLine"]["type"], "command");
            assert_eq!(parsed["statusLine"]["padding"], 0);
            assert_eq!(parsed["model"], "user-model");
            if host == Host::AntigravityCli {
                assert_eq!(parsed["statusLine"]["stack_with_default"], true);
            }
            assert!(inspect(host, &enabled.content, &commands).unwrap().managed);
        }

        // Antigravity CLI user preference stack_with_default: false must survive enable -> disable round-trip.
        let prior = br#"{"statusLine":{"stack_with_default":false,"padding":1}}"#;
        let enabled = merge(Host::AntigravityCli, Some(prior), &commands).unwrap();
        let enabled_doc = strict_json_object(&enabled.content).unwrap();
        assert_eq!(enabled_doc["statusLine"]["command"], commands.status_command(Host::AntigravityCli));
        assert_eq!(enabled_doc["statusLine"]["stack_with_default"], false);
        assert_eq!(enabled_doc["statusLine"]["padding"], 1);
        let disabled = edit(Host::AntigravityCli, Some(&enabled.content), &commands, false).unwrap();
        let disabled_doc = strict_json_object(&disabled.content).unwrap();
        assert_eq!(disabled_doc["statusLine"], json!({"stack_with_default": false, "padding": 1}));
    }

    #[test]
    fn shell_escaped_paths_mismatched_events_and_extra_helper_fields_fail_both_inspect_and_edit() {
        let space_helper = "/Users/example/Library/Application Support/Coding Lights/native-hook-bin/coding-lights-native-helper";
        let commands = HookCommands::new(Path::new(space_helper)).unwrap();
        let escaped = "/Users/example/Library/Application\\ Support/Coding\\ Lights/native-hook-bin/coding-lights-native-helper";
        for wrapped_cmd in [
            format!("sh -c {escaped}"),
            format!("sh -c '{escaped}'"),
        ] {
            let wrapper = json!({"hooks":{"Stop":[{"hooks":[{"type":"command","command":wrapped_cmd}]}]}});
            let bytes = serde_json::to_vec(&wrapper).unwrap();
            assert!(inspect(Host::Codex, &bytes, &commands).is_err());
            assert!(edit(Host::Codex, Some(&bytes), &commands, false).is_err());
        }

        // statusLine with non-"command" type and matching helper command must fail inspect() and edit() in all directions.
        for host in [Host::Claude, Host::ClaudeWithQuota, Host::AntigravityCli] {
            let bad_type = json!({"statusLine":{"type":"custom","command":commands.status_command(host)}});
            let bytes = serde_json::to_vec(&bad_type).unwrap();
            assert!(inspect(host, &bytes, &commands).is_err());
            assert!(edit(host, Some(&bytes), &commands, true).is_err());
            assert!(edit(host, Some(&bytes), &commands, false).is_err());
        }

        // Mismatched outer vs inner event must fail both inspect() and edit().
        let mismatched_claude = json!({"hooks":{"Notification":[{"hooks":[{
            "type":"command","command":space_helper,"args":["hook","claude","Stop"]
        }]}]}});
        let bytes = serde_json::to_vec(&mismatched_claude).unwrap();
        assert!(inspect(Host::Claude, &bytes, &commands).is_err());
        assert!(edit(Host::Claude, Some(&bytes), &commands, false).is_err());

        let mismatched_codex = json!({"hooks":{"Notification":[{"hooks":[{
            "type":"command","command":format!("{} 'hook' 'codex' 'Stop'", shell_quote(space_helper))
        }]}]}});
        let bytes = serde_json::to_vec(&mismatched_codex).unwrap();
        assert!(inspect(Host::Codex, &bytes, &commands).is_err());
        assert!(edit(Host::Codex, Some(&bytes), &commands, false).is_err());

        // statusLine with exact managed command plus extra helper reference in args must fail edit() too.
        let extra_ref = json!({"statusLine":{
            "type":"command",
            "command":commands.status_command(Host::Claude),
            "args":[space_helper]
        }});
        let bytes = serde_json::to_vec(&extra_ref).unwrap();
        assert!(inspect(Host::ClaudeWithQuota, &bytes, &commands).is_err());
        assert!(edit(Host::ClaudeWithQuota, Some(&bytes), &commands, false).is_err());
        assert!(edit(Host::ClaudeWithQuota, Some(&bytes), &commands, true).is_err());
    }
}
