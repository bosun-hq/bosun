use core_foundation::{
    base::TCFType,
    string::{CFString, CFStringRef},
};
use security_framework::passwords::{
    PasswordOptions, delete_generic_password_options, generic_password,
};
use security_framework_sys::{
    base::{errSecAuthFailed, errSecItemNotFound},
    item::kSecUseAuthenticationUI,
};

use super::{Credential, Error};

#[cfg(target_os = "macos")]
#[path = "macos_keychain.rs"]
mod macos;

#[cfg(target_os = "macos")]
pub use macos::{macos_credentials_ready_for_reset, reset_macos_credentials};

const INTERACTION_NOT_ALLOWED: i32 = -25308;
const INTERACTION_REQUIRED: i32 = -25315;
const USER_CANCELED: i32 = -128;
const MISSING_ENTITLEMENT: i32 = -34018;
#[cfg(target_os = "macos")]
const SEC_NOT_AVAILABLE: i32 = -25291;

unsafe extern "C" {
    static kSecUseAuthenticationUIFail: CFStringRef;
    #[cfg(target_os = "macos")]
    static kSecUseDataProtectionKeychain: CFStringRef;
    #[cfg(target_os = "macos")]
    static kSecAttrAccessible: CFStringRef;
    #[cfg(target_os = "macos")]
    static kSecAttrAccessibleAfterFirstUnlock: CFStringRef;
    #[cfg(target_os = "macos")]
    static kSecMatchLimitOne: CFStringRef;
}

fn no_authentication_ui(options: &mut PasswordOptions) {
    // FAIL distinguishes an existing, inaccessible key from a missing key.
    // PasswordOptions has no setter for this query attribute.
    #[allow(deprecated)]
    unsafe {
        options.query.push((
            CFString::wrap_under_get_rule(kSecUseAuthenticationUI),
            CFString::wrap_under_get_rule(kSecUseAuthenticationUIFail).into_CFType(),
        ));
    }
}

#[cfg(target_os = "macos")]
fn with_keychain<T>(
    key: Credential<'_>,
    noninteractive: bool,
    action: impl FnOnce() -> Result<T, Error>,
) -> Result<T, Error> {
    use security_framework::os::macos::keychain::SecKeychain;
    use std::sync::{Mutex, TryLockError};

    // The legacy login keychain can prompt for an item's ACL independently
    // of the SecItem authentication flag. Serialize credential operations
    // while changing the process's legacy interaction setting.
    static KEYCHAIN: Mutex<()> = Mutex::new(());
    let _guard = if matches!(key, Credential::Host(_)) {
        match KEYCHAIN.try_lock() {
            Ok(lock) => lock,
            Err(TryLockError::WouldBlock) => return Err(Error::Locked),
            Err(TryLockError::Poisoned(_)) => return Err(Error::Unavailable),
        }
    } else {
        KEYCHAIN.lock().map_err(|_| Error::Unavailable)?
    };
    let _interaction = if (noninteractive || matches!(key, Credential::Host(_)))
        && SecKeychain::user_interaction_allowed()
            .map_err(|error| keychain_error(key, error.code()))?
    {
        Some(
            SecKeychain::disable_user_interaction()
                .map_err(|error| keychain_error(key, error.code()))?,
        )
    } else {
        None
    };
    action()
}

#[cfg(target_os = "ios")]
fn with_keychain<T>(
    _: Credential<'_>,
    _: bool,
    action: impl FnOnce() -> Result<T, Error>,
) -> Result<T, Error> {
    action()
}

fn options(key: Credential<'_>) -> Result<PasswordOptions, Error> {
    let mut options = PasswordOptions::new_generic_password(key.service(), key.account());
    options.set_access_synchronized(Some(key.is_synchronizable()));
    #[cfg(target_os = "ios")]
    options.set_access_group(access_group(key)?);
    Ok(options)
}

