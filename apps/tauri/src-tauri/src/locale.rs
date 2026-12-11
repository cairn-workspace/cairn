use crate::host::AddressRefusal;
use serde::Serialize;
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
    pub boot_lang: &'static str,
    pub boot_starting: &'static str,
    pub boot_title: &'static str,
    pub boot_connect: &'static str,
    pub boot_retry: &'static str,
    pub boot_use_local: &'static str,
    pub local_did_not_start: &'static str,
    pub local_no_answer: &'static str,
    pub unreachable: &'static str,
    pub answered: &'static str,
    pub not_opened: &'static str,
    pub address_invalid: &'static str,
    pub address_not_https: &'static str,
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
    boot_lang: "zh-CN",
    boot_starting: "正在启动 Cairn…",
    boot_title: "无法连接 Cairn 主机",
    boot_connect: "连接",
    boot_retry: "重试",
    boot_use_local: "改用本机",
    local_did_not_start: "本机的 Cairn 服务没有启动。",
    local_no_answer: "本机的 Cairn 服务没有响应。",
    unreachable: "无法连接 {origin}。",
    answered: "{origin} 返回了 HTTP {status}。",
    not_opened: "Cairn 没能打开 {origin}。",
    address_invalid: "地址格式有误，请填写 https:// 开头的地址。",
    address_not_https: "请使用主机的 https:// 地址。",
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
    boot_lang: "en",
    boot_starting: "Starting Cairn…",
    boot_title: "Cannot connect to the Cairn host",
    boot_connect: "Connect",
    boot_retry: "Retry",
    boot_use_local: "Use this computer",
    local_did_not_start: "Cairn's server on this computer did not start.",
    local_no_answer: "Cairn's server on this computer does not respond.",
    unreachable: "Cannot reach {origin}.",
    answered: "{origin} answered HTTP {status}.",
    not_opened: "Cairn could not open {origin}.",
    address_invalid: "Enter an address that starts with https://.",
    address_not_https: "Use the host's https:// URL.",
};

pub fn copy(locale: Locale) -> &'static Copy {
    match locale {
        Locale::Zh => &ZH,
        Locale::En => &EN,
    }
}

/// Every word on the page the window shows while Cairn opens its host, and when it cannot (apps/tauri/dist/index.html).
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootPageCopy {
    pub lang: &'static str,
    pub starting: &'static str,
    pub title: &'static str,
    pub connect: &'static str,
    pub retry: &'static str,
    pub use_local: &'static str,
}

pub fn boot_page_copy(locale: Locale) -> BootPageCopy {
    let c = copy(locale);
    BootPageCopy {
        lang: c.boot_lang,
        starting: c.boot_starting,
        title: c.boot_title,
        connect: c.boot_connect,
        retry: c.boot_retry,
        use_local: c.boot_use_local,
    }
}

/// The boot page's words in the app language: the page's last-reported one, else the system's, as the menu bar.
#[tauri::command]
pub fn get_boot_copy(app: AppHandle) -> BootPageCopy {
    boot_page_copy(current(&app))
}

/// Why Cairn's host did not open, as the boot page (and the 更换主机 dialog) says it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostProblem {
    Address(AddressRefusal),
    LocalDidNotStart,
    LocalNoAnswer,
    Unreachable(String),
    Answered(String, u16),
    NotOpened(String),
}

impl HostProblem {
    pub fn text(&self, locale: Locale) -> String {
        let c = copy(locale);
        match self {
            HostProblem::Address(AddressRefusal::NotAnAddress) => c.address_invalid.to_string(),
            HostProblem::Address(AddressRefusal::NotHttps) => c.address_not_https.to_string(),
            HostProblem::LocalDidNotStart => c.local_did_not_start.to_string(),
            HostProblem::LocalNoAnswer => c.local_no_answer.to_string(),
            HostProblem::Unreachable(origin) => c.unreachable.replace("{origin}", origin),
            HostProblem::Answered(origin, status) => {
                c.answered.replace("{origin}", origin).replace("{status}", &status.to_string())
            }
            HostProblem::NotOpened(origin) => c.not_opened.replace("{origin}", origin),
        }
    }

    /// In the app's current language.
    pub fn say(&self, app: &AppHandle) -> String {
        self.text(current(app))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The page shown when Cairn's host does not open speaks the app language, as the menu bar does: the page's
    // last-reported language, else the system's.
    #[test]
    fn the_startup_failure_page_speaks_the_app_language() {
        let zh = boot_page_copy(Locale::Zh);
        assert_eq!(
            [zh.lang, zh.starting, zh.title, zh.connect, zh.retry, zh.use_local],
            ["zh-CN", "正在启动 Cairn…", "无法连接 Cairn 主机", "连接", "重试", "改用本机"]
        );
        let en = boot_page_copy(Locale::En);
        assert_eq!(
            [en.lang, en.starting, en.title, en.connect, en.retry, en.use_local],
            ["en", "Starting Cairn…", "Cannot connect to the Cairn host", "Connect", "Retry", "Use this computer"]
        );

        let mini = || "https://mini.example.ts.net".to_string();
        let said = |problem: HostProblem| (problem.text(Locale::Zh), problem.text(Locale::En));
        assert_eq!(
            said(HostProblem::Unreachable(mini())),
            ("无法连接 https://mini.example.ts.net。".into(), "Cannot reach https://mini.example.ts.net.".into())
        );
        assert_eq!(
            said(HostProblem::Answered(mini(), 502)),
            (
                "https://mini.example.ts.net 返回了 HTTP 502。".into(),
                "https://mini.example.ts.net answered HTTP 502.".into()
            )
        );
        assert_eq!(
            said(HostProblem::NotOpened(mini())),
            ("Cairn 没能打开 https://mini.example.ts.net。".into(), "Cairn could not open https://mini.example.ts.net.".into())
        );
        assert_eq!(
            said(HostProblem::LocalDidNotStart),
            ("本机的 Cairn 服务没有启动。".into(), "Cairn's server on this computer did not start.".into())
        );
        assert_eq!(
            said(HostProblem::LocalNoAnswer),
            ("本机的 Cairn 服务没有响应。".into(), "Cairn's server on this computer does not respond.".into())
        );
        assert_eq!(
            said(HostProblem::Address(crate::host::AddressRefusal::NotHttps)),
            ("请使用主机的 https:// 地址。".into(), "Use the host's https:// URL.".into())
        );
        assert_eq!(
            said(HostProblem::Address(crate::host::AddressRefusal::NotAnAddress)),
            (
                "地址格式有误，请填写 https:// 开头的地址。".into(),
                "Enter an address that starts with https://.".into()
            )
        );
    }

    // Every word on that page comes from the shell in the app language; the page carries none of its own.
    #[test]
    fn the_startup_failure_page_has_no_words_of_its_own() {
        let page = include_str!("../../dist/index.html");
        for english in ["Starting Cairn", "Unable to connect", ">Connect<", ">Retry<", "Switch to Local"] {
            assert!(!page.contains(english), "the boot page still says {english}");
        }
        assert!(page.contains("boot?.copy()"), "the boot page asks the shell for its words");
    }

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
