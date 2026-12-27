//! Refuses a `BOSUN_HOME` that another user could read or swap, before any key or store is opened
//! (`apps/bosund/src/config.ts`). It names what is wrong and leaves the repair to the person.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io::{self, ErrorKind};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

use crate::config::BosunPaths;

const DIRECTORY: &str = "use a real directory owned by the bosun user with mode 0700 under trusted parents";

fn refused(entry: &str, repair: &str) -> io::Error {
    io::Error::other(format!("unsafe BOSUN_HOME {entry}: {repair}"))
}

fn lstat(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn parts(path: &Path) -> impl DoubleEndedIterator<Item = OsString> + '_ {
    path.components()
        .filter(|part| matches!(part, Component::Normal(_) | Component::ParentDir))
        .map(|part| part.as_os_str().to_owned())
}

/// Follows links above the directory, which must be stable, but never one in its place. `false`: absent.
fn directory(path: &Path, entry: &str, uid: u32, create: bool) -> io::Result<bool> {
    let mut rest: VecDeque<OsString> = parts(path).collect();
    let mut current = PathBuf::from("/");
    let mut links = 0;
    if rest.is_empty() {
        return Err(refused(entry, DIRECTORY));
    }
    while let Some(part) = rest.pop_front() {
        if part == ".." {
            current.pop();
            continue;
        }
        let candidate = current.join(&part);
        let meta = match lstat(&candidate)? {
            Some(meta) => meta,
            None if !create => return Ok(false),
            None => {
                match DirBuilder::new().mode(0o700).create(&candidate) {
                    Err(err) if err.kind() != ErrorKind::AlreadyExists => return Err(err),
                    _ => fs::symlink_metadata(&candidate)?,
                }
            }
        };
        if meta.uid() != 0 && meta.uid() != uid {
            return Err(refused(entry, DIRECTORY));
        }
        let ancestor = !rest.is_empty();
        if ancestor && meta.is_symlink() && links < 40 {
            links += 1;
            let target = fs::read_link(&candidate)?;
            if target.is_absolute() {
                current = PathBuf::from("/");
            }
            for part in parts(&target).rev() {
                rest.push_front(part);
            }
            continue;
        }
        let safe = meta.is_dir()
            && if ancestor {
                // Others can't swap entries of a sticky directory such as /tmp.
                meta.mode() & 0o022 == 0 || meta.mode() & 0o1000 != 0
            } else {
                meta.uid() == uid && meta.mode() & 0o777 == 0o700
            };
        if !safe {
            return Err(refused(entry, DIRECTORY));
        }
        current = candidate;
    }
    Ok(true)
}

fn own_file(meta: &Metadata, entry: &str, uid: u32) -> io::Result<()> {
    // None are left when a closing SQLite connection removes its journal meanwhile.
    if !meta.is_file() || meta.uid() != uid || meta.nlink() > 1 {
        return Err(refused(entry, "use a regular file owned by the bosun user without other hard links"));
    }
    Ok(())
}

fn state_file(path: &Path, entry: &str, uid: u32) -> io::Result<Option<Metadata>> {
    let Some(meta) = lstat(path)? else { return Ok(None) };
    own_file(&meta, entry, uid)?;
    if meta.mode() & 0o022 != 0 {
        return Err(refused(entry, "remove group and other write permissions"));
    }
    Ok(Some(meta))
}

/// Narrows the checked file itself, not whatever its name points to by now.
fn narrow(path: &Path, entry: &str, uid: u32, checked: &Metadata) -> io::Result<()> {
    if checked.mode() & 0o077 == 0 {
        return Ok(());
    }
    let open = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path);
    let file: File = match open {
        Ok(file) => file,
        // A closing SQLite connection removes its journal.
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(refused(entry, "ensure it is a readable, owner-only regular file")),
    };
    let meta = file.metadata()?;
    own_file(&meta, entry, uid)?;
    if (meta.dev(), meta.ino()) != (checked.dev(), checked.ino()) {
        return Err(refused(entry, "stop concurrent state changes and retry"));
    }
    file.set_permissions(fs::Permissions::from_mode(meta.mode() & 0o700))
        .map_err(|_| refused(entry, "set owner-only permissions and retry"))
}

