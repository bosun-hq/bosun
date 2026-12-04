use std::{collections::HashMap, env, fs, io, path::PathBuf};

use ::secret_service::{
    EncryptionType,
    blocking::{Collection, SecretService},
};
use zbus::{Connection, fdo::DBusProxy};

use crate::{Credential, Error};

fn attributes(key: Credential<'_>) -> HashMap<&str, &str> {
    HashMap::from([("application", key.service()), ("account", key.account())])
}

fn classify(error: ::secret_service::Error) -> Error {
    match error {
        ::secret_service::Error::Locked => Error::Locked,
        ::secret_service::Error::Prompt => Error::UnlockCancelled,
        _ => Error::SecretService,
    }
}

pub(super) fn connect() -> Result<SecretService<'static>, Error> {
    let connection = zruntime::block_on(probe())?;
    // A provider that advertises the service must work. Its activation and
    // encrypted session failures must never be interpreted as absence.
    SecretService::connect_with_existing(EncryptionType::Dh, connection).map_err(classify)
}

async fn probe() -> Result<Connection, Error> {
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
    // zbus uses this path when the session address is unset. An existing but
    // unusable socket, an invalid runtime directory or an access error fails closed.
    let runtime = match env::var("XDG_RUNTIME_DIR") {
        Ok(value) => {
            let path = PathBuf::from(value);
            if !path.is_absolute()
                || !fs::symlink_metadata(&path)
                    .is_ok_and(|metadata| metadata.is_dir() && super::private(&metadata))
            {
                return false;
            }
            path
        }
        Err(env::VarError::NotPresent) => {
            // geteuid has no preconditions.
            PathBuf::from(format!("/run/user/{}", unsafe { libc::geteuid() }))
        }
        Err(env::VarError::NotUnicode(_)) => return false,
    };
    runtime.is_absolute()
        && fs::symlink_metadata(runtime.join("bus"))
            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
}

pub(super) fn collection<'a>(
    service: &'a SecretService<'static>,
    allow_unlock: bool,
) -> Result<Collection<'a>, Error> {
    let collection = service
        .get_default_collection()
        .map_err(|error| match error {
            ::secret_service::Error::NoResult => Error::CollectionMissing,
            error => classify(error),
        })?;
    if collection.is_locked().map_err(classify)? {
        if !allow_unlock {
            return Err(Error::Locked);
        }
        collection.unlock().map_err(classify)?;
        if collection.is_locked().map_err(classify)? {
            return Err(Error::Locked);
        }
    }
    Ok(collection)
}

pub(super) fn get(
    service: &SecretService<'static>,
    key: Credential<'_>,
) -> Result<Option<Vec<u8>>, Error> {
    let host_key = matches!(key, Credential::Host(_));
    let collection = collection(service, !host_key)?;
    let items = collection.search_items(attributes(key)).map_err(classify)?;
    let item = match items.as_slice() {
        [] => return Ok(None),
        [item] => item,
        _ => return Err(Error::DuplicateEntry),
    };
    if item.is_locked().map_err(classify)? {
        if host_key {
            return Err(Error::Locked);
        }
        item.unlock().map_err(classify)?;
    }
    item.get_secret().map(Some).map_err(classify)
}

pub(super) fn set(
    service: &SecretService<'static>,
    key: Credential<'_>,
    value: &[u8],
) -> Result<(), Error> {
    let collection = collection(service, !matches!(key, Credential::Host(_)))?;
    collection
        .create_item(
            "Bosun device key",
            attributes(key),
            value,
            true,
            "application/octet-stream",
        )
        .map(|_| ())
        .map_err(classify)
}

pub(super) fn delete(service: &SecretService<'static>, key: Credential<'_>) -> Result<(), Error> {
    let host_key = matches!(key, Credential::Host(_));
    let collection = collection(service, !host_key)?;
    for item in collection.search_items(attributes(key)).map_err(classify)? {
        if item.is_locked().map_err(classify)? {
            if host_key {
                return Err(Error::Locked);
            }
            item.unlock().map_err(classify)?;
        }
        item.delete().map_err(classify)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collection_and_prompt_errors_never_look_unavailable() {
        use ::secret_service::Error as Provider;
        assert_eq!(classify(Provider::Locked), Error::Locked);
        assert_eq!(classify(Provider::Prompt), Error::UnlockCancelled);
        for error in [
            Provider::Unavailable,
            Provider::NoResult,
            Provider::PromptDisconnected,
            Provider::Crypto("fixture"),
        ] {
            assert_eq!(classify(error), Error::SecretService);
        }
    }
}
