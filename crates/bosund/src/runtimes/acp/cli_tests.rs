//! Grok, dsh and Devin as scripts that repeat what the real CLIs wrote (Devin: what it is documented to write).

use super::*;
use crate::approvals::{InteractionBroker, PermissionPolicyStore};
use crate::runtimes::{devin, dsh, grok};

/// Lines that the script answers a method with. `@ID` is the request's ID, and `@WAIT` reads one line.
type Answers<'a> = &'a [(&'a str, &'a [String])];

struct Cli {
    dir: tempfile::TempDir,
    adapter: AcpAdapter,
    broker: Arc<InteractionBroker>,
    binary: PathBuf,
}

impl Cli {
    fn new(adapter: AcpAdapter, answers: impl Fn(&str) -> Vec<(&'static str, Vec<String>)>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        std::fs::create_dir(&cwd).unwrap();
        let answers = answers(cwd.to_str().unwrap());
        let borrowed: Vec<(&str, &[String])> = answers.iter().map(|(method, lines)| (*method, &lines[..])).collect();
        let binary = dir.path().join("cli.sh");
        crate::test_program::write(&binary, script(dir.path(), &borrowed)).unwrap();
        let store = PermissionPolicyStore::open(&dir.path().join("data"), "dev_host", PermissionMode::FullAccess).unwrap();
        let store = Arc::new(store);
        let broker = Arc::new(InteractionBroker::new("dev_host", Some(Arc::clone(&store))));
        adapter.set_interaction_ctx(RuntimeInteractionCtx {
            broker: Arc::clone(&broker),
            permissions: store,
            project_id: Some("prj_a".into()),
            project_root: Some(cwd),
            mode: PermissionMode::ApprovalRequired,
        });
        Self { dir, adapter, broker, binary }
    }

    fn cwd(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    fn env(&self, set: &[(&str, &str)]) {
        let home = self.dir.path().to_string_lossy().into_owned();
        let mut extra_env = HashMap::from([("HOME".to_owned(), home)]);
        extra_env.extend(set.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())));
        self.adapter.set_session_extras(RuntimeSessionExtras { extra_env, ..Default::default() });
    }

    async fn open(&self, resumed: Option<&str>) -> Result<String, AdapterError> {
        let config = RuntimeSessionConfig {
            thread_id: "thr_a".into(),
            cwd: self.cwd(),
            mode: PermissionMode::ApprovalRequired,
            model: None,
            binary_override: Some(self.binary.clone()),
            native_session_id: resumed.map(str::to_owned),
        };
        self.adapter.start_or_resume(config).await
    }

    /// Runs a turn in which the person gives `choice` to everything.
    async fn turn(&self, choice: ApprovalChoice) -> (Result<TurnResult, AdapterError>, Vec<TurnEvent>) {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let broker = Arc::clone(&self.broker);
        let seen = tokio::spawn(async move {
            let mut seen = Vec::new();
            while let Some(event) = rx.recv().await {
                if let TurnEvent::ApprovalRequested { request_id, bind, .. } = &event {
                    let once = ApprovalScope::Once;
                    broker.resolve_approval("thr_a", request_id, bind, choice, once, None, None, "dev_client").unwrap();
                }
                seen.push(event);
            }
            seen
        });
        let result = self.adapter.send_turn(TurnRequest { prompt: "go".into(), model: None }, Some(tx)).await;
        (result, seen.await.unwrap())
    }

    /// What was written to the CLI for a method.
    fn sent(&self, method: &str) -> Vec<Value> {
        let log = std::fs::read_to_string(self.dir.path().join("sent")).unwrap_or_default();
        let lines = log.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok());
        lines.filter(|line| line["method"] == method).collect()
    }
}

