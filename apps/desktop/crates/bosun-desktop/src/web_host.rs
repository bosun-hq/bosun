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
use std::sync::{Arc, LazyLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use bosun_client_core::bosun_protocol::{PermissionMode, RuntimeId, WorkspaceMode};
use bosun_client_core::editor::{
    EditorError, LocalOpenRequest, discover_editors, native_history, open_remote_editor, open_via_local_daemon, save_custom_editor,
    has_local_service, remove_local_service,
};
use bosun_client_core::{
    ActionOutcome, ApprovalDecision, ClientAction, ClientEngine, CreateThreadRequest, DirectEvent, DirectRequest, DirectoryAction,
    EngineError, PendingAttachment, PlanDecision, QuestionAnswer, QuestionReply, RelayError,
    ScheduleWakeInput, SecretDelivery, ShownThreads, SuccessorRequest, TaskChange, ThemeMode, ThreadMovePhase,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use zeroize::Zeroizing;

use crate::page_storage::PageStorage;
use crate::voice_models::VoiceModels;
use crate::runtime_bridge::RuntimeBridge;

const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
/// A token-authenticated `POST /api/desktop/action` may carry attachment content (base64url of at
/// most 64 MiB of plaintext per message plus the JSON around it). Requests without the launch
/// token keep the small limit, so an unauthenticated local process cannot make the host buffer this.
const MAX_ACTION_BODY_BYTES: usize = 96 * 1024 * 1024;
const VOICE_MODELS_PATH: &str = "/api/desktop/voice-models";
/// The page downloads the speech models of voice input itself (`apps/web/src/voice/models.ts`), and reaches no other site.
const VOICE_MODEL_SOURCE: &str = "https://raw.githubusercontent.com/dkaraush/tinyasr/";

/// One-time page-open links live under this path: `GET /__bosun/open/<secret>`.
const BOOTSTRAP_PATH_PREFIX: &str = "/__bosun/open/";
/// Cookie that marks the app's own WebView once it has opened a one-time link.
const SESSION_COOKIE: &str = "bosun_desktop_session";
/// Unused one-time links kept at once (initial load, an explicit re-attach, `--print-web-url`).
const MAX_PENDING_BOOTSTRAPS: usize = 4;

/// The same failure is written to the log once a minute, however often a page asks again.
struct FailureLog(std::sync::Mutex<HashMap<String, (Instant, u64)>>);

static FAILURES: LazyLock<FailureLog> = LazyLock::new(|| FailureLog(Default::default()));

impl FailureLog {
    const EVERY: Duration = Duration::from_secs(60);

    /// How many times it was left out since the last line about it, or None if it is left out now too.
    fn note(&self, failure: String, now: Instant) -> Option<u64> {
        let mut known = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((written, skipped)) = known.get_mut(&failure)
            && now.duration_since(*written) < Self::EVERY
        {
            *skipped += 1;
            return None;
        }
        let skipped = known.remove(&failure).map_or(0, |(_, skipped)| skipped);
        known.retain(|_, (written, _)| now.duration_since(*written) < Self::EVERY);
        known.insert(failure, (now, 0));
        Some(skipped)
    }
}

/// Who may receive the HTML entry that carries the bridge token.
///
/// The token used to be written into `index.html`, which any local process could fetch. Now the
/// entry is only served to (a) whoever presents an unused one-time secret, which exists only in
/// this process and in the URL it hands to its own WebView, and (b) requests carrying the session
/// cookie that the one-time link sets. Static assets hold no secrets and stay public.
struct PageAccess {
    session: Zeroizing<String>,
    bootstraps: std::sync::Mutex<Vec<Zeroizing<String>>>,
}

impl PageAccess {
    fn new() -> Self {
        Self {
            session: Zeroizing::new(bosun_crypto::b64u(&bosun_crypto::random_bytes::<32>())),
            bootstraps: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn mint_bootstrap(&self) -> Zeroizing<String> {
        let secret = Zeroizing::new(bosun_crypto::b64u(&bosun_crypto::random_bytes::<32>()));
        let mut pending = self.bootstraps.lock().unwrap_or_else(|e| e.into_inner());
        if pending.len() >= MAX_PENDING_BOOTSTRAPS {
            pending.remove(0);
        }
        pending.push(secret.clone());
        secret
    }

    /// Consumes `candidate` if it is an unused one-time secret. Every pending secret is compared
    /// in constant time so the answer does not reveal how close a guess was.
    fn redeem_bootstrap(&self, candidate: &str) -> bool {
        let mut pending = self.bootstraps.lock().unwrap_or_else(|e| e.into_inner());
        let mut found = None;
        for (index, secret) in pending.iter().enumerate() {
            if constant_time_eq(secret.as_bytes(), candidate.as_bytes()) {
                found = Some(index);
            }
        }
        match found {
            Some(index) => {
                pending.remove(index);
                true
            }
            None => false,
        }
    }

    fn has_session_cookie(&self, req: &ParsedRequest) -> bool {
        req.headers.get("cookie").is_some_and(|raw| {
            raw.split(';').any(|pair| {
                pair.trim()
                    .strip_prefix(SESSION_COOKIE)
                    .and_then(|rest| rest.strip_prefix('='))
                    .is_some_and(|value| constant_time_eq(value.as_bytes(), self.session.as_bytes()))
            })
        })
    }
}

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

/// Takes the folder that the person picked, or nothing when they closed the chooser.
pub type FolderReply = oneshot::Sender<Option<PathBuf>>;

/// Handle to the running local-only shared Web UI host.
#[derive(Clone)]
pub struct DesktopWebHost {
    addr: SocketAddr,
    #[cfg_attr(not(test), allow(dead_code))]
    token: Arc<Zeroizing<String>>,
    page_access: Arc<PageAccess>,
    web_dist: PathBuf,
    folder_requests: Arc<std::sync::Mutex<Option<mpsc::UnboundedReceiver<FolderReply>>>>,
    folder_chooser: Arc<AtomicBool>,
    _shutdown: Arc<std::sync::Mutex<Option<oneshot::Sender<()>>>>,
}

impl DesktopWebHost {
    /// Starts the loopback HTTP + SSE server on `bridge`'s background Tokio runtime.
    pub fn start(bridge: &RuntimeBridge, web_dist: PathBuf) -> Result<Self, std::io::Error> {
        Self::start_with_data(bridge, web_dist, None)
    }

    /// Keeps what the page stores in `data_dir`, or for this run only.
    pub fn start_with_data(
        bridge: &RuntimeBridge,
        web_dist: PathBuf,
        data_dir: Option<PathBuf>,
    ) -> Result<Self, std::io::Error> {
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
        let page_access = Arc::new(PageAccess::new());
        let engine = bridge.engine().clone();
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let (choose_folder, folder_requests) = mpsc::unbounded_channel();
        let folder_chooser = Arc::new(AtomicBool::new(false));

        let voice_models = VoiceModels::new(data_dir.as_deref());
        let mut page_storage = PageStorage::open(data_dir);
        if let Some((account, copies)) = engine.copies_of_earlier_threads() {
            page_storage = page_storage.rename_threads(&account, &copies);
        }

        let addr = bridge.block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let local_addr = listener.local_addr()?;
            let ctx = Arc::new(HostContext {
                addr: local_addr,
                token: Arc::clone(&token),
                page_access: Arc::clone(&page_access),
                web_dist: canonical_dist.clone(),
                engine,
                page_storage,
                voice_models,
                look_now: watch::Sender::new(()),
                stored: broadcast::Sender::new(64),
                choose_folder,
                folder_chooser: Arc::clone(&folder_chooser),
            });
            tokio::spawn(accept_loop(listener, ctx, shutdown_rx));
            Ok::<SocketAddr, std::io::Error>(local_addr)
        })?;

        Ok(Self {
            addr,
            token,
            page_access,
            web_dist: canonical_dist,
            folder_requests: Arc::new(std::sync::Mutex::new(Some(folder_requests))),
            folder_chooser,
            _shutdown: Arc::new(std::sync::Mutex::new(Some(shutdown_tx))),
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.addr.port())
    }

    /// A fresh single-use URL that opens the Web UI. Load it in the app's own WebView (or, for
    /// QA, one browser): the first request consumes it, receives the page with the bridge and a
    /// session cookie for reloads. Fetching `base_url()` without that cookie gets no bridge.
    pub fn mint_bootstrap_url(&self) -> String {
        format!(
            "{}{BOOTSTRAP_PATH_PREFIX}{}",
            self.base_url(),
            self.page_access.mint_bootstrap().as_str()
        )
    }

    /// The page's requests for the system's folder chooser. Pages opened from now on offer it, so take this
    /// only where a window can show one. `None` when it was taken before.
    pub fn folder_requests(&self) -> Option<mpsc::UnboundedReceiver<FolderReply>> {
        let requests = self.folder_requests.lock().unwrap_or_else(|e| e.into_inner()).take()?;
        self.folder_chooser.store(true, Ordering::Release);
        Some(requests)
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
    page_access: Arc<PageAccess>,
    web_dist: PathBuf,
    engine: ClientEngine,
    page_storage: PageStorage,
    voice_models: VoiceModels,
    /// Tells the windows to look now, because one of them did something and waits to see it.
    look_now: watch::Sender<()>,
    /// The messages that the service keeps, by the names that the windows gave them.
    stored: broadcast::Sender<String>,
    choose_folder: mpsc::UnboundedSender<FolderReply>,
    folder_chooser: Arc<AtomicBool>,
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

async fn read_http_request(
    stream: &mut TcpStream,
    token: &str,
) -> Result<Option<ParsedRequest>, &'static str> {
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
    let large_body = (method == "POST" && target == "/api/desktop/action")
        || (method == "PUT" && target.starts_with(VOICE_MODELS_PATH));
    let authenticated_large_body = large_body
        && headers
            .get("x-bosun-desktop-token")
            .is_some_and(|provided| constant_time_eq(provided.as_bytes(), token.as_bytes()));
    let body_limit = if authenticated_large_body {
        MAX_ACTION_BODY_BYTES
    } else {
        MAX_BODY_BYTES
    };
    if content_len > body_limit {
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
    let req = match read_http_request(&mut stream, &ctx.token).await {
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

        if let Some(rest) = path.strip_prefix(VOICE_MODELS_PATH) {
            return answer_voice_models(&mut stream, &req, rest, &ctx).await;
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
                let follows = req.headers.contains_key("x-bosun-follows");
                handle_bridge_action(&mut stream, &req.body, follows, &ctx).await?;
            }
            ("POST", "/api/desktop/page-storage") => match ctx.page_storage.save(&req.body) {
                Ok(saved) => write_json_response(&mut stream, 200, "OK", &json!({ "saved": saved })).await?,
                Err(err) => {
                    tracing::warn!("page storage not saved: {err}");
                    write_json_response(&mut stream, 500, "Internal Server Error", &json!({ "error": "not saved" })).await?;
                }
            },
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

    if let Some(candidate) = path.strip_prefix(BOOTSTRAP_PATH_PREFIX) {
        if req.method != "GET" || !ctx.page_access.redeem_bootstrap(candidate) {
            return write_page_access_denied(&mut stream).await;
        }
        return serve_html_entry(&mut stream, false, &ctx, true).await;
    }

    let page_allowed = ctx.page_access.has_session_cookie(&req);
    serve_static_asset(&mut stream, &path, req.method == "HEAD", &ctx, page_allowed).await
}

/// The speech models that the page downloaded: a list at the path itself, and one file under each hash.
async fn answer_voice_models(
    stream: &mut TcpStream,
    req: &ParsedRequest,
    rest: &str,
    ctx: &HostContext,
) -> Result<(), std::io::Error> {
    let models = &ctx.voice_models;
    let done = match (req.method.as_str(), rest.strip_prefix('/')) {
        ("GET", None) if rest.is_empty() => {
            return write_json_response(stream, 200, "OK", &json!({ "files": models.list() })).await;
        }
        ("GET", Some(name)) => match models.read(name) {
            Ok(bytes) => {
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                stream.write_all(header.as_bytes()).await?;
                stream.write_all(&bytes).await?;
                return stream.flush().await;
            }
            Err(err) => Err(err),
        },
        ("PUT", Some(name)) => models.write(name, &req.body),
        ("DELETE", Some(name)) => models.remove(name),
        _ => {
            return write_json_response(stream, 405, "Method Not Allowed", &json!({ "error": "unsupported voice model request" })).await;
        }
    };
    match done {
        Ok(()) => write_json_response(stream, 200, "OK", &json!({ "ok": true })).await,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            write_json_response(stream, 404, "Not Found", &json!({ "error": "no such model" })).await
        }
        Err(err) => {
            tracing::warn!("voice model request failed: {err}");
            write_json_response(stream, 500, "Internal Server Error", &json!({ "error": "not saved" })).await
        }
    }
}

/// Answer for an HTML entry request that is neither a valid one-time link nor from the app's own
/// WebView. It carries no bridge, no token and no hint about why it was refused.
async fn write_page_access_denied(stream: &mut TcpStream) -> Result<(), std::io::Error> {
    let body = "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>Bosun</title></head><body><p>这个页面只能在 Bosun 桌面应用里打开。请回到 Bosun，或重新启动它。</p></body></html>";
    let header = format!(
        "HTTP/1.1 403 Forbidden\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\nX-Frame-Options: DENY\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.flush().await
}

/// Serves `index.html` with the bridge injected. `opening` is the answer to a one-time link: it
/// also sets the session cookie and rewrites the address bar to `/` before the app boots, so the
/// spent secret is not left in the URL and a reload goes through the cookie.
async fn serve_html_entry(
    stream: &mut TcpStream,
    head_only: bool,
    ctx: &HostContext,
    opening: bool,
) -> Result<(), std::io::Error> {
    let Ok(canonical) = std::fs::canonicalize(ctx.web_dist.join("index.html")) else {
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
    let nonce = bosun_crypto::b64u(&bosun_crypto::random_bytes::<16>());
    let bridge_json = serde_json::to_string(&json!({
        "baseUrl": expected_origin(ctx.addr),
        "token": ctx.token.as_str(),
        "client": "bosun-desktop",
        "artifactExternalBrowser": true,
        // The page only uses the account setting actions when the host says that it has them.
        "accountSettings": true,
        // Without this the page says that the app cannot invite machines.
        "machineInvites": true,
        "nativeHistory": true,
        "editors": true,
        "storage": true,
        "directMessages": true,
        // Only macOS has a way to do it.
        "keepAwake": cfg!(target_os = "macos"),
        "uninstall": has_local_service(),
        "websitePublishing": true,
        "cloudMachines": true,
        "folderChooser": ctx.folder_chooser.load(Ordering::Acquire),
        "version": env!("CARGO_PKG_VERSION"),
        "build": bundle_build(),
    }))
    .unwrap_or_else(|_| "{}".to_owned());
    let tidy_url = if opening {
        "try{history.replaceState(null,\"\",\"/\")}catch(e){}"
    } else {
        ""
    };
    let inject = format!(
        "<script nonce=\"{nonce}\">{tidy_url}window.__BOSUN_DESKTOP_BRIDGE__=Object.freeze({bridge_json});{}</script>",
        ctx.page_storage.script()
    );
    let html = String::from_utf8_lossy(&bytes);
    // An inline classic script in <head> runs before the app's deferred module scripts, so the
    // router never sees the one-time path.
    let patched = if let Some(idx) = html.find("</head>") {
        format!("{}{inject}{}", &html[..idx], &html[idx..])
    } else {
        format!("{inject}{html}")
    };
    let body = patched.into_bytes();
    let csp = format!(
        "default-src 'self'; script-src 'self' 'nonce-{nonce}' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' {VOICE_MODEL_SOURCE}; frame-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
    );
    let set_cookie = if opening {
        // Session cookie (no Max-Age): WebKit keeps it in memory for this run and does not write
        // it to the on-disk cookie store, and the value changes on every launch.
        format!(
            "Set-Cookie: {SESSION_COOKIE}={}; Path=/; HttpOnly; SameSite=Strict\r\n",
            ctx.page_access.session.as_str()
        )
    } else {
        String::new()
    };
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{set_cookie}Content-Security-Policy: {csp}\r\nX-Frame-Options: DENY\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    if !head_only {
        stream.write_all(&body).await?;
    }
    stream.flush().await
}

fn artifact_previews<'a>(
    ctx: &HostContext,
    threads: impl Iterator<Item = &'a bosun_client_core::ThreadDetailView>,
) -> HashMap<String, String> {
    let mut previews = HashMap::new();
    for item in threads.flat_map(|detail| &detail.timeline) {
        if let bosun_client_core::TimelineItemView::ArtifactCard { artifact_id, .. } = item
            && let Some(html) = ctx.engine.artifact_preview_html(artifact_id)
        {
            previews.insert(artifact_id.clone(), html);
        }
    }
    previews
}

fn build_bridge_snapshot(ctx: &HostContext) -> Value {
    let state = ctx.engine.state();
    let thread_details = ctx.engine.all_thread_details();
    let artifact_previews = artifact_previews(ctx, thread_details.values());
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

/// Changes come at most this often. The first one after a pause goes out at once.
const LOOK_INTERVAL: Duration = Duration::from_millis(25);

/// What one window has, so it only gets what changed.
#[derive(Default)]
struct WindowView {
    threads: ShownThreads,
    state: Map<String, Value>,
    devices: Value,
    previews: HashMap<String, String>,
    is_open: bool,
}

/// The changes since `view`. The first message has everything and `full`.
fn next_window_message(ctx: &HostContext, view: &mut WindowView) -> String {
    let (look, state, threads) = ctx.engine.look(&mut view.threads);
    let state = match serde_json::to_value(&state) {
        Ok(Value::Object(state)) => state,
        _ => Map::new(),
    };
    let changed: Map<String, Value> = state
        .iter()
        .filter(|(key, value)| view.state.get(*key) != Some(value))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let gone: Vec<&String> = view.state.keys().filter(|key| !state.contains_key(*key)).collect();
    let mut message = json!({
        "look": look,
        "state": changed,
        "stateGone": gone,
        "threadDetails": threads.changed,
        "threadsGone": threads.removed,
    });
    let devices = Value::from(ctx.engine.verified_devices());
    if devices != view.devices {
        message["devices"] = devices.clone();
        view.devices = devices;
    }
    let mut previews = artifact_previews(ctx, view.threads.threads());
    previews.retain(|id, html| view.previews.get(id) != Some(html));
    message["artifactPreviews"] = json!(previews);
    view.previews.extend(previews);
    if !std::mem::replace(&mut view.is_open, true) {
        message["full"] = json!(true);
        message["buildInfo"] = json!({
            "client": "bosun-desktop",
            "webDistDir": ctx.web_dist.display().to_string(),
        });
    }
    view.state = state;
    let mut chunk = format!("event: state\ndata: {message}\n\n");
    push_out(&mut chunk);
    chunk
}

/// WebKit keeps the end of a large piece, about 70 KB of it, until more comes. A comment after it is
/// what waits there instead.
fn push_out(chunk: &mut String) {
    const LARGE: usize = 32 * 1024;
    const HELD_BACK: usize = 128 * 1024;
    if chunk.len() > LARGE {
        chunk.push(':');
        chunk.extend(std::iter::repeat_n(' ', HELD_BACK));
        chunk.push_str("\n\n");
    }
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

    let mut watch_rx = ctx.engine.subscribe_watch();
    let mut direct = ctx.engine.subscribe_direct();
    let mut look_now = ctx.look_now.subscribe();
    let mut stored = ctx.stored.subscribe();
    let mut view = WindowView::default();
    stream.write_all(next_window_message(ctx, &mut view).as_bytes()).await?;
    stream.flush().await?;

    let mut keepalive = tokio::time::interval(Duration::from_secs(15));
    keepalive.tick().await;

    let mut looked_at = tokio::time::Instant::now();
    let mut is_stale = false;
    loop {
        // More may come until then, and an answer to an action does not wait for it.
        let look = tokio::select! {
            asked = look_now.changed() => {
                if asked.is_err() {
                    break;
                }
                true
            }
            changed = watch_rx.changed(), if !is_stale => {
                if changed.is_err() {
                    break;
                }
                is_stale = true;
                false
            }
            _ = tokio::time::sleep_until(looked_at + LOOK_INTERVAL), if is_stale => true,
            event = direct.recv() => {
                let Some(chunk) = direct_message(event, &mut direct) else {
                    break;
                };
                if stream.write_all(chunk.as_bytes()).await.is_err() || stream.flush().await.is_err() {
                    break;
                }
                false
            }
            // The answer to the action says it too, only later, so one that was missed does no harm.
            Ok(send_id) = stored.recv() => {
                let chunk = format!("event: stored\ndata: {}\n\n", json!({ "stored": send_id }));
                if stream.write_all(chunk.as_bytes()).await.is_err() || stream.flush().await.is_err() {
                    break;
                }
                false
            }
            _ = keepalive.tick() => {
                if stream.write_all(b": keepalive\n\n").await.is_err() {
                    break;
                }
                let _ = stream.flush().await;
                false
            }
        };
        if !look {
            continue;
        }
        is_stale = false;
        looked_at = tokio::time::Instant::now();
        let _ = watch_rx.borrow_and_update();
        let chunk = next_window_message(ctx, &mut view);
        if stream.write_all(chunk.as_bytes()).await.is_err() || stream.flush().await.is_err() {
            break;
        }
    }
    Ok(())
}

/// Every live message that waits, in one piece. A window that is too far behind loses some, and its
/// terminals notice the gap.
fn direct_message(
    first: Result<DirectEvent, broadcast::error::RecvError>,
    waiting: &mut broadcast::Receiver<DirectEvent>,
) -> Option<String> {
    let mut events = match first {
        Ok(event) => vec![event],
        Err(broadcast::error::RecvError::Lagged(_)) => Vec::new(),
        Err(broadcast::error::RecvError::Closed) => return None,
    };
    while events.len() < 64
        && let Ok(event) = waiting.try_recv()
    {
        events.push(event);
    }
    let mut chunk = format!("event: direct\ndata: {}\n\n", json!({ "direct": events }));
    push_out(&mut chunk);
    Some(chunk)
}

#[derive(Deserialize)]
#[serde(tag = "step", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum PublishStep {
    Status,
    SaveKey { key: String },
    DeleteKey,
    Preview { thread_id: String, artifact_id: String, version: u64 },
    Publish { thread_id: String, artifact_id: String, version: u64, digest: String },
    /// How far the publish that runs now is.
    Progress,
    /// The person looked at here.now: there is no site.
    ClearUnknown { digest: String },
    /// Takes down a site in the account of Bosun.
    Withdraw { digest: String },
}

impl std::fmt::Debug for PublishStep {
    /// Without the key.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PublishStep")
    }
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
    /// Stores a file as soon as it is added to a message, which then names it without its content.
    UploadAttachment {
        #[serde(rename = "threadId")]
        thread_id: String,
        attachment: BridgeAttachment,
    },
    SendMessage {
        #[serde(rename = "threadId")]
        thread_id: String,
        /// The window hears of it by this name when the service keeps the message.
        #[serde(default, rename = "sendId")]
        send_id: Option<String>,
        text: String,
        #[serde(default)]
        attachments: Vec<BridgeAttachment>,
        /// The follow-up question that it answers. Such a message has no attachments.
        #[serde(default)]
        answers: Option<serde_json::Value>,
    },
    Steer {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(default, rename = "sendId")]
        send_id: Option<String>,
        text: String,
        #[serde(default)]
        attachments: Vec<BridgeAttachment>,
        #[serde(default)]
        answers: Option<serde_json::Value>,
    },
    QueueMessage {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(default, rename = "sendId")]
        send_id: Option<String>,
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
    /// Sends a queued message into the turn that is running.
    PromoteQueued {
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
        value: BridgeSecret,
        /// `use` | `runtime_login` | `file`. Absent lets the engine pick the least exposing
        /// delivery the request offers; an unknown string is refused, never replaced.
        #[serde(default)]
        delivery: Option<String>,
    },
    DeclineSecret {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    DeleteSecret {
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
        #[serde(default)]
        question: Option<String>,
    },
    CancelSubtask {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "subtaskId")]
        subtask_id: String,
    },
    DecideIncomingTask {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        accept: bool,
        #[serde(default)]
        remember: bool,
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
        base: Option<String>,
        worktree: Option<String>,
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
        successor: Option<SuccessorRequest>,
        brief: Option<Value>,
        ticket: Option<String>,
        #[serde(default)]
        tickets: Vec<Value>,
    },
    MoveThread {
        #[serde(rename = "threadId")]
        thread_id: String,
        to: String,
        phase: ThreadMovePhase,
    },
    SetThreadTitle {
        #[serde(rename = "threadId")]
        thread_id: String,
        title: String,
    },
    SetThreadMovedTo {
        #[serde(rename = "threadId")]
        thread_id: String,
        to: String,
    },
    ChangeTask {
        #[serde(rename = "threadId")]
        thread_id: String,
        change: TaskChange,
    },
    /// Live messages for machines, in this order.
    SendDirect {
        messages: Vec<DirectRequest>,
    },
    SetProjectContext {
        #[serde(rename = "threadId")]
        thread_id: String,
        context: Value,
    },
    #[serde(rename = "githubCommand")]
    GitHubCommand {
        #[serde(rename = "threadId")]
        thread_id: String,
        command: Value,
    },
    ReadWorkspace {
        #[serde(rename = "threadId")]
        thread_id: String,
        path: Option<String>,
        base: Option<String>,
    },
    ReadProjectFile {
        #[serde(rename = "threadId")]
        thread_id: String,
        path: String,
        list: bool,
        #[serde(default)]
        whole: bool,
    },
    ReadAttachment {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "itemId")]
        item_id: String,
        #[serde(rename = "attachmentId")]
        attachment_id: String,
    },
    /// Puts a file of a message into the downloads of this computer.
    SaveFile {
        name: String,
        data: String,
    },
    BrowseFolders {
        #[serde(rename = "machineId")]
        machine_id: String,
        folder: Option<String>,
        child: Option<u32>,
    },
    AddFolder {
        #[serde(rename = "machineId")]
        machine_id: String,
        folder: String,
    },
    AddDiscovered {
        #[serde(rename = "machineId")]
        machine_id: String,
        candidate: String,
    },
    CloneProject {
        #[serde(rename = "machineId")]
        machine_id: String,
        folder: String,
        remote: String,
        name: String,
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
        #[serde(default, rename = "pauseId")]
        pause_id: Option<String>,
    },
    SetRuntimeEnabled {
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "runtimeId")]
        runtime_id: String,
        enabled: bool,
    },
    ChangeMachine {
        #[serde(rename = "machineId")]
        machine_id: String,
        command: Value,
    },
    RemoveDevice {
        device: String,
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
    LoadArtifactPreview {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "artifactId")]
        artifact_id: String,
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
    AuthProviders {
        #[serde(rename = "serviceUrl")]
        service_url: String,
    },
    #[serde(rename = "startOAuthSignIn")]
    StartOAuthSignIn {
        #[serde(rename = "serviceUrl")]
        service_url: String,
        provider: String,
    },
    #[serde(rename = "pollOAuthSignIn")]
    PollOAuthSignIn,
    LoginMethods {
        operation: String,
        body: Option<Value>,
    },
    CloudMachines {
        operation: String,
        agent: Option<String>,
    },
    #[serde(rename = "reopenOAuthSignIn")]
    ReopenOAuthSignIn,
    #[serde(rename = "cancelOAuthSignIn")]
    CancelOAuthSignIn,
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
    CheckDeviceSponsors,
    SwitchLocalMachineAccount,
    CreateMachineInvite,
    PollMachineInvite {
        id: String,
        seen: Option<String>,
    },
    AnswerMachineInvite {
        id: String,
        machine: Option<String>,
        accept: bool,
    },
    CancelMachineInvite {
        id: String,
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
    StartLocalUse,
    LeaveAccountForLocalUse,
    UnlockEarlierSignIn,
    FinishAgentSetup,
    ForgetPendingAccount,
    ReconcileLocalMachine,
    UpdateLocalMachine,
    DeclineLocalMachine,
    SignOut,
    DeleteAccountCopies,
    ResumeLimit(bosun_client_core::LimitResume),
    ForkThread(bosun_client_core::ThreadFork),
    SettleFork(bosun_client_core::ForkSettlement),
    MoveSubtask {
        command: bosun_client_core::SubtaskMove,
    },
    SetUsageLimitChoice {
        #[serde(default, rename = "onLimit")]
        on_limit: Option<String>,
        #[serde(default)]
        subtasks: Option<bool>,
    },
    SetWebsiteChoice {
        #[serde(default)]
        auto: Option<bool>,
        /// An empty key removes it.
        #[serde(default)]
        key: Option<String>,
    },
    ReplaceMachines {
        changes: bosun_client_core::Replacements,
    },
    TestStorage {
        #[serde(default)]
        draft: Option<bosun_client_core::S3Draft>,
        #[serde(rename = "rotateOnly")]
        rotate_only: bool,
    },
    SaveStorage {
        draft: bosun_client_core::S3Draft,
        #[serde(rename = "rotateOnly")]
        rotate_only: bool,
    },
    SwitchStorage {
        enabled: bool,
    },
    DeleteStorage,
    AnswerAccountSwitch {
        accept: bool,
    },
    AccountSetting {
        #[serde(rename = "accountId")]
        account_id: String,
        key: String,
    },
    ReplaceAccountSetting {
        #[serde(rename = "accountId")]
        account_id: String,
        key: String,
        previous: Value,
        value: Value,
    },
    NativeHistory,
    SetNativeHistory {
        #[serde(rename = "accountId")]
        account_id: String,
        device: String,
        enabled: bool,
    },
    /// Whether this computer stays awake while an agent works on it. The page keeps the choice.
    SetKeepAwake {
        on: bool,
    },
    /// 发布网站. The key goes in once and never comes back out.
    WebsitePublish {
        #[serde(flatten)]
        step: PublishStep,
    },
    /// Shows the system's folder chooser and adds the picked folder to this computer.
    ChooseLocalFolder {
        #[serde(rename = "machineId")]
        machine_id: String,
    },
    /// Removes the background service, shows the app in Finder and quits.
    Uninstall,
    /// The editors on this computer, and the daemon that opens files in them.
    Editors,
    OpenLocally {
        request: LocalOpenRequest,
    },
    OpenRemoteEditor {
        url: String,
    },
    SaveCustomEditor {
        command: Vec<String>,
    },
}

