//! The file calls that the model writes right now. Claude Code sends the input of a call in pieces, as JSON that is
//! not complete yet, so the file and its text can be shown while they grow.

use serde_json::Value;
use std::collections::HashMap;

struct Call {
    id: String,
    name: String,
    json: String,
    /// The length of `json` when it was read last.
    read: usize,
    shown: bool,
}

/// By the index of the block in the message.
#[derive(Default)]
pub(super) struct Writing(HashMap<usize, Call>);

pub(super) struct Piece {
    pub call_id: String,
    pub name: String,
    pub input: Value,
    pub first: bool,
}

impl Writing {
    pub(super) fn start(&mut self, index: usize, id: String, name: String) {
        self.0.insert(index, Call { id, name, json: String::new(), read: 0, shown: false });
    }

    /// What to show, once the input names its file and then each time it has grown by a quarter.
    pub(super) fn add(&mut self, index: usize, json: &str) -> Option<Piece> {
        let call = self.0.get_mut(&index)?;
        call.json.push_str(json);
        if call.json.len() < call.read + call.read / 4 {
            return None;
        }
        call.read = call.json.len();
        let input = complete(&call.json)?;
        super::file_tool_path(&input)?;
        let first = !std::mem::replace(&mut call.shown, true);
        Some(Piece { call_id: call.id.clone(), name: call.name.clone(), input, first })
    }

    /// The call is complete. Says whether it was shown.
    pub(super) fn finish(&mut self, id: &str) -> bool {
        let index = self.0.iter().find(|(_, call)| call.id == id).map(|(index, _)| *index);
        index.and_then(|index| self.0.remove(&index)).is_some_and(|call| call.shown)
    }

    /// The stream broke off. Returns the calls that were shown and never come.
    pub(super) fn abandon(&mut self) -> Vec<(String, String)> {
        self.0.drain().filter(|(_, call)| call.shown).map(|(_, call)| (call.id, call.name)).collect()
    }
}

/// Reads JSON that breaks off. A text that is not complete is kept as far as it goes, except the path of the file.
fn complete(json: &str) -> Option<Value> {
    let mut closers: Vec<char> = Vec::new();
    // Up to here the JSON is good once `closers` as they were then follow.
    let mut good: Option<(usize, String)> = None;
    let close = |closers: &[char]| closers.iter().rev().collect::<String>();
    let mut key = "";
    let mut is_key = false;
    let mut chars = json.char_indices();
    while let Some((at, c)) = chars.next() {
        match c {
            '{' | '[' => {
                closers.push(if c == '{' { '}' } else { ']' });
                is_key = c == '{';
                good = Some((at + 1, close(&closers)));
            }
            '}' | ']' => {
                closers.pop();
                is_key = false;
                good = Some((at + 1, close(&closers)));
            }
            ':' => is_key = false,
            ',' => {
                // A number or a word ends here.
                good = Some((at, close(&closers)));
                is_key = closers.last() == Some(&'}');
            }
            '"' => {
                let path = closers.len() == 1 && matches!(key, "file_path" | "notebook_path");
                let mut safe = at + 1;
                let end = loop {
                    let Some((at, c)) = chars.next() else { break None };
                    match c {
                        '"' => break Some(at),
                        '\\' => match chars.next() {
                            Some((_, 'u')) => {
                                let code = json.get(at + 2..at + 6).and_then(|hex| u32::from_str_radix(hex, 16).ok());
                                let Some(code) = code else { break None };
                                chars.nth(3);
                                // The first half of a pair means nothing alone.
                                if !(0xd800..0xdc00).contains(&code) {
                                    safe = at + 6;
                                }
                            }
                            Some((next, _)) => safe = next + 1,
                            None => break None,
                        },
                        c => safe = at + c.len_utf8(),
                    }
                };
                match end {
                    Some(end) if is_key => key = &json[at + 1..end],
                    Some(end) => good = Some((end + 1, close(&closers))),
                    None if is_key || path => {}
                    None => good = Some((safe, format!("\"{}", close(&closers)))),
                }
            }
            _ => {}
        }
    }
    let (end, rest) = good?;
    serde_json::from_str(&format!("{}{rest}", &json[..end])).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn input_that_breaks_off_anywhere_is_read_as_far_as_it_goes() {
        let whole = json!({ "replace_all": true, "file_path": "/w/a \"b\".md", "n": 12, "content": "é \"q\" \\ 中文\n\t😀 end",
            "edits": [{ "old_string": "a", "new_string": "b{}[]," }, { "old_string": "c", "new_string": "d" }] });
        for text in [whole.to_string(), whole.to_string().replace('😀', "\\ud83d\\ude00").replace('é', "\\u00e9")] {
            let mut last = 0;
            for end in (1..=text.len()).filter(|end| text.is_char_boundary(*end)) {
                let read = complete(&text[..end]).unwrap_or_else(|| panic!("{}", &text[..end]));
                if let Some(path) = read.get("file_path") {
                    assert_eq!(path, &whole["file_path"], "{}", &text[..end]);
                }
                if let Some(content) = read["content"].as_str() {
                    assert!(whole["content"].as_str().unwrap().starts_with(content), "{content}");
                    assert!(content.len() >= last);
                    last = content.len();
                }
            }
            assert_eq!(complete(&text).unwrap(), whole);
        }
        assert_eq!(complete(""), None);
    }
}
