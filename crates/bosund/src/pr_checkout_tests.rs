use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use tempfile::{tempdir, TempDir};

use super::*;
use crate::commands;
use crate::config::BosunPaths;
use crate::engine::tests::{
    auth_client, bootstrap_and_auth_client, call_client_cmd, fixture_v1_runtimes, make_recording_adapter_factory,
    RecordedWakeTurn, HANG_UNTIL_SHUTDOWN,
};
use crate::engine::{start_daemon, DaemonRunOptions, RunningDaemon};
use crate::crypto::{build_command, open_command};
use crate::identity_ext::{LocalIdentityBundle, ThreadDescriptor};
use crate::local_relay::InProcessRelayClient;

const SECRET: &str = "local-fixture-checkout-secret";

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.test"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn soon() -> i64 {
    Utc::now().timestamp_millis() + 40_000
}

/// A daemon with a signed-in client, a project, and a GitHub made of a folder and a script.
struct Fixture {
    _temp: TempDir,
    dir: PathBuf,
    daemon: Option<RunningDaemon>,
    client: InProcessRelayClient,
    bundle: LocalIdentityBundle,
    turns: Arc<Mutex<Vec<RecordedWakeTurn>>>,
    project: String,
    base: String,
    head: String,
    commands: usize,
}

impl Fixture {
    async fn new() -> Self {
        Self::with(|_| ()).await
    }

    /// `edit` changes the repository on GitHub before its first commit and before the pull request.
    async fn with(edit: impl Fn(&Path)) -> Self {
        let temp = tempdir().unwrap();
        let dir = fs::canonicalize(temp.path()).unwrap();
        let (repo, upstream) = (dir.join("repo"), dir.join("github/fixture/repo.git"));
        for path in [&repo, &upstream] {
            fs::create_dir_all(path).unwrap();
            git(path, &["init", "-q", "-b", "main"]);
        }
        fs::write(upstream.join(".gitignore"), "ignored.txt\n").unwrap();
        fs::write(upstream.join("tracked"), "base\n").unwrap();
        git(&upstream, &["add", "."]);
        edit(&upstream);
        git(&upstream, &["commit", "-q", "-m", "base"]);
        let base = git(&upstream, &["rev-parse", "HEAD"]);
        git(&repo, &["fetch", "-q", "--", upstream.to_str().unwrap(), "refs/heads/main"]);
        git(&repo, &["checkout", "-q", "-B", "main", &base]);
        git(&repo, &["remote", "add", "origin", "https://github.com/Fixture/Repo.git"]);
        fs::write(upstream.join("tracked"), "PR content\n").unwrap();
        fs::write(upstream.join("ignored.txt"), "tracked in PR\n").unwrap();
        git(&upstream, &["add", "-f", "tracked", "ignored.txt"]);
        edit(&upstream);
        git(&upstream, &["commit", "-q", "-m", "PR"]);
        let head = git(&upstream, &["rev-parse", "HEAD"]);
        for number in [7, 8] {
            git(&upstream, &["update-ref", &format!("refs/pull/{number}/head"), &head]);
        }

        // Each look at the pull request counts, and runs `hook-<count>` first.
        let gh = dir.join("gh");
        let script = format!(
            r#"#!/bin/sh
cd '{}' || exit 9
[ -z "${{GH_TOKEN+x}}${{GH_CONFIG_DIR+x}}${{GH_HOST+x}}${{GIT_CONFIG_COUNT+x}}" ] || exit 7
if [ "$1" = auth ]; then [ ! -e logged-out ] || exit 1; echo {SECRET}; exit; fi
echo look >> looks
hook="hook-$(($(wc -l < looks)))"
[ ! -e "$hook" ] || . "./$hook"
printf 'HTTP/2.0 %s\r\n\r\n' "$(cat status)"
cat answer
"#,
            dir.display()
        );
        fs::write(&gh, script).unwrap();
        fs::set_permissions(&gh, fs::Permissions::from_mode(0o700)).unwrap();

        let turns = Arc::default();
        let daemon = Self::start(&dir, &turns).await;
        let (project, _) = daemon.projects.add_path(&repo, None).unwrap();
        let (client, bundle, _) = bootstrap_and_auth_client(&daemon).await;
        let fx = Self {
            _temp: temp, dir, daemon: Some(daemon), client, bundle, turns, project: project.id, base, head, commands: 0,
        };
        fx.answer("200", 7, "Fixture/Repo", &fx.head);
        fx
    }

