//! Keeps the path of a scratch folder on this machine (protocol §5.2.1). Clients see `[scratch]`, and
//! files in the folder by their relative path, in finished records as in text that is still streamed.

use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::protocol::RecordBody;

const REDACTED: &str = "[scratch]";
const MAX_STREAMS: usize = 64;

/// The end of each streamed text that may be the start of a path, by thread, part and item.
#[derive(Default)]
pub(crate) struct ScratchStreams {
    tails: Mutex<HashMap<(String, String, String), String>>,
}

/// The names of one scratch folder, longest first, and how a link starts to a file in it.
pub(crate) struct ScratchPrivacy(Vec<String>, Vec<String>);

impl ScratchPrivacy {
    /// `None` for a folder that is not a scratch folder of this daemon.
    pub(crate) fn of(home: &Path, cwd: &Path) -> Option<Self> {
        let inside = cwd.strip_prefix(home.join("scratch")).ok()?;
        let name = inside.components().next()?.as_os_str();
        let folder = home.join("scratch").join(name);
        let mut names: Vec<String> = [folder.canonicalize().ok(), Some(folder), Some(Path::new("scratch").join(name))]
            .into_iter()
            .flatten()
            .map(|path: PathBuf| path.to_string_lossy().into_owned())
            .collect();
        names.sort_by_key(|name| std::cmp::Reverse(name.len()));
        names.dedup();
        // The same folder has the same words whether it was named by its path or as a link.
        let links = names.iter().filter(|name| name.starts_with('/')).map(|name| format!("file://{name}/")).collect();
        Some(Self(names, links))
    }

    fn text(&self, text: &str) -> String {
        let text = self.1.iter().fold(text.to_owned(), |text, link| text.replace(link, &format!("{REDACTED}/")));
        self.0.iter().fold(text, |text, name| text.replace(name, REDACTED))
    }

    fn hides(&self, text: &str) -> bool {
        self.0.iter().any(|name| text.contains(name))
    }

    fn value(&self, value: &mut Value) {
        match value {
            Value::String(text) if self.hides(text) => *text = self.text(text),
            Value::Array(items) => items.iter_mut().for_each(|item| self.value(item)),
            Value::Object(fields) => self.fields(fields),
            _ => {}
        }
    }

    pub(crate) fn fields(&self, fields: &mut Map<String, Value>) {
        fields.retain(|key, value| {
            if self.hides(key) {
                return false;
            }
            let Some(path) = value.as_str().filter(|path| is_path_field(key) && self.hides(path)) else {
                self.value(value);
                return true;
            };
            let relative = self.0.iter().find_map(|name| path.strip_prefix(&format!("{name}/")));
            let relative = relative.filter(|rest| !rest.is_empty() && !self.hides(rest)).map(str::to_owned);
            relative.map(|rest| *value = rest.into()).is_some()
        });
    }

    /// How much of the end of `text` may be the start of a name.
    fn held(&self, text: &str) -> usize {
        let starts = |name: &String| {
            name.char_indices().map(|(at, _)| at).rfind(|at| *at > 0 && text.ends_with(&name[..*at])).unwrap_or(0)
        };
        self.0.iter().chain(&self.1).map(starts).max().unwrap_or(0)
    }

    pub(crate) fn record(&self, body: &RecordBody) -> RecordBody {
        let mut body = body.clone();
        if body.status == "running" && matches!(body.kind.as_str(), "assistant_message" | "reasoning") {
            if let Some(Value::String(text)) = body.data.get_mut("text") {
                *text = self.unfinished(text);
            }
        }
        self.value(&mut body.data);
        if let Some(native) = &mut body.native {
            self.value(native);
        }
        body
    }

    fn unfinished(&self, text: &str) -> String {
        let mut text = self.text(text);
        text.truncate(text.len() - self.held(&text));
        text
    }

    /// False when the frame must not be sent.
    pub(crate) fn frame(
        &self,
        streams: &ScratchStreams,
        thread: &str,
        kind: &str,
        fields: &mut Map<String, Value>,
    ) -> bool {
        let name = |key: &str| fields.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
        let text = name("text");
        match kind {
            "delta" => {
                let key = (thread.to_owned(), name("part"), name("item"));
                let mut tails = streams.tails.lock().unwrap();
                if !tails.contains_key(&key) && tails.keys().filter(|(of, ..)| of == thread).count() >= MAX_STREAMS {
                    return false;
                }
                let text = self.text(&(tails.get(&key).cloned().unwrap_or_default() + &text));
                let (sent, held) = text.split_at(text.len() - self.held(&text));
                // An empty delta keeps the count of deltas while the start of a path is held.
                fields.insert("text".into(), sent.into());
                tails.insert(key, held.to_owned());
            }
            "delta_snapshot" => {
                fields.insert("text".into(), self.unfinished(&text).into());
            }
            _ => {}
        }
        self.fields(fields);
        true
    }
}

impl ScratchStreams {
    pub(crate) fn finished(&self, thread: &str, body: &RecordBody) {
        if body.status != "running" {
            self.tails.lock().unwrap().retain(|(of, _, item), _| of != thread || *item != body.item);
        }
    }
}

