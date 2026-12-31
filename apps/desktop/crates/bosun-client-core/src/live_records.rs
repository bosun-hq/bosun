//! Validation of the verified `artifact` and `secret_request` record bodies a machine publishes,
//! and of the object-storage URL the relay hands out for an artifact download.
//!
//! The records arrive signed and decrypted, but their `data` is still machine-authored input:
//! everything the client later acts on (which object to download, how many bytes to expect,
//! which hash the plaintext must have, which request a secret answers) is checked here once, and
//! the engine only ever works from the checked values. The rules mirror
//! `packages/protocol/src/artifact.ts` (`parseArtifactRecord`) and the wire shape of
//! `apps/bosund/src/secrets`.

use std::net::{Ipv4Addr, Ipv6Addr};

use bosun_crypto::{is_blob_id, is_storage_id};
use bosun_protocol::ArtifactKind;
use reqwest::Url;
use serde_json::Value;

use crate::state::{SecretDelivery, SecretRequestStatus};

/// Plaintext ceiling of an `html` / `markdown` / `text` artifact (16 MiB).
pub const MAX_ARTIFACT_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// Plaintext ceiling of a `site` artifact's tar archive (52 MiB).
pub const MAX_ARTIFACT_SITE_ARCHIVE_BYTES: u64 = 52 * 1024 * 1024;
const MAX_ARTIFACT_SITE_FILES: u64 = 2_000;
const MAX_ARTIFACT_TITLE_UNITS: usize = 200;
const MAX_ARTIFACT_ENTRY_BYTES: usize = 512;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Everything needed to fetch and verify one version of an artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveArtifact {
    pub artifact: String,
    pub version: u64,
    pub title: String,
    pub kind: ArtifactKind,
    /// Plaintext length.
    pub bytes: u64,
    /// base64url SHA-256 of the plaintext.
    pub sha256: String,
    /// base64url SHA-256 of the BSB0 ciphertext, which is also the object's id.
    pub blob: String,
    pub file_key: String,
    /// Set when the object lives in the user's own object storage instead of the account relay.
    pub storage_id: Option<String>,
    /// `site` only: the HTML file to open.
    pub entry: Option<String>,
    /// `site` only: how many files it has.
    pub files: Option<u64>,
    /// Its page may send messages to the thread.
    pub replies: bool,
    /// The public address of this version.
    pub website: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArtifactRecord {
    Active(ActiveArtifact),
    Deleted {
        artifact: String,
        version: u64,
        title: String,
        kind: ArtifactKind,
        updated_at: i64,
    },
}

impl ArtifactRecord {
    pub fn artifact(&self) -> &str {
        match self {
            Self::Active(a) => &a.artifact,
            Self::Deleted { artifact, .. } => artifact,
        }
    }

    pub fn version(&self) -> u64 {
        match self {
            Self::Active(a) => a.version,
            Self::Deleted { version, .. } => *version,
        }
    }
}

fn safe_uint(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_u64).filter(|n| *n <= MAX_SAFE_INTEGER)
}

