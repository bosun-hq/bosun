//! One ACP process: its requests, its reports, and the answers Bosun gives it.

use super::dialect::Dialect;
use super::integrity::{is_known_edit, Breach, GrantIntegrity};
use super::silence::Silence;
use super::*;
use crate::runtimes::agy::drawn::Drawn;
use crate::runtimes::agy::questions::{self, Questions};
use crate::approvals::{NATIVE_DECLINE_FEEDBACK, PermissionRule, RuleEffect};
use crate::engine::late_tools::Finish;
use crate::native_children::NativeChildren;
use crate::runtimes::agent_group::AgentGroupGuard;
use crate::runtimes::codex::{codex_approval_outcome as approval_outcome, read_json_line};
use std::collections::HashSet;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

const OPEN_LIMIT: Duration = Duration::from_secs(30);
const MODE_LIMIT: Duration = Duration::from_secs(5);
/// Time for the CLI to exit by itself once its input is closed.
const EXIT_LIMIT: Duration = Duration::from_secs(2);

pub(in crate::runtimes) type Reply = Result<Value, AdapterError>;

#[derive(Default)]
pub(in crate::runtimes) struct AcpHooks {
    pub interaction_ctx: Option<RuntimeInteractionCtx>,
    pub extras: RuntimeSessionExtras,
    pub mode_override: Option<PermissionMode>,
    pub attachments: Vec<PathBuf>,
    pub children: Option<Arc<NativeChildren>>,
    pub level_notes: Option<crate::runtimes::LevelNotes>,
}

/// What the CLI last said about its own settings.
#[derive(Default, Clone)]
pub(in crate::runtimes) struct Native {
    pub mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// The ID of the option that carries the thought level.
    level: Option<String>,
}

impl Native {
    /// Every report carries all options, so a model without a thought level has none.
    fn observe(&mut self, options: &Value) {
        if !options.is_array() {
            return;
        }
        if let Some(model) = option_value(options, "model") {
            self.model = Some(model.to_owned());
        }
        let level = option(options, "thought_level");
        self.level = level.and_then(|option| option["id"].as_str()).map(str::to_owned);
        self.effort = option_value(options, "thought_level").map(str::to_owned);
    }
}

fn option<'a>(options: &'a Value, id: &str) -> Option<&'a Value> {
    let options = options.as_array()?;
    options.iter().find(|o| o["id"] == id).or_else(|| options.iter().find(|o| o["category"] == id))
}

fn option_value<'a>(options: &'a Value, id: &str) -> Option<&'a str> {
    option(options, id)?["currentValue"].as_str().filter(|s| !s.is_empty())
}

/// Whether an option is set to `value` and offers it, in a flat or a grouped list.
fn is_set(options: &Value, id: &str, value: &str) -> bool {
    let offers = |list: &Value| list.as_array().is_some_and(|list| list.iter().any(|o| o["value"] == value));
    option(options, id).is_some_and(|option| {
        let groups = option["options"].as_array().into_iter().flatten();
        option["currentValue"] == value
            && (offers(&option["options"]) || groups.into_iter().any(|group| offers(&group["options"])))
    })
}

/// Why Bosun ended the turn itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::runtimes) enum Halt {
    Rules,
    Drift,
    Breach,
    /// Another thread found a breach of this version.
    Quarantine,
}

impl Halt {
    fn notice(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Halt::Rules => (
                "rules_changed",
                "rules_changed",
                "{name} stopped because a Bosun approval rule now applies; actions already taken cannot be undone",
            ),
            Halt::Drift => (
                "mode_changed",
                "mode_changed",
                "{name} left its approval mode; Bosun stopped the turn and granted nothing further",
            ),
            Halt::Quarantine => (
                "quarantined",
                "quarantined",
                "This {name} version was stopped on this writer because it reported an action that did not match Bosun's answer to its request.",
            ),
            Halt::Breach => (
                "quarantined",
                "unmediated_action",
                "{name} reported an approved action changed, an action that asked complete without Bosun's approval, or a refused action still running when its turn's result arrived. It may already have taken effect, with others before it; this version is stopped on this writer.",
            ),
        }
    }
}

enum Card {
    Approval(String),
    /// With the ID of the CLI's own request.
    Question(String, Value),
}

pub(in crate::runtimes) struct Link {
    d: &'static Dialect,
    thread_id: String,
    cwd: PathBuf,
    runtime_gen: String,
    hooks: Arc<StdMutex<AcpHooks>>,
    /// Wakes the running turn after a stop.
    signal: Arc<Notify>,
    stdin: Mutex<Option<ChildStdin>>,
    pending: StdMutex<HashMap<u64, oneshot::Sender<Reply>>>,
    next_id: AtomicU64,
    prompt_id: AtomicU64,
    /// Messages that show that the CLI works on the prompt.
    receipts: AtomicU64,
    /// The session a `session/resume` in flight asks for.
    resuming: StdMutex<Option<String>>,
    /// The request that opens the session.
    open_id: AtomicU64,
    /// Whether the CLI takes images in a prompt.
    pub images: AtomicBool,
    alive: AtomicBool,
    /// A turn runs and may still be granted something.
    accepting: AtomicBool,
    configuring: AtomicBool,
    events: StdMutex<Option<mpsc::UnboundedSender<TurnEvent>>>,
    /// The message the last chunk belonged to, by its kind and ID.
    speaking: StdMutex<Option<(String, String)>>,
    /// Hashes of the pictures this turn has shown.
    pictures: StdMutex<HashSet<Vec<u8>>>,
    drawn: StdMutex<Drawn>,
    tools: StdMutex<HashMap<String, Value>>,
    started: StdMutex<HashSet<String>>,
    /// Calls that were still running when their turn ended, as last reported.
    late: StdMutex<HashMap<String, Value>>,
    /// Calls that ended, or that nothing is shown of any more.
    closed: StdMutex<HashSet<String>>,
    /// The calls that were refused, each with the changes it asked for.
    refused: StdMutex<HashMap<String, Option<Value>>>,
    /// An action was declined and the CLI has said nothing since.
    unanswered_decline: AtomicBool,
    /// Files an edit names that did not exist when it was first reported.
    absent: StdMutex<HashMap<String, HashSet<PathBuf>>>,
    /// Whether this version's questions become cards. Otherwise they are rejected.
    relaying: bool,
    questions: StdMutex<Questions>,
    /// Question cards whose request the CLI took back.
    withdrawn: StdMutex<HashSet<String>>,
    /// Whether this turn already told that an action ran without a request.
    told_unasked: AtomicBool,
    silence: StdMutex<Silence>,
    tool_changed: Notify,
    integrity: StdMutex<GrantIntegrity>,
    pub native: StdMutex<Native>,
    windows: StdMutex<HashMap<String, u64>>,
    /// What this turn reported about its tokens.
    reported: StdMutex<HashSet<String>>,
    /// The CLI repeats the conversation that it continues.
    repeating: AtomicBool,
    mode_changed: Notify,
    /// The mode Bosun put the session into. Any other one the CLI reports is a change nobody asked for.
    pinned: StdMutex<&'static str>,
    /// Whether the session offers the CLI's own review. That depends on the account.
    offers_review: AtomicBool,
    pub session: StdMutex<Option<String>>,
    pub version: StdMutex<Option<String>>,
    halt: StdMutex<Option<Halt>>,
    cards: StdMutex<Vec<Card>>,
    answers: StdMutex<Vec<JoinHandle<()>>>,
}

