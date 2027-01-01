//! Signs Codex and Claude Code in from Bosun's settings (docs/protocol.md §5.19). Codex keeps a sign-in at
//! OpenAI itself, as after `codex login`. Claude Code takes a key only from its environment, so Bosun keeps that
//! one, and the key of a gateway for either of them (`MachinePreferencesStore::save_key`). What the CLI itself is
//! signed in with stays as it is.
//! No error here carries a word of a CLI, which could quote the key. Those of a gateway come without it.

use std::future::Future;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::task::AbortHandle;
use tracing::{info, warn};

use crate::config::user_home;
use crate::crypto::DeviceIdentity;
use crate::engine::{ask_agent, EngineShared};
use crate::native_history::codex_home;
use crate::protocol::RuntimeId;
use crate::runtimes::catalog::{read_rpc_response, write_json_line};
use crate::runtimes::codex::{codex_launch_env, CODEX_NO_TELEMETRY_ARGS};
use crate::runtimes::discovery::find_runtime_binary;
use crate::runtimes::gateway::{self, Gateway, Refusal};
use crate::secrets::{open_value, run_login, SecretBytes};

pub(crate) const RUNTIME_SIGN_IN: &str = "runtime_sign_in";

const MAX_TTL_MS: i64 = 120_000;
const MAX_KEY_BYTES: usize = 4096;
const START_TIMEOUT: Duration = Duration::from_secs(20);
/// How long OpenAI takes a device code.
const CODE_LIFETIME: Duration = Duration::from_secs(15 * 60);
/// How long the answer waits until the new sign-in is known.
const REFRESH_WAIT: Duration = Duration::from_secs(8);

/// The sign-in with ChatGPT that waits for the person. The lock keeps two sign-ins apart.
#[derive(Default)]
pub(crate) struct SignInCommand(tokio::sync::Mutex<Option<AbortHandle>>);

enum Method {
    ApiKey(SecretBytes),
    Environment,
    /// Codex only. The key has replaced its subscription sign-in.
    ChatGpt,
    /// A gateway. With `test`, nothing is saved.
    Custom { key: SecretBytes, gateway: Gateway, test: bool },
    /// Asks a gateway for its models. Nothing is saved.
    Models(ListRequest),
    /// Back to what the CLI itself is signed in with, which is still there.
    Own,
}

struct ListRequest {
    key: SecretBytes,
    url: String,
    path: Option<String>,
}

fn parse(body: &Value, identity: &DeviceIdentity, now: i64) -> Result<(RuntimeId, Method), &'static str> {
    let body = body.as_object().ok_or("invalid")?;
    let method = body.get("method").and_then(Value::as_str).ok_or("invalid")?;
    let known = |key: &String| {
        ["op", "ckpt", "runtime", "method", "expiresAt"].contains(&key.as_str())
            || (["api_key", "custom", "models"].contains(&method) && key == "sealed")
            || (method == "custom" && key == "test")
    };
    let runtime = match body.get("runtime").and_then(Value::as_str) {
        Some("codex") => RuntimeId::Codex,
        Some("claude") => RuntimeId::Claude,
        _ => return Err("invalid"),
    };
    if !body.keys().all(known) {
        return Err("invalid");
    }
    let expires = body.get("expiresAt").and_then(Value::as_i64).ok_or("invalid")?;
    if expires <= now {
        return Err("expired");
    }
    if expires - now > MAX_TTL_MS {
        return Err("invalid");
    }
    let sealed = || {
        let sealed = body.get("sealed").and_then(Value::as_str)?;
        open_value(identity, sealed, &identity.device, RUNTIME_SIGN_IN)
    };
    let method = match method {
        "api_key" => sealed().and_then(usable_key).map(Method::ApiKey).ok_or("invalid")?,
        "custom" => {
            let test = body.get("test").map_or(Some(false), Value::as_bool).ok_or("invalid")?;
            let (key, gateway) = read_gateway(runtime, &sealed().ok_or("invalid")?)?;
            Method::Custom { key, gateway, test }
        }
        "models" => Method::Models(read_list_request(&sealed().ok_or("invalid")?).ok_or("invalid")?),
        "environment" => Method::Environment,
        "chatgpt" if runtime == RuntimeId::Codex => Method::ChatGpt,
        "own" => Method::Own,
        _ => return Err("invalid"),
    };
    Ok((runtime, method))
}

