//! 发布网站: an HTML artifact or a site goes to here.now, after the person confirmed each file. Without a key of their own it
//! goes to the account of Bosun, through the account service.

use super::*;
use crate::account_http::normalize_service_endpoints;
use crate::website_publish::{HereNow, PublishPreview, PublishProgress, static_files};
use crate::website_service::WebsiteService;
use zeroize::Zeroizing;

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

/// Who publishes: the same order as for pages that go out by themselves, except that only this computer knows `here.key()`.
enum Publisher<'a> {
    Own { here: HereNow<'a>, key: Zeroizing<String> },
    Bosun(WebsiteService<'a>),
}

impl Publisher<'_> {
    /// Changes with the account, the device, the key and the service.
    fn name(&self) -> (String, [u8; 32]) {
        match self {
            Self::Own { here, key } => (here.scope.clone(), bosun_crypto::sha256(key.as_bytes())),
            // No key has a line break.
            Self::Bosun(service) => (service.here.scope.clone(), bosun_crypto::sha256(format!("bosun\n{}", service.origin).as_bytes())),
        }
    }
}

impl ClientEngine {
    fn publish_scope(&self) -> Result<String, EngineError> {
        let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
        let account = active_account_id(&d);
        if account.is_empty() {
            return Err(refused("signed_out"));
        }
        Ok(HereNow::scope(&account, &d.identity.device))
    }

    fn here_now(&self) -> Result<HereNow<'_>, EngineError> {
        Ok(HereNow { vault: self.inner.credentials.as_ref(), scope: self.publish_scope()?, origin: test_origin() })
    }

    fn publisher(&self) -> Result<Publisher<'_>, EngineError> {
        let (account_key, signed_in, connected, relay_url, account, device) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let signed_in = matches!(d.state.auth_state, AuthState::SignedIn { .. }) && !d.local_device_revoked;
            (
                account_choices::website_key(&d),
                signed_in,
                d.state.connection_state == ConnectionState::Connected,
                d.state.settings.relay_url.clone(),
                active_account_id(&d),
                d.identity.clone(),
            )
        };
        let here = self.here_now()?;
        if signed_in && let Ok(Some(key)) = &account_key {
            return Ok(Publisher::Own { here, key: Zeroizing::new(key.clone()) });
        }
        // From before the account could keep one, or without an account.
        if let Some(key) = here.key().map_err(refused)? {
            return Ok(Publisher::Own { here, key });
        }
        if !signed_in {
            return Err(refused("signed_out"));
        }
        if account_key.is_err() {
            // The person may have a key of their own. Their page does not go to another account on a guess.
            return Err(refused(if connected { "settings_unread" } else { "offline" }));
        }
        let (origin, _) = normalize_service_endpoints(&relay_url).map_err(|_| refused("unavailable"))?;
        Ok(Publisher::Bosun(WebsiteService { here, origin, account, device }))
    }

    /// Whether this computer keeps a key of its own.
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

    /// What `publish_website` would send. No file leaves this computer.
    pub async fn preview_publish(&self, thread_id: &str, artifact_id: &str, version: u64) -> Result<PublishPreview, EngineError> {
        let publisher = self.publisher()?;
        if let Publisher::Bosun(service) = &publisher {
            service.check().await.map_err(refused)?;
        }
        self.preview_with(&publisher, thread_id, artifact_id, version).await.map(|(preview, _)| preview)
    }

    /// The preview, and the title of the artifact.
    async fn preview_with(
        &self, publisher: &Publisher<'_>, thread_id: &str, artifact_id: &str, version: u64,
    ) -> Result<(PublishPreview, String), EngineError> {
        let (meta, bytes) = self.load_live_artifact(thread_id, artifact_id).await.map_err(load_failure)?;
        if meta.version != version {
            return Err(refused("manifest_changed"));
        }
        let (files, skipped) = static_files(meta.kind, meta.entry.as_deref(), &bytes).map_err(refused)?;
        let artifact = [thread_id, artifact_id, &meta.sha256];
        let (mut preview, here) = match publisher {
            Publisher::Own { here, key } => (here.preview(key, artifact, meta.version, files, skipped), here),
            Publisher::Bosun(service) => (service.preview(artifact, meta.version, files, skipped), &service.here),
        };
        preview.url = here.published(&preview.digest).map_err(refused)?;
        preview.earlier = here.earlier(&preview.artifact, &preview.digest).map_err(refused)?;
        Ok((preview, meta.title))
    }

    /// Publishes what the preview with this digest showed, and answers the site's address.
    pub async fn publish_website(&self, thread_id: &str, artifact_id: &str, version: u64, digest: &str) -> Result<String, EngineError> {
        let desk = &self.inner.publishing;
        let _turn = desk.turn.try_lock().map_err(|_| refused("busy"))?;
        let show = |progress| *desk.progress.lock().unwrap_or_else(|e| e.into_inner()) = progress;
        show(None);
        let publisher = self.publisher()?;
        let (preview, title) = self.preview_with(&publisher, thread_id, artifact_id, version).await?;
        if preview.digest != digest {
            return Err(refused("manifest_changed"));
        }
        // It stops when another account or another key is used meanwhile.
        let name = publisher.name();
        let same = || self.publisher().is_ok_and(|now| now.name() == name);
        let report = |progress| show(Some(progress));
        let result = match &publisher {
            Publisher::Own { here, key } => here.publish(key, &preview, same, report).await,
            Publisher::Bosun(service) => service.publish(&preview, &title, same, report).await,
        };
        show(None);
        result.map_err(refused)
    }

    /// Takes down a site in the account of Bosun, also when the account has a key of its own by now.
    pub async fn withdraw_website(&self, digest: &str) -> Result<(), EngineError> {
        let _turn = self.inner.publishing.turn.try_lock().map_err(|_| refused("busy"))?;
        let (relay_url, account, device) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            (d.state.settings.relay_url.clone(), active_account_id(&d), d.identity.clone())
        };
        let (origin, _) = normalize_service_endpoints(&relay_url).map_err(|_| refused("unavailable"))?;
        WebsiteService { here: self.here_now()?, origin, account, device }.withdraw(digest).await.map_err(refused)
    }

    pub fn publish_progress(&self) -> Option<PublishProgress> {
        *self.inner.publishing.progress.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn without_an_account_the_person_is_told_to_sign_in() {
        let engine = ClientEngine::new_live(LiveEngineConfig {
            credentials: Arc::new(crate::credentials::MemoryCredentialStore::new()),
            ..Default::default()
        })
        .unwrap();
        for answer in [engine.preview_publish("thr_1", "art_1", 1).await.map(|_| ()), engine.publish_website("thr_1", "art_1", 1, "d").await.map(|_| ())] {
            assert!(matches!(answer, Err(EngineError::CommandRejected(code)) if code == "signed_out"));
        }
    }
}
