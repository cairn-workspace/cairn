use serde::{Deserialize, Serialize};
use crate::locale::HostProblem;
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;
use url::{Host, Url};

const STORE_FILE: &str = "cairn-host.json";
const HOSTS_KEY: &str = "hosts";
const LOCAL_ID: &str = "local";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHost {
    pub id: String,
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedHosts {
    pub active_id: String,
    pub remotes: Vec<RemoteHost>,
}

impl Default for PersistedHosts {
    fn default() -> Self {
        Self {
            active_id: LOCAL_ID.to_string(),
            remotes: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostConnection {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostStatus {
    pub active_id: String,
    pub connections: Vec<DesktopHostConnection>,
    pub resident_supported: bool,
    pub resident_installed: bool,
    pub attached_to_resident: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BootTarget {
    Local,
    Remote { id: String, url: String },
}

/// Why an address is not taken as a host. The words are in locale.rs (HostProblem::Address), in the app language.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressRefusal {
    NotAnAddress,
    /// Plain http to another computer.
    NotHttps,
}

// A page gets the clipboard, notifications and the microphone only in a secure context: https, or http on this
// computer (localhost, *.localhost, 127.0.0.0/8, [::1]). So a host is opened over https, and http only on loopback.
fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(domain)) => domain == "localhost" || domain.ends_with(".localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

pub fn validate_remote_url(raw: &str) -> Result<Url, AddressRefusal> {
    let parsed = Url::parse(raw.trim()).map_err(|_| AddressRefusal::NotAnAddress)?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(AddressRefusal::NotAnAddress);
    }
    if parsed.scheme() == "http" && !is_loopback(&parsed) {
        return Err(AddressRefusal::NotHttps);
    }
    Ok(parsed)
}

pub fn normalize_origin(raw: &str) -> Result<String, AddressRefusal> {
    let parsed = validate_remote_url(raw)?;
    Ok(parsed.to_string().trim_end_matches('/').to_string())
}

fn slug_for_remote(url: &str, existing: &[RemoteHost]) -> String {
    let parsed = Url::parse(url).ok();
    let base = parsed
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or("remote")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let prefix = if base.is_empty() {
        "remote".to_string()
    } else {
        format!("remote-{base}")
    };
    let mut candidate = prefix.clone();
    let mut n = 2usize;
    while candidate == LOCAL_ID || existing.iter().any(|r| r.id == candidate) {
        candidate = format!("{prefix}-{n}");
        n += 1;
    }
    candidate
}

pub fn load_persisted(app: &AppHandle) -> PersistedHosts {
    let Ok(store) = app.store(STORE_FILE) else {
        return PersistedHosts::default();
    };
    let mut persisted = store
        .get(HOSTS_KEY)
        .and_then(|val| serde_json::from_value::<PersistedHosts>(val).ok())
        .unwrap_or_default();
    if persisted.active_id != LOCAL_ID
        && !persisted.remotes.iter().any(|r| r.id == persisted.active_id)
    {
        persisted.active_id = LOCAL_ID.to_string();
    }
    persisted
}

pub fn save_persisted(app: &AppHandle, hosts: &PersistedHosts) -> Result<(), String> {
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    let value = serde_json::to_value(hosts).map_err(|e| e.to_string())?;
    store.set(HOSTS_KEY, value);
    store.save().map_err(|e| e.to_string())
}

pub fn status_from_persisted(hosts: &PersistedHosts) -> DesktopHostStatus {
    let mut connections = vec![DesktopHostConnection {
        id: LOCAL_ID.to_string(),
        kind: "local".to_string(),
        name: "Local".to_string(),
        url: None,
    }];
    for remote in &hosts.remotes {
        connections.push(DesktopHostConnection {
            id: remote.id.clone(),
            kind: "remote".to_string(),
            name: remote.name.clone(),
            url: Some(remote.url.clone()),
        });
    }
    DesktopHostStatus {
        active_id: hosts.active_id.clone(),
        connections,
        resident_supported: false,
        resident_installed: false,
        attached_to_resident: false,
    }
}

pub fn resolve_target(hosts: &PersistedHosts) -> BootTarget {
    if hosts.active_id != LOCAL_ID {
        if let Some(remote) = hosts.remotes.iter().find(|r| r.id == hosts.active_id) {
            return BootTarget::Remote {
                id: remote.id.clone(),
                url: remote.url.clone(),
            };
        }
    }
    BootTarget::Local
}

pub fn resolve_startup_target(app: &AppHandle) -> BootTarget {
    let hosts = load_persisted(app);
    resolve_target(&hosts)
}

#[tauri::command]
pub fn host_status(app: AppHandle) -> DesktopHostStatus {
    let hosts = load_persisted(&app);
    status_from_persisted(&hosts)
}

#[tauri::command]
pub fn host_add_remote(
    app: AppHandle,
    name: String,
    url: String,
) -> Result<DesktopHostStatus, String> {
    let origin = normalize_origin(&url).map_err(|refusal| HostProblem::Address(refusal).say(&app))?;
    let mut hosts = load_persisted(&app);
    let display_name = if name.trim().is_empty() {
        Url::parse(&origin)
            .ok()
            .and_then(|u| u.host_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "Remote".to_string())
    } else {
        name.trim().to_string()
    };

    if let Some(existing) = hosts.remotes.iter_mut().find(|r| r.url == origin) {
        existing.name = display_name;
    } else {
        let id = slug_for_remote(&origin, &hosts.remotes);
        hosts.remotes.push(RemoteHost {
            id,
            name: display_name,
            url: origin,
        });
    }
    save_persisted(&app, &hosts)?;
    Ok(status_from_persisted(&hosts))
}

#[tauri::command]
pub async fn host_remove_remote(
    app: AppHandle,
    id: String,
) -> Result<DesktopHostStatus, String> {
    if id == LOCAL_ID {
        return Err("Cannot remove the local host.".into());
    }
    let mut hosts = load_persisted(&app);
    let was_active = hosts.active_id == id;
    hosts.remotes.retain(|r| r.id != id);
    if was_active {
        hosts.active_id = LOCAL_ID.to_string();
    }
    save_persisted(&app, &hosts)?;
    if was_active {
        crate::sidecar::shutdown_all(&app);
        crate::sidecar::boot_host(&app, &BootTarget::Local).await?;
    }
    Ok(status_from_persisted(&hosts))
}

#[tauri::command]
pub async fn host_switch(app: AppHandle, id: String) -> Result<DesktopHostStatus, String> {
    let mut hosts = load_persisted(&app);
    let target = if id == LOCAL_ID {
        hosts.active_id = LOCAL_ID.to_string();
        BootTarget::Local
    } else {
        let remote = hosts
            .remotes
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| format!("Unknown host id '{id}'."))?;
        let origin =
            normalize_origin(&remote.url).map_err(|refusal| HostProblem::Address(refusal).say(&app))?;
        crate::sidecar::probe_remote_host(&origin)
            .await
            .map_err(|problem| problem.say(&app))?;
        hosts.active_id = remote.id.clone();
        BootTarget::Remote {
            id: remote.id,
            url: remote.url,
        }
    };
    save_persisted(&app, &hosts)?;
    crate::sidecar::shutdown_all(&app);
    crate::sidecar::boot_host(&app, &target).await?;
    Ok(status_from_persisted(&hosts))
}

#[tauri::command]
pub fn host_set_resident(app: AppHandle, _enabled: bool) -> DesktopHostStatus {
    let hosts = load_persisted(&app);
    status_from_persisted(&hosts)
}

#[tauri::command]
pub fn relaunch_app(app: AppHandle) {
    crate::sidecar::shutdown_all(&app);
    crate::awake::stop_awake(&app);
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remote_host_is_https_and_http_stays_on_this_computer() {
        assert!(validate_remote_url("https://cairn.example.com:8443").is_ok());
        assert!(validate_remote_url("https://gcloud-devbox.tailac09a9.ts.net:8443/").is_ok());
        for loopback in [
            "http://localhost:8787",
            "http://app.localhost:8787",
            "http://127.0.0.1:8787/",
            "http://127.9.9.9:8787",
            "http://[::1]:8787",
        ] {
            assert!(validate_remote_url(loopback).is_ok(), "{loopback}");
        }
        for remote in [
            "http://100.106.216.59:5174/",
            "http://192.168.1.20:8787",
            "http://studio-mac.tail4c2a.ts.net",
            "http://0.0.0.0:8787",
            "http://localhost.example.com",
        ] {
            assert_eq!(validate_remote_url(remote).unwrap_err(), AddressRefusal::NotHttps, "{remote}");
        }
        for not_an_address in ["ftp://example.com", "   ", "not a url", "https://"] {
            assert_eq!(
                validate_remote_url(not_an_address).unwrap_err(),
                AddressRefusal::NotAnAddress,
                "{not_an_address}"
            );
        }
    }

    #[test]
    fn default_status_is_local_only() {
        let persisted = PersistedHosts::default();
        let status = status_from_persisted(&persisted);
        assert_eq!(status.active_id, "local");
        assert_eq!(status.connections.len(), 1);
        assert_eq!(status.connections[0].kind, "local");
        assert!(!status.resident_supported);
    }

    #[test]
    fn resolves_persisted_active_remote_and_falls_back_to_local() {
        let mut persisted = PersistedHosts {
            active_id: "remote-gcloud".to_string(),
            remotes: vec![RemoteHost {
                id: "remote-gcloud".to_string(),
                name: "gcloud".to_string(),
                url: "http://100.106.216.59:5173".to_string(),
            }],
        };
        assert_eq!(
            resolve_target(&persisted),
            BootTarget::Remote {
                id: "remote-gcloud".to_string(),
                url: "http://100.106.216.59:5173".to_string(),
            }
        );

        persisted.active_id = "missing-remote".to_string();
        assert_eq!(resolve_target(&persisted), BootTarget::Local);
    }

    #[test]
    fn slug_avoids_collisions() {
        let existing = vec![RemoteHost {
            id: "remote-100-106-216-59".to_string(),
            name: "gcloud".to_string(),
            url: "http://100.106.216.59:5173".to_string(),
        }];
        assert_eq!(
            slug_for_remote("http://100.106.216.59:8788", &existing),
            "remote-100-106-216-59-2"
        );
    }
}
