//! 发布网站: an HTML artifact or a site goes to the person's here.now account, after they confirmed each file.

use super::*;
use crate::website_publish::{HereNow, PublishPreview, PublishProgress, static_files};

/// The one publish that runs at a time.
#[derive(Default)]
pub(super) struct PublishDesk {
    turn: tokio::sync::Mutex<()>,
    progress: Mutex<Option<PublishProgress>>,
}

fn refused(code: &'static str) -> EngineError {
    EngineError::CommandRejected(code.to_owned())
}

fn load_failure(error: EngineError) -> EngineError {
    match error {
        EngineError::ArtifactLoad { code, .. } if code == "not_found" => refused("manifest_changed"),
        EngineError::ArtifactLoad { code, .. } if code == "too_large" => refused("too_large"),
        _ => refused("unavailable"),
    }
}

/// A stand-in for here.now on this computer. Only a debug build looks for it, so an installed app always uses the service.
fn test_origin() -> Option<String> {
    let value = cfg!(debug_assertions).then(|| std::env::var("BOSUN_TEST_HERENOW_ORIGIN").ok()).flatten()?;
    let url = reqwest::Url::parse(&value).ok().filter(|url| url.scheme() == "http" && url.host_str() == Some("127.0.0.1"));
    // A wrong address must not fall back to the real service.
    Some(url.map_or_else(|| "http://127.0.0.1:0".to_owned(), |url| url.origin().ascii_serialization()))
}

impl ClientEngine {
    fn publish_scope(&self) -> Result<String, EngineError> {
        let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        let account = active_account_id(&d);
        if account.is_empty() {
            return Err(refused("unavailable"));
        }
        Ok(HereNow::scope(&account, &d.identity.device))
    }

    fn here_now(&self) -> Result<HereNow<'_>, EngineError> {
        Ok(HereNow { vault: self.inner.credentials.as_ref(), scope: self.publish_scope()?, origin: test_origin() })
    }

    pub fn has_publish_key(&self) -> Result<bool, EngineError> {
        self.here_now()?.key().map(|key| key.is_some()).map_err(refused)
    }

    /// `None` deletes the key from this computer.
    pub fn set_publish_key(&self, value: Option<&str>) -> Result<(), EngineError> {
        let _turn = self.inner.publishing.turn.try_lock().map_err(|_| refused("busy"))?;
        let here = self.here_now()?;
        value.map_or_else(|| here.delete_key(), |value| here.save_key(value)).map_err(refused)
    }

    pub fn clear_unknown_publish(&self, digest: &str) -> Result<(), EngineError> {
        let _turn = self.inner.publishing.turn.try_lock().map_err(|_| refused("busy"))?;
        self.here_now()?.clear_unknown(digest).map_err(refused)
    }

    /// What `publish_website` would send. Nothing leaves this computer.
    pub async fn preview_publish(&self, thread_id: &str, artifact_id: &str, version: u64) -> Result<PublishPreview, EngineError> {
        let key = self.here_now()?.key().map_err(refused)?.ok_or_else(|| refused("no_credentials"))?;
        let (meta, bytes) = self.load_live_artifact(thread_id, artifact_id).await.map_err(load_failure)?;
        if meta.version != version {
            return Err(refused("manifest_changed"));
        }
        let (files, skipped) = static_files(meta.kind, meta.entry.as_deref(), &bytes).map_err(refused)?;
        Ok(self.here_now()?.preview(&key, [thread_id, artifact_id, &meta.sha256], meta.version, files, skipped))
    }

    /// Publishes what the preview with this digest showed, and answers the site's address.
    pub async fn publish_website(&self, thread_id: &str, artifact_id: &str, version: u64, digest: &str) -> Result<String, EngineError> {
        let desk = &self.inner.publishing;
        let _turn = desk.turn.try_lock().map_err(|_| refused("busy"))?;
        let show = |progress| *desk.progress.lock().unwrap_or_else(|e| e.into_inner()) = progress;
        show(None);
        let preview = self.preview_publish(thread_id, artifact_id, version).await?;
        if preview.digest != digest {
            return Err(refused("manifest_changed"));
        }
        let here = self.here_now()?;
        let key = here.key().map_err(refused)?.ok_or_else(|| refused("no_credentials"))?;
        // It stops when another account is used meanwhile.
        let same_account = || self.publish_scope().is_ok_and(|scope| scope == here.scope);
        let result = here.publish(&key, &preview, same_account, |progress| show(Some(progress))).await;
        show(None);
        result.map_err(refused)
    }

    pub fn publish_progress(&self) -> Option<PublishProgress> {
        *self.inner.publishing.progress.lock().unwrap_or_else(|e| e.into_inner())
    }
}
