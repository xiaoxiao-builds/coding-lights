use crate::hook_transport::{
    is_valid_attempt_id, parse_receipt_header, GROK_BUILD_HOOK_ATTEMPT_HEADER,
    GROK_BUILD_HOOK_RECEIPT_HEADER,
};
use crate::EngineHandle;
use axum::body::Body;
use axum::extract::{Path as AxumPath, Request, State};
use axum::http::header::{
    AUTHORIZATION, CACHE_CONTROL, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HOST, ORIGIN,
    TRANSFER_ENCODING, WWW_AUTHENTICATE,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::routing::{get, head, post};
use axum::Router;
use coding_lights_core::hosts::{builtin_host_by_lane, BuiltinHostLane};
use coding_lights_core::quota::validate_quota_observation;
use coding_lights_core::types::{event_conflict_code, QuotaObservation};
use http_body_util::{BodyExt, Limited};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

pub const DEFAULT_LOOPBACK_PORT: u16 = 8765;
pub const MAX_HTTP_HEAD_BYTES: usize = 16 * 1024;
pub const MAX_HTTP_BODY_BYTES: usize = 64 * 1024;
pub const CURRENT_STATE_WATCHER_LEASE_HEADER: &str = "x-coding-lights-watcher-lease";

const SUPPORTED_WATCHER_LEASES: [&str; 5] = [
    "claude-macos",
    "codex-macos",
    "grok-build-macos",
    "antigravity-macos",
    "windows",
];

#[derive(Clone)]
pub struct LoopbackServerConfig {
    /// Strict loopback bind port (`0` selects an ephemeral port on `127.0.0.1`).
    pub port: u16,
    /// Required Bearer access token.
    pub access_token: String,
    /// Optional explicit Origin allowlist. Defaults to EMPTY (100% rejects ANY `Origin` header).
    /// Even when populated, `no_origin_required_routes` ALWAYS reject `Origin`.
    pub allowed_origins: BTreeSet<String>,
    /// Enforce host authorization against the engine's current `AuthorizationSnapshot`.
    /// When `false`, accepts any known built-in or registered extension host (for standalone tests).
    pub enforce_host_authorization: bool,
    /// When `true` (production desktop app), narrows loopback HTTP strictly to local hooks,
    /// custom connectors, hardware lamps, and health probes:
    /// - Rejects `via: "desktop"` and `via: "metadata"` on `POST /event` (and `via: "watcher"`
    ///   without an authorized external collector lease).
    /// - Returns aggregate-only fields on `GET /projects` (ZERO paths, titles, tasks, or handles).
    pub desktop_embedded: bool,
}

impl std::fmt::Debug for LoopbackServerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoopbackServerConfig")
            .field("port", &self.port)
            .field("access_token", &"<redacted>")
            .field("allowed_origins_count", &self.allowed_origins.len())
            .field("enforce_host_authorization", &self.enforce_host_authorization)
            .field("desktop_embedded", &self.desktop_embedded)
            .finish()
    }
}

impl LoopbackServerConfig {
    pub fn new(port: u16, access_token: impl Into<String>) -> Self {
        Self {
            port,
            access_token: access_token.into(),
            allowed_origins: BTreeSet::new(),
            enforce_host_authorization: true,
            desktop_embedded: false,
        }
    }

    pub fn with_desktop_embedded(mut self, embedded: bool) -> Self {
        self.desktop_embedded = embedded;
        self
    }
}

#[derive(Clone)]
struct ServerState {
    engine: Arc<EngineHandle>,
    expected_token_digest: [u8; 32],
    allowed_origins: Arc<BTreeSet<String>>,
    enforce_host_authorization: bool,
    desktop_embedded: bool,
}

pub struct RunningLoopbackServer {
    addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join: tokio::task::JoinHandle<()>,
}

impl RunningLoopbackServer {
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = self.join.await;
    }
}

