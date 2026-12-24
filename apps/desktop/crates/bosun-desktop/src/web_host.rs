//! Loopback-only, token-authenticated host serving Bosun's ONE shared Web UI (`apps/web/dist`)
//! inside `bosun-desktop`.
//!
//! Security boundaries:
//! - Binds strictly to `127.0.0.1:0` (ephemeral loopback port, never `0.0.0.0`).
//! - Enforces exact `Host: 127.0.0.1:<port>` header (blocks DNS rebinding).
//! - Rejects any non-matching `Origin` header with `403` and NEVER sends permissive CORS headers.
//! - Protects all `/api/desktop/*` endpoints with a per-launch 256-bit constant-time verified
//!   `X-Bosun-Desktop-Token` header.
//! - Injects `window.__BOSUN_DESKTOP_BRIDGE__` ONLY into loopback `index.html` with a per-response
//!   CSP script nonce and `frame-ancestors 'none'` / `X-Frame-Options: DENY`.
//! - Artifact previews dispatched via `openArtifact` still open in the OS system browser via
//!   `ClientEngine`'s loopback `ArtifactHost`.

use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use bosun_client_core::bosun_protocol::{PermissionMode, RuntimeId, WorkspaceMode};
use bosun_client_core::{
    ActionOutcome, ApprovalDecision, ClientAction, ClientEngine, CreateThreadRequest,
    EngineError, PendingAttachment, PlanDecision, QuestionAnswer, QuestionReply, ScheduleWakeInput,
    ThemeMode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use crate::runtime_bridge::RuntimeBridge;

const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

/// Resolves the built shared Web UI directory (`apps/web/dist`) with strict release-build trust boundaries.
///
/// - Explicit CLI `--web-dist <path>` is honored when explicitly provided by the launcher.
/// - In **release builds** (`!cfg!(debug_assertions)`), default discovery ONLY checks trusted packaged
///   asset directories adjacent to `current_exe()`:
///   1. `<exe_dir>/../Resources/web-dist` (macOS `Bosun.app` bundle)
///   2. `<exe_dir>/web-dist` (Linux AppImage / portable bundle)
///   3. `<exe_dir>/../share/bosun/web-dist` (Linux FHS package)
///   It NEVER loads from an arbitrary `cwd`, `CARGO_MANIFEST_DIR`, or `BOSUN_WEB_DIST_DIR`.
/// - In **debug/dev builds** (`cfg!(debug_assertions)`), `BOSUN_WEB_DIST_DIR`, packaged paths,
///   `CARGO_MANIFEST_DIR`, and `cwd/apps/web/dist` remain available for local development.
pub fn resolve_web_dist_dir(explicit: Option<&Path>) -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let env_dir = std::env::var("BOSUN_WEB_DIST_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let cwd = std::env::current_dir().ok();
    resolve_web_dist_dir_with(
        explicit,
        exe_dir.as_deref(),
        cfg!(debug_assertions),
        env_dir.as_deref(),
        Some(manifest_dir.as_path()),
        cwd.as_deref(),
    )
}

fn resolve_web_dist_dir_with(
    explicit: Option<&Path>,
    exe_dir: Option<&Path>,
    allow_dev_paths: bool,
    env_override: Option<&Path>,
    manifest_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = explicit {
        candidates.push(p.to_path_buf());
    } else {
        if allow_dev_paths
            && let Some(env_p) = env_override
        {
            candidates.push(env_p.to_path_buf());
        }
        if let Some(exe_d) = exe_dir {
            candidates.push(exe_d.join("../Resources/web-dist"));
            candidates.push(exe_d.join("web-dist"));
            candidates.push(exe_d.join("../share/bosun/web-dist"));
        }
        if allow_dev_paths {
            if let Some(manifest_d) = manifest_dir {
                candidates.push(manifest_d.join("../../..").join("web/dist"));
            }
            if let Some(cwd_d) = cwd {
                candidates.push(cwd_d.join("apps/web/dist"));
            }
        }
    }

    for candidate in candidates {
        if candidate.join("index.html").is_file()
            && let Ok(canon) = std::fs::canonicalize(&candidate)
        {
            return Some(canon);
        }
    }
    None
}

/// Handle to the running local-only shared Web UI host.
#[derive(Clone)]
pub struct DesktopWebHost {
    addr: SocketAddr,
    #[cfg_attr(not(test), allow(dead_code))]
    token: Arc<Zeroizing<String>>,
    web_dist: PathBuf,
    _shutdown: Arc<std::sync::Mutex<Option<oneshot::Sender<()>>>>,
}

impl DesktopWebHost {
    /// Starts the loopback HTTP + SSE server on `bridge`'s background Tokio runtime.
    pub fn start(bridge: &RuntimeBridge, web_dist: PathBuf) -> Result<Self, std::io::Error> {
        let canonical_dist = std::fs::canonicalize(&web_dist)?;
        if !canonical_dist.join("index.html").is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("index.html not found in {}", canonical_dist.display()),
            ));
        }

        let token = Arc::new(Zeroizing::new(bosun_crypto::b64u(
            &bosun_crypto::random_bytes::<32>(),
        )));
        let engine = bridge.engine().clone();
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

        let addr = bridge.block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let local_addr = listener.local_addr()?;
            let ctx = Arc::new(HostContext {
                addr: local_addr,
                token: Arc::clone(&token),
                web_dist: canonical_dist.clone(),
                engine,
            });
            tokio::spawn(accept_loop(listener, ctx, shutdown_rx));
            Ok::<SocketAddr, std::io::Error>(local_addr)
        })?;

        Ok(Self {
            addr,
            token,
            web_dist: canonical_dist,
            _shutdown: Arc::new(std::sync::Mutex::new(Some(shutdown_tx))),
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.addr.port())
    }

    pub fn web_dist(&self) -> &Path {
        &self.web_dist
    }

    #[cfg(test)]
    pub fn token_for_test(&self) -> &str {
        self.token.as_str()
    }
}

impl Drop for DesktopWebHost {
    fn drop(&mut self) {
        // Only trigger shutdown when the last clone is dropped.
        if Arc::strong_count(&self._shutdown) == 1
            && let Ok(mut slot) = self._shutdown.lock()
            && let Some(tx) = slot.take()
        {
            let _ = tx.send(());
        }
    }
}

struct HostContext {
    addr: SocketAddr,
    token: Arc<Zeroizing<String>>,
    web_dist: PathBuf,
    engine: ClientEngine,
}

