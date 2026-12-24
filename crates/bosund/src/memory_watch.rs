//! Writes a line to the log when the daemon uses much memory (`apps/bosund/src/event-loop-watchdog.ts`). The other
//! half of that file watches a single event loop, which this daemon does not have.

use std::time::Duration;

use tracing::warn;

const WARN_BYTES: u64 = 512 * 1024 * 1024;
const SAMPLE: Duration = Duration::from_secs(30);
/// Samples between two warnings.
const COOLDOWN: u32 = 2;

#[cfg(target_os = "linux")]
fn resident_bytes() -> Option<u64> {
    let pages: u64 = std::fs::read_to_string("/proc/self/statm").ok()?.split(' ').nth(1)?.parse().ok()?;
    // SAFETY: `sysconf` has no preconditions.
    Some(pages * u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()?)
}

#[cfg(target_os = "macos")]
fn resident_bytes() -> Option<u64> {
    // SAFETY: `info` is a zeroed `proc_taskinfo` of exactly `size` bytes.
    unsafe {
        let mut info: libc::proc_taskinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
        let read = libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDTASKINFO, 0, (&mut info as *mut libc::proc_taskinfo).cast(), size);
        (read == size).then_some(info.pti_resident_size)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn resident_bytes() -> Option<u64> {
    None
}

/// Whether to warn at this sample. `quiet` counts the samples left until the next warning.
fn is_high(bytes: u64, quiet: &mut u32) -> bool {
    *quiet = quiet.saturating_sub(1);
    if bytes < WARN_BYTES || *quiet > 0 {
        return false;
    }
    *quiet = COOLDOWN;
    true
}

pub(crate) fn start(mut shutdown: tokio::sync::watch::Receiver<bool>) {
    tokio::spawn(async move {
        let mut quiet = 0;
        while tokio::time::timeout(SAMPLE, shutdown.changed()).await.is_err() {
            let bytes = resident_bytes().unwrap_or(0);
            if is_high(bytes, &mut quiet) {
                warn!(rss_mb = bytes >> 20, threshold_mb = WARN_BYTES >> 20, "high memory usage");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warns_at_the_limit_and_at_most_once_a_minute() {
        assert!(resident_bytes().unwrap() > 1024 * 1024);
        let mut quiet = 0;
        let samples = [WARN_BYTES - 1, WARN_BYTES, WARN_BYTES * 2, WARN_BYTES * 2, 0, WARN_BYTES];
        let warned: Vec<bool> = samples.into_iter().map(|bytes| is_high(bytes, &mut quiet)).collect();
        assert_eq!(warned, [false, true, false, true, false, true]);
    }
}
