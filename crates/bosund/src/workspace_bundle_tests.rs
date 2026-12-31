use super::*;
use std::collections::BTreeMap;
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
use tempfile::{tempdir, TempDir as Temp};

const BRANCH: &str = "bosun/thr_test";

fn try_git(dir: &Path, args: &[&str], input: Option<&[u8]>) -> (bool, String) {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args(["-c", "protocol.file.allow=always"])
        // A commit can leave Git packing the repository in the background, which changes files
        // while a test compares them.
        .args(["-c", "gc.auto=0", "-c", "maintenance.auto=false"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1");
    for who in ["AUTHOR", "COMMITTER"] {
        cmd.env(format!("GIT_{who}_NAME"), "Test")
            .env(format!("GIT_{who}_EMAIL"), "test@example.com");
    }
    let out = run(
        {
            cmd.stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            });
            cmd
        },
        input.map(<[u8]>::to_vec),
        GIT_TIMEOUT,
    )
    .unwrap();
    (
        out.ok,
        format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            if out.ok { "" } else { &out.stderr }
        ),
    )
}

fn git(dir: &Path, args: &[&str]) -> String {
    let (ok, text) = try_git(dir, args, None);
    assert!(ok, "git {args:?}: {text}");
    text.trim_end().to_owned()
}

fn git_in(dir: &Path, args: &[&str], input: &[u8]) -> String {
    let (ok, text) = try_git(dir, args, Some(input));
    assert!(ok, "git {args:?}: {text}");
    text.trim_end().to_owned()
}

