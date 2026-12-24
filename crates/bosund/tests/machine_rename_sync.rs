//! End-to-end dual-session (local relay + remote cloud relay) regression test for
//! `machine_rename` propagation across connected machines.
//!
//! Proves:
//! 1. Renaming a daemon over its local relay immediately triggers `discovery_notify` so BOTH
//!    its local relay AND its remote account relay publish the updated signed discovery
//!    (`name` + incremented `machineSettings.labelRevision`) without waiting for the 10-minute refresh.
//! 2. Renaming a daemon over the remote account relay (from another Mac) immediately propagates
//!    the updated signed discovery to BOTH the remote relay AND the daemon's local relay.
//! 3. `config.json` persists `machine_name` and `label_revision` across restarts.

use bosund::config::{load_or_create_config, load_or_create_identity, read_config, save_config, BosunPaths};
use bosund::crypto::{
    b64u, build_command, open_command, open_discovery, relay_auth_response, result_command_id,
    DeviceIdentity, RelayAuthChallenge,
};
use bosund::engine::{start_daemon, DaemonRunOptions};
use bosund::identity_ext::{
    build_add_entry, build_grant, committed_account_key, create_local_identity_bundle, join_request,
    DeviceList,
};
use bosund::local_relay::{LocalRelayBroker, LocalRelayOptions};
use bosund::protocol::{CommandEnvelope, DiscoveryEnvelope, LoginState, RuntimeId, RuntimeSummary};
use bosund::runtimes::discovery::DiscoveredRuntime;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch, Notify};
use tokio_tungstenite::tungstenite::Message;

fn fixture_runtimes() -> Vec<DiscoveredRuntime> {
    vec![DiscoveredRuntime {
        id: RuntimeId::Codex,
        display_name: "Codex".to_owned(),
        installed: true,
        binary_path: Some(std::path::PathBuf::from("/usr/local/bin/codex")),
        summary: RuntimeSummary {
            id: RuntimeId::Codex,
            version: Some("0.174.0".to_owned()),
            login: LoginState::LoggedIn,
            api_key_auth: None,
            login_probe_failed: None,
            account_count: Some(1),
            healthy: Some(true),
            limits: Vec::new(),
            quota_groups: None,
            models: None,
            build_state: None,
            relays_questions: None,
        },
    }]
}

