use coding_lights_core::hosts::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::fs::{self, File, Metadata};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

pub const ACCESS_TOKEN_FILE_NAME: &str = "daemon-access-token";
pub const ACCESS_TOKEN_FILE_MAX_BYTES: usize = 130;
pub const PRIVATE_TEXT_MAX_BYTES: usize = 64 * 1024;
pub const RUNTIME_CONFIG_SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeConfig {
    pub claude_status_line_quota_access_enabled: bool,
    pub antigravity_cli_status_line_quota_access_enabled: bool,
    pub antigravity_hook_access_enabled: bool,
    pub antigravity_conversation_metadata_access_enabled: bool,
    pub codex_session_access_enabled: bool,
    pub codex_quota_network_access_enabled: bool,
    pub claude_conversation_metadata_access_enabled: bool,
    pub codex_conversation_metadata_access_enabled: bool,
    pub grok_build_conversation_metadata_access_enabled: bool,
}

impl RuntimeConfig {
    /// Serializes to the canonical nested camelCase `runtime.json` document with trailing newline.
    pub fn to_pretty_json_bytes(&self) -> Result<Vec<u8>, &'static str> {
        let doc = serde_json::json!({
            "schemaVersion": RUNTIME_CONFIG_SCHEMA_VERSION,
            "codex": {
                "conversationMetadataAccessEnabled": self.codex_conversation_metadata_access_enabled,
                "sessionAccessEnabled": self.codex_session_access_enabled,
                "quotaNetworkAccessEnabled": self.codex_quota_network_access_enabled,
            },
            "claude": {
                "statusLineQuotaAccessEnabled": self.claude_status_line_quota_access_enabled,
                "conversationMetadataAccessEnabled": self.claude_conversation_metadata_access_enabled,
            },
            "grokBuild": {
                "conversationMetadataAccessEnabled": self.grok_build_conversation_metadata_access_enabled,
            },
            "antigravity": {
                "cliStatusLineQuotaAccessEnabled": self.antigravity_cli_status_line_quota_access_enabled,
                "hookAccessEnabled": self.antigravity_hook_access_enabled,
                "conversationMetadataAccessEnabled": self.antigravity_conversation_metadata_access_enabled,
            },
        });
        let mut bytes =
            serde_json::to_vec_pretty(&doc).map_err(|_| "failed to serialize runtime config")?;
        bytes.push(b'\n');
        Ok(bytes)
    }

    pub fn to_json_string(&self) -> Result<String, &'static str> {
        let bytes = self.to_pretty_json_bytes()?;
        String::from_utf8(bytes).map_err(|_| "failed to serialize runtime config")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeConfigObservation {
    pub ok: bool,
    pub config: RuntimeConfig,
}

/// Strict recursive-descent JSON parser rejecting duplicate object keys and excessive nesting.
pub fn parse_strict_json(text: &str, strict_integers: bool) -> Result<Value, &'static str> {
    parse_strict_json_with_options(text, strict_integers, &[], 32)
}

/// Strict recursive-descent JSON parser with caller-chosen nesting limit (e.g.
/// `THIRD_PARTY_JSON_MAX_DEPTH` = `127` to match `serde_json`'s default container recursion bound).
pub fn parse_strict_json_with_depth(
    text: &str,
    strict_integers: bool,
    max_depth: usize,
) -> Result<Value, &'static str> {
    parse_strict_json_with_options(text, strict_integers, &[], max_depth)
}

/// Exact container nesting bound matching `serde_json::Deserializer`'s default `remaining_depth = 128`
/// (which rejects entering the 128th nested container, permitting at most 127 nested containers).
pub const THIRD_PARTY_JSON_MAX_DEPTH: usize = 127;

