//! Questions of the Antigravity CLI: which of its forms become a card, and what is written about a call of
//! its question tool, matching `adapters/acp/elicitation.ts`, `managed-acp/questions.ts` and
//! `agy/questions.ts` in `apps/bosund/src`.

use super::*;
use std::collections::HashSet;

/// The exact versions whose questions are relayed. A release adds one only with a recorded passing run of
/// Bosun's conformance kit for it (protocol §10.5, Questions).
pub(crate) const RELAYED_VERSIONS: &[&str] = &[];

pub(in crate::runtimes) const TOOL: &str = "ask_question";
pub(in crate::runtimes) const UNAVAILABLE: (&str, &str) = (
    "agy_question_unavailable",
    "A question from Antigravity could not be shown; Bosun did not answer it for you",
);
pub(in crate::runtimes) const SECRET: (&str, &str) = (
    "agy_secret_unsupported",
    "A question from Antigravity reads as asking for a credential, so Bosun did not show or answer it",
);

const MAX_QUESTIONS: usize = 4;
/// The most questions one call of the tool carries.
const MAX_ASKED: usize = 8;
const MAX_OPTIONS: usize = 16;
const MESSAGE_BYTES: usize = 4000;
const TEXT_BYTES: usize = 1000;
const OPTION_BYTES: usize = 512;
const QUESTIONS_BYTES: usize = 64 * 1024;
pub(in crate::runtimes) const OPEN_CARDS: usize = 4;

type Notice = (&'static str, &'static str);

#[derive(Debug, Clone)]
pub(in crate::runtimes) struct Question {
    pub id: String,
    other_id: String,
    pub prompt: String,
    pub multi_select: bool,
    /// `(const_value, display_label)`
    options: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
pub(in crate::runtimes) struct Form {
    pub questions: Vec<Question>,
}

impl Form {
    pub(in crate::runtimes) fn to_question_defs(&self) -> Vec<QuestionDef> {
        self.questions.iter().map(|q| QuestionDef {
            id: q.id.clone(),
            header: None,
            prompt: q.prompt.clone(),
            multi_select: q.multi_select,
            allow_other: true,
            options: q.options.iter().map(|(_, label)| QuestionOptionDef {
                label: label.clone(), description: None, recommended: false, preview: None,
            }).collect(),
        }).collect()
    }

    /// The `content` of an `accept`: labels become the values of the form again.
    pub(in crate::runtimes) fn content(&self, answer: &BTreeMap<String, QuestionAnswerEntry>) -> Map<String, Value> {
        let mut content = Map::new();
        for q in &self.questions {
            let Some(entry) = answer.get(&q.id) else { continue };
            let chosen: Vec<&String> =
                q.options.iter().filter(|(_, label)| entry.selected.contains(label)).map(|(id, _)| id).collect();
            if let Some(first) = chosen.first() {
                content.insert(q.id.clone(), if q.multi_select { json!(chosen) } else { json!(first) });
            }
            if let Some(other) = entry.other.as_ref().filter(|other| !other.is_empty()) {
                content.insert(q.other_id.clone(), json!(other));
            }
        }
        content
    }
}

/// Control and bidirectional formatting characters are never shown.
fn is_shown(text: &str, limit: usize, multiline: bool) -> bool {
    text.len() <= limit && !text.chars().any(|c| match c {
        '\n' | '\t' => !multiline,
        c => c.is_control()
            || matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'),
    })
}

fn title(value: &Value, limit: usize) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty() && is_shown(text, limit, false))
}

fn only<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    value.as_object().filter(|fields| fields.keys().all(|key| keys.contains(&key.as_str())))
}

fn exactly<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    only(value, keys).filter(|fields| fields.len() == keys.len())
}

/// `q<N>` is a choice and `q<N>_other` its free text.
fn field_key(name: &str) -> Option<(usize, bool)> {
    let rest = name.strip_prefix('q')?;
    let (digits, other) = rest.strip_suffix("_other").map_or((rest, false), |digits| (digits, true));
    let valid = !digits.starts_with('0') && digits.bytes().all(|b| b.is_ascii_digit());
    digits.parse().ok().filter(|_| valid).map(|index| (index, other))
}

