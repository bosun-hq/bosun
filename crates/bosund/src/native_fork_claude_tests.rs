use super::*;
use std::cell::RefCell;
use std::os::unix::fs::PermissionsExt;

const SOURCE: &str = include_str!("../../../apps/bosund/src/native-history/fixtures/claude-2.1.358.jsonl");
/// What `forkSession` of the Agent SDK 0.3.332 wrote for `SOURCE`, with the title "Fixture fork".
const SDK_COPY: &str = include_str!("../../../apps/bosund/src/native-history/fixtures/claude-sdk-0.3.332-fork.jsonl");
const SOURCE_ID: &str = "0f0e0d0c-0b0a-4908-8706-050403020100";

struct Fixture {
    _dir: tempfile::TempDir,
    projects: PathBuf,
    sessions: PathBuf,
    path: PathBuf,
    fork: Fork,
    local: Local,
}

fn row(role: &str, id: &str, parent: Option<&str>, cwd: &Path) -> Value {
    json!({
        "parentUuid": parent, "type": role, "uuid": id, "sessionId": SOURCE_ID, "cwd": cwd,
        "timestamp": "2026-11-23T00:00:01.000Z", "message": { "role": role, "content": id },
    })
}

fn minutes_ago(path: &Path, minutes: u64) {
    let at = SystemTime::now() - Duration::from_secs(minutes * 60);
    File::options().append(true).open(path).unwrap().set_modified(at).unwrap();
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let (cwd, state) = (root.join("work"), root.join("claude"));
        let projects = state.join("projects");
        let sessions = projects.join(project_key(&cwd).unwrap());
        fs::create_dir(&cwd).unwrap();
        fs::create_dir_all(&sessions).unwrap();
        let executable = root.join("no-such-process");
        fs::write(&executable, "").unwrap();
        let fork = Fork {
            source: SOURCE_ID.to_owned(), cwd, lines: 0, digest: String::new(), state: state.clone(),
            account: account(), attempt: None,
        };
        let path = sessions.join(format!("{SOURCE_ID}.jsonl"));
        let mut fixture = Self { _dir: dir, projects, sessions, path, fork, local: Local { state, executable } };
        let first = uuid_v4();
        let cwd = &fixture.fork.cwd;
        fixture.write(&[row("user", &first, None, cwd), row("assistant", &uuid_v4(), Some(&first), cwd)]);
        fixture
    }

    /// The session holds `rows`, and was imported like that.
    fn write(&mut self, rows: &[Value]) {
        let text: String = rows.iter().map(|row| format!("{row}\n")).collect();
        fs::write(&self.path, &text).unwrap();
        minutes_ago(&self.path, 15);
        let source = Transcript::parse(&text).unwrap();
        (self.fork.lines, self.fork.digest) = (source.rows.len(), source.digest);
    }

    fn rows(&self) -> Vec<Value> {
        Transcript::parse(&fs::read_to_string(&self.path).unwrap()).unwrap().rows
    }

    async fn branch(&mut self) -> Option<String> {
        branch(&mut self.fork, &self.local, &|_| Some(())).await
    }

    fn names(&self) -> Vec<String> {
        fs::read_dir(&self.sessions).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect()
    }
}

/// The lines with places instead of the ids that a copy makes up, and without its times.
fn comparable(text: &str) -> Vec<String> {
    let rows = Transcript::parse(text).unwrap().rows;
    let mut text = text.replace(rows[0]["sessionId"].as_str().unwrap(), "SESSION");
    for (at, row) in rows.iter().enumerate() {
        text = text.replace(row["uuid"].as_str().unwrap(), &format!("ROW-{at}"));
    }
    text.replace(rows.last().unwrap()["timestamp"].as_str().unwrap(), "NOW").lines().map(str::to_owned).collect()
}

#[test]
fn the_copy_is_the_one_of_the_agent_sdk() {
    let source = Transcript::parse(SOURCE).unwrap();
    let text = copy(&source, SOURCE_ID, &uuid_v4(), "Fixture fork").unwrap();
    assert_eq!(comparable(&text), comparable(SDK_COPY));
}