/// Strict UTF-8 JSON object parser rejecting duplicate keys (for third-party host settings,
/// receipts, and hooks — matches `serde_json`'s exact container nesting bound so deeply nested
/// third-party extension settings remain manageable).
pub fn parse_strict_json_object(bytes: &[u8]) -> io::Result<Value> {
    let text = std::str::from_utf8(bytes).map_err(|_| io::Error::from(ErrorKind::InvalidData))?;
    let value = parse_strict_json_with_options(text, false, &[], THIRD_PARTY_JSON_MAX_DEPTH)
        .map_err(|_| io::Error::from(ErrorKind::InvalidData))?;
    if value.is_object() {
        Ok(value)
    } else {
        Err(ErrorKind::InvalidData.into())
    }
}

pub fn parse_strict_json_with_int_keys(
    text: &str,
    strict_integers: bool,
    strict_int_keys: &[&str],
) -> Result<Value, &'static str> {
    parse_strict_json_with_options(text, strict_integers, strict_int_keys, 32)
}

fn parse_strict_json_with_options(
    text: &str,
    strict_integers: bool,
    strict_int_keys: &[&str],
    max_depth: usize,
) -> Result<Value, &'static str> {
    let mut parser = StrictJsonParser {
        bytes: text.as_bytes(),
        src: text,
        pos: 0,
        strict_integers,
        strict_int_keys,
        max_depth,
    };
    let val = parser.parse_value(0, false)?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err("trailing JSON content");
    }
    Ok(val)
}

struct StrictJsonParser<'a> {
    bytes: &'a [u8],
    src: &'a str,
    pos: usize,
    strict_integers: bool,
    strict_int_keys: &'a [&'a str],
    max_depth: usize,
}

impl<'a> StrictJsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }

    fn parse_string(&mut self) -> Result<String, &'static str> {
        let start = self.pos;
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err("expected string");
        }
        self.pos += 1;
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'\\' => {
                    self.pos += 2;
                    if self.pos > self.bytes.len() {
                        return Err("unterminated escape");
                    }
                }
                b'"' => {
                    self.pos += 1;
                    return serde_json::from_str::<String>(&self.src[start..self.pos])
                        .map_err(|_| "invalid string");
                }
                _ => self.pos += 1,
            }
        }
        Err("unterminated string")
    }

    fn parse_value(&mut self, depth: usize, require_int: bool) -> Result<Value, &'static str> {
        if depth > self.max_depth {
            return Err("JSON nesting too deep");
        }
        self.skip_ws();
        let &ch = self.bytes.get(self.pos).ok_or("unexpected EOF")?;
        match ch {
            b'{' => {
                if depth >= self.max_depth {
                    return Err("JSON nesting too deep");
                }
                self.pos += 1;
                self.skip_ws();
                let mut map = Map::new();
                let mut seen = BTreeSet::new();
                if self.bytes.get(self.pos) == Some(&b'}') {
                    self.pos += 1;
                    return Ok(Value::Object(map));
                }
                loop {
                    self.skip_ws();
                    let key = self.parse_string()?;
                    if !seen.insert(key.clone()) {
                        return Err("duplicate object key");
                    }
                    self.skip_ws();
                    if self.bytes.get(self.pos) != Some(&b':') {
                        return Err("expected colon");
                    }
                    self.pos += 1;
                    let child_int = self.strict_int_keys.contains(&key.as_str());
                    let val = self.parse_value(depth + 1, child_int)?;
                    map.insert(key, val);
                    self.skip_ws();
                    match self.bytes.get(self.pos) {
                        Some(&b'}') => {
                            self.pos += 1;
                            return Ok(Value::Object(map));
                        }
                        Some(&b',') => {
                            self.pos += 1;
                        }
                        _ => return Err("expected comma or closing brace"),
                    }
                }
            }
            b'[' => {
                if depth >= self.max_depth {
                    return Err("JSON nesting too deep");
                }
                self.pos += 1;
                self.skip_ws();
                let mut arr = Vec::new();
                if self.bytes.get(self.pos) == Some(&b']') {
                    self.pos += 1;
                    return Ok(Value::Array(arr));
                }
                loop {
                    arr.push(self.parse_value(depth + 1, false)?);
                    self.skip_ws();
                    match self.bytes.get(self.pos) {
                        Some(&b']') => {
                            self.pos += 1;
                            return Ok(Value::Array(arr));
                        }
                        Some(&b',') => {
                            self.pos += 1;
                        }
                        _ => return Err("expected comma or closing bracket"),
                    }
                }
            }
            b'"' => Ok(Value::String(self.parse_string()?)),
            b't' => {
                if self.src[self.pos..].starts_with("true") {
                    self.pos += 4;
                    Ok(Value::Bool(true))
                } else {
                    Err("invalid literal")
                }
            }
            b'f' => {
                if self.src[self.pos..].starts_with("false") {
                    self.pos += 5;
                    Ok(Value::Bool(false))
                } else {
                    Err("invalid literal")
                }
            }
            b'n' => {
                if self.src[self.pos..].starts_with("null") {
                    self.pos += 4;
                    Ok(Value::Null)
                } else {
                    Err("invalid literal")
                }
            }
            b'-' | b'0'..=b'9' => {
                let start = self.pos;
                if self.bytes[self.pos] == b'-' {
                    self.pos += 1;
                }
                if self.bytes.get(self.pos) == Some(&b'0') {
                    self.pos += 1;
                } else if self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                    while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                        self.pos += 1;
                    }
                } else {
                    return Err("invalid number");
                }
                let mut has_float = false;
                if self.bytes.get(self.pos) == Some(&b'.') {
                    has_float = true;
                    self.pos += 1;
                    if !self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                        return Err("invalid fraction");
                    }
                    while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                        self.pos += 1;
                    }
                }
                if matches!(self.bytes.get(self.pos), Some(b'e' | b'E')) {
                    has_float = true;
                    self.pos += 1;
                    if matches!(self.bytes.get(self.pos), Some(b'+' | b'-')) {
                        self.pos += 1;
                    }
                    if !self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                        return Err("invalid exponent");
                    }
                    while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                        self.pos += 1;
                    }
                }
                if (self.strict_integers || require_int) && has_float {
                    return Err("non-integer JSON number");
                }
                serde_json::from_str::<Value>(&self.src[start..self.pos])
                    .map_err(|_| "invalid number")
            }
            _ => Err("unexpected JSON token"),
        }
    }
}

