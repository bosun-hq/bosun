//! Use of this computer without an account (§11.15), and what the app keeps per computer for its
//! first run: whether it was used this way, whether the agent page was done, and which account still
//! waits for an approval from a device that is signed in.

use super::*;

const SETTING_LOCAL_USE: &str = "local-use-v0";
const SETTING_AGENT_SETUP_DONE: &str = "agent-setup-done-v0";
const SETTING_PENDING_ACCOUNT: &str = "pending-account-v0";
/// How long a daemon that was just started may take to open its socket.
const START_TIMEOUT: Duration = Duration::from_secs(8);

fn local_error(code: &str) -> EngineError {
    EngineError::LocalMachine {
        code: code.to_owned(),
    }
}

pub(super) struct FirstRun {
    pub(super) local_use: bool,
    pub(super) agent_setup_done: bool,
    pub(super) pending_account: Option<PendingAccountView>,
}

impl FirstRun {
    pub(super) fn load(store: &LocalStore) -> Result<Self, EngineError> {
        let flag = |key| -> Result<bool, EngineError> {
            Ok(store.get_setting(None, key)?.and_then(|v| v.as_bool()) == Some(true))
        };
        Ok(Self {
            local_use: flag(SETTING_LOCAL_USE)?,
            agent_setup_done: flag(SETTING_AGENT_SETUP_DONE)?,
            pending_account: store
                .get_setting(None, SETTING_PENDING_ACCOUNT)?
                .and_then(|v| serde_json::from_value::<PendingAccountView>(v).ok())
                // The session itself is never written to disk.
                .map(|account| PendingAccountView {
                    active: false,
                    ..account
                }),
        })
    }
}

/// Drops everything the local workspace showed, so that nothing of it appears under the account.
pub(super) fn clear_local_workspace(d: &mut EngineData) {
    d.thread_record_heads.clear();
    d.thread_latest_incoming_pos.clear();
    d.thread_streams.clear();
    d.thread_meta_states.clear();
    d.thread_meta_cursors.clear();
    d.seen_meta_digests.clear();
    d.deferred_meta.clear();
    d.record_titles.clear();
    d.pending_outbound_meta.clear();
    d.online_devices.clear();
    d.latest_discovery_seq.clear();
    d.machine_permission_caps.clear();
    d.machine_runtime_caps.clear();
    d.machine_sign_pks.clear();
    d.machine_box_pks.clear();
    d.verified_thread_headers.clear();
    d.secret_wire.clear();
    d.pending_cmd_acks.clear();
    d.pending_blob_exchanges.clear();
    d.thread_details.clear();
    d.artifact_blobs.clear();
    clear_live_artifacts(d);
    d.state.machines.clear();
    d.state.projects.clear();
    d.state.threads.clear();
    d.state.attention.clear();
    d.state.selected_thread_id = None;
    d.state.active_thread = None;
    d.state.subtasks.clear();
    d.state.incoming_tasks.clear();
}

/// Asks until the daemon answers, less and less often: one that refuses this app would refuse every try.
fn wait_for_daemon(limit: Duration, mut answers: impl FnMut() -> bool) -> Result<(), &'static str> {
    let waits = BackoffSchedule { initial_ms: 50, max_ms: 1_000 };
    let deadline = std::time::Instant::now() + limit;
    let mut attempt = 0;
    while !answers() {
        attempt += 1;
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err("local_service_timeout");
        }
        std::thread::sleep(waits.delay_for_attempt(attempt).min(left));
    }
    Ok(())
}

impl ClientEngine {
    pub(super) fn save_computer_setting(&self, key: &str, value: Value) -> Result<(), EngineError> {
        let guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(store) = guard.as_ref() {
            store.set_setting(None, key, value)?;
        }
        Ok(())
    }

    /// Starts the bundled daemon if none runs, and works with it directly.
    pub(super) async fn start_local_use(&self) -> Result<(), EngineError> {
        self.leave_refused_account().await?;
        let (socket_dir, home, cli) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            match d.state.auth_state {
                AuthState::SignedIn { .. } => return Err(local_error("local_signed_in")),
                AuthState::LocalOnly if d.relay_handle.is_some() => return Ok(()),
                _ => {}
            }
            (
                d.local_socket_dir.clone(),
                d.local_daemon_home.clone(),
                d.bundled_cli_bin.clone(),
            )
        };
        let socket = editor::resolve_local_socket_dir(socket_dir.as_deref())
            .map(|dir| dir.join("local-relay.sock"))
            .ok_or_else(|| local_error("local_service_failed"))?;

