use std::sync::Arc;

use bosun_client_core::{
    AuthState, ClientEngine, CredentialKey, CredentialStore, EngineError, LiveEngineConfig, LocalStore,
    LocalStoreError, MemoryCredentialStore,
};
use bosun_protocol::{DeviceRole, create_device};
use serde_json::json;

#[tokio::test]
async fn original_profile_unchanged_when_another_device_opens_same_directory() {
    let db = tempfile::tempdir().unwrap();
    let cred = Arc::new(MemoryCredentialStore::new());
    let account = "acc_desktop_isolated_sync_0000000";
    let original = create_device(DeviceRole::Client);
    let other = create_device(DeviceRole::Client);
    let cfg = |device| LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: Some(account.to_string()),
        email: Some("test@bosun.test".into()),
        credentials: cred.clone(),
        device_identity: device,
        ..Default::default()
    };

    let first = ClientEngine::new_live(cfg(Some(original.clone()))).unwrap();
    assert_eq!(first.device_identity().device, original.device);
    drop(first);

    let opened = ClientEngine::new_live(cfg(Some(other.clone())));
    assert!(
        matches!(
            opened,
            Err(EngineError::DeviceMismatch { ref existing, ref requested })
                if existing == &original.device && requested == &other.device
        ),
        "mismatched device must be rejected with DeviceMismatch"
    );
    drop(opened);

    // SQLCipher profile AND credentials must still hold the original device untouched.
    let store = LocalStore::open(db.path(), cred.as_ref()).unwrap();
    let profile = store.get_setting(None, "account-profile-v0").unwrap().unwrap();
    let saved = profile
        .get("device_id")
        .or_else(|| profile.get("deviceId"))
        .unwrap()
        .as_str()
        .unwrap();
    assert_eq!(
        saved, original.device,
        "mismatched device overwrote original profile"
    );
    assert_eq!(
        cred.get_bytes(&CredentialKey::DeviceSigning)
            .unwrap()
            .as_ref()
            .map(|z| z.as_slice()),
        Some(original.sign_seed.as_slice()),
        "mismatched device overwrote stored signing credential"
    );
    assert_eq!(
        cred.get_bytes(&CredentialKey::DeviceEncryption)
            .unwrap()
            .as_ref()
            .map(|z| z.as_slice()),
        Some(original.box_secret.as_slice()),
        "mismatched device overwrote stored encryption credential"
    );
    drop(store);

    let second = ClientEngine::new_live(cfg(None)).unwrap();
    assert_eq!(
        second.device_identity().device,
        original.device,
        "original identity failed to restore"
    );
}

#[tokio::test]
async fn mismatched_device_rejected_even_when_device_credentials_absent() {
    let db = tempfile::tempdir().unwrap();
    let cred = Arc::new(MemoryCredentialStore::new());
    let account = "acc_desktop_isolated_sync_0000001";
    let original = create_device(DeviceRole::Client);
    let other = create_device(DeviceRole::Client);

    let first = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: Some(account.into()),
        email: Some("test@bosun.test".into()),
        credentials: cred.clone(),
        device_identity: Some(original.clone()),
        ..Default::default()
    })
    .unwrap();
    drop(first);

    // Build a credential store that only holds the SQLCipher DB key (no device signing/box keys).
    let db_only_cred = Arc::new(MemoryCredentialStore::new());
    let sqlcipher_key = cred
        .get_bytes(&CredentialKey::sqlcipher_key())
        .unwrap()
        .unwrap();
    db_only_cred
        .set_bytes(&CredentialKey::sqlcipher_key(), &sqlcipher_key)
        .unwrap();

    // Passing another device must be rejected BEFORE writing `other` to db_only_cred or overwriting profile.
    let err = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: Some(account.into()),
        email: Some("test@bosun.test".into()),
        credentials: db_only_cred.clone(),
        device_identity: Some(other.clone()),
        ..Default::default()
    })
    .err()
    .expect("mismatched device must fail");
    assert!(matches!(
        err,
        EngineError::DeviceMismatch { ref existing, ref requested }
            if existing == &original.device && requested == &other.device
    ));
    assert!(
        db_only_cred
            .get_bytes(&CredentialKey::DeviceSigning)
            .unwrap()
            .is_none(),
        "rejected mismatch must not write signing key into credential store"
    );

    // Opening with device_identity=None when profile exists but device credentials are missing must
    // fail without fabricating a new device or overwriting the profile.
    let missing_err = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: Some(account.into()),
        email: Some("test@bosun.test".into()),
        credentials: db_only_cred.clone(),
        device_identity: None,
        ..Default::default()
    })
    .err()
    .expect("missing device keys for bound profile must fail");
    assert!(matches!(
        missing_err,
        EngineError::Store(LocalStoreError::CredentialMissing)
    ));
    assert!(
        db_only_cred
            .get_bytes(&CredentialKey::DeviceSigning)
            .unwrap()
            .is_none(),
        "missing credentials error must not fabricate a new signing key"
    );

    // Original profile in SQLCipher remains intact and opens cleanly with original credentials.
    let restored = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: None,
        email: None,
        credentials: cred.clone(),
        device_identity: None,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(restored.device_identity().device, original.device);
}

