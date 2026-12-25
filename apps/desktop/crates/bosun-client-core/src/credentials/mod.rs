//! Platform-backed credential storage (macOS Keychain, Linux Secret Service + encrypted fallback,
//! and an in-memory store for tests). Zero dependency on `nsh-core`.

use std::collections::HashMap;
use std::sync::RwLock;
use bosun_protocol::{DeviceIdentity, DeviceRole, export_device, import_device};
use thiserror::Error;
pub use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "linux")]
mod linux;

/// Release builds opt into production storage namespace via `BOSUN_RELEASE_STORAGE=1`.
pub const RELEASE_STORAGE: bool =
    matches!(option_env!("BOSUN_RELEASE_STORAGE"), Some(value) if matches!(value.as_bytes(), b"1"));

/// Staging builds on macOS opt into staging storage namespace via `BOSUN_STAGING_STORAGE=1`.
pub const STAGING_STORAGE: bool = cfg!(target_os = "macos")
    && !RELEASE_STORAGE
    && matches!(option_env!("BOSUN_STAGING_STORAGE"), Some(value) if matches!(value.as_bytes(), b"1"));

/// Scoped credential identifier stored in the platform secret store.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum CredentialKey {
    DeviceSigning,
    DeviceEncryption,
    FirstDeviceEnrollment,
    EnrollmentWipe,
    RemovalJournal(String),
    RecoveryRotationJournal(String),
    PendingEnrollment(String),
    /// Cross-device synced account recovery code (Apple iCloud Keychain when entitled).
    RecoverySync(String),
    /// Non-synchronizable local OS Keychain fallback for seamless same-device re-login when
    /// iCloud Data Protection Keychain is unavailable (e.g. ad-hoc/local RC builds).
    LocalRecoverySync(String),
    /// Non-synchronizable local tracker of THIS machine's own prior client device IDs for an
    /// `(relay, account)` pair, used to cleanly revoke stale self-enrollments on re-login without
    /// ever touching other devices.
    SelfDevices(String),
    /// The client keys that this computer uses in an account. They stay after a sign-out, so that
    /// signing in again does not add another device to the account.
    AccountDevice(String),
    /// Signed-out local-mode client keys, isolated from cloud enrollment credentials.
    LocalModeDevice(String),
    WebsitePublish(String),
    Notification,
    /// Host-owned keys such as the SQLCipher database key.
    Host(String),
    /// The same credential for another profile of the app (`profiles.rs`), under a name of its own.
    InProfile { key: Box<CredentialKey>, account: String },
}

