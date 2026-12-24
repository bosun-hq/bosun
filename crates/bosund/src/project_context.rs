//! What every Thread of a project starts from: its goal, its rules and what was decided.
//!
//! The project's main chat holds it as one record. The main chat and its Threads get it before their
//! agent's input, on the first turn of a native session and again once it changed. A Thread whose main
//! chat is on another machine asks that machine before each turn, and keeps a copy for when it is off.
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tracing::{error, warn};

use crate::crypto::DeviceRole;
use crate::identity_ext::DeviceInfo;
use crate::engine::{gen_id, EngineSession, EngineShared, ThreadRuntimeState};
use crate::protocol::{RecordBody, RuntimeId};
use crate::task_outcome::cut_utf8;
use crate::task_store;
use crate::thread_move::{self, Move, MoveState};
use crate::thread_ops::{ThreadOpError, PROJECT_CHAT_ROLE};
use crate::upgrade::DirectRouteTarget;

const CONTEXT_ITEM: &str = "itm_context";
const RESULT_ITEM: &str = "itm_result";
/// Limit of the context and of a Thread's conclusion, as JSON.
const MAX_BYTES: usize = 64 * 1024;
/// Limits of what one machine tells another about its Threads.
const MAX_ANSWERED: usize = 100;
const MAX_ANSWERED_SUMMARY: usize = 4 * 1024;
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a turn waits for the project's context of another machine.
const CONTEXT_TIMEOUT: Duration = Duration::from_secs(3);
/// How often a main chat may have moved.
const MAX_MOVES: usize = 32;
const MAX_REV: u64 = (1 << 53) - 2;

pub(crate) const PROJECT_TOOLS: [&str; 3] = ["finish_thread", "record_decision", "list_threads"];

/// Added for a Thread of a project.
const THREAD_GUIDANCE: &str = "\
This is a Thread of a project. A Thread is one goal.\n\
When the goal is reached, call finish_thread with a short conclusion. Call it again if the conclusion changes.\n\
Use record_decision only for what every later Thread of the project has to know.\n";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    id: String,
    text: String,
    ts: i64,
    /// The Thread that recorded it. Absent when the user wrote it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thread: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectContext {
    #[serde(default)]
    rev: u64,
    goal: String,
    rules: String,
    decisions: Vec<Decision>,
}

impl ProjectContext {
    fn parse(value: &Value) -> Result<Self, ThreadOpError> {
        let context: Self = serde_json::from_value(value.clone())
            .map_err(|_| ThreadOpError::invalid("context must have goal, rules and decisions"))?;
        if context.rev > MAX_REV
            || context.decisions.iter().any(|d| d.id.is_empty() || d.text.trim().is_empty())
        {
            return Err(ThreadOpError::invalid("invalid context"));
        }
        if context.too_large() {
            return Err(ThreadOpError::new("too_large", "context exceeds 64 KiB"));
        }
        Ok(context)
    }

    /// A copy for a Thread whose main chat is on another machine. It counts its own changes.
    pub(crate) fn parse_snapshot(value: &Value) -> Result<Self, ThreadOpError> {
        Ok(Self { rev: 1, ..Self::parse(value)? })
    }

    fn too_large(&self) -> bool {
        json!(self).to_string().len() > MAX_BYTES
    }

    fn is_empty(&self) -> bool {
        self.goal.trim().is_empty() && self.rules.trim().is_empty() && self.decisions.is_empty()
    }

    fn render(&self) -> String {
        let decisions: Vec<_> = self.decisions.iter().map(|d| format!("- {}", d.text.trim())).collect();
        let mut body = String::new();
        for (title, text) in [
            ("Goal", self.goal.trim()),
            ("Rules", self.rules.trim()),
            ("Decisions", &decisions.join("\n")),
        ] {
            if !text.is_empty() {
                body.push_str(&format!("{title}:\n{text}\n"));
            }
        }
        if body.is_empty() {
            body.push_str("(empty)\n");
        }
        format!(
            "Bosun adds the project's shared context below. The user did not type it with this message. \
             Follow its goal, rules and decisions. It replaces every earlier version.\n\
             <bosun_project_context>\n{}</bosun_project_context>\n",
            body.replace("</bosun_project_context", "<\\/bosun_project_context")
        )
    }
}

