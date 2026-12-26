//! The background service of a Mac app outlives the app. When the person deletes the app, the service goes too.

use std::path::{Component, Path};
use std::time::Duration;

const CHECK: Duration = Duration::from_secs(30);
/// An update replaces the app, and copying the new one takes a moment.
const CHECKS: u32 = 6;

fn is_in_app(program: &Path) -> bool {
    program.components().any(|part| matches!(part, Component::Normal(name) if Path::new(name).extension().is_some_and(|e| e == "app")))
}

/// Returns once the app that `program` belongs to is gone. Never returns for any other program.
pub async fn wait(program: &Path) {
    wait_checking(program, CHECK).await
}

async fn wait_checking(program: &Path, every: Duration) {
    if !is_in_app(program) {
        return std::future::pending().await;
    }
    let mut missing = 0;
    while missing < CHECKS {
        tokio::time::sleep(every).await;
        let gone = std::fs::symlink_metadata(program).is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound);
        missing = if gone { missing + 1 } else { 0 };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_a_deleted_app_ends_the_wait() {
        let dir = tempfile::tempdir().unwrap();
        let every = Duration::from_millis(5);
        let ends = |program: std::path::PathBuf| async move {
            tokio::time::timeout(Duration::from_millis(400), wait_checking(&program, every)).await.is_ok()
        };
        let app = dir.path().join("Bosun.app/Contents/Helpers");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(app.join("bosun"), "").unwrap();
        assert!(!ends(app.join("bosun")).await);
        assert!(!ends(dir.path().join("bosun")).await);
        std::fs::remove_dir_all(dir.path().join("Bosun.app")).unwrap();
        assert!(ends(app.join("bosun")).await);
    }
}
