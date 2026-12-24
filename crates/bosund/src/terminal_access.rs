//! `bosun terminal`: this machine's own say over who may open terminals in its projects.
//!
//! The running daemon reads `terminal-policy.json` again within a second and closes sessions that
//! lost access. `terminal-access.json` records which clients were allowed, for `terminal list`.

use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::Value;

use crate::config::BosunPaths;
use crate::crypto::DeviceRole;
use crate::files::validate_project_path;
use crate::identity_ext::{is_project_id, DeviceList};
use crate::projects::{ProjectEntry, ProjectRegistry};
use crate::service::{atomic_write_private, is_device_id};
use crate::terminal::{TerminalPolicyMode, TerminalPolicyState};

const NOT_PAIRED: &str = "请先配对此机器";
const BAD_POLICY: &str = "终端策略文件的权限或格式不正确";
const BAD_GRANTS: &str = "终端授权文件的权限或格式不正确";

type Grants = BTreeMap<String, Vec<String>>;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Grant {
    pub project: String,
    pub device: String,
}

fn grants_file(paths: &BosunPaths) -> PathBuf {
    paths.home.join("terminal-access.json")
}

fn load_grants(paths: &BosunPaths) -> Result<Grants, String> {
    let raw = match fs::read(grants_file(paths)) {
        Ok(raw) => raw,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Grants::new()),
        Err(_) => return Err("无法读取终端授权文件".into()),
    };
    let grants: Grants = serde_json::from_slice(&raw).map_err(|_| BAD_GRANTS.to_owned())?;
    if grants.iter().any(|(id, clients)| !is_project_id(id) || !clients.iter().all(|c| is_device_id(c))) {
        return Err(BAD_GRANTS.into());
    }
    Ok(grants)
}

fn change_grant(paths: &BosunPaths, project: &str, device: &str, allowed: bool) -> Result<(), String> {
    let mut grants = load_grants(paths)?;
    let clients = grants.entry(project.to_owned()).or_default();
    if clients.iter().any(|client| client == device) == allowed {
        return Ok(());
    }
    clients.retain(|client| client != device);
    if allowed {
        clients.push(device.to_owned());
    }
    grants.retain(|_, clients| !clients.is_empty());
    let text = serde_json::to_string(&grants).map_err(|err| err.to_string())? + "\n";
    atomic_write_private(&grants_file(paths), text.as_bytes(), 0o600).map_err(|err| err.to_string())
}

pub fn list(paths: &BosunPaths) -> Result<Vec<Grant>, String> {
    Ok(load_grants(paths)?
        .into_iter()
        .flat_map(|(project, devices)| {
            devices.into_iter().map(move |device| Grant { project: project.clone(), device })
        })
        .collect())
}

pub fn set_policy(paths: &BosunPaths, mode: Option<TerminalPolicyMode>) -> Result<(), String> {
    TerminalPolicyState::load(&paths.home).set_local_override(mode).map(|_| ()).map_err(|_| BAD_POLICY.to_owned())
}

fn set_veto(paths: &BosunPaths, project: &str, device: &str, active: bool) -> Result<(), String> {
    TerminalPolicyState::load(&paths.home).set_veto(project, device, active).map_err(|_| BAD_POLICY.to_owned())
}

/// The account's device list as the daemon last verified it.
fn device_list(paths: &BosunPaths, account: &str) -> Option<DeviceList> {
    let file = paths.home.join("local-relay.db");
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let mut query =
        db.prepare("SELECT envelope FROM local_relay_devs WHERE account = ?1 ORDER BY seq ASC").ok()?;
    let mut list = DeviceList::new(account).ok()?;
    for raw in query.query_map([account], |row| row.get::<_, String>(0)).ok()? {
        list.append(&serde_json::from_str::<Value>(&raw.ok()?).ok()?).ok()?;
    }
    list.head().is_some().then_some(list)
}