fn record(item: &str, kind: &str, run: Option<&str>, data: Value) -> RecordBody {
    RecordBody {
        item: item.to_owned(),
        kind: kind.to_owned(),
        run: run.map(str::to_owned),
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data,
        native: None,
    }
}

// --- Where a thread belongs ---

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Place {
    /// Not part of a project that has a main chat.
    Other,
    MainChat,
    /// `chat` is where the main chat goes on after its moves, and `local` whether this machine holds it.
    Thread { chat: String, local: bool },
}

/// The main chat named by the header of a Thread the user opened.
pub(crate) fn home_of(state: &ThreadRuntimeState) -> Option<&str> {
    state.last_header.as_ref()?.data["home"].as_str()
}

fn is_local_main_chat(shared: &EngineShared, thread: &str) -> bool {
    if let Some(state) = shared.threads.lock().unwrap().get(thread) {
        return state.is_project_chat();
    }
    // After a restart a Thread can continue before its main chat is loaded.
    shared.events.read_records(thread, 0, 0, 1).is_ok_and(|records| {
        records.first().is_some_and(|genesis| {
            serde_json::from_str::<RecordBody>(&genesis.payload_json)
                .is_ok_and(|body| body.kind == "thread" && body.data["role"] == PROJECT_CHAT_ROLE)
        })
    })
}

pub(crate) fn place(shared: &EngineShared, thread: &str) -> Place {
    let (home, parent) = match shared.threads.lock().unwrap().get(thread) {
        None => return Place::Other,
        Some(state) if state.is_project_chat() => return Place::MainChat,
        Some(state) => (home_of(state).map(str::to_owned), state.parent_thread.clone()),
    };
    let opened_by_user = home.is_some();
    let Some(chat) = home.or(parent) else {
        return Place::Other;
    };
    let was_local = is_local_main_chat(shared, &chat);
    let chat = after_moves(shared, chat);
    let local = is_local_main_chat(shared, &chat);
    // A subtask of an ordinary thread has a parent too. From another machine, only the copy tells.
    if was_local || opened_by_user || stored(shared, thread).is_some() {
        Place::Thread { chat, local }
    } else {
        Place::Other
    }
}

/// The thread that carries on `chat`, as far as this machine knows: it left here or arrived here.
fn after_moves(shared: &EngineShared, mut chat: String) -> String {
    for _ in 0..MAX_MOVES {
        let next = match thread_move::current(shared, &chat) {
            Ok(Some(Move { state: MoveState::Moved, to })) => Some(to),
            _ => moved_here(shared).into_iter().find_map(|(old, new)| (old == chat).then_some(new)),
        };
        match next {
            Some(next) => chat = next,
            None => break,
        }
    }
    chat
}

/// The main chats that came from another machine, each with the thread it was there.
fn moved_here(shared: &EngineShared) -> Vec<(String, String)> {
    let threads = shared.threads.lock().unwrap();
    let earlier = |state: &ThreadRuntimeState| Some(state.last_header.as_ref()?.data["continues"].as_str()?.to_owned());
    threads
        .iter()
        .filter(|(_, state)| state.is_project_chat())
        .filter_map(|(id, state)| Some((earlier(state)?, id.clone())))
        .collect()
}

/// `chat` and the threads that the same main chat had before and after its moves, as far as this
/// machine knows. Its Threads name the one it had when they were created.
fn chat_ids(shared: &EngineShared, chat: &str) -> Vec<String> {
    let links = moved_here(shared);
    let mut ids = vec![chat.to_owned()];
    let mut next = 0;
    while next < ids.len() && ids.len() < MAX_MOVES {
        let id = ids[next].clone();
        let later = after_moves(shared, id.clone());
        let linked = links.iter().filter_map(|(old, new)| {
            if *old == id { Some(new.clone()) } else { (*new == id).then(|| old.clone()) }
        });
        for other in linked.chain([later]).collect::<Vec<_>>() {
            if !ids.contains(&other) {
                ids.push(other);
            }
        }
        next += 1;
    }
    ids
}

