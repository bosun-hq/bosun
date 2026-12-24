//! A thread at its usage limit, from the failed run to the turn that continues it.

use super::*;
use crate::runtimes::codex::CodexAdapter;
use crate::runtimes::RuntimeAdapter;
use std::os::unix::fs::PermissionsExt;

const CODEX: &str = r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) result='{"serverInfo":{"name":"fixture"}}' ;;
    *'"method":"thread/start"'*) result='{"thread":{"id":"native"}}' ;;
    *'"method":"turn/start"'*)
      printf '%s\n' "$line" >> "$0.turns"
      printf '{"id":%s,"result":{"turn":{"id":"turn"}}}\n' "$id"
      printf '{"method":"turn/completed","params":{"threadId":"native","turn":{"id":"turn","status":"completed"}}}\n'
      continue ;;
    *) result='{"config":{},"data":[]}' ;;
  esac
  [ -z "$id" ] || printf '{"id":%s,"result":%s}\n' "$id" "$result"
done
"#;

struct Fixture {
    tmp: tempfile::TempDir,
    daemon: RunningDaemon,
    client: InProcessRelayClient,
    bundle: crate::identity_ext::LocalIdentityBundle,
    thread: String,
    commands: usize,
}

impl Fixture {
    async fn new() -> Self {
        let tmp = tempdir().unwrap();
        let daemon = start_test_daemon(tmp.path()).await;
        let (client, bundle, _) = bootstrap_and_auth_client(&daemon).await;
        let thread = ThreadDescriptor::new(&bundle.account, &daemon.identity.device).unwrap();
        let mut fixture = Self { tmp, daemon, client, bundle, thread: thread.thread.clone(), commands: 0 };
        let created = fixture.call(json!({
            "op": "thread_create", "nonce": thread.nonce, "runtime": "codex", "mode": "read_only", "project": null,
        })).await;
        assert_eq!(created["outcome"], "accepted", "{created}");
        let script = fixture.tmp.path().join("codex");
        std::fs::write(&script, CODEX).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let adapter = Arc::new(CodexAdapter::new());
        adapter.start_or_resume(RuntimeSessionConfig {
            thread_id: fixture.thread.clone(),
            cwd: fixture.tmp.path().to_owned(),
            mode: PermissionMode::ReadOnly,
            model: None,
            binary_override: Some(script),
            native_session_id: None,
        }).await.unwrap();
        fixture.daemon.shared.supervisor.register(&fixture.thread, adapter, None).await;
        fixture
    }

    async fn call(&mut self, mut body: Value) -> Value {
        self.commands += 1;
        body["thread"] = json!(self.thread);
        call_client_cmd(&mut self.client, &self.bundle, &self.daemon, &format!("cmd_{}", self.commands), body).await
    }

    fn run(&self, run: &str, status: &str, data: Value) {
        self.daemon.shared.emit_thread_record(&self.thread, &RecordBody {
            item: run.into(), kind: "run".into(), run: Some(run.into()), ts: Utc::now().timestamp_millis(),
            status: status.into(), data, native: None,
        }).unwrap();
    }

    fn reach_limit(&self, run: &str, reset_at: Option<i64>) -> RecordBody {
        self.run(run, "running", json!({}));
        self.run(run, "failed", json!({ "failure": {
            "class": "usage_limit", "retryable": false, "message": "Usage limit reached", "account": "acct_1",
            "window": { "kind": "unknown" }, "resetAt": reset_at,
        } }));
        self.last("limit").unwrap()
    }

    fn records(&self) -> Vec<RecordBody> {
        let stored = self.daemon.shared.events.read_records(&self.thread, 0, 0, 500).unwrap();
        stored.iter().map(|record| serde_json::from_str(&record.payload_json).unwrap()).collect()
    }

    fn last(&self, kind: &str) -> Option<RecordBody> {
        self.records().into_iter().rfind(|body| body.kind == kind)
    }

    fn codes(&self) -> Vec<String> {
        let notices = self.records().into_iter().filter(|body| body.kind == "notice");
        notices.map(|body| body.data["code"].as_str().unwrap().to_owned()).collect()
    }

    fn turns(&self) -> Vec<String> {
        let log = std::fs::read_to_string(self.tmp.path().join("codex.turns")).unwrap_or_default();
        log.lines().map(str::to_owned).collect()
    }