fn guard<T>(mutex: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Link {
    pub(in crate::runtimes) fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub(in crate::runtimes) fn receipts(&self) -> u64 {
        self.receipts.load(Ordering::SeqCst)
    }

    fn received(&self) {
        self.receipts.fetch_add(1, Ordering::SeqCst);
    }

    pub(in crate::runtimes) fn halted(&self) -> Option<Halt> {
        *guard(&self.halt)
    }

    async fn write(&self, payload: &Value) -> bool {
        let mut stdin = self.stdin.lock().await;
        let Some(stdin) = stdin.as_mut() else { return false };
        stdin.write_all(format!("{payload}\n").as_bytes()).await.is_ok() && stdin.flush().await.is_ok()
    }

    async fn notify(&self, method: &str, params: Value) {
        self.write(&json!({ "jsonrpc": "2.0", "method": method, "params": params })).await;
    }

    pub(in crate::runtimes) async fn cancel_turn(&self) {
        let session = guard(&self.session).clone();
        if let Some(session) = session {
            self.notify("session/cancel", json!({ "sessionId": session })).await;
        }
    }

    pub(in crate::runtimes) async fn send(&self, method: &str, params: Value) -> Result<oneshot::Receiver<Reply>, AdapterError> {
        if !self.is_alive() {
            return Err(outcome::gone(self.d));
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        if method == "session/prompt" {
            self.prompt_id.store(id, Ordering::SeqCst);
        } else if matches!(method, "session/new" | "session/resume" | "session/load") {
            *guard(&self.resuming) = params["sessionId"].as_str().map(str::to_owned);
            self.open_id.store(id, Ordering::SeqCst);
            self.repeating.store(method == "session/load", Ordering::SeqCst);
        }
        let (tx, rx) = oneshot::channel();
        guard(&self.pending).insert(id, tx);
        let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        // The reader empties `pending` when the process ends, so check again after the insert.
        if !self.write(&request).await || !self.is_alive() {
            guard(&self.pending).remove(&id);
            return Err(outcome::gone(self.d));
        }
        Ok(rx)
    }

    pub(in crate::runtimes) async fn request(&self, method: &str, params: Value) -> Reply {
        let answer = async { self.send(method, params).await?.await.unwrap_or_else(|_| Err(outcome::gone(self.d))) };
        match tokio::time::timeout(OPEN_LIMIT, answer).await {
            Ok(reply) => reply,
            Err(_) => Err(outcome::failed(
                self.d,
                crate::thread_ops::FailureClass::TransportError,
                true,
                format!("{} did not answer {method} in time", self.d.name()),
            )),
        }
    }

    /// Sets one option and checks what the CLI then reports.
    pub(in crate::runtimes) async fn configure(&self, id: &str, value: &str, what: &str) -> Result<(), AdapterError> {
        let session = guard(&self.session).clone();
        let params = json!({ "sessionId": session, "configId": id, "value": value });
        self.configuring.store(true, Ordering::SeqCst);
        let reply = self.request("session/set_config_option", params).await;
        self.configuring.store(false, Ordering::SeqCst);
        let reply = reply.map_err(|e| outcome::configuration(self.d, Some(e), what))?;
        let options = &reply["configOptions"];
        guard(&self.native).observe(options);
        self.note_levels(options);
        if let Some(mode) = option_value(options, "mode") {
            self.mode_reported(mode).await;
        }
        if is_set(options, id, value) { Ok(()) } else { Err(outcome::configuration(self.d, None, what)) }
    }

    pub(in crate::runtimes) fn level_option(&self) -> String {
        guard(&self.native).level.clone().unwrap_or_else(|| "thought_level".to_owned())
    }

    /// The context window of a model, from the list that came with the session.
    pub(in crate::runtimes) fn window_of(&self, model: Option<&str>) -> Option<u64> {
        guard(&self.windows).get(model?).copied()
    }

    /// The environment that the process was started with.
    pub(in crate::runtimes) fn env(&self) -> HashMap<String, String> {
        (self.d.env)(&guard(&self.hooks).extras.extra_env)
    }

    fn note_levels(&self, options: &Value) {
        let Some((model, levels)) = crate::runtimes::catalog::levels_of_current_model(options) else { return };
        let notes = guard(&self.hooks).level_notes.clone();
        let version = guard(&self.version).clone();
        if let (Some(notes), Some(version)) = (notes, version) {
            notes(&version, &model, &levels);
        }
    }

    /// Puts the CLI into the mode that fits the thread's: its own review in automatic mode, where the session
    /// offers one, and otherwise the mode in which it asks. A session can come back in another one, or in one
    /// the CLI does not name.
    pub(in crate::runtimes) async fn pin_mode(&self) -> Result<(), AdapterError> {
        let Some(modes) = &self.d.modes else { return Ok(()) };
        if let Some(reviews) = modes.reviews.filter(|_| self.wants_review()) {
            if self.set_mode(reviews).await? {
                return Ok(());
            }
            warn!(runtime = self.d.id.as_str(), "the CLI offered its own review and did not turn it on");
            self.offers_review.store(false, Ordering::SeqCst);
        }
        if self.set_mode(modes.asks).await? { Ok(()) } else { Err(outcome::permission(self.d, outcome::MODE)) }
    }

    fn wants_review(&self) -> bool {
        self.offers_review.load(Ordering::SeqCst)
            && guard(&self.hooks).interaction_ctx.as_ref().is_some_and(|ctx| self.is_automatic(ctx))
    }

    /// Whether the thread's mode has changed since the CLI's was set.
    pub(in crate::runtimes) fn needs_other_mode(&self) -> bool {
        self.d.modes.as_ref().is_some_and(|modes| {
            *guard(&self.pinned) != modes.reviews.filter(|_| self.wants_review()).unwrap_or(modes.asks)
        })
    }

    /// Whether the CLI confirmed the mode.
    async fn set_mode(&self, mode: &'static str) -> Result<bool, AdapterError> {
        *guard(&self.pinned) = mode;
        if self.in_native_mode() {
            return Ok(true);
        }
        let session = guard(&self.session).clone();
        self.configuring.store(true, Ordering::SeqCst);
        let set = self.request("session/set_mode", json!({ "sessionId": session, "modeId": mode })).await;
        let confirmed = tokio::time::timeout(MODE_LIMIT, async {
            loop {
                let changed = self.mode_changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                if self.in_native_mode() {
                    break;
                }
                changed.await;
            }
        });
        let confirmed = set.is_ok() && confirmed.await.is_ok();
        self.configuring.store(false, Ordering::SeqCst);
        match set {
            Err(error @ AdapterError::Rpc { code: Some(-32000), .. }) => Err(outcome::classify(self.d, error, false)),
            _ => Ok(confirmed),
        }
    }

    /// Whether the CLI is in the mode Bosun put it into.
    pub(in crate::runtimes) fn in_native_mode(&self) -> bool {
        self.d.modes.is_none() || guard(&self.native).mode.as_deref() == Some(*guard(&self.pinned))
    }

    pub(in crate::runtimes) fn data_dir(&self) -> Option<PathBuf> {
        let hooks = guard(&self.hooks);
        hooks.interaction_ctx.as_ref()?.permissions.path().parent().map(Path::to_path_buf)
    }

    /// The CLI doesn't ask for every action, so it can't run where a rule asks or denies.
    pub(in crate::runtimes) fn rules_apply(&self) -> bool {
        !self.restrictive_rules().is_empty()
    }

    pub(in crate::runtimes) fn restrictive_rules(&self) -> Vec<PermissionRule> {
        let hooks = guard(&self.hooks);
        hooks.interaction_ctx.as_ref().map_or_else(Vec::new, |ctx| ctx.permissions.restrictive_rules(&self.policy_scope(ctx)))
    }

    /// Why the CLI may not go on, although it did nothing wrong here.
    pub(in crate::runtimes) fn fence(&self) -> Option<Halt> {
        let version = guard(&self.version).clone();
        if self.data_dir().zip(version).is_some_and(|(dir, version)| quarantine::stopped(self.d, &dir, &version)) {
            return Some(Halt::Quarantine);
        }
        self.rules_apply().then_some(Halt::Rules)
    }

    fn is_automatic(&self, ctx: &RuntimeInteractionCtx) -> bool {
        let mode = ctx.permissions.thread_mode(&self.thread_id).unwrap_or(ctx.mode);
        PermissionMode::AutoEdit.within_cap(PermissionMode::strictest(mode, ctx.permissions.mode_cap()))
    }

    /// The CLI's own review decides in this session.
    fn is_reviewed(&self) -> bool {
        self.d.modes.as_ref().is_some_and(|modes| modes.reviews == Some(*guard(&self.pinned)))
    }

    /// Whether Bosun answers a request for the person, by the rules of automatic mode. Without `auto_edit` every
    /// request gets a card, and so does what the CLI's own review left open.
    fn runs_by_mode(&self, ctx: &RuntimeInteractionCtx, action: &ApprovalPolicyAction) -> bool {
        self.is_automatic(ctx)
            && !self.is_reviewed()
            && ctx.permissions.evaluate(PermissionMode::AutoEdit, action, &self.policy_scope(ctx)) == RuleEffect::Allow
    }

    fn policy_scope(&self, ctx: &RuntimeInteractionCtx) -> PolicyEvalContext {
        PolicyEvalContext {
            project: ctx.project_id.clone(),
            thread: Some(self.thread_id.clone()),
            runtime_gen: Some(self.runtime_gen.clone()),
        }
    }

    // ── one turn ────────────────────────────────────────────────────────────

    pub(in crate::runtimes) fn turn_begins(&self, events: mpsc::UnboundedSender<TurnEvent>) {
        *guard(&self.events) = Some(events);
        *guard(&self.speaking) = None;
        guard(&self.pictures).clear();
        guard(&self.reported).clear();
        let home = guard(&self.hooks).extras.extra_env.get("HOME").map_or_else(user_home, PathBuf::from);
        let session = guard(&self.session).clone().unwrap_or_default();
        *guard(&self.drawn) = if self.d.is_agy { Drawn::begin(&home, &session) } else { Drawn::default() };
        guard(&self.halt).take_if(|halt| *halt == Halt::Rules);
        guard(&self.integrity).window_started();
        self.told_unasked.store(false, Ordering::SeqCst);
        guard(&self.silence).heard();
        self.accepting.store(true, Ordering::SeqCst);
    }

    /// Hashes of the files that the person sent with the message. They are no answer.
    pub(in crate::runtimes) fn given(&self, files: Vec<Vec<u8>>) {
        guard(&self.pictures).extend(files);
    }

    /// Answers everything still open, checks the turn's refusals and closes its event stream.
    pub(in crate::runtimes) async fn turn_ends(&self, reason: &str, resulted: bool) {
        self.close_cards(reason);
        let answers = std::mem::take(&mut *guard(&self.answers));
        for answer in answers {
            let abort = answer.abort_handle();
            if tokio::time::timeout(EXIT_LIMIT, answer).await.is_err() {
                abort.abort();
            }
        }
        let breach = guard(&self.integrity).window_ended(resulted && self.halted().is_none());
        if let Some(breach) = breach {
            self.breached(&breach).await;
        }
        let mut tools = std::mem::take(&mut *guard(&self.tools));
        let events = guard(&self.questions).present(&self.thread_id, &tools);
        for event in events {
            self.emit(event);
        }
        let children = self.children().filter(|_| self.is_alive());
        let started = std::mem::take(&mut *guard(&self.started));
        for call in started {
            match tools.remove(&call).filter(|_| children.as_ref().is_some_and(|c| c.expect_tool(&call))) {
                Some(state) => drop(guard(&self.late).insert(call, state)),
                None => drop(guard(&self.closed).insert(call)),
            }
        }
        let drawn = std::mem::take(&mut *guard(&self.drawn));
        let known = guard(&self.pictures).clone();
        for (call_id, images) in drawn.collect(&known).await {
            self.emit(TurnEvent::ToolCallPictures { call_id, images });
        }
        *guard(&self.events) = None;
    }

    /// Stops granting and cancels every open card. Its runtime request is then answered.
    pub(in crate::runtimes) fn close_cards(&self, reason: &str) {
        self.accepting.store(false, Ordering::SeqCst);
        let Some(ctx) = guard(&self.hooks).interaction_ctx.clone() else { return };
        let cards = std::mem::take(&mut *guard(&self.cards));
        for card in cards {
            match card {
                Card::Approval(id) => ctx.broker.cancel_approval(&self.thread_id, &id, reason),
                Card::Question(id, _) => ctx.broker.cancel_question(&self.thread_id, &id),
            }
        }
    }

    fn tell_unavailable_question(&self) {
        self.tell("question_unavailable", "A question from {name} could not be shown; Bosun did not answer it for you");
    }

    fn open_card(&self, card: Card) {
        guard(&self.cards).push(card);
        // The turn may have ended while the card was being made.
        if !self.accepting.load(Ordering::SeqCst) {
            self.close_cards("run_ended");
        }
    }

    pub(in crate::runtimes) async fn stop(&self, halt: Halt) {
        {
            let mut halted = guard(&self.halt);
            if halted.is_some_and(|earlier| earlier == halt || halt != Halt::Breach) {
                return;
            }
            *halted = Some(halt);
        }
        // First, since a CLI that stopped reading holds up what follows.
        self.signal.notify_one();
        self.cancel_turn().await;
        let (reason, code, text) = halt.notice();
        self.close_cards(reason);
        self.tell(code, text);
    }

    async fn breached(&self, breach: &Breach) {
        warn!(runtime = self.d.id.as_str(), name = %breach.name, kind = %breach.kind, "the CLI reported an action that did not match its grant");
        if let (Some(dir), Some(version)) = (self.data_dir(), guard(&self.version).clone()) {
            quarantine::stop(self.d, &dir, &version, breach);
        }
        self.stop(Halt::Breach).await;
    }

    fn emit(&self, event: TurnEvent) {
        if let Some(events) = guard(&self.events).as_ref() {
            let _ = events.send(event);
        }
    }

    fn children(&self) -> Option<Arc<NativeChildren>> {
        guard(&self.hooks).children.clone()
    }

    /// A notice of this CLI's own, in which `{name}` stands for its name.
    fn tell(&self, notice: &str, text: &str) {
        self.warn(&self.d.code(notice), &self.d.say(text));
    }

    fn warn(&self, code: &str, text: &str) {
        if guard(&self.events).is_some() {
            self.emit(TurnEvent::Notice { level: "warning".into(), code: code.into(), text: text.into() });
        } else if let Some(children) = self.children() {
            children.warn(code, text);
        }
    }

    /// The CLI can end a turn without a word after its action was declined.
    pub(in crate::runtimes) fn tell_ended_by_decline(&self) {
        self.tell("ended_declined", "The action was declined, so it did not run. {name} then ended the turn without a reply");
    }

    pub(in crate::runtimes) fn take_unanswered_decline(&self) -> bool {
        self.unanswered_decline.swap(false, Ordering::SeqCst)
    }

    /// Tells the person once per silence that the turn may be stuck, and returns when to look again.
    pub(in crate::runtimes) fn watch_silence(&self) -> tokio::time::Instant {
        let asking = guard(&self.answers).iter().any(|answer| !answer.is_finished());
        let working = guard(&self.tools).values().any(|call| ended(call).is_none());
        let waits = asking || !self.accepting.load(Ordering::SeqCst);
        let (silent, next) = guard(&self.silence).look(waits, working);
        if let Some(minutes) = silent {
            self.tell(
                "silent",
                &format!("{{name}} has reported nothing for {minutes} minutes. It may still be working; if the turn is stuck, you can stop it"),
            );
        }
        next
    }

    // ── what the CLI writes ─────────────────────────────────────────────────

    async fn receive(self: &Arc<Self>, mut frame: Value) {
        self.translate(&mut frame);
        if frame["jsonrpc"] != "2.0" {
            debug!("ignoring a message of an ACP CLI that is not JSON-RPC 2.0");
            return;
        }
        let Some(method) = frame["method"].as_str() else {
            self.response(frame);
            return;
        };
        let params = &frame["params"];
        let own = self.is_own(params);
        if own {
            guard(&self.silence).heard();
        }
        // An ID of null still asks for an answer.
        let id = frame.get("id").cloned();
        match (method, id) {
            ("session/update", _) if own && self.repeats(&params["update"]) => {}
            ("session/update", _) if own && params["update"].is_object() => self.update(&params["update"]).await,
            ("session/request_permission", Some(id)) => self.permission(id, params).await,
            ("elicitation/create", Some(id)) if self.relaying => self.question(id, params).await,
            ("$/cancel_request", _) => self.withdraw_question(&params["requestId"]),
            (method, Some(id)) if method.to_ascii_lowercase().contains("elicit") => {
                let running = own && self.accepting.load(Ordering::SeqCst);
                if running && method == "elicitation/create" {
                    if self.d.is_agy {
                        guard(&self.questions).noticed(params["toolCallId"].as_str(), questions::UNAVAILABLE);
                    }
                    self.tell_unavailable_question();
                } else if running {
                    self.warn("native_secret_unsupported", &self.d.say("{name} requested unsupported input through ACP"));
                }
                self.reject(&id, -32601, "Elicitation is unsupported").await;
            }
            (_, Some(id)) => self.reject(&id, -32601, "Unsupported ACP request").await,
            _ => {}
        }
    }

    /// Writes what the CLI says in its own way as the driver reads it.
    fn translate(&self, frame: &mut Value) {
        let Some(method) = frame["method"].as_str() else { return };
        let (call, is_call) = match method {
            "session/update" => {
                let update = &mut frame["params"]["update"];
                let is_call = matches!(update["sessionUpdate"].as_str(), Some("tool_call" | "tool_call_update"));
                (update, is_call)
            }
            "session/request_permission" => (&mut frame["params"]["toolCall"], true),
            _ => return,
        };
        if !call.is_object() {
            return;
        }
        if !is_call {
            self.report(call);
            return;
        }
        let id = call["toolCallId"].as_str().unwrap_or("").to_owned();
        let known = guard(&self.tools).get(&id).cloned().or_else(|| guard(&self.late).get(&id).cloned());
        (self.d.tool)(call, known.as_ref(), &self.cwd);
        if self.d.empty_means_new {
            let absent = guard(&self.absent).get(&id).cloned().unwrap_or_default();
            for block in call["content"].as_array_mut().into_iter().flatten() {
                let new = block["path"].as_str().map(Path::new)
                    .is_some_and(|path| absent.contains(path) || path.symlink_metadata().is_err());
                if new && block["oldText"] == "" {
                    block["oldText"] = Value::Null;
                }
            }
        }
    }

    /// Runs for every report, and for the result of a prompt.
    pub(in crate::runtimes) fn report(&self, report: &mut Value) -> super::dialect::ResultExtras {
        (self.d.report)(report, &mut guard(&self.reported))
    }

    fn repeats(&self, update: &Value) -> bool {
        self.repeating.load(Ordering::SeqCst)
            && !matches!(update["sessionUpdate"].as_str(), Some("current_mode_update" | "config_option_update"))
    }

    /// Whether a message names this process's session. While `session/resume` runs it is the one asked for;
    /// a new session has no ID before its answer.
    fn is_own(&self, params: &Value) -> bool {
        let Some(named) = params["sessionId"].as_str().filter(|id| !id.is_empty()) else { return false };
        match guard(&self.session).as_deref() {
            Some(own) => own == named,
            None => guard(&self.resuming).as_deref() == Some(named),
        }
    }

    async fn reject(&self, id: &Value, code: i64, message: &str) {
        self.write(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })).await;
    }

    fn response(&self, mut frame: Value) {
        let Some(id) = frame["id"].as_u64() else { return };
        let Some(waiter) = guard(&self.pending).remove(&id) else { return };
        let error = &frame["error"];
        if error.is_null() {
            if id == self.open_id.load(Ordering::SeqCst) {
                self.repeating.store(false, Ordering::SeqCst);
                self.opened(&frame["result"]);
            }
            if id == self.prompt_id.load(Ordering::SeqCst) {
                self.accepting.store(false, Ordering::SeqCst);
                guard(&self.integrity).window_result();
            }
            let _ = waiter.send(Ok(frame["result"].take()));
            return;
        }
        let _ = waiter.send(Err(AdapterError::Rpc {
            runtime: self.d.id,
            code: error["code"].as_i64(),
            message: error["message"].as_str().unwrap_or("ACP error").to_owned(),
            data: error["data"].clone(),
        }));
    }

    /// Runs before any later line is read, so a mode change after the answer is seen as one.
    fn opened(&self, result: &Value) {
        let session = guard(&self.resuming).take().or_else(|| result["sessionId"].as_str().map(str::to_owned));
        let options = &result["configOptions"];
        let mode = result.pointer("/modes/currentModeId").and_then(Value::as_str);
        let models = result.pointer("/models/availableModels").and_then(Value::as_array).into_iter().flatten();
        guard(&self.windows).extend(models.filter_map(|model| {
            Some((model["modelId"].as_str()?.to_owned(), model["_meta"]["totalContextTokens"].as_u64()?))
        }));
        let mut native = guard(&self.native);
        native.observe(options);
        self.note_levels(options);
        let reviews = self.d.modes.as_ref().and_then(|modes| modes.reviews);
        let offered = result.pointer("/modes/availableModes").and_then(Value::as_array);
        self.offers_review.store(
            offered.is_some_and(|modes| modes.iter().any(|mode| mode["id"].as_str().is_some_and(|id| Some(id) == reviews))),
            Ordering::SeqCst,
        );
        if let Some(mode) = mode.or_else(|| option_value(options, "mode")) {
            native.mode = Some(mode.to_owned());
        }
        *guard(&self.session) = session.filter(|id| !id.is_empty());
    }

    async fn update(&self, update: &Value) {
        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
        if matches!(
            kind,
            "agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "tool_call_update" | "usage_update" | "plan"
        ) {
            self.received();
        }
        match kind {
            "agent_message_chunk" | "agent_thought_chunk" => self.chunk(kind, update),
            "tool_call" | "tool_call_update" => self.tool_update(update).await,
            "current_mode_update" => {
                if let Some(mode) = update["currentModeId"].as_str() {
                    self.mode_reported(mode).await;
                }
            }
            "config_option_update" => {
                let before = guard(&self.native).clone();
                guard(&self.native).observe(&update["configOptions"]);
                self.note_levels(&update["configOptions"]);
                let now = guard(&self.native).clone();
                if let Some(mode) = option_value(&update["configOptions"], "mode") {
                    self.mode_reported(mode).await;
                }
                if !self.configuring.load(Ordering::SeqCst)
                    && (before.model != now.model || before.effort != now.effort)
                {
                    self.emit(TurnEvent::Notice {
                        level: "info".into(),
                        code: self.d.code("config_changed"),
                        text: self.d.say("{name} changed its model or thought level; Bosun sets it again before the next message"),
                    });
                }
            }
            _ => parse_acp_session_updates(self.d, update).into_iter().for_each(|event| self.emit(event)),
        }
    }

    /// A chunk with another message ID than the one before it starts a new message.
    fn chunk(&self, kind: &str, update: &Value) {
        let mut parts = parse_acp_session_updates(self.d, update).into_iter();
        let Some(event) = parts.next() else { return };
        if let TurnEvent::Item { .. } | TurnEvent::Notice { .. } = event {
            self.unanswered_decline.store(false, Ordering::SeqCst);
            return self.picture(event);
        }
        if let TurnEvent::TextDelta { text } = &event {
            self.unanswered_decline.store(false, Ordering::SeqCst);
            guard(&self.drawn).heard(text);
        }
        let now = update["messageId"].as_str().map(|id| (kind.to_owned(), id.to_owned()));
        let before = std::mem::replace(&mut *guard(&self.speaking), now.clone());
        let next = before.zip(now).is_some_and(|(before, now)| before.0 == now.0 && before.1 != now.1);
        self.emit(match event {
            TurnEvent::ReasoningDelta { text } if next => TurnEvent::ReasoningDelta { text: format!("\n\n{text}") },
            event => {
                if next {
                    self.emit(TurnEvent::AssistantMessageCompleted { item_id: None, text: String::new(), phase: None });
                }
                event
            }
        });
        parts.for_each(|part| self.picture(part));
    }

    /// A picture in a message is a message of its own, unless a tool showed it before in this turn.
    fn picture(&self, mut event: TurnEvent) {
        if let TurnEvent::Item { images, .. } = &mut event {
            let mut shown = guard(&self.pictures);
            images.retain(|image| shown.insert(crate::crypto::sha256_parts(&[&image.bytes]).to_vec()));
            if images.is_empty() {
                return;
            }
        }
        *guard(&self.speaking) = None;
        self.emit(TurnEvent::AssistantMessageCompleted { item_id: None, text: String::new(), phase: None });
        self.emit(event);
    }

    /// Before the session is open, a report is only noted: `pin_mode` still has to set the mode.
    async fn mode_reported(&self, mode: &str) {
        let before = guard(&self.native).mode.replace(mode.to_owned());
        self.mode_changed.notify_waiters();
        // What a process still says while it is being closed stops nothing: the next open checks the mode again.
        if self.d.modes.is_some() && mode != *guard(&self.pinned) && before.as_deref() != Some(mode) && guard(&self.session).is_some() && self.is_alive() {
            self.stop(Halt::Drift).await;
        }
    }

    async fn tool_update(&self, update: &Value) {
        let Some(call_id) = update["toolCallId"].as_str().filter(|id| !id.is_empty()).map(str::to_owned) else {
            return;
        };
        let breach = guard(&self.integrity).observe(&call_id, update);
        let late = guard(&self.late).remove(&call_id);
        if let Some(before) = late {
            let merged = merge_acp_tool_call(Some(&before), update);
            self.tell_unasked(&call_id, &merged);
            self.late_update(&call_id, merged);
        } else if guard(&self.closed).contains(&call_id) {
            self.pictures_after_the_end(call_id, update);
        } else {
            if guard(&self.events).is_some() {
                let merged = self.merge(&call_id, update);
                self.tool_changed.notify_waiters();
                self.tell_unasked(&call_id, &merged);
                if !self.d.is_agy || !guard(&self.questions).track(&call_id, &merged, true) {
                    self.show(&call_id, update, &merged);
                }
            } else if self.d.is_agy {
                guard(&self.questions).track(&call_id, update, false);
            }
        }
        if let Some(breach) = breach {
            self.breached(&breach).await;
        } else if let Some(halt) = self.fence().filter(|_| self.accepting.load(Ordering::SeqCst)) {
            self.stop(halt).await;
        }
    }

    /// A call that hands an image on ends at once, so it can report the image when it is over.
    fn pictures_after_the_end(&self, call_id: String, update: &Value) {
        if guard(&self.events).is_none() || update["status"] == "failed" {
            return;
        }
        let mut images = crate::tool_images::extract_tool_images(&extract_acp_tool_output(update), None).0;
        images.retain(|image| guard(&self.pictures).insert(crate::crypto::sha256_parts(&[&image.bytes]).to_vec()));
        if !images.is_empty() {
            guard(&self.drawn).settle(&call_id);
            self.emit(TurnEvent::ToolCallPictures { call_id, images });
        }
    }

    /// Whether the thread's mode lets the call run without asking.
    fn would_run(&self, merged: &Value) -> bool {
        let Some(ctx) = guard(&self.hooks).interaction_ctx.clone() else { return false };
        if self.is_reviewed() && self.is_automatic(&ctx) {
            return true;
        }
        let root = ctx.project_root.as_deref().unwrap_or(&self.cwd);
        let (policy, ..) = build_acp_policy_and_binding(self.d, merged, &self.cwd, root, ctx.project_id.as_deref());
        self.runs_by_mode(&ctx, &policy)
    }

    /// The CLI decides what it asks (§10.5), so the person is told, once per turn, that it did not.
    fn tell_unasked(&self, call_id: &str, merged: &Value) {
        if ended(merged) == Some(true)
            && matches!(merged["kind"].as_str(), Some("edit" | "delete" | "move" | "execute"))
            && !guard(&self.integrity).has_asked(call_id)
            && !self.would_run(merged)
            && !self.told_unasked.swap(true, Ordering::SeqCst)
        {
            self.tell(
                "action_not_asked",
                "{name} changed files or ran a command without asking",
            );
        }
    }

    /// Finishes the row in the run the call started in.
    fn late_update(&self, call_id: &str, merged: Value) {
        let Some(ok) = ended(&merged) else {
            guard(&self.late).insert(call_id.to_owned(), merged);
            return;
        };
        guard(&self.closed).insert(call_id.to_owned());
        let Some(children) = self.children() else { return };
        let refused = guard(&self.refused).remove(call_id).filter(|_| !ok);
        let status = if ok { "completed" } else if refused.is_some() { "declined" } else { "failed" };
        let row = (merged["kind"] == "edit").then(|| {
            let absent = guard(&self.absent).remove(call_id).unwrap_or_default();
            let (changes, input) = edit_row(&merged, &absent, ok, &self.cwd);
            match refused.flatten().or(changes) {
                Some(changes) => ("file_change", json!({ "changes": changes })),
                None => ("tool_call", json!({ "server": self.d.id.as_str(), "name": UNKNOWN_EDIT, "input": input, "output": null })),
            }
        });
        children.finish_tool(call_id, Finish { status, output: extract_acp_tool_output(&merged), row });
    }

    fn merge(&self, call_id: &str, update: &Value) -> Value {
        let mut tools = guard(&self.tools);
        let merged = merge_acp_tool_call(tools.get(call_id), update);
        tools.insert(call_id.to_owned(), merged.clone());
        merged
    }

    fn show(&self, call_id: &str, update: &Value, merged: &Value) {
        let call_id = call_id.to_owned();
        *guard(&self.speaking) = None;
        let done = ended(merged);
        let name = merged["name"].as_str().or_else(|| merged["title"].as_str()).unwrap_or("tool").to_owned();
        let first = guard(&self.started).insert(call_id.clone());
        if merged["kind"] == "edit" {
            if first {
                // A call that asked first can have written its files by now.
                guard(&self.absent).entry(call_id.clone()).or_insert_with(|| missing_files(merged));
            }
            // What an edit did is known when it ends, so it has no row before that.
            if let Some(ok) = done {
                self.show_edit(call_id, &name, merged, ok);
            }
            return;
        }
        if first && self.d.is_agy && Drawn::hands_on(&name, &merged["rawInput"]) {
            guard(&self.drawn).wait_for(&call_id);
        }
        if first {
            let mut input = merged.get("rawInput").or_else(|| merged.get("args")).cloned().unwrap_or(Value::Null);
            if merged["kind"] == "execute" && !input["CommandLine"].is_string() && !input["command"].is_string() {
                input = json!({ "command": merged["title"].as_str().unwrap_or("") });
            }
            self.emit(TurnEvent::ToolCallStarted {
                call_id: call_id.clone(),
                name: name.clone(),
                kind: map_acp_tool_kind(self.d, merged["kind"].as_str()).to_owned(),
                input,
            });
        } else if done.is_none() {
            let progress = ["message", "progress", "statusText", "title"]
                .iter()
                .find_map(|key| update[*key].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(message) = progress {
                self.emit(TurnEvent::ToolCallProgress { call_id: call_id.clone(), message: message.to_owned() });
            }
        }
        if let Some(ok) = done {
            let output = extract_acp_tool_output(merged);
            let images = crate::tool_images::extract_tool_images(&output, None).0;
            guard(&self.pictures).extend(images.iter().map(|image| crate::crypto::sha256_parts(&[&image.bytes]).to_vec()));
            if !ok || !images.is_empty() {
                guard(&self.drawn).settle(&call_id);
            }
            self.emit(TurnEvent::ToolCallCompleted {
                call_id: call_id.clone(),
                name,
                output,
                is_error: !ok,
                diff: extract_acp_tool_diff(merged.get("content"), &self.cwd),
            });
            self.close_call(call_id);
        }
    }

    fn show_edit(&self, call_id: String, name: &str, merged: &Value, ok: bool) {
        let absent = guard(&self.absent).remove(&call_id).unwrap_or_default();
        let refused = guard(&self.refused).remove(&call_id).flatten().filter(|_| !ok);
        let (changes, input) = edit_row(merged, &absent, ok, &self.cwd);
        let (kind, name, input, output, diff) = match refused.or(changes) {
            Some(changes) => {
                let changes = json!({ "changes": changes });
                ("file_change", name, changes.clone(), changes, extract_acp_tool_diff(merged.get("content"), &self.cwd))
            }
            None => (self.d.id.as_str(), UNKNOWN_EDIT, input, Value::Null, None),
        };
        self.emit(TurnEvent::ToolCallStarted {
            call_id: call_id.clone(), name: name.to_owned(), kind: kind.to_owned(), input,
        });
        self.emit(TurnEvent::ToolCallCompleted {
            call_id: call_id.clone(), name: name.to_owned(), output, is_error: !ok, diff,
        });
        self.close_call(call_id);
    }

    fn close_call(&self, call_id: String) {
        guard(&self.tools).remove(&call_id);
        guard(&self.started).remove(&call_id);
        guard(&self.closed).insert(call_id);
    }

    // ── permissions ─────────────────────────────────────────────────────────

    /// Runs in the order of the CLI's output, so the grant check knows of the request before any
    /// later report of the call.
    async fn permission(self: &Arc<Self>, id: Value, params: &Value) {
        let foreign = !self.is_own(params);
        if !foreign {
            self.received();
        }
        let tool_call = &params["toolCall"];
        let tool = tool_call["toolCallId"].as_str().filter(|t| !t.is_empty() && !foreign).map(str::to_owned);
        let (Some(tool), Some((allow_once, reject_once))) = (tool, one_time_options(params)) else {
            if !foreign {
                self.tell(
                    "permission_unavailable",
                    "{name} did not provide a reviewable one-time permission request; it was answered cancelled",
                );
            }
            self.write(&acp_cancelled_permission_reply(&id)).await;
            return;
        };
        let known = guard(&self.tools).get(&tool).cloned();
        let merged = merge_acp_tool_call(known.as_ref(), tool_call);
        if !guard(&self.integrity).request(&tool, &id, &merged) {
            self.tell(
                "permission_unavailable",
                "{name} asked again for an action that already has an open request or approval; it was answered cancelled",
            );
            self.write(&acp_cancelled_permission_reply(&id)).await;
            return;
        }
        // It asks again, so from now on it belongs to this turn.
        guard(&self.closed).remove(&tool);
        if guard(&self.late).remove(&tool).is_some() {
            if let Some(children) = self.children() {
                children.close_tools(Some(&tool));
            }
        }
        let question = self.d.is_agy && merged["name"] == questions::TOOL;
        let hidden = question || acp_permission_has_meta(params);
        if hidden || !self.accepting.load(Ordering::SeqCst) {
            if question && guard(&self.events).is_some() {
                guard(&self.questions).noticed(Some(&tool), questions::UNAVAILABLE);
                self.tell_unavailable_question();
            } else if hidden {
                self.tell(
                    "permission_unavailable",
                    "{name} sent metadata with a permission request that Bosun does not show; it was answered cancelled",
                );
            }
            self.answer(&tool, &id, &merged, None).await;
            return;
        }
        if let Some(halt) = self.fence() {
            self.stop(halt).await;
            self.answer(&tool, &id, &merged, None).await;
            return;
        }
        if (known.is_none() && tool_call["rawInput"].is_null()) || bound_action(&merged).to_string().len() > CARD_ACTION_BYTES {
            self.tell("permission_unavailable", "{name} did not provide a reviewable one-time permission request");
            self.answer(&tool, &id, &merged, None).await;
            return;
        }
        self.merge(&tool, tool_call);
        if merged["kind"] == "edit" {
            guard(&self.absent).insert(tool.clone(), missing_files(&merged));
        }
        let link = Arc::clone(self);
        let answer = tokio::spawn(async move { link.answer_permission(id, tool, allow_once, reject_once).await });
        guard(&self.answers).push(answer);
    }

    /// `option` selects one of the CLI's one-time choices, with true for the one that allows. Returns
    /// whether the call was allowed.
    async fn answer(&self, tool: &str, id: &Value, merged: &Value, option: Option<(bool, &str)>) -> bool {
        let option = option.filter(|(allow, _)| {
            !allow || (self.accepting.load(Ordering::SeqCst) && guard(&self.integrity).may_grant(tool, id))
        });
        // The grant is known before the CLI can act on it.
        let allowed = option.is_some_and(|(allow, _)| allow);
        guard(&self.integrity).answered(tool, id, allowed, merged);
        if allowed {
            guard(&self.refused).remove(tool);
        } else {
            guard(&self.refused).insert(tool.to_owned(), refused_changes(merged, &self.cwd));
            self.unanswered_decline.store(true, Ordering::SeqCst);
            self.emit(TurnEvent::ToolCallDeclined { call_id: tool.to_owned() });
        }
        let reply = option.map_or_else(
            || acp_cancelled_permission_reply(id),
            |(_, option)| acp_allow_once_permission_reply(id, option),
        );
        guard(&self.silence).heard();
        self.write(&reply).await;
        allowed
    }

    async fn answer_permission(&self, id: Value, tool: String, allow_once: String, reject_once: String) {
        let declined = Some((false, reject_once.as_str()));
        loop {
            let merged = guard(&self.tools).get(&tool).cloned().unwrap_or(Value::Null);
            guard(&self.integrity).published(&tool, &id, &merged);
            let Some(ctx) = guard(&self.hooks).interaction_ctx.clone() else {
                self.answer(&tool, &id, &merged, None).await;
                return;
            };
            let root = ctx.project_root.clone().unwrap_or_else(|| self.cwd.clone());
            let bound = bound_action(&merged);
            let (mut policy, kind, label, mut action, summary, mut detail, exact_key) =
                build_acp_policy_and_binding(self.d, &bound, &self.cwd, &root, ctx.project_id.as_deref());
            if matches!(policy.kind, Some(ActionKind::Edit | ActionKind::Create)) {
                // An edit of an unknown shape may touch more than the path it names.
                let known = is_known_edit(self.d.edits, &merged);
                policy.path_targets_unknown |= !known;
                policy.temporary &= known;
                crate::runtimes::protected_paths::guard(&mut policy, &ctx, &root, Some(user_home().join(self.d.settings))).await;
                let now = guard(&self.tools).get(&tool).cloned();
                if now.is_some_and(|now| bound_action(&now) != bound) {
                    continue;
                }
            }
            if self.runs_by_mode(&ctx, &policy) {
                self.answer(&tool, &id, &merged, Some((true, &allow_once))).await;
                return;
            }

            let request_id = new_interaction_id("apr");
            let item_id = new_interaction_id("itm");
            // Only one-time choices: Bosun never selects or offers `allow_always`.
            let choices = vec![ApprovalChoice::ApproveOnce, ApprovalChoice::Decline, ApprovalChoice::Cancel];
            let cwd = self.cwd.to_string_lossy().into_owned();
            // The CLI takes only the choice. What the person writes with a refusal follows as the next message.
            action["declineFeedback"] = json!(NATIVE_DECLINE_FEEDBACK);
            detail["action"] = action.clone();
            let details = PendingApprovalDetails {
                item_id: item_id.clone(),
                run_id: None,
                approval_type: kind,
                action_kind: policy.kind,
                tool: Some(label.clone()),
                action,
                choices: choices.clone(),
                scopes: vec![ApprovalScope::Once],
                native: json!({ "provider": self.d.id.as_str(), "thread": self.thread_id, "item": tool, "requestId": id }),
                runtime_gen: self.runtime_gen.clone(),
                project: ctx.project_id.clone(),
                workspace: Some(cwd.clone()),
                runtime: Some(self.d.id.as_str().to_owned()),
                reason: None,
                title: merged["title"].as_str().map(str::to_owned),
                cwd: Some(cwd),
                path: None,
                command: None,
                changes: approval_changes(&bound, &self.cwd),
                plan_hash: None,
                plan_modes: Vec::new(),
                exact_action_key: exact_key,
                profile: None,
            };
            let bind = compute_bind_digest(&details.bind_input(&request_id))
                .unwrap_or_else(|_| sha256_b64u(&request_id));
            if let Some(detail) = detail.as_object_mut() {
                let choices: Vec<_> = choices.iter().map(|c| c.as_str()).collect();
                detail.insert("choices".to_owned(), json!(choices));
                detail.insert("scopes".to_owned(), json!(["once"]));
            }
            let mut decided =
                ctx.broker.register_approval(self.thread_id.clone(), request_id.clone(), bind.clone(), details);
            self.emit(TurnEvent::ApprovalRequested {
                item_id: item_id.clone(),
                request_id: request_id.clone(),
                bind,
                approval_type: kind.as_str().to_owned(),
                tool: label,
                summary,
                detail,
            });
            self.open_card(Card::Approval(request_id.clone()));

            let mut changed_action = false;
            let resolution = loop {
                let changed = self.tool_changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                let now = guard(&self.tools).get(&tool).cloned();
                if !changed_action && now.is_some_and(|now| bound_action(&now) != bound) {
                    // The card shows another action than the one that would run.
                    changed_action = true;
                    ctx.broker.cancel_approval(&self.thread_id, &request_id, "action_changed");
                }
                tokio::select! {
                    resolution = &mut decided => break resolution.ok(),
                    () = changed => {}
                }
            };
            let decision = resolution
                .as_ref()
                .filter(|r| !r.cancelled)
                .map_or(ApprovalChoice::Cancel, |r| r.decision);
            if changed_action && decision == ApprovalChoice::Cancel && self.accepting.load(Ordering::SeqCst) {
                self.emit(TurnEvent::ApprovalResolved { item_id, request_id, decision: "cancel".to_owned() });
                continue;
            }
            let option = match decision {
                ApprovalChoice::ApproveOnce => Some((true, allow_once.as_str())),
                ApprovalChoice::Decline => declined,
                _ => None,
            };
            // A rule or a stop may have come while the card was open.
            if decision == ApprovalChoice::ApproveOnce {
                if let Some(halt) = self.fence() {
                    self.stop(halt).await;
                }
            }
            let answered = self.answer(&tool, &id, &merged, option).await;
            self.emit(if answered || decision != ApprovalChoice::ApproveOnce {
                approval_outcome(item_id, request_id, decision.as_str().to_owned(), resolution)
            } else {
                TurnEvent::ApprovalResolved { item_id, request_id, decision: "cancel".to_owned() }
            });
            return;
        }
    }

    // ── questions ───────────────────────────────────────────────────────────

    async fn question(self: &Arc<Self>, id: Value, params: &Value) {
        let own = self.is_own(params);
        if own {
            self.received();
        }
        let tool = params["toolCallId"].as_str().unwrap_or("");
        let call = guard(&self.tools).get(tool).cloned();
        let accepting = self.accepting.load(Ordering::SeqCst);
        let open = guard(&self.cards).iter().filter(|card| matches!(card, Card::Question(..))).count();
        let form = if own && guard(&self.events).is_some() {
            guard(&self.questions).form(tool, call.as_ref(), params, accepting, open < questions::OPEN_CARDS)
        } else {
            Err(None)
        };
        match form {
            Ok(form) => {
                let link = Arc::clone(self);
                let answer = tokio::spawn(async move { link.answer_question(id, form).await });
                guard(&self.answers).push(answer);
            }
            Err(notice) => {
                if let Some((code, text)) = notice {
                    self.warn(code, text);
                }
                self.write(&json!({ "jsonrpc": "2.0", "id": id, "result": { "action": "cancel" } })).await;
            }
        }
    }

    /// The CLI takes one of its questions back.
    fn withdraw_question(&self, request: &Value) {
        let mut cards = guard(&self.cards);
        let found = cards.iter().position(|card| matches!(card, Card::Question(_, id) if id == request));
        let Some(Card::Question(card, _)) = found.map(|at| cards.remove(at)) else { return };
        drop(cards);
        let ctx = guard(&self.hooks).interaction_ctx.clone();
        if let Some(ctx) = ctx {
            guard(&self.withdrawn).insert(card.clone());
            ctx.broker.cancel_question(&self.thread_id, &card);
        }
    }

    async fn answer_question(&self, id: Value, form: questions::Form) {
        let reply = |result: Value| json!({ "jsonrpc": "2.0", "id": id, "result": result });
        let Some(ctx) = guard(&self.hooks).interaction_ctx.clone() else {
            self.write(&reply(json!({ "action": "cancel" }))).await;
            return;
        };
        let questions = form.to_question_defs();
        let shown = serde_json::to_value(&questions).unwrap_or_else(|_| json!([]));
        let request_id = new_interaction_id("qst");
        let item_id = new_interaction_id("itm");
        let bind = compute_question_bind(&request_id, &shown, &self.runtime_gen)
            .unwrap_or_else(|_| sha256_b64u(&request_id));
        let answered = ctx.broker.register_question(
            self.thread_id.clone(),
            item_id.clone(),
            request_id.clone(),
            bind.clone(),
            questions,
            true,
        );
        self.emit(TurnEvent::QuestionRequested {
            item_id: item_id.clone(),
            request_id: request_id.clone(),
            bind,
            questions: shown,
        });
        self.open_card(Card::Question(request_id.clone(), id.clone()));
        let resolution = answered.await.ok();
        guard(&self.silence).heard();
        guard(&self.cards).retain(|card| !matches!(card, Card::Question(open, _) if *open == request_id));
        let (declined, result) = match &resolution {
            Some(answer) if answer.decline => (true, json!({ "action": "decline" })),
            Some(answer) if !answer.cancelled => {
                let content = Value::Object(form.content(&answer.answer));
                (false, json!({ "action": "accept", "content": content }))
            }
            _ => (true, json!({ "action": "cancel" })),
        };
        if guard(&self.withdrawn).remove(&request_id) {
            self.reject(&id, -32800, "Request cancelled").await;
        } else {
            self.write(&reply(result)).await;
        }
        self.emit(TurnEvent::QuestionResolved { item_id, request_id, declined, resolution });
    }
}

/// What a card binds: the whole call as it would run, without what it reports about its progress.
fn bound_action(merged: &Value) -> Value {
    let mut action = merged.clone();
    if let Some(action) = action.as_object_mut() {
        action.remove("status");
        action.remove("rawOutput");
    }
    action
}

/// The one option that allows and the one that refuses, both only this time. Options that leave open
/// which one Bosun would select can't be answered.
pub(in crate::runtimes) fn one_time_options(params: &Value) -> Option<(String, String)> {
    let options = params["options"].as_array()?;
    let ids: HashSet<&str> = options.iter().filter_map(|o| o["optionId"].as_str()).filter(|id| !id.is_empty()).collect();
    let one = |kind: &str| {
        let mut found = options.iter().filter(|o| o["kind"] == kind);
        let option = found.next().filter(|_| found.next().is_none())?;
        option["optionId"].as_str().map(str::to_owned)
    };
    if ids.len() != options.len() {
        return None;
    }
    Some((one("allow_once")?, one("reject_once")?))
}

/// Whether the call ended, and then whether it succeeded.
fn ended(call: &Value) -> Option<bool> {
    match call["status"].as_str() {
        Some("completed") => Some(true),
        Some("failed") => Some(false),
        _ => None,
    }
}

const UNKNOWN_EDIT: &str = "edit (prior content unknown)";
/// The largest action a card carries.
const CARD_ACTION_BYTES: usize = 391_680;

fn edit_paths(call: &Value) -> impl Iterator<Item = PathBuf> + '_ {
    let blocks = call["content"].as_array().into_iter().flatten();
    blocks.filter(|b| b["type"] == "diff").filter_map(|b| b["path"].as_str().map(PathBuf::from))
}