async fn accept_loop(
    listener: TcpListener,
    ctx: Arc<HostContext>,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    loop {
        tokio::select! {
            _ = &mut shutdown_rx => break,
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _peer)) => {
                        let c = Arc::clone(&ctx);
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, c).await;
                        });
                    }
                    Err(err) => {
                        tracing::warn!("desktop web host accept error: {err}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

struct ParsedRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(stream: &mut TcpStream) -> Result<Option<ParsedRequest>, &'static str> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];

    let header_end = loop {
        if let Some(pos) = find_crlfcrlf(&buf) {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err("headers too large");
        }
        let n = stream.read(&mut tmp).await.map_err(|_| "read error")?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let header_str = std::str::from_utf8(&buf[..header_end]).map_err(|_| "invalid utf8 headers")?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines.next().ok_or("missing request line")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or("missing method")?.to_owned();
    let target = parts.next().ok_or("missing target")?.to_owned();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }

    let content_len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if content_len > MAX_BODY_BYTES {
        return Err("body too large");
    }

    let mut body = buf[header_end + 4..].to_vec();
    while body.len() < content_len {
        let to_read = (content_len - body.len()).min(tmp.len());
        let n = stream
            .read(&mut tmp[..to_read])
            .await
            .map_err(|_| "body read error")?;
        if n == 0 {
            return Err("unexpected eof");
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);

    Ok(Some(ParsedRequest {
        method,
        target,
        headers,
        body,
    }))
}

fn find_crlfcrlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn expected_host(addr: SocketAddr) -> String {
    format!("127.0.0.1:{}", addr.port())
}

fn expected_origin(addr: SocketAddr) -> String {
    format!("http://127.0.0.1:{}", addr.port())
}

fn validate_host_and_origin(req: &ParsedRequest, ctx: &HostContext) -> Result<(), &'static str> {
    let want_host = expected_host(ctx.addr);
    let Some(host) = req.headers.get("host") else {
        return Err("missing Host header");
    };
    if !host.eq_ignore_ascii_case(&want_host) {
        return Err("invalid Host header");
    }
    if let Some(origin) = req.headers.get("origin")
        && origin != &expected_origin(ctx.addr)
    {
        return Err("cross-origin request forbidden");
    }
    Ok(())
}

fn validate_token(req: &ParsedRequest, ctx: &HostContext) -> bool {
    req.headers
        .get("x-bosun-desktop-token")
        .is_some_and(|provided| constant_time_eq(provided.as_bytes(), ctx.token.as_bytes()))
}

async fn handle_connection(mut stream: TcpStream, ctx: Arc<HostContext>) -> Result<(), std::io::Error> {
    let req = match read_http_request(&mut stream).await {
        Ok(Some(r)) => r,
        Ok(None) => return Ok(()),
        Err(msg) => {
            write_json_response(&mut stream, 400, "Bad Request", &json!({ "error": msg })).await?;
            return Ok(());
        }
    };

    if let Err(reason) = validate_host_and_origin(&req, &ctx) {
        write_json_response(&mut stream, 403, "Forbidden", &json!({ "error": reason })).await?;
        return Ok(());
    }

    let path = req
        .target
        .split('?')
        .next()
        .unwrap_or("/")
        .to_owned();

    if path.starts_with("/api/desktop/") {
        if !validate_token(&req, &ctx) {
            write_json_response(
                &mut stream,
                401,
                "Unauthorized",
                &json!({ "error": "missing or invalid X-Bosun-Desktop-Token" }),
            )
            .await?;
            return Ok(());
        }

        match (req.method.as_str(), path.as_str()) {
            ("GET", "/api/desktop/state") => {
                let payload = build_bridge_snapshot(&ctx);
                write_json_response(&mut stream, 200, "OK", &payload).await?;
            }
            ("GET", "/api/desktop/events") => {
                handle_sse_stream(&mut stream, &ctx).await?;
            }
            ("POST", "/api/desktop/action") => {
                handle_bridge_action(&mut stream, &req.body, &ctx).await?;
            }
            _ => {
                write_json_response(
                    &mut stream,
                    405,
                    "Method Not Allowed",
                    &json!({ "error": "unsupported desktop bridge route or method" }),
                )
                .await?;
            }
        }
        return Ok(());
    }

    if req.method != "GET" && req.method != "HEAD" {
        write_json_response(
            &mut stream,
            405,
            "Method Not Allowed",
            &json!({ "error": "static assets accept GET only" }),
        )
        .await?;
        return Ok(());
    }

    serve_static_asset(&mut stream, &path, req.method == "HEAD", &ctx).await
}

fn build_bridge_snapshot(ctx: &HostContext) -> Value {
    let state = ctx.engine.state();
    let thread_details = ctx.engine.all_thread_details();
    let mut artifact_previews: HashMap<String, String> = HashMap::new();
    for detail in thread_details.values() {
        for item in &detail.timeline {
            if let bosun_client_core::TimelineItemView::ArtifactCard { artifact_id, .. } = item
                && let Some(html) = ctx.engine.artifact_preview_html(artifact_id)
            {
                artifact_previews.insert(artifact_id.clone(), html);
            }
        }
    }
    let devices = ctx.engine.verified_devices();
    json!({
        "state": state,
        "devices": devices,
        "threadDetails": thread_details,
        "artifactPreviews": artifact_previews,
        "buildInfo": {
            "client": "bosun-desktop",
            "webDistDir": ctx.web_dist.display().to_string(),
        }
    })
}

async fn handle_sse_stream(stream: &mut TcpStream, ctx: &HostContext) -> Result<(), std::io::Error> {
    let headers = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: text/event-stream; charset=utf-8\r\n",
        "Cache-Control: no-store\r\n",
        "Connection: keep-alive\r\n",
        "X-Frame-Options: DENY\r\n",
        "X-Content-Type-Options: nosniff\r\n",
        "Referrer-Policy: no-referrer\r\n\r\n"
    );
    stream.write_all(headers.as_bytes()).await?;
    stream.flush().await?;

    let initial = build_bridge_snapshot(ctx);
    let initial_chunk = format!("event: state\ndata: {initial}\n\n");
    stream.write_all(initial_chunk.as_bytes()).await?;
    stream.flush().await?;

    let mut watch_rx = ctx.engine.subscribe_watch();
    let mut keepalive = tokio::time::interval(Duration::from_secs(15));
    keepalive.tick().await;

    loop {
        tokio::select! {
            changed = watch_rx.changed() => {
                if changed.is_err() {
                    break;
                }
                let _ = watch_rx.borrow_and_update();
                let snap = build_bridge_snapshot(ctx);
                let chunk = format!("event: state\ndata: {snap}\n\n");
                if stream.write_all(chunk.as_bytes()).await.is_err() {
                    break;
                }
                if stream.flush().await.is_err() {
                    break;
                }
            }
            _ = keepalive.tick() => {
                if stream.write_all(b": keepalive\n\n").await.is_err() {
                    break;
                }
                let _ = stream.flush().await;
            }
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum DesktopBridgeAction {
    SelectThread {
        #[serde(rename = "threadId")]
        thread_id: Option<String>,
    },
    MarkThreadRead {
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    SetThreadPinned {
        #[serde(rename = "threadId")]
        thread_id: String,
        pinned: bool,
    },
    SetThreadArchived {
        #[serde(rename = "threadId")]
        thread_id: String,
        archived: bool,
    },
    SendMessage {
        #[serde(rename = "threadId")]
        thread_id: String,
        text: String,
        #[serde(default)]
        attachments: Vec<BridgeAttachment>,
    },
    Steer {
        #[serde(rename = "threadId")]
        thread_id: String,
        text: String,
    },
    QueueMessage {
        #[serde(rename = "threadId")]
        thread_id: String,
        text: String,
        #[serde(default)]
        attachments: Vec<BridgeAttachment>,
    },
    EditQueued {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "queuedId")]
        queued_id: String,
        text: String,
    },
    RemoveQueued {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "queuedId")]
        queued_id: String,
    },
    Interrupt {
        #[serde(rename = "threadId")]
        thread_id: String,
    },
    Approve {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        decision: String,
        #[serde(default)]
        feedback: Option<String>,
    },
    AnswerQuestion {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(default)]
        answers: BTreeMap<String, QuestionAnswer>,
        #[serde(default)]
        skip: bool,
    },
    ReviewPlan {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        start: bool,
        mode: Option<PermissionMode>,
        steps: Option<Vec<String>>,
        decisions: Option<BTreeMap<String, String>>,
        feedback: Option<String>,
    },
    ProvideSecret {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        value: String,
    },
    DeclineSecret {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    SetWorkspaceCleanup {
        #[serde(rename = "machineId")]
        machine_id: String,
        after: String,
    },
    ReplySubtask {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "subtaskId")]
        subtask_id: String,
        text: String,
    },
    CancelSubtask {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "subtaskId")]
        subtask_id: String,
    },
    RetrySubtask {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "subtaskId")]
        subtask_id: String,
    },
    CreateThread {
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "projectId")]
        project_id: Option<String>,
        #[serde(rename = "workspaceMode")]
        workspace_mode: String,
        #[serde(rename = "runtimeId")]
        runtime_id: String,
        model: Option<String>,
        #[serde(rename = "permissionMode")]
        permission_mode: Option<PermissionMode>,
        text: String,
        effort: Option<String>,
        role: Option<String>,
        home: Option<String>,
        title: Option<String>,
    },
    SetProjectContext {
        #[serde(rename = "threadId")]
        thread_id: String,
        context: Value,
    },
    SetThreadPermissionMode {
        #[serde(rename = "threadId")]
        thread_id: String,
        mode: PermissionMode,
    },
    SetThreadModel {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "runtimeId")]
        runtime_id: Option<String>,
        #[serde(rename = "expectedRuntimeEpoch")]
        expected_runtime_epoch: Option<u64>,
        model: Option<String>,
        effort: Option<String>,
        fast: Option<bool>,
    },
    SetRuntimeEnabled {
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "runtimeId")]
        runtime_id: String,
        enabled: bool,
    },
    SetThemeMode {
        mode: String,
    },
    OpenArtifact {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "artifactId")]
        artifact_id: String,
        #[serde(rename = "openBrowser", default = "default_true")]
        open_browser: bool,
    },
    SendEmailOtp {
        #[serde(rename = "serviceUrl")]
        service_url: String,
        email: String,
    },
    SignInEmailOtp {
        #[serde(rename = "serviceUrl")]
        service_url: String,
        email: String,
        otp: String,
    },
    RecoverAccountWithCode {
        #[serde(rename = "serviceUrl")]
        service_url: String,
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(rename = "recoveryCode")]
        recovery_code: String,
        email: Option<String>,
    },
    StartDevicePairing {
        #[serde(rename = "serviceUrl")]
        service_url: String,
        #[serde(rename = "accountId")]
        account_id: String,
        email: Option<String>,
    },
    CancelDevicePairing,
    RespondDeviceJoin {
        id: String,
        approve: bool,
    },
    ConnectLiveRelay {
        #[serde(rename = "relayUrl")]
        relay_url: String,
    },
    RefreshWakeJobs {
        #[serde(rename = "machineId")]
        machine_id: Option<String>,
    },
    ScheduleWake {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        title: String,
        #[serde(rename = "wakeKind")]
        wake_kind: String,
        action: Option<String>,
        #[serde(rename = "continuationPrompt")]
        continuation_prompt: Option<String>,
        timezone: String,
        #[serde(rename = "runAtMs")]
        run_at_ms: Option<i64>,
        #[serde(rename = "delayMs")]
        delay_ms: Option<i64>,
        #[serde(rename = "intervalMs")]
        interval_ms: Option<i64>,
        #[serde(rename = "cronExpr")]
        cron_expr: Option<String>,
        #[serde(rename = "misfirePolicy")]
        misfire_policy: Option<String>,
        #[serde(rename = "maxRetries")]
        max_retries: Option<u32>,
        #[serde(rename = "minIntervalMs")]
        min_interval_ms: Option<i64>,
        #[serde(rename = "idempotencyKey")]
        idempotency_key: Option<String>,
        #[serde(rename = "permissionMode")]
        permission_mode: Option<PermissionMode>,
        #[serde(rename = "projectId")]
        project_id: Option<String>,
    },
    PauseWake {
        #[serde(rename = "jobId")]
        job_id: String,
    },
    ResumeWake {
        #[serde(rename = "jobId")]
        job_id: String,
    },
    CancelWake {
        #[serde(rename = "jobId")]
        job_id: String,
    },
    DeleteWake {
        #[serde(rename = "jobId")]
        job_id: String,
    },
    RefreshUsage {
        #[serde(rename = "machineId")]
        machine_id: Option<String>,
    },
    RefreshRuntimes {
        #[serde(rename = "machineId")]
        machine_id: String,
    },
    ReconcileLocalMachine,
    SignOut,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeAttachment {
    id: String,
    name: String,
    mime: String,
    bytes: usize,
}

