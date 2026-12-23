use std::sync::Arc;

use bosun_client_core::{
    ClientEngine, CredentialKey, CredentialStore, EngineError, LiveEngineConfig, LocalStore,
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