impl CredentialKey {
    /// Logical service namespace matching the Bosun client convention.
    pub fn service(&self) -> &'static str {
        let (release, development, staging) = match self {
            Self::InProfile { key, .. } => return key.service(),
            Self::DeviceSigning
            | Self::DeviceEncryption
            | Self::FirstDeviceEnrollment
            | Self::EnrollmentWipe
            | Self::RemovalJournal(_)
            | Self::RecoveryRotationJournal(_)
            | Self::PendingEnrollment(_) => (
                "dev.bosun.device-keys",
                "dev.bosun.dev.device-keys",
                "dev.bosun.staging.device-keys",
            ),
            Self::RecoverySync(_) => (
                "dev.bosun.recovery-sync",
                "dev.bosun.dev.recovery-sync",
                "dev.bosun.staging.recovery-sync",
            ),
            Self::LocalRecoverySync(_) => (
                "dev.bosun.recovery-local",
                "dev.bosun.dev.recovery-local",
                "dev.bosun.staging.recovery-local",
            ),
            Self::SelfDevices(_) => (
                "dev.bosun.self-devices",
                "dev.bosun.dev.self-devices",
                "dev.bosun.staging.self-devices",
            ),
            Self::AccountDevice(_) => (
                "dev.bosun.account-device-keys",
                "dev.bosun.dev.account-device-keys",
                "dev.bosun.staging.account-device-keys",
            ),
            Self::LocalModeDevice(_) => (
                "dev.bosun.local-device-keys",
                "dev.bosun.dev.local-device-keys",
                "dev.bosun.staging.local-device-keys",
            ),
            Self::WebsitePublish(_) => (
                "dev.bosun.website-publish",
                "dev.bosun.dev.website-publish",
                "dev.bosun.staging.website-publish",
            ),
            Self::Notification => (
                "dev.bosun.notifications",
                "dev.bosun.dev.notifications",
                "dev.bosun.staging.notifications",
            ),
            Self::Host(_) => (
                "dev.bosun.host-only",
                "dev.bosun.dev.host-only",
                "dev.bosun.staging.host-only",
            ),
        };
        if RELEASE_STORAGE {
            release
        } else if STAGING_STORAGE {
            staging
        } else {
            development
        }
    }

    /// Account key inside the credential service namespace.
    pub fn account(&self) -> &str {
        match self {
            Self::DeviceSigning => "device-signing-key",
            Self::DeviceEncryption => "device-encryption-key",
            Self::FirstDeviceEnrollment => "first-device-enrollment-v0",
            Self::EnrollmentWipe => "local-enrollment-wipe-v0",
            Self::RemovalJournal(k)
            | Self::RecoveryRotationJournal(k)
            | Self::PendingEnrollment(k)
            | Self::RecoverySync(k)
            | Self::LocalRecoverySync(k)
            | Self::SelfDevices(k)
            | Self::AccountDevice(k)
            | Self::LocalModeDevice(k)
            | Self::WebsitePublish(k) => k.as_str(),
            Self::Notification => "notification-key",
            Self::Host(k) => k.as_str(),
            Self::InProfile { account, .. } => account,
        }
    }

    /// Whether this credential may synchronize across devices via iCloud Keychain.
    pub fn is_synchronizable(&self) -> bool {
        matches!(self, Self::RecoverySync(_))
    }

    /// Whether this key is a host-only database or internal key.
    pub fn is_host(&self) -> bool {
        match self {
            Self::InProfile { key, .. } => key.is_host(),
            other => matches!(other, Self::Host(_)),
        }
    }

    pub fn sqlcipher_key() -> Self {
        Self::Host("sqlcipher-key".to_owned())
    }

    pub fn validate(&self) -> Result<(), CredentialError> {
        let acct = self.account();
        if acct.is_empty() || acct.contains('\0') {
            return Err(CredentialError::InvalidKey);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum CredentialError {
    #[error("Invalid credential identifier")]
    InvalidKey,
    #[error("Keychain operation failed (OSStatus {0})")]
    Keychain(i32),
    #[error("The platform credential store is unavailable")]
    Unavailable,
    #[error("The platform credential store is locked")]
    Locked,
    #[error("The stored credential is unreadable")]
    Unreadable,
    #[error("A Bosun enrollment credential is in another Keychain")]
    OtherKeychain,
    #[error("Unlocking the credential store was cancelled")]
    UnlockCancelled,
    #[error("Secret Service has no default collection")]
    CollectionMissing,
    #[error("Secret Service operation failed")]
    SecretService,
    #[error("Multiple secure storage entries match the key")]
    DuplicateEntry,
    #[error("This Bosun profile requires its original Secret Service")]
    SecretServiceRequired,
    #[error("This profile uses the encrypted credential file; restoring Secret Service requires a separate profile")]
    CredentialBackendConflict,
    #[error("Could not access the Linux credential state")]
    CredentialState,
    #[error("Secret Service is unavailable; encrypted file storage requires BOSUN_LINUX_CREDENTIAL_KEY_FILE")]
    FallbackKeyRequired,
    #[error("The Linux credential key file must be an absolute, private 32-byte file")]
    FallbackKeyInvalid,
    #[error("Could not authenticate the encrypted Linux credential store")]
    FallbackUnreadable,
    #[error("Secure storage is unavailable on this platform")]
    UnsupportedPlatform,
}

/// Abstract platform secret store for device signing/encryption keys and SQLCipher keys.
pub trait CredentialStore: Send + Sync {
    fn backend_name(&self) -> Result<&'static str, CredentialError>;
    fn get_bytes(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError>;
    fn set_bytes(&self, key: &CredentialKey, value: &[u8]) -> Result<(), CredentialError>;
    fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError>;

    /// The same as `get_bytes`, and the system may ask the person whether this build may read the secret.
    /// Only for something the person just asked for. It waits for their answer.
    fn get_bytes_asking(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
        self.get_bytes(key)
    }

    /// The client keys for an account in the newest profile of the app before `before`, or before this one
    /// (`profiles.rs`), with the number of that profile. It asks as `get_bytes_asking` does.
    fn earlier_device(
        &self,
        _relay_url: &str,
        _account_id: &str,
        _before: Option<u32>,
    ) -> Result<Option<(u32, DeviceIdentity)>, CredentialError> {
        Ok(None)
    }
}

/// OS-native credential store (macOS Keychain, Linux Secret Service / encrypted file fallback).
#[derive(Debug, Default, Clone, Copy)]
pub struct OsCredentialStore;

impl OsCredentialStore {
    pub const fn new() -> Self {
        Self
    }

    #[cfg(target_os = "macos")]
    pub fn ready_for_reset(&self) -> Result<(), CredentialError> {
        macos::macos_credentials_ready_for_reset()
    }

    #[cfg(target_os = "macos")]
    pub fn reset_enrollment_items(&self) -> Result<(), CredentialError> {
        macos::reset_macos_credentials()
    }
}

impl CredentialStore for OsCredentialStore {
    fn backend_name(&self) -> Result<&'static str, CredentialError> {
        #[cfg(target_os = "macos")]
        {
            Ok("keychain")
        }
        #[cfg(target_os = "linux")]
        {
            linux::backend()
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            Err(CredentialError::UnsupportedPlatform)
        }
    }

    fn get_bytes(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
        key.validate()?;
        #[cfg(target_os = "macos")]
        {
            macos::get(key).map(|v| v.map(Zeroizing::new))
        }
        #[cfg(target_os = "linux")]
        {
            linux::get(key).map(|v| v.map(Zeroizing::new))
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = key;
            Err(CredentialError::UnsupportedPlatform)
        }
    }

    #[cfg(target_os = "macos")]
    fn get_bytes_asking(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
        key.validate()?;
        macos::get_asking(key).map(|v| v.map(Zeroizing::new))
    }

    fn set_bytes(&self, key: &CredentialKey, value: &[u8]) -> Result<(), CredentialError> {
        key.validate()?;
        #[cfg(target_os = "macos")]
        {
            macos::set(key, value)
        }
        #[cfg(target_os = "linux")]
        {
            linux::set(key, value)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (key, value);
            Err(CredentialError::UnsupportedPlatform)
        }
    }

    fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError> {
        key.validate()?;
        #[cfg(target_os = "macos")]
        {
            macos::delete(key)
        }
        #[cfg(target_os = "linux")]
        {
            linux::delete(key)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = key;
            Err(CredentialError::UnsupportedPlatform)
        }
    }
}

/// Saves a client-side recovery code in the dedicated recovery-sync credential slot,
/// preferring iCloud-synced `RecoverySync` and falling back to local Keychain `LocalRecoverySync`
/// when Data Protection Keychain is unavailable (never logs the code).
pub fn save_recovery_sync(
    creds: &dyn CredentialStore,
    account_id: &str,
    recovery_code: &str,
) -> Result<(), CredentialError> {
    let slot = format!("recovery-sync-v1:{account_id}");
    match creds.set_bytes(&CredentialKey::RecoverySync(slot.clone()), recovery_code.as_bytes()) {
        Ok(()) => Ok(()),
        Err(CredentialError::Unavailable | CredentialError::UnsupportedPlatform) => {
            creds.set_bytes(&CredentialKey::LocalRecoverySync(slot), recovery_code.as_bytes())
        }
        Err(err) => Err(err),
    }
}

/// Reads a previously saved client-side recovery code for seamless re-login on the same account.
pub fn load_recovery_sync(
    creds: &dyn CredentialStore,
    account_id: &str,
) -> Result<Option<Zeroizing<String>>, CredentialError> {
    let slot = format!("recovery-sync-v1:{account_id}");
    let synced = match creds.get_bytes(&CredentialKey::RecoverySync(slot.clone())) {
        Ok(Some(bytes)) => Some(bytes),
        Ok(None) | Err(CredentialError::Unavailable | CredentialError::UnsupportedPlatform) => None,
        Err(err) => return Err(err),
    };
    let bytes = match synced {
        Some(b) => Some(b),
        None => creds.get_bytes(&CredentialKey::LocalRecoverySync(slot))?,
    };
    match bytes {
        Some(raw) => {
            let text = String::from_utf8(raw.to_vec()).map_err(|_| CredentialError::Unreadable)?;
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(Zeroizing::new(trimmed.to_owned())))
            }
        }
        None => Ok(None),
    }
}

