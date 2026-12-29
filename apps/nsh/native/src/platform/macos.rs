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
}
