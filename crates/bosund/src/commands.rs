//! Receives commands from the relay mailbox (docs/protocol.md §5.1).
//!
//! A command is authenticated, checked against the sender's device-list checkpoint, recorded in the
//! ledger, run and acknowledged, in this order. Until the acknowledgement the relay delivers it again,
//! so a stop at any point loses nothing, and the ledger keeps a repeat from running twice.
//!
//! Commands of one conversation run in the order they arrived. Conversations don't wait for each other,
//! and reads don't wait for anything: a slow `gh` call must not hold back an approval or an interrupt.

use chrono::Utc;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tracing::{error, info, warn};

use crate::command_ledger::{Admission, CommandLedger};
use crate::crypto::{command_digest, open_command, random_bytes, user_message_item_id, DeviceRole};
use crate::engine::{EngineSession, EngineShared};
use crate::engine_dispatch;
use crate::files::is_file_op;
use crate::local_relay::LocalRelayBroker;
use crate::identity_ext::{parse_checkpoint, parse_command_envelope, DeviceInfo};
use crate::queue::QueueEngine;
use crate::repeats;
use crate::result_outbox::{self, ResultOutbox};
use crate::secrets::is_secret_op;
use crate::upgrade::DirectRouteTarget;

/// Commands kept back until the device list catches up with their sender's.
const MAX_BEHIND: usize = 256;

/// Closes when the work before it is done.
type Tail = watch::Receiver<()>;

#[derive(Default)]
struct Lanes {
    tails: Mutex<HashMap<String, Tail>>,
}

impl Lanes {
    /// Runs `work` after everything queued earlier under any of `keys`. No key means at once.
    fn spawn(&self, keys: &[&str], work: impl std::future::Future<Output = ()> + Send + 'static) {
        let (done, tail) = watch::channel(());
        let mut tails = self.tails.lock().unwrap();
        tails.retain(|_, tail| tail.has_changed().is_ok());
        let before: Vec<Tail> =
            keys.iter().filter_map(|key| tails.insert((*key).to_owned(), tail.clone())).collect();
        if keys.is_empty() {
            tails.insert(format!("read:{}", crate::crypto::b64u(&random_bytes::<8>())), tail);
        }
        drop(tails);
        tokio::spawn(async move {
            let _done = done;
            for mut tail in before {
                let _ = tail.changed().await;
            }
            work.await;
        });
    }

    async fn idle(&self) {
        let tails: Vec<Tail> = self.tails.lock().unwrap().values().cloned().collect();
        for mut tail in tails {
            let _ = tail.changed().await;
        }
    }
}

pub(crate) struct Commands {
    pub(crate) ledger: CommandLedger,
    lanes: Lanes,
    pub(crate) outbox: ResultOutbox,
    /// Commands whose work goes on after their turn in the lane, by sender and id.
    open: Mutex<HashSet<(String, String)>>,
}

/// A command that is answered later. It is closed and acknowledged by `done`, after its result was
/// saved. If the work ends without that, the relay delivers the command again and it runs again.
pub(crate) struct Later {
    commands: Arc<Commands>,
    key: (String, String),
}

impl Later {
    /// `session` belongs to the connection that is open now.
    pub(crate) fn done(self, session: &EngineSession) {
        self.commands.close(session, &self.key.0, &self.key.1);
    }
}

impl Drop for Later {
    fn drop(&mut self) {
        self.commands.open.lock().unwrap().remove(&self.key);
    }
}

impl Commands {
    pub(crate) fn new(ledger: CommandLedger) -> Self {
        ledger.prune(Utc::now().timestamp_millis());
        forget_lists(&ledger);
        Self { ledger, lanes: Lanes::default(), outbox: ResultOutbox::default(), open: Mutex::default() }
    }

    pub(crate) fn save_result(&self, sender: &str, id: &str, result_id: &str, result: &str) {
        if let Err(err) = self.ledger.save_result(sender, id, result_id, result) {
            error!(command = id, error = %err, "failed to save a command result");
        }
    }

