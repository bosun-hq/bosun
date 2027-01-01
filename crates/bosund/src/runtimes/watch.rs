//! Notices, from file times alone, that an agent's CLI was installed, updated or removed, or that the person
//! signed in to it. No CLI runs for this, and no sign-in file is opened.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::config::user_home;
use crate::protocol::RuntimeId;
use crate::runtimes::discovery::find_runtime_binary;
use crate::usage_history::{claude_account_on_disk, claude_metadata_path};

pub(crate) const CHECK_MS: i64 = 10_000;
/// A CLI can still be unpacking when it is first seen, so it is looked at once more.
const AGAIN_MS: i64 = 20_000;
/// How often an ACP agent, which keeps its sign-in where only it can read it, is asked whether it is signed in.
const SIGN_IN_MS: i64 = 25_000;
/// The same when nothing about it changed for `RECENT_MS`.
const IDLE_SIGN_IN_MS: i64 = 2 * 60_000;
const RECENT_MS: i64 = 15 * 60_000;
/// How soon a sign-in that could not be read is read again. Each further try waits twice as long.
const UNREAD_MS: i64 = 10_000;
const MAX_UNREAD_MS: i64 = 10 * 60_000;

type Stamp = Option<(SystemTime, u64, u64, i64)>;

fn stamp(file: &Path) -> Stamp {
    let meta = std::fs::metadata(file).ok()?;
    // Package managers can give every version of a file the same time.
    #[cfg(unix)]
    let (inode, changed) = {
        use std::os::unix::fs::MetadataExt;
        (meta.ino(), meta.ctime())
    };
    #[cfg(not(unix))]
    let (inode, changed) = (0, 0);
    Some((meta.modified().ok()?, if meta.is_dir() { 0 } else { meta.len() }, inode, changed))
}

#[derive(Default)]
pub(crate) struct Watch {
    seen: Option<Seen>,
    checked_at: i64,
    again_at: Option<i64>,
    acp_changed_at: i64,
    /// When to read a sign-in again that could not be read, and how long the wait was.
    unread: Option<(i64, i64)>,
}

#[derive(PartialEq)]
struct Seen {
    binaries: Vec<(Option<PathBuf>, Stamp)>,
    claude_account: Option<String>,
    claude_file: Stamp,
    claude_signed_in: bool,
    agy_dirs: Vec<Stamp>,
    dsh_key: Stamp,
}

impl Seen {
    fn now(home: &Path, before: Option<&Seen>) -> Self {
        let binaries = RuntimeId::ALL.map(|id| {
            let binary = find_runtime_binary(id, home);
            let stamp = binary.as_deref().and_then(stamp);
            (binary, stamp)
        });
        let claude = claude_metadata_path(home);
        let claude_file = stamp(&claude);
        // Claude Code writes this file all the time, mostly for other reasons.
        let claude_account = match before {
            Some(before) if before.claude_file == claude_file => before.claude_account.clone(),
            _ => claude_account_on_disk(&claude),
        };
        let gemini = home.join(".gemini");
        Self {
            binaries: binaries.to_vec(),
            claude_account,
            claude_file,
            claude_signed_in: home.join(".claude/.credentials.json").exists(),
            agy_dirs: ["antigravity-cli", "antigravity"].map(|dir| stamp(&gemini.join(dir))).to_vec(),
            dsh_key: stamp(&home.join(".dsh/.credentials.yaml")),
        }
    }
}

impl Watch {
    /// Returns whether the agents should be looked at again now.
    pub(crate) fn changed(&mut self, now: i64) -> bool {
        self.changed_in(&user_home(), now)
    }

    fn changed_in(&mut self, home: &Path, now: i64) -> bool {
        if now >= self.checked_at && now - self.checked_at < CHECK_MS {
            return false;
        }
        self.checked_at = now;
        let seen = Seen::now(home, self.seen.as_ref());
        let Some(before) = self.seen.replace(seen) else {
            self.acp_changed_at = now;
            return false;
        };
        let after = self.seen.as_ref().expect("set above");
        let acp_binary = RuntimeId::ALL.iter().zip(before.binaries.iter().zip(&after.binaries))
            .any(|(id, (before, after))| id.speaks_acp() && before != after);
        if before.agy_dirs != after.agy_dirs || acp_binary {
            self.acp_changed_at = now;
        }
        if before.binaries != after.binaries {
            self.again_at = Some(now + AGAIN_MS);
            return true;
        }
        if self.again_at.is_some_and(|at| now >= at) {
            self.again_at = None;
            return true;
        }
        before.claude_account != after.claude_account
            || before.claude_signed_in != after.claude_signed_in
            || before.dsh_key != after.dsh_key
    }

