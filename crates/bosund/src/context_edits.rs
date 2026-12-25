//! A person's changes to a project's shared context that were made while the main chat's machine was
//! away (§5.18). Every change names the text it replaces, so what changed in the meantime is seen.
//!
//! `packages/client-core/src/models/context-edits.ts` applies them in the same way, to show the result
//! before the machine is back. Both read the cases in `context-edits.cases.json`.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::project_context::{Decision, ProjectContext};

/// Limit of the edits in one command, and of the conflicts that wait for the person.
pub(crate) const MAX_EDIT_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Change {
    from: String,
    /// Empty to remove a decision.
    to: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Changes {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    goal: Option<Change>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rules: Option<Change>,
    /// By decision ID.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    decisions: BTreeMap<String, Change>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    added: Vec<Decision>,
}

/// One save of one device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextEdit {
    /// `<device>/<session>`. Two tabs are one device, but each counts its own edits.
    pub(crate) dev: String,
    /// Counts the edits of the session, and orders them among all edits.
    pub(crate) at: u64,
    #[serde(flatten)]
    changes: Changes,
    /// Conflicts that the person has decided with this edit.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    resolves: Vec<String>,
}

/// What could not be saved because the same text had changed. The person decides.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Conflict {
    pub(crate) id: String,
    at: u64,
    #[serde(flatten)]
    changes: Changes,
}

fn merge_text(current: &mut String, change: &Option<Change>) -> Option<Change> {
    let change = change.as_ref()?;
    if *current == change.from {
        *current = change.to.clone();
    }
    (*current != change.to).then(|| change.clone())
}

impl ContextEdit {
    pub(crate) fn device(&self) -> &str {
        self.dev.split('/').next().unwrap_or_default()
    }

    fn is_valid(&self) -> bool {
        !self.dev.is_empty()
            && (1..1 << 53).contains(&self.at)
            && self.changes.added.iter().all(|d| !d.id.is_empty())
            && self.changes.decisions.keys().all(|id| !id.is_empty())
    }
}

impl ProjectContext {
    /// Saves an edit once. What it changes and nobody else did is applied. The rest becomes a conflict.
    pub(crate) fn apply(&mut self, edit: &ContextEdit) {
        if self.is_settled(edit) {
            return;
        }
        self.settled.insert(edit.dev.clone(), edit.at);
        self.conflicts.retain(|conflict| !edit.resolves.contains(&conflict.id));
        let before = (self.goal.clone(), self.rules.clone(), self.decisions.clone());
        let mut left = Changes {
            goal: merge_text(&mut self.goal, &edit.changes.goal),
            rules: merge_text(&mut self.rules, &edit.changes.rules),
            ..Changes::default()
        };
        for (id, change) in &edit.changes.decisions {
            match self.decisions.iter_mut().find(|d| d.id == *id) {
                Some(decision) if decision.text == change.from => decision.text = change.to.clone(),
                Some(decision) if decision.text == change.to => {}
                Some(_) => {
                    left.decisions.insert(id.clone(), change.clone());
                }
                // Removed elsewhere, and the person still wants it.
                None => self.decisions.push(Decision {
                    id: id.clone(),
                    text: change.to.clone(),
                    ts: edit.at as i64,
                    thread: None,
                }),
            }
        }
        for decision in &edit.changes.added {
            if !self.decisions.iter().any(|d| d.id == decision.id) {
                self.decisions.push(decision.clone());
            }
        }
        self.decisions.retain(|d| !d.text.trim().is_empty());
        if self.too_large() {
            (self.goal, self.rules, self.decisions) = before;
            left = edit.changes.clone();
        }
        if left != Changes::default() {
            self.conflicts.push(Conflict { id: format!("{}:{}", edit.dev, edit.at), at: edit.at, changes: left });
        }
    }

    pub(crate) fn is_settled(&self, edit: &ContextEdit) -> bool {
        self.settled.get(&edit.dev).is_some_and(|at| edit.at <= *at)
    }

    pub(crate) fn apply_all(&mut self, mut edits: Vec<ContextEdit>) {
        edits.sort_by(|a, b| (a.at, &a.dev).cmp(&(b.at, &b.dev)));
        for edit in &edits {
            self.apply(edit);
        }
    }

    /// Adds what an agent decided earlier. If there is no room left, the person has to make some.
    pub(crate) fn add_late(&mut self, decision: Decision) {
        self.decisions.push(decision);
        if self.too_large() {
            let decision = self.decisions.pop().expect("just added");
            let (id, at) = (decision.id.clone(), decision.ts.max(0) as u64);
            self.conflicts.push(Conflict { id, at, changes: Changes { added: vec![decision], ..Changes::default() } });
        }
    }

    pub(crate) fn conflicts_too_large(&self) -> bool {
        json!(self.conflicts).to_string().len() > MAX_EDIT_BYTES
    }
}

pub(crate) fn are_valid(edits: &[ContextEdit]) -> bool {
    edits.iter().all(ContextEdit::is_valid) && json!(edits).to_string().len() <= MAX_EDIT_BYTES
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn edits_apply_as_in_the_clients() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../../packages/client-core/src/models/context-edits.cases.json")).unwrap();
        for case in cases {
            let mut context: ProjectContext = serde_json::from_value(case["context"].clone()).unwrap();
            context.apply_all(serde_json::from_value(case["edits"].clone()).unwrap());
            assert_eq!(json!(context), case["result"], "{}", case["name"]);
        }
    }

    #[test]
    fn an_edit_that_does_not_fit_waits_for_the_person() {
        let mut context: ProjectContext =
            serde_json::from_value(json!({ "rev": 1, "goal": "a", "rules": "", "decisions": [] })).unwrap();
        let edit = json!({ "dev": "d", "at": 1, "goal": { "from": "a", "to": "长".repeat(22_000) } });
        context.apply(&serde_json::from_value(edit).unwrap());
        assert_eq!((context.goal.as_str(), context.conflicts.len()), ("a", 1));
    }
}
