use crate::connection::{OpenError, lock_file};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
use std::{fs, os::unix::fs::DirBuilderExt, path::Path, sync::Mutex};

// Keep this lock through sign-in, failed Keychain access and store recovery.
static LAUNCH_LOCK: Mutex<Option<fs::File>> = Mutex::new(None);

pub(crate) fn hold_launch_lock(directory: &Path) -> Result<(), OpenError> {
    let mut held = LAUNCH_LOCK
        .lock()
        .map_err(|_| "Could not inspect the launch lock")?;
    if held.is_some() {
        return Ok(());
    }

    let parent = directory.parent().ok_or("Missing launch lock directory")?;
    let name = directory
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Missing store name")?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(parent)
        .map_err(|_| "Could not create the launch lock directory")?;
    *held = Some(lock_file(&parent.join(format!(".{name}.instance.lock"))).map_err(hand_off_busy)?);
    Ok(())
}

// Older builds only hold the store lock. Both lock paths use the same handoff.
pub(crate) fn hand_off_busy(error: OpenError) -> OpenError {
    if !matches!(error, OpenError::Busy) {
        return error;
    }

    let current = NSRunningApplication::currentApplication();
    if let Some(id) = current.bundleIdentifier() {
        let running = NSRunningApplication::runningApplicationsWithBundleIdentifier(&id);
        for index in 0..running.count() {
            let other = running.objectAtIndex(index);
            if other.processIdentifier() != current.processIdentifier()
                && other.activateFromApplication_options(
                    &current,
                    NSApplicationActivationOptions::ActivateAllWindows,
                )
            {
                std::process::exit(0);
            }
        }
    }
    error
}