        // A sign-out may have been cut off before the daemon heard of it.
        self.finish_leaving_account().await;
        // The probes and the service install block, so they stay off the async threads.
        let started = tokio::task::spawn_blocking(move || {
            let status = editor::inspect_local_daemon(socket_dir.as_deref(), home.as_deref());
            if status.paired {
                return Err("local_in_use");
            }
            if status.running && status.socket_path.is_some() {
                return Ok(());
            }
            let cli = editor::locate_bundled_bosun_cli(cli.as_deref()).ok_or("local_cli_missing")?;
            editor::start_bundled_bosun_daemon(&cli, home.as_deref(), socket_dir.as_deref())
                .map_err(|_| "local_service_failed")?;
            wait_for_daemon(START_TIMEOUT, || {
                editor::inspect_local_daemon(socket_dir.as_deref(), home.as_deref()).socket_path.is_some()
            })?;
            Ok(())
        })
        .await
        .map_err(|_| local_error("local_service_failed"))?;
        started.map_err(local_error)?;

        self.connect_local_relay_internal(Some(socket))
            .await
            .map_err(|err| match err {
                EngineError::Relay(RelayError::AuthFailed(_)) => local_error("local_in_use"),
                EngineError::Relay(_) => local_error("local_service_failed"),
                other => other,
            })?;
        self.save_computer_setting(SETTING_LOCAL_USE, json!(true))
    }

    /// Takes up local use again at launch. A window that already shows the workspace learns by a
    /// notice that the daemon did not start.
    pub async fn resume_local_use(&self) {
        let Err(err) = self.start_local_use().await else {
            return;
        };
        if matches!(&err, EngineError::LocalMachine { code } if code == "local_in_use") {
            // This computer belongs to an account now, so the person signs in to that one.
            self.forget_local_use();
            let _ = self.mutate(|d| {
                d.state.auth_state = AuthState::SignedOut;
                Ok(())
            });
        } else {
            let _ = self.mutate(|d| {
                push_toast(
                    &mut d.state,
                    NoticeTone::Error,
                    "没能在这台电脑上启动 Bosun".into(),
                    Some("请退出 Bosun 再打开。".into()),
                );
                Ok(())
            });
        }
    }

    pub(super) fn forget_local_use(&self) {
        let _ = self.save_computer_setting(SETTING_LOCAL_USE, Value::Null);
    }

    pub(super) fn finish_agent_setup(&self) -> Result<(), EngineError> {
        self.save_computer_setting(SETTING_AGENT_SETUP_DONE, json!(true))?;
        self.mutate(|d| {
            d.state.settings.agent_setup_done = true;
            Ok(())
        })
    }

    /// Shows which account waits for an approval, also after a restart.
    pub(super) fn set_pending_account(
        &self,
        account: Option<PendingAccountView>,
    ) -> Result<(), EngineError> {
        let value = match &account {
            Some(account) => serde_json::to_value(account).unwrap_or(Value::Null),
            None => Value::Null,
        };
        self.save_computer_setting(SETTING_PENDING_ACCOUNT, value)?;
        self.mutate(|d| {
            d.state.settings.pending_account = account;
            Ok(())
        })
    }

    /// The server no longer takes the session, so only a new sign-in helps.
    pub(super) fn expire_pending_account(&self) {
        let _ = self.mutate(|d| {
            d.pending_account_session = None;
            if let Some(account) = d.state.settings.pending_account.as_mut() {
                account.active = false;
            }
            Ok(())
        });
    }

    /// Gives up a sign-in that waits for an approval.
    pub(super) async fn forget_pending_account(&self) -> Result<(), EngineError> {
        let session = {
            let mut d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut join) = d.active_pairing_join.take() {
                if let Some(cancel) = join.cancel_tx.take() {
                    let _ = cancel.send(());
                }
                join.handle.abort();
            }
            d.pending_account_session.take()
        };
        self.set_pending_account(None)?;
        if let Some(session) = session
            && let Ok(client) = AccountHttpClient::new(&session.http_origin)
        {
            let _ = client.sign_out(&session.session_cookie).await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_daemon_that_refuses_is_not_asked_all_the_time() {
        let mut asked = 0;
        let refused = wait_for_daemon(Duration::from_secs(2), || {
            asked += 1;
            false
        });
        assert_eq!(refused, Err("local_service_timeout"));
        assert!((4..=8).contains(&asked), "{asked}");
        let mut answers = [false, false, true].into_iter();
        assert_eq!(wait_for_daemon(Duration::from_secs(2), || answers.next().unwrap()), Ok(()));
    }
}
