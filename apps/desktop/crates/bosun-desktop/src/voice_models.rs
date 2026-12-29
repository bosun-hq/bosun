//! The speech models of voice input, which the page downloads once.
//!
//! Like `localStorage`, the page's own database belongs to an origin that ends with the app, so the files are kept here.
//! The page names each by its SHA-256 and checks it before it sends it.

use std::io::{Error, ErrorKind, Result};
use std::path::{Path, PathBuf};

const DIR: &str = "voice-models";

pub struct VoiceModels {
    /// `None` keeps nothing.
    dir: Option<PathBuf>,
}

impl VoiceModels {
    pub fn new(data_dir: Option<&Path>) -> Self {
        Self { dir: data_dir.map(|dir| dir.join(DIR)) }
    }

    /// Only a hash is a name, so none leads out of the directory.
    fn file(&self, name: &str) -> Result<PathBuf> {
        if !is_hash(name) {
            return Err(ErrorKind::NotFound.into());
        }
        let dir = self.dir.as_ref().ok_or_else(|| Error::other("no data directory"))?;
        Ok(dir.join(name))
    }

    pub fn list(&self) -> Vec<String> {
        let entries = self.dir.as_ref().and_then(|dir| std::fs::read_dir(dir).ok());
        let mut names: Vec<String> =
            entries.into_iter().flatten().flatten().filter_map(|entry| entry.file_name().into_string().ok()).filter(|name| is_hash(name)).collect();
        names.sort();
        names
    }

    pub fn read(&self, name: &str) -> Result<Vec<u8>> {
        std::fs::read(self.file(name)?)
    }

    pub fn write(&self, name: &str, bytes: &[u8]) -> Result<()> {
        let path = self.file(name)?;
        std::fs::create_dir_all(path.parent().unwrap_or(&path))?;
        // A file under its own name is always whole.
        let next = path.with_extension("tmp");
        std::fs::write(&next, bytes).and_then(|()| std::fs::rename(&next, &path)).inspect_err(|_| {
            let _ = std::fs::remove_file(&next);
        })
    }

    pub fn remove(&self, name: &str) -> Result<()> {
        std::fs::remove_file(self.file(name)?)
    }
}

fn is_hash(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_files_under_their_hash_and_nothing_else() {
        let data = std::env::temp_dir().join(format!("bosun-voice-models-{}", uuid::Uuid::new_v4().simple()));
        let models = VoiceModels::new(Some(&data));
        let name = "0f".repeat(32);
        assert!(models.list().is_empty());
        assert_eq!(models.read(&name).unwrap_err().kind(), ErrorKind::NotFound);

        models.write(&name, b"model").unwrap();
        std::fs::write(data.join(DIR).join("notes.txt"), b"x").unwrap();
        assert_eq!(VoiceModels::new(Some(&data)).list(), [name.clone()]);
        assert_eq!(models.read(&name).unwrap(), b"model");

        for other in ["../page-storage.json", "notes.txt", "", &"0F".repeat(32), &format!("{name}/..")] {
            assert_eq!(models.write(other, b"x").unwrap_err().kind(), ErrorKind::NotFound, "{other}");
        }
        models.remove(&name).unwrap();
        assert!(models.list().is_empty());
        assert!(VoiceModels::new(None).write(&name, b"x").is_err());
        std::fs::remove_dir_all(data).unwrap();
    }
}
