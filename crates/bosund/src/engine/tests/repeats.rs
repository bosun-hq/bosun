//! Commands repeated by their sender after the daemon stopped before it saved the answer.

mod mode_defaults;
mod task_asks;

use super::*;
use crate::command_ledger::Admission;
use crate::crypto::{command_digest, DeviceRole};
use crate::task_followup;

struct Fixture {
    tmp: tempfile::TempDir,
    daemon: RunningDaemon,
    client: InProcessRelayClient,
    bundle: crate::identity_ext::LocalIdentityBundle,
    turns: Arc<Mutex<Vec<RecordedWakeTurn>>>,
    parent: String,
    child: String,
}

impl Fixture {
    async fn new() -> Self {
        let tmp = tempdir().unwrap();
        let turns = Arc::default();
        let daemon = start(tmp.path(), &turns).await;
        let (mut client, bundle, _) = bootstrap_and_auth_client(&daemon).await;
        let mut threads = Vec::new();
        for name in ["parent", "child"] {
            let desc = ThreadDescriptor::new(&bundle.account, &daemon.identity.device).unwrap();
            let created = call_client_cmd(&mut client, &bundle, &daemon, &format!("cmd_{name}"), json!({
                "op": "thread_create", "thread": desc.thread, "nonce": desc.nonce,
                "runtime": "codex", "mode": "read_only", "project": null,
            })).await;
            assert_eq!(created["outcome"], "accepted", "{created}");
            threads.push(desc.thread);
        }
        let child = threads.pop().unwrap();
        Self { tmp, daemon, client, bundle, turns, parent: threads.pop().unwrap(), child }
    }

    async fn restart(self) -> Self {
        self.daemon.shutdown().await;
        let daemon = start(self.tmp.path(), &self.turns).await;
        wait_for_daemon_thread_ready(&daemon, &self.child).await;
        let mut client = daemon.broker.as_ref().unwrap().open_in_process_client();
        auth_client(&mut client, &self.bundle).await;
        Self { daemon, client, ..self }
    }

    /// `source` asked for the task, and it runs in the child thread.
    fn task(&self, task: &str, source: &str) {
        let request = local_task_request(&self.daemon, &self.bundle.account, task);
        self.daemon.orchestrator().unwrap().register_authorized_spawn(TaskSpawnRequest {
            parent_thread: self.parent.clone(),
            child_thread: self.child.clone(),
            source_machine: source.to_owned(),
            ..request
        }).unwrap();
    }

    fn prompts(&self, thread: &str) -> Vec<String> {
        self.turns.lock().unwrap().iter().filter(|t| t.thread_id == thread).map(|t| t.prompt.clone()).collect()
    }

    /// Waits for the first turn of `thread`, and long enough to notice a second one.
    async fn only_prompt(&self, thread: &str) -> String {
        let first = async {
            while self.prompts(thread).is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), first).await.expect("a turn");
        tokio::time::sleep(Duration::from_millis(300)).await;
        let prompts = self.prompts(thread);
        assert_eq!(prompts.len(), 1, "{prompts:?}");
        prompts[0].clone()
    }

    fn message_statuses(&self, item: &str) -> Vec<String> {
        let records = self.daemon.events.read_records(&self.child, 0, 0, 1024).unwrap();
        let bodies = records.iter().map(|row| serde_json::from_str::<RecordBody>(&row.payload_json).unwrap());
        bodies.filter(|body| body.item == item).map(|body| body.status).collect()
    }

    fn item(&self, sender: &str, command: &str) -> String {
        user_message_item_id(sender, &self.daemon.identity.device, command).unwrap()
    }

    async fn follow_up(&self, source: &str) -> Result<&'static str, &'static str> {
        let body = json!({ "op": "task_send", "task": "tsk_f", "attempt": "tsk_f.a1", "text": "GO-ON",
            "refs": [], "delivery": "queue", "origin": "agent" });
        let (shared, queue) = (&self.daemon.shared, &self.daemon.queue_engine);
        let sent = task_followup::receive(shared, queue, source, DeviceRole::Machine, "cmd_f", &body).await;
        sent.map(|(thread, disposition, _)| {
            assert_eq!(thread, self.child);
            disposition
        })
    }
}

async fn start(tmp: &Path, turns: &Arc<Mutex<Vec<RecordedWakeTurn>>>) -> RunningDaemon {
    let options = DaemonRunOptions {
        local_socket_dir_override: Some(tmp.join("run")),
        disable_local_ipc: true,
        disable_background_probes: true,
        channel_override: Some(RelayChannel::Staging),
        allow_unsigned_dev_override: Some(true),
        runtime_probe_override: Some(fixture_v1_runtimes()),
        test_adapter_factory: Some(make_recording_adapter_factory(Arc::clone(turns))),
        ..Default::default()
    };
    start_daemon(BosunPaths::new(tmp.join("home")), options).await.unwrap()
}

