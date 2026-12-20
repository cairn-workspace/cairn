mod awake;
mod host;
mod host_switch;
mod icon_cache;
mod locale;
mod mdns;
mod menu;
mod notifications;
mod presence;
mod relaunch;
mod sidecar;
mod tray;
mod unlock;
mod updater;
mod window_frame;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

static MAIN_WINDOW_FULLSCREEN: AtomicBool = AtomicBool::new(false);

fn next_fullscreen_emission(last: &AtomicBool, current: bool) -> Option<bool> {
    let prev = last.swap(current, Ordering::Relaxed);
    if prev != current {
        Some(current)
    } else {
        None
    }
}

fn emit_main_fullscreen_if_changed(app_handle: &tauri::AppHandle) {
    let Some(win) = app_handle.get_webview_window("main") else {
        return;
    };
    if let Ok(fullscreen) = win.is_fullscreen() {
        if let Some(next) = next_fullscreen_emission(&MAIN_WINDOW_FULLSCREEN, fullscreen) {
            let _ = app_handle.emit("cairn:fullscreen", next);
        }
    }
}

#[tauri::command]
fn set_window_controls_visible(_app: tauri::AppHandle, _visible: bool) {}

/// Starts a native window drag from the current pointer position.
///
/// On macOS, WebKit dispatches `mousedown` across IPC after the original `NSEvent`
/// may already have been consumed or superseded, and `NSEvent::mouseLocation()` is in
/// screen coordinates while `performWindowDragWithEvent:` requires window-local coordinates
/// plus a non-zero system uptime timestamp. Converting via `convertPointFromScreen:` on
/// AppKit's main thread prevents the window from jumping off the cursor.
#[cfg(target_os = "macos")]
fn start_macos_window_drag(window: &tauri::WebviewWindow, mtm: objc2_foundation::MainThreadMarker) {
    use objc2_app_kit::{NSApp, NSEvent, NSEventModifierFlags, NSEventType, NSGraphicsContext, NSWindow};
    use objc2_foundation::NSProcessInfo;

    let Ok(handle) = window.ns_window() else {
        return;
    };
    let ns_window = unsafe { &*handle.cast::<NSWindow>() };
    let current = NSApp(mtm).currentEvent();
    let modifiers = current
        .as_ref()
        .map(|event| event.modifierFlags())
        .unwrap_or_else(NSEventModifierFlags::empty);
    let timestamp = current
        .as_ref()
        .map(|event| event.timestamp())
        .filter(|ts| *ts > 0.0)
        .unwrap_or_else(|| NSProcessInfo::processInfo().systemUptime());
    let location = ns_window.convertPointFromScreen(NSEvent::mouseLocation());
    let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
        NSEventType::LeftMouseDown,
        location,
        modifiers,
        timestamp,
        ns_window.windowNumber(),
        None::<&NSGraphicsContext>,
        0,
        1,
        1.0,
    );
    let Some(event) = event else {
        return;
    };
    ns_window.performWindowDragWithEvent(&event);
}

#[tauri::command]
fn cairn_start_window_drag(window: tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::MainThreadMarker;

        if let Some(mtm) = MainThreadMarker::new() {
            start_macos_window_drag(&window, mtm);
        } else {
            let main_window = window.clone();
            let _ = window.run_on_main_thread(move || {
                if let Some(mtm) = MainThreadMarker::new() {
                    start_macos_window_drag(&main_window, mtm);
                }
            });
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window.start_dragging();
    }
}

#[tauri::command]
fn send_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
    tag: Option<String>,
    href: Option<String>,
    delivery_id: Option<String>,
) -> Result<(), String> {
    notifications::send(
        &app,
        &title,
        &body,
        tag.as_deref(),
        href.as_deref(),
        delivery_id.as_deref(),
    )
}

#[tauri::command]
fn dismiss_notification(app: tauri::AppHandle, tag: String) {
    notifications::dismiss(&app, &tag);
}

