//! Moves a thread to another machine: `thread_move`, the `continues` field of `thread_create`, and
//! the rule that nothing starts by itself before this machine knows whether a thread has moved
//! (protocol §5.17).
//!
//! The `itm_moved` record is the only source of truth about a thread that is leaving. The files in
//! `<home>/moves` only help to repeat an answer or to finish what a restart interrupted.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tracing::warn;

use crate::engine::{thread_exists, wake_pending_queue, EngineSession, EngineShared};
use crate::engine_dispatch::{admit_thread_create, finish_thread_create, publish_message};
use crate::files;
use crate::identity_ext::{is_thread_id, DeviceInfo};
use crate::project_clone::SshCommand;
use crate::protocol::{QueueItem, QueueStatus, QueueVia, RecordBody};
use crate::queue::QueueEngine;
use crate::s3_storage::S3StorageError;
use crate::service::create_private_dir;
use crate::thread_ops::{BlobReference, ParsedThreadCreate, WorkspaceSelection};
use crate::upgrade::DirectRouteTarget;
use crate::workspace_bundle::{
    self as bundle, git_command, KnownCommits, RestoreTarget, WorkspaceKind, WorkspaceSnapshot,
    MAX_BUNDLE_BYTES,
};

pub(crate) const MOVED_ITEM: &str = "itm_moved";
pub(crate) const MOVED_KIND: &str = "thread_moved";
/// How long the relay keeps commands for a machine that is offline (protocol §9).
const MAILBOX_LIFETIME_MS: i64 = 7 * 24 * 60 * 60 * 1_000;
/// A package is given out again for this long. Its blobs live longer.
const PACKAGE_REUSE_MS: i64 = 24 * 60 * 60 * 1_000;
const STOP_TIMEOUT: Duration = Duration::from_secs(30);
const INTERRUPT_GRACE: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 5_000 });
const FETCH_TIMEOUT: Duration = Duration::from_secs(120);
const STALLED_RETRY_MS: i64 = 60_000;
/// Paths named in one answer. A command result has to stay small.
const MAX_SKIPPED: usize = 50;
const MAX_SKIPPED_BYTES: usize = 8 * 1_024;

type Reason = &'static str;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MoveState {
    Moving,
    Moved,
    Cancelled,
}

/// The data of the `itm_moved` record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Move {
    pub(crate) state: MoveState,
    pub(crate) to: String,
}

impl Move {
    /// The reason why a command for this thread is refused.
    fn blocks(&self) -> Option<Reason> {
        match self.state {
            MoveState::Moving => Some("moving"),
            MoveState::Moved => Some("closed"),
            MoveState::Cancelled => None,
        }
    }
}

#[derive(Default)]
pub(crate) struct ThreadMoves {
    known: Mutex<HashMap<String, Option<Move>>>,
    /// One slow step at a time for each thread.
    serial: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    gate: Mutex<Gate>,
    /// Held while an arrival file is changed.
    arrivals: Mutex<()>,
    /// Commits the log didn't take, and the new threads they chose. The old ones stay still.
    unrecorded: Mutex<HashMap<String, String>>,
    /// Threads whose messages could not be queued completely, and when to try again.
    stalled: Mutex<HashMap<String, i64>>,
}

/// Decides when queued messages, wakes and interrupted work may continue without a person.
#[derive(Default)]
struct Gate {
    /// The local mailbox was not applied yet.
    local_waiting: bool,
    /// This machine belongs to an account whose relay may hold commands for it.
    account: Option<String>,
    /// The relay's mailbox was not read to its end since this connection or start.
    waiting: bool,
    online: bool,
    /// Commands from the mailbox are being applied now.
    draining: bool,
    drained_at: Option<i64>,
    saved_at: i64,
    /// Commands may have expired unread, and no client has been here since.
    stale: bool,
    /// Threads a client used, or that were started here, since the last connection.
    released: HashSet<String>,
}

impl Gate {
    fn holds(&self, thread: &str, now: i64) -> bool {
        if self.released.contains(thread) {
            return false;
        }
        self.local_waiting
            || (self.account.is_some()
                && (self.waiting || self.stale || (!self.online && self.expired(now))))
    }

    fn expired(&self, now: i64) -> bool {
        self.drained_at
            .is_some_and(|at| now.saturating_sub(at) > MAILBOX_LIFETIME_MS)
    }
}

impl ThreadMoves {
    /// Records what hydration read from the thread's log.
    pub(crate) fn learn(&self, thread: &str, data: Option<&Value>) {
        let state = data.and_then(|data| serde_json::from_value(data.clone()).ok());
        self.known.lock().unwrap().insert(thread.to_owned(), state);
    }

    fn serial(&self, thread: &str) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(self.serial.lock().unwrap().entry(thread.to_owned()).or_default())
    }

    /// Work a client or a running thread just asked for is not automatic.
    pub(crate) fn release(&self, thread: &str) {
        self.gate.lock().unwrap().released.insert(thread.to_owned());
    }
}

/// The thread's move, or an error while its log can't be read.
pub(crate) fn current(shared: &EngineShared, thread: &str) -> Result<Option<Move>, Reason> {
    if let Some(state) = shared.moves.known.lock().unwrap().get(thread) {
        return Ok(state.clone());
    }
    let state = match shared.events.latest_record_of_item(thread, MOVED_ITEM) {
        Ok(Some(raw)) => {
            let body: RecordBody = serde_json::from_str(&raw).map_err(|_| "unavailable")?;
            Some(serde_json::from_value(body.data).map_err(|_| "unavailable")?)
        }
        Ok(None) => None,
        Err(_) => return Err("unavailable"),
    };
    let mut known = shared.moves.known.lock().unwrap();
    // A record written meanwhile is newer than what was read above.
    Ok(known.entry(thread.to_owned()).or_insert(state).clone())
}

/// Whether a thread is moving or closed. A log that can't be read counts as such.
pub(crate) fn is_blocked(shared: &EngineShared, thread: &str) -> bool {
    shared.moves.unrecorded.lock().unwrap().contains_key(thread) || current(shared, thread).map_or(true, |m| m.is_some_and(|m| m.blocks().is_some()))
}

/// Whether a turn may start in this thread now.
pub(crate) fn may_run(shared: &EngineShared, thread: &str) -> bool {
    if is_blocked(shared, thread) {
        return false;
    }
    let now = Utc::now().timestamp_millis();
    // A subtask belongs to the work of its parent.
    let mut next = Some(thread.to_owned());
    for _ in 0..8 {
        let Some(thread) = next else { break };
        if !shared.moves.gate.lock().unwrap().holds(&thread, now) {
            return true;
        }
        next = shared.threads.lock().unwrap().get(&thread).and_then(|st| st.parent_thread.clone());
    }
    false
}

