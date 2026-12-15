fn main() {
    println!("cargo:rerun-if-env-changed=BOSUN_VERSION");
    println!("cargo:rerun-if-env-changed=BOSUN_BUILD_COMMIT");

    let version = std::env::var("BOSUN_VERSION")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned());
    println!("cargo:rustc-env=BOSUN_VERSION={version}");

    if let Ok(commit) = std::env::var("BOSUN_BUILD_COMMIT") {
        let trimmed = commit.trim();
        if trimmed.len() == 40 && trimmed.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            println!("cargo:rustc-env=BOSUN_BUILD_COMMIT={trimmed}");
        }
    }
}
