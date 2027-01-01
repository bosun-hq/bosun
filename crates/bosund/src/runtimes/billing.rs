//! Which account pays for a turn (§5.14), matching `apps/bosund/src/billing/dispatch.ts`.
//!
//! The process that receives the turn says how it is signed in, right before the turn is sent.
//! Bosun never moves a thread from the subscription to an API key, or back, by itself.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

use super::{AdapterError, SessionLoss};
use crate::protocol::RuntimeId;
use crate::prs::{MachinePreferencesStore, RuntimeBillingMode};
use crate::store::EventStore;
use crate::thread_ops::{FailureClass, RunFailure};

const UNVERIFIED: &str = "The session billing account could not be verified. Restore the previous billing preference or start a new session.";

/// Who pays, as proven by the running process and kept with the native session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Payer {
    pub mode: RuntimeBillingMode,
    /// Bosun's hashed ID of the subscription account, when the runtime names it.
    pub account: Option<String>,
}

pub struct BillingGate {
    pub(crate) prefs: Arc<MachinePreferencesStore>,
    pub(crate) events: Arc<EventStore>,
    pub(crate) thread: String,
    pub(crate) runtime: RuntimeId,
}

impl BillingGate {
    /// The choice of a person. Without one, the sign-in of the runtime decides.
    pub(crate) fn chosen(&self) -> Option<RuntimeBillingMode> {
        self.prefs.chosen_billing(self.runtime.as_str())
    }

    /// Allows one message to be sent, and first keeps who pays for this session.
    pub(crate) fn admit(&self, payer: Option<Payer>) -> Result<(), AdapterError> {
        let refused = || AdapterError::Failed(self.runtime, unverified());
        let chosen = self.chosen();
        let Some(payer) = payer else {
            return if chosen.is_some() { Err(refused()) } else { Ok(()) };
        };
        if chosen.is_some_and(|mode| mode != payer.mode) {
            return Err(refused());
        }
        let before = self.events.session_payer(&self.thread).map_err(|_| refused())?;
        if let Some(before) = &before {
            let same_account = before.account.is_none() || payer.account.is_none() || before.account == payer.account;
            if before.mode != payer.mode && chosen.is_some() {
                return Err(refused());
            }
            if before.mode != payer.mode || !same_account {
                // Another account can't read this session. The thread goes on in a new one.
                return Err(AdapterError::SessionLost(self.runtime, SessionLoss::ResumeFailed));
            }
        } else if chosen.is_some() && payer.mode == RuntimeBillingMode::ApiKey {
            // Nobody knows who paid for a session from before; a key must not take it over.
            let native = self.events.get_thread(&self.thread).map_err(|_| refused())?;
            if native.is_some_and(|thread| thread.native_session_id.is_some()) {
                return Err(refused());
            }
        }
        if before.as_ref() != Some(&payer) {
            self.events.set_session_payer(&self.thread, &payer).map_err(|_| refused())?;
        }
        Ok(())
    }
}

fn unverified() -> RunFailure {
    RunFailure::generic(FailureClass::RuntimeUnavailable, false, UNVERIFIED).with_code("billing_unverified")
}

/// Reads the answer of Codex to `account/read`, with the provider and configuration of this thread.
pub(super) fn codex_payer(account: &Value, provider: Option<&str>, config: &Value) -> Option<Payer> {
    let redirected = ["openai_base_url", "chatgpt_base_url"].iter().any(|key| {
        config["config"][*key].as_str().is_some_and(|url| {
            !["https://api.openai.com/", "https://chatgpt.com/"].iter().any(|own| url.starts_with(own))
        })
    });
    if provider != Some("openai") || redirected {
        return None;
    }
    match account["account"]["type"].as_str()? {
        "chatgpt" => Some(Payer {
            mode: RuntimeBillingMode::Subscription,
            account: super::codex::failure::active_account(account).map(|(id, _)| id),
        }),
        "apiKey" => Some(Payer { mode: RuntimeBillingMode::ApiKey, account: None }),
        _ => None,
    }
}

/// Reads the account in Claude Code's answer to `initialize`.
pub(super) fn claude_payer(account: &Value) -> Option<Payer> {
    if account["apiProvider"].as_str().is_some_and(|provider| provider != "firstParty") {
        return None;
    }
    let mode = match account["apiKeySource"].as_str() {
        Some("ANTHROPIC_API_KEY" | "/login managed key") => RuntimeBillingMode::ApiKey,
        None | Some("none") => {
            let token = account["tokenSource"].as_str().unwrap_or("none");
            let signed_in = account["subscriptionType"].is_string()
                || token == "claude.ai"
                || token.starts_with("CLAUDE_CODE_OAUTH_TOKEN");
            if !signed_in {
                return None;
            }
            RuntimeBillingMode::Subscription
        }
        Some(_) => return None,
    };
    Some(Payer { mode, account: None })
}

impl EventStore {
    fn session_payer(&self, thread: &str) -> Result<Option<Payer>, crate::store::StoreError> {
        use rusqlite::OptionalExtension;
        let saved: Option<Option<String>> = self.conn.lock().unwrap()
            .query_row("SELECT session_payer FROM threads WHERE thread_id = ?1", [thread], |row| row.get(0))
            .optional()?;
        Ok(saved.flatten().map(|json| serde_json::from_str(&json)).transpose()?)
    }

