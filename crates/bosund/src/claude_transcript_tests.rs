use super::*;

const SESSION: &str = "0f0e0d0c-0b0a-4908-8706-050403020100";
/// What `forkSession` of the Agent SDK 0.3.332 wrote for two of the sessions, with the title "Fixture fork".
const SDK_COPIES: [(&str, &str); 2] = [
    (
        include_str!("../../../apps/bosund/src/native-history/fixtures/claude-2.1.358.jsonl"),
        include_str!("../../../apps/bosund/src/native-history/fixtures/claude-sdk-0.3.332-fork.jsonl"),
    ),
    (
        include_str!("../tests/fixtures/claude-2.1.358/compacted.jsonl"),
        include_str!("../tests/fixtures/claude-2.1.358/compacted-sdk-0.3.332-fork.jsonl"),
    ),
];
/// Files that Claude Code 2.1.358 wrote, with long texts cut and other paths, and how many rows of the
/// conversation they have.
const REAL: [(&str, &str, usize); 5] = [
    // Two tools at once, a long result, an edited file, a thought.
    ("terminal", include_str!("../tests/fixtures/claude-2.1.358/terminal.jsonl"), 34),
    // A rewind that replaced the first turn by a summary, and a turn after it.
    ("compacted", include_str!("../tests/fixtures/claude-2.1.358/compacted.jsonl"), 37),
    // `claude -p` with a subagent.
    ("print", include_str!("../tests/fixtures/claude-2.1.358/print.jsonl"), 17),
    // A prompt that was taken back, and a tool that was interrupted.
    ("interrupted", include_str!("../tests/fixtures/claude-2.1.358/interrupted.jsonl"), 23),
    // `/branch`, after a tool went into a directory below.
    ("branched", include_str!("../tests/fixtures/claude-2.1.358/branched.jsonl"), 44),
];

fn id_of(transcript: &Transcript) -> String {
    transcript.conversation()[0]["sessionId"].as_str().unwrap().to_owned()
}

fn from_rows(rows: &[Value]) -> Transcript {
    Transcript::parse(&rows.iter().map(|row| format!("{row}\n")).collect::<String>()).unwrap()
}

