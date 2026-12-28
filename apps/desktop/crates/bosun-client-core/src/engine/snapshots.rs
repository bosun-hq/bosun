//! A thread that is new to this device starts at its latest snapshot (protocol §7), like `bootstrapSnapshots` of the
//! TypeScript client. A snapshot that cannot be used leads to the one before it, and in the end to the full history.

use bosun_crypto::{MAX_BLOB_PLAINTEXT_BYTES, canonical_bytes, is_storage_id};
use bosun_protocol::open_thread_history;
use tokio::sync::Semaphore;

use super::*;

const MAX_STATE_PARTS: usize = 16;
const MAX_META_PARTS: usize = 4;
const PART_TIMEOUT: Duration = Duration::from_secs(30);
const LOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const LOADS_AT_ONCE: usize = 3;

enum Start {
    /// Asked for the records from this epoch, or from the latest one. Metadata is asked for once they have arrived.
    Asked(Option<u64>),
    /// The parts of a snapshot are on their way. The records after it are asked for again once they are here. A load whose token is gone was given up.
    Loading { _token: Arc<()> },
    /// No snapshot could be used.
    FullHistory,
}

pub(super) struct Snapshots {
    starts: HashMap<String, Start>,
    loads: Arc<Semaphore>,
}

impl Default for Snapshots {
    fn default() -> Self {
        Self { starts: HashMap::new(), loads: Arc::new(Semaphore::new(LOADS_AT_ONCE)) }
    }
}

impl Snapshots {
    pub(super) fn disconnected(&mut self) {
        self.starts.clear();
    }

    pub(super) fn forget(&mut self, thread: &str) {
        self.starts.remove(thread);
    }
}

type Outbound = Vec<(RelayHandle, OutboundSyncAction)>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotData {
    from_epoch: u64,
    up_to_seq: u64,
    head_hash: String,
    items: usize,
    state: Content,
    meta: Content,
}

