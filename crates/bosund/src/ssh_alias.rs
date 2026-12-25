//! Real host names behind the aliases of the person's `~/.ssh/config`. Another machine may use another alias, or none,
//! for the same repository, so the project's identity needs the host that the alias stands for.

use std::net::IpAddr;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::projects::{normalize_git_remote, run_bounded};

const TIMEOUT: Duration = Duration::from_secs(2);
const MAX_HOST_BYTES: usize = 255;
/// Hosts whose name is the identity already, whatever address the configuration uses to reach them.
const PUBLIC_HOSTS: [&str; 3] = ["github.com", "gitlab.com", "bitbucket.org"];

/// An SSH address in the forms Git accepts, split around its host.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SshRemote<'a> {
    before: &'a str,
    pub(crate) host: &'a str,
    after: &'a str,
}

impl<'a> SshRemote<'a> {
    pub(crate) fn parse(remote: &'a str) -> Option<Self> {
        let (start, end) = if let Some((scheme, rest)) = remote.split_once("://") {
            if !["ssh", "git+ssh", "ssh+git"].iter().any(|known| scheme.eq_ignore_ascii_case(known)) {
                return None;
            }
            let start = remote.len() - rest.len();
            (start, start + rest.find('/')?)
        } else {
            (0, remote.find(':')?)
        };
        let authority = &remote[start..end];
        if authority.contains('/') {
            return None;
        }
        let at = start + authority.rfind('@').map_or(0, |at| at + 1);
        let host = remote[at..end].split(':').next()?;
        Some(Self { before: &remote[..at], host, after: &remote[at + host.len()..] })
    }

    pub(crate) fn with_host(&self, host: &str) -> String {
        format!("{}{host}{}", self.before, self.after)
    }

    fn user(&self) -> Option<&'a str> {
        self.before.rsplit("://").next()?.strip_suffix('@')
    }
}

/// Whether `host` can be handed to `ssh`. It also bounds what `%h` can put into a command of the configuration.
pub(crate) fn is_ssh_host(host: &str) -> bool {
    host.len() <= MAX_HOST_BYTES
        && host.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
}

fn is_ssh_user(user: &str) -> bool {
    !user.starts_with('-') && !user.is_empty() && user.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_+".contains(&b))
}

/// `normalize_git_remote` with the real host. It may wait for `ssh`, so call it where blocking is fine.
pub(crate) fn remote_identity(raw: &str) -> Option<String> {
    remote_identity_with(Path::new("ssh"), raw)
}

fn remote_identity_with(ssh: &Path, raw: &str) -> Option<String> {
    let raw = raw.trim();
    let named = || normalize_git_remote(raw);
    let Some(remote) = SshRemote::parse(raw) else { return named() };
    match real_host(ssh, remote.user(), remote.host) {
        Some(host) => normalize_git_remote(&remote.with_host(&host)).or_else(named),
        None => named(),
    }
}

/// The host that the person's configuration gives for `host`, if it says something better than `host` itself.
pub(crate) fn alias_target(host: &str) -> Option<String> {
    real_host(Path::new("ssh"), None, host).filter(|real| !real.eq_ignore_ascii_case(host))
}

fn real_host(ssh: &Path, user: Option<&str>, host: &str) -> Option<String> {
    if !is_ssh_host(host) || PUBLIC_HOSTS.iter().any(|known| host.eq_ignore_ascii_case(known)) {
        return None;
    }
    let mut cmd = Command::new(ssh);
    // `-G` prints the settings and doesn't connect. Canonicalization would ask the name server.
    cmd.args(["-G", "-o", "CanonicalizeHostname=no"]);
    if let Some(user) = user.filter(|user| is_ssh_user(user)) {
        cmd.args(["-l", user]);
    }
    cmd.args(["--", host]).env("LC_ALL", "C");
    let settings = run_bounded(cmd, TIMEOUT).ok();
    let configured = settings
        .as_deref()
        .and_then(|text| text.lines().find_map(|line| line.strip_prefix("hostname ")))
        .map(str::trim)
        .filter(|name| is_ssh_host(name));
    Some(identity_host(host, configured.unwrap_or(host)))
}

