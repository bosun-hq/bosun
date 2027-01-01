//! Puts a site on here.now through the account service (`docs/protocol.md` §3.6.3). The service has the key and never gives it
//! out. This device signs each request, and the files go from here straight to the upload links.

use std::collections::HashMap;

use bosun_crypto::{b64u, canonical_bytes, ed25519_sign, random_bytes, sha256};
use bosun_protocol::DeviceIdentity;
use reqwest::{Response, Url};
use serde_json::{Value, json};

use crate::website_publish::{
    API_TIMEOUT, Code, HereNow, Hosted, PublishFile, PublishPreview, PublishProgress, State, UPLOAD_TIMEOUT, client, read,
};

const SITES: &str = "/v0/websites";
const FINALIZE: &str = "/v0/websites/finalize";
const DELETE: &str = "/v0/websites/delete";
const MAX_TITLE_UNITS: usize = 80;

/// The account service as one device of the account uses it.
pub(crate) struct WebsiteService<'a> {
    /// Keeps how far each site got.
    pub here: HereNow<'a>,
    pub origin: String,
    pub account: String,
    pub device: DeviceIdentity,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `Authorization: Bosun-Device …` (§3.6), as `packages/crypto/src/better-upload-client.ts` writes it.
fn authorization(account: &str, device: &DeviceIdentity, origin: &str, path: &str, body: &[u8], ts: i64, nonce: &str) -> Option<String> {
    let signed = json!({
        "v": 0, "t": "http_device_auth", "origin": origin, "method": "POST", "path": path, "account": account,
        "device": device.device, "ts": ts, "nonce": nonce, "bodySha256": b64u(&sha256(body)),
    });
    let sig = ed25519_sign(&device.sign_seed, &sha256(&canonical_bytes(&signed).ok()?));
    let token = json!({ "v": 0, "account": account, "device": device.device, "ts": ts, "nonce": nonce, "sig": b64u(&sig) });
    Some(format!("Bosun-Device {}", b64u(token.to_string().as_bytes())))
}

/// A server from before websites answers any address with a line of text, so only JSON counts.
fn refused(status: u16, body: &Value) -> Code {
    match status {
        200..=299 if !body.is_object() => "service_unavailable",
        404 => "service_unavailable",
        401 | 403 => "device_refused",
        413 => "too_large",
        429 => "rate_limited",
        _ => "service_failed",
    }
}

