//! Which thread a command from an agent's shell belongs to. An agent may publish, send and start tasks for its own
//! thread only (`apps/bosund/src/artifacts/ipc.ts`). The process that calls says whose it is; the token in its
//! environment covers one that has left the agent's process tree.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use crate::crypto::{b64u, random_bytes};
use crate::ports::Launch;
use crate::relay::LocalIpcRequest;

/// Named so that no runtime takes it for a secret and keeps it from the shell.
pub(crate) const TOKEN_ENV: &str = "BOSUN_SESSION";

#[derive(Default)]
struct Sessions {
    /// Token by thread. It stays the same while the daemon runs, as agents live longer than a turn.
    tokens: HashMap<String, String>,
    /// Thread by the first process of its agent.
    agents: HashMap<u32, String>,
    /// The same processes with their start time, for the development ports.
    launches: HashMap<u32, Launch>,
}

static SESSIONS: LazyLock<Mutex<Sessions>> = LazyLock::new(Default::default);

pub(crate) fn token(thread: &str) -> String {
    let mut sessions = SESSIONS.lock().unwrap();
    sessions.tokens.entry(thread.to_owned()).or_insert_with(|| b64u(&random_bytes::<32>())).clone()
}

pub(crate) fn agent_started(pid: u32, thread: &str) {
    let launch = crate::ports::capture_launch(pid, thread);
    let mut sessions = SESSIONS.lock().unwrap();
    sessions.agents.insert(pid, thread.to_owned());
    sessions.launches.extend(launch.map(|launch| (pid, launch)));
}

pub(crate) fn agent_ended(pid: u32) {
    let mut sessions = SESSIONS.lock().unwrap();
    sessions.agents.remove(&pid);
    sessions.launches.remove(&pid);
}

/// Whether Bosun started this process as the agent of a thread.
pub(crate) fn is_agent(pid: u32) -> bool {
    SESSIONS.lock().unwrap().agents.contains_key(&pid)
}

pub(crate) fn launches() -> Vec<Launch> {
    SESSIONS.lock().unwrap().launches.values().cloned().collect()
}

/// The thread whose agent started `pid`, directly or through other processes.
pub(crate) fn thread_of_process(pid: u32) -> Option<String> {
    let agents = SESSIONS.lock().unwrap().agents.clone();
    let mut current = pid;
    for _ in 0..64 {
        if let Some(thread) = agents.get(&current) {
            return Some(thread.clone());
        }
        match crate::service::parent_pid(current) {
            Some(parent) if parent > 1 => current = parent,
            _ => break,
        }
    }
    // A process whose parent has ended still is in the agent's group.
    // SAFETY: `getpgid` has no preconditions.
    let group = unsafe { libc::getpgid(pid as libc::pid_t) };
    agents.get(&u32::try_from(group).ok()?).cloned()
}

/// Why the caller may not make this request.
pub(crate) fn refusal(pid: Option<u32>, token: Option<&str>, request: &LocalIpcRequest) -> Option<&'static str> {
    let own = match (pid.and_then(thread_of_process), token) {
        (Some(thread), _) => thread,
        (None, Some(token)) => {
            let sessions = SESSIONS.lock().unwrap();
            let Some((thread, _)) = sessions.tokens.iter().find(|(_, known)| *known == token) else {
                return Some("stale_session: Agent session is no longer active.");
            };
            thread.clone()
        }
        (None, None) => return None,
    };
    let named = match request {
        LocalIpcRequest::ArtifactPush { thread_id, .. }
        | LocalIpcRequest::ArtifactList { thread_id, .. }
        | LocalIpcRequest::ArtifactRemove { thread_id, .. }
        | LocalIpcRequest::TaskSend { thread_id, .. } => Some(thread_id),
        LocalIpcRequest::TaskSpawn { parent_thread, .. } => parent_thread.as_ref(),
        _ => None,
    };
    named.is_some_and(|named| *named != own).then_some("denied: Session token is bound to a different thread.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::{send_local_ipc, LocalIpcResponse};
    use std::process::Stdio;
    use std::sync::Arc;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    fn list(thread: &str) -> LocalIpcRequest {
        LocalIpcRequest::ArtifactList { thread_id: thread.into(), include_deleted: false }
    }

    #[test]
    fn a_token_names_one_thread() {
        let own = token("thr_token");
        assert_eq!(token("thr_token"), own);
        assert_eq!(refusal(None, Some(&own), &list("thr_token")), None);
        assert!(refusal(None, Some(&own), &list("thr_other")).unwrap().starts_with("denied: "));
        let send = LocalIpcRequest::TaskSend { thread_id: "thr_other".into(), text: "hi".into(), steer: false };
        assert!(refusal(None, Some(&own), &send).unwrap().starts_with("denied: "));
        assert_eq!(refusal(None, Some(&own), &LocalIpcRequest::Ping), None);
        assert!(refusal(None, Some("guessed"), &list("thr_token")).unwrap().starts_with("stale_session: "));
        assert_eq!(refusal(None, None, &list("thr_other")), None);
    }

    /// The agent's shell drops the token, so only the process tree tells.
    #[tokio::test]
    async fn an_agent_cannot_shed_its_thread() {
        let mut agent = tokio::process::Command::new("sh")
            .args(["-c", "sh -c 'sleep 60 & echo $!; wait'; true"])
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = agent.id().unwrap();
        agent_started(pid, "thr_tree");
        let mut line = String::new();
        let mut out = tokio::io::BufReader::new(agent.stdout.take().unwrap());
        out.read_line(&mut line).await.unwrap();
        let helper = line.trim().parse().unwrap();
        assert_eq!(thread_of_process(helper).as_deref(), Some("thr_tree"));
        assert!(refusal(Some(helper), None, &list("thr_other")).unwrap().starts_with("denied: "));
        assert!(refusal(Some(helper), Some(&token("thr_other")), &list("thr_other")).is_some());
        assert_eq!(refusal(Some(helper), None, &list("thr_tree")), None);
        agent_ended(pid);
        assert_eq!(thread_of_process(helper), None);
        unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
        agent.wait().await.unwrap();
    }

    #[tokio::test]
    async fn the_socket_checks_the_token() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("bosund.sock");
        let (_stop, stopped) = tokio::sync::watch::channel(false);
        let handler: crate::relay::LocalIpcHandler =
            Arc::new(|_| Box::pin(async { LocalIpcResponse::ok(serde_json::json!([])) }));
        let server = tokio::spawn(crate::relay::LocalPeerServer::new(&socket).serve(handler, stopped));
        while !socket.exists() {
            tokio::task::yield_now().await;
        }
        assert!(send_local_ipc(&socket, &list("thr_other")).await.unwrap().ok);
        let ask = |session: String| {
            let socket = socket.clone();
            async move {
                let mut stream = tokio::io::BufReader::new(tokio::net::UnixStream::connect(socket).await.unwrap());
                let mut request = serde_json::to_value(list("thr_other")).unwrap();
                request["session"] = session.into();
                stream.write_all(format!("{request}\n").as_bytes()).await.unwrap();
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                serde_json::from_str::<LocalIpcResponse>(&line).unwrap()
            }
        };
        assert!(ask(token("thr_other")).await.ok);
        assert!(ask(token("thr_caller")).await.error.unwrap().starts_with("denied: "));
        assert!(ask("guessed".into()).await.error.unwrap().starts_with("stale_session: "));
        server.abort();
    }
}
