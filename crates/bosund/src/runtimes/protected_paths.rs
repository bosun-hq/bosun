//! Folders inside a project that no rule or mode lets an agent edit without a question, because a
//! change there runs code or changes Bosun or the agent itself: the folder of `core.hooksPath`, the
//! state of the runtime and the state of Bosun. Matches `configuredProtectedPaths` in
//! `apps/bosund/src/approval-path-policy.ts` and the lookup in `runtimes/codex-open.ts`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use crate::approvals::{ActionKind, ApprovalPolicyAction};
use crate::runtimes::RuntimeInteractionCtx;

/// Marks a file change as protected if it touches such a folder, or if Git can't say where the hooks are.
pub(crate) async fn guard(
    policy: &mut ApprovalPolicyAction,
    ctx: &RuntimeInteractionCtx,
    root: &Path,
    runtime_home: Option<PathBuf>,
) {
    let edits = !matches!(policy.kind, Some(ActionKind::Command | ActionKind::Read | ActionKind::Mcp));
    if !edits || policy.protected_edit || (policy.paths.is_empty() && policy.lexical_paths.is_empty()) {
        return;
    }
    let physical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_owned());
    let mut folders: Vec<PathBuf> = runtime_home.into_iter().collect();
    folders.extend(ctx.permissions.path().parent().filter(|home| !is_worktree(&physical_root, home)).map(Path::to_owned));
    match hooks_folder(root).await {
        Ok(folder) => folders.extend(folder),
        Err(()) => {
            policy.protected_edit = true;
            return;
        }
    }
    let targets: Vec<PathBuf> = policy.lexical_paths.iter().map(|path| root.join(path))
        .chain(policy.paths.iter().map(|path| physical_root.join(path)))
        .collect();
    policy.protected_edit = folders.iter().any(|folder| {
        let folder = root.join(folder);
        let physical = std::fs::canonicalize(&folder).ok();
        std::iter::once(&folder).chain(&physical).any(|folder| targets.iter().any(|target| within(folder, target)))
    });
}

/// One of Bosun's own worktrees, which holds a project and not Bosun's state.
fn is_worktree(root: &Path, home: &Path) -> bool {
    std::fs::canonicalize(home).is_ok_and(|home| root.parent() == Some(&home.join("worktrees")))
}

fn within(folder: &Path, target: &Path) -> bool {
    if cfg!(target_os = "macos") {
        let fold = |path: &Path| PathBuf::from(path.to_string_lossy().to_lowercase());
        return fold(target).starts_with(fold(folder));
    }
    target.starts_with(folder)
}

/// `core.hooksPath` of the project, which Git reads relative to its top folder.
async fn hooks_folder(root: &Path) -> Result<Option<PathBuf>, ()> {
    let mut command = tokio::process::Command::new("git");
    command.arg("-C").arg(root)
        .args(["config", "--null", "--path", "--get", "core.hooksPath"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(2), command.output()).await.map_err(drop)?.map_err(drop)?;
    match output.status.code() {
        // Git found no such setting.
        Some(1) => Ok(None),
        Some(0) => {
            let path = output.stdout.strip_suffix(b"\0").ok_or(())?;
            let path = std::str::from_utf8(path).map_err(drop)?;
            if path.is_empty() || path.contains('\0') { Err(()) } else { Ok(Some(PathBuf::from(path))) }
        }
        _ => Err(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approvals::{InteractionBroker, PermissionPolicyStore};
    use crate::protocol::PermissionMode;
    use std::sync::Arc;

    #[tokio::test]
    async fn hook_and_state_folders_always_ask() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("state");
        let root = home.join("worktrees/wt");
        std::fs::create_dir_all(root.join("tools/git")).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(&root).args(args).output().unwrap().status.success());
        git(&["init", "-q"]);
        let permissions = Arc::new(PermissionPolicyStore::open(&home, "dev", PermissionMode::FullAccess).unwrap());
        let ctx = RuntimeInteractionCtx {
            broker: Arc::new(InteractionBroker::new("dev", None)),
            permissions,
            project_id: None,
            project_root: None,
            mode: PermissionMode::AutoEdit,
        };
        let protected = async |root: &Path, path: &str| {
            let mut policy = ApprovalPolicyAction { paths: vec![path.into()], lexical_paths: vec![path.into()], ..Default::default() };
            guard(&mut policy, &ctx, root, Some(root.join("agent"))).await;
            policy.protected_edit
        };
        assert!(!protected(&root, "tools/git/pre-commit").await);
        assert!(protected(&root, "agent/config.toml").await);
        git(&["config", "core.hooksPath", "tools/git"]);
        assert!(protected(&root, "tools/git/pre-commit").await);
        assert!(!protected(&root, "tools/other").await);
        // The state itself is not a worktree.
        assert!(protected(dir.path(), "state/config.json").await);
        std::fs::write(root.join(".git/config"), "[broken").unwrap();
        assert!(protected(&root, "tools/other").await);
    }
}