/// `{ "carry": true }` fits none of these: a checkpoint has nothing to start from.
#[derive(Deserialize)]
#[serde(untagged)]
enum Content {
    Inline(Inline),
    Parts(Parts),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Inline {
    inline: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Parts {
    parts: Vec<Part>,
    items: Option<usize>,
    bytes: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Part {
    blob: String,
    file_key: String,
    size: usize,
    storage_id: Option<String>,
}

struct Snapshot {
    opener: OpenedRecord,
    data: SnapshotData,
}

/// The first request for a thread without a verified position. None if it is to be read in full.
pub(super) fn first_request(d: &mut EngineData, thread: &str) -> Option<OutboundSyncAction> {
    if d.thread_record_heads.contains_key(thread) {
        return None;
    }
    let mut raw = json!({ "v": 0, "t": "sub", "thread": thread });
    match d.snapshots.starts.entry(thread.to_owned()).or_insert(Start::Asked(None)) {
        Start::FullHistory => return None,
        Start::Asked(Some(epoch)) => {
            raw["epoch"] = json!(epoch);
            raw["after"] = json!(0);
        }
        start => *start = Start::Asked(None),
    }
    Some(OutboundSyncAction::SendRaw { raw })
}

/// Takes the records out of the normal flow until the thread has a start. Returns whether it did.
pub(super) fn take_record(
    engine: &ClientEngine,
    d: &mut EngineData,
    thread: &str,
    raw: &Value,
    out: &mut Outbound,
) -> bool {
    let epoch = raw["epoch"].as_u64().unwrap_or(0);
    if epoch == 0 || d.thread_record_heads.contains_key(thread) {
        return false;
    }
    // Records of an earlier request can still arrive. They come again with the later one.
    let is_start = match d.snapshots.starts.get(thread) {
        Some(Start::Loading { .. }) => false,
        Some(Start::Asked(asked)) => raw["seq"] == 1 && asked.is_none_or(|asked| asked == epoch),
        // The first records can wait for their key, and then the others wait for them.
        Some(Start::FullHistory) if !d.pending_records.contains(thread) => false,
        _ => return false,
    };
    if !is_start {
        return true;
    }
    let Some(snapshot) = open(d, thread, raw) else {
        start_before(d, thread, epoch, out);
        return true;
    };
    if let (Content::Inline(state), Content::Inline(meta)) = (&snapshot.data.state, &snapshot.data.meta) {
        match check(&snapshot, state.inline.clone(), &meta.inline) {
            Some(items) => {
                let proofs = meta.inline.clone();
                install(d, &engine.inner.store, snapshot, items, proofs);
            }
            None => start_before(d, thread, epoch, out),
        }
    } else {
        load(engine, d, thread, snapshot);
    }
    true
}

/// Handles the end of a page of records, after the records in it.
pub(super) fn page_end(d: &mut EngineData, thread: &str, epoch: u64, more: bool, out: &mut Outbound) {
    let Some(Start::Asked(asked)) = d.snapshots.starts.get(thread) else {
        return;
    };
    match *asked {
        _ if ended_threads::is_writer_removed(d, thread) => d.snapshots.forget(thread),
        _ if d.thread_record_heads.contains_key(thread) => {
            if !more {
                d.snapshots.forget(thread);
                subscribe_again(d, thread, out);
            }
        }
        // The relay no longer has this epoch.
        Some(asked) if asked == epoch => start_before(d, thread, epoch, out),
        None if !more => read_in_full(d, thread, out),
        _ => {}
    }
}

/// The relay does not accept a request without a position.
pub(super) fn refused(d: &mut EngineData, out: &mut Outbound) -> bool {
    let waiting: Vec<String> = d
        .snapshots
        .starts
        .iter()
        .filter(|(thread, start)| {
            matches!(start, Start::Asked(None)) && !d.thread_record_heads.contains_key(*thread)
        })
        .map(|(thread, _)| thread.clone())
        .collect();
    for thread in &waiting {
        read_in_full(d, thread, out);
    }
    !waiting.is_empty()
}

fn start_before(d: &mut EngineData, thread: &str, epoch: u64, out: &mut Outbound) {
    if epoch <= 1 {
        return read_in_full(d, thread, out);
    }
    d.snapshots.starts.insert(thread.to_owned(), Start::Asked(Some(epoch - 1)));
    subscribe_again(d, thread, out);
}

fn read_in_full(d: &mut EngineData, thread: &str, out: &mut Outbound) {
    d.snapshots.starts.insert(thread.to_owned(), Start::FullHistory);
    subscribe_again(d, thread, out);
}

/// A new request replaces the one before it on the relay.
fn subscribe_again(d: &mut EngineData, thread: &str, out: &mut Outbound) {
    d.subscribed_threads.remove(thread);
    queue_thread_subscriptions(d, vec![thread.to_owned()], out);
}

/// Verifies writer, signature and key of the record that opens an epoch, and what it says about its place and parts.
fn open(d: &EngineData, thread: &str, raw: &Value) -> Option<Snapshot> {
    let (list, keyring) = (d.device_list.as_ref()?, d.keyring.as_ref()?);
    let mut opener =
        open_thread_history(std::slice::from_ref(raw), thread, list, keyring).ok()?.pop()?;
    if opener.body.kind != "snapshot" {
        return None;
    }
    let data: SnapshotData = serde_json::from_value(opener.body.data.take()).ok()?;
    let at_boundary = data.from_epoch + 1 == opener.envelope.epoch
        && data.head_hash == opener.envelope.prev
        && data.up_to_seq >= 1;
    let state_fits = match &data.state {
        Content::Inline(_) => true,
        Content::Parts(state) => {
            state.fit(MAX_STATE_PARTS)
                && state.items == Some(data.items)
                && state.bytes == Some(state.parts.iter().map(|part| part.size).sum())
        }
    };
    let meta_fits = match &data.meta {
        Content::Inline(_) => true,
        Content::Parts(meta) => {
            meta.fit(MAX_META_PARTS) && meta.items.is_none() && meta.bytes.is_none()
        }
    };
    (at_boundary && state_fits && meta_fits).then_some(Snapshot { opener, data })
}

impl Parts {
    fn fit(&self, max: usize) -> bool {
        (1..=max).contains(&self.parts.len())
            && self.parts.iter().all(|part| {
                is_blob_id(&part.blob)
                    && is_blob_id(&part.file_key)
                    && (2..=MAX_BLOB_PLAINTEXT_BYTES).contains(&part.size)
                    && part.storage_id.as_deref().is_none_or(is_storage_id)
            })
    }
}

/// The items of a complete snapshot. A single bad one spoils the snapshot.
fn check(snapshot: &Snapshot, items: Vec<Value>, proofs: &[Value]) -> Option<Vec<RecordBody>> {
    let thread = &snapshot.opener.envelope.thread;
    if items.len() != snapshot.data.items
        || !proofs.iter().all(|raw| parse_meta_envelope(raw).is_ok_and(|proof| &proof.thread == thread))
    {
        return None;
    }
    let mut seen = HashSet::new();
    items
        .into_iter()
        .map(|item| {
            let item: RecordBody = serde_json::from_value(item).ok()?;
            let valid = !item.item.is_empty()
                && item.kind != "snapshot"
                && item.data.is_object()
                && seen.insert(item.item.clone());
            valid.then_some(item)
        })
        .collect()
}

fn load(engine: &ClientEngine, d: &mut EngineData, thread: &str, snapshot: Snapshot) {
    let token = Arc::new(());
    let current = Arc::downgrade(&token);
    d.snapshots.starts.insert(thread.to_owned(), Start::Loading { _token: token });
    let (owner, thread) = (engine.clone(), thread.to_owned());
    let loads = d.snapshots.loads.clone();
    engine.in_background(async move {
        let engine = owner;
        let _slot = loads.acquire().await;
        if current.strong_count() == 0 {
            return;
        }
        let content = tokio::time::timeout(LOAD_TIMEOUT, async {
            let state = engine.snapshot_rows(&thread, &snapshot.data.state).await?;
            let proofs = engine.snapshot_rows(&thread, &snapshot.data.meta).await?;
            Some((check(&snapshot, state, &proofs)?, proofs))
        })
        .await
        .ok()
        .flatten();
        let mut out = Vec::new();
        let _ = engine.mutate(|d| {
            if current.strong_count() == 0 {
                return Ok(());
            }
            d.snapshots.forget(&thread);
            if ended_threads::is_writer_removed(d, &thread) {
                return Ok(());
            }
            match content {
                Some((items, proofs)) => {
                    install(d, &engine.inner.store, snapshot, items, proofs);
                    subscribe_again(d, &thread, &mut out);
                }
                None => start_before(d, &thread, snapshot.opener.envelope.epoch, &mut out),
            }
            Ok(())
        });
        send_outbound(out).await;
    });
}

impl ClientEngine {
    async fn snapshot_rows(&self, thread: &str, content: &Content) -> Option<Vec<Value>> {
        let parts = match content {
            Content::Inline(rows) => return Some(rows.inline.clone()),
            Content::Parts(parts) => &parts.parts,
        };
        let mut all = Vec::new();
        for part in parts {
            let reference = BlobReference {
                blob: part.blob.clone(),
                file_key: part.file_key.clone(),
                size: part.size,
                storage_id: part.storage_id.clone(),
            };
            let bytes = tokio::time::timeout(PART_TIMEOUT, self.download_blob(thread, &reference))
                .await
                .ok()?
                .ok()?;
            let rows: Vec<Value> = serde_json::from_slice(&bytes).ok()?;
            if canonical_bytes(&rows).ok()? != bytes {
                return None;
            }
            all.extend(rows);
        }
        Some(all)
    }
}

/// Makes the thread what it would be after reading every record up to the snapshot.
fn install(
    d: &mut EngineData,
    store_mutex: &Mutex<Option<LocalStore>>,
    snapshot: Snapshot,
    items: Vec<RecordBody>,
    proofs: Vec<Value>,
) {
    let Snapshot { opener: OpenedRecord { envelope: env, hash, .. }, data } = snapshot;
    let thread = env.thread.as_str();
    d.thread_record_heads.insert(env.thread.clone(), (env.epoch, 1, hash, env.key.clone()));

    let items: Vec<Value> = as_shown(items)
        .iter()
        .map(|item| serde_json::to_value(item).unwrap_or_default())
        .collect();
    // It is not known which record brought an item, only that the last epoch closed after it.
    if items.iter().any(is_incoming_unread_record) {
        let closed = ReadPosition { epoch: data.from_epoch, seq: data.up_to_seq };
        d.thread_latest_incoming_pos.insert(env.thread.clone(), closed);
    }

    let cursor = |epoch: u64, seq: u64, head_hash: String| StoredCursor {
        thread_id: env.thread.clone(),
        head_hash: Some(head_hash),
        frame_key: Some(env.key.clone()),
        position: LogPosition { epoch: epoch as i64, seq: seq as i64 },
    };
    let mut batch = ProjectionBatch {
        cursors: vec![
            cursor(data.from_epoch, data.up_to_seq, data.head_hash),
            cursor(env.epoch, 1, b64u(&hash)),
        ],
        ..Default::default()
    };
    for (index, item) in items.iter().enumerate() {
        if !is_refused_artifact_record(d, thread, item) {
            batch.records.push(StoredRecord {
                thread_id: env.thread.clone(),
                position: LogPosition { epoch: env.epoch as i64, seq: 1 },
                first_epoch: None,
                first_seq: None,
                item_id: item["item"].as_str().unwrap_or_default().to_owned(),
                searchable: searchable_text(&item["data"]),
                item: item.clone(),
                seed: true,
                seed_order: Some(index as i64 + 1),
            });
        }
    }

    // Once in the order of the timeline, so that every item gets its place, and once in the order in which the items
    // got their last version, so that the later one decides about what they share: the run, the mode, the preview.
    let mut selected = None;
    for item in &items {
        apply_verified_record_body(d, thread, &env.author, item);
        // Shown once it is complete.
        selected = selected.or(d.state.selected_thread_id.take());
    }
    let mut by_time: Vec<&Value> =
        items.iter().filter(|item| item["kind"] != "thread_result").collect();
    by_time.sort_by_key(|item| item["ts"].as_i64());
    for item in by_time {
        apply_verified_record_body(d, thread, &env.author, item);
    }
    sync_active_thread(d, selected);

    let listed = d.state.threads.iter().find(|t| t.id == thread);
    let summary = listed.or_else(|| d.thread_details.get(thread).map(|t| &t.summary));
    batch.threads.extend(summary.map(stored_thread_from_summary));
    if let Ok(mut guard) = store_mutex.lock()
        && let Some(store) = guard.as_mut()
    {
        let _ = store.apply_projection(batch);
    }

    for proof in proofs {
        let digest = meta_envelope_digest(proof.to_string().as_bytes());
        admit_meta_envelope(d, store_mutex, &proof, digest);
    }
    recompute_thread_unread_from_meta(d, thread);
    let _ = sync_keep_awake(d);
}

/// A snapshot lists items by first appearance. The timeline shows a message that waited in the queue where it was sent
/// to the agent, and a result where it was last given: before the run it started, or else after everything that had
/// ended by then.
fn as_shown(items: Vec<RecordBody>) -> Vec<RecordBody> {
    const BEFORE: u8 = 0;
    const SELF: u8 = 1;
    const AFTER: u8 = 2;
    let run_starts: HashMap<&str, usize> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| item.kind == "run")
        .map(|(index, item)| (item.item.as_str(), index))
        .collect();
    // From the end, the last item that is older than all behind it.
    let mut last_older: Vec<(i64, usize)> = Vec::new();
    let mut places = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate().rev() {
        let sent = item.kind == "user_message" && !matches!(item.status.as_str(), "pending" | "waiting");
        let run = item.run.as_deref().filter(|_| sent).and_then(|run| run_starts.get(run));
        places.push(match run {
            Some(start) if *start > index => (*start, BEFORE),
            _ if sent || item.kind == "thread_result" => last_older
                .iter()
                .find(|(ts, _)| *ts < item.ts)
                .map_or((index, SELF), |(_, at)| (*at, AFTER)),
            _ => (index, SELF),
        });
        if last_older.last().is_none_or(|(ts, _)| item.ts < *ts) {
            last_older.push((item.ts, index));
        }
    }
    let mut placed: Vec<_> = places.into_iter().rev().zip(items).collect();
    placed.sort_by_key(|(place, _)| *place);
    placed.into_iter().map(|(_, item)| item).collect()
}

/// Whether a stored item has not changed since the snapshot it came with.
pub(super) fn is_from_snapshot(row: &crate::local_store::TimelineRow) -> bool {
    row.seed_order.is_some() && (row.epoch, row.seq) == (row.first_epoch, row.first_seq)
}
