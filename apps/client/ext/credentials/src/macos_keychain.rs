use core_foundation::base::TCFType;
use security_framework::{
    item::{ItemClass, ItemSearchOptions, Limit, Reference, SearchResult},
    os::macos::{
        keychain::{SecKeychain, SecPreferencesDomain},
        keychain_item::SecKeychainItem,
    },
};
use security_framework_sys::{
    base::{
        SecKeychainItemRef, SecKeychainRef, errSecAuthFailed as AUTH_FAILED, errSecItemNotFound,
        errSecSuccess,
    },
    keychain_item::SecKeychainItemDelete,
};

use super::{
    Credential, Error, INTERACTION_NOT_ALLOWED, INTERACTION_REQUIRED, keychain_error, with_keychain,
};

const INVALID_OWNER_EDIT: i32 = -25244;
const DECODE_FAILED: i32 = -26275;
const UNLOCKED: u32 = 1; // kSecUnlockStateStatus, Security.framework SecKeychain.h
const DATABASE_KEY: Credential<'_> = Credential::Host("sqlcipher-key");

unsafe extern "C" {
    fn SecKeychainGetStatus(keychain: SecKeychainRef, status: *mut u32) -> i32;
    fn SecKeychainItemCopyKeychain(item: SecKeychainItemRef, keychain: *mut SecKeychainRef) -> i32;
}

fn user_keychain() -> Result<SecKeychain, Error> {
    SecKeychain::default_for_domain(SecPreferencesDomain::User)
        .map_err(|error| Error::Keychain(error.code()))
}

fn is_unlocked(keychain: &SecKeychain) -> Result<bool, Error> {
    let mut bits = 0;
    // The borrowed keychain remains live through the status query.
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

// Look up only the reference, with the same service and account as the
// failed read. The default keychain can differ from the item’s keychain.
fn matching_keychain(key: Credential<'_>) -> Option<SecKeychain> {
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

fn item_keychain(item: &SecKeychainItem) -> Result<SecKeychain, Error> {
    let mut chain = std::ptr::null_mut();
    // Security.framework returns a retained reference on success.
    let status = unsafe { SecKeychainItemCopyKeychain(item.as_concrete_TypeRef(), &mut chain) };
    if status != errSecSuccess {
        return Err(Error::Keychain(status));
    }
    if chain.is_null() {
        return Err(Error::Unavailable);
    }
    Ok(unsafe { SecKeychain::wrap_under_create_rule(chain) })
}

fn item_error(status: i32, unlocked: Option<bool>) -> Error {
    match unlocked {
        Some(false) => Error::Locked,
        Some(true) => Error::Unreadable,
        None if matches!(status, INVALID_OWNER_EDIT | DECODE_FAILED) => Error::Unreadable,
        None => Error::Unavailable,
    }
}

pub(super) fn read_error(key: Credential<'_>, status: i32) -> Error {
    if !matches!(
        status,
        AUTH_FAILED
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
    item_error(status, unlocked)
}

fn user_keychain_for_reset() -> Result<SecKeychain, Error> {
    let chain = user_keychain()?;
    if !is_unlocked(&chain)? {
        return Err(Error::Locked);
    }
    // Reads use the ordinary search list. Reject an enrollment item elsewhere
    // so a successful reset cannot expose another chain's old item on retry.
    require_enrollment_keychain(&chain, &enrollment_items(None)?)?;
    Ok(chain)
}

fn require_enrollment_keychain(
    chain: &SecKeychain,
    items: &[SecKeychainItem],
) -> Result<(), Error> {
    for item in items {
        if item_keychain(item)? != *chain {
            return Err(Error::OtherKeychain);
        }
    }
    Ok(())
}

/// Check the selected macOS Keychain before backing up local enrollment data.
pub fn macos_credentials_ready_for_reset() -> Result<(), Error> {
    with_keychain(DATABASE_KEY, true, || user_keychain_for_reset().map(drop))
}

fn reset_scopes() -> [(&'static str, Option<&'static str>); 3] {
    [
        (DATABASE_KEY.service(), Some(DATABASE_KEY.account())),
        (Credential::DeviceSigning.service(), None),
        (
            Credential::Notification.service(),
            Some(Credential::Notification.account()),
        ),
    ]
}

fn enrollment_items(chain: Option<&SecKeychain>) -> Result<Vec<SecKeychainItem>, Error> {
    let mut items = Vec::new();
    for (service, account) in reset_scopes() {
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

fn delete_enrollment_items(chain: &SecKeychain) -> Result<(), Error> {
    for item in enrollment_items(Some(chain))? {
        // SecItemDelete checks the decrypt ACL on file-based passwords.
        // The legacy item API deletes the matched reference without reading its value.
        let status = unsafe { SecKeychainItemDelete(item.as_concrete_TypeRef()) };
        if status != errSecSuccess && status != errSecItemNotFound {
            if !is_unlocked(chain)? {
                return Err(Error::Locked);
            }
            return Err(Error::Keychain(status));
        }
    }
    Ok(())
}

/// Remove only this build's local enrollment items from the user's default Keychain.
pub fn reset_macos_credentials() -> Result<(), Error> {
    with_keychain(DATABASE_KEY, true, || {
        delete_enrollment_items(&user_keychain_for_reset()?)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locked_keychain_and_unreadable_item_have_distinct_statuses() {
        for code in [
            AUTH_FAILED,
            INTERACTION_NOT_ALLOWED,
            INTERACTION_REQUIRED,
            INVALID_OWNER_EDIT,
            DECODE_FAILED,
        ] {
            assert_eq!(item_error(code, Some(false)), Error::Locked);
            assert_eq!(item_error(code, Some(true)), Error::Unreadable);
        }
        assert_eq!(
            item_error(INTERACTION_NOT_ALLOWED, None),
            Error::Unavailable
        );
        assert_eq!(item_error(DECODE_FAILED, None), Error::Unreadable);
    }

    #[test]
    fn reset_scope_is_fixed_to_the_selected_namespace_and_enrollment_accounts() {
        let namespace = if crate::RELEASE_STORAGE {
            "dev.bosun"
        } else if crate::STAGING_STORAGE {
            "dev.bosun.staging"
        } else {
            "dev.bosun.dev"
        };
        let [
            (host, host_account),
            (device, device_account),
            (notification, notification_account),
        ] = reset_scopes();
        assert_eq!(host, format!("{namespace}.host-only"));
        assert_eq!(host_account, Some("sqlcipher-key"));
        assert_eq!(device, format!("{namespace}.device-keys"));
        assert_eq!(device_account, None);
        assert_eq!(notification, format!("{namespace}.notifications"));
        assert_eq!(notification_account, Some("notification-key"));
    }
}
