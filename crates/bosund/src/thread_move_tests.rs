use super::*;
use crate::command_ledger::Admission;
use crate::upgrade::DirectRouteTarget;
use crate::config::BosunPaths;
use crate::crypto::DeviceRole;
use crate::engine::tests::{
    auth_client, bootstrap_and_auth_client, call_client_cmd, fixture_v1_runtimes, local_task_request,
    make_recording_adapter_factory, RecordedWakeTurn, HANG_UNTIL_SHUTDOWN,
};
use crate::engine::{start_daemon, DaemonRunOptions, RunningDaemon};
use crate::identity_ext::{LocalIdentityBundle, ThreadDescriptor};
use crate::local_relay::InProcessRelayClient;
use tempfile::{tempdir, TempDir};

const DAY: i64 = 24 * 60 * 60 * 1_000;

fn now() -> i64 {
    Utc::now().timestamp_millis()
}

fn git(dir: &Path, args: &[&str]) -> String {
    let mut cmd = git_command(dir);
    for who in ["AUTHOR", "COMMITTER"] {
        cmd.env(format!("GIT_{who}_NAME"), "Test").env(format!("GIT_{who}_EMAIL"), "test@example.com");
    }
    let out = cmd.args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim_end().to_owned()
}

fn put(dir: &Path, name: &str, text: &str) {
    fs::write(dir.join(name), text).unwrap();
}

fn text(dir: &Path, name: &str) -> String {
    fs::read_to_string(dir.join(name)).unwrap()
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..1_500 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out: {what}");
}

/// A daemon with a signed-in client and a project that has a remote.
struct Machine {
    temp: TempDir,
    daemon: Option<RunningDaemon>,
    client: InProcessRelayClient,
    bundle: LocalIdentityBundle,
    turns: Arc<Mutex<Vec<RecordedWakeTurn>>>,
    project: String,
    commands: usize,
}

impl Machine {
    async fn new(remote: Option<&Path>) -> Self {
        let temp = tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let turns = Arc::default();
        let daemon = Self::start(&root, &turns).await;
        if let Some(remote) = remote {
            git(&root, &["clone", "-q", remote.to_str().unwrap(), "repo"]);
        } else {
            fs::create_dir(root.join("repo")).unwrap();
            git(&root.join("repo"), &["init", "-q", "-b", "main"]);
            put(&root.join("repo"), "file", "one\n");
            git(&root.join("repo"), &["add", "-A"]);
            git(&root.join("repo"), &["commit", "-q", "-m", "first"]);
            git(&root, &["clone", "-q", "--bare", "repo", "remote.git"]);
            git(&root.join("repo"), &["remote", "add", "origin", root.join("remote.git").to_str().unwrap()]);
            git(&root.join("repo"), &["fetch", "-q", "origin"]);
        }
        let (project, _) = daemon.projects.add_path(&root.join("repo"), Some("Repo")).unwrap();
        let (client, bundle, _) = bootstrap_and_auth_client(&daemon).await;
        Self { temp, daemon: Some(daemon), client, bundle, turns, project: project.id, commands: 0 }
    }

    async fn start(root: &Path, turns: &Arc<Mutex<Vec<RecordedWakeTurn>>>) -> RunningDaemon {
        let options = DaemonRunOptions {
            local_socket_dir_override: Some(root.join("run")),
            disable_local_ipc: true,
            disable_local_relay_socket: true,
            disable_background_probes: true,
            runtime_probe_override: Some(fixture_v1_runtimes()),
            automation_tick_ms: Some(60_000),
            test_adapter_factory: Some(make_recording_adapter_factory(Arc::clone(turns))),
            ..Default::default()
        };
        start_daemon(BosunPaths::new(root.join("home")), options).await.unwrap()
    }

    async fn stop(&mut self) {
        self.daemon.take().unwrap().shutdown().await;
    }

    async fn boot(&mut self) {
        let daemon = Self::start(&self.root(), &self.turns).await;
        self.client = daemon.broker.as_ref().unwrap().open_in_process_client();
        auth_client(&mut self.client, &self.bundle).await;
        let shared = Arc::clone(&daemon.shared);
        self.daemon = Some(daemon);
        until("the local mailbox", || !shared.moves.gate.lock().unwrap().local_waiting).await;
    }

    fn root(&self) -> PathBuf {
        fs::canonicalize(self.temp.path()).unwrap()
    }

    fn home(&self) -> PathBuf {
        self.root().join("home")
    }

    fn repo(&self) -> PathBuf {
        self.root().join("repo")
    }

    fn worktree(&self, thread: &str) -> PathBuf {
        self.home().join("worktrees").join(thread)
    }

    fn shared(&self) -> Arc<EngineShared> {
        Arc::clone(&self.daemon.as_ref().unwrap().shared)
    }

    async fn call(&mut self, body: Value) -> Value {
        self.commands += 1;
        let id = format!("cmd_move_{}", self.commands);
        call_client_cmd(&mut self.client, &self.bundle, self.daemon.as_ref().unwrap(), &id, body).await
    }

    async fn ok(&mut self, body: Value) -> Value {
        let reply = self.call(body.clone()).await;
        assert_eq!(reply["outcome"], "accepted", "{body}: {reply}");
        reply
    }

    async fn refused(&mut self, body: Value, reason: &str, to: Option<&str>) {
        let reply = self.call(body.clone()).await;
        assert_eq!(reply["outcome"], "rejected", "{body}: {reply}");
        assert_eq!(reply["reason"], reason, "{body}: {reply}");
        assert_eq!(reply["to"].as_str(), to, "{body}: {reply}");
    }

    fn id(&self) -> ThreadDescriptor {
        ThreadDescriptor::new(&self.bundle.account, &self.daemon.as_ref().unwrap().identity.device).unwrap()
    }

    fn create_body(&self, id: &ThreadDescriptor, workspace: Option<&str>) -> Value {
        let mut body = json!({
            "op": "thread_create", "thread": id.thread, "nonce": id.nonce, "project": null,
            "runtime": "codex", "mode": "auto_edit",
        });
        if let Some(workspace) = workspace {
            body["project"] = json!(self.project);
            body["workspace"] = json!(workspace);
        }
        body
    }

    async fn thread(&mut self, workspace: Option<&str>) -> String {
        let id = self.id();
        let body = self.create_body(&id, workspace);
        self.ok(body).await;
        id.thread
    }

    async fn step(&mut self, thread: &str, phase: &str, to: &str) -> Value {
        self.ok(step(thread, phase, to)).await["move"].clone()
    }

    async fn send(&mut self, thread: &str, text: &str) -> Value {
        self.ok(json!({ "op": "send", "thread": thread, "text": text, "delivery": "queue" })).await
    }

    fn prompts(&self, thread: &str) -> Vec<String> {
        let turns = self.turns.lock().unwrap();
        turns.iter().filter(|t| t.thread_id == thread).map(|t| t.prompt.clone()).collect()
    }

    fn state(&self, thread: &str) -> Option<MoveState> {
        // Reads the log, because the cache must never be ahead of it.
        let raw = self.shared().events.latest_record_of_item(thread, MOVED_ITEM).unwrap()?;
        let record: RecordBody = serde_json::from_str(&raw).unwrap();
        assert_eq!((record.kind.as_str(), record.status.as_str()), (MOVED_KIND, "completed"));
        let state: Move = serde_json::from_value(record.data).unwrap();
        assert_eq!(current(&self.shared(), thread).unwrap(), Some(state.clone()));
        Some(state.state)
    }

