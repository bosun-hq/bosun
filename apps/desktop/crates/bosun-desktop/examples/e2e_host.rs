//! Headless `bosun-desktop` process probe exercising the EXACT production startup path
//! (`LaunchConfig::from_args_and_env` -> `init_desktop_engine` -> `RuntimeBridge` -> `DesktopWebHost`)
//! for cross-language and multi-process cold-restart integration tests.
//!
//! NEVER outputs or logs any private key material.

use std::io::{self, BufRead, Write};

use bosun_client_core::ClientAction;
use bosun_client_core::bosun_protocol::join_request;
use bosun_desktop::{
    DesktopWebHost, LaunchConfig, RuntimeBridge, init_desktop_engine, resolve_web_dist_dir,
};
use serde_json::{Value, json};

fn main() {
    let config = LaunchConfig::from_args_and_env(
        std::env::args(),
        std::env::var("BOSUN_CLIENT_RELAY_URL").ok(),
        std::env::var("BOSUN_CLIENT_DATA_DIR").ok(),
        std::env::var("BOSUN_CLIENT_ACCOUNT_ID").ok(),
        std::env::var("BOSUN_CLIENT_CREDENTIAL_KEY_FILE").ok(),
    );

    let (engine, should_auto_connect) = match init_desktop_engine(&config) {
        Ok(res) => res,
        Err(err) => {
            eprintln!("init_desktop_engine failed: {err}");
            std::process::exit(2);
        }
    };
    let bridge = RuntimeBridge::new(engine.clone()).expect("failed to start RuntimeBridge");

    let web_dist = resolve_web_dist_dir(config.web_dist_dir.as_deref())
        .expect("could not resolve web dist directory");
    let web_host = DesktopWebHost::start(&bridge, web_dist).expect("failed to start DesktopWebHost");

    if should_auto_connect {
        let relay_url = engine.state().settings.relay_url.clone();
        if let Err(err) = bridge.block_on(engine.dispatch(ClientAction::ConnectLiveRelay {
            relay_url,
        })) {
            eprintln!("auto-connect failed: {err}");
        }
    }

    // Test host only: same branch as main.rs for local-only use.
    if !should_auto_connect
        && (std::env::var_os("E2E_FORCE_LOCAL").is_some() || matches!(engine.state().auth_state, bosun_client_core::AuthState::LocalOnly))
    {
        if let Err(err) = bridge.block_on(engine.dispatch(ClientAction::ConnectLocalRelay { socket_path: std::env::var_os("BOSUN_LOCAL_SOCKET_DIR").map(|d| std::path::PathBuf::from(d).join("local-relay.sock")) })) {
            eprintln!("local connect failed: {err}");
        }
    }

    let id = engine.device_identity();
    let st = engine.state();
    let account_for_join = match &st.auth_state {
        bosun_client_core::AuthState::SignedIn { account_id, .. } => Some(account_id.clone()),
        _ => config.account_id.clone(),
    };
    let join_req = account_for_join.as_deref().map(|acc| join_request(&id, acc));

    let ready = json!({
        "ready": true,
        "deviceId": id.device,
        "joinRequest": join_req,
        "webHostUrl": web_host.base_url(),
        "webBootstrapUrl": web_host.mint_bootstrap_url(),
        "shouldAutoConnect": should_auto_connect,
        "offlineMachineCount": st.machines.len(),
        "offlineThreadCount": st.threads.len(),
        "relayUrl": st.settings.relay_url,
    });
    println!("{ready}");
    let _ = io::stdout().flush();

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(cmd) = serde_json::from_str::<Value>(trimmed) else {
            println!("{}", json!({ "ok": false, "error": "invalid_json" }));
            let _ = io::stdout().flush();
            continue;
        };
        match cmd["cmd"].as_str() {
            Some("connect") => {
                let relay_url = cmd["relayUrl"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| engine.state().settings.relay_url.clone());
                let res = bridge.block_on(engine.dispatch(ClientAction::ConnectLiveRelay {
                    relay_url,
                }));
                let out = match res {
                    Ok(_) => json!({ "ok": true }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                };
                println!("{out}");
                let _ = io::stdout().flush();
            }
            Some("disconnect") => {
                engine.disconnect_relay();
                println!("{}", json!({ "ok": true }));
                let _ = io::stdout().flush();
            }
            Some("quit") => {
                engine.disconnect_relay();
                println!("{}", json!({ "ok": true, "exiting": true }));
                let _ = io::stdout().flush();
                break;
            }
            _ => {
                println!("{}", json!({ "ok": false, "error": "unknown_cmd" }));
                let _ = io::stdout().flush();
            }
        }
    }

    drop(web_host);
    drop(bridge);
    drop(engine);
}