/// The files of an edit that are not there yet. The first report of a call names its files, but doesn't carry the
/// change.
fn missing_files(call: &Value) -> HashSet<PathBuf> {
    let named = call["locations"].as_array().into_iter().flatten().filter_map(|l| l["path"].as_str().map(PathBuf::from));
    edit_paths(call).chain(named).filter(|path| path.symlink_metadata().is_err()).collect()
}

/// The most of a file that a card compares with what replaces it.
const BEFORE_LIMIT: u64 = 1024 * 1024;

/// The call with the text that each write replaces. The CLI leaves it out when it asks. Text that is only added
/// replaces nothing, and a file with credentials is not repeated.
pub(in crate::runtimes) fn with_text_before(call: &Value, cwd: &Path) -> Value {
    let mut call = call.clone();
    if call["rawInput"]["Append"] == true {
        return call;
    }
    for block in call["content"].as_array_mut().into_iter().flatten() {
        if block["type"] != "diff" || block["oldText"].is_string() {
            continue;
        }
        let Some(path) = block["path"].as_str().map(|path| cwd.join(path)) else { continue };
        let is_small = path.symlink_metadata().is_ok_and(|file| file.is_file() && file.len() <= BEFORE_LIMIT);
        if !is_small
            || crate::runtimes::risky_command::is_credential_file(&path)
            || crate::runtimes::risky_command::is_credential(&path.to_string_lossy())
        {
            continue;
        }
        if let Ok(text) = std::fs::read_to_string(&path) {
            block["oldText"] = json!(text);
        }
    }
    call
}

