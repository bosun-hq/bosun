//! Credentials an agent asks the user for (docs/protocol.md §3.3 `secret_request`, §5.1 `secret_*`).
//!
//! The agent calls `request_secret`, the user answers on a card, and the value arrives sealed to this
//! machine. It is used in the one way the user signed: the daemon adds it to HTTPS requests to a
//! single host (`use`), hands it to the runtime's own login command (`runtime_login`), or writes a
//! private file (`file`). A value never appears in a record, a log or a tool result.

use chrono::Utc;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::{oneshot, Notify};
use tracing::{error, warn};

use crate::approvals::same_bind;
use crate::crypto::{b64u, canonical_bytes, from_b64u, open_sealed_box, sha256_parts, DeviceIdentity};
use crate::engine::{gen_id, EngineShared};
use crate::protocol::{RecordBody, RuntimeId};
use crate::runtimes::discovery::find_runtime_binary;
use crate::secret_fetch::{self, Consumer, FetchRequest};

const REQUEST_MS: i64 = 30 * 60 * 1000;
const DEFAULT_TTL_SEC: i64 = 24 * 60 * 60;
const MAX_TTL_SEC: i64 = 365 * 24 * 60 * 60;
const LOGIN_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) const SECRET_TOOLS: [&str; 2] = ["request_secret", "secret_fetch"];

pub(crate) fn is_secret_op(op: &str) -> bool {
    matches!(op, "secret_provide" | "secret_decline" | "secret_delete")
}

/// A value held in memory, wiped when it is dropped.
pub(crate) struct SecretBytes(Vec<u8>);

impl SecretBytes {
    pub(crate) fn new(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }

    pub(crate) fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

impl std::fmt::Debug for SecretBytes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretBytes")
    }
}

impl Drop for SecretBytes {
    fn drop(&mut self) {
        self.0.fill(0);
        std::hint::black_box(&self.0);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Delivery {
    Use,
    RuntimeLogin,
    File,
}

impl Delivery {
    fn parse(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "use" => Some(Self::Use),
            "runtime_login" => Some(Self::RuntimeLogin),
            "file" => Some(Self::File),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Use => "use",
            Self::RuntimeLogin => "runtime_login",
            Self::File => "file",
        }
    }
}

/// What a provided value still allows, until `delete_at`.
struct Grant {
    delete_at: i64,
    value: Option<std::sync::Arc<SecretBytes>>,
    path: Option<PathBuf>,
}

struct Request {
    thread: String,
    record: RecordBody,
    bind: String,
    expires_at: i64,
    ttl_ms: i64,
    consumer: Option<Consumer>,
    login: bool,
    answer: Option<oneshot::Sender<Value>>,
    grant: Option<Grant>,
    /// A login command is running with the value.
    resolving: bool,
}

impl Request {
    fn deadline(&self) -> i64 {
        self.grant.as_ref().map_or(self.expires_at, |g| g.delete_at)
    }

    fn answer(&mut self, result: Value) {
        if let Some(answer) = self.answer.take() {
            let _ = answer.send(result);
        }
    }
}

#[derive(Default)]
struct State {
    /// Runtime generation of each thread's conversation, with its runtime epoch.
    sessions: HashMap<String, (u64, String)>,
    requests: HashMap<String, Request>,
}

pub(crate) struct Secrets {
    directory: PathBuf,
    /// Other processes of this user cannot read this process's memory.
    memory_protected: AtomicBool,
    state: Mutex<State>,
    deadlines: Notify,
    #[cfg(test)]
    pub(crate) test_stream: Mutex<Option<tokio::io::DuplexStream>>,
}

type Reject = &'static str;

impl Secrets {
    /// Deletes the files of earlier runs. It must be called before any command is accepted.
    pub(crate) fn open(home: &Path) -> std::io::Result<Self> {
        let directory = home.join("secrets");
        match fs::remove_dir_all(&directory) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err),
            _ => {}
        }
        Ok(Self {
            directory,
            memory_protected: AtomicBool::new(memory_protected()),
            state: Mutex::default(),
            deadlines: Notify::new(),
            #[cfg(test)]
            test_stream: Mutex::default(),
        })
    }

    #[cfg(test)]
    pub(crate) fn set_memory_protected(&self, protected: bool) {
        self.memory_protected.store(protected, Ordering::Relaxed);
    }

    pub(crate) fn is_live(&self, request: &str) -> bool {
        self.state.lock().unwrap().requests.contains_key(request)
    }
}

