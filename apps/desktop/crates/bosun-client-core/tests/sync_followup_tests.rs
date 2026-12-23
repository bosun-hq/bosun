use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::bosun_crypto::{b64u, genesis_hash, random_bytes, thread_id_of};
use bosun_client_core::bosun_protocol::{
    DeviceList, DeviceRole, FrameBody, FrameCounter, Hlc, MetaUpdate, ReadPosition, RecordBody,
    build_add_entry, build_discovery, build_frame, build_meta, build_record, build_revoke_entry,
    build_thread_grant, commit_thread_key, create_device, create_local_identity_bundle,
    empty_meta_cursor, extend_meta_cursor, join_request, meta_envelope_digest, open_meta,
    parse_meta_envelope,
};
use bosun_client_core::{
    ClientAction, ClientEngine, ConnectionState, EngineError, LiveEngineConfig, LocalStore,
    MemoryCredentialStore, TimelineItemView,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;

fn now_ms() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

async fn wait_until<F>(timeout: Duration, mut pred: F)
where
    F: FnMut() -> bool,
{
    tokio::time::timeout(timeout, async {
        loop {
            if pred() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("timed out waiting for engine condition");
}

#[tokio::test]
async fn live_streaming_order_replay_final_handoff_cancel_disconnect_and_auth() {
    let client_id = create_device(DeviceRole::Client);
    let machine_id = create_device(DeviceRole::Machine);
    let other_machine = create_device(DeviceRole::Machine);
    let bundle =
        create_local_identity_bundle(&machine_id, Some(client_id.clone()), 1_765_100_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut list = DeviceList::new(&account_id).unwrap();
    for entry in &bundle.entries {
        list.append(entry).unwrap();
    }
    let add_other = build_add_entry(
        &list,
        &client_id.device,
        &client_id.sign_seed,
        &join_request(&other_machine, &account_id),
        1_765_100_000_050,
    )
    .unwrap();
    list.append(&add_other).unwrap();
    let mut all_devs = bundle.entries.clone();
    all_devs.push(add_other);

    let disc = serde_json::to_value(
        build_discovery(
            &account_id,
            &machine_id,
            1,
            "k1",
            &bundle.account_key_secret,
            &json!({
                "name": "Stream Mac",
                "os": "macOS",
                "at": 1_765_100_001_000_i64,
                "runtimes": [{ "id": "claude", "installed": true, "login": "logged_in", "healthy": true }],
                "projects": [{ "id": "prj_s", "name": "stream-proj", "path": "/tmp/s", "branch": "main" }]
            }),
            None,
        )
        .unwrap(),
    )
    .unwrap();

    let tnonce = b64u(&random_bytes::<16>());
    let tid = thread_id_of(&account_id, &machine_id.device, &tnonce).unwrap();
    let tkey = random_bytes::<32>();
    let wrong_key = random_bytes::<32>();
    let committed =
        commit_thread_key(&account_id, &tid, &tnonce, "k1", tkey, 0, &machine_id).unwrap();
    let tgrants = build_thread_grant(&committed, &list, &machine_id).unwrap();
    let client_acct_grant = bundle
        .grants
        .iter()
        .find(|g| g["to"].as_str() == Some(client_id.device.as_str()))
        .unwrap()
        .clone();
    let client_thread_grant = tgrants
        .iter()
        .find(|g| g["to"].as_str() == Some(client_id.device.as_str()))
        .unwrap()
        .clone();

    let (r1, h1) = build_record(
        &tid,
        0,
        1,
        &genesis_hash(),
        &RecordBody {
            item: "itm_thr".into(),
            kind: "thread".into(),
            run: None,
            ts: now_ms() as i64,
            status: "completed".into(),
            data: json!({ "title": "Streaming Test", "runtime": "claude", "mode": "auto_edit" }),
            native: None,
        },
        "k1",
        &tkey,
        &machine_id,
        None,
    )
    .unwrap();
    let (r2, h2) = build_record(
        &tid,
        0,
        2,
        &h1,
        &RecordBody {
            item: "itm_a1".into(),
            kind: "assistant_message".into(),
            run: Some("run_1".into()),
            ts: now_ms() as i64,
            status: "running".into(),
            data: json!({ "text": "" }),
            native: None,
        },
        "k1",
        &tkey,
        &machine_id,
        None,
    )
    .unwrap();
    let (r3_final, h3) = build_record(
        &tid,
        0,
        3,
        &h2,
        &RecordBody {
            item: "itm_a1".into(),
            kind: "assistant_message".into(),
            run: Some("run_1".into()),
            ts: now_ms() as i64,
            status: "completed".into(),
            data: json!({ "text": "Final authoritative answer." }),
            native: None,
        },
        "k1",
        &tkey,
        &machine_id,
        None,
    )
    .unwrap();
    let (r4_int_start, h4) = build_record(
        &tid,
        0,
        4,
        &h3,
        &RecordBody {
            item: "itm_a2".into(),
            kind: "assistant_message".into(),
            run: Some("run_2".into()),
            ts: now_ms() as i64,
            status: "running".into(),
            data: json!({ "text": "" }),
            native: None,
        },
        "k1",
        &tkey,
        &machine_id,
        None,
    )
    .unwrap();
    let (r5_int_end, _h5) = build_record(
        &tid,
        0,
        5,
        &h4,
        &RecordBody {
            item: "itm_a2".into(),
            kind: "assistant_message".into(),
            run: Some("run_2".into()),
            ts: now_ms() as i64,
            status: "interrupted".into(),
            data: json!({ "text": "" }),
            native: None,
        },
        "k1",
        &tkey,
        &machine_id,
        None,
    )
    .unwrap();

    let now = now_ms() as i64;
    let boot_main = b64u(&random_bytes::<16>());
    let boot_evil = b64u(&random_bytes::<16>());
    let mk_frm = |boot: &str, n: u64, item: &str, part: &str, idx: u64, text: &str, author: &_, key: &[u8; 32]| {
        let mut extra = serde_json::Map::new();
        extra.insert("item".into(), json!(item));
        extra.insert("part".into(), json!(part));
        extra.insert("idx".into(), json!(idx));
        extra.insert("text".into(), json!(text));
        serde_json::to_value(
            build_frame(
                &tid,
                "k1",
                key,
                author,
                &FrameBody {
                    fctr: FrameCounter {
                        boot: boot.into(),
                        n,
                    },
                    at: now,
                    kind: "delta".into(),
                    extra,
                },
                None,
            )
            .unwrap(),
        )
        .unwrap()
    };

    // Out-of-order idx (2, 0, 1) + replay (duplicate n=1) + reasoning + unauthorized non-writer + wrong key
    let frm_idx2 = mk_frm(&boot_main, 1, "itm_a1", "text", 2, " world!", &machine_id, &tkey);
    let frm_replay = mk_frm(&boot_main, 1, "itm_a1", "text", 9, " REPLAY_POISON", &machine_id, &tkey);
    let frm_idx0 = mk_frm(&boot_main, 2, "itm_a1", "text", 0, "Hello", &machine_id, &tkey);
    let frm_idx1 = mk_frm(&boot_main, 3, "itm_a1", "text", 1, " streaming", &machine_id, &tkey);
    let frm_reason = mk_frm(&boot_main, 4, "itm_r1", "reasoning", 0, "Thinking step...", &machine_id, &tkey);
    let frm_unauth = mk_frm(&boot_evil, 1, "itm_a1", "text", 3, " SPOOF", &other_machine, &tkey);
    let frm_wrong_key = mk_frm(&boot_main, 5, "itm_a1", "text", 4, " BADKEY", &machine_id, &wrong_key);
    let frm_late_after_final = mk_frm(&boot_main, 6, "itm_a1", "text", 5, " LATE_GHOST", &machine_id, &tkey);
    let frm_turn2 = mk_frm(&boot_main, 7, "itm_a2", "text", 0, "Partial before stop", &machine_id, &tkey);

    let (phase_tx, phase_rx) = tokio::sync::mpsc::unbounded_channel::<&'static str>();
    let phase_rx = Arc::new(tokio::sync::Mutex::new(phase_rx));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{addr}/ws");
    let client_dev = client_id.device.clone();
    let machine_dev = machine_id.device.clone();
    let acc_clone = account_id.clone();
    let tid_srv = tid.clone();

    let server = tokio::spawn(async move {
        let mut conn = 0usize;
        while let Ok((stream, _)) = listener.accept().await {
            conn += 1;
            let mut ws = accept_async(stream).await.unwrap();
            let _ = ws.next().await; // hello
            ws.send(Message::Text(
                json!({ "v": 0, "t": "challenge", "nonce": b64u(&random_bytes::<32>()), "relay": "relay.local.test", "at": 1_765_000_000_000_i64 })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
            let _ = ws.next().await; // auth
            ws.send(Message::Text(
                json!({ "v": 0, "t": "welcome", "device": client_dev, "online": [machine_dev], "metaResume": true })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();

            while let Some(Ok(Message::Text(txt))) = ws.next().await {
                let msg: Value = serde_json::from_str(&txt).unwrap();
                match msg["t"].as_str() {
                    Some("devs") => {
                        let after = msg["after"].as_u64().unwrap_or(0);
                        for e in &all_devs {
                            if e["seq"].as_u64().unwrap_or(0) > after {
                                ws.send(Message::Text(e.to_string().into())).await.unwrap();
                            }
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "devs_end", "account": acc_clone, "after": after, "count": all_devs.len(), "next": all_devs.len(), "more": false, "head": all_devs.len() })
                                .to_string().into(),
                        )).await.unwrap();
                    }
                    Some("grants") => {
                        let after = msg["after"].as_u64().unwrap_or(0);
                        if after == 0 {
                            ws.send(Message::Text(client_acct_grant.to_string().into())).await.unwrap();
                            ws.send(Message::Text(client_thread_grant.to_string().into())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "grants_end", "count": 2, "next": 2, "more": false }).to_string().into(),
                        )).await.unwrap();
                    }
                    Some("discs") => {
                        ws.send(Message::Text(disc.to_string().into())).await.unwrap();
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "discs_end", "account": acc_clone, "count": 1, "next": machine_dev, "more": false }).to_string().into(),
                        )).await.unwrap();
                    }
                    Some("sub") => {
                        let after = msg["after"].as_u64().unwrap_or(0);
                        if after < 1 {
                            ws.send(Message::Text(serde_json::to_string(&r1).unwrap().into())).await.unwrap();
                        }
                        if after < 2 {
                            ws.send(Message::Text(serde_json::to_string(&r2).unwrap().into())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "page_end", "thread": tid_srv, "epoch": 0, "next": 2, "more": false }).to_string().into(),
                        )).await.unwrap();
                        if let Some(id) = msg.get("metaResume").and_then(|m| m.get("id")).and_then(Value::as_str) {
                            ws.send(Message::Text(
                                json!({ "v": 0, "t": "meta_live", "thread": tid_srv, "id": id, "meta": empty_meta_cursor() }).to_string().into(),
                            )).await.unwrap();
                        }

                        if conn == 1 {
                            // Push streaming deltas: out-of-order + replay + reasoning + unauthorized + wrong-key!
                            for f in [&frm_idx2, &frm_replay, &frm_idx0, &frm_idx1, &frm_reason, &frm_unauth, &frm_wrong_key] {
                                ws.send(Message::Text(f.to_string().into())).await.unwrap();
                            }
                            // Wait for test to observe live streaming before sending authoritative final record!
                            let mut rx = phase_rx.lock().await;
                            let _ = rx.recv().await;
                            ws.send(Message::Text(serde_json::to_string(&r3_final).unwrap().into())).await.unwrap();
                            ws.send(Message::Text(frm_late_after_final.to_string().into())).await.unwrap();

                            // Wait for test to verify clean final handoff, then test interrupted turn!
                            let _ = rx.recv().await;
                            ws.send(Message::Text(serde_json::to_string(&r4_int_start).unwrap().into())).await.unwrap();
                            ws.send(Message::Text(frm_turn2.to_string().into())).await.unwrap();
                            let _ = rx.recv().await;
                            ws.send(Message::Text(serde_json::to_string(&r5_int_end).unwrap().into())).await.unwrap();
                            let _ = rx.recv().await;
                            // Drop connection to test disconnect cleanup cleanly
                            let _ = ws.close(None).await;
                            break;
                        }
                    }
                    _ => {}
                }
            }
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let creds = Arc::new(MemoryCredentialStore::new());
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: creds,
        relay_url: ws_url.clone(),
        account_id: Some(account_id.clone()),
        email: Some("stream@bosun.test".into()),
        device_identity: Some(client_id.clone()),
        ..Default::default()
    })
    .unwrap();
    engine
        .dispatch(ClientAction::ConnectLiveRelay { relay_url: ws_url })
        .await
        .unwrap();

    // 1. Verify out-of-order idx assembled cleanly as "Hello streaming world!", replay & spoof ignored, reasoning visible!
    wait_until(Duration::from_secs(5), || {
        let details = engine.all_thread_details();
        let Some(d) = details.get(&tid) else {
            return false;
        };
        let has_stream = d.timeline.iter().any(|it| {
            matches!(
                it,
                TimelineItemView::AssistantMessage {
                    id,
                    markdown,
                    streaming: true,
                    interrupted: false,
                    ..
                } if id == "itm_a1" && markdown == "Hello streaming world!"
            )
        });
        let has_reason = d.timeline.iter().any(|it| {
            matches!(
                it,
                TimelineItemView::Reasoning { id, text, .. }
                    if id == "itm_r1" && text == "Thinking step..."
            )
        });
        has_stream && has_reason && d.is_running
    })
    .await;

    // 2. Deliver authoritative final record + late stale frame -> verify clean replacement, 0 duplicates, 0 spinner!
    phase_tx.send("finalize").unwrap();
    wait_until(Duration::from_secs(5), || {
        let details = engine.all_thread_details();
        let Some(d) = details.get(&tid) else {
            return false;
        };
        d.timeline.iter().any(|it| {
            matches!(
                it,
                TimelineItemView::AssistantMessage {
                    id,
                    markdown,
                    streaming: false,
                    interrupted: false,
                    ..
                } if id == "itm_a1" && markdown == "Final authoritative answer."
            )
        }) && !d.is_running
    })
    .await;
    // Allow late frame time to be processed and confirm it did NOT resurrect streaming or append text.
    tokio::time::sleep(Duration::from_millis(80)).await;
    let detail = engine.all_thread_details().remove(&tid).unwrap();
    let a1_items: Vec<_> = detail
        .timeline
        .iter()
        .filter(|it| matches!(it, TimelineItemView::AssistantMessage { id, .. } if id == "itm_a1"))
        .collect();
    assert_eq!(a1_items.len(), 1, "must have exactly one itm_a1 item");
    assert!(matches!(
        a1_items[0],
        TimelineItemView::AssistantMessage {
            markdown,
            streaming: false,
            ..
        } if markdown == "Final authoritative answer."
    ));

    // 3. Start turn 2, see partial stream, then interrupt -> interrupted: true, streaming: false, partial preserved!
    phase_tx.send("turn2").unwrap();
    wait_until(Duration::from_secs(5), || {
        engine
            .all_thread_details()
            .get(&tid)
            .is_some_and(|d| {
                d.timeline.iter().any(|it| {
                    matches!(
                        it,
                        TimelineItemView::AssistantMessage {
                            id,
                            markdown,
                            streaming: true,
                            ..
                        } if id == "itm_a2" && markdown == "Partial before stop"
                    )
                })
            })
    })
    .await;

    phase_tx.send("interrupt").unwrap();
    wait_until(Duration::from_secs(5), || {
        engine
            .all_thread_details()
            .get(&tid)
            .is_some_and(|d| {
                d.timeline.iter().any(|it| {
                    matches!(
                        it,
                        TimelineItemView::AssistantMessage {
                            id,
                            markdown,
                            streaming: false,
                            interrupted: true,
                            ..
                        } if id == "itm_a2" && markdown == "Partial before stop"
                    )
                }) && !d.is_running
            })
    })
    .await;

    phase_tx.send("done").unwrap();
    engine.disconnect_relay();
    server.abort();
}

