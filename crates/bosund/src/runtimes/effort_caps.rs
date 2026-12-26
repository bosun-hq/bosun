//! Limits a machine's Claude settings put on the effort of a model, matching `capClaudeEfforts` in
//! `apps/bosund/src/inventory/model-catalog.ts`. The CLI lists the efforts before it applies them.

use std::collections::HashMap;

use serde_json::{json, Value};

const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

fn rank(value: &Value) -> Option<usize> {
    EFFORTS.iter().position(|effort| value == effort)
}

/// `us.anthropic.claude-opus-5-5-20261101-v1:0[1m]` is `claude-opus-5-5`; an alias stays as it is.
pub(super) fn canonical(model: &str) -> String {
    let id = model.trim().to_lowercase();
    let id = id.strip_suffix("[1m]").unwrap_or(&id);
    let Some(name) = id.find("claude-").map(|at| &id[at..]) else { return id.to_owned() };
    let mut parts = name.split('-');
    let family = parts.clone().nth(1).unwrap_or("");
    if family.is_empty() || !family.bytes().all(|b| b.is_ascii_lowercase()) {
        return id.to_owned();
    }
    let mut versions = Vec::new();
    for part in parts.by_ref().skip(2) {
        let digits = part.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 {
            versions.push(&part[..digits]);
        }
        if digits == 0 || digits < part.len() {
            break;
        }
    }
    if versions.is_empty() {
        return id.to_owned();
    }
    if versions.len() > 1 && versions.last().is_some_and(|date| date.len() == 8) {
        versions.pop();
    }
    format!("claude-{family}-{}", versions.join("-"))
}

struct Source {
    maximum: Option<usize>,
    by_model: HashMap<String, usize>,
}

pub(super) fn apply(models: &mut [Value], settings: &Value) {
    let aliases: HashMap<String, String> = models.iter().filter_map(|row| {
        let id = row["value"].as_str()?;
        let resolved = row["resolvedModel"].as_str()
            .or_else(|| settings["applied"]["model"].as_str().filter(|_| id == "default"))?;
        Some((canonical(id), canonical(resolved)))
    }).collect();
    let key = |id: &str| {
        let id = canonical(id);
        aliases.get(&id).cloned().unwrap_or(id)
    };
    let read = |source: &Value| {
        let mut by_model = HashMap::new();
        for (id, model) in source["modelSettings"].as_object().into_iter().flatten() {
            if let Some(rank) = rank(&model["maxEffortLevel"]) {
                by_model.entry(key(id)).and_modify(|known: &mut usize| *known = rank.min(*known)).or_insert(rank);
            }
        }
        Source { maximum: rank(&source["maxEffortLevel"]), by_model }
    };
    let mut sources: Vec<Source> = settings["sources"].as_array().into_iter().flatten()
        .map(|row| read(&row["settings"]))
        .filter(|source| source.maximum.is_some() || !source.by_model.is_empty())
        .collect();
    if sources.is_empty() {
        sources.push(read(&settings["effective"]));
    }
    for row in models {
        let Some(model) = row["value"].as_str().map(key) else { continue };
        let Some(supported) = row["supportedEffortLevels"].as_array() else { continue };
        // A limit for the model replaces the general one of the same source. The strictest source wins.
        let cap = sources.iter().filter_map(|s| s.by_model.get(&model).copied().or(s.maximum)).min()
            .unwrap_or(EFFORTS.len() - 1);
        let left: Vec<&str> = EFFORTS[..=cap].iter().copied().filter(|effort| supported.iter().any(|s| s == effort)).collect();
        if rank(&row["defaultEffort"]).is_some_and(|default| default > cap) {
            row["defaultEffort"] = json!(left.last());
        }
        row["supportedEffortLevels"] = json!(left);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_strictest_setting_limits_the_efforts_of_a_model() {
        assert_eq!(canonical("us.anthropic.claude-opus-5-5-20261101-v1:0[1m]"), "claude-opus-5-5");
        assert_eq!(canonical("claude-sonnet-5"), "claude-sonnet-5");
        assert_eq!(canonical("Opus[1m]"), "opus");

        let row = |id: &str, resolved: &str| json!({ "value": id, "resolvedModel": resolved,
            "supportedEffortLevels": ["low", "medium", "high", "max"], "defaultEffort": "high" });
        let mut models = [row("sonnet", "claude-sonnet-5-5"), row("opus", "claude-opus-5-5"), row("haiku", "claude-haiku-5")];
        apply(&mut models, &json!({ "sources": [
            { "settings": { "maxEffortLevel": "medium", "modelSettings": { "sonnet": { "maxEffortLevel": "max" } } } },
            { "settings": { "maxEffortLevel": "high", "modelSettings": {
                "us.anthropic.claude-opus-5-5-20261101-v1:0[1m]": { "maxEffortLevel": "low" } } } },
        ] }));
        let shown = models.map(|m| (m["supportedEffortLevels"].clone(), m["defaultEffort"].clone()));
        assert_eq!(shown[0], (json!(["low", "medium", "high"]), json!("high")));
        assert_eq!(shown[1], (json!(["low"]), json!("low")));
        assert_eq!(shown[2], (json!(["low", "medium"]), json!("medium")));

        let mut free = [row("sonnet", "claude-sonnet-5-5")];
        apply(&mut free, &json!({ "effective": { "maxEffortLevel": "invalid" } }));
        assert_eq!(free[0]["supportedEffortLevels"], json!(["low", "medium", "high", "max"]));
    }
}
