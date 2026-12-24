//! System keep-awake assertion (IOKit `IOPMAssertionCreateWithName` on macOS, no-op on Linux).

use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PowerError {
    #[error("{0}")]
    Platform(String),
}

/// Prevent idle system sleep while Bosun has active agent tasks running.
/// Returns `Ok(true)` if an assertion is currently held, `Ok(false)` otherwise.
pub fn set_keep_awake(enabled: bool) -> Result<bool, PowerError> {
    #[cfg(target_os = "macos")]
    {
        macos::set_keep_awake(enabled)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = enabled;
        Ok(false)
    }
}

/// RAII guard that acquires a keep-awake assertion on creation and releases it on drop.
#[derive(Debug)]
pub struct KeepAwakeGuard {
    active: bool,
}

impl KeepAwakeGuard {
    pub fn acquire() -> Result<Self, PowerError> {
        let active = set_keep_awake(true)?;
        Ok(Self { active })
    }

    pub fn is_active(&self) -> bool {
        self.active
    }
}

impl Drop for KeepAwakeGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = set_keep_awake(false);
            self.active = false;
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::PowerError;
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

    pub fn set_keep_awake(enabled: bool) -> Result<bool, PowerError> {
        let mut assertion = ASSERTION
            .lock()
            .map_err(|_| PowerError::Platform("Power assertion lock failed".into()))?;
        match (*assertion, enabled) {
            (None, true) => *assertion = Some(acquire()?),
            (Some(id), false) => {
                if unsafe { IOPMAssertionRelease(id) } != 0 {
                    return Err(PowerError::Platform("Power assertion release failed".into()));
                }
                *assertion = None;
            }
            _ => {}
        }
        Ok(assertion.is_some())
    }

    fn acquire() -> Result<u32, PowerError> {
        unsafe {
            const UTF8: u32 = 0x0800_0100;
            const ASSERTION_LEVEL_ON: u32 = 255;
            let kind = CFStringCreateWithCString(
                std::ptr::null(),
                c"PreventUserIdleSystemSleep".as_ptr(),
                UTF8,
            );
            if kind.is_null() {
                return Err(PowerError::Platform(
                    "Power assertion type allocation failed".into(),
                ));
            }
            let name = CFStringCreateWithCString(
                std::ptr::null(),
                c"Bosun has running tasks".as_ptr(),
                UTF8,
            );
            let mut id = 0;
            let result = if name.is_null() {
                Err(PowerError::Platform(
                    "Power assertion name allocation failed".into(),
                ))
            } else {
                let status = IOPMAssertionCreateWithName(kind, ASSERTION_LEVEL_ON, name, &mut id);
                CFRelease(name);
                if status == 0 {
                    Ok(id)
                } else {
                    Err(PowerError::Platform(
                        "Power assertion creation failed".into(),
                    ))
                }
            };
            CFRelease(kind);
            result
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn idle_sleep_assertion_acquires_and_releases() {
        // Releasing when no assertion is held is always a clean no-op.
        assert_eq!(set_keep_awake(false), Ok(false));

        // Inside restricted sandboxes, macOS blocks Mach IPC to `powerd`; when permitted,
        // verify idempotent acquire + release + KeepAwakeGuard drop.
        match set_keep_awake(true) {
            Ok(true) => {
                assert_eq!(set_keep_awake(true), Ok(true));
                assert_eq!(set_keep_awake(false), Ok(false));
                assert_eq!(set_keep_awake(false), Ok(false));
                let guard = KeepAwakeGuard::acquire().unwrap();
                assert!(guard.is_active());
                drop(guard);
                assert_eq!(set_keep_awake(false), Ok(false));
            }
            Ok(false) => panic!("expected active assertion on macOS"),
            Err(PowerError::Platform(_)) => {
                // Sandboxed environment without powerd Mach service access.
            }
        }
    }
}
