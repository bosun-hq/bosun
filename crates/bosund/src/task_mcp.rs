//! Embedded loopback Streamable-HTTP MCP server (`mcp_servers.bosun`) exposing
//! Bosun's task orchestration tools (`list_targets`, `spawn_task`, `spawn_tasks`,
//! `task_status`, `send_to_task`, `send_to_peer`, `read_peer_inbox`, `cancel_task`,
//! `retry_task`, `read_ref`) directly to Codex and Claude runtime sessions.
//!
//! Security properties:
//! - Binds strictly to `127.0.0.1:0` (ephemeral loopback port).
//! - Rejects any request whose `Host` is not `127.0.0.1:<port>` (`403`).
//! - Rejects any cross-origin `Origin` header (`403`).
//! - Authenticates every request with a per-thread random bearer token via constant-time
//!   comparison (`404` on mismatch) and rejects non-`POST` methods (`405 Allow: POST`, except
//!   `DELETE /mcp` teardown returning `200`).
//! - Enforces signed daemon authorization (`Bosun 子任务授权`, `data.native = null`) with
//!   explicit profile binding (`agy_native_default`) whenever caller mode is not `full_access`
//!   or any spawned child uses a profile runtime.

use chrono::Utc;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{debug, warn};

use crate::approvals::{
    build_approval_request_record, build_approval_resolved_record, compute_bind_digest, same_bind,
    sha256_b64u, ApprovalChoice, ApprovalResolution, ApprovalScope, ApprovalType,
    PendingApprovalDetails,
};
use crate::crypto::{b64u, canonicalize_value, random_bytes, thread_id_of};
use crate::engine::{
    emit_task_card_if_tracked_with_run, gen_id, provision_child_thread_for_subtask,
    ChildThreadProvisionInput, EngineShared, PendingRemoteSpawn,
};
use crate::orchestration::Orchestrator;
use crate::protocol::{
    Checkpoint, PermissionMode, QueueVia, RecordBody, RuntimeId, TaskSpawnRequest,
};
use crate::runtimes::{new_interaction_id, TaskMcpEndpointConfig};
use crate::thread_ops::{
    normalize_permission_mode, parse_model_effort, permission_mode_wire_str,
    profile_for_runtime,
};

pub const TASK_MCP_NAME: &str = "bosun";
pub const TASK_TOOL_TIMEOUT_SEC: u64 = 180;
const TASK_APPROVAL_TIMEOUT: Duration = Duration::from_secs(TASK_TOOL_TIMEOUT_SEC - 5);
const MAX_HTTP_HEADER_BYTES: usize = 32 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_SPAWN_TEXT_BYTES: usize = 64 * 1024;
const MAX_BATCH_TASKS: usize = 16;

pub const ORCHESTRATION_GUIDANCE: &str = "Bosun orchestration v1\n\
Follow system instructions and the user's explicit directions before this guidance.\n\
Child completion wakes you. Yield and do not poll.\n\
A child must not spawn another task.\n\
Keep secrets out of task text and schemas.\n\
A failed check is a result. Report it with the outcome.\n\
If you are the parent, fix small findings yourself.\n";

pub const BOSUN_TASK_TOOLS: &[&str] = &[
    "list_targets",
    "spawn_task",
    "spawn_tasks",
    "task_status",
    "send_to_task",
    "send_to_peer",
    "read_peer_inbox",
    "cancel_task",
    "retry_task",
    "read_ref",
];

pub fn is_bosun_task_tool(name: &str) -> bool {
    BOSUN_TASK_TOOLS.contains(&name)
}

#[derive(Debug, Clone)]
pub struct ActiveTurnBinding {
    pub thread_id: String,
    pub run_id: String,
    pub mode: PermissionMode,
    pub runtime_gen: String,
    pub is_child: bool,
    pub task_id: Option<String>,
    pub attempt_id: Option<String>,
}

#[derive(Debug, Clone)]
struct ActiveMcpTurn {
    binding: ActiveTurnBinding,
    ended: watch::Sender<Option<&'static str>>,
}

#[derive(Debug, Clone)]
struct ThreadMcpSlot {
    thread_id: String,
    token: String,
    catalog_id: String,
    is_child: bool,
    active_turn: Option<ActiveMcpTurn>,
}

/// Embedded loopback HTTP MCP server shared across all threads in a running daemon.
pub struct TaskMcpServer {
    addr: SocketAddr,
    shared: Arc<EngineShared>,
    slots_by_thread: Mutex<HashMap<String, ThreadMcpSlot>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

/// RAII guard clearing the active turn binding on a thread's MCP slot once the turn ends.
pub struct TaskMcpTurnGuard {
    server: Arc<TaskMcpServer>,
    thread_id: String,
    run_id: String,
}

impl TaskMcpTurnGuard {
    pub(crate) fn finish(self, reason: &'static str) {
        self.server.end_turn(&self.thread_id, &self.run_id, reason);
    }
}

impl Drop for TaskMcpTurnGuard {
    fn drop(&mut self) {
        self.server.end_turn(&self.thread_id, &self.run_id, "turn_ended");
    }
}

impl TaskMcpServer {
    /// Starts the loopback Streamable-HTTP MCP server on `127.0.0.1:0`.
    pub(crate) async fn start(
        shared: Arc<EngineShared>,
        shutdown_rx: watch::Receiver<bool>,
    ) -> Result<Arc<Self>, std::io::Error> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = Arc::new(Self {
            addr,
            shared,
            slots_by_thread: Mutex::new(HashMap::new()),
            handle: Mutex::new(None),
        });

        let accept_server = Arc::clone(&server);
        let mut accept_shutdown = shutdown_rx;
        let handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = accept_shutdown.changed() => {
                        if changed.is_err() || *accept_shutdown.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let conn_server = Arc::clone(&accept_server);
                                let conn_shutdown = accept_shutdown.clone();
                                tokio::spawn(async move {
                                    handle_http_connection(conn_server, stream, conn_shutdown).await;
                                });
                            }
                            Err(err) => {
                                warn!(error = %err, "task_mcp accept error");
                                tokio::time::sleep(Duration::from_millis(50)).await;
                            }
                        }
                    }
                }
            }
        });
        *server.handle.lock().unwrap() = Some(handle);
        debug!(addr = %addr, "task_mcp loopback server started");
        Ok(server)
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.addr.port())
    }

    /// Returns (or creates) the persistent loopback MCP endpoint config for `thread_id`.
    pub fn ensure_thread_endpoint(&self, thread_id: &str, is_child: bool) -> TaskMcpEndpointConfig {
        let mut guard = self.slots_by_thread.lock().unwrap();
        let slot = guard
            .entry(thread_id.to_owned())
            .or_insert_with(|| ThreadMcpSlot {
                thread_id: thread_id.to_owned(),
                token: b64u(&random_bytes::<32>()),
                catalog_id: b64u(&random_bytes::<16>()),
                is_child,
                active_turn: None,
            });
        slot.is_child = is_child;
        TaskMcpEndpointConfig {
            url: self.url(),
            auth_header: format!("Bearer {}", slot.token),
            catalog_id: slot.catalog_id.clone(),
            guidance: ORCHESTRATION_GUIDANCE.to_owned(),
            is_child,
        }
    }

    /// Marks `binding` as the live active turn on `thread_id`'s MCP slot, returning an RAII guard.
    pub fn begin_turn(
        self: &Arc<Self>,
        binding: ActiveTurnBinding,
    ) -> (TaskMcpEndpointConfig, TaskMcpTurnGuard) {
        let endpoint = self.ensure_thread_endpoint(&binding.thread_id, binding.is_child);
        let thread_id = binding.thread_id.clone();
        let run_id = binding.run_id.clone();
        {
            let mut guard = self.slots_by_thread.lock().unwrap();
            if let Some(slot) = guard.get_mut(&thread_id) {
                slot.is_child = binding.is_child;
                let next = ActiveMcpTurn { binding, ended: watch::Sender::new(None) };
                if let Some(old) = slot.active_turn.replace(next) {
                    old.ended.send_replace(Some("turn_ended"));
                }
            }
        }
        let turn_guard = TaskMcpTurnGuard {
            server: Arc::clone(self),
            thread_id,
            run_id,
        };
        (endpoint, turn_guard)
    }

    fn end_turn(&self, thread_id: &str, run_id: &str, reason: &'static str) {
        let mut guard = self.slots_by_thread.lock().unwrap();
        if let Some(slot) = guard.get_mut(thread_id) {
            if slot
                .active_turn
                .as_ref()
                .is_some_and(|t| t.binding.run_id == run_id)
            {
                if let Some(turn) = slot.active_turn.take() {
                    turn.ended.send_replace(Some(reason));
                }
            }
        }
    }

    pub fn remove_thread(&self, thread_id: &str) {
        let slot = self.slots_by_thread.lock().unwrap().remove(thread_id);
        if let Some(turn) = slot.and_then(|slot| slot.active_turn) {
            turn.ended.send_replace(Some("thread_deleted"));
        }
    }

    pub fn check_catalog(&self, thread_id: &str, catalog_id: &str) -> bool {
        self.slots_by_thread
            .lock()
            .unwrap()
            .get(thread_id)
            .is_some_and(|s| same_bind(&s.catalog_id, catalog_id))
    }

    fn authenticate_bearer(&self, auth_header: &str) -> Option<ThreadMcpSlot> {
        let provided = auth_header.strip_prefix("Bearer ")?;
        if provided.is_empty() {
            return None;
        }
        let guard = self.slots_by_thread.lock().unwrap();
        for slot in guard.values() {
            if same_bind(&slot.token, provided) {
                return Some(slot.clone());
            }
        }
        None
    }

    fn refresh_slot(&self, thread_id: &str) -> Option<ThreadMcpSlot> {
        self.slots_by_thread.lock().unwrap().get(thread_id).cloned()
    }

    pub fn stop(&self) {
        if let Some(handle) = self.handle.lock().unwrap().take() {
            handle.abort();
        }
    }
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency HTTP/1.1 Loopback Transport
// ---------------------------------------------------------------------------

