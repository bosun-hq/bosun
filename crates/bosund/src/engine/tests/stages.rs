//! The stages of a task: commits that are reviewed, confirmed by the user and merged into the parent's branch.
use super::*;
use crate::identity_ext::{LocalIdentityBundle, ThreadDescriptor};
use crate::runtimes::{AdapterFuture, RuntimeAdapter, TurnResult};
use crate::task_integration::Stage;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Weak;

type Prompts = Arc<Mutex<Vec<(String, String)>>>;

fn git(dir: &Path, args: &[&str]) -> String {
    let who = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
    let out = std::process::Command::new("git").args(who).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim_end().to_owned()
}

/// Runs the `SH` lines of its prompt in its folder, and submits the word after `VERDICT`.
struct Worker {
    runtime: RuntimeId,
    thread: String,
    alive: AtomicBool,
    cwd: Mutex<PathBuf>,
    shared: Weak<EngineShared>,
    prompts: Prompts,
}

impl RuntimeAdapter for Worker {
    fn runtime_id(&self) -> RuntimeId {
        self.runtime
    }
    fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool> {
        Box::pin(async { self.alive.load(Ordering::SeqCst) })
    }
    fn native_session_id<'a>(&'a self) -> AdapterFuture<'a, Option<String>> {
        Box::pin(async { Some(format!("native_{}", self.thread)) })
    }
    fn start_or_resume<'a>(&'a self, config: RuntimeSessionConfig) -> AdapterFuture<'a, Result<String, AdapterError>> {
        Box::pin(async move {
            *self.cwd.lock().unwrap() = config.cwd;
            self.alive.store(true, Ordering::SeqCst);
            Ok(format!("native_{}", self.thread))
        })
    }
    fn send_turn<'a>(
        &'a self,
        req: TurnRequest,
        events: Option<mpsc::UnboundedSender<TurnEvent>>,
    ) -> AdapterFuture<'a, Result<TurnResult, AdapterError>> {
        Box::pin(async move {
            self.prompts.lock().unwrap().push((self.thread.clone(), req.prompt.clone()));
            let cwd = self.cwd.lock().unwrap().clone();
            for line in req.prompt.lines().filter_map(|line| line.strip_prefix("SH ")) {
                let mut command = tokio::process::Command::new("sh");
                for who in ["AUTHOR", "COMMITTER"] {
                    command.env(format!("GIT_{who}_NAME"), "Child").env(format!("GIT_{who}_EMAIL"), "child@example.test");
                }
                let out = command.args(["-ec", line]).current_dir(&cwd).output().await.unwrap();
                assert!(out.status.success(), "{line}: {}", String::from_utf8_lossy(&out.stderr));
            }
            if let Some(verdict) = req.prompt.lines().find_map(|line| line.strip_prefix("VERDICT ")) {
                let shared = self.shared.upgrade().unwrap();
                let tasks = shared.current_orchestrator().unwrap().list_tasks();
                let attempt = tasks.into_iter().find(|t| t.child_thread == self.thread).unwrap().attempt_id;
                let value = json!({ "verdict": verdict, "summary": "looked at it", "findings": [] });
                let reply = task_outcome::submit(&shared, &attempt, &gen_id("req"), &value);
                assert_eq!(reply["accepted"], true, "{reply}");
            }
            let text = "finished".to_owned();
            if let Some(events) = events {
                let _ = events.send(TurnEvent::AssistantMessageCompleted {
                    item_id: Some("am".into()),
                    text: text.clone(),
                    phase: Some("final_answer".into()),
                });
                let _ = events.send(TurnEvent::Completed { text: text.clone(), native_session_id: None, interrupted: false });
            }
            Ok(TurnResult { text, native_session_id: None, interrupted: false })
        })
    }
    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async { Ok(()) })
    }
    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async {
            self.alive.store(false, Ordering::SeqCst);
            Ok(())
        })
    }
}

struct Stages {
    temp: tempfile::TempDir,
    daemon: RunningDaemon,
    client: InProcessRelayClient,
    bundle: LocalIdentityBundle,
    prompts: Prompts,
    project: String,
    parent: String,
    commands: u32,
}

fn employ(daemon: &RunningDaemon, prompts: &Prompts) {
    let (shared, prompts) = (Arc::downgrade(&daemon.shared), Arc::clone(prompts));
    *daemon.shared.test_adapter_factory.lock().unwrap() = Some(Arc::new(move |thread: &str, runtime| {
        Arc::new(Worker {
            runtime,
            thread: thread.to_owned(),
            alive: AtomicBool::new(false),
            cwd: Mutex::default(),
            shared: shared.clone(),
            prompts: Arc::clone(&prompts),
        })
    }));
}

