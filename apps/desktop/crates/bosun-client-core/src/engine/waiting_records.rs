//! Records that cannot be applied yet: their key has not come, or an earlier record is missing. They are found by
//! thread and position, because checking them all again for every message takes minutes in a large account.

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

/// Above this number the records furthest ahead are dropped. They come again with their thread's history.
const MAX_WAITING: usize = 4096;

/// `(epoch, seq)`
type Position = (u64, u64);

#[derive(Default)]
pub(super) struct WaitingRecords {
    threads: HashMap<String, BTreeMap<Position, Vec<Value>>>,
    count: usize,
}

impl WaitingRecords {
    /// Both the relay and this computer's daemon can bring the same record.
    pub(super) fn add(&mut self, thread: String, record: Value) {
        let (Some(epoch), Some(seq)) = (record["epoch"].as_u64(), record["seq"].as_u64()) else { return };
        let known = self.threads.entry(thread).or_default().entry((epoch, seq)).or_default();
        if !known.contains(&record) {
            known.push(record);
            self.count += 1;
        }
    }

    pub(super) fn contains(&self, thread: &str) -> bool {
        self.threads.contains_key(thread)
    }

    pub(super) fn threads(&self) -> Vec<String> {
        self.threads.keys().cloned().collect()
    }

    /// Takes the records that can follow `last`, the position up to which the thread is applied. Older ones are done.
    pub(super) fn take_next(&mut self, thread: &str, last: Option<Position>) -> Vec<Value> {
        let Some(records) = self.threads.get_mut(thread) else { return Vec::new() };
        let next = match last {
            None => records.remove(&(0, 1)),
            Some((epoch, seq)) => {
                let later = records.split_off(&(epoch, seq + 1));
                self.count -= std::mem::replace(records, later).values().map(Vec::len).sum::<usize>();
                records.remove(&(epoch, seq + 1)).or_else(|| records.remove(&(epoch + 1, 1)))
            }
        };
        if records.is_empty() {
            self.threads.remove(thread);
        }
        let next = next.unwrap_or_default();
        self.count -= next.len();
        next
    }

    pub(super) fn trim(&mut self) {
        while self.count > MAX_WAITING {
            let Some(fullest) =
                self.threads.iter().max_by_key(|(_, records)| records.len()).map(|(thread, _)| thread.clone())
            else {
                return;
            };
            let records = self.threads.get_mut(&fullest).expect("the thread was just found");
            self.count -= records.pop_last().map_or(0, |(_, same)| same.len());
            if records.is_empty() {
                self.threads.remove(&fullest);
            }
        }
    }

    pub(super) fn retain(&mut self, keep: impl Fn(&str) -> bool) {
        self.threads.retain(|thread, _| keep(thread));
        self.count = self.threads.values().flat_map(BTreeMap::values).map(Vec::len).sum();
    }

    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record(epoch: u64, seq: u64) -> Value {
        json!({ "epoch": epoch, "seq": seq })
    }

    #[test]
    fn only_the_record_that_can_follow_is_taken() {
        let mut waiting = WaitingRecords::default();
        for (epoch, seq) in [(0, 3), (0, 2), (1, 1), (1, 2), (0, 2)] {
            waiting.add("thr_a".into(), record(epoch, seq));
        }
        assert_eq!(waiting.count, 4);
        assert!(waiting.take_next("thr_a", None).is_empty());
        assert_eq!(waiting.take_next("thr_a", Some((0, 2))), [record(0, 3)]);
        assert_eq!(waiting.count, 2);
        assert_eq!(waiting.take_next("thr_a", Some((0, 3))), [record(1, 1)]);
        assert_eq!(waiting.take_next("thr_a", Some((1, 1))), [record(1, 2)]);
        assert!(!waiting.contains("thr_a") && waiting.count == 0);
    }

    #[test]
    fn a_full_store_drops_the_records_furthest_ahead() {
        let mut waiting = WaitingRecords::default();
        for seq in 2..=MAX_WAITING as u64 + 11 {
            waiting.add("thr_long".into(), record(0, seq));
        }
        waiting.add("thr_new".into(), record(0, 1));
        waiting.trim();
        assert_eq!(waiting.count, MAX_WAITING);
        assert_eq!(waiting.take_next("thr_new", None), [record(0, 1)]);
        assert_eq!(waiting.take_next("thr_long", Some((0, 1))), [record(0, 2)]);
    }
}
