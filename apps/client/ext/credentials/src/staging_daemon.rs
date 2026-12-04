use serde_json::Value;
use std::{
    fs::{self, File, OpenOptions},
    io::ErrorKind,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
};

const LABEL: &str = "dev.bosun.bosund.staging";

/// The installed staging app uses the same private state path for both local sockets.
/// The LaunchAgent selects a location. Callers still verify the daemon over its socket.
pub fn staging_daemon_home(explicit: Option<PathBuf>, home: &Path) -> Option<PathBuf> {
    let uid = unsafe { libc::getuid() };
    select_home(explicit, home, uid, |job| {
        Command::new("/bin/launchctl")
            .args(["print", job])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .ok()?
            .code()
    })
}

fn select_home(
    explicit: Option<PathBuf>,
    home: &Path,
    uid: u32,
    mut print_job: impl FnMut(&str) -> Option<i32>,
) -> Option<PathBuf> {
    let path = if let Some(path) = explicit {
        path
    } else if let Some(file) = installed_plist(home, uid).ok()? {
        PathBuf::from(staging_environment(file)?["BOSUN_HOME"].as_str()?)
    } else {
        // A loaded service with a missing plist is different from a manual daemon.
        for domain in ["gui", "user"] {
            if print_job(&format!("{domain}/{uid}/{LABEL}")) != Some(113) {
                return None;
            }
        }
        home.join(".bosun-staging")
    };
    let production = home.join(".bosun");
    if !absolute(&path) || path == production {
        return None;
    }
    if let (Ok(selected), Ok(production)) = (path.canonicalize(), production.canonicalize()) {
        if selected == production {
            return None;
        }
    }
    Some(path)
}

/// Accept pairing only after the app has taken ownership of the LaunchAgent.
pub fn managed_staging_daemon_home(home: &Path) -> Option<PathBuf> {
    let uid = unsafe { libc::getuid() };
    let env = staging_environment(installed_plist(home, uid).ok()??)?;
    if env["BOSUN_STAGING_APP_MANAGED"].as_str() != Some("1") {
        return None;
    }
    let path = PathBuf::from(env["BOSUN_HOME"].as_str()?);
    (path == home.join(".bosun-staging-app") || path == home.join(".bosun-staging")).then_some(path)
}

fn staging_environment(file: File) -> Option<Value> {
    let output = Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-", "--", "-"])
        .stdin(file)
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let mut plist: Value = serde_json::from_slice(&output.stdout).ok()?;
    let env = plist["EnvironmentVariables"].take();
    if plist["Label"].as_str() != Some(LABEL) || env["BOSUN_STAGING_LOCAL"].as_str() != Some("1") {
        return None;
    }
    Some(env)
}

fn absolute(path: &Path) -> bool {
    path.is_absolute() && !path.components().any(|part| part == Component::ParentDir)
}

fn installed_plist(home: &Path, uid: u32) -> Result<Option<File>, ()> {
    if !absolute(home) {
        return Err(());
    }
    let parent = home.join("Library/LaunchAgents");
    for dir in parent.ancestors().collect::<Vec<_>>().into_iter().rev() {
        match fs::symlink_metadata(dir) {
            Ok(meta)
                if meta.is_dir()
                    && (meta.uid() == uid || meta.uid() == 0)
                    && (meta.mode() & 0o022 == 0 || meta.mode() & 0o1000 != 0) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            _ => return Err(()),
        }
    }
    let path = parent.join(format!("{LABEL}.plist"));
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let meta = file.metadata().map_err(|_| ())?;
    if !meta.is_file()
        || meta.uid() != uid
        || meta.nlink() != 1
        || meta.mode() & 0o777 != 0o600
        || meta.len() > 64 * 1024
    {
        return Err(());
    }
    Ok(Some(file))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn pairing_home_requires_an_app_managed_staging_unit() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let agents = home.join("Library/LaunchAgents");
        fs::create_dir_all(&agents).unwrap();
        let unit = agents.join(format!("{LABEL}.plist"));
        assert_eq!(managed_staging_daemon_home(&home), None);

        for (directory, managed, expected) in [
            (".bosun-staging", "1", true),
            (".bosun-staging-app", "1", true),
            (".bosun-staging", "0", false),
            (".bosun", "1", false),
        ] {
            let path = home.join(directory);
            fs::write(
                &unit,
                format!(
                    r#"<?xml version="1.0"?>
<plist version="1.0"><dict>
<key>Label</key><string>{LABEL}</string>
<key>EnvironmentVariables</key><dict>
<key>BOSUN_STAGING_LOCAL</key><string>1</string>
<key>BOSUN_STAGING_APP_MANAGED</key><string>{managed}</string>
<key>BOSUN_HOME</key><string>{}</string>
</dict></dict></plist>"#,
                    path.display()
                ),
            )
            .unwrap();
            fs::set_permissions(&unit, fs::Permissions::from_mode(0o600)).unwrap();
            assert_eq!(managed_staging_daemon_home(&home), expected.then_some(path));
        }
    }
}