pub fn parse_runtime_config_text(text: &str) -> RuntimeConfigObservation {
    let Ok(val) = parse_strict_json_with_int_keys(text, false, &["schemaVersion"]) else {
        return RuntimeConfigObservation {
            ok: false,
            config: RuntimeConfig::default(),
        };
    };
    parse_runtime_config_value(&val)
}

pub fn parse_runtime_config_value(input: &Value) -> RuntimeConfigObservation {
    let fail = || RuntimeConfigObservation {
        ok: false,
        config: RuntimeConfig::default(),
    };
    let Some(root) = input.as_object() else {
        return fail();
    };
    if root.get("schemaVersion").and_then(Value::as_i64) != Some(RUNTIME_CONFIG_SCHEMA_VERSION) {
        return fail();
    }
    const ROOT_ALLOWED: [&str; 5] = ["schemaVersion", "codex", "claude", "grokBuild", "antigravity"];
    if !root.keys().all(|k| ROOT_ALLOWED.contains(&k.as_str())) {
        return fail();
    }

    let get_section = |name: &str, allowed: &[&str]| -> Option<Map<String, Value>> {
        match root.get(name) {
            None => Some(Map::new()),
            Some(Value::Object(obj)) if obj.keys().all(|k| allowed.contains(&k.as_str())) => {
                Some(obj.clone())
            }
            _ => None,
        }
    };
    let Some(claude) = get_section(
        "claude",
        &[
            "conversationMetadataAccessEnabled",
            "statusLineQuotaAccessEnabled",
        ],
    ) else {
        return fail();
    };
    let Some(codex) = get_section(
        "codex",
        &[
            "conversationMetadataAccessEnabled",
            "sessionAccessEnabled",
            "quotaNetworkAccessEnabled",
        ],
    ) else {
        return fail();
    };
    let Some(grok) = get_section("grokBuild", &["conversationMetadataAccessEnabled"]) else {
        return fail();
    };
    let Some(ag) = get_section(
        "antigravity",
        &[
            "cliStatusLineQuotaAccessEnabled",
            "hookAccessEnabled",
            "conversationMetadataAccessEnabled",
        ],
    ) else {
        return fail();
    };

    let read_bool = |section: &Map<String, Value>, key: &str| -> Option<bool> {
        match section.get(key) {
            None => Some(false),
            Some(Value::Bool(v)) => Some(*v),
            _ => None,
        }
    };

    let (
        Some(claude_quota),
        Some(claude_meta),
        Some(codex_session),
        Some(codex_quota),
        Some(codex_meta),
        Some(grok_meta),
        Some(ag_quota),
        Some(ag_hook),
        Some(ag_meta),
    ) = (
        read_bool(&claude, "statusLineQuotaAccessEnabled"),
        read_bool(&claude, "conversationMetadataAccessEnabled"),
        read_bool(&codex, "sessionAccessEnabled"),
        read_bool(&codex, "quotaNetworkAccessEnabled"),
        read_bool(&codex, "conversationMetadataAccessEnabled"),
        read_bool(&grok, "conversationMetadataAccessEnabled"),
        read_bool(&ag, "cliStatusLineQuotaAccessEnabled"),
        read_bool(&ag, "hookAccessEnabled"),
        read_bool(&ag, "conversationMetadataAccessEnabled"),
    )
    else {
        return fail();
    };

    RuntimeConfigObservation {
        ok: true,
        config: RuntimeConfig {
            claude_status_line_quota_access_enabled: claude_quota,
            antigravity_cli_status_line_quota_access_enabled: ag_quota,
            antigravity_hook_access_enabled: ag_hook,
            antigravity_conversation_metadata_access_enabled: ag_meta,
            codex_session_access_enabled: codex_session,
            codex_quota_network_access_enabled: codex_quota,
            claude_conversation_metadata_access_enabled: claude_meta,
            codex_conversation_metadata_access_enabled: codex_meta,
            grok_build_conversation_metadata_access_enabled: grok_meta,
        },
    }
}