    async fn start(dir: &Path, turns: &Arc<Mutex<Vec<RecordedWakeTurn>>>) -> RunningDaemon {
        let options = DaemonRunOptions {
            local_socket_dir_override: Some(dir.join("run")),
            disable_local_ipc: true,
            disable_local_relay_socket: true,
            disable_background_probes: true,
            runtime_probe_override: Some(fixture_v1_runtimes()),
            test_adapter_factory: Some(make_recording_adapter_factory(Arc::clone(turns))),
            ..Default::default()
        };
        let daemon = start_daemon(BosunPaths::new(dir.join("home")), options).await.unwrap();
        *daemon.shared.worktrees.checkouts.github.lock().unwrap() =
            GitHub { gh: dir.join("gh"), url: format!("{}/github/", dir.display()), protocol: "file" };
        daemon
    }

    async fn restart(&mut self) {
        self.daemon.take().unwrap().shutdown().await;
        let daemon = Self::start(&self.dir, &self.turns).await;
        self.client = daemon.broker.as_ref().unwrap().open_in_process_client();
        auth_client(&mut self.client, &self.bundle).await;
        self.daemon = Some(daemon);
    }

    async fn stop(mut self) {
        self.daemon.take().unwrap().shutdown().await;
    }

    /// As if the daemon had stopped before the answer was saved. `edit` changes what it noted.
    async fn restart_without_answer(&mut self, id: &str, edit: impl FnOnce(&mut Value)) {
        self.daemon.take().unwrap().shutdown().await;
        let db = rusqlite::Connection::open(BosunPaths::new(self.dir.join("home")).commands_db).unwrap();
        db.execute("UPDATE command_ledger SET done = 0, result = NULL, result_id = NULL WHERE id = ?1", [id]).unwrap();
        let noted: String = db.query_row("SELECT progress FROM command_progress WHERE id = ?1", [id], |r| r.get(0)).unwrap();
        let mut noted = serde_json::from_str(&noted).unwrap();
        edit(&mut noted);
        db.execute("UPDATE command_progress SET progress = ?1 WHERE id = ?2", [&noted.to_string(), id]).unwrap();
        drop(db);
        let daemon = Self::start(&self.dir, &self.turns).await;
        self.client = daemon.broker.as_ref().unwrap().open_in_process_client();
        auth_client(&mut self.client, &self.bundle).await;
        self.daemon = Some(daemon);
    }

    fn shared(&self) -> Arc<EngineShared> {
        Arc::clone(&self.daemon.as_ref().unwrap().shared)
    }

    fn repo(&self) -> PathBuf {
        self.dir.join("repo")
    }

    fn upstream(&self) -> PathBuf {
        self.dir.join("github/fixture/repo.git")
    }

    fn answer(&self, status: &str, number: u64, name: &str, head: &str) {
        let pr = json!({ "number": number, "headRefOid": head });
        let body = json!({ "data": { "repository": { "nameWithOwner": name, "pullRequest": pr } } });
        fs::write(self.dir.join("status"), status).unwrap();
        fs::write(self.dir.join("answer"), body.to_string()).unwrap();
    }

    /// Runs a script when the pull request is looked at: first before the fetch, then after it.
    fn on_look(&self, count: usize, script: &str) {
        fs::write(self.dir.join(format!("hook-{count}")), script).unwrap();
    }

    fn looks(&self) -> usize {
        fs::read_to_string(self.dir.join("looks")).unwrap_or_default().lines().count()
    }

    async fn call(&mut self, body: Value) -> Value {
        self.commands += 1;
        let id = format!("cmd_{}", self.commands);
        call_client_cmd(&mut self.client, &self.bundle, self.daemon.as_ref().unwrap(), &id, body).await
    }

