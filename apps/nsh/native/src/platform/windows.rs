use std::{
    fs,
    path::{Path, PathBuf},
};

use super::PlatformBridge;

pub struct WindowsBridge;

const STALE_BACKUP_PREFIXES: &[&str] = &[".nsh-updater-old-", ".Contents-old-"];

impl PlatformBridge for WindowsBridge {
    fn os_name(&self) -> &'static str { "windows" }
    fn app_resources_dir(&self, exe_dir: &Path) -> Option<PathBuf> { Some(exe_dir.to_path_buf()) }
    fn node_binary_name(&self) -> &'static str { "node.exe" }
    fn normalize_process_path(&self, raw: &str) -> String { raw.trim().to_ascii_lowercase() }
    fn supports_native_dictation(&self) -> bool { false }
    fn supports_window_vibrancy(&self) -> bool { false }
    fn uses_windows_lock_retry(&self) -> bool { true }
    fn uses_windows_update_handoff(&self) -> bool { true }
    fn uses_macos_quit_handoff(&self) -> bool { false }
    fn update_install_root(&self, _exe: &Path, fallback_root: &Path) -> PathBuf { fallback_root.to_path_buf() }
    fn update_install_exe(&self, _exe: &Path, dir_root: &Path) -> PathBuf { dir_root.join("Cairn.exe") }
    fn prefers_macos_helper_executable(&self) -> bool { false }
    fn windows_branded_host_exe(&self) -> Option<&'static str> { Some("cairn-host.exe") }
    fn sets_local_host_current_dir(&self) -> bool { true }
    fn uses_macos_app_bundle_relaunch(&self) -> bool { false }
    fn is_stale_updater_path(&self, path: &str) -> bool {
        let normalized = self.normalize_process_path(path);
        normalized.contains(".nsh-updater-old-")
            || normalized.contains(".contents-old-")
            || normalized.ends_with(" (deleted)")
    }
    fn current_app_bundle_version(&self, exe: &Path) -> String {
        exe.parent()
            .map(|dir| dir.join("version.txt"))
            .and_then(|file| fs::read_to_string(file).ok())
            .map(|raw| raw.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned())
    }
    fn stale_updater_backup_prefixes(&self) -> &'static [&'static str] { STALE_BACKUP_PREFIXES }
}
