fn main() {
    println!("cargo:rerun-if-changed=src/apple_account_http.m");
    let target = std::env::var("CARGO_CFG_TARGET_OS");
    if !matches!(target.as_deref(), Ok("macos" | "ios")) {
        return;
    }
    cc::Build::new()
        .file("src/apple_account_http.m")
        .flag("-fobjc-arc")
        .compile("bosun_apple_account_http");
    println!("cargo:rustc-link-lib=framework=Foundation");
}
