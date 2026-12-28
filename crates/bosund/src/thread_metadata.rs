//! The metadata that clients signed for a thread (§6): title, archived, read position and so on. The
//! machine does not write it. A snapshot has to carry the original envelopes, so that a new device can
//! check them itself, and the relay has to prove that none is missing (§6.0.1, §6.0.2).

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::mpsc;

use crate::crypto::{
    b64u, canonical_bytes, ed25519_verify, from_b64u_fixed, from_b64u, hkdf_sha256, random_bytes, sha256_parts,
    signing_digest, xchacha20poly1305_open, DeviceRole,
};
use crate::engine::EngineShared;
use crate::identity_ext::{
    empty_meta_cursor, extend_meta_cursor, is_blob_id, is_wire_id, meta_envelope_digest,
    parse_checkpoint, parse_meta_envelope, parse_meta_stream_cursor, DeviceList, IdentityError, MetaEnvelope,
    MetaStreamCursor,
};
use crate::thread_ops::{blob_ciphertext_bytes, open_blob, BlobReference, BLOB_CHUNK_BYTES};
use crate::upgrade::DirectRouteTarget;

const PAGE_ROWS: usize = 16;
const PAGE_BYTES: usize = 2 * 1024 * 1024;
const PART_BYTES: usize = 16 * 1024 * 1024;
const MAX_PARTS: usize = 4;
const MAX_CHECKPOINT_BYTES: usize = 80 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

/// A key of the thread and the epoch it starts in, by its id.
pub(crate) type Keys = HashMap<String, (u64, [u8; 32])>;

/// What signatures and keys are checked against.
pub(crate) struct Context<'a> {
    pub(crate) list: &'a DeviceList,
    pub(crate) keys: &'a Keys,
    pub(crate) epoch: u64,
}

/// A record position on the relay with the hash of the record.
pub(crate) struct Head<'a> {
    pub(crate) thread: &'a str,
    pub(crate) epoch: u64,
    pub(crate) seq: u64,
    pub(crate) hash: &'a str,
}

/// The thread that is being read. The relay's answers go to the reader as they came: their digest counts.
#[derive(Default)]
pub(crate) struct MetadataReader(Mutex<Option<(String, mpsc::UnboundedSender<String>)>>);

impl MetadataReader {
    pub(crate) fn observe(&self, message: &Value, raw: &str) {
        if !matches!(
            message["t"].as_str(),
            Some("page_end" | "meta" | "meta_page_end" | "meta_reset_required" | "error")
        ) {
            return;
        }
        if let Some((thread, reader)) = &*self.0.lock().unwrap() {
            if message["thread"] == **thread {
                let _ = reader.send(raw.to_owned());
            }
        }
    }
}

fn known_field(field: &str, author: &str) -> bool {
    matches!(field, "title" | "ticket" | "workStatus" | "group" | "pinned" | "archived" | "movedTo" | "readUpTo")
        || field.strip_prefix("draft:").or(field.strip_prefix("contextEdits:")) == Some(author)
        || field.strip_prefix("ticketMark:").is_some_and(crate::project_tickets::is_ticket_id)
}

/// Whether a snapshot keeps this envelope. One that cannot be opened yet is kept: its key or epoch may
/// only be known later. The reader checks everything again.
fn is_kept(envelope: &MetaEnvelope, context: &Context<'_>) -> bool {
    let Ok(author) = context.list.require_active(&envelope.author, Some(DeviceRole::Client)) else {
        return false;
    };
    let header = json!({
        "v": envelope.v, "t": envelope.t, "thread": envelope.thread, "author": envelope.author,
        "key": envelope.key, "nonce": envelope.nonce,
    });
    let (Ok(ct), Ok(nonce), Ok(sig), Ok(digest_header)) = (
        from_b64u(&envelope.ct),
        from_b64u_fixed::<24>(&envelope.nonce),
        from_b64u_fixed::<64>(&envelope.sig),
        canonical_bytes(&header),
    ) else {
        return false;
    };
    if !signing_digest(&header, Some(&ct)).is_ok_and(|digest| ed25519_verify(&author.sign, &digest, &sig)) {
        return false;
    }
    let Some((_, key)) = context.keys.get(&envelope.key).filter(|(from, _)| *from <= context.epoch) else {
        return true;
    };
    let body = xchacha20poly1305_open(key, &nonce, &ct, &digest_header).ok();
    let body = body.and_then(|body| serde_json::from_slice::<Value>(&body).ok());
    body.is_some_and(|body| {
        body["hlc"]["dev"] == *envelope.author
            && body["field"].as_str().is_some_and(|field| known_field(field, &envelope.author))
    })
}

