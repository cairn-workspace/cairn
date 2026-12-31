use std::path::{Path, PathBuf};

use super::PlatformBridge;

pub struct OtherBridge;

const STALE_BACKUP_PREFIXES: &[&str] = &[".nsh-updater-old-", ".Contents-old-"];

impl PlatformBridge for OtherBridge {
    fn os_name(&self) -> &'static str { "linux" }
    fn app_resources_dir(&self, exe_dir: &Path) -> Option<PathBuf> { Some(exe_dir.to_path_buf()) }
    fn node_binary_name(&self) -> &'static str { "node" }
    fn normalize_process_path(&self, raw: &str) -> String { raw.trim().to_owned() }
    fn supports_native_dictation(&self) -> bool { false }
    fn supports_window_vibrancy(&self) -> bool { false }
    fn uses_windows_lock_retry(&self) -> bool { false }
    fn uses_windows_update_handoff(&self) -> bool { false }
    fn uses_macos_quit_handoff(&self) -> bool { false }
    fn update_install_root(&self, _exe: &Path, fallback_root: &Path) -> PathBuf { fallback_root.to_path_buf() }
    fn update_install_exe(&self, _exe: &Path, dir_root: &Path) -> PathBuf { dir_root.join("Cairn.exe") }
    fn prefers_macos_helper_executable(&self) -> bool { false }
    fn windows_branded_host_exe(&self) -> Option<&'static str> { None }
    fn sets_local_host_current_dir(&self) -> bool { false }
    fn uses_macos_app_bundle_relaunch(&self) -> bool { false }
    fn is_stale_updater_path(&self, path: &str) -> bool {
        let normalized = self.normalize_process_path(path);
        normalized.contains(".nsh-updater-old-")
            || normalized.contains(".Contents-old-")
            || normalized.ends_with(" (deleted)")
    }
    fn current_app_bundle_version(&self, _exe: &Path) -> String { env!("CARGO_PKG_VERSION").to_owned() }
    fn stale_updater_backup_prefixes(&self) -> &'static [&'static str] { STALE_BACKUP_PREFIXES }
}