    /// Call this before the work is spawned.
    pub(crate) fn later(self: &Arc<Self>, sender: &str, id: &str) -> Later {
        let key = (sender.to_owned(), id.to_owned());
        self.open.lock().unwrap().insert(key.clone());
        Later { commands: Arc::clone(self), key }
    }

    pub(crate) fn is_open(&self, sender: &str, id: &str) -> bool {
        self.open.lock().unwrap().contains(&(sender.to_owned(), id.to_owned()))
    }

    fn close(&self, session: &EngineSession, sender: &str, id: &str) {
        if let Err(err) = self.ledger.finish(sender, id) {
            error!(command = id, error = %err, "failed to close a command");
        }
        acknowledge(session, sender, id);
    }

    /// What a command noted about its work, to go on after a crash.
    pub(crate) fn progress(&self, sender: &str, id: &str) -> Option<String> {
        self.ledger.progress(sender, id).unwrap_or_else(|err| {
            error!(command = id, error = %err, "failed to read the progress of a command");
            None
        })
    }

    pub(crate) fn save_progress(&self, sender: &str, id: &str, progress: &str) -> Result<(), crate::store::StoreError> {
        self.ledger.save_progress(sender, id, progress)
    }

    pub(crate) fn maintain(&self) {
        self.ledger.prune(Utc::now().timestamp_millis());
        let _ = self.ledger.checkpoint_truncate();
    }

    /// Waits for the commands of these conversations.
    pub(crate) async fn settled(&self, threads: impl Iterator<Item = &str>) {
        let tails: Vec<Tail> = {
            let all = self.lanes.tails.lock().unwrap();
            threads.filter_map(|thread| all.get(thread).cloned()).collect()
        };
        for mut tail in tails {
            let _ = tail.changed().await;
        }
    }

    /// Waits for commands that are running, so that a stop does not leave their outcome open.
    pub(crate) async fn finish(&self, limit: Duration) {
        if tokio::time::timeout(limit, self.lanes.idle()).await.is_err() {
            warn!("stopped while commands were still running");
        }
    }
}

/// Reads can run again: their answer is never saved, and nothing depends on their order.
fn is_read(op: &str) -> bool {
    is_file_op(op)
        || matches!(
            op,
            "pr.read" | "pr.detail" | "pr.diff" | "pr.checks" | "pr.mergeTarget"
                | "github.preview" | "github.previewPage"
                | "read_ref" | "project_threads" | "project_context" | "project_links" | "project_recall" | "task_commits" | "task_base" | "project_folders" | "project_workspaces" | "scratch_list"
                | "task_handoff_preview"
        )
}

/// Lists that a page asks for again and again. An answer that came too late is of no use to anybody.
const LISTS: [&str; 7] = [
    "wake_list", "webhook_list", "plan_lifecycle_list", "child_decision_list", "delivery_watch_list", "browser_share_list",
    "permission_rule_list",
];

/// Earlier versions saved the answers to lists, and a page that asked without end left tens of thousands.
fn forget_lists(ledger: &CommandLedger) {
    let digests: Vec<String> = LISTS.iter().filter_map(|op| command_digest(&json!({ "op": op })).ok()).collect();
    match ledger.forget(&digests) {
        Ok(0) => {}
        Ok(removed) => info!(removed, "dropped saved answers to lists"),
        Err(err) => warn!(error = %err, "failed to drop saved answers to lists"),
    }
}

/// Operations that run in their conversation's lane. Everything else changes machine-wide state and
/// runs on the main loop.
fn lane_keys<'a>(op: &str, body: &'a Value) -> Option<Vec<&'a str>> {
    if is_read(op) {
        return Some(Vec::new());
    }
    let in_lane = is_secret_op(op)
        || matches!(
            op,
            "thread_create" | "thread_fork" | "thread_fork_seed_settle" | "thread_delete" | "thread_settings"
                | "thread_runtime_switch" | "send" | "queue_edit" | "approve" | "answer" | "interrupt"
                | "session_restart" | "limit_resume" | "artifact_reply" | "artifact_delete" | "capture_ref"
                | "permission_mode_set" | "pr.merge" | "pr.checkout" | "thread_move" | "project_context_set"
                | "project_context_edit"
                | "thread_brief_set" | "project_ticket_set" | "project_ticket_close"
                | "thread_continue_import" | "thread_link" | "task_integrate" | "task_stages_set"
        );
    let mut keys: Vec<&str> = ["thread", "sourceThread"].iter().filter_map(|key| body[*key].as_str()).collect();
    // A lane that waits for itself never moves.
    keys.dedup();
    (in_lane && !keys.is_empty()).then_some(keys)
}

