use crate::locale::{self, Locale};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Emitter, Manager, Wry};

const TRAY_ID: &str = "cairn-tray";
#[cfg(target_os = "macos")]
const MACOS_MENUBAR_CANVAS: u32 = 44;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrayBridgeState {
    pub runner: &'static str,
    pub keep_awake: &'static str,
    pub lid_closed_available: bool,
    pub accent: Option<String>,
}

fn pad_retina_menubar_rgba(rgba: &[u8], width: u32, height: u32, canvas: u32) -> Vec<u8> {
    let mut out = vec![0u8; (canvas * canvas * 4) as usize];
    if width == 0 || height == 0 || width > canvas || height > canvas {
        return out;
    }
    let ox = (canvas - width) / 2;
    let oy = (canvas - height) / 2;
    let row_bytes = (width * 4) as usize;
    for y in 0..height {
        let src_start = (y * width * 4) as usize;
        let dst_start = (((oy + y) * canvas + ox) * 4) as usize;
        out[dst_start..dst_start + row_bytes]
            .copy_from_slice(&rgba[src_start..src_start + row_bytes]);
    }
    out
}

pub(crate) fn tray_icon_image(awake: bool) -> tauri::Result<Image<'static>> {
    let bytes: &[u8] = if awake {
        include_bytes!("../icons/trayAwakeTemplate@2x.png")
    } else {
        include_bytes!("../icons/trayTemplate@2x.png")
    };
    let img = Image::from_bytes(bytes)?;
    #[cfg(target_os = "macos")]
    {
        let (width, height) = (img.width(), img.height());
        if width <= MACOS_MENUBAR_CANVAS && height <= MACOS_MENUBAR_CANVAS {
            let padded =
                pad_retina_menubar_rgba(img.rgba(), width, height, MACOS_MENUBAR_CANVAS);
            return Ok(Image::new_owned(
                padded,
                MACOS_MENUBAR_CANVAS,
                MACOS_MENUBAR_CANVAS,
            ));
        }
    }
    Ok(img.to_owned())
}

pub fn current_tray_state(app: &AppHandle) -> TrayBridgeState {
    let local = app
        .state::<TrayState>()
        .host
        .lock()
        .expect("tray mutex poisoned")
        .local;
    let (has_runner, runner_starting, has_server, has_error, runner_disabled) = {
        let sidecar = app.state::<crate::sidecar::SidecarState>();
        let guard = sidecar.0.lock().expect("sidecar mutex poisoned");
        (
            guard.runner.is_some(),
            guard.runner_starting,
            guard.server.is_some(),
            guard.last_boot_error.is_some(),
            guard.runner_disabled_by_user,
        )
    };
    let runner = if has_runner {
        "on"
    } else if runner_starting {
        "starting"
    } else if has_error {
        "failed"
    } else if runner_disabled {
        "off"
    } else if local && has_server {
        "served"
    } else {
        "off"
    };
    let keep_awake = crate::awake::current_mode(app).as_str();
    TrayBridgeState {
        runner,
        keep_awake,
        lid_closed_available: false,
        accent: None,
    }
}

#[tauri::command]
pub fn get_tray_state(app: AppHandle) -> TrayBridgeState {
    current_tray_state(&app)
}

pub fn emit_tray_state(app: &AppHandle) {
    let _ = app.emit("cairn:tray-state", current_tray_state(app));
}

/// One item of a menu the page publishes for the tray (bridge.js translates the shared NativeTrayMenu into these).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrayMenuItemKind {
    Item,
    Check,
    Separator,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuItemSpec {
    #[serde(default)]
    pub id: String,
    pub label: Option<String>,
    pub kind: TrayMenuItemKind,
    pub enabled: Option<bool>,
    pub checked: Option<bool>,
    pub route: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayActionPayload {
    id: String,
    route: Option<String>,
}

/// Which host the window shows, for the tray's 主机 row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostShown {
    pub local: bool,
    pub name: Option<String>,
}

