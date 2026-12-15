use bosun_credentials::{Credential, Zeroizing};
use rusqlite::{Connection, OpenFlags, ffi};
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

const KEY: Credential<'static> = Credential::Host("sqlcipher-key");

#[derive(Debug)]
pub(crate) enum OpenError {
    CredentialMissing,
    Unreadable,
    CredentialLocked,
    CredentialUnreadable,
    #[cfg(target_os = "macos")]
    RecoveryPending,
    Busy,
    Other(String),
}

impl OpenError {
    pub(crate) fn code(self) -> String {
        match self {
            Self::CredentialMissing => "STORE_CREDENTIAL_MISSING".into(),
            Self::Unreadable => "STORE_UNREADABLE".into(),
            #[cfg(target_os = "linux")]
            Self::CredentialLocked => "LINUX_CREDENTIAL_LOCKED".into(),
            #[cfg(not(target_os = "linux"))]
            Self::CredentialLocked => "STORE_CREDENTIAL_LOCKED".into(),
            Self::CredentialUnreadable => "STORE_CREDENTIAL_UNREADABLE".into(),
            #[cfg(target_os = "macos")]
            Self::RecoveryPending => "STORE_RECOVERY_PENDING".into(),
            Self::Busy => "STORE_BUSY".into(),
            Self::Other(message) => message,
        }
    }
}

impl From<&str> for OpenError {
    fn from(message: &str) -> Self {
        Self::Other(message.into())
    }
}

impl From<bosun_credentials::Error> for OpenError {
    fn from(error: bosun_credentials::Error) -> Self {
        match error {
            bosun_credentials::Error::Locked | bosun_credentials::Error::UnlockCancelled => {
                Self::CredentialLocked
            }
            bosun_credentials::Error::Unreadable => Self::CredentialUnreadable,
            #[cfg(target_os = "linux")]
            error => Self::Other(format!("LINUX_CREDENTIAL_UNAVAILABLE: {error}")),
            #[cfg(not(target_os = "linux"))]
            error => Self::Other(error.to_string()),
        }
    }
}

pub(crate) struct Session {
    pub(crate) db: Connection,
    // Keep recovery from unlinking a file still open in another host.
    pub(crate) _lock: fs::File,
    #[cfg(target_os = "macos")]
    pub(crate) recovery_scope: Option<crate::recovery::Scope>,
}

pub(crate) fn open_default(reset: bool) -> Result<Session, OpenError> {
    // Cargo tracks this compile-time input. An ordinary app build never
    // contains a fixture path, and a launcher cannot redirect its store.
    #[cfg(debug_assertions)]
    if let Some(path) = option_env!("BOSUN_LOCAL_STORE_TEST_DIR").map(PathBuf::from) {
        if !path.is_absolute() {
            return Err("The test store directory must be absolute".into());
        }
        if env::var_os("BOSUN_LOCAL_STORE_TEST_DIR").as_deref() != Some(path.as_os_str()) {
            return Err("The smoke fixture directory must match its build".into());
        }
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("Invalid smoke fixture directory")?;
        let credential = format!("sqlcipher-test-fixture-{name}");
        return open_secured(&path, Credential::Host(&credential), reset);
    }
    if env::var_os("BOSUN_LOCAL_STORE_TEST_DIR").is_some() {
        return Err("The store runner must be rebuilt for the smoke fixture".into());
    }
    let directory = data_directory()?;
    #[cfg(target_os = "macos")]
    {
        use crate::desktop_instance::{hold_launch_lock, hand_off_busy};

        hold_launch_lock(&directory)?;
        let scope = crate::recovery::Scope::lock(&directory).map_err(hand_off_busy)?;
        scope.check_pending()?;
        let mut session = open_secured(&directory, KEY, reset).map_err(hand_off_busy)?;
        session.recovery_scope = Some(scope);
        Ok(session)
    }
    #[cfg(not(target_os = "macos"))]
    open_secured(&directory, KEY, reset)
}