/// Decisions of the person, and task spawns: the sender must see the same device list as this machine
/// (§11.2, `SENSITIVE_OPS` in `packages/identity/src/command.ts`).
fn is_sensitive(op: &str, body: &Value) -> bool {
    match op {
        "thread_create" => {
            body["project"].is_null() || body["workspace"] == "attach" || body.get("continues").is_some()
        }
        "thread_settings" => body.get("profile").is_some(),
        "send" | "queue_edit" | "interrupt" | "wake_list" | "webhook_list" | "command_result" => false,
        _ => is_secret_op(op) || !is_read(op),
    }
}

enum Checkpoint {
    Agrees,
    Behind,
    Refused(&'static str),
}

fn check_list(session: &mut EngineSession, op: &str, body: &Value) -> Checkpoint {
    if !is_sensitive(op, body) {
        return Checkpoint::Agrees;
    }
    let Some(raw) = body.get("ckpt") else {
        // Only this machine's own user reaches the local route, so its list cannot be withheld.
        return match session.route {
            DirectRouteTarget::Local => Checkpoint::Agrees,
            DirectRouteTarget::Remote => Checkpoint::Refused("missing_checkpoint"),
        };
    };
    match parse_checkpoint(raw).and_then(|ckpt| session.list.accept_checkpoint(&ckpt)) {
        Ok(()) => Checkpoint::Agrees,
        Err(err) if err.code() == "list_behind" => Checkpoint::Behind,
        Err(err) => Checkpoint::Refused(err.code()),
    }
}

/// Whether the relay's device list continues the one this machine verified before. If it does not,
/// the session goes back to the verified list.
pub(crate) fn extends_known_list(broker: &LocalRelayBroker, session: &mut EngineSession) -> bool {
    let Some(known) = broker.device_list(&session.account) else {
        return true;
    };
    let Err(err) = known.checkpoint().and_then(|known| session.list.check_trusted(&known)) else {
        return true;
    };
    if known.head().is_none() {
        return true;
    }
    error!(account = %session.account, error = %err, "the relay's device list contradicts the known one");
    session.list = known;
    false
}

fn acknowledge(session: &EngineSession, from: &str, id: &str) {
    session.send_json(&json!({ "v": 0, "t": "ack", "id": id, "from": from }));
}

pub(crate) async fn receive(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    queue: &Arc<QueueEngine>,
    raw: &Value,
) {
    let Ok(cmd) = parse_command_envelope(raw) else {
        return;
    };
    if cmd.to != shared.identity.device {
        return;
    }
    // A command nobody on the device list signed is dropped without an answer.
    let sender = session.list.require_active(&cmd.from, None).cloned();
    let opened = sender.ok().and_then(|sender| {
        let body = open_command::<Value>(&cmd, &sender.sign, &shared.identity).ok()?;
        Some((sender, body))
    });
    let Some((sender, mut body)) = opened else {
        return acknowledge(session, &cmd.from, &cmd.id);
    };
    shared.use_original_ids(session.route, &mut body);
    let op = body["op"].as_str().unwrap_or_default().to_owned();

    let refused = match check_list(session, &op, &body) {
        Checkpoint::Agrees => None,
        Checkpoint::Refused(reason) => Some(reason),
        Checkpoint::Behind => {
            // Not acknowledged: the relay delivers it again if this connection ends first.
            if session.behind.len() < MAX_BEHIND {
                session.behind.push(raw.clone());
            }
            return;
        }
    };

    if refused.is_none() && sender.role == DeviceRole::Client && op != "thread_move" {
        crate::thread_move::client_command(shared, &body);
    }

    match lane_keys(&op, &body) {
        Some(keys) => {
            let (mut session, shared, queue, id) = (session.clone(), Arc::clone(shared), Arc::clone(queue), cmd.id);
            let lanes = Arc::clone(&shared.commands);
            let keys: Vec<String> = keys.into_iter().map(str::to_owned).collect();
            let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
            lanes.lanes.spawn(&keys, async move {
                apply(&mut session, &shared, &queue, &sender, &id, &op, &body, refused).await;
            });
        }
        None => apply(session, shared, queue, &sender, &cmd.id, &op, &body, refused).await,
    }
}

/// Commands that waited for a device-list entry.
pub(crate) async fn receive_behind(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    queue: &Arc<QueueEngine>,
) {
    for raw in std::mem::take(&mut session.behind) {
        receive(session, shared, queue, &raw).await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn apply(
    session: &mut EngineSession,
    shared: &Arc<EngineShared>,
    queue: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    id: &str,
    op: &str,
    body: &Value,
    refused: Option<&'static str>,
) {
    // Answers to our own commands are not requests, and a read has nothing to protect.
    let recorded = op != "command_result" && op != "result_frame" && !is_read(op) && !LISTS.contains(&op);
    if recorded {
        // Delivered again by a new connection while it still runs. Its answer is on the way.
        if shared.commands.is_open(&sender.device, id) {
            return;
        }
        let mut operation = body.clone();
        if let Some(fields) = operation.as_object_mut() {
            fields.remove("ckpt");
        }
        let digest = match command_digest(&operation) {
            Ok(digest) => digest,
            Err(err) => return error!(command = id, error = %err, "failed to record a command"),
        };
        let now = Utc::now().timestamp_millis();
        let admission = shared.commands.ledger.admit(&sender.device, id, &digest, session.route, now);
        match admission {
            Ok(Admission::New) => {}
            Ok(Admission::Done(result)) => {
                let repeat = op != "pr.checkout" || shared.may_repeat_checkout(&sender.device, id, body);
                if let Some(result) = result.filter(|_| repeat) {
                    session.send_raw_envelope(shared, result);
                }
                return acknowledge(session, &sender.device, id);
            }
            Ok(Admission::Conflict) => {
                warn!(command = id, "dropped a command that reuses the id of another one");
                return acknowledge(session, &sender.device, id);
            }
            Ok(Admission::Interrupted) => {
                if settle_interrupted(session, shared, queue, sender, id, op, body).await {
                    return acknowledge(session, &sender.device, id);
                }
            }
            Err(err) if err.is_full() => {
                error!(command = id, "refused a command, the disk is full");
                engine_dispatch::send_op_rejection(session, shared, sender, id, op, "disk_full");
                return acknowledge(session, &sender.device, id);
            }
            Err(err) => {
                // Without a record the command could run twice. The relay delivers it again.
                error!(command = id, error = %err, "failed to record a command");
                return;
            }
        }
    }
    match refused {
        Some(reason) => engine_dispatch::send_op_rejection(session, shared, sender, id, op, reason),
        None => engine_dispatch::dispatch_command(session, shared, queue, sender, id, body).await,
    }
    // The relay gives the end of a move that could not be recorded again.
    if op == "thread_move" && crate::thread_move::commit_unrecorded(shared, body) {
        return;
    }
    if !recorded {
        acknowledge(session, &sender.device, id);
    } else if !shared.commands.is_open(&sender.device, id) {
        shared.commands.close(session, &sender.device, id);
    }
}

/// A command that was running when the daemon stopped. Returns false if it can run again.
async fn settle_interrupted(
    session: &EngineSession,
    shared: &EngineShared,
    queue: &Arc<QueueEngine>,
    sender: &DeviceInfo,
    id: &str,
    op: &str,
    body: &Value,
) -> bool {
    let mut extra = Map::new();
    match op {
        // These recognize work they already did.
        "thread_create" | "thread_delete" | "thread_move" | "project_clone" | "task_send" | "task_ack" | "task_cancel"
            | "task_integrate" | "task_stages_set" | "task_merged" | "pr.checkout" => return false,
        op if is_secret_op(op) => return false,
        "send" | "artifact_reply" => {
            let thread = body["thread"].as_str().unwrap_or_default();
            let Ok(item) = user_message_item_id(&sender.device, &shared.identity.device, id) else {
                return false;
            };
            extra.insert("item".into(), json!(item));
            extra.insert("thread".into(), json!(thread));
            let run = body["expectedRun"].as_str();
            let answer = match repeats::answer(shared, queue, thread, &item, run).await {
                // Queued by a version that did not mark its messages.
                None => match repeats::status_of(shared, thread, &item).as_deref() {
                    None => return false,
                    Some("waiting") => Err("delivery_unknown"),
                    Some(_) => Ok("dispatched"),
                },
                Some(answer) => answer,
            };
            // Otherwise the runtime may or may not have taken a message handed to a running turn.
            if let Ok(disposition) = answer {
                if disposition == "applied" {
                    extra.insert("run".into(), json!(run));
                }
                session.send_accepted(shared, sender, id, disposition, extra);
                return true;
            }
        }
        "task_spawn" => {
            let task = body["taskId"].as_str().map_or_else(|| repeats::task_id(&sender.device, id), str::to_owned);
            let known = shared.current_orchestrator().and_then(|orch| orch.get_task(&task)).filter(|task| {
                // The canonical form of the command is recognized by its handler.
                let is_own = sender.role == DeviceRole::Client || task.source_machine == sender.device;
                is_own && body.get("task").is_none() && body["attemptId"].as_str().is_none_or(|attempt| attempt == task.attempt_id)
            });
            let Some(task) = known else {
                return false;
            };
            extra.insert("task".into(), json!(task));
            session.send_accepted(shared, sender, id, "applied", extra);
            return true;
        }
        // Another machine repeats a command until it has an answer, and its commands can run again.
        _ if sender.role == DeviceRole::Machine => return false,
        _ => {
            if let Some(thread) = body["thread"].as_str() {
                extra.insert("thread".into(), json!(thread));
            }
        }
    }
    extra.insert("outcome".into(), json!("indeterminate"));
    extra.insert("reason".into(), json!("delivery_unknown"));
    session.send_command_result(shared, sender, id, extra);
    true
}

/// Resends results the relay has not confirmed, at the start of a relay session.
pub(crate) fn resend_results(shared: &Arc<EngineShared>, route: DirectRouteTarget) {
    if route == DirectRouteTarget::Remote {
        return result_outbox::start(shared, true);
    }
    match shared.commands.ledger.all_unsent_results(route, Utc::now().timestamp_millis()) {
        Ok(results) => {
            for result in results {
                shared.send_raw_envelope_on(route, result);
            }
        }
        Err(err) => error!(error = %err, "failed to read unsent command results"),
    }
}

/// The relay's answer to a message this machine put in a mailbox.
pub(crate) fn on_mailbox_answer(shared: &Arc<EngineShared>, route: DirectRouteTarget, msg: &Value) {
    let Some(id) = msg["id"].as_str() else {
        return;
    };
    if msg["t"] == "queued" {
        if let Err(err) = shared.commands.ledger.mark_queued(id) {
            error!(error = %err, "failed to save that a command result was sent");
        }
        shared.commands.outbox.took(msg["to"].as_str(), id);
    } else if msg["code"] == "mailbox_full" && route == DirectRouteTarget::Remote {
        let recipient = msg["to"].as_str().map(str::to_owned).or_else(|| shared.commands.ledger.recipient_of(id));
        // Other messages to a full mailbox are repeated by whoever sent them.
        let Some(recipient) = recipient.filter(|_| shared.commands.ledger.is_unsent(id)) else { return };
        shared.commands.outbox.was_full(&recipient, id);
        result_outbox::start(shared, false);
    }
}