/// The address and the key are sealed together, so that nobody on the way can send the key somewhere else.
fn read_gateway(runtime: RuntimeId, value: &SecretBytes) -> Result<(SecretBytes, Gateway), &'static str> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Typed {
        key: String,
        url: String,
        models: Value,
    }
    let typed: Typed = serde_json::from_slice(value.as_bytes()).map_err(|_| "invalid")?;
    let key = usable_key(SecretBytes::new(typed.key.into_bytes())).ok_or("invalid")?;
    Ok((key, Gateway::parse(runtime, &typed.url, &typed.models).ok_or(gateway::INVALID)?))
}

fn read_list_request(value: &SecretBytes) -> Option<ListRequest> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Typed {
        key: String,
        url: String,
        path: Option<String>,
    }
    let typed: Typed = serde_json::from_slice(value.as_bytes()).ok()?;
    Some(ListRequest { key: usable_key(SecretBytes::new(typed.key.into_bytes()))?, url: typed.url, path: typed.path })
}

/// Neither CLI looks at a key before its first message. Codex even saves an empty one.
fn usable_key(key: SecretBytes) -> Option<SecretBytes> {
    let bytes = key.as_bytes();
    (!bytes.is_empty() && bytes.len() <= MAX_KEY_BYTES && bytes.iter().all(u8::is_ascii_graphic)).then_some(key)
}

/// The key that the person set on this machine. A background service does not get what a shell profile
/// sets, so the login shell is asked too.
async fn environment_key(runtime: RuntimeId) -> Option<SecretBytes> {
    let names: &[&str] = match runtime {
        RuntimeId::Claude => &["ANTHROPIC_API_KEY"],
        _ => &["OPENAI_API_KEY", "CODEX_API_KEY"],
    };
    let own = names.iter().find_map(|name| std::env::var(name).ok().filter(|key| !key.is_empty()));
    let key = match own {
        Some(key) => key.into_bytes(),
        None => tokio::task::spawn_blocking(|| crate::login_path::shell_variable(names)).await.ok()??,
    };
    usable_key(SecretBytes::new(key))
}

/// Applies a verified `runtime_sign_in`. Returns what the answer carries.
pub(crate) async fn apply(shared: &Arc<EngineShared>, body: &Value) -> Result<Map<String, Value>, Refusal> {
    let (runtime, method) = parse(body, &shared.identity, Utc::now().timestamp_millis())?;
    if let Method::Models(ListRequest { key, url, path }) = &method {
        let models = Gateway::list_models(runtime, url, path.as_deref(), key).await?;
        return Ok(Map::from_iter([("models".to_owned(), json!(models))]));
    }
    let binary = find_runtime_binary(runtime, &user_home()).ok_or("runtime_unavailable")?;
    // A wrong address or model would only show in a conversation.
    let method = match method {
        Method::Custom { key, gateway, test } => {
            let gateway = gateway.test(runtime, &key).await?;
            if test {
                return Ok(Map::new());
            }
            Method::Custom { key, gateway, test }
        }
        method => method,
    };
    // So would a wrong key, and by then it would have replaced the sign-in of Codex.
    let method = match method {
        Method::Environment => Method::ApiKey(environment_key(runtime).await.ok_or("no_environment_key")?),
        method => method,
    };
    if let Method::ApiKey(key) = &method {
        gateway::check_official(runtime, key).await?;
    }
    let mut waiting = shared.sign_in_command.0.lock().await;
    let key = match method {
        Method::ChatGpt => {
            let (code, answer) = tokio::time::timeout(START_TIMEOUT, DeviceCode::ask(&binary))
                .await
                .ok()
                .flatten()
                .ok_or("sign_in_failed")?;
            let shared = Arc::clone(shared);
            let task = tokio::spawn(async move {
                match tokio::time::timeout(CODE_LIFETIME, code.confirmed()).await {
                    Ok(true) => match shared.machine_prefs.save_key(RuntimeId::Codex, None) {
                        Ok(()) => drop(tokio::spawn(signed_in(shared, RuntimeId::Codex))),
                        Err(err) => warn!(error = %err, "failed to leave the gateway of Codex"),
                    },
                    _ => info!("a sign-in of Codex with ChatGPT was not finished"),
                }
            });
            if let Some(earlier) = waiting.replace(task.abort_handle()) {
                earlier.abort();
            }
            return Ok(Map::from_iter([("signIn".to_owned(), answer)]));
        }
        Method::ApiKey(key) => Some((key, None)),
        Method::Environment | Method::Models(_) => unreachable!("handled above"),
        Method::Custom { key, gateway, .. } => Some((key, Some(gateway))),
        Method::Own => None,
    };
    let save = |saved| {
        shared.machine_prefs.save_key(runtime, saved).map_err(|err| {
            warn!(error = %err, %runtime, "failed to save a sign-in");
            "sign_in_failed"
        })
    };
    match key {
        // Codex keeps this one itself.
        Some((key, None)) if runtime == RuntimeId::Codex => {
            replace_codex_sign_in(&codex_home().join("auth.json"), run_login(&binary, key.as_bytes()), || save(None)).await?;
        }
        key => save(key)?,
    }
    // A code that the person confirms later would replace this sign-in.
    if runtime == RuntimeId::Codex {
        if let Some(earlier) = waiting.take() {
            earlier.abort();
        }
    }
    // It goes on when the answer no longer waits for it.
    let _ = tokio::time::timeout(REFRESH_WAIT, tokio::spawn(signed_in(Arc::clone(shared), runtime))).await;
    Ok(Map::new())
}

