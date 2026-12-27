//! "Open in editor" and "Show in file manager" for the desktop app on the same computer
//! (`editor-<pid>.sock`, `apps/bosund/src/editor.ts`).
//!
//! The socket exists only in the user's private `BOSUN_HOME`. Requests are plain HTTP/1.1: `GET /identity` proves
//! which daemon answers, `POST /open` starts a program from a fixed list by argv, never through a shell.

use serde_json::Value;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::process::Command;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::worktree_cleanup;
use crate::config::user_home;
use crate::local_relay::{
    bind_private_socket, read_local_peer_credentials, remove_stale_unix_socket, LocalRelayError,
};
use crate::service::{is_executable_file, tool_dirs};

const MAX_REQUEST_BYTES: usize = 16 * 1024;
/// A launcher that rejects the request exits at once. One still running after this counts as opened.
const LAUNCH_WINDOW: Duration = Duration::from_millis(200);
const REVEAL_TIMEOUT: Duration = Duration::from_secs(30);

struct EditorServer {
    directory: PathBuf,
    machine_id: String,
    path: Box<dyn Fn() -> String + Send + Sync>,
    /// Folders with apps, on macOS.
    applications: Vec<PathBuf>,
    revealing: Arc<AtomicBool>,
}

/// Serves `<directory>/editor-<pid>.sock` until shutdown and removes sockets of daemons that crashed.
pub fn serve_editor(
    directory: &Path,
    machine_id: &str,
    mut shutdown: watch::Receiver<bool>,
) -> Result<JoinHandle<()>, LocalRelayError> {
    for entry in fs::read_dir(directory)?.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("editor-") && name.ends_with(".sock") {
            let _ = remove_stale_unix_socket(&entry.path());
        }
    }
    let socket = bind_private_socket(directory, &format!("editor-{}.sock", std::process::id()))?;
    let server = Arc::new(EditorServer {
        directory: directory.to_path_buf(),
        machine_id: machine_id.to_owned(),
        path: Box::new(search_path),
        applications: vec!["/Applications".into(), user_home().join("Applications")],
        revealing: Arc::default(),
    });
    Ok(tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = async { shutdown.wait_for(|stop| *stop).await.is_ok() } => break,
                accepted = socket.listener.accept() => match accepted {
                    Ok((stream, _)) if read_local_peer_credentials(&stream).is_ok() => {
                        let server = Arc::clone(&server);
                        tokio::spawn(async move {
                            let _ = tokio::time::timeout(Duration::from_secs(10), server.answer(stream)).await;
                        });
                    }
                    Ok(_) => {}
                    Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                },
            }
        }
        socket.remove();
    }))
}

struct Request {
    method: String,
    target: String,
    body: Vec<u8>,
}

async fn read_request(stream: &mut UnixStream) -> io::Result<Option<Request>> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        let header_end = bytes.windows(4).position(|w| w == b"\r\n\r\n");
        if let Some(end) = header_end {
            let head = String::from_utf8_lossy(&bytes[..end]).into_owned();
            let mut lines = head.split("\r\n");
            let mut first = lines.next().unwrap_or_default().split(' ');
            let (Some(method), Some(target)) = (first.next(), first.next()) else {
                return Ok(None);
            };
            let length = lines
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .map_or(Some(0), |(_, value)| value.trim().parse::<usize>().ok());
            let Some(length) = length.filter(|n| *n <= MAX_REQUEST_BYTES) else {
                return Ok(None);
            };
            if bytes.len() >= end + 4 + length {
                return Ok(Some(Request {
                    method: method.to_owned(),
                    target: target.to_owned(),
                    body: bytes[end + 4..end + 4 + length].to_vec(),
                }));
            }
        }
        if bytes.len() > 2 * MAX_REQUEST_BYTES {
            return Ok(None);
        }
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk[..n]);
    }
}

impl EditorServer {
    async fn answer(&self, mut stream: UnixStream) -> io::Result<()> {
        let status = match read_request(&mut stream).await? {
            Some(request) => self.handle(&request).await,
            None => 400,
        };
        let reason = match status {
            204 => "No Content",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            405 => "Method Not Allowed",
            429 => "Too Many Requests",
            _ => "Unprocessable Content",
        };
        let length = if status == 204 { "" } else { "Content-Length: 0\r\n" };
        stream
            .write_all(format!("HTTP/1.1 {status} {reason}\r\n{length}Connection: close\r\n\r\n").as_bytes())
            .await?;
        stream.shutdown().await
    }

