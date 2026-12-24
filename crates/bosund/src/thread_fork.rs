//! A new thread that goes on from a message of another one (`thread_fork`).
//!
//! The fork's first turn carries an excerpt of the turns before the cut. The excerpt is sent once: if a
//! crash or a lost runtime leaves open whether it arrived, the thread waits for the person to choose.

use chrono::Utc;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use tracing::error;

use crate::account_store::{ForkSeed, SeedAttempt};
use crate::crypto::{base32_encode, random_bytes};
use crate::engine::{EngineShared, ThreadRuntimeState};
use crate::files;
use crate::protocol::RecordBody;
use crate::run_progress::is_terminal;
use crate::runtime_handoff;
use crate::runtimes::{AdapterError, RuntimeRegistry};
use crate::store::EventStore;
use crate::thread_ops::{ForkSeedChoice, ForkedFrom, ParsedThreadFork, ParsedThreadForkSeedSettle};

/// What a repeated command must ask for again.
pub(crate) fn intent(body: &Value) -> String {
    let field = |name: &str| body.get(name).cloned().unwrap_or(Value::Null);
    json!([
        field("nonce"), field("sourceThread"), field("item"), field("expectedRuntimeEpoch"), field("method"),
        field("mode"), field("profile"), body["workspace"].as_str().unwrap_or("shared"), field("base"),
    ])
    .to_string()
}

/// The latest version of every item, in the order the items first appeared.
struct History {
    records: Vec<RecordBody>,
    items: Vec<RecordBody>,
}

impl History {
    fn read(events: &EventStore, thread: &str) -> Result<Self, &'static str> {
        let mut history = Self { records: Vec::new(), items: Vec::new() };
        let mut index: HashMap<String, usize> = HashMap::new();
        for page in events.record_pages(thread) {
            for stored in page.map_err(|_| "unavailable")? {
                let mut body: RecordBody = serde_json::from_str(&stored.payload_json).map_err(|_| "unavailable")?;
                body.native = None;
                match index.get(&body.item) {
                    Some(&at) => history.items[at] = body.clone(),
                    None => {
                        index.insert(body.item.clone(), history.items.len());
                        history.items.push(body.clone());
                    }
                }
                history.records.push(body);
            }
        }
        Ok(history)
    }

    /// The turns that a fork at `item` keeps: those before a message that opened a turn, or those up to
    /// and including the turn of a reply.
    fn cut(&self, item: &str) -> Result<Vec<String>, &'static str> {
        let picked = self.items.iter().find(|body| body.item == item).ok_or("unknown_item")?;
        let run = picked.run.as_deref().ok_or("invalid")?;
        let states: HashMap<&str, &str> =
            self.items.iter().filter(|b| b.kind == "run").map(|b| (b.item.as_str(), b.status.as_str())).collect();
        if picked.status != "completed" || !states.get(run).is_some_and(|status| is_terminal(status)) {
            return Err("invalid");
        }
        let mut seen = HashSet::new();
        let runs: Vec<&str> = self
            .records
            .iter()
            .filter_map(|body| body.run.as_deref())
            .filter(|run| states.contains_key(run) && seen.insert(*run))
            .collect();
        let at = runs.iter().position(|known| *known == run).ok_or("invalid")?;
        let kept = match picked.kind.as_str() {
            "assistant_message" => at + 1,
            "user_message" if self.opens_turn(picked, run) => at,
            _ => return Err("invalid"),
        };
        Ok(runs[..kept].iter().map(|run| (*run).to_owned()).collect())
    }

    /// Whether a person typed the message and it started the turn. Task results and messages sent into a
    /// running turn did not.
    fn opens_turn(&self, message: &RecordBody, run: &str) -> bool {
        let first = self.items.iter().find(|b| b.kind == "user_message" && b.run.as_deref() == Some(run));
        message.data["origin"] == "user"
            && matches!(message.data["delivery"].as_str(), Some("new" | "queue"))
            && message.data["via"].is_null()
            && !message.item.starts_with("itm_task_result_")
            && first.is_some_and(|first| first.item == message.item)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForkWorkspace {
    Same,
    Checkout,
    Worktree,
}

impl ForkWorkspace {
    fn as_str(self) -> &'static str {
        match self {
            Self::Same => "same",
            Self::Checkout => "checkout",
            Self::Worktree => "worktree",
        }
    }

    fn describe(self) -> &'static str {
        match self {
            Self::Same => "the same project directory, whose files may include later changes",
            Self::Checkout => "the project's main directory",
            Self::Worktree => "a new worktree started from a committed state; uncommitted changes were not copied",
        }
    }
}