/// Withdraws a request whose tool call went away, because nobody would receive the answer.
struct Waiting<'a> {
    shared: &'a EngineShared,
    request: String,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        let mut state = self.shared.secrets.state.lock().unwrap();
        let waiting = state.requests.get(&self.request).is_some_and(|r| r.grant.is_none() && !r.resolving);
        if waiting {
            self.shared.cancel_secret(&mut state, &self.request, "interrupted");
        }
    }
}

/// Lock order: the secret state, then `threads`.
impl EngineShared {
    /// Runs one of `SECRET_TOOLS` for the thread's active run.
    pub(crate) async fn call_secret_tool(&self, thread: &str, run: &str, name: &str, args: &Value) -> Value {
        let result = match name {
            "request_secret" => self.request_secret(thread, run, args).await,
            _ => self.secret_fetch(thread, args).await,
        };
        match result {
            Some(result) if result["status"] == "declined" => tool_result("declined by user", true),
            Some(result) => {
                let cancelled = result["status"] == "cancelled";
                tool_result(&result.to_string(), cancelled)
            }
            // The reason could quote the request, so the agent only learns that it failed.
            None => tool_result("Secret tool call rejected.", true),
        }
    }

    /// The generation the thread's requests and grants belong to.
    fn secret_generation(&self, state: &mut State, thread: &str, start: bool) -> Option<(u64, String)> {
        let epoch = self.threads.lock().unwrap().get(thread)?.runtime_epoch;
        match state.sessions.get(thread) {
            Some(session) if session.0 == epoch => return Some(session.clone()),
            _ if !start => return None,
            Some(_) => self.cancel_thread_secrets(state, thread, "runtime_switched"),
            None => {}
        }
        let session = (epoch, gen_id("gen"));
        state.sessions.insert(thread.to_owned(), session.clone());
        Some(session)
    }

    /// The session a running turn belongs to. It ends with the thread's runtime.
    pub(crate) fn live_session(&self, thread: &str) -> Option<(u64, String)> {
        self.secret_generation(&mut self.secrets.state.lock().unwrap(), thread, true)
    }

    async fn request_secret(&self, thread: &str, run: &str, args: &Value) -> Option<Value> {
        let input = only(args, &["label", "reason", "url", "consumer", "ttlSec"])?;
        let label = bounded_text(input.get("label")?, 256)?;
        let reason = bounded_text(input.get("reason")?, 4096)?;
        let url = match input.get("url") {
            None | Some(Value::Null) => None,
            Some(url) => Some(url.as_str().filter(|url| url.len() <= 2048 && is_https_link(url))?),
        };
        let proposed = match input.get("consumer") {
            None | Some(Value::Null) => None,
            Some(consumer) => Some(Consumer::parse(consumer)?),
        };
        let ttl_sec = match input.get("ttlSec") {
            None | Some(Value::Null) => DEFAULT_TTL_SEC,
            Some(ttl) => ttl.as_i64().filter(|ttl| (1..=MAX_TTL_SEC).contains(ttl))?,
        };
        // Without that protection an agent could read the value from memory, so only a file is offered.
        let protected = self.secrets.memory_protected.load(Ordering::Relaxed);
        let consumer = proposed.filter(|_| protected);
        let runtime = self.threads.lock().unwrap().get(thread)?.runtime;
        let login = protected && runtime == RuntimeId::Codex;

        let now = Utc::now().timestamp_millis();
        let request = gen_id("sec");
        let expires_at = now + REQUEST_MS;
        let (answer, answered) = oneshot::channel();
        {
            let mut state = self.secrets.state.lock().unwrap();
            let (epoch, generation) = self.secret_generation(&mut state, thread, true)?;
            let mut data = json!({
                "request": request,
                "label": label,
                "consumer": consumer.as_ref().map(Consumer::to_json),
                "login": login.then(|| json!({ "runtime": runtime.as_str() })),
                "ttlSec": ttl_sec,
                "expiresAt": expires_at,
                "target": self.identity.device,
                "runtimeGen": generation,
            });
            let bind = b64u(&sha256_parts(&[&canonical_bytes(&data).ok()?]));
            data["bind"] = json!(bind);
            data["reason"] = json!(reason);
            if epoch > 0 {
                data["runtimeEpoch"] = json!(epoch);
            }
            if let Some(url) = url {
                data["url"] = json!(url);
            }
            let record = RecordBody {
                item: gen_id("itm"),
                kind: "secret_request".to_owned(),
                run: Some(run.to_owned()),
                ts: now,
                status: "waiting".to_owned(),
                data,
                native: None,
            };
            self.emit_thread_record(thread, &record).ok()?;
            state.requests.insert(
                request.clone(),
                Request {
                    thread: thread.to_owned(),
                    record,
                    bind,
                    expires_at,
                    ttl_ms: ttl_sec * 1000,
                    consumer,
                    login,
                    answer: Some(answer),
                    grant: None,
                    resolving: false,
                },
            );
        }
        self.secrets.deadlines.notify_one();
        let _waiting = Waiting { shared: self, request };
        answered.await.ok()
    }

