//! The threads of the app, with what changed in them since a window last looked. A window with a long
//! history is not given all of it again with every word that a reply gets.

use std::ops::Deref;

use super::*;

#[derive(Default)]
pub(super) struct ThreadDetails {
    all: HashMap<String, ThreadDetailView>,
    /// Counts the changes. `touched` has the last one of each thread, also of a removed one.
    at: u64,
    touched: HashMap<String, u64>,
}

impl Deref for ThreadDetails {
    type Target = HashMap<String, ThreadDetailView>;

    fn deref(&self) -> &Self::Target {
        &self.all
    }
}

impl From<HashMap<String, ThreadDetailView>> for ThreadDetails {
    fn from(all: HashMap<String, ThreadDetailView>) -> Self {
        let touched = all.keys().map(|id| (id.clone(), 1)).collect();
        Self { all, at: 1, touched }
    }
}

impl ThreadDetails {
    fn touch(&mut self, thread: &str) {
        self.at += 1;
        match self.touched.get_mut(thread) {
            Some(at) => *at = self.at,
            None => drop(self.touched.insert(thread.to_owned(), self.at)),
        }
    }

    pub(super) fn get_mut(&mut self, thread: &str) -> Option<&mut ThreadDetailView> {
        if self.all.contains_key(thread) {
            self.touch(thread);
        }
        self.all.get_mut(thread)
    }

    pub(super) fn values_mut(&mut self) -> impl Iterator<Item = &mut ThreadDetailView> {
        self.at += 1;
        let at = self.at;
        self.touched.values_mut().for_each(|touched| *touched = at);
        self.all.values_mut()
    }

    pub(super) fn insert(&mut self, thread: String, detail: ThreadDetailView) {
        self.touch(&thread);
        self.all.insert(thread, detail);
    }

    pub(super) fn remove(&mut self, thread: &str) {
        self.touch(thread);
        self.all.remove(thread);
    }

    pub(super) fn replace(&mut self, all: HashMap<String, ThreadDetailView>) {
        self.clear();
        for (thread, detail) in all {
            self.insert(thread, detail);
        }
    }

    pub(super) fn clear(&mut self) {
        self.at += 1;
        let at = self.at;
        self.touched.values_mut().for_each(|touched| *touched = at);
        self.all.clear();
    }

    fn since(&self, shown: &mut ShownThreads) -> ThreadChanges {
        let mut changes = ThreadChanges::default();
        for (thread, _) in self.touched.iter().filter(|(_, at)| **at > shown.at) {
            let Some(detail) = self.all.get(thread) else {
                if shown.all.remove(thread).is_some() {
                    changes.removed.push(thread.clone());
                }
                continue;
            };
            let old = shown.all.get_mut(thread);
            let same = |old: &ThreadDetailView| {
                old.timeline.iter().zip(&detail.timeline).take_while(|(old, new)| old == new).count()
            };
            let kept = old.as_deref().map_or(0, same);
            let part = ThreadDetailView { timeline: detail.timeline[kept..].to_vec(), ..without_timeline(detail) };
            match old {
                Some(old) => {
                    let is_same = kept == old.timeline.len()
                        && part.timeline.is_empty()
                        && without_timeline(old) == without_timeline(detail);
                    if is_same {
                        continue;
                    }
                    let mut timeline = std::mem::take(&mut old.timeline);
                    timeline.truncate(kept);
                    timeline.extend(part.timeline.iter().cloned());
                    *old = ThreadDetailView { timeline, ..without_timeline(detail) };
                }
                None => drop(shown.all.insert(thread.clone(), detail.clone())),
            }
            changes.changed.insert(thread.clone(), ThreadChange { detail: part, kept });
        }
        shown.at = self.at;
        changes
    }
}

