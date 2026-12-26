//! Tells why Bosun can't open. An app that ends without a word looks broken.

use bosun_client_core::EngineError;
use bosun_client_core::credentials::CredentialError;
use bosun_client_core::local_store::LocalStoreError;

/// What the person reads when the app's data does not open.
pub fn explain(error: &EngineError) -> String {
    use LocalStoreError as Store;
    match error {
        EngineError::Store(Store::Busy) => "Bosun 已经打开了，或者还没有完全退出。请先退出另一个 Bosun，再重试。".into(),
        EngineError::Store(Store::CredentialLocked)
        | EngineError::Credential(CredentialError::Locked | CredentialError::UnlockCancelled) => {
            "钥匙串锁着，Bosun 读不到登录信息。请在“钥匙串访问”里解锁“登录”钥匙串，再重试。".into()
        }
        EngineError::Store(Store::Io(_) | Store::Sqlite(_)) => {
            format!("Bosun 打不开保存在这台电脑上的数据。请确认磁盘还有空间，再重试。\n\n{error}")
        }
        _ => format!("Bosun 打不开保存在这台电脑上的数据。数据没有被改动，可以重试。\n\n{error}"),
    }
}

/// Shows the problem and waits. True if the person wants another try.
pub fn ask_again(reason: &str) -> bool {
    eprintln!("Bosun Desktop did not start: {reason}");
    tracing::error!("did not start: {reason}");
    show("Bosun 没能打开", reason)
}

#[cfg(target_os = "macos")]
fn show(title: &str, reason: &str) -> bool {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};
    use std::ffi::c_void;

    const STOP: usize = 0;
    const DEFAULT_BUTTON: usize = 0;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFUserNotificationDisplayAlert(
            timeout: f64,
            flags: usize,
            icon: *const c_void,
            sound: *const c_void,
            localization: *const c_void,
            header: CFStringRef,
            message: CFStringRef,
            default_button: CFStringRef,
            alternate_button: CFStringRef,
            other_button: CFStringRef,
            response: *mut usize,
        ) -> i32;
    }

    let [title, reason, again, quit] = [title, reason, "重试", "退出"].map(CFString::new);
    let mut response = usize::MAX;
    let none = std::ptr::null();
    // The strings live until the call returns, which is when the person has pressed a button.
    let failed = unsafe {
        CFUserNotificationDisplayAlert(
            0.0,
            STOP,
            none,
            none,
            none,
            title.as_concrete_TypeRef(),
            reason.as_concrete_TypeRef(),
            again.as_concrete_TypeRef(),
            quit.as_concrete_TypeRef(),
            std::ptr::null(),
            &mut response,
        )
    };
    failed == 0 && response & 0x3 == DEFAULT_BUTTON
}

#[cfg(not(target_os = "macos"))]
fn show(_title: &str, _reason: &str) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_reason_says_what_to_do() {
        assert!(explain(&EngineError::Store(LocalStoreError::Busy)).contains("退出另一个 Bosun"));
        assert!(explain(&EngineError::Store(LocalStoreError::CredentialLocked)).contains("解锁"));
        assert!(explain(&EngineError::InvalidInput("x".into())).contains("没有被改动"));
    }
}