pub fn is_artifact_id(value: &str) -> bool {
    value.strip_prefix("art_").is_some_and(|rest| {
        (1..=96).contains(&rest.len())
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

fn has_control_char(value: &str) -> bool {
    value.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

fn valid_title(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= MAX_ARTIFACT_TITLE_UNITS
        && !has_control_char(value)
        && !value.trim().is_empty()
}

fn valid_entry_path(value: &str) -> bool {
    if value.is_empty()
        || value.len() > MAX_ARTIFACT_ENTRY_BYTES
        || value.starts_with('/')
        || value.ends_with('/')
        || value.contains(['\\', '?', '#'])
        || has_control_char(value)
    {
        return false;
    }
    if value
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return false;
    }
    let lower = value.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

fn artifact_kind(value: Option<&Value>) -> Option<ArtifactKind> {
    match value.and_then(Value::as_str)? {
        "html" => Some(ArtifactKind::Html),
        "markdown" => Some(ArtifactKind::Markdown),
        "text" => Some(ArtifactKind::Text),
        "site" => Some(ArtifactKind::Site),
        _ => None,
    }
}

/// An address that a person may open. Another one is left out, and the artifact still counts.
fn is_website_address(raw: &str) -> bool {
    raw.len() <= 2_048
        && url::Url::parse(raw).is_ok_and(|url| {
            url.scheme() == "https" && url.has_host() && url.username().is_empty() && url.password().is_none()
        })
}

/// Validates an `artifact` record body. Anything that does not satisfy the protocol is dropped
/// (`None`): a card is never shown for metadata the client could not safely act on.
pub fn parse_artifact_record(body: &Value) -> Option<ArtifactRecord> {
    if body.get("kind").and_then(Value::as_str) != Some("artifact") {
        return None;
    }
    let item = body.get("item").and_then(Value::as_str)?;
    if !is_artifact_id(item) {
        return None;
    }
    let status = body.get("status").and_then(Value::as_str)?;
    let d = body.get("data").filter(|v| v.is_object())?;
    if d.get("artifact").and_then(Value::as_str) != Some(item) {
        return None;
    }
    let version = safe_uint(d.get("version")).filter(|v| *v >= 1)?;
    let title = d.get("title").and_then(Value::as_str).filter(|t| valid_title(t))?;
    let kind = artifact_kind(d.get("artifactKind"))?;
    let updated_at = i64::try_from(safe_uint(d.get("updatedAt"))?).ok()?;

    match d.get("state").and_then(Value::as_str)? {
        "active" => {
            if status != "completed" || d.get("deletedBy").is_some() {
                return None;
            }
            let blob = d.get("blob").and_then(Value::as_str).filter(|v| is_blob_id(v))?;
            let file_key = d.get("fileKey").and_then(Value::as_str).filter(|v| is_blob_id(v))?;
            let sha256 = d.get("sha256").and_then(Value::as_str).filter(|v| is_blob_id(v))?;
            let storage_id = match d.get("storageId") {
                None => None,
                Some(raw) => Some(raw.as_str().filter(|v| is_storage_id(v))?.to_owned()),
            };
            let replies = d.get("replies").and_then(Value::as_bool)?;
            if replies && !matches!(kind, ArtifactKind::Html | ArtifactKind::Site) {
                return None;
            }
            let is_site = kind == ArtifactKind::Site;
            let (min, max) = if is_site {
                (1, MAX_ARTIFACT_SITE_ARCHIVE_BYTES)
            } else {
                (0, MAX_ARTIFACT_FILE_BYTES)
            };
            let bytes = safe_uint(d.get("bytes")).filter(|b| (min..=max).contains(b))?;
            let entry = if is_site {
                let entry = d.get("entry").and_then(Value::as_str).filter(|e| valid_entry_path(e))?;
                safe_uint(d.get("files")).filter(|n| (1..=MAX_ARTIFACT_SITE_FILES).contains(n))?;
                Some(entry.to_owned())
            } else {
                if d.get("entry").is_some() || d.get("files").is_some() {
                    return None;
                }
                None
            };
            Some(ArtifactRecord::Active(ActiveArtifact {
                artifact: item.to_owned(),
                version,
                title: title.to_owned(),
                kind,
                bytes,
                sha256: sha256.to_owned(),
                blob: blob.to_owned(),
                file_key: file_key.to_owned(),
                storage_id,
                entry,
                files: d.get("files").and_then(Value::as_u64),
                replies,
                website: d.get("website").and_then(Value::as_str).filter(|url| is_website_address(url)).map(str::to_owned),
                updated_at,
            }))
        }
        "deleted" => {
            if status != "cancelled" {
                return None;
            }
            let leftovers = [
                "blob", "fileKey", "sha256", "bytes", "entry", "files", "replies", "storageId",
            ];
            if leftovers.iter().any(|key| d.get(*key).is_some()) {
                return None;
            }
            Some(ArtifactRecord::Deleted {
                artifact: item.to_owned(),
                version,
                title: title.to_owned(),
                kind,
                updated_at,
            })
        }
        _ => None,
    }
}

/// A `secret_request` record as the card and the answering command need it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretRecord {
    pub item: String,
    /// The daemon's request id; every answer must repeat it together with `bind`.
    pub request: String,
    pub bind: String,
    pub label: String,
    /// Why the agent asks. Absent once the request is cancelled (the field then carries the
    /// cancellation code).
    pub reason: Option<String>,
    pub url: Option<String>,
    pub consumer_host: Option<String>,
    pub login_runtime: Option<String>,
    pub ttl_secs: Option<u64>,
    pub status: SecretRequestStatus,
    pub delivered_mode: Option<SecretDelivery>,
    pub expires_at: Option<u64>,
    pub delete_at: Option<u64>,
    pub cancel_reason: Option<String>,
}

/// Reads a `secret_request` record. Returns `None` when it lacks the request id or binding an
/// answer would need, so no card is shown that could not be answered.
pub fn parse_secret_request(body: &Value) -> Option<SecretRecord> {
    if body.get("kind").and_then(Value::as_str) != Some("secret_request") {
        return None;
    }
    let item = body.get("item").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let d = body.get("data").filter(|v| v.is_object())?;
    let request = d.get("request").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let bind = d.get("bind").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let raw_status = body.get("status").and_then(Value::as_str).unwrap_or("waiting");
    let raw_reason = d.get("reason").and_then(Value::as_str);
    let status = match raw_status {
        "waiting" => SecretRequestStatus::Pending,
        "completed" => SecretRequestStatus::Submitted,
        "deleted" => SecretRequestStatus::Deleted,
        "cancelled" if raw_reason == Some("deleted") => SecretRequestStatus::Deleted,
        _ => SecretRequestStatus::Cancelled,
    };
    // A cancelled record overwrites `reason` with its cancellation code.
    let reason = match raw_status {
        "cancelled" => None,
        _ => raw_reason.map(str::to_owned),
    };
    // Only http(s) links are ever offered as something to open.
    let url = d
        .get("url")
        .and_then(Value::as_str)
        .filter(|raw| {
            Url::parse(raw).is_ok_and(|u| matches!(u.scheme(), "https" | "http") && u.host().is_some())
        })
        .map(str::to_owned);
    Some(SecretRecord {
        item: item.to_owned(),
        request: request.to_owned(),
        bind: bind.to_owned(),
        label: d
            .get("label")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("SECRET")
            .to_owned(),
        reason,
        url,
        consumer_host: d.get("consumer").filter(|c| c.is_object()).map(|c| {
            c.get("host")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        }),
        login_runtime: d.get("login").filter(|l| l.is_object()).map(|l| {
            l.get("runtime")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        }),
        ttl_secs: safe_uint(d.get("ttlSec")),
        status,
        delivered_mode: d
            .pointer("/resolution/delivery")
            .and_then(Value::as_str)
            .and_then(SecretDelivery::from_wire),
        expires_at: safe_uint(d.get("expiresAt")),
        delete_at: safe_uint(d.pointer("/resolution/deleteAt")),
        cancel_reason: (raw_status == "cancelled").then(|| raw_reason.map(str::to_owned)).flatten(),
    })
}

/// Why a download URL was refused. The message never echoes the URL (it is a bearer link).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnsafeDownloadUrl;

fn is_metadata_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, d] = ip.octets();
    (a == 169 && b == 254)
        || (a == 100 && b == 100 && c == 100 && d == 200)
        || (a == 192 && b == 0 && c == 0 && d == 192)
        || a == 0
        || (a == 198 && (b == 18 || b == 19))
        || a >= 224
}

fn is_metadata_v6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() {
        return false;
    }
    let h = ip.segments();
    // Unspecified, IPv4-compatible, IPv4-mapped / translated: all can smuggle an IPv4 target.
    if h[..5] == [0, 0, 0, 0, 0] && (h[5] == 0 || h[5] == 0xffff) {
        return true;
    }
    if h[..4] == [0, 0, 0, 0] && h[4] == 0xffff && h[5] == 0 {
        return true;
    }
    (h[0] == 0x0064 && h[1] == 0xff9b)      // NAT64
        || h[0] == 0x2002                    // 6to4
        || (h[0] == 0x2001 && h[1] == 0)     // Teredo
        || (h[0] & 0xffc0) == 0xfe80         // link-local
        || (h[0] & 0xffc0) == 0xfec0         // site-local
        || (h[0] & 0xff00) == 0xff00         // multicast
        || (h[0] == 0xfd00 && h[1] == 0x0ec2) // AWS IMDS over IPv6
}