/// Clears any stale client-side recovery-sync code for `account_id`.
pub fn clear_recovery_sync(creds: &dyn CredentialStore, account_id: &str) {
    let slot = format!("recovery-sync-v1:{account_id}");
    let _ = creds.delete(&CredentialKey::RecoverySync(slot.clone()));
    let _ = creds.delete(&CredentialKey::LocalRecoverySync(slot));
}

pub(crate) fn self_devices_slot(relay_url: &str, account_id: &str) -> String {
    let mut input = Vec::new();
    input.extend_from_slice(b"bosun/self-devices/v1\0");
    input.extend_from_slice(relay_url.trim().as_bytes());
    input.push(0);
    input.extend_from_slice(account_id.trim().as_bytes());
    format!("self-devices-v1:{}", bosun_crypto::b64u(&bosun_crypto::sha256(&input)))
}

/// Loads device IDs previously enrolled by THIS local installation for `(relay_url, account_id)`.
pub fn load_self_devices(
    creds: &dyn CredentialStore,
    relay_url: &str,
    account_id: &str,
) -> Vec<String> {
    let slot = self_devices_slot(relay_url, account_id);
    let Ok(Some(bytes)) = creds.get_bytes(&CredentialKey::SelfDevices(slot)) else {
        return Vec::new();
    };
    let Ok(ids) = serde_json::from_slice::<Vec<String>>(&bytes) else {
        return Vec::new();
    };
    let mut unique = Vec::new();
    for id in ids {
        if bosun_crypto::is_device_id(&id) && !unique.contains(&id) {
            unique.push(id);
        }
    }
    unique
}

