//! Wire-compatible Bosun v0 identity verification layer matching `@bosun/identity` and `@bosun/protocol`.
//!
//! Covers:
//! - ID validators (`is_key_id`, `key_number`, `is_blob_id`, `is_thread_id`, `is_project_id`, `is_slot_id`)
//! - Device join requests (`JoinRequest`, `join_request`, `verify_join_request`)
//! - Hash-chained signed `DeviceList` (`add`, `revoke`, `key`, `key_active`, `recovery_rotate`)
//! - Key commitments & sealed-box grants (`verify_grant`, `open_grant`, `commit_thread_key`, `build_grant`, `build_thread_grant`)
//! - Discovery envelope verification (`parse_discovery_envelope`, `verify_discovery_envelope`)
//! - Meta-stream cursor & envelope helpers (`EMPTY_META_CURSOR`, `meta_envelope_digest`, `extend_meta_cursor`)
//! - Account settings & permanent thread deletion verification
//! - Local project-add challenge & proof helpers (`local_project_add_challenge`, `open_local_project_add_proof`)

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;
use thiserror::Error;

use crate::crypto::{
    account_from_entropy, account_id_of, b64u, canonical_bytes, create_device, device_id_of,
    ed25519_sign, ed25519_verify, from_b64u, from_b64u_fixed, genesis_hash, is_account_id,
    is_device_id, key_commit, open_sealed_box, random_bytes, seal_box, sha256_parts,
    signing_digest, thread_id_of, x25519_shared_secret, AccountKeys, CryptoError, DeviceIdentity,
    DeviceRole,
};
use crate::protocol::{
    CommandEnvelope, DiscoveryEnvelope, FrameEnvelope, RecordEnvelope, MAX_ENVELOPE_BYTES,
    PROTOCOL_VERSION,
};

pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const MAX_CUTOFF: usize = 4096;
pub const MAX_CUTOFF_KEYS: usize = 64;
pub const MAX_RECOVERY_GENERATION: u64 = 64;
pub const MAX_CT_BYTES: usize = 1024 * 1024;
pub const MAX_RECORD_CT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_ACCT_CT_BYTES: usize = 16 * 1024 + 256 + 16;
pub const MAX_DIRECT_BYTES: usize = 16 * 1024;
pub const META_PAGE_ROWS: usize = 16;
pub const META_PAGE_BYTES: usize = 2 * 1024 * 1024;
pub const THREAD_DELETION_MARKER_BYTES: usize = 1_024;
pub const THREAD_DELETION_CONTROL_BYTES: usize = 512;
pub const THREAD_DELETION_PAGE_ROWS: usize = 128;
pub const THREAD_DELETION_PAGE_BYTES: usize = 32 * 1_024;
pub const LOCAL_PROJECT_ADD_BYTES: usize = 16 * 1024;
pub const LOCAL_PROJECT_ADD_MS: i64 = 30_000;

pub const EMPTY_META_CURSOR_HASH: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

pub static EMPTY_META_CURSOR: LazyLock<MetaStreamCursor> = LazyLock::new(|| MetaStreamCursor {
    seq: 0,
    hash: b64u(&[0u8; 32]),
});

// ---------------------------------------------------------------------------
// Error Type
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum IdentityError {
    #[error("{code}: {message}")]
    Protocol {
        code: &'static str,
        message: String,
    },
    #[error("list_behind: the device list has not reached the peer's checkpoint")]
    ListBehind(ListCheckpoint),
}

impl IdentityError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self::Protocol {
            code,
            message: message.into(),
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid", message)
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::Protocol { code, .. } => code,
            Self::ListBehind(_) => "list_behind",
        }
    }
}

impl From<CryptoError> for IdentityError {
    fn from(err: CryptoError) -> Self {
        match err {
            CryptoError::BadSignature => Self::new("bad_signature", err.to_string()),
            CryptoError::DecryptFailed => Self::new("decrypt_failed", err.to_string()),
            other => Self::invalid(other.to_string()),
        }
    }
}

impl From<serde_json::Error> for IdentityError {
    fn from(err: serde_json::Error) -> Self {
        Self::invalid(err.to_string())
    }
}

// ---------------------------------------------------------------------------
// ID & Format Validators
// ---------------------------------------------------------------------------

/// Validates key ids within one scope (`^k[1-9][0-9]{0,8}$`, protocol §11.3).
pub fn is_key_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix('k') else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 9
        && rest.as_bytes()[0].is_ascii_digit()
        && rest.as_bytes()[0] != b'0'
        && rest.bytes().all(|b| b.is_ascii_digit())
}

/// Extracts the 1-based integer key number from a valid key id (`k1` -> `Some(1)`).
pub fn key_number(s: &str) -> Option<u64> {
    if !is_key_id(s) {
        return None;
    }
    s[1..].parse::<u64>().ok()
}

/// Formats a 1-based key number as a key id (`1` -> `"k1"`).
pub fn key_id_of(n: u64) -> Result<String, IdentityError> {
    if n == 0 || n > 999_999_999 {
        return Err(IdentityError::invalid("key number out of range"));
    }
    Ok(format!("k{n}"))
}

/// Validates a canonical unpadded base64url 32-byte blob id (43 chars).
pub fn is_blob_id(s: &str) -> bool {
    s.len() == 43 && from_b64u_fixed::<32>(s).is_ok()
}

/// Validates a thread id (`^thr_[a-z2-7]{26}$`).
pub fn is_thread_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("thr_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

/// Validates a project id (`^prj_[a-z0-9_-]{1,60}$`).
pub fn is_project_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("prj_") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 60
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
}

/// Validates an account setting slot id (`^slt_[a-z2-7]{26}$`).
pub fn is_slot_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("slt_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

/// Validates a generic wire identifier (`^[A-Za-z0-9_.:-]{1,128}$`).
pub fn is_wire_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

pub fn is_meta_digest(s: &str) -> bool {
    is_blob_id(s)
}

pub fn is_meta_subscription_id(s: &str) -> bool {
    s.len() == 22 && from_b64u_fixed::<16>(s).is_ok()
}

pub fn is_direct_handle(s: &str) -> bool {
    s.len() == 22 && from_b64u_fixed::<16>(s).is_ok()
}

pub fn is_direct_id(s: &str) -> bool {
    s.strip_prefix("tun_").is_some_and(is_direct_handle)
}

pub fn is_terminal_envelope_id(s: &str) -> bool {
    s.strip_prefix("pty_").is_some_and(is_direct_handle)
}

pub fn is_recovery_generation(v: u64) -> bool {
    (1..=MAX_RECOVERY_GENERATION).contains(&v)
}

// ---------------------------------------------------------------------------
// Wire Validation Helpers (matching packages/identity/src/wire.ts)
// ---------------------------------------------------------------------------

fn closed_object<'a>(
    value: &'a Value,
    expected_t: &str,
    allowed: &[&str],
) -> Result<&'a Map<String, Value>, IdentityError> {
    let map = value
        .as_object()
        .ok_or_else(|| IdentityError::invalid(format!("{expected_t} must be an object")))?;
    let v = map.get("v").and_then(Value::as_u64);
    if v != Some(u64::from(PROTOCOL_VERSION)) {
        return Err(IdentityError::new(
            "unsupported_version",
            format!("unsupported protocol version {:?}", map.get("v")),
        ));
    }
    if map.get("t").and_then(Value::as_str) != Some(expected_t) {
        return Err(IdentityError::invalid(format!("t must be {expected_t}")));
    }
    for k in map.keys() {
        if !allowed.contains(&k.as_str()) {
            return Err(IdentityError::invalid(format!(
                "unknown {expected_t} field {k}"
            )));
        }
    }
    for &k in allowed {
        if !map.contains_key(k) {
            return Err(IdentityError::invalid(format!(
                "{expected_t} is missing {k}"
            )));
        }
    }
    Ok(map)
}

fn exact_fields<'a>(
    value: &'a Value,
    fields: &[&str],
    what: &str,
) -> Result<&'a Map<String, Value>, IdentityError> {
    let map = value
        .as_object()
        .ok_or_else(|| IdentityError::invalid(format!("{what} must be an object")))?;
    if map.len() != fields.len() || !fields.iter().all(|k| map.contains_key(*k)) {
        return Err(IdentityError::invalid(format!(
            "{what} must have exactly {}",
            fields.join(", ")
        )));
    }
    Ok(map)
}

fn req_str<'a>(
    map: &'a Map<String, Value>,
    key: &str,
    pred: impl Fn(&str) -> bool,
) -> Result<&'a str, IdentityError> {
    let s = map
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| IdentityError::invalid(format!("field {key} is malformed")))?;
    if !pred(s) {
        return Err(IdentityError::invalid(format!("field {key} is malformed")));
    }
    Ok(s)
}

fn req_u64(map: &Map<String, Value>, key: &str, min: u64) -> Result<u64, IdentityError> {
    let n = map
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| IdentityError::invalid(format!("field {key} must be an integer >= {min}")))?;
    if n < min || n > MAX_SAFE_INTEGER {
        return Err(IdentityError::invalid(format!(
            "field {key} must be an integer >= {min}"
        )));
    }
    Ok(n)
}

fn req_bin_exact<const N: usize>(
    map: &Map<String, Value>,
    key: &str,
) -> Result<(String, [u8; N]), IdentityError> {
    let s = map
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| IdentityError::invalid(format!("field {key} must be base64url")))?;
    let bytes = from_b64u_fixed::<N>(s)
        .map_err(|_| IdentityError::invalid(format!("field {key} has invalid base64url or length")))?;
    Ok((s.to_owned(), bytes))
}

fn req_bin_range(
    map: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<(String, Vec<u8>), IdentityError> {
    let s = map
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| IdentityError::invalid(format!("field {key} must be base64url")))?;
    let bytes = from_b64u(s)
        .map_err(|_| IdentityError::invalid(format!("field {key} must be canonical base64url")))?;
    if bytes.len() < min || bytes.len() > max {
        return Err(IdentityError::invalid(format!(
            "field {key} has the wrong length"
        )));
    }
    Ok((s.to_owned(), bytes))
}

fn without_keys(value: &Value, keys: &[&str]) -> Result<Value, IdentityError> {
    let mut map = value
        .as_object()
        .ok_or_else(|| IdentityError::invalid("expected JSON object"))?
        .clone();
    for k in keys {
        map.remove(*k);
    }
    Ok(Value::Object(map))
}

fn sign_obj<T: Serialize>(seed: &[u8; 32], header: &T, ct: Option<&[u8]>) -> Result<String, IdentityError> {
    let digest = signing_digest(header, ct)?;
    Ok(b64u(&ed25519_sign(seed, &digest)))
}

fn verify_obj<T: Serialize>(
    public_key: &[u8; 32],
    header: &T,
    sig: &[u8; 64],
    ct: Option<&[u8]>,
) -> Result<bool, IdentityError> {
    let digest = signing_digest(header, ct)?;
    Ok(ed25519_verify(public_key, &digest, sig))
}

/// Checks canonical X25519 public key coordinates yielding a non-zero shared secret
/// (matching `packages/identity/src/recovery-history.ts:validRecoveryBoxKey`).
pub fn valid_recovery_box_key(key: &[u8; 32]) -> bool {
    if key[31] >= 0x80 {
        return false;
    }
    if key[31] == 0x7f && key[0] >= 0xed && key[1..31].iter().all(|&b| b == 0xff) {
        return false;
    }
    let probe = x25519_shared_secret(&[0u8; 32], key);
    probe.iter().any(|&b| b != 0)
}

// ---------------------------------------------------------------------------
// JoinRequest & ListCheckpoint (§11.2)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JoinRequest {
    pub device: String,
    pub role: DeviceRole,
    pub sign: String,
    #[serde(rename = "box")]
    pub box_key: String,
    pub proof: String,
}

#[derive(Serialize)]
struct JoinProofStatement<'a> {
    v: u8,
    t: &'static str,
    account: &'a str,
    device: &'a str,
    role: DeviceRole,
    sign: &'a str,
    #[serde(rename = "box")]
    box_key: &'a str,
}

/// Builds a signed join request proving `identity` holds its signing key and wishes to join `account`.
pub fn join_request(identity: &DeviceIdentity, account: &str) -> JoinRequest {
    let sign_b64 = b64u(&identity.sign_public);
    let box_b64 = b64u(&identity.box_public);
    let statement = JoinProofStatement {
        v: PROTOCOL_VERSION,
        t: "dev_proof",
        account,
        device: &identity.device,
        role: identity.role,
        sign: &sign_b64,
        box_key: &box_b64,
    };
    let digest = signing_digest(&statement, None).expect("join request statement is canonicalizable");
    let proof = b64u(&ed25519_sign(&identity.sign_seed, &digest));
    JoinRequest {
        device: identity.device.clone(),
        role: identity.role,
        sign: sign_b64,
        box_key: box_b64,
        proof,
    }
}