/// Checks the presigned object-storage URL the relay returned for a download before anything is
/// sent to it: HTTPS only (plain HTTP only to loopback, and only when the account service itself
/// is a loopback development server), no credentials or fragment, and never a cloud metadata or
/// link-local address. The response is additionally bounded and authenticated by the caller.
pub fn validate_blob_download_url(
    raw: &str,
    allow_insecure_loopback: bool,
) -> Result<Url, UnsafeDownloadUrl> {
    let url = Url::parse(raw).map_err(|_| UnsafeDownloadUrl)?;
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(UnsafeDownloadUrl);
    }
    let loopback = match url.host().ok_or(UnsafeDownloadUrl)? {
        url::Host::Domain(domain) => {
            let host = domain.trim_end_matches('.').to_ascii_lowercase();
            const METADATA_HOSTS: [&str; 6] = [
                "metadata",
                "metadata.google.internal",
                "metadata.goog",
                "instance-data",
                "metadata.azure.com",
                "metadata.aws.internal",
            ];
            if host.is_empty() || METADATA_HOSTS.contains(&host.as_str()) {
                return Err(UnsafeDownloadUrl);
            }
            host == "localhost"
        }
        url::Host::Ipv4(ip) => {
            if is_metadata_v4(ip) {
                return Err(UnsafeDownloadUrl);
            }
            ip.is_loopback()
        }
        url::Host::Ipv6(ip) => {
            if is_metadata_v6(ip) {
                return Err(UnsafeDownloadUrl);
            }
            ip.is_loopback()
        }
    };
    match url.scheme() {
        "https" => Ok(url),
        "http" if allow_insecure_loopback && loopback => Ok(url),
        _ => Err(UnsafeDownloadUrl),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn id32(fill: u8) -> String {
        bosun_crypto::b64u(&[fill; 32])
    }

    fn active_html() -> Value {
        json!({
            "item": "art_report", "kind": "artifact", "status": "completed", "ts": 5,
            "data": {
                "artifact": "art_report", "version": 2, "state": "active", "title": "Report",
                "artifactKind": "html", "bytes": 120, "sha256": id32(1), "blob": id32(2),
                "fileKey": id32(3), "replies": false, "updatedAt": 1_700_000_000_000u64,
            }
        })
    }

    #[test]
    fn accepts_a_well_formed_active_artifact() {
        let ArtifactRecord::Active(a) = parse_artifact_record(&active_html()).expect("valid") else {
            panic!("expected active");
        };
        assert_eq!((a.artifact.as_str(), a.version, a.bytes), ("art_report", 2, 120));
        assert_eq!(a.kind, ArtifactKind::Html);
        assert_eq!(a.storage_id, None);
        assert_eq!(a.entry, None);
    }

    #[test]
    fn keeps_only_an_address_that_can_be_opened() {
        let website = |url: &str| {
            let mut body = active_html();
            body["data"]["website"] = json!(url);
            match parse_artifact_record(&body) {
                Some(ArtifactRecord::Active(active)) => active.website,
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(website("https://calm-sun.here.now/").as_deref(), Some("https://calm-sun.here.now/"));
        for bad in ["http://calm-sun.here.now/", "javascript:alert(1)", "https://a:b@here.now/"] {
            assert_eq!(website(bad), None, "{bad}");
        }
    }

    #[test]
    fn rejects_artifact_metadata_that_breaks_the_protocol() {
        let cases: Vec<(&str, Box<dyn Fn(&mut Value)>)> = vec![
            ("item is not an artifact id", Box::new(|b| b["item"] = json!("itm_1"))),
            ("data.artifact differs", Box::new(|b| b["data"]["artifact"] = json!("art_other"))),
            ("version zero", Box::new(|b| b["data"]["version"] = json!(0))),
            ("blank title", Box::new(|b| b["data"]["title"] = json!("   "))),
            ("control char in title", Box::new(|b| b["data"]["title"] = json!("a\u{7}b"))),
            ("unknown kind", Box::new(|b| b["data"]["artifactKind"] = json!("exe"))),
            ("status not completed", Box::new(|b| b["status"] = json!("running"))),
            ("blob not canonical", Box::new(|b| b["data"]["blob"] = json!("abc"))),
            ("fileKey missing", Box::new(|b| { b["data"].as_object_mut().unwrap().remove("fileKey"); })),
            ("sha256 wrong type", Box::new(|b| b["data"]["sha256"] = json!(7))),
            ("oversized", Box::new(|b| b["data"]["bytes"] = json!(MAX_ARTIFACT_FILE_BYTES + 1))),
            ("entry on a non-site", Box::new(|b| b["data"]["entry"] = json!("index.html"))),
            ("replies missing", Box::new(|b| { b["data"].as_object_mut().unwrap().remove("replies"); })),
            ("bad storage id", Box::new(|b| b["data"]["storageId"] = json!("../x"))),
            ("deletedBy on active", Box::new(|b| b["data"]["deletedBy"] = json!("dev_1"))),
        ];
        for (label, mutate) in cases {
            let mut body = active_html();
            mutate(&mut body);
            assert_eq!(parse_artifact_record(&body), None, "{label}");
        }
    }

    #[test]
    fn site_artifacts_need_a_safe_html_entry() {
        let mut body = active_html();
        body["data"]["artifactKind"] = json!("site");
        body["data"]["entry"] = json!("docs/index.html");
        body["data"]["files"] = json!(3);
        let ArtifactRecord::Active(a) = parse_artifact_record(&body).expect("valid site") else {
            panic!("expected active");
        };
        assert_eq!(a.entry.as_deref(), Some("docs/index.html"));

        for bad in ["../index.html", "/index.html", "a//b.html", "index.js", "a\\b.html", "x.html?y"] {
            let mut body = body.clone();
            body["data"]["entry"] = json!(bad);
            assert_eq!(parse_artifact_record(&body), None, "{bad}");
        }
        let mut no_files = body.clone();
        no_files["data"].as_object_mut().unwrap().remove("files");
        assert_eq!(parse_artifact_record(&no_files), None);
    }

    #[test]
    fn deleted_artifacts_carry_no_object_reference() {
        let body = json!({
            "item": "art_report", "kind": "artifact", "status": "cancelled", "ts": 9,
            "data": {
                "artifact": "art_report", "version": 3, "state": "deleted", "title": "Report",
                "artifactKind": "markdown", "updatedAt": 10, "deletedBy": "dev_1",
            }
        });
        assert!(matches!(
            parse_artifact_record(&body),
            Some(ArtifactRecord::Deleted { version: 3, kind: ArtifactKind::Markdown, .. })
        ));
        let mut with_blob = body.clone();
        with_blob["data"]["blob"] = json!(id32(2));
        assert_eq!(parse_artifact_record(&with_blob), None);
    }

    #[test]
    fn secret_request_states_and_offers() {
        let waiting = json!({
            "item": "itm_s1", "kind": "secret_request", "status": "waiting", "ts": 1,
            "data": {
                "request": "sec_1", "bind": "bind_1", "label": "NPM_TOKEN", "reason": "publish",
                "consumer": { "kind": "http", "host": "registry.npmjs.org" }, "login": null,
                "ttlSec": 3600, "url": "https://www.npmjs.com/settings/tokens",
            }
        });
        let rec = parse_secret_request(&waiting).expect("valid");
        assert_eq!(rec.status, SecretRequestStatus::Pending);
        assert_eq!(rec.reason.as_deref(), Some("publish"));
        assert_eq!(rec.consumer_host.as_deref(), Some("registry.npmjs.org"));
        assert_eq!(rec.login_runtime, None);
        assert_eq!(rec.ttl_secs, Some(3600));
        assert!(rec.url.is_some());

        let mut done = waiting.clone();
        done["status"] = json!("completed");
        done["data"]["resolution"] = json!({ "by": "dev_c", "at": 2, "delivery": "use", "deleteAt": 3 });
        let rec = parse_secret_request(&done).expect("valid");
        assert_eq!(rec.status, SecretRequestStatus::Submitted);
        assert_eq!(rec.delivered_mode, Some(SecretDelivery::Use));

        let mut deleted = waiting.clone();
        deleted["status"] = json!("cancelled");
        deleted["data"]["reason"] = json!("deleted");
        let rec = parse_secret_request(&deleted).expect("valid");
        assert_eq!(rec.status, SecretRequestStatus::Deleted);
        assert_eq!(rec.reason, None, "a cancellation code is not the request's description");

        let mut declined = waiting.clone();
        declined["status"] = json!("declined");
        assert_eq!(parse_secret_request(&declined).unwrap().status, SecretRequestStatus::Cancelled);

        let mut script_url = waiting.clone();
        script_url["data"]["url"] = json!("javascript:alert(1)");
        assert_eq!(parse_secret_request(&script_url).unwrap().url, None);

        let mut unbound = waiting.clone();
        unbound["data"].as_object_mut().unwrap().remove("bind");
        assert_eq!(parse_secret_request(&unbound), None);
    }

    #[test]
    fn download_urls_must_be_https_and_never_internal() {
        assert!(validate_blob_download_url("https://bucket.s3.amazonaws.com/k?X-Amz-Signature=1", false).is_ok());
        for bad in [
            "http://bucket.s3.amazonaws.com/k",
            "https://user:pw@bucket.example/k",
            "https://bucket.example/k#frag",
            "https://169.254.169.254/latest/meta-data",
            "https://metadata.google.internal/x",
            "https://[fe80::1]/k",
            "https://[::ffff:169.254.169.254]/k",
            "https://[fd00:ec2::254]/k",
            "https://0.0.0.0/k",
            "file:///etc/passwd",
            "not a url",
        ] {
            assert!(validate_blob_download_url(bad, true).is_err(), "{bad}");
        }
        // Plain HTTP only to loopback, and only for a loopback development account service.
        assert!(validate_blob_download_url("http://127.0.0.1:9000/k", true).is_ok());
        assert!(validate_blob_download_url("http://localhost:9000/k", true).is_ok());
        assert!(validate_blob_download_url("http://127.0.0.1:9000/k", false).is_err());
        assert!(validate_blob_download_url("http://10.0.0.5:9000/k", true).is_err());
    }
}
