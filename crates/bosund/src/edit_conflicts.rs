//! Two subtasks that work in one folder at the same time can overwrite each other's edits, and each of them only knows
//! its own. When one of them ends, the lines that are gone are compared with who wrote them.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::engine::EngineShared;
use crate::orchestration::{Orchestrator, SubtaskRecord};
use crate::task_outcome::{read_changes, Changes};

/// The lines a task left in a file, by its own patches. `None` if they don't say.
type Edits = BTreeMap<PathBuf, Option<Vec<String>>>;

fn edits(changes: &[Value], cwd: &Path) -> Edits {
    let mut edits = Edits::new();
    for data in changes {
        for change in data["changes"].as_array().into_iter().flatten() {
            let Some(path) = change["path"].as_str() else { continue };
            let lines = edits.entry(cwd.join(path)).or_insert_with(|| Some(Vec::new()));
            let diff = change["diff"].as_str().filter(|diff| !diff.is_empty());
            let cut = change["diffTruncated"] == true || data["truncated"] == true;
            let (Some(diff), Some(known)) = (diff.filter(|_| !cut), lines.as_mut()) else {
                *lines = None;
                continue;
            };
            let mut in_hunk = false;
            for line in diff.lines() {
                if line.starts_with("@@") {
                    in_hunk = true;
                } else if line.starts_with("diff --git ") {
                    in_hunk = false;
                } else if let Some(gone) = line.strip_prefix('-').filter(|_| in_hunk) {
                    if let Some(at) = known.iter().position(|line| line == gone) {
                        known.remove(at);
                    }
                } else if let Some(new) = line.strip_prefix('+').filter(|_| in_hunk) {
                    known.push(new.to_owned());
                }
            }
        }
    }
    edits
}

/// The files both changed in which a line of one of them is gone. Without patches both may have lost something.
fn overwritten(a: &Edits, b: &Edits) -> Vec<PathBuf> {
    a.iter()
        .filter_map(|(path, ours)| Some((path, ours, b.get(path)?)))
        .filter(|(path, ours, theirs)| {
            let (Some(ours), Some(theirs)) = (ours, theirs) else { return true };
            let now = std::fs::read(path).unwrap_or_default();
            let now = String::from_utf8_lossy(&now);
            ours.iter().chain(theirs).any(|line| !line.trim().is_empty() && !now.lines().any(|kept| kept == line))
        })
        .map(|(path, ..)| path.clone())
        .collect()
}

/// What to say about `task`, which ends now, if it and another subtask overwrote each other's edits.
pub(crate) fn note(shared: &EngineShared, orch: &Orchestrator, task: &SubtaskRecord, own: &Changes) -> Option<String> {
    if own.items.is_empty() {
        return None;
    }
    let cwd = |thread: &str| shared.threads.lock().unwrap().get(thread).map(|state| state.cwd.clone());
    let folder = cwd(&task.child_thread)?;
    let ours = edits(&own.items, &folder);
    let mut said = Vec::new();
    for other in orch.list_tasks() {
        if other.child_thread == task.child_thread || other.target_machine != shared.identity.device
            || (other.state.is_ended() && other.updated_at < task.created_at)
        {
            continue;
        }
        let Some(folder) = cwd(&other.child_thread) else { continue };
        let theirs = read_changes(shared, &other.child_thread);
        // One that began after the other had ended saw its edits.
        let (Some((began, ended)), Some((their_begin, their_end))) = (own.span, theirs.span) else { continue };
        if theirs.items.is_empty() || began > their_end || their_begin > ended {
            continue;
        }
        let files = overwritten(&ours, &edits(&theirs.items, &folder));
        if files.is_empty() {
            continue;
        }
        let names: Vec<String> = files
            .iter()
            .map(|path| path.strip_prefix(&folder).unwrap_or(path).display().to_string())
            .collect();
        said.push(format!("和子任务“{}”同时改了 {}", orch.task_title(&other.task_id), names.join("、")));
    }
    (!said.is_empty()).then(|| format!("⚠️ 有冲突：{}，其中一方的改动被盖掉了。采用结果前请先核对这些文件。", said.join("；")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn change(from: &str, to: &str) -> Value {
        json!({ "changes": [{ "path": "a.txt", "diff": format!("@@ -1 +1 @@\n-{from}\n+{to}") }] })
    }

    #[test]
    fn only_a_lost_line_is_a_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.txt");
        let of = |changes: &[Value]| edits(changes, dir.path());
        std::fs::write(&file, "red\nother\n").unwrap();
        assert_eq!(overwritten(&of(&[change("x", "blue")]), &of(&[change("x", "red")])), [file.clone()]);
        assert!(overwritten(&of(&[change("y", "other")]), &of(&[change("x", "red")])).is_empty());
        // A task may change its own line again.
        assert!(overwritten(&of(&[change("x", "pink"), change("pink", "red")]), &of(&[change("y", "other")])).is_empty());
        assert_eq!(overwritten(&of(&[json!({ "changes": [{ "path": "a.txt" }] })]), &of(&[change("x", "red")])), [file]);
        assert!(overwritten(&of(&[change("x", "blue")]), &Edits::new()).is_empty());
    }
}
