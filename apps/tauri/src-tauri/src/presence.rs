use serde::Serialize;
use std::collections::hash_map::RandomState;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const MAX_SYSTEM_IDLE_SEC: u64 = 10_000_000;
const CLIENT_ID_FILENAME: &str = "desktop-client-id";

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(1)
        .max(1)
}

fn generate_client_id() -> String {
    let prefix = if cfg!(target_os = "macos") {
        "tauri-mac"
    } else {
        "tauri-desktop"
    };
    let mut bytes = [0u8; 8];
    let filled_random = fs::File::open("/dev/urandom")
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut bytes))
        .is_ok();
    let suffix = if filled_random {
        u64::from_be_bytes(bytes)
    } else {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u64(now_epoch_ms());
        hasher.write_u32(std::process::id());
        hasher.finish()
    };
    format!("{prefix}-{suffix:016x}")
}

pub(crate) fn load_or_create_client_id(path: &Path) -> String {
    if let Ok(raw) = fs::read_to_string(path) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && trimmed.len() <= 128 {
            return trimmed.to_owned();
        }
    }
    let generated = generate_client_id();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(path, format!("{generated}\n"));
    generated
}

pub struct PresenceState {
    pub client_id: Mutex<String>,
    pub main_window_open: AtomicBool,
    pub window_focused: AtomicBool,
    pub can_notify: AtomicBool,
    pub locked: AtomicBool,
    pub sleeping: AtomicBool,
    pub seq: AtomicU64,
}