    async fn secret_fetch(&self, thread: &str, args: &Value) -> Option<Value> {
        let input = only(args, &["request", "method", "path", "query", "body"])?;
        let id = input.get("request")?.as_str()?;
        let fetch = FetchRequest::parse(input)?;
        let live = |state: &State| {
            let request = state.requests.get(id).filter(|r| r.thread == thread)?;
            let grant = request.grant.as_ref().filter(|g| g.delete_at > Utc::now().timestamp_millis())?;
            Some((request.consumer.clone()?, grant.value.clone()?))
        };
        let (consumer, value) = {
            let mut state = self.secrets.state.lock().unwrap();
            self.secret_generation(&mut state, thread, false)?;
            live(&state)?
        };
        #[cfg(test)]
        let test_stream = self.secrets.test_stream.lock().unwrap().take();
        #[cfg(test)]
        let response = match test_stream {
            Some(stream) => secret_fetch::exchange(stream, &consumer, &value, &fetch).await,
            None => secret_fetch::fetch(&consumer, &value, &fetch).await,
        };
        #[cfg(not(test))]
        let response = secret_fetch::fetch(&consumer, &value, &fetch).await;
        let (status, body) = response?;
        // The grant may have been deleted while the request was on its way.
        live(&self.secrets.state.lock().unwrap())?;
        Some(json!({ "status": status, "body": body }))
    }

    /// Applies a verified `secret_*` command from client device `from`.
    pub(crate) async fn apply_secret_command(&self, body: &Value, from: &str) -> Result<(), Reject> {
        const STALE: Reject = "stale_secret";
        let op = body["op"].as_str().unwrap_or_default();
        let mut fields = vec!["op", "ckpt", "thread", "item", "request", "bind", "origin"];
        if op == "secret_provide" {
            fields.extend(["sealed", "delivery"]);
        }
        let body = only(body, &fields).ok_or(STALE)?;
        let field = |name: &str| body.get(name).and_then(Value::as_str).ok_or(STALE);
        let (thread, item, id, bind) = (field("thread")?, field("item")?, field("request")?, field("bind")?);
        if field("origin")? != "user" {
            return Err(STALE);
        }
        if !self.threads.lock().unwrap().contains_key(thread) {
            return Err("not_target");
        }

        let (delivery, value) = {
            let mut state = self.secrets.state.lock().unwrap();
            let (_, generation) = self.secret_generation(&mut state, thread, false).ok_or(STALE)?;
            let now = Utc::now().timestamp_millis();
            let matches = |record: &RecordBody, expected: &str| {
                record.item == item && same_bind(expected, bind) && record.data["runtimeGen"] == generation.as_str()
            };
            let Some(request) = state.requests.get_mut(id) else {
                return self.apply_to_settled_secret(thread, item, id, op, &matches, now);
            };
            if request.thread != thread || !matches(&request.record, &request.bind) {
                return Err(STALE);
            }
            if op == "secret_delete" {
                let grant = request.grant.as_ref().ok_or(STALE)?;
                let expired = grant.delete_at <= now;
                self.cancel_secret(&mut state, id, if expired { "expired" } else { "deleted" });
                return if expired { Err("expired") } else { Ok(()) };
            }
            if request.grant.is_some() || request.resolving {
                return Err("already_resolved");
            }
            if request.expires_at <= now {
                self.cancel_secret(&mut state, id, "expired");
                return Err("expired");
            }
            if op == "secret_decline" {
                self.publish_secret(request, "declined", None).map_err(|_| "internal_error")?;
                request.answer(json!({ "status": "declined" }));
                state.requests.remove(id);
                return Ok(());
            }
            let delivery = body
                .get("delivery")
                .and_then(Delivery::parse)
                .filter(|delivery| match delivery {
                    Delivery::Use => request.consumer.is_some(),
                    Delivery::RuntimeLogin => request.login,
                    Delivery::File => true,
                })
                .ok_or("delivery_not_offered")?;
            let value = open_value(&self.identity, field("sealed")?, id, bind).ok_or(STALE)?;
            if delivery == Delivery::Use && !secret_fetch::is_header_value(value.as_bytes()) {
                return Err(STALE);
            }
            if delivery != Delivery::RuntimeLogin {
                return self.settle_provided(&mut state, id, delivery, Some(value), from);
            }
            request.resolving = true;
            (delivery, value)
        };

        let logged_in = codex_login(value.as_bytes()).await;
        drop(value);
        let mut state = self.secrets.state.lock().unwrap();
        // The conversation may have been restarted meanwhile, which withdrew the request.
        let request = state.requests.get_mut(id).ok_or(STALE)?;
        request.resolving = false;
        if !logged_in {
            self.secrets.deadlines.notify_one();
            return Err("internal_error");
        }
        self.settle_provided(&mut state, id, delivery, None, from)
    }