/// Refuses a command for a thread that is leaving or has left. Reading stays possible.
pub(crate) fn refusal(shared: &EngineShared, op: &str, body: &Value) -> Option<(Reason, Option<String>)> {
    if matches!(
        op,
        "thread_move" | "thread_delete" | "read_ref" | "command_result" | "task_ack" | "task_cancel"
    ) || files::is_file_op(op)
    {
        return None;
    }
    let mut threads: Vec<String> = ["thread", "sourceThread"]
        .iter()
        .filter_map(|field| body[*field].as_str().map(str::to_owned))
        .collect();
    if let Some(task) = body["task"].as_str() {
        if let Some(task) = shared.current_orchestrator().and_then(|o| o.get_task(task)) {
            threads.extend([task.root_thread, task.child_thread]);
        }
    }
    threads.iter().find_map(|thread| {
        // Unknown threads keep the answer of the command itself.
        if !thread_exists(shared, thread) {
            return None;
        }
        if let Some(to) = shared.moves.unrecorded.lock().unwrap().get(thread) {
            return Some(("closed", Some(to.clone())));
        }
        match current(shared, thread) {
            Ok(state) => {
                let state = state?;
                state.blocks().map(|reason| (reason, Some(state.to)))
            }
            Err(reason) => Some((reason, None)),
        }
    })
}

/// Appends `itm_moved` and flushes it to disk. The caller holds the queue's mutation lock, so no
/// turn is claimed between the record and its effect.
fn write_state(shared: &EngineShared, thread: &str, state: MoveState, to: &str) -> Result<(), Reason> {
    let entry = Move { state, to: to.to_owned() };
    let record = RecordBody {
        item: MOVED_ITEM.to_owned(),
        kind: MOVED_KIND.to_owned(),
        run: None,
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data: serde_json::to_value(&entry).map_err(|_| "unavailable")?,
        native: None,
    };
    if let Err(err) = shared.emit_thread_record(thread, &record) {
        warn!(%thread, error = %err, "failed to record a thread move");
        return Err("unavailable");
    }
    shared.moves.known.lock().unwrap().insert(thread.to_owned(), Some(entry));
    // SQLite only syncs its log at a checkpoint in this mode.
    if let Err(err) = shared.events.checkpoint_truncate() {
        warn!(%thread, error = %err, "failed to flush a thread move");
    }
    Ok(())
}

/// Drops everything kept about a deleted thread, except where it went on: that one is not deleted.
pub(crate) fn forget(shared: &EngineShared, thread: &str) {
    if let Ok(Some(Move { state: MoveState::Moved, to })) = current(shared, thread) {
        if let Err(err) = shared.task_store.put(crate::task_store::MOVED_AWAY, thread, &to) {
            warn!(%thread, error = %err, "failed to note where a deleted thread went on");
        }
    }
    shared.moves.known.lock().unwrap().remove(thread);
    shared.moves.unrecorded.lock().unwrap().remove(thread);
    shared.moves.stalled.lock().unwrap().remove(thread);
    if is_thread_id(thread) {
        let _ = fs::remove_file(answer_path(shared, thread));
        let _ = fs::remove_file(arrival_path(shared, thread));
    }
}

// ---------------------------------------------------------------------------
// Mailbox gate
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MailboxState {
    account: String,
    drained_at: i64,
    stale: bool,
}

fn save_gate(shared: &EngineShared, gate: &mut Gate) {
    let (Some(account), Some(drained_at)) = (gate.account.clone(), gate.drained_at) else { return };
    let state = MailboxState { account, drained_at, stale: gate.stale };
    match write_json(&moves_dir(shared).join("mailbox.json"), &state) {
        Ok(()) => gate.saved_at = drained_at,
        Err(err) => warn!(error = %err, "failed to save when the mailbox was read"),
    }
}

/// Nothing starts by itself until [`local_ready`].
pub(crate) fn local_start(shared: &EngineShared) {
    shared.moves.gate.lock().unwrap().local_waiting = true;
    sweep(shared);
}

/// Removes what a crash left of packages and clones. Nothing of this daemon is running yet.
fn sweep(shared: &EngineShared) {
    let left: Vec<PathBuf> = fs::read_dir(moves_dir(shared))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            entry.file_name().to_str().is_some_and(|name| {
                name.starts_with(bundle::TEMP_PREFIX) || name.ends_with(".bundle") || name.ends_with(".tmp")
            })
        })
        .map(|entry| entry.path())
        .collect();
    let clones = crate::project_clone::interrupted(&shared.paths.home);
    if left.is_empty() && clones.is_empty() {
        return;
    }
    tokio::task::spawn_blocking(move || {
        for path in left {
            let _ = fs::remove_dir_all(&path).or_else(|_| fs::remove_file(&path));
        }
        clones.into_iter().for_each(drop);
    });
}

pub(crate) fn local_ready(shared: &Arc<EngineShared>) {
    shared.moves.gate.lock().unwrap().local_waiting = false;
    resume_all(shared);
}

/// Holds automatic work until the relay's mailbox was read: at the start and at each connection.
pub(crate) fn mailbox_pending(shared: &EngineShared, account: &str) {
    let mut gate = shared.moves.gate.lock().unwrap();
    if gate.account.as_deref() != Some(account) {
        gate.account = Some(account.to_owned());
        let saved = fs::read(moves_dir(shared).join("mailbox.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice::<MailboxState>(&raw).ok())
            .filter(|state| state.account == account);
        gate.drained_at = saved.as_ref().map(|state| state.drained_at);
        gate.stale = saved.is_some_and(|state| state.stale);
    }
    gate.waiting = true;
    gate.online = false;
    gate.released.clear();
}

/// The commands of the mailbox are applied between this and [`mailbox_drained`].
pub(crate) fn mailbox_draining(shared: &EngineShared) {
    shared.moves.gate.lock().unwrap().draining = true;
}

pub(crate) fn mailbox_drained(shared: &Arc<EngineShared>) {
    {
        let now = Utc::now().timestamp_millis();
        let mut gate = shared.moves.gate.lock().unwrap();
        // A `commit` may have expired before this machine came back.
        gate.stale |= gate.expired(now);
        gate.drained_at = Some(now);
        gate.draining = false;
        gate.waiting = false;
        gate.online = true;
        save_gate(shared, &mut gate);
        if gate.stale {
            warn!("the mailbox was not read for more than 7 days; automatic work waits for a client");
        }
    }
    resume_all(shared);
}

/// While connected, commands arrive at once, so the mailbox counts as read.
pub(crate) fn mailbox_tick(shared: &Arc<EngineShared>, now: i64) {
    let mut due = Vec::new();
    shared.moves.stalled.lock().unwrap().retain(|thread, at| {
        let wait = *at > now;
        if !wait {
            due.push(thread.clone());
        }
        wait
    });
    for thread in due {
        resume_arrival(shared, thread);
    }
    let mut gate = shared.moves.gate.lock().unwrap();
    if gate.online {
        gate.drained_at = Some(now);
        if now.saturating_sub(gate.saved_at) > 60 * 60 * 1_000 {
            save_gate(shared, &mut gate);
        }
    }
}

pub(crate) fn mailbox_offline(shared: &EngineShared) {
    let mut gate = shared.moves.gate.lock().unwrap();
    if std::mem::take(&mut gate.online) {
        gate.drained_at = Some(Utc::now().timestamp_millis());
        save_gate(shared, &mut gate);
    }
}

/// The machine left its account.
pub(crate) fn mailbox_detached(shared: &Arc<EngineShared>) {
    {
        let mut gate = shared.moves.gate.lock().unwrap();
        let local_waiting = gate.local_waiting;
        *gate = Gate { local_waiting, ..Gate::default() };
    }
    resume_all(shared);
}

/// A client's command allows its thread to continue. One that arrives live also shows that a
/// client is here, which sends any `commit` that expired again.
pub(crate) fn client_command(shared: &EngineShared, body: &Value) {
    let lifted = {
        let mut gate = shared.moves.gate.lock().unwrap();
        // An old command from the mailbox doesn't show that no `commit` expired after it.
        let old = gate.draining && (gate.stale || gate.expired(Utc::now().timestamp_millis()));
        if let Some(thread) = body["thread"].as_str().filter(|_| !old) {
            gate.released.insert(thread.to_owned());
        }
        let lifted = gate.stale && gate.online && !gate.draining;
        if lifted {
            gate.stale = false;
            save_gate(shared, &mut gate);
        }
        lifted
    };
    if lifted {
        wake_all(shared);
    }
}

fn wake_all(shared: &EngineShared) {
    let threads: Vec<String> = shared.threads.lock().unwrap().keys().cloned().collect();
    for thread in threads {
        wake_pending_queue(shared, &thread);
    }
}

/// Finishes what a restart interrupted, then lets waiting queues continue.
fn resume_all(shared: &Arc<EngineShared>) {
    let closed: Vec<String> = shared
        .moves
        .known
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, m)| m.as_ref().is_some_and(|m| m.state == MoveState::Moved))
        .map(|(thread, _)| thread.clone())
        .collect();
    for thread in closed {
        let queued = shared.queue_store.depth(&thread).unwrap_or(0) > 0;
        if queued || count_schedules(shared, &thread) > 0 {
            let shared = Arc::clone(shared);
            tokio::spawn(async move { close(&shared, &thread).await });
        }
    }
    for entry in fs::read_dir(moves_dir(shared)).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let Some(thread) = name.to_str().and_then(|n| n.strip_suffix(".in.json")) else { continue };
        if is_thread_id(thread) {
            resume_arrival(shared, thread.to_owned());
        }
    }
    wake_all(shared);
}