impl Stages {
    async fn new() -> Self {
        let temp = tempdir().unwrap();
        let repo = temp.path().join("app");
        fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        fs::write(repo.join("file"), "one\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-q", "-m", "first"]);
        let daemon = start_test_daemon(temp.path()).await;
        let prompts = Prompts::default();
        employ(&daemon, &prompts);
        let (project, _) = daemon.projects.add_path(&repo, Some("app")).unwrap();
        let (client, bundle, _) = bootstrap_and_auth_client(&daemon).await;
        let mut s = Self {
            temp, daemon, client, bundle, prompts, project: project.id, parent: String::new(), commands: 0,
        };
        s.parent = s.thread("worktree").await;
        s
    }

    async fn thread(&mut self, workspace: &str) -> String {
        let desc = ThreadDescriptor::new(&self.bundle.account, &self.daemon.identity.device).unwrap();
        let reply = self.command(json!({
            "op": "thread_create", "thread": desc.thread, "nonce": desc.nonce, "project": self.project,
            "runtime": "codex", "mode": "auto_edit", "workspace": workspace,
        })).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
        desc.thread
    }

    async fn command(&mut self, body: Value) -> Value {
        self.commands += 1;
        let id = format!("cmd_stage_{}_{}", self.commands, gen_id("x"));
        call_client_cmd(&mut self.client, &self.bundle, &self.daemon, &id, body).await
    }

    /// The parent agent calls a tool.
    async fn tool(&self, thread: &str, name: &str, args: Value) -> Value {
        loop {
            let reply = self.call_tool(thread, name, &args).await;
            // A turn of the thread itself, which reads its news, took the place of this one. Nothing was done yet.
            if reply["message"] != "No active turn on this thread" {
                return reply;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn call_tool(&self, thread: &str, name: &str, args: &Value) -> Value {
        let mcp = self.daemon.shared.current_task_mcp().unwrap();
        let (endpoint, _turn) = mcp.begin_turn(crate::task_mcp::ActiveTurnBinding {
            thread_id: thread.to_owned(),
            run_id: gen_id("run"),
            mode: PermissionMode::AutoEdit,
            runtime_gen: "gen_1".into(),
            project_id: Some(self.project.clone()),
            is_child: false,
            project_chat: false,
            depth: 0,
            task_id: None,
            attempt_id: None,
        });
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } });
        let reply = post_task_mcp(mcp.port(), &endpoint.auth_header, &call).await.1["result"].clone();
        serde_json::from_str(reply["content"][0]["text"].as_str().unwrap()).unwrap()
    }

    fn task(&self, key: &str, text: &str, more: Value) -> Value {
        let mut task = json!({
            "clientKey": key, "target": self.daemon.identity.device, "project": self.project, "runtime": "codex", "text": text,
        });
        task.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        task
    }

    /// Spawns a batch and returns the task ids in its order.
    async fn spawn(&self, tasks: Vec<Value>) -> Vec<String> {
        let reply = self.tool(&self.parent, "spawn_tasks", json!({ "tasks": tasks })).await;
        let list = reply["tasks"].as_array().unwrap_or_else(|| panic!("{reply}"));
        list.iter().map(|task| task["task"].as_str().unwrap().to_owned()).collect()
    }

    async fn refused(&self, parent: &str, tasks: Vec<Value>) -> Value {
        self.tool(parent, "spawn_tasks", json!({ "tasks": tasks })).await["error"].clone()
    }

    fn tree(&self) -> PathBuf {
        self.daemon.paths.home.join("worktrees").join(&self.parent)
    }

    fn record(&self, task: &str) -> crate::orchestration::SubtaskRecord {
        self.daemon.orchestrator().unwrap().get_task(task).unwrap()
    }

    fn child_tree(&self, task: &str) -> PathBuf {
        self.daemon.paths.home.join("worktrees").join(self.record(task).child_thread)
    }

    fn card(&self, task: &str) -> Value {
        latest_item(&self.daemon, &self.parent, &format!("itm_{task}")).unwrap().data
    }

    fn stage(&self, task: &str) -> Stage {
        crate::task_integration::row(&self.daemon.shared, task).unwrap().stage
    }

    async fn until(&self, what: &str, mut ready: impl FnMut(&Self) -> bool) {
        for _ in 0..1_500 {
            if ready(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let rows: Vec<(String, Value)> = self.daemon.shared.task_store.load(crate::task_store::INTEGRATION).unwrap();
        panic!("timed out: {what}\n{rows:#?}\n{:#?}", self.prompts.lock().unwrap());
    }

    async fn reaches(&self, task: &str, stage: Stage) {
        self.until(&format!("{task} reaches {stage:?}"), |s| {
            // The card follows the row a moment later.
            s.stage(task) == stage && s.card(task)["integration"]["state"] == json!(stage)
        }).await;
    }

    fn told(&self, thread: &str, words: &[&str]) -> bool {
        self.prompts.lock().unwrap().iter().any(|(at, p)| at == thread && words.iter().all(|word| p.contains(word)))
    }

    fn decision(&self, task: &str, action: &str) -> Value {
        let (record, card) = (self.record(task), self.card(task));
        let mut body = json!({
            "op": "task_integrate", "thread": self.parent, "task": task, "attempt": record.attempt_id, "action": action, "origin": "user",
        });
        if action != "start" {
            body["head"] = card["integration"]["head"].clone();
            body["target"] = card["integration"]["target"].clone();
        }
        body
    }

    async fn level(&mut self, level: &str) {
        let body = json!({ "op": "task_stages_set", "thread": self.parent, "level": level, "origin": "user" });
        assert_eq!(self.command(body).await["outcome"], "accepted");
    }

    async fn send(&self, task: &str, text: &str) {
        let reply = self.tool(&self.parent, "send_to_task", json!({ "task": task, "text": text })).await;
        assert!(matches!(reply["outcome"].as_str(), Some("queued" | "dispatched")), "{reply}");
    }
}

const COMMIT: &str = "git add -A && git commit -q -m work";

#[tokio::test]
async fn a_change_is_reviewed_confirmed_and_merged_before_the_next_stage_starts() {
    let mut s = Stages::new().await;
    let tasks = s.spawn(vec![
        s.task("build", &format!("Add the cache\nSH echo two > new && {COMMIT}"), json!({ "integrate": true })),
        s.task("check", "SH test \"$(cat new)\" = two\nVERDICT pass", json!({ "reviews": "build", "runtime": "claude" })),
        s.task("next", "SH test \"$(cat new)\" = two", json!({ "dependsOn": ["build"], "isolation": "worktree" })),
    ]).await;
    let [build, check, next] = [&tasks[0], &tasks[1], &tasks[2]];
    s.reaches(build, Stage::Confirm).await;

    let head = git(&s.child_tree(build), &["rev-parse", "HEAD"]);
    let card = s.card(build)["integration"].clone();
    assert_eq!((&card["state"], &card["head"], &card["level"]), (&json!("confirm"), &json!(head), &json!("merge")));
    assert_eq!(card["target"], json!(format!("refs/heads/bosun/{}", s.parent)));
    assert_eq!((&card["added"], &card["removed"], &card["fileCount"]), (&json!(1), &json!(0), &json!(1)));
    assert_eq!(card["files"], json!([{ "path": "new", "added": 1, "removed": 0 }]));
    assert_eq!((&card["review"]["verdict"], &card["review"]["task"]), (&json!("pass"), &json!(check)));
    assert_eq!((s.record(check).mode, &s.card(check)["reviews"]), (PermissionMode::ReadOnly, &json!(build)));
    // Nothing goes on before the user agrees.
    assert_eq!((s.record(next).state, &s.card(next)["blockedBy"]), (TaskState::Blocked, &json!([build])));
    assert!(!s.tree().join("new").exists());

    // What the user did not see is not merged.
    let mut wrong = s.decision(build, "merge");
    wrong["head"] = json!("a".repeat(40));
    assert_eq!(s.command(wrong).await["reason"], "stale");
    let agree = s.decision(build, "merge");
    assert_eq!(s.command(agree.clone()).await["outcome"], "accepted");
    // A second device is a moment later.
    assert_eq!(s.command(agree).await["outcome"], "accepted");
    s.reaches(build, Stage::Merged).await;
    assert_eq!(fs::read_to_string(s.tree().join("new")).unwrap(), "two\n");
    assert_eq!(git(&s.tree(), &["status", "--porcelain"]), "");
    assert_eq!(git(&s.tree(), &["rev-list", "--count", &format!("main..{head}")]), "1");
    // The project's own checkout belongs to the user.
    assert!(!s.temp.path().join("app/new").exists());

    s.until("the next stage", |s| s.record(next).state == TaskState::Done).await;
    s.until("the news", |s| s.told(&s.parent, &["[integration of", "is merged into your branch"])).await;
    let status = s.tool(&s.parent, "task_status", json!({ "tasks": [build] })).await;
    assert_eq!(status["tasks"][0]["integration"]["state"], "merged", "{status}");
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn a_verdict_only_counts_for_the_commit_it_looked_at() {
    let mut s = Stages::new().await;
    s.level("auto").await;
    let tasks = s.spawn(vec![
        s.task("build", &format!("SH echo bad > new && {COMMIT}"), json!({ "integrate": true })),
        s.task("check", "VERDICT changes", json!({ "reviews": "build" })),
    ]).await;
    let [build, check] = [&tasks[0], &tasks[1]];
    s.reaches(build, Stage::Changes).await;
    assert_eq!(s.card(build)["integration"]["review"]["verdict"], "changes");
    let agree = s.decision(build, "merge");
    assert_eq!(s.command(agree).await["reason"], "stale");

    s.send(build, &format!("SH echo good > new && {COMMIT}")).await;
    s.reaches(build, Stage::Stale).await;
    s.until("the parent hears of it", |s| s.told(&s.parent, &["Call retry_task for the review"])).await;
    let again = s.tool(&s.parent, "retry_task", json!({ "task": check, "text": "SH test \"$(cat new)\" = good\nVERDICT pass" })).await;
    assert_eq!(again["task"], json!(check), "{again}");
    s.reaches(build, Stage::Merged).await;
    assert_eq!(fs::read_to_string(s.tree().join("new")).unwrap(), "good\n");
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn changes_to_the_same_line_conflict_and_leave_the_branch_alone() {
    let mut s = Stages::new().await;
    s.level("auto").await;
    let tasks = s.spawn(vec![
        s.task("red", &format!("SH echo red > file && {COMMIT}"), json!({ "integrate": true })),
        s.task("blue", &format!("SH echo blue > file && {COMMIT}"), json!({ "integrate": true })),
        s.task("other", &format!("SH echo other > other && {COMMIT}"), json!({ "integrate": true })),
    ]).await;
    s.until("two are merged", |s| {
        let stages: Vec<Stage> = tasks.iter().map(|task| s.stage(task)).collect();
        stages.iter().filter(|stage| **stage == Stage::Merged).count() == 2 && stages.contains(&Stage::Conflict)
    }).await;
    let (loser, winner) = if s.stage(&tasks[0]) == Stage::Conflict { (&tasks[0], &tasks[1]) } else { (&tasks[1], &tasks[0]) };
    s.reaches(loser, Stage::Conflict).await;
    assert_eq!(s.card(loser)["integration"]["conflicts"], json!(["file"]));
    let line = fs::read_to_string(s.child_tree(winner).join("file")).unwrap();
    assert_eq!(fs::read_to_string(s.tree().join("file")).unwrap(), line);
    assert_eq!(git(&s.tree(), &["status", "--porcelain"]), "");
    s.until("the parent hears of it", |s| s.told(&s.parent, &[loser, "conflicts with your branch in:\nfile"])).await;

    // The subtask takes the branch in and settles it there.
    s.send(loser, &format!("SH git merge -q -X ours bosun/{} -m take && echo both >> file && {COMMIT}", s.parent)).await;
    s.reaches(loser, Stage::Merged).await;
    assert!(fs::read_to_string(s.tree().join("file")).unwrap().ends_with("both\n") && s.tree().join("other").exists());
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn work_that_was_sent_back_needs_a_new_commit_and_a_new_decision() {
    let mut s = Stages::new().await;
    let task = &s.spawn(vec![s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true }))]).await[0].clone();
    s.reaches(task, Stage::Confirm).await;
    let mut back = s.decision(task, "return");
    assert_eq!(s.command(back.clone()).await["reason"], "invalid");
    back["reason"] = json!(format!("Use three\nSH echo three > new && {COMMIT}"));
    let old = s.decision(task, "merge");
    assert_eq!(s.command(back).await["outcome"], "accepted");
    let child = s.record(task).child_thread;
    s.until("the reason arrives", |s| s.told(&child, &["did not merge them yet", "Use three"])).await;
    s.until("the new commit", |s| s.stage(task) == Stage::Confirm && s.card(task)["integration"]["head"] != old["head"]).await;
    assert_eq!(s.command(old).await["reason"], "stale");
    let agree = s.decision(task, "merge");
    assert_eq!(s.command(agree).await["outcome"], "accepted");
    s.reaches(task, Stage::Merged).await;
    assert_eq!(fs::read_to_string(s.tree().join("new")).unwrap(), "three\n");
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn a_merge_waits_for_a_clean_parent_and_survives_a_restart() {
    let mut s = Stages::new().await;
    let text = format!("SH echo two > new && {COMMIT} && echo rest > forgotten");
    let task = &s.spawn(vec![s.task("build", &text, json!({ "integrate": true }))]).await[0].clone();
    s.reaches(task, Stage::Uncommitted).await;
    s.until("the parent hears of it", |s| s.told(&s.parent, &[task, "uncommitted changes"])).await;
    s.send(task, &format!("SH {COMMIT}")).await;
    s.reaches(task, Stage::Confirm).await;

    fs::write(s.tree().join("file"), "the parent works here\n").unwrap();
    let agree = s.decision(task, "merge");
    assert_eq!(s.command(agree).await["outcome"], "accepted");
    s.until("it waits", |s| s.card(task)["integration"]["reason"] == "target_dirty").await;
    assert_eq!(fs::read_to_string(s.tree().join("file")).unwrap(), "the parent works here\n");
    s.until("the parent hears of it", |s| s.told(&s.parent, &["your worktree has uncommitted changes"])).await;
    // Here the work after a turn outlives its daemon, and would write into the records of the next one.
    let mut before = None;
    loop {
        let head = s.daemon.events.head(&s.parent).unwrap().map(|head| head.seq);
        if before == head {
            break;
        }
        before = head;
        tokio::time::sleep(Duration::from_secs(1)).await;
    }

    // The daemon stops, and starts again when the parent has committed.
    let Stages { temp, daemon, client, bundle, prompts, project, parent, commands } = s;
    drop(client);
    let home = daemon.paths.home.clone();
    daemon.shutdown().await;
    let tree = home.join("worktrees").join(&parent);
    git(&tree, &["commit", "-q", "-am", "parent"]);
    let daemon = start_test_daemon(temp.path()).await;
    employ(&daemon, &prompts);
    let client = daemon.broker.as_ref().unwrap().open_in_process_client();
    let s = Stages { temp, daemon, client, bundle, prompts, project, parent, commands };
    s.reaches(task, Stage::Merged).await;
    let merges = || git(&s.tree(), &["rev-list", "--merges", "--count", "HEAD"]);
    assert_eq!((merges().as_str(), s.tree().join("forgotten").exists()), ("1", true));

    // A crash after the merge and before the note finds the commits in the branch.
    let mut row = crate::task_integration::row(&s.daemon.shared, task).unwrap();
    row.stage = Stage::Queued;
    s.daemon.shared.task_store.put(crate::task_store::INTEGRATION, task, &row).unwrap();
    s.reaches(task, Stage::Merged).await;
    assert_eq!(merges(), "1");
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn a_thread_can_ask_before_each_stage() {
    let mut s = Stages::new().await;
    s.level("each").await;
    let tasks = s.spawn(vec![
        s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true })),
        s.task("check", "VERDICT pass", json!({ "reviews": "build" })),
    ]).await;
    let [build, check] = [&tasks[0], &tasks[1]];
    s.until("the review waits for the user", |s| s.card(check)["held"] == true).await;
    assert_eq!((s.record(check).state, s.stage(build)), (TaskState::Blocked, Stage::Reviewing));
    let start = s.decision(check, "start");
    assert_eq!(s.command(start.clone()).await["outcome"], "accepted");
    s.reaches(build, Stage::Confirm).await;
    assert_eq!(s.command(start).await["outcome"], "accepted");
    assert!(s.card(check)["held"].is_null());

    // Less asking starts what waits. An unknown level changes nothing.
    let wrong = json!({ "op": "task_stages_set", "thread": s.parent, "level": "never", "origin": "user" });
    assert_eq!(s.command(wrong).await["reason"], "invalid");
    s.level("auto").await;
    s.reaches(build, Stage::Merged).await;
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn stages_that_cannot_work_are_refused_at_once() {
    let mut s = Stages::new().await;
    for (more, code) in [
        (json!({ "integrate": true, "workspace": "shared" }), "invalid"),
        (json!({ "integrate": true, "isolation": "worktree", "base": "main" }), "invalid"),
        (json!({ "integrate": true, "mode": "read_only" }), "invalid"),
        (json!({ "integrate": true, "reviews": "build" }), "invalid"),
        (json!({ "reviews": "build", "runtime": "agy" }), "unsupported_target"),
        (json!({ "reviews": "build", "mode": "auto_edit" }), "invalid"),
        (json!({ "reviews": "build", "returns": true }), "invalid"),
        (json!({ "reviews": "plain" }), "dependency_invalid"),
        (json!({ "dependsOn": ["build"] }), "invalid"),
    ] {
        let batch = vec![s.task("build", "x", json!({ "integrate": true })), s.task("plain", "y", json!({})), s.task("other", "z", more.clone())];
        assert_eq!(s.refused(&s.parent, batch).await, code, "{more}");
    }
    let batch = vec![s.task("build", "x", json!({ "integrate": true }))];
    let shared = s.thread("shared").await;
    assert_eq!(s.refused(&shared, batch).await, "invalid");
    assert!(s.daemon.orchestrator().unwrap().list_tasks().is_empty());
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn a_base_that_the_agent_named_stays() {
    let mut s = Stages::new().await;
    s.level("auto").await;
    let first = git(&s.tree(), &["rev-parse", "HEAD"]);
    let tasks = s.spawn(vec![
        s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true })),
        s.task("old", "SH test ! -e new", json!({ "dependsOn": ["build"], "workspace": "worktree", "base": first })),
    ]).await;
    s.reaches(&tasks[0], Stage::Merged).await;
    s.until("the other one", |s| s.record(&tasks[1]).state == TaskState::Done).await;
    assert_eq!(git(&s.child_tree(&tasks[1]), &["rev-parse", "HEAD"]), first);
    s.daemon.shutdown().await;
}

