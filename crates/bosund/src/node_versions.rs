//! Where Node version managers put the programs of global packages.
//!
//! They change PATH in an interactive shell only. When that shell takes too long to start, or belongs to another home,
//! an agent installed with one of them would be missing.

use std::cmp::Reverse;
use std::fs;
use std::path::{Path, PathBuf};

/// The existing ones, those of the default version first.
pub(crate) fn node_tool_dirs(home: &Path) -> Vec<PathBuf> {
    let nvm = home.join(".nvm");
    let nvm_default = fs::read_to_string(nvm.join("alias/default")).unwrap_or_default();
    let mut dirs = versions(&nvm.join("versions/node"), "bin", nvm_default.trim());
    for root in [".local/share/fnm", "Library/Application Support/fnm", ".fnm"].map(|root| home.join(root)) {
        dirs.push(root.join("aliases/default/bin"));
        dirs.extend(versions(&root.join("node-versions"), "installation/bin", ""));
    }
    dirs.push(home.join(".volta/bin"));
    // The shims need asdf itself, so the installed versions go first.
    dirs.extend(versions(&home.join(".asdf/installs/nodejs"), "bin", ""));
    dirs.push(home.join(".asdf/shims"));
    for root in ["Library/pnpm", ".local/share/pnpm"].map(|root| home.join(root)) {
        dirs.extend([root.join("bin"), root]);
    }
    dirs.retain(|dir| dir.is_dir());
    dirs
}

/// `default` is a version or the start of one, such as `22`. Without it the newest goes first.
fn versions(root: &Path, bin: &str, default: &str) -> Vec<PathBuf> {
    let default = default.trim_start_matches('v');
    let mut found: Vec<_> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let name = name.trim_start_matches('v');
            let numbers: Vec<u64> = name.split('.').map(|part| part.parse().ok()).collect::<Option<_>>()?;
            let is_default = !default.is_empty()
                && name.strip_prefix(default).is_some_and(|rest| rest.is_empty() || rest.starts_with('.'));
            Some(((is_default, numbers), entry.path().join(bin)))
        })
        .collect();
    found.sort_by_key(|(order, _)| Reverse(order.clone()));
    found.into_iter().map(|(_, dir)| dir).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn every_manager_is_searched_and_the_default_version_goes_first() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let expected = [
            ".nvm/versions/node/v20.9.0/bin",
            ".nvm/versions/node/v22.10.1/bin",
            ".nvm/versions/node/v22.9.0/bin",
            ".local/share/fnm/node-versions/v24.1.0/installation/bin",
            ".volta/bin",
            ".asdf/installs/nodejs/22.1.0/bin",
            ".asdf/shims",
            "Library/pnpm",
        ];
        assert_eq!(node_tool_dirs(home), Vec::<PathBuf>::new());
        for path in expected.iter().chain(&[".nvm/versions/node/.cache/bin", ".nvm/alias"]) {
            fs::create_dir_all(home.join(path)).unwrap();
        }
        fs::write(home.join(".nvm/alias/default"), "20\n").unwrap();
        assert_eq!(node_tool_dirs(home), expected.map(|path| home.join(path)));
    }
}
