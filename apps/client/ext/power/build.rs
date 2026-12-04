fn main() {
    println!("cargo:rerun-if-changed=src/ios_snapshot.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("ios") {
        return;
    }
    cc::Build::new()
        .file("src/ios_snapshot.m")
        .flag("-fobjc-arc")
        .compile("bosun_ios_snapshot");
    println!("cargo:rustc-link-lib=framework=UIKit");
}
