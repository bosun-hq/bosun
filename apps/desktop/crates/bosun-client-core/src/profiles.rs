//! Opens the app's data and its secrets together. macOS gives a secret back only to the program that saved it,
//! so a build signed otherwise can't read what an earlier one saved. Such a build starts a profile of its own
//! beside the earlier one, which stays as it is: the build that made it can still open it.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value, json};
use zeroize::Zeroizing;

use crate::credentials::{CredentialError, CredentialKey, CredentialStore, add_self_device, parse_account_device, self_devices_slot};
use crate::engine::{ClientEngine, EngineError, LiveEngineConfig, stored_device_key};
use crate::local_store::LocalStoreError;
use crate::state::AuthState;
use bosun_protocol::{DeviceIdentity, DeviceRole, device_from_secrets};

const FOLDER: &str = "profile-";
/// The ids of this computer in each account. They are public, and every build has to read them: the next sign-in
/// takes the earlier entry of this computer off the account.
const OWN_DEVICES: &str = "own-devices.json";

/// The secrets of one profile. The first profile has the plain names.
struct ProfileCredentials {
    inner: Arc<dyn CredentialStore>,
    profile: u32,
    own_devices: PathBuf,
}

impl ProfileCredentials {
    fn key(&self, key: &CredentialKey) -> CredentialKey {
        Self::key_in(self.profile, key)
    }

    fn key_in(profile: u32, key: &CredentialKey) -> CredentialKey {
        // The synced recovery code belongs to the account, not to a build.
        if profile == 1 || key.is_synchronizable() {
            return key.clone();
        }
        let account = format!("{}.profile-{}", key.account(), profile);
        CredentialKey::InProfile { key: Box::new(key.clone()), account }
    }

    fn own_devices(&self) -> Map<String, Value> {
        std::fs::read(&self.own_devices).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
    }

    fn write_own_devices(&self, all: &Map<String, Value>) -> Result<(), CredentialError> {
        let next = self.own_devices.with_extension("json.new");
        serde_json::to_vec(all)
            .map_err(std::io::Error::other)
            .and_then(|raw| std::fs::write(&next, raw))
            .and_then(|()| std::fs::rename(&next, &self.own_devices))
            .map_err(|_| CredentialError::Unavailable)
    }
}

impl CredentialStore for ProfileCredentials {
    fn backend_name(&self) -> Result<&'static str, CredentialError> {
        self.inner.backend_name()
    }

    fn get_bytes(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
        if let CredentialKey::SelfDevices(slot) = key
            && let Some(ids) = self.own_devices().get(slot)
        {
            return Ok(Some(Zeroizing::new(ids.to_string().into_bytes())));
        }
        self.inner.get_bytes(&self.key(key))
    }

    fn set_bytes(&self, key: &CredentialKey, value: &[u8]) -> Result<(), CredentialError> {
        if let CredentialKey::SelfDevices(slot) = key {
            let mut all = self.own_devices();
            all.insert(slot.clone(), serde_json::from_slice(value).unwrap_or_else(|_| json!([])));
            return self.write_own_devices(&all);
        }
        self.inner.set_bytes(&self.key(key), value)
    }

    fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError> {
        if let CredentialKey::SelfDevices(slot) = key {
            let mut all = self.own_devices();
            if all.remove(slot).is_some() {
                self.write_own_devices(&all)?;
            }
        }
        self.inner.delete(&self.key(key))
    }

    fn get_bytes_asking(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
        self.inner.get_bytes_asking(&self.key(key))
    }

    fn earlier_device(
        &self,
        relay_url: &str,
        account_id: &str,
        before: Option<u32>,
    ) -> Result<Option<(u32, DeviceIdentity)>, CredentialError> {
        let secret = |profile, key: CredentialKey| self.inner.get_bytes_asking(&Self::key_in(profile, &key));
        for profile in (1..before.unwrap_or(self.profile)).rev() {
            // The system asks once for each secret that is there, so the one that is enough by itself goes first.
            let kept = secret(profile, CredentialKey::AccountDevice(self_devices_slot(relay_url, account_id)))?;
            if let Some(device) = kept.and_then(|raw| parse_account_device(&raw)) {
                return Ok(Some((profile, device)));
            }
            let Some(sign) = secret(profile, CredentialKey::DeviceSigning)?.and_then(|raw| stored_device_key(&raw)) else { continue };
            let own_box = secret(profile, CredentialKey::DeviceEncryption)?.and_then(|raw| stored_device_key(&raw));
            if let Some(own_box) = own_box {
                return Ok(Some((profile, device_from_secrets(DeviceRole::Client, sign, own_box))));
            }
        }
        Ok(None)
    }
}

