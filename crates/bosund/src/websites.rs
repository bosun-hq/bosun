//! Puts the pages that agents make on here.now, so that they open from a link everywhere. The key is the one of
//! the account service (`POST /v0/websites`), or the user's own when the account has one. The files go from this
//! machine straight to the storage of here.now. What cannot be published is still an artifact in the thread.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use chrono::Utc;
use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config::write_private_file;
use crate::crypto::sha256_parts;
use crate::engine::EngineShared;
use crate::s3_storage::{
    create_device_http_auth_header, http_request_bytes, is_loopback_host, parse_http_url, BetterUploadConfig, HttpResponse,
};

pub(crate) const SETTING_FIELD: &str = "settings.publish.web";

const HERE_NOW: &str = "https://here.now";
const CACHE_FILE: &str = "websites.json";
const API_TIMEOUT: Duration = Duration::from_secs(40);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(120);
/// An agent waits this long for the address. Then it goes on with what it has.
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(150);
const MAX_REPLY_BYTES: usize = 16 * 1024 * 1024;
const PARALLEL_UPLOADS: usize = 6;

type Code = &'static str;

/// What the account chose: a website for every page unless it is off, and the user's own key when there is one.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Choice {
    auto: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key: Option<String>,
}

impl Choice {
    fn read(value: &Value) -> Self {
        if value.is_null() {
            return Self { auto: true, key: None };
        }
        let key = &value["key"];
        match (value["v"].as_u64(), value["auto"].as_bool()) {
            (Some(1), Some(auto)) if key.is_null() || key.as_str().is_some_and(is_key) => {
                Self { auto, key: key.as_str().map(str::to_owned) }
            }
            // Written by a newer version. Nothing goes public on a guess.
            _ => Self { auto: false, key: None },
        }
    }
}

fn is_key(key: &str) -> bool {
    (16..=256).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Default)]
struct State {
    account: String,
    at: Option<(u64, u64, String)>,
    /// None until the settings of the account were read once. Before that nobody knows whether it is off.
    choice: Option<Choice>,
    /// A setting came that this machine has no key for yet. It could be the one that says no.
    unread: bool,
}

pub(crate) struct Websites {
    file: PathBuf,
    state: Mutex<State>,
}

#[derive(Serialize, Deserialize)]
struct Cached {
    account: String,
    choice: Choice,
}

impl Websites {
    pub(crate) fn new(home: &std::path::Path) -> Self {
        let file = home.join(CACHE_FILE);
        let cached = std::fs::read(&file).ok().and_then(|bytes| serde_json::from_slice::<Cached>(&bytes).ok());
        let state = cached.map(|cached| State { account: cached.account, choice: Some(cached.choice), ..Default::default() });
        Self { file, state: Mutex::new(state.unwrap_or_default()) }
    }

    fn keep(&self, state: &State) {
        let Some(choice) = state.choice.clone() else { return };
        let bytes = serde_json::to_vec(&Cached { account: state.account.clone(), choice }).unwrap_or_default();
        if let Err(err) = write_private_file(&self.file, &bytes) {
            tracing::warn!(error = %err, "failed to keep the choice about websites");
        }
    }

    pub(crate) fn apply_setting(&self, account: &str, at: (u64, u64, String), value: &Value) {
        let mut state = self.state.lock().unwrap();
        if state.account != account {
            *state = State { account: account.to_owned(), ..Default::default() };
        }
        if state.at.as_ref().is_some_and(|known| &at <= known) {
            return;
        }
        state.at = Some(at);
        state.choice = Some(Choice::read(value));
        self.keep(&state);
    }

    pub(crate) fn setting_unread(&self) {
        self.state.lock().unwrap().unread = true;
    }

    /// All settings of the account were read. One that did not come up was never set.
    pub(crate) fn settings_read(&self, account: &str) {
        let mut state = self.state.lock().unwrap();
        let unread = std::mem::take(&mut state.unread);
        if state.account != account {
            *state = State { account: account.to_owned(), ..Default::default() };
        }
        if unread {
            return;
        }
        if state.choice.is_none() || state.at.is_none() {
            state.choice = Some(Choice::read(&Value::Null));
            self.keep(&state);
        }
    }

    pub(crate) fn forget_account(&self) {
        *self.state.lock().unwrap() = State::default();
        let _ = std::fs::remove_file(&self.file);
    }

    fn choice(&self, account: &str) -> Option<Choice> {
        let state = self.state.lock().unwrap();
        state.choice.clone().filter(|_| state.account == account)
    }
}

/// The site of an artifact, kept so that its next version gets the same address.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Website {
    /// The name of the site. With the key of the account service, what the service gave for it.
    pub site: String,
    pub url: String,
    pub own: bool,
}

pub(crate) struct SiteFile {
    pub path: String,
    pub content_type: &'static str,
    pub bytes: Vec<u8>,
}

