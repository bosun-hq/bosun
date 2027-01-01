//! Puts an HTML artifact or a static site on here.now, with the person's own key for that service. `website_service` does
//! it without one.
//! The key and the state of an upload stay in the system's credential store. An error is only ever one of the codes below:
//! neither the key nor a signed upload address gets into one.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Cursor;
use std::time::Duration;

use bosun_crypto::{b64u, sha256};
use bosun_protocol::ArtifactKind;
use reqwest::{Client, Method, Response, Url, redirect::Policy};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::artifact_host::{TarIndex, is_safe_rel_path};
use crate::credentials::{CredentialKey, CredentialStore};
use crate::live_records::{MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_SITE_ARCHIVE_BYTES};

pub(crate) type Code = &'static str;

const HOST: &str = "here.now";
const ORIGIN: &str = "https://here.now";
pub(crate) const API_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const UPLOAD_TIMEOUT: Duration = Duration::from_secs(300);
/// Holds the upload links of 2000 files.
const MAX_REPLY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishFile {
    pub path: String,
    pub size: usize,
    pub content_type: &'static str,
    #[serde(skip)]
    pub(crate) bytes: Vec<u8>,
}

/// A site of the same artifact in the account of Bosun: of another version, or from before the person had a key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EarlierSite {
    pub digest: String,
    pub url: String,
}

/// What the person confirms before anything leaves this computer.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishPreview {
    pub id: &'static str,
    pub destination: &'static str,
    /// Whose here.now account gets the site: `own` or `bosun`.
    pub account: &'static str,
    pub access: &'static str,
    pub files: Vec<PublishFile>,
    /// Files of the site that stay here: hidden ones, ones that look like secrets, and kinds that no page needs.
    pub skipped: Vec<String>,
    /// Binds the account, the artifact's version, the key or the service, and the files.
    pub digest: String,
    /// The address, when exactly this is on the web already.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Still public, and only this app can take them down.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub earlier: Vec<EarlierSite>,
    /// Names the artifact, whatever its version.
    #[serde(skip)]
    pub(crate) artifact: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PublishProgress {
    pub phase: &'static str,
    pub uploaded: usize,
    pub total: usize,
}

fn content_type(path: &str) -> Option<&'static str> {
    Some(match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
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
    path.contains(['%', '?', '#', ':'])
        || path.split('/').any(|part| {
            let stem = part.split('.').next().unwrap_or_default().to_ascii_lowercase();
            stem.is_empty() || matches!(stem.as_str(), "credential" | "credentials" | "secret" | "secrets" | "id_rsa" | "id_ed25519")
        })
}

/// The files to publish, and the paths of the ones that stay here.
pub(crate) fn static_files(kind: ArtifactKind, entry: Option<&str>, bytes: &[u8]) -> Result<(Vec<PublishFile>, Vec<String>), Code> {
    let file = |path: String, content_type, bytes: &[u8]| PublishFile { path, size: bytes.len(), content_type, bytes: bytes.to_vec() };
    let limit = if kind == ArtifactKind::Site { MAX_ARTIFACT_SITE_ARCHIVE_BYTES } else { MAX_ARTIFACT_FILE_BYTES };
    if bytes.len() as u64 > limit {
        return Err("too_large");
    }
    match kind {
        ArtifactKind::Html => return Ok((vec![file("index.html".into(), "text/html; charset=utf-8", bytes)], Vec::new())),
        ArtifactKind::Site => {}
        _ => return Err("unsupported_file"),
    }
    // The service opens `index.html` at the root of a site.
    let entry = entry.filter(|entry| !entry.contains('/') && is_safe_rel_path(entry)).ok_or("unsupported_file")?;
    let index = TarIndex::scan(&mut Cursor::new(bytes), bytes.len() as u64)
        .map_err(|error| if error.contains("exceeds") { "too_large" } else { "unsupported_file" })?;
    let mut files = BTreeMap::new();
    let mut skipped = Vec::new();
    for (path, span) in &index.members {
        let content = &bytes[span.offset as usize..(span.offset + span.len) as usize];
        match content_type(path).filter(|_| !is_private(path)) {
            Some(kind) => {
                let to = if path == entry { "index.html" } else { path };
                if files.insert(to.to_owned(), file(to.to_owned(), kind, content)).is_some() {
                    return Err("unsupported_file");
                }
            }
            None => skipped.push(path.clone()),
        }
    }
    let first = files.get("index.html").cloned().ok_or("unsupported_file")?;
    // Pages of the site may link to the entry by its own name.
    if entry != "index.html" {
        files.insert(entry.to_owned(), PublishFile { path: entry.to_owned(), ..first });
    }
    skipped.sort();
    Ok((files.into_values().collect(), skipped))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    version_id: String,
    uploads: Vec<Upload>,
    finalize_url: String,
}

