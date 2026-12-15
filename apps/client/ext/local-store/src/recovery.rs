use std::{
    env,
    ffi::CString,
    fs,
    io::{self, Read},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use bosun_credentials::Error;
use serde::{Deserialize, Serialize};

use crate::connection::{
    OpenError, Session, data_directory, lock_file, lock_store, revalidate_unreadable,
};

const BACKUP_FAILED: &str = "STORE_RECOVERY_BACKUP_FAILED";
const CREDENTIALS_FAILED: &str = "STORE_RECOVERY_CREDENTIALS";
const TEST_DIR: &str = "BOSUN_LOCAL_STORE_TEST_DIR";
const SQLITE_FILES: [&str; 4] = [
    "client.sqlite",
    "client.sqlite-journal",
    "client.sqlite-wal",
    "client.sqlite-shm",
];

/// The lock lives beside the store so its identity is unchanged by a backup rename.
pub(crate) struct Scope {
    directory: PathBuf,
    marker: PathBuf,
    backup_prefix: String,
    _lock: fs::File,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct DirectoryIdentity {
    volume: u64,
    inode: u64,
}

#[derive(Deserialize, Eq, PartialEq, Serialize)]
struct StoreFileIdentity {
    volume: u64,
    inode: u64,
    size: u64,
    changed: (i64, i64),
}

#[derive(Deserialize, Serialize)]
struct Pending {
    backup: String,
    original: Option<DirectoryIdentity>,
    store_files: Vec<Option<StoreFileIdentity>>,
}

impl Scope {
    pub(crate) fn lock(directory: &Path) -> Result<Self, OpenError> {
        let parent = directory.parent().ok_or(BACKUP_FAILED)?;
        let name = directory
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(BACKUP_FAILED)?;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|_| BACKUP_FAILED)?;
        Ok(Self {
            directory: directory.into(),
            marker: parent.join(format!(".{name}.recovery-pending")),
            backup_prefix: format!("{name}.backup-"),
            _lock: lock_file(&parent.join(format!(".{name}.store.lock")))?,
        })
    }

    pub(crate) fn check_pending(&self) -> Result<(), OpenError> {
        match fs::symlink_metadata(&self.marker) {
            Ok(_) => Err(OpenError::RecoveryPending),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(BACKUP_FAILED.into()),
        }
    }

    fn read_pending(&self) -> Result<Option<Pending>, OpenError> {
        let mut options = fs::OpenOptions::new();
        let file = match options
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.marker)
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(BACKUP_FAILED.into()),
        };
        let metadata = file.metadata().map_err(|_| BACKUP_FAILED)?;
        if !metadata.is_file()
            || metadata.nlink() != 1
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
            || metadata.len() > 4096
        {
            return Err(BACKUP_FAILED.into());
        }
        let pending: Pending =
            serde_json::from_reader(file.take(4096)).map_err(|_| BACKUP_FAILED)?;
        let suffix = pending
            .backup
            .strip_prefix(&self.backup_prefix)
            .ok_or(BACKUP_FAILED)?;
        let (time, nonce) = suffix.split_once('-').ok_or(BACKUP_FAILED)?;
        if time.is_empty()
            || !time.bytes().all(|byte| byte.is_ascii_digit())
            || nonce.len() != 16
            || !nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(BACKUP_FAILED.into());
        }
        Ok(Some(pending))
    }

    fn start_pending(&self, original: Option<DirectoryIdentity>) -> Result<Pending, OpenError> {
        let parent = self.directory.parent().ok_or(BACKUP_FAILED)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| BACKUP_FAILED)?;
        let mut random = [0; 8];
        getrandom::fill(&mut random).map_err(|_| BACKUP_FAILED)?;
        let nonce = u64::from_ne_bytes(random);
        let pending = Pending {
            backup: format!("{}{}-{nonce:016x}", self.backup_prefix, now.as_millis()),
            original,
            store_files: store_files(&self.directory)?,
        };
        let staging = parent.join(format!(".{}.pending", pending.backup));
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&staging)
            .map_err(|_| BACKUP_FAILED)?;
        let result = (|| {
            serde_json::to_writer(&mut file, &pending).map_err(|_| BACKUP_FAILED)?;
            file.sync_all().map_err(|_| BACKUP_FAILED)?;
            rename_without_overwrite(&staging, &self.marker)?;
            sync_directory(parent)
        })();
        if result.is_err() {
            let _ = fs::remove_file(staging);
        }
        result?;
        Ok(pending)
    }

    fn reset(
        &self,
        existing_lock: Option<fs::File>,
        preflight: impl FnOnce() -> Result<(), Error>,
        revalidate: impl FnOnce(&Path) -> Result<(), OpenError>,
        delete_credentials: impl FnOnce() -> Result<(), Error>,
    ) -> Result<(), OpenError> {
        let parent = self.directory.parent().ok_or(BACKUP_FAILED)?;
        let source = directory_identity(&self.directory)?;
        // Fence a previously installed binary that has the lock inside the store.
        let had_session = existing_lock.is_some();
        let _legacy_lock = match existing_lock {
            None if source.is_some() => Some(lock_store(&self.directory)?),
            lock => lock,
        };
        preflight().map_err(credential_error)?;
        let pending = match self.read_pending()? {
            Some(pending) => pending,
            None => {
                if !had_session {
                    revalidate(&self.directory)?;
                }
                self.start_pending(source)?
            }
        };
        let mut detached = false;
        if let Some(original) = pending.original {
            let backup = parent.join(&pending.backup);
            match directory_identity(&backup)? {
                Some(identity) if identity == original => {}
                None if source == Some(original) => {
                    // A pre-recovery build can replace SQLite files without replacing
                    // the directory. A pending move does not authorize that new data.
                    if store_files(&self.directory)? != pending.store_files {
                        fs::remove_file(&self.marker).map_err(|_| BACKUP_FAILED)?;
                        sync_directory(parent)?;
                        return Err("STORE_RESET_NOT_ALLOWED".into());
                    }
                    rename_without_overwrite(&self.directory, &backup)?;
                    if directory_identity(&backup)? != Some(original) {
                        return Err(BACKUP_FAILED.into());
                    }
                    detached = true;
                }
                _ => return Err(BACKUP_FAILED.into()),
            }
        }
        // The original inner lock moved with the backup. Fence older builds
        // opening the canonical path before deleting any credentials.
        let _current_lock = if detached || source.is_none() {
            match fs::DirBuilder::new().mode(0o700).create(&self.directory) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(_) => return Err(BACKUP_FAILED.into()),
            }
            directory_identity(&self.directory)?.ok_or(BACKUP_FAILED)?;
            Some(lock_store(&self.directory)?)
        } else {
            None
        };
        // An older build may have recreated a database after an interrupted
        // recovery. Keep that data and its credentials too.
        for name in SQLITE_FILES {
            match fs::symlink_metadata(self.directory.join(name)) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                _ => return Err(BACKUP_FAILED.into()),
            }
        }
        // The backup rename must reach disk before anything is deleted.
        sync_directory(parent)?;
        delete_credentials().map_err(credential_error)?;
        fs::remove_file(&self.marker).map_err(|_| BACKUP_FAILED)?;
        sync_directory(parent)
    }
}

