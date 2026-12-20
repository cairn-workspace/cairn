use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_store::StoreExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

pub const DEFAULT_UPDATE_CHANNEL: &str = "preview";
const RESTORE_STORE: &str = "updater-restore.json";
const RESTORE_MAX_AGE_MS: u64 = 10 * 60 * 1000;
const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(10);
const BACKGROUND_CHECK_INTERVAL: Duration = Duration::from_secs(30 * 60);
const IDLE_POLL_INTERVAL_MS: u64 = 60 * 1000;
pub const AUTO_APPLY_AFTER_MS: u64 = 6 * 60 * 60 * 1000;
pub const IDLE_THRESHOLD_MS: u64 = 10 * 60 * 1000;

const ENV_UPDATE_ENDPOINT: &str = "CAIRN_TAURI_UPDATE_ENDPOINT";
const ENV_AUTO_APPLY_AFTER_MS: &str = "CAIRN_TAURI_AUTO_APPLY_AFTER_MS";
const ENV_IDLE_THRESHOLD_MS: &str = "CAIRN_TAURI_IDLE_THRESHOLD_MS";
const ENV_IDLE_POLL_INTERVAL_MS: &str = "CAIRN_TAURI_IDLE_POLL_INTERVAL_MS";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum DesktopUpdateState {
    Unsupported { blocker: &'static str },
    Idle,
    Checking,
    Current { version: String },
    Available { version: String },
    Downloading { version: String, percent: f64 },
    Ready { version: String },
    Installing { version: String },
    Restarting { version: String },
    Offline,
    Error { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BundleInstallAccess {
    Writable,
    ReadOnlyDmg,
    AppTranslocation,
    NotWritable { dir: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateInstallResult {
    pub ok: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingRestoreRoute {
    path: String,
    saved_at_ms: u64,
}

struct PendingUpdate {
    version: String,
    update: Update,
    bytes: Vec<u8>,
    downloaded_at_ms: u64,
}

pub struct UpdaterState {
    state: Mutex<DesktopUpdateState>,
    pending: Mutex<Option<PendingUpdate>>,
    installing: AtomicBool,
    prompted_move: AtomicBool,
    composer_dirty: AtomicBool,
    dialog_open: AtomicBool,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            state: Mutex::new(DesktopUpdateState::Idle),
            pending: Mutex::new(None),
            installing: AtomicBool::new(false),
            prompted_move: AtomicBool::new(false),
            composer_dirty: AtomicBool::new(false),
            dialog_open: AtomicBool::new(false),
        }
    }
}

fn channel_or_default(raw: Option<&'static str>) -> &'static str {
    match raw {
        Some(raw) if !raw.trim().is_empty() => raw.trim(),
        _ => DEFAULT_UPDATE_CHANNEL,
    }
}

pub fn update_channel() -> &'static str {
    channel_or_default(option_env!("CAIRN_TAURI_UPDATE_CHANNEL"))
}

pub fn endpoints_for_channel_with_override(
    channel: &str,
    env_override: Option<&str>,
) -> Vec<String> {
    if let Some(custom) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        return vec![custom.to_string()];
    }
    let clean = channel.trim();
    let ch = if clean.is_empty() {
        DEFAULT_UPDATE_CHANNEL
    } else {
        clean
    };
    vec![
        format!(
            "https://github.com/xiechimon/cairn/releases/download/desktop-{ch}/latest-{{{{target}}}}-{{{{arch}}}}.json"
        ),
        format!("https://github.com/xiechimon/cairn/releases/download/desktop-{ch}/latest.json"),
    ]
}

pub fn endpoints_for_channel(channel: &str) -> Vec<String> {
    let override_val = std::env::var(ENV_UPDATE_ENDPOINT).ok();
    endpoints_for_channel_with_override(channel, override_val.as_deref())
}

pub fn endpoint_for_channel_with_override(channel: &str, env_override: Option<&str>) -> String {
    endpoints_for_channel_with_override(channel, env_override)
        .into_iter()
        .next()
        .unwrap_or_default()
}

pub fn endpoint_for_channel(channel: &str) -> String {
    let override_val = std::env::var(ENV_UPDATE_ENDPOINT).ok();
    endpoint_for_channel_with_override(channel, override_val.as_deref())
}

pub fn should_auto_apply_on_idle(
    downloaded_at_ms: u64,
    now_ms: u64,
    system_idle_ms: u64,
    composer_dirty: bool,
    dialog_open: bool,
    after_ms: u64,
    idle_threshold_ms: u64,
) -> bool {
    if composer_dirty || dialog_open {
        return false;
    }
    let Some(elapsed_ms) = now_ms.checked_sub(downloaded_at_ms) else {
        return false;
    };
    elapsed_ms >= after_ms && system_idle_ms >= idle_threshold_ms
}

fn bundle_root_or_parent(exe_path: &Path) -> PathBuf {
    for ancestor in exe_path.ancestors() {
        if ancestor
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("app"))
        {
            return ancestor.to_path_buf();
        }
    }
    exe_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| exe_path.to_path_buf())
}

fn is_windows_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with("\\\\") || (bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

pub fn classify_bundle_location(exe_path: &Path, writable: bool) -> BundleInstallAccess {
    let path_str = exe_path.to_string_lossy();
    if is_windows_path(&path_str) {
        return BundleInstallAccess::Writable;
    }
    if path_str.starts_with("/Volumes/") {
        return BundleInstallAccess::ReadOnlyDmg;
    }
    if path_str.contains("/AppTranslocation/") {
        return BundleInstallAccess::AppTranslocation;
    }
    if !writable {
        let dir = bundle_root_or_parent(exe_path)
            .to_string_lossy()
            .into_owned();
        return BundleInstallAccess::NotWritable { dir };
    }
    BundleInstallAccess::Writable
}

pub fn classify_update_error(raw_error: &str) -> DesktopUpdateState {
    let lower = raw_error.to_lowercase();
    if lower.contains("signature")
        || lower.contains("minisign")
        || lower.contains("verify")
        || lower.contains("pubkey")
    {
        return DesktopUpdateState::Error {
            message: "更新包签名校验失败，已保留当前版本（未做任何修改）。请稍后重试或重新下载。".to_string(),
        };
    }
    if lower.contains("gatekeeper")
        || lower.contains("quarantine")
        || lower.contains("unidentified developer")
        || lower.contains("not notarized")
    {
        return DesktopUpdateState::Error {
            message: "macOS Gatekeeper 阻止了未公证的预览版更新，已保留当前版本。请在「系统设置 → 隐私与安全性」中点击「仍要打开」，或运行 xattr -dr com.apple.quarantine /Applications/Cairn.app 后重试。".to_string(),
        };
    }
    if lower.contains("dns")
        || lower.contains("connect")
        || lower.contains("network")
        || lower.contains("offline")
        || lower.contains("timed out")
        || lower.contains("unreachable")
    {
        return DesktopUpdateState::Offline;
    }
    DesktopUpdateState::Error {
        message: format!("更新失败，已保留当前版本：{raw_error}"),
    }
}

#[cfg(unix)]
fn dir_is_writable(dir: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    unsafe { libc::access(c_path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(not(unix))]
fn dir_is_writable(dir: &Path) -> bool {
    let probe_path = dir.join(format!(".cairn-update-probe-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe_path);
            true
        }
        Err(_) => false,
    }
}

pub(crate) fn probe_bundle_writable(exe_path: &Path) -> bool {
    let target = bundle_root_or_parent(exe_path);
    if target.is_dir() {
        let parent_ok = target.parent().map(dir_is_writable).unwrap_or(true);
        dir_is_writable(&target) && parent_ok
    } else {
        target.parent().map(dir_is_writable).unwrap_or(false)
    }
}

fn check_current_bundle_access() -> BundleInstallAccess {
    match std::env::current_exe() {
        Ok(exe_path) => {
            let writable = probe_bundle_writable(&exe_path);
            classify_bundle_location(&exe_path, writable)
        }
        Err(_) => BundleInstallAccess::Writable,
    }
}

fn has_prompted_move_to_applications(app: &AppHandle) -> bool {
    let Ok(store) = app.store(RESTORE_STORE) else {
        return false;
    };
    store
        .get("promptedMoveToApplications")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn mark_prompted_move_to_applications(app: &AppHandle) {
    if let Ok(store) = app.store(RESTORE_STORE) {
        store.set("promptedMoveToApplications", serde_json::Value::Bool(true));
        let _ = store.save();
    }
}

#[cfg(target_os = "macos")]
fn clear_quarantine_xattr(bundle_path: &Path) {
    let _ = std::process::Command::new("xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(bundle_path)
        .output();
}

#[cfg(not(target_os = "macos"))]
fn clear_quarantine_xattr(_bundle_path: &Path) {}

#[cfg(target_os = "macos")]
fn finalize_installed_bundle(app: &AppHandle) {
    if let Ok(exe_path) = std::env::current_exe() {
        let bundle = bundle_root_or_parent(&exe_path);
        clear_quarantine_xattr(&bundle);
        crate::icon_cache::sync_bundle_after_update(app, &bundle);
    }
}

#[cfg(not(target_os = "macos"))]
fn finalize_installed_bundle(_app: &AppHandle) {}

fn ensure_bundle_updatable(app: &AppHandle) -> bool {
    let access = check_current_bundle_access();
    let st = app.state::<UpdaterState>();
    match access {
        BundleInstallAccess::Writable => true,
        BundleInstallAccess::ReadOnlyDmg | BundleInstallAccess::AppTranslocation => {
            if !st.prompted_move.swap(true, Ordering::SeqCst)
                && !has_prompted_move_to_applications(app)
            {
                mark_prompted_move_to_applications(app);
                publish_state(
                    app,
                    DesktopUpdateState::Unsupported {
                        blocker: "not-in-applications",
                    },
                );
            }
            false
        }
        BundleInstallAccess::NotWritable { dir } => {
            publish_state(
                app,
                DesktopUpdateState::Error {
                    message: format!(
                        "当前系统账号没有 {dir} 的写入权限，无法自动更新。请使用管理员账号更新或将应用安装到当前用户可写目录。"
                    ),
                },
            );
            false
        }
    }
}

#[cfg(target_os = "macos")]
pub fn system_idle_time_ms() -> Option<u64> {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }
    const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: i32 = 0;
    const K_CG_ANY_INPUT_EVENT_TYPE: u32 = u32::MAX;
    let secs = unsafe {
        CGEventSourceSecondsSinceLastEventType(
            K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE,
            K_CG_ANY_INPUT_EVENT_TYPE,
        )
    };
    if secs.is_finite() && secs >= 0.0 {
        Some((secs * 1000.0) as u64)
    } else {
        None
    }
}

#[cfg(windows)]
pub fn system_idle_time_ms() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    if unsafe { GetLastInputInfo(&mut info) } == 0 {
        return None;
    }
    Some(u64::from(unsafe { GetTickCount() }.wrapping_sub(info.dwTime)))
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn system_idle_time_ms() -> Option<u64> {
    None
}

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(default)
}

fn bundled_pubkey_present() -> bool {
    let raw = include_str!("../tauri.conf.json");
    let Ok(json) = serde_json::from_str::<serde_json::Value>(raw) else {
        return false;
    };
    json.pointer("/plugins/updater/pubkey")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty())
}

pub fn updater_configured() -> bool {
    option_env!("CAIRN_TAURI_UPDATER_PUBKEY").is_some_and(|s| !s.trim().is_empty())
        || bundled_pubkey_present()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn to_menu_status(state: &DesktopUpdateState) -> crate::menu::UpdateStatus {
    match state {
        DesktopUpdateState::Checking => crate::menu::UpdateStatus::Checking,
        DesktopUpdateState::Current { version } => {
            crate::menu::UpdateStatus::Current(version.clone())
        }
        DesktopUpdateState::Available { version } => {
            crate::menu::UpdateStatus::Available(version.clone())
        }
        DesktopUpdateState::Downloading { version, percent } => {
            crate::menu::UpdateStatus::Downloading(
                version.clone(),
                percent.round().clamp(0.0, 100.0) as u8,
            )
        }
        DesktopUpdateState::Ready { version } => crate::menu::UpdateStatus::Ready(version.clone()),
        DesktopUpdateState::Installing { version } | DesktopUpdateState::Restarting { version } => {
            crate::menu::UpdateStatus::Installing(version.clone())
        }
        _ => crate::menu::UpdateStatus::Idle,
    }
}

fn publish_state(app: &AppHandle, next: DesktopUpdateState) {
    {
        let st = app.state::<UpdaterState>();
        *st.state.lock().expect("updater state mutex poisoned") = next.clone();
    }
    crate::menu::sync_update_status(app, to_menu_status(&next));
    let _ = app.emit("cairn:update-state", &next);
}

pub fn extract_relative_route(raw_url: &Url) -> Option<String> {
    let scheme = raw_url.scheme();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let path = raw_url.path();
    if path.is_empty() || path == "/" {
        return None;
    }
    let mut out = path.to_string();
    if let Some(q) = raw_url.query() {
        out.push('?');
        out.push_str(q);
    }
    if let Some(f) = raw_url.fragment() {
        out.push('#');
        out.push_str(f);
    }
    Some(out)
}

fn save_restore_route(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(url) = win.url() else {
        return;
    };
    let Some(path) = extract_relative_route(&url) else {
        return;
    };
    let Ok(store) = app.store(RESTORE_STORE) else {
        return;
    };
    let record = PendingRestoreRoute {
        path,
        saved_at_ms: now_ms(),
    };
    if let Ok(val) = serde_json::to_value(record) {
        store.set("pendingRestore", val);
        let _ = store.save();
    }
}

pub fn take_restore_route(app: &AppHandle) -> Option<String> {
    let store = app.store(RESTORE_STORE).ok()?;
    let val = store.get("pendingRestore")?;
    store.delete("pendingRestore");
    let _ = store.save();
    let record: PendingRestoreRoute = serde_json::from_value(val).ok()?;
    let age = now_ms().saturating_sub(record.saved_at_ms);
    if age > RESTORE_MAX_AGE_MS || !record.path.starts_with('/') {
        return None;
    }
    Some(record.path)
}

fn build_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let endpoints = endpoints_for_channel(update_channel())
        .into_iter()
        .map(|endpoint| {
            Url::parse(&endpoint).map_err(|e| format!("invalid updater endpoint {endpoint}: {e}"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let exit_app = app.clone();
    app.updater_builder()
        .on_before_exit(move || {
            crate::sidecar::shutdown_all(&exit_app);
            crate::awake::stop_awake(&exit_app);
        })
        .endpoints(endpoints)
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())
}

pub fn start_background_loop(app: AppHandle) {
    if !updater_configured() {
        return;
    }
    let check_app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_CHECK_DELAY).await;
        let _ = check_and_stage_update(&check_app).await;
        let mut ticker = tokio::time::interval(BACKGROUND_CHECK_INTERVAL);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let _ = check_and_stage_update(&check_app).await;
        }
    });

    let idle_app = app;
    tauri::async_runtime::spawn(async move {
        let poll_ms = env_u64(ENV_IDLE_POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS).max(1_000);
        let mut ticker = tokio::time::interval(Duration::from_millis(poll_ms));
        ticker.tick().await;
        loop {
            ticker.tick().await;
            try_auto_apply_if_idle(&idle_app).await;
        }
    });
}

pub async fn check_and_stage_update(app: &AppHandle) -> Result<DesktopUpdateState, String> {
    if !updater_configured() {
        return Ok(DesktopUpdateState::Unsupported {
            blocker: "development",
        });
    }
    if !ensure_bundle_updatable(app) {
        let st = app.state::<UpdaterState>();
        let current = st.state.lock().expect("updater state mutex poisoned").clone();
        return Ok(current);
    }
    publish_state(app, DesktopUpdateState::Checking);

    let updater = build_updater(app)?;
    let check_result = updater.check().await;
    let update = match check_result {
        Ok(Some(u)) => u,
        Ok(None) => {
            let current = DesktopUpdateState::Current {
                version: app.package_info().version.to_string(),
            };
            publish_state(app, current.clone());
            return Ok(current);
        }
        Err(err) => {
            let msg = err.to_string();
            publish_state(app, classify_update_error(&msg));
            return Err(msg);
        }
    };

    let version = update.version.clone();
    {
        let st = app.state::<UpdaterState>();
        let guard = st.pending.lock().expect("pending update mutex poisoned");
        if guard.as_ref().is_some_and(|p| p.version == version) {
            let ready = DesktopUpdateState::Ready { version };
            publish_state(app, ready.clone());
            return Ok(ready);
        }
    }

    publish_state(
        app,
        DesktopUpdateState::Downloading {
            version: version.clone(),
            percent: 0.0,
        },
    );

    let mut downloaded: usize = 0;
    let mut last_reported_pct: u8 = 0;
    let progress_app = app.clone();
    let progress_version = version.clone();
    let bytes = match update
        .download(
            move |chunk_len, content_len| {
                downloaded = downloaded.saturating_add(chunk_len);
                if let Some(total) = content_len.filter(|&t| t > 0) {
                    let pct = ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0);
                    let rounded = pct.round() as u8;
                    if rounded >= last_reported_pct.saturating_add(5) || rounded == 100 {
                        last_reported_pct = rounded;
                        publish_state(
                            &progress_app,
                            DesktopUpdateState::Downloading {
                                version: progress_version.clone(),
                                percent: pct,
                            },
                        );
                    }
                }
            },
            || {},
        )
        .await
    {
        Ok(b) => b,
        Err(err) => {
            let msg = err.to_string();
            publish_state(app, classify_update_error(&msg));
            return Err(msg);
        }
    };

    {
        let st = app.state::<UpdaterState>();
        *st.pending.lock().expect("pending update mutex poisoned") = Some(PendingUpdate {
            version: version.clone(),
            update,
            bytes,
            downloaded_at_ms: now_ms(),
        });
    }

    let ready = DesktopUpdateState::Ready { version };
    publish_state(app, ready.clone());
    Ok(ready)
}

async fn try_auto_apply_if_idle(app: &AppHandle) {
    let st = app.state::<UpdaterState>();
    if st.installing.load(Ordering::SeqCst) {
        return;
    }
    let downloaded_at_ms = {
        let guard = st.pending.lock().expect("pending update mutex poisoned");
        match guard.as_ref() {
            Some(p) => p.downloaded_at_ms,
            None => return,
        }
    };
    let Some(idle_ms) = system_idle_time_ms() else {
        return;
    };
    let composer_dirty = st.composer_dirty.load(Ordering::Relaxed);
    let dialog_open = st.dialog_open.load(Ordering::Relaxed);
    let after_ms = env_u64(ENV_AUTO_APPLY_AFTER_MS, AUTO_APPLY_AFTER_MS);
    let idle_threshold_ms = env_u64(ENV_IDLE_THRESHOLD_MS, IDLE_THRESHOLD_MS);
    if should_auto_apply_on_idle(
        downloaded_at_ms,
        now_ms(),
        idle_ms,
        composer_dirty,
        dialog_open,
        after_ms,
        idle_threshold_ms,
    ) {
        let _ = apply_pending_and_restart(app).await;
    }
}

async fn apply_pending_and_restart(app: &AppHandle) -> Result<(), String> {
    if !ensure_bundle_updatable(app) {
        return Err("app bundle is not writable in its current location".to_string());
    }
    let st = app.state::<UpdaterState>();
    if st
        .installing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(());
    }
    let staged = st.pending.lock().expect("pending update mutex poisoned").take();
    let Some(pending) = staged else {
        st.installing.store(false, Ordering::SeqCst);
        return Err("no update is pending to install".to_string());
    };
    let version = pending.version.clone();
    publish_state(app, DesktopUpdateState::Installing { version: version.clone() });
    // Yield an async paint tick so the WebView renders "正在安装…" before blocking disk/bundle I/O starts.
    tokio::time::sleep(Duration::from_millis(80)).await;

    let install_app = app.clone();
    let install_result = tokio::task::spawn_blocking(move || {
        pending.update.install(&pending.bytes).map_err(|e| e.to_string())?;
        finalize_installed_bundle(&install_app);
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| format!("update install task panicked: {e}"))?;

    if let Err(msg) = install_result {
        st.installing.store(false, Ordering::SeqCst);
        publish_state(app, classify_update_error(&msg));
        return Err(msg);
    }

    save_restore_route(app);
    publish_state(app, DesktopUpdateState::Restarting { version });
    tokio::time::sleep(Duration::from_millis(50)).await;

    let shutdown_app = app.clone();
    let _ = tokio::task::spawn_blocking(move || {
        crate::sidecar::shutdown_all(&shutdown_app);
        crate::awake::stop_awake(&shutdown_app);
    })
    .await;

    crate::relaunch::request(app);
    Ok(())
}

pub fn install_pending_on_quit(app: &AppHandle) {
    if !updater_configured() {
        return;
    }
    let Some(st) = app.try_state::<UpdaterState>() else {
        return;
    };
    if st
        .installing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let staged = st.pending.lock().ok().and_then(|mut g| g.take());
    let Some(pending) = staged else {
        st.installing.store(false, Ordering::SeqCst);
        return;
    };
    if !matches!(check_current_bundle_access(), BundleInstallAccess::Writable) {
        st.installing.store(false, Ordering::SeqCst);
        return;
    }
    save_restore_route(app);
    if let Err(err) = pending.update.install(&pending.bytes) {
        eprintln!(
            "[cairn-tauri] failed to install pending update {} on quit: {err}",
            pending.version
        );
        st.installing.store(false, Ordering::SeqCst);
    } else {
        finalize_installed_bundle(app);
    }
}

#[tauri::command]
pub fn report_ui_busy_state(app: AppHandle, composer_dirty: bool, dialog_open: bool) {
    if let Some(st) = app.try_state::<UpdaterState>() {
        st.composer_dirty.store(composer_dirty, Ordering::Relaxed);
        st.dialog_open.store(dialog_open, Ordering::Relaxed);
    }
}

#[tauri::command]
pub fn get_update_state(app: AppHandle) -> DesktopUpdateState {
    if !updater_configured() {
        return DesktopUpdateState::Unsupported {
            blocker: "development",
        };
    }
    let st = app.state::<UpdaterState>();
    let current = st.state.lock().expect("updater state mutex poisoned").clone();
    if current == DesktopUpdateState::Idle {
        return DesktopUpdateState::Current {
            version: app.package_info().version.to_string(),
        };
    }
    current
}

#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<DesktopUpdateState, String> {
    check_and_stage_update(&app).await
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<DesktopUpdateInstallResult, String> {
    if !updater_configured() {
        return Ok(DesktopUpdateInstallResult {
            ok: false,
            reason: Some("no update is pending to install".to_string()),
        });
    }
    let has_pending = {
        let st = app.state::<UpdaterState>();
        let present = st.pending.lock().expect("pending update mutex poisoned").is_some();
        present
    };
    if !has_pending {
        let _ = check_and_stage_update(&app).await?;
    }
    match apply_pending_and_restart(&app).await {
        Ok(()) => Ok(DesktopUpdateInstallResult { ok: true, reason: None }),
        Err(reason) if reason.contains("no update is pending") => Ok(DesktopUpdateInstallResult {
            ok: false,
            reason: Some(reason),
        }),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_defaults_to_preview_and_formats_endpoint() {
        assert_eq!(channel_or_default(None), "preview");
        assert_eq!(channel_or_default(Some("  ")), "preview");
        assert_eq!(channel_or_default(Some("stable")), "stable");
        assert_eq!(
            endpoints_for_channel_with_override("preview", None),
            vec![
                "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest-{{target}}-{{arch}}.json",
                "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest.json",
            ]
        );
        assert_eq!(
            endpoints_for_channel_with_override("stable", None),
            vec![
                "https://github.com/xiechimon/cairn/releases/download/desktop-stable/latest-{{target}}-{{arch}}.json",
                "https://github.com/xiechimon/cairn/releases/download/desktop-stable/latest.json",
            ]
        );
        assert_eq!(
            endpoints_for_channel_with_override("   ", None),
            vec![
                "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest-{{target}}-{{arch}}.json",
                "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest.json",
            ]
        );
        assert_eq!(
            endpoints_for_channel_with_override("preview", Some("http://127.0.0.1:9999/latest.json")),
            vec!["http://127.0.0.1:9999/latest.json"]
        );
        assert_eq!(
            endpoint_for_channel_with_override("preview", None),
            "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest-{{target}}-{{arch}}.json"
        );
    }

    #[test]
    fn bundled_tauri_conf_prefers_per_target_manifest_with_fallback() {
        let raw = include_str!("../tauri.conf.json");
        let json: serde_json::Value = serde_json::from_str(raw).expect("valid tauri.conf.json");
        let endpoints = json
            .pointer("/plugins/updater/endpoints")
            .and_then(|v| v.as_array())
            .expect("plugins.updater.endpoints array");
        let urls: Vec<&str> = endpoints.iter().filter_map(|v| v.as_str()).collect();
        assert_eq!(urls, endpoints_for_channel_with_override(update_channel(), None));
    }

    #[test]
    fn a_windows_install_under_program_files_is_updatable_without_write_access() {
        let installed = Path::new(r"C:\Program Files\Cairn\cairn-tauri.exe");
        assert_eq!(
            classify_bundle_location(installed, false),
            BundleInstallAccess::Writable
        );
        let share = Path::new(r"\\host\share\Cairn\cairn-tauri.exe");
        assert_eq!(classify_bundle_location(share, false), BundleInstallAccess::Writable);
        assert!(matches!(
            classify_bundle_location(Path::new("/opt/Cairn/cairn-tauri"), false),
            BundleInstallAccess::NotWritable { .. }
        ));
    }

    #[test]
    fn per_target_manifest_resolves_mac_update_independently_and_falls_back_on_404() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        fn resolve_manifest_from_endpoints(
            endpoints: &[String],
            target: &str,
            arch: &str,
        ) -> Option<serde_json::Value> {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                for template in endpoints {
                    let resolved = template
                        .replace("{{target}}", target)
                        .replace("{{arch}}", arch);
                    if let Ok(resp) = reqwest::get(&resolved).await {
                        if resp.status().is_success() {
                            if let Ok(json) = resp.json::<serde_json::Value>().await {
                                return Some(json);
                            }
                        }
                    }
                }
                None
            })
        }

        // Case A: per-target manifest serves macOS 0.1.900 while shared latest.json only has Windows 0.1.899.
        let listener_a = TcpListener::bind("127.0.0.1:0").expect("bind feed A");
        let addr_a = listener_a.local_addr().unwrap();
        let per_target_body = serde_json::json!({
            "version": "0.1.900",
            "platforms": {
                "darwin-aarch64": {
                    "signature": "mac-sig",
                    "url": format!("http://{addr_a}/Cairn_0.1.900_aarch64.app.tar.gz")
                }
            }
        })
        .to_string();
        let shared_windows_only = serde_json::json!({
            "version": "0.1.899",
            "platforms": {
                "windows-x86_64": {
                    "signature": "win-sig",
                    "url": format!("http://{addr_a}/Cairn_0.1.899_x64-setup.exe")
                }
            }
        })
        .to_string();

        let server_a = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener_a.accept() {
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.contains("GET /latest-darwin-aarch64.json") {
                    &per_target_body
                } else {
                    &shared_windows_only
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let endpoints_a = vec![
            format!("http://{addr_a}/latest-{{{{target}}}}-{{{{arch}}}}.json"),
            format!("http://{addr_a}/latest.json"),
        ];
        let manifest_a = resolve_manifest_from_endpoints(&endpoints_a, "darwin", "aarch64")
            .expect("macOS should resolve per-target manifest");
        server_a.join().unwrap();
        assert_eq!(manifest_a["version"], "0.1.900");
        assert!(manifest_a["platforms"]["darwin-aarch64"].is_object());

        // Case B: per-target manifest returns 404 (older release), falls back to latest.json.
        let listener_b = TcpListener::bind("127.0.0.1:0").expect("bind feed B");
        let addr_b = listener_b.local_addr().unwrap();
        let fallback_body = serde_json::json!({
            "version": "0.1.850",
            "platforms": {
                "darwin-aarch64": {
                    "signature": "legacy-mac-sig",
                    "url": format!("http://{addr_b}/Cairn_0.1.850_aarch64.app.tar.gz")
                }
            }
        })
        .to_string();

        let server_b = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener_b.accept() {
                    let mut buf = [0u8; 1024];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let resp = if req.contains("GET /latest-darwin-aarch64.json") {
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                    } else {
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            fallback_body.len(),
                            fallback_body
                        )
                    };
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });

        let endpoints_b = vec![
            format!("http://{addr_b}/latest-{{{{target}}}}-{{{{arch}}}}.json"),
            format!("http://{addr_b}/latest.json"),
        ];
        let manifest_b = resolve_manifest_from_endpoints(&endpoints_b, "darwin", "aarch64")
            .expect("should fall back to latest.json when per-target returns 404");
        server_b.join().unwrap();
        assert_eq!(manifest_b["version"], "0.1.850");
        assert!(manifest_b["platforms"]["darwin-aarch64"].is_object());
    }

    #[test]
    fn updater_is_configured_from_bundled_tauri_conf() {
        assert!(
            updater_configured(),
            "tauri.conf.json must carry the preview minisign pubkey"
        );
    }

    #[test]
    fn extract_relative_route_preserves_open_thread_and_skips_root() {
        let thread = Url::parse("https://cairn.local/threads/abc-123?tab=chat#latest").unwrap();
        assert_eq!(
            extract_relative_route(&thread).as_deref(),
            Some("/threads/abc-123?tab=chat#latest")
        );
        let root = Url::parse("http://127.0.0.1:8787/").unwrap();
        assert_eq!(extract_relative_route(&root), None);
        let tauri_boot = Url::parse("tauri://localhost/index.html").unwrap();
        assert_eq!(extract_relative_route(&tauri_boot), None);
    }

    #[test]
    fn idle_auto_apply_requires_six_hours_ten_min_idle_and_clean_ui() {
        let ready = 1_000_000;
        let six_h = AUTO_APPLY_AFTER_MS;
        let ten_m = IDLE_THRESHOLD_MS;
        assert!(!should_auto_apply_on_idle(ready, ready + six_h - 1, ten_m + 1000, false, false, six_h, ten_m));
        assert!(!should_auto_apply_on_idle(ready, ready + six_h + 1000, ten_m - 1, false, false, six_h, ten_m));
        assert!(!should_auto_apply_on_idle(ready, ready + six_h + 1000, ten_m + 1000, true, false, six_h, ten_m));
        assert!(!should_auto_apply_on_idle(ready, ready + six_h + 1000, ten_m + 1000, false, true, six_h, ten_m));
        assert!(should_auto_apply_on_idle(ready, ready + six_h, ten_m, false, false, six_h, ten_m));
    }

    #[test]
    fn bundle_location_classifies_dmg_translocation_and_permissions() {
        assert_eq!(
            classify_bundle_location(Path::new("/Volumes/Cairn/Cairn.app/Contents/MacOS/Cairn"), false),
            BundleInstallAccess::ReadOnlyDmg
        );
        assert_eq!(
            classify_bundle_location(
                Path::new("/private/var/folders/ab/cd/T/AppTranslocation/1234/d/Cairn.app/Contents/MacOS/Cairn"),
                false
            ),
            BundleInstallAccess::AppTranslocation
        );
        assert_eq!(
            classify_bundle_location(Path::new("/Applications/Cairn.app/Contents/MacOS/Cairn"), false),
            BundleInstallAccess::NotWritable {
                dir: "/Applications/Cairn.app".to_string()
            }
        );
        assert_eq!(
            classify_bundle_location(Path::new("/Applications/Cairn.app/Contents/MacOS/Cairn"), true),
            BundleInstallAccess::Writable
        );
    }

    #[test]
    fn update_error_classifies_signature_gatekeeper_and_offline_safely() {
        match classify_update_error("minisign signature verification failed") {
            DesktopUpdateState::Error { message } => {
                assert!(message.contains("签名校验失败"));
                assert!(message.contains("已保留当前版本"));
            }
            other => panic!("expected Error, got {other:?}"),
        }
        match classify_update_error("macOS Gatekeeper quarantine check blocked launch") {
            DesktopUpdateState::Error { message } => {
                assert!(message.contains("Gatekeeper"));
                assert!(message.contains("已保留当前版本"));
            }
            other => panic!("expected Error, got {other:?}"),
        }
        assert_eq!(
            classify_update_error("dns error: failed to lookup address"),
            DesktopUpdateState::Offline
        );
    }

    #[test]
    fn fake_local_http_update_feed_serves_manifest_and_flags_bad_signature() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake update feed");
        let addr = listener.local_addr().unwrap();
        let feed_url = format!("http://{addr}/latest.json");
        let manifest = serde_json::json!({
            "version": "9.9.9",
            "notes": "fake s190 preview feed",
            "platforms": {
                "darwin-aarch64": {
                    "signature": "corrupt-minisign-signature",
                    "url": format!("http://{addr}/Cairn.app.tar.gz")
                }
            }
        })
        .to_string();

        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    manifest.len(),
                    manifest
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let resolved = endpoint_for_channel_with_override("preview", Some(&feed_url));
        assert_eq!(resolved, feed_url);

        let rt = tokio::runtime::Runtime::new().unwrap();
        let body: serde_json::Value = rt.block_on(async {
            reqwest::get(&resolved)
                .await
                .expect("fetch fake feed")
                .json()
                .await
                .expect("parse manifest json")
        });
        server.join().unwrap();

        assert_eq!(body["version"], "9.9.9");
        let sig = body["platforms"]["darwin-aarch64"]["signature"]
            .as_str()
            .unwrap();
        assert!(sig.contains("corrupt"));
        match classify_update_error(&format!("invalid signature: {sig}")) {
            DesktopUpdateState::Error { message } => {
                assert!(message.contains("签名校验失败"));
                assert!(message.contains("已保留当前版本"));
            }
            other => panic!("expected Error for tampered signature, got {other:?}"),
        }
    }

    #[test]
    fn spawn_blocking_offloads_blocking_install_work_off_async_worker_thread() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("build current-thread runtime");
        let caller_thread = std::thread::current().id();
        let (yielded_before_blocking, blocking_thread) = rt.block_on(async {
            let events = std::sync::Arc::new(Mutex::new(Vec::<&'static str>::new()));
            let paint_events = events.clone();
            let paint_tick = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(10)).await;
                paint_events.lock().unwrap().push("painted");
            });
            tokio::time::sleep(Duration::from_millis(25)).await;
            let work_events = events.clone();
            let thread_id = tokio::task::spawn_blocking(move || {
                work_events.lock().unwrap().push("installed");
                std::thread::current().id()
            })
            .await
            .expect("spawn_blocking completed");
            let _ = paint_tick.await;
            let order = events.lock().unwrap().clone();
            (order == vec!["painted", "installed"], thread_id)
        });
        assert!(yielded_before_blocking);
        assert_ne!(blocking_thread, caller_thread);
    }

    #[cfg(unix)]
    #[test]
    fn probe_bundle_writable_does_not_mutate_bundle_mtime_and_detects_readonly() {
        use std::os::unix::fs::PermissionsExt;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "cairn-probe-writable-{}-{nanos}",
            std::process::id()
        ));
        let app_dir = root.join("Cairn.app");
        let macos_dir = app_dir.join("Contents").join("MacOS");
        let exe_path = macos_dir.join("cairn-tauri");
        std::fs::create_dir_all(&macos_dir).expect("create fake bundle");
        std::fs::write(&exe_path, b"bin").expect("write fake binary");

        let _ = std::process::Command::new("touch")
            .args(["-t", "202001010000"])
            .arg(&app_dir)
            .arg(&root)
            .status();

        let app_mtime_before = std::fs::metadata(&app_dir)
            .expect("stat app_dir before")
            .modified()
            .expect("mtime before");
        let parent_mtime_before = std::fs::metadata(&root)
            .expect("stat parent before")
            .modified()
            .expect("parent mtime before");

        assert!(probe_bundle_writable(&exe_path));

        let app_mtime_after = std::fs::metadata(&app_dir)
            .expect("stat app_dir after")
            .modified()
            .expect("mtime after");
        let parent_mtime_after = std::fs::metadata(&root)
            .expect("stat parent after")
            .modified()
            .expect("parent mtime after");
        assert_eq!(
            app_mtime_after, app_mtime_before,
            "writability check must not modify signed bundle mtime"
        );
        assert_eq!(
            parent_mtime_after, parent_mtime_before,
            "writability check must not modify Applications parent mtime"
        );

        let app_entries: Vec<_> = std::fs::read_dir(&app_dir)
            .expect("read app_dir")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(app_entries, vec!["Contents".to_string()]);

        if unsafe { libc::geteuid() } != 0 {
            std::fs::set_permissions(&app_dir, std::fs::Permissions::from_mode(0o555))
                .expect("chmod 0555 app_dir");
            assert!(!probe_bundle_writable(&exe_path));
            std::fs::set_permissions(&app_dir, std::fs::Permissions::from_mode(0o755))
                .expect("restore 0755 app_dir");
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
