//! Threads that ended on another device: deleted for good, or left behind by a removed machine.

use super::*;
use bosun_protocol::{
    open_thread_history, verify_journaled_thread_deletion, verify_thread_deleted_envelope,
};

use crate::local_store::{ThreadDeletionCommit, ThreadDeletionEntry};

const DELETION_PAGE_ROWS: usize = 128;

/// Epoch, seq and record hash that a range of records follows.
type Position = (u64, u64, [u8; 32]);

#[derive(Default)]
pub(super) struct EndedThreads {
    deleted: HashSet<String>,
    deletion_cursor: i64,
    /// Id of the journal request waiting for its page.
    deletion_replay: Option<String>,
    /// Records of removed machines being collected, with the position they follow.
    reads: HashMap<String, (Position, Vec<Value>)>,
    /// Threads of removed machines whose oldest records had no key on this device.
    incomplete: HashSet<String>,
}

impl EndedThreads {
    pub(super) fn is_deleted(&self, thread: &str) -> bool {
        self.deleted.contains(thread)
    }

    pub(super) fn load(&mut self, store: &LocalStore, account: &str) {
        if let Ok(state) = store.thread_deletion_state(account) {
            self.deletion_cursor = state.after;
            self.deleted
                .extend(state.tombstones.into_iter().map(|row| row.thread));
        }
    }

    pub(super) fn disconnected(&mut self) {
        self.deletion_replay = None;
        self.reads.clear();
    }
}

type Outbound = Vec<(RelayHandle, OutboundSyncAction)>;

/// Asks the account service for the threads deleted since the last visit.
pub(super) fn request_deletions(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    out: &mut Outbound,
) {
    let (true, Some(rh)) = (d.relay_thread_delete, d.relay_handle.clone()) else {
        return;
    };
    let account = active_account_id(d);
    if let Ok(guard) = store_mutex.lock()
        && let Some(store) = guard.as_ref()
    {
        d.ended.load(store, &account);
    }
    let id = b64u(&random_bytes::<16>());
    d.ended.deletion_replay = Some(id.clone());
    out.push((rh, deletions_request(&id, d.ended.deletion_cursor)));
}

fn deletions_request(id: &str, after: i64) -> OutboundSyncAction {
    OutboundSyncAction::SendRaw {
        raw: json!({ "v": 0, "t": "thread_deletions", "id": id, "after": after }),
    }
}

/// Handles `thread_deleted` and `thread_deletions_page`.
pub(super) fn handle_deletion(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    raw: &Value,
    out: &mut Outbound,
) {
    let after = d.ended.deletion_cursor;
    if raw["t"] == "thread_deleted" {
        // Only the signed marker of the thread's own writer removes anything.
        if let Some(list) = d.device_list.as_ref()
            && let Ok((marker, digest)) = verify_thread_deleted_envelope(list, raw)
            && !d.ended.is_deleted(&marker.thread)
        {
            let entry = ThreadDeletionEntry {
                marker: raw.clone(),
                digest,
            };
            drop_threads(d, store_mutex, after, vec![entry]);
        }
        return;
    }
    let Some(id) = d.ended.deletion_replay.take() else {
        return;
    };
    // Never delete on an entry that does not verify, and never move past it. The next connection asks again.
    let Some((entries, next, head)) = verify_page(d, raw, &id, after) else {
        return;
    };
    if !entries.is_empty() && !drop_threads(d, store_mutex, next, entries) {
        return;
    }
    if next < head
        && let Some(rh) = d.relay_handle.clone()
    {
        out.push((rh, deletions_request(&id, next)));
        d.ended.deletion_replay = Some(id);
    }
}

