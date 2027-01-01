//! Versions of ACP CLIs that this machine stopped after a breach (`adapters/managed-acp/quarantine.ts`).
//! The file and its format are the TypeScript daemon's. A record stops only the version it names.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use super::integrity::Breach;
use super::dialect::Dialect;
use crate::protocol::RuntimeBuildState;
use crate::thread_ops::{FailureClass, RunFailure};

/// Raised when a release changes how it checks the CLI.
const MEDIATION_REVISION: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Shape {
    name: String,
    kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Record {
    version: String,
    revision: u32,
    shape: Shape,
    at: i64,
}

impl Record {
    /// Whether the check that stopped the version was at fault. Revision 1 took every finished
    /// `write_file` with `Append` for a change of what was approved. Its record can't be told from that
    /// of another `write_file`, which the check stops again when it recurs.
    fn superseded(&self) -> bool {
        self.revision < 2 && self.shape.name == "write_file" && self.shape.kind == "edit"
    }
}

/// Versions stopped in this process, by file. They hold even when the file can't be written.
fn held() -> &'static Mutex<HashMap<PathBuf, Vec<Record>>> {
    static HELD: OnceLock<Mutex<HashMap<PathBuf, Vec<Record>>>> = OnceLock::new();
    HELD.get_or_init(Default::default)
}

/// `Err` when the file exists but can't be read: it may have stopped any version.
fn read(file: &Path) -> Result<Vec<Record>, ()> {
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| ()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(()),
    }
}

pub(in crate::runtimes) fn stop(d: &Dialect, data_dir: &Path, version: &str, breach: &Breach) {
    let file = data_dir.join(d.quarantine_file());
    let record = Record {
        version: version.to_owned(),
        revision: MEDIATION_REVISION,
        shape: Shape { name: breach.name.clone(), kind: breach.kind.clone() },
        at: chrono::Utc::now().timestamp_millis(),
    };
    let mut held = held().lock().unwrap_or_else(|e| e.into_inner());
    held.entry(file.clone()).or_default().push(record);
    save(&file, &held[&file]);
}

/// Whether this process stopped `version`, in this thread or another.
pub(in crate::runtimes) fn stopped(d: &Dialect, data_dir: &Path, version: &str) -> bool {
    let held = held().lock().unwrap_or_else(|e| e.into_inner());
    held.get(&data_dir.join(d.quarantine_file())).is_some_and(|records| records.iter().any(|r| r.version == version))
}

fn save(file: &Path, held: &[Record]) {
    let saved = read(file).and_then(|mut records| {
        for record in held {
            if !records.iter().any(|r| r.version == record.version && r.revision == record.revision) {
                records.push(record.clone());
            }
        }
        let staging = file.with_extension("json.tmp");
        std::fs::write(&staging, serde_json::to_vec(&records).map_err(|_| ())?).map_err(|_| ())?;
        std::fs::rename(&staging, file).map_err(|_| ())
    });
    if saved.is_err() {
        tracing::warn!(file = %file.display(), "quarantine record save failed");
    }
}

/// Why `version` can't run on this machine, if it can't.
pub(in crate::runtimes) fn gate(d: &Dialect, data_dir: Option<&Path>, version: Option<&str>) -> Option<RunFailure> {
    let refuse = |message: String| Some(RunFailure::generic(FailureClass::RuntimeUnavailable, false, format!("{} {message}", d.name())));
    if let Some(reason) = (d.refuses)(version) {
        return refuse(reason);
    }
    let version = version?;
    match state(d, data_dir?, version)? {
        RuntimeBuildState::QuarantineUnsaved => {
            refuse(format!("{version} is stopped on this writer, and the stop could not be saved"))
        }
        _ => refuse(format!(
            "{version} is stopped on this writer because it reported an action that did not match Bosun's answer to its request"
        )),
    }
}

pub(in crate::runtimes) fn state(d: &Dialect, data_dir: &Path, version: &str) -> Option<RuntimeBuildState> {
    let file = data_dir.join(d.quarantine_file());
    let held = held().lock().unwrap_or_else(|e| e.into_inner());
    let here = held.get(&file).map_or(&[][..], Vec::as_slice);
    let names = |records: &[Record]| records.iter().any(|r| r.version == version && !r.superseded());
    if read(&file).map_or(true, |records| names(&records)) {
        return Some(RuntimeBuildState::Quarantined);
    }
    names(here).then(|| {
        save(&file, here);
        RuntimeBuildState::QuarantineUnsaved
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtimes::agy::DIALECT as AGY;
    use serde_json::json;

    const FILE: &str = "agy-quarantine.json";

    #[test]
    fn a_stopped_version_stays_stopped_and_others_run() {
        let dir = tempfile::tempdir().unwrap();
        let message = |v: Option<&str>| gate(&AGY, Some(dir.path()), v).map(|f| f.message);
        assert_eq!(message(Some("1.5.25")), None);
        assert_eq!(message(None).unwrap(), "Antigravity did not report a version Bosun can check");
        assert!(message(Some("1.5.24")).unwrap().contains("older than 1.5.25"));

        stop(&AGY, dir.path(), "1.5.25", &Breach { name: "run_command".into(), kind: "execute".into() });
        assert!(message(Some("1.5.25")).unwrap().contains("did not match Bosun's answer"));
        assert_eq!(message(Some("1.5.26")), None);

        // Only what the first check got wrong is let go, and a later stop of the same version holds.
        let earlier = |version: &str, name: &str| json!({ "version": version, "revision": 1, "shape": { "name": name, "kind": "edit" }, "at": 1 });
        let file = dir.path().join(FILE);
        std::fs::write(&file, json!([earlier("1.6.4", "write_file"), earlier("1.6.5", "edit_file")]).to_string()).unwrap();
        assert_eq!(message(Some("1.6.4")), None);
        assert!(message(Some("1.6.5")).is_some());
        stop(&AGY, dir.path(), "1.6.4", &Breach { name: "write_file".into(), kind: "edit".into() });
        held().lock().unwrap().clear();
        assert!(message(Some("1.6.4")).is_some());
        assert_eq!(read(&file).unwrap().len(), 4, "earlier records are kept");

        // The record alone keeps it stopped after a restart.
        held().lock().unwrap().clear();
        assert!(message(Some("1.5.25")).is_some());
        std::fs::write(dir.path().join(FILE), "not json").unwrap();
        assert!(message(Some("1.5.26")).is_some(), "an unreadable file stops every version");
    }
}