    async fn wait_for_turns(&self, count: usize) -> Vec<String> {
        for _ in 0..500 {
            if self.turns().len() >= count {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let turns = self.turns();
        assert_eq!(turns.len(), count, "{turns:?}");
        turns
    }
}

/// Long enough ago that the random delay after the reset has passed too.
fn past_reset() -> Option<i64> {
    Some(Utc::now().timestamp_millis() - 100_000)
}

#[tokio::test]
async fn a_thread_at_its_limit_holds_its_queue_until_it_continues() {
    let mut fixture = Fixture::new().await;
    let limit = fixture.reach_limit("run_1", past_reset());
    assert_eq!((limit.status.as_str(), &limit.data["autoResume"]), ("waiting", &json!(false)));
    assert_eq!(fixture.codes(), ["usage_limited"]);

    let queued = fixture.call(json!({ "op": "send", "text": "later", "delivery": "new" })).await;
    assert_eq!(queued["disposition"], "queued", "{queued}");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(fixture.turns().len(), 0);
    // It also waits after a restart.
    assert!(Limits::load(&fixture.daemon.shared.events).is_waiting(&fixture.thread));

    let pause = limit.data["pauseId"].clone();
    let resume = |run: &str| json!({ "op": "limit_resume", "pauseId": pause, "run": run, "enabled": true, "origin": "user" });
    assert_eq!(fixture.call(resume("run_0")).await["reason"], "not_limited");
    let scheduled = fixture.call(resume("run_1")).await;
    assert_eq!(scheduled["disposition"], "applied", "{scheduled}");
    let turns = fixture.wait_for_turns(2).await;
    assert!(turns[0].contains("Continue where you left off."));
    assert!(turns[1].contains("later"));

    assert_eq!(fixture.last("limit").unwrap().status, "completed");
    assert_eq!(fixture.codes(), ["usage_limited", "limit_resumed"]);
    let continued = fixture.records().into_iter().find(|body| body.data["trigger"] == "limit_resume").unwrap();
    assert_eq!((continued.kind.as_str(), &continued.data["resumes"]), ("run", &json!("run_1")));
    assert_eq!(fixture.call(resume("run_1")).await["reason"], "not_limited");
    fixture.daemon.shutdown().await;
}

#[tokio::test]
async fn a_pause_without_a_reset_time_waits_for_the_user() {
    let mut fixture = Fixture::new().await;
    fixture.daemon.shared.limits.apply_setting("settings.chat.usageLimit.onLimit", (1, 0, "dev".into()), &json!("auto"));
    let limit = fixture.reach_limit("run_1", None);
    assert_eq!(limit.data["autoResume"], false);
    let command = |extra: Value| {
        let mut body = json!({ "op": "limit_resume", "pauseId": limit.data["pauseId"], "run": "run_1", "origin": "user" });
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        body
    };
    assert_eq!(fixture.call(command(json!({ "enabled": true }))).await["reason"], "no_reset_time");
    fixture.call(json!({ "op": "send", "text": "something else", "delivery": "new" })).await;
    let ended = fixture.call(command(json!({ "enabled": false, "end": true }))).await;
    assert_eq!(ended["disposition"], "applied", "{ended}");
    assert!(fixture.wait_for_turns(1).await[0].contains("something else"));
    assert_eq!(fixture.last("limit").unwrap().status, "cancelled");
    assert_eq!(fixture.codes(), ["usage_limited", "limit_ended"]);

    let limit = fixture.reach_limit("run_2", None);
    let now = json!({ "op": "limit_resume", "pauseId": limit.data["pauseId"], "run": "run_2", "origin": "user", "enabled": true, "now": true });
    let started = fixture.call(now).await;
    assert_eq!(started["disposition"], "dispatched", "{started}");
    fixture.wait_for_turns(2).await;
    let continued = fixture.records().into_iter().find(|body| body.data["trigger"] == "limit_resume").unwrap();
    assert_eq!(started["run"], json!(continued.item));
    fixture.daemon.shutdown().await;
}

#[tokio::test]
async fn an_account_can_let_threads_continue_by_themselves() {
    let fixture = Fixture::new().await;
    fixture.daemon.shared.limits.apply_setting("settings.chat.usageLimit.onLimit", (2, 0, "dev".into()), &json!("auto"));
    fixture.daemon.shared.limits.apply_setting("settings.chat.usageLimit.onLimit", (1, 0, "dev".into()), &json!("ask"));
    let far = Utc::now().timestamp_millis() + 24 * 60 * 60_000;
    assert_eq!(fixture.reach_limit("run_1", Some(far)).data["autoResume"], false);
    fixture.daemon.shared.end_pause(&fixture.thread, "user", "Ended", None);

    let limit = fixture.reach_limit("run_2", past_reset());
    assert_eq!(limit.data["autoResume"], true);
    assert!(limit.data["resumeAt"].as_i64() >= limit.data["resetAt"].as_i64());
    assert!(fixture.wait_for_turns(1).await[0].contains("Continue where you left off."));
    fixture.daemon.shutdown().await;
}
