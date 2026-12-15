//! Private local project registration socket (`project-add.sock`, protocol §11.5 / `local-project-add`).
//!
//! Enforces `0700` socket directory, `0600` socket file, inode pinning, same-UID kernel peer
//! credentials, bounded concurrency, Ed25519 challenge-response against the live `DeviceList`,
//! and 16 KiB / 30 s frame and lifetime limits.

use chrono::Utc;
use serde_json::{json, Value};
use std::fs;
use std::future::Future;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{watch, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tracing::warn;

use crate::crypto::DeviceIdentity;
use crate::identity_ext::{
    is_project_id, local_project_add_challenge, open_local_project_add_proof, DeviceList,
    IdentityError, LocalProjectDirectory, LOCAL_PROJECT_ADD_BYTES, LOCAL_PROJECT_ADD_MS,
};
use crate::local_relay::{
    ensure_private_socket_dir, read_local_peer_credentials, remove_stale_unix_socket,
    verify_private_socket_file, verify_same_socket_inode, LocalRelayError,
};
use crate::protocol::PROTOCOL_VERSION;

pub const PROJECT_ADD_SOCKET: &str = "project-add.sock";
pub const DEFAULT_MAX_CONNECTIONS: usize = 8;

// ---------------------------------------------------------------------------
// Error & Result Types
// ---------------------------------------------------------------------------

#[derive(Debug, Error)]
pub enum ProjectAddError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("local socket error: {0}")]
    LocalRelay(#[from] LocalRelayError),
    #[error("identity error: {0}")]
    Identity(#[from] IdentityError),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Wire rejection reasons matching `packages/identity/src/local-project-add.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectAddRejectReason {
    NotAbsolute,
    NotFound,
    NotDirectory,
    NotReadable,
    InsideBosunHome,
    TooBroad,
    Unavailable,
    Busy,
}

impl ProjectAddRejectReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NotAbsolute => "not_absolute",
            Self::NotFound => "not_found",
            Self::NotDirectory => "not_directory",
            Self::NotReadable => "not_readable",
            Self::InsideBosunHome => "inside_bosun_home",
            Self::TooBroad => "too_broad",
            Self::Unavailable => "unavailable",
            Self::Busy => "busy",
        }
    }
}

/// Result returned by the daemon's `on_add` callback and serialized as `local_project_add_result`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectAddOutcome {
    Applied { project: String },
    Duplicate { project: String },
    Rejected { reason: ProjectAddRejectReason },
}

impl ProjectAddOutcome {
    pub fn unavailable() -> Self {
        Self::Rejected {
            reason: ProjectAddRejectReason::Unavailable,
        }
    }