fn resume_arrival(shared: &Arc<EngineShared>, thread: String) {
    let shared = Arc::clone(shared);
    tokio::spawn(async move {
        let serial = shared.moves.serial(&thread);
        let _serial = serial.lock().await;
        if shared.threads.lock().unwrap().contains_key(&thread) {
            start_queue(&shared, &thread).await;
        } else if matches!(shared.events.get_thread(&thread), Ok(None)) {
            undo_arrival(&shared, &thread).await;
        }
    });
}

// ---------------------------------------------------------------------------
// `thread_move`
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum MovePhase {
    Prepare { expires_at: i64 },
    Commit(MoveClock),
    Cancel,
}

/// The clock of the `movedTo` update that a `commit` carries out. It sorts like metadata does.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MoveClock {
    wall: u64,
    n: u64,
    dev: String,
}

pub(crate) fn parse_move(body: &Value) -> Result<(String, String, MovePhase), Reason> {
    let map = body.as_object().ok_or("invalid")?;
    if map.keys().any(|key| {
        !matches!(key.as_str(), "op" | "thread" | "phase" | "to" | "expiresAt" | "hlc" | "ckpt")
    }) {
        return Err("invalid");
    }
    let id = |field: &str| body[field].as_str().filter(|s| is_thread_id(s)).ok_or("invalid");
    let (thread, to) = (id("thread")?, id("to")?);
    let phase = match (body["phase"].as_str(), map.get("expiresAt"), map.get("hlc")) {
        (Some("prepare"), Some(at), None) => MovePhase::Prepare {
            expires_at: at.as_i64().filter(|at| *at >= 0).ok_or("invalid")?,
        },
        (Some("commit"), None, Some(clock)) => {
            MovePhase::Commit(serde_json::from_value(clock.clone()).map_err(|_| "invalid")?)
        }
        (Some("cancel"), None, None) => MovePhase::Cancel,
        _ => return Err("invalid"),
    };
    if thread == to {
        return Err("invalid");
    }
    Ok((thread.to_owned(), to.to_owned(), phase))
}

/// The clock and new thread of an opened `commit`, or nothing for another command. The mailbox
/// applies the highest first, because the first one decides.
pub(crate) fn commit_order(body: &Value) -> Option<(MoveClock, String)> {
    if body["op"] != "thread_move" {
        return None;
    }
    match parse_move(body) {
        Ok((_, to, MovePhase::Commit(clock))) => Some((clock, to)),
        _ => None,
    }
}

/// Whether a dispatched `commit` still has to be recorded. Then the relay must keep it.
pub(crate) fn commit_unrecorded(shared: &EngineShared, body: &Value) -> bool {
    body["thread"].as_str().is_some_and(|t| shared.moves.unrecorded.lock().unwrap().contains_key(t))
}

struct Refusal {
    reason: Reason,
    to: Option<String>,
}

impl From<Reason> for Refusal {
    fn from(reason: Reason) -> Self {
        Self { reason, to: None }
    }
}

fn reply(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    result: Result<Value, Refusal>,
) {
    let mut body = Map::new();
    match result {
        Ok(result) => {
            body.insert("move".into(), result);
            session.send_accepted(shared, sender, cmd_id, "applied", body);
        }
        Err(refusal) => reject(session, shared, sender, cmd_id, refusal.reason, refusal.to),
    }
}

pub(crate) fn reject(
    session: &EngineSession,
    shared: &EngineShared,
    sender: &DeviceInfo,
    cmd_id: &str,
    reason: &str,
    to: Option<String>,
) {
    let mut body = Map::new();
    body.insert("outcome".into(), json!("rejected"));
    body.insert("reason".into(), json!(reason));
    if let Some(to) = to {
        body.insert("to".into(), json!(to));
    }
    session.send_command_result(shared, sender, cmd_id, body);
}

