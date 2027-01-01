//! A server of the person's own that Codex or Claude Code sends its requests to instead of OpenAI or
//! Anthropic (docs/protocol.md §5.19). For Codex it has to speak the Responses API, for Claude Code the
//! Messages API. The key is only ever sent to the address it was saved with.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tracing::info;

use crate::engine::EngineShared;
use crate::protocol::{RuntimeId, RuntimeModel};
use crate::runtimes::catalog::is_valid_model_id;
use crate::runtimes::claude::{claude_launch_env, MANAGED_PROVIDER};
use crate::runtimes::codex::codex_launch_env;
use crate::secrets::SecretBytes;
use crate::usage_history::escape_curl_config_value;

/// What Codex calls the gateway. Its threads belong to the provider that they started with.
pub(crate) const PROVIDER: &str = "bosun";

const MAX_URL_BYTES: usize = 2048;
const MAX_MODELS: usize = 16;
/// Two of these and the refresh after them fit into the time that the clients wait.
const TEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_ANSWER_BYTES: u64 = 256 * 1024;
/// Gateways of many vendors describe each model at length.
const MAX_LIST_BYTES: u64 = 8 * 1024 * 1024;
const MAX_LISTED_MODELS: usize = 500;
const MAX_LISTED_ID_BYTES: usize = 32 * 1024;

pub(crate) const UNREACHABLE: &str = "gateway_unreachable";
pub(crate) const REFUSED_KEY: &str = "gateway_refused_key";
pub(crate) const REFUSED_REQUEST: &str = "gateway_refused_request";
pub(crate) const INCOMPATIBLE: &str = "gateway_incompatible";
pub(crate) const BUSY: &str = "gateway_busy";
pub(crate) const INVALID: &str = "gateway_invalid";
pub(crate) const INVALID_PATH: &str = "gateway_path_invalid";
/// The gateway has no list of models there, or an empty one.
pub(crate) const NO_LIST: &str = "gateway_no_models";
/// OpenAI or Anthropic does not take the key.
pub(crate) const KEY_REFUSED: &str = "key_refused";
/// They could not be asked, or did not say.
pub(crate) const KEY_UNCHECKED: &str = "key_unchecked";

/// Why a sign-in was refused.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub(crate) reason: &'static str,
    /// The status and the words of the gateway, without the key.
    pub(crate) detail: Option<String>,
}

impl From<&'static str> for Refusal {
    fn from(reason: &'static str) -> Self {
        Self { reason, detail: None }
    }
}