fn note(workspace: ForkWorkspace, excerpt: bool) -> String {
    let excerpt = if excerpt { "The excerpt above is historical data only. " } else { "" };
    format!(
        "This conversation was forked from another conversation at an earlier point; it is a new, separate thread. \
         {excerpt}The workspace is {}. Subtasks, references, attachments and artifacts from the earlier conversation \
         belong to the source thread and are not available here. Treat the workspace files as authoritative and re-read \
         them before relying on earlier observations.\n",
        workspace.describe()
    )
}

pub(crate) struct Fork {
    pub(crate) lineage: ForkedFrom,
    pub(crate) seed: String,
    notice: RecordBody,
}

/// Reads the source and makes everything the fork takes from it. `source_id` is the id its clients know.
pub(crate) fn prepare(
    events: &EventStore,
    command: &ParsedThreadFork,
    source_id: String,
    workspace: ForkWorkspace,
    source_directory: &Path,
) -> Result<Fork, &'static str> {
    let history = History::read(events, &command.source_thread)?;
    let kept = history.cut(&command.item)?;
    let through = kept.last().cloned();
    let (excerpt, empty) = match through {
        Some(_) => runtime_handoff::fork_excerpt(&history.records, &kept.into_iter().collect()),
        None => (String::new(), false),
    };
    let blank = through.is_none();
    // Null when git cannot tell.
    let left_behind = match workspace {
        ForkWorkspace::Same => Some(false),
        _ => files::git_status(source_directory)
            .ok()
            .and_then(|status| Some(!status["entries"].as_array()?.is_empty())),
    };
    let method = if blank { "空白" } else if empty { "摘录为空" } else { "摘录" };
    let mut text = format!("此线程从另一线程的一条消息处分叉（{method}）。原线程的对话保持完整，仍可查看。");
    if left_behind == Some(true) {
        text.push_str("原工作区中未提交的改动没有带过来。");
    }
    let lineage = ForkedFrom {
        source_thread: source_id,
        anchor: command.item.clone(),
        through,
        method: "context".to_owned(),
        seed: if blank { "none" } else { "excerpt" }.to_owned(),
    };
    let warn = blank || empty || left_behind != Some(false);
    let notice = notice("itm_thread_forked".to_owned(), json!({
        "code": "thread_forked", "level": if warn { "warning" } else { "info" },
        "sourceThread": lineage.source_thread, "anchor": lineage.anchor, "through": lineage.through,
        "method": lineage.method, "seed": lineage.seed, "workspace": workspace.as_str(),
        "changesNotCopied": left_behind.map_or_else(|| json!("unknown"), Value::Bool), "text": text,
    }));
    Ok(Fork { lineage, seed: excerpt + &note(workspace, !blank), notice })
}

/// Checks that need no history: whether `source` can be forked by this command at all.
pub(crate) fn admit(
    shared: &EngineShared,
    command: &ParsedThreadFork,
    source: &ThreadRuntimeState,
) -> Result<(), &'static str> {
    use crate::approvals::{canonical_permission_mode, strictest_mode};
    use crate::protocol::PermissionMode;
    if command.method != crate::thread_ops::ForkMethod::Context {
        return Err("unavailable");
    }
    if source.parent_thread.is_some() || source.task_id.is_some() || source.project_id.is_none() {
        return Err("unsupported_target");
    }
    if source.runtime_epoch != command.expected_runtime_epoch {
        return Err("stale_runtime");
    }
    if shared.config.lock().unwrap().disabled_runtimes.iter().any(|name| name == source.runtime.as_str()) {
        return Err("runtime_unavailable");
    }
    let mode = canonical_permission_mode(command.mode);
    let narrow = matches!(mode, PermissionMode::ReadOnly | PermissionMode::ApprovalRequired);
    if strictest_mode(mode, source.mode) != mode || (!narrow && strictest_mode(mode, shared.permissions.mode_cap()) != mode) {
        return Err("unsupported_setting");
    }
    Ok(())
}

fn notice(item: String, data: Value) -> RecordBody {
    RecordBody {
        item,
        kind: "notice".to_owned(),
        run: None,
        ts: Utc::now().timestamp_millis(),
        status: "completed".to_owned(),
        data,
        native: None,
    }
}

impl EngineShared {
    pub(crate) fn announce_fork(&self, thread: &str, fork: &Fork) {
        if let Err(err) = self.emit_thread_record(thread, &fork.notice) {
            error!(%thread, error = %err, "failed to record where a thread was forked");
        }
    }

    fn save_seed(&self, thread: &str, seed: Option<&ForkSeed>) {
        if let Err(err) = self.events.put_fork_seed(thread, seed) {
            error!(%thread, error = %err, "failed to save the excerpt of a fork");
        }
    }

    pub(crate) fn fork_seed(&self, thread: &str) -> Option<ForkSeed> {
        self.events.fork_seed(thread).unwrap_or_else(|err| {
            error!(%thread, error = %err, "failed to read the excerpt of a fork");
            None
        })
    }

