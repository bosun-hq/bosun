//! Sign-in states only the runtime itself can tell: Codex may keep its sign-in in the system
//! keychain, and Antigravity's files are never read.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::protocol::{LoginState, RuntimeId};
use crate::engine::EngineShared;
use crate::runtimes::catalog::CodexLiveProbe;
use crate::runtimes::discovery::DiscoveredRuntime;
use crate::runtimes::acp::{dialect_of, quarantined};
use crate::runtimes::AdapterError;

type FileStamp = Option<(SystemTime, u64)>;

#[derive(Default)]
pub(crate) struct SignIn {
    /// Codex's last answer, or none in it when it did not answer, with the sign-in file as it was then.
    codex: Option<(Option<LoginState>, bool, FileStamp)>,
    /// What proved that Antigravity is signed out.
    agy_signed_out: Option<AgyProof>,
    /// What the other ACP CLIs last told, or none in it for one that was asked and did not tell.
    acp: std::collections::BTreeMap<RuntimeId, Option<bool>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgyProof {
    /// A session opened or was refused. It can also open with a sign-in that a prompt then refuses.
    Session,
    /// A turn ran or was refused, or the quota was read.
    Use,
}

/// What a turn told about the sign-in: it needs one, or it ran.
pub(crate) fn turn_told(shared: &EngineShared, runtime: RuntimeId, by: AgyProof, failure: Option<&AdapterError>) {
    let signed_in = match failure {
        _ if !runtime.speaks_acp() => return,
        None => true,
        Some(AdapterError::Failed(_, failure)) if dialect_of(runtime).is_some_and(|d| failure.message == d.sign_in_needed()) => false,
        Some(_) => return,
    };
    if runtime == RuntimeId::Agy {
        shared.agy_told(signed_in, by);
    } else {
        shared.acp_told(runtime, signed_in);
    }
}

pub(crate) fn codex_auth_file() -> PathBuf {
    std::env::var_os("CODEX_HOME")
        .filter(|dir| !dir.is_empty())
        .map_or_else(|| crate::config::user_home().join(".codex"), PathBuf::from)
        .join("auth.json")
}

fn stamp(file: &Path) -> FileStamp {
    let meta = std::fs::metadata(file).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

impl SignIn {
    /// Returns whether what discovery shows may have changed.
    pub(crate) fn codex_answered(&mut self, probe: &CodexLiveProbe, auth_file: &Path) -> bool {
        let now = Some((probe.login, probe.api_key_auth, stamp(auth_file)));
        std::mem::replace(&mut self.codex, now.clone()) != now
    }

    /// Whether the sign-in file changed after Codex's last answer.
    pub(crate) fn codex_signed_in_again(&self, auth_file: &Path) -> bool {
        self.codex.as_ref().is_some_and(|(_, _, seen)| *seen != stamp(auth_file))
    }

    /// Codex could not be asked about a changed sign-in file, so nothing is known about it. Without this it
    /// would be asked again at every check.
    pub(crate) fn codex_unreachable(&mut self, auth_file: &Path) {
        if self.codex_signed_in_again(auth_file) {
            self.codex_answered(&CodexLiveProbe::default(), auth_file);
        }
    }

    /// Only for proof: a CLI that did not answer has told nothing. Returns whether the sign-in changed.
    pub(crate) fn agy_told(&mut self, signed_in: bool, by: AgyProof) -> bool {
        let before = self.agy_signed_out;
        if before != Some(AgyProof::Use) || by == AgyProof::Use {
            self.agy_signed_out = (!signed_in).then_some(by);
        }
        before.is_some() != self.agy_signed_out.is_some()
    }

    /// Returns whether the sign-in changed. One that is told for the first time is a change.
    pub(crate) fn acp_told(&mut self, runtime: RuntimeId, signed_in: bool) -> bool {
        self.acp.insert(runtime, Some(signed_in)) != Some(Some(signed_in))
    }

    pub(crate) fn acp_asked(&mut self, runtime: RuntimeId) {
        self.acp.entry(runtime).or_default();
    }

    /// Whether to ask the CLI itself: it was not asked yet, or it was signed out.
    pub(crate) fn acp_is_open(&self, runtime: RuntimeId) -> bool {
        matches!(self.acp.get(&runtime), None | Some(Some(false)))
    }

    /// Whether an agent that only tells its sign-in itself is signed out.
    pub(crate) fn acp_signed_out(&self, runtime: RuntimeId) -> bool {
        if runtime == RuntimeId::Agy { self.agy_signed_out() } else { self.acp_signed_in(runtime) == Some(false) }
    }

    /// `None` when the CLI has not told.
    pub(crate) fn acp_signed_in(&self, runtime: RuntimeId) -> Option<bool> {
        self.acp.get(&runtime).copied().flatten()
    }

    pub(crate) fn agy_signed_out(&self) -> bool {
        self.agy_signed_out.is_some()
    }

    pub(crate) fn apply(&self, runtime: &mut DiscoveredRuntime, auth_file: &Path, data_dir: Option<&Path>) {
        if !runtime.installed {
            return;
        }
        let summary = &mut runtime.summary;
        match runtime.id {
            RuntimeId::Codex => {
                // A sign-in or sign-out in a terminal since then makes the answer old.
                let Some((login, api_key, _)) =
                    self.codex.as_ref().filter(|(_, _, seen)| *seen == stamp(auth_file))
                else {
                    return;
                };
                match login {
                    Some(login) => summary.login = *login,
                    None if summary.login == LoginState::LoggedIn => return,
                    None => summary.login_probe_failed = Some(true),
                }
                summary.api_key_auth = api_key.then_some(true);
                summary.account_count = match summary.login {
                    LoginState::LoggedIn => Some(1),
                    LoginState::LoggedOut => Some(0),
                    LoginState::Unknown => None,
                };
            }
            RuntimeId::Agy => {
                if self.agy_signed_out() {
                    summary.login = LoginState::LoggedOut;
                    summary.account_count = Some(0);
                    summary.login_probe_failed = None;
                    summary.quota_groups = None;
                }
            }
            RuntimeId::Grok | RuntimeId::Dsh | RuntimeId::Devin => {
                if let Some(signed_in) = self.acp_signed_in(runtime.id) {
                    summary.login = if signed_in { LoginState::LoggedIn } else { LoginState::LoggedOut };
                    summary.account_count = Some(u32::from(signed_in));
                }
            }
            RuntimeId::Claude => {}
        }
        let stopped = dialect_of(runtime.id)
            .zip(data_dir.zip(summary.version.as_deref()))
            .and_then(|(d, (dir, version))| quarantined(d, dir, version));
        if let Some(state) = stopped {
            summary.build_state = Some(state);
            summary.healthy = Some(false);
            summary.models = None;
            summary.quota_groups = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::RuntimeSummary;

    #[test]
    fn a_missing_antigravity_sign_in_hides_a_fresh_quota_until_the_cli_proves_a_new_one() {
        let mut state = SignIn::default();
        let shown = |state: &SignIn| {
            let mut row = codex(LoginState::LoggedIn);
            row.id = RuntimeId::Agy;
            row.summary.id = RuntimeId::Agy;
            row.summary.quota_groups = Some(Vec::new());
            state.apply(&mut row, Path::new("/none"), None);
            (row.summary.login, row.summary.quota_groups.is_some())
        };
        assert!(!state.agy_told(true, AgyProof::Session));
        assert_eq!(shown(&state), (LoginState::LoggedIn, true));
        assert!(state.agy_told(false, AgyProof::Session));
        assert!(!state.agy_told(false, AgyProof::Session));
        assert_eq!(shown(&state), (LoginState::LoggedOut, false));
        assert!(state.agy_told(true, AgyProof::Session));
        assert_eq!(shown(&state), (LoginState::LoggedIn, true));

        // After a prompt was refused, a session that opens proves nothing.
        assert!(state.agy_told(false, AgyProof::Use));
        for signed_in in [true, false, true] {
            assert!(!state.agy_told(signed_in, AgyProof::Session));
            assert_eq!(shown(&state), (LoginState::LoggedOut, false));
        }
        assert!(state.agy_told(true, AgyProof::Use));
        assert_eq!(shown(&state), (LoginState::LoggedIn, true));
    }

    fn codex(login: LoginState) -> DiscoveredRuntime {
        DiscoveredRuntime {
            id: RuntimeId::Codex,
            display_name: "Codex".into(),
            installed: true,
            binary_path: None,
            summary: RuntimeSummary {
                id: RuntimeId::Codex,
                version: Some("0.172.0".into()),
                login,
                api_key_auth: None,
                login_probe_failed: None,
                account_count: None,
                healthy: Some(true),
                limits: Vec::new(),
                quota_groups: None,
                models: None,
                build_state: None,
                relays_questions: None,
            },
        }
    }

    #[test]
    fn an_acp_agent_is_asked_until_it_is_signed_in() {
        let mut sign_in = SignIn::default();
        for runtime in [RuntimeId::Grok, RuntimeId::Dsh, RuntimeId::Devin] {
            assert!(sign_in.acp_is_open(runtime) && !sign_in.acp_signed_out(runtime), "nobody asked yet");
            assert!(sign_in.acp_told(runtime, false));
            // One that does not tell leaves what is known.
            sign_in.acp_asked(runtime);
            assert!(sign_in.acp_is_open(runtime) && sign_in.acp_signed_out(runtime));
            assert!(sign_in.acp_told(runtime, true));
            assert!(!sign_in.acp_is_open(runtime) && !sign_in.acp_signed_out(runtime));
        }
        assert!(!sign_in.acp_signed_out(RuntimeId::Codex) && !sign_in.acp_signed_out(RuntimeId::Agy));
        sign_in.agy_told(false, AgyProof::Session);
        assert!(sign_in.acp_signed_out(RuntimeId::Agy));
    }

    #[test]
    fn codex_says_whether_it_is_signed_in() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("auth.json");
        let mut state = SignIn::default();
        let probe = |login, api_key_auth| CodexLiveProbe { login, api_key_auth, ..Default::default() };
        let show = |state: &SignIn, found| {
            let mut row = codex(found);
            state.apply(&mut row, &file, None);
            (row.summary.login, row.summary.api_key_auth, row.summary.login_probe_failed)
        };

        // A sign-in in the keychain leaves no file.
        assert!(state.codex_answered(&probe(Some(LoginState::LoggedIn), false), &file));
        assert!(!state.codex_answered(&probe(Some(LoginState::LoggedIn), false), &file));
        assert_eq!(show(&state, LoginState::Unknown), (LoginState::LoggedIn, None, None));
        state.codex_answered(&probe(None, false), &file);
        assert_eq!(show(&state, LoginState::Unknown), (LoginState::Unknown, None, Some(true)));

        std::fs::write(&file, "{}").unwrap();
        state.codex_answered(&probe(Some(LoginState::Unknown), true), &file);
        assert_eq!(show(&state, LoginState::LoggedIn), (LoginState::Unknown, Some(true), None));
        state.codex_answered(&probe(Some(LoginState::LoggedOut), false), &file);
        assert_eq!(show(&state, LoginState::LoggedIn), (LoginState::LoggedOut, None, None));

        // `codex login` in a terminal writes the file again.
        std::fs::write(&file, "{\"tokens\":1}").unwrap();
        assert_eq!(show(&state, LoginState::LoggedIn), (LoginState::LoggedIn, None, None));
        assert!(state.codex_signed_in_again(&file));
        state.codex_answered(&probe(Some(LoginState::LoggedIn), false), &file);
        assert!(!state.codex_signed_in_again(&file));

        // Without a CLI that runs, a changed file is noticed once.
        state.codex_unreachable(&file);
        assert_eq!(show(&state, LoginState::Unknown).0, LoginState::LoggedIn);
        std::fs::write(&file, "{\"tokens\":12}").unwrap();
        state.codex_unreachable(&file);
        assert!(!state.codex_signed_in_again(&file));
        assert_eq!(show(&state, LoginState::Unknown), (LoginState::Unknown, None, Some(true)));
    }
}
