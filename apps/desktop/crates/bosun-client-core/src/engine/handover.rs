//! Signing in is the only step (§11.8.1). A device of the account that is online hands the keys to a
//! device that signed in, without asking anyone. This computer keeps its client keys per account, so
//! signing in again does not add another device, and lends them to its own daemon, which answers
//! sign-ins while the app is closed.

use super::local_machine::{LocalDaemon, blocking, local_error};
use super::local_sign_out::{ask_daemon, leave};
use super::*;

/// As many as the account service accepts announcements in an hour.
const HANDOVERS_PER_HOUR: usize = 5;

/// Sign-ins that this app answered, and when.
#[derive(Default)]
pub(super) struct AnsweredSignIns(std::collections::VecDeque<std::time::Instant>);

impl AnsweredSignIns {
    pub(super) fn admit(&mut self, now: std::time::Instant) -> bool {
        while self.0.front().is_some_and(|at| now.duration_since(*at) >= Duration::from_secs(3_600)) {
            self.0.pop_front();
        }
        let admitted = self.0.len() < HANDOVERS_PER_HOUR;
        if admitted {
            self.0.push_back(now);
        }
        admitted
    }
}

/// Connects to the daemon of this computer, and returns its status with the connection.
#[cfg(unix)]
fn connect_daemon(socket_dir: Option<&std::path::Path>) -> Result<(editor::LocalPairClient, Value), String> {
    let socket = editor::resolve_local_socket_dir(socket_dir).ok_or("no_socket")?.join("local-relay.sock");
    let mut client = editor::LocalPairClient::connect_path(&socket, editor::LOCAL_RELAY_MAX_BYTES).map_err(|err| err.to_string())?;
    let status = ask_daemon(&mut client, &json!({ "v": 0, "t": "local_status" }), "local_status_result")?;
    Ok((client, status))
}

#[cfg(unix)]
fn lend(mut message: Value, account: &str, sockets: Option<&std::path::Path>) -> bool {
    // A daemon that just joined takes a moment to say which account it is in.
    for _ in 0..60 {
        let Ok((mut daemon, status)) = connect_daemon(sockets) else {
            return false;
        };
        match status["pairedAccount"].as_str() {
            Some(paired) if paired == account => {
                message["daemonInstanceId"] = status["daemonInstanceId"].clone();
                return ask_daemon(&mut daemon, &message, "local_handover_key_ok").is_ok();
            }
            // Never to a daemon of another account.
            Some(_) => return false,
            None => std::thread::sleep(Duration::from_millis(500)),
        }
    }
    false
}

impl ClientEngine {
    /// Hands the account's keys to a device that signed in. The relay repeats an open announcement on
    /// every connection, so each is answered once.
    pub(super) fn answer_sign_in(&self, d: &mut EngineData, rv: String, device: String, role: String, expires_at: u64) {
        if d.mode != EngineMode::Live || d.local_device_revoked || device == d.identity.device {
            return;
        }
        let Some(list) = d.device_list.as_ref().filter(|list| {
            list.head().is_some() && list.require_active(&d.identity.device, Some(DeviceRole::Client)).is_ok()
        }) else {
            return;
        };
        if d.seen_join_announcements.contains(&rv) || !d.answered_sign_ins.admit(std::time::Instant::now()) {
            return;
        }
        d.seen_join_announcements.insert(rv.clone());
        let relay = d.state.settings.relay_url.clone();
        let (account, own, list) = (list.account().to_owned(), d.identity.clone(), list.clone());
        let engine = self.clone();
        self.in_background(async move {
            // Nobody waits for this here. The joining device tells its person how it goes.
            match run_pair_sponsor_ws(&relay, &account, &own, list, &rv, &device, &role, expires_at).await {
                Ok(entries) => {
                    let _ = engine.mutate(|d| {
                        if d.identity.device == own.device {
                            apply_verified_dev_entries(d, entries, &engine.inner.store);
                        }
                        Ok(())
                    });
                }
                Err(err) => tracing::warn!(%err, "a device that signed in did not get the account's keys from here"),
            }
        });
    }

    /// The keys that this computer used in the account before, unless the account removed them.
    pub(super) fn account_device(&self, relay: &str, account: &str) -> Option<DeviceIdentity> {
        load_account_device(self.inner.credentials.as_ref(), relay, account)
    }

    pub(super) fn device_for_account(&self, relay: &str, account: &str) -> DeviceIdentity {
        self.account_device(relay, account).unwrap_or_else(|| create_device(DeviceRole::Client))
    }

    /// A removed device can never come back under the same id (§11.2), so the next sign-in needs new keys.
    pub(super) fn forget_removed_device(&self, relay: &str, account: &str, device: &DeviceIdentity, err: &RelayError) {
        let reason = err.to_string();
        let removed = reason.contains("revoked") || reason.contains("duplicate_device");
        if removed && self.account_device(relay, account).is_some_and(|kept| kept.device == device.device) {
            forget_account_device(self.inner.credentials.as_ref(), relay, account);
        }
    }