impl Default for PresenceState {
    fn default() -> Self {
        Self {
            client_id: Mutex::new(generate_client_id()),
            main_window_open: AtomicBool::new(true),
            window_focused: AtomicBool::new(true),
            can_notify: AtomicBool::new(true),
            locked: AtomicBool::new(false),
            sleeping: AtomicBool::new(false),
            seq: AtomicU64::new(now_epoch_ms()),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PresenceSnapshot {
    pub client_id: String,
    pub main_window_open: bool,
    pub window_focused: bool,
    pub locked: bool,
    pub sleeping: bool,
    pub system_idle_sec: u64,
    pub can_notify: bool,
    pub seq: u64,
}

impl PresenceState {
    fn bump_seq(&self) -> u64 {
        let now = now_epoch_ms();
        let mut current = self.seq.load(Ordering::Relaxed);
        loop {
            let next = current.saturating_add(1).max(now);
            match self
                .seq
                .compare_exchange_weak(current, next, Ordering::Relaxed, Ordering::Relaxed)
            {
                Ok(_) => return next,
                Err(actual) => current = actual,
            }
        }
    }

    pub fn set_client_id(&self, id: String) {
        if let Ok(mut guard) = self.client_id.lock() {
            *guard = id;
        }
    }

    pub fn snapshot(&self, system_idle_sec: u64) -> PresenceSnapshot {
        let client_id = self
            .client_id
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_else(|_| "tauri-mac".to_owned());
        PresenceSnapshot {
            client_id,
            main_window_open: self.main_window_open.load(Ordering::Relaxed),
            window_focused: self.window_focused.load(Ordering::Relaxed),
            locked: self.locked.load(Ordering::Relaxed),
            sleeping: self.sleeping.load(Ordering::Relaxed),
            system_idle_sec: system_idle_sec.min(MAX_SYSTEM_IDLE_SEC),
            can_notify: self.can_notify.load(Ordering::Relaxed),
            seq: self.seq.load(Ordering::Relaxed),
        }
    }

    pub fn update(
        &self,
        locked: Option<bool>,
        sleeping: Option<bool>,
        system_idle_sec: u64,
    ) -> PresenceSnapshot {
        if let Some(v) = locked {
            self.locked.store(v, Ordering::Relaxed);
        }
        if let Some(v) = sleeping {
            self.sleeping.store(v, Ordering::Relaxed);
        }
        self.bump_seq();
        self.snapshot(system_idle_sec)
    }

    pub fn set_window_focused(&self, focused: bool, system_idle_sec: u64) -> PresenceSnapshot {
        if focused {
            self.main_window_open.store(true, Ordering::Relaxed);
        }
        self.window_focused.store(focused, Ordering::Relaxed);
        self.bump_seq();
        self.snapshot(system_idle_sec)
    }

    pub fn set_main_window_state(
        &self,
        open: bool,
        focused: bool,
        system_idle_sec: u64,
    ) -> PresenceSnapshot {
        self.main_window_open.store(open, Ordering::Relaxed);
        self.window_focused.store(open && focused, Ordering::Relaxed);
        self.bump_seq();
        self.snapshot(system_idle_sec)
    }

    pub fn set_can_notify(
        &self,
        can_notify: bool,
        system_idle_sec: u64,
    ) -> Option<PresenceSnapshot> {
        let prev = self.can_notify.swap(can_notify, Ordering::Relaxed);
        if prev == can_notify {
            return None;
        }
        self.bump_seq();
        Some(self.snapshot(system_idle_sec))
    }
}

fn emit_presence(app: &AppHandle, locked: Option<bool>, sleeping: Option<bool>) {
    let state = app.state::<PresenceState>();
    let snap = state.update(locked, sleeping, query_system_idle_sec());
    let _ = app.emit("cairn:presence", snap);
}

pub fn set_window_focused(app: &AppHandle, focused: bool) {
    let state = app.state::<PresenceState>();
    let snap = state.set_window_focused(focused, query_system_idle_sec());
    let _ = app.emit("cairn:presence", snap);
}

pub fn set_main_window_state(app: &AppHandle, open: bool, focused: bool) {
    let state = app.state::<PresenceState>();
    let snap = state.set_main_window_state(open, focused, query_system_idle_sec());
    let _ = app.emit("cairn:presence", snap);
}

pub fn set_can_notify(app: &AppHandle, can_notify: bool) {
    let state = app.state::<PresenceState>();
    if let Some(snap) = state.set_can_notify(can_notify, query_system_idle_sec()) {
        let _ = app.emit("cairn:presence", snap);
    }
}

#[cfg(target_os = "macos")]
pub fn query_macos_system_idle_sec() -> u64 {
    const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: i32 = 0;
    const K_CG_ANY_INPUT_EVENT_TYPE: u32 = u32::MAX;

    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }

    let secs = unsafe {
        CGEventSourceSecondsSinceLastEventType(
            K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE,
            K_CG_ANY_INPUT_EVENT_TYPE,
        )
    };
    if secs.is_finite() && secs >= 0.0 {
        (secs.floor() as u64).min(MAX_SYSTEM_IDLE_SEC)
    } else {
        0
    }
}

pub fn query_system_idle_sec() -> u64 {
    #[cfg(target_os = "macos")]
    {
        query_macos_system_idle_sec()
    }
    #[cfg(not(target_os = "macos"))]
    {
        0
    }
}

#[cfg(target_os = "macos")]
pub fn query_macos_screen_locked() -> bool {
    use core::ffi::{c_char, c_void};

    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFBooleanRef = *const c_void;
    type CFTypeRef = *const c_void;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
        fn CFStringCreateWithCString(
            alloc: CFTypeRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: CFTypeRef) -> *const c_void;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFBooleanGetValue(boolean: CFBooleanRef) -> u8;
        fn CFRelease(cf: CFTypeRef);
    }

    unsafe fn dict_bool(dict: CFDictionaryRef, key: &[u8]) -> Option<bool> {
        let cf_key = CFStringCreateWithCString(
            core::ptr::null(),
            key.as_ptr().cast::<c_char>(),
            K_CF_STRING_ENCODING_UTF8,
        );
        if cf_key.is_null() {
            return None;
        }
        let val = CFDictionaryGetValue(dict, cf_key);
        CFRelease(cf_key);
        if val.is_null() {
            return None;
        }
        if CFGetTypeID(val) != CFBooleanGetTypeID() {
            return None;
        }
        Some(CFBooleanGetValue(val) != 0)
    }

    unsafe {
        let dict = CGSessionCopyCurrentDictionary();
        if dict.is_null() {
            return true;
        }
        let locked = dict_bool(dict, b"CGSSessionScreenIsLocked\0").unwrap_or(false);
        let on_console = dict_bool(dict, b"kCGSSessionOnConsoleKey\0").unwrap_or(true);
        let login_done = dict_bool(dict, b"kCGSessionLoginDoneKey\0").unwrap_or(true);
        CFRelease(dict);
        locked || !on_console || !login_done
    }
}

fn initialize_persistent_client_id(app: &AppHandle) {
    if let Ok(data_dir) = app.path().app_data_dir() {
        let id = load_or_create_client_id(&data_dir.join(CLIENT_ID_FILENAME));
        app.state::<PresenceState>().set_client_id(id);
    }
}

#[cfg(target_os = "macos")]
pub fn start_listener(app: AppHandle) {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{
        NSDistributedNotificationCenter, NSNotification, NSNotificationCenter, NSString,
    };
    use std::ptr::NonNull;

    initialize_persistent_client_id(&app);
    emit_presence(&app, Some(query_macos_screen_locked()), None);

    let workspace = NSWorkspace::sharedWorkspace();
    let ws_center: &NSNotificationCenter = &workspace.notificationCenter();
    let dist_center = NSDistributedNotificationCenter::defaultCenter();

    let observe_ws = |name: &str, locked: Option<bool>, sleeping: Option<bool>| {
        let app_clone = app.clone();
        let block = RcBlock::new(move |_notif: NonNull<NSNotification>| {
            emit_presence(&app_clone, locked, sleeping);
        });
        let ns_name = NSString::from_str(name);
        unsafe {
            let token = ws_center.addObserverForName_object_queue_usingBlock(
                Some(&ns_name),
                None::<&AnyObject>,
                None,
                &block,
            );
            std::mem::forget(token);
        }
    };

    observe_ws("NSWorkspaceWillSleepNotification", None, Some(true));
    observe_ws("NSWorkspaceDidWakeNotification", None, Some(false));

    let observe_dist = |name: &str, locked: Option<bool>, sleeping: Option<bool>| {
        let app_clone = app.clone();
        let block = RcBlock::new(move |_notif: NonNull<NSNotification>| {
            emit_presence(&app_clone, locked, sleeping);
        });
        let ns_name = NSString::from_str(name);
        unsafe {
            let token = dist_center.addObserverForName_object_queue_usingBlock(
                Some(&ns_name),
                None::<&AnyObject>,
                None,
                &block,
            );
            std::mem::forget(token);
        }
    };

    observe_dist("com.apple.screenIsLocked", Some(true), None);
    observe_dist("com.apple.screenIsUnlocked", Some(false), None);
}

#[cfg(not(target_os = "macos"))]
pub fn start_listener(app: AppHandle) {
    initialize_persistent_client_id(&app);
}

#[tauri::command]
pub fn get_presence_state(app: AppHandle) -> PresenceSnapshot {
    let state = app.state::<PresenceState>();
    if let Some(win) = app.get_webview_window("main") {
        let open = win.is_visible().unwrap_or(true);
        let focused = open && win.is_focused().unwrap_or(false);
        state.main_window_open.store(open, Ordering::Relaxed);
        state.window_focused.store(focused, Ordering::Relaxed);
    }
    #[cfg(target_os = "macos")]
    {
        state
            .locked
            .store(query_macos_screen_locked(), Ordering::Relaxed);
    }
    state.snapshot(query_system_idle_sec())
}

#[cfg(test)]
mod tests {
    use super::{load_or_create_client_id, PresenceState};

