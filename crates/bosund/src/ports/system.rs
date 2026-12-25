//! Finds the TCP listeners of a running agent on literal loopback addresses, and proves whose they are
//! (`apps/bosund/src/ports/system.ts`). Everything here blocks for a short time.

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;

const MAX_PROCESSES: usize = 4096;
const MAX_SELECTED: usize = 128;
const MAX_ANCESTORS: usize = 64;
const MAX_NAME: usize = 64;

/// The first process of an agent. The start time tells it from a later process with the same pid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Launch {
    pub thread: String,
    pub pid: u32,
    pub start: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Process {
    pub pid: u32,
    parent: u32,
    group: u32,
    start: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SocketRow {
    key: String,
    address: IpAddr,
    port: u16,
    /// The port on the other side, 0 for a listener.
    peer: u16,
}

/// One listening socket with the process that holds it and the agent it belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Listener {
    key: String,
    pub address: IpAddr,
    pub port: u16,
    pub owner: Process,
    pub root: Process,
}

impl Listener {
    pub(super) fn group(&self) -> u32 {
        self.owner.group
    }

    pub(super) fn same(&self, other: &Listener) -> bool {
        let id = |p: &Process| (p.pid, p.start.clone());
        (&self.key, self.address, self.port) == (&other.key, other.address, other.port)
            && id(&self.owner) == id(&other.owner)
            && id(&self.root) == id(&other.root)
    }

    pub(super) fn launched_by(&self, launch: &Launch) -> bool {
        self.root.pid == launch.pid && self.root.start == launch.start
    }
}

/// `None` where the process can't be inspected, which leaves discovery off for it.
pub(crate) fn capture_launch(pid: u32, thread: &str) -> Option<Launch> {
    let root = lookup(pid)?;
    (root.parent == std::process::id()).then(|| Launch { thread: thread.to_owned(), pid, start: root.start })
}

/// The file name of the program that a process runs, for display.
pub(super) fn name(process: &Process) -> Option<String> {
    let path = program(process.pid)?;
    if lookup(process.pid)?.start != process.start {
        return None;
    }
    // Linux marks a program whose file was replaced since it started.
    let name = path.file_name()?.to_string_lossy();
    let name: String = name.trim_end_matches(" (deleted)").chars().filter(|c| !c.is_control()).take(MAX_NAME).collect();
    Some(name).filter(|name| !name.is_empty())
}

fn owns(root: &Process, owner: &Process) -> bool {
    let own = std::process::id();
    let mut next = lookup(owner.pid);
    if next.as_ref().is_none_or(|now| now.start != owner.start) {
        return false;
    }
    for _ in 0..MAX_ANCESTORS {
        let Some(process) = next else { return false };
        if process.pid == root.pid {
            return process.start == root.start && process.parent == own;
        }
        if process.parent <= 1 || process.parent == own {
            return false;
        }
        next = lookup(process.parent);
    }
    false
}

pub(super) fn discover(launches: &[Launch]) -> io::Result<HashMap<String, Vec<Listener>>> {
    let mut result: HashMap<String, Vec<Listener>> = HashMap::new();
    if launches.is_empty() {
        return Ok(result);
    }
    let own = std::process::id();
    let parents = parents()?;
    let roots: HashMap<u32, &Launch> = launches.iter().map(|launch| (launch.pid, launch)).collect();
    let mut selected = BTreeMap::new();
    for pid in parents.keys() {
        let mut cursor = parents.get(pid).copied();
        for _ in 0..MAX_ANCESTORS {
            let Some(parent) = cursor.filter(|parent| *parent != own) else { break };
            if let Some(launch) = roots.get(&parent) {
                selected.insert(*pid, *launch);
                break;
            }
            cursor = parents.get(&parent).copied();
        }
    }
    if selected.len() > MAX_SELECTED {
        return Ok(result);
    }
    let pids: Vec<u32> = selected.keys().copied().collect();
    for (pid, rows) in sockets(&pids)? {
        let listening: Vec<SocketRow> = rows.into_iter().filter(|row| row.peer == 0 && row.port != 0).collect();
        let Some(launch) = selected.get(&pid).filter(|_| !listening.is_empty()) else { continue };
        let (Some(root), Some(owner)) = (lookup(launch.pid), lookup(pid)) else { continue };
        if root.start != launch.start || !owns(&root, &owner) {
            continue;
        }
        result.entry(launch.thread.clone()).or_default().extend(listening.into_iter().map(|row| Listener {
            key: row.key,
            address: row.address,
            port: row.port,
            owner: owner.clone(),
            root: root.clone(),
        }));
    }
    Ok(result)
}