    /// Delivers a command as the relay does, which may be again. The answer, if there is one.
    async fn deliver(&self, id: &str, body: &Value) -> Option<Value> {
        let (machine, client) = (&self.daemon.as_ref().unwrap().identity, &self.bundle.client);
        let command = build_command(client, &machine.device, &machine.box_public, id, body, None, None).unwrap();
        let shared = self.shared();
        let (relay_tx, mut sent) = tokio::sync::mpsc::unbounded_channel();
        let mut session = EngineSession {
            account: self.bundle.account.clone(),
            route: DirectRouteTarget::Local,
            list: shared.local_list().unwrap(),
            account_keys: HashMap::new(),
            last_disc_seq: 0,
            published_key: None,
            relay_tx,
            disable_background_probes: true,
            runtime_probe_override: None,
            cached_runtimes: None,
            behind: Vec::new(),
        };
        let queue = shared.current_queue_engine().unwrap();
        commands::receive(&mut session, &shared, &queue, &serde_json::to_value(&command).unwrap()).await;
        let mut answer = None;
        loop {
            let raw = tokio::time::timeout(Duration::from_secs(30), sent.recv()).await.unwrap().unwrap();
            let message: Value = serde_json::from_str(&raw).unwrap();
            if message["t"] == "ack" {
                return answer;
            }
            let sealed = serde_json::from_value(message).unwrap();
            answer = Some(open_command::<Value>(&sealed, &machine.sign_public, client).unwrap());
        }
    }

    async fn send(&self, id: &str, body: &Value) -> Value {
        self.deliver(id, body).await.expect("an answer")
    }

    async fn thread(&mut self, more: Value) -> String {
        let id = ThreadDescriptor::new(&self.bundle.account, &self.daemon.as_ref().unwrap().identity.device).unwrap();
        let mut body = json!({
            "op": "thread_create", "thread": id.thread, "nonce": id.nonce, "project": self.project,
            "runtime": "codex", "mode": "auto_edit",
        });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let reply = self.call(body).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
        id.thread
    }

    fn request(&self, thread: &str) -> Value {
        json!({
            "op": "pr.checkout", "thread": thread, "repo": "fixture/repo", "number": 7, "expectedHeadSha": self.head,
            "origin": "user", "expiresAt": soon(),
        })
    }

    /// The reason and the detail of the answer, or "applied".
    async fn checkout(&mut self, body: Value) -> (String, Option<String>) {
        let _ = fs::remove_file(self.dir.join("looks"));
        let reply = self.call(body.clone()).await;
        assert!(!reply.to_string().contains(SECRET));
        let mut keys: Vec<&str> = reply.as_object().unwrap().keys().map(String::as_str).filter(|k| *k != "detail").collect();
        keys.sort();
        if reply["outcome"] == "accepted" {
            assert_eq!(keys, ["at", "ckpt", "disposition", "op", "outcome", "prCheckout", "replyTo", "thread"]);
            let shown = json!({ "repo": body["repo"], "number": body["number"], "headSha": body["expectedHeadSha"] });
            assert_eq!((&reply["prCheckout"], &reply["thread"]), (&shown, &body["thread"]));
            return ("applied".into(), None);
        }
        assert_eq!(reply["outcome"], "rejected", "{reply}");
        assert_eq!(keys, ["at", "ckpt", "op", "outcome", "reason", "replyTo"]);
        (reply["reason"].as_str().unwrap().into(), reply["detail"].as_str().map(str::to_owned))
    }

    async fn refused(&mut self, thread: &str, reason: &str) {
        let body = self.request(thread);
        assert_eq!(self.checkout(body).await, (reason.into(), None));
    }

    async fn applied(&mut self, thread: &str) {
        self.refused(thread, "applied").await;
    }

    fn branch(&self, thread: &str) -> String {
        format!("bosun/pr-checkout/{thread}/7/{}", self.head)
    }

    fn scratch(&self) -> Vec<PathBuf> {
        fs::read_dir(self.dir.join("home/pr-checkout")).into_iter().flatten().flatten().map(|entry| entry.path()).collect()
    }

    /// A submodule at `sub`, whose repository is where Git keeps it.
    fn add_submodule(&self) -> PathBuf {
        let (sub, store) = (self.repo().join("sub"), self.repo().join(".git/modules/sub"));
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(store.parent().unwrap()).unwrap();
        git(&sub, &["init", "-q", "--separate-git-dir", store.to_str().unwrap()]);
        sub
    }
}

fn on(dir: &Path) -> String {
    git(dir, &["branch", "--show-current"])
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..1_000 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out: {what}");
}

