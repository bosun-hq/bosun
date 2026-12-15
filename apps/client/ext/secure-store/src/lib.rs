use bosun_credentials::{Credential, Zeroizing};
use nsh_core::prelude::*;

mod account_http;
mod local_pair;
mod native_crypto;
#[cfg(target_os = "macos")]
mod staging_service;

#[native_module("bosun/native")]
fn native(registry: &mut Registry) {
    registry.module::<SecureStore>();
    registry.module::<account_http::AccountHttp>();
    registry.module::<local_pair::LocalPair>();
    registry.module::<native_crypto::NativeCrypto>();
}

#[module]
pub struct SecureStore;

#[module(name = "secureStore")]
impl SecureStore {
    /// Report which platform credential backend this profile can use.
    pub async fn backend() -> Result<String, String> {
        on_worker(|| {
            bosun_credentials::backend()
                .map(str::to_owned)
                .map_err(credential_message)
        })
        .await
    }

    /// Read an encoded device credential. A missing entry resolves to null.
    pub async fn get(key: String) -> Result<Option<String>, String> {
        on_worker(move || {
            let key = device_credential(&key)?;
            bosun_credentials::get_bytes(key)
                .map_err(credential_message)?
                .map(|value| decode_credential(&value))
                .transpose()
        })
        .await
    }

    /// Create or replace an encoded device credential.
    pub async fn set(key: String, value: String) -> Result<(), String> {
        let value = Zeroizing::new(value.into_bytes());
        on_worker(move || {
            let key = device_credential(&key)?;
            bosun_credentials::set_bytes(key, &value).map_err(credential_message)
        })
        .await
    }

    /// Delete a device credential. A missing entry is already deleted.
    pub async fn delete(key: String) -> Result<(), String> {
        on_worker(move || {
            let key = device_credential(&key)?;
            bosun_credentials::delete(key).map_err(credential_message)
        })
        .await
    }
}

fn decode_credential(value: &[u8]) -> Result<String, String> {
    std::str::from_utf8(value).map(str::to_owned).map_err(|_| {
        #[cfg(target_os = "macos")]
        return credential_message(bosun_credentials::Error::Unreadable);
        #[cfg(not(target_os = "macos"))]
        "The stored value is not UTF-8".to_owned()
    })
}

fn credential_message(error: bosun_credentials::Error) -> String {
    #[cfg(target_os = "linux")]
    {
        let code = match error {
            bosun_credentials::Error::Locked | bosun_credentials::Error::UnlockCancelled => {
                "LINUX_CREDENTIAL_LOCKED"
            }
            _ => "LINUX_CREDENTIAL_UNAVAILABLE",
        };
        format!("{code}: {error}")
    }
    #[cfg(target_os = "macos")]
    if error == bosun_credentials::Error::Unreadable {
        return "DEVICE_CREDENTIAL_UNREADABLE".into();
    }
    #[cfg(not(target_os = "linux"))]
    error.to_string()
}

fn credential_id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == 26
            && suffix.bytes().all(|c| c.is_ascii_lowercase() || (b'2'..=b'7').contains(&c))
    })
}

fn device_credential(key: &str) -> Result<Credential<'_>, String> {
    match key {
        "local-enrollment-wipe-v0" => Ok(Credential::EnrollmentWipe),
        "device-signing-key" => Ok(Credential::DeviceSigning),
        "device-encryption-key" => Ok(Credential::DeviceEncryption),
        "first-device-enrollment-v0" => Ok(Credential::FirstDeviceEnrollment),
        "local-mode:device-signing-key"
        | "local-mode:device-encryption-key"
        | "local-mode:staging:device-signing-key"
        | "local-mode:staging:device-encryption-key" => Ok(Credential::LocalModeDevice(key)),
        _ if key
            .strip_prefix("pending-enrollment-")
            .is_some_and(|id| credential_id(id, "acc_")) =>
        {
            Ok(Credential::PendingEnrollment(key))
        }
        _ if key
            .strip_prefix("device-removal-v0-")
            .and_then(|ids| ids.split_once('-'))
            .is_some_and(|(account, device)| {
                credential_id(account, "acc_") && credential_id(device, "dev_")
            }) =>
        {
            Ok(Credential::RemovalJournal(key))
        }
        _ if key
            .strip_prefix("pending-recovery-rotation-v0:")
            .and_then(|ids| ids.split_once(':'))
            .is_some_and(|(account, device)| {
                credential_id(account, "acc_") && credential_id(device, "dev_")
            }) =>
        {
            Ok(Credential::RecoveryRotationJournal(key))
        }
        _ if key
            .strip_prefix("recovery-sync-v1:")
            .is_some_and(|id| credential_id(id, "acc_")) =>
        {
            Ok(Credential::RecoverySync(key))
        }
        _ if key.strip_prefix("website-publish:here.now:")
            .and_then(|value| value.split_once(':'))
            .is_some_and(|(scope, suffix)| {
                let digest = |value: &str| value.len() == 43 &&
                    value.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-');
                digest(scope) && (suffix == "credential" || digest(suffix))
            }) => Ok(Credential::WebsitePublish(key)),
        _ => Err("Unsupported device credential".to_owned()),
    }
}

