//! Rust-only API for platform-backed credentials. The NSH bridge selects which
//! device credentials it may expose. There is no registration in this crate.

use std::fmt;
pub use zeroize::Zeroizing;

/// Only the installed-app packaging scripts opt into existing release storage.
/// Cargo tracks this input. Optimized development binaries still use dev storage.
pub const RELEASE_STORAGE: bool =
    matches!(option_env!("BOSUN_RELEASE_STORAGE"), Some(value) if matches!(value.as_bytes(), b"1"));
pub const STAGING_STORAGE: bool = cfg!(target_os = "macos")
    && !RELEASE_STORAGE
    && matches!(option_env!("BOSUN_STAGING_STORAGE"), Some(value) if matches!(value.as_bytes(), b"1"));

#[cfg(target_os = "macos")]
mod staging_daemon;
#[cfg(target_os = "macos")]
pub use staging_daemon::{managed_staging_daemon_home, staging_daemon_home};

#[cfg(any(target_os = "macos", target_os = "ios"))]
#[path = "keychain.rs"]
mod platform;
#[cfg(target_os = "android")]
#[path = "android.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "linux/mod.rs"]
mod platform;

#[derive(Clone, Copy)]
pub enum Credential<'a> {
    DeviceSigning,
    DeviceEncryption,
    FirstDeviceEnrollment,
    EnrollmentWipe,
    RemovalJournal(&'a str),
    RecoveryRotationJournal(&'a str),
    PendingEnrollment(&'a str),
    /// Cross-device synced account recovery code (Apple iCloud Keychain only; strictly separate from local device keys).
    RecoverySync(&'a str),
    /// Signed-out local-mode client keys, isolated from cloud enrollment credentials.
    LocalModeDevice(&'a str),
    WebsitePublish(&'a str),
    Notification,
    /// Host-owned keys such as the SQLCipher key. Never accepted by the TSX API.
    Host(&'a str),
}

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "linux", target_os = "android"))]
impl Credential<'_> {
    fn service(self) -> &'static str {
        let (release, development, staging) = match self {
            Self::DeviceSigning
            | Self::DeviceEncryption
            | Self::FirstDeviceEnrollment
            | Self::EnrollmentWipe
            | Self::RemovalJournal(_)
            | Self::RecoveryRotationJournal(_)
            | Self::PendingEnrollment(_) => ("dev.bosun.device-keys", "dev.bosun.dev.device-keys", "dev.bosun.staging.device-keys"),
            Self::RecoverySync(_) => ("dev.bosun.recovery-sync", "dev.bosun.dev.recovery-sync", "dev.bosun.staging.recovery-sync"),
            Self::LocalModeDevice(_) => ("dev.bosun.local-device-keys", "dev.bosun.dev.local-device-keys", "dev.bosun.staging.local-device-keys"),
            Self::WebsitePublish(_) => ("dev.bosun.website-publish", "dev.bosun.dev.website-publish", "dev.bosun.staging.website-publish"),
            Self::Notification => ("dev.bosun.notifications", "dev.bosun.dev.notifications", "dev.bosun.staging.notifications"),
            Self::Host(_) => ("dev.bosun.host-only", "dev.bosun.dev.host-only", "dev.bosun.staging.host-only"),
        };
        if RELEASE_STORAGE { release } else if STAGING_STORAGE { staging } else { development }
    }
}

impl<'a> Credential<'a> {
    fn account(self) -> &'a str {
        match self {
            Self::DeviceSigning => "device-signing-key",
            Self::DeviceEncryption => "device-encryption-key",
            Self::FirstDeviceEnrollment => "first-device-enrollment-v0",
            Self::EnrollmentWipe => "local-enrollment-wipe-v0",
            Self::RemovalJournal(key)
            | Self::RecoveryRotationJournal(key)
            | Self::PendingEnrollment(key)
            | Self::RecoverySync(key)
            | Self::LocalModeDevice(key) | Self::WebsitePublish(key) => key,
            Self::Notification => "notification-key",
            Self::Host(key) => key,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn is_synchronizable(self) -> bool {
        matches!(self, Self::RecoverySync(_))
    }

    fn validate(self) -> Result<(), Error> {
        if self.account().is_empty() || self.account().contains('\0') {
            return Err(Error::InvalidKey);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    InvalidKey,
    AccessGroupNotConfigured,
    Keychain(i32),
    Unavailable,
    Locked,
    Unreadable,
    OtherKeychain,
    UnlockCancelled,
    CollectionMissing,
    SecretService,
    DuplicateEntry,
    SecretServiceRequired,
    CredentialBackendConflict,
    CredentialState,
    FallbackKeyRequired,
    FallbackKeyInvalid,
    FallbackUnreadable,
    UnsupportedPlatform,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidKey => f.write_str("Invalid credential identifier"),
            Self::AccessGroupNotConfigured => f.write_str("IOS_KEYCHAIN_UNCONFIGURED"),
            Self::Keychain(status) => write!(f, "Keychain operation failed (OSStatus {status})"),
            Self::Unavailable => f.write_str("The platform credential store is unavailable"),
            Self::Locked => f.write_str("The platform credential store is locked"),
            Self::Unreadable => f.write_str("The stored credential is unreadable"),
            Self::OtherKeychain => f.write_str("A Bosun enrollment credential is in another Keychain. Check that item in Keychain Access and retry."),
            Self::UnlockCancelled => f.write_str("Unlocking the credential store was cancelled"),
            Self::CollectionMissing => f.write_str("Secret Service has no default collection"),
            Self::SecretService => f.write_str("Secret Service operation failed"),
            Self::DuplicateEntry => f.write_str("Multiple secure storage entries match the key"),
            Self::SecretServiceRequired => {
                f.write_str("This Bosun profile requires its original Secret Service")
            }
            Self::CredentialBackendConflict => {
                f.write_str("This profile uses the encrypted credential file. Restoring Secret Service requires a separate Bosun profile")
            }
            Self::CredentialState => f.write_str("Could not access the Linux credential state"),
            Self::FallbackKeyRequired => {
                f.write_str("Secret Service is unavailable. Encrypted file storage requires BOSUN_LINUX_CREDENTIAL_KEY_FILE")
            }
            Self::FallbackKeyInvalid => f.write_str("The Linux credential key file must be an absolute, private file with exactly 32 bytes"),
            Self::FallbackUnreadable => f.write_str("Could not authenticate the encrypted Linux credential store"),
            Self::UnsupportedPlatform => {
                f.write_str("Secure storage is unavailable on this platform")
            }
        }
    }
}

impl std::error::Error for Error {}

/// The credential backend name, including availability checks where needed.
pub fn backend() -> Result<&'static str, Error> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    return platform::backend();
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    return Ok("keychain");
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "linux", target_os = "android")))]
    Err(Error::UnsupportedPlatform)
}

