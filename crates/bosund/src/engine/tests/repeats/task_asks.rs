//! Tasks of a client or of this machine's own command that wait for the user (§8.6).

use super::*;
use crate::task_ask;

impl Fixture {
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

    fn state(&self, task: &str) -> TaskState {
        self.daemon.orchestrator().unwrap().get_task(task).unwrap().state
    }
}

#[tokio::test]
async fn an_antigravity_task_of_a_client_runs_once_the_user_accepts_its_profile() {
    let mut f = Fixture::new().await;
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
    assert_eq!((&card.data["runtime"], &card.data["mode"]), (&json!("agy"), &json!("approval_required")));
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
    let mut f = Fixture::new().await;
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
async fn a_task_that_waits_without_a_request_ends_at_the_next_start() {
    let f = Fixture::new().await;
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
async fn a_remembered_yes_never_covers_a_runtime_with_a_profile() {
    let mut f = Fixture::new().await;
    let spawn = |runtime: &str| json!({ "op": "task_spawn", "runtime": runtime, "prompt": "BUILD-IT", "parentThread": f.parent });
    let (codex, agy) = (spawn("codex"), spawn("agy"));
    call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_a", codex.clone()).await;
    let card = f.card(&f.waiting());
    assert_eq!(f.decide("cmd_1", &card, "accept", json!({ "remember": true })).await["outcome"], "accepted");
    for (command, spawn, state) in [("cmd_b", codex, "accepted"), ("cmd_c", agy, "pending_policy")] {
        assert_eq!(call_client_cmd(&mut f.client, &f.bundle, &f.daemon, command, spawn).await["task"]["state"], state);
    }
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn only_one_of_a_decision_and_an_expiry_ends_a_request() {
    let mut f = Fixture::new().await;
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