/// Decisions are recorded before this returns. Stopping the run and packing go on in the
/// background, so other commands don't wait.
pub(crate) async fn handle_thread_move(
    session: &EngineSession,
    shared: &Arc<EngineShared>,
    queue: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    cmd_id: &str,
    body: &Value,
) {
    let answer = |result| reply(session, shared, sender, cmd_id, result);
    let (thread, to, phase) = match parse_move(body) {
        Ok(parsed) => parsed,
        Err(reason) => return answer(Err(reason.into())),
    };
    // The first commit decides, so one that can't be recorded now is the one to record later.
    let unrecorded = |reason: Reason| {
        if matches!(phase, MovePhase::Commit(_)) {
            let mut waiting = shared.moves.unrecorded.lock().unwrap();
            waiting.entry(thread.clone()).or_insert_with(|| to.clone());
            drop(waiting);
            session.send_unsaved_rejection(shared, sender, cmd_id, reason);
        } else {
            answer(Err(reason.into()));
        }
    };
    if !shared.threads.lock().unwrap().contains_key(&thread) {
        return match shared.events.get_thread(&thread) {
            Ok(None) => answer(Err("not_found".into())),
            _ => unrecorded("unavailable"),
        };
    }
    let state = match current(shared, &thread) {
        Ok(state) => state,
        Err(reason) => return unrecorded(reason),
    };
    let chosen = shared.moves.unrecorded.lock().unwrap().get(&thread).cloned();
    if let (Some(to), false) = (&chosen, matches!(phase, MovePhase::Commit(_))) {
        return answer(Err(Refusal { reason: "closed", to: Some(to.clone()) }));
    }
    let summary = |to: &str, schedules: usize, queued: usize| {
        json!({ "to": to, "skipped": [], "schedules": schedules, "queued": queued })
    };
    match phase {
        MovePhase::Prepare { expires_at } => {
            if expires_at <= Utc::now().timestamp_millis() {
                return answer(Err("expired".into()));
            }
            if let Err(refusal) = check_target(state.as_ref(), &to) {
                return answer(Err(refusal));
            }
            let session = session.detached(shared);
            let (shared, queue) = (Arc::clone(shared), Arc::clone(queue));
            let (sender, cmd_id) = (sender.clone(), cmd_id.to_owned());
            let later = shared.commands.later(&sender.device, &cmd_id);
            tokio::spawn(async move {
                let result = prepare(&shared, &queue, &thread, &to, expires_at).await;
                let session = session.detached(&shared);
                reply(&session, &shared, &sender, &cmd_id, result);
                later.done(&session);
            });
        }
        MovePhase::Cancel => {
            let guard = queue.lock_mutation(&thread).await;
            let state = current(shared, &thread).ok().flatten();
            match state {
                Some(m) if m.state == MoveState::Moving && m.to == to => {
                    if let Err(reason) = write_state(shared, &thread, MoveState::Cancelled, &to) {
                        return answer(Err(reason.into()));
                    }
                    let _ = fs::remove_file(answer_path(shared, &thread));
                }
                Some(m) => {
                    if let Some(reason) = m.blocks() {
                        return answer(Err(Refusal { reason, to: Some(m.to) }));
                    }
                }
                None => {}
            }
            drop(guard);
            shared.moves.release(&thread);
            wake_pending_queue(shared, &thread);
            answer(Ok(summary(&to, 0, 0)));
        }
        MovePhase::Commit(_) => {
            // The first commit decides. Later ones learn who it chose.
            let to = {
                let to = chosen.unwrap_or_else(|| to.clone());
                let _guard = queue.lock_mutation(&thread).await;
                match current(shared, &thread).ok().flatten() {
                    Some(m) if m.state == MoveState::Moved => m.to,
                    _ => match write_state(shared, &thread, MoveState::Moved, &to) {
                        Ok(()) => to,
                        Err(reason) => return unrecorded(reason),
                    },
                }
            };
            shared.moves.unrecorded.lock().unwrap().remove(&thread);
            let session = session.detached(shared);
            let shared = Arc::clone(shared);
            let (sender, cmd_id) = (sender.clone(), cmd_id.to_owned());
            let later = shared.commands.later(&sender.device, &cmd_id);
            tokio::spawn(async move {
                let (schedules, queued) = close(&shared, &thread).await;
                let result = json!({ "to": to, "skipped": [], "schedules": schedules, "queued": queued });
                let session = session.detached(&shared);
                reply(&session, &shared, &sender, &cmd_id, Ok(result));
                later.done(&session);
            });
        }
    }
}

fn check_target(state: Option<&Move>, to: &str) -> Result<(), Refusal> {
    match state {
        Some(m) if m.state == MoveState::Moving && m.to == to => Ok(()),
        Some(m) => match m.blocks() {
            Some(reason) => Err(Refusal { reason, to: Some(m.to.clone()) }),
            None => Ok(()),
        },
        None => Ok(()),
    }
}

/// Subtasks and shared worktrees tie a thread to this machine.
fn check_movable(shared: &EngineShared, thread: &str) -> Result<(), Reason> {
    if let Some(orch) = shared.current_orchestrator() {
        for task in orch.list_tasks().iter().filter(|task| !task.state.is_ended()) {
            if task.child_thread == thread {
                return Err("is_subtask");
            }
            if task.root_thread == thread {
                return Err("open_subtasks");
            }
        }
    }
    let attached: Vec<String> = shared
        .threads
        .lock()
        .unwrap()
        .iter()
        .filter(|(id, st)| id.as_str() != thread && st.worktree_id.as_deref() == Some(thread))
        .map(|(id, _)| id.clone())
        .collect();
    let closed = |id: &String| {
        matches!(current(shared, id), Ok(Some(m)) if m.state == MoveState::Moved)
    };
    if attached.iter().all(closed) {
        Ok(())
    } else {
        Err("workspace_attached")
    }
}

#[derive(Serialize, Deserialize)]
struct Answer {
    to: String,
    at: i64,
    result: Value,
}

async fn prepare(
    shared: &Arc<EngineShared>,
    queue: &Arc<QueueEngine>,
    thread: &str,
    to: &str,
    expires_at: i64,
) -> Result<Value, Refusal> {
    let serial = shared.moves.serial(thread);
    let _serial = serial.lock().await;
    let state = current(shared, thread)?;
    check_target(state.as_ref(), to)?;
    let path = answer_path(shared, thread);
    let mut given_out = false;
    if state.is_some_and(|m| m.state == MoveState::Moving) {
        if let Some(answer) = read_json::<Answer>(&path).filter(|answer| answer.to == to) {
            if Utc::now().timestamp_millis() - answer.at < PACKAGE_REUSE_MS {
                return Ok(answer.result);
            }
            given_out = true;
        }
    } else {
        check_movable(shared, thread)?;
        // Finds out before the run is stopped whether this workspace can travel at all.
        match pack_workspace(shared, thread).await {
            Err(reason) if !matches!(reason, "not_readable" | "timeout" | "unavailable") => {
                return Err(reason.into());
            }
            _ => {}
        }
        let _guard = queue.lock_mutation(thread).await;
        check_target(current(shared, thread)?.as_ref(), to)?;
        check_movable(shared, thread)?;
        if expires_at <= Utc::now().timestamp_millis() {
            return Err("expired".into());
        }
        let _ = fs::remove_file(&path);
        write_state(shared, thread, MoveState::Moving, to)?;
    }

    let packed = match stop_work(shared, thread, "thread_moving").await {
        // The run may have given out a subtask just before the thread was frozen.
        Ok(()) => match check_movable(shared, thread) {
            Ok(()) => pack(shared, thread, to).await,
            Err(reason) => Err(reason),
        },
        Err(reason) => Err(reason),
    };
    let _guard = queue.lock_mutation(thread).await;
    // Another device may have cancelled or finished the move meanwhile.
    match current(shared, thread)? {
        Some(m) if m.state == MoveState::Moving && m.to == to => {}
        Some(m) if m.blocks().is_some() => {
            return Err(Refusal { reason: m.blocks().unwrap_or("moving"), to: Some(m.to) });
        }
        _ => return Err("conflict".into()),
    }
    let kept = packed.and_then(|result| {
        let answer = Answer { to: to.to_owned(), at: Utc::now().timestamp_millis(), result };
        write_json(&path, &answer).map_err(|_| "unavailable")?;
        Ok(answer.result)
    });
    match kept {
        Ok(result) => Ok(result),
        Err(reason) => {
            // Once a package was given out, the new thread may exist already.
            if !given_out {
                write_state(shared, thread, MoveState::Cancelled, to)?;
                drop(_guard);
                shared.moves.release(thread);
                wake_pending_queue(shared, thread);
            }
            Err(reason.into())
        }
    }
}

