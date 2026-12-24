use std::{
    collections::HashMap,
    env,
    ffi::CString,
    fs,
    io::{self, ErrorKind, Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::{Component, Path, PathBuf},
    sync::Once,
};

use ::secret_service::{
    EncryptionType,
    blocking::{Collection, SecretService},
};
use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use sha2::{Digest, Sha256};
use zbus::{Connection, fdo::DBusProxy};

use super::{CredentialError as Error, CredentialKey, RELEASE_STORAGE, Zeroizing};

const SECRET_SERVICE_MARKER: &[u8] = b"secret-service-v1";
const ENCRYPTED_FILE_HEADER: &[u8] = b"encrypted-file-v1\n";
const ENCRYPTED_FILE_CHECK: &[u8] = b"dev.bosun.credentials/backend/v1";
const NONCE_BYTES: usize = 24;
const MAX_VALUE: usize = 16 * 1024 * 1024;
static WARN_FALLBACK: Once = Once::new();

pub(super) fn linux_data_directory() -> Result<PathBuf, Error> {
    let directory = if RELEASE_STORAGE {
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
        sync_directory(&directory)?;
    }
    let pin = |marker: &[u8]| {
        sync_profile_ancestors(&data)?;
        write_atomic(&marker_path, marker)
    };
    let service = connect_secret_service();
    match (marker.as_deref(), service) {
        (None, Ok(service)) => {
            pin(SECRET_SERVICE_MARKER)?;
            action(Backend::SecretService(service))
        }
        (Some(SECRET_SERVICE_MARKER), Ok(service)) => action(Backend::SecretService(service)),
        (Some(SECRET_SERVICE_MARKER), Err(Error::Unavailable)) => Err(Error::SecretServiceRequired),
        (Some(marker), Ok(_)) if marker.starts_with(ENCRYPTED_FILE_HEADER) => {
            Err(Error::CredentialBackendConflict)
        }
        (None, Err(Error::Unavailable)) => {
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
        (Some(marker), Err(Error::Unavailable)) if marker.starts_with(ENCRYPTED_FILE_HEADER) => {
            let store = EncryptedFile::unlock(&directory)?;
            store.verify_marker(marker)?;
            use_encrypted_file(store, action)
        }
        (None, Err(error)) => {
            pin(SECRET_SERVICE_MARKER)?;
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
            "Bosun: Secret Service is unavailable. Using the encrypted credential file."
        );
    });
    action(Backend::EncryptedFile(store))
}

pub(super) fn backend() -> Result<&'static str, Error> {
    with_backend(|backend| match backend {
        Backend::SecretService(service) => {
            default_collection(&service, false)?;
            Ok("secret-service")
        }
        Backend::EncryptedFile(_) => Ok("encrypted-file"),
    })
}

pub(super) fn get(key: &CredentialKey) -> Result<Option<Vec<u8>>, Error> {
    if key.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_backend(|backend| match backend {
        Backend::SecretService(service) => ss_get(&service, key),
        Backend::EncryptedFile(store) => store.get(key),
    })
}

pub(super) fn set(key: &CredentialKey, value: &[u8]) -> Result<(), Error> {
    if key.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_backend(|backend| match backend {
        Backend::SecretService(service) => ss_set(&service, key, value),
        Backend::EncryptedFile(store) => store.set(key, value),
    })
}

pub(super) fn delete(key: &CredentialKey) -> Result<(), Error> {
    if key.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_backend(|backend| match backend {
        Backend::SecretService(service) => ss_delete(&service, key),
        Backend::EncryptedFile(store) => store.delete(key),
    })
}

fn attributes(key: &CredentialKey) -> HashMap<&str, &str> {
    HashMap::from([("application", key.service()), ("account", key.account())])
}

fn classify_ss(error: ::secret_service::Error) -> Error {
    match error {
        ::secret_service::Error::Locked => Error::Locked,
        ::secret_service::Error::Prompt => Error::UnlockCancelled,
        _ => Error::SecretService,
    }
}