/// Replaces the tracked local self-device IDs for `(relay_url, account_id)`.
pub fn set_self_devices(
    creds: &dyn CredentialStore,
    relay_url: &str,
    account_id: &str,
    device_ids: &[String],
) {
    let slot = self_devices_slot(relay_url, account_id);
    let mut unique = Vec::new();
    for id in device_ids {
        if bosun_crypto::is_device_id(id) && !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    if unique.is_empty() {
        let _ = creds.delete(&CredentialKey::SelfDevices(slot));
    } else if let Ok(bytes) = serde_json::to_vec(&unique) {
        let _ = creds.set_bytes(&CredentialKey::SelfDevices(slot), &bytes);
    }
}

/// Appends `device_id` to THIS local installation's tracked self-device IDs for `(relay_url, account_id)`.
pub fn add_self_device(
    creds: &dyn CredentialStore,
    relay_url: &str,
    account_id: &str,
    device_id: &str,
) {
    if !bosun_crypto::is_device_id(device_id) || !bosun_crypto::is_account_id(account_id) {
        return;
    }
    let mut ids = load_self_devices(creds, relay_url, account_id);
    if !ids.iter().any(|id| id == device_id) {
        ids.push(device_id.to_owned());
        set_self_devices(creds, relay_url, account_id, &ids);
    }
}

/// The client identity that this computer uses in `account_id`, if it was in that account before.
pub fn load_account_device(creds: &dyn CredentialStore, relay_url: &str, account_id: &str) -> Option<DeviceIdentity> {
    let slot = self_devices_slot(relay_url, account_id);
    let bytes = creds.get_bytes(&CredentialKey::AccountDevice(slot)).ok().flatten()?;
    parse_account_device(&bytes)
}

pub(crate) fn parse_account_device(bytes: &[u8]) -> Option<DeviceIdentity> {
    let device = import_device(&serde_json::from_slice(bytes).ok()?).ok()?;
    (device.role == DeviceRole::Client).then_some(device)
}

pub fn save_account_device(
    creds: &dyn CredentialStore,
    relay_url: &str,
    account_id: &str,
    device: &DeviceIdentity,
) -> Result<(), CredentialError> {
    let bytes = Zeroizing::new(serde_json::to_vec(&export_device(device)).map_err(|_| CredentialError::Unreadable)?);
    creds.set_bytes(&CredentialKey::AccountDevice(self_devices_slot(relay_url, account_id)), &bytes)
}

/// The account removed this identity, so it can never be used there again.
pub fn forget_account_device(creds: &dyn CredentialStore, relay_url: &str, account_id: &str) {
    let _ = creds.delete(&CredentialKey::AccountDevice(self_devices_slot(relay_url, account_id)));
}

/// Thread-safe in-memory credential store with zeroized values (for unit/integration tests and demo mode).
#[derive(Debug, Default)]
pub struct MemoryCredentialStore {
    entries: RwLock<HashMap<(String, String), Zeroizing<Vec<u8>>>>,
}

impl MemoryCredentialStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl CredentialStore for MemoryCredentialStore {
    fn backend_name(&self) -> Result<&'static str, CredentialError> {
        Ok("memory")
    }

    fn get_bytes(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
        key.validate()?;
        let guard = self
            .entries
            .read()
            .map_err(|_| CredentialError::Unavailable)?;
        Ok(guard
            .get(&(key.service().to_owned(), key.account().to_owned()))
            .cloned())
    }

    fn set_bytes(&self, key: &CredentialKey, value: &[u8]) -> Result<(), CredentialError> {
        key.validate()?;
        let mut guard = self
            .entries
            .write()
            .map_err(|_| CredentialError::Unavailable)?;
        guard.insert(
            (key.service().to_owned(), key.account().to_owned()),
            Zeroizing::new(value.to_vec()),
        );
        Ok(())
    }

    fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError> {
        key.validate()?;
        let mut guard = self
            .entries
            .write()
            .map_err(|_| CredentialError::Unavailable)?;
        guard.remove(&(key.service().to_owned(), key.account().to_owned()));
        Ok(())
    }
}

