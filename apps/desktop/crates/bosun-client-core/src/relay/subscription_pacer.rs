//! Sends one subscription per thread without exceeding what the relay accepts from an account.
//!
//! The relay cuts a connection that has too many unanswered messages, and all devices of an account share one message
//! rate. An account with hundreds of threads would lose its connection each time it opens.
//!
//! One connection takes a limited number of threads and never gives a place back. An account with more of them gets
//! further connections ("lanes"), so that each thread is followed. The first lane is the connection itself.

use std::collections::HashMap;
use std::time::Duration;

use serde_json::Value;
use tokio::time::Instant;

use super::{RelayOutbound, RelayWireMessage};

/// The relay's default for a connection. A newer relay names its own in `welcome`.
const DEFAULT_LIMIT: usize = 256;
/// Subscriptions kept free for the account's own lists and for threads the user opens.
const RESERVED: usize = 24;
/// Connections of one device, the first one included.
const MAX_LANES: usize = 8;
/// After a further connection failed, the next try waits this long.
const LANE_RETRY: Duration = Duration::from_secs(20);
/// The oldest supported relay allows 32 unanswered messages, and other requests need room too.
const MAX_IN_FLIGHT: usize = 12;
/// Each thread also costs a second request and an acknowledgement, so one device stays far below the account's 250 a second.
const PER_SECOND: f64 = 50.0;
const MIN_PER_SECOND: f64 = 6.0;
/// After this time without another cut, requests go out twice as fast again.
const RECOVERY: Duration = Duration::from_secs(60);
const BURST: f64 = 40.0;
/// A subscription without an answer gives its place to the next one after this time.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);
/// Requests queued together arrive one by one. The first ones wait this long for the others, which can matter more.
const GATHER: Duration = Duration::from_millis(15);

#[derive(Clone, Copy, PartialEq)]
enum NextLane {
    Free,
    Opening,
    /// The last try failed. The next one may start then.
    Failed(Instant),
}

struct InFlight {
    since: Instant,
    metadata: bool,
}

pub(super) struct SubscriptionPacer {
    /// The latest request is last, and goes first: threads are queued from the oldest to the newest.
    waiting: Vec<(String, RelayOutbound)>,
    in_flight: HashMap<String, InFlight>,
    /// The lane that follows a thread.
    sent: HashMap<String, usize>,
    /// How many threads each lane takes.
    lanes: Vec<usize>,
    lane: NextLane,
    /// Threads the user opened, the latest last. They keep their place across connections.
    opened: Vec<String>,
    per_second: f64,
    slowed: Instant,
    tokens: f64,
    refilled: Instant,
    /// When something can be sent next. None if nothing waits, or if only the user can free a place.
    due: Option<Instant>,
}

fn subscription(message: &RelayOutbound) -> Option<(&str, bool)> {
    match message {
        RelayOutbound::Sub { thread, meta_resume, .. } => Some((thread, meta_resume.is_some())),
        RelayOutbound::Raw(raw) if raw["t"] == "sub" => {
            Some((raw["thread"].as_str()?, raw.get("metaResume").is_some()))
        }
        _ => None,
    }
}

impl SubscriptionPacer {
    pub(super) fn new() -> Self {
        Self {
            waiting: Vec::new(),
            in_flight: HashMap::new(),
            sent: HashMap::new(),
            lanes: vec![DEFAULT_LIMIT - RESERVED],
            lane: NextLane::Free,
            opened: Vec::new(),
            per_second: PER_SECOND,
            slowed: Instant::now(),
            tokens: BURST,
            refilled: Instant::now(),
            due: None,
        }
    }

    /// A new connection starts without subscriptions.
    pub(super) fn reset(&mut self, limit: Option<usize>) {
        self.waiting.clear();
        self.in_flight.clear();
        self.sent.clear();
        self.lanes = vec![limit.unwrap_or(DEFAULT_LIMIT).saturating_sub(RESERVED)];
        self.lane = NextLane::Free;
        self.due = None;
    }