struct ParsedHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(
    reader: &mut BufReader<TcpStream>,
) -> Result<Option<ParsedHttpRequest>, &'static str> {
    let mut request_line = String::new();
    let n = reader
        .read_line(&mut request_line)
        .await
        .map_err(|_| "io_error")?;
    if n == 0 {
        return Ok(None);
    }
    if request_line.len() > 8192 {
        return Err("header_too_large");
    }
    let trimmed = request_line.trim_end_matches(['\r', '\n']);
    let mut parts = trimmed.split_whitespace();
    let method = parts.next().ok_or("bad_request")?.to_owned();
    let path = parts.next().ok_or("bad_request")?.to_owned();
    let _version = parts.next().ok_or("bad_request")?;

    let mut headers = HashMap::new();
    let mut total_header_bytes = request_line.len();
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).await.map_err(|_| "io_error")?;
        if read == 0 {
            return Err("unexpected_eof");
        }
        total_header_bytes += read;
        if total_header_bytes > MAX_HTTP_HEADER_BYTES {
            return Err("header_too_large");
        }
        let stripped = line.trim_end_matches(['\r', '\n']);
        if stripped.is_empty() {
            break;
        }
        if let Some((k, v)) = stripped.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }

    if headers
        .get("expect")
        .is_some_and(|v| v.eq_ignore_ascii_case("100-continue"))
    {
        let _ = reader.get_mut().write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await;
        let _ = reader.get_mut().flush().await;
    }

    let is_chunked = headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));

    let mut body = Vec::new();
    if is_chunked {
        loop {
            let mut size_line = String::new();
            let read = reader
                .read_line(&mut size_line)
                .await
                .map_err(|_| "io_error")?;
            if read == 0 {
                return Err("unexpected_eof");
            }
            let size_hex = size_line
                .trim()
                .split(';')
                .next()
                .unwrap_or("")
                .trim();
            let chunk_len = usize::from_str_radix(size_hex, 16).map_err(|_| "bad_chunk")?;
            if chunk_len == 0 {
                // Consume trailing headers / CRLF
                loop {
                    let mut trailer = String::new();
                    let r = reader
                        .read_line(&mut trailer)
                        .await
                        .map_err(|_| "io_error")?;
                    if r == 0 || trailer.trim_end_matches(['\r', '\n']).is_empty() {
                        break;
                    }
                }
                break;
            }
            if body.len().saturating_add(chunk_len) > MAX_HTTP_BODY_BYTES {
                return Err("body_too_large");
            }
            let start = body.len();
            body.resize(start + chunk_len, 0);
            reader
                .read_exact(&mut body[start..])
                .await
                .map_err(|_| "io_error")?;
            let mut crlf = [0u8; 2];
            reader.read_exact(&mut crlf).await.map_err(|_| "io_error")?;
        }
    } else if let Some(cl) = headers.get("content-length") {
        let len: usize = cl.parse().map_err(|_| "bad_content_length")?;
        if len > MAX_HTTP_BODY_BYTES {
            return Err("body_too_large");
        }
        body.resize(len, 0);
        if len > 0 {
            reader.read_exact(&mut body).await.map_err(|_| "io_error")?;
        }
    }

    Ok(Some(ParsedHttpRequest {
        method,
        path,
        headers,
        body,
    }))
}

async fn write_http_response<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
    keep_alive: bool,
) -> std::io::Result<()> {
    let conn = if keep_alive { "keep-alive" } else { "close" };
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: {conn}\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    writer.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        writer.write_all(body).await?;
    }
    writer.flush().await
}

async fn wait_peer_disconnect(stream: &TcpStream) {
    let mut buf = [0u8; 1];
    loop {
        match stream.peek(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {
                // Unexpected pipelined bytes from a live peer: do not treat as disconnect.
                std::future::pending::<()>().await;
            }
        }
    }
}

struct McpRpcOutcome {
    response: Value,
    pending_receipt: Option<(String, Vec<crate::engine::PendingTaskStatusReceipt>)>,
}

async fn handle_http_connection(
    server: Arc<TaskMcpServer>,
    stream: TcpStream,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut reader = BufReader::new(stream);
    let expected_host = format!("127.0.0.1:{}", server.port());
    let expected_origin = format!("http://127.0.0.1:{}", server.port());

    loop {
        let req_opt = tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            res = read_http_request(&mut reader) => {
                match res {
                    Ok(Some(r)) => Some(r),
                    Ok(None) => None,
                    Err(code) => {
                        let status = if code == "body_too_large" { 413 } else { 400 };
                        let _ = write_http_response(reader.get_mut(), status, "Bad Request", &[], b"", false).await;
                        None
                    }
                }
            }
        };
        let Some(req) = req_opt else {
            break;
        };

        let keep_alive = !req
            .headers
            .get("connection")
            .is_some_and(|v| v.eq_ignore_ascii_case("close"));

        // 1. Strict Host & Origin checks (mirroring apps/bosund/src/subtasks/mcp.ts).
        let host_ok = req
            .headers
            .get("host")
            .is_some_and(|h| h.eq_ignore_ascii_case(&expected_host));
        let origin_ok = req
            .headers
            .get("origin")
            .is_none_or(|o| o.eq_ignore_ascii_case(&expected_origin));
        if !host_ok || !origin_ok {
            debug!(
                host = ?req.headers.get("host"),
                has_origin = req.headers.contains_key("origin"),
                "task_mcp rejected request due to host/origin mismatch"
            );
            let _ = write_http_response(reader.get_mut(), 403, "Forbidden", &[], b"", false).await;
            break;
        }

        // 2. Strict path & bearer authentication.
        let path_only = req.path.split('?').next().unwrap_or(&req.path);
        if path_only != "/mcp" {
            let _ = write_http_response(reader.get_mut(), 404, "Not Found", &[], b"", keep_alive)
                .await;
            if !keep_alive {
                break;
            }
            continue;
        }
        let Some(auth_val) = req.headers.get("authorization") else {
            let _ = write_http_response(reader.get_mut(), 404, "Not Found", &[], b"", keep_alive)
                .await;
            if !keep_alive {
                break;
            }
            continue;
        };
        let Some(slot) = server.authenticate_bearer(auth_val) else {
            let _ = write_http_response(reader.get_mut(), 404, "Not Found", &[], b"", keep_alive)
                .await;
            if !keep_alive {
                break;
            }
            continue;
        };

        // 3. HTTP method routing.
        if req.method == "DELETE" {
            let _ = write_http_response(
                reader.get_mut(),
                200,
                "OK",
                &[("Content-Type", "application/json; charset=utf-8")],
                b"{}",
                keep_alive,
            )
            .await;
            if !keep_alive {
                break;
            }
            continue;
        }
        if req.method != "POST" {
            let _ = write_http_response(
                reader.get_mut(),
                405,
                "Method Not Allowed",
                &[("Allow", "POST")],
                b"",
                keep_alive,
            )
            .await;
            if !keep_alive {
                break;
            }
            continue;
        }

        // 4. Parse JSON-RPC 2.0 payload.
        let frame: Value = match serde_json::from_slice::<Value>(&req.body) {
            Ok(v) if v.is_object() => v,
            _ => {
                let err_body = serde_json::to_vec(&json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": "Parse error" }
                }))
                .unwrap_or_default();
                let _ = write_http_response(
                    reader.get_mut(),
                    200,
                    "OK",
                    &[("Content-Type", "application/json; charset=utf-8")],
                    &err_body,
                    keep_alive,
                )
                .await;
                if !keep_alive {
                    break;
                }
                continue;
            }
        };

        let id = frame.get("id").cloned();
        let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
        let params = frame.get("params").cloned().unwrap_or_else(|| json!({}));

        // JSON-RPC notifications (no `id`) -> 202 Accepted.
        if id.is_none() || matches!(id, Some(Value::Null)) && method.starts_with("notifications/") {
            let _ = write_http_response(reader.get_mut(), 202, "Accepted", &[], b"", keep_alive)
                .await;
            if !keep_alive {
                break;
            }
            continue;
        }
        let req_id = id.unwrap_or(Value::Null);

        let watch_disconnect = reader.buffer().is_empty();
        let outcome = tokio::select! {
            biased;
            _ = wait_peer_disconnect(reader.get_ref()), if watch_disconnect => {
                // Peer dropped the TCP socket while the tool call was in flight: abort without
                // registering any delivery receipt or skipping the real handoff!
                break;
            }
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            res = handle_mcp_rpc(&server, &slot, req_id, method, params) => res,
        };
        let reply_bytes = serde_json::to_vec(&outcome.response).unwrap_or_else(|_| b"{}".to_vec());
        if let Some((ref token, ref entries)) = outcome.pending_receipt {
            // Register pending runtime-confirmed receipt ONLY after verifying the socket is live
            // and before flushing so a fast runtime ToolCallEnd cannot race ahead of registration;
            // roll back immediately if the HTTP write fails!
            crate::engine::register_pending_task_status_receipt(
                &server.shared,
                token.clone(),
                entries.clone(),
            );
        }
        if write_http_response(
            reader.get_mut(),
            200,
            "OK",
            &[("Content-Type", "application/json; charset=utf-8")],
            &reply_bytes,
            keep_alive,
        )
        .await
        .is_err()
        {
            if let Some((ref token, _)) = outcome.pending_receipt {
                if let Ok(mut pending) = server.shared.pending_task_status_receipts.lock() {
                    pending.remove(token);
                }
            }
            break;
        }
        if !keep_alive {
            break;
        }
    }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 MCP Method Dispatch
// ---------------------------------------------------------------------------

async fn handle_mcp_rpc(
    server: &Arc<TaskMcpServer>,
    slot: &ThreadMcpSlot,
    id: Value,
    method: &str,
    params: Value,
) -> McpRpcOutcome {
    let plain = |response: Value| McpRpcOutcome {
        response,
        pending_receipt: None,
    };
    match method {
        "initialize" => {
            let protocol_version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2025-03-26");
            plain(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": protocol_version,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": TASK_MCP_NAME, "version": "0.1.0" },
                }
            }))
        }
        "ping" => plain(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        })),
        "tools/list" => plain(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": build_tool_catalog(),
                "_meta": { "bosunEndpoint": slot.catalog_id },
            }
        })),
        "tools/call" => {
            let tool_name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if !is_bosun_task_tool(tool_name) {
                return plain(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": format!("Unknown tool: {tool_name}") }
                }));
            }
            let (result, pending_receipt) =
                execute_bosun_tool(server, &slot.thread_id, tool_name, args).await;
            McpRpcOutcome {
                response: json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": result,
                }),
                pending_receipt,
            }
        }
        _ => plain(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {method}") }
        })),
    }
}