/// Starts the strict `127.0.0.1` HTTP/1.1 loopback server using Axum + Hyper HTTP/1.
/// Guarantees:
/// - Loopback-only (`127.0.0.1`) bind
/// - HTTP/1.1 keep-alive with explicit `Content-Length` and ZERO `Transfer-Encoding`
/// - Zero-byte `HEAD` responses (`HEAD /projects`, `HEAD /quota/:platform`)
/// - 100% Host & Origin validation + constant-time Bearer token auth
/// - Exact `409` conflict status codes + Grok Build 100ms keep-alive receipt handshake
pub async fn start_loopback_server(
    engine: Arc<EngineHandle>,
    config: LoopbackServerConfig,
) -> io::Result<RunningLoopbackServer> {
    let bind_addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, config.port));
    let listener = TcpListener::bind(bind_addr).await?;
    let addr = listener.local_addr()?;

    let mut hasher = Sha256::new();
    hasher.update(config.access_token.as_bytes());
    let expected_token_digest: [u8; 32] = hasher.finalize().into();

    let state = ServerState {
        engine: engine.clone(),
        expected_token_digest,
        allowed_origins: Arc::new(config.allowed_origins),
        enforce_host_authorization: config.enforce_host_authorization,
        desktop_embedded: config.desktop_embedded,
    };

    let router = build_router(state);
    engine.set_server_ready(true);

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let engine_for_shutdown = engine.clone();
    let join = tokio::spawn(async move {
        // Stateful watch channel guarantees newly spawned connections can NEVER miss shutdown.
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let mut conn_tasks = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    engine_for_shutdown.set_server_ready(false);
                    let _ = stop_tx.send(true);
                    break;
                }
                Some(_) = conn_tasks.join_next(), if !conn_tasks.is_empty() => {}
                accept_res = listener.accept() => {
                    let Ok((stream, _peer)) = accept_res else {
                        continue;
                    };
                    let _ = stream.set_nodelay(true);
                    let app = router.clone();
                    let mut conn_stop = stop_rx.clone();
                    conn_tasks.spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = hyper_util::service::TowerToHyperService::new(app);
                        let mut builder = hyper::server::conn::http1::Builder::new();
                        builder
                            .keep_alive(true)
                            .max_buf_size(MAX_HTTP_HEAD_BYTES)
                            .timer(TokioTimer::new())
                            .header_read_timeout(std::time::Duration::from_secs(5));
                        let conn = builder.serve_connection(io, svc);
                        tokio::pin!(conn);
                        tokio::select! {
                            _ = conn.as_mut() => {}
                            _ = async {
                                if !*conn_stop.borrow() {
                                    let _ = conn_stop.wait_for(|v| *v).await;
                                }
                            } => {
                                conn.as_mut().graceful_shutdown();
                                let _ = tokio::time::timeout(
                                    std::time::Duration::from_millis(250),
                                    conn.as_mut(),
                                ).await;
                            }
                        }
                    });
                }
            }
        }
        // Bounded total drain so stalled clients can never hang app shutdown or revocation.
        let _ = tokio::time::timeout(std::time::Duration::from_millis(500), async {
            while conn_tasks.join_next().await.is_some() {}
        })
        .await;
        conn_tasks.abort_all();
    });

    Ok(RunningLoopbackServer {
        addr,
        shutdown_tx: Some(shutdown_tx),
        join,
    })
}

fn build_router(state: ServerState) -> Router {
    Router::new()
        .route("/projects", get(handle_get_projects).head(handle_head_projects))
        .route("/event", post(handle_post_event))
        .route("/quota/{platform}", head(handle_head_quota))
        .route("/quota", post(handle_post_quota))
        .route("/delegation", post(handle_post_delegation))
        .route("/global-color", get(handle_get_global_color))
        .route("/health", get(handle_get_health))
        .route("/events", get(handle_get_events_gone))
        .fallback(handle_not_found)
        .with_state(state)
}

fn json_response(status: StatusCode, body: Value, close: bool) -> Response {
    let bytes = serde_json::to_vec(&body).expect("json response serializes");
    let len = bytes.len();
    let mut builder = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header(CONTENT_LENGTH, len.to_string())
        .header(CACHE_CONTROL, "no-store");
    if close {
        builder = builder.header(CONNECTION, "close");
    }
    builder.body(Body::from(bytes)).expect("valid response")
}