/// Whether this build can't read the profile, now or later. A locked keychain or a second app is no such case.
fn is_unreadable(error: &EngineError) -> bool {
    use LocalStoreError as Store;
    matches!(
        error,
        EngineError::Credential(CredentialError::Unreadable)
            | EngineError::Store(Store::CredentialUnreadable | Store::CredentialMissing | Store::Unreadable)
    )
}

/// The profiles in `root`, the newest first.
fn profiles(root: &Path) -> Vec<u32> {
    let mut found: Vec<u32> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.strip_prefix(FOLDER)?.parse().ok())
        .filter(|profile| *profile > 1)
        .collect();
    found.push(1);
    found.sort_unstable_by(|a, b| b.cmp(a));
    found
}

/// Opens the newest profile in `root` that this build can read, or a new one. `config` completes the settings.
pub fn open_readable_profile(
    root: &Path,
    credentials: Arc<dyn CredentialStore>,
    config: impl Fn(PathBuf, Arc<dyn CredentialStore>) -> LiveEngineConfig,
) -> Result<ClientEngine, EngineError> {
    open_profile(root, credentials, config, true)
}

/// The same for work without a window, where nobody could sign in: it never starts a new profile.
pub fn open_existing_profile(
    root: &Path,
    credentials: Arc<dyn CredentialStore>,
    config: impl Fn(PathBuf, Arc<dyn CredentialStore>) -> LiveEngineConfig,
) -> Result<ClientEngine, EngineError> {
    open_profile(root, credentials, config, false)
}