fn put(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn text(root: &Path, path: &str) -> String {
    fs::read_to_string(root.join(path)).unwrap()
}

fn commit_all(root: &Path, message: &str) -> String {
    git(root, &["add", "-A", "-f"]);
    git(root, &["commit", "-q", "-m", message]);
    git(root, &["rev-parse", "HEAD"])
}

/// A bare remote, the source's checkout and the target machine's clone.
struct World {
    temp: Temp,
    source: PathBuf,
    target: PathBuf,
}

impl World {
    fn new() -> Self {
        let temp = tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let source = root.join("source");
        fs::create_dir(&source).unwrap();
        git(&source, &["init", "-q", "-b", "main"]);
        for name in [
            "keep",
            "edit",
            "stage",
            "both",
            "gone",
            "gone-staged",
            "run.sh",
            "dir/deep",
        ] {
            put(&source, name, &format!("{name} v1\n"));
        }
        put(&source, ".gitignore", "ignored/\n*.log\n");
        commit_all(&source, "first");
        git(&root, &["clone", "-q", "--bare", "source", "remote.git"]);
        let remote = root.join("remote.git");
        git(
            &source,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        git(&source, &["fetch", "-q"]);
        git(&root, &["clone", "-q", "remote.git", "target"]);
        Self {
            temp,
            source,
            target: root.join("target"),
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        fs::canonicalize(self.temp.path()).unwrap().join(name)
    }

    fn snap(&self) -> Result<WorkspaceSnapshot, Reason> {
        self.snap_with(
            &self.source,
            WorkspaceKind::Git,
            &KnownCommits::RemoteTracking,
        )
    }

    fn snap_with(
        &self,
        root: &Path,
        kind: WorkspaceKind,
        known: &KnownCommits,
    ) -> Result<WorkspaceSnapshot, Reason> {
        let bundle = self.path("bundle");
        let _ = fs::remove_file(&bundle);
        let before = fingerprint(root);
        let result = snapshot(root, kind, known, &bundle);
        assert_eq!(before, fingerprint(root), "the snapshot changed its source");
        assert_eq!(result.is_ok(), bundle.exists());
        result
    }

    fn restore(
        &self,
        snap: &WorkspaceSnapshot,
        repository: Option<&Path>,
    ) -> Result<PathBuf, Reason> {
        let dest = self.path("restored");
        restore(
            snap,
            &self.path("bundle"),
            RestoreTarget {
                dest: &dest,
                repository,
                branch: BRANCH,
            },
        )?;
        Ok(dest)
    }

    fn carry(&self) -> (WorkspaceSnapshot, PathBuf) {
        let snap = self.snap().unwrap();
        let dest = self.restore(&snap, Some(&self.target)).unwrap();
        (snap, dest)
    }
}

/// Everything below a directory. Git refreshes the time of an object it finds again.
fn fingerprint(root: &Path) -> BTreeMap<PathBuf, (u32, i64, i64, Vec<u8>)> {
    fn walk(dir: &Path, out: &mut BTreeMap<PathBuf, (u32, i64, i64, Vec<u8>)>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let meta = fs::symlink_metadata(&path).unwrap();
            let body = if meta.is_symlink() {
                fs::read_link(&path).unwrap().into_os_string().into_vec()
            } else if meta.is_file() {
                fs::read(&path).unwrap_or_default()
            } else {
                Vec::new()
            };
            let object = path.components().any(|c| c.as_os_str() == "objects");
            let time = if object {
                (0, 0)
            } else {
                (meta.mtime(), meta.mtime_nsec())
            };
            out.insert(path.clone(), (meta.mode(), time.0, time.1, body));
            if meta.is_dir() {
                walk(&path, out);
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, &mut out);
    out
}

fn status(root: &Path) -> Vec<String> {
    git(root, &["status", "--porcelain", "--untracked-files=all"])
        .lines()
        .map(str::to_owned)
        .collect()
}

#[test]
fn carries_unpushed_commits_and_every_kind_of_uncommitted_change() {
    let w = World::new();
    let s = &w.source;
    git(s, &["switch", "-q", "-c", "feature"]);
    put(s, "unpushed", "one\n");
    commit_all(s, "unpushed one");
    put(s, "unpushed", "two\n");
    let head = commit_all(s, "unpushed two");

    put(s, "stage", "staged\n");
    put(s, "both", "staged version\n");
    put(s, "new-staged", "new\n");
    git(s, &["add", "stage", "both", "new-staged"]);
    git(s, &["rm", "-q", "gone-staged"]);
    put(s, "both", "working version\n");
    put(s, "edit", "edited\n");
    fs::remove_file(s.join("gone")).unwrap();
    fs::set_permissions(s.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    put(s, "notes/new file.txt", "untracked\n");
    put(s, "tool", "#!/bin/sh\n");
    fs::set_permissions(s.join("tool"), fs::Permissions::from_mode(0o755)).unwrap();
    symlink("/etc/passwd", s.join("outside")).unwrap();
    symlink("missing", s.join("dangling")).unwrap();
    put(s, "ignored/big", "no\n");
    put(s, "debug.log", "no\n");
    let refs = git(s, &["for-each-ref"]);
    let expected = status(s);

    let (snap, dest) = w.carry();
    assert_eq!(snap.kind, WorkspaceKind::Git);
    assert_eq!(snap.head.as_deref(), Some(head.as_str()));
    assert_eq!(snap.branch.as_deref(), Some("feature"));
    assert_eq!(snap.unpushed, 2);
    assert_eq!(snap.base, vec![git(s, &["rev-parse", "main"])]);
    assert!(snap.dirty);
    assert!(snap.skipped.is_empty() && !snap.skipped_more);

    assert_eq!(status(&dest), expected);
    assert_eq!(git(&dest, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(&dest, &["symbolic-ref", "--short", "HEAD"]), BRANCH);
    assert_eq!(
        git(&dest, &["log", "--format=%s"]),
        "unpushed two\nunpushed one\nfirst"
    );
    assert_eq!(text(&dest, "both"), "working version\n");
    assert_eq!(git(&dest, &["show", ":both"]), "staged version");
    assert_eq!(text(&dest, "notes/new file.txt"), "untracked\n");
    assert_eq!(
        fs::metadata(dest.join("tool")).unwrap().mode() & 0o111,
        0o111
    );
    assert_eq!(fs::metadata(dest.join("edit")).unwrap().mode() & 0o111, 0);
    assert_eq!(
        fs::read_link(dest.join("outside")).unwrap(),
        Path::new("/etc/passwd")
    );
    assert_eq!(
        fs::read_link(dest.join("dangling")).unwrap(),
        Path::new("missing")
    );
    assert!(!dest.join("ignored").exists() && !dest.join("debug.log").exists());

    // Neither repository keeps a trace of the snapshot commit in its refs.
    assert_eq!(git(s, &["for-each-ref"]), refs);
    assert!(!try_git(s, &["cat-file", "-e", &snap.snapshot], None).0);
    assert!(!git(&w.target, &["for-each-ref"]).contains("refs/bosun"));
    assert_eq!(status(&w.target), Vec::<String>::new());
    assert_eq!(
        git(&w.target, &["fsck", "--connectivity-only", "--no-dangling"]),
        ""
    );
}

#[test]
fn a_clean_checkout_restores_clean() {
    let w = World::new();
    let (snap, dest) = w.carry();
    assert!(!snap.dirty);
    assert_eq!(snap.unpushed, 0);
    assert!(status(&dest).is_empty());
}

#[test]
fn leaves_credentials_behind_and_names_them() {
    let w = World::new();
    let s = &w.source;
    // Committed credentials are history. Only the change to them is left behind.
    put(s, ".env.shared", "OLD=1\n");
    put(s, "certs/a.pem", "old\n");
    commit_all(s, "history");
    put(s, ".env.shared", "SECRET=working\n");
    put(s, "certs/a.pem", "SECRET staged\n");
    put(s, "new.key", "SECRET key\n");
    git(s, &["add", "certs/a.pem", "new.key"]);
    put(s, ".env", "SECRET=untracked\n");
    put(s, "app/.env.local", "SECRET=nested\n");
    put(s, "fine.txt", "ok\n");
    put(s, ".gitignore", "ignored/\n*.log\nid_rsa\n");
    put(s, "id_rsa", "SECRET ignored\n");

    let (snap, dest) = w.carry();
    assert_eq!(
        snap.skipped,
        [
            ".env",
            ".env.shared",
            "app/.env.local",
            "certs/a.pem",
            "id_rsa",
            "new.key"
        ]
    );
    assert_eq!(text(&dest, ".env.shared"), "OLD=1\n");
    assert_eq!(text(&dest, "certs/a.pem"), "old\n");
    assert_eq!(text(&dest, "fine.txt"), "ok\n");
    for path in [".env", "app", "new.key", "id_rsa"] {
        assert!(!dest.join(path).exists(), "{path}");
    }
    let objects = git(
        &w.target,
        &["cat-file", "--batch-all-objects", "--batch-check"],
    );
    for line in objects.lines().filter(|line| line.contains(" blob ")) {
        let id = line.split(' ').next().unwrap();
        assert!(!git(&w.target, &["cat-file", "blob", id]).contains("SECRET"));
    }
}

#[test]
fn staged_credentials_are_left_behind_before_the_first_commit() {
    let w = World::new();
    let s = w.path("fresh");
    fs::create_dir(&s).unwrap();
    git(&s, &["init", "-q", "-b", "trunk"]);
    put(&s, "a", "staged\n");
    put(&s, ".env", "SECRET\n");
    git(&s, &["add", "-A"]);
    put(&s, "a", "working\n");
    let snap = w
        .snap_with(&s, WorkspaceKind::Git, &KnownCommits::RemoteTracking)
        .unwrap();
    assert_eq!(
        (snap.head.as_ref(), snap.branch.as_deref()),
        (None, Some("trunk"))
    );
    assert!(snap.base.is_empty() && snap.dirty);
    assert_eq!(snap.skipped, [".env"]);
    let dest = w.restore(&snap, None).unwrap();
    assert_eq!(status(&dest), ["AM a"]);
    assert!(!try_git(&dest, &["rev-parse", "--verify", "HEAD"], None).0);
}

#[test]
fn caps_the_list_of_skipped_files() {
    let w = World::new();
    for i in 0..MAX_SKIPPED + 5 {
        put(&w.source, &format!("k{i}.pem"), "x");
    }
    let snap = w.snap().unwrap();
    assert_eq!(snap.skipped.len(), MAX_SKIPPED);
    assert!(snap.skipped_more);
}

#[test]
fn a_repository_without_a_remote_becomes_its_own_repository() {
    let w = World::new();
    let s = &w.source;
    git(s, &["remote", "remove", "origin"]);
    put(s, "second", "2\n");
    let head = commit_all(s, "second");
    put(s, "draft", "3\n");
    let snap = w.snap().unwrap();
    assert!(snap.base.is_empty());
    assert_eq!(snap.unpushed, 2);
    let dest = w.restore(&snap, None).unwrap();
    assert_eq!(git(&dest, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(&dest, &["log", "--format=%s"]), "second\nfirst");
    assert_eq!(status(&dest), ["?? draft"]);
    assert_eq!(git(&dest, &["fsck", "--no-dangling"]), "");
    assert_eq!(
        git(&dest, &["for-each-ref", "--format=%(refname)"]),
        format!("refs/heads/{BRANCH}")
    );
}

#[test]
fn a_directory_without_git_stays_one() {
    let w = World::new();
    let s = w.path("scratch");
    put(&s, "a/b.txt", "text\n");
    put(&s, ".env", "SECRET\n");
    symlink("a", s.join("link")).unwrap();
    let snap = w
        .snap_with(&s, WorkspaceKind::Directory, &KnownCommits::RemoteTracking)
        .unwrap();
    assert_eq!((snap.head.as_ref(), snap.branch.as_ref()), (None, None));
    assert_eq!(snap.skipped, [".env"]);
    let dest = w.restore(&snap, None).unwrap();
    assert_eq!(text(&dest, "a/b.txt"), "text\n");
    assert_eq!(fs::read_link(dest.join("link")).unwrap(), Path::new("a"));
    assert_eq!(fs::read_dir(&dest).unwrap().count(), 2);
}

#[test]
fn an_empty_directory_restores_empty() {
    let w = World::new();
    let s = w.path("scratch");
    fs::create_dir(&s).unwrap();
    let snap = w
        .snap_with(&s, WorkspaceKind::Directory, &KnownCommits::None)
        .unwrap();
    assert!(!snap.dirty);
    let dest = w.restore(&snap, None).unwrap();
    assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
}

#[test]
fn works_from_a_linked_worktree_with_a_detached_head() {
    let w = World::new();
    let linked = w.path("linked");
    git(
        &w.source,
        &[
            "worktree",
            "add",
            "-q",
            "--detach",
            linked.to_str().unwrap(),
        ],
    );
    put(&linked, "edit", "in worktree\n");
    let common = fingerprint(&w.source);
    let snap = w
        .snap_with(&linked, WorkspaceKind::Git, &KnownCommits::RemoteTracking)
        .unwrap();
    assert_eq!(common, fingerprint(&w.source));
    assert_eq!(snap.branch, None);
    let dest = w.restore(&snap, Some(&w.target)).unwrap();
    assert_eq!(status(&dest), [" M edit"]);
}

#[test]
fn finds_edits_that_git_was_told_to_hide() {
    let w = World::new();
    git(&w.source, &["update-index", "--assume-unchanged", "edit"]);
    put(&w.source, "edit", "hidden edit\n");
    let (_, dest) = w.carry();
    assert_eq!(text(&dest, "edit"), "hidden edit\n");
}

#[test]
fn finds_edits_of_skipped_files_and_keeps_the_ones_a_sparse_checkout_left_out() {
    let w = World::new();
    git(&w.source, &["update-index", "--skip-worktree", "edit", "keep"]);
    git(&w.source, &["update-index", "--assume-unchanged", "edit"]);
    fs::remove_file(w.source.join("keep")).unwrap();
    assert!(!w.snap().unwrap().dirty);
    put(&w.source, "edit", "hidden edit\n");
    let committed = git(&w.source, &["show", "HEAD:keep"]);
    let (snap, dest) = w.carry();
    assert!(snap.dirty);
    assert_eq!(text(&dest, "edit"), "hidden edit\n");
    assert_eq!(text(&dest, "keep").trim_end(), committed.trim_end());
    assert_eq!(status(&dest), [" M edit"]);
}

#[test]
fn keeps_unusual_names_and_line_endings() {
    let w = World::new();
    let names = ["new\nline", "tab\tand \"quote\"", "-dash", "ünï", ":(top)x"];
    for name in names {
        put(&w.source, name, "a\r\nb\r\n");
    }
    let (_, dest) = w.carry();
    for name in names {
        assert_eq!(text(&dest, name), "a\r\nb\r\n", "{name:?}");
    }
}

#[test]
fn follows_a_file_that_became_a_directory_and_the_reverse() {
    let w = World::new();
    let s = &w.source;
    fs::remove_file(s.join("keep")).unwrap();
    put(s, "keep/inner", "x\n");
    fs::remove_dir_all(s.join("dir")).unwrap();
    put(s, "dir", "now a file\n");
    let (_, dest) = w.carry();
    assert_eq!(text(&dest, "keep/inner"), "x\n");
    assert_eq!(text(&dest, "dir"), "now a file\n");
}

#[test]
fn notices_a_change_in_the_same_second_as_the_index() {
    let w = World::new();
    let s = &w.source;
    git(s, &["config", "core.trustctime", "false"]);
    let then = std::time::SystemTime::now() - Duration::from_secs(60);
    let touch = |path: &str| {
        let file = fs::OpenOptions::new().write(true).open(s.join(path)).unwrap();
        file.set_modified(then).unwrap();
    };
    put(s, "keep", "1\n");
    touch("keep");
    commit_all(s, "one");
    fs::write(s.join("keep"), "2\n").unwrap();
    touch("keep");
    touch(".git/index");
    let (_, dest) = w.carry();
    assert_eq!(text(&dest, "keep"), "2\n");
}

#[test]
fn carries_sha256_repositories() {
    let w = World::new();
    let s = w.path("wide");
    fs::create_dir(&s).unwrap();
    git(&s, &["init", "-q", "--object-format=sha256"]);
    put(&s, "a", "1\n");
    let head = commit_all(&s, "wide");
    put(&s, "a", "2\n");
    let snap = w
        .snap_with(&s, WorkspaceKind::Git, &KnownCommits::None)
        .unwrap();
    let dest = w.restore(&snap, None).unwrap();
    assert_eq!(git(&dest, &["rev-parse", "HEAD"]), head);
    assert_eq!(status(&dest), [" M a"]);
}

#[test]
fn uses_only_commits_the_target_says_it_has() {
    let w = World::new();
    let first = git(&w.source, &["rev-parse", "HEAD"]);
    put(&w.source, "second", "2\n");
    let second = commit_all(&w.source, "second");
    let unknown = "0123456789012345678901234567890123456789".to_owned();
    let known = KnownCommits::Commits(vec![unknown, "--all".into(), first.clone()]);
    let snap = w.snap_with(&w.source, WorkspaceKind::Git, &known).unwrap();
    assert_eq!(snap.base, [first]);
    w.restore(&snap, Some(&w.target)).unwrap();

    let snap = w
        .snap_with(
            &w.source,
            WorkspaceKind::Git,
            &KnownCommits::Commits(vec![second.clone()]),
        )
        .unwrap();
    assert_eq!(snap.base, [second]);
    git(
        &w.target,
        &[
            "worktree",
            "remove",
            "--force",
            w.path("restored").to_str().unwrap(),
        ],
    );
    // This clone never saw the second commit.
    let other = w.path("other");
    git(&w.path("."), &["clone", "-q", "remote.git", "other"]);
    let before = fingerprint(&other);
    assert_eq!(w.restore(&snap, Some(&other)), Err("missing_commits"));
    assert_eq!(w.restore(&snap, None), Err("missing_commits"));
    assert_eq!(before, fingerprint(&other));
}

#[test]
fn refuses_what_git_keeps_elsewhere() {
    let w = World::new();
    let s = &w.source;
    // Another repository that isn't added yet, then the same one as a submodule.
    let inner = s.join("inner");
    fs::create_dir(&inner).unwrap();
    git(&inner, &["init", "-q"]);
    put(&inner, "x", "1\n");
    commit_all(&inner, "inner");
    assert_eq!(w.snap(), Err("submodules"));
    git(s, &["add", "inner"]);
    assert_eq!(w.snap(), Err("submodules"));
    git(s, &["rm", "-q", "-f", "--cached", "inner"]);
    fs::remove_dir_all(&inner).unwrap();

    put(
        s,
        ".gitattributes",
        "*.bin filter=lfs diff=lfs merge=lfs -text\n",
    );
    w.snap().unwrap();
    put(s, "big.bin", "x\n");
    assert_eq!(w.snap(), Err("git_lfs"));
    put(s, ".gitattributes", "*.bin filter=other\n");
    assert_eq!(w.snap(), Err("git_filter"));
}

#[test]
fn refuses_unfinished_git_operations() {
    let w = World::new();
    let s = &w.source;
    git(s, &["switch", "-q", "-c", "other"]);
    put(s, "edit", "theirs\n");
    commit_all(s, "theirs");
    git(s, &["switch", "-q", "main"]);
    put(s, "edit", "ours\n");
    commit_all(s, "ours");
    assert!(!try_git(s, &["merge", "other"], None).0);
    assert_eq!(w.snap(), Err("git_operation"));
}

#[test]
fn refuses_places_that_are_not_the_top_of_a_checkout() {
    let w = World::new();
    assert_eq!(
        w.snap_with(
            &w.source.join("dir"),
            WorkspaceKind::Git,
            &KnownCommits::None
        ),
        Err("not_repo_root")
    );
    let plain = w.path("plain");
    fs::create_dir(&plain).unwrap();
    assert_eq!(
        w.snap_with(&plain, WorkspaceKind::Git, &KnownCommits::None),
        Err("not_a_repo")
    );
    assert_eq!(
        w.snap_with(&w.source, WorkspaceKind::Directory, &KnownCommits::None),
        Err("submodules")
    );
}

#[test]
fn a_shallow_clone_travels_only_when_the_target_has_the_rest() {
    let w = World::new();
    put(&w.source, "second", "2\n");
    commit_all(&w.source, "second");
    git(&w.source, &["push", "-q", "origin", "main"]);
    git(&w.target, &["pull", "-q"]);
    let url = format!("file://{}", w.path("remote.git").display());
    git(&w.path("."), &["clone", "-q", "--depth=1", &url, "shallow"]);
    let shallow = w.path("shallow");
    put(&shallow, "edit", "x\n");
    assert_eq!(
        w.snap_with(&shallow, WorkspaceKind::Git, &KnownCommits::None),
        Err("shallow_repository")
    );
    let snap = w
        .snap_with(&shallow, WorkspaceKind::Git, &KnownCommits::RemoteTracking)
        .unwrap();
    let dest = w.restore(&snap, Some(&w.target)).unwrap();
    assert_eq!(status(&dest), [" M edit"]);
}

#[test]
fn refuses_more_than_the_relay_carries() {
    let w = World::new();
    let mut noise = vec![0u8; MAX_BUNDLE_BYTES as usize + 1_024];
    fs::File::open("/dev/urandom")
        .unwrap()
        .read_exact(&mut noise)
        .unwrap();
    fs::write(w.source.join("noise"), noise).unwrap();
    assert_eq!(w.snap(), Err("too_large"));
}

#[test]
fn runs_nothing_that_a_repository_configures() {
    let w = World::new();
    let marker = w.path("ran");
    let script = w.path("script.sh");
    crate::test_program::write(
        &script,
        format!("#!/bin/sh\ntouch '{}'\ncat\n", marker.display()),
    )
    .unwrap();
    let script = script.to_str().unwrap();
    // The attribute is only in history, so the snapshot itself is allowed.
    put(&w.source, ".gitattributes", "* filter=evil\n");
    commit_all(&w.source, "attributes");
    put(&w.source, ".gitattributes", "");
    commit_all(&w.source, "no attributes");
    put(&w.source, "edit", "changed\n");
    for repo in [&w.source, &w.target] {
        for name in [
            "post-checkout",
            "reference-transaction",
            "post-index-change",
            "pre-auto-gc",
        ] {
            symlink(script, repo.join(".git/hooks").join(name)).unwrap();
        }
        git(
            repo,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "config",
                "core.fsmonitor",
                script,
            ],
        );
        git(
            repo,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "config",
                "filter.evil.smudge",
                script,
            ],
        );
        git(
            repo,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "config",
                "filter.evil.clean",
                script,
            ],
        );
    }
    let _ = fs::remove_file(&marker);
    let snap = w.snap().unwrap();
    w.restore(&snap, Some(&w.target)).unwrap();
    assert!(!marker.exists());
}

#[test]
fn never_overwrites_a_directory_or_a_branch() {
    let w = World::new();
    let snap = w.snap().unwrap();
    let dest = w.path("restored");
    fs::create_dir(&dest).unwrap();
    assert_eq!(w.restore(&snap, Some(&w.target)), Err("exists"));
    fs::remove_dir(&dest).unwrap();
    symlink(w.path("elsewhere"), &dest).unwrap();
    assert_eq!(w.restore(&snap, Some(&w.target)), Err("exists"));
    assert!(fs::symlink_metadata(&dest).unwrap().is_symlink());
    fs::remove_file(&dest).unwrap();

    git(&w.target, &["branch", BRANCH]);
    assert_eq!(w.restore(&snap, Some(&w.target)), Err("conflict"));
    assert!(!dest.exists());
    git(&w.target, &["rev-parse", "--verify", BRANCH]);
}

#[test]
fn checks_the_description_against_the_bundle() {
    let w = World::new();
    put(&w.source, "edit", "x\n");
    let first = git(&w.source, &["rev-parse", "HEAD"]);
    commit_all(&w.source, "second");
    let good = w.snap().unwrap();
    let before = fingerprint(&w.target);
    let mut cases = Vec::new();
    for change in 0..6 {
        let mut snap = good.clone();
        match change {
            0 => snap.snapshot = first.clone(),
            1 => snap.head = Some(first.clone()),
            2 => snap.head = None,
            3 => snap.head = Some("--upload-pack=x".into()),
            4 => snap.base = vec!["main".into()],
            _ => snap.kind = WorkspaceKind::Directory,
        }
        cases.push(snap);
    }
    for snap in cases {
        assert_eq!(
            w.restore(&snap, Some(&w.target)),
            Err("invalid"),
            "{snap:?}"
        );
    }
    let dest = w.path("restored");
    let target = RestoreTarget {
        dest: &dest,
        repository: Some(&w.target),
        branch: "--force",
    };
    assert_eq!(restore(&good, &w.path("bundle"), target), Err("invalid"));
    assert_eq!(before, fingerprint(&w.target));
    assert!(!dest.exists());
}

#[test]
fn refuses_a_damaged_bundle() {
    let w = World::new();
    put(&w.source, "edit", "x\n");
    let snap = w.snap().unwrap();
    let bundle = w.path("bundle");
    let good = fs::read(&bundle).unwrap();
    let before = fingerprint(&w.target);
    for change in 0..3 {
        let mut bad = good.clone();
        match change {
            0 => {
                let at = bad.len() - 40;
                bad[at] ^= 0xff;
            }
            1 => bad.truncate(good.len() - 30),
            _ => bad = b"not a bundle".to_vec(),
        }
        fs::write(&bundle, bad).unwrap();
        assert_eq!(
            w.restore(&snap, Some(&w.target)),
            Err("invalid"),
            "{change}"
        );
    }
    assert_eq!(before, fingerprint(&w.target));
    assert!(!w.path("restored").exists());
}

/// Bundles a hand-made tree the way an attacker could.
fn forge(w: &World, entries: &[(&str, &[u8], String)]) -> WorkspaceSnapshot {
    let evil = w.path("evil");
    if !evil.exists() {
        fs::create_dir(&evil).unwrap();
        git(&evil, &["init", "-q", "--bare"]);
    }
    let tree = raw_tree(&evil, entries);
    let index = git(&evil, &["commit-tree", "-m", "index", &tree]);
    let snapshot = git(&evil, &["commit-tree", "-m", "files", "-p", &index, &tree]);
    git(&evil, &["update-ref", SNAPSHOT_REF, &snapshot]);
    let bundle = w.path("bundle");
    let _ = fs::remove_file(&bundle);
    git(
        &evil,
        &[
            "bundle",
            "create",
            "-q",
            bundle.to_str().unwrap(),
            SNAPSHOT_REF,
        ],
    );
    WorkspaceSnapshot {
        kind: WorkspaceKind::Directory,
        head: None,
        base: Vec::new(),
        branch: None,
        unpushed: 0,
        dirty: true,
        snapshot,
        skipped: Vec::new(),
        skipped_more: false,
    }
}

fn raw_tree(repo: &Path, entries: &[(&str, &[u8], String)]) -> String {
    let mut body = Vec::new();
    for (mode, name, id) in entries {
        body.extend_from_slice(mode.as_bytes());
        body.push(b' ');
        body.extend_from_slice(name);
        body.push(0);
        body.extend(
            (0..id.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&id[i..i + 2], 16).unwrap()),
        );
    }
    git_in(
        repo,
        &["hash-object", "-t", "tree", "-w", "--literally", "--stdin"],
        &body,
    )
}

#[test]
fn refuses_forged_paths() {
    let w = World::new();
    forge(&w, &[]);
    let evil = w.path("evil");
    let blob = git_in(&evil, &["hash-object", "-w", "--stdin"], b"payload");
    let link = git_in(
        &evil,
        &["hash-object", "-w", "--stdin"],
        w.path("").to_str().unwrap().as_bytes(),
    );
    let file = || ("100644", blob.clone());
    let sub = raw_tree(&evil, &[("100644", b"escaped", blob.clone())]);

    // The same forging with harmless names works, so the refusals below are about the names.
    let fine = forge(
        &w,
        &[("100644", b"a", blob.clone()), ("40000", b"b", sub.clone())],
    );
    let dest = w.restore(&fine, None).unwrap();
    assert_eq!(text(&dest, "b/escaped"), "payload");
    fs::remove_dir_all(&dest).unwrap();

    for name in [
        &b".git"[..],
        b".GIT",
        b".Git",
        b"..",
        b".",
        b"a/../../escaped",
        b"/escaped",
        b"../escaped",
        ".g\u{200c}it".as_bytes(),
        b"git~1",
        b".git. ",
        b".git::$INDEX_ALLOCATION",
    ] {
        let (mode, id) = file();
        let snap = forge(&w, &[(mode, name, id)]);
        assert_eq!(
            w.restore(&snap, None),
            Err("invalid"),
            "{:?}",
            String::from_utf8_lossy(name)
        );
        let snap = forge(&w, &[("40000", name, sub.clone())]);
        assert_eq!(
            w.restore(&snap, None),
            Err("invalid"),
            "{:?}/",
            String::from_utf8_lossy(name)
        );
    }
    // A link and a directory with one name would write through the link.
    let snap = forge(&w, &[("120000", b"a", link), ("40000", b"a", sub)]);
    assert_eq!(w.restore(&snap, None), Err("invalid"));
    let snap = forge(&w, &[("160000", b"module", "1".repeat(40))]);
    assert_eq!(w.restore(&snap, None), Err("submodules"));
    assert!(!w.path("escaped").exists() && !w.path("restored").exists());
}

#[test]
fn cleans_up_when_files_cannot_be_written() {
    let w = World::new();
    // No file system accepts a name this long, but Git does.
    forge(&w, &[]);
    let evil = w.path("evil");
    let blob = git_in(&evil, &["hash-object", "-w", "--stdin"], b"x");
    let snap = forge(&w, &[("100644", &[b'n'; 300], blob)]);
    assert_eq!(w.restore(&snap, None), Err("unavailable"));
    assert!(!w.path("restored").exists());
}

#[test]
fn a_failed_worktree_leaves_the_repository_as_it_was() {
    let w = World::new();
    let long = "n".repeat(300);
    let blob = git_in(&w.source, &["hash-object", "-w", "--stdin"], b"x");
    let tree = raw_tree(&w.source, &[("100644", long.as_bytes(), blob)]);
    let head = git(&w.source, &["rev-parse", "HEAD"]);
    let index = git(&w.source, &["commit-tree", "-m", "i", "-p", &head, &tree]);
    let snapshot = git(
        &w.source,
        &["commit-tree", "-m", "s", "-p", &head, "-p", &index, &tree],
    );
    let mut snap = w.snap().unwrap();
    write_bundle_for_test(&w, &snapshot);
    snap.snapshot = snapshot;
    let refs = git(&w.target, &["for-each-ref"]);
    let trees = git(&w.target, &["worktree", "list"]);
    assert_eq!(w.restore(&snap, Some(&w.target)), Err("unavailable"));
    assert_eq!(git(&w.target, &["for-each-ref"]), refs);
    assert_eq!(git(&w.target, &["worktree", "list"]), trees);
    assert!(!w.path("restored").exists());
}

fn write_bundle_for_test(w: &World, tip: &str) {
    let bundle = w.path("bundle");
    let _ = fs::remove_file(&bundle);
    git(&w.source, &["update-ref", SNAPSHOT_REF, tip]);
    git(
        &w.source,
        &[
            "bundle",
            "create",
            "-q",
            bundle.to_str().unwrap(),
            SNAPSHOT_REF,
            "^origin/main",
        ],
    );
}

#[test]
fn accepts_old_mistakes_in_history() {
    let w = World::new();
    let s = w.path("old");
    fs::create_dir(&s).unwrap();
    git(&s, &["init", "-q", "-b", "main"]);
    let blob = git_in(&s, &["hash-object", "-w", "--stdin"], b"x");
    let sub = raw_tree(&s, &[("100644", b"f", blob)]);
    let tree = raw_tree(&s, &[("040000", b"d", sub)]);
    let body =
        format!("tree {tree}\nauthor A <a@b.c> 0 +51800\ncommitter A <a@b.c> 0 +0000\n\nold\n");
    let head = git_in(
        &s,
        &[
            "hash-object",
            "-t",
            "commit",
            "-w",
            "--literally",
            "--stdin",
        ],
        body.as_bytes(),
    );
    git(&s, &["reset", "-q", "--hard", &head]);
    let snap = w
        .snap_with(&s, WorkspaceKind::Git, &KnownCommits::None)
        .unwrap();
    let dest = w.restore(&snap, None).unwrap();
    assert_eq!(git(&dest, &["rev-parse", "HEAD"]), head);
}

#[test]
fn the_description_is_closed_json() {
    let w = World::new();
    let snap = w.snap().unwrap();
    let mut value = serde_json::to_value(&snap).unwrap();
    assert_eq!(value["kind"], "git");
    assert!(value.get("skippedMore").is_none());
    assert_eq!(
        serde_json::from_value::<WorkspaceSnapshot>(value.clone()).unwrap(),
        snap
    );
    value["path"] = "/x".into();
    assert!(serde_json::from_value::<WorkspaceSnapshot>(value).is_err());
}
