use nsh_core::prelude::*;

#[cfg(target_os = "ios")]
unsafe extern "C" {
    fn bosun_install_ios_snapshot_cover();
}

#[native_module("bosun/power")]
fn native(registry: &mut Registry) {
    #[cfg(target_os = "ios")]
    unsafe {
        bosun_install_ios_snapshot_cover();
    }
    registry.module::<Power>();
}

#[module]
pub struct Power;

#[module(name = "power")]
impl Power {
    /// Prevent idle sleep on macOS or keep the foreground screen on Android.
    pub fn set_keep_awake(enabled: bool) -> Result<bool, String> {
        #[cfg(target_os = "macos")]
        return macos::set_keep_awake(enabled);
        #[cfg(target_os = "android")]
        return bosun_credentials::android_set_keep_awake(enabled).map_err(|error| error.to_string());
        #[cfg(not(any(target_os = "macos", target_os = "android")))]
        {
            let _ = enabled;
            Ok(false)
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::sync::Mutex;

    type CfString = *const c_void;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(
            allocator: *const c_void,
            bytes: *const std::ffi::c_char,
            encoding: u32,
        ) -> CfString;
        fn CFRelease(value: CfString);
    }

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOPMAssertionCreateWithName(
            kind: CfString,
            level: u32,
            name: CfString,
            id: *mut u32,
        ) -> i32;
        fn IOPMAssertionRelease(id: u32) -> i32;
    }

    static ASSERTION: Mutex<Option<u32>> = Mutex::new(None);

    pub fn set_keep_awake(enabled: bool) -> Result<bool, String> {
        let mut assertion = ASSERTION
            .lock()
            .map_err(|_| "Power assertion lock failed")?;
        match (*assertion, enabled) {
            (None, true) => *assertion = Some(acquire()?),
            (Some(id), false) => {
                // The ID stays available for retry if release fails.
                if unsafe { IOPMAssertionRelease(id) } != 0 {
                    return Err("Power assertion release failed".into());
                }
                *assertion = None;
            }
            _ => {}
        }
        Ok(assertion.is_some())
    }

    fn acquire() -> Result<u32, String> {
        // Both input strings are static, null-terminated UTF-8. The two
        // CoreFoundation objects are released after the synchronous IOKit call.
        unsafe {
            const UTF8: u32 = 0x0800_0100;
            const ASSERTION_LEVEL_ON: u32 = 255;
            let kind = CFStringCreateWithCString(
                std::ptr::null(),
                c"PreventUserIdleSystemSleep".as_ptr(),
                UTF8,
            );
            if kind.is_null() {
                return Err("Power assertion type allocation failed".into());
            }
            let name = CFStringCreateWithCString(
                std::ptr::null(),
                c"Bosun has running tasks".as_ptr(),
                UTF8,
            );
            let mut id = 0;
            let result = if name.is_null() {
                Err("Power assertion name allocation failed".into())
            } else {
                let status = IOPMAssertionCreateWithName(kind, ASSERTION_LEVEL_ON, name, &mut id);
                CFRelease(name);
                if status == 0 {
                    Ok(id)
                } else {
                    Err("Power assertion creation failed".into())
                }
            };
            CFRelease(kind);
            result
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::Power;

    #[test]
    fn idle_sleep_assertion_can_be_acquired_and_released_repeatedly() {
        let first = Power::set_keep_awake(true);
        let repeated = Power::set_keep_awake(true);
        let released = Power::set_keep_awake(false);
        let unchanged = Power::set_keep_awake(false);

        assert_eq!(first, Ok(true));
        assert_eq!(repeated, Ok(true));
        assert_eq!(released, Ok(false));
        assert_eq!(unchanged, Ok(false));
    }
}