#[cfg(all(target_os = "ios", not(debug_assertions)))]
const _: () = {
    let shared = env!("BOSUN_KEYCHAIN_ACCESS_GROUP", "Configure the shared iOS Keychain access group");
    let private = env!("BOSUN_KEYCHAIN_PRIVATE_ACCESS_GROUP", "Configure the private iOS Keychain access group");
    assert!(!shared.is_empty(), "Configure the shared iOS Keychain access group");
    assert!(!private.is_empty(), "Configure the private iOS Keychain access group");
};

#[cfg(target_os = "ios")]
fn access_group(key: Credential<'_>) -> Result<&'static str, Error> {
    let shared = option_env!("BOSUN_KEYCHAIN_ACCESS_GROUP").filter(|group| !group.is_empty());
    let private =
        option_env!("BOSUN_KEYCHAIN_PRIVATE_ACCESS_GROUP").filter(|group| !group.is_empty());
    if shared.is_some() && shared == private {
        return Err(Error::AccessGroupNotConfigured);
    }
    match key {
        Credential::Notification => shared,
        _ => private,
    }
    .ok_or(Error::AccessGroupNotConfigured)
}

fn keychain_error(key: Credential<'_>, status: i32) -> Error {
    match status {
        MISSING_ENTITLEMENT if key.is_synchronizable() => Error::Unavailable,
        #[cfg(target_os = "ios")]
        MISSING_ENTITLEMENT => Error::AccessGroupNotConfigured,
        #[cfg(target_os = "macos")]
        SEC_NOT_AVAILABLE if key.is_synchronizable() => Error::Unavailable,
        INTERACTION_NOT_ALLOWED | INTERACTION_REQUIRED => Error::Locked,
        USER_CANCELED => Error::UnlockCancelled,
        // A file-based macOS keychain can report this when the binary
        // lacks access to an existing item and prompting is disabled.
        status if status == errSecAuthFailed && matches!(key, Credential::Host(_)) => Error::Locked,
        _ => Error::Keychain(status),
    }
}

#[cfg(target_os = "macos")]
mod macos_sync {
    use core_foundation::{
        base::{CFType, CFTypeRef, TCFType},
        boolean::CFBoolean,
        data::{CFData, CFDataRef},
        dictionary::CFDictionary,
        string::{CFString, CFStringRef},
    };
    use security_framework_sys::{
        base::{errSecDuplicateItem, errSecItemNotFound, errSecSuccess},
        item::{
            kSecAttrAccount, kSecAttrService, kSecAttrSynchronizable, kSecClass,
            kSecClassGenericPassword, kSecMatchLimit, kSecReturnData, kSecUseAuthenticationUI,
            kSecValueData,
        },
        keychain_item::{SecItemAdd, SecItemCopyMatching, SecItemDelete, SecItemUpdate},
    };

    use super::{
        Credential, Error, kSecAttrAccessible, kSecAttrAccessibleAfterFirstUnlock,
        kSecMatchLimitOne, kSecUseAuthenticationUIFail, kSecUseDataProtectionKeychain,
        keychain_error,
    };

    fn cf(constant: CFStringRef) -> CFString {
        unsafe { CFString::wrap_under_get_rule(constant) }
    }

    fn identity_pairs(key: Credential<'_>) -> [(CFString, CFType); 5] {
        unsafe {
            [
                (cf(kSecClass), cf(kSecClassGenericPassword).into_CFType()),
                (cf(kSecAttrService), CFString::from(key.service()).into_CFType()),
                (cf(kSecAttrAccount), CFString::from(key.account()).into_CFType()),
                (cf(kSecAttrSynchronizable), CFBoolean::true_value().into_CFType()),
                (cf(kSecUseDataProtectionKeychain), CFBoolean::true_value().into_CFType()),
            ]
        }
    }

    pub(super) fn get(key: Credential<'_>) -> Result<Option<Vec<u8>>, Error> {
        let mut pairs = identity_pairs(key).to_vec();
        unsafe {
            pairs.extend([
                (cf(kSecReturnData), CFBoolean::true_value().into_CFType()),
                (cf(kSecMatchLimit), cf(kSecMatchLimitOne).into_CFType()),
                (cf(kSecUseAuthenticationUI), cf(kSecUseAuthenticationUIFail).into_CFType()),
            ]);
        }
        let query = CFDictionary::from_CFType_pairs(&pairs);
        let mut result: CFTypeRef = std::ptr::null();
        let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
        if status == errSecItemNotFound {
            return Ok(None);
        }
        if status != errSecSuccess {
            return Err(keychain_error(key, status));
        }
        if result.is_null() {
            return Ok(None);
        }
        let data = unsafe { CFData::wrap_under_create_rule(result as CFDataRef) };
        Ok(Some(data.bytes().to_vec()))
    }

    pub(super) fn set(key: Credential<'_>, value: &[u8]) -> Result<(), Error> {
        let identity = identity_pairs(key);
        let (data, accessibility) = unsafe {
            (
                (cf(kSecValueData), CFData::from_buffer(value).into_CFType()),
                (cf(kSecAttrAccessible), cf(kSecAttrAccessibleAfterFirstUnlock).into_CFType()),
            )
        };
        let mut create = identity.to_vec();
        create.extend([data.clone(), accessibility.clone()]);
        let add = CFDictionary::from_CFType_pairs(&create);
        let status = unsafe { SecItemAdd(add.as_concrete_TypeRef(), std::ptr::null_mut()) };
        let status = if status == errSecDuplicateItem {
            let matching = CFDictionary::from_CFType_pairs(&identity);
            let update = CFDictionary::from_CFType_pairs(&[data, accessibility]);
            unsafe { SecItemUpdate(matching.as_concrete_TypeRef(), update.as_concrete_TypeRef()) }
        } else {
            status
        };
        if status == errSecSuccess {
            Ok(())
        } else {
            Err(keychain_error(key, status))
        }
    }

    pub(super) fn delete(key: Credential<'_>) -> Result<(), Error> {
        let query = CFDictionary::from_CFType_pairs(&identity_pairs(key));
        let status = unsafe { SecItemDelete(query.as_concrete_TypeRef()) };
        if status == errSecSuccess || status == errSecItemNotFound {
            Ok(())
        } else {
            Err(keychain_error(key, status))
        }
    }
}

pub(super) fn get(key: Credential<'_>) -> Result<Option<Vec<u8>>, Error> {
    #[cfg(target_os = "macos")]
    if key.is_synchronizable() {
        return macos_sync::get(key);
    }
    with_keychain(key, true, || {
        let mut opts = options(key)?;
        if cfg!(target_os = "macos") || matches!(key, Credential::Host(_)) {
            no_authentication_ui(&mut opts);
        }
        match generic_password(opts) {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.code() == errSecItemNotFound => Ok(None),
            #[cfg(target_os = "macos")]
            Err(error) => Err(macos::read_error(key, error.code())),
            #[cfg(target_os = "ios")]
            Err(error) => Err(keychain_error(key, error.code())),
        }
    })
}

pub(super) fn delete(key: Credential<'_>) -> Result<(), Error> {
    #[cfg(target_os = "macos")]
    if key.is_synchronizable() {
        return macos_sync::delete(key);
    }
    with_keychain(key, false, || {
        match delete_generic_password_options(options(key)?) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == errSecItemNotFound => Ok(()),
            Err(error) => Err(keychain_error(key, error.code())),
        }
    })
}

