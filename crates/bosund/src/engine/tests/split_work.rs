//! A main agent splits its work: three runtimes work in 自动, and each outcome comes back to it.

use super::*;
use crate::runtimes::{AdapterFuture, RuntimeAdapter, TurnResult};
use std::sync::atomic::{AtomicBool, Ordering};

type Prompts = Arc<Mutex<Vec<(String, RuntimeId, String)>>>;

/// Does what the text of its task says.
struct Worker {
    runtime: RuntimeId,
    thread: String,
    alive: AtomicBool,
    stop: Notify,
    prompts: Prompts,
    notes: Option<PathBuf>,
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
    fn start_or_resume<'a>(&'a self, _: RuntimeSessionConfig) -> AdapterFuture<'a, Result<String, AdapterError>> {
        Box::pin(async {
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
            let first = {
                let mut prompts = self.prompts.lock().unwrap();
                // Another attempt has the same words in a thread of its own.
                let first = !prompts.iter().any(|(_, _, prompt)| *prompt == req.prompt);
                prompts.push((self.thread.clone(), self.runtime, req.prompt.clone()));
                first
            };
            if req.prompt.contains("FAIL-ONCE") && first {
                return Err(AdapterError::Protocol(self.runtime, "broke".into()));
            }
            // `WRITES red` replaces the line of notes.txt that it read, once both of them have.
            let line = req.prompt.split("WRITES ").nth(1).and_then(|rest| rest.split_whitespace().next());
            if let (Some(line), Some(events), Some(file)) = (line, &events, &self.notes) {
                let old = fs::read_to_string(file).unwrap();
                until("both read the file", || {
                    let read = self.prompts.lock().unwrap().iter().filter(|(_, _, p)| p.contains("WRITES ")).count();
                    (read == 2).then_some(())
                }).await;
                if line == "blue" {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
                fs::write(file, format!("{line}\n")).unwrap();
                let _ = events.send(TurnEvent::ToolCallStarted {
                    call_id: "edit".into(), name: "Edit".into(), kind: "file_change".into(), input: json!({ "file_path": file }),
                });
                let _ = events.send(TurnEvent::ToolCallCompleted {
                    call_id: "edit".into(), name: "Edit".into(), output: json!({}), is_error: false,
                    diff: Some(format!("@@ -1 +1 @@\n-{}\n+{line}", old.trim())),
                });
            }
            let interrupted = req.prompt.contains("NEVER-ENDS");
            if interrupted {
                self.stop.notified().await;
                // An agent may take a while to stop.
                tokio::time::sleep(Duration::from_millis(700)).await;
            }
            let text = if interrupted { String::new() } else { format!("{} is done", self.runtime.as_str()) };
            if let Some(events) = events {
                if !interrupted {
                    let _ = events.send(TurnEvent::AssistantMessageCompleted {
                        item_id: Some("am".into()),
                        text: text.clone(),
                        phase: Some("final_answer".into()),
                    });
                }
                let _ = events.send(TurnEvent::Completed { text: text.clone(), native_session_id: None, interrupted });
            }
            Ok(TurnResult { text, native_session_id: None, interrupted })
        })
    }
    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async {
            self.stop.notify_one();
            Ok(())
        })
    }
    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        Box::pin(async {
            self.alive.store(false, Ordering::SeqCst);
            self.stop.notify_one();
            Ok(())
        })
    }
}

