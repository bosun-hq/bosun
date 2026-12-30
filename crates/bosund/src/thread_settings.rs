//! Model, effort and speed of a thread, checked against what its runtime offers.

use serde_json::Value;

use crate::engine::{EngineShared, ThreadRuntimeState};
use crate::protocol::{ModelEffort, RuntimeId, RuntimeModel};
use crate::thread_ops::{model_effort_wire_str, parse_model_effort};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct RunSettings {
    pub(crate) model: Option<String>,
    pub(crate) effort: Option<ModelEffort>,
    pub(crate) fast: bool,
}

/// A change of one setting. Null goes back to the default.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Change<T> {
    Keep,
    Reset,
    Set(T),
}

impl<T> Change<T> {
    fn read(value: Option<&Value>, parse: impl Fn(&Value) -> Option<T>) -> Result<Self, &'static str> {
        match value {
            None => Ok(Self::Keep),
            Some(Value::Null) => Ok(Self::Reset),
            Some(value) => parse(value).map(Self::Set).ok_or("unsupported_setting"),
        }
    }
}

impl RunSettings {
    pub(crate) fn of(state: &ThreadRuntimeState) -> Self {
        Self {
            model: state.model.clone(),
            effort: state.effort.as_deref().and_then(|effort| parse_model_effort(effort).ok()),
            fast: state.fast.unwrap_or(false),
        }
    }

    pub(crate) fn effort_str(&self) -> Option<String> {
        self.effort.map(|effort| model_effort_wire_str(effort).to_owned())
    }

    /// These settings with the changes that `body` names. A new model keeps the effort and speed only if
    /// it has them. While the runtime's models are unknown, nothing can be checked and nothing is dropped.
    ///
    /// An effort that nobody picked stays unset, so that it does not follow to another model as if someone had.
    /// Codex gets the default of its catalog, because without one it takes the effort of its own config file.
    pub(crate) fn patched(&self, body: &Value, runtime: RuntimeId, models: &[RuntimeModel]) -> Result<Self, &'static str> {
        let model = Change::read(body.get("model"), |value| value.as_str().map(str::to_owned))?;
        let effort = Change::read(body.get("effort"), |value| parse_model_effort(value.as_str()?).ok())?;
        let fast = Change::read(body.get("fast"), Value::as_bool)?;
        let unknown = models.is_empty();
        let default = models.iter().find(|entry| entry.default == Some(true)).map(|entry| entry.id.clone());

        let before = self.model.clone().or_else(|| default.clone());
        let next = match model {
            Change::Keep => before,
            Change::Reset => default,
            Change::Set(id) if unknown || models.iter().any(|entry| entry.id == id) => Some(id),
            Change::Set(_) => return Err("unsupported_setting"),
        };
        let entry = models.iter().find(|entry| Some(&entry.id) == next.as_ref());
        let changed = self.model != next;
        let has_effort = |effort| {
            unknown || entry.and_then(|entry| entry.efforts.as_ref()).is_some_and(|efforts| efforts.contains(&effort))
        };
        let has_fast = unknown || entry.is_some_and(|entry| entry.fast == Some(true));
        let default_effort = entry.and_then(|entry| entry.default_effort);
        let effort = match effort {
            Change::Set(effort) if !has_effort(effort) => return Err("unsupported_setting"),
            Change::Set(effort) => Some(effort),
            Change::Keep if !changed || self.effort.is_some_and(has_effort) => self.effort,
            Change::Keep if self.effort.is_none() && runtime != RuntimeId::Codex => None,
            Change::Keep | Change::Reset => default_effort,
        };
        let fast = match fast {
            Change::Set(true) if !has_fast => return Err("unsupported_setting"),
            Change::Set(fast) => fast,
            Change::Keep => self.fast && (!changed || has_fast),
            Change::Reset => false,
        };
        Ok(Self { model: next, effort, fast })
    }
}

/// What a subtask runs with that names no model, from its `parent` on the same runtime. It must not fail where
/// the default model would have run, so a model that is not offered, or that lacks the asked `effort`, is left out.
fn inherited(parent: RunSettings, effort: Option<String>, models: &[RuntimeModel]) -> (Option<String>, Option<String>) {
    let Some(model) = parent.model.as_ref() else {
        return (None, effort.or_else(|| parent.effort_str()));
    };
    let entry = models.iter().find(|entry| entry.id == *model);
    let has_effort = |effort: &str| {
        let offered = entry.and_then(|entry| entry.efforts.as_ref());
        models.is_empty() || offered.is_some_and(|all| all.iter().any(|one| model_effort_wire_str(*one) == effort))
    };
    let offered = models.is_empty() || entry.is_some();
    if !offered || effort.as_deref().is_some_and(|effort| !has_effort(effort)) {
        return (None, effort);
    }
    let effort = effort.or_else(|| parent.effort_str().filter(|effort| has_effort(effort)));
    (parent.model, effort)
}

