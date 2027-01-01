//! Images that Antigravity only leaves in the folder of its conversation. A subagent that draws one reports nothing
//! about it: the call that started it ends at once and empty, and the answer links to a file on this machine.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::Value;

use crate::crypto::sha256_parts;
use crate::tool_images::{read_image_at, ExtractedImage, MAX_TOOL_IMAGES_PER_RESULT};

/// Files of one conversation that are looked at.
const MOST_FILES: usize = 2_000;
/// A file that was written this recently may not be whole yet.
const SETTLED: Duration = Duration::from_millis(400);
/// How the CLI names what a person gave it.
const GIVEN: [&str; 2] = ["media__", "uploaded_"];

/// Where the CLI keeps the files of its conversations, each in a folder with the ID of its session.
pub(crate) fn folder(home: &Path) -> PathBuf {
    home.join(".gemini/antigravity-cli/brain")
}

type Stamp = (SystemTime, u64);

/// The images that a turn handed on, and what was there before it.
#[derive(Default)]
pub(in crate::runtimes) struct Drawn {
    root: PathBuf,
    session: String,
    before: HashMap<String, Stamp>,
    /// The calls that wait for an image, in their order.
    calls: Vec<String>,
    /// What the agent said since the first of them.
    said: String,
}

impl Drawn {
    /// `session` is the one that this process opened, never one that a text names.
    pub fn begin(home: &Path, session: &str) -> Self {
        let mut drawn = Self { root: folder(home), session: session.to_owned(), ..Self::default() };
        drawn.before = drawn.files();
        drawn
    }

    pub fn hands_on(name: &str, input: &Value) -> bool {
        name == "invoke_subagent" && input["TypeName"] == "image-generator"
    }

    pub fn wait_for(&mut self, call: &str) {
        self.calls.push(call.to_owned());
    }

    /// The call failed, or its image came another way.
    pub fn settle(&mut self, call: &str) {
        self.calls.retain(|waiting| waiting != call);
    }

    pub fn heard(&mut self, text: &str) {
        if !self.calls.is_empty() {
            self.said.push_str(text);
        }
    }

    /// The plain files of the conversation. Folders in it, links and hidden files are left out.
    fn files(&self) -> HashMap<String, Stamp> {
        let plain = |id: &str| id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        let dir = self.root.join(&self.session);
        let own = !self.session.is_empty() && plain(&self.session) && dir.symlink_metadata().is_ok_and(|meta| meta.is_dir());
        let Some(entries) = own.then(|| std::fs::read_dir(dir).ok()).flatten() else { return HashMap::new() };
        entries.flatten().take(MOST_FILES).filter_map(|entry| {
            let name = entry.file_name().into_string().ok().filter(|name| !name.starts_with('.'))?;
            // Of the entry itself, not of what it links to.
            let meta = entry.metadata().ok().filter(|meta| meta.is_file())?;
            Some((name, (meta.modified().ok()?, meta.len())))
        }).collect()
    }

    /// The new images of the turn, each with the call it belongs to. `known` has the hashes of the images that the
    /// person gave or that the turn has shown. Nothing says which call drew which image, so without a link in the
    /// answer they are only taken while there are no more of them than calls.
    pub async fn collect(self, known: &HashSet<Vec<u8>>) -> Vec<(String, Vec<ExtractedImage>)> {
        if self.calls.is_empty() {
            return Vec::new();
        }
        let mut files = self.files();
        let fresh = |(at, _): &Stamp| at.elapsed().is_ok_and(|age| age < SETTLED);
        if files.values().any(fresh) {
            tokio::time::sleep(SETTLED).await;
            let now = self.files();
            // One that is still being written, or that came in this moment, is not whole.
            files.retain(|name, stamp| now.get(name) == Some(stamp));
        }
        files.retain(|name, stamp| self.before.get(name) != Some(stamp));
        let mut seen = known.clone();
        let said = [self.said.clone(), percent_decoded(&self.said)];
        let mut files: Vec<_> = files.into_iter().map(|(name, (at, _))| (at, name)).collect();
        files.sort();
        let mut images: Vec<(bool, ExtractedImage)> = files.into_iter().filter_map(|(_, name)| {
            let image = read_image_at(&self.root, &[&self.session, &name])?;
            let linked = said.iter().any(|said| names(said, &self.session, &name));
            (linked || !GIVEN.iter().any(|given| name.starts_with(given))).then_some((linked, image))
        }).filter(|(_, image)| seen.insert(sha256_parts(&[&image.bytes]).to_vec())).collect();
        if images.iter().any(|(linked, _)| *linked) {
            images.retain(|(linked, _)| *linked);
        } else if images.len() > self.calls.len() {
            tracing::info!(images = images.len(), calls = self.calls.len(), "agy left more images than were asked for");
            return Vec::new();
        }
        images.truncate(MAX_TOOL_IMAGES_PER_RESULT);
        // A call that was tried again comes before the one that brought the image.
        let from = self.calls.len().saturating_sub(images.len());
        let mut brought: Vec<(String, Vec<ExtractedImage>)> = self.calls[from..].iter().map(|call| (call.clone(), Vec::new())).collect();
        for (at, (_, image)) in images.into_iter().enumerate() {
            let slot = at.min(brought.len() - 1);
            brought[slot].1.push(image);
        }
        brought
    }
}