    /// Whether to read the sign-ins again, because one of them `is_unread`.
    pub(crate) fn read_again(&mut self, is_unread: bool, now: i64) -> bool {
        if !is_unread {
            self.unread = None;
            return false;
        }
        let (at, wait) = *self.unread.get_or_insert((now + UNREAD_MS, UNREAD_MS));
        if now < at {
            return false;
        }
        let wait = (wait * 2).min(MAX_UNREAD_MS);
        self.unread = Some((now + wait, wait));
        true
    }

    /// How long to wait before asking an ACP agent again whether the person signed in.
    pub(crate) fn acp_sign_in_interval(&self, now: i64) -> i64 {
        if now - self.acp_changed_at < RECENT_MS { SIGN_IN_MS } else { IDLE_SIGN_IN_MS }
    }

    /// The person asked for it, so they are probably signing in.
    pub(crate) fn person_asked(&mut self, now: i64) {
        self.acp_changed_at = now;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_new_cli_an_update_and_a_sign_in_are_noticed_at_the_next_check() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let mut watch = Watch::default();
        let mut now = 1_800_000_000_000;
        let mut check = |watch: &mut Watch| {
            now += CHECK_MS;
            watch.changed_in(home, now)
        };
        assert!(!check(&mut watch), "the first look is the start's own");
        assert!(!check(&mut watch));

        // Every binary directory outside the home belongs to this machine, so the test uses one inside it.
        let bin = home.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let install = |text: &str| {
            let new = bin.join("agy.new");
            crate::test_program::write(&new, text).unwrap();
            std::fs::rename(&new, bin.join("agy")).unwrap();
        };
        if find_runtime_binary(RuntimeId::Agy, home).is_none() {
            install("one");
            assert!(check(&mut watch));
            assert!(!check(&mut watch));
            assert!(check(&mut watch), "looked at once more after it had time to unpack");
            assert!(!check(&mut watch));
            install("two");
            assert!(check(&mut watch));
            assert!(!check(&mut watch));
            assert!(check(&mut watch));
        }

        if std::env::var_os("CLAUDE_CONFIG_DIR").is_none() {
            std::fs::write(home.join(".claude.json"), r#"{"numStartups":1}"#).unwrap();
            assert!(!check(&mut watch));
            std::fs::write(home.join(".claude.json"), r#"{"oauthAccount":{"accountUuid":"u"}}"#).unwrap();
            assert!(check(&mut watch));
            assert!(!check(&mut watch));
        }

        assert!(!check(&mut watch));
        std::fs::create_dir_all(home.join(".dsh")).unwrap();
        std::fs::write(home.join(".dsh/.credentials.yaml"), "k").unwrap();
        assert!(check(&mut watch));
        assert!(!check(&mut watch));
    }

    #[test]
    fn a_sign_in_that_could_not_be_read_is_read_again_soon_and_then_less_often() {
        let mut watch = Watch::default();
        let mut tries = |is_unread: bool, from: i64, seconds: i64| -> Vec<i64> {
            (0..seconds).filter(|second| watch.read_again(is_unread, (from + second) * 1000)).collect()
        };
        assert_eq!(tries(true, 0, 100), [10, 30, 70]);
        assert!(tries(false, 100, 10).is_empty());
        assert_eq!(tries(true, 110, 20), [10], "a new failure starts over");
    }

    #[test]
    fn antigravity_is_asked_for_its_sign_in_often_only_while_something_happens() {
        let home = tempfile::tempdir().unwrap();
        let mut watch = Watch::default();
        let start = 1_800_000_000_000;
        watch.changed_in(home.path(), start);
        assert!(watch.acp_sign_in_interval(start) <= 30_000);
        assert_eq!(watch.acp_sign_in_interval(start + RECENT_MS), IDLE_SIGN_IN_MS);
        std::fs::create_dir_all(home.path().join(".gemini/antigravity-cli")).unwrap();
        assert!(!watch.changed_in(home.path(), start + RECENT_MS));
        assert!(watch.acp_sign_in_interval(start + RECENT_MS + 1) <= 30_000);
    }
}
