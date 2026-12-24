fn main() {
    println!("cargo:rerun-if-changed=dist");
    // Only a named command can be allowed, and only the main window may use it.
    let commands = tauri_build::AppManifest::new().commands(&["call"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands)).expect("tauri-build");
}
