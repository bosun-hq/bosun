//! Real local Unix domain socket (`local-relay.sock`) integration tests proving:
//! 1. Mac/Linux `LocalOnly` direct mode connects securely over verified `0600` same-UID
//!    `local-relay.sock`, persists isolated `LocalModeDevice` credentials BEFORE `local_bootstrap`,
//!    executes signed encrypted Wake/Cron CRUD + refresh against an authoritative daemon store,
//!    never pollutes SQLCipher outbox on read-only `wake_list` / `quota_refresh` / `runtime_refresh`,
//!    and authoritatively reads back persisted Wake jobs across full client engine restart!
//! 2. Structured runtime quota windows (`limits`, `quotaGroups`, `nativeUsage`, `usage.accounts`)
//!    and legacy scalar fallback pass verbatim through `ClientEngine` without inventing fake
//!    `five_hour` windows or `resetAt` timestamps, and `RefreshUsage` / `RefreshRuntimes`
//!    dispatch real signed commands.

#![cfg(unix)]

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::bosun_crypto::{b64u, ed25519_verify, genesis_hash, random_bytes, seal_blob, sha256, thread_id_of};
use bosun_client_core::bosun_protocol::{
    WorkspaceMode, CommandEnvelope, DeviceIdentity, DeviceList, DeviceRole, PermissionMode, RelayAuthChallenge,
    RelayAuthMode, RecordBody, RuntimeId, build_command, build_discovery, build_record, build_thread_grant, commit_thread_key,
    create_device, join_request,
    open_command, open_grant, relay_auth_digest,
};
use bosun_client_core::{
    ActionOutcome, AuthState, ClientAction, ClientEngine, ConnectionState, EngineError,
    EncryptedFileCredentialStore, LiveEngineConfig, LocalStore, ScheduleWakeInput, WakeJobView,
    CreateThreadRequest,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;

struct TempDirGuard(PathBuf);
impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = PathBuf::from("/tmp").join(format!(
            "{prefix}_{}_{}",
            std::process::id(),
            b64u(&random_bytes::<4>())
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        Self(dir)
    }
}
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct MockLocalDaemonState {
    daemon: DeviceIdentity,
    account: Option<String>,
    dev_entries: Vec<Value>,
    grants: Vec<Value>,
    device_list: Option<DeviceList>,
    account_key: Option<[u8; 32]>,
    wake_jobs: HashMap<String, WakeJobView>,
    next_wake_num: u64,
    received_ops: Vec<String>,
    sign_in: Option<Value>,
    disc_seq: u64,
    claude_remaining: f64,
    cleanup_after: String,
    /// The agents turned off, and how often that changed.
    disabled: Vec<String>,
    runtime_revision: u64,
    /// Threads begin with this picture, which only the daemon has.
    picture: Option<Vec<u8>>,
}

impl MockLocalDaemonState {
    fn new() -> Self {
        Self {
            daemon: create_device(DeviceRole::Machine),
            account: None,
            dev_entries: Vec::new(),
            grants: Vec::new(),
            device_list: None,
            account_key: None,
            wake_jobs: HashMap::new(),
            next_wake_num: 1,
            received_ops: Vec::new(),
            sign_in: None,
            disc_seq: 1,
            claude_remaining: 0.42,
            cleanup_after: "2h".into(),
            disabled: Vec::new(),
            runtime_revision: 1,
            picture: None,
        }
    }

    fn build_disc_envelope(&mut self) -> Value {
        let account = self.account.as_ref().expect("bootstrapped");
        let acct_key = self.account_key.expect("account key granted");
        let now = 1_765_000_000_000i64;
        let reset_5h = now + 3 * 3_600_000;
        let reset_7d = now + 5 * 86_400_000;
        let seq = self.disc_seq;
        self.disc_seq += 1;
        let inv = json!({
            "name": "Local MacBook Pro",
            "os": "macOS",
            "at": now,
            "attachmentRead": true,
            "workspaceCleanup": { "after": self.cleanup_after, "bytes": 0 },
            "machineSettings": {
                "runtimePreferences": { "revision": self.runtime_revision, "disabled": self.disabled },
                "usageConsent": { "decided": true, "allowedRuntimes": ["claude", "codex", "agy"], "revision": 4 }
            },
            "runtimes": [
                {
                    "id": "claude",
                    "installed": true,
                    "login": "logged_in",
                    "healthy": true,
                    "version": "2.1.15",
                    "limits": [
                        {
                            "window": "five_hour",
                            "remaining": self.claude_remaining,
                            "resetAt": reset_5h,
                            "observedAt": now - 5_000,
                            "limited": false
                        },
                        {
                            "window": "seven_day",
                            "remaining": 0.78,
                            "resetAt": reset_7d,
                            "observedAt": now - 5_000,
                            "limited": false
                        }
                    ],
                    "models": [{ "id": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6", "default": true }]
                },
                {
                    "id": "agy",
                    "installed": true,
                    "login": "logged_in",
                    "healthy": true,
                    "version": "1.5.0",
                    "turnUsage": [{ "thread": "", "day": "2026-01-01", "at": now, "input": 3, "output": 4, "cached": 0 }],
                    "quotaGroups": [
                        {
                            "key": "gemini",
                            "label": "Gemini 模型",
                            "windows": [{
                                "window": "five_hour",
                                "remaining": 0.65,
                                "resetAt": reset_5h,
                                "observedAt": now - 2_000,
                                "limited": false
                            }]
                        }
                    ],
                    "models": [{ "id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro", "default": true }]
                },
                {
                    "id": "codex",
                    "installed": true,
                    "login": "logged_in",
                    "healthy": true,
                    "version": "0.31.0",
                    "limits": [{
                        "window": "unknown",
                        "remaining": 0.71,
                        "resetAt": null,
                        "observedAt": now - 8_000,
                        "limited": false
                    }],
                    "models": [{ "id": "gpt-5.3-codex", "label": "GPT-5.3 Codex", "default": true }]
                }
            ],
            "usage": {
                "accounts": [
                    {
                        "runtime": "claude",
                        "email": "local@bosun.test",
                        "windows": [
                            { "window": "five_hour", "remaining": self.claude_remaining, "resetAt": reset_5h, "limited": false }
                        ]
                    }
                ]
            },
            "projects": [
                { "id": "prj_local", "name": "bosun", "path": "/Users/demo/bosun", "branch": "main" }
            ]
        });
        let env = build_discovery(account, &self.daemon, seq, "k1", &acct_key, &inv, None)
            .expect("build discovery");
        serde_json::to_value(env).unwrap()
    }
}

/// The key of a new thread, its header and a drawing. The account has no storage that could have its file.
fn thread_with_picture(state: &MockLocalDaemonState, create: &Value, picture: &[u8]) -> Vec<Value> {
    let (account, thread, nonce) = (state.account.as_ref().unwrap(), create["thread"].as_str().unwrap(), create["nonce"].as_str().unwrap());
    let key = commit_thread_key(account, thread, nonce, "k1", random_bytes::<32>(), 0, &state.daemon).unwrap();
    let mut messages = build_thread_grant(&key, state.device_list.as_ref().unwrap(), &state.daemon).unwrap();
    let (reference, _) = seal_blob(picture).unwrap();
    let drawing = json!({ "server": "codex", "name": "imageGeneration", "attachments": [{
        "id": "att_1", "name": "a.png", "mime": "image/png", "size": reference.size, "blob": reference.blob, "fileKey": reference.file_key,
    }] });
    let mut previous = genesis_hash();
    for (seq, item, kind, data) in [(1, "itm_thread", "thread", json!({ "mode": "auto_edit", "runtime": "claude", "title": "T" })), (2, "itm_draw", "tool_call", drawing)] {
        let body = RecordBody { item: item.into(), kind: kind.into(), run: None, ts: 1_765_000_000_000, status: "completed".into(), data, native: None };
        let (record, hash) = build_record(thread, 0, seq, &previous, &body, "k1", &key.secret, &state.daemon, None).unwrap();
        previous = hash;
        messages.push(serde_json::to_value(record).unwrap());
    }
    messages
}

async fn write_line(w: &mut tokio::net::unix::OwnedWriteHalf, val: &Value) {
    let mut line = serde_json::to_string(val).unwrap();
    line.push('\n');
    let _ = w.write_all(line.as_bytes()).await;
    let _ = w.flush().await;
}

fn spawn_mock_local_relay(
    socket_path: PathBuf,
    shared: Arc<Mutex<MockLocalDaemonState>>,
) -> tokio::task::JoinHandle<()> {
    let listener = UnixListener::bind(&socket_path).expect("bind local-relay.sock");
    std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))
        .expect("chmod 0600 local-relay.sock");
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&shared);
            tokio::spawn(async move {
                let (r, mut w) = stream.into_split();
                let mut reader = BufReader::new(r);
                let mut line = String::new();
                let mut pending_challenge: Option<(String, String, RelayAuthChallenge)> = None;
                let mut authed_client: Option<String> = None;

                loop {
                    line.clear();
                    let Ok(n) = reader.read_line(&mut line).await else {
                        break;
                    };
                    if n == 0 {
                        break;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                        break;
                    };
                    let t = msg.get("t").and_then(Value::as_str).unwrap_or("");
                    match t {
                        "local_status" => {
                            let resp = {
                                let guard = st.lock().unwrap();
                                let req_acc = msg.get("account").and_then(Value::as_str);
                                let mut resp = json!({
                                    "v": 0,
                                    "t": "local_status_result",
                                    "device": guard.daemon.device,
                                    "account": guard.account,
                                    "localMode": guard.account.is_some(),
                                });
                                if guard.account.is_none()
                                    && let Some(acc) = req_acc
                                {
                                    resp["joinRequest"] =
                                        serde_json::to_value(join_request(&guard.daemon, acc)).unwrap();
                                }
                                resp
                            };
                            write_line(&mut w, &resp).await;
                        }
                        "local_bootstrap" => {
                            let resp = {
                                let mut guard = st.lock().unwrap();
                                if guard.account.is_some() {
                                    json!({ "v": 0, "t": "error", "code": "already_paired" })
                                } else {
                                    let account = msg["account"].as_str().unwrap().to_owned();
                                    let entries = msg["entries"].as_array().unwrap().clone();
                                    let grants = msg["grants"].as_array().unwrap().clone();
                                    let list = DeviceList::verify(&account, &entries, None)
                                        .expect("local_bootstrap entries must cryptographically verify");
                                    list.require_active(&guard.daemon.device, Some(DeviceRole::Machine))
                                        .expect("daemon must be active in bootstrapped device list");
                                    let daemon_grant = grants
                                        .iter()
                                        .find(|g| g.get("to").and_then(Value::as_str) == Some(guard.daemon.device.as_str()))
                                        .expect("daemon grant required");
                                    let opened = open_grant(daemon_grant, &list, &guard.daemon)
                                        .expect("daemon must open its account key grant");
                                    guard.account = Some(account.clone());
                                    guard.dev_entries = entries;
                                    guard.grants = grants;
                                    guard.device_list = Some(list);
                                    guard.account_key = Some(opened.secret);
                                    let daemon_dev = guard.daemon.device.clone();
                                    json!({
                                        "v": 0,
                                        "t": "local_bootstrap_ok",
                                        "account": account,
                                        "device": daemon_dev,
                                    })
                                }
                            };
                            write_line(&mut w, &resp).await;
                        }
                        "hello" => {
                            let acc = msg["account"].as_str().unwrap_or("").to_owned();
                            let dev = msg["device"].as_str().unwrap_or("").to_owned();
                            let ch = RelayAuthChallenge {
                                nonce: b64u(&random_bytes::<32>()),
                                relay: "ws://127.0.0.1".into(),
                                at: 1_765_000_000_000,
                            };
                            let wire = json!({
                                "v": 0,
                                "t": "challenge",
                                "nonce": ch.nonce,
                                "relay": ch.relay,
                                "at": ch.at,
                            });
                            pending_challenge = Some((acc, dev, ch));
                            write_line(&mut w, &wire).await;
                        }
                        "auth" => {
                            let Some((acc, dev, ch)) = pending_challenge.take() else {
                                break;
                            };
                            let sig = msg["sig"].as_str().unwrap_or("");
                            let sig_bytes = bosun_client_core::bosun_crypto::from_b64u_fixed::<64>(sig)
                                .expect("valid b64u sig");
                            let (ok, daemon_dev) = {
                                let guard = st.lock().unwrap();
                                let verified = guard
                                    .device_list
                                    .as_ref()
                                    .and_then(|l| l.require_active(&dev, None).ok())
                                    .is_some_and(|info| {
                                        let digest = relay_auth_digest(&acc, &dev, &ch, RelayAuthMode::Device).unwrap();
                                        ed25519_verify(&info.sign, &digest, &sig_bytes)
                                    });
                                (verified, guard.daemon.device.clone())
                            };
                            if !ok {
                                write_line(&mut w, &json!({ "v": 0, "t": "error", "code": "unauthorized" })).await;
                                break;
                            }
                            authed_client = Some(dev.clone());
                            write_line(
                                &mut w,
                                &json!({
                                    "v": 0,
                                    "t": "welcome",
                                    "device": dev,
                                    "online": [dev, daemon_dev],
                                    "metaResume": true,
                                }),
                            )
                            .await;
                        }
                        "devs" => {
                            let (acc, entries) = {
                                let guard = st.lock().unwrap();
                                (guard.account.clone().unwrap_or_default(), guard.dev_entries.clone())
                            };
                            let count = entries.len() as u64;
                            for entry in entries {
                                write_line(&mut w, &entry).await;
                            }
                            write_line(
                                &mut w,
                                &json!({ "v": 0, "t": "devs_end", "account": acc, "after": 0, "count": count, "next": count, "more": false }),
                            )
                            .await;
                        }
                        "grants" => {
                            let grants = {
                                let guard = st.lock().unwrap();
                                let me = authed_client.as_deref().unwrap_or("");
                                guard
                                    .grants
                                    .iter()
                                    .filter(|g| g.get("to").and_then(Value::as_str) == Some(me))
                                    .cloned()
                                    .collect::<Vec<_>>()
                            };
                            let count = grants.len() as u64;
                            for g in grants {
                                write_line(&mut w, &g).await;
                            }
                            write_line(
                                &mut w,
                                &json!({ "v": 0, "t": "grants_end", "count": count, "next": count, "more": false }),
                            )
                            .await;
                        }
                        "discs" => {
                            let (acc, disc) = {
                                let mut guard = st.lock().unwrap();
                                let a = guard.account.clone().unwrap_or_default();
                                let d = guard.build_disc_envelope();
                                (a, d)
                            };
                            write_line(&mut w, &disc).await;
                            write_line(
                                &mut w,
                                &json!({ "v": 0, "t": "discs_end", "account": acc, "count": 1, "next": "", "more": false }),
                            )
                            .await;
                        }
                        "cmd" => {
                            let env: CommandEnvelope = serde_json::from_value(msg).unwrap();
                            write_line(&mut w, &json!({ "v": 0, "t": "queued", "id": env.id, "ok": true })).await;
                            let (frames, reply_env, maybe_disc, later) = {
                                let mut guard = st.lock().unwrap();
                                let list = guard.device_list.as_ref().unwrap();
                                let sender = list
                                    .require_active(&env.from, Some(DeviceRole::Client))
                                    .expect("sender must be active client in verified DeviceList")
                                    .clone();
                                let body: Value = open_command(&env, &sender.sign, &guard.daemon)
                                    .expect("daemon verifies and decrypts client command");
                                let op = body["op"].as_str().unwrap_or("").to_owned();
                                guard.received_ops.push(op.clone());
                                if op == "runtime_sign_in" {
                                    guard.sign_in = Some(body.clone());
                                }
                                let account_id = guard.account.clone().unwrap();
                                let machine_id = guard.daemon.device.clone();
                                let mut extra_disc: Option<Value> = None;
                                let mut frames: Vec<Value> = Vec::new();

                                let result_body = match op.as_str() {
                                    "wake_list" => {
                                        let jobs: Vec<WakeJobView> =
                                            guard.wake_jobs.values().cloned().collect();
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": "accepted",
                                            "reason": "applied",
                                            "jobs": jobs,
                                        })
                                    }
                                    "wake_schedule" => {
                                        let id = format!("wake_srv_{}", guard.next_wake_num);
                                        guard.next_wake_num += 1;
                                        let now = 1_765_000_000_000i64;
                                        let job = WakeJobView {
                                            id: id.clone(),
                                            account_id,
                                            thread_id: body["thread"].as_str().unwrap().to_owned(),
                                            machine_id,
                                            title: body["title"].as_str().unwrap().to_owned(),
                                            kind: body["kind"].as_str().unwrap().to_owned(),
                                            action: body.get("action").and_then(Value::as_str).map(str::to_owned),
                                            owner_device_id: Some(env.from.clone()),
                                            continuation_prompt: body
                                                .get("continuationPrompt")
                                                .and_then(Value::as_str)
                                                .map(str::to_owned),
                                            state: "scheduled".into(),
                                            timezone: body["timezone"].as_str().unwrap_or("UTC").to_owned(),
                                            cron_expr: body.get("cronExpr").and_then(Value::as_str).map(str::to_owned),
                                            next_run_at_ms: Some(now + 600_000),
                                            interval_ms: body.get("intervalMs").and_then(Value::as_i64),
                                            misfire_policy: "coalesce_once".into(),
                                            retry_count: 0,
                                            max_retries: 3,
                                            min_interval_ms: 60_000,
                                            revision: 1,
                                            idempotency_key: format!("idem_{id}"),
                                            permission_mode: "auto_edit".into(),
                                            project_id: body.get("projectId").and_then(Value::as_str).map(str::to_owned),
                                            last_fired_at_ms: None,
                                            last_error: None,
                                            created_at_ms: now,
                                            updated_at_ms: now,
                                            recent_runs: vec![],
                                        };
                                        guard.wake_jobs.insert(id, job.clone());
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": "accepted",
                                            "reason": "applied",
                                            "job": job,
                                        })
                                    }
                                    "wake_pause" | "wake_resume" | "wake_cancel" => {
                                        let job_id = body["jobId"].as_str().unwrap();
                                        if let Some(job) = guard.wake_jobs.get_mut(job_id) {
                                            job.state = match op.as_str() {
                                                "wake_pause" => "paused".into(),
                                                "wake_resume" => "scheduled".into(),
                                                _ => "cancelled".into(),
                                            };
                                            job.revision += 1;
                                            let snapshot = job.clone();
                                            json!({
                                                "op": "command_result",
                                                "replyTo": env.id,
                                                "outcome": "accepted",
                                                "reason": "applied",
                                                "job": snapshot,
                                            })
                                        } else {
                                            json!({
                                                "op": "command_result",
                                                "replyTo": env.id,
                                                "outcome": "rejected",
                                                "reason": "not_found",
                                            })
                                        }
                                    }
                                    "wake_delete" => {
                                        let job_id = body["jobId"].as_str().unwrap();
                                        let removed = guard.wake_jobs.remove(job_id).is_some();
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": "accepted",
                                            "reason": "applied",
                                            "deleted": removed,
                                        })
                                    }
                                    "quota_refresh" => {
                                        guard.claude_remaining = 0.37;
                                        extra_disc = Some(guard.build_disc_envelope());
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": "accepted",
                                            "reason": "applied",
                                        })
                                    }
                                    "runtime_sign_in" => json!({
                                        "op": "command_result",
                                        "replyTo": env.id,
                                        "outcome": "accepted",
                                        "disposition": "applied",
                                    }),
                                    "machine_usage_consent_set" if body["ifRevision"] == 4 => json!({
                                        "op": "command_result",
                                        "replyTo": env.id,
                                        "outcome": "accepted",
                                        "disposition": "applied",
                                    }),
                                    "workspace_cleanup_settings" => {
                                        guard.cleanup_after = body["after"].as_str().unwrap().into();
                                        extra_disc = Some(guard.build_disc_envelope());
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": "accepted",
                                            "disposition": "applied",
                                        })
                                    }
                                    "machine_runtime_set" if body["ifRevision"] == guard.runtime_revision => {
                                        let runtime = body["runtime"].as_str().unwrap().to_owned();
                                        guard.disabled.retain(|id| *id != runtime);
                                        if body["enabled"] == false {
                                            guard.disabled.push(runtime);
                                        }
                                        guard.runtime_revision += 1;
                                        extra_disc = Some(guard.build_disc_envelope());
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": "accepted",
                                            "disposition": "applied",
                                        })
                                    }
                                    "runtime_refresh" => {
                                        extra_disc = Some(guard.build_disc_envelope());
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": "accepted",
                                            "reason": "applied",
                                        })
                                    }
                                    "thread_create" => {
                                        let expected = thread_id_of(
                                            &account_id,
                                            &machine_id,
                                            body["nonce"].as_str().unwrap(),
                                        )
                                        .unwrap();
                                        let ok = body["thread"] == expected.as_str();
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": if ok { "accepted" } else { "rejected" },
                                            "reason": if ok { "applied" } else { "bad_thread_id" },
                                        })
                                    }
                                    "fs.readAttachment" if body["path"] == "itm_draw/att_1" => {
                                        let bytes = guard.picture.clone().unwrap();
                                        frames.push(json!({ "op": "result_frame", "replyTo": env.id, "seq": 0, "data": b64u(&bytes) }));
                                        json!({
                                            "op": "command_result",
                                            "replyTo": env.id,
                                            "outcome": "accepted",
                                            "disposition": "applied",
                                            "blob": { "format": "blob", "count": 1, "bytes": bytes.len(), "sha256": b64u(&sha256(&bytes)) },
                                            "file": { "truncated": false },
                                        })
                                    }
                                    _ => json!({
                                        "op": "command_result",
                                        "replyTo": env.id,
                                        "outcome": "rejected",
                                        "reason": "unsupported_op",
                                    }),
                                };
                                let later = match (&guard.picture, op.as_str()) {
                                    (Some(picture), "thread_create") => thread_with_picture(&guard, &body, picture),
                                    _ => Vec::new(),
                                };
                                let frames: Vec<Value> = frames
                                    .iter()
                                    .enumerate()
                                    .map(|(seq, frame)| {
                                        let id = format!("frm_{seq}_{}", env.id);
                                        let frame = build_command(&guard.daemon, &env.from, &sender.box_pub, &id, frame, None, None);
                                        serde_json::to_value(frame.unwrap()).unwrap()
                                    })
                                    .collect();
                                let reply = build_command(
                                    &guard.daemon,
                                    &env.from,
                                    &sender.box_pub,
                                    &format!("res_{}", env.id),
                                    &result_body,
                                    None,
                                    None,
                                )
                                .unwrap();
                                (frames, serde_json::to_value(reply).unwrap(), extra_disc, later)
                            };
                            if let Some(disc) = maybe_disc {
                                write_line(&mut w, &disc).await;
                            }
                            for message in frames.iter().chain([&reply_env]).chain(&later) {
                                write_line(&mut w, message).await;
                            }
                        }
                        _ => {}
                    }
                }
            });
        }
    })
}