/// File-backed XChaCha20-Poly1305 encrypted credential store for isolated profiles and
/// multi-process verification without writing plaintext secrets or touching the OS login keychain.
///
/// The vault file (`<dir>/credentials.enc`) is authenticated-encrypted under a 32-byte key stored
/// in a private (`0600`) key file.
#[derive(Debug)]
pub struct EncryptedFileCredentialStore {
    vault_path: std::path::PathBuf,
    master_key: Zeroizing<[u8; 32]>,
    io_lock: std::sync::Mutex<()>,
}

impl EncryptedFileCredentialStore {
    const AAD: &'static [u8] = b"bosun/cred-vault/v0";

    /// Opens an encrypted credential vault inside `vault_dir` using the 32-byte raw key in `key_file`.
    /// Never writes plaintext secrets to disk.
    pub fn open_with_key_file(
        vault_dir: &std::path::Path,
        key_file: &std::path::Path,
    ) -> Result<Self, CredentialError> {
        let raw = std::fs::read(key_file).map_err(|_| CredentialError::FallbackKeyInvalid)?;
        let key: [u8; 32] = raw
            .try_into()
            .map_err(|_| CredentialError::FallbackKeyInvalid)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(vault_dir)
                .map_err(|_| CredentialError::CredentialState)?;
        }
        #[cfg(not(unix))]
        {
            std::fs::create_dir_all(vault_dir).map_err(|_| CredentialError::CredentialState)?;
        }
        Ok(Self {
            vault_path: vault_dir.join("credentials.enc"),
            master_key: Zeroizing::new(key),
            io_lock: std::sync::Mutex::new(()),
        })
    }

    fn load_map(&self) -> Result<HashMap<String, String>, CredentialError> {
        if !self.vault_path.exists() {
            return Ok(HashMap::new());
        }
        let bytes = std::fs::read(&self.vault_path).map_err(|_| CredentialError::FallbackUnreadable)?;
        if bytes.len() < 24 + 16 {
            return Err(CredentialError::FallbackUnreadable);
        }
        let nonce: [u8; 24] = bytes[..24]
            .try_into()
            .map_err(|_| CredentialError::FallbackUnreadable)?;
        let plain = bosun_crypto::xchacha20poly1305_open(
            &self.master_key,
            &nonce,
            &bytes[24..],
            Self::AAD,
        )
        .map_err(|_| CredentialError::FallbackUnreadable)?;
        serde_json::from_slice(&plain).map_err(|_| CredentialError::FallbackUnreadable)
    }

    fn save_map(&self, map: &HashMap<String, String>) -> Result<(), CredentialError> {
        let plain =
            serde_json::to_vec(map).map_err(|_| CredentialError::CredentialState)?;
        let nonce = bosun_crypto::random_bytes::<24>();
        let ct = bosun_crypto::xchacha20poly1305_seal(
            &self.master_key,
            &nonce,
            &plain,
            Self::AAD,
        )
        .map_err(|_| CredentialError::CredentialState)?;
        let mut out = Vec::with_capacity(24 + ct.len());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);

        let tmp = self.vault_path.with_extension(format!(
            "enc.tmp.{}",
            bosun_crypto::b64u(&bosun_crypto::random_bytes::<6>())
        ));
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&tmp)
                .map_err(|_| CredentialError::CredentialState)?;
            f.write_all(&out).map_err(|_| CredentialError::CredentialState)?;
            f.sync_all().map_err(|_| CredentialError::CredentialState)?;
        }
        #[cfg(not(unix))]
        {
            std::fs::write(&tmp, &out).map_err(|_| CredentialError::CredentialState)?;
        }
        std::fs::rename(&tmp, &self.vault_path).map_err(|_| CredentialError::CredentialState)?;
        Ok(())
    }

    fn slot_key(key: &CredentialKey) -> String {
        format!("{}\x1f{}", key.service(), key.account())
    }
}