fn store_files(directory: &Path) -> Result<Vec<Option<StoreFileIdentity>>, OpenError> {
    SQLITE_FILES
        .iter()
        .map(|name| match fs::symlink_metadata(directory.join(name)) {
            Ok(metadata) if metadata.is_file() => Ok(Some(StoreFileIdentity {
                volume: metadata.dev(),
                inode: metadata.ino(),
                size: metadata.len(),
                changed: (metadata.ctime(), metadata.ctime_nsec()),
            })),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            _ => Err(BACKUP_FAILED.into()),
        })
        .collect()
}

fn directory_identity(path: &Path) -> Result<Option<DirectoryIdentity>, OpenError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && metadata.uid() == unsafe { libc::geteuid() } => {
            Ok(Some(DirectoryIdentity {
                volume: metadata.dev(),
                inode: metadata.ino(),
            }))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(BACKUP_FAILED.into()),
    }
}

fn rename_without_overwrite(source: &Path, destination: &Path) -> Result<(), OpenError> {
    let source = CString::new(source.as_os_str().as_bytes()).map_err(|_| BACKUP_FAILED)?;
    let destination =
        CString::new(destination.as_os_str().as_bytes()).map_err(|_| BACKUP_FAILED)?;
    // Both names are in the same Application Support directory.
    let result =
        unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL) };
    if result == 0 {
        Ok(())
    } else {
        Err(BACKUP_FAILED.into())
    }
}

