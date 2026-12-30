//! Build script (#7934 C3): compiles the tiny Windows outer launcher with Cargo's own
//! `RUSTC` so `cairn-native` can embed its bytes for flat-to-versioned handoff.

use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=launcher/cairn-launcher.rs");
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let out_exe = out_dir.join("cairn-outer-launcher.exe");
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "windows" {
        fs::write(&out_exe, b"").expect("write placeholder outer launcher");
        return;
    }
    let rustc = env::var("RUSTC").unwrap_or_else(|_| "rustc".to_string());
    let src = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"))
        .join("launcher")
        .join("cairn-launcher.rs");
    let output = Command::new(&rustc)
        .args(["--edition", "2024", "-O", "-C", "strip=symbols"])
        .arg(&src)
        .arg("-o")
        .arg(&out_exe)
        .output()
        .expect("run rustc for embedded outer launcher");
    if !output.status.success() {
        panic!(
            "failed to build embedded outer launcher: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
