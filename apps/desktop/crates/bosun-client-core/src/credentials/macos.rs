use core_foundation::{
    base::{CFType, CFTypeRef, TCFType},
    boolean::CFBoolean,
    data::{CFData, CFDataRef},
    dictionary::CFDictionary,
    string::{CFString, CFStringRef},
};
use security_framework::{
    item::{ItemClass, ItemSearchOptions, Limit, Reference, SearchResult},
    os::macos::{
        keychain::{SecKeychain, SecPreferencesDomain},
        keychain_item::SecKeychainItem,
    },
    passwords::{
        PasswordOptions, delete_generic_password_options, generic_password,
        set_generic_password_options,
    },
};
use security_framework_sys::{
    base::{
        SecKeychainItemRef, SecKeychainRef, errSecAuthFailed as ERR_SEC_AUTH_FAILED,
        errSecDuplicateItem, errSecItemNotFound, errSecSuccess,
    },
    item::{
        kSecAttrAccount, kSecAttrService, kSecAttrSynchronizable, kSecClass,
        kSecClassGenericPassword, kSecMatchLimit, kSecReturnData, kSecUseAuthenticationUI,
        kSecValueData,
    },
    keychain_item::{
        SecItemAdd, SecItemCopyMatching, SecItemDelete, SecItemUpdate, SecKeychainItemDelete,
    },
};
use std::sync::{Mutex, TryLockError};

use super::{CredentialError as Error, CredentialKey};

const INTERACTION_NOT_ALLOWED: i32 = -25308;
const INTERACTION_REQUIRED: i32 = -25315;
const USER_CANCELED: i32 = -128;
const MISSING_ENTITLEMENT: i32 = -34018;
const SEC_NOT_AVAILABLE: i32 = -25291;
const INVALID_OWNER_EDIT: i32 = -25244;
const DECODE_FAILED: i32 = -26275;
const UNLOCKED: u32 = 1;

unsafe extern "C" {
    static kSecUseAuthenticationUIFail: CFStringRef;
    static kSecUseDataProtectionKeychain: CFStringRef;
    static kSecAttrAccessible: CFStringRef;
    static kSecAttrAccessibleAfterFirstUnlock: CFStringRef;
    static kSecMatchLimitOne: CFStringRef;
    fn SecKeychainGetStatus(keychain: SecKeychainRef, status: *mut u32) -> i32;
    fn SecKeychainItemCopyKeychain(item: SecKeychainItemRef, keychain: *mut SecKeychainRef) -> i32;
}

fn cf(constant: CFStringRef) -> CFString {
    unsafe { CFString::wrap_under_get_rule(constant) }
}

fn no_authentication_ui(options: &mut PasswordOptions) {
    #[allow(deprecated)]
    unsafe {
        options.query.push((
            CFString::wrap_under_get_rule(kSecUseAuthenticationUI),
            CFString::wrap_under_get_rule(kSecUseAuthenticationUIFail).into_CFType(),
        ));
    }
}

