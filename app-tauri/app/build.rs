fn main() {
    println!("cargo:rerun-if-changed=dist");
    // Without it the speech engine is made for this computer's processor only, and stops on others.
    println!("cargo:rerun-if-env-changed=TRANSCRIBE_CMAKE_ARGS");
    if !std::env::var("TRANSCRIBE_CMAKE_ARGS").is_ok_and(|a| a.contains("-DGGML_NATIVE=OFF")) {
        panic!("Build inside the folder app-tauri: its .cargo/config.toml has settings the program needs.");
    }
    // The speech engine asks which macOS it runs on. The answer is in a library of clang that Rust leaves out.
    if cfg!(target_os = "macos") {
        let out = std::process::Command::new("clang").arg("-print-resource-dir").output().expect("clang");
        let dir = String::from_utf8(out.stdout).expect("the folder of clang");
        println!("cargo:rustc-link-arg={}/lib/darwin/libclang_rt.osx.a", dir.trim());
    }
    // Only a named command can be allowed, and only the main window may use it.
    let commands = tauri_build::AppManifest::new().commands(&["call"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands)).expect("tauri-build");
}
