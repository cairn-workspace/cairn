use crate::locale::{self, Copy, Locale};
use std::sync::Mutex;
use tauri::menu::{AboutMetadata, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Wry};

/// Items the page runs: the shell sends `cairn:menu` with the id, and the page runs the command whose `menu` names it
/// in apps/web/src/keymap/bindings.ts, the same handler its key has there. Everything else runs here.
const PAGE_COMMANDS: [&str; 6] = ["settings", "new-task", "search", "back", "forward", "change-host"];

/// The macOS items AppKit runs itself (first responder selectors), labelled in the app language.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Native {
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
    CloseWindow,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    PasteAndMatchStyle,
    Delete,
    SelectAll,
    Fullscreen,
    Minimize,
    WindowZoom,
    BringAllToFront,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    /// Runs `id` through `on_menu_event`.
    Item {
        id: &'static str,
        label: String,
        accelerator: Option<&'static str>,
        enabled: bool,
    },
    Native(Native, &'static str),
    Separator,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Section {
    pub title: &'static str,
    pub entries: Vec<Entry>,
}

fn item(id: &'static str, label: &str, accelerator: Option<&'static str>) -> Entry {
    Entry::Item {
        id,
        label: label.to_string(),
        accelerator,
        enabled: true,
    }
}

/// What a Check for Updates item says. It exists only in builds that carry an update feed; elsewhere it would be a
/// control that does nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum UpdateStatus {
    #[default]
    Idle,
    Checking,
    Current(String),
    Available(String),
    Downloading(String, u8),
    Ready(String),
    Installing(String),
}

pub fn update_entry(locale: Locale, status: &UpdateStatus) -> Entry {
    let copy = locale::copy(locale);
    let zh = locale == Locale::Zh;
    let (label, enabled) = match status {
        UpdateStatus::Idle => (copy.check_updates.to_string(), true),
        UpdateStatus::Checking => (copy.checking_updates.to_string(), false),
        UpdateStatus::Current(v) if zh => (format!("已是最新版本 {v}"), true),
        UpdateStatus::Current(v) => (format!("Up to Date ({v})"), true),
        UpdateStatus::Available(v) if zh => (format!("下载更新 {v}…"), true),
        UpdateStatus::Available(v) => (format!("Download Update {v}…"), true),
        UpdateStatus::Downloading(v, pct) if zh => (format!("正在下载更新 {v} ({pct}%)…"), false),
        UpdateStatus::Downloading(v, pct) => (format!("Downloading Update {v} ({pct}%)…"), false),
        UpdateStatus::Ready(v) if zh => (format!("重启并更新 {v}"), true),
        UpdateStatus::Ready(v) => (format!("Restart to Update {v}"), true),
        UpdateStatus::Installing(v) if zh => (format!("正在安装更新 {v}…"), false),
        UpdateStatus::Installing(v) => (format!("Installing Update {v}…"), false),
    };
    Entry::Item {
        id: "check-updates",
        label,
        accelerator: None,
        enabled,
    }
}

/// The menu bar: what the Electron app's menu carries (apps/desktop/src/app-menu.ts). 更换主机… opens the page's one
/// 更换主机 dialog, as the tray does; no menu lists hosts to switch to.
pub fn app_menu(locale: Locale, updates: Option<&UpdateStatus>) -> Vec<Section> {
    app_menu_for(locale, updates, cfg!(debug_assertions))
}

