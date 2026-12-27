//! Which old enrollments of a computer a newer one replaced (`docs/protocol.md` §6.1.2). Each client writes one row and
//! copies into it what the others know, so removing a client loses nothing. The interface decides; this only keeps,
//! merges and sends.

use std::cmp::Ordering;

use bosun_crypto::canonical_bytes;
use bosun_protocol::require_account_settings_write_key;

use super::account_rows::{open, seal, Edit};
use super::*;

const FIELD: &str = "settings.machine.replacements";
pub(super) const SETTING_KEPT: &str = "machine_replacements.v0";
const SETTING_REVISION: &str = "machine_replacements_rev.v0";
const MAX_REPLACEMENTS: usize = 48;
const MAX_NOT_REPLACED_BY: usize = 4;
/// A clock further ahead than this does not count yet.
const MAX_SKEW_MS: u64 = 5 * 60_000;
const MAX_TIME_MS: u64 = 9_007_199_254_740_991;

/// One decision about an old enrollment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachineReplacement {
    /// The enrollment that took over. `None` when none did or that was withdrawn.
    pub by: Option<String>,
    /// When this was decided, in ms. The newest decision counts.
    #[serde(default)]
    pub at: u64,
    /// The person said so.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sure: bool,
    /// Enrollments that the person said are another computer.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub not: Vec<String>,
}

pub type Replacements = std::collections::BTreeMap<String, MachineReplacement>;

