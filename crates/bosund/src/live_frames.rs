//! Keeps live text within what the relay accepts (§9.1): it closes the connection of an account that
//! sends too many messages. A runtime reports text word by word, so many replies at once would exceed
//! that. The text of each stream is collected and sent a few times a second, in turns.

use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

use crate::engine::EngineShared;

/// The relay allows an account 250 messages a second, and all its devices share them.
const RATE: f64 = 160.0;
const MIN_RATE: f64 = 15.0;
const BURST: f64 = 350.0;
const RECOVERY: Duration = Duration::from_secs(60);
/// Streams that send their text in one round. Rounds take half of the rate.
const PER_ROUND: usize = 3;
const MAX_STREAMS: usize = 1024;

/// How fast this machine sends to the relay, over all its connections.
pub(crate) struct Pace(Mutex<Bucket>);

struct Bucket {
    rate: f64,
    tokens: f64,
    at: Instant,
    slowed: Instant,
}

impl Default for Pace {
    fn default() -> Self {
        let now = Instant::now();
        Self(Mutex::new(Bucket { rate: RATE, tokens: BURST, at: now, slowed: now }))
    }
}

impl Pace {
    /// Waits until the next message may go out. `sent` counts it.
    pub(crate) async fn ready(&self) {
        while let Some(wait) = self.wait(Instant::now()) {
            tokio::time::sleep(wait).await;
        }
    }

    fn wait(&self, now: Instant) -> Option<Duration> {
        let mut bucket = self.0.lock().unwrap();
        if bucket.rate < RATE && now.duration_since(bucket.slowed) >= RECOVERY {
            bucket.rate = (bucket.rate * 2.0).min(RATE);
            bucket.slowed = now;
        }
        let refill = now.duration_since(bucket.at).as_secs_f64() * bucket.rate;
        bucket.tokens = (bucket.tokens + refill).min(BURST);
        bucket.at = now;
        (bucket.tokens < 1.0).then(|| Duration::from_secs_f64((1.0 - bucket.tokens) / bucket.rate))
    }

    pub(crate) fn sent(&self) {
        self.0.lock().unwrap().tokens -= 1.0;
    }

    /// The relay closed the connection because of the rate. Other devices may use most of it.
    pub(crate) fn slow_down(&self) {
        let mut bucket = self.0.lock().unwrap();
        bucket.rate = (bucket.rate / 2.0).max(MIN_RATE);
        bucket.tokens = 0.0;
        (bucket.at, bucket.slowed) = (Instant::now(), Instant::now());
    }

    pub(crate) fn rate(&self) -> f64 {
        self.0.lock().unwrap().rate
    }

    fn round(&self) -> Duration {
        Duration::from_secs_f64(PER_ROUND as f64 * 2.0 / self.0.lock().unwrap().rate)
    }
}

struct Stream {
    thread: String,
    item: String,
    part: String,
    /// Not sent yet.
    text: String,
    next: u64,
}

impl Stream {
    fn take(&mut self) -> Map<String, Value> {
        let mut extra = Map::new();
        extra.insert("item".into(), json!(self.item));
        extra.insert("part".into(), json!(self.part));
        extra.insert("idx".into(), json!(self.next));
        extra.insert("text".into(), json!(std::mem::take(&mut self.text)));
        self.next += 1;
        extra
    }
}

/// Locked after `EngineShared::threads`.
#[derive(Default)]
pub(crate) struct LiveFrames {
    streams: Mutex<VecDeque<Stream>>,
    waiting: Notify,
    pub(crate) pace: Arc<Pace>,
}

impl LiveFrames {
    /// Returns the first delta of a new stream, to send now.
    pub(crate) fn add(&self, thread: &str, item: &str, part: &str, text: &str) -> Option<Map<String, Value>> {
        let mut streams = self.streams.lock().unwrap();
        match streams.iter_mut().find(|s| s.item == item && s.part == part && s.thread == thread) {
            Some(stream) => {
                stream.text.push_str(text);
                self.waiting.notify_one();
                None
            }
            None => {
                if streams.len() >= MAX_STREAMS {
                    streams.pop_front();
                }
                let (thread, item, part) = (thread.to_owned(), item.to_owned(), part.to_owned());
                let mut stream = Stream { thread, item, part, text: text.to_owned(), next: 0 };
                let first = stream.take();
                streams.push_back(stream);
                Some(first)
            }
        }
    }