async fn wait_until<F: Fn() -> bool>(timeout: Duration, cond: F) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if cond() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    cond()
}

#[tokio::test]
async fn before_the_sign_in_a_picture_comes_from_the_daemon_of_this_computer() {
    let tmp = TempDirGuard::new("bosun_local_picture");
    let socket = tmp.0.join("local-relay.sock");
    let picture: Vec<u8> = (0..30_000u32).map(|n| (n % 251) as u8).collect();
    let state = Arc::new(Mutex::new(MockLocalDaemonState { picture: Some(picture.clone()), ..MockLocalDaemonState::new() }));
    let machine = state.lock().unwrap().daemon.device.clone();
    let server = spawn_mock_local_relay(socket.clone(), Arc::clone(&state));
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(tmp.0.join("client-data")),
        credentials: Arc::new(bosun_client_core::MemoryCredentialStore::new()),
        ..LiveEngineConfig::default()
    })
    .unwrap();
    engine.dispatch(ClientAction::ConnectLocalRelay { socket_path: Some(socket) }).await.unwrap();
    assert!(wait_until(Duration::from_secs(3), || engine.state().machines.iter().any(|m| m.id == machine && m.online)).await);
    let created = engine
        .dispatch(ClientAction::CreateThread(CreateThreadRequest {
            machine_id: machine,
            project_id: Some("prj_local".into()),
            workspace_mode: WorkspaceMode::MainDir,
            base: None,
            worktree: None,
            runtime: RuntimeId::Claude,
            model: None,
            permission_mode: PermissionMode::AutoEdit,
            title: None,
            initial_prompt: None,
            effort: None,
            role: None,
            home: None,
            successor: None,
            brief: None,
            ticket: None,
            tickets: vec![],
        }))
        .await;
    let Ok(ActionOutcome::ThreadCreated { thread_id }) = created else { panic!("{created:?}") };
    let drawn = || engine.all_thread_details().get(&thread_id).is_some_and(|detail| detail.timeline.iter().any(|item| item.id() == "itm_draw"));
    assert!(wait_until(Duration::from_secs(3), drawn).await);
    let read = engine
        .dispatch(ClientAction::ReadAttachment { thread_id: thread_id.clone(), item_id: "itm_draw".into(), attachment_id: "att_1".into() })
        .await;
    assert!(matches!(&read, Ok(ActionOutcome::ProjectFile { bytes, .. }) if *bytes == picture), "{read:?}");
    assert_eq!(state.lock().unwrap().received_ops.last().unwrap(), "fs.readAttachment");
    engine.close().await;
    server.abort();
}

