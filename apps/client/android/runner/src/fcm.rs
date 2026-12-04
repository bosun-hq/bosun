//! Android activity receiver for protocol §11.14. Java bounds and persists the
//! authenticated enrollment before displaying the returned projection.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use data_encoding::BASE32_NOPAD;
use ed25519_dalek::{Signature, VerifyingKey};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

const DOMAIN: &str = "bosun.activity.row.v0";
const BUCKETS: [usize; 3] = [768, 1_536, 2_688];
const MAX_AUTHORITY_BYTES: usize = 256 * 1024;
const MAX_WRITERS: usize = 64;
const MAX_ROWS: usize = 8;
const MAX_ROW_BYTES: usize = 1_050;
const MIN_ROW_BYTES: usize = 125;
const CLOCK_SKEW: u64 = 30_000;
const LEASE: u64 = 300_000;
const MAX_SAFE: u64 = 9_007_199_254_740_991;

#[derive(Serialize)]
struct GeneratedKey<'a> {
    secret: &'a str,
    key: String,
}

pub(crate) fn generate_key() -> Option<Zeroizing<String>> {
    let mut bytes = Zeroizing::new([0; 32]);
    getrandom::fill(&mut *bytes).ok()?;
    let secret = StaticSecret::from(*bytes);
    let encoded = Zeroizing::new(URL_SAFE_NO_PAD.encode(&*bytes));
    serde_json::to_string(&GeneratedKey {
        secret: encoded.as_str(),
        key: URL_SAFE_NO_PAD.encode(PublicKey::from(&secret).as_bytes()),
    })
    .ok()
    .map(Zeroizing::new)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Authority {
    account: String,
    device: String,
    secret: Zeroizing<String>,
    key: String,
    writers: BTreeMap<String, String>,
    receiver: Option<Receiver>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Receiver {
    account: String,
    device: String,
    key: String,
    clock: u64,
    partial: bool,
    rows: BTreeMap<String, Fence>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Fence {
    at: u64,
    // Keep the signed, encrypted row. The persistent state has no titles,
    // counts or thread identifiers in the clear even inside the app.
    sealed: String,
}

#[derive(Serialize)]
pub(crate) struct Receipt {
    state: Receiver,
    snapshot: Option<Snapshot>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    running: u64,
    waiting: u64,
    approvals: u64,
    expires_at: u64,
    partial: bool,
    rows: Vec<SnapshotRow>,
}

#[derive(Serialize)]
struct SnapshotRow {
    state: Progress,
    link: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    title: String,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Progress {
    Approval,
    Waiting,
    Running,
}

#[derive(Deserialize, Serialize)]
struct Projection(
    String, // writer
    u64,    // timestamp
    u64,    // expiry
    u64,    // running
    u64,    // waiting, including approvals
    u64,    // approvals
    Vec<(Progress, String, String)>,
);

impl Projection {
    fn valid(&self, now: u64) -> bool {
        let Self(_, at, expires, running, waiting, approvals, rows) = self;
        if *at > now + CLOCK_SKEW
            || *expires != *at + LEASE
            || *expires > MAX_SAFE
            || *expires <= now
            || *running > MAX_SAFE
            || *waiting > MAX_SAFE
            || approvals > waiting
            || rows.len() > MAX_ROWS
        {
            return false;
        }
        let mut rows_seen = BTreeSet::new();
        let mut displayed = [0; 3];
        for (state, thread, title) in rows {
            if !valid_thread(thread) || !valid_title(title) || !rows_seen.insert(thread) {
                return false;
            }
            displayed[*state as usize] += 1;
        }
        displayed[Progress::Approval as usize] <= *approvals
            && displayed[Progress::Waiting as usize] <= waiting - approvals
            && displayed[Progress::Running as usize] <= *running
    }
}

fn valid_thread(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

fn valid_title(value: &str) -> bool {
    value.len() <= 80
        && !value.chars().any(|character| {
            character.is_control()
                || matches!(character, '\u{061c}' | '\u{200e}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn identifier(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == 26
            && suffix
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'2'..=b'7'))
    })
}

fn decode(value: &str, max: usize) -> Option<Vec<u8>> {
    if value.len() > (max * 4).div_ceil(3) {
        return None;
    }
    // The engine rejects padding, out-of-alphabet bytes and nonzero discarded bits.
    let decoded = URL_SAFE_NO_PAD.decode(value).ok()?;
    (decoded.len() <= max).then_some(decoded)
}

fn public_bytes(value: &str) -> Option<[u8; 32]> {
    decode(value, 32)?.try_into().ok()
}

fn device_id(bytes: &[u8; 32]) -> String {
    let base32 = BASE32_NOPAD.encode(&Sha256::digest(bytes));
    format!("dev_{}", base32[..26].to_ascii_lowercase())
}

fn writers(authority: &Authority) -> Option<BTreeMap<&str, VerifyingKey>> {
    authority
        .writers
        .iter()
        .map(|(id, key)| {
            let bytes = public_bytes(key)?;
            let key = VerifyingKey::from_bytes(&bytes).ok()?;
            if id == &authority.device || *id != device_id(&bytes) || key.is_weak() {
                return None;
            }
            Some((id.as_str(), key))
        })
        .collect()
}

fn bundle(bytes: &[u8]) -> Option<(bool, Vec<&[u8]>)> {
    if !BUCKETS.contains(&bytes.len()) {
        return None;
    }
    let flags = bytes[0];
    let count = usize::from(bytes[1]);
    if flags > 1 || count > MAX_ROWS {
        return None;
    }
    let mut rows = Vec::with_capacity(count);
    let mut tail = &bytes[2..];
    for _ in 0..count {
        let length = usize::from(u16::from_be_bytes(tail.get(..2)?.try_into().ok()?));
        rows.push(tail.get(2..length + 2)?);
        tail = &tail[length + 2..];
    }
    tail.iter()
        .all(|byte| *byte == 0)
        .then_some((flags == 1, rows))
}

fn open(
    bytes: &[u8],
    context: &[u8],
    recipient: &StaticSecret,
    writers: &BTreeMap<&str, VerifyingKey>,
    now: u64,
) -> Option<Projection> {
    if !(MIN_ROW_BYTES..=MAX_ROW_BYTES).contains(&bytes.len()) {
        return None;
    }
    let (body, signature) = bytes.split_at(bytes.len() - Signature::BYTE_SIZE);
    let ephemeral: [u8; 32] = body[..32].try_into().ok()?;
    let shared = recipient.diffie_hellman(&PublicKey::from(ephemeral));
    if !shared.was_contributory() {
        return None;
    }
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(None, shared.as_bytes())
        .expand(context, &mut *key)
        .ok()?;
    let nonce = Nonce::from_slice(&body[32..44]);
    let plaintext = Zeroizing::new(
        ChaCha20Poly1305::new((&*key).into())
            .decrypt(
                nonce,
                Payload {
                    msg: &body[44..],
                    aad: context,
                },
            )
            .ok()?,
    );
    let row: Projection = serde_json::from_slice(&plaintext).ok()?;
    let signer = writers.get(row.0.as_str())?;
    let signature = Signature::from_slice(signature).ok()?;
    let mut signed = Vec::with_capacity(4 + context.len() + body.len());
    signed.extend_from_slice(&u32::try_from(context.len()).ok()?.to_be_bytes());
    signed.extend_from_slice(context);
    signed.extend_from_slice(body);
    signer.verify_strict(&signed, &signature).ok()?;
    // The row uses only strings and integers. With the validated JS bounds and
    // character set this tuple encoding is the wire's canonical JCS spelling.
    let canonical = Zeroizing::new(serde_json::to_vec(&row).ok()?);
    (row.valid(now) && *plaintext == *canonical).then_some(row)
}

pub(crate) fn receive(authority: &str, sealed: Option<&str>, now: u64) -> Option<Receipt> {
    if authority.len() > MAX_AUTHORITY_BYTES || now > MAX_SAFE {
        return None;
    }
    let mut authority: Authority = serde_json::from_str(authority).ok()?;
    if !identifier(&authority.account, "acc_") || !identifier(&authority.device, "dev_") {
        return None;
    }
    let secret = Zeroizing::new(decode(&authority.secret, 32)?);
    let recipient = StaticSecret::from(<[u8; 32]>::try_from(secret.as_slice()).ok()?);
    if public_bytes(&authority.key)? != *PublicKey::from(&recipient).as_bytes() {
        return None;
    }
    let mut state = authority.receiver.take().unwrap_or_else(|| Receiver {
        account: authority.account.clone(),
        device: authority.device.clone(),
        key: authority.key.clone(),
        clock: now,
        partial: false,
        rows: BTreeMap::new(),
    });
    if state.account != authority.account
        || state.device != authority.device
        || state.key != authority.key
        || state.clock > now
        || state.rows.len() > MAX_WRITERS
    {
        return None;
    }
    let writers = writers(&authority)?;
    let context = serde_json::to_vec(&[
        DOMAIN,
        &authority.account,
        &authority.device,
        &authority.key,
    ])
    .ok()?;
    state.clock = now;
    // Once the newest fence is out of its validity window, every row it
    // rejected is also expired. Drop revocations even without a new delivery.
    state.rows.retain(|writer, fence| {
        writers.contains_key(writer.as_str()) && fence.at.saturating_add(LEASE) > now
    });
    let mut current = BTreeMap::new();
    for (writer, fence) in &state.rows {
        let bytes = decode(&fence.sealed, MAX_ROW_BYTES)?;
        let row = open(&bytes, &context, &recipient, &writers, now)?;
        if row.0 != *writer || row.1 != fence.at {
            return None;
        }
        current.insert(writer.clone(), row);
    }
    if let Some(bytes) = sealed.and_then(|encoded| decode(encoded, BUCKETS[2]))
        && let Some((partial, rows)) = bundle(&bytes)
    {
        let mut updated = false;
        for bytes in rows {
            let Some(row) = open(bytes, &context, &recipient, &writers, now) else {
                continue;
            };
            if let Some(old) = state.rows.get(&row.0) {
                if row.1 <= old.at {
                    continue;
                }
            } else if state.rows.len() == MAX_WRITERS {
                // Do not evict live fences under pressure.
                continue;
            }
            state.rows.insert(
                row.0.clone(),
                Fence {
                    at: row.1,
                    sealed: URL_SAFE_NO_PAD.encode(bytes),
                },
            );
            current.insert(row.0.clone(), row);
            updated = true;
        }
        if updated {
            state.partial = partial;
        }
    }
    if state.rows.is_empty() {
        state.partial = false;
    }
    let snapshot = snapshot(current.into_values(), state.partial);
    Some(Receipt { state, snapshot })
}

fn snapshot(projections: impl Iterator<Item = Projection>, mut partial: bool) -> Option<Snapshot> {
    let mut running = 0;
    let mut waiting = 0;
    let mut approvals = 0;
    let mut expires_at = MAX_SAFE;
    let mut rows = Vec::new();
    for Projection(_, at, expires, active, pending, blocked, row) in projections {
        if active + pending == 0 {
            continue;
        }
        running += active;
        waiting += pending;
        approvals += blocked;
        expires_at = expires_at.min(expires);
        rows.extend(
            row.into_iter()
                .map(|(state, thread, title)| (state, at, thread, title)),
        );
    }
    // Android's display model uses signed 32-bit counters. Refuse unsupported
    // totals rather than showing a wrapped or invented count.
    if running + waiting == 0 || running.max(waiting) > i32::MAX as u64 {
        return None;
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)).then(a.2.cmp(&b.2)));
    let mut threads_seen = BTreeSet::new();
    let rows: Vec<_> = rows
        .into_iter()
        .filter_map(|(state, _, thread, title)| {
            threads_seen.insert(thread.clone()).then(|| SnapshotRow {
                state,
                // All other accepted identifier bytes are already URL-safe.
                link: format!("bosun://thread/{}", thread.replace(':', "%3A")),
                title,
            })
        })
        .take(MAX_ROWS)
        .collect();
    partial |= running + waiting > rows.len() as u64;
    Some(Snapshot {
        running,
        waiting,
        approvals,
        expires_at,
        partial,
        rows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::{Value, json};

    const ACCOUNT: &str = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const CLIENT: &str = "dev_k35ocl3xczdcorvdvabic7fhml";
    const NOW: u64 = 1_000_000;

    fn authority(signers: &[&SigningKey]) -> Value {
        let secret = StaticSecret::from([37; 32]);
        let writers: BTreeMap<_, _> = signers
            .iter()
            .map(|signer| {
                let public = signer.verifying_key().to_bytes();
                (device_id(&public), URL_SAFE_NO_PAD.encode(public))
            })
            .collect();
        json!({ "account": ACCOUNT, "device": CLIENT,
            "secret": URL_SAFE_NO_PAD.encode(secret.as_bytes()),
            "key": URL_SAFE_NO_PAD.encode(PublicKey::from(&secret).as_bytes()),
            "writers": writers, "receiver": null })
    }

    fn packet(partial: bool, rows: &[&[u8]]) -> String {
        let mut bytes = vec![u8::from(partial), u8::try_from(rows.len()).unwrap()];
        for row in rows {
            bytes.extend_from_slice(&u16::try_from(row.len()).unwrap().to_be_bytes());
            bytes.extend_from_slice(row);
        }
        bytes.resize(
            BUCKETS
                .into_iter()
                .find(|size| *size >= bytes.len())
                .unwrap(),
            0,
        );
        URL_SAFE_NO_PAD.encode(bytes)
    }

    fn seal(signer: &SigningKey, at: u64, title: Option<&str>) -> Vec<u8> {
        let writer = device_id(signer.verifying_key().as_bytes());
        let state = match title {
            Some(title) => json!([
                writer,
                at,
                at + LEASE,
                0,
                1,
                1,
                [["approval", writer, title]]
            ]),
            None => json!([writer, at, at + LEASE, 0, 0, 0, []]),
        };
        seal_invalid(signer, &serde_json::to_vec(&state).unwrap())
    }

    fn seal_invalid(signer: &SigningKey, plaintext: &[u8]) -> Vec<u8> {
        let recipient = PublicKey::from(&StaticSecret::from([37; 32]));
        let encoded = URL_SAFE_NO_PAD.encode(recipient.as_bytes());
        let context = serde_json::to_vec(&[DOMAIN, ACCOUNT, CLIENT, &encoded]).unwrap();
        let ephemeral = StaticSecret::from([41; 32]);
        let shared = ephemeral.diffie_hellman(&recipient);
        let mut key = [0; 32];
        Hkdf::<Sha256>::new(None, shared.as_bytes())
            .expand(&context, &mut key)
            .unwrap();
        let nonce = [8; 12];
        let cipher = ChaCha20Poly1305::new((&key).into());
        let encrypted = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plaintext,
                    aad: &context,
                },
            )
            .unwrap();
        let mut row = PublicKey::from(&ephemeral).as_bytes().to_vec();
        row.extend_from_slice(&nonce);
        row.extend_from_slice(&encrypted);
        let mut framed = u32::try_from(context.len()).unwrap().to_be_bytes().to_vec();
        framed.extend_from_slice(&context);
        framed.extend_from_slice(&row);
        row.extend_from_slice(&signer.sign(&framed).to_bytes());
        row
    }

    fn apply(authority: &mut Value, sealed: Option<&str>, now: u64) -> Receipt {
        let receipt = receive(&authority.to_string(), sealed, now).unwrap();
        authority["receiver"] = serde_json::to_value(&receipt.state).unwrap();
        receipt
    }

    #[test]
    fn opens_packet_from_the_bosund_publisher() {
        // Produced by sealActivityProjection in apps/bosund/src/push.ts
        // using signing seed [39; 32], recipient secret [37; 32], and NOW.
        let sealed = concat!(
            "DjzwB3bcwQrzIU_D_uEoo4Zr6hiH7HqOPVFmzGkcYAea3Uf4_jTIo-2TpGPpHDwllsni0XGT9WmNWuMH5TrrGcPSezOvR",
            "TMVwCuu8HCzV0o96zapwQDOzYU2kvrMMQlZvx86rbOt4yl5T7Vbm0LNbcDNaqunK8y5brnMP7QpLABG3V7ebj3olndwBNv",
            "eakjm5BOL3sxx3nQiGIQQIPLBCvbwFh_hrqGN_oPa3fdpN1ffX7BfZaSK6Rv_TD1KLnaIS4WhCQdWl7YOqFWY1_6pBVgNa",
            "7NZ2XQSAeYcIYBfhdTWAQ",
        );
        let packet = packet(false, &[&decode(sealed, MAX_ROW_BYTES).unwrap()]);
        let mut authority = authority(&[&SigningKey::from_bytes(&[39; 32])]);
        let result = apply(&mut authority, Some(&packet), NOW);
        let snapshot = serde_json::to_value(result.snapshot.unwrap()).unwrap();
        assert_eq!(
            snapshot,
            json!({
                "running": 0, "waiting": 1, "approvals": 1, "expiresAt": NOW + LEASE, "partial": false,
                "rows": [{"state":"approval","link":"bosun://thread/thread%3Afixture","title":"线程 🚢"}],
            })
        );
        assert!(!authority["receiver"].to_string().contains("fixture"));
        assert!(!authority["receiver"].to_string().contains("线程"));
    }

    #[test]
    fn retains_omitted_writers_and_fences_terminal_and_equal_replays() {
        let first = SigningKey::from_bytes(&[1; 32]);
        let second = SigningKey::from_bytes(&[2; 32]);
        let mut authority = authority(&[&first, &second]);
        let first_row = seal(&first, NOW, Some("First"));
        let second_row = seal(&second, NOW + 1, Some("Second"));
        let second_packet = packet(true, &[&second_row]);
        apply(&mut authority, Some(&packet(false, &[&first_row])), NOW);
        let combined = apply(&mut authority, Some(&second_packet), NOW + 1)
            .snapshot
            .unwrap();
        assert_eq!(
            (combined.waiting, combined.expires_at, combined.partial),
            (2, NOW + LEASE, true)
        );
        let terminal = seal(&first, NOW + 2, None);
        let bad_signature = {
            let mut bytes = seal(&second, NOW + 2, None);
            *bytes.last_mut().unwrap() ^= 0b10;
            bytes
        };
        let update = packet(false, &[&bad_signature, &terminal]);
        let state = apply(&mut authority, Some(&update), NOW + 2);
        assert_eq!(state.snapshot.unwrap().waiting, 1);
        assert_eq!(state.state.rows.len(), 2);
        let equivocation = seal(&first, NOW + 2, Some("Conflicting"));
        let replay = packet(false, &[&first_row, &equivocation]);
        let state = apply(&mut authority, Some(&replay), NOW + 3);
        assert_eq!(state.snapshot.unwrap().rows[0].title, "Second");
        assert_eq!(state.state.rows.len(), 2);
        assert!(receive(&authority.to_string(), Some(&second_packet), NOW + 2).is_none());
    }

    #[test]
    fn reprojects_after_expiry_and_removes_revoked_writers() {
        let first = SigningKey::from_bytes(&[1; 32]);
        let second = SigningKey::from_bytes(&[2; 32]);
        let mut authority = authority(&[&first, &second]);
        let first_row = seal(&first, NOW, Some("First"));
        let second_row = seal(&second, NOW + 1, Some("Second"));
        let all = packet(false, &[&first_row, &second_row]);
        let result = apply(&mut authority, Some(&all), NOW + 1);
        assert_eq!(result.snapshot.unwrap().expires_at, NOW + LEASE);
        let result = apply(&mut authority, None, NOW + LEASE);
        assert_eq!(result.snapshot.unwrap().rows[0].title, "Second");
        authority["writers"] = json!({});
        let result = apply(&mut authority, Some(&all), NOW + LEASE);
        assert!(result.snapshot.is_none() && result.state.rows.is_empty());
    }

    #[test]
    fn validates_authority_context_framing_and_the_exact_projection() {
        let signer = SigningKey::from_bytes(&[12; 32]);
        let writer = device_id(signer.verifying_key().as_bytes());
        let mut authority = authority(&[&signer]);
        let valid_row = seal(&signer, NOW, Some("Valid"));
        let valid_packet = packet(false, &[&valid_row]);
        let mut wrong_account = authority.clone();
        wrong_account["account"] = json!("acc_bbbbbbbbbbbbbbbbbbbbbbbbbb");
        assert!(
            apply(&mut wrong_account, Some(&valid_packet), NOW)
                .snapshot
                .is_none()
        );
        let mut wrong_key = authority.clone();
        wrong_key["key"] = json!(URL_SAFE_NO_PAD.encode([0u8; 32]));
        assert!(receive(&wrong_key.to_string(), Some(&valid_packet), NOW).is_none());

        let bad_title = seal(&signer, NOW + 1, Some("unsafe\u{202e}"));
        let bad_counts = seal_invalid(
            &signer,
            &serde_json::to_vec(&json!([
                writer,
                NOW + 1,
                NOW + 1 + LEASE,
                0,
                1,
                1,
                [["waiting", "safe", "Too many waiting"]]
            ]))
            .unwrap(),
        );
        let noncanonical = {
            let mut body =
                serde_json::to_vec(&json!([writer, NOW + 1, NOW + 1 + LEASE, 0, 0, 0, []]))
                    .unwrap();
            body.push(b' ');
            seal_invalid(&signer, &body)
        };
        let unsafe_link = seal_invalid(
            &signer,
            &serde_json::to_vec(&json!([
                writer,
                NOW + 1,
                NOW + 1 + LEASE,
                1,
                0,
                0,
                [["running", "id?decision=approve", "Unsafe link"]]
            ]))
            .unwrap(),
        );
        let low_order_ephemeral = {
            let mut row = valid_row.clone();
            row[..32].fill(0);
            row
        };
        let invalid = packet(
            false,
            &[
                &bad_title,
                &bad_counts,
                &noncanonical,
                &unsafe_link,
                &low_order_ephemeral,
            ],
        );
        assert!(
            apply(&mut authority, Some(&invalid), NOW + 1)
                .snapshot
                .is_none()
        );
        let mut malformed = decode(&valid_packet, BUCKETS[2]).unwrap();
        *malformed.last_mut().unwrap() = 1;
        assert!(
            apply(
                &mut authority,
                Some(&URL_SAFE_NO_PAD.encode(malformed)),
                NOW + 1
            )
            .snapshot
            .is_none()
        );
        assert_eq!(
            apply(&mut authority, Some(&valid_packet), NOW + 1)
                .snapshot
                .unwrap()
                .waiting,
            1
        );
    }

    #[test]
    fn generates_valid_distinct_recipient_keys() {
        let a: Value = serde_json::from_str(&generate_key().unwrap()).unwrap();
        let b: Value = serde_json::from_str(&generate_key().unwrap()).unwrap();
        assert_ne!(a["key"], b["key"]);
        let secret = StaticSecret::from(public_bytes(a["secret"].as_str().unwrap()).unwrap());
        assert_eq!(
            public_bytes(a["key"].as_str().unwrap()).unwrap(),
            *PublicKey::from(&secret).as_bytes()
        );
    }
}
