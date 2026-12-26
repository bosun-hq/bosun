//! Tasks of a client or of this machine's own command that wait for the user (§8.6).

use super::*;
use crate::task_ask;

impl Fixture {
    /// A machine whose owner wants to be asked about every task.
    async fn asking() -> Self {
        let f = Self::new().await;
        {
            let mut cfg = f.daemon.shared.config.lock().unwrap();
            cfg.task_policy_default_decision = Some("ask".into());
            crate::config::save_config(&f.daemon.shared.paths, &cfg).unwrap();
        }
        let orch = f.daemon.orchestrator().unwrap();
        orch.set_trusted_auto_accept(false);
        orch.set_default_decision(Some("ask".into()));
        drop(orch);
        f
    }

    fn waiting(&self) -> IncomingTargetTask {
        let tasks = self.daemon.shared.incoming_target_tasks.lock().unwrap();
        tasks.values().find(|task| task.state == TaskState::PendingPolicy).cloned().expect("a waiting task")
    }

    /// The newest version of the request card of `entry`.
    fn card(&self, entry: &IncomingTargetTask) -> RecordBody {
        let records = self.daemon.events.read_records(entry.inbox_thread.as_ref().unwrap(), 0, 0, 1024).unwrap();
        let bodies = records.iter().map(|row| serde_json::from_str::<RecordBody>(&row.payload_json).unwrap());
        bodies.filter(|body| Some(&body.item) == entry.request_id.as_ref()).next_back().unwrap()
    }

    async fn decide(&mut self, command: &str, card: &RecordBody, decision: &str, more: Value) -> Value {
        let mut body = json!({ "op": "task_decide", "decision": decision });
        for key in ["task", "attempt", "request", "spawnDigest"] {
            body[key] = card.data[key].clone();
        }
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        call_client_cmd(&mut self.client, &self.bundle, &self.daemon, command, body).await
    }

    /// A client starts a task, which has to wait.
    async fn ask(&mut self, command: &str, runtime: &str) -> (IncomingTargetTask, RecordBody) {
        let spawn = json!({ "op": "task_spawn", "runtime": runtime, "prompt": "BUILD-IT", "parentThread": self.parent });
        let reply = call_client_cmd(&mut self.client, &self.bundle, &self.daemon, command, spawn).await;
        assert_eq!(reply["task"]["state"], "pending_policy", "{reply}");
        let attempt = reply["task"]["attemptId"].as_str().unwrap();
        let entry = self.daemon.shared.incoming_target_tasks.lock().unwrap()[attempt].clone();
        let card = self.card(&entry);
        (entry, card)
    }

    fn state(&self, task: &str) -> TaskState {
        self.daemon.orchestrator().unwrap().get_task(task).unwrap().state
    }
}