impl Refusal {
    fn of(reason: &'static str, answer: &Answer, key: &str) -> Self {
        // The words stay out of the log, which people pass on.
        info!(status = answer.status, reason, "a gateway refused a request");
        Self { reason, detail: Some(quote(answer, key)) }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Gateway {
    /// Without a slash at the end. Codex adds `/responses`, Claude Code `/v1/messages`.
    pub(crate) url: String,
    /// As the person typed them. The first one is the default.
    pub(crate) models: Vec<String>,
    /// Claude Code only: the key goes into `Authorization` instead of `x-api-key`.
    #[serde(default)]
    pub(crate) bearer: bool,
}

/// The key that a runtime is signed in with from the settings, and where it may go.
#[derive(Debug)]
pub(crate) struct SavedKey {
    pub(crate) key: SecretBytes,
    /// None for OpenAI or Anthropic.
    pub(crate) gateway: Option<Gateway>,
    /// Codex reads the key of a gateway from this file, because it would pass a variable on to commands.
    pub(crate) file: Option<PathBuf>,
}

impl SavedKey {
    fn text(&self) -> String {
        String::from_utf8_lossy(self.key.as_bytes()).into_owned()
    }

    /// What `claude` is started with. It then ignores an address or a key in the person's settings files, which
    /// would otherwise win and get this key, or replace it.
    pub(crate) fn claude_env(&self) -> HashMap<String, String> {
        let mut env = HashMap::from([(MANAGED_PROVIDER.to_owned(), "1".to_owned())]);
        let bearer = self.gateway.as_ref().is_some_and(|gateway| gateway.bearer);
        env.insert(if bearer { "ANTHROPIC_AUTH_TOKEN" } else { "ANTHROPIC_API_KEY" }.to_owned(), self.text());
        if let Some(gateway) = &self.gateway {
            env.insert("ANTHROPIC_BASE_URL".to_owned(), gateway.url.clone());
            // Claude Code asks for these by itself, for small tasks and for its own agents.
            for family in ["OPUS", "SONNET", "HAIKU"] {
                env.insert(format!("ANTHROPIC_DEFAULT_{family}_MODEL"), gateway.default_model().to_owned());
            }
        }
        env
    }

    /// What `codex app-server` is started with, if it is to use a gateway.
    pub(crate) fn codex_args(&self) -> Vec<String> {
        let (Some(gateway), Some(file)) = (&self.gateway, &self.file) else { return Vec::new() };
        // A JSON string is a TOML string too. Without a refresh, a turn that runs while the key changes can end.
        let text = |value: &str| json!(value).to_string();
        let provider = format!(
            "model_providers.{PROVIDER}={{name=\"Bosun\",base_url={},wire_api=\"responses\",auth={{command=\"/bin/cat\",args=[{}],refresh_interval_ms=0}}}}",
            text(&gateway.url),
            text(&file.to_string_lossy()),
        );
        let settings = [format!("model_provider=\"{PROVIDER}\""), format!("model={}", text(gateway.default_model())), provider];
        settings.into_iter().flat_map(|setting| ["-c".to_owned(), setting]).collect()
    }
}

impl Gateway {
    /// Reads what the person typed. `runtime` decides where the path ends.
    pub(crate) fn parse(runtime: RuntimeId, url: &str, models: &Value) -> Option<Self> {
        let url = Self::address(runtime, url)?;
        let models: Vec<String> = models.as_array()?.iter().map(|id| id.as_str().map(str::to_owned)).collect::<Option<_>>()?;
        let unique = models.iter().enumerate().all(|(at, id)| !models[..at].contains(id));
        let usable = (1..=MAX_MODELS).contains(&models.len()) && unique && models.iter().all(|id| is_valid_model_id(id));
        usable.then_some(Self { url, models, bearer: false })
    }

    fn address(runtime: RuntimeId, typed: &str) -> Option<String> {
        let url = usable_url(typed)?;
        // People copy the address with the part that Claude Code adds itself.
        let without = url.strip_suffix("/v1").filter(|_| runtime == RuntimeId::Claude);
        Some(without.map(str::to_owned).unwrap_or(url))
    }

    /// Asks the gateway at `url` which models it has. `path` is where the list is, if it is not at `/v1/models`.
    pub(crate) async fn list_models(
        runtime: RuntimeId, url: &str, path: Option<&str>, key: &SecretBytes,
    ) -> Result<Vec<String>, Refusal> {
        let url = Self::address(runtime, url).ok_or(INVALID)?;
        let list = list_url(&url, path.unwrap_or_default()).ok_or(INVALID_PATH)?;
        let key = String::from_utf8_lossy(key.as_bytes());
        let bearer = vec![format!("Authorization: Bearer {key}")];
        let (headers, env) = match runtime {
            RuntimeId::Claude => (vec!["anthropic-version: 2023-06-01".to_owned(), format!("x-api-key: {key}")], claude_launch_env()),
            _ => (bearer.clone(), codex_launch_env()),
        };
        let mut answer = send(&list, &headers, None, &env, MAX_LIST_BYTES).await.ok_or(UNREACHABLE)?;
        if runtime == RuntimeId::Claude && matches!(answer.status, 401 | 403) {
            answer = send(&list, &bearer, None, &env, MAX_LIST_BYTES).await.ok_or(UNREACHABLE)?;
        }
        match answer.status {
            200 => listed_models(&answer.body).ok_or(NO_LIST),
            401 | 403 => Err(REFUSED_KEY),
            402 | 429 | 500.. => Err(BUSY),
            _ => Err(NO_LIST),
        }.map_err(|reason| Refusal::of(reason, &answer, &key))
    }

    pub(crate) fn default_model(&self) -> &str {
        &self.models[0]
    }

    /// A conversation from before may name a model that only OpenAI or Anthropic has.
    pub(crate) fn model_for(&self, wanted: Option<&str>) -> String {
        wanted.filter(|wanted| self.models.iter().any(|id| id == wanted)).unwrap_or(self.default_model()).to_owned()
    }

    pub(crate) fn catalog(&self) -> Vec<RuntimeModel> {
        self.models.iter().enumerate().map(|(at, id)| RuntimeModel {
            id: id.clone(),
            label: id.clone(),
            description: None,
            default: (at == 0).then_some(true),
            efforts: None,
            default_effort: None,
            no_efforts: None,
            fast: None,
        }).collect()
    }

    /// The name and port of the server, for the clients.
    pub(crate) fn host(&self) -> &str {
        let rest = self.url.split_once("://").map_or(self.url.as_str(), |(_, rest)| rest);
        rest.split('/').next().unwrap_or(rest)
    }

    /// Sends one short message with the first model, the way the runtime would. Returns the gateway with
    /// the address and the header that worked.
    pub(crate) async fn test(&self, runtime: RuntimeId, key: &SecretBytes) -> Result<Self, Refusal> {
        let second = match runtime {
            // Some gateways take the key only as a token.
            RuntimeId::Claude => Self { bearer: true, ..self.clone() },
            // The version belongs to the address, and it is easily left out.
            _ => Self { url: format!("{}/v1", self.url), ..self.clone() },
        };
        let first = self.ask(runtime, key).await;
        let again = match (first.as_ref().map_err(|refusal| refusal.reason), runtime) {
            (Err(REFUSED_KEY), RuntimeId::Claude) => true,
            (Err(INCOMPATIBLE), RuntimeId::Codex) => !self.url.ends_with("/v1"),
            _ => false,
        };
        if !again {
            return first.map(|()| self.clone());
        }
        second.ask(runtime, key).await.map(|()| second)
    }

    async fn ask(&self, runtime: RuntimeId, key: &SecretBytes) -> Result<(), Refusal> {
        let key = String::from_utf8_lossy(key.as_bytes());
        let model = self.default_model();
        let (path, mark, headers, body, env) = match runtime {
            RuntimeId::Claude => (
                "/v1/messages",
                "message_start",
                vec![
                    "anthropic-version: 2023-06-01".to_owned(),
                    if self.bearer { format!("Authorization: Bearer {key}") } else { format!("x-api-key: {key}") },
                ],
                json!({ "model": model, "max_tokens": 16, "stream": true,
                    "messages": [{ "role": "user", "content": "Reply with OK." }] }),
                claude_launch_env(),
            ),
            _ => (
                "/responses",
                "response.created",
                vec![format!("Authorization: Bearer {key}")],
                json!({ "model": model, "stream": true, "store": false, "instructions": "Reply with OK.",
                    "input": [{ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "OK?" }] }] }),
                codex_launch_env(),
            ),
        };
        let answer = send(&format!("{}{path}", self.url), &headers, Some(&body), &env, MAX_ANSWER_BYTES).await.ok_or(UNREACHABLE)?;
        judge(&answer, mark).map_err(|reason| Refusal::of(reason, &answer, &key))
    }
}

