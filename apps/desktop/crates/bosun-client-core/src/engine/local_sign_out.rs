//! Signing out takes this computer out of the account as well. Its conversations stay: the daemon goes
//! back to local use and keeps them (§11.15.3).
//!
//! What has to be done is saved first, so a sign-out that the daemon did not hear of is finished before
//! this computer is used in another way.

use super::*;
use crate::state::AccountSwitchView;
use std::path::Path;

const SETTING_LEAVING: &str = "leaving-account-v0";
/// The account that refused this app. Its daemon stays in it until the person uses this computer without one.
const SETTING_REFUSED: &str = "refused-account-v0";
const ANSWER_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Left {
    Done,
    /// The daemon is in another account, or in none.
    NotIn,
}

/// The account that a daemon that is not running belongs to.
fn stopped_daemon_account(home: Option<&Path>) -> Option<String> {
    let home = home.map(Path::to_path_buf).or_else(editor::daemon_state_home)?;
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = rusqlite::Connection::open_with_flags(home.join("local-relay.db"), flags).ok()?;
    db.busy_timeout(Duration::from_millis(250)).ok()?;
    let sql = "SELECT v FROM local_relay_state WHERE k = 'local_attached_account'";
    db.query_row(sql, [], |row| row.get(0)).ok()
}

#[cfg(unix)]
pub(super) fn ask_daemon(client: &mut editor::LocalPairClient, message: &Value, answer: &str) -> Result<Value, String> {
    client.send_line(&message.to_string()).map_err(|err| err.to_string())?;
    let line = client.recv_line(ANSWER_TIMEOUT).map_err(|err| err.to_string())?;
    let reply: Value = serde_json::from_str(&line.ok_or("the daemon closed the connection")?).map_err(|err| err.to_string())?;
    if reply["t"] == answer {
        Ok(reply)
    } else {
        Err(reply["code"].as_str().unwrap_or("unexpected answer").to_owned())
    }
}

/// Blocks until this computer's daemon has left `account`.
#[cfg(unix)]
pub(super) fn leave(account: &str, sockets: Option<&Path>, home: Option<&Path>, cli: Option<&Path>) -> Result<Left, String> {
    let socket = editor::resolve_local_socket_dir(sockets).map(|dir| dir.join("local-relay.sock"));
    if let Some(mut client) = socket.and_then(|path| editor::LocalPairClient::connect_path(&path, 2 * 1024 * 1024).ok()) {
        let status = ask_daemon(&mut client, &json!({ "v": 0, "t": "local_status" }), "local_status_result")?;
        if status["pairedAccount"] != account {
            return Ok(Left::NotIn);
        }
        let detach = json!({
            "v": 0, "t": "local_upgrade_account", "action": "detach", "account": account,
            "relay": status["pairedRelay"], "daemonInstanceId": status["daemonInstanceId"],
        });
        ask_daemon(&mut client, &detach, "local_upgrade_account_result")?;
        client.close();
        return Ok(Left::Done);
    }
    if stopped_daemon_account(home).as_deref() != Some(account) {
        return Ok(Left::NotIn);
    }
    let cli = editor::locate_bundled_bosun_cli(cli).ok_or("the command-line tool is missing")?;
    let mut command = std::process::Command::new(cli);
    command.arg("sign-out").arg("--json").stdin(std::process::Stdio::null());
    if let Some(home) = home {
        command.env("BOSUN_HOME", home);
    }
    let output = command.output().map_err(|err| err.to_string())?;
    if output.status.success() {
        Ok(Left::Done)
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_owned())
    }
}

#[cfg(not(unix))]
pub(super) fn leave(_: &str, _: Option<&Path>, _: Option<&Path>, _: Option<&Path>) -> Result<Left, String> {
    Ok(Left::NotIn)
}

struct SwitchQuestion<'a>(&'a ClientEngine);

impl Drop for SwitchQuestion<'_> {
    fn drop(&mut self) {
        let _ = self.0.mutate(|d| {
            // A later question has its own answer to wait for.
            if d.switch_answer.as_ref().is_none_or(|answer| answer.is_closed()) {
                d.switch_answer = None;
                d.state.settings.account_switch = None;
            }
            Ok(())
        });
    }
}

impl ClientEngine {
    fn leaving_account(&self) -> Option<String> {
        let guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
        let saved = guard.as_ref()?.get_setting(None, SETTING_LEAVING).ok()??;
        saved.as_str().map(str::to_owned)
    }