fn verify_page(
    d: &EngineData,
    raw: &Value,
    id: &str,
    after: i64,
) -> Option<(Vec<ThreadDeletionEntry>, i64, i64)> {
    let list = d.device_list.as_ref()?;
    let rows = raw["entries"].as_array()?;
    let (next, head) = (raw["next"].as_i64()?, raw["head"].as_i64()?);
    if raw["id"] != id
        || raw["after"].as_i64() != Some(after)
        || rows.len() > DELETION_PAGE_ROWS
        || next != after + rows.len() as i64
        || next > head
        || (rows.is_empty() && next < head)
    {
        return None;
    }
    let entries = rows
        .iter()
        .map(|marker| {
            let (_, digest) = verify_journaled_thread_deletion(list, marker).ok()?;
            Some(ThreadDeletionEntry {
                marker: marker.clone(),
                digest,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some((entries, next, head))
}

/// The store records the deletion and drops the thread's data in one step, so a crash cannot bring a thread back.
fn drop_threads(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    next: i64,
    entries: Vec<ThreadDeletionEntry>,
) -> bool {
    let account = active_account_id(d);
    let threads: Vec<String> = entries
        .iter()
        .filter_map(|entry| entry.marker["thread"].as_str().map(str::to_owned))
        .collect();
    if let Ok(mut guard) = store_mutex.lock()
        && let Some(store) = guard.as_mut()
    {
        let commit = ThreadDeletionCommit {
            after: d.ended.deletion_cursor,
            next,
            entries,
        };
        if store.commit_thread_deletions(&account, commit).is_err() {
            return false;
        }
    }
    d.ended.deletion_cursor = next;
    for thread in &threads {
        if d.state.threads.iter().any(|t| &t.id == thread) {
            d.state.deleted_thread_ids.push(thread.clone());
        }
        d.ended.deleted.insert(thread.clone());
        d.ended.reads.remove(thread);
        d.ended.incomplete.remove(thread);
        if let Some(keyring) = d.keyring.as_mut() {
            keyring.forget_thread(thread);
        }
        d.thread_details.remove(thread);
        d.subscribed_threads.remove(thread);
        d.thread_record_heads.remove(thread);
        d.thread_latest_incoming_pos.remove(thread);
        d.thread_streams.remove(thread);
        d.thread_meta_states.remove(thread);
        d.thread_meta_cursors.remove(thread);
        d.thread_meta_subs.remove(thread);
        d.verified_thread_headers.remove(thread);
        d.deferred_meta.remove(thread);
        d.record_titles.remove(thread);
        d.snapshots.forget(thread);
        d.active_run_items.remove(thread);
    }
    let gone = &d.ended.deleted;
    d.state.threads.retain(|t| !gone.contains(&t.id));
    d.state.subtasks.retain(|t| !gone.contains(&t.thread_id));
    d.state.incoming_tasks.retain(|t| !gone.contains(&t.thread_id));
    d.pending_records
        .retain(|(thread, _)| !gone.contains(thread));
    d.pending_outbound_meta
        .retain(|entry| !gone.contains(&entry.thread_id));
    let cached = d.verified_grant_envelopes.len();
    d.verified_grant_envelopes
        .retain(|grant| !grant["scope"].as_str().is_some_and(|s| gone.contains(s)));
    if d.verified_grant_envelopes.len() != cached {
        let grants = Value::Array(d.verified_grant_envelopes.clone());
        persist_account_setting(store_mutex, &account, SETTING_SYNC_GRANTS, grants);
    }
    persist_pending_meta_queue(d, store_mutex);
    recompute_attention(&mut d.state, &d.thread_details);
    let selected = d.state.selected_thread_id.clone();
    sync_active_thread(d, selected);
    true
}

pub(super) fn is_writer_removed(d: &EngineData, thread: &str) -> bool {
    let writer = d.keyring.as_ref().and_then(|k| k.thread_writer(thread));
    writer.is_some_and(|w| {
        let device = d.device_list.as_ref().and_then(|list| list.get(w));
        device.is_some_and(|info| info.revoked_seq.is_some())
    })
}

/// Follows every known thread whose machine was removed, for example right after the removal arrived.
pub(super) fn follow_removed_writers(d: &mut EngineData, out: &mut Outbound) {
    let known = d.keyring.as_ref().map(Keyring::known_threads);
    for thread in known.unwrap_or_default() {
        if is_writer_removed(d, &thread) {
            follow_removed_writer(d, &thread, out);
        }
    }
}

/// A removed machine's key counts as stolen, so its signature alone proves nothing. The signed removal names the last
/// record of each thread that is still valid: read up to there, then check the whole chain at once.
pub(super) fn follow_removed_writer(d: &mut EngineData, thread: &str, out: &mut Outbound) {
    if d.ended.reads.contains_key(thread) {
        return;
    }
    // Without a cutoff nothing more can be verified. What this device verified before the removal stays.
    let Some(cutoff) = cutoff_of(d, thread) else {
        return;
    };
    let from = match d.thread_record_heads.get(thread) {
        Some(_) if d.ended.incomplete.contains(thread) => (0, 0, genesis_hash()),
        Some((epoch, seq, ..)) if (*epoch, *seq) >= cutoff => return,
        Some((epoch, seq, hash, _)) => (*epoch, *seq, *hash),
        None => (0, 0, genesis_hash()),
    };
    start_read(d, thread, from, out);
}

fn cutoff_of(d: &EngineData, thread: &str) -> Option<(u64, u64)> {
    let writer = d.keyring.as_ref()?.thread_writer(thread)?;
    let cutoff = d.device_list.as_ref()?.cutoff(writer, thread)?;
    Some((cutoff.epoch, cutoff.seq))
}

fn start_read(d: &mut EngineData, thread: &str, from: Position, out: &mut Outbound) {
    let Some(rh) = d.relay_handle.clone() else {
        return;
    };
    let raw = json!({ "v": 0, "t": "sub", "thread": thread, "epoch": from.0, "after": from.1 });
    d.ended.reads.insert(thread.to_owned(), (from, Vec::new()));
    out.push((rh, OutboundSyncAction::SendRaw { raw }));
}

/// Takes a record of a removed machine out of the normal flow. Returns whether it did.
pub(super) fn collect_record(d: &mut EngineData, thread: &str, raw: &Value) -> bool {
    if !is_writer_removed(d, thread) {
        return false;
    }
    let cutoff = cutoff_of(d, thread);
    if let Some((from, raws)) = d.ended.reads.get_mut(thread) {
        let at = |raw: &Value| Some((raw["epoch"].as_u64()?, raw["seq"].as_u64()?));
        let last = raws.last().and_then(at).unwrap_or((from.0, from.1));
        // Whatever the removed machine still wrote after the cutoff must not spoil the genuine part.
        if at(raw).is_some_and(|next| {
            Some(next) <= cutoff
                && (next == (last.0, last.1 + 1) || (next.0 == last.0 + 1 && next.1 == 1))
        }) {
            raws.push(raw.clone());
        }
    }
    true
}

/// Applies a collected history once the relay has sent all of it.
pub(super) fn finish_read(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    thread: &str,
    out: &mut Outbound,
) {
    let Some((from, raws)) = d.ended.reads.remove(thread) else {
        return;
    };
    let Some((history, complete)) = verify_history(d, thread, from, &raws) else {
        if from.1 > 0 {
            start_read(d, thread, (0, 0, genesis_hash()), out);
        }
        return;
    };
    if complete {
        d.ended.incomplete.remove(thread);
    } else {
        d.ended.incomplete.insert(thread.to_owned());
    }
    if from.1 == 0
        && let Some(detail) = d.thread_details.get_mut(thread)
    {
        detail.timeline.clear();
    }
    for record in history {
        apply_opened_record(d, store_mutex, record);
    }
    mark_removed_machines(d);
}

fn verify_history(
    d: &EngineData,
    thread: &str,
    from: Position,
    raws: &[Value],
) -> Option<(Vec<OpenedRecord>, bool)> {
    let (list, keyring) = (d.device_list.as_ref()?, d.keyring.as_ref()?);
    let first = raws.first()?;
    if from.1 > 0 && first["prev"] != b64u(&from.2) {
        return None;
    }
    let mut start = 0;
    loop {
        match open_thread_history(&raws[start..], thread, list, keyring) {
            Ok(history) => return Some((history, start == 0)),
            // A key of an early epoch may never have reached this device. Any later range that ends at the cutoff is
            // just as verified.
            Err(err) if err.code() == "missing_key" => {
                let epoch = &raws[start]["epoch"];
                start += raws[start..]
                    .iter()
                    .position(|raw| &raw["epoch"] != epoch)?;
            }
            Err(_) => return None,
        }
    }
}

/// Nobody is left to run these threads or to answer their approvals.
pub(super) fn mark_removed_machines(d: &mut EngineData) {
    let Some(list) = d.device_list.as_ref() else {
        return;
    };
    let mut removed: Vec<String> = list
        .entries()
        .iter()
        .filter(|entry| entry["op"] == "revoke")
        .filter_map(|entry| list.get(entry["device"].as_str()?))
        .filter(|info| info.role == DeviceRole::Machine && info.revoked_seq.is_some())
        .map(|info| info.device.clone())
        .collect();
    removed.sort();
    if removed.is_empty() && d.state.removed_machine_ids.is_empty() {
        return;
    }
    let rename = |summary: &mut ThreadSummaryView| {
        if summary.machine_name == UNNAMED_MACHINE || summary.machine_name == summary.machine_id {
            summary.machine_name = "已移除的机器".into();
        }
    };
    for detail in d.thread_details.values_mut() {
        if removed.contains(&detail.summary.machine_id) {
            rename(&mut detail.summary);
            detail.is_running = false;
            d.active_run_items.remove(&detail.summary.id);
        }
    }
    for summary in &mut d.state.threads {
        if removed.contains(&summary.machine_id) {
            rename(summary);
        }
    }
    // Nothing it announces is taken any more, so it leaves the lists now and not only after a restart.
    d.state.machines.retain(|machine| !removed.contains(&machine.id));
    d.state.projects.retain(|project| !removed.contains(&project.machine_id));
    d.state.removed_machine_ids = removed;
    let _ = sync_keep_awake(d);
    recompute_attention(&mut d.state, &d.thread_details);
    let selected = d.state.selected_thread_id.clone();
    sync_active_thread(d, selected);
}
