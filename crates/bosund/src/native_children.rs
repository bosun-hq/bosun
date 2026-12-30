//! The read-only thread that shows the transcript of a native Codex subagent, matching `nativeChild`
//! in `apps/bosund/src/bosund.ts`. The card in the parent links to it.

use chrono::Utc;
use serde_json::{json, Value};
use std::sync::{Arc, Weak};
use tracing::warn;

use crate::crypto::{b64u, genesis_hash, random_bytes, thread_id_of};
use crate::engine::{late_tools::Finish, EngineShared, ThreadRuntimeState};
use crate::identity_ext::{build_thread_grant, commit_thread_key};
use crate::protocol::{PermissionMode, RecordBody, RuntimeId};
use crate::thread_ops::{build_thread_genesis_record, ThreadGenesisInput, ThreadParent};

/// Writes what the subagents of one thread do. It outlives the turn that started them.
pub struct NativeChildren {
    shared: Weak<EngineShared>,
    parent: String,
}

impl NativeChildren {
    pub(crate) fn new(shared: &Arc<EngineShared>, parent: &str) -> Self {
        Self { shared: Arc::downgrade(shared), parent: parent.to_owned() }
    }

    /// The saved card of a subagent that an earlier process started.
    pub(crate) fn card(&self, item: &str) -> Option<RecordBody> {
        let saved = self.shared.upgrade()?.events.latest_record_of_item(&self.parent, item).ok()??;
        serde_json::from_str::<RecordBody>(&saved).ok().filter(|body| body.kind == "subagent")
    }

    /// Updates a card when no turn of the parent is running.
    pub(crate) fn update_card(&self, item: &str, status: &str, data: Value, native: Option<Value>) {
        let (Some(shared), Some(before)) = (self.shared.upgrade(), self.card(item)) else { return };
        let _ = shared.emit_thread_record(&self.parent, &RecordBody {
            ts: Utc::now().timestamp_millis(), status: status.to_owned(), data, native, ..before
        });
    }

    /// The thread for the transcript of `child`. `linked` is the one its card names already.
    pub(crate) fn open(&self, child: &str, linked: Option<&str>, model: Option<&str>) -> Option<String> {
        let shared = self.shared.upgrade()?;
        if let Some(thread) = linked {
            let threads = shared.threads.lock().unwrap();
            let header = threads.get(thread)?.last_header.as_ref()?;
            let own = is_native_child(header) && header.native.as_ref()?["thread"] == child
                && header.data["parent"]["thread"] == self.parent.as_str();
            return own.then(|| thread.to_owned());
        }
        let parent = shared.threads.lock().unwrap().get(&self.parent).cloned()?;
        // The folder of a scratch thread belongs to that thread alone.
        let project = parent.project_id.clone()?;
        create(&shared, &self.parent, parent, project, child, model)
            .inspect_err(|err| warn!(thread = %self.parent, error = %err, "a subagent has no thread of its own"))
            .ok()
    }

    pub(crate) fn record(&self, thread: &str, body: &RecordBody) {
        if let Some(shared) = self.shared.upgrade() {
            let _ = shared.emit_thread_record(thread, body);
        }
    }

    /// Tool calls that outlive their turn: see `engine::late_tools`.
    pub(crate) fn expect_tool(&self, call: &str) -> bool {
        self.shared.upgrade().is_some_and(|shared| shared.late_tools.expect(&shared, &self.parent, call))
    }

    pub(crate) fn finish_tool(&self, call: &str, finish: Finish) {
        if let Some(shared) = self.shared.upgrade() {
            let images = crate::tool_images::extract_tool_images(&finish.output, None).0;
            let row = shared.late_tools.finish(&shared, &self.parent, call, finish);
            if let Some(row) = row.filter(|_| !images.is_empty()) {
                let thread = self.parent.clone();
                tokio::spawn(async move { crate::engine::add_pictures(&shared, &thread, &row, &images).await });
            }
        }
    }

    pub(crate) fn close_tools(&self, call: Option<&str>) {
        if let Some(shared) = self.shared.upgrade() {
            shared.late_tools.close(&shared, &self.parent, call);
        }
    }

