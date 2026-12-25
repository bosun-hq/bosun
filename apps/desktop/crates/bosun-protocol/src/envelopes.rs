//! Envelope builders, openers, parsers, and §11.10 Relay authentication helpers.

use bosun_crypto::{
    CryptoError, b64u, canonical_bytes, ed25519_sign, ed25519_verify, from_b64u, from_b64u_fixed,
    is_account_id, is_device_id, is_key_id, is_wire_id, open_sealed_box, random_bytes,
    record_hash_jcs, seal_box, seal_box_with_ephemeral_key, sha256_parts, signing_digest,
    signing_digest_jcs, xchacha20poly1305_open, xchacha20poly1305_seal,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::identity::{
    DeviceIdentity, DeviceList, IdentityError, Keyring, MAX_CT_BYTES, MAX_RECORD_CT_BYTES,
    closed_object, req_bin_exact, req_bin_range, req_str, req_u64, verify_obj,
};
use crate::types::{
    CommandEnvelope, CommandHeader, DiscoveryEnvelope, DiscoveryHeader, FrameEnvelope, FrameHeader,
    MAX_ENVELOPE_BYTES, MetaEnvelope, MetaHeader, PROTOCOL_VERSION, RecordEnvelope, RecordHeader,
};

// ---------------------------------------------------------------------------
// Discovery Envelopes (§11.5)
// ---------------------------------------------------------------------------

pub fn build_discovery<T: Serialize>(
    account: &str,
    author: &DeviceIdentity,
    seq: u64,
    key_id: &str,
    account_key: &[u8; 32],
    inventory: &T,
    nonce: Option<[u8; 24]>,
) -> Result<DiscoveryEnvelope, CryptoError> {
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = DiscoveryHeader {
        v: PROTOCOL_VERSION,
        t: "disc".to_owned(),
        account: account.to_owned(),
        author: author.device.clone(),
        seq,
        key: key_id.to_owned(),
        nonce: b64u(&nonce),
    };
    let aad = canonical_bytes(&header)?;
    let plain = canonical_bytes(inventory)?;
    let ct = xchacha20poly1305_seal(account_key, &nonce, &plain, &aad)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    let sig = ed25519_sign(&author.sign_seed, &digest);
    Ok(DiscoveryEnvelope {
        v: header.v,
        t: header.t,
        account: header.account,
        author: header.author,
        seq: header.seq,
        key: header.key,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    })
}

pub fn open_discovery<T: for<'de> Deserialize<'de>>(
    envelope: &DiscoveryEnvelope,
    author_sign_pub: &[u8; 32],
    account_key: &[u8; 32],
) -> Result<T, CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "disc" {
        return Err(CryptoError::InvalidEnvelope(
            "not a v0 discovery envelope".into(),
        ));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let aad = canonical_bytes(&header)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    if !ed25519_verify(author_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let nonce = from_b64u_fixed::<24>(&envelope.nonce)?;
    let plain = xchacha20poly1305_open(account_key, &nonce, &ct, &aad)?;
    Ok(serde_json::from_slice(&plain)?)
}

pub fn parse_discovery_envelope(raw: &Value) -> Result<DiscoveryEnvelope, IdentityError> {
    let o = closed_object(
        raw,
        "disc",
        &[
            "v", "t", "account", "author", "seq", "key", "nonce", "ct", "sig",
        ],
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

/// Verifies a discovery envelope against `list` and decrypts its inventory using `keyring`.
pub fn verify_and_open_discovery<T: for<'de> Deserialize<'de>>(
    raw: &Value,
    list: &DeviceList,
    keyring: &Keyring,
) -> Result<(DiscoveryEnvelope, T), IdentityError> {
    let env = verify_discovery_envelope(list, raw)?;
    let author = list.require_active(&env.author, None)?;
    let key = keyring.account_key(&env.key).ok_or_else(|| {
        IdentityError::new("missing_key", format!("missing account key {}", env.key))
    })?;
    let inventory = open_discovery(&env, &author.sign, key)?;
    Ok((env, inventory))
}

// ---------------------------------------------------------------------------
// Command Envelopes (§5.1)
// ---------------------------------------------------------------------------

pub fn build_command<T: Serialize>(
    from: &DeviceIdentity,
    to: &str,
    recipient_box_pub: &[u8; 32],
    id: &str,
    body: &T,
    nonce: Option<[u8; 24]>,
    ephemeral_secret: Option<[u8; 32]>,
) -> Result<CommandEnvelope, CryptoError> {
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = CommandHeader {
        v: PROTOCOL_VERSION,
        t: "cmd".to_owned(),
        to: to.to_owned(),
        from: from.device.clone(),
        id: id.to_owned(),
        nonce: b64u(&nonce),
    };
    let plain = canonical_bytes(body)?;
    let ct = match ephemeral_secret {
        Some(eph) => seal_box_with_ephemeral_key(recipient_box_pub, &plain, &eph)?,
        None => seal_box(recipient_box_pub, &plain)?,
    };
    let digest = signing_digest(&header, Some(&ct))?;
    let sig = ed25519_sign(&from.sign_seed, &digest);
    Ok(CommandEnvelope {
        v: header.v,
        t: header.t,
        to: header.to,
        from: header.from,
        id: header.id,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    })
}

pub fn open_command<T: for<'de> Deserialize<'de>>(
    envelope: &CommandEnvelope,
    sender_sign_pub: &[u8; 32],
    recipient: &DeviceIdentity,
) -> Result<T, CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "cmd" {
        return Err(CryptoError::InvalidEnvelope(
            "not a v0 command envelope".into(),
        ));
    }
    if envelope.to != recipient.device {
        return Err(CryptoError::InvalidEnvelope(format!(
            "command addressed to {}, not {}",
            envelope.to, recipient.device
        )));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let digest = signing_digest(&header, Some(&ct))?;
    if !ed25519_verify(sender_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let plain = open_sealed_box(&recipient.box_secret, &ct)?;
    Ok(serde_json::from_slice(&plain)?)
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
// Record Envelopes (§3.1)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub fn build_record<T: Serialize>(
    thread: &str,
    epoch: u64,
    seq: u64,
    prev: &[u8; 32],
    body: &T,
    key_id: &str,
    thread_key: &[u8; 32],
    writer: &DeviceIdentity,
    nonce: Option<[u8; 24]>,
) -> Result<(RecordEnvelope, [u8; 32]), CryptoError> {
    if seq < 1 {
        return Err(CryptoError::InvalidEnvelope("seq starts at 1".into()));
    }
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = RecordHeader {
        v: PROTOCOL_VERSION,
        t: "rec".to_owned(),
        thread: thread.to_owned(),
        epoch,
        seq,
        key: key_id.to_owned(),
        prev: b64u(prev),
        author: writer.device.clone(),
        nonce: b64u(&nonce),
    };
    let aad = canonical_bytes(&header)?;
    let plain = canonical_bytes(body)?;
    let ct = xchacha20poly1305_seal(thread_key, &nonce, &plain, &aad)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    let sig = ed25519_sign(&writer.sign_seed, &digest);
    let hash = record_hash_jcs(&aad, &ct, &sig);
    let env = RecordEnvelope {
        v: header.v,
        t: header.t,
        thread: header.thread,
        epoch: header.epoch,
        seq: header.seq,
        key: header.key,
        prev: header.prev,
        author: header.author,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    };
    Ok((env, hash))
}

pub fn open_record<T: for<'de> Deserialize<'de>>(
    envelope: &RecordEnvelope,
    writer_sign_pub: &[u8; 32],
    thread_key: &[u8; 32],
) -> Result<(T, [u8; 32]), CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "rec" {
        return Err(CryptoError::InvalidEnvelope(
            "not a v0 record envelope".into(),
        ));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let aad = canonical_bytes(&header)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    if !ed25519_verify(writer_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let nonce = from_b64u_fixed::<24>(&envelope.nonce)?;
    let plain = xchacha20poly1305_open(thread_key, &nonce, &ct, &aad)?;
    let hash = record_hash_jcs(&aad, &ct, &sig);
    Ok((serde_json::from_slice(&plain)?, hash))
}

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

// ---------------------------------------------------------------------------
// Frame Envelopes (§4)
// ---------------------------------------------------------------------------

pub fn build_frame<T: Serialize>(
    thread: &str,
    key_id: &str,
    thread_key: &[u8; 32],
    author: &DeviceIdentity,
    body: &T,
    nonce: Option<[u8; 24]>,
) -> Result<FrameEnvelope, CryptoError> {
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = FrameHeader {
        v: PROTOCOL_VERSION,
        t: "frm".to_owned(),
        thread: thread.to_owned(),
        author: author.device.clone(),
        key: key_id.to_owned(),
        nonce: b64u(&nonce),
    };
    let aad = canonical_bytes(&header)?;
    let plain = canonical_bytes(body)?;
    let ct = xchacha20poly1305_seal(thread_key, &nonce, &plain, &aad)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    let sig = ed25519_sign(&author.sign_seed, &digest);
    Ok(FrameEnvelope {
        v: header.v,
        t: header.t,
        thread: header.thread,
        author: header.author,
        key: header.key,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    })
}

pub fn open_frame<T: for<'de> Deserialize<'de>>(
    envelope: &FrameEnvelope,
    author_sign_pub: &[u8; 32],
    thread_key: &[u8; 32],
) -> Result<T, CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "frm" {
        return Err(CryptoError::InvalidEnvelope(
            "not a v0 frame envelope".into(),
        ));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let aad = canonical_bytes(&header)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    if !ed25519_verify(author_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let nonce = from_b64u_fixed::<24>(&envelope.nonce)?;
    let plain = xchacha20poly1305_open(thread_key, &nonce, &ct, &aad)?;
    Ok(serde_json::from_slice(&plain)?)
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

// ---------------------------------------------------------------------------
// Meta Envelopes (§6)
// ---------------------------------------------------------------------------

pub fn build_meta<T: Serialize>(
    thread: &str,
    key_id: &str,
    thread_key: &[u8; 32],
    author: &DeviceIdentity,
    body: &T,
    nonce: Option<[u8; 24]>,
) -> Result<MetaEnvelope, CryptoError> {
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = MetaHeader {
        v: PROTOCOL_VERSION,
        t: "meta".to_owned(),
        thread: thread.to_owned(),
        author: author.device.clone(),
        key: key_id.to_owned(),
        nonce: b64u(&nonce),
    };
    let aad = canonical_bytes(&header)?;
    let plain = canonical_bytes(body)?;
    let ct = xchacha20poly1305_seal(thread_key, &nonce, &plain, &aad)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    let sig = ed25519_sign(&author.sign_seed, &digest);
    Ok(MetaEnvelope {
        v: header.v,
        t: header.t,
        thread: header.thread,
        author: header.author,
        key: header.key,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    })
}

pub fn open_meta<T: for<'de> Deserialize<'de>>(
    envelope: &MetaEnvelope,
    author_sign_pub: &[u8; 32],
    thread_key: &[u8; 32],
) -> Result<T, CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "meta" {
        return Err(CryptoError::InvalidEnvelope(
            "not a v0 meta envelope".into(),
        ));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let aad = canonical_bytes(&header)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    if !ed25519_verify(author_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let nonce = from_b64u_fixed::<24>(&envelope.nonce)?;
    let plain = xchacha20poly1305_open(thread_key, &nonce, &ct, &aad)?;
    Ok(serde_json::from_slice(&plain)?)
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
// Relay Device / Recovery Authentication (§11.10)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelayAuthMode {
    Device,
    Recovery,
}

impl RelayAuthMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            RelayAuthMode::Device => "device",
            RelayAuthMode::Recovery => "recovery",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayAuthChallenge {
    pub nonce: String,
    pub relay: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayAuthMessage {
    pub v: u8,
    pub t: String,
    pub sig: String,
}

/// Protocol §11.10 relay authentication digest matching `apps/account/src/server.ts`.
pub fn relay_auth_digest(
    account: &str,
    device: &str,
    challenge: &RelayAuthChallenge,
    mode: RelayAuthMode,
) -> Result<[u8; 32], CryptoError> {
    let RelayAuthChallenge { nonce, relay, at } = challenge;
    let v = PROTOCOL_VERSION;
    // The root key of the account signs a statement of its own, which names no device.
    let statement = match mode {
        RelayAuthMode::Device => json!({
            "v": v, "t": "relay_auth", "relay": relay, "account": account, "device": device,
            "mode": mode.as_str(), "nonce": nonce, "at": at,
        }),
        RelayAuthMode::Recovery => json!({
            "v": v, "t": "relay_recovery_auth", "relay": relay, "account": account, "nonce": nonce, "at": at,
        }),
    };
    Ok(sha256_parts(&[&canonical_bytes(&statement)?]))
}

pub fn relay_auth_response(
    account: &str,
    device: &DeviceIdentity,
    challenge: &RelayAuthChallenge,
) -> Result<RelayAuthMessage, CryptoError> {
    let _ = from_b64u_fixed::<32>(&challenge.nonce)?;
    let digest = relay_auth_digest(account, &device.device, challenge, RelayAuthMode::Device)?;
    let sig = ed25519_sign(&device.sign_seed, &digest);
    Ok(RelayAuthMessage {
        v: PROTOCOL_VERSION,
        t: "auth".to_owned(),
        sig: b64u(&sig),
    })
}

#[cfg(test)]
mod relay_auth_tests {
    use super::*;

    /// `relay-auth.test.ts` reads the same file, and the server checks what is in it.
    #[test]
    fn the_statement_is_the_one_the_server_checks() {
        let cases = include_str!("../../../../../packages/protocol/src/relay-auth.cases.json");
        let cases: Vec<Value> = serde_json::from_str(cases).unwrap();
        assert_eq!(cases.len(), 2);
        for case in cases {
            let mode = if case["mode"] == "recovery" { RelayAuthMode::Recovery } else { RelayAuthMode::Device };
            let challenge = serde_json::from_value(case["challenge"].clone()).unwrap();
            let text = |key: &str| case[key].as_str().unwrap().to_owned();
            let digest = relay_auth_digest(&text("account"), &text("device"), &challenge, mode).unwrap();
            assert_eq!(b64u(&digest), text("digest"), "{}", case["mode"]);
        }
    }
}
