use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

fn xcrun(sdk: &str, args: &[&str]) -> PathBuf {
    let output = Command::new("xcrun")
        .args(["--sdk", sdk])
        .args(args)
        .output()
        .expect("Could not run the installed Xcode toolchain");
    assert!(
        output.status.success(),
        "xcrun did not find the requested tool"
    );
    PathBuf::from(String::from_utf8(output.stdout).unwrap().trim())
}

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("ios") {
        return;
    }
    let target = env::var("TARGET").unwrap();
    let (sdk, swift_target) = match target.as_str() {
        "aarch64-apple-ios" => ("iphoneos", "arm64-apple-ios17.2"),
        "aarch64-apple-ios-sim" => ("iphonesimulator", "arm64-apple-ios17.2-simulator"),
        "x86_64-apple-ios" => ("iphonesimulator", "x86_64-apple-ios17.2-simulator"),
        _ => panic!("Unsupported iOS target"),
    };
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let root = Path::new("../../ios-widget");
    let sources = [
        "Shared/BosunActivityAttributes.swift",
        "Shared/ActivitySnapshot.swift",
        "Shared/ActivityKeychain.swift",
        "Shared/ActivitySealing.swift",
        "Host/ActivityController.swift",
        "Host/ActivityBridge.swift",
    ];
    for source in sources {
        println!("cargo:rerun-if-changed={}", root.join(source).display());
    }

    let swiftc = xcrun(sdk, &["--find", "swiftc"]);
    let sdk_path = xcrun(sdk, &["--show-sdk-path"]);
    let runtime = swiftc.parent().unwrap().join("../lib/swift").join(sdk);
    println!("cargo:rerun-if-env-changed=BOSUN_RELEASE_STORAGE");
    let mut compiler = Command::new(swiftc);
    if env::var("BOSUN_RELEASE_STORAGE").as_deref() == Ok("1") {
        compiler.args(["-D", "BOSUN_RELEASE_STORAGE"]);
    }
    let status = compiler
        .args([
            "-parse-as-library",
            "-swift-version",
            "6",
            "-O",
            "-whole-module-optimization",
        ])
        .args(["-module-name", "BosunActivityHost", "-target", swift_target])
        .arg("-sdk")
        .arg(&sdk_path)
        .arg("-module-cache-path")
        .arg(out.join("swift-cache"))
        .args(["-emit-library", "-static", "-o"])
        .arg(out.join("libBosunActivityHost.a"))
        .args(sources.into_iter().map(|source| root.join(source)))
        .status()
        .expect("Could not launch the Live Activity Swift compiler");
    assert!(
        status.success(),
        "Could not compile the Live Activity Swift bridge"
    );
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-search=native={}", runtime.display());
    println!(
        "cargo:rustc-link-search=native={}",
        sdk_path.join("usr/lib/swift").display()
    );
    println!("cargo:rustc-link-lib=static=BosunActivityHost");
}