/// Whether the listener still is the same socket of the same process, and holds the connection from `peer`.
pub(super) fn verify(listener: &Listener, peer: Option<u16>) -> bool {
    let Listener { owner, root, .. } = listener;
    if !owns(root, owner) {
        return false;
    }
    let Ok(rows) = sockets(&[owner.pid]) else { return false };
    let here = |row: &&SocketRow| row.address == listener.address && row.port == listener.port;
    let rows: Vec<&SocketRow> = rows.iter().flat_map(|(_, rows)| rows).filter(here).collect();
    let listening: Vec<_> = rows.iter().filter(|row| row.peer == 0).collect();
    listening.len() == 1
        && listening[0].key == listener.key
        && peer.is_none_or(|peer| rows.iter().any(|row| row.peer == peer))
        && owns(root, owner)
}

#[cfg(target_os = "linux")]
mod os {
    use super::*;
    use std::fs;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    const MAX_FDS: usize = 4096;
    const MAX_TCP_TABLE: usize = 2 * 1024 * 1024;
    const MAX_GROUP: usize = 32;

    fn names(path: &Path, limit: usize) -> io::Result<Vec<String>> {
        let mut names = Vec::new();
        for entry in fs::read_dir(path)? {
            names.push(entry?.file_name().to_string_lossy().into_owned());
            if names.len() > limit {
                return Err(io::Error::other("procfs enumeration limit"));
            }
        }
        Ok(names)
    }

    fn stat(pid: u32, directory: &Path) -> io::Result<(Process, char)> {
        let value = fs::read_to_string(directory.join("stat"))?;
        let invalid = || io::Error::other("invalid procfs stat");
        let end = value.rfind(')').filter(|_| value.starts_with(&format!("{pid} ("))).ok_or_else(invalid)?;
        let fields: Vec<&str> = value[end + 1..].split_whitespace().collect();
        let number = |index: usize| fields.get(index).and_then(|field| field.parse().ok()).ok_or_else(invalid);
        let start: u64 = fields.get(19).and_then(|field| field.parse().ok()).ok_or_else(invalid)?;
        let state = fields[0].chars().next().ok_or_else(invalid)?;
        Ok((Process { pid, parent: number(1)?, group: number(2)?, start: start.to_string() }, state))
    }

    fn uid() -> u32 {
        // SAFETY: `getuid` has no preconditions.
        unsafe { libc::getuid() }
    }

    pub(super) fn lookup(pid: u32) -> Option<Process> {
        let directory = Path::new("/proc").join(pid.to_string());
        if fs::metadata(&directory).ok()?.uid() != uid() {
            return None;
        }
        stat(pid, &directory).ok().filter(|(_, state)| *state != 'Z').map(|(process, _)| process)
    }

    pub(super) fn program(pid: u32) -> Option<PathBuf> {
        fs::read_link(Path::new("/proc").join(pid.to_string()).join("exe")).ok()
    }

    pub(super) fn parents() -> io::Result<HashMap<u32, u32>> {
        let pids = names(Path::new("/proc"), MAX_PROCESSES)?;
        Ok(pids.iter().filter_map(|name| lookup(name.parse().ok()?)).map(|p| (p.pid, p.parent)).collect())
    }