    /// Whether the threads need another connection now. The caller opens it and reports how that ended.
    pub(super) fn needs_lane(&mut self) -> bool {
        let now = Instant::now();
        let ready = match self.lane {
            NextLane::Free => true,
            NextLane::Opening => false,
            NextLane::Failed(retry) => now >= retry,
        };
        let new = self.waiting.iter().filter(|(id, _)| !self.sent.contains_key(id)).count();
        let needed = self.sent.len() + new > self.lanes.iter().sum() && self.lanes.len() < MAX_LANES;
        if needed && ready {
            self.lane = NextLane::Opening;
        }
        needed && ready
    }

    pub(super) fn lane_opened(&mut self, limit: Option<usize>) {
        self.lanes.push(limit.unwrap_or(DEFAULT_LIMIT));
        self.lane = NextLane::Free;
        self.wake();
    }

    pub(super) fn lane_failed(&mut self) {
        let retry = Instant::now() + LANE_RETRY;
        self.lane = NextLane::Failed(retry);
        self.due = Some(self.due.map_or(retry, |due| due.min(retry)));
    }

    /// The lane that follows this thread. Everything about the thread goes through it.
    pub(super) fn lane_of(&self, thread: &str) -> usize {
        self.sent.get(thread).copied().unwrap_or(0)
    }

    fn free_lane(&self) -> Option<usize> {
        (0..self.lanes.len()).find(|lane| self.sent.values().filter(|used| *used == lane).count() < self.lanes[*lane])
    }

    /// The relay cut the connection for too many messages. Other devices of the account may use most of its rate.
    pub(super) fn slow_down(&mut self) {
        self.per_second = (self.per_second / 2.0).max(MIN_PER_SECOND);
        self.slowed = Instant::now();
        self.tokens = 0.0;
        self.refilled = self.slowed;
    }

    pub(super) fn due(&self) -> Option<Instant> {
        self.due
    }

    /// Keeps a subscription until its turn. Returns the messages that go out right away.
    pub(super) fn accept(&mut self, message: RelayOutbound) -> Option<RelayOutbound> {
        if let RelayOutbound::Open { thread } = message {
            self.open(thread);
            return None;
        }
        let Some(thread) = subscription(&message).map(|(thread, _)| thread.to_owned()) else {
            return Some(message);
        };
        // Another request for a thread, for example from an earlier place, replaces the one before it.
        self.in_flight.remove(&thread);
        self.waiting.retain(|(id, _)| *id != thread);
        self.waiting.push((thread, message));
        self.due = Some(Instant::now() + GATHER);
        None
    }

    fn open(&mut self, thread: String) {
        self.opened.retain(|id| *id != thread);
        self.opened.push(thread);
        if self.opened.len() > RESERVED / 2 {
            self.opened.remove(0);
        }
        self.wake();
    }

    fn wake(&mut self) {
        if !self.waiting.is_empty() {
            self.due = Some(Instant::now());
        }
    }

    fn release(&mut self, thread: &str) {
        if self.in_flight.remove(thread).is_some() {
            self.wake();
        }
    }

    pub(super) fn receive(&mut self, message: &RelayWireMessage) {
        match message {
            RelayWireMessage::MetaLive { thread, .. } => self.release(thread),
            RelayWireMessage::PageEnd { thread, more: false, .. }
                if self.in_flight.get(thread).is_some_and(|request| !request.metadata) =>
            {
                self.release(thread)
            }
            _ => {}
        }
    }

    /// The relay refused a thread. True if the user opened it and the connection has no place left for it: a new
    /// connection then takes that thread first.
    pub(super) fn refused(&mut self, error: &Value) -> bool {
        let Some(thread) = error["thread"].as_str() else { return false };
        self.release(thread);
        if error["code"] != "subscription_limit" {
            return false;
        }
        self.sent.remove(thread);
        self.opened.iter().any(|id| id == thread)
    }