    fn set_session_payer(&self, thread: &str, payer: &Payer) -> Result<(), crate::store::StoreError> {
        self.conn.lock().unwrap().execute(
            "UPDATE threads SET session_payer = ?2 WHERE thread_id = ?1",
            rusqlite::params![thread, json!(payer).to_string()],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_runtime_proves_who_pays() {
        let chatgpt = json!({ "account": { "type": "chatgpt" }, "userId": "u",
            "workspaceRouting": { "chatgptAccountId": "w" } });
        let own = json!({ "config": { "openai_base_url": null } });
        let payer = codex_payer(&chatgpt, Some("openai"), &own).unwrap();
        assert_eq!(payer.mode, RuntimeBillingMode::Subscription);
        assert!(payer.account.unwrap().starts_with("acct_"));
        let key = codex_payer(&json!({ "account": { "type": "apiKey" } }), Some("openai"), &own).unwrap();
        assert_eq!(key.mode, RuntimeBillingMode::ApiKey);
        let elsewhere = json!({ "config": { "openai_base_url": "https://proxy.example/v1" } });
        assert_eq!(codex_payer(&chatgpt, Some("openai"), &elsewhere), None);
        assert_eq!(codex_payer(&chatgpt, Some("custom"), &own), None);
        assert_eq!(codex_payer(&json!({ "account": null }), Some("openai"), &own), None);

        let claude = |account: Value| claude_payer(&account).map(|payer| payer.mode);
        assert_eq!(claude(json!({ "tokenSource": "none", "apiKeySource": "ANTHROPIC_API_KEY", "apiProvider": "firstParty" })),
            Some(RuntimeBillingMode::ApiKey));
        assert_eq!(claude(json!({ "subscriptionType": "max", "apiProvider": "firstParty" })),
            Some(RuntimeBillingMode::Subscription));
        assert_eq!(claude(json!({ "tokenSource": "none", "apiProvider": "firstParty" })), None);
        assert_eq!(claude(json!({ "tokenSource": "claude.ai", "apiProvider": "bedrock" })), None);
        assert_eq!(claude(json!({ "tokenSource": "claude.ai", "apiKeySource": "apiKeyHelper" })), None);
    }

    #[test]
    fn a_choice_is_never_replaced_by_another_payer() {
        let dir = tempfile::tempdir().unwrap();
        let prefs = Arc::new(MachinePreferencesStore::open(dir.path()).unwrap());
        prefs.set_api_key_availability(None, Some(true));
        let events = Arc::new(EventStore::open_in_memory().unwrap());
        events.ensure_thread("thr", RuntimeId::Codex, Some("native")).unwrap();
        let gate = BillingGate { prefs: Arc::clone(&prefs), events: Arc::clone(&events), thread: "thr".into(), runtime: RuntimeId::Codex };
        let subscription = |account: &str| Some(Payer { mode: RuntimeBillingMode::Subscription, account: Some(account.into()) });
        let key = Payer { mode: RuntimeBillingMode::ApiKey, account: None };
        let choose = |mode: &str, revision: u64| {
            prefs.handle_runtime_billing_set(&json!({ "op": "runtime_billing_set", "runtime": "codex", "mode": mode,
                "ifRevision": revision, "expiresAt": 2_000 }), 1_000).unwrap();
        };
        let refused = |result: Result<(), AdapterError>| match result.unwrap_err() {
            AdapterError::Failed(_, failure) => assert_eq!(failure, unverified()),
            other => panic!("{other}"),
        };

        // Nobody chose: the sign-in decides, and another account gets a new session.
        gate.admit(None).unwrap();
        gate.admit(subscription("a")).unwrap();
        gate.admit(subscription("a")).unwrap();
        for other in [subscription("b"), Some(key.clone())] {
            assert!(matches!(gate.admit(other), Err(AdapterError::SessionLost(..))));
        }

        choose("api_key", 0);
        refused(gate.admit(subscription("a")));
        refused(gate.admit(None));
        refused(gate.admit(Some(key.clone())));
        events.set_session_payer("thr", &key).unwrap();
        gate.admit(Some(key.clone())).unwrap();
        events.clear_native_session("thr").unwrap();
        events.ensure_thread("thr", RuntimeId::Codex, Some("old")).unwrap();
        refused(gate.admit(Some(key.clone())));
        events.clear_native_session("thr").unwrap();
        gate.admit(Some(key.clone())).unwrap();

        choose("subscription", 1);
        refused(gate.admit(Some(key)));
        refused(gate.admit(subscription("a")));
        events.clear_native_session("thr").unwrap();
        gate.admit(subscription("a")).unwrap();

        // A new sign-in takes the choice back, so the conversation goes on with whoever pays now.
        prefs.let_sign_in_decide(RuntimeId::Codex).unwrap();
        assert_eq!(gate.chosen(), None);
        assert!(matches!(gate.admit(Some(Payer { mode: RuntimeBillingMode::ApiKey, account: None })),
            Err(AdapterError::SessionLost(..))));
    }
}
