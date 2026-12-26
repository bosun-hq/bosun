//! A new sign-in on an account with hundreds of threads. This computer's daemon and the relay both bring records, so the
//! latest one of a thread can come before the others, and most of a long thread before its second one.
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bosun_client_core::{ClientAction, ClientEngine, LiveEngineConfig, MemoryCredentialStore};
use bosun_crypto::{b64u, genesis_hash, random_bytes, thread_id_of};
use bosun_protocol::{
    DeviceIdentity, DeviceList, DeviceRole, RecordBody, build_record, build_thread_grant, commit_thread_key, create_device,
    create_local_identity_bundle,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

const THREADS: usize = 250;
const EARLIER_RECORDS: u64 = 4;
const LONG_THREAD: u64 = 500;
/// Checking the waiting records again for every message takes many times as long.
const LIMIT: Duration = Duration::from_secs(90);
const START: i64 = 1_765_300_000_000;

struct Thread {
    id: String,
    grants: Vec<Value>,
    earlier: Vec<Value>,
    latest: Value,
}

fn thread(account: &str, list: &DeviceList, machine: &DeviceIdentity, n: usize) -> Thread {
    let nonce = b64u(&random_bytes::<16>());
    let id = thread_id_of(account, &machine.device, &nonce).unwrap();
    let key = commit_thread_key(account, &id, &nonce, "k1", random_bytes::<32>(), 0, machine).unwrap();
    let mut prev = genesis_hash();
    let mut record = |epoch: u64, seq: u64| {
        let (item, kind, data) = match (epoch, seq) {
            (0, 1) => ("itm_thread".to_owned(), "thread", json!({ "title": format!("Thread {n}"), "machine": machine.device, "runtime": "codex",
                "mode": "read_only", "model": "m", "project": { "id": "prj_1", "name": "p", "path": "/p" } })),
            (0, _) => (format!("a{seq}"), "assistant_message", json!({ "text": "words" })),
            _ => ("last".to_owned(), "assistant_message", json!({ "text": "the latest" })),
        };
        let body = RecordBody { item, kind: kind.into(), run: None, ts: START, status: "completed".into(), data, native: None };
        let (envelope, hash) = build_record(&id, epoch, seq, &prev, &body, "k1", &key.secret, machine, None).unwrap();
        prev = hash;
        serde_json::to_value(&envelope).unwrap()
    };
    let earlier = (1..=if n == 0 { LONG_THREAD } else { EARLIER_RECORDS }).map(|seq| record(0, seq)).collect();
    let latest = record(1, 1);
    Thread { grants: build_thread_grant(&key, list, machine).unwrap(), id, earlier, latest }
}

async fn serve(listener: TcpListener, account: String, devs: Vec<Value>, grants: Vec<Value>, threads: HashMap<String, Thread>) {
    let (stream, _) = listener.accept().await.unwrap();
    let mut ws = accept_async(stream).await.unwrap();
    let hello = ws.next().await.unwrap().unwrap().into_text().unwrap();
    let hello: Value = serde_json::from_str(&hello).unwrap();
    let mut asked = HashSet::new();
    let mut complete = false;
    let mut out = vec![json!({ "v": 0, "t": "challenge", "nonce": b64u(&random_bytes::<32>()), "relay": "relay.local.test", "at": START })];
    loop {
        for message in out.drain(..) {
            if ws.send(Message::Text(message.to_string().into())).await.is_err() {
                return;
            }
        }
        let Some(Ok(message)) = ws.next().await else { return };
        let Message::Text(text) = message else { continue };
        let msg: Value = serde_json::from_str(&text).unwrap();
        match msg["t"].as_str().unwrap() {
            "auth" => out.push(json!({ "v": 0, "t": "welcome", "device": hello["device"], "online": [], "maxSubscriptions": 4096 })),
            "devs" => {
                out.extend(devs.iter().cloned());
                out.push(json!({ "v": 0, "t": "devs_end", "account": account, "after": msg["after"], "next": devs.len(), "more": false }));
            }
            "grants" => {
                out.extend(grants.iter().cloned());
                out.push(json!({ "v": 0, "t": "grants_end", "next": grants.len(), "more": false }));
            }
            "discs" => out.push(json!({ "v": 0, "t": "discs_end", "account": account, "next": "", "more": false })),
            "sub" => {
                let id = msg["thread"].as_str().unwrap();
                if asked.insert(id.to_owned()) {
                    out.extend([threads[id].earlier[0].clone(), threads[id].latest.clone()]);
                }
                out.push(json!({ "v": 0, "t": "page_end", "thread": id, "epoch": 1, "more": false }));
                if asked.len() == threads.len() && !std::mem::replace(&mut complete, true) {
                    let (long, others): (Vec<_>, Vec<_>) =
                        threads.values().partition(|thread| thread.earlier.len() == LONG_THREAD as usize);
                    out.extend(long[0].earlier[2..].iter().cloned());
                    out.extend(others.iter().flat_map(|thread| thread.earlier[1..].to_vec()));
                    out.push(long[0].earlier[1].clone());
                }
            }
            _ => {}
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn hundreds_of_threads_load_in_reasonable_time() {
    let (desktop, machine) = (create_device(DeviceRole::Client), create_device(DeviceRole::Machine));
    let bundle = create_local_identity_bundle(&machine, Some(desktop.clone()), START as u64).unwrap();
    let list = DeviceList::verify(&bundle.account, &bundle.entries, None).unwrap();
    let threads: Vec<_> = (0..THREADS).map(|n| thread(&bundle.account, &list, &machine, n)).collect();
    let grants = bundle.grants.iter().chain(threads.iter().flat_map(|thread| &thread.grants));
    let grants = grants.filter(|grant| grant["to"] == json!(desktop.device)).cloned().collect();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let threads = threads.into_iter().map(|thread| (thread.id.clone(), thread)).collect();
    tokio::spawn(serve(listener, bundle.account.clone(), bundle.entries, grants, threads));

    let dir = tempfile::tempdir().unwrap();
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.path().to_owned()),
        credentials: Arc::new(MemoryCredentialStore::new()),
        relay_url: url.clone(),
        account_id: Some(bundle.account),
        email: Some("large@bosun.test".into()),
        device_identity: Some(desktop),
        ..Default::default()
    })
    .unwrap();
    let started = Instant::now();
    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: url }).await.unwrap();
    loop {
        let details = engine.all_thread_details();
        let complete = details.values().filter(|detail| detail.timeline.iter().any(|item| item.id() == "last")).count();
        if complete == THREADS {
            break;
        }
        assert!(started.elapsed() < LIMIT, "{complete} of {THREADS} threads after {:?}", started.elapsed());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    println!("{THREADS} threads in {:?}", started.elapsed());
}
