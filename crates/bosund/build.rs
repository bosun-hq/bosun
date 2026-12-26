fn main() {
    // The background service has no bundle of its own, and macOS refuses some access without a word when no text
    // says what it is for.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let plist = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("Info.plist");
        println!("cargo:rerun-if-changed={}", plist.display());
        println!("cargo:rustc-link-arg-bins=-Wl,-sectcreate,__TEXT,__info_plist,{}", plist.display());
    }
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
