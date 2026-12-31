//! One Claude turn: maps the messages of one `claude` process to `TurnEvent`s and settles how it
//! ended, matching `handle`, `handleResult` and `settle` in `apps/bosund/src/adapters/claude/adapter.ts`.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Instant;
use tokio::sync::mpsc;

use super::outcome::{Ending, Rejected};
use super::subagents::Subagents;
use super::*;

const AUTH_FAILED: &str = "Claude Code 在这台机器上的登录已失效。请在终端运行 claude 并输入 /login，登录后再发送。";

struct Thinking {
    block: Option<usize>,
    item: String,
    started: Instant,
    text: String,
}

#[derive(Default)]
struct Usage {
    input: u64,
    cached: u64,
    output: u64,
    cost_usd: Option<f64>,
    turns: u64,
    duration_ms: u64,
}

pub(super) struct Turn {
    events: Option<mpsc::UnboundedSender<TurnEvent>>,
    cwd: PathBuf,
    pub session: Option<String>,
    resumed: bool,
    pub ending: Ending,
    pub agents: Subagents,
    thinking: Option<Thinking>,
    thoughts: u64,
    /// The block arrived as deltas, so the complete copy that follows adds nothing.
    streamed_text: Option<String>,
    streamed_thinking: bool,
    /// Finished text that no tool call has closed yet.
    open_text: Option<String>,
    text: String,
    tools: HashMap<String, (String, Option<String>)>,
    writing: writing::Writing,
    hidden_calls: HashSet<String>,
    /// Calls that change the step list, until their result arrives.
    plan_calls: HashMap<String, (String, Value)>,
    pub plan: plan::Plan,
    pub mcp: McpFailures,
    seen_results: HashSet<String>,
    usage: Option<Usage>,
    models: HashSet<String>,
    context_used: Option<u64>,
    auth_retries: u32,
    auth_reported: bool,
    /// Retrying the sign-in will not help. The process must go.
    pub auth_failed: bool,
    /// The version of a CLI that is too old to run.
    pub outdated: Option<String>,
}

impl Turn {
    pub(super) fn new(
        events: Option<mpsc::UnboundedSender<TurnEvent>>,
        cwd: PathBuf,
        session: Option<String>,
    ) -> Self {
        Self {
            events,
            cwd,
            resumed: session.is_some(),
            session,
            ending: Ending::default(),
            agents: Subagents::default(),
            thinking: None,
            thoughts: 0,
            streamed_text: None,
            streamed_thinking: false,
            open_text: None,
            text: String::new(),
            tools: HashMap::new(),
            writing: writing::Writing::default(),
            hidden_calls: HashSet::new(),
            plan_calls: HashMap::new(),
            plan: plan::Plan::default(),
            mcp: McpFailures::default(),
            seen_results: HashSet::new(),
            usage: None,
            models: HashSet::new(),
            context_used: None,
            auth_retries: 0,
            auth_reported: false,
            auth_failed: false,
            outdated: None,
        }
    }

    fn send(&self, event: TurnEvent) {
        if let Some(events) = &self.events {
            let _ = events.send(event);
        }
    }

    fn notice(&self, code: &str, text: &str) {
        self.send(TurnEvent::Notice { level: "warning".into(), code: code.into(), text: text.into() });
    }

