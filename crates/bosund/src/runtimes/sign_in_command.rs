//! Signs Codex and Claude Code in from Bosun's settings (docs/protocol.md §5.19). Codex keeps the sign-in
//! itself, as after `codex login`. Claude Code takes a key only from its environment, so Bosun keeps that one
//! (`MachinePreferencesStore::save_claude_key`) next to the subscription sign-in, which stays as it is.
//! No error here carries a word of a CLI, which could quote the key.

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
use crate::protocol::RuntimeId;
use crate::runtimes::catalog::{read_rpc_response, write_json_line};
use crate::runtimes::codex::{codex_launch_env, CODEX_NO_TELEMETRY_ARGS};
use crate::runtimes::discovery::find_runtime_binary;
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
    /// Claude Code only. Its subscription sign-in is still there.
    Subscription,
}

fn parse(body: &Value, identity: &DeviceIdentity, now: i64) -> Result<(RuntimeId, Method), &'static str> {
    let body = body.as_object().ok_or("invalid")?;
    let with_key = body.get("method").and_then(Value::as_str) == Some("api_key");
    let known = |key: &String| {
        ["op", "ckpt", "runtime", "method", "expiresAt"].contains(&key.as_str()) || (with_key && key == "sealed")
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
    let method = match body.get("method").and_then(Value::as_str) {
        Some("api_key") => {
            let sealed = body.get("sealed").and_then(Value::as_str).ok_or("invalid")?;
            let key = open_value(identity, sealed, &identity.device, RUNTIME_SIGN_IN).ok_or("invalid")?;
            usable_key(key).map(Method::ApiKey).ok_or("invalid")?
        }
        Some("environment") => Method::Environment,
        Some("chatgpt") if runtime == RuntimeId::Codex => Method::ChatGpt,
        Some("subscription") if runtime == RuntimeId::Claude => Method::Subscription,
        _ => return Err("invalid"),
    };
    Ok((runtime, method))
}

/// Neither CLI checks a key before its first message. Codex even saves an empty one.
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
pub(crate) async fn apply(shared: &Arc<EngineShared>, body: &Value) -> Result<Map<String, Value>, &'static str> {
    let (runtime, method) = parse(body, &shared.identity, Utc::now().timestamp_millis())?;
    let binary = find_runtime_binary(runtime, &user_home()).ok_or("runtime_unavailable")?;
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
                    Ok(true) => drop(tokio::spawn(signed_in(shared, RuntimeId::Codex))),
                    _ => info!("a sign-in of Codex with ChatGPT was not finished"),
                }
            });
            if let Some(earlier) = waiting.replace(task.abort_handle()) {
                earlier.abort();
            }
            return Ok(Map::from_iter([("signIn".to_owned(), answer)]));
        }
        Method::ApiKey(key) => Some(key),
        Method::Environment => Some(environment_key(runtime).await.ok_or("no_environment_key")?),
        Method::Subscription => None,
    };
    if runtime == RuntimeId::Claude {
        shared.machine_prefs.save_claude_key(key).map_err(|err| {
            warn!(error = %err, "failed to save the sign-in of Claude Code");
            "sign_in_failed"
        })?;
    } else {
        if !run_login(&binary, key.as_ref().ok_or("invalid")?.as_bytes()).await {
            return Err("sign_in_failed");
        }
        // A code that the person confirms later would replace the key.
        if let Some(earlier) = waiting.take() {
            earlier.abort();
        }
    }
    // It goes on when the answer no longer waits for it.
    let _ = tokio::time::timeout(REFRESH_WAIT, tokio::spawn(signed_in(Arc::clone(shared), runtime))).await;
    Ok(Map::new())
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
            ("claude", "subscription", None),
            ("claude", "chatgpt", Some("invalid")),
            ("codex", "subscription", Some("invalid")),
            ("agy", "environment", Some("invalid")),
        ] {
            let mut body = command(method, None, 2_000);
            body["runtime"] = json!(runtime);
            assert_eq!(refusal(&body), expected, "{runtime} {method}");
        }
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