    fn settle_provided(
        &self,
        state: &mut State,
        id: &str,
        delivery: Delivery,
        value: Option<SecretBytes>,
        from: &str,
    ) -> Result<(), Reject> {
        let request = state.requests.get_mut(id).ok_or("stale_secret")?;
        let now = Utc::now().timestamp_millis();
        let delete_at = now + request.ttl_ms;
        let path = match (delivery, &value) {
            (Delivery::File, Some(value)) => {
                let generation = request.record.data["runtimeGen"].as_str().unwrap_or_default();
                let path = self.secrets.directory.join(generation).join(id);
                write_secret_file(&path, value.as_bytes()).map_err(|err| {
                    warn!(error = %err, "failed to write a secret file");
                    "internal_error"
                })?;
                Some(path)
            }
            _ => None,
        };
        let resolution = json!({ "by": from, "at": now, "delivery": delivery.as_str(), "deleteAt": delete_at });
        if self.publish_secret(request, "completed", Some(("resolution", resolution))).is_err() {
            if let Some(path) = path {
                let _ = fs::remove_file(path);
            }
            return Err("internal_error");
        }
        let mut result = json!({ "status": "provided", "request": id, "delivery": delivery.as_str() });
        if let Some(ref path) = path {
            result["path"] = json!(path);
        }
        request.answer(result);
        if delivery == Delivery::RuntimeLogin {
            state.requests.remove(id);
        } else {
            let value = value.filter(|_| delivery == Delivery::Use).map(std::sync::Arc::new);
            request.grant = Some(Grant { delete_at, value, path });
            self.secrets.deadlines.notify_one();
        }
        Ok(())
    }

    /// The request is no longer in memory; its card says how it ended.
    fn apply_to_settled_secret(
        &self,
        thread: &str,
        item: &str,
        id: &str,
        op: &str,
        matches: &dyn Fn(&RecordBody, &str) -> bool,
        now: i64,
    ) -> Result<(), Reject> {
        let mut record: RecordBody = self
            .events
            .latest_record_of_item(thread, item)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .ok_or("stale_secret")?;
        let bind = record.data["bind"].as_str().unwrap_or_default();
        if record.kind != "secret_request" || record.data["request"] != id || record.status == "waiting" || !matches(&record, bind) {
            return Err("stale_secret");
        }
        let expired = record.status == "cancelled" && record.data["reason"] == "expired";
        let resolution = &record.data["resolution"];
        if expired || resolution["deleteAt"].as_i64().is_some_and(|at| at <= now) {
            return Err("expired");
        }
        // The runtime keeps its own copy after a login; deleting only updates the card.
        if op != "secret_delete" || record.status != "completed" || resolution["delivery"] != "runtime_login" {
            return Err("already_resolved");
        }
        record.status = "cancelled".to_owned();
        record.data["reason"] = json!("deleted");
        record.ts = now;
        self.emit_thread_record(thread, &record).map(|_| ()).map_err(|_| "internal_error")
    }

