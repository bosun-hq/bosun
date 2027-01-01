//! What one CLI that speaks the Agent Client Protocol does in its own way. Everything else is the driver's
//! (`runtimes/acp.rs`), so a CLI is connected by describing it here and not by driving it again.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::protocol::RuntimeId;
use crate::thread_ops::FailureClass;

/// A tool that changes one file, and the names of its input fields.
pub(crate) struct EditTool {
    pub name: &'static str,
    pub path: &'static str,
    /// The text that is replaced. Without it the tool writes the whole file.
    pub old: Option<&'static str>,
    pub new: &'static str,
    /// A true field of the input with which the tool may change more places than the request shows.
    pub everywhere: Option<&'static str>,
}

/// The modes of a CLI that Bosun puts its sessions into.
pub(crate) struct Modes {
    /// The mode in which it asks.
    pub asks: &'static str,
    /// The mode in which its own review decides, and asks only about what that leaves open.
    pub reviews: Option<&'static str>,
}

/// What a prompt's result says in fields of the CLI's own.
#[derive(Default)]
pub(crate) struct ResultExtras {
    pub used: Option<u64>,
}

/// What a CLI writes on this machine about the tokens of its session, when it doesn't tell them in the protocol.
pub(crate) struct OwnLog {
    pub file: fn(&HashMap<String, String>, &str) -> Option<PathBuf>,
    /// The `usage` of what was written since a time, and whether the turn's end was written. `None` when no
    /// request is in it.
    pub spent: fn(&[u8], i64) -> (Option<Value>, bool),
}

pub(crate) struct Dialect {
    pub id: RuntimeId,
    /// The arguments after the binary. Nothing else is ever passed: options that let the CLI run without
    /// asking take the decision away from Bosun.
    pub args: &'static [&'static str],
    /// Files the CLI reads at its start, as the option that names one and its text.
    pub files: &'static [(&'static str, &'static str)],
    pub env: fn(&HashMap<String, String>) -> HashMap<String, String>,
    /// The version in the answer to `initialize`. `None` when the CLI doesn't tell it there.
    pub version: Option<fn(&Value) -> Option<String>>,
    /// Why this version can't run, in words that follow the CLI's name.
    pub refuses: fn(Option<&str>) -> Option<String>,
    /// The sign-in to select before a session opens, from the answer to `initialize`. Never one that opens a browser.
    pub sign_in: fn(&Value, &HashMap<String, String>) -> Option<String>,
    /// Whether the CLI is signed in, from the answer to `initialize` and, if it was asked, the one that opened a
    /// session. `None` when they don't tell.
    pub signed_in: fn(&Value, Option<&Value>) -> Option<bool>,
    /// `_meta` of the request that opens a session.
    pub session_meta: fn() -> Option<Value>,
    /// Whether `session/load` continues a session. It repeats the conversation, which is not shown again.
    pub loads: bool,
    /// `None` for a CLI without modes.
    pub modes: Option<Modes>,
    /// Gives a report of a tool call the fields of ACP that the CLI leaves out. `known` is the call so far.
    pub tool: fn(&mut Value, Option<&Value>, &Path),
    /// Gives any other report, and the result of a prompt, the fields that the driver reads. The set lasts for
    /// one turn, and is there to know a report that comes twice.
    pub report: fn(&mut Value, &mut HashSet<String>) -> ResultExtras,
    pub log: Option<OwnLog>,
    pub edits: &'static [EditTool],
    /// The input fields that name the file a tool reads or changes.
    pub paths: &'static [&'static str],
    /// Whether an empty text before is how the CLI reports that a file is new.
    pub empty_means_new: bool,
    /// Whether what a turn used is the sum of its reports, and not in its result.
    pub sums_usage: bool,
    /// The CLI's own settings below the home folder. An edit there needs a person.
    pub settings: &'static str,
    /// Whether questions and pictures are handled as Antigravity's are.
    pub is_agy: bool,
    /// A failure that the code alone doesn't tell.
    pub failure: fn(Option<i64>, &str) -> Option<Failure>,
}

pub(crate) enum Failure {
    SignIn,
    /// The session to continue is gone.
    SessionGone,
    Other(FailureClass, bool, &'static str),
}

impl Dialect {
    pub(crate) fn name(&self) -> &'static str {
        self.id.display_name()
    }

    /// A text about the CLI: `{name}` stands for its name.
    pub(crate) fn say(&self, text: &str) -> String {
        text.replace("{name}", self.name())
    }

    /// The code of a notice that only this CLI writes.
    pub(crate) fn code(&self, notice: &str) -> String {
        format!("{}_{notice}", self.id.as_str())
    }

    pub(crate) fn sign_in_needed(&self) -> String {
        self.say("{name} requires sign-in")
    }

    pub(crate) fn quarantine_file(&self) -> String {
        format!("{}-quarantine.json", self.id.as_str())
    }
}

/// What a CLI that needs none of the hooks gives for them.
pub(crate) fn no_sign_in(_: &Value, _: &HashMap<String, String>) -> Option<String> {
    None
}

pub(crate) fn no_meta() -> Option<Value> {
    None
}

pub(crate) fn no_tool(_: &mut Value, _: Option<&Value>, _: &Path) {}

pub(crate) fn no_report(_: &mut Value, _: &mut HashSet<String>) -> ResultExtras {
    ResultExtras::default()
}

pub(crate) fn no_failure(_: Option<i64>, _: &str) -> Option<Failure> {
    None
}

/// Reports and requests of one call must name a file the same way.
pub(crate) fn make_absolute(path: &mut Value, cwd: &Path) {
    if let Some(whole) = path.as_str().filter(|path| !path.is_empty() && !path.starts_with('~')).map(|path| cwd.join(path)) {
        *path = Value::String(whole.to_string_lossy().into_owned());
    }
}