    fn loopback(host: &str) -> Option<IpAddr> {
        match host {
            "0100007F" => Some(Ipv4Addr::LOCALHOST.into()),
            "00000000000000000000000001000000" => Some(Ipv6Addr::LOCALHOST.into()),
            _ => None,
        }
    }

    fn table() -> io::Result<HashMap<String, SocketRow>> {
        const LIVE: [&str; 7] = ["0A", "01", "04", "05", "08", "09", "0B"];
        let mut rows = HashMap::new();
        for file in ["/proc/self/net/tcp", "/proc/self/net/tcp6"] {
            let text = match fs::read_to_string(file) {
                Err(err) if err.kind() == io::ErrorKind::NotFound && file.ends_with('6') => continue,
                text => text?,
            };
            if text.len() > MAX_TCP_TABLE {
                return Err(io::Error::other("TCP table limit"));
            }
            for line in text.lines().skip(1) {
                let fields: Vec<&str> = line.split_whitespace().collect();
                let [_, local, remote, state, _, _, _, _, _, key, ..] = fields[..] else { continue };
                let (Some((host, port)), Some((remote_host, peer))) = (local.split_once(':'), remote.split_once(':')) else {
                    continue;
                };
                let Some(address) = loopback(host).filter(|_| key != "0" && LIVE.contains(&state)) else { continue };
                let listens = state == "0A";
                if !listens && loopback(remote_host) != Some(address) {
                    continue;
                }
                let (Ok(port), Ok(peer)) = (u16::from_str_radix(port, 16), u16::from_str_radix(peer, 16)) else { continue };
                let row = SocketRow { key: key.to_owned(), address, port, peer: if listens { 0 } else { peer } };
                rows.insert(row.key.clone(), row);
            }
        }
        Ok(rows)
    }

    pub(super) fn sockets(pids: &[u32]) -> io::Result<Vec<(u32, Vec<SocketRow>)>> {
        let table = table()?;
        let own = fs::read_link("/proc/self/ns/net")?;
        let of = |pid: u32| -> io::Result<Vec<SocketRow>> {
            let root = Path::new("/proc").join(pid.to_string());
            if fs::read_link(root.join("ns/net"))? != own {
                return Ok(Vec::new());
            }
            let mut rows = BTreeMap::new();
            for fd in names(&root.join("fd"), MAX_FDS)? {
                // The process may have closed this descriptor already.
                let Ok(target) = fs::read_link(root.join("fd").join(fd)) else { continue };
                let target = target.to_string_lossy();
                let key = target.strip_prefix("socket:[").and_then(|rest| rest.strip_suffix(']'));
                if let Some(row) = key.and_then(|key| table.get(key)) {
                    rows.insert(row.key.clone(), row.clone());
                }
            }
            Ok(rows.into_values().collect())
        };
        Ok(pids.iter().map(|pid| (*pid, of(*pid).unwrap_or_default())).collect())
    }

    /// A restricted procfs can omit other users entirely. True only for the procfs of our PID namespace with
    /// unrestricted visibility, on which a missing entry means that there is no such process.
    fn proc_visible(proc: &Path, own: u32) -> io::Result<bool> {
        if fs::read_link(proc.join("self"))? != Path::new(&own.to_string()) {
            return Ok(false);
        }
        let status = fs::read_to_string(proc.join("self/status"))?;
        let namespaces = status.lines().find_map(|line| line.strip_prefix("NSpid:"));
        if namespaces.map(str::trim) != Some(own.to_string().as_str()) {
            return Ok(false);
        }
        let mounts = fs::read_to_string(proc.join("self/mountinfo"))?;
        let mounts: Vec<Vec<&str>> = mounts.lines().map(|line| line.split(' ').collect()).collect();
        let at = |fields: &Vec<&str>| fields.get(4).copied().unwrap_or_default().to_owned();
        let mut main = mounts.iter().filter(|fields| at(fields) == "/proc");
        let (Some(mount), None) = (main.next(), main.next()) else { return Ok(false) };
        let Some(separator) = mount.iter().position(|field| *field == "-").filter(|index| *index >= 6) else {
            return Ok(false);
        };
        let hides = |option: &str| option.starts_with("hidepid=") && option != "hidepid=0";
        let covered = mounts.iter().any(|fields| {
            let at = at(fields);
            let first = at.strip_prefix("/proc/").and_then(|rest| rest.split('/').next()).unwrap_or_default();
            first == "self" || first == "thread-self" || (!first.is_empty() && first.bytes().all(|b| b.is_ascii_digit()))
        });
        Ok(mount[3] == "/"
            && mount.get(separator + 1) == Some(&"proc")
            && mount.get(separator + 3).is_some_and(|options| !options.is_empty() && !options.split(',').any(hides))
            && !covered)
    }