fn mcp_ok(payload: Value) -> Value {
    json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into()),
        }]
    })
}

fn mcp_err(code: &str, message: Option<&str>) -> Value {
    let body = match message {
        Some(msg) => json!({ "error": code, "message": msg }),
        None => json!({ "error": code }),
    };
    json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string(&body).unwrap_or_else(|_| "{\"error\":\"failed\"}".into()),
        }],
        "isError": true,
    })
}

fn build_tool_catalog() -> Value {
    let spawn_task_props = json!({
        "target": { "type": "string", "description": "Target machine device ID (from list_targets or orchestration prompt)." },
        "project": { "type": "string", "description": "Registered project ID on target machine." },
        "runtime": { "type": "string", "enum": ["codex", "claude", "agy"], "description": "Runtime ID to execute this child task." },
        "text": { "type": "string", "description": "Clear instruction for the child agent." },
        "model": { "type": "string", "description": "Optional model override." },
        "mode": { "type": "string", "enum": ["read_only", "approval_required", "auto", "auto_edit", "full_access"], "description": "Optional permission mode." },
        "effort": { "type": "string", "enum": ["low", "medium", "high", "max", "xhigh"] },
        "isolation": { "type": "string", "enum": ["shared", "worktree"], "description": "Shorthand workspace isolation mode." },
        "workspace": { "type": "string", "enum": ["shared", "worktree"] },
        "base": { "type": "string", "description": "Optional base git ref when using worktree isolation." },
        "dependsOn": { "type": "array", "items": { "type": "string" } },
        "peers": { "type": "array", "items": { "type": "string" }, "description": "Peer task IDs or intra-batch clientKeys this child may message." }
    });

    let mut batch_entry_props = spawn_task_props.as_object().cloned().unwrap_or_default();
    batch_entry_props.insert(
        "clientKey".into(),
        json!({ "type": "string", "description": "Optional batch-local alias referenced by sibling dependsOn or peers." }),
    );
    batch_entry_props.insert(
        "include".into(),
        json!({ "type": "string", "enum": ["results", "none"] }),
    );

    json!([
        {
            "name": "list_targets",
            "description": "List available machines, projects, and runtimes that can execute subtasks.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "spawn_task",
            "description": "Spawn one Bosun subtask on a target machine, project, and runtime. Child completion wakes you automatically with a [result of <task>] message; yield and do not poll.",
            "inputSchema": {
                "type": "object",
                "properties": spawn_task_props,
                "required": ["target", "project", "runtime", "text"]
            }
        },
        {
            "name": "spawn_tasks",
            "description": "Spawn a batch of Bosun subtasks atomically (optionally connected via clientKey peers or dependsOn). End your turn after spawning; each outcome arrives later as a [result of <task>] message.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tasks": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_BATCH_TASKS,
                        "items": {
                            "type": "object",
                            "properties": Value::Object(batch_entry_props),
                            "required": ["target", "project", "runtime", "text"]
                        }
                    }
                },
                "required": ["tasks"]
            }
        },
        {
            "name": "task_status",
            "description": "Check current status and results of subtasks owned by this thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tasks": { "type": "array", "items": { "type": "string" } },
                    "wait": {
                        "type": "object",
                        "properties": {
                            "until": { "type": "string", "enum": ["any", "all"] },
                            "timeoutSec": { "type": "number" }
                        }
                    }
                }
            }
        },
        {
            "name": "send_to_task",
            "description": "Send a follow-up message to an active subtask.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task": { "type": "string" },
                    "text": { "type": "string" },
                    "steer": { "type": "boolean" }
                },
                "required": ["task", "text"]
            }
        },
        {
            "name": "send_to_peer",
            "description": "Send a peer-to-peer message to an allowed sibling subtask.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to": { "type": "string" },
                    "text": { "type": "string" }
                },
                "required": ["to", "text"]
            }
        },
        {
            "name": "read_peer_inbox",
            "description": "Read unread peer messages sent to this subtask.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "cancel_task",
            "description": "Cancel a running subtask owned by this thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["task"]
            }
        },
        {
            "name": "retry_task",
            "description": "Retry a failed or cancelled subtask with a new attempt.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task": { "type": "string" },
                    "text": { "type": "string" },
                    "mode": { "type": "string", "enum": ["read_only", "approval_required", "auto", "auto_edit", "full_access"] }
                },
                "required": ["task"]
            }
        },
        {
            "name": "read_ref",
            "description": "Read a stored context reference by ID.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" }
                },
                "required": ["id"]
            }
        }
    ])
}

// ---------------------------------------------------------------------------
// Tool Execution Logic
// ---------------------------------------------------------------------------

async fn execute_bosun_tool(
    server: &Arc<TaskMcpServer>,
    thread_id: &str,
    tool_name: &str,
    args: Value,
) -> (Value, Option<(String, Vec<crate::engine::PendingTaskStatusReceipt>)>) {
    let Some(slot) = server.refresh_slot(thread_id) else {
        return (mcp_err("declined", Some("Unknown MCP session")), None);
    };
    let Some(turn) = slot.active_turn else {
        return (mcp_err("declined", Some("No active turn on this thread")), None);
    };
    let mut caller = turn.binding;
    caller.mode = server
        .shared
        .permissions
        .effective_thread_mode(&caller.thread_id, caller.mode);

    match tool_name {
        "list_targets" => (handle_list_targets(&server.shared), None),
        "spawn_task" => {
            let batch = json!({ "tasks": [args] });
            (
                handle_spawn_batch(server, &caller, turn.ended.subscribe(), "spawn_task", batch, true).await,
                None,
            )
        }
        "spawn_tasks" => (
            handle_spawn_batch(server, &caller, turn.ended.subscribe(), "spawn_tasks", args, false).await,
            None,
        ),
        "task_status" => handle_task_status(&server.shared, &caller, args).await,
        "send_to_task" => (handle_send_to_task(&server.shared, &caller, args).await, None),
        "send_to_peer" => (handle_send_to_peer(&server.shared, &caller, args), None),
        "read_peer_inbox" => (handle_read_peer_inbox(&server.shared, &caller), None),
        "cancel_task" => (handle_cancel_task(&server.shared, &caller, args).await, None),
        "retry_task" => (handle_retry_task(&server.shared, &caller, args).await, None),
        "read_ref" => (handle_read_ref(&server.shared, &caller, args), None),
        _ => (mcp_err("unknown_tool", None), None),
    }
}

pub(crate) fn handle_list_targets(shared: &EngineShared) -> Value {
    let (machine_name, disabled_runtimes, trusted_auto_accept) = {
        let cfg = shared.config.lock().unwrap();
        let name = if cfg.machine_name.trim().is_empty() {
            "This machine".to_owned()
        } else {
            cfg.machine_name.clone()
        };
        (
            name,
            cfg.disabled_runtimes.clone(),
            cfg.trusted_auto_accept,
        )
    };
    let projects: Vec<Value> = shared
        .projects
        .list()
        .into_iter()
        .map(|p| {
            json!({
                "id": p.id,
                "name": p.name,
                "path": p.path,
            })
        })
        .collect();

    let discovered = shared.cached_runtimes.lock().unwrap().clone();
    let runtimes: Vec<Value> = if !discovered.is_empty() {
        discovered
            .into_iter()
            .filter(|rt| !disabled_runtimes.iter().any(|d| d == rt.id.as_str()))
            .filter(|rt| rt.installed)
            .map(|rt| {
                let models: Vec<String> = rt
                    .summary
                    .models
                    .unwrap_or_default()
                    .into_iter()
                    .map(|mo| mo.id)
                    .collect();
                let logged_in = rt.summary.login == crate::protocol::LoginState::LoggedIn;
                let mut m = Map::new();
                m.insert("id".into(), json!(rt.id.as_str()));
                m.insert("models".into(), json!(models));
                m.insert("loggedIn".into(), json!(logged_in));
                m.insert("limited".into(), json!(false));
                if let Some(prof) = profile_for_runtime(rt.id) {
                    m.insert("profile".into(), json!(prof));
                    m.insert("userApproval".into(), json!(true));
                }
                Value::Object(m)
            })
            .collect()
    } else {
        RuntimeId::ALL
            .iter()
            .copied()
            .filter(|rt| !disabled_runtimes.iter().any(|d| d == rt.as_str()))
            .map(|rt| {
                let mut m = Map::new();
                m.insert("id".into(), json!(rt.as_str()));
                m.insert("models".into(), json!([]));
                m.insert("loggedIn".into(), json!(true));
                m.insert("limited".into(), json!(false));
                if let Some(prof) = profile_for_runtime(rt) {
                    m.insert("profile".into(), json!(prof));
                    m.insert("userApproval".into(), json!(true));
                }
                Value::Object(m)
            })
            .collect()
    };

    let mut machines = vec![json!({
        "id": shared.identity.device,
        "name": machine_name,
        "self": true,
        "online": true,
        "policy": if trusted_auto_accept { "accept" } else { "ask" },
        "projects": projects,
        "runtimes": runtimes,
    })];

    if let Some(orch) = shared.current_orchestrator() {
        let current_account = shared.current_account_id();
        let active_list = shared.terminal_device_list.lock().ok().map(|l| l.clone());
        let allow_legacy = shared.active_route() == crate::upgrade::DirectRouteTarget::Local;
        let expected_key = active_list
            .as_ref()
            .and_then(|l| l.account_key_for_publication(allow_legacy))
            .map(str::to_owned);
        let peer_inventories = shared.peer_inventories.lock().unwrap().clone();
        let now_ms = Utc::now().timestamp_millis();
        let (_auto, _cap, known) = orch.policy_snapshot();
        for peer in known {
            if peer.device_id == shared.identity.device || !peer.active {
                continue;
            }
            // Only advertise remote peers with a verified, published DiscoveryEnvelope matching
            // the active account and key (parity with TS `InventoryPublisher::taskTargets`).
            let Some(peer_inv) = peer_inventories.get(&peer.device_id) else {
                continue;
            };
            if peer_inv.account != current_account {
                continue;
            }
            if let Some(ref exp_key) = expected_key {
                if &peer_inv.key != exp_key {
                    continue;
                }
            }
            if let Some(ref list) = active_list {
                if list
                    .require_active(&peer.device_id, Some(crate::crypto::DeviceRole::Machine))
                    .is_err()
                {
                    continue;
                }
            }
            if let Some(entry) = build_remote_peer_target_json(
                shared,
                &peer.device_id,
                &peer_inv.inventory,
                now_ms,
            ) {
                machines.push(entry);
            }
        }
    }

    mcp_ok(json!({ "machines": machines }))
}

