//! Golden vector parity tests against `packages/identity/vectors.json` + protocol envelope tests.

use bosun_crypto::{
    account_from_entropy, b64u, canonicalize_value, from_b64u, genesis_hash, key_commit,
    open_sealed_box, parse_recovery_code, thread_id_of,
};
use bosun_protocol::*;
use serde_json::{Value, json};

fn vectors() -> Value {
    let v: Value =
        serde_json::from_str(include_str!("../../../../../packages/identity/vectors.json"))
            .expect("packages/identity/vectors.json must parse");
    assert_eq!(v["version"], 2);
    v
}

fn s(v: &Value) -> &str {
    v.as_str().expect("string")
}

fn hex_arr<const N: usize>(v: &Value) -> [u8; N] {
    hex::decode(s(v))
        .expect("hex")
        .try_into()
        .expect("exact len")
}

#[test]
fn recovery_and_devices_match_identity_vectors() {
    let v = vectors();
    let r = &v["recovery"];
    let (entropy, acc_opt) = parse_recovery_code(s(&r["code"])).unwrap();
    assert!(acc_opt.is_none());
    assert_eq!(entropy, hex_arr::<16>(&r["entropy"]));

    let acc = account_from_entropy(&entropy, None).unwrap();
    assert_eq!(acc.account, s(&r["account"]));
    assert_eq!(hex::encode(acc.root_seed), s(&r["rootSeed"]));
    assert_eq!(hex::encode(acc.root_public), s(&r["rootPublicKey"]));
    assert_eq!(hex::encode(acc.rbox_secret), s(&r["rboxSecretKey"]));
    assert_eq!(hex::encode(acc.rbox_public), s(&r["rboxPublicKey"]));

    for (_name, dev) in v["devices"].as_object().unwrap() {
        let role = match s(&dev["role"]) {
            "client" => DeviceRole::Client,
            "machine" => DeviceRole::Machine,
            other => panic!("unknown role {other}"),
        };
        let id = device_from_secrets(
            role,
            hex_arr::<32>(&dev["signSeed"]),
            hex_arr::<32>(&dev["boxSecretKey"]),
        );
        assert_eq!(id.device, s(&dev["device"]));
        assert_eq!(hex::encode(id.sign_public), s(&dev["signPublicKey"]));
        assert_eq!(hex::encode(id.box_public), s(&dev["boxPublicKey"]));
    }
}

#[test]
fn device_list_hashes_checkpoints_recovery_and_cutoff_match_vectors() {
    let v = vectors();
    let dl = &v["deviceList"];
    let account = s(&dl["account"]);
    let entries = dl["entries"].as_array().unwrap();
    let list = DeviceList::verify(account, entries, None).unwrap();

    let expected_hashes: Vec<&str> = dl["hashes"].as_array().unwrap().iter().map(s).collect();
    let computed_hashes: Vec<String> = entries
        .iter()
        .map(|e| b64u(&entry_hash(e).unwrap()))
        .collect();
    assert_eq!(computed_hashes, expected_hashes);
    assert_eq!(b64u(&list.head().unwrap().1), *expected_hashes.last().unwrap());

    let active_clients: Vec<&str> = list
        .active_devices(Some(DeviceRole::Client))
        .into_iter()
        .map(|d| d.device.as_str())
        .collect();
    let expected_clients: Vec<&str> = dl["active"]["client"]
        .as_array()
        .unwrap()
        .iter()
        .map(s)
        .collect();
    assert_eq!(active_clients, expected_clients);

    let mut active_machines: Vec<&str> = list
        .active_devices(Some(DeviceRole::Machine))
        .into_iter()
        .map(|d| d.device.as_str())
        .collect();
    active_machines.sort();
    let mut expected_machines: Vec<&str> = dl["active"]["machine"]
        .as_array()
        .unwrap()
        .iter()
        .map(s)
        .collect();
    expected_machines.sort();
    assert_eq!(active_machines, expected_machines);

    for revoked in dl["revoked"].as_array().unwrap() {
        assert!(!list.is_active(s(revoked)));
    }

    let ak_key = s(&dl["accountKey"]["key"]);
    let ak_secret = hex_arr::<32>(&dl["accountKey"]["secret"]);
    let ak_commit = s(&dl["accountKey"]["commit"]);
    assert_eq!(key_commit(&ak_secret), ak_commit);
    assert_eq!(list.account_key_commit(ak_key), Some(ak_commit));

    let ckpt = list.checkpoint().unwrap();
    assert_eq!(ckpt.account, s(&dl["checkpoint"]["account"]));
    assert_eq!(ckpt.seq, dl["checkpoint"]["seq"].as_u64().unwrap());
    assert_eq!(ckpt.hash, s(&dl["checkpoint"]["hash"]));

    // Recovery add
    let mut with_recovery = list.clone();
    with_recovery.append(&v["recoveryAdd"]).unwrap();
    assert_eq!(
        with_recovery
            .get(s(&v["recoveryAdd"]["device"]))
            .unwrap()
            .added_by,
        account
    );

    // Writer revoke with cutoff
    let mut with_revoke = list;
    with_revoke.append(&v["writerRevokeWithCutoff"]).unwrap();
    let cutoff = with_revoke
        .cutoff(s(&v["devices"]["mini"]["device"]), s(&v["thread"]["id"]))
        .unwrap();
    assert_eq!(cutoff.seq, 2);
}

