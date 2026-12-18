#[cfg(feature = "desktop")]
fn main() {
    if std::env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some() {
        println!("cargo:rerun-if-changed=../dist");
    }
    tauri_build::build();
}

#[cfg(not(feature = "desktop"))]
fn main() {}
