use std::path::{Path, PathBuf};

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn repo_root() -> PathBuf {
    manifest_dir()
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("apps/tauri/src-tauri must live three levels below repo root")
        .to_path_buf()
}

fn fn_body(source: &str, signature_prefix: &str) -> String {
    let start = source
        .find(signature_prefix)
        .unwrap_or_else(|| panic!("missing function `{signature_prefix}`"));
    let slice = &source[start..];
    let brace_offset = slice
        .find('{')
        .unwrap_or_else(|| panic!("missing opening brace for `{signature_prefix}`"));
    let mut depth = 0usize;
    let mut end = slice.len();
    for (idx, ch) in slice[brace_offset..].char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    end = brace_offset + idx + 1;
                    break;
                }
            }
            _ => {}
        }
    }
    slice[..end].to_string()
}

#[test]
fn tauri_bundle_identity_stays_stable_for_macos_dock() {
    let manifest = manifest_dir();
    let tauri_conf: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(manifest.join("tauri.conf.json")).expect("read tauri.conf.json"),
    )
    .expect("parse tauri.conf.json");

    assert_eq!(
        tauri_conf.get("identifier").and_then(|v| v.as_str()),
        Some("com.xiechimon.cairn")
    );
    assert_eq!(
        tauri_conf.get("productName").and_then(|v| v.as_str()),
        Some("Cairn")
    );

    let info_plist =
        std::fs::read_to_string(manifest.join("Info.plist")).expect("read Info.plist");
    assert!(
        !info_plist.contains("CFBundleIdentifier"),
        "Info.plist must not override CFBundleIdentifier"
    );
    assert!(
        !info_plist.contains("CFBundleName"),
        "Info.plist must not override CFBundleName"
    );
    assert!(
        !info_plist.contains("CFBundleExecutable"),
        "Info.plist must not override CFBundleExecutable"
    );

    let workflow = std::fs::read_to_string(
        repo_root().join(".github/workflows/tauri-mac-build.yml"),
    )
    .expect("read tauri-mac-build.yml");
    assert!(
        !workflow.contains("cfg.identifier ="),
        "CI macOS build must never mutate CFBundleIdentifier"
    );
    assert!(
        !workflow.contains("cfg.productName ="),
        "CI macOS build must never mutate productName"
    );
}

#[test]
fn macos_update_relaunch_routes_through_exit_waiter_instead_of_blocking_restart() {
    let src_dir = manifest_dir().join("src");
    let updater_src = std::fs::read_to_string(src_dir.join("updater.rs")).expect("read updater.rs");
    let apply_body = fn_body(&updater_src, "async fn apply_pending_and_restart");
    assert!(
        !apply_body.contains("app.restart()"),
        "apply_pending_and_restart must not call blocking app.restart() directly on macOS"
    );
    assert!(
        apply_body.contains("relaunch::request(app)"),
        "apply_pending_and_restart must route through crate::relaunch::request(app)"
    );

    let lib_src = std::fs::read_to_string(src_dir.join("lib.rs")).expect("read lib.rs");
    assert!(
        lib_src.contains("mod relaunch;"),
        "lib.rs must declare mod relaunch"
    );
    assert!(
        lib_src.contains("relaunch::on_exit(app_handle)"),
        "RunEvent::Exit in lib.rs must invoke relaunch::on_exit(app_handle)"
    );

    let relaunch_path = src_dir.join("relaunch.rs");
    assert!(relaunch_path.is_file(), "src/relaunch.rs must exist");
    let relaunch_src = std::fs::read_to_string(&relaunch_path).expect("read relaunch.rs");
    assert!(
        relaunch_src.contains("tauri_plugin_single_instance::destroy(app)"),
        "on_exit must release the single-instance lock before spawning the relauncher"
    );
    assert!(
        relaunch_src.contains("kill -0") && relaunch_src.contains("lsappinfo"),
        "macOS relaunch script must wait for both PID exit and LaunchServices deregistration"
    );
    let script_start = relaunch_src
        .find("const MACOS_RELAUNCH_SCRIPT")
        .expect("MACOS_RELAUNCH_SCRIPT constant");
    let script_end = relaunch_src[script_start..]
        .find("\"#;")
        .expect("end of MACOS_RELAUNCH_SCRIPT");
    let script_section = &relaunch_src[script_start..script_start + script_end];
    let open_lines: Vec<&str> = script_section
        .lines()
        .filter(|line| line.contains("\"$open_bin\""))
        .collect();
    assert!(
        !open_lines.is_empty(),
        "relauncher script must invoke $open_bin"
    );
    for line in &open_lines {
        assert!(
            line.contains("-g \"$bundle\""),
            "open invocation `{line}` must pass -g \"$bundle\""
        );
        assert!(
            !line.split_whitespace().any(|tok| tok == "-n"),
            "open invocation `{line}` must not pass -n, which forces a duplicate Dock tile"
        );
    }
}

#[test]
fn bundle_writability_probe_uses_non_mutating_unix_access() {
    let updater_src =
        std::fs::read_to_string(manifest_dir().join("src/updater.rs")).expect("read updater.rs");
    assert!(
        updater_src.contains("libc::access") && updater_src.contains("libc::W_OK"),
        "Unix bundle writability probe must use libc::access(..., W_OK) without writing files inside Cairn.app"
    );
    let fn_pos = updater_src
        .find("fn probe_bundle_writable")
        .expect("probe_bundle_writable function");
    let probe_section = &updater_src[fn_pos..fn_pos + 450];
    assert!(
        !probe_section.contains(".cairn-update-probe-"),
        "probe_bundle_writable must delegate to dir_is_writable rather than writing temp files on Unix"
    );
}

#[test]
fn icon_cache_skips_transient_dmg_and_translocation_bundles() {
    let icon_cache_src = std::fs::read_to_string(manifest_dir().join("src/icon_cache.rs"))
        .expect("read icon_cache.rs");
    assert!(
        icon_cache_src.contains("fn is_transient_bundle_path"),
        "icon_cache.rs must define is_transient_bundle_path"
    );
    let startup_body = fn_body(&icon_cache_src, "pub(crate) fn sync_current_bundle_on_startup");
    assert!(
        startup_body.contains("is_transient_bundle_path(&bundle_path)"),
        "sync_current_bundle_on_startup must skip transient DMG / AppTranslocation paths"
    );
    let update_body = fn_body(&icon_cache_src, "pub(crate) fn sync_bundle_after_update");
    assert!(
        update_body.contains("is_transient_bundle_path(bundle_path)"),
        "sync_bundle_after_update must skip transient DMG / AppTranslocation paths"
    );
}
