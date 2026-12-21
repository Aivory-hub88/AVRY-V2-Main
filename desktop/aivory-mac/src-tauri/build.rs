fn main() {
    // The page gets one native command, push_enable (the approval panel has its own two); see capabilities/default.json.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["push_enable", "approval_decide", "approval_close"])),
    )
    .expect("failed to run tauri-build");
}