    async fn handle(&self, request: &Request) -> u16 {
        let (path, query) = request.target.split_once('?').unwrap_or((&request.target, ""));
        if request.method == "GET" && path == "/identity" {
            let mut query = query.split('&').filter_map(|pair| pair.split_once('='));
            let ours = query.all(|(key, value)| match key {
                "machineId" => value == self.machine_id,
                // The Rust daemon replaces a placeholder id, so no older id can still be right.
                "legacyMachineId" => false,
                _ => true,
            });
            return if ours && request.target.contains("machineId=") { 204 } else { 403 };
        }
        if request.method != "POST" || path != "/open" {
            return 405;
        }
        let body: Value = serde_json::from_slice(&request.body).unwrap_or_default();
        if body["machineId"] != self.machine_id.as_str() {
            return 403;
        }
        self.open(&body).await
    }

    async fn open(&self, body: &Value) -> u16 {
        let absolute = |key: &str| {
            body[key].as_str().filter(|p| !p.contains('\0')).map(Path::new).filter(|p| p.is_absolute())
        };
        let line = match body.get("line") {
            None => None,
            Some(line) => match line.as_u64().filter(|n| *n >= 1) {
                Some(line) => Some(line),
                None => return 400,
            },
        };
        let (Some(root), Some(path)) = (absolute("root"), absolute("path")) else {
            return 400;
        };
        let (Ok(real_root), Ok(real_path)) = (fs::canonicalize(root), fs::canonicalize(path)) else {
            return 404;
        };
        if !real_root.is_dir() || !real_path.starts_with(&real_root) {
            return 404;
        }
        let editor = body["editor"].as_str().unwrap_or_default();
        if editor == "reveal" {
            return self.reveal(&real_root, &real_path).await;
        }
        let destination = if editor == "xcode" && path == root { xcode_project(&real_root) } else { real_path };
        let (Some(destination), custom) = (
            destination.to_str(),
            (editor == "custom").then(|| configured_command(&self.directory)).flatten(),
        ) else {
            return 422;
        };
        let program = discover_editor(editor, &(self.path)(), &self.applications);
        let Some(mut argv) = editor_argv(editor, destination, line, program.as_deref(), custom.as_ref()) else {
            return 422;
        };
        // An editor that is open in a worktree keeps it. Its launcher must stay for that as long as the window does.
        let worktree = worktree_cleanup::containing(&self.directory, &real_root);
        if editor != "custom" && worktree.as_ref().is_some_and(|(_, whole)| *whole) {
            argv.insert(1, "--wait".to_owned());
        }
        let Ok(mut child) = launch(&argv, &real_root) else { return 422 };
        let lease = worktree.and_then(|(id, _)| {
            let pid = child.id()?;
            worktree_cleanup::editor_opened(&self.directory, &id, pid).ok()?;
            Some((id, pid))
        });
        let close = move |directory: &Path| {
            if let Some((id, pid)) = lease {
                worktree_cleanup::editor_closed(directory, &id, pid);
            }
        };
        match tokio::time::timeout(LAUNCH_WINDOW, child.wait()).await {
            Ok(result) => {
                close(&self.directory);
                if result.is_ok_and(|status| status.success()) { 204 } else { 422 }
            }
            Err(_) => {
                let directory = self.directory.clone();
                tokio::spawn(async move {
                    let _ = child.wait().await;
                    close(&directory);
                });
                204
            }
        }
    }

    /// Shows a folder in the file manager. Only a directory: a file is never handed to the system opener.
    async fn reveal(&self, root: &Path, path: &Path) -> u16 {
        if !path.is_dir() {
            return 404;
        }
        let Some(argv) = file_manager(&(self.path)()).and_then(|program| reveal_argv(env::consts::OS, path, &program)) else {
            return 422;
        };
        // One launcher at a time, so a caller cannot stack windows.
        if self.revealing.swap(true, Ordering::SeqCst) {
            return 429;
        }
        let Ok(mut child) = launch(&argv, root) else {
            self.revealing.store(false, Ordering::SeqCst);
            return 422;
        };
        match tokio::time::timeout(LAUNCH_WINDOW, child.wait()).await {
            Ok(result) => {
                self.revealing.store(false, Ordering::SeqCst);
                if result.is_ok_and(|status| status.success()) { 204 } else { 422 }
            }
            Err(_) => {
                let revealing = Arc::clone(&self.revealing);
                tokio::spawn(async move {
                    if tokio::time::timeout(REVEAL_TIMEOUT, child.wait()).await.is_err() {
                        let _ = child.kill().await;
                    }
                    revealing.store(false, Ordering::SeqCst);
                });
                204
            }
        }
    }
}

