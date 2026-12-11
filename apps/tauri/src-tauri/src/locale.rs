use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;

const STORE_FILE: &str = "cairn-shell.json";
const LOCALE_KEY: &str = "locale";

/// The app language the menu bar and the tray speak: the one the page runs in (Settings → 语言), never the system's
/// alone. The page reports it on load and on every change; the last one reported is kept for the next launch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locale {
    Zh,
    En,
}

impl Locale {
    pub fn parse(raw: &str) -> Option<Locale> {
        match raw {
            "zh" => Some(Locale::Zh),
            "en" => Some(Locale::En),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Locale::Zh => "zh",
            Locale::En => "en",
        }
    }

    /// Before the page has ever reported a language: the system's first preferred language, as the page itself
    /// picks one (`readStoredLocale` in apps/web/src/i18n/locale.ts).
    pub fn from_system(preferred: Option<&str>) -> Locale {
        match preferred {
            Some(lang) if lang.to_lowercase().starts_with("zh") => Locale::Zh,
            _ => Locale::En,
        }
    }
}

#[derive(Default)]
pub struct LocaleState(pub Mutex<Option<Locale>>);

pub fn current(app: &AppHandle) -> Locale {
    let state = app.state::<LocaleState>();
    let mut guard = state.0.lock().expect("locale mutex poisoned");
    if let Some(locale) = *guard {
        return locale;
    }
    let stored = app
        .store(STORE_FILE)
        .ok()
        .and_then(|store| store.get(LOCALE_KEY))
        .and_then(|value| value.as_str().and_then(Locale::parse));
    let locale = stored.unwrap_or_else(|| Locale::from_system(system_language().as_deref()));
    *guard = Some(locale);
    locale
}

/// Returns whether the language changed.
fn remember(app: &AppHandle, locale: Locale) -> bool {
    let state = app.state::<LocaleState>();
    let mut guard = state.0.lock().expect("locale mutex poisoned");
    if *guard == Some(locale) {
        return false;
    }
    *guard = Some(locale);
    if let Ok(store) = app.store(STORE_FILE) {
        store.set(LOCALE_KEY, serde_json::Value::String(locale.as_str().to_string()));
        let _ = store.save();
    }
    true
}

#[cfg(target_os = "macos")]
fn system_language() -> Option<String> {
    let languages = objc2_foundation::NSLocale::preferredLanguages();
    languages.firstObject().map(|lang| lang.to_string())
}

#[cfg(not(target_os = "macos"))]
fn system_language() -> Option<String> {
    None
}

/// The page's language changed (or the page loaded): the menu bar and the tray follow it.
#[tauri::command]
pub fn set_app_locale(app: AppHandle, locale: String) -> Result<(), String> {
    let locale = Locale::parse(&locale).ok_or_else(|| format!("Unknown app locale '{locale}'"))?;
    if remember(&app, locale) {
        crate::menu::rebuild(&app);
        crate::tray::relabel(&app);
    }
    Ok(())
}

/// Every word the shell itself shows, in both app languages. The menu follows the Electron app's labels
/// (apps/desktop/src/app-menu.ts) so the two desktop builds read the same.
pub struct Copy {
    pub app_name: &'static str,
    pub about: &'static str,
    pub check_updates: &'static str,
    pub checking_updates: &'static str,
    pub change_host: &'static str,
    pub settings: &'static str,
    pub services: &'static str,
    pub hide: &'static str,
    pub hide_others: &'static str,
    pub show_all: &'static str,
    pub quit: &'static str,
    pub file: &'static str,
    pub new_task: &'static str,
    pub close: &'static str,
    pub edit: &'static str,
    pub undo: &'static str,
    pub redo: &'static str,
    pub cut: &'static str,
    pub copy: &'static str,
    pub paste: &'static str,
    pub paste_and_match_style: &'static str,
    pub delete: &'static str,
    pub select_all: &'static str,
    pub find: &'static str,
    pub view: &'static str,
    pub reload: &'static str,
    pub force_reload: &'static str,
    pub toggle_dev_tools: &'static str,
    pub actual_size: &'static str,
    pub zoom_in: &'static str,
    pub zoom_out: &'static str,
    pub enter_full_screen: &'static str,
    pub history: &'static str,
    pub back: &'static str,
    pub forward: &'static str,
    pub window: &'static str,
    pub minimize: &'static str,
    pub window_zoom: &'static str,
    pub bring_all_to_front: &'static str,
    pub open_app: &'static str,
    pub host_local: &'static str,
    pub host_prefix: &'static str,
    pub stay_awake: &'static str,
}