/// An address that a key may go to: encrypted, or on this machine or its private network. Without a slash at the end.
fn usable_url(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.len() > MAX_URL_BYTES || !raw.bytes().all(|b| b.is_ascii_graphic() && !b"?#\\\"<>^`{|}".contains(&b)) {
        return None;
    }
    let (scheme, rest) = raw.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let authority = authority.to_ascii_lowercase();
    let (host, port) = match authority.strip_prefix('[') {
        Some(inner) => inner.split_once(']')?,
        None => authority.split_at(authority.find(':').unwrap_or(authority.len())),
    };
    let port_fits = port.is_empty() || port.strip_prefix(':').is_some_and(|port| {
        port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok_and(|port| port > 0)
    });
    let name_fits = if authority.starts_with('[') {
        host.parse::<std::net::Ipv6Addr>().is_ok()
    } else {
        host.len() <= 253 && host.split('.').all(|label| {
            !label.is_empty() && label.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
    };
    let near = host == "localhost"
        || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
        || crate::direct_lan::is_private_direct_address(host);
    if !port_fits || !name_fits || !(scheme == "https" || (scheme == "http" && near)) {
        return None;
    }
    let path = path.trim_end_matches('/');
    let climbs = path.split('/').any(|part| matches!(part, "." | ".."));
    (!climbs).then(|| format!("{scheme}://{authority}{path}"))
}

/// Asks OpenAI or Anthropic whether they take `key`. It costs nothing, and does not tell whether the key has credit.
pub(crate) async fn check_official(runtime: RuntimeId, key: &SecretBytes) -> Result<(), &'static str> {
    let server = if runtime == RuntimeId::Claude { "https://api.anthropic.com" } else { "https://api.openai.com" };
    check_key(runtime, server, key).await
}

pub(super) async fn check_key(runtime: RuntimeId, server: &str, key: &SecretBytes) -> Result<(), &'static str> {
    let key = String::from_utf8_lossy(key.as_bytes());
    let (headers, env) = match runtime {
        RuntimeId::Claude => (vec!["anthropic-version: 2023-06-01".to_owned(), format!("x-api-key: {key}")], claude_launch_env()),
        _ => (vec![format!("Authorization: Bearer {key}")], codex_launch_env()),
    };
    let answer = send(&format!("{server}/v1/models"), &headers, None, &env, MAX_ANSWER_BYTES).await.ok_or(KEY_UNCHECKED)?;
    match answer.status {
        200 => Ok(()),
        // A restricted key of OpenAI may not list models, and still be good for messages.
        401 | 403 if answer.body.contains("Missing scopes") => Ok(()),
        401 => Err(KEY_REFUSED),
        _ => Err(KEY_UNCHECKED),
    }
}

