//! `bun` for the commands Codex runs, matching `createCodexBunPath` in
//! `apps/bosund/src/adapters/codex/launch.ts`: a private folder in front of `PATH` whose only program
//! is a link to an installation that nobody else, and no project, can replace.

use std::fs;
use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

const MISSING: &str = "#!/bin/sh\nprintf '%s\\n' 'bun: no validated installation available' >&2\nexit 127\n";

pub(super) struct BunPath {
    folder: PathBuf,
    project: PathBuf,
    /// The search path behind the private folder.
    path: String,
    home: PathBuf,
}

impl BunPath {
    pub(super) fn new(cwd: &Path, path: &str, home: &Path) -> Option<Self> {
        let project = fs::canonicalize(cwd).ok()?;
        let temp = fs::canonicalize(std::env::temp_dir()).ok()?;
        if temp.starts_with(&project) || !is_plain(&temp) || !is_trusted_folder(&temp) || in_checkout(&temp) {
            return None;
        }
        let folder = temp.join(crate::runtimes::new_interaction_id("bosun-codex-bin"));
        fs::DirBuilder::new().mode(0o700).create(&folder).ok()?;
        let bun = Self { folder, project, path: path.to_owned(), home: home.to_owned() };
        for name in ["bin", "unavailable"] {
            fs::create_dir(bun.folder.join(name)).ok()?;
        }
        // Found when no installation is linked.
        let mut stub = fs::OpenOptions::new().write(true).create_new(true).mode(0o700)
            .open(bun.folder.join("unavailable/bun")).ok()?;
        std::io::Write::write_all(&mut stub, MISSING.as_bytes()).ok()?;
        bun.refresh();
        Some(bun)
    }

    /// `PATH` for the commands. It stays the same for as long as the app-server runs.
    pub(super) fn search_path(&self) -> String {
        let folder = self.folder.display();
        format!("{folder}/bin:{folder}/unavailable:{}", self.path)
    }

    /// Points the link at the installation of now, which an update can have moved.
    pub(super) fn refresh(&self) {
        let (link, next) = (self.folder.join("bin/bun"), self.folder.join("bun-next"));
        let _ = fs::remove_file(&next);
        let linked = find_bun(&self.project, &self.path, &self.home)
            .is_some_and(|bun| symlink(bun, &next).and_then(|()| fs::rename(&next, &link)).is_ok());
        if !linked {
            let _ = fs::remove_file(&link);
        }
    }
}

impl Drop for BunPath {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.folder);
    }
}

fn find_bun(project: &Path, path: &str, home: &Path) -> Option<PathBuf> {
    let mise = home.join(".local/share/mise/installs/bun");
    // Where a link in the folder may lead: `<versions>/<version>/bin/bun`.
    let installs: [(PathBuf, Option<PathBuf>); 4] = [
        (home.join(".bun/bin"), None),
        (mise.join("global/bin"), Some(mise)),
        ("/opt/homebrew/bin".into(), Some("/opt/homebrew/Cellar/bun".into())),
        ("/usr/local/bin".into(), Some("/usr/local/Cellar/bun".into())),
    ];
    let listed = path.split(':').map(PathBuf::from).filter(|dir| dir.is_absolute());
    listed.chain(installs.iter().map(|(dir, _)| dir.clone())).find_map(|dir| {
        let versions = installs.iter().find(|(known, _)| *known == dir).and_then(|(_, versions)| versions.as_ref());
        let folder = fs::canonicalize(&dir).ok()?;
        // A version manager's shim picks the program from the project's settings.
        if folder.file_name().is_some_and(|name| name == "shims") {
            return None;
        }
        let file = fs::canonicalize(folder.join("bun")).ok()?;
        let place = file.parent()?;
        let versioned = versions.is_some_and(|versions| {
            place.file_name().is_some_and(|name| name == "bin")
                && place.parent().and_then(Path::parent) == Some(versions)
        });
        let meta = fs::symlink_metadata(&file).ok()?;
        let safe = file.file_name().is_some_and(|name| name == "bun")
            && (place == folder || versioned)
            && is_plain(place)
            && !place.starts_with(project)
            && is_trusted_folder(place)
            && !in_checkout(place)
            && meta.is_file()
            && is_trusted_owner(meta.uid())
            && meta.permissions().mode() & 0o022 == 0
            && meta.permissions().mode() & 0o111 != 0
            && !has_grants(&file);
        safe.then_some(file)
    })
}