fn without_timeline(detail: &ThreadDetailView) -> ThreadDetailView {
    let ThreadDetailView {
        summary,
        timeline: _,
        streaming_text,
        streaming_reasoning,
        is_running,
        is_starting,
        queued_messages,
        context_used_tokens,
        context_limit_tokens,
        changed_files,
        run_usage,
        item_runtimes,
        turns,
        attachments_ready,
        // A window gets only what follows from the first two, and nothing of the third.
        item_runs: _,
        run_runtimes: _,
        attachment_refs: _,
    } = detail;
    ThreadDetailView {
        summary: summary.clone(),
        timeline: Vec::new(),
        streaming_text: streaming_text.clone(),
        streaming_reasoning: streaming_reasoning.clone(),
        is_running: *is_running,
        is_starting: *is_starting,
        queued_messages: queued_messages.clone(),
        context_used_tokens: *context_used_tokens,
        context_limit_tokens: *context_limit_tokens,
        changed_files: changed_files.clone(),
        run_usage: run_usage.clone(),
        item_runtimes: item_runtimes.clone(),
        turns: turns.clone(),
        attachments_ready: *attachments_ready,
        item_runs: HashMap::new(),
        run_runtimes: HashMap::new(),
        attachment_refs: HashMap::new(),
    }
}

/// The threads as one window has them.
#[derive(Default)]
pub struct ShownThreads {
    at: u64,
    all: HashMap<String, ThreadDetailView>,
}

impl ShownThreads {
    pub fn threads(&self) -> impl Iterator<Item = &ThreadDetailView> {
        self.all.values()
    }
}

/// A thread as it is now. Its timeline starts after the first `kept` items, which are still the same.
#[derive(Debug, Clone, Serialize)]
pub struct ThreadChange {
    #[serde(flatten)]
    pub detail: ThreadDetailView,
    pub kept: usize,
}

#[derive(Debug, Default)]
pub struct ThreadChanges {
    pub changed: HashMap<String, ThreadChange>,
    pub removed: Vec<String>,
}

impl ClientEngine {
    /// The state now and what changed in the threads since `shown`, with the number of this look. It
    /// has all that happened before any look with a lower number.
    pub fn look(&self, shown: &mut ShownThreads) -> (u64, AppState, ThreadChanges) {
        let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        guard.looks += 1;
        (guard.looks, guard.state.clone(), guard.thread_details.since(shown))
    }

    /// The number of a look that is taken now.
    pub fn look_number(&self) -> u64 {
        let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        guard.looks += 1;
        guard.looks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(id: &str, text: &str) -> TimelineItemView {
        TimelineItemView::AssistantMessage {
            id: id.into(),
            markdown: text.into(),
            streaming: false,
            interrupted: false,
            model: None,
            ts_ms: 0,
        }
    }

    #[test]
    fn a_window_gets_only_what_changed() {
        let demo = ClientEngine::new_demo().all_thread_details();
        let mut ids: Vec<String> = demo.keys().cloned().collect();
        ids.sort();
        let mut details = ThreadDetails::from(demo);
        let mut shown = ShownThreads::default();
        assert_eq!(details.since(&mut shown).changed.len(), ids.len());
        let nothing = details.since(&mut shown);
        assert!(nothing.changed.is_empty() && nothing.removed.is_empty());

        let before = details[&ids[0]].timeline.len();
        details.get_mut(&ids[0]).unwrap().timeline.push(note("new", "one"));
        // Touched, and still the same.
        details.get_mut(&ids[1]).unwrap();
        let changes = details.since(&mut shown);
        assert_eq!(changes.changed.keys().collect::<Vec<_>>(), [&ids[0]]);
        assert_eq!(changes.changed[&ids[0]].kept, before);
        assert_eq!(changes.changed[&ids[0]].detail.timeline, [note("new", "one")]);

        // A word more in the last item, and an item less.
        *details.get_mut(&ids[0]).unwrap().timeline.last_mut().unwrap() = note("new", "one two");
        let changes = details.since(&mut shown);
        assert_eq!((changes.changed[&ids[0]].kept, changes.changed[&ids[0]].detail.timeline.len()), (before, 1));
        details.get_mut(&ids[0]).unwrap().timeline.pop();
        let changes = details.since(&mut shown);
        assert_eq!((changes.changed[&ids[0]].kept, changes.changed[&ids[0]].detail.timeline.len()), (before, 0));

        details.remove(&ids[1]);
        assert_eq!(details.since(&mut shown).removed, [ids[1].clone()]);
        for detail in details.values_mut() {
            detail.is_running = true;
        }
        details.since(&mut shown);
        assert_eq!(shown.all, *details);
        details.clear();
        assert_eq!(details.since(&mut shown).removed.len(), ids.len() - 1);
        assert!(shown.all.is_empty());
    }
}