    fn publish_secret(&self, request: &mut Request, status: &str, extra: Option<(&str, Value)>) -> Result<(), String> {
        let mut record = request.record.clone();
        record.status = status.to_owned();
        record.ts = Utc::now().timestamp_millis();
        if let Some((key, value)) = extra {
            record.data[key] = value;
        }
        self.emit_thread_record(&request.thread, &record)?;
        request.record = record;
        Ok(())
    }

    fn cancel_secret(&self, state: &mut State, id: &str, reason: &str) {
        let Some(mut request) = state.requests.remove(id) else {
            return;
        };
        if let Some(path) = request.grant.take().and_then(|g| g.path) {
            if let Err(err) = fs::remove_file(&path) {
                error!(error = %err, "failed to delete a secret file");
            }
        }
        if let Err(err) = self.publish_secret(&mut request, "cancelled", Some(("reason", json!(reason)))) {
            warn!(thread = %request.thread, error = %err, "failed to update a secret request");
        }
        request.answer(json!({ "status": "cancelled", "reason": reason }));
    }

    fn cancel_thread_secrets(&self, state: &mut State, thread: &str, reason: &str) {
        let ids: Vec<String> =
            state.requests.iter().filter(|(_, r)| r.thread == thread).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.cancel_secret(state, &id, reason);
        }
    }

    /// Ends the thread's runtime generation: every open request and every grant is withdrawn.
    pub(crate) fn end_secret_session(&self, thread: &str, reason: &str) {
        let mut state = self.secrets.state.lock().unwrap();
        self.cancel_thread_secrets(&mut state, thread, reason);
        state.sessions.remove(thread);
    }

    pub(crate) fn end_all_secret_sessions(&self) {
        let mut state = self.secrets.state.lock().unwrap();
        let ids: Vec<String> = state.requests.keys().cloned().collect();
        for id in ids {
            self.cancel_secret(&mut state, &id, "runtime_restarted");
        }
        state.sessions.clear();
    }

    /// Withdraws requests nobody answered in time and grants past their lifetime. Runs until shutdown.
    pub(crate) async fn expire_secrets(&self) {
        loop {
            let now = Utc::now().timestamp_millis();
            let next = {
                let mut state = self.secrets.state.lock().unwrap();
                let open = state.requests.iter().filter(|(_, r)| !r.resolving);
                let (due, later): (Vec<_>, Vec<_>) =
                    open.map(|(id, r)| (r.deadline(), id.clone())).partition(|(at, _)| *at <= now);
                for (_, id) in due {
                    self.cancel_secret(&mut state, &id, "expired");
                }
                later.into_iter().map(|(at, _)| at).min()
            };
            // Wake at least hourly, because the clock can jump while the machine sleeps.
            let wait = next.map_or(3_600_000, |at| (at - now).clamp(1, 3_600_000));
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait as u64)) => {}
                _ = self.secrets.deadlines.notified() => {}
            }
        }
    }
}

pub(crate) fn secret_tool_catalog() -> Vec<Value> {
    vec![
        json!({
            "name": "request_secret",
            "description": "Ask the user for a credential. Returns the approved delivery and a request ID, or the path if the user chose a file. Never ask for a credential in a message.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["label", "reason"],
                "properties": {
                    "label": { "type": "string", "minLength": 1, "maxLength": 256 },
                    "reason": { "type": "string", "minLength": 1, "maxLength": 4096 },
                    "url": { "type": "string", "maxLength": 2048, "description": "HTTPS page where the user gets the credential." },
                    "ttlSec": { "type": "integer", "minimum": 1, "default": DEFAULT_TTL_SEC },
                    "consumer": {
                        "type": ["object", "null"],
                        "additionalProperties": false,
                        "required": ["kind", "host", "header", "scheme"],
                        "properties": {
                            "kind": { "const": "http" },
                            "host": { "type": "string", "description": "Exact dotted HTTPS hostname." },
                            "header": { "type": "string" },
                            "scheme": { "type": "string", "description": "Credential prefix, such as Bearer. Use an empty string for a raw header." }
                        }
                    }
                }
            }
        }),
        json!({
            "name": "secret_fetch",
            "description": "Make an HTTPS request through an approved credential grant for this session.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["request", "method", "path"],
                "properties": {
                    "request": { "type": "string" },
                    "method": { "enum": secret_fetch::METHODS },
                    "path": { "type": "string", "description": "Origin-relative path, beginning with a single slash." },
                    "query": { "type": "object", "additionalProperties": { "type": "string" } },
                    "body": { "type": "string" }
                }
            }
        }),
    ]
}