#[cfg(target_os = "macos")]
pub(super) fn set(key: Credential<'_>, value: &[u8]) -> Result<(), Error> {
    if key.is_synchronizable() {
        return macos_sync::set(key, value);
    }
    with_keychain(key, false, || {
        security_framework::passwords::set_generic_password_options(value, options(key)?)
            .map_err(|error| keychain_error(key, error.code()))
    })
}

#[cfg(target_os = "ios")]
pub(super) fn set(key: Credential<'_>, value: &[u8]) -> Result<(), Error> {
    use core_foundation::{boolean::CFBoolean, data::CFData, dictionary::CFDictionary};
    use security_framework::access_control::{ProtectionMode, SecAccessControl};
    use security_framework_sys::{
        base::{errSecDuplicateItem, errSecSuccess},
        item::{
            kSecAttrAccessControl, kSecAttrAccessGroup, kSecAttrAccount, kSecAttrService,
            kSecAttrSynchronizable, kSecClass, kSecClassGenericPassword, kSecValueData,
        },
        keychain_item::{SecItemAdd, SecItemUpdate},
    };

    // The lock-screen extension needs an entry available after the first unlock.
    // Keep the protection attribute out of the identity query used for updates.
    let protection = match key {
        Credential::DeviceSigning
        | Credential::DeviceEncryption
        | Credential::LocalModeDevice(_)
        | Credential::FirstDeviceEnrollment
        | Credential::EnrollmentWipe
        | Credential::RemovalJournal(_)
        | Credential::RecoveryRotationJournal(_)
        | Credential::PendingEnrollment(_)
        | Credential::WebsitePublish(_) => ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly,
        Credential::RecoverySync(_) => ProtectionMode::AccessibleAfterFirstUnlock,
        Credential::Notification | Credential::Host(_) => {
            ProtectionMode::AccessibleAfterFirstUnlockThisDeviceOnly
        }
    };
    let control = SecAccessControl::create_with_protection(Some(protection), 0)
        .map_err(|error| keychain_error(key, error.code()))?;
    let group = access_group(key)?;
    // Security.framework owns these CFString constants. The dictionaries retain
    // their values until the corresponding SecItem call returns.
    let (identity, data, protection) = unsafe {
        let cf = |constant| CFString::wrap_under_get_rule(constant);
        (
            [
                (cf(kSecClass), cf(kSecClassGenericPassword).into_CFType()),
                (
                    cf(kSecAttrService),
                    CFString::from(key.service()).into_CFType(),
                ),
                (
                    cf(kSecAttrAccount),
                    CFString::from(key.account()).into_CFType(),
                ),
                (cf(kSecAttrAccessGroup), CFString::from(group).into_CFType()),
                (
                    cf(kSecAttrSynchronizable),
                    if key.is_synchronizable() {
                        CFBoolean::true_value().into_CFType()
                    } else {
                        CFBoolean::false_value().into_CFType()
                    },
                ),
            ],
            (cf(kSecValueData), CFData::from_buffer(value).into_CFType()),
            (cf(kSecAttrAccessControl), control.into_CFType()),
        )
    };
    let mut create = identity.to_vec();
    create.extend([data.clone(), protection.clone()]);
    let add = CFDictionary::from_CFType_pairs(&create);
    let status = unsafe { SecItemAdd(add.as_concrete_TypeRef(), std::ptr::null_mut()) };
    let status = if status == errSecDuplicateItem {
        let matching = CFDictionary::from_CFType_pairs(&identity);
        let update = CFDictionary::from_CFType_pairs(&[data, protection]);
        unsafe { SecItemUpdate(matching.as_concrete_TypeRef(), update.as_concrete_TypeRef()) }
    } else {
        status
    };
    if status == errSecSuccess {
        Ok(())
    } else {
        Err(keychain_error(key, status))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_mutation_errors_keep_the_retryable_mapping() {
        assert!(matches!(
            keychain_error(Credential::Host("fixture"), errSecAuthFailed),
            Error::Locked
        ));
        assert!(matches!(
            keychain_error(Credential::DeviceSigning, errSecAuthFailed),
            Error::Keychain(_)
        ));
    }
}