fn empty_response(status: StatusCode, close: bool, include_zero_content_length: bool) -> Response {
    let mut builder = Response::builder()
        .status(status)
        .header(CACHE_CONTROL, "no-store");
    if include_zero_content_length && status != StatusCode::NO_CONTENT {
        builder = builder.header(CONTENT_LENGTH, "0");
    }
    if close {
        builder = builder.header(CONNECTION, "close");
    }
    builder.body(Body::empty()).expect("valid empty response")
}

fn is_loopback_host(host: Option<&str>) -> bool {
    let Some(raw) = host else {
        return false;
    };
    let h = raw.trim().to_ascii_lowercase();
    if let Some(rest) = h.strip_prefix("[::1]") {
        return rest.is_empty() || valid_port_suffix(rest);
    }
    for prefix in ["localhost", "127.0.0.1"] {
        if let Some(rest) = h.strip_prefix(prefix) {
            return rest.is_empty() || valid_port_suffix(rest);
        }
    }
    false
}

fn valid_port_suffix(rest: &str) -> bool {
    let Some(port) = rest.strip_prefix(':') else {
        return false;
    };
    (1..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit())
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let token = raw.strip_prefix("Bearer ")?;
    if (1..=256).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        Some(token)
    } else {
        None
    }
}

fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff: u8 = 0;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn token_matches(candidate: Option<&str>, expected_digest: &[u8; 32]) -> bool {
    let mut hasher = Sha256::new();
    hasher.update(candidate.unwrap_or("").as_bytes());
    let cand: [u8; 32] = hasher.finalize().into();
    constant_time_eq_32(&cand, expected_digest)
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

fn has_single_header(headers: &HeaderMap, name: &str) -> bool {
    headers.get_all(name).iter().count() <= 1
}

/// Validates Host, Origin (against allowlist or strict no-Origin), and constant-time Bearer token.
fn check_security(
    state: &ServerState,
    headers: &HeaderMap,
    is_head: bool,
) -> Result<(), Box<Response>> {
    let host = headers.get(HOST).and_then(|v| v.to_str().ok());
    if !is_loopback_host(host) {
        return Err(Box::new(if is_head {
            empty_response(StatusCode::FORBIDDEN, true, true)
        } else {
            json_response(
                StatusCode::FORBIDDEN,
                json!({"ok": false, "error": "Forbidden host"}),
                true,
            )
        }));
    }
    if let Some(origin_val) = headers.get(ORIGIN) {
        let allowed = origin_val
            .to_str()
            .ok()
            .is_some_and(|o| state.allowed_origins.contains(o));
        if !allowed {
            return Err(Box::new(if is_head {
                empty_response(StatusCode::FORBIDDEN, true, true)
            } else {
                json_response(
                    StatusCode::FORBIDDEN,
                    json!({"ok": false, "error": "Forbidden origin"}),
                    true,
                )
            }));
        }
    }
    if !token_matches(bearer_token(headers), &state.expected_token_digest) {
        let mut resp = if is_head {
            empty_response(StatusCode::UNAUTHORIZED, true, true)
        } else {
            json_response(
                StatusCode::UNAUTHORIZED,
                json!({"ok": false, "error": "Unauthorized"}),
                true,
            )
        };
        resp.headers_mut().insert(
            WWW_AUTHENTICATE,
            HeaderValue::from_static("Bearer realm=\"coding-lights\""),
        );
        return Err(Box::new(resp));
    }
    Ok(())
}

fn check_post_framing(headers: &HeaderMap, limit: usize) -> Result<(), Box<Response>> {
    if headers.contains_key(TRANSFER_ENCODING) {
        return Err(Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Transfer-Encoding is not allowed"}),
            true,
        )));
    }
    if !has_single_header(headers, CONTENT_LENGTH.as_str()) {
        return Err(Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid Content-Length"}),
            true,
        )));
    }
    let Some(cl_val) = headers.get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()) else {
        return Err(Box::new(json_response(
            StatusCode::LENGTH_REQUIRED,
            json!({"ok": false, "error": "Explicit Content-Length is required"}),
            true,
        )));
    };
    let Ok(len) = cl_val.trim().parse::<usize>() else {
        return Err(Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid Content-Length"}),
            true,
        )));
    };
    if len > limit {
        return Err(Box::new(json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({"ok": false, "error": "Payload too large"}),
            true,
        )));
    }
    Ok(())
}