/// A character that can be part of a file name: a name right next to one is only the end or the start of another name.
fn in_name(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '~' | '+' | '%')
}

/// Whether `said` names the file `name` of the folder of `session`: as a whole name, and not in another folder.
/// `notfinal.png`, `ba.png` and `final.png.bak` do not name `final.png` or `a.png`, nor does `output/final.png`.
fn names(said: &str, session: &str, name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let mut from = 0;
    while let Some(at) = said.get(from..).and_then(|rest| rest.find(name)) {
        let start = from + at;
        let before = &said[..start];
        let mut after = said[start + name.len()..].chars();
        let ends = match after.next() {
            None => true,
            // The end of a sentence, not another ending.
            Some('.') => !after.next().is_some_and(in_name),
            Some(c) => !in_name(c),
        };
        let begins = match before.chars().next_back() {
            None => true,
            Some(slash @ ('/' | '\\')) => {
                let folder = before[..before.len() - slash.len_utf8()].rsplit(['/', '\\']).next().unwrap_or("");
                folder == session
            }
            Some(c) => !in_name(c),
        };
        if begins && ends {
            return true;
        }
        from = start + said[start..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

/// The text with its `%XX` written out, for a link that encodes the name.
fn percent_decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() && bytes[i + 1].is_ascii_hexdigit() && bytes[i + 2].is_ascii_hexdigit() {
            let hex = |b: u8| (b as char).to_digit(16).unwrap_or(0) as u8;
            out.push(hex(bytes[i + 1]) << 4 | hex(bytes[i + 2]));
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::{names, percent_decoded};

    #[test]
    fn a_name_is_only_named_as_a_whole_and_in_its_own_folder() {
        let named = |said: &str, name: &str| names(said, "s1", name) || names(&percent_decoded(said), "s1", name);
        assert!(named("![a](file:///home/me/.gemini/antigravity-cli/brain/s1/apple_1.jpg)", "apple_1.jpg"));
        assert!(named("b.png", "b.png"));
        assert!(named("see b.png.", "b.png"));
        assert!(named("「b.png」和 c.png", "b.png"));
        assert!(named("[红苹果](file:///x/brain/s1/red%20apple_17.jpg)", "red apple_17.jpg"));
        assert!(named("[海报](file:///x/brain/s1/%E6%B5%B7%E6%8A%A5.png)", "海报.png"));
        assert!(named("a.png and ba.png", "a.png"));
        assert!(!named("[poster](file://[scratch]/output/notfinal.png)", "final.png"));
        assert!(!named("[poster](file://[scratch]/output/final.png)", "final.png"));
        assert!(!named("only ba.png", "a.png"));
        assert!(!named("final.png.bak", "final.png"));
        assert!(!named("final.png_2", "final.png"));
        assert!(!named("/x/brain/s2/a.png", "a.png"));
        assert!(!named("/x/brain/s1/../s2/a.png", "a.png"));
        assert!(!named("anything", ""));
    }
}