fn content_type(path: &str) -> Option<&'static str> {
    Some(match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => return None,
    })
}

fn is_private(path: &str) -> bool {
    path.contains(['%', '?', '#', ':', '\\'])
        || path.split('/').any(|part| {
            let stem = part.split('.').next().unwrap_or_default().to_ascii_lowercase();
            stem.is_empty() || matches!(stem.as_str(), "credential" | "credentials" | "secret" | "secrets" | "id_rsa" | "id_ed25519")
        })
}

/// The files that may go public, with the entry as `index.html`, and how many stay here.
pub(crate) fn site_files(members: Vec<(String, Vec<u8>)>, entry: &str) -> Option<(Vec<SiteFile>, usize)> {
    if entry.contains('/') || (entry != "index.html" && members.iter().any(|(path, _)| path == "index.html")) {
        return None;
    }
    let mut left = 0;
    let mut files = Vec::new();
    for (path, bytes) in members {
        let Some(content_type) = content_type(&path).filter(|_| !is_private(&path)) else {
            left += 1;
            continue;
        };
        if path == entry && entry != "index.html" {
            // Pages of the site may link to the entry by its own name.
            files.push(SiteFile { path: "index.html".into(), content_type, bytes: bytes.clone() });
        }
        files.push(SiteFile { path, content_type, bytes });
    }
    files.iter().any(|file| file.path == "index.html").then_some((files, left))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A stand-in for here.now. Only a debug build looks for it.
fn own_origin() -> String {
    cfg!(debug_assertions)
        .then(|| std::env::var("BOSUN_TEST_HERENOW_ORIGIN").ok())
        .flatten()
        .unwrap_or_else(|| HERE_NOW.to_owned())
}

enum Service {
    Own { key: String, origin: String },
    Account(BetterUploadConfig),
}

struct Prepared {
    site: String,
    version: String,
    uploads: Vec<(String, String)>,
}

impl Service {
    fn own(&self) -> bool {
        matches!(self, Self::Own { .. })
    }

    async fn call(&self, method: &str, path: &str, body: &Value) -> Result<(u16, Value), Code> {
        let bytes = serde_json::to_vec(body).map_err(|_| "unavailable")?;
        let (origin, auth, insecure) = match self {
            Self::Own { key, origin } => (origin, format!("Bearer {key}"), origin != HERE_NOW),
            Self::Account(config) => {
                let now = Utc::now().timestamp_millis();
                let header = create_device_http_auth_header(
                    &config.account, &config.device, &config.signing_key_seed, method, path, &config.origin, &bytes, now, None,
                );
                (&config.origin, header.map_err(|_| "unavailable")?, config.allow_insecure_loopback)
            }
        };
        let url = parse_http_url(&format!("{origin}{path}"), false).map_err(|_| "unavailable")?;
        let mut headers =
            vec![("Content-Type".to_owned(), "application/json".to_owned()), ("Authorization".to_owned(), auth)];
        if self.own() {
            headers.push(("X-HereNow-Client".to_owned(), "bosun/bosund".to_owned()));
        }
        let insecure = insecure && is_loopback_host(&url.hostname);
        let HttpResponse { status, body, .. } =
            http_request_bytes(method, &url, &headers, Some(&bytes), insecure, MAX_REPLY_BYTES, API_TIMEOUT)
                .await
                .map_err(|_| "unavailable")?;
        Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null)))
    }

    fn refused(&self, status: u16, body: &Value) -> Code {
        match (self, status) {
            (Self::Own { .. }, 401 | 403) => "key_refused",
            (Self::Account(_), 404) if body["code"] != "not_found" => "not_configured",
            (_, 413) => "too_large",
            (_, 429) => "rate_limited",
            _ => "unavailable",
        }
    }

    async fn prepare(&self, files: &[SiteFile], title: &str, known: Option<&str>) -> Result<Prepared, Code> {
        let listed: Vec<Value> = files.iter().map(|file| {
            json!({ "path": file.path, "size": file.bytes.len(), "contentType": file.content_type, "hash": hex(&sha256_parts(&[&file.bytes])) })
        }).collect();
        let title: String = title.chars().scan(0, |units, c| {
            *units += c.len_utf16();
            (*units <= 80).then_some(c)
        }).collect();
        let mut body = json!({ "files": listed });
        let (status, reply) = match self {
            Self::Account(_) => {
                body["title"] = json!(title);
                if let Some(site) = known {
                    body["site"] = json!(site);
                }
                self.call("POST", "/v0/websites", &body).await?
            }
            Self::Own { .. } => {
                body["displayName"] = json!(title);
                let update = match known {
                    Some(slug) => Some(self.call("PUT", &format!("/api/v1/publish/{slug}"), &body).await?),
                    None => None,
                };
                match update {
                    // It was removed there, or belongs to an earlier key.
                    Some((403 | 404, _)) | None => self.call("POST", "/api/v1/publish", &body).await?,
                    Some(answer) => answer,
                }
            }
        };
        if !(200..300).contains(&status) {
            return Err(self.refused(status, &reply));
        }
        let (site, version, uploads) = match self {
            Self::Account(_) => (&reply["site"], &reply["version"], &reply["uploads"]),
            Self::Own { .. } => (&reply["slug"], &reply["upload"]["versionId"], &reply["upload"]["uploads"]),
        };
        let text = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned).ok_or("unavailable");
        let site = text(site)?;
        if self.own() && !is_slug(&site) {
            return Err("unavailable");
        }
        let uploads = uploads.as_array().ok_or("unavailable")?.iter()
            .map(|upload| Ok((text(&upload["path"])?, text(&upload["url"])?)))
            .collect::<Result<_, Code>>()?;
        Ok(Prepared { site, version: text(version)?, uploads })
    }

    /// The name of the host in `raw`, when it is one that here.now may send this machine to.
    fn allows(&self, raw: &str, suffix: &str) -> bool {
        let Ok(url) = parse_http_url(raw, true) else { return false };
        let test = match self {
            Self::Own { origin, .. } => origin != HERE_NOW,
            Self::Account(config) => config.allow_insecure_loopback,
        };
        (test && is_loopback_host(&url.hostname))
            || (url.scheme == "https" && url.port.is_none() && url.hostname.ends_with(suffix))
    }

    async fn upload(&self, file: &SiteFile, raw: &str) -> Result<(), Code> {
        if !self.allows(raw, ".r2.cloudflarestorage.com") {
            return Err("unavailable");
        }
        let url = parse_http_url(raw, true).map_err(|_| "unavailable")?;
        let headers = [("Content-Type".to_owned(), file.content_type.to_owned())];
        let insecure = is_loopback_host(&url.hostname);
        let sent = http_request_bytes("PUT", &url, &headers, Some(&file.bytes), insecure, 64 * 1024, UPLOAD_TIMEOUT).await;
        if sent.is_ok_and(|reply| (200..300).contains(&reply.status)) { Ok(()) } else { Err("unavailable") }
    }

    async fn publish(&self, files: &[SiteFile], title: &str, known: Option<&str>) -> Result<Website, Code> {
        let Prepared { site, version, uploads } = self.prepare(files, title, known).await?;
        // Files that the last version had already are not asked for.
        stream::iter(uploads.into_iter().map(|(path, url)| async move {
            let file = files.iter().find(|file| file.path == path).ok_or("unavailable")?;
            self.upload(file, &url).await
        }))
        .buffer_unordered(PARALLEL_UPLOADS)
        .try_collect::<Vec<()>>()
        .await?;
        let (status, reply) = match self {
            Self::Account(_) => self.call("POST", "/v0/websites/finalize", &json!({ "site": site, "version": version })).await?,
            Self::Own { .. } => {
                self.call("POST", &format!("/api/v1/publish/{site}/finalize"), &json!({ "versionId": version })).await?
            }
        };
        if !(200..300).contains(&status) {
            return Err(self.refused(status, &reply));
        }
        let url = if self.own() { &reply["siteUrl"] } else { &reply["url"] };
        let url = url.as_str().filter(|url| self.allows(url, ".here.now")).ok_or("unavailable")?.to_owned();
        Ok(Website { site, url, own: self.own() })
    }

    async fn delete(&self, site: &str) -> Result<(), Code> {
        let (status, reply) = match self {
            Self::Account(_) => self.call("POST", "/v0/websites/delete", &json!({ "site": site })).await?,
            Self::Own { .. } => self.call("DELETE", &format!("/api/v1/publish/{site}"), &json!({})).await?,
        };
        let gone = status == 404 && (self.own() || reply["code"] == "not_found");
        if gone || (200..300).contains(&status) { Ok(()) } else { Err(self.refused(status, &reply)) }
    }
}

