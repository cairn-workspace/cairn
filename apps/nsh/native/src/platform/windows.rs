use std::path::{Path, PathBuf};

use super::PlatformBridge;

pub struct WindowsBridge;

impl PlatformBridge for WindowsBridge {
    fn os_name(&self) -> &'static str {
        "windows"
    }

    fn app_resources_dir(&self, exe_dir: &Path) -> Option<PathBuf> {
        Some(exe_dir.to_path_buf())
    }

    fn node_binary_name(&self) -> &'static str {
        "node.exe"
    }

    fn normalize_process_path(&self, raw: &str) -> String {
        raw.trim().to_ascii_lowercase()
    }

    fn supports_native_dictation(&self) -> bool {
        false
    }

    fn supports_window_vibrancy(&self) -> bool {
        false
    }
}
