//! The main window's frame per platform. macOS keeps its titlebar (traffic lights over the page) and the menu bar;
//! Windows has neither: the page draws minimize, maximize and close in its own top bar and calls the commands here.
//! Over the page's maximize button sits a small native child window that answers WM_NCHITTEST with HTMAXBUTTON, the
//! one answer that makes Windows 11 offer Snap Layouts; WebView2 covers the client area and answers every hit-test
//! itself, so no page markup can produce it (the technique tauri-plugin-frame and tauri-plugin-decorum use, MIT).

use serde::Deserialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellOs {
    Mac,
    Windows,
    Other,
}

impl ShellOs {
    pub const CURRENT: ShellOs = if cfg!(target_os = "macos") {
        ShellOs::Mac
    } else if cfg!(target_os = "windows") {
        ShellOs::Windows
    } else {
        ShellOs::Other
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowChrome {
    /// The OS titlebar and border. Off on Windows, where the page's top bar is the top of the window.
    pub decorations: bool,
    /// The app menu bar. Only macOS shows one; on Windows the page owns the keys the menu would carry.
    pub menu_bar: bool,
    /// The page reads the shell's platform from the suffix (apps/web/src/desktop-shell.ts).
    pub user_agent: &'static str,
}

const MAC_USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CairnDesktop/mac";
const WINDOWS_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) CairnDesktop/windows";

pub const fn window_chrome(os: ShellOs) -> WindowChrome {
    match os {
        ShellOs::Windows => WindowChrome {
            decorations: false,
            menu_bar: false,
            user_agent: WINDOWS_USER_AGENT,
        },
        ShellOs::Mac | ShellOs::Other => WindowChrome {
            decorations: true,
            menu_bar: true,
            user_agent: MAC_USER_AGENT,
        },
    }
}

pub const WINDOW_CHROME: WindowChrome = window_chrome(ShellOs::CURRENT);

/// The page's maximize button in CSS pixels from the top left of the window's client area.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct SnapTarget {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
/// The button's box in physical pixels: the page measures in CSS pixels, the native child window lives in device pixels.
pub fn physical_rect(target: SnapTarget, scale: f64) -> (i32, i32, i32, i32) {
    let left = (target.x * scale).round() as i32;
    let top = (target.y * scale).round() as i32;
    let right = ((target.x + target.width) * scale).round() as i32;
    let bottom = ((target.y + target.height) * scale).round() as i32;
    (left, top, (right - left).max(1), (bottom - top).max(1))
}

pub fn toggle_maximize(window: &tauri::WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

/// The page's minimize, maximize/restore and close buttons. Close is the window's close, which puts it away as ⌘W and
/// Alt+F4 do (lib.rs, CloseRequested).
#[tauri::command]
pub fn cairn_window_control(window: tauri::WebviewWindow, action: String) {
    match action.as_str() {
        "minimize" => {
            let _ = window.minimize();
        }
        "toggle-maximize" => toggle_maximize(&window),
        "close" => {
            let _ = window.close();
        }
        _ => {}
    }
}

#[tauri::command]
pub fn cairn_window_is_maximized(window: tauri::WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(false)
}

/// Puts the Snap Layouts target over the page's maximize button, or takes it away (`None`).
#[tauri::command]
pub fn cairn_window_snap_target(window: tauri::WebviewWindow, target: Option<SnapTarget>) {
    #[cfg(target_os = "windows")]
    snap::place(&window, target);
    #[cfg(not(target_os = "windows"))]
    let _ = (window, target);
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
static LAST_MAXIMIZED: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(2);

/// Tells the page when the window is maximized or restored, so its maximize button shows maximize or restore.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn report_maximized(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    use tauri::{Emitter, Manager};
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let maximized = window.is_maximized().unwrap_or(false);
    if LAST_MAXIMIZED.swap(maximized as u8, Ordering::AcqRel) != maximized as u8 {
        let _ = window.emit_to("main", "cairn:window-maximized", maximized);
    }
}

/// A page load takes the target away until the new page reports its button.
pub fn clear_snap_target(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    snap::place(window, None);
    #[cfg(not(target_os = "windows"))]
    let _ = window;
}

#[cfg(target_os = "windows")]
mod snap {
    use super::{physical_rect, toggle_maximize, SnapTarget};
    use std::sync::Mutex;
    use tauri::Emitter;
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::{GetStockObject, HBRUSH, NULL_BRUSH};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, RegisterClassExW, SetWindowPos, ShowWindow, HTMAXBUTTON, HWND_TOP,
        SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE, WINDOW_EX_STYLE, WM_NCHITTEST,
        WM_NCLBUTTONDOWN, WM_NCLBUTTONUP, WM_NCMOUSELEAVE, WM_NCMOUSEMOVE, WNDCLASSEXW, WS_CHILD, WS_CLIPSIBLINGS,
        WS_OVERLAPPED, WS_VISIBLE,
    };

    /// What the page hears: the native window owns the pointer over the button, so the page paints hover and press
    /// from these.
    const EVENT: &str = "cairn:snap-pointer";

    struct Overlay {
        hwnd: isize,
        window: tauri::WebviewWindow,
        hovering: bool,
        pressing: bool,
    }

    static OVERLAY: Mutex<Option<Overlay>> = Mutex::new(None);

    pub fn place(window: &tauri::WebviewWindow, target: Option<SnapTarget>) {
        let window = window.clone();
        let main = window.clone();
        let _ = main.run_on_main_thread(move || unsafe { place_on_main(&window, target) });
    }

    unsafe fn place_on_main(window: &tauri::WebviewWindow, target: Option<SnapTarget>) {
        let Some(hwnd) = ensure_overlay(window) else {
            return;
        };
        match target {
            Some(target) => {
                let scale = window.scale_factor().unwrap_or(1.0);
                let (x, y, width, height) = physical_rect(target, scale);
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOP),
                    x,
                    y,
                    width,
                    height,
                    SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
            None => {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
    }

    unsafe fn ensure_overlay(window: &tauri::WebviewWindow) -> Option<HWND> {
        let mut slot = OVERLAY.lock().ok()?;
        if let Some(overlay) = slot.as_ref() {
            return Some(HWND(overlay.hwnd as *mut _));
        }
        let parent = window.hwnd().ok()?;
        let instance = GetModuleHandleW(None).ok()?;
        let class = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(overlay_proc),
            hInstance: instance.into(),
            hbrBackground: HBRUSH(GetStockObject(NULL_BRUSH).0),
            lpszClassName: w!("CairnSnapTarget"),
            ..Default::default()
        };
        RegisterClassExW(&class);
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("CairnSnapTarget"),
            w!(""),
            // The style set the snap target needs (tauri-plugin-frame): it stays invisible by never painting.
            WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_OVERLAPPED,
            0,
            0,
            0,
            0,
            Some(parent),
            None,
            Some(instance.into()),
            None,
        )
        .ok()?;
        *slot = Some(Overlay {
            hwnd: hwnd.0 as isize,
            window: window.clone(),
            hovering: false,
            pressing: false,
        });
        Some(hwnd)
    }

    fn emit(window: &tauri::WebviewWindow, kind: &'static str) {
        let _ = window.emit_to("main", EVENT, kind);
    }

    unsafe extern "system" fn overlay_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_NCHITTEST => return LRESULT(HTMAXBUTTON as isize),
            WM_NCMOUSEMOVE => {
                let entered = with_overlay(|overlay| {
                    let first = !overlay.hovering;
                    overlay.hovering = true;
                    first.then(|| overlay.window.clone())
                });
                if let Some(Some(window)) = entered {
                    emit(&window, "enter");
                }
                let mut track = TRACKMOUSEEVENT {
                    cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE | TME_NONCLIENT,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                let _ = TrackMouseEvent(&mut track);
                return LRESULT(0);
            }
            WM_NCMOUSELEAVE => {
                if let Some(window) = with_overlay(|overlay| {
                    overlay.hovering = false;
                    overlay.pressing = false;
                    overlay.window.clone()
                }) {
                    emit(&window, "leave");
                }
                return LRESULT(0);
            }
            WM_NCLBUTTONDOWN => {
                if let Some(window) = with_overlay(|overlay| {
                    overlay.pressing = true;
                    overlay.window.clone()
                }) {
                    emit(&window, "down");
                }
                return LRESULT(0);
            }
            WM_NCLBUTTONUP => {
                if let Some((window, click)) = with_overlay(|overlay| {
                    let click = overlay.pressing;
                    overlay.pressing = false;
                    (overlay.window.clone(), click)
                }) {
                    emit(&window, "up");
                    if click {
                        toggle_maximize(&window);
                    }
                }
                return LRESULT(0);
            }
            _ => {}
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn with_overlay<T>(f: impl FnOnce(&mut Overlay) -> T) -> Option<T> {
        let mut slot = OVERLAY.lock().ok()?;
        slot.as_mut().map(f)
    }
}

#[cfg(test)]
mod tests {
    use super::{physical_rect, window_chrome, ShellOs, SnapTarget};

    #[test]
    fn windows_window_draws_its_own_frame_without_a_menu_bar() {
        let chrome = window_chrome(ShellOs::Windows);
        assert!(!chrome.decorations, "Windows keeps no OS titlebar or caption buttons");
        assert!(!chrome.menu_bar, "Windows shows no menu bar row");
        assert!(chrome.user_agent.contains("Windows NT"));
        assert!(chrome.user_agent.ends_with("CairnDesktop/windows"));
    }

    #[test]
    fn mac_window_keeps_its_titlebar_menu_bar_and_user_agent() {
        let chrome = window_chrome(ShellOs::Mac);
        assert!(chrome.decorations);
        assert!(chrome.menu_bar);
        assert_eq!(
            chrome.user_agent,
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CairnDesktop/mac"
        );
    }

    #[test]
    fn snap_target_covers_the_button_in_device_pixels() {
        let button = SnapTarget { x: 1352.0, y: 11.0, width: 28.0, height: 28.0 };
        assert_eq!(physical_rect(button, 1.0), (1352, 11, 28, 28));
        assert_eq!(physical_rect(button, 1.5), (2028, 17, 42, 42));
        assert_eq!(physical_rect(button, 1.25), (1690, 14, 35, 35));
    }
}
