use super::*;
use crate::crypto::{account_from_entropy, b64u, create_device, from_b64u, open_command, DeviceRole};
use crate::identity_ext::{build_add_entry, build_genesis_entry, join_request, parse_command_envelope};
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command as Program};

const SERVER: &str = "BOSUN_TEST_PORT_SERVER";
const THREAD: &str = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER: &str = "thr_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const SCRATCH: &str = "thr_cccccccccccccccccccccccccc";

/// Not a test: the server that an agent's shell starts. It echoes, and closes its listener once the named file exists.
#[test]
#[ignore]
fn fixture_server() {
    let Some(close) = std::env::var_os(SERVER) else { return };
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    println!("\npid {}\nport {}", std::process::id(), listener.local_addr().unwrap().port());
    let mut listener = Some(listener);
    loop {
        match listener.as_ref().map(|listener| listener.accept()) {
            Some(Ok((mut socket, _))) => {
                socket.set_nonblocking(false).unwrap();
                std::thread::spawn(move || {
                    let mut buffer = [0; 4096];
                    while let Ok(read @ 1..) = socket.read(&mut buffer) {
                        socket.write_all(&buffer[..read]).unwrap();
                    }
                    let _ = socket.write_all(b"final bytes");
                });
            }
            Some(Err(err)) => assert_eq!(err.kind(), ErrorKind::WouldBlock),
            None => {}
        }
        if listener.is_some() && Path::new(&close).exists() {
            listener = None;
            println!("\nclosed");
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

struct Fixture {
    root: Child,
    out: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    server: libc::pid_t,
    port: u16,
    launch: Launch,
    dir: tempfile::TempDir,
}

impl Fixture {
    /// An agent whose child listens, in a process group of its own when `isolated`.
    async fn start(isolated: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let script = format!("{}\"$0\" --exact ports::tests::fixture_server --ignored --nocapture & wait", if isolated { "set -m; " } else { "" });
        let mut root = Program::new("bash")
            .args(["-c", &script])
            .arg(std::env::current_exe().unwrap())
            .env(SERVER, dir.path().join("close"))
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .unwrap();
        let launch = capture_launch(root.id().unwrap(), THREAD).unwrap();
        let out = BufReader::new(root.stdout.take().unwrap()).lines();
        let mut fixture = Self { root, out, server: 0, port: 0, launch, dir };
        fixture.server = fixture.line("pid ").await.parse().unwrap();
        fixture.port = fixture.line("port ").await.parse().unwrap();
        fixture
    }

    async fn line(&mut self, start: &str) -> String {
        loop {
            let line = self.out.next_line().await.unwrap().unwrap();
            if let Some(rest) = line.strip_prefix(start) {
                return rest.to_owned();
            }
        }
    }

    fn listener(&self) -> Listener {
        let found = system::discover(std::slice::from_ref(&self.launch)).unwrap();
        found[THREAD].iter().find(|row| row.port == self.port).unwrap().clone()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // SAFETY: neither can be reused: the root is not reaped, and it is the server's parent.
        unsafe {
            libc::kill(self.server, libc::SIGKILL);
            libc::killpg(self.launch.pid as libc::pid_t, libc::SIGKILL);
        }
    }
}

struct TestHost {
    offset: AtomicI64,
    launches: Mutex<Vec<Launch>>,
    sent: mpsc::UnboundedSender<(Route, Value)>,
}

impl Host for Arc<TestHost> {
    fn now(&self) -> i64 {
        chrono::Utc::now().timestamp_millis() + self.offset.load(Ordering::SeqCst)
    }
    fn target(&self, thread: &str) -> Target {
        match thread {
            SCRATCH => Target::Scratch,
            THREAD | OTHER => Target::Thread(thread.into()),
            _ => Target::Unknown,
        }
    }
    fn launches(&self) -> Vec<Launch> {
        self.launches.lock().unwrap().clone()
    }
    fn closing(&self, _: &str) -> bool {
        false
    }
    fn send(&self, route: Route, _: &str, text: &str) -> bool {
        self.sent.send((route, serde_json::from_str(text).unwrap())).is_ok()
    }
}

struct Setup {
    host: Arc<TestHost>,
    ports: Arc<Ports<Arc<TestHost>>>,
    list: Arc<Mutex<DeviceList>>,
    machine: DeviceIdentity,
    client: DeviceIdentity,
    observer: DeviceIdentity,
    sent: mpsc::UnboundedReceiver<(Route, Value)>,
    /// Messages that no test has asked for yet.
    waiting: Vec<(Route, String, Value)>,
}

impl Setup {
    fn new(launch: &Launch) -> Self {
        let account = account_from_entropy(&[0x42u8; 16], None).unwrap();
        let (client, observer) = (create_device(DeviceRole::Client), create_device(DeviceRole::Client));
        let machine = create_device(DeviceRole::Machine);
        let mut list = DeviceList::new(&account.account).unwrap();
        list.append(&build_genesis_entry(&account, &join_request(&client, &account.account), 1).unwrap()).unwrap();
        for (at, device) in [(2, &machine), (3, &observer)] {
            let entry = build_add_entry(&list, &client.device, &client.sign_seed, &join_request(device, &account.account), at);
            list.append(&entry.unwrap()).unwrap();
        }
        let list = Arc::new(Mutex::new(list));
        let (sender, sent) = mpsc::unbounded_channel();
        let host = Arc::new(TestHost { offset: AtomicI64::new(0), launches: Mutex::new(vec![launch.clone()]), sent: sender });
        let ports = Ports::new(Arc::clone(&host), machine.clone(), Arc::clone(&list));
        Self { host, ports, list, machine, client, observer, sent, waiting: Vec::new() }
    }

    fn soon(&self) -> i64 {
        self.host.now() + 4_000
    }

    fn send_as(&self, from: &DeviceIdentity, id: &str, mut body: Value, route: Route) {
        let list = self.list.lock().unwrap();
        body["ckpt"] = serde_json::to_value(list.checkpoint().unwrap()).unwrap();
        let to = list.require_active(&self.machine.device, None).unwrap();
        let cmd = crate::crypto::build_command(from, &self.machine.device, &to.box_pub, id, &body, None, None).unwrap();
        drop(list);
        self.ports.receive(&json!({ "v": 0, "t": "device_direct", "cmd": cmd }), route);
    }

    async fn take(&mut self, wanted: impl Fn(&Value) -> bool) -> (Route, Value) {
        let end = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(index) = self.waiting.iter().position(|(_, _, body)| wanted(body)) {
                let (route, _, body) = self.waiting.remove(index);
                return (route, body);
            }
            let (route, raw) = tokio::time::timeout_at(end, self.sent.recv()).await.expect("no such message").unwrap();
            let cmd = parse_command_envelope(&raw["cmd"]).unwrap();
            let me = if cmd.to == self.client.device { &self.client } else { &self.observer };
            let body = open_command(&cmd, &self.machine.sign_public, me).unwrap();
            self.waiting.push((route, cmd.id, body));
        }
    }

    async fn ask_as(&mut self, from: &DeviceIdentity, body: Value, route: Route) -> Value {
        let id = format!("tun_{}", port_handle());
        self.send_as(from, &id, body, route);
        let (over, reply) = self.take(|body| body["replyTo"] == id.as_str()).await;
        assert_eq!(over, route);
        reply
    }

    async fn ask(&mut self, body: Value) -> Value {
        let client = self.client.clone();
        self.ask_as(&client, body, Route::Relay).await
    }

    async fn listed(&mut self) -> (String, u64) {
        let reply = self.ask(json!({ "op": "ports_list", "thread": THREAD })).await;
        let row = &reply["listeners"][0];
        (row["listener"].as_str().unwrap_or_else(|| panic!("no listener in {reply}")).to_owned(), row["port"].as_u64().unwrap())
    }

    fn on(&self, op: &str, listener: &str) -> Value {
        json!({ "op": op, "thread": THREAD, "listener": listener, "expiresAt": self.soon() })
    }

    async fn frame(&mut self, stream: &str, kind: &str) -> Value {
        self.take(|body| body["op"] == "port_stream" && body["stream"] == stream && body["kind"] == kind).await.1
    }

    fn quiet(&mut self) -> bool {
        self.waiting.is_empty() && self.sent.try_recv().is_err()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_listener_belongs_to_one_client_and_thread_and_streams_with_credit() {
    let fixture = Fixture::start(false).await;
    let mut t = Setup::new(&fixture.launch);
    t.ports.refresh().await;
    let (listener, port) = t.listed().await;
    assert_eq!(port, u64::from(fixture.port));
    let other = t.ask(json!({ "op": "ports_list", "thread": OTHER })).await;
    assert_eq!(other["listeners"], json!([]));

    let open = t.on("port_open", &listener);
    let observer = t.observer.clone();
    let mut elsewhere = open.clone();
    elsewhere["thread"] = json!(OTHER);
    assert_eq!(t.ask(elsewhere).await["error"], "denied");
    assert_eq!(t.ask_as(&observer, open.clone(), Route::Relay).await["error"], "denied");
    let stop = t.on("port_stop", &listener);
    assert_eq!(t.ask_as(&observer, stop.clone(), Route::Relay).await["error"], "denied");
    // The server shares the agent's process group.
    assert_eq!(t.ask(stop).await["error"], "unavailable");
    let mut late = open.clone();
    late["expiresAt"] = json!(t.host.now() + 60_000);
    assert_eq!(t.ask(late).await["error"], "stale");
    let client = t.client.clone();
    let mut arbitrary = open.clone();
    arbitrary["host"] = json!("127.0.0.1");
    t.send_as(&client, &format!("tun_{}", port_handle()), arbitrary, Route::Relay);
    assert!(t.quiet());

    let id = format!("tun_{}", port_handle());
    for _ in 0..2 {
        t.send_as(&client, &id, open.clone(), Route::Relay);
    }
    let accepted = t.take(|body| body["replyTo"] == id.as_str()).await.1;
    t.send_as(&client, &id, open.clone(), Route::Relay);
    assert!(t.quiet());
    let stream = accepted["stream"]["id"].as_str().unwrap().to_owned();
    assert!(t.ports.has_tunnel(THREAD));
    let send = |t: &Setup, seq: u64, more: Value| {
        let mut body = json!({ "op": "port_stream", "thread": THREAD, "listener": listener, "stream": stream, "seq": seq });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        t.send_as(&t.client, &format!("tun_{}", port_handle()), body, Route::Relay);
    };
    let bytes = |frame: &Value| from_b64u(frame["data"].as_str().unwrap()).unwrap();
    send(&t, 0, json!({ "kind": "data", "data": b64u(b"first") }));
    assert_eq!(t.frame(&stream, "ack").await["ack"], 0);
    let echo = t.frame(&stream, "data").await;
    assert_eq!(bytes(&echo), b"first");
    send(&t, 1, json!({ "kind": "data", "data": b64u(b"second") }));
    assert_eq!(t.frame(&stream, "ack").await["ack"], 1);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(t.quiet());
    t.ports.refresh().await;
    send(&t, 2, json!({ "kind": "ack", "ack": echo["seq"] }));
    let second = t.frame(&stream, "data").await;
    assert_eq!(bytes(&second), b"second");
    send(&t, 3, json!({ "kind": "ack", "ack": second["seq"] }));
    send(&t, 4, json!({ "kind": "fin" }));
    let last = t.frame(&stream, "data").await;
    assert_eq!(bytes(&last), b"final bytes");
    send(&t, 5, json!({ "kind": "ack", "ack": last["seq"] }));
    t.frame(&stream, "fin").await;

    // A new connection of the client needs a new offer.
    let open = t.on("port_open", &listener);
    assert!(t.ask(open.clone()).await["stream"].is_object());
    t.ports.connection_changed(Some(&client.device), Route::Relay);
    assert!(!t.ports.has_tunnel(THREAD));
    assert_eq!(t.ask(open).await["error"], "denied");
    let (fresh, _) = t.listed().await;
    assert_ne!(fresh, listener);
    // So does another run of the agent.
    t.host.launches.lock().unwrap().clear();
    t.ports.refresh().await;
    t.host.launches.lock().unwrap().push(fixture.launch.clone());
    let open = t.on("port_open", &fresh);
    assert_eq!(t.ask(open).await["error"], "denied");
    t.ports.refresh().await;
    let (renewed, _) = t.listed().await;
    t.host.offset.store(11_000, Ordering::SeqCst);
    let open = t.on("port_open", &renewed);
    assert_eq!(t.ask(open).await["error"], "denied");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_preview_is_a_lease_of_one_client() {
    let fixture = Fixture::start(false).await;
    let mut t = Setup::new(&fixture.launch);
    let (client, observer) = (t.client.clone(), t.observer.clone());
    t.ports.refresh().await;
    let (listener, _) = t.listed().await;
    let mut scratch = t.on("port_preview_start", &listener);
    scratch["thread"] = json!(SCRATCH);
    assert_eq!(t.ask(scratch).await["error"], "unavailable");
    let start = t.on("port_preview_start", &listener);
    let started = t.ask(start.clone()).await["preview"].clone();
    assert_eq!((&started["listener"], &started["hostFamily"]), (&json!(listener), &json!("ipv4")));
    assert!(t.ports.has_preview(THREAD) && !t.ports.has_tunnel(THREAD));
    assert_eq!(t.ask(start).await["error"], "busy");

    // The lease outlives the offer.
    t.host.offset.store(11_000, Ordering::SeqCst);
    let on = |t: &Setup, op: &str, preview: &Value| json!({ "op": op, "thread": THREAD, "preview": preview, "expiresAt": t.soon() });
    let connect = on(&t, "port_preview_connect", &started["id"]);
    assert_eq!(t.ask_as(&observer, connect.clone(), Route::Relay).await["error"], "denied");
    assert_eq!(t.ask_as(&client, connect.clone(), Route::Private).await["error"], "denied");
    let mut streams = Vec::new();
    for _ in 0..2 {
        let stream = t.ask(connect.clone()).await["stream"].clone();
        assert_eq!((&stream["listener"], &stream["expiresAt"]), (&json!(listener), &started["expiresAt"]));
        streams.push(stream["id"].as_str().unwrap().to_owned());
    }
    assert_eq!(t.ask(connect.clone()).await["error"], "busy");
    let close = on(&t, "port_preview_close", &started["id"]);
    assert_eq!(t.ask(close.clone()).await["closed"], true);
    for stream in streams {
        t.frame(&stream, "close").await;
    }
    assert_eq!(t.ask(close).await["closed"], true);
    assert!(!t.ports.has_preview(THREAD) && !t.ports.has_tunnel(THREAD));
    assert_eq!(t.ask(connect).await["error"], "stale");

    // A signed start over another connection moves the client there and ends what it had.
    let (listener, _) = t.listed().await;
    let start = t.on("port_preview_start", &listener);
    let before = t.ask(start).await["preview"]["id"].clone();
    let direct = t.ask_as(&client, json!({ "op": "ports_list", "thread": THREAD }), Route::Private).await;
    assert!(t.ports.has_preview(THREAD));
    let start = t.on("port_preview_start", direct["listeners"][0]["listener"].as_str().unwrap());
    let moved = t.ask_as(&client, start, Route::Private).await["preview"]["id"].clone();
    let old = on(&t, "port_preview_connect", &before);
    assert_eq!(t.ask(old).await["error"], "denied");
    let connect = on(&t, "port_preview_connect", &moved);
    assert!(t.ask_as(&client, connect.clone(), Route::Private).await["stream"].is_object());

    // The scan ends a lease whose agent is gone.
    t.host.launches.lock().unwrap().clear();
    t.ports.refresh().await;
    assert!(!t.ports.has_tunnel(THREAD) && !t.ports.has_preview(THREAD));
    assert_eq!(t.ask_as(&client, connect, Route::Private).await["error"], "stale");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_removed_client_loses_its_tunnel() {
    let fixture = Fixture::start(false).await;
    let mut t = Setup::new(&fixture.launch);
    t.ports.refresh().await;
    let (listener, _) = t.listed().await;
    let open = t.on("port_open", &listener);
    assert!(t.ask(open).await["stream"].is_object());
    let mut without = DeviceList::new(t.list.lock().unwrap().account()).unwrap();
    std::mem::swap(&mut without, &mut t.list.lock().unwrap());
    t.ports.refresh().await;
    assert!(!t.ports.has_tunnel(THREAD));
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_ends_an_isolated_group_and_nothing_else() {
    let mut fixture = Fixture::start(true).await;
    let listener = fixture.listener();
    assert!(!system::stop_group(&listener, || false, |target| system::verify(target, None)));
    let checks = std::cell::Cell::new(0);
    let close = fixture.dir.path().join("close");
    // The listener closes after its group was pinned.
    let stopped = system::stop_group(&listener, || true, |target| {
        checks.set(checks.get() + 1);
        if checks.get() == 2 {
            std::fs::write(&close, "").unwrap();
            while system::verify(target, None) {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        system::verify(target, None)
    });
    assert!(!stopped && checks.get() == 2);
    fixture.line("closed").await;
    assert!(fixture.root.try_wait().unwrap().is_none());

    let mut fixture = Fixture::start(true).await;
    let mut t = Setup::new(&fixture.launch);
    t.ports.refresh().await;
    let (handle, _) = t.listed().await;
    let stop = t.on("port_stop", &handle);
    assert_eq!(t.ask(stop).await["stopped"], true);
    assert!(tokio::time::timeout(Duration::from_secs(5), fixture.root.wait()).await.is_ok());
}
