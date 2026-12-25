fn main() {
    assert_ne!(
        std::env::var("CARGO_CFG_TARGET_OS").as_deref(),
        Ok("ios"),
        "The iOS app is built from apps/ios"
    );
}
