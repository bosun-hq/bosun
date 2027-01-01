//! Notices that a running turn has reported nothing for long. It ends nothing: a silent CLI may be working.

use std::time::Duration;
use tokio::time::Instant;

const LIMIT: Duration = Duration::from_millis(if cfg!(test) { 400 } else { 10 * 60_000 });
/// A build or a test run says nothing until it ends.
const TOOL_LIMIT: Duration = Duration::from_millis(if cfg!(test) { 2_000 } else { 60 * 60_000 });

pub(in crate::runtimes) struct Silence {
    since: Instant,
    told: bool,
}

impl Default for Silence {
    fn default() -> Self {
        Self { since: Instant::now(), told: false }
    }
}

impl Silence {
    pub(in crate::runtimes) fn heard(&mut self) {
        *self = Self::default();
    }

    /// The minutes of a silence the person has yet to be told about, and when to look again. `waits` is true
    /// while the silence is not the CLI's: it waits for the person, or its turn is ending.
    pub(in crate::runtimes) fn look(&mut self, waits: bool, working: bool) -> (Option<u64>, Instant) {
        let now = Instant::now();
        let limit = self.since + if working { TOOL_LIMIT } else { LIMIT };
        if waits || self.told {
            return (None, now + LIMIT);
        }
        if now < limit {
            // The tool may end before its longer limit does.
            return (None, limit.min(now + LIMIT));
        }
        self.told = true;
        (Some(now.duration_since(self.since).as_secs() / 60), now + LIMIT)
    }
}