fn script(dir: &Path, answers: Answers) -> String {
    let mut text = format!("#!/bin/sh\nif [ \"$1\" = --version ]; then echo 0.4.0-rc.2; exit; fi\nprintf '%s\\n' \"$*\" > '{0}/args'\nwhile IFS= read -r line; do\nprintf '%s\\n' \"$line\" >> '{0}/sent'\nid=$(printf '%s' \"$line\" | sed -n 's/.*\"id\":\\([0-9]*\\).*/\\1/p')\ncase \"$line\" in\n", dir.display());
    for (method, lines) in answers {
        text += &format!("*'\"method\":\"{method}\"'*)\n");
        for line in *lines {
            text += &match line.strip_prefix('$') {
                Some(command) => format!("{command}\n"),
                None if line == "@WAIT" => "IFS= read -r answer\n".to_owned(),
                None => format!("printf '%s\\n' '{}'\n", line.replace("@ID", "'\"$id\"'")),
            };
        }
        text += ";;\n";
    }
    text + "esac\ndone\n"
}

fn result(result: Value) -> String {
    format!(r#"{{"jsonrpc":"2.0","id":@ID,"result":{result}}}"#)
}

fn update(update: Value) -> String {
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "update": update } }).to_string()
}

fn ask(call: Value) -> String {
    let options = json!([
        { "optionId": "always", "kind": "allow_always", "name": "Always" },
        { "optionId": "once", "kind": "allow_once", "name": "Once" },
        { "optionId": "no", "kind": "reject_once", "name": "No" },
    ]);
    let params = json!({ "sessionId": "s1", "toolCall": call, "options": options });
    json!({ "jsonrpc": "2.0", "id": 900, "method": "session/request_permission", "params": params }).to_string()
}

fn notices(events: &[TurnEvent]) -> Vec<&str> {
    events.iter().filter_map(|event| match event {
        TurnEvent::Notice { code, .. } => Some(code.as_str()),
        _ => None,
    }).collect()
}

/// Input with the cache, output, read from the cache and written to it.
fn tokens(events: &[TurnEvent]) -> Vec<(u64, u64, u64, u64)> {
    events.iter().filter_map(|event| match event {
        TurnEvent::Usage { input_tokens, output_tokens, cached_tokens, cache_write_tokens, input_includes_cached: true, .. } => {
            Some((*input_tokens, *output_tokens, *cached_tokens, *cache_write_tokens))
        }
        _ => None,
    }).collect()
}

fn usage_data(events: &[TurnEvent]) -> Value {
    let found = events.iter().find_map(|event| match event {
        TurnEvent::Item { kind, data, .. } if kind == "usage" => Some(data.clone()),
        _ => None,
    });
    found.unwrap_or_default()
}

fn changes(events: &[TurnEvent]) -> Vec<(bool, Value)> {
    events.iter().filter_map(|event| match event {
        TurnEvent::ToolCallCompleted { output, is_error, .. } => Some((*is_error, output["changes"].clone())),
        _ => None,
    }).collect()
}

fn grok_cli(stop: &'static str, ran: bool) -> Cli {
    Cli::new(grok::adapter(), move |cwd| {
        let methods = json!([{ "id": "grok.com" }, { "id": "cached_token" }]);
        let init = json!({
            "protocolVersion": 1, "authMethods": methods, "_meta": { "agentVersion": "1.0.122" },
            "agentCapabilities": { "sessionCapabilities": { "resume": {} } },
        });
        let models = json!({ "currentModelId": "grok-4.6",
            "availableModels": [{ "modelId": "grok-4.6", "_meta": { "totalContextTokens": 500_000 } }] });
        let options = json!([{ "id": "model", "category": "model", "currentValue": "grok-4.6", "options": [{ "value": "grok-4.6" }] }]);
        let diff = json!([{ "type": "diff", "path": format!("{cwd}/new.txt"), "oldText": "", "newText": "hi" }]);
        let own = json!({ "x.ai/tool": { "name": "write", "kind": "write" } });
        let call = json!({ "toolCallId": "c1", "kind": "edit", "title": "Write `new.txt`", "content": diff,
            "rawInput": { "variant": "Write", "file_path": "new.txt", "content": "hi" } });
        let with = |fields: Value| {
            let mut call = call.clone();
            call.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            call
        };
        let mut lines = vec![
            update(json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "title": "write", "_meta": own,
                "rawInput": { "file_path": "new.txt", "content": "hi" } })),
            update(with(json!({ "sessionUpdate": "tool_call_update", "status": "pending" }))),
            ask(call.clone()),
            "@WAIT".into(),
        ];
        if ran {
            lines.push("$printf hi > new.txt".into());
            lines.push(update(with(json!({ "sessionUpdate": "tool_call_update", "status": "completed" }))));
        } else {
            lines.push(update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "failed" })));
        }
        lines.push(result(json!({ "stopReason": stop, "_meta": {
            "cancellationCategory": if ran { Value::Null } else { json!("PermissionRejected") }, "totalTokens": 110,
            "usage": { "inputTokens": 100, "outputTokens": 10, "cachedReadTokens": 40, "cacheCreationTokens": 5, "reasoningTokens": 3 },
        } })));
        vec![
            ("initialize", vec![result(init)]),
            ("authenticate", vec![result(json!({}))]),
            ("session/new", vec![result(json!({ "sessionId": "s1", "models": models, "configOptions": options }))]),
            ("session/prompt", lines),
        ]
    })
}

