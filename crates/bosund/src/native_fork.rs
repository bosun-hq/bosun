//! Branches a session that was started outside Bosun, so that a thread goes on in it while the original
//! stays as it is (§5.2, "Native history continuation"). Claude Code is in `native_fork_claude.rs`.
//!
//! The branch must hold exactly the imported history. That can only be proven for the one Codex version
//! whose files were examined; with any other one the client offers to continue from the text instead.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tracing::{error, info};

use crate::account_store::NativeImport;
use crate::config::user_home;
use crate::crypto::sha256_parts;
use crate::engine::EngineShared;
use crate::native_fork_claude as claude;
use crate::native_history::codex_home;
use crate::protocol::RuntimeId;
use crate::prs::RuntimeBillingMode;
use crate::runtimes::codex::{build_codex_app_server_args, codex_launch_env};
use crate::runtimes::discovery::find_runtime_binary;

const VERSION: &str = "0.172.0";
const PROVIDER: &str = "openai";
const MAX_FILES: usize = 50;
const MAX_FOUND: usize = 4096;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_HEAD_BYTES: u64 = 64 * 1024;
const MAX_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const RPC_TIMEOUT: Duration = Duration::from_secs(30);

/// What the first turn of a continued thread branches off, and how that ended.
#[derive(Serialize, Deserialize)]
struct Continuation {
    #[serde(flatten)]
    source: Source,
    #[serde(default)]
    session: Option<String>,
    #[serde(default)]
    failed: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Source {
    Codex(Fork),
    Claude(claude::Fork),
}

/// A branch of a Codex session, and how far that got.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Fork {
    source: String,
    cwd: PathBuf,
    model: String,
    lines: usize,
    digest: String,
    home: PathBuf,
    account: Value,
    /// Set before Codex is asked. Without a reply nobody knows which session is ours.
    #[serde(default)]
    asked: Option<Vec<String>>,
    #[serde(default)]
    reply: Option<Reply>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Reply {
    session: String,
    path: PathBuf,
}

/// Checks that the session can be branched. The branch is made by the first turn.
pub(crate) async fn prepare(shared: &EngineShared, import: &NativeImport, cwd: &Path) -> Option<String> {
    is_uuid(&import.session).then_some(())?;
    uses_subscription(shared, import.runtime).then_some(())?;
    match import.runtime {
        RuntimeId::Codex => prepare_codex(shared, import, cwd).await,
        RuntimeId::Claude => claude::prepare(import, cwd).await,
        _ => None,
    }
}

/// The sessions belong to the signed-in account. A key must not take one over.
fn uses_subscription(shared: &EngineShared, runtime: RuntimeId) -> bool {
    shared.machine_prefs.chosen_billing(runtime.as_str()) != Some(RuntimeBillingMode::ApiKey)
        && shared.machine_prefs.key_in_use(runtime).is_none()
}

async fn prepare_codex(shared: &EngineShared, import: &NativeImport, cwd: &Path) -> Option<String> {
    let models = shared.usage_store.load_models(RuntimeId::Codex, None).ok()??;
    let model = models.iter().find(|model| model.default == Some(true)).or_else(|| models.first())?.id.clone();
    let mut fork = Fork {
        source: import.session.clone(),
        cwd: cwd.to_path_buf(),
        model,
        lines: import.through,
        digest: import.digest.clone(),
        home: fs::canonicalize(codex_home()).ok()?,
        account: Value::Null,
        asked: None,
        reply: None,
    };
    let mut codex = Codex::start(&fork).await?;
    let _source = hold(&fork.home, &fork.source)?;
    let path = codex.path_of(&fork, &fork.source).await?;
    let files = scan(&fork, MAX_FILES - 1)?;
    let source = Rollout::read(unique(&files, &fork.source, &path)?)?;
    source.is_import(&fork).then_some(())?;
    codex.has_no_goal(&fork.source).await?;
    fork.account = codex.account().await?;
    serde_json::to_string(&fork).ok()
}

/// Before a turn: makes the branch if the thread still needs one.
pub(crate) async fn before_turn(shared: &EngineShared, thread: &str) -> Result<(), ()> {
    let saved = shared.events.native_continuation(thread).map_err(|err| {
        error!(%thread, error = %err, "failed to read what a thread continues");
    })?;
    let Some(saved) = saved else { return Ok(()) };
    let mut continuation: Continuation = serde_json::from_str(&saved).map_err(|_| ())?;
    if continuation.session.is_some() {
        return Ok(());
    }
    if continuation.failed {
        return Err(());
    }
    let save = |state: serde_json::Result<String>| {
        shared.events.put_native_continuation(thread, &state.ok()?).ok()
    };
    let runtime = match continuation.source {
        Source::Codex(_) => RuntimeId::Codex,
        Source::Claude(_) => RuntimeId::Claude,
    };
    let session = match &mut continuation.source {
        _ if !uses_subscription(shared, runtime) => None,
        Source::Codex(fork) => branch(fork, &|fork| save(serde_json::to_string(fork))).await,
        Source::Claude(fork) => match claude::Local::find() {
            Some(local) => claude::branch(fork, &local, &|fork| save(serde_json::to_string(fork))).await,
            None => None,
        },
    };
    let bound = session.filter(|session| shared.events.ensure_thread(thread, runtime, Some(session)).is_ok());
    continuation.failed = bound.is_none();
    continuation.session = bound;
    if save(serde_json::to_string(&continuation)).is_none() || continuation.failed {
        error!(%thread, %runtime, "a session could not be continued");
        return Err(());
    }
    info!(%thread, %runtime, "continues a session that was started outside Bosun");
    Ok(())
}

async fn branch(fork: &mut Fork, save: &impl Fn(&Fork) -> Option<()>) -> Option<String> {
    let mut codex = Codex::start(fork).await?;
    (codex.account().await? == fork.account).then_some(())?;
    let _source = hold(&fork.home, &fork.source)?;
    let path = codex.path_of(fork, &fork.source).await?;
    let files = scan(fork, if fork.asked.is_some() { MAX_FILES } else { MAX_FILES - 1 })?;
    let source_path = unique(&files, &fork.source, &path)?.to_path_buf();
    Rollout::read(&source_path)?.is_import(fork).then_some(())?;
    if fork.asked.is_none() {
        codex.has_no_goal(&fork.source).await?;
        fork.asked = Some(files.iter().map(|file| file.id.clone()).collect());
        save(fork)?;
        let result = codex
            .request("thread/fork", json!({
                "threadId": fork.source, "cwd": fork.cwd, "ephemeral": false, "excludeTurns": true,
                "deferGoalContinuation": true, "attachToSource": false, "model": fork.model,
                "modelProvider": PROVIDER, "permissions": ":read-only", "approvalPolicy": "never",
                "approvalsReviewer": "user",
            }))
            .await?;
        fork.reply = Some(accept(fork, &result)?);
        save(fork)?;
        // A second process shows what was really written.
        codex.stop().await;
        codex = Codex::start(fork).await?;
    }
    let reply = fork.reply.clone()?;
    let _branch = hold(&fork.home, &reply.session)?;
    (codex.account().await? == fork.account).then_some(())?;
    (codex.path_of(fork, &fork.source).await? == path).then_some(())?;
    (codex.path_of(fork, &reply.session).await? == reply.path).then_some(())?;
    codex.has_no_goal(&reply.session).await?;
    let files = scan(fork, MAX_FILES)?;
    let source = Rollout::read(unique(&files, &fork.source, &path)?)?;
    let branch = Rollout::read(unique(&files, &reply.session, &reply.path)?)?;
    (source.is_import(fork) && branch.continues(&source, fork, &reply.session)).then_some(reply.session)
}

/// Checks Codex's answer to the request for a branch.
fn accept(fork: &Fork, result: &Value) -> Option<Reply> {
    let thread = &result["thread"];
    let session = thread["id"].as_str().filter(|id| is_uuid(id))?;
    let is_new = session != fork.source && !fork.asked.as_ref()?.iter().any(|known| known == session);
    let is_ours = thread["forkedFromId"] == fork.source.as_str()
        && thread["cliVersion"] == VERSION
        && thread["ephemeral"] == false
        && thread["cwd"] == json!(fork.cwd)
        && thread["attachedToThreadId"].is_null();
    let is_read_only = result["model"] == fork.model.as_str()
        && result["modelProvider"] == PROVIDER
        && result["cwd"] == json!(fork.cwd)
        && result["approvalPolicy"] == "never"
        && result["approvalsReviewer"] == "user"
        && result["activePermissionProfile"] == json!({ "id": ":read-only", "extends": null })
        && result["sandbox"] == json!({ "type": "readOnly", "networkAccess": false })
        && result["runtimeWorkspaceRoots"] == json!([fork.cwd]);
    (is_new && is_ours && is_read_only)
        .then(|| Some(Reply { session: session.to_owned(), path: thread["path"].as_str()?.into() }))?
}

pub(crate) fn is_uuid(id: &str) -> bool {
    id.len() == 36
        && id.char_indices().all(|(at, c)| match at {
            8 | 13 | 18 | 23 => c == '-',
            _ => matches!(c, '0'..='9' | 'a'..='f'),
        })
}

/// A Codex app server without any thread loaded.
struct Codex {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    requests: u64,
}

impl Codex {
    async fn start(fork: &Fork) -> Option<Self> {
        let mut env: HashMap<String, String> = codex_launch_env();
        env.insert("CODEX_HOME".to_owned(), fork.home.to_str()?.to_owned());
        let mut child = Command::new(find_runtime_binary(RuntimeId::Codex, &user_home())?)
            .args(build_codex_app_server_args())
            // A goal can only be read with the feature on, also when the person has it off.
            .args(["-c", "features.goals=true"])
            .current_dir(&fork.cwd)
            .env_clear()
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        let (stdin, stdout) = (child.stdin.take()?, BufReader::new(child.stdout.take()?));
        let mut codex = Self { child, stdin, stdout, requests: 0 };
        let hello = codex
            .request("initialize", json!({
                "clientInfo": { "name": "Bosun", "title": "Bosun", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": { "experimentalApi": true, "requestAttestation": false, "explicitGatewayOauth": true },
            }))
            .await?;
        let is_known = hello["userAgent"].as_str()?.starts_with(&format!("Bosun/{VERSION} "));
        (is_known && hello["codexHome"] == json!(fork.home)).then_some(())?;
        codex.send(&json!({ "method": "initialized" })).await?;
        Some(codex)
    }

    async fn send(&mut self, frame: &Value) -> Option<()> {
        self.stdin.write_all(format!("{frame}\n").as_bytes()).await.ok()
    }

    async fn request(&mut self, method: &str, params: Value) -> Option<Value> {
        tokio::time::timeout(RPC_TIMEOUT, self.exchange(method, params)).await.ok()?
    }

    async fn exchange(&mut self, method: &str, params: Value) -> Option<Value> {
        self.requests += 1;
        let id = self.requests;
        self.send(&json!({ "id": id, "method": method, "params": params })).await?;
        loop {
            let mut line = String::new();
            (self.stdout.read_line(&mut line).await.ok()? > 0).then_some(())?;
            let Ok(frame) = serde_json::from_str::<Value>(&line) else { continue };
            if frame["method"].is_string() {
                if !frame["id"].is_null() {
                    let refusal = json!({ "id": frame["id"], "error": { "code": -32601, "message": "not supported" } });
                    self.send(&refusal).await?;
                }
            } else if frame["id"] == id {
                return frame.get("result").cloned();
            }
        }
    }

    async fn path_of(&mut self, fork: &Fork, session: &str) -> Option<PathBuf> {
        let read = self.request("thread/read", json!({ "threadId": session, "includeTurns": false })).await?;
        let thread = &read["thread"];
        let is_branch = thread["forkedFromId"] == fork.source.as_str() && thread["attachedToThreadId"].is_null();
        let matches = thread["id"] == session
            && thread["cliVersion"] == VERSION
            && thread["cwd"] == json!(fork.cwd)
            && thread["status"]["type"] == "notLoaded"
            && (session == fork.source || is_branch);
        matches.then(|| thread["path"].as_str().map(PathBuf::from))?
    }

    async fn has_no_goal(&mut self, session: &str) -> Option<()> {
        let goal = self.request("thread/goal/get", json!({ "threadId": session })).await?;
        goal.get("goal")?.is_null().then_some(())
    }

    /// The login the session runs on.
    async fn account(&mut self) -> Option<Value> {
        let read = self.request("account/read", json!({ "refreshToken": false })).await?;
        Some(json!([read["account"]["type"], read["userId"], read["workspaceRouting"]["chatgptAccountId"]]))
    }

    async fn stop(mut self) {
        drop(self.stdin);
        if tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await.is_err() {
            let _ = self.child.kill().await;
        }
    }
}

fn open(path: &Path, options: &mut OpenOptions) -> Option<File> {
    let file = options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).mode(0o600).open(path).ok()?;
    file.metadata().ok()?.is_file().then_some(file)
}

/// Keeps every Codex process from writing to the session until it is dropped.
struct Hold {
    session: File,
    directory: File,
}

impl Drop for Hold {
    fn drop(&mut self) {
        // Closing alone can leave the locks for a moment to a program that another task starts meanwhile.
        let _ = self.session.unlock();
        let _ = self.directory.unlock();
    }
}

fn hold(home: &Path, session: &str) -> Option<Hold> {
    let dir = home.join("thread-writer-locks");
    let lock = |file: File, how: i32| (unsafe { libc::flock(file.as_raw_fd(), how | libc::LOCK_NB) } == 0).then_some(file);
    // Codex removes idle lock files, but not while the directory is locked.
    let directory = lock(open(&dir.join(".coordination.lock"), OpenOptions::new().read(true))?, libc::LOCK_SH)?;
    let file = open(&dir.join(format!("{session}.lock")), OpenOptions::new().read(true).write(true).create(true))?;
    Some(Hold { session: lock(file, libc::LOCK_EX)?, directory })
}

struct Found {
    path: PathBuf,
    id: String,
    /// Codex can fall back to other files of the same session.
    alone: bool,
}

/// The recent sessions in the directory of the conversation. `None` when that can't be told completely.
fn scan(fork: &Fork, limit: usize) -> Option<Vec<Found>> {
    let mut paths = Vec::new();
    for name in ["sessions", "archived_sessions"] {
        let root = fork.home.join(name);
        if root.exists() || name == "sessions" {
            list(&root, &mut paths)?;
        }
    }
    let mut copies: HashMap<String, usize> = HashMap::new();
    for path in &paths {
        *copies.entry(id_in_name(path)?).or_default() += 1;
    }
    let oldest = Utc::now().timestamp_millis() - MAX_AGE_MS;
    let mut found = Vec::new();
    for path in paths {
        let meta = fs::symlink_metadata(&path).ok()?;
        if meta.mtime() * 1000 < oldest {
            continue;
        }
        let mut head = Vec::new();
        open(&path, OpenOptions::new().read(true))?.take(MAX_HEAD_BYTES).read_to_end(&mut head).ok()?;
        let end = head.iter().position(|byte| *byte == b'\n')?;
        let row: Value = serde_json::from_slice(&head[..end]).ok()?;
        let id = row["payload"]["id"].as_str().filter(|id| is_uuid(id) && row["type"] == "session_meta")?.to_owned();
        if row["payload"]["cwd"] != json!(fork.cwd) {
            continue;
        }
        (found.len() < limit && meta.len() <= MAX_FILE_BYTES).then_some(())?;
        let alone = id_in_name(&path)? == id && copies.get(&id) == Some(&1);
        found.push(Found { path, id, alone });
    }
    Some(found)
}

fn list(dir: &Path, found: &mut Vec<PathBuf>) -> Option<()> {
    for entry in fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        if entry.file_type().ok()?.is_dir() {
            list(&entry.path(), found)?;
        } else if name.starts_with("rollout-") && name.ends_with(".jsonl") {
            (found.len() < MAX_FOUND).then(|| found.push(entry.path()))?;
        }
    }
    Some(())
}