fn build_remote_peer_target_json(
    shared: &EngineShared,
    device_id: &str,
    inv: &Value,
    now_ms: i64,
) -> Option<Value> {
    let obj = inv.as_object()?;
    let peer_name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(device_id);

    let peer_projects: Vec<Value> = obj
        .get("projects")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|p| {
                    let p_obj = p.as_object()?;
                    let id = p_obj.get("id").and_then(Value::as_str)?.trim();
                    let name = p_obj.get("name").and_then(Value::as_str)?.trim();
                    if id.is_empty() || name.is_empty() {
                        return None;
                    }
                    let mut out = Map::new();
                    out.insert("id".into(), json!(id));
                    out.insert("name".into(), json!(name));
                    if let Some(path) = p_obj
                        .get("path")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        out.insert("path".into(), json!(path));
                    }
                    Some(Value::Object(out))
                })
                .collect()
        })
        .unwrap_or_default();

    let disabled: HashSet<String> = inv
        .pointer("/machineSettings/runtimePreferences/disabled")
        .or_else(|| inv.pointer("/runtimePreferences/disabled"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let advertises_profile_children = obj
        .get("taskProfileChildren")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let policy = obj
        .get("policy")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|entry| {
                    entry.get("source").and_then(Value::as_str)
                        == Some(shared.identity.device.as_str())
                })
                .or_else(|| {
                    arr.iter()
                        .find(|entry| entry.get("source").and_then(Value::as_str) == Some("default"))
                })
                .and_then(|entry| entry.get("decision").and_then(Value::as_str))
        })
        .or_else(|| {
            inv.pointer("/machineSettings/taskPolicy/default/decision")
                .and_then(Value::as_str)
        })
        .filter(|d| matches!(*d, "accept" | "ask" | "reject"))
        .unwrap_or("unknown");

    let peer_runtimes: Vec<Value> = obj
        .get("runtimes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|rt| {
                    let rt_obj = rt.as_object()?;
                    let id_str = rt_obj.get("id").and_then(Value::as_str)?;
                    let rt_id = id_str.parse::<RuntimeId>().ok()?;
                    if disabled.contains(id_str) {
                        return None;
                    }
                    let models: Vec<String> = rt_obj
                        .get("models")
                        .and_then(Value::as_array)
                        .map(|m_arr| {
                            m_arr
                                .iter()
                                .filter_map(|item| {
                                    item.as_str()
                                        .or_else(|| item.get("id").and_then(Value::as_str))
                                        .map(str::to_owned)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let logged_in = rt_obj.get("login").and_then(Value::as_str) == Some("logged_in")
                        || rt_obj.get("loggedIn").and_then(Value::as_bool) == Some(true);
                    let limited = rt_obj
                        .get("limits")
                        .and_then(Value::as_array)
                        .is_some_and(|limits| {
                            limits.iter().any(|l| {
                                l.get("limited").and_then(Value::as_bool) == Some(true)
                                    && l.get("resetAt")
                                        .and_then(Value::as_i64)
                                        .is_none_or(|r| r > now_ms)
                            })
                        });
                    let mut m = Map::new();
                    m.insert("id".into(), json!(id_str));
                    m.insert("models".into(), json!(models));
                    m.insert("loggedIn".into(), json!(logged_in));
                    m.insert("limited".into(), json!(limited));
                    if let Some(prof) = profile_for_runtime(rt_id) {
                        let advertised_prof = rt_obj
                            .get("profiles")
                            .and_then(Value::as_array)
                            .is_some_and(|ps| ps.iter().any(|p| p.as_str() == Some(prof)));
                        if !advertises_profile_children
                            || !advertised_prof
                            || !matches!(policy, "accept" | "ask")
                            || peer_projects.is_empty()
                        {
                            return None;
                        }
                        m.insert("profile".into(), json!(prof));
                        m.insert("userApproval".into(), json!(true));
                    }
                    Some(Value::Object(m))
                })
                .collect()
        })
        .unwrap_or_default();

    let online = shared.direct_bridge.is_peer_online_remote(device_id)
        || shared.direct_bridge.is_peer_online_local(device_id);

    Some(json!({
        "id": device_id,
        "name": peer_name,
        "self": false,
        "online": online,
        "policy": policy,
        "projects": peer_projects,
        "runtimes": peer_runtimes,
    }))
}

struct PreparedSpawnEntry {
    task_id: String,
    attempt_id: String,
    child_thread: String,
    tnonce: String,
    child_secret: [u8; 32],
    client_key: Option<String>,
    target: String,
    project_id: String,
    runtime: RuntimeId,
    profile: Option<String>,
    effective_mode: PermissionMode,
    model: Option<String>,
    effort: Option<String>,
    text: String,
    workspace: Option<String>,
    base: Option<String>,
    raw_peers: Vec<String>,
    raw_deps: Vec<String>,
    resolved_peers: Vec<String>,
    resolved_deps: Vec<String>,
}

fn new_task_uuid() -> String {
    let mut bytes = random_bytes::<16>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // UUID version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    format!(
        "tsk_{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

fn is_wire_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn resolve_local_project_id(shared: &EngineShared, raw: &str) -> Option<String> {
    if let Some(p) = shared.projects.resolve(raw) {
        return Some(p.id);
    }
    // Unique name fallback if caller passed registered project name.
    let matches: Vec<_> = shared
        .projects
        .list()
        .into_iter()
        .filter(|p| p.name == raw)
        .collect();
    if matches.len() == 1 {
        return Some(matches[0].id.clone());
    }
    None
}

fn resolve_remote_project_id(inv: &Value, raw: &str) -> Option<String> {
    let projects = inv.get("projects").and_then(Value::as_array)?;
    for p in projects {
        if let Some(id) = p.get("id").and_then(Value::as_str) {
            if id == raw {
                return Some(id.to_owned());
            }
        }
    }
    let matches: Vec<&str> = projects
        .iter()
        .filter_map(|p| {
            let id = p.get("id").and_then(Value::as_str)?;
            let name = p.get("name").and_then(Value::as_str)?;
            (name == raw).then_some(id)
        })
        .collect();
    if matches.len() == 1 {
        Some(matches[0].to_owned())
    } else {
        None
    }
}

fn peer_policy_decision(inv: &Value, self_device: &str) -> &'static str {
    let dec = inv
        .get("policy")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|entry| entry.get("source").and_then(Value::as_str) == Some(self_device))
                .or_else(|| {
                    arr.iter()
                        .find(|entry| entry.get("source").and_then(Value::as_str) == Some("default"))
                })
                .and_then(|entry| entry.get("decision").and_then(Value::as_str))
        })
        .or_else(|| {
            inv.pointer("/machineSettings/taskPolicy/default/decision")
                .and_then(Value::as_str)
        });
    match dec {
        Some("accept") => "accept",
        Some("ask") => "ask",
        Some("reject") => "reject",
        _ => "unknown",
    }
}

fn peer_mode_cap(inv: &Value) -> PermissionMode {
    let mut cap = PermissionMode::FullAccess;
    for ptr in [
        "/machineSettings/taskPolicy/cap",
        "/machineSettings/taskPolicy/localCap",
        "/machineSettings/taskPolicy/default/maxMode",
    ] {
        if let Some(m) = inv
            .pointer(ptr)
            .and_then(Value::as_str)
            .and_then(normalize_permission_mode)
        {
            cap = PermissionMode::strictest(cap, m);
        }
    }
    cap
}

fn validate_remote_runtime_and_model(
    inv: &Value,
    runtime: RuntimeId,
    profile: Option<&str>,
    model: Option<&str>,
) -> Result<(), (&'static str, &'static str)> {
    let disabled: HashSet<&str> = inv
        .pointer("/machineSettings/runtimePreferences/disabled")
        .or_else(|| inv.pointer("/runtimePreferences/disabled"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if disabled.contains(runtime.as_str()) {
        return Err(("runtime_unavailable", "target runtime is disabled on peer"));
    }
    let Some(runtimes) = inv.get("runtimes").and_then(Value::as_array) else {
        return Err(("runtime_unavailable", "peer has no advertised runtimes"));
    };
    let Some(rt_obj) = runtimes
        .iter()
        .find(|rt| rt.get("id").and_then(Value::as_str) == Some(runtime.as_str()))
    else {
        return Err(("runtime_unavailable", "target runtime is not available on peer"));
    };

    if let Some(prof) = profile {
        let supports_profiles = inv
            .get("taskProfileChildren")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let advertised_prof = rt_obj
            .get("profiles")
            .and_then(Value::as_array)
            .is_some_and(|ps| ps.iter().any(|p| p.as_str() == Some(prof)));
        if !supports_profiles || !advertised_prof {
            return Err((
                "unsupported_target",
                "target machine does not support this execution profile",
            ));
        }
    }

    if let Some(req_model) = model {
        let advertised_models: Vec<&str> = rt_obj
            .get("models")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| m.as_str().or_else(|| m.get("id").and_then(Value::as_str)))
                    .collect()
            })
            .unwrap_or_default();
        if !advertised_models.is_empty() && !advertised_models.iter().any(|m| *m == req_model) {
            return Err((
                "runtime_unavailable",
                "requested model is not available on target machine",
            ));
        }
    }
    Ok(())
}

