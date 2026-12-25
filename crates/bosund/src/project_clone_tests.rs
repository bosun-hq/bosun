use super::*;
use chrono::Utc;
use std::os::unix::fs::PermissionsExt;
use tempfile::tempdir;

struct World {
    _temp: tempfile::TempDir,
    home: PathBuf,
    state: PathBuf,
    projects: ProjectRegistry,
    browser: ProjectFolderBrowser,
}

impl World {
    fn new() -> Self {
        let temp = tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let home = root.join("home");
        let state = home.join(".bosun");
        fs::create_dir_all(home.join("code")).unwrap();
        fs::create_dir_all(&state).unwrap();
        Self {
            projects: ProjectRegistry::load(&state),
            browser: ProjectFolderBrowser::new(),
            _temp: temp,
            home,
            state,
        }
    }

    fn open(&self, request: Value) -> Value {
        let page = self
            .browser
            .list_folders(&request, &self.home, &self.state, &self.projects, None)
            .unwrap();
        serde_json::to_value(page).unwrap()
    }

    /// A handle to `~/code`.
    fn code(&self) -> String {
        let top = self.open(json!({ "op": "project_folders", "expiresAt": soon() }));
        let at = top["names"]
            .as_array()
            .unwrap()
            .iter()
            .position(|n| n == "code")
            .unwrap();
        let page = self.open(
            json!({ "op": "project_folders", "expiresAt": soon(), "folder": top["folder"], "child": at }),
        );
        page["folder"].as_str().unwrap().to_owned()
    }

    fn body(&self, remote: &str, name: &str) -> Value {
        json!({ "op": "project_clone", "expiresAt": soon(), "folder": self.code(), "remote": remote, "name": name })
    }

    fn parse(&self, body: &Value) -> Result<CloneRequest, Reason> {
        parse_clone(body, &self.home, &self.state, &self.browser)
    }

    /// A program that stands in for `ssh`.
    fn ssh(&self, script: &str) -> PathBuf {
        let path = self.home.join("fake-ssh");
        fs::write(&path, script).unwrap();
        path
    }

    async fn clone(&self, script: &str, timeout: Duration) -> Result<String, Reason> {
        let request = self
            .parse(&self.body("git@example.com:team/app.git", "app"))
            .unwrap();
        // Another test that starts a program right now can still hold the file open, and then it cannot be executed.
        let ssh = format!("sh '{}'", self.ssh(script).display());
        clone_with(
            request,
            &self.home,
            &self.state,
            &self.projects,
            &SshCommand { command: ssh.into(), variant: None },
            timeout,
        )
        .await
    }