fn with_keychain<T>(
    key: &CredentialKey,
    noninteractive: bool,
    action: impl FnOnce() -> Result<T, Error>,
) -> Result<T, Error> {
    static KEYCHAIN: Mutex<()> = Mutex::new(());
    let _guard = if key.is_host() {
        match KEYCHAIN.try_lock() {
            Ok(lock) => lock,
            Err(TryLockError::WouldBlock) => return Err(Error::Locked),
            Err(TryLockError::Poisoned(_)) => return Err(Error::Unavailable),
        }
    } else {
        KEYCHAIN.lock().map_err(|_| Error::Unavailable)?
    };
    let _interaction = if (noninteractive || key.is_host())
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

fn options(key: &CredentialKey) -> PasswordOptions {
    let mut opts = PasswordOptions::new_generic_password(key.service(), key.account());
    opts.set_access_synchronized(Some(key.is_synchronizable()));
    opts
}

fn keychain_error(key: &CredentialKey, status: i32) -> Error {
    match status {
        MISSING_ENTITLEMENT if key.is_synchronizable() => Error::Unavailable,
        SEC_NOT_AVAILABLE if key.is_synchronizable() => Error::Unavailable,
        INTERACTION_NOT_ALLOWED | INTERACTION_REQUIRED => Error::Locked,
        USER_CANCELED => Error::UnlockCancelled,
        status if status == ERR_SEC_AUTH_FAILED && key.is_host() => Error::Locked,
        _ => Error::Keychain(status),
    }
}

fn user_keychain() -> Result<SecKeychain, Error> {
    SecKeychain::default_for_domain(SecPreferencesDomain::User)
        .map_err(|error| Error::Keychain(error.code()))
}

fn is_unlocked(keychain: &SecKeychain) -> Result<bool, Error> {
    let mut bits = 0;
    let status = unsafe { SecKeychainGetStatus(keychain.as_concrete_TypeRef(), &mut bits) };
    if status != errSecSuccess {
        return Err(Error::Keychain(status));
    }
    Ok(bits & UNLOCKED != 0)
}

fn password_refs(service: &str) -> ItemSearchOptions {
    let mut search = ItemSearchOptions::new();
    search
        .class(ItemClass::generic_password())
        .service(service)
        .cloud_sync(Some(false))
        .load_refs(true);
    search
}

fn item_keychain(item: &SecKeychainItem) -> Result<SecKeychain, Error> {
    let mut chain = std::ptr::null_mut();
    let status = unsafe { SecKeychainItemCopyKeychain(item.as_concrete_TypeRef(), &mut chain) };
    if status != errSecSuccess {
        return Err(Error::Keychain(status));
    }
    if chain.is_null() {
        return Err(Error::Unavailable);
    }
    Ok(unsafe { SecKeychain::wrap_under_create_rule(chain) })
}

fn matching_keychain(key: &CredentialKey) -> Option<SecKeychain> {
    let results = password_refs(key.service())
        .account(key.account())
        .limit(1)
        .search()
        .ok()?;
    let SearchResult::Ref(Reference::KeychainItem(item)) = results.first()? else {
        return None;
    };
    item_keychain(item).ok()
}

fn read_error(key: &CredentialKey, status: i32) -> Error {
    if !matches!(
        status,
        ERR_SEC_AUTH_FAILED
            | INTERACTION_NOT_ALLOWED
            | INTERACTION_REQUIRED
            | INVALID_OWNER_EDIT
            | DECODE_FAILED
    ) {
        return keychain_error(key, status);
    }
    let unlocked = match matching_keychain(key) {
        Some(chain) => is_unlocked(&chain).ok(),
        None => user_keychain()
            .and_then(|chain| is_unlocked(&chain))
            .ok()
            .filter(|unlocked| !*unlocked),
    };
    match unlocked {
        Some(false) => Error::Locked,
        Some(true) => Error::Unreadable,
        None if matches!(status, INVALID_OWNER_EDIT | DECODE_FAILED) => Error::Unreadable,
        None => Error::Unavailable,
    }
}

fn sync_identity_pairs(key: &CredentialKey) -> [(CFString, CFType); 5] {
    unsafe {
        [
            (cf(kSecClass), cf(kSecClassGenericPassword).into_CFType()),
            (cf(kSecAttrService), CFString::from(key.service()).into_CFType()),
            (cf(kSecAttrAccount), CFString::from(key.account()).into_CFType()),
            (cf(kSecAttrSynchronizable), CFBoolean::true_value().into_CFType()),
            (
                cf(kSecUseDataProtectionKeychain),
                CFBoolean::true_value().into_CFType(),
            ),
        ]
    }
}

fn get_sync(key: &CredentialKey) -> Result<Option<Vec<u8>>, Error> {
    let mut pairs = sync_identity_pairs(key).to_vec();
    unsafe {
        pairs.extend([
            (cf(kSecReturnData), CFBoolean::true_value().into_CFType()),
            (cf(kSecMatchLimit), cf(kSecMatchLimitOne).into_CFType()),
            (
                cf(kSecUseAuthenticationUI),
                cf(kSecUseAuthenticationUIFail).into_CFType(),
            ),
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

fn set_sync(key: &CredentialKey, value: &[u8]) -> Result<(), Error> {
    let identity = sync_identity_pairs(key);
    let (data, accessibility) = unsafe {
        (
            (cf(kSecValueData), CFData::from_buffer(value).into_CFType()),
            (
                cf(kSecAttrAccessible),
                cf(kSecAttrAccessibleAfterFirstUnlock).into_CFType(),
            ),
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

fn delete_sync(key: &CredentialKey) -> Result<(), Error> {
    let query = CFDictionary::from_CFType_pairs(&sync_identity_pairs(key));
    let status = unsafe { SecItemDelete(query.as_concrete_TypeRef()) };
    if status == errSecSuccess || status == errSecItemNotFound {
        Ok(())
    } else {
        Err(keychain_error(key, status))
    }
}

pub(super) fn get(key: &CredentialKey) -> Result<Option<Vec<u8>>, Error> {
    if key.is_synchronizable() {
        return get_sync(key);
    }
    with_keychain(key, true, || {
        let mut opts = options(key);
        no_authentication_ui(&mut opts);
        match generic_password(opts) {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.code() == errSecItemNotFound => Ok(None),
            Err(error) => Err(read_error(key, error.code())),
        }
    })
}

/// macOS shows its own question when another build of the app saved the secret.
pub(super) fn get_asking(key: &CredentialKey) -> Result<Option<Vec<u8>>, Error> {
    if key.is_synchronizable() {
        return get_sync(key);
    }
    with_keychain(key, false, || match generic_password(options(key)) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.code() == errSecItemNotFound => Ok(None),
        Err(error) => Err(read_error(key, error.code())),
    })
}

pub(super) fn set(key: &CredentialKey, value: &[u8]) -> Result<(), Error> {
    if key.is_synchronizable() {
        return set_sync(key, value);
    }
    with_keychain(key, true, || {
        set_generic_password_options(value, options(key))
            .map_err(|error| keychain_error(key, error.code()))
    })
}

pub(super) fn delete(key: &CredentialKey) -> Result<(), Error> {
    if key.is_synchronizable() {
        return delete_sync(key);
    }
    with_keychain(key, true, || match delete_generic_password_options(options(key)) {
        Ok(()) => Ok(()),
        Err(error) if error.code() == errSecItemNotFound => Ok(()),
        Err(error) => Err(keychain_error(key, error.code())),
    })
}

fn enrollment_items(chain: Option<&SecKeychain>) -> Result<Vec<SecKeychainItem>, Error> {
    let db_key = CredentialKey::sqlcipher_key();
    let scopes: [(&'static str, Option<&str>); 3] = [
        (db_key.service(), Some(db_key.account())),
        (CredentialKey::DeviceSigning.service(), None),
        (
            CredentialKey::Notification.service(),
            Some(CredentialKey::Notification.account()),
        ),
    ];
    let mut items = Vec::new();
    for (service, account) in scopes {
        let mut search = password_refs(service);
        search.limit(Limit::All);
        if let Some(chain) = chain {
            search.keychains(std::slice::from_ref(chain));
        }
        if let Some(account) = account {
            search.account(account);
        }
        let results = match search.search() {
            Ok(results) => results,
            Err(error) if error.code() == errSecItemNotFound => continue,
            Err(error) => return Err(Error::Keychain(error.code())),
        };
        for result in results {
            let SearchResult::Ref(Reference::KeychainItem(item)) = result else {
                return Err(Error::Unavailable);
            };
            items.push(item);
        }
    }
    Ok(items)
}

fn user_keychain_for_reset() -> Result<SecKeychain, Error> {
    let chain = user_keychain()?;
    if !is_unlocked(&chain)? {
        return Err(Error::Locked);
    }
    for item in enrollment_items(None)? {
        if item_keychain(&item)? != chain {
            return Err(Error::OtherKeychain);
        }
    }
    Ok(chain)
}

pub(super) fn macos_credentials_ready_for_reset() -> Result<(), Error> {
    let db_key = CredentialKey::sqlcipher_key();
    with_keychain(&db_key, true, || user_keychain_for_reset().map(drop))
}

pub(super) fn reset_macos_credentials() -> Result<(), Error> {
    let db_key = CredentialKey::sqlcipher_key();
    with_keychain(&db_key, true, || {
        let chain = user_keychain_for_reset()?;
        for item in enrollment_items(Some(&chain))? {
            let status = unsafe { SecKeychainItemDelete(item.as_concrete_TypeRef()) };
            if status != errSecSuccess && status != errSecItemNotFound {
                if !is_unlocked(&chain)? {
                    return Err(Error::Locked);
                }
                return Err(Error::Keychain(status));
            }
        }
        Ok(())
    })
}
