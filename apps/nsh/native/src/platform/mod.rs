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
pub mod web_cookies;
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
    fn uses_macos_quit_handoff(&self) -> bool;
    fn update_install_root(&self, exe: &Path, fallback_root: &Path) -> PathBuf;
    fn update_install_exe(&self, exe: &Path, dir_root: &Path) -> PathBuf;
    fn prefers_macos_helper_executable(&self) -> bool;
    fn windows_branded_host_exe(&self) -> Option<&'static str>;
    fn sets_local_host_current_dir(&self) -> bool;
    fn uses_macos_app_bundle_relaunch(&self) -> bool;
    fn is_stale_updater_path(&self, path: &str) -> bool;
    fn current_app_bundle_version(&self, exe: &Path) -> String;
    fn stale_updater_backup_prefixes(&self) -> &'static [&'static str];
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

#[cfg(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "macos",
    windows
))]
pub(crate) fn install_updater_directory_archive(
    dir_root: &Path,
    exe_for_inst: &Path,
    archive: &Path,
) -> Result<PathBuf, String> {
    let inst = nsh_updater::install::Installation::directory(dir_root, exe_for_inst)
        .ok_or_else(|| "executable is not inside app root".to_string())?;
    inst.install(archive)
        .map_err(|e| format!("install failed: {e}"))
}

#[cfg(not(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "macos",
    windows
)))]
pub(crate) fn install_updater_directory_archive(
    _dir_root: &Path,
    _exe_for_inst: &Path,
    _archive: &Path,
) -> Result<PathBuf, String> {
    Err("self-update directory install is not supported on this platform".to_string())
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

        assert!(mac.uses_macos_quit_handoff());
        assert!(!win.uses_macos_quit_handoff());
        assert!(!other.uses_macos_quit_handoff());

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

        assert!(mac.is_stale_updater_path(
            "/Applications/Cairn.app/.nsh-updater-old-34341-Contents/Resources/local-host/server"
        ));
        assert!(mac.is_stale_updater_path(
            "/Applications/Cairn.app/.Contents-old-34341-1/Resources/local-host/node"
        ));
        assert!(!mac.is_stale_updater_path(
            "/Applications/Cairn.app/Contents/Resources/local-host/node"
        ));
        assert!(win.is_stale_updater_path(
            r"C:\Users\Alice\AppData\Local\Cairn\.NSH-UPDATER-OLD-123-local-host\cairn-host.exe"
        ));
        assert!(win.is_stale_updater_path(
            r"C:\Users\Alice\AppData\Local\Cairn\.Contents-old-123-1\cairn-host.exe"
        ));
        assert!(!win.is_stale_updater_path(
            r"C:\Users\Alice\AppData\Local\Cairn\local-host\cairn-host.exe"
        ));
        assert_eq!(mac.stale_updater_backup_prefixes(), &[".nsh-updater-old-", ".Contents-old-"]);
        assert_eq!(win.stale_updater_backup_prefixes(), &[".nsh-updater-old-", ".Contents-old-"]);

        let tmp = std::env::temp_dir().join(format!("cairn-platform-ver-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let mac_contents = tmp.join("Cairn.app").join("Contents");
        std::fs::create_dir_all(mac_contents.join("MacOS")).unwrap();
        std::fs::write(
            mac_contents.join("Info.plist"),
            "<plist><dict><key>CFBundleShortVersionString</key><string>0.1.10341</string></dict></plist>",
        )
        .unwrap();
        assert_eq!(
            mac.current_app_bundle_version(&mac_contents.join("MacOS").join("Cairn")),
            "0.1.10341"
        );
        let win_dir = tmp.join("win-cairn");
        std::fs::create_dir_all(&win_dir).unwrap();
        std::fs::write(win_dir.join("version.txt"), "0.1.10341\n").unwrap();
        assert_eq!(win.current_app_bundle_version(&win_dir.join("Cairn.exe")), "0.1.10341");
        let _ = std::fs::remove_dir_all(&tmp);

        assert!(!current_bridge().os_name().is_empty());
    }
}
