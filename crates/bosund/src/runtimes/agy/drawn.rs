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
pub(super) struct Drawn {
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
        let said = self.said.replace("%20", " ");
        let mut files: Vec<_> = files.into_iter().map(|(name, (at, _))| (at, name)).collect();
        files.sort();
        let mut images: Vec<(bool, ExtractedImage)> = files.into_iter().filter_map(|(_, name)| {
            let image = read_image_at(&self.root, &[&self.session, &name])?;
            let linked = said.contains(&name);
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
