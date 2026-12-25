//! Names of the account's clients (`docs/protocol.md` §6.1.1). Each client writes its own, encrypted under
//! the account key, so the relay never sees them.

use bosun_crypto::{base32_encode, canonical_bytes, from_b64u, from_b64u_fixed, hkdf_sha256, hmac_sha256, xchacha20poly1305_open, xchacha20poly1305_seal};
use bosun_protocol::{require_account_settings_write_key, verify_account_setting_envelope};

use super::*;
use crate::device_name::{computer_name, is_safe_display_name, platform_label};

const FIELD: &str = "settings.device.profile";
const SETTING_REVISION: &str = "device_profile_rev.v0";
const MAX_WAITING: usize = 4_096;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Profile {
    pub(super) name: String,
    pub(super) platform: String,
}

impl Profile {
    pub(super) fn own() -> Self {
        Self { name: computer_name(), platform: platform_label().to_owned() }
    }

    fn is_valid(&self) -> bool {
        [&self.name, &self.platform].into_iter().all(|text| text.trim() == text && is_safe_display_name(text))
    }
}

struct Row {
    key: String,
    rev: u64,
    at: (u64, u64),
    profile: Profile,
}

#[derive(Default)]
pub(super) struct DeviceProfiles {
    rows: HashMap<String, Row>,
    /// Rows whose account key has not arrived yet.
    waiting: Vec<Value>,
    cursors: HashSet<String>,
    /// This connection has read every row, so a missing own name really is missing.
    read: bool,
}

impl DeviceProfiles {
    pub(super) fn get(&self, device: &str) -> Option<&Profile> {
        self.rows.get(device).map(|row| &row.profile)
    }

    fn insert(&mut self, device: String, row: Row) {
        let newer = self.rows.get(&device).is_none_or(|known| {
            // Revisions start again under a new account key.
            if known.key == row.key { row.rev > known.rev } else { row.at > known.at }
        });
        if newer {
            self.rows.insert(device, row);
        }
    }
}

pub(super) fn request(d: &mut EngineData, out: &mut Vec<(RelayHandle, OutboundSyncAction)>) {
    d.device_profiles.read = false;
    d.device_profiles.cursors.clear();
    request_page(d, None, out);
}

fn request_page(d: &EngineData, after: Option<&str>, out: &mut Vec<(RelayHandle, OutboundSyncAction)>) {
    // Only an account has other clients to name.
    if !matches!(d.state.auth_state, AuthState::SignedIn { .. }) {
        return;
    }
    if let (Some(rh), Some(list)) = (d.relay_handle.clone(), d.device_list.as_ref()) {
        let mut raw = json!({ "v": 0, "t": "accts", "account": list.account() });
        if let Some(after) = after {
            raw["after"] = json!(after);
        }
        out.push((rh, OutboundSyncAction::SendRaw { raw }));
    }
}

/// Takes one `acct` row or `accts_end`.
pub(super) fn receive(
    d: &mut EngineData,
    store: &Mutex<Option<LocalStore>>,
    raw: Value,
    out: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    if raw["t"] == "acct" {
        take(d, raw);
        return;
    }
    if d.device_list.as_ref().is_none_or(|list| raw["account"] != list.account()) {
        return;
    }
    if raw["more"] == false {
        d.device_profiles.read = true;
        settle(d, store, out);
    } else if let Some(next) = raw["next"].as_str().filter(|next| !next.is_empty())
        && d.device_profiles.cursors.insert(next.to_owned())
    {
        request_page(d, Some(next), out);
    }
}

fn take(d: &mut EngineData, raw: Value) {
    let (Some(list), Some(keyring)) = (d.device_list.as_ref(), d.keyring.as_ref()) else {
        return;
    };
    let Ok(envelope) = verify_account_setting_envelope(list, &raw) else {
        return;
    };
    let Some(secret) = keyring.account_key(&envelope.key) else {
        if d.device_profiles.waiting.len() < MAX_WAITING {
            d.device_profiles.waiting.push(raw);
        }
        return;
    };
    if let Some(row) = open(&raw, &envelope.author, &envelope.key, envelope.rev, secret) {
        d.device_profiles.insert(envelope.author, row);
    }
}