#[tokio::test]
async fn an_antigravity_task_of_a_client_runs_once_the_user_accepts_its_profile() {
    let mut f = Fixture::asking().await;
    let spawn = json!({ "op": "task_spawn", "runtime": "agy", "prompt": "BUILD-IT", "parentThread": f.parent,
        "taskId": "tsk_agy", "attemptId": "tsk_agy.a1" });
    let reply = call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_a", spawn).await;
    assert_eq!((&reply["outcome"], &reply["task"]["state"]), (&json!("accepted"), &json!("pending_policy")), "{reply}");
    let child = reply["task"]["childThread"].as_str().unwrap().to_owned();

    let mut f = f.restart().await;
    wait_for_daemon_thread_ready(&f.daemon, &child).await;
    let entry = f.waiting();
    let card = f.card(&entry);
    assert_eq!(card.status, "pending");
    assert_eq!((&card.data["runtime"], &card.data["mode"]), (&json!("agy"), &json!("auto")));
    assert_eq!((&card.data["profile"], &card.data["textPreview"]), (&json!("agy_native_default"), &json!("BUILD-IT")));
    for (command, more) in [("cmd_1", json!({})), ("cmd_2", json!({ "profile": "agy_native_default", "remember": true }))] {
        assert_eq!(f.decide(command, &card, "accept", more).await["reason"], "invalid");
    }
    assert!(f.prompts(&child).is_empty());
    let decided = f.decide("cmd_3", &card, "accept", json!({ "profile": "agy_native_default" })).await;
    assert_eq!((&decided["outcome"], &decided["state"]), (&json!("accepted"), &json!("accepted")), "{decided}");
    assert!(f.only_prompt(&child).await.contains("BUILD-IT"));
    assert!(f.only_prompt(&f.parent).await.contains("[result of tsk_agy]"));
    assert_eq!(f.card(&entry).status, "completed");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_task_from_the_command_line_asks_the_user_and_a_no_reaches_the_parent() {
    let mut f = Fixture::asking().await;
    let spawn = |target: Option<&str>| LocalIpcRequest::TaskSpawn {
        runtime: "codex".into(),
        prompt: "BUILD-IT".into(),
        target: target.map(str::to_owned),
        mode: Some("auto_edit".into()),
        parent_thread: Some(f.parent.clone()),
        model: None,
        effort: None,
    };
    let far = handle_local_ipc_request(&f.daemon.shared, &f.daemon.queue_engine, spawn(Some("dev_far"))).await;
    assert_eq!(far.error.as_deref(), Some("unsupported_target"));
    let asked = handle_local_ipc_request(&f.daemon.shared, &f.daemon.queue_engine, spawn(None)).await;
    let task = asked.data.unwrap()["task"].clone();
    assert_eq!(task["state"], "pending_policy");
    let card = f.card(&f.waiting());
    assert_eq!(card.data["attempt"], task["attemptId"]);
    assert_eq!(f.decide("cmd_1", &card, "decline", json!({})).await["state"], "declined");
    assert_eq!(f.state(task["taskId"].as_str().unwrap()), TaskState::Declined);
    assert!(f.only_prompt(&f.parent).await.contains("The user declined the task."));
    assert!(f.prompts(task["childThread"].as_str().unwrap()).is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_task_that_no_thread_asked_for_gets_a_thread_of_its_own() {
    let mut f = Fixture::asking().await;
    let spawn = || LocalIpcRequest::TaskSpawn {
        runtime: "codex".into(),
        prompt: "BUILD-IT".into(),
        target: None,
        mode: Some("auto_edit".into()),
        parent_thread: None,
        model: None,
        effort: None,
    };
    // After a no, nothing but the thread itself can say why it is empty.
    let refused = handle_local_ipc_request(&f.daemon.shared, &f.daemon.queue_engine, spawn()).await;
    let refused = refused.data.unwrap()["task"].clone();
    let card = f.card(&f.waiting());
    assert_eq!(f.decide("cmd_no", &card, "decline", json!({})).await["state"], "declined");
    let (thread, item) = (refused["childThread"].as_str().unwrap(), format!("ntc_{}", refused["attemptId"].as_str().unwrap()));
    let notice = f.daemon.shared.events.latest_record_of_item(thread, &item).unwrap().unwrap();
    let notice: RecordBody = serde_json::from_str(&notice).unwrap();
    assert_eq!((&notice.data["code"], &notice.data["state"]), (&json!("task_not_run"), &json!("declined")));

    let asked = handle_local_ipc_request(&f.daemon.shared, &f.daemon.queue_engine, spawn()).await;
    let task = asked.data.unwrap()["task"].clone();
    let child = task["childThread"].as_str().unwrap().to_owned();
    let card = f.card(&f.waiting());
    assert_eq!(card.data["project"], NO_PROJECT);

    let mut f = f.restart().await;
    wait_for_daemon_thread_ready(&f.daemon, &child).await;
    let state = f.daemon.shared.threads.lock().unwrap()[&child].clone();
    let header = state.last_header.unwrap().data;
    // A client would look for it under its parent.
    assert_eq!((state.parent_thread, header.get("parent"), header.get("parentThread")), (None, None, None));
    assert_eq!((&header["task"], &header["attempt"]), (&task["taskId"], &task["attemptId"]));
    assert_eq!(f.decide("cmd_1", &card, "accept", json!({})).await["state"], "accepted");
    assert!(f.only_prompt(&child).await.contains("BUILD-IT"));

    // One with a parent still belongs to it.
    let (entry, _) = f.ask("cmd_a", "codex").await;
    let state = f.daemon.shared.threads.lock().unwrap()[&entry.child_key.thread].clone();
    let header = state.last_header.unwrap().data;
    assert_eq!((state.parent_thread.as_ref(), &header["parentThread"]), (Some(&f.parent), &json!(f.parent)));
    assert_eq!(header["parent"]["thread"], json!(f.parent));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_task_without_a_model_takes_the_one_of_its_parent() {
    let f = Fixture::asking().await;
    if let Some(parent) = f.daemon.shared.threads.lock().unwrap().get_mut(&f.parent) {
        (parent.model, parent.effort) = (Some("gpt-parent".into()), Some("high".into()));
    }
    let cases = [
        ("codex", None, None, json!("gpt-parent"), json!("high")),
        ("codex", None, Some("low"), json!("gpt-parent"), json!("low")),
        ("codex", Some("gpt-own"), None, json!("gpt-own"), Value::Null),
        ("claude", None, None, Value::Null, Value::Null),
    ];
    for (runtime, model, effort, its_model, its_effort) in cases {
        let spawn = LocalIpcRequest::TaskSpawn {
            runtime: runtime.into(),
            prompt: "BUILD-IT".into(),
            target: None,
            mode: Some("auto_edit".into()),
            parent_thread: Some(f.parent.clone()),
            model: model.map(str::to_owned),
            effort: effort.map(str::to_owned),
        };
        let asked = handle_local_ipc_request(&f.daemon.shared, &f.daemon.queue_engine, spawn).await;
        let task = asked.data.unwrap()["task"].clone();
        assert_eq!((&task["model"], &task["effort"]), (&its_model, &its_effort), "{runtime} {model:?} {effort:?}");
        let child = f.daemon.shared.threads.lock().unwrap()[task["childThread"].as_str().unwrap()].clone();
        assert_eq!((json!(child.model), json!(child.effort)), (its_model, its_effort));
    }

    // An agent's own tool shows it on the card before anything starts.
    let shared = &f.daemon.shared;
    shared.permissions.set_thread_mode(&f.parent, PermissionMode::ApprovalRequired);
    let folder = f.tmp.path().join("project");
    std::fs::create_dir(&folder).unwrap();
    let project = shared.projects.add_path(&folder, None).unwrap().0.id;
    let mcp = shared.current_task_mcp().unwrap();
    let (endpoint, _turn) = mcp.begin_turn(crate::task_mcp::ActiveTurnBinding {
        thread_id: f.parent.clone(),
        run_id: "run_1".into(),
        mode: PermissionMode::ApprovalRequired,
        runtime_gen: "gen_1".into(),
        project_id: None,
        is_child: false,
        project_chat: false,
        depth: 0,
        task_id: None,
        attempt_id: None,
    });
    let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "spawn_task", "arguments": {
        "target": f.daemon.identity.device, "project": project, "runtime": "codex", "text": "BUILD-IT" } } });
    let (port, auth) = (mcp.port(), endpoint.auth_header.clone());
    let called = tokio::spawn(async move { post_task_mcp(port, &auth, &call).await });
    let card = async {
        loop {
            let records = f.daemon.events.read_records(&f.parent, 0, 0, 1024).unwrap();
            let bodies = records.iter().map(|row| serde_json::from_str::<RecordBody>(&row.payload_json).unwrap());
            if let Some(card) = bodies.into_iter().find(|body| body.kind == "approval_request") {
                return card;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let card = tokio::time::timeout(Duration::from_secs(10), card).await.expect("the card");
    assert_eq!(card.data["action"]["input"]["model"], "gpt-parent", "{}", card.data);
    called.abort();
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_task_that_waits_without_a_request_ends_at_the_next_start() {
    let f = Fixture::asking().await;
    // What earlier versions left behind.
    let request = local_task_request(&f.daemon, &f.bundle.account, "tsk_old");
    f.daemon.orchestrator().unwrap().handle_spawn(TaskSpawnRequest { parent_thread: f.parent.clone(), ..request }).unwrap();
    assert_eq!(f.state("tsk_old"), TaskState::PendingPolicy);
    let f = f.restart().await;
    assert_eq!(f.state("tsk_old"), TaskState::NotStarted);
    assert!(f.only_prompt(&f.parent).await.contains("[result of tsk_old] (failed)"));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn an_answer_to_a_request_of_this_machine_is_never_remembered() {
    let mut f = Fixture::asking().await;
    let me = f.daemon.identity.device.clone();
    let card = f.ask("cmd_a", "codex").await.1;
    for decision in ["accept", "decline"] {
        assert_eq!(f.decide(&format!("cmd_{decision}"), &card, decision, json!({ "remember": true })).await["reason"], "invalid");
    }
    let rule = json!({ "op": "machine_task_policy_set", "patch": { "peer": { "source": me, "decision": "reject" } } });
    assert_eq!(call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_r", rule).await["reason"], "invalid");
    assert_eq!(f.decide("cmd_1", &card, "accept", json!({})).await["outcome"], "accepted");

    // What an earlier version remembered counts for nothing, for a client's task or an agent's.
    let folder = f.tmp.path().join("project");
    std::fs::create_dir(&folder).unwrap();
    let project = f.daemon.shared.projects.add_path(&folder, None).unwrap().0.id;
    for (command, decision) in [("cmd_b", "accept"), ("cmd_c", "reject")] {
        {
            let mut cfg = f.daemon.shared.config.lock().unwrap();
            cfg.task_policy_default_decision = Some("ask".into());
            cfg.task_policy_peers = vec![crate::config::TaskPolicyPeer { source: me.clone(), decision: decision.into() }];
        }
        let orch = f.daemon.orchestrator().unwrap();
        orch.set_peer_decision(&me, decision);
        let checks = crate::task_mcp::TargetChecks::new(&f.daemon.shared, &orch, None);
        let target = checks.resolve(&me, &project, RuntimeId::Codex, None);
        assert_eq!(target.map(|target| target.trusted), Ok(false), "{decision}");
        drop(orch);
        f.ask(command, "codex").await;
    }
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_task_never_runs_in_a_thread_that_is_there_for_something_else() {
    let mut f = Fixture::asking().await;
    let spawn = json!({ "op": "task_spawn", "runtime": "codex", "prompt": "BUILD-IT", "parentThread": f.parent, "childThread": f.child });
    assert_eq!(call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_a", spawn).await["reason"], "thread_exists");
    assert!(f.daemon.orchestrator().unwrap().list_tasks().is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn deleting_the_thread_of_a_waiting_task_ends_its_request() {
    let mut f = Fixture::asking().await;
    for command in ["cmd_a", "cmd_b"] {
        let (entry, card) = f.ask(command, "codex").await;
        let child = &entry.child_key.thread;
        let delete = json!({ "op": "thread_delete", "thread": child, "expiresAt": Utc::now().timestamp_millis() + 60_000 });
        let deleted = call_client_cmd(&mut f.client, &f.bundle, &f.daemon, &format!("{command}_d"), delete).await;
        assert_eq!(deleted["outcome"], "accepted", "{deleted}");
        if command == "cmd_a" {
            // At once, before the daemon looks for requests that are over.
            assert_eq!(f.decide("cmd_1", &card, "accept", json!({})).await["reason"], "stale_task");
        } else {
            task_ask::close_all_over(&f.daemon.shared);
        }
        assert_eq!((f.card(&entry).status, f.state(&entry.task)), ("cancelled".to_owned(), TaskState::Cancelled));
        assert!(f.prompts(child).is_empty());
        let input = ChildThreadProvisionInput {
            account: &f.bundle.account, list: None, task_id: &entry.task, attempt_id: &entry.attempt, parent_thread: &f.parent,
            child_thread: child, tnonce: None, project: "", runtime: entry.runtime, mode: entry.effective_mode, model: None,
            effort: None, prompt: "x", thread_key: None, key_id: None, route_override: None,
        };
        assert_eq!(provision_child_thread_for_subtask(&f.daemon.shared, &input), Err("unknown_thread"));
    }
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_request_whose_answer_was_lost_in_a_stop_is_shown_again_and_starts_once() {
    let mut f = Fixture::asking().await;
    let (entry, _) = f.ask("cmd_a", "codex").await;
    // It stops after it closed the card, and before it saved anything else.
    task_ask::close_card(&f.daemon.shared, &entry, "completed", json!({ "decision": "accept", "decidedBy": "dev_x", "at": 1 }));
    let mut f = f.restart().await;
    wait_for_daemon_thread_ready(&f.daemon, &entry.child_key.thread).await;
    let shown = async {
        while f.card(&entry).status != "pending" {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), shown).await.expect("the card");
    let card = f.card(&entry);
    assert!(card.data.get("decision").is_none());
    assert_eq!(f.decide("cmd_1", &card, "accept", json!({})).await["state"], "accepted");
    assert_eq!(f.decide("cmd_2", &card, "accept", json!({})).await["reason"], "stale_task");
    assert!(f.only_prompt(&entry.child_key.thread).await.contains("BUILD-IT"));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_task_that_waits_on_an_ended_request_ends_at_the_next_start() {
    let mut f = Fixture::asking().await;
    let (entry, _) = f.ask("cmd_a", "codex").await;
    f.daemon.shared.settle_incoming_task(&entry.attempt, TaskState::Declined, &json!({}));
    let f = f.restart().await;
    assert_eq!(f.state(&entry.task), TaskState::NotStarted);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn an_accepted_task_starts_only_if_the_rules_still_allow_it() {
    let far = crate::crypto::create_device(DeviceRole::Machine).device;
    let changes = [
        // What does not concern this task changes nothing, except that a profile is accepted for one revision only.
        (json!({ "peer": { "source": far, "decision": "reject" } }), None, Some("policy_changed")),
        (json!({ "cap": "read_only" }), Some("policy_changed"), Some("runtime_not_allowed")),
        (json!({ "default": { "projects": ["prj_other"] } }), Some("policy_changed"), Some("policy_changed")),
        (json!({ "default": { "decision": "reject" } }), Some("policy_changed"), Some("policy_changed")),
    ];
    let mut f = Fixture::asking().await;
    for (round, (patch, codex, agy)) in changes.into_iter().enumerate() {
        let waiting = [(f.ask(&format!("cmd_c{round}"), "codex").await, codex), (f.ask(&format!("cmd_a{round}"), "agy").await, agy)];
        let change = json!({ "op": "machine_task_policy_set", "patch": patch });
        assert_eq!(call_client_cmd(&mut f.client, &f.bundle, &f.daemon, &format!("cmd_p{round}"), change).await["outcome"], "accepted");
        for ((entry, card), reason) in waiting {
            let more = entry.profile.as_ref().map_or(json!({}), |profile| json!({ "profile": profile }));
            let decided = f.decide(&format!("cmd_d{round}{}", entry.runtime.as_str()), &card, "accept", more).await;
            let Some(reason) = reason else {
                assert_eq!(decided["state"], "accepted", "{patch}");
                f.only_prompt(&entry.child_key.thread).await;
                continue;
            };
            assert_eq!((&decided["outcome"], &decided["reason"]), (&json!("rejected"), &json!("stale_task")), "{patch}");
            assert_eq!((f.card(&entry).status, &f.card(&entry).data["reason"]), ("cancelled".to_owned(), &json!("withdrawn")));
            let task = f.daemon.orchestrator().unwrap().get_task(&entry.task).unwrap();
            assert_eq!((task.state, task.reason.as_deref()), (TaskState::NotStarted, Some(reason)));
            assert!(f.prompts(&entry.child_key.thread).is_empty());
            let told = async {
                while !f.prompts(&f.parent).iter().any(|prompt| prompt.contains(&format!("[result of {}] (failed)", entry.task))) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(10), told).await.expect("the parent is told");
        }
        let undo = json!({ "op": "machine_task_policy_set", "patch": { "cap": "auto_edit", "default": { "decision": "ask", "projects": "all" } } });
        assert_eq!(call_client_cmd(&mut f.client, &f.bundle, &f.daemon, &format!("cmd_u{round}"), undo).await["outcome"], "accepted");
    }
    let (entry, card) = f.ask("cmd_off", "codex").await;
    f.daemon.shared.config.lock().unwrap().disabled_runtimes.push("codex".into());
    assert_eq!(f.decide("cmd_last", &card, "accept", json!({})).await["reason"], "stale_task");
    let task = f.daemon.orchestrator().unwrap().get_task(&entry.task).unwrap();
    assert_eq!(task.reason.as_deref(), Some("runtime_not_allowed"));
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn only_one_of_a_decision_and_an_expiry_ends_a_request() {
    let mut f = Fixture::asking().await;
    let spawn = json!({ "op": "task_spawn", "runtime": "codex", "prompt": "BUILD-IT", "parentThread": f.parent });
    call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_a", spawn).await;
    let entry = f.waiting();
    let decided = task_ask::claim(&f.daemon.shared, &entry.attempt).unwrap();
    // The expiry comes while the decision is carried out.
    let late = IncomingTargetTask { expires_at: 0, ..entry.clone() };
    assert_eq!(task_ask::close_if_over(&f.daemon.shared, &late), Some("expired"));
    assert_eq!(f.card(&entry).status, "pending");
    assert_eq!(f.state(&entry.task), TaskState::PendingPolicy);
    task_ask::end(&f.daemon.shared, decided, TaskState::Declined, None);
    assert_eq!(f.state(&entry.task), TaskState::Declined);
    f.daemon.shutdown().await;
}
