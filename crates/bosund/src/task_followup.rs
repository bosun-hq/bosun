//! Messages from a parent thread to its running or finished subtask, on this and other machines.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::watch;

use crate::approvals::sha256_b64u;
use crate::crypto::{canonicalize_value, DeviceRole};
use crate::engine::EngineShared;
use crate::engine_dispatch::{publish_message, steer_message};
use crate::orchestration::{OrchestrationError, SubtaskRecord};
use crate::protocol::{PermissionMode, QueueVia, RuntimeId, TaskState};
use crate::queue::QueueEngine;
use crate::task_refs;
use crate::task_mcp::{request_tool_approval, ActiveTurnBinding, MAX_SPAWN_TEXT_BYTES};
use crate::thread_ops::permission_mode_wire_str;
use crate::upgrade::DirectRouteTarget;

const ANSWER_TIMEOUT: Duration = Duration::from_secs(15);

type Refusal = &'static str;

pub(crate) fn takes_follow_ups(state: TaskState) -> bool {
    matches!(
        state,
        TaskState::Running
            | TaskState::WaitingInput
            | TaskState::WaitingApproval
            | TaskState::Stalled
            | TaskState::Paused
            | TaskState::Done
    )
}

/// Sends a command to another machine and waits for its answer.
pub(crate) async fn ask(
    shared: &EngineShared,
    route: DirectRouteTarget,
    machine: &str,
    command: &str,
    body: &Value,
) -> Result<Value, Refusal> {
    ask_for(shared, route, machine, command, body, ANSWER_TIMEOUT).await
}

/// Like `ask`, for an answer that takes the other machine a while.
pub(crate) async fn ask_for(
    shared: &EngineShared,
    route: DirectRouteTarget,
    machine: &str,
    command: &str,
    body: &Value,
    timeout: Duration,
) -> Result<Value, Refusal> {
    let answer = crate::peer_commands::expect_answer(shared, machine, command);
    shared.send_peer_command_on(route, machine, command, body, shared.checkpoint())?;
    match tokio::time::timeout(timeout, answer).await {
        Ok(Ok(result)) => Ok(result),
        _ => Err("delivery_unknown"),
    }
}

struct FollowUp<'a> {
    text: &'a str,
    refs: &'a [String],
    item: String,
    from: &'a str,
    origin: &'a str,
    /// Run to steer. A queued message has none.
    steer: Option<&'a str>,
}

/// Puts a follow-up into the child's thread on this machine.
async fn deliver(
    shared: &EngineShared,
    queue: &Arc<QueueEngine>,
    task: &SubtaskRecord,
    message: FollowUp<'_>,
) -> Result<&'static str, Refusal> {
    let thread = &task.child_thread;
    let _guard = queue.lock_mutation(thread).await;
    let mut payload = json!({
        "text": message.text,
        "refs": task_refs::to_json(message.refs),
        "item": message.item,
        "from": message.from,
        "origin": message.origin,
        "delivery": if message.steer.is_some() { "steer" } else { "queue" },
        "taskId": task.task_id,
        "attemptId": task.attempt_id,
        "signedQueue": true,
    });
    if let Some(run) = message.steer {
        steer_message(shared, queue, thread, &payload, run, None).await?;
        return Ok("applied");
    }
    let running = shared.threads.lock().unwrap().get(thread).is_some_and(|st| st.active_run.is_some());
    let waits = running || shared.limits.is_waiting(thread) || queue.depth(thread).unwrap_or(0) > 0;
    payload["signedQueue"] = json!(waits);
    let stored = queue
        .store()
        .enqueue_idempotent(thread, &payload.to_string(), QueueVia::Agent, &message.item, None);
    let Ok((ack, true)) = stored else {
        return Err("unavailable");
    };
    let status = if waits { "pending" } else { "completed" };
    if publish_message(shared, thread, &payload, ack.queue_seq, status, None).is_err() {
        let _ = queue.remove(thread, &ack.id);
        return Err("unavailable");
    }
    queue.wake_pump(thread);
    Ok(if waits { "queued" } else { "dispatched" })
}