/// The main chat that a fork of `source` belongs to. A fork of the main chat itself is a Thread of it.
pub(crate) fn fork_home(shared: &EngineShared, source: &str) -> Option<String> {
    match place(shared, source) {
        Place::Other => None,
        Place::MainChat => Some(source.to_owned()),
        Place::Thread { chat, .. } => Some(chat),
    }
}

// --- Reading and writing ---

fn latest(shared: &EngineShared, thread: &str, item: &str) -> Option<Value> {
    let raw = match shared.events.latest_record_of_item(thread, item) {
        Ok(raw) => raw?,
        Err(err) => {
            warn!(%thread, item, error = %err, "failed to read project record");
            return None;
        }
    };
    serde_json::from_str::<RecordBody>(&raw).ok().map(|body| body.data)
}

/// The context record in `thread`: the project's own in a main chat, a copy in a Thread.
fn stored(shared: &EngineShared, thread: &str) -> Option<ProjectContext> {
    serde_json::from_value(latest(shared, thread, CONTEXT_ITEM)?).ok()
}

fn current(shared: &EngineShared, thread: &str) -> Option<(String, ProjectContext)> {
    let source = match place(shared, thread) {
        Place::Other => return None,
        Place::Thread { chat, local: true } => chat,
        Place::MainChat | Place::Thread { local: false, .. } => thread.to_owned(),
    };
    if let Some(context) = stored(shared, &source) {
        return Some((source, context));
    }
    // The main chat left this machine, and the one it went to has not answered yet.
    let left = {
        let threads = shared.threads.lock().unwrap();
        let state = threads.get(thread)?;
        home_of(state).map(str::to_owned).or_else(|| state.parent_thread.clone())?
    };
    let context = stored(shared, &left)?;
    Some((left, context))
}

/// Keeps the copy of a Thread whose main chat is on another machine.
pub(crate) fn save_snapshot(shared: &EngineShared, thread: &str, context: &ProjectContext) {
    if let Place::Thread { local: true, .. } = place(shared, thread) {
        return;
    }
    let body = record(CONTEXT_ITEM, "project_context", None, json!(context));
    if let Err(err) = shared.emit_thread_record(thread, &body) {
        warn!(%thread, error = %err, "failed to save the project context copy");
    }
}

/// Brings the copy of a Thread up to date before its turn. Without an answer the last copy stays.
pub(crate) async fn refresh(shared: &EngineShared, thread: &str) {
    let Place::Thread { chat, local: false } = place(shared, thread) else {
        return;
    };
    let request = |chat: &str| json!({ "op": "project_context", "chat": chat });
    let Some(answer) = ask_holder(shared, thread, chat, request).await else {
        return;
    };
    let Ok(mut context) = ProjectContext::parse(&answer["context"]) else {
        return;
    };
    let before = stored(shared, thread);
    context.rev = before.as_ref().map_or(0, |before| before.rev);
    if before.unwrap_or_default() == context {
        return;
    }
    context.rev += 1;
    save_snapshot(shared, thread, &context);
}

fn other_machines(shared: &EngineShared) -> Vec<String> {
    let list = shared.terminal_device_list.lock().unwrap();
    list.active_devices(Some(DeviceRole::Machine))
        .into_iter()
        .filter(|device| device.device != shared.identity.device)
        .map(|device| device.device.clone())
        .collect()
}

/// Asks the machine that holds the main chat. Nothing here says which one that is, so every machine
/// that is online is asked, and only the right one accepts.
async fn ask_holder(
    shared: &EngineShared,
    thread: &str,
    mut chat: String,
    request: impl Fn(&str) -> Value,
) -> Option<Value> {
    let route = shared.thread_route(thread);
    let bridge = &shared.direct_bridge;
    let mut machines = other_machines(shared);
    machines.retain(|machine| bridge.is_peer_online_local(machine) || bridge.is_peer_online_remote(machine));
    for _ in 0..MAX_MOVES {
        if machines.is_empty() {
            return None;
        }
        let body = &request(&chat);
        let answers = machines.iter().map(|machine| {
            Box::pin(async move {
                let answer = ask(shared, route, machine, body, CONTEXT_TIMEOUT).await;
                answer.filter(|answer| answer["outcome"] == "accepted").ok_or(())
            })
        });
        let (answer, _) = futures_util::future::select_ok(answers).await.ok()?;
        match answer["movedTo"].as_str() {
            Some(to) => chat = to.to_owned(),
            None => return Some(answer),
        }
    }
    None
}