fn is_path_field(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    matches!(key.as_str(), "cwd" | "directory" | "root" | "workspace")
        || key.strip_suffix("path").is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn privacy() -> ScratchPrivacy {
        ScratchPrivacy::of(Path::new("/home/me/.bosun"), Path::new("/home/me/.bosun/scratch/thr_abc")).unwrap()
    }

    fn delta(privacy: &ScratchPrivacy, streams: &ScratchStreams, item: &str, text: &str) -> String {
        let mut fields = json!({ "item": item, "part": "text", "idx": 0, "text": text }).as_object().unwrap().clone();
        assert!(privacy.frame(streams, "thr_abc", "delta", &mut fields));
        fields["text"].as_str().unwrap().to_owned()
    }

    #[test]
    fn records_name_no_scratch_path() {
        assert!(ScratchPrivacy::of(Path::new("/home/me/.bosun"), Path::new("/home/me/project")).is_none());
        let body = RecordBody {
            item: "itm_1".into(),
            kind: "command".into(),
            run: None,
            ts: 1,
            status: "completed".into(),
            data: json!({
                "command": "ls /home/me/.bosun/scratch/thr_abc/a",
                "cwd": "/home/me/.bosun/scratch/thr_abc",
                "output": [{ "text": "~/.bosun/scratch/thr_abc and /home/me/x" }],
                "changes": [{ "path": "/home/me/.bosun/scratch/thr_abc/src/a.txt" }, { "path": "/etc/hosts" }],
                "files": { "/home/me/.bosun/scratch/thr_abc/a": 1, "b": 2 },
                "childThread": "thr_abc",
            }),
            native: Some(json!({ "cwd": "/home/me/.bosun/scratch/thr_abc", "id": "n1" })),
        };
        let sent = privacy().record(&body);
        assert_eq!(sent.data, json!({
            "command": "ls [scratch]/a",
            "output": [{ "text": "~/.bosun/[scratch] and /home/me/x" }],
            "changes": [{ "path": "src/a.txt" }, { "path": "/etc/hosts" }],
            "files": { "b": 2 },
            "childThread": "thr_abc",
        }));
        assert_eq!(sent.native, Some(json!({ "id": "n1" })));
    }

    #[test]
    fn a_link_to_a_file_in_the_folder_is_its_path() {
        let link = "[图](file:///home/me/.bosun/scratch/thr_abc/output/a.png) [别处](file:///home/me/.bosun/scratch/thr_abcd/b) [外面](file:///etc/hosts)";
        let shown = privacy().text(link);
        assert!(shown.starts_with("[图]([scratch]/output/a.png) "), "{shown}");
        assert!(shown.ends_with("[外面](file:///etc/hosts)"), "{shown}");
        let streams = ScratchStreams::default();
        let sent: String = link.split_inclusive(|c| c == '/' || c == 'i').map(|piece| delta(&privacy(), &streams, "itm_1", piece)).collect();
        assert_eq!(sent, shown);
    }

    #[test]
    fn a_path_split_over_deltas_is_held_until_it_is_known() {
        let (privacy, streams) = (privacy(), ScratchStreams::default());
        let mut shown = String::new();
        for (piece, expected) in [
            ("看 /home/me/.bo", "看 "),
            ("sun/scratch/thr_", ""),
            ("abc/x 和 /home", "[scratch]/x 和 "),
            ("/you", "/home/you"),
        ] {
            let sent = delta(&privacy, &streams, "itm_1", piece);
            assert_eq!(sent, expected);
            shown += &sent;
        }
        assert_eq!(shown, "看 [scratch]/x 和 /home/you");

        // A snapshot stops where the deltas stopped.
        let mut fields = json!({ "item": "itm_1", "text": "in /home/me/.bosun/scratch/thr_" }).as_object().unwrap().clone();
        assert!(privacy.frame(&streams, "thr_abc", "delta_snapshot", &mut fields));
        assert_eq!(fields["text"], "in ");

        delta(&privacy, &streams, "itm_2", "x/home");
        let mut done = RecordBody {
            item: "itm_2".into(),
            kind: "assistant_message".into(),
            run: None,
            ts: 1,
            status: "running".into(),
            data: json!({ "text": "x/home" }),
            native: None,
        };
        assert_eq!(privacy.record(&done).data["text"], "x");
        done.status = "completed".into();
        assert_eq!(privacy.record(&done).data["text"], "x/home");
        streams.finished("thr_abc", &done);
        assert_eq!(delta(&privacy, &streams, "itm_2", "y"), "y");
    }

    #[tokio::test]
    async fn a_scratch_thread_stores_and_sends_no_path() {
        use crate::artifacts::tests::{start_quiet_daemon, thread_in};
        let tmp = tempfile::tempdir().unwrap();
        let daemon = start_quiet_daemon(tmp.path()).await;
        let thread = thread_in(&daemon, "");
        let folder = daemon.shared.threads.lock().unwrap()[thread].cwd.clone();
        let body: RecordBody = serde_json::from_value(json!({
            "item": "itm_1", "kind": "notice", "run": null, "ts": 1, "status": "completed",
            "data": { "text": format!("no access to {}/x", folder.display()) },
        }))
        .unwrap();
        daemon.shared.emit_thread_record(thread, &body).unwrap();
        let stored = daemon.shared.events.latest_record_of_item(thread, "itm_1").unwrap().unwrap();
        assert!(stored.contains("no access to [scratch]/x"), "{stored}");
        let all = daemon.shared.events.read_records(thread, 0, 0, 100).unwrap();
        assert!(!all.is_empty() && all.iter().all(|row| !row.payload_json.contains("/scratch/")));
        daemon.shutdown().await;
    }
}