/// Makes a finished subtask look like one of another machine of the account that is away.
fn send_away(s: &Stages, task: &str) -> crate::orchestration::SubtaskRecord {
    use crate::identity_ext::{build_add_entry, join_request};
    let far = crate::crypto::create_device(DeviceRole::Machine);
    {
        let mut list = s.daemon.shared.terminal_device_list.lock().unwrap();
        let client = &s.bundle.client;
        let entry = build_add_entry(&list, &client.device, &client.sign_seed, &join_request(&far, &s.bundle.account), 1_734_000_001_000).unwrap();
        list.append(&entry).unwrap();
    }
    let store = &s.daemon.shared.task_store;
    let mut row: Value = store.get(crate::task_store::INTEGRATION, task).unwrap().unwrap();
    row["remote"] = json!({ "head": row["head"], "clean": true, "busy": false });
    store.put(crate::task_store::INTEGRATION, task, &row).unwrap();
    let record = crate::orchestration::SubtaskRecord { target_machine: far.device, ..s.record(task) };
    s.daemon.orchestrator().unwrap().register_sibling(record.clone());
    record
}

fn change_file(tree: &Path) {
    fs::write(tree.join("file"), "parent\n").unwrap();
    git(tree, &["commit", "-q", "-am", "parent"]);
}