#[tokio::test]
async fn the_confirmed_head_gets_its_own_branch_and_one_answer() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let (repo, request) = (fx.repo(), fx.request(&thread));
    let first = fx.send("cmd_pr", &request).await;
    assert_eq!(first["prCheckout"], json!({ "repo": "fixture/repo", "number": 7, "headSha": fx.head }));
    assert_eq!((on(&repo), git(&repo, &["rev-parse", "HEAD"])), (fx.branch(&thread), fx.head.clone()));
    assert_eq!(git(&repo, &["rev-parse", "main"]), fx.base);
    assert_eq!(git(&repo, &["for-each-ref", "refs/bosun", "refs/remotes"]), "");
    assert!(fx.scratch().is_empty() && !repo.join(".git/FETCH_HEAD").metadata().is_ok_and(|info| info.len() == 0));

    // The branch is there, so nothing is fetched again.
    fx.applied(&thread).await;
    assert_eq!(fx.looks(), 1);

    // A repeat gets the saved answer, also after a restart and with GitHub gone.
    git(&repo, &["checkout", "-q", "main"]);
    fs::remove_file(fx.dir.join("gh")).unwrap();
    assert_eq!(fx.send("cmd_pr", &request).await, first);
    fx.restart().await;
    assert_eq!(fx.send("cmd_pr", &request).await, first);
    assert_eq!(on(&repo), "main");
    fx.refused(&thread, "conflict").await;

    // The answer is about this folder only.
    let mut other = request.clone();
    other["number"] = json!(8);
    assert_eq!(fx.deliver("cmd_pr", &other).await, None);
    fs::rename(&repo, fx.dir.join("moved")).unwrap();
    assert_eq!(fx.deliver("cmd_pr", &request).await, None);
    fx.stop().await;
}

#[tokio::test]
async fn a_large_index_is_read_completely() {
    let mut fx = Fixture::with(|upstream| {
        for index in 0..1_600 {
            fs::write(upstream.join(format!("tracked-{index:04}.txt")), "fixture\n").unwrap();
        }
        git(upstream, &["add", "."]);
    })
    .await;
    let thread = fx.thread(json!({})).await;
    git(&fx.repo(), &["update-index", "--assume-unchanged", "tracked-1599.txt"]);
    fx.refused(&thread, "conflict").await;
    git(&fx.repo(), &["update-index", "--no-assume-unchanged", "tracked-1599.txt"]);
    fx.applied(&thread).await;
    fx.stop().await;
}

#[tokio::test]
async fn requests_and_answers_that_do_not_fit_are_refused() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let scratch = fx.thread(json!({ "project": null })).await;
    for (field, value, reason) in [
        ("thread", json!("thr_aaaaaaaaaaaaaaaaaaaaaaaaaa"), "not_found"),
        ("thread", json!(scratch), "unknown_project"),
        ("thread", json!("thr_a"), "invalid"),
        ("origin", json!("agent"), "invalid"),
        ("origin", Value::Null, "invalid"),
        ("path", json!("/tmp"), "invalid"),
        ("refusalDetails", json!(false), "invalid"),
        ("repo", json!("other/repo"), "not_found"),
        ("expiresAt", json!(soon() + 60_000), "invalid"),
        ("expiresAt", json!(soon() - 40_000), "expired"),
        ("expiresAt", Value::Null, "invalid"),
    ] {
        let mut body = fx.request(&thread);
        body[field] = value;
        assert_eq!(fx.checkout(body.clone()).await.0, reason, "{body}");
    }
    assert_eq!(fx.looks(), 0);
    let head = fx.head.clone();
    for (status, number, name, head, reason) in [
        ("200", 7, "different/repo", head.as_str(), "not_found"),
        ("200", 8, "Fixture/Repo", &head, "not_found"),
        ("200", 7, "Fixture/Repo", &"a".repeat(40), "stale"),
        ("404", 7, "Fixture/Repo", &head, "github_no_access"),
        ("401", 7, "Fixture/Repo", &head, "gh_not_logged_in"),
        ("429", 7, "Fixture/Repo", &head, "unavailable"),
        ("200\r\nRetry-After: 9", 7, "Fixture/Repo", &head, "unavailable"),
    ] {
        fx.answer(status, number, name, head);
        fx.refused(&thread, reason).await;
    }
    for (answer, reason) in [
        (json!({ "data": { "repository": null } }), "github_no_access"),
        (json!({ "data": { "repository": { "nameWithOwner": "fixture/repo", "pullRequest": null } } }), "not_found"),
        (json!({ "errors": [{ "type": "FORBIDDEN" }] }), "github_no_access"),
    ] {
        fs::write(fx.dir.join("status"), "200").unwrap();
        fs::write(fx.dir.join("answer"), answer.to_string()).unwrap();
        fx.refused(&thread, reason).await;
    }
    fx.on_look(1, "head -c 16385 /dev/zero >&2");
    let mut body = fx.request(&thread);
    body["refusalDetails"] = json!(true);
    assert_eq!(fx.checkout(body).await, ("unavailable".into(), None));
    fs::write(fx.dir.join("logged-out"), "").unwrap();
    fx.refused(&thread, "gh_not_logged_in").await;
    fs::remove_file(fx.dir.join("gh")).unwrap();
    fx.refused(&thread, "gh_missing").await;
    assert!(fx.scratch().is_empty());
    assert_eq!((on(&fx.repo()), git(&fx.repo(), &["rev-parse", "HEAD"])), ("main".into(), fx.base.clone()));
    fx.stop().await;
}

