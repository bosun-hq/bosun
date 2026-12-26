//! Programs that tests write and then run.

use std::io::{self, Write};
use std::path::Path;
use std::process::{Command, Stdio};

/// Writes a program that can run at once. Linux does not run a file that some process holds open for writing, and a
/// process that another test starts meanwhile takes this one's open files along. So a process of its own writes it.
pub(crate) fn write(path: impl AsRef<Path>, contents: impl AsRef<[u8]>) -> io::Result<()> {
    let mut writer = Command::new("/bin/sh")
        .args(["-c", r#"cat > "$1" && chmod 755 "$1""#, "sh"])
        .arg(path.as_ref())
        .stdin(Stdio::piped())
        .spawn()?;
    let written = writer.stdin.take().expect("a piped stdin").write_all(contents.as_ref());
    if !writer.wait()?.success() {
        return Err(io::Error::other(format!("could not write {}", path.as_ref().display())));
    }
    written
}