#[derive(Deserialize)]
struct Upload {
    path: String,
    url: String,
    method: String,
    headers: Option<HashMap<String, String>>,
}

#[derive(Deserialize)]
struct Created {
    slug: String,
    upload: Plan,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Refreshed {
    Wrapped { upload: Plan },
    Plain(Plan),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Finalized {
    success: bool,
    site_url: String,
    current_version_id: String,
    publish_status: Option<PublishStatus>,
}

#[derive(Deserialize)]
struct PublishStatus {
    state: String,
}

/// How far a site got, so that a second try goes on with the same one.
#[derive(Serialize, Deserialize)]
pub(crate) struct Site {
    slug: String,
    version: String,
    done: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    url: Option<String>,
}

/// A site in the account of Bosun. A second try names it again, so there is never a second one.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Hosted {
    /// What the account service calls the site.
    pub hosted: String,
    /// Every file of this version is there. Only the service has to say that it is live.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum State {
    /// `"creating"`: the service was asked for a site, and nobody knows whether it made one.
    Asked(String),
    Site(Site),
    Hosted(Hosted),
}

/// The person's here.now account on this computer. `scope` names the Bosun account and this device.
pub(crate) struct HereNow<'a> {
    pub vault: &'a dyn CredentialStore,
    pub scope: String,
    pub origin: Option<String>,
}