#[tauri::command]
fn get_boot_error(app: tauri::AppHandle) -> Option<sidecar::BootErrorPayload> {
    sidecar::last_boot_error(&app)
}

#[tauri::command]
async fn retry_boot(app: tauri::AppHandle) -> Result<(), String> {
    host::boot_active(&app).await
}

#[cfg(target_os = "macos")]
const MAIN_WINDOW_INIT_SCRIPT: &str = concat!(
    "document.documentElement?.setAttribute(\"data-window-glass\",\"true\");document.addEventListener(\"DOMContentLoaded\",()=>document.documentElement?.setAttribute(\"data-window-glass\",\"true\"),{once:true});\n",
    include_str!("bridge.js"),
);
#[cfg(not(target_os = "macos"))]
const MAIN_WINDOW_INIT_SCRIPT: &str = include_str!("bridge.js");

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_window_glass_effects() -> tauri::utils::config::WindowEffectsConfig {
    tauri::window::EffectsBuilder::new()
        .effects([
            tauri::window::Effect::LiquidGlassRegular,
            tauri::window::Effect::Sidebar,
        ])
        .state(tauri::window::EffectState::FollowsWindowActiveState)
        .build()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const STARTUP_WINDOW_SIZE: (f64, f64) = (520.0, 272.0);
#[cfg(target_os = "macos")]
const STARTUP_LABEL: &str = "startup";

#[cfg(target_os = "macos")]
fn style_startup_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use objc2::{msg_send, runtime::AnyObject};
    use objc2_app_kit::{NSColor, NSWindow};

    let native = window.ns_window()?.cast::<NSWindow>();
    // Setup runs on AppKit's main thread and the Tauri window owns the native objects.
    unsafe {
        let native = &*native;
        if let Some(view) = native.contentView() {
            view.setWantsLayer(true);
            let layer: *mut AnyObject = msg_send![&*view, layer];
            if let Some(layer) = layer.as_ref() {
                let _: () = msg_send![layer, setCornerRadius: 18.0_f64];
                let _: () = msg_send![layer, setMasksToBounds: true];
                native.setOpaque(false);
                native.setBackgroundColor(Some(&NSColor::clearColor()));
                native.setHasShadow(true);
                native.invalidateShadow();
            }
        }
    }
    Ok(())
}

/// WebKit takes Backspace outside a text field as Back (Shift+Backspace as Forward), from the page and from any frame in
/// it. Safari turns that off with this WebKit preference and so does the app, whose Back and Forward are ⌘[ and ⌘].
/// The setter is WebKit SPI (WKPreferencesPrivate.h), so a WebKit without it leaves the key as it was.
#[cfg(target_os = "macos")]
fn keep_backspace_in_page(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| unsafe {
        use objc2::{msg_send, runtime::AnyObject, sel};
        let view = &*(webview.inner() as *const AnyObject);
        let configuration: *mut AnyObject = msg_send![view, configuration];
        let preferences: *mut AnyObject = msg_send![&*configuration, preferences];
        let preferences = &*preferences;
        let settable: bool = msg_send![preferences, respondsToSelector: sel!(_setBackspaceKeyNavigationEnabled:)];
        if settable {
            let _: () = msg_send![preferences, _setBackspaceKeyNavigationEnabled: false];
        }
    })
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct StartupHandoff(AtomicBool);

#[cfg(target_os = "macos")]
fn reveal_main(window: &tauri::WebviewWindow) {
    let Some(startup) = window.app_handle().get_webview_window(STARTUP_LABEL) else {
        return;
    };
    let bring_to_front = startup.is_focused().unwrap_or(false);
    if window.show().is_ok() {
        window.state::<StartupHandoff>().0.store(false, Ordering::Release);
        if bring_to_front {
            let _ = window.set_focus();
        }
        presence::set_main_window_state(window.app_handle(), true, bring_to_front);
        let _ = startup.hide();
        let _ = startup.destroy();
    }
}

