use std::path::{Path, PathBuf};

use super::PlatformBridge;

pub struct MacOsBridge;

impl PlatformBridge for MacOsBridge {
    fn os_name(&self) -> &'static str {
        "macos"
    }

    fn app_resources_dir(&self, exe_dir: &Path) -> Option<PathBuf> {
        Some(exe_dir.parent()?.join("Resources"))
    }

    fn node_binary_name(&self) -> &'static str {
        "node"
    }

    fn normalize_process_path(&self, raw: &str) -> String {
        raw.trim().to_owned()
    }

    fn supports_native_dictation(&self) -> bool {
        true
    }

    fn supports_window_vibrancy(&self) -> bool {
        true
    }

    fn uses_windows_lock_retry(&self) -> bool {
        false
    }

    fn uses_windows_update_handoff(&self) -> bool {
        false
    }

    fn update_install_root(&self, exe: &Path, fallback_root: &Path) -> PathBuf {
        exe.parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .unwrap_or_else(|| fallback_root.to_path_buf())
    }

    fn update_install_exe(&self, exe: &Path, dir_root: &Path) -> PathBuf {
        if exe.starts_with(dir_root) {
            exe.to_path_buf()
        } else {
            dir_root.join("Cairn.exe")
        }
    }

    fn prefers_macos_helper_executable(&self) -> bool {
        true
    }

    fn windows_branded_host_exe(&self) -> Option<&'static str> {
        None
    }

    fn sets_local_host_current_dir(&self) -> bool {
        false
    }

    fn uses_macos_app_bundle_relaunch(&self) -> bool {
        true
    }
}
