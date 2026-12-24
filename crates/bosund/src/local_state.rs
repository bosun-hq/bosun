//! `bosun local-state`: check the daemon's SQLite stores, and copy them out after a crash.
//!
//! The TypeScript daemon's version fences and `repair` have no counterpart: each store here
//! creates its own tables and carries no version that an older build must refuse.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};

use crate::config::BosunPaths;

const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];

fn stores(paths: &BosunPaths) -> [PathBuf; 6] {
    [
        paths.eventlog_db.clone(),
        paths.queue_db.clone(),
        paths.usage_db.clone(),
        paths.tasks_db.clone(),
        paths.automation_db.clone(),
        paths.home.join("local-relay.db"),
    ]
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

pub struct StoreCheck {
    pub file: PathBuf,
    /// What SQLite reports, or `None` when the store is sound.
    pub damage: Option<String>,
}

fn integrity(db: &Connection) -> Option<String> {
    match db.query_row("PRAGMA integrity_check(1)", [], |row| row.get::<_, String>(0)) {
        Ok(text) if text == "ok" => None,
        Ok(text) => Some(text),
        Err(err) => Some(err.to_string()),
    }
}

/// Checks every existing store without changing it. A running daemon is fine.
pub fn check(paths: &BosunPaths) -> Vec<StoreCheck> {
    stores(paths)
        .into_iter()
        .filter(|file| file.exists())
        .map(|file| {
            let damage = match Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_ONLY) {
                Ok(db) => integrity(&db),
                Err(err) => Some(err.to_string()),
            };
            StoreCheck { file, damage }
        })
        .collect()
}

type Stamp = Option<(u64, std::time::SystemTime)>;

fn stamps(file: &Path) -> Vec<Stamp> {
    std::iter::once(file.to_path_buf())
        .chain(SIDECARS.iter().map(|suffix| sidecar(file, suffix)))
        .map(|path| {
            let meta = fs::metadata(path).ok()?;
            Some((meta.len(), meta.modified().ok()?))
        })
        .collect()
}

/// Copies each store with its journal into the new directory `into`, and lets SQLite apply the journal
/// there. The originals are not touched. The caller holds the daemon's lock.
pub fn recover(paths: &BosunPaths, into: &Path) -> Result<Vec<StoreCheck>, String> {
    let sources: Vec<PathBuf> = stores(paths).into_iter().filter(|file| file.exists()).collect();
    if sources.is_empty() {
        return Err("no local state to recover".into());
    }
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(into).map_err(|err| format!("{}: {err}", into.display()))?;
    let copied = sources.iter().map(|source| recover_one(source, into)).collect::<Result<Vec<_>, _>>();
    if copied.is_err() {
        let _ = fs::remove_dir_all(into);
    }
    copied
}

fn recover_one(source: &Path, into: &Path) -> Result<StoreCheck, String> {
    let copy = into.join(source.file_name().unwrap_or_default());
    let failed = |err: io::Error| format!("{}: {err}", source.display());
    let before = stamps(source);
    copy_private(source, &copy).map_err(failed)?;
    // SQLite rebuilds the -shm index from the journal.
    for suffix in ["-wal", "-journal"] {
        let journal = sidecar(source, suffix);
        if journal.exists() {
            copy_private(&journal, &sidecar(&copy, suffix)).map_err(failed)?;
        }
    }
    if stamps(source) != before {
        return Err(format!("{} changed during recovery; stop the service and retry", source.display()));
    }
    let damage = match Connection::open(&copy) {
        Ok(db) => integrity(&db).or_else(|| {
            db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get::<_, i64>(0))
                .map_or_else(|err| Some(err.to_string()), |busy| (busy != 0).then(|| "busy".to_owned()))
        }),
        Err(err) => Some(err.to_string()),
    };
    if damage.is_some() {
        let _ = fs::remove_file(&copy);
        for suffix in SIDECARS {
            let _ = fs::remove_file(sidecar(&copy, suffix));
        }
    }
    Ok(StoreCheck { file: copy, damage })
}

fn copy_private(from: &Path, to: &Path) -> io::Result<()> {
    let mut options = fs::File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    io::copy(&mut fs::File::open(from)?, &mut options.open(to)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovers_committed_rows_from_the_journal_and_names_a_damaged_store() {
        let dir = tempfile::tempdir().unwrap();
        let live = BosunPaths::new(dir.path().join("live"));
        live.ensure_dirs().unwrap();
        let db = Connection::open(&live.tasks_db).unwrap();
        db.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES ('kept');").unwrap();
        // What a crash leaves behind: the rows are still only in the -wal file.
        let crashed = BosunPaths::new(dir.path().join("crashed"));
        crashed.ensure_dirs().unwrap();
        fs::copy(&live.tasks_db, &crashed.tasks_db).unwrap();
        fs::copy(sidecar(&live.tasks_db, "-wal"), sidecar(&crashed.tasks_db, "-wal")).unwrap();
        fs::write(&crashed.queue_db, "this is not a database, only text long enough to be read").unwrap();

        let into = dir.path().join("out");
        let result = recover(&crashed, &into).unwrap();
        assert_eq!(result.len(), 2);
        assert!(result[0].damage.is_some());
        assert!(!into.join("queue.sqlite").exists());
        assert!(result[1].damage.is_none());
        let copy = Connection::open(into.join("tasks.sqlite")).unwrap();
        assert_eq!(copy.query_row("SELECT v FROM t", [], |r| r.get::<_, String>(0)).unwrap(), "kept");
        assert!(recover(&crashed, &into).is_err());
        assert!(into.join("tasks.sqlite").exists());

        let checked = check(&crashed);
        assert!(checked[0].damage.is_some() && checked[1].damage.is_none());
    }
}