fn connect_secret_service() -> Result<SecretService<'static>, Error> {
    let connection = zruntime::block_on(probe_session_bus())?;
    SecretService::connect_with_existing(EncryptionType::Dh, connection).map_err(classify_ss)
}

async fn probe_session_bus() -> Result<Connection, Error> {
    let connection = Connection::session().await.map_err(|_| {
        if default_session_socket_absent() {
            Error::Unavailable
        } else {
            Error::SecretService
        }
    })?;
    let bus = DBusProxy::new(&connection)
        .await
        .map_err(|_| Error::SecretService)?;
    let name = "org.freedesktop.secrets";
    if !bus
        .name_has_owner(name.try_into().map_err(|_| Error::SecretService)?)
        .await
        .map_err(|_| Error::SecretService)?
        && !bus
            .list_activatable_names()
            .await
            .map_err(|_| Error::SecretService)?
            .iter()
            .any(|candidate| candidate.as_str() == name)
    {
        return Err(Error::Unavailable);
    }
    Ok(connection)
}

fn default_session_socket_absent() -> bool {
    if env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some() {
        return false;
    }
    let runtime = match env::var("XDG_RUNTIME_DIR") {
        Ok(value) => {
            let path = PathBuf::from(value);
            if !path.is_absolute()
                || !fs::symlink_metadata(&path)
                    .is_ok_and(|metadata| metadata.is_dir() && private(&metadata))
            {
                return false;
            }
            path
        }
        Err(env::VarError::NotPresent) => {
            PathBuf::from(format!("/run/user/{}", unsafe { libc::geteuid() }))
        }
        Err(env::VarError::NotUnicode(_)) => return false,
    };
    runtime.is_absolute()
        && fs::symlink_metadata(runtime.join("bus"))
            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
}

fn default_collection<'a>(
    service: &'a SecretService<'static>,
    allow_unlock: bool,
) -> Result<Collection<'a>, Error> {
    let collection = service
        .get_default_collection()
        .map_err(|error| match error {
            ::secret_service::Error::NoResult => Error::CollectionMissing,
            error => classify_ss(error),
        })?;
    if collection.is_locked().map_err(classify_ss)? {
        if !allow_unlock {
            return Err(Error::Locked);
        }
        collection.unlock().map_err(classify_ss)?;
        if collection.is_locked().map_err(classify_ss)? {
            return Err(Error::Locked);
        }
    }
    Ok(collection)
}

fn ss_get(
    service: &SecretService<'static>,
    key: &CredentialKey,
) -> Result<Option<Vec<u8>>, Error> {
    let host_key = key.is_host();
    let collection = default_collection(service, !host_key)?;
    let items = collection
        .search_items(attributes(key))
        .map_err(classify_ss)?;
    let item = match items.as_slice() {
        [] => return Ok(None),
        [item] => item,
        _ => return Err(Error::DuplicateEntry),
    };
    if item.is_locked().map_err(classify_ss)? {
        if host_key {
            return Err(Error::Locked);
        }
        item.unlock().map_err(classify_ss)?;
    }
    item.get_secret().map(Some).map_err(classify_ss)
}

fn ss_set(service: &SecretService<'static>, key: &CredentialKey, value: &[u8]) -> Result<(), Error> {
    let collection = default_collection(service, !key.is_host())?;
    collection
        .create_item(
            "Bosun device key",
            attributes(key),
            value,
            true,
            "application/octet-stream",
        )
        .map(|_| ())
        .map_err(classify_ss)
}

fn ss_delete(service: &SecretService<'static>, key: &CredentialKey) -> Result<(), Error> {
    let host_key = key.is_host();
    let collection = default_collection(service, !host_key)?;
    for item in collection
        .search_items(attributes(key))
        .map_err(classify_ss)?
    {
        if item.is_locked().map_err(classify_ss)? {
            if host_key {
                return Err(Error::Locked);
            }
            item.unlock().map_err(classify_ss)?;
        }
        item.delete().map_err(classify_ss)?;
    }
    Ok(())
}

struct EncryptedFile<'a> {
    directory: &'a Path,
    cipher: XChaCha20Poly1305,
}

