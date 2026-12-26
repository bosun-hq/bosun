//! One copy of Bosun runs per data folder. Another copy that starts asks it to show its window, and ends.

use std::fs;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// A copy that is quitting, or stuck, does not answer.
const ANSWER_TIME: Duration = Duration::from_secs(2);
const SHOWN: u8 = 1;

fn socket(data_dir: &Path) -> PathBuf {
    data_dir.join("show.sock")
}

/// Another copy that waits until this one shows its window.
pub struct Request(UnixStream);

impl Request {
    pub fn shown(mut self) {
        let _ = self.0.write_all(&[SHOWN]);
    }
}

/// True once the copy that runs on this folder has shown its window.
pub fn show(data_dir: &Path) -> bool {
    let Ok(mut stream) = UnixStream::connect(socket(data_dir)) else {
        return false;
    };
    let mut answer = [0];
    stream.set_read_timeout(Some(ANSWER_TIME)).is_ok()
        && stream.read_exact(&mut answer).is_ok()
        && answer[0] == SHOWN
}

/// Receives the requests of other copies. Only the copy that holds the folder may call this.
pub fn listen(data_dir: &Path) -> std::io::Result<async_channel::Receiver<Request>> {
    let path = socket(data_dir);
    // A copy that ended without cleaning up left its own.
    match fs::remove_file(&path) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err),
        _ => {}
    }
    let listener = UnixListener::bind(&path)?;
    let (requests, received) = async_channel::unbounded();
    std::thread::Builder::new().name("other-copies".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            if requests.send_blocking(Request(stream)).is_err() {
                break;
            }
        }
    })?;
    Ok(received)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn another_copy_ends_only_when_the_first_one_shows_its_window() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!show(dir.path()));

        let requests = listen(dir.path()).unwrap();
        std::thread::scope(|scope| {
            let other = scope.spawn(|| show(dir.path()));
            requests.recv_blocking().unwrap().shown();
            assert!(other.join().unwrap());

            let other = scope.spawn(|| show(dir.path()));
            drop(requests.recv_blocking().unwrap());
            assert!(!other.join().unwrap());
        });

        // What the first copy left behind does not stop the next one.
        assert!(listen(dir.path()).is_ok());
    }
}