fn launch(argv: &[String], cwd: &Path) -> io::Result<tokio::process::Child> {
    let environment: HashMap<String, String> = crate::runtimes::scrubbed_base_env();
    Command::new(&argv[0])
        .args(&argv[1..])
        .current_dir(cwd)
        .env_clear()
        .envs(environment)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
}

fn search_path() -> String {
    crate::login_path::current_path().and_then(|path| path.into_string().ok()).unwrap_or_default()
}

fn find_program(name: &str, path: &str) -> Option<String> {
    env::split_paths(path)
        .chain(tool_dirs(&user_home()).into_iter().map(PathBuf::from))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|file| is_executable_file(file))
        .map(|file| file.to_string_lossy().into_owned())
}

fn discover_editor(editor: &str, path: &str, applications: &[PathBuf]) -> Option<String> {
    let (commands, bundle): (&[&str], &str) = match editor {
        "vscode" => (&["code"], "Visual Studio Code.app/Contents/Resources/app/bin/code"),
        "cursor" => (&["cursor"], "Cursor.app/Contents/Resources/app/bin/cursor"),
        "zed" => (&["zed", "zeditor"], "Zed.app/Contents/MacOS/cli"),
        "xcode" => (&[], "Xcode.app/Contents/Developer/usr/bin/xed"),
        _ => return None,
    };
    if cfg!(target_os = "macos") {
        if let Some(found) = applications.iter().map(|folder| folder.join(bundle)).find(|file| is_executable_file(file)) {
            return Some(found.to_string_lossy().into_owned());
        }
    }
    commands.iter().find_map(|name| find_program(name, path))
}

fn file_manager(path: &str) -> Option<String> {
    if cfg!(target_os = "macos") {
        return Some("/usr/bin/open".to_owned());
    }
    find_program("xdg-open", path)
}

/// `open -R` selects the folder and never starts an `.app`; `xdg-open` rejects `--`, and the path is absolute.
fn reveal_argv(os: &str, path: &Path, program: &str) -> Option<Vec<String>> {
    let path = path.to_str()?;
    match os {
        "macos" => Some(vec![program.into(), "-R".into(), "--".into(), path.into()]),
        "linux" => Some(vec![program.into(), path.into()]),
        _ => None,
    }
}