async fn handle_spawn_batch(
    server: &Arc<TaskMcpServer>,
    caller: &ActiveTurnBinding,
    turn_ended: watch::Receiver<Option<&'static str>>,
    tool_name: &str,
    args: Value,
    single_mode: bool,
) -> Value {
    let shared = &server.shared;
    if caller.is_child {
        return mcp_err("child_cannot_spawn", Some("A child subtask cannot spawn another task"));
    }
    if caller.mode == PermissionMode::ReadOnly {
        return mcp_err("read_only", Some("Cannot spawn subtasks in read_only mode"));
    }

    let Some(orch) = shared.current_orchestrator() else {
        return mcp_err("unavailable", Some("Orchestrator unavailable"));
    };
    let Some(queue_engine) = shared.current_queue_engine() else {
        return mcp_err("unavailable", Some("Queue engine unavailable"));
    };

    let Some(raw_tasks) = args.get("tasks").and_then(Value::as_array) else {
        return mcp_err("invalid", Some("tasks array is required"));
    };
    if raw_tasks.is_empty() || raw_tasks.len() > MAX_BATCH_TASKS {
        return mcp_err("invalid", Some("tasks must contain 1..=16 entries"));
    }

    let disabled_runtimes = shared.config.lock().unwrap().disabled_runtimes.clone();
    let account = shared.current_account_id();
    let device_list = shared.terminal_device_list.lock().unwrap().clone();
    let allow_legacy = shared.active_route() == crate::upgrade::DirectRouteTarget::Local;
    let expected_key = device_list
        .account_key_for_publication(allow_legacy)
        .map(str::to_owned);
    let peer_inventories = shared.peer_inventories.lock().unwrap().clone();

    let mut prepared: Vec<PreparedSpawnEntry> = Vec::with_capacity(raw_tasks.len());
    let mut key_to_task: HashMap<String, String> = HashMap::new();
    let mut seen_profiles: HashSet<String> = HashSet::new();

    for raw in raw_tasks {
        let Some(obj) = raw.as_object() else {
            return mcp_err("invalid", Some("task entry must be an object"));
        };
        let Some(target) = obj
            .get("target")
            .and_then(Value::as_str)
            .filter(|s| is_wire_id(s))
        else {
            return mcp_err("invalid", Some("valid target machine ID is required"));
        };
        let Some(project_raw) = obj
            .get("project")
            .and_then(Value::as_str)
            .filter(|s| is_wire_id(s))
        else {
            return mcp_err("invalid", Some("valid project ID is required"));
        };
        let Some(runtime_str) = obj.get("runtime").and_then(Value::as_str) else {
            return mcp_err("invalid", Some("runtime is required"));
        };
        let Ok(runtime) = runtime_str.parse::<RuntimeId>() else {
            return mcp_err("unsupported_target", Some("unsupported runtime"));
        };
        let Some(text) = obj
            .get("text")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty() && s.len() <= MAX_SPAWN_TEXT_BYTES)
        else {
            return mcp_err("invalid", Some("non-empty text within 64 KiB is required"));
        };

        let model = obj
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let effort = match obj.get("effort") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.trim().is_empty() => None,
            Some(Value::String(s)) => {
                if parse_model_effort(s.trim()).is_err() {
                    return mcp_err("invalid", Some("unsupported effort"));
                }
                Some(s.trim().to_owned())
            }
            Some(_) => return mcp_err("invalid", Some("effort must be a string")),
        };

        let requested_mode = match obj.get("mode") {
            None | Some(Value::Null) => caller.mode,
            Some(Value::String(s)) => match normalize_permission_mode(s) {
                Some(m) => m,
                None => return mcp_err("invalid", Some("invalid permission mode")),
            },
            Some(_) => return mcp_err("invalid", Some("mode must be a string")),
        };

        let profile = profile_for_runtime(runtime).map(str::to_owned);
        if let Some(ref p) = profile {
            seen_profiles.insert(p.clone());
        }

        let is_local = target == shared.identity.device;
        let (project_id, target_mode_cap) = if is_local {
            if disabled_runtimes.iter().any(|d| d == runtime.as_str()) {
                return mcp_err("runtime_unavailable", Some("target runtime is disabled"));
            }
            let Some(pid) = resolve_local_project_id(shared, project_raw) else {
                return mcp_err(
                    "unknown_project",
                    Some("project ID is not registered on target machine"),
                );
            };
            (pid, shared.permissions.mode_cap())
        } else {
            // Remote target validation against verified active DeviceList + DiscoveryEnvelope.
            if device_list
                .require_active(target, Some(crate::crypto::DeviceRole::Machine))
                .is_err()
            {
                return mcp_err(
                    "unknown_target",
                    Some("remote target machine is not active in this account"),
                );
            }
            let Some(peer_inv) = peer_inventories.get(target) else {
                return mcp_err(
                    "unknown_target",
                    Some("remote target machine has no verified discovery inventory"),
                );
            };
            if peer_inv.account != account {
                return mcp_err(
                    "unknown_target",
                    Some("remote target machine belongs to a different account"),
                );
            }
            if let Some(ref exp_key) = expected_key {
                if &peer_inv.key != exp_key {
                    return mcp_err(
                        "unknown_target",
                        Some("remote target discovery key does not match active account key"),
                    );
                }
            }
            match peer_policy_decision(&peer_inv.inventory, &shared.identity.device) {
                "reject" => {
                    return mcp_err(
                        "policy_rejected",
                        Some("target machine policy rejects incoming tasks from this machine"),
                    );
                }
                "accept" | "ask" => {}
                _ => {
                    return mcp_err(
                        "unknown_target",
                        Some("target machine has not advertised a task policy"),
                    );
                }
            }
            let Some(pid) = resolve_remote_project_id(&peer_inv.inventory, project_raw) else {
                return mcp_err(
                    "unknown_project",
                    Some("project ID is not registered on remote target machine"),
                );
            };
            if let Err((code, msg)) = validate_remote_runtime_and_model(
                &peer_inv.inventory,
                runtime,
                profile.as_deref(),
                model.as_deref(),
            ) {
                return mcp_err(code, Some(msg));
            }
            (
                pid,
                PermissionMode::strictest(
                    shared.permissions.mode_cap(),
                    peer_mode_cap(&peer_inv.inventory),
                ),
            )
        };

        // Narrow child mode by caller mode, machine/peer cap, and profile cap (agy -> approval_required).
        let profile_cap = if profile.is_some() {
            PermissionMode::ApprovalRequired
        } else {
            PermissionMode::FullAccess
        };
        let cap = PermissionMode::strictest(
            PermissionMode::strictest(caller.mode, target_mode_cap),
            profile_cap,
        );
        let effective_mode = PermissionMode::strictest(requested_mode, cap);

        let workspace = obj
            .get("workspace")
            .or_else(|| obj.get("isolation"))
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "shared" | "worktree"))
            .map(str::to_owned);
        let base = obj
            .get("base")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && !s.contains('\0'))
            .map(str::to_owned);

        let client_key = match obj.get("clientKey") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if is_wire_id(s) => Some(s.clone()),
            Some(_) => return mcp_err("invalid", Some("invalid clientKey")),
        };
        let raw_peers: Vec<String> = obj
            .get("peers")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| is_wire_id(s))
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let raw_deps: Vec<String> = obj
            .get("dependsOn")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| is_wire_id(s))
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();

        let task_id = new_task_uuid();
        let attempt_id = format!("{task_id}.a1");
        let tnonce = b64u(&random_bytes::<16>());
        let child_secret = random_bytes::<32>();
        let child_thread = thread_id_of(&account, target, &tnonce)
            .unwrap_or_else(|_| format!("thr_{}", b64u(&random_bytes::<12>())));

        if let Some(ref ck) = client_key {
            if key_to_task.insert(ck.clone(), task_id.clone()).is_some() {
                return mcp_err("invalid", Some("duplicate clientKey in spawn_tasks"));
            }
        }

        prepared.push(PreparedSpawnEntry {
            task_id,
            attempt_id,
            child_thread,
            tnonce,
            child_secret,
            client_key,
            target: target.to_owned(),
            project_id,
            runtime,
            profile,
            effective_mode,
            model,
            effort,
            text: text.to_owned(),
            workspace,
            base,
            raw_peers,
            raw_deps,
            resolved_peers: Vec::new(),
            resolved_deps: Vec::new(),
        });
    }

    if seen_profiles.len() > 1 {
        return mcp_err(
            "invalid",
            Some("cannot mix multiple distinct execution profiles in one spawn_tasks batch"),
        );
    }
    let batch_profile = seen_profiles.into_iter().next();

    // Resolve intra-batch `clientKey` aliases in `peers` and `dependsOn`.
    for entry in &mut prepared {
        let mut peers_set: Vec<String> = Vec::new();
        for p in &entry.raw_peers {
            let resolved = key_to_task.get(p).cloned().unwrap_or_else(|| p.clone());
            if resolved != entry.task_id && !peers_set.contains(&resolved) {
                peers_set.push(resolved);
            }
        }
        entry.resolved_peers = peers_set;

        let mut deps_set: Vec<String> = Vec::new();
        for d in &entry.raw_deps {
            let resolved = key_to_task.get(d).cloned().unwrap_or_else(|| d.clone());
            if resolved != entry.task_id && !deps_set.contains(&resolved) {
                deps_set.push(resolved);
            }
        }
        entry.resolved_deps = deps_set;
    }

    // The turn may have ended while we were validating the proposed targets.
    if turn_ended.borrow().is_some() {
        return mcp_err("cancelled", Some("Parent turn ended before child dispatch"));
    }

    // Signed Daemon Task Authorization (`Bosun 子任务授权`, `data.native: null`).
    // Required whenever caller is not in `full_access`, OR any child uses a profile runtime (`agy`).
    let requires_approval = caller.mode != PermissionMode::FullAccess || batch_profile.is_some();
    if requires_approval {
        let approved = request_daemon_spawn_approval(
            shared,
            caller,
            turn_ended.clone(),
            tool_name,
            single_mode,
            &prepared,
            batch_profile.as_deref(),
        )
        .await;
        if !approved {
            return mcp_err("declined", Some("Task delegation was declined or cancelled"));
        }
    }
    if turn_ended.borrow().is_some() {
        return mcp_err("cancelled", Some("Parent turn ended before child dispatch"));
    }

    let device_list = shared.terminal_device_list.lock().unwrap().clone();
    let ckpt_opt = device_list.head().map(|(seq, hash)| Checkpoint {
        seq,
        hash: b64u(&hash),
    });
    let parent_route = shared.thread_route(&caller.thread_id);
    let now_ms = Utc::now().timestamp_millis();
    let mut spawned_results: Vec<Value> = Vec::with_capacity(prepared.len());

    for entry in prepared {
        let is_local = entry.target == shared.identity.device;
        let state_str = if is_local {
            let prov_res = provision_child_thread_for_subtask(
                shared,
                &ChildThreadProvisionInput {
                    account: &account,
                    list: Some(&device_list),
                    task_id: &entry.task_id,
                    attempt_id: &entry.attempt_id,
                    parent_thread: &caller.thread_id,
                    child_thread: &entry.child_thread,
                    tnonce: Some(&entry.tnonce),
                    project: &entry.project_id,
                    runtime: entry.runtime,
                    mode: entry.effective_mode,
                    model: entry.model.as_deref(),
                    effort: entry.effort.as_deref(),
                    prompt: &entry.text,
                    thread_key: Some(entry.child_secret),
                    key_id: Some("k1"),
                    route_override: Some(parent_route),
                },
            );
            if let Err(code) = prov_res {
                return mcp_err(code, Some("Failed to provision child thread"));
            }
            // Optional managed worktree isolation for the child thread.
            if entry.workspace.as_deref() == Some("worktree") {
                let mut ws_req = json!({
                    "op": "workspace_action",
                    "action": "create",
                    "project": entry.project_id,
                    "thread": entry.child_thread,
                });
                if let Some(ref b) = entry.base {
                    ws_req["base"] = json!(b);
                }
                if let Ok(ws_res) = crate::files::apply_workspace_action(&ws_req, &shared.projects)
                {
                    if let Some(path_str) = ws_res.get("path").and_then(Value::as_str) {
                        let wt_path = std::path::PathBuf::from(path_str);
                        if wt_path.is_dir() {
                            let mut threads = shared.threads.lock().unwrap();
                            if let Some(st) = threads.get_mut(&entry.child_thread) {
                                st.cwd = wt_path.clone();
                                st.workspace_root = Some(wt_path);
                                st.worktree_id = Some(entry.child_thread.clone());
                            }
                        }
                    }
                }
            }

            // Emit the child thread's initial task prompt record so opening the child in GUI shows it.
            let _ = shared.emit_thread_record(
                &entry.child_thread,
                &RecordBody {
                    item: new_interaction_id("itm"),
                    kind: "user_message".to_owned(),
                    run: None,
                    ts: now_ms,
                    status: "completed".to_owned(),
                    data: json!({
                        "text": entry.text,
                        "origin": "agent",
                        "from": caller.thread_id,
                    }),
                    native: None,
                },
            );

            let spawn_req = TaskSpawnRequest {
                task_id: entry.task_id.clone(),
                attempt_id: entry.attempt_id.clone(),
                parent_thread: caller.thread_id.clone(),
                child_thread: entry.child_thread.clone(),
                source_account: account.clone(),
                source_machine: shared.identity.device.clone(),
                target_machine: entry.target.clone(),
                project: entry.project_id.clone(),
                runtime: entry.runtime,
                mode: entry.effective_mode,
                model: entry.model.clone(),
                effort: entry.effort.clone(),
                prompt: entry.text.clone(),
                peers: entry.resolved_peers.clone(),
                created_at: now_ms,
            };

            let record = match orch.register_authorized_spawn(spawn_req) {
                Ok(rec) => rec,
                Err(err) => return mcp_err("unavailable", Some(&err.to_string())),
            };

            emit_task_card_if_tracked_with_run(
                shared,
                &orch,
                &record,
                Some(caller.run_id.clone()),
            );

            let mut payload = json!({
                "text": entry.text,
                "taskId": entry.task_id,
                "attemptId": entry.attempt_id,
                "runtime": entry.runtime.as_str(),
            });
            if let Some(ref m) = entry.model {
                payload["model"] = json!(m);
            }
            if let Some(ref e) = entry.effort {
                payload["effort"] = json!(e);
            }
            if let Err(err) = queue_engine.enqueue(&entry.child_thread, &payload, QueueVia::Agent) {
                warn!(child = %entry.child_thread, error = %err, "failed to enqueue child subtask prompt");
                return mcp_err("unavailable", Some("Failed to enqueue child task"));
            }
            "accepted"
        } else {
            // Remote target machine: seal & send canonical `op: "task_spawn"` CommandEnvelope.
            let mut wire = Map::new();
            wire.insert("op".into(), json!("task_spawn"));
            wire.insert("task".into(), json!(entry.task_id));
            wire.insert("attempt".into(), json!(entry.attempt_id));
            wire.insert("parentThread".into(), json!(caller.thread_id));
            wire.insert("parentRun".into(), json!(caller.run_id));
            wire.insert("target".into(), json!(entry.target));
            wire.insert("project".into(), json!(entry.project_id));
            wire.insert("runtime".into(), json!(entry.runtime.as_str()));
            wire.insert(
                "mode".into(),
                json!(permission_mode_wire_str(entry.effective_mode)),
            );
            wire.insert("text".into(), json!(entry.text));
            wire.insert("refs".into(), json!([]));
            wire.insert("attachments".into(), json!([]));
            wire.insert(
                "childKey".into(),
                json!({
                    "thread": entry.child_thread,
                    "nonce": entry.tnonce,
                    "key": "k1",
                    "secret": b64u(&entry.child_secret),
                }),
            );
            wire.insert("notAfter".into(), json!(now_ms + 24 * 60 * 60 * 1000));
            wire.insert(
                "orchestrationVersion".into(),
                json!(if entry.profile.is_some() { 2 } else { 1 }),
            );
            if let Some(ref m) = entry.model {
                wire.insert("model".into(), json!(m));
            }
            if let Some(ref e) = entry.effort {
                wire.insert("effort".into(), json!(e));
            }
            if let Some(ref w) = entry.workspace {
                wire.insert("workspace".into(), json!(w));
            }
            if let Some(ref b) = entry.base {
                wire.insert("base".into(), json!(b));
            }
            if let Some(ref p) = entry.profile {
                wire.insert("profile".into(), json!(p));
            }

            let spawn_cmd_id = format!("cmd_task_spawn_{}", gen_id("spw"));
            let spawn_req = TaskSpawnRequest {
                task_id: entry.task_id.clone(),
                attempt_id: entry.attempt_id.clone(),
                parent_thread: caller.thread_id.clone(),
                child_thread: entry.child_thread.clone(),
                source_account: account.clone(),
                source_machine: shared.identity.device.clone(),
                target_machine: entry.target.clone(),
                project: entry.project_id.clone(),
                runtime: entry.runtime,
                mode: entry.effective_mode,
                model: entry.model.clone(),
                effort: entry.effort.clone(),
                prompt: entry.text.clone(),
                peers: entry.resolved_peers.clone(),
                created_at: now_ms,
            };
            let record = match orch.register_remote_spawn(spawn_req) {
                Ok(rec) => rec,
                Err(err) => return mcp_err("unavailable", Some(&err.to_string())),
            };

            shared.remote_spawn_commands.lock().unwrap().insert(
                (entry.target.clone(), spawn_cmd_id.clone()),
                PendingRemoteSpawn {
                    task: entry.task_id.clone(),
                    attempt: entry.attempt_id.clone(),
                    target: entry.target.clone(),
                    route: parent_route,
                },
            );

            if let Err(code) = shared.send_peer_command_on(
                parent_route,
                &entry.target,
                &spawn_cmd_id,
                &Value::Object(wire),
                ckpt_opt.clone(),
            ) {
                shared
                    .remote_spawn_commands
                    .lock()
                    .unwrap()
                    .remove(&(entry.target.clone(), spawn_cmd_id));
                let fail_msg = format!("Failed to send task to target machine ({code}).");
                if let Ok((failed_rec, _)) = orch.apply_remote_ack(
                    &entry.task_id,
                    &entry.attempt_id,
                    &entry.target,
                    crate::protocol::TaskState::NotStarted,
                    Some(code),
                    Some(&fail_msg),
                ) {
                    emit_task_card_if_tracked_with_run(
                        shared,
                        &orch,
                        &failed_rec,
                        Some(caller.run_id.clone()),
                    );
                }
                return mcp_err(code, Some("Failed to dispatch remote task"));
            }

            emit_task_card_if_tracked_with_run(
                shared,
                &orch,
                &record,
                Some(caller.run_id.clone()),
            );
            "requested"
        };

        let mut item = json!({
            "task": entry.task_id,
            "attempt": entry.attempt_id,
            "childThread": entry.child_thread,
            "state": state_str,
            "target": entry.target,
            "project": entry.project_id,
            "runtime": entry.runtime.as_str(),
            "mode": permission_mode_wire_str(entry.effective_mode),
        });
        if let Some(ref ck) = entry.client_key {
            item["clientKey"] = json!(ck);
        }
        if let Some(ref p) = entry.profile {
            item["profile"] = json!(p);
        }
        if !entry.resolved_peers.is_empty() {
            item["peers"] = json!(entry.resolved_peers);
        }
        spawned_results.push(item);
    }

    shared.task_wait_notify.notify_waiters();

    if single_mode {
        let mut single = spawned_results.into_iter().next().unwrap_or_else(|| json!({}));
        if let Some(obj) = single.as_object_mut() {
            obj.insert(
                "note".into(),
                json!("Child completion wakes you automatically with a [result of <task>] message. End your turn now and do not poll."),
            );
        }
        mcp_ok(single)
    } else {
        mcp_ok(json!({
            "tasks": spawned_results,
            "note": "End your turn after spawning; each outcome arrives later as a new [result of <task>] message. Do not poll.",
        }))
    }
}

