//! JSON Schema (draft 2020-12) for the structured result a parent asks a subtask for.
//!
//! Schemas come from an agent, so their size, nesting and references are bounded, patterns run in
//! linear time and every validation has a budget.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};

use regex_automata::meta::Regex;
use serde_json::{Map, Value};

use crate::crypto::canonicalize_value;

const DRAFT: &str = "https://json-schema.org/draft/2020-12/schema";
const MAX_SCHEMA_DEPTH: usize = 32;
const MAX_SCHEMA_NODES: usize = 2_000;
const MAX_SCHEMA_CHARACTERS: usize = 32_000;
const MAX_PATTERNS: usize = 32;
const MAX_PATTERN_LENGTH: usize = 256;
const MAX_REF_HOPS: usize = 16;
const MAX_RESULT_DEPTH: usize = 64;
const MAX_EVALUATIONS: u32 = 100_000;

const FIELDS: [&str; 11] = [
    "items", "contains", "additionalProperties", "unevaluatedProperties", "unevaluatedItems",
    "propertyNames", "not", "if", "then", "else", "contentSchema",
];
const ARRAYS: [&str; 4] = ["prefixItems", "allOf", "anyOf", "oneOf"];
const MAPS: [&str; 4] = ["$defs", "properties", "patternProperties", "dependentSchemas"];

fn tree_within(value: &Value, max_depth: usize, max_nodes: usize) -> bool {
    let mut left = max_nodes;
    let mut stack = vec![(value, 1)];
    while let Some((value, depth)) = stack.pop() {
        if depth > max_depth || left == 0 {
            return false;
        }
        left -= 1;
        match value {
            Value::Array(items) => stack.extend(items.iter().map(|v| (v, depth + 1))),
            Value::Object(map) => stack.extend(map.values().map(|v| (v, depth + 1))),
            _ => {}
        }
    }
    true
}

pub(crate) fn result_depth_ok(value: &Value) -> bool {
    tree_within(value, MAX_RESULT_DEPTH, usize::MAX)
}

/// A schema that was checked and can validate results.
pub(crate) struct ResultSchema {
    root: Value,
    patterns: HashMap<String, Regex>,
}

struct Node {
    children: Vec<String>,
    reference: Option<String>,
}

type Invalid = &'static str;
const INVALID: Invalid = "invalid_schema";

