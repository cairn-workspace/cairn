use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{App, AppHandle, Manager, Wry};
use url::Url;

const TRAY_ID: &str = "cairn-tray";

pub struct TrayHandles {
    pub host_label: MenuItem<Wry>,
    pub keep_awake: CheckMenuItem<Wry>,
}

#[derive(Default)]
pub struct TrayState(pub Mutex<Option<TrayHandles>>);

pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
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
        .on_menu_event(|app, event| match event.id.as_ref() {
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
            _ => {}
        })
        .build(app)?;

    let state = app.state::<TrayState>();
    *state.0.lock().expect("tray mutex poisoned") = Some(TrayHandles {
        host_label,
        keep_awake,
    });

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
    if let Some(handles) = guard.as_ref() {
        let _ = handles.keep_awake.set_checked(active);
    }
}

pub fn sync_host_mode(app: &AppHandle, is_local: bool, host_name: Option<&str>) {
    let state = app.state::<TrayState>();
    let guard = state.0.lock().expect("tray mutex poisoned");
    if let Some(handles) = guard.as_ref() {
        let label = if is_local {
            "Host: Local".to_string()
        } else {
            match host_name {
                Some(h) if !h.is_empty() => format!("Host: Remote ({h})"),
                _ => "Host: Remote".to_string(),
            }
        };
        let _ = handles.host_label.set_text(label);
    }
}
