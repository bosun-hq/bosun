//! The agent's step list. Older CLIs send the whole list with `TodoWrite`, newer ones change one task at a time.

use serde_json::{json, Value};

struct Step {
    id: String,
    text: String,
    status: &'static str,
}

/// Lasts as long as the session, because a later turn goes on with the same tasks.
#[derive(Default)]
pub(super) struct Plan(Vec<Step>);

fn status(raw: &Value) -> &'static str {
    match raw.as_str() {
        Some("completed") => "completed",
        Some("in_progress" | "inProgress" | "running") => "running",
        _ => "pending",
    }
}

fn words(value: &Value) -> Option<String> {
    value.as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned)
}

/// A task that the CLI reports. Its ID is a string, and was a number in some versions.
fn step(task: &Value) -> Option<Step> {
    let id = &task["id"];
    let id = words(id).or_else(|| id.as_u64().map(|id| id.to_string()))?;
    Some(Step { id, text: words(&task["subject"])?, status: status(&task["status"]) })
}

impl Plan {
    /// A turn that starts with nothing left to do starts a new list.
    pub(super) fn begin_turn(&mut self) {
        if self.0.iter().all(|step| step.status == "completed") {
            self.0.clear();
        }
    }

    /// The new list after a call that went well. None when the call changed nothing.
    pub(super) fn apply(&mut self, tool: &str, input: &Value, result: &Value) -> Option<Vec<Value>> {
        match tool {
            "TodoWrite" => {
                let todos = input["todos"].as_array().map(Vec::as_slice).unwrap_or_default();
                self.0 = todos.iter()
                    .filter_map(|todo| Some(Step {
                        id: String::new(),
                        text: words(&todo["content"]).or_else(|| words(&todo["text"]))?,
                        status: status(&todo["status"]),
                    }))
                    .collect();
            }
            "TaskCreate" => {
                let mut task = result["task"].clone();
                if task["subject"].is_null() {
                    task["subject"] = input["subject"].clone();
                }
                self.0.push(step(&task)?);
            }
            "TaskUpdate" => {
                let id = &input["taskId"];
                let id = words(id).or_else(|| id.as_u64().map(|id| id.to_string()))?;
                let at = self.0.iter().position(|step| step.id == id)?;
                if input["status"] == "deleted" {
                    self.0.remove(at);
                } else {
                    let step = &mut self.0[at];
                    if input["status"].is_string() {
                        step.status = status(&input["status"]);
                    }
                    if let Some(text) = words(&input["subject"]) {
                        step.text = text;
                    }
                }
            }
            "TaskList" => self.0 = result["tasks"].as_array()?.iter().filter_map(step).collect(),
            _ => return None,
        }
        Some(self.0.iter().map(|step| json!({ "text": step.text, "status": step.status })).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_that_changes_task_by_task_is_kept_whole() {
        let mut plan = Plan::default();
        let create = |plan: &mut Plan, id: &str, subject: &str| {
            plan.apply("TaskCreate", &json!({ "subject": subject }), &json!({ "task": { "id": id, "subject": subject } }))
        };
        create(&mut plan, "1", "Read the code");
        create(&mut plan, "2", "Write the fix");
        plan.apply("TaskUpdate", &json!({ "taskId": "1", "status": "completed" }), &Value::Null);
        plan.begin_turn();
        let shown = plan.apply("TaskUpdate", &json!({ "taskId": "2", "status": "in_progress" }), &Value::Null).unwrap();
        assert_eq!(json!(shown), json!([
            { "text": "Read the code", "status": "completed" }, { "text": "Write the fix", "status": "running" },
        ]));
        assert!(plan.apply("TaskUpdate", &json!({ "taskId": "9", "status": "completed" }), &Value::Null).is_none());
        assert_eq!(plan.apply("TaskUpdate", &json!({ "taskId": "1", "status": "deleted" }), &Value::Null).unwrap().len(), 1);

        plan.apply("TaskUpdate", &json!({ "taskId": "2", "status": "completed" }), &Value::Null);
        plan.begin_turn();
        assert_eq!(create(&mut plan, "3", "Something else").unwrap().len(), 1);
    }
}