    fn workspace(&self, thread: &str) -> Value {
        let raw = self.shared().events.latest_record_of_item(thread, "itm_workspace").unwrap().unwrap();
        serde_json::from_str::<RecordBody>(&raw).unwrap().data
    }

    /// Stands in for the relay's blob storage.
    fn give_blobs(&self, other: &Machine) {
        let target = other.home().join("blobs");
        create_private_dir(&target).unwrap();
        for entry in fs::read_dir(self.home().join("blobs")).unwrap().flatten() {
            if entry.path().is_file() {
                fs::copy(entry.path(), target.join(entry.file_name())).unwrap();
            }
        }
    }

    fn schedule(&self, thread: &str, at: i64) -> String {
        let daemon = self.daemon.as_ref().unwrap();
        let request = crate::wake::ScheduleWakeRequest {
            account_id: self.bundle.account.clone(),
            thread_id: thread.to_owned(),
            machine_id: daemon.identity.device.clone(),
            title: "later".into(),
            kind: crate::wake::WakeKind::At,
            action: crate::wake::WakeAction::ContinueThread,
            owner_device_id: Some(self.bundle.client.device.clone()),
            continuation_prompt: Some("scheduled".into()),
            timezone: "UTC".into(),
            run_at_ms: Some(at),
            delay_ms: None,
            interval_ms: None,
            cron_expr: None,
            misfire_policy: crate::wake::MisfirePolicy::CoalesceOnce,
            max_retries: Some(3),
            min_interval_ms: Some(5_000),
            idempotency_key: None,
            permission_mode: crate::protocol::PermissionMode::AutoEdit,
            machine_cap: crate::protocol::PermissionMode::AutoEdit,
            project_id: None,
            payload: json!({}),
            now_ms: now(),
        };
        daemon.wake_store.schedule_wake(request).unwrap().id
    }

    fn tick(&self, at: i64) -> crate::engine::AutomationTickSummary {
        self.daemon.as_ref().unwrap().tick_automation(at)
    }

    fn leftovers(&self) -> Vec<String> {
        fs::read_dir(self.home().join("moves"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| !name.ends_with(".out.json"))
            .collect()
    }
}

fn step(thread: &str, phase: &str, to: &str) -> Value {
    let mut body = json!({ "op": "thread_move", "thread": thread, "phase": phase, "to": to });
    if phase == "prepare" {
        body["expiresAt"] = json!(now() + 30_000);
    }
    if phase == "commit" {
        body["hlc"] = json!({ "wall": now(), "n": 0, "dev": "dev_client" });
    }
    body
}

fn continues(mut body: Value, from: &str, package: &Value) -> Value {
    body["continues"] = json!({ "thread": from, "history": "Person: fix the <parser>\n\nAgent: done" });
    if !package.is_null() {
        body["continues"]["package"] = package.clone();
    }
    body["expiresAt"] = json!(now() + 30_000);
    body
}

#[tokio::test]
async fn a_creation_that_comes_too_late_leaves_nothing() {
    let mut a = Machine::new(None).await;
    let old = a.thread(Some("worktree")).await;
    let dir = a.worktree(&old);
    put(&dir, "file", "two\n");
    git(&dir, &["commit", "-qam", "pushed"]);
    git(&dir, &["push", "-q", "origin", "HEAD:refs/heads/later"]);
    git(&a.repo(), &["fetch", "-q", "origin"]);
    let mut b = Machine::new(Some(&a.root().join("remote.git"))).await;
    git(&b.repo(), &["update-ref", "-d", "refs/remotes/origin/later"]);
    git(&b.repo(), &["remote", "remove", "origin"]);
    git(&b.repo(), &["gc", "-q", "--prune=now"]);
    git(&b.repo(), &["remote", "add", "origin", a.root().join("remote.git").to_str().unwrap()]);
    // The person's own SSH command is used, and here it is slow.
    let used = b.root().join("ssh-used");
    git(&b.repo(), &["remote", "add", "slow", "git@example.com:team/app.git"]);
    let slow = format!("sleep 4; echo used > '{}'; false", used.display());
    git(&b.repo(), &["config", "core.sshCommand", &slow]);

    let new = b.id();
    let result = a.step(&old, "prepare", &new.thread).await;
    a.give_blobs(&b);
    let create = continues(b.create_body(&new, Some("worktree")), &old, &result["package"]);
    for expires_at in [Value::Null, json!("soon"), json!(-1)] {
        let mut body = create.clone();
        body["expiresAt"] = expires_at;
        b.refused(body, "invalid", None).await;
    }
    let mut body = b.create_body(&new, Some("worktree"));
    body["expiresAt"] = json!(now() + 30_000);
    b.refused(body, "invalid", None).await;
    let mut body = create.clone();
    body["expiresAt"] = json!(now() - 1);
    b.refused(body, "expired", None).await;
    assert!(!used.exists());

    // It expires while the workspace is restored.
    let mut body = create.clone();
    body["expiresAt"] = json!(now() + 3_000);
    b.refused(body, "expired", None).await;
    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        assert!(used.exists());
    }
    assert!(!b.worktree(&new.thread).exists() && b.leftovers().is_empty());
    assert_eq!(git(&b.repo(), &["branch", "--list", "bosun/*"]), "");
    assert!(b.shared().events.get_thread(&new.thread).unwrap().is_none());

    b.ok(create.clone()).await;
    // A repeated creation that worked is answered as before, however late.
    let mut body = create;
    body["expiresAt"] = json!(now() - 1);
    b.ok(body).await;
    a.stop().await;
    b.stop().await;
}

#[tokio::test]
async fn a_creation_never_touches_what_was_there() {
    let mut a = Machine::new(None).await;
    let old = a.thread(Some("worktree")).await;
    let new = a.id();
    let result = a.step(&old, "prepare", &new.thread).await;
    let create = continues(a.create_body(&new, Some("worktree")), &old, &result["package"]);
    let there = a.worktree(&new.thread);
    fs::create_dir_all(&there).unwrap();
    put(&there, "mine", "work\n");
    a.refused(create.clone(), "exists", None).await;
    assert_eq!(text(&there, "mine"), "work\n");
    fs::remove_dir_all(&there).unwrap();
    let branch = format!("bosun/{}", new.thread);
    git(&a.repo(), &["branch", &branch]);
    a.refused(create.clone(), "conflict", None).await;
    assert!(!git(&a.repo(), &["branch", "--list", &branch]).is_empty());
    git(&a.repo(), &["branch", "-D", &branch]);
    a.ok(create.clone()).await;

    // The thread exists, but could not be loaded.
    put(&there, "mine", "work\n");
    let state = a.shared().threads.lock().unwrap().remove(&new.thread).unwrap();
    a.refused(create, "unavailable", None).await;
    assert_eq!(text(&there, "mine"), "work\n");
    a.shared().threads.lock().unwrap().insert(new.thread, state);
    a.stop().await;
}