/// The agent's `send_to_task`.
pub(crate) async fn send_tool(
    shared: &EngineShared,
    caller: &ActiveTurnBinding,
    turn_ended: watch::Receiver<Option<&'static str>>,
    mode: PermissionMode,
    args: &Value,
) -> Result<Value, (Refusal, &'static str)> {
    if mode == PermissionMode::ReadOnly {
        return Err(("read_only", "Cannot message subtasks in read_only mode"));
    }
    let orch = shared.current_orchestrator().ok_or(("unavailable", "Orchestrator unavailable"))?;
    let task = args["task"].as_str().ok_or(("invalid", "task is required"))?;
    let text = args["text"]
        .as_str()
        .filter(|text| !text.trim().is_empty() && text.len() <= MAX_SPAWN_TEXT_BYTES)
        .ok_or(("invalid", "non-empty text is required"))?;
    let refs = task_refs::chosen(shared, &caller.thread_id, args.get("refs"))
        .map_err(|code| (code, "refs must name references captured in this thread"))?;
    let steer = match args["delivery"].as_str() {
        Some("steer") => true,
        Some("queue") => false,
        Some(_) => return Err(("invalid", "delivery must be queue or steer")),
        None => args["steer"].as_bool().unwrap_or(false),
    };
    let task = orch
        .get_task(task)
        .filter(|task| task.root_thread == caller.thread_id)
        .ok_or(("unknown_task", "The task does not belong to this thread"))?;
    let meta = orch.task_meta(&task.task_id);
    let run = meta.as_ref().and_then(|meta| meta.child_run.clone());
    let reply = |outcome: &str, run: Option<&str>| {
        let mut reply = json!({
            "task": task.task_id,
            "attempt": task.attempt_id,
            "childThread": task.child_thread,
            "outcome": outcome,
        });
        if let Some(run) = run {
            reply["run"] = json!(run);
        }
        reply
    };
    let expected = args["expectedRun"].as_str().map(str::to_owned).or_else(|| run.clone());
    if steer && (!matches!(task.state, TaskState::Running | TaskState::Stalled) || run.is_none() || expected != run) {
        return Ok(reply("stale_run", None));
    }
    // A child that has not started yet still reads its queue after the first message.
    let queued_here = task.state == TaskState::Accepted && task.target_machine == shared.identity.device;
    if !takes_follow_ups(task.state) && !queued_here {
        return Ok(reply("closed", None));
    }
    let steer = expected.as_deref().filter(|_| steer);
    // Codex has already asked in its own prompt. Claude leaves Bosun's tools to the daemon.
    let codex = shared.threads.lock().unwrap().get(&caller.thread_id).is_some_and(|st| st.runtime == RuntimeId::Codex);
    if mode == PermissionMode::ApprovalRequired && !codex {
        let mut input = json!({
            "task": task.task_id,
            "text": text,
            "refs": task_refs::to_json(&refs),
            "delivery": if steer.is_some() { "steer" } else { "queue" },
            "target": task.target_machine,
            "attempt": task.attempt_id,
            "run": run,
            "project": meta.as_ref().map(|meta| &meta.project),
            "runtime": task.runtime.as_str(),
            "mode": permission_mode_wire_str(task.mode),
            "model": task.model,
            "childThread": task.child_thread,
        });
        if let Some(run) = steer {
            input["expectedRun"] = json!(run);
        }
        input["digest"] = json!(sha256_b64u(&canonicalize_value(&input).unwrap_or_default()));
        if !request_tool_approval(shared, caller, turn_ended, "send_to_task", input, None, None, None).await {
            return Err(("declined", "The message was declined or cancelled"));
        }
        // The approval covers this attempt and this run only.
        let same = orch.get_task(&task.task_id).is_some_and(|now| {
            now.attempt_id == task.attempt_id
                && (takes_follow_ups(now.state) || queued_here && now.state == TaskState::Accepted)
                && (steer.is_none() || matches!(now.state, TaskState::Running | TaskState::Stalled))
        }) && orch.task_meta(&task.task_id).and_then(|meta| meta.child_run) == run;
        if !same {
            return Err(("declined", "The task changed while the user was asked"));
        }
    }
    if task.target_machine == shared.identity.device {
        let queue = shared.current_queue_engine().ok_or(("unavailable", "Queue engine unavailable"))?;
        let shared_refs = refs.iter().filter_map(|id| Some((id.clone(), shared.stored_ref(id)?)));
        task_refs::share(shared, &task.child_thread, shared_refs);
        let message = FollowUp {
            text,
            refs: &refs,
            item: crate::runtimes::new_interaction_id("itm"),
            from: &caller.thread_id,
            origin: "agent",
            steer,
        };
        return match deliver(shared, &queue, &task, message).await {
            Ok(outcome) => Ok(reply(outcome, steer)),
            Err(outcome) => Ok(reply(outcome, None)),
        };
    }
    let mut body = json!({
        "op": "task_send",
        "task": task.task_id,
        "attempt": task.attempt_id,
        "text": text,
        "refs": task_refs::to_wire(shared, &task.target_machine, &refs),
        "delivery": if steer.is_some() { "steer" } else { "queue" },
        "origin": "agent",
    });
    if let Some(run) = steer {
        body["expectedRun"] = json!(run);
    }
    let command = format!("cmd_task_send_{}", crate::service::uuid_v4());
    let route = shared.thread_route(&caller.thread_id);
    let answer = ask(shared, route, &task.target_machine, &command, &body).await;
    // Without an answer the message may still arrive.
    if answer.as_ref().map_or_else(|code| *code == "delivery_unknown", |result| result["outcome"] == "accepted") {
        crate::task_integration::followed_up(shared, &orch, &task);
    }
    match answer {
        Ok(result) if result["outcome"] == "accepted" => Ok(reply(
            result["disposition"].as_str().unwrap_or("queued"),
            result["run"].as_str(),
        )),
        Ok(result) => Ok(reply(result["reason"].as_str().unwrap_or("rejected"), None)),
        Err(outcome) => Ok(reply(outcome, None)),
    }
}