/// Verifies that a join request's device id matches its signing key and its proof signature is valid.
pub fn verify_join_request(account: &str, req: &JoinRequest) -> Result<(), IdentityError> {
    let sign_bytes = from_b64u_fixed::<32>(&req.sign)
        .map_err(|_| IdentityError::new("bad_device_id", "invalid device signing key"))?;
    if device_id_of(&sign_bytes) != req.device {
        return Err(IdentityError::new(
            "bad_device_id",
            "device id does not match its signing key",
        ));
    }
    let _ = from_b64u_fixed::<32>(&req.box_key)
        .map_err(|_| IdentityError::invalid("invalid device box key"))?;
    let proof_bytes = from_b64u_fixed::<64>(&req.proof)
        .map_err(|_| IdentityError::new("bad_proof", "malformed join request proof"))?;
    let statement = JoinProofStatement {
        v: PROTOCOL_VERSION,
        t: "dev_proof",
        account,
        device: &req.device,
        role: req.role,
        sign: &req.sign,
        box_key: &req.box_key,
    };
    if !verify_obj(&sign_bytes, &statement, &proof_bytes, None)? {
        return Err(IdentityError::new(
            "bad_proof",
            "the added device did not sign its join request",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListCheckpoint {
    pub account: String,
    pub seq: u64,
    pub hash: String,
}

pub fn parse_checkpoint(value: &Value) -> Result<ListCheckpoint, IdentityError> {
    let Some(map) = value.as_object() else {
        return Err(IdentityError::new(
            "missing_checkpoint",
            "checkpoint must be {account, seq, hash}",
        ));
    };
    if map.len() != 3
        || !map.contains_key("account")
        || !map.contains_key("seq")
        || !map.contains_key("hash")
    {
        return Err(IdentityError::new(
            "missing_checkpoint",
            "checkpoint must be {account, seq, hash}",
        ));
    }
    let account = req_str(map, "account", is_account_id)?.to_owned();
    let seq = req_u64(map, "seq", 1)?;
    let (hash, _) = req_bin_exact::<32>(map, "hash")?;
    Ok(ListCheckpoint { account, seq, hash })
}

// ---------------------------------------------------------------------------
// DeviceEntry & DeviceList (§11.2)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CutoffKey {
    pub key: String,
    pub commit: String,
    pub from_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CutoffItem {
    pub thread: String,
    pub epoch: u64,
    pub seq: u64,
    pub hash: String,
    pub keys: Vec<CutoffKey>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceOp {
    Add {
        device: String,
        role: DeviceRole,
        sign_b64: String,
        sign: [u8; 32],
        box_b64: String,
        box_pub: [u8; 32],
        proof: String,
        root: Option<[u8; 32]>,
        rbox: Option<[u8; 32]>,
        recovery_generation: Option<u64>,
    },
    Revoke {
        device: String,
        cutoff: Vec<CutoffItem>,
    },
    Key {
        key: String,
        commit: String,
        recovery_generation: Option<u64>,
    },
    KeyActive {
        key: String,
        recovery_generation: Option<u64>,
    },
    RecoveryRotate {
        generation: u64,
        root: [u8; 32],
        rbox: [u8; 32],
        history: String,
        old_proof: [u8; 64],
        new_proof: [u8; 64],
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceEntry {
    pub account: String,
    pub seq: u64,
    pub prev: [u8; 32],
    pub author: String,
    pub at: u64,
    pub sig: [u8; 64],
    pub op: DeviceOp,
}

impl DeviceEntry {
    pub fn recovery_generation(&self) -> Option<u64> {
        match &self.op {
            DeviceOp::Add {
                recovery_generation,
                ..
            }
            | DeviceOp::Key {
                recovery_generation,
                ..
            }
            | DeviceOp::KeyActive {
                recovery_generation,
                ..
            } => *recovery_generation,
            DeviceOp::Revoke { .. } | DeviceOp::RecoveryRotate { .. } => None,
        }
    }
}

/// Computes `sha256(JCS(entry))` including `sig` — the `prev` hash for the following entry.
pub fn entry_hash(entry: &Value) -> Result<[u8; 32], IdentityError> {
    let bytes = canonical_bytes(entry)?;
    Ok(sha256_parts(&[&bytes]))
}

fn parse_cutoff(value: &Value) -> Result<Vec<CutoffItem>, IdentityError> {
    let items = value.as_array().ok_or_else(|| {
        IdentityError::invalid(format!(
            "cutoff must be an array of at most {MAX_CUTOFF} items"
        ))
    })?;
    if items.len() > MAX_CUTOFF {
        return Err(IdentityError::invalid(format!(
            "cutoff must be an array of at most {MAX_CUTOFF} items"
        )));
    }
    let mut out = Vec::with_capacity(items.len());
    let mut last_thread = String::new();
    for item in items {
        let o = exact_fields(
            item,
            &["thread", "epoch", "seq", "hash", "keys"],
            "cutoff item",
        )?;
        let raw_keys = o
            .get("keys")
            .and_then(Value::as_array)
            .filter(|k| !k.is_empty() && k.len() <= MAX_CUTOFF_KEYS)
            .ok_or_else(|| {
                IdentityError::invalid(format!(
                    "cutoff keys must list 1..{MAX_CUTOFF_KEYS} keys"
                ))
            })?;
        let mut keys = Vec::with_capacity(raw_keys.len());
        let mut last_key_num: u64 = 0;
        for raw_key in raw_keys {
            let ko = exact_fields(raw_key, &["key", "commit", "fromEpoch"], "cutoff key")?;
            let key = req_str(ko, "key", is_key_id)?.to_owned();
            let (commit, _) = req_bin_exact::<32>(ko, "commit")?;
            let from_epoch = req_u64(ko, "fromEpoch", 0)?;
            let num = key_number(&key).ok_or_else(|| IdentityError::invalid("invalid key id"))?;
            if num <= last_key_num {
                return Err(IdentityError::invalid(
                    "cutoff keys must be unique and sorted by key number",
                ));
            }
            last_key_num = num;
            keys.push(CutoffKey {
                key,
                commit,
                from_epoch,
            });
        }
        let thread = req_str(o, "thread", is_wire_id)?.to_owned();
        let epoch = req_u64(o, "epoch", 0)?;
        let seq = req_u64(o, "seq", 1)?;
        let (hash, _) = req_bin_exact::<32>(o, "hash")?;
        if !last_thread.is_empty() && thread <= last_thread {
            return Err(IdentityError::invalid(
                "cutoff threads must be unique and sorted",
            ));
        }
        last_thread = thread.clone();
        out.push(CutoffItem {
            thread,
            epoch,
            seq,
            hash,
            keys,
        });
    }
    Ok(out)
}

/// Structural validation of one device-list entry (closed field set, widths, IDs).
pub fn parse_device_entry(value: &Value) -> Result<DeviceEntry, IdentityError> {
    let map = value
        .as_object()
        .ok_or_else(|| IdentityError::invalid("device entry must be an object"))?;
    let op_str = map
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| IdentityError::invalid("invalid device list operation"))?;
    let genesis = op_str == "add" && map.get("seq").and_then(Value::as_u64) == Some(1);
    let author_is_account = map
        .get("author")
        .and_then(Value::as_str)
        .is_some_and(is_account_id);
    let rotated_root = !genesis
        && author_is_account
        && map.contains_key("recoveryGeneration")
        && matches!(op_str, "add" | "key" | "key_active");

    let mut allowed: Vec<&str> = vec!["v", "t", "account", "seq", "prev", "op", "author", "at", "sig"];
    match op_str {
        "add" => {
            allowed.extend_from_slice(&["device", "role", "sign", "box", "proof"]);
            if genesis {
                allowed.extend_from_slice(&["root", "rbox"]);
            }
        }
        "revoke" => allowed.extend_from_slice(&["device", "cutoff"]),
        "key" => allowed.extend_from_slice(&["key", "commit"]),
        "key_active" => allowed.push("key"),
        "recovery_rotate" => {
            allowed.extend_from_slice(&[
                "generation",
                "kdf",
                "root",
                "rbox",
                "history",
                "oldProof",
                "newProof",
            ]);
        }
        _ => return Err(IdentityError::invalid("invalid device list operation")),
    }
    if rotated_root {
        allowed.push("recoveryGeneration");
    }

    let o = closed_object(value, "dev", &allowed)?;
    let account = req_str(o, "account", is_account_id)?.to_owned();
    let seq = req_u64(o, "seq", 1)?;
    let (_, prev) = req_bin_exact::<32>(o, "prev")?;
    let author = req_str(o, "author", |s| is_device_id(s) || is_account_id(s))?.to_owned();
    let at = req_u64(o, "at", 0)?;
    let (_, sig) = req_bin_exact::<64>(o, "sig")?;

    if op_str == "recovery_rotate" {
        if o.get("kdf").and_then(Value::as_str) != Some("B1") {
            return Err(IdentityError::new(
                "recovery_upgrade_required",
                "unsupported recovery KDF",
            ));
        }
        let generation = req_u64(o, "generation", 1)?;
        if !is_recovery_generation(generation) {
            return Err(IdentityError::invalid("invalid recovery generation"));
        }
        let history_str = o
            .get("history")
            .and_then(Value::as_str)
            .filter(|s| s.len() == 150)
            .ok_or_else(|| IdentityError::invalid("invalid recovery history length"))?;
        let _ = from_b64u_fixed::<112>(history_str)
            .map_err(|_| IdentityError::invalid("invalid recovery history encoding"))?;
        let (_, root) = req_bin_exact::<32>(o, "root")?;
        let (_, rbox) = req_bin_exact::<32>(o, "rbox")?;
        let (_, old_proof) = req_bin_exact::<64>(o, "oldProof")?;
        let (_, new_proof) = req_bin_exact::<64>(o, "newProof")?;
        return Ok(DeviceEntry {
            account,
            seq,
            prev,
            author,
            at,
            sig,
            op: DeviceOp::RecoveryRotate {
                generation,
                root,
                rbox,
                history: history_str.to_owned(),
                old_proof,
                new_proof,
            },
        });
    }

    let recovery_generation = if rotated_root {
        let gen = req_u64(o, "recoveryGeneration", 1)?;
        if !is_recovery_generation(gen) {
            return Err(IdentityError::invalid("invalid recovery author generation"));
        }
        Some(gen)
    } else {
        None
    };

    let op = match op_str {
        "key" => {
            let key = req_str(o, "key", is_key_id)?.to_owned();
            let (commit, _) = req_bin_exact::<32>(o, "commit")?;
            DeviceOp::Key {
                key,
                commit,
                recovery_generation,
            }
        }
        "key_active" => {
            let key = req_str(o, "key", is_key_id)?.to_owned();
            DeviceOp::KeyActive {
                key,
                recovery_generation,
            }
        }
        "revoke" => {
            let device = req_str(o, "device", is_device_id)?.to_owned();
            let cutoff = parse_cutoff(&o["cutoff"])?;
            DeviceOp::Revoke { device, cutoff }
        }
        "add" => {
            let device = req_str(o, "device", is_device_id)?.to_owned();
            let role = match o.get("role").and_then(Value::as_str) {
                Some("client") => DeviceRole::Client,
                Some("machine") => DeviceRole::Machine,
                _ => return Err(IdentityError::invalid("role must be client or machine")),
            };
            let (sign_b64, sign) = req_bin_exact::<32>(o, "sign")?;
            let (box_b64, box_pub) = req_bin_exact::<32>(o, "box")?;
            let (proof, _) = req_bin_exact::<64>(o, "proof")?;
            if device_id_of(&sign) != device {
                return Err(IdentityError::invalid(
                    "device id does not match its signing key",
                ));
            }
            let (root, rbox) = if genesis {
                let (_, root_bytes) = req_bin_exact::<32>(o, "root")?;
                let (_, rbox_bytes) = req_bin_exact::<32>(o, "rbox")?;
                if account_id_of(&root_bytes) != account {
                    return Err(IdentityError::new(
                        "bad_genesis",
                        "account id does not match the root key",
                    ));
                }
                (Some(root_bytes), Some(rbox_bytes))
            } else {
                (None, None)
            };
            DeviceOp::Add {
                device,
                role,
                sign_b64,
                sign,
                box_b64,
                box_pub,
                proof,
                root,
                rbox,
                recovery_generation,
            }
        }
        _ => unreachable!(),
    };

    Ok(DeviceEntry {
        account,
        seq,
        prev,
        author,
        at,
        sig,
        op,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceInfo {
    pub device: String,
    pub role: DeviceRole,
    pub sign: [u8; 32],
    pub box_pub: [u8; 32],
    pub added_seq: u64,
    pub added_by: String,
    pub revoked_seq: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RecoveryKeyGen {
    seq: u64,
    root: [u8; 32],
    rbox: [u8; 32],
}

/// Verified, hash-chained device list for one Bosun account (§11.2).
#[derive(Debug, Clone)]
pub struct DeviceList {
    account: String,
    entries: Vec<Value>,
    hashes: Vec<[u8; 32]>,
    devices: BTreeMap<String, DeviceInfo>,
    account_key_commits: HashMap<String, String>,
    latest_account_key: Option<(String, u64)>,
    account_key_activation: Option<(String, u64)>,
    last_revoke_seq: u64,
    cutoffs: HashMap<String, HashMap<String, CutoffItem>>,
    recovery_keys: Vec<RecoveryKeyGen>,
    forked_by: Option<ListCheckpoint>,
}

impl DeviceList {
    pub fn new(account: &str) -> Result<Self, IdentityError> {
        if !is_account_id(account) {
            return Err(IdentityError::invalid("not an account id"));
        }
        Ok(Self {
            account: account.to_owned(),
            entries: Vec::new(),
            hashes: Vec::new(),
            devices: BTreeMap::new(),
            account_key_commits: HashMap::new(),
            latest_account_key: None,
            account_key_activation: None,
            last_revoke_seq: 0,
            cutoffs: HashMap::new(),
            recovery_keys: Vec::new(),
            forked_by: None,
        })
    }

    pub fn account(&self) -> &str {
        &self.account
    }

    pub fn head(&self) -> Option<(u64, [u8; 32])> {
        let seq = self.hashes.len() as u64;
        if seq == 0 {
            None
        } else {
            Some((seq, self.hashes[(seq - 1) as usize]))
        }
    }

    pub fn hash_at(&self, seq: u64) -> Option<&[u8; 32]> {
        if seq == 0 {
            return None;
        }
        self.hashes.get((seq - 1) as usize)
    }

    pub fn checkpoint(&self) -> Result<ListCheckpoint, IdentityError> {
        let Some((seq, hash)) = self.head() else {
            return Err(IdentityError::new(
                "bad_genesis",
                "the list has no genesis entry yet",
            ));
        };
        Ok(ListCheckpoint {
            account: self.account.clone(),
            seq,
            hash: b64u(&hash),
        })
    }

    pub fn entries(&self) -> &[Value] {
        &self.entries
    }

    pub fn get(&self, device: &str) -> Option<&DeviceInfo> {
        self.devices.get(device)
    }

    pub(crate) fn has_removed_client(&self) -> bool {
        self.devices.values().any(|d| d.role == DeviceRole::Client && d.revoked_seq.is_some())
    }

    pub fn is_active(&self, device: &str) -> bool {
        self.devices
            .get(device)
            .is_some_and(|d| d.revoked_seq.is_none())
    }

    pub fn require_known(
        &self,
        device: &str,
        role: Option<DeviceRole>,
    ) -> Result<&DeviceInfo, IdentityError> {
        let d = self.devices.get(device).ok_or_else(|| {
            IdentityError::new("unknown_device", format!("{device} is not in the device list"))
        })?;
        if let Some(expected_role) = role {
            if d.role != expected_role {
                let code = match expected_role {
                    DeviceRole::Client => "not_client",
                    DeviceRole::Machine => "not_machine",
                };
                return Err(IdentityError::new(
                    code,
                    format!("{device} is not a {expected_role:?}"),
                ));
            }
        }
        Ok(d)
    }

    pub fn require_active(
        &self,
        device: &str,
        role: Option<DeviceRole>,
    ) -> Result<&DeviceInfo, IdentityError> {
        let d = self.require_known(device, role)?;
        if d.revoked_seq.is_some() {
            return Err(IdentityError::new(
                "revoked_device",
                format!("{device} was revoked"),
            ));
        }
        Ok(d)
    }

    pub fn cutoff(&self, device: &str, thread: &str) -> Option<&CutoffItem> {
        self.cutoffs.get(device).and_then(|m| m.get(thread))
    }

    pub fn account_key_commit(&self, key: &str) -> Option<&str> {
        self.account_key_commits.get(key).map(String::as_str)
    }

    pub fn current_account_key(&self) -> Option<&str> {
        self.latest_account_key.as_ref().map(|(k, _)| k.as_str())
    }

    pub fn active_account_key(&self) -> Option<&str> {
        self.account_key_activation
            .as_ref()
            .map(|(k, _)| k.as_str())
    }

    pub fn account_key_publication_suspended(&self) -> bool {
        let act_seq = self.account_key_activation.as_ref().map_or(0, |(_, s)| *s);
        self.last_revoke_seq > act_seq
    }

    pub fn account_key_for_publication(&self, allow_legacy: bool) -> Option<&str> {
        if self.account_key_publication_suspended() {
            return None;
        }
        self.active_account_key()
            .or(if allow_legacy { self.current_account_key() } else { None })
    }

    pub fn active_devices(&self, role: Option<DeviceRole>) -> Vec<&DeviceInfo> {
        let mut out: Vec<&DeviceInfo> = self
            .devices
            .values()
            .filter(|d| d.revoked_seq.is_none() && role.is_none_or(|r| d.role == r))
            .collect();
        out.sort_by_key(|d| d.added_seq);
        out
    }

    pub fn recovery_generation(&self) -> u64 {
        self.recovery_keys.len().saturating_sub(1) as u64
    }

    pub fn recovery_generation_at(&self, seq: u64) -> Option<u64> {
        self.hash_at(seq)?;
        self.recovery_keys
            .iter()
            .rposition(|k| k.seq <= seq)
            .map(|idx| idx as u64)
    }

    pub fn account_rbox(&self) -> Option<[u8; 32]> {
        self.recovery_keys.last().map(|k| k.rbox)
    }

    pub fn account_root(&self) -> Option<[u8; 32]> {
        self.recovery_keys.last().map(|k| k.root)
    }

    pub fn frozen(&self) -> bool {
        self.forked_by.is_some()
    }

    pub fn require_open(&self) -> Result<(), IdentityError> {
        if self.forked_by.is_some() {
            return Err(IdentityError::new(
                "fork",
                "sensitive operations are paused: a device list fork was detected",
            ));
        }
        Ok(())
    }

    pub fn check_trusted(&self, trusted: &ListCheckpoint) -> Result<(), IdentityError> {
        if trusted.account != self.account {
            return Err(IdentityError::new(
                "wrong_account",
                "checkpoint belongs to another account",
            ));
        }
        let hash = from_b64u_fixed::<32>(&trusted.hash)?;
        if (self.hashes.len() as u64) < trusted.seq {
            return Err(IdentityError::new(
                "rollback",
                format!(
                    "device list has {} entries, {} were verified before",
                    self.hashes.len(),
                    trusted.seq
                ),
            ));
        }
        if trusted.seq > 0 && self.hashes[(trusted.seq - 1) as usize] != hash {
            return Err(IdentityError::new(
                "fork",
                format!("device list entry {} differs from the verified one", trusted.seq),
            ));
        }
        Ok(())
    }

    /// Read-only checkpoint verification (returns `ListBehind` or `fork` without mutating freeze state).
    pub fn verify_checkpoint(&self, ckpt: &ListCheckpoint) -> Result<(), IdentityError> {
        self.require_open()?;
        if ckpt.account != self.account {
            return Err(IdentityError::new(
                "wrong_account",
                "checkpoint of another account",
            ));
        }
        let Some(ours) = self.hash_at(ckpt.seq) else {
            return Err(IdentityError::ListBehind(ckpt.clone()));
        };
        let theirs = from_b64u_fixed::<32>(&ckpt.hash)?;
        if ours != &theirs {
            return Err(IdentityError::new(
                "fork",
                format!(
                    "device list entry {} differs between this device and a peer",
                    ckpt.seq
                ),
            ));
        }
        Ok(())
    }

    /// Accepts a peer's checkpoint and freezes the list on fork evidence (§11.2).
    pub fn accept_checkpoint(&mut self, ckpt: &ListCheckpoint) -> Result<(), IdentityError> {
        match self.verify_checkpoint(ckpt) {
            Ok(()) => Ok(()),
            Err(err) if err.code() == "fork" => {
                self.forked_by = Some(ckpt.clone());
                Err(err)
            }
            Err(err) => Err(err),
        }
    }

    /// Verifies and appends a raw JSON device-list entry.
    pub fn append(&mut self, raw: &Value) -> Result<(), IdentityError> {
        let entry = parse_device_entry(raw)?;
        if entry.account != self.account {
            return Err(IdentityError::new(
                "wrong_account",
                format!("entry belongs to {}", entry.account),
            ));
        }
        let expected_seq = self.hashes.len() as u64 + 1;
        if entry.seq != expected_seq {
            return Err(IdentityError::new(
                "seq_conflict",
                format!(
                    "expected device list seq {expected_seq}, got {}",
                    entry.seq
                ),
            ));
        }
        let expected_prev = if expected_seq == 1 {
            genesis_hash()
        } else {
            self.hashes[(expected_seq - 2) as usize]
        };
        if entry.prev != expected_prev {
            return Err(IdentityError::new(
                "prev_mismatch",
                "device list entry does not chain to the previous one",
            ));
        }

        let genesis = entry.seq == 1;
        if genesis {
            match &entry.op {
                DeviceOp::Add {
                    role: DeviceRole::Client,
                    ..
                } if entry.author == self.account => {}
                _ => {
                    return Err(IdentityError::new(
                        "bad_genesis",
                        "entry 1 must be the account root adding a client",
                    ));
                }
            }
        }

        // Author authority check.
        let author_key: [u8; 32] = if is_account_id(&entry.author) {
            if entry.author != self.account {
                return Err(IdentityError::new(
                    "unknown_author",
                    "entry signed by another account",
                ));
            }
            let current_gen = self.recovery_generation();
            if matches!(entry.op, DeviceOp::RecoveryRotate { .. })
                || (current_gen > 0 && matches!(entry.op, DeviceOp::Revoke { .. }))
            {
                return Err(IdentityError::new(
                    "not_client",
                    "only active clients may sign this device list operation",
                ));
            }
            let gen = entry.recovery_generation();
            if current_gen > 0 && gen != Some(current_gen) {
                return Err(IdentityError::new(
                    "stale_recovery_generation",
                    "the root entry belongs to a stale recovery generation",
                ));
            }
            if current_gen == 0 && gen.is_some() {
                return Err(IdentityError::invalid(
                    "legacy entries omit recovery generation",
                ));
            }
            if genesis {
                match &entry.op {
                    DeviceOp::Add { root: Some(r), .. } => *r,
                    _ => unreachable!(),
                }
            } else {
                self.recovery_keys
                    .last()
                    .ok_or_else(|| IdentityError::new("bad_genesis", "missing genesis keys"))?
                    .root
            }
        } else {
            let author = self.devices.get(&entry.author).ok_or_else(|| {
                IdentityError::new(
                    "unknown_author",
                    format!("{} is not in the device list", entry.author),
                )
            })?;
            if author.revoked_seq.is_some() {
                return Err(IdentityError::new(
                    "revoked_author",
                    format!("{} was revoked", entry.author),
                ));
            }
            if author.role != DeviceRole::Client {
                return Err(IdentityError::new(
                    "not_client",
                    "only clients (or the account root) may change the device list",
                ));
            }
            author.sign
        };

        let unsigned = without_keys(raw, &["sig"])?;
        if !verify_obj(&author_key, &unsigned, &entry.sig, None)? {
            return Err(IdentityError::new(
                "bad_signature",
                "device list entry signature does not verify",
            ));
        }

        // Apply op-specific rules.
        match entry.op {
            DeviceOp::Add {
                device,
                role,
                sign_b64,
                sign,
                box_b64,
                box_pub,
                proof,
                root,
                rbox,
                ..
            } => {
                if self.devices.contains_key(&device) {
                    return Err(IdentityError::new(
                        "duplicate_device",
                        format!("{device} is already in the list (revoked ids cannot return)"),
                    ));
                }
                let jr = JoinRequest {
                    device: device.clone(),
                    role,
                    sign: sign_b64,
                    box_key: box_b64,
                    proof,
                };
                verify_join_request(&self.account, &jr)?;
                if genesis {
                    self.recovery_keys.push(RecoveryKeyGen {
                        seq: entry.seq,
                        root: root.expect("genesis root checked"),
                        rbox: rbox.expect("genesis rbox checked"),
                    });
                }
                self.devices.insert(
                    device.clone(),
                    DeviceInfo {
                        device,
                        role,
                        sign,
                        box_pub,
                        added_seq: entry.seq,
                        added_by: entry.author,
                        revoked_seq: None,
                    },
                );
            }
            DeviceOp::Revoke { device, cutoff } => {
                let target = self.devices.get_mut(&device).ok_or_else(|| {
                    IdentityError::new(
                        "unknown_device",
                        format!("{device} is not in the device list"),
                    )
                })?;
                if target.revoked_seq.is_some() {
                    return Err(IdentityError::new(
                        "revoked_device",
                        format!("{device} is already revoked"),
                    ));
                }
                if target.role != DeviceRole::Machine && !cutoff.is_empty() {
                    return Err(IdentityError::invalid(
                        "only a machine's revocation carries a cutoff",
                    ));
                }
                target.revoked_seq = Some(entry.seq);
                let map: HashMap<String, CutoffItem> =
                    cutoff.into_iter().map(|c| (c.thread.clone(), c)).collect();
                self.cutoffs.insert(device, map);
                self.last_revoke_seq = entry.seq;
            }
            DeviceOp::Key { key, commit, .. } => {
                if self.account_key_commits.contains_key(&key) {
                    return Err(IdentityError::new(
                        "key_conflict",
                        format!("account key {key} is already committed"),
                    ));
                }
                let newest = self
                    .latest_account_key
                    .as_ref()
                    .and_then(|(k, _)| key_number(k))
                    .unwrap_or(0);
                if key_number(&key) != Some(newest + 1) {
                    return Err(IdentityError::invalid(format!(
                        "the next account key is k{}",
                        newest + 1
                    )));
                }
                self.account_key_commits.insert(key.clone(), commit);
                self.latest_account_key = Some((key, entry.seq));
            }
            DeviceOp::KeyActive { key, .. } => {
                if !self.account_key_commits.contains_key(&key) {
                    return Err(IdentityError::new(
                        "unknown_key",
                        "account key has no commitment",
                    ));
                }
                let latest_matches = self
                    .latest_account_key
                    .as_ref()
                    .is_some_and(|(k, seq)| k == &key && *seq >= self.last_revoke_seq);
                if !latest_matches {
                    return Err(IdentityError::new(
                        "superseded",
                        "account key was superseded before activation",
                    ));
                }
                if self
                    .account_key_activation
                    .as_ref()
                    .is_some_and(|(k, _)| k == &key)
                {
                    return Err(IdentityError::new(
                        "key_conflict",
                        "account key was already activated",
                    ));
                }
                self.account_key_activation = Some((key, entry.seq));
            }
            DeviceOp::RecoveryRotate {
                generation,
                root,
                rbox,
                old_proof,
                new_proof,
                ..
            } => {
                let current_gen = self.recovery_generation();
                if current_gen >= MAX_RECOVERY_GENERATION {
                    return Err(IdentityError::new(
                        "rotation_limit",
                        "the recovery rotation limit was reached",
                    ));
                }
                if generation != current_gen + 1 {
                    return Err(IdentityError::new(
                        "stale_recovery_generation",
                        "rotation must advance one recovery generation",
                    ));
                }
                if !valid_recovery_box_key(&rbox)
                    || self
                        .recovery_keys
                        .iter()
                        .any(|known| known.root == root || known.rbox == rbox)
                {
                    return Err(IdentityError::invalid(
                        "invalid or previously used recovery key",
                    ));
                }
                let prev_root = self.recovery_keys[current_gen as usize].root;
                let fields = without_keys(raw, &["sig", "oldProof", "newProof"])?;
                let prev_stmt = json!(["bosun.recovery.rotate.v1", "previous", &fields]);
                let new_stmt = json!(["bosun.recovery.rotate.v1", "replacement", &fields]);
                if !verify_obj(&prev_root, &prev_stmt, &old_proof, None)?
                    || !verify_obj(&root, &new_stmt, &new_proof, None)?
                {
                    return Err(IdentityError::new(
                        "bad_proof",
                        "recovery root proofs do not verify",
                    ));
                }
                self.recovery_keys.push(RecoveryKeyGen {
                    seq: entry.seq,
                    root,
                    rbox,
                });
            }
        }

        let hash = entry_hash(raw)?;
        self.entries.push(raw.clone());
        self.hashes.push(hash);
        Ok(())
    }
}

// ---- Device list entry builders ----

pub fn build_genesis_entry(
    account: &AccountKeys,
    first: &JoinRequest,
    at: u64,
) -> Result<Value, IdentityError> {
    if first.role != DeviceRole::Client || account.recovery_version.is_some() {
        return Err(IdentityError::new(
            "bad_genesis",
            "genesis needs a client and generation-zero keys",
        ));
    }
    let unsigned = json!({
        "v": PROTOCOL_VERSION,
        "t": "dev",
        "account": account.account,
        "seq": 1u64,
        "prev": b64u(&genesis_hash()),
        "op": "add",
        "device": first.device,
        "role": first.role,
        "sign": first.sign,
        "box": first.box_key,
        "proof": first.proof,
        "root": b64u(&account.root_public),
        "rbox": b64u(&account.rbox_public),
        "author": account.account,
        "at": at,
    });
    let sig = sign_obj(&account.root_seed, &unsigned, None)?;
    let mut obj = unsigned.as_object().unwrap().clone();
    obj.insert("sig".to_owned(), Value::String(sig));
    Ok(Value::Object(obj))
}

fn next_entry_base(
    list: &DeviceList,
    signer_id: &str,
    at: u64,
) -> Result<(u64, String, Option<u64>), IdentityError> {
    let Some((head_seq, head_hash)) = list.head() else {
        return Err(IdentityError::new(
            "bad_genesis",
            "the list has no genesis entry yet",
        ));
    };
    let _ = at;
    let gen = if signer_id == list.account() && list.recovery_generation() > 0 {
        Some(list.recovery_generation())
    } else {
        None
    };
    Ok((head_seq + 1, b64u(&head_hash), gen))
}

pub fn build_add_entry(
    list: &DeviceList,
    signer_id: &str,
    signer_seed: &[u8; 32],
    req: &JoinRequest,
    at: u64,
) -> Result<Value, IdentityError> {
    let (seq, prev, gen) = next_entry_base(list, signer_id, at)?;
    let mut obj = serde_json::to_value(json!({
        "v": PROTOCOL_VERSION,
        "t": "dev",
        "account": list.account(),
        "seq": seq,
        "prev": prev,
        "op": "add",
        "device": req.device,
        "role": req.role,
        "sign": req.sign,
        "box": req.box_key,
        "proof": req.proof,
        "author": signer_id,
        "at": at,
    }))?;
    if let Some(g) = gen {
        obj.as_object_mut()
            .unwrap()
            .insert("recoveryGeneration".to_owned(), json!(g));
    }
    let sig = sign_obj(signer_seed, &obj, None)?;
    obj.as_object_mut()
        .unwrap()
        .insert("sig".to_owned(), Value::String(sig));
    Ok(obj)
}

pub fn build_revoke_entry(
    list: &DeviceList,
    signer_id: &str,
    signer_seed: &[u8; 32],
    device: &str,
    at: u64,
    mut cutoff: Vec<CutoffItem>,
) -> Result<Value, IdentityError> {
    let (seq, prev, _) = next_entry_base(list, signer_id, at)?;
    cutoff.sort_by(|a, b| a.thread.cmp(&b.thread));
    let mut obj = json!({
        "v": PROTOCOL_VERSION,
        "t": "dev",
        "account": list.account(),
        "seq": seq,
        "prev": prev,
        "op": "revoke",
        "device": device,
        "cutoff": cutoff,
        "author": signer_id,
        "at": at,
    });
    let sig = sign_obj(signer_seed, &obj, None)?;
    obj.as_object_mut()
        .unwrap()
        .insert("sig".to_owned(), Value::String(sig));
    Ok(obj)
}

pub fn build_key_entry(
    list: &DeviceList,
    signer_id: &str,
    signer_seed: &[u8; 32],
    key: &str,
    commit: &str,
    at: u64,
) -> Result<Value, IdentityError> {
    let (seq, prev, gen) = next_entry_base(list, signer_id, at)?;
    let mut obj = json!({
        "v": PROTOCOL_VERSION,
        "t": "dev",
        "account": list.account(),
        "seq": seq,
        "prev": prev,
        "op": "key",
        "key": key,
        "commit": commit,
        "author": signer_id,
        "at": at,
    });
    if let Some(g) = gen {
        obj.as_object_mut()
            .unwrap()
            .insert("recoveryGeneration".to_owned(), json!(g));
    }
    let sig = sign_obj(signer_seed, &obj, None)?;
    obj.as_object_mut()
        .unwrap()
        .insert("sig".to_owned(), Value::String(sig));
    Ok(obj)
}

pub fn build_key_active_entry(
    list: &DeviceList,
    signer_id: &str,
    signer_seed: &[u8; 32],
    key: &str,
    at: u64,
) -> Result<Value, IdentityError> {
    list.require_open()?;
    let (seq, prev, gen) = next_entry_base(list, signer_id, at)?;
    let mut obj = json!({
        "v": PROTOCOL_VERSION,
        "t": "dev",
        "account": list.account(),
        "seq": seq,
        "prev": prev,
        "op": "key_active",
        "key": key,
        "author": signer_id,
        "at": at,
    });
    if let Some(g) = gen {
        obj.as_object_mut()
            .unwrap()
            .insert("recoveryGeneration".to_owned(), json!(g));
    }
    let sig = sign_obj(signer_seed, &obj, None)?;
    obj.as_object_mut()
        .unwrap()
        .insert("sig".to_owned(), Value::String(sig));
    Ok(obj)
}

// ---------------------------------------------------------------------------
// Key Commitments & Grants (§11.3–§11.4)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadDescriptor {
    pub account: String,
    pub writer: String,
    pub nonce: String,
    pub thread: String,
}

impl ThreadDescriptor {
    pub fn new(account: &str, writer: &str) -> Result<Self, IdentityError> {
        let nonce = b64u(&random_bytes::<16>());
        let thread = thread_id_of(account, writer, &nonce)?;
        Ok(Self {
            account: account.to_owned(),
            writer: writer.to_owned(),
            nonce,
            thread,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadKeyAuthority {
    pub writer: String,
    pub tnonce: String,
    pub ksig: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedKey {
    pub account: String,
    pub scope: String,
    pub key: String,
    pub secret: [u8; 32],
    pub from_epoch: u64,
    pub commit: String,
    pub authority: Option<ThreadKeyAuthority>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedGrant {
    pub v: u8,
    pub t: String,
    pub account: String,
    pub scope: String,
    pub key: String,
    pub from_epoch: u64,
    pub commit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub writer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tnonce: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ksig: Option<String>,
    pub to: String,
    pub author: String,
    pub ct: String,
    pub sig: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_generation: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenedGrant {
    pub account: String,
    pub scope: String,
    pub key: String,
    pub secret: [u8; 32],
    pub from_epoch: u64,
    pub commit: String,
    pub authority: Option<ThreadKeyAuthority>,
    pub sealer: String,
    pub checkpoint: ListCheckpoint,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyCommitmentStatement<'a> {
    v: u8,
    t: &'static str,
    account: &'a str,
    scope: &'a str,
    key: &'a str,
    from_epoch: u64,
    commit: &'a str,
    writer: &'a str,
    nonce: &'a str,
}

/// The thread's writer commits to a thread key (`k1`, or a rotated key at `from_epoch`).
pub fn commit_thread_key(
    account: &str,
    thread: &str,
    tnonce: &str,
    key: &str,
    secret: [u8; 32],
    from_epoch: u64,
    writer: &DeviceIdentity,
) -> Result<CommittedKey, IdentityError> {
    if !is_account_id(account) {
        return Err(IdentityError::invalid("invalid account id"));
    }
    if !is_key_id(key) {
        return Err(IdentityError::invalid("invalid key id"));
    }
    let _ = from_b64u_fixed::<16>(tnonce)?;
    if thread_id_of(account, &writer.device, tnonce)? != thread {
        return Err(IdentityError::new(
            "bad_thread_id",
            "descriptor does not match the key's thread",
        ));
    }
    let commit = key_commit(&secret);
    let statement = KeyCommitmentStatement {
        v: PROTOCOL_VERSION,
        t: "key",
        account,
        scope: thread,
        key,
        from_epoch,
        commit: &commit,
        writer: &writer.device,
        nonce: tnonce,
    };
    let ksig = sign_obj(&writer.sign_seed, &statement, None)?;
    Ok(CommittedKey {
        account: account.to_owned(),
        scope: thread.to_owned(),
        key: key.to_owned(),
        secret,
        from_epoch,
        commit,
        authority: Some(ThreadKeyAuthority {
            writer: writer.device.clone(),
            tnonce: tnonce.to_owned(),
            ksig,
        }),
    })
}

/// Wraps an account key secret with its public commitment.
pub fn committed_account_key(account: &str, key: &str, secret: [u8; 32]) -> Result<CommittedKey, IdentityError> {
    if !is_account_id(account) || !is_key_id(key) {
        return Err(IdentityError::invalid("invalid account key parameters"));
    }
    Ok(CommittedKey {
        account: account.to_owned(),
        scope: account.to_owned(),
        key: key.to_owned(),
        secret,
        from_epoch: 0,
        commit: key_commit(&secret),
        authority: None,
    })
}

pub fn parse_grant(raw: &Value) -> Result<ParsedGrant, IdentityError> {
    let map = raw
        .as_object()
        .ok_or_else(|| IdentityError::invalid("grant must be an object"))?;
    let account_scope = map
        .get("scope")
        .and_then(Value::as_str)
        .is_some_and(is_account_id);
    let versioned_escrow = map
        .get("to")
        .and_then(Value::as_str)
        .is_some_and(is_account_id)
        && map.contains_key("recoveryGeneration");

    let mut allowed = vec![
        "v", "t", "account", "scope", "key", "fromEpoch", "commit", "to", "author", "ct", "sig",
    ];
    if !account_scope {
        allowed.extend_from_slice(&["writer", "tnonce", "ksig"]);
    }
    if versioned_escrow {
        allowed.push("recoveryGeneration");
    }

    let o = closed_object(raw, "grant", &allowed)?;
    let account = req_str(o, "account", is_account_id)?.to_owned();
    let scope = req_str(o, "scope", is_wire_id)?.to_owned();
    let key = req_str(o, "key", is_key_id)?.to_owned();
    let from_epoch = req_u64(o, "fromEpoch", 0)?;
    let (commit, _) = req_bin_exact::<32>(o, "commit")?;
    let to = req_str(o, "to", |s| is_device_id(s) || is_account_id(s))?.to_owned();
    let author = req_str(o, "author", is_device_id)?.to_owned();
    let (ct, _) = req_bin_range(o, "ct", 48, MAX_CT_BYTES)?;
    let (sig, _) = req_bin_exact::<64>(o, "sig")?;

    let recovery_generation = if versioned_escrow {
        let gen = req_u64(o, "recoveryGeneration", 1)?;
        if !is_recovery_generation(gen) {
            return Err(IdentityError::invalid("invalid escrow recovery generation"));
        }
        Some(gen)
    } else {
        None
    };

    let (writer, tnonce, ksig) = if !account_scope {
        let w = req_str(o, "writer", is_device_id)?.to_owned();
        let (tn, _) = req_bin_exact::<16>(o, "tnonce")?;
        let (ks, _) = req_bin_exact::<64>(o, "ksig")?;
        (Some(w), Some(tn), Some(ks))
    } else {
        (None, None, None)
    };

    Ok(ParsedGrant {
        v: PROTOCOL_VERSION,
        t: "grant".to_owned(),
        account,
        scope,
        key,
        from_epoch,
        commit,
        writer,
        tnonce,
        ksig,
        to,
        author,
        ct,
        sig,
        recovery_generation,
    })
}

fn verify_key_authority(list: &DeviceList, g: &ParsedGrant) -> Result<(), IdentityError> {
    if g.account != list.account() {
        return Err(IdentityError::new("wrong_account", "key of another account"));
    }
    if is_account_id(&g.scope) {
        if g.scope != list.account() {
            return Err(IdentityError::new(
                "wrong_account",
                "key for another account",
            ));
        }
        let committed = list.account_key_commit(&g.key).ok_or_else(|| {
            IdentityError::new(
                "unknown_key",
                format!("account key {} is not committed in the device list", g.key),
            )
        })?;
        if committed != g.commit || g.from_epoch != 0 {
            return Err(IdentityError::new(
                "key_conflict",
                format!("account key {} differs from its commitment", g.key),
            ));
        }
        return Ok(());
    }

    let (Some(writer), Some(tnonce), Some(ksig)) = (&g.writer, &g.tnonce, &g.ksig) else {
        return Err(IdentityError::invalid(
            "a thread key needs its writer's commitment",
        ));
    };
    if thread_id_of(&g.account, writer, tnonce)? != g.scope {
        return Err(IdentityError::new(
            "bad_thread_id",
            format!("{writer} is not the writer of {}", g.scope),
        ));
    }
    let writer_info = list.require_known(writer, Some(DeviceRole::Machine))?;
    let ksig_bytes = from_b64u_fixed::<64>(ksig)?;
    let stmt = KeyCommitmentStatement {
        v: PROTOCOL_VERSION,
        t: "key",
        account: &g.account,
        scope: &g.scope,
        key: &g.key,
        from_epoch: g.from_epoch,
        commit: &g.commit,
        writer,
        nonce: tnonce,
    };
    if !verify_obj(&writer_info.sign, &stmt, &ksig_bytes, None)? {
        return Err(IdentityError::new(
            "bad_signature",
            "key commitment signature does not verify",
        ));
    }
    if writer_info.revoked_seq.is_some() {
        let kept = list
            .cutoff(writer, &g.scope)
            .and_then(|c| c.keys.iter().find(|k| k.key == g.key));
        match kept {
            Some(ck) if ck.commit == g.commit && ck.from_epoch == g.from_epoch => {}
            _ => {
                return Err(IdentityError::new(
                    "revoked_device",
                    format!(
                        "{writer} was revoked; {}/{} is not a commitment its revocation kept",
                        g.scope, g.key
                    ),
                ));
            }
        }
    }
    Ok(())
}

/// Verifies a grant envelope's sealer signature and key authority against `list`.
pub fn verify_grant(
    list: &DeviceList,
    raw: &Value,
    active_sealer: bool,
) -> Result<ParsedGrant, IdentityError> {
    let g = parse_grant(raw)?;
    if g.account != list.account() {
        return Err(IdentityError::new(
            "wrong_account",
            "grant of another account",
        ));
    }
    if is_account_id(&g.to) {
        if g.to != list.account() {
            return Err(IdentityError::new(
                "wrong_account",
                "escrow grant for another account",
            ));
        }
        if active_sealer && g.recovery_generation.unwrap_or(0) != list.recovery_generation() {
            return Err(IdentityError::new(
                "stale_recovery_generation",
                "escrow grant generation changed",
            ));
        }
    }
    let sealer = if active_sealer {
        list.require_active(&g.author, None)?
    } else {
        list.require_known(&g.author, None)?
    };
    let header = without_keys(raw, &["ct", "sig"])?;
    let ct_bytes = from_b64u(&g.ct)?;
    let sig_bytes = from_b64u_fixed::<64>(&g.sig)?;
    if !verify_obj(&sealer.sign, &header, &sig_bytes, Some(&ct_bytes))? {
        return Err(IdentityError::new(
            "bad_signature",
            "grant signature does not verify",
        ));
    }
    verify_key_authority(list, &g)?;
    Ok(g)
}

/// Verifies and decrypts a grant addressed to `reader`, checking commitment and checkpoint.
pub fn open_grant(
    raw: &Value,
    list: &DeviceList,
    reader: &DeviceIdentity,
) -> Result<OpenedGrant, IdentityError> {
    let g = verify_grant(list, raw, false)?;
    if g.to != reader.device {
        return Err(IdentityError::new(
            "wrong_recipient",
            format!("grant is addressed to {}", g.to),
        ));
    }
    let ct_bytes = from_b64u(&g.ct)?;
    let plain = open_sealed_box(&reader.box_secret, &ct_bytes)?;
    let body_val: Value = serde_json::from_slice(&plain)
        .map_err(|_| IdentityError::invalid("grant body is not JSON"))?;
    let body = exact_fields(
        &body_val,
        &["account", "scope", "key", "secret", "ckpt"],
        "grant body",
    )?;
    if body.get("account").and_then(Value::as_str) != Some(g.account.as_str())
        || body.get("scope").and_then(Value::as_str) != Some(g.scope.as_str())
        || body.get("key").and_then(Value::as_str) != Some(g.key.as_str())
    {
        return Err(IdentityError::invalid(
            "grant body does not match its header",
        ));
    }
    let secret_str = body
        .get("secret")
        .and_then(Value::as_str)
        .filter(|s| s.len() == 43)
        .ok_or_else(|| IdentityError::invalid("grant secret must be 32 bytes"))?;
    let secret = from_b64u_fixed::<32>(secret_str)
        .map_err(|_| IdentityError::invalid("grant secret must be canonical base64url"))?;
    if key_commit(&secret) != g.commit {
        return Err(IdentityError::new(
            "key_conflict",
            "the sealed key does not match its commitment",
        ));
    }
    let checkpoint = parse_checkpoint(&body["ckpt"])?;
    list.verify_checkpoint(&checkpoint)?;
    let authority = match (g.writer, g.tnonce, g.ksig) {
        (Some(writer), Some(tnonce), Some(ksig)) => Some(ThreadKeyAuthority {
            writer,
            tnonce,
            ksig,
        }),
        _ => None,
    };
    Ok(OpenedGrant {
        account: g.account,
        scope: g.scope,
        key: g.key,
        secret,
        from_epoch: g.from_epoch,
        commit: g.commit,
        authority,
        sealer: g.author,
        checkpoint,
    })
}

/// Seals a committed key to one recipient (`to_id`: device id or account id for escrow).
pub fn build_grant(
    committed: &CommittedKey,
    to_id: &str,
    to_box: &[u8; 32],
    sealer: &DeviceIdentity,
    list: &DeviceList,
) -> Result<Value, IdentityError> {
    list.require_open()?;
    let escrow = is_account_id(to_id);
    if escrow && to_id != list.account() {
        return Err(IdentityError::new(
            "wrong_account",
            "cannot seal escrow for another account",
        ));
    }
    let generation = if escrow {
        list.recovery_generation()
    } else {
        0
    };
    let recipient_box = if escrow {
        list.account_rbox().ok_or_else(|| {
            IdentityError::new("bad_genesis", "the list has no genesis entry yet")
        })?
    } else {
        *to_box
    };

    let ckpt = list.checkpoint()?;
    let mut body = json!({
        "account": committed.account,
        "scope": committed.scope,
        "key": committed.key,
        "secret": b64u(&committed.secret),
        "ckpt": ckpt,
    });
    if generation > 0 {
        body.as_object_mut()
            .unwrap()
            .insert("recoveryGeneration".to_owned(), json!(generation));
    }
    let plain = canonical_bytes(&body)?;
    let ct = seal_box(&recipient_box, &plain)?;

    let mut header = json!({
        "v": PROTOCOL_VERSION,
        "t": "grant",
        "account": committed.account,
        "scope": committed.scope,
        "key": committed.key,
        "fromEpoch": committed.from_epoch,
        "commit": committed.commit,
        "to": to_id,
        "author": sealer.device,
    });
    if let Some(auth) = &committed.authority {
        let m = header.as_object_mut().unwrap();
        m.insert("writer".to_owned(), Value::String(auth.writer.clone()));
        m.insert("tnonce".to_owned(), Value::String(auth.tnonce.clone()));
        m.insert("ksig".to_owned(), Value::String(auth.ksig.clone()));
    }
    if generation > 0 {
        header
            .as_object_mut()
            .unwrap()
            .insert("recoveryGeneration".to_owned(), json!(generation));
    }
    let sig = sign_obj(&sealer.sign_seed, &header, Some(&ct))?;
    let mut env = header.as_object().unwrap().clone();
    env.insert("ct".to_owned(), Value::String(b64u(&ct)));
    env.insert("sig".to_owned(), Value::String(sig));
    Ok(Value::Object(env))
}

/// Builds grants for a committed thread key targeting every active client, the writer itself, and account escrow.
pub fn build_thread_grant(
    committed: &CommittedKey,
    list: &DeviceList,
    writer: &DeviceIdentity,
) -> Result<Vec<Value>, IdentityError> {
    list.require_open()?;
    let writer_info = list.require_active(&writer.device, Some(DeviceRole::Machine))?;
    let escrow_box = list.account_rbox().ok_or_else(|| {
        IdentityError::new("bad_genesis", "the list has no genesis entry yet")
    })?;

    let mut recipients: Vec<(String, [u8; 32])> = list
        .active_devices(Some(DeviceRole::Client))
        .into_iter()
        .map(|d| (d.device.clone(), d.box_pub))
        .collect();
    recipients.push((writer_info.device.clone(), writer_info.box_pub));
    recipients.push((list.account().to_owned(), escrow_box));

    let mut grants = Vec::with_capacity(recipients.len());
    for (to_id, to_box) in recipients {
        grants.push(build_grant(committed, &to_id, &to_box, writer, list)?);
    }
    Ok(grants)
}

// ---------------------------------------------------------------------------
// Local Identity Bundle Builder (§11.15.1)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct LocalIdentityBundle {
    pub account_keys: AccountKeys,
    pub account: String,
    pub client: DeviceIdentity,
    pub daemon: DeviceIdentity,
    pub entries: Vec<Value>,
    pub account_key_secret: [u8; 32],
    pub grants: Vec<Value>,
}

/// Creates a standard local-only signed identity bundle (genesis + k1 + add daemon + key_active + grants).
pub fn create_local_identity_bundle(
    daemon: &DeviceIdentity,
    client: Option<DeviceIdentity>,
    at: u64,
) -> Result<LocalIdentityBundle, IdentityError> {
    let entropy = random_bytes::<16>();
    let account_keys = account_from_entropy(&entropy, None)?;
    let account = account_keys.account.clone();
    let client = client.unwrap_or_else(|| create_device(DeviceRole::Client));

    let mut list = DeviceList::new(&account)?;
    let e1 = build_genesis_entry(&account_keys, &join_request(&client, &account), at)?;
    list.append(&e1)?;

    let k1_secret = random_bytes::<32>();
    let k1_commit = key_commit(&k1_secret);
    let e2 = build_key_entry(&list, &client.device, &client.sign_seed, "k1", &k1_commit, at + 1)?;
    list.append(&e2)?;

    let e3 = build_add_entry(
        &list,
        &client.device,
        &client.sign_seed,
        &join_request(daemon, &account),
        at + 2,
    )?;
    list.append(&e3)?;

    let e4 = build_key_active_entry(&list, &client.device, &client.sign_seed, "k1", at + 3)?;
    list.append(&e4)?;

    let committed = committed_account_key(&account, "k1", k1_secret)?;
    let grant_daemon = build_grant(&committed, &daemon.device, &daemon.box_public, &client, &list)?;
    let grant_client = build_grant(&committed, &client.device, &client.box_public, &client, &list)?;

    Ok(LocalIdentityBundle {
        account_keys,
        account,
        client,
        daemon: daemon.clone(),
        entries: vec![e1, e2, e3, e4],
        account_key_secret: k1_secret,
        grants: vec![grant_daemon, grant_client],
    })
}

// ---------------------------------------------------------------------------
// Discovery Verification (§11.5)
// ---------------------------------------------------------------------------

pub fn parse_discovery_envelope(raw: &Value) -> Result<DiscoveryEnvelope, IdentityError> {
    let o = closed_object(
        raw,
        "disc",
        &["v", "t", "account", "author", "seq", "key", "nonce", "ct", "sig"],
    )?;
    let account = req_str(o, "account", is_account_id)?.to_owned();
    let author = req_str(o, "author", is_device_id)?.to_owned();
    let seq = req_u64(o, "seq", 1)?;
    let key = req_str(o, "key", is_key_id)?.to_owned();
    let (nonce, _) = req_bin_exact::<24>(o, "nonce")?;
    let (ct, _) = req_bin_range(o, "ct", 16, MAX_CT_BYTES)?;
    let (sig, _) = req_bin_exact::<64>(o, "sig")?;
    Ok(DiscoveryEnvelope {
        v: PROTOCOL_VERSION,
        t: "disc".to_owned(),
        account,
        author,
        seq,
        key,
        nonce,
        ct,
        sig,
    })
}

pub fn verify_discovery_envelope(
    list: &DeviceList,
    raw: &Value,
) -> Result<DiscoveryEnvelope, IdentityError> {
    let env = parse_discovery_envelope(raw)?;
    if env.account != list.account() {
        return Err(IdentityError::new(
            "wrong_account",
            format!("discovery record of {}", env.account),
        ));
    }
    let author = list.require_active(&env.author, None)?;
    if list.account_key_commit(&env.key).is_none() {
        return Err(IdentityError::new(
            "unknown_key",
            format!("account key {} is not committed in the device list", env.key),
        ));
    }
    let ct_bytes = from_b64u(&env.ct)?;
    let sig_bytes = from_b64u_fixed::<64>(&env.sig)?;
    if !verify_obj(&author.sign, &env.header(), &sig_bytes, Some(&ct_bytes))? {
        return Err(IdentityError::new(
            "bad_signature",
            "discovery signature does not verify",
        ));
    }
    Ok(env)
}

// ---------------------------------------------------------------------------
// Wire Envelope Parsers (rec, frm, cmd, meta)
// ---------------------------------------------------------------------------

pub fn parse_record_envelope(raw: &Value) -> Result<RecordEnvelope, IdentityError> {
    let o = closed_object(
        raw,
        "rec",
        &[
            "v", "t", "thread", "epoch", "seq", "key", "prev", "author", "nonce", "ct", "sig",
        ],
    )?;
    let thread = req_str(o, "thread", is_wire_id)?.to_owned();
    let epoch = req_u64(o, "epoch", 0)?;
    let seq = req_u64(o, "seq", 1)?;
    let key = req_str(o, "key", is_wire_id)?.to_owned();
    let (prev, _) = req_bin_exact::<32>(o, "prev")?;
    let author = req_str(o, "author", is_wire_id)?.to_owned();
    let (nonce, _) = req_bin_exact::<24>(o, "nonce")?;
    let (ct, _) = req_bin_range(o, "ct", 16, MAX_RECORD_CT_BYTES)?;
    let (sig, _) = req_bin_exact::<64>(o, "sig")?;
    Ok(RecordEnvelope {
        v: PROTOCOL_VERSION,
        t: "rec".to_owned(),
        thread,
        epoch,
        seq,
        key,
        prev,
        author,
        nonce,
        ct,
        sig,
    })
}

pub fn parse_frame_envelope(raw: &Value) -> Result<FrameEnvelope, IdentityError> {
    let o = closed_object(
        raw,
        "frm",
        &["v", "t", "thread", "author", "key", "nonce", "ct", "sig"],
    )?;
    let thread = req_str(o, "thread", is_wire_id)?.to_owned();
    let author = req_str(o, "author", is_wire_id)?.to_owned();
    let key = req_str(o, "key", is_wire_id)?.to_owned();
    let (nonce, _) = req_bin_exact::<24>(o, "nonce")?;
    let (ct, _) = req_bin_range(o, "ct", 16, MAX_CT_BYTES)?;
    let (sig, _) = req_bin_exact::<64>(o, "sig")?;
    Ok(FrameEnvelope {
        v: PROTOCOL_VERSION,
        t: "frm".to_owned(),
        thread,
        author,
        key,
        nonce,
        ct,
        sig,
    })
}

pub fn parse_command_envelope(raw: &Value) -> Result<CommandEnvelope, IdentityError> {
    let o = closed_object(
        raw,
        "cmd",
        &["v", "t", "to", "from", "id", "nonce", "ct", "sig"],
    )?;
    let to = req_str(o, "to", is_device_id)?.to_owned();
    let from = req_str(o, "from", is_device_id)?.to_owned();
    let id = req_str(o, "id", is_wire_id)?.to_owned();
    let (nonce, _) = req_bin_exact::<24>(o, "nonce")?;
    let (ct, _) = req_bin_range(o, "ct", 48, MAX_CT_BYTES)?;
    let (sig, _) = req_bin_exact::<64>(o, "sig")?;
    Ok(CommandEnvelope {
        v: PROTOCOL_VERSION,
        t: "cmd".to_owned(),
        to,
        from,
        id,
        nonce,
        ct,
        sig,
    })
}

// ---------------------------------------------------------------------------
// Meta Stream Helpers (packages/protocol/src/meta-stream.ts + meta.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetaStreamCursor {
    pub seq: u64,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetaEnvelope {
    pub v: u8,
    pub t: String,
    pub thread: String,
    pub author: String,
    pub key: String,
    pub nonce: String,
    pub ct: String,
    pub sig: String,
}

pub fn empty_meta_cursor() -> MetaStreamCursor {
    EMPTY_META_CURSOR.clone()
}

pub fn equal_meta_cursor(a: &MetaStreamCursor, b: &MetaStreamCursor) -> bool {
    a.seq == b.seq && a.hash == b.hash
}

pub fn parse_meta_stream_cursor(value: &Value) -> Result<MetaStreamCursor, IdentityError> {
    let o = exact_fields(value, &["seq", "hash"], "metadata cursor")?;
    let seq = req_u64(o, "seq", 0)?;
    let hash = req_str(o, "hash", is_meta_digest)?.to_owned();
    if seq == 0 && hash != EMPTY_META_CURSOR.hash {
        return Err(IdentityError::invalid("Invalid metadata cursor"));
    }
    Ok(MetaStreamCursor { seq, hash })
}

pub fn meta_envelope_digest(bytes: &[u8]) -> String {
    b64u(&sha256_parts(&[bytes]))
}

pub fn extend_meta_cursor(
    account: &str,
    thread: &str,
    prev: &MetaStreamCursor,
    digest: &str,
) -> Result<MetaStreamCursor, IdentityError> {
    let seq = prev
        .seq
        .checked_add(1)
        .filter(|&s| s <= MAX_SAFE_INTEGER)
        .ok_or_else(|| IdentityError::invalid("Metadata sequence exhausted"))?;
    let input = json!(["bosun/meta-log/v0", account, thread, seq, prev.hash, digest]);
    let hash = meta_envelope_digest(&canonical_bytes(&input)?);
    Ok(MetaStreamCursor { seq, hash })
}

pub fn parse_meta_envelope(raw: &Value) -> Result<MetaEnvelope, IdentityError> {
    let o = closed_object(
        raw,
        "meta",
        &["v", "t", "thread", "author", "key", "nonce", "ct", "sig"],
    )?;
    let thread = req_str(o, "thread", is_wire_id)?.to_owned();
    let author = req_str(o, "author", is_wire_id)?.to_owned();
    let key = req_str(o, "key", is_wire_id)?.to_owned();
    let (nonce, _) = req_bin_exact::<24>(o, "nonce")?;
    let (ct, _) = req_bin_range(o, "ct", 16, MAX_ENVELOPE_BYTES)?;
    let (sig, _) = req_bin_exact::<64>(o, "sig")?;
    let env = MetaEnvelope {
        v: PROTOCOL_VERSION,
        t: "meta".to_owned(),
        thread,
        author,
        key,
        nonce,
        ct,
        sig,
    };
    if serde_json::to_vec(&env)?.len() > MAX_ENVELOPE_BYTES {
        return Err(IdentityError::new(
            "too_large",
            "Metadata envelope exceeds its limit",
        ));
    }
    Ok(env)
}

// ---------------------------------------------------------------------------
// Account Settings Verification (packages/identity/src/account-settings.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountSettingEnvelope {
    pub v: u8,
    pub t: String,
    pub account: String,
    pub key: String,
    pub slot: String,
    pub author: String,
    pub rev: u64,
    pub nonce: String,
    pub ct: String,
    pub sig: String,
}

pub fn require_account_settings_write_key(list: &DeviceList) -> Result<&str, IdentityError> {
    list.require_open()?;
    list.account_key_for_publication(false).ok_or_else(|| {
        IdentityError::new(
            "rotation_pending",
            "account settings are waiting for key activation",
        )
    })
}

pub fn parse_account_setting_envelope(
    raw: &Value,
) -> Result<AccountSettingEnvelope, IdentityError> {
    let o = closed_object(
        raw,
        "acct",
        &[
            "v", "t", "account", "key", "slot", "author", "rev", "nonce", "ct", "sig",
        ],
    )?;
    let account = req_str(o, "account", is_account_id)?.to_owned();
    let key = req_str(o, "key", is_key_id)?.to_owned();
    let slot = req_str(o, "slot", is_slot_id)?.to_owned();
    let author = req_str(o, "author", is_device_id)?.to_owned();
    let rev = req_u64(o, "rev", 1)?;
    let (nonce, _) = req_bin_exact::<24>(o, "nonce")?;
    let (ct, _) = req_bin_range(o, "ct", 17, MAX_ACCT_CT_BYTES)?;
    let (sig, _) = req_bin_exact::<64>(o, "sig")?;
    Ok(AccountSettingEnvelope {
        v: PROTOCOL_VERSION,
        t: "acct".to_owned(),
        account,
        key,
        slot,
        author,
        rev,
        nonce,
        ct,
        sig,
    })
}

pub fn verify_account_setting_envelope(
    list: &DeviceList,
    raw: &Value,
) -> Result<AccountSettingEnvelope, IdentityError> {
    list.require_open()?;
    let env = parse_account_setting_envelope(raw)?;
    if env.account != list.account() {
        return Err(IdentityError::new(
            "wrong_account",
            "account setting is from another account",
        ));
    }
    let author = list.require_active(&env.author, Some(DeviceRole::Client))?;
    if list.account_key_commit(&env.key).is_none() {
        return Err(IdentityError::new(
            "unknown_key",
            "account settings key is uncommitted",
        ));
    }
    let header = without_keys(raw, &["ct", "sig"])?;
    let ct_bytes = from_b64u(&env.ct)?;
    let sig_bytes = from_b64u_fixed::<64>(&env.sig)?;
    if !verify_obj(&author.sign, &header, &sig_bytes, Some(&ct_bytes))? {
        return Err(IdentityError::new(
            "bad_signature",
            "account setting signature does not verify",
        ));
    }
    Ok(env)
}

// ---------------------------------------------------------------------------
// Thread Deletion Verification (packages/identity/src/thread-deletion.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadDeletionHead {
    pub epoch: u64,
    pub seq: u64,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadDeletedEnvelope {
    pub v: u8,
    pub t: String,
    pub account: String,
    pub thread: String,
    pub writer: String,
    pub tnonce: String,
    pub head: ThreadDeletionHead,
    pub ckpt: ListCheckpoint,
    pub sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadDeleteStatusQuery {
    pub v: u8,
    pub t: String,
    pub thread: String,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadDeletionsQuery {
    pub v: u8,
    pub t: String,
    pub id: String,
    pub after: u64,
}

pub fn parse_thread_deleted(raw: &Value) -> Result<ThreadDeletedEnvelope, IdentityError> {
    let o = closed_object(
        raw,
        "thread_deleted",
        &[
            "v", "t", "account", "thread", "writer", "tnonce", "head", "ckpt", "sig",
        ],
    )?;
    let head_map = exact_fields(&o["head"], &["epoch", "seq", "hash"], "thread deletion head")?;
    let head = ThreadDeletionHead {
        epoch: req_u64(head_map, "epoch", 0)?,
        seq: req_u64(head_map, "seq", 1)?,
        hash: req_bin_exact::<32>(head_map, "hash")?.0,
    };
    let marker = ThreadDeletedEnvelope {
        v: PROTOCOL_VERSION,
        t: "thread_deleted".to_owned(),
        account: req_str(o, "account", is_account_id)?.to_owned(),
        thread: req_str(o, "thread", is_thread_id)?.to_owned(),
        writer: req_str(o, "writer", is_device_id)?.to_owned(),
        tnonce: req_bin_exact::<16>(o, "tnonce")?.0,
        head,
        ckpt: parse_checkpoint(&o["ckpt"])?,
        sig: req_bin_exact::<64>(o, "sig")?.0,
    };
    if serde_json::to_vec(&marker)?.len() > THREAD_DELETION_MARKER_BYTES {
        return Err(IdentityError::invalid(
            "Thread deletion marker exceeds its byte limit",
        ));
    }
    Ok(marker)
}

pub fn sign_thread_deleted(
    list: &DeviceList,
    writer: &DeviceIdentity,
    thread: &str,
    tnonce: &str,
    head: ThreadDeletionHead,
) -> Result<Value, IdentityError> {
    list.require_open()?;
    list.require_active(&writer.device, Some(DeviceRole::Machine))?;
    if thread_id_of(list.account(), &writer.device, tnonce)? != thread {
        return Err(IdentityError::invalid(
            "Thread does not bind to the deletion writer",
        ));
    }
    let fields = json!({
        "v": PROTOCOL_VERSION,
        "t": "thread_deleted",
        "account": list.account(),
        "thread": thread,
        "writer": writer.device,
        "tnonce": tnonce,
        "head": head,
        "ckpt": list.checkpoint()?,
    });
    let sig = sign_obj(&writer.sign_seed, &fields, None)?;
    let mut obj = fields.as_object().unwrap().clone();
    obj.insert("sig".to_owned(), Value::String(sig));
    let val = Value::Object(obj);
    let _ = parse_thread_deleted(&val)?;
    Ok(val)
}

/// Verifies a `thread_deleted` marker against `list` and returns `(marker, digest)`.
pub fn verify_thread_deleted_envelope(
    list: &DeviceList,
    raw: &Value,
) -> Result<(ThreadDeletedEnvelope, String), IdentityError> {
    list.require_open()?;
    let marker = parse_thread_deleted(raw)?;
    if marker.account != list.account() || marker.ckpt.account != marker.account {
        return Err(IdentityError::new(
            "wrong_account",
            "Thread deletion is for a different account",
        ));
    }
    if thread_id_of(&marker.account, &marker.writer, &marker.tnonce)? != marker.thread {
        return Err(IdentityError::invalid(
            "Thread does not bind to the deletion writer",
        ));
    }
    let author = list.require_known(&marker.writer, Some(DeviceRole::Machine))?;
    if author.added_seq > marker.ckpt.seq {
        return Err(IdentityError::new(
            "not_writer",
            "Writer was not active at the deletion checkpoint",
        ));
    }
    if author.revoked_seq.is_some() {
        return Err(IdentityError::new("revoked_device", "Writer was revoked"));
    }
    let header = without_keys(raw, &["sig"])?;
    let sig_bytes = from_b64u_fixed::<64>(&marker.sig)?;
    if !verify_obj(&author.sign, &header, &sig_bytes, None)? {
        return Err(IdentityError::new(
            "bad_signature",
            "Thread deletion signature does not verify",
        ));
    }
    list.verify_checkpoint(&marker.ckpt)?;
    let digest = b64u(&signing_digest(raw, None)?);
    Ok((marker, digest))
}

pub fn parse_thread_delete_status(raw: &Value) -> Result<ThreadDeleteStatusQuery, IdentityError> {
    let o = closed_object(raw, "thread_delete_status", &["v", "t", "thread", "digest"])?;
    let query = ThreadDeleteStatusQuery {
        v: PROTOCOL_VERSION,
        t: "thread_delete_status".to_owned(),
        thread: req_str(o, "thread", is_thread_id)?.to_owned(),
        digest: req_bin_exact::<32>(o, "digest")?.0,
    };
    if serde_json::to_vec(&query)?.len() > THREAD_DELETION_CONTROL_BYTES {
        return Err(IdentityError::invalid(
            "Thread deletion status query exceeds its byte limit",
        ));
    }
    Ok(query)
}

pub fn parse_thread_deletions(raw: &Value) -> Result<ThreadDeletionsQuery, IdentityError> {
    let o = closed_object(raw, "thread_deletions", &["v", "t", "id", "after"])?;
    let query = ThreadDeletionsQuery {
        v: PROTOCOL_VERSION,
        t: "thread_deletions".to_owned(),
        id: req_bin_exact::<16>(o, "id")?.0,
        after: req_u64(o, "after", 0)?,
    };
    if serde_json::to_vec(&query)?.len() > THREAD_DELETION_CONTROL_BYTES {
        return Err(IdentityError::invalid(
            "Thread deletion replay request exceeds its byte limit",
        ));
    }
    Ok(query)
}

// ---------------------------------------------------------------------------
// Local Project-Add Challenge / Proof (packages/identity/src/local-project-add.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectDirectory {
    pub device: String,
    pub inode: String,
    pub birthtime_ns: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectAddChallenge {
    pub v: u8,
    pub t: String,
    pub machine: String,
    pub ckpt: ListCheckpoint,
    pub nonce: String,
    pub expires_at: i64,
    pub sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalProjectAddProof {
    pub v: u8,
    pub t: String,
    pub client: String,
    pub ckpt: ListCheckpoint,
    pub path: String,
    pub directory: LocalProjectDirectory,
    pub sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedLocalProjectAdd {
    pub client: String,
    pub ckpt: ListCheckpoint,
    pub path: String,
    pub directory: LocalProjectDirectory,
}

fn require_local_add_checkpoint(
    list: &DeviceList,
    ckpt: &ListCheckpoint,
) -> Result<(), IdentityError> {
    list.require_open()?;
    if ckpt.account != list.account() {
        return Err(IdentityError::invalid("wrong local registration account"));
    }
    list.check_trusted(ckpt)
}

fn require_local_add_fresh(
    list: &DeviceList,
    challenge: &LocalProjectAddChallenge,
    now_ms: i64,
) -> Result<(), IdentityError> {
    require_local_add_checkpoint(list, &challenge.ckpt)?;
    if challenge.expires_at <= now_ms
        || challenge.expires_at > now_ms.saturating_add(LOCAL_PROJECT_ADD_MS)
    {
        return Err(IdentityError::invalid(
            "expired local registration challenge",
        ));
    }
    Ok(())
}

fn is_decimal_u64_str(s: &str) -> bool {
    !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_birthtime_ns_str(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 29
        && s.as_bytes()[0] != b'0'
        && s.bytes().all(|b| b.is_ascii_digit())
}

fn read_local_project_selection(
    map: &Map<String, Value>,
) -> Result<(String, LocalProjectDirectory), IdentityError> {
    let path = req_str(map, "path", |p| !p.contains('\0') && p.len() <= 4096)?.to_owned();
    let dir_map = exact_fields(
        map.get("directory").unwrap_or(&Value::Null),
        &["device", "inode", "birthtimeNs"],
        "local registration identity",
    )?;
    let device = req_str(dir_map, "device", is_decimal_u64_str)?.to_owned();
    let inode = req_str(dir_map, "inode", is_decimal_u64_str)?.to_owned();
    let birthtime_ns = req_str(dir_map, "birthtimeNs", is_birthtime_ns_str)?.to_owned();
    Ok((
        path,
        LocalProjectDirectory {
            device,
            inode,
            birthtime_ns,
        },
    ))
}

pub fn local_project_add_challenge(
    list: &DeviceList,
    machine: &DeviceIdentity,
    now_ms: i64,
) -> Result<LocalProjectAddChallenge, IdentityError> {
    list.require_open()?;
    list.require_active(&machine.device, Some(DeviceRole::Machine))?;
    if now_ms < 0 {
        return Err(IdentityError::invalid("negative timestamp"));
    }
    let ckpt = list.checkpoint()?;
    let nonce = b64u(&random_bytes::<32>());
    let expires_at = now_ms + LOCAL_PROJECT_ADD_MS;
    let header = json!({
        "v": PROTOCOL_VERSION,
        "t": "local_project_add_challenge",
        "machine": machine.device,
        "ckpt": ckpt,
        "nonce": nonce,
        "expiresAt": expires_at,
    });
    let sig = sign_obj(&machine.sign_seed, &header, None)?;
    Ok(LocalProjectAddChallenge {
        v: PROTOCOL_VERSION,
        t: "local_project_add_challenge".to_owned(),
        machine: machine.device.clone(),
        ckpt,
        nonce,
        expires_at,
        sig,
    })
}

pub fn verify_local_project_add_challenge(
    list: &DeviceList,
    raw: &Value,
    expected_machine: Option<&str>,
    now_ms: i64,
) -> Result<LocalProjectAddChallenge, IdentityError> {
    let o = closed_object(
        raw,
        "local_project_add_challenge",
        &["v", "t", "machine", "ckpt", "nonce", "expiresAt", "sig"],
    )?;
    let machine = req_str(o, "machine", is_device_id)?.to_owned();
    let ckpt = parse_checkpoint(&o["ckpt"])?;
    let (nonce, _) = req_bin_exact::<32>(o, "nonce")?;
    let expires_at = req_u64(o, "expiresAt", 0)? as i64;
    let (sig, sig_bytes) = req_bin_exact::<64>(o, "sig")?;
    let challenge = LocalProjectAddChallenge {
        v: PROTOCOL_VERSION,
        t: "local_project_add_challenge".to_owned(),
        machine,
        ckpt,
        nonce,
        expires_at,
        sig,
    };
    require_local_add_fresh(list, &challenge, now_ms)?;
    if let Some(expected) = expected_machine {
        if expected != challenge.machine {
            return Err(IdentityError::invalid("wrong local registration machine"));
        }
    }
    let issuer = list.require_active(&challenge.machine, Some(DeviceRole::Machine))?;
    let unsigned = without_keys(raw, &["sig"])?;
    if !verify_obj(&issuer.sign, &unsigned, &sig_bytes, None)? {
        return Err(IdentityError::invalid(
            "invalid local registration challenge",
        ));
    }
    Ok(challenge)
}

pub fn local_project_add_proof(
    list: &DeviceList,
    client: &DeviceIdentity,
    challenge_raw: &Value,
    path: &str,
    directory: &LocalProjectDirectory,
    expected_machine: &str,
    now_ms: i64,
) -> Result<LocalProjectAddProof, IdentityError> {
    let challenge =
        verify_local_project_add_challenge(list, challenge_raw, Some(expected_machine), now_ms)?;
    list.require_active(&client.device, Some(DeviceRole::Client))?;
    let sel_val = json!({ "path": path, "directory": directory });
    let (valid_path, valid_dir) = read_local_project_selection(sel_val.as_object().unwrap())?;
    let ckpt = list.checkpoint()?;
    let header_with_challenge = json!({
        "v": PROTOCOL_VERSION,
        "t": "local_project_add_proof",
        "client": client.device,
        "ckpt": ckpt,
        "path": valid_path,
        "directory": valid_dir,
        "challenge": challenge,
    });
    let sig = sign_obj(&client.sign_seed, &header_with_challenge, None)?;
    Ok(LocalProjectAddProof {
        v: PROTOCOL_VERSION,
        t: "local_project_add_proof".to_owned(),
        client: client.device.clone(),
        ckpt,
        path: valid_path,
        directory: valid_dir,
        sig,
    })
}

pub fn open_local_project_add_proof(
    list: &DeviceList,
    raw: &Value,
    challenge: &LocalProjectAddChallenge,
    now_ms: i64,
) -> Result<VerifiedLocalProjectAdd, IdentityError> {
    let o = closed_object(
        raw,
        "local_project_add_proof",
        &["v", "t", "client", "ckpt", "path", "directory", "sig"],
    )?;
    require_local_add_fresh(list, challenge, now_ms)?;
    list.require_active(&challenge.machine, Some(DeviceRole::Machine))?;
    let client = req_str(o, "client", is_device_id)?.to_owned();
    let ckpt = parse_checkpoint(&o["ckpt"])?;
    let (path, directory) = read_local_project_selection(o)?;
    require_local_add_checkpoint(list, &ckpt)?;
    let (_, sig_bytes) = req_bin_exact::<64>(o, "sig")?;
    let client_info = list.require_active(&client, Some(DeviceRole::Client))?;
    let mut signed_payload = without_keys(raw, &["sig"])?;
    signed_payload
        .as_object_mut()
        .unwrap()
        .insert("challenge".to_owned(), serde_json::to_value(challenge)?);
    if !verify_obj(&client_info.sign, &signed_payload, &sig_bytes, None)? {
        return Err(IdentityError::invalid("invalid local registration proof"));
    }
    Ok(VerifiedLocalProjectAdd {
        client,
        ckpt,
        path,
        directory,
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{
        build_discovery, device_from_secrets, xchacha20poly1305_seal,
    };

    #[test]
    fn id_validators_match_protocol_spec() {
        assert!(is_key_id("k1"));
        assert!(is_key_id("k42"));
        assert!(is_key_id("k999999999"));
        assert!(!is_key_id("k0"));
        assert!(!is_key_id("k01"));
        assert!(!is_key_id("k"));
        assert!(!is_key_id("k1000000000"));
        assert_eq!(key_number("k1"), Some(1));
        assert_eq!(key_number("k123"), Some(123));
        assert_eq!(key_number("k0"), None);

        let blob = b64u(&[0x5au8; 32]);
        assert!(is_blob_id(&blob));
        assert!(!is_blob_id("not-a-blob"));
        assert!(!is_blob_id(&format!("{blob}=")));

        assert!(is_thread_id("thr_kb7ymiu3wcpu7zizcejwmk7jzm"));
        assert!(!is_thread_id("thr_short"));
        assert!(!is_thread_id("acc_kb7ymiu3wcpu7zizcejwmk7jzm"));

        assert!(is_project_id("prj_alpha_01-beta"));
        assert!(!is_project_id("prj_"));
        assert!(!is_project_id("prj_UPPER"));
    }

    #[test]
    fn device_list_lifecycle_genesis_add_key_activate_revoke_and_grants() {
        let acc = account_from_entropy(&[0x42u8; 16], None).unwrap();
        let client = device_from_secrets(DeviceRole::Client, [0x33u8; 32], [0x44u8; 32]);
        let machine = device_from_secrets(DeviceRole::Machine, [0x11u8; 32], [0x22u8; 32]);

        let mut list = DeviceList::new(&acc.account).unwrap();
        assert!(list.head().is_none());

        // 1. Genesis
        let jr_client = join_request(&client, &acc.account);
        verify_join_request(&acc.account, &jr_client).unwrap();
        let e1 = build_genesis_entry(&acc, &jr_client, 1_700_000_000_000).unwrap();
        list.append(&e1).unwrap();
        assert_eq!(list.head().unwrap().0, 1);
        assert!(list.is_active(&client.device));
        assert_eq!(list.account_rbox(), Some(acc.rbox_public));

        // 2. Add machine
        let jr_machine = join_request(&machine, &acc.account);
        let e2 = build_add_entry(
            &list,
            &client.device,
            &client.sign_seed,
            &jr_machine,
            1_700_000_000_001,
        )
        .unwrap();
        list.append(&e2).unwrap();
        assert!(list.is_active(&machine.device));
        assert_eq!(list.active_devices(None).len(), 2);
        assert_eq!(list.active_devices(Some(DeviceRole::Machine)).len(), 1);

        // 3. Commit account key k1 + activate
        let k1 = [0x77u8; 32];
        let e3 = build_key_entry(
            &list,
            &client.device,
            &client.sign_seed,
            "k1",
            &key_commit(&k1),
            1_700_000_000_002,
        )
        .unwrap();
        list.append(&e3).unwrap();
        assert_eq!(list.current_account_key(), Some("k1"));
        assert_eq!(list.active_account_key(), None);
        assert_eq!(list.account_key_for_publication(false), None);
        assert_eq!(list.account_key_for_publication(true), Some("k1"));

        let e4 = build_key_active_entry(
            &list,
            &client.device,
            &client.sign_seed,
            "k1",
            1_700_000_000_003,
        )
        .unwrap();
        list.append(&e4).unwrap();
        assert_eq!(list.active_account_key(), Some("k1"));
        assert_eq!(list.account_key_for_publication(false), Some("k1"));

        // 4. Account key grant roundtrip (client -> machine)
        let committed_acct = committed_account_key(&acc.account, "k1", k1).unwrap();
        let acct_grant = build_grant(
            &committed_acct,
            &machine.device,
            &machine.box_public,
            &client,
            &list,
        )
        .unwrap();
        verify_grant(&list, &acct_grant, true).unwrap();
        let opened_acct = open_grant(&acct_grant, &list, &machine).unwrap();
        assert_eq!(opened_acct.secret, k1);
        assert_eq!(opened_acct.sealer, client.device);

        // 5. Thread key commit & grants (machine -> clients + itself + escrow)
        let desc = ThreadDescriptor::new(&acc.account, &machine.device).unwrap();
        let tk1 = [0x99u8; 32];
        let committed_thr =
            commit_thread_key(&acc.account, &desc.thread, &desc.nonce, "k1", tk1, 0, &machine)
                .unwrap();
        let thr_grants = build_thread_grant(&committed_thr, &list, &machine).unwrap();
        assert_eq!(thr_grants.len(), 3); // client + machine + escrow
        for g in &thr_grants {
            verify_grant(&list, g, true).unwrap();
        }
        let opened_by_client = open_grant(&thr_grants[0], &list, &client).unwrap();
        assert_eq!(opened_by_client.secret, tk1);
        assert_eq!(opened_by_client.scope, desc.thread);

        // 6. Discovery verification
        let disc = build_discovery(
            &acc.account,
            &machine,
            1,
            "k1",
            &k1,
            &json!({"name": "mac", "at": 1_700_000_000_010i64}),
            None,
        )
        .unwrap();
        let disc_val = serde_json::to_value(&disc).unwrap();
        let verified_disc = verify_discovery_envelope(&list, &disc_val).unwrap();
        assert_eq!(verified_disc.author, machine.device);

        // 7. Revoke machine with cutoff -> publication suspended until next key activation
        let cutoff = vec![CutoffItem {
            thread: desc.thread.clone(),
            epoch: 0,
            seq: 5,
            hash: b64u(&[0xabu8; 32]),
            keys: vec![CutoffKey {
                key: "k1".to_owned(),
                commit: key_commit(&tk1),
                from_epoch: 0,
            }],
        }];
        let e5 = build_revoke_entry(
            &list,
            &client.device,
            &client.sign_seed,
            &machine.device,
            1_700_000_000_004,
            cutoff,
        )
        .unwrap();
        list.append(&e5).unwrap();
        assert!(!list.is_active(&machine.device));
        assert_eq!(list.account_key_for_publication(false), None);
        assert_eq!(list.account_key_for_publication(true), None);

        // Historical grant from revoked machine still verifies with active_sealer=false because cutoff preserves k1
        verify_grant(&list, &thr_grants[0], false).unwrap();
        // But active_sealer=true rejects revoked sealer!
        assert_eq!(
            verify_grant(&list, &thr_grants[0], true).unwrap_err().code(),
            "revoked_device"
        );
    }

    #[test]
    fn meta_cursor_and_account_setting_and_thread_deletion_and_project_add_verify() {
        let daemon = create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&daemon, None, 1_700_000_000_000).unwrap();
        let mut list = DeviceList::new(&bundle.account).unwrap();
        for e in &bundle.entries {
            list.append(e).unwrap();
        }

        // Meta stream cursor determinism
        let c0 = empty_meta_cursor();
        assert_eq!(c0.seq, 0);
        assert_eq!(c0.hash, EMPTY_META_CURSOR_HASH);
        let d1 = meta_envelope_digest(b"{\"v\":0}");
        let c1 = extend_meta_cursor(&bundle.account, "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa", &c0, &d1)
            .unwrap();
        assert_eq!(c1.seq, 1);
        assert!(is_meta_digest(&c1.hash));

        // Account setting envelope verification
        let nonce = random_bytes::<24>();
        let slot = "slt_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let header = json!({
            "v": 0, "t": "acct", "account": bundle.account, "key": "k1",
            "slot": slot, "author": bundle.client.device, "rev": 1, "nonce": b64u(&nonce),
        });
        let ct = xchacha20poly1305_seal(
            &bundle.account_key_secret,
            &nonce,
            b"{\"field\":\"settings.chat.defaultReplyTarget\",\"hlc\":{\"dev\":\"d\",\"n\":0,\"wall\":1},\"value\":\"thread\"}",
            &canonical_bytes(&header).unwrap(),
        )
        .unwrap();
        let sig = sign_obj(&bundle.client.sign_seed, &header, Some(&ct)).unwrap();
        let mut acct_env = header.as_object().unwrap().clone();
        acct_env.insert("ct".to_owned(), Value::String(b64u(&ct)));
        acct_env.insert("sig".to_owned(), Value::String(sig));
        let verified_acct =
            verify_account_setting_envelope(&list, &Value::Object(acct_env)).unwrap();
        assert_eq!(verified_acct.rev, 1);

        // Thread deletion marker verification
        let desc = ThreadDescriptor::new(&bundle.account, &daemon.device).unwrap();
        let marker = sign_thread_deleted(
            &list,
            &daemon,
            &desc.thread,
            &desc.nonce,
            ThreadDeletionHead {
                epoch: 0,
                seq: 3,
                hash: b64u(&[0x12u8; 32]),
            },
        )
        .unwrap();
        let (parsed_marker, digest) = verify_thread_deleted_envelope(&list, &marker).unwrap();
        assert_eq!(parsed_marker.thread, desc.thread);
        assert!(is_blob_id(&digest));

        // Local project-add challenge/proof roundtrip
        let now = 1_700_000_050_000i64;
        let challenge = local_project_add_challenge(&list, &daemon, now).unwrap();
        let challenge_val = serde_json::to_value(&challenge).unwrap();
        let dir_meta = LocalProjectDirectory {
            device: "16777220".to_owned(),
            inode: "987654321".to_owned(),
            birthtime_ns: "1700000000000000000".to_owned(),
        };
        let proof = local_project_add_proof(
            &list,
            &bundle.client,
            &challenge_val,
            "/Users/dev/project",
            &dir_meta,
            &daemon.device,
            now + 500,
        )
        .unwrap();
        let proof_val = serde_json::to_value(&proof).unwrap();
        let opened = open_local_project_add_proof(&list, &proof_val, &challenge, now + 1000).unwrap();
        assert_eq!(opened.client, bundle.client.device);
        assert_eq!(opened.path, "/Users/dev/project");
        assert_eq!(opened.directory, dir_meta);

        // Expired challenge rejected
        assert!(
            open_local_project_add_proof(&list, &proof_val, &challenge, now + LOCAL_PROJECT_ADD_MS + 1)
                .is_err()
        );
    }

    #[test]
    fn valid_recovery_box_key_rejects_low_order_and_non_canonical_keys() {
        let dev = create_device(DeviceRole::Client);
        assert!(valid_recovery_box_key(&dev.box_public));
        assert!(!valid_recovery_box_key(&[0u8; 32]));
        let mut high_bit = dev.box_public;
        high_bit[31] |= 0x80;
        assert!(!valid_recovery_box_key(&high_bit));
        let mut above_p = [0xffu8; 32];
        above_p[31] = 0x7f;
        above_p[0] = 0xed;
        assert!(!valid_recovery_box_key(&above_p));
    }

    /// Real cross-language test vector generated directly by `@bosun/identity` and `@bosun/protocol` under Bun!
    #[test]
    fn cross_language_ts_vectors_match_byte_for_byte() {
        let acc = account_from_entropy(&[0x42u8; 16], None).unwrap();
        let client = device_from_secrets(DeviceRole::Client, [0x33u8; 32], [0x44u8; 32]);
        let machine = device_from_secrets(DeviceRole::Machine, [0x11u8; 32], [0x22u8; 32]);

        let jr_client = join_request(&client, &acc.account);
        assert_eq!(
            jr_client.proof,
            "rA8d4UpjXZigf8CZAoo66Pj4Bo1MmS-UhdLzoWPa8SeJpT0Gd2shWd1yxrVT8HzBJQXfnRBxFpHCuAylwxtKBg"
        );

        let mut list = DeviceList::new(&acc.account).unwrap();
        let e1 = build_genesis_entry(&acc, &jr_client, 1_734_000_000_000).unwrap();
        assert_eq!(
            e1["sig"],
            "MOTcoRh65Mpo2B7vyLQecZWOhuTTK61_nCxD3ptmPcvM0vVdbxe_ZUQniG98cCYF744_ocywfdGnY_K656TpBA"
        );
        list.append(&e1).unwrap();
        assert_eq!(
            b64u(&entry_hash(&e1).unwrap()),
            "EcFJYNcU8Z3CW7aej9q6Wb7cbmh5bcjdoHfj0EgdNlQ"
        );

        let k1 = [0x77u8; 32];
        let e2 = build_key_entry(
            &list,
            &client.device,
            &client.sign_seed,
            "k1",
            &key_commit(&k1),
            1_734_000_000_001,
        )
        .unwrap();
        assert_eq!(
            e2["sig"],
            "Oig2oNQ7nqY_pMi_OOiMEe220RlPitxueX6TnBEj9bYQINY3_epcY56O8Ez2R7ZLUiTcGIPbiyrh7vFaux8iAQ"
        );
        list.append(&e2).unwrap();

        let jr_machine = join_request(&machine, &acc.account);
        let e3 = build_add_entry(
            &list,
            &client.device,
            &client.sign_seed,
            &jr_machine,
            1_734_000_000_002,
        )
        .unwrap();
        assert_eq!(
            e3["sig"],
            "edZaN3iRYuUW0gyLl_djgWSsKVtR2ez0NKHEc_Eyo5OjAk-wwR8Ok1i9X5peRXa6_O1lMn1jNyXYFA-DGe_5Dw"
        );
        list.append(&e3).unwrap();

        let e4 = build_key_active_entry(
            &list,
            &client.device,
            &client.sign_seed,
            "k1",
            1_734_000_000_003,
        )
        .unwrap();
        assert_eq!(
            e4["sig"],
            "lXC-aczAbyfH-TqfTAYoc7i5jzCrz8mPfNYlXn1MLOy-rwM9OZ7TfjR2WQo-XEQqMOOHN_L-5obfyO_1az_YAA"
        );
        list.append(&e4).unwrap();
        assert_eq!(
            b64u(&entry_hash(&e4).unwrap()),
            "xTJ0CBbRFlgsmBp32dPQGlDlEji_YHdgzDey4s9j98Q"
        );

        let tnonce = b64u(&[0x66u8; 16]);
        let tid = thread_id_of(&acc.account, &machine.device, &tnonce).unwrap();
        assert_eq!(tid, "thr_kb7ymiu3wcpu7zizcejwmk7jzm");
        let ck = commit_thread_key(&acc.account, &tid, &tnonce, "k1", [0x99u8; 32], 0, &machine)
            .unwrap();
        assert_eq!(
            ck.authority.as_ref().unwrap().ksig,
            "wmPX8GuZijDfm5CTuyQFW0QCCFZ5JjkZgmqaFTLeYNH-DR1Dh05prnaappu95EScHcBr8CJoYolohIghe2TjBg"
        );

        let d1 = meta_envelope_digest(b"{\"v\":0}");
        assert_eq!(d1, "7E-Vq8tOLj2-hWw-svgZlerLOCPUCqLnjtTF4XmPZk0");
        let c1 = extend_meta_cursor(&acc.account, &tid, &EMPTY_META_CURSOR, &d1).unwrap();
        assert_eq!(c1.seq, 1);
        assert_eq!(c1.hash, "33uG0P8IHchLECZabkfKMRNa630LWRNGrE8pYomcEgc");
    }
}