/// Owns the terminal record for one waiting task approval. Dropping the HTTP
/// request drops its future too, so settlement must also happen on that path.
struct SpawnApproval<'a> {
    shared: &'a EngineShared,
    caller: &'a ActiveTurnBinding,
    request: &'a str,
    bind: &'a str,
    details: &'a PendingApprovalDetails,
    settled: bool,
}

impl SpawnApproval<'_> {
    fn settle(&mut self, resolution: &ApprovalResolution) {
        let record = build_approval_resolved_record(
            &self.details.item_id,
            Some(self.caller.run_id.clone()),
            Utc::now().timestamp_millis(),
            self.request,
            self.bind,
            self.details,
            resolution,
        );
        self.settled = true;
        let _ = self.shared.emit_thread_record(&self.caller.thread_id, &record);
    }

    fn cancel(&mut self, reason: &str) {
        self.shared.interactions.cancel_approval(&self.caller.thread_id, self.request, reason);
        self.settle(&ApprovalResolution {
            request: self.request.to_owned(),
            item_id: self.details.item_id.clone(),
            thread: self.caller.thread_id.clone(),
            decision: ApprovalChoice::Cancel,
            scope: ApprovalScope::Once,
            by: "system".to_owned(),
            at: Utc::now().timestamp_millis(),
            mode: None,
            effective_mode: None,
            feedback: None,
            rule_id: None,
            cancelled: true,
            cancel_reason: Some(reason.to_owned()),
        });
    }
}

impl Drop for SpawnApproval<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.cancel("aborted");
        }
    }
}

