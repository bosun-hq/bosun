//! Choices of the account that every client can change: what happens when work reaches a usage limit, which each
//! machine follows too, and where files go. The newest change counts.

use bosun_protocol::require_account_settings_write_key;

use super::account_rows::{open, seal, Edit};
use super::*;
use crate::state::{UsageLimitChoice, WebsiteChoice};

const ON_LIMIT: &str = "settings.chat.usageLimit.onLimit";
/// Whether `ON_LIMIT` counts for subtasks too. It does when unset.
const SUBTASKS: &str = "settings.chat.usageLimit.subtasks";
pub(super) const OWN_STORAGE: &str = "settings.storage.s3";
/// `{ v: 1, auto, key? }`. Pages of agents go public when it is unset.
const WEBSITE: &str = "settings.publish.web";
const FIELDS: [&str; 4] = [ON_LIMIT, SUBTASKS, OWN_STORAGE, WEBSITE];
const SETTING_REVISIONS: &str = "account_choice_revs.v0";
/// A clock further ahead than this does not count yet.
const MAX_SKEW_MS: u64 = 5 * 60_000;

#[derive(Default)]
pub(super) struct AccountChoices {
    /// The newest edit of each field by each client.
    edits: HashMap<(&'static str, String), Edit>,
}

impl AccountChoices {
    /// Reads a row that `device_profiles` verified.
    pub(super) fn take(&mut self, raw: &Value, author: &str, key: &str, secret: &[u8; 32]) {
        for field in FIELDS {
            let Some(edit) = open(raw, author, key, field, secret) else { continue };
            let known = self.edits.get(&(field, author.to_owned()));
            if known.is_none_or(|known| known.at < edit.at) {
                self.edits.insert((field, author.to_owned()), edit);
            }
        }
    }

    fn newest(&self, list: &DeviceList, field: &str, now: u64) -> Option<&Edit> {
        self.edits
            .iter()
            .filter(|((name, author), edit)| {
                *name == field && edit.at.0 <= now + MAX_SKEW_MS && list.require_active(author, Some(DeviceRole::Client)).is_ok()
            })
            .max_by(|((_, a), x), ((_, b), y)| (x.at, a).cmp(&(y.at, b)))
            .map(|(_, edit)| edit)
    }

    pub(super) fn value(&self, list: &DeviceList, field: &str) -> Option<&Value> {
        self.newest(list, field, now_ms()).map(|edit| &edit.value)
    }