fn token(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            out.push(u8::from_str_radix(raw.get(i + 1..i + 3)?, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

impl ResultSchema {
    /// Refuses a schema that is not usable, with the tool error code to report.
    pub(crate) fn new(schema: &Value) -> Result<Self, Invalid> {
        if !tree_within(schema, MAX_SCHEMA_DEPTH, MAX_SCHEMA_NODES) {
            return Err(INVALID);
        }
        if canonicalize_value(schema).map_err(|_| INVALID)?.chars().count() > MAX_SCHEMA_CHARACTERS {
            return Err("too_large");
        }
        let mut this = Self { root: schema.clone(), patterns: HashMap::new() };
        let mut nodes = HashMap::new();
        this.visit(schema, "#".to_owned(), &mut nodes, &mut 0)?;
        let mut hops = HashMap::new();
        for path in nodes.keys() {
            inspect(path, &nodes, &mut HashSet::new(), &mut hops)?;
        }
        Ok(this)
    }

    fn pattern(&mut self, pattern: &str, count: &mut usize) -> Result<(), Invalid> {
        *count += 1;
        if *count > MAX_PATTERNS || pattern.chars().count() > MAX_PATTERN_LENGTH {
            return Err(INVALID);
        }
        let regex = Regex::new(pattern).map_err(|_| INVALID)?;
        self.patterns.insert(pattern.to_owned(), regex);
        Ok(())
    }

    fn visit(
        &mut self,
        schema: &Value,
        path: String,
        nodes: &mut HashMap<String, Node>,
        patterns: &mut usize,
    ) -> Result<(), Invalid> {
        let map = match schema {
            Value::Bool(_) => {
                nodes.insert(path, Node { children: Vec::new(), reference: None });
                return Ok(());
            }
            Value::Object(map) => map,
            _ => return Err(INVALID),
        };
        check_keywords(map)?;
        if ["$dynamicRef", "$recursiveRef", "$vocabulary"].iter().any(|key| map.contains_key(*key))
            || (map.contains_key("$id") && path != "#")
            || map.get("$schema").is_some_and(|s| s != DRAFT)
        {
            return Err(INVALID);
        }
        let reference = match map.get("$ref") {
            None => None,
            Some(Value::String(r)) if r == "#" || r.starts_with("#/") => {
                Some(percent_decode(r).ok_or(INVALID)?)
            }
            Some(_) => return Err(INVALID),
        };
        if let Some(pattern) = map.get("pattern").and_then(Value::as_str) {
            self.pattern(pattern, patterns)?;
        }
        let mut children = Vec::new();
        for key in FIELDS {
            if let Some(part) = map.get(key) {
                let next = format!("{path}/{key}");
                if key != "contentSchema" {
                    children.push(next.clone());
                }
                self.visit(part, next, nodes, patterns)?;
            }
        }
        for key in ARRAYS {
            for (i, part) in map.get(key).and_then(Value::as_array).into_iter().flatten().enumerate() {
                let next = format!("{path}/{key}/{i}");
                children.push(next.clone());
                self.visit(part, next, nodes, patterns)?;
            }
        }
        for key in MAPS {
            for (name, part) in map.get(key).and_then(Value::as_object).into_iter().flatten() {
                if key == "patternProperties" {
                    self.pattern(name, patterns)?;
                }
                let next = format!("{path}/{key}/{}", token(name));
                if key != "$defs" {
                    children.push(next.clone());
                }
                self.visit(part, next, nodes, patterns)?;
            }
        }
        nodes.insert(path, Node { children, reference });
        Ok(())
    }

    pub(crate) fn accepts(&self, value: &Value) -> bool {
        let run = Run { schema: self, left: Cell::new(MAX_EVALUATIONS) };
        run.check(&self.root, value).is_some()
    }
}

/// Longest chain of references below `path`. A cycle, or a reference to nothing, is refused.
fn inspect(
    path: &str,
    nodes: &HashMap<String, Node>,
    visiting: &mut HashSet<String>,
    hops: &mut HashMap<String, usize>,
) -> Result<usize, Invalid> {
    if let Some(known) = hops.get(path) {
        return Ok(*known);
    }
    let node = nodes.get(path).ok_or(INVALID)?;
    if !visiting.insert(path.to_owned()) {
        return Err(INVALID);
    }
    let mut depth = match &node.reference {
        Some(target) => inspect(target, nodes, visiting, hops)? + 1,
        None => 0,
    };
    for child in &node.children {
        depth = depth.max(inspect(child, nodes, visiting, hops)?);
    }
    visiting.remove(path);
    if depth > MAX_REF_HOPS {
        return Err(INVALID);
    }
    hops.insert(path.to_owned(), depth);
    Ok(depth)
}

fn is_type_name(name: &Value) -> bool {
    matches!(
        name.as_str(),
        Some("string" | "number" | "integer" | "boolean" | "object" | "array" | "null")
    )
}

fn is_name_list(value: &Value) -> bool {
    value.as_array().is_some_and(|names| {
        names.iter().all(Value::is_string) && names.iter().collect::<HashSet<_>>().len() == names.len()
    })
}

/// The shapes the draft's own schema requires of each keyword.
fn check_keywords(map: &Map<String, Value>) -> Result<(), Invalid> {
    for (key, value) in map {
        let ok = match key.as_str() {
            "type" => {
                is_type_name(value)
                    || value.as_array().is_some_and(|t| !t.is_empty() && t.iter().all(is_type_name))
                        && is_name_list(value)
            }
            "enum" => value.is_array(),
            "required" => is_name_list(value),
            "dependentRequired" => value.as_object().is_some_and(|m| m.values().all(is_name_list)),
            "maximum" | "minimum" | "exclusiveMaximum" | "exclusiveMinimum" => value.is_number(),
            "multipleOf" => value.as_f64().is_some_and(|n| n > 0.0),
            "maxLength" | "minLength" | "maxItems" | "minItems" | "maxProperties" | "minProperties"
            | "maxContains" | "minContains" => count(value).is_some(),
            "uniqueItems" => value.is_boolean(),
            "pattern" | "$anchor" | "$comment" | "title" | "description" | "format" | "$id" => {
                value.is_string()
            }
            "allOf" | "anyOf" | "oneOf" | "prefixItems" => {
                value.as_array().is_some_and(|a| !a.is_empty())
            }
            "$defs" | "properties" | "patternProperties" | "dependentSchemas" => value.is_object(),
            _ => true,
        };
        if !ok {
            return Err(INVALID);
        }
    }
    Ok(())
}

fn count(value: &Value) -> Option<usize> {
    let n = value.as_f64()?;
    (n >= 0.0 && n.fract() == 0.0).then_some(n as usize)
}

fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(a, b)| same(a, b))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, a)| y.get(k).is_some_and(|b| same(a, b)))
        }
        _ => a == b,
    }
}

