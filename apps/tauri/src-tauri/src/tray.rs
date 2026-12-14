use crate::locale::{self, Locale};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{App, AppHandle, Emitter, Manager, Wry};

const TRAY_ID: &str = "cairn-tray";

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

/// The items of a page-published menu the shell keeps current, and where each published item leads.
#[derive(Default)]
struct Published {
    host: Option<MenuItem<Wry>>,
    keep_awake: Option<CheckMenuItem<Wry>>,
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

    let icon = Image::from_bytes(include_bytes!("../icons/trayTemplate.png"))?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .icon_as_template(true)
        .menu(&menu)
        .show_menu_on_left_click(true)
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
                let enabled = spec.enabled.unwrap_or(true);
                let checked = if spec.id == "keep-awake" {
                    spec.checked.unwrap_or_else(|| crate::awake::is_awake(&app))
                } else {
                    spec.checked.unwrap_or(false)
                };
                let item =
                    CheckMenuItem::with_id(&app, &spec.id, label, enabled, checked, None::<&str>)
                        .map_err(|e| {
                            format!("Failed to create check menu item '{}': {e}", spec.id)
                        })?;
                if spec.id == "keep-awake" {
                    published.keep_awake = Some(item.clone());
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

pub fn sync_awake_indicator(app: &AppHandle, active: bool) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let bytes: &[u8] = if active {
            include_bytes!("../icons/trayAwakeTemplate.png")
        } else {
            include_bytes!("../icons/trayTemplate.png")
        };
        if let Ok(icon) = Image::from_bytes(bytes) {
            let _ = tray.set_icon(Some(icon));
        }
    }
    let state = app.state::<TrayState>();
    if let Some(item) = &state.published.lock().expect("tray mutex poisoned").keep_awake {
        let _ = item.set_checked(active);
    }
    let guard = state.handles.lock().expect("tray mutex poisoned");
    if let Some(handles) = guard.as_ref() {
        let _ = handles.keep_awake.set_checked(active);
    }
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
}
