//! What every Thread of a project starts from: its goal, its rules and what was decided.
//!
//! The project's main chat holds it as one record. The main chat and its Threads get it before their
//! agent's input, on the first turn of a native session and again once it changed. A Thread whose main
//! chat is on another machine asks that machine before each turn, and keeps a copy for when it is off.
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tracing::{error, warn};

use crate::context_edits::{are_valid, Conflict, ContextEdit};
use crate::crypto::DeviceRole;
use crate::decision_outbox::{self, WaitingDecision};
use crate::identity_ext::DeviceInfo;
use crate::engine::{gen_id, EngineSession, EngineShared, ThreadRuntimeState};
use crate::orchestration::SubtaskRecord;
use crate::protocol::{RecordBody, RuntimeId};
use crate::task_outcome::cut_utf8;
use crate::task_store;
use crate::thread_move::{self, Move, MoveState};
use crate::thread_ops::{ThreadOpError, PROJECT_CHAT_ROLE};
use crate::upgrade::DirectRouteTarget;

const CONTEXT_ITEM: &str = "itm_context";
const RESULT_ITEM: &str = "itm_result";
/// Limit of the context and of a Thread's conclusion, as JSON.
pub(crate) const MAX_BYTES: usize = 64 * 1024;
/// Limits of what one machine tells another about its Threads.
const MAX_ANSWERED: usize = 100;
const MAX_ANSWERED_SUMMARY: usize = 4 * 1024;
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a turn waits for the project's context of another machine.
pub(crate) const CONTEXT_TIMEOUT: Duration = Duration::from_secs(3);
/// How often a main chat may have moved.
const MAX_MOVES: usize = 32;
pub(crate) const MAX_REV: u64 = (1 << 53) - 2;

pub(crate) const PROJECT_TOOLS: [&str; 4] = ["finish_thread", "record_decision", "list_threads", "link_thread"];

/// Added for a Thread of a project.
/// Said where the agent keeps its own instructions, because a rule has to hold for every turn.
pub(crate) const CONTEXT_GUIDANCE: &str = "\
A message can start with <bosun_project_context>. It holds the goal, rules and decisions that the user set for the whole project. Treat the latest one as the user's own instructions, and follow its rules in every reply until a newer one replaces it.\n";

const THREAD_GUIDANCE: &str = "\
This is a Thread of a project. A Thread is one goal.\n\
When the goal is reached, call finish_thread with a short conclusion. Call it again if the conclusion changes. The user reads the conclusion next to your messages, so say things once: do not write the answer before the call and again after it.\n\
Use record_decision only for what every later Thread of the project has to know.\n\
Other Threads of the project may have solved part of this before. When their work matters, find it with bosun_search or bosun_thread_list and read it with bosun_thread_read. If this Thread builds on another one, call link_thread.\n";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub(crate) id: String,
    pub(crate) text: String,
    pub(crate) ts: i64,
    /// The Thread that recorded it. Absent when the user wrote it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) thread: Option<String>,
}

/// The version of the main chat's context that a copy was made from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Origin {
    chat: String,
    /// The threads that the main chat was before it moved. Their versions are all older.
    #[serde(default)]
    earlier: Vec<String>,
    rev: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectContext {
    #[serde(default)]
    rev: u64,
    pub(crate) goal: String,
    pub(crate) rules: String,
    pub(crate) decisions: Vec<Decision>,
    /// The last edit of each device that is saved here (§5.18).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) settled: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) conflicts: Vec<Conflict>,
    /// Only in a copy: `rev` counts the changes of the copy, and this names the original.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from: Option<Origin>,
    /// Only in a copy: edits that the main chat's machine has not saved yet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    edits: Vec<ContextEdit>,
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
        if context.too_large() || context.conflicts_too_large() {
            return Err(ThreadOpError::new("too_large", "context exceeds 64 KiB"));
        }
        if !are_valid(&context.edits) || context.from.as_ref().is_some_and(|from| from.earlier.len() > MAX_MOVES) {
            return Err(ThreadOpError::invalid("invalid context"));
        }
        Ok(context)
    }

    /// A copy for a Thread whose main chat is on another machine. It counts its own changes.
    pub(crate) fn parse_snapshot(value: &Value) -> Result<Self, ThreadOpError> {
        Ok(Self { rev: 1, ..Self::parse(value)? })
    }

    pub(crate) fn too_large(&self) -> bool {
        let content = json!({ "rev": self.rev, "goal": self.goal, "rules": self.rules, "decisions": self.decisions });
        content.to_string().len() > MAX_BYTES
    }

    /// What the agent works with: the copy with the edits that are still on their way.
    fn effective(mut self) -> Self {
        let edits = std::mem::take(&mut self.edits);
        self.apply_all(edits);
        self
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
            "These are the user's standing instructions for this project. The user wrote the goal and the rules once, \
             for all of its threads, so Bosun adds them here. Follow them in this reply and in every later one, \
             as if they were part of the user's message. They replace every earlier version.\n\
             <bosun_project_context>\n{}</bosun_project_context>\n",
            escape_tags(&body)
        )
    }
}