fn options(values: &Value) -> Option<Vec<(String, String)>> {
    let values = values.as_array().filter(|list| (1..=MAX_OPTIONS).contains(&list.len()))?;
    let mut found: Vec<(String, String)> = Vec::new();
    for value in values {
        exactly(value, &["const", "title"])?;
        let id = value["const"].as_str().filter(|id| !id.is_empty() && is_shown(id, usize::MAX, false))?;
        let label = title(&value["title"], OPTION_BYTES)?;
        if found.iter().any(|(other, shown)| other == id || shown == label) {
            return None;
        }
        found.push((id.to_owned(), label.to_owned()));
    }
    Some(found)
}

fn question(index: usize, choice: &Value, other: &Value) -> Option<Question> {
    let prompt = title(&choice["title"], TEXT_BYTES)?;
    let multi_select = choice["type"] == "array";
    let options = if multi_select {
        exactly(choice, &["type", "title", "items"])?;
        exactly(&choice["items"], &["anyOf"])?;
        options(&choice["items"]["anyOf"])?
    } else {
        exactly(choice, &["type", "title", "oneOf"]).filter(|_| choice["type"] == "string")?;
        options(&choice["oneOf"])?
    };
    let fields = only(other, &["type", "title", "description"]).filter(|_| other["type"] == "string")?;
    let bounded = |key: &str, multiline| {
        fields.get(key).is_none_or(|text| text.as_str().is_some_and(|text| is_shown(text, TEXT_BYTES, multiline)))
    };
    (bounded("title", false) && bounded("description", true)).then(|| Question {
        id: format!("q{index}"), other_id: format!("q{index}_other"), prompt: prompt.to_owned(), multi_select, options,
    })
}

/// Reads a form. Anything outside the documented shape is refused as a whole.
pub(in crate::runtimes) fn parse_form(params: &Value) -> Option<Form> {
    only(params, &["sessionId", "toolCallId", "mode", "message", "requestedSchema"])?;
    let message = params["message"].as_str().filter(|text| is_shown(text, MESSAGE_BYTES, true))?;
    let schema = &params["requestedSchema"];
    exactly(schema, &["type", "properties"]).filter(|_| schema["type"] == "object")?;
    let properties = schema["properties"].as_object().filter(|fields| !fields.is_empty())?;
    if properties.len() % 2 != 0 || properties.keys().any(|name| field_key(name).is_none()) {
        return None;
    }
    let mut questions = Vec::new();
    for index in 1..=properties.len() / 2 {
        questions.push(question(index, properties.get(&format!("q{index}"))?, properties.get(&format!("q{index}_other"))?)?);
    }
    if !message.trim().is_empty() && questions.iter().all(|q| q.prompt != message) {
        questions[0].prompt = format!("{message}\n\n{}", questions[0].prompt);
    }
    let form = Form { questions };
    let size = serde_json::to_string(&form.to_question_defs()).map_or(usize::MAX, |json| json.len());
    (form.questions.len() <= MAX_QUESTIONS && size <= QUESTIONS_BYTES).then_some(form)
}

fn names_secret(value: &Value, depth: usize) -> bool {
    if depth > 12 {
        return false;
    }
    match value {
        Value::String(text) => is_secret_text_heuristic(text),
        Value::Array(list) => list.iter().any(|part| names_secret(part, depth + 1)),
        Value::Object(fields) => {
            fields.iter().any(|(key, part)| is_secret_text_heuristic(key) || names_secret(part, depth + 1))
        }
        _ => false,
    }
}

/// An explicit mark anywhere in a form, or a credential word in the text it shows.
fn asks_secret(value: &Value, depth: usize) -> bool {
    if depth > 12 {
        return false;
    }
    let Some(part) = value.as_object() else {
        return value.as_array().is_some_and(|list| list.iter().any(|part| asks_secret(part, depth + 1)));
    };
    part.contains_key("format")
        || ["writeOnly", "isSecret", "secret", "sensitive"].iter().any(|flag| part.get(*flag) == Some(&Value::Bool(true)))
        || part.get("_meta").is_some_and(|meta| has_secret_key(meta, 0))
        || ["title", "description"].iter()
            .any(|key| part.get(*key).and_then(Value::as_str).is_some_and(is_secret_text_heuristic))
        || part.get("properties").and_then(Value::as_object)
            .is_some_and(|fields| fields.keys().any(|name| is_secret_text_heuristic(name)))
        || part.values().any(|child| asks_secret(child, depth + 1))
}

