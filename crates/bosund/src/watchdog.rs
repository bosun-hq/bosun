//! Ends a daemon that stopped working, so that the service manager starts it again.
//!
//! A thread that waits for a lock for ever stops everything that runs after it, and no error tells of it: the
//! machine looks connected and does nothing. Every step of the futures wrapped in [`watched`] is timed, so one
//! that never returns is seen, while one that only waits for something is not.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Poll};
use std::time::Duration;

const CHECK: Duration = Duration::from_secs(5);
/// Two minutes in which this process ran. Time in which the computer slept has no checks.
const CHECKS: u32 = 24;

struct Steps {
    name: &'static str,
    /// Odd while a step runs.
    count: AtomicU64,
}

static WATCHED: Mutex<Vec<Weak<Steps>>> = Mutex::new(Vec::new());

struct Watched<F> {
    steps: Arc<Steps>,
    future: Pin<Box<F>>,
}

impl<F: Future> Future for Watched<F> {
    type Output = F::Output;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<F::Output> {
        struct Step<'a>(&'a AtomicU64);
        impl Drop for Step<'_> {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::Release);
            }
        }
        let this = &mut *self;
        this.steps.count.fetch_add(1, Ordering::Release);
        let _step = Step(&this.steps.count);
        this.future.as_mut().poll(cx)
    }
}

pub(crate) fn watched<F: Future>(name: &'static str, future: F) -> impl Future<Output = F::Output> {
    let steps = Arc::new(Steps { name, count: AtomicU64::new(0) });
    let mut all = WATCHED.lock().unwrap();
    all.retain(|steps| steps.strong_count() > 0);
    all.push(Arc::downgrade(&steps));
    Watched { steps, future: Box::pin(future) }
}

/// The step that each watched future was in at the last checks, and at how many of them.
#[derive(Default)]
struct Checks(Vec<(Weak<Steps>, u64, u32)>);

impl Checks {
    /// Returns what has been in the same step for `CHECKS` checks.
    fn check(&mut self) -> Option<&'static str> {
        let now = WATCHED.lock().unwrap().clone();
        let before = std::mem::take(&mut self.0);
        let mut stuck = None;
        for weak in now {
            let Some(steps) = weak.upgrade() else { continue };
            let count = steps.count.load(Ordering::Acquire);
            let known = before.iter().find(|(known, at, _)| known.ptr_eq(&weak) && *at == count);
            let times = if count % 2 == 0 { 0 } else { known.map_or(0, |(.., times)| *times) + 1 };
            if times >= CHECKS {
                stuck = Some(steps.name);
            }
            self.0.push((weak, count, times));
        }
        stuck
    }
}

/// Watches from a thread of its own, which nothing in the daemon can hold up.
pub(crate) fn start() {
    let watch = || {
        let mut checks = Checks::default();
        loop {
            std::thread::sleep(CHECK);
            if let Some(name) = checks.check() {
                // Not through the log, which may be what is stuck. The report of the system has every thread's stack.
                eprintln!("bosund: \"{name}\" has been stuck for two minutes, so the daemon ends and is started again");
                std::process::abort();
            }
        }
    };
    if let Err(err) = std::thread::Builder::new().name("watchdog".into()).spawn(watch) {
        tracing::error!(error = %err, "nothing watches whether the daemon still works");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_step_that_never_returns_is_told_from_one_that_waits() {
        let lock = Arc::new(Mutex::new(()));
        let held = lock.lock().unwrap();
        let waits = tokio::spawn(watched("waits", std::future::pending::<()>()));
        let blocked = {
            let lock = Arc::clone(&lock);
            tokio::spawn(watched("blocked", async move { drop(lock.lock().unwrap()) }))
        };
        while !WATCHED.lock().unwrap().iter().filter_map(Weak::upgrade).any(|steps| {
            steps.name == "blocked" && steps.count.load(Ordering::Acquire) == 1
        }) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let mut checks = Checks::default();
        for _ in 1..CHECKS {
            assert_eq!(checks.check(), None);
        }
        assert_eq!(checks.check(), Some("blocked"));
        drop(held);
        blocked.await.unwrap();
        assert_eq!(checks.check(), None);
        waits.abort();
    }
}
