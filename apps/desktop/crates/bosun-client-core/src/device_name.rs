//! What this computer is called.

use std::sync::OnceLock;

/// A name or platform that is safe to show and to send: one line, no direction marks, at most 256 bytes.
pub(crate) fn is_safe_display_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && !s.chars().any(|c| {
            c.is_control()
                || matches!(
                    c,
                    '\u{061c}'
                        | '\u{200e}'
                        | '\u{200f}'
                        | '\u{202a}'..='\u{202e}'
                        | '\u{2066}'..='\u{2069}'
                )
        })
}

/// The name from the system's settings, else the host name, else the platform. Read once per run.
pub fn computer_name() -> String {
    static NAME: OnceLock<String> = OnceLock::new();
    NAME.get_or_init(|| {
        [system_name(), host_name()]
            .into_iter()
            .flatten()
            .find_map(|name| usable(&name))
            .unwrap_or_else(|| platform_label().to_owned())
    })
    .clone()
}

pub fn platform_label() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        other => other,
    }
}

fn usable(name: &str) -> Option<String> {
    let name = name.trim();
    let name = name.strip_suffix(".local").unwrap_or(name);
    (name != "localhost" && is_safe_display_name(name)).then(|| name.to_owned())
}

/// The host name is another spelling of this one on macOS: `Xiaoming-MacBook-Pro.local`.
#[cfg(target_os = "macos")]
fn system_name() -> Option<String> {
    let output = std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    output.status.success().then(|| String::from_utf8(output.stdout).ok()).flatten()
}

#[cfg(not(target_os = "macos"))]
fn system_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}

#[cfg(unix)]
fn host_name() -> Option<String> {
    let mut buffer = [0u8; 256];
    // SAFETY: the length is the buffer's own.
    let status = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) };
    let end = buffer.iter().position(|byte| *byte == 0)?;
    (status == 0).then(|| String::from_utf8(buffer[..end].to_vec()).ok()).flatten()
}

#[cfg(not(unix))]
fn host_name() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_one_safe_line() {
        assert_eq!(usable(" 小明的 MacBook Pro\n").as_deref(), Some("小明的 MacBook Pro"));
        assert_eq!(usable("Xiaoming-MacBook-Pro.local").as_deref(), Some("Xiaoming-MacBook-Pro"));
        for bad in ["", "  ", "localhost", "a\nb", "a\u{202e}b", &"x".repeat(257)] {
            assert_eq!(usable(bad), None);
        }
        assert!(is_safe_display_name(&computer_name()) && is_safe_display_name(platform_label()));
    }
}