#[tokio::test]
async fn account_mismatch_and_corrupted_profile_reject_without_mutating_store() {
    let db = tempfile::tempdir().unwrap();
    let cred = Arc::new(MemoryCredentialStore::new());
    let original_acc = "acc_desktop_isolated_sync_0000002";
    let other_acc = "acc_desktop_isolated_sync_9999999";
    let original = create_device(DeviceRole::Client);
    let other = create_device(DeviceRole::Client);

    let first = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: Some(original_acc.into()),
        email: Some("orig@bosun.test".into()),
        credentials: cred.clone(),
        device_identity: Some(original.clone()),
        ..Default::default()
    })
    .unwrap();
    drop(first);

    // Attempt to open the same directory with another account and another device.
    let acc_err = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: Some(other_acc.into()),
        email: Some("other@bosun.test".into()),
        credentials: cred.clone(),
        device_identity: Some(other),
        ..Default::default()
    })
    .err()
    .expect("account switch in same data_dir must fail");
    assert!(matches!(
        acc_err,
        EngineError::AccountMismatch { ref existing, ref requested }
            if existing == original_acc && requested == other_acc
    ));

    // Verify original account and device still open cleanly.
    let reopened = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: None,
        email: None,
        credentials: cred.clone(),
        device_identity: None,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(reopened.device_identity().device, original.device);
    drop(reopened);

    // Corrupt account-profile-v0 JSON and confirm new_live rejects instead of silently overwriting it.
    let store = LocalStore::open(db.path(), cred.as_ref()).unwrap();
    store
        .set_setting(None, "account-profile-v0", json!({ "broken": true }))
        .unwrap();
    drop(store);

    let corrupt_err = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        account_id: Some(original_acc.into()),
        email: None,
        credentials: cred.clone(),
        device_identity: None,
        ..Default::default()
    })
    .err()
    .expect("corrupted account profile must fail");
    assert!(matches!(corrupt_err, EngineError::InvalidInput(_)));

    // Confirm the corrupted record was NOT silently overwritten or wiped.
    let store = LocalStore::open(db.path(), cred.as_ref()).unwrap();
    let preserved = store.get_setting(None, "account-profile-v0").unwrap().unwrap();
    assert_eq!(preserved, json!({ "broken": true }));
}

/// Writes the settings and credentials that a signed-in old desktop client leaves behind.
fn write_old_client_data(
    dir: &std::path::Path,
    cred: &MemoryCredentialStore,
    account: &str,
    with_profile: bool,
) -> bosun_protocol::DeviceIdentity {
    let device = create_device(DeviceRole::Client);
    let store = LocalStore::open(dir, cred).unwrap();
    let identity = json!({
        "v": 0, "account": account, "device": device.device, "entries": [],
        "checkpoint": null, "fork": null,
    });
    store.set_setting(None, "device-identity-v0", json!(identity.to_string())).unwrap();
    store.set_setting(None, "projection-account-v0", json!(account)).unwrap();
    if with_profile {
        let profile = json!({ "account": account, "email": "old@bosun.test", "labels": {} });
        store.set_setting(None, "account-profile-v0", json!(profile.to_string())).unwrap();
    }
    for (key, value) in [
        (CredentialKey::DeviceSigning, &device.sign_seed),
        (CredentialKey::DeviceEncryption, &device.box_secret),
    ] {
        cred.set_bytes(&key, bosun_crypto::b64u(value).as_bytes()).unwrap();
    }
    device
}

#[tokio::test]
async fn old_client_data_is_backed_up_and_the_user_signs_in_again() {
    for with_profile in [true, false] {
        let db = tempfile::tempdir().unwrap();
        let cred = Arc::new(MemoryCredentialStore::new());
        let account = "acc_desktop_old_client_0000000000";
        let device = write_old_client_data(db.path(), &cred, account, with_profile);
        // A folder from an earlier backup is never reused.
        std::fs::create_dir(db.path().join("old-client-backup")).unwrap();
        let cfg = || LiveEngineConfig {
            data_dir: Some(db.path().to_owned()),
            credentials: cred.clone(),
            ..Default::default()
        };

        let engine = ClientEngine::new_live(cfg()).unwrap();
        assert!(matches!(engine.state().auth_state, AuthState::SignedOut));
        assert!(engine.state().toasts.iter().any(|t| t.title == "Sign in again"));
        // The device keys carry over, so signing in can reuse this approved device.
        assert_eq!(engine.device_identity().device, device.device);
        assert_eq!(
            cred.get_bytes(&CredentialKey::DeviceSigning).unwrap().unwrap().as_slice(),
            bosun_crypto::b64u(&device.sign_seed).as_bytes(),
            "launching must not rewrite the old credentials"
        );
        drop(engine);

        let backup = LocalStore::open(&db.path().join("old-client-backup-2"), cred.as_ref()).unwrap();
        assert_eq!(
            backup.get_setting(None, "projection-account-v0").unwrap(),
            Some(json!(account)),
            "the backup must stay readable with the same key"
        );

        // The next launch finds nothing left to move.
        let reopened = ClientEngine::new_live(cfg()).unwrap();
        assert!(reopened.state().toasts.is_empty());
        assert!(!db.path().join("old-client-backup-3").exists());
    }
}

#[tokio::test]
async fn null_profile_left_by_sign_out_opens_signed_out() {
    let db = tempfile::tempdir().unwrap();
    let cred = Arc::new(MemoryCredentialStore::new());
    let store = LocalStore::open(db.path(), cred.as_ref()).unwrap();
    store.set_setting(None, "account-profile-v0", serde_json::Value::Null).unwrap();
    store.set_setting(None, "device-identity-v0", serde_json::Value::Null).unwrap();
    drop(store);

    let engine = ClientEngine::new_live(LiveEngineConfig {
        data_dir: Some(db.path().to_owned()),
        credentials: cred,
        ..Default::default()
    })
    .unwrap();
    assert!(matches!(engine.state().auth_state, AuthState::SignedOut));
    assert!(!db.path().join("old-client-backup").exists());
}
