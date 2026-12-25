//! One setting of an account, as its clients exchange it: encrypted under the account key, so the relay
//! never sees it (`docs/protocol.md` §6.1).

use bosun_crypto::{base32_encode, canonical_bytes, from_b64u, from_b64u_fixed, hkdf_sha256, hmac_sha256, xchacha20poly1305_open, xchacha20poly1305_seal};
use bosun_protocol::verify_account_setting_envelope;

use super::*;

/// What a setting was changed to, and when (`wall`, `n`).
pub(super) struct Edit {
    pub(super) value: Value,
    pub(super) at: (u64, u64),
}

fn slot(secret: &[u8; 32], key: &str, field: &str) -> Option<String> {
    let slot_key = hkdf_sha256(secret, b"bosun/acct-slot/v0", key.as_bytes(), 32).ok()?;
    Some(format!("slt_{}", &base32_encode(&hmac_sha256(&slot_key, field.as_bytes()))[..26]))
}

fn header_of(raw: &Value) -> Option<Value> {
    let mut header = raw.as_object()?.clone();
    header.remove("ct");
    header.remove("sig");
    Some(Value::Object(header))
}

/// The edit in `raw`, or `None` when it is about another field. The caller has verified the envelope.
pub(super) fn open(raw: &Value, author: &str, key: &str, field: &str, secret: &[u8; 32]) -> Option<Edit> {
    if raw["slot"].as_str()? != slot(secret, key, field)? {
        return None;
    }
    let plaintext = xchacha20poly1305_open(
        secret,
        &from_b64u_fixed::<24>(raw["nonce"].as_str()?).ok()?,
        &from_b64u(raw["ct"].as_str()?).ok()?,
        &canonical_bytes(&header_of(raw)?).ok()?,
    )
    .ok()?;
    let mut body: Value = serde_json::from_slice(&plaintext).ok()?;
    let (fields, clock) = (body.as_object()?, body["hlc"].as_object()?);
    if canonical_bytes(&body).ok()? != plaintext
        || fields.len() != 3
        || body["field"] != field
        || clock.len() != 3
        || body["hlc"]["dev"] != author
    {
        return None;
    }
    let at = (body["hlc"]["wall"].as_u64()?, body["hlc"]["n"].as_u64()?);
    Some(Edit { value: body.as_object_mut()?.remove("value")?, at })
}

/// `key` and `secret` are the account key in use, and `rev` counts the edits of this author under it.
pub(super) fn seal(
    list: &DeviceList,
    author: &DeviceIdentity,
    field: &str,
    edit: &Edit,
    (key, secret): (&str, &[u8; 32]),
    rev: u64,
) -> Option<Value> {
    let nonce = random_bytes::<24>();
    let mut envelope = json!({
        "v": 0, "t": "acct", "account": list.account(), "key": key, "slot": slot(secret, key, field)?,
        "author": author.device, "rev": rev, "nonce": b64u(&nonce),
    });
    let body = json!({
        "field": field,
        "value": edit.value,
        "hlc": { "wall": edit.at.0, "n": edit.at.1, "dev": author.device },
    });
    let ct = xchacha20poly1305_seal(
        secret,
        &nonce,
        &canonical_bytes(&body).ok()?,
        &canonical_bytes(&envelope).ok()?,
    )
    .ok()?;
    let digest = bosun_crypto::signing_digest(&envelope, Some(&ct)).ok()?;
    let sig = bosun_crypto::ed25519_sign(&author.sign_seed, &digest);
    envelope["ct"] = json!(b64u(&ct));
    envelope["sig"] = json!(b64u(&sig));
    // A removed device, among others, must not send this.
    verify_account_setting_envelope(list, &envelope).ok()?;
    Some(envelope)
}
