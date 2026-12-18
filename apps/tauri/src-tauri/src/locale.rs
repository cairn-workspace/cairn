use crate::host::AddressRefusal;
use crate::host_switch::Step;
use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;

const STORE_FILE: &str = "cairn-shell.json";
const LOCALE_KEY: &str = "locale";
const THEME_KEY: &str = "theme";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ThemePreference {
    #[default]
    System,
    Light,
    Dark,
}

impl ThemePreference {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "system" => Some(Self::System),
            "light" => Some(Self::Light),
            "dark" => Some(Self::Dark),
            _ => None,
        }
    }

    pub const fn window_theme(self) -> Option<tauri::Theme> {
        match self {
            Self::System => None,
            Self::Light => Some(tauri::Theme::Light),
            Self::Dark => Some(tauri::Theme::Dark),
        }
    }
}

pub fn apply_window_theme(app: &AppHandle, theme: ThemePreference) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_theme(theme.window_theme());
    }
}

#[derive(Default)]
pub struct ThemeState(pub Mutex<Option<ThemePreference>>);

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPreferences {
    pub locale: &'static str,
    pub theme: &'static str,
}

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

pub fn current_theme(app: &AppHandle) -> ThemePreference {
    let state = app.state::<ThemeState>();
    let mut guard = state.0.lock().expect("theme mutex poisoned");
    if let Some(theme) = *guard {
        return theme;
    }
    let stored = app
        .store(STORE_FILE)
        .ok()
        .and_then(|store| store.get(THEME_KEY))
        .and_then(|value| value.as_str().and_then(ThemePreference::parse));
    let theme = stored.unwrap_or_default();
    *guard = Some(theme);
    theme
}

#[tauri::command]
pub fn set_app_theme(app: AppHandle, theme: String) -> Result<(), String> {
    let parsed = ThemePreference::parse(&theme)
        .ok_or_else(|| format!("Unknown app theme '{theme}'"))?;
    {
        let state = app.state::<ThemeState>();
        let mut guard = state.0.lock().expect("theme mutex poisoned");
        if *guard == Some(parsed) {
            drop(guard);
            apply_window_theme(&app, parsed);
            return Ok(());
        }
        *guard = Some(parsed);
    }
    if let Ok(store) = app.store(STORE_FILE) {
        store.set(THEME_KEY, serde_json::Value::String(parsed.as_str().to_string()));
        let _ = store.save();
    }
    apply_window_theme(&app, parsed);
    Ok(())
}

#[tauri::command]
pub fn get_app_preferences(app: AppHandle) -> AppPreferences {
    AppPreferences {
        locale: current(&app).as_str(),
        theme: current_theme(&app).as_str(),
    }
}

pub fn seed_preferences_script_for(locale: Locale, theme: ThemePreference) -> String {
    let locale_code = locale.as_str();
    let theme_code = theme.as_str();
    format!(
        r#"(() => {{
  try {{
    const locale = '{locale_code}';
    const theme = '{theme_code}';
    window.localStorage.setItem('cairn.locale', locale);
    window.localStorage.setItem('cairn-locale', locale);
    window.localStorage.setItem('cairn-theme', theme);
    const resolved = theme === 'system'
      ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
      : theme;
    const root = document.documentElement;
    if (root) {{
      root.dataset.theme = resolved;
      root.classList.toggle('light', resolved === 'light');
      root.style.colorScheme = resolved;
    }}
  }} catch (_) {{}}
}})();"#,
    )
}

