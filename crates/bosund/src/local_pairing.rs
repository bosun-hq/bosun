//! `pair.sock`: the signed-in desktop app adds this machine to the user's account.
//!
//! The app and the daemon exchange lines of JSON, as in `packages/identity/src/pairing.ts`:
//! `pair_offer`, then the daemon's `join_request`, then `pair_done` once the app has added the
//! machine to the account's device list. The socket exists only while the machine has no account.

use chrono::Utc;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{watch, Notify};
use tracing::{info, warn};

use crate::crypto::DeviceIdentity;
use crate::identity_ext::{create_local_identity_bundle, parse_checkpoint, IdentityError, ListCheckpoint};
use crate::local_relay::{
    bind_private_socket, LocalAccountUpgradeRequest, LocalRelayBroker, LocalRelayError, PrivateSocket,
};
use crate::pairing::PLATFORM;
use crate::upgrade::{perform_local_account_upgrade, UpgradeContext};

pub(crate) const PAIR_SOCKET: &str = "pair.sock";
const MAX_LINE_BYTES: u64 = 65_536;
const PAIR_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) struct LocalPairing {
    pub(crate) broker: Arc<LocalRelayBroker>,
    pub(crate) upgrade: Arc<UpgradeContext>,
    pub(crate) machine_name: String,
    pub(crate) identity_notify: Arc<Notify>,
}

