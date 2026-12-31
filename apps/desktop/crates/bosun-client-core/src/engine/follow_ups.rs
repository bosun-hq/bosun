//! Questions that the agent does not wait for. A message of the person is the answer.

use super::*;

/// The message that answers a follow-up question, as in `followUpReply` of the TypeScript client.
pub(super) fn reply(questions: &[Value], answers: &BTreeMap<String, QuestionAnswer>) -> String {
    let replies: Vec<(&str, String)> = questions
        .iter()
        .filter_map(|q| {
            let answer = answers.get(q.get("id")?.as_str()?)?;
            let other = answer.other.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let reply = answer.selected.iter().map(String::as_str).chain(other).collect::<Vec<_>>();
            (!reply.is_empty()).then(|| (q["prompt"].as_str().unwrap_or_default(), reply.join("，")))
        })
        .collect();
    match (questions.len(), replies.as_slice()) {
        (1, [(_, reply)]) => reply.clone(),
        _ => replies.iter().map(|(prompt, reply)| format!("{prompt}\n{reply}")).collect::<Vec<_>>().join("\n\n"),
    }
}

/// The question that a message says it answers. Anything else in the field is not shown.
pub(super) fn answers_of(data: &Value) -> Option<Value> {
    let answers = &data["answers"];
    (answers["question"].is_string() && answers["questions"].is_array() && answers["answer"].is_object()).then(|| answers.clone())
}

/// A follow-up question is open until a message answers it by its ID. The machines of before did not say which question a
/// message answers: there the person's next message closes it. The outcome of a subtask is no such message.
pub(super) fn settle(timeline: &mut [TimelineItemView], queued: &[QueuedMessageView]) {
    let named: HashSet<String> = timeline
        .iter()
        .filter_map(|item| match item {
            TimelineItemView::UserMessage { answers, .. } => answers.as_ref(),
            _ => None,
        })
        .chain(queued.iter().filter_map(|message| message.answers.as_ref()))
        .filter_map(|answers| answers["question"].as_str().map(str::to_owned))
        .collect();
    let mut replied = false;
    for item in timeline.iter_mut().rev() {
        match item {
            TimelineItemView::UserMessage { id, .. } => {
                replied |= !id.starts_with("itm_task_result_");
            }
            TimelineItemView::QuestionCard {
                id,
                follow_up: true,
                skipped: false,
                answered,
                linked,
                resolved_at,
                ..
            } => *answered = resolved_at.is_some() || named.contains(id) || (!*linked && replied),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str) -> TimelineItemView {
        TimelineItemView::UserMessage { id: id.into(), text: "x".into(), attachments: vec![], files: vec![], steer: false, via: None, answers: None, ts_ms: 1 }
    }

    fn question(follow_up: bool) -> TimelineItemView {
        TimelineItemView::QuestionCard {
            id: "q".into(),
            request_id: "q".into(),
            bind: None,
            prompt: "Color?".into(),
            multi_select: false,
            options: vec![],
            questions: vec![],
            selected: vec![],
            freeform_answer: None,
            answers: Default::default(),
            answered: true,
            skipped: false,
            follow_up,
            linked: false,
            resolved_at: None,
            ts_ms: 1,
        }
    }

    fn answered(mut timeline: Vec<TimelineItemView>) -> bool {
        settle(&mut timeline, &[]);
        timeline
            .iter()
            .any(|item| matches!(item, TimelineItemView::QuestionCard { answered: true, .. }))
    }

    #[test]
    fn a_follow_up_is_open_until_the_persons_next_message() {
        assert!(!answered(vec![message("itm_1"), question(true)]));
        assert!(!answered(vec![question(true), message("itm_task_result_tsk_1.a1")]));
        assert!(answered(vec![question(true), message("itm_2")]));
        assert!(answered(vec![question(false)]));
    }

    #[test]
    fn a_linked_question_is_open_until_a_message_names_it() {
        let linked = || {
            let mut item = question(true);
            if let TimelineItemView::QuestionCard { linked, .. } = &mut item {
                *linked = true;
            }
            item
        };
        let naming = |id: &str| {
            let mut item = message("itm_2");
            if let TimelineItemView::UserMessage { answers, .. } = &mut item {
                *answers = answers_of(&json!({ "answers": { "question": id, "questions": [], "answer": {} } }));
            }
            item
        };
        assert!(!answered(vec![linked(), message("itm_2")]));
        assert!(!answered(vec![linked(), naming("other")]));
        assert!(answered(vec![linked(), naming("q")]));
        // While the reply waits in the queue, too. Taken back, it answers nothing.
        let waiting = QueuedMessageView {
            id: "m".into(), text: "x".into(), attachment_count: 0, queued_at_ms: 2,
            answers: Some(json!({ "question": "q" })),
        };
        let mut timeline = vec![linked()];
        settle(&mut timeline, &[waiting]);
        assert!(matches!(timeline[0], TimelineItemView::QuestionCard { answered: true, .. }));
        settle(&mut timeline, &[]);
        assert!(matches!(timeline[0], TimelineItemView::QuestionCard { answered: false, .. }));
    }

    #[test]
    fn the_answer_names_the_questions_only_when_there_are_several() {
        let questions = [json!({ "id": "a", "prompt": "Color?" }), json!({ "id": "b", "prompt": "Size?" })];
        let answer = |selected: &[&str], other: Option<&str>| QuestionAnswer {
            selected: selected.iter().map(|s| (*s).to_owned()).collect(),
            other: other.map(str::to_owned),
        };
        let one = BTreeMap::from([("a".to_owned(), answer(&["Blue"], Some(" dark ")))]);
        assert_eq!(reply(&questions[..1], &one), "Blue，dark");
        let mut both = one;
        both.insert("b".into(), answer(&[], Some("M")));
        assert_eq!(reply(&questions, &both), "Color?\nBlue，dark\n\nSize?\nM");
    }
}