fn has_secret_key(value: &Value, depth: usize) -> bool {
    match value {
        _ if depth > 12 => false,
        Value::Object(fields) => {
            fields.iter().any(|(key, part)| is_secret_text_heuristic(key) || has_secret_key(part, depth + 1))
        }
        Value::Array(list) => list.iter().any(|part| has_secret_key(part, depth + 1)),
        _ => false,
    }
}

pub(in crate::runtimes) fn is_secret_form(params: &Value) -> bool {
    is_native_secret_prompt(params)
        || params["message"].as_str().is_some_and(is_secret_text_heuristic)
        || asks_secret(params, 0)
}

fn is_secret_call(call: &Value) -> bool {
    ["title", "rawInput", "args"].iter().any(|key| names_secret(&call[*key], 0))
}

/// Whether the call has exactly the documented shape, with every text fit to be shown.
fn is_documented(call: &Value) -> bool {
    let empty = |key: &str| call[key].is_null() || call[key].as_array().is_some_and(Vec::is_empty);
    let input = &call["rawInput"];
    call["name"] == TOOL && call["kind"] == "other" && empty("locations") && empty("content")
        && call.get("args").is_none_or(|args| args == input)
        && exactly(input, &["questions"]).is_some()
        && input["questions"].to_string().len() <= QUESTIONS_BYTES
        && input["questions"].as_array().is_some_and(|list| (1..=MAX_ASKED).contains(&list.len())
            && list.iter().all(|asked| exactly(asked, &["question", "options", "is_multi_select"]).is_some()
                && asked["is_multi_select"].is_boolean()
                && title(&asked["question"], TEXT_BYTES).is_some()
                && asked["options"].as_array().is_some_and(|options| options.len() <= MAX_OPTIONS
                    && options.iter().all(|option| title(option, OPTION_BYTES).is_some()))))
}

#[derive(Default)]
struct Asked {
    /// A call gets one form: a repeat is refused.
    has_form: bool,
    has_card: bool,
    /// Nothing about it is written but its one notice.
    secret: bool,
    noticed: HashSet<&'static str>,
}

/// The calls of the question tool. They get no row while their turn runs.
#[derive(Default)]
pub(in crate::runtimes) struct Questions {
    asked: HashMap<String, Asked>,
    /// Calls of earlier turns, and those first reported outside one.
    seen: HashSet<String>,
}

impl Questions {
    /// Whether this is a call of the question tool. Once one, always one.
    pub(in crate::runtimes) fn track(&mut self, tool: &str, call: &Value, in_turn: bool) -> bool {
        if self.asked.contains_key(tool) || self.seen.contains(tool) {
            return true;
        }
        if call["name"] != TOOL {
            return false;
        }
        if in_turn {
            self.asked.insert(tool.to_owned(), Asked::default());
        } else {
            self.seen.insert(tool.to_owned());
        }
        true
    }

    pub(in crate::runtimes) fn noticed(&mut self, tool: Option<&str>, notice: Notice) {
        if let Some(asked) = tool.and_then(|tool| self.asked.get_mut(tool)) {
            asked.noticed.insert(notice.0);
        }
    }

    /// Decides what a form for `tool` becomes: a card, or the notice to write about it.
    pub(in crate::runtimes) fn form(
        &mut self, tool: &str, call: Option<&Value>, params: &Value, accepting: bool, room: bool,
    ) -> Result<Form, Option<Notice>> {
        let mut asked = self.asked.get_mut(tool);
        let repeated = asked.as_mut().is_none_or(|asked| std::mem::replace(&mut asked.has_form, true));
        let refused = if !accepting || params["mode"] != "form" {
            UNAVAILABLE
        } else if is_secret_form(params)
            || asked.as_ref().is_some_and(|asked| asked.secret || call.is_some_and(is_secret_call))
        {
            if let Some(asked) = &mut asked {
                asked.secret = true;
                if !asked.noticed.insert(SECRET.0) {
                    return Err(None);
                }
            }
            SECRET
        } else {
            let live = call.is_some_and(|call| !matches!(call["status"].as_str(), Some("completed" | "failed")));
            match parse_form(params).filter(|_| live && room && !repeated) {
                Some(form) => {
                    if let Some(asked) = asked {
                        asked.has_card = true;
                    }
                    return Ok(form);
                }
                None => UNAVAILABLE,
            }
        };
        if let Some(asked) = asked {
            asked.noticed.insert(refused.0);
        }
        Err(Some(refused))
    }

