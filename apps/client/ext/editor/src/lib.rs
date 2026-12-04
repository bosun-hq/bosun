use nsh_core::{JsonValue, prelude::*};

#[native_module("bosun/editor")]
fn native(registry: &mut Registry) {
    registry.module::<Editor>();
}

/// Discover local editors and send launch requests to the local machine daemon.
#[module]
pub struct Editor;

#[module(name = "editor")]
impl Editor {
    /// Return executable paths and the local daemon identity, when known.
    pub async fn discover() -> Result<JsonValue, String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return blocking(desktop::discover)
            .await
            .map_err(|_| "Editor discovery failed".into());

        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        Ok(JsonValue::Null)
    }

    /// Atomically store the user-configured custom editor command next to bosund's settings.
    pub async fn configure_custom(command: JsonValue) -> Result<(), String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return blocking(move || desktop::configure_custom(command))
            .await
            .map_err(|_| "Could not save the custom editor".to_owned())?;

        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = command;
            Err("Editor configuration is only available on desktop".into())
        }
    }

    /// Send an editor ID and target over the private daemon socket.
    pub async fn open_local(request: JsonValue) -> Result<(), String> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return blocking(move || desktop::open_local(request))
            .await
            .map_err(|_| "Could not contact bosund".to_owned())?;

        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = request;
            Err("Editor launching is only available on desktop".into())
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod local_daemon;

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod desktop {
    use super::local_daemon::{
        self, ensure_private_state_directory, private_state_directory, read_owner_file,
    };
    use serde_json::{Value, json};
    use std::{
        env, fs,
        io::Write,
        os::unix::fs::PermissionsExt,
        path::{Path, PathBuf},
    };

    fn home() -> Option<PathBuf> {
        env::var_os("HOME")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
    }

    fn state_home() -> Option<PathBuf> {
        let home = home();
        let explicit = env::var_os("BOSUN_HOME").map(PathBuf::from);
        #[cfg(target_os = "macos")]
        if bosun_credentials::STAGING_STORAGE {
            return bosun_credentials::staging_daemon_home(explicit, home.as_deref()?);
        }
        local_daemon::preferred_home(
            explicit,
            || {
                #[cfg(target_os = "macos")]
                return home
                    .as_deref()
                    .map_or(Ok(None), local_daemon::launch_agent_home);
                #[cfg(target_os = "linux")]
                Ok(None)
            },
            home.as_deref(),
        )
    }

    fn executable(path: &Path) -> bool {
        path.is_absolute()
            && fs::metadata(path)
                .is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
    }

    fn locate(names: &[&str], bundle_path: &str) -> Option<PathBuf> {
        if cfg!(target_os = "macos") {
            let applications = [
                Some(PathBuf::from("/Applications")),
                home().map(|path| path.join("Applications")),
            ];
            if let Some(path) = applications
                .into_iter()
                .flatten()
                .map(|dir| dir.join(bundle_path))
                .find(|path| executable(path))
            {
                return Some(path);
            }
        }
        let search_path = env::var_os("PATH").unwrap_or_default();
        let user_bin = home().map(|path| path.join(".local/bin"));
        let directories = env::split_paths(&search_path)
            .chain(user_bin)
            .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
        for dir in directories {
            if let Some(path) = names
                .iter()
                .map(|name| dir.join(name))
                .find(|path| executable(path))
            {
                return Some(path);
            }
        }
        None
    }

    const COMMAND_FILE: &str = "editor-command.json";

    fn utf8_path(path: Option<PathBuf>) -> Option<String> {
        path?.into_os_string().into_string().ok()
    }

    pub(super) fn configure_custom(command: Value) -> Result<(), String> {
        configure_custom_in(
            state_home()
                .as_deref()
                .ok_or("Could not save the custom editor")?,
            command,
        )
    }

    fn configure_custom_in(directory: &Path, command: Value) -> Result<(), String> {
        let failure = "Could not save the custom editor";
        local_daemon::resolve(directory).map_err(|_| failure)?;
        let bytes = serde_json::to_vec(&command).map_err(|_| failure)?;
        if !command.is_array() || bytes.len() > 16 * 1024 {
            return Err(failure.into());
        }
        let directory = ensure_private_state_directory(directory).ok_or(failure)?;
        let mut file = tempfile::NamedTempFile::new_in(&directory).map_err(|_| failure)?;
        file.write_all(&bytes).map_err(|_| failure)?;
        file.persist(directory.join(COMMAND_FILE))
            .map_err(|_| failure)?;
        Ok(())
    }

    pub(super) fn discover() -> Value {
        let state_home = state_home();
        let discovery = state_home
            .as_deref()
            .map_or(Ok(None), local_daemon::resolve);
        let custom_command = discovery
            .as_ref()
            .ok()
            .and_then(|_| state_home.as_deref())
            .and_then(private_state_directory)
            .and_then(|path| read_owner_file(&path.join(COMMAND_FILE), 16 * 1024));
        let daemon = discovery.ok().flatten();
        let xcode = if cfg!(target_os = "macos") {
            locate(&[], "Xcode.app/Contents/Developer/usr/bin/xed")
        } else {
            None
        };
        json!({
            "machineId": daemon.as_ref().map(|daemon| &daemon.machine_id),
            "legacyMachineId": daemon.as_ref().and_then(|daemon| daemon.legacy_machine_id.as_deref()),
            "home": utf8_path(home()),
            "customCommand": custom_command,
            "programs": {
                "vscode": utf8_path(locate(&["code"], "Visual Studio Code.app/Contents/Resources/app/bin/code")),
                "cursor": utf8_path(locate(&["cursor"], "Cursor.app/Contents/Resources/app/bin/cursor")),
                "zed": utf8_path(locate(&["zed", "zeditor"], "Zed.app/Contents/MacOS/cli")),
                "xcode": utf8_path(xcode),
                "gateway": utf8_path(locate(&["gateway"], "JetBrains Gateway.app/Contents/MacOS/gateway")),
            },
        })
    }

    pub(super) fn open_local(request: Value) -> Result<(), String> {
        local_daemon::resolve(state_home().as_deref().ok_or("BOSUND_UNAVAILABLE")?)
            .ok()
            .flatten()
            .ok_or("BOSUND_UNAVAILABLE")?
            .open(&request)
    }

    #[test]
    fn offline_custom_state_never_writes_editor_settings_to_the_default_home() {
        let root = tempfile::tempdir().unwrap();
        let default = root.path().join(".bosun");
        let explicit = root.path().join("custom-state");
        configure_custom_in(&default, json!(["default-editor"])).unwrap();
        let selected = local_daemon::preferred_home(
            Some(explicit.clone()),
            || Ok(Some(default.clone())),
            Some(root.path()),
        )
        .unwrap();
        configure_custom_in(&selected, json!(["custom-editor"])).unwrap();
        assert_eq!(
            fs::read_to_string(default.join(COMMAND_FILE)).unwrap(),
            r#"["default-editor"]"#
        );
        assert_eq!(
            fs::read_to_string(explicit.join(COMMAND_FILE)).unwrap(),
            r#"["custom-editor"]"#
        );
    }

    #[test]
    fn unsafe_ancestor_cannot_redirect_configuration_or_create_state() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let default = root.path().join(".bosun");
        configure_custom_in(&default, json!(["default-editor"])).unwrap();
        let unsafe_parent = root.path().join("group-writable");
        fs::create_dir(&unsafe_parent).unwrap();
        fs::set_permissions(&unsafe_parent, fs::Permissions::from_mode(0o770)).unwrap();
        symlink(root.path(), unsafe_parent.join("redirect")).unwrap();
        let redirected = unsafe_parent.join("redirect/.bosun");
        assert!(private_state_directory(&redirected).is_none());
        assert!(configure_custom_in(&redirected, json!(["overwrite"])).is_err());
        assert!(
            ensure_private_state_directory(&unsafe_parent.join("redirect/new-state")).is_none()
        );
        assert!(!root.path().join("new-state").exists());
        assert_eq!(
            fs::read_to_string(default.join(COMMAND_FILE)).unwrap(),
            r#"["default-editor"]"#
        );
    }

    #[test]
    fn non_utf8_program_and_home_paths_are_omitted() {
        use std::{ffi::OsString, os::unix::ffi::OsStringExt};
        let path = PathBuf::from(OsString::from_vec(b"/bin/invalid-\xff".to_vec()));
        assert_eq!(utf8_path(Some(path)), None);
        assert_eq!(
            utf8_path(Some(PathBuf::from("/bin/code"))).as_deref(),
            Some("/bin/code")
        );
    }
}
