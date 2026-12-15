use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
pub struct PresenceState {
    pub locked: AtomicBool,
    pub sleeping: AtomicBool,
    pub seq: AtomicU64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceSnapshot {
    pub locked: bool,
    pub sleeping: bool,
    pub seq: u64,
}

impl PresenceState {
    pub fn snapshot(&self) -> PresenceSnapshot {
        PresenceSnapshot {
            locked: self.locked.load(Ordering::Relaxed),
            sleeping: self.sleeping.load(Ordering::Relaxed),
            seq: self.seq.load(Ordering::Relaxed),
        }
    }

    pub fn update(&self, locked: Option<bool>, sleeping: Option<bool>) -> PresenceSnapshot {
        if let Some(v) = locked {
            self.locked.store(v, Ordering::Relaxed);
        }
        if let Some(v) = sleeping {
            self.sleeping.store(v, Ordering::Relaxed);
        }
        self.seq.fetch_add(1, Ordering::Relaxed);
        self.snapshot()
    }
}

fn emit_presence(app: &AppHandle, locked: Option<bool>, sleeping: Option<bool>) {
    let state = app.state::<PresenceState>();
    let snap = state.update(locked, sleeping);
    let _ = app.emit("cairn:presence", snap);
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

#[cfg(target_os = "macos")]
pub fn start_listener(app: AppHandle) {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{
        NSDistributedNotificationCenter, NSNotification, NSNotificationCenter, NSString,
    };
    use std::ptr::NonNull;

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
pub fn start_listener(_app: AppHandle) {}

#[tauri::command]
pub fn get_presence_state(app: AppHandle) -> PresenceSnapshot {
    app.state::<PresenceState>().snapshot()
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::query_macos_screen_locked;

    #[test]
    fn cgsession_query_returns_false_on_unlocked_console() {
        assert!(!query_macos_screen_locked());
    }
}