#[cfg(target_os = "macos")]
pub use platform::{macos_credentials_ready_for_reset, reset_macos_credentials};

#[cfg(target_os = "linux")]
pub use platform::linux_data_directory;

#[cfg(target_os = "android")]
pub use platform::{
    android_data_directory, android_save_attachment, android_set_keep_awake,
    initialize_android_bridge,
};

pub fn get_bytes(key: Credential<'_>) -> Result<Option<Zeroizing<Vec<u8>>>, Error> {
    key.validate()?;
    platform::get(key).map(|value| value.map(Zeroizing::new))
}

pub fn set_bytes(key: Credential<'_>, value: &Zeroizing<Vec<u8>>) -> Result<(), Error> {
    key.validate()?;
    platform::set(key, value)
}

pub fn delete(key: Credential<'_>) -> Result<(), Error> {
    key.validate()?;
    platform::delete(key)
}

#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "linux", target_os = "android")))]
mod platform {
    use super::{Credential, Error};

    pub(super) fn get(_: Credential<'_>) -> Result<Option<Vec<u8>>, Error> {
        Err(Error::UnsupportedPlatform)
    }

    pub(super) fn set(_: Credential<'_>, _: &[u8]) -> Result<(), Error> {
        Err(Error::UnsupportedPlatform)
    }

    pub(super) fn delete(_: Credential<'_>) -> Result<(), Error> {
        Err(Error::UnsupportedPlatform)
    }
}

#[cfg(all(
    test,
    any(target_os = "macos", target_os = "ios", target_os = "linux", target_os = "android")
))]
mod tests {
    use super::Credential;

    #[test]
    fn credential_services_match_the_build_namespace() {
        let expected = match option_env!("BOSUN_RELEASE_STORAGE") {
            Some("1") => "dev.bosun",
            _ if cfg!(target_os = "macos") && option_env!("BOSUN_STAGING_STORAGE") == Some("1") => "dev.bosun.staging",
            _ => "dev.bosun.dev",
        };
        for kind in [
            Credential::DeviceSigning,
            Credential::DeviceEncryption,
            Credential::FirstDeviceEnrollment,
            Credential::EnrollmentWipe,
            Credential::RemovalJournal("fixture"),
            Credential::RecoveryRotationJournal("fixture"),
            Credential::PendingEnrollment("fixture"),
        ] {
            assert_eq!(kind.service(), format!("{expected}.device-keys"));
        }
        assert_eq!(
            Credential::Notification.service(),
            format!("{expected}.notifications"),
        );
        assert_eq!(
            Credential::Host("fixture").service(),
            format!("{expected}.host-only"),
        );
        assert_eq!(
            Credential::RecoverySync("recovery-sync-v1:fixture").service(),
            format!("{expected}.recovery-sync"),
        );
        assert!(Credential::RecoverySync("recovery-sync-v1:fixture").is_synchronizable());
        assert!(!Credential::DeviceSigning.is_synchronizable());
        assert!(!Credential::DeviceEncryption.is_synchronizable());
        assert!(!Credential::Notification.is_synchronizable());
        assert!(!Credential::Host("fixture").is_synchronizable());
    }
}