async fn read_bounded_json(body: Body, limit: usize) -> Result<Value, Box<Response>> {
    let collected = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        Limited::new(body, limit).collect(),
    )
    .await
    .map_err(|_| {
        Box::new(json_response(
            StatusCode::REQUEST_TIMEOUT,
            json!({"ok": false, "error": "Request body timeout"}),
            true,
        ))
    })?
    .map_err(|_| {
        Box::new(json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({"ok": false, "error": "Payload too large"}),
            false,
        ))
    })?;
    let bytes = collected.to_bytes();
    serde_json::from_slice::<Value>(&bytes).map_err(|_| {
        Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid JSON body"}),
            false,
        ))
    })
}

fn is_agent_authorized(state: &ServerState, canonical_agent: &str) -> bool {
    if !state.enforce_host_authorization {
        return true;
    }
    state.engine.is_agent_authorized(canonical_agent)
}

fn is_watcher_lease_authorized(state: &ServerState, lease: &str) -> bool {
    if !state.enforce_host_authorization {
        return true;
    }
    let enabled = state.engine.enabled_lanes();
    if lease == "windows" {
        return enabled.contains(&BuiltinHostLane::Claude)
            || enabled.contains(&BuiltinHostLane::Codex)
            || enabled.contains(&BuiltinHostLane::GrokBuild);
    }
    enabled
        .iter()
        .any(|&lane| builtin_host_by_lane(lane).lane.macos_watcher_lease() == lease)
}

async fn handle_head_projects(State(state): State<ServerState>, req: Request) -> Response {
    let headers = req.headers();
    if let Err(resp) = check_security(&state, headers, true) {
        return *resp;
    }
    let has_receipt = headers.contains_key(GROK_BUILD_HOOK_RECEIPT_HEADER);
    let has_attempt = headers.contains_key(GROK_BUILD_HOOK_ATTEMPT_HEADER);
    let has_lease = headers.contains_key(CURRENT_STATE_WATCHER_LEASE_HEADER);
    if has_receipt && headers.contains_key(ORIGIN) {
        return empty_response(StatusCode::FORBIDDEN, true, true);
    }
    if has_attempt {
        return empty_response(StatusCode::BAD_REQUEST, false, true);
    }
    if has_receipt {
        if !has_single_header(headers, GROK_BUILD_HOOK_RECEIPT_HEADER)
            || has_lease
            || headers.contains_key(TRANSFER_ENCODING)
            || headers
                .get(CONTENT_LENGTH)
                .is_some_and(|v| v.to_str().ok() != Some("0"))
        {
            return empty_response(StatusCode::BAD_REQUEST, false, true);
        }
        let Some((attempt_id, phase)) =
            header_str(headers, GROK_BUILD_HOOK_RECEIPT_HEADER).and_then(parse_receipt_header)
        else {
            return empty_response(StatusCode::BAD_REQUEST, false, true);
        };
        if !is_agent_authorized(&state, "grok-build") {
            return empty_response(StatusCode::FORBIDDEN, false, true);
        }
        state.engine.observe_grok_receipt(&attempt_id, phase);
        return empty_response(StatusCode::OK, false, true);
    }
    if has_lease {
        if headers.contains_key(ORIGIN) {
            return empty_response(StatusCode::FORBIDDEN, true, true);
        }
        let Some(lease) = header_str(headers, CURRENT_STATE_WATCHER_LEASE_HEADER) else {
            return empty_response(StatusCode::BAD_REQUEST, false, true);
        };
        if !SUPPORTED_WATCHER_LEASES.contains(&lease) {
            return empty_response(StatusCode::BAD_REQUEST, false, true);
        }
        if !is_watcher_lease_authorized(&state, lease) {
            return empty_response(StatusCode::FORBIDDEN, false, true);
        }
    }
    empty_response(StatusCode::OK, false, true)
}