async fn ask(
    shared: &EngineShared,
    route: DirectRouteTarget,
    machine: &str,
    request: &Value,
    limit: Duration,
) -> Option<Value> {
    let command = format!("cmd_project_{}", crate::service::uuid_v4());
    let answer = crate::peer_commands::expect_answer(shared, machine, &command);
    shared.send_peer_command_on(route, machine, &command, request, shared.checkpoint()).ok()?;
    tokio::time::timeout(limit, answer).await.ok()?.ok()
}

pub(crate) fn copy_snapshot(shared: &EngineShared, source: &str, fork: &str) {
    if let Place::Thread { local: false, .. } = place(shared, source) {
        if let Some(context) = stored(shared, source) {
            save_snapshot(shared, fork, &context);
        }
    }
}

/// The copy that a subtask on another machine needs. An empty one still tells it that it is a Thread.
pub(crate) fn for_remote_task(shared: &EngineShared, parent: &str) -> Option<ProjectContext> {
    (place(shared, parent) == Place::MainChat).then(|| stored(shared, parent).unwrap_or_default())
}

#[derive(Debug, PartialEq, Eq)]
enum SaveError {
    Conflict(u64),
    TooLarge,
    Unavailable,
}

/// Replaces the main chat's context and returns the new rev. No other save can come in between.
fn save(
    shared: &EngineShared,
    chat: &str,
    change: impl FnOnce(ProjectContext) -> Result<ProjectContext, SaveError>,
) -> Result<u64, SaveError> {
    let mut threads = shared.threads.lock().unwrap();
    let state = threads
        .get_mut(chat)
        .filter(|state| state.is_project_chat())
        .ok_or(SaveError::Unavailable)?;
    let raw = shared
        .events
        .latest_record_of_item(chat, CONTEXT_ITEM)
        .map_err(|_| SaveError::Unavailable)?;
    let before = match raw {
        None => ProjectContext::default(),
        Some(raw) => serde_json::from_str::<RecordBody>(&raw)
            .and_then(|body| serde_json::from_value(body.data))
            .map_err(|_| SaveError::Unavailable)?,
    };
    let rev = before.rev;
    let mut after = change(before)?;
    if after.too_large() {
        return Err(SaveError::TooLarge);
    }
    after.rev = rev + 1;
    let body = record(CONTEXT_ITEM, "project_context", None, json!(after));
    shared
        .emit_thread_record_locked(chat, state, &body)
        .map_err(|_| SaveError::Unavailable)?;
    Ok(after.rev)
}

/// `project_context_set`
pub(crate) fn handle_set(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let reject = |reason: &str| session.send_rejected(shared, sender, cmd_id, reason);
    let Some(thread) = body["thread"].as_str() else {
        return reject("invalid");
    };
    if body["rev"].as_u64().is_none() {
        return reject("invalid");
    }
    let next = match ProjectContext::parse(body) {
        Ok(next) => next,
        Err(err) => return reject(err.code()),
    };
    let is_main_chat = shared.threads.lock().unwrap().get(thread).map(ThreadRuntimeState::is_project_chat);
    match is_main_chat {
        None => return reject("unknown_thread"),
        Some(false) => return reject("invalid"),
        Some(true) => {}
    }
    let saved = save(shared, thread, |before| {
        if before.rev == next.rev { Ok(next) } else { Err(SaveError::Conflict(before.rev)) }
    });
    let mut extra = Map::new();
    extra.insert("thread".into(), json!(thread));
    match saved {
        Ok(rev) => {
            extra.insert("item".into(), json!(CONTEXT_ITEM));
            extra.insert("rev".into(), json!(rev));
            session.send_accepted(shared, sender, cmd_id, "applied", extra);
        }
        Err(SaveError::Conflict(rev)) => {
            extra.insert("outcome".into(), json!("rejected"));
            extra.insert("reason".into(), json!("conflict"));
            extra.insert("rev".into(), json!(rev));
            session.send_command_result(shared, sender, cmd_id, extra);
        }
        Err(SaveError::TooLarge) => reject("too_large"),
        Err(SaveError::Unavailable) => reject("unavailable"),
    }
}

