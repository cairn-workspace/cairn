use std::collections::HashMap;
use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{App, AppHandle, Emitter, Manager, Wry};
use url::Url;

const TRAY_ID: &str = "cairn-tray";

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

pub struct TrayHandles {
    pub host_label: Option<MenuItem<Wry>>,
    pub keep_awake: Option<CheckMenuItem<Wry>>,
}

#[derive(Default)]
pub struct TrayStateInner {
    pub handles: Option<TrayHandles>,
    pub routes: HashMap<String, String>,
}

#[derive(Default)]
pub struct TrayState(pub Mutex<TrayStateInner>);

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "open" => focus_main_window(app),
        "switch_host" => {
            focus_main_window(app);
            if let (Some(win), Ok(url)) = (
                app.get_webview_window("main"),
                Url::parse("tauri://localhost/index.html#switch-host"),
            ) {
                let _ = win.navigate(url);
            }
        }
        "keep_awake" => {
            let next = !crate::awake::is_awake(app);
            if let Ok(active) = crate::awake::set_awake(app, next) {
                sync_awake_indicator(app, active);
            }
        }
        "check_updates" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::updater::check_for_updates(handle).await;
            });
        }
        "quit" => app.exit(0),
        other => {
            let route = {
                let state = app.state::<TrayState>();
                let guard = state.0.lock().expect("tray mutex poisoned");
                guard.routes.get(other).cloned()
            };
            let _ = app.emit(
                "cairn:tray-action",
                TrayActionPayload {
                    id: other.to_string(),
                    route: route.clone(),
                },
            );
            if let Some(route) = route.filter(|r| !r.is_empty()) {
                focus_main_window(app);
                let _ = app.emit("cairn:navigate", route);
            }
        }
    }
}

pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Cairn", true, None::<&str>)?;
    let host_label = MenuItem::with_id(app, "host_mode", "Host: Local", false, None::<&str>)?;
    let switch_host = MenuItem::with_id(app, "switch_host", "Switch Host…", true, None::<&str>)?;
    let keep_awake = CheckMenuItem::with_id(
        app,
        "keep_awake",
        "Keep Awake",
        true,
        false,
        None::<&str>,
    )?;
    let check_updates =
        MenuItem::with_id(app, "check_updates", "Check for Updates…", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Cairn", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open,
            &sep1,
            &host_label,
            &switch_host,
            &keep_awake,
            &check_updates,
            &sep2,
            &quit,
        ],
    )?;

    let icon = Image::from_bytes(include_bytes!("../icons/trayTemplate.png"))?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .icon_as_template(true)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| handle_menu_event(app, event.id.as_ref()))
        .build(app)?;

    let state = app.state::<TrayState>();
    let mut guard = state.0.lock().expect("tray mutex poisoned");
    guard.handles = Some(TrayHandles {
        host_label: Some(host_label),
        keep_awake: Some(keep_awake),
    });
    guard.routes.clear();

    Ok(())
}

#[tauri::command]
pub fn set_tray_menu(app: AppHandle, items: Vec<TrayMenuItemSpec>) -> Result<(), String> {
    let tray = app
        .tray_by_id(TRAY_ID)
        .ok_or_else(|| format!("Tray icon '{TRAY_ID}' not found"))?;

    let menu = Menu::new(&app).map_err(|e| format!("Failed to create tray menu: {e}"))?;
    let mut host_label: Option<MenuItem<Wry>> = None;
    let mut keep_awake: Option<CheckMenuItem<Wry>> = None;
    let mut routes: HashMap<String, String> = HashMap::new();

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
                let checked = if spec.id == "keep_awake" {
                    spec.checked.unwrap_or_else(|| crate::awake::is_awake(&app))
                } else {
                    spec.checked.unwrap_or(false)
                };
                let item =
                    CheckMenuItem::with_id(&app, &spec.id, label, enabled, checked, None::<&str>)
                        .map_err(|e| {
                            format!("Failed to create check menu item '{}': {e}", spec.id)
                        })?;
                if spec.id == "keep_awake" {
                    keep_awake = Some(item.clone());
                }
                if let Some(route) = spec.route.filter(|r| !r.is_empty()) {
                    routes.insert(spec.id, route);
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
                if spec.id == "host_mode" {
                    host_label = Some(item.clone());
                }
                if let Some(route) = spec.route.filter(|r| !r.is_empty()) {
                    routes.insert(spec.id, route);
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
    let mut guard = state.0.lock().expect("tray mutex poisoned");
    guard.handles = Some(TrayHandles {
        host_label,
        keep_awake,
    });
    guard.routes = routes;

    Ok(())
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
    let guard = state.0.lock().expect("tray mutex poisoned");
    if let Some(handles) = guard.handles.as_ref() {
        if let Some(keep_awake) = handles.keep_awake.as_ref() {
            let _ = keep_awake.set_checked(active);
        }
    }
}

pub fn sync_host_mode(app: &AppHandle, is_local: bool, host_name: Option<&str>) {
    let state = app.state::<TrayState>();
    let guard = state.0.lock().expect("tray mutex poisoned");
    if let Some(handles) = guard.handles.as_ref() {
        if let Some(host_label) = handles.host_label.as_ref() {
            let label = if is_local {
                "Host: Local".to_string()
            } else {
                match host_name {
                    Some(h) if !h.is_empty() => format!("Host: Remote ({h})"),
                    _ => "Host: Remote".to_string(),
                }
            };
            let _ = host_label.set_text(label);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_menu_item_spec_deserializes_all_kinds() {
        let raw = r#"[
            {"id":"open","label":"Open Cairn","kind":"item","enabled":true,"route":"/"},
            {"id":"sep1","kind":"separator"},
            {"id":"keep_awake","label":"Keep Awake","kind":"check","enabled":true,"checked":false}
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