#[tauri::command]
fn finish_startup(window: tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    if window.label() == "main"
        && window.state::<StartupHandoff>().0.load(Ordering::Acquire)
        && host_switch::current(window.app_handle()).is_none()
        && window.url().is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
    {
        reveal_main(&window);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
}

#[cfg(target_os = "macos")]
fn prepare_startup_handoff(window: &tauri::WebviewWindow) {
    window.state::<StartupHandoff>().0.store(true, Ordering::Release);
    let _ = window.eval(include_str!("startup-handoff.js"));
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        if sidecar::last_boot_error(window.app_handle()).is_none()
            && host_switch::current(window.app_handle()).is_none()
            && window.url().is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
        {
            reveal_main(&window);
        }
    });
}

pub fn run() {
    let window_state = tauri_plugin_window_state::Builder::default();
    #[cfg(target_os = "macos")]
    let window_state = window_state
        .with_denylist(&[STARTUP_LABEL])
        .with_state_flags(
            tauri_plugin_window_state::StateFlags::all()
                & !tauri_plugin_window_state::StateFlags::VISIBLE,
        );
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::focus_main_window(app);
        }))
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(window_state.build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init());

    if updater::updater_configured() {
        builder = builder.plugin(tauri_plugin_updater::Builder::default().build());
    }

    #[cfg(target_os = "macos")]
    let builder = builder.manage(StartupHandoff::default());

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
            mdns::host_discover_lan,
            locale::set_app_locale,
            locale::set_app_theme,
            locale::get_app_preferences,
            locale::get_boot_copy,
            awake::toggle_keep_awake,
            presence::get_presence_state,
            updater::get_update_state,
            updater::check_for_updates,
            updater::install_update,
            updater::report_ui_busy_state,
            send_notification,
            dismiss_notification,
            get_boot_error,
            retry_boot,
            finish_startup,
            set_window_controls_visible,
            cairn_start_window_drag,
            window_frame::cairn_window_control,
            window_frame::cairn_window_is_maximized,
            window_frame::cairn_window_snap_target,
            tray::get_tray_state,
            tray::set_tray_menu,
            sidecar::set_runner_enabled,
            unlock::macos_unlock_status,
            unlock::macos_unlock_save,
            unlock::macos_unlock_clear,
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
            .theme(locale::current_theme(app.handle()).window_theme())
            .decorations(window_frame::WINDOW_CHROME.decorations)
            .user_agent(window_frame::WINDOW_CHROME.user_agent)
            .initialization_script(MAIN_WINDOW_INIT_SCRIPT)
            // The window's page loads carry a host change through its last step (host_switch.rs).
            .on_page_load(|window, payload| {
                let finished = matches!(payload.event(), PageLoadEvent::Finished);
                if !finished {
                    window_frame::clear_snap_target(&window);
                }
                let scheme = payload.url().scheme();
                if !finished && (scheme == "http" || scheme == "https") {
                    let script = locale::seed_preferences_script(window.app_handle());
                    let _ = window.eval(&script);
                }
                if let Some(switched) = host_switch::page_loaded(window.app_handle(), payload.url(), finished) {
                    if switched {
                        host::finish_change(window.app_handle());
                    }
                    #[cfg(target_os = "macos")]
                    if let Some(main) = window.app_handle().get_webview_window("main") {
                        if window.app_handle().get_webview_window(STARTUP_LABEL).is_some() {
                            prepare_startup_handoff(&main);
                        }
                    }
                }
            });

            // The traffic lights centre on the web toolbar's corner line, 25pt from the window's top and left edge
            // (Rex, --corner-line). tao's inset keeps the close button 9pt above its 14pt-taller titlebar, so its
            // centre lands at y - 2: x 18 / y 27 puts it at (25, 25). Measured on the Mac mini (macOS 27.2) with
            // tao's inset replayed; the default Overlay position is (16, 16).
            #[cfg(target_os = "macos")]
            {
                win_builder = win_builder
                    .visible(false)
                    .focused(false)
                    .transparent(true)
                    .accept_first_mouse(true)
                    .effects(macos_window_glass_effects())
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(18.0, 27.0));
            }

            #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
            let main_window = win_builder.build()?;
            #[cfg(target_os = "macos")]
            keep_backspace_in_page(&main_window)?;

            #[cfg(target_os = "macos")]
            let startup = WebviewWindowBuilder::new(
                app,
                STARTUP_LABEL,
                WebviewUrl::App("index.html".into()),
            )
            .title("Cairn")
            .inner_size(STARTUP_WINDOW_SIZE.0, STARTUP_WINDOW_SIZE.1)
            .center()
            .decorations(false)
            .resizable(false)
            .visible(false)
            .on_page_load(|window, payload| {
                if matches!(payload.event(), PageLoadEvent::Finished) {
                    let _ = window.show();
                }
            })
            .initialization_script(concat!("document.documentElement?.setAttribute(\"data-startup-shell\", \"compact\"); window.__CAIRN_COMPACT_STARTUP__=true;\n", include_str!("bridge.js")))
            .build()?;

            #[cfg(target_os = "macos")]
            style_startup_window(&startup)?;
            #[cfg(target_os = "macos")]
            keep_backspace_in_page(&startup)?;

            menu::rebuild(app.handle());
            presence::start_listener(app.handle().clone());
            notifications::setup(app.handle());
            tray::setup_tray(app)?;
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
                presence::set_main_window_state(app_handle, false, false);
            }
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Resized(_),
                ..
            } if label == "main" => {
                emit_main_fullscreen_if_changed(app_handle);
            }
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Focused(focused),
                ..
            } if label == "main" => {
                presence::set_window_focused(app_handle, focused);
                if focused {
                    notifications::refresh_authorization_status(app_handle);
                    emit_main_fullscreen_if_changed(app_handle);
                }
            }
            #[cfg(target_os = "windows")]
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Resized(_),
                ..
            } if label == "main" => window_frame::report_maximized(app_handle),
            #[cfg(target_os = "macos")]
            RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => tray::focus_main_window(app_handle),
            RunEvent::Exit => {
                updater::install_pending_on_quit(app_handle);
                sidecar::shutdown_all(app_handle);
                awake::stop_awake(app_handle);
                #[cfg(target_os = "macos")]
                relaunch::on_exit(app_handle);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;
    use super::{STARTUP_WINDOW_SIZE, macos_window_glass_effects, next_fullscreen_emission};

    #[test]
    fn fullscreen_emission_deduplicates_consecutive_states() {
        let last = AtomicBool::new(false);
        assert_eq!(next_fullscreen_emission(&last, false), None);
        assert_eq!(next_fullscreen_emission(&last, true), Some(true));
        assert_eq!(next_fullscreen_emission(&last, true), None);
        assert_eq!(next_fullscreen_emission(&last, false), Some(false));
        assert_eq!(next_fullscreen_emission(&last, false), None);
    }

    #[test]
    fn startup_window_is_horizontal_landscape() {
        assert_eq!(STARTUP_WINDOW_SIZE, (520.0, 272.0));
        assert!(STARTUP_WINDOW_SIZE.0 > STARTUP_WINDOW_SIZE.1);
    }

    #[test]
    fn macos_window_glass_uses_liquid_glass_with_sidebar_fallback() {
        let config = macos_window_glass_effects();
        assert_eq!(
            config.effects,
            vec![
                tauri::window::Effect::LiquidGlassRegular,
                tauri::window::Effect::Sidebar,
            ]
        );
        assert_eq!(
            config.state,
            Some(tauri::window::EffectState::FollowsWindowActiveState)
        );
    }
}