pub fn app_menu_for(
    locale: Locale,
    updates: Option<&UpdateStatus>,
    include_devtools: bool,
) -> Vec<Section> {
    let c: &Copy = locale::copy(locale);
    let mut app = vec![Entry::Native(Native::About, c.about)];
    if let Some(status) = updates {
        app.push(update_entry(locale, status));
    }
    app.extend([
        Entry::Separator,
        item("change-host", c.change_host, None),
        Entry::Separator,
        item("settings", c.settings, Some("CmdOrCtrl+,")),
        Entry::Separator,
        Entry::Native(Native::Services, c.services),
        Entry::Separator,
        Entry::Native(Native::Hide, c.hide),
        Entry::Native(Native::HideOthers, c.hide_others),
        Entry::Native(Native::ShowAll, c.show_all),
        Entry::Separator,
        item("quit", c.quit, Some("CmdOrCtrl+Q")),
    ]);
    let mut view_entries = vec![
        item("reload", c.reload, Some("CmdOrCtrl+R")),
        item("force-reload", c.force_reload, Some("CmdOrCtrl+Shift+R")),
    ];
    if include_devtools {
        view_entries.push(item("devtools", c.toggle_dev_tools, Some("Alt+CmdOrCtrl+I")));
    }
    view_entries.extend([
        Entry::Separator,
        item("actual-size", c.actual_size, Some("CmdOrCtrl+0")),
        item("zoom-in", c.zoom_in, Some("CmdOrCtrl+=")),
        item("zoom-out", c.zoom_out, Some("CmdOrCtrl+-")),
        Entry::Separator,
        Entry::Native(Native::Fullscreen, c.enter_full_screen),
    ]);
    vec![
        Section {
            title: c.app_name,
            entries: app,
        },
        Section {
            title: c.file,
            entries: vec![
                item("new-task", c.new_task, Some("CmdOrCtrl+N")),
                Entry::Separator,
                Entry::Native(Native::CloseWindow, c.close),
            ],
        },
        Section {
            title: c.edit,
            entries: vec![
                Entry::Native(Native::Undo, c.undo),
                Entry::Native(Native::Redo, c.redo),
                Entry::Separator,
                Entry::Native(Native::Cut, c.cut),
                Entry::Native(Native::Copy, c.copy),
                Entry::Native(Native::Paste, c.paste),
                Entry::Native(Native::PasteAndMatchStyle, c.paste_and_match_style),
                Entry::Native(Native::Delete, c.delete),
                Entry::Native(Native::SelectAll, c.select_all),
                Entry::Separator,
                item("search", c.find, Some("CmdOrCtrl+F")),
            ],
        },
        Section {
            title: c.view,
            entries: view_entries,
        },
        Section {
            title: c.history,
            entries: vec![
                item("back", c.back, Some("CmdOrCtrl+[")),
                item("forward", c.forward, Some("CmdOrCtrl+]")),
            ],
        },
        Section {
            title: c.window,
            entries: vec![
                Entry::Native(Native::Minimize, c.minimize),
                Entry::Native(Native::WindowZoom, c.window_zoom),
                Entry::Separator,
                Entry::Native(Native::BringAllToFront, c.bring_all_to_front),
            ],
        },
    ]
}

// Whole-page zoom, as Safari and Chrome step it.
const ZOOM_STEPS: [f64; 13] = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];

/// The zoom one step in (`step` > 0) or out (< 0) from `current`; 0 is Actual Size.
pub fn next_zoom(current: f64, step: i8) -> f64 {
    const EPS: f64 = 0.001;
    match step.signum() {
        0 => 1.0,
        1 => ZOOM_STEPS
            .iter()
            .copied()
            .find(|z| *z > current + EPS)
            .unwrap_or(ZOOM_STEPS[ZOOM_STEPS.len() - 1]),
        _ => ZOOM_STEPS
            .iter()
            .rev()
            .copied()
            .find(|z| *z < current - EPS)
            .unwrap_or(ZOOM_STEPS[0]),
    }
}

pub struct MenuState {
    zoom: Mutex<f64>,
    pub updates: Mutex<UpdateStatus>,
}

impl Default for MenuState {
    fn default() -> Self {
        Self {
            zoom: Mutex::new(1.0),
            updates: Mutex::new(UpdateStatus::Idle),
        }
    }
}

fn native_item(app: &AppHandle, kind: Native, label: &str) -> tauri::Result<PredefinedMenuItem<Wry>> {
    let text = Some(label);
    match kind {
        Native::About => {
            let info = app.package_info();
            PredefinedMenuItem::about(
                app,
                text,
                Some(AboutMetadata {
                    name: Some(info.name.clone()),
                    version: Some(info.version.to_string()),
                    ..Default::default()
                }),
            )
        }
        Native::Services => PredefinedMenuItem::services(app, text),
        Native::Hide => PredefinedMenuItem::hide(app, text),
        Native::HideOthers => PredefinedMenuItem::hide_others(app, text),
        Native::ShowAll => PredefinedMenuItem::show_all(app, text),
        Native::CloseWindow => PredefinedMenuItem::close_window(app, text),
        Native::Undo => PredefinedMenuItem::undo(app, text),
        Native::Redo => PredefinedMenuItem::redo(app, text),
        Native::Cut => PredefinedMenuItem::cut(app, text),
        Native::Copy => PredefinedMenuItem::copy(app, text),
        Native::Paste => PredefinedMenuItem::paste(app, text),
        Native::PasteAndMatchStyle => PredefinedMenuItem::paste_and_match_style(app, text),
        Native::Delete => PredefinedMenuItem::delete(app, text),
        Native::SelectAll => PredefinedMenuItem::select_all(app, text),
        Native::Fullscreen => PredefinedMenuItem::fullscreen(app, text),
        Native::Minimize => PredefinedMenuItem::minimize(app, text),
        Native::WindowZoom => PredefinedMenuItem::maximize(app, text),
        Native::BringAllToFront => PredefinedMenuItem::bring_all_to_front(app, text),
    }
}