impl LocalPairing {
    /// Serves `pair.sock` whenever the machine has no account, until the daemon stops. A machine that
    /// leaves its account can join another one without a restart.
    pub(crate) fn serve(self, socket_dir: &Path, mut shutdown: watch::Receiver<bool>) -> Result<(), LocalRelayError> {
        let mut socket = if self.is_paired() { None } else { Some(bind_private_socket(socket_dir, PAIR_SOCKET)?) };
        let socket_dir = socket_dir.to_owned();
        tokio::spawn(async move {
            loop {
                if let Some(socket) = socket.take() {
                    self.serve_until_paired(&socket, &mut shutdown).await;
                    socket.remove();
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                    _ = shutdown.wait_for(|stop| *stop) => return,
                }
                if !self.is_paired() {
                    match bind_private_socket(&socket_dir, PAIR_SOCKET) {
                        Ok(bound) => socket = Some(bound),
                        Err(err) => {
                            warn!(error = %err, "failed to bind pair.sock again");
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                    }
                }
            }
        });
        Ok(())
    }

    async fn serve_until_paired(&self, socket: &PrivateSocket, shutdown: &mut watch::Receiver<bool>) {
        while !self.is_paired() {
            let accepted = tokio::select! {
                accepted = socket.listener.accept() => accepted,
                // The old app attaches the account through `local-relay.sock`.
                _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
                _ = shutdown.wait_for(|stop| *stop) => break,
            };
            let Ok((stream, _)) = accepted else {
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            };
            if !self.broker.is_trusted_peer(&stream, &socket.path, socket.inode).await {
                continue;
            }
            match tokio::time::timeout(PAIR_TIMEOUT, self.pair(stream)).await {
                Ok(Ok(())) => info!("this machine was added to an account"),
                Ok(Err(err)) => warn!(code = err.code(), "local pairing did not complete"),
                Err(_) => warn!(code = "timeout", "local pairing did not complete"),
            }
        }
    }

    fn is_paired(&self) -> bool {
        self.broker.attached_account().is_some()
    }

    async fn pair(&self, stream: UnixStream) -> Result<(), IdentityError> {
        let (reader, mut writer) = stream.into_split();
        let mut reader = BufReader::new(reader);
        let request = async {
            let offer = read_message(&mut reader, "pair_offer").await?;
            let account = offer["account"].as_str().unwrap_or_default().to_owned();
            let relay = offer["relay"].as_str().unwrap_or_default().to_owned();
            let offered = checkpoint(&offer, &account)?;
            let request = |action: &str, checkpoint| LocalAccountUpgradeRequest {
                action: action.to_owned(),
                account: account.clone(),
                relay: relay.clone(),
                daemon_instance_id: self.broker.daemon_instance_id().to_owned(),
                checkpoint,
                local_account: self.broker.active_account().unwrap_or_default(),
                local_device: self.upgrade.identity.device.clone(),
            };
            let prepared = perform_local_account_upgrade(&self.upgrade, request("prepare", None)).await?;
            let mut join = prepared["joinRequest"].clone();
            join["t"] = json!("join_request");
            join["account"] = json!(account);
            join["name"] = json!(self.machine_name);
            join["platform"] = json!(PLATFORM);
            write_message(&mut writer, &join).await?;

            let done = read_message(&mut reader, "pair_done").await?;
            if done["account"] != account.as_str() {
                return Err(IdentityError::new("wrong_account", "the app changed accounts"));
            }
            let added = checkpoint(&done, &account)?;
            if added.seq < offered.seq {
                return Err(IdentityError::new("rollback", "the device list went backwards"));
            }
            Ok(request("commit", Some(added)))
        };
        let commit = match request.await {
            Ok(commit) => commit,
            Err(err) => {
                let _ = write_message(&mut writer, &json!({ "t": "pair_abort", "reason": err.code() })).await;
                return Err(err);
            }
        };
        perform_local_account_upgrade(&self.upgrade, commit).await?;
        if ensure_local_identity(&self.broker, &self.upgrade.identity)? {
            self.identity_notify.notify_one();
        }
        Ok(())
    }
}

/// Adds this machine to an account that has it in its device list already: the last step of
/// `bosund join` and `bosund login`.
pub(crate) async fn commit_join(
    broker: &LocalRelayBroker,
    upgrade: &UpgradeContext,
    account: &str,
    relay: &str,
    added: ListCheckpoint,
) -> Result<(), IdentityError> {
    if broker.attached_account().is_some() {
        return Err(IdentityError::new("already_paired", "this machine is already paired"));
    }
    let request = LocalAccountUpgradeRequest {
        action: "commit".to_owned(),
        account: account.to_owned(),
        relay: relay.to_owned(),
        daemon_instance_id: broker.daemon_instance_id().to_owned(),
        checkpoint: Some(added),
        local_account: broker.active_account().unwrap_or_default(),
        local_device: upgrade.identity.device.clone(),
    };
    perform_local_account_upgrade(upgrade, request).await?;
    ensure_local_identity(broker, &upgrade.identity)?;
    Ok(())
}

/// The engine always runs on a local account, next to the user's account. A machine that joined an
/// account before it was used locally gets one here. Returns whether it was created.
pub(crate) fn ensure_local_identity(
    broker: &LocalRelayBroker,
    identity: &DeviceIdentity,
) -> Result<bool, IdentityError> {
    if broker.attached_account().is_none() || broker.active_account().is_some() {
        return Ok(false);
    }
    let now = Utc::now().timestamp_millis().max(1) as u64;
    let bundle = create_local_identity_bundle(identity, None, now)?;
    broker.seed_local_identity(&bundle.account, &bundle.entries, &bundle.grants)?;
    Ok(true)
}

fn checkpoint(message: &Value, account: &str) -> Result<ListCheckpoint, IdentityError> {
    let checkpoint = parse_checkpoint(&message["ckpt"])?;
    if checkpoint.account != account {
        return Err(IdentityError::new("wrong_account", "checkpoint is for another account"));
    }
    Ok(checkpoint)
}

async fn read_message(reader: &mut (impl AsyncBufReadExt + Unpin), kind: &str) -> Result<Value, IdentityError> {
    let mut line = Vec::new();
    let read = reader.take(MAX_LINE_BYTES + 1).read_until(b'\n', &mut line).await;
    if read.is_err() || line.is_empty() {
        return Err(IdentityError::new("pair_closed", "the app closed the pairing socket"));
    }
    if !line.ends_with(b"\n") {
        return Err(IdentityError::new("pair_limit", "pairing message is too long"));
    }
    let message: Value = serde_json::from_slice(&line)?;
    if message["t"] != kind {
        return Err(IdentityError::new("invalid", "unexpected pairing message"));
    }
    Ok(message)
}

async fn write_message(writer: &mut (impl AsyncWriteExt + Unpin), message: &Value) -> Result<(), IdentityError> {
    writer
        .write_all(format!("{message}\n").as_bytes())
        .await
        .map_err(|_| IdentityError::new("pair_closed", "the app closed the pairing socket"))
}
