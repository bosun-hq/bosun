//! Questions that the agent does not wait for. The person's next message is the answer.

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

/// A follow-up question is open until the person's next message. The outcome of a subtask is no such message.
pub(super) fn settle(timeline: &mut [TimelineItemView]) {
    let mut replied = false;
    for item in timeline.iter_mut().rev() {
        match item {
            TimelineItemView::UserMessage { id, .. } => {
                replied |= !id.starts_with("itm_task_result_");
            }
            TimelineItemView::QuestionCard {
                follow_up: true,
                skipped: false,
                answered,
                ..
            } => *answered = replied,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str) -> TimelineItemView {
        TimelineItemView::UserMessage { id: id.into(), text: "x".into(), attachments: vec![], files: vec![], steer: false, via: None, ts_ms: 1 }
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
            ts_ms: 1,
        }
    }

    fn answered(mut timeline: Vec<TimelineItemView>) -> bool {
        settle(&mut timeline);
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