/// The rows with places instead of the ids that a copy makes up, and without its times.
fn comparable(text: &str) -> Vec<Value> {
    let transcript = Transcript::parse(text).unwrap();
    let mut text = text.replace(&id_of(&transcript), "SESSION");
    for (at, row) in transcript.rows.iter().enumerate() {
        if let Some(id) = row["uuid"].as_str() {
            text = text.replace(id, &format!("ROW-{at}"));
        }
    }
    text = text.replace(transcript.rows.last().unwrap()["timestamp"].as_str().unwrap(), "NOW");
    text.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

fn row(role: &str, id: &str, parent: Option<&str>) -> Value {
    json!({
        "parentUuid": parent, "type": role, "uuid": id, "sessionId": SESSION,
        "timestamp": "2026-11-23T00:00:01.000Z", "message": { "role": role, "content": id },
    })
}

#[test]
fn the_copy_is_the_one_of_the_agent_sdk() {
    for (source, copy) in SDK_COPIES {
        let source = Transcript::parse(source).unwrap();
        let origin = id_of(&source);
        let text = source.copy(&origin, &uuid_v4(), "Fixture fork").unwrap();
        assert_eq!(comparable(&text), comparable(copy));
        let copy = Transcript::parse(copy).unwrap();
        assert!(copy.continues(&id_of(&copy), &source, &origin, "Fixture fork"));
    }
}

#[test]
fn a_real_session_is_copied_with_the_whole_conversation() {
    for (name, text, rows) in REAL {
        let source = Transcript::parse(text).unwrap();
        let (origin, id) = (id_of(&source), uuid_v4());
        assert_eq!(source.conversation().len(), rows, "{name}");
        assert!(source.can_branch(&origin), "{name}");
        let text = source.copy(&origin, &id, "marker").unwrap();
        let branch = Transcript::parse(&text).unwrap();
        assert!(branch.continues(&id, &source, &origin, "marker"), "{name}");
        // Said once more without the comparison under test.
        let told = |transcript: &Transcript| {
            let part = |row: &&Value| json!([row["type"], row["subtype"], row["message"], row["attachment"], row["isMeta"]]);
            transcript.conversation().iter().map(part).collect::<Vec<_>>()
        };
        assert_eq!(told(&branch), told(&source), "{name}");
        // A branch can be branched as well.
        assert!(branch.can_branch(&id), "{name}");
        for at in 0..branch.rows.len() {
            let mut less = branch.rows.clone();
            less.remove(at);
            assert!(!from_rows(&less).continues(&id, &source, &origin, "marker"), "{name} without row {at}");
        }
    }
}

#[test]
fn a_copy_that_lost_or_changed_something_is_not_a_branch() {
    let (first, second) = (uuid_v4(), uuid_v4());
    let mut last = row("assistant", &second, Some(&first));
    last["logicalParentUuid"] = json!(first);
    let source = from_rows(&[row("user", &first, None), last]);
    let id = uuid_v4();
    let branch = Transcript::parse(&source.copy(SESSION, &id, "marker").unwrap()).unwrap().rows;
    let is_branch = |rows: &[Value], marker: &str| from_rows(rows).continues(&id, &source, SESSION, marker);
    assert!(is_branch(&branch, "marker"));
    assert!(!is_branch(&branch, "another marker"));
    for (key, value) in [
        ("isSidechain", json!(true)),
        ("requestSessionId", json!(id)),
        ("logicalParentUuid", json!(null)),
        ("parentUuid", json!(uuid_v4())),
        ("message", json!({ "role": "assistant", "content": "changed" })),
        ("forkedFrom", json!({ "sessionId": SESSION, "messageUuid": first })),
        ("slug", json!("a-plan")),
        ("extra", json!(1)),
    ] {
        let mut changed = branch.clone();
        changed[1][key] = value;
        assert!(!is_branch(&changed, "marker"), "{key}");
    }
}

#[test]
fn the_links_of_a_compaction_must_follow() {
    let source = Transcript::parse(SDK_COPIES[1].0).unwrap();
    let branch = Transcript::parse(SDK_COPIES[1].1).unwrap();
    let (origin, id) = (id_of(&source), id_of(&branch));
    let at = |rows: &[Value]| rows.iter().position(|row| row["subtype"] == "compact_boundary").unwrap();
    let old = &source.rows[at(&source.rows)]["compactMetadata"];
    for part in ["preservedSegment", "preservedMessages"] {
        let mut rows = branch.rows.clone();
        let at = at(&rows);
        rows[at]["compactMetadata"][part] = old[part].clone();
        assert!(!from_rows(&rows).continues(&id, &source, &origin, "Fixture fork"), "{part}");
    }
}

#[test]
fn a_session_that_a_branch_cannot_tell_again_is_refused() {
    let (first, second, third) = (uuid_v4(), uuid_v4(), uuid_v4());
    let call = json!([{ "type": "tool_use", "id": "toolu_1", "name": "Edit", "input": {} }]);
    let result = json!([{ "type": "tool_result", "tool_use_id": "toolu_1", "content": "done" }]);
    let mut rows = vec![row("user", &first, None), row("assistant", &second, Some(&first)), row("user", &third, Some(&second))];
    rows[1]["message"]["content"] = call;
    rows[2]["message"]["content"] = result;
    let can_branch = |rows: &[Value]| from_rows(rows).can_branch(SESSION);
    assert!(can_branch(&rows));
    let with = |row: Value| [&rows[..], &[row]].concat();
    let without_result = |row: Value| [&rows[..2], &[row]].concat();
    let leaf = |id: &str| json!({ "type": "last-prompt", "leafUuid": id, "explicit": true, "sessionId": SESSION });

    // Rows that are left out, as long as the model misses nothing.
    let started = json!({ "type": "call-started", "toolUseId": "toolu_1", "sessionId": SESSION });
    let declined = json!({ "type": "declined-call", "call": { "id": "toolu_1" }, "sessionId": SESSION });
    for row in [started.clone(), declined.clone()] {
        assert!(can_branch(&with(row.clone())), "{row}");
        assert!(!can_branch(&without_result(row.clone())), "{row}");
    }
    assert!(can_branch(&with(json!({ "type": "mode", "mode": "normal" }))));
    assert!(!can_branch(&with(json!({ "type": "mode", "mode": "coordinator" }))));
    for id in [third.as_str(), &uuid_v4(), "00000000-0000-0000-0000-000000000000"] {
        assert!(can_branch(&with(leaf(id))), "goes on at {id}");
    }
    assert!(!can_branch(&with(leaf(&first))), "rewound");
    // Then the person wrote something else there.
    let mut other = with(leaf(&first));
    let fourth = uuid_v4();
    other.push(row("user", &fourth, Some(&first)));
    other.push(leaf(&fourth));
    assert!(can_branch(&other));

    let attachment = json!({
        "type": "attachment", "attachment": { "type": "queued_command", "prompt": "x" }, "uuid": uuid_v4(),
        "parentUuid": third, "sessionId": SESSION, "timestamp": "2026-11-23T00:00:01.000Z",
    });
    assert!(can_branch(&with(attachment.clone())));
    let changed = |path: &str, key: &str, value: Value| {
        let mut row = attachment.clone();
        row.pointer_mut(path).unwrap()[key] = value;
        row
    };
    let system = |subtype: &str, more: Value| {
        let mut row = changed("", "subtype", json!(subtype));
        row["type"] = json!("system");
        row["compactMetadata"] = more;
        row
    };
    assert!(can_branch(&with(system("compact_boundary", json!({ "trigger": "auto" })))));
    for (name, row) in [
        ("unknown kind", changed("", "type", json!("context-collapse"))),
        ("progress", changed("", "type", json!("progress"))),
        ("replaced results", json!({ "type": "content-replacement", "sessionId": SESSION, "replacements": [] })),
        ("subagent", changed("", "isSidechain", json!(true))),
        ("teammate", changed("", "teamName", json!("a team"))),
        ("another session", changed("", "sessionId", json!(uuid_v4()))),
        ("the same id twice", changed("", "uuid", json!(first))),
        ("no id", changed("", "uuid", json!(null))),
        ("missing parent", changed("", "parentUuid", json!(uuid_v4()))),
        ("unknown link", changed("/attachment", "source_uuid", json!(first))),
        ("odd origin", changed("", "forkedFrom", json!({ "sessionId": SESSION }))),
        ("a model that refused", system("model_refusal_fallback", json!(null))),
        ("a summary in the middle of a turn", system("compact_boundary", json!({ "runningTurnSends": [] }))),
        ("a summary that keeps missing rows", system("compact_boundary", json!({ "preservedMessages": { "uuids": [uuid_v4()] } }))),
        ("settings of another session", json!({ "type": "atis-latch", "atis": "", "sessionId": uuid_v4() })),
        ("odd settings", json!({ "type": "tools-used", "tools": [1], "sessionId": SESSION })),
    ] {
        assert!(!can_branch(&with(row)), "{name}");
    }
}

#[test]
fn a_branch_keeps_the_last_settings() {
    let first = uuid_v4();
    let tools = |tools: Value| json!({ "type": "tools-used", "tools": tools, "sessionId": SESSION });
    let source = from_rows(&[tools(json!(["Read"])), row("user", &first, None), tools(json!(["Read", "Bash"]))]);
    let id = uuid_v4();
    let branch = Transcript::parse(&source.copy(SESSION, &id, "marker").unwrap()).unwrap();
    assert_eq!(branch.rows[1], json!({ "type": "tools-used", "tools": ["Read", "Bash"], "sessionId": id }));
    assert_eq!(branch.rows.len(), 3);
}