const fn default_true() -> bool {
    true
}

fn to_pending_attachments(items: Vec<BridgeAttachment>) -> Vec<PendingAttachment> {
    items
        .into_iter()
        .map(|a| PendingAttachment {
            id: a.id,
            filename: a.name,
            mime_type: a.mime,
            byte_len: a.bytes,
            preview: None,
            bytes: None,
        })
        .collect()
}

fn try_parse_runtime_id(raw: &str) -> Option<RuntimeId> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude code" => Some(RuntimeId::Claude),
        "codex" => Some(RuntimeId::Codex),
        "agy" | "antigravity" => Some(RuntimeId::Agy),
        _ => None,
    }
}

fn parse_runtime_id(raw: &str) -> RuntimeId {
    try_parse_runtime_id(raw).unwrap_or(RuntimeId::Claude)
}

fn parse_workspace_mode(raw: &str) -> WorkspaceMode {
    match raw.trim().to_ascii_lowercase().as_str() {
        "main" | "main_dir" => WorkspaceMode::MainDir,
        "scratch" => WorkspaceMode::Scratch,
        _ => WorkspaceMode::Worktree,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ActionResponsePayload {
    ok: bool,
    outcome: Value,
    snapshot: Value,
}

async fn handle_bridge_action(
    stream: &mut TcpStream,
    body: &[u8],
    ctx: &HostContext,
) -> Result<(), std::io::Error> {
    let parsed: DesktopBridgeAction = match serde_json::from_slice(body) {
        Ok(act) => act,
        Err(err) => {
            write_json_response(
                stream,
                400,
                "Bad Request",
                &json!({ "error": format!("invalid action payload: {err}") }),
            )
            .await?;
            return Ok(());
        }
    };

    let client_action = match parsed {
        DesktopBridgeAction::SelectThread { thread_id } => ClientAction::SelectThread { thread_id },
        DesktopBridgeAction::MarkThreadRead { thread_id } => {
            ClientAction::MarkThreadRead { thread_id }
        }
        DesktopBridgeAction::SetThreadPinned { thread_id, pinned } => {
            ClientAction::SetThreadPinned { thread_id, pinned }
        }
        DesktopBridgeAction::SetThreadArchived {
            thread_id,
            archived,
        } => ClientAction::SetThreadArchived {
            thread_id,
            archived,
        },
        DesktopBridgeAction::SendMessage {
            thread_id,
            text,
            attachments,
        } => ClientAction::SendMessage {
            thread_id,
            text,
            attachments: to_pending_attachments(attachments),
        },
        DesktopBridgeAction::Steer { thread_id, text } => {
            ClientAction::SteerMessage { thread_id, text }
        }
        DesktopBridgeAction::QueueMessage {
            thread_id,
            text,
            attachments,
        } => ClientAction::QueueMessage {
            thread_id,
            text,
            attachments: to_pending_attachments(attachments),
        },
        DesktopBridgeAction::EditQueued {
            thread_id,
            queued_id,
            text,
        } => ClientAction::EditQueued {
            thread_id,
            queued_id,
            text,
        },
        DesktopBridgeAction::RemoveQueued {
            thread_id,
            queued_id,
        } => ClientAction::RemoveQueued {
            thread_id,
            queued_id,
        },
        DesktopBridgeAction::Interrupt { thread_id } => ClientAction::InterruptRun { thread_id },
        DesktopBridgeAction::Approve {
            thread_id,
            request_id,
            decision,
            feedback,
        } => {
            let parsed_dec = match decision.as_str() {
                "approve_session" | "allow_for_session" => ApprovalDecision::AllowForSession,
                "decline" | "deny" => ApprovalDecision::Deny,
                _ => ApprovalDecision::AllowOnce,
            };
            ClientAction::DecideApproval {
                thread_id,
                request_id,
                decision: parsed_dec,
                feedback,
            }
        }
        DesktopBridgeAction::AnswerQuestion {
            thread_id,
            request_id,
            answers,
            skip,
        } => ClientAction::AnswerQuestion {
            thread_id,
            request_id,
            reply: if skip {
                QuestionReply::Skip
            } else {
                QuestionReply::Each(answers)
            },
        },
        DesktopBridgeAction::ReviewPlan {
            thread_id,
            request_id,
            start,
            mode,
            steps,
            decisions,
            feedback,
        } => ClientAction::DecidePlan {
            thread_id,
            request_id,
            decision: if start {
                PlanDecision::Approve
            } else {
                PlanDecision::RequestChanges
            },
            mode: if start { mode } else { None },
            feedback,
            steps,
            decisions,
        },
        DesktopBridgeAction::ProvideSecret {
            thread_id,
            request_id,
            value,
        } => ClientAction::SubmitSecret {
            thread_id,
            request_id,
            value: Zeroizing::new(value),
        },
        DesktopBridgeAction::DeclineSecret {
            thread_id,
            request_id,
        } => ClientAction::DeclineSecret {
            thread_id,
            request_id,
        },
        DesktopBridgeAction::SetWorkspaceCleanup { machine_id, after } => {
            ClientAction::SetWorkspaceCleanup { machine_id, after }
        }
        DesktopBridgeAction::ReplySubtask {
            thread_id,
            subtask_id,
            text,
        } => ClientAction::ReplySubtask {
            thread_id,
            subtask_id,
            text,
        },
        DesktopBridgeAction::CancelSubtask {
            thread_id,
            subtask_id,
        } => ClientAction::CancelSubtask {
            thread_id,
            subtask_id,
        },
        DesktopBridgeAction::RetrySubtask {
            thread_id,
            subtask_id,
        } => ClientAction::RetrySubtask {
            thread_id,
            subtask_id,
        },
        DesktopBridgeAction::CreateThread {
            machine_id,
            project_id,
            workspace_mode,
            runtime_id,
            model,
            permission_mode,
            text,
            effort,
            role,
            home,
            title,
        } => {
            let rt = parse_runtime_id(&runtime_id);
            let effective_mode = if rt == RuntimeId::Agy {
                PermissionMode::ApprovalRequired
            } else {
                permission_mode.unwrap_or(PermissionMode::AutoEdit)
            };
            ClientAction::CreateThread(CreateThreadRequest {
                machine_id,
                project_id,
                workspace_mode: parse_workspace_mode(&workspace_mode),
                runtime: rt,
                model,
                permission_mode: effective_mode,
                title,
                initial_prompt: Some(text),
                effort,
                role,
                home,
            })
        }
        DesktopBridgeAction::SetProjectContext { thread_id, context } => {
            ClientAction::SetProjectContext { thread_id, context }
        }
        DesktopBridgeAction::SetThreadPermissionMode { thread_id, mode } => {
            ClientAction::SetThreadPermissionMode { thread_id, mode }
        }
        DesktopBridgeAction::SetThreadModel {
            thread_id,
            runtime_id,
            expected_runtime_epoch,
            model,
            effort,
            fast,
        } => {
            let parsed_runtime = match runtime_id.as_deref() {
                None => None,
                Some(raw) => match try_parse_runtime_id(raw) {
                    Some(rt) => Some(rt),
                    None => {
                        write_json_response(
                            stream,
                            400,
                            "Bad Request",
                            &json!({ "ok": false, "error": format!("unsupported runtimeId: {raw}") }),
                        )
                        .await?;
                        return Ok(());
                    }
                },
            };
            ClientAction::SetThreadModel {
                thread_id,
                runtime: parsed_runtime,
                expected_runtime_epoch,
                model,
                effort,
                fast,
            }
        }
        DesktopBridgeAction::SetRuntimeEnabled {
            machine_id,
            runtime_id,
            enabled,
        } => ClientAction::SetRuntimeEnabled {
            machine_id,
            runtime: parse_runtime_id(&runtime_id),
            enabled,
        },
        DesktopBridgeAction::SetThemeMode { mode } => {
            let parsed_mode = match mode.as_str() {
                "dark" => ThemeMode::Dark,
                "light" => ThemeMode::Light,
                _ => ThemeMode::System,
            };
            ClientAction::SetThemeMode(parsed_mode)
        }
        DesktopBridgeAction::OpenArtifact {
            thread_id,
            artifact_id,
            open_browser,
        } => ClientAction::OpenArtifact {
            thread_id,
            artifact_id,
            open_browser,
        },
        DesktopBridgeAction::SendEmailOtp { service_url, email } => {
            ClientAction::SendEmailOtp { service_url, email }
        }
        DesktopBridgeAction::SignInEmailOtp {
            service_url,
            email,
            otp,
        } => ClientAction::SignInEmailOtp {
            account_url: service_url,
            email,
            otp,
        },
        DesktopBridgeAction::RecoverAccountWithCode {
            service_url,
            account_id,
            recovery_code,
            email,
        } => ClientAction::RecoverAccountWithCode {
            service_url,
            account_id,
            recovery_code: Zeroizing::new(recovery_code),
            email,
        },
        DesktopBridgeAction::StartDevicePairing {
            service_url,
            account_id,
            email,
        } => ClientAction::StartDevicePairing {
            service_url,
            account_id,
            email,
        },
        DesktopBridgeAction::CancelDevicePairing => ClientAction::CancelDevicePairing,
        DesktopBridgeAction::RespondDeviceJoin { id, approve } => {
            ClientAction::RespondDeviceJoin { id, approve }
        }
        DesktopBridgeAction::ConnectLiveRelay { relay_url } => {
            ClientAction::ConnectLiveRelay { relay_url }
        }
        DesktopBridgeAction::RefreshWakeJobs { machine_id } => {
            ClientAction::RefreshWakeJobs { machine_id }
        }
        DesktopBridgeAction::ScheduleWake {
            thread_id,
            machine_id,
            title,
            wake_kind,
            action,
            continuation_prompt,
            timezone,
            run_at_ms,
            delay_ms,
            interval_ms,
            cron_expr,
            misfire_policy,
            max_retries,
            min_interval_ms,
            idempotency_key,
            permission_mode,
            project_id,
        } => ClientAction::ScheduleWake(ScheduleWakeInput {
            thread_id,
            machine_id,
            title,
            kind: wake_kind,
            action,
            continuation_prompt,
            timezone,
            run_at_ms,
            delay_ms,
            interval_ms,
            cron_expr,
            misfire_policy,
            max_retries,
            min_interval_ms,
            idempotency_key,
            permission_mode,
            project_id,
        }),
        DesktopBridgeAction::PauseWake { job_id } => ClientAction::PauseWake { job_id },
        DesktopBridgeAction::ResumeWake { job_id } => ClientAction::ResumeWake { job_id },
        DesktopBridgeAction::CancelWake { job_id } => ClientAction::CancelWake { job_id },
        DesktopBridgeAction::DeleteWake { job_id } => ClientAction::DeleteWake { job_id },
        DesktopBridgeAction::RefreshUsage { machine_id } => {
            ClientAction::RefreshUsage { machine_id }
        }
        DesktopBridgeAction::RefreshRuntimes { machine_id } => {
            ClientAction::RefreshRuntimes { machine_id }
        }
        DesktopBridgeAction::ReconcileLocalMachine => ClientAction::ReconcileLocalMachine,
        DesktopBridgeAction::SignOut => ClientAction::SignOut,
    };

    match ctx.engine.dispatch(client_action).await {
        Ok(outcome) => {
            let outcome_json = match outcome {
                ActionOutcome::Ok => json!({ "kind": "ok" }),
                ActionOutcome::ThreadCreated { thread_id } => {
                    json!({ "kind": "threadCreated", "threadId": thread_id })
                }
                ActionOutcome::ApprovalSigned {
                    request_id,
                    decision_id,
                } => json!({
                    "kind": "approvalSigned",
                    "requestId": request_id,
                    "decisionId": decision_id
                }),
                ActionOutcome::ApprovalBatchSigned {
                    count,
                    decision_ids,
                } => json!({
                    "kind": "approvalBatchSigned",
                    "count": count,
                    "decisionIds": decision_ids
                }),
                ActionOutcome::ArtifactOpened(info) => json!({
                    "kind": "artifactOpened",
                    "shellUrl": info.shell_url,
                    "contentUrl": info.content_url
                }),
                ActionOutcome::SearchResults(hits) => json!({ "kind": "searchResults", "hits": hits }),
                ActionOutcome::SignedIn { account_id, email } => {
                    json!({ "kind": "signedIn", "accountId": account_id, "email": email })
                }
                ActionOutcome::EnrollmentRequired {
                    account_id,
                    email,
                    sponsor_online,
                    sponsor_reachable,
                    pair_v1,
                    has_passphrase_vault,
                } => json!({
                    "kind": "enrollmentRequired",
                    "accountId": account_id,
                    "email": email,
                    "sponsorOnline": sponsor_online,
                    "sponsorReachable": sponsor_reachable,
                    "pairV1": pair_v1,
                    "hasPassphraseVault": has_passphrase_vault,
                }),
                ActionOutcome::PairingStarted {
                    pairing_id,
                    sas,
                    expires_at_ms,
                    auto_completing,
                } => json!({
                    "kind": "pairingStarted",
                    "pairingId": pairing_id,
                    "sas": sas,
                    "expiresAt": expires_at_ms,
                    "autoCompleting": auto_completing,
                }),
                ActionOutcome::WakeJob(job) => json!({
                    "kind": "wakeJob",
                    "job": job,
                }),
                ActionOutcome::WakeJobs(jobs) => json!({
                    "kind": "wakeJobs",
                    "jobs": jobs,
                }),
                ActionOutcome::WakeDeleted { job_id, deleted } => json!({
                    "kind": "wakeDeleted",
                    "jobId": job_id,
                    "deleted": deleted,
                }),
                ActionOutcome::LocalMachineReconciled(res) => json!({
                    "kind": "localMachineReconciled",
                    "result": res,
                }),
                ActionOutcome::RelayConnecting => json!({ "kind": "relayConnecting" }),
            };
            let payload = ActionResponsePayload {
                ok: true,
                outcome: outcome_json,
                snapshot: build_bridge_snapshot(ctx),
            };
            let val = serde_json::to_value(&payload).unwrap_or_else(|_| json!({ "ok": true }));
            write_json_response(stream, 200, "OK", &val).await
        }
        Err(err) => {
            let mut body = json!({ "ok": false, "error": err.to_string() });
            if let EngineError::CommandRejected(reason) = &err {
                body["code"] = json!(reason);
            }
            write_json_response(stream, 400, "Bad Request", &body)
            .await
        }
    }
}

fn sanitize_relative_path(raw_path: &str) -> Result<PathBuf, &'static str> {
    if raw_path.contains('\0') || raw_path.contains('\\') || raw_path.contains("..") {
        return Err("path traversal rejected");
    }
    let trimmed = raw_path.trim_start_matches('/');
    let mut out = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            _ => return Err("invalid path component"),
        }
    }
    Ok(out)
}

