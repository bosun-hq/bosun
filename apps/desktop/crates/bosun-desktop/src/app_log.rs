//! The app's own log, a file in its data directory. An app that is opened by a click has no other place to say why
//! something failed.

use std::fs::{File, OpenOptions, create_dir_all, metadata, rename};
use std::io;
use std::path::Path;
use std::sync::Mutex;

use tracing_subscriber::filter::{LevelFilter, Targets};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

/// The file starts again beyond this size. The one before it is kept.
const MAX_BYTES: u64 = 2 * 1024 * 1024;

fn open(data_dir: &Path) -> io::Result<File> {
    let dir = data_dir.join("logs");
    create_dir_all(&dir)?;
    let path = dir.join("app.log");
    if metadata(&path).is_ok_and(|file| file.len() > MAX_BYTES) {
        rename(&path, dir.join("app.old.log"))?;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

fn layer<S>(file: File) -> impl tracing_subscriber::Layer<S>
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    use tracing_subscriber::Layer;
    // Libraries write to the log too, and some would name addresses and headers at the lower levels.
    let ours = ["bosun_desktop", "bosun_client_core", "bosun_protocol"].map(|name| (name, LevelFilter::INFO));
    tracing_subscriber::fmt::layer()
        .with_ansi(false)
        .with_writer(Mutex::new(file))
        .with_filter(Targets::new().with_targets(ours).with_default(LevelFilter::ERROR))
}

pub fn start(data_dir: &Path) {
    match open(data_dir) {
        Ok(file) => {
            let _ = tracing_subscriber::registry().with(layer(file)).try_init();
            tracing::info!(version = env!("CARGO_PKG_VERSION"), "Bosun started");
        }
        Err(err) => eprintln!("Bosun Desktop writes no log: {err}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warnings_are_kept_in_a_file_that_does_not_grow_forever() {
        let dir = tempfile::tempdir().unwrap();
        let log = |text: &str| {
            let subscriber = tracing_subscriber::registry().with(layer(open(dir.path()).unwrap()));
            tracing::subscriber::with_default(subscriber, || tracing::warn!("{text}"));
        };
        let read = |name: &str| std::fs::read_to_string(dir.path().join("logs").join(name)).unwrap();
        log("the daemon did not start");
        log("once more");
        assert!(read("app.log").contains("the daemon did not start") && read("app.log").contains("once more"));
        std::fs::write(dir.path().join("logs/app.log"), vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        log("a new file");
        assert!(read("app.log").contains("a new file") && !read("app.log").contains("xx"));
        assert!(read("app.old.log").starts_with("xx"));
    }
}
