fn main() {
    println!("cargo:rerun-if-changed=src/ios_export.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("ios") {
        return;
    }
    cc::Build::new()
        .file("src/ios_export.m")
        .flag("-fobjc-arc")
        .compile("bosun_ios_attachment_export");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=UIKit");
}