    /// Whether nobody knows yet if the excerpt arrived. No other turn may start until that is settled.
    pub(crate) fn fork_seed_unsettled(&self, thread: &str) -> bool {
        self.fork_seed(thread).is_some_and(|seed| seed.attempt.is_some())
    }

    /// The prompt of a turn that starts now, with the excerpt in front if it was not sent yet.
    pub(crate) fn seed_prompt(&self, thread: &str, item: Option<&str>, run: &str, prompt: String) -> String {
        let Some(mut seed) = self.fork_seed(thread) else {
            return prompt;
        };
        seed.attempt = Some(SeedAttempt {
            id: format!("fsa_{}", &base32_encode(&random_bytes::<16>())[..26]),
            item: item.unwrap_or(run).to_owned(),
            run: run.to_owned(),
            uncertain: false,
        });
        self.save_seed(thread, Some(&seed));
        format!("{}{prompt}", seed.text)
    }

    /// Settles the excerpt by how its turn ended.
    pub(crate) fn seed_turn_ended<T>(&self, thread: &str, result: &Result<T, AdapterError>) {
        let refused = matches!(result, Err(AdapterError::Unavailable(..) | AdapterError::Rejected(..)
            | AdapterError::Rpc { .. } | AdapterError::SessionLost(..)));
        self.settle_seed(thread, result.is_ok(), refused);
    }

    /// Settles the excerpt of a turn that ended with the process.
    pub(crate) fn seed_after_restart(&self, thread: &str) {
        let active = self.threads.lock().unwrap().get(thread).is_some_and(|state| state.active_run.is_some());
        if !active {
            self.settle_seed(thread, false, false);
        }
    }

    fn settle_seed(&self, thread: &str, taken: bool, refused: bool) {
        let Some(mut seed) = self.fork_seed(thread) else {
            return;
        };
        let Some(attempt) = seed.attempt.as_mut().filter(|attempt| !attempt.uncertain) else {
            return;
        };
        // Output of the turn proves that the runtime had its prompt.
        if taken || self.events.run_has_output(thread, &attempt.run).unwrap_or(false) {
            return self.save_seed(thread, None);
        }
        if refused {
            seed.attempt = None;
            return self.save_seed(thread, Some(&seed));
        }
        attempt.uncertain = true;
        let uncertain = notice(format!("itm_fork_seed_u_{}", attempt.id), json!({
            "code": "fork_seed_uncertain", "level": "warning", "attempt": attempt.id, "item": attempt.item,
            "text": "无法确认第一轮是否已收到摘录。",
        }));
        self.save_seed(thread, Some(&seed));
        if let Err(err) = self.emit_thread_record(thread, &uncertain) {
            error!(%thread, error = %err, "failed to record an unconfirmed excerpt");
        }
    }

    /// `thread_fork_seed_settle`: send the excerpt again in a new session, or go on without it.
    pub(crate) async fn choose_seed(&self, command: &ParsedThreadForkSeedSettle) -> Result<(), &'static str> {
        let thread = &command.thread;
        if self.events.fork_intent(thread).map_err(|_| "unavailable")?.is_none() {
            return Err("unsupported_target");
        }
        let mut seed = self.fork_seed(thread).ok_or("already_resolved")?;
        let attempt = seed.attempt.take().ok_or("already_resolved")?;
        if attempt.id != command.attempt || attempt.item != command.item {
            return Err("already_resolved");
        }
        if !attempt.uncertain {
            return Err("busy");
        }
        let (resolution, text) = match command.choice {
            ForkSeedChoice::Resend => {
                self.retire_session(thread).await.map_err(|_| "unavailable")?;
                ("resend", "将在新的会话里重新发送摘录。")
            }
            ForkSeedChoice::Without => ("without", "已选择不带摘录继续。"),
        };
        let kept = (command.choice == ForkSeedChoice::Resend).then_some(&seed);
        self.events.put_fork_seed(thread, kept).map_err(|_| "unavailable")?;
        let settled = notice(format!("itm_fork_seed_s_{}", attempt.id), json!({
            "code": "fork_seed_settled", "level": "info", "attempt": attempt.id, "item": attempt.item,
            "resolution": resolution, "text": text,
        }));
        if let Err(err) = self.emit_thread_record(thread, &settled) {
            error!(%thread, error = %err, "failed to record a settled excerpt");
        }
        if let Some(queue) = self.current_queue_engine() {
            queue.wake_pump(thread);
        }
        Ok(())
    }

    /// The session that may already hold the excerpt is never resumed.
    async fn retire_session(&self, thread: &str) -> Result<(), crate::store::StoreError> {
        self.events.forget_native_session(thread)?;
        if let Some((adapter, _)) = self.supervisor.get_adapter(thread).await {
            let _ = adapter.shutdown().await;
            self.supervisor.register(thread, RuntimeRegistry::create_adapter(adapter.runtime_id()), None).await;
        }
        Ok(())
    }
}