    /// Returns `true` once the CLI has reported a result.
    pub(super) fn handle(&mut self, message: &Value) -> bool {
        // A CLI that could not start names a session it never opened.
        let started = message["startup_failure_reason"].is_null();
        if let Some(session) = message["session_id"].as_str().filter(|s| started && !s.is_empty()) {
            if message["parent_tool_use_id"].is_null() && self.session.as_deref() != Some(session) {
                self.session = Some(session.to_owned());
                self.send(TurnEvent::SessionStarted { native_session_id: session.to_owned() });
            }
        }
        if message["parent_tool_use_id"].is_string() {
            for event in self.agents.inner(message, &self.cwd) {
                self.send(event);
            }
            return false;
        }
        if message["type"] == "system" {
            let monitor = message["tool_use_id"].as_str().and_then(|call| self.tools.get(call))
                .is_some_and(|(name, _)| name == "Monitor");
            for event in self.agents.commands(message, monitor) {
                self.send(event);
            }
            // One that still connects is told by the next turn.
            let servers = message["mcp_servers"].as_array().filter(|_| message["subtype"] == "init");
            for server in servers.into_iter().flatten() {
                let failed = match server["status"].as_str() {
                    Some("failed") => true,
                    Some("connected") => false,
                    _ => continue,
                };
                if let Some(event) = self.mcp.note(server["name"].as_str().unwrap_or_default(), failed) {
                    self.send(event);
                }
            }
            if let Some(event) = self.agents.system(message) {
                self.send(event);
            }
        }
        if message["type"] == "rate_limit_event" {
            // The last word counts: Claude can go on after a window was full.
            self.ending.rejected = Rejected::read(&message["rate_limit_info"]);
        }
        if message["type"] == "user" || message["event"]["type"] == "message_start" {
            self.abandon_writing();
        }
        if message["type"] == "user" {
            self.tool_results(message);
            return false;
        }
        let whole = message["type"] == "assistant";
        if whole && !message["error"].is_string() {
            self.served(&message["message"]);
        }
        if matches!(message["event"]["type"].as_str(), Some("message_start" | "message_stop")) {
            // The stream broke off, and the CLI asks again. No complete copy follows.
            if let Some(partial) = self.streamed_text.take() {
                self.open_text = Some(partial);
            }
        }
        let mut done = false;
        for event in parse_claude_message(message) {
            match event {
                ClaudeStreamLine::ApiRetry { attempt, error_status, error, .. } => {
                    self.api_retry(attempt, error_status, error.as_deref());
                }
                ClaudeStreamLine::AssistantError { error, text } => {
                    self.ending.assistant_error = Some((error, text));
                }
                ClaudeStreamLine::TextDelta(text) => {
                    self.close_open_text();
                    self.streamed_text.get_or_insert_default().push_str(&text);
                    self.answer(text);
                }
                ClaudeStreamLine::AssistantText(text) => {
                    if self.streamed_text.take().is_none() {
                        self.close_open_text();
                        self.answer(text.clone());
                    }
                    self.open_text = Some(text);
                }
                ClaudeStreamLine::ThinkingStart { index } => {
                    self.streamed_thinking = true;
                    self.start_thinking(Some(index));
                }
                ClaudeStreamLine::ContentBlockStop { index } => {
                    if self.thinking.as_ref().is_some_and(|t| t.block == Some(index)) {
                        self.end_thinking();
                    }
                }
                ClaudeStreamLine::ReasoningDelta(text) => {
                    if whole && std::mem::take(&mut self.streamed_thinking) {
                        continue;
                    }
                    if self.thinking.is_none() {
                        self.start_thinking(None);
                    }
                    if let Some(thinking) = &mut self.thinking {
                        thinking.text.push_str(&text);
                        let item_id = thinking.item.clone();
                        self.send(TurnEvent::ReasoningItemDelta { item_id, text });
                    }
                    if whole {
                        self.end_thinking();
                    }
                }
                ClaudeStreamLine::RedactedThinking => {
                    if !std::mem::take(&mut self.streamed_thinking) {
                        self.start_thinking(None);
                        self.end_thinking();
                    }
                }
                ClaudeStreamLine::Compaction => {
                    self.end_thinking();
                    let sizes = &message["compact_metadata"];
                    self.send(TurnEvent::Item {
                        item: new_interaction_id("itm"),
                        kind: "compaction".to_owned(),
                        status: "completed".to_owned(),
                        data: json!({ "beforeTokens": sizes["pre_tokens"], "afterTokens": sizes["post_tokens"],
                            "trigger": sizes["trigger"] }),
                        native: None,
                        images: Vec::new(),
                    });
                }
                ClaudeStreamLine::FileCallStart { index, call_id, name } => self.writing.start(index, call_id, name),
                ClaudeStreamLine::FileCallInput { index, json } => {
                    if let Some(piece) = self.writing.add(index, &json) {
                        self.file_call(piece.call_id, piece.name, &piece.input, piece.first);
                    }
                }
                ClaudeStreamLine::ToolUse { call_id, name, input } => self.tool_use(call_id, name, input),
                ClaudeStreamLine::RateLimit { window, remaining, reset_at, limited } => {
                    self.send(TurnEvent::RateLimitUpdate {
                        runtime: RuntimeId::Claude, window, remaining, reset_at, limited,
                    });
                }
                ClaudeStreamLine::ContextUsage { used, size } => {
                    let used = self.context_used.unwrap_or(used);
                    self.send(TurnEvent::ContextUsageUpdate { used, size });
                }
                ClaudeStreamLine::Result { .. } => {
                    self.result(message);
                    done = true;
                }
                _ => {}
            }
        }
        done
    }

    fn served(&mut self, message: &Value) {
        let Some(model) = message["model"].as_str().filter(|m| *m != "<synthetic>") else { return };
        self.models.insert(model.to_owned());
        let count = |name: &str| message["usage"][name].as_u64().unwrap_or(0);
        let used = count("input_tokens") + count("cache_read_input_tokens") + count("cache_creation_input_tokens");
        if used > 0 {
            self.context_used = Some(used);
        }
    }

    fn answer(&mut self, text: String) {
        self.end_thinking();
        self.auth_retries = 0;
        self.ending.executed = true;
        self.text.push_str(&text);
        self.send(TurnEvent::TextDelta { text });
    }