async fn handle_get_projects(State(state): State<ServerState>, req: Request) -> Response {
    let headers = req.headers();
    if let Err(resp) = check_security(&state, headers, false) {
        return *resp;
    }
    if headers.contains_key(GROK_BUILD_HOOK_RECEIPT_HEADER)
        || headers.contains_key(GROK_BUILD_HOOK_ATTEMPT_HEADER)
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid Grok Build hook transport probe"}),
            false,
        );
    }
    let watcher_lease = headers.get(CURRENT_STATE_WATCHER_LEASE_HEADER);
    if watcher_lease.is_some() && headers.contains_key(ORIGIN) {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({"ok": false, "error": "Current-state watcher leases require a no-Origin client"}),
            true,
        );
    }
    let lease_str = if let Some(val) = watcher_lease {
        let Some(s) = val.to_str().ok() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"ok": false, "error": "Unsupported current-state watcher lease"}),
                false,
            );
        };
        if !SUPPORTED_WATCHER_LEASES.contains(&s) {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"ok": false, "error": "Unsupported current-state watcher lease"}),
                false,
            );
        }
        if !is_watcher_lease_authorized(&state, s) {
            return json_response(
                StatusCode::FORBIDDEN,
                json!({"ok": false, "error": "Watcher lease host is not authorized"}),
                false,
            );
        }
        Some(s.to_owned())
    } else {
        None
    };

    let query = req.uri().query();
    let reconcile_read = query == Some("renew=0") && !headers.contains_key(ORIGIN);
    if let Some(ref lease) = lease_str
        && !reconcile_read
    {
        state.engine.observe_watcher_lease(lease);
    }

    let snap = state.engine.snapshot();
    if state.desktop_embedded {
        // Embedded desktop loopback HTTP never exposes project paths, titles, tasks, or
        // opaque jump handles. Returns only aggregate state for hardware & local smoke checks.
        let monitoring_ready = state.engine.monitoring_ready();
        return json_response(
            StatusCode::OK,
            json!({
                "ok": true,
                "data": [],
                "project_count": snap.projects.len(),
                "global_color": snap.global_color,
                "monitoring_incomplete": snap.monitoring_incomplete,
                "monitoring_ready": monitoring_ready,
                "engine_epoch": snap.engine_epoch,
                "revision": snap.revision,
            }),
            false,
        );
    }
    let grok_phase = state.engine.current_grok_transport_phase();
    let leases = state.engine.active_watcher_leases();
    let mut payload = json!({
        "ok": true,
        "tools": snap.tools,
        "data": snap.projects,
        "quotas": snap.quotas,
        "tool_states": snap.tool_states,
        "global_color": snap.global_color,
        "monitoring_incomplete": snap.monitoring_incomplete,
        "monitoring_issues": snap.monitoring_issues,
        "watcher_leases": leases,
        "engine_epoch": snap.engine_epoch,
        "revision": snap.revision,
    });
    if let Some(phase) = grok_phase {
        payload["grok_build_hook_transport"] = json!(phase.as_str());
    }
    json_response(StatusCode::OK, payload, false)
}