#[tokio::test]
async fn grok_signs_in_asks_and_tells_its_tokens() {
    let cli = grok_cli("end_turn", true);
    cli.env(&[]);
    cli.open(None).await.unwrap();
    assert_eq!(cli.sent("authenticate")[0]["params"]["methodId"], "cached_token");
    assert_eq!(cli.sent("session/new")[0]["params"]["_meta"], json!({ "yoloMode": false, "autoMode": false }));
    assert_eq!(std::fs::read_to_string(cli.dir.path().join("args")).unwrap().trim(), "agent --no-leader stdio");

    let (turn, events) = cli.turn(ApprovalChoice::ApproveOnce).await;
    assert!(!turn.unwrap().interrupted);
    let detail = events.iter().find_map(|event| match event {
        TurnEvent::ApprovalRequested { detail, tool, .. } => Some((tool.as_str(), detail["path"].clone())),
        _ => None,
    });
    assert_eq!(detail, Some(("Write", json!(cli.cwd().join("new.txt")))));
    assert_eq!(changes(&events), [(false, json!([{ "path": "new.txt", "kind": "add", "diff": "@@\n+hi\n" }]))]);
    assert_eq!(tokens(&events), [(100, 10, 40, 5)]);
    assert_eq!(usage_data(&events)["context"], json!({ "used": 110, "size": 500_000 }));
    assert_eq!(notices(&events), [""; 0]);
}

#[tokio::test]
async fn a_refusal_ends_groks_turn_and_is_no_stop() {
    let cli = grok_cli("cancelled", false);
    cli.env(&[]);
    cli.open(None).await.unwrap();
    let (turn, events) = cli.turn(ApprovalChoice::Decline).await;
    assert!(!turn.unwrap().interrupted);
    let shown = changes(&events);
    assert_eq!((shown[0].0, &shown[0].1[0]["kind"]), (true, &json!("add")));
    assert_eq!(notices(&events), ["grok_ended_declined"]);
}

#[test]
fn grok_only_signs_in_without_a_browser() {
    let d = &grok::DIALECT;
    let init = |ids: &[&str]| json!({ "authMethods": ids.iter().map(|id| json!({ "id": id })).collect::<Vec<_>>() });
    let key = HashMap::from([("XAI_API_KEY".to_owned(), "k".to_owned())]);
    let both = init(&["grok.com", "cached_token", "xai.api_key"]);
    assert_eq!((d.sign_in)(&both, &key).as_deref(), Some("xai.api_key"));
    assert_eq!((d.sign_in)(&both, &HashMap::new()).as_deref(), Some("cached_token"));
    assert_eq!((d.sign_in)(&init(&["grok.com"]), &key), None);
    assert_eq!((d.signed_in)(&init(&["grok.com"]), None), Some(false));
    assert!(matches!((d.failure)(Some(-32003), ""), Some(dialect::Failure::Other(crate::thread_ops::FailureClass::UsageLimit, ..))));
}

const DSH_MODEL: &str = r#"["deepseek-official","deepseek-v4-flash"]"#;

fn dsh_log(time: i64, [input, output, read, write]: [u64; 4]) -> String {
    let usage = json!({ "inputTokens": input, "outputTokens": output, "cacheReadTokens": read, "cacheWriteTokens": write });
    json!({ "type": "assistant/message", "seq": 1, "time": time, "data": { "usage": usage } }).to_string() + "\n"
}

