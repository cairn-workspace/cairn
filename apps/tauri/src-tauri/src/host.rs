use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;
use url::Url;

const STORE_FILE: &str = "cairn-host.json";
const HOSTS_KEY: &str = "hosts";
const LOCAL_ID: &str = "local";
const DEVICE_TOKEN_PREFIX: &str = "cairn_dev_";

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
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub device_tokens: BTreeMap<String, String>,
}

impl Default for PersistedHosts {
    fn default() -> Self {
        Self {
            active_id: LOCAL_ID.to_string(),
            remotes: Vec::new(),
            device_tokens: BTreeMap::new(),
        }
    }
}

impl PersistedHosts {
    pub fn set_device_token(&mut self, origin: &str, token: &str) -> Result<(), String> {
        let key = origin_key(origin)?;
        let validated = validate_device_token(token)?;
        self.device_tokens.insert(key, validated);
        Ok(())
    }

    pub fn get_device_token(&self, origin: &str) -> Result<Option<String>, String> {
        let key = origin_key(origin)?;
        Ok(self.device_tokens.get(&key).cloned())
    }

    pub fn clear_device_token(&mut self, origin: &str) -> Result<bool, String> {
        let key = origin_key(origin)?;
        Ok(self.device_tokens.remove(&key).is_some())
    }

    pub fn remove_remote_by_id(&mut self, id: &str) -> Result<bool, String> {
        if id == LOCAL_ID {
            return Err("Cannot remove the local host.".into());
        }
        let was_active = self.active_id == id;
        for remote in self.remotes.iter().filter(|r| r.id == id) {
            if let Ok(key) = origin_key(&remote.url) {
                self.device_tokens.remove(&key);
            }
        }
        self.remotes.retain(|r| r.id != id);
        if was_active {
            self.active_id = LOCAL_ID.to_string();
        }
        Ok(was_active)
    }

    pub fn sanitize(&mut self) -> bool {
        let mut changed = false;
        for remote in &mut self.remotes {
            if let Ok(clean) = normalize_origin(&remote.url) {
                if remote.url != clean {
                    remote.url = clean;
                    changed = true;
                }
            }
        }
        let mut seen_urls: BTreeMap<String, String> = BTreeMap::new();
        let mut deduped = Vec::with_capacity(self.remotes.len());
        for remote in self.remotes.drain(..) {
            if let Some(kept_id) = seen_urls.get(&remote.url) {
                if self.active_id == remote.id {
                    self.active_id = kept_id.clone();
                }
                changed = true;
            } else {
                seen_urls.insert(remote.url.clone(), remote.id.clone());
                deduped.push(remote);
            }
        }
        self.remotes = deduped;
        if self.active_id != LOCAL_ID && !self.remotes.iter().any(|r| r.id == self.active_id) {
            self.active_id = LOCAL_ID.to_string();
            changed = true;
        }
        changed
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

pub fn validate_remote_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Remote host URL cannot be empty.".into());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL '{trimmed}': {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        scheme => return Err(format!("Unsupported URL scheme '{scheme}'; expected http or https.")),
    }
    if parsed.host_str().is_none() {
        return Err("Remote host URL must include a hostname.".into());
    }
    Ok(parsed)
}

pub fn origin_key(raw: &str) -> Result<String, String> {
    let parsed = validate_remote_url(raw)?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "Remote host URL must include a hostname.".to_string())?;
    let port_suffix = match parsed.port() {
        Some(port) => format!(":{port}"),
        None => String::new(),
    };
    Ok(format!("{}://{}{}", parsed.scheme(), host, port_suffix))
}

pub fn validate_device_token(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with(DEVICE_TOKEN_PREFIX) || trimmed.len() <= DEVICE_TOKEN_PREFIX.len() {
        return Err("Invalid paired device token.".into());
    }
    Ok(trimmed.to_string())
}

pub fn normalize_origin(raw: &str) -> Result<String, String> {
    origin_key(raw)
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
    if persisted.sanitize() {
        let _ = save_persisted(app, &persisted);
    }
    persisted
}

pub fn save_persisted(app: &AppHandle, hosts: &PersistedHosts) -> Result<(), String> {
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    let value = serde_json::to_value(hosts).map_err(|e| e.to_string())?;
    store.set(HOSTS_KEY, value);
    store.save().map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(app_data_dir) = app.path().app_data_dir() {
            let store_path = app_data_dir.join(STORE_FILE);
            if store_path.exists() {
                let _ = std::fs::set_permissions(
                    &store_path,
                    std::fs::Permissions::from_mode(0o600),
                );
            }
        }
    }
    Ok(())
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
    let origin = normalize_origin(&url)?;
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
    let mut hosts = load_persisted(&app);
    let was_active = hosts.remove_remote_by_id(&id)?;
    save_persisted(&app, &hosts)?;
    if was_active {
        crate::sidecar::shutdown_all(&app);
        crate::sidecar::boot_host(&app, &BootTarget::Local).await?;
    }
    Ok(status_from_persisted(&hosts))
}