/// What a card shows of an edit that waits for an answer. A file that is there without the text before is overwritten.
pub(in crate::runtimes) fn approval_changes(call: &Value, cwd: &Path) -> Option<Value> {
    let call = with_text_before(call, cwd);
    let blocks = call["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "diff");
    let changes: Value = blocks.filter_map(|block| {
        let (path, after) = (block["path"].as_str()?, block["newText"].as_str()?);
        let before = block["oldText"].as_str();
        if before.is_none() && cwd.join(path).symlink_metadata().is_err() {
            return Some(json!({ "path": path, "kind": "add", "diff": after }));
        }
        Some(json!({ "path": path, "kind": "update", "diff": unified_diff_hunk(before.unwrap_or(""), after) }))
    }).collect();
    let shown = crate::runtimes::approval_display::changes(&changes, cwd);
    shown.as_array().is_some_and(|all| !all.is_empty()).then_some(shown)
}

/// What a refused edit would have changed. Nothing ran, so the files are still as they were. The CLI can leave
/// the change out, and its later report can replace it with an error; the paths are known all the same.
fn refused_changes(call: &Value, cwd: &Path) -> Option<Value> {
    if call["kind"] != "edit" {
        return None;
    }
    approval_changes(call, cwd).or_else(|| {
        let paths = call["locations"].as_array().into_iter().flatten().filter_map(|place| place["path"].as_str());
        let changes: Value = paths.map(|path| {
            let kind = if cwd.join(path).symlink_metadata().is_ok() { "update" } else { "add" };
            json!({ "path": path, "kind": kind, "diff": "" })
        }).collect();
        let shown = crate::runtimes::approval_display::changes(&changes, cwd);
        shown.as_array().is_some_and(|all| !all.is_empty()).then_some(shown)
    })
}

/// The changes of an edit that ended. Without the text before, or evidence that the file is new, what it
/// replaced is unknown: then only the second value, what was written, can be shown.
fn edit_row(call: &Value, absent: &HashSet<PathBuf>, ok: bool, cwd: &Path) -> (Option<Value>, Value) {
    let blocks: Vec<&Value> = call["content"].as_array().into_iter().flatten().collect();
    let shown = |block: &Value| {
        let path = block["path"].as_str().unwrap_or("");
        Path::new(path).strip_prefix(cwd).ok().and_then(Path::to_str).unwrap_or(path).to_owned()
    };
    let known = |block: &&Value| {
        let path = Path::new(block["path"].as_str().unwrap_or(""));
        block["oldText"].is_string() || (ok && absent.contains(path) && path.symlink_metadata().is_ok())
    };
    let diffs = blocks.iter().all(|b| b["type"] == "diff" && b["path"].is_string() && b["newText"].is_string());
    if !blocks.is_empty() && diffs && blocks.iter().all(known) {
        let changes = blocks.iter().map(|block| {
            let (path, before) = (shown(block), block["oldText"].as_str());
            let kind = if before.is_some() { "update" } else { "add" };
            json!({ "path": path, "kind": kind,
                "diff": unified_diff_hunk(before.unwrap_or(""), block["newText"].as_str().unwrap_or("")) })
        });
        return (Some(changes.collect()), Value::Null);
    }
    let changes: Vec<Value> = if diffs {
        blocks.iter().map(|block| json!({ "path": shown(block), "newText": block["newText"] })).collect()
    } else {
        Vec::new()
    };
    (None, json!({ "tool": call["name"].as_str().unwrap_or("tool"), "changes": changes }))
}

pub(in crate::runtimes) struct AcpProcess {
    group: Mutex<AgentGroupGuard>,
    child: Mutex<Child>,
    pub link: Arc<Link>,
    /// What the CLI reads at its start.
    _files: Vec<(&'static str, LaunchFile)>,
}

/// A file that only this process's CLI reads, and that goes with it.
pub(crate) struct LaunchFile(PathBuf);

impl LaunchFile {
    fn write(text: &str) -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(new_interaction_id("bosun-launch"));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        std::io::Write::write_all(&mut options.open(&path)?, text.as_bytes())?;
        Ok(Self(path))
    }

    pub(in crate::runtimes) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for LaunchFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl Dialect {
    pub(in crate::runtimes) fn launch_files(&self) -> std::io::Result<Vec<(&'static str, LaunchFile)>> {
        self.files.iter().map(|(option, text)| Ok((*option, LaunchFile::write(text)?))).collect()
    }
}

impl AcpProcess {
    pub(in crate::runtimes) fn spawn(
        d: &'static Dialect,
        binary: &Path,
        cwd: &Path,
        thread_id: String,
        hooks: Arc<StdMutex<AcpHooks>>,
        signal: Arc<Notify>,
        group: &AgentGroup,
        relaying: bool,
    ) -> Result<Self, AdapterError> {
        let env = (d.env)(&guard(&hooks).extras.extra_env);
        let mut cmd = Command::new(binary);
        let files = d.launch_files().map_err(|e| AdapterError::Io(d.id, e))?;
        cmd.args(d.args)
            .args(files.iter().flat_map(|(option, file)| [option.as_ref(), file.path().as_os_str()]))
            .current_dir(cwd)
            .env_clear()
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        AgentGroup::prepare(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| AdapterError::Io(d.id, e))?;
        let group = Mutex::new(group.track(&child, &env));
        let missing = || AdapterError::Unavailable(d.id, "missing stdio".into());
        let stdin = child.stdin.take().ok_or_else(missing)?;
        let stdout = child.stdout.take().ok_or_else(missing)?;
        let link = Arc::new(Link {
            d,
            thread_id,
            cwd: cwd.to_path_buf(),
            runtime_gen: new_interaction_id("gen"),
            hooks,
            signal,
            stdin: Mutex::new(Some(stdin)),
            pending: Default::default(),
            next_id: AtomicU64::new(1),
            prompt_id: AtomicU64::new(0),
            receipts: AtomicU64::new(0),
            resuming: Default::default(),
            open_id: AtomicU64::new(0),
            images: AtomicBool::new(false),
            alive: AtomicBool::new(true),
            accepting: AtomicBool::new(false),
            configuring: AtomicBool::new(false),
            events: Default::default(),
            speaking: Default::default(),
            pictures: Default::default(),
            drawn: Default::default(),
            tools: Default::default(),
            started: Default::default(),
            closed: Default::default(),
            late: Default::default(),
            refused: Default::default(),
            unanswered_decline: Default::default(),
            absent: Default::default(),
            relaying,
            questions: Default::default(),
            withdrawn: Default::default(),
            told_unasked: AtomicBool::new(false),
            silence: Default::default(),
            tool_changed: Notify::new(),
            integrity: StdMutex::new(GrantIntegrity::of(d.edits)),
            native: Default::default(),
            windows: Default::default(),
            reported: Default::default(),
            repeating: AtomicBool::new(false),
            mode_changed: Notify::new(),
            pinned: StdMutex::new(d.modes.as_ref().map_or("", |modes| modes.asks)),
            offers_review: AtomicBool::new(false),
            session: Default::default(),
            version: Default::default(),
            halt: Default::default(),
            cards: Default::default(),
            answers: Default::default(),
        });
        let reader = Arc::clone(&link);
        tokio::spawn(async move {
            let mut stdout = BufReader::new(stdout);
            let mut line = Vec::new();
            while read_json_line(&mut stdout, &mut line).await.unwrap_or(false) {
                match serde_json::from_slice(&line) {
                    Ok(frame) => reader.receive(frame).await,
                    Err(_) => debug!("ignoring a line of an ACP CLI that is not JSON"),
                }
            }
            reader.alive.store(false, Ordering::SeqCst);
            // Dropping the senders tells every waiting request that the process is gone.
            guard(&reader.pending).clear();
            if let Some(children) = reader.children() {
                children.close_tools(None);
            }
        });
        Ok(Self { group, child: Mutex::new(child), link, _files: files })
    }

    pub(in crate::runtimes) async fn shutdown(&self) {
        self.link.alive.store(false, Ordering::SeqCst);
        let mut child = self.child.lock().await;
        // A CLI that doesn't read may hold the lock on its input.
        if let Ok(mut stdin) = tokio::time::timeout(Duration::from_millis(200), self.link.stdin.lock()).await {
            *stdin = None;
        }
        self.group.lock().await.leave(EXIT_LIMIT).await;
        let _ = child.start_kill();
        let _ = tokio::time::timeout(EXIT_LIMIT, child.wait()).await;
    }
}