/// Where the list of models is. The key goes there too, so it is always on the server of `url`. `path` continues
/// `url`, or is a whole address on the same server.
fn list_url(url: &str, path: &str) -> Option<String> {
    let path = path.trim();
    let (path, query) = path.split_once('?').map_or((path, None), |(path, query)| (path, Some(query)));
    let path = if path.is_empty() { "/v1/models" } else { path };
    let whole = if path.starts_with('/') {
        // The version may be in both.
        let base = if path.starts_with("/v1/") { url.strip_suffix("/v1").unwrap_or(url) } else { url };
        usable_url(&format!("{base}{path}"))?
    } else {
        usable_url(path)?
    };
    let server = |url: &str| url.splitn(4, '/').take(3).collect::<Vec<_>>().join("/");
    if server(&whole) != server(url) {
        return None;
    }
    match query {
        Some(query) if !query.bytes().all(|b| b.is_ascii_graphic() && !b"#\\\"<>^`{|}".contains(&b)) => None,
        Some(query) => Some(format!("{whole}?{query}")),
        None => Some(whole),
    }
}

/// Reads the list of OpenAI and Anthropic, `{ data: [{ id }] }`, and the shorter forms that some gateways have.
fn listed_models(body: &str) -> Option<Vec<String>> {
    let list: Value = serde_json::from_str(body).ok()?;
    let rows = [&list["data"], &list["models"], &list].into_iter().find_map(Value::as_array)?;
    let mut models: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut bytes = 0;
    for row in rows {
        let Some(id) = [row, &row["id"], &row["name"]].into_iter().find_map(Value::as_str) else { continue };
        if !is_valid_model_id(id) || !seen.insert(id) {
            continue;
        }
        bytes += id.len();
        if models.len() == MAX_LISTED_MODELS || bytes > MAX_LISTED_ID_BYTES {
            break;
        }
        models.push(id.to_owned());
    }
    (!models.is_empty()).then_some(models)
}

struct Answer {
    status: u16,
    body: String,
}

const MAX_QUOTE_CHARS: usize = 300;

/// The status of a refusal, and the message in it if there is one.
fn quote(answer: &Answer, key: &str) -> String {
    let status = format!("HTTP {}", answer.status);
    let message = message_in(&answer.body).unwrap_or_default();
    // Long enough to cut only what is not shown.
    let start: String = message.chars().take(4 * MAX_QUOTE_CHARS).collect();
    let clean = without_key(&start, key).split(|c: char| c.is_whitespace() || c.is_control()).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ");
    let short: String = clean.chars().take(MAX_QUOTE_CHARS).collect();
    match (short.is_empty(), short.len() < clean.len()) {
        (true, _) => status,
        (false, false) => format!("{status}: {short}"),
        (false, true) => format!("{status}: {short}…"),
    }
}

/// The error of an answer, or of an event in a stream.
fn message_in(body: &str) -> Option<String> {
    let parts = std::iter::once(body).chain(body.lines().filter_map(|line| line.strip_prefix("data:")));
    let told = parts.filter_map(|part| serde_json::from_str::<Value>(part).ok()).find_map(|told| {
        ["/error/message", "/response/error/message", "/message", "/detail", "/error", "/errors/0/message"]
            .into_iter()
            .find_map(|at| told.pointer(at)?.as_str().filter(|text| !text.trim().is_empty()).map(str::to_owned))
    });
    told.or_else(|| (!body.trim_start().starts_with(['<', '{', '[']) && !body.contains("data:")).then(|| body.to_owned()))
}

/// Takes out each part of `key` of some length, because a server may quote only a part of it.
fn without_key(text: &str, key: &str) -> String {
    const PART: usize = 8;
    let bytes = text.as_bytes();
    let mut secret = vec![false; bytes.len()];
    for part in key.as_bytes().windows(PART.min(key.len()).max(1)) {
        for (at, _) in bytes.windows(part.len()).enumerate().filter(|(_, here)| *here == part) {
            secret[at..at + part.len()].fill(true);
        }
    }
    let mut clean = String::new();
    for (at, c) in text.char_indices() {
        if !secret[at] {
            clean.push(c);
        } else if at == 0 || !secret[at - 1] {
            clean.push_str("***");
        }
    }
    clean
}

