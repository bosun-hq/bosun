//! Threads whose runtime is a script: the real adapter, and the records it leaves.

use super::*;
use crate::runtimes::{AdapterFuture, RuntimeAdapter, TurnResult};

/// The real adapter, started with the script instead of an installed CLI.
pub(super) struct Scripted<A> {
    pub inner: A,
    pub script: PathBuf,
}

impl<A: RuntimeAdapter> RuntimeAdapter for Scripted<A> {
    fn runtime_id(&self) -> RuntimeId {
        self.inner.runtime_id()
    }
    fn is_alive<'a>(&'a self) -> AdapterFuture<'a, bool> {
        self.inner.is_alive()
    }
    fn native_session_id<'a>(&'a self) -> AdapterFuture<'a, Option<String>> {
        self.inner.native_session_id()
    }
    fn set_interaction_ctx(&self, ctx: RuntimeInteractionCtx) {
        self.inner.set_interaction_ctx(ctx);
    }
    fn set_session_extras(&self, mut extras: RuntimeSessionExtras) {
        // Claude's own files stay in the fixture too.
        let state = self.script.with_file_name("claude-state").to_string_lossy().into_owned();
        extras.extra_env.entry("CLAUDE_CONFIG_DIR".to_owned()).or_insert(state);
        if self.runtime_id() == RuntimeId::Agy {
            extras.extra_env.entry("HOME".to_owned()).or_insert(self.script.with_file_name("agy-home").to_string_lossy().into_owned());
        }
        self.inner.set_session_extras(extras);
    }
    fn update_mode(&self, mode: PermissionMode) {
        self.inner.update_mode(mode);
    }
    fn set_attachments(&self, paths: Vec<PathBuf>) {
        self.inner.set_attachments(paths);
    }
    fn set_native_children(&self, children: Arc<crate::native_children::NativeChildren>) {
        self.inner.set_native_children(children);
    }
    fn set_billing_gate(&self, gate: Arc<crate::runtimes::billing::BillingGate>) {
        self.inner.set_billing_gate(gate);
    }
    fn can_steer(&self) -> bool {
        self.inner.can_steer()
    }
    fn steer<'a>(
        &'a self,
        item: &'a str,
        text: String,
        attachments: Vec<PathBuf>,
    ) -> AdapterFuture<'a, Result<(), AdapterError>> {
        self.inner.steer(item, text, attachments)
    }
    fn goes_on<'a>(&'a self, config: &'a RuntimeSessionConfig) -> AdapterFuture<'a, bool> {
        Box::pin(async move {
            let config = RuntimeSessionConfig { binary_override: Some(self.script.clone()), ..config.clone() };
            self.inner.goes_on(&config).await
        })
    }
    fn release<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        self.inner.release()
    }
    fn start_or_resume<'a>(
        &'a self,
        mut config: RuntimeSessionConfig,
    ) -> AdapterFuture<'a, Result<String, AdapterError>> {
        config.binary_override = Some(self.script.clone());
        self.inner.start_or_resume(config)
    }
    fn send_turn<'a>(
        &'a self,
        req: TurnRequest,
        events_tx: Option<mpsc::UnboundedSender<TurnEvent>>,
    ) -> AdapterFuture<'a, Result<TurnResult, AdapterError>> {
        self.inner.send_turn(req, events_tx)
    }
    fn interrupt<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        self.inner.interrupt()
    }
    fn shutdown<'a>(&'a self) -> AdapterFuture<'a, Result<(), AdapterError>> {
        self.inner.shutdown()
    }
}

pub(super) struct Fixture {
    pub tmp: tempfile::TempDir,
    pub daemon: RunningDaemon,
    pub client: InProcessRelayClient,
    pub bundle: crate::identity_ext::LocalIdentityBundle,
    pub thread: String,
    pub sent: usize,
}

impl Fixture {
    /// Starts a daemon and a thread. `adapter` gives the threads of this runtime their adapter.
    pub async fn start<A: RuntimeAdapter + 'static>(
        runtime: &str, mode: &str, script: impl FnOnce(&Path) -> String, adapter: fn() -> A,
    ) -> Self {
        let tmp = tempdir().unwrap();
        let path = tmp.path().join("stub");
        crate::test_program::write(&path, script(tmp.path())).unwrap();
        let daemon = Self::scripted_daemon(tmp.path(), adapter).await;
        let (mut client, bundle, list) = bootstrap_and_auth_client(&daemon).await;
        let desc = ThreadDescriptor::new(&bundle.account, &daemon.identity.device).unwrap();
        let created = call_client_cmd(&mut client, &bundle, &daemon, "cmd_create", json!({
            "op": "thread_create", "thread": desc.thread, "nonce": desc.nonce, "project": null,
            "runtime": runtime, "mode": mode, "ckpt": list.checkpoint().unwrap(),
        })).await;
        assert_eq!(created["outcome"], "accepted", "{created}");
        Self { tmp, daemon, client, bundle, thread: desc.thread, sent: 0 }
    }

    pub async fn scripted_daemon<A: RuntimeAdapter + 'static>(tmp: &Path, adapter: fn() -> A) -> RunningDaemon {
        let daemon = start_test_daemon(tmp).await;
        let script = tmp.join("stub");
        *daemon.shared.test_adapter_factory.lock().unwrap() =
            Some(Arc::new(move |_, _| Arc::new(Scripted { inner: adapter(), script: script.clone() })));
        daemon
    }

    pub async fn command(&mut self, body: Value) -> Value {
        self.sent += 1;
        let id = format!("cmd_{}", self.sent);
        call_client_cmd(&mut self.client, &self.bundle, &self.daemon, &id, body).await
    }

    pub async fn send(&mut self, text: &str) {
        let thread = self.thread.clone();
        let reply = self.command(json!({ "op": "send", "thread": thread, "text": text, "delivery": "new" })).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
    }

    pub fn records(&self) -> Vec<RecordBody> {
        self.daemon.events.read_records(&self.thread, 0, 0, 1024).unwrap().iter()
            .map(|row| serde_json::from_str(&row.payload_json).unwrap())
            .collect()
    }

    pub fn of_kind(&self, kind: &str) -> Vec<RecordBody> {
        self.records().into_iter().filter(|r| r.kind == kind).collect()
    }

    pub async fn wait<T>(&self, mut ready: impl FnMut(&Self) -> Option<T>) -> T {
        for _ in 0..2_000 {
            if let Some(found) = ready(self) {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("timed out; records: {:#?}", self.records());
    }

    /// Waits for `count` runs to end, and returns the last one.
    pub async fn ended(&self, count: usize) -> RecordBody {
        self.wait(|f| {
            let runs: Vec<_> = f.of_kind("run").into_iter().filter(|r| r.status != "running").collect();
            (runs.len() >= count).then(|| runs.last().unwrap().clone())
        }).await
    }
}