/// The user sends the work of a finished subtask back to it. The same `item` arrives once.
pub(crate) async fn send_back(shared: &EngineShared, task: &SubtaskRecord, text: &str, item: String) -> Result<(), Refusal> {
    if task.target_machine == shared.identity.device {
        let queue = shared.current_queue_engine().ok_or("unavailable")?;
        if crate::repeats::answer(shared, &queue, &task.child_thread, &item, None).await.is_some() {
            return Ok(());
        }
        let message = FollowUp { text, refs: &[], item, from: &task.root_thread, origin: "agent", steer: None };
        return deliver(shared, &queue, task, message).await.map(drop);
    }
    let body = json!({
        "op": "task_send", "task": task.task_id, "attempt": task.attempt_id, "text": text, "refs": [], "delivery": "queue", "origin": "agent",
    });
    let route = shared.thread_route(&task.root_thread);
    let answer = ask(shared, route, &task.target_machine, &format!("cmd_task_send_{item}"), &body).await?;
    if answer["outcome"] == "accepted" { Ok(()) } else { Err("unavailable") }
}

/// Handles `task_send` for a child on this machine, from its parent's machine or from a client.
pub(crate) async fn receive(
    shared: &EngineShared,
    queue: &Arc<QueueEngine>,
    sender: &str,
    role: DeviceRole,
    command: &str,
    body: &Value,
) -> Result<(String, &'static str, Option<String>), Refusal> {
    let text = body["text"].as_str().filter(|text| !text.trim().is_empty()).ok_or("invalid")?;
    let id = body["task"].as_str().or_else(|| body["taskId"].as_str()).ok_or("invalid")?;
    let orch = shared.current_orchestrator().ok_or("unavailable")?;
    let task = orch.get_task(id).ok_or("unknown_task")?;
    let is_client = role == DeviceRole::Client;
    if !is_client && task.source_machine != sender {
        return Err("denied");
    }
    let item = crate::repeats::message_item(shared, sender, command)?;
    let expected = body["expectedRun"].as_str();
    if let Some(answer) = crate::repeats::answer(shared, queue, &task.child_thread, &item, expected).await {
        let run = expected.filter(|_| answer == Ok("applied")).map(str::to_owned);
        return Ok((task.child_thread, answer?, run));
    }
    if body["attempt"].as_str().is_some_and(|attempt| attempt != task.attempt_id)
        || body["thread"].as_str().is_some_and(|thread| thread != task.child_thread && thread != task.root_thread)
        || body["parentThread"].as_str().is_some_and(|thread| thread != task.root_thread)
    {
        return Err("stale_attempt");
    }
    if task.target_machine != shared.identity.device {
        return Err("invalid");
    }
    if task.state == TaskState::Cancelled {
        return Err("cancelled");
    }
    if let Some(question) = body["question"].as_str().filter(|_| is_client) {
        let (task, _) = orch.answer_question(&task.task_id, question, text, "the user").map_err(|err| match err {
            OrchestrationError::QuestionNotFound { .. } | OrchestrationError::QuestionAlreadyAnswered(_) => "stale_question",
            OrchestrationError::IllegalTransition { .. } => "closed",
            _ => "unavailable",
        })?;
        crate::engine::emit_task_card_if_tracked(shared, &orch, &task);
        shared.task_wait_notify.notify_waiters();
        return Ok((task.child_thread, "queued", None));
    }
    let steer = body["delivery"] == "steer" || body["steer"] == true;
    if !takes_follow_ups(task.state) && task.state != TaskState::Accepted {
        return Err("closed");
    }
    if shared.config.lock().unwrap().runtimes_off().iter().any(|rt| rt == task.runtime.as_str()) {
        return Err("runtime_unavailable");
    }
    if steer && task.state == TaskState::Paused {
        return Err("limited");
    }
    let active = shared.threads.lock().unwrap().get(&task.child_thread).and_then(|st| st.active_run.clone());
    let run = match (steer, body["expectedRun"].as_str()) {
        (false, _) => None,
        (true, None) => active,
        (true, Some(expected)) if active.as_deref() == Some(expected) => active,
        (true, Some(_)) => return Err("stale_run"),
    };
    if steer && run.is_none() {
        return Err("stale_run");
    }
    let refs = body.get("refs").cloned().unwrap_or_else(|| json!([]));
    if is_client && refs != json!([]) {
        return Err("unsupported_content");
    }
    let shared_refs = task_refs::from_wire(&refs, &task.root_thread, sender)?;
    let refs: Vec<String> = shared_refs.iter().map(|(id, _)| id.clone()).collect();
    task_refs::share(shared, &task.child_thread, shared_refs);
    let message = FollowUp {
        text,
        refs: &refs,
        item,
        from: if is_client { sender } else { &task.root_thread },
        origin: if is_client { "user" } else { "agent" },
        steer: run.as_deref(),
    };
    let disposition = deliver(shared, queue, &task, message).await?;
    Ok((task.child_thread, disposition, run))
}