#[tokio::test]
async fn a_repeated_follow_up_runs_once() {
    let source = crate::crypto::create_device(DeviceRole::Machine).device;
    let f = Fixture::new().await;
    f.task("tsk_f", &source);
    assert_eq!(f.follow_up(&source).await, Ok("dispatched"));
    assert!(f.only_prompt(&f.child).await.contains("GO-ON"));
    let f = f.restart().await;
    // Also after the task was closed to new messages.
    f.daemon.orchestrator().unwrap().retry_task("tsk_f", "tsk_f.a2", None, None).unwrap();
    f.turns.lock().unwrap().retain(|turn| turn.prompt.contains("GO-ON"));
    assert_eq!(f.follow_up(&source).await, Ok("dispatched"));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(f.prompts(&f.child).iter().filter(|prompt| prompt.contains("GO-ON")).count(), 1);
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_message_queued_right_before_a_stop_is_shown_and_runs_once() {
    let source = crate::crypto::create_device(DeviceRole::Machine).device;
    let f = Fixture::new().await;
    f.task("tsk_f", &source);
    let person = f.bundle.client.device.clone();
    let send = json!({ "op": "send", "thread": f.child, "text": "HELLO", "delivery": "new" });
    let digest = command_digest(&send).unwrap();
    let admitted = f.daemon.shared.commands.ledger.admit(&person, "cmd_s", &digest, DirectRouteTarget::Local, Utc::now().timestamp_millis());
    assert_eq!(admitted.unwrap(), Admission::New);
    let items = [f.item(&source, "cmd_f"), f.item(&person, "cmd_s")];
    let follow_up = json!({ "text": "GO-ON", "item": items[0], "from": f.parent, "origin": "agent", "delivery": "queue",
        "taskId": "tsk_f", "attemptId": "tsk_f.a1", "signedQueue": false });
    let message = json!({ "text": "HELLO", "item": items[1], "from": person, "delivery": "new", "runtime": "codex",
        "signedQueue": false, "run": "run_lost" });
    for (item, payload, via) in [(&items[0], follow_up, QueueVia::Agent), (&items[1], message, QueueVia::User)] {
        f.daemon.queue_store.enqueue_idempotent(&f.child, &payload.to_string(), via, item, None).unwrap();
    }

    let mut f = f.restart().await;
    let both = async {
        while f.prompts(&f.child).len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), both).await.unwrap();
    assert_eq!(f.follow_up(&source).await, Ok("dispatched"));
    let reply = call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_s", send).await;
    assert_eq!((&reply["outcome"], &reply["disposition"], &reply["item"]), (&json!("accepted"), &json!("dispatched"), &json!(items[1])));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(f.prompts(&f.child).len(), 2, "{:?}", f.prompts(&f.child));
    for item in &items {
        assert_eq!(f.message_statuses(item), ["completed"]);
    }
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_message_steered_right_before_a_stop_is_not_offered_again() {
    let source = crate::crypto::create_device(DeviceRole::Machine).device;
    let f = Fixture::new().await;
    f.task("tsk_f", &source);
    let item = f.item(&source, "cmd_f");
    let payload = json!({ "text": "GO-ON", "item": item, "from": f.parent, "origin": "agent", "delivery": "steer",
        "signedQueue": true });
    f.daemon.queue_store.enqueue_with_hold(&f.child, &payload.to_string(), QueueVia::User, true, Some(&item)).unwrap();
    let f = f.restart().await;
    assert_eq!(f.follow_up(&source).await, Err("delivery_unknown"));
    assert_eq!(f.message_statuses(&item), ["waiting"]);
    let row = f.daemon.queue_store.find_message(&f.child, &item).unwrap().unwrap();
    f.daemon.queue_store.mark_delivered(&f.child, &row.id).unwrap();
    assert_eq!(f.follow_up(&source).await, Ok("applied"));
    assert!(f.prompts(&f.child).is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_repeated_message_between_siblings_is_one_message() {
    let far = crate::crypto::create_device(DeviceRole::Machine).device;
    let f = Fixture::new().await;
    let orch = f.daemon.orchestrator().unwrap();
    f.task("tsk_to", &f.daemon.identity.device);
    let request = local_task_request(&f.daemon, &f.bundle.account, "tsk_from");
    orch.register_authorized_spawn(TaskSpawnRequest {
        parent_thread: f.parent.clone(), target_machine: far.clone(), peers: vec!["tsk_to".into()], ..request
    }).unwrap();
    drop(orch);
    let body = json!({ "op": "task_peer_send", "task": "tsk_from", "attempt": "tsk_from.a1", "to": "tsk_to", "message": "API-UP" });
    let receive = |f: &Fixture, command: &str| crate::task_peers::receive(&f.daemon.shared, &far, command, &body);
    let first = receive(&f, "cmd_p").unwrap();
    assert!(f.only_prompt(&f.child).await.contains("API-UP"));
    let f = f.restart().await;
    // The sender may have ended since.
    f.daemon.orchestrator().unwrap().fail("tsk_from", TaskState::Failed, "x").unwrap();
    assert_eq!(receive(&f, "cmd_p").unwrap().message_id, first.message_id);
    assert_eq!(receive(&f, "cmd_other").unwrap_err(), "closed");
    assert_eq!(f.daemon.orchestrator().unwrap().list_peer_messages("tsk_to").len(), 1);
    f.only_prompt(&f.child).await;
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn an_ended_task_reports_once_wherever_the_daemon_stopped() {
    let f = Fixture::new().await;
    f.task("tsk_r", &f.daemon.identity.device);
    let orch = f.daemon.orchestrator().unwrap();
    // It stops after it recorded the end, and before it told the parent.
    let task = orch.get_task("tsk_r").unwrap();
    end_with_result(&f.daemon.shared, &task, "ALL-GREEN", false, || {
        orch.report_progress("tsk_r", TaskPhase::Done, None, None, Some("ALL-GREEN")).ok()
    }).unwrap();
    drop(orch);
    let f = f.restart().await;
    assert!(f.only_prompt(&f.parent).await.contains("[result of tsk_r]\nALL-GREEN"));

    // It stops after it queued the result, and before it recorded that. The parent has read it since.
    let store = &f.daemon.shared.task_store;
    store.remove(task_store::RESULT_DELIVERED, "tsk_r.a1").unwrap();
    save_task_result(&f.daemon.shared, &task, "ALL-GREEN", false);
    let f = f.restart().await;
    f.only_prompt(&f.parent).await;
    assert!(f.daemon.shared.task_store.load::<PendingTaskResult>(task_store::RESULT_PENDING).unwrap().is_empty());
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_result_saved_for_a_task_that_goes_on_is_dropped() {
    let f = Fixture::new().await;
    f.task("tsk_r", &f.daemon.identity.device);
    let task = f.daemon.orchestrator().unwrap().get_task("tsk_r").unwrap();
    f.daemon.queue_store.enqueue(&f.child, &json!({ "text": "WORK", "taskId": "tsk_r", "attemptId": "tsk_r.a1" }).to_string(), QueueVia::Agent).unwrap();
    save_task_result(&f.daemon.shared, &task, "TOO-EARLY", false);
    let f = f.restart().await;
    let prompt = f.only_prompt(&f.parent).await;
    assert!(prompt.contains("WAKE_CONT_DONE") && !prompt.contains("TOO-EARLY"), "{prompt}");
    f.daemon.shutdown().await;
}

#[tokio::test]
async fn a_repeated_spawn_starts_no_second_child() {
    let f = Fixture::new().await;
    let person = f.bundle.client.device.clone();
    let spawn = json!({ "op": "task_spawn", "runtime": "codex", "prompt": "BUILD-IT", "parentThread": f.parent, "mode": "read_only" });
    let digest = command_digest(&spawn).unwrap();
    let ledger = &f.daemon.shared.commands.ledger;
    ledger.admit(&person, "cmd_t", &digest, DirectRouteTarget::Local, Utc::now().timestamp_millis()).unwrap();
    let task = crate::repeats::task_id(&person, "cmd_t");
    f.task(&task, &f.daemon.identity.device);
    let mut f = f.restart().await;
    let reply = call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_t", spawn.clone()).await;
    assert_eq!((&reply["outcome"], &reply["task"]["taskId"]), (&json!("accepted"), &json!(task)));
    assert_eq!(f.daemon.orchestrator().unwrap().list_tasks().len(), 1);
    // The same words in another command are another task.
    let other = call_client_cmd(&mut f.client, &f.bundle, &f.daemon, "cmd_u", spawn).await;
    assert_eq!(other["outcome"], "accepted", "{other}");
    assert_eq!(f.daemon.orchestrator().unwrap().list_tasks().len(), 2);
    f.daemon.shutdown().await;
}