#[tokio::test]
async fn work_of_the_user_stays_where_it_is() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let repo = fx.repo();
    fs::write(repo.join("tracked"), "dirty\n").unwrap();
    fx.refused(&thread, "conflict").await;
    git(&repo, &["add", "tracked"]);
    fx.refused(&thread, "conflict").await;
    git(&repo, &["reset", "-q", "--hard"]);
    fs::write(repo.join("untracked"), "local\n").unwrap();
    fx.refused(&thread, "conflict").await;
    fs::remove_file(repo.join("untracked")).unwrap();
    fs::write(repo.join(".git/MERGE_HEAD"), &fx.base).unwrap();
    fx.refused(&thread, "conflict").await;
    fs::remove_file(repo.join(".git/MERGE_HEAD")).unwrap();
    let branch = fx.branch(&thread);
    git(&repo, &["branch", &branch, "main"]);
    fx.refused(&thread, "conflict").await;
    git(&repo, &["branch", "-D", &branch]);
    // No branch holds this commit.
    git(&repo, &["checkout", "-q", "--detach"]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "unnamed"]);
    fx.refused(&thread, "conflict").await;
    git(&repo, &["checkout", "-q", "main"]);
    assert_eq!(fx.looks(), 0);
    // Only the switch finds this one.
    fs::write(repo.join("ignored.txt"), "keep local data\n").unwrap();
    fx.refused(&thread, "conflict").await;
    assert_eq!(fx.looks(), 2);
    assert_eq!(fs::read_to_string(repo.join("ignored.txt")).unwrap(), "keep local data\n");
    assert_eq!(git(&repo, &["for-each-ref", "--format=%(refname)", "refs/heads"]), "refs/heads/main");
    fs::remove_file(repo.join("ignored.txt")).unwrap();
    git(&repo, &["checkout", "-q", "--detach"]);
    fx.applied(&thread).await;
    fx.stop().await;
}

#[tokio::test]
async fn changes_during_the_fetch_end_the_checkout() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let repo = fx.repo();
    git(&fx.upstream(), &["update-ref", "refs/pull/7/head", &fx.base]);
    fx.refused(&thread, "stale").await;
    git(&fx.upstream(), &["update-ref", "refs/pull/7/head", &fx.head]);

    let projects = fx.dir.join("home/projects.json");
    fx.on_look(2, "sed -i.bak 's|github.com/[Ff]ixture|github.com/other|' home/projects.json");
    fx.refused(&thread, "stale").await;
    fs::rename(fx.dir.join("home/projects.json.bak"), &projects).unwrap();

    fx.on_look(2, "mv repo kept && mkdir repo && cp -r kept/. repo/");
    fx.refused(&thread, "stale").await;
    assert_eq!(on(&repo), "main");
    fs::remove_dir_all(&repo).unwrap();
    fs::rename(fx.dir.join("kept"), &repo).unwrap();

    fx.on_look(2, "echo late > repo/tracked");
    fx.refused(&thread, "conflict").await;
    git(&repo, &["reset", "-q", "--hard"]);

    fx.on_look(2, "sleep 3");
    let mut body = fx.request(&thread);
    body["expiresAt"] = json!(Utc::now().timestamp_millis() + 2_000);
    assert_eq!(fx.checkout(body).await.0, "expired");
    assert_eq!(on(&repo), "main");
    assert!(fx.scratch().is_empty());
    fx.stop().await;
}