async fn on_worker<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        blocking(work)
            .await
            .map_err(|_| "Secure storage worker stopped".to_owned())?
    }
    #[cfg(target_arch = "wasm32")]
    {
        work()
    }
}

#[cfg(test)]
mod tests {
    use super::device_credential;
    use bosun_credentials::Credential;

    #[cfg(target_os = "macos")]
    #[test]
    fn damaged_device_credentials_have_a_recovery_code() {
        use super::{credential_message, decode_credential};
        use bosun_credentials::Error;

        assert_eq!(credential_message(Error::Unreadable), "DEVICE_CREDENTIAL_UNREADABLE");
        assert_eq!(decode_credential(&[0xff]), Err("DEVICE_CREDENTIAL_UNREADABLE".into()));
        assert_eq!(decode_credential(b"synthetic").as_deref(), Ok("synthetic"));
        assert_ne!(credential_message(Error::Locked), "DEVICE_CREDENTIAL_UNREADABLE");
    }

    #[test]
    fn tsx_can_only_select_device_and_enrollment_credentials() {
        assert!(matches!(
            device_credential("device-signing-key"),
            Ok(Credential::DeviceSigning)
        ));
        assert!(matches!(
            device_credential("device-encryption-key"),
            Ok(Credential::DeviceEncryption)
        ));
        assert!(matches!(
            device_credential("first-device-enrollment-v0"),
            Ok(Credential::FirstDeviceEnrollment)
        ));
        assert!(matches!(
            device_credential("local-enrollment-wipe-v0"),
            Ok(Credential::EnrollmentWipe)
        ));
        for local_key in [
            "local-mode:device-signing-key",
            "local-mode:device-encryption-key",
            "local-mode:staging:device-signing-key",
            "local-mode:staging:device-encryption-key",
        ] {
            assert!(matches!(
                device_credential(local_key),
                Ok(Credential::LocalModeDevice(key)) if key == local_key
            ));
        }
        let journal = "device-removal-v0-acc_abcdefghijklmnopqrstuvwxyz-dev_abcdefghijklmnopqrstuvwxyz";
        assert!(matches!(device_credential(journal), Ok(Credential::RemovalJournal(_))));
        let rotation = "pending-recovery-rotation-v0:acc_abcdefghijklmnopqrstuvwxyz:dev_abcdefghijklmnopqrstuvwxyz";
        assert!(matches!(
            device_credential(rotation), Ok(Credential::RecoveryRotationJournal(key)) if key == rotation
        ));
        let recovery_sync = "recovery-sync-v1:acc_abcdefghijklmnopqrstuvwxyz";
        assert!(matches!(
            device_credential(recovery_sync), Ok(Credential::RecoverySync(key)) if key == recovery_sync
        ));
        for denied in [
            "recovery-sync-v1:acc_invalid",
            "recovery-sync-v1:dev_abcdefghijklmnopqrstuvwxyz",
            "recovery-sync-v1:acc_abcdefghijklmnopqrstuvwxyz:extra",
            "device-removal-v0-acc_invalid-dev_invalid",
            "pending-recovery-rotation-v0:acc_invalid:dev_abcdefghijklmnopqrstuvwxyz",
            "pending-recovery-rotation-v0:acc_abcdefghijklmnopqrstuvwxyz:dev_abcdefghijklmnopqrstuvwxyz:extra",
            "notification-key",
            "sqlcipher-key",
            "host-only/sqlcipher-key",
            "",
        ] {
            assert_eq!(
                device_credential(denied).err().as_deref(),
                Some("Unsupported device credential")
            );
        }
    }
}
