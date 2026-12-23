use serde_json::Value;
use std::path::Path;
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

const ICON_SYNC_STORE: &str = "icon-cache-state.json";
const ICON_SYNC_FINGERPRINT_KEY: &str = "syncedIconFingerprint";
const FINGERPRINT_SCHEMA: &str = "v2";
const FNV1A_128_OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
const FNV1A_128_PRIME: u128 = 0x0000000001000000000000000000013b;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct IconCacheSyncReport {
    pub ls_status: i32,
    pub dispatched: usize,
    pub completed: usize,
    pub failed: usize,
    pub timed_out: bool,
}

impl IconCacheSyncReport {
    pub fn succeeded(&self) -> bool {
        self.ls_status == 0
            && self.dispatched > 0
            && self.completed == self.dispatched
            && self.failed == 0
            && !self.timed_out
    }
}

fn fnv1a_128_update(state: &mut u128, bytes: &[u8]) {
    for &byte in bytes {
        *state ^= u128::from(byte);
        *state = state.wrapping_mul(FNV1A_128_PRIME);
    }
}

fn hash_field(state: &mut u128, label: &[u8], value: Option<&[u8]>) {
    fnv1a_128_update(state, label);
    fnv1a_128_update(state, b"\x00");
    match value {
        Some(bytes) => {
            fnv1a_128_update(state, b"1:");
            fnv1a_128_update(state, &(bytes.len() as u64).to_le_bytes());
            fnv1a_128_update(state, bytes);
        }
        None => fnv1a_128_update(state, b"<missing>"),
    }
    fnv1a_128_update(state, b"\x1f");
}

pub(crate) fn extract_plist_string_value(plist_text: &str, key: &str) -> Option<String> {
    let key_tag = format!("<key>{key}</key>");
    let key_pos = plist_text.find(&key_tag)?;
    let after_key = plist_text[key_pos + key_tag.len()..].trim_start();
    let rest = after_key.strip_prefix("<string>")?;
    let end_pos = rest.find("</string>")?;
    Some(rest[..end_pos].trim().to_owned())
}

fn normalize_icns_filename(icon_file: &str) -> String {
    let trimmed = icon_file.trim();
    if trimmed.to_ascii_lowercase().ends_with(".icns") {
        trimmed.to_owned()
    } else {
        format!("{trimmed}.icns")
    }
}

pub(crate) fn bundle_icon_fingerprint(bundle_path: &Path, bundle_id: &str) -> Option<String> {
    let trimmed_id = bundle_id.trim();
    if !crate::notifications::is_macos_app_bundle_info(
        Some(trimmed_id),
        Some(&bundle_path.to_string_lossy()),
    ) {
        return None;
    }

    let info_plist_path = bundle_path.join("Contents").join("Info.plist");
    let info_bytes = std::fs::read(&info_plist_path).ok()?;

    let mut hash = FNV1A_128_OFFSET;
    hash_field(&mut hash, b"schema", Some(FINGERPRINT_SCHEMA.as_bytes()));
    hash_field(&mut hash, b"bundle_id", Some(trimmed_id.as_bytes()));
    hash_field(
        &mut hash,
        b"bundle_path",
        Some(bundle_path.to_string_lossy().as_bytes()),
    );

    let mut custom_icon_file: Option<String> = None;
    if let Ok(plist_text) = std::str::from_utf8(&info_bytes) {
        let icon_file = extract_plist_string_value(plist_text, "CFBundleIconFile");
        let icon_name = extract_plist_string_value(plist_text, "CFBundleIconName");
        hash_field(
            &mut hash,
            b"cf_bundle_icon_file",
            icon_file.as_deref().map(str::as_bytes),
        );
        hash_field(
            &mut hash,
            b"cf_bundle_icon_name",
            icon_name.as_deref().map(str::as_bytes),
        );
        custom_icon_file = icon_file.filter(|name| !name.trim().is_empty());
    } else {
        hash_field(&mut hash, b"raw_info_plist", Some(&info_bytes));
    }

    let resources_dir = bundle_path.join("Contents").join("Resources");
    let icns_bytes = std::fs::read(resources_dir.join("icon.icns")).ok();
    hash_field(&mut hash, b"icon_icns", icns_bytes.as_deref());

    if let Some(file_name) = custom_icon_file {
        let normalized = normalize_icns_filename(&file_name);
        if normalized != "icon.icns" {
            let custom_bytes = std::fs::read(resources_dir.join(normalized)).ok();
            hash_field(&mut hash, b"custom_icon_icns", custom_bytes.as_deref());
        }
    }

    let assets_car_bytes = std::fs::read(resources_dir.join("Assets.car")).ok();
    hash_field(&mut hash, b"assets_car", assets_car_bytes.as_deref());

    Some(format!("{FINGERPRINT_SCHEMA}:{hash:032x}"))
}

pub(crate) fn should_sync_icon_cache(stored: Option<&str>, current: Option<&str>) -> bool {
    let Some(cur) = current else {
        return false;
    };
    stored != Some(cur)
}

fn read_stored_fingerprint(app: &AppHandle) -> Option<String> {
    let store = app.store(ICON_SYNC_STORE).ok()?;
    store
        .get(ICON_SYNC_FINGERPRINT_KEY)
        .and_then(|value| value.as_str().map(ToOwned::to_owned))
}