fn find_project(projects: &[ProjectEntry], selector: &str, home: &Path) -> Result<Option<ProjectEntry>, String> {
    let matches: Vec<&ProjectEntry> = if is_project_id(selector) {
        projects.iter().filter(|p| p.id == selector).collect()
    } else {
        let expanded = match selector.strip_prefix('~') {
            Some("") => home.to_path_buf(),
            Some(rest) if rest.starts_with('/') => home.join(&rest[1..]),
            _ => std::path::absolute(selector).map_err(|err| err.to_string())?,
        };
        let path = expanded.canonicalize().unwrap_or(expanded);
        let path_only = selector.contains('/') || matches!(selector, "~" | "." | "..");
        projects.iter().filter(|p| Path::new(&p.path) == path || (!path_only && p.name == selector)).collect()
    };
    match matches.as_slice() {
        [] => Ok(None),
        [one] => Ok(Some((*one).clone())),
        _ => Err("项目名称或路径有歧义，请使用唯一的项目 ID".into()),
    }
}

/// Allows or denies one client and returns the project and device it applied to.
pub fn change(
    paths: &BosunPaths,
    user_home: &Path,
    account: Option<&str>,
    allow: bool,
    selector: &str,
    device: Option<&str>,
) -> Result<Grant, String> {
    let device = if allow || device.is_none() {
        let list = account.and_then(|account| device_list(paths, account)).ok_or(NOT_PAIRED)?;
        if list.frozen() {
            return Err(NOT_PAIRED.into());
        }
        let clients = list.active_devices(Some(DeviceRole::Client));
        let device = match (device, clients.as_slice()) {
            (Some(device), _) => device.to_owned(),
            (None, [only]) => only.device.clone(),
            (None, _) => return Err("此账号有多个客户端，请使用 --device ID".into()),
        };
        if allow && !clients.iter().any(|client| client.device == device) {
            return Err("此设备不是当前账号的有效客户端".into());
        }
        device
    } else {
        device.unwrap_or_default().to_owned()
    };

    let exact = is_project_id(selector);
    let project = if allow || !exact {
        let found = find_project(&ProjectRegistry::load(&paths.home).list(), selector, user_home)?;
        // A folder that moved or was replaced by a link is no longer the registered one.
        found
            .filter(|project| {
                let path = Path::new(&project.path);
                !allow || validate_project_path(path, user_home, &paths.home).is_ok_and(|real| real == path)
            })
            .map(|project| project.id)
    } else {
        Some(selector.to_owned())
    };
    let Some(project) = project else {
        let hint = if exact { "。请核对项目 ID。若项目名称形似 ID，请改用登记目录" } else { "" };
        return Err(format!("请先用 bosun project add 在本机登记项目目录{hint}"));
    };
    if allow {
        change_grant(paths, &project, &device, true)?;
        set_veto(paths, &project, &device, false)?;
    } else {
        set_veto(paths, &project, &device, true)?;
        change_grant(paths, &project, &device, false)?;
    }
    Ok(Grant { project, device })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{account_from_entropy, create_device};
    use crate::identity_ext::{build_add_entry, build_genesis_entry, join_request};

    struct Fixture {
        _dir: tempfile::TempDir,
        home: PathBuf,
        paths: BosunPaths,
        account: String,
        local: String,
        second: String,
        machine: String,
    }

    fn fixture(second_client: bool) -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let paths = BosunPaths::new(home.join(".bosun"));
        paths.ensure_dirs().unwrap();
        let keys = account_from_entropy(&[42u8; 16], None).unwrap();
        let account = keys.account.clone();
        let first = create_device(DeviceRole::Client);
        let mut list = DeviceList::new(&account).unwrap();
        list.append(&build_genesis_entry(&keys, &join_request(&first, &account), 1).unwrap()).unwrap();
        let machine = create_device(DeviceRole::Machine);
        let second = create_device(DeviceRole::Client);
        let mut added = vec![&machine];
        if second_client {
            added.push(&second);
        }
        for device in added {
            let request = join_request(device, &account);
            list.append(&build_add_entry(&list, &first.device, &first.sign_seed, &request, 2).unwrap()).unwrap();
        }
        let db = Connection::open(paths.home.join("local-relay.db")).unwrap();
        db.execute_batch("CREATE TABLE local_relay_devs (account TEXT, seq INTEGER, envelope TEXT)").unwrap();
        for (seq, entry) in list.entries().iter().enumerate() {
            db.execute(
                "INSERT INTO local_relay_devs VALUES (?1, ?2, ?3)",
                rusqlite::params![account, seq as i64, entry.to_string()],
            )
            .unwrap();
        }
        Fixture {
            _dir: dir,
            home,
            paths,
            account,
            local: first.device,
            second: second.device,
            machine: machine.device,
        }
    }

    impl Fixture {
        fn project(&self, id: &str, name: &str) -> PathBuf {
            let path = self.home.join(id);
            fs::create_dir(&path).unwrap();
            let file = self.paths.home.join("projects.json");
            let mut doc: Value = fs::read(&file)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_else(|| serde_json::json!({ "version": 1, "projects": [] }));
            doc["projects"].as_array_mut().unwrap().push(serde_json::json!({ "id": id, "name": name, "path": path }));
            fs::write(&file, doc.to_string()).unwrap();
            path
        }

        fn change(&self, allow: bool, selector: &str, device: Option<&str>) -> Result<Grant, String> {
            change(&self.paths, &self.home, Some(&self.account), allow, selector, device)
        }

        fn vetoed(&self, project: &str, device: &str) -> bool {
            TerminalPolicyState::load(&self.paths.home).is_vetoed(project, device)
        }
    }

    #[test]
    fn allow_and_deny_find_a_project_by_id_name_or_directory() {
        let f = fixture(false);
        let path = f.project("prj_demo", "Demo Project");
        let expected = Grant { project: "prj_demo".into(), device: f.local.clone() };
        let selectors = ["prj_demo".to_owned(), "Demo Project".into(), path.display().to_string(), "~/prj_demo".into()];
        for selector in &selectors {
            assert_eq!(f.change(false, selector, None).as_ref(), Ok(&expected));
            assert!(f.vetoed("prj_demo", &f.local));
            assert!(list(&f.paths).unwrap().is_empty());
            assert_eq!(f.change(true, selector, None).as_ref(), Ok(&expected));
            assert!(!f.vetoed("prj_demo", &f.local));
            assert_eq!(list(&f.paths).unwrap(), [Grant { project: "prj_demo".into(), device: f.local.clone() }]);
        }
        // Allowing again keeps the fence, so sessions opened before the denial stay closed.
        assert_eq!(TerminalPolicyState::load(&f.paths.home).veto_fence("prj_demo", &f.local), 4);
    }

    #[test]
    fn allow_refuses_what_it_cannot_name_exactly() {
        let f = fixture(true);
        let path = f.project("prj_one", "Same");
        f.project("prj_two", "Same");
        assert!(f.change(true, "prj_one", None).unwrap_err().contains("--device ID"));
        assert!(f.change(true, "Same", Some(&f.second)).unwrap_err().contains("歧义"));
        assert!(f.change(true, "prj_other", Some(&f.second)).unwrap_err().contains("请改用登记目录"));
        assert_eq!(f.change(true, "prj_one", Some(&f.machine)).unwrap_err(), "此设备不是当前账号的有效客户端");
        fs::rename(&path, f.home.join("moved")).unwrap();
        std::os::unix::fs::symlink(f.home.join("moved"), &path).unwrap();
        assert!(f.change(true, "prj_one", Some(&f.second)).unwrap_err().contains("登记项目目录"));
        assert_eq!(change(&f.paths, &f.home, None, true, "prj_two", None).unwrap_err(), NOT_PAIRED);
        assert!(list(&f.paths).unwrap().is_empty());
        // Denying needs no account and no registered project.
        assert!(change(&f.paths, &f.home, None, false, "prj_gone", Some(&f.second)).is_ok());
        assert!(f.vetoed("prj_gone", &f.second));
    }

    #[test]
    fn policy_changes_keep_the_withdrawal_fence_and_a_damaged_file_is_not_replaced() {
        let f = fixture(false);
        set_policy(&f.paths, Some(TerminalPolicyMode::Disabled)).unwrap();
        set_policy(&f.paths, None).unwrap();
        let state = TerminalPolicyState::load(&f.paths.home);
        assert!(state.is_enabled());
        assert_eq!(state.machine_fence(), 1);
        let file = f.paths.home.join("terminal-policy.json");
        fs::write(&file, "{").unwrap();
        assert_eq!(set_policy(&f.paths, None).unwrap_err(), BAD_POLICY);
        assert_eq!(fs::read_to_string(&file).unwrap(), "{");
    }
}
