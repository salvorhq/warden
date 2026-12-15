fn main() {
    println!("cargo:rerun-if-env-changed=WARDEN_READER_BUILD_ID");
    let id = std::env::var("WARDEN_READER_BUILD_ID").unwrap_or_else(|_| "development".into());
    println!("cargo:rustc-env=WARDEN_READER_BUILD_ID={id}");
}
