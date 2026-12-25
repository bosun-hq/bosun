//! Signing in is the only step (§11.8.1). A device of the account that is online hands the keys to a
//! device that signed in, without asking anyone. This computer keeps its client keys per account, so
//! signing in again does not add another device, and lends them to its own daemon, which answers
//! sign-ins while the app is closed.

use super::*;

const LOCAL_TIMEOUT: Duration = Duration::from_secs(10);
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

fn local_error(code: &str) -> EngineError {
    EngineError::LocalMachine { code: code.to_owned() }
}

/// One request to the daemon of this computer.
#[cfg(unix)]
fn ask_daemon(client: &mut editor::LocalPairClient, message: &Value, answer: &str) -> Result<Value, String> {
    client.send_line(&message.to_string()).map_err(|err| err.to_string())?;
    let line = client.recv_line(LOCAL_TIMEOUT).map_err(|err| err.to_string())?.ok_or("closed")?;
    let reply: Value = serde_json::from_str(&line).map_err(|err| err.to_string())?;
    if reply["t"] == answer {
        Ok(reply)
    } else {
        Err(reply["code"].as_str().unwrap_or("unexpected_answer").to_owned())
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
        tokio::spawn(async move {
            // Nobody waits for this here. The joining device tells its person how it goes.
            if let Ok(entries) = run_pair_sponsor_ws(&relay, &account, &own, list, &rv, &device, &role, expires_at).await {
                let _ = engine.mutate(|d| {
                    if d.identity.device == own.device {
                        apply_verified_dev_entries(d, entries, &engine.inner.store);
                    }
                    Ok(())
                });
            }
        });
    }

    /// The person took a device out of the account. The account gets a new key, which that device does not
    /// get (§11.9).
    pub(super) async fn remove_device(&self, device: &str) -> Result<ActionOutcome, EngineError> {
        const NOT_READY: &str = "还没有连上服务器，请稍后重试。";
        let (relay, own, list) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let list = d
                .device_list
                .as_ref()
                .filter(|list| d.mode == EngineMode::Live && list.head().is_some())
                .ok_or_else(|| EngineError::InvalidInput(NOT_READY.into()))?;
            let Some(info) = list.get(device).filter(|info| info.revoked_seq.is_none() && device != d.identity.device) else {
                return Ok(ActionOutcome::Ok);
            };
            // Removing it here would make what it wrote unreadable (§11.9.1).
            if info.role == DeviceRole::Machine && d.state.threads.iter().any(|thread| thread.machine_id == device) {
                return Err(EngineError::InvalidInput("这台电脑上有会话，请在那台电脑上退出登录。".into()));
            }
            (d.state.settings.relay_url.clone(), d.identity.clone(), list.clone())
        };
        let entries = remove_device_ws(&relay, &own, list, device).await?;
        self.mutate(|d| {
            if d.identity.device == own.device {
                apply_verified_dev_entries(d, entries, &self.inner.store);
            }
            Ok(())
        })?;
        Ok(ActionOutcome::Ok)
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
        self.forget_removed_device(relay, account, device, err);
        let _ = self.mutate(|d| {
            d.active_pairing_join = None;
            Ok(())
        });
        self.set_joining(false);
    }

    /// Whether the keys are on their way, unless they arrived already.
    pub(super) fn set_joining(&self, joining: bool) {
        let _ = self.mutate(|d| {
            let joining = joining && d.active_pairing_join.is_some();
            if let Some(account) = d.state.settings.pending_account.as_mut() {
                account.joining = joining;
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
                let declined = self.local_machine_declined();
                let _ = self.mutate(|d| {
                    d.state.settings.local_machine_offer =
                        Some(if declined { LocalMachineOffer::Available } else { LocalMachineOffer::OtherAccount });
                    Ok(())
                });
            }
            _ => {}
        }
    }

    fn local_machine_declined(&self) -> bool {
        let AuthState::SignedIn { account_id, .. } = &self.state().auth_state else {
            return false;
        };
        let store = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
        store.as_ref()
            .and_then(|store| store.get_setting(Some(account_id), SETTING_LOCAL_MACHINE_ALLOWED).ok().flatten())
            .and_then(|allowed| allowed.as_bool())
            == Some(false)
    }

    /// Best effort: a daemon from before this does not know the message.
    fn lend_identity(&self) {
        #[cfg(unix)]
        {
            let (message, account, socket_dir) = {
                let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                let AuthState::SignedIn { account_id, .. } = &d.state.auth_state else {
                    return;
                };
                let Some(list) = d.device_list.as_ref().filter(|list| {
                    list.account() == account_id && list.require_active(&d.identity.device, Some(DeviceRole::Client)).is_ok()
                }) else {
                    return;
                };
                let Ok(checkpoint) = list.checkpoint() else {
                    return;
                };
                let message = json!({
                    "v": 0, "t": "local_handover_key", "account": account_id, "relay": d.state.settings.relay_url,
                    "key": export_device(&d.identity), "ckpt": checkpoint,
                });
                (message, account_id.clone(), d.local_socket_dir.clone())
            };
            tokio::task::spawn_blocking(move || {
                let mut message = message;
                // A daemon that just joined takes a moment to say which account it is in.
                for _ in 0..60 {
                    let Ok((mut daemon, status)) = connect_daemon(socket_dir.as_deref()) else {
                        return;
                    };
                    match status["pairedAccount"].as_str() {
                        Some(paired) if paired == account => {
                            message["daemonInstanceId"] = status["daemonInstanceId"].clone();
                            let _ = ask_daemon(&mut daemon, &message, "local_handover_key_ok");
                            return;
                        }
                        // Never to a daemon of another account.
                        Some(_) => return,
                        None => std::thread::sleep(Duration::from_millis(500)),
                    }
                }
            });
        }
    }

    /// The person agreed: this computer leaves the account it is in, and joins the one signed in to.
    /// Its conversations stay on it, and those of the old account never go to the new one.
    pub(super) async fn switch_local_machine_account(&self) -> Result<ActionOutcome, EngineError> {
        #[cfg(not(unix))]
        return Err(local_error("local_switch_failed"));
        #[cfg(unix)]
        {
            let (account, socket_dir, home, cli) = {
                let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                let AuthState::SignedIn { account_id, .. } = &d.state.auth_state else {
                    return Err(local_error("local_switch_failed"));
                };
                (account_id.clone(), d.local_socket_dir.clone(), d.local_daemon_home.clone(), d.bundled_cli_bin.clone())
            };
            tokio::task::spawn_blocking(move || {
                let reached = connect_daemon(socket_dir.as_deref());
                let (mut daemon, status) = match reached {
                    Ok(reached) => reached,
                    // It has to run to leave its account.
                    Err(_) => {
                        let cli = editor::locate_bundled_bosun_cli(cli.as_deref()).ok_or("local_cli_missing")?;
                        editor::start_bundled_bosun_daemon(&cli, home.as_deref(), socket_dir.as_deref())
                            .map_err(|_| "local_service_failed")?;
                        let deadline = std::time::Instant::now() + Duration::from_secs(8);
                        loop {
                            if let Ok(reached) = connect_daemon(socket_dir.as_deref()) {
                                break reached;
                            }
                            if std::time::Instant::now() >= deadline {
                                return Err("local_service_timeout");
                            }
                            std::thread::sleep(Duration::from_millis(100));
                        }
                    }
                };
                let Some(old) = status["pairedAccount"].as_str().filter(|old| *old != account) else {
                    return Ok(());
                };
                let leave = json!({
                    "v": 0, "t": "local_upgrade_account", "action": "detach", "account": old,
                    "relay": status["pairedRelay"], "daemonInstanceId": status["daemonInstanceId"],
                });
                ask_daemon(&mut daemon, &leave, "local_upgrade_account_result")
                    .map(|_| ())
                    .map_err(|_| "local_switch_failed")
            })
            .await
            .map_err(|_| local_error("local_switch_failed"))?
            .map_err(local_error)?;
            // After it left, the daemon takes a moment until it can join again.
            use LocalMachineReconcileOutcome as Outcome;
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            loop {
                let outcome = self.reconcile_local_machine().await?;
                match outcome {
                    Outcome::ReusedExisting { .. } | Outcome::AutoEnrolled { .. } => {
                        self.local_machine_checked(&outcome);
                        return Ok(ActionOutcome::LocalMachineReconciled(outcome));
                    }
                    Outcome::PreservedLocalOnly { .. } | Outcome::RefusedForeignAccount { .. }
                        if std::time::Instant::now() < deadline => tokio::time::sleep(Duration::from_millis(500)).await,
                    Outcome::RefusedRevoked { .. } => return Err(local_error("local_removed")),
                    _ => {
                        // The offer stays, so that the person can try again.
                        let _ = self.mutate(|d| {
                            d.state.settings.local_machine_offer = Some(LocalMachineOffer::Available);
                            Ok(())
                        });
                        return Err(local_error("local_switch_failed"));
                    }
                }
            }
        }
    }
}