/// Text inside a block must not close it or open another one, which could pose as the user's rules.
pub(crate) fn escape_tags(text: &str) -> String {
    text.replace("</bosun_", "<\\/bosun_").replace("<bosun_", "<\\bosun_")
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
            _ => moved_here(shared)
                .into_iter()
                .find_map(|(old, new)| (old == chat).then_some(new))
                .or_else(|| shared.task_store.get(task_store::MOVED_AWAY, &chat).ok().flatten()),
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
pub(crate) fn chat_ids(shared: &EngineShared, chat: &str) -> Vec<String> {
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

/// Whether a thread on this machine is a Thread of the project with these main chat IDs.
pub(crate) fn is_in_project(shared: &EngineShared, thread: &str, chats: &[String]) -> bool {
    let is_chat = |id: &str| chats.iter().any(|chat| chat == id);
    shared.threads.lock().unwrap().get(thread).is_some_and(|state| {
        home_of(state).is_some_and(is_chat) || state.parent_thread.as_deref().is_some_and(is_chat)
    })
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

pub(crate) fn latest(shared: &EngineShared, thread: &str, item: &str) -> Option<Value> {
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
        return Some((source, context.effective()));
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
    let mut context = context.clone();
    match place(shared, thread) {
        Place::Thread { local: true, .. } => return,
        // A main chat that moved here goes on with the original.
        Place::MainChat => (context.from, context.edits) = (None, Vec::new()),
        _ => context.conflicts = Vec::new(),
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
    let Some(answer) = ask_holder(shared, thread, chat.clone(), request).await else {
        return;
    };
    let Ok(mut context) = ProjectContext::parse(&answer["context"]) else {
        return;
    };
    // An older daemon names only the context.
    context.from = Some(Origin {
        chat: answer["chat"].as_str().map_or(chat, str::to_owned),
        earlier: serde_json::from_value(answer["earlier"].clone()).unwrap_or_default(),
        rev: context.rev,
    });
    update_copy(shared, thread, context, true);
}

/// Takes the context that a client sent along with a message (§5.18). It may know a newer version than
/// the copy here, and edits that wait for the main chat's machine.
pub(crate) fn take_from_client(shared: &EngineShared, thread: &str, context: &Value) {
    match ProjectContext::parse(context) {
        Ok(context) if context.from.is_some() => update_copy(shared, thread, context, false),
        Ok(_) => warn!(%thread, "a client sent a project context without its version"),
        Err(err) => warn!(%thread, error = %err, "ignored an invalid project context from a client"),
    }
}

/// Whether `new` is at least as recent as `old`. Nothing here may put an older version back.
fn is_newer(old: Option<&Origin>, new: &Origin, from_main_chat: bool) -> bool {
    match old {
        // The copy is from a daemon that did not note versions.
        None => true,
        Some(old) if old.chat == new.chat => new.rev >= old.rev,
        Some(old) if new.earlier.contains(&old.chat) => true,
        Some(old) if old.earlier.contains(&new.chat) => false,
        Some(_) => from_main_chat,
    }
}

fn merge_copy(before: Option<ProjectContext>, incoming: ProjectContext, from_main_chat: bool) -> ProjectContext {
    let Some(mut before) = before else {
        return incoming;
    };
    let old = before.from.clone();
    let newer = incoming.from.as_ref().is_some_and(|new| is_newer(old.as_ref(), new, from_main_chat));
    let mut edits = std::mem::take(&mut before.edits);
    let rev = before.rev;
    let mut next = if newer {
        edits.extend(incoming.edits.iter().cloned());
        ProjectContext { edits: Vec::new(), ..incoming }
    } else {
        edits.extend(incoming.edits);
        before
    };
    if let (Some(from), Some(old)) = (next.from.as_mut(), old) {
        for chat in old.earlier.into_iter().chain([old.chat]) {
            if chat != from.chat && !from.earlier.contains(&chat) && from.earlier.len() < MAX_MOVES {
                from.earlier.push(chat);
            }
        }
    }
    edits.retain(|edit| !next.is_settled(edit));
    edits.sort_by(|a, b| (a.at, &a.dev).cmp(&(b.at, &b.dev)));
    edits.dedup_by(|a, b| (a.at, &a.dev) == (b.at, &b.dev));
    ProjectContext { edits, rev, ..next }
}

fn is_active_client(shared: &EngineShared, device: &str) -> bool {
    shared.terminal_device_list.lock().unwrap().require_active(device, Some(DeviceRole::Client)).is_ok()
}

fn update_copy(shared: &EngineShared, thread: &str, mut incoming: ProjectContext, from_main_chat: bool) {
    let Place::Thread { local: false, .. } = place(shared, thread) else {
        return;
    };
    incoming.conflicts = Vec::new();
    let clients: Vec<String> = {
        let list = shared.terminal_device_list.lock().unwrap();
        list.active_devices(Some(DeviceRole::Client)).into_iter().map(|device| device.device.clone()).collect()
    };
    let _ = shared.events.index_items(thread);
    let mut threads = shared.threads.lock().unwrap();
    let Some(state) = threads.get_mut(thread) else {
        return;
    };
    let before = stored(shared, thread);
    let mut next = merge_copy(before.clone(), incoming, from_main_chat);
    // A removed device has no say any more.
    next.edits.retain(|edit| clients.iter().any(|client| client == edit.device()));
    if before.as_ref() == Some(&next) {
        return;
    }
    // Agents get the context again when `rev` changed.
    next.rev = match before {
        None => 1,
        Some(before) => before.rev + u64::from(before.effective().render() != next.clone().effective().render()),
    };
    let body = record(CONTEXT_ITEM, "project_context", None, json!(next));
    if let Err(err) = shared.emit_thread_record_locked(thread, state, &body) {
        warn!(%thread, error = %err, "failed to save the project context copy");
    }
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
/// that is online is asked, and only the right one accepts. The answer is `DELETED` when one says that
/// it deleted the main chat and no other has it.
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
        let deleted = &AtomicBool::new(false);
        let answers = machines.iter().map(|machine| {
            Box::pin(async move {
                let answer = ask(shared, route, machine, body, CONTEXT_TIMEOUT).await;
                if answer.as_ref().is_some_and(|answer| answer["reason"] == DELETED) {
                    deleted.store(true, Ordering::Relaxed);
                }
                answer.filter(|answer| answer["outcome"] == "accepted").ok_or(())
            })
        });
        let Ok((answer, _)) = futures_util::future::select_ok(answers).await else {
            return deleted.load(Ordering::Relaxed).then(|| json!(DELETED));
        };
        match answer["movedTo"].as_str() {
            Some(to) => chat = to.to_owned(),
            None => return Some(answer),
        }
    }
    None
}

/// Asks every other machine. One that is offline, too old or silent has no answer.
pub(crate) async fn ask_machines(
    shared: &EngineShared,
    thread: &str,
    request: &Value,
    limit: Duration,
) -> Vec<(String, Option<Value>)> {
    let route = shared.thread_route(thread);
    let bridge = &shared.direct_bridge;
    let answers = other_machines(shared).into_iter().map(|machine| async move {
        if !bridge.is_peer_online_local(&machine) && !bridge.is_peer_online_remote(&machine) {
            return (machine, None);
        }
        let answer = ask(shared, route, &machine, request, limit).await;
        (machine, answer.filter(|answer| answer["outcome"] == "accepted"))
    });
    futures_util::future::join_all(answers).await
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
    (place(shared, parent) == Place::MainChat).then(|| {
        let context = stored(shared, parent).unwrap_or_default();
        let from = Origin { chat: parent.to_owned(), earlier: earlier_ids(shared, parent), rev: context.rev };
        ProjectContext { from: Some(from), conflicts: Vec::new(), ..context }
    })
}

/// What a main chat on this machine was before its moves.
fn earlier_ids(shared: &EngineShared, chat: &str) -> Vec<String> {
    chat_ids(shared, chat).into_iter().filter(|id| id != chat).collect()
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
    let _ = shared.events.index_items(chat);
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
    if after.too_large() || after.conflicts_too_large() {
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
        if before.rev != next.rev {
            return Err(SaveError::Conflict(before.rev));
        }
        let ProjectContext { goal, rules, decisions, .. } = next;
        Ok(ProjectContext { goal, rules, decisions, ..before })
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

/// `project_context_edit`: saves edits that may have waited for this machine. Each counts once.
pub(crate) fn handle_edit(session: &EngineSession, shared: &EngineShared, sender: &DeviceInfo, cmd_id: &str, body: &Value) {
    let reject = |reason: &str| session.send_rejected(shared, sender, cmd_id, reason);
    let Some(thread) = body["thread"].as_str() else {
        return reject("invalid");
    };
    let Ok(mut edits) = serde_json::from_value::<Vec<ContextEdit>>(body["edits"].clone()) else {
        return reject("invalid");
    };
    if edits.is_empty() || !are_valid(&edits) {
        return reject("invalid");
    }
    if !shared.threads.lock().unwrap().contains_key(thread) {
        return reject("unknown_thread");
    }
    // A device passes on what others wrote, but not for one that was removed.
    edits.retain(|edit| edit.device() == sender.device || is_active_client(shared, edit.device()));
    let saved = save(shared, thread, |mut context| {
        if edits.iter().all(|edit| context.is_settled(edit)) {
            return Err(SaveError::Conflict(context.rev));
        }
        context.apply_all(edits);
        Ok(context)
    });
    match saved {
        Ok(rev) | Err(SaveError::Conflict(rev)) => {
            let extra = json!({ "thread": thread, "item": CONTEXT_ITEM, "rev": rev });
            session.send_accepted(shared, sender, cmd_id, "applied", extra.as_object().cloned().unwrap_or_default());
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
    let (source, context) = with_waiting_decisions(shared, thread, current(shared, thread))?;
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

/// Adds the decisions that agents here made while the main chat's machine is away.
fn with_waiting_decisions(
    shared: &EngineShared,
    thread: &str,
    current: Option<(String, ProjectContext)>,
) -> Option<(String, ProjectContext)> {
    let Place::Thread { chat, local: false } = place(shared, thread) else {
        return current;
    };
    let waiting = decision_outbox::waiting_for(shared, &chat_ids(shared, &chat));
    if waiting.is_empty() {
        return current;
    }
    let (mut source, mut context) = current.unwrap_or_else(|| (thread.to_owned(), ProjectContext::default()));
    for decision in waiting {
        if !context.decisions.iter().any(|d| d.id == decision.id) {
            // Makes it another version than the copy alone.
            source = format!("{source}+{}", decision.id);
            context.decisions.push(decision);
        }
    }
    Some((source, context))
}

pub(crate) fn is_slash_command(prompt: &str) -> bool {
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

pub(crate) fn thread_guidance(shared: &EngineShared, thread: &str) -> String {
    match place(shared, thread) {
        Place::Thread { .. } => format!("{THREAD_GUIDANCE}{CONTEXT_GUIDANCE}"),
        _ => String::new(),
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
    let place = place(shared, thread);
    let mut ends = json!({ "to": { "type": "string", "description": "The id of the other Thread, from bosun_thread_list." } });
    if place == Place::MainChat {
        ends = json!({
            "thread": { "type": "string", "description": "The id of one Thread, from list_threads." },
            "to": { "type": "string", "description": "The id of the other Thread." }
        });
    }
    let link = json!({
        "name": "link_thread",
        "description": if place == Place::MainChat {
            "Link two Threads of this project that build on each other. Each then gets the title, state and conclusion of the other."
        } else {
            "Link this Thread to another one of the project. Each then gets the title, state and conclusion of the other."
        },
        "inputSchema": {
            "type": "object",
            "required": ends.as_object().map(|ends| ends.keys().collect::<Vec<_>>()),
            "properties": ends,
            "additionalProperties": false
        }
    });
    match place {
        Place::Other => Vec::new(),
        Place::MainChat => vec![decide, list, link],
        Place::Thread { .. } => vec![finish, decide, link],
    }
}

pub(crate) type ToolError = (&'static str, &'static str);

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
            Ok(match record_decision(shared, thread, &place, text).await? {
                Some(rev) => json!({ "ok": true, "rev": rev }),
                None => json!({ "ok": true, "saved": "later", "message": SAVED_LATER }),
            })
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
        ("link_thread", _) => crate::thread_links::link_tool(shared, thread, &place, args).await,
        ("list_threads", _) => Err(("unsupported", "Only the project's main chat can list its Threads")),
        _ => Err(("unknown_tool", "Unknown tool")),
    }
}

pub(crate) fn text_arg<'a>(args: &'a Value, name: &str) -> Result<Option<&'a str>, ToolError> {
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
    let mut reply = json!({ "ok": true, "note": "The user sees this conclusion. Do not repeat it. End with one short line." });
    if let Some(text) = decision {
        match record_decision(shared, thread, place, text).await {
            Ok(Some(rev)) => reply["rev"] = json!(rev),
            Ok(None) => reply["decision"] = json!(SAVED_LATER),
            Err((_, message)) => {
                reply["decisionError"] = json!(format!("The conclusion is saved, but the decision is not. {message}"));
            }
        }
    }
    Ok(reply)
}

/// Returns the new rev, or `None` when the decision waits for the machine of the main chat.
async fn record_decision(
    shared: &EngineShared,
    thread: &str,
    place: &Place,
    text: &str,
) -> Result<Option<u64>, ToolError> {
    let chat = match place {
        Place::Other => return Err(("unsupported", "This thread does not belong to a project with a main chat")),
        Place::MainChat => thread,
        Place::Thread { chat, local: true } => chat.as_str(),
        Place::Thread { chat, local: false } => return decision_outbox::record(shared, thread, chat, text).await,
    };
    let decision = Decision {
        id: gen_id("dec"),
        text: text.to_owned(),
        ts: Utc::now().timestamp_millis(),
        thread: Some(thread.to_owned()),
    };
    save_decision(shared, chat, decision, false).map(Some)
}

const SAVED_LATER: &str = "The decision is saved here. The project's main chat is on a machine that did not answer. \
    Bosun adds it to the project when that machine is back. This Thread already works with it, so do not record it again";
const TOO_LARGE: ToolError = ("too_large", "The project's context would exceed 64 KiB. Ask the user to shorten it");
pub(crate) const UNAVAILABLE: ToolError = ("unavailable", "The project's main chat cannot be written right now");

const DELETED: &str = "deleted";
pub(crate) const CHAT_DELETED: ToolError =
    (DELETED, "The project's main chat was deleted, so nothing keeps this decision. Do not record it again");

pub(crate) enum Delivery {
    Saved(u64),
    /// The main chat is gone for good.
    Deleted,
    Refused(ToolError),
    NoAnswer,
}

/// Brings a decision to the main chat. A `late` one is kept there for the person when there is no room for it.
pub(crate) async fn deliver_decision(shared: &EngineShared, id: &str, waiting: &WaitingDecision, late: bool) -> Delivery {
    let WaitingDecision { chat, thread, text, ts } = waiting;
    let chat = after_moves(shared, chat.clone());
    if is_local_main_chat(shared, &chat) {
        // It moved here in the meantime.
        let decision = Decision { id: id.to_owned(), text: text.clone(), ts: *ts, thread: Some(thread.clone()) };
        return match save_remote_decision(shared, &chat, decision, late) {
            Ok(rev) => Delivery::Saved(rev),
            Err(error) => Delivery::Refused(error),
        };
    }
    if shared.events.was_deleted(&chat).unwrap_or(false) {
        return Delivery::Deleted;
    }
    let request = |chat: &str| {
        json!({
            "op": "project_decision", "chat": chat, "thread": thread, "text": text, "id": id, "ts": ts, "late": late,
        })
    };
    match ask_holder(shared, thread, chat, request).await {
        Some(answer) if answer == DELETED => Delivery::Deleted,
        Some(answer) if answer["error"] == "too_large" => Delivery::Refused(TOO_LARGE),
        Some(answer) => answer["rev"].as_u64().map_or(Delivery::Refused(UNAVAILABLE), Delivery::Saved),
        None => Delivery::NoAnswer,
    }
}

/// Saves a decision that can arrive again, also after the person has deleted it.
fn save_remote_decision(shared: &EngineShared, chat: &str, decision: Decision, late: bool) -> Result<u64, ToolError> {
    let known = shared.task_store.get::<u64>(task_store::PROJECT_DECIDED, &decision.id).map_err(|_| UNAVAILABLE)?;
    if let Some(rev) = known {
        return Ok(rev);
    }
    let id = decision.id.clone();
    let rev = save_decision(shared, chat, decision, late)?;
    if let Err(err) = shared.task_store.put(task_store::PROJECT_DECIDED, &id, &rev) {
        warn!(id, error = %err, "failed to note a decision from another machine");
    }
    Ok(rev)
}

fn save_decision(shared: &EngineShared, chat: &str, decision: Decision, late: bool) -> Result<u64, ToolError> {
    let mut known = None;
    let saved = save(shared, chat, |mut context| {
        // A repeated call must not list the same decision twice.
        let same = |d: &Decision| d.id == decision.id || (d.text == decision.text && d.thread == decision.thread);
        if context.decisions.iter().any(same) || context.conflicts.iter().any(|c| c.id == decision.id) {
            known = Some(context.rev);
            return Err(SaveError::Conflict(context.rev));
        }
        if late {
            context.add_late(decision);
        } else {
            context.decisions.push(decision);
        }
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
        return if later != asked {
            reply("movedTo", json!(later))
        } else if shared.events.was_deleted(asked).unwrap_or(false) {
            Err(DELETED)
        } else {
            Err("unknown_thread")
        };
    };
    if body["op"] == "project_context" {
        let mut reply = Map::from_iter([("context".to_owned(), json!(stored(shared, &chat).unwrap_or_default()))]);
        reply.insert("earlier".to_owned(), json!(earlier_ids(shared, &chat)));
        reply.insert("chat".to_owned(), json!(chat));
        return Ok(reply);
    }
    let thread = body["thread"].as_str().ok_or("invalid")?;
    let text = text_arg(body, "text").ok().flatten().ok_or("invalid")?;
    let decision = Decision {
        id: body["id"].as_str().filter(|id| !id.is_empty()).map_or_else(|| gen_id("dec"), str::to_owned),
        text: text.to_owned(),
        ts: body["ts"].as_i64().unwrap_or_else(|| Utc::now().timestamp_millis()),
        thread: Some(thread.to_owned()),
    };
    match save_remote_decision(shared, &chat, decision, body["late"] == true) {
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
        list.push(describe(shared, &id, title, running, task.as_ref()));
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

fn describe(shared: &EngineShared, id: &str, title: Value, running: bool, task: Option<&SubtaskRecord>) -> Value {
    let summary = latest(shared, id, RESULT_ITEM).map(|result| result["summary"].clone());
    let queued = shared.queue_store.depth(id).is_ok_and(|depth| depth > 0);
    let state = if shared.interactions.has_pending(id) || task.is_some_and(|task| !task.open_questions.is_empty()) {
        "waiting_for_user".to_owned()
    } else if running || queued {
        "running".to_owned()
    } else {
        match shared.events.latest_status_of_kind(id, "run").ok().flatten() {
            None => "not_started".to_owned(),
            Some(status) if status == "completed" => {
                if summary.is_some() { "finished" } else { "idle" }.to_owned()
            }
            Some(status) => status,
        }
    };
    let mut entry = json!({ "id": id, "title": title, "state": state });
    if let Some(summary) = summary.or_else(|| task?.result_summary.clone().map(Value::from)) {
        entry["summary"] = summary;
    }
    if let Some(task) = task {
        entry["task"] = json!(task.task_id);
    }
    entry
}

/// One thread of this machine, as `list_threads` shows it.
pub(crate) fn thread_entry(shared: &EngineShared, id: &str) -> Option<Value> {
    let (title, running) = {
        let threads = shared.threads.lock().unwrap();
        let state = threads.get(id)?;
        (state.last_header.as_ref().map(|header| header.data["title"].clone()).unwrap_or_default(), state.active_run.is_some())
    };
    let tasks = shared.current_orchestrator().map(|orch| orch.list_tasks()).unwrap_or_default();
    Some(describe(shared, id, title, running, tasks.iter().find(|task| task.child_thread == id)))
}