    /// The rest of the text of one stream, and the index of its last delta.
    pub(crate) fn rest(&self, thread: &str, item: &str, part: &str) -> Option<(Option<Map<String, Value>>, u64)> {
        let mut streams = self.streams.lock().unwrap();
        let stream = streams.iter_mut().find(|s| s.item == item && s.part == part && s.thread == thread)?;
        let rest = (!stream.text.is_empty()).then(|| stream.take());
        Some((rest, stream.next - 1))
    }

    /// The record of the item holds its whole text now.
    pub(crate) fn finished(&self, thread: &str, item: &str) {
        self.streams.lock().unwrap().retain(|s| s.item != item || s.thread != thread);
    }

    /// The next streams that have text, those that waited longest first. The second value tells whether
    /// others still wait.
    fn round(&self) -> (Vec<(String, Map<String, Value>)>, bool) {
        let mut streams = self.streams.lock().unwrap();
        let mut frames = Vec::new();
        for _ in 0..streams.len() {
            if frames.len() == PER_ROUND {
                break;
            }
            let Some(mut stream) = streams.pop_front() else { break };
            if !stream.text.is_empty() {
                frames.push((stream.thread.clone(), stream.take()));
            }
            streams.push_back(stream);
        }
        (frames, streams.iter().any(|s| !s.text.is_empty()))
    }
}

pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let weak: Weak<EngineShared> = Arc::downgrade(shared);
    tokio::spawn(async move {
        loop {
            let Some(shared) = weak.upgrade() else { return };
            let more = shared.send_live_text();
            let round = shared.live_frames.pace.round();
            if more {
                drop(shared);
            } else {
                let frames = Arc::clone(&shared.live_frames);
                drop(shared);
                frames.waiting.notified().await;
            }
            tokio::time::sleep(round).await;
        }
    });
}

impl EngineShared {
    fn send_live_text(&self) -> bool {
        let mut threads = self.threads.lock().unwrap();
        let (frames, more) = self.live_frames.round();
        for (thread, extra) in frames {
            if let Some(state) = threads.get_mut(&thread) {
                self.send_thread_frame(&thread, state, "delta", extra);
            }
        }
        more
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(frame: &Map<String, Value>) -> (u64, &str) {
        (frame["idx"].as_u64().unwrap(), frame["text"].as_str().unwrap())
    }

    #[test]
    fn words_are_collected_and_streams_take_turns() {
        let live = LiveFrames::default();
        for thread in ["a", "b", "c", "d"] {
            assert_eq!(text(&live.add(thread, "i", "text", "one").unwrap()), (0, "one"));
            assert!(live.add(thread, "i", "text", " two").is_none());
            assert!(live.add(thread, "i", "text", " three").is_none());
        }
        let (first, more) = live.round();
        assert!(more);
        assert_eq!(first.iter().map(|(thread, _)| thread.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
        assert_eq!(text(&first[0].1), (1, " two three"));
        live.add("a", "i", "text", " four");
        let (second, more) = live.round();
        assert!(!more);
        assert_eq!(second.iter().map(|(thread, _)| thread.as_str()).collect::<Vec<_>>(), ["d", "a"]);
        assert_eq!(text(&second[1].1), (2, " four"));
    }

    #[test]
    fn a_snapshot_continues_after_all_text_and_a_finished_item_sends_nothing() {
        let live = LiveFrames::default();
        assert!(live.rest("a", "i", "text").is_none());
        live.add("a", "i", "text", "one");
        assert_eq!(live.rest("a", "i", "text"), Some((None, 0)));
        live.add("a", "i", "text", " two");
        let (rest, through) = live.rest("a", "i", "text").unwrap();
        assert_eq!((text(&rest.unwrap()), through), ((1, " two"), 1));
        live.add("a", "i", "text", " three");
        live.finished("a", "i");
        assert!(live.round().0.is_empty());
    }

    #[test]
    fn the_pace_allows_a_burst_and_slows_down_for_a_minute() {
        let pace = Pace::default();
        let start = Instant::now();
        for _ in 0..BURST as usize {
            assert!(pace.wait(start).is_none());
            pace.sent();
        }
        assert!(pace.wait(start).is_some());
        assert!(pace.wait(start + Duration::from_millis(100)).is_none());
        let usual = pace.round();
        pace.slow_down();
        assert_eq!(pace.round(), usual * 2);
        let _ = pace.wait(Instant::now() + RECOVERY);
        assert_eq!(pace.round(), usual);
    }
}