impl EngineShared {
    /// The model and effort of a new subtask of `parent`. Without a model of its own it takes those of its
    /// parent, if it runs on the same machine and runtime.
    pub(crate) fn subtask_settings(
        &self,
        parent: &str,
        target: &str,
        runtime: RuntimeId,
        model: Option<String>,
        effort: Option<String>,
    ) -> (Option<String>, Option<String>) {
        if model.is_some() || target != self.identity.device {
            return (model, effort);
        }
        let parent = {
            let threads = self.threads.lock().unwrap();
            threads.get(parent).filter(|state| state.runtime == runtime).map(RunSettings::of)
        };
        match parent {
            Some(parent) => inherited(parent, effort, &self.models_of(runtime)),
            None => (None, effort),
        }
    }

    /// The models that `runtime` offers, or none while they are unknown.
    pub(crate) fn models_of(&self, runtime: RuntimeId) -> Vec<RuntimeModel> {
        let runtimes = self.cached_runtimes.lock().unwrap();
        runtimes.iter().find(|entry| entry.id == runtime).and_then(|entry| entry.summary.models.clone()).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn models() -> Vec<RuntimeModel> {
        serde_json::from_value(json!([
            { "id": "big", "label": "Big", "default": true, "efforts": ["low", "high"], "defaultEffort": "high", "fast": true },
            { "id": "small", "label": "Small", "efforts": ["low"], "defaultEffort": "low" },
        ]))
        .unwrap()
    }

    fn settings(model: &str, effort: ModelEffort, fast: bool) -> RunSettings {
        RunSettings { model: Some(model.into()), effort: Some(effort), fast }
    }

    #[test]
    fn a_new_model_drops_what_it_lacks_and_refuses_what_was_asked_for() {
        let big = settings("big", ModelEffort::High, true);
        let small = big.patched(&json!({ "model": "small" }), RuntimeId::Codex, &models()).unwrap();
        assert_eq!(small, settings("small", ModelEffort::Low, false));
        assert_eq!(small.patched(&json!({ "model": null }), RuntimeId::Codex, &models()).unwrap(), settings("big", ModelEffort::Low, false));
        for patch in [
            json!({ "model": "other" }), json!({ "model": "small", "effort": "high" }), json!({ "model": "small", "fast": true }),
            json!({ "effort": "extreme" }), json!({ "fast": 1 }),
        ] {
            assert_eq!(big.patched(&patch, RuntimeId::Codex, &models()), Err("unsupported_setting"), "{patch}");
        }
        assert_eq!(big.patched(&json!({ "effort": null, "fast": null }), RuntimeId::Codex, &models()).unwrap(), settings("big", ModelEffort::High, false));
        let new = RunSettings::default();
        assert_eq!(new.patched(&json!({}), RuntimeId::Codex, &models()).unwrap(), settings("big", ModelEffort::High, false));
        assert_eq!(big.patched(&json!({ "model": "other" }), RuntimeId::Codex, &[]).unwrap(), settings("other", ModelEffort::High, true));
    }

    #[test]
    fn an_effort_that_nobody_picked_does_not_follow_to_another_model() {
        let patched = |from: &RunSettings, body: Value| from.patched(&body, RuntimeId::Agy, &models()).unwrap();
        let new = patched(&RunSettings::default(), json!({}));
        assert_eq!(new, RunSettings { model: Some("big".into()), effort: None, fast: false });
        let small = patched(&new, json!({ "model": "small" }));
        assert_eq!(small, RunSettings { model: Some("small".into()), effort: None, fast: false });
        assert_eq!(patched(&small, json!({ "model": "big" })), new);
        // A picked one does, and where the next model lacks it, that model's default takes its place in the session.
        let picked = patched(&small, json!({ "effort": "low" }));
        assert_eq!(patched(&picked, json!({ "model": "big" })), settings("big", ModelEffort::Low, false));
        assert_eq!(patched(&settings("big", ModelEffort::High, false), json!({ "model": "small" })), settings("small", ModelEffort::Low, false));
    }

    #[test]
    fn a_subtask_takes_from_its_parent_only_what_can_run() {
        let own = |effort: &str| Some(effort.to_owned());
        let taken = |parent: &RunSettings, effort, models: &[RuntimeModel]| {
            let (model, effort) = inherited(parent.clone(), effort, models);
            (model.unwrap_or_default(), effort.unwrap_or_default())
        };
        let pair = |model: &str, effort: &str| (model.to_owned(), effort.to_owned());
        let small = settings("small", ModelEffort::Low, false);
        assert_eq!(taken(&small, None, &models()), pair("small", "low"));
        assert_eq!(taken(&settings("big", ModelEffort::High, true), own("low"), &models()), pair("big", "low"));
        // The asked effort counts more than the parent's model.
        assert_eq!(taken(&small, own("high"), &models()), pair("", "high"));
        assert_eq!(taken(&settings("small", ModelEffort::Max, false), None, &models()), pair("small", ""));
        assert_eq!(taken(&settings("gone", ModelEffort::Low, false), None, &models()), pair("", ""));
        assert_eq!(taken(&settings("gone", ModelEffort::Low, false), None, &[]), pair("gone", "low"));
        assert_eq!(taken(&RunSettings { effort: Some(ModelEffort::Low), ..Default::default() }, None, &models()), pair("", "low"));
    }
}