#[tokio::test]
async fn a_checkout_that_a_crash_interrupted_is_judged_and_never_repeated() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let repo = fx.repo();
    let main = json!({ "sha": fx.base, "branch": "refs/heads/main" });

    // It stopped while it fetched.
    let request = fx.request(&thread);
    assert_eq!(fx.send("cmd_fetch", &request).await["outcome"], "accepted");
    git(&repo, &["checkout", "-q", "main"]);
    git(&repo, &["branch", "-D", &fx.branch(&thread)]);
    fs::remove_file(fx.dir.join("looks")).unwrap();
    git(&fx.dir, &["init", "-q", "--bare", "home/pr-checkout/2d3c5a52-0d1c-4f53-9b4a-1f1ea0b0a001"]);
    fx.restart_without_answer("cmd_fetch", |noted| noted["phase"] = json!("acquiring")).await;
    assert!(fx.scratch().is_empty(), "the start removes the fetch");
    let reply = fx.send("cmd_fetch", &request).await;
    assert_eq!((&reply["outcome"], &reply["reason"]), (&json!("rejected"), &json!("unavailable")));
    assert_eq!((on(&repo), fx.looks()), ("main".into(), 0));

    // It stopped after the switch.
    let request = fx.request(&thread);
    let first = fx.send("cmd_switch", &request).await;
    fs::remove_file(fx.dir.join("looks")).unwrap();
    fx.restart_without_answer("cmd_switch", |noted| noted["phase"] = json!({ "switching": main })).await;
    let again = fx.send("cmd_switch", &request).await;
    assert_eq!((&again["outcome"], &again["prCheckout"]), (&json!("accepted"), &first["prCheckout"]));
    assert_eq!(fx.send("cmd_switch", &request).await, again);
    assert_eq!(fx.looks(), 0);

    // It stopped before the switch, or somebody switched since: nobody can say.
    git(&repo, &["checkout", "-q", "main"]);
    fx.restart_without_answer("cmd_switch", |noted| noted["phase"] = json!({ "switching": main })).await;
    let lost = fx.send("cmd_switch", &request).await;
    assert_eq!(
        (&lost["outcome"], &lost["reason"], &lost["thread"]),
        (&json!("indeterminate"), &json!("delivery_unknown"), &json!(thread))
    );
    assert_eq!(fx.send("cmd_switch", &request).await, lost);
    assert_eq!((on(&repo), fx.looks()), ("main".into(), 0));

    // The thread is free for a new command.
    git(&repo, &["branch", "-D", &fx.branch(&thread)]);
    fx.applied(&thread).await;
    fx.stop().await;
}

#[tokio::test]
async fn a_worktree_switches_alone_while_messages_and_cleanup_wait() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({ "workspace": "worktree", "base": "main" })).await;
    let dir = fx.dir.join("home/worktrees").join(&thread);
    fx.on_look(2, "touch waiting; while [ ! -e go ]; do sleep 0.05; done");
    let _ = fs::remove_file(fx.dir.join("looks"));
    let request = fx.request(&thread);
    let shared = fx.shared();
    let sender = fx.bundle.client.device.clone();
    let checkout = tokio::spawn({
        let shared = Arc::clone(&shared);
        async move {
            let caller = Caller { route: DirectRouteTarget::Local, sender: &sender, id: "cmd_direct" };
            shared.checkout_pr(&caller, &request).await
        }
    });
    let waiting = fx.dir.join("waiting");
    until("the look after the fetch", || waiting.exists()).await;
    let clean = json!({ "op": "workspace_action", "action": "clean_now", "workspace": thread });
    let refused = fx.call(clean.clone()).await;
    assert_eq!((&refused["outcome"], &refused["reason"]), (&json!("rejected"), &json!("busy")));
    assert!(shared.attach_worktree(&thread).is_err() && shared.project_busy(&fx.project));
    let sent = fx.call(json!({ "op": "send", "thread": thread, "text": "look at it", "delivery": "queue" })).await;
    assert_eq!(sent["outcome"], "accepted");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(fx.turns.lock().unwrap().is_empty());
    fs::write(fx.dir.join("go"), "").unwrap();
    assert!(checkout.await.unwrap().is_ok());
    let turns = Arc::clone(&fx.turns);
    until("the waiting message", || turns.lock().unwrap().len() == 1).await;

    assert_eq!((on(&dir), on(&fx.repo())), (fx.branch(&thread), "main".into()));
    assert_eq!(git(&fx.repo(), &["rev-parse", &format!("bosun/{thread}")]), fx.base);
    until("the end of the turn", || shared.threads.lock().unwrap()[&thread].active_run.is_none()).await;
    assert_eq!(fx.call(clean).await["reason"], "conflict");
    assert_eq!(git(&dir, &["rev-parse", "HEAD"]), fx.head);

    // Another thread in the worktree cannot switch it.
    let guest = fx.thread(json!({ "workspace": "attach", "worktree": thread })).await;
    fx.refused(&guest, "conflict").await;
    let run = |run: Option<String>| shared.threads.lock().unwrap().get_mut(&guest).unwrap().active_run = run;
    run(Some("run_guest".into()));
    fx.refused(&thread, "busy").await;
    run(None);
    assert_eq!(fx.looks(), 0);
    fx.applied(&thread).await;
    fx.stop().await;
}