    fn code_entries(&self) -> Vec<String> {
        fs::read_dir(self.home.join("code"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    /// A repository at `~/origin.git`, and the script that serves it.
    fn origin(&self) -> String {
        let source = self.home.join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("README"), "hello\n").unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["add", "."],
            &[
                "-c",
                "user.name=T",
                "-c",
                "user.email=t@example.com",
                "commit",
                "-q",
                "-m",
                "first",
            ],
            &["clone", "-q", "--bare", ".", "../origin.git"],
        ] {
            assert!(git_command(&source).args(args).status().unwrap().success());
        }
        format!(
            "echo \"$@\" > '{0}/ssh-args'\nexec git upload-pack '{0}/origin.git'",
            self.home.display()
        )
    }
}

fn soon() -> i64 {
    Utc::now().timestamp_millis() + 30_000
}

const LONG: Duration = Duration::from_secs(60);

#[test]
fn accepts_only_plain_https_and_ssh_remotes() {
    for good in [
        "https://github.com/team/app.git",
        "https://git.example.com:8443/team/app",
        "ssh://git@example.com:2222/team/app.git",
        "ssh://example.com/team/app",
        "git@example.com:team/app.git",
        "work-alias:team/app",
        "git@github-work:team/app.git",
        "git@My_Work:team/app.git",
        "ssh://git@my_work:2222/team/app.git",
    ] {
        assert_eq!(check_remote(good), Ok(()), "{good}");
    }
    for bad in [
        "",
        "app",
        "/srv/app",
        "./app",
        "../app",
        "file:///srv/app",
        "http://example.com/a/b",
        "git://example.com/a/b",
        "ftp://example.com/a/b",
        "HTTPS://example.com/a/b",
        "ext::sh -c touch% /tmp/x",
        "ext::sh",
        "fd::7",
        "https::https://example.com/a",
        "--upload-pack=x:y/z",
        "-oProxyCommand=x:y/z",
        "ssh://-oProxyCommand=x/a/b",
        "ssh://git@-oProxyCommand=x/a/b",
        "git@-oProxyCommand=x:a/b",
        "-x@example.com:a/b",
        "git@example.com:-a/b",
        "git@_work:a/b",
        "git@..:a/b",
        "ssh://git@work:x/a/b",
        "https://my_work/a/b",
        "git@example.com:../b",
        "https://example.com/../a",
        "https://example.com",
        "https:///a/b",
        "https://exa mple.com/a/b",
        "https://example.com/a\nb",
        "https://$(x)/a/b",
        "C:\\code\\app",
    ] {
        assert_eq!(check_remote(bad), Err("invalid_remote"), "{bad:?}");
    }
    assert_eq!(
        check_remote(&format!(
            "https://example.com/{}",
            "a".repeat(MAX_REMOTE_BYTES)
        )),
        Err("invalid_remote")
    );
    for secret in [
        "https://user:pass@example.com/a/b",
        "https://token@example.com/a/b",
        "ssh://git:pass@example.com/a/b",
        "https://example.com/a/b?token=x",
        "https://example.com/a/b#x",
    ] {
        assert_eq!(check_remote(secret), Err("remote_credentials"), "{secret}");
    }
}

#[test]
fn checks_the_request_before_it_writes() {
    let w = World::new();
    let remote = "https://example.com/team/app";
    assert_eq!(
        w.parse(&w.body(remote, "app")).unwrap().parent,
        w.home.join("code")
    );

    for name in [
        "",
        ".",
        "..",
        ".hidden",
        "a/b",
        "a\\b",
        "x\n",
        ".env",
        "server.key",
        "id_rsa",
    ] {
        assert_eq!(
            w.parse(&w.body(remote, name)),
            Err("invalid_name"),
            "{name:?}"
        );
    }
    let with = |key: &str, value: Value| {
        let mut body = w.body(remote, "app");
        body[key] = value;
        w.parse(&body)
    };
    assert_eq!(with("path", json!("/x")), Err("invalid"));
    assert_eq!(with("remote", json!(7)), Err("invalid"));
    assert_eq!(with("folder", json!("short")), Err("invalid"));
    assert_eq!(
        with("folder", json!("a".repeat(24))),
        Err("unknown_candidate")
    );
    assert_eq!(with("expiresAt", json!(1)), Err("expired"));
    assert_eq!(with("expiresAt", json!(soon() + 3_600_000)), Err("invalid"));
    assert_eq!(with("expiresAt", Value::Null), Err("invalid"));

    fs::write(w.home.join("code/app"), "a file").unwrap();
    assert_eq!(w.parse(&w.body(remote, "app")), Err("exists"));

    let body = w.body(remote, "other");
    fs::rename(w.home.join("code"), w.home.join("moved")).unwrap();
    fs::create_dir(w.home.join("code")).unwrap();
    assert_eq!(w.parse(&body), Err("unknown_candidate"));
}

#[test]
fn can_clone_straight_into_the_home() {
    let w = World::new();
    let top = w.open(json!({ "op": "project_folders", "expiresAt": soon() }));
    assert_eq!(top["canAdd"], false);
    let mut body = w.body("https://example.com/team/app", "app");
    body["folder"] = top["folder"].clone();
    assert_eq!(w.parse(&body).unwrap().parent, w.home);
}

#[tokio::test]
async fn clones_and_registers() {
    let w = World::new();
    let script = w.origin();
    let id = w.clone(&script, LONG).await.unwrap();
    let app = w.home.join("code/app");
    assert_eq!(fs::read_to_string(app.join("README")).unwrap(), "hello\n");
    assert_eq!(w.code_entries(), ["app"]);
    assert!(!app.join(".git/hooks").exists());
    let entries = w.projects.list();
    assert_eq!(entries.len(), 1);
    assert_eq!(
        (entries[0].id.as_str(), Path::new(&entries[0].path)),
        (id.as_str(), app.as_path())
    );
    let config = fs::read_to_string(app.join(".git/config")).unwrap();
    assert!(
        config.contains("url = git@example.com:team/app.git"),
        "{config}"
    );
    let args = fs::read_to_string(w.home.join("ssh-args")).unwrap();
    assert!(
        args.contains("BatchMode=yes") && args.contains("git@example.com"),
        "{args}"
    );
}

#[tokio::test]
async fn reports_why_a_clone_failed_and_leaves_nothing() {
    for (message, reason) in [
        (
            "git@example.com: Permission denied (publickey).",
            "auth_required",
        ),
        ("Host key verification failed.", "host_key_unverified"),
        ("ERROR: Repository not found.", "remote_not_found"),
        (
            "ssh: Could not resolve hostname example.com",
            "remote_unavailable",
        ),
        (
            "ssh: connect to host example.com port 22: Connection refused",
            "remote_unavailable",
        ),
        ("something else", "clone_failed"),
    ] {
        let w = World::new();
        let result = w
            .clone(&format!("echo '{message}' >&2; exit 255"), LONG)
            .await;
        assert_eq!(result, Err(reason), "{message}");
        assert!(w.code_entries().is_empty());
        assert!(w.projects.list().is_empty());
    }
}

#[tokio::test]
async fn stops_a_clone_that_takes_too_long() {
    let w = World::new();
    let pid = w.home.join("pid");
    let script = format!("echo $$ > '{}'; exec sleep 300", pid.display());
    assert_eq!(
        w.clone(&script, Duration::from_secs(2)).await,
        Err("timeout")
    );
    assert!(w.code_entries().is_empty());
    let pid: i32 = fs::read_to_string(pid).unwrap().trim().parse().unwrap();
    for _ in 0..100 {
        // A killed process that nobody has reaped yet is a zombie, not a running helper.
        let state = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        // SAFETY: signal 0 only asks whether the process exists.
        if unsafe { libc::kill(pid, 0) } != 0 || state.contains(") Z ") {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the ssh process is still running");
}

#[tokio::test]
async fn never_replaces_a_folder_that_appeared_meanwhile() {
    let w = World::new();
    let app = w.home.join("code/app");
    let script = format!(
        "mkdir '{0}'; echo mine > '{0}/file'\n{1}",
        app.display(),
        w.origin()
    );
    assert_eq!(w.clone(&script, LONG).await, Err("exists"));
    assert_eq!(fs::read_to_string(app.join("file")).unwrap(), "mine\n");
    assert_eq!(w.code_entries(), ["app"]);
    assert!(w.projects.list().is_empty());
}

#[test]
fn uses_the_ssh_settings_of_the_person() {
    // The variables of the test run would win.
    if ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_SSH_VARIANT"].iter().any(|name| std::env::var_os(name).is_some()) {
        return;
    }
    let w = World::new();
    let git = |args: &[&str]| assert!(git_command(&w.home).args(args).status().unwrap().success());
    let sees = || {
        let mut cmd = Command::new("true");
        SshCommand::of(&w.home).apply(&mut cmd);
        let env = |name: &str| {
            let value = cmd.get_envs().find(|(key, _)| *key == name).unwrap().1.unwrap();
            value.to_str().unwrap().to_owned()
        };
        (env("GIT_SSH_COMMAND"), env("GIT_SSH_VARIANT"))
    };
    git(&["init", "-q"]);
    git(&["config", "core.sshCommand", "ssh -i ~/.ssh/work"]);
    let (command, variant) = sees();
    assert!(command.starts_with("ssh -i ~/.ssh/work -o BatchMode=yes"), "{command}");
    assert_eq!(variant, "ssh");
    git(&["config", "ssh.variant", "plink"]);
    assert_eq!(sees(), ("ssh -i ~/.ssh/work".to_owned(), "plink".to_owned()));
}

#[test]
fn removes_the_clones_that_a_crash_interrupted() {
    let w = World::new();
    let code = w.home.join("code");
    let partial = Partial::note(&w.state, &code).unwrap();
    let dir = partial.dir.clone();
    fs::create_dir_all(dir.join("checkout")).unwrap();
    std::mem::forget(partial);
    // A note can only name a clone of its own.
    let mine = code.join("mine");
    fs::create_dir(&mine).unwrap();
    fs::write(w.state.join("clones/other"), mine.as_os_str().as_bytes()).unwrap();
    let found = interrupted(&w.state);
    assert_eq!(found.len(), 1);
    assert!(dir.exists());
    drop(found);
    assert!(!dir.exists() && mine.exists());
    assert!(interrupted(&w.state).is_empty());
}