fn identity_host(written: &str, configured: &str) -> String {
    let is_domain = |name: &str| name.contains('.') && name.parse::<IpAddr>().is_err();
    // A real name that the configuration sends to an address or a short name is still what other machines call the host.
    let host = if is_domain(written) && !is_domain(configured) { written } else { configured };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    // The names for SSH over the HTTPS port.
    match host.as_str() {
        "ssh.github.com" => "github.com".into(),
        "altssh.gitlab.com" => "gitlab.com".into(),
        "altssh.bitbucket.org" => "bitbucket.org".into(),
        _ => host,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn splits_ssh_addresses_around_their_host() {
        for (remote, host, user) in [
            ("git@github-work:acme/app.git", "github-work", Some("git")),
            ("work:acme/app", "work", None),
            ("ssh://git@Work_Host:2222/acme/app", "Work_Host", Some("git")),
            ("ssh://work/acme/app", "work", None),
        ] {
            let parsed = SshRemote::parse(remote).unwrap();
            assert_eq!((parsed.host, parsed.user()), (host, user), "{remote}");
            assert_eq!(parsed.with_host(host), remote);
        }
        for other in ["https://github.com/acme/app", "/srv/a:b", "./a:b", "app", "file:///srv/app", "ssh://host"] {
            assert_eq!(SshRemote::parse(other), None, "{other}");
        }
    }

    #[test]
    fn keeps_the_name_that_other_machines_know() {
        for (written, configured, identity) in [
            ("github-work", "github.com", "github.com"),
            ("github.com-work", "github.com", "github.com"),
            ("work", "ssh.github.com", "github.com"),
            ("ssh.github.com", "ssh.github.com", "github.com"),
            ("git.corp.example", "10.0.0.5", "git.corp.example"),
            ("git.corp.example", "gitbox", "git.corp.example"),
            ("nas", "192.168.1.4", "192.168.1.4"),
            ("nas", "NAS", "nas"),
        ] {
            assert_eq!(identity_host(written, configured), identity, "{written}");
        }
    }

    #[test]
    fn asks_ssh_for_the_host_with_safe_arguments_only() {
        let dir = tempfile::tempdir().unwrap();
        let (ssh, log) = (dir.path().join("ssh"), dir.path().join("log"));
        let script = |body: &str| {
            fs::write(&ssh, format!("#!/bin/sh\necho \"$*\" >> '{}'\n{body}\n", log.display())).unwrap();
            fs::set_permissions(&ssh, fs::Permissions::from_mode(0o755)).unwrap();
        };
        let identity = |remote: &str| remote_identity_with(&ssh, remote);
        script("echo 'user git'; echo 'hostname github.com'; echo 'port 22'");
        assert_eq!(identity("git@github-work:acme/app.git\n").as_deref(), Some("github.com/acme/app"));
        assert_eq!(identity("git@my_work:acme/app.git").as_deref(), Some("github.com/acme/app"));
        assert_eq!(identity("ssh://github-work:2222/acme/app").as_deref(), Some("github.com/acme/app"));
        let calls = fs::read_to_string(&log).unwrap();
        assert_eq!(calls.lines().next(), Some("-G -o CanonicalizeHostname=no -l git -- github-work"));
        assert_eq!(calls.lines().last(), Some("-G -o CanonicalizeHostname=no -- github-work"));

        fs::remove_file(&log).unwrap();
        for remote in ["https://github-work/acme/app", "git@github.com:acme/app", "-oProxyCommand=x:a/b", "git@-F:a/b", "git@$(x):a/b", "/srv/app"] {
            assert_eq!(identity(remote), normalize_git_remote(remote), "{remote}");
        }
        assert!(!log.exists(), "{}", fs::read_to_string(&log).unwrap());

        for body in ["exit 255", "echo 'hostname -oProxyCommand=x'", "echo nothing", "exec sleep 30"] {
            script(body);
            assert_eq!(identity("git@github-work:acme/app").as_deref(), Some("github-work/acme/app"), "{body}");
        }
        assert_eq!(remote_identity_with(&dir.path().join("missing"), "git@github-work:acme/app").as_deref(), Some("github-work/acme/app"));
    }
}
