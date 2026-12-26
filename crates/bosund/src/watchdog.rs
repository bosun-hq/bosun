//! Ends a daemon that stopped working, so that the service manager starts it again.
//!
//! A thread that waits for a lock for ever stops everything that runs after it, and no error tells of it: the
//! machine looks connected and does nothing. Every step of the futures wrapped in [`watched`] is timed, so one
//! that never returns is seen, while one that only waits for something is not.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Poll};
use std::time::Duration;

const CHECK: Duration = Duration::from_secs(5);
/// Three minutes in which this process ran, longer than a slow disk or a Git command holds one step up.
/// Checks are counted, not time, so sleep and a changed clock do not matter.
const CHECKS: u32 = 36;
/// The same for a step in which the process computes, which may be long work and no lock.
const BUSY_CHECKS: u32 = 5 * CHECKS;
/// More processor time than a daemon that only waits uses in `CHECKS` checks.
const BUSY: Duration = Duration::from_secs(10);
/// How long an ordinary end may take after the signal for it.
const STOP_CHECKS: u32 = 4;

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

fn all_watched() -> Vec<Weak<Steps>> {
    WATCHED.lock().unwrap().clone()
}

/// The processor time that this process used so far.
fn processor_time() -> Duration {
    #[cfg(unix)]
    {
        let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
        if unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } == 0 {
            let usage = unsafe { usage.assume_init() };
            let time = |t: libc::timeval| Duration::from_secs(t.tv_sec as u64) + Duration::from_micros(t.tv_usec as u64);
            return time(usage.ru_utime) + time(usage.ru_stime);
        }
    }
    Duration::ZERO
}

struct Seen {
    steps: Weak<Steps>,
    count: u64,
    /// At how many checks in a row it was in this step, and the processor time at the first of them.
    times: u32,
    since: Duration,
}

#[derive(Default)]
struct Checks(Vec<Seen>);

impl Checks {
    /// Returns which of `now` has been in the same step for too long. `used` is the processor time so far.
    fn check(&mut self, now: Vec<Weak<Steps>>, used: Duration) -> Option<&'static str> {
        let before = std::mem::take(&mut self.0);
        let mut stuck = None;
        for weak in now {
            let Some(steps) = weak.upgrade() else { continue };
            let count = steps.count.load(Ordering::Acquire);
            if count % 2 == 0 {
                continue;
            }
            let known = before.iter().find(|seen| seen.steps.ptr_eq(&weak) && seen.count == count);
            let (times, since) = known.map_or((1, used), |seen| (seen.times + 1, seen.since));
            let limit = if used.saturating_sub(since) > BUSY { BUSY_CHECKS } else { CHECKS };
            if times >= limit {
                stuck = Some(steps.name);
            }
            self.0.push(Seen { steps: weak, count, times, since });
        }
        stuck
    }
}

/// Watches from a thread of its own, which nothing in the daemon can hold up.
pub(crate) fn start() {
    let stopping = Arc::new(AtomicBool::new(false));
    #[cfg(unix)]
    for signal in [libc::SIGTERM, libc::SIGINT] {
        let stopping = Arc::clone(&stopping);
        // The part of the daemon that ends it in order may be what is stuck.
        let noted = unsafe { signal_hook_registry::register(signal, move || stopping.store(true, Ordering::Relaxed)) };
        if let Err(err) = noted {
            tracing::error!(error = %err, "a daemon that is stuck will not end when it is told to");
        }
    }
    let watch = move || {
        let mut checks = Checks::default();
        let mut stop_checks = 0;
        loop {
            std::thread::sleep(CHECK);
            if stopping.load(Ordering::Relaxed) {
                stop_checks += 1;
                if stop_checks >= STOP_CHECKS {
                    std::process::exit(1);
                }
                continue;
            }
            if let Some(name) = checks.check(all_watched(), processor_time()) {
                // Not through the log, which may be what is stuck. The report of the system has every thread's stack.
                eprintln!("bosund: \"{name}\" is stuck, so the daemon ends and is started again");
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
        // The engines of other tests are watched too.
        let own = all_watched();
        let own = || {
            let named = |weak: &&Weak<Steps>| weak.upgrade().is_some_and(|steps| ["waits", "blocked"].contains(&steps.name));
            own.iter().filter(named).cloned().collect::<Vec<_>>()
        };
        while !own().iter().filter_map(Weak::upgrade).any(|steps| {
            steps.name == "blocked" && steps.count.load(Ordering::Acquire) == 1
        }) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let idle = Duration::from_secs(100);
        let mut checks = Checks::default();
        for _ in 1..CHECKS {
            assert_eq!(checks.check(own(), idle), None);
        }
        assert_eq!(checks.check(own(), idle), Some("blocked"));

        // A step in which the process computes may take longer.
        let mut checks = Checks::default();
        for n in 1..BUSY_CHECKS {
            assert_eq!(checks.check(own(), CHECK * n), None);
        }
        assert_eq!(checks.check(own(), CHECK * BUSY_CHECKS), Some("blocked"));
        drop(held);
        blocked.await.unwrap();
        assert_eq!(checks.check(own(), idle), None);
        waits.abort();
    }
}