pub enum PrivateReadStatus {
    Read(String),
    Missing,
    Invalid,
}

pub fn read_private_text_file_status(path: &Path, max_bytes: usize) -> PrivateReadStatus {
    if !path.is_absolute() {
        return PrivateReadStatus::Invalid;
    }
    let before = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return PrivateReadStatus::Missing,
        Err(_) => return PrivateReadStatus::Invalid,
    };
    if !is_safe_private_file(&before, max_bytes) {
        return PrivateReadStatus::Invalid;
    }
    let Ok(file) = open_nofollow_readonly(path) else {
        return PrivateReadStatus::Invalid;
    };
    let Ok(opened) = file.metadata() else {
        return PrivateReadStatus::Invalid;
    };
    if !is_safe_private_file(&opened, max_bytes) || !same_file_snapshot(&before, &opened) {
        return PrivateReadStatus::Invalid;
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    if (&file)
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return PrivateReadStatus::Invalid;
    }
    if bytes.len() != opened.len() as usize {
        return PrivateReadStatus::Invalid;
    }
    let (Ok(after_fd), Ok(after_path)) = (file.metadata(), fs::symlink_metadata(path)) else {
        return PrivateReadStatus::Invalid;
    };
    if !same_file_snapshot(&opened, &after_fd) || !same_file_snapshot(&after_fd, &after_path) {
        return PrivateReadStatus::Invalid;
    }
    match String::from_utf8(bytes) {
        Ok(text) => PrivateReadStatus::Read(text),
        Err(_) => PrivateReadStatus::Invalid,
    }
}

pub fn inspect_private_runtime_config(path: &Path) -> RuntimeConfigObservation {
    match read_private_text_file_status(path, PRIVATE_TEXT_MAX_BYTES) {
        PrivateReadStatus::Missing => RuntimeConfigObservation {
            ok: true,
            config: RuntimeConfig::default(),
        },
        PrivateReadStatus::Invalid => RuntimeConfigObservation {
            ok: false,
            config: RuntimeConfig::default(),
        },
        PrivateReadStatus::Read(text) => parse_runtime_config_text(&text),
    }
}