async fn answer(sent: Result<Response, reqwest::Error>) -> Result<(u16, Value), Code> {
    let mut response = sent.map_err(|_| "offline")?;
    let bytes = read(&mut response).await.ok_or("offline")?;
    Ok((response.status().as_u16(), serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
}

impl WebsiteService<'_> {
    fn is_loopback(&self) -> bool {
        self.origin.starts_with("http://")
    }

    async fn call(&self, path: &str, body: &Value) -> Result<(u16, Value), Code> {
        let bytes = body.to_string().into_bytes();
        let now = chrono::Utc::now().timestamp_millis();
        let auth = authorization(&self.account, &self.device, &self.origin, path, &bytes, now, &b64u(&random_bytes::<24>()))
            .ok_or("unavailable")?;
        let request = client(API_TIMEOUT, !self.is_loopback())?
            .post(format!("{}{path}", self.origin))
            .header("authorization", auth)
            .header("content-type", "application/json")
            .body(bytes);
        answer(request.send().await).await
    }

    /// Whether the service has websites. It learns nothing about the page.
    pub async fn check(&self) -> Result<(), Code> {
        let request = client(API_TIMEOUT, !self.is_loopback())?.get(format!("{}/v0/capabilities", self.origin));
        let (status, body) = answer(request.send().await).await?;
        match status {
            200..=299 if body["websites"] == true => Ok(()),
            200..=299 => Err("service_unavailable"),
            _ => Err(refused(status, &body)),
        }
    }

    pub fn preview(&self, artifact: [&str; 3], version: u64, files: Vec<PublishFile>, skipped: Vec<String>) -> PublishPreview {
        // No key has a line break, so this never names one.
        let service = format!("bosun\n{}", self.origin);
        PublishPreview { destination: "here.now · Bosun 的账户", account: "bosun", ..self.here.preview(&service, artifact, version, files, skipped) }
    }

    /// A server on this computer may hand out links to this computer.
    fn upload_link(&self, raw: &str) -> Option<Url> {
        self.here.address(raw, false).or_else(|| {
            let url = Url::parse(raw).ok()?;
            (self.is_loopback() && url.scheme() == "http" && url.host_str() == Some("127.0.0.1")).then_some(url)
        })
    }

    /// Asks for a version of the site with these files: its name there, the version, and the links of the files that it lacks.
    async fn prepare(&self, files: &[PublishFile], title: &str, known: Option<&str>) -> Result<(Hosted, String, Vec<(usize, Url)>), Code> {
        let listed: Vec<Value> = files
            .iter()
            .map(|file| json!({ "path": file.path, "size": file.size, "contentType": file.content_type, "hash": hex(&sha256(&file.bytes)) }))
            .collect();
        let mut units = 0;
        let title: String = title.chars().take_while(|c| { units += c.len_utf16(); units <= MAX_TITLE_UNITS }).collect();
        let mut body = json!({ "files": listed, "title": title });
        if let Some(site) = known {
            body["site"] = json!(site);
        }
        let (status, reply) = self.call(SITES, &body).await?;
        if !(200..300).contains(&status) || !reply.is_object() {
            return Err(refused(status, &reply));
        }
        let text = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned).ok_or("service_failed");
        let by_path: HashMap<&str, usize> = files.iter().enumerate().map(|(at, file)| (file.path.as_str(), at)).collect();
        let mut links = HashMap::new();
        for upload in reply["uploads"].as_array().ok_or("service_failed")? {
            let at = upload["path"].as_str().and_then(|path| by_path.get(path)).ok_or("service_failed")?;
            let url = upload["url"].as_str().and_then(|url| self.upload_link(url)).ok_or("service_failed")?;
            if links.insert(*at, url).is_some() {
                return Err("service_failed");
            }
        }
        let site = Hosted { hosted: text(&reply["site"])?, version: None, url: None };
        Ok((site, text(&reply["version"])?, links.into_iter().collect()))
    }

    /// Uploads the files of `preview` and answers the site's address. A site is public only after the last step, and that step
    /// can be repeated, so a lost answer never makes a second public page. `goes_on` is asked before each step.
    pub async fn publish(
        &self, preview: &PublishPreview, title: &str, goes_on: impl Fn() -> bool, progress: impl Fn(PublishProgress),
    ) -> Result<String, Code> {
        let PublishPreview { digest, files, artifact, .. } = preview;
        let total = files.len();
        if let Some(url) = self.here.published(digest)? {
            return Ok(url);
        }
        let known = match self.here.state(digest)? {
            Some(State::Hosted(site)) => Some(site),
            Some(_) => return Err("local_storage"),
            None => None,
        };
        let keep = |site: &Hosted| self.here.save(digest, &State::Hosted(site.clone()));
        let go = || if goes_on() { Ok(()) } else { Err("interrupted") };
        let (mut site, version) = match known {
            Some(Hosted { version: Some(version), hosted, .. }) => (Hosted { hosted, version: None, url: None }, version),
            known => {
                go()?;
                progress(PublishProgress { phase: "creating", uploaded: 0, total });
                let (mut site, version, links) = self.prepare(files, title, known.as_ref().map(|site| site.hosted.as_str())).await?;
                self.here.remember(artifact, digest)?;
                keep(&site)?;
                let there = total - links.len();
                for (sent, (at, url)) in links.into_iter().enumerate() {
                    go()?;
                    progress(PublishProgress { phase: "uploading", uploaded: there + sent, total });
                    self.upload(&files[at], url).await?;
                }
                site.version = Some(version.clone());
                keep(&site)?;
                site.version = None;
                (site, version)
            }
        };
        go()?;
        progress(PublishProgress { phase: "finalizing", uploaded: total, total });
        let (status, reply) = self.call(FINALIZE, &json!({ "site": site.hosted, "version": version })).await?;
        match status {
            200..=299 if reply.is_object() => {}
            // The service does not know the site any more.
            404 if reply["code"] == "not_found" => {
                self.here.forget(digest)?;
                return Err("finalize_retry");
            }
            // The next try asks for the files of the same site again.
            500.. => {
                keep(&site)?;
                return Err("finalize_retry");
            }
            _ => return Err(refused(status, &reply)),
        }
        let url = reply["url"].as_str().and_then(|url| self.here.address(url, true)).map(String::from).ok_or("finalize_retry")?;
        site.url = Some(url.clone());
        keep(&site)?;
        Ok(url)
    }

    async fn upload(&self, file: &PublishFile, url: Url) -> Result<(), Code> {
        let request = client(UPLOAD_TIMEOUT, !self.is_loopback())?.put(url).header("content-type", file.content_type).body(file.bytes.clone());
        match request.send().await.map_err(|_| "interrupted")?.status().as_u16() {
            200..=299 => Ok(()),
            413 => Err("too_large"),
            _ => Err("interrupted"),
        }
    }

    /// Takes the site down. Only the account of Bosun can, so the person cannot do it on here.now.
    pub async fn withdraw(&self, digest: &str) -> Result<(), Code> {
        let Some(State::Hosted(site)) = self.here.state(digest)? else { return Ok(()) };
        let (status, reply) = self.call(DELETE, &json!({ "site": site.hosted })).await?;
        match status {
            200..=299 if reply.is_object() => self.here.forget(digest),
            // A site that is gone answers as deleted. This one is a name from before the service changed its key, and the page
            // can still be public.
            404 if reply["code"] == "not_found" => Err("site_unknown"),
            _ => Err(refused(status, &reply)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::MemoryCredentialStore;
    use crate::website_publish::static_files;
    use bosun_protocol::{ArtifactKind, DeviceRole, create_device};
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[derive(Default)]
    struct Server {
        log: Vec<(String, Value)>,
        /// The next answers. `None` closes the connection after the request arrived.
        answers: VecDeque<Option<(u16, String)>>,
    }

    /// An account service that answers as it is told, and 200 to every upload.
    async fn server() -> (String, Arc<Mutex<Server>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(Server::default()));
        let shared = state.clone();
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
                // The proof of the device goes to the service, and never to the storage.
                assert_eq!(head.contains("Bosun-Device "), line.starts_with("POST"), "{line}");
                let upload = line.starts_with("PUT");
                let next = {
                    let mut state = shared.lock().unwrap();
                    state.log.push((line, serde_json::from_slice(&body).unwrap_or(Value::Null)));
                    if upload { Some((200, String::new())) } else { state.answers.pop_front().expect("an answer") }
                };
                let Some((status, answer)) = next else { continue };
                let reply = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}", answer.len());
                stream.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        (origin, state)
    }

    fn service<'a>(vault: &'a MemoryCredentialStore, origin: &str, account: &str) -> WebsiteService<'a> {
        let here = HereNow { vault, scope: HereNow::scope(account, "dev"), origin: None };
        WebsiteService { here, origin: origin.into(), account: account.into(), device: create_device(DeviceRole::Client) }
    }

    fn page(service: &WebsiteService<'_>, version: u64) -> PublishPreview {
        let (files, skipped) = static_files(ArtifactKind::Html, None, b"<p>").unwrap();
        service.preview(["thr", "art", "sha"], version, files, skipped)
    }

    fn json_answer(body: Value) -> Option<(u16, String)> {
        Some((200, body.to_string()))
    }

    #[tokio::test]
    async fn a_service_without_websites_is_told_from_one_that_is_away() {
        let (origin, state) = server().await;
        let vault = MemoryCredentialStore::new();
        let service = service(&vault, &origin, "acc");
        for (answer, expected) in [
            ((200, r#"{"attachments":true,"websites":true}"#), Ok(())),
            ((200, r#"{"attachments":true}"#), Err("service_unavailable")),
            ((200, "bosun-api\n"), Err("service_unavailable")),
            ((502, "<html>"), Err("service_failed")),
        ] {
            state.lock().unwrap().answers.push_back(Some((answer.0, answer.1.into())));
            assert_eq!(service.check().await, expected, "{answer:?}");
        }
        state.lock().unwrap().answers.push_back(None);
        assert_eq!(service.check().await, Err("offline"));

        // The same when it changes after the preview.
        let preview = page(&service, 1);
        for (status, body, expected) in [
            (200, "bosun-api\n", "service_unavailable"), (404, r#"{"code":"not_configured"}"#, "service_unavailable"), (401, r#"{"code":"unauthorized"}"#, "device_refused"),
            (403, r#"{"code":"revoked"}"#, "device_refused"), (413, "{}", "too_large"), (429, "{}", "rate_limited"), (502, "{}", "service_failed"),
        ] {
            state.lock().unwrap().answers.push_back(Some((status, body.into())));
            assert_eq!(service.publish(&preview, "t", || true, |_| {}).await, Err(expected), "{status} {body}");
        }
        assert!(!state.lock().unwrap().log.iter().any(|(line, _)| line.starts_with("PUT")));
    }

    #[tokio::test]
    async fn a_lost_answer_never_makes_a_second_site() {
        let (origin, state) = server().await;
        let vault = MemoryCredentialStore::new();
        let service = service(&vault, &origin, "acc");
        let preview = page(&service, 1);
        let prepared = |version: &str, files: &[&str]| {
            let uploads: Vec<Value> = files.iter().map(|path| json!({ "path": path, "url": format!("{origin}/up/{path}?sig=signed") })).collect();
            json_answer(json!({ "site": "calm-sun.mac", "version": version, "uploads": uploads }))
        };
        let live = || json_answer(json!({ "url": "https://calm-sun.here.now/" }));
        let run = || service.publish(&preview, "潮汐", || true, |_| {});
        // The service made the site live, and its answer got lost.
        state.lock().unwrap().answers.extend([prepared("v1", &["index.html"]), None]);
        assert_eq!(run().await, Err("offline"));
        // The same version again. This time the service fails.
        state.lock().unwrap().answers.push_back(Some((502, r#"{"code":"unavailable"}"#.into())));
        assert_eq!(run().await, Err("finalize_retry"));
        // So it asks for the files of the same site.
        state.lock().unwrap().answers.extend([prepared("v2", &[]), live()]);
        assert_eq!(run().await, Ok("https://calm-sun.here.now/".into()));
        assert_eq!(run().await, Ok("https://calm-sun.here.now/".into()));
        let log = std::mem::take(&mut state.lock().unwrap().log);
        let lines: Vec<&str> = log.iter().map(|(line, _)| line.as_str()).collect();
        assert_eq!(lines, [
            "POST /v0/websites", "PUT /up/index.html?sig=signed", "POST /v0/websites/finalize", "POST /v0/websites/finalize",
            "POST /v0/websites", "POST /v0/websites/finalize",
        ]);
        let sites: Vec<&Value> = log.iter().filter(|(line, _)| line.starts_with("POST")).map(|(_, body)| &body["site"]).collect();
        assert_eq!(sites, [&Value::Null, &json!("calm-sun.mac"), &json!("calm-sun.mac"), &json!("calm-sun.mac"), &json!("calm-sun.mac")]);
        assert_eq!(log[0].1["title"], "潮汐");
        assert_eq!(log[0].1["files"][0]["hash"].as_str().unwrap().len(), 64);
        // No signed link is kept.
        let kept = serde_json::to_string(&service.here.state(&preview.digest).unwrap()).unwrap();
        assert!(!kept.contains("signed"), "{kept}");

        // It stays when the service cannot take it down.
        state.lock().unwrap().answers.push_back(Some((502, "{}".into())));
        assert_eq!(service.withdraw(&preview.digest).await, Err("service_failed"));
        assert!(service.here.published(&preview.digest).unwrap().is_some());
        // Nor when the service does not know its name any more: that says nothing about the page.
        state.lock().unwrap().answers.push_back(Some((404, r#"{"code":"not_found"}"#.into())));
        assert_eq!(service.withdraw(&preview.digest).await, Err("site_unknown"));
        assert!(service.here.published(&preview.digest).unwrap().is_some());
        state.lock().unwrap().answers.push_back(json_answer(json!({ "deleted": true })));
        assert_eq!(service.withdraw(&preview.digest).await, Ok(()));
        assert_eq!(service.here.published(&preview.digest), Ok(None));
    }

    #[tokio::test]
    async fn a_site_of_an_earlier_version_can_still_be_found_and_taken_down() {
        let (origin, state) = server().await;
        let vault = MemoryCredentialStore::new();
        let service = service(&vault, &origin, "acc");
        let (first, second) = (page(&service, 1), page(&service, 2));
        let earlier = |preview: &PublishPreview| {
            let sites = service.here.earlier(&preview.artifact, &preview.digest).unwrap();
            sites.into_iter().map(|site| (site.digest, site.url)).collect::<Vec<_>>()
        };
        for (preview, name) in [(&first, "one"), (&second, "two")] {
            state.lock().unwrap().answers.extend([
                json_answer(json!({ "site": format!("{name}.mac"), "version": "v1", "uploads": [] })),
                json_answer(json!({ "url": format!("https://{name}.here.now/") })),
            ]);
            service.publish(preview, "t", || true, |_| {}).await.unwrap();
        }
        assert_eq!(earlier(&second), [(first.digest.clone(), "https://one.here.now/".to_owned())]);
        // Also with a key of one's own by now. Another artifact has nothing to do with it.
        let own = service.here.preview("synthetic-local-test-key", ["thr", "art", "sha"], 2, second.files.clone(), vec![]);
        assert_eq!(earlier(&own).len(), 2);
        assert_eq!(earlier(&service.preview(["thr", "other", "sha"], 1, second.files.clone(), vec![])), []);

        state.lock().unwrap().answers.push_back(json_answer(json!({ "deleted": true })));
        service.withdraw(&first.digest).await.unwrap();
        assert_eq!(state.lock().unwrap().log.last().unwrap().1["site"], "one.mac");
        assert_eq!(earlier(&second), []);
        assert!(service.here.published(&second.digest).unwrap().is_some());
    }

    #[tokio::test]
    async fn only_named_files_go_to_known_addresses_and_another_account_stops_it() {
        let (origin, state) = server().await;
        let vault = MemoryCredentialStore::new();
        let service = service(&vault, &origin, "acc");
        let preview = page(&service, 1);
        let good = format!("{origin}/up/index.html");
        for uploads in [
            json!([{ "path": "index.html", "url": "https://evil.example/x" }]),
            json!([{ "path": "index.html", "url": "http://a.r2.cloudflarestorage.com/x" }]),
            json!([{ "path": "other.html", "url": good }]),
            json!([{ "path": "index.html", "url": good }, { "path": "index.html", "url": good }]),
        ] {
            state.lock().unwrap().answers.push_back(json_answer(json!({ "site": "s.mac", "version": "v1", "uploads": uploads })));
            assert_eq!(service.publish(&preview, "t", || true, |_| {}).await, Err("service_failed"), "{uploads}");
        }
        state.lock().unwrap().answers.extend([
            json_answer(json!({ "site": "s.mac", "version": "v1", "uploads": [{ "path": "index.html", "url": good }] })),
            json_answer(json!({ "url": "https://calm-sun.here.now.evil.com/" })),
        ]);
        assert_eq!(service.publish(&preview, "t", || true, |_| {}).await, Err("finalize_retry"));
        let sent = state.lock().unwrap().log.len();
        assert_eq!(service.publish(&page(&service, 2), "t", || false, |_| {}).await, Err("interrupted"));
        assert_eq!(state.lock().unwrap().log.len(), sent);
        // Only a server on this computer names addresses on it.
        let remote = WebsiteService { origin: "https://relay.example".into(), ..self::service(&vault, &origin, "acc") };
        assert!(remote.upload_link(&good).is_none());
        assert!(remote.upload_link("https://a.b.r2.cloudflarestorage.com/x?sig=1").is_some());
    }

    #[test]
    fn a_preview_counts_for_one_account_one_version_and_one_service() {
        let vault = MemoryCredentialStore::new();
        let digest = |account: &str, origin: &str, version| page(&service(&vault, origin, account), version).digest;
        let first = digest("acc", "https://a.example", 1);
        assert_eq!(first, digest("acc", "https://a.example", 1));
        for other in [digest("other", "https://a.example", 1), digest("acc", "https://b.example", 1), digest("acc", "https://a.example", 2)] {
            assert_ne!(first, other);
        }
        let service = service(&vault, "https://a.example", "acc");
        let own = service.here.preview("synthetic-local-test-key", ["thr", "art", "sha"], 1, page(&service, 1).files, vec![]);
        assert_ne!(first, own.digest);
        assert_eq!((page(&service, 1).account, own.account), ("bosun", "own"));
    }
}