async fn handle_post_event(State(state): State<ServerState>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let headers = &parts.headers;
    if let Err(resp) = check_security(&state, headers, false) {
        return *resp;
    }
    if headers.contains_key(GROK_BUILD_HOOK_RECEIPT_HEADER) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid Grok Build hook transport probe"}),
            false,
        );
    }
    let attempt_id = if headers.contains_key(GROK_BUILD_HOOK_ATTEMPT_HEADER) {
        if headers.contains_key(ORIGIN) {
            return json_response(
                StatusCode::FORBIDDEN,
                json!({"ok": false, "error": "Grok Build hook transport requires a no-Origin client"}),
                true,
            );
        }
        if !has_single_header(headers, GROK_BUILD_HOOK_ATTEMPT_HEADER) {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"ok": false, "error": "Invalid Grok Build hook transport probe"}),
                false,
            );
        }
        let Some(attempt) = header_str(headers, GROK_BUILD_HOOK_ATTEMPT_HEADER)
            .filter(|v| is_valid_attempt_id(v))
        else {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"ok": false, "error": "Invalid Grok Build hook transport probe"}),
                false,
            );
        };
        Some(attempt.to_owned())
    } else {
        None
    };

    if let Err(resp) = check_post_framing(headers, MAX_HTTP_BODY_BYTES) {
        return *resp;
    }

    let payload = match read_bounded_json(body, MAX_HTTP_BODY_BYTES).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };

    if state.desktop_embedded {
        // Embedded desktop loopback HTTP accepts ONLY `hook`, `connector`, or explicitly
        // registered external collector (`watcher`) events; internal `desktop`/`metadata` read
        // receipts are strictly in-process Rust-only.
        let via = payload.get("via").and_then(Value::as_str);
        match via {
            Some("desktop" | "metadata") => {
                return json_response(
                    StatusCode::FORBIDDEN,
                    json!({"ok": false, "error": "Internal desktop and metadata events are in-process only"}),
                    false,
                );
            }
            Some("watcher") => {
                let lease_ok = header_str(headers, CURRENT_STATE_WATCHER_LEASE_HEADER)
                    .is_some_and(|lease| {
                        state.engine.has_external_collector(lease)
                            && is_watcher_lease_authorized(&state, lease)
                    });
                if !lease_ok {
                    return json_response(
                        StatusCode::FORBIDDEN,
                        json!({"ok": false, "error": "Watcher events require an authorized external collector lease"}),
                        false,
                    );
                }
            }
            _ => {}
        }
    }

    let out = match state.engine.process_http_event(
        &payload,
        attempt_id.as_deref(),
        state.enforce_host_authorization,
    ) {
        Ok(out) => out,
        Err((status, err_msg)) => {
            return json_response(
                status,
                json!({"ok": false, "error": err_msg}),
                false,
            );
        }
    };

    if !out.decision.ok {
        let err_msg = out.decision.error.as_deref().unwrap_or("Invalid event");
        if out.validation_rejected {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"ok": false, "error": err_msg}),
                false,
            );
        }
        if let Some(code) = event_conflict_code(Some(err_msg)) {
            return json_response(
                StatusCode::CONFLICT,
                json!({"ok": false, "code": code, "error": err_msg}),
                false,
            );
        }
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"ok": false, "error": err_msg}),
            false,
        );
    }

    let project_color = out
        .snapshot
        .projects
        .iter()
        .find(|p| p.project_id == out.decision.project_id)
        .map(|p| p.current_color.as_str())
        .unwrap_or_else(|| coding_lights_core::types::status_to_color(&out.decision.status).as_str());
    let global_color = out.snapshot.global_color.as_str();

    // Preserves the wire `EventResult` response contract.
    let resp_body = json!({
        "ok": true,
        "data": {
            "project_id": out.decision.project_id,
            "project_name": out.decision.project_name,
            "project_color": project_color,
            "project_status": out.decision.status,
            "project_message": out.decision.message,
            "global_color": global_color,
            "state_changed": out.decision.state_changed,
            "task_completed": out.decision.task_completed,
        }
    });
    json_response(StatusCode::OK, resp_body, false)
}

async fn handle_head_quota(
    State(state): State<ServerState>,
    AxumPath(platform): AxumPath<String>,
    req: Request,
) -> Response {
    let headers = req.headers();
    if let Err(resp) = check_security(&state, headers, true) {
        return *resp;
    }
    if headers.contains_key(ORIGIN) {
        return empty_response(StatusCode::FORBIDDEN, true, false);
    }
    let allowed = is_agent_authorized(&state, &platform)
        && state.engine.can_probe_status_line_quota(&platform);
    if allowed {
        empty_response(StatusCode::NO_CONTENT, false, false)
    } else {
        empty_response(StatusCode::FORBIDDEN, false, true)
    }
}