async fn request_daemon_spawn_approval(
    shared: &EngineShared,
    caller: &ActiveTurnBinding,
    mut turn_ended: watch::Receiver<Option<&'static str>>,
    tool_name: &str,
    single_mode: bool,
    entries: &[PreparedSpawnEntry],
    batch_profile: Option<&str>,
) -> bool {
    let apr_id = new_interaction_id("apr");
    let item_id = new_interaction_id("itm");

    let build_entry_json = |e: &PreparedSpawnEntry| -> Value {
        let mut obj = Map::new();
        obj.insert("task".into(), json!(e.task_id));
        obj.insert("attempt".into(), json!(e.attempt_id));
        obj.insert("childThread".into(), json!(e.child_thread));
        obj.insert("target".into(), json!(e.target));
        obj.insert("project".into(), json!(e.project_id));
        obj.insert("runtime".into(), json!(e.runtime.as_str()));
        obj.insert("mode".into(), json!(permission_mode_wire_str(e.effective_mode)));
        obj.insert("model".into(), e.model.as_ref().map_or(Value::Null, |m| json!(m)));
        obj.insert("text".into(), json!(e.text));
        if let Some(ref p) = e.profile {
            obj.insert("profile".into(), json!(p));
        }
        if let Some(ref ck) = e.client_key {
            obj.insert("clientKey".into(), json!(ck));
        }
        if !e.resolved_peers.is_empty() {
            obj.insert("peers".into(), json!(e.resolved_peers));
        }
        if !e.resolved_deps.is_empty() {
            obj.insert("dependencies".into(), json!(e.resolved_deps));
        }
        Value::Object(obj)
    };

    // Match `apps/bosund/src/subtasks/approval.ts` & `apps/client/src/data/native-profiles.ts:377-412`
    // (`approvalProfileOf`) 100% so profile cards validate as `bound` and require signed profile consent!
    let input = if single_mode {
        let mut obj = build_entry_json(&entries[0])
            .as_object()
            .cloned()
            .unwrap_or_default();
        let canonical = canonicalize_value(&Value::Object(obj.clone())).unwrap_or_default();
        obj.insert("digest".into(), json!(sha256_b64u(&canonical)));
        if let Some(p) = batch_profile {
            obj.insert("profile".into(), json!(p));
        }
        Value::Object(obj)
    } else {
        let tasks_val: Vec<Value> = entries.iter().map(build_entry_json).collect();
        let mut obj = Map::new();
        obj.insert("tasks".into(), Value::Array(tasks_val));
        if let Some(p) = batch_profile {
            obj.insert("profile".into(), json!(p));
        }
        let canonical = canonicalize_value(&Value::Object(obj.clone())).unwrap_or_default();
        obj.insert("digest".into(), json!(sha256_b64u(&canonical)));
        Value::Object(obj)
    };

    let action = json!({
        "server": TASK_MCP_NAME,
        "name": tool_name,
        "input": input,
    });

    let details = PendingApprovalDetails {
        item_id: item_id.clone(),
        run_id: Some(caller.run_id.clone()),
        approval_type: ApprovalType::Tool,
        action_kind: None,
        tool: Some(tool_name.to_owned()),
        action,
        choices: vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline],
        scopes: vec![ApprovalScope::Once],
        native: Value::Null, // `data.native === null` -> client renders `"Bosun 子任务授权"`!
        runtime_gen: caller.runtime_gen.clone(),
        project: None,
        workspace: None,
        runtime: None,
        reason: None,
        title: None,
        cwd: None,
        path: None,
        command: None,
        changes: None,
        plan_hash: None,
        plan_modes: Vec::new(),
        exact_action_key: None,
        profile: batch_profile.map(str::to_owned),
    };

    let bind = compute_bind_digest(&details.bind_input(&apr_id))
        .unwrap_or_else(|_| sha256_b64u(&apr_id));

    let rx = shared.interactions.register_approval(
        caller.thread_id.clone(),
        apr_id.clone(),
        bind.clone(),
        details.clone(),
    );

    let req_record = build_approval_request_record(
        item_id.clone(),
        Some(caller.run_id.clone()),
        Utc::now().timestamp_millis(),
        &apr_id,
        &bind,
        &details,
    );
    if shared.emit_thread_record(&caller.thread_id, &req_record).is_err() {
        shared.interactions.cancel_approval(&caller.thread_id, &apr_id, "unavailable");
        return false;
    }

    let mut pending = SpawnApproval {
        shared,
        caller,
        request: &apr_id,
        bind: &bind,
        details: &details,
        settled: false,
    };
    tokio::select! {
        biased;
        reason = async {
            turn_ended.wait_for(Option::is_some).await
                .ok().and_then(|value| *value).unwrap_or("turn_ended")
        } => {
            pending.cancel(reason);
            false
        }
        _ = tokio::time::sleep(TASK_APPROVAL_TIMEOUT) => {
            pending.cancel("approval_timeout");
            false
        }
        resolution = rx => {
            let Ok(resolution) = resolution else {
                pending.cancel("aborted");
                return false;
            };
            if let Some(reason) = *turn_ended.borrow() {
                pending.cancel(reason);
                return false;
            }
            pending.settle(&resolution);
            !resolution.cancelled && resolution.decision.is_approved()
        }
    }
}

fn format_task_status_entry(orch: &Orchestrator, t: &crate::orchestration::SubtaskRecord) -> Value {
    let mut obj = Map::new();
    obj.insert("task".into(), json!(t.task_id));
    obj.insert("attempt".into(), json!(t.attempt_id));
    obj.insert("childThread".into(), json!(t.child_thread));
    obj.insert(
        "state".into(),
        serde_json::to_value(t.state).unwrap_or_else(|_| json!("running")),
    );
    obj.insert("phase".into(), json!(t.phase.as_str()));
    obj.insert("target".into(), json!(t.target_machine));
    obj.insert("runtime".into(), json!(t.runtime.as_str()));
    if let Some(ref summary) = t.result_summary {
        obj.insert("result".into(), json!({ "summary": summary }));
    }
    if let Some(ref reason) = t.reason {
        obj.insert("reason".into(), json!(reason));
    }
    if let Some(ref now_text) = t.now {
        obj.insert("now".into(), json!(now_text));
    }
    let card = orch.to_task_card_json(t);
    if let Some(proj) = card.pointer("/target/project").cloned() {
        obj.insert("project".into(), proj);
    }
    Value::Object(obj)
}

async fn handle_task_status(
    shared: &EngineShared,
    caller: &ActiveTurnBinding,
    args: Value,
) -> (Value, Option<(String, Vec<crate::engine::PendingTaskStatusReceipt>)>) {
    let Some(orch) = shared.current_orchestrator() else {
        return (mcp_err("unavailable", Some("Orchestrator unavailable")), None);
    };
    let filter_ids: Option<HashSet<String>> = args
        .get("tasks")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
    let wait_cfg = args.get("wait").and_then(Value::as_object);
    let wait_until = wait_cfg
        .and_then(|w| w.get("until"))
        .and_then(Value::as_str);
    let timeout_secs = wait_cfg
        .and_then(|w| w.get("timeoutSec"))
        .and_then(Value::as_f64)
        .map(|s| s.clamp(1.0, 120.0))
        .unwrap_or(30.0);

    let deadline = tokio::time::Instant::now() + Duration::from_secs_f64(timeout_secs);

    loop {
        // Register and enable the notification BEFORE reading the task snapshot so a concurrent
        // `notify_waiters()` from a finishing child can never be lost in the race window.
        let notified = shared.task_wait_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let mut matching: Vec<_> = orch
            .list_tasks()
            .into_iter()
            .filter(|t| t.root_thread == caller.thread_id)
            .filter(|t| {
                filter_ids
                    .as_ref()
                    .is_none_or(|set| set.contains(&t.task_id))
            })
            .collect();
        matching.sort_by_key(|t| t.created_at);

        let should_return = match wait_until {
            None => true,
            Some("any") => matching.is_empty() || matching.iter().any(|t| t.state.is_ended()),
            Some("all") => matching.is_empty() || matching.iter().all(|t| t.state.is_ended()),
            Some(_) => true,
        };
        if should_return || tokio::time::Instant::now() >= deadline {
            let mut receipts = Vec::new();
            let items: Vec<Value> = matching
                .iter()
                .map(|t| {
                    if t.state.is_ended() {
                        receipts.push(crate::engine::PendingTaskStatusReceipt {
                            parent_thread: t.root_thread.clone(),
                            task_id: t.task_id.clone(),
                            attempt_id: t.attempt_id.clone(),
                            run_id: caller.run_id.clone(),
                        });
                    }
                    format_task_status_entry(&orch, t)
                })
                .collect();
            let mut reply = mcp_ok(json!({ "tasks": items }));
            let pending_receipt = if receipts.is_empty() {
                None
            } else {
                // Attach a unique receipt marker (matching TS subtasks/tools.ts) so delivery is
                // confirmed ONLY when the live parent runtime actually receives this tool result
                // and never on a dropped MCP socket!
                let token = crate::service::uuid_v4();
                if let Some(content) = reply.get_mut("content").and_then(Value::as_array_mut) {
                    content.push(json!({
                        "type": "text",
                        "text": format!("bosun-result-receipt:{token}"),
                    }));
                }
                Some((token, receipts))
            };
            return (reply, pending_receipt);
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let _ = tokio::time::timeout(remaining, notified).await;
    }
}

async fn handle_send_to_task(
    shared: &EngineShared,
    caller: &ActiveTurnBinding,
    args: Value,
) -> Value {
    let Some(orch) = shared.current_orchestrator() else {
        return mcp_err("unavailable", None);
    };
    let Some(queue_engine) = shared.current_queue_engine() else {
        return mcp_err("unavailable", None);
    };
    let Some(task_id) = args.get("task").and_then(Value::as_str) else {
        return mcp_err("invalid", Some("task is required"));
    };
    let Some(text) = args
        .get("text")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return mcp_err("invalid", Some("non-empty text is required"));
    };
    let Some(task) = orch.get_task(task_id) else {
        return mcp_err("unknown_task", None);
    };
    if task.root_thread != caller.thread_id {
        return mcp_err("unknown_task", None);
    }
    if task.state.is_ended() {
        return mcp_err("closed", Some("task is already finished"));
    }

    let steer = args.get("steer").and_then(Value::as_bool).unwrap_or(false);
    if task.target_machine != shared.identity.device {
        let route = shared.thread_route(&caller.thread_id);
        let ckpt = shared
            .terminal_device_list
            .lock()
            .ok()
            .and_then(|l| l.head())
            .map(|(seq, hash)| Checkpoint {
                seq,
                hash: b64u(&hash),
            });
        let send_body = json!({
            "op": "task_send",
            "task": task.task_id,
            "attempt": task.attempt_id,
            "text": text,
            "delivery": "queue",
            "refs": [],
        });
        let cmd_id = format!("cmd_task_send_{}", gen_id("snd"));
        return match shared.send_peer_command_on(
            route,
            &task.target_machine,
            &cmd_id,
            &send_body,
            ckpt,
        ) {
            Ok(()) => mcp_ok(json!({ "ok": true, "task": task.task_id, "childThread": task.child_thread })),
            Err(code) => mcp_err(code, Some("failed to send follow-up to remote task")),
        };
    }
    let _ = shared.emit_thread_record(
        &task.child_thread,
        &RecordBody {
            item: new_interaction_id("itm"),
            kind: "user_message".to_owned(),
            run: None,
            ts: Utc::now().timestamp_millis(),
            status: "completed".to_owned(),
            data: json!({
                "text": text,
                "origin": "agent",
                "from": caller.thread_id,
                "delivery": if steer { "steer" } else { "queue" },
            }),
            native: None,
        },
    );
    let payload = json!({
        "text": text,
        "taskId": task.task_id,
        "attemptId": task.attempt_id,
        "from": caller.thread_id,
    });
    let res = if steer {
        queue_engine
            .steer(&task.child_thread, None, Some(&payload), QueueVia::Agent)
            .await
            .map(|_| ())
    } else {
        queue_engine
            .enqueue(&task.child_thread, &payload, QueueVia::Agent)
            .map(|_| ())
    };
    match res {
        Ok(()) => mcp_ok(json!({ "ok": true, "task": task.task_id, "childThread": task.child_thread })),
        Err(_) => mcp_err("unavailable", None),
    }
}