pub fn is_valid_access_token(token: &str) -> bool {
    (43..=128).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub fn read_access_token_file(path: &Path) -> io::Result<String> {
    match read_private_text_file_status(path, ACCESS_TOKEN_FILE_MAX_BYTES) {
        PrivateReadStatus::Read(raw) => {
            let trimmed = raw
                .strip_suffix("\r\n")
                .or_else(|| raw.strip_suffix('\n'))
                .unwrap_or(&raw);
            if is_valid_access_token(trimmed) {
                Ok(trimmed.to_owned())
            } else {
                Err(io::Error::new(ErrorKind::InvalidData, "Daemon access token is invalid"))
            }
        }
        PrivateReadStatus::Missing => Err(io::Error::from(ErrorKind::NotFound)),
        PrivateReadStatus::Invalid => Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "Daemon access token file is unsafe",
        )),
    }
}

pub fn load_or_create_access_token_file(path: &Path) -> io::Result<String> {
    match read_access_token_file(path) {
        Ok(tok) => return Ok(tok),
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    let mut raw = [0u8; 32];
    getrandom::getrandom(&mut raw).map_err(|_| io::Error::other("token randomness failed"))?;
    let token = base64url_no_pad(&raw);
    if let Some(parent) = path.parent() {
        create_private_dir_all(parent)?;
    }
    match create_token_file_atomic(path, &token) {
        Ok(()) => Ok(token),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => read_access_token_file(path),
        Err(err) => Err(err),
    }
}

pub fn base64url_no_pad(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((bytes.len() * 4).div_ceil(3));
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | (bytes[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
    } else if rem == 2 {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
    }
    out
}

pub fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    let mut buf = Vec::with_capacity((input.len() * 3) / 4);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            b'=' => break,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            buf.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(buf)
}

#[derive(Clone, PartialEq, Eq)]
pub struct CodexAuthSnapshot {
    pub access_token: String,
    pub account_id: Option<String>,
    pub auth_mode: Option<String>,
    pub generation: String,
    pub auth_key_hash: String,
}

impl std::fmt::Debug for CodexAuthSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CodexAuthSnapshot")
            .field("access_token", &"<redacted>")
            .field("auth_mode", &self.auth_mode)
            .field("generation", &self.generation)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexUnreadBinding {
    pub identity_key: String,
    pub host_key: String,
}

pub fn codex_local_host_key() -> String {
    let encoded = serde_json::to_string(&("local", "local", Value::Null)).expect("tuple");
    format!("local:{}", sha256_hex(encoded.as_bytes()))
}

pub fn read_codex_auth(auth_path: &Path) -> Option<CodexAuthSnapshot> {
    let before = fs::symlink_metadata(auth_path).ok()?;
    if !is_safe_codex_auth_file(&before) {
        return None;
    }
    let file = open_nofollow_readonly(auth_path).ok()?;
    let opened = file.metadata().ok()?;
    if !is_safe_codex_auth_file(&opened) || !same_file_snapshot(&before, &opened) {
        return None;
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    (&file)
        .take((PRIVATE_TEXT_MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() != opened.len() as usize {
        return None;
    }
    let after = file.metadata().ok()?;
    let live = fs::symlink_metadata(auth_path).ok()?;
    if !is_safe_codex_auth_file(&after)
        || !is_safe_codex_auth_file(&live)
        || !same_file_snapshot(&opened, &after)
        || !same_file_snapshot(&after, &live)
    {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    let parsed: Value = serde_json::from_str(text).ok()?;
    let access_token = parsed
        .get("tokens")
        .and_then(|t| t.get("access_token"))
        .and_then(Value::as_str)?
        .trim()
        .to_owned();
    if access_token.is_empty() {
        return None;
    }
    let account_id = parsed
        .get("tokens")
        .and_then(|t| t.get("account_id"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let auth_mode = parsed
        .get("auth_mode")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let generation = file_generation_hash(&after);
    let auth_key_hash = sha256_hex(
        format!(
            "{}\0{}\0{}",
            access_token,
            account_id.as_deref().unwrap_or(""),
            generation
        )
        .as_bytes(),
    );
    Some(CodexAuthSnapshot {
        access_token,
        account_id,
        auth_mode,
        generation,
        auth_key_hash,
    })
}

pub fn read_codex_unread_binding(auth_path: &Path, now_ms: i64) -> Option<CodexUnreadBinding> {
    let auth = read_codex_auth(auth_path)?;
    if auth.auth_mode.as_deref() != Some("chatgpt") {
        return None;
    }
    let expected_account_id = auth.account_id.as_deref()?;
    let mut parts = auth.access_token.split('.');
    let (_header, payload_b64, _sig, extra) =
        (parts.next()?, parts.next()?, parts.next()?, parts.next());
    if extra.is_some()
        || payload_b64.len() > 16_384
        || !payload_b64
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return None;
    }
    let payload_bytes = decode_base64url(payload_b64)?;
    if payload_bytes.len() > 8192 {
        return None;
    }
    let payload_text = std::str::from_utf8(&payload_bytes).ok()?;
    let payload: Value = serde_json::from_str(payload_text).ok()?;
    let exp = payload.get("exp")?.as_i64()?;
    if exp.saturating_mul(1000) <= now_ms {
        return None;
    }
    let claims = payload.get("https://api.openai.com/auth")?.as_object()?;
    let account_id = claims
        .get("chatgpt_account_id")
        .or_else(|| claims.get("account_id"))
        .and_then(Value::as_str)?;
    let user_id = claims
        .get("user_id")
        .or_else(|| claims.get("chatgpt_user_id"))
        .and_then(Value::as_str)?;
    let safe_id =
        |s: &str| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control);
    if !safe_id(account_id) || !safe_id(user_id) || account_id != expected_account_id {
        return None;
    }
    let identity_input = serde_json::to_string(&("chatgpt", account_id, user_id)).ok()?;
    Some(CodexUnreadBinding {
        identity_key: sha256_hex(identity_input.as_bytes()),
        host_key: codex_local_host_key(),
    })
}

/// Exclusive non-blocking advisory lock (`flock`) on an owned private `0700` directory
/// (used for Claude exclusive publisher ownership without spawning `/usr/bin/lockf`).
pub struct ExclusiveDirectoryLock {
    #[cfg(unix)]
    file: File,
    #[cfg(unix)]
    path: PathBuf,
    #[cfg(unix)]
    dev_ino: (u64, u64),
    #[cfg(not(unix))]
    _path: PathBuf,
}

impl ExclusiveDirectoryLock {
    pub fn try_acquire(directory: &Path) -> io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

            if !directory.is_absolute() {
                return Err(io::Error::from(ErrorKind::InvalidInput));
            }
            let physical = fs::canonicalize(directory)?;
            if physical != directory {
                return Err(io::Error::new(
                    ErrorKind::PermissionDenied,
                    "directory must be physical",
                ));
            }
            let meta = fs::symlink_metadata(directory)?;
            // SAFETY: geteuid has no preconditions.
            let uid = unsafe { libc::geteuid() };
            if !meta.is_dir() || meta.uid() != uid || (meta.mode() & 0o7777) != 0o700 {
                return Err(io::Error::new(
                    ErrorKind::PermissionDenied,
                    "unsafe exclusive lock directory ownership or permissions",
                ));
            }
            let file = fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(directory)?;
            let opened = file.metadata()?;
            if opened.dev() != meta.dev() || opened.ino() != meta.ino() {
                return Err(io::Error::from(ErrorKind::PermissionDenied));
            }
            // SAFETY: flock on an open directory FD is safe and non-blocking with LOCK_NB.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self {
                file,
                path: directory.to_path_buf(),
                dev_ino: (opened.dev(), opened.ino()),
            })
        }
        #[cfg(not(unix))]
        {
            let _ = directory;
            Err(io::Error::new(
                ErrorKind::Unsupported,
                "exclusive directory flock is only supported on Unix",
            ))
        }
    }

    pub fn assert_current(&self) -> io::Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let fd_meta = self.file.metadata()?;
            let path_meta = fs::symlink_metadata(&self.path)?;
            if (fd_meta.dev(), fd_meta.ino()) != self.dev_ino
                || (path_meta.dev(), path_meta.ino()) != self.dev_ino
            {
                return Err(io::Error::new(
                    ErrorKind::PermissionDenied,
                    "exclusive publisher directory changed",
                ));
            }
            Ok(())
        }
        #[cfg(not(unix))]
        {
            Ok(())
        }
    }
}

