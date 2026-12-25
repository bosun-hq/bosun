//! Connects the development ports to the daemon.

use std::sync::{Arc, Weak};

use serde_json::{json, Value};
use tracing::warn;

use super::{Host, Launch, Ports, Route, Target, SCAN_INTERVAL};
use crate::config::save_config;
use crate::engine::{EngineShared, SharedPorts};
use crate::identity_ext::is_direct_id;
use crate::upgrade::{extract_direct_unavailable_id, DirectRouteTarget};

pub(crate) struct EngineHost(Weak<EngineShared>);

impl From<DirectRouteTarget> for Route {
    fn from(route: DirectRouteTarget) -> Self {
        match route {
            DirectRouteTarget::Local => Self::LocalRelay,
            DirectRouteTarget::Remote => Self::Relay,
        }
    }
}

impl Host for EngineHost {
    fn now(&self) -> i64 {
        chrono::Utc::now().timestamp_millis()
    }

    fn target(&self, thread: &str) -> Target {
        let Some(shared) = self.0.upgrade() else { return Target::Unknown };
        let own = shared.original_thread(thread);
        let Some(cwd) = shared.threads.lock().unwrap().get(&own).map(|state| state.cwd.clone()) else {
            return Target::Unknown;
        };
        if cwd.starts_with(shared.paths.home.join("scratch")) {
            Target::Scratch
        } else if shared.allows_thread_commands(&own) {
            Target::Thread(own)
        } else {
            Target::Unknown
        }
    }

    fn launches(&self) -> Vec<Launch> {
        crate::agent_session::launches()
    }

    fn closing(&self, thread: &str) -> bool {
        let Some(shared) = self.0.upgrade() else { return true };
        let project = shared.threads.lock().unwrap().get(thread).and_then(|state| state.project_id.clone());
        project.is_some_and(|project| shared.projects.resolve(&project).is_none())
    }

    fn send(&self, route: Route, device: &str, text: &str) -> bool {
        let Some(shared) = self.0.upgrade() else { return false };
        let relay = match route {
            Route::Private => return shared.direct_lan.send_to_peer(device, text),
            Route::Door => return shared.account_door.send_direct(device, text),
            Route::LocalRelay => &shared.relay_tx,
            Route::Relay if shared.direct_bridge.is_remote_connected() => &shared.remote_relay_tx,
            Route::Relay => return false,
        };
        let relay = relay.lock().unwrap();
        relay.as_ref().is_some_and(|relay| relay.send(text.to_owned()).is_ok())
    }
}

/// The operator's choice, which a client can't change.
fn forced() -> bool {
    std::env::var("BOSUN_DEV_PORTS").as_deref() == Ok("1")
}

/// Scans while the machine's setting or the operator turns it on. A shared token can't tell clients apart, so ports stay
/// off with it.
pub(crate) fn start(shared: &Arc<EngineShared>, shared_token: bool, mut shutdown: tokio::sync::watch::Receiver<bool>) {
    if shared_token {
        if forced() {
            warn!("development ports are off with a shared relay token");
        }
        return;
    }
    let ports: SharedPorts = Ports::new(EngineHost(Arc::downgrade(shared)), shared.identity.clone(), Arc::clone(&shared.terminal_device_list));
    ports.set_on(forced() || shared.config.lock().unwrap().development_ports);
    if shared.ports.set(Arc::clone(&ports)).is_err() {
        return;
    }
    let mut on = ports.on.subscribe();
    let bridge = Arc::clone(&shared.direct_bridge);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SCAN_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let stop = tokio::select! {
                _ = shutdown.wait_for(|stop| *stop) => true,
                _ = async {
                    let _ = on.wait_for(|on| *on).await;
                    tick.tick().await;
                } => false,
            };
            if stop {
                break;
            }
            if !bridge.is_remote_connected() {
                ports.connection_changed(None, Route::Relay);
            }
            ports.refresh().await;
        }
        ports.stop();
    });
}

/// What the inventory says about it: nothing where the machine can't offer ports.
pub(crate) fn inventory(shared: &EngineShared) -> Option<Value> {
    let on = shared.ports.get()?.is_on();
    let mut state = json!({ "enabled": on });
    if forced() {
        state["locked"] = json!(true);
    }
    Some(state)
}

/// `development_ports_set { enabled }`: lets the person's devices see and open the servers of threads on this machine.
pub(crate) fn handle_set(shared: &EngineShared, body: &Value) -> Result<(), &'static str> {
    let closed = body.as_object().is_some_and(|map| map.keys().all(|key| matches!(key.as_str(), "op" | "ckpt" | "enabled")));
    let enabled = body["enabled"].as_bool().filter(|_| closed).ok_or("invalid")?;
    let ports = shared.ports.get().filter(|_| !forced()).ok_or("unavailable")?;
    let mut cfg = shared.config.lock().unwrap();
    if cfg.development_ports != enabled {
        cfg.development_ports = enabled;
        if let Err(error) = save_config(&shared.paths, &cfg) {
            warn!(%error, "failed to persist development_ports_set");
            cfg.development_ports = !enabled;
            return Err("unavailable");
        }
    }
    ports.set_on(enabled);
    Ok(())
}

/// Takes a message meant for the ports. Everything else is left to the terminals.
pub(crate) fn receive(shared: &EngineShared, message: &Value, route: Route) -> bool {
    let id = message["cmd"]["id"].as_str().unwrap_or_default();
    if !is_direct_id(id) {
        return false;
    }
    if let Some(ports) = shared.ports.get() {
        ports.receive(message, route);
    }
    true
}

/// Watches for lost connections and for messages the relay could not deliver.
pub(crate) fn observe(shared: &EngineShared, message: &Value, route: Route) {
    let Some(ports) = shared.ports.get() else { return };
    match message["t"].as_str().unwrap_or_default() {
        "welcome" => ports.connection_changed(None, route),
        // A relay announces every new socket of a device, also while an older one is still open.
        "presence" | "direct_presence" => ports.connection_changed(message["device"].as_str(), route),
        _ => {
            if let Some(id) = extract_direct_unavailable_id(message) {
                ports.undelivered(id);
            }
        }
    }
}