fn handle_send_to_peer(shared: &EngineShared, caller: &ActiveTurnBinding, args: Value) -> Value {
    let Some(orch) = shared.current_orchestrator() else {
        return mcp_err("unavailable", None);
    };
    let Some(from_task) = caller.task_id.as_deref() else {
        return mcp_err("not_a_child", Some("only a child task can send peer messages"));
    };
    let Some(to_task) = args.get("to").and_then(Value::as_str) else {
        return mcp_err("invalid", Some("to task ID is required"));
    };
    let Some(text) = args
        .get("text")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return mcp_err("invalid", Some("non-empty text is required"));
    };
    let ckpt = shared
        .terminal_device_list
        .lock()
        .unwrap()
        .head()
        .map(|(seq, hash)| Checkpoint {
            seq,
            hash: b64u(&hash),
        })
        .unwrap_or_else(|| Checkpoint {
            seq: 0,
            hash: String::new(),
        });
    match orch.send_peer_message(from_task, to_task, text, ckpt) {
        Ok(dispatch) => {
            if let Some(peer) = orch.get_task(to_task) {
                emit_task_card_if_tracked_with_run(shared, &orch, &peer, None);
            }
            shared.task_wait_notify.notify_waiters();
            let msg_id = match dispatch {
                crate::orchestration::PeerDispatch::LocalQueued(ack) => ack.id,
                crate::orchestration::PeerDispatch::RemoteEnvelope { envelope, .. } => envelope.id,
            };
            mcp_ok(json!({ "ok": true, "id": msg_id, "to": to_task }))
        }
        Err(err) => mcp_err("peer_not_allowed", Some(&err.to_string())),
    }
}

fn handle_read_peer_inbox(shared: &EngineShared, caller: &ActiveTurnBinding) -> Value {
    let Some(orch) = shared.current_orchestrator() else {
        return mcp_err("unavailable", None);
    };
    let Some(task_id) = caller.task_id.as_deref() else {
        return mcp_ok(json!({ "messages": [] }));
    };
    let messages = orch
        .get_task(task_id)
        .map(|t| t.peer_history)
        .unwrap_or_default();
    mcp_ok(json!({ "messages": messages }))
}

async fn handle_cancel_task(
    shared: &EngineShared,
    caller: &ActiveTurnBinding,
    args: Value,
) -> Value {
    let Some(orch) = shared.current_orchestrator() else {
        return mcp_err("unavailable", None);
    };
    let Some(task_id) = args.get("task").and_then(Value::as_str) else {
        return mcp_err("invalid", Some("task is required"));
    };
    let Some(existing) = orch.get_task(task_id) else {
        return mcp_err("unknown_task", None);
    };
    if existing.root_thread != caller.thread_id {
        return mcp_err("unknown_task", None);
    }
    let reason = args.get("reason").and_then(Value::as_str);
    match orch.cancel_task(task_id, reason) {
        Ok(updated) => {
            if updated.target_machine == shared.identity.device {
                let _ = shared
                    .interactions
                    .cancel_thread(&updated.child_thread, "cancelled");
                if let Some((adapter, _)) =
                    shared.supervisor.get_adapter(&updated.child_thread).await
                {
                    if adapter.is_alive().await {
                        let _ = adapter.interrupt().await;
                    }
                }
            } else {
                let route = shared.thread_route(&caller.thread_id);
                let ckpt = shared
                    .terminal_device_list
                    .lock()
                    .ok()
                    .and_then(|l| l.head())
                    .map(|(seq, hash)| Checkpoint {
                        seq,
                        hash: b64u(&hash),
                    });
                let cancel_body = json!({
                    "op": "task_cancel",
                    "task": updated.task_id,
                    "attempt": updated.attempt_id,
                    "reason": reason.unwrap_or("cancelled"),
                });
                let cmd_id = format!("cmd_task_cancel_{}", gen_id("cnl"));
                let _ = shared.send_peer_command_on(
                    route,
                    &updated.target_machine,
                    &cmd_id,
                    &cancel_body,
                    ckpt,
                );
            }
            emit_task_card_if_tracked_with_run(shared, &orch, &updated, None);
            shared.task_wait_notify.notify_waiters();
            mcp_ok(json!({ "ok": true, "task": updated.task_id, "state": "cancelled" }))
        }
        Err(err) => mcp_err("closed", Some(&err.to_string())),
    }
}

async fn handle_retry_task(
    shared: &EngineShared,
    caller: &ActiveTurnBinding,
    args: Value,
) -> Value {
    let Some(orch) = shared.current_orchestrator() else {
        return mcp_err("unavailable", None);
    };
    let Some(queue_engine) = shared.current_queue_engine() else {
        return mcp_err("unavailable", None);
    };
    let Some(task_id) = args.get("task").and_then(Value::as_str) else {
        return mcp_err("invalid", Some("task is required"));
    };
    let Some(existing) = orch.get_task(task_id) else {
        return mcp_err("unknown_task", None);
    };
    if existing.root_thread != caller.thread_id {
        return mcp_err("unknown_task", None);
    }
    let next_att = next_attempt_id(&existing.task_id, &existing.attempt_id);
    let next_mode = args
        .get("mode")
        .and_then(Value::as_str)
        .and_then(normalize_permission_mode);
    let prompt = args
        .get("text")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Retry task {}", existing.task_id));

    match orch.retry_task(&existing.task_id, &next_att, None, next_mode) {
        Ok(updated) => {
            emit_task_card_if_tracked_with_run(shared, &orch, &updated, Some(caller.run_id.clone()));
            let payload = json!({
                "text": prompt,
                "taskId": updated.task_id,
                "attemptId": updated.attempt_id,
                "runtime": updated.runtime.as_str(),
            });
            let _ = queue_engine.enqueue(&updated.child_thread, &payload, QueueVia::Agent);
            shared.task_wait_notify.notify_waiters();
            mcp_ok(json!({
                "task": updated.task_id,
                "attempt": updated.attempt_id,
                "childThread": updated.child_thread,
                "state": "accepted",
            }))
        }
        Err(err) => mcp_err("invalid", Some(&err.to_string())),
    }
}

fn handle_read_ref(shared: &EngineShared, caller: &ActiveTurnBinding, args: Value) -> Value {
    let Some(ref_id) = args.get("id").and_then(Value::as_str) else {
        return mcp_err("invalid", Some("id is required"));
    };
    let guard = shared.stored_refs.lock().unwrap();
    if let Some(entry) = guard.get(ref_id) {
        if entry.thread == caller.thread_id {
            return mcp_ok(json!({ "id": ref_id, "value": entry.record }));
        }
    }
    mcp_err("unknown_ref", None)
}

pub fn next_attempt_id(task_id: &str, current_attempt: &str) -> String {
    let rest = current_attempt
        .strip_prefix(task_id)
        .and_then(|s| s.strip_prefix('.'))
        .unwrap_or("a1");
    let num = rest
        .strip_prefix('a')
        .unwrap_or(rest)
        .parse::<u64>()
        .unwrap_or(1);
    format!("{task_id}.a{}", num + 1)
}

/// Checks if `attempt` matches Bosun's wire attempt syntax (`<task>.a<N>`).
pub fn is_valid_task_attempt(task_id: &str, attempt: &str) -> bool {
    attempt
        .strip_prefix(task_id)
        .and_then(|s| s.strip_prefix(".a"))
        .is_some_and(|n| !n.is_empty() && !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_uuid_and_attempt_match_client_wire_contract() {
        let task = new_task_uuid();
        assert!(task.starts_with("tsk_"));
        assert!(is_wire_id(&task));
        let a1 = format!("{task}.a1");
        assert!(is_valid_task_attempt(&task, &a1));
        let a2 = next_attempt_id(&task, &a1);
        assert_eq!(a2, format!("{task}.a2"));
        assert!(is_valid_task_attempt(&task, &a2));
        // Backward compat with legacy `.1` attempts
        assert_eq!(next_attempt_id(&task, &format!("{task}.1")), format!("{task}.a2"));
    }

    #[test]
    fn tool_catalog_exposes_all_bosun_orchestration_tools() {
        let catalog = build_tool_catalog();
        let arr = catalog.as_array().unwrap();
        let names: Vec<&str> = arr
            .iter()
            .filter_map(|v| v.get("name").and_then(Value::as_str))
            .collect();
        for expected in BOSUN_TASK_TOOLS {
            assert!(names.contains(expected), "missing tool {expected}");
        }
    }
}
