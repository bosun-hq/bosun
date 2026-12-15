use nsh_core::element::JsObject;
use nsh_core::prelude::*;

#[derive(Debug, PartialEq, Eq, JsObject)]
pub struct NativeHistoryConsent {
    pub account: String,
    pub device: String,
    pub enabled: bool,
}

#[derive(JsObject)]
pub struct PickedProjectDirectory {
    pub path: String,
    pub device: String,
    pub inode: String,
    pub birthtime_ns: String,
}

const HISTORY_UNAVAILABLE: &str = "native_history_unavailable";

#[module]
pub struct LocalPair;

#[module(name = "localPair")]
impl LocalPair {
    /// Read native history consent for the app's signed-in account.
    pub async fn get_native_history_consent(
        account: String,
    ) -> Result<NativeHistoryConsent, String> {
        #[cfg(target_os = "macos")]
        return super::on_worker(move || unix::history_consent(&account, None)).await;
        #[cfg(not(target_os = "macos"))]
        {
            let _ = account;
            Err(HISTORY_UNAVAILABLE.into())
        }
    }

    /// Apply an explicit owner choice to the enrollment returned by the read.
    pub async fn set_native_history_consent(
        account: String,
        device: String,
        enabled: bool,
    ) -> Result<NativeHistoryConsent, String> {
        #[cfg(target_os = "macos")]
        return super::on_worker(move || {
            unix::history_consent(&account, Some((&device, enabled)))
        })
        .await;
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (account, device, enabled);
            Err(HISTORY_UNAVAILABLE.into())
        }
    }

    /// Install or start the current user's local machine service.
    pub async fn start() -> Result<(), String> {
        #[cfg(target_os = "macos")]
        return super::on_worker(unix::start).await;
        #[cfg(not(target_os = "macos"))]
        Err("Local machine startup requires macOS".into())
    }

    pub async fn connect() -> Result<i32, String> {
        #[cfg(target_os = "macos")]
        return super::on_worker(|| unix::connect("pair.sock")).await;
        #[cfg(not(target_os = "macos"))]
        Err("Local machine pairing requires macOS".into())
    }

    pub async fn staging_service(request: String) -> Result<String, String> {
        #[cfg(target_os = "macos")]
        return super::on_worker(move || crate::staging_service::request(request)).await;
        #[cfg(not(target_os = "macos"))]
        {
            let _ = request;
            Err("unsupported".into())
        }
    }

    pub async fn connect_staging() -> Result<i32, String> {
        #[cfg(target_os = "macos")]
        return super::on_worker(unix::connect_staging).await;
        #[cfg(not(target_os = "macos"))]
        Err("unsupported".into())
    }

    /// Connect to the same-host local-relay Unix socket (§11.15, persistent 2 MiB frames).
    pub async fn connect_local_relay(path: Option<String>) -> Result<i32, String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return super::on_worker(move || unix::connect_local_relay(path)).await;
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = path;
            Err("Local relay requires macOS or Linux".into())
        }
    }

    /// Connect only to the private local project registration endpoint.
    pub async fn connect_project_add() -> Result<i32, String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return super::on_worker(|| unix::connect("project-add.sock")).await;
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        Err("Local project registration is unavailable".into())
    }

    /// Capture identity directly from the folder chosen in the system dialog.
    /// Only this operation can supply a path to the paired registration flow.
    pub fn pick_project_directory() -> Result<Later<Option<PickedProjectDirectory>>, String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return Ok(Later::new(async move {
            use nsh_core::file_dialog::OpenDialog;
            let Some(paths) = pick_paths(OpenDialog::folders()).await? else {
                return Ok(None);
            };
            let [path] = paths.as_slice() else {
                return Err("Local folder selection is unavailable".into());
            };
            let path = path.clone();
            blocking(move || unix::open_picked_directory(&path))
                .await
                .map_err(|_| "Local folder selection is unavailable".to_owned())?
                .map(Some)
        }));
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        Err("Local folder selection is unavailable".into())
    }

    pub async fn send(id: i32, text: String) -> Result<(), String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return super::on_worker(move || unix::with(id, |peer| peer.send(text))).await;
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (id, text);
            Err("Local machine pairing requires macOS".into())
        }
    }

    pub async fn receive(id: i32) -> Result<Option<String>, String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return super::on_worker(move || unix::with(id, |peer| peer.receive())).await;
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = id;
            Err("Local machine pairing requires macOS".into())
        }
    }

    pub async fn check(id: i32) -> Result<(), String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return super::on_worker(move || unix::with(id, |peer| peer.confirm_live())).await;
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = id;
            Err("Local machine pairing requires macOS".into())
        }
    }

    pub async fn close(id: i32) -> Result<(), String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return super::on_worker(move || unix::close(id)).await;
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = id;
            Ok(())
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod unix {
    use super::PickedProjectDirectory;
    #[cfg(target_os = "macos")]
    use {
        super::{HISTORY_UNAVAILABLE, NativeHistoryConsent},
        crate::credential_id,
        serde::Deserialize,
        std::process::{Command, Stdio},
    };
    use socket2::{Domain, SockAddr, Socket, Type};
    use std::{
        collections::{BTreeMap, HashMap},
        env, fs,
        io::{ErrorKind, Read, Write},
        net::Shutdown,
        os::unix::{
            fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
            io::AsRawFd,
            net::UnixStream,
        },
        path::{Component, Path, PathBuf},
        sync::{Mutex, OnceLock},
        time::{Duration, Instant},
    };

    const MAX_BYTES: usize = 65_536;
    const LOCAL_RELAY_MAX_BYTES: usize = 2 * 1024 * 1024;
    const LOCAL_RELAY_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
    const MAX_MESSAGES: u32 = 16;
    #[cfg(target_os = "macos")]
    const HISTORY_MAX_BYTES: usize = 512;
    #[cfg(target_os = "macos")]
    const HISTORY_TIMEOUT: Duration = Duration::from_secs(5);
    static SOCKET: Mutex<(i32, BTreeMap<i32, Peer>)> = Mutex::new((0, BTreeMap::new()));

    const PATH_CHECK_INTERVAL: Duration = Duration::from_millis(500);

    pub struct Peer {
        stream: UnixStream,
        path: PathBuf,
        inode: (u64, u64),
        uid: u32,
        buffer: Vec<u8>,
        read_pos: usize,
        scan_offset: usize,
        last_path_check: Instant,
        sent: u32,
        received: u32,
        max_bytes: usize,
        max_sent: u32,
        max_received: u32,
        persistent: bool,
        poisoned: bool,
    }

    fn fail() -> String {
        "Same-user local pairing socket is unavailable".into()
    }

    fn socket_identity(path: &Path, uid: u32) -> Result<(u64, u64), String> {
        if !path.is_absolute()
            || path
                .components()
                .any(|part| matches!(part, Component::ParentDir))
        {
            return Err(fail());
        }
        for (level, ancestor) in path.ancestors().skip(1).enumerate() {
            let metadata = fs::symlink_metadata(ancestor).map_err(|_| fail())?;
            let owner = metadata.uid();
            let mode = metadata.mode();
            if !metadata.is_dir()
                || (owner != 0 && owner != uid)
                || mode & 0o022 != 0
                || (level == 0 && (owner != uid || mode & 0o7777 != 0o700))
            {
                return Err(fail());
            }
        }
        let socket = fs::symlink_metadata(path).map_err(|_| fail())?;
        if !socket.file_type().is_socket() || socket.uid() != uid || socket.mode() & 0o7777 != 0o600
        {
            return Err(fail());
        }
        Ok((socket.dev(), socket.ino()))
    }

    #[cfg(target_os = "macos")]
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

    #[cfg(target_os = "macos")]
    unsafe extern "C" {
        fn proc_pidpath(
            pid: libc::c_int,
            buffer: *mut libc::c_void,
            buffersize: u32,
        ) -> libc::c_int;
    }

    #[cfg(target_os = "macos")]
    fn pid_executable(pid: libc::pid_t) -> Result<PathBuf, String> {
        let mut buf = [0u8; PROC_PIDPATHINFO_MAXSIZE];
        // Buffer points to stack memory of PROC_PIDPATHINFO_MAXSIZE bytes.
        let len = unsafe { proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
        if len <= 0 || len as usize >= buf.len() {
            return Err(fail());
        }
        let text = std::str::from_utf8(&buf[..len as usize]).map_err(|_| fail())?;
        let path = PathBuf::from(text);
        if !path.is_absolute() {
            return Err(fail());
        }
        Ok(path)
    }

    #[cfg(target_os = "macos")]
    fn is_valid_team_id(team: &str) -> bool {
        team.len() == 10 && team.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    }

    /// Returns `Ok(Some(team))` when signed with a valid Apple team ID, `Ok(None)` when
    /// `/usr/bin/codesign` ran cleanly on an unsigned/ad-hoc binary, and `Err(())` on transient spawn errors.
    #[cfg(target_os = "macos")]
    fn codesign_team_id_checked(path: &Path) -> Result<Option<String>, ()> {
        let out = Command::new("/usr/bin/codesign")
            .args(["--display", "--verbose=4", "--"])
            .arg(path)
            .stdin(Stdio::null())
            .output()
            .map_err(|_| ())?;
        if !out.status.success() {
            return Ok(None);
        }
        let text = String::from_utf8_lossy(&out.stderr);
        let Some(team) = text
            .lines()
            .find_map(|line| line.strip_prefix("TeamIdentifier="))
            .map(str::trim)
        else {
            return Ok(None);
        };
        if is_valid_team_id(team) {
            Ok(Some(team.to_owned()))
        } else {
            Ok(None)
        }
    }

    #[cfg(target_os = "macos")]
    fn codesign_verify_daemon(path: &Path, identifier: &str, team: &str) -> bool {
        let requirement = format!(
            "anchor apple generic and identifier \"{identifier}\" and certificate leaf[subject.OU] = \"{team}\" \
            and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
            and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
        );
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(format!("-R={requirement}"))
            .arg("--")
            .arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    #[cfg(target_os = "macos")]
    fn verify_peer_executable_with(
        peer_exe: &Path,
        expected_uid: u32,
        release_storage: bool,
        staging_storage: bool,
        own_exe: Option<&Path>,
        own_team: Option<&str>,
        mut verify_codesign: impl FnMut(&Path, &str, &str) -> bool,
    ) -> Result<(), String> {
        let meta = fs::metadata(peer_exe).map_err(|_| fail())?;
        if !peer_exe.is_absolute()
            || !meta.is_file()
            || (meta.uid() != 0 && meta.uid() != expected_uid)
            || meta.mode() & 0o022 != 0
        {
            return Err(fail());
        }
        let require_signed = release_storage || staging_storage || own_team.is_some();
        if require_signed {
            let team = own_team.filter(|t| is_valid_team_id(t)).ok_or_else(fail)?;
            let expected_id = if staging_storage {
                "dev.bosun.bosund.staging"
            } else {
                "dev.bosun.bosund"
            };
            if verify_codesign(peer_exe, expected_id, team) {
                return Ok(());
            }
            return Err(fail());
        }
        // Unsigned local dev/test build: only allow same binary (test harness) or bosund/bosun/bun.
        let canonical_peer = peer_exe.canonicalize().map_err(|_| fail())?;
        if let Some(self_path) = own_exe.and_then(|p| p.canonicalize().ok()) {
            if canonical_peer == self_path {
                return Ok(());
            }
        }
        let allowed_dev_name = peer_exe
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| {
                name == "bosund"
                    || name == "bosun"
                    || name == "bun"
                    || name.starts_with("bosund-")
            });
        if allowed_dev_name {
            Ok(())
        } else {
            Err(fail())
        }
    }

    #[cfg(target_os = "macos")]
    fn check_peer(stream: &UnixStream, expected: u32) -> Result<(), String> {
        let (mut uid, mut gid) = (0, 0);
        // The descriptor belongs to this live UnixStream and both output pointers are valid.
        let status = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) };
        if status != 0 || uid != expected {
            return Err(fail());
        }
        // macOS <sys/un.h>: SOL_LOCAL = 0, LOCAL_PEERPID = 0x002.
        let mut pid: libc::pid_t = 0;
        let mut len = size_of::<libc::pid_t>() as libc::socklen_t;
        let pid_status = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                0,
                0x002,
                (&mut pid as *mut libc::pid_t).cast(),
                &mut len,
            )
        };
        if pid_status != 0 || len as usize != size_of::<libc::pid_t>() || pid <= 0 {
            return Err(fail());
        }
        let peer_exe = pid_executable(pid)?;
        // Memoize own identity only after codesign succeeds/exits cleanly (never cache transient spawn failures).
        static OWN_IDENTITY: OnceLock<Mutex<Option<(Option<PathBuf>, Option<String>)>>> = OnceLock::new();
        let (own_exe, own_team) = {
            let lock = OWN_IDENTITY.get_or_init(|| Mutex::new(None));
            let cached = lock.lock().ok().and_then(|g| g.clone());
            if let Some(pair) = cached {
                pair
            } else {
                let exe = env::current_exe().ok();
                let (team, cacheable) = match exe.as_deref() {
                    Some(path) => match codesign_team_id_checked(path) {
                        Ok(t) => (t, true),
                        Err(()) => (None, false),
                    },
                    None => (None, false),
                };
                if cacheable {
                    if let Ok(mut guard) = lock.lock() {
                        *guard = Some((exe.clone(), team.clone()));
                    }
                }
                (exe, team)
            }
        };
        // Cache verified peer codesign by (exe path, dev, ino, mtime, mtime_nsec, ctime, ctime_nsec, size, uid, mode, expected_uid).
        // Including ctime prevents same-UID mtime forgery via utimensat; re-stating after verification eliminates TOCTOU.
        type PeerCacheKey = (PathBuf, u64, u64, i64, i64, i64, i64, u64, u32, u32, u32);
        static PEER_VERIFY_CACHE: OnceLock<Mutex<HashMap<PeerCacheKey, Instant>>> = OnceLock::new();
        let stat_key = |path: &Path| -> Option<PeerCacheKey> {
            fs::metadata(path).ok().map(|meta| {
                (
                    path.to_path_buf(),
                    meta.dev(),
                    meta.ino(),
                    meta.mtime(),
                    meta.mtime_nsec(),
                    meta.ctime(),
                    meta.ctime_nsec(),
                    meta.size(),
                    meta.uid(),
                    meta.mode(),
                    expected,
                )
            })
        };
        let cache_key = stat_key(&peer_exe);
        if let Some(ref key) = cache_key {
            let cache = PEER_VERIFY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
            if let Ok(guard) = cache.lock() {
                if guard
                    .get(key)
                    .is_some_and(|at| at.elapsed() < Duration::from_secs(60))
                {
                    return Ok(());
                }
            }
        }
        verify_peer_executable_with(
            &peer_exe,
            expected,
            bosun_credentials::RELEASE_STORAGE,
            bosun_credentials::STAGING_STORAGE,
            own_exe.as_deref(),
            own_team.as_deref(),
            codesign_verify_daemon,
        )?;
        if let (Some(before), Some(after)) = (cache_key, stat_key(&peer_exe)) {
            if before == after {
                let cache = PEER_VERIFY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
                if let Ok(mut guard) = cache.lock() {
                    if guard.len() >= 16 {
                        guard.clear();
                    }
                    guard.insert(after, Instant::now());
                }
            }
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn verify_linux_peer_executable(
        peer_exe: &Path,
        expected_uid: u32,
        own_exe: Option<&Path>,
    ) -> Result<(), String> {
        let meta = fs::metadata(peer_exe).map_err(|_| fail())?;
        if !peer_exe.is_absolute()
            || !meta.is_file()
            || (meta.uid() != 0 && meta.uid() != expected_uid)
            || meta.mode() & 0o022 != 0
        {
            return Err(fail());
        }
        let canonical_peer = peer_exe.canonicalize().map_err(|_| fail())?;
        if let Some(self_path) = own_exe.and_then(|p| p.canonicalize().ok()) {
            if canonical_peer == self_path {
                return Ok(());
            }
        }
        let allowed_name = peer_exe
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| {
                name == "bosund"
                    || name == "bosun"
                    || name == "bun"
                    || name.starts_with("bosund-")
            });
        if allowed_name { Ok(()) } else { Err(fail()) }
    }

    #[cfg(target_os = "linux")]
    fn check_peer(stream: &UnixStream, expected: u32) -> Result<(), String> {
        let mut peer: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len = size_of::<libc::ucred>() as libc::socklen_t;
        // The connected descriptor and both output buffers belong to this call.
        let status = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut peer as *mut libc::ucred).cast(),
                &mut len,
            )
        };
        if status != 0
            || len as usize != size_of::<libc::ucred>()
            || peer.uid != expected
            || peer.pid <= 0
        {
            return Err(fail());
        }
        let link = fs::read_link(format!("/proc/{}/exe", peer.pid)).map_err(|_| fail())?;
        let cleaned = link
            .to_str()
            .map(|s| PathBuf::from(s.trim_end_matches(" (deleted)")))
            .unwrap_or(link);
        let own_exe = env::current_exe().ok();
        verify_linux_peer_executable(&cleaned, expected, own_exe.as_deref())
    }

    #[cfg(target_os = "linux")]
    fn run_directory() -> Result<PathBuf, String> {
        Ok(PathBuf::from(env::var_os("XDG_RUNTIME_DIR").ok_or_else(fail)?).join("bosun"))
    }

    #[cfg(target_os = "macos")]
    fn run_directory() -> Result<PathBuf, String> {
        let home = PathBuf::from(env::var_os("HOME").ok_or_else(fail)?);
        Ok(run_directory_for_home(&home, bosun_credentials::STAGING_STORAGE))
    }

    #[cfg(target_os = "macos")]
    fn run_directory_for_home(home: &Path, staging_storage: bool) -> PathBuf {
        if staging_storage {
            home.join("Library/Application Support/Bosun Staging/run")
        } else {
            home.join("Library/Application Support/Bosun/run")
        }
    }

    #[cfg(target_os = "macos")]
    fn validate_local_relay_path(
        explicit_path: Option<&Path>,
        home: &Path,
        release_storage: bool,
        staging_storage: bool,
    ) -> Result<PathBuf, String> {
        let Some(path) = explicit_path else {
            return Ok(run_directory_for_home(home, staging_storage).join("local-relay.sock"));
        };
        if !path.is_absolute()
            || path
                .components()
                .any(|part| matches!(part, Component::ParentDir))
            || path.file_name().and_then(|s| s.to_str()) != Some("local-relay.sock")
        {
            return Err(fail());
        }
        if staging_storage {
            let root = home.join("Library/Application Support/Bosun Staging");
            if !path.starts_with(&root) {
                return Err(fail());
            }
        } else if release_storage {
            let root = home.join("Library/Application Support/Bosun");
            if !path.starts_with(&root) {
                return Err(fail());
            }
        }
        Ok(path.to_path_buf())
    }

    #[cfg(target_os = "linux")]
    fn validate_local_relay_path(
        explicit_path: Option<&Path>,
        _home: &Path,
        _release_storage: bool,
        _staging_storage: bool,
    ) -> Result<PathBuf, String> {
        let Some(path) = explicit_path else {
            return Ok(run_directory()?.join("local-relay.sock"));
        };
        if !path.is_absolute()
            || path
                .components()
                .any(|part| matches!(part, Component::ParentDir))
            || path.file_name().and_then(|s| s.to_str()) != Some("local-relay.sock")
        {
            return Err(fail());
        }
        Ok(path.to_path_buf())
    }

    pub fn open_picked_directory(path: &Path) -> Result<PickedProjectDirectory, String> {
        let text = path.to_str().filter(|text| text.len() <= 4096 && !text.contains('\0'))
            .filter(|_| path.is_absolute()).ok_or_else(fail)?;
        let file = fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC)
            .open(path).map_err(|_| fail())?;
        let metadata = file.metadata().map_err(|_| fail())?;
        let birthtime = birthtime_ns(&file, &metadata)?;
        if !metadata.is_dir() || birthtime == 0 { return Err(fail()); }
        Ok(PickedProjectDirectory {
            path: text.to_owned(), device: metadata.dev().to_string(), inode: metadata.ino().to_string(),
            birthtime_ns: birthtime.to_string(),
        })
    }

    #[cfg(target_os = "macos")]
    fn birthtime_ns(_: &fs::File, metadata: &fs::Metadata) -> Result<u128, String> {
        metadata.created().map_err(|_| fail())?.duration_since(std::time::UNIX_EPOCH)
            .map(|time| time.as_nanos()).map_err(|_| fail())
    }

    #[cfg(target_os = "linux")]
    fn birthtime_ns(file: &fs::File, _: &fs::Metadata) -> Result<u128, String> {
        let mut stat: libc::statx = unsafe { std::mem::zeroed() };
        // AT_EMPTY_PATH queries the opened handle. Linux ctime is not a creation timestamp.
        let status = unsafe { libc::statx(file.as_raw_fd(), c"".as_ptr(), libc::AT_EMPTY_PATH,
            libc::STATX_BTIME, &mut stat) };
        if status != 0 || stat.stx_mask & libc::STATX_BTIME == 0 || stat.stx_btime.tv_sec < 0 {
            return Err(fail());
        }
        Ok(stat.stx_btime.tv_sec as u128 * 1_000_000_000 + stat.stx_btime.tv_nsec as u128)
    }

    #[cfg(target_os = "macos")]
    #[derive(Deserialize)]
    #[serde(tag = "t", deny_unknown_fields)]
    enum HistoryReply {
        #[serde(rename = "native_history_status")]
        Status {
            v: u8,
            account: String,
            device: String,
            enabled: bool,
        },
        #[serde(rename = "native_history_error")]
        Error { v: u8, reason: String },
    }

    #[cfg(target_os = "macos")]
    fn parse_history_reply(
        line: &[u8],
        expected_account: &str,
        choice: Option<(&str, bool)>,
    ) -> Result<NativeHistoryConsent, String> {
        match serde_json::from_slice(line).map_err(|_| HISTORY_UNAVAILABLE)? {
            HistoryReply::Status {
                v: 0,
                account,
                device,
                enabled,
            } if account == expected_account
                && credential_id(&device, "dev_")
                && choice.is_none_or(|(expected_device, expected_enabled)| {
                    expected_device == device && expected_enabled == enabled
                }) =>
            {
                Ok(NativeHistoryConsent {
                    account,
                    device,
                    enabled,
                })
            }
            HistoryReply::Error { v: 0, reason } if reason == "busy" => {
                Err("native_history_busy".into())
            }
            HistoryReply::Error { v: 0, reason } if reason == "invalid" => {
                Err("native_history_invalid".into())
            }
            _ => Err(HISTORY_UNAVAILABLE.into()),
        }
    }

    #[cfg(target_os = "macos")]
    fn remaining(deadline: Instant) -> Result<Duration, String> {
        deadline
            .checked_duration_since(Instant::now())
            .filter(|duration| !duration.is_zero())
            .ok_or_else(|| HISTORY_UNAVAILABLE.into())
    }

    #[cfg(target_os = "macos")]
    fn read_history_reply(
        stream: &mut UnixStream,
        deadline: Instant,
        expected_account: &str,
        choice: Option<(&str, bool)>,
    ) -> Result<NativeHistoryConsent, String> {
        let mut bytes = [0; HISTORY_MAX_BYTES + 1];
        let mut used = 0;
        while used < bytes.len() {
            stream
                .set_read_timeout(Some(remaining(deadline)?))
                .map_err(|_| HISTORY_UNAVAILABLE)?;
            match stream.read(&mut bytes[used..]) {
                Ok(0) => break,
                Ok(read) => {
                    let end = used + read;
                    if let Some(newline) = bytes[used..end].iter().position(|byte| *byte == b'\n') {
                        let newline = used + newline;
                        if newline + 1 != end {
                            break;
                        }
                        return parse_history_reply(&bytes[..newline], expected_account, choice);
                    }
                    used = end;
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        Err(HISTORY_UNAVAILABLE.into())
    }

    #[cfg(target_os = "macos")]
    pub fn history_consent(
        account: &str,
        choice: Option<(&str, bool)>,
    ) -> Result<NativeHistoryConsent, String> {
        if !credential_id(account, "acc_")
            || choice.is_some_and(|(device, _)| !credential_id(device, "dev_"))
        {
            return Err("native_history_invalid".into());
        }
        let request = match choice {
            None => serde_json::json!({ "v": 0, "t": "native_history_get" }),
            Some((device, enabled)) => serde_json::json!({
                "v": 0, "t": "native_history_set", "account": account, "device": device, "enabled": enabled,
            }),
        };
        let mut frame = serde_json::to_vec(&request).map_err(|_| HISTORY_UNAVAILABLE)?;
        if frame.len() > HISTORY_MAX_BYTES {
            return Err(HISTORY_UNAVAILABLE.into());
        }
        frame.push(b'\n');
        let deadline = Instant::now() + HISTORY_TIMEOUT;
        let path = run_directory()
            .map_err(|_| HISTORY_UNAVAILABLE)?
            .join("native-history.sock");
        // The daemon uses the current user's real UID for its channel.
        let uid = unsafe { libc::getuid() };
        let inode = socket_identity(&path, uid).map_err(|_| HISTORY_UNAVAILABLE)?;
        let socket =
            Socket::new(Domain::UNIX, Type::STREAM, None).map_err(|_| HISTORY_UNAVAILABLE)?;
        let address = SockAddr::unix(&path).map_err(|_| HISTORY_UNAVAILABLE)?;
        socket
            .connect_timeout(&address, remaining(deadline)?)
            .map_err(|_| HISTORY_UNAVAILABLE)?;
        let mut stream = UnixStream::from(socket);
        check_peer(&stream, uid).map_err(|_| HISTORY_UNAVAILABLE)?;
        if socket_identity(&path, uid).map_err(|_| HISTORY_UNAVAILABLE)? != inode {
            return Err(HISTORY_UNAVAILABLE.into());
        }
        let mut pending = frame.as_slice();
        while !pending.is_empty() {
            stream
                .set_write_timeout(Some(remaining(deadline)?))
                .map_err(|_| HISTORY_UNAVAILABLE)?;
            match stream.write(pending) {
                Ok(0) => return Err(HISTORY_UNAVAILABLE.into()),
                Ok(written) => pending = &pending[written..],
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(_) => return Err(HISTORY_UNAVAILABLE.into()),
            }
        }
        let reply = read_history_reply(&mut stream, deadline, account, choice);
        if socket_identity(&path, uid).map_err(|_| HISTORY_UNAVAILABLE)? != inode {
            return Err(HISTORY_UNAVAILABLE.into());
        }
        reply
    }

    #[cfg(target_os = "macos")]
    pub fn start() -> Result<(), String> {
        start_for_channel(
            bosun_credentials::STAGING_STORAGE,
            crate::staging_service::start_local_daemon,
            start_installed,
        )
    }

    #[cfg(target_os = "macos")]
    fn start_for_channel(
        staging: bool,
        bundled: impl FnOnce() -> Result<(), String>,
        installed: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        if staging { bundled() } else { installed() }
    }

    #[cfg(target_os = "macos")]
    fn start_installed() -> Result<(), String> {
        let home = PathBuf::from(env::var_os("HOME").ok_or_else(fail)?);
        let uid = unsafe { libc::getuid() };
        if !home.is_absolute() || uid == 0 {
            return Err(fail());
        }
        // Fixed locations only. Follow symlinks to validate the executable, but keep
        // the stable installation path in launchd's ProgramArguments across upgrades.
        let mut candidates = vec![
            home.join(".local/bin/bosun"),
            PathBuf::from("/opt/homebrew/bin/bosun"),
            PathBuf::from("/usr/local/bin/bosun"),
        ];
        if let Ok(exe) = env::current_exe() {
            if let Some(directory) = exe.parent() {
                candidates.insert(0, directory.join("bosun"));
            }
        }
        let executable = candidates
            .into_iter()
            .find(|path| {
                fs::metadata(path)
                    .is_ok_and(|metadata| metadata.is_file() && metadata.mode() & 0o111 != 0)
            })
            .ok_or_else(fail)?;
        start_service(&executable, uid, &mut run_start_command)
    }

    #[cfg(target_os = "macos")]
    fn run_start_command(executable: &Path, args: &[String]) -> Result<i32, String> {
        use std::process::{Command, Stdio};
        // The installer's own bounded service-manager calls and rollback must finish:
        // forcibly killing it would bypass its finally block and strand its unit lock.
        Command::new(executable)
            .args(args)
            .env_remove("BOSUN_HOME")
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| fail())?
            .code()
            .ok_or_else(fail)
    }

    #[cfg(target_os = "macos")]
    fn start_service(
        executable: &Path,
        uid: u32,
        run: &mut impl FnMut(&Path, &[String]) -> Result<i32, String>,
    ) -> Result<(), String> {
        let manager = Path::new("/bin/launchctl");
        let target = format!("gui/{uid}/dev.bosun.bosund");
        match run(manager, &["print".into(), target.clone()])? {
            0 => {
                // No -k: launchctl must never terminate an already-running daemon.
                // Paired machines intentionally have no pairing socket. Leave them
                // running, and let the bounded socket retry report unavailability.
                let _ = run(manager, &["kickstart".into(), target]);
                Ok(())
            }
            113 => {
                // ESRCH is the installer's own test for an absent GUI service.
                let code = run(
                    executable,
                    &[
                        "service".into(),
                        "install".into(),
                        "--bin".into(),
                        executable.to_str().ok_or_else(fail)?.into(),
                    ],
                )?;
                if code == 0 { Ok(()) } else { Err(fail()) }
            }
            _ => Err(fail()),
        }
    }

    pub fn connect(name: &str) -> Result<i32, String> {
        let project_add = name == "project-add.sock";
        #[cfg(target_os = "macos")]
        let dir = if project_add && bosun_credentials::STAGING_STORAGE {
            let home = PathBuf::from(env::var_os("HOME").ok_or_else(fail)?);
            bosun_credentials::staging_daemon_home(
                env::var_os("BOSUN_HOME").map(PathBuf::from),
                &home,
            ).ok_or_else(fail)?
        } else {
            run_directory()?
        };
        #[cfg(target_os = "linux")]
        let dir = run_directory()?;
        connect_at(dir, name, false)
    }

    #[cfg(target_os = "macos")]
    pub fn connect_staging() -> Result<i32, String> {
        if !bosun_credentials::STAGING_STORAGE { return Err(fail()); }
        let home = crate::staging_service::home()?;
        let dir = bosun_credentials::managed_staging_daemon_home(&home).ok_or_else(fail)?;
        connect_at(dir, "pair.sock", false)
    }

    pub fn connect_local_relay(explicit_path: Option<String>) -> Result<i32, String> {
        let home = PathBuf::from(env::var_os("HOME").ok_or_else(fail)?);
        let explicit = explicit_path.as_deref().map(Path::new);
        let path = validate_local_relay_path(
            explicit,
            &home,
            bosun_credentials::RELEASE_STORAGE,
            bosun_credentials::STAGING_STORAGE,
        )?;
        let dir = path.parent().ok_or_else(fail)?.to_path_buf();
        let name = path.file_name().and_then(|s| s.to_str()).ok_or_else(fail)?;
        connect_at(dir, name, true)
    }

    fn write_all_nonblocking(
        stream: &mut UnixStream,
        bytes: &[u8],
        timeout: Duration,
    ) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        let mut offset = 0;
        while offset < bytes.len() {
            match stream.write(&bytes[offset..]) {
                Ok(0) => return Err(fail()),
                Ok(written) => offset += written,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                        return Err(fail());
                    };
                    if rem.is_zero() {
                        return Err(fail());
                    }
                    let timeout_ms = rem.as_millis().clamp(1, i32::MAX as u128) as libc::c_int;
                    let mut pfd = libc::pollfd {
                        fd: stream.as_raw_fd(),
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    // pfd points to a valid single-element pollfd struct on the stack.
                    let ready = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
                    if ready < 0 {
                        if std::io::Error::last_os_error().kind() == ErrorKind::Interrupted {
                            continue;
                        }
                        return Err(fail());
                    }
                    if ready == 0 {
                        return Err(fail());
                    }
                    if pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
                        return Err(fail());
                    }
                }
                Err(_) => return Err(fail()),
            }
        }
        Ok(())
    }

    fn connect_at(dir: PathBuf, name: &str, persistent: bool) -> Result<i32, String> {
        let project_add = !persistent && name == "project-add.sock";
        let mut state = SOCKET.lock().map_err(|_| fail())?;
        let path = dir.join(name);
        if !persistent && state.1.values().any(|peer| peer.path == path) {
            return Err(fail());
        }
        // getuid has no pointer arguments or side effects.
        let uid = unsafe { libc::getuid() };
        let inode = socket_identity(&path, uid)?;
        let socket = Socket::new(Domain::UNIX, Type::STREAM, None).map_err(|_| fail())?;
        let address = SockAddr::unix(&path).map_err(|_| fail())?;
        socket.connect_timeout(&address, Duration::from_secs(2)).map_err(|_| fail())?;
        let stream = UnixStream::from(socket);
        check_peer(&stream, uid)?;
        stream.set_nonblocking(true).map_err(|_| fail())?;
        let peer = Peer {
            stream,
            path,
            inode,
            uid,
            buffer: Vec::new(),
            read_pos: 0,
            scan_offset: 0,
            last_path_check: Instant::now(),
            sent: 0,
            received: 0,
            max_bytes: if persistent { LOCAL_RELAY_MAX_BYTES } else if project_add { 16 * 1024 } else { MAX_BYTES },
            max_sent: if persistent { u32::MAX } else if project_add { 1 } else { MAX_MESSAGES },
            max_received: if persistent { u32::MAX } else if project_add { 2 } else { MAX_MESSAGES },
            persistent,
            poisoned: false,
        };
        peer.check_path()?;
        state.0 = state.0.checked_add(1).ok_or_else(fail)?;
        let id = state.0;
        state.1.insert(id, peer);
        Ok(id)
    }

    pub fn with<T>(id: i32, run: impl FnOnce(&mut Peer) -> Result<T, String>) -> Result<T, String> {
        let mut state = SOCKET.lock().map_err(|_| fail())?;
        let result = {
            let peer = state.1.get_mut(&id).ok_or_else(fail)?;
            run(peer)
        };
        if state.1.get(&id).is_some_and(|peer| peer.poisoned) {
            state.1.remove(&id);
        }
        result
    }

    pub fn close(id: i32) -> Result<(), String> {
        let mut state = SOCKET.lock().map_err(|_| fail())?;
        state.1.remove(&id);
        Ok(())
    }

    impl Peer {
        fn check_path(&self) -> Result<(), String> {
            if socket_identity(&self.path, self.uid)? != self.inode {
                return Err(fail());
            }
            Ok(())
        }

        pub fn send(&mut self, mut text: String) -> Result<(), String> {
            if self.poisoned {
                return Err(fail());
            }
            self.check_path()?;
            if text.len() > self.max_bytes || (!self.persistent && self.sent >= self.max_sent) || text.contains('\n') {
                return Err(fail());
            }
            self.sent = self.sent.saturating_add(1);
            text.push('\n');
            let result = if self.persistent {
                write_all_nonblocking(&mut self.stream, text.as_bytes(), LOCAL_RELAY_WRITE_TIMEOUT)
            } else {
                // Pair messages are small and bounded. A short/nonblocking write
                // fails the attempt instead of retrying a possibly partial frame.
                self.stream.write_all(text.as_bytes()).map_err(|_| fail())
            };
            if result.is_err() {
                self.poisoned = true;
                let _ = self.stream.shutdown(Shutdown::Both);
            }
            result
        }

        pub fn confirm_live(&mut self) -> Result<(), String> {
            // The only valid frame before a local add is the machine's request.
            // If the receive worker already consumed a later abort, the JS
            // decision callback may not have received that result yet.
            if self.received != 1 || self.receive()?.is_some() || !self.buffer.is_empty() {
                return Err(fail());
            }
            Ok(())
        }

        pub fn receive(&mut self) -> Result<Option<String>, String> {
            if self.poisoned {
                return Err(fail());
            }
            if !self.persistent || self.last_path_check.elapsed() >= PATH_CHECK_INTERVAL {
                self.check_path()?;
                self.last_path_check = Instant::now();
            }
            let mut bytes = [0; 16 * 1024];
            loop {
                if let Some(rel) = self.buffer[self.scan_offset..].iter().position(|&byte| byte == b'\n') {
                    let end = self.scan_offset + rel;
                    let line_len = end - self.read_pos;
                    if line_len > self.max_bytes || (!self.persistent && self.received >= self.max_received) {
                        self.poisoned = true;
                        let _ = self.stream.shutdown(Shutdown::Both);
                        return Err(fail());
                    }
                    let Ok(line) = String::from_utf8(self.buffer[self.read_pos..end].to_vec()) else {
                        self.poisoned = true;
                        let _ = self.stream.shutdown(Shutdown::Both);
                        return Err(fail());
                    };
                    self.received = self.received.saturating_add(1);
                    self.read_pos = end + 1;
                    self.scan_offset = self.read_pos;
                    if self.read_pos == self.buffer.len() {
                        self.buffer.clear();
                        self.read_pos = 0;
                        self.scan_offset = 0;
                    } else if self.read_pos >= 64 * 1024 && self.read_pos * 2 >= self.buffer.len() {
                        self.buffer.drain(..self.read_pos);
                        self.scan_offset -= self.read_pos;
                        self.read_pos = 0;
                    }
                    return Ok(Some(line));
                }
                self.scan_offset = self.buffer.len();
                if self.buffer.len() - self.read_pos > self.max_bytes {
                    self.poisoned = true;
                    let _ = self.stream.shutdown(Shutdown::Both);
                    return Err(fail());
                }
                match self.stream.read(&mut bytes) {
                    Ok(0) => {
                        self.poisoned = true;
                        return Err(fail());
                    }
                    Ok(read) => self.buffer.extend_from_slice(&bytes[..read]),
                    Err(error) if error.kind() == ErrorKind::WouldBlock => return Ok(None),
                    Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => {
                        self.poisoned = true;
                        let _ = self.stream.shutdown(Shutdown::Both);
                        return Err(fail());
                    }
                }
            }
        }
    }

    #[cfg(all(test, target_os = "macos"))]
    mod tests {
        use super::*;

        const ACCOUNT: &str = "acc_abcdefghijklmnopqrstuvwxyz";
        const DEVICE: &str = "dev_abcdefghijklmnopqrstuvwxyz";

        fn history_status() -> serde_json::Value {
            serde_json::json!({
                "v": 0, "t": "native_history_status", "account": ACCOUNT, "device": DEVICE, "enabled": true,
            })
        }

        #[test]
        fn history_consent_requires_the_expected_enrollment_and_result() {
            let mut status = history_status();
            let accepted = parse_history_reply(
                &serde_json::to_vec(&status).unwrap(),
                ACCOUNT,
                Some((DEVICE, true)),
            );
            assert_eq!(
                accepted.unwrap(),
                NativeHistoryConsent {
                    account: ACCOUNT.into(),
                    device: DEVICE.into(),
                    enabled: true
                }
            );
            let unexpected = [
                ("acc_zyxwvutsrqponmlkjihgfedcba", None),
                (ACCOUNT, Some(("dev_zyxwvutsrqponmlkjihgfedcba", true))),
                (ACCOUNT, Some((DEVICE, false))),
            ];
            for (account, choice) in unexpected {
                assert_eq!(
                    parse_history_reply(&serde_json::to_vec(&status).unwrap(), account, choice),
                    Err(HISTORY_UNAVAILABLE.into())
                );
            }
            status["extra"] = serde_json::json!(true);
            assert_eq!(
                parse_history_reply(&serde_json::to_vec(&status).unwrap(), ACCOUNT, None),
                Err(HISTORY_UNAVAILABLE.into())
            );
        }

        #[test]
        fn history_consent_reads_one_bounded_frame() {
            let (mut client, mut daemon) = UnixStream::pair().unwrap();
            check_peer(&client, unsafe { libc::getuid() }).unwrap();
            writeln!(daemon, "{}", history_status()).unwrap();
            assert!(
                read_history_reply(&mut client, Instant::now() + HISTORY_TIMEOUT, ACCOUNT, None)
                    .unwrap()
                    .enabled
            );

            let (mut client, mut daemon) = UnixStream::pair().unwrap();
            daemon.write_all(&[b'x'; HISTORY_MAX_BYTES + 1]).unwrap();
            assert_eq!(
                read_history_reply(&mut client, Instant::now() + HISTORY_TIMEOUT, ACCOUNT, None),
                Err(HISTORY_UNAVAILABLE.into())
            );

            let (mut client, _daemon) = UnixStream::pair().unwrap();
            assert_eq!(
                read_history_reply(
                    &mut client,
                    Instant::now() + Duration::from_millis(25),
                    ACCOUNT,
                    None
                ),
                Err(HISTORY_UNAVAILABLE.into())
            );
        }

        #[test]
        fn staging_start_does_not_fall_back_to_a_standalone_cli() {
            for result in [Ok(()), Err("signature_invalid".into())] {
                let expected = result.clone();
                assert_eq!(
                    start_for_channel(true, || result, || panic!("staging tried the standalone installer")),
                    expected
                );
            }
        }

        #[test]
        fn loaded_service_is_never_reinstalled_or_force_restarted() {
            let mut commands = Vec::new();
            start_service(
                Path::new("/opt/homebrew/bin/bosun"),
                501,
                &mut |exe, args| {
                    commands.push((exe.to_path_buf(), args.to_vec()));
                    Ok(0)
                },
            )
            .unwrap();
            assert_eq!(
                commands,
                vec![
                    (
                        PathBuf::from("/bin/launchctl"),
                        vec!["print".into(), "gui/501/dev.bosun.bosund".into()]
                    ),
                    (
                        PathBuf::from("/bin/launchctl"),
                        vec!["kickstart".into(), "gui/501/dev.bosun.bosund".into()]
                    ),
                ]
            );
        }

        #[test]
        fn absent_service_installs_the_stable_binary_path() {
            let executable = Path::new("/opt/homebrew/bin/bosun");
            let mut commands = Vec::new();
            start_service(executable, 501, &mut |exe, args| {
                commands.push((exe.to_path_buf(), args.to_vec()));
                Ok(if args[0] == "print" { 113 } else { 0 })
            })
            .unwrap();
            assert_eq!(
                commands[1],
                (
                    executable.to_path_buf(),
                    vec![
                        "service".into(),
                        "install".into(),
                        "--bin".into(),
                        "/opt/homebrew/bin/bosun".into(),
                    ]
                )
            );
        }

        #[test]
        fn an_unknown_service_manager_failure_does_not_install() {
            let mut calls = 0;
            let result = start_service(Path::new("/opt/homebrew/bin/bosun"), 501, &mut |_, _| {
                calls += 1;
                Ok(1)
            });
            assert!(result.is_err());
            assert_eq!(calls, 1);
        }

        #[test]
        fn checks_kernel_peer_uid() {
            let (stream, _peer) = UnixStream::pair().unwrap();
            let uid = unsafe { libc::getuid() };
            assert!(check_peer(&stream, uid).is_ok());
            assert!(check_peer(&stream, uid.wrapping_add(1)).is_err());
        }

        #[test]
        fn nonblocking_write_handles_frames_larger_than_64kib() {
            let (mut writer, mut reader) = UnixStream::pair().unwrap();
            writer.set_nonblocking(true).unwrap();
            let payload = format!("{}\n", "a".repeat(128 * 1024));
            let expected = payload.clone();
            let handle = std::thread::spawn(move || {
                // Delay slightly so writer definitely hits WouldBlock on macOS's 8 KiB SO_SNDBUF.
                std::thread::sleep(Duration::from_millis(20));
                let mut received = Vec::with_capacity(expected.len());
                let mut chunk = [0u8; 4096];
                while received.len() < expected.len() {
                    let n = reader.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    received.extend_from_slice(&chunk[..n]);
                }
                received
            });
            write_all_nonblocking(&mut writer, payload.as_bytes(), Duration::from_secs(5)).unwrap();
            let received = handle.join().unwrap();
            assert_eq!(received.len(), payload.len());
            assert_eq!(received, payload.as_bytes());
        }

        #[test]
        fn nonblocking_write_times_out_when_peer_stalls() {
            let (mut writer, _stalled_reader) = UnixStream::pair().unwrap();
            writer.set_nonblocking(true).unwrap();
            let payload = vec![b'b'; 256 * 1024];
            let result = write_all_nonblocking(&mut writer, &payload, Duration::from_millis(40));
            assert!(result.is_err());
        }

        #[test]
        fn local_relay_path_rejects_other_sockets_and_cross_channel() {
            let home = Path::new("/Users/tester");
            // Default paths respect staging vs production channel
            assert_eq!(
                validate_local_relay_path(None, home, false, false).unwrap(),
                home.join("Library/Application Support/Bosun/run/local-relay.sock")
            );
            assert_eq!(
                validate_local_relay_path(None, home, false, true).unwrap(),
                home.join("Library/Application Support/Bosun Staging/run/local-relay.sock")
            );
            // Must reject non-local-relay.sock names, relative paths, and parent dirs
            for bad in [
                "local-relay.sock",
                "/Users/tester/Library/Application Support/Bosun/run/pair.sock",
                "/Users/tester/Library/Application Support/Bosun/run/project-add.sock",
                "/Users/tester/Library/Application Support/Bosun/run/../run/local-relay.sock",
            ] {
                assert!(validate_local_relay_path(Some(Path::new(bad)), home, false, false).is_err(), "expected reject for {bad}");
            }
            // Staging build rejects production socket path
            assert!(validate_local_relay_path(
                Some(&home.join("Library/Application Support/Bosun/run/local-relay.sock")),
                home,
                false,
                true,
            ).is_err());
            assert!(validate_local_relay_path(
                Some(&home.join("Library/Application Support/Bosun Staging/run/local-relay.sock")),
                home,
                false,
                true,
            ).is_ok());
            // Release build rejects staging socket path
            assert!(validate_local_relay_path(
                Some(&home.join("Library/Application Support/Bosun Staging/run/local-relay.sock")),
                home,
                true,
                false,
            ).is_err());
            assert!(validate_local_relay_path(
                Some(&home.join("Library/Application Support/Bosun/run/local-relay.sock")),
                home,
                true,
                false,
            ).is_ok());
        }

        #[test]
        fn peer_executable_verification_enforces_codesign_and_channel() {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let exe = dir.path().join("bosund");
            fs::write(&exe, b"bin").unwrap();
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
            let uid = unsafe { libc::getuid() };

            // Signed release requires dev.bosun.bosund + exact TeamIdentifier
            let mut seen = Vec::new();
            verify_peer_executable_with(
                &exe,
                uid,
                true,
                false,
                None,
                Some("ABCDE12345"),
                |_p, id, team| {
                    seen.push((id.to_owned(), team.to_owned()));
                    id == "dev.bosun.bosund" && team == "ABCDE12345"
                },
            ).unwrap();
            assert_eq!(seen, vec![("dev.bosun.bosund".into(), "ABCDE12345".into())]);

            // Signed staging requires dev.bosun.bosund.staging (rejects production id)
            let mut seen_staging = Vec::new();
            verify_peer_executable_with(
                &exe,
                uid,
                false,
                true,
                None,
                Some("ABCDE12345"),
                |_p, id, team| {
                    seen_staging.push((id.to_owned(), team.to_owned()));
                    id == "dev.bosun.bosund.staging" && team == "ABCDE12345"
                },
            ).unwrap();
            assert_eq!(seen_staging, vec![("dev.bosun.bosund.staging".into(), "ABCDE12345".into())]);

            // Rejects missing TeamIdentifier in release/staging
            assert!(verify_peer_executable_with(&exe, uid, true, false, None, None, |_, _, _| true).is_err());
            assert!(verify_peer_executable_with(&exe, uid, false, true, None, None, |_, _, _| true).is_err());
            // Rejects failed codesign check
            assert!(verify_peer_executable_with(&exe, uid, true, false, None, Some("ABCDE12345"), |_, _, _| false).is_err());

            // Unsigned dev rejects unrelated binary name
            let evil = dir.path().join("evil-client");
            fs::write(&evil, b"bin").unwrap();
            fs::set_permissions(&evil, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(verify_peer_executable_with(&evil, uid, false, false, Some(&exe), None, |_, _, _| true).is_err());
            // Unsigned dev rejects group/world-writable binary
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o777)).unwrap();
            assert!(verify_peer_executable_with(&exe, uid, false, false, Some(&exe), None, |_, _, _| true).is_err());
        }
    }
}
