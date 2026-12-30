//! Isolated tests for Native Mac local-machine reuse, clean first-run auto-provisioning with the
//! real standalone TS Bosun CLI (`apps/bosund/src/cli.ts`), launchd isolation & helper path
//! canonicalization, custom build-time API origin validation, and Mac Rust run lifecycle /
//! file-change diff / cold-restart persistence.

mod support;

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::bosun_crypto::{
    b64u, ed25519_verify, from_b64u_fixed, genesis_hash, random_bytes, thread_id_of,
};
use bosun_client_core::bosun_protocol::{
    CommittedKey, DeviceList, DeviceRole, RecordBody, RelayAuthChallenge, RelayAuthMode,
    build_add_entry, build_discovery, build_grant, build_record, build_revoke_entry,
    build_thread_grant, commit_thread_key, create_device, create_local_identity_bundle,
    join_request, relay_auth_digest,
};
use bosun_client_core::editor::{
    bundled_helper_manifest_path, inspect_local_daemon, is_app_bundle_helper_cli,
    locate_bundled_bosun_cli, should_skip_launchd_for_daemon,
};
use bosun_client_core::{
    AuthState, ClientAction, ClientEngine, ConnectionState, EncryptedFileCredentialStore, EngineError, LiveEngineConfig,
    LocalMachineOffer, LocalMachineReconcileOutcome, MemoryCredentialStore, TimelineItemView,
    resolve_default_service_endpoints,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_tungstenite::{accept_async, tungstenite::Message};

/// Waits until the engine is connected and has verified the device list with this Mac on it.
/// Why this computer could not be connected.
async fn failure(engine: &ClientEngine) -> String {
    match engine.dispatch(ClientAction::ReconcileLocalMachine).await {
        Err(EngineError::LocalMachine { code }) => code,
        other => panic!("expected a reason, got {other:?}"),
    }
}

async fn connected(engine: &ClientEngine) {
    let device = engine.device_identity().device.clone();
    tokio::time::timeout(Duration::from_secs(20), async {
        while engine.state().connection_state != ConnectionState::Connected
            || !engine.verified_devices().iter().any(|entry| entry["device"] == device.as_str())
        {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("the engine must connect and verify the device list");
}

struct TempDirGuard(PathBuf);
impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = PathBuf::from("/tmp").join(format!(
            "{prefix}_{}_{}",
            std::process::id(),
            b64u(&random_bytes::<6>())
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                .expect("chmod 0700 temp dir");
        }
        Self(dir)
    }
}
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(unix)]
struct LocalDaemonShutdownGuard(PathBuf);
#[cfg(unix)]
impl Drop for LocalDaemonShutdownGuard {
    fn drop(&mut self) {
        let sock = self.0.join("local-relay.sock");
        if sock.exists()
            && let Ok(mut client) =
                bosun_client_core::editor::LocalPairClient::connect_path(&sock, 128 * 1024)
        {
            let _ = client.send_line(r#"{"v":0,"t":"local_shutdown"}"#);
            let _ = client.recv_line(Duration::from_secs(2));
            client.close();
        }
    }
}

#[test]
fn default_service_endpoints_and_helper_path_canonicalization_and_launchd_isolation() {
    // 1. Default service origin & build-time Beta origin validation
    let (def_http, def_ws) = resolve_default_service_endpoints(None).expect("fallback");
    assert_eq!(def_http, "https://relay.bosun.sh");
    assert_eq!(def_ws, "wss://relay.bosun.sh/ws");

    let (beta_http, beta_ws) =
        resolve_default_service_endpoints(Some("https://beta.example.test/")).expect("beta origin");
    assert_eq!(beta_http, "https://beta.example.test");
    assert_eq!(beta_ws, "wss://beta.example.test/ws");

    let (loop_http, loop_ws) =
        resolve_default_service_endpoints(Some("http://127.0.0.1:4321")).expect("loopback");
    assert_eq!(loop_http, "http://127.0.0.1:4321");
    assert_eq!(loop_ws, "ws://127.0.0.1:4321/ws");

    assert!(resolve_default_service_endpoints(Some("https://user:pass@beta.example.test")).is_err());

    // 2. Helper path canonicalization & Contents/Resources/bosun.build.json strict verification
    let tmp = TempDirGuard::new("bsn_hlp");
    let app_contents = tmp.0.join("Bosun.app/Contents");
    let macos_dir = app_contents.join("MacOS");
    let helpers_dir = app_contents.join("Helpers");
    let resources_dir = app_contents.join("Resources");
    std::fs::create_dir_all(&macos_dir).unwrap();
    std::fs::create_dir_all(&helpers_dir).unwrap();
    std::fs::create_dir_all(&resources_dir).unwrap();

    let host_target = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-arm64",
        ("macos", "x86_64") => "darwin-x64",
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        _ => "darwin-arm64",
    };
    let wrong_target = if host_target == "darwin-arm64" {
        "linux-x64"
    } else {
        "darwin-arm64"
    };
    let sha256_hex = |bytes: &[u8]| -> String {
        let mut h = Sha256::new();
        h.update(bytes);
        h.finalize().iter().map(|b| format!("{b:02x}")).collect()
    };

    let helper_bytes = b"#!/bin/sh\necho ok\n";
    let helper_hash = sha256_hex(helper_bytes);
    let helper_bin = helpers_dir.join("bosun");
    std::fs::write(&helper_bin, helper_bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&helper_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    // Bundle helper MUST resolve its manifest under Contents/Resources/bosun.build.json (NOT Helpers).
    let expected_bundle_manifest = std::fs::canonicalize(&resources_dir)
        .unwrap()
        .join("bosun.build.json");
    assert_eq!(
        bundled_helper_manifest_path(&helper_bin),
        Some(expected_bundle_manifest.clone())
    );
    // Missing Resources/bosun.build.json -> fail closed!
    assert!(locate_bundled_bosun_cli(Some(&helper_bin)).is_none());

    // Valid Resources/bosun.build.json (runtime + host target + matching sha256) -> accepted!
    let resources_manifest = resources_dir.join("bosun.build.json");
    std::fs::write(
        &resources_manifest,
        json!({
            "runtime": "rust",
            "target": host_target,
            "version": "0.1.4",
            "sha256": helper_hash,
        })
        .to_string(),
    )
    .unwrap();

    let relative_join = macos_dir.join("../Helpers/bosun");
    assert!(
        is_app_bundle_helper_cli(&relative_join),
        "canonicalized MacOS/../Helpers/bosun must satisfy .app/Contents/Helpers/bosun check"
    );
    let located = locate_bundled_bosun_cli(Some(&helper_bin)).expect("locate valid daemon");
    assert!(
        !located.to_string_lossy().contains(".."),
        "located helper path must be canonicalized without '..'"
    );
    assert!(is_app_bundle_helper_cli(&located));

    // Tampered sha256 in Resources/bosun.build.json -> rejected!
    std::fs::write(
        &resources_manifest,
        json!({
            "runtime": "rust",
            "target": host_target,
            "version": "0.1.4",
            "sha256": "0".repeat(64),
        })
        .to_string(),
    )
    .unwrap();
    assert!(locate_bundled_bosun_cli(Some(&helper_bin)).is_none());

    // Wrong target in Resources/bosun.build.json -> rejected!
    std::fs::write(
        &resources_manifest,
        json!({
            "runtime": "rust",
            "target": wrong_target,
            "version": "0.1.4",
            "sha256": helper_hash,
        })
        .to_string(),
    )
    .unwrap();
    assert!(locate_bundled_bosun_cli(Some(&helper_bin)).is_none());

    // The TypeScript daemon in Resources/bosun.build.json -> rejected!
    std::fs::write(
        &resources_manifest,
        json!({
            "runtime": "bun-standalone-ts",
            "target": host_target,
            "version": "0.1.4",
            "sha256": helper_hash,
        })
        .to_string(),
    )
    .unwrap();
    assert!(locate_bundled_bosun_cli(Some(&helper_bin)).is_none());

    // Restore valid bundle manifest for launchd isolation assertions below.
    std::fs::write(
        &resources_manifest,
        json!({
            "runtime": "rust",
            "target": host_target,
            "version": "0.1.4",
            "sha256": helper_hash,
        })
        .to_string(),
    )
    .unwrap();
    assert!(locate_bundled_bosun_cli(Some(&helper_bin)).is_some());

    // Standalone CLI compatibility outside .app bundle:
    // (a) No sidecar manifest -> accepted.
    let standalone_bin = tmp.0.join("bosun");
    let standalone_bytes = b"#!/bin/sh\necho standalone\n";
    let standalone_hash = sha256_hex(standalone_bytes);
    std::fs::write(&standalone_bin, standalone_bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&standalone_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(locate_bundled_bosun_cli(Some(&standalone_bin)).is_some());
    assert_eq!(
        bundled_helper_manifest_path(&standalone_bin),
        Some(PathBuf::from(format!(
            "{}.build.json",
            std::fs::canonicalize(&standalone_bin).unwrap().display()
        )))
    );

    // (b) Valid sidecar manifest beside standalone CLI -> accepted.
    let standalone_sidecar = PathBuf::from(format!("{}.build.json", standalone_bin.display()));
    std::fs::write(
        &standalone_sidecar,
        json!({
            "runtime": "bun-standalone-ts",
            "target": host_target,
            "sha256": standalone_hash,
        })
        .to_string(),
    )
    .unwrap();
    assert!(locate_bundled_bosun_cli(Some(&standalone_bin)).is_some());

    // (c) Standalone sidecar with bad sha256 or wrong runtime -> rejected.
    std::fs::write(
        &standalone_sidecar,
        json!({
            "runtime": "bun-standalone-ts",
            "target": host_target,
            "sha256": "f".repeat(64),
        })
        .to_string(),
    )
    .unwrap();
    assert!(locate_bundled_bosun_cli(Some(&standalone_bin)).is_none());

    std::fs::write(&standalone_sidecar, r#"{"runtime":"other"}"#).unwrap();
    assert!(locate_bundled_bosun_cli(Some(&standalone_bin)).is_none());

    // 3. Explicit BOSUN_HOME / BOSUN_LOCAL_SOCKET_DIR env or args must ALWAYS skip launchd
    assert!(should_skip_launchd_for_daemon(
        &located,
        Some(tmp.0.as_path()),
        None,
        None,
        None,
    ));
    assert!(should_skip_launchd_for_daemon(
        &located,
        None,
        Some(tmp.0.as_path()),
        None,
        None,
    ));
    assert!(should_skip_launchd_for_daemon(
        &located,
        None,
        None,
        Some(OsStr::new("/tmp/dev-bosun-home")),
        None,
    ));
    assert!(should_skip_launchd_for_daemon(
        &located,
        None,
        None,
        None,
        Some(OsStr::new("/tmp/dev-bosun-sock")),
    ));
    assert!(
        !should_skip_launchd_for_daemon(&located, None, None, None, None),
        "production packaged app helper with no isolation overrides must be allowed to install launchd service"
    );
}

#[tokio::test]
async fn mac_rust_run_lifecycle_file_change_diffs_and_cold_restart_persistence() {
    let data_dir = TempDirGuard::new("bsn_mac_run");
    let key_file = data_dir.0.join("cred.key");
    std::fs::write(&key_file, [42u8; 32]).unwrap();

    let client_id = create_device(DeviceRole::Client);
    let machine_id = create_device(DeviceRole::Machine);
    let bundle =
        create_local_identity_bundle(&machine_id, Some(client_id.clone()), 1_765_000_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut list = DeviceList::new(&account_id).unwrap();
    for e in &bundle.entries {
        list.append(e).unwrap();
    }

    let disc_env = build_discovery(
        &account_id,
        &machine_id,
        1,
        "k1",
        &bundle.account_key_secret,
        &json!({
            "name": "Dev MacBook",
            "os": "macOS",
            "at": 1_765_000_001_000_i64,
            "runtimes": [{
                "id": "codex",
                "installed": true,
                "login": "logged_in",
                "healthy": true,
                "version": "0.179.0",
                "models": [{ "id": "gpt-5.4", "label": "GPT-5.4", "default": true }]
            }],
            "projects": [{ "id": "prj_demo", "name": "demo", "path": "/tmp/demo", "branch": "main" }],
        }),
        None,
    )
    .unwrap();
    let disc_val = serde_json::to_value(&disc_env).unwrap();

    let tnonce = b64u(&random_bytes::<16>());
    let thread_id = thread_id_of(&account_id, &machine_id.device, &tnonce).unwrap();
    let thread_key = random_bytes::<32>();
    let committed_tk = commit_thread_key(
        &account_id,
        &thread_id,
        &tnonce,
        "k1",
        thread_key,
        0,
        &machine_id,
    )
    .unwrap();
    let thread_grants = build_thread_grant(&committed_tk, &list, &machine_id).unwrap();

    let (rec1, h1) = build_record(
        &thread_id,
        0,
        1,
        &genesis_hash(),
        &RecordBody {
            item: "itm_thr".into(),
            kind: "thread".into(),
            run: None,
            ts: 1_765_000_002_000,
            status: "completed".into(),
            data: json!({
                "title": "Daily Coding Flow",
                "runtime": "codex",
                "mode": "auto_edit",
                "project": "prj_demo"
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();
    let (rec2, h2) = build_record(
        &thread_id,
        0,
        2,
        &h1,
        &RecordBody {
            item: "run_1".into(),
            kind: "run".into(),
            run: Some("run_1".into()),
            ts: 1_765_000_002_100,
            status: "running".into(),
            data: json!({}),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();
    // Completed intermediate assistant commentary while run_1 is STILL running!
    let (rec3, h3) = build_record(
        &thread_id,
        0,
        3,
        &h2,
        &RecordBody {
            item: "itm_commentary".into(),
            kind: "assistant_message".into(),
            run: Some("run_1".into()),
            ts: 1_765_000_002_200,
            status: "completed".into(),
            data: json!({ "text": "Checking files before editing..." }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();
    // file_change with data.changes unified diffs (2 files)
    let (rec4, h4) = build_record(
        &thread_id,
        0,
        4,
        &h3,
        &RecordBody {
            item: "itm_fc_1".into(),
            kind: "file_change".into(),
            run: Some("run_1".into()),
            ts: 1_765_000_002_300,
            status: "completed".into(),
            data: json!({
                "changes": [
                    { "path": "src/a.ts", "kind": "create", "diff": "@@ -0,0 +1,2 @@\n+export const a = 1;\n" },
                    { "path": "src/b.ts", "kind": "update", "diff": "@@ -1 +1 @@\n-old\n+new\n" }
                ]
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();
    // Update same file_change item removing src/b.ts -> must not leave stale src/b.ts or duplicates!
    let (rec5, h5) = build_record(
        &thread_id,
        0,
        5,
        &h4,
        &RecordBody {
            item: "itm_fc_1".into(),
            kind: "file_change".into(),
            run: Some("run_1".into()),
            ts: 1_765_000_002_350,
            status: "completed".into(),
            data: json!({
                "changes": [
                    { "path": "src/a.ts", "kind": "update", "diff": "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n" }
                ]
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();
    // approval_request with data.changes unified diff
    let (rec6, h6) = build_record(
        &thread_id,
        0,
        6,
        &h5,
        &RecordBody {
            item: "itm_ap_1".into(),
            kind: "approval_request".into(),
            run: Some("run_1".into()),
            ts: 1_765_000_002_400,
            status: "waiting".into(),
            data: json!({
                "request": "req_fc_1",
                "type": "file_change",
                "actionKind": "create",
                "path": "outside.txt",
                "changes": [
                    { "path": "outside.txt", "kind": "create", "diff": "@@ -0,0 +1 @@\n+hello\n" }
                ]
            }),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();
    let (rec7, _h7) = build_record(
        &thread_id,
        0,
        7,
        &h6,
        &RecordBody {
            item: "run_1".into(),
            kind: "run".into(),
            run: Some("run_1".into()),
            ts: 1_765_000_002_500,
            status: "completed".into(),
            data: json!({}),
            native: None,
        },
        "k1",
        &thread_key,
        &machine_id,
        None,
    )
    .unwrap();

    let (finish_tx, finish_rx) = tokio::sync::oneshot::channel::<()>();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let srv_acc = account_id.clone();
    let srv_client = client_id.clone();
    let srv_machine_dev = machine_id.device.clone();
    let srv_thread = thread_id.clone();
    let srv_task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();
        let _ = ws.next().await; // hello
        let ch = RelayAuthChallenge {
            nonce: b64u(&random_bytes::<32>()),
            relay: "relay.run.test".into(),
            at: 1_765_000_000_000,
        };
        ws.send(Message::Text(
            json!({ "v": 0, "t": "challenge", "nonce": ch.nonce, "relay": ch.relay, "at": ch.at })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let Some(Ok(Message::Text(auth_raw))) = ws.next().await else {
            return;
        };
        let auth: Value = serde_json::from_str(auth_raw.as_str()).unwrap();
        let sig: [u8; 64] = from_b64u_fixed(auth["sig"].as_str().unwrap()).unwrap();
        let digest =
            relay_auth_digest(&srv_acc, &srv_client.device, &ch, RelayAuthMode::Device).unwrap();
        assert!(ed25519_verify(&srv_client.sign_public, &digest, &sig));
        ws.send(Message::Text(
            json!({ "v": 0, "t": "welcome", "device": srv_client.device, "online": [srv_machine_dev] })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        for e in &bundle.entries {
            ws.send(Message::Text(e.to_string().into())).await.unwrap();
        }
        ws.send(Message::Text(
            json!({ "v": 0, "t": "devs_end", "account": srv_acc, "more": false })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        for g in &bundle.grants {
            ws.send(Message::Text(g.to_string().into())).await.unwrap();
        }
        for g in &thread_grants {
            ws.send(Message::Text(g.to_string().into())).await.unwrap();
        }
        ws.send(Message::Text(disc_val.to_string().into()))
            .await
            .unwrap();

        let mut finish_opt = Some(finish_rx);
        while let Some(Ok(Message::Text(text))) = ws.next().await {
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            if frame["t"] == "sub" && frame["thread"] == srv_thread {
                for r in [&rec1, &rec2, &rec3, &rec4, &rec5, &rec6] {
                    ws.send(Message::Text(serde_json::to_string(r).unwrap().into()))
                        .await
                        .unwrap();
                }
                if let Some(rx) = finish_opt.take() {
                    let _ = rx.await;
                    ws.send(Message::Text(serde_json::to_string(&rec7).unwrap().into()))
                        .await
                        .unwrap();
                }
            }
        }
    });

    let creds = Arc::new(
        EncryptedFileCredentialStore::open_with_key_file(&data_dir.0, &key_file).unwrap(),
    );
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(data_dir.0.clone()),
        credentials: creds.clone(),
        account_id: Some(account_id.clone()),
        email: Some("daily@example.test".into()),
        device_identity: Some(client_id.clone()),
        relay_url: format!("ws://{addr}/ws"),
        account_url: format!("http://{addr}"),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: format!("ws://{addr}/ws"),
        })
        .await
        .unwrap();

    // Wait until rec6 (approval_request) is projected while run_1 is STILL running.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(detail) = engine.all_thread_details().get(&thread_id)
                && detail
                    .timeline
                    .iter()
                    .any(|it| matches!(it, TimelineItemView::ApprovalRequest { .. }))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("projected timeline while run_1 active");

    let mid = engine.all_thread_details().get(&thread_id).cloned().unwrap();
    assert!(
        mid.is_running,
        "completed intermediate commentary must NOT clear is_running while run_1 is active"
    );

    let file_edits: Vec<_> = mid
        .timeline
        .iter()
        .filter_map(|it| match it {
            TimelineItemView::FileEdit {
                path,
                diff,
                change_kind,
                ..
            } => Some((path.clone(), diff.clone(), change_kind.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(
        file_edits.len(),
        1,
        "updating file_change item must replace stale entries without duplicates"
    );
    assert_eq!(file_edits[0].0, "src/a.ts");
    assert!(file_edits[0].1.contains("+export const a = 2;"));
    assert_eq!(file_edits[0].2.as_deref(), Some("update"));
    assert_eq!(mid.changed_files, vec!["src/a.ts".to_owned()]);

    let approval = mid
        .timeline
        .iter()
        .find_map(|it| match it {
            TimelineItemView::ApprovalRequest { diff, changes, .. } => {
                Some((diff.clone(), changes.clone()))
            }
            _ => None,
        })
        .expect("approval_request present");
    assert!(
        approval.0.as_deref().unwrap_or("").contains("+hello"),
        "approval_request diff must be preserved"
    );
    assert_eq!(approval.1.len(), 1);
    assert_eq!(approval.1[0].path, "outside.txt");

    // Emit terminal run_1 -> is_running must flip cleanly to false!
    let _ = finish_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(detail) = engine.all_thread_details().get(&thread_id)
                && !detail.is_running
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("terminal run record clears is_running");

    engine.disconnect_relay();
    drop(engine);
    srv_task.abort();

    // Cold restart on same SQLCipher store (offline): thread + edits + unified diff restored!
    let reopened = support::reopened(|| LiveEngineConfig {
        data_dir: Some(data_dir.0.clone()),
        credentials: creds.clone(),
        account_id: Some(account_id.clone()),
        email: Some("daily@example.test".into()),
        relay_url: format!("ws://{addr}/ws"),
        account_url: format!("http://{addr}"),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .await;
    let restored = reopened
        .all_thread_details()
        .get(&thread_id)
        .cloned()
        .expect("thread restored after cold restart");
    assert_eq!(restored.summary.title, "Daily Coding Flow");
    assert!(!restored.is_running);
    assert!(restored.timeline.iter().any(|it| matches!(
        it,
        TimelineItemView::FileEdit { path, diff, .. }
        if path == "src/a.ts" && diff.contains("+export const a = 2;")
    )));
}

#[cfg(unix)]
fn write_cli_paired_daemon_home(home: &Path, device_id: &str, account_id: &str, relay_url: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(home).unwrap();
    std::fs::set_permissions(home, std::fs::Permissions::from_mode(0o700)).unwrap();

    let key_path = home.join("machine-key.json");
    std::fs::write(&key_path, json!({ "device": device_id }).to_string()).unwrap();
    std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600)).unwrap();

    let db_path = home.join("state.db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute(
        "CREATE TABLE IF NOT EXISTS identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO identity_state (k, v) VALUES ('account', ?1)",
        [account_id],
    )
    .unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO identity_state (k, v) VALUES ('pair_relay', ?1)",
        [relay_url],
    )
    .unwrap();
    drop(conn);
    std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

#[derive(Default)]
struct SharedRelayState {
    account_id: String,
    entries: Vec<Value>,
    grants: Vec<Value>,
    discoveries: HashMap<String, Value>,
    online: Vec<String>,
}

async fn start_shared_mock_relay(
    state: Arc<Mutex<SharedRelayState>>,
) -> (String, String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let http_origin = format!("http://127.0.0.1:{}", addr.port());
    let ws_origin = format!("ws://127.0.0.1:{}", addr.port());
    let ws_url = format!("{ws_origin}/ws");
    let ws_origin_for_task = ws_origin.clone();
    let (bcast_tx, _) = broadcast::channel::<String>(64);

    let handle = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state = state.clone();
            let bcast_tx = bcast_tx.clone();
            let mut bcast_rx = bcast_tx.subscribe();
            let relay_origin = ws_origin_for_task.clone();
            tokio::spawn(async move {
                let Ok(mut ws) = accept_async(stream).await else {
                    return;
                };
                let Some(Ok(Message::Text(hello_raw))) = ws.next().await else {
                    return;
                };
                let hello: Value = serde_json::from_str(hello_raw.as_str()).unwrap();
                let dev_id = hello["device"].as_str().unwrap_or("").to_owned();
                let acc_id = hello["account"].as_str().unwrap_or("").to_owned();
                let ch = RelayAuthChallenge {
                    nonce: b64u(&random_bytes::<32>()),
                    relay: relay_origin,
                    at: chrono::Utc::now().timestamp_millis(),
                };
                let _ = ws
                    .send(Message::Text(
                        json!({ "v": 0, "t": "challenge", "nonce": ch.nonce, "relay": ch.relay, "at": ch.at })
                            .to_string()
                            .into(),
                    ))
                    .await;
                let Some(Ok(Message::Text(auth_raw))) = ws.next().await else {
                    return;
                };
                let auth: Value = serde_json::from_str(auth_raw.as_str()).unwrap();
                let sig: [u8; 64] = from_b64u_fixed(auth["sig"].as_str().unwrap()).unwrap();
                // Verify signature against active device in DeviceList
                let online_now = {
                    let mut st = state.lock().unwrap();
                    let list = DeviceList::verify(&st.account_id, &st.entries, None).unwrap();
                    let info = list.require_active(&dev_id, None).unwrap();
                    let digest =
                        relay_auth_digest(&acc_id, &dev_id, &ch, RelayAuthMode::Device).unwrap();
                    assert!(ed25519_verify(&info.sign, &digest, &sig));
                    if !st.online.contains(&dev_id) {
                        st.online.push(dev_id.clone());
                    }
                    st.online.clone()
                };
                let _ = ws
                    .send(Message::Text(
                        json!({ "v": 0, "t": "welcome", "device": dev_id, "online": online_now })
                            .to_string()
                            .into(),
                    ))
                    .await;
                let _ = ws
                    .send(Message::Text(
                        json!({ "v": 0, "t": "mailbox_end", "count": 0 })
                            .to_string()
                            .into(),
                    ))
                    .await;
                let _ = bcast_tx.send(
                    json!({ "v": 0, "t": "presence", "device": dev_id, "online": true }).to_string(),
                );

                loop {
                    tokio::select! {
                        bmsg = bcast_rx.recv() => {
                            if let Ok(raw) = bmsg
                                && ws.send(Message::Text(raw.into())).await.is_err()
                            {
                                break;
                            }
                        }
                        frame = ws.next() => {
                            let Some(Ok(Message::Text(text))) = frame else {
                                break;
                            };
                            let Ok(val) = serde_json::from_str::<Value>(text.as_str()) else {
                                continue;
                            };
                            match val.get("t").and_then(Value::as_str) {
                                Some("devs") => {
                                    let after = val.get("after").and_then(Value::as_u64).unwrap_or(0);
                                    let (acc, filtered, head) = {
                                        let st = state.lock().unwrap();
                                        let list = DeviceList::verify(&st.account_id, &st.entries, None).unwrap();
                                        let ckpt = list.checkpoint().ok();
                                        let entries: Vec<Value> = st.entries.iter()
                                            .filter(|e| e.get("seq").and_then(Value::as_u64).unwrap_or(0) > after)
                                            .cloned()
                                            .collect();
                                        (st.account_id.clone(), entries, ckpt)
                                    };
                                    let count = filtered.len() as u64;
                                    let next = filtered.last()
                                        .and_then(|e| e.get("seq").and_then(Value::as_u64))
                                        .unwrap_or(after);
                                    for e in filtered {
                                        let _ = ws.send(Message::Text(e.to_string().into())).await;
                                    }
                                    let mut end = json!({
                                        "v": 0, "t": "devs_end", "account": acc,
                                        "count": count, "after": after, "next": next, "more": false
                                    });
                                    if let Some(h) = head {
                                        end["head"] = json!({ "account": h.account, "seq": h.seq, "hash": h.hash });
                                    }
                                    let _ = ws.send(Message::Text(end.to_string().into())).await;
                                }
                                Some("grants") => {
                                    let target = val.get("to").and_then(Value::as_str).unwrap_or(&dev_id).to_owned();
                                    let scope = val.get("scope").and_then(Value::as_str).map(str::to_owned);
                                    let (acc, grants) = {
                                        let st = state.lock().unwrap();
                                        let filtered: Vec<Value> = st.grants.iter()
                                            .filter(|g| {
                                                g.get("to").and_then(Value::as_str) == Some(target.as_str())
                                                    && scope.as_deref().is_none_or(|sc| g.get("scope").and_then(Value::as_str) == Some(sc))
                                            })
                                            .cloned()
                                            .collect();
                                        (st.account_id.clone(), filtered)
                                    };
                                    let count = grants.len();
                                    for g in grants {
                                        let _ = ws.send(Message::Text(g.to_string().into())).await;
                                    }
                                    let mut end = json!({
                                        "v": 0, "t": "grants_end", "to": target,
                                        "account": acc, "count": count, "next": 0, "more": false
                                    });
                                    if let Some(sc) = scope {
                                        end["scope"] = json!(sc);
                                    }
                                    let _ = ws.send(Message::Text(end.to_string().into())).await;
                                }
                                Some("accts") => {
                                    let acc = state.lock().unwrap().account_id.clone();
                                    let after = val.get("after").and_then(Value::as_str).unwrap_or("");
                                    let _ = ws.send(Message::Text(
                                        json!({ "v": 0, "t": "accts_end", "account": acc, "count": 0, "next": after, "more": false })
                                            .to_string()
                                            .into(),
                                    )).await;
                                }
                                Some("discs") => {
                                    let after = val.get("after").and_then(Value::as_str).unwrap_or("");
                                    let (acc, discs) = {
                                        let st = state.lock().unwrap();
                                        let mut list: Vec<Value> = st.discoveries.values()
                                            .filter(|d| d.get("author").and_then(Value::as_str).unwrap_or("") > after)
                                            .cloned()
                                            .collect();
                                        list.sort_by(|a, b| {
                                            a.get("author").and_then(Value::as_str).unwrap_or("")
                                                .cmp(b.get("author").and_then(Value::as_str).unwrap_or(""))
                                        });
                                        (st.account_id.clone(), list)
                                    };
                                    let count = discs.len();
                                    let next = discs.last()
                                        .and_then(|d| d.get("author").and_then(Value::as_str))
                                        .unwrap_or(after)
                                        .to_owned();
                                    for d in discs {
                                        let _ = ws.send(Message::Text(d.to_string().into())).await;
                                    }
                                    let _ = ws.send(Message::Text(
                                        json!({ "v": 0, "t": "discs_end", "account": acc, "count": count, "next": next, "more": false })
                                            .to_string()
                                            .into(),
                                    )).await;
                                }
                                Some("dev") => {
                                    let seq = val.get("seq").and_then(Value::as_u64).unwrap_or(0);
                                    let (acc, ok) = {
                                        let mut st = state.lock().unwrap();
                                        let mut list = DeviceList::verify(&st.account_id, &st.entries, None).unwrap();
                                        let appended = if list.append(&val).is_ok() {
                                            st.entries.push(val.clone());
                                            true
                                        } else {
                                            false
                                        };
                                        (st.account_id.clone(), appended)
                                    };
                                    if ok {
                                        let _ = ws.send(Message::Text(
                                            json!({ "v": 0, "t": "dev_appended", "account": acc, "seq": seq })
                                                .to_string()
                                                .into(),
                                        )).await;
                                        let _ = bcast_tx.send(val.to_string());
                                    } else {
                                        let _ = ws.send(Message::Text(
                                            json!({ "v": 0, "t": "error", "code": "seq_conflict", "message": "conflict" })
                                                .to_string()
                                                .into(),
                                        )).await;
                                    }
                                }
                                Some("grant") => {
                                    let scope = val.get("scope").and_then(Value::as_str).unwrap_or("").to_owned();
                                    let key = val.get("key").and_then(Value::as_str).unwrap_or("k1").to_owned();
                                    let to = val.get("to").and_then(Value::as_str).unwrap_or("").to_owned();
                                    {
                                        let mut st = state.lock().unwrap();
                                        st.grants.push(val.clone());
                                    }
                                    let _ = ws.send(Message::Text(
                                        json!({ "v": 0, "t": "granted", "scope": scope, "key": key, "to": to })
                                            .to_string()
                                            .into(),
                                    )).await;
                                    let _ = bcast_tx.send(val.to_string());
                                }
                                Some("disc") => {
                                    let author = val.get("author").and_then(Value::as_str).unwrap_or(&dev_id).to_owned();
                                    let seq = val.get("seq").and_then(Value::as_u64).unwrap_or(1);
                                    let acc = {
                                        let mut st = state.lock().unwrap();
                                        st.discoveries.insert(author.clone(), val.clone());
                                        st.account_id.clone()
                                    };
                                    let _ = ws.send(Message::Text(
                                        json!({ "v": 0, "t": "disc_stored", "account": acc, "author": author, "seq": seq })
                                            .to_string()
                                            .into(),
                                    )).await;
                                    let _ = bcast_tx.send(val.to_string());
                                }
                                _ => {}
                            }
                        }
                    }
                }
            });
        }
    });

    (http_origin, ws_url, handle)
}

#[cfg(unix)]
#[tokio::test]
async fn existing_cli_paired_mac_reuses_exact_device_id_and_refuses_foreign_or_revoked() {
    let cli_machine = create_device(DeviceRole::Machine);
    let web_client = create_device(DeviceRole::Client);
    let mac_client = create_device(DeviceRole::Client);

    let bundle =
        create_local_identity_bundle(&cli_machine, Some(web_client.clone()), 1_765_000_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut list = DeviceList::new(&account_id).unwrap();
    for e in &bundle.entries {
        list.append(e).unwrap();
    }
    let add_mac = build_add_entry(
        &list,
        &web_client.device,
        &web_client.sign_seed,
        &join_request(&mac_client, &account_id),
        1_765_000_000_100,
    )
    .unwrap();
    list.append(&add_mac).unwrap();

    // Grant the committed account key `k1` to `mac_client` so it can decrypt verified discovery!
    let k1_commit = list
        .entries()
        .iter()
        .find(|e| e.get("op").and_then(Value::as_str) == Some("key"))
        .and_then(|e| e.get("commit").and_then(Value::as_str))
        .unwrap()
        .to_owned();
    let mac_k1_grant = build_grant(
        &CommittedKey {
            account: account_id.clone(),
            scope: account_id.clone(),
            key: "k1".into(),
            secret: bundle.account_key_secret,
            from_epoch: 0,
            commit: k1_commit,
            authority: None,
        },
        &mac_client.device,
        &mac_client.box_public,
        &web_client,
        &list,
    )
    .unwrap();
    let mut all_grants = bundle.grants.clone();
    all_grants.push(mac_k1_grant);

    let disc_env = build_discovery(
        &account_id,
        &cli_machine,
        1,
        "k1",
        &bundle.account_key_secret,
        &json!({
            "name": "Existing CLI MacBook",
            "os": "macOS",
            "at": 1_765_000_001_000_i64,
            "runtimes": [{ "id": "codex", "installed": true, "login": "logged_in", "healthy": true }],
            "projects": [],
        }),
        None,
    )
    .unwrap();

    let relay_state = Arc::new(Mutex::new(SharedRelayState {
        account_id: account_id.clone(),
        entries: list.entries().to_vec(),
        grants: all_grants,
        discoveries: HashMap::from([(
            cli_machine.device.clone(),
            serde_json::to_value(&disc_env).unwrap(),
        )]),
        online: vec![cli_machine.device.clone()],
    }));
    let (http_origin, ws_url, srv_handle) = start_shared_mock_relay(relay_state.clone()).await;

    let daemon_home = TempDirGuard::new("bsn_cli_home");
    let sock_dir = TempDirGuard::new("bsn_cli_sock");
    write_cli_paired_daemon_home(&daemon_home.0, &cli_machine.device, &account_id, &ws_url);
    let db_before = std::fs::read(daemon_home.0.join("state.db")).unwrap();

    // Startup before sign-in must be SignedOut (NOT LocalOnly) for a cloud-paired daemon!
    let pre_signin = ClientEngine::new_live(LiveEngineConfig {
        credentials: Arc::new(MemoryCredentialStore::new()),
        relay_url: ws_url.clone(),
        account_url: http_origin.clone(),
        local_daemon_home: Some(daemon_home.0.clone()),
        local_socket_dir: Some(sock_dir.0.clone()),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    assert!(
        matches!(pre_signin.state().auth_state, AuthState::SignedOut),
        "cloud-paired local daemon must not open Mac app in LocalOnly mode"
    );

    // Case A: Same account + same relay -> this very machine, zero duplicates. It is stopped, and this app has no
    // daemon to start, which the person is told.
    let mac_engine = ClientEngine::new_live(LiveEngineConfig {
        credentials: Arc::new(MemoryCredentialStore::new()),
        account_id: Some(account_id.clone()),
        email: Some("owner@example.test".into()),
        device_identity: Some(mac_client.clone()),
        relay_url: ws_url.clone(),
        account_url: http_origin.clone(),
        local_daemon_home: Some(daemon_home.0.clone()),
        local_socket_dir: Some(sock_dir.0.clone()),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    mac_engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if !mac_engine.state().machines.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("machine discovered");

    assert_eq!(failure(&mac_engine).await, "local_cli_missing");
    let machines = mac_engine.state().machines;
    assert_eq!(machines.len(), 1, "must reuse exact machine with zero duplicates");
    assert_eq!(machines[0].id, cli_machine.device);
    assert!(machines[0].is_local, "reused local machine must carry is_local=true");
    assert_eq!(
        relay_state.lock().unwrap().entries.len(),
        list.entries().len(),
        "must not append any duplicate device entry"
    );
    assert_eq!(
        std::fs::read(daemon_home.0.join("state.db")).unwrap(),
        db_before,
        "must never overwrite existing CLI daemon identity"
    );
    mac_engine.disconnect_relay();

    // Case B: Foreign account on same host -> RefusedForeignAccount, zero mutation!
    let foreign_client = create_device(DeviceRole::Client);
    let foreign_machine = create_device(DeviceRole::Machine);
    let foreign_bundle = create_local_identity_bundle(
        &foreign_machine,
        Some(foreign_client.clone()),
        1_765_000_005_000,
    )
    .unwrap();
    let foreign_state = Arc::new(Mutex::new(SharedRelayState {
        account_id: foreign_bundle.account.clone(),
        entries: foreign_bundle.entries.clone(),
        grants: foreign_bundle.grants.clone(),
        discoveries: HashMap::new(),
        online: vec![],
    }));
    let (f_http, f_ws, f_handle) = start_shared_mock_relay(foreign_state.clone()).await;
    let foreign_engine = ClientEngine::new_live(LiveEngineConfig {
        credentials: Arc::new(MemoryCredentialStore::new()),
        account_id: Some(foreign_bundle.account.clone()),
        email: Some("other@example.test".into()),
        device_identity: Some(foreign_client),
        relay_url: f_ws.clone(),
        account_url: f_http,
        local_daemon_home: Some(daemon_home.0.clone()),
        local_socket_dir: Some(sock_dir.0.clone()),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    foreign_engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: f_ws.clone(),
        })
        .await
        .unwrap();
    connected(&foreign_engine).await;
    let foreign_res = foreign_engine.reconcile_local_machine().await.unwrap();
    assert!(
        matches!(foreign_res, LocalMachineReconcileOutcome::RefusedForeignAccount { .. }),
        "expected RefusedForeignAccount, got {foreign_res:?}"
    );
    assert_eq!(
        std::fs::read(daemon_home.0.join("state.db")).unwrap(),
        db_before
    );
    foreign_engine.disconnect_relay();
    f_handle.abort();

    // Case C: Revoked CLI machine -> RefusedRevoked, zero takeover!
    let revoke = build_revoke_entry(
        &list,
        &web_client.device,
        &web_client.sign_seed,
        &cli_machine.device,
        1_765_000_009_000,
        Vec::new(),
    )
    .unwrap();
    list.append(&revoke).unwrap();
    relay_state.lock().unwrap().entries = list.entries().to_vec();

    let revoked_engine = ClientEngine::new_live(LiveEngineConfig {
        credentials: Arc::new(MemoryCredentialStore::new()),
        account_id: Some(account_id),
        email: Some("owner@example.test".into()),
        device_identity: Some(mac_client),
        relay_url: ws_url.clone(),
        account_url: http_origin,
        local_daemon_home: Some(daemon_home.0.clone()),
        local_socket_dir: Some(sock_dir.0.clone()),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    revoked_engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    connected(&revoked_engine).await;
    let rev_res = revoked_engine.reconcile_local_machine().await.unwrap();
    assert_eq!(
        rev_res,
        LocalMachineReconcileOutcome::RefusedRevoked {
            device_id: cli_machine.device.clone()
        }
    );
    revoked_engine.disconnect_relay();
    srv_handle.abort();
}

#[cfg(unix)]
fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .expect("repo root")
}

#[cfg(unix)]
#[tokio::test]
async fn fresh_mac_first_run_auto_provisions_real_ts_cli_daemon_and_cold_restart_reuses() {
    let ts_cli = repo_root().join("apps/bosund/src/cli.ts");
    assert!(ts_cli.is_file(), "expected TS CLI at {}", ts_cli.display());
    first_run_enrolls_the_daemon_and_a_restart_reuses_it(ts_cli, false, false).await;
}

// On macOS the daemon talks only to signed apps, so this runs on Linux.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn the_rust_daemon_joins_at_sign_in_and_is_back_in_local_use_after_sign_out() {
    let manifest = repo_root().join("crates/bosund/Cargo.toml");
    let build = tokio::process::Command::new(env!("CARGO"))
        .args(["build", "--locked", "--bin", "bosund", "--manifest-path"])
        .arg(&manifest)
        .env_remove("CARGO_TARGET_DIR")
        .status()
        .await
        .unwrap();
    assert!(build.success());
    let bosund = manifest.with_file_name("target").join("debug/bosund");
    for used_locally in [false, true] {
        first_run_enrolls_the_daemon_and_a_restart_reuses_it(bosund.clone(), used_locally, true).await;
    }
}

#[cfg(unix)]
async fn first_run_enrolls_the_daemon_and_a_restart_reuses_it(cli: PathBuf, used_locally: bool, leaves: bool) {
    let mac_client = create_device(DeviceRole::Client);
    let bundle = create_local_identity_bundle(&mac_client, None, 1_765_000_000_000).unwrap();
    let account_id = bundle.account.clone();
    let relay_state = Arc::new(Mutex::new(SharedRelayState {
        account_id: account_id.clone(),
        entries: bundle.entries.clone(),
        grants: bundle.grants.clone(),
        discoveries: HashMap::new(),
        online: vec![],
    }));
    let (http_origin, ws_url, srv_handle) = start_shared_mock_relay(relay_state.clone()).await;

    let app_data = TempDirGuard::new("bsn_fresh_app");
    let key_file = app_data.0.join("cred.key");
    std::fs::write(&key_file, [77u8; 32]).unwrap();
    let daemon_home = TempDirGuard::new("bsn_fresh_hm");
    let sock_dir = TempDirGuard::new("bsn_fresh_sk");
    let _shutdown_guard = LocalDaemonShutdownGuard(sock_dir.0.clone());

    let creds = Arc::new(
        EncryptedFileCredentialStore::open_with_key_file(&app_data.0, &key_file).unwrap(),
    );
    if used_locally {
        let local = ClientEngine::new_live(LiveEngineConfig {
            data_dir: Some(app_data.0.clone()),
            credentials: creds.clone(),
            local_daemon_home: Some(daemon_home.0.clone()),
            local_socket_dir: Some(sock_dir.0.clone()),
            bundled_cli_bin: Some(cli.clone()),
            ..Default::default()
        })
        .unwrap();
        local.dispatch(ClientAction::StartLocalUse).await.expect("the app starts its own daemon");
        connected(&local).await;
        tokio::time::timeout(Duration::from_secs(12), async {
            while !local.state().machines.iter().any(|m| m.online && m.is_local) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("this computer is ready without an account");
        local.disconnect_relay();
        drop(local);
    }
    let engine = support::reopened(|| LiveEngineConfig {
        data_dir: Some(app_data.0.clone()),
        credentials: creds.clone(),
        account_id: Some(account_id.clone()),
        email: Some("fresh-mac@example.test".into()),
        device_identity: Some(mac_client.clone()),
        relay_url: ws_url.clone(),
        account_url: http_origin.clone(),
        local_machine_auto_provision: false,
        local_daemon_home: Some(daemon_home.0.clone()),
        local_socket_dir: Some(sock_dir.0.clone()),
        bundled_cli_bin: Some(cli.clone()),
        ..Default::default()
    })
    .await;
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    connected(&engine).await;

    // 1. Clean fresh Mac first run -> spawns the daemon, enrolls over `pair.sock`!
    let enrolled = engine
        .reconcile_local_machine()
        .await
        .expect("fresh Mac auto-provision");
    let enrolled_device_id = match enrolled {
        LocalMachineReconcileOutcome::AutoEnrolled { device_id } => device_id,
        other => panic!("expected AutoEnrolled on clean fresh Mac, got {other:?}"),
    };

    // Wait for the newly enrolled daemon to connect & publish verified discovery!
    tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            let ms = engine.state().machines;
            if ms
                .iter()
                .any(|m| m.id == enrolled_device_id && m.online && m.is_local)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    })
    .await
    .expect("auto-enrolled daemon must surface online with is_local=true");

    let machines_after_first = engine.state().machines;
    assert_eq!(machines_after_first.len(), 1);
    assert_eq!(machines_after_first[0].id, enrolled_device_id);
    assert!(machines_after_first[0].is_local);

    let entries_count_after_first = relay_state.lock().unwrap().entries.len();
    engine.disconnect_relay();
    drop(engine);

    // Signing out later meets a running daemon, or a stopped one that the app cannot reach at first.
    let stopped = leaves && used_locally;
    let broken_cli = app_data.0.join("broken-cli");
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(&broken_cli, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&broken_cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    // 2. Cold restart of Mac ClientEngine -> MUST reuse exact machine device_id with ZERO duplicates!
    let restarted = support::reopened(|| LiveEngineConfig {
        data_dir: Some(app_data.0.clone()),
        credentials: creds.clone(),
        account_id: Some(account_id.clone()),
        email: Some("fresh-mac@example.test".into()),
        relay_url: ws_url.clone(),
        account_url: http_origin.clone(),
        local_machine_auto_provision: false,
        local_daemon_home: Some(daemon_home.0.clone()),
        local_socket_dir: Some(sock_dir.0.clone()),
        bundled_cli_bin: Some(if stopped { broken_cli.clone() } else { cli.clone() }),
        ..Default::default()
    })
    .await;
    restarted
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    connected(&restarted).await;

    let reused = restarted
        .reconcile_local_machine()
        .await
        .expect("cold restart reconcile");
    assert_eq!(
        reused,
        LocalMachineReconcileOutcome::ReusedExisting {
            device_id: enrolled_device_id.clone()
        }
    );
    assert_eq!(
        relay_state.lock().unwrap().entries.len(),
        entries_count_after_first,
        "cold restart must NOT add a duplicate machine device"
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let ms = restarted.state().machines;
            if ms
                .iter()
                .any(|m| m.id == enrolled_device_id && m.is_local)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("restarted Mac app surfaces exact reused local machine");

    if !leaves {
        restarted.disconnect_relay();
        srv_handle.abort();
        return;
    }

    // Taken out of the account, the computer is offered again while the app stays open, and comes back as a new device.
    if !stopped {
        tokio::time::timeout(Duration::from_secs(20), async {
            while restarted.dispatch(ClientAction::RemoveDevice { device_id: enrolled_device_id.clone() }).await.is_err() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            while restarted.state().settings.local_machine_offer != Some(LocalMachineOffer::Available) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the app offers to join again");
        let joined = restarted.reconcile_local_machine().await.expect("the computer comes back");
        let LocalMachineReconcileOutcome::AutoEnrolled { device_id } = joined else { panic!("{joined:?}") };
        assert_ne!(device_id, enrolled_device_id);
        tokio::time::timeout(Duration::from_secs(12), async {
            while !restarted.state().machines.iter().any(|m| m.id == device_id && m.online && m.is_local) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("it is online again");
    }

    // 3. Signing out takes the daemon out of the account, and the computer goes on in local use.
    if stopped {
        drop(LocalDaemonShutdownGuard(sock_dir.0.clone()));
        while std::os::unix::net::UnixStream::connect(sock_dir.0.join("local-relay.sock")).is_ok() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    let is_in = |account: &str| {
        let db = rusqlite::Connection::open(daemon_home.0.join("local-relay.db")).unwrap();
        db.busy_timeout(Duration::from_secs(2)).unwrap();
        let sql = "SELECT count(*) FROM local_relay_state WHERE k = 'local_attached_account' AND v = ?1";
        db.query_row(sql, [account], |row| row.get::<_, i64>(0)).unwrap() == 1
    };
    assert!(is_in(&account_id));
    restarted.dispatch(ClientAction::SignOut).await.expect("sign out");
    assert_eq!(restarted.state().auth_state, AuthState::SignedOut);
    assert_eq!(is_in(&account_id), stopped);
    drop(restarted);

    let local = support::reopened(|| LiveEngineConfig {
        data_dir: Some(app_data.0.clone()),
        credentials: creds.clone(),
        local_daemon_home: Some(daemon_home.0.clone()),
        local_socket_dir: Some(sock_dir.0.clone()),
        bundled_cli_bin: Some(cli.clone()),
        ..Default::default()
    })
    .await;
    local.dispatch(ClientAction::StartLocalUse).await.expect("local use after signing out");
    connected(&local).await;
    tokio::time::timeout(Duration::from_secs(12), async {
        while !local.state().machines.iter().any(|m| m.online && m.is_local) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("this computer is ready without an account");
    assert!(!is_in(&account_id));
    local.disconnect_relay();
    srv_handle.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn reused_stopped_daemon_failed_start_dedup_notices_post_start_conflict_and_offline_safety() {
    use std::os::unix::fs::PermissionsExt;

    let cli_machine = create_device(DeviceRole::Machine);
    let web_client = create_device(DeviceRole::Client);
    let mac_client = create_device(DeviceRole::Client);

    let bundle =
        create_local_identity_bundle(&cli_machine, Some(web_client.clone()), 1_765_000_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut list = DeviceList::new(&account_id).unwrap();
    for e in &bundle.entries {
        list.append(e).unwrap();
    }
    let add_mac = build_add_entry(
        &list,
        &web_client.device,
        &web_client.sign_seed,
        &join_request(&mac_client, &account_id),
        1_765_000_000_100,
    )
    .unwrap();
    list.append(&add_mac).unwrap();

    let k1_commit = list
        .entries()
        .iter()
        .find(|e| e.get("op").and_then(Value::as_str) == Some("key"))
        .and_then(|e| e.get("commit").and_then(Value::as_str))
        .unwrap()
        .to_owned();
    let mac_k1_grant = build_grant(
        &CommittedKey {
            account: account_id.clone(),
            scope: account_id.clone(),
            key: "k1".into(),
            secret: bundle.account_key_secret,
            from_epoch: 0,
            commit: k1_commit,
            authority: None,
        },
        &mac_client.device,
        &mac_client.box_public,
        &web_client,
        &list,
    )
    .unwrap();
    let mut all_grants = bundle.grants.clone();
    all_grants.push(mac_k1_grant);

    let local_hostname = std::env::var("HOSTNAME").unwrap_or_else(|_| "MacBook-Pro.local".into());
    let disc_env = build_discovery(
        &account_id,
        &cli_machine,
        1,
        "k1",
        &bundle.account_key_secret,
        &json!({
            "name": local_hostname,
            "os": "macOS",
            "at": 1_765_000_001_000_i64,
            "runtimes": [{ "id": "codex", "installed": true, "login": "logged_in", "healthy": true }],
            "projects": [],
        }),
        None,
    )
    .unwrap();

    let relay_state = Arc::new(Mutex::new(SharedRelayState {
        account_id: account_id.clone(),
        entries: list.entries().to_vec(),
        grants: all_grants,
        discoveries: HashMap::from([(
            cli_machine.device.clone(),
            serde_json::to_value(&disc_env).unwrap(),
        )]),
        online: vec![],
    }));
    let (http_origin, ws_url, srv_handle) = start_shared_mock_relay(relay_state.clone()).await;

    // Helper script that exits non-zero immediately to simulate a failed daemon start.
    let scripts_dir = TempDirGuard::new("bsn_fail_cli");
    let failing_cli = scripts_dir.0.join("bosun");
    std::fs::write(&failing_cli, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&failing_cli, std::fs::Permissions::from_mode(0o755)).unwrap();

    // 1. Stopped reused daemon whose start fails: MUST report local_daemon_running=false and deduplicate warning toast.
    let stopped_home = TempDirGuard::new("bsn_reused_fail_hm");
    let stopped_sock = TempDirGuard::new("bsn_reused_fail_sk");
    write_cli_paired_daemon_home(&stopped_home.0, &cli_machine.device, &account_id, &ws_url);

    let app_data = TempDirGuard::new("bsn_reused_fail_app");
    let key_file = app_data.0.join("cred.key");
    std::fs::write(&key_file, [55u8; 32]).unwrap();
    let creds = Arc::new(
        EncryptedFileCredentialStore::open_with_key_file(&app_data.0, &key_file).unwrap(),
    );
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(app_data.0.clone()),
        credentials: creds.clone(),
        account_id: Some(account_id.clone()),
        email: Some("owner@example.test".into()),
        device_identity: Some(mac_client.clone()),
        relay_url: ws_url.clone(),
        account_url: http_origin.clone(),
        local_daemon_home: Some(stopped_home.0.clone()),
        local_socket_dir: Some(stopped_sock.0.clone()),
        bundled_cli_bin: Some(failing_cli.clone()),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    assert!(
        !engine.state().settings.local_daemon_running,
        "isolated stopped daemon home must not inherit host daemon running status"
    );
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if !engine.state().machines.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("machine discovered");

    // It exits at once, which ends the wait. The person reads why next to the button, so no notice comes on top.
    let t0 = tokio::time::Instant::now();
    assert_eq!(failure(&engine).await, "local_service_failed");
    assert!(t0.elapsed() < Duration::from_secs(4));
    let state = engine.state();
    assert!(!state.settings.local_daemon_running && state.toasts.is_empty());
    assert_eq!(state.settings.local_machine_offer, Some(LocalMachineOffer::Available));
    assert_eq!(state.settings.local_machine.unwrap().step, None);
    engine.disconnect_relay();
    drop(engine);
    tokio::time::sleep(Duration::from_millis(150)).await;

    // 2. Offline cold restart NEVER identifies an offline machine by display name before verified reconciliation.
    let empty_home = TempDirGuard::new("bsn_offline_empty_hm");
    let empty_sock = TempDirGuard::new("bsn_offline_empty_sk");
    let offline_engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(app_data.0.clone()),
        credentials: creds.clone(),
        account_id: Some(account_id.clone()),
        email: Some("owner@example.test".into()),
        device_identity: Some(mac_client.clone()),
        relay_url: ws_url.clone(),
        account_url: http_origin.clone(),
        local_daemon_home: Some(empty_home.0.clone()),
        local_socket_dir: Some(empty_sock.0.clone()),
        bundled_cli_bin: Some(failing_cli.clone()),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    let cached_machines = offline_engine.state().machines;
    assert_eq!(cached_machines.len(), 1);
    assert!(
        !cached_machines[0].is_local,
        "offline cached machine matching hostname MUST NOT be marked is_local without verified reconciliation"
    );
    drop(offline_engine);

    // 3. Offline inspect_local_daemon refuses unverified editor-machine-id alone or mismatched machine-key.json sign seed.
    let unverified_home = TempDirGuard::new("bsn_unverified_hm");
    std::fs::write(unverified_home.0.join("editor-machine-id"), &cli_machine.device).unwrap();
    std::fs::set_permissions(
        unverified_home.0.join("editor-machine-id"),
        std::fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    let unverified_status = inspect_local_daemon(Some(&empty_sock.0), Some(&unverified_home.0));
    assert_eq!(
        unverified_status.device_id, None,
        "plain editor-machine-id without machine-key.json must not identify an offline device"
    );

    let wrong_signer = create_device(DeviceRole::Machine);
    std::fs::write(
        unverified_home.0.join("machine-key.json"),
        json!({
            "v": 0,
            "t": "device_key",
            "role": "machine",
            "device": cli_machine.device,
            "sign": b64u(&wrong_signer.sign_seed),
        })
        .to_string(),
    )
    .unwrap();
    std::fs::set_permissions(
        unverified_home.0.join("machine-key.json"),
        std::fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    let tampered_status = inspect_local_daemon(Some(&empty_sock.0), Some(&unverified_home.0));
    assert_eq!(
        tampered_status.device_id, None,
        "machine-key.json whose sign seed disagrees with device ID must be rejected"
    );

    // 4. Clean Mac startup failure surfaces actionable deduplicated notice and exits early on child crash.
    let clean_home = TempDirGuard::new("bsn_clean_fail_hm");
    let clean_sock = TempDirGuard::new("bsn_clean_fail_sk");
    let clean_engine = ClientEngine::new_live(LiveEngineConfig {
        credentials: Arc::new(MemoryCredentialStore::new()),
        account_id: Some(account_id.clone()),
        email: Some("owner@example.test".into()),
        device_identity: Some(mac_client.clone()),
        relay_url: ws_url.clone(),
        account_url: http_origin.clone(),
        local_daemon_home: Some(clean_home.0.clone()),
        local_socket_dir: Some(clean_sock.0.clone()),
        bundled_cli_bin: Some(failing_cli.clone()),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    clean_engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    connected(&clean_engine).await;

    assert_eq!(failure(&clean_engine).await, "local_service_failed");
    assert!(!clean_engine.state().settings.local_daemon_running);
    clean_engine.disconnect_relay();

    // 5. Post-start conflict parity: daemon home starts empty (initial classify_existing=None), then
    //    starting the daemon reveals a foreign-account state -> MUST apply RefusedForeignAccount identically!
    let post_foreign_home = TempDirGuard::new("bsn_post_foreign_hm");
    let post_foreign_sock = TempDirGuard::new("bsn_post_foreign_sk");
    let seed_foreign_home = TempDirGuard::new("bsn_seed_foreign_hm");
    let foreign_machine = create_device(DeviceRole::Machine);
    let foreign_bundle =
        create_local_identity_bundle(&foreign_machine, None, 1_765_000_005_000).unwrap();
    write_cli_paired_daemon_home(
        &seed_foreign_home.0,
        &foreign_machine.device,
        &foreign_bundle.account,
        "wss://foreign.example.test/ws",
    );
    let reveal_foreign_cli = scripts_dir.0.join("bosun-reveal-foreign");
    std::fs::write(
        &reveal_foreign_cli,
        format!(
            "#!/bin/sh\ncp \"{}/machine-key.json\" \"$BOSUN_HOME/machine-key.json\"\ncp \"{}/state.db\" \"$BOSUN_HOME/state.db\"\nchmod 600 \"$BOSUN_HOME/machine-key.json\" \"$BOSUN_HOME/state.db\"\nexit 0\n",
            seed_foreign_home.0.display(),
            seed_foreign_home.0.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&reveal_foreign_cli, std::fs::Permissions::from_mode(0o755)).unwrap();

    let post_conflict_engine = ClientEngine::new_live(LiveEngineConfig {
        credentials: Arc::new(MemoryCredentialStore::new()),
        account_id: Some(account_id),
        email: Some("owner@example.test".into()),
        device_identity: Some(mac_client),
        relay_url: ws_url.clone(),
        account_url: http_origin,
        local_daemon_home: Some(post_foreign_home.0.clone()),
        local_socket_dir: Some(post_foreign_sock.0.clone()),
        bundled_cli_bin: Some(reveal_foreign_cli),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    post_conflict_engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url,
        })
        .await
        .unwrap();
    connected(&post_conflict_engine).await;

    let post_outcome = post_conflict_engine.reconcile_local_machine().await.unwrap();
    assert!(
        matches!(
            post_outcome,
            LocalMachineReconcileOutcome::RefusedForeignAccount { .. }
        ),
        "expected post-start RefusedForeignAccount, got {post_outcome:?}"
    );
    let post_state = post_conflict_engine.state();
    assert!(!post_state.settings.local_daemon_running);
    assert!(
        post_state.machines.iter().all(|m| !m.is_local),
        "post-start conflict must never mark any machine as is_local"
    );
    post_conflict_engine.disconnect_relay();
    srv_handle.abort();
}

/// Nothing starts on a new Mac until the person agrees, and the answer outlives a restart.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_new_mac_starts_the_daemon_only_after_the_person_agrees() {
    use std::os::unix::fs::PermissionsExt;

    async fn offered(engine: &ClientEngine, offer: LocalMachineOffer) {
        tokio::time::timeout(Duration::from_secs(20), async {
            while engine.state().settings.local_machine_offer != Some(offer) {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("expected the offer {offer:?}"));
    }

    let mac_client = create_device(DeviceRole::Client);
    let bundle = create_local_identity_bundle(&mac_client, None, 1_765_000_000_000).unwrap();
    let account_id = bundle.account.clone();
    let relay_state = Arc::new(Mutex::new(SharedRelayState {
        account_id: account_id.clone(),
        entries: bundle.entries.clone(),
        grants: bundle.grants.clone(),
        discoveries: HashMap::new(),
        online: vec![],
    }));
    let (http_origin, ws_url, srv_handle) = start_shared_mock_relay(relay_state).await;

    let app_data = TempDirGuard::new("bsn_ask_app");
    let key_file = app_data.0.join("cred.key");
    std::fs::write(&key_file, [44u8; 32]).unwrap();
    let creds = Arc::new(
        EncryptedFileCredentialStore::open_with_key_file(&app_data.0, &key_file).unwrap(),
    );
    let daemon_home = TempDirGuard::new("bsn_ask_hm");
    let sock_dir = TempDirGuard::new("bsn_ask_sk");
    let scripts_dir = TempDirGuard::new("bsn_ask_cli");
    let started = scripts_dir.0.join("started");
    let cli = scripts_dir.0.join("bosun");
    std::fs::write(&cli, format!("#!/bin/sh\ntouch \"{}\"\nexit 1\n", started.display())).unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();

    let open = || {
        let config = || LiveEngineConfig {
            data_dir: Some(app_data.0.clone()),
            credentials: creds.clone(),
            account_id: Some(account_id.clone()),
            email: Some("owner@example.test".into()),
            device_identity: Some(mac_client.clone()),
            relay_url: ws_url.clone(),
            account_url: http_origin.clone(),
            local_daemon_home: Some(daemon_home.0.clone()),
            local_socket_dir: Some(sock_dir.0.clone()),
            bundled_cli_bin: Some(cli.clone()),
            local_machine_auto_provision: true,
            ..Default::default()
        };
        let relay_url = ws_url.clone();
        async move {
            let engine = support::reopened(config).await;
            engine.dispatch(ClientAction::ConnectLiveRelay { relay_url }).await.unwrap();
            engine
        }
    };

    let engine = open().await;
    offered(&engine, LocalMachineOffer::Ask).await;
    engine.dispatch(ClientAction::DeclineLocalMachine).await.unwrap();
    offered(&engine, LocalMachineOffer::Available).await;
    engine.disconnect_relay();
    drop(engine);

    let engine = open().await;
    offered(&engine, LocalMachineOffer::Available).await;
    assert!(!started.exists(), "the daemon must not start before the person agrees");

    // This daemon exits at once, so the offer stays for another try.
    assert_eq!(failure(&engine).await, "local_service_failed");
    assert!(started.exists());
    offered(&engine, LocalMachineOffer::Available).await;
    // The answer is this computer's, so it is still known after signing out and in again.
    engine.dispatch(ClientAction::SignOut).await.unwrap();
    engine.disconnect_relay();
    drop(engine);

    std::fs::remove_file(&started).unwrap();
    let engine = open().await;
    tokio::time::timeout(Duration::from_secs(20), async {
        while !started.exists() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("after a yes the daemon starts without another question");
    engine.disconnect_relay();
    srv_handle.abort();
}

/// Something that is not the daemon holds its socket and hangs up. That is told within seconds and stays told, it is
/// left alone, and the daemon is started once nobody is at the socket.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_socket_that_hangs_up_is_told_at_once_and_the_daemon_starts_when_it_is_gone() {
    use bosun_client_core::state::LocalMachineFault;
    use std::os::unix::fs::PermissionsExt;

    let mac_client = create_device(DeviceRole::Client);
    let bundle = create_local_identity_bundle(&mac_client, None, 1_765_000_000_000).unwrap();
    let account_id = bundle.account.clone();
    let relay_state = Arc::new(Mutex::new(SharedRelayState {
        account_id: account_id.clone(),
        entries: bundle.entries.clone(),
        grants: bundle.grants.clone(),
        discoveries: HashMap::new(),
        online: vec![],
    }));
    let (http_origin, ws_url, srv_handle) = start_shared_mock_relay(relay_state).await;

    let app_data = TempDirGuard::new("bsn_stuck_app");
    let key_file = app_data.0.join("cred.key");
    std::fs::write(&key_file, [44u8; 32]).unwrap();
    let creds = Arc::new(EncryptedFileCredentialStore::open_with_key_file(&app_data.0, &key_file).unwrap());
    let daemon_home = TempDirGuard::new("bsn_stuck_hm");
    let sock_dir = TempDirGuard::new("bsn_stuck_sk");
    std::fs::set_permissions(&sock_dir.0, std::fs::Permissions::from_mode(0o700)).unwrap();
    let scripts_dir = TempDirGuard::new("bsn_stuck_cli");
    let started = scripts_dir.0.join("started");
    let cli = scripts_dir.0.join("bosun");
    std::fs::write(&cli, format!("#!/bin/sh\ntouch \"{}\"\nexit 1\n", started.display())).unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    let open = || {
        let config = || LiveEngineConfig {
            data_dir: Some(app_data.0.clone()),
            credentials: creds.clone(),
            account_id: Some(account_id.clone()),
            email: Some("owner@example.test".into()),
            device_identity: Some(mac_client.clone()),
            relay_url: ws_url.clone(),
            account_url: http_origin.clone(),
            local_daemon_home: Some(daemon_home.0.clone()),
            local_socket_dir: Some(sock_dir.0.clone()),
            bundled_cli_bin: Some(cli.clone()),
            local_machine_auto_provision: true,
            ..Default::default()
        };
        let relay_url = ws_url.clone();
        async move {
            let engine = support::reopened(config).await;
            engine.dispatch(ClientAction::ConnectLiveRelay { relay_url }).await.unwrap();
            connected(&engine).await;
            engine
        }
    };

    // The person agreed in an earlier run.
    let engine = open().await;
    assert_eq!(failure(&engine).await, "local_service_failed");
    engine.disconnect_relay();
    drop(engine);
    std::fs::remove_file(&started).unwrap();

    let path = sock_dir.0.join("local-relay.sock");
    let listener = tokio::net::UnixListener::bind(&path).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let fake = tokio::spawn(async move {
        loop {
            drop(listener.accept().await);
        }
    });

    let engine = open().await;
    let watching = engine.clone();
    let watch = tokio::spawn(async move { watching.watch_local_machine().await });
    let fault = || engine.state().settings.local_machine.and_then(|local| local.fault);
    let within = |limit: u64, done: &dyn Fn() -> bool| {
        let end = std::time::Instant::now() + Duration::from_secs(limit);
        while !done() {
            assert!(std::time::Instant::now() < end, "it took over {limit} s, and the fault is {:?}", fault());
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    tokio::task::block_in_place(|| within(6, &|| fault() == Some(LocalMachineFault::Failed)));
    // The next look of the app at its daemon comes in this time.
    for _ in 0..120 {
        assert_eq!(fault(), Some(LocalMachineFault::Failed));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!started.exists());
    assert!(!fake.is_finished());

    fake.abort();
    let _ = fake.await;
    std::fs::remove_file(&path).unwrap();
    tokio::task::block_in_place(|| within(15, &|| started.exists()));
    watch.abort();
    engine.disconnect_relay();
    srv_handle.abort();
}