/// The envelopes among `raws` that belong to the thread and prove something, each once.
pub(crate) fn verified(raws: &[Value], thread: &str, context: &Context<'_>) -> Vec<MetaEnvelope> {
    let mut seen = std::collections::HashSet::new();
    raws.iter()
        .filter_map(|raw| parse_meta_envelope(raw).ok())
        .filter(|envelope| envelope.thread == thread && is_kept(envelope, context))
        .filter(|envelope| seen.insert(envelope.sig.clone()))
        .collect()
}

struct Checkpoint {
    base: MetaStreamCursor,
    key: [u8; 32],
    parts: Vec<(String, usize)>,
}

/// Checks a signed base for the metadata before it, which the relay no longer has.
fn verify_checkpoint(
    raw: &Value,
    thread: &str,
    after: &MetaStreamCursor,
    context: &Context<'_>,
) -> Result<Checkpoint, IdentityError> {
    let invalid = || IdentityError::new("meta_recovery", "the metadata checkpoint does not fit this thread");
    const FIELDS: [&str; 11] =
        ["v", "t", "account", "thread", "from", "base", "author", "ckpt", "key", "parts", "sig"];
    let object = raw.as_object().filter(|o| o.len() == FIELDS.len() && FIELDS.iter().all(|f| o.contains_key(*f)));
    let mut header = object.ok_or_else(invalid)?.clone();
    let sig = header.remove("sig").and_then(|sig| from_b64u_fixed::<64>(sig.as_str()?).ok()).ok_or_else(invalid)?;
    let Context { list, keys, epoch } = context;
    let from = parse_meta_stream_cursor(&raw["from"])?;
    let base = parse_meta_stream_cursor(&raw["base"])?;
    let known = parse_checkpoint(&raw["ckpt"])?;
    if raw["v"] != 0
        || raw["t"] != "meta_checkpoint"
        || raw["account"] != *list.account()
        || raw["thread"] != *thread
        || known.account != list.account()
        || base.seq <= from.seq
        || base.seq <= after.seq
        || (from.seq == after.seq && from != *after)
        || list.hash_at(known.seq).map(|hash| b64u(hash)).as_deref() != Some(&known.hash)
    {
        return Err(invalid());
    }
    let author = list.require_known(raw["author"].as_str().ok_or_else(invalid)?, Some(DeviceRole::Client))?;
    let was_active = author.added_seq <= known.seq && author.revoked_seq.is_none_or(|seq| seq > known.seq);
    if !was_active || !ed25519_verify(&author.sign, &sha256_parts(&[&canonical_bytes(&header)?]), &sig) {
        return Err(invalid());
    }
    let (_, key) = keys
        .get(raw["key"].as_str().filter(|key| is_wire_id(key)).ok_or_else(invalid)?)
        .filter(|(from, _)| from <= epoch)
        .ok_or_else(invalid)?;
    let parts = raw["parts"].as_array().filter(|parts| (1..=MAX_PARTS).contains(&parts.len())).ok_or_else(invalid)?;
    let parts = parts.iter().map(|part| {
        let bytes = usize::try_from(part["bytes"].as_u64()?).ok()?;
        let blob = part["blob"].as_str().filter(|blob| is_blob_id(blob))?;
        let fits = bytes >= blob_ciphertext_bytes(2).ok()? && bytes <= blob_ciphertext_bytes(PART_BYTES).ok()?;
        (fits && part.as_object()?.len() == 2).then(|| (blob.to_owned(), bytes))
    });
    let parts: Vec<_> = parts.collect::<Option<_>>().ok_or_else(invalid)?;
    if parts.iter().map(|(_, bytes)| bytes).sum::<usize>() > MAX_CHECKPOINT_BYTES {
        return Err(invalid());
    }
    Ok(Checkpoint { base, key: *key, parts })
}

fn open_part(blob: String, ciphertext: &[u8], thread_key: &[u8; 32]) -> Option<Vec<Value>> {
    let chunks = (ciphertext.len() - 20).div_ceil(BLOB_CHUNK_BYTES + 16);
    let size = ciphertext.len() - 20 - chunks * 16;
    let key = hkdf_sha256(thread_key, &ciphertext[4..20], b"bosun/meta-checkpoint-part/v0", 32).ok()?;
    let reference: BlobReference =
        serde_json::from_value(json!({ "blob": blob, "size": size, "fileKey": b64u(&key) })).ok()?;
    serde_json::from_slice(&open_blob(&reference, ciphertext).ok()?).ok()
}