#[cfg(unix)]
impl Drop for ExclusiveDirectoryLock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // SAFETY: Explicitly unlock the open file description before closing so concurrent
        // subprocess spawns (fork-before-exec) in other threads can never retain the BSD flock.
        unsafe {
            libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

#[cfg(unix)]
fn is_safe_private_file(meta: &Metadata, max_bytes: usize) -> bool {
    use std::os::unix::fs::MetadataExt;
    let uid = unsafe { libc::geteuid() };
    meta.is_file()
        && meta.nlink() == 1
        && meta.uid() == uid
        && (meta.mode() & 0o7777) == 0o600
        && meta.len() <= max_bytes as u64
}

#[cfg(not(unix))]
fn is_safe_private_file(meta: &Metadata, max_bytes: usize) -> bool {
    meta.is_file() && meta.len() <= max_bytes as u64
}

#[cfg(unix)]
fn is_safe_codex_auth_file(meta: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    let uid = unsafe { libc::geteuid() };
    meta.is_file()
        && meta.nlink() == 1
        && meta.uid() == uid
        && (meta.mode() & 0o077) == 0
        && meta.len() <= PRIVATE_TEXT_MAX_BYTES as u64
}

#[cfg(not(unix))]
fn is_safe_codex_auth_file(meta: &Metadata) -> bool {
    meta.is_file() && meta.len() <= PRIVATE_TEXT_MAX_BYTES as u64
}

#[cfg(unix)]
fn open_nofollow_readonly(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
}

#[cfg(windows)]
fn open_nofollow_readonly(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(any(unix, windows)))]
fn open_nofollow_readonly(path: &Path) -> io::Result<File> {
    fs::File::open(path)
}