    /// Every member of the group, or `None` when the list may be incomplete or holds another user's process.
    pub(super) fn group_members(group: u32, uid: u32, proc: &Path, own: u32) -> Option<Vec<Process>> {
        if !proc_visible(proc, own).ok()? {
            return None;
        }
        let mut members = Vec::new();
        for name in names(proc, MAX_PROCESSES).ok()? {
            let Ok(pid) = name.parse::<u32>() else { continue };
            let directory = proc.join(&name);
            let (process, state) = match stat(pid, &directory) {
                Ok(found) => found,
                Err(err) => {
                    let ended = err.kind() == io::ErrorKind::NotFound || err.raw_os_error() == Some(libc::ESRCH);
                    if ended && !directory.exists() {
                        continue;
                    }
                    return None;
                }
            };
            if process.group != group {
                continue;
            }
            let status = fs::read_to_string(directory.join("status")).ok()?;
            let uids: Vec<&str> = status.lines().find_map(|line| line.strip_prefix("Uid:"))?.split_whitespace().collect();
            let own_user = uids.len() == 4 && uids.iter().all(|value| value.parse() == Ok(uid));
            if state == 'Z' || members.len() == MAX_GROUP || !own_user {
                return None;
            }
            members.push(process);
        }
        Some(members)
    }

    fn pin(pid: u32) -> Option<OwnedFd> {
        // SAFETY: `pidfd_open` takes a pid and flags, and returns a new descriptor or -1.
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
        // SAFETY: a returned descriptor is ours alone.
        (fd >= 0).then(|| unsafe { OwnedFd::from_raw_fd(fd as libc::c_int) })
    }

    /// Stops only an isolated group whose verified members can each be pinned to a process instance.
    pub(crate) fn stop_group(listener: &Listener, authorized: impl Fn() -> bool, verify: impl Fn(&Listener) -> bool) -> bool {
        let Listener { owner, root, .. } = listener;
        let group = owner.group;
        if group <= 1 || group == root.group || group == root.pid || !verify(listener) {
            return false;
        }
        let members = || group_members(group, uid(), Path::new("/proc"), std::process::id());
        let mut pinned = Vec::new();
        for member in members().unwrap_or_default() {
            if member.pid == root.pid || !owns(root, &member) {
                return false;
            }
            let Some(fd) = pin(member.pid) else { return false };
            pinned.push((member, fd));
        }
        let holds = |pid: u32, start: Option<&str>| {
            pinned.iter().any(|(member, _)| member.pid == pid && start.is_none_or(|start| member.start == start))
        };
        if !holds(owner.pid, Some(&owner.start)) || !holds(group, None) || !verify(listener) {
            return false;
        }
        let Some(current) = members() else { return false };
        let same = current.len() == pinned.len()
            && current.iter().all(|member| holds(member.pid, Some(&member.start)) && owns(root, member));
        if !same || !authorized() {
            return false;
        }
        // Only through the pinned descriptors. An exit or a reused pid can never redirect a signal.
        let mut sent = true;
        for (_, fd) in &pinned {
            // SAFETY: `fd` is an open pidfd and a null `siginfo` is allowed.
            let rc = unsafe {
                libc::syscall(libc::SYS_pidfd_send_signal, fd.as_raw_fd(), libc::SIGTERM, std::ptr::null::<libc::siginfo_t>(), 0)
            };
            sent &= rc == 0;
        }
        sent
    }
}