async fn handle_post_quota(State(state): State<ServerState>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let headers = &parts.headers;
    if let Err(resp) = check_security(&state, headers, false) {
        return *resp;
    }
    if headers.contains_key(ORIGIN) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid platform quota observation"}),
            true,
        );
    }
    if let Err(resp) = check_post_framing(headers, MAX_HTTP_BODY_BYTES) {
        return *resp;
    }
    let raw = match read_bounded_json(body, MAX_HTTP_BODY_BYTES).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let Ok(obs) = serde_json::from_value::<QuotaObservation>(raw) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid platform quota observation"}),
            false,
        );
    };
    let now_ms = state.engine.now_ms();
    if !validate_quota_observation(&obs, now_ms) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid platform quota observation"}),
            false,
        );
    }
    match state
        .engine
        .observe_http_quota(&obs, state.enforce_host_authorization)
    {
        Ok(changed) => json_response(
            StatusCode::OK,
            json!({"ok": true, "data": {"state_changed": changed}}),
            false,
        ),
        Err(_) => json_response(
            StatusCode::FORBIDDEN,
            json!({"ok": false, "error": "Host is not authorized"}),
            false,
        ),
    }
}

async fn handle_post_delegation(State(state): State<ServerState>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let headers = &parts.headers;
    if let Err(resp) = check_security(&state, headers, false) {
        return *resp;
    }
    if headers.contains_key(ORIGIN) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid model observation"}),
            true,
        );
    }
    if let Err(resp) = check_post_framing(headers, MAX_HTTP_BODY_BYTES) {
        return *resp;
    }
    let raw = match read_bounded_json(body, MAX_HTTP_BODY_BYTES).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    match state.engine.observe_delegation_http(&raw, state.enforce_host_authorization) {
        Ok(changed) => json_response(
            StatusCode::OK,
            json!({"ok": true, "data": {"state_changed": changed}}),
            false,
        ),
        Err(StatusCode::FORBIDDEN) => json_response(
            StatusCode::FORBIDDEN,
            json!({"ok": false, "error": "Host is not authorized"}),
            false,
        ),
        Err(_) => json_response(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "Invalid model observation"}),
            false,
        ),
    }
}

async fn handle_get_global_color(State(state): State<ServerState>, req: Request) -> Response {
    if let Err(resp) = check_security(&state, req.headers(), false) {
        return *resp;
    }
    let color = state
        .engine
        .effective_external_color()
        .map_or("offline", |c| c.as_str());
    json_response(
        StatusCode::OK,
        json!({"ok": true, "data": {"color": color}}),
        false,
    )
}

async fn handle_get_health(State(state): State<ServerState>, req: Request) -> Response {
    if let Err(resp) = check_security(&state, req.headers(), false) {
        return *resp;
    }
    let server_ready = state.engine.server_ready();
    let monitoring_ready = state.engine.monitoring_ready();
    let degraded = state.engine.is_degraded();
    let status = if degraded { "degraded" } else { "running" };
    json_response(
        StatusCode::OK,
        json!({
            "ok": true,
            "status": status,
            "data": {
                "status": status,
                "state_store": "memory",
                "server_ready": server_ready,
                "monitoring_ready": monitoring_ready,
            }
        }),
        false,
    )
}

async fn handle_get_events_gone(State(state): State<ServerState>, req: Request) -> Response {
    if let Err(resp) = check_security(&state, req.headers(), false) {
        return *resp;
    }
    json_response(
        StatusCode::GONE,
        json!({"ok": false, "error": "Event history is retired; use /projects for current state"}),
        false,
    )
}

async fn handle_not_found(State(state): State<ServerState>, req: Request) -> Response {
    let is_head = *req.method() == Method::HEAD;
    if let Err(resp) = check_security(&state, req.headers(), is_head) {
        return *resp;
    }
    if is_head {
        empty_response(StatusCode::NOT_FOUND, false, true)
    } else {
        json_response(
            StatusCode::NOT_FOUND,
            json!({"ok": false, "error": "Not found"}),
            false,
        )
    }
}