pub(crate) fn open_secured(
    directory: &Path,
    credential: Credential<'_>,
    reset: bool,
) -> Result<Session, OpenError> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(directory)
        .map_err(|_| "Could not create the store directory")?;
    protect(directory).map_err(OpenError::Other)?;
    let lock = lock_store(directory)?;

    let path = directory.join("client.sqlite");
    let key = bosun_credentials::get_bytes(credential)?;
    let existing = path
        .try_exists()
        .map_err(|_| "Could not inspect the store")?;
    let db = if reset {
        if !existing {
            return Err("STORE_RESET_NOT_ALLOWED".into());
        }
        match key.as_deref() {
            None => (),
            Some(key) => match open(&path, key) {
                Err(OpenError::Unreadable) => (),
                Err(error) => return Err(error),
                Ok(_) => return Err("STORE_RESET_NOT_ALLOWED".into()),
            },
        }
        // Generate before deleting anything. Keep the old credential until
        // the old database is gone, so an interrupted reset cannot orphan it.
        let new_key = generate_key()?;
        for name in [
            "client.sqlite-journal",
            "client.sqlite-wal",
            "client.sqlite-shm",
            "client.sqlite",
        ] {
            match fs::remove_file(directory.join(name)) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return Err("Could not remove the unreadable store".into()),
            }
        }
        bosun_credentials::set_bytes(credential, &new_key)?;
        open(&path, &new_key)?
    } else {
        let key = match key {
            Some(key) => key,
            None if existing => return Err(OpenError::CredentialMissing),
            None => {
                let key = generate_key()?;
                bosun_credentials::set_bytes(credential, &key)?;
                key
            }
        };
        open(&path, &key)?
    };
    Ok(Session {
        db,
        _lock: lock,
        #[cfg(target_os = "macos")]
        recovery_scope: None,
    })
}

pub(crate) fn lock_store(directory: &Path) -> Result<fs::File, OpenError> {
    lock_file(&directory.join("initialize.lock"))
}

pub(crate) fn lock_file(path: &Path) -> Result<fs::File, OpenError> {
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(false).write(true).mode(0o600);
    #[cfg(target_os = "macos")]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let lock = options
        .open(path)
        .map_err(|_| "Could not open the store lock")?;
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = lock.metadata().map_err(|_| "Could not inspect the store lock")?;
        if !metadata.is_file()
            || metadata.nlink() != 1
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
        {
            return Err("Could not use the store lock".into());
        }
    }
    lock.try_lock().map_err(|error| match error {
        std::fs::TryLockError::WouldBlock => OpenError::Busy,
        std::fs::TryLockError::Error(_) => "Could not acquire the store lock".into(),
    })?;
    Ok(lock)
}

fn generate_key() -> Result<Zeroizing<Vec<u8>>, OpenError> {
    let mut key = Zeroizing::new(vec![0; 32]);
    getrandom::fill(&mut key).map_err(|_| "Could not generate the store credential")?;
    Ok(key)
}

#[cfg(target_os = "linux")]
fn data_directory() -> Result<PathBuf, OpenError> {
    bosun_credentials::linux_data_directory().map_err(|error| OpenError::Other(error.to_string()))
}

#[cfg(target_os = "android")]
fn data_directory() -> Result<PathBuf, OpenError> {
    Ok(bosun_credentials::android_data_directory()?)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(crate) fn data_directory() -> Result<PathBuf, OpenError> {
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("Could not locate the app data directory")?;
    Ok(home.join("Library/Application Support").join(apple_store_name()))
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn apple_store_name() -> &'static str {
    if bosun_credentials::RELEASE_STORAGE {
        "dev.bosun.client"
    } else if bosun_credentials::STAGING_STORAGE {
        "dev.bosun.client.staging"
    } else {
        "dev.bosun.client.dev"
    }
}

#[cfg(target_os = "ios")]
fn protect(path: &Path) -> Result<(), String> {
    use std::os::fd::AsRawFd;
    let directory = fs::File::open(path).map_err(|_| "Could not open the store directory")?;
    // Darwin protection class C (complete until first user authentication).
    // Children, including SQLite journals, inherit the directory's class.
    const F_SETPROTECTIONCLASS: libc::c_int = 64;
    const PROTECTION_CLASS_C: libc::c_int = 3;
    let result = unsafe {
        libc::fcntl(
            directory.as_raw_fd(),
            F_SETPROTECTIONCLASS,
            PROTECTION_CLASS_C,
        )
    };
    if result == -1 {
        return Err("Could not set iOS store file protection".into());
    }
    exclude_from_backup(path)
}

#[cfg(not(target_os = "ios"))]
fn protect(_: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "ios")]
unsafe extern "C" {
    // The bindings expose these declarations only on macOS, but Apple's
    // CoreFoundation SDK also exports them on iOS.
    static kCFURLIsExcludedFromBackupKey: core_foundation_sys::string::CFStringRef;
    #[cfg(test)]
    fn CFURLCopyResourcePropertyForKey(
        url: core_foundation_sys::url::CFURLRef,
        key: core_foundation_sys::string::CFStringRef,
        value: *mut std::ffi::c_void,
        error: *mut core_foundation_sys::error::CFErrorRef,
    ) -> core_foundation_sys::base::Boolean;
}