#[tauri::command]
pub fn host_save_device_token(
    app: AppHandle,
    origin: String,
    token: String,
) -> Result<(), String> {
    let mut hosts = load_persisted(&app);
    hosts.set_device_token(&origin, &token)?;
    save_persisted(&app, &hosts)
}

#[tauri::command]
pub fn host_get_device_token(app: AppHandle, origin: String) -> Result<Option<String>, String> {
    let hosts = load_persisted(&app);
    hosts.get_device_token(&origin)
}

#[tauri::command]
pub fn host_clear_device_token(app: AppHandle, origin: String) -> Result<(), String> {
    let mut hosts = load_persisted(&app);
    if hosts.clear_device_token(&origin)? {
        save_persisted(&app, &hosts)?;
    }
    Ok(())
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
        let origin = normalize_origin(&remote.url)?;
        crate::sidecar::probe_remote_host(&origin).await?;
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
    fn validates_http_and_https_urls() {
        assert!(validate_remote_url("https://cairn.example.com:8443").is_ok());
        assert!(validate_remote_url("http://100.106.216.59:5173/").is_ok());
        assert!(validate_remote_url("ftp://example.com").is_err());
        assert!(validate_remote_url("   ").is_err());
        assert!(validate_remote_url("not a url").is_err());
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
            device_tokens: BTreeMap::new(),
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

    #[test]
    fn legacy_json_and_device_token_lifecycle() {
        let raw = r#"{"activeId":"remote-box","remotes":[{"id":"remote-box","name":"Remote","url":"https://cairn.example.com:8443/app"}]}"#;
        let mut hosts: PersistedHosts = serde_json::from_str(raw).unwrap();
        assert!(hosts.device_tokens.is_empty());
        assert!(hosts
            .set_device_token("https://cairn.example.com:8443", "invalid")
            .is_err());
        hosts
            .set_device_token(
                "https://cairn.example.com:8443/app/#pair",
                " cairn_dev_token12345 ",
            )
            .unwrap();
        assert_eq!(
            hosts
                .get_device_token("https://cairn.example.com:8443")
                .unwrap(),
            Some("cairn_dev_token12345".to_string())
        );
        assert!(hosts.remove_remote_by_id("remote-box").unwrap());
        assert_eq!(
            hosts
                .get_device_token("https://cairn.example.com:8443")
                .unwrap(),
            None
        );
    }

    #[test]
    fn normalize_origin_strips_pair_fragment_query_and_path() {
        assert_eq!(
            normalize_origin("https://cairn.example.com:8443/app/chat?foo=1#pair=secret-code")
                .unwrap(),
            "https://cairn.example.com:8443"
        );
        assert_eq!(
            normalize_origin("http://127.0.0.1:4173/#pair=abc123&env=e1").unwrap(),
            "http://127.0.0.1:4173"
        );
        assert_eq!(
            normalize_origin("https://cairn.example.com/").unwrap(),
            "https://cairn.example.com"
        );
    }

    #[test]
    fn sanitize_strips_persisted_pair_fragment_and_preserves_tokens() {
        let mut device_tokens = BTreeMap::new();
        device_tokens.insert(
            "https://cairn.example.com".to_string(),
            "cairn_dev_token_123".to_string(),
        );
        let mut persisted = PersistedHosts {
            active_id: "remote-dup".to_string(),
            remotes: vec![
                RemoteHost {
                    id: "remote-1".to_string(),
                    name: "Primary".to_string(),
                    url: "https://cairn.example.com/#pair=old-code".to_string(),
                },
                RemoteHost {
                    id: "remote-dup".to_string(),
                    name: "Duplicate".to_string(),
                    url: "https://cairn.example.com/chat?tab=1#pair=other-code".to_string(),
                },
            ],
            device_tokens,
        };
        assert!(persisted.sanitize());
        assert_eq!(persisted.remotes.len(), 1);
        assert_eq!(persisted.remotes[0].id, "remote-1");
        assert_eq!(persisted.remotes[0].url, "https://cairn.example.com");
        assert_eq!(persisted.active_id, "remote-1");
        assert_eq!(
            persisted
                .device_tokens
                .get("https://cairn.example.com")
                .map(String::as_str),
            Some("cairn_dev_token_123")
        );
        assert!(!persisted.sanitize());
    }
}