pub fn build_item(app: &AppHandle, entry: &Entry) -> tauri::Result<Box<dyn IsMenuItem<Wry>>> {
    Ok(match entry {
        Entry::Item {
            id,
            label,
            accelerator,
            enabled,
        } => Box::new(MenuItem::with_id(app, *id, label, *enabled, *accelerator)?),
        Entry::Native(kind, label) => Box::new(native_item(app, *kind, label)?),
        Entry::Separator => Box::new(PredefinedMenuItem::separator(app)?),
    })
}

fn update_status(app: &AppHandle) -> Option<UpdateStatus> {
    if !crate::updater::updater_configured() {
        return None;
    }
    let state = app.state::<MenuState>();
    let status = state.updates.lock().expect("menu mutex poisoned").clone();
    Some(status)
}

/// Builds the menu bar in the current app language and puts it up; the page's language change calls it again. A
/// window without a menu bar (Windows) skips it and the page keeps the keys the menu would carry.
pub fn rebuild(app: &AppHandle) {
    if !crate::window_frame::WINDOW_CHROME.menu_bar {
        return;
    }
    if let Err(err) = try_rebuild(app) {
        eprintln!("[cairn-tauri] menu build error: {err}");
    }
}

fn try_rebuild(app: &AppHandle) -> tauri::Result<()> {
    let sections = app_menu(locale::current(app), update_status(app).as_ref());
    let menu = Menu::new(app)?;
    let mut window_menu = None;
    for (index, section) in sections.iter().enumerate() {
        let submenu = Submenu::new(app, section.title, true)?;
        for entry in &section.entries {
            submenu.append(build_item(app, entry)?.as_ref())?;
        }
        menu.append(&submenu)?;
        if index == sections.len() - 1 {
            window_menu = Some(submenu);
        }
    }
    app.set_menu(menu)?;
    // AppKit lists the open windows under the last menu, as every Mac app's Window menu does.
    #[cfg(target_os = "macos")]
    if let Some(submenu) = window_menu {
        submenu.set_as_windows_menu_for_nsapp()?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window_menu;
    Ok(())
}

fn set_zoom(app: &AppHandle, step: i8) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let state = app.state::<MenuState>();
    let mut zoom = state.zoom.lock().expect("menu mutex poisoned");
    let next = next_zoom(*zoom, step);
    if win.set_zoom(next).is_ok() {
        *zoom = next;
    }
}

#[cfg(target_os = "macos")]
fn reload_from_origin(win: &tauri::WebviewWindow) {
    let _ = win.with_webview(|webview| unsafe {
        let view = &*(webview.inner() as *const objc2::runtime::AnyObject);
        let _: *mut objc2::runtime::AnyObject = objc2::msg_send![view, reloadFromOrigin];
    });
}

#[cfg(not(target_os = "macos"))]
fn reload_from_origin(win: &tauri::WebviewWindow) {
    let _ = win.reload();
}

pub fn sync_update_status(app: &AppHandle, status: UpdateStatus) {
    set_update_status(app, status);
}

fn set_update_status(app: &AppHandle, status: UpdateStatus) {
    *app.state::<MenuState>()
        .updates
        .lock()
        .expect("menu mutex poisoned") = status;
    rebuild(app);
    crate::tray::relabel(app);
}