/// A secret value as it arrives on the bridge. It is never printed: `Debug` is redacted, and a
/// value of the wrong JSON type is refused without being echoed into the error body.
struct BridgeSecret(Zeroizing<String>);

impl std::fmt::Debug for BridgeSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

impl<'de> Deserialize<'de> for BridgeSecret {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer)
            .map(|value| Self(Zeroizing::new(value)))
            .map_err(|_| serde::de::Error::custom("secret value must be a string"))
    }
}

/// Reads the `delivery` of a `provideSecret` action. Fail closed: an unknown delivery is an error
/// (HTTP 400), never coerced into another way of handing the secret to the runtime.
fn parse_secret_delivery(raw: Option<&str>) -> Result<Option<SecretDelivery>, String> {
    match raw {
        None => Ok(None),
        Some(raw) => SecretDelivery::from_wire(raw)
            .map(Some)
            .ok_or_else(|| "unsupported secret delivery (expected use, runtime_login or file)".to_owned()),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeAttachment {
    id: String,
    name: String,
    mime: String,
    bytes: usize,
    /// The file content, base64url without padding. Absent for metadata-only entries, which the
    /// engine refuses in Live mode instead of sending a message without its file.
    #[serde(default)]
    data: Option<String>,
}

const fn default_true() -> bool {
    true
}

fn to_pending_attachments(items: Vec<BridgeAttachment>) -> Result<Vec<PendingAttachment>, String> {
    items
        .into_iter()
        .map(|a| {
            let bytes = match a.data {
                Some(encoded) => {
                    let decoded = bosun_crypto::from_b64u(&encoded)
                        .map_err(|_| format!("attachment '{}' is not valid base64url", a.name))?;
                    if decoded.len() != a.bytes {
                        return Err(format!(
                            "attachment '{}' declares {} bytes but carries {}",
                            a.name,
                            a.bytes,
                            decoded.len()
                        ));
                    }
                    Some(decoded)
                }
                None => None,
            };
            Ok(PendingAttachment {
                id: a.id,
                filename: a.name,
                mime_type: a.mime,
                byte_len: a.bytes,
                preview: None,
                bytes,
            })
        })
        .collect()
}

fn downloads_dir() -> std::io::Result<PathBuf> {
    std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join("Downloads"))
        .ok_or_else(|| std::io::Error::other("no home folder"))
}

/// Writes a new file into `dir`. The name can come from another device, so only its last part
/// counts, and a file that is already there stays: the new one gets a number.
fn save_new_file(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = last.chars().filter(|c| !c.is_control() && *c != ':').collect();
    let clean = clean.trim().trim_start_matches('.');
    let clean = if clean.is_empty() { "file" } else { clean };
    let (stem, extension) = match clean.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (clean, String::new()),
    };
    std::fs::create_dir_all(dir)?;
    for copy in 0..1000 {
        let number = if copy == 0 { String::new() } else { format!(" ({copy})") };
        let path = dir.join(format!("{stem}{number}{extension}"));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                std::io::Write::write_all(&mut file, bytes)?;
                return Ok(path);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(err),
        }
    }
    Err(std::io::Error::other("too many files with this name"))
}