fn has_type(name: &str, value: &Value) -> bool {
    match name {
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => value.as_f64().is_some_and(|n| n.fract() == 0.0),
        "boolean" => value.is_boolean(),
        "object" => value.is_object(),
        "array" => value.is_array(),
        _ => value.is_null(),
    }
}

/// Properties and items that a successful schema looked at, for the `unevaluated…` keywords.
#[derive(Default)]
struct Seen {
    properties: HashSet<String>,
    items: HashSet<usize>,
}

impl Seen {
    fn add(&mut self, other: Seen) {
        self.properties.extend(other.properties);
        self.items.extend(other.items);
    }
}

struct Run<'a> {
    schema: &'a ResultSchema,
    left: Cell<u32>,
}

impl Run<'_> {
    fn spend(&self, amount: usize) -> Option<()> {
        let left = self.left.get().checked_sub(u32::try_from(amount).ok()?)?;
        self.left.set(left);
        Some(())
    }

    fn matches(&self, pattern: &str, text: &str) -> bool {
        self.schema.patterns.get(pattern).is_some_and(|regex| regex.is_match(text))
    }

    /// `None` when the value does not fit, or the budget ran out.
    fn check(&self, schema: &Value, value: &Value) -> Option<Seen> {
        self.spend(1)?;
        let map = match schema {
            Value::Bool(ok) => return ok.then(Seen::default),
            Value::Object(map) => map,
            _ => return None,
        };
        let mut seen = Seen::default();
        let limit = |key: &str| map.get(key).and_then(count);
        let require = |ok: bool| ok.then_some(());

        if let Some(kind) = map.get("type") {
            require(match kind {
                Value::Array(kinds) => kinds.iter().filter_map(Value::as_str).any(|k| has_type(k, value)),
                kind => kind.as_str().is_some_and(|k| has_type(k, value)),
            })?;
        }
        if let Some(expected) = map.get("const") {
            require(same(expected, value))?;
        }
        if let Some(options) = map.get("enum").and_then(Value::as_array) {
            self.spend(options.len())?;
            require(options.iter().any(|option| same(option, value)))?;
        }
        if let Some(n) = value.as_f64() {
            let bound = |key: &str| map.get(key).and_then(Value::as_f64);
            require(bound("minimum").is_none_or(|min| n >= min))?;
            require(bound("maximum").is_none_or(|max| n <= max))?;
            require(bound("exclusiveMinimum").is_none_or(|min| n > min))?;
            require(bound("exclusiveMaximum").is_none_or(|max| n < max))?;
            require(bound("multipleOf").is_none_or(|step| (n / step).fract() == 0.0))?;
        }
        if let Some(text) = value.as_str() {
            if map.contains_key("minLength") || map.contains_key("maxLength") {
                let length = text.chars().count();
                require(limit("minLength").is_none_or(|min| length >= min))?;
                require(limit("maxLength").is_none_or(|max| length <= max))?;
            }
            if let Some(pattern) = map.get("pattern").and_then(Value::as_str) {
                require(self.matches(pattern, text))?;
            }
        }

        if let Some(target) = map.get("$ref").and_then(Value::as_str) {
            let pointer = percent_decode(target)?;
            seen.add(self.check(self.schema.root.pointer(&pointer[1..])?, value)?);
        }
        for part in map.get("allOf").and_then(Value::as_array).into_iter().flatten() {
            seen.add(self.check(part, value)?);
        }
        if let Some(parts) = map.get("anyOf").and_then(Value::as_array) {
            let mut any = false;
            for part in parts {
                if let Some(found) = self.check(part, value) {
                    any = true;
                    seen.add(found);
                }
            }
            require(any)?;
        }
        if let Some(parts) = map.get("oneOf").and_then(Value::as_array) {
            let mut found = parts.iter().filter_map(|part| self.check(part, value));
            seen.add(found.next()?);
            require(found.next().is_none())?;
        }
        if let Some(part) = map.get("not") {
            require(self.check(part, value).is_none())?;
        }
        if let Some(condition) = map.get("if") {
            let branch = match self.check(condition, value) {
                Some(found) => {
                    seen.add(found);
                    "then"
                }
                None => "else",
            };
            if let Some(part) = map.get(branch) {
                seen.add(self.check(part, value)?);
            }
        }

        match value {
            Value::Object(object) => self.check_object(map, object, value, &mut seen)?,
            Value::Array(items) => self.check_array(map, items, &mut seen)?,
            _ => {}
        }
        // A branch that ran out of budget looks like a mismatch, which `not` and `oneOf` would accept.
        require(self.left.get() > 0)?;
        Some(seen)
    }

    fn check_object(
        &self,
        map: &Map<String, Value>,
        object: &Map<String, Value>,
        value: &Value,
        seen: &mut Seen,
    ) -> Option<()> {
        self.spend(object.len())?;
        let limit = |key: &str| map.get(key).and_then(count);
        if limit("minProperties").is_some_and(|min| object.len() < min)
            || limit("maxProperties").is_some_and(|max| object.len() > max)
        {
            return None;
        }
        let has_all = |names: &Value| {
            names.as_array().into_iter().flatten().filter_map(Value::as_str).all(|n| object.contains_key(n))
        };
        if map.get("required").is_some_and(|names| !has_all(names)) {
            return None;
        }
        for (name, names) in map.get("dependentRequired").and_then(Value::as_object).into_iter().flatten() {
            if object.contains_key(name) && !has_all(names) {
                return None;
            }
        }
        for (name, part) in map.get("dependentSchemas").and_then(Value::as_object).into_iter().flatten() {
            if object.contains_key(name) {
                seen.add(self.check(part, value)?);
            }
        }
        let properties = map.get("properties").and_then(Value::as_object);
        let patterns = map.get("patternProperties").and_then(Value::as_object);
        for (name, item) in object {
            if let Some(part) = map.get("propertyNames") {
                self.check(part, &Value::String(name.clone()))?;
            }
            let mut known = false;
            if let Some(part) = properties.and_then(|p| p.get(name)) {
                known = true;
                self.check(part, item)?;
            }
            for (pattern, part) in patterns.into_iter().flatten() {
                self.spend(1)?;
                if self.matches(pattern, name) {
                    known = true;
                    self.check(part, item)?;
                }
            }
            if let Some(part) = map.get("additionalProperties").filter(|_| !known) {
                known = true;
                self.check(part, item)?;
            }
            if known {
                seen.properties.insert(name.clone());
            }
        }
        if let Some(part) = map.get("unevaluatedProperties") {
            for (name, item) in object {
                if !seen.properties.contains(name) {
                    self.check(part, item)?;
                    seen.properties.insert(name.clone());
                }
            }
        }
        Some(())
    }

    fn check_array(&self, map: &Map<String, Value>, items: &[Value], seen: &mut Seen) -> Option<()> {
        self.spend(items.len())?;
        let limit = |key: &str| map.get(key).and_then(count);
        if limit("minItems").is_some_and(|min| items.len() < min)
            || limit("maxItems").is_some_and(|max| items.len() > max)
        {
            return None;
        }
        if map.get("uniqueItems") == Some(&Value::Bool(true)) {
            for (i, item) in items.iter().enumerate() {
                self.spend(i)?;
                if items[..i].iter().any(|other| same(other, item)) {
                    return None;
                }
            }
        }
        let prefix = map.get("prefixItems").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        for (i, item) in items.iter().enumerate() {
            if let Some(part) = prefix.get(i).or_else(|| map.get("items")) {
                self.check(part, item)?;
                seen.items.insert(i);
            }
        }
        if let Some(part) = map.get("contains") {
            let found: Vec<usize> =
                (0..items.len()).filter(|i| self.check(part, &items[*i]).is_some()).collect();
            if found.len() < limit("minContains").unwrap_or(1)
                || limit("maxContains").is_some_and(|max| found.len() > max)
            {
                return None;
            }
            seen.items.extend(found);
        }
        if let Some(part) = map.get("unevaluatedItems") {
            for (i, item) in items.iter().enumerate() {
                if seen.items.insert(i) {
                    self.check(part, item)?;
                }
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn accepts(schema: Value, value: Value) -> bool {
        ResultSchema::new(&schema).unwrap().accepts(&value)
    }

    #[test]
    fn validates_ordinary_json_without_coercion() {
        let schema = json!({ "type": "object", "properties": { "n": { "type": "integer", "minimum": 1 } },
            "required": ["n"], "additionalProperties": false });
        assert!(accepts(schema.clone(), json!({ "n": 1 })));
        assert!(accepts(schema.clone(), json!({ "n": 2.0 })));
        for bad in [json!({ "n": "1" }), json!({}), json!({ "n": 1, "x": 0 }), json!({ "n": 0 }), json!(null)] {
            assert!(!accepts(schema.clone(), bad));
        }
        assert!(accepts(json!({ "type": "null" }), json!(null)));
        assert!(accepts(json!(true), json!([1])));
        assert!(!accepts(json!(false), json!(null)));
    }

    #[test]
    fn combines_and_tracks_evaluated_parts() {
        let one = json!({ "oneOf": [{ "type": "integer" }, { "minimum": 2 }] });
        assert!(accepts(one.clone(), json!(1)));
        assert!(!accepts(one, json!(3)));
        let branch = json!({ "if": { "required": ["a"] }, "then": { "required": ["b"] }, "else": { "maxProperties": 0 } });
        assert!(accepts(branch.clone(), json!({ "a": 1, "b": 1 })));
        assert!(!accepts(branch.clone(), json!({ "a": 1 })));
        assert!(!accepts(branch, json!({ "c": 1 })));
        let closed = json!({ "allOf": [{ "properties": { "a": true } }], "unevaluatedProperties": false });
        assert!(accepts(closed.clone(), json!({ "a": 1 })));
        assert!(!accepts(closed, json!({ "b": 1 })));
        let tuple = json!({ "prefixItems": [{ "type": "string" }], "items": { "type": "number" }, "uniqueItems": true,
            "contains": { "const": 2 } });
        assert!(accepts(tuple.clone(), json!(["a", 1, 2])));
        assert!(!accepts(tuple.clone(), json!(["a", 2, 2.0])));
        assert!(!accepts(tuple, json!(["a", 1])));
    }

    #[test]
    fn resolves_local_references_and_refuses_cycles_and_remote_ones() {
        let schema = json!({ "$defs": { "a/b": { "type": "string" } }, "$ref": "#/$defs/a~1b" });
        assert!(accepts(schema.clone(), json!("x")));
        assert!(!accepts(schema, json!(1)));
        for bad in [
            json!({ "$ref": "#" }),
            json!({ "$ref": "https://example.com/schema" }),
            json!({ "$ref": "#/$defs/none" }),
            json!({ "properties": { "a": { "$ref": "#" } } }),
            json!({ "type": "text" }),
            json!({ "$schema": "http://json-schema.org/draft-07/schema#" }),
            json!([]),
        ] {
            assert_eq!(ResultSchema::new(&bad).err(), Some("invalid_schema"), "{bad}");
        }
    }

    #[test]
    fn bounds_patterns_and_work() {
        assert!(!accepts(json!({ "pattern": "^(a+)+$" }), json!("a".repeat(40_000) + "!")));
        assert!(ResultSchema::new(&json!({ "pattern": "(?=a)" })).is_err());
        assert!(ResultSchema::new(&json!({ "pattern": "a".repeat(257) })).is_err());
        let unique = json!({ "uniqueItems": true });
        assert!(accepts(unique.clone(), json!((0..400).collect::<Vec<_>>())));
        assert!(!accepts(unique, json!((0..1_000).collect::<Vec<_>>())));
        assert!(!accepts(json!({ "not": { "uniqueItems": true } }), json!((0..1_000).collect::<Vec<_>>())));
    }
}