fn id_in_name(path: &Path) -> Option<String> {
    let name = path.file_stem()?.to_str()?;
    name.get(name.len().checked_sub(36)?..).filter(|id| is_uuid(id)).map(str::to_owned)
}

fn unique<'a>(files: &'a [Found], id: &str, path: &Path) -> Option<&'a Path> {
    let mut own = files.iter().filter(|file| file.id == id);
    let file = own.next()?;
    (own.next().is_none() && file.alone && file.path == path).then_some(&file.path)
}

/// The whole file of a session.
struct Rollout {
    rows: Vec<Value>,
    size: usize,
    digest: String,
}

impl Rollout {
    fn read(path: &Path) -> Option<Self> {
        let mut bytes = Vec::new();
        open(path, OpenOptions::new().read(true))?.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes).ok()?;
        (bytes.len() as u64 <= MAX_FILE_BYTES).then_some(())?;
        let text = std::str::from_utf8(&bytes).ok()?.strip_suffix('\n')?;
        let rows = text
            .split('\n')
            .map(|line| serde_json::from_str(line).ok().filter(|row: &Value| row["type"].is_string() && row["payload"].is_object()))
            .collect::<Option<Vec<Value>>>()?;
        let digest = sha256_parts(&[&bytes]).iter().map(|byte| format!("{byte:02x}")).collect();
        Some(Self { rows, size: bytes.len(), digest })
    }

    fn head(&self) -> &Value {
        &self.rows[0]["payload"]
    }

    /// Exactly the conversation that was imported, with nothing added since.
    fn is_import(&self, fork: &Fork) -> bool {
        let head = self.head();
        head["id"] == fork.source.as_str()
            && head["history_mode"] == "paginated"
            && head["history_base"].is_null()
            && head["forked_from_id"].is_null()
            && self.rows.len() == fork.lines
            && self.digest == fork.digest
            && self
                .rows
                .iter()
                .enumerate()
                .all(|(at, row)| row["ordinal"] == at && (at == 0) == (row["type"] == "session_meta"))
    }

    /// A branch at the end of `source` in which nothing happened yet.
    fn continues(&self, source: &Self, fork: &Fork, session: &str) -> bool {
        let head = self.head();
        let base = json!({
            "thread_id": fork.source, "end_ordinal_exclusive": source.rows.len(), "end_byte_offset": source.size,
        });
        head["id"] == session
            && head["cwd"] == json!(fork.cwd)
            && head["history_base"] == base
            && head["forked_from_id"] == fork.source.as_str()
            && head["history_mode"] == "paginated"
            && matches!(head["attached_thread"], Value::Null | Value::Bool(false))
            && self.rows[0]["ordinal"] == source.rows.len()
            && match &self.rows[1..] {
                [] => true,
                [settings] => is_settings_row(settings, fork, session),
                _ => false,
            }
    }
}