    /// Forgets the account that refused this app, with every copy the app keeps of its conversations.
    pub(super) fn delete_account_copies(&self) -> Result<(), EngineError> {
        let state = self.state();
        let (Some(_), AuthState::SignedIn { account_id, .. }) = (state.account_refusal, state.auth_state) else {
            return Err(EngineError::InvalidInput("这台设备还在账号里，请使用退出登录。".into()));
        };
        self.save_computer_setting(SETTING_REFUSED, json!(account_id))?;
        self.sign_out_live()
    }

    /// Before signing in to another account than the one that refused this app: waits until the person agrees
    /// that this computer leaves the old one, or fails. Nothing is deleted before that.
    pub(super) async fn agree_to_switch(&self, next: Option<&str>, next_email: &str) -> Result<(), EngineError> {
        let answer = {
            let state = self.state();
            let AuthState::SignedIn { account_id, email, .. } = &state.auth_state else {
                return Ok(());
            };
            if state.account_refusal.is_none() || next == Some(account_id.as_str()) {
                return Ok(());
            }
            let (tx, answer) = oneshot::channel();
            self.mutate(|d| {
                d.switch_answer = Some(tx);
                d.state.settings.account_switch = Some(AccountSwitchView {
                    from: email.clone(),
                    to: next_email.to_owned(),
                    threads: state.threads.len(),
                });
                Ok(())
            })?;
            answer
        };
        // The window may give up on the request, and then nobody waits any more.
        let _question = SwitchQuestion(self);
        if answer.await != Ok(true) {
            return Err(EngineError::LocalMachine { code: "switch_declined".into() });
        }
        self.sign_out_here().await
    }

    pub(super) fn answer_switch(&self, accept: bool) {
        let answer = self.inner.data.lock().unwrap_or_else(|e| e.into_inner()).switch_answer.take();
        if let Some(answer) = answer {
            let _ = answer.send(accept);
        }
    }

    /// Before this computer is used without an account: lets go of the one that refused this app.
    pub(super) async fn leave_refused_account(&self) -> Result<(), EngineError> {
        if self.state().account_refusal.is_some() {
            return self.sign_out_here().await;
        }
        let refused = {
            let guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().and_then(|store| store.get_setting(None, SETTING_REFUSED).ok().flatten())
        };
        if let Some(account) = refused.filter(|account| account.is_string()) {
            self.set_leaving_account(account)?;
            self.save_computer_setting(SETTING_REFUSED, Value::Null)?;
        }
        Ok(())
    }

    fn set_leaving_account(&self, account: Value) -> Result<(), EngineError> {
        self.save_computer_setting(SETTING_LEAVING, account)
    }

    /// Signs the app and this computer's daemon out of the account.
    pub(super) async fn sign_out_here(&self) -> Result<(), EngineError> {
        let account = match &self.state().auth_state {
            AuthState::SignedIn { account_id, .. } => Some(account_id.clone()),
            _ => None,
        };
        if let Some(account) = &account {
            self.set_leaving_account(json!(account))?;
        }
        self.sign_out_live()?;
        if account.is_some() {
            self.finish_leaving_account().await;
        }
        Ok(())
    }

    /// Takes the daemon out of the account that the app signed out of, if that is still to be done.
    pub(super) async fn finish_leaving_account(&self) {
        let _one = self.inner.leaving.lock().await;
        let Some(account) = self.leaving_account() else {
            return;
        };
        let (sockets, home, cli) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(&d.state.auth_state, AuthState::SignedIn { account_id, .. } if *account_id == account) {
                // The person is back in that account, and the daemon still is.
                drop(d);
                let _ = self.set_leaving_account(Value::Null);
                return;
            }
            (d.local_socket_dir.clone(), d.local_daemon_home.clone(), d.bundled_cli_bin.clone())
        };
        let left = tokio::task::spawn_blocking(move || {
            leave(&account, sockets.as_deref(), home.as_deref(), cli.as_deref())
        })
        .await
        .unwrap_or_else(|err| Err(err.to_string()));
        match left {
            Ok(_) => {
                let _ = self.set_leaving_account(Value::Null);
            }
            Err(err) => tracing::warn!(%err, "this computer has not left the account yet"),
        }
    }
}
