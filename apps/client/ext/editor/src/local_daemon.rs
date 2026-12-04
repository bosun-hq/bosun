// The plist and state files locate a candidate. Only its live, same-user Unix socket can confirm a machine ID.
use serde_json::{Value, json};
use socket2::{Domain, SockAddr, Socket, Type};
use std::{
    collections::VecDeque,
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    mem::{MaybeUninit, size_of},
    os::{
        fd::AsRawFd,
        unix::{
            fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt},
            net::UnixStream,
        },
    },
    path::{Component, Path, PathBuf},
    time::{Duration, Instant},
};

const PROBE_TIMEOUT: Duration = Duration::from_millis(500);

fn uid() -> u32 {
    // getuid takes no arguments and returns the daemon's state owner for this login.
    unsafe { libc::getuid() }
}

fn absolute(path: &Path) -> bool {
    path.is_absolute() && !path.components().any(|part| part == Component::ParentDir)
}

fn path_parts(path: &Path) -> impl DoubleEndedIterator<Item = OsString> + '_ {
    path.components().filter_map(|part| match part {
        Component::Normal(name) => Some(name.to_owned()),
        Component::ParentDir => Some(OsString::from("..")),
        _ => None,
    })
}

fn stable_directory_mode(meta: &fs::Metadata) -> bool {
    meta.mode() & 0o022 == 0 || meta.mode() & 0o1000 != 0
}

/// Validate ancestors and return the leaf metadata so LaunchAgent lookup can check for absence
/// before requiring a trusted directory for plist reads.
fn checked_directory(
    path: &Path,
    create: bool,
    private: bool,
) -> Result<Option<(PathBuf, fs::Metadata)>, ()> {
    if !absolute(path) {
        return Err(());
    }
    let mut parts = path_parts(path).collect::<VecDeque<_>>();
    if parts.is_empty() {
        return Err(());
    }
    let mut directory = PathBuf::from("/");
    let mut links = 0;
    while let Some(part) = parts.pop_front() {
        if part == ".." {
            directory.pop();
            continue;
        }
        let candidate = directory.join(part);
        let meta = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(error) if create && error.kind() == ErrorKind::NotFound => {
                match fs::DirBuilder::new().mode(0o700).create(&candidate) {
                    Ok(()) => {}
                    Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                    Err(_) => return Err(()),
                }
                fs::symlink_metadata(&candidate).map_err(|_| ())?
            }
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(()),
        };
        if meta.uid() != 0 && meta.uid() != uid() {
            return Err(());
        }
        if !parts.is_empty() && meta.file_type().is_symlink() {
            links += 1;
            if links > 40 {
                return Err(());
            }
            // A missing symlink target is different from a missing directory entry.
            if !create && !fs::metadata(&candidate).is_ok_and(|target| target.is_dir()) {
                return Err(());
            }
            let target = fs::read_link(&candidate).map_err(|_| ())?;
            if target.is_absolute() {
                directory = PathBuf::from("/");
            }
            for part in path_parts(&target).rev() {
                parts.push_front(part);
            }
            continue;
        }
        if !meta.is_dir() {
            return Err(());
        }
        if parts.is_empty() {
            if private && (meta.uid() != uid() || meta.mode() & 0o777 != 0o700) {
                return Err(());
            }
            return Ok(Some((candidate, meta)));
        }
        if !stable_directory_mode(&meta) {
            return Err(());
        }
        directory = candidate;
    }
    Err(())
}

pub(super) fn private_state_directory(path: &Path) -> Option<PathBuf> {
    checked_directory(path, false, true)
        .ok()
        .flatten()
        .map(|(path, _)| path)
}

pub(super) fn ensure_private_state_directory(path: &Path) -> Option<PathBuf> {
    checked_directory(path, true, true)
        .ok()
        .flatten()
        .map(|(path, _)| path)
}

fn owner_file(path: &Path, max_bytes: u64) -> Option<File> {
    // Refuse links and avoid waiting on a FIFO, including if the path was swapped before opening.
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    (meta.is_file()
        && meta.uid() == uid()
        && meta.nlink() == 1
        && meta.mode() & 0o022 == 0
        && meta.len() <= max_bytes)
        .then_some(file)
}

pub(super) fn read_owner_file(path: &Path, max_bytes: u64) -> Option<String> {
    let mut text = String::new();
    owner_file(path, max_bytes)?
        .take(max_bytes + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() as u64 <= max_bytes).then_some(text)
}

#[cfg(target_os = "macos")]
const LAUNCH_AGENT_LABEL: &str = "dev.bosun.bosund";