#[cfg(target_os = "macos")]
mod os {
    use super::*;
    use std::process::Command;

    extern "C" {
        fn proc_pidfdinfo(pid: libc::c_int, fd: libc::c_int, flavor: libc::c_int, buffer: *mut libc::c_void, size: libc::c_int) -> libc::c_int;
    }

    pub(super) fn lookup(pid: u32) -> Option<Process> {
        // SAFETY: `info` is a zeroed `proc_bsdinfo` of exactly `size` bytes.
        let info = unsafe {
            let mut info: libc::proc_bsdinfo = std::mem::zeroed();
            let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
            let pid = libc::c_int::try_from(pid).ok()?;
            let read = libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size);
            (read == size && info.pbi_uid == libc::getuid()).then_some(info)?
        };
        (info.pbi_pid == pid).then(|| Process {
            pid,
            parent: info.pbi_ppid,
            group: info.pbi_pgid,
            start: format!("{}:{}", info.pbi_start_tvsec, info.pbi_start_tvusec),
        })
    }

    pub(super) fn program(pid: u32) -> Option<PathBuf> {
        let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the buffer is as long as the size given.
        let read = unsafe { libc::proc_pidpath(pid as libc::c_int, path.as_mut_ptr().cast(), path.len() as u32) };
        let path = path.get(..usize::try_from(read).ok()?)?;
        Some(PathBuf::from(String::from_utf8_lossy(path).into_owned()))
    }

    fn tool(argv: &[&str]) -> io::Result<String> {
        let output = Command::new(argv[0])
            .args(&argv[1..])
            .env_clear()
            .env("PATH", "/bin:/usr/bin:/usr/sbin")
            .env("LC_ALL", "C")
            .output()?;
        if !output.status.success() || output.stdout.len() >= 256 * 1024 {
            return Err(io::Error::other("process inspection failed"));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    pub(super) fn parents() -> io::Result<HashMap<u32, u32>> {
        let text = tool(&["/bin/ps", "-axo", "pid=,ppid=,uid="])?;
        if text.lines().count() > MAX_PROCESSES {
            return Ok(HashMap::new());
        }
        // SAFETY: `getuid` has no preconditions.
        let own = unsafe { libc::getuid() };
        let row = |line: &str| {
            let mut fields = line.split_whitespace().map(|field| field.parse::<u32>().ok());
            let (pid, parent, uid) = (fields.next()??, fields.next()??, fields.next()??);
            (uid == own).then_some((pid, parent))
        };
        Ok(text.lines().filter_map(row).collect())
    }

    /// `struct socket_fdinfo` of `PROC_PIDFDSOCKETINFO`: address, state and identity from one kernel call.
    fn socket(pid: u32, fd: i32) -> Option<SocketRow> {
        let mut bytes = [0u8; 792];
        // SAFETY: the buffer is as long as the size given.
        let read = unsafe { proc_pidfdinfo(pid as libc::c_int, fd, 3, bytes.as_mut_ptr().cast(), 792) };
        let int = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
        let long = |at: usize| u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap());
        let port = |at: usize| u16::from_be_bytes([bytes[at], bytes[at + 1]]);
        let state = int(344);
        if read != 792 || int(256) != 2 || !(state == 1 || (4..=9).contains(&state)) {
            return None;
        }
        let loopback = |at: usize| -> Option<IpAddr> {
            let address: IpAddr = match int(184) {
                2 => Ipv4Addr::from(<[u8; 4]>::try_from(&bytes[at + 12..at + 16]).unwrap()).into(),
                30 => Ipv6Addr::from(<[u8; 16]>::try_from(&bytes[at..at + 16]).unwrap()).into(),
                _ => return None,
            };
            (address == Ipv4Addr::LOCALHOST || address == Ipv6Addr::LOCALHOST).then_some(address)
        };
        let address = loopback(312)?;
        if state != 1 && loopback(296) != Some(address) {
            return None;
        }
        let (handle, generation, tcp) = (long(160), long(272), long(376));
        (handle != 0 && tcp != 0).then(|| SocketRow {
            key: format!("{handle}:{generation}:{tcp}"),
            address,
            port: port(268),
            peer: if state == 1 { 0 } else { port(264) },
        })
    }

    pub(super) fn sockets(pids: &[u32]) -> io::Result<Vec<(u32, Vec<SocketRow>)>> {
        if pids.is_empty() {
            return Ok(Vec::new());
        }
        let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        // `lsof` fails when nothing matches.
        let text = tool(&["/usr/sbin/lsof", "-nP", "-a", "-p", &list, "-iTCP", "-Fpf"]).unwrap_or_default();
        let mut rows: BTreeMap<u32, Vec<SocketRow>> = BTreeMap::new();
        let mut pid = 0;
        for line in text.lines() {
            if let Some(value) = line.strip_prefix('p') {
                pid = value.parse().unwrap_or(0);
            }
            let fd = line.strip_prefix('f').and_then(|fd| fd.parse().ok()).filter(|_| pids.contains(&pid));
            if let Some(row) = fd.and_then(|fd| socket(pid, fd)) {
                rows.entry(pid).or_default().push(row);
            }
        }
        Ok(rows.into_iter().collect())
    }

    pub(crate) fn stop_group(_: &Listener, _: impl Fn() -> bool, _: impl Fn(&Listener) -> bool) -> bool {
        false
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod os {
    use super::*;

    pub(super) fn lookup(_: u32) -> Option<Process> {
        None
    }
    pub(super) fn program(_: u32) -> Option<PathBuf> {
        None
    }
    pub(super) fn parents() -> io::Result<HashMap<u32, u32>> {
        Ok(HashMap::new())
    }
    pub(super) fn sockets(_: &[u32]) -> io::Result<Vec<(u32, Vec<SocketRow>)>> {
        Ok(Vec::new())
    }
    pub(crate) fn stop_group(_: &Listener, _: impl Fn() -> bool, _: impl Fn(&Listener) -> bool) -> bool {
        false
    }
}

use os::{lookup, parents, program, sockets};
pub(super) use os::stop_group;

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    #[test]
    fn a_group_needs_complete_membership_and_our_own_user() {
        let proc = tempfile::tempdir().unwrap();
        let proc = proc.path();
        let add = |pid: u32, group: u32, uid: u32| {
            let dir = proc.join(pid.to_string());
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("stat"), format!("{pid} (worker) S 1 {group} {}42\n", "0 ".repeat(16))).unwrap();
            fs::write(dir.join("status"), format!("Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n")).unwrap();
        };
        let members = || {
            let found = os::group_members(10, 1000, proc, 10)?;
            Some(found.iter().map(|member| member.pid).collect::<Vec<_>>())
        };
        let mount = "1 0 0:1 / /proc rw - proc proc rw";
        add(10, 10, 1000);
        symlink("10", proc.join("self")).unwrap();
        fs::write(proc.join("self/status"), "NSpid:\t10\nUid:\t1000\t1000\t1000\t1000\n").unwrap();
        fs::write(proc.join("self/mountinfo"), mount).unwrap();
        add(11, 11, 2000);
        assert_eq!(members(), Some(vec![10]));
        symlink("vanished", proc.join("13")).unwrap();
        assert_eq!(members(), Some(vec![10]));
        add(12, 10, 2000);
        assert_eq!(members(), None);
        fs::remove_file(proc.join("12/stat")).unwrap();
        assert_eq!(members(), None);
        fs::remove_dir_all(proc.join("12")).unwrap();
        assert_eq!(members(), Some(vec![10]));
        fs::write(proc.join("self/mountinfo"), format!("{mount},hidepid=2")).unwrap();
        assert_eq!(members(), None);
    }
}