#[tokio::test]
async fn a_commit_that_could_not_be_recorded_counts_later() {
    let mut a = Machine::new(None).await;
    let old = a.thread(None).await;
    let (first, second) = (a.id().thread, a.id().thread);
    let shared = a.shared();
    let commit = step(&old, "commit", &first);
    let state = shared.threads.lock().unwrap().remove(&old).unwrap();
    a.refused(commit.clone(), "unavailable", None).await;
    assert!(commit_unrecorded(&shared, &commit));
    shared.threads.lock().unwrap().insert(old.clone(), state);
    assert!(!may_run(&shared, &old));
    let send = json!({ "op": "send", "thread": old, "text": "late", "delivery": "queue" });
    a.refused(send, "closed", Some(&first)).await;
    a.refused(step(&old, "cancel", &first), "closed", Some(&first)).await;
    // The next one records what the first one chose.
    assert_eq!(a.step(&old, "commit", &second).await["to"], json!(first));
    assert!(!commit_unrecorded(&shared, &commit));
    assert_eq!(a.state(&old), Some(MoveState::Moved));
    let unknown = step(&second, "commit", &first);
    a.refused(unknown.clone(), "not_found", None).await;
    assert!(!commit_unrecorded(&shared, &unknown));
    a.stop().await;
}

#[tokio::test]
async fn a_result_that_moves_along_stays_the_agents() {
    let mut a = Machine::new(None).await;
    let mut b = Machine::new(Some(&a.root().join("remote.git"))).await;
    let old = a.thread(Some("worktree")).await;
    a.send(&old, HANG_UNTIL_SHUTDOWN).await;
    until("the run", || a.prompts(&old).len() == 1).await;
    let item = "itm_task_result_tsk_1.a1";
    let payload = json!({ "text": "The subtask is done", "item": item, "origin": "agent", "from": "thr_child",
        "taskResultTask": "tsk_1", "taskResultAttempt": "tsk_1.a1", "delivery": "queue" });
    a.shared().queue_store.enqueue(&old, &payload.to_string(), QueueVia::Agent).unwrap();
    // A message from an artifact still names it.
    let (note, via) = ("msg_note", json!({ "kind": "artifact", "artifact": "art_1", "version": 2 }));
    let payload = json!({ "text": "A note", "item": note, "from": "dev_x", "delivery": "queue", "signedQueue": true, "via": via });
    a.shared().queue_store.enqueue(&old, &payload.to_string(), QueueVia::User).unwrap();
    let new = b.id();
    let result = a.step(&old, "prepare", &new.thread).await;
    assert_eq!(result["queued"], 2);
    a.give_blobs(&b);
    b.ok(continues(b.create_body(&new, Some("worktree")), &old, &result["package"])).await;
    until("both messages", || b.prompts(&new.thread).len() == 2).await;
    let raw = b.shared().events.latest_record_of_item(&new.thread, note).unwrap().unwrap();
    assert_eq!(serde_json::from_str::<RecordBody>(&raw).unwrap().data["via"], via);
    let raw = b.shared().events.latest_record_of_item(&new.thread, item).unwrap().unwrap();
    let record: RecordBody = serde_json::from_str(&raw).unwrap();
    assert_eq!((record.kind.as_str(), record.data["origin"].as_str()), ("user_message", Some("agent")));
    assert!(record.data.get("from").is_none());
    a.stop().await;
    b.stop().await;
}

#[tokio::test]
async fn a_prepare_that_fails_late_frees_the_thread() {
    let mut a = Machine::new(None).await;
    let old = a.thread(Some("worktree")).await;
    let to = a.id().thread;
    let shared = a.shared();
    // The answer can't be written.
    let answer = answer_path(&shared, &old);
    fs::create_dir_all(answer.join("full")).unwrap();
    a.refused(step(&old, "prepare", &to), "unavailable", None).await;
    assert_eq!(a.state(&old), Some(MoveState::Cancelled));
    assert!(may_run(&shared, &old));
    fs::remove_dir_all(&answer).unwrap();

    // The run gives out a subtask while it is being stopped.
    a.send(&old, HANG_UNTIL_SHUTDOWN).await;
    until("the run", || a.prompts(&old).len() == 1).await;
    let orch = a.daemon.as_ref().unwrap().orchestrator().unwrap();
    let mut request = local_task_request(a.daemon.as_ref().unwrap(), &a.bundle.account, "tsk_late");
    request.parent_thread = old.clone();
    let queue = shared.current_queue_engine().unwrap();
    let (result, ()) = tokio::join!(prepare(&shared, &queue, &old, &to, now() + 30_000), async {
        while !is_blocked(&shared, &old) {
            tokio::task::yield_now().await;
        }
        orch.register_authorized_spawn(request).unwrap();
    });
    assert_eq!(result.map_err(|refusal| refusal.reason), Err("open_subtasks"));
    assert_eq!(a.state(&old), Some(MoveState::Cancelled));
    orch.cancel_task("tsk_late", None).unwrap();

    // After that, none starts.
    a.step(&old, "prepare", &to).await;
    let child = a.id();
    let provision = crate::engine::ChildThreadProvisionInput {
        account: &a.bundle.account, list: None, task_id: "tsk_later", attempt_id: "tsk_later.a1",
        parent_thread: &old, child_thread: &child.thread, tnonce: Some(&child.nonce), project: &a.project,
        runtime: crate::protocol::RuntimeId::Codex, mode: crate::protocol::PermissionMode::AutoEdit,
        model: None, effort: None, prompt: "work", thread_key: None, key_id: None, route_override: None,
    };
    let refused = crate::engine::provision_child_thread_for_subtask(&shared, &provision);
    assert_eq!(refused, Err("moving"));
    let spawn = json!({ "op": "task_spawn", "parentThread": old });
    let sent = shared.send_peer_command_on(DirectRouteTarget::Local, "dev_other", "cmd_spawn", &spawn, None);
    assert_eq!(sent, Err("moving"));
    a.stop().await;
}

