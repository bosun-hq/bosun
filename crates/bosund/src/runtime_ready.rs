//! Whether a runtime can start at all, asked before a thread is given to it.

use crate::config::user_home;
use crate::engine::EngineShared;
use crate::protocol::{LoginState, RuntimeId};
use crate::runtimes::catalog::probe_codex_live_with_usage;
use crate::runtimes::discovery::{find_runtime_binary, probe_one, DiscoveredRuntime};
use crate::runtimes::sign_in::codex_auth_file;

const CODEX_TIMEOUT_SECS: u64 = 10;

fn is_stopped(runtime: &DiscoveredRuntime) -> bool {
    !runtime.installed || runtime.summary.login == LoginState::LoggedOut
}

impl EngineShared {
    /// True only when `runtime` is missing or signed out. The last inventory can be minutes old, so what
    /// it says is checked again: the person may have just installed it or signed in.
    pub(crate) async fn cannot_run(&self, runtime: RuntimeId) -> bool {
        let seen = self.cached_runtimes.lock().unwrap().iter().find(|entry| entry.id == runtime).cloned();
        if !seen.as_ref().is_some_and(is_stopped) {
            return false;
        }
        if let (RuntimeId::Codex, Some(codex)) = (runtime, find_runtime_binary(runtime, &user_home())) {
            let answer = probe_codex_live_with_usage(&codex, CODEX_TIMEOUT_SECS, false).await;
            self.runtime_sign_in.lock().unwrap().codex_answered(&answer, &codex_auth_file());
        }
        // A refused prompt leaves an ACP agent signed out until a turn runs, so a turn may try unless no session opens.
        let may_try = match runtime {
            RuntimeId::Agy => self.ask_agy_sign_in().await != Some(false),
            runtime if runtime.speaks_acp() => crate::engine::ask_acp_catalog(self, runtime).await != Some(false),
            _ => false,
        };
        let mut now = probe_one(runtime, Some(&self.usage_store)).await;
        self.apply_sign_in(&mut now);
        if may_try { !now.installed } else { is_stopped(&now) }
    }
}
