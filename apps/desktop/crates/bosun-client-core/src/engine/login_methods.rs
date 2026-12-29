//! Sign-in methods of the account: its e-mail address, passkeys, and linked GitHub and Google
//! accounts. The page and its rules live in the client; this end holds the short-lived HTTP session
//! that the account service asks for and never lets it leave the engine.

use super::*;
use crate::account_http::LoginMethodsReply;

/// What the page may ask for, below `/v0/account/login-methods`.
const OPERATIONS: &[&str] = &[
    "",
    "/reauth/email/begin",
    "/reauth/email/finish",
    "/passkeys/delete",
    "/github/unlink",
    "/google/unlink",
    "/github/link",
    "/google/link",
    "/email/begin",
    "/email/finish",
];

/// The list as it was at the last sign-in or answer, so the account page can name the methods without asking.
const SETTING_KNOWN: &str = "login-methods.v0";

/// How long a link that was opened in the browser may take. Its page is good for five minutes, and the person then
/// signs in at GitHub or Google. The account service finishes it only while the session that asked is there.
const LINK_TIME: Duration = Duration::from_secs(10 * 60);

/// A link that the person may be finishing in the browser.
#[derive(Clone)]
pub(super) struct OpenLink {
    provider: String,
    until: tokio::time::Instant,
}

impl ClientEngine {
    /// Reads the list with the session of a sign-in that just finished, then ends that session.
    pub(super) fn retire_sign_in_session(&self, client: AccountHttpClient, account_id: String, cookie: String) {
        let engine = self.clone();
        tokio::spawn(async move {
            let cookie = Zeroizing::new(cookie);
            if let Ok(reply) = client.login_methods("", Some(&cookie), None).await {
                engine.note_login_methods(&account_id, &reply);
            }
            let _ = client.sign_out(&cookie).await;
        });
    }

    fn note_login_methods(&self, account_id: &str, reply: &LoginMethodsReply) {
        if reply.status != 200 || reply.body["account"] != account_id {
            return;
        }
        let current = {
            let guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            matches!(&guard.state.auth_state, AuthState::SignedIn { account_id: current, .. } if current == account_id)
        };
        if current && let Some(store) = self.inner.store.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let _ = store.set_setting(Some(account_id), SETTING_KNOWN, reply.body.clone());
        }
    }

    /// `operation` is a path of `OPERATIONS`, `known` for the last list seen, or `close` to end the session.
    pub(super) async fn login_methods(&self, operation: &str, mut body: Option<Value>) -> Result<ActionOutcome, EngineError> {
        let (account_id, account_url, cookie) = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let AuthState::SignedIn { account_id, .. } = &guard.state.auth_state else {
                return Err(EngineError::InvalidInput("not signed in".into()));
            };
            let account_id = account_id.clone();
            if operation == "close" {
                guard.login_methods_open = false;
                let now = tokio::time::Instant::now();
                if let Some(until) = guard.login_link.as_ref().map(|link| link.until).filter(|until| *until > now) {
                    drop(guard);
                    let engine = self.clone();
                    self.in_background(async move {
                        tokio::time::sleep_until(until).await;
                        engine.end_left_login_session().await;
                    });
                    return Ok(ActionOutcome::Ok);
                }
            } else if operation != "known" {
                guard.login_methods_open = true;
            }
            let cookie = if operation == "close" {
                guard.login_methods_session.take()
            } else {
                guard.login_methods_session.clone()
            };
            (account_id, guard.state.settings.account_url.clone(), cookie)
        };
        if operation == "known" {
            let known = match self.inner.store.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                Some(store) => store.get_setting(Some(&account_id), SETTING_KNOWN)?,
                None => None,
            };
            return Ok(ActionOutcome::LoginMethods {
                status: if known.is_some() { 200 } else { 204 },
                body: known.unwrap_or(Value::Null),
                retry_after: None,
            });
        }
        let client = AccountHttpClient::new(&account_url)?;
        if operation == "close" {
            if let Some(cookie) = cookie {
                let _ = client.sign_out(&cookie).await;
            }
            return Ok(ActionOutcome::Ok);
        }
        if !OPERATIONS.contains(&operation) {
            return Err(EngineError::InvalidInput("unknown sign-in method request".into()));
        }
        let reauth = operation.starts_with("/reauth/");
        if reauth && let Some(fields) = body.as_mut().and_then(Value::as_object_mut) {
            fields.insert("account".into(), account_id.clone().into());
        }
        let session = if reauth { None } else { cookie.as_deref().map(String::as_str) };
        let mut reply = client.login_methods(operation, session, body.as_ref()).await?;
        if let Some(fresh) = reply.session.take() {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.login_methods_session = Some(Zeroizing::new(fresh));
        } else if reply.status == 401 && !reauth {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.login_methods_session = None;
        }
        self.note_login_methods(&account_id, &reply);
        if reply.status == 200 {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            guard.login_link.take_if(|link| reply.body[&link.provider].as_array().is_some_and(|all| !all.is_empty()));
        }
        if operation == "/email/finish"
            && reply.status == 200
            && let Some(address) = reply.body.pointer("/email/address").and_then(Value::as_str)
        {
            self.rename_sign_in(&account_id, address)?;
        }
        if operation.ends_with("/link") && reply.status == 200 {
            let url = reply.body["url"].as_str().unwrap_or_default();
            if !url.starts_with(&format!("{}/v0/auth/oauth/link?", client.origin())) {
                return Err(EngineError::InvalidInput("unexpected link address".into()));
            }
            self.open_oauth_browser(url)?;
            let provider = operation.trim_start_matches('/').trim_end_matches("/link").to_owned();
            self.inner.data.lock().unwrap_or_else(|e| e.into_inner()).login_link =
                Some(OpenLink { provider, until: tokio::time::Instant::now() + LINK_TIME });
            reply.body = Value::Null;
        }
        Ok(ActionOutcome::LoginMethods { status: reply.status, body: reply.body, retry_after: reply.retry_after })
    }

    /// The page was left during a link. Its session ends now, unless the person is back on the page.
    async fn end_left_login_session(&self) {
        let (cookie, account_url) = {
            let mut guard = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let waits = guard.login_link.as_ref().is_some_and(|link| link.until > tokio::time::Instant::now());
            if guard.login_methods_open || waits {
                return;
            }
            (guard.login_methods_session.take(), guard.state.settings.account_url.clone())
        };
        if let (Some(cookie), Ok(client)) = (cookie, AccountHttpClient::new(&account_url)) {
            let _ = client.sign_out(&cookie).await;
        }
    }

    fn rename_sign_in(&self, account_id: &str, address: &str) -> Result<(), EngineError> {
        if let Some(store) = self.inner.store.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
            && let Some(mut profile) = store.get_setting(None, SETTING_ACCOUNT_PROFILE)?
            && profile["accountId"] == account_id
        {
            profile["email"] = address.into();
            store.set_setting(None, SETTING_ACCOUNT_PROFILE, profile)?;
        }
        self.mutate(|d| {
            if let AuthState::SignedIn { account_id: current, email, .. } = &mut d.state.auth_state
                && current == account_id
            {
                *email = address.to_owned();
            }
            Ok(())
        })
    }
}