// --- Before the agent's input ---

pub(crate) struct TurnContext {
    pub(crate) text: String,
    source: String,
    rev: u64,
}

/// The context to put before this turn's input, unless the native session already has this version.
pub(crate) fn for_turn(
    shared: &EngineShared,
    thread: &str,
    runtime: RuntimeId,
    native_session: Option<&str>,
    prompt: &str,
) -> Option<TurnContext> {
    let (source, context) = current(shared, thread)?;
    // Claude only runs a command at the very start of its input. The next turn brings the context.
    if runtime == RuntimeId::Claude && is_slash_command(prompt) {
        return None;
    }
    let seen = shared
        .events
        .seen_project_context(thread)
        .unwrap_or_else(|err| {
            warn!(%thread, error = %err, "failed to read the delivered project context");
            None
        })
        .filter(|seen| native_session == Some(seen.session.as_str()));
    match seen {
        Some(seen) if seen.source == source && seen.rev == context.rev => return None,
        None if context.is_empty() => return None,
        _ => {}
    }
    Some(TurnContext { text: context.render(), source, rev: context.rev })
}

fn is_slash_command(prompt: &str) -> bool {
    let name = prompt.trim_start().strip_prefix('/').and_then(|rest| rest.split_whitespace().next());
    name.is_some_and(|name| name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')))
}

/// Remembers what the native session has. A compaction may have dropped it, so it is sent again.
pub(crate) fn after_turn(
    shared: &EngineShared,
    thread: &str,
    sent: Option<&TurnContext>,
    native_session: Option<&str>,
    completed: bool,
    compacted: bool,
) {
    let result = match (sent, native_session) {
        _ if compacted => shared.events.set_seen_project_context(thread, None),
        (Some(sent), Some(session)) if completed => shared.events.set_seen_project_context(
            thread,
            Some(&SeenContext {
                session: session.to_owned(),
                source: sent.source.clone(),
                rev: sent.rev,
            }),
        ),
        _ => return,
    };
    if let Err(err) = result {
        warn!(%thread, error = %err, "failed to remember the delivered project context");
    }
}

/// The version that a thread's native session has already received.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SeenContext {
    pub(crate) session: String,
    /// The thread whose record it was.
    pub(crate) source: String,
    pub(crate) rev: u64,
}

// --- Agent tools ---

pub(crate) fn thread_guidance(shared: &EngineShared, thread: &str) -> &'static str {
    match place(shared, thread) {
        Place::Thread { .. } => THREAD_GUIDANCE,
        _ => "",
    }
}

pub(crate) fn tool_catalog(shared: &EngineShared, thread: &str) -> Vec<Value> {
    let finish = json!({
        "name": "finish_thread",
        "description": "End this Thread with its conclusion. The user and the project's main chat see it. A later call replaces it.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "summary": { "type": "string", "description": "What was reached, in a few sentences." },
                "decision": { "type": "string", "description": "Optional. A lasting decision that every later Thread of the project has to know." }
            },
            "required": ["summary"],
            "additionalProperties": false
        }
    });
    let decide = json!({
        "name": "record_decision",
        "description": "Add a lasting decision to the project's shared context. Every Thread of the project gets it.",
        "inputSchema": {
            "type": "object",
            "properties": { "text": { "type": "string", "description": "The decision in one or two sentences." } },
            "required": ["text"],
            "additionalProperties": false
        }
    });
    let list = json!({
        "name": "list_threads",
        "description": "List this project's Threads with their state and last conclusion. An entry with a task can be continued with send_to_task or retry_task. `incomplete` names the machines that did not answer: their entries are the last known ones, or missing.",
        "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
    });
    match place(shared, thread) {
        Place::Other => Vec::new(),
        Place::MainChat => vec![decide, list],
        Place::Thread { .. } => vec![finish, decide],
    }
}

