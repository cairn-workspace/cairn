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
    NeedsMoveToApplications { reason: String },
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
    ready_since_ms: u64,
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

pub fn update_channel() -> &'static str {
    match option_env!("CAIRN_TAURI_UPDATE_CHANNEL") {
        Some(raw) if !raw.trim().is_empty() => raw.trim(),
        _ => DEFAULT_UPDATE_CHANNEL,
    }
}

pub fn endpoint_for_channel_with_override(channel: &str, env_override: Option<&str>) -> String {
    if let Some(custom) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        return custom.to_string();
    }
    let clean = channel.trim();
    let ch = if clean.is_empty() {
        DEFAULT_UPDATE_CHANNEL
    } else {
        clean
    };
    format!("https://github.com/xiechimon/cairn/releases/download/desktop-{ch}/latest.json")
}

pub fn endpoint_for_channel(channel: &str) -> String {
    let override_val = std::env::var(ENV_UPDATE_ENDPOINT).ok();
    endpoint_for_channel_with_override(channel, override_val.as_deref())
}

pub fn should_auto_apply_on_idle(
    ready_since_ms: u64,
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
    let Some(elapsed_ms) = now_ms.checked_sub(ready_since_ms) else {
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

pub fn classify_bundle_location(exe_path: &Path, writable: bool) -> BundleInstallAccess {
    let path_str = exe_path.to_string_lossy();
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

fn probe_bundle_writable(exe_path: &Path) -> bool {
    let target = bundle_root_or_parent(exe_path);
    let check_dir = |dir: &Path| -> bool {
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
    };
    if target.is_dir() {
        let parent_ok = target.parent().map(check_dir).unwrap_or(true);
        check_dir(&target) && parent_ok
    } else {
        target.parent().map(check_dir).unwrap_or(false)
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

fn ensure_bundle_updatable(app: &AppHandle) -> bool {
    let access = check_current_bundle_access();
    let st = app.state::<UpdaterState>();
    match access {
        BundleInstallAccess::Writable => true,
        BundleInstallAccess::ReadOnlyDmg => {
            if !st.prompted_move.swap(true, Ordering::SeqCst) {
                publish_state(
                    app,
                    DesktopUpdateState::NeedsMoveToApplications {
                        reason: "当前正在从只读磁盘映像 (/Volumes) 运行 Cairn，请将 Cairn.app 拖到「应用程序」(/Applications) 后重新打开以启用自动更新。".to_string(),
                    },
                );
            }
            false
        }
        BundleInstallAccess::AppTranslocation => {
            if !st.prompted_move.swap(true, Ordering::SeqCst) {
                publish_state(
                    app,
                    DesktopUpdateState::NeedsMoveToApplications {
                        reason: "macOS 正在只读隔离目录 (App Translocation) 中运行 Cairn，请将 Cairn.app 移动到 /Applications 并重新打开以启用自动更新。".to_string(),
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

#[cfg(not(target_os = "macos"))]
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
    let endpoint = endpoint_for_channel(update_channel());
    let parsed = Url::parse(&endpoint).map_err(|e| format!("invalid updater endpoint: {e}"))?;
    app.updater_builder()
        .endpoints(vec![parsed])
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
            try_auto_apply_if_idle(&idle_app);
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
            ready_since_ms: now_ms(),
        });
    }

    let ready = DesktopUpdateState::Ready { version };
    publish_state(app, ready.clone());
    Ok(ready)
}

fn try_auto_apply_if_idle(app: &AppHandle) {
    let st = app.state::<UpdaterState>();
    if st.installing.load(Ordering::SeqCst) {
        return;
    }
    let ready_since_ms = {
        let guard = st.pending.lock().expect("pending update mutex poisoned");
        match guard.as_ref() {
            Some(p) => p.ready_since_ms,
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
        ready_since_ms,
        now_ms(),
        idle_ms,
        composer_dirty,
        dialog_open,
        after_ms,
        idle_threshold_ms,
    ) {
        let _ = apply_pending_and_restart(app);
    }
}

fn apply_pending_and_restart(app: &AppHandle) -> Result<(), String> {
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
    if let Err(err) = pending.update.install(&pending.bytes) {
        st.installing.store(false, Ordering::SeqCst);
        let msg = err.to_string();
        publish_state(app, classify_update_error(&msg));
        return Err(msg);
    }
    save_restore_route(app);
    publish_state(app, DesktopUpdateState::Restarting { version });
    crate::sidecar::shutdown_all(app);
    crate::awake::stop_awake(app);
    app.restart();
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
    match apply_pending_and_restart(&app) {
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
        assert_eq!(update_channel(), "preview");
        assert_eq!(
            endpoint_for_channel_with_override("preview", None),
            "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest.json"
        );
        assert_eq!(
            endpoint_for_channel_with_override("stable", None),
            "https://github.com/xiechimon/cairn/releases/download/desktop-stable/latest.json"
        );
        assert_eq!(
            endpoint_for_channel_with_override("   ", None),
            "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest.json"
        );
        assert_eq!(
            endpoint_for_channel_with_override("preview", Some("http://127.0.0.1:9999/latest.json")),
            "http://127.0.0.1:9999/latest.json"
        );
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
    fn update_error_classifies_signature_and_offline_safely() {
        match classify_update_error("minisign signature verification failed") {
            DesktopUpdateState::Error { message } => {
                assert!(message.contains("签名校验失败"));
                assert!(message.contains("已保留当前版本"));
            }
            other => panic!("expected Error, got {other:?}"),
        }
        assert_eq!(
            classify_update_error("dns error: failed to lookup address"),
            DesktopUpdateState::Offline
        );
    }
}