/// A change to the line that `change_file` changed, from the commit before it.
const SAME_LINE: &str = "git reset -q --hard main && echo child > file && git commit -q -am work";

#[tokio::test]
async fn a_review_that_starts_during_a_trial_counts() {
    let mut s = Stages::new().await;
    let task = &s.spawn(vec![s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true }))]).await[0].clone();
    s.reaches(task, Stage::Confirm).await;
    // What a judgement read before the review was there cannot be saved over it.
    let before = crate::task_integration::row(&s.daemon.shared, task).unwrap();
    let check = &s.spawn(vec![s.task("check", "VERDICT changes", json!({ "reviews": task }))]).await[0].clone();
    assert!(!crate::task_integration::replace(&s.daemon.shared, task, &before, &before));
    s.reaches(task, Stage::Changes).await;
    assert_eq!(s.card(task)["integration"]["review"]["task"], json!(check));
    let agree = s.decision(task, "merge");
    assert_eq!(s.command(agree).await["reason"], "stale");

    // A review that cannot be read is no pass.
    let store = &s.daemon.shared.task_store;
    let mut row: Value = store.get(crate::task_store::INTEGRATION, task).unwrap().unwrap();
    row["reviews"] = json!(["tsk_gone"]);
    store.put(crate::task_store::INTEGRATION, task, &row).unwrap();
    s.level("auto").await;
    s.reaches(task, Stage::Reviewing).await;
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn a_merge_overwrites_no_file_that_git_ignores() {
    let mut s = Stages::new().await;
    s.level("auto").await;
    fs::write(s.temp.path().join("app/.git/info/exclude"), "/.env\n/kept\n").unwrap();
    fs::write(s.tree().join(".env"), "mine\n").unwrap();
    fs::write(s.tree().join("kept"), "mine\n").unwrap();
    // `branch.<name>.mergeOptions` cannot turn the merge into something else either.
    git(&s.tree(), &["config", &format!("branch.bosun/{}.mergeOptions", s.parent), "--squash"]);
    let text = "SH mkdir kept && echo theirs > kept/a && echo theirs > .env && git add -f .env kept && git commit -q -m work";
    let task = &s.spawn(vec![s.task("build", text, json!({ "integrate": true }))]).await[0].clone();
    s.until("it waits", |s| s.card(task)["integration"]["reason"] == "target_dirty").await;
    assert_eq!(s.card(task)["integration"]["conflicts"], json!([".env", "kept/a"]));
    s.until("the parent hears which", |s| s.told(&s.parent, &["In the way:\n.env\nkept/a"])).await;
    assert_eq!(fs::read_to_string(s.tree().join(".env")).unwrap(), "mine\n");
    assert_eq!(git(&s.tree(), &["status", "--porcelain"]), "");

    fs::remove_file(s.tree().join(".env")).unwrap();
    fs::remove_file(s.tree().join("kept")).unwrap();
    s.reaches(task, Stage::Merged).await;
    assert_eq!(fs::read_to_string(s.tree().join(".env")).unwrap(), "theirs\n");
    assert_eq!(git(&s.tree(), &["status", "--porcelain"]), "");
    assert!(s.card(task)["integration"]["conflicts"].is_null());
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn a_merge_driver_of_the_repository_never_runs() {
    let s = Stages::new().await;
    change_file(&s.tree());
    let ran = s.temp.path().join("ran");
    // A `=` in the name must not hide it.
    let text = format!(
        "SH {SAME_LINE} && git config 'merge.a=b.driver' 'touch {}' && echo 'file merge=a=b' > \"$(git rev-parse --git-common-dir)/info/attributes\"",
        ran.display()
    );
    let task = &s.spawn(vec![s.task("build", &text, json!({ "integrate": true }))]).await[0].clone();
    s.reaches(task, Stage::Conflict).await;
    assert_eq!(s.card(task)["integration"]["conflicts"], json!(["file"]));
    assert!(!ran.exists());
    // Git itself would have run it.
    let _ = std::process::Command::new("git").args(["merge-tree", "--write-tree", "HEAD"]).arg(git(&s.child_tree(task), &["rev-parse", "HEAD"]))
        .current_dir(s.tree()).output().unwrap();
    assert!(ran.exists());
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn more_work_for_another_machine_makes_its_last_answer_void() {
    let mut s = Stages::new().await;
    s.level("auto").await;
    fs::write(s.tree().join("file"), "the parent works here\n").unwrap();
    let task = &s.spawn(vec![s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true }))]).await[0].clone();
    s.until("it waits", |s| s.card(task)["integration"]["reason"] == "target_dirty").await;
    send_away(&s, task);
    let reply = s.tool(&s.parent, "send_to_task", json!({ "task": task, "text": "Fix it" })).await;
    assert_eq!(reply["outcome"], "delivery_unknown", "{reply}");
    assert_eq!((s.stage(task), &s.card(task)["integration"]["state"]), (Stage::Working, &json!("working")));
    git(&s.tree(), &["checkout", "-q", "file"]);
    s.daemon.shared.integrations.poke();
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert_eq!(s.stage(task), Stage::Working);
    assert!(!s.tree().join("new").exists());

    // The same goes for a subtask that is merged already.
    let row: Value = s.daemon.shared.task_store.get(crate::task_store::INTEGRATION, task).unwrap().unwrap();
    let mut merged = row.clone();
    merged["stage"] = json!("merged");
    s.daemon.shared.task_store.put(crate::task_store::INTEGRATION, task, &merged).unwrap();
    crate::task_integration::followed_up(&s.daemon.shared, &s.daemon.orchestrator().unwrap(), &s.record(task));
    assert_eq!(s.stage(task), Stage::Working);
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn what_was_sent_back_to_a_machine_that_is_away_is_not_merged() {
    let mut s = Stages::new().await;
    s.level("auto").await;
    fs::write(s.tree().join("file"), "the parent works here\n").unwrap();
    let task = &s.spawn(vec![s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true }))]).await[0].clone();
    s.until("it waits", |s| s.card(task)["integration"]["reason"] == "target_dirty").await;
    send_away(&s, task);
    let mut back = s.decision(task, "return");
    back["reason"] = json!("Not like this");
    let command = crate::thread_ops::ParsedTaskIntegrate::parse(&back).unwrap();
    let device = s.bundle.client.device.clone();
    crate::task_integration::decide(&s.daemon.shared, command, &device, "itm_back".into()).await.unwrap();
    git(&s.tree(), &["checkout", "-q", "file"]);
    s.daemon.shared.integrations.poke();
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert_eq!((s.stage(task), s.tree().join("new").exists()), (Stage::Returned, false));

    // Neither is it when the machine left the account and the reason cannot be sent.
    let gone = crate::orchestration::SubtaskRecord { target_machine: "dev_gone".into(), ..s.record(task) };
    s.daemon.orchestrator().unwrap().register_sibling(gone);
    let command = crate::thread_ops::ParsedTaskIntegrate::parse(&back).unwrap();
    let refused = crate::task_integration::decide(&s.daemon.shared, command, &device, "itm_again".into()).await;
    assert_eq!((refused, s.stage(task)), (Err("unavailable"), Stage::Returned));
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn only_the_person_merges_into_a_thread_that_may_only_read() {
    let mut s = Stages::new().await;
    s.level("auto").await;
    let go = s.temp.path().join("go");
    let text = format!("SH while ! test -e {}; do sleep 0.05; done; echo two > new && {COMMIT}", go.display());
    let task = &s.spawn(vec![s.task("build", &text, json!({ "integrate": true }))]).await[0].clone();
    let mode = json!({ "op": "permission_mode_set", "thread": s.parent, "mode": "read_only" });
    assert_eq!(s.command(mode).await["outcome"], "accepted");
    fs::write(go, "").unwrap();
    s.reaches(task, Stage::Confirm).await;
    let agree = s.decision(task, "merge");
    assert_eq!(s.command(agree).await["outcome"], "accepted");
    s.reaches(task, Stage::Merged).await;
    s.daemon.shutdown().await;
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_merge_checks_the_level_and_the_confirmation_again() {
    let mut s = Stages::new().await;
    s.level("auto").await;
    fs::write(s.tree().join("file"), "the parent works here\n").unwrap();
    let task = &s.spawn(vec![s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true }))]).await[0].clone();
    s.until("it waits", |s| s.card(task)["integration"]["reason"] == "target_dirty").await;
    // The level changes after the judgement, and nobody looks again before the merge.
    let shared = Arc::clone(&s.daemon.shared);
    let turn = crate::task_integration::pause(&shared);
    s.level("merge").await;
    git(&s.tree(), &["checkout", "-q", "file"]);
    let (record, mut row) = (s.record(task), crate::task_integration::row(&shared, task).unwrap());
    assert_eq!(crate::task_integration::merge(&shared, &shared.current_orchestrator().unwrap(), &record, &mut row), Err("stale"));
    drop(turn);
    s.reaches(task, Stage::Confirm).await;
    assert!(!s.tree().join("new").exists());

    // A confirmation of a device that was removed since does not count.
    let agree = s.decision(task, "merge");
    fs::write(s.tree().join("file"), "the parent works here\n").unwrap();
    assert_eq!(s.command(agree).await["outcome"], "accepted");
    s.until("it waits", |s| s.card(task)["integration"]["reason"] == "target_dirty").await;
    {
        use crate::identity_ext::{build_add_entry, build_revoke_entry, join_request};
        let mut list = s.daemon.shared.terminal_device_list.lock().unwrap();
        let (first, other) = (&s.bundle.client, crate::crypto::create_device(DeviceRole::Client));
        let entry = build_add_entry(&list, &first.device, &first.sign_seed, &join_request(&other, &s.bundle.account), 1_734_000_001_000).unwrap();
        list.append(&entry).unwrap();
        let entry = build_revoke_entry(&list, &other.device, &other.sign_seed, &first.device, 1_734_000_002_000, Vec::new()).unwrap();
        list.append(&entry).unwrap();
    }
    git(&s.tree(), &["checkout", "-q", "file"]);
    crate::task_integration::look_again(&s.daemon.shared);
    s.reaches(task, Stage::Confirm).await;
    assert!(!s.tree().join("new").exists());
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn an_undone_merge_is_asked_about_again() {
    let mut s = Stages::new().await;
    let before = git(&s.tree(), &["rev-parse", "HEAD"]);
    let task = &s.spawn(vec![s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true }))]).await[0].clone();
    s.reaches(task, Stage::Confirm).await;
    let agree = s.decision(task, "merge");
    assert_eq!(s.command(agree).await["outcome"], "accepted");
    s.reaches(task, Stage::Merged).await;
    git(&s.tree(), &["reset", "-q", "--hard", &before]);
    let seen = crate::task_integration::signature_of(&s.daemon.shared, task);
    s.send(task, "Is it done?").await;
    let child = s.record(task).child_thread;
    s.until("the answer", |s| {
        let is_idle = s.daemon.shared.threads.lock().unwrap()[&child].active_run.is_none();
        s.told(&child, &["Is it done?"]) && is_idle && s.daemon.shared.queue_store.depth(&child).unwrap() == 0
    }).await;
    // The turn shows even when nobody saw it run.
    assert_ne!(crate::task_integration::signature_of(&s.daemon.shared, task), seen);
    s.reaches(task, Stage::Confirm).await;
    assert!(!s.tree().join("new").exists());
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn a_moved_submodule_does_not_hold_the_next_merge_back() {
    let mut s = Stages::new().await;
    let (app, part) = (s.temp.path().join("app"), s.temp.path().join("part"));
    fs::create_dir_all(&part).unwrap();
    git(&part, &["init", "-q"]);
    for text in ["one", "two"] {
        git(&part, &["commit", "-q", "--allow-empty", "-m", text]);
    }
    let allow = ["-c", "protocol.file.allow=always"];
    git(&app, &[&allow[..], &["submodule", "--quiet", "add", part.to_str().unwrap(), "part"]].concat());
    git(&app, &["commit", "-q", "-m", "part"]);
    s.parent = s.thread("worktree").await;
    git(&s.tree(), &[&allow[..], &["submodule", "--quiet", "update", "--init"]].concat());
    s.level("auto").await;
    let older = git(&part, &["rev-parse", "HEAD~1"]);
    let tasks = s.spawn(vec![
        s.task("bump", &format!("SH git update-index --cacheinfo 160000,{older},part && git commit -q -m bump"), json!({ "integrate": true })),
        s.task("next", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true, "dependsOn": ["bump"] })),
    ]).await;
    s.reaches(&tasks[0], Stage::Merged).await;
    s.reaches(&tasks[1], Stage::Merged).await;
    assert_eq!(git(&s.tree(), &["status", "--porcelain"]), " M part");
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn a_submodule_with_work_in_it_is_not_replaced_by_a_file() {
    let mut s = Stages::new().await;
    let (app, part) = (s.temp.path().join("app"), s.temp.path().join("part"));
    fs::create_dir_all(&part).unwrap();
    git(&part, &["init", "-q"]);
    git(&part, &["commit", "-q", "--allow-empty", "-m", "one"]);
    let allow = ["-c", "protocol.file.allow=always"];
    git(&app, &[&allow[..], &["submodule", "--quiet", "add", part.to_str().unwrap(), "part"]].concat());
    git(&app, &["commit", "-q", "-m", "part"]);
    s.parent = s.thread("worktree").await;
    git(&s.tree(), &[&allow[..], &["submodule", "--quiet", "update", "--init"]].concat());
    let work = s.tree().join("part/work");
    fs::write(&work, "mine").unwrap();
    s.level("auto").await;
    let vendor = "SH git rm -q --cached part && rm -rf part && echo file > part && git add part && git commit -q -m vendor";
    let task = &s.spawn(vec![s.task("vendor", vendor, json!({ "integrate": true }))]).await[0].clone();
    s.until("the folder holds the merge back", |s| {
        let card = &s.card(task)["integration"];
        card["reason"] == "target_dirty" && card["conflicts"] == json!(["part"])
    }).await;
    assert_eq!(fs::read_to_string(&work).unwrap(), "mine");
    s.daemon.shutdown().await;
}