#[cfg(target_os = "macos")]
fn launch_agent_plist(home: &Path) -> Result<Option<File>, ()> {
    let Some((directory, meta)) =
        checked_directory(&home.join("Library/LaunchAgents"), false, false)?
    else {
        return Ok(None);
    };
    let plist_path = directory.join(format!("{LAUNCH_AGENT_LABEL}.plist"));
    match fs::symlink_metadata(&plist_path) {
        Ok(_) if stable_directory_mode(&meta) => {
            owner_file(&plist_path, 64 * 1024).map(Some).ok_or(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        _ => Err(()),
    }
}

#[cfg(target_os = "macos")]
pub(super) fn launch_agent_home(home: &Path) -> Result<Option<PathBuf>, ()> {
    use std::process::{Command, Stdio};

    launch_agent_home_with(home, |target| {
        Command::new("/bin/launchctl")
            .args(["print", target])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .ok()?
            .code()
    })
}

#[cfg(target_os = "macos")]
fn launch_agent_home_with(
    home: &Path,
    mut print_job: impl FnMut(&str) -> Option<i32>,
) -> Result<Option<PathBuf>, ()> {
    use std::process::{Command, Stdio};

    let Some(file) = launch_agent_plist(home)? else {
        // GUI and user domains have separate job lists. launchctl returns 113 for a missing job.
        for domain in ["gui", "user"] {
            if print_job(&format!("{domain}/{}/{LAUNCH_AGENT_LABEL}", uid())) != Some(113) {
                return Err(());
            }
        }
        return Ok(None);
    };
    // The system parser handles both binary and XML plists, including escaped characters in paths.
    let output = Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-", "--", "-"])
        .stdin(file)
        .stderr(Stdio::null())
        .output()
        .map_err(|_| ())?;
    if !output.status.success() {
        return Err(());
    }
    let plist: Value = serde_json::from_slice(&output.stdout).map_err(|_| ())?;
    if plist["Label"].as_str() != Some(LAUNCH_AGENT_LABEL) {
        return Err(());
    }
    let Some(env) = plist.get("EnvironmentVariables") else {
        return Ok(None);
    };
    let env = env.as_object().ok_or(())?;
    let Some(path) = env.get("BOSUN_HOME") else {
        return Ok(None);
    };
    let path = PathBuf::from(path.as_str().ok_or(())?);
    absolute(&path).then_some(Some(path)).ok_or(())
}

fn socket_identity(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::symlink_metadata(path).ok()?;
    (meta.file_type().is_socket() && meta.uid() == uid()).then(|| (meta.dev(), meta.ino()))
}

#[cfg(target_os = "linux")]
fn peer_matches(stream: &UnixStream, pid: libc::pid_t) -> bool {
    socket_option::<libc::ucred>(stream, libc::SOL_SOCKET, libc::SO_PEERCRED)
        .is_some_and(|peer| peer.pid == pid && peer.uid == uid())
}

#[cfg(target_os = "macos")]
fn peer_matches(stream: &UnixStream, pid: libc::pid_t) -> bool {
    let (mut peer_uid, mut peer_gid) = (0, 0);
    // The descriptor belongs to the connected socket and both pointers are valid outputs.
    let status = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut peer_uid, &mut peer_gid) };
    status == 0
        && peer_uid == uid()
        && socket_option::<libc::pid_t>(stream, libc::SOL_LOCAL, libc::LOCAL_PEERPID) == Some(pid)
}

fn socket_option<T>(stream: &UnixStream, level: libc::c_int, name: libc::c_int) -> Option<T> {
    let mut value = MaybeUninit::<T>::uninit();
    let mut len = size_of::<T>() as libc::socklen_t;
    // The caller supplies the OS type for this socket option. getsockopt writes at most len bytes.
    let status = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            level,
            name,
            value.as_mut_ptr().cast(),
            &mut len,
        )
    };
    if status != 0 || len as usize != size_of::<T>() {
        return None;
    }
    // Both callers use fixed-size integer or integer-only credential types.
    Some(unsafe { value.assume_init() })
}

struct Endpoint {
    directory: PathBuf,
    pid: libc::pid_t,
}

impl Endpoint {
    fn from_directory(directory: PathBuf) -> Option<Self> {
        let record: Value =
            serde_json::from_str(&read_owner_file(&directory.join("bosund.pid"), 8192)?).ok()?;
        let pid = libc::pid_t::try_from(record["pid"].as_u64()?).ok()?;
        (pid > 0).then_some(Self { directory, pid })
    }

    fn connect(&self) -> Option<UnixStream> {
        let path = self.directory.join(format!("editor-{}.sock", self.pid));
        let inode = socket_identity(&path)?;
        let socket = Socket::new(Domain::UNIX, Type::STREAM, None).ok()?;
        socket
            .connect_timeout(&SockAddr::unix(&path).ok()?, PROBE_TIMEOUT)
            .ok()?;
        let stream = UnixStream::from(socket);
        (peer_matches(&stream, self.pid) && socket_identity(&path) == Some(inode)).then_some(stream)
    }
}

