use bosun_credentials::{Credential, Error, Zeroizing, delete, get_bytes, set_bytes};

#[test]
fn rejects_empty_and_nul_keys_before_accessing_platform() {
    for key in [Credential::Host(""), Credential::Host("bad\0key")] {
        assert_eq!(get_bytes(key).err(), Some(Error::InvalidKey));
        assert_eq!(
            set_bytes(key, &Zeroizing::new(vec![1, 2])),
            Err(Error::InvalidKey)
        );
        assert_eq!(delete(key), Err(Error::InvalidKey));
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
#[ignore = "requires an unlocked session credential store"]
fn native_store_lifecycle() {
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(String);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = delete(Credential::Host(&self.0));
        }
    }

    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let fixture = Fixture(format!("bosun-test-{}-{time}", std::process::id()));
    let key = Credential::Host(&fixture.0);
    assert!(get_bytes(key).unwrap().is_none());
    for bytes in [[0, 1, 2, 255], [255, 2, 1, 0]] {
        set_bytes(key, &Zeroizing::new(bytes.to_vec())).unwrap();
        assert_eq!(get_bytes(key).unwrap().unwrap().as_slice(), bytes);
    }
    delete(key).unwrap();
    delete(key).unwrap();
    assert!(get_bytes(key).unwrap().is_none());
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires the isolated D-Bus sessions in scripts/linux-client-smoke.sh"]
fn linux_backend_selection() {
    use bosun_credentials::backend;
    use std::{env, fs, path::PathBuf};

    let key = Credential::Host("linux-smoke-key");
    let value = Zeroizing::new(vec![0, 1, 2, 255]);
    let directory = bosun_credentials::linux_data_directory()
        .unwrap()
        .join("credentials");
    let files = || {
        fs::read_dir(&directory)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|file| file.extension().is_some_and(|ext| ext == "bin"))
            .collect::<Vec<PathBuf>>()
    };

    match env::var("BOSUN_TEST_LINUX_CREDENTIAL_CASE")
        .unwrap()
        .as_str()
    {
        "primary" => {
            assert_eq!(backend(), Ok("secret-service"));
            set_bytes(key, &value).unwrap();
            assert_eq!(
                get_bytes(key).unwrap().unwrap().as_slice(),
                value.as_slice()
            );
            assert!(files().is_empty());
        }
        "fallback" => {
            assert_eq!(backend(), Ok("encrypted-file"));
            assert!(get_bytes(key).unwrap().is_none());
            set_bytes(key, &Zeroizing::new(vec![99])).unwrap();
            set_bytes(key, &value).unwrap();
            let other = Credential::RemovalJournal("linux-smoke-key");
            set_bytes(other, &Zeroizing::new(vec![8])).unwrap();
            assert_eq!(
                get_bytes(key).unwrap().unwrap().as_slice(),
                value.as_slice()
            );
            assert_eq!(get_bytes(other).unwrap().unwrap().as_slice(), [8]);
            delete(other).unwrap();
            assert_eq!(files().len(), 1);
        }
        "reopen" => {
            assert_eq!(backend(), Ok("encrypted-file"));
            assert_eq!(
                get_bytes(key).unwrap().unwrap().as_slice(),
                value.as_slice()
            );
            let file = files().pop().unwrap();
            let mut ciphertext = fs::read(&file).unwrap();
            ciphertext[0] ^= 1;
            fs::write(file, ciphertext).unwrap();
            assert_eq!(get_bytes(key).err(), Some(Error::FallbackUnreadable));
            delete(key).unwrap();
            delete(key).unwrap();
            assert!(get_bytes(key).unwrap().is_none());
        }
        failure => {
            let expected = match failure {
                "locked" => Error::Locked,
                "uninitialized" => Error::CollectionMissing,
                "primary-absent" | "legacy" => Error::SecretServiceRequired,
                "restored-service" => Error::CredentialBackendConflict,
                "no-key" | "no-session-bus" => Error::FallbackKeyRequired,
                "insecure-key" => Error::FallbackKeyInvalid,
                "wrong-key" => Error::FallbackUnreadable,
                "backend-failure" | "bad-bus" | "stale-runtime" => Error::SecretService,
                _ => panic!("Unknown Linux credential fixture"),
            };
            assert_eq!(get_bytes(key).err(), Some(expected.clone()));
            assert_eq!(set_bytes(key, &value), Err(expected.clone()));
            assert_eq!(delete(key), Err(expected));
            if failure != "wrong-key" {
                assert!(files().is_empty());
            }
        }
    }
}