type ToolError = (&'static str, &'static str);

pub(crate) async fn call_tool(
    shared: &EngineShared,
    thread: &str,
    run: &str,
    tool: &str,
    args: &Value,
) -> Result<Value, ToolError> {
    let place = place(shared, thread);
    match (tool, &place) {
        ("finish_thread", Place::Thread { .. }) => finish_thread(shared, thread, run, &place, args).await,
        ("finish_thread", _) => Err(("unsupported", "Only a Thread of a project can be finished")),
        ("record_decision", _) => {
            let text = text_arg(args, "text")?.ok_or(("invalid", "text is required"))?;
            let rev = record_decision(shared, thread, &place, text).await?;
            Ok(json!({ "ok": true, "rev": rev }))
        }
        ("list_threads", Place::MainChat) => {
            let mut threads = list_threads(shared, &chat_ids(shared, thread));
            let (elsewhere, silent) = threads_elsewhere(shared, thread).await;
            threads.extend(elsewhere);
            let mut reply = json!({ "threads": threads });
            if !silent.is_empty() {
                reply["incomplete"] = json!(silent);
            }
            Ok(reply)
        }
        ("list_threads", _) => Err(("unsupported", "Only the project's main chat can list its Threads")),
        _ => Err(("unknown_tool", "Unknown tool")),
    }
}

fn text_arg<'a>(args: &'a Value, name: &str) -> Result<Option<&'a str>, ToolError> {
    match &args[name] {
        Value::Null => Ok(None),
        Value::String(text) if text.len() > MAX_BYTES => Err(("too_large", "The text exceeds 64 KiB")),
        Value::String(text) => Ok(Some(text.trim()).filter(|text| !text.is_empty())),
        _ => Err(("invalid", "The text must be a string")),
    }
}

async fn finish_thread(
    shared: &EngineShared,
    thread: &str,
    run: &str,
    place: &Place,
    args: &Value,
) -> Result<Value, ToolError> {
    let summary = text_arg(args, "summary")?.ok_or(("invalid", "summary is required"))?;
    let decision = text_arg(args, "decision")?;
    let result = record(RESULT_ITEM, "thread_result", Some(run), json!({ "summary": summary }));
    shared
        .emit_thread_record(thread, &result)
        .map_err(|_| ("unavailable", "The conclusion could not be saved"))?;
    let mut reply = json!({ "ok": true });
    if let Some(text) = decision {
        match record_decision(shared, thread, place, text).await {
            Ok(rev) => reply["rev"] = json!(rev),
            Err((_, message)) => {
                reply["decisionError"] = json!(format!("The conclusion is saved, but the decision is not. {message}"));
            }
        }
    }
    Ok(reply)
}

async fn record_decision(shared: &EngineShared, thread: &str, place: &Place, text: &str) -> Result<u64, ToolError> {
    let chat = match place {
        Place::Other => return Err(("unsupported", "This thread does not belong to a project with a main chat")),
        Place::MainChat => thread,
        Place::Thread { chat, local: true } => chat.as_str(),
        Place::Thread { chat, local: false } => {
            let request = |chat: &str| json!({ "op": "project_decision", "chat": chat, "thread": thread, "text": text });
            return match ask_holder(shared, thread, chat.clone(), request).await {
                Some(answer) if answer["error"] == "too_large" => Err(TOO_LARGE),
                Some(answer) => answer["rev"].as_u64().ok_or(UNAVAILABLE),
                None => Err((
                    "remote_main_chat",
                    "The project's main chat is on another machine, which did not answer. Tell the user the decision, so that they can add it to the project",
                )),
            };
        }
    };
    save_decision(shared, chat, thread, text)
}

const TOO_LARGE: ToolError = ("too_large", "The project's context would exceed 64 KiB. Ask the user to shorten it");
const UNAVAILABLE: ToolError = ("unavailable", "The project's main chat cannot be written right now");