impl Default for HostShown {
    fn default() -> Self {
        Self {
            local: true,
            name: None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct TrayLabels {
    pub open: &'static str,
    pub host: String,
    pub change_host: &'static str,
    pub stay_awake: &'static str,
    pub quit: &'static str,
}

/// The tray's words, in the app language: the same as the menu bar's for the items both carry.
pub fn tray_labels(locale: Locale, host: &HostShown) -> TrayLabels {
    let copy = locale::copy(locale);
    let host = match (&host.name, host.local) {
        (_, true) => copy.host_local.to_string(),
        (Some(name), false) if !name.is_empty() => format!("{}{name}", copy.host_prefix),
        _ => format!("{}{}", copy.host_prefix, copy.app_name),
    };
    TrayLabels {
        open: copy.open_app,
        host,
        change_host: copy.change_host,
        stay_awake: copy.stay_awake,
        quit: copy.quit,
    }
}

struct TrayHandles {
    open: MenuItem<Wry>,
    host: MenuItem<Wry>,
    change_host: MenuItem<Wry>,
    keep_awake: CheckMenuItem<Wry>,
    check_updates: Option<MenuItem<Wry>>,
    quit: MenuItem<Wry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PublishedCheckTarget {
    LegacyKeepAwake,
    KeepAwakeMode(crate::awake::KeepAwakeMode),
    Runner,
    Other,
}

pub(crate) fn runner_check_state(runner: &str) -> (bool, bool) {
    let checked = runner == "on" || runner == "starting";
    let enabled = runner != "starting" && runner != "served";
    (checked, enabled)
}

pub(crate) fn classify_published_check(id: &str) -> PublishedCheckTarget {
    if id == "keep-awake" {
        return PublishedCheckTarget::LegacyKeepAwake;
    }
    if id == "runner" {
        return PublishedCheckTarget::Runner;
    }
    if let Some(mode) = crate::awake::KeepAwakeMode::from_item_id(id) {
        return PublishedCheckTarget::KeepAwakeMode(mode);
    }
    PublishedCheckTarget::Other
}

/// The items of a page-published menu the shell keeps current, and where each published item leads.
#[derive(Default)]
struct Published {
    host: Option<MenuItem<Wry>>,
    keep_awake: Option<CheckMenuItem<Wry>>,
    keep_awake_modes: HashMap<crate::awake::KeepAwakeMode, CheckMenuItem<Wry>>,
    runner: Option<CheckMenuItem<Wry>>,
    routes: HashMap<String, String>,
}

#[derive(Default)]
pub struct TrayState {
    /// The shell's own menu; gone once the page publishes its menu.
    handles: Mutex<Option<TrayHandles>>,
    host: Mutex<HostShown>,
    published: Mutex<Published>,
}

pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(startup) = app.get_webview_window("startup") {
        let _ = startup.show();
        let _ = startup.set_focus();
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        crate::presence::set_main_window_state(app, true, true);
    }
}

// Clicks on these items go to `menu::on_menu_event` with the menu bar's.
pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let handle = app.handle();
    let labels = tray_labels(locale::current(handle), &HostShown::default());
    let open = MenuItem::with_id(app, "open", labels.open, true, None::<&str>)?;
    let host = MenuItem::with_id(app, "host", &labels.host, false, None::<&str>)?;
    let change_host = MenuItem::with_id(app, "change-host", labels.change_host, true, None::<&str>)?;
    let keep_awake =
        CheckMenuItem::with_id(app, "keep-awake", labels.stay_awake, true, false, None::<&str>)?;
    let check_updates = if crate::updater::updater_configured() {
        Some(MenuItem::with_id(app, "check-updates", "", true, None::<&str>)?)
    } else {
        None
    };
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", labels.quit, true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&open, &sep1, &host, &change_host, &keep_awake])?;
    if let Some(item) = &check_updates {
        menu.append(item)?;
    }
    menu.append_items(&[&sep2, &quit])?;

    let icon = tray_icon_image(crate::awake::is_awake(handle))?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon_templated(icon)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_tray_icon_event(|tray, event| {
            if matches!(event, TrayIconEvent::Click { .. }) {
                let _ = tray.app_handle().emit("cairn:tray-opened", ());
            }
        })
        .build(app)?;

    let state = app.state::<TrayState>();
    *state.handles.lock().expect("tray mutex poisoned") = Some(TrayHandles {
        open,
        host,
        change_host,
        keep_awake,
        check_updates,
        quit,
    });
    relabel(handle);
    Ok(())
}

/// Replaces the tray menu with the one the page publishes. The items `host` and `keep-awake` stay current as the shell's
/// own do; clicks reach `menu::on_menu_event`, which sends ids it does not know to `on_published_item`.
#[tauri::command]
pub fn set_tray_menu(app: AppHandle, items: Vec<TrayMenuItemSpec>) -> Result<(), String> {
    let tray = app
        .tray_by_id(TRAY_ID)
        .ok_or_else(|| format!("Tray icon '{TRAY_ID}' not found"))?;

    let menu = Menu::new(&app).map_err(|e| format!("Failed to create tray menu: {e}"))?;
    let mut published = Published::default();

    for spec in items {
        match spec.kind {
            TrayMenuItemKind::Separator => {
                let sep = PredefinedMenuItem::separator(&app)
                    .map_err(|e| format!("Failed to create separator: {e}"))?;
                menu.append(&sep)
                    .map_err(|e| format!("Failed to append separator: {e}"))?;
            }
            TrayMenuItemKind::Check => {
                let label = spec.label.as_deref().unwrap_or(spec.id.as_str());
                let target = classify_published_check(&spec.id);
                let (checked, enabled) = match target {
                    PublishedCheckTarget::LegacyKeepAwake => {
                        (crate::awake::is_awake(&app), spec.enabled.unwrap_or(true))
                    }
                    PublishedCheckTarget::KeepAwakeMode(mode) => (
                        crate::awake::current_mode(&app) == mode,
                        spec.enabled.unwrap_or(true),
                    ),
                    PublishedCheckTarget::Runner => {
                        let runner = current_tray_state(&app).runner;
                        runner_check_state(runner)
                    }
                    PublishedCheckTarget::Other => {
                        (spec.checked.unwrap_or(false), spec.enabled.unwrap_or(true))
                    }
                };
                let item =
                    CheckMenuItem::with_id(&app, &spec.id, label, enabled, checked, None::<&str>)
                        .map_err(|e| {
                            format!("Failed to create check menu item '{}': {e}", spec.id)
                        })?;
                match target {
                    PublishedCheckTarget::LegacyKeepAwake => {
                        published.keep_awake = Some(item.clone());
                    }
                    PublishedCheckTarget::KeepAwakeMode(mode) => {
                        published.keep_awake_modes.insert(mode, item.clone());
                    }
                    PublishedCheckTarget::Runner => {
                        published.runner = Some(item.clone());
                    }
                    PublishedCheckTarget::Other => {}
                }
                if let Some(route) = spec.route.filter(|r| !r.is_empty()) {
                    published.routes.insert(spec.id, route);
                }
                menu.append(&item).map_err(|e| {
                    format!("Failed to append check menu item '{}': {e}", item.id().as_ref())
                })?;
            }
            TrayMenuItemKind::Item => {
                let label = spec.label.as_deref().unwrap_or(spec.id.as_str());
                let enabled = spec.enabled.unwrap_or(true);
                let item = MenuItem::with_id(&app, &spec.id, label, enabled, None::<&str>)
                    .map_err(|e| format!("Failed to create menu item '{}': {e}", spec.id))?;
                if spec.id == "host" {
                    published.host = Some(item.clone());
                }
                if let Some(route) = spec.route.filter(|r| !r.is_empty()) {
                    published.routes.insert(spec.id, route);
                }
                menu.append(&item).map_err(|e| {
                    format!("Failed to append menu item '{}': {e}", item.id().as_ref())
                })?;
            }
        }
    }

    tray.set_menu(Some(menu))
        .map_err(|e| format!("Failed to update tray menu: {e}"))?;

    let state = app.state::<TrayState>();
    *state.handles.lock().expect("tray mutex poisoned") = None;
    *state.published.lock().expect("tray mutex poisoned") = published;
    relabel(&app);
    Ok(())
}

/// A click on a published item the shell has no command for: the page hears it, and an item with a route opens it.
pub fn on_published_item(app: &AppHandle, id: &str) {
    let route = {
        let state = app.state::<TrayState>();
        let guard = state.published.lock().expect("tray mutex poisoned");
        guard.routes.get(id).cloned()
    };
    let _ = app.emit(
        "cairn:tray-action",
        TrayActionPayload {
            id: id.to_string(),
            route: route.clone(),
        },
    );
    if let Some(route) = route.filter(|r| !r.is_empty()) {
        focus_main_window(app);
        let _ = app.emit("cairn:navigate", route);
    }
}

/// Puts every tray item in the current app language and state.
pub fn relabel(app: &AppHandle) {
    let locale = locale::current(app);
    let state = app.state::<TrayState>();
    let host = state.host.lock().expect("tray mutex poisoned").clone();
    let labels = tray_labels(locale, &host);
    if let Some(item) = &state.published.lock().expect("tray mutex poisoned").host {
        let _ = item.set_text(&labels.host);
    }
    let guard = state.handles.lock().expect("tray mutex poisoned");
    let Some(handles) = guard.as_ref() else {
        return;
    };
    let _ = handles.open.set_text(labels.open);
    let _ = handles.host.set_text(&labels.host);
    let _ = handles.change_host.set_text(labels.change_host);
    let _ = handles.keep_awake.set_text(labels.stay_awake);
    let _ = handles.quit.set_text(labels.quit);
    if let Some(item) = &handles.check_updates {
        let status = app
            .state::<crate::menu::MenuState>()
            .updates
            .lock()
            .expect("menu mutex poisoned")
            .clone();
        if let crate::menu::Entry::Item { label, enabled, .. } =
            crate::menu::update_entry(locale, &status)
        {
            let _ = item.set_text(label);
            let _ = item.set_enabled(enabled);
        }
    }
}

pub fn sync_awake_mode(app: &AppHandle, mode: crate::awake::KeepAwakeMode) {
    let active = mode.is_awake();
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(icon) = tray_icon_image(active) {
            let _ = tray.set_icon_templated(Some(icon));
        }
    }
    let state = app.state::<TrayState>();
    {
        let published = state.published.lock().expect("tray mutex poisoned");
        if let Some(item) = &published.keep_awake {
            let _ = item.set_checked(active);
        }
        for (item_mode, item) in &published.keep_awake_modes {
            let _ = item.set_checked(*item_mode == mode);
        }
    }
    let guard = state.handles.lock().expect("tray mutex poisoned");
    if let Some(handles) = guard.as_ref() {
        let _ = handles.keep_awake.set_checked(active);
    }
    drop(guard);
    emit_tray_state(app);
}

#[allow(dead_code)]
pub fn sync_awake_indicator(app: &AppHandle, active: bool) {
    let current = crate::awake::current_mode(app);
    let mode = if active {
        if current.is_awake() {
            current
        } else {
            crate::awake::KeepAwakeMode::ScreenOn
        }
    } else {
        crate::awake::KeepAwakeMode::System
    };
    sync_awake_mode(app, mode);
}

pub fn sync_runner_indicator(app: &AppHandle) {
    let runner = current_tray_state(app).runner;
    let (checked, enabled) = runner_check_state(runner);
    let state = app.state::<TrayState>();
    {
        let published = state.published.lock().expect("tray mutex poisoned");
        if let Some(item) = &published.runner {
            let _ = item.set_checked(checked);
            let _ = item.set_enabled(enabled);
        }
    }
    emit_tray_state(app);
}

pub fn sync_host_mode(app: &AppHandle, is_local: bool, host_name: Option<&str>) {
    {
        let state = app.state::<TrayState>();
        *state.host.lock().expect("tray mutex poisoned") = HostShown {
            local: is_local,
            name: host_name.map(str::to_string),
        };
    }
    relabel(app);
    emit_tray_state(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tray_speaks_the_app_language() {
        let remote = HostShown {
            local: false,
            name: Some("gcloud-devbox.tailac09a9.ts.net".into()),
        };
        assert_eq!(
            tray_labels(Locale::Zh, &HostShown::default()),
            TrayLabels {
                open: "打开 Cairn",
                host: "主机：本机".into(),
                change_host: "更换主机…",
                stay_awake: "保持唤醒",
                quit: "退出 Cairn",
            }
        );
        assert_eq!(tray_labels(Locale::Zh, &remote).host, "主机：gcloud-devbox.tailac09a9.ts.net");
        assert_eq!(
            tray_labels(Locale::En, &HostShown::default()),
            TrayLabels {
                open: "Open Cairn",
                host: "Host: This Computer".into(),
                change_host: "Change Host…",
                stay_awake: "Stay Awake",
                quit: "Quit Cairn",
            }
        );
        assert_eq!(tray_labels(Locale::En, &remote).host, "Host: gcloud-devbox.tailac09a9.ts.net");
    }

    #[test]
    fn tray_menu_item_spec_deserializes_all_kinds() {
        let raw = r#"[
            {"id":"open","label":"Open Cairn","kind":"item","enabled":true,"route":"/"},
            {"id":"sep1","kind":"separator"},
            {"id":"keep-awake","label":"Keep Awake","kind":"check","enabled":true,"checked":false}
        ]"#;
        let specs: Vec<TrayMenuItemSpec> = serde_json::from_str(raw).expect("valid specs");
        assert_eq!(specs.len(), 3);
        assert_eq!(specs[0].kind, TrayMenuItemKind::Item);
        assert_eq!(specs[0].route.as_deref(), Some("/"));
        assert_eq!(specs[1].kind, TrayMenuItemKind::Separator);
        assert_eq!(specs[1].label, None);
        assert_eq!(specs[2].kind, TrayMenuItemKind::Check);
        assert_eq!(specs[2].checked, Some(false));
    }

    #[test]
    fn tray_action_payload_serializes_camel_case() {
        let payload = TrayActionPayload {
            id: "session-1".to_string(),
            route: Some("/sessions/1".to_string()),
        };
        let json = serde_json::to_string(&payload).expect("serialize payload");
        assert_eq!(json, r#"{"id":"session-1","route":"/sessions/1"}"#);
    }

    #[test]
    fn retina_tray_icons_load_2x_assets_with_menubar_framing() {
        let idle = tray_icon_image(false).expect("idle retina tray icon");
        let awake = tray_icon_image(true).expect("awake retina tray icon");
        let (expected_side, offset) = if cfg!(target_os = "macos") {
            (44, 4)
        } else {
            (36, 0)
        };
        assert_eq!((idle.width(), idle.height()), (expected_side, expected_side));
        assert_eq!((awake.width(), awake.height()), (expected_side, expected_side));

        let alpha_at = |img: &Image<'_>, x: u32, y: u32| -> u8 {
            img.rgba()[((y * img.width() + x) * 4 + 3) as usize]
        };
        assert_eq!(alpha_at(&idle, 0, 0), 0);
        assert_eq!(alpha_at(&awake, 0, 0), 0);
        let non_zero_idle = idle.rgba().chunks_exact(4).filter(|px| px[3] > 0).count();
        assert!(non_zero_idle > 40, "expected Cairn strokes in idle icon");
        assert!(
            idle.rgba().chunks_exact(4).all(|px| px[0] == 0 && px[1] == 0 && px[2] == 0),
            "macOS template idle icon must stay monochrome black alpha mask"
        );
        assert!(
            awake.rgba().chunks_exact(4).all(|px| px[0] == 0 && px[1] == 0 && px[2] == 0),
            "macOS template awake icon must stay monochrome black alpha mask"
        );
        let anti_aliased_edges = idle
            .rgba()
            .chunks_exact(4)
            .filter(|px| px[3] > 0 && px[3] < 255)
            .count();
        assert!(anti_aliased_edges > 40, "expected smooth supersampled anti-aliased strokes");
        assert_eq!(alpha_at(&idle, offset + 30, offset + 28), 0);
        assert_eq!(alpha_at(&awake, offset + 30, offset + 28), 255);
    }

    #[test]
    fn runner_check_state_matches_live_runner_transitions() {
        assert_eq!(runner_check_state("on"), (true, true));
        assert_eq!(runner_check_state("starting"), (true, false));
        assert_eq!(runner_check_state("served"), (false, false));
        assert_eq!(runner_check_state("off"), (false, true));
        assert_eq!(runner_check_state("failed"), (false, true));
    }

    #[test]
    fn tray_bridge_state_serializes_camel_case() {
        let state = TrayBridgeState {
            runner: "on",
            keep_awake: "screen-on",
            lid_closed_available: false,
            accent: None,
        };
        let json = serde_json::to_string(&state).expect("serialize state");
        assert_eq!(
            json,
            r#"{"runner":"on","keepAwake":"screen-on","lidClosedAvailable":false,"accent":null}"#
        );
        let perms = include_str!("../permissions/cairn-commands.toml");
        assert!(perms.contains("\"get_tray_state\""));
        assert!(perms.contains("\"set_tray_menu\""));
        assert!(perms.contains("\"toggle_keep_awake\""));
        assert!(perms.contains("\"set_runner_enabled\""));
    }

    #[test]
    fn published_check_classification_covers_awake_variants_and_runner() {
        assert_eq!(
            classify_published_check("keep-awake"),
            PublishedCheckTarget::LegacyKeepAwake
        );
        assert_eq!(
            classify_published_check("keep-awake-screen-on"),
            PublishedCheckTarget::KeepAwakeMode(crate::awake::KeepAwakeMode::ScreenOn)
        );
        assert_eq!(
            classify_published_check("keep-awake-awake"),
            PublishedCheckTarget::KeepAwakeMode(crate::awake::KeepAwakeMode::ScreenOn)
        );
        assert_eq!(
            classify_published_check("keep-awake-system"),
            PublishedCheckTarget::KeepAwakeMode(crate::awake::KeepAwakeMode::System)
        );
        assert_eq!(
            classify_published_check("keep-awake-lid-closed"),
            PublishedCheckTarget::KeepAwakeMode(crate::awake::KeepAwakeMode::LidClosed)
        );
        assert_eq!(
            classify_published_check("runner"),
            PublishedCheckTarget::Runner
        );
        assert_eq!(
            classify_published_check("other-check"),
            PublishedCheckTarget::Other
        );
    }
}