fn is_id(id: &str) -> bool {
    id.strip_prefix("dev_").is_some_and(|rest| {
        (1..=60).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

impl MachineReplacement {
    fn is_valid(&self, old: &str) -> bool {
        is_id(old)
            && self.by.as_deref().is_none_or(|by| is_id(by) && by != old)
            && self.at <= MAX_TIME_MS
            && self.not.len() <= MAX_NOT_REPLACED_BY
            && self.not.iter().all(|id| is_id(id))
    }

    /// The same order on every client, also for two decisions of one moment.
    fn compare(&self, other: &Self) -> Ordering {
        let text = |entry: &Self| canonical_bytes(&json!(entry)).unwrap_or_default();
        self.at.cmp(&other.at).then_with(|| text(self).cmp(&text(other)))
    }
}

/// Entries that this version cannot read are passed over.
fn read(value: &Value) -> Replacements {
    value
        .as_object()
        .into_iter()
        .flatten()
        .take(MAX_REPLACEMENTS)
        .filter(|(_, raw)| raw.as_object().is_some_and(|raw| raw.contains_key("by") && raw.contains_key("at")))
        .filter_map(|(old, raw)| Some((old.clone(), MachineReplacement::deserialize(raw).ok()?)))
        .filter(|(old, entry)| entry.is_valid(old))
        .collect()
}

fn merge<'a>(maps: impl IntoIterator<Item = &'a Replacements>, now: u64) -> Replacements {
    let mut out = Replacements::new();
    for (old, entry) in maps.into_iter().flatten() {
        if entry.at <= now + MAX_SKEW_MS && out.get(old).is_none_or(|known| entry.compare(known).is_gt()) {
            out.insert(old.clone(), entry.clone());
        }
    }
    out
}

struct Row {
    key: String,
    rev: u64,
    at: (u64, u64),
    entries: Replacements,
}

#[derive(Default)]
pub(super) struct MachineReplacements {
    rows: HashMap<String, Row>,
    /// What this client last knew, also from before the rows arrived.
    kept: Replacements,
}

impl MachineReplacements {
    /// Reads a row that `device_profiles` verified. Whether it was one of these.
    pub(super) fn take(&mut self, raw: &Value, author: &str, key: &str, rev: u64, secret: &[u8; 32]) -> bool {
        let Some(edit) = open(raw, author, key, FIELD, secret) else { return false };
        let Some(entries) = edit.value.get("entries").filter(|entries| entries.is_object()) else { return true };
        // Revisions start again under a new account key.
        let newer = self.rows.get(author).is_none_or(|known| if known.key == key { rev > known.rev } else { edit.at > known.at });
        if newer {
            self.rows.insert(author.to_owned(), Row { key: key.to_owned(), rev, at: edit.at, entries: read(entries) });
        }
        true
    }

    fn merged(&self, list: &DeviceList, now: u64) -> Replacements {
        let rows = self.rows.iter()
            .filter(|(author, _)| list.require_active(author, Some(DeviceRole::Client)).is_ok())
            .map(|(_, row)| &row.entries);
        merge(std::iter::once(&self.kept).chain(rows), now)
    }
}

fn now_ms() -> u64 {
    Utc::now().timestamp_millis().max(0) as u64
}

/// Puts the decisions where the interface reads them.
pub(super) fn show(d: &mut EngineData) {
    d.state.settings.machine_replacements =
        d.device_list.as_ref().map(|list| d.machine_replacements.merged(list, now_ms())).unwrap_or_default();
}

/// Known before the account is reached, so an old enrollment does not show for a moment.
pub(super) fn restore(d: &mut EngineData, kept: Option<Value>) {
    d.machine_replacements.kept = kept.as_ref().map(read).unwrap_or_default();
    show(d);
}

fn keep(replacements: &mut MachineReplacements, store: &Mutex<Option<LocalStore>>, account: &str, known: Replacements) {
    if known != replacements.kept {
        persist_account_setting(store, account, SETTING_KEPT, json!(known));
        replacements.kept = known;
    }
}

/// Keeps what is known for the next start, and copies it into the row of this client. The caller has read every row.
pub(super) fn settle(
    d: &mut EngineData,
    store: &Mutex<Option<LocalStore>>,
    out: &mut Vec<(RelayHandle, OutboundSyncAction)>,
) {
    show(d);
    let (Some(list), Some(keyring), Some(rh)) = (d.device_list.as_ref(), d.keyring.as_ref(), d.relay_handle.clone()) else {
        return;
    };
    let now = now_ms();
    let known = d.machine_replacements.merged(list, now);
    let account = list.account().to_owned();
    keep(&mut d.machine_replacements, store, &account, known.clone());
    let Ok(key) = require_account_settings_write_key(list) else { return };
    let Some(secret) = keyring.account_key(key) else { return };
    let mut newest: Vec<_> = known.into_iter()
        .filter(|(old, _)| list.get(old).is_some_and(|device| device.role == DeviceRole::Machine))
        .collect();
    newest.sort_by_key(|(_, entry)| std::cmp::Reverse(entry.at));
    newest.truncate(MAX_REPLACEMENTS);
    let entries: Replacements = newest.into_iter().collect();
    let own = d.machine_replacements.rows.get(&d.identity.device).filter(|row| row.key == key);
    if own.map_or(entries.is_empty(), |row| row.entries == entries) {
        return;
    }
    // The revision is stored before it is sent, so it is never used twice.
    let used = store.lock().ok().and_then(|store| {
        let stored = store.as_ref()?.get_setting(Some(&account), SETTING_REVISION).ok()??;
        (stored["key"] == key).then(|| stored["rev"].as_u64()).flatten()
    });
    let rev = own.map_or(0, |row| row.rev).max(used.unwrap_or(0)) + 1;
    let edit = Edit { value: json!({ "entries": entries }), at: (now, 0) };
    let Some(raw) = seal(list, &d.identity, FIELD, &edit, (key, secret), rev) else { return };
    persist_account_setting(store, &account, SETTING_REVISION, json!({ "key": key, "rev": rev }));
    let row = Row { key: key.to_owned(), rev, at: edit.at, entries };
    d.machine_replacements.rows.insert(d.identity.device.clone(), row);
    out.push((rh, OutboundSyncAction::SendRaw { raw }));
}

impl ClientEngine {
    pub(super) async fn replace_machines(&self, changes: Replacements) -> Result<(), EngineError> {
        if !changes.iter().all(|(old, entry)| entry.is_valid(old)) {
            return Err(EngineError::InvalidInput("unsupported machine replacement".into()));
        }
        let outbound = self.mutate(|d| {
            // `usage_limit` is there once the settings of the account were read.
            if d.state.connection_state != ConnectionState::Connected || d.state.settings.usage_limit.is_none() {
                return Err(EngineError::CommandRejected("offline".into()));
            }
            let Some(list) = d.device_list.as_ref() else { return Err(EngineError::CommandRejected("offline".into())) };
            let now = now_ms();
            let known = d.machine_replacements.merged(list, now);
            let changes = changes.into_iter().map(|(old, entry)| {
                let at = known.get(&old).map_or(now, |known| now.max(known.at + 1));
                (old, MachineReplacement { at, ..entry })
            }).collect();
            let kept = merge([&known, &changes], now + MAX_SKEW_MS);
            keep(&mut d.machine_replacements, &self.inner.store, list.account(), kept);
            let mut outbound = Vec::new();
            settle(d, &self.inner.store, &mut outbound);
            Ok(outbound)
        })?;
        for (relay, action) in outbound {
            if let OutboundSyncAction::SendRaw { raw } = action {
                relay.submit_command_raw(raw).await?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bosun_protocol::create_local_identity_bundle;

    /// Written by `sealMachineReplacements` in `packages/identity`, under its fixture key.
    const FROM_TYPESCRIPT: &str = r#"{"v":0,"t":"acct","account":"acc_gb5ul3jgjppyqglcjs3ltasdu4","key":"k1","slot":"slt_3dfnwdct34rpwjyebq6n5iy2i2","author":"dev_gr2q7gf5lh6pzfdnurnkvputhp","rev":3,"nonce":"LcudoLwp8hPxWhM4zKXxRuuM-UdlOUNC","ct":"RdFX7oGXGB_n0CA_9IaxrDhgHB9MEbhjR9tPYD2ijuFBmcMZwNy3WNAIRHkaSFHSDd2f-PPc7HxxB2KX14Vjnj1zh3Q2wn7luHWnqwmvEUfYhMc_BtiVxunD2tEW3VbJijK5YkoN4Wh9J8Cjg6t2YPkUyBAg-1xk0go8nNbyh2Ic5qJeiFfqbSL1oRfdKbZMsX--EyO13bWKsbnnEykoEgNksf5dZuyGKeSTnHaBxZ7OxU9Wgn9Qx_j6ABH0e8F8m23RzGZ1Ag9GSnVqpJrSXDtNFKGq0aw3I7eYzG36qdw-jKMw9nBYAhGJEiCPXnF6YHRFVmDxvEk38Nd9rvpdU-M6DKpPame1bXKtNlnz2caAp7BYgmmJ6c9F9DvXAYiKZgAABXN66U9CgbyS3D2SQMI4q6XCI7Jhj157r7h8K_0qa3cUXmzIR93Dml0N_M44eJ98hj2TPa2YUUIY2hqtHApssFiUvl87U6M","sig":"xg3RcVE_AweUyQLKf2Wphqn0ldtLJM549xb2AV2BRHzs6t-nojbxMFVVgA6NsEqb3UqkwD9E1se2VV0QlYPnAg"}"#;
    const AT: u64 = 1_795_574_000_000;
    const MINI: &str = "dev_wyxim75c6m5p4ywv22ywilqweh";
    const VM: &str = "dev_yw4ub3j7mxbzdfs55auv7rosl5";

    fn entry(by: Option<&str>, at: u64) -> MachineReplacement {
        MachineReplacement { by: by.map(Into::into), at, sure: false, not: Vec::new() }
    }

    #[test]
    fn a_row_written_by_the_web_client_opens() {
        let raw: Value = serde_json::from_str(FROM_TYPESCRIPT).unwrap();
        let author = raw["author"].as_str().unwrap();
        let mut known = MachineReplacements::default();
        assert!(!known.take(&raw, author, "k1", 3, &[0x43; 32]));
        assert!(known.take(&raw, author, "k1", 3, &[0x42; 32]));
        let expected = Replacements::from([
            (VM.into(), MachineReplacement { sure: true, ..entry(Some(MINI), AT) }),
            (MINI.into(), MachineReplacement { not: vec![VM.into()], ..entry(None, AT + 1) }),
        ]);
        assert_eq!(known.rows[author].entries, expected);
        assert_eq!(read(&json!(expected)), expected);
    }

    #[test]
    fn the_newest_decision_counts_in_any_order() {
        let map = |entry: MachineReplacement| Replacements::from([(VM.to_owned(), entry)]);
        let (first, last) = (map(entry(Some(MINI), AT)), map(entry(None, AT + 5)));
        assert_eq!(merge([&first, &last], AT), last);
        assert_eq!(merge([&last, &first], AT), last);
        let same = map(MachineReplacement { sure: true, ..entry(Some(MINI), AT) });
        assert_eq!(merge([&first, &same], AT), merge([&same, &first], AT));
        // A clock far ahead does not decide.
        assert_eq!(merge([&first, &map(entry(None, AT + MAX_SKEW_MS + 1))], AT), first);
    }

    #[test]
    fn only_active_clients_count_and_entries_that_make_no_sense_are_passed_over() {
        let (machine, client) = (create_device(DeviceRole::Machine), create_device(DeviceRole::Client));
        let bundle = create_local_identity_bundle(&machine, Some(client.clone()), AT).unwrap();
        let list = DeviceList::verify(&bundle.account, &bundle.entries, None).unwrap();
        let row = |entry| Row { key: "k1".into(), rev: 1, at: (AT, 0), entries: Replacements::from([(VM.to_owned(), entry)]) };
        let mut known = MachineReplacements::default();
        known.rows.insert(client.device.clone(), row(entry(Some(MINI), AT)));
        known.rows.insert(machine.device.clone(), row(entry(None, AT + 1)));
        known.rows.insert("dev_gone".into(), row(entry(None, AT + 2)));
        assert_eq!(known.merged(&list, AT)[VM], entry(Some(MINI), AT));

        let read = read(&json!({
            VM: { "by": MINI, "at": AT, "later": "x" }, "dev_self": { "by": "dev_self", "at": 1 }, "name": { "by": null, "at": 1 },
            "dev_a": { "by": "mini", "at": 1 }, "dev_b": { "by": null, "at": -1 }, "dev_c": { "by": null, "at": 1, "not": ["x"] },
            "dev_d": null, "dev_e": { "at": 1 }, "dev_f": { "by": null },
        }));
        assert_eq!(read, Replacements::from([(VM.into(), entry(Some(MINI), AT))]));
    }
}