#[tokio::test]
async fn multipage_pagination_mid_sync_reconnect_and_stall_loop_guard() {
    let client_id = create_device(DeviceRole::Client);
    let mut machines = vec![
        create_device(DeviceRole::Machine),
        create_device(DeviceRole::Machine),
        create_device(DeviceRole::Machine),
    ];
    machines.sort_by(|a, b| a.device.cmp(&b.device));
    let m1 = machines[0].clone();
    let m2 = machines[1].clone();
    let m3 = machines[2].clone();

    let bundle =
        create_local_identity_bundle(&m1, Some(client_id.clone()), 1_765_200_000_000).unwrap();
    let account_id = bundle.account.clone();
    let mut list = DeviceList::new(&account_id).unwrap();
    for entry in &bundle.entries {
        list.append(entry).unwrap();
    }
    let add_m2 = build_add_entry(
        &list,
        &client_id.device,
        &client_id.sign_seed,
        &join_request(&m2, &account_id),
        1_765_200_000_010,
    )
    .unwrap();
    list.append(&add_m2).unwrap();
    let add_m3 = build_add_entry(
        &list,
        &client_id.device,
        &client_id.sign_seed,
        &join_request(&m3, &account_id),
        1_765_200_000_020,
    )
    .unwrap();
    list.append(&add_m3).unwrap();
    let mut all_devs = bundle.entries.clone();
    all_devs.push(add_m2);
    all_devs.push(add_m3);

    // Build discoveries for m1, m2, m3 (3 pages of 1 each with string author cursors!)
    let mut discs = Vec::new();
    for (idx, m) in [&m1, &m2, &m3].iter().enumerate() {
        let env = build_discovery(
            &account_id,
            m,
            1,
            "k1",
            &bundle.account_key_secret,
            &json!({
                "name": format!("Paged Machine {}", idx + 1),
                "os": "Linux",
                "at": 1_765_200_001_000_i64 + idx as i64,
                "runtimes": [{ "id": "claude", "installed": true, "login": "logged_in", "healthy": true }],
                "projects": []
            }),
            None,
        )
        .unwrap();
        discs.push((m.device.clone(), serde_json::to_value(env).unwrap()));
    }

    // Build 3 grants (page 1: account grant, page 2: thread on m1, page 3: thread on last-page m3!)
    let acct_grant = bundle
        .grants
        .iter()
        .find(|g| g["to"].as_str() == Some(client_id.device.as_str()))
        .unwrap()
        .clone();
    let n1 = b64u(&random_bytes::<16>());
    let t1 = thread_id_of(&account_id, &m1.device, &n1).unwrap();
    let k1 = random_bytes::<32>();
    let g1 = build_thread_grant(
        &commit_thread_key(&account_id, &t1, &n1, "k1", k1, 0, &m1).unwrap(),
        &list,
        &m1,
    )
    .unwrap()
    .into_iter()
    .find(|g| g["to"].as_str() == Some(client_id.device.as_str()))
    .unwrap();

    let n3 = b64u(&random_bytes::<16>());
    let t3 = thread_id_of(&account_id, &m3.device, &n3).unwrap();
    let k3 = random_bytes::<32>();
    let g3 = build_thread_grant(
        &commit_thread_key(&account_id, &t3, &n3, "k1", k3, 0, &m3).unwrap(),
        &list,
        &m3,
    )
    .unwrap()
    .into_iter()
    .find(|g| g["to"].as_str() == Some(client_id.device.as_str()))
    .unwrap();

    let (t3_rec, _) = build_record(
        &t3,
        0,
        1,
        &genesis_hash(),
        &RecordBody {
            item: "itm_last_page".into(),
            kind: "thread".into(),
            run: None,
            ts: now_ms() as i64,
            status: "completed".into(),
            data: json!({ "title": "Last-Page Thread on M3", "runtime": "claude", "mode": "auto_edit" }),
            native: None,
        },
        "k1",
        &k3,
        &m3,
        None,
    )
    .unwrap();

    let all_grants = vec![(1u64, acct_grant), (2u64, g1), (3u64, g3)];
    // 0 = normal multi-page, 1 = stall devs_end, 2 = complete devs_end then stall grants_end & discs_end
    let stall_phase = Arc::new(std::sync::atomic::AtomicU8::new(0));
    let req_counts = Arc::new(Mutex::new(HashMap::<String, usize>::new()));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{addr}/ws");
    let client_dev = client_id.device.clone();
    let acc_clone = account_id.clone();
    let t3_clone = t3.clone();
    let stall_clone = stall_phase.clone();
    let counts_clone = req_counts.clone();

    let m3_dev = m3.device.clone();
    let server = tokio::spawn(async move {
        let mut conn = 0usize;
        while let Ok((stream, _)) = listener.accept().await {
            conn += 1;
            let mut ws = accept_async(stream).await.unwrap();
            let _ = ws.next().await; // hello
            ws.send(Message::Text(
                json!({ "v": 0, "t": "challenge", "nonce": b64u(&random_bytes::<32>()), "relay": "relay.local.test", "at": 1_765_000_000_000_i64 })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
            let _ = ws.next().await; // auth
            ws.send(Message::Text(
                json!({ "v": 0, "t": "welcome", "device": client_dev, "online": [m1.device, m2.device, m3.device], "metaResume": true }).to_string().into(),
            )).await.unwrap();

            while let Some(Ok(Message::Text(txt))) = ws.next().await {
                let msg: Value = serde_json::from_str(&txt).unwrap();
                let t = msg["t"].as_str().unwrap_or("").to_owned();
                *counts_clone.lock().unwrap().entry(t.clone()).or_insert(0) += 1;
                match t.as_str() {
                    "devs" => {
                        let after = msg["after"].as_u64().unwrap_or(0);
                        let phase = stall_clone.load(std::sync::atomic::Ordering::SeqCst);
                        if phase == 1 {
                            // Zero-progress stall bug: returns more=true with next==after!
                            ws.send(Message::Text(
                                json!({ "v": 0, "t": "devs_end", "account": acc_clone, "after": after, "count": 0, "next": after, "more": true, "head": all_devs.len() })
                                    .to_string().into(),
                            )).await.unwrap();
                            continue;
                        }
                        let page: Vec<_> = all_devs
                            .iter()
                            .filter(|e| e["seq"].as_u64().unwrap_or(0) > after)
                            .take(2)
                            .collect();
                        let next = page.last().and_then(|e| e["seq"].as_u64()).unwrap_or(after);
                        let more = next < all_devs.len() as u64;
                        for e in page {
                            ws.send(Message::Text(e.to_string().into())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "devs_end", "account": acc_clone, "after": after, "count": 2, "next": next, "more": more, "head": all_devs.len() })
                                .to_string().into(),
                        )).await.unwrap();
                    }
                    "grants" => {
                        let after = msg["after"].as_u64().unwrap_or(0);
                        if stall_clone.load(std::sync::atomic::Ordering::SeqCst) == 2 {
                            ws.send(Message::Text(
                                json!({ "v": 0, "t": "grants_end", "count": 0, "next": after, "more": true }).to_string().into(),
                            )).await.unwrap();
                            continue;
                        }
                        let page: Vec<_> = all_grants.iter().filter(|(n, _)| *n > after).take(1).collect();
                        let next = page.last().map(|(n, _)| *n).unwrap_or(after);
                        let more = next < all_grants.len() as u64;
                        for (_, g) in page {
                            ws.send(Message::Text(g.to_string().into())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "grants_end", "count": 1, "next": next, "more": more }).to_string().into(),
                        )).await.unwrap();
                        // Drop socket mid-pagination on connection #1 right after page 1 of grants!
                        if conn == 1 && next == 1 {
                            let _ = ws.close(None).await;
                            break;
                        }
                    }
                    "discs" => {
                        let after = msg.get("after").and_then(Value::as_str);
                        if stall_clone.load(std::sync::atomic::Ordering::SeqCst) == 2 {
                            ws.send(Message::Text(
                                json!({ "v": 0, "t": "discs_end", "account": acc_clone, "count": 0, "next": after.unwrap_or(""), "more": true }).to_string().into(),
                            )).await.unwrap();
                            continue;
                        }
                        let page: Vec<_> = discs
                            .iter()
                            .filter(|(author, _)| after.is_none_or(|a| author.as_str() > a))
                            .take(1)
                            .collect();
                        let next = page.last().map(|(a, _)| a.as_str()).unwrap_or("");
                        let more = page.last().is_some_and(|(a, _)| a != &m3.device);
                        for (_, d) in page {
                            ws.send(Message::Text(d.to_string().into())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "discs_end", "account": acc_clone, "count": 1, "next": next, "more": more }).to_string().into(),
                        )).await.unwrap();
                    }
                    "sub" => {
                        if msg["thread"].as_str() == Some(t3_clone.as_str()) {
                            ws.send(Message::Text(serde_json::to_string(&t3_rec).unwrap().into())).await.unwrap();
                            ws.send(Message::Text(
                                json!({ "v": 0, "t": "page_end", "thread": t3_clone, "epoch": 0, "next": 1, "more": false }).to_string().into(),
                            )).await.unwrap();
                        }
                    }
                    _ => {}
                }
            }
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let creds = Arc::new(MemoryCredentialStore::new());
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: creds,
        relay_url: ws_url.clone(),
        account_id: Some(account_id.clone()),
        email: Some("paged@bosun.test".into()),
        device_identity: Some(client_id.clone()),
        ..Default::default()
    })
    .unwrap();
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();

    // Survives mid-pagination disconnect and receives ALL 3 machines + last-page m3 thread!
    wait_until(Duration::from_secs(6), || {
        let st = engine.state();
        st.machines.len() == 3
            && st.machines.iter().any(|m| m.id == m3_dev && m.name == "Paged Machine 3")
            && st.threads.iter().any(|t| t.id == t3 && t.title == "Last-Page Thread on M3")
    })
    .await;
    assert_eq!(engine.state().machines.len(), 3, "zero duplicate machines");
    assert_eq!(
        engine.state().threads.iter().filter(|t| t.id == t3).count(),
        1,
        "zero duplicate threads"
    );

    // Now test zero-progress stall guard for BOTH devs_end (phase 1) AND grants_end/discs_end (phase 2),
    // strictly asserting exact count == 1 so 0 requests can never falsely pass!
    engine.disconnect_relay();
    stall_phase.store(1, std::sync::atomic::Ordering::SeqCst);
    req_counts.lock().unwrap().clear();
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    wait_until(Duration::from_secs(3), || {
        *req_counts.lock().unwrap().get("devs").unwrap_or(&0) >= 1
    })
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        *req_counts.lock().unwrap().get("devs").unwrap_or(&0),
        1,
        "devs pagination must refuse zero-progress infinite loop"
    );

    engine.disconnect_relay();
    stall_phase.store(2, std::sync::atomic::Ordering::SeqCst);
    req_counts.lock().unwrap().clear();
    engine
        .dispatch(ClientAction::ConnectLiveRelay { relay_url: ws_url })
        .await
        .unwrap();
    wait_until(Duration::from_secs(3), || {
        let c = req_counts.lock().unwrap();
        *c.get("grants").unwrap_or(&0) >= 1 && *c.get("discs").unwrap_or(&0) >= 1
    })
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let counts = req_counts.lock().unwrap().clone();
    assert_eq!(
        *counts.get("devs").unwrap_or(&0),
        1,
        "devs should complete in 1 incremental request: {counts:?}"
    );
    assert_eq!(
        *counts.get("grants").unwrap_or(&0),
        1,
        "grants pagination must refuse zero-progress infinite loop: {counts:?}"
    );
    assert_eq!(
        *counts.get("discs").unwrap_or(&0),
        1,
        "discs pagination must refuse zero-progress infinite loop: {counts:?}"
    );

    engine.disconnect_relay();
    server.abort();
}

