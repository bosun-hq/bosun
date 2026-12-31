//! Questions that the agent does not wait for (protocol §3.3, `delivery: "follow_up"`). The reply reaches the agent as an
//! ordinary message. The message names the question it answers, so that no other message closes it.

use serde_json::{json, Value};

use crate::approvals::{same_bind, validate_question_answers, AnswerCommand, QuestionAnswerEntry, QuestionDef};
use crate::engine::EngineShared;
use crate::protocol::RecordBody;

fn question(shared: &EngineShared, thread: &str, item: &str) -> Result<RecordBody, &'static str> {
    let stored = shared.events.latest_record_of_item(thread, item).map_err(|_| "unavailable")?.ok_or("unknown_request")?;
    let body: RecordBody = serde_json::from_str(&stored).map_err(|_| "unavailable")?;
    if body.kind != "question" || body.data["delivery"] != "follow_up" {
        return Err("unknown_request");
    }
    Ok(body)
}

/// It has no reply yet, and none waits in the queue.
fn check_open(shared: &EngineShared, thread: &str, body: &RecordBody) -> Result<(), &'static str> {
    let (_, rows) = shared.queue_store.list_pending(thread).map_err(|_| "unavailable")?;
    let waits = rows.iter().any(|row| {
        serde_json::from_str::<Value>(&row.payload_json).is_ok_and(|payload| payload["answers"]["question"] == body.item.as_str())
    });
    if body.status != "completed" || !body.data["resolution"].is_null() || waits { Err("stale_question") } else { Ok(()) }
}

/// Checks the `answers` of a `send`, and returns them as the message keeps them: with the text of the questions, so that
/// the message can be read without the question.
pub(crate) fn admit(shared: &EngineShared, thread: &str, answers: &Value) -> Result<Value, &'static str> {
    let item = answers["question"].as_str().ok_or("invalid")?;
    let answer: std::collections::BTreeMap<String, QuestionAnswerEntry> =
        serde_json::from_value(answers["answer"].clone()).map_err(|_| "invalid")?;
    let body = question(shared, thread, item)?;
    check_open(shared, thread, &body)?;
    let asked: Vec<QuestionDef> = serde_json::from_value(body.data["questions"].clone()).map_err(|_| "unavailable")?;
    validate_question_answers(&asked, &answer)?;
    let questions: Vec<Value> = asked.iter()
        .map(|q| json!({ "id": q.id, "header": q.header.as_deref().unwrap_or_default(), "prompt": q.prompt }))
        .collect();
    Ok(json!({ "question": item, "questions": questions, "answer": answer }))
}

/// The person rewrote a reply that still waits. What they picked no longer says what the agent gets.
pub(crate) fn rewritten(answers: &mut Value, text: &str) {
    let ids: Vec<String> = answers["questions"].as_array().into_iter().flatten()
        .filter_map(|q| q["id"].as_str().map(str::to_owned)).collect();
    answers["answer"] = match ids.as_slice() {
        [id] => json!({ id: { "selected": [], "other": text, "note": null } }),
        _ => json!({}),
    };
}

/// The message with the reply is with the agent now, which settles its question.
pub(crate) fn delivered(shared: &EngineShared, thread: &str, message: &str, from: &Value, answers: &Value, at: i64) {
    let Some(mut body) = answers["question"].as_str().and_then(|item| question(shared, thread, item).ok()) else { return };
    if !body.data["resolution"].is_null() {
        return;
    }
    body.data["answer"] = answers["answer"].clone();
    body.data["resolution"] = json!({ "by": from, "at": at, "message": message });
    if let Err(err) = shared.emit_thread_record(thread, &body) {
        tracing::warn!(%thread, error = %err, "the reply to a question was not noted on it");
    }
}

/// Closes such a question without a reply. The agent hears nothing of it. None when `cmd` is about another question.
pub(crate) fn dismiss(shared: &EngineShared, cmd: &AnswerCommand, by: &str, at: i64) -> Option<Result<(), &'static str>> {
    let mut body = match question(shared, &cmd.thread, &cmd.item) {
        Ok(body) => body,
        Err(_) => return None,
    };
    let bound = body.data["request"] == cmd.request.as_str()
        && body.data["bind"].as_str().is_some_and(|bind| same_bind(bind, &cmd.bind));
    // A reply to it is a message, never an `answer`.
    if !cmd.decline || !bound {
        return Some(Err("stale_question"));
    }
    if let Err(reason) = check_open(shared, &cmd.thread, &body) {
        return Some(Err(reason));
    }
    body.status = "declined".to_owned();
    body.data["resolution"] = json!({ "by": by, "at": at, "declined": true });
    Some(shared.emit_thread_record(&cmd.thread, &body).map(|_| ()).map_err(|_| "unavailable"))
}