#[test]
fn a_copy_that_lost_or_changed_something_is_not_a_branch() {
    let cwd = Path::new("/work");
    let (first, second) = (uuid_v4(), uuid_v4());
    let mut last = row("assistant", &second, Some(&first), cwd);
    last["logicalParentUuid"] = json!(first);
    let rows = [row("user", &first, None, cwd), last];
    let source = Transcript::parse(&rows.iter().map(|row| format!("{row}\n")).collect::<String>()).unwrap();
    let id = uuid_v4();
    let branch = Transcript::parse(&copy(&source, SOURCE_ID, &id, "marker").unwrap()).unwrap().rows;
    let is_branch = |rows: &[Value], marker: &str| continues(rows, &id, &source.rows, SOURCE_ID, marker);
    assert!(is_branch(&branch, "marker"));
    assert!(!is_branch(&branch, "another marker"));
    assert!(!is_branch(&branch[1..], "marker"));
    for (key, value) in [
        ("isSidechain", json!(true)),
        ("requestSessionId", json!(id)),
        ("logicalParentUuid", json!(null)),
        ("parentUuid", json!(uuid_v4())),
        ("message", json!({ "role": "assistant", "content": "changed" })),
        ("forkedFrom", json!({ "sessionId": SOURCE_ID, "messageUuid": first })),
        ("extra", json!(1)),
    ] {
        let mut changed = branch.clone();
        changed[1][key] = value;
        assert!(!is_branch(&changed, "marker"), "{key}");
    }
    // `forkSession` drops fields of some rows.
    let source = Transcript::parse(SOURCE).unwrap();
    let branch = Transcript::parse(SDK_COPY).unwrap().rows;
    assert!(!continues(&branch, branch[0]["sessionId"].as_str().unwrap(), &source.rows, SOURCE_ID, "Fixture fork"));
}

#[tokio::test]
async fn the_branch_is_a_new_session_and_the_original_stays() {
    let mut fixture = Fixture::new();
    let before = fs::read(&fixture.path).unwrap();
    let saved = RefCell::new(None);
    let session = branch(&mut fixture.fork, &fixture.local, &|fork: &Fork| {
        assert_eq!(fs::read_dir(&fixture.sessions).unwrap().count(), 1, "saved before the copy exists");
        *saved.borrow_mut() = fork.attempt.clone();
        Some(())
    })
    .await
    .unwrap();
    assert_eq!(fs::read(&fixture.path).unwrap(), before);
    assert_ne!(session, SOURCE_ID);
    assert_eq!(fixture.names().len(), 2);
    let path = fixture.sessions.join(format!("{session}.jsonl"));
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    let branch = Transcript::parse(&fs::read_to_string(path).unwrap()).unwrap().rows;
    let attempt = saved.into_inner().unwrap();
    assert_eq!((branch[2]["customTitle"].as_str(), attempt.before.len()), (Some(attempt.marker.as_str()), 1));
}

#[tokio::test]
async fn after_a_crash_only_the_marked_copy_is_taken() {
    let mut fixture = Fixture::new();
    let session = fixture.branch().await.unwrap();
    // The daemon ended before it noted the copy.
    assert_eq!(fixture.branch().await.as_deref(), Some(session.as_str()));
    assert_eq!(fixture.names().len(), 2);

    let source = Transcript::parse(&fs::read_to_string(&fixture.path).unwrap()).unwrap();
    let marker = fixture.fork.attempt.clone().unwrap().marker;
    let add = |marker: &str| {
        let id = uuid_v4();
        let path = fixture.sessions.join(format!("{id}.jsonl"));
        fs::write(&path, copy(&source, SOURCE_ID, &id, marker).unwrap()).unwrap();
        path
    };
    add("a branch the person made");
    let second = add(&marker);
    assert_eq!(fixture.branch().await, None, "two copies");
    fs::remove_file(second).unwrap();
    assert_eq!(fixture.branch().await, Some(session.clone()));
    fs::remove_file(fixture.sessions.join(format!("{session}.jsonl"))).unwrap();
    assert_eq!(fixture.branch().await, None, "no copy");
    assert_eq!(fixture.names().len(), 2, "never a second attempt");
}

