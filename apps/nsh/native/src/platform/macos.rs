use std::{
    fs,
    path::{Path, PathBuf},
};

use super::PlatformBridge;

pub struct MacOsBridge;

const STALE_BACKUP_PREFIXES: &[&str] = &[".nsh-updater-old-", ".Contents-old-"];

pub(crate) fn parse_info_plist_short_version(plist_xml: &str) -> Option<String> {
    let key_marker = "<key>CFBundleShortVersionString</key>";
    let after_key = plist_xml.split_once(key_marker)?.1;
    let after_open = after_key.split_once("<string>")?.1;
    let raw = after_open.split_once("</string>")?.0.trim();
    (!raw.is_empty()).then(|| raw.to_owned())
}

impl PlatformBridge for MacOsBridge {
    fn os_name(&self) -> &'static str { "macos" }
    fn app_resources_dir(&self, exe_dir: &Path) -> Option<PathBuf> { Some(exe_dir.parent()?.join("Resources")) }
    fn node_binary_name(&self) -> &'static str { "node" }
    fn normalize_process_path(&self, raw: &str) -> String { raw.trim().to_owned() }
    fn supports_native_dictation(&self) -> bool { true }
    fn supports_window_vibrancy(&self) -> bool { true }
    fn uses_windows_lock_retry(&self) -> bool { false }
    fn uses_windows_update_handoff(&self) -> bool { false }
    fn uses_macos_quit_handoff(&self) -> bool { true }
    fn update_install_root(&self, exe: &Path, fallback_root: &Path) -> PathBuf {
        exe.parent().and_then(Path::parent).and_then(Path::parent).map(Path::to_path_buf)
            .unwrap_or_else(|| fallback_root.to_path_buf())
    }
    fn update_install_exe(&self, exe: &Path, dir_root: &Path) -> PathBuf {
        if exe.starts_with(dir_root) { exe.to_path_buf() } else { dir_root.join("Cairn.exe") }
    }
    fn prefers_macos_helper_executable(&self) -> bool { true }
    fn windows_branded_host_exe(&self) -> Option<&'static str> { None }
    fn sets_local_host_current_dir(&self) -> bool { false }
    fn uses_macos_app_bundle_relaunch(&self) -> bool { true }
    fn is_stale_updater_path(&self, path: &str) -> bool {
        let normalized = self.normalize_process_path(path);
        normalized.contains(".nsh-updater-old-")
            || normalized.contains(".Contents-old-")
            || normalized.ends_with(" (deleted)")
    }
    fn current_app_bundle_version(&self, exe: &Path) -> String {
        exe.parent()
            .and_then(Path::parent)
            .map(|contents| contents.join("Info.plist"))
            .and_then(|plist| fs::read_to_string(plist).ok())
            .and_then(|xml| parse_info_plist_short_version(&xml))
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned())
    }
    fn stale_updater_backup_prefixes(&self) -> &'static [&'static str] { STALE_BACKUP_PREFIXES }
}