    /// The next request and its lane, once `due` has come.
    pub(super) fn next(&mut self) -> Option<(usize, RelayOutbound)> {
        let now = Instant::now();
        self.due = match self.lane {
            NextLane::Failed(retry) if retry > now && !self.waiting.is_empty() => Some(retry),
            _ => None,
        };
        if self.per_second < PER_SECOND && now.duration_since(self.slowed) >= RECOVERY {
            self.per_second = (self.per_second * 2.0).min(PER_SECOND);
            self.slowed = now;
        }
        self.tokens = BURST.min(self.tokens + now.duration_since(self.refilled).as_secs_f64() * self.per_second);
        self.refilled = now;
        self.in_flight.retain(|_, request| now.duration_since(request.since) < ANSWER_TIMEOUT);
        let opened = self.opened.iter().rev().find_map(|id| self.waiting.iter().position(|(waiting, _)| waiting == id));
        // A thread that has its place finishes before another one starts.
        let started = || self.waiting.iter().rposition(|(id, _)| self.sent.contains_key(id));
        // Without a free place the others keep waiting, so opening one of them later still sends its request.
        let free = self.free_lane();
        let index = opened.or_else(started).or_else(|| free.and_then(|_| self.waiting.len().checked_sub(1)))?;
        if self.in_flight.len() >= MAX_IN_FLIGHT {
            self.due = self.in_flight.values().map(|request| request.since + ANSWER_TIMEOUT).min();
            return None;
        }
        if self.tokens < 1.0 {
            self.due = Some(now + Duration::from_secs_f64((1.0 - self.tokens) / self.per_second));
            return None;
        }
        self.tokens -= 1.0;
        let (thread, message) = self.waiting.remove(index);
        let metadata = subscription(&message).is_some_and(|(_, metadata)| metadata);
        // An opened thread without a free place takes one that the first lane keeps for it.
        let lane = *self.sent.entry(thread.clone()).or_insert(free.unwrap_or(0));
        self.in_flight.insert(thread, InFlight { since: now, metadata });
        if !self.waiting.is_empty() {
            self.due = Some(now);
        }
        Some((lane, message))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sub(thread: &str) -> RelayOutbound {
        RelayOutbound::Raw(json!({ "v": 0, "t": "sub", "thread": thread }))
    }

    fn send_all(pacer: &mut SubscriptionPacer) -> Vec<String> {
        std::iter::from_fn(|| pacer.next()).map(|(_, message)| subscription(&message).unwrap().0.to_owned()).collect()
    }

    fn answer(pacer: &mut SubscriptionPacer, thread: &str) {
        pacer.receive(&RelayWireMessage::PageEnd { thread: thread.to_owned(), epoch: 0, more: false });
    }

    #[tokio::test(start_paused = true)]
    async fn few_requests_are_open_at_once_and_an_opened_thread_goes_first() {
        let mut pacer = SubscriptionPacer::new();
        for n in 0..100 {
            assert!(pacer.accept(sub(&format!("thr_{n}"))).is_none());
        }
        assert!(pacer.accept(RelayOutbound::Grants { v: 0, after: 0 }).is_some(), "other requests do not wait");
        let first = send_all(&mut pacer);
        assert_eq!(first.len(), MAX_IN_FLIGHT);
        assert_eq!(first[0], "thr_99");
        assert!(pacer.accept(RelayOutbound::Open { thread: "thr_3".into() }).is_none());
        assert!(send_all(&mut pacer).is_empty());
        answer(&mut pacer, "thr_99");
        assert_eq!(send_all(&mut pacer), ["thr_3"]);
    }

    #[tokio::test(start_paused = true)]
    async fn threads_that_are_read_from_an_earlier_place_do_not_all_ask_at_once() {
        let mut pacer = SubscriptionPacer::new();
        let threads: Vec<_> = (0..30).map(|n| format!("thr_{n}")).collect();
        for thread in &threads {
            pacer.accept(sub(thread));
        }
        // The answers come before the app has read the first of them.
        let first = send_all(&mut pacer);
        first.iter().for_each(|thread| answer(&mut pacer, thread));
        assert_eq!(send_all(&mut pacer).len(), MAX_IN_FLIGHT);
        for thread in &first {
            assert!(pacer.accept(sub(thread)).is_none());
        }
        assert!(send_all(&mut pacer).is_empty());
        answer(&mut pacer, &threads[17]);
        assert_eq!(send_all(&mut pacer), [first.last().unwrap().clone()]);
    }

    #[tokio::test(start_paused = true)]
    async fn the_rate_stays_below_what_the_account_is_allowed() {
        let mut pacer = SubscriptionPacer::new();
        for n in 0..200 {
            pacer.accept(sub(&format!("thr_{n}")));
        }
        let started = Instant::now();
        let mut sent = 0;
        while let Some(due) = pacer.due() {
            tokio::time::sleep_until(due).await;
            while let Some((_, message)) = pacer.next() {
                sent += 1;
                let thread = subscription(&message).unwrap().0.to_owned();
                answer(&mut pacer, &thread);
            }
        }
        assert_eq!(sent, 200);
        let seconds = started.elapsed().as_secs_f64();
        assert!((3.0..4.0).contains(&seconds), "{seconds}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_cut_halves_the_rate_until_a_minute_has_passed_without_one() {
        let mut pacer = SubscriptionPacer::new();
        for _ in 0..10 {
            pacer.slow_down();
        }
        assert_eq!(pacer.per_second, MIN_PER_SECOND);
        pacer.reset(None);
        pacer.accept(sub("thr_1"));
        assert!(pacer.next().is_none(), "nothing goes out at once after a cut");
        tokio::time::sleep_until(pacer.due().unwrap()).await;
        assert_eq!(send_all(&mut pacer), ["thr_1"]);
        tokio::time::sleep(RECOVERY).await;
        pacer.next();
        assert_eq!(pacer.per_second, MIN_PER_SECOND * 2.0);
    }

    #[tokio::test(start_paused = true)]
    async fn threads_beyond_the_connections_limit_wait_until_they_are_opened() {
        let mut pacer = SubscriptionPacer::new();
        pacer.reset(Some(RESERVED + 2));
        for n in 0..4 {
            pacer.accept(sub(&format!("thr_{n}")));
        }
        assert_eq!(send_all(&mut pacer), ["thr_3", "thr_2"]);
        assert_eq!(pacer.due(), None);
        pacer.accept(RelayOutbound::Open { thread: "thr_0".into() });
        assert_eq!(send_all(&mut pacer), ["thr_0"]);
        assert!(pacer.refused(&json!({ "code": "subscription_limit", "thread": "thr_0" })));
        assert!(!pacer.refused(&json!({ "code": "subscription_limit", "thread": "thr_1" })));
    }

    #[tokio::test(start_paused = true)]
    async fn threads_beyond_the_limit_go_through_another_connection() {
        let mut pacer = SubscriptionPacer::new();
        pacer.reset(Some(RESERVED + 2));
        for n in 0..4 {
            pacer.accept(sub(&format!("thr_{n}")));
        }
        assert!(pacer.needs_lane());
        assert!(!pacer.needs_lane(), "one is being opened");
        assert_eq!(send_all(&mut pacer), ["thr_3", "thr_2"]);
        pacer.lane_failed();
        assert!(!pacer.needs_lane());
        tokio::time::sleep_until(pacer.due().unwrap()).await;
        assert!(pacer.next().is_none());
        assert!(pacer.needs_lane());
        pacer.lane_opened(Some(2));
        assert_eq!(send_all(&mut pacer), ["thr_1", "thr_0"]);
        assert_eq!((pacer.lane_of("thr_3"), pacer.lane_of("thr_0")), (0, 1));
        assert!(!pacer.needs_lane());
        pacer.accept(sub("thr_0"));
        assert!(!pacer.needs_lane(), "a thread that is read again keeps its place");
        assert_eq!(pacer.next().unwrap().0, 1);
        pacer.accept(sub("thr_new"));
        assert!(pacer.needs_lane());
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_without_an_answer_does_not_hold_up_the_others() {
        let mut pacer = SubscriptionPacer::new();
        for n in 0..=MAX_IN_FLIGHT {
            pacer.accept(sub(&format!("thr_{n}")));
        }
        assert_eq!(send_all(&mut pacer).len(), MAX_IN_FLIGHT);
        tokio::time::sleep_until(pacer.due().unwrap()).await;
        assert_eq!(send_all(&mut pacer), ["thr_0"]);
    }
}