/// Reads rows that waited for a key, and tells the account what this computer is called.
pub(super) fn settle(
    d: &mut EngineData,
    store: &Mutex<Option<LocalStore>>,
    out: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    for raw in std::mem::take(&mut d.device_profiles.waiting) {
        take(d, raw);
    }
    if !d.device_profiles.read || d.local_device_revoked {
        return;
    }
    let (Some(list), Some(keyring), Some(rh)) =
        (d.device_list.as_ref(), d.keyring.as_ref(), d.relay_handle.clone())
    else {
        return;
    };
    let Ok(key) = require_account_settings_write_key(list) else {
        return;
    };
    let Some(secret) = keyring.account_key(key) else {
        return;
    };
    let profile = Profile::own();
    let known = d.device_profiles.rows.get(&d.identity.device).filter(|row| row.key == key);
    if known.is_some_and(|row| row.profile == profile) {
        return;
    }
    // The revision is stored before it is sent, so it is never used twice.
    let account = list.account().to_owned();
    let used = store.lock().ok().and_then(|store| {
        let stored = store.as_ref()?.get_setting(Some(&account), SETTING_REVISION).ok()??;
        (stored["key"] == key).then(|| stored["rev"].as_u64()).flatten()
    });
    let rev = known.map_or(0, |row| row.rev).max(used.unwrap_or(0)) + 1;
    let now = Utc::now().timestamp_millis().max(0) as u64;
    let Some(raw) = seal(list, &d.identity, &profile, key, secret, rev, now) else {
        return;
    };
    persist_account_setting(store, &account, SETTING_REVISION, json!({ "key": key, "rev": rev }));
    out.push((rh, OutboundSyncAction::SendRaw { raw: raw.clone() }));
    take(d, raw);
}

fn slot(secret: &[u8; 32], key: &str) -> Option<String> {
    let slot_key = hkdf_sha256(secret, b"bosun/acct-slot/v0", key.as_bytes(), 32).ok()?;
    Some(format!("slt_{}", &base32_encode(&hmac_sha256(&slot_key, FIELD.as_bytes()))[..26]))
}

fn header_of(raw: &Value) -> Option<Value> {
    let mut header = raw.as_object()?.clone();
    header.remove("ct");
    header.remove("sig");
    Some(Value::Object(header))
}

/// The caller has verified the envelope.
fn open(raw: &Value, author: &str, key: &str, rev: u64, secret: &[u8; 32]) -> Option<Row> {
    if raw["slot"].as_str()? != slot(secret, key)? {
        return None;
    }
    let plaintext = xchacha20poly1305_open(
        secret,
        &from_b64u_fixed::<24>(raw["nonce"].as_str()?).ok()?,
        &from_b64u(raw["ct"].as_str()?).ok()?,
        &canonical_bytes(&header_of(raw)?).ok()?,
    )
    .ok()?;
    let body: Value = serde_json::from_slice(&plaintext).ok()?;
    let (fields, clock) = (body.as_object()?, body["hlc"].as_object()?);
    if canonical_bytes(&body).ok()? != plaintext
        || fields.len() != 3
        || body["field"] != FIELD
        || clock.len() != 3
        || body["hlc"]["dev"] != author
    {
        return None;
    }
    let at = (body["hlc"]["wall"].as_u64()?, body["hlc"]["n"].as_u64()?);
    let profile = Profile::deserialize(&body["value"]).ok().filter(Profile::is_valid)?;
    Some(Row { key: key.to_owned(), rev, at, profile })
}

