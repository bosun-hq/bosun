//! What the Web UI keeps in `localStorage`, in a file of the app.
//!
//! `localStorage` belongs to one origin, and the page gets a new port, so a new origin, at every launch.
//! The host fills it from this file before the app's own scripts run, and the page sends it back whenever
//! it changes.

use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::json;

const FILE: &str = "page-storage.json";
/// Runs in the page before anything of the app. `SAVED` stands for the values.
const SCRIPT: &str = include_str!("page_storage.js");

type Values = BTreeMap<String, String>;

struct Saved {
    /// How often the page was handed out. Not every copy is shown: a service worker fetches one for itself.
    revision: u64,
    /// The newest page that sent something, which each does as it starts.
    shown: u64,
    values: Values,
}

pub struct PageStorage {
    /// `None` keeps the values for this run only.
    path: Option<PathBuf>,
    saved: Mutex<Saved>,
    /// Tells the storage of this run from what an earlier app left on the same port.
    launch: String,
}

impl PageStorage {
    /// A file that cannot be read counts as empty.
    pub fn open(data_dir: Option<PathBuf>) -> Self {
        let path = data_dir.map(|dir| dir.join(FILE));
        let values = path
            .as_deref()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            saved: Mutex::new(Saved { revision: 0, shown: 0, values }),
            launch: uuid::Uuid::new_v4().simple().to_string(),
        }
    }

    /// What the page keeps for `account`, such as the open thread, names other threads from now on. Thread ids are long
    /// and random, so no other text is one.
    pub fn rename_threads(self, account: &str, renamed: &HashMap<String, String>) -> Self {
        {
            let mut saved = self.saved.lock().unwrap_or_else(|e| e.into_inner());
            for (_, value) in saved.values.iter_mut().filter(|(key, _)| key.contains(account)) {
                for (from, to) in renamed {
                    if value.contains(from.as_str()) {
                        *value = value.replace(from.as_str(), to);
                    }
                }
            }
        }
        self
    }

    /// The JavaScript that fills `localStorage`, safe inside a `<script>`.
    pub fn script(&self) -> String {
        let mut saved = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        saved.revision += 1;
        let start = json!({ "launch": self.launch, "page": saved.revision, "values": saved.values }).to_string();
        let start = start.replace('<', "\\u003c").replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029");
        SCRIPT.replacen("SAVED", &start, 1)
    }

    /// Takes everything the page holds. `false` when `body` is not that, or is from an earlier page.
    pub fn save(&self, body: &[u8]) -> std::io::Result<bool> {
        #[derive(serde::Deserialize)]
        struct Sent {
            page: u64,
            values: Values,
        }
        let Ok(sent) = serde_json::from_slice::<Sent>(body) else {
            return Ok(false);
        };
        let mut saved = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        // What an earlier page still sends must not replace what a later one wrote.
        if sent.page < saved.shown || sent.page > saved.revision {
            return Ok(false);
        }
        saved.shown = sent.page;
        if saved.values == sent.values {
            return Ok(true);
        }
        if let Some(path) = &self.path {
            let next = path.with_extension("json.tmp");
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&next)?;
            file.write_all(&serde_json::to_vec(&sent.values)?)?;
            file.sync_all()?;
            std::fs::rename(&next, path)?;
        }
        saved.values = sent.values;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(script: &str) -> u64 {
        let at = script.find("\"page\":").unwrap() + 7;
        script[at..].chars().take_while(char::is_ascii_digit).collect::<String>().parse().unwrap()
    }

    #[test]
    fn the_next_launch_starts_with_what_the_page_kept() {
        let dir = std::env::temp_dir().join(format!("bosun_page_storage_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = PageStorage::open(Some(dir.clone()));
        let first = page(&storage.script());
        let body = json!({ "page": first, "values": { "theme": "\"</script>\"" } }).to_string();
        assert!(storage.save(body.as_bytes()).unwrap());

        let storage = PageStorage::open(Some(dir.clone()));
        let script = storage.script();
        assert!(script.contains("theme") && !script.contains("</script>"));
        let send = |script: &str, theme: &str| {
            storage.save(json!({ "page": page(script), "values": { "theme": theme } }).to_string().as_bytes()).unwrap()
        };
        assert!(send(&script, "light"));
        // A copy that nobody opened does not end the page.
        let next = storage.script();
        assert!(send(&script, "dark"));
        // A page that was replaced is late.
        assert!(send(&next, "theme"));
        assert!(!send(&script, "late"));
        assert!(!storage.save(b"[]").unwrap());
        assert!(PageStorage::open(Some(dir.clone())).script().contains("theme"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_open_thread_is_the_one_that_replaced_it() {
        let dir = std::env::temp_dir().join(format!("bosun_page_storage_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let values = json!({ "layout:acc_a": "{\"threadId\":\"thr_old\"}", "layout:acc_b": "{\"threadId\":\"thr_old\"}" });
        std::fs::write(dir.join(FILE), values.to_string()).unwrap();
        let renamed = HashMap::from([("thr_old".to_owned(), "thr_new".to_owned())]);
        let storage = PageStorage::open(Some(dir.clone())).rename_threads("acc_a", &renamed);
        let saved = storage.saved.lock().unwrap();
        assert_eq!(saved.values["layout:acc_a"], "{\"threadId\":\"thr_new\"}");
        assert_eq!(saved.values["layout:acc_b"], "{\"threadId\":\"thr_old\"}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