fn relative<'a>(paths: &BosunPaths, path: &'a Path) -> std::borrow::Cow<'a, str> {
    path.strip_prefix(&paths.home).unwrap_or(path).to_string_lossy()
}

/// `prepare` also creates the directories and makes the stores private, as a start of the daemon needs.
pub fn check_home(paths: &BosunPaths, prepare: bool) -> io::Result<()> {
    // SAFETY: `geteuid` has no preconditions.
    let uid = unsafe { libc::geteuid() };
    if !directory(&paths.home, "directory", uid, prepare)? {
        return Ok(());
    }
    directory(&paths.logs_dir, "logs", uid, prepare)?;
    for file in [&paths.config, &paths.identity, &paths.legacy_machine_key, &paths.pid_file, &paths.daemon_log] {
        state_file(file, &relative(paths, file), uid)?;
    }
    for secret in ["relay-token", "github-token"] {
        state_file(&paths.home.join(secret), secret, uid)?;
    }
    let mut open = Vec::new();
    for store in [
        &paths.eventlog_db,
        &paths.queue_db,
        &paths.usage_db,
        &paths.tasks_db,
        &paths.automation_db,
        &paths.commands_db,
    ] {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let mut file = store.clone().into_os_string();
            file.push(suffix);
            let file = PathBuf::from(file);
            // Earlier versions left the mode of a store to the umask, so a wide one is narrowed, not refused.
            match lstat(&file)? {
                Some(meta) => {
                    own_file(&meta, &relative(paths, &file), uid)?;
                    open.push((file, meta));
                }
                None if prepare && suffix.is_empty() => {
                    match OpenOptions::new().write(true).create_new(true).mode(0o600).open(&file) {
                        Err(err) if err.kind() != ErrorKind::AlreadyExists => return Err(err),
                        _ => {}
                    }
                }
                None => {}
            }
        }
    }
    if prepare {
        for (file, meta) in &open {
            narrow(file, &relative(paths, file), uid, meta)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().mode() & 0o777
    }

    fn chmod(path: &Path, mode: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    fn private_dir(path: &Path) {
        DirBuilder::new().mode(0o700).create(path).unwrap();
    }

    #[test]
    fn a_file_removed_meanwhile_is_not_refused_but_a_second_link_is() {
        let dir = tempfile::tempdir().unwrap();
        let (path, other) = (dir.path().join("journal"), dir.path().join("other"));
        let file = File::create(&path).unwrap();
        let uid = file.metadata().unwrap().uid();
        fs::hard_link(&path, &other).unwrap();
        assert!(own_file(&file.metadata().unwrap(), "journal", uid).is_err());
        fs::remove_file(&other).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(file.metadata().unwrap().nlink(), 0);
        assert!(own_file(&file.metadata().unwrap(), "journal", uid).is_ok());
    }

    fn refusal(paths: &BosunPaths) -> String {
        check_home(paths, true).unwrap_err().to_string()
    }

    #[test]
    fn a_new_home_and_its_stores_are_owner_only() {
        let root = tempfile::tempdir().unwrap();
        let paths = BosunPaths::new(root.path().join("custom/state"));
        check_home(&paths, false).unwrap();
        assert!(!paths.home.exists());
        check_home(&paths, true).unwrap();
        let log = rusqlite::Connection::open(&paths.eventlog_db).unwrap();
        log.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);").unwrap();
        for path in [&paths.home, &paths.logs_dir] {
            assert_eq!(mode(path), 0o700);
        }
        let files = ["eventlog.sqlite", "eventlog.sqlite-wal", "eventlog.sqlite-shm"].map(|f| paths.home.join(f));
        for file in &files {
            assert_eq!(mode(file), 0o600);
            chmod(file, 0o664);
        }
        // What an earlier version left open is closed, with its content.
        check_home(&paths, false).unwrap();
        assert_eq!(mode(&files[0]), 0o664);
        check_home(&paths, true).unwrap();
        assert!(files.iter().all(|file| mode(file) == 0o600));
        assert_eq!(log.query_row("SELECT x FROM t", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    }

    #[test]
    fn links_above_the_home_work_and_links_in_its_place_are_refused() {
        let root = tempfile::tempdir().unwrap();
        let owner = root.path().join("owner");
        private_dir(&owner);
        let alias = root.path().join("alias");
        symlink("owner", &alias).unwrap();
        check_home(&BosunPaths::new(alias.join("state")), true).unwrap();
        assert_eq!(mode(&owner.join("state")), 0o700);
        assert_eq!(refusal(&BosunPaths::new(&alias)), format!("unsafe BOSUN_HOME directory: {DIRECTORY}"));

        let paths = BosunPaths::new(root.path().join("private"));
        private_dir(&paths.home);
        symlink(&owner, &paths.logs_dir).unwrap();
        assert!(refusal(&paths).starts_with("unsafe BOSUN_HOME logs: "));
        assert!(!paths.eventlog_db.exists());
    }

    #[test]
    fn an_open_home_and_a_writable_parent_are_refused() {
        let root = tempfile::tempdir().unwrap();
        let paths = BosunPaths::new(root.path().join("open"));
        private_dir(&paths.home);
        chmod(&paths.home, 0o755);
        assert!(refusal(&paths).starts_with("unsafe BOSUN_HOME directory: "));
        assert_eq!(mode(&paths.home), 0o755);

        let writable = root.path().join("writable");
        private_dir(&writable);
        chmod(&writable, 0o777);
        symlink(&writable, root.path().join("alias")).unwrap();
        let paths = BosunPaths::new(root.path().join("alias/state"));
        assert!(refusal(&paths).starts_with("unsafe BOSUN_HOME directory: "));
        assert!(!writable.join("state").exists());
    }

    #[test]
    fn a_state_file_that_is_a_link_or_writable_by_others_is_refused_untouched() {
        let root = tempfile::tempdir().unwrap();
        let outside = root.path().join("outside");
        fs::write(&outside, "outside").unwrap();
        chmod(&outside, 0o644);
        let cases: [(&str, &dyn Fn(&Path)); 5] = [
            ("eventlog.sqlite", &|path| symlink(&outside, path).unwrap()),
            ("queue.sqlite-wal", &|path| fs::hard_link(&outside, path).unwrap()),
            ("tasks.sqlite-shm", &|path| private_dir(path)),
            ("identity", &|path| symlink(&outside, path).unwrap()),
            ("config.json", &|path| {
                fs::write(path, "{}").unwrap();
                chmod(path, 0o666);
            }),
        ];
        for (at, (name, prepare)) in cases.iter().enumerate() {
            let paths = BosunPaths::new(root.path().join(format!("case{at}")));
            private_dir(&paths.home);
            prepare(&paths.home.join(name));
            assert!(refusal(&paths).starts_with(&format!("unsafe BOSUN_HOME {name}: ")), "{name}");
        }
        assert_eq!(fs::read_to_string(&outside).unwrap(), "outside");
        assert_eq!(mode(&outside), 0o644);
    }

    #[test]
    fn a_file_of_another_user_is_refused() {
        if unsafe { libc::geteuid() } != 0 {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let paths = BosunPaths::new(root.path().join("state"));
        private_dir(&paths.home);
        fs::write(&paths.eventlog_db, "foreign").unwrap();
        std::os::unix::fs::chown(&paths.eventlog_db, Some(65534), Some(65534)).unwrap();
        assert!(refusal(&paths).starts_with("unsafe BOSUN_HOME eventlog.sqlite: "));
        assert_eq!(fs::read_to_string(&paths.eventlog_db).unwrap(), "foreign");
    }
}