fn seal(
    list: &DeviceList,
    author: &DeviceIdentity,
    profile: &Profile,
    key: &str,
    secret: &[u8; 32],
    rev: u64,
    now: u64,
) -> Option<Value> {
    if !profile.is_valid() {
        return None;
    }
    let nonce = random_bytes::<24>();
    let mut envelope = json!({
        "v": 0, "t": "acct", "account": list.account(), "key": key, "slot": slot(secret, key)?,
        "author": author.device, "rev": rev, "nonce": b64u(&nonce),
    });
    let body = json!({
        "field": FIELD,
        "value": profile,
        "hlc": { "wall": now, "n": 0, "dev": author.device },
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

#[cfg(test)]
mod tests {
    use super::*;
    use bosun_protocol::create_local_identity_bundle;

    /// Written by `sealDeviceProfile` in `packages/identity`, under its fixture key.
    const FROM_TYPESCRIPT: &str = r#"{"v":0,"t":"acct","account":"acc_gb5ul3jgjppyqglcjs3ltasdu4","key":"k1","slot":"slt_6jp7grgfe44vtdk6kxpwxn27zg","author":"dev_gr2q7gf5lh6pzfdnurnkvputhp","rev":3,"nonce":"CRCFO2L_4M483ulihF46iIizrIGcol6B","ct":"eyAdBZOdfuLGd0VViet7Ve-E3LGyGp8zFk_OscK0qRg8V_0yuTvrOnQ5VtzfhWOepmUcR8WRaSfuTsUHTq_f62pJm8EWFlUedRmnJadlTelKQNJc8f4lW--xlV3_IZJ9ksKMlKKItaKfoUBhQ8F5BK0_l9uQZh2Eanfzp237mgKlA5b6Mmzd8yEpMNGqbsri16UYFmI_yCVYjo4XjTi-lQQWBLhLcw5POYbTM3QN_C40Cw","sig":"Ny_52J7mxvowH3ZouAqYcic3KvnuwXPdzd-5v-3vb-asq9zwLRjWRwbA5ms6BitsTFzf2dHW0CEsjDVq2ei5BQ"}"#;

    #[test]
    fn a_name_written_by_the_web_client_opens() {
        let raw: Value = serde_json::from_str(FROM_TYPESCRIPT).unwrap();
        let author = raw["author"].as_str().unwrap();
        let row = open(&raw, author, "k1", 3, &[0x42; 32]).unwrap();
        assert_eq!(row.profile, Profile { name: "小明的 iPhone".into(), platform: "iOS".into() });
        assert!(open(&raw, "dev_someone_else", "k1", 3, &[0x42; 32]).is_none());
        assert!(open(&raw, author, "k1", 3, &[0x43; 32]).is_none());
    }

    #[test]
    fn a_name_is_sealed_bounded_and_only_from_an_active_client() {
        let (machine, client) = (create_device(DeviceRole::Machine), create_device(DeviceRole::Client));
        let bundle = create_local_identity_bundle(&machine, Some(client.clone()), 1_765_300_000_000).unwrap();
        let list = DeviceList::verify(&bundle.account, &bundle.entries, None).unwrap();
        let secret = &bundle.account_key_secret;
        let write = |author: &DeviceIdentity, name: &str| {
            let profile = Profile { name: name.into(), platform: "macOS".into() };
            seal(&list, author, &profile, "k1", secret, 1, 5)
        };
        let raw = write(&client, "Studio").unwrap();
        assert!(!raw.to_string().contains("Studio") && !raw.to_string().contains("macOS"));
        assert_eq!(open(&raw, &client.device, "k1", 1, secret).unwrap().profile.name, "Studio");
        assert!(write(&machine, "Studio").is_none());
        for bad in ["", " Studio", "a\u{202e}b", &"x".repeat(257)] {
            assert!(write(&client, bad).is_none());
        }
    }

    #[test]
    fn revisions_only_count_within_one_account_key() {
        let mut names = DeviceProfiles::default();
        let mut take = |key: &str, rev, at, name: &str| {
            let profile = Profile { name: name.into(), platform: "macOS".into() };
            names.insert("dev_a".into(), Row { key: key.into(), rev, at: (at, 0), profile });
            names.get("dev_a").unwrap().name.clone()
        };
        assert_eq!(take("k1", 2, 20, "new"), "new");
        assert_eq!(take("k1", 1, 30, "old"), "new");
        assert_eq!(take("k2", 1, 40, "newer"), "newer");
        assert_eq!(take("k1", 9, 35, "old"), "newer");
    }
}