    #[test]
    fn client_id_persists_and_stays_unique_across_machines() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-presence-test-{}-{}",
            std::process::id(),
            super::now_epoch_ms()
        ));
        let path_a = dir.join("machine-a").join("desktop-client-id");
        let path_b = dir.join("machine-b").join("desktop-client-id");
        let id_a1 = load_or_create_client_id(&path_a);
        let id_a2 = load_or_create_client_id(&path_a);
        let id_b = load_or_create_client_id(&path_b);
        assert_eq!(id_a1, id_a2);
        assert_ne!(id_a1, id_b);
        assert!(id_a1.starts_with("tauri-"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn presence_state_tracks_focus_hide_can_notify_and_monotonic_seq() {
        let state = PresenceState::default();
        let s1 = state.set_window_focused(false, 12);
        assert!(!s1.window_focused);
        assert!(s1.main_window_open);
        assert_eq!(s1.system_idle_sec, 12);
        assert!(s1.can_notify);

        let s2 = state.set_main_window_state(false, true, 30);
        assert!(!s2.main_window_open);
        assert!(!s2.window_focused);
        assert!(s2.seq > s1.seq);

        let s3 = state.set_can_notify(false, 35).expect("changed");
        assert!(!s3.can_notify);
        assert!(s3.seq > s2.seq);
        assert!(state.set_can_notify(false, 40).is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn cgsession_query_returns_false_on_unlocked_console() {
        assert!(!super::query_macos_screen_locked());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_idle_query_returns_bounded_value() {
        let idle = super::query_macos_system_idle_sec();
        assert!(idle <= super::MAX_SYSTEM_IDLE_SEC);
    }
}
