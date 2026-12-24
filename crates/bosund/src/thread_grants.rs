//! Keys of this machine's threads for clients that join the account later (§11.5).

use std::collections::HashSet;
use tracing::{error, warn};

use crate::engine::{EngineSession, EngineShared};
use crate::identity_ext::{build_thread_grant, commit_thread_key, CommittedKey, DeviceList};
use crate::upgrade::DirectRouteTarget;

impl EngineShared {
    /// Lets every client of the device list read the threads this machine writes. `session.list` must
    /// be complete: a grant names the list it was made under.
    pub(crate) fn grant_thread_clients(&self, session: &EngineSession) {
        let mut keys: Vec<CommittedKey> = {
            let threads = self.threads.lock().unwrap();
            threads
                .iter()
                .filter(|(_, state)| state.route == session.route)
                .filter_map(|(thread, state)| {
                    let nonce = state.nonce.as_deref()?;
                    // Fails for threads of an account this machine has left.
                    commit_thread_key(
                        &session.account, thread, nonce, &state.key_id, state.thread_key, 0, &self.identity,
                    )
                    .ok()
                })
                .collect()
        };
        if session.route == DirectRouteTarget::Remote {
            keys.extend(self.account_copy_keys());
            *self.account_list.lock().unwrap() = Some(session.list.clone());
        }
        self.grant_missing_clients(session.route, &session.list, &keys);
    }

    pub(crate) fn grant_missing_clients(&self, route: DirectRouteTarget, list: &DeviceList, keys: &[CommittedKey]) {
        let granted: HashSet<(String, String)> = match self.events.granted_keys() {
            Ok(granted) => granted,
            Err(err) => return error!(error = %err, "failed to read which devices have thread keys"),
        };
        for key in keys {
            let grants = match build_thread_grant(key, list, &self.identity) {
                Ok(grants) => grants,
                Err(err) => return warn!(error = %err, "thread keys wait for the device list"),
            };
            let missing: Vec<_> = grants
                .into_iter()
                .filter(|grant| {
                    let to = grant["to"].as_str().unwrap_or_default().to_owned();
                    !granted.contains(&(key.scope.clone(), to))
                })
                .collect();
            self.keep_thread_grants(route, &missing);
            for grant in missing {
                self.send_raw_envelope_on(route, grant.to_string());
            }
        }
    }
}