#[tokio::test]
async fn local_direct_mode_wake_crud_restart_readback_and_structured_quota_windows() {
    let tmp = TempDirGuard::new("bosun_local_direct_wake");
    let sock_path = tmp.0.join("local-relay.sock");
    let data_dir = tmp.0.join("client-data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let cred_key = tmp.0.join("cred.key");
    std::fs::write(&cred_key, [42u8; 32]).unwrap();

    let daemon_state = Arc::new(Mutex::new(MockLocalDaemonState::new()));
    let daemon_device_id = daemon_state.lock().unwrap().daemon.device.clone();
    let server_handle = spawn_mock_local_relay(sock_path.clone(), Arc::clone(&daemon_state));

    // ---- Process 1: Fresh local direct connect -> bootstrap -> discovery -> Wake CRUD + Quota ----
    let creds1 = Arc::new(
        EncryptedFileCredentialStore::open_with_key_file(&data_dir, &cred_key).unwrap(),
    );
    let engine1 = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(data_dir.clone()),
        credentials: creds1,
        ..LiveEngineConfig::default()
    })
    .unwrap();

    engine1
        .dispatch(ClientAction::ConnectLocalRelay {
            socket_path: Some(sock_path.clone()),
        })
        .await
        .expect("connect local-relay.sock");

    assert!(
        wait_until(Duration::from_secs(3), || {
            let st = engine1.state();
            st.connection_state == ConnectionState::Connected
                && st.machines.iter().any(|m| m.id == daemon_device_id && m.online)
        })
        .await,
        "local direct engine must connect and verify local daemon discovery"
    );

    // Verify Track 3: Real structured quota windows + quotaGroups + usage.accounts + legacy unknown fallback!
    let st1 = engine1.state();
    assert_eq!(st1.auth_state, AuthState::LocalOnly);
    let mac = st1.machines.iter().find(|m| m.id == daemon_device_id).unwrap();
    assert!(mac.is_local);
    assert!(mac.usage.is_some(), "machine usage summary must be preserved");

    let claude_rt = mac.runtimes.iter().find(|r| r.id == RuntimeId::Claude).unwrap();
    assert_eq!(claude_rt.limits.len(), 2);
    assert_eq!(claude_rt.limits[0]["window"], "five_hour");
    assert_eq!(claude_rt.limits[0]["remaining"], 0.42);
    assert!(claude_rt.limits[0]["resetAt"].is_i64());
    assert_eq!(claude_rt.limits[1]["window"], "seven_day");

    let agy_rt = mac.runtimes.iter().find(|r| r.id == RuntimeId::Agy).unwrap();
    assert_eq!(agy_rt.quota_groups.len(), 1);
    assert_eq!(agy_rt.quota_groups[0]["key"], "gemini");

    let codex_rt = mac.runtimes.iter().find(|r| r.id == RuntimeId::Codex).unwrap();
    assert_eq!(codex_rt.limits.len(), 1);
    assert_eq!(codex_rt.limits[0]["window"], "unknown");
    assert!(codex_rt.limits[0]["resetAt"].is_null(), "legacy runtime must NEVER invent resetAt");

    // A new thread is named after the local connection's own account.
    engine1
        .dispatch(ClientAction::CreateThread(CreateThreadRequest {
            machine_id: daemon_device_id.clone(),
            project_id: Some("prj_local".into()),
            workspace_mode: WorkspaceMode::MainDir,
            base: None,
            worktree: None,
            runtime: RuntimeId::Claude,
            model: None,
            permission_mode: PermissionMode::AutoEdit,
            title: None,
            initial_prompt: None,
            effort: None,
            role: None,
            home: None,
            successor: None,
            brief: None,
            ticket: None,
            tickets: vec![],
        }))
        .await
        .expect("the local daemon accepts the thread id");

    // RefreshUsage dispatches real signed `quota_refresh` and updates structured limits from new discovery
    engine1
        .dispatch(ClientAction::RefreshUsage {
            machine_id: Some(daemon_device_id.clone()),
        })
        .await
        .expect("refreshUsage");
    assert!(
        wait_until(Duration::from_secs(2), || {
            engine1
                .state()
                .machines
                .iter()
                .find(|m| m.id == daemon_device_id)
                .and_then(|m| m.runtimes.iter().find(|r| r.id == RuntimeId::Claude))
                .and_then(|r| r.limits.first())
                .and_then(|l| l["remaining"].as_f64())
                .is_some_and(|v| (v - 0.37).abs() < 1e-6)
        })
        .await,
        "quota_refresh must propagate updated real window remaining value"
    );

    // The saved cleanup delay reaches the daemon and the machine view reports what it holds.
    let cleanup = || {
        let st = engine1.state();
        st.machines.iter().find(|m| m.id == daemon_device_id).unwrap().workspace_cleanup.clone()
    };
    assert_eq!(cleanup().as_deref(), Some("2h"));
    engine1
        .dispatch(ClientAction::SetWorkspaceCleanup {
            machine_id: daemon_device_id.clone(),
            after: "6h".into(),
        })
        .await
        .expect("set workspace cleanup");
    assert_eq!(daemon_state.lock().unwrap().cleanup_after, "6h");
    assert_eq!(cleanup().as_deref(), Some("6h"));

    // So does the switch of an agent, with the revision the user saw. An older revision is refused, and only
    // settings can be sent as a setting.
    let claude_on = || {
        let st = engine1.state();
        let machine = st.machines.iter().find(|m| m.id == daemon_device_id).unwrap();
        machine.runtimes.iter().find(|r| r.id == RuntimeId::Claude).unwrap().enabled
    };
    let switch = |enabled| ClientAction::SetRuntimeEnabled {
        machine_id: daemon_device_id.clone(),
        runtime: RuntimeId::Claude,
        enabled,
    };
    engine1.dispatch(switch(false)).await.expect("turn an agent off");
    assert_eq!(daemon_state.lock().unwrap().disabled, ["claude"]);
    assert!(!claude_on());
    engine1.dispatch(switch(true)).await.expect("turn it on again");
    assert!(daemon_state.lock().unwrap().disabled.is_empty());
    assert!(claude_on());
    let change = |command| ClientAction::ChangeMachine { machine_id: daemon_device_id.clone(), command };
    let stale = json!({ "op": "machine_runtime_set", "runtime": "claude", "enabled": false, "ifRevision": 1 });
    assert!(engine1.dispatch(change(stale)).await.is_err());
    let other = json!({ "op": "wake_list" });
    assert!(matches!(engine1.dispatch(change(other)).await, Err(EngineError::InvalidInput(_))));
    assert!(claude_on());

    // Verify Track 2: Real Wake/Cron CRUD over local-relay.sock
    let created1 = match engine1
        .dispatch(ClientAction::ScheduleWake(ScheduleWakeInput {
            thread_id: "thr_local_1".into(),
            machine_id: daemon_device_id.clone(),
            title: "临时提醒（将被删除）".into(),
            kind: "delay".into(),
            action: Some("notify_only".into()),
            continuation_prompt: None,
            timezone: "Asia/Shanghai".into(),
            run_at_ms: None,
            delay_ms: Some(600_000),
            interval_ms: None,
            cron_expr: None,
            misfire_policy: None,
            max_retries: None,
            min_interval_ms: None,
            idempotency_key: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            project_id: Some("prj_local".into()),
        }))
        .await
        .expect("schedule first wake")
    {
        ActionOutcome::WakeJob(job) => job,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(created1.state, "scheduled");

    let paused1 = match engine1
        .dispatch(ClientAction::PauseWake {
            job_id: created1.id.clone(),
        })
        .await
        .expect("pause wake")
    {
        ActionOutcome::WakeJob(job) => job,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(paused1.state, "paused");

    let resumed1 = match engine1
        .dispatch(ClientAction::ResumeWake {
            job_id: created1.id.clone(),
        })
        .await
        .expect("resume wake")
    {
        ActionOutcome::WakeJob(job) => job,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(resumed1.state, "scheduled");

    let cancelled1 = match engine1
        .dispatch(ClientAction::CancelWake {
            job_id: created1.id.clone(),
        })
        .await
        .expect("cancel wake")
    {
        ActionOutcome::WakeJob(job) => job,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(cancelled1.state, "cancelled");

    match engine1
        .dispatch(ClientAction::DeleteWake {
            job_id: created1.id.clone(),
        })
        .await
        .expect("delete wake")
    {
        ActionOutcome::WakeDeleted { deleted, .. } => assert!(deleted),
        other => panic!("unexpected outcome: {other:?}"),
    }
    assert!(engine1.state().wake_jobs.is_empty());

    // Fail closed on unknown job id (never guesses first machine or fakes success)
    assert!(
        engine1
            .dispatch(ClientAction::CancelWake {
                job_id: "wake_nonexistent".into(),
            })
            .await
            .is_err()
    );

    // Schedule a durable Cron job to survive Process 1 -> Process 2 restart!
    let persistent_cron = match engine1
        .dispatch(ClientAction::ScheduleWake(ScheduleWakeInput {
            thread_id: "thr_local_1".into(),
            machine_id: daemon_device_id.clone(),
            title: "工作日早 9 点巡检".into(),
            kind: "cron".into(),
            action: Some("notify_only".into()),
            continuation_prompt: None,
            timezone: "Asia/Shanghai".into(),
            run_at_ms: None,
            delay_ms: None,
            interval_ms: None,
            cron_expr: Some("0 9 * * 1-5".into()),
            misfire_policy: None,
            max_retries: None,
            min_interval_ms: None,
            idempotency_key: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            project_id: Some("prj_local".into()),
        }))
        .await
        .expect("schedule persistent cron")
    {
        ActionOutcome::WakeJob(job) => job,
        other => panic!("unexpected outcome: {other:?}"),
    };

    // Read-only commands (`wake_list`, `quota_refresh`, `runtime_refresh`) must NEVER leave outbox entries!
    engine1
        .dispatch(ClientAction::RefreshWakeJobs { machine_id: None })
        .await
        .expect("manual refreshWakeJobs");
    engine1
        .dispatch(ClientAction::RefreshRuntimes {
            machine_id: daemon_device_id.clone(),
        })
        .await
        .expect("refreshRuntimes");

    engine1.close().await;
    drop(engine1);

    let creds_check =
        EncryptedFileCredentialStore::open_with_key_file(&data_dir, &cred_key).unwrap();
    let store = LocalStore::open(&data_dir, &creds_check).unwrap();
    assert!(
        store.pending_commands(100).unwrap().is_empty(),
        "read-only wake_list / quota_refresh / runtime_refresh must never pollute outbox"
    );
    drop(store);

    // ---- Process 2: Full cold restart -> reconnects with persisted LocalModeDevice credentials and reads back Wake job! ----
    let creds2 = Arc::new(
        EncryptedFileCredentialStore::open_with_key_file(&data_dir, &cred_key).unwrap(),
    );
    let engine2 = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(data_dir.clone()),
        credentials: creds2,
        ..LiveEngineConfig::default()
    })
    .unwrap();
    engine2
        .dispatch(ClientAction::ConnectLocalRelay {
            socket_path: Some(sock_path.clone()),
        })
        .await
        .expect("reconnect local-relay.sock after restart");

    assert!(
        wait_until(Duration::from_secs(3), || {
            engine2
                .state()
                .wake_jobs
                .iter()
                .any(|j| j.id == persistent_cron.id && j.title == "工作日早 9 点巡检")
        })
        .await,
        "restarted local direct desktop client must authoritatively read back persisted daemon Wake jobs"
    );

    // ---- Security invariant: A DIFFERENT fresh credential store MUST fail closed against an already-bootstrapped daemon ----
    let other_dir = tmp.0.join("other-client-data");
    std::fs::create_dir_all(&other_dir).unwrap();
    let other_key = tmp.0.join("other.key");
    std::fs::write(&other_key, [99u8; 32]).unwrap();
    let other_creds = Arc::new(
        EncryptedFileCredentialStore::open_with_key_file(&other_dir, &other_key).unwrap(),
    );
    let unauthorized_engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(other_dir),
        credentials: other_creds,
        ..LiveEngineConfig::default()
    })
    .unwrap();
    let err = unauthorized_engine
        .dispatch(ClientAction::ConnectLocalRelay {
            socket_path: Some(sock_path.clone()),
        })
        .await
        .expect_err("unrecognized client credentials must fail closed against already-bootstrapped daemon");
    assert!(
        err.to_string().contains("越权") || err.to_string().contains("配对") || err.to_string().contains("auth"),
        "unexpected error: {err}"
    );

    // ---- Security invariant: Socket with insecure 0644 permissions must be rejected ----
    std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o644)).unwrap();
    let perm_err = engine2
        .dispatch(ClientAction::ConnectLocalRelay {
            socket_path: Some(sock_path.clone()),
        })
        .await
        .expect_err("non-0600 local-relay.sock must be rejected");
    assert!(!perm_err.to_string().is_empty());

    engine2.disconnect_relay();
    server_handle.abort();
}