    /// What the turn shows of its question calls once it is over, without what they asked.
    pub(in crate::runtimes) fn present(&mut self, thread: &str, calls: &HashMap<String, Value>) -> Vec<TurnEvent> {
        let mut shown = Vec::new();
        for (tool, asked) in std::mem::take(&mut self.asked) {
            let call = calls.get(&tool).unwrap_or(&Value::Null);
            let notice = if asked.secret || is_secret_call(call) {
                SECRET
            } else if asked.has_card && is_documented(call) {
                self.seen.insert(tool);
                continue;
            } else {
                shown.push(TurnEvent::Item {
                    item: new_interaction_id("itm"),
                    kind: "tool_call".to_owned(),
                    status: match call["status"].as_str() {
                        Some(status @ ("completed" | "failed")) => status.to_owned(),
                        _ => "cancelled".to_owned(),
                    },
                    data: json!({ "server": "agy", "name": TOOL,
                        "input": { "withheld": "question not shown" }, "output": null }),
                    native: Some(json!({ "provider": "agy", "thread": thread, "item": tool })),
                    images: Vec::new(),
                });
                UNAVAILABLE
            };
            if !asked.noticed.contains(notice.0) {
                shown.push(TurnEvent::Notice { level: "warning".into(), code: notice.0.into(), text: notice.1.into() });
            }
            self.seen.insert(tool);
        }
        shown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(patch: impl FnOnce(&mut Value)) -> Value {
        let mut params = json!({
            "sessionId": "s1", "toolCallId": "t1", "mode": "form", "message": "Region?",
            "requestedSchema": { "type": "object", "properties": {
                "q1": { "type": "string", "title": "Region?", "oneOf": [{ "const": "eu", "title": "EU West" }] },
                "q1_other": { "type": "string" },
                "q2": { "type": "array", "title": "Tools?", "items": { "anyOf": [
                    { "const": "a", "title": "A" }, { "const": "b", "title": "B" }] } },
                "q2_other": { "type": "string", "title": "Other" },
            } },
        });
        patch(&mut params);
        params
    }

    #[test]
    fn a_form_becomes_questions_and_their_answer_its_values() {
        let parsed = parse_form(&form(|_| {})).unwrap();
        assert_eq!(parsed.questions.iter().map(|q| (q.prompt.as_str(), q.multi_select)).collect::<Vec<_>>(),
            [("Region?", false), ("Tools?", true)]);
        let answer = |selected: &[&str], other: Option<&str>| QuestionAnswerEntry {
            selected: selected.iter().map(|s| (*s).to_owned()).collect(), other: other.map(str::to_owned), note: None,
        };
        let content = parsed.content(&BTreeMap::from([
            ("q1".to_owned(), answer(&["EU West"], None)), ("q2".to_owned(), answer(&["A", "B"], Some("more"))),
        ]));
        assert_eq!(Value::Object(content), json!({ "q1": "eu", "q2": ["a", "b"], "q2_other": "more" }));
    }

    #[test]
    fn a_form_outside_the_documented_shape_is_refused() {
        let patches: [fn(&mut Value); 7] = [
            |p| p["extra"] = json!(1),
            |p| p["message"] = json!("a\u{202e}b"),
            |p| p["requestedSchema"]["required"] = json!(["q1"]),
            |p| drop(p["requestedSchema"]["properties"].as_object_mut().unwrap().remove("q2_other")),
            |p| p["requestedSchema"]["properties"]["name"] = json!({ "type": "string" }),
            |p| p["requestedSchema"]["properties"]["q1"]["oneOf"][0]["note"] = json!("x"),
            |p| p["requestedSchema"]["properties"]["q1"]["title"] = json!("x".repeat(1001)),
        ];
        for (at, patch) in patches.into_iter().enumerate() {
            assert!(parse_form(&form(patch)).is_none(), "{at}");
        }
    }

    #[test]
    fn a_form_that_asks_for_a_credential_is_a_secret() {
        assert!(!is_secret_form(&form(|_| {})));
        let patches: [fn(&mut Value); 4] = [
            |p| p["message"] = json!("Enter your API key"),
            |p| p["requestedSchema"]["properties"]["q1"]["oneOf"][0]["title"] = json!("Use a token"),
            |p| p["requestedSchema"]["properties"]["q1"]["format"] = json!("x"),
            |p| p["_meta"] = json!({ "password": true }),
        ];
        for (at, patch) in patches.into_iter().enumerate() {
            assert!(is_secret_form(&form(patch)), "{at}");
        }
    }
}