pub fn seed_preferences_script(app: &AppHandle) -> String {
    seed_preferences_script_for(current(app), current_theme(app))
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
    pub boot_retry: &'static str,
    pub boot_change_host: &'static str,
    pub boot_change: &'static str,
    pub boot_cancel: &'static str,
    pub boot_local: &'static str,
    pub boot_new_address: &'static str,
    pub boot_address_label: &'static str,
    pub boot_seconds: &'static str,
    pub title_switching: &'static str,
    pub title_opening: &'static str,
    pub step_probe: &'static str,
    pub wait_probe: &'static str,
    pub step_save: &'static str,
    pub wait_save: &'static str,
    pub step_stop_local: &'static str,
    pub wait_stop_local: &'static str,
    pub step_stop_remote: &'static str,
    pub wait_stop_remote: &'static str,
    pub step_start: &'static str,
    pub wait_start: &'static str,
    pub step_open: &'static str,
    pub wait_open: &'static str,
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
    boot_retry: "重试",
    boot_change_host: "更换主机",
    boot_change: "更换",
    boot_cancel: "取消",
    boot_local: "本机",
    boot_new_address: "新地址",
    boot_address_label: "主机地址",
    boot_seconds: "{n} 秒",
    title_switching: "正在更换到 {name}",
    title_opening: "正在打开 {name}",
    step_probe: "连接 {name}",
    wait_probe: "仍在等待 {name} 应答",
    step_save: "保存所选主机",
    wait_save: "仍在保存所选主机",
    step_stop_local: "停止本机服务",
    wait_stop_local: "仍在等待本机服务停止",
    step_stop_remote: "断开 {name}",
    wait_stop_remote: "仍在断开 {name}",
    step_start: "启动本机服务",
    wait_start: "仍在等待本机服务启动",
    step_open: "打开 {name}",
    wait_open: "仍在等待 {name} 的页面",
    local_did_not_start: "本机的 Cairn 服务没有启动。",
    local_no_answer: "本机的 Cairn 服务没有响应。",
    unreachable: "无法连接 {origin}。",
    answered: "{origin} 返回了 HTTP {status}。",
    not_opened: "Cairn 未能打开 {origin}。",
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
    boot_retry: "Retry",
    boot_change_host: "Change host",
    boot_change: "Change",
    boot_cancel: "Cancel",
    boot_local: "This computer",
    boot_new_address: "New address",
    boot_address_label: "Host address",
    boot_seconds: "{n} s",
    title_switching: "Changing to {name}",
    title_opening: "Opening {name}",
    step_probe: "Connect to {name}",
    wait_probe: "Still waiting for {name} to answer",
    step_save: "Save the chosen host",
    wait_save: "Still saving the chosen host",
    step_stop_local: "Stop this computer's service",
    wait_stop_local: "Still waiting for this computer's service to stop",
    step_stop_remote: "Disconnect from {name}",
    wait_stop_remote: "Still disconnecting from {name}",
    step_start: "Start this computer's service",
    wait_start: "Still waiting for this computer's service to start",
    step_open: "Open {name}",
    wait_open: "Still waiting for {name}'s page",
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

/// Every word on the page the window shows while Cairn opens or changes its host, and when it cannot
/// (apps/tauri/dist/index.html). The steps' own words come with each step (`step_words`).
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootPageCopy {
    pub lang: &'static str,
    pub starting: &'static str,
    pub title: &'static str,
    pub retry: &'static str,
    pub change_host: &'static str,
    pub change: &'static str,
    pub cancel: &'static str,
    pub local: &'static str,
    pub new_address: &'static str,
    pub address_label: &'static str,
    pub seconds: &'static str,
}

pub fn boot_page_copy(locale: Locale) -> BootPageCopy {
    let c = copy(locale);
    BootPageCopy {
        lang: c.boot_lang,
        starting: c.boot_starting,
        title: c.boot_title,
        retry: c.boot_retry,
        change_host: c.boot_change_host,
        change: c.boot_change,
        cancel: c.boot_cancel,
        local: c.boot_local,
        new_address: c.boot_new_address,
        address_label: c.boot_address_label,
        seconds: c.boot_seconds,
    }
}

/// A step of opening or changing the host, and what it waits for when it makes no progress. `host` is where the app is
/// going, `from` where it is (`from_local`: this computer).
pub fn step_words(locale: Locale, step: Step, host: &str, from: &str, from_local: bool) -> (String, String) {
    let c = copy(locale);
    let (label, waiting) = match step {
        Step::Probe => (c.step_probe, c.wait_probe),
        Step::Save => (c.step_save, c.wait_save),
        Step::Stop if from_local => (c.step_stop_local, c.wait_stop_local),
        Step::Stop => (c.step_stop_remote, c.wait_stop_remote),
        Step::Start => (c.step_start, c.wait_start),
        Step::Open => (c.step_open, c.wait_open),
    };
    let name = if step == Step::Stop { from } else { host };
    (label.replace("{name}", name), waiting.replace("{name}", name))
}

pub fn transition_title(locale: Locale, switching: bool, host: &str) -> String {
    let c = copy(locale);
    let title = if switching { c.title_switching } else { c.title_opening };
    title.replace("{name}", host)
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
            [zh.lang, zh.starting, zh.title, zh.retry, zh.change_host, zh.change, zh.cancel, zh.local, zh.seconds],
            ["zh-CN", "正在启动 Cairn…", "无法连接 Cairn 主机", "重试", "更换主机", "更换", "取消", "本机", "{n} 秒"]
        );
        let en = boot_page_copy(Locale::En);
        assert_eq!(
            [en.lang, en.starting, en.title, en.retry, en.change_host, en.change, en.cancel, en.local, en.seconds],
            [
                "en",
                "Starting Cairn…",
                "Cannot connect to the Cairn host",
                "Retry",
                "Change host",
                "Change",
                "Cancel",
                "This computer",
                "{n} s"
            ]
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
            ("Cairn 未能打开 https://mini.example.ts.net。".into(), "Cairn could not open https://mini.example.ts.net.".into())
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

    // The steps of a change from this computer to a remote host read the same in the 更换主机 dialog, on the startup
    // page and on the new host's boot screen (apps/web/e2e/desktop-host.spec.ts quotes these words).
    #[test]
    fn each_step_of_a_host_change_says_what_it_does_and_what_it_waits_for() {
        let words = |locale, step, from_local| step_words(locale, step, "Cairn 最新界面", "Mac mini", from_local);
        assert_eq!(
            crate::host_switch::switch_steps(false)
                .into_iter()
                .map(|step| words(Locale::Zh, step, true))
                .collect::<Vec<_>>(),
            [
                ("连接 Cairn 最新界面".into(), "仍在等待 Cairn 最新界面 应答".into()),
                ("保存所选主机".into(), "仍在保存所选主机".into()),
                ("停止本机服务".into(), "仍在等待本机服务停止".into()),
                ("打开 Cairn 最新界面".into(), "仍在等待 Cairn 最新界面 的页面".into()),
            ]
        );
        assert_eq!(words(Locale::Zh, Step::Stop, false).0, "断开 Mac mini");
        assert_eq!(words(Locale::En, Step::Start, false).0, "Start this computer's service");
        assert_eq!(transition_title(Locale::Zh, true, "Cairn 最新界面"), "正在更换到 Cairn 最新界面");
        assert_eq!(transition_title(Locale::En, false, "This computer"), "Opening This computer");
    }

    // Every word on that page comes from the shell in the app language; the page carries none of its own.
    #[test]
    fn the_startup_failure_page_has_no_words_of_its_own() {
        let page = include_str!("../../dist/index.html");
        for english in ["Starting Cairn", "Unable to connect", ">Connect<", ">Retry<", "Switch to Local", "Change host"] {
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

    #[test]
    fn theme_preference_parse_and_seed_script_preserve_app_preferences() {
        assert_eq!(ThemePreference::parse("system"), Some(ThemePreference::System));
        assert_eq!(ThemePreference::parse("LIGHT"), Some(ThemePreference::Light));
        assert_eq!(ThemePreference::parse("dark"), Some(ThemePreference::Dark));
        assert_eq!(ThemePreference::parse("sepia"), None);
        let script = seed_preferences_script_for(Locale::Zh, ThemePreference::Light);
        assert!(script.contains("const locale = 'zh';"));
        assert!(script.contains("const theme = 'light';"));
        assert!(script.contains("'cairn.locale'"));
        assert!(script.contains("'cairn-theme'"));
    }

    #[test]
    fn theme_preference_maps_to_native_window_theme() {
        assert_eq!(ThemePreference::System.window_theme(), None);
        assert_eq!(ThemePreference::Light.window_theme(), Some(tauri::Theme::Light));
        assert_eq!(ThemePreference::Dark.window_theme(), Some(tauri::Theme::Dark));
    }
}