fn write_stored_fingerprint(app: &AppHandle, fingerprint: &str) {
    if let Ok(store) = app.store(ICON_SYNC_STORE) {
        store.set(
            ICON_SYNC_FINGERPRINT_KEY,
            Value::String(fingerprint.to_owned()),
        );
        let _ = store.save();
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn normalized_bundle_path(path: &Path) -> std::path::PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn bundle_paths_match(resolved: &Path, expected: &Path) -> bool {
    normalized_bundle_path(resolved) == normalized_bundle_path(expected)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn is_generic_resource_provider_description(description: &str) -> bool {
    description.contains("GenericApplicationIcon") || description.contains("_UTDeclaredTypeRecord")
}

#[cfg(target_os = "macos")]
mod macos {
    use super::IconCacheSyncReport;
    use block2::{ManualBlockEncoding, RcBlock};
    use objc2::rc::{autoreleasepool, Allocated, Retained};
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{msg_send, sel};
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSBundle, NSError, NSSize, NSString, NSURL};
    use std::ffi::{c_void, CStr};
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar, Mutex, Once};
    use std::time::{Duration, Instant};

    const ICON_SERVICES_PATH: &[u8] =
        b"/System/Library/PrivateFrameworks/IconServices.framework/IconServices\0";
    const SIZE_BUCKETS: &[f64] = &[32.0, 36.0, 40.0, 48.0, 64.0, 128.0, 256.0, 512.0, 16.0, 18.0, 24.0];
    const DESCRIPTOR_VARIANTS: &[(f64, isize, isize, isize)] = &[
        (1.0, 0, 0, 0),
        (1.0, 1, 0, 0),
        (2.0, 0, 0, 0),
        (2.0, 1, 0, 0),
        (2.0, 0, 0, 1),
        (2.0, 1, 0, 1),
        (2.0, 0, 1, 0),
        (2.0, 1, 1, 0),
        (2.0, 0, 2, 0),
        (2.0, 1, 2, 0),
    ];
    const SYNC_TIMEOUT: Duration = Duration::from_secs(30);
    const MAX_IN_FLIGHT_REQUESTS: usize = 16;
    const LS_SETTLE_TIMEOUT: Duration = Duration::from_secs(2);
    const LS_SETTLE_POLL_INTERVAL: Duration = Duration::from_millis(50);
    const LS_REREGISTER_AFTER: Duration = Duration::from_millis(500);

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFURLCreateFromFileSystemRepresentation(
            allocator: *const c_void,
            buffer: *const u8,
            buf_len: isize,
            is_directory: u8,
        ) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSRegisterURL(in_url: *const c_void, in_update: u8) -> i32;
    }

    static LOAD_ICON_SERVICES: Once = Once::new();

    struct XpcErrorBlockEncoding;

    unsafe impl ManualBlockEncoding for XpcErrorBlockEncoding {
        type Arguments = (*mut NSError,);
        type Return = ();
        const ENCODING_CSTR: &'static CStr = cr#"v16@?0@"NSError"8"#;
    }

    struct GenerationReplyBlockEncoding;

    unsafe impl ManualBlockEncoding for GenerationReplyBlockEncoding {
        type Arguments = (*mut AnyObject,);
        type Return = ();
        const ENCODING_CSTR: &'static CStr = cr#"v16@?0@"ISGenerationResponse"8"#;
    }

    pub(super) fn ensure_icon_services_loaded() {
        LOAD_ICON_SERVICES.call_once(|| unsafe {
            let _ = libc::dlopen(
                ICON_SERVICES_PATH.as_ptr().cast(),
                libc::RTLD_LAZY | libc::RTLD_LOCAL,
            );
        });
    }

    pub(crate) fn current_bundle_info() -> Option<(PathBuf, String)> {
        let bundle = NSBundle::mainBundle();
        let bundle_id = bundle.bundleIdentifier()?.to_string();
        let bundle_path = bundle.bundlePath().to_string();
        if !crate::notifications::is_macos_app_bundle_info(
            Some(bundle_id.as_str()),
            Some(bundle_path.as_str()),
        ) {
            return None;
        }
        Some((PathBuf::from(bundle_path), bundle_id))
    }

    pub(crate) fn resolve_bundle_identifier(bundle_path: &Path) -> Option<String> {
        let plist_path = bundle_path.join("Contents").join("Info.plist");
        if let Ok(text) = std::fs::read_to_string(&plist_path) {
            if let Some(id) = super::extract_plist_string_value(&text, "CFBundleIdentifier") {
                let trimmed = id.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_owned());
                }
            }
        }
        let ns_path = NSString::from_str(&bundle_path.to_string_lossy());
        if let Some(bundle) = NSBundle::bundleWithPath(&ns_path) {
            if let Some(id) = bundle.bundleIdentifier() {
                let s = id.to_string();
                if !s.trim().is_empty() {
                    return Some(s);
                }
            }
        }
        NSBundle::mainBundle()
            .bundleIdentifier()
            .map(|id| id.to_string())
            .filter(|id| !id.trim().is_empty())
    }

    pub(crate) fn register_bundle_with_launch_services(bundle_path: &Path) -> i32 {
        let bytes = bundle_path.as_os_str().as_bytes();
        let cf_url = unsafe {
            CFURLCreateFromFileSystemRepresentation(
                std::ptr::null(),
                bytes.as_ptr(),
                bytes.len() as isize,
                1,
            )
        };
        if cf_url.is_null() {
            return -1;
        }
        let status = unsafe {
            let status = LSRegisterURL(cf_url, 1);
            CFRelease(cf_url);
            status
        };
        let ns_path = NSString::from_str(&bundle_path.to_string_lossy());
        NSWorkspace::sharedWorkspace().noteFileSystemChanged_(&ns_path);
        status
    }

    fn alloc_object(cls: &AnyClass) -> Allocated<AnyObject> {
        unsafe { msg_send![cls, alloc] }
    }

    fn make_bundle_identifier_icon(cls: &AnyClass, bundle_id: &str) -> Option<Retained<AnyObject>> {
        let alloc = alloc_object(cls);
        let ns_id = NSString::from_str(bundle_id);
        unsafe { msg_send![alloc, initWithBundleIdentifier: &*ns_id] }
    }

    fn make_bundle_url_icon(bundle_path: &Path) -> Option<Retained<AnyObject>> {
        let cls = AnyClass::get(c"ISBundleIcon")?;
        let responds: Bool =
            unsafe { msg_send![cls, instancesRespondToSelector: sel!(initWithBundleURL:)] };
        if !responds.as_bool() {
            return None;
        }
        let alloc = alloc_object(cls);
        let ns_path = NSString::from_str(&bundle_path.to_string_lossy());
        let ns_url = NSURL::fileURLWithPath_isDirectory(&ns_path, true);
        unsafe { msg_send![alloc, initWithBundleURL: &*ns_url] }
    }

    fn make_image_descriptor(
        cls: &AnyClass,
        size: f64,
        scale: f64,
        appearance: isize,
        variant: isize,
        shape: isize,
    ) -> Option<Retained<AnyObject>> {
        let alloc = alloc_object(cls);
        let desc: Option<Retained<AnyObject>> =
            unsafe { msg_send![alloc, initWithSize: NSSize::new(size, size), scale: scale] };
        let desc = desc?;
        unsafe {
            let _: () = msg_send![&*desc, setAppearance: appearance];
            if variant != 0 {
                let has_var: Bool =
                    msg_send![&*desc, respondsToSelector: sel!(setAppearanceVariant:)];
                if has_var.as_bool() {
                    let _: () = msg_send![&*desc, setAppearanceVariant: variant];
                }
            }
            if shape != 0 {
                let has_shape: Bool = msg_send![&*desc, respondsToSelector: sel!(setShape:)];
                if has_shape.as_bool() {
                    let _: () = msg_send![&*desc, setShape: shape];
                }
            }
        }
        Some(desc)
    }

    fn required_class(name: &CStr) -> Option<&'static AnyClass> {
        AnyClass::get(name)
    }

    fn url_matches_bundle_path(url: &NSURL, expected: &Path) -> bool {
        url.path()
            .is_some_and(|p| super::bundle_paths_match(Path::new(&p.to_string()), expected))
    }

    fn workspace_resolves_bundle_path(bundle_path: &Path, bundle_id: &str) -> bool {
        let ws = NSWorkspace::sharedWorkspace();
        let ns_id = NSString::from_str(bundle_id);
        let has_plural: Bool = unsafe {
            msg_send![&*ws, respondsToSelector: sel!(URLsForApplicationsWithBundleIdentifier:)]
        };
        if has_plural.as_bool() {
            let urls: Option<Retained<AnyObject>> = unsafe {
                msg_send![&*ws, URLsForApplicationsWithBundleIdentifier: &*ns_id]
            };
            let Some(urls) = urls else {
                return false;
            };
            let count: usize = unsafe { msg_send![&*urls, count] };
            for idx in 0..count {
                let url: *const NSURL = unsafe { msg_send![&*urls, objectAtIndex: idx] };
                if let Some(url_ref) = unsafe { url.as_ref() } {
                    if url_matches_bundle_path(url_ref, bundle_path) {
                        return true;
                    }
                }
            }
            return false;
        }
        let has_singular: Bool = unsafe {
            msg_send![&*ws, respondsToSelector: sel!(URLForApplicationWithBundleIdentifier:)]
        };
        if !has_singular.as_bool() {
            return false;
        }
        let url: Option<Retained<NSURL>> =
            unsafe { msg_send![&*ws, URLForApplicationWithBundleIdentifier: &*ns_id] };
        url.is_some_and(|u| url_matches_bundle_path(&u, bundle_path))
    }

    fn bundle_icon_resource_provider_ready(bid_cls: &AnyClass, bundle_id: &str) -> bool {
        let Some(bid_icon) = make_bundle_identifier_icon(bid_cls, bundle_id) else {
            return false;
        };
        let has_sel: Bool =
            unsafe { msg_send![&*bid_icon, respondsToSelector: sel!(makeResourceProvider)] };
        if !has_sel.as_bool() {
            return true;
        }
        let provider: Option<Retained<AnyObject>> =
            unsafe { msg_send![&*bid_icon, makeResourceProvider] };
        let Some(provider) = provider else {
            return false;
        };
        let desc: Option<Retained<NSString>> = unsafe { msg_send![&*provider, description] };
        desc.is_some_and(|s| !super::is_generic_resource_provider_description(&s.to_string()))
    }

    fn wait_for_launch_services_bundle_resolution(
        bundle_path: &Path,
        bundle_id: &str,
        bid_cls: &AnyClass,
    ) -> (i32, bool) {
        let mut ls_status = register_bundle_with_launch_services(bundle_path);
        if ls_status != 0 {
            return (ls_status, false);
        }
        let start = Instant::now();
        let deadline = start + LS_SETTLE_TIMEOUT;
        let mut reregistered = false;
        loop {
            if workspace_resolves_bundle_path(bundle_path, bundle_id)
                && bundle_icon_resource_provider_ready(bid_cls, bundle_id)
            {
                return (ls_status, true);
            }
            let now = Instant::now();
            if now >= deadline {
                return (ls_status, false);
            }
            if !reregistered && now.saturating_duration_since(start) >= LS_REREGISTER_AFTER {
                reregistered = true;
                ls_status = register_bundle_with_launch_services(bundle_path);
                if ls_status != 0 {
                    return (ls_status, false);
                }
            }
            std::thread::sleep(LS_SETTLE_POLL_INTERVAL.min(deadline.saturating_duration_since(now)));
        }
    }

    pub(crate) fn sync_bundle_icon_cache(
        bundle_path: &Path,
        bundle_id: &str,
    ) -> IconCacheSyncReport {
        autoreleasepool(|_| {
            ensure_icon_services_loaded();

            let (
                Some(bid_cls),
                Some(desc_cls),
                Some(req_cls),
                Some(mgr_cls),
            ) = (
                required_class(c"ISBundleIdentifierIcon"),
                required_class(c"ISImageDescriptor"),
                required_class(c"ISGenerationRequest"),
                required_class(c"ISIconManager"),
            )
            else {
                let ls_status = register_bundle_with_launch_services(bundle_path);
                return IconCacheSyncReport {
                    ls_status,
                    dispatched: 0,
                    completed: 0,
                    failed: 0,
                    timed_out: false,
                };
            };

            let (ls_status, ls_ready) =
                wait_for_launch_services_bundle_resolution(bundle_path, bundle_id, bid_cls);
            if !ls_ready {
                return IconCacheSyncReport {
                    ls_status,
                    dispatched: 0,
                    completed: 0,
                    failed: 1,
                    timed_out: ls_status == 0,
                };
            }

            let mut icons = Vec::with_capacity(2);
            if let Some(bid_icon) = make_bundle_identifier_icon(bid_cls, bundle_id) {
                icons.push(bid_icon);
            }
            if let Some(url_icon) = make_bundle_url_icon(bundle_path) {
                icons.push(url_icon);
            }
            if icons.is_empty() {
                return IconCacheSyncReport {
                    ls_status,
                    dispatched: 0,
                    completed: 0,
                    failed: 0,
                    timed_out: false,
                };
            }

            let manager: Option<Retained<AnyObject>> = unsafe { msg_send![mgr_cls, sharedInstance] };
            let connection: Option<Retained<AnyObject>> =
                manager.as_ref().and_then(|mgr| unsafe { msg_send![&**mgr, connection] });
            let Some(connection) = connection else {
                return IconCacheSyncReport {
                    ls_status,
                    dispatched: 0,
                    completed: 0,
                    failed: 0,
                    timed_out: false,
                };
            };

            let progress = Arc::new((Mutex::new((0usize, 0usize)), Condvar::new()));
            let transport_failed = Arc::new(AtomicBool::new(false));
            let err_progress = Arc::clone(&progress);
            let err_flag = Arc::clone(&transport_failed);
            let err_block =
                RcBlock::with_encoding::<_, _, _, XpcErrorBlockEncoding>(move |err: *mut NSError| {
                    if !err.is_null() {
                        let msg = unsafe { &*err }.localizedDescription().to_string();
                        eprintln!("[cairn-tauri] IconServices XPC error during icon sync: {msg}");
                    }
                    err_flag.store(true, Ordering::Release);
                    let (_, cvar) = &*err_progress;
                    cvar.notify_all();
                });

            let proxy: Option<Retained<AnyObject>> = unsafe {
                msg_send![&*connection, remoteObjectProxyWithErrorHandler: &*err_block]
            };
            let Some(proxy) = proxy else {
                return IconCacheSyncReport {
                    ls_status,
                    dispatched: 0,
                    completed: 0,
                    failed: 0,
                    timed_out: false,
                };
            };

            let deadline = Instant::now() + SYNC_TIMEOUT;
            let mut timed_out = false;
            let mut dispatched = 0usize;
            'outer: for icon in &icons {
                for &size in SIZE_BUCKETS {
                    for &(scale, appearance, variant, shape) in DESCRIPTOR_VARIANTS {
                        let (lock, cvar) = &*progress;
                        let mut counts = lock.lock().expect("icon cache sync mutex poisoned");
                        while dispatched.saturating_sub(counts.0 + counts.1) >= MAX_IN_FLIGHT_REQUESTS
                        {
                            if transport_failed.load(Ordering::Acquire) {
                                timed_out = true;
                                break 'outer;
                            }
                            let now = Instant::now();
                            if now >= deadline {
                                timed_out = true;
                                break 'outer;
                            }
                            let wait_res = cvar
                                .wait_timeout(counts, deadline.saturating_duration_since(now))
                                .expect("icon cache sync mutex poisoned");
                            counts = wait_res.0;
                            if wait_res.1.timed_out()
                                && dispatched.saturating_sub(counts.0 + counts.1)
                                    >= MAX_IN_FLIGHT_REQUESTS
                            {
                                timed_out = true;
                                break 'outer;
                            }
                        }
                        drop(counts);

                        let Some(desc) = make_image_descriptor(
                            desc_cls,
                            size,
                            scale,
                            appearance,
                            variant,
                            shape,
                        ) else {
                            continue;
                        };
                        let req: Option<Retained<AnyObject>> = unsafe { msg_send![req_cls, new] };
                        let Some(req) = req else {
                            continue;
                        };
                        unsafe {
                            let _: () = msg_send![&*req, setIcon: &**icon];
                            let _: () = msg_send![&*req, setImageDescriptor: &*desc];
                        }
                        dispatched += 1;
                        let reply_progress = Arc::clone(&progress);
                        let reply_block =
                            RcBlock::with_encoding::<_, _, _, GenerationReplyBlockEncoding>(
                                move |resp: *mut AnyObject| {
                                    let (lock, cvar) = &*reply_progress;
                                    let mut counts =
                                        lock.lock().expect("icon cache sync mutex poisoned");
                                    let valid = if resp.is_null() {
                                        false
                                    } else {
                                        let err: *const NSError = unsafe { msg_send![resp, error] };
                                        let data: *const AnyObject =
                                            unsafe { msg_send![resp, data] };
                                        let data_len: usize = if data.is_null() {
                                            0
                                        } else {
                                            unsafe { msg_send![data, length] }
                                        };
                                        err.is_null() && data_len > 0
                                    };
                                    if valid {
                                        counts.0 += 1;
                                    } else {
                                        counts.1 += 1;
                                    }
                                    cvar.notify_all();
                                },
                            );
                        unsafe {
                            let _: () = msg_send![
                                &*proxy,
                                generateImageWithRequest: &*req,
                                reply: &*reply_block
                            ];
                        }
                    }
                }
            }

            let (lock, cvar) = &*progress;
            let mut counts = lock.lock().expect("icon cache sync mutex poisoned");
            while !timed_out && counts.0 + counts.1 < dispatched {
                if transport_failed.load(Ordering::Acquire) {
                    timed_out = true;
                    break;
                }
                let now = Instant::now();
                if now >= deadline {
                    timed_out = true;
                    break;
                }
                let wait_res = cvar
                    .wait_timeout(counts, deadline.saturating_duration_since(now))
                    .expect("icon cache sync mutex poisoned");
                counts = wait_res.0;
                if wait_res.1.timed_out() && counts.0 + counts.1 < dispatched {
                    timed_out = true;
                    break;
                }
            }

            IconCacheSyncReport {
                ls_status,
                dispatched,
                completed: counts.0,
                failed: counts.1,
                timed_out,
            }
        })
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn is_transient_bundle_path(bundle_path: &Path) -> bool {
    let path_str = bundle_path.to_string_lossy();
    path_str.starts_with("/Volumes/") || path_str.contains("/AppTranslocation/")
}

