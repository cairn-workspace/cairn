use std::collections::BTreeMap;

pub(crate) fn domain_matches(cookie_domain: &str, allowed_domains: &[String]) -> bool {
    let normalized = cookie_domain.trim().trim_start_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    allowed_domains.iter().any(|allowed| {
        let target = allowed.trim().trim_start_matches('.').to_ascii_lowercase();
        !target.is_empty()
            && (normalized == target || normalized.ends_with(&format!(".{target}")))
    })
}

pub(crate) fn format_cookie_header(pairs: &[(String, String)]) -> String {
    let mut jar: BTreeMap<&str, &str> = BTreeMap::new();
    for (name, value) in pairs {
        let k = name.trim();
        let v = value.trim();
        if k.is_empty() || v.is_empty() {
            continue;
        }
        if k.chars().any(|c| c.is_control() || c == ';' || c == '=')
            || v.chars().any(|c| c.is_control() || c == ';')
        {
            continue;
        }
        jar.insert(k, v);
    }
    jar.into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

#[cfg(target_os = "macos")]
mod platform {
    use std::sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicUsize, Ordering},
    };

    use block2::RcBlock;
    use dispatch2::DispatchQueue;
    use nsh_platform_macos::objc2::{
        class, msg_send,
        rc::Retained,
        runtime::AnyObject,
    };
    use objc2_foundation::{NSArray, NSString};
    use tokio::sync::oneshot;

    use super::{domain_matches, format_cookie_header};

    #[link(name = "WebKit", kind = "framework")]
    unsafe extern "C" {}

    pub async fn get_for_domains(domains: Vec<String>) -> String {
        let (tx, rx) = oneshot::channel();
        DispatchQueue::main().exec_async(move || read_cookies(domains, tx));
        rx.await.unwrap_or_default()
    }

    pub async fn clear_for_domains(domains: Vec<String>) -> bool {
        let (tx, rx) = oneshot::channel();
        DispatchQueue::main().exec_async(move || delete_cookies(domains, tx));
        rx.await.unwrap_or(false)
    }

    fn default_cookie_store() -> Option<Retained<AnyObject>> {
        let store: Option<Retained<AnyObject>> =
            unsafe { msg_send![class!(WKWebsiteDataStore), defaultDataStore] };
        let store = store?;
        unsafe { msg_send![&*store, httpCookieStore] }
    }

    fn read_cookies(domains: Vec<String>, done: oneshot::Sender<String>) {
        let Some(cookie_store) = default_cookie_store() else {
            let _ = done.send(String::new());
            return;
        };
        let done = Arc::new(Mutex::new(Some(done)));
        let handler = RcBlock::new(move |cookies: *mut NSArray<AnyObject>| {
            let mut pairs = Vec::new();
            if !cookies.is_null() {
                let array: &NSArray<AnyObject> = unsafe { &*cookies };
                let count = array.count();
                for idx in 0..count {
                    let cookie = array.objectAtIndex(idx);
                    let domain: Option<Retained<NSString>> =
                        unsafe { msg_send![&*cookie, domain] };
                    let name: Option<Retained<NSString>> = unsafe { msg_send![&*cookie, name] };
                    let value: Option<Retained<NSString>> = unsafe { msg_send![&*cookie, value] };
                    if let (Some(domain), Some(name), Some(value)) = (domain, name, value) {
                        if domain_matches(&domain.to_string(), &domains) {
                            pairs.push((name.to_string(), value.to_string()));
                        }
                    }
                }
            }
            if let Some(tx) = done.lock().unwrap_or_else(PoisonError::into_inner).take() {
                let _ = tx.send(format_cookie_header(&pairs));
            }
        });
        let _: () = unsafe { msg_send![&*cookie_store, getAllCookies: &*handler] };
    }

    fn delete_cookies(domains: Vec<String>, done: oneshot::Sender<bool>) {
        let Some(cookie_store) = default_cookie_store() else {
            let _ = done.send(false);
            return;
        };
        let done = Arc::new(Mutex::new(Some(done)));
        let store_for_cb = cookie_store.clone();
        let handler = RcBlock::new(move |cookies: *mut NSArray<AnyObject>| {
            let mut targets: Vec<Retained<AnyObject>> = Vec::new();
            if !cookies.is_null() {
                let array: &NSArray<AnyObject> = unsafe { &*cookies };
                let count = array.count();
                for idx in 0..count {
                    let cookie = array.objectAtIndex(idx);
                    let domain: Option<Retained<NSString>> =
                        unsafe { msg_send![&*cookie, domain] };
                    if let Some(domain) = domain {
                        if domain_matches(&domain.to_string(), &domains) {
                            targets.push(cookie);
                        }
                    }
                }
            }
            if targets.is_empty() {
                if let Some(tx) = done.lock().unwrap_or_else(PoisonError::into_inner).take() {
                    let _ = tx.send(true);
                }
                return;
            }
            let remaining = Arc::new(AtomicUsize::new(targets.len()));
            for cookie in targets {
                let remaining = Arc::clone(&remaining);
                let done = Arc::clone(&done);
                let del_handler = RcBlock::new(move || {
                    if remaining.fetch_sub(1, Ordering::AcqRel) == 1 {
                        if let Some(tx) =
                            done.lock().unwrap_or_else(PoisonError::into_inner).take()
                        {
                            let _ = tx.send(true);
                        }
                    }
                });
                let _: () = unsafe {
                    msg_send![&*store_for_cb, deleteCookie: &*cookie, completionHandler: &*del_handler]
                };
            }
        });
        let _: () = unsafe { msg_send![&*cookie_store, getAllCookies: &*handler] };
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub async fn get_for_domains(_domains: Vec<String>) -> String {
        String::new()
    }

    pub async fn clear_for_domains(_domains: Vec<String>) -> bool {
        false
    }
}

pub use platform::{clear_for_domains, get_for_domains};

#[cfg(test)]
mod tests {
    use super::{domain_matches, format_cookie_header};

    #[test]
    fn matches_exact_and_subdomains_case_insensitively() {
        let allowed = vec!["doubao.com".to_string()];
        assert!(domain_matches(".doubao.com", &allowed));
        assert!(domain_matches("www.doubao.com", &allowed));
        assert!(domain_matches("ACCOUNTS.DOUBAO.COM", &allowed));
        assert!(!domain_matches("notdoubao.com", &allowed));
        assert!(!domain_matches("doubao.com.evil.org", &allowed));
        assert!(!domain_matches("", &allowed));
    }

    #[test]
    fn formats_and_sanitizes_cookie_pairs() {
        let header = format_cookie_header(&[
            ("sessionid".to_string(), "abc123".to_string()),
            ("sid_tt".to_string(), "xyz".to_string()),
            ("bad\nkey".to_string(), "1".to_string()),
            ("empty".to_string(), "   ".to_string()),
        ]);
        assert_eq!(header, "sessionid=abc123; sid_tt=xyz");
    }
}