fn http_status(mut stream: UnixStream, request: &str, timeout: Duration) -> Option<u16> {
    let deadline = Instant::now() + timeout;
    stream.set_write_timeout(Some(timeout)).ok()?;
    stream.write_all(request.as_bytes()).ok()?;
    let mut buffer = [0; 128];
    let mut used = 0;
    while used < buffer.len() {
        stream
            .set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?))
            .ok()?;
        let read = stream.read(&mut buffer[used..]).ok()?;
        if read == 0 {
            return None;
        }
        used += read;
        if let Some(end) = buffer[..used].iter().position(|byte| *byte == b'\n') {
            let line = std::str::from_utf8(&buffer[..end]).ok()?;
            let (version, status) = line.split_once(' ')?;
            if !matches!(version, "HTTP/1.1" | "HTTP/1.0") {
                return None;
            }
            return status.split_whitespace().next()?.parse().ok();
        }
    }
    None
}

fn post_open(stream: UnixStream, body: &Value, timeout: Duration) -> Option<u16> {
    let body = body.to_string();
    http_status(
        stream,
        &format!(
            "POST /open HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len(),
        ),
        timeout,
    )
}

fn base32_id(id: &str) -> bool {
    id.len() == 26
        && id
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'2'..=b'7'))
}

pub(super) struct LocalDaemon {
    endpoint: Endpoint,
    pub(super) machine_id: String,
    pub(super) legacy_machine_id: Option<String>,
}

impl LocalDaemon {
    fn verify(endpoint: Endpoint, stream: UnixStream) -> Option<Self> {
        let directory = &endpoint.directory;
        let machine_id = read_owner_file(&directory.join("editor-machine-id"), 128)?;
        if !machine_id.strip_prefix("dev_").is_some_and(base32_id) {
            return None;
        }
        let config: Option<Value> = read_owner_file(&directory.join("config.json"), 64 * 1024)
            .and_then(|text| serde_json::from_str(&text).ok());
        let legacy_machine_id = config
            .as_ref()
            .and_then(|value| value.pointer("/device/id"))
            .and_then(Value::as_str)
            // The placeholder predates signed device IDs. It cannot stand in for another relay machine.
            .filter(|id| base32_id(id))
            .map(str::to_owned);
        let mut query = format!("machineId={machine_id}");
        if let Some(legacy) = &legacy_machine_id {
            query.push_str(&format!("&legacyMachineId={legacy}"));
        }
        let status = http_status(
            stream,
            &format!(
                "GET /identity?{query} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            ),
            PROBE_TIMEOUT,
        )?;
        match status {
            204 => {}
            405 => {
                // Older daemons check the ID before validating the /open payload. With no path or
                // editor, a matching ID gets 400 and a mismatch gets 403. This cannot launch anything.
                for id in std::iter::once(&machine_id).chain(legacy_machine_id.as_ref()) {
                    if post_open(
                        endpoint.connect()?,
                        &json!({ "machineId": id }),
                        PROBE_TIMEOUT,
                    ) != Some(400)
                    {
                        return None;
                    }
                }
            }
            _ => return None,
        }
        Some(Self {
            endpoint,
            machine_id,
            legacy_machine_id,
        })
    }

    pub(super) fn open(&self, body: &Value) -> Result<(), String> {
        let id = body["machineId"].as_str().ok_or("EDITOR_WRONG_MACHINE")?;
        if id != self.machine_id && self.legacy_machine_id.as_deref() != Some(id) {
            return Err("EDITOR_WRONG_MACHINE".into());
        }
        let stream = self.endpoint.connect().ok_or("BOSUND_UNAVAILABLE")?;
        match post_open(stream, body, Duration::from_secs(5)) {
            Some(204) => Ok(()),
            Some(403) => Err("EDITOR_WRONG_MACHINE".into()),
            Some(404) => Err("EDITOR_PATH_UNAVAILABLE".into()),
            Some(422) => Err("EDITOR_LAUNCH_FAILED".into()),
            _ => Err("BOSUND_UNAVAILABLE".into()),
        }
    }
}

/// Select the configured state directory before resolving any live socket.
pub(super) fn preferred_home(
    explicit: Option<PathBuf>,
    installed: impl FnOnce() -> Result<Option<PathBuf>, ()>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(path) = explicit {
        return absolute(&path).then_some(path);
    }
    installed()
        .ok()?
        .or_else(|| home.map(|path| path.join(".bosun")))
}

pub(super) fn resolve(path: &Path) -> Result<Option<LocalDaemon>, ()> {
    if private_state_directory(path).is_none() {
        return Ok(None);
    }
    // Keep the selected spelling for connect because a system alias can be shorter than sun_path.
    let Some(endpoint) = Endpoint::from_directory(path.to_owned()) else {
        return Ok(None);
    };
    let Some(stream) = endpoint.connect() else {
        return Ok(None);
    };
    LocalDaemon::verify(endpoint, stream).map(Some).ok_or(())
}

#[cfg(test)]
mod tests;