fn open_profile(
    root: &Path,
    credentials: Arc<dyn CredentialStore>,
    config: impl Fn(PathBuf, Arc<dyn CredentialStore>) -> LiveEngineConfig,
    may_start_new: bool,
) -> Result<ClientEngine, EngineError> {
    let open = |profile: u32| {
        let directory = if profile == 1 { root.to_owned() } else { root.join(format!("{FOLDER}{profile}")) };
        let own = Arc::new(ProfileCredentials {
            inner: Arc::clone(&credentials),
            profile,
            own_devices: root.join(OWN_DEVICES),
        });
        let engine = ClientEngine::new_live(config(directory, own.clone()))?;
        let state = engine.state();
        if let AuthState::SignedIn { account_id, .. } = &state.auth_state {
            add_self_device(own.as_ref(), &state.settings.relay_url, account_id, &engine.device_identity().device);
        }
        if profile > 1 {
            engine.say_that_earlier_profiles_exist();
        }
        Ok(engine)
    };
    let known = profiles(root);
    for profile in &known {
        match open(*profile) {
            Err(error) if may_start_new && is_unreadable(&error) => {
                tracing::warn!(%error, profile, "this build can't read the profile and leaves it as it is");
            }
            opened => return opened,
        }
    }
    let engine = open(known[0] + 1)?;
    engine.say_that_sign_in_was_unreadable();
    Ok(engine)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::{MemoryCredentialStore, load_self_devices, save_account_device};
    use std::sync::atomic::{AtomicU32, Ordering};

    /// A keychain that gives a secret back only to the build that saved it.
    #[derive(Default)]
    struct Keychain {
        secrets: MemoryCredentialStore,
        owners: std::sync::Mutex<std::collections::HashMap<String, u32>>,
        build: AtomicU32,
        asked: AtomicU32,
        locked: std::sync::atomic::AtomicBool,
    }

    impl Keychain {
        fn check(&self, key: &CredentialKey) -> Result<String, CredentialError> {
            if self.locked.load(Ordering::SeqCst) {
                return Err(CredentialError::Locked);
            }
            let name = format!("{}/{}", key.service(), key.account());
            match self.owners.lock().unwrap().get(&name) {
                Some(owner) if *owner != self.build.load(Ordering::SeqCst) => Err(CredentialError::Unreadable),
                _ => Ok(name),
            }
        }
    }

    impl CredentialStore for Keychain {
        fn backend_name(&self) -> Result<&'static str, CredentialError> {
            Ok("test")
        }
        fn get_bytes(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
            self.check(key)?;
            self.secrets.get_bytes(key)
        }
        fn get_bytes_asking(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            self.secrets.get_bytes(key)
        }
        fn set_bytes(&self, key: &CredentialKey, value: &[u8]) -> Result<(), CredentialError> {
            let name = self.check(key)?;
            self.owners.lock().unwrap().insert(name, self.build.load(Ordering::SeqCst));
            self.secrets.set_bytes(key, value)
        }
        fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError> {
            self.check(key)?;
            self.secrets.delete(key)
        }
    }

    fn open(root: &Path, keychain: &Arc<Keychain>, build: u32, account: Option<&str>) -> Result<ClientEngine, EngineError> {
        keychain.build.store(build, Ordering::SeqCst);
        // The engine before this one closes its store a moment after it is dropped.
        for _ in 0..100 {
            let opened = open_readable_profile(root, keychain.clone(), |data_dir, credentials| LiveEngineConfig {
                data_dir: Some(data_dir),
                credentials,
                account_id: account.map(str::to_owned),
                ..LiveEngineConfig::default()
            });
            if !matches!(opened, Err(EngineError::Store(LocalStoreError::Busy))) {
                return opened;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("the store stayed busy");
    }

    #[test]
    fn a_build_that_cannot_read_the_earlier_sign_in_asks_for_a_new_one_and_leaves_the_earlier_one() {
        let root = tempfile::tempdir().unwrap();
        let keychain = Arc::new(Keychain::default());
        let account = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let first = open(root.path(), &keychain, 1, Some(account)).unwrap();
        let device = first.device_identity().device.clone();
        assert!(matches!(first.state().auth_state, AuthState::SignedIn { .. }));
        assert!(!first.state().settings.earlier_sign_in_unreadable);
        let relay = first.state().settings.relay_url;
        drop(first);
        let before = std::fs::read(root.path().join("client.sqlite")).unwrap();

        let second = open(root.path(), &keychain, 2, None).unwrap();
        assert_eq!(second.state().auth_state, AuthState::SignedOut);
        assert!(second.state().settings.earlier_sign_in_unreadable);
        assert!(second.state().settings.earlier_sign_in_locked);
        assert_ne!(second.device_identity().device, device);
        drop(second);
        // It keeps its profile from then on, and says so once.
        let again = open(root.path(), &keychain, 2, None).unwrap();
        assert!(!again.state().settings.earlier_sign_in_unreadable);
        assert!(again.state().settings.earlier_sign_in_locked);
        drop(again);
        assert_eq!(profiles(root.path()), [2, 1]);

        // Nothing of the first build changed, and it opens as before.
        assert_eq!(std::fs::read(root.path().join("client.sqlite")).unwrap(), before);
        let first = open(root.path(), &keychain, 1, None).unwrap();
        assert_eq!(first.device_identity().device, device);
        drop(first);

        // The new build knows which entry of the account this computer had, and keeps its own secrets.
        keychain.build.store(2, Ordering::SeqCst);
        let own = ProfileCredentials { inner: keychain.clone(), profile: 2, own_devices: root.path().join(OWN_DEVICES) };
        assert_eq!(load_self_devices(&own, &relay, account), [device.clone()]);
        // Nothing asked the person so far. When they allow it, it gets the keys of the first build.
        assert_eq!(keychain.asked.load(Ordering::SeqCst), 0);
        let (profile, earlier) = own.earlier_device(&relay, account, None).unwrap().unwrap();
        assert_eq!((profile, &earlier.device), (1, &device));
        assert!(own.earlier_device(&relay, account, Some(profile)).unwrap().is_none());
        save_account_device(&own, &relay, account, &bosun_protocol::create_device(bosun_protocol::DeviceRole::Client)).unwrap();
    }

    #[test]
    fn a_locked_keychain_makes_no_new_profile() {
        let root = tempfile::tempdir().unwrap();
        let keychain = Arc::new(Keychain::default());
        drop(open(root.path(), &keychain, 1, None).unwrap());
        keychain.locked.store(true, Ordering::SeqCst);
        assert!(matches!(open(root.path(), &keychain, 1, None), Err(EngineError::Store(LocalStoreError::CredentialLocked))));
        assert_eq!(profiles(root.path()), [1]);
    }
}