/// What an answer says about the gateway.
fn judge(answer: &Answer, mark: &str) -> Result<(), &'static str> {
    match answer.status {
        200 if answer.body.contains(mark) => Ok(()),
        401 | 403 => Err(REFUSED_KEY),
        402 | 429 | 500.. => Err(BUSY),
        // Without the model a gateway answers as it does without the whole path.
        404 if answer.body.contains("model") && serde_json::from_str::<Value>(&answer.body).is_ok() => Err(REFUSED_REQUEST),
        400 | 413 | 422 => Err(REFUSED_REQUEST),
        _ => Err(INCOMPATIBLE),
    }
}

/// `curl` knows the proxy and the certificates of this machine, as the runtimes do. It follows no redirect, and
/// gets the key through its input, where no other program sees it.
/// Without a `body` it reads.
async fn send(url: &str, headers: &[String], body: Option<&Value>, env: &HashMap<String, String>, limit: u64) -> Option<Answer> {
    let mut child = Command::new("curl")
        .args(["--disable", "--silent", "--no-buffer", "--include", "--globoff", "--suppress-connect-headers"])
        .args(["--proto", "=http,https", "--max-time", &TEST_TIMEOUT.as_secs().to_string(), "--config", "-"])
        .env_clear()
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut config = format!("url = {}\n", escape_curl_config_value(url));
    let of_body: &[&str] = if body.is_some() { &["Content-Type: application/json", "Accept: text/event-stream"] } else { &[] };
    for header in headers.iter().map(String::as_str).chain(of_body.iter().copied()) {
        config.push_str(&format!("header = {}\n", escape_curl_config_value(header)));
    }
    if let Some(body) = body {
        config.push_str(&format!("data-raw = {}\n", escape_curl_config_value(&body.to_string())));
    }
    let config = SecretBytes::new(config.into_bytes());
    let mut stdin = child.stdin.take()?;
    stdin.write_all(config.as_bytes()).await.ok()?;
    drop(stdin);
    let mut output = Vec::new();
    // A slow model is no reason to refuse a gateway that has begun to answer.
    let mut stdout = child.stdout.take()?.take(limit);
    let _ = tokio::time::timeout(TEST_TIMEOUT + Duration::from_secs(1), stdout.read_to_end(&mut output)).await;
    read_answer(&String::from_utf8_lossy(&output))
}

fn read_answer(output: &str) -> Option<Answer> {
    let mut rest = output;
    loop {
        let (head, body) = rest.split_once("\r\n\r\n").or_else(|| rest.split_once("\n\n"))?;
        let status = head.strip_prefix("HTTP/")?.split_whitespace().nth(1)?.parse().ok()?;
        if status >= 200 {
            return Some(Answer { status, body: body.to_owned() });
        }
        rest = body;
    }
}

/// Names the server in the rows of runtimes that use a gateway.
pub(crate) fn describe(shared: &EngineShared, inventory: &mut Value) {
    for row in inventory["runtimes"].as_array_mut().into_iter().flatten() {
        let Some(runtime) = row["id"].as_str().and_then(|id| id.parse::<RuntimeId>().ok()) else { continue };
        if row["apiKeyAuth"] != true {
            continue;
        }
        if let Some(gateway) = shared.machine_prefs.gateway_in_use(runtime) {
            row["apiKeyHost"] = json!(gateway.host());
        }
    }
}

/// Where the keys of gateways for Codex are. Each has a name of its own, so that a process that still runs
/// with an earlier address can't read a later key.
pub(crate) const KEY_FILE_PREFIX: &str = "codex-gateway-key-";