#[tokio::test]
async fn a_run_in_the_same_folder_makes_it_busy() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let neighbor = fx.thread(json!({ "mode": "read_only" })).await;
    let send = json!({ "op": "send", "thread": neighbor, "text": HANG_UNTIL_SHUTDOWN, "delivery": "queue" });
    fx.call(send).await;
    let shared = fx.shared();
    until("the run", || shared.threads.lock().unwrap()[&neighbor].active_run.is_some()).await;
    fx.refused(&thread, "busy").await;
    assert_eq!(fx.looks(), 0);
    let interrupt = json!({ "op": "interrupt", "thread": neighbor, "run": shared.threads.lock().unwrap()[&neighbor].active_run });
    fx.call(interrupt).await;
    // What the agent may do does not bind the user.
    shared.threads.lock().unwrap().get_mut(&neighbor).unwrap().active_run = None;
    fx.applied(&neighbor).await;
    fx.stop().await;
}

#[tokio::test]
async fn refused_configurations_are_named_when_the_client_asks() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let repo = fx.repo();
    let mut asking = fx.request(&thread);
    asking["refusalDetails"] = json!(true);
    let named = |detail: &str| ("unavailable".to_owned(), Some(detail.to_owned()));
    for (key, detail) in [
        ("extensions.partialclone", "partial_clone"),
        ("Remote.X.Promisor", "partial_clone"),
        ("Core.SparseCheckout", "sparse_checkout"),
        ("filter.fixture.process", "git_filter"),
        ("merge.fixture.driver", "unsupported_config"),
    ] {
        git(&repo, &["config", key, "true"]);
        fx.refused(&thread, "unavailable").await;
        assert_eq!(fx.checkout(asking.clone()).await, named(detail));
        git(&repo, &["config", "--unset", key]);
    }
    for key in ["filter.fixture.process", "Core.SparseCheckout", "Remote.X.Promisor"] {
        git(&repo, &["config", key, "true"]);
    }
    let first = fx.send("cmd_mixed", &asking).await;
    assert_eq!(first["detail"], "partial_clone");
    let alternates = repo.join(".git/objects/info/alternates");
    fs::create_dir_all(&alternates).unwrap();
    assert_eq!(fx.checkout(asking.clone()).await, named("unsupported_config"));
    fs::remove_dir(&alternates).unwrap();
    for key in ["filter.fixture.process", "Core.SparseCheckout", "Remote.X.Promisor"] {
        git(&repo, &["config", "--unset", key]);
    }
    fx.restart().await;
    assert_eq!(fx.send("cmd_mixed", &asking).await, first);
    assert_eq!(fx.looks(), 0);

    git(&repo, &["fetch", "-q", "--depth=1", "--", &format!("file://{}", fx.upstream().display()), "main"]);
    assert_eq!(git(&repo, &["rev-parse", "--is-shallow-repository"]), "true");
    asking["expiresAt"] = json!(soon());
    assert_eq!(fx.checkout(asking).await, ("applied".into(), None));
    fx.stop().await;
}