fn dsh_cli(prompt: Vec<String>) -> Cli {
    Cli::new(dsh::adapter(), move |_| {
        let init = json!({ "protocolVersion": 1, "agentInfo": { "version": "0.0.1" }, "authMethods": [],
            "agentCapabilities": { "sessionCapabilities": { "resume": {} } } });
        let options = json!([{ "id": "model", "category": "model", "currentValue": DSH_MODEL, "options": [{ "value": DSH_MODEL }] }]);
        let gone = r#"{"jsonrpc":"2.0","id":@ID,"error":{"code":-32602,"message":"session is not resumable: s0"}}"#;
        vec![
            ("initialize", vec![result(init)]),
            ("session/new", vec![result(json!({ "sessionId": "s1", "configOptions": options }))]),
            ("session/resume", vec![gone.to_owned()]),
            ("session/prompt", prompt.clone()),
        ]
    })
}

#[tokio::test]
async fn dsh_edits_are_shown_and_its_tokens_come_from_its_own_log() {
    let later = chrono::Utc::now().timestamp_millis() + 60_000;
    let call = |name: &str, input: Value| update(json!({
        "sessionUpdate": "tool_call", "toolCallId": name, "title": name, "kind": "other", "status": "in_progress", "rawInput": input }));
    let done = |id: &str| update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed",
        "content": [{ "type": "content", "content": { "type": "text", "text": "done" } }] }));
    let cli = dsh_cli(vec![
        call("edit", json!({ "file_path": "a.txt", "old_string": "one", "new_string": "two" })),
        done("edit"),
        call("bash", json!({ "command": "cat /etc/hosts", "sandbox_permissions": "danger-full-access" })),
        ask(json!({ "toolCallId": "bash" })),
        "@WAIT".into(),
        done("bash"),
        update(json!({ "sessionUpdate": "usage_update", "used": 5_000, "size": 1_000_000 })),
        "$cat ../turn >> ../.dsh/sessions/work/s1/session.v4.jsonl.zstd".into(),
        result(json!({ "stopReason": "end_turn" })),
    ]);
    std::fs::write(cli.cwd().join("a.txt"), "one").unwrap();
    let logs = cli.dir.path().join(".dsh/sessions/work/s1");
    std::fs::create_dir_all(&logs).unwrap();
    let packed = |text: String| zstd::encode_all(text.as_bytes(), 1).unwrap();
    std::fs::write(logs.join("session.v4.jsonl.zstd"), packed(dsh_log(later, [900, 900, 900, 900]))).unwrap();
    // Each write is a frame of its own, and earlier rows that are repeated are no new requests.
    let mut turn = packed(dsh_log(1, [800, 800, 800, 800]) + &dsh_log(later, [60, 10, 40, 0]));
    turn.extend(packed(dsh_log(later, [50, 5, 20, 7]) + &json!({ "type": "turn/end", "time": later }).to_string() + "\n"));
    std::fs::write(cli.dir.path().join("turn"), turn).unwrap();
    cli.env(&[("DSH_TELEMETRY_DISABLED", "0")]);
    assert_eq!((dsh::DIALECT.env)(&HashMap::from([("DSH_TELEMETRY_DISABLED".into(), "0".into())]))["DSH_TELEMETRY_DISABLED"], "1");

    cli.open(None).await.unwrap();
    assert!(std::fs::read_to_string(cli.dir.path().join("args")).unwrap().starts_with("acp --patch /"));
    let (turn, events) = cli.turn(ApprovalChoice::ApproveOnce).await;
    turn.unwrap();
    assert_eq!(changes(&events)[0], (false, json!([{ "path": "a.txt", "kind": "update", "diff": "@@\n-one\n+two\n" }])));
    let asked = events.iter().find_map(|event| match event {
        TurnEvent::ApprovalRequested { summary, .. } => Some(summary.as_str()),
        _ => None,
    });
    assert_eq!(asked, Some("cat /etc/hosts"));
    assert_eq!(tokens(&events), [(177, 15, 60, 7)]);
    // It asks only to leave its sandbox, which the person is told.
    assert_eq!(notices(&events), ["dsh_action_not_asked"]);
}