impl<'a> EncryptedFile<'a> {
    fn unlock(directory: &'a Path) -> Result<Self, Error> {
        let path = PathBuf::from(
            env::var_os("BOSUN_LINUX_CREDENTIAL_KEY_FILE").ok_or(Error::FallbackKeyRequired)?,
        );
        if !path.is_absolute() {
            return Err(Error::FallbackKeyInvalid);
        }
        let mut file = open_private(&path).map_err(|_| Error::FallbackKeyInvalid)?;
        let mut key = Zeroizing::new([0_u8; 32]);
        file.read_exact(&mut *key)
            .map_err(|_| Error::FallbackKeyInvalid)?;
        if file.read(&mut [0]).map_err(|_| Error::FallbackKeyInvalid)? != 0 {
            return Err(Error::FallbackKeyInvalid);
        }
        Ok(Self {
            directory,
            cipher: XChaCha20Poly1305::new((&*key).into()),
        })
    }

    fn new_marker(&self) -> Result<Vec<u8>, Error> {
        let mut bytes = ENCRYPTED_FILE_HEADER.to_vec();
        bytes.extend(self.encrypt(ENCRYPTED_FILE_CHECK, &[])?);
        Ok(bytes)
    }

    fn verify_marker(&self, marker: &[u8]) -> Result<(), Error> {
        let bytes = marker
            .strip_prefix(ENCRYPTED_FILE_HEADER)
            .ok_or(Error::FallbackUnreadable)?;
        if !self.decrypt(ENCRYPTED_FILE_CHECK, bytes)?.is_empty() {
            return Err(Error::FallbackUnreadable);
        }
        Ok(())
    }

    fn get(&self, key: &CredentialKey) -> Result<Option<Vec<u8>>, Error> {
        let (path, aad) = self.slot(key);
        read_optional(&path, (MAX_VALUE + NONCE_BYTES + 16) as u64)?
            .map(|bytes| self.decrypt(&aad, &bytes))
            .transpose()
    }

    fn set(&self, key: &CredentialKey, value: &[u8]) -> Result<(), Error> {
        if value.len() > MAX_VALUE {
            return Err(Error::CredentialState);
        }
        let (path, aad) = self.slot(key);
        write_atomic(&path, &self.encrypt(&aad, value)?)
    }

    fn delete(&self, key: &CredentialKey) -> Result<(), Error> {
        let (path, _) = self.slot(key);
        match fs::remove_file(path) {
            Ok(()) => sync_directory(self.directory),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(state(error)),
        }
    }

    fn slot(&self, key: &CredentialKey) -> (PathBuf, Vec<u8>) {
        let aad = [
            b"dev.bosun.credentials/slot/v1\0",
            key.service().as_bytes(),
            b"\0",
            key.account().as_bytes(),
        ]
        .concat();
        let filename = format!("{:x}.bin", Sha256::digest(&aad));
        (self.directory.join(filename), aad)
    }

    fn encrypt(&self, aad: &[u8], value: &[u8]) -> Result<Vec<u8>, Error> {
        let nonce: [u8; NONCE_BYTES] = bosun_crypto::random_bytes::<NONCE_BYTES>();
        let ciphertext = self
            .cipher
            .encrypt(XNonce::from_slice(&nonce), Payload { msg: value, aad })
            .map_err(|_| Error::CredentialState)?;
        let mut bytes = nonce.to_vec();
        bytes.extend(ciphertext);
        Ok(bytes)
    }

    fn decrypt(&self, aad: &[u8], bytes: &[u8]) -> Result<Vec<u8>, Error> {
        let (nonce, ciphertext) = bytes
            .split_at_checked(NONCE_BYTES)
            .ok_or(Error::FallbackUnreadable)?;
        self.cipher
            .decrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg: ciphertext,
                    aad,
                },
            )
            .map_err(|_| Error::FallbackUnreadable)
    }
}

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
        let path =
            CString::new(ancestor.as_os_str().as_bytes()).map_err(|_| Error::CredentialState)?;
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