fn save_decision(shared: &EngineShared, chat: &str, thread: &str, text: &str) -> Result<u64, ToolError> {
    let mut known = None;
    let saved = save(shared, chat, |mut context| {
        // A repeated call must not list the same decision twice.
        if context.decisions.iter().any(|d| d.text == text && d.thread.as_deref() == Some(thread)) {
            known = Some(context.rev);
            return Err(SaveError::Conflict(context.rev));
        }
        context.decisions.push(Decision {
            id: gen_id("dec"),
            text: text.to_owned(),
            ts: Utc::now().timestamp_millis(),
            thread: Some(thread.to_owned()),
        });
        Ok(context)
    });
    match (saved, known) {
        (Ok(rev), _) | (Err(_), Some(rev)) => Ok(rev),
        (Err(SaveError::TooLarge), _) => Err(TOO_LARGE),
        (Err(_), _) => Err(UNAVAILABLE),
    }
}

/// Answers another machine: `project_threads` for one that holds a main chat, and `project_context`
/// and `project_decision` for one that has Threads of a main chat on this one.
pub(crate) fn answer_machine(
    shared: &EngineShared,
    sender: &DeviceInfo,
    body: &Value,
) -> Result<Map<String, Value>, &'static str> {
    if sender.role != DeviceRole::Machine {
        return Err("invalid");
    }
    let reply = |key: &str, value: Value| Ok(Map::from_iter([(key.to_owned(), value)]));
    if body["op"] == "project_threads" {
        let chats: Vec<String> = serde_json::from_value(body["chats"].clone()).map_err(|_| "invalid")?;
        if chats.is_empty() || chats.len() > MAX_MOVES {
            return Err("invalid");
        }
        let mut ids: Vec<String> = chats.iter().flat_map(|chat| chat_ids(shared, chat)).collect();
        ids.sort();
        ids.dedup();
        let mut reply = Map::from_iter([("threads".to_owned(), threads_for(shared, &ids))]);
        reply.insert("chats".to_owned(), json!(ids));
        return Ok(reply);
    }
    let asked = body["chat"].as_str().ok_or("invalid")?;
    let ids = chat_ids(shared, asked);
    let chat = ids.iter().map(|id| after_moves(shared, id.clone())).find(|id| is_local_main_chat(shared, id));
    let Some(chat) = chat else {
        // This machine may still know where it went.
        let later = after_moves(shared, asked.to_owned());
        return if later == asked { Err("unknown_thread") } else { reply("movedTo", json!(later)) };
    };
    if body["op"] == "project_context" {
        return reply("context", json!(stored(shared, &chat).unwrap_or_default()));
    }
    let thread = body["thread"].as_str().ok_or("invalid")?;
    let text = text_arg(body, "text").ok().flatten().ok_or("invalid")?;
    match save_decision(shared, &chat, thread, text) {
        Ok(rev) => reply("rev", json!(rev)),
        Err((code, _)) => reply("error", json!(code)),
    }
}

fn threads_for(shared: &EngineShared, chats: &[String]) -> Value {
    let mut threads = list_threads(shared, chats);
    // The main chat's machine knows its tasks itself.
    threads.retain(|entry| {
        let threads = shared.threads.lock().unwrap();
        entry["id"].as_str().and_then(|id| threads.get(id)).is_some_and(|state| state.parent_thread.is_none())
    });
    let mut threads = threads.split_off(threads.len().saturating_sub(MAX_ANSWERED));
    for entry in &mut threads {
        let short = entry["summary"].as_str().map(|summary| cut_utf8(summary, MAX_ANSWERED_SUMMARY).to_owned());
        if let Some(short) = short {
            entry["summary"] = json!(short);
        }
    }
    json!(threads)
}

