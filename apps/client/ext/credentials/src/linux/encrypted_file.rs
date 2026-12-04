use std::{
    env, fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
};

use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use sha2::{Digest, Sha256};

use super::{Credential, Error, open_private, read_optional, state, sync_directory, write_atomic};
use crate::Zeroizing;

pub(super) const HEADER: &[u8] = b"encrypted-file-v1\n";
const CHECK: &[u8] = b"dev.bosun.credentials/backend/v1";
const NONCE_BYTES: usize = 24;
const MAX_VALUE: usize = 16 * 1024 * 1024;

pub(super) struct EncryptedFile<'a> {
    directory: &'a Path,
    cipher: XChaCha20Poly1305,
}

impl<'a> EncryptedFile<'a> {
    pub(super) fn unlock(directory: &'a Path) -> Result<Self, Error> {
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

    pub(super) fn new_marker(&self) -> Result<Vec<u8>, Error> {
        let mut bytes = HEADER.to_vec();
        bytes.extend(self.encrypt(CHECK, &[])?);
        Ok(bytes)
    }

    pub(super) fn verify_marker(&self, marker: &[u8]) -> Result<(), Error> {
        let bytes = marker
            .strip_prefix(HEADER)
            .ok_or(Error::FallbackUnreadable)?;
        if !self.decrypt(CHECK, bytes)?.is_empty() {
            return Err(Error::FallbackUnreadable);
        }
        Ok(())
    }

    pub(super) fn get(&self, key: Credential<'_>) -> Result<Option<Vec<u8>>, Error> {
        let (path, aad) = self.slot(key);
        read_optional(&path, (MAX_VALUE + NONCE_BYTES + 16) as u64)?
            .map(|bytes| self.decrypt(&aad, &bytes))
            .transpose()
    }

    pub(super) fn set(&self, key: Credential<'_>, value: &[u8]) -> Result<(), Error> {
        if value.len() > MAX_VALUE {
            return Err(Error::CredentialState);
        }
        let (path, aad) = self.slot(key);
        write_atomic(&path, &self.encrypt(&aad, value)?)
    }

    pub(super) fn delete(&self, key: Credential<'_>) -> Result<(), Error> {
        let (path, _) = self.slot(key);
        match fs::remove_file(path) {
            Ok(()) => sync_directory(self.directory),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(state(error)),
        }
    }

    fn slot(&self, key: Credential<'_>) -> (PathBuf, Vec<u8>) {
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
        let mut nonce = [0; NONCE_BYTES];
        getrandom::fill(&mut nonce).map_err(|_| Error::CredentialState)?;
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