#[test]
fn invalid_device_list_vectors_fail_with_exact_error_codes() {
    let v = vectors();
    let account = s(&v["deviceList"]["account"]);

    for case in v["deviceListInvalid"].as_array().unwrap() {
        let name = s(&case["name"]);
        let entries = case["entries"].as_array().unwrap();
        let trusted = case.get("trusted").and_then(Value::as_object).map(|t| ListCheckpoint {
            account: account.to_owned(),
            seq: t["seq"].as_u64().unwrap(),
            hash: s(&t["hash"]).to_owned(),
        });
        let err = DeviceList::verify(account, entries, trusted.as_ref())
            .expect_err(&format!("case {name} must fail"));
        assert_eq!(err.code(), s(&case["error"]), "case {name}");
    }
}

#[test]
fn thread_key_grant_and_discovery_match_identity_vectors() {
    let v = vectors();
    let account = s(&v["deviceList"]["account"]);
    let entries = v["deviceList"]["entries"].as_array().unwrap();
    let list = DeviceList::verify(account, entries, None).unwrap();

    // Thread ID & writer key commitment
    let t = &v["thread"];
    let tid = thread_id_of(
        s(&t["descriptor"]["account"]),
        s(&t["descriptor"]["writer"]),
        s(&t["descriptor"]["nonce"]),
    )
    .unwrap();
    assert_eq!(tid, s(&t["id"]));
    let secret = hex_arr::<32>(&t["secret"]);
    assert_eq!(key_commit(&secret), s(&t["commit"]));
    verify_key_authority(
        &list,
        s(&t["descriptor"]["account"]),
        &tid,
        s(&t["key"]),
        t["fromEpoch"].as_u64().unwrap(),
        s(&t["commit"]),
        Some(&ThreadKeyAuthority {
            writer: s(&t["descriptor"]["writer"]).to_owned(),
            tnonce: s(&t["descriptor"]["nonce"]).to_owned(),
            ksig: s(&t["ksig"]).to_owned(),
        }),
    )
    .unwrap();

    // Grant sealed-box open + Keyring installation
    let mac = &v["devices"]["mac"];
    let reader = device_from_secrets(
        DeviceRole::Client,
        hex_arr::<32>(&mac["signSeed"]),
        hex_arr::<32>(&mac["boxSecretKey"]),
    );
    let grant_env = &v["grant"]["envelope"];
    let raw_body: Value = serde_json::from_slice(
        &open_sealed_box(&reader.box_secret, &from_b64u(s(&grant_env["ct"])).unwrap()).unwrap(),
    )
    .unwrap();
    let mut rest = raw_body.as_object().unwrap().clone();
    let ckpt_val = rest.remove("ckpt").unwrap();
    assert_eq!(
        canonicalize_value(&Value::Object(rest)).unwrap(),
        s(&v["grant"]["bodyWithoutCkpt"])
    );
    assert_eq!(ckpt_val, v["deviceList"]["checkpoint"]);

    let opened = open_grant(grant_env, &list, &reader).unwrap();
    assert_eq!(opened.key, "k1");
    assert_eq!(opened.scope, tid);
    assert_eq!(opened.secret, secret);

    let mut keyring = Keyring::new(account);
    keyring.add_opened_grant(&opened).unwrap();
    assert_eq!(keyring.thread_key(&tid, "k1", 0), Some(&secret));
    assert_eq!(
        keyring.thread_writer(&tid),
        Some(s(&t["descriptor"]["writer"]))
    );

    // Discovery envelope verify + decrypt via Keyring
    let ak_secret = hex_arr::<32>(&v["discovery"]["accountKey"]["secret"]);
    keyring
        .add_key(account, s(&v["discovery"]["accountKey"]["key"]), ak_secret, 0, None)
        .unwrap();
    let (disc_env, inv): (DiscoveryEnvelope, Value) =
        verify_and_open_discovery(&v["discovery"]["envelope"], &list, &keyring).unwrap();
    assert_eq!(disc_env.author, s(&v["devices"]["mini"]["device"]));
    assert_eq!(inv, v["discovery"]["inventory"]);
}