/// `BOSUN_HOME/editor-command.json`, the user's own argv for the "custom" editor.
fn configured_command(directory: &Path) -> Option<Value> {
    let path = directory.join("editor-command.json");
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_REQUEST_BYTES as u64 {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn editor_argv(
    editor: &str,
    path: &str,
    line: Option<u64>,
    program: Option<&str>,
    custom: Option<&Value>,
) -> Option<Vec<String>> {
    if editor == "custom" {
        let argv: Vec<&str> = custom?.as_array()?.iter().map(Value::as_str).collect::<Option<_>>()?;
        let (executable, args) = argv.split_first()?;
        let separator = args.iter().position(|arg| *arg == "--")?;
        if argv.len() > 64
            || argv.iter().any(|arg| arg.contains('\0'))
            || !Path::new(executable).is_absolute()
            || executable.contains(['{', '}'])
            || args[..separator].iter().any(|arg| arg.contains("{path}"))
            || !args[separator + 1..].iter().any(|arg| arg.contains("{path}"))
        {
            return None;
        }
        let line = line.unwrap_or(1).to_string();
        return Some(
            std::iter::once((*executable).to_owned())
                .chain(args.iter().map(|arg| fill_placeholders(arg, path, &line)))
                .collect(),
        );
    }
    let program = program?.to_owned();
    let args = match (editor, line) {
        // Code's goto parser reads any numeric colon segment, including one that is part of the path.
        ("vscode" | "cursor", Some(line)) if !path.split(':').skip(1).any(is_js_number) => {
            vec!["--goto".into(), "--".into(), format!("{path}:{line}:1")]
        }
        ("vscode" | "cursor", _) | ("xcode", None) | ("zed", None) => vec!["--".into(), path.into()],
        ("zed", Some(line)) => vec!["--".into(), format!("{path}:{line}:1")],
        ("xcode", Some(line)) => vec!["--line".into(), line.to_string(), "--".into(), path.into()],
        _ => return None,
    };
    Some(std::iter::once(program).chain(args).collect())
}

/// One pass, so a path that contains `{line}` stays as it is.
fn fill_placeholders(arg: &str, path: &str, line: &str) -> String {
    let mut out = String::new();
    let mut rest = arg;
    while let Some(at) = rest.find('{') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let (value, skip) = if rest.starts_with("{path}") {
            (path, 6)
        } else if rest.starts_with("{line}") {
            (line, 6)
        } else {
            ("{", 1)
        };
        out.push_str(value);
        rest = &rest[skip..];
    }
    out + rest
}

fn is_js_number(segment: &str) -> bool {
    segment.trim().is_empty() || segment.trim().parse::<f64>().is_ok()
}

fn xcode_project(root: &Path) -> PathBuf {
    let entries: Vec<PathBuf> =
        fs::read_dir(root).map(|dir| dir.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    for extension in ["xcworkspace", "xcodeproj"] {
        let matches: Vec<&PathBuf> =
            entries.iter().filter(|p| p.extension().is_some_and(|e| e == extension) && p.is_dir()).collect();
        if let Some(own) = matches.iter().find(|p| p.file_stem() == root.file_name()) {
            return (**own).clone();
        }
        if let [only] = matches[..] {
            return only.clone();
        }
    }
    let package = root.join("Package.swift");
    if package.is_file() { package } else { root.to_path_buf() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use tempfile::{tempdir, TempDir};

    struct Fixture {
        /// Removes the directory when the test ends.
        _base: TempDir,
        #[cfg(target_os = "linux")]
        project: PathBuf,
        log: PathBuf,
        server: EditorServer,
    }

    fn fixture(launcher: &str, script: &str) -> Fixture {
        let base = tempdir().unwrap();
        let root = fs::canonicalize(base.path()).unwrap();
        let (project, bin, log) = (root.join("project"), root.join("bin"), root.join("argv.txt"));
        fs::create_dir_all(project.join("src")).unwrap();
        fs::create_dir_all(root.join("elsewhere")).unwrap();
        fs::write(project.join("README.md"), "x").unwrap();
        symlink(root.join("elsewhere"), project.join("escape")).unwrap();
        fs::create_dir(&bin).unwrap();
        let program = bin.join(launcher);
        crate::test_program::write(&program, format!("#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\" >> '{}'; done\n{script}\n", log.display())).unwrap();
        let server = EditorServer {
            directory: root,
            machine_id: "dev_me".into(),
            path: Box::new(move || bin.to_string_lossy().into_owned()),
            // Never an editor that is installed on this machine.
            applications: Vec::new(),
            revealing: Arc::default(),
        };
        Fixture {
            _base: base,
            #[cfg(target_os = "linux")]
            project,
            log,
            server,
        }
    }

    impl Fixture {
        async fn open(&self, editor: &str, root: &Path, path: &Path) -> u16 {
            self.server.open(&json!({ "editor": editor, "root": root, "path": path })).await
        }

        /// The arguments of all starts so far, once there are `count`: the program may still be writing them.
        async fn argv(&self, count: usize) -> Vec<String> {
            for _ in 0..500 {
                let text = fs::read_to_string(&self.log).unwrap_or_default();
                if text.ends_with('\n') && text.lines().count() >= count {
                    return text.lines().map(str::to_owned).collect();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("the program did not write {count} arguments");
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn reveals_folders_inside_the_project_and_nothing_else() {
        let f = fixture("xdg-open", "");
        assert_eq!(f.open("reveal", &f.project, &f.project.join("src")).await, 204);
        for refused in ["README.md", "escape", "nope", ".."] {
            assert_eq!(f.open("reveal", &f.project, &f.project.join(refused)).await, 404, "{refused}");
        }
        assert_eq!(f.open("reveal", &f.project, Path::new("relative")).await, 400);
        assert_eq!(f.argv(1).await, [f.project.join("src").to_str().unwrap()]);

        let link = f.server.directory.join("link");
        symlink(&f.project, &link).unwrap();
        assert_eq!(f.open("reveal", &link, &link).await, 204);
        assert_eq!(f.argv(2).await[1], f.project.to_str().unwrap());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_launcher_that_fails_is_reported_and_only_one_runs_at_a_time() {
        let failing = fixture("xdg-open", "exit 3");
        assert_eq!(failing.open("reveal", &failing.project, &failing.project).await, 422);
        assert_eq!(failing.open("reveal", &failing.project, &failing.project).await, 422);

        let slow = fixture("xdg-open", "sleep 1");
        assert_eq!(slow.open("reveal", &slow.project, &slow.project).await, 204);
        assert_eq!(slow.open("reveal", &slow.project, &slow.project).await, 429);
        tokio::time::sleep(Duration::from_millis(1_300)).await;
        assert_eq!(slow.open("reveal", &slow.project, &slow.project).await, 204);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn opens_a_line_in_an_installed_editor_and_refuses_unknown_ones() {
        let f = fixture("code", "");
        let file = f.project.join("README.md");
        let body = json!({ "editor": "vscode", "root": f.project, "path": file, "line": 7 });
        assert_eq!(f.server.open(&body).await, 204);
        assert_eq!(f.argv(3).await, ["--goto", "--", &format!("{}:7:1", file.display())]);
        assert_eq!(f.open("emacs", &f.project, &file).await, 422);
        assert_eq!(f.server.open(&json!({ "editor": "vscode", "root": f.project, "path": file, "line": 0 })).await, 400);
    }

    #[tokio::test]
    async fn an_editor_in_a_worktree_stays_and_keeps_it() {
        let f = fixture("code", "sleep 1");
        let thread = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let worktree = f.server.directory.join("worktrees").join(thread);
        fs::create_dir_all(worktree.join("src")).unwrap();
        assert_eq!(f.open("vscode", &worktree, &worktree).await, 204);
        assert_eq!(f.argv(3).await, ["--wait", "--", worktree.to_str().unwrap()]);
        let leases = || fs::read_to_string(f.server.directory.join(format!("worktree-cleanup/{thread}.json"))).unwrap();
        assert!(!leases().contains("\"editors\": []"), "{}", leases());
        while !leases().contains("\"editors\": []") {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[test]
    fn argv_follows_each_editors_own_syntax() {
        let argv = |editor, path, line| editor_argv(editor, path, line, Some("/e"), None).unwrap();
        assert_eq!(argv("cursor", "/a:3", Some(2)), ["/e", "--", "/a:3"]);
        assert_eq!(argv("zed", "/a", Some(2)), ["/e", "--", "/a:2:1"]);
        assert_eq!(argv("xcode", "/a", Some(2)), ["/e", "--line", "2", "--", "/a"]);
        assert_eq!(reveal_argv("macos", Path::new("/a b"), "/usr/bin/open").unwrap(), ["/usr/bin/open", "-R", "--", "/a b"]);

        let custom = |value: Value| editor_argv("custom", "/p/{line}", Some(4), None, Some(&value));
        assert_eq!(
            custom(json!(["/bin/ed", "+{line}", "--", "{path}"])).unwrap(),
            ["/bin/ed", "+4", "--", "/p/{line}"]
        );
        assert_eq!(custom(json!(["ed", "--", "{path}"])), None);
        assert_eq!(custom(json!(["/bin/ed", "{path}"])), None);
        assert_eq!(custom(json!(["/bin/ed", "--", "x"])), None);
    }

    #[tokio::test]
    async fn the_socket_proves_its_machine_and_goes_away_on_shutdown() {
        let base = tempdir().unwrap();
        let home = base.path().join("home");
        fs::create_dir(&home).unwrap();
        fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
        let stale = home.join("editor-1.sock");
        drop(std::os::unix::net::UnixListener::bind(&stale).unwrap());
        fs::set_permissions(&stale, fs::Permissions::from_mode(0o600)).unwrap();
        let (stop, stopped) = watch::channel(false);
        let task = serve_editor(&home, "dev_me", stopped).unwrap();
        assert!(!stale.exists());
        let socket = home.join(format!("editor-{}.sock", std::process::id()));
        let status = |request: String| {
            let socket = socket.clone();
            async move {
                let mut stream = UnixStream::connect(socket).await.unwrap();
                stream.write_all(request.as_bytes()).await.unwrap();
                let mut reply = String::new();
                stream.read_to_string(&mut reply).await.unwrap();
                reply.split(' ').nth(1).unwrap().parse::<u16>().unwrap()
            }
        };
        assert_eq!(status("GET /identity?machineId=dev_me HTTP/1.1\r\n\r\n".into()).await, 204);
        assert_eq!(status("GET /identity?machineId=dev_other HTTP/1.1\r\n\r\n".into()).await, 403);
        assert_eq!(status("GET /identity HTTP/1.1\r\n\r\n".into()).await, 403);
        assert_eq!(status("GET /open HTTP/1.1\r\n\r\n".into()).await, 405);
        let body = r#"{"machineId":"dev_other"}"#;
        assert_eq!(status(format!("POST /open HTTP/1.1\r\nContent-Length: {}\r\n\r\n{body}", body.len())).await, 403);
        stop.send(true).unwrap();
        task.await.unwrap();
        assert!(!socket.exists());
    }
}