#[cfg(target_os = "ios")]
fn exclude_from_backup(path: &Path) -> Result<(), String> {
    use core_foundation_sys::{base::CFRelease, number::kCFBooleanTrue, url::*};
    let bytes = path.as_os_str().as_encoded_bytes();
    // CFURL owns its copy of the filesystem representation. The key and
    // boolean are Core Foundation constants and the URL is released below.
    unsafe {
        let url = CFURLCreateFromFileSystemRepresentation(
            std::ptr::null(),
            bytes.as_ptr(),
            bytes.len() as isize,
            1,
        );
        if url.is_null() {
            return Err("Could not locate the store for backup exclusion".into());
        }
        let excluded = CFURLSetResourcePropertyForKey(
            url,
            kCFURLIsExcludedFromBackupKey,
            kCFBooleanTrue.cast(),
            std::ptr::null_mut(),
        );
        CFRelease(url.cast());
        if excluded == 0 {
            return Err("Could not exclude the store from iOS backup".into());
        }
    }
    Ok(())
}

fn classify_read_error(error: rusqlite::Error) -> OpenError {
    match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt) => {
            OpenError::Unreadable
        }
        _ => "Could not read the store schema".into(),
    }
}

fn attach_key(db: &Connection, key: &[u8; 32]) -> Result<(), OpenError> {
    // SQLCipher copies these bytes during the call. No key enters SQL text.
    let result = unsafe { ffi::sqlite3_key(db.handle(), key.as_ptr().cast(), 32) };
    if result == ffi::SQLITE_OK {
        Ok(())
    } else {
        Err("Could not configure SQLCipher".into())
    }
}

fn authenticate_store(db: &Connection) -> Result<(), OpenError> {
    db.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
        row.get::<_, i64>(0)
    })
    .map(|_| ())
    .map_err(classify_read_error)
}

#[cfg(target_os = "macos")]
pub(crate) fn revalidate_unreadable(directory: &Path) -> Result<(), OpenError> {
    verify_recovery_failure(directory, || bosun_credentials::get_bytes(KEY))
}