#[test]
fn command_record_frame_meta_hlc_and_permission_narrowing() {
    let client = device_from_secrets(DeviceRole::Client, [0x33u8; 32], [0x44u8; 32]);
    let machine = device_from_secrets(DeviceRole::Machine, [0x11u8; 32], [0x22u8; 32]);

    // Command envelope roundtrip
    let cmd_body = json!({
        "op": "approve",
        "thread": "thr_kb7ymiu3wcpu7zizcejwmk7jzm",
        "requestId": "req_1",
        "decision": "allow_once",
    });
    let cmd = build_command(
        &client,
        &machine.device,
        &machine.box_public,
        "cmd_001",
        &cmd_body,
        None,
        None,
    )
    .unwrap();
    let opened: Value = open_command(&cmd, &client.sign_public, &machine).unwrap();
    assert_eq!(opened, cmd_body);

    // Record envelope + TypedRecordBody
    let tk = [0x77u8; 32];
    let rec_body = RecordBody {
        item: "itm_1".into(),
        kind: "approval_request".into(),
        run: Some("run_1".into()),
        ts: 1_734_000_000_000,
        status: "waiting".into(),
        data: json!({"requestId": "req_1", "tool": "bash", "summary": "cargo test"}),
        native: None,
    };
    let (rec_env, hash) = build_record(
        "thr_kb7ymiu3wcpu7zizcejwmk7jzm",
        0,
        1,
        &genesis_hash(),
        &rec_body,
        "k1",
        &tk,
        &machine,
        None,
    )
    .unwrap();
    let (opened_rec, opened_hash): (RecordBody, [u8; 32]) =
        open_record(&rec_env, &machine.sign_public, &tk).unwrap();
    assert_eq!(opened_hash, hash);
    assert!(matches!(
        opened_rec.typed(),
        TypedRecordBody::ApprovalRequest { tool, .. } if tool == "bash"
    ));

    // Frame replay window check
    let mut replay = FrameReplayWindow::new();
    let f1 = FrameBody {
        kind: "text_delta".into(),
        at: 1_734_000_000_000,
        fctr: FrameCounter {
            boot: b64u(&[0x99u8; 16]),
            n: 1,
        },
        extra: serde_json::Map::new(),
    };
    let f_env = build_frame("thr_1", "k1", &tk, &machine, &f1, None).unwrap();
    let f1_dec: FrameBody = open_frame(&f_env, &machine.sign_public, &tk).unwrap();
    assert_eq!(
        replay.check_and_record("thr_1", &machine.device, &f1_dec, 1_734_000_000_500),
        FrameAcceptStatus::Accepted
    );
    assert_eq!(
        replay.check_and_record("thr_1", &machine.device, &f1_dec, 1_734_000_000_600),
        FrameAcceptStatus::Replay
    );

    // HLC Meta merge & envelope roundtrip
    let mut clock = HlcClock::new(&client.device);
    let h1 = clock.tick(1_000);
    let h2 = clock.tick(1_000);
    assert!(compare_hlc(&h1, &h2).is_lt());
    let mut meta_state = MetaState::default();
    let u1 = MetaUpdate {
        field: "title".into(),
        value: json!("Old Title"),
        hlc: h1,
    };
    let u2 = MetaUpdate {
        field: "title".into(),
        value: json!("New Title"),
        hlc: h2,
    };
    let m_env = build_meta("thr_1", "k1", &tk, &client, &u2, None).unwrap();
    let m_open: MetaUpdate = open_meta(&m_env, &client.sign_public, &tk).unwrap();
    assert!(merge_meta(&mut meta_state, m_open));
    assert!(!merge_meta(&mut meta_state, u1));
    assert_eq!(meta_state.fields["title"].0, json!("New Title"));

    // Permission narrowing invariant
    assert_eq!(
        PermissionMode::strictest(PermissionMode::FullAccess, PermissionMode::ApprovalRequired),
        PermissionMode::ApprovalRequired
    );
    assert_eq!(
        PermissionMode::strictest(PermissionMode::ReadOnly, PermissionMode::AutoEdit),
        PermissionMode::ReadOnly
    );
    assert!(PermissionMode::AutoEdit.within_cap(PermissionMode::FullAccess));
    assert!(!PermissionMode::FullAccess.within_cap(PermissionMode::ApprovalRequired));

    // Relay auth digest parity
    let digest = relay_auth_digest(
        "acc_3uxtsdietc2wdvs2p3s27sleh3",
        &machine.device,
        &RelayAuthChallenge {
            nonce: b64u(&[0xaau8; 32]),
            relay: "https://relay.bosun.test".into(),
            at: 1_734_000_000_000,
        },
        RelayAuthMode::Device,
    )
    .unwrap();
    assert_eq!(
        b64u(&digest),
        "Pz3fwVVQAycm6UZDBuAbNbq5zhvokDOvbsY_PwGoxk8"
    );
}
