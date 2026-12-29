use std::path::{Path, PathBuf};

#[cfg(any(target_os = "macos", test))]
pub mod macos;
#[cfg(any(not(any(target_os = "macos", target_os = "windows")), test))]
pub mod other;
#[cfg(any(target_os = "windows", test))]
pub mod windows;

pub trait PlatformBridge: Sync {
    fn os_name(&self) -> &'static str;
    fn app_resources_dir(&self, exe_dir: &Path) -> Option<PathBuf>;
    fn node_binary_name(&self) -> &'static str;
    fn normalize_process_path(&self, raw: &str) -> String;
    fn supports_native_dictation(&self) -> bool;
    fn supports_window_vibrancy(&self) -> bool;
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
            win.normalize_process_path(" C:\\Program Files\\Cairn "),
            "c:\\program files\\cairn"
        );

        assert!(mac.supports_native_dictation());
        assert!(!win.supports_native_dictation());
        assert!(mac.supports_window_vibrancy());
        assert!(!win.supports_window_vibrancy());

        assert!(!current_bridge().os_name().is_empty());
    }
}