#[tokio::test]
async fn a_session_that_is_not_exactly_the_imported_one_is_not_branched() {
    let cases: [(&str, fn(&mut Fixture)); 12] = [
        ("went on", |f| {
            let mut rows = f.rows();
            rows.push(row("user", &uuid_v4(), None, &f.fork.cwd));
            let (lines, digest) = (f.fork.lines, f.fork.digest.clone());
            f.write(&rows);
            (f.fork.lines, f.fork.digest) = (lines, digest);
        }),
        ("another kind of row", |f| {
            let mut rows = f.rows();
            rows.push(json!({ "type": "attachment", "sessionId": SOURCE_ID, "cwd": f.fork.cwd }));
            f.write(&rows);
        }),
        ("a row from elsewhere", |f| {
            let mut rows = f.rows();
            rows[1]["cwd"] = json!("/elsewhere");
            f.write(&rows);
        }),
        ("a branch itself", |f| {
            let mut rows = f.rows();
            rows[1]["forkedFrom"] = json!({ "sessionId": uuid_v4(), "messageUuid": uuid_v4() });
            f.write(&rows);
        }),
        ("a subagent", |f| {
            let mut rows = f.rows();
            rows[1]["isSidechain"] = json!(true);
            f.write(&rows);
        }),
        ("in use", |f| minutes_ago(&f.path, 5)),
        ("too large", |f| {
            let mut rows = f.rows();
            rows[1]["message"]["content"] = json!("x".repeat(MAX_FILE_BYTES as usize));
            f.write(&rows);
        }),
        ("a link", |f| {
            let moved = f.fork.cwd.join("moved");
            fs::rename(&f.path, &moved).unwrap();
            std::os::unix::fs::symlink(moved, &f.path).unwrap();
        }),
        ("others can write there", |f| fs::set_permissions(&f.projects, fs::Permissions::from_mode(0o777)).unwrap()),
        ("too many sessions", |f| {
            for _ in 1..MAX_FILES {
                fs::write(f.sessions.join(format!("{}.jsonl", uuid_v4())), "").unwrap();
            }
        }),
        ("another account", |f| f.fork.account = Some("another".to_owned())),
        ("another Claude directory", |f| f.local.state = f.projects.clone()),
    ];
    for (name, change) in cases {
        let mut fixture = Fixture::new();
        change(&mut fixture);
        let before = fixture.names().len();
        assert_eq!(fixture.branch().await, None, "{name}");
        assert_eq!(fixture.names().len(), before, "{name}");
    }
}

#[tokio::test]
async fn old_sessions_do_not_count() {
    let mut fixture = Fixture::new();
    for _ in 0..=MAX_FILES {
        let path = fixture.sessions.join(format!("{}.jsonl", uuid_v4()));
        fs::write(&path, "").unwrap();
        minutes_ago(&path, 31 * 24 * 60);
    }
    assert!(fixture.branch().await.is_some());
}

#[tokio::test]
async fn nothing_is_branched_while_claude_code_runs() {
    let mut fixture = Fixture::new();
    let executable = fixture.fork.cwd.join("claude-test");
    std::os::unix::fs::symlink("/bin/sh", &executable).unwrap();
    fixture.local.executable = executable.clone();
    let mut running = tokio::process::Command::new(executable)
        .args(["-c", "read line"])
        .stdin(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    assert_eq!(fixture.branch().await, None);
    assert_eq!(fixture.names().len(), 1);
    running.kill().await.unwrap();
}

#[test]
fn a_directory_has_the_name_that_claude_code_gives_it() {
    assert_eq!(project_key(Path::new("/home/me/a.b_c/😀é")).unwrap(), "-home-me-a-b-c----");
    let long = format!("/tmp/{}", "abc/".repeat(60));
    let key = project_key(Path::new(&long)).unwrap();
    assert_eq!((key.len(), &key[200..]), (207, "-ctco8j"));
}
