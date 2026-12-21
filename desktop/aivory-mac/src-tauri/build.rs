fn main() {
    // The page gets one native command, push_enable; see capabilities/default.json.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["push_enable"])),
    )
    .expect("failed to run tauri-build");
}