fn sync_directory(directory: &Path) -> Result<(), OpenError> {
    fs::File::open(directory)
        .and_then(|file| file.sync_all())
        .map_err(|_| BACKUP_FAILED.into())
}

fn credential_error(error: Error) -> OpenError {
    match error {
        Error::Locked | Error::UnlockCancelled => error.into(),
        Error::OtherKeychain => "STORE_RECOVERY_OTHER_KEYCHAIN".into(),
        _ => CREDENTIALS_FAILED.into(),
    }
}

pub(crate) fn reset_default(session: Option<Session>) -> Result<(), OpenError> {
    if option_env!("BOSUN_LOCAL_STORE_TEST_DIR").is_some() || env::var_os(TEST_DIR).is_some() {
        return Err("STORE_RESET_NOT_ALLOWED".into());
    }
    let (scope, inner_lock) = match session {
        Some(Session {
            db,
            _lock,
            recovery_scope: Some(scope),
        }) => {
            drop(db);
            (scope, Some(_lock))
        }
        Some(_) => return Err("STORE_RESET_NOT_ALLOWED".into()),
        None => (Scope::lock(&data_directory()?)?, None),
    };
    scope.reset(
        inner_lock,
        bosun_credentials::macos_credentials_ready_for_reset,
        revalidate_unreadable,
        bosun_credentials::reset_macos_credentials,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::Store;

    #[test]
    fn backs_up_all_files_before_purging_and_keeps_the_scope_locked() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("client");
        fs::create_dir(&directory).unwrap();
        let files = [
            "client.sqlite",
            "client.sqlite-wal",
            "client.sqlite-shm",
            "storage.json",
            "nested/cache",
        ];
        fs::create_dir(directory.join("nested")).unwrap();
        for name in files {
            fs::write(directory.join(name), name).unwrap();
        }

        let scope = Scope::lock(&directory).unwrap();
        let original = directory_identity(&directory).unwrap();
        scope
            .reset(
                None,
                || Ok(()),
                |_| Ok(()),
                || {
                    assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
                    assert!(matches!(lock_store(&directory), Err(OpenError::Busy)));
                    assert!(matches!(Scope::lock(&directory), Err(OpenError::Busy)));
                    assert!(matches!(
                        scope.check_pending(),
                        Err(OpenError::RecoveryPending)
                    ));
                    let pending = scope.read_pending().unwrap().unwrap();
                    let backup = root.path().join(pending.backup);
                    assert_eq!(directory_identity(&backup).unwrap(), original);
                    for name in files {
                        assert_eq!(fs::read(backup.join(name)).unwrap(), name.as_bytes());
                    }
                    Ok(())
                },
            )
            .unwrap();
        assert!(scope.check_pending().is_ok());
        drop(scope);
        assert!(Scope::lock(&directory).is_ok());
    }

    #[test]
    fn keychain_failure_preserves_backup_and_retry_does_not_move_a_new_directory() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("client");
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("old"), "prior local data").unwrap();
        let scope = Scope::lock(&directory).unwrap();

        let first = scope.reset(None, || Ok(()), |_| Ok(()), || Err(Error::Unreadable));
        assert_eq!(first.unwrap_err().code(), CREDENTIALS_FAILED);
        let backup = root
            .path()
            .join(scope.read_pending().unwrap().unwrap().backup);
        assert_eq!(fs::read(backup.join("old")).unwrap(), b"prior local data");
        assert!(!directory.join("old").exists());
        drop(scope);

        // On restart, NSH can recreate storage.json before the store opens.
        fs::write(directory.join("storage.json"), "new preferences").unwrap();
        let fresh_scope = Scope::lock(&directory).unwrap();
        assert!(matches!(
            fresh_scope.check_pending(),
            Err(OpenError::RecoveryPending)
        ));
        fresh_scope
            .reset(None, || Ok(()), |_| unreachable!(), || Ok(()))
            .unwrap();
        assert_eq!(fs::read(backup.join("old")).unwrap(), b"prior local data");
        assert_eq!(
            fs::read(directory.join("storage.json")).unwrap(),
            b"new preferences"
        );
        assert!(!fresh_scope.marker.exists());
        let backups = fs::read_dir(root.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .as_encoded_bytes()
                    .starts_with(b"client.backup-")
            })
            .count();
        assert_eq!(backups, 1);
    }

    #[test]
    fn retries_a_crash_between_persisting_the_marker_and_moving_data() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("client");
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("local"), "preserve").unwrap();
        let scope = Scope::lock(&directory).unwrap();
        let original = directory_identity(&directory).unwrap();
        let backup = root
            .path()
            .join(scope.start_pending(original).unwrap().backup);
        drop(scope);

        let scope = Scope::lock(&directory).unwrap();
        assert!(matches!(
            scope.check_pending(),
            Err(OpenError::RecoveryPending)
        ));
        scope
            .reset(
                None,
                || Ok(()),
                |_| unreachable!(),
                || {
                    assert_eq!(fs::read(backup.join("local")).unwrap(), b"preserve");
                    Ok(())
                },
            )
            .unwrap();
        assert!(!directory.join("local").exists());
        assert!(!scope.marker.exists());
    }

    #[test]
    fn pending_move_refuses_a_replaced_database_inside_the_original_directory() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("client");
        fs::create_dir(&directory).unwrap();
        let database = directory.join("client.sqlite");
        fs::write(&database, "old").unwrap();
        let scope = Scope::lock(&directory).unwrap();
        let original = directory_identity(&directory).unwrap();
        let pending = scope.start_pending(original).unwrap();
        drop(scope);

        fs::remove_file(&database).unwrap();
        fs::write(&database, "new enrollment").unwrap();
        let scope = Scope::lock(&directory).unwrap();
        assert_eq!(directory_identity(&directory).unwrap(), original);
        let result = scope.reset(None, || Ok(()), |_| unreachable!(), || unreachable!());
        assert_eq!(result.unwrap_err().code(), "STORE_RESET_NOT_ALLOWED");
        assert_eq!(fs::read(&database).unwrap(), b"new enrollment");
        assert!(!root.path().join(pending.backup).exists());
        assert!(scope.check_pending().is_ok());
    }

    #[test]
    fn open_legacy_store_and_locked_keychain_prevent_the_move() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("client");
        fs::create_dir(&directory).unwrap();
        let legacy = lock_store(&directory).unwrap();
        let scope = Scope::lock(&directory).unwrap();
        assert!(matches!(
            scope.reset(
                None,
                || panic!("legacy store is still open"),
                |_| unreachable!(),
                || unreachable!()
            ),
            Err(OpenError::Busy)
        ));
        drop(legacy);

        assert!(matches!(
            scope.reset(
                None,
                || Err(Error::Locked),
                |_| unreachable!(),
                || unreachable!()
            ),
            Err(OpenError::CredentialLocked)
        ));
        assert!(directory.is_dir());
        assert!(scope.check_pending().is_ok());
    }

    #[test]
    fn backup_collision_does_not_move_source_or_purge_keychain() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("client");
        fs::create_dir(&directory).unwrap();
        let scope = Scope::lock(&directory).unwrap();
        let original = directory_identity(&directory).unwrap();
        let pending = scope.start_pending(original).unwrap();
        let backup = root.path().join(pending.backup);
        fs::create_dir(&backup).unwrap();
        fs::write(backup.join("existing"), b"preserve").unwrap();
        assert_eq!(
            scope
                .reset(None, || Ok(()), |_| Ok(()), || unreachable!())
                .unwrap_err()
                .code(),
            BACKUP_FAILED,
        );
        assert_eq!(directory_identity(&directory).unwrap(), original);
        assert_eq!(fs::read(backup.join("existing")).unwrap(), b"preserve");
    }

    #[test]
    fn interrupted_recovery_never_purges_an_older_builds_new_database() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("client");
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("client.sqlite"), "original").unwrap();
        let scope = Scope::lock(&directory).unwrap();
        assert_eq!(
            scope
                .reset(None, || Ok(()), |_| Ok(()), || Err(Error::Unreadable))
                .unwrap_err()
                .code(),
            CREDENTIALS_FAILED,
        );
        drop(scope);

        fs::write(directory.join("client.sqlite"), "legacy replacement").unwrap();
        let scope = Scope::lock(&directory).unwrap();
        assert_eq!(
            scope
                .reset(None, || Ok(()), |_| Ok(()), || unreachable!())
                .unwrap_err()
                .code(),
            BACKUP_FAILED,
        );
        let backup = root
            .path()
            .join(scope.read_pending().unwrap().unwrap().backup);
        assert_eq!(fs::read(backup.join("client.sqlite")).unwrap(), b"original");
        assert_eq!(
            fs::read(directory.join("client.sqlite")).unwrap(),
            b"legacy replacement"
        );
    }

    #[test]
    fn stale_recovery_action_refuses_a_repaired_store_before_writing_the_marker() {
        use crate::connection::verify_recovery_failure;
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().canonicalize().unwrap().join("client ?#");
        let path = directory.join("client.sqlite");
        fs::create_dir(&directory).unwrap();
        let repaired_key = [7; 32];
        drop(crate::connection::open(&path, &repaired_key).unwrap());
        let original = fs::read(&path).unwrap();
        let wrong = || Ok(Some(bosun_credentials::Zeroizing::new(vec![6; 32])));
        assert!(verify_recovery_failure(&directory, wrong).is_ok());
        assert_eq!(fs::read(&path).unwrap(), original);

        let scope = Scope::lock(&directory).unwrap();
        let reset = scope.reset(
            None,
            || Ok(()),
            |path| {
                assert!(matches!(lock_store(path), Err(OpenError::Busy)));
                verify_recovery_failure(path, || {
                    Ok(Some(bosun_credentials::Zeroizing::new(
                        repaired_key.to_vec(),
                    )))
                })
            },
            || unreachable!(),
        );
        assert_eq!(reset.unwrap_err().code(), "STORE_RESET_NOT_ALLOWED");
        assert_eq!(fs::read(&path).unwrap(), original);
        assert!(scope.check_pending().is_ok());
        assert!(fs::read_dir(&directory).unwrap().all(|entry| {
            matches!(
                entry.unwrap().file_name().to_str(),
                Some("client.sqlite" | "initialize.lock")
            )
        }));

        // A rollback journal makes the outcome of an immutable probe ambiguous.
        fs::write(directory.join("client.sqlite-journal"), "preserve").unwrap();
        assert_eq!(
            verify_recovery_failure(&directory, wrong)
                .unwrap_err()
                .code(),
            "STORE_RESET_NOT_ALLOWED"
        );
        fs::remove_file(directory.join("client.sqlite-journal")).unwrap();

        // WAL sidecars are validated via an isolated temporary copy without mutating `directory`:
        // a readable store with the repaired key still refuses reset, while a wrong key allows recovery.
        fs::write(directory.join("client.sqlite-wal"), "preserve").unwrap();
        assert_eq!(
            verify_recovery_failure(&directory, || {
                Ok(Some(bosun_credentials::Zeroizing::new(
                    repaired_key.to_vec(),
                )))
            })
            .unwrap_err()
            .code(),
            "STORE_RESET_NOT_ALLOWED"
        );
        assert!(verify_recovery_failure(&directory, wrong).is_ok());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(
            fs::read(directory.join("client.sqlite-wal")).unwrap(),
            b"preserve"
        );
    }

    #[test]
    fn store_recovery_drains_an_open_session_without_losing_its_locks() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("client");
        fs::create_dir(&directory).unwrap();
        let store = Store::new();
        store
            .access(
                false,
                |_| {
                    let scope = Scope::lock(&directory)?;
                    let inner = lock_store(&directory)?;
                    let db = crate::connection::open(&directory.join("client.sqlite"), &[7; 32])?;
                    Ok(Session {
                        db,
                        _lock: inner,
                        recovery_scope: Some(scope),
                    })
                },
                |_| Ok(()),
            )
            .unwrap();

        store
            .recover(|session| {
                let Session {
                    db,
                    _lock,
                    recovery_scope,
                } = session.unwrap();
                drop(db);
                assert!(matches!(lock_store(&directory), Err(OpenError::Busy)));
                let scope = recovery_scope.unwrap();
                scope.reset(
                    Some(_lock),
                    || Ok(()),
                    |_| unreachable!(),
                    || {
                        assert!(matches!(Scope::lock(&directory), Err(OpenError::Busy)));
                        Ok(())
                    },
                )
            })
            .unwrap();
        assert!(!directory.join("client.sqlite").exists());
        assert!(Scope::lock(&directory).is_ok());
    }
}