async fn write_invalid_attachment(
    stream: &mut TcpStream,
    reason: &str,
) -> Result<(), std::io::Error> {
    write_json_response(
        stream,
        400,
        "Bad Request",
        &json!({ "ok": false, "error": format!("invalid attachment: {reason}") }),
    )
    .await
}

fn try_parse_runtime_id(raw: &str) -> Option<RuntimeId> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude code" => Some(RuntimeId::Claude),
        "codex" => Some(RuntimeId::Codex),
        "agy" | "antigravity" => Some(RuntimeId::Agy),
        name => RuntimeId::ALL.into_iter().find(|runtime| runtime.as_str() == name),
    }
}

async fn write_unsupported_runtime(
    stream: &mut TcpStream,
    raw: &str,
) -> Result<(), std::io::Error> {
    write_json_response(
        stream,
        400,
        "Bad Request",
        &json!({ "ok": false, "error": format!("unsupported runtimeId: {raw}") }),
    )
    .await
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
    /// Everything, for a window that is not following the changes.
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<Value>,
    /// The window sees the outcome in any later look at the changes.
    #[serde(skip_serializing_if = "Option::is_none")]
    look: Option<u64>,
}

async fn handle_bridge_action(
    stream: &mut TcpStream,
    body: &[u8],
    follows: bool,
    ctx: &HostContext,
) -> Result<(), std::io::Error> {
    let mut parsed: DesktopBridgeAction = match serde_json::from_slice(body) {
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

    let send_id = match &mut parsed {
        DesktopBridgeAction::SendMessage { send_id, .. }
        | DesktopBridgeAction::Steer { send_id, .. }
        | DesktopBridgeAction::QueueMessage { send_id, .. } => send_id.take(),
        _ => None,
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
        DesktopBridgeAction::UploadAttachment { thread_id, attachment } => {
            match to_pending_attachments(vec![attachment]) {
                Ok(mut attachments) => ClientAction::UploadAttachment { thread_id, attachment: attachments.remove(0) },
                Err(reason) => return write_invalid_attachment(stream, &reason).await,
            }
        }
        DesktopBridgeAction::SendMessage { thread_id, text, answers: Some(answers), .. } => {
            ClientAction::SendReply { thread_id, text, answers, steer: false }
        }
        DesktopBridgeAction::Steer { thread_id, text, answers: Some(answers), .. } => {
            ClientAction::SendReply { thread_id, text, answers, steer: true }
        }
        DesktopBridgeAction::SendMessage {
            thread_id,
            text,
            attachments,
            answers: None,
            ..
        } => match to_pending_attachments(attachments) {
            Ok(attachments) => ClientAction::SendMessage {
                thread_id,
                text,
                attachments,
            },
            Err(reason) => return write_invalid_attachment(stream, &reason).await,
        },
        DesktopBridgeAction::Steer {
            thread_id,
            text,
            attachments,
            answers: None,
            ..
        } => match to_pending_attachments(attachments) {
            Ok(attachments) => ClientAction::SteerMessage {
                thread_id,
                text,
                attachments,
            },
            Err(reason) => return write_invalid_attachment(stream, &reason).await,
        },
        DesktopBridgeAction::QueueMessage {
            thread_id,
            text,
            attachments,
            ..
        } => match to_pending_attachments(attachments) {
            Ok(attachments) => ClientAction::QueueMessage {
                thread_id,
                text,
                attachments,
            },
            Err(reason) => return write_invalid_attachment(stream, &reason).await,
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
        DesktopBridgeAction::PromoteQueued { thread_id, queued_id } => ClientAction::PromoteQueued { thread_id, queued_id },
        DesktopBridgeAction::Interrupt { thread_id } => ClientAction::InterruptRun { thread_id },
        DesktopBridgeAction::Approve {
            thread_id,
            request_id,
            decision,
            feedback,
        } => {
            // Fail closed: an unrecognised decision must never be coerced into an approval.
            let parsed_dec = match decision.as_str() {
                "approve_once" | "allow_once" => ApprovalDecision::AllowOnce,
                "approve_session" | "allow_for_session" => ApprovalDecision::AllowForSession,
                "approve_project" => ApprovalDecision::AllowForProject,
                "approve_machine" => ApprovalDecision::AllowForMachine,
                "decline" | "deny" => ApprovalDecision::Deny,
                "cancel" => ApprovalDecision::StopTurn,
                other => {
                    write_json_response(
                        stream,
                        400,
                        "Bad Request",
                        &json!({ "ok": false, "error": format!("unsupported approval decision: {other}") }),
                    )
                    .await?;
                    return Ok(());
                }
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
            delivery,
        } => match parse_secret_delivery(delivery.as_deref()) {
            Ok(delivery) => ClientAction::SubmitSecret {
                thread_id,
                request_id,
                value: value.0,
                delivery,
            },
            Err(reason) => {
                // `value` is dropped (and zeroized) here; the body names only the delivery rule.
                write_json_response(
                    stream,
                    400,
                    "Bad Request",
                    &json!({ "ok": false, "error": reason }),
                )
                .await?;
                return Ok(());
            }
        },
        DesktopBridgeAction::DeclineSecret {
            thread_id,
            request_id,
        } => ClientAction::DeclineSecret {
            thread_id,
            request_id,
        },
        DesktopBridgeAction::DeleteSecret { thread_id, request_id } => ClientAction::DeleteSecret { thread_id, request_id },
        DesktopBridgeAction::SetWorkspaceCleanup { machine_id, after } => {
            ClientAction::SetWorkspaceCleanup { machine_id, after }
        }
        DesktopBridgeAction::ReplySubtask {
            thread_id,
            subtask_id,
            text,
            question,
        } => ClientAction::ReplySubtask {
            thread_id,
            subtask_id,
            text,
            question,
        },
        DesktopBridgeAction::CancelSubtask {
            thread_id,
            subtask_id,
        } => ClientAction::CancelSubtask {
            thread_id,
            subtask_id,
        },
        DesktopBridgeAction::DecideIncomingTask {
            thread_id,
            request_id,
            accept,
            remember,
        } => ClientAction::DecideIncomingTask {
            thread_id,
            request_id,
            accept,
            remember,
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
            base,
            worktree,
            runtime_id,
            model,
            permission_mode,
            text,
            effort,
            role,
            home,
            title,
            successor,
            brief,
            ticket,
            tickets,
        } => {
            let Some(rt) = try_parse_runtime_id(&runtime_id) else {
                write_unsupported_runtime(stream, &runtime_id).await?;
                return Ok(());
            };
            ClientAction::CreateThread(CreateThreadRequest {
                machine_id,
                project_id,
                workspace_mode: parse_workspace_mode(&workspace_mode),
                base,
                worktree,
                runtime: rt,
                model,
                permission_mode: permission_mode.unwrap_or(PermissionMode::AutoEdit),
                title,
                initial_prompt: Some(text),
                effort,
                role,
                home,
                successor,
                brief,
                ticket,
                tickets,
            })
        }
        DesktopBridgeAction::MoveThread {
            thread_id,
            to,
            phase,
        } => ClientAction::MoveThread {
            thread_id,
            to,
            phase,
        },
        DesktopBridgeAction::SetThreadTitle { thread_id, title } => {
            ClientAction::SetThreadTitle { thread_id, title }
        }
        DesktopBridgeAction::SetThreadMovedTo { thread_id, to } => {
            ClientAction::SetThreadMovedTo { thread_id, to }
        }
        DesktopBridgeAction::ChangeTask { thread_id, change } => {
            ClientAction::ChangeTask { thread_id, change }
        }
        DesktopBridgeAction::SetProjectContext { thread_id, context } => {
            ClientAction::SetProjectContext { thread_id, context }
        }
        DesktopBridgeAction::GitHubCommand { thread_id, command } => {
            ClientAction::GitHubCommand { thread_id, command }
        }
        DesktopBridgeAction::ReadWorkspace { thread_id, path, base } => {
            ClientAction::ReadWorkspace { thread_id, path, base }
        }
        DesktopBridgeAction::ReadProjectFile { thread_id, path, list, whole } => {
            ClientAction::ReadProjectFile { thread_id, path, list, whole }
        }
        DesktopBridgeAction::ReadAttachment { thread_id, item_id, attachment_id } => {
            ClientAction::ReadAttachment { thread_id, item_id, attachment_id }
        }
        DesktopBridgeAction::SaveFile { name, data } => {
            let saved = bosun_crypto::from_b64u(&data)
                .map_err(std::io::Error::other)
                .and_then(|bytes| save_new_file(&downloads_dir()?, &name, &bytes));
            return match saved {
                Ok(_) => write_json_response(stream, 200, "OK", &json!({ "ok": true })).await,
                Err(err) => {
                    tracing::warn!("file not saved: {err}");
                    write_json_response(
                        stream,
                        500,
                        "Internal Server Error",
                        &json!({ "ok": false, "error": "file not saved", "code": "save_failed" }),
                    )
                    .await
                }
            };
        }
        DesktopBridgeAction::BrowseFolders {
            machine_id,
            folder,
            child,
        } => ClientAction::Directory {
            machine_id,
            action: DirectoryAction::Browse { folder, child },
        },
        DesktopBridgeAction::AddFolder { machine_id, folder } => ClientAction::Directory {
            machine_id,
            action: DirectoryAction::Register { folder },
        },
        DesktopBridgeAction::AddDiscovered {
            machine_id,
            candidate,
        } => ClientAction::Directory {
            machine_id,
            action: DirectoryAction::RegisterDiscovered { candidate },
        },
        DesktopBridgeAction::CloneProject {
            machine_id,
            folder,
            remote,
            name,
        } => ClientAction::Directory {
            machine_id,
            action: DirectoryAction::Clone {
                folder,
                remote,
                name,
            },
        },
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
            pause_id,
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
                pause_id,
            }
        }
        DesktopBridgeAction::SetRuntimeEnabled {
            machine_id,
            runtime_id,
            enabled,
        } => {
            let Some(runtime) = try_parse_runtime_id(&runtime_id) else {
                write_unsupported_runtime(stream, &runtime_id).await?;
                return Ok(());
            };
            ClientAction::SetRuntimeEnabled {
                machine_id,
                runtime,
                enabled,
            }
        }
        DesktopBridgeAction::ChangeMachine { machine_id, command } => {
            ClientAction::ChangeMachine { machine_id, command }
        }
        DesktopBridgeAction::RemoveDevice { device } => ClientAction::RemoveDevice { device_id: device },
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
        DesktopBridgeAction::LoadArtifactPreview {
            thread_id,
            artifact_id,
        } => ClientAction::LoadArtifactPreview {
            thread_id,
            artifact_id,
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
        DesktopBridgeAction::AuthProviders { service_url } => {
            ClientAction::FetchAuthProviders { service_url }
        }
        DesktopBridgeAction::StartOAuthSignIn {
            service_url,
            provider,
        } => ClientAction::StartOAuthSignIn {
            service_url,
            provider,
        },
        DesktopBridgeAction::PollOAuthSignIn => ClientAction::PollOAuthSignIn,
        DesktopBridgeAction::CloudMachines { operation, agent } => ClientAction::CloudMachines { operation, agent },
        DesktopBridgeAction::LoginMethods { operation, body } => ClientAction::LoginMethods { operation, body },
        DesktopBridgeAction::ReopenOAuthSignIn => ClientAction::ReopenOAuthSignIn,
        DesktopBridgeAction::CancelOAuthSignIn => ClientAction::CancelOAuthSignIn,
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
        DesktopBridgeAction::CheckDeviceSponsors => ClientAction::CheckDeviceSponsors,
        DesktopBridgeAction::SwitchLocalMachineAccount => ClientAction::SwitchLocalMachineAccount,
        DesktopBridgeAction::CreateMachineInvite => ClientAction::CreateMachineInvite,
        DesktopBridgeAction::PollMachineInvite { id, seen } => {
            ClientAction::PollMachineInvite { id, seen }
        }
        DesktopBridgeAction::AnswerMachineInvite {
            id,
            machine,
            accept,
        } => ClientAction::AnswerMachineInvite {
            id,
            machine,
            accept,
        },
        DesktopBridgeAction::CancelMachineInvite { id } => {
            ClientAction::CancelMachineInvite { id }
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
        DesktopBridgeAction::StartLocalUse => ClientAction::StartLocalUse,
        DesktopBridgeAction::LeaveAccountForLocalUse => ClientAction::LeaveAccountForLocalUse,
        DesktopBridgeAction::UnlockEarlierSignIn => ClientAction::UnlockEarlierSignIn,
        DesktopBridgeAction::SetUsageLimitChoice { on_limit, subtasks } => ClientAction::SetUsageLimitChoice { on_limit, subtasks },
        DesktopBridgeAction::SetWebsiteChoice { auto, key } => ClientAction::SetWebsiteChoice { auto, key },
        DesktopBridgeAction::ReplaceMachines { changes } => ClientAction::ReplaceMachines(changes),
        DesktopBridgeAction::TestStorage { draft, rotate_only } => ClientAction::TestStorage { draft, rotate_only },
        DesktopBridgeAction::SaveStorage { draft, rotate_only } => ClientAction::SaveStorage { draft, rotate_only },
        DesktopBridgeAction::SwitchStorage { enabled } => ClientAction::SwitchStorage { enabled },
        DesktopBridgeAction::DeleteStorage => ClientAction::DeleteStorage,
        DesktopBridgeAction::ResumeLimit(resume) => ClientAction::ResumeLimit(resume),
        DesktopBridgeAction::ForkThread(fork) => ClientAction::ForkThread(fork),
        DesktopBridgeAction::SettleFork(settlement) => ClientAction::SettleFork(settlement),
        DesktopBridgeAction::MoveSubtask { command } => ClientAction::MoveSubtask(command),
        DesktopBridgeAction::AnswerAccountSwitch { accept } => ClientAction::AnswerAccountSwitch { accept },
        DesktopBridgeAction::DeleteAccountCopies => ClientAction::DeleteAccountCopies,
        DesktopBridgeAction::FinishAgentSetup => ClientAction::FinishAgentSetup,
        DesktopBridgeAction::ForgetPendingAccount => ClientAction::ForgetPendingAccount,
        DesktopBridgeAction::ReconcileLocalMachine => ClientAction::ReconcileLocalMachine,
        DesktopBridgeAction::UpdateLocalMachine => ClientAction::UpdateLocalMachine,
        DesktopBridgeAction::DeclineLocalMachine => ClientAction::DeclineLocalMachine,
        DesktopBridgeAction::SignOut => ClientAction::SignOut,
        DesktopBridgeAction::AccountSetting { account_id, key } => {
            let outcome = ctx
                .engine
                .account_setting(&account_id, &key)
                .map(|value| json!({ "kind": "accountSetting", "value": value }));
            return write_account_setting_outcome(stream, outcome).await;
        }
        DesktopBridgeAction::ReplaceAccountSetting {
            account_id,
            key,
            previous,
            value,
        } => {
            let outcome = ctx
                .engine
                .replace_account_setting(&account_id, &key, &previous, value)
                .map(|replaced| json!({ "kind": "accountSettingReplaced", "replaced": replaced }));
            return write_account_setting_outcome(stream, outcome).await;
        }
        DesktopBridgeAction::SendDirect { messages } => {
            let undelivered = ctx.engine.send_direct(messages).await;
            let answer = json!({ "ok": true, "outcome": { "kind": "directSent", "undelivered": undelivered } });
            return write_json_response(stream, 200, "OK", &answer).await;
        }
        DesktopBridgeAction::NativeHistory => return write_native_history(stream, None).await,
        DesktopBridgeAction::SetNativeHistory { account_id, device, enabled } => {
            return write_native_history(stream, Some((account_id, device, enabled))).await;
        }
        DesktopBridgeAction::SetKeepAwake { on } => {
            let kept = ctx.engine.set_keep_awake_when_running(on);
            let outcome = json!({ "kind": "keepAwake", "failed": kept.is_err() });
            return write_json_response(stream, 200, "OK", &json!({ "ok": true, "outcome": outcome })).await;
        }
        DesktopBridgeAction::WebsitePublish { step } => return website_publish(stream, ctx, step).await,
        DesktopBridgeAction::ChooseLocalFolder { machine_id } => {
            return choose_local_folder(stream, ctx, &machine_id).await;
        }
        DesktopBridgeAction::Uninstall => {
            return write_editor_outcome(stream, || {
                let app = remove_local_service()?;
                if let Err(err) = std::process::Command::new("/usr/bin/open").arg("-R").arg(&app).status() {
                    tracing::warn!("the app was not shown in Finder: {err}");
                }
                crate::quit::ask();
                Ok(Value::Null)
            })
            .await;
        }
        DesktopBridgeAction::Editors => {
            return write_editor_outcome(stream, || Ok(json!({ "kind": "editors", "host": discover_editors() }))).await;
        }
        DesktopBridgeAction::OpenLocally { request } => {
            return write_editor_outcome(stream, move || open_via_local_daemon(&request).map(|()| Value::Null)).await;
        }
        DesktopBridgeAction::OpenRemoteEditor { url } => {
            return write_editor_outcome(stream, move || open_remote_editor(&url).map(|()| Value::Null)).await;
        }
        DesktopBridgeAction::SaveCustomEditor { command } => {
            return write_editor_outcome(stream, move || save_custom_editor(&command).map(|()| Value::Null)).await;
        }
    };

    let signs_in = matches!(
        client_action,
        ClientAction::SendEmailOtp { .. }
            | ClientAction::SignInEmailOtp { .. }
            | ClientAction::StartOAuthSignIn { .. }
            | ClientAction::PollOAuthSignIn
            | ClientAction::ReopenOAuthSignIn
            | ClientAction::RecoverAccountWithCode { .. }
            | ClientAction::StartDevicePairing { .. }
            | ClientAction::CheckDeviceSponsors
    );
    // The name only: what an action carries can be private.
    let action: String = format!("{client_action:?}").chars().take_while(char::is_ascii_alphanumeric).collect();
    let result = match send_id {
        Some(send_id) => {
            let stored = ctx.stored.clone();
            ctx.engine.dispatch_message(client_action, move || drop(stored.send(send_id.clone()))).await
        }
        None => ctx.engine.dispatch(client_action).await,
    };
    match result {
        Ok(outcome) => {
            let outcome_json = match outcome {
                ActionOutcome::Ok => json!({ "kind": "ok" }),
                ActionOutcome::ThreadCreated { thread_id } => {
                    json!({ "kind": "threadCreated", "threadId": thread_id })
                }
                ActionOutcome::ThreadCreatedUnsent { thread_id, code, error } => json!({
                    "kind": "threadCreated",
                    "threadId": thread_id,
                    "unsent": { "code": code, "error": error },
                }),
                ActionOutcome::MachineAnswer(answer) => json!({ "kind": "machineAnswer", "answer": answer }),
                ActionOutcome::ThreadMove(result) => json!({ "kind": "threadMove", "move": result }),
                ActionOutcome::Folders(page) => {
                    json!({ "kind": "folders", "projectFolders": page })
                }
                ActionOutcome::Workspace(result) => {
                    json!({ "kind": "workspace", "workspace": result })
                }
                ActionOutcome::StorageTested { checked_at, failed } => json!({
                    "kind": "storageTested",
                    "checkedAt": checked_at,
                    "failed": failed.map(|(step, code)| json!({ "step": step, "code": code })),
                }),
                ActionOutcome::ProjectFile { format, bytes, truncated } => json!({
                    "kind": "projectFile",
                    "file": { "format": format, "data": bosun_crypto::b64u(&bytes), "truncated": truncated },
                }),
                ActionOutcome::ProjectRegistered { project_id } => {
                    json!({ "kind": "projectRegistered", "projectId": project_id })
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
                ActionOutcome::SubtaskMoved { handoff } => json!({ "kind": "subtaskMoved", "handoff": handoff }),
                ActionOutcome::LimitResumed { goes_on } => json!({ "kind": "limitResumed", "goesOn": goes_on }),
                ActionOutcome::IncomingTaskDecided { remember_skipped } => json!({
                    "kind": "incomingTaskDecided",
                    "rememberSkipped": remember_skipped,
                }),
                ActionOutcome::ArtifactOpened(info) => json!({
                    "kind": "artifactOpened",
                    "shellUrl": info.shell_url,
                    "contentUrl": info.content_url
                }),
                // Verified content travels in this one answer only: the snapshot is re-sent on
                // every state change and must not carry it.
                ActionOutcome::ArtifactPreview {
                    artifact_id,
                    version,
                    html,
                    text,
                    site,
                } => artifact_preview_outcome_json(&artifact_id, version, html, text, site),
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
                ActionOutcome::DeviceSponsors {
                    online,
                    reachable,
                    pair_v1,
                } => json!({
                    "kind": "deviceSponsors",
                    "sponsorOnline": online,
                    "sponsorReachable": reachable,
                    "pairV1": pair_v1,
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
                ActionOutcome::MachineInviteCreated {
                    id,
                    locator,
                    relay_url,
                    expires_at_ms,
                } => json!({
                    "kind": "machineInviteCreated",
                    "id": id,
                    "locator": locator,
                    "relayUrl": relay_url,
                    "expiresAt": expires_at_ms,
                }),
                ActionOutcome::MachineInvite(stage) => json!({
                    "kind": "machineInvite",
                    "invite": stage,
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
                ActionOutcome::AuthProviders {
                    email,
                    github,
                    google,
                } => json!({
                    "kind": "authProviders",
                    "email": email,
                    "github": github,
                    "google": google,
                }),
                ActionOutcome::OAuthStarted {
                    provider,
                    expires_at_ms,
                } => json!({
                    "kind": "oauthStarted",
                    "provider": provider.as_str(),
                    "expiresAtMs": expires_at_ms,
                }),
                ActionOutcome::OAuthPending => json!({ "kind": "oauthPending" }),
                ActionOutcome::CloudMachines { status, body } => json!({ "kind": "cloudMachines", "status": status, "body": body }),
                ActionOutcome::LoginMethods { status, body, retry_after } => json!({
                    "kind": "loginMethods", "status": status, "body": body, "retryAfter": retry_after,
                }),
            };
            let payload = ActionResponsePayload {
                ok: true,
                outcome: outcome_json,
                snapshot: (!follows).then(|| build_bridge_snapshot(ctx)),
                look: follows.then(|| ctx.engine.look_number()),
            };
            if follows {
                ctx.look_now.send_replace(());
            }
            let val = serde_json::to_value(&payload).unwrap_or_else(|_| json!({ "ok": true }));
            write_json_response(stream, 200, "OK", &val).await
        }
        Err(err) => {
            if let Some(skipped) = FAILURES.note(format!("{action} {err}"), Instant::now()) {
                tracing::warn!(action, %err, skipped, "an action failed");
            }
            let (err, code_used) = match err {
                EngineError::SignInUnfinished(reason) => (*reason, true),
                err => (err, false),
            };
            let mut body = json!({ "ok": false, "error": err.to_string() });
            match &err {
                EngineError::CommandRejected(reason) => body["code"] = json!(reason),
                EngineError::CommandRefused { code, retry_at, detail } => {
                    body["code"] = json!(code);
                    body["retryAt"] = json!(retry_at);
                    body["detail"] = json!(detail);
                }
                EngineError::ThreadMoved { code, to } => {
                    body["code"] = json!(code);
                    body["to"] = json!(to);
                }
                EngineError::MachineInvite { code } | EngineError::LocalMachine { code } => body["code"] = json!(code),
                EngineError::Store(err) => {
                    if let Some(code) = err.not_saved() {
                        body["code"] = json!(code);
                    }
                }
                EngineError::DeliveryUnknown => body["code"] = json!("delivery_unknown"),
                EngineError::Relay(RelayError::Closed) => body["code"] = json!("offline"),
                EngineError::DeviceRevoked(_) => body["code"] = json!("device_revoked"),
                EngineError::MachineNotFound(_) => body["code"] = json!("unknown_target"),
                EngineError::ThreadNotFound(_) => body["code"] = json!("unknown_thread"),
                EngineError::SubtaskNotFound(_) => body["code"] = json!("unknown_subtask"),
                EngineError::RequestNotFound(_) => body["code"] = json!("stale_request"),
                _ => {}
            }
            if signs_in && let Some((code, status)) = err.sign_in_failure() {
                body["account"] = json!({ "code": code, "status": status });
            }
            if code_used {
                body["codeUsed"] = json!(true);
            }
            write_json_response(stream, 400, "Bad Request", &body)
            .await
        }
    }
}

/// Carries no snapshot: a setting changes nothing in it, and a note is saved with every key press.
async fn write_account_setting_outcome(
    stream: &mut TcpStream,
    outcome: Result<Value, EngineError>,
) -> Result<(), std::io::Error> {
    match outcome {
        Ok(outcome) => write_json_response(stream, 200, "OK", &json!({ "ok": true, "outcome": outcome })).await,
        Err(err) => {
            write_json_response(stream, 400, "Bad Request", &json!({ "ok": false, "error": err.to_string() })).await
        }
    }
}

async fn website_publish(stream: &mut TcpStream, ctx: &HostContext, step: PublishStep) -> Result<(), std::io::Error> {
    let engine = &ctx.engine;
    let answer = match step {
        PublishStep::Status => engine.has_publish_key().map(|configured| json!({ "configured": configured })),
        PublishStep::SaveKey { key } => engine.set_publish_key(Some(&Zeroizing::new(key))).map(|()| json!({})),
        PublishStep::DeleteKey => engine.set_publish_key(None).map(|()| json!({})),
        PublishStep::Preview { thread_id, artifact_id, version } => {
            engine.preview_publish(&thread_id, &artifact_id, version).await.map(|preview| json!({ "preview": preview }))
        }
        PublishStep::Publish { thread_id, artifact_id, version, digest } => {
            engine.publish_website(&thread_id, &artifact_id, version, &digest).await.map(|url| json!({ "url": url }))
        }
        PublishStep::Progress => Ok(json!({ "progress": engine.publish_progress() })),
        PublishStep::ClearUnknown { digest } => engine.clear_unknown_publish(&digest).map(|()| json!({})),
        PublishStep::Withdraw { digest } => engine.withdraw_website(&digest).await.map(|()| json!({})),
    };
    match answer {
        Ok(outcome) => write_json_response(stream, 200, "OK", &json!({ "ok": true, "outcome": outcome })).await,
        Err(error) => {
            let code = match error {
                EngineError::CommandRejected(code) => code,
                _ => "unavailable".to_owned(),
            };
            write_json_response(stream, 400, "Bad Request", &json!({ "ok": false, "code": code })).await
        }
    }
}

async fn choose_local_folder(
    stream: &mut TcpStream,
    ctx: &HostContext,
    machine_id: &str,
) -> Result<(), std::io::Error> {
    let (reply, picked) = oneshot::channel();
    let answer = if ctx.folder_chooser.load(Ordering::Acquire) && ctx.choose_folder.send(reply).is_ok() {
        match picked.await {
            Ok(Some(path)) => ctx.engine.add_local_folder(machine_id, path).await.map(Some),
            Ok(None) => Ok(None),
            Err(_) => Err(EngineError::CommandRejected("unsupported".into())),
        }
    } else {
        Err(EngineError::CommandRejected("unsupported".into()))
    };
    match answer {
        Ok(project) => {
            let outcome = json!({ "kind": "localFolder", "projectId": project });
            write_json_response(stream, 200, "OK", &json!({ "ok": true, "outcome": outcome })).await
        }
        Err(err) => {
            let code = match &err {
                EngineError::CommandRejected(code) => code.as_str(),
                EngineError::MachineNotFound(_) => "unknown_target",
                _ => "unavailable",
            };
            let body = json!({ "ok": false, "code": code, "error": err.to_string() });
            write_json_response(stream, 400, "Bad Request", &body).await
        }
    }
}

async fn write_native_history(
    stream: &mut TcpStream,
    change: Option<(String, String, bool)>,
) -> Result<(), std::io::Error> {
    let answer = tokio::task::spawn_blocking(move || {
        native_history(change.as_ref().map(|(account, device, enabled)| (account.as_str(), device.as_str(), *enabled)))
    })
    .await;
    match answer {
        Ok(Ok(status)) => {
            let outcome = json!({ "kind": "nativeHistory", "status": status });
            write_json_response(stream, 200, "OK", &json!({ "ok": true, "outcome": outcome })).await
        }
        _ => {
            let body = json!({ "ok": false, "error": "the daemon on this computer did not answer" });
            write_json_response(stream, 503, "Service Unavailable", &body).await
        }
    }
}

/// Editors are found on disk and asked over sockets, which would hold up the other requests.
async fn write_editor_outcome(
    stream: &mut TcpStream,
    ask: impl FnOnce() -> Result<Value, EditorError> + Send + 'static,
) -> Result<(), std::io::Error> {
    let answer = tokio::task::spawn_blocking(ask).await.unwrap_or_else(|err| Err(EditorError::Io(err.to_string())));
    match answer {
        Ok(outcome) => write_json_response(stream, 200, "OK", &json!({ "ok": true, "outcome": outcome })).await,
        Err(err) => {
            let code = match err {
                EditorError::DaemonUnavailable => "bosund_unavailable",
                EditorError::WrongMachine => "editor_wrong_machine",
                EditorError::PathUnavailable => "editor_path_unavailable",
                _ => "editor_failed",
            };
            write_json_response(stream, 422, "Unprocessable Content", &json!({ "ok": false, "code": code, "error": err.to_string() })).await
        }
    }
}

/// The build number of the app bundle this program runs from.
fn bundle_build() -> Option<String> {
    let plist = std::env::current_exe().ok()?.parent()?.parent()?.join("Info.plist");
    build_in(&std::fs::read_to_string(plist).ok()?)
}

fn build_in(plist: &str) -> Option<String> {
    let (_, after) = plist.split_once("<key>CFBundleVersion</key>")?;
    let (value, _) = after.trim_start().strip_prefix("<string>")?.split_once("</string>")?;
    Some(value.to_owned())
}

/// `{ kind: "artifactPreview", artifactId, version, html?, text? }`: exactly one of `html` /
/// `text` is present, the other key is absent.
fn artifact_preview_outcome_json(
    artifact_id: &str,
    version: u64,
    html: Option<String>,
    text: Option<String>,
    site: Option<bosun_client_core::SiteArchive>,
) -> Value {
    let mut out = json!({
        "kind": "artifactPreview",
        "artifactId": artifact_id,
        "version": version,
    });
    if let Some(html) = html {
        out["html"] = json!(html);
    }
    if let Some(text) = text {
        out["text"] = json!(text);
    }
    if let Some(site) = site {
        out["site"] = json!(site);
    }
    out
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

/// The empty page that an artifact's own page is written into (`apps/web/public/artifact-frame.html`).
const ARTIFACT_FRAME: &str = "artifact-frame.html";
/// It has no origin, reaches no network and opens no other frame. Keep this like `ARTIFACT_PAGE_CSP` in `apps/web/src/artifact/page.ts`.
const ARTIFACT_FRAME_HEADERS: &str = "Content-Security-Policy: sandbox allow-scripts allow-forms allow-modals allow-downloads; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; connect-src data: blob:; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'\r\n";

async fn serve_static_asset(
    stream: &mut TcpStream,
    raw_path: &str,
    head_only: bool,
    ctx: &HostContext,
    page_allowed: bool,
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

    if is_html_entry {
        // The HTML entry carries the bridge token: only the app's own WebView gets it.
        if !page_allowed {
            return write_page_access_denied(stream).await;
        }
        return serve_html_entry(stream, head_only, ctx, false).await;
    }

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

    let content_type = content_type_for(&canonical);
    // The page's own policy would stop the scripts of an artifact, and a frame that has no address inherits it.
    let framing = if rel == Path::new(ARTIFACT_FRAME) {
        ARTIFACT_FRAME_HEADERS
    } else {
        "X-Frame-Options: DENY\r\n"
    };
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\n{framing}X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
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
        Some("wasm") => "application/wasm",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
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

    #[test]
    fn a_failure_that_repeats_is_written_once_a_minute() {
        let log = FailureLog(Default::default());
        let start = Instant::now();
        assert_eq!(log.note("a".into(), start), Some(0));
        assert_eq!(log.note("a".into(), start + Duration::from_secs(1)), None);
        assert_eq!(log.note("b".into(), start + Duration::from_secs(1)), Some(0));
        assert_eq!(log.note("a".into(), start + Duration::from_secs(61)), Some(1));
        assert_eq!(log.note("a".into(), start + Duration::from_secs(62)), None);
    }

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
    fn a_saved_file_stays_in_its_folder_and_replaces_nothing() {
        let dir = tempfile::tempdir().expect("folder");
        let save = |name: &str| save_new_file(dir.path(), name, name.as_bytes()).expect("saved");
        assert_eq!(save("a.png"), dir.path().join("a.png"));
        assert_eq!(save("../../a.png"), dir.path().join("a (1).png"));
        assert_eq!(save("..\\.."), dir.path().join("file"));
        assert_eq!(save(".env"), dir.path().join("env"));
        assert_eq!(std::fs::read(dir.path().join("a.png")).expect("read"), b"a.png");
    }

    #[test]
    fn only_the_empty_artifact_page_may_be_framed_and_it_has_no_origin() {
        let bridge = RuntimeBridge::new(ClientEngine::new_demo()).expect("bridge");
        let web = tempfile::tempdir().unwrap();
        for name in ["index.html", ARTIFACT_FRAME, "other.html"] {
            std::fs::write(web.path().join(name), "<!doctype html>").unwrap();
        }
        let host = DesktopWebHost::start(&bridge, web.path().to_owned()).expect("start host");
        let addr = host.addr();
        let head = |name: &str| {
            let request = format!("GET /{name} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n", addr.port());
            let (status, head, _) = bridge.block_on(raw_http(addr, &request));
            assert_eq!(status, 200);
            head.to_ascii_lowercase()
        };
        let frame = head(ARTIFACT_FRAME);
        assert!(frame.contains("content-security-policy: sandbox allow-scripts "), "{frame}");
        assert!(frame.contains("frame-ancestors 'self'") && !frame.contains("allow-same-origin") && !frame.contains("x-frame-options"));
        assert!(head("other.html").contains("x-frame-options: deny"));
    }

    #[test]
    fn a_window_that_follows_gets_what_an_action_changed() {
        let engine = ClientEngine::new_demo();
        let bridge = RuntimeBridge::new(engine.clone()).expect("bridge");
        let web = std::env::temp_dir().join(format!("bosun_window_{}", std::process::id()));
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("index.html"), "<!doctype html><title>Bosun</title>").unwrap();
        let host = DesktopWebHost::start(&bridge, web.clone()).expect("start host");
        let (addr, token) = (host.addr(), host.token_for_test().to_owned());
        let host_hdr = format!("127.0.0.1:{}", addr.port());
        let details = engine.all_thread_details();
        let (thread, before) = details.iter().find(|(_, detail)| !detail.timeline.is_empty()).unwrap();

        async fn next(stream: &mut tokio::io::BufReader<TcpStream>) -> Value {
            use tokio::io::AsyncBufReadExt;
            let read = async {
                loop {
                    let mut line = String::new();
                    assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                    if let Some(data) = line.strip_prefix("data: ") {
                        return serde_json::from_str(data).unwrap();
                    }
                }
            };
            tokio::time::timeout(Duration::from_secs(5), read).await.expect("a message")
        }

        bridge.block_on(async {
            let mut events = TcpStream::connect(addr).await.unwrap();
            let head = format!("GET /api/desktop/events HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\n\r\n");
            events.write_all(head.as_bytes()).await.unwrap();
            let mut events = tokio::io::BufReader::new(events);
            let first = next(&mut events).await;
            assert_eq!(first["full"], true);
            assert_eq!(first["threadDetails"].as_object().unwrap().len(), details.len());
            assert_eq!(first["state"]["threads"].as_array().unwrap().len(), engine.state().threads.len());

            let act = |body: Value| {
                let body = body.to_string();
                format!(
                    "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nX-Bosun-Follows: 1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
            };
            let (status, _, answer) = raw_http(addr, &act(json!({ "kind": "sendMessage", "threadId": thread, "text": "hello", "sendId": "send_a" }))).await;
            assert_eq!(status, 200, "{answer}");
            let answer: Value = serde_json::from_str(&answer).unwrap();
            assert!(answer.get("snapshot").is_none());
            // The demo has no machine to reach.
            let direct = json!({ "kind": "sendDirect", "messages": [{ "to": "dev_a", "id": "pty_a", "body": { "op": "terminal_open" } }] });
            let (_, _, sent) = raw_http(addr, &act(direct)).await;
            let sent: Value = serde_json::from_str(&sent).unwrap();
            assert_eq!(sent, json!({ "ok": true, "outcome": { "kind": "directSent", "undelivered": ["pty_a"] } }));
            let (mut seen, mut stored) = (Vec::new(), Vec::new());
            let mut look = 0;
            // The two kinds of messages come in any order.
            while look <= answer["look"].as_u64().unwrap() || stored.is_empty() {
                let message = next(&mut events).await;
                if let Some(send_id) = message.get("stored") {
                    stored.push(send_id.clone());
                    continue;
                }
                assert!(message.get("full").is_none());
                look = message["look"].as_u64().unwrap();
                seen.push(message);
            }
            assert_eq!(stored, ["send_a"]);
            let change = seen.iter().find_map(|message| message["threadDetails"].get(thread)).expect("the thread changed");
            assert_eq!(change["kept"], before.timeline.len());
            assert!(change["timeline"].to_string().contains("hello"));
            for message in &seen {
                assert!(message["threadDetails"].as_object().unwrap().len() < details.len());
                assert!(message["state"].get("machines").is_none(), "nothing changed there");
            }

            // An action that changes nothing is answered on the stream too.
            let (_, _, answer) = raw_http(addr, &act(json!({ "kind": "selectThread", "threadId": thread }))).await;
            let answer: Value = serde_json::from_str(&answer).unwrap();
            while next(&mut events).await["look"].as_u64() < answer["look"].as_u64() {}
        });
        let _ = std::fs::remove_dir_all(web);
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

            // 7. The HTML entry carries the bridge token, so it is only served to the app's own
            //    WebView. A bare request (any local process) gets a page with no bridge...
            for target in ["/", "/index.html", "/thread/thr_1"] {
                let (st, head, body) = raw_http(
                    addr,
                    &format!("GET {target} HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
                )
                .await;
                assert_eq!(st, 403, "{target}");
                assert!(!body.contains("__BOSUN_DESKTOP_BRIDGE__"), "{target}");
                assert!(!body.contains(token.as_str()) && !head.contains(token.as_str()), "{target}");
                assert!(!head.to_ascii_lowercase().contains("set-cookie"), "{target}");
            }
            //    ...static assets hold no secrets and stay public...
            std::fs::write(tmp.join("app.js"), "console.log('asset')").expect("write asset");
            let (st, _, body) = raw_http(
                addr,
                &format!("GET /app.js HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 200);
            assert!(body.contains("console.log('asset')"));

            //    ...and a single-use link opens the page once, with the bridge and a session cookie.
            let open_url = host.mint_bootstrap_url();
            let open_path = open_url.strip_prefix(&host.base_url()).expect("same origin").to_owned();
            assert!(open_path.starts_with("/__bosun/open/"));
            let (st, _, _) = raw_http(
                addr,
                &format!("GET /__bosun/open/not-the-secret HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 403);
            let (st, head, body) = raw_http(
                addr,
                &format!("GET {open_path} HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 200);
            assert!(head.contains("frame-ancestors 'none'"));
            assert!(body.contains("MARKER_V1"));
            assert!(body.contains("__BOSUN_DESKTOP_BRIDGE__"));
            assert!(body.contains("\"artifactExternalBrowser\":true"));
            assert!(body.contains("\"accountSettings\":true") && body.contains("\"storage\":true"));
            assert!(body.contains("\"machineInvites\":true"));
            assert!(body.contains(token.as_str()));
            assert!(body.contains("history.replaceState"), "the spent secret must leave the address bar");
            let cookie_line = head
                .lines()
                .find(|l| l.to_ascii_lowercase().starts_with("set-cookie:"))
                .expect("opening sets the session cookie")
                .to_owned();
            assert!(cookie_line.contains("HttpOnly") && cookie_line.contains("SameSite=Strict"));
            assert!(!cookie_line.contains("Max-Age") && !cookie_line.contains("Expires"));
            let cookie = cookie_line["set-cookie:".len()..]
                .split(';')
                .next()
                .unwrap()
                .trim()
                .to_owned();
            assert!(cookie.starts_with("bosun_desktop_session="));
            assert!(!cookie.contains(token.as_str()), "the cookie is not the API token");

            let (st, _, body) = raw_http(
                addr,
                &format!("GET {open_path} HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 403, "a one-time link cannot be replayed");
            assert!(!body.contains("__BOSUN_DESKTOP_BRIDGE__"));

            //    A reload (or SPA route) from that WebView presents the cookie and gets the page;
            //    a guessed cookie does not. Single-file edits still show up immediately.
            let (st, head, body) = raw_http(
                addr,
                &format!("GET /thread/thr_1 HTTP/1.1\r\nHost: {host_hdr}\r\nCookie: theme=dark; {cookie}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 200);
            assert!(body.contains("__BOSUN_DESKTOP_BRIDGE__") && body.contains(token.as_str()));
            assert!(!body.contains("history.replaceState"));
            assert!(!head.to_ascii_lowercase().contains("set-cookie"));
            let (st, _, body) = raw_http(
                addr,
                &format!("GET / HTTP/1.1\r\nHost: {host_hdr}\r\nCookie: bosun_desktop_session=guess\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 403);
            assert!(!body.contains("__BOSUN_DESKTOP_BRIDGE__"));

            std::fs::write(
                &index_path,
                "<!doctype html><html><head><title>Bosun v2</title></head><body>MARKER_V2_SHARED_EDIT</body></html>",
            )
            .expect("edit index");
            let (st, _, body2) = raw_http(
                addr,
                &format!("GET / HTTP/1.1\r\nHost: {host_hdr}\r\nCookie: {cookie}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 200);
            assert!(body2.contains("MARKER_V2_SHARED_EDIT"));

            //    Only a handful of unused links exist at once: the oldest is dropped.
            let stale = host.mint_bootstrap_url();
            for _ in 0..MAX_PENDING_BOOTSTRAPS {
                let _ = host.mint_bootstrap_url();
            }
            let stale_path = stale.strip_prefix(&host.base_url()).unwrap();
            let (st, _, _) = raw_http(
                addr,
                &format!("GET {stale_path} HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 403);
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
    fn desktop_web_host_rejects_unknown_approval_decision_and_runtime_without_coercion() {
        let tmp = std::env::temp_dir().join(format!(
            "bosun_web_host_strict_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        std::fs::write(
            tmp.join("index.html"),
            "<!doctype html><html><head></head><body>ok</body></html>",
        )
        .expect("write index");
        let engine = ClientEngine::new_demo();
        let bridge = RuntimeBridge::new(engine.clone()).unwrap();
        let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
        let addr = host.addr();
        let host_hdr = format!("127.0.0.1:{}", addr.port());
        let token = host.token_for_test().to_owned();

        let state = engine.state();
        let pending = state
            .attention
            .iter()
            .find(|a| a.kind == bosun_client_core::AttentionKind::Approval)
            .expect("demo world has a pending approval")
            .clone();
        let machine = state.machines[0].clone();
        let threads_before = state.threads.len();
        let claude_enabled_before = machine
            .runtimes
            .iter()
            .find(|r| r.id == RuntimeId::Claude)
            .map(|r| r.enabled);

        bridge.block_on(async {
            let post = |body: Value| {
                let body = body.to_string();
                format!(
                    "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
            };

            // An unrecognised decision string must NOT be coerced into "approve once".
            let (st, _, resp) = raw_http(
                addr,
                &post(json!({
                    "kind": "approve",
                    "threadId": pending.thread_id,
                    "requestId": pending.request_id,
                    "decision": "declined",
                })),
            )
            .await;
            assert_eq!(st, 400, "{resp}");

            // Unknown runtimes must NOT silently become Claude.
            let (st, _, resp) = raw_http(
                addr,
                &post(json!({
                    "kind": "createThread",
                    "machineId": machine.id,
                    "workspaceMode": "scratch",
                    "runtimeId": "gemini",
                    "text": "hello",
                })),
            )
            .await;
            assert_eq!(st, 400, "{resp}");
            let (st, _, resp) = raw_http(
                addr,
                &post(json!({
                    "kind": "setRuntimeEnabled",
                    "machineId": machine.id,
                    "runtimeId": "gemini",
                    "enabled": false,
                })),
            )
            .await;
            assert_eq!(st, 400, "{resp}");
        });

        let after = engine.state();
        assert!(
            after
                .attention
                .iter()
                .any(|a| a.request_id == pending.request_id),
            "rejected decision must leave the approval pending"
        );
        assert_eq!(after.threads.len(), threads_before);
        assert_eq!(
            after.machines[0]
                .runtimes
                .iter()
                .find(|r| r.id == RuntimeId::Claude)
                .map(|r| r.enabled),
            claude_enabled_before
        );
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

    #[test]
    fn the_build_number_comes_from_the_bundle() {
        let plist = "<dict>\n  <key>CFBundleVersion</key>\n  <string>59</string>\n</dict>";
        assert_eq!(build_in(plist).as_deref(), Some("59"));
        assert_eq!(build_in("<dict/>"), None);
    }

    #[test]
    fn desktop_web_host_keeps_account_settings_for_the_next_run() {
        let tmp = std::env::temp_dir().join(format!("bosun_web_host_settings_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("index.html"), "<!doctype html>").unwrap();
        let credentials = Arc::new(bosun_client_core::MemoryCredentialStore::new());
        // Every run has a new port and a new token.
        let run = |action: Value, with_token: bool| {
            let engine = ClientEngine::new_live(bosun_client_core::LiveEngineConfig {
                data_dir: Some(tmp.join("data")),
                credentials: credentials.clone(),
                account_id: Some("acc_notes".into()),
                email: Some("notes@example.test".into()),
                ..Default::default()
            })
            .unwrap();
            let bridge = RuntimeBridge::new(engine).unwrap();
            let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
            let body = action.to_string();
            let token = if with_token { host.token_for_test() } else { "wrong" };
            let request = format!(
                "POST /api/desktop/action HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                host.addr().port(),
                body.len()
            );
            let (status, _, body) = bridge.block_on(raw_http(host.addr(), &request));
            (status, serde_json::from_str::<Value>(&body).unwrap())
        };
        let read = json!({ "kind": "accountSetting", "accountId": "acc_notes", "key": "diff_notes.v0" });
        let notes = json!([{ "threadId": "thr_a", "note": { "id": "n1", "path": "a.ts", "at": 0, "lines": [], "text": "hi" } }]);
        let replace = |previous: Value| {
            json!({ "kind": "replaceAccountSetting", "accountId": "acc_notes", "key": "diff_notes.v0", "previous": previous, "value": notes })
        };
        assert_eq!(run(replace(Value::Null), false).0, 401);
        assert_eq!(
            run(replace(Value::Null), true),
            (200, json!({ "ok": true, "outcome": { "kind": "accountSettingReplaced", "replaced": true } }))
        );
        assert_eq!(run(replace(Value::Null), true).1["outcome"]["replaced"], false);
        assert_eq!(
            run(read, true),
            (200, json!({ "ok": true, "outcome": { "kind": "accountSetting", "value": notes } }))
        );
        assert_eq!(run(json!({ "kind": "accountSetting", "accountId": "acc_notes", "key": "sync.grants" }), true).0, 400);

        // Without a connection nothing can be saved for the account, and a refusal repeats no key.
        let draft = json!({
            "provider": "aws", "endpoint": "http://s3.example.com", "region": "us-east-1", "bucket": "files", "prefix": "",
            "accessKeyId": "AKIAEXAMPLE1", "secretAccessKey": "bucket-secret", "forcePathStyle": true, "allowInsecureLocal": false,
        });
        let (status, tested) = run(json!({ "kind": "testStorage", "draft": draft, "rotateOnly": false }), true);
        assert_eq!((status, &tested["outcome"]["failed"]), (200, &json!({ "step": "put", "code": "insecure_http" })));
        let mut good = draft;
        good["endpoint"] = json!("https://s3.example.com");
        let (status, refused) = run(json!({ "kind": "saveStorage", "draft": good, "rotateOnly": false }), true);
        assert_eq!((status, &refused["code"]), (400, &json!("offline")));
        assert_eq!(run(json!({ "kind": "switchStorage", "enabled": true }), true).1["code"], "invalid_config");
        assert_eq!(run(json!({ "kind": "deleteStorage" }), true).1["code"], "offline");
        assert!(![tested, refused].iter().any(|answer| answer.to_string().contains("bucket-secret")));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn desktop_web_host_starts_a_project_and_reports_a_stale_context_as_conflict() {
        let tmp = std::env::temp_dir().join(format!("bosun_web_host_project_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("index.html"), "<!doctype html>").unwrap();
        let engine = ClientEngine::new_demo();
        let machine_id = engine.state().machines[0].id.clone();
        let bridge = RuntimeBridge::new(engine).unwrap();
        let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
        let addr = host.addr();
        let token = host.token_for_test().to_owned();

        bridge.block_on(async {
            let act = async |body: Value| {
                let body = body.to_string();
                let (status, _, reply) = raw_http(
                    addr,
                    &format!(
                        "POST /api/desktop/action HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        addr.port(),
                        body.len()
                    ),
                )
                .await;
                (status, serde_json::from_str::<Value>(&reply).unwrap())
            };
            let (status, created) = act(json!({
                "kind": "createThread", "machineId": machine_id, "workspaceMode": "scratch",
                "runtimeId": "claude", "role": "project", "title": "接口性能", "text": "",
            }))
            .await;
            assert_eq!(status, 200, "{created}");
            let chat = created["outcome"]["threadId"].as_str().unwrap().to_owned();
            let save = |rev: u64| {
                json!({ "kind": "setProjectContext", "threadId": chat, "context": {
                    "rev": rev, "goal": "降到 200 毫秒", "rules": "", "decisions": [],
                } })
            };
            let (status, saved) = act(save(0)).await;
            assert_eq!(status, 200, "{saved}");
            let thread = saved["snapshot"]["state"]["threads"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == chat.as_str())
                .unwrap()
                .clone();
            assert_eq!(thread["role"], "project");
            assert_eq!(thread["title"], "接口性能");
            assert_eq!(thread["projectContext"]["rev"], 1);
            assert_eq!(thread["projectContext"]["goal"], "降到 200 毫秒");

            let (status, stale) = act(save(0)).await;
            assert_eq!(status, 400);
            assert_eq!(stale["code"], "conflict");

            let (status, child) = act(json!({
                "kind": "createThread", "machineId": machine_id, "workspaceMode": "scratch",
                "runtimeId": "claude", "home": chat, "title": "加缓存", "text": "加一层缓存",
            }))
            .await;
            assert_eq!(status, 200, "{child}");
            assert!(child["snapshot"]["state"]["threads"].as_array().unwrap().iter().any(|t| {
                t["id"] == child["outcome"]["threadId"] && t["homeThreadId"] == chat.as_str()
            }));
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// Minimal account service for the OAuth bridge test: advertises GitHub only and answers every
    /// poll with 202 while recording the poll secrets it was sent.
    async fn start_oauth_stub_account_service() -> (String, Arc<std::sync::Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind stub");
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let secrets = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen = Arc::clone(&secrets);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let seen = Arc::clone(&seen);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 2048];
                    let (head_end, content_len) = loop {
                        let Ok(n) = stream.read(&mut chunk).await else { return };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&buf[..pos]).to_ascii_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:"))
                                .and_then(|v| v.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            break (pos + 4, len);
                        }
                    };
                    while buf.len() < head_end + content_len {
                        let Ok(n) = stream.read(&mut chunk).await else { return };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                    let request_line = head.lines().next().unwrap_or("").to_owned();
                    let (status, body) = if request_line.starts_with("GET /v0/auth/providers ") {
                        ("200 OK", json!({ "email": true, "github": true, "google": false }))
                    } else if request_line.starts_with("POST /v0/auth/oauth/poll ") {
                        let parsed: Value = serde_json::from_slice(&buf[head_end..]).unwrap_or(Value::Null);
                        if let Some(secret) = parsed.get("pollSecret").and_then(Value::as_str) {
                            seen.lock().unwrap().push(secret.to_owned());
                        }
                        ("202 Accepted", json!({ "status": "pending" }))
                    } else {
                        ("404 Not Found", json!({ "error": "not_found" }))
                    };
                    let body = body.to_string();
                    let reply = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(reply.as_bytes()).await;
                });
            }
        });
        (origin, secrets)
    }

    #[test]
    fn task_changes_arrive_as_the_shared_ui_sends_them() {
        let change = |change: Value| {
            let sent = json!({ "kind": "changeTask", "threadId": "thr_1", "change": change });
            match serde_json::from_value(sent).unwrap() {
                DesktopBridgeAction::ChangeTask { thread_id, change } => (thread_id, change),
                other => panic!("{other:?}"),
            }
        };
        let of = |expected| ("thr_1".to_owned(), expected);
        assert_eq!(
            change(json!({ "type": "ticketMark", "ticket": "tkt_1", "done": true, "group": null })),
            of(TaskChange::TicketMark { ticket: "tkt_1".into(), done: true, group: None })
        );
        assert_eq!(
            change(json!({ "type": "saveTicket", "ticket": "tkt_1", "rev": 0, "title": "a", "text": "b" })),
            of(TaskChange::SaveTicket { ticket: "tkt_1".into(), rev: 0, title: "a".into(), text: "b".into() })
        );
        assert_eq!(change(json!({ "type": "workStatus", "value": null })), of(TaskChange::WorkStatus { value: None }));
        assert_eq!(change(json!({ "type": "draft", "text": null })), of(TaskChange::Draft { text: None }));
        assert_eq!(change(json!({ "type": "group", "name": "v2" })), of(TaskChange::Group { name: Some("v2".into()) }));
    }

    #[test]
    fn desktop_web_host_bridges_oauth_sign_in_actions_with_stable_json_shapes() {
        let tmp = std::env::temp_dir().join(format!(
            "bosun_web_host_oauth_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        std::fs::write(
            tmp.join("index.html"),
            "<!doctype html><html><head></head><body>ok</body></html>",
        )
        .expect("write index");
        let engine = ClientEngine::new_demo();
        // Never launch a real browser from tests.
        let opened = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&opened);
        engine.set_oauth_browser_opener(move |url| {
            sink.lock().unwrap().push(url.to_owned());
            Ok(())
        });
        let bridge = RuntimeBridge::new(engine).unwrap();
        let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
        let addr = host.addr();
        let host_hdr = format!("127.0.0.1:{}", addr.port());
        let token = host.token_for_test().to_owned();

        bridge.block_on(async {
            let (service_url, poll_secrets) = start_oauth_stub_account_service().await;
            let mut bridge_bodies: Vec<String> = Vec::new();
            let mut act = async |payload: Value, with_token: bool| -> (u16, Value) {
                let body = payload.to_string();
                let token_hdr = if with_token {
                    format!("X-Bosun-Desktop-Token: {token}\r\n")
                } else {
                    String::new()
                };
                let (status, _, resp) = raw_http(
                    addr,
                    &format!(
                        "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\n{token_hdr}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    ),
                )
                .await;
                bridge_bodies.push(resp.clone());
                (status, serde_json::from_str(&resp).unwrap_or(Value::Null))
            };

            // The new actions sit behind the same token check as every other bridge action.
            let (status, _) = act(
                json!({ "kind": "startOAuthSignIn", "serviceUrl": service_url, "provider": "github" }),
                false,
            )
            .await;
            assert_eq!(status, 401);
            assert!(opened.lock().unwrap().is_empty());

            let (status, resp) =
                act(json!({ "kind": "authProviders", "serviceUrl": service_url }), true).await;
            assert_eq!(status, 200);
            assert_eq!(resp["ok"], true);
            assert_eq!(
                resp["outcome"],
                json!({ "kind": "authProviders", "email": true, "github": true, "google": false })
            );

            for (provider, code) in [("gitlab", "invalid_provider"), ("google", "provider_unavailable")] {
                let (status, resp) = act(
                    json!({ "kind": "startOAuthSignIn", "serviceUrl": service_url, "provider": provider }),
                    true,
                )
                .await;
                assert_eq!(status, 400);
                assert_eq!(resp["ok"], false);
                let error = resp["error"].as_str().unwrap_or_default();
                assert!(error.contains(code), "{provider}: {error}");
                assert_eq!(resp["account"], json!({ "code": code, "status": null }));
            }
            let (_, resp) = act(
                json!({ "kind": "sendEmailOtp", "serviceUrl": service_url, "email": "a@example.test" }),
                true,
            )
            .await;
            assert_eq!(resp["account"], json!({ "code": "not_found", "status": 404 }));
            assert!(opened.lock().unwrap().is_empty());

            let (status, resp) = act(
                json!({ "kind": "startOAuthSignIn", "serviceUrl": service_url, "provider": "github" }),
                true,
            )
            .await;
            assert_eq!(status, 200);
            let outcome = resp["outcome"].as_object().expect("outcome object");
            assert_eq!(outcome.len(), 3, "{outcome:?}");
            assert_eq!(outcome["kind"], "oauthStarted");
            assert_eq!(outcome["provider"], "github");
            assert!(outcome["expiresAtMs"].as_u64().is_some_and(|ms| ms > 1_700_000_000_000));
            let start_url = opened.lock().unwrap().last().cloned().expect("browser opened");
            assert!(start_url.starts_with(&format!("{service_url}/v0/auth/oauth/start?provider=github&state=")));

            let (status, resp) = act(json!({ "kind": "pollOAuthSignIn" }), true).await;
            assert_eq!(status, 200);
            assert_eq!(resp["outcome"], json!({ "kind": "oauthPending" }));

            let (status, resp) = act(json!({ "kind": "reopenOAuthSignIn" }), true).await;
            assert_eq!(status, 200);
            assert_eq!(resp["outcome"], json!({ "kind": "ok" }));
            assert_eq!(*opened.lock().unwrap(), vec![start_url.clone(), start_url.clone()]);

            for _ in 0..2 {
                let (status, resp) = act(json!({ "kind": "cancelOAuthSignIn" }), true).await;
                assert_eq!(status, 200);
                assert_eq!(resp["outcome"], json!({ "kind": "ok" }));
            }

            let (status, resp) = act(json!({ "kind": "pollOAuthSignIn" }), true).await;
            assert_eq!(status, 400);
            assert_eq!(resp["ok"], false);
            assert_eq!(
                resp["error"],
                "OAuth sign-in failed (no_pending): no OAuth sign-in is in progress"
            );

            // The poll secret reached the account service only: never the browser URL, never the web UI.
            let secrets = poll_secrets.lock().unwrap().clone();
            assert_eq!(secrets.len(), 1);
            assert!(!start_url.contains(&secrets[0]));
            assert!(bridge_bodies.iter().all(|body| !body.contains(&secrets[0])));
        });

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn machine_invite_actions_need_the_token_an_account_and_a_live_invite() {
        let tmp = std::env::temp_dir().join(format!(
            "bosun_web_host_invite_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        std::fs::write(tmp.join("index.html"), "<!doctype html><html></html>").expect("write index");
        let bridge = RuntimeBridge::new(ClientEngine::new_demo()).unwrap();
        let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
        let addr = host.addr();
        bridge.block_on(async {
            let act = async |payload: Value, token: &str| -> (u16, Value) {
                let body = payload.to_string();
                let (status, _, resp) = raw_http(
                    addr,
                    &format!(
                        "POST /api/desktop/action HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        addr.port(),
                        body.len()
                    ),
                )
                .await;
                (status, serde_json::from_str(&resp).unwrap_or(Value::Null))
            };
            let token = host.token_for_test();
            assert_eq!(act(json!({ "kind": "createMachineInvite" }), "wrong").await.0, 401);
            for (action, code) in [
                (json!({ "kind": "createMachineInvite" }), "disconnected"),
                (json!({ "kind": "pollMachineInvite", "id": "gone", "seen": "waiting" }), "cancelled"),
                (json!({ "kind": "answerMachineInvite", "id": "gone", "accept": true }), "cancelled"),
            ] {
                let (status, resp) = act(action, token).await;
                assert_eq!((status, &resp["code"]), (400, &json!(code)));
            }
            // An answer has to be a plain yes or no.
            let unclear = json!({ "kind": "answerMachineInvite", "id": "gone", "accept": "yes" });
            assert_eq!(act(unclear, token).await.0, 400);
            let cancel = json!({ "kind": "cancelMachineInvite", "id": "gone" });
            assert_eq!(act(cancel, token).await.0, 200);
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn bridge_secret_actions_parse_strictly_and_never_echo_the_value() {
        // Pure parsing: the delivery is optional, and only the three wire names are accepted.
        assert_eq!(parse_secret_delivery(None), Ok(None));
        assert_eq!(parse_secret_delivery(Some("use")), Ok(Some(SecretDelivery::Use)));
        assert_eq!(
            parse_secret_delivery(Some("runtime_login")),
            Ok(Some(SecretDelivery::RuntimeLogin))
        );
        assert_eq!(parse_secret_delivery(Some("file")), Ok(Some(SecretDelivery::File)));
        for unknown in ["", "File", "runtimeLogin", "env", "clipboard"] {
            assert!(parse_secret_delivery(Some(unknown)).is_err(), "{unknown:?}");
        }

        let provide: DesktopBridgeAction = serde_json::from_value(json!({
            "kind": "provideSecret", "threadId": "thr_1", "requestId": "sec_1",
            "value": "PLAINTEXT-bridge-value", "delivery": "runtime_login",
        }))
        .unwrap();
        assert!(
            !format!("{provide:?}").contains("PLAINTEXT-bridge-value"),
            "a bridge action must be printable without its secret"
        );
        let DesktopBridgeAction::ProvideSecret { thread_id, request_id, value, delivery } = provide
        else {
            panic!("expected provideSecret");
        };
        assert_eq!((thread_id.as_str(), request_id.as_str()), ("thr_1", "sec_1"));
        assert_eq!(value.0.as_str(), "PLAINTEXT-bridge-value");
        assert_eq!(delivery.as_deref(), Some("runtime_login"));

        let without_delivery: DesktopBridgeAction = serde_json::from_value(json!({
            "kind": "provideSecret", "threadId": "thr_1", "requestId": "sec_1", "value": "v",
        }))
        .unwrap();
        assert!(matches!(
            without_delivery,
            DesktopBridgeAction::ProvideSecret { delivery: None, .. }
        ));

        let decline: DesktopBridgeAction = serde_json::from_value(json!({
            "kind": "declineSecret", "threadId": "thr_1", "requestId": "sec_1",
        }))
        .unwrap();
        assert!(matches!(
            decline,
            DesktopBridgeAction::DeclineSecret { thread_id, request_id }
                if thread_id == "thr_1" && request_id == "sec_1"
        ));

        // A value of the wrong JSON type is refused without repeating it.
        let err = serde_json::from_value::<DesktopBridgeAction>(json!({
            "kind": "provideSecret", "threadId": "thr_1", "requestId": "sec_1", "value": 4815162342u64,
        }))
        .unwrap_err()
        .to_string();
        assert!(err.contains("secret value must be a string"), "{err}");
        assert!(!err.contains("4815162342"), "{err}");
    }

    #[test]
    fn desktop_web_host_rejects_unknown_secret_delivery_and_bridges_decline() {
        const SECRET: &str = "PLAINTEXT-bridge-secret-42";
        let tmp = std::env::temp_dir().join(format!(
            "bosun_web_host_secret_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        std::fs::write(
            tmp.join("index.html"),
            "<!doctype html><html><head></head><body>ok</body></html>",
        )
        .expect("write index");
        let engine = ClientEngine::new_demo();
        let bridge = RuntimeBridge::new(engine.clone()).unwrap();
        let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
        let addr = host.addr();
        let host_hdr = format!("127.0.0.1:{}", addr.port());
        let token = host.token_for_test().to_owned();

        let pending = engine
            .state()
            .attention
            .iter()
            .find(|a| a.kind == bosun_client_core::AttentionKind::Secret)
            .expect("demo world has a pending secret request")
            .clone();
        let secret_status = |engine: &ClientEngine| {
            engine.all_thread_details()[&pending.thread_id]
                .timeline
                .iter()
                .find_map(|it| match it {
                    bosun_client_core::TimelineItemView::SecretRequest {
                        request_id,
                        status,
                        ..
                    } if request_id == &pending.request_id => Some(*status),
                    _ => None,
                })
                .expect("secret card")
        };

        bridge.block_on(async {
            let post = |body: Value| {
                let body = body.to_string();
                format!(
                    "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
            };

            // An unknown delivery is a 400: it must NOT fall back to another delivery.
            for delivery in ["clipboard", "USE", ""] {
                let (st, _, resp) = raw_http(
                    addr,
                    &post(json!({
                        "kind": "provideSecret",
                        "threadId": pending.thread_id,
                        "requestId": pending.request_id,
                        "value": SECRET,
                        "delivery": delivery,
                    })),
                )
                .await;
                assert_eq!(st, 400, "{delivery:?}: {resp}");
                assert!(resp.contains("unsupported secret delivery"), "{resp}");
                assert!(!resp.contains(SECRET), "an error body must never echo the secret");
            }
            // So is a delivery or a value of the wrong JSON type, and an empty value.
            for body in [
                json!({ "kind": "provideSecret", "threadId": pending.thread_id,
                        "requestId": pending.request_id, "value": SECRET, "delivery": 1 }),
                json!({ "kind": "provideSecret", "threadId": pending.thread_id,
                        "requestId": pending.request_id, "value": 4815162342u64 }),
                json!({ "kind": "provideSecret", "threadId": pending.thread_id,
                        "requestId": pending.request_id, "value": "  ", "delivery": "file" }),
            ] {
                let (st, _, resp) = raw_http(addr, &post(body)).await;
                assert_eq!(st, 400, "{resp}");
                assert!(!resp.contains(SECRET) && !resp.contains("4815162342"), "{resp}");
            }
            assert_eq!(
                secret_status(&engine),
                bosun_client_core::SecretRequestStatus::Pending,
                "a refused action must leave the request pending"
            );

            // An unknown request is an error, not a silent success.
            let (st, _, resp) = raw_http(
                addr,
                &post(json!({
                    "kind": "declineSecret",
                    "threadId": pending.thread_id,
                    "requestId": "sec_does_not_exist",
                })),
            )
            .await;
            assert_eq!(st, 400, "{resp}");

            let (st, _, resp) = raw_http(
                addr,
                &post(json!({
                    "kind": "declineSecret",
                    "threadId": pending.thread_id,
                    "requestId": pending.request_id,
                })),
            )
            .await;
            assert_eq!(st, 200, "{resp}");
            assert_eq!(
                secret_status(&engine),
                bosun_client_core::SecretRequestStatus::Cancelled
            );

            // Declined is final: a second decline is an error, not another success.
            let (st, _, resp) = raw_http(
                addr,
                &post(json!({
                    "kind": "declineSecret",
                    "threadId": pending.thread_id,
                    "requestId": pending.request_id,
                })),
            )
            .await;
            assert_eq!(st, 400, "{resp}");
            assert!(resp.contains("already_resolved"), "{resp}");
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn desktop_web_host_bridges_artifact_previews_with_a_stable_json_shape() {
        // Wire shape of the request...
        let parsed: DesktopBridgeAction = serde_json::from_value(json!({
            "kind": "loadArtifactPreview", "threadId": "thr_1", "artifactId": "art_1",
        }))
        .unwrap();
        assert!(matches!(
            parsed,
            DesktopBridgeAction::LoadArtifactPreview { ref thread_id, ref artifact_id }
                if thread_id == "thr_1" && artifact_id == "art_1"
        ));
        assert!(
            serde_json::from_value::<DesktopBridgeAction>(
                json!({ "kind": "loadArtifactPreview", "threadId": "thr_1" })
            )
            .is_err(),
            "the artifact id is required"
        );
        // ...and of the answer: the kind of content decides which single key carries it.
        assert_eq!(
            artifact_preview_outcome_json("art_1", 3, Some("<h1>x</h1>".into()), None, None),
            json!({ "kind": "artifactPreview", "artifactId": "art_1", "version": 3, "html": "<h1>x</h1>" })
        );
        assert_eq!(
            artifact_preview_outcome_json("art_2", 1, None, Some("# notes".into()), None),
            json!({ "kind": "artifactPreview", "artifactId": "art_2", "version": 1, "text": "# notes" })
        );

        let tmp = std::env::temp_dir().join(format!(
            "bosun_web_host_artifact_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        std::fs::write(
            tmp.join("index.html"),
            "<!doctype html><html><head></head><body>ok</body></html>",
        )
        .expect("write index");
        let bridge = RuntimeBridge::new(ClientEngine::new_demo()).unwrap();
        let host = DesktopWebHost::start(&bridge, tmp.clone()).unwrap();
        let addr = host.addr();
        let host_hdr = format!("127.0.0.1:{}", addr.port());
        let token = host.token_for_test().to_owned();

        bridge.block_on(async {
            let act = async |payload: Value, with_token: bool| -> (u16, Value) {
                let body = payload.to_string();
                let token_hdr = if with_token {
                    format!("X-Bosun-Desktop-Token: {token}\r\n")
                } else {
                    String::new()
                };
                let (status, _, resp) = raw_http(
                    addr,
                    &format!(
                        "POST /api/desktop/action HTTP/1.1\r\nHost: {host_hdr}\r\n{token_hdr}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    ),
                )
                .await;
                (status, serde_json::from_str(&resp).unwrap_or(Value::Null))
            };
            let load = |artifact: &str| {
                json!({
                    "kind": "loadArtifactPreview",
                    "threadId": "thr_gpui_migration",
                    "artifactId": artifact,
                })
            };

            // Artifact content sits behind the same token check as every other bridge action.
            let (status, resp) = act(load("art_perf_report"), false).await;
            assert_eq!(status, 401);
            assert!(resp.get("outcome").is_none());

            let (status, resp) = act(load("art_perf_report"), true).await;
            assert_eq!(status, 200);
            assert_eq!(resp["ok"], true);
            let outcome = resp["outcome"].as_object().expect("outcome object");
            assert_eq!(outcome.len(), 4, "{:?}", outcome.keys().collect::<Vec<_>>());
            assert_eq!(outcome["kind"], "artifactPreview");
            assert_eq!(outcome["artifactId"], "art_perf_report");
            assert_eq!(outcome["version"], 1);
            let html = outcome["html"].as_str().expect("html content");
            assert!(html.contains("<html") && html.len() > 200);
            assert!(!outcome.contains_key("text"));

            let (status, resp) = act(load("art_missing"), true).await;
            assert_eq!(status, 400);
            assert_eq!(resp["ok"], false);
            assert_eq!(resp["error"], "Artifact not found: art_missing");
        });

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn bridge_attachments_carry_their_content_and_reject_malformed_entries() {
        let parse = |raw: Value| -> Result<Vec<PendingAttachment>, String> {
            let items: Vec<BridgeAttachment> = serde_json::from_value(raw).unwrap();
            to_pending_attachments(items)
        };

        // Content present: decoded bytes reach the engine with the declared length.
        let ok = parse(json!([
            { "id": "a1", "name": "log.txt", "mime": "text/plain", "bytes": 5, "data": "aGVsbG8" },
        ]))
        .unwrap();
        assert_eq!(ok[0].bytes.as_deref(), Some(b"hello".as_slice()));
        assert_eq!(ok[0].byte_len, 5);
        assert_eq!(ok[0].filename, "log.txt");

        // Metadata-only entries still parse; the engine refuses them in Live mode.
        let meta = parse(json!([{ "id": "a2", "name": "x.bin", "mime": "x/y", "bytes": 9 }])).unwrap();
        assert!(meta[0].bytes.is_none());

        // A length that does not match the content, or content that is not base64url, is a 400.
        assert!(parse(json!([
            { "id": "a3", "name": "short.txt", "mime": "text/plain", "bytes": 6, "data": "aGVsbG8" },
        ]))
        .unwrap_err()
        .contains("declares 6 bytes but carries 5"));
        assert!(parse(json!([
            { "id": "a4", "name": "bad.txt", "mime": "text/plain", "bytes": 5, "data": "aGVsbG8=" },
        ]))
        .unwrap_err()
        .contains("not valid base64url"));
    }

    #[test]
    fn keeps_the_speech_models_that_the_page_downloaded() {
        let tmp = std::env::temp_dir().join(format!("bosun-voice-host-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("index.html"), "<html><head></head></html>").unwrap();
        let bridge = RuntimeBridge::new(ClientEngine::new_demo()).unwrap();
        let host = DesktopWebHost::start_with_data(&bridge, tmp.clone(), Some(tmp.join("data"))).unwrap();
        let addr = host.addr();
        let name = "a1".repeat(32);
        bridge.block_on(async {
            let call = async |method: &str, path: &str, token: &str, body: &str| {
                let (status, _, answer) = raw_http(
                    addr,
                    &format!(
                        "{method} {VOICE_MODELS_PATH}{path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        addr.port(),
                        body.len()
                    ),
                )
                .await;
                (status, answer)
            };
            let token = host.token_for_test();
            let file = format!("/{name}");
            assert_eq!(call("GET", "", "wrong", "").await.0, 401);
            assert_eq!(call("PUT", &file, "wrong", "model").await.0, 401);
            assert_eq!(call("GET", "", token, "").await, (200, r#"{"files":[]}"#.to_owned()));
            assert_eq!(call("GET", &file, token, "").await.0, 404);
            assert_eq!(call("PUT", &file, token, "model").await.0, 200);
            assert_eq!(call("GET", &file, token, "").await, (200, "model".to_owned()));
            assert_eq!(call("GET", "", token, "").await.1, format!(r#"{{"files":["{name}"]}}"#));
            assert_eq!(call("PUT", "/../page-storage.json", token, "x").await.0, 404);
            assert_eq!(call("POST", &file, token, "x").await.0, 405);
            assert_eq!(call("DELETE", &file, token, "").await.0, 200);
            assert_eq!(call("DELETE", &file, token, "").await.0, 404);
        });
        drop(host);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn only_a_token_authenticated_action_may_send_a_large_body() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let token = "launch-token-for-test";
            let big = MAX_BODY_BYTES + 1;
            let cases = [
                // (request head, accepted)
                (format!("POST /api/desktop/action HTTP/1.1\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Length: {big}\r\n\r\n"), true),
                (format!("POST /api/desktop/action HTTP/1.1\r\nX-Bosun-Desktop-Token: wrong\r\nContent-Length: {big}\r\n\r\n"), false),
                (format!("POST /api/desktop/action HTTP/1.1\r\nContent-Length: {big}\r\n\r\n"), false),
                (format!("POST /api/desktop/other HTTP/1.1\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Length: {big}\r\n\r\n"), false),
                (format!("POST /api/desktop/action HTTP/1.1\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Length: {}\r\n\r\n", MAX_ACTION_BODY_BYTES + 1), false),
                (format!("PUT {VOICE_MODELS_PATH}/a HTTP/1.1\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Length: {big}\r\n\r\n"), true),
                (format!("PUT {VOICE_MODELS_PATH}/a HTTP/1.1\r\nX-Bosun-Desktop-Token: wrong\r\nContent-Length: {big}\r\n\r\n"), false),
            ];
            for (head, accepted) in cases {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                let send_body = accepted;
                let head_for_client = head.clone();
                let client = tokio::spawn(async move {
                    let mut stream = TcpStream::connect(addr).await.unwrap();
                    stream.write_all(head_for_client.as_bytes()).await.unwrap();
                    if send_body {
                        let chunk = vec![b'a'; 1 << 20];
                        let mut left = big;
                        while left > 0 {
                            let n = left.min(chunk.len());
                            stream.write_all(&chunk[..n]).await.unwrap();
                            left -= n;
                        }
                    }
                    stream
                });
                let (mut server_side, _) = listener.accept().await.unwrap();
                let parsed = read_http_request(&mut server_side, token).await;
                match (accepted, parsed) {
                    (true, Ok(Some(req))) => assert_eq!(req.body.len(), big),
                    (false, Err(reason)) => assert_eq!(reason, "body too large", "{head}"),
                    (expected, other) => panic!(
                        "accepted={expected} but got {:?} for {head}",
                        other.map(|r| r.map(|req| req.body.len()))
                    ),
                }
                let _ = client.await;
            }
        });
    }

    #[test]
    fn a_publish_step_reads_its_fields_and_never_prints_the_key() {
        let read = |body: Value| serde_json::from_value::<DesktopBridgeAction>(body).unwrap();
        let publish = json!({ "kind": "websitePublish", "step": "publish", "threadId": "thr_1", "artifactId": "art_1", "version": 2, "digest": "d" });
        assert!(matches!(
            read(publish),
            DesktopBridgeAction::WebsitePublish { step: PublishStep::Publish { ref artifact_id, version: 2, .. } } if artifact_id == "art_1"
        ));
        let save = read(json!({ "kind": "websitePublish", "step": "saveKey", "key": "synthetic-local-test-key" }));
        assert!(!format!("{save:?}").contains("synthetic"));
        assert!(matches!(save, DesktopBridgeAction::WebsitePublish { step: PublishStep::SaveKey { .. } }));
    }

    #[test]
    fn a_publishing_key_never_comes_back_to_the_page() {
        const KEY: &str = "synthetic-local-test-key";
        let web = tempfile::tempdir().unwrap();
        std::fs::write(web.path().join("index.html"), "<!doctype html><html><head></head></html>").unwrap();
        let bridge = RuntimeBridge::new(
            ClientEngine::new_live(bosun_client_core::LiveEngineConfig {
                credentials: Arc::new(bosun_client_core::MemoryCredentialStore::new()),
                account_id: Some("acc_publish".into()),
                email: Some("publish@example.test".into()),
                ..Default::default()
            })
            .unwrap(),
        )
        .unwrap();
        let host = DesktopWebHost::start(&bridge, web.path().to_owned()).unwrap();
        let (addr, token) = (host.addr(), host.token_for_test().to_owned());
        let send = |token: &str, step: Value| {
            let mut body = json!({ "kind": "websitePublish" });
            body.as_object_mut().unwrap().extend(step.as_object().unwrap().clone());
            let body = body.to_string();
            let request = format!(
                "POST /api/desktop/action HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                addr.port(),
                body.len()
            );
            let (status, _, resp) = bridge.block_on(raw_http(addr, &request));
            assert!(!resp.contains(KEY));
            (status, resp)
        };
        // Without the app's own token, which no artifact page has, nothing happens.
        assert!(send("wrong", json!({ "step": "saveKey", "key": KEY })).0 >= 400);
        let configured = || serde_json::from_str::<Value>(&send(&token, json!({ "step": "status" })).1).unwrap()["outcome"]["configured"].clone();
        assert_eq!(configured(), false);
        assert_eq!(send(&token, json!({ "step": "saveKey", "key": KEY })).0, 200);
        assert_eq!(configured(), true);
        assert_eq!(send(&token, json!({ "step": "deleteKey" })).0, 200);
        assert_eq!(configured(), false);
        // Without one it is about the service, and never about a missing key.
        let (status, resp) = send(&token, json!({ "step": "preview", "threadId": "thr_1", "artifactId": "art_1", "version": 1 }));
        assert_eq!((status, serde_json::from_str::<Value>(&resp).unwrap()["code"].as_str()), (400, Some("offline")));
    }

    #[test]
    fn the_folder_chooser_belongs_to_a_host_with_a_window() {
        let web = tempfile::tempdir().unwrap();
        std::fs::write(web.path().join("index.html"), "<!doctype html><html><head></head></html>").unwrap();
        let bridge = RuntimeBridge::new(ClientEngine::new_demo()).unwrap();
        let host = DesktopWebHost::start(&bridge, web.path().to_owned()).unwrap();
        let (addr, token) = (host.addr(), host.token_for_test().to_owned());
        let choose = async || -> (u16, Value) {
            let body = json!({ "kind": "chooseLocalFolder", "machineId": "nobody" }).to_string();
            let (status, _, resp) = raw_http(
                addr,
                &format!(
                    "POST /api/desktop/action HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Bosun-Desktop-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    addr.port(),
                    body.len()
                ),
            )
            .await;
            (status, serde_json::from_str(&resp).unwrap())
        };

        // Nobody would ever answer.
        let (status, resp) = bridge.block_on(choose());
        assert_eq!((status, &resp["code"]), (400, &json!("unsupported")));

        let mut requests = host.folder_requests().unwrap();
        assert!(host.folder_requests().is_none());
        bridge.block_on(async {
            let mut ask = async |answer: Option<PathBuf>| {
                let window = async { requests.recv().await.unwrap().send(answer).unwrap() };
                tokio::join!(choose(), window).0
            };
            let (status, resp) = ask(None).await;
            assert_eq!((status, &resp["outcome"]), (200, &json!({ "kind": "localFolder", "projectId": null })));
            let (status, resp) = ask(Some(web.path().to_owned())).await;
            assert_eq!((status, &resp["code"]), (400, &json!("unknown_target")));
        });
    }
}