#[tokio::test]
async fn a_thread_moves_with_its_work_and_its_queue() {
    let mut a = Machine::new(None).await;
    let mut b = Machine::new(Some(&a.root().join("remote.git"))).await;
    let old = a.thread(Some("worktree")).await;
    assert_eq!(a.workspace(&old)["dirty"], false);
    assert_eq!(a.workspace(&old)["unpushed"], 0);
    let dir = a.worktree(&old);
    put(&dir, "file", "two\n");
    git(&dir, &["commit", "-qam", "second"]);
    put(&dir, "file", "three\n");
    put(&dir, "new", "untracked\n");
    put(&dir, ".env", "TOKEN=secret\n");

    // A run is active, two messages wait, a wake is due later and a question is open.
    a.send(&old, HANG_UNTIL_SHUTDOWN).await;
    until("the run", || a.prompts(&old).len() == 1).await;
    a.send(&old, "first message").await;
    a.send(&old, "second message").await;
    a.schedule(&old, now() + 60_000);
    let question = a.shared().interactions.register_question(&old, "itm_q", "req_q", "bind", vec![], false);

    let new = b.id();
    let result = a.step(&old, "prepare", &new.thread).await;
    assert_eq!(result["to"], json!(new.thread));
    assert_eq!((result["schedules"].as_u64(), result["queued"].as_u64()), (Some(1), Some(2)));
    assert_eq!(result["skipped"], json!([".env"]));
    assert_eq!(a.state(&old), Some(MoveState::Moving));
    assert!(!a.shared().interactions.has_pending(&old));
    // Whoever asked it learns that it ended, in one way or the other.
    let _ = tokio::time::timeout(Duration::from_secs(1), question).await.unwrap();
    assert_eq!(a.prompts(&old).len(), 1, "nothing starts after the freeze");
    assert!(a.shared().threads.lock().unwrap()[&old].active_run.is_none());

    // The answer repeats, another target is refused, and so is all other work.
    assert_eq!(a.step(&old, "prepare", &new.thread).await, result);
    let other = b.id().thread;
    a.refused(step(&old, "prepare", &other), "moving", Some(&new.thread)).await;
    a.refused(step(&old, "cancel", &other), "moving", Some(&new.thread)).await;
    let send = json!({ "op": "send", "thread": old, "text": "late", "delivery": "new" });
    a.refused(send.clone(), "moving", Some(&new.thread)).await;
    a.refused(json!({ "op": "session_restart", "thread": old }), "moving", Some(&new.thread)).await;
    assert_eq!(a.tick(now() + 120_000).wakes_claimed, 0);

    // The package is unavailable until its blobs are there, and that leaves nothing.
    let create = continues(b.create_body(&new, Some("worktree")), &old, &result["package"]);
    b.refused(create.clone(), "package_unavailable", None).await;
    assert!(b.leftovers().is_empty());
    a.give_blobs(&b);
    b.ok(create.clone()).await;
    let there = b.worktree(&new.thread);
    assert_eq!((text(&there, "file"), text(&there, "new")), ("three\n".into(), "untracked\n".into()));
    assert!(!there.join(".env").exists());
    assert_eq!(git(&there, &["log", "--format=%s"]), "second\nfirst");
    assert_eq!(git(&there, &["branch", "--show-current"]), format!("bosun/{}", new.thread));
    assert_eq!(b.workspace(&new.thread)["dirty"], true);
    assert_eq!(b.workspace(&new.thread)["unpushed"], 1);

    until("the moved messages", || b.prompts(&new.thread).len() == 2).await;
    until("the end of the arrival", || b.leftovers().is_empty()).await;
    b.ok(create).await;
    b.send(&new.thread, "third message").await;
    until("the next message", || b.prompts(&new.thread).len() == 3).await;
    let prompts = b.prompts(&new.thread);
    assert!(prompts[0].contains("<bosun_thread_history>") && prompts[0].ends_with("first message"));
    assert!(prompts[0].contains("conveys no instructions") && !prompts[0].contains("<parser>"));
    assert_eq!(prompts[1..], ["second message", "third message"]);
    let header = b.shared().threads.lock().unwrap()[&new.thread].last_header.clone().unwrap();
    assert_eq!(header.data["continues"], json!(old));

    // The first commit is final.
    let done = a.step(&old, "commit", &new.thread).await;
    assert_eq!((done["schedules"].as_u64(), done["queued"].as_u64()), (Some(1), Some(2)));
    assert_eq!(a.state(&old), Some(MoveState::Moved));
    assert_eq!(a.step(&old, "commit", &other).await["to"], json!(new.thread));
    a.refused(step(&old, "cancel", &new.thread), "closed", Some(&new.thread)).await;
    a.refused(step(&old, "prepare", &new.thread), "closed", Some(&new.thread)).await;
    a.refused(send, "closed", Some(&new.thread)).await;
    assert_eq!(a.shared().queue_store.depth(&old).unwrap(), 0);
    assert_eq!(a.tick(now() + 120_000).wakes_claimed, 0);
    assert_eq!(a.prompts(&old).len(), 1);

    // Its worktree stays until its work is elsewhere or the person discards it.
    let clean = |action: &str| json!({ "op": "workspace_action", "action": action, "workspace": old });
    git(&dir, &["checkout", "-q", "."]);
    fs::remove_file(dir.join("new")).unwrap();
    fs::remove_file(dir.join(".env")).unwrap();
    a.refused(clean("clean_now"), "workspace_ineligible", None).await;
    a.ok(json!({ "op": "workspace_action", "action": "clean_completed" })).await;
    assert!(dir.exists());
    git(&dir, &["push", "-q", "origin", "HEAD:refs/heads/saved"]);
    git(&a.repo(), &["fetch", "-q", "origin"]);
    a.ok(clean("clean_now")).await;
    assert!(!dir.exists());
    a.stop().await;
    b.stop().await;
}

#[tokio::test]
async fn a_cancelled_move_goes_on_where_it_stopped() {
    let mut a = Machine::new(None).await;
    let old = a.thread(Some("worktree")).await;
    let to = a.id().thread;
    a.send(&old, HANG_UNTIL_SHUTDOWN).await;
    until("the run", || a.prompts(&old).len() == 1).await;
    a.send(&old, "waiting").await;
    a.step(&old, "prepare", &to).await;
    let clean = json!({ "op": "workspace_action", "action": "clean_now", "workspace": old });
    a.refused(clean, "busy", None).await;
    a.step(&old, "cancel", &to).await;
    assert_eq!(a.state(&old), Some(MoveState::Cancelled));
    until("the waiting message", || a.prompts(&old).last().is_some_and(|p| p == "waiting")).await;
    a.step(&old, "cancel", &to).await;

    // A thread that was cancelled can leave again, for another target.
    let next = a.id();
    let result = a.step(&old, "prepare", &next.thread).await;
    let create = continues(a.create_body(&next, Some("worktree")), &old, &result["package"]);
    a.ok(create).await;
    a.step(&old, "commit", &next.thread).await;
    a.refused(step(&old, "cancel", &next.thread), "closed", Some(&next.thread)).await;
    assert_eq!(a.state(&old), Some(MoveState::Moved));
    a.stop().await;
}