impl HereNow<'_> {
    pub fn scope(account: &str, device: &str) -> String {
        b64u(&sha256(json!([account, device]).to_string().as_bytes()))
    }

    fn slot(&self, name: &str) -> CredentialKey {
        CredentialKey::WebsitePublish(format!("website-publish:{HOST}:{}:{name}", self.scope))
    }

    pub fn key(&self) -> Result<Option<Zeroizing<String>>, Code> {
        let Some(bytes) = self.vault.get_bytes(&self.slot("credential")).map_err(|_| "local_storage")? else { return Ok(None) };
        String::from_utf8(bytes.to_vec()).map(|key| Some(Zeroizing::new(key))).map_err(|_| "local_storage")
    }

    pub fn save_key(&self, value: &str) -> Result<(), Code> {
        let key = value.trim();
        if !(16..=256).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            return Err("invalid_credential_format");
        }
        self.vault.set_bytes(&self.slot("credential"), key.as_bytes()).map_err(|_| "local_storage")
    }

    pub fn delete_key(&self) -> Result<(), Code> {
        self.vault.delete(&self.slot("credential")).map_err(|_| "local_storage")
    }

    pub(crate) fn state(&self, digest: &str) -> Result<Option<State>, Code> {
        let Some(bytes) = self.vault.get_bytes(&self.slot(digest)).map_err(|_| "local_storage")? else { return Ok(None) };
        serde_json::from_slice(&bytes).map(Some).map_err(|_| "local_storage")
    }

    pub(crate) fn save(&self, digest: &str, state: &State) -> Result<(), Code> {
        let bytes = serde_json::to_vec(state).map_err(|_| "local_storage")?;
        self.vault.set_bytes(&self.slot(digest), &bytes).map_err(|_| "local_storage")
    }

    pub(crate) fn forget(&self, digest: &str) -> Result<(), Code> {
        self.vault.delete(&self.slot(digest)).map_err(|_| "local_storage")
    }

    /// The person looked: the service made no site when nobody knew.
    pub fn clear_unknown(&self, digest: &str) -> Result<(), Code> {
        match self.state(digest)? {
            Some(State::Asked(_)) => self.forget(digest),
            _ => Ok(()),
        }
    }

    pub fn preview(
        &self, key: &str, artifact: [&str; 3], version: u64, files: Vec<PublishFile>, skipped: Vec<String>,
    ) -> PublishPreview {
        let bound = json!([self.scope, HOST, artifact, version, b64u(&sha256(key.as_bytes())), files]);
        PublishPreview {
            id: HOST,
            destination: "here.now · 个人站点",
            account: "own",
            access: "public_link",
            digest: b64u(&sha256(bound.to_string().as_bytes())),
            files,
            skipped,
            url: None,
            earlier: Vec::new(),
            artifact: b64u(&sha256(json!([artifact[0], artifact[1]]).to_string().as_bytes())),
        }
    }

    /// The digests that `artifact` went to the account of Bosun under. Some of them may be gone.
    fn hosted(&self, artifact: &str) -> Result<Vec<String>, Code> {
        let Some(bytes) = self.vault.get_bytes(&self.slot(&format!("hosted:{artifact}"))).map_err(|_| "local_storage")? else { return Ok(Vec::new()) };
        serde_json::from_slice(&bytes).map_err(|_| "local_storage")
    }

    /// Keeps `digest` findable after the artifact got a new version.
    pub(crate) fn remember(&self, artifact: &str, digest: &str) -> Result<(), Code> {
        let mut known = self.hosted(artifact)?;
        if known.iter().any(|one| one == digest) {
            return Ok(());
        }
        known.retain(|one| !matches!(self.state(one), Ok(None)));
        known.push(digest.to_owned());
        let bytes = serde_json::to_vec(&known).map_err(|_| "local_storage")?;
        self.vault.set_bytes(&self.slot(&format!("hosted:{artifact}")), &bytes).map_err(|_| "local_storage")
    }

    /// What else of `artifact` is public in the account of Bosun.
    pub fn earlier(&self, artifact: &str, digest: &str) -> Result<Vec<EarlierSite>, Code> {
        let mut sites = Vec::new();
        for one in self.hosted(artifact)?.into_iter().filter(|one| one != digest) {
            if let Some(url) = self.published(&one)? {
                sites.push(EarlierSite { digest: one, url });
            }
        }
        Ok(sites)
    }

    /// The address of what was published under this digest.
    pub fn published(&self, digest: &str) -> Result<Option<String>, Code> {
        let url = match self.state(digest)? {
            Some(State::Site(Site { url, .. }) | State::Hosted(Hosted { url, .. })) => url,
            _ => None,
        };
        url.map(|url| self.address(&url, true).map(String::from).ok_or("local_storage")).transpose()
    }

    fn origin(&self) -> &str {
        self.origin.as_deref().unwrap_or(ORIGIN)
    }

    /// An address the service named, if it is one that it may name.
    pub(crate) fn address(&self, value: &str, site: bool) -> Option<Url> {
        let url = Url::parse(value).ok()?;
        let host = url.host_str()?;
        let suffix = if site { ".here.now" } else { ".r2.cloudflarestorage.com" };
        let known = self.origin.as_ref().is_some_and(|origin| url.origin().ascii_serialization() == *origin)
            || (url.scheme() == "https"
                && url.port().is_none()
                && host.strip_suffix(suffix).is_some_and(|name| !name.is_empty() && !(site && name.contains('.'))));
        let plain = url.username().is_empty() && url.password().is_none() && url.fragment().is_none();
        (known && plain && !(site && (url.query().is_some() || url.path() != "/"))).then_some(url)
    }

    fn client(&self, timeout: Duration) -> Result<Client, Code> {
        client(timeout, self.origin.is_none())
    }

    async fn api<T: DeserializeOwned>(&self, path: &str, key: &str, body: &Value, failure: Code) -> Result<T, Code> {
        let sent = self
            .client(API_TIMEOUT)?
            .post(format!("{}{path}", self.origin()))
            .bearer_auth(key)
            .header("x-herenow-client", "bosun/artifact-publish")
            .json(body)
            .send()
            .await;
        let mut response = sent.map_err(|_| failure)?;
        match response.status().as_u16() {
            200..=299 => {}
            401 | 403 => return Err("credentials_rejected"),
            413 => return Err("too_large"),
            _ => return Err(failure),
        }
        read(&mut response).await.and_then(|bytes| serde_json::from_slice(&bytes).ok()).ok_or(failure)
    }

    /// The upload links that are still needed, by path. A plan for anything else than this site and these files is refused.
    fn links(&self, plan: Plan, site: &Site, files: &[PublishFile]) -> Option<HashMap<String, Url>> {
        if plan.version_id != site.version || plan.finalize_url != format!("{}/api/v1/publish/{}/finalize", self.origin(), site.slug) {
            return None;
        }
        let by_path: HashMap<&str, &PublishFile> = files.iter().map(|file| (file.path.as_str(), file)).collect();
        let mut links = HashMap::new();
        for upload in plan.uploads {
            let file = by_path.get(upload.path.as_str())?;
            let same_type = |(name, value): (&String, &String)| name.eq_ignore_ascii_case("content-type") && value == file.content_type;
            if upload.method != "PUT" || !upload.headers.iter().flatten().all(same_type) {
                return None;
            }
            let url = self.address(&upload.url, false)?;
            if links.insert(upload.path, url).is_some() {
                return None;
            }
        }
        files.iter().all(|file| site.done.contains(&file.path) || links.contains_key(&file.path)).then_some(links)
    }

    async fn create(&self, key: &str, digest: &str, files: &[PublishFile]) -> Result<(Site, HashMap<String, Url>), Code> {
        self.save(digest, &State::Asked("creating".into()))?;
        let created: Created = match self.api("/api/v1/publish", key, &json!({ "files": files }), "create_unknown").await {
            Ok(created) => created,
            Err(code) => {
                // The service said no, so there is no site.
                if matches!(code, "credentials_rejected" | "too_large") {
                    self.forget(digest)?;
                }
                return Err(code);
            }
        };
        let named = (1..=100).contains(&created.slug.len()) && created.slug.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !named || created.upload.version_id.is_empty() {
            return Err("create_unknown");
        }
        let state = State::Site(Site { slug: created.slug, version: created.upload.version_id.clone(), done: Vec::new(), url: None });
        self.save(digest, &state)?;
        let State::Site(site) = state else { unreachable!() };
        let links = self.links(created.upload, &site, files).ok_or("interrupted")?;
        Ok((site, links))
    }

    /// Uploads the files of `preview` and answers the site's address. After a failure the next call goes on where this one stopped.
    /// `goes_on` is asked before each step.
    pub async fn publish(
        &self, key: &str, preview: &PublishPreview, goes_on: impl Fn() -> bool, progress: impl Fn(PublishProgress),
    ) -> Result<String, Code> {
        let PublishPreview { digest, files, .. } = preview;
        let total = files.len();
        let (mut site, mut links) = match self.state(digest)? {
            Some(State::Asked(_)) => return Err("create_unknown"),
            Some(State::Site(Site { url: Some(url), .. })) => {
                return self.address(&url, true).map(String::from).ok_or("local_storage");
            }
            Some(State::Site(site)) => (site, None),
            Some(State::Hosted(_)) => return Err("local_storage"),
            None => {
                progress(PublishProgress { phase: "creating", uploaded: 0, total });
                let (site, links) = self.create(key, digest, files).await?;
                (site, Some(links))
            }
        };
        let path = format!("/api/v1/publish/{}", site.slug);
        let done: HashSet<String> = site.done.iter().cloned().collect();
        for file in files.iter().filter(|file| !done.contains(&file.path)) {
            if links.is_none() {
                let (Refreshed::Wrapped { upload: plan } | Refreshed::Plain(plan)) =
                    self.api(&format!("{path}/uploads/refresh"), key, &json!({}), "interrupted").await?;
                links = Some(self.links(plan, &site, files).ok_or("interrupted")?);
            }
            if !goes_on() {
                return Err("interrupted");
            }
            progress(PublishProgress { phase: "uploading", uploaded: site.done.len(), total });
            let url = links.as_ref().and_then(|links| links.get(&file.path)).cloned().ok_or("interrupted")?;
            let request = self.client(UPLOAD_TIMEOUT)?.request(Method::PUT, url).header("content-type", file.content_type).body(file.bytes.clone());
            let response = request.send().await.map_err(|_| "interrupted")?;
            match response.status().as_u16() {
                200..=299 => {}
                413 => return Err("too_large"),
                _ => return Err("interrupted"),
            }
            site.done.push(file.path.clone());
            self.save(digest, &State::Site(Site { slug: site.slug.clone(), version: site.version.clone(), done: site.done.clone(), url: None }))?;
        }
        if !goes_on() {
            return Err("interrupted");
        }
        progress(PublishProgress { phase: "finalizing", uploaded: total, total });
        let reply: Finalized = self.api(&format!("{path}/finalize"), key, &json!({ "versionId": site.version }), "finalize_retry").await?;
        let live = reply.success && reply.current_version_id == site.version && reply.publish_status.is_some_and(|status| status.state == "live");
        let url = self.address(&reply.site_url, true).filter(|_| live).map(String::from).ok_or("finalize_retry")?;
        site.url = Some(url.clone());
        self.save(digest, &State::Site(site))?;
        Ok(url)
    }
}