    /// Two messages without a tool call between them are two records.
    fn close_open_text(&mut self) {
        if let Some(text) = self.open_text.take() {
            self.send(TurnEvent::AssistantMessageCompleted {
                item_id: None,
                text,
                phase: Some("commentary".to_owned()),
            });
        }
    }

    fn start_thinking(&mut self, block: Option<usize>) {
        self.end_thinking();
        self.close_open_text();
        self.thoughts += 1;
        let item = format!("claude_think_{}", self.thoughts);
        self.send(TurnEvent::ReasoningStarted {
            item_id: item.clone(),
            started_at_ms: Some(chrono::Utc::now().timestamp_millis()),
        });
        self.thinking = Some(Thinking { block, item, started: Instant::now(), text: String::new() });
    }

    fn end_thinking(&mut self) {
        if let Some(thinking) = self.thinking.take() {
            self.send(TurnEvent::ReasoningCompleted {
                item_id: thinking.item,
                summary: Vec::new(),
                text: (!thinking.text.trim().is_empty()).then_some(thinking.text),
                duration_ms: Some(thinking.started.elapsed().as_millis().max(1) as u64),
            });
        }
    }

    fn api_retry(&mut self, attempt: u32, status: Option<u16>, error: Option<&str>) {
        if status != Some(401) && !error.is_some_and(is_claude_auth_error_code) {
            return;
        }
        self.auth_retries = self.auth_retries.saturating_add(1).max(attempt);
        if !self.auth_reported {
            self.auth_reported = true;
            self.notice("runtime_auth_retry", "Authentication failed. The runtime is retrying.");
        }
        if self.auth_retries >= CLAUDE_MAX_CONSECUTIVE_AUTH_RETRIES {
            self.auth_failed = true;
        }
    }

    fn acts(&mut self) {
        self.end_thinking();
        self.open_text = None;
        self.auth_retries = 0;
        self.ending.executed = true;
    }

    fn file_call(&mut self, call_id: String, name: String, input: &Value, first: bool) {
        self.acts();
        let mut input = file_change_input(&name, input, &self.cwd);
        self.send(if first {
            TurnEvent::ToolCallStarted { call_id, name, kind: "file_change".to_owned(), input }
        } else {
            TurnEvent::FileChangeUpdated { call_id, changes: input["changes"].take() }
        });
    }

    /// The stream broke off, and Claude Code asks again with another call.
    fn abandon_writing(&mut self) {
        for (call_id, name) in self.writing.abandon() {
            self.send(TurnEvent::ToolCallCompleted { call_id, name, output: Value::Null, is_error: true, diff: None });
        }
    }

    fn tool_use(&mut self, call_id: String, name: String, input: Value) {
        self.acts();
        let kind = classify_claude_tool(&name);
        match kind {
            "plan" => {
                self.plan_calls.insert(call_id, (name, input));
            }
            // Their own cards come from the permission request.
            "question" | "plan_review" => {
                self.hidden_calls.insert(call_id);
            }
            "subagent" => {
                if let Some(event) = self.agents.spawn(&call_id, &name, &input, None) {
                    self.send(event);
                }
            }
            "file_change" => {
                let first = !self.writing.finish(&call_id);
                self.file_call(call_id.clone(), name.clone(), &input, first);
                let diff = compute_claude_file_diff(&name, &input, &self.cwd);
                self.tools.insert(call_id, (name, diff));
            }
            _ => {
                let (kind, shown, input) = match kind {
                    "command" => (kind, name.as_str(), input),
                    _ => {
                        let (server, tool) = split_claude_tool_name(&name);
                        (server, tool, input)
                    }
                };
                let event = TurnEvent::ToolCallStarted {
                    call_id: call_id.clone(),
                    name: shown.to_owned(),
                    kind: kind.to_owned(),
                    input,
                };
                self.send(event);
                self.tools.insert(call_id, (name, None));
            }
        }
    }

    fn tool_results(&mut self, message: &Value) {
        for block in message["message"]["content"].as_array().into_iter().flatten() {
            let Some(call_id) = block["tool_use_id"].as_str().filter(|_| block["type"] == "tool_result") else {
                continue;
            };
            if self.hidden_calls.remove(call_id) {
                continue;
            }
            if let Some((name, input)) = self.plan_calls.remove(call_id) {
                let steps = (block["is_error"] != true)
                    .then(|| self.plan.apply(&name, &input, &message["tool_use_result"]))
                    .flatten();
                if let Some(steps) = steps.filter(|steps| !steps.is_empty()) {
                    self.send(TurnEvent::PlanUpdated { text: None, steps });
                }
                continue;
            }
            if let Some(event) = self.agents.result(block) {
                self.send(event);
                continue;
            }
            let (name, diff) = self.tools.remove(call_id).unwrap_or_else(|| ("tool".to_owned(), None));
            self.send(TurnEvent::ToolCallCompleted {
                call_id: call_id.to_owned(),
                output: tool_output(&name, block["content"].clone(), &message["tool_use_result"]),
                name: split_claude_tool_name(&name).1.to_owned(),
                is_error: block["is_error"] == true,
                diff,
            });
        }
    }