impl EngineShared {
    /// All metadata of a thread as the relay has it now. None if that cannot be read completely, or if
    /// the relay has other records than this machine.
    pub(crate) async fn read_thread_metadata(&self, head: &Head<'_>, context: &Context<'_>) -> Option<Vec<Value>> {
        let (sender, mut messages) = mpsc::unbounded_channel();
        *self.snapshots.metadata.0.lock().unwrap() = Some((head.thread.to_owned(), sender));
        let read = tokio::time::timeout(TIMEOUT, self.read_metadata_pages(head, context, &mut messages)).await;
        *self.snapshots.metadata.0.lock().unwrap() = None;
        read.ok().flatten()
    }

    async fn read_metadata_pages(
        &self,
        head: &Head<'_>,
        context: &Context<'_>,
        messages: &mut mpsc::UnboundedReceiver<String>,
    ) -> Option<Vec<Value>> {
        let send = |message: Value| self.send_raw_envelope_on(DirectRouteTarget::Remote, message.to_string());
        let mut cursor = empty_meta_cursor();
        // Newer metadata than what was there at the first answer is not waited for.
        let mut target: Option<MetaStreamCursor> = None;
        let mut rows: Vec<Value> = Vec::new();
        'subscription: loop {
            let id = b64u(&random_bytes::<16>());
            send(json!({
                "v": 0, "t": "sub", "thread": head.thread, "epoch": head.epoch, "after": head.seq,
                "metaResume": { "id": id, "after": cursor, "compact": true, "reject": true },
            }));
            let mut confirmed = false;
            let mut page: Vec<(MetaStreamCursor, Value)> = Vec::new();
            let mut bytes = 0;
            loop {
                let raw = messages.recv().await?;
                let message: Value = serde_json::from_str(&raw).ok()?;
                match message["t"].as_str()? {
                    "page_end" => {
                        let at = &message["head"];
                        if message["more"] != false || message["count"] != 0 || at["epoch"] != head.epoch
                            || at["seq"] != head.seq || at["hash"] != *head.hash
                        {
                            return None;
                        }
                        confirmed = true;
                    }
                    "meta" if confirmed => {
                        bytes += raw.len();
                        if page.len() == PAGE_ROWS || bytes > PAGE_BYTES {
                            return None;
                        }
                        let last = page.last().map_or(&cursor, |(at, _)| at);
                        let digest = meta_envelope_digest(raw.as_bytes());
                        let at = extend_meta_cursor(context.list.account(), head.thread, last, &digest).ok()?;
                        page.push((at, message));
                    }
                    "meta_page_end" if confirmed && message["id"] == *id => {
                        let position = |field: &str| parse_meta_stream_cursor(&message[field]).ok();
                        let (after, next, sample) = (position("after")?, position("next")?, position("head")?);
                        let reached = page.last().map_or(&cursor, |(at, _)| at);
                        if message["count"] != page.len() || after != cursor || next != *reached
                            || sample.seq < next.seq || (sample.seq == next.seq || page.is_empty()) && sample != next
                        {
                            return None;
                        }
                        let target = target.get_or_insert(sample).clone();
                        let done = next.seq >= target.seq;
                        if done && target != cursor && !page.iter().any(|(at, _)| *at == target) {
                            return None;
                        }
                        rows.extend(page.drain(..).filter(|(at, _)| at.seq <= target.seq).map(|(_, row)| row));
                        // Without the last confirmation the relay does not start to send the thread live.
                        if done {
                            return Some(rows);
                        }
                        cursor = next;
                        bytes = 0;
                        send(json!({ "v": 0, "t": "meta_page_ack", "thread": head.thread, "id": id, "next": cursor }));
                    }
                    "meta_reset_required" if confirmed && message["id"] == *id && page.is_empty() => {
                        let checkpoint = verify_checkpoint(&message["checkpoint"], head.thread, &cursor, context).ok()?;
                        if target.as_ref().is_some_and(|target| {
                            checkpoint.base.seq > target.seq
                                || (checkpoint.base.seq == target.seq && checkpoint.base != *target)
                        }) {
                            return None;
                        }
                        rows = Vec::new();
                        let backend = self.blob_backend.lock().unwrap().clone()?;
                        let scope = self.account_files_are_scoped()?.then_some(head.thread);
                        for (blob, size) in checkpoint.parts {
                            let part = backend.download_account_ciphertext(scope, &blob, size).await.ok()?;
                            rows.extend(open_part(blob, &part, &checkpoint.key)?);
                        }
                        cursor = checkpoint.base;
                        while messages.try_recv().is_ok() {}
                        continue 'subscription;
                    }
                    "meta_page_end" | "meta_reset_required" if message["id"] != *id => {}
                    _ => return None,
                }
            }
        }
    }
}