/// Runs `login`, which writes `file`, and then `finish`. If one of them fails, Codex has its earlier sign-in again.
/// A sign-in that Codex keeps in the keychain is not in `file`, and Codex changes that one in a single step.
async fn replace_codex_sign_in(
    file: &Path, login: impl Future<Output = bool>, finish: impl FnOnce() -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let read = || match std::fs::read(file) {
        Ok(bytes) => Ok(Some(SecretBytes::new(bytes))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    };
    let before = read().map_err(|err| {
        warn!(error = %err, "failed to read the sign-in of Codex before it is replaced");
        "sign_in_failed"
    })?;
    let result = if login.await { finish() } else { Err("sign_in_failed") };
    if result.is_err() {
        let same = read().is_ok_and(|now| now.as_ref().map(SecretBytes::as_bytes) == before.as_ref().map(SecretBytes::as_bytes));
        let restored = match before {
            _ if same => Ok(()),
            // The file may be a link to where the person keeps it.
            Some(before) => crate::prs::write_private(&file.canonicalize().unwrap_or_else(|_| file.to_owned()), before.as_bytes()),
            None => std::fs::remove_file(file),
        };
        if let Err(err) = restored {
            warn!(error = %err, "failed to restore the sign-in of Codex");
        }
    }
    result
}

/// The next message of each conversation is paid by the new sign-in, and the clients see it.
async fn signed_in(shared: Arc<EngineShared>, runtime: RuntimeId) {
    info!(runtime = %runtime, "signed in from the settings");
    if let Err(err) = shared.machine_prefs.let_sign_in_decide(runtime) {
        warn!(error = %err, "failed to save that the sign-in decides who pays");
    }
    // A running process never reads the sign-in again.
    shared.supervisor.retire(runtime).await;
    ask_agent(Arc::clone(&shared), runtime, true).await;
    shared.discovery_notify.notify_one();
}

/// A sign-in that ends when the person enters the code on OpenAI's page. Dropping it stops its process.
struct DeviceCode {
    _child: Child,
    _stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    login: String,
}

impl DeviceCode {
    async fn ask(binary: &Path) -> Option<(Self, Value)> {
        let mut child = Command::new(binary)
            .args(["app-server", "--listen", "stdio://"])
            .args(CODEX_NO_TELEMETRY_ARGS)
            .current_dir(user_home())
            .env_clear()
            .envs(codex_launch_env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        let mut stdin = child.stdin.take()?;
        let mut lines = BufReader::new(child.stdout.take()?).lines();
        let hello = json!({ "id": 1, "method": "initialize", "params": {
            "clientInfo": { "name": "Bosun", "title": "Bosun", "version": crate::VERSION },
            "capabilities": { "experimentalApi": true, "requestAttestation": false },
        } });
        write_json_line(&mut stdin, &hello).await.ok()?;
        read_rpc_response(&mut lines, 1).await.ok()?;
        write_json_line(&mut stdin, &json!({ "method": "initialized" })).await.ok()?;
        let start = json!({ "id": 2, "method": "account/login/start", "params": { "type": "chatgptDeviceCode" } });
        write_json_line(&mut stdin, &start).await.ok()?;
        let started = read_rpc_response(&mut lines, 2).await.ok()?;
        let text = |name: &str| started[name].as_str().map(str::trim).filter(|text| !text.is_empty() && text.len() <= 2048);
        let (login, url, code) = (text("loginId")?.to_owned(), text("verificationUrl")?, text("userCode")?);
        if !url.starts_with("https://") {
            return None;
        }
        let expires = Utc::now().timestamp_millis() + CODE_LIFETIME.as_millis() as i64;
        let answer = json!({ "url": url, "code": code, "expiresAt": expires });
        Some((Self { _child: child, _stdin: stdin, lines, login }, answer))
    }

    async fn confirmed(mut self) -> bool {
        while let Ok(Some(line)) = self.lines.next_line().await {
            let Ok(told) = serde_json::from_str::<Value>(&line) else { continue };
            if told["method"] == "account/login/completed" && told["params"]["loginId"] == self.login.as_str() {
                return told["params"]["success"] == true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{b64u, canonical_bytes, seal_box};
    use crate::crypto::DeviceRole;

    const KEY: &str = "sk-test-not-a-key";

    fn sealed(to: &DeviceIdentity, target: &str, purpose: &str, key: &str) -> String {
        let plain = canonical_bytes(&json!({ "request": target, "bind": purpose, "value": key })).unwrap();
        b64u(&seal_box(&to.box_public, &plain).unwrap())
    }

    #[test]
    fn only_a_fresh_command_with_a_key_sealed_for_this_sign_in_is_taken() {
        let me = crate::crypto::create_device(DeviceRole::Machine);
        let command = |method: &str, sealed: Option<String>, expires: i64| {
            let mut body = json!({ "op": RUNTIME_SIGN_IN, "runtime": "codex", "method": method, "expiresAt": expires });
            if let Some(sealed) = sealed {
                body["sealed"] = json!(sealed);
            }
            body
        };
        let refusal = |body: &Value| parse(body, &me, 1_000).err();
        let good = || Some(sealed(&me, &me.device, RUNTIME_SIGN_IN, KEY));

        let Ok((RuntimeId::Codex, Method::ApiKey(key))) = parse(&command("api_key", good(), 2_000), &me, 1_000) else { panic!() };
        assert_eq!(key.as_bytes(), KEY.as_bytes());
        for method in ["environment", "chatgpt"] {
            assert_eq!(refusal(&command(method, None, 2_000)), None);
            assert_eq!(refusal(&command(method, good(), 2_000)), Some("invalid"));
        }
        assert_eq!(refusal(&command("api_key", good(), 1_000)), Some("expired"));
        assert_eq!(refusal(&command("api_key", good(), 1_001 + MAX_TTL_MS)), Some("invalid"));
        for wrong in [
            None,
            Some(KEY.to_owned()),
            Some(sealed(&me, "dev_other", RUNTIME_SIGN_IN, KEY)),
            Some(sealed(&me, &me.device, "secret_provide", KEY)),
            Some(sealed(&me, &me.device, RUNTIME_SIGN_IN, " ")),
            Some(sealed(&me, &me.device, RUNTIME_SIGN_IN, "sk-a\nsk-b")),
        ] {
            assert_eq!(refusal(&command("api_key", wrong, 2_000)), Some("invalid"));
        }
        for (runtime, method, expected) in [
            ("claude", "environment", None),
            ("claude", "own", None),
            ("codex", "own", None),
            ("claude", "chatgpt", Some("invalid")),
            ("codex", "custom", Some("invalid")),
            ("agy", "environment", Some("invalid")),
        ] {
            let mut body = command(method, None, 2_000);
            body["runtime"] = json!(runtime);
            assert_eq!(refusal(&body), expected, "{runtime} {method}");
        }
    }

    #[test]
    fn the_address_of_a_gateway_comes_sealed_with_its_key() {
        let me = crate::crypto::create_device(DeviceRole::Machine);
        let command = |value: Value, test: Value| {
            let mut body = json!({ "op": RUNTIME_SIGN_IN, "runtime": "claude", "method": "custom", "expiresAt": 2_000,
                "sealed": sealed(&me, &me.device, RUNTIME_SIGN_IN, &value.to_string()) });
            if !test.is_null() {
                body["test"] = test;
            }
            parse(&body, &me, 1_000)
        };
        let good = json!({ "key": KEY, "url": "https://example.com/v1", "models": ["m"] });
        for (asked, expected) in [(json!(null), false), (json!(true), true)] {
            let Ok((RuntimeId::Claude, Method::Custom { key, gateway, test })) = command(good.clone(), asked) else { panic!() };
            assert_eq!((key.as_bytes(), gateway.url.as_str(), test), (KEY.as_bytes(), "https://example.com", expected));
        }
        for (field, value, expected) in [
            ("url", json!("http://example.com"), "gateway_invalid"),
            ("models", json!([]), "gateway_invalid"),
            ("key", json!("a b"), "invalid"),
            ("other", json!(1), "invalid"),
        ] {
            let mut wrong = good.clone();
            wrong[field] = value;
            assert_eq!(command(wrong, json!(null)).err(), Some(expected), "{field}");
        }
        assert_eq!(command(good, json!("yes")).err(), Some("invalid"));
    }

    #[test]
    fn a_list_of_models_is_asked_for_with_a_sealed_address() {
        let me = crate::crypto::create_device(DeviceRole::Machine);
        let read = |value: Value| {
            let body = json!({ "op": RUNTIME_SIGN_IN, "runtime": "codex", "method": "models", "expiresAt": 2_000,
                "sealed": sealed(&me, &me.device, RUNTIME_SIGN_IN, &value.to_string()) });
            match parse(&body, &me, 1_000) {
                Ok((RuntimeId::Codex, Method::Models(asked))) => Ok((asked.key.as_bytes().to_vec(), asked.url, asked.path)),
                Ok(_) => panic!(),
                Err(reason) => Err(reason),
            }
        };
        let url = "https://example.com";
        assert_eq!(read(json!({ "key": KEY, "url": url })), Ok((KEY.into(), url.into(), None)));
        assert_eq!(read(json!({ "key": KEY, "url": url, "path": "/models" })), Ok((KEY.into(), url.into(), Some("/models".into()))));
        for wrong in [json!({ "url": url }), json!({ "key": "", "url": url }), json!({ "key": KEY, "url": url, "models": ["m"] })] {
            assert_eq!(read(wrong), Err("invalid"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_has_its_earlier_sign_in_again_when_a_key_can_not_replace_it() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (kept, file, codex) = (dir.path().join("kept.json"), dir.path().join("auth.json"), dir.path().join("codex"));
        let run = |end: &str, saved: Result<(), &'static str>| {
            crate::test_program::write(&codex, format!("#!/bin/sh\n/bin/cat > '{}'\n{end}\n", file.display())).unwrap();
            let (codex, file) = (codex.clone(), file.clone());
            async move { replace_codex_sign_in(&file, run_login(&codex, KEY.as_bytes()), || saved).await }
        };
        for before in [Some("chatgpt"), None] {
            for (end, saved) in [("exit 1", Ok(())), ("exit 0", Err("sign_in_failed"))] {
                let _ = std::fs::remove_file(&file);
                if let Some(before) = before {
                    std::fs::write(&kept, before).unwrap();
                    std::os::unix::fs::symlink(&kept, &file).unwrap();
                }
                assert_eq!(run(end, saved).await, Err("sign_in_failed"));
                assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), before);
                if before.is_some() {
                    assert!(file.is_symlink());
                    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
                }
            }
        }
        run("exit 0", Ok(())).await.unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), KEY);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_device_code_counts_only_when_its_own_sign_in_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let codex = dir.path().join("codex");
        let run = |url: &str, end: &str| {
            crate::test_program::write(&codex, format!(r#"#!/bin/sh
read -r line; echo '{{"id":1,"result":{{}}}}'; read -r line; read -r line
case "$line" in *chatgptDeviceCode*) ;; *) exit 1;; esac
echo '{{"id":2,"result":{{"loginId":"mine","verificationUrl":"{url}","userCode":"AB-12"}}}}'
echo '{{"method":"account/login/completed","params":{{"loginId":"other","success":true}}}}'
{end}
"#)).unwrap();
            DeviceCode::ask(&codex)
        };
        let done = |ok: bool| format!(
            r#"echo '{{"method":"account/login/completed","params":{{"loginId":"mine","success":{ok}}}}}'"#
        );
        for (end, expected) in [(done(true), true), (done(false), false), (String::new(), false)] {
            let (code, answer) = run("https://auth.openai.com/codex/device", &end).await.unwrap();
            assert_eq!((&answer["url"], &answer["code"]), (&json!("https://auth.openai.com/codex/device"), &json!("AB-12")));
            assert_eq!(code.confirmed().await, expected);
        }
        assert!(run("http://example.com", "").await.is_none());
    }
}