fn is_slug(text: &str) -> bool {
    (1..=100).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

impl EngineShared {
    fn website_account(&self) -> Option<(BetterUploadConfig, Choice)> {
        let config = self.blob_backend.lock().unwrap().as_ref()?.better_upload.read().unwrap().clone()?;
        let choice = self.websites.choice(&config.account)?;
        Some((config, choice))
    }

    /// Puts `files` on the web when the account wants that. None when it does not, or there is no account.
    pub(crate) async fn publish_website(&self, files: &[SiteFile], title: &str, known: Option<&Website>) -> Option<Result<Website, Code>> {
        let (config, choice) = self.website_account().filter(|(_, choice)| choice.auto)?;
        let service = match choice.key {
            Some(key) => Service::Own { key, origin: own_origin() },
            None => Service::Account(config),
        };
        let known = known.filter(|known| known.own == service.own()).map(|known| known.site.as_str());
        let result = tokio::time::timeout(PUBLISH_TIMEOUT, service.publish(files, title, known)).await.unwrap_or(Err("unavailable"));
        if let Err(code) = result {
            tracing::warn!(code, own = service.own(), "a page did not get its website");
        }
        Some(result)
    }

    async fn delete_websites(&self) {
        for (thread, artifact, website) in self.artifacts.websites_to_delete() {
            let Some((config, choice)) = self.website_account() else { return };
            let service = match (website.own, choice.key) {
                (true, Some(key)) => Service::Own { key, origin: own_origin() },
                (false, _) => Service::Account(config),
                // The key is gone. Only its owner can remove the site now.
                (true, None) => continue,
            };
            match service.delete(&website.site).await {
                Ok(()) => self.artifacts.website_deleted(&thread, &artifact),
                Err(code) => tracing::warn!(code, %thread, "the website of a deleted artifact is still there"),
            }
        }
    }
}

/// Removes the websites of deleted artifacts, now and again when something changed.
pub(crate) fn spawn(shared: &Arc<EngineShared>) {
    let shared: Weak<EngineShared> = Arc::downgrade(shared);
    tokio::spawn(async move {
        while let Some(strong) = shared.upgrade() {
            strong.delete_websites().await;
            let changed = Arc::clone(&strong.websites_changed);
            drop(strong);
            tokio::select! {
                _ = changed.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(10 * 60)) => {}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_goes_public_before_the_account_was_asked_or_when_it_said_no() {
        let home = tempfile::tempdir().unwrap();
        let websites = Websites::new(home.path());
        let auto = |websites: &Websites| websites.choice("a").map(|choice| (choice.auto, choice.key));
        assert_eq!(auto(&websites), None);
        websites.setting_unread();
        websites.settings_read("a");
        assert_eq!(auto(&websites), None, "one of them could not be read");
        websites.settings_read("a");
        assert_eq!(auto(&websites), Some((true, None)));
        assert_eq!(websites.choice("b").map(|c| c.auto), None);

        let at = |wall| (wall, 0, "dev".to_owned());
        let key = "k".repeat(16);
        websites.apply_setting("a", at(2), &json!({ "v": 1, "auto": false, "key": key }));
        websites.apply_setting("a", at(1), &json!({ "v": 1, "auto": true }));
        websites.settings_read("a");
        assert_eq!(auto(&websites), Some((false, Some(key.clone()))));
        assert_eq!(auto(&Websites::new(home.path())), Some((false, Some(key))), "a restart keeps it");
        for unknown in [json!({ "v": 2, "auto": true }), json!({ "v": 1, "auto": true, "key": "short" }), json!("on")] {
            assert!(!Choice::read(&unknown).auto, "{unknown}");
        }
        websites.apply_setting("a", at(3), &Value::Null);
        assert_eq!(auto(&websites), Some((true, None)));
        websites.forget_account();
        assert_eq!(auto(&Websites::new(home.path())), None);
    }

    #[test]
    fn a_site_opens_at_index_html_and_keeps_secrets_here() {
        let member = |path: &str| (path.to_owned(), path.as_bytes().to_vec());
        let paths = |members: Vec<&str>, entry| {
            site_files(members.into_iter().map(member).collect(), entry)
                .map(|(files, left)| (files.into_iter().map(|file| file.path).collect::<Vec<_>>().join(" "), left))
        };
        assert_eq!(paths(vec!["a.css", "index.html"], "index.html"), Some(("a.css index.html".into(), 0)));
        assert_eq!(paths(vec![".env.js", "home.html", "notes.txt", "secrets.json"], "home.html"), Some(("index.html home.html".into(), 3)));
        assert_eq!(paths(vec!["docs/index.html"], "docs/index.html"), None);
        assert_eq!(paths(vec!["home.html", "index.html"], "home.html"), None);
    }

    #[test]
    fn only_addresses_of_here_now_are_used() {
        let own = |origin: &str| Service::Own { key: String::new(), origin: origin.into() };
        assert!(own(HERE_NOW).allows("https://calm-sun.here.now/", ".here.now"));
        assert!(own(HERE_NOW).allows("https://a.b.r2.cloudflarestorage.com/x?sig=1", ".r2.cloudflarestorage.com"));
        for url in ["http://calm-sun.here.now/", "https://calm-sun.here.now.evil.com/", "https://here.now/", "http://127.0.0.1:1/", "https://x.here.now:8443/"] {
            assert!(!own(HERE_NOW).allows(url, ".here.now"), "{url}");
        }
        assert!(own("http://127.0.0.1:1").allows("http://127.0.0.1:1/x", ".here.now"));
    }
}
