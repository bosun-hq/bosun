//! Use of this computer without an account (§11.15), and what the app keeps per computer for its
//! first run: whether it was used this way, whether the agent page was done, and which account still
//! waits for the keys of its account.

use super::local_machine::{DaemonUpdate, LocalDaemon, blocking, local_error};
use super::*;
use crate::state::LocalMachineFault;

const SETTING_LOCAL_USE: &str = "local-use-v0";
const SETTING_AGENT_SETUP_DONE: &str = "agent-setup-done-v0";
const SETTING_PENDING_ACCOUNT: &str = "pending-account-v0";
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

impl ClientEngine {
    pub(super) fn save_computer_setting(&self, key: &str, value: Value) -> Result<(), EngineError> {
        let guard = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(store) = guard.as_ref() {
            store.set_setting(None, key, value)?;
        }
        Ok(())
    }

    pub(crate) fn say_that_earlier_profiles_exist(&self) {
        let _ = self.mutate(|d| {
            d.state.settings.earlier_sign_in_locked = true;
            Ok(())
        });
    }

    /// The account already knows the keys of the earlier build, so no other device has to be there.
    pub(super) async fn unlock_earlier_sign_in(&self) -> Result<ActionOutcome, EngineError> {
        let (account, relay, origin, session) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let pending = d.pending_account_session.as_ref().ok_or_else(|| local_error("earlier_sign_in_expired"))?;
            let session = AccountSession {
                user_id: String::new(),
                email: pending.email.clone(),
                session_cookie: pending.session_cookie.to_string(),
            };
            (pending.account_id.clone(), pending.ws_url.clone(), pending.http_origin.clone(), session)
        };
        let mut before = None;
        loop {
            let credentials = Arc::clone(&self.inner.credentials);
            let (of_relay, of_account) = (relay.clone(), account.clone());
            let found = tokio::task::spawn_blocking(move || credentials.earlier_device(&of_relay, &of_account, before))
                .await
                .map_err(|_| local_error("earlier_sign_in_unusable"))?
                .map_err(|err| {
                    tracing::warn!(%err, "the keys of the earlier build were not read");
                    local_error(match err {
                        CredentialError::Locked => "earlier_sign_in_locked",
                        _ => "earlier_sign_in_declined",
                    })
                })?;
            let Some((profile, device)) = found else { return Err(local_error("earlier_sign_in_unusable")) };
            before = Some(profile);
            match verify_device_on_relay_ws(&relay, &account, &device).await {
                Ok(()) => {
                    save_account_device(self.inner.credentials.as_ref(), &relay, &account, &device)?;
                    let client = AccountHttpClient::new(&origin)?;
                    return self.complete_account_sign_in(&client, session, origin, relay).await;
                }
                // It was in another account, or was removed.
                Err(err @ RelayError::AuthFailed(_)) => tracing::warn!(%err, "the account does not take the earlier keys"),
                Err(err) => return Err(err.into()),
            }
        }
    }

    /// The sign-in page tells it while this app runs.
    pub(crate) fn say_that_sign_in_was_unreadable(&self) {
        let _ = self.mutate(|d| {
            d.state.settings.earlier_sign_in_unreadable = true;
            Ok(())
        });
    }

    /// Starts the bundled daemon if none runs, and works with it directly.
    /// With `leave`, which the person has to confirm, this computer leaves the account it is in first.
    pub(super) async fn start_local_use(&self, leave: bool) -> Result<(), EngineError> {
        self.leave_refused_account().await?;
        let daemon = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            match d.state.auth_state {
                AuthState::SignedIn { .. } => return Err(local_error("local_signed_in")),
                AuthState::LocalOnly if d.relay_handle.is_some() => return Ok(()),
                _ => {}
            }
            LocalDaemon::of(&d)
        };
        let socket = editor::resolve_local_socket_dir(daemon.sockets.as_deref())
            .map(|dir| dir.join("local-relay.sock"))
            .ok_or_else(|| local_error("local_service_failed"))?;

        #[cfg(unix)]
        self.replace_if_silent(&daemon).await?;
        // A sign-out may have been cut off before the daemon heard of it.
        self.finish_leaving_account().await;
        let engine = self.clone();
        let started = blocking(move || {
            let mut status = daemon.inspect();
            if status.refuses {
                // Only its end helps, and that would end its work.
                return Err("local_busy");
            }
            if status.paired {
                let account = status.account_id.as_deref().filter(|_| leave).ok_or("local_in_use")?;
                super::local_sign_out::leave(account, daemon.sockets.as_deref(), daemon.home.as_deref(), daemon.cli.as_deref())
                    .map_err(|err| {
                        tracing::warn!(%err, "this computer did not leave the account it is in");
                        "local_leave_failed"
                    })?;
                status = daemon.wait(None, |new| !new.paired)?;
            }
            let update = daemon.update(&status);
            engine.note_daemon_update(&update);
            let replace = update == DaemonUpdate::Due;
            if status.running && status.socket_path.is_some() && !replace {
                return Ok(());
            }
            let child = daemon.start()?;
            daemon
                .wait(child, |new| new.socket_path.is_some() && (!replace || new.commit != status.commit))
                .map(|_| ())
        });
        #[cfg(unix)]
        self.tell_if_slow(started).await?;
        #[cfg(not(unix))]
        started.await?;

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
        let Err(err) = self.start_local_use(false).await else {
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
            self.local_machine_fault(Some(LocalMachineFault::Failed));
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

    /// Shows which account waits for its keys, also after a restart.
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

    /// The keys of the account came, but this computer could not store them. Its session was closed with
    /// their arrival, so another try needs a new sign-in.
    pub(super) fn sign_in_not_saved(&self) {
        let _ = self.mutate(|d| {
            if let Some(account) = d.state.settings.pending_account.as_mut() {
                account.active = false;
                account.not_saved = true;
                account.joining = false;
                account.code = None;
            }
            Ok(())
        });
    }

    /// Gives up a sign-in that waits for the keys.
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