/// Codex notes the settings of the request for the branch in it.
fn is_settings_row(row: &Value, fork: &Fork, session: &str) -> bool {
    let is_time = row["timestamp"].as_str().is_some_and(|at| at.ends_with('Z') && DateTime::parse_from_rfc3339(at).is_ok());
    is_time
        && *row
            == json!({
                "timestamp": row["timestamp"], "ordinal": fork.lines + 1, "type": "event_msg", "payload": {
                    "type": "thread_settings_applied", "thread_id": session, "thread_settings": {
                        "model": fork.model, "model_provider_id": PROVIDER, "approval_policy": "never",
                        "approvals_reviewer": "user", "requested_approvals_reviewer": "user", "cwd": fork.cwd,
                        "runtime_workspace_roots": [fork.cwd], "disabled_plugin_ids": [],
                        "permission_profile": {
                            "type": "managed", "file_system": {
                                "type": "restricted",
                                "entries": [{ "path": { "type": "special", "value": { "kind": "root" } }, "access": "read" }],
                            }, "network": "restricted",
                        },
                        "active_permission_profile": { "id": ":read-only" },
                        "collaboration_mode": {
                            "mode": "default",
                            "settings": { "model": fork.model, "reasoning_effort": null, "developer_instructions": null },
                        },
                    },
                },
            })
}
