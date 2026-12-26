//! Invites one machine with a `bosun join` command (§11.8, `sponsor_invite`). The engine keeps the
//! room, the keys and the channel. The page only gets what the person has to see, and answers.

use super::*;
use crate::pairing::{
    LocalMachinePairOutcome, MachineInvite, MachineInviteQuestion, pair_error_code,
    run_machine_invite_sponsor,
};

/// How long one poll waits for the next step, so that the page needs no timer of its own.
const POLL_WAIT: Duration = Duration::from_secs(20);
/// How long a list of devices that is still coming in may take to reach the entry of this app.
const LIST_WAIT: Duration = Duration::from_secs(10);

/// How far an invite is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "stage", rename_all = "snake_case")]
pub enum MachineInviteStage {
    /// No machine has taken the command yet.
    Waiting,
    /// The person compares these digits with the ones in the machine's terminal.
    Digits { digits: String },
    /// The digits matched on both sides. The person decides about exactly this machine.
    Confirm {
        device: String,
        name: String,
        platform: String,
    },
    Paired {
        device: String,
        name: String,
        platform: String,
    },
    Failed { code: String },
}

impl MachineInviteStage {
    fn name(&self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Digits { .. } => "digits",
            Self::Confirm { .. } => "confirm",
            Self::Paired { .. } => "paired",
            Self::Failed { .. } => "failed",
        }
    }
}

/// The one invite of this app. Dropping it drops `_cancel`, which ends the sponsor task and burns
/// the room, so every way to lose the account only has to clear the slot.
pub(super) struct ActiveMachineInvite {
    id: String,
    stage: watch::Sender<MachineInviteStage>,
    /// Takes the answer to the question of the current stage, once.
    answer: Option<oneshot::Sender<bool>>,
    _cancel: oneshot::Sender<()>,
}

fn invite_error(code: &str) -> EngineError {
    EngineError::MachineInvite {
        code: code.to_owned(),
    }
}

fn slot<'a>(d: &'a mut EngineData, id: &str) -> Option<&'a mut ActiveMachineInvite> {
    d.machine_invite.as_mut().filter(|invite| invite.id == id)
}