const ZH: Copy = Copy {
    app_name: "Cairn",
    about: "关于 Cairn",
    check_updates: "检查更新…",
    checking_updates: "正在检查更新…",
    change_host: "更换主机…",
    settings: "设置…",
    services: "服务",
    hide: "隐藏 Cairn",
    hide_others: "隐藏其他",
    show_all: "全部显示",
    quit: "退出 Cairn",
    file: "文件",
    new_task: "新建任务",
    close: "关闭",
    edit: "编辑",
    undo: "撤销",
    redo: "重做",
    cut: "剪切",
    copy: "拷贝",
    paste: "粘贴",
    paste_and_match_style: "粘贴并匹配样式",
    delete: "删除",
    select_all: "全选",
    find: "查找…",
    view: "视图",
    reload: "重新加载",
    force_reload: "强制重新加载",
    toggle_dev_tools: "切换开发者工具",
    actual_size: "实际大小",
    zoom_in: "放大",
    zoom_out: "缩小",
    enter_full_screen: "进入全屏幕",
    history: "历史记录",
    back: "后退",
    forward: "前进",
    window: "窗口",
    minimize: "最小化",
    window_zoom: "缩放",
    bring_all_to_front: "前置全部窗口",
    open_app: "打开 Cairn",
    host_local: "主机：本机",
    host_prefix: "主机：",
    stay_awake: "保持唤醒",
};

const EN: Copy = Copy {
    app_name: "Cairn",
    about: "About Cairn",
    check_updates: "Check for Updates…",
    checking_updates: "Checking for Updates…",
    change_host: "Change Host…",
    settings: "Settings…",
    services: "Services",
    hide: "Hide Cairn",
    hide_others: "Hide Others",
    show_all: "Show All",
    quit: "Quit Cairn",
    file: "File",
    new_task: "New Task",
    close: "Close",
    edit: "Edit",
    undo: "Undo",
    redo: "Redo",
    cut: "Cut",
    copy: "Copy",
    paste: "Paste",
    paste_and_match_style: "Paste and Match Style",
    delete: "Delete",
    select_all: "Select All",
    find: "Find…",
    view: "View",
    reload: "Reload",
    force_reload: "Force Reload",
    toggle_dev_tools: "Toggle Developer Tools",
    actual_size: "Actual Size",
    zoom_in: "Zoom In",
    zoom_out: "Zoom Out",
    enter_full_screen: "Enter Full Screen",
    history: "History",
    back: "Back",
    forward: "Forward",
    window: "Window",
    minimize: "Minimize",
    window_zoom: "Zoom",
    bring_all_to_front: "Bring All to Front",
    open_app: "Open Cairn",
    host_local: "Host: This Computer",
    host_prefix: "Host: ",
    stay_awake: "Stay Awake",
};

pub fn copy(locale: Locale) -> &'static Copy {
    match locale {
        Locale::Zh => &ZH,
        Locale::En => &EN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_system_language_decides_only_until_the_page_reports_one() {
        assert_eq!(Locale::from_system(Some("zh-Hans-CN")), Locale::Zh);
        assert_eq!(Locale::from_system(Some("zh-Hant-TW")), Locale::Zh);
        assert_eq!(Locale::from_system(Some("en-US")), Locale::En);
        assert_eq!(Locale::from_system(Some("ja-JP")), Locale::En);
        assert_eq!(Locale::from_system(None), Locale::En);
        assert_eq!(Locale::parse("zh"), Some(Locale::Zh));
        assert_eq!(Locale::parse("en"), Some(Locale::En));
        assert_eq!(Locale::parse("fr"), None);
    }

    // AppKit adds its own items to the menu bar (AutoFill, Start Dictation, Emoji & Symbols, Fill, Center, Move &
    // Resize) in a language the bundle declares; a bundle declaring none shows them in English on a Chinese Mac.
    #[test]
    fn the_bundle_declares_both_app_languages_so_appkit_items_follow_a_chinese_mac() {
        let plist = include_str!("../Info.plist");
        let declared = plist
            .split("<key>CFBundleLocalizations</key>")
            .nth(1)
            .and_then(|rest| rest.split("</array>").next())
            .unwrap_or("");
        for bundle_language in ["<string>en</string>", "<string>zh-Hans</string>"] {
            assert!(declared.contains(bundle_language), "{bundle_language}");
        }
    }
}
