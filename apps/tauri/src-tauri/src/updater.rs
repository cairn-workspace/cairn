use serde::{Deserialize, Serialize};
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
}

pub struct UpdaterState {
    state: Mutex<DesktopUpdateState>,
    pending: Mutex<Option<PendingUpdate>>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            state: Mutex::new(DesktopUpdateState::Idle),
            pending: Mutex::new(None),
        }
    }
}

pub fn update_channel() -> &'static str {
    match option_env!("CAIRN_TAURI_UPDATE_CHANNEL") {
        Some(raw) if !raw.trim().is_empty() => raw.trim(),
        _ => DEFAULT_UPDATE_CHANNEL,
    }
}

pub fn endpoint_for_channel(channel: &str) -> String {
    let clean = channel.trim();
    let ch = if clean.is_empty() {
        DEFAULT_UPDATE_CHANNEL
    } else {
        clean
    };
    format!("https://github.com/xiechimon/cairn/releases/download/desktop-{ch}/latest.json")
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
            crate::menu::UpdateStatus::Downloading(version.clone(), percent.round().clamp(0.0, 100.0) as u8)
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
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_CHECK_DELAY).await;
        let _ = check_and_stage_update(&app).await;
        let mut ticker = tokio::time::interval(BACKGROUND_CHECK_INTERVAL);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let _ = check_and_stage_update(&app).await;
        }
    });
}

pub async fn check_and_stage_update(app: &AppHandle) -> Result<DesktopUpdateState, String> {
    if !updater_configured() {
        return Ok(DesktopUpdateState::Unsupported {
            blocker: "development",
        });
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
            let next = if msg.to_lowercase().contains("dns")
                || msg.to_lowercase().contains("connect")
                || msg.to_lowercase().contains("network")
            {
                DesktopUpdateState::Offline
            } else {
                DesktopUpdateState::Error {
                    message: msg.clone(),
                }
            };
            publish_state(app, next);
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
            publish_state(
                app,
                DesktopUpdateState::Error {
                    message: msg.clone(),
                },
            );
            return Err(msg);
        }
    };

    {
        let st = app.state::<UpdaterState>();
        *st.pending.lock().expect("pending update mutex poisoned") = Some(PendingUpdate {
            version: version.clone(),
            update,
            bytes,
        });
    }

    let ready = DesktopUpdateState::Ready { version };
    publish_state(app, ready.clone());
    Ok(ready)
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

    let staged = {
        let st = app.state::<UpdaterState>();
        let taken = st.pending.lock().expect("pending update mutex poisoned").take();
        taken
    };

    let pending = match staged {
        Some(p) => p,
        None => {
            let _ = check_and_stage_update(&app).await?;
            let taken = {
                let st = app.state::<UpdaterState>();
                let x = st.pending.lock().expect("pending update mutex poisoned").take();
                x
            };
            match taken {
                Some(p) => p,
                None => {
                    return Ok(DesktopUpdateInstallResult {
                        ok: false,
                        reason: Some("no update is pending to install".to_string()),
                    });
                }
            }
        }
    };

    let version = pending.version.clone();
    publish_state(&app, DesktopUpdateState::Installing { version: version.clone() });

    if let Err(err) = pending.update.install(&pending.bytes) {
        let msg = err.to_string();
        publish_state(&app, DesktopUpdateState::Error { message: msg.clone() });
        return Err(msg);
    }

    save_restore_route(&app);
    publish_state(&app, DesktopUpdateState::Restarting { version });
    crate::sidecar::shutdown_all(&app);
    crate::awake::stop_awake(&app);
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_defaults_to_preview_and_formats_endpoint() {
        assert_eq!(update_channel(), "preview");
        assert_eq!(
            endpoint_for_channel("preview"),
            "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest.json"
        );
        assert_eq!(
            endpoint_for_channel("stable"),
            "https://github.com/xiechimon/cairn/releases/download/desktop-stable/latest.json"
        );
        assert_eq!(
            endpoint_for_channel("   "),
            "https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest.json"
        );
    }

    #[test]
    fn updater_is_configured_from_bundled_tauri_conf() {
        assert!(updater_configured(), "tauri.conf.json must carry the preview minisign pubkey");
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
}
