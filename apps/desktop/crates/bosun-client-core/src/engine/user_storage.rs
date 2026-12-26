//! The account's own S3 bucket for files. Every client reads the same setting, encrypted under the account key.
//! Its keys stay in the engine: the interface only gets what `StorageView` says.

use super::account_choices::OWN_STORAGE;
use super::*;
use crate::state::{StorageMode, StorageView};
use crate::user_s3::{self, S3Draft, S3Error, UserS3Config};

/// What the newest requests to the bucket came to.
#[derive(Default)]
pub(super) struct StorageLog {
    success: Option<u64>,
    failure: Option<&'static str>,
}

fn now() -> u64 {
    now_ms().max(0) as u64
}

fn refused(error: S3Error) -> EngineError {
    EngineError::CommandRejected(error.code.to_owned())
}

/// `None` when files go to the server. An error is a setting that this version cannot read.
fn config_of(d: &EngineData) -> Option<Result<UserS3Config, S3Error>> {
    let value = d.account_choices.value(d.device_list.as_ref()?, OWN_STORAGE).filter(|value| !value.is_null())?;
    Some(UserS3Config::read(value))
}

pub(super) fn view(d: &EngineData) -> StorageView {
    let (mode, config) = match config_of(d) {
        None => (StorageMode::Server, None),
        Some(Err(_)) => (StorageMode::Unsupported, None),
        Some(Ok(config)) => (if config.enabled { StorageMode::UserS3 } else { StorageMode::UserS3Paused }, Some(config.shown())),
    };
    StorageView { mode, config, last_success_at: d.storage_log.success, last_failure: d.storage_log.failure.map(str::to_owned) }
}

impl ClientEngine {
    fn own_storage(&self) -> Option<UserS3Config> {
        config_of(&self.inner.data.lock().unwrap_or_else(|e| e.into_inner()))?.ok()
    }

    /// Remembers how a request went, unless the account uses another bucket by now.
    fn note_storage(&self, storage_id: &str, result: Result<(), S3Error>) {
        let _ = self.mutate(|d| {
            if config_of(d).is_some_and(|config| config.is_ok_and(|config| config.storage_id == storage_id)) {
                match result {
                    Ok(()) => d.storage_log = StorageLog { success: Some(now()), failure: None },
                    Err(error) => d.storage_log.failure = Some(error.code),
                }
                d.state.settings.storage = Some(view(d));
            }
            Ok(())
        });
    }

    /// `None` when new files go to the server.
    pub(super) async fn upload_to_own_storage(&self, plaintext: &[u8]) -> Option<Result<BlobReference, EngineError>> {
        let config = self.own_storage().filter(|config| config.enabled)?;
        let result = user_s3::upload(&config, plaintext).await;
        self.note_storage(&config.storage_id, result.as_ref().map(|_| ()).map_err(|error| *error));
        Some(result.map_err(|error| attachment_error("own_storage", error.code)))
    }

    pub(super) async fn download_from_own_storage(&self, storage_id: &str, reference: &BlobReference) -> Result<Vec<u8>, EngineError> {
        let config = self
            .own_storage()
            .filter(|config| config.storage_id == storage_id)
            .ok_or_else(|| artifact_error("unsupported", "the object is in a storage that this account no longer names"))?;
        let result = user_s3::download(&config, reference).await;
        self.note_storage(storage_id, result.as_ref().map(|_| ()).map_err(|error| *error));
        result.map_err(|error| {
            let code = match error.code {
                "object_not_found" | "bucket_not_found" => "not_found",
                "integrity_failed" | "size_exceeded" => "integrity",
                "timeout" => "timeout",
                _ => "transfer",
            };
            artifact_error(code, error.code)
        })
    }

    /// Without a draft, tests what is saved.
    pub(super) async fn test_storage(&self, draft: Option<S3Draft>, rotate_only: bool) -> ActionOutcome {
        let saved = self.own_storage();
        let of_saved = draft.is_none();
        let config = match draft {
            Some(draft) => UserS3Config::from_draft(draft, saved.as_ref(), rotate_only, now()),
            None => saved.ok_or(S3Error::INVALID_CONFIG),
        };
        let result = match &config {
            Ok(config) => user_s3::test(config).await,
            Err(error) => Err((0, *error)),
        };
        if let (true, Ok(config)) = (of_saved, &config) {
            self.note_storage(&config.storage_id, result.map_err(|(_, error)| error));
        }
        ActionOutcome::StorageTested { checked_at: now(), failed: result.err().map(|(step, error)| (user_s3::TEST_STEPS[step], error.code)) }
    }

    pub(super) async fn save_storage(&self, draft: S3Draft, rotate_only: bool) -> Result<(), EngineError> {
        let config = UserS3Config::from_draft(draft, self.own_storage().as_ref(), rotate_only, now()).map_err(refused)?;
        self.publish_storage(json!(config)).await?;
        // Nothing is saved before its test went well.
        self.note_storage(&config.storage_id, Ok(()));
        Ok(())
    }

    pub(super) async fn switch_storage(&self, enabled: bool) -> Result<(), EngineError> {
        let config = self.own_storage().ok_or_else(|| refused(S3Error::INVALID_CONFIG))?;
        self.publish_storage(json!(config.switched(enabled, now()))).await
    }

    pub(super) async fn delete_storage(&self) -> Result<(), EngineError> {
        self.publish_storage(Value::Null).await?;
        self.mutate(|d| {
            d.storage_log = StorageLog::default();
            d.state.settings.storage = Some(view(d));
            Ok(())
        })
    }

    async fn publish_storage(&self, value: Value) -> Result<(), EngineError> {
        self.publish_choice(OWN_STORAGE, value).await
    }
}
