use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
pub(crate) mod dictation;
#[cfg(target_os = "macos")]
pub(crate) mod echo_macos;
pub(crate) mod echo_windows;
pub mod graphics;
pub(crate) mod local_host_process;
#[cfg(any(windows, test))]
pub(crate) mod local_host_runtime;
#[cfg(target_os = "macos")]
pub(crate) mod macos_components;
pub(crate) mod microphone;
#[cfg(any(target_os = "macos", test))]
pub mod macos;
#[cfg(any(not(any(target_os = "macos", target_os = "windows")), test))]
pub mod other;
pub mod process;
pub mod system_voice;
#[cfg(any(target_os = "windows", test))]
pub mod windows;

pub trait PlatformBridge: Sync {
    fn os_name(&self) -> &'static str;
    fn app_resources_dir(&self, exe_dir: &Path) -> Option<PathBuf>;
    fn node_binary_name(&self) -> &'static str;
    fn normalize_process_path(&self, raw: &str) -> String;
    fn supports_native_dictation(&self) -> bool;
    fn supports_window_vibrancy(&self) -> bool;
    fn uses_windows_lock_retry(&self) -> bool;
    fn uses_windows_update_handoff(&self) -> bool;
    fn update_install_root(&self, exe: &Path, fallback_root: &Path) -> PathBuf;
    fn update_install_exe(&self, exe: &Path, dir_root: &Path) -> PathBuf;
    fn prefers_macos_helper_executable(&self) -> bool;
    fn windows_branded_host_exe(&self) -> Option<&'static str>;
    fn sets_local_host_current_dir(&self) -> bool;
    fn uses_macos_app_bundle_relaunch(&self) -> bool;
}

#[cfg(target_os = "macos")]
static CURRENT: macos::MacOsBridge = macos::MacOsBridge;

#[cfg(target_os = "windows")]
static CURRENT: windows::WindowsBridge = windows::WindowsBridge;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
static CURRENT: other::OtherBridge = other::OtherBridge;

pub fn current_bridge() -> &'static dyn PlatformBridge {
    &CURRENT
}

pub(crate) fn install_platform_services() {
    #[cfg(target_os = "macos")]
    dictation::install();
}

#[cfg(target_os = "macos")]
pub(crate) fn register_macos_components(components: &nsh_platform_macos::Components) {
    macos_components::register(components);
}

#[cfg(test)]
mod tests {
    use super::{
        PlatformBridge, current_bridge, macos::MacOsBridge, other::OtherBridge,
        windows::WindowsBridge,
    };
    use std::path::Path;

    #[test]
    fn macos_and_windows_bridges_implement_parity_contract() {
        let mac: &dyn PlatformBridge = &MacOsBridge;
        let win: &dyn PlatformBridge = &WindowsBridge;
        let other: &dyn PlatformBridge = &OtherBridge;

        assert_eq!(mac.os_name(), "macos");
        assert_eq!(win.os_name(), "windows");
        assert_eq!(other.os_name(), "linux");

        assert_eq!(mac.node_binary_name(), "node");
        assert_eq!(win.node_binary_name(), "node.exe");
        assert_eq!(other.node_binary_name(), "node");

        assert_eq!(
            mac.app_resources_dir(Path::new("/Applications/Cairn.app/Contents/MacOS")),
            Some(Path::new("/Applications/Cairn.app/Contents/Resources").to_path_buf()),
        );
        assert_eq!(
            win.app_resources_dir(Path::new("C:/Program Files/Cairn")),
            Some(Path::new("C:/Program Files/Cairn").to_path_buf()),
        );

        assert_eq!(mac.normalize_process_path(" /Users/Test/Cairn "), "/Users/Test/Cairn");
        assert_eq!(
            win.normalize_process_path(r" C:\Program Files\Cairn "),
            r"c:\program files\cairn"
        );

        assert!(mac.supports_native_dictation());
        assert!(!win.supports_native_dictation());
        assert!(mac.supports_window_vibrancy());
        assert!(!win.supports_window_vibrancy());

        assert!(!mac.uses_windows_lock_retry());
        assert!(win.uses_windows_lock_retry());
        assert!(!other.uses_windows_lock_retry());

        assert!(!mac.uses_windows_update_handoff());
        assert!(win.uses_windows_update_handoff());
        assert!(!other.uses_windows_update_handoff());

        let mac_exe = Path::new("/Applications/Cairn.app/Contents/MacOS/Cairn");
        let fallback = Path::new("/opt/cairn");
        assert_eq!(
            mac.update_install_root(mac_exe, fallback),
            Path::new("/Applications/Cairn.app").to_path_buf()
        );
        assert_eq!(
            mac.update_install_exe(mac_exe, Path::new("/Applications/Cairn.app")),
            mac_exe.to_path_buf()
        );
        assert_eq!(
            win.update_install_root(mac_exe, fallback),
            fallback.to_path_buf()
        );
        assert_eq!(
            win.update_install_exe(mac_exe, fallback),
            fallback.join("Cairn.exe")
        );

        assert!(mac.prefers_macos_helper_executable());
        assert!(!win.prefers_macos_helper_executable());
        assert!(!other.prefers_macos_helper_executable());

        assert_eq!(mac.windows_branded_host_exe(), None);
        assert_eq!(win.windows_branded_host_exe(), Some("cairn-host.exe"));
        assert_eq!(other.windows_branded_host_exe(), None);

        assert!(!mac.sets_local_host_current_dir());
        assert!(win.sets_local_host_current_dir());
        assert!(!other.sets_local_host_current_dir());

        assert!(mac.uses_macos_app_bundle_relaunch());
        assert!(!win.uses_macos_app_bundle_relaunch());
        assert!(!other.uses_macos_app_bundle_relaunch());

        assert!(!current_bridge().os_name().is_empty());
    }
}