    fn result(&mut self, message: &Value) {
        self.end_thinking();
        if let Some(id) = message["uuid"].as_str() {
            if !self.seen_results.insert(id.to_owned()) {
                return;
            }
        }
        let count = |name: &str| message["usage"][name].as_u64().unwrap_or(0);
        let (fresh, cached, written) = (
            count("input_tokens"),
            count("cache_read_input_tokens"),
            count("cache_creation_input_tokens"),
        );
        let output = count("output_tokens");
        self.send(TurnEvent::Usage {
            input_tokens: fresh,
            output_tokens: output,
            cached_tokens: cached,
            cache_write_tokens: written,
            model: self.model(),
            native_session_id: self.session.clone(),
            input_includes_cached: false,
        });
        let usage = self.usage.get_or_insert_with(Usage::default);
        usage.input += fresh + cached + written;
        usage.cached += cached;
        usage.output += output;
        usage.turns += message["num_turns"].as_u64().unwrap_or(0);
        usage.duration_ms += message["duration_ms"].as_u64().unwrap_or(0);
        // The cost is a running total, and after a resume it can include earlier turns.
        if let Some(cost) = message["total_cost_usd"].as_f64().filter(|c| !self.resumed && *c >= 0.0) {
            usage.cost_usd = Some(usage.cost_usd.unwrap_or(0.0).max(cost));
        }
        self.ending.result = Some(message.clone());
    }

    fn model(&self) -> Option<String> {
        (self.models.len() == 1).then(|| self.models.iter().next().cloned()).flatten()
    }

    /// Whether no work of this turn goes on in the CLI, so that the next turn can use the same process.
    pub(super) fn leaves_nothing(&self) -> bool {
        !self.auth_failed && self.agents.at_rest()
    }

    /// Nothing more comes from this turn. `interrupted` says a person asked for the stop.
    pub(super) fn settle(mut self, interrupted: bool) -> Result<TurnResult, AdapterError> {
        self.end_thinking();
        let clean = self.ending.is_clean() && !self.auth_failed;
        // A turn that ended before the stop reached it stays complete.
        let interrupted = interrupted && !clean;
        if !interrupted && !clean && !self.auth_failed && self.resumed {
            if let Some(reason) = self.ending.session_loss() {
                return Err(AdapterError::SessionLost(RuntimeId::Claude, reason));
            }
        }
        let status = if clean { "completed" } else if interrupted { "interrupted" } else { "failed" };
        for event in self.agents.close(status) {
            self.send(event);
        }
        if let Some(usage) = self.usage.take() {
            let mut data = json!({
                "input": usage.input, "cachedInput": usage.cached, "output": usage.output,
                "turns": usage.turns, "durationMs": usage.duration_ms,
            });
            if let Some(model) = self.model() {
                data["model"] = json!(model);
            }
            if let Some(cost) = usage.cost_usd {
                data["costUsd"] = json!(cost);
            }
            self.send(TurnEvent::Item {
                item: new_interaction_id("use"),
                kind: "usage".to_owned(),
                status: "completed".to_owned(),
                data,
                native: Some(json!({ "provider": "claude", "thread": self.session })),
                images: Vec::new(),
            });
        }
        if !clean && !interrupted {
            let failure = if let Some(version) = &self.outdated {
                RunFailure::generic(FailureClass::RuntimeUnavailable, false, format!(
                    "这台机器上的 Claude Code 是 {version}，版本太旧。请更新到 {CLAUDE_MINIMUM_VERSION} 或更新的版本，再重新发送。"
                ))
            } else if self.auth_failed {
                RunFailure::generic(FailureClass::RuntimeUnavailable, false, AUTH_FAILED)
            } else {
                self.ending.failure()
            };
            self.send(TurnEvent::Failed {
                class: failure.class.as_str().to_owned(),
                retryable: failure.retryable,
                message: failure.message.clone(),
            });
            return Err(AdapterError::Failed(RuntimeId::Claude, failure));
        }
        let last = self.ending.result.as_ref().and_then(|r| r["result"].as_str()).filter(|t| !t.is_empty());
        let text = match last {
            Some(text) if clean => text.to_owned(),
            _ => std::mem::take(&mut self.text),
        };
        self.send(TurnEvent::Completed {
            text: text.clone(),
            native_session_id: self.session.clone(),
            interrupted,
        });
        Ok(TurnResult { text, native_session_id: self.session, interrupted })
    }
}