async fn serve_static_asset(
    stream: &mut TcpStream,
    raw_path: &str,
    head_only: bool,
    ctx: &HostContext,
) -> Result<(), std::io::Error> {
    let rel = match sanitize_relative_path(raw_path) {
        Ok(r) => r,
        Err(reason) => {
            write_json_response(stream, 403, "Forbidden", &json!({ "error": reason })).await?;
            return Ok(());
        }
    };

    let mut is_html_entry = rel.as_os_str().is_empty() || rel == Path::new("index.html");
    let candidate = if is_html_entry {
        ctx.web_dist.join("index.html")
    } else {
        let joined = ctx.web_dist.join(&rel);
        if joined.is_file() {
            joined
        } else if rel.extension().is_none() {
            // Client-side SPA route (e.g. `/thread/thr_1`) -> serve index.html
            is_html_entry = true;
            ctx.web_dist.join("index.html")
        } else {
            write_json_response(stream, 404, "Not Found", &json!({ "error": "asset not found" })).await?;
            return Ok(());
        }
    };

    let Ok(canonical) = std::fs::canonicalize(&candidate) else {
        write_json_response(stream, 404, "Not Found", &json!({ "error": "asset not found" })).await?;
        return Ok(());
    };
    if !canonical.starts_with(&ctx.web_dist) {
        write_json_response(
            stream,
            403,
            "Forbidden",
            &json!({ "error": "asset escapes web-dist root" }),
        )
        .await?;
        return Ok(());
    }

    let bytes = match std::fs::read(&canonical) {
        Ok(b) => b,
        Err(_) => {
            write_json_response(stream, 404, "Not Found", &json!({ "error": "unreadable asset" })).await?;
            return Ok(());
        }
    };

    if is_html_entry {
        let nonce = bosun_crypto::b64u(&bosun_crypto::random_bytes::<16>());
        let bridge_json = serde_json::to_string(&json!({
            "baseUrl": expected_origin(ctx.addr),
            "token": ctx.token.as_str(),
            "client": "bosun-desktop",
            "artifactExternalBrowser": true,
        }))
        .unwrap_or_else(|_| "{}".to_owned());
        let inject = format!(
            "<script nonce=\"{nonce}\">window.__BOSUN_DESKTOP_BRIDGE__=Object.freeze({bridge_json});</script>"
        );
        let html = String::from_utf8_lossy(&bytes);
        let patched = if let Some(idx) = html.find("</head>") {
            format!("{}{inject}{}", &html[..idx], &html[idx..])
        } else {
            format!("{inject}{html}")
        };
        let body = patched.into_bytes();
        let csp = format!(
            "default-src 'self'; script-src 'self' 'nonce-{nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
        );
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: {csp}\r\nX-Frame-Options: DENY\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(header.as_bytes()).await?;
        if !head_only {
            stream.write_all(&body).await?;
        }
        return stream.flush().await;
    }

    let content_type = content_type_for(&canonical);
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\nX-Frame-Options: DENY\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    stream.write_all(header.as_bytes()).await?;
    if !head_only {
        stream.write_all(&bytes).await?;
    }
    stream.flush().await
}

fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "webmanifest") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

async fn write_json_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    payload: &Value,
) -> Result<(), std::io::Error> {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Frame-Options: DENY\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(&body).await?;
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use bosun_client_core::{SecretRequestStatus, TimelineItemView};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn raw_http(addr: SocketAddr, raw_req: &str) -> (u16, String, String) {
        let mut s = TcpStream::connect(addr).await.expect("connect loopback");
        s.write_all(raw_req.as_bytes()).await.expect("write req");
        let mut resp = Vec::new();
        s.read_to_end(&mut resp).await.expect("read resp");
        let text = String::from_utf8_lossy(&resp).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(0);
        (status, head.to_owned(), body.to_owned())
    }

    #[test]
    fn desktop_web_host_enforces_token_origin_host_traversal_and_live_asset_reload() {
        let tmp = std::env::temp_dir().join(format!("bosun_web_host_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        let index_path = tmp.join("index.html");
        std::fs::write(
            &index_path,
            "<!doctype html><html><head><title>Bosun v1</title></head><body>MARKER_V1</body></html>",
        )
        .expect("write index");

        let engine = ClientEngine::new_demo();
        let bridge = RuntimeBridge::new(engine).expect("bridge");
        let host = DesktopWebHost::start(&bridge, tmp.clone()).expect("start host");
        let addr = host.addr();
        let host_hdr = format!("127.0.0.1:{}", addr.port());
        let token = host.token_for_test().to_owned();

        bridge.block_on(async {
            // 1. Missing token -> 401
            let (st, head, _) = raw_http(
                addr,
                &format!("GET /api/desktop/state HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 401);
            assert!(!head.to_ascii_lowercase().contains("access-control-allow-origin"));

            // 2. Wrong Origin -> 403
            let (st, head, _) = raw_http(
                addr,
                &format!(
                    "GET /api/desktop/state HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: https://evil.example\r\nX-Bosun-Desktop-Token: {token}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st, 403);
            assert!(!head.to_ascii_lowercase().contains("access-control-allow-origin"));

            // 3. DNS rebinding Host header -> 403
            let (st, _, _) = raw_http(
                addr,
                &format!("GET / HTTP/1.1\r\nHost: evil.example:{}\r\nConnection: close\r\n\r\n", addr.port()),
            )
            .await;
            assert_eq!(st, 403);

            // 4. Path traversal -> 403
            let (st, _, _) = raw_http(
                addr,
                &format!("GET /../../etc/passwd HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 403);

            // 5. Valid token returns state + threadDetails
            let (st, _, body) = raw_http(
                addr,
                &format!(
                    "GET /api/desktop/state HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st, 200);
            let parsed: Value = serde_json::from_str(&body).expect("json state");
            assert!(parsed.get("state").is_some());
            assert!(parsed.get("threadDetails").is_some());

            // 6. Action dispatch: createThread defaults to auto_edit & openArtifact returns loopback URL
            let act_body = serde_json::to_string(&json!({
                "kind": "openArtifact",
                "threadId": "thr_gpui_migration",
                "artifactId": "art_perf_report",
                "openBrowser": false
            }))
            .unwrap();
            let (st, _, body) = raw_http(
                addr,
                &format!(
                    "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{act_body}",
                    act_body.len()
                ),
            )
            .await;
            assert_eq!(st, 200);
            let act_resp: Value = serde_json::from_str(&body).expect("action json");
            assert_eq!(act_resp["ok"], true);
            assert!(
                act_resp["outcome"]["shellUrl"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with("http://127.0.0.1:")
            );

            // 7. Index HTML injects bridge script with nonce + reflects single-file edits immediately
            let (st, head, body) = raw_http(
                addr,
                &format!("GET / HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 200);
            assert!(head.contains("frame-ancestors 'none'"));
            assert!(body.contains("MARKER_V1"));
            assert!(body.contains("__BOSUN_DESKTOP_BRIDGE__"));
            assert!(body.contains("\"artifactExternalBrowser\":true"));

            std::fs::write(
                &index_path,
                "<!doctype html><html><head><title>Bosun v2</title></head><body>MARKER_V2_SHARED_EDIT</body></html>",
            )
            .expect("edit index");
            let (st, _, body2) = raw_http(
                addr,
                &format!("GET / HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 200);
            assert!(body2.contains("MARKER_V2_SHARED_EDIT"));
        });

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn release_asset_resolution_rejects_arbitrary_cwd_and_env_overrides() {
        let tmp = std::env::temp_dir().join(format!(
            "bosun-web-dist-release-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let fake_cwd = tmp.join("untrusted-cwd");
        let fake_cwd_dist = fake_cwd.join("apps/web/dist");
        let fake_env_dist = tmp.join("untrusted-env-dist");
        let fake_manifest_root = tmp.join("workspace/apps/desktop/crates/bosun-desktop");
        let fake_manifest_dist = tmp.join("workspace/apps/web/dist");
        let fake_app_macos = tmp.join("Bosun.app/Contents/MacOS");
        let fake_app_resources = tmp.join("Bosun.app/Contents/Resources/web-dist");

        for dir in [
            &fake_cwd_dist,
            &fake_env_dist,
            &fake_manifest_root,
            &fake_manifest_dist,
            &fake_app_macos,
        ] {
            std::fs::create_dir_all(dir).expect("create test dir");
        }
        std::fs::write(fake_cwd_dist.join("index.html"), "UNTRUSTED_CWD").unwrap();
        std::fs::write(fake_env_dist.join("index.html"), "UNTRUSTED_ENV").unwrap();
        std::fs::write(fake_manifest_dist.join("index.html"), "UNTRUSTED_MANIFEST").unwrap();

        // Release mode (`allow_dev_paths = false`) MUST NOT load cwd, env, or manifest dist
        // when packaged Resources/web-dist does not exist!
        let missing = resolve_web_dist_dir_with(
            None,
            Some(&fake_app_macos),
            false,
            Some(&fake_env_dist),
            Some(&fake_manifest_root),
            Some(&fake_cwd),
        );
        assert_eq!(
            missing, None,
            "release build must return None instead of loading untrusted cwd/env/manifest web assets"
        );

        // Once trusted packaged `../Resources/web-dist` exists, release mode resolves ONLY it.
        std::fs::create_dir_all(&fake_app_resources).unwrap();
        std::fs::write(fake_app_resources.join("index.html"), "TRUSTED_PACKAGED").unwrap();
        let resolved = resolve_web_dist_dir_with(
            None,
            Some(&fake_app_macos),
            false,
            Some(&fake_env_dist),
            Some(&fake_manifest_root),
            Some(&fake_cwd),
        )
        .expect("packaged Resources/web-dist must resolve");
        assert_eq!(resolved, std::fs::canonicalize(&fake_app_resources).unwrap());

        // Dev mode (`allow_dev_paths = true`) still honors env override and cwd fallback.
        let dev_resolved = resolve_web_dist_dir_with(
            None,
            Some(&fake_app_macos),
            true,
            Some(&fake_env_dist),
            Some(&fake_manifest_root),
            Some(&fake_cwd),
        )
        .expect("dev mode resolves env override");
        assert_eq!(dev_resolved, std::fs::canonicalize(&fake_env_dist).unwrap());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn desktop_web_host_serves_verified_relay_plan_subtask_and_cap_to_shared_ui() {
        use bosun_client_core::{
            ClientAction, LiveEngineConfig, build_signed_command, open_signed_command,
        };
        use bosun_crypto::{b64u, ed25519_verify, from_b64u_fixed, genesis_hash, random_bytes, sha256, thread_id_of};
        use bosun_protocol::{
            CommandEnvelope, DeviceList, DeviceRole, RecordBody, RelayAuthChallenge, RelayAuthMode,
            build_discovery, build_record, build_thread_grant, commit_thread_key, create_device,
            create_local_identity_bundle, relay_auth_digest,
        };
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{accept_async, tungstenite::Message};

        let tmp = std::env::temp_dir().join(format!(
            "bosun-web-host-live-recv-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("create web-dist tmp");
        std::fs::write(tmp.join("index.html"), "<!doctype html><html><body>OK</body></html>")
            .expect("write index");

        let client_id = create_device(DeviceRole::Client);
        let machine_id = create_device(DeviceRole::Machine);
        let bundle =
            create_local_identity_bundle(&machine_id, Some(client_id.clone()), 1_765_000_000_000)
                .unwrap();
        let account_id = bundle.account.clone();
        let mut list = DeviceList::new(&account_id).unwrap();
        for e in &bundle.entries {
            list.append(e).unwrap();
        }

        let disc_env = build_discovery(
            &account_id,
            &machine_id,
            1,
            "k1",
            &bundle.account_key_secret,
            &json!({
                "name": "Studio Mac M4",
                "os": "macOS",
                "at": 1_765_000_001_000_i64,
                "runtimes": [
                    {
                        "id": "claude",
                        "installed": true,
                        "login": "logged_in",
                        "healthy": true,
                        "version": "2.1.48",
                        "models": [{ "id": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6", "default": true }]
                    },
                    {
                        "id": "codex",
                        "installed": true,
                        "login": "logged_in",
                        "healthy": true,
                        "version": "0.104.0",
                        "models": [{ "id": "gpt-5.3-codex", "label": "GPT-5.3 Codex", "default": true }]
                    }
                ],
                "projects": [{ "id": "prj_bosun", "name": "bosun", "path": "/Users/dev/bosun", "branch": "main" }],
                "permissionCaps": {
                    "claude": { "cap": "approval_required", "modes": ["read_only", "approval_required"] },
                    "codex": { "cap": "auto_edit", "modes": ["read_only", "approval_required", "auto_edit"] }
                }
            }),
            None,
        )
        .unwrap();
        let disc_val = serde_json::to_value(&disc_env).unwrap();

        let tnonce = b64u(&random_bytes::<16>());
        let thread_id = thread_id_of(&account_id, &machine_id.device, &tnonce).unwrap();
        let thread_key = random_bytes::<32>();
        let committed_tk = commit_thread_key(
            &account_id,
            &thread_id,
            &tnonce,
            "k1",
            thread_key,
            0,
            &machine_id,
        )
        .unwrap();
        let thread_grants = build_thread_grant(&committed_tk, &list, &machine_id).unwrap();

        let plan_md = "1. Apply cap in desktop host\n2. Confirm shared UI snapshot";
        let plan_hash = b64u(&sha256(plan_md.as_bytes()));
        let (rec1, h1) = build_record(
            &thread_id,
            0,
            1,
            &genesis_hash(),
            &RecordBody {
                item: "itm_thr".into(),
                kind: "thread".into(),
                run: None,
                ts: 1_765_000_002_000,
                status: "completed".into(),
                data: json!({ "title": "Shared Desktop UI Thread", "runtime": "claude", "mode": "auto_edit" }),
                native: None,
            },
            "k1",
            &thread_key,
            &machine_id,
            None,
        )
        .unwrap();
        let (rec2, h2) = build_record(
            &thread_id,
            0,
            2,
            &h1,
            &RecordBody {
                item: "itm_plan".into(),
                kind: "plan_review".into(),
                run: None,
                ts: 1_765_000_002_100,
                status: "waiting".into(),
                data: json!({
                    "request": "pln_ui_1",
                    "bind": "bind_ui_1",
                    "planHash": plan_hash,
                    "title": "Shared UI Plan",
                    "markdown": plan_md,
                    "modes": ["read_only", "approval_required", "auto_edit"],
                    "currentMode": "approval_required",
                }),
                native: None,
            },
            "k1",
            &thread_key,
            &machine_id,
            None,
        )
        .unwrap();
        let (rec3, h3) = build_record(
            &thread_id,
            0,
            3,
            &h2,
            &RecordBody {
                item: "itm_task".into(),
                kind: "task".into(),
                run: None,
                ts: 1_765_000_002_200,
                status: "running".into(),
                data: json!({
                    "task": "tsk_ui_1",
                    "attempt": "tsk_ui_1.a1",
                    "target": machine_id.device,
                    "runtime": "codex",
                    "mode": "auto_edit",
                    "state": "waiting_input",
                    "title": "Build shared UI bundle",
                }),
                native: None,
            },
            "k1",
            &thread_key,
            &machine_id,
            None,
        )
        .unwrap();

        let engine = ClientEngine::new_live(LiveEngineConfig {
            account_id: Some(account_id.clone()),
            email: Some("ui-host@bosun.test".into()),
            device_identity: Some(client_id.clone()),
            ..Default::default()
        })
        .expect("live engine");
        let bridge = RuntimeBridge::new(engine.clone()).expect("bridge");
        let host = DesktopWebHost::start(&bridge, tmp.clone()).expect("start host");
        let host_addr = host.addr();
        let host_hdr = format!("127.0.0.1:{}", host_addr.port());
        let token = host.token_for_test().to_owned();

        bridge.block_on(async {
            let relay_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let relay_addr = relay_listener.local_addr().unwrap();

            let srv_account = account_id.clone();
            let srv_client_dev = client_id.device.clone();
            let srv_client_sign = client_id.sign_public;
            let srv_client_box = client_id.box_public;
            let srv_machine = machine_id.clone();
            let srv_thread = thread_id.clone();
            let srv_plan_hash = plan_hash.clone();

            let server_task = tokio::spawn(async move {
                let (stream, _) = relay_listener.accept().await.unwrap();
                let mut ws = accept_async(stream).await.unwrap();
                let _ = ws.next().await; // hello
                let challenge = RelayAuthChallenge {
                    nonce: b64u(&random_bytes::<32>()),
                    relay: "relay.host.test".into(),
                    at: 1_765_000_000_000,
                };
                ws.send(Message::Text(
                    json!({
                        "v": 0, "t": "challenge",
                        "nonce": challenge.nonce, "relay": challenge.relay, "at": challenge.at
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
                let Some(Ok(Message::Text(auth_raw))) = ws.next().await else { panic!("auth") };
                let auth: Value = serde_json::from_str(auth_raw.as_str()).unwrap();
                let sig: [u8; 64] = from_b64u_fixed(auth["sig"].as_str().unwrap()).unwrap();
                let digest = relay_auth_digest(&srv_account, &srv_client_dev, &challenge, RelayAuthMode::Device).unwrap();
                assert!(ed25519_verify(&srv_client_sign, &digest, &sig));
                ws.send(Message::Text(
                    json!({ "v": 0, "t": "welcome", "device": srv_client_dev, "online": [srv_machine.device] })
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();

                for entry in &bundle.entries {
                    ws.send(Message::Text(entry.to_string().into())).await.unwrap();
                }
                for g in &bundle.grants {
                    ws.send(Message::Text(g.to_string().into())).await.unwrap();
                }
                for g in &thread_grants {
                    ws.send(Message::Text(g.to_string().into())).await.unwrap();
                }
                ws.send(Message::Text(disc_val.to_string().into())).await.unwrap();

                let mut sent_recs = false;
                while let Some(Ok(Message::Text(text))) = ws.next().await {
                    let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                    if frame["t"] == "sub" && frame["thread"] == srv_thread && !sent_recs {
                        sent_recs = true;
                        for r in [&rec1, &rec2, &rec3] {
                            ws.send(Message::Text(serde_json::to_string(r).unwrap().into())).await.unwrap();
                        }
                    } else if frame["t"] == "cmd" {
                        let env: CommandEnvelope = serde_json::from_value(frame).unwrap();
                        let body = open_signed_command(&env, &srv_client_sign, &srv_machine).unwrap();
                        assert_eq!(body["op"], "approve");
                        assert_eq!(body["request"], "pln_ui_1");
                        assert_eq!(body["mode"], "approval_required");

                        let reply_id = format!("res_{}", b64u(&random_bytes::<12>()));
                        let reply = build_signed_command(
                            &srv_machine,
                            &srv_client_dev,
                            &srv_client_box,
                            &reply_id,
                            &json!({ "op": "command_result", "replyTo": env.id, "outcome": "accepted", "disposition": "applied" }),
                        )
                        .unwrap();
                        ws.send(Message::Text(serde_json::to_string(&reply).unwrap().into())).await.unwrap();

                        let (rec4, h4) = build_record(
                            &srv_thread, 0, 4, &h3,
                            &RecordBody {
                                item: "itm_plan".into(),
                                kind: "plan_review".into(),
                                run: None,
                                ts: 1_765_000_003_000,
                                status: "completed".into(),
                                data: json!({
                                    "request": "pln_ui_1",
                                    "bind": "bind_ui_1",
                                    "planHash": srv_plan_hash,
                                    "title": "Shared UI Plan",
                                    "markdown": plan_md,
                                    "modes": ["read_only", "approval_required", "auto_edit"],
                                    "resolution": { "decision": "approve_once", "effectiveMode": "approval_required" }
                                }),
                                native: None,
                            },
                            "k1", &thread_key, &srv_machine, None,
                        )
                        .unwrap();
                        let (rec5, _) = build_record(
                            &srv_thread, 0, 5, &h4,
                            &RecordBody {
                                item: "itm_task".into(),
                                kind: "task".into(),
                                run: None,
                                ts: 1_765_000_003_100,
                                status: "completed".into(),
                                data: json!({
                                    "task": "tsk_ui_1",
                                    "attempt": "tsk_ui_1.a1",
                                    "target": srv_machine.device,
                                    "runtime": "codex",
                                    "mode": "auto_edit",
                                    "state": "done",
                                    "title": "Build shared UI bundle",
                                    "resultSummary": "Shared bundle built cleanly",
                                }),
                                native: None,
                            },
                            "k1", &thread_key, &srv_machine, None,
                        )
                        .unwrap();
                        ws.send(Message::Text(serde_json::to_string(&rec4).unwrap().into())).await.unwrap();
                        ws.send(Message::Text(serde_json::to_string(&rec5).unwrap().into())).await.unwrap();
                    }
                }
            });

            engine
                .dispatch(ClientAction::ConnectLiveRelay {
                    relay_url: format!("ws://{relay_addr}/v0/ws"),
                })
                .await
                .unwrap();

            // Poll `GET /api/desktop/state` (exact shared Web UI endpoint) until verified data arrives!
            let mut snap: Value = Value::Null;
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let (st, _, body) = raw_http(
                        host_addr,
                        &format!(
                            "GET /api/desktop/state HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nConnection: close\r\n\r\n"
                        ),
                    )
                    .await;
                    assert_eq!(st, 200);
                    let parsed: Value = serde_json::from_str(&body).unwrap();
                    if parsed["state"]["machines"].as_array().is_some_and(|a| !a.is_empty())
                        && parsed["state"]["subtasks"].as_array().is_some_and(|a| !a.is_empty())
                    {
                        snap = parsed;
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
            })
            .await
            .expect("GET /api/desktop/state must expose verified machine, plan, and subtask");

            assert_eq!(snap["state"]["machines"][0]["name"], "Studio Mac M4");
            assert_eq!(snap["state"]["machines"][0]["permissionCap"], "auto_edit");
            assert_eq!(
                snap["state"]["machines"][0]["runtimes"][0]["permissionCap"],
                "approval_required"
            );
            assert_eq!(
                snap["threadDetails"][&thread_id]["summary"]["permissionMode"],
                "approval_required"
            );
            let timeline = snap["threadDetails"][&thread_id]["timeline"].as_array().unwrap();
            let plan_json = timeline
                .iter()
                .find(|it| it["kind"] == "plan_review")
                .expect("plan_review item in desktop state JSON");
            assert_eq!(plan_json["request_id"], "pln_ui_1");
            assert_eq!(
                plan_json["allowed_modes"],
                json!(["read_only", "approval_required"])
            );
            assert_eq!(snap["state"]["subtasks"][0]["machineName"], "Studio Mac M4");
            assert_eq!(snap["state"]["subtasks"][0]["status"], "waiting_input");

            // Confirm Plan through the exact shared desktop Web UI HTTP action endpoint!
            let act_body = serde_json::to_string(&json!({
                "kind": "reviewPlan",
                "threadId": thread_id,
                "requestId": "pln_ui_1",
                "start": true,
                "mode": "approval_required",
                "steps": ["Apply cap in desktop host", "Confirm shared UI snapshot"]
            }))
            .unwrap();
            let (st, _, resp_body) = raw_http(
                host_addr,
                &format!(
                    "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{act_body}",
                    act_body.len()
                ),
            )
            .await;
            assert_eq!(st, 200, "reviewPlan failed: {resp_body}");
            let resp: Value = serde_json::from_str(&resp_body).unwrap();
            assert_eq!(resp["ok"], true);

            // Verify updated Plan + completed Subtask arrive via `/api/desktop/state` with 0 duplicates!
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let (_, _, body) = raw_http(
                        host_addr,
                        &format!(
                            "GET /api/desktop/state HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nConnection: close\r\n\r\n"
                        ),
                    )
                    .await;
                    let parsed: Value = serde_json::from_str(&body).unwrap();
                    if parsed["state"]["subtasks"][0]["status"] == "completed" {
                        let tl = parsed["threadDetails"][&thread_id]["timeline"].as_array().unwrap();
                        assert_eq!(tl.iter().filter(|i| i["kind"] == "plan_review").count(), 1);
                        assert_eq!(tl.iter().filter(|i| i["kind"] == "subtask_card").count(), 1);
                        assert_eq!(
                            parsed["state"]["subtasks"][0]["resultSummary"],
                            "Shared bundle built cleanly"
                        );
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
            })
            .await
            .expect("GET /api/desktop/state must reflect resolved plan and completed subtask");

            engine.disconnect_relay();
            server_task.abort();
        });

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn desktop_web_host_enforces_token_and_rejects_demo_wake_without_false_success() {
        let tmp = std::env::temp_dir().join(format!(
            "bosun_web_host_wake_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        std::fs::write(
            tmp.join("index.html"),
            "<!doctype html><html><head></head><body>ok</body></html>",
        )
        .expect("write index");
        let engine = ClientEngine::new_demo();
        let bridge = RuntimeBridge::new(engine).unwrap();
        let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
        let addr = host.addr();
        let host_hdr = format!("127.0.0.1:{}", addr.port());
        let token = host.token_for_test().to_owned();

        bridge.block_on(async {
            // 1. Missing token rejected with 401 on scheduleWake
            let body = serde_json::to_string(&json!({
                "kind": "scheduleWake",
                "threadId": "thr_1",
                "machineId": "dev_1",
                "title": "Unauth wake",
                "wakeKind": "delay",
                "timezone": "Asia/Shanghai",
                "delayMs": 60000
            }))
            .unwrap();
            let (st_unauth, _, _) = raw_http(
                addr,
                &format!(
                    "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ),
            )
            .await;
            assert_eq!(st_unauth, 401);

            // 2. Demo mode rejects real scheduleWake honestly (never fakes success!)
            let (st_demo, _, resp_demo) = raw_http(
                addr,
                &format!(
                    "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ),
            )
            .await;
            assert_eq!(st_demo, 400);
            let parsed_demo: Value = serde_json::from_str(&resp_demo).unwrap();
            assert_eq!(parsed_demo["ok"], false);

            // 3. GET /api/desktop/state includes `wakeJobs` array
            let (st_state, _, state_body) = raw_http(
                addr,
                &format!(
                    "GET /api/desktop/state HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st_state, 200);
            let snap: Value = serde_json::from_str(&state_body).unwrap();
            assert!(snap["state"]["wakeJobs"].is_array());
        });

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn desktop_web_host_applies_queue_edit_secret_decline_and_cleanup_actions() {
        let tmp = std::env::temp_dir().join(format!("bosun_web_host_actions_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("index.html"), "<!doctype html>").unwrap();
        let engine = ClientEngine::new_demo();
        let details = engine.all_thread_details();
        let (queue_thread, queued_id) = details
            .iter()
            .find_map(|(tid, d)| Some((tid.clone(), d.queued_messages.first()?.id.clone())))
            .unwrap();
        let (secret_thread, secret_request) = details
            .iter()
            .find_map(|(tid, d)| {
                d.timeline.iter().find_map(|it| match it {
                    TimelineItemView::SecretRequest { request_id, .. } => {
                        Some((tid.clone(), request_id.clone()))
                    }
                    _ => None,
                })
            })
            .unwrap();
        let (question_thread, question_request) = details
            .iter()
            .find_map(|(tid, d)| {
                d.timeline.iter().find_map(|it| match it {
                    TimelineItemView::QuestionCard { request_id, answered: false, .. } => {
                        Some((tid.clone(), request_id.clone()))
                    }
                    _ => None,
                })
            })
            .unwrap();
        let machine_id = engine.state().machines[0].id.clone();
        let bridge = RuntimeBridge::new(engine.clone()).unwrap();
        let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
        let addr = host.addr();
        let token = host.token_for_test().to_owned();

        bridge.block_on(async {
            let act = async |body: Value| {
                let body = body.to_string();
                raw_http(
                    addr,
                    &format!(
                        "POST /api/desktop/action HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        addr.port(),
                        body.len()
                    ),
                )
                .await
                .0
            };
            let edit = |text: &str| json!({ "kind": "editQueued", "threadId": queue_thread, "queuedId": queued_id, "text": text });
            assert_eq!(act(edit("Edited from the desktop")).await, 200);
            assert_eq!(act(edit("  ")).await, 400);
            assert_eq!(act(json!({ "kind": "declineSecret", "threadId": secret_thread, "requestId": secret_request })).await, 200);
            // An answer without content is refused, never taken as a skip.
            assert_eq!(act(json!({ "kind": "answerQuestion", "threadId": question_thread, "requestId": question_request })).await, 400);
            assert_eq!(act(json!({ "kind": "answerQuestion", "threadId": question_thread, "requestId": question_request, "answers": { "q0": { "selected": ["A"], "other": null } } })).await, 200);
            assert_eq!(act(json!({ "kind": "setWorkspaceCleanup", "machineId": machine_id, "after": "6h" })).await, 200);
        });

        let details = engine.all_thread_details();
        assert_eq!(details[&queue_thread].queued_messages[0].text, "Edited from the desktop");
        assert!(details[&secret_thread].timeline.iter().any(|it| matches!(
            it,
            TimelineItemView::SecretRequest { request_id, status: SecretRequestStatus::Cancelled, .. }
                if request_id == &secret_request
        )));
        assert!(details[&question_thread].timeline.iter().any(|it| matches!(
            it,
            TimelineItemView::QuestionCard { request_id, selected, answered: true, skipped: false, .. }
                if request_id == &question_request && selected == &["A"]
        )));
        assert_eq!(engine.state().machines[0].workspace_cleanup.as_deref(), Some("6h"));

        let approve: DesktopBridgeAction = serde_json::from_value(json!({
            "kind": "approve", "threadId": "t", "requestId": "r", "decision": "decline", "feedback": "why",
        }))
        .unwrap();
        assert!(matches!(approve, DesktopBridgeAction::Approve { feedback: Some(f), .. } if f == "why"));
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