impl ClientEngine {
    fn lock_data(&self) -> std::sync::MutexGuard<'_, EngineData> {
        self.inner.data.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Right after connecting, the list can end before the entry of this app. That is not a removal.
    async fn own_entry_arrived(&self) {
        let arrives = || {
            let d = self.lock_data();
            d.state.connection_state == ConnectionState::Connected
                && d.device_list.as_ref().is_none_or(|list| list.get(&d.identity.device).is_none())
        };
        let deadline = tokio::time::Instant::now() + LIST_WAIT;
        while arrives() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Opens a room for one machine. An earlier invite ends, so only the newest command works.
    pub(super) async fn create_machine_invite(&self) -> Result<ActionOutcome, EngineError> {
        self.own_entry_arrived().await;
        let id = b64u(&random_bytes::<16>());
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        let (account_id, relay_url, device, list) = {
            let mut d = self.lock_data();
            let AuthState::SignedIn { account_id, .. } = &d.state.auth_state else {
                return Err(invite_error("disconnected"));
            };
            if d.mode != EngineMode::Live
                || d.state.connection_state != ConnectionState::Connected
            {
                return Err(invite_error("disconnected"));
            }
            let account_id = account_id.clone();
            let Some(list) = d
                .device_list
                .clone()
                .filter(|list| list.account() == account_id && list.head().is_some())
            else {
                return Err(invite_error("disconnected"));
            };
            if list.require_open().is_err() {
                return Err(invite_error("fork"));
            }
            if list.get(&d.identity.device).is_none() {
                return Err(invite_error("disconnected"));
            }
            if list
                .require_active(&d.identity.device, Some(DeviceRole::Client))
                .is_err()
            {
                return Err(invite_error("revoked_device"));
            }
            d.machine_invite = Some(ActiveMachineInvite {
                id: id.clone(),
                stage: watch::channel(MachineInviteStage::Waiting).0,
                answer: None,
                _cancel: cancel_tx,
            });
            (
                account_id,
                d.state.settings.relay_url.clone(),
                d.identity.clone(),
                list,
            )
        };

        let opened = tokio::select! {
            biased;
            _ = &mut cancel_rx => Err(invite_error("cancelled")),
            opened = MachineInvite::open(&relay_url) => {
                opened.map_err(|err| match pair_error_code(&err) {
                    "pair_closed" => invite_error("disconnected"),
                    code => invite_error(code),
                })
            }
        };
        let invite = match opened {
            Ok(invite) => invite,
            Err(err) => {
                self.cancel_machine_invite(&id);
                return Err(err);
            }
        };
        let outcome = ActionOutcome::MachineInviteCreated {
            id: id.clone(),
            locator: invite.locator().to_owned(),
            relay_url,
            expires_at_ms: invite.expires_at_ms(),
        };

        let engine = self.clone();
        tokio::spawn(async move {
            let ask = |question| engine.ask_about_machine(&id, question);
            let result =
                run_machine_invite_sponsor(invite, &account_id, &device, list, cancel_rx, ask)
                    .await;
            engine.finish_machine_invite(&id, &account_id, result).await;
        });
        Ok(outcome)
    }

    /// Shows a question. Without a slot the invite is over, and the dropped sender means no.
    fn ask_about_machine(
        &self,
        id: &str,
        question: MachineInviteQuestion,
    ) -> oneshot::Receiver<bool> {
        let (answer, answered) = oneshot::channel();
        if let Some(invite) = slot(&mut self.lock_data(), id) {
            invite.answer = Some(answer);
            invite.stage.send_replace(match question {
                MachineInviteQuestion::Digits(digits) => MachineInviteStage::Digits { digits },
                MachineInviteQuestion::Machine {
                    device,
                    name,
                    platform,
                } => MachineInviteStage::Confirm {
                    device,
                    name,
                    platform,
                },
            });
        }
        answered
    }

    async fn finish_machine_invite(
        &self,
        id: &str,
        account_id: &str,
        result: Result<LocalMachinePairOutcome, RelayError>,
    ) {
        let relay = self.mutate(|d| {
            // Signing out cleared the slot, and then the entries belong to no open account.
            if slot(d, id).is_none() {
                return Ok(None);
            }
            let (stage, relay) = match result {
                Ok(outcome) => {
                    apply_verified_dev_entries(d, outcome.updated_entries, &self.inner.store);
                    let stage = MachineInviteStage::Paired {
                        device: outcome.machine_device_id,
                        name: outcome.machine_name,
                        platform: outcome.machine_platform,
                    };
                    (stage, d.relay_handle.clone())
                }
                Err(err) => {
                    let code = pair_error_code(&err).to_owned();
                    (MachineInviteStage::Failed { code }, None)
                }
            };
            if let Some(invite) = slot(d, id) {
                invite.answer = None;
                invite.stage.send_replace(stage);
            }
            Ok(relay)
        });
        // The machine reports its programs as soon as it is in.
        if let Ok(Some(relay)) = relay {
            let _ = relay
                .subscribe_discovery_after(account_id.to_owned(), None)
                .await;
        }
    }

    /// Waits until the invite has left the stage that the page has `seen`, for a bounded time.
    pub(super) async fn poll_machine_invite(
        &self,
        id: &str,
        seen: Option<&str>,
    ) -> Result<ActionOutcome, EngineError> {
        let mut stage = slot(&mut self.lock_data(), id)
            .map(|invite| invite.stage.subscribe())
            .ok_or_else(|| invite_error("cancelled"))?;
        let moved_on = tokio::time::timeout(
            POLL_WAIT,
            stage.wait_for(|stage| Some(stage.name()) != seen),
        )
        .await
        .map(|changed| changed.map(|stage| stage.clone()).ok());
        match moved_on {
            Ok(Some(stage)) => Ok(ActionOutcome::MachineInvite(stage)),
            Ok(None) => Err(invite_error("cancelled")),
            Err(_) => Ok(ActionOutcome::MachineInvite(stage.borrow().clone())),
        }
    }

    /// Answers the open question. `machine` names the machine that the person saw, and is absent
    /// for the digits, so an answer can never count for another question or another machine.
    pub(super) fn answer_machine_invite(
        &self,
        id: &str,
        machine: Option<&str>,
        accept: bool,
    ) -> Result<ActionOutcome, EngineError> {
        let mut d = self.lock_data();
        let invite = slot(&mut d, id).ok_or_else(|| invite_error("cancelled"))?;
        // The machine may have given up while the person was looking at the question.
        if let MachineInviteStage::Failed { code } = &*invite.stage.borrow() {
            return Err(invite_error(code));
        }
        let fits = match (&*invite.stage.borrow(), machine) {
            (MachineInviteStage::Digits { .. }, None) => true,
            (MachineInviteStage::Confirm { device, .. }, Some(machine)) => device == machine,
            _ => false,
        };
        let answer = if fits { invite.answer.take() } else { None };
        let answer = answer.ok_or_else(|| invite_error("invalid"))?;
        let _ = answer.send(accept);
        Ok(ActionOutcome::Ok)
    }

    pub(super) fn cancel_machine_invite(&self, id: &str) {
        let mut d = self.lock_data();
        if slot(&mut d, id).is_some() {
            d.machine_invite = None;
        }
    }
}