fn local_engine(root: &std::path::Path, socket_dir: &std::path::Path) -> ClientEngine {
    let data_dir = root.join("client-data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let cred_key = root.join("cred.key");
    std::fs::write(&cred_key, [42u8; 32]).unwrap();
    ClientEngine::new_live(LiveEngineConfig {
        credentials: Arc::new(
            EncryptedFileCredentialStore::open_with_key_file(&data_dir, &cred_key).unwrap(),
        ),
        data_dir: Some(data_dir),
        local_socket_dir: Some(socket_dir.to_path_buf()),
        local_daemon_home: Some(root.join("daemon-home")),
        bundled_cli_bin: Some(root.join("no-such-bosun")),
        ..LiveEngineConfig::default()
    })
    .unwrap()
}

fn local_machine_code(err: &EngineError) -> &str {
    match err {
        EngineError::LocalMachine { code } => code,
        other => panic!("unexpected error: {other:?}"),
    }
}

#[tokio::test]
async fn local_use_needs_no_account_and_the_next_launch_returns_to_it() {
    let tmp = TempDirGuard::new("bosun_local_use");
    let engine = local_engine(&tmp.0, &tmp.0);
    assert_eq!(engine.state().auth_state, AuthState::SignedOut);
    let missing = engine.dispatch(ClientAction::StartLocalUse).await.unwrap_err();
    assert_eq!(local_machine_code(&missing), "local_cli_missing");
    assert_eq!(engine.state().auth_state, AuthState::SignedOut);

    let daemon = Arc::new(Mutex::new(MockLocalDaemonState::new()));
    let device = daemon.lock().unwrap().daemon.device.clone();
    let server = spawn_mock_local_relay(tmp.0.join("local-relay.sock"), Arc::clone(&daemon));
    engine.dispatch(ClientAction::StartLocalUse).await.unwrap();
    engine.dispatch(ClientAction::StartLocalUse).await.expect("a second press changes nothing");
    let shows_machine = |engine: &ClientEngine| {
        engine.state().machines.iter().any(|m| m.id == device && m.is_local && m.online)
    };
    assert!(wait_until(Duration::from_secs(3), || shows_machine(&engine)).await);
    assert_eq!(engine.state().auth_state, AuthState::LocalOnly);

    engine
        .dispatch(ClientAction::SetRuntimeEnabled {
            machine_id: device.clone(),
            runtime: RuntimeId::Codex,
            enabled: false,
        })
        .await
        .unwrap();
    assert!(daemon.lock().unwrap().received_ops.iter().any(|op| op == "machine_runtime_set"));

    let machine = engine.state().machines.into_iter().find(|m| m.id == device).unwrap();
    assert_eq!(machine.reported.as_ref().unwrap()["machineSettings"]["usageConsent"]["revision"], 4);
    let agy = machine.runtimes.iter().find(|rt| rt.id == RuntimeId::Agy).unwrap();
    assert_eq!(agy.reported_usage.as_ref().unwrap()["turnUsage"][0]["output"], 4);
    engine
        .dispatch(ClientAction::ChangeMachine {
            machine_id: device.clone(),
            command: json!({
                "op": "machine_usage_consent_set",
                "allowedRuntimes": ["claude"],
                "ifRevision": 4,
                "expiresAt": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 + 60_000,
            }),
        })
        .await
        .unwrap();
    assert!(daemon.lock().unwrap().received_ops.iter().any(|op| op == "machine_usage_consent_set"));

    // The key leaves the app only sealed to the machine.
    let sign_in = ClientAction::ChangeMachine {
        machine_id: device.clone(),
        command: json!({ "op": "runtime_sign_in", "runtime": "codex", "method": "api_key", "key": "sk-test", "expiresAt": 1 }),
    };
    assert!(!format!("{sign_in:?}").contains("sk-test"));
    engine.dispatch(sign_in).await.unwrap();
    {
        let daemon = daemon.lock().unwrap();
        let command = daemon.sign_in.clone().unwrap();
        assert!(!command.to_string().contains("sk-test"));
        let sealed = bosun_crypto::from_b64u(command["sealed"].as_str().unwrap()).unwrap();
        let opened = bosun_crypto::open_sealed_box(&daemon.daemon.box_secret, &sealed).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&opened).unwrap(),
            json!({ "request": device, "bind": "runtime_sign_in", "value": "sk-test" })
        );
    }

    assert!(!engine.state().settings.agent_setup_done);
    engine.dispatch(ClientAction::FinishAgentSetup).await.unwrap();
    assert!(engine.state().settings.agent_setup_done);
    engine.close().await;
    drop(engine);

    let again = local_engine(&tmp.0, &tmp.0);
    assert_eq!(again.state().auth_state, AuthState::LocalOnly);
    assert!(again.state().settings.agent_setup_done);
    again.resume_local_use().await;
    assert!(wait_until(Duration::from_secs(3), || shows_machine(&again)).await);
    assert!(again.state().toasts.is_empty());

    // The daemon answers only the app that set it up.
    let other = TempDirGuard::new("bosun_local_use_other");
    let refused = local_engine(&other.0, &tmp.0);
    let err = refused.dispatch(ClientAction::StartLocalUse).await.unwrap_err();
    assert_eq!(local_machine_code(&err), "local_in_use");
    refused.resume_local_use().await;
    assert_eq!(refused.state().auth_state, AuthState::SignedOut);

    again.disconnect_relay();
    server.abort();
}
