use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;

static FALLBACK_NOTIFICATION_SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) fn notification_identifier(tag: Option<&str>) -> String {
    if let Some(trimmed) = tag.map(str::trim).filter(|s| !s.is_empty()) {
        return trimmed.to_owned();
    }
    let seq = FALLBACK_NOTIFICATION_SEQ.fetch_add(1, Ordering::Relaxed);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("cairn-{now_ms}-{seq}")
}

pub(crate) fn sanitize_navigation_href(href: Option<&str>) -> Option<String> {
    let trimmed = href?.trim();
    if trimmed.starts_with("/app") && !trimmed.contains('\r') && !trimmed.contains('\n') {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

pub(crate) fn is_macos_app_bundle_info(
    bundle_id: Option<&str>,
    bundle_path: Option<&str>,
) -> bool {
    let valid_id = bundle_id.is_some_and(|id| !id.trim().is_empty());
    let valid_bundle = bundle_path.is_some_and(|path| {
        std::path::Path::new(path)
            .extension()
            .and_then(|ext| ext.to_str())
            == Some("app")
    });
    valid_id && valid_bundle
}

fn emit_delivery_failed(app: &AppHandle, delivery_id: Option<&str>) {
    if let Some(id) = delivery_id.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = app.emit("cairn:notify-failed", id.to_owned());
    }
}

fn send_via_plugin(app: &AppHandle, title: &str, body: &str) -> Result<(), String> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| format!("Failed to show notification: {e}"))
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        emit_delivery_failed, is_macos_app_bundle_info, notification_identifier,
        sanitize_navigation_href,
    };
    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
    use objc2_foundation::{NSArray, NSBundle, NSDictionary, NSError, NSObject, NSString};
    use std::sync::OnceLock;
    use tauri::{AppHandle, Emitter};

    const UN_AUTHORIZATION_OPTIONS: usize = (1 << 0) | (1 << 1) | (1 << 2);
    const UN_PRESENTATION_OPTIONS: usize = (1 << 1) | (1 << 3) | (1 << 4);
    const UN_AUTHORIZATION_STATUS_DENIED: isize = 1;

    struct SendRetained(Retained<AnyObject>);
    unsafe impl Send for SendRetained {}
    unsafe impl Sync for SendRetained {}

    struct DelegateIvars {
        app: AppHandle,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "CairnUserNotificationDelegate"]
        #[ivars = DelegateIvars]
        struct CairnNotificationDelegate;

        impl CairnNotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &AnyObject,
                _notification: &AnyObject,
                completion_handler: &DynBlock<dyn Fn(usize)>,
            ) {
                completion_handler.call((UN_PRESENTATION_OPTIONS,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &AnyObject,
                response: &AnyObject,
                completion_handler: &DynBlock<dyn Fn()>,
            ) {
                let app = self.ivars().app.clone();
                let href = unsafe { extract_href_from_response(response) };
                crate::tray::focus_main_window(&app);
                if let Some(route) = sanitize_navigation_href(href.as_deref()) {
                    let _ = app.emit("cairn:navigate", route);
                }
                completion_handler.call(());
            }
        }
    );

    impl CairnNotificationDelegate {
        fn new(app: AppHandle) -> Retained<Self> {
            let this = Self::alloc().set_ivars(DelegateIvars { app });
            unsafe { msg_send![super(this), init] }
        }
    }

    struct DelegateSlot(Retained<CairnNotificationDelegate>);
    unsafe impl Send for DelegateSlot {}
    unsafe impl Sync for DelegateSlot {}

    static DELEGATE: OnceLock<DelegateSlot> = OnceLock::new();

    unsafe fn describe_ns_error(err: *mut NSError) -> String {
        if let Some(err_ref) = err.as_ref() {
            err_ref.localizedDescription().to_string()
        } else {
            "unknown error".to_owned()
        }
    }

    unsafe fn extract_href_from_response(response: &AnyObject) -> Option<String> {
        let notification: *const AnyObject = msg_send![response, notification];
        let notification = notification.as_ref()?;
        let request: *const AnyObject = msg_send![notification, request];
        let request = request.as_ref()?;
        let content: *const AnyObject = msg_send![request, content];
        let content = content.as_ref()?;
        let user_info: *const AnyObject = msg_send![content, userInfo];
        let user_info = user_info.as_ref()?;
        let key = NSString::from_str("href");
        let value: *const NSString = msg_send![user_info, objectForKey: &*key];
        value.as_ref().map(|s| s.to_string())
    }

    pub(super) fn has_macos_app_bundle() -> bool {
        let bundle = NSBundle::mainBundle();
        let bundle_id = bundle.bundleIdentifier().map(|id| id.to_string());
        let bundle_path = bundle.bundlePath().to_string();
        is_macos_app_bundle_info(bundle_id.as_deref(), Some(bundle_path.as_str()))
    }

    unsafe fn current_center() -> Result<Retained<AnyObject>, String> {
        let cls = AnyClass::get(c"UNUserNotificationCenter")
            .ok_or_else(|| "UNUserNotificationCenter class unavailable".to_owned())?;
        let center: Option<Retained<AnyObject>> = msg_send![cls, currentNotificationCenter];
        center.ok_or_else(|| "UNUserNotificationCenter returned nil".to_owned())
    }

    pub(super) fn ensure_delegate(app: &AppHandle) {
        if !has_macos_app_bundle() {
            return;
        }
        let slot = DELEGATE.get_or_init(|| DelegateSlot(CairnNotificationDelegate::new(app.clone())));
        unsafe {
            if let Ok(center) = current_center() {
                let delegate_obj: &AnyObject = slot.0.as_ref();
                let _: () = msg_send![&*center, setDelegate: delegate_obj];
            }
        }
    }

    pub(super) fn request_authorization_on_startup(app: &AppHandle) {
        if !has_macos_app_bundle() {
            return;
        }
        let app_clone = app.clone();
        unsafe {
            let Ok(center) = current_center() else {
                return;
            };
            let auth_block = RcBlock::new(move |granted: Bool, err: *mut NSError| {
                if !err.is_null() {
                    let msg = describe_ns_error(err);
                    eprintln!("[cairn-tauri] notification authorization request failed: {msg}");
                    return;
                }
                crate::presence::set_can_notify(&app_clone, granted.as_bool());
            });
            let _: () = msg_send![
                &*center,
                requestAuthorizationWithOptions: UN_AUTHORIZATION_OPTIONS,
                completionHandler: &*auth_block
            ];
        }
    }

    pub(super) fn refresh_authorization_status(app: &AppHandle) {
        if !has_macos_app_bundle() {
            return;
        }
        let app_clone = app.clone();
        unsafe {
            let Ok(center) = current_center() else {
                return;
            };
            let settings_block = RcBlock::new(move |settings: *const AnyObject| {
                if let Some(settings_ref) = settings.as_ref() {
                    let status: isize = msg_send![settings_ref, authorizationStatus];
                    crate::presence::set_can_notify(
                        &app_clone,
                        status != UN_AUTHORIZATION_STATUS_DENIED,
                    );
                }
            });
            let _: () = msg_send![
                &*center,
                getNotificationSettingsWithCompletionHandler: &*settings_block
            ];
        }
    }

    pub(super) fn dismiss_native(tag: &str) {
        let trimmed = tag.trim();
        if trimmed.is_empty() || !has_macos_app_bundle() {
            return;
        }
        unsafe {
            if let Ok(center) = current_center() {
                let id = NSString::from_str(trimmed);
                let ids = NSArray::from_slice(&[&*id]);
                let _: () = msg_send![&*center, removeDeliveredNotificationsWithIdentifiers: &*ids];
            }
        }
    }

    pub(super) fn send_native(
        app: &AppHandle,
        title: &str,
        body: &str,
        tag: Option<&str>,
        href: Option<&str>,
        delivery_id: Option<&str>,
    ) -> Result<(), String> {
        ensure_delegate(app);
        let id_str = notification_identifier(tag);
        let delivery_id_owned = delivery_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        unsafe {
            let center = current_center()?;
            let content_cls = AnyClass::get(c"UNMutableNotificationContent")
                .ok_or_else(|| "UNMutableNotificationContent class unavailable".to_owned())?;
            let content: Option<Retained<AnyObject>> = msg_send![content_cls, new];
            let content =
                content.ok_or_else(|| "Failed to allocate UNMutableNotificationContent".to_owned())?;

            let ns_title = NSString::from_str(title);
            let ns_body = NSString::from_str(body);
            let _: () = msg_send![&*content, setTitle: &*ns_title];
            let _: () = msg_send![&*content, setBody: &*ns_body];

            if let Some(sound_cls) = AnyClass::get(c"UNNotificationSound") {
                let sound: Option<Retained<AnyObject>> = msg_send![sound_cls, defaultSound];
                if let Some(sound) = sound {
                    let _: () = msg_send![&*content, setSound: &*sound];
                }
            }

            if let Some(route) = sanitize_navigation_href(href) {
                let key = NSString::from_str("href");
                let value = NSString::from_str(&route);
                let user_info = NSDictionary::from_slices(&[&*key], &[&*value]);
                let _: () = msg_send![&*content, setUserInfo: &*user_info];
            }

            let req_cls = AnyClass::get(c"UNNotificationRequest")
                .ok_or_else(|| "UNNotificationRequest class unavailable".to_owned())?;
            let id = NSString::from_str(&id_str);
            let request: Option<Retained<AnyObject>> = msg_send![
                req_cls,
                requestWithIdentifier: &*id,
                content: &*content,
                trigger: std::ptr::null::<AnyObject>()
            ];
            let request =
                request.ok_or_else(|| "Failed to create UNNotificationRequest".to_owned())?;

            let center_for_block = SendRetained(center.clone());
            let request_for_block = SendRetained(request);
            let app_for_block = app.clone();
            let id_for_block = id_str;
            let auth_block = RcBlock::new(move |granted: Bool, err: *mut NSError| {
                if !err.is_null() {
                    let msg = describe_ns_error(err);
                    eprintln!("[cairn-tauri] notification authorization error: {msg}");
                    emit_delivery_failed(&app_for_block, delivery_id_owned.as_deref());
                    return;
                }
                if !granted.as_bool() {
                    eprintln!("[cairn-tauri] notification permission denied by macOS");
                    crate::presence::set_can_notify(&app_for_block, false);
                    emit_delivery_failed(&app_for_block, delivery_id_owned.as_deref());
                    return;
                }
                crate::presence::set_can_notify(&app_for_block, true);
                let ns_id = NSString::from_str(&id_for_block);
                let ids = NSArray::from_slice(&[&*ns_id]);
                let _: () = msg_send![
                    &*center_for_block.0,
                    removeDeliveredNotificationsWithIdentifiers: &*ids
                ];
                let app_for_add = app_for_block.clone();
                let delivery_for_add = delivery_id_owned.clone();
                let add_block = RcBlock::new(move |add_err: *mut NSError| {
                    if !add_err.is_null() {
                        let msg = describe_ns_error(add_err);
                        eprintln!("[cairn-tauri] notification delivery failed: {msg}");
                        emit_delivery_failed(&app_for_add, delivery_for_add.as_deref());
                    }
                });
                let _: () = msg_send![
                    &*center_for_block.0,
                    addNotificationRequest: &*request_for_block.0,
                    withCompletionHandler: &*add_block
                ];
            });
            let _: () = msg_send![
                &*center,
                requestAuthorizationWithOptions: UN_AUTHORIZATION_OPTIONS,
                completionHandler: &*auth_block
            ];
        }
        Ok(())
    }
}

