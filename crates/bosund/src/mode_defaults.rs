//! Threads that ask only because an earlier version made them. Antigravity threads and conversations
//! continued from a runtime's own history used to start in `approval_required` with no other choice.

use std::path::Path;

use crate::engine::{parse_permission_mode_strict, EngineShared};
use crate::engine_dispatch::emit_thread_header_update;
use crate::protocol::{PermissionMode, RecordBody};

const FILE: &str = "modes-chosen-since";

/// When this machine first ran a version that lets a person choose. An earlier `approval_required` of
/// such a thread was nobody's choice. 0, which changes nothing, if that can't be kept.
pub(crate) fn chosen_since(home: &Path) -> i64 {
    let path = home.join(FILE);
    match std::fs::read_to_string(&path) {
        Ok(at) => at.trim().parse().unwrap_or(0),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let now = chrono::Utc::now().timestamp_millis();
            std::fs::write(&path, now.to_string()).map_or(0, |()| now)
        }
        Err(_) => 0,
    }
}

/// Reads a thread's headers in order and tells the mode it should have.
#[derive(Default)]
pub(crate) struct ChosenMode {
    last: Option<PermissionMode>,
    chosen: Option<PermissionMode>,
}

impl ChosenMode {
    pub(crate) fn read(&mut self, header: &RecordBody, since: i64) {
        let data = &header.data;
        let Some(mode) = data["mode"].as_str().and_then(|mode| parse_permission_mode_strict(mode).ok()) else {
            return;
        };
        let continued = self.last.is_none() && data["continuedFrom"]["sourceThread"].is_string();
        let imposed = mode == PermissionMode::ApprovalRequired
            && header.ts < since
            && (data["runtime"] == "agy" || continued);
        if !imposed && self.last != Some(mode) {
            self.chosen = Some(mode);
        }
        self.last = Some(mode);
    }

    /// What replaces `mode`: the last one a person chose, but nothing wider than the default.
    pub(crate) fn instead_of(&self, mode: PermissionMode) -> PermissionMode {
        if mode != PermissionMode::ApprovalRequired || self.last != Some(mode) {
            return mode;
        }
        PermissionMode::strictest(self.chosen.unwrap_or(PermissionMode::AutoEdit), PermissionMode::AutoEdit)
    }
}

/// Records the mode of a thread that no longer asks, so every device shows it.
pub(crate) fn record(shared: &EngineShared, thread: &str) {
    let changed = shared.threads.lock().unwrap().get(thread).is_some_and(|st| {
        st.mode == PermissionMode::AutoEdit
            && st.last_header.as_ref().is_some_and(|header| header.data["mode"] == "approval_required")
    });
    if changed {
        emit_thread_header_update(shared, thread);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn mode_after(headers: &[(i64, Value)]) -> PermissionMode {
        let mut chosen = ChosenMode::default();
        let mut mode = PermissionMode::ApprovalRequired;
        for (ts, data) in headers {
            let header = RecordBody {
                item: "itm_thread".into(), kind: "thread".into(), run: None, ts: *ts,
                status: "completed".into(), data: data.clone(), native: None,
            };
            chosen.read(&header, 100);
            mode = parse_permission_mode_strict(data["mode"].as_str().unwrap()).unwrap();
        }
        chosen.instead_of(mode)
    }

    #[test]
    fn only_a_mode_nobody_chose_gives_way_to_the_default() {
        use PermissionMode::*;
        let at = |ts: i64, runtime: &str, mode: &str| (ts, json!({ "runtime": runtime, "mode": mode }));
        let continued = json!({ "runtime": "codex", "mode": "approval_required", "continuedFrom": { "sourceThread": "thr_1" } });
        for (headers, expected) in [
            (vec![at(1, "agy", "approval_required")], AutoEdit),
            (vec![at(1, "codex", "auto_edit"), at(2, "agy", "approval_required")], AutoEdit),
            (vec![at(1, "codex", "full_access"), at(2, "agy", "approval_required")], AutoEdit),
            // Going back to the other runtime kept what Antigravity had imposed.
            (vec![at(1, "codex", "auto_edit"), at(2, "agy", "approval_required"), at(3, "codex", "approval_required")], AutoEdit),
            (vec![(1, continued.clone())], AutoEdit),
            // These were chosen.
            (vec![at(1, "codex", "approval_required")], ApprovalRequired),
            (vec![at(1, "codex", "auto_edit"), at(2, "codex", "approval_required"), at(3, "agy", "approval_required")], ApprovalRequired),
            (vec![at(1, "agy", "approval_required"), at(200, "agy", "auto_edit"), at(201, "agy", "approval_required")], ApprovalRequired),
            (vec![at(200, "agy", "approval_required")], ApprovalRequired),
            (vec![(200, continued)], ApprovalRequired),
            (vec![at(1, "claude", "read_only")], ReadOnly),
        ] {
            assert_eq!(mode_after(&headers), expected, "{headers:?}");
        }
    }

    #[test]
    fn the_first_start_is_kept() {
        let home = tempfile::tempdir().unwrap();
        let since = chosen_since(home.path());
        assert!(since > 0);
        assert_eq!(chosen_since(home.path()), since);
        assert_eq!(chosen_since(&home.path().join("missing")), 0);
    }
}