impl CredentialStore for EncryptedFileCredentialStore {
    fn backend_name(&self) -> Result<&'static str, CredentialError> {
        Ok("encrypted-file")
    }

    fn get_bytes(&self, key: &CredentialKey) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialError> {
        key.validate()?;
        let _guard = self.io_lock.lock().map_err(|_| CredentialError::Unavailable)?;
        let map = self.load_map()?;
        match map.get(&Self::slot_key(key)) {
            Some(encoded) => {
                let decoded = bosun_crypto::from_b64u(encoded)
                    .map_err(|_| CredentialError::FallbackUnreadable)?;
                Ok(Some(Zeroizing::new(decoded)))
            }
            None => Ok(None),
        }
    }

    fn set_bytes(&self, key: &CredentialKey, value: &[u8]) -> Result<(), CredentialError> {
        key.validate()?;
        let _guard = self.io_lock.lock().map_err(|_| CredentialError::Unavailable)?;
        let mut map = self.load_map()?;
        map.insert(Self::slot_key(key), bosun_crypto::b64u(value));
        self.save_map(&map)
    }

    fn delete(&self, key: &CredentialKey) -> Result<(), CredentialError> {
        key.validate()?;
        let _guard = self.io_lock.lock().map_err(|_| CredentialError::Unavailable)?;
        let mut map = self.load_map()?;
        if map.remove(&Self::slot_key(key)).is_some() {
            self.save_map(&map)?;
        }
        Ok(())
    }
}

/// Returns the default OS data directory for Bosun Desktop.
pub fn default_data_directory() -> Result<std::path::PathBuf, CredentialError> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME")
            .map(std::path::PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or(CredentialError::Unavailable)?;
        let name = if RELEASE_STORAGE {
            "dev.bosun.client"
        } else if STAGING_STORAGE {
            "dev.bosun.client.staging"
        } else {
            "dev.bosun.client.dev"
        };
        Ok(home.join("Library/Application Support").join(name))
    }
    #[cfg(target_os = "linux")]
    {
        linux::linux_data_directory()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err(CredentialError::UnsupportedPlatform)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_credential_store_round_trip() {
        let store = MemoryCredentialStore::new();
        let key = CredentialKey::sqlcipher_key();
        assert_eq!(store.backend_name().unwrap(), "memory");
        assert!(store.get_bytes(&key).unwrap().is_none());
        store.set_bytes(&key, &[42u8; 32]).unwrap();
        assert_eq!(store.get_bytes(&key).unwrap().unwrap().as_slice(), &[42u8; 32]);
        store.delete(&key).unwrap();
        assert!(store.get_bytes(&key).unwrap().is_none());
    }

    #[test]
    fn rejects_empty_or_nul_credential_key() {
        let store = MemoryCredentialStore::new();
        assert_eq!(
            store.set_bytes(&CredentialKey::Host(String::new()), b"x"),
            Err(CredentialError::InvalidKey)
        );
        assert_eq!(
            store.set_bytes(&CredentialKey::Host("a\0b".to_owned()), b"x"),
            Err(CredentialError::InvalidKey)
        );
    }
}