pub fn setup(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        macos::ensure_delegate(app);
        macos::request_authorization_on_startup(app);
        crate::icon_cache::sync_current_bundle_on_startup(app);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn refresh_authorization_status(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    macos::refresh_authorization_status(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn dismiss(app: &AppHandle, tag: &str) {
    let _ = app;
    #[cfg(target_os = "macos")]
    macos::dismiss_native(tag);
    #[cfg(not(target_os = "macos"))]
    let _ = tag;
}

pub fn send(
    app: &AppHandle,
    title: &str,
    body: &str,
    tag: Option<&str>,
    href: Option<&str>,
    delivery_id: Option<&str>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if macos::has_macos_app_bundle() {
        return macos::send_native(app, title, body, tag, href, delivery_id);
    }
    let _ = (tag, href);
    let result = send_via_plugin(app, title, body);
    if result.is_err() {
        emit_delivery_failed(app, delivery_id);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{is_macos_app_bundle_info, notification_identifier, sanitize_navigation_href};

    #[test]
    fn app_bundle_detection_requires_both_bundle_id_and_app_extension() {
        assert!(is_macos_app_bundle_info(
            Some("com.xiechimon.cairn"),
            Some("/Applications/Cairn.app")
        ));
        assert!(!is_macos_app_bundle_info(
            Some("com.xiechimon.cairn"),
            Some("/Users/alice/target/debug")
        ));
        assert!(!is_macos_app_bundle_info(
            None,
            Some("/Applications/Cairn.app")
        ));
        assert!(!is_macos_app_bundle_info(
            Some("   "),
            Some("/Applications/Cairn.app")
        ));
    }

    #[test]
    fn notification_identifier_preserves_tag_and_generates_unique_fallback() {
        assert_eq!(notification_identifier(Some("u1:todo-42")), "u1:todo-42");
        assert_eq!(notification_identifier(Some("  u1:chief-1  ")), "u1:chief-1");
        let a = notification_identifier(None);
        let b = notification_identifier(Some("   "));
        assert!(a.starts_with("cairn-"));
        assert!(b.starts_with("cairn-"));
        assert_ne!(a, b);
    }

    #[test]
    fn sanitize_navigation_href_only_allows_internal_app_paths() {
        assert_eq!(
            sanitize_navigation_href(Some("/app?thread=todo-1")),
            Some("/app?thread=todo-1".to_owned())
        );
        assert_eq!(
            sanitize_navigation_href(Some("/app?chief=chief-1")),
            Some("/app?chief=chief-1".to_owned())
        );
        assert_eq!(sanitize_navigation_href(Some("https://evil.example")), None);
        assert_eq!(sanitize_navigation_href(Some("/app\n/evil")), None);
        assert_eq!(sanitize_navigation_href(None), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn cargo_test_binary_is_not_treated_as_macos_app_bundle() {
        assert!(!super::macos::has_macos_app_bundle());
    }
}
