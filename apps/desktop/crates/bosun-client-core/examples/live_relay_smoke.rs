//! Cross-language live loopback smoke binary for `bosun-client-core`.
//!
//! Connects to a real Bosun `apps/account` WebSocket relay using `RelayClient`,
//! verifies Ed25519 challenge-response handshake, syncs & cryptographically verifies
//! the `DeviceList` (`devs` -> `dev` -> `devs_end`), computes the verified `ListCheckpoint`,
//! fetches `grants` + `discs`, submits a sealed & Ed25519-signed `approve` CommandEnvelope
//! carrying that Rust-verified `ckpt`, and waits for the relay's `queued` acknowledgement.

use std::time::Duration;

use bosun_client_core::{
    BackoffSchedule, RelayClient, RelayClientConfig, RelayEvent, RelayWireMessage,
    build_signed_command_with_checkpoint,
};
use bosun_crypto::{device_id_of, ed25519_public_key, from_b64u_fixed, x25519_public_key};
use bosun_protocol::{DeviceIdentity, DeviceList, DeviceRole, RelayAuthMode};
use serde_json::{Value, json};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 9 {
        eprintln!(
            "Usage: live_relay_smoke <ws_url> <account_id> <device_id> <sign_seed_b64u> <box_secret_b64u> <target_device_id> <target_box_pk_b64u> <thread_id>"
        );
        std::process::exit(2);
    }

    let ws_url = &args[1];
    let account_id = &args[2];
    let device_id = &args[3];
    let sign_seed = from_b64u_fixed::<32>(&args[4])?;
    let box_secret = from_b64u_fixed::<32>(&args[5])?;
    let target_device_id = &args[6];
    let target_box_pk = from_b64u_fixed::<32>(&args[7])?;
    let thread_id = &args[8];

    let sign_public = ed25519_public_key(&sign_seed);
    let box_public = x25519_public_key(&box_secret);
    let identity = DeviceIdentity {
        device: device_id_of(&sign_public),
        role: DeviceRole::Client,
        sign_seed,
        sign_public,
        box_secret,
        box_public,
    };
    if identity.device != *device_id {
        return Err(format!(
            "derived device id {} does not match expected {}",
            identity.device, device_id
        )
        .into());
    }

    let config = RelayClientConfig {
        relay_url: ws_url.clone(),
        account_id: account_id.clone(),
        identity: identity.clone(),
        mode: RelayAuthMode::Device,
        dev_token: None,
        backoff: BackoffSchedule::default(),
        handshake_timeout: Duration::from_secs(5),
    };

    let (welcome_device, _online, handle, mut events) = RelayClient::connect_once(config).await?;

    // 1. Sync device list from real Bun apps/account server and verify the hash chain in Rust.
    handle.request_devs(account_id.clone(), 0).await?;
    let mut raw_dev_entries: Vec<Value> = Vec::new();
    let deadline_devs = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline_devs.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, events.recv()).await {
            Ok(Some(RelayEvent::Message(RelayWireMessage::Devs { entries, head }))) => {
                raw_dev_entries.extend(entries);
                if head.is_some() {
                    break;
                }
            }
            Ok(Some(RelayEvent::Message(RelayWireMessage::DevsEnd { more, next, .. }))) => {
                if more {
                    handle.request_devs(account_id.clone(), next).await?;
                } else {
                    break;
                }
            }
            Ok(Some(RelayEvent::Message(RelayWireMessage::Error { code, message, .. }))) => {
                return Err(format!("relay error during devs sync {code}: {message}").into());
            }
            Ok(Some(_)) => {}
            Ok(None) => return Err("relay closed during devs sync".into()),
            Err(_) => return Err("timed out waiting for devs_end".into()),
        }
    }

    let verified_list = DeviceList::verify(account_id, &raw_dev_entries, None)?;
    let checkpoint = verified_list.checkpoint()?;

    // 2. Fetch grants & discovery, then submit a sealed & Ed25519-signed approve command WITH verified ckpt!
    handle.request_grants(0).await?;
    handle.subscribe_discovery(account_id.clone()).await?;

    let cmd_id = "cmd_rust_live_e2e_001";
    let envelope = build_signed_command_with_checkpoint(
        &identity,
        target_device_id,
        &target_box_pk,
        cmd_id,
        &json!({
            "op": "approve",
            "thread": thread_id,
            "item": "itm_rust_ap_1",
            "request": "req_rust_e2e_1",
            "decision": "approve_once",
        }),
        &checkpoint,
    )?;
    handle.submit_command(&envelope).await?;

    let mut saw_grants = false;
    let mut saw_queued = false;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && !(saw_grants && saw_queued) {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, events.recv()).await {
            Ok(Some(RelayEvent::Message(msg))) => match msg {
                RelayWireMessage::Grants { .. } | RelayWireMessage::GrantsEnd { .. } => {
                    saw_grants = true
                }
                RelayWireMessage::CmdAck { id, accepted, .. } if id == cmd_id && accepted => {
                    saw_queued = true;
                }
                RelayWireMessage::Error { code, message, .. } => {
                    return Err(format!("relay returned error {code}: {message}").into());
                }
                _ => {}
            },
            Ok(Some(RelayEvent::Disconnected { reason, .. })) => {
                return Err(format!("relay disconnected early: {reason}").into());
            }
            Ok(Some(_)) => {}
            Ok(None) => return Err("relay event stream closed".into()),
            Err(_) => break,
        }
    }

    if !(saw_grants && saw_queued) {
        return Err(format!(
            "incomplete sync: saw_grants={saw_grants} saw_queued={saw_queued}"
        )
        .into());
    }

    println!(
        "{}",
        json!({
            "ok": true,
            "welcomeDevice": welcome_device,
            "commandId": cmd_id,
            "verifiedDevEntries": raw_dev_entries.len(),
            "checkpointSeq": checkpoint.seq,
            "checkpointHash": checkpoint.hash,
            "sawGrants": saw_grants,
            "sawQueued": saw_queued,
        })
    );
    handle.close();
    Ok(())
}