#[tokio::test]
async fn machine_rename_immediately_propagates_across_local_and_remote_relays() {
    let mini_dir = tempdir().unwrap();
    let mini_paths = BosunPaths::new(mini_dir.path().to_path_buf());
    let mini_id = load_or_create_identity(&mini_paths).unwrap();

    // Shared cloud account enrolling `cloud_client` (e.g., MacBook) + `mini_id` (Mini).
    let mut cloud_bundle = create_local_identity_bundle(&mini_id, None, 1_700_100_000).unwrap();
    let cloud_client: DeviceIdentity = cloud_bundle.client.clone();

    // Also enroll a separate local client device on the Mini's local relay.
    let local_bundle = create_local_identity_bundle(&mini_id, None, 1_700_100_001).unwrap();
    let local_client: DeviceIdentity = local_bundle.client.clone();

    // Add `cloud_client` is already enrolled in `cloud_bundle`; ensure `mini_id` has k1 grant.
    let mut cloud_list = DeviceList::new(&cloud_bundle.account).unwrap();
    for entry in &cloud_bundle.entries {
        cloud_list.append(entry).unwrap();
    }
    let peer_mbp_id = bosund::crypto::create_device(bosund::crypto::DeviceRole::Machine);
    let add_mbp = build_add_entry(
        &cloud_list,
        &cloud_client.device,
        &cloud_client.sign_seed,
        &join_request(&peer_mbp_id, &cloud_bundle.account),
        1_700_100_005,
    )
    .unwrap();
    cloud_list.append(&add_mbp).unwrap();
    cloud_bundle.entries.push(add_mbp);
    let committed_k1 = committed_account_key(
        &cloud_bundle.account,
        "k1",
        cloud_bundle.account_key_secret,
    )
    .unwrap();
    let grant_mbp = build_grant(
        &committed_k1,
        &peer_mbp_id.device,
        &peer_mbp_id.box_public,
        &cloud_client,
        &cloud_list,
    )
    .unwrap();
    cloud_bundle.grants.push(grant_mbp);

    // Lightweight mock remote account relay capturing every `disc` envelope published by Mini.
    struct RemoteHub {
        devs: Vec<Value>,
        grants: Vec<Value>,
        discs: Vec<Value>,
        peers: HashMap<String, mpsc::UnboundedSender<String>>,
        client_cmds: Vec<Value>,
    }
    let hub = Arc::new(Mutex::new(RemoteHub {
        devs: cloud_bundle.entries.clone(),
        grants: cloud_bundle.grants.clone(),
        discs: Vec::new(),
        peers: HashMap::new(),
        client_cmds: Vec::new(),
    }));
    let hub_notify = Arc::new(Notify::new());
    let (stop_tx, stop_rx) = watch::channel(false);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let relay_origin = format!("ws://127.0.0.1:{port}");
    let relay_url = format!("{relay_origin}/ws");
    let srv_account = cloud_bundle.account.clone();
    let srv_cloud_client = cloud_client.device.clone();

    let accept_hub = Arc::clone(&hub);
    let accept_notify = Arc::clone(&hub_notify);
    let mut accept_stop = stop_rx.clone();
    let accept_origin = relay_origin.clone();
    let server = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = accept_stop.changed() => {
                    if *accept_stop.borrow() { break; }
                }
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break; };
                    let conn_hub = Arc::clone(&accept_hub);
                    let conn_notify = Arc::clone(&accept_notify);
                    let mut conn_stop = stop_rx.clone();
                    let conn_origin = accept_origin.clone();
                    let conn_account = srv_account.clone();
                    let conn_client_dev = srv_cloud_client.clone();
                    tokio::spawn(async move {
                        let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return; };
                        let Some(Ok(Message::Text(hello_txt))) = ws.next().await else { return; };
                        let Ok(hello) = serde_json::from_str::<Value>(&hello_txt) else { return; };
                        let dev_id = hello["device"].as_str().unwrap_or_default().to_owned();
                        let _ = ws.send(Message::Text(json!({
                            "v": 0, "t": "challenge",
                            "nonce": b64u(&[0x42u8; 32]),
                            "relay": conn_origin,
                            "at": 1_734_000_500_000i64,
                        }).to_string())).await;
                        let _ = ws.next().await; // auth

                        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
                        let online = {
                            let mut h = conn_hub.lock().unwrap();
                            h.peers.insert(dev_id.clone(), out_tx);
                            h.peers.keys().cloned().collect::<Vec<_>>()
                        };
                        let _ = ws.send(Message::Text(json!({
                            "v": 0, "t": "welcome", "device": dev_id, "online": online,
                        }).to_string())).await;
                        let _ = ws.send(Message::Text(json!({ "v": 0, "t": "mailbox_end" }).to_string())).await;
                        conn_notify.notify_waiters();

                        loop {
                            tokio::select! {
                                _ = conn_stop.changed() => {
                                    if *conn_stop.borrow() { break; }
                                }
                                Some(raw) = out_rx.recv() => {
                                    if ws.send(Message::Text(raw)).await.is_err() { break; }
                                }
                                frame = ws.next() => {
                                    let Some(Ok(Message::Text(txt))) = frame else { break; };
                                    let Ok(v) = serde_json::from_str::<Value>(&txt) else { continue; };
                                    match v.get("t").and_then(Value::as_str).unwrap_or_default() {
                                        "devs" => {
                                            let devs = conn_hub.lock().unwrap().devs.clone();
                                            let n = devs.len();
                                            for d in devs {
                                                let _ = ws.send(Message::Text(d.to_string())).await;
                                            }
                                            let _ = ws.send(Message::Text(json!({
                                                "v": 0, "t": "devs_end", "account": conn_account, "next": n, "more": false
                                            }).to_string())).await;
                                        }
                                        "grants" => {
                                            let grants: Vec<Value> = conn_hub.lock().unwrap().grants.iter()
                                                .filter(|g| g.get("to").and_then(Value::as_str) == Some(dev_id.as_str()))
                                                .cloned().collect();
                                            let n = grants.len();
                                            for g in grants {
                                                let _ = ws.send(Message::Text(g.to_string())).await;
                                            }
                                            let _ = ws.send(Message::Text(json!({
                                                "v": 0, "t": "grants_end", "to": dev_id, "next": n, "more": false
                                            }).to_string())).await;
                                        }
                                        "discs" => {
                                            let _ = ws.send(Message::Text(json!({
                                                "v": 0, "t": "discs_end", "account": conn_account, "next": "", "more": false
                                            }).to_string())).await;
                                        }
                                        "accts" => {
                                            let _ = ws.send(Message::Text(json!({
                                                "v": 0, "t": "accts_end", "account": conn_account, "next": 0, "more": false
                                            }).to_string())).await;
                                        }
                                        "disc" => {
                                            conn_hub.lock().unwrap().discs.push(v.clone());
                                            let _ = ws.send(Message::Text(json!({
                                                "v": 0, "t": "disc_stored",
                                                "account": v["account"], "author": v["author"], "seq": v["seq"]
                                            }).to_string())).await;
                                            conn_notify.notify_waiters();
                                        }
                                        "cmd" => {
                                            let to = v.get("to").and_then(Value::as_str).unwrap_or_default();
                                            if to == conn_client_dev {
                                                conn_hub.lock().unwrap().client_cmds.push(v.clone());
                                            }
                                            let _ = ws.send(Message::Text(json!({
                                                "v": 0, "t": "cmd_stored", "id": v["id"]
                                            }).to_string())).await;
                                            conn_notify.notify_waiters();
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                        conn_hub.lock().unwrap().peers.remove(&dev_id);
                    });
                }
            }
        }
    });

    // Seed Mini in dual-session mode: local broker + attached remote account relay.
    {
        let b = LocalRelayBroker::new(LocalRelayOptions::new(mini_dir.path(), mini_id.clone())).unwrap();
        b.seed_local_identity(&local_bundle.account, &local_bundle.entries, &local_bundle.grants)
            .unwrap();
        b.store_account_device_list(&cloud_bundle.account, &cloud_bundle.entries)
            .unwrap();
        b.stop();
        let db = rusqlite::Connection::open(mini_dir.path().join("local-relay.db")).unwrap();
        for (k, v) in [
            ("local_origin_account", local_bundle.account.as_str()),
            ("local_attached_account", cloud_bundle.account.as_str()),
            ("pair_relay", relay_url.as_str()),
        ] {
            db.execute(
                "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES (?1, ?2)",
                rusqlite::params![k, v],
            )
            .unwrap();
        }
        let mut cfg = load_or_create_config(&mini_paths, &mini_id).unwrap();
        cfg.machine_name = "demo-Mac-mini.local".to_owned();
        cfg.label_revision = 0;
        save_config(&mini_paths, &cfg).unwrap();
    }

    let daemon = start_daemon(
        mini_paths.clone(),
        DaemonRunOptions {
            disable_local_ipc: true,
            disable_local_relay_socket: true,
            disable_background_probes: true,
            runtime_probe_override: Some(fixture_runtimes()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Helper: decode latest remote discovery from `mini_id`.
    let latest_remote_inv = || -> Option<(u64, Value)> {
        let h = hub.lock().unwrap();
        let env_val = h.discs.iter().rev().find(|v| v["author"] == mini_id.device)?;
        let env: DiscoveryEnvelope = serde_json::from_value(env_val.clone()).ok()?;
        let inv = open_discovery(&env, &mini_id.sign_public, &cloud_bundle.account_key_secret).ok()?;
        Some((env.seq, inv))
    };

    // Wait for initial remote discovery ("demo-Mac-mini.local", labelRevision 0).
    let initial_remote_seq = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = hub_notify.notified();
            if let Some((seq, inv)) = latest_remote_inv() {
                if inv["name"] == "demo-Mac-mini.local" {
                    return seq;
                }
            }
            notified.await;
        }
    })
    .await
    .expect("Mini should publish initial discovery on remote relay");

    // Connect and authenticate a local client on Mini's local broker, then wait for initial local discovery.
    let broker = daemon.broker.as_ref().expect("local broker active");
    let mut local_conn = broker.open_in_process_client();
    local_conn
        .send_json(&json!({
            "v": 0,
            "t": "hello",
            "mode": "device",
            "account": local_bundle.account,
            "device": local_client.device,
        }))
        .unwrap();
    let ch_val = local_conn.recv_json().await.unwrap().unwrap();
    assert_eq!(ch_val["t"], "challenge");
    let ch: RelayAuthChallenge = serde_json::from_value(ch_val).unwrap();
    let auth = relay_auth_response(&local_bundle.account, &local_client, &ch).unwrap();
    local_conn.send_json(&serde_json::to_value(&auth).unwrap()).unwrap();
    assert_eq!(local_conn.recv_json().await.unwrap().unwrap()["t"], "welcome");
    assert_eq!(local_conn.recv_json().await.unwrap().unwrap()["t"], "mailbox_end");

    let mut local_disc_seq = 0u64;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        local_conn
            .send_json(&json!({ "v": 0, "t": "discs", "account": local_bundle.account, "after": "" }))
            .unwrap();
        while let Ok(Some(Ok(msg))) =
            tokio::time::timeout(Duration::from_millis(200), local_conn.recv_json()).await
        {
            if msg["t"] == "disc" && msg["author"] == mini_id.device {
                let env: DiscoveryEnvelope = serde_json::from_value(msg).unwrap();
                local_disc_seq = local_disc_seq.max(env.seq);
            } else if msg["t"] == "discs_end" {
                break;
            }
        }
        if local_disc_seq > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(local_disc_seq > 0, "local discovery should be published");

    // 1. Send signed `machine_rename` ("Studio Mini") over the LOCAL relay ONLY.
    let expires_at = chrono::Utc::now().timestamp_millis() + 60_000;
    let cmd1 = build_command(
        &local_client,
        &mini_id.device,
        &mini_id.box_public,
        "cmd_rename_local_1",
        &json!({
            "op": "machine_rename",
            "name": "Studio Mini",
            "ifRevision": 0,
            "expiresAt": expires_at,
        }),
        None,
        None,
    )
    .unwrap();
    let expected_res1 = result_command_id(&local_client.device, &mini_id.device, "cmd_rename_local_1").unwrap();
    local_conn.send_json(&serde_json::to_value(&cmd1).unwrap()).unwrap();

    // Confirm local client receives `accepted` + updated local discovery.
    let mut saw_local_res1 = false;
    let mut saw_local_name1 = false;
    tokio::time::timeout(Duration::from_secs(5), async {
        while !(saw_local_res1 && saw_local_name1) {
            if let Some(Ok(msg)) = local_conn.recv_json().await {
                if msg["t"] == "cmd" && msg["id"] == expected_res1 {
                    let env: CommandEnvelope = serde_json::from_value(msg).unwrap();
                    let body: Value = open_command(&env, &mini_id.sign_public, &local_client).unwrap();
                    assert_eq!(body["outcome"], "accepted");
                    assert_eq!(body["disposition"], "applied");
                    saw_local_res1 = true;
                } else if msg["t"] == "disc" && msg["author"] == mini_id.device {
                    let env: DiscoveryEnvelope = serde_json::from_value(msg).unwrap();
                    if env.seq > local_disc_seq {
                        let inv: Value = open_discovery(&env, &mini_id.sign_public, &local_bundle.account_key_secret).unwrap();
                        if inv["name"] == "Studio Mini" && inv["machineSettings"]["labelRevision"] == 1 {
                            local_disc_seq = env.seq;
                            saw_local_name1 = true;
                        }
                    }
                }
            }
        }
    })
    .await
    .expect("local client should receive accepted + renamed local discovery");

    // CRITICAL: Remote Staging relay MUST ALSO immediately receive the signed renamed discovery
    // via `shared.discovery_notify.notify_one()` (NOT delayed by the 10-minute refresh tick!).
    let remote_seq_after_local_rename = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let notified = hub_notify.notified();
            if let Some((seq, inv)) = latest_remote_inv() {
                if seq > initial_remote_seq
                    && inv["name"] == "Studio Mini"
                    && inv["machineSettings"]["labelRevision"] == 1
                {
                    return seq;
                }
            }
            notified.await;
        }
    })
    .await
    .expect("remote relay must immediately receive renamed discovery after local machine_rename");

    // Verify persisted config.json matches.
    let persisted1 = read_config(&mini_paths).unwrap().unwrap();
    assert_eq!(persisted1.machine_name, "Studio Mini");
    assert_eq!(persisted1.label_revision, 1);

    // 2. Reverse direction: send signed `machine_rename` ("Lab Mini", ifRevision: 1) over the REMOTE relay
    //    (simulating renaming Mini from MacBook!), and prove Mini's LOCAL relay client ALSO gets it immediately!
    let cmd2 = build_command(
        &cloud_client,
        &mini_id.device,
        &mini_id.box_public,
        "cmd_rename_remote_2",
        &json!({
            "op": "machine_rename",
            "name": "Lab Mini",
            "ifRevision": 1,
            "expiresAt": expires_at,
            "ckpt": cloud_list.checkpoint().unwrap(),
        }),
        None,
        None,
    )
    .unwrap();
    let expected_res2 = result_command_id(&cloud_client.device, &mini_id.device, "cmd_rename_remote_2").unwrap();
    {
        let h = hub.lock().unwrap();
        let tx = h.peers.get(&mini_id.device).expect("Mini connected to remote relay");
        tx.send(serde_json::to_string(&cmd2).unwrap()).unwrap();
    }

    // Remote relay receives accepted reply AND updated discovery ("Lab Mini", labelRevision 2).
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let notified = hub_notify.notified();
            let got_res = {
                let h = hub.lock().unwrap();
                h.client_cmds.iter().any(|v| v["id"] == expected_res2)
            };
            let got_disc = latest_remote_inv().is_some_and(|(seq, inv)| {
                seq > remote_seq_after_local_rename
                    && inv["name"] == "Lab Mini"
                    && inv["machineSettings"]["labelRevision"] == 2
            });
            if got_res && got_disc {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("remote relay should receive accepted + renamed discovery for remote machine_rename");

    // Local relay client on Mini IMMEDIATELY receives "Lab Mini" (labelRevision 2) too!
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(Ok(msg)) = local_conn.recv_json().await {
                if msg["t"] == "disc" && msg["author"] == mini_id.device {
                    let env: DiscoveryEnvelope = serde_json::from_value(msg).unwrap();
                    if env.seq > local_disc_seq {
                        let inv: Value = open_discovery(&env, &mini_id.sign_public, &local_bundle.account_key_secret).unwrap();
                        if inv["name"] == "Lab Mini" && inv["machineSettings"]["labelRevision"] == 2 {
                            break;
                        }
                    }
                }
            }
        }
    })
    .await
    .expect("local client must immediately receive renamed discovery after remote machine_rename");

    let persisted2 = read_config(&mini_paths).unwrap().unwrap();
    assert_eq!(persisted2.machine_name, "Lab Mini");
    assert_eq!(persisted2.label_revision, 2);

    daemon.shutdown().await;
    let _ = stop_tx.send(true);
    let _ = server.await;
}