fn same_file_snapshot(left: &Metadata, right: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        left.dev() == right.dev()
            && left.ino() == right.ino()
            && left.mode() == right.mode()
            && left.uid() == right.uid()
            && left.nlink() == right.nlink()
            && left.size() == right.size()
            && left.mtime() == right.mtime()
            && left.mtime_nsec() == right.mtime_nsec()
            && left.ctime() == right.ctime()
            && left.ctime_nsec() == right.ctime_nsec()
    }
    #[cfg(not(unix))]
    {
        left.len() == right.len() && left.modified().ok() == right.modified().ok()
    }
}

fn file_generation_hash(meta: &Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let desc = format!(
            "{}/{}/{}/{}/{}",
            meta.dev(),
            meta.ino(),
            meta.size(),
            meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000,
            meta.ctime() * 1000 + meta.ctime_nsec() / 1_000_000
        );
        sha256_hex(desc.as_bytes())[..32].to_owned()
    }
    #[cfg(not(unix))]
    {
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis());
        let desc = format!("{}/{}", meta.len(), mtime);
        sha256_hex(desc.as_bytes())[..32].to_owned()
    }
}

fn create_private_dir_all(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        if !dir.exists() {
            fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)
    }
}

fn create_token_file_atomic(path: &Path, token: &str) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)?;
        file.write_all(format!("{token}\n").as_bytes())?;
        file.sync_all()?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)?;
        file.write_all(format!("{token}\n").as_bytes())?;
        file.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_json_rejects_duplicate_keys_and_runtime_config_fails_closed() {
        assert!(parse_strict_json(r#"{"a":1,"a":2}"#, false).is_err());
        assert!(parse_strict_json(r#"{"a":1,"b":2}"#, true).is_ok());
        assert!(parse_strict_json(r#"{"a":1.5}"#, true).is_err());

        let valid = parse_runtime_config_text(
            r#"{"schemaVersion":1,"claude":{"statusLineQuotaAccessEnabled":true},"antigravity":{"hookAccessEnabled":true}}"#,
        );
        assert!(valid.ok);
        assert!(valid.config.claude_status_line_quota_access_enabled);
        assert!(valid.config.antigravity_hook_access_enabled);
        assert!(!valid.config.codex_quota_network_access_enabled);

        // Corrupt / unknown field / wrong schema fails closed to all-false defaults.
        for bad in [
            r#"{"schemaVersion":2}"#,
            r#"{"schemaVersion":1.0}"#,
            r#"{"schemaVersion":1,"unknown":{}}"#,
            r#"{"schemaVersion":1,"claude":{"statusLineQuotaAccessEnabled":"yes"}}"#,
            r#"not-json"#,
        ] {
            let obs = parse_runtime_config_text(bad);
            assert!(!obs.ok, "{bad}");
            assert_eq!(obs.config, RuntimeConfig::default());
        }

        // Match serde_json's exact 128-level container recursion bound at
        // 127 / 128 / 129 for third-party host settings and `.coding-light.json`, while keeping
        // strict 32-level cap on own configs and still rejecting duplicate keys at deep nesting.
        let make_nested = |depth: usize, leaf: &str| {
            format!("{}{leaf}{}", "{\"n\":".repeat(depth), "}".repeat(depth))
        };
        let depth_32 = make_nested(32, "1");
        let depth_33 = make_nested(33, "1");
        let depth_70 = make_nested(70, "1");
        let depth_70_dup = make_nested(70, r#"{"k":1,"k":2}"#);
        let depth_127 = make_nested(127, "1");
        let depth_128 = make_nested(128, "1");
        let depth_128_empty = format!("{}{}", "{\"n\":".repeat(127), "{}".to_owned() + &"}".repeat(127));
        let depth_129 = make_nested(129, "1");
        assert!(parse_strict_json(&depth_32, false).is_ok());
        assert!(parse_strict_json(&depth_33, false).is_err());
        assert!(parse_strict_json_with_depth(&depth_33, false, THIRD_PARTY_JSON_MAX_DEPTH).is_ok());
        assert!(parse_strict_json_object(depth_70.as_bytes()).is_ok());
        assert!(parse_strict_json_object(depth_70_dup.as_bytes()).is_err());
        // Verify exact boundary parity with `serde_json::from_str::<Value>` at 127/128/129.
        for sample in [&depth_127, &depth_128, &depth_128_empty, &depth_129] {
            let serde_ok = serde_json::from_str::<Value>(sample).is_ok();
            let strict_ok = parse_strict_json_object(sample.as_bytes()).is_ok();
            assert_eq!(strict_ok, serde_ok, "depth parity mismatch for len={}", sample.len());
        }
    }

    #[cfg(unix)]
    #[test]
    fn exclusive_directory_lock_prevents_concurrent_holder() {
        use std::os::unix::fs::DirBuilderExt;
        let mut nonce = [0u8; 16];
        getrandom::getrandom(&mut nonce).unwrap();
        let dir = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("cl-flock-{:032x}", u128::from_be_bytes(nonce)));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();

        let lock1 = ExclusiveDirectoryLock::try_acquire(&dir).expect("first lock succeeds");
        assert!(lock1.assert_current().is_ok());
        // Second non-blocking attempt MUST fail with EWOULDBLOCK.
        let err = ExclusiveDirectoryLock::try_acquire(&dir).err().expect("second lock blocked");
        assert_eq!(err.kind(), ErrorKind::WouldBlock);
        drop(lock1);
        // After release, re-acquisition succeeds immediately.
        let lock2 = ExclusiveDirectoryLock::try_acquire(&dir).expect("re-acquire succeeds");
        drop(lock2);
        let _ = fs::remove_dir(&dir);
    }
}