pub(crate) fn tool_result(text: &str, is_error: bool) -> Value {
    let mut result = json!({ "content": [{ "type": "text", "text": text }] });
    if is_error {
        result["isError"] = json!(true);
    }
    result
}

fn only<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    value.as_object().filter(|map| map.keys().all(|key| keys.contains(&key.as_str())))
}

fn bounded_text(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty() && text.encode_utf16().count() <= max)
}

fn is_https_link(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    !authority.is_empty()
        && !authority.contains(['@', '\\'])
        && !url.contains(|c: char| c.is_whitespace() || c.is_control())
}

/// Opens `canonical({request, bind, value})`, so a sealed value cannot be moved to another request.
pub(crate) fn open_value(identity: &DeviceIdentity, sealed: &str, request: &str, bind: &str) -> Option<SecretBytes> {
    let plain = SecretBytes(open_sealed_box(&identity.box_secret, &from_b64u(sealed).ok()?).ok()?);
    let parsed: Value = serde_json::from_slice(plain.as_bytes()).ok()?;
    let value = parsed["value"].as_str().filter(|value| !value.is_empty())?;
    let expected = json!({ "request": request, "bind": bind, "value": value });
    let canonical = SecretBytes(canonical_bytes(&expected).ok()?);
    (canonical.as_bytes() == plain.as_bytes()).then(|| SecretBytes(value.as_bytes().to_vec()))
}

fn write_secret_file(path: &Path, value: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().unwrap_or(Path::new("/"));
    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    let mut file = fs::OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        directory.mode(0o700);
        file.mode(0o600);
    }
    directory.create(parent)?;
    let written = file.open(path)?.write_all(value);
    if written.is_err() {
        let _ = fs::remove_file(path);
    }
    written
}

/// Reading another process's memory needs ptrace access. Yama grants that only to an ancestor, and
/// every agent is a descendant of this process. Elsewhere there is no check yet, so it fails closed.
fn memory_protected() -> bool {
    cfg!(target_os = "linux")
        && fs::read_to_string("/proc/sys/kernel/yama/ptrace_scope")
            .is_ok_and(|scope| matches!(scope.trim(), "1" | "2" | "3"))
}

/// Gives the value to Codex, which stores it itself. The agent chooses neither the program nor its
/// arguments.
async fn codex_login(value: &[u8]) -> bool {
    let Some(binary) = find_runtime_binary(RuntimeId::Codex, &crate::config::user_home()) else {
        return false;
    };
    run_login(&binary, value).await
}

pub(crate) async fn run_login(binary: &Path, value: &[u8]) -> bool {
    let command = tokio::process::Command::new(binary)
        .args(["-c", "analytics.enabled=false", "-c", "feedback.enabled=false"])
        .args(["-c", "otel.exporter=\"none\"", "-c", "otel.trace_exporter=\"none\""])
        .args(["-c", "otel.metrics_exporter=\"none\"", "login", "--with-api-key"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn();
    let Ok(mut child) = command else {
        return false;
    };
    let run = async {
        let mut stdin = child.stdin.take()?;
        stdin.write_all(value).await.ok()?;
        drop(stdin);
        child.wait().await.ok()
    };
    match tokio::time::timeout(LOGIN_TIMEOUT, run).await {
        Ok(status) => status.is_some_and(|status| status.success()),
        Err(_) => {
            // It must not write a sign-in after this has said that there is none.
            let _ = child.kill().await;
            false
        }
    }
}