    /// A notice that belongs to no run.
    pub(crate) fn warn(&self, code: &str, text: &str) {
        self.record(&self.parent, &RecordBody {
            item: crate::runtimes::new_interaction_id("ntc"), kind: "notice".to_owned(), run: None,
            ts: Utc::now().timestamp_millis(), status: "completed".to_owned(),
            data: json!({ "level": "warning", "code": code, "text": text }), native: None,
        });
    }

    pub(crate) fn delta(&self, thread: &str, item: &str, text: &str) {
        let Some(shared) = self.shared.upgrade() else { return };
        let Value::Object(extra) = json!({ "item": item, "part": "text", "text": text }) else { return };
        shared.emit_thread_frame(thread, "delta", extra);
    }
}

fn create(
    shared: &EngineShared,
    parent_thread: &str,
    parent: ThreadRuntimeState,
    project: String,
    child: &str,
    model: Option<&str>,
) -> Result<String, String> {
    let account = shared.current_account_id();
    let nonce = b64u(&random_bytes::<16>());
    let thread = thread_id_of(&account, &shared.identity.device, &nonce).map_err(|err| err.to_string())?;
    let key = random_bytes::<32>();
    let list = shared.terminal_device_list.lock().unwrap().clone();
    if list.head().is_some() {
        let committed = commit_thread_key(&account, &thread, &nonce, "k1", key, 0, &shared.identity)
            .map_err(|err| err.to_string())?;
        let grants = build_thread_grant(&committed, &list, &shared.identity).map_err(|err| err.to_string())?;
        // The relay must have the key before the first record.
        shared.keep_thread_grants(parent.route, &grants);
        for grant in &grants {
            shared.send_raw_envelope_on(parent.route, grant.to_string());
        }
    }
    let mut genesis = build_thread_genesis_record(&ThreadGenesisInput {
        writer: shared.identity.device.clone(),
        machine: shared.identity.device.clone(),
        runtime: RuntimeId::Codex,
        mode: PermissionMode::ReadOnly,
        project: Some((project, Some(parent.cwd.to_string_lossy().into_owned()))),
        profile: None,
        model: model.map(str::to_owned),
        effort: None,
        fast: None,
        workspace: None,
        title: None,
        forked_from: None,
        parent: Some(ThreadParent { thread: parent_thread.to_owned(), task: None, attempt: None }),
        created_at: Utc::now().timestamp_millis(),
    });
    genesis.native = Some(json!({ "provider": "codex", "thread": child }));
    shared.permissions.set_thread_mode(&thread, PermissionMode::ReadOnly);
    shared.threads.lock().unwrap().insert(thread.clone(), ThreadRuntimeState {
        runtime: RuntimeId::Codex,
        mode: PermissionMode::ReadOnly,
        model: model.map(str::to_owned),
        effort: None,
        fast: None,
        profile: None,
        task_id: None,
        parent_thread: Some(parent_thread.to_owned()),
        nonce: Some(nonce),
        runtime_epoch: 0,
        last_header: Some(genesis.clone()),
        active_run: None,
        key_id: "k1".to_owned(),
        thread_key: key,
        epoch: 0,
        seq: 0,
        last_hash: genesis_hash(),
        frame_counter: 0,
        has_workspace_record: false,
        hydrated_clean_at: None,
        ..parent
    });
    if let Err(err) = shared.emit_thread_record(&thread, &genesis) {
        shared.threads.lock().unwrap().remove(&thread);
        return Err(err);
    }
    Ok(thread)
}

/// Whether this is the header of a subagent's transcript. Nobody can write in such a thread.
pub(crate) fn is_native_child(header: &RecordBody) -> bool {
    let native = header.native.as_ref().unwrap_or(&Value::Null);
    let parent = &header.data["parent"];
    native["provider"] == "codex" && native["thread"].is_string() && header.data["mode"] == "read_only"
        && parent["thread"].is_string() && parent["task"].is_null()
}

/// Refuses every command for a transcript, except its deletion.
pub(crate) fn refusal(shared: &EngineShared, op: &str, body: &Value) -> Option<&'static str> {
    if op == "thread_delete" {
        return None;
    }
    let threads = shared.threads.lock().unwrap();
    let header = threads.get(body["thread"].as_str()?)?.last_header.as_ref()?;
    is_native_child(header).then_some("read_only_thread")
}
