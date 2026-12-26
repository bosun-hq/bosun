//! Takes a device or a machine off the account: a signed revoke, then a new account key that it never gets.

use super::*;
use crate::relay::revoke_devices_ws;
use bosun_protocol::CutoffItem;

/// Another device usually finishes the key change of its own removal within this time.
const HELP_AFTER: Duration = Duration::from_secs(10);
/// The connection of a computer that just signed in takes a moment.
const RETRIES: u32 = 15;
const RETRY_UP_TO: Duration = Duration::from_secs(10 * 60);

fn refused(code: &str) -> EngineError {
    EngineError::CommandRejected(code.to_owned())
}

/// The codes that say for sure that nothing was removed. Any other failure leaves it open.
fn known_refusal(error: RelayError) -> EngineError {
    if let RelayError::Crypto(text) = &error {
        let code = text.split(':').next().unwrap_or_default();
        if matches!(code, "fork" | "revoked_device" | "not_client" | "unknown_device") {
            return refused(code);
        }
    }
    error.into()
}

/// Whether this device can sign a change of the account's device list now.
fn is_signer(d: &EngineData) -> bool {
    d.mode == EngineMode::Live
        && d.devs_synced
        && matches!(d.state.auth_state, AuthState::SignedIn { .. })
        && d.state.connection_state == ConnectionState::Connected
}

/// The end of each thread that a machine wrote, as far as this device verified it. Anything after it stops counting,
/// so a thread that is still being read refuses the removal.
fn cutoff(d: &EngineData, writer: &str) -> Result<Vec<CutoffItem>, EngineError> {
    let unverified = || refused("cutoff_unrepresentable");
    let keyring = d.keyring.as_ref().ok_or_else(unverified)?;
    let mut threads: HashSet<String> = keyring
        .known_threads()
        .into_iter()
        .filter(|id| keyring.thread_writer(id) == Some(writer))
        .collect();
    threads.extend(
        d.state.threads.iter().filter(|t| t.machine_id == writer).map(|t| t.id.clone()),
    );
    let mut items = Vec::new();
    for thread in threads {
        if !thread.starts_with("thr_") || d.ended.is_deleted(&thread) {
            continue;
        }
        if !d.caught_up_threads.contains(&thread)
            || d.pending_records.contains(&thread)
        {
            return Err(unverified());
        }
        let Some((epoch, seq, hash, key)) = d.thread_record_heads.get(&thread) else {
            continue;
        };
        if keyring.thread_writer(&thread) != Some(writer)
            || keyring.thread_key(&thread, key, *epoch).is_none()
        {
            return Err(unverified());
        }
        items.push(CutoffItem {
            keys: keyring.cutoff_keys(&thread),
            thread,
            epoch: *epoch,
            seq: *seq,
            hash: b64u(hash),
        });
    }
    Ok(items)
}

