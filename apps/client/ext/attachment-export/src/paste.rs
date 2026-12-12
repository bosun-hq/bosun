use nsh_core::prelude::JsObject;
use std::{
    fs::OpenOptions,
    io::{self, Read},
    path::{Path, PathBuf},
};
use url::Url;

#[derive(JsObject)]
pub struct PastedFile {
    pub bytes: Vec<u8>,
    pub mime: String,
    pub size: f64,
}

pub fn clipboard_path(uri: &str, clipboard: &[String]) -> Option<PathBuf> {
    if !clipboard.iter().any(|entry| entry == uri) {
        return None;
    }
    let url = Url::parse(uri).ok()?;
    if url.scheme() != "file"
        || url.host().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path = url.to_file_path().ok()?;
    (path.is_absolute() && path.file_name().is_some()).then_some(path)
}

pub fn read(path: &Path) -> io::Result<PastedFile> {
    // Match attachment-storage.ts. Do not allocate a file's reported size or
    // follow a substituted link. Bound the read even if the file grows.
    const MAX_FILE: u64 = 50_000_000;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut bytes = Vec::new();
    let size = if meta.len() > MAX_FILE {
        meta.len()
    } else {
        file.take(MAX_FILE + 1).read_to_end(&mut bytes)? as u64
    };
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let mime = nsh_core::picker::mime_for_file(name, &bytes).to_owned();
    if size > MAX_FILE || (mime.starts_with("image/") && size > 10_000_000) {
        bytes = vec![];
    }
    Ok(PastedFile {
        bytes,
        mime,
        size: size as f64,
    })
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;

    #[test]
    fn only_an_exact_clipboard_file_url_is_a_grant() {
        let uri = "file:///tmp/a%20b.txt";
        assert_eq!(
            clipboard_path(uri, &[uri.into()]).unwrap(),
            Path::new("/tmp/a b.txt")
        );
        assert!(clipboard_path(uri, &[]).is_none());
        for other in [
            "https://example.org/x",
            "file://example.org/x",
            "file:///tmp/x#fragment",
        ] {
            assert!(clipboard_path(other, &[other.into()]).is_none());
        }
    }

    #[test]
    fn reads_regular_files_and_rejects_links_directories_and_oversized_payloads() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("example.txt");
        std::fs::write(&file, "hello").unwrap();
        assert_eq!(read(&file).unwrap().bytes, b"hello");
        assert!(read(dir.path()).is_err());
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(read(&link).is_err());
        std::fs::File::create(&file)
            .unwrap()
            .set_len(50_000_001)
            .unwrap();
        let oversized = read(&file).unwrap();
        assert_eq!(oversized.size, 50_000_001.);
        assert!(oversized.bytes.is_empty());
    }
}
