//! Two desktops of one account tell each other what their computers are called.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bosun_client_core::bosun_crypto::{b64u, random_bytes};
use bosun_client_core::bosun_protocol::{
    CommittedKey, DeviceIdentity, DeviceList, DeviceRole, build_add_entry, build_grant,
    create_device, create_local_identity_bundle, join_request, open_grant,
};
use bosun_client_core::device_name::{computer_name, platform_label};
use bosun_client_core::{ClientAction, ClientEngine, LiveEngineConfig, MemoryCredentialStore};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;

struct Relay {
    account: String,
    devs: Vec<Value>,
    grants: Vec<Value>,
    rows: Mutex<Vec<Value>>,
    catch_ups: AtomicUsize,
    live: broadcast::Sender<Value>,
}

async fn serve(stream: TcpStream, relay: Arc<Relay>) {
    let mut ws = accept_async(stream).await.unwrap();
    let mut live = relay.live.subscribe();
    let mut device = Value::Null;
    loop {
        let msg = tokio::select! {
            Ok(row) = live.recv() => {
                if row["author"] != device {
                    let _ = ws.send(Message::Text(row.to_string().into())).await;
                }
                continue;
            }
            incoming = ws.next() => match incoming {
                Some(Ok(Message::Text(text))) => serde_json::from_str::<Value>(&text).unwrap(),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                _ => return,
            },
        };
        let account = &relay.account;
        let replies = match msg["t"].as_str().unwrap() {
            "hello" => {
                device = msg["device"].clone();
                vec![json!({ "v": 0, "t": "challenge", "nonce": b64u(&random_bytes::<32>()), "relay": "relay.local.test", "at": chrono::Utc::now().timestamp_millis() })]
            }
            "auth" => vec![json!({ "v": 0, "t": "welcome", "device": device, "online": [] })],
            "devs" => {
                let after = msg["after"].as_u64().unwrap_or(0);
                let mut out: Vec<Value> = relay.devs.iter().filter(|e| e["seq"].as_u64() > Some(after)).cloned().collect();
                out.push(json!({ "v": 0, "t": "devs_end", "account": account, "after": after, "count": out.len(), "next": relay.devs.len(), "more": false, "head": relay.devs.len() }));
                out
            }
            "grants" => {
                let mut out: Vec<Value> = relay.grants.iter().filter(|g| g["to"] == device).cloned().collect();
                out.push(json!({ "v": 0, "t": "grants_end", "count": out.len(), "next": 0, "more": false }));
                out
            }
            "discs" => vec![json!({ "v": 0, "t": "discs_end", "account": account, "count": 0, "next": "", "more": false })],
            "accts" => {
                relay.catch_ups.fetch_add(1, Ordering::SeqCst);
                let mut out = relay.rows.lock().unwrap().clone();
                out.push(json!({ "v": 0, "t": "accts_end", "account": account, "count": out.len(), "next": "AAAAAAAAAAE", "more": false }));
                out
            }
            "acct" => {
                relay.rows.lock().unwrap().push(msg.clone());
                let _ = relay.live.send(msg);
                vec![]
            }
            _ => vec![],
        };
        for reply in replies {
            let _ = ws.send(Message::Text(reply.to_string().into())).await;
        }
    }
}

async fn connect(relay: &Relay, url: &str, device: &DeviceIdentity, dir: &std::path::Path) -> ClientEngine {
    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(dir.to_owned()),
        credentials: Arc::new(MemoryCredentialStore::new()),
        relay_url: url.to_owned(),
        account_id: Some(relay.account.clone()),
        email: Some("names@bosun.test".into()),
        device_identity: Some(device.clone()),
        local_machine_auto_provision: false,
        ..Default::default()
    })
    .unwrap();
    engine.dispatch(ClientAction::ConnectLiveRelay { relay_url: url.to_owned() }).await.unwrap();
    engine
}

async fn wait_for(engine: &ClientEngine, device: &str, name: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Some(row) = engine.verified_devices().into_iter().find(|d| d["device"] == device && d["name"] == name) {
                return row;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{device} never became {name}: {:?}", engine.verified_devices()))
}

#[tokio::test]
async fn computers_of_one_account_show_their_names() {
    let (first, second) = (create_device(DeviceRole::Client), create_device(DeviceRole::Client));
    let machine = create_device(DeviceRole::Machine);
    let bundle = create_local_identity_bundle(&machine, Some(first.clone()), 1_765_300_000_000).unwrap();
    let mut list = DeviceList::verify(&bundle.account, &bundle.entries, None).unwrap();
    let mut devs = bundle.entries.clone();
    let add = build_add_entry(&list, &first.device, &first.sign_seed, &join_request(&second, &bundle.account), 1_765_300_000_100).unwrap();
    list.append(&add).unwrap();
    devs.push(add);
    let mut grants = bundle.grants.clone();
    let own = grants.iter().find(|g| g["to"] == first.device.as_str()).unwrap();
    let key = open_grant(own, &list, &first).unwrap();
    let key = CommittedKey {
        account: key.account.clone(),
        scope: key.scope.clone(),
        key: key.key.clone(),
        secret: key.secret,
        from_epoch: key.from_epoch,
        commit: key.commit.clone(),
        authority: key.authority.clone(),
    };
    grants.push(build_grant(&key, &second.device, &second.box_public, &first, &list).unwrap());

    let relay = Arc::new(Relay {
        account: bundle.account.clone(),
        devs,
        grants,
        rows: Mutex::default(),
        catch_ups: AtomicUsize::new(0),
        live: broadcast::channel(16).0,
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    tokio::spawn({
        let relay = relay.clone();
        async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serve(stream, relay.clone()));
            }
        }
    });

    let (one, two) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let a = connect(&relay, &url, &first, one.path()).await;
    let unnamed = wait_for(&a, &second.device, "未命名设备").await;
    assert_eq!(unnamed["platform"], "客户端");
    let b = connect(&relay, &url, &second, two.path()).await;
    // The second name arrives live, the first with the catch-up.
    assert_eq!(wait_for(&a, &second.device, &computer_name()).await["platform"], platform_label());
    wait_for(&b, &first.device, &computer_name()).await;

    // Connecting again finds the name in place and writes nothing.
    let asked = || relay.catch_ups.load(Ordering::SeqCst);
    let before = asked();
    b.dispatch(ClientAction::ConnectLiveRelay { relay_url: url }).await.unwrap();
    tokio::time::timeout(Duration::from_secs(8), async {
        while asked() == before {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the names were not read again");
    tokio::time::sleep(Duration::from_millis(200)).await;
    let rows = relay.rows.lock().unwrap().clone();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["rev"] == 1 && row["name"].is_null() && row["value"].is_null()));
}
