mod awake;
mod host;
mod host_switch;
mod locale;
mod menu;
mod presence;
mod sidecar;
mod tray;
mod updater;

use tauri::webview::PageLoadEvent;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_notification::NotificationExt;

const DESKTOP_USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CairnDesktop/mac";

#[tauri::command]
fn set_window_controls_visible(_app: tauri::AppHandle, _visible: bool) {}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn send_notification(app: tauri::AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(&title)
        .body(&body)
        .show()
        .map_err(|e| format!("Failed to show notification: {e}"))
}

#[tauri::command]
fn get_boot_error(app: tauri::AppHandle) -> Option<sidecar::BootErrorPayload> {
    sidecar::last_boot_error(&app)
}

#[tauri::command]
async fn retry_boot(app: tauri::AppHandle) -> Result<(), String> {
    host::boot_active(&app).await
}

pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::focus_main_window(app);
        }))
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init());

    if updater::updater_configured() {
        builder = builder.plugin(tauri_plugin_updater::Builder::default().build());
    }

    builder
        // The menu bar is built in setup, in the app language (menu.rs); the default English one never shows.
        .enable_macos_default_menu(false)
        .on_menu_event(|app, event| menu::on_menu_event(app, event.id().as_ref()))
        .manage(sidecar::SidecarState::default())
        .manage(host_switch::TransitionState::default())
        .manage(awake::AwakeState::default())
        .manage(presence::PresenceState::default())
        .manage(tray::TrayState::default())
        .manage(locale::LocaleState::default())
        .manage(locale::ThemeState::default())
        .manage(menu::MenuState::default())
        .manage(updater::UpdaterState::default())
        .invoke_handler(tauri::generate_handler![
            host::host_status,
            host::host_add_remote,
            host::host_remove_remote,
            host::host_save_device_token,
            host::host_pair_remote,
            host::host_get_device_token,
            host::host_clear_device_token,
            host::host_switch,
            host::host_set_resident,
            host::host_transition,
            locale::set_app_locale,
            locale::set_app_theme,
            locale::get_app_preferences,
            locale::get_boot_copy,
            awake::toggle_keep_awake,
            presence::get_presence_state,
            updater::get_update_state,
            updater::check_for_updates,
            updater::install_update,
            send_notification,
            get_boot_error,
            retry_boot,
            set_window_controls_visible,
            tray::set_tray_menu,
            quit_app,
        ])
        .setup(|app| {
            let mut win_builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("index.html".into()),
            )
            .title("Cairn")
            .inner_size(1280.0, 820.0)
            .min_inner_size(800.0, 600.0)
            .user_agent(DESKTOP_USER_AGENT)
            .initialization_script(include_str!("bridge.js"))
            // The window's page loads carry a host change through its last step (host_switch.rs).
            .on_page_load(|window, payload| {
                let finished = matches!(payload.event(), PageLoadEvent::Finished);
                let scheme = payload.url().scheme();
                if !finished && (scheme == "http" || scheme == "https") {
                    let script = locale::seed_preferences_script(window.app_handle());
                    let _ = window.eval(&script);
                }
                if host_switch::page_loaded(window.app_handle(), payload.url(), finished) {
                    host::finish_change(window.app_handle());
                }
            });

            // The traffic lights centre on the web toolbar's corner line, 25pt from the window's top and left edge
            // (Rex, --corner-line). tao's inset keeps the close button 9pt above its 14pt-taller titlebar, so its
            // centre lands at y - 2: x 18 / y 27 puts it at (25, 25). Measured on the Mac mini (macOS 27.2) with
            // tao's inset replayed; the default Overlay position is (16, 16).
            #[cfg(target_os = "macos")]
            {
                win_builder = win_builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(18.0, 27.0));
            }

            win_builder.build()?;

            menu::rebuild(app.handle());
            tray::setup_tray(app)?;
            presence::start_listener(app.handle().clone());
            updater::start_background_loop(app.handle().clone());

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = host::boot_active(&handle).await {
                    eprintln!("[cairn-tauri] opening the host: {err}");
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Cairn Tauri application")
        .run(|app_handle, event| match event {
            // ⌘W and the close button put the window away and the app keeps running (tray, local host), as the
            // Electron app did; ⌘Q and the tray's Quit end it, and the Dock icon brings the window back.
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } if label == "main" => {
                api.prevent_close();
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.hide();
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => tray::focus_main_window(app_handle),
            RunEvent::Exit => {
                sidecar::shutdown_all(app_handle);
                awake::stop_awake(app_handle);
            }
            _ => {}
        });
}
