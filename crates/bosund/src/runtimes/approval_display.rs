//! What an approval card shows, matching `apps/bosund/src/adapters/approval-display.ts`. The bound
//! action keeps the original bytes.

use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

/// Unicode Cc, Cf, Zl and Zp: characters that change how text looks without being seen.
fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' | '\u{890}'..='\u{891}'
            | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}'
            | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' | '\u{e0020}'..='\u{e007f}')
}

fn reveal(text: &str, keep: Option<char>) -> String {
    text.chars().fold(String::with_capacity(text.len()), |mut out, c| {
        if hidden(c) && Some(c) != keep {
            out.push_str(&format!("\\u{{{:x}}}", c as u32));
        } else {
            out.push(c);
        }
        out
    })
}

pub(crate) fn visible(text: &str) -> String {
    reveal(text, None)
}

/// A command as one line of text, with the boundaries of its arguments and the lines of a script kept.
pub(crate) fn command(command: &Value) -> Value {
    if let Some(argv) = command.as_array() {
        let parts: Vec<String> = argv.iter().filter_map(Value::as_str).map(|arg| json!(visible(arg)).to_string()).collect();
        return json!({ "shell": parts.join(" ") });
    }
    match command["shell"].as_str() {
        Some(shell) => json!({ "shell": reveal(shell, Some('\n')) }),
        None => command.clone(),
    }
}

/// `path` relative to `root`, or absolute when it is outside.
fn path(path: &str, root: &Path) -> String {
    let mut absolute = PathBuf::new();
    for part in root.join(path).components() {
        match part {
            Component::ParentDir => { absolute.pop(); }
            Component::CurDir => {}
            part => absolute.push(part),
        }
    }
    let shown = absolute.strip_prefix(root).unwrap_or(&absolute).to_string_lossy().into_owned();
    if shown.is_empty() { ".".to_owned() } else { visible(&shown) }
}

/// Keeps a literal escape different from a character shown as one.
fn patch_line(line: &str) -> String {
    visible(&line.replace('\\', "\\\\"))
}

fn stats(diff: &str) -> (usize, usize) {
    let (mut added, mut removed, mut in_hunk) = (0, 0, false);
    for line in diff.split('\n') {
        if line.starts_with("@@") {
            in_hunk = true;
        } else if line.starts_with("diff --git ") {
            in_hunk = false;
        } else if in_hunk && line.starts_with('+') {
            added += 1;
        } else if in_hunk && line.starts_with('-') {
            removed += 1;
        }
    }
    (added, removed)
}

/// Codex's changes, as `codex_file_changes` names them. A new file comes as its content, not as a diff.
pub(crate) fn changes(changes: &Value, root: &Path) -> Value {
    changes.as_array().into_iter().flatten().map(|change| {
        let text = change["diff"].as_str().unwrap_or("");
        let mut shown = json!({
            "path": path(change["path"].as_str().unwrap_or(""), root),
            "kind": change["kind"],
        });
        if let Some(moved) = change["movePath"].as_str() {
            shown["movePath"] = json!(path(moved, root));
        }
        let (counts, diff) = if change["kind"] == "add" {
            let content = text.strip_suffix('\n').unwrap_or(text);
            let lines: Vec<String> = content.split('\n').map(|line| format!("+{}", patch_line(line))).collect();
            let end = if text.ends_with('\n') { "\n" } else { "\n\\ No newline at end of file\n" };
            if text.is_empty() {
                ((0, 0), None)
            } else {
                ((lines.len(), 0), Some(format!("@@ -0,0 +1,{} @@\n{}{end}", lines.len(), lines.join("\n"))))
            }
        } else {
            // A file header can spell another path than the one that was checked.
            let hunks: Vec<String> = text.split('\n').skip_while(|line| !line.starts_with("@@ ") && *line != "@@")
                .map(|line| match line.chars().next() {
                    Some(sign @ (' ' | '+' | '-')) => format!("{sign}{}", patch_line(&line[1..])),
                    _ => line.to_owned(),
                }).collect();
            (stats(text), (!hunks.is_empty()).then(|| hunks.join("\n")))
        };
        (shown["additions"], shown["deletions"]) = (json!(counts.0), json!(counts.1));
        if let Some(diff) = diff {
            shown["diff"] = json!(diff);
        }
        shown
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_shows_what_would_hide_in_a_command_or_a_patch() {
        assert_eq!(command(&json!(["printf", "a b", "a\nb", ""])), json!({ "shell": r#""printf" "a b" "a\\u{a}b" """# }));
        assert_eq!(command(&json!({ "shell": "first\nsecond\r\u{202e}" })), json!({ "shell": "first\nsecond\\u{d}\\u{202e}" }));

        let root = Path::new("/project");
        let shown = changes(&json!([
            { "path": "/project/new.md", "kind": "add", "diff": "@@ -1 +1 @@\n\n+++ title\r\nlast\u{202e}" },
            { "path": "../other/file.ts", "kind": "update", "movePath": "sub/../b",
              "diff": "--- a/file\n+++ b/file\n@@ -1 +1 @@\n---old\n+++new\\\n\\ No newline at end of file" },
            { "path": "gone", "kind": "delete", "diff": "" },
        ]), root);
        assert_eq!(shown[0], json!({ "path": "new.md", "kind": "add", "additions": 4, "deletions": 0,
            "diff": "@@ -0,0 +1,4 @@\n+@@ -1 +1 @@\n+\n++++ title\\u{d}\n+last\\u{202e}\n\\ No newline at end of file\n" }));
        assert_eq!(shown[1], json!({ "path": "/other/file.ts", "kind": "update", "movePath": "b", "additions": 1, "deletions": 1,
            "diff": "@@ -1 +1 @@\n---old\n+++new\\\\\n\\ No newline at end of file" }));
        assert_eq!(shown[2], json!({ "path": "gone", "kind": "delete", "additions": 0, "deletions": 0 }));
    }
}
