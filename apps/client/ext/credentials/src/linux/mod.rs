use std::{
    env,
    ffi::CString,
    fs,
    io::{self, Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::{Component, Path, PathBuf},
    sync::Once,
};

use self::encrypted_file::EncryptedFile;
use super::{Credential, Error};
use ::secret_service::blocking::SecretService;

mod encrypted_file;
mod secret_service;

const SECRET_SERVICE: &[u8] = b"secret-service-v1";
static WARN_FALLBACK: Once = Once::new();

pub fn linux_data_directory() -> Result<PathBuf, Error> {
    let directory = if super::RELEASE_STORAGE {
        "bosun"
    } else {
        "bosun-dev"
    };
    if let Some(path) = env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
    {
        return Ok(path.join(directory));
    }
    env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .map(|home| home.join(".local/share").join(directory))
        .ok_or(Error::CredentialState)
}

enum Backend<'a> {
    SecretService(SecretService<'static>),
    EncryptedFile(EncryptedFile<'a>),
}

fn with_backend<T>(action: impl FnOnce(Backend<'_>) -> Result<T, Error>) -> Result<T, Error> {
    let data = linux_data_directory()?;
    let directory = data.join("credentials");
    prepare_credential_directory(&directory)?;
    let metadata = fs::symlink_metadata(&data).map_err(state)?;
    if !metadata.is_dir() || !owned(&metadata) || metadata.mode() & 0o022 != 0 {
        return Err(Error::CredentialState);
    }
    let metadata = fs::symlink_metadata(&directory).map_err(state)?;
    if !metadata.is_dir() || !private(&metadata) {
        return Err(Error::CredentialState);
    }

    // Hold the same lock from backend selection through the credential operation.
    let lock = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(directory.join("lock"))
        .map_err(state)?;
    let metadata = lock.metadata().map_err(state)?;
    if !metadata.is_file() || !private(&metadata) {
        return Err(Error::CredentialState);
    }
    lock.lock().map_err(state)?;

    let marker_path = directory.join("backend");
    let marker = read_optional(&marker_path, 128)?;
    if marker.is_some() {
        // Another process may have completed the rename before syncing its directory.
        sync_directory(&directory)?;
    }
    let pin = |marker: &[u8]| {
        sync_profile_ancestors(&data)?;
        write_atomic(&marker_path, marker)
    };
    let service = secret_service::connect();
    match (marker.as_deref(), service) {
        (None, Ok(service)) => {
            pin(SECRET_SERVICE)?;
            action(Backend::SecretService(service))
        }
        (Some(SECRET_SERVICE), Ok(service)) => action(Backend::SecretService(service)),
        (Some(SECRET_SERVICE), Err(Error::Unavailable)) => Err(Error::SecretServiceRequired),
        (Some(marker), Ok(_)) if marker.starts_with(encrypted_file::HEADER) => {
            Err(Error::CredentialBackendConflict)
        }
        (None, Err(Error::Unavailable)) => {
            // Upgrades from before the marker already have a SQLCipher database.
            // Any credential state beside the lock also rules out a fresh profile.
            for entry in fs::read_dir(&data).map_err(state)? {
                if !matches!(
                    entry.map_err(state)?.file_name().to_str(),
                    Some("credentials" | "initialize.lock")
                ) {
                    return Err(Error::SecretServiceRequired);
                }
            }
            for entry in fs::read_dir(&directory).map_err(state)? {
                if entry.map_err(state)?.file_name() != "lock" {
                    return Err(Error::CredentialState);
                }
            }
            let store = EncryptedFile::unlock(&directory)?;
            pin(&store.new_marker()?)?;
            use_encrypted_file(store, action)
        }
        (Some(marker), Err(Error::Unavailable)) if marker.starts_with(encrypted_file::HEADER) => {
            let store = EncryptedFile::unlock(&directory)?;
            store.verify_marker(marker)?;
            use_encrypted_file(store, action)
        }
        // A broken bus or provider is evidence against starting a new store.
        (None, Err(error)) => {
            pin(SECRET_SERVICE)?;
            Err(error)
        }
        (_, Err(error)) => Err(error),
        (Some(_), Ok(_)) => Err(Error::CredentialState),
    }
}

fn use_encrypted_file<T>(
    store: EncryptedFile<'_>,
    action: impl FnOnce(Backend<'_>) -> Result<T, Error>,
) -> Result<T, Error> {
    WARN_FALLBACK.call_once(|| {
        let _ = writeln!(
            io::stderr().lock(),
            "Bosun: Secret Service is unavailable. Using the encrypted credential file. Keep its separate unlock key available and backed up securely."
        );
    });
    action(Backend::EncryptedFile(store))
}

pub(super) fn backend() -> Result<&'static str, Error> {
    with_backend(|backend| match backend {
        Backend::SecretService(service) => {
            secret_service::collection(&service, false)?;
            Ok("secret-service")
        }
        Backend::EncryptedFile(_) => Ok("encrypted-file"),
    })
}

pub(super) fn get(key: Credential<'_>) -> Result<Option<Vec<u8>>, Error> {
    if key.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_backend(|backend| match backend {
        Backend::SecretService(service) => secret_service::get(&service, key),
        Backend::EncryptedFile(store) => store.get(key),
    })
}

pub(super) fn set(key: Credential<'_>, value: &[u8]) -> Result<(), Error> {
    if key.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_backend(|backend| match backend {
        Backend::SecretService(service) => secret_service::set(&service, key, value),
        Backend::EncryptedFile(store) => store.set(key, value),
    })
}

pub(super) fn delete(key: Credential<'_>) -> Result<(), Error> {
    if key.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_backend(|backend| match backend {
        Backend::SecretService(service) => secret_service::delete(&service, key),
        Backend::EncryptedFile(store) => store.delete(key),
    })
}

// Check each component from a trusted parent before descending. Sticky directories
// such as /tmp are safe only when each child also has a trusted owner. A different
// UID cannot replace a checked directory through any of those parents.
fn prepare_credential_directory(directory: &Path) -> Result<(), Error> {
    if !directory.is_absolute() {
        return Err(Error::CredentialState);
    }
    walk_credential_directory(directory, &mut PathBuf::new(), &mut 40, true)
}

fn walk_credential_directory(
    path: &Path,
    current: &mut PathBuf,
    links: &mut usize,
    create: bool,
) -> Result<(), Error> {
    for component in path.components() {
        match component {
            Component::RootDir => current.push("/"),
            Component::Normal(name) => current.push(name),
            Component::ParentDir => {
                current.pop();
                continue;
            }
            Component::CurDir => continue,
            Component::Prefix(_) => return Err(Error::CredentialState),
        }
        let metadata = match fs::symlink_metadata(&current) {
            Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
                match fs::DirBuilder::new().mode(0o700).create(&current) {
                    Ok(()) => (),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                    Err(error) => return Err(state(error)),
                }
                fs::symlink_metadata(&current).map_err(state)?
            }
            result => result.map_err(state)?,
        };
        if metadata.uid() != 0 && !owned(&metadata) {
            return Err(Error::CredentialState);
        }
        if metadata.is_symlink() {
            // Follow only links in trusted, non-shared parents. Verify the target
            // from the same parent, including each of its intermediate components.
            let target = fs::read_link(&current).map_err(state)?;
            if !current.pop()
                || *links == 0
                || fs::symlink_metadata(&current).map_err(state)?.mode() & 0o022 != 0
            {
                return Err(Error::CredentialState);
            }
            *links -= 1;
            walk_credential_directory(&target, current, links, false)?;
        } else if !metadata.is_dir()
            || (metadata.mode() & 0o022 != 0 && metadata.mode() & libc::S_ISVTX == 0)
        {
            return Err(Error::CredentialState);
        }
    }
    Ok(())
}

fn private(metadata: &fs::Metadata) -> bool {
    owned(metadata) && metadata.mode() & 0o077 == 0
}

fn owned(metadata: &fs::Metadata) -> bool {
    // geteuid has no preconditions.
    metadata.uid() == unsafe { libc::geteuid() }
}

fn state(_: io::Error) -> Error {
    Error::CredentialState
}

fn open_private(path: &Path) -> io::Result<fs::File> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || !private(&metadata) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(file)
}

fn read_optional(path: &Path, limit: u64) -> Result<Option<Vec<u8>>, Error> {
    match open_private(path) {
        Ok(file) => {
            let mut contents = Vec::new();
            file.take(limit + 1)
                .read_to_end(&mut contents)
                .map_err(state)?;
            if contents.len() as u64 > limit {
                return Err(Error::CredentialState);
            }
            Ok(Some(contents))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(state(error)),
    }
}

fn write_atomic(path: &Path, contents: &[u8]) -> Result<(), Error> {
    let directory = path.parent().ok_or(Error::CredentialState)?;
    let mut temp = tempfile::NamedTempFile::new_in(directory).map_err(state)?;
    temp.write_all(contents).map_err(state)?;
    temp.as_file().sync_all().map_err(state)?;
    temp.persist(path).map_err(|error| state(error.error))?;
    sync_directory(directory)
}

fn sync_directory(directory: &Path) -> Result<(), Error> {
    fs::File::open(directory)
        .and_then(|file| file.sync_all())
        .map_err(state)
}

fn sync_profile_ancestors(data: &Path) -> Result<(), Error> {
    for ancestor in data.ancestors() {
        // An interrupted attempt may have created entries up to the first directory it cannot write.
        let path =
            CString::new(ancestor.as_os_str().as_bytes()).map_err(|_| Error::CredentialState)?;
        // The absolute path is NUL-terminated and remains live for the syscall.
        let access = unsafe {
            libc::faccessat(
                libc::AT_FDCWD,
                path.as_ptr(),
                libc::W_OK | libc::X_OK,
                libc::AT_EACCESS,
            )
        };
        if access != 0 {
            let error = io::Error::last_os_error();
            match error.kind() {
                io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => break,
                _ => return Err(state(error)),
            }
        }
        sync_directory(ancestor)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn profile_can_have_a_search_only_ancestor() {
        let temp = tempfile::tempdir().unwrap();
        let anchor = temp.path().join("tenants");
        let data = anchor.join("user/share/bosun");
        fs::create_dir_all(&data).unwrap();
        fs::set_permissions(&anchor, fs::Permissions::from_mode(0o111)).unwrap();
        let result =
            prepare_credential_directory(&data).and_then(|_| sync_profile_ancestors(&data));
        fs::set_permissions(&anchor, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result, Ok(()));
    }

    #[test]
    fn profile_requires_a_stable_directory_chain() {
        let temp = tempfile::tempdir().unwrap();
        let shared = temp.path().join("shared");
        fs::create_dir(&shared).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o777)).unwrap();
        let directory = shared.join("bosun/credentials");
        assert_eq!(
            prepare_credential_directory(&directory),
            Err(Error::CredentialState)
        );
        assert!(!shared.join("bosun").exists());

        fs::set_permissions(&shared, fs::Permissions::from_mode(0o1777)).unwrap();
        assert_eq!(prepare_credential_directory(&directory), Ok(()));
        assert_eq!(fs::metadata(directory).unwrap().mode() & 0o077, 0);
    }

    #[test]
    fn profile_links_require_a_trusted_parent_and_target() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("target");
        let link = temp.path().join("link");
        fs::create_dir(&target).unwrap();
        symlink("target", &link).unwrap();
        assert_eq!(
            prepare_credential_directory(&link.join("bosun/credentials")),
            Ok(())
        );
        assert!(target.join("bosun/credentials").is_dir());

        fs::set_permissions(&target, fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(
            prepare_credential_directory(&link.join("other/credentials")),
            Err(Error::CredentialState)
        );
        assert!(!target.join("other").exists());

        let loop_path = temp.path().join("loop");
        symlink("loop", &loop_path).unwrap();
        assert_eq!(
            prepare_credential_directory(&loop_path),
            Err(Error::CredentialState)
        );
    }
}