pub(crate) fn sync_current_bundle_on_startup(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let app_handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let Some((bundle_path, bundle_id)) = macos::current_bundle_info() else {
                return;
            };
            if is_transient_bundle_path(&bundle_path) {
                return;
            }
            let current_fp = bundle_icon_fingerprint(&bundle_path, &bundle_id);
            let stored_fp = read_stored_fingerprint(&app_handle);
            if !should_sync_icon_cache(stored_fp.as_deref(), current_fp.as_deref()) {
                return;
            }
            let report = macos::sync_bundle_icon_cache(&bundle_path, &bundle_id);
            if report.succeeded() {
                if let Some(fp) = current_fp {
                    write_stored_fingerprint(&app_handle, &fp);
                }
            } else {
                eprintln!("[cairn-tauri] startup icon cache sync incomplete: {report:?}");
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub(crate) fn sync_bundle_after_update(app: &AppHandle, bundle_path: &Path) {
    #[cfg(target_os = "macos")]
    {
        if is_transient_bundle_path(bundle_path) {
            return;
        }
        let Some(bundle_id) = macos::resolve_bundle_identifier(bundle_path) else {
            return;
        };
        if !crate::notifications::is_macos_app_bundle_info(
            Some(bundle_id.as_str()),
            Some(&bundle_path.to_string_lossy()),
        ) {
            return;
        }
        let report = macos::sync_bundle_icon_cache(bundle_path, &bundle_id);
        if report.succeeded() {
            if let Some(fp) = bundle_icon_fingerprint(bundle_path, &bundle_id) {
                write_stored_fingerprint(app, &fp);
            }
        } else {
            eprintln!("[cairn-tauri] post-update icon cache sync incomplete: {report:?}");
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, bundle_path);
}

#[cfg(test)]
mod tests {
    use super::{
        bundle_icon_fingerprint, bundle_paths_match, extract_plist_string_value,
        is_generic_resource_provider_description, is_transient_bundle_path,
        should_sync_icon_cache, IconCacheSyncReport,
    };
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_scratch_dir(prefix: &str) -> PathBuf {
        let base = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        base.join(format!("{prefix}-{}-{nanos}", std::process::id()))
    }

    fn write_test_bundle_files(
        app_dir: &std::path::Path,
        bundle_id: &str,
        version: &str,
        icon_name: Option<&str>,
        icns: &[u8],
        assets_car: Option<&[u8]>,
    ) {
        let contents = app_dir.join("Contents");
        let macos_dir = contents.join("MacOS");
        let res_dir = contents.join("Resources");
        std::fs::create_dir_all(&macos_dir).expect("create MacOS dir");
        std::fs::create_dir_all(&res_dir).expect("create Resources dir");
        std::fs::write(res_dir.join("icon.icns"), icns).expect("write icon.icns");
        let assets_path = res_dir.join("Assets.car");
        match assets_car {
            Some(bytes) => std::fs::write(&assets_path, bytes).expect("write Assets.car"),
            None => {
                let _ = std::fs::remove_file(&assets_path);
            }
        }
        let icon_name_entry = icon_name
            .map(|name| format!("  <key>CFBundleIconName</key><string>{name}</string>\n"))
            .unwrap_or_default();
        let plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
             <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
             <plist version=\"1.0\"><dict>\n\
               <key>CFBundleExecutable</key><string>TestBin</string>\n\
               <key>CFBundleIdentifier</key><string>{bundle_id}</string>\n\
               <key>CFBundleShortVersionString</key><string>{version}</string>\n\
               <key>CFBundleVersion</key><string>{version}</string>\n\
               <key>CFBundleIconFile</key><string>icon.icns</string>\n\
             {icon_name_entry}\
             </dict></plist>\n"
        );
        std::fs::write(contents.join("Info.plist"), plist).expect("write Info.plist");
    }

    #[test]
    fn plist_extractor_reads_expected_string_keys() {
        let xml = "<dict><key>CFBundleIconFile</key>\n  <string>icon.icns</string><key>CFBundleIconName</key><string>Icon</string></dict>";
        assert_eq!(
            extract_plist_string_value(xml, "CFBundleIconFile").as_deref(),
            Some("icon.icns")
        );
        assert_eq!(
            extract_plist_string_value(xml, "CFBundleIconName").as_deref(),
            Some("Icon")
        );
        assert_eq!(extract_plist_string_value(xml, "MissingKey"), None);
    }

    #[test]
    fn bundle_icon_fingerprint_tracks_icns_assets_and_plist_icon_keys() {
        let root = unique_scratch_dir(".cairn-unit-icon-fp");
        let app_dir = root.join("Cairn.app");
        let bid = "com.xiechimon.cairn.test";

        write_test_bundle_files(&app_dir, bid, "0.1.7000", None, b"icns-v1", None);
        let fp_v1 = bundle_icon_fingerprint(&app_dir, bid).expect("v1 fingerprint");
        assert!(fp_v1.starts_with("v2:"), "expected v2 fingerprint schema, got {fp_v1}");

        write_test_bundle_files(&app_dir, bid, "0.1.7001", None, b"icns-v1", None);
        let fp_same_icon_new_ver =
            bundle_icon_fingerprint(&app_dir, bid).expect("same icon fingerprint");
        assert_eq!(fp_v1, fp_same_icon_new_ver);

        write_test_bundle_files(&app_dir, bid, "0.1.7001", None, b"icns-v2", None);
        let fp_new_icns = bundle_icon_fingerprint(&app_dir, bid).expect("changed icns");
        assert_ne!(fp_v1, fp_new_icns);

        write_test_bundle_files(&app_dir, bid, "0.1.7001", None, b"icns-v2", Some(b"car-v1"));
        let fp_with_car = bundle_icon_fingerprint(&app_dir, bid).expect("added Assets.car");
        assert_ne!(fp_new_icns, fp_with_car);

        write_test_bundle_files(
            &app_dir,
            bid,
            "0.1.7001",
            Some("Icon"),
            b"icns-v2",
            Some(b"car-v1"),
        );
        let fp_with_icon_name =
            bundle_icon_fingerprint(&app_dir, bid).expect("added CFBundleIconName");
        assert_ne!(fp_with_car, fp_with_icon_name);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn bundle_icon_fingerprint_rejects_non_app_paths_and_missing_info_plist() {
        let root = unique_scratch_dir(".cairn-unit-icon-invalid");
        let bad_dir = root.join("Cairn");
        std::fs::create_dir_all(bad_dir.join("Contents")).expect("create non-app dir");
        std::fs::write(bad_dir.join("Contents").join("Info.plist"), "<plist/>").unwrap();
        assert_eq!(bundle_icon_fingerprint(&bad_dir, "com.xiechimon.cairn"), None);

        let missing_plist_app = root.join("Missing.app");
        std::fs::create_dir_all(&missing_plist_app).expect("create app dir without Info.plist");
        assert_eq!(
            bundle_icon_fingerprint(&missing_plist_app, "com.xiechimon.cairn"),
            None
        );
        assert_eq!(bundle_icon_fingerprint(&bad_dir, "   "), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn should_sync_icon_cache_triggers_on_missing_or_mismatched_fingerprint_only() {
        assert!(should_sync_icon_cache(None, Some("v2:abc")));
        assert!(should_sync_icon_cache(Some("v1:old"), Some("v2:old")));
        assert!(should_sync_icon_cache(Some("v2:old"), Some("v2:new")));
        assert!(!should_sync_icon_cache(Some("v2:same"), Some("v2:same")));
        assert!(!should_sync_icon_cache(Some("v2:old"), None));
        assert!(!should_sync_icon_cache(None, None));

        let ok = IconCacheSyncReport {
            ls_status: 0,
            dispatched: 10,
            completed: 10,
            failed: 0,
            timed_out: false,
        };
        assert!(ok.succeeded());
        assert!(!IconCacheSyncReport {
            ls_status: -1,
            ..ok.clone()
        }
        .succeeded());
        assert!(!IconCacheSyncReport {
            failed: 1,
            completed: 9,
            ..ok
        }
        .succeeded());
    }

    #[test]
    fn transient_dmg_and_translocation_paths_are_excluded_from_ls_registration() {
        assert!(is_transient_bundle_path(std::path::Path::new(
            "/Volumes/Cairn/Cairn.app"
        )));
        assert!(is_transient_bundle_path(std::path::Path::new(
            "/private/var/folders/ab/cd/T/AppTranslocation/1234-ABCD/d/Cairn.app"
        )));
        assert!(!is_transient_bundle_path(std::path::Path::new(
            "/Applications/Cairn.app"
        )));
        assert!(!is_transient_bundle_path(std::path::Path::new(
            "/Users/alice/Applications/Cairn.app"
        )));
    }

    #[test]
    fn bundle_path_and_provider_checks_catch_generic_fallback() {
        let root = unique_scratch_dir(".cairn-unit-icon-path");
        let app_dir = root.join("Cairn.app");
        std::fs::create_dir_all(&app_dir).expect("create app dir");
        let same_with_dot = root.join(".").join("Cairn.app");
        let other_dir = root.join("Other.app");
        assert!(bundle_paths_match(&app_dir, &same_with_dot));
        assert!(!bundle_paths_match(&app_dir, &other_dir));

        let real_desc = "<ISRecordResourceProvider: 0x1> - { bundleID: com.xiechimon.cairn, URL: file:///Applications/Cairn.app/ } { CFBundleIconFile = \"icon.icns\"; }";
        let generic_desc = "<ISRecordResourceProvider: 0x2> - <_UTDeclaredTypeRecord 0x3> { UTTypeIconName = GenericApplicationIcon; }";
        let ut_only_desc = "<ISRecordResourceProvider: 0x4> - <_UTDeclaredTypeRecord 0x5> {}";
        assert!(!is_generic_resource_provider_description(real_desc));
        assert!(is_generic_resource_provider_description(generic_desc));
        assert!(is_generic_resource_provider_description(ut_only_desc));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "macos")]
    mod macos_repro {
        use super::*;
        use objc2::rc::{autoreleasepool, Allocated, Retained};
        use objc2::runtime::{AnyClass, AnyObject};
        use objc2::msg_send;
        use objc2_foundation::{NSSize, NSString};
        use std::ffi::c_void;
        use std::os::unix::ffi::OsStrExt;
        use std::process::Command;

        const LSREGISTER_PATH: &str =
            "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGImageGetWidth(image: *const c_void) -> usize;
            fn CGImageGetHeight(image: *const c_void) -> usize;
            fn CGColorSpaceCreateDeviceRGB() -> *const c_void;
            fn CGColorSpaceRelease(space: *const c_void);
            fn CGBitmapContextCreate(
                data: *mut c_void,
                width: usize,
                height: usize,
                bits_per_component: usize,
                bytes_per_row: usize,
                space: *const c_void,
                bitmap_info: u32,
            ) -> *const c_void;
            fn CGContextDrawImage(
                ctx: *const c_void,
                rect: objc2_foundation::NSRect,
                image: *const c_void,
            );
            fn CGBitmapContextGetData(ctx: *const c_void) -> *mut u8;
            fn CGContextRelease(ctx: *const c_void);
        }

        struct TempBundleGuard {
            root: PathBuf,
            app_path: PathBuf,
        }

        impl Drop for TempBundleGuard {
            fn drop(&mut self) {
                let _ = Command::new(LSREGISTER_PATH)
                    .arg("-u")
                    .arg(&self.app_path)
                    .output();
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        fn crc32(data: &[u8]) -> u32 {
            let mut crc = 0xffff_ffff_u32;
            for &b in data {
                crc ^= u32::from(b);
                for _ in 0..8 {
                    let mask = (crc & 1).wrapping_neg();
                    crc = (crc >> 1) ^ (0xedb8_8320 & mask);
                }
            }
            !crc
        }

        fn adler32(data: &[u8]) -> u32 {
            let mut s1 = 1u32;
            let mut s2 = 0u32;
            for &b in data {
                s1 = (s1 + u32::from(b)) % 65521;
                s2 = (s2 + s1) % 65521;
            }
            (s2 << 16) | s1
        }

        fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], payload: &[u8]) {
            out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            out.extend_from_slice(chunk_type);
            out.extend_from_slice(payload);
            let mut crc_input = Vec::with_capacity(4 + payload.len());
            crc_input.extend_from_slice(chunk_type);
            crc_input.extend_from_slice(payload);
            out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
        }

        fn encode_solid_rgba_png(size: u32, r: u8, g: u8, b: u8, a: u8) -> Vec<u8> {
            let row_len = 1 + (size as usize) * 4;
            let mut raw = Vec::with_capacity(row_len * (size as usize));
            for _ in 0..size {
                raw.push(0);
                for _ in 0..size {
                    raw.extend_from_slice(&[r, g, b, a]);
                }
            }
            let mut zlib = Vec::with_capacity(2 + raw.len() + 16);
            zlib.push(0x78);
            zlib.push(0x01);
            let mut offset = 0usize;
            while offset < raw.len() {
                let end = (offset + u16::MAX as usize).min(raw.len());
                let chunk = &raw[offset..end];
                let is_final = u8::from(end == raw.len());
                let len = chunk.len() as u16;
                zlib.push(is_final);
                zlib.extend_from_slice(&len.to_le_bytes());
                zlib.extend_from_slice(&(!len).to_le_bytes());
                zlib.extend_from_slice(chunk);
                offset = end;
            }
            zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

            let mut png = Vec::new();
            png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
            let mut ihdr = Vec::with_capacity(13);
            ihdr.extend_from_slice(&size.to_be_bytes());
            ihdr.extend_from_slice(&size.to_be_bytes());
            ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
            push_png_chunk(&mut png, b"IHDR", &ihdr);
            push_png_chunk(&mut png, b"IDAT", &zlib);
            push_png_chunk(&mut png, b"IEND", &[]);
            png
        }

        fn encode_solid_icns(r: u8, g: u8, b: u8) -> Vec<u8> {
            let png_128 = encode_solid_rgba_png(128, r, g, b, 255);
            let chunk_len = 8 + png_128.len();
            let total_len = 8 + chunk_len;
            let mut icns = Vec::with_capacity(total_len);
            icns.extend_from_slice(b"icns");
            icns.extend_from_slice(&(total_len as u32).to_be_bytes());
            icns.extend_from_slice(b"ic07");
            icns.extend_from_slice(&(chunk_len as u32).to_be_bytes());
            icns.extend_from_slice(&png_128);
            icns
        }

        fn sample_bundle_id_icon_rgba(
            bundle_id: &str,
            size: f64,
            scale: f64,
            appearance: isize,
            prepare: bool,
        ) -> (u8, u8, u8, u8) {
            crate::icon_cache::macos::ensure_icon_services_loaded();
            autoreleasepool(|_| {
                let bid_cls =
                    AnyClass::get(c"ISBundleIdentifierIcon").expect("ISBundleIdentifierIcon");
                let desc_cls = AnyClass::get(c"ISImageDescriptor").expect("ISImageDescriptor");
                let bid_alloc: Allocated<AnyObject> = unsafe { msg_send![bid_cls, alloc] };
                let ns_id = NSString::from_str(bundle_id);
                let icon: Retained<AnyObject> =
                    unsafe { msg_send![bid_alloc, initWithBundleIdentifier: &*ns_id] };

                let desc_alloc: Allocated<AnyObject> = unsafe { msg_send![desc_cls, alloc] };
                let desc: Retained<AnyObject> = unsafe {
                    msg_send![desc_alloc, initWithSize: NSSize::new(size, size), scale: scale]
                };
                unsafe {
                    let _: () = msg_send![&*desc, setAppearance: appearance];
                    if prepare {
                        let _: () = msg_send![&*icon, prepareImageForDescriptor: &*desc];
                    }
                }
                let is_img: Retained<AnyObject> =
                    unsafe { msg_send![&*icon, imageForDescriptor: &*desc] };
                let cg_image: *const c_void = unsafe { msg_send![&*is_img, CGImage] };
                assert!(!cg_image.is_null(), "CGImage returned null");

                let width = unsafe { CGImageGetWidth(cg_image) };
                let height = unsafe { CGImageGetHeight(cg_image) };
                assert!(width > 0 && height > 0);
                let color_space = unsafe { CGColorSpaceCreateDeviceRGB() };
                let ctx = unsafe {
                    CGBitmapContextCreate(
                        std::ptr::null_mut(),
                        width,
                        height,
                        8,
                        width * 4,
                        color_space,
                        1,
                    )
                };
                unsafe { CGColorSpaceRelease(color_space) };
                assert!(!ctx.is_null(), "CGBitmapContextCreate failed");

                let rect = objc2_foundation::NSRect::new(
                    objc2_foundation::NSPoint::new(0.0, 0.0),
                    NSSize::new(width as f64, height as f64),
                );
                unsafe { CGContextDrawImage(ctx, rect, cg_image) };
                let ptr = unsafe { CGBitmapContextGetData(ctx) };
                let sx = width / 2;
                let sy = height / 2;
                let offset = (sy * width + sx) * 4;
                let (r, g, b, a) = unsafe {
                    (
                        *ptr.add(offset),
                        *ptr.add(offset + 1),
                        *ptr.add(offset + 2),
                        *ptr.add(offset + 3),
                    )
                };
                unsafe { CGContextRelease(ctx) };
                (r, g, b, a)
            })
        }

        fn wait_for_cached_rgba<F>(
            bundle_id: &str,
            size: f64,
            scale: f64,
            appearance: isize,
            predicate: F,
        ) -> (u8, u8, u8, u8)
        where
            F: Fn(u8, u8, u8) -> bool,
        {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            loop {
                let rgba = sample_bundle_id_icon_rgba(bundle_id, size, scale, appearance, false);
                if rgba.3 > 200 && predicate(rgba.0, rgba.1, rgba.2) {
                    return rgba;
                }
                if std::time::Instant::now() >= deadline {
                    return rgba;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }

        fn copy_executable(dest: &std::path::Path) {
            std::fs::copy("/bin/echo", dest).expect("copy executable into test bundle");
            let mut perms = std::fs::metadata(dest).unwrap().permissions();
            std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
            std::fs::set_permissions(dest, perms).unwrap();
        }

        #[test]
        fn sync_evicts_stale_bundle_id_icon_cache_after_inplace_bundle_swap() {
            let root = unique_scratch_dir(".cairn-test-icon-sync");
            let app_path = root.join("TestIconSync.app");
            let guard = TempBundleGuard {
                root: root.clone(),
                app_path: app_path.clone(),
            };
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let bundle_id = format!("com.xiechimon.cairn.rusttest.{}.{nanos}", std::process::id());

            let white_icns = encode_solid_icns(242, 242, 236);
            write_test_bundle_files(&app_path, &bundle_id, "0.1.7000", None, &white_icns, None);
            copy_executable(&app_path.join("Contents/MacOS/TestBin"));

            let reg_v1 = crate::icon_cache::macos::register_bundle_with_launch_services(&app_path);
            assert_eq!(reg_v1, 0, "initial LSRegisterURL failed");

            let buckets = [
                (32.0, 2.0, 0),
                (32.0, 2.0, 1),
                (128.0, 2.0, 0),
                (128.0, 2.0, 1),
            ];
            for &(sz, sc, ap) in &buckets {
                let (r, g, b, a) = sample_bundle_id_icon_rgba(&bundle_id, sz, sc, ap, true);
                assert!(
                    a > 200 && r > 180 && g > 180 && b > 180,
                    "expected v1 opaque white cached icon at {sz}@{sc}x app={ap}, got ({r},{g},{b},{a})"
                );
                let (rw, gw, bw, aw) = wait_for_cached_rgba(&bundle_id, sz, sc, ap, |r, g, b| {
                    r > 180 && g > 180 && b > 180
                });
                assert!(
                    aw > 200 && rw > 180 && gw > 180 && bw > 180,
                    "expected v1 store unit flushed at {sz}@{sc}x app={ap}, got ({rw},{gw},{bw},{aw})"
                );
            }

            let new_stage = root.join("TestIconSync.app.new");
            let black_icns = encode_solid_icns(21, 22, 21);
            write_test_bundle_files(&new_stage, &bundle_id, "0.1.8360", None, &black_icns, None);
            copy_executable(&new_stage.join("Contents/MacOS/TestBin"));
            std::fs::remove_dir_all(&app_path).expect("remove v1 bundle");
            std::fs::rename(&new_stage, &app_path).expect("swap v2 bundle into place");
            let touch_c = std::ffi::CString::new(app_path.as_os_str().as_bytes()).unwrap();
            unsafe { libc::utimes(touch_c.as_ptr(), std::ptr::null()) };

            let (r_before, g_before, b_before, a_before) =
                sample_bundle_id_icon_rgba(&bundle_id, 128.0, 2.0, 0, false);
            assert!(
                a_before > 200 && r_before > 180 && g_before > 180 && b_before > 180,
                "expected stale opaque white icon before sync, got ({r_before},{g_before},{b_before},{a_before})"
            );

            let report = crate::icon_cache::macos::sync_bundle_icon_cache(&app_path, &bundle_id);
            assert!(report.succeeded(), "sync report failed: {report:?}");

            for &(sz, sc, ap) in &buckets {
                let (r, g, b, a) =
                    wait_for_cached_rgba(&bundle_id, sz, sc, ap, |r, g, b| r < 60 && g < 60 && b < 60);
                assert!(
                    a > 200 && r < 60 && g < 60 && b < 60,
                    "expected updated opaque black icon after sync at {sz}@{sc}x app={ap}, got ({r},{g},{b},{a})"
                );
            }

            drop(guard);
        }

        #[test]
        fn sync_refuses_to_poison_icon_cache_when_bundle_id_not_resolved_by_ls() {
            let root = unique_scratch_dir(".cairn-test-icon-unregistered");
            let app_path = root.join("TestIconUnreg.app");
            let guard = TempBundleGuard {
                root: root.clone(),
                app_path: app_path.clone(),
            };
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let real_bundle_id =
                format!("com.xiechimon.cairn.rusttest.real.{}.{nanos}", std::process::id());
            let unregistered_bundle_id = format!(
                "com.xiechimon.cairn.rusttest.missing.{}.{nanos}",
                std::process::id()
            );

            let black_icns = encode_solid_icns(21, 22, 21);
            write_test_bundle_files(
                &app_path,
                &real_bundle_id,
                "0.1.8554",
                None,
                &black_icns,
                None,
            );
            copy_executable(&app_path.join("Contents/MacOS/TestBin"));

            let report =
                crate::icon_cache::macos::sync_bundle_icon_cache(&app_path, &unregistered_bundle_id);
            assert!(
                !report.succeeded(),
                "expected sync to fail for unregistered bundle_id, got {report:?}"
            );
            assert_eq!(
                report.dispatched, 0,
                "expected no IconServices requests when LaunchServices has not resolved bundle_id, got {report:?}"
            );

            drop(guard);
        }
    }
}
