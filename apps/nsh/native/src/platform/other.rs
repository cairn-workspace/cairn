use std::path::{Path, PathBuf};

use super::PlatformBridge;

pub struct OtherBridge;

impl PlatformBridge for OtherBridge {
    fn os_name(&self) -> &'static str {
        "linux"
    }

    fn app_resources_dir(&self, exe_dir: &Path) -> Option<PathBuf> {
        Some(exe_dir.to_path_buf())
    }

    fn node_binary_name(&self) -> &'static str {
        "node"
    }

    fn normalize_process_path(&self, raw: &str) -> String {
        raw.trim().to_owned()
    }

    fn supports_native_dictation(&self) -> bool {
        false
    }

    fn supports_window_vibrancy(&self) -> bool {
        false
    }
}