#[tokio::test]
async fn changes_inside_a_submodule_stop_the_checkout() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let (repo, sub) = (fx.repo(), fx.add_submodule());
    fs::write(sub.join("file"), "original\n").unwrap();
    git(&sub, &["add", "file"]);
    git(&sub, &["commit", "-q", "-m", "submodule"]);
    let link = git(&sub, &["rev-parse", "HEAD"]);
    fs::write(repo.join(".gitmodules"), "[submodule \"sub\"]\n\tpath = sub\n\turl = https://example.invalid/sub.git\n").unwrap();
    git(&repo, &["add", ".gitmodules"]);
    git(&repo, &["update-index", "--add", "--cacheinfo", &format!("160000,{link},sub")]);
    git(&repo, &["commit", "-q", "-m", "register"]);

    let mut asking = fx.request(&thread);
    asking["refusalDetails"] = json!(true);
    fs::write(sub.join("file"), "local edit\n").unwrap();
    git(&sub, &["config", "Remote.X.Promisor", "true"]);
    assert_eq!(fx.checkout(asking).await, ("unavailable".into(), None), "the detail is about the thread's checkout only");
    git(&sub, &["config", "--unset", "Remote.X.Promisor"]);
    fx.refused(&thread, "conflict").await;
    assert_eq!(fs::read_to_string(sub.join("file")).unwrap(), "local edit\n");
    git(&sub, &["reset", "-q", "--hard"]);
    fs::write(sub.join("new"), "local\n").unwrap();
    fx.refused(&thread, "conflict").await;
    fs::remove_file(sub.join("new")).unwrap();
    git(&sub, &["commit", "-q", "--allow-empty", "-m", "ahead of the parent"]);
    fx.refused(&thread, "conflict").await;

    // Without a repository of its own, files in the folder are in nobody's status.
    fs::rename(repo.join(".git/modules"), fx.dir.join("modules")).unwrap();
    fs::remove_file(sub.join(".git")).unwrap();
    fx.refused(&thread, "conflict").await;
    assert_eq!(fx.looks(), 0);
    fs::remove_file(sub.join("file")).unwrap();
    fx.applied(&thread).await;
    fx.stop().await;
}

#[tokio::test]
async fn a_clean_submodule_stays_at_its_commit() {
    let temp = tempdir().unwrap();
    let source = temp.path().to_owned();
    git(&source, &["init", "-q", "-b", "main"]);
    git(&source, &["commit", "-q", "--allow-empty", "-m", "original"]);
    let before = git(&source, &["rev-parse", "HEAD"]);
    git(&source, &["commit", "-q", "--allow-empty", "-m", "updated"]);
    let after = git(&source, &["rev-parse", "HEAD"]);
    let links = Mutex::new(vec![after.clone(), before.clone()]);
    let mut fx = Fixture::with(|upstream| {
        let link = links.lock().unwrap().pop().unwrap();
        git(upstream, &["update-index", "--add", "--cacheinfo", &format!("160000,{link},sub")]);
    })
    .await;
    let sub = fx.add_submodule();
    git(&sub, &["fetch", "-q", "--", source.to_str().unwrap(), "main"]);
    git(&sub, &["checkout", "-q", "--detach", &before]);
    let thread = fx.thread(json!({})).await;
    fx.applied(&thread).await;
    assert_eq!(git(&fx.repo(), &["rev-parse", "HEAD:sub"]), after);
    assert_eq!((git(&sub, &["rev-parse", "HEAD"]), git(&sub, &["status", "--porcelain"])), (before, String::new()));
    fx.stop().await;
}

#[tokio::test]
async fn git_switches_only_the_folder_that_was_verified() {
    let mut fx = Fixture::new().await;
    let thread = fx.thread(json!({})).await;
    let shared = fx.shared();
    let mut binding = shared.checkout_binding(&thread, "fixture/repo").unwrap();
    let request = Request::parse(&fx.request(&thread)).unwrap();
    let github = shared.worktrees.checkouts.github.lock().unwrap().clone();
    let tools = Tools { github, budget: Budget::until(i64::MAX) };
    assert!(tools.switch_command(&binding, &request, "scratch").is_ok());
    binding.root_pin.push('0');
    assert_eq!(tools.switch_command(&binding, &request, "scratch").err(), Some("stale"));
    fx.stop().await;
}