/// Ends the run and everything that waits for an answer. Nothing new starts, because the thread's
/// state is already recorded.
async fn stop_work(shared: &EngineShared, thread: &str, reason: &str) -> Result<(), Reason> {
    let _ = shared.interactions.cancel_thread(thread, reason);
    shared.end_secret_session(thread, reason);
    let started = tokio::time::Instant::now();
    let mut asked = false;
    loop {
        let running = shared
            .threads
            .lock()
            .unwrap()
            .get(thread)
            .is_some_and(|st| st.active_run.is_some());
        let delivering = shared
            .queue_store
            .list_pending(thread)
            .map_err(|_| "unavailable")?
            .1
            .iter()
            .any(|item| item.status == QueueStatus::Delivering);
        let idle = !running && !delivering;
        if let Some((adapter, _)) = shared.supervisor.get_adapter(thread).await {
            if adapter.is_alive().await {
                if idle || started.elapsed() > INTERRUPT_GRACE {
                    let _ = adapter.shutdown().await;
                } else if running && !asked {
                    asked = true;
                    let _ = adapter.interrupt().await;
                }
            }
        }
        if idle {
            break;
        }
        if started.elapsed() > STOP_TIMEOUT {
            return Err("timeout");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let _ = shared.interactions.cancel_thread(thread, reason);
    shared.end_secret_session(thread, reason);
    let _ = shared.reconcile_orphaned_thread_items(thread, reason, false);
    Ok(())
}

/// Closes a moved thread for good. Safe to repeat. Returns the cancelled schedules and messages.
async fn close(shared: &Arc<EngineShared>, thread: &str) -> (usize, usize) {
    let serial = shared.moves.serial(thread);
    let _serial = serial.lock().await;
    if let Err(reason) = stop_work(shared, thread, "thread_moved").await {
        warn!(%thread, reason, "the runtime of a moved thread did not stop");
    }
    let now = Utc::now().timestamp_millis();
    let mut queued = 0;
    if let Ok((_, items)) = shared.queue_store.list_pending(thread) {
        for item in items.iter().filter(|item| item.status == QueueStatus::Queued && !item.held) {
            queued += usize::from(moved_message(item, now).is_some());
            // The record changes first, so an interruption repeats it instead of losing it.
            cancel_message(shared, thread, item, now);
        }
    }
    let schedules = count_schedules(shared, thread);
    if let Err(err) = shared.queue_store.clear(thread) {
        warn!(%thread, error = %err, "failed to clear the queue of a moved thread");
    }
    let _ = shared.wake_store.cancel_jobs_for_thread(thread, now);
    for hook in shared.wake_store.list_webhooks().unwrap_or_default() {
        if hook.thread_id == thread && !hook.paused {
            let _ = shared.wake_store.set_webhook_paused(&hook.id, true, now);
        }
    }
    shared.permissions.expire_session(thread);
    shared.mcp.expire_session(thread, None);
    shared.context_usages.lock().unwrap().remove(thread);
    let _ = fs::remove_file(answer_path(shared, thread));
    (schedules, queued)
}

fn cancel_message(shared: &EngineShared, thread: &str, item: &QueueItem, now: i64) {
    let Ok(payload) = serde_json::from_str::<Value>(&item.payload_json) else { return };
    let Some(id) = payload["item"].as_str() else { return };
    let latest = shared.events.latest_record_of_item(thread, id).ok().flatten();
    let Some(mut record) = latest.and_then(|raw| serde_json::from_str::<RecordBody>(&raw).ok()) else {
        return;
    };
    if record.status != "cancelled" {
        record.status = "cancelled".to_owned();
        record.ts = now;
        let _ = shared.emit_thread_record(thread, &record);
    }
}

fn count_schedules(shared: &EngineShared, thread: &str) -> usize {
    let jobs = shared.wake_store.list_jobs(Some(thread)).unwrap_or_default();
    let hooks = shared.wake_store.list_webhooks().unwrap_or_default();
    jobs.iter().filter(|job| !job.state.is_terminal()).count()
        + hooks.iter().filter(|hook| hook.thread_id == thread && !hook.paused).count()
}

// ---------------------------------------------------------------------------
// Package
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Package {
    v: u8,
    workspace: Option<WorkspaceSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bundle: Option<BlobReference>,
    queue: Vec<Value>,
}

/// What a waiting message takes along, or nothing when it stays behind: wakes are cancelled, and
/// an expired message would not have run here either.
fn moved_message(item: &QueueItem, now: i64) -> Option<Value> {
    let payload: Value = serde_json::from_str(&item.payload_json).ok()?;
    if item.held
        || !payload["wakeId"].is_null()
        || payload["notAfter"].as_i64().is_some_and(|at| at <= now)
    {
        return None;
    }
    let mut entry = json!({
        "item": payload["item"].as_str()?,
        "text": payload["text"].as_str().unwrap_or_default(),
        "attachments": payload["attachments"].as_array().cloned().unwrap_or_default(),
    });
    if payload["refs"].as_array().is_some_and(|refs| !refs.is_empty()) {
        entry["refs"] = payload["refs"].clone();
    }
    if !payload["notAfter"].is_null() {
        entry["notAfter"] = payload["notAfter"].clone();
    }
    if !payload["answers"].is_null() {
        entry["answers"] = payload["answers"].clone();
    }
    if !payload["via"].is_null() {
        entry["via"] = payload["via"].clone();
    }
    // Such as the result of a subtask. The person didn't write it.
    if payload["origin"] == "agent" {
        entry["origin"] = json!("agent");
    }
    Some(entry)
}

async fn pack(shared: &EngineShared, thread: &str, to: &str) -> Result<Value, Reason> {
    let packed = pack_workspace(shared, thread).await?;
    let now = Utc::now().timestamp_millis();
    let (_, items) = shared.queue_store.list_pending(thread).map_err(|_| "unavailable")?;
    let mut queue: Vec<Value> = items.iter().filter_map(|item| moved_message(item, now)).collect();
    let route = shared.thread_route(thread);
    if route == DirectRouteTarget::Remote {
        // The other machine has no key of this thread, so it can't read the thread's own blobs.
        for attachment in queue.iter_mut().flat_map(attachments_mut) {
            let scope = shared.attachment_scope(thread);
            *attachment = copy_blob(shared, attachment, scope.as_deref(), None).await?;
        }
    }
    let queued = queue.len();
    let (workspace, bundle) = match packed {
        Some((snapshot, bytes)) => (Some(snapshot), Some(store_blob(shared, route, &bytes).await?)),
        None => (None, None),
    };
    let (skipped, more) = shorten(workspace.as_ref());
    let mut result = json!({
        "to": to,
        "skipped": skipped,
        "schedules": count_schedules(shared, thread),
        "queued": queued,
    });
    if more > 0 {
        result["skippedMore"] = json!(more);
    }
    if workspace.is_some() || queued > 0 {
        let package = Package { v: 0, workspace, bundle, queue };
        let bytes = serde_json::to_vec(&package).map_err(|_| "unavailable")?;
        result["package"] = blob_json(&store_blob(shared, route, &bytes).await?);
    }
    Ok(result)
}

fn attachments_mut(entry: &mut Value) -> impl Iterator<Item = &mut Value> {
    entry.get_mut("attachments").and_then(Value::as_array_mut).into_iter().flatten()
}

/// The skipped paths that fit in the answer, and how many more there are.
fn shorten(snapshot: Option<&WorkspaceSnapshot>) -> (Vec<String>, usize) {
    let Some(snapshot) = snapshot else { return (Vec::new(), 0) };
    let mut bytes = 0;
    let listed: Vec<String> = snapshot
        .skipped
        .iter()
        .take(MAX_SKIPPED)
        .take_while(|path| {
            bytes += path.len();
            bytes <= MAX_SKIPPED_BYTES
        })
        .cloned()
        .collect();
    let more = snapshot.skipped.len() - listed.len() + usize::from(snapshot.skipped_more);
    (listed, more)
}

/// Takes the snapshot of the thread's directory. `None` when there is nothing of its own to carry.
async fn pack_workspace(
    shared: &EngineShared,
    thread: &str,
) -> Result<Option<(WorkspaceSnapshot, Vec<u8>)>, Reason> {
    let state = shared.threads.lock().unwrap().get(thread).cloned().ok_or("not_found")?;
    let root = state.workspace_root.clone().unwrap_or_else(|| state.cwd.clone());
    let is_git = root.join(".git").exists();
    let (kind, known) = if state.project_id.is_none() {
        if fs::read_dir(&root).map_or(true, |mut entries| entries.next().is_none()) {
            return Ok(None);
        }
        // Nobody else has the repository an agent made in a scratch directory.
        let kind = if is_git { WorkspaceKind::Git } else { WorkspaceKind::Directory };
        (kind, KnownCommits::None)
    } else {
        // The main chat gives out work. The checkout it reads belongs to the person.
        if state.is_project_chat() && state.worktree_id.is_none() {
            return Ok(None);
        }
        (WorkspaceKind::Git, KnownCommits::RemoteTracking)
    };
    let file = moves_dir(shared).join(format!("{}.bundle", crate::service::uuid_v4()));
    create_private_dir(&moves_dir(shared)).map_err(|_| "unavailable")?;
    blocking(move || {
        let result = bundle::snapshot(&root, kind, &known, &file).and_then(|snapshot| {
            Ok(Some((snapshot, fs::read(&file).map_err(|_| "unavailable")?)))
        });
        let _ = fs::remove_file(&file);
        result
    })
    .await
}

pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Reason> + Send + 'static,
) -> Result<T, Reason> {
    tokio::task::spawn_blocking(work).await.unwrap_or(Err("unavailable"))
}

/// Blobs of a move aren't tied to a thread, because the relay only shows a thread's blobs to
/// devices that hold its key. Whoever has the package has their keys.
pub(crate) async fn store_blob(
    shared: &EngineShared,
    route: DirectRouteTarget,
    bytes: &[u8],
) -> Result<BlobReference, Reason> {
    if bytes.len() as u64 > MAX_BUNDLE_BYTES {
        return Err("too_large");
    }
    let backend = shared.blob_backend.lock().unwrap().clone().ok_or("unavailable")?;
    let stored = match route {
        DirectRouteTarget::Local => backend.store_local_attachment_blob(bytes),
        DirectRouteTarget::Remote => backend.upload_attachment_blob(None, bytes).await,
    };
    stored.map_err(|err| {
        warn!(code = err.code(), "failed to store part of a thread move");
        "unavailable"
    })
}

pub(crate) fn blob_json(reference: &BlobReference) -> Value {
    let mut value = json!({
        "blob": reference.blob, "fileKey": reference.file_key, "size": reference.size,
    });
    if let Some(storage) = &reference.storage_id {
        value["storageId"] = json!(storage);
    }
    value
}

/// Stores an attachment again for another thread, or for none. The person's own storage has no
/// such limit, so those stay as they are, and so does one that can't be read any more.
pub(crate) async fn copy_blob(
    shared: &EngineShared,
    attachment: &Value,
    from: Option<&str>,
    to: Option<&str>,
) -> Result<Value, Reason> {
    if attachment["storageId"].is_string() || from == to {
        return Ok(attachment.clone());
    }
    let Ok(reference) = serde_json::from_value::<BlobReference>(attachment.clone()) else {
        return Ok(attachment.clone());
    };
    let backend = shared.blob_backend.lock().unwrap().clone().ok_or("unavailable")?;
    let failed = |err: S3StorageError| {
        warn!(code = err.code(), "failed to copy an attachment of a moved message");
        "unavailable"
    };
    let connected = backend.better_upload.read().unwrap().is_some();
    let bytes = match backend.download_attachment_blob(from, &reference).await {
        Err(S3StorageError::NotFound | S3StorageError::IntegrityFailed(_)) if connected => {
            warn!("an attachment of a moved message is gone");
            return Ok(attachment.clone());
        }
        result => result.map_err(failed)?,
    };
    let stored = backend.upload_attachment_blob(to, &bytes).await.map_err(failed)?;
    let mut copy = attachment.clone();
    for (key, value) in blob_json(&stored).as_object().into_iter().flatten() {
        copy[key] = value.clone();
    }
    Ok(copy)
}

// ---------------------------------------------------------------------------
// `thread_create` with `continues`
// ---------------------------------------------------------------------------

/// What a new thread still has to take over. Written before anything else exists of the thread,
/// so a restart can either finish it or remove what was left.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Arrival {
    /// The device that asked for the thread. The messages are sent in its name.
    from: String,
    /// Given to the agent with its first turn, then removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history: Option<String>,
    queue: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    place: Option<Place>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Place {
    dest: PathBuf,
    /// The project's checkout, when `dest` is one of its worktrees.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    repository: Option<PathBuf>,
}

/// A restored workspace, ready for the thread that is being created.
pub(crate) struct Carried {
    pub(crate) snapshot: Option<WorkspaceSnapshot>,
    pub(crate) dest: PathBuf,
}

/// Creates a thread from a package in the background and answers when it exists.
pub(crate) fn create_from_package(
    session: &EngineSession,
    shared: &Arc<EngineShared>,
    sender: &DeviceInfo,
    cmd_id: &str,
    parsed: ParsedThreadCreate,
) {
    let session = session.detached(shared);
    let shared = Arc::clone(shared);
    let (sender, cmd_id) = (sender.clone(), cmd_id.to_owned());
    let later = shared.commands.later(&sender.device, &cmd_id);
    tokio::spawn(async move {
        let serial = shared.moves.serial(&parsed.thread);
        let _serial = serial.lock().await;
        // The same command may have finished while this one waited.
        let admitted = session.detached(&shared);
        if !admit_thread_create(&admitted, &shared, &sender, &cmd_id, &parsed) {
            return later.done(&admitted);
        }
        let received = receive(&shared, &sender.device, &parsed).await;
        let session = session.detached(&shared);
        match received {
            Ok(carried) => {
                finish_thread_create(&session, &shared, &sender, &cmd_id, parsed, Some(carried)).await;
            }
            Err(reason) => {
                undo_arrival(&shared, &parsed.thread).await;
                session.send_rejected(&shared, &sender, &cmd_id, reason);
            }
        }
        later.done(&session);
    });
}

/// Notes the history of a thread that continues another one without a package.
pub(crate) fn note_history(shared: &EngineShared, sender: &str, parsed: &ParsedThreadCreate) -> Result<(), Reason> {
    let Some(continues) = &parsed.continues else { return Ok(()) };
    if continues.history.trim().is_empty() {
        return Ok(());
    }
    let arrival = Arrival {
        from: sender.to_owned(),
        history: Some(continues.history.clone()),
        ..Arrival::default()
    };
    write_json(&arrival_path(shared, &parsed.thread), &arrival).map_err(|_| "unavailable")
}

async fn receive(
    shared: &EngineShared,
    sender: &str,
    parsed: &ParsedThreadCreate,
) -> Result<Carried, Reason> {
    undo_arrival(shared, &parsed.thread).await;
    let continues = parsed.continues.as_ref().ok_or("invalid")?;
    let reference = continues.package.as_ref().ok_or("invalid")?;
    let bytes = fetch_blob(shared, reference).await?;
    let package: Package = serde_json::from_slice(&bytes).map_err(|_| "invalid")?;
    if package.v != 0
        || package.workspace.is_some() != package.bundle.is_some()
        || package.queue.iter().any(|entry| {
            !entry["item"].as_str().is_some_and(crate::thread_ops::is_command_id)
                || !entry["text"].is_string()
                || !entry["attachments"].is_array()
        })
    {
        return Err("invalid");
    }
    let place = place_for(shared, parsed, package.workspace.as_ref())?;
    // Undoing removes what the arrival file names, so that must not exist yet.
    if let Some(place) = &place {
        if fs::symlink_metadata(&place.dest).is_ok() {
            return Err("exists");
        }
        if let Some(repository) = place.repository.clone() {
            let branch = format!("refs/heads/bosun/{}", parsed.thread);
            let taken = blocking(move || {
                let mut cmd = git_command(&repository);
                cmd.args(["show-ref", "--verify", "--quiet", &branch]).stdin(Stdio::null());
                Ok(cmd.status().map_err(|_| "unavailable")?.success())
            });
            if taken.await? {
                return Err("conflict");
            }
        }
    }
    let arrival = Arrival {
        from: sender.to_owned(),
        history: Some(continues.history.clone()).filter(|text| !text.trim().is_empty()),
        queue: package.queue,
        place: place.clone(),
    };
    let path = arrival_path(shared, &parsed.thread);
    write_json(&path, &arrival).map_err(|_| "unavailable")?;

    let (Some(place), Some(snapshot), Some(reference)) = (place, package.workspace, package.bundle)
    else {
        return Ok(Carried { snapshot: None, dest: PathBuf::new() });
    };
    let bytes = fetch_blob(shared, &reference).await?;
    let file = moves_dir(shared).join(format!("{}.bundle", crate::service::uuid_v4()));
    let _remove = RemoveFile(file.clone());
    fs::write(&file, bytes).map_err(|_| "unavailable")?;
    if let Some(parent) = place.dest.parent() {
        create_private_dir(parent).map_err(|_| "unavailable")?;
    }
    let branch = format!("bosun/{}", parsed.thread);
    let restore = || {
        let (snapshot, file) = (snapshot.clone(), file.clone());
        let (place, branch) = (place.clone(), branch.clone());
        blocking(move || {
            let target = RestoreTarget {
                dest: &place.dest,
                repository: place.repository.as_deref(),
                branch: &branch,
            };
            bundle::restore(&snapshot, &file, target)
        })
    };
    match (restore().await, &place.repository) {
        (Err("missing_commits"), Some(repository)) => {
            fetch_remotes(repository).await;
            restore().await?;
        }
        (result, _) => result?,
    }
    let _ = fs::set_permissions(&place.dest, std::os::unix::fs::PermissionsExt::from_mode(0o700));
    Ok(Carried { snapshot: Some(snapshot), dest: place.dest })
}

/// Where the workspace is rebuilt. A checkout or worktree that others use is never written to.
fn place_for(
    shared: &EngineShared,
    parsed: &ParsedThreadCreate,
    snapshot: Option<&WorkspaceSnapshot>,
) -> Result<Option<Place>, Reason> {
    let Some(snapshot) = snapshot else { return Ok(None) };
    let home = &shared.paths.home;
    let Some(project) = &parsed.project else {
        return Ok(Some(Place { dest: home.join("scratch").join(&parsed.thread), repository: None }));
    };
    let project = shared.projects.resolve(project).ok_or("unknown_project")?;
    match &parsed.workspace {
        WorkspaceSelection::Worktree { .. } if snapshot.kind == WorkspaceKind::Git => Ok(Some(Place {
            dest: home.join("worktrees").join(&parsed.thread),
            repository: Some(PathBuf::from(project.path)),
        })),
        // Nothing is lost when everything is committed and pushed already.
        WorkspaceSelection::Shared if !snapshot.dirty && snapshot.unpushed == 0 => Ok(None),
        _ => Err("invalid"),
    }
}

pub(crate) async fn fetch_blob(shared: &EngineShared, reference: &BlobReference) -> Result<Vec<u8>, Reason> {
    if reference.size > MAX_BUNDLE_BYTES {
        return Err("too_large");
    }
    let backend = shared.blob_backend.lock().unwrap().clone().ok_or("package_unavailable")?;
    backend.download_attachment_blob(None, reference).await.map_err(|err| {
        warn!(code = err.code(), "failed to read a thread package");
        "package_unavailable"
    })
}

/// Gets commits the source had pushed. The project's own remotes and settings are used.
async fn fetch_remotes(repository: &Path) {
    let from = repository.to_owned();
    let Ok(ssh) = blocking(move || Ok(SshCommand::of(&from))).await else { return };
    let mut cmd = git_command(repository);
    cmd.args(["-c", "core.askPass=", "fetch", "--quiet", "--all", "--no-tags", "--no-recurse-submodules"])
        .env("GCM_INTERACTIVE", "never")
        .env_remove("SSH_ASKPASS")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    ssh.apply(&mut cmd);
    let Ok(mut child) = tokio::process::Command::from(cmd).kill_on_drop(true).spawn() else { return };
    let group = crate::project_clone::Group::of(&child);
    let _ = tokio::time::timeout(FETCH_TIMEOUT, child.wait()).await;
    drop(group);
}

/// Removes what a failed or interrupted creation left. Only for a thread that doesn't exist.
pub(crate) async fn undo_arrival(shared: &EngineShared, thread: &str) {
    let path = arrival_path(shared, thread);
    let Some(arrival) = read_json::<Arrival>(&path) else {
        let _ = fs::remove_file(path);
        return;
    };
    if let Some(place) = arrival.place {
        let branch = format!("bosun/{thread}");
        let _ = blocking(move || {
            if let Some(repository) = &place.repository {
                files::discard_worktree(repository, &place.dest, &branch);
            }
            let _ = fs::remove_dir_all(&place.dest);
            Ok(())
        })
        .await;
    }
    let _ = fs::remove_file(path);
}

/// Puts the messages that waited on the other machine in the new thread's queue, each once.
pub(crate) async fn start_queue(shared: &EngineShared, thread: &str) {
    let path = arrival_path(shared, thread);
    let Some(arrival) = read_json::<Arrival>(&path) else { return };
    let Some(runtime) = shared.threads.lock().unwrap().get(thread).map(|st| st.runtime) else { return };
    let route = shared.thread_route(thread);
    // The file still lists every message, and the next attempt repeats them.
    let stalled = |reason: Reason| {
        warn!(%thread, reason, "failed to queue a moved message");
        let next = Utc::now().timestamp_millis() + STALLED_RETRY_MS;
        shared.moves.stalled.lock().unwrap().insert(thread.to_owned(), next);
    };
    for mut entry in arrival.queue {
        let item = entry["item"].as_str().unwrap_or_default().to_owned();
        if matches!(shared.events.latest_record_of_item(thread, &item), Ok(Some(_))) {
            continue;
        }
        if route == DirectRouteTarget::Remote {
            let scope = shared.attachment_scope(thread);
            for attachment in attachments_mut(&mut entry) {
                // The relay may not have stored the new thread's keys yet.
                let mut copied = Err("unavailable");
                for wait in [0, 500, 1_000, 2_000] {
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                    copied = copy_blob(shared, attachment, None, scope.as_deref()).await;
                    if copied.is_ok() {
                        break;
                    }
                }
                match copied {
                    Ok(copy) => *attachment = copy,
                    Err(reason) => return stalled(reason),
                }
            }
        }
        let agent = entry["origin"] == "agent";
        let payload = json!({
            "origin": if agent { "agent" } else { "user" },
            "text": entry["text"], "item": item, "from": arrival.from, "delivery": "queue",
            "runtime": runtime.as_str(), "model": null, "attachments": entry["attachments"],
            "refs": entry.get("refs").cloned().unwrap_or_else(|| json!([])),
            "notAfter": entry["notAfter"], "signedQueue": true, "answers": entry["answers"],
            "via": entry["via"],
        });
        let queued = shared.queue_store.enqueue_idempotent(
            thread,
            &payload.to_string(),
            if agent { QueueVia::Agent } else { QueueVia::User },
            &format!("move:{thread}:{item}"),
            None,
        );
        let written = queued.map_err(|_| "unavailable").and_then(|(ack, _)| {
            publish_message(shared, thread, &payload, ack.queue_seq, "pending", None)
        });
        if let Err(reason) = written {
            return stalled(reason);
        }
    }
    // The first turn may have taken the history meanwhile.
    update_arrival(shared, thread, |arrival| {
        arrival.queue.clear();
        arrival.place = None;
    });
    wake_pending_queue(shared, thread);
}

fn update_arrival(shared: &EngineShared, thread: &str, change: impl FnOnce(&mut Arrival)) {
    let _guard = shared.moves.arrivals.lock().unwrap();
    let path = &arrival_path(shared, thread);
    let Some(mut arrival) = read_json::<Arrival>(path) else { return };
    change(&mut arrival);
    let arrival = &arrival;
    let result = if arrival.history.is_none() && arrival.queue.is_empty() {
        fs::remove_file(path)
    } else {
        write_json(path, arrival)
    };
    if let Err(err) = result {
        warn!(error = %err, "failed to update a moved thread");
    }
}

/// The summary for the first turn of a thread that continues another one.
pub(crate) fn pending_history(shared: &EngineShared, thread: &str, header: Option<&RecordBody>) -> Option<String> {
    header?.data["continues"].as_str()?;
    let arrival = read_json::<Arrival>(&arrival_path(shared, thread))?;
    arrival.history.map(|text| crate::runtime_handoff::thread_history(&text))
}

pub(crate) fn history_delivered(shared: &EngineShared, thread: &str) {
    update_arrival(shared, thread, |arrival| arrival.history = None);
}

// ---------------------------------------------------------------------------
// Workspace state
// ---------------------------------------------------------------------------

/// Whether a worktree has uncommitted changes, and how many commits only its own branch has.
/// The others belong to the repository, which may have no remote at all.
pub(crate) fn workspace_work(dir: &Path, workspace: &str) -> Option<(bool, u64)> {
    let dirty = files::probe_worktree_dirty(dir)?;
    let own = format!("--exclude=bosun/{workspace}");
    let unpushed = files::count_commits(dir, &["HEAD", "--not", &own, "--branches", "--remotes"])?;
    Some((dirty, unpushed))
}

/// Publishes a change of `dirty` or `unpushed`, so other devices know it while this one is offline.
pub(crate) async fn publish_workspace_work(shared: &EngineShared, thread: &str) {
    let dir = {
        let threads = shared.threads.lock().unwrap();
        match threads.get(thread) {
            Some(st) if st.worktree_id.as_deref() == Some(thread) => {
                st.workspace_root.clone().unwrap_or_else(|| st.cwd.clone())
            }
            _ => return,
        }
    };
    let workspace = thread.to_owned();
    let work = blocking(move || workspace_work(&dir, &workspace).ok_or("unavailable")).await;
    let Ok((dirty, unpushed)) = work else { return };
    let latest = shared.events.latest_record_of_item(thread, "itm_workspace").ok().flatten();
    let Some(mut record) = latest.and_then(|raw| serde_json::from_str::<RecordBody>(&raw).ok()) else {
        return;
    };
    if record.data["state"] == "cleaned"
        || (record.data["dirty"] == dirty && record.data["unpushed"] == unpushed)
    {
        return;
    }
    record.data["dirty"] = json!(dirty);
    record.data["unpushed"] = json!(unpushed);
    record.ts = Utc::now().timestamp_millis();
    let _ = shared.emit_thread_record(thread, &record);
}

/// Why a worktree must stay although a cleanup asks for it (protocol §5.11). `discard` is the
/// person's explicit decision, but not while the thread is on its way.
pub(crate) fn keeps_worktree(shared: &EngineShared, workspace: &str, discard: bool) -> Option<Reason> {
    match current(shared, workspace) {
        Err(_) => Some("busy"),
        Ok(Some(m)) if m.state == MoveState::Moving => Some("busy"),
        Ok(Some(m)) if m.state == MoveState::Moved && !discard => {
            let dir = shared.paths.home.join("worktrees").join(workspace);
            let own = format!("--exclude=bosun/{workspace}");
            let unmerged = files::count_commits(&dir, &["HEAD", "--not", &own, "--branches", "--remotes"]);
            (unmerged != Some(0)).then_some("workspace_ineligible")
        }
        Ok(_) => None,
    }
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

fn moves_dir(shared: &EngineShared) -> PathBuf {
    shared.paths.home.join("moves")
}

/// The answer to `prepare`, on the machine a thread leaves.
fn answer_path(shared: &EngineShared, thread: &str) -> PathBuf {
    moves_dir(shared).join(format!("{thread}.out.json"))
}

fn arrival_path(shared: &EngineShared, thread: &str) -> PathBuf {
    moves_dir(shared).join(format!("{thread}.in.json"))
}

pub(crate) struct RemoveFile(pub(crate) PathBuf);

impl Drop for RemoveFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// Replaces a private file in one step and syncs it.
fn write_json(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    let dir = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    create_private_dir(dir).map_err(std::io::Error::other)?;
    let temp = RemoveFile(dir.join(format!(".{}.tmp", crate::service::uuid_v4())));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp.0)?;
    file.write_all(&serde_json::to_vec(value)?)?;
    file.sync_all()?;
    fs::rename(&temp.0, path)?;
    fs::File::open(dir)?.sync_all()
}

#[cfg(test)]
#[path = "thread_move_tests.rs"]
mod tests;