    /// Keeps this app's keys for the next sign-in to the same account.
    pub(super) fn keep_account_device(&self, relay: &str, account: &str) {
        let (device, revoked) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            (d.identity.clone(), d.local_device_revoked)
        };
        if revoked {
            forget_account_device(self.inner.credentials.as_ref(), relay, account);
        } else {
            let _ = save_account_device(self.inner.credentials.as_ref(), relay, account, &device);
        }
    }

    /// The keys did not arrive. The sign-in page asks again by itself.
    pub(super) fn handover_failed(&self, relay: &str, account: &str, device: &DeviceIdentity, err: &RelayError) {
        tracing::warn!(%err, "this device signed in and did not get the account's keys");
        self.forget_removed_device(relay, account, device, err);
        let _ = self.mutate(|d| {
            d.active_pairing_join = None;
            Ok(())
        });
        self.set_joining(None);
    }

    /// Whether the keys are on their way, unless they arrived already.
    pub(super) fn set_joining(&self, code: Option<String>) {
        let _ = self.mutate(|d| {
            let code = code.filter(|_| d.active_pairing_join.is_some());
            if let Some(account) = d.state.settings.pending_account.as_mut() {
                account.joining = code.is_some();
                account.code = code;
            }
            Ok(())
        });
    }

    /// After every look at the daemon of this computer: it gets the keys to answer sign-ins with, or the
    /// person is asked whether the computer changes accounts.
    pub(super) fn local_machine_checked(&self, outcome: &LocalMachineReconcileOutcome) {
        use LocalMachineReconcileOutcome as Outcome;
        match outcome {
            Outcome::ReusedExisting { .. } | Outcome::AutoEnrolled { .. } => self.lend_identity(),
            Outcome::RefusedForeignAccount { .. } => {
                // Someone who said no is not asked again; Settings still offers it.
                let declined = self.local_machine_allowed() == Some(false);
                let _ = self.mutate(|d| {
                    d.state.settings.local_machine_offer =
                        Some(if declined { LocalMachineOffer::Available } else { LocalMachineOffer::OtherAccount });
                    Ok(())
                });
            }
            _ => {}
        }
    }

    /// The keys of this app, as the daemon takes them. None while this app has no place in an account.
    #[cfg(unix)]
    fn identity_to_lend(&self) -> Option<(Value, String, Option<PathBuf>)> {
        let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        let AuthState::SignedIn { account_id, .. } = &d.state.auth_state else {
            return None;
        };
        let list = d.device_list.as_ref().filter(|list| {
            list.account() == account_id && list.require_active(&d.identity.device, Some(DeviceRole::Client)).is_ok()
        })?;
        let message = json!({
            "v": 0, "t": "local_handover_key", "account": account_id, "relay": d.state.settings.relay_url,
            "key": export_device(&d.identity), "ckpt": list.checkpoint().ok()?,
        });
        Some((message, account_id.clone(), d.local_socket_dir.clone()))
    }

    /// Best effort: a daemon from before this does not know the message.
    pub(super) fn lend_identity(&self) {
        #[cfg(unix)]
        if let Some((message, account, sockets)) = self.identity_to_lend() {
            tokio::task::spawn_blocking(move || lend(message, &account, sockets.as_deref()));
        }
    }

    /// For the daemon, which starts the app without a window when it has started without the app's keys,
    /// as after a restart of the computer. Whether the daemon took them.
    pub fn lend_identity_and_wait(&self) -> bool {
        #[cfg(unix)]
        if let Some((message, account, sockets)) = self.identity_to_lend() {
            return lend(message, &account, sockets.as_deref());
        }
        false
    }

    /// The person agreed: this computer leaves the account it is in, and joins the one signed in to.
    /// Its conversations stay on it, and those of the old account never go to the new one.
    pub(super) async fn switch_local_machine_account(&self) -> Result<ActionOutcome, EngineError> {
        let daemon = LocalDaemon::of(&self.inner.data.lock().unwrap_or_else(|e| e.into_inner()));
        #[cfg(unix)]
        self.replace_if_silent(&daemon).await?;
        blocking(move || {
            let status = daemon.inspect();
            if status.refuses {
                return Err("local_busy");
            }
            let Some(old) = status.account_id.filter(|_| status.paired) else {
                return Ok(());
            };
            leave(&old, daemon.sockets.as_deref(), daemon.home.as_deref(), daemon.cli.as_deref()).map_err(|err| {
                tracing::warn!(%err, "this computer did not leave the account it is in");
                "local_switch_failed"
            })?;
            Ok(())
        })
        .await?;
        match self.connect_local_machine().await? {
            LocalMachineReconcileOutcome::RefusedForeignAccount { .. } => Err(local_error("local_switch_failed")),
            outcome => Ok(ActionOutcome::LocalMachineReconciled(outcome)),
        }
    }
}