/// The project's Threads that the user opened on other machines, and the machines that did not
/// answer. What those said last is kept.
async fn threads_elsewhere(shared: &EngineShared, chat: &str) -> (Vec<Value>, Vec<String>) {
    let route = shared.thread_route(chat);
    let machines = other_machines(shared);
    let mut chats = chat_ids(shared, chat);
    let answers = loop {
        let request = &json!({ "op": "project_threads", "chats": chats });
        let answers = futures_util::future::join_all(machines.iter().map(|machine| async move {
            let answer = ask(shared, route, machine, request, ANSWER_TIMEOUT).await;
            answer.filter(|answer| answer["outcome"] == "accepted" && answer["threads"].is_array())
        }))
        .await;
        // Only the machine that a main chat left knows where it was before.
        let known = chats.len();
        for id in answers.iter().flatten().flat_map(|answer| answer["chats"].as_array()).flatten() {
            let id = id.as_str().unwrap_or_default();
            if !id.is_empty() && chats.len() < MAX_MOVES && !chats.iter().any(|chat| chat == id) {
                chats.push(id.to_owned());
            }
        }
        if chats.len() == known {
            break answers;
        }
    };
    let (mut threads, mut silent) = (Vec::new(), Vec::new());
    for (machine, answer) in machines.into_iter().zip(answers) {
        let known = format!("{chat}/{machine}");
        let listed = match answer {
            Some(answer) => {
                let listed = answer["threads"].as_array().cloned().unwrap_or_default();
                if let Err(err) = shared.task_store.put(task_store::PROJECT_THREADS, &known, &listed) {
                    error!(%machine, error = %err, "failed to keep the Threads of another machine");
                }
                listed
            }
            None => {
                silent.push(machine.clone());
                shared.task_store.get(task_store::PROJECT_THREADS, &known).ok().flatten().unwrap_or_default()
            }
        };
        threads.extend(listed.into_iter().map(|mut entry| {
            entry["machine"] = json!(machine);
            entry
        }));
    }
    (threads, silent)
}

fn list_threads(shared: &EngineShared, chats: &[String]) -> Vec<Value> {
    let is_chat = |id: &str| chats.iter().any(|chat| chat == id);
    let orch = shared.current_orchestrator();
    let mut tasks: Vec<_> = orch
        .iter()
        .flat_map(|orch| orch.list_tasks())
        .filter(|task| is_chat(&task.root_thread))
        .collect();
    let mut threads: Vec<_> = shared
        .threads
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, state)| home_of(state).is_some_and(is_chat) || state.parent_thread.as_deref().is_some_and(is_chat))
        .map(|(id, state)| {
            let header = state.last_header.as_ref().map(|h| h.data.clone()).unwrap_or_default();
            (header["createdAt"].as_i64().unwrap_or(0), id.clone(), header["title"].clone(), state.active_run.is_some())
        })
        .collect();
    // One that moved goes on under another id on the machine it moved to.
    threads.retain(|(_, id, ..)| {
        !matches!(thread_move::current(shared, id), Ok(Some(Move { state: MoveState::Moved, .. })))
    });
    threads.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    let mut list = Vec::new();
    for (_, id, title, running) in threads {
        let task = tasks.iter().position(|task| task.child_thread == id).map(|i| tasks.swap_remove(i));
        let summary = latest(shared, &id, RESULT_ITEM).map(|result| result["summary"].clone());
        let queued = shared.queue_store.depth(&id).is_ok_and(|depth| depth > 0);
        let state = if shared.interactions.has_pending(&id)
            || task.as_ref().is_some_and(|task| !task.open_questions.is_empty())
        {
            "waiting_for_user".to_owned()
        } else if running || queued {
            "running".to_owned()
        } else {
            match shared.events.latest_status_of_kind(&id, "run").ok().flatten() {
                None => "not_started".to_owned(),
                Some(status) if status == "completed" => {
                    if summary.is_some() { "finished" } else { "idle" }.to_owned()
                }
                Some(status) => status,
            }
        };
        let mut entry = json!({ "id": id, "title": title, "state": state });
        if let Some(summary) = summary.or_else(|| task.as_ref()?.result_summary.clone().map(Value::from)) {
            entry["summary"] = summary;
        }
        if let Some(task) = task {
            entry["task"] = json!(task.task_id);
        }
        list.push(entry);
    }
    // What is left runs on other machines. Only the task is known here.
    tasks.sort_by_key(|task| task.created_at);
    for task in tasks {
        let title = orch.as_ref().map(|orch| orch.to_task_card_json(&task)["title"].clone());
        let mut entry = json!({
            "id": task.child_thread, "title": title, "state": task.state,
            "task": task.task_id, "machine": task.target_machine,
        });
        if let Some(summary) = task.result_summary {
            entry["summary"] = json!(summary);
        }
        list.push(entry);
    }
    list
}