#[cfg(target_os = "macos")]
pub(crate) fn verify_recovery_failure(
    directory: &Path,
    load: impl FnOnce() -> Result<Option<Zeroizing<Vec<u8>>>, bosun_credentials::Error>,
) -> Result<(), OpenError> {
    const NOT_ALLOWED: &str = "STORE_RESET_NOT_ALLOWED";
    let path = directory.join("client.sqlite");
    let existing = match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        _ => return Err(NOT_ALLOWED.into()),
    };
    let key = match load() {
        Err(bosun_credentials::Error::Unreadable) => return Ok(()),
        Err(error) => return Err(error.into()),
        Ok(None) if existing => return Ok(()),
        Ok(Some(key)) if existing => key,
        _ => return Err(NOT_ALLOWED.into()),
    };
    let Ok(key) = <&[u8; 32]>::try_from(key.as_slice()) else {
        // A malformed SQLCipher key was independently confirmed.
        return Ok(());
    };

    // Reject reset if a rollback journal exists (an unrecovered rollback journal could make
    // an immutable probe misclassify readable data).
    match fs::symlink_metadata(directory.join("client.sqlite-journal")) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        _ => return Err(NOT_ALLOWED.into()),
    }

    // WAL sidecars (`-wal`/`-shm`) are expected after a crash or force-quit in WAL mode.
    // Validate readability against a temporary copy when WAL sidecars exist so the real
    // store directory is never mutated while still confirming genuine unreadability.
    let mut has_wal_sidecar = false;
    for name in ["client.sqlite-wal", "client.sqlite-shm"] {
        match fs::symlink_metadata(directory.join(name)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Ok(meta) if meta.is_file() => has_wal_sidecar = true,
            _ => return Err(NOT_ALLOWED.into()),
        }
    }
    if has_wal_sidecar {
        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce).map_err(|_| NOT_ALLOWED)?;
        let probe_dir = std::env::temp_dir().join(format!(
            "bosun-store-probe-{}-{}",
            std::process::id(),
            u64::from_le_bytes(nonce),
        ));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&probe_dir)
            .map_err(|_| NOT_ALLOWED)?;
        let probe_dir = fs::canonicalize(&probe_dir).map_err(|_| NOT_ALLOWED)?;
        let _guard = TempDirGuard(probe_dir.clone());
        let probe_db_path = probe_dir.join("client.sqlite");
        fs::copy(&path, &probe_db_path).map_err(|_| NOT_ALLOWED)?;
        // Copy only `-wal` (never `-shm`): SQLite reconstructs `-shm` from `-wal`
        // for the temporary copy, whereas copying a live `-shm` file from another
        // inode/connection causes spurious WAL-index mismatches.
        let wal_src = directory.join("client.sqlite-wal");
        if wal_src.exists() {
            fs::copy(&wal_src, probe_dir.join("client.sqlite-wal")).map_err(|_| NOT_ALLOWED)?;
        }
        let db = Connection::open_with_flags(
            &probe_db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|_| NOT_ALLOWED)?;
        attach_key(&db, key).map_err(|_| NOT_ALLOWED)?;
        return match authenticate_store(&db) {
            Err(OpenError::Unreadable) => Ok(()),
            _ => Err(NOT_ALLOWED.into()),
        };
    }

    use std::fmt::Write;
    use std::os::unix::ffi::OsStrExt;
    let mut uri = String::from("file:");
    for byte in path.as_os_str().as_bytes().iter().copied() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.') {
            uri.push(char::from(byte));
        } else {
            write!(uri, "%{byte:02X}").map_err(|_| NOT_ALLOWED)?;
        }
    }
    uri.push_str("?immutable=1");
    let db = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| NOT_ALLOWED)?;
    attach_key(&db, key).map_err(|_| NOT_ALLOWED)?;
    match authenticate_store(&db) {
        Err(OpenError::Unreadable) => Ok(()),
        _ => Err(NOT_ALLOWED.into()),
    }
}

