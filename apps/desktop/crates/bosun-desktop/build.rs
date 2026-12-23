fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let gui_enabled = std::env::var_os("CARGO_FEATURE_GUI").is_some();
    if target_os == "macos" && gui_enabled {
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
}