#[tokio::test]
async fn news_that_a_crash_cut_off_are_told_and_what_it_left_goes() {
    let s = Stages::new().await;
    let task = &s.spawn(vec![s.task("build", &format!("SH echo two > new && {COMMIT}"), json!({ "integrate": true }))]).await[0].clone();
    s.reaches(task, Stage::Confirm).await;
    let store = &s.daemon.shared.task_store;
    let mut row: Value = store.get(crate::task_store::INTEGRATION, task).unwrap().unwrap();
    (row["stage"], row["reason"], row["untold"]) = (json!("unavailable"), json!("no_commits"), json!(true));
    store.put(crate::task_store::INTEGRATION, task, &row).unwrap();
    crate::task_integration::look_again(&s.daemon.shared);
    s.until("the parent hears of it", |s| s.told(&s.parent, &["cannot be merged: no_commits"])).await;
    s.reaches(task, Stage::Confirm).await;

    let app = s.temp.path().join("app");
    let kept = crate::task_integration::kept_ref(task);
    for name in [kept.as_str(), "refs/bosun/tasks/unknown", &format!("refs/bosun/bases/{}", "a".repeat(40)), "refs/bosun/other"] {
        git(&app, &["update-ref", name, "HEAD"]);
    }
    let left = s.daemon.paths.home.join("integration/left");
    fs::create_dir_all(&left).unwrap();
    fs::write(left.join("commits.bundle"), "x").unwrap();
    let Stages { temp, daemon, client, .. } = s;
    drop(client);
    daemon.shutdown().await;
    let daemon = start_test_daemon(temp.path()).await;
    for _ in 0..500 {
        if !left.exists() && git(&app, &["for-each-ref", "refs/bosun"]).lines().count() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!left.exists());
    assert_eq!(git(&app, &["for-each-ref", "--format=%(refname)", "refs/bosun"]), format!("refs/bosun/other\n{kept}"));
    daemon.shutdown().await;
}