fn run_update_item(app: &AppHandle) {
    let current = update_status(app).unwrap_or_default();
    let handle = app.clone();
    match current {
        UpdateStatus::Checking | UpdateStatus::Downloading(_, _) | UpdateStatus::Installing(_) => {}
        UpdateStatus::Ready(version) | UpdateStatus::Available(version) => {
            set_update_status(app, UpdateStatus::Installing(version.clone()));
            tauri::async_runtime::spawn(async move {
                let installed = crate::updater::install_update(handle.clone()).await;
                if !matches!(installed, Ok(ref result) if result.ok) {
                    set_update_status(&handle, UpdateStatus::Ready(version));
                }
            });
        }
        UpdateStatus::Idle | UpdateStatus::Current(_) => {
            set_update_status(app, UpdateStatus::Checking);
            tauri::async_runtime::spawn(async move {
                let _ = crate::updater::check_for_updates(handle).await;
            });
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrayControlAction {
    ToggleKeepAwake,
    SetKeepAwakeMode(crate::awake::KeepAwakeMode),
    ToggleRunner,
}

pub(crate) fn tray_control_action(id: &str) -> Option<TrayControlAction> {
    if id == "keep-awake" {
        return Some(TrayControlAction::ToggleKeepAwake);
    }
    if id == "runner" {
        return Some(TrayControlAction::ToggleRunner);
    }
    crate::awake::KeepAwakeMode::from_item_id(id).map(TrayControlAction::SetKeepAwakeMode)
}

/// Every menu item the shell owns, from the menu bar and the tray alike, lands here.
pub fn on_menu_event(app: &AppHandle, id: &str) {
    if PAGE_COMMANDS.contains(&id) {
        crate::tray::focus_main_window(app);
        let _ = app.emit_to("main", "cairn:menu", id);
        return;
    }
    let win = app.get_webview_window("main");
    match id {
        "open" => crate::tray::focus_main_window(app),
        "reload" => {
            if let Some(win) = win {
                let _ = win.reload();
            }
        }
        "force-reload" => {
            if let Some(win) = win {
                reload_from_origin(&win);
            }
        }
        "devtools" => {
            #[cfg(debug_assertions)]
            if let Some(win) = win {
                if win.is_devtools_open() {
                    win.close_devtools();
                } else {
                    win.open_devtools();
                }
            }
        }
        "zoom-in" => set_zoom(app, 1),
        "zoom-out" => set_zoom(app, -1),
        "actual-size" => set_zoom(app, 0),
        "check-updates" => run_update_item(app),
        "quit" => app.exit(0),
        other => match tray_control_action(other) {
            Some(TrayControlAction::ToggleKeepAwake) => {
                let next = !crate::awake::is_awake(app);
                let target = if next {
                    crate::awake::KeepAwakeMode::ScreenOn
                } else {
                    crate::awake::KeepAwakeMode::System
                };
                let applied = crate::awake::set_awake_mode(app, target)
                    .unwrap_or_else(|_| crate::awake::current_mode(app));
                crate::tray::sync_awake_mode(app, applied);
            }
            Some(TrayControlAction::SetKeepAwakeMode(target)) => {
                let applied = crate::awake::set_awake_mode(app, target)
                    .unwrap_or_else(|_| crate::awake::current_mode(app));
                crate::tray::sync_awake_mode(app, applied);
            }
            Some(TrayControlAction::ToggleRunner) => {
                crate::sidecar::toggle_runner_from_menu(app);
            }
            None => crate::tray::on_published_item(app, other),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(section: &Section) -> Vec<String> {
        section
            .entries
            .iter()
            .filter_map(|entry| match entry {
                Entry::Item { label, .. } => Some(label.clone()),
                Entry::Native(_, label) => Some(label.to_string()),
                Entry::Separator => None,
            })
            .collect()
    }

    fn accelerator_of(menu: &[Section], id: &str) -> Option<&'static str> {
        menu.iter()
            .flat_map(|section| section.entries.iter())
            .find_map(|entry| match entry {
                Entry::Item {
                    id: item_id,
                    accelerator,
                    ..
                } if *item_id == id => Some(*accelerator),
                _ => None,
            })
            .unwrap_or_else(|| panic!("the menu has no item {id}"))
    }

    #[test]
    fn the_chinese_menu_bar_carries_every_electron_menu_in_chinese() {
        let menu = app_menu(Locale::Zh, None);
        let titles: Vec<_> = menu.iter().map(|section| section.title).collect();
        assert_eq!(titles, ["Cairn", "文件", "编辑", "视图", "历史记录", "窗口"]);
        assert_eq!(
            labels(&menu[0]),
            ["关于 Cairn", "更换主机…", "设置…", "服务", "隐藏 Cairn", "隐藏其他", "全部显示", "退出 Cairn"]
        );
        assert_eq!(labels(&menu[1]), ["新建任务", "关闭"]);
        assert_eq!(
            labels(&menu[2]),
            ["撤销", "重做", "剪切", "拷贝", "粘贴", "粘贴并匹配样式", "删除", "全选", "查找…"]
        );
        assert_eq!(
            labels(&menu[3]),
            ["重新加载", "强制重新加载", "切换开发者工具", "实际大小", "放大", "缩小", "进入全屏幕"]
        );
        assert_eq!(labels(&menu[4]), ["后退", "前进"]);
        assert_eq!(labels(&menu[5]), ["最小化", "缩放", "前置全部窗口"]);
        let rendered = menu.iter().flat_map(labels).collect::<Vec<_>>().join("|");
        for english in ["Settings", "Window", "Undo", "Reload", "Zoom In", "Back", "Quit"] {
            assert!(!rendered.contains(english), "the Chinese menu still says {english}");
        }
    }

    #[test]
    fn the_english_menu_bar_says_the_same_in_english() {
        let menu = app_menu(Locale::En, None);
        let titles: Vec<_> = menu.iter().map(|section| section.title).collect();
        assert_eq!(titles, ["Cairn", "File", "Edit", "View", "History", "Window"]);
        assert_eq!(
            labels(&menu[0]),
            [
                "About Cairn",
                "Change Host…",
                "Settings…",
                "Services",
                "Hide Cairn",
                "Hide Others",
                "Show All",
                "Quit Cairn"
            ]
        );
        assert_eq!(labels(&menu[1]), ["New Task", "Close"]);
        assert_eq!(labels(&menu[3])[..3], ["Reload", "Force Reload", "Toggle Developer Tools"]);
        assert_eq!(labels(&menu[4]), ["Back", "Forward"]);
        assert_eq!(labels(&menu[5]), ["Minimize", "Zoom", "Bring All to Front"]);
        let rendered = menu.iter().flat_map(labels).collect::<String>();
        assert!(!rendered.chars().any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)));
    }

    #[test]
    fn whole_page_zoom_runs_on_the_keys_every_mac_browser_uses() {
        let menu = app_menu(Locale::Zh, None);
        assert_eq!(accelerator_of(&menu, "zoom-in"), Some("CmdOrCtrl+="));
        assert_eq!(accelerator_of(&menu, "zoom-out"), Some("CmdOrCtrl+-"));
        assert_eq!(accelerator_of(&menu, "actual-size"), Some("CmdOrCtrl+0"));
        assert_eq!(next_zoom(1.0, 1), 1.1);
        assert_eq!(next_zoom(1.1, 1), 1.25);
        assert_eq!(next_zoom(1.0, -1), 0.9);
        assert_eq!(next_zoom(0.9, -1), 0.8);
        assert_eq!(next_zoom(1.75, 0), 1.0);
        assert_eq!(next_zoom(3.0, 1), 3.0, "zoom in stops at 300%");
        assert_eq!(next_zoom(0.5, -1), 0.5, "zoom out stops at 50%");
        let mut zoom = 1.0;
        for _ in 0..3 {
            zoom = next_zoom(zoom, 1);
        }
        for _ in 0..3 {
            zoom = next_zoom(zoom, -1);
        }
        assert_eq!(zoom, 1.0, "three steps in and three out land on Actual Size");
    }

    // The page runs these items with the handler its key has, so each must be a command in the key table, and the
    // menu must carry the key that table shows next to it (Settings tooltip, the shortcuts list).
    // The page leaves a binding's key to the menu bar when the binding names it (`menu`), so the menu bar must carry
    // that key: a page command on the item that sends it, `shell` (reload) on the item the shell runs itself.
    #[test]
    fn every_page_item_is_a_keymap_command_on_the_same_key() {
        const BINDINGS: &str = include_str!("../../../web/src/keymap/bindings.ts");
        let menu = app_menu(Locale::En, None);
        let key_of = |menu_value: &str| {
            let line = BINDINGS
                .lines()
                .find(|line| line.contains(&format!("menu: '{menu_value}'")))
                .unwrap_or_else(|| panic!("no keymap command has menu: '{menu_value}'"));
            line.split("keys: [")
                .nth(1)
                .and_then(|rest| rest.strip_prefix('\''))
                .and_then(|rest| rest.split('\'').next())
                .map(|key| key.replace("Mod+", "CmdOrCtrl+"))
        };
        for command in PAGE_COMMANDS {
            assert_eq!(accelerator_of(&menu, command).map(str::to_string), key_of(command), "{command}");
        }
        assert_eq!(accelerator_of(&menu, "reload").map(str::to_string), key_of("shell"), "reload");
    }

    #[test]
    fn a_check_for_updates_item_says_what_the_check_found() {
        assert_eq!(app_menu(Locale::Zh, None)[0].entries.len(), 13, "no update feed, no update item");
        let zh = |status| match update_entry(Locale::Zh, &status) {
            Entry::Item { label, enabled, .. } => (label, enabled),
            _ => unreachable!(),
        };
        assert_eq!(zh(UpdateStatus::Idle), ("检查更新…".to_string(), true));
        assert_eq!(zh(UpdateStatus::Checking), ("正在检查更新…".to_string(), false));
        assert_eq!(zh(UpdateStatus::Current("0.2.0".into())), ("已是最新版本 0.2.0".to_string(), true));
        assert_eq!(zh(UpdateStatus::Available("0.3.0".into())), ("下载更新 0.3.0…".to_string(), true));
        assert_eq!(zh(UpdateStatus::Downloading("0.3.0".into(), 42)), ("正在下载更新 0.3.0 (42%)…".to_string(), false));
        assert_eq!(zh(UpdateStatus::Ready("0.3.0".into())), ("重启并更新 0.3.0".to_string(), true));
        assert_eq!(
            zh(UpdateStatus::Installing("0.3.0".into())),
            ("正在安装更新 0.3.0…".to_string(), false)
        );
        let with_feed = app_menu(Locale::En, Some(&UpdateStatus::Idle));
        assert_eq!(labels(&with_feed[0])[..2], ["About Cairn", "Check for Updates…"]);
    }

    #[test]
    fn quit_uses_custom_menu_item_instead_of_native_appkit_quit() {
        for locale in [Locale::Zh, Locale::En] {
            let menu = app_menu(locale, None);
            assert_eq!(accelerator_of(&menu, "quit"), Some("CmdOrCtrl+Q"));
            let quit = menu[0]
                .entries
                .iter()
                .find(|entry| matches!(entry, Entry::Item { id, .. } if *id == "quit"));
            assert!(quit.is_some(), "expected custom 'quit' item in app menu");
        }
    }

    #[test]
    fn release_menu_omits_devtools_in_view_section() {
        for (locale, forbidden) in [
            (Locale::Zh, "切换开发者工具"),
            (Locale::En, "Toggle Developer Tools"),
        ] {
            let release_menu = app_menu_for(locale, None, false);
            let view = &release_menu[3];
            assert!(
                !labels(view).iter().any(|l| l == forbidden),
                "release view menu must not expose {forbidden}"
            );
            assert!(!view
                .entries
                .iter()
                .any(|entry| matches!(entry, Entry::Item { id, .. } if *id == "devtools")));
        }
    }

    #[test]
    fn published_tray_control_actions_route_keep_awake_and_runner() {
        assert_eq!(tray_control_action("keep-awake"), Some(TrayControlAction::ToggleKeepAwake));
        assert_eq!(
            tray_control_action("keep-awake-screen-on"),
            Some(TrayControlAction::SetKeepAwakeMode(crate::awake::KeepAwakeMode::ScreenOn))
        );
        assert_eq!(
            tray_control_action("keep-awake-awake"),
            Some(TrayControlAction::SetKeepAwakeMode(crate::awake::KeepAwakeMode::ScreenOn))
        );
        assert_eq!(
            tray_control_action("keep-awake-system"),
            Some(TrayControlAction::SetKeepAwakeMode(crate::awake::KeepAwakeMode::System))
        );
        assert_eq!(
            tray_control_action("keep-awake-lid-closed"),
            Some(TrayControlAction::SetKeepAwakeMode(crate::awake::KeepAwakeMode::LidClosed))
        );
        assert_eq!(tray_control_action("runner"), Some(TrayControlAction::ToggleRunner));
        assert_eq!(tray_control_action("coordinator"), None);
        assert_eq!(tray_control_action("waiting/q1"), None);
    }
}