    fn view(&self, list: &DeviceList) -> UsageLimitChoice {
        let value = |field: &str| self.value(list, field);
        UsageLimitChoice {
            on_limit: if value(ON_LIMIT).is_some_and(|on| on == "auto") { "auto" } else { "ask" }.to_owned(),
            subtasks: value(SUBTASKS).is_none_or(|on| on != "off"),
        }
    }
}

fn is_website_key(key: &str) -> bool {
    (16..=256).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// What a newer version wrote counts as no.
fn website(value: Option<&Value>) -> (bool, Option<String>) {
    let Some(value) = value.filter(|value| !value.is_null()) else { return (true, None) };
    let key = &value["key"];
    match (value["v"].as_u64(), value["auto"].as_bool()) {
        (Some(1), Some(auto)) if key.is_null() || key.as_str().is_some_and(is_website_key) => (auto, key.as_str().map(str::to_owned)),
        _ => (false, None),
    }
}

/// The account's own key for here.now, which pages that go out by themselves use too. An error when nobody can say yet
/// whether there is one.
pub(super) fn website_key(d: &EngineData) -> Result<Option<String>, ()> {
    // It is set once every setting of the account was read.
    let (Some(list), Some(_)) = (d.device_list.as_ref(), &d.state.settings.website) else { return Err(()) };
    website_key_in(d.account_choices.value(list, WEBSITE), d.device_profiles.has_unread())
}

/// `unread`: a setting came that this device cannot open yet. It can be a newer one than `value`, with a key.
fn website_key_in(value: Option<&Value>, unread: bool) -> Result<Option<String>, ()> {
    let key = website(value).1;
    let known = value.is_none_or(|value| value.is_null() || (value["v"] == 1 && value["key"].is_null()));
    if key.is_none() && (unread || !known) { Err(()) } else { Ok(key) }
}

/// Puts the choices where the interface reads them.
pub(super) fn show(d: &mut EngineData) {
    d.state.settings.usage_limit = d.device_list.as_ref().map(|list| d.account_choices.view(list));
    d.state.settings.website = d.device_list.as_ref().map(|list| {
        let (auto, key) = website(d.account_choices.value(list, WEBSITE));
        WebsiteChoice { auto, own_key: key.is_some() }
    });
    d.state.settings.storage = Some(user_storage::view(d));
}

fn now_ms() -> u64 {
    Utc::now().timestamp_millis().max(0) as u64
}

impl ClientEngine {
    pub(super) async fn set_usage_limit_choice(&self, on_limit: Option<&str>, subtasks: Option<bool>) -> Result<(), EngineError> {
        if on_limit.is_some_and(|on| !matches!(on, "ask" | "auto")) {
            return Err(EngineError::InvalidInput("unsupported choice".into()));
        }
        let changes = [(ON_LIMIT, on_limit), (SUBTASKS, subtasks.map(|on| if on { "on" } else { "off" }))];
        for (field, value) in changes {
            if let Some(value) = value {
                self.publish_choice(field, json!(value)).await?;
            }
        }
        Ok(())
    }

    pub(super) async fn set_website_choice(&self, auto: Option<bool>, key: Option<String>) -> Result<(), EngineError> {
        let (was_auto, was_key) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            website(d.device_list.as_ref().and_then(|list| d.account_choices.value(list, WEBSITE)))
        };
        let key = key.map_or(was_key, |key| Some(key).filter(|key| !key.is_empty()));
        if key.as_deref().is_some_and(|key| !is_website_key(key)) {
            return Err(EngineError::InvalidInput("unsupported key".into()));
        }
        let mut value = json!({ "v": 1, "auto": auto.unwrap_or(was_auto) });
        if let Some(key) = key {
            value["key"] = json!(key);
        }
        self.publish_choice(WEBSITE, value).await
    }

    pub(super) async fn publish_choice(&self, field: &'static str, value: Value) -> Result<(), EngineError> {
        let (relay, raw) = self.mutate(|d| {
            let offline = || EngineError::CommandRejected("offline".into());
            if d.state.connection_state != ConnectionState::Connected || d.state.settings.usage_limit.is_none() {
                return Err(offline());
            }
            let list = d.device_list.as_ref().ok_or_else(offline)?;
            let relay = d.relay_handle.clone().ok_or_else(offline)?;
            let key = require_account_settings_write_key(list).map_err(|e| EngineError::CommandRejected(e.code().to_owned()))?.to_owned();
            let secret = *d.keyring.as_ref().and_then(|keys| keys.account_key(&key)).ok_or_else(offline)?;
            let account = list.account().to_owned();
            // The revision is stored before it is sent, so it is never used twice.
            let slot = format!("{key}/{field}");
            let mut revisions = self.inner.store.lock().ok()
                .and_then(|store| store.as_ref()?.get_setting(Some(&account), SETTING_REVISIONS).ok()?)
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            let rev = revisions[&slot].as_u64().unwrap_or(0) + 1;
            revisions[&slot] = json!(rev);
            persist_account_setting(&self.inner.store, &account, SETTING_REVISIONS, revisions);
            let now = now_ms();
            let before = d.account_choices.newest(list, field, now).map(|edit| edit.at);
            let at = before.filter(|at| at.0 >= now).map_or((now, 0), |(wall, n)| (wall, n + 1));
            let raw = seal(list, &d.identity, field, &Edit { value, at }, (&key, &secret), rev)
                .ok_or_else(|| EngineError::CommandRejected("denied".into()))?;
            d.account_choices.take(&raw, &d.identity.device, &key, &secret);
            show(d);
            Ok((relay, raw))
        })?;
        relay.submit_command_raw(raw).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bosun_protocol::create_local_identity_bundle;

    #[test]
    fn a_page_goes_public_unless_the_account_said_no() {
        let key = "k".repeat(16);
        assert_eq!(website(None), (true, None));
        assert_eq!(website(Some(&json!({ "v": 1, "auto": false, "key": key }))), (false, Some(key)));
        for unknown in [json!({ "v": 2, "auto": true }), json!({ "v": 1, "auto": true, "key": "short" })] {
            assert_eq!(website(Some(&unknown)), (false, None));
        }
    }

    #[test]
    fn no_key_is_certain_only_when_every_setting_was_read() {
        let key = "k".repeat(16);
        let (none, own) = (json!({ "v": 1, "auto": false }), json!({ "v": 1, "auto": true, "key": key }));
        for value in [None, Some(&Value::Null), Some(&none)] {
            assert_eq!(website_key_in(value, false), Ok(None));
            assert_eq!(website_key_in(value, true), Err(()), "a newer one can have a key: {value:?}");
        }
        for unread in [false, true] {
            assert_eq!(website_key_in(Some(&own), unread), Ok(Some(key.clone())));
            for odd in [json!({ "v": 2, "auto": true }), json!({ "v": 1, "auto": true, "key": "short" })] {
                assert_eq!(website_key_in(Some(&odd), unread), Err(()));
            }
        }
    }

    #[test]
    fn the_newest_change_of_an_active_client_counts() {
        let (machine, client) = (create_device(DeviceRole::Machine), create_device(DeviceRole::Client));
        let bundle = create_local_identity_bundle(&machine, Some(client.clone()), 1_765_300_000_000).unwrap();
        let list = DeviceList::verify(&bundle.account, &bundle.entries, None).unwrap();
        let key = ("k1", &bundle.account_key_secret);
        let mut choices = AccountChoices::default();
        let mut write = |field: &'static str, value: &str, wall, rev| {
            let raw = seal(&list, &client, field, &Edit { value: json!(value), at: (wall, 0) }, key, rev).unwrap();
            assert!(!raw.to_string().contains("usageLimit"));
            choices.take(&raw, &client.device, key.0, key.1);
            let UsageLimitChoice { on_limit, subtasks } = choices.view(&list);
            (on_limit, subtasks)
        };
        assert_eq!(write(ON_LIMIT, "auto", 20, 1), ("auto".into(), true));
        assert_eq!(write(ON_LIMIT, "ask", 10, 2), ("auto".into(), true), "an older edit that arrives late");
        assert_eq!(write(SUBTASKS, "off", 30, 1), ("auto".into(), false));
        assert_eq!(write(ON_LIMIT, "ask", now_ms() + 2 * MAX_SKEW_MS, 3), ("ask".into(), false), "a clock far ahead hides the client's older edit");
    }
}
