//! Makes a folder that the person picked in the system's folder chooser a project of this computer, over the
//! daemon's `project-add.sock`. The path goes to the daemon on this computer and nowhere else.

use super::*;
use std::path::Path;

/// The daemon ends an exchange after the same time.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);

const MAX_BYTES: usize = 16 * 1024;

/// What the daemon says about a folder it does not take.
const REFUSALS: [&str; 8] = [
    "not_absolute",
    "not_found",
    "not_directory",
    "not_readable",
    "inside_bosun_home",
    "too_broad",
    "unavailable",
    "busy",
];

impl ClientEngine {
    /// Answers the project's ID, also when the folder was a project before.
    pub async fn add_local_folder(&self, machine_id: &str, path: PathBuf) -> Result<String, EngineError> {
        let (client, list) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if !d.state.machines.iter().any(|m| m.id == machine_id && m.is_local) {
                return Err(EngineError::MachineNotFound(machine_id.to_owned()));
            }
            (d.identity.clone(), d.device_list.clone().ok_or_else(|| refused("unavailable"))?)
        };
        let machine = machine_id.to_owned();
        tokio::task::spawn_blocking(move || {
            let dir = editor::resolve_local_socket_dir(None).ok_or_else(|| refused("unavailable"))?;
            add_folder_at(&dir, &list, &client, &machine, &path)
        })
        .await
        .unwrap_or_else(|_| Err(refused("unavailable")))
    }
}

fn refused(code: &str) -> EngineError {
    EngineError::CommandRejected(code.to_owned())
}

#[cfg(not(unix))]
fn add_folder_at(_: &Path, _: &DeviceList, _: &DeviceIdentity, _: &str, _: &Path) -> Result<String, EngineError> {
    Err(refused("unsupported"))
}

#[cfg(unix)]
fn add_folder_at(
    dir: &Path,
    list: &DeviceList,
    client: &DeviceIdentity,
    machine: &str,
    path: &Path,
) -> Result<String, EngineError> {
    use bosun_protocol::local_project_add_proof;

    let folder = folder_identity(path)?;
    let path = path.to_str().ok_or_else(|| refused("not_readable"))?;
    let unavailable = |_| refused("unavailable");
    let mut daemon = editor::LocalPairClient::connect_path(&dir.join("project-add.sock"), MAX_BYTES)
        .map_err(unavailable)?;
    let read = |daemon: &mut editor::LocalPairClient| -> Result<Value, EngineError> {
        let line = daemon.recv_line(ANSWER_TIMEOUT).map_err(unavailable)?;
        // A daemon that checks too many folders already closes the connection.
        serde_json::from_str(&line.ok_or_else(|| refused("busy"))?).map_err(|_| refused("unavailable"))
    };
    let challenge = read(&mut daemon)?;
    let proof = local_project_add_proof(list, client, &challenge, path, &folder, machine, now_ms())
        .map_err(|_| refused("unavailable"))?;
    let proof = serde_json::to_string(&proof).map_err(|_| refused("unavailable"))?;
    daemon.send_line(&proof).map_err(unavailable)?;
    let answer = read(&mut daemon)?;
    if answer["t"] != "local_project_add_result" {
        return Err(refused("unavailable"));
    }
    match (answer["outcome"].as_str(), answer["project"].as_str()) {
        (Some("applied" | "duplicate"), Some(project)) => Ok(project.to_owned()),
        _ => {
            let reason = answer["reason"].as_str().filter(|reason| REFUSALS.contains(reason));
            Err(refused(reason.unwrap_or("unavailable")))
        }
    }
}

/// Says which folder was picked, so that the daemon does not add another one that took its place.
#[cfg(unix)]
fn folder_identity(path: &Path) -> Result<bosun_protocol::LocalProjectDirectory, EngineError> {
    use std::os::unix::fs::MetadataExt;

    let info = std::fs::metadata(path).map_err(|err| {
        refused(if err.kind() == std::io::ErrorKind::NotFound { "not_found" } else { "not_readable" })
    })?;
    if !info.is_dir() {
        return Err(refused("not_directory"));
    }
    let born = info.created().ok().and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok());
    Ok(bosun_protocol::LocalProjectDirectory {
        device: info.dev().to_string(),
        inode: info.ino().to_string(),
        birthtime_ns: born.map(|at| at.as_nanos()).filter(|ns| *ns > 0).ok_or_else(|| refused("not_readable"))?.to_string(),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use bosun_protocol::{create_local_identity_bundle, local_project_add_challenge, open_local_project_add_proof};
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;

    #[test]
    fn a_picked_folder_goes_to_the_daemon_with_a_proof() {
        let home = tempfile::tempdir().unwrap();
        let run = home.path().join("run");
        let picked = home.path().join("notes");
        std::fs::create_dir(&run).unwrap();
        std::fs::create_dir(&picked).unwrap();
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o700)).unwrap();

        let machine = bosun_protocol::create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&machine, None, 1_700_000_000_000).unwrap();
        let mut list = DeviceList::new(&bundle.account).unwrap();
        for entry in &bundle.entries {
            list.append(entry).unwrap();
        }
        let add = |path: &Path| match add_folder_at(&run, &list, &bundle.client, &machine.device, path) {
            Ok(project) => project,
            Err(EngineError::CommandRejected(code)) => code,
            Err(err) => panic!("{err}"),
        };
        assert_eq!(add(&picked), "unavailable", "no daemon");

        let socket = run.join("project-add.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        let (daemon_list, daemon_machine) = (list.clone(), machine.clone());
        let daemon = std::thread::spawn(move || {
            [
                json!({ "v": 0, "t": "local_project_add_result", "outcome": "duplicate", "project": "prj_1" }),
                json!({ "v": 0, "t": "local_project_add_result", "outcome": "rejected", "reason": "too_broad" }),
                json!({ "v": 0, "t": "local_project_add_result", "outcome": "rejected", "reason": "something new" }),
            ]
            .map(|answer| {
                let (mut stream, _) = listener.accept().unwrap();
                let challenge = local_project_add_challenge(&daemon_list, &daemon_machine, now_ms()).unwrap();
                stream.write_all(format!("{}\n", serde_json::to_string(&challenge).unwrap()).as_bytes()).unwrap();
                let mut line = String::new();
                BufReader::new(stream.try_clone().unwrap()).read_line(&mut line).unwrap();
                let proof = serde_json::from_str(&line).unwrap();
                let asked = open_local_project_add_proof(&daemon_list, &proof, &challenge, now_ms()).unwrap();
                stream.write_all(format!("{answer}\n").as_bytes()).unwrap();
                asked
            })
        });
        assert_eq!(add(&picked), "prj_1");
        assert_eq!(add(&picked), "too_broad");
        assert_eq!(add(&picked), "unavailable");
        for asked in daemon.join().unwrap() {
            assert_eq!(asked.path, picked.to_str().unwrap());
            assert_eq!(asked.directory, folder_identity(&picked).unwrap());
        }
        assert_eq!(add(&home.path().join("gone")), "not_found");
        assert_eq!(add(&socket), "not_directory");
    }
}