pub(crate) fn open(path: &Path, key: &[u8]) -> Result<Connection, OpenError> {
    let key: &[u8; 32] = key.try_into().map_err(|_| OpenError::Unreadable)?;
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )
    .map_err(|_| "Could not open the store")?;
    attach_key(&db, key)?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|_| "Could not configure the store")?;

    // Authenticate before running any PRAGMA that reads page 1 or starts a write
    // transaction so wrong-key / corrupt-page errors always map to `OpenError::Unreadable`.
    authenticate_store(&db)?;

    db.execute_batch(
        "PRAGMA cache_size = -8000;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA secure_delete = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA journal_size_limit = 33554432;",
    )
    .map_err(|_| "Could not configure the store")?;

    db.create_scalar_function(
        "bosun_record_visible",
        2,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8
            | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        |context| {
            let item_id = context
                .get_raw(0)
                .as_str()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            let item = context
                .get_raw(1)
                .as_str()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            Ok(crate::projection::is_visible_record(item_id, item))
        },
    )
    .map_err(|_| "Could not configure timeline visibility")?;

    db.create_scalar_function(
        "bosun_short_grams",
        1,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8
            | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        |context| {
            Ok(crate::projection::short_grams(
                context
                    .get_raw(0)
                    .as_str()
                    .map_err(|_| rusqlite::Error::InvalidQuery)?,
            ))
        },
    )
    .map_err(|_| "Could not configure short search")?;

    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| "Could not unlock the store")?;
    let version: i64 = tx
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(classify_read_error)?;
    if !(0..=7).contains(&version) {
        return Err("Unsupported store schema version".into());
    }
    if version == 0 {
        tx.execute_batch(include_str!("schema.sql"))
            .map_err(|_| "Could not create the store schema")?;
    }
    if version < 3 {
        tx.execute_batch(include_str!("records-v3.sql"))
            .map_err(|_| "Could not migrate the record projection")?;
        tx.execute_batch(include_str!("search-v2.sql"))
            .map_err(|_| "Could not build the short search index")?;
    }
    if version < 5 {
        // Main v4 introduced the thread index, while the earlier metadata draft
        // used v4 for proofs. Both migrations preserve data if already applied.
        tx.execute_batch(include_str!("thread-index-v4.sql"))
            .map_err(|_| "Could not backfill the offline thread index")?;
        tx.execute_batch(include_str!("meta-v5.sql"))
            .map_err(|_| "Could not migrate metadata proofs")?;
    }
    if version < 6 {
        tx.execute_batch(include_str!("frame-replay-v6.sql"))
            .map_err(|_| "Could not create frame replay state")?;
    }
    if version < 7 {
        tx.execute_batch(include_str!("snapshot-order.sql"))
            .map_err(|_| "Could not initialize legacy snapshot item order")?;
        tx.execute_batch(include_str!("timeline-order-v7.sql"))
            .map_err(|_| "Could not migrate timeline order")?;
        tx.pragma_update(None, "user_version", 7)
            .map_err(|_| "Could not advance the store schema version")?;
    }
    tx.execute_batch(include_str!("history-stage.sql"))
        .map_err(|_| "Could not initialize cutoff replay staging")?;
    tx.execute_batch(include_str!("archive-search.sql"))
        .map_err(|_| "Could not initialize archive search flags")?;
    tx.execute_batch(crate::thread_deletion::SCHEMA)
        .map_err(|_| "Could not initialize thread deletion state")?;
    tx.execute_batch(crate::artifact_storage::SCHEMA)
        .map_err(|_| "Could not initialize artifact storage state")?;
    tx.commit()
        .map_err(|_| "Could not commit the store schema")?;
    Ok(db)
}

#[cfg(all(test, any(target_os = "macos", target_os = "ios")))]
#[test]
fn apple_store_matches_the_build_namespace() {
    let expected = match option_env!("BOSUN_RELEASE_STORAGE") {
        Some("1") => "dev.bosun.client",
        _ if cfg!(target_os = "macos") && option_env!("BOSUN_STAGING_STORAGE") == Some("1") => "dev.bosun.client.staging",
        _ => "dev.bosun.client.dev",
    };
    assert_eq!(apple_store_name(), expected);
}

#[cfg(all(test, target_os = "ios"))]
#[test]
fn configures_ios_data_directory() {
    let directory = tempfile::tempdir().unwrap();
    use core_foundation_sys::{base::CFRelease, number::kCFBooleanTrue, url::*};
    let path = directory.path();
    protect(path).unwrap();
    let bytes = path.as_os_str().as_encoded_bytes();
    unsafe {
        let url = CFURLCreateFromFileSystemRepresentation(
            std::ptr::null(),
            bytes.as_ptr(),
            bytes.len() as isize,
            1,
        );
        assert!(!url.is_null());
        let mut value: core_foundation_sys::base::CFTypeRef = std::ptr::null();
        let result = CFURLCopyResourcePropertyForKey(
            url,
            kCFURLIsExcludedFromBackupKey,
            (&mut value as *mut core_foundation_sys::base::CFTypeRef).cast(),
            std::ptr::null_mut(),
        );
        CFRelease(url.cast());
        assert_ne!(result, 0);
        assert_eq!(value, kCFBooleanTrue.cast());
        CFRelease(value);
    }
}