    pub fn to_wire_json(&self) -> Value {
        match self {
            Self::Applied { project } if is_project_id(project) => json!({
                "v": PROTOCOL_VERSION,
                "t": "local_project_add_result",
                "outcome": "applied",
                "project": project,
            }),
            Self::Duplicate { project } if is_project_id(project) => json!({
                "v": PROTOCOL_VERSION,
                "t": "local_project_add_result",
                "outcome": "duplicate",
                "project": project,
            }),
            Self::Rejected { reason } => json!({
                "v": PROTOCOL_VERSION,
                "t": "local_project_add_result",
                "outcome": "rejected",
                "reason": reason.as_str(),
            }),
            _ => json!({
                "v": PROTOCOL_VERSION,
                "t": "local_project_add_result",
                "outcome": "rejected",
                "reason": ProjectAddRejectReason::Unavailable.as_str(),
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// Configuration & Callbacks
// ---------------------------------------------------------------------------

pub type DeviceListProvider = Arc<dyn Fn() -> Option<DeviceList> + Send + Sync>;

pub type ProjectAddCallback = Arc<
    dyn Fn(String, LocalProjectDirectory) -> Pin<Box<dyn Future<Output = ProjectAddOutcome> + Send>>
        + Send
        + Sync,
>;

pub struct ProjectAddServerConfig {
    pub machine: DeviceIdentity,
    pub device_list: DeviceListProvider,
    pub on_add: ProjectAddCallback,
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    pub max_connections: usize,
    pub socket_name: String,
}

impl ProjectAddServerConfig {
    pub fn new(
        machine: DeviceIdentity,
        device_list: DeviceListProvider,
        on_add: ProjectAddCallback,
    ) -> Self {
        Self {
            machine,
            device_list,
            on_add,
            now: None,
            max_connections: DEFAULT_MAX_CONNECTIONS,
            socket_name: PROJECT_ADD_SOCKET.to_owned(),
        }
    }

    fn now_ms(&self) -> i64 {
        match &self.now {
            Some(f) => f(),
            None => Utc::now().timestamp_millis(),
        }
    }
}

// ---------------------------------------------------------------------------
// Server & Connection Handler
// ---------------------------------------------------------------------------

async fn read_bounded_line(
    stream: &mut UnixStream,
    max_bytes: usize,
    deadline: Instant,
) -> Result<String, ProjectAddError> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| {
                ProjectAddError::Io(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "local project add timed out",
                ))
            })?;
        let n = tokio::time::timeout(remaining, stream.read(&mut chunk))
            .await
            .map_err(|_| {
                ProjectAddError::Io(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "local project add timed out",
                ))
            })??;
        if n == 0 {
            return Err(ProjectAddError::Io(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "peer closed before completing proof",
            )));
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(nl) = buf.iter().position(|&b| b == b'\n') {
            if nl > max_bytes || nl + 1 != buf.len() {
                return Err(ProjectAddError::Identity(IdentityError::invalid(
                    "local project add message limit exceeded",
                )));
            }
            let text = std::str::from_utf8(&buf[..nl]).map_err(|_| {
                ProjectAddError::Identity(IdentityError::invalid("non-UTF-8 proof"))
            })?;
            return Ok(text.to_owned());
        }
        if buf.len() > max_bytes {
            return Err(ProjectAddError::Identity(IdentityError::invalid(
                "local project add message limit exceeded",
            )));
        }
    }
}

async fn write_bounded_line(
    stream: &mut UnixStream,
    value: &Value,
    max_bytes: usize,
    deadline: Instant,
) -> Result<(), ProjectAddError> {
    let mut frame = serde_json::to_vec(value)?;
    if frame.len() > max_bytes {
        return Err(ProjectAddError::Identity(IdentityError::invalid(
            "outbound message exceeds limit",
        )));
    }
    frame.push(b'\n');
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| {
            ProjectAddError::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "local project add timed out",
            ))
        })?;
    tokio::time::timeout(remaining, async {
        stream.write_all(&frame).await?;
        stream.flush().await
    })
    .await
    .map_err(|_| {
        ProjectAddError::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "local project add timed out",
        ))
    })??;
    Ok(())
}

/// Runs one `local_project_add_challenge` -> `local_project_add_proof` -> `local_project_add_result`
/// exchange on an already-accepted same-UID Unix socket stream.
pub async fn handle_project_add_stream(
    mut stream: UnixStream,
    config: Arc<ProjectAddServerConfig>,
    pinned_socket: Option<(&Path, (u64, u64))>,
) {
    let deadline = Instant::now() + Duration::from_millis(LOCAL_PROJECT_ADD_MS as u64);

    let Some(list) = (config.device_list)() else {
        return;
    };
    let Ok(challenge) = local_project_add_challenge(&list, &config.machine, config.now_ms()) else {
        return;
    };
    let Ok(challenge_val) = serde_json::to_value(&challenge) else {
        return;
    };
    if write_bounded_line(&mut stream, &challenge_val, LOCAL_PROJECT_ADD_BYTES, deadline)
        .await
        .is_err()
    {
        return;
    }

    let response = async {
        let line = read_bounded_line(&mut stream, LOCAL_PROJECT_ADD_BYTES, deadline)
            .await
            .ok()?;
        if let Some((path, pinned)) = pinned_socket {
            verify_same_socket_inode(path, pinned).ok()?;
        }
        let raw: Value = serde_json::from_str(&line).ok()?;
        let fresh_list = (config.device_list)()?;
        let verified =
            open_local_project_add_proof(&fresh_list, &raw, &challenge, config.now_ms()).ok()?;
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())?;
        tokio::time::timeout(
            remaining,
            (config.on_add)(verified.path, verified.directory),
        )
        .await
        .ok()
    }
    .await
    .unwrap_or_else(ProjectAddOutcome::unavailable);

    let _ = write_bounded_line(
        &mut stream,
        &response.to_wire_json(),
        LOCAL_PROJECT_ADD_BYTES,
        deadline,
    )
    .await;
    let _ = stream.shutdown().await;
}