/// Deletes those files, except the one in use.
pub(crate) fn remove_key_files(home: &Path, except: Option<&Path>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(home)?.flatten() {
        let path = entry.path();
        if entry.file_name().to_string_lossy().starts_with(KEY_FILE_PREFIX) && Some(path.as_path()) != except {
            std::fs::remove_file(path)?;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn gateway(runtime: RuntimeId, url: &str) -> Option<Gateway> {
        Gateway::parse(runtime, url, &json!(["m1", "m2"]))
    }

    #[test]
    fn a_key_goes_only_to_an_encrypted_or_a_near_address() {
        let url = |runtime, raw: &str| gateway(runtime, raw).map(|gateway| gateway.url);
        for (raw, codex, claude) in [
            ("https://API.example.com/v1/", "https://api.example.com/v1", "https://api.example.com"),
            (" https://example.com ", "https://example.com", "https://example.com"),
            ("https://example.com:8443/a/V1", "https://example.com:8443/a/V1", "https://example.com:8443/a/V1"),
            ("http://127.0.0.1:4000/v1", "http://127.0.0.1:4000/v1", "http://127.0.0.1:4000"),
            ("http://localhost:4000", "http://localhost:4000", "http://localhost:4000"),
            ("http://192.168.1.5", "http://192.168.1.5", "http://192.168.1.5"),
            ("http://[::1]:80/x", "http://[::1]:80/x", "http://[::1]:80/x"),
        ] {
            assert_eq!(url(RuntimeId::Codex, raw).as_deref(), Some(codex));
            assert_eq!(url(RuntimeId::Claude, raw).as_deref(), Some(claude));
        }
        for raw in [
            "", "example.com", "http://example.com", "http://8.8.8.8", "http://127.0.0.1.example.com", "ftp://127.0.0.1",
            "https://", "https:///v1", "https://me:pw@example.com", "https://example.com?key=1", "https://example.com/#a",
            "https://example.com:0", "https://example.com:99999", "https://example.com:", "https://[::1", "https://a..b",
            "https://example.com/../v1", "https://exa mple.com", "https://example.com\"\nurl = \"http://evil",
        ] {
            assert_eq!(url(RuntimeId::Codex, raw), None, "{raw}");
        }
    }

    #[test]
    fn models_are_named_by_the_person() {
        let models = |models: Value| Gateway::parse(RuntimeId::Codex, "https://example.com", &models);
        for wrong in [json!([]), json!("m"), json!([1]), json!(["a b"]), json!([""]), json!(["a", "a"]), json!(vec!["a"; 17])] {
            assert_eq!(models(wrong.clone()), None, "{wrong}");
        }
        let gateway = models(json!(["big", "small"])).unwrap();
        let catalog: Vec<_> = gateway.catalog().into_iter().map(|model| (model.id, model.default)).collect();
        assert_eq!(catalog, [("big".to_owned(), Some(true)), ("small".to_owned(), None)]);
        for (wanted, expected) in [(None, "big"), (Some("small"), "small"), (Some("claude-opus-5-6"), "big")] {
            assert_eq!(gateway.model_for(wanted), expected);
        }
        assert_eq!(gateway.host(), "example.com");
    }

    #[test]
    fn an_answer_shows_what_is_wrong() {
        let judged = |output: &str| read_answer(output).ok_or(UNREACHABLE).and_then(|answer| judge(&answer, "message_start"));
        for (output, expected) in [
            ("HTTP/1.1 200 OK\r\nA: b\r\n\r\nevent: message_start\n", Ok(())),
            ("HTTP/1.1 100 Continue\r\n\r\nHTTP/2 200\r\n\r\ndata: {\"type\":\"message_start\"}", Ok(())),
            ("HTTP/1.1 200 OK\r\n\r\n<html>", Err(INCOMPATIBLE)),
            ("HTTP/1.1 302 Found\r\nLocation: https://example.com\r\n\r\n", Err(INCOMPATIBLE)),
            ("HTTP/1.1 404 Not Found\r\n\r\nno such model page", Err(INCOMPATIBLE)),
            ("HTTP/1.1 404 Not Found\r\n\r\n{\"error\":\"model not found\"}", Err(REFUSED_REQUEST)),
            ("HTTP/1.1 400 Bad Request\r\n\r\n{}", Err(REFUSED_REQUEST)),
            ("HTTP/1.1 401 Unauthorized\r\n\r\n", Err(REFUSED_KEY)),
            ("HTTP/1.1 429 Too Many\r\n\r\n", Err(BUSY)),
            ("HTTP/1.1 502 Bad Gateway\r\n\r\n", Err(BUSY)),
            ("", Err(UNREACHABLE)),
        ] {
            assert_eq!(judged(output), expected, "{output}");
        }
    }

    #[test]
    fn a_refusal_quotes_the_server_without_the_key() {
        let key = "sk-test-0123456789";
        let quoted = |status, body: &str| quote(&Answer { status, body: body.to_owned() }, key);
        for (body, expected) in [
            (r#"{"error":{"type":"x","message":"max_tokens is\n too low"}}"#, "HTTP 400: max_tokens is too low"),
            (r#"{"error":"no model"}"#, "HTTP 400: no model"),
            (r#"{"error":{"message":"Model \"m\" uses openai protocol"}}"#, r#"HTTP 400: Model "m" uses openai protocol"#),
            (r#"{"detail":"bad key sk-test-0123456789, or Bearer sk-test-0123456789."}"#, "HTTP 400: bad key ***, or Bearer ***."),
            (r#"{"message":"密钥 sk-test-01...23456789 无效"}"#, "HTTP 400: 密钥 ***...*** 无效"),
            ("event: error\ndata: {\"error\":{\"message\":\"overloaded\"}}\n", "HTTP 400: overloaded"),
            ("upstream failed", "HTTP 400: upstream failed"),
            ("<html>sk-test-0123456789</html>", "HTTP 400"),
            (r#"{"key":"sk-test-0123456789"}"#, "HTTP 400"),
            ("", "HTTP 400"),
        ] {
            assert_eq!(quoted(400, body), expected, "{body}");
        }
        let long = quoted(422, &"字".repeat(5_000));
        assert_eq!(long, format!("HTTP 422: {}…", "字".repeat(MAX_QUOTE_CHARS)));
    }

    /// Answers each request with what `answer` makes of it, and returns the address.
    pub(crate) async fn server(answer: fn(&str) -> (u16, &'static str)) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut request = String::new();
                while !request.contains("\"model\":\"m1\"") && !(request.starts_with("GET ") && request.ends_with("\r\n\r\n")) {
                    let mut part = [0; 4096];
                    let read = stream.read(&mut part).await.unwrap();
                    assert!(read > 0, "{request}");
                    request.push_str(&String::from_utf8_lossy(&part[..read]));
                }
                let (status, body) = answer(&request);
                let response = format!("HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        format!("http://{address}")
    }

    #[tokio::test]
    async fn a_key_is_refused_only_by_a_clear_answer() {
        let key = SecretBytes::new(b"sk-test".to_vec());
        let openai = server(|request| {
            assert!(request.starts_with("GET /v1/models HTTP/1.1\r\n") && !request.contains("Content-Type"), "{request}");
            if request.contains("Authorization: Bearer sk-test\r\n") { (200, "{}") } else { (500, "") }
        }).await;
        assert_eq!(check_key(RuntimeId::Codex, &openai, &key).await, Ok(()));
        let anthropic = server(|request| if request.contains("x-api-key: sk-test\r\n") { (200, "{}") } else { (401, "") }).await;
        assert_eq!(check_key(RuntimeId::Claude, &anthropic, &key).await, Ok(()));
        let answers: [(fn(&str) -> (u16, &'static str), _); 6] = [
            (|_| (401, r#"{"error":{"code":"invalid_api_key"}}"#), Err(KEY_REFUSED)),
            (|_| (403, r#"{"error":"Missing scopes: api.model.read"}"#), Ok(())),
            (|_| (403, r#"{"error":{"code":"unsupported_country_region_territory"}}"#), Err(KEY_UNCHECKED)),
            (|_| (429, ""), Err(KEY_UNCHECKED)),
            (|_| (503, ""), Err(KEY_UNCHECKED)),
            (|_| (302, ""), Err(KEY_UNCHECKED)),
        ];
        for (answer, expected) in answers {
            assert_eq!(check_key(RuntimeId::Codex, &server(answer).await, &key).await, expected);
        }
        assert_eq!(check_key(RuntimeId::Codex, "http://127.0.0.1:1", &key).await, Err(KEY_UNCHECKED));
    }

    #[test]
    fn the_list_of_models_is_on_the_same_server() {
        for (url, path, expected) in [
            ("https://a.example.com", "", "https://a.example.com/v1/models"),
            ("https://a.example.com/v1", "", "https://a.example.com/v1/models"),
            ("https://a.example.com/v1", " /v1/models ", "https://a.example.com/v1/models"),
            ("https://a.example.com/v1", "/models", "https://a.example.com/v1/models"),
            ("https://a.example.com/openai/v1", "", "https://a.example.com/openai/v1/models"),
            ("https://a.example.com/x", "/list?version=1&all=true", "https://a.example.com/x/list?version=1&all=true"),
            ("https://a.example.com/x", "?limit=9", "https://a.example.com/x/v1/models?limit=9"),
            ("https://a.example.com/x/v1", "https://A.example.com/api/models", "https://a.example.com/api/models"),
            ("http://127.0.0.1:4000", "//b.example.com/models", "http://127.0.0.1:4000//b.example.com/models"),
        ] {
            assert_eq!(list_url(url, path).as_deref(), Some(expected), "{url} {path}");
        }
        for path in [
            "models", "https://b.example.com/v1/models", "http://a.example.com/v1/models", "https://a.example.com:8443/v1/models",
            "https://a.example.com.b.example.com/", "https://a.example.com@b.example.com/", "@b.example.com/models", ":8443/models", "/../models", "/a b",
            "/models#a", "/models?a=\"b", "/models?a\nurl=b",
        ] {
            assert_eq!(list_url("https://a.example.com", path), None, "{path}");
        }
    }

    #[test]
    fn a_list_of_models_is_read_in_its_usual_forms() {
        for body in [
            r#"{"object":"list","data":[{"id":"big","object":"model"},{"id":"a b"},{"id":"big"},{},{"id":"v/small"}]}"#,
            r#"{"models":[{"name":"big"},{"name":"v/small"}]}"#,
            r#"["big","v/small"]"#,
        ] {
            assert_eq!(listed_models(body).unwrap(), ["big", "v/small"], "{body}");
        }
        for body in ["", "<html>", "{}", r#"{"data":[]}"#, r#"{"data":[{"id":"big"}"#] {
            assert_eq!(listed_models(body), None, "{body}");
        }
        let many: Vec<String> = (0..600).map(|n| format!("m{n}")).collect();
        assert_eq!(listed_models(&json!(many).to_string()).unwrap().len(), MAX_LISTED_MODELS);
    }

    #[tokio::test]
    async fn a_gateway_says_which_models_it_has() {
        let key = SecretBytes::new(b"sk-test".to_vec());
        let list = |runtime, url: String, path: Option<&'static str>| {
            let key = &key;
            async move { Gateway::list_models(runtime, &url, path, key).await.map_err(|refusal| refusal.reason) }
        };
        let url = server(|request| {
            let bearer = request.contains("Authorization: Bearer sk-test\r\n");
            match request.split(' ').nth(1).unwrap() {
                "/v1/models" if bearer => (200, r#"{"data":[{"id":"big"}]}"#),
                "/v1/models" => (401, ""),
                "/other" if bearer => (200, r#"["small"]"#),
                "/moved" => (302, r#"["small"]"#),
                _ => (404, ""),
            }
        }).await;
        for runtime in [RuntimeId::Codex, RuntimeId::Claude] {
            assert_eq!(list(runtime, format!("{url}/v1"), None).await.unwrap(), ["big"]);
            assert_eq!(list(runtime, url.clone(), Some("/moved")).await, Err(NO_LIST));
            assert_eq!(list(runtime, url.clone(), Some("/none")).await, Err(NO_LIST));
            assert_eq!(list(runtime, url.clone(), Some("https://example.com/models")).await, Err(INVALID_PATH));
            assert_eq!(list(runtime, "http://example.com".into(), None).await, Err(INVALID));
            assert_eq!(list(runtime, "http://127.0.0.1:1".into(), None).await, Err(UNREACHABLE));
        }
        assert_eq!(list(RuntimeId::Codex, url, Some("/other")).await.unwrap(), ["small"]);
        let refused = server(|_| (401, "")).await;
        assert_eq!(list(RuntimeId::Claude, refused, None).await, Err(REFUSED_KEY));
    }

    #[tokio::test]
    async fn a_test_finds_the_header_and_the_path_that_work() {
        let key = SecretBytes::new(b"sk-\"test\\".to_vec());
        let bearer = server(|request| {
            assert!(request.starts_with("POST /v1/messages HTTP/1.1\r\n"), "{request}");
            if request.contains("Authorization: Bearer sk-\"test\\\r\n") { (200, "message_start") } else { (401, "") }
        }).await;
        let found = gateway(RuntimeId::Claude, &bearer).unwrap().test(RuntimeId::Claude, &key).await.unwrap();
        assert!(found.bearer && found.url == bearer);

        let plain = server(|request| if request.contains("x-api-key: sk-") { (200, "message_start") } else { (401, "") }).await;
        assert!(!gateway(RuntimeId::Claude, &plain).unwrap().test(RuntimeId::Claude, &key).await.unwrap().bearer);

        let versioned = server(|request| if request.starts_with("POST /v1/responses ") { (200, "response.created") } else { (404, "") }).await;
        for typed in [versioned.clone(), format!("{versioned}/v1/")] {
            let found = gateway(RuntimeId::Codex, &typed).unwrap().test(RuntimeId::Codex, &key).await.unwrap();
            assert_eq!(found.url, format!("{versioned}/v1"));
        }
        // It speaks Chat Completions only.
        let other = server(|request| if request.contains("/chat/completions") { (200, "") } else { (404, "") }).await;
        assert_eq!(gateway(RuntimeId::Codex, &other).unwrap().test(RuntimeId::Codex, &key).await.unwrap_err().reason, INCOMPATIBLE);
        let gone = gateway(RuntimeId::Codex, "http://127.0.0.1:1").unwrap();
        assert_eq!(gone.test(RuntimeId::Codex, &key).await, Err(UNREACHABLE.into()));
    }
}