pub(crate) fn client(timeout: Duration, https_only: bool) -> Result<Client, Code> {
    Client::builder().redirect(Policy::none()).https_only(https_only).timeout(timeout).build().map_err(|_| "unavailable")
}

pub(crate) async fn read(response: &mut Response) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > MAX_REPLY_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::MemoryCredentialStore;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const KEY: &str = "synthetic-local-test-key";

    fn tar(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        for (path, bytes) in files {
            let mut header = [0u8; 512];
            header[..path.len()].copy_from_slice(path.as_bytes());
            header[124..135].copy_from_slice(format!("{:011o}", bytes.len()).as_bytes());
            header[148..156].fill(b' ');
            header[156] = b'0';
            header[257..263].copy_from_slice(b"ustar\0");
            let sum: u32 = header.iter().map(|b| u32::from(*b)).sum();
            header[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
            out.extend_from_slice(&header);
            out.extend_from_slice(bytes);
            out.resize(out.len().next_multiple_of(512), 0);
        }
        out.resize(out.len() + 1024, 0);
        out
    }

    fn names(files: &[PublishFile]) -> Vec<&str> {
        files.iter().map(|file| file.path.as_str()).collect()
    }

    #[test]
    fn a_site_leaves_hidden_files_and_secrets_here_and_opens_at_index_html() {
        let archive = tar(&[
            ("home.html", b"<a href=about.html>"), ("about.html", b"about"), ("css/a.css", b"a{}"), (".env.js", b"x"),
            ("secrets.js", b"x"), ("notes.txt", b"x"), ("private/.keys/a.js", b"x"),
        ]);
        let (files, skipped) = static_files(ArtifactKind::Site, Some("home.html"), &archive).unwrap();
        assert_eq!(names(&files), ["about.html", "css/a.css", "home.html", "index.html"]);
        assert_eq!(files[2].bytes, files[3].bytes);
        assert_eq!(skipped, [".env.js", "notes.txt", "private/.keys/a.js", "secrets.js"]);
        assert_eq!(static_files(ArtifactKind::Site, Some("docs/index.html"), &archive).unwrap_err(), "unsupported_file");
        assert_eq!(static_files(ArtifactKind::Site, Some("missing.html"), &archive).unwrap_err(), "unsupported_file");
        assert_eq!(static_files(ArtifactKind::Markdown, None, b"# x").unwrap_err(), "unsupported_file");
        assert_eq!(names(&static_files(ArtifactKind::Html, None, b"<p>").unwrap().0), ["index.html"]);
    }

    #[test]
    fn only_addresses_of_the_service_are_used() {
        let vault = MemoryCredentialStore::new();
        let here = HereNow { vault: &vault, scope: "s".into(), origin: None };
        assert!(here.address("https://calm-sun.here.now/", true).is_some());
        assert!(here.address("https://a.b.r2.cloudflarestorage.com/x?sig=1", false).is_some());
        for (url, site) in [
            ("http://calm-sun.here.now/", true), ("https://calm-sun.here.now.evil.com/", true), ("https://calm-sun.here.now/x", true),
            ("https://u:p@calm-sun.here.now/", true), ("https://here.now/", true), ("https://evil.com/x", false),
            ("https://127.0.0.1/x", false), ("https://a.r2.cloudflarestorage.com:8443/x", false),
        ] {
            assert!(here.address(url, site).is_none(), "{url}");
        }
    }

    #[derive(Default)]
    struct Service {
        log: Vec<String>,
        fail: Vec<(&'static str, u16)>,
    }

    /// A here.now on this computer. `fail` answers the next request whose line starts so with a status.
    async fn service(files: Vec<String>) -> (String, Arc<Mutex<Service>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(Service::default()));
        let (shared, base) = (state.clone(), origin.clone());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    if stream.read(&mut byte).await.unwrap() == 0 { break }
                    head.push(byte[0]);
                }
                let head = String::from_utf8(head).unwrap();
                let length = head.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length: ").map(|n| n.parse::<usize>().unwrap()));
                let mut body = vec![0; length.unwrap_or(0)];
                stream.read_exact(&mut body).await.unwrap();
                let line = head.lines().next().unwrap().trim_end_matches(" HTTP/1.1").to_owned();
                // The key goes to the service, and never to the storage.
                assert_eq!(head.contains(&format!("Bearer {KEY}")), line.starts_with("POST"), "{line}");
                let status = {
                    let mut state = shared.lock().unwrap();
                    state.log.push(line.clone());
                    let failing = state.fail.iter().position(|(start, _)| line.starts_with(start));
                    failing.map_or(200, |at| state.fail.remove(at).1)
                };
                let uploads: Vec<Value> = files.iter().map(|path| json!({ "path": path, "method": "PUT", "url": format!("{base}/up/{path}?sig=signed") })).collect();
                let plan = json!({ "versionId": "v1", "uploads": uploads, "finalizeUrl": format!("{base}/api/v1/publish/calm-sun/finalize"), "expiresInSeconds": 3600 });
                let answer = if line.ends_with("/finalize") {
                    json!({ "success": true, "currentVersionId": "v1", "siteUrl": format!("{base}/"), "publishStatus": { "state": "live" } })
                } else {
                    json!({ "slug": "calm-sun", "upload": plan })
                }
                .to_string();
                let reply = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}", answer.len());
                stream.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        (origin, state)
    }

    #[tokio::test]
    async fn an_interrupted_publish_goes_on_with_the_same_site() {
        let (files, skipped) = static_files(ArtifactKind::Site, Some("index.html"), &tar(&[("index.html", b"i"), ("a.css", b"a"), ("b.js", b"b")])).unwrap();
        let (origin, state) = service(files.iter().map(|file| file.path.clone()).collect()).await;
        let vault = MemoryCredentialStore::new();
        let here = HereNow { vault: &vault, scope: "s".into(), origin: Some(origin.clone()) };
        assert_eq!(here.save_key("short"), Err("invalid_credential_format"));
        here.save_key(&format!(" {KEY}\n")).unwrap();
        // It stays out of iCloud Keychain.
        assert!(!here.slot("credential").is_synchronizable());
        let key = here.key().unwrap().unwrap();
        let preview = here.preview(&key, ["thr", "art", "sha"], 1, files, skipped);
        assert_ne!(preview.digest, here.preview(&key, ["thr", "art", "sha"], 2, preview.files.clone(), vec![]).digest);

        state.lock().unwrap().fail = vec![("PUT /up/b.js", 503), ("POST /api/v1/publish/calm-sun/finalize", 503)];
        let steps = Mutex::new(Vec::new());
        let run = || here.publish(&key, &preview, || true, |step| steps.lock().unwrap().push((step.phase, step.uploaded)));
        assert_eq!(run().await, Err("interrupted"));
        assert_eq!(run().await, Err("finalize_retry"));
        assert_eq!(run().await, Ok(format!("{origin}/")));
        // It is there already: nothing is sent.
        assert_eq!(run().await, Ok(format!("{origin}/")));
        assert_eq!(state.lock().unwrap().log, [
            "POST /api/v1/publish", "PUT /up/a.css?sig=signed", "PUT /up/b.js?sig=signed",
            "POST /api/v1/publish/calm-sun/uploads/refresh", "PUT /up/b.js?sig=signed", "PUT /up/index.html?sig=signed",
            "POST /api/v1/publish/calm-sun/finalize", "POST /api/v1/publish/calm-sun/finalize",
        ]);
        assert_eq!(steps.lock().unwrap()[..3], [("creating", 0), ("uploading", 0), ("uploading", 1)]);
        assert_eq!(here.publish(&key, &here.preview(&key, ["thr", "art", "sha"], 3, preview.files.clone(), vec![]), || false, |_| {}).await, Err("interrupted"));
    }

    #[tokio::test]
    async fn an_unknown_site_is_not_made_twice_and_a_refused_key_leaves_nothing() {
        let (files, _) = static_files(ArtifactKind::Html, None, b"<p>").unwrap();
        let (origin, state) = service(vec!["index.html".into()]).await;
        let vault = MemoryCredentialStore::new();
        let here = HereNow { vault: &vault, scope: "s".into(), origin: Some(origin.clone()) };
        let preview = here.preview(KEY, ["thr", "art", "sha"], 1, files, vec![]);
        state.lock().unwrap().fail = vec![("POST /api/v1/publish", 401), ("POST /api/v1/publish", 500)];
        let run = || here.publish(KEY, &preview, || true, |_| {});
        assert_eq!(run().await, Err("credentials_rejected"));
        assert_eq!(run().await, Err("create_unknown"));
        assert_eq!(run().await, Err("create_unknown"));
        assert_eq!(state.lock().unwrap().log.len(), 2);
        here.clear_unknown(&preview.digest).unwrap();
        assert_eq!(run().await, Ok(format!("{origin}/")));
        // Only an unknown one is forgotten.
        here.clear_unknown(&preview.digest).unwrap();
        assert_eq!(run().await, Ok(format!("{origin}/")));
        assert_eq!(state.lock().unwrap().log.iter().filter(|line| *line == "POST /api/v1/publish").count(), 3);
    }
}