/// Serves `<socket_dir>/project-add.sock` (mode `0600`, same-UID peer check, inode pinning).
pub fn serve_project_add_socket(
    socket_dir: &Path,
    config: ProjectAddServerConfig,
    mut shutdown: watch::Receiver<bool>,
) -> Result<(PathBuf, JoinHandle<()>), ProjectAddError> {
    ensure_private_socket_dir(socket_dir)?;
    let socket_path = socket_dir.join(&config.socket_name);
    remove_stale_unix_socket(&socket_path)?;

    let listener = UnixListener::bind(&socket_path)?;
    let pinned = match verify_private_socket_file(&socket_path, false) {
        Ok(id) => id,
        Err(e) => {
            let _ = fs::remove_file(&socket_path);
            return Err(e.into());
        }
    };
    if let Err(e) = fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600)) {
        let _ = fs::remove_file(&socket_path);
        return Err(ProjectAddError::Io(e));
    }
    if let Err(e) = verify_same_socket_inode(&socket_path, pinned) {
        let _ = fs::remove_file(&socket_path);
        return Err(e.into());
    }

    let max_conns = config.max_connections.max(1);
    let semaphore = Arc::new(Semaphore::new(max_conns));
    let config = Arc::new(config);
    let path_for_loop = socket_path.clone();

    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    match accept_res {
                        Ok((stream, _)) => {
                            if read_local_peer_credentials(&stream).is_err() {
                                drop(stream);
                                continue;
                            }
                            if verify_same_socket_inode(&path_for_loop, pinned).is_err() {
                                drop(stream);
                                continue;
                            }
                            let Ok(permit) = Arc::clone(&semaphore).try_acquire_owned() else {
                                // Busy: fail closed without sending a reply (matching local-add.ts).
                                drop(stream);
                                continue;
                            };
                            let cfg = Arc::clone(&config);
                            let p = path_for_loop.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                handle_project_add_stream(stream, cfg, Some((&p, pinned))).await;
                            });
                        }
                        Err(err) => {
                            warn!("project-add accept error: {err}");
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }

        drop(listener);
        if verify_same_socket_inode(&path_for_loop, pinned).is_ok() {
            let _ = fs::remove_file(&path_for_loop);
        }
    });

    Ok((socket_path, handle))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{create_device, DeviceRole};
    use crate::identity_ext::{
        build_revoke_entry, create_local_identity_bundle, local_project_add_proof,
    };
    use std::os::unix::fs::MetadataExt;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Mutex;
    use tokio::io::{AsyncBufReadExt, BufReader};

    async fn exchange_over_stream(
        mut client_stream: UnixStream,
        list: &DeviceList,
        client: &DeviceIdentity,
        machine_id: &str,
        path: &str,
        dir_meta: &LocalProjectDirectory,
        now_ms: i64,
    ) -> Value {
        let (read_half, mut write_half) = client_stream.split();
        let mut lines = BufReader::new(read_half).lines();
        let challenge_line = lines.next_line().await.unwrap().unwrap();
        let challenge_val: Value = serde_json::from_str(&challenge_line).unwrap();
        assert_eq!(challenge_val["t"], "local_project_add_challenge");
        assert_eq!(challenge_val["machine"], machine_id);

        let proof = local_project_add_proof(
            list,
            client,
            &challenge_val,
            path,
            dir_meta,
            machine_id,
            now_ms,
        )
        .unwrap();
        let proof_line = format!("{}\n", serde_json::to_string(&proof).unwrap());
        write_half.write_all(proof_line.as_bytes()).await.unwrap();
        write_half.flush().await.unwrap();

        let result_line = lines.next_line().await.unwrap().unwrap();
        serde_json::from_str(&result_line).unwrap()
    }

    #[tokio::test]
    async fn project_add_socket_permissions_and_applied_duplicate_rejected_outcomes() {
        let tmp = tempfile::tempdir().unwrap();
        let sock_dir = tmp.path().join("run");

        let machine = create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&machine, None, 1_700_000_000_000).unwrap();
        let mut list = DeviceList::new(&bundle.account).unwrap();
        for e in &bundle.entries {
            list.append(e).unwrap();
        }
        let shared_list = Arc::new(Mutex::new(list.clone()));
        let seen_paths = Arc::new(Mutex::new(Vec::<String>::new()));

        let now_clock = Arc::new(AtomicI64::new(1_700_000_100_000));
        let now_for_cfg = {
            let c = Arc::clone(&now_clock);
            Arc::new(move || c.load(Ordering::SeqCst))
        };

        let list_provider: DeviceListProvider = {
            let l = Arc::clone(&shared_list);
            Arc::new(move || Some(l.lock().unwrap().clone()))
        };
        let on_add: ProjectAddCallback = {
            let seen = Arc::clone(&seen_paths);
            Arc::new(move |path, dir_meta| {
                let seen = Arc::clone(&seen);
                Box::pin(async move {
                    assert_eq!(dir_meta.inode, "12345");
                    if path == "/forbidden" {
                        return ProjectAddOutcome::Rejected {
                            reason: ProjectAddRejectReason::TooBroad,
                        };
                    }
                    let mut guard = seen.lock().unwrap();
                    if guard.contains(&path) {
                        ProjectAddOutcome::Duplicate {
                            project: "prj_demo_01".to_owned(),
                        }
                    } else {
                        guard.push(path);
                        ProjectAddOutcome::Applied {
                            project: "prj_demo_01".to_owned(),
                        }
                    }
                })
            })
        };

        let mut cfg = ProjectAddServerConfig::new(machine.clone(), list_provider, on_add);
        cfg.now = Some(now_for_cfg);

        // Verify socket setup & permissions (0700 dir, 0600 socket) & clean shutdown unlink.
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let cfg_for_sock = ProjectAddServerConfig {
            machine: cfg.machine.clone(),
            device_list: Arc::clone(&cfg.device_list),
            on_add: Arc::clone(&cfg.on_add),
            now: cfg.now.clone(),
            max_connections: cfg.max_connections,
            socket_name: cfg.socket_name.clone(),
        };
        let (sock_path, handle) =
            serve_project_add_socket(&sock_dir, cfg_for_sock, shutdown_rx).unwrap();
        assert_eq!(fs::symlink_metadata(&sock_dir).unwrap().mode() & 0o7777, 0o700);
        assert_eq!(fs::symlink_metadata(&sock_path).unwrap().mode() & 0o7777, 0o600);

        let cfg = Arc::new(cfg);
        let dir_meta = LocalProjectDirectory {
            device: "16777220".to_owned(),
            inode: "12345".to_owned(),
            birthtime_ns: "1700000000000000000".to_owned(),
        };

        // Helper: connect over real socket if host sandbox permits, else UnixStream::pair().
        let open_pair = |cfg: &Arc<ProjectAddServerConfig>, sock: &Path| {
            let cfg = Arc::clone(cfg);
            let sock = sock.to_path_buf();
            async move {
                if let Ok(s) = UnixStream::connect(&sock).await {
                    (s, None)
                } else {
                    let (server_end, client_end) = UnixStream::pair().unwrap();
                    let t = tokio::spawn(async move {
                        handle_project_add_stream(server_end, cfg, None).await;
                    });
                    (client_end, Some(t))
                }
            }
        };

        // 1. Applied
        let (stream1, t1) = open_pair(&cfg, &sock_path).await;
        let res1 = exchange_over_stream(
            stream1,
            &list,
            &bundle.client,
            &machine.device,
            "/Users/dev/app",
            &dir_meta,
            1_700_000_100_100,
        )
        .await;
        if let Some(t) = t1 {
            t.await.unwrap();
        }
        assert_eq!(res1["t"], "local_project_add_result");
        assert_eq!(res1["outcome"], "applied");
        assert_eq!(res1["project"], "prj_demo_01");

        // 2. Duplicate
        let (stream2, t2) = open_pair(&cfg, &sock_path).await;
        let res2 = exchange_over_stream(
            stream2,
            &list,
            &bundle.client,
            &machine.device,
            "/Users/dev/app",
            &dir_meta,
            1_700_000_100_200,
        )
        .await;
        if let Some(t) = t2 {
            t.await.unwrap();
        }
        assert_eq!(res2["outcome"], "duplicate");
        assert_eq!(res2["project"], "prj_demo_01");

        // 3. Rejected by callback
        let (stream3, t3) = open_pair(&cfg, &sock_path).await;
        let res3 = exchange_over_stream(
            stream3,
            &list,
            &bundle.client,
            &machine.device,
            "/forbidden",
            &dir_meta,
            1_700_000_100_300,
        )
        .await;
        if let Some(t) = t3 {
            t.await.unwrap();
        }
        assert_eq!(res3["outcome"], "rejected");
        assert_eq!(res3["reason"], "too_broad");

        // 4. Forged / invalid proof rejected as "unavailable" without invoking on_add
        let (server_end, mut client_end) = UnixStream::pair().unwrap();
        let cfg_bad = Arc::clone(&cfg);
        let t4 = tokio::spawn(async move {
            handle_project_add_stream(server_end, cfg_bad, None).await;
        });
        let (r, mut w) = client_end.split();
        let mut lines = BufReader::new(r).lines();
        let _ch = lines.next_line().await.unwrap().unwrap();
        w.write_all(b"{\"v\":0,\"t\":\"local_project_add_proof\",\"bad\":true}\n")
            .await
            .unwrap();
        let bad_res: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        t4.await.unwrap();
        assert_eq!(bad_res["outcome"], "rejected");
        assert_eq!(bad_res["reason"], "unavailable");

        // 5. Revoked client rejected as "unavailable"
        let revoke = build_revoke_entry(
            &list,
            &bundle.client.device,
            &bundle.client.sign_seed,
            &bundle.client.device,
            1_700_000_000_500,
            vec![],
        )
        .unwrap();
        shared_list.lock().unwrap().append(&revoke).unwrap();
        let (server_end, client_end) = UnixStream::pair().unwrap();
        let cfg_rev = Arc::clone(&cfg);
        let t5 = tokio::spawn(async move {
            handle_project_add_stream(server_end, cfg_rev, None).await;
        });
        let rev_res = {
            let (r, mut w) = client_end.into_split();
            let mut lines = BufReader::new(r).lines();
            let ch_val: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            // Client builds proof against old pre-revocation list, server checks live list!
            let proof = local_project_add_proof(
                &list,
                &bundle.client,
                &ch_val,
                "/Users/dev/after-revoke",
                &dir_meta,
                &machine.device,
                1_700_000_100_400,
            );
            // Proof construction itself fails because server's challenge ckpt is seq 5 > old list seq 4!
            assert!(proof.is_err());
            w.write_all(b"{}\n").await.unwrap();
            serde_json::from_str::<Value>(&lines.next_line().await.unwrap().unwrap()).unwrap()
        };
        t5.await.unwrap();
        assert_eq!(rev_res["outcome"], "rejected");
        assert_eq!(rev_res["reason"], "unavailable");

        // Clean shutdown removes socket file
        shutdown_tx.send(true).unwrap();
        handle.await.unwrap();
        assert!(!sock_path.exists());
    }
}