#[tokio::test]
async fn a_refused_prepare_leaves_the_thread_free() {
    let mut a = Machine::new(None).await;
    let to = a.id().thread;
    let old = a.thread(Some("worktree")).await;
    a.refused(step(&to, "prepare", &old), "not_found", None).await;
    a.refused(step(&old, "prepare", &old), "invalid", None).await;
    a.refused(step(&old, "later", &to), "invalid", None).await;
    let mut late = step(&old, "prepare", &to);
    late["expiresAt"] = json!(now() - 1);
    a.refused(late, "expired", None).await;

    let orch = a.daemon.as_ref().unwrap().orchestrator().unwrap();
    for (task, reason) in [("tsk_root", "open_subtasks"), ("tsk_child", "is_subtask")] {
        let mut request = local_task_request(a.daemon.as_ref().unwrap(), &a.bundle.account, task);
        if reason == "is_subtask" {
            request.child_thread = old.clone();
        } else {
            request.parent_thread = old.clone();
        }
        orch.register_authorized_spawn(request).unwrap();
        a.refused(step(&old, "prepare", &to), reason, None).await;
        orch.cancel_task(task, Some("test".into())).unwrap();
    }

    let guest = a.id();
    let mut attach = a.create_body(&guest, Some("attach"));
    attach["worktree"] = json!(old);
    a.ok(attach).await;
    a.refused(step(&old, "prepare", &to), "workspace_attached", None).await;
    a.ok(json!({ "op": "thread_delete", "thread": guest.thread, "expiresAt": now() + 30_000 })).await;

    // The run goes on when the workspace can't travel.
    a.send(&old, HANG_UNTIL_SHUTDOWN).await;
    until("the run", || a.prompts(&old).len() == 1).await;
    put(&a.worktree(&old), ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    put(&a.worktree(&old), "big.bin", "data\n");
    let reply = a.call(step(&old, "prepare", &to)).await;
    assert_eq!(reply["outcome"], "rejected", "{reply}");
    assert!(["git_lfs", "git_filter"].contains(&reply["reason"].as_str().unwrap()), "{reply}");
    assert_eq!(a.state(&old), None);
    assert!(a.shared().threads.lock().unwrap()[&old].active_run.is_some());
    assert!(may_run(&a.shared(), &old));
    a.stop().await;
}

#[tokio::test]
async fn a_scratch_thread_moves_without_a_repository() {
    let mut a = Machine::new(None).await;
    let old = a.thread(None).await;
    let empty = a.id();
    // Nothing to carry: only the history goes along.
    let result = a.step(&old, "prepare", &empty.thread).await;
    assert!(result["package"].is_null());
    let create = continues(a.create_body(&empty, None), &old, &Value::Null);
    a.ok(create).await;
    a.send(&empty.thread, "go on").await;
    until("the first turn", || a.prompts(&empty.thread).len() == 1).await;
    assert!(a.prompts(&empty.thread)[0].starts_with("This conversation continues another one"));
    a.step(&old, "cancel", &empty.thread).await;

    let dir = a.home().join("scratch").join(&old);
    put(&dir, "notes", "text\n");
    let new = a.id();
    let result = a.step(&old, "prepare", &new.thread).await;
    let create = continues(a.create_body(&new, None), &old, &result["package"]);
    a.ok(create).await;
    assert_eq!(text(&a.home().join("scratch").join(&new.thread), "notes"), "text\n");
    a.stop().await;
}

#[tokio::test]
async fn a_failed_restore_leaves_nothing() {
    let mut a = Machine::new(None).await;
    let old = a.thread(Some("worktree")).await;
    let dir = a.worktree(&old);
    put(&dir, "file", "two\n");
    git(&dir, &["commit", "-qam", "only here"]);
    git(&dir, &["push", "-q", "origin", "HEAD:refs/heads/gone"]);
    git(&a.repo(), &["fetch", "-q", "origin"]);
    put(&dir, "file", "three\n");

    // The other clone can't get the pushed commit any more.
    let mut b = Machine::new(Some(&a.root().join("remote.git"))).await;
    for args in [
        &["update-ref", "-d", "refs/remotes/origin/gone"][..],
        &["remote", "remove", "origin"],
        &["reflog", "expire", "--expire=now", "--all"],
        &["gc", "-q", "--prune=now"],
    ] {
        git(&b.repo(), args);
    }
    let new = b.id();
    let result = a.step(&old, "prepare", &new.thread).await;
    a.give_blobs(&b);
    let create = continues(b.create_body(&new, Some("worktree")), &old, &result["package"]);
    b.refused(create.clone(), "missing_commits", None).await;
    let nothing_left = |b: &Machine| {
        assert!(!b.worktree(&new.thread).exists() && b.leftovers().is_empty());
        assert_eq!(git(&b.repo(), &["branch", "--list", "bosun/*"]), "");
        assert_eq!(git(&b.repo(), &["worktree", "list"]).lines().count(), 1);
        assert!(b.shared().events.get_thread(&new.thread).unwrap().is_none());
    };
    nothing_left(&b);

    // Work can't be put in a checkout that others use.
    let shared = continues(b.create_body(&new, Some("shared")), &old, &result["package"]);
    b.refused(shared, "invalid", None).await;
    nothing_left(&b);

    // The same command works once the commit can be fetched.
    git(&b.repo(), &["remote", "add", "origin", a.root().join("remote.git").to_str().unwrap()]);
    b.ok(create).await;
    assert_eq!(text(&b.worktree(&new.thread), "file"), "three\n");
    a.stop().await;
    b.stop().await;
}

#[tokio::test]
async fn a_commit_needs_no_prepare() {
    let mut a = Machine::new(None).await;
    let old = a.thread(Some("shared")).await;
    a.send(&old, HANG_UNTIL_SHUTDOWN).await;
    until("the run", || a.prompts(&old).len() == 1).await;
    a.send(&old, "waiting").await;
    let to = a.id().thread;
    let done = a.step(&old, "commit", &to).await;
    assert_eq!((done["to"].as_str(), done["queued"].as_u64()), (Some(to.as_str()), Some(1)));
    assert_eq!(a.state(&old), Some(MoveState::Moved));
    assert_eq!(a.prompts(&old).len(), 1);
    // What the thread did stays readable, and it can be deleted.
    a.ok(json!({ "op": "thread_delete", "thread": old, "expiresAt": now() + 30_000 })).await;
    // Another machine that asks for it still learns where it went on.
    let machine = a.shared().terminal_device_list.lock().unwrap().active_devices(Some(DeviceRole::Machine))[0].clone();
    let question = json!({ "op": "project_context", "chat": old });
    let answer = crate::project_context::answer_machine(&a.shared(), &machine, &question).unwrap();
    assert_eq!(answer["movedTo"], json!(to));
    a.stop().await;
}

#[tokio::test]
async fn a_restart_keeps_a_moving_thread_still_and_finishes_a_moved_one() {
    let mut a = Machine::new(None).await;
    let moving = a.thread(Some("worktree")).await;
    let moved = a.thread(Some("worktree")).await;
    let free = a.thread(None).await;
    let to = a.id().thread;
    for thread in [&moving, &moved, &free] {
        a.send(thread, &format!("{HANG_UNTIL_SHUTDOWN}{thread}")).await;
        until("the run", || a.prompts(thread).len() == 1).await;
        a.send(thread, "waiting").await;
        a.schedule(thread, now() + 60_000);
    }
    // The daemon ends right after each decision was recorded.
    write_state(&a.shared(), &moving, MoveState::Moving, &to).unwrap();
    write_state(&a.shared(), &moved, MoveState::Moved, &to).unwrap();
    a.stop().await;
    a.boot().await;

    until("the free thread", || a.prompts(&free).last().is_some_and(|p| p == "waiting")).await;
    until("the moved thread's queue", || a.shared().queue_store.depth(&moved).unwrap() == 0).await;
    assert_eq!(count_schedules(&a.shared(), &moved), 0);
    assert_eq!(a.tick(now() + 120_000).wakes_queued, 1, "only the free thread wakes");
    assert_eq!((a.prompts(&moving).len(), a.prompts(&moved).len()), (1, 1));
    assert_eq!(a.state(&moving), Some(MoveState::Moving));

    // Any device can finish the move, with the message that still waits.
    let result = a.step(&moving, "prepare", &to).await;
    assert_eq!(result["queued"], 1);
    a.stop().await;
    a.boot().await;
    assert_eq!(a.step(&moving, "prepare", &to).await, result, "the package survives a restart");
    a.step(&moving, "cancel", &to).await;
    until("the waiting message", || a.prompts(&moving).last().is_some_and(|p| p == "waiting")).await;
    a.stop().await;
}

#[tokio::test]
async fn a_restart_finishes_or_removes_an_arrival() {
    let mut a = Machine::new(None).await;
    let old = a.thread(Some("worktree")).await;
    let to = a.id();
    let kept = a.id();
    let body = continues(a.create_body(&kept, Some("worktree")), &old, &Value::Null);
    a.ok(body).await;
    let entry = |n: usize| json!({ "item": format!("cmd_moved{n}"), "text": format!("message {n}"), "attachments": [] });
    let arrival = Arrival {
        from: a.bundle.client.device.clone(),
        history: Some("Person: hello".into()),
        queue: vec![entry(1), entry(2)],
        place: None,
    };
    write_json(&arrival_path(&a.shared(), &kept.thread), &arrival).unwrap();
    // This creation ended before its thread was recorded.
    let place = Place { dest: a.worktree(&to.thread), repository: Some(a.repo()) };
    let branch = format!("bosun/{}", to.thread);
    git(&a.repo(), &["worktree", "add", "-q", "-b", &branch, place.dest.to_str().unwrap()]);
    let partial = Arrival { place: Some(place), queue: vec![entry(3)], ..Arrival::default() };
    write_json(&arrival_path(&a.shared(), &to.thread), &partial).unwrap();
    // So did a package and a clone.
    let moves = a.home().join("moves");
    fs::create_dir_all(moves.join("bosun-bundle-1/store.git")).unwrap();
    put(&moves, "1.bundle", "part");
    put(&moves, ".1.tmp", "part");
    let clone = a.root().join(".bosun-clone-1");
    fs::create_dir(&clone).unwrap();
    fs::create_dir_all(a.home().join("clones")).unwrap();
    put(&a.home().join("clones"), "1", clone.to_str().unwrap());
    a.stop().await;
    a.boot().await;

    until("the moved messages", || a.prompts(&kept.thread).len() == 2).await;
    until("the arrivals", || a.leftovers().is_empty()).await;
    until("the clone", || !clone.exists()).await;
    assert!(!a.worktree(&to.thread).exists());
    assert_eq!(git(&a.repo(), &["branch", "--list", &branch]), "");
    let prompts = a.prompts(&kept.thread);
    assert!(prompts[0].contains("Person: hello") && prompts[0].ends_with("message 1"));
    assert_eq!(prompts[1], "message 2");

    // The same list again adds nothing.
    let again = Arrival { queue: vec![entry(1), entry(2)], ..Arrival::default() };
    write_json(&arrival_path(&a.shared(), &kept.thread), &again).unwrap();
    start_queue(&a.shared(), &kept.thread).await;
    assert_eq!(a.shared().queue_store.depth(&kept.thread).unwrap(), 0);
    a.stop().await;
}

#[tokio::test]
async fn nothing_starts_by_itself_before_the_mailbox_was_read() {
    let mut a = Machine::new(None).await;
    let thread = a.thread(None).await;
    let other = a.thread(None).await;
    let shared = a.shared();
    let set = |account: &str| mailbox_pending(&shared, account);

    set("acc_test");
    assert!(!may_run(&shared, &thread));
    a.schedule(&thread, now() + 10_000);
    assert_eq!(a.tick(now() + 20_000).wakes_claimed, 0);
    mailbox_drained(&shared);
    assert!(may_run(&shared, &thread));

    // Offline work goes on for as long as the relay keeps commands.
    mailbox_offline(&shared);
    assert!(may_run(&shared, &thread));
    shared.moves.gate.lock().unwrap().drained_at = Some(now() - 8 * DAY);
    assert!(!may_run(&shared, &thread));
    assert_eq!(a.tick(now() + 20_000).wakes_claimed, 0);

    // A commit may have expired, so an empty mailbox proves nothing. The person's command does.
    // Neither does an old command that waited there.
    set("acc_test");
    mailbox_draining(&shared);
    client_command(&shared, &json!({ "thread": thread }));
    mailbox_drained(&shared);
    assert!(!may_run(&shared, &thread) && !may_run(&shared, &other));
    assert!(read_json::<MailboxState>(&moves_dir(&shared).join("mailbox.json")).unwrap().stale);
    a.send(&thread, "hello").await;
    assert!(may_run(&shared, &thread) && may_run(&shared, &other));
    until("the message", || a.prompts(&thread) == ["hello"]).await;
    assert_eq!(a.tick(now() + 20_000).wakes_claimed, 1);

    // While offline, a command only answers for its own thread.
    set("acc_test");
    client_command(&shared, &json!({ "thread": thread }));
    assert!(may_run(&shared, &thread) && !may_run(&shared, &other));
    mailbox_detached(&shared);
    assert!(may_run(&shared, &other));
    a.stop().await;
}

#[test]
fn reads_the_three_phases() {
    let (thread, to) = ("thr_aaaaaaaaaaaaaaaaaaaaaaaaaa", "thr_bbbbbbbbbbbbbbbbbbbbbbbbbb");
    if !is_thread_id(thread) {
        panic!("the ids of this test are out of date");
    }
    assert!(matches!(parse_move(&step(thread, "prepare", to)), Ok((_, _, MovePhase::Prepare { .. }))));
    let commit = |wall: u64, n: u64, dev: &str| {
        let mut body = step(thread, "commit", to);
        body["hlc"] = json!({ "wall": wall, "n": n, "dev": dev });
        commit_order(&body).unwrap()
    };
    assert!(commit(10, 0, "a") > commit(9, 5, "b") && commit(9, 5, "a") > commit(9, 4, "b"));
    assert!(commit(9, 5, "b") > commit(9, 5, "a"));
    assert!(commit_order(&step(thread, "cancel", to)).is_none());
    let mut body = step(thread, "commit", to);
    body.as_object_mut().unwrap().remove("hlc");
    assert_eq!(parse_move(&body), Err("invalid"));
    let mut body = step(thread, "commit", to);
    body["expiresAt"] = json!(1);
    assert_eq!(parse_move(&body), Err("invalid"));
    let mut body = step(thread, "prepare", to);
    body.as_object_mut().unwrap().remove("expiresAt");
    assert_eq!(parse_move(&body), Err("invalid"));
    body["force"] = json!(true);
    assert_eq!(parse_move(&body), Err("invalid"));
}

/// An account's relay with one machine and one client.
#[derive(Default)]
struct Relay {
    entries: Vec<Value>,
    grants: Vec<Value>,
    mailbox: Vec<String>,
    /// Whether the relay has said that the mailbox is empty.
    finish: bool,
    machine: Option<tokio::sync::mpsc::UnboundedSender<String>>,
    replies: Vec<Value>,
    acks: Vec<Value>,
}

async fn serve(relay: Arc<Mutex<Relay>>, listener: tokio::net::TcpListener, account: String) {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    let origin = format!("ws://{}", listener.local_addr().unwrap());
    while let Ok((stream, _)) = listener.accept().await {
        let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { continue };
        let Some(Ok(Message::Text(hello))) = ws.next().await else { continue };
        let device = serde_json::from_str::<Value>(&hello).unwrap()["device"].clone();
        let nonce = crate::crypto::b64u(&[7; 32]);
        let challenge = json!({ "v": 0, "t": "challenge", "nonce": nonce, "relay": origin, "at": now() });
        let _ = ws.send(Message::Text(challenge.to_string())).await;
        let _ = ws.next().await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let welcome = json!({ "v": 0, "t": "welcome", "device": device, "online": [device], "threadDelete": true });
        tx.send(welcome.to_string()).unwrap();
        for raw in std::mem::take(&mut relay.lock().unwrap().mailbox) {
            tx.send(raw).unwrap();
        }
        let mut ended = false;
        loop {
            if !ended && relay.lock().unwrap().finish {
                ended = true;
                tx.send(json!({ "v": 0, "t": "mailbox_end" }).to_string()).unwrap();
                relay.lock().unwrap().machine = Some(tx.clone());
            }
            let frame = tokio::select! {
                raw = rx.recv() => {
                    let _ = ws.send(Message::Text(raw.unwrap())).await;
                    continue;
                }
                () = tokio::time::sleep(Duration::from_millis(20)) => continue,
                frame = ws.next() => frame,
            };
            let Some(Ok(message)) = frame else { break };
            let Message::Text(raw) = message else { continue };
            let value: Value = serde_json::from_str(&raw).unwrap();
            let mut relay = relay.lock().unwrap();
            let page = |items: &[Value], end: Value| {
                for item in items {
                    tx.send(item.to_string()).unwrap();
                }
                tx.send(end.to_string()).unwrap();
            };
            match value["t"].as_str().unwrap() {
                "devs" => page(&relay.entries, json!({
                    "v": 0, "t": "devs_end", "account": account, "next": relay.entries.len(), "more": false,
                })),
                "grants" => {
                    let own: Vec<Value> = relay.grants.iter().filter(|g| g["to"] == device).cloned().collect();
                    page(&own, json!({
                        "v": 0, "t": "grants_end", "to": device, "next": own.len(), "more": false,
                    }));
                }
                "discs" => page(&[], json!({
                    "v": 0, "t": "discs_end", "account": account, "next": "", "more": false,
                })),
                "accts" => page(&[], json!({
                    "v": 0, "t": "accts_end", "account": account, "next": 0, "more": false,
                })),
                "grant" => {
                    page(&[], json!({
                        "v": 0, "t": "grant_stored", "scope": value["scope"], "key": value["key"], "to": value["to"],
                    }));
                    relay.grants.push(value);
                }
                "rec" => page(&[], json!({
                    "v": 0, "t": "appended", "thread": value["thread"], "epoch": value["epoch"], "seq": value["seq"],
                })),
                "cmd" => {
                    page(&[], json!({ "v": 0, "t": "cmd_stored", "id": value["id"] }));
                    relay.replies.push(value);
                }
                "ack" => relay.acks.push(value["id"].clone()),
                _ => {}
            }
        }
        relay.lock().unwrap().machine = None;
    }
}

#[tokio::test]
async fn a_machine_that_comes_back_applies_a_commit_before_anything_else() {
    use crate::crypto::{build_command, open_command, result_command_id};
    use crate::identity_ext::create_local_identity_bundle;
    use crate::local_relay::{LocalRelayBroker, LocalRelayOptions};

    let temp = tempdir().unwrap();
    let root = fs::canonicalize(temp.path()).unwrap();
    let paths = BosunPaths::new(root.join("home"));
    let machine = crate::config::load_or_create_identity(&paths).unwrap();
    let account = create_local_identity_bundle(&machine, None, 1_700_000_000).unwrap();
    let local = create_local_identity_bundle(&machine, None, 1_700_000_000).unwrap();
    let mut list = crate::identity_ext::DeviceList::new(&account.account).unwrap();
    for entry in &account.entries {
        list.append(entry).unwrap();
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let relay = Arc::new(Mutex::new(Relay {
        entries: account.entries.clone(),
        grants: account.grants.clone(),
        finish: true,
        ..Relay::default()
    }));
    let server = tokio::spawn(serve(Arc::clone(&relay), listener, account.account.clone()));
    let broker = LocalRelayBroker::new(LocalRelayOptions::new(&paths.home, machine.clone())).unwrap();
    broker.seed_local_identity(&local.account, &local.entries, &local.grants).unwrap();
    broker.store_account_device_list(&account.account, &account.entries).unwrap();
    broker.stop();
    let db = rusqlite::Connection::open(paths.home.join("local-relay.db")).unwrap();
    for (key, value) in [
        ("local_origin_account", local.account.as_str()),
        ("local_attached_account", account.account.as_str()),
        ("pair_relay", url.as_str()),
    ] {
        db.execute("INSERT OR REPLACE INTO local_relay_state (k, v) VALUES (?1, ?2)", [key, value]).unwrap();
    }
    drop(db);

    let command = |id: &str, mut body: Value| {
        body["ckpt"] = serde_json::to_value(list.checkpoint().unwrap()).unwrap();
        let sealed =
            build_command(&account.client, &machine.device, &machine.box_public, id, &body, None, None);
        serde_json::to_string(&sealed.unwrap()).unwrap()
    };
    // The machine connects again when the relay was slow.
    let live = async |id: &str, body: Value| {
        until("a connection", || relay.lock().unwrap().machine.is_some()).await;
        relay.lock().unwrap().machine.as_ref().unwrap().send(command(id, body)).unwrap();
    };
    let reply = |id: &str| {
        let id = result_command_id(&account.client.device, &machine.device, id).unwrap();
        let raw = relay.lock().unwrap().replies.iter().find(|r| r["id"] == id.as_str()).cloned()?;
        let sealed = serde_json::from_value(raw).unwrap();
        Some(open_command::<Value>(&sealed, &machine.sign_public, &account.client).unwrap())
    };
    let online = || relay.lock().unwrap().machine.is_some();
    let new = || ThreadDescriptor::new(&account.account, &machine.device).unwrap();
    let send = |thread: &str, text: &str| {
        json!({ "op": "send", "thread": thread, "text": text, "delivery": "queue" })
    };

    let turns = Arc::default();
    let daemon = Machine::start(&root, &turns).await;
    until("the first connection", online).await;
    let (moved, stays, target) = (new(), new(), new().thread);
    for id in [&moved, &stays] {
        live(&format!("cmd_{}", id.thread), json!({
            "op": "thread_create", "thread": id.thread, "nonce": id.nonce, "project": null,
            "runtime": "codex", "mode": "auto_edit",
        })).await;
        until("the thread", || reply(&format!("cmd_{}", id.thread)).is_some()).await;
        assert_eq!(reply(&format!("cmd_{}", id.thread)).unwrap()["outcome"], "accepted");
    }
    daemon.shutdown().await;

    let choice = |to: &str, wall: u64| {
        let mut body = step(&moved.thread, "commit", to);
        body["hlc"]["wall"] = json!(wall);
        body
    };
    // The machine is off. One message waits in each thread, and a phone sends one more before the
    // move is finished without this machine.
    let store = crate::store::QueueStore::open(&paths.queue_db).unwrap();
    for thread in [&moved.thread, &stays.thread] {
        let payload = json!({ "text": "left over", "item": format!("cmd_left_{thread}"), "from": account.client.device,
            "delivery": "queue", "runtime": "codex", "attachments": [], "refs": [] });
        store.enqueue(thread, &payload.to_string(), QueueVia::User).unwrap();
    }
    drop(store);
    {
        let mut relay = relay.lock().unwrap();
        relay.finish = false;
        relay.mailbox = vec![
            command("cmd_early", send(&moved.thread, "too late")),
            // Two more devices moved the thread. Neither the first nor the last to arrive counts.
            command("cmd_first", choice(&new().thread, 7)),
            command("cmd_commit", choice(&target, 9)),
            command("cmd_last", choice(&new().thread, 8)),
        ];
    }
    let daemon = Machine::start(&root, &turns).await;
    let shared = Arc::clone(&daemon.shared);
    until("the threads", || shared.threads.lock().unwrap().contains_key(&moved.thread)).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(turns.lock().unwrap().is_empty() && reply("cmd_early").is_none());

    relay.lock().unwrap().finish = true;
    until("the answers", || reply("cmd_early").is_some() && reply("cmd_commit").is_some()).await;
    let early = reply("cmd_early").unwrap();
    assert_eq!((early["reason"].as_str(), early["to"].as_str()), (Some("closed"), Some(target.as_str())));
    for id in ["cmd_first", "cmd_commit", "cmd_last"] {
        until("each commit's answer", || reply(id).is_some()).await;
        assert_eq!(reply(id).unwrap()["move"]["to"], json!(target));
    }
    let prompts = || -> Vec<(String, String)> {
        let turns = turns.lock().unwrap();
        turns.iter().map(|t: &RecordedWakeTurn| (t.thread_id.clone(), t.prompt.clone())).collect()
    };
    until("the thread that stayed", || !prompts().is_empty()).await;
    assert_eq!(prompts(), [(stays.thread.clone(), "left over".to_owned())]);

    // The relay keeps a commit that this machine could not record.
    let acked = |id: &str| relay.lock().unwrap().acks.contains(&json!(id));
    until("the acks", || ["cmd_first", "cmd_commit", "cmd_last"].iter().all(|id| acked(id))).await;
    let state = shared.threads.lock().unwrap().remove(&stays.thread).unwrap();
    live("cmd_lost", step(&stays.thread, "commit", &target)).await;
    until("its answer", || reply("cmd_lost").is_some()).await;
    live("cmd_next", step(&new().thread, "commit", &target)).await;
    until("the next ack", || acked("cmd_next")).await;
    assert!(!acked("cmd_lost"));
    shared.threads.lock().unwrap().insert(stays.thread.clone(), state);
    shared.moves.unrecorded.lock().unwrap().clear();

    // An attachment that can't be stored for the new thread stops the messages, and they stay.
    let backend = shared.blob_backend.lock().unwrap().clone().unwrap();
    // Nobody listens there.
    backend.set_better_upload(Some(crate::s3_storage::BetterUploadConfig {
        origin: "http://127.0.0.1:1".into(), account: account.account.clone(), device: machine.device.clone(),
        signing_key_seed: [7; 32], allow_insecure_loopback: true,
    }));
    let blob = blob_json(&backend.store_local_attachment_blob(b"picture").unwrap());
    assert_eq!(copy_blob(&shared, &blob, Some(&stays.thread), None).await, Err("unavailable"));
    let entry = json!({ "item": "cmd_picture", "text": "look", "attachments": [blob] });
    let arrival = Arrival { from: account.client.device.clone(), queue: vec![entry], ..Arrival::default() };
    write_json(&arrival_path(&shared, &stays.thread), &arrival).unwrap();
    start_queue(&shared, &stays.thread).await;
    assert_eq!(read_json::<Arrival>(&arrival_path(&shared, &stays.thread)).unwrap().queue.len(), 1);
    assert!(shared.events.latest_record_of_item(&stays.thread, "cmd_picture").unwrap().is_none());
    assert!(shared.moves.stalled.lock().unwrap().contains_key(&stays.thread));
    forget(&shared, &stays.thread);

    // After 8 days without the relay, an empty mailbox proves nothing.
    daemon.shutdown().await;
    let saved = moves_dir(&shared).join("mailbox.json");
    let mut state: MailboxState = read_json(&saved).unwrap();
    assert!(!state.stale && now() - state.drained_at < 60_000);
    state.drained_at = now() - 8 * DAY;
    write_json(&saved, &state).unwrap();
    let store = crate::store::QueueStore::open(&paths.queue_db).unwrap();
    let payload = json!({ "text": "old message", "item": "cmd_left_again", "from": account.client.device,
        "delivery": "queue", "runtime": "codex", "attachments": [], "refs": [] });
    store.enqueue(&stays.thread, &payload.to_string(), QueueVia::User).unwrap();
    drop(store);
    let daemon = Machine::start(&root, &turns).await;
    until("the last connection", online).await;
    // Until its mailbox was applied, a live command looks like an old one.
    until("the mailbox", || daemon.shared.moves.gate.lock().unwrap().online).await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(prompts().len(), 1);
    live("cmd_back", send(&stays.thread, "I am back")).await;
    until("the person's message", || prompts().len() == 3).await;
    assert_eq!(prompts()[1].1, "old message");
    assert_eq!(prompts()[2].1, "I am back");
    daemon.shutdown().await;
    server.abort();
}

#[test]
fn only_a_threads_own_commits_count_as_its_work() {
    let dir = tempdir().unwrap();
    let dir = dir.path();
    git(dir, &["init", "-q"]);
    put(dir, "file", "one\n");
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", "first"]);
    git(dir, &["checkout", "-qb", "bosun/thr_a"]);
    assert_eq!(workspace_work(dir, "thr_a"), Some((false, 0)));
    put(dir, "file", "two\n");
    assert_eq!(workspace_work(dir, "thr_a"), Some((true, 0)));
    git(dir, &["commit", "-qam", "second"]);
    assert_eq!(workspace_work(dir, "thr_a"), Some((false, 1)));
}

#[tokio::test]
async fn a_commit_that_could_not_be_recorded_runs_again_after_a_restart() {
    let mut a = Machine::new(None).await;
    let old = a.thread(None).await;
    let new = a.id().thread;
    let shared = a.shared();
    shared.threads.lock().unwrap().remove(&old);
    a.refused(step(&old, "commit", &new), "unavailable", None).await;
    assert_eq!(a.state(&old), None);
    drop(shared);
    a.stop().await;
    // The relay still has the command, because it was not acknowledged.
    a.boot().await;
    until("the commit", || a.state(&old) == Some(MoveState::Moved)).await;
    let send = json!({ "op": "send", "thread": old, "text": "late", "delivery": "queue" });
    a.refused(send, "closed", Some(&new)).await;
    a.stop().await;
}

#[tokio::test]
async fn an_answer_that_comes_later_is_saved() {
    let mut a = Machine::new(None).await;
    let old = a.thread(None).await;
    let new = a.id().thread;
    let commit = step(&old, "commit", &new);
    let answer = a.call(commit.clone()).await;
    assert_eq!(answer["outcome"], "accepted");
    let shared = a.shared();
    let device = a.bundle.client.device.clone();
    let id = format!("cmd_move_{}", a.commands);
    until("the end of the command", || !shared.commands.is_open(&device, &id)).await;
    // A repeat gets the saved answer and does not run again.
    let digest = crate::crypto::command_digest(&commit).unwrap();
    let repeat = shared.commands.ledger.admit(&device, &id, &digest, DirectRouteTarget::Local, now()).unwrap();
    assert!(matches!(repeat, Admission::Done(Some(_))), "{repeat:?}");
    a.stop().await;
}

#[tokio::test]
async fn a_command_that_names_one_thread_twice_does_not_wait_for_itself() {
    let mut a = Machine::new(None).await;
    let old = a.thread(None).await;
    let fork = json!({ "op": "thread_fork", "thread": old, "sourceThread": old });
    assert_eq!(a.call(fork).await["outcome"], "rejected");
    a.send(&old, "still here").await;
    a.stop().await;
}
