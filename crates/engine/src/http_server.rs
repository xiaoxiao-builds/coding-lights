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
use coding_lights_core::quota::validate_quota_observation;
use coding_lights_core::types::{event_conflict_code, QuotaObservation};
use http_body_util::{BodyExt, Limited};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

pub const DEFAULT_LOOPBACK_PORT: u16 = 8765;
pub const MAX_HTTP_HEAD_BYTES: usize = 16 * 1024;
pub const MAX_HTTP_BODY_BYTES: usize = 64 * 1024;

#[derive(Clone)]
pub struct LoopbackServerConfig {
    /// Strict loopback bind port (`0` selects an ephemeral port on `127.0.0.1`).
    pub port: u16,
    /// Required Bearer access token.
    pub access_token: String,
}

impl std::fmt::Debug for LoopbackServerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoopbackServerConfig")
            .field("port", &self.port)
            .field("access_token", &"<redacted>")
            .finish()
    }
}

impl LoopbackServerConfig {
    pub fn new(port: u16, access_token: impl Into<String>) -> Self {
        Self {
            port,
            access_token: access_token.into(),
        }
    }
}

#[derive(Clone)]
struct ServerState {
    engine: Arc<EngineHandle>,
    expected_token_digest: [u8; 32],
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

/// Validates loopback Host, rejects ANY Origin header, and checks constant-time Bearer token.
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
    if headers.contains_key(ORIGIN) {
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

async fn handle_head_projects(State(state): State<ServerState>, req: Request) -> Response {
    let headers = req.headers();
    if let Err(resp) = check_security(&state, headers, true) {
        return *resp;
    }
    let has_receipt = headers.contains_key(GROK_BUILD_HOOK_RECEIPT_HEADER);
    let has_attempt = headers.contains_key(GROK_BUILD_HOOK_ATTEMPT_HEADER);
    if has_attempt {
        return empty_response(StatusCode::BAD_REQUEST, false, true);
    }
    if has_receipt {
        if !has_single_header(headers, GROK_BUILD_HOOK_RECEIPT_HEADER)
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
        if !state.engine.is_agent_authorized("grok-build") {
            return empty_response(StatusCode::FORBIDDEN, false, true);
        }
        state.engine.observe_grok_receipt(&attempt_id, phase);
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

    // Loopback HTTP never exposes project paths, titles, tasks, or opaque jump handles.
    // Returns only aggregate state for hardware & local smoke checks.
    let snap = state.engine.snapshot();
    let monitoring_ready = state.engine.monitoring_ready();
    json_response(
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
    )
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

    // Loopback HTTP accepts ONLY `hook` and `connector` events; `desktop`, `metadata`,
    // and `watcher` events are strictly in-process Rust-only.
    match payload.get("via").and_then(Value::as_str) {
        Some("desktop" | "metadata") => {
            return json_response(
                StatusCode::FORBIDDEN,
                json!({"ok": false, "error": "Internal desktop and metadata events are in-process only"}),
                false,
            );
        }
        Some("watcher") => {
            return json_response(
                StatusCode::FORBIDDEN,
                json!({"ok": false, "error": "Watcher events are in-process only"}),
                false,
            );
        }
        _ => {}
    }

    let out = match state.engine.process_http_event(&payload, attempt_id.as_deref()) {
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
    let allowed = state.engine.is_agent_authorized(&platform)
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
    match state.engine.observe_http_quota(&obs) {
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
    if let Err(resp) = check_post_framing(headers, MAX_HTTP_BODY_BYTES) {
        return *resp;
    }
    let raw = match read_bounded_json(body, MAX_HTTP_BODY_BYTES).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    match state.engine.observe_delegation_http(&raw) {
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