impl ClientEngine {
    pub(super) async fn remove_device(&self, target: &str) -> Result<ActionOutcome, EngineError> {
        let _one_at_a_time = self.inner.device_removal.lock().await;
        let (revoke, mut change) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if d.local_device_revoked {
                return Err(refused("revoked_device"));
            }
            let Some(list) = d.device_list.as_ref().filter(|_| is_signer(&d)) else {
                return Err(refused("unavailable"));
            };
            let info = list.get(target).ok_or_else(|| refused("unknown_device"))?;
            if target == d.identity.device {
                return Err(refused("not_target"));
            }
            let cutoff = match info.role {
                _ if info.revoked_seq.is_some() => return Ok(ActionOutcome::Ok),
                DeviceRole::Machine => cutoff(&d, target)?,
                DeviceRole::Client => Vec::new(),
            };
            ((target.to_owned(), cutoff), ListChange::of(&d).ok_or_else(|| refused("unavailable"))?)
        };
        let done = change.send(&[revoke]).await;
        self.take_device_list(change).await;
        let (removed, unfinished) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let list = d.device_list.as_ref();
            (
                list.is_some_and(|list| !list.is_active(target)),
                list.is_some_and(DeviceList::account_key_publication_suspended),
            )
        };
        if unfinished {
            self.finish_removal_in(Duration::from_secs(1));
        }
        match done {
            Err(error) if !removed => Err(known_refusal(error)),
            _ => Ok(ActionOutcome::Ok),
        }
    }

    /// Takes the earlier entries of this computer off the account, so that it is listed once. What does not work now
    /// is tried at the next sign-in.
    pub(super) async fn replace_own_devices(&self, relay: &str, account: &str, own: &str) {
        let creds = self.inner.credentials.as_ref();
        let earlier = load_self_devices(creds, relay, account);
        add_self_device(creds, relay, account, own);
        for device in earlier.iter().filter(|id| *id != own) {
            for _ in 0..RETRIES {
                match self.remove_device(device).await {
                    // It never was in this account, or is not a device that can be removed.
                    Ok(_) => break,
                    Err(EngineError::CommandRejected(code)) if code == "unknown_device" => break,
                    Err(_) => tokio::time::sleep(Duration::from_secs(2)).await,
                }
            }
        }
        let still_there: Vec<String> = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let active = |id: &String| d.device_list.as_ref().is_none_or(|list| list.is_active(id));
            earlier.into_iter().filter(|id| id != own && active(id)).chain([own.to_owned()]).collect()
        };
        set_self_devices(creds, relay, account, &still_there);
    }

    /// Finishes the key change of a removal that was cut short, on this device or another.
    pub(super) fn finish_removal_in(&self, delay: Duration) {
        // The app may close the engine meanwhile, and its store has to close with it.
        let inner = Arc::downgrade(&self.inner);
        let one_at_a_time = self.inner.device_removal.clone();
        tokio::spawn(async move {
            let mut delay = delay;
            while delay <= RETRY_UP_TO {
                tokio::time::sleep(delay).await;
                // Whoever holds it does the same work, and starts this again if some is left.
                let Ok(_one_at_a_time) = one_at_a_time.try_lock() else { return };
                let Some(open) = inner.upgrade() else { return };
                let Some(mut change) = (ClientEngine { inner: open }).unfinished_removal() else { return };
                let _ = change.send(&[]).await;
                let Some(open) = inner.upgrade() else { return };
                ClientEngine { inner: open }.take_device_list(change).await;
                delay = (delay * 2).max(HELP_AFTER);
            }
        });
    }

    fn unfinished_removal(&self) -> Option<ListChange> {
        let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        (is_signer(&d) && needs_new_key(&d)).then(|| ListChange::of(&d)).flatten()
    }

    /// The relay also sends these entries, but the caller shows the result right away.
    async fn take_device_list(&self, change: ListChange) {
        let ListChange { device, list, .. } = change;
        let mut outbound = Vec::new();
        let mut local_removed = false;
        let _ = self.mutate(|d| {
            if active_account_id(d) == list.account() && d.identity.device == device.device {
                apply_verified_dev_entries(d, list.entries().to_vec(), &self.inner.store);
                local_removed = local_machine::takes_removal(d);
                ended_threads::follow_removed_writers(d, &mut outbound);
                if let Some(rh) = d.relay_handle.clone() {
                    outbound.push((rh, OutboundSyncAction::RequestGrants { after: d.grant_cursor }));
                }
            }
            Ok(())
        });
        send_outbound(outbound).await;
        if local_removed {
            self.offer_to_join_again();
        }
    }
}

/// What a change of the device list needs, apart from the engine.
struct ListChange {
    relay_url: String,
    device: DeviceIdentity,
    list: DeviceList,
}

impl ListChange {
    fn of(d: &EngineData) -> Option<Self> {
        Some(Self {
            relay_url: d.state.settings.relay_url.clone(),
            device: d.identity.clone(),
            list: d.device_list.clone()?,
        })
    }

    /// `list` is the relay's newest afterwards, also after an error.
    async fn send(&mut self, revoke: &[(String, Vec<CutoffItem>)]) -> Result<(), RelayError> {
        let now = now_ms().max(0) as u64;
        revoke_devices_ws(&self.relay_url, &self.device, &mut self.list, revoke, now).await
    }
}

/// Whether the account has no active key after a removal, and this device can make one.
fn needs_new_key(d: &EngineData) -> bool {
    !d.local_device_revoked
        && d.device_list.as_ref().is_some_and(|list| {
            list.account_key_publication_suspended() && list.is_active(&d.identity.device)
        })
}

/// When this device should look at an unfinished removal after new entries of the list.
pub(super) fn help_after(d: &EngineData, on_connect: bool) -> Option<Duration> {
    needs_new_key(d).then_some(if on_connect { Duration::ZERO } else { HELP_AFTER })
}