/// Can be one entry of `PATH`.
fn is_plain(path: &Path) -> bool {
    path.to_str().is_some_and(|path| !path.contains(|c: char| c == ':' || c.is_ascii_control()))
}

fn is_trusted_owner(uid: u32) -> bool {
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    uid == 0 || uid == unsafe { libc::geteuid() }
}

/// Nobody but this user and root can put another program at `path`.
fn is_trusted_folder(path: &Path) -> bool {
    path.ancestors().all(|dir| {
        fs::symlink_metadata(dir).is_ok_and(|meta| {
            let mode = meta.permissions().mode();
            // In a sticky folder such as /tmp, others can't replace what they don't own.
            meta.is_dir() && is_trusted_owner(meta.uid()) && (mode & 0o022 == 0 || mode & 0o1000 != 0) && !has_grants(dir)
        })
    })
}

fn in_checkout(path: &Path) -> bool {
    path.ancestors().any(|dir| fs::symlink_metadata(dir.join(".git")).is_ok())
}

#[cfg(not(target_os = "macos"))]
fn has_grants(_path: &Path) -> bool {
    false
}

/// macOS can let others write through an access list that the mode doesn't show.
#[cfg(target_os = "macos")]
fn has_grants(path: &Path) -> bool {
    use std::ffi::{c_char, c_int, c_void, CStr, CString};
    use std::os::unix::ffi::OsStrExt;

    extern "C" {
        fn acl_get_link_np(path: *const c_char, kind: c_int) -> *mut c_void;
        fn acl_to_text(acl: *mut c_void, length: *mut libc::ssize_t) -> *mut c_char;
        fn acl_free(object: *mut c_void) -> c_int;
    }
    const ACL_TYPE_EXTENDED: c_int = 0x100;

    let Ok(name) = CString::new(path.as_os_str().as_bytes()) else { return true };
    // SAFETY: `name` is a C string that outlives the call. What the functions return is checked for
    // null, read before it is freed, and freed once.
    unsafe {
        let acl = acl_get_link_np(name.as_ptr(), ACL_TYPE_EXTENDED);
        if acl.is_null() {
            // A path without a list gives ENOENT.
            return std::io::Error::last_os_error().raw_os_error() != Some(libc::ENOENT);
        }
        let text = acl_to_text(acl, std::ptr::null_mut());
        // Entries are `type:uuid:name:id:allow|deny:permissions`.
        let grants = text.is_null() || CStr::from_ptr(text).to_string_lossy().contains(":allow");
        if !text.is_null() {
            acl_free(text.cast());
        }
        acl_free(acl);
        grants
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_installation_nobody_else_can_replace_is_linked() {
        let dir = tempfile::tempdir().unwrap();
        let (project, home) = (dir.path().join("project"), fs::canonicalize(dir.path()).unwrap().join("home"));
        let install = |bin: &Path, mode: u32| {
            fs::create_dir_all(bin).unwrap();
            fs::write(bin.join("bun"), "").unwrap();
            fs::set_permissions(bin.join("bun"), fs::Permissions::from_mode(mode)).unwrap();
        };
        fs::create_dir(&project).unwrap();
        install(&project.join("bin"), 0o755);
        install(&home.join("shims"), 0o755);
        install(&home.join("shared"), 0o775);
        let path = format!("{0}/bin:{1}/shims:{1}/shared:bin", project.display(), home.display());
        let Some(bun) = BunPath::new(&project, &path, &home) else { panic!("the temporary folder is not trusted") };
        let folder = bun.folder.clone();
        assert_eq!(bun.search_path(), format!("{0}/bin:{0}/unavailable:{path}", folder.display()));
        // This machine can have a trusted one in a system folder.
        let system = find_bun(&project, "", &home);
        assert_eq!(fs::read_link(folder.join("bin/bun")).ok(), system);
        let run = std::process::Command::new(folder.join("unavailable/bun")).output().unwrap();
        assert_eq!(run.status.code(), Some(127));

        let own = home.join(".bun/bin");
        install(&own, 0o755);
        bun.refresh();
        assert_eq!(fs::read_link(folder.join("bin/bun")).unwrap(), own.join("bun"));
        drop(bun);
        assert!(!folder.exists());
    }
}