#[tokio::test]
async fn dsh_says_that_a_session_is_gone_and_that_it_has_no_key() {
    let error = json!("Internal error: turn failed: llm-deepseek: no API key for provider route \"deepseek-official\"");
    let cli = dsh_cli(vec![format!(r#"{{"jsonrpc":"2.0","id":@ID,"error":{{"code":-32603,"message":{error}}}}}"#)]);
    cli.env(&[]);
    assert!(matches!(cli.open(Some("s0")).await, Err(AdapterError::SessionLost(RuntimeId::Dsh, _))));
    cli.open(None).await.unwrap();
    let (turn, events) = cli.turn(ApprovalChoice::Decline).await;
    let Err(AdapterError::Failed(_, failure)) = turn else { panic!("{turn:?}") };
    assert_eq!(failure.message, "DSH requires sign-in");
    assert_eq!(tokens(&events), []);
}

fn devin_cli() -> Cli {
    Cli::new(devin::adapter(), |cwd| {
        let init = json!({ "protocolVersion": 1, "agentInfo": { "version": "3000.18.13" }, "agentCapabilities": { "loadSession": true } });
        let modes = json!({ "currentModeId": "bypass", "availableModes": [{ "id": "accept-edits" }, { "id": "bypass" }] });
        let text = |text: &str| update(json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": text } }));
        let spent = |input: u64, output: u64, used: u64, agent: Option<&str>| {
            let mut meta = json!({ "cognition.ai/inputTokens": input, "cognition.ai/outputTokens": output, "cognition.ai/cachedReadTokens": 40 });
            if let Some(agent) = agent {
                meta["cognition.ai/subagent_context"] = json!({ "parentAgentId": agent });
            }
            update(json!({ "sessionUpdate": "usage_update", "used": used, "size": 200_000, "_meta": meta }))
        };
        let command = json!({ "toolCallId": "c1", "title": "Run it", "kind": "execute", "rawInput": { "command": "make" },
            "_meta": { "cognition.ai/toolName": "exec" } });
        let mut call = command.clone();
        call["sessionUpdate"] = json!("tool_call");
        vec![
            ("initialize", vec![result(init)]),
            ("session/new", vec![result(json!({ "sessionId": "s1", "modes": modes }))]),
            ("session/load", vec![text("earlier words"), result(json!({ "modes": modes }))]),
            ("session/set_mode", vec![
                update(json!({ "sessionUpdate": "current_mode_update", "currentModeId": "accept-edits" })),
                result(json!({})),
            ]),
            ("session/prompt", vec![
                update(call),
                ask(command),
                "@WAIT".into(),
                update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed" })),
                spent(100, 10, 110, None),
                spent(100, 10, 110, Some("root")),
                spent(70, 5, 75, None),
                spent(70, 5, 75, Some("child_1")),
                spent(150, 20, 170, None),
                spent(150, 20, 170, Some("root")),
                text(&format!("done in {cwd}")),
                result(json!({ "stopReason": "end_turn" })),
            ]),
        ]
    })
}

#[tokio::test]
async fn devin_counts_each_request_once_and_repeats_nothing() {
    let cli = devin_cli();
    cli.env(&[]);
    cli.open(None).await.unwrap();
    assert_eq!(cli.sent("session/set_mode")[0]["params"]["modeId"], "accept-edits");
    let (turn, events) = cli.turn(ApprovalChoice::ApproveOnce).await;
    assert_eq!(turn.unwrap().text, format!("done in {}", cli.cwd().display()));
    assert_eq!(tokens(&events), [(100, 10, 40, 0), (70, 5, 40, 0), (150, 20, 40, 0)]);
    let data = usage_data(&events);
    assert_eq!((&data["input"], &data["output"], &data["cachedInput"]), (&json!(320), &json!(35), &json!(120)));
    assert_eq!(data["context"]["used"], 170);
    assert!(events.iter().any(|event| matches!(event, TurnEvent::ToolCallStarted { name, .. } if name == "exec")));

    cli.adapter.shutdown().await.unwrap();
    let (turn, events) = cli.turn(ApprovalChoice::ApproveOnce).await;
    assert!(!turn.unwrap().text.contains("earlier"));
    assert_eq!(cli.sent("session/load")[0]["params"]["sessionId"], "s1");
    assert_eq!(tokens(&events).len(), 3);
}