async fn until<T>(what: &str, mut ready: impl FnMut() -> Option<T>) -> T {
    let found = async {
        loop {
            if let Some(found) = ready() {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(15), found).await.unwrap_or_else(|_| panic!("timed out: {what}"))
}

#[tokio::test]
async fn split_work_runs_on_three_runtimes_and_every_outcome_reaches_the_main_agent() {
    let tmp = tempdir().unwrap();
    let project_dir = tmp.path().join("app");
    fs::create_dir_all(&project_dir).unwrap();
    let daemon = start_test_daemon(tmp.path()).await;
    let prompts = Prompts::default();
    let seen = Arc::clone(&prompts);
    *daemon.shared.test_adapter_factory.lock().unwrap() = Some(Arc::new(move |thread: &str, runtime| {
        Arc::new(Worker {
            runtime,
            thread: thread.to_owned(),
            alive: AtomicBool::new(false),
            stop: Notify::new(),
            prompts: Arc::clone(&seen),
            notes: None,
        })
    }));
    let (project, _) = daemon.projects.add_path(&project_dir, Some("app")).unwrap();
    let (mut client, bundle, _) = bootstrap_and_auth_client(&daemon).await;
    let desc = ThreadDescriptor::new(&bundle.account, &daemon.identity.device).unwrap();
    let parent = desc.thread.clone();
    let created = call_client_cmd(&mut client, &bundle, &daemon, "cmd_parent", json!({
        "op": "thread_create", "thread": parent, "nonce": desc.nonce, "project": project.id, "runtime": "claude",
    })).await;
    assert_eq!(created["outcome"], "accepted", "{created}");

    // The turn of the main agent, which calls the tool and then ends.
    let mcp = daemon.shared.current_task_mcp().unwrap();
    let queue = daemon.shared.current_queue_engine().unwrap();
    let turn = queue.lock_mutation(&parent).await;
    let (endpoint, guard) = mcp.begin_turn(crate::task_mcp::ActiveTurnBinding {
        thread_id: parent.clone(),
        run_id: "run_split".into(),
        mode: PermissionMode::AutoEdit,
        runtime_gen: "gen_1".into(),
        project_id: Some(project.id.clone()),
        is_child: false,
        project_chat: false,
        depth: 0,
        task_id: None,
        attempt_id: None,
    });
    let task = |runtime: &str, text: &str| {
        json!({ "target": daemon.identity.device, "project": project.id, "runtime": runtime, "text": text })
    };
    let spawn = |id: u64, tasks: Vec<Value>| {
        json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": "spawn_tasks", "arguments": { "tasks": tasks } } })
    };
    let batch = spawn(1, vec![task("codex", "BUILD"), task("claude", "FAIL-ONCE"), task("codex", "NEVER-ENDS")]);
    let (_, reply) = tokio::time::timeout(Duration::from_secs(10), post_task_mcp(mcp.port(), &endpoint.auth_header, &batch))
        .await.expect("no card holds up a batch in auto mode");
    assert_ne!(reply["result"]["isError"], true, "{reply}");
    let cards = || -> Vec<Value> {
        daemon.events.read_records(&parent, 0, 0, 1024).unwrap().iter()
            .map(|r| serde_json::from_str::<RecordBody>(&r.payload_json).unwrap())
            .filter(|r| r.kind == "approval_request" && r.status == "waiting").map(|r| json!(r.data)).collect()
    };
    assert_eq!(cards().len(), 0);

    // Antigravity follows the thread's mode like the other two.
    let batch = spawn(2, vec![task("agy", "TEST")]);
    let (_, reply) = tokio::time::timeout(Duration::from_secs(10), post_task_mcp(mcp.port(), &endpoint.auth_header, &batch))
        .await.expect("no card holds up Antigravity in auto mode");
    assert_ne!(reply["result"]["isError"], true, "{reply}");
    drop(guard);
    drop(turn);

    let orch = daemon.shared.current_orchestrator().unwrap();
    let find = |text: &'static str| {
        let (prompts, orch, parent) = (Arc::clone(&prompts), Arc::clone(&orch), parent.clone());
        until("the task starts", move || {
            let prompts = prompts.lock().unwrap();
            let (thread, runtime, _) = prompts.iter().find(|(thread, _, p)| *thread != parent && p.contains(text))?;
            Some((orch.list_tasks().into_iter().find(|t| t.child_thread == *thread)?, *runtime))
        })
    };
    let (build, build_on) = find("BUILD").await;
    let (broken, broken_on) = find("FAIL-ONCE").await;
    let (test, test_on) = find("TEST").await;
    let (endless, _) = find("NEVER-ENDS").await;
    assert_eq!((build_on, broken_on, test_on), (RuntimeId::Codex, RuntimeId::Claude, RuntimeId::Agy));

    let state = |task: &str| orch.get_task(task).unwrap().state;
    let row = |task: &str| latest_item(&daemon, &parent, &format!("itm_{task}")).map(|r| r.status);
    let told = |words: &[&str]| {
        prompts.lock().unwrap().iter().any(|(thread, _, p)| *thread == parent && words.iter().all(|w| p.contains(w)))
    };
    until("both results", || {
        (told(&[&build.task_id, "codex is done"]) && told(&[&test.task_id, "agy is done"])).then_some(())
    }).await;
    until("the failure", || told(&[&format!("[result of {}] (failed)", broken.task_id)]).then_some(())).await;
    assert_eq!((state(&build.task_id), state(&test.task_id)), (TaskState::Done, TaskState::Done));
    assert_eq!((row(&build.task_id).as_deref(), row(&broken.task_id).as_deref()), (Some("completed"), Some("failed")));
    // The one that works on is still shown as running, whatever happened to the others.
    assert_eq!((state(&endless.task_id), row(&endless.task_id).as_deref()), (TaskState::Running, Some("running")));

    // The person tries the failed one again, and it reports a second time.
    let again = call_client_cmd(&mut client, &bundle, &daemon, "cmd_retry", json!({
        "op": "task_retry", "thread": parent, "task": broken.task_id, "attempt": broken.attempt_id, "mode": "auto_edit", "origin": "user",
        "action": crate::approvals::sha256_b64u(&format!("retry:{}:{}:auto_edit", broken.task_id, broken.attempt_id)),
    })).await;
    assert_eq!(again["outcome"], "accepted", "{again}");
    until("the retried result", || told(&[&broken.task_id, "claude is done"]).then_some(())).await;
    assert_eq!((state(&broken.task_id), row(&broken.task_id).as_deref()), (TaskState::Done, Some("completed")));

    // The person stops the last one, and only that one.
    let stopped = call_client_cmd(&mut client, &bundle, &daemon, "cmd_stop", json!({
        "op": "task_cancel", "thread": parent, "origin": "user", "task": endless.task_id, "attempt": endless.attempt_id,
    })).await;
    assert_eq!(stopped["outcome"], "accepted", "{stopped}");
    until("the stopped task", || (state(&endless.task_id) == TaskState::Cancelled).then_some(())).await;
    let stopping = latest_item(&daemon, &parent, &format!("itm_{}", endless.task_id)).unwrap();
    assert_eq!((stopping.status.as_str(), &stopping.data["state"], &stopping.data["now"]), ("running", &json!("cancelling"), &json!("正在停止")));
    until("the stopped row", || (row(&endless.task_id).as_deref() == Some("cancelled")).then_some(())).await;
    assert_eq!(state(&build.task_id), TaskState::Done);

    assert_eq!(cards().len(), 0);
    daemon.shutdown().await;
}

#[tokio::test]
async fn two_tasks_that_overwrite_the_same_line_say_so() {
    let tmp = tempdir().unwrap();
    let project_dir = tmp.path().join("app");
    fs::create_dir_all(&project_dir).unwrap();
    let notes = project_dir.join("notes.txt");
    fs::write(&notes, "white\n").unwrap();
    let daemon = start_test_daemon(tmp.path()).await;
    let prompts = Prompts::default();
    let (seen, file) = (Arc::clone(&prompts), notes.clone());
    *daemon.shared.test_adapter_factory.lock().unwrap() = Some(Arc::new(move |thread: &str, runtime| {
        Arc::new(Worker {
            runtime,
            thread: thread.to_owned(),
            alive: AtomicBool::new(false),
            stop: Notify::new(),
            prompts: Arc::clone(&seen),
            notes: Some(file.clone()),
        })
    }));
    let (project, _) = daemon.projects.add_path(&project_dir, Some("app")).unwrap();
    let (mut client, bundle, _) = bootstrap_and_auth_client(&daemon).await;
    let desc = ThreadDescriptor::new(&bundle.account, &daemon.identity.device).unwrap();
    let parent = desc.thread.clone();
    call_client_cmd(&mut client, &bundle, &daemon, "cmd_parent", json!({
        "op": "thread_create", "thread": parent, "nonce": desc.nonce, "project": project.id, "runtime": "claude",
    })).await;
    let mcp = daemon.shared.current_task_mcp().unwrap();
    let (endpoint, _guard) = mcp.begin_turn(crate::task_mcp::ActiveTurnBinding {
        thread_id: parent.clone(),
        run_id: "run_split".into(),
        mode: PermissionMode::AutoEdit,
        runtime_gen: "gen_1".into(),
        project_id: Some(project.id.clone()),
        is_child: false,
        project_chat: false,
        depth: 0,
        task_id: None,
        attempt_id: None,
    });
    let task = |text: &str| json!({ "target": daemon.identity.device, "project": project.id, "runtime": "codex", "text": text });
    let batch = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
        "name": "spawn_tasks", "arguments": { "tasks": [task("WRITES red"), task("WRITES blue")] },
    } });
    post_task_mcp(mcp.port(), &endpoint.auth_header, &batch).await;
    let orch = daemon.shared.current_orchestrator().unwrap();
    let results = until("both tasks end", || {
        let results: Vec<String> = orch.list_tasks().into_iter()
            .filter(|t| t.state == TaskState::Done).filter_map(|t| t.result_summary).collect();
        (results.len() == 2).then_some(results)
    }).await;
    assert_eq!(fs::read_to_string(&notes).unwrap(), "blue\n");
    let warned: Vec<_> = results.iter().filter(|text| text.contains("notes.txt") && text.contains("盖掉")).collect();
    assert_eq!(warned.len(), 1, "{results:?}");
    daemon.shutdown().await;
}
