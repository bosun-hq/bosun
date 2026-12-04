//! A simulator-only fixture binary. It is installed in three different app bundles.

#[cfg(target_os = "ios")]
use std::ffi::{CStr, c_char};

/// Run a fixed operation against a synthetic fixture account.
///
/// # Safety
/// Both pointers must reference valid, NUL-terminated strings for the call.
#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bosun_keychain_smoke(operation: *const c_char, key: *const c_char) -> i32 {
    let result = std::panic::catch_unwind(|| {
        let operation = unsafe { CStr::from_ptr(operation) }.to_str().unwrap();
        let key = unsafe { CStr::from_ptr(key) }.to_str().unwrap();
        run(operation, key);
    });
    i32::from(result.is_err())
}

#[cfg(target_os = "ios")]
fn run(operation: &str, key: &str) {
    use bosun_credentials::{Credential, Zeroizing, delete, get_bytes, set_bytes};

    assert!(key.starts_with("bosun-simulator-test-"));
    let shared = Credential::Notification;
    let host = Credential::Host(key);
    let signing = Credential::DeviceSigning;
    let final_value = key.as_bytes();
    let fixture = Zeroizing::new(final_value.to_vec());

    match operation {
        "write" => {
            assert!(get_bytes(shared).unwrap().is_none());
            set_bytes(shared, &Zeroizing::new(vec![1, 2, 3])).unwrap();
            set_bytes(shared, &fixture).unwrap();
            set_bytes(host, &fixture).unwrap();
            set_bytes(signing, &fixture).unwrap();
            for credential in [shared, host, signing] {
                assert_eq!(
                    get_bytes(credential).unwrap().unwrap().as_slice(),
                    final_value
                );
            }
        }
        "read-delete" => {
            assert_eq!(get_bytes(shared).unwrap().unwrap().as_slice(), final_value);
            for private in [host, signing] {
                assert!(!matches!(get_bytes(private), Ok(Some(_))));
                assert!(set_bytes(private, &fixture).is_err());
            }
            delete(shared).unwrap();
            delete(shared).unwrap();
            assert!(get_bytes(shared).unwrap().is_none());
        }
        "deny" => {
            assert!(!matches!(get_bytes(shared), Ok(Some(_))));
            assert!(set_bytes(shared, &fixture).is_err());
        }
        "absent" => {
            assert!(get_bytes(shared).unwrap().is_none());
            for private in [host, signing] {
                assert_eq!(get_bytes(private).unwrap().unwrap().as_slice(), final_value);
                delete(private).unwrap();
            }
        }
        _ => panic!("unknown fixture operation"),
    }
}
