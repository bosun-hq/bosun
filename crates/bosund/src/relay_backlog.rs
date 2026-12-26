//! Holds back records, grants and metadata when many are due at once.
//!
//! When a device joins or leaves, a machine sends keys for each of its threads. All devices of an account share the
//! relay's message rate, and the relay cuts any connection of the account once it is used up.

use serde::Deserialize;
use std::borrow::Cow;
use std::collections::VecDeque;
use std::time::Duration;
use tokio::time::Instant;

use crate::live_frames::Pace;

/// The oldest supported relay allows 32 unhandled messages on a connection.
const BURST: f64 = 24.0;
/// The part of this machine's rate that a backlog may use.
const SHARE: f64 = 3.0 / 8.0;

#[derive(Deserialize)]
struct Head<'a> {
    #[serde(borrow, default)]
    t: Cow<'a, str>,
    /// The thread of a record.
    #[serde(borrow, default)]
    thread: Option<Cow<'a, str>>,
    /// What the key of a grant is for.
    #[serde(borrow, default)]
    scope: Option<Cow<'a, str>>,
}

pub(crate) struct Backlog {
    /// By thread, the one with the latest message last. That one goes first, so work that goes on now does not wait for
    /// the keys of hundreds of others.
    waiting: Vec<(String, VecDeque<String>)>,
    tokens: f64,
    refilled: Instant,
}

impl Backlog {
    pub(crate) fn new() -> Self {
        Self { waiting: Vec::new(), tokens: BURST, refilled: Instant::now() }
    }

    /// Keeps a message until its turn, or gives back one that does not wait, such as the text of a running answer.
    pub(crate) fn hold(&mut self, raw: String) -> Option<String> {
        let id = match serde_json::from_str::<Head>(&raw) {
            Ok(head) if matches!(&*head.t, "rec" | "grant" | "meta" | "meta_publish") => {
                head.thread.or(head.scope).unwrap_or_default().into_owned()
            }
            _ => return Some(raw),
        };
        let mut messages = match self.waiting.iter().position(|(thread, _)| *thread == id) {
            Some(index) => self.waiting.remove(index).1,
            None => VecDeque::new(),
        };
        messages.push_back(raw);
        self.waiting.push((id, messages));
        None
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.waiting.is_empty()
    }

    fn refill(&mut self, rate: f64) {
        let now = Instant::now();
        self.tokens = BURST.min(self.tokens + now.duration_since(self.refilled).as_secs_f64() * rate);
        self.refilled = now;
    }

    /// Waits until the next message may go out.
    pub(crate) async fn ready(&mut self, pace: &Pace) {
        pace.ready().await;
        loop {
            let rate = pace.rate() * SHARE;
            self.refill(rate);
            if self.tokens >= 1.0 {
                return;
            }
            tokio::time::sleep(Duration::from_secs_f64((1.0 - self.tokens) / rate + 0.001)).await;
        }
    }

    pub(crate) fn next(&mut self) -> Option<String> {
        let (_, messages) = self.waiting.last_mut()?;
        let raw = messages.pop_front();
        if messages.is_empty() {
            self.waiting.pop();
        }
        self.tokens -= 1.0;
        raw
    }

    /// The connection is gone. What it did not confirm is sent again on the next one.
    pub(crate) fn clear(&mut self) {
        self.waiting.clear();
        self.tokens = self.tokens.min(BURST);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(thread: &str, n: usize) -> String {
        format!(r#"{{"v":0,"t":"rec","thread":"{thread}","seq":{n}}}"#)
    }

    #[tokio::test(start_paused = true)]
    async fn keys_of_many_threads_go_out_below_the_relays_rate_and_a_running_thread_goes_first() {
        let pace = Pace::default();
        let mut backlog = Backlog::new();
        let grant = |n: usize| format!(r#"{{"v":0,"t":"grant","scope":"thr_{n}","key":"k2"}}"#);
        for n in 0..200 {
            assert!(backlog.hold(grant(n)).is_none());
            assert!(backlog.hold(record(&format!("thr_{n}"), 1)).is_none());
        }
        let delta = r#"{"v":0,"t":"frm","thread":"thr_1"}"#.to_owned();
        assert_eq!(backlog.hold(delta.clone()), Some(delta));
        backlog.hold(record("thr_7", 2));

        let started = Instant::now();
        let mut sent = Vec::new();
        while !backlog.is_empty() {
            backlog.ready(&pace).await;
            sent.extend(backlog.next());
            if sent.len() == 24 {
                assert_eq!(started.elapsed(), Duration::ZERO);
            }
        }
        assert_eq!(sent[..3], [grant(7), record("thr_7", 1), record("thr_7", 2)]);
        for n in 0..200 {
            let place = |raw: &String| sent.iter().position(|other| other == raw).unwrap();
            assert!(place(&grant(n)) < place(&record(&format!("thr_{n}"), 1)));
        }
        assert_eq!(sent.len(), 401);
        let seconds = started.elapsed().as_secs_f64();
        assert!((6.0..8.0).contains(&seconds), "{seconds}");
    }
}