#[tokio::test]
async fn bidirectional_meta_offline_queue_conflict_and_revoked_device_readonly_cache() {
    let client_a = create_device(DeviceRole::Client);
    let client_b = create_device(DeviceRole::Client);
    let machine_id = create_device(DeviceRole::Machine);
    let bundle =
        create_local_identity_bundle(&machine_id, Some(client_a.clone()), 1_765_300_000_000)
            .unwrap();
    let account_id = bundle.account.clone();
    let mut list = DeviceList::new(&account_id).unwrap();
    for entry in &bundle.entries {
        list.append(entry).unwrap();
    }
    let add_b = build_add_entry(
        &list,
        &client_a.device,
        &client_a.sign_seed,
        &join_request(&client_b, &account_id),
        1_765_300_000_010,
    )
    .unwrap();
    list.append(&add_b).unwrap();
    let mut all_devs = bundle.entries.clone();
    all_devs.push(add_b);

    let tnonce = b64u(&random_bytes::<16>());
    let tid = thread_id_of(&account_id, &machine_id.device, &tnonce).unwrap();
    let tkey = random_bytes::<32>();
    let committed =
        commit_thread_key(&account_id, &tid, &tnonce, "k1", tkey, 0, &machine_id).unwrap();
    let tgrants = build_thread_grant(&committed, &list, &machine_id).unwrap();
    let client_a_grant = tgrants
        .into_iter()
        .find(|g| g["to"].as_str() == Some(client_a.device.as_str()))
        .unwrap();
    let acct_grant = bundle
        .grants
        .iter()
        .find(|g| g["to"].as_str() == Some(client_a.device.as_str()))
        .unwrap()
        .clone();

    let (r1, h1) = build_record(
        &tid,
        0,
        1,
        &genesis_hash(),
        &RecordBody {
            item: "itm_m_thr".into(),
            kind: "thread".into(),
            run: None,
            ts: now_ms() as i64,
            status: "completed".into(),
            data: json!({ "title": "Meta Sync Thread", "runtime": "claude", "mode": "auto_edit" }),
            native: None,
        },
        "k1",
        &tkey,
        &machine_id,
        None,
    )
    .unwrap();
    let (r2, _) = build_record(
        &tid,
        0,
        2,
        &h1,
        &RecordBody {
            item: "itm_m_msg".into(),
            kind: "assistant_message".into(),
            run: None,
            ts: now_ms() as i64,
            status: "completed".into(),
            data: json!({ "text": "Hello meta thread" }),
            native: None,
        },
        "k1",
        &tkey,
        &machine_id,
        None,
    )
    .unwrap();

    // Pre-build a forged meta signed by MACHINE role (MUST be rejected!) and a valid higher-HLC meta by client_b!
    let forged_machine_meta = serde_json::to_string(
        &build_meta(
            &tid,
            "k1",
            &tkey,
            &machine_id,
            &MetaUpdate {
                field: "archived".into(),
                value: json!(true),
                hlc: Hlc {
                    wall: now_ms() + 10_000,
                    n: 0,
                    dev: machine_id.device.clone(),
                },
            },
            None,
        )
        .unwrap(),
    )
    .unwrap();

    let remote_unpin_meta = serde_json::to_string(
        &build_meta(
            &tid,
            "k1",
            &tkey,
            &client_b,
            &MetaUpdate {
                field: "pinned".into(),
                value: json!(false),
                hlc: Hlc {
                    wall: now_ms() + 5_000,
                    n: 5,
                    dev: client_b.device.clone(),
                },
            },
            None,
        )
        .unwrap(),
    )
    .unwrap();

    let revoke_client_a = build_revoke_entry(
        &list,
        &client_b.device,
        &client_b.sign_seed,
        &client_a.device,
        1_765_300_050_000,
        vec![],
    )
    .unwrap();

    let received_client_metas = Arc::new(Mutex::new(Vec::<MetaUpdate>::new()));
    let push_revoke = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{addr}/ws");
    let client_a_dev = client_a.device.clone();
    let client_a_sign = client_a.sign_public;
    let acc_clone = account_id.clone();
    let tid_clone = tid.clone();
    let rec_metas_clone = received_client_metas.clone();
    let push_revoke_clone = push_revoke.clone();

    let server = tokio::spawn(async move {
        let mut cursor = empty_meta_cursor();
        let mut sent_remote_conflict = false;
        while let Ok((stream, _)) = listener.accept().await {
            let mut ws = accept_async(stream).await.unwrap();
            let _ = ws.next().await; // hello
            ws.send(Message::Text(
                json!({ "v": 0, "t": "challenge", "nonce": b64u(&random_bytes::<32>()), "relay": "relay.local.test", "at": 1_765_000_000_000_i64 })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
            let _ = ws.next().await; // auth
            ws.send(Message::Text(
                json!({ "v": 0, "t": "welcome", "device": client_a_dev, "online": [], "metaResume": true }).to_string().into(),
            )).await.unwrap();

            let mut sub_id = String::new();
            while let Some(Ok(Message::Text(txt))) = ws.next().await {
                let msg: Value = serde_json::from_str(&txt).unwrap();
                match msg["t"].as_str() {
                    Some("devs") => {
                        let after = msg["after"].as_u64().unwrap_or(0);
                        let mut devs = all_devs.clone();
                        if push_revoke_clone.load(std::sync::atomic::Ordering::SeqCst) {
                            devs.push(revoke_client_a.clone());
                        }
                        for e in &devs {
                            if e["seq"].as_u64().unwrap_or(0) > after {
                                ws.send(Message::Text(e.to_string().into())).await.unwrap();
                            }
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "devs_end", "account": acc_clone, "after": after, "count": devs.len(), "next": devs.len(), "more": false, "head": devs.len() })
                                .to_string().into(),
                        )).await.unwrap();
                    }
                    Some("grants") => {
                        if msg["after"].as_u64().unwrap_or(0) == 0 {
                            ws.send(Message::Text(acct_grant.to_string().into())).await.unwrap();
                            ws.send(Message::Text(client_a_grant.to_string().into())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "grants_end", "count": 2, "next": 2, "more": false }).to_string().into(),
                        )).await.unwrap();
                    }
                    Some("discs") => {
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "discs_end", "account": acc_clone, "count": 0, "next": "", "more": false }).to_string().into(),
                        )).await.unwrap();
                    }
                    Some("sub") => {
                        let after = msg["after"].as_u64().unwrap_or(0);
                        if after < 1 {
                            ws.send(Message::Text(serde_json::to_string(&r1).unwrap().into())).await.unwrap();
                        }
                        if after < 2 {
                            ws.send(Message::Text(serde_json::to_string(&r2).unwrap().into())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "page_end", "thread": tid_clone, "epoch": 0, "next": 2, "more": false }).to_string().into(),
                        )).await.unwrap();
                        if let Some(id) = msg.get("metaResume").and_then(|m| m.get("id")).and_then(Value::as_str) {
                            sub_id = id.to_owned();
                            ws.send(Message::Text(
                                json!({ "v": 0, "t": "meta_live", "thread": tid_clone, "id": sub_id, "meta": cursor }).to_string().into(),
                            )).await.unwrap();
                        }
                    }
                    Some("meta") => {
                        // Verify the Rust desktop outbound flat MetaEnvelope!
                        let env = parse_meta_envelope(&msg).unwrap();
                        let opened: MetaUpdate = open_meta(&env, &client_a_sign, &tkey).unwrap();
                        rec_metas_clone.lock().unwrap().push(opened.clone());
                        let digest = meta_envelope_digest(txt.as_bytes());
                        let prev_cursor = cursor.clone();
                        cursor = extend_meta_cursor(&acc_clone, &tid_clone, &cursor, &digest).unwrap();
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "meta_stored", "thread": tid_clone, "digest": digest, "at": cursor }).to_string().into(),
                        )).await.unwrap();
                        ws.send(Message::Text(txt.clone())).await.unwrap();
                        ws.send(Message::Text(
                            json!({ "v": 0, "t": "meta_page_end", "thread": tid_clone, "id": sub_id, "after": prev_cursor, "next": cursor, "head": cursor, "count": 1 }).to_string().into(),
                        )).await.unwrap();

                        // After receiving the offline-queued pinned=true, send forged machine meta + valid higher-HLC unpin!
                        if opened.field == "pinned" && !sent_remote_conflict {
                            sent_remote_conflict = true;
                            for raw in [&forged_machine_meta, &remote_unpin_meta] {
                                let d = meta_envelope_digest(raw.as_bytes());
                                let before = cursor.clone();
                                cursor = extend_meta_cursor(&acc_clone, &tid_clone, &cursor, &d).unwrap();
                                ws.send(Message::Text(raw.clone().into())).await.unwrap();
                                ws.send(Message::Text(
                                    json!({ "v": 0, "t": "meta_page_end", "thread": tid_clone, "id": sub_id, "after": before, "next": cursor, "head": cursor, "count": 1 }).to_string().into(),
                                )).await.unwrap();
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let creds = Arc::new(MemoryCredentialStore::new());
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: creds.clone(),
        relay_url: ws_url.clone(),
        account_id: Some(account_id.clone()),
        email: Some("meta@bosun.test".into()),
        device_identity: Some(client_a.clone()),
        ..Default::default()
    })
    .unwrap();
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();

    // Wait for thread sync (unread = 1 because r2 assistant_message hasn't been read yet).
    wait_until(Duration::from_secs(5), || {
        engine.state().threads.iter().any(|t| t.id == tid && t.unread_count == 1)
    })
    .await;

    // Disconnect -> mutate pinned=true AND mark read OFFLINE!
    engine.disconnect_relay();
    assert_eq!(engine.state().connection_state, ConnectionState::Disconnected);
    engine
        .dispatch(ClientAction::SetThreadPinned {
            thread_id: tid.clone(),
            pinned: true,
        })
        .await
        .unwrap();
    engine
        .dispatch(ClientAction::MarkThreadRead {
            thread_id: tid.clone(),
        })
        .await
        .unwrap();
    let offline_thr = engine.state().threads.into_iter().find(|t| t.id == tid).unwrap();
    assert!(offline_thr.pinned);
    assert_eq!(offline_thr.unread_count, 0);

    // Reconnect -> offline queued updates flush to relay, forged machine archive is rejected, higher-HLC remote unpin wins!
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    wait_until(Duration::from_secs(5), || {
        let thr = engine.state().threads.into_iter().find(|t| t.id == tid);
        thr.is_some_and(|t| !t.pinned && !t.archived && t.unread_count == 0)
            && received_client_metas.lock().unwrap().len() >= 2
    })
    .await;
    {
        let sent = received_client_metas.lock().unwrap();
        assert!(sent.iter().any(|u| u.field == "pinned" && u.value == json!(true)));
        assert!(sent.iter().any(|u| {
            u.field == "readUpTo"
                && serde_json::from_value::<ReadPosition>(u.value.clone()).ok()
                    == Some(ReadPosition { epoch: 0, seq: 2 })
        }));
    }

    // Revoke local device client_a -> reconnect receives revoke -> cold restart keeps cached thread read-only & blocks writes!
    engine.disconnect_relay();
    push_revoke.store(true, std::sync::atomic::Ordering::SeqCst);
    engine
        .dispatch(ClientAction::ConnectLiveRelay {
            relay_url: ws_url.clone(),
        })
        .await
        .unwrap();
    wait_until(Duration::from_secs(5), || {
        // Once revoked, SetThreadPinned immediately returns DeviceRevoked.
        engine
            .state()
            .toasts
            .iter()
            .any(|t| t.title.contains("已撤销") || t.title.contains("撤销"))
            || engine.state().threads.iter().any(|t| t.id == tid)
    })
    .await;
    // Wait briefly for revoke dev entry to land & persist
    tokio::time::sleep(Duration::from_millis(120)).await;
    let revoke_err = engine
        .dispatch(ClientAction::SetThreadPinned {
            thread_id: tid.clone(),
            pinned: true,
        })
        .await
        .unwrap_err();
    assert!(
        matches!(revoke_err, EngineError::DeviceRevoked(ref d) if d == &client_a.device),
        "revoked local device must fail writes with DeviceRevoked, got: {revoke_err:?}"
    );
    engine.disconnect_relay();
    drop(engine);
    tokio::time::sleep(Duration::from_millis(80)).await;

    // Cold restart after revocation: cached thread MUST STILL BE VISIBLE READ-ONLY, writes still rejected!
    let cold_revoked = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: creds.clone(),
        relay_url: ws_url.clone(),
        account_id: None,
        email: None,
        device_identity: None,
        ..Default::default()
    })
    .unwrap();
    assert!(
        cold_revoked.state().threads.iter().any(|t| t.id == tid),
        "revoked cold restart must preserve read-only cached threads"
    );
    let cold_write_err = cold_revoked
        .dispatch(ClientAction::SetThreadArchived {
            thread_id: tid.clone(),
            archived: true,
        })
        .await
        .unwrap_err();
    assert!(matches!(cold_write_err, EngineError::DeviceRevoked(_)));
    drop(cold_revoked);

    // Corrupt cached sync.devs.v0 in SQLCipher -> cold restart recovers cleanly without deleting user threads!
    let store = LocalStore::open(dir.path(), creds.as_ref()).unwrap();
    store
        .set_setting(Some(&account_id), "sync.devs.v0", json!([{ "corrupted": 1 }]))
        .unwrap();
    drop(store);

    let recovered = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: creds,
        relay_url: ws_url,
        account_id: None,
        email: None,
        device_identity: None,
        ..Default::default()
    })
    .unwrap();
    assert!(
        recovered.state().threads.iter().any(|t| t.id == tid),
        "corrupted sync.devs.v0 cache must NOT wipe user threads"
    );

    server.abort();
}
