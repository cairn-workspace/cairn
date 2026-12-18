use crate::host_switch::{self, HostFile, Step, Transition, TransitionStep};
use crate::locale::HostProblem;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use url::{Host, Url};

pub const LOCAL_ID: &str = "local";
const DEVICE_TOKEN_PREFIX: &str = "cairn_dev_";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHost {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub url: String,
    /// Server environmentId from `/api/remote/descriptor` or `/api/remote/pair`, used to reuse device tokens across
    /// different URLs (e.g. Tailscale -> direct HTTPS) pointing at the same Cairn server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedHosts {
    pub active_id: String,
    pub remotes: Vec<RemoteHost>,
    /// The device token each paired host issued this app, by origin, so a restart or an app update signs back in.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub device_tokens: BTreeMap<String, String>,
    /// The device token each paired host issued this app, indexed by server environmentId, so switching the same
    /// server between URLs reuses the existing device token without relogin.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env_device_tokens: BTreeMap<String, String>,
}

impl Default for PersistedHosts {
    fn default() -> Self {
        Self {
            active_id: LOCAL_ID.to_string(),
            remotes: Vec::new(),
            device_tokens: BTreeMap::new(),
            env_device_tokens: BTreeMap::new(),
        }
    }
}

fn normalize_env_id(environment_id: Option<&str>) -> Option<String> {
    environment_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

impl PersistedHosts {
    #[allow(dead_code)]
    pub fn set_device_token(&mut self, origin: &str, token: &str) -> Result<(), String> {
        self.set_device_token_with_env(origin, token, None)
    }

    pub fn set_device_token_with_env(
        &mut self,
        origin: &str,
        token: &str,
        environment_id: Option<&str>,
    ) -> Result<(), String> {
        let key = origin_key(origin)?;
        let validated = validate_device_token(token)?;
        self.device_tokens.insert(key.clone(), validated.clone());
        if let Some(env_id) = normalize_env_id(environment_id) {
            self.env_device_tokens.insert(env_id.clone(), validated);
            for remote in &mut self.remotes {
                if origin_key(&remote.url).ok().as_deref() == Some(key.as_str()) {
                    remote.environment_id = Some(env_id.clone());
                }
            }
        }
        Ok(())
    }

    pub fn record_remote_environment_id(
        &mut self,
        origin: &str,
        environment_id: &str,
    ) -> Result<bool, String> {
        let key = origin_key(origin)?;
        let Some(env_id) = normalize_env_id(Some(environment_id)) else {
            return Ok(false);
        };
        let mut changed = false;
        for remote in &mut self.remotes {
            if origin_key(&remote.url).ok().as_deref() == Some(key.as_str())
                && remote.environment_id.as_deref() != Some(env_id.as_str())
            {
                remote.environment_id = Some(env_id.clone());
                changed = true;
            }
        }
        if !self.env_device_tokens.contains_key(&env_id) {
            if let Some(existing_token) = self.device_tokens.get(&key).cloned() {
                self.env_device_tokens.insert(env_id, existing_token);
                changed = true;
            }
        }
        Ok(changed)
    }

    #[allow(dead_code)]
    pub fn get_device_token(&self, origin: &str) -> Result<Option<String>, String> {
        self.get_device_token_with_env(origin, None)
    }

    pub fn get_device_token_with_env(
        &self,
        origin: &str,
        environment_id: Option<&str>,
    ) -> Result<Option<String>, String> {
        let key = origin_key(origin)?;
        if let Some(env_id) = normalize_env_id(environment_id) {
            if let Some(token) = self.env_device_tokens.get(&env_id) {
                return Ok(Some(token.clone()));
            }
            for remote in &self.remotes {
                if remote.environment_id.as_deref() == Some(env_id.as_str()) {
                    if let Ok(remote_key) = origin_key(&remote.url) {
                        if let Some(token) = self.device_tokens.get(&remote_key) {
                            return Ok(Some(token.clone()));
                        }
                    }
                }
            }
            let origin_env_mismatch = self.remotes.iter().any(|remote| {
                origin_key(&remote.url).ok().as_deref() == Some(key.as_str())
                    && remote
                        .environment_id
                        .as_deref()
                        .is_some_and(|saved_env| saved_env != env_id)
            });
            if origin_env_mismatch {
                return Ok(None);
            }
            return Ok(self.device_tokens.get(&key).cloned());
        }

        if let Some(token) = self.device_tokens.get(&key) {
            return Ok(Some(token.clone()));
        }
        for remote in &self.remotes {
            if origin_key(&remote.url).ok().as_deref() == Some(key.as_str()) {
                if let Some(env_id) = remote.environment_id.as_deref() {
                    if let Some(token) = self.env_device_tokens.get(env_id) {
                        return Ok(Some(token.clone()));
                    }
                }
            }
        }
        Ok(None)
    }

    #[allow(dead_code)]
    pub fn clear_device_token(&mut self, origin: &str) -> Result<bool, String> {
        self.clear_device_token_with_env(origin, None)
    }

    pub fn clear_device_token_with_env(
        &mut self,
        origin: &str,
        environment_id: Option<&str>,
    ) -> Result<bool, String> {
        let key = origin_key(origin)?;
        let mut removed = false;
        let mut cleared_tokens: Vec<String> = Vec::new();
        if let Some(token) = self.device_tokens.remove(&key) {
            cleared_tokens.push(token);
            removed = true;
        }
        let target_env = normalize_env_id(environment_id).or_else(|| {
            self.remotes.iter().find_map(|remote| {
                if origin_key(&remote.url).ok().as_deref() == Some(key.as_str()) {
                    remote.environment_id.clone()
                } else {
                    None
                }
            })
        });
        if let Some(env_id) = target_env {
            if let Some(token) = self.env_device_tokens.remove(&env_id) {
                cleared_tokens.push(token);
                removed = true;
            }
        }
        if !cleared_tokens.is_empty() {
            let before = self.device_tokens.len();
            self.device_tokens.retain(|_, v| !cleared_tokens.contains(v));
            if self.device_tokens.len() != before {
                removed = true;
            }
        }
        Ok(removed)
    }

    /// Forgets a saved host and the device token it issued; returns whether it was the active host, which is then this
    /// computer.
    pub fn remove_remote_by_id(&mut self, id: &str) -> Result<bool, String> {
        if id == LOCAL_ID {
            return Err("Cannot remove the local host.".into());
        }
        let was_active = self.active_id == id;
        let mut removed_envs: Vec<String> = Vec::new();
        for remote in self.remotes.iter().filter(|r| r.id == id) {
            if let Ok(key) = origin_key(&remote.url) {
                self.device_tokens.remove(&key);
            }
            if let Some(env_id) = remote.environment_id.clone() {
                removed_envs.push(env_id);
            }
        }
        self.remotes.retain(|r| r.id != id);
        for env_id in removed_envs {
            let still_referenced = self
                .remotes
                .iter()
                .any(|remote| remote.environment_id.as_deref() == Some(env_id.as_str()));
            if !still_referenced {
                self.env_device_tokens.remove(&env_id);
            }
        }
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
            if remote.name != remote.url {
                remote.name = remote.url.clone();
                changed = true;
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

/// scheme://host[:port] of a host address: the key its device token is saved under.
pub fn origin_key(raw: &str) -> Result<String, String> {
    normalize_origin(raw).map_err(|_| "Invalid host origin.".to_string())
}

pub fn validate_device_token(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with(DEVICE_TOKEN_PREFIX) || trimmed.len() <= DEVICE_TOKEN_PREFIX.len() {
        return Err("Invalid paired device token.".into());
    }
    Ok(trimmed.to_string())
}

/// scheme://host[:port] of a host address, without the path, query or one-time #pair fragment it was entered with.
pub fn normalize_origin(raw: &str) -> Result<String, AddressRefusal> {
    let parsed = validate_remote_url(raw)?;
    let host = parsed.host_str().ok_or(AddressRefusal::NotAnAddress)?;
    let port_suffix = match parsed.port() {
        Some(port) => format!(":{port}"),
        None => String::new(),
    };
    Ok(format!("{}://{}{}", parsed.scheme(), host, port_suffix))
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

fn load_hosts(app: &AppHandle) -> Result<(PathBuf, HostFile), String> {
    let path = host_switch::host_file_path(app)?;
    let file = host_switch::load(&path);
    Ok((path, file))
}

pub fn status_from_persisted(hosts: &PersistedHosts) -> DesktopHostStatus {
    let mut connections = vec![DesktopHostConnection {
        id: LOCAL_ID.to_string(),
        kind: "local".to_string(),
        name: "Local".to_string(),
        url: None,
    }];
    for remote in &hosts.remotes {
        let origin = normalize_origin(&remote.url).unwrap_or_else(|_| remote.url.clone());
        connections.push(DesktopHostConnection {
            id: remote.id.clone(),
            kind: "remote".to_string(),
            name: origin.clone(),
            url: Some(origin),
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

impl BootTarget {
    fn is_local(&self) -> bool {
        matches!(self, BootTarget::Local)
    }

    fn origin(&self) -> Option<String> {
        match self {
            BootTarget::Local => None,
            BootTarget::Remote { url, .. } => normalize_origin(url).ok(),
        }
    }
}

fn display_name(app: &AppHandle, hosts: &PersistedHosts, id: &str) -> String {
    match hosts.remotes.iter().find(|r| r.id == id) {
        Some(remote) => normalize_origin(&remote.url).unwrap_or_else(|_| remote.url.clone()),
        None => crate::locale::copy(crate::locale::current(app)).boot_local.to_string(),
    }
}

fn transition_view(
    app: &AppHandle,
    hosts: &PersistedHosts,
    from_id: &str,
    target: &BootTarget,
    switching: bool,
    plan: &[Step],
    started_at_ms: u64,
) -> Transition {
    let locale = crate::locale::current(app);
    let to_id = match target {
        BootTarget::Local => LOCAL_ID,
        BootTarget::Remote { id, .. } => id.as_str(),
    };
    let host_name = display_name(app, hosts, to_id);
    let from_name = display_name(app, hosts, from_id);
    let steps = plan
        .iter()
        .map(|step| {
            let (label, waiting) =
                crate::locale::step_words(locale, *step, &host_name, &from_name, from_id == LOCAL_ID);
            TransitionStep { key: step.key(), label, waiting }
        })
        .collect();
    Transition {
        switching,
        title: crate::locale::transition_title(locale, switching, &host_name),
        host_name,
        host_origin: target.origin(),
        steps,
        current: 0,
        started_at_ms,
        step_started_at_ms: host_switch::now_ms(),
        seconds: crate::locale::copy(locale).boot_seconds.to_string(),
    }
}

/// Runs `plan` toward `target`. While a change is under way its step is written to the host file before the step runs.
/// Returns the step that failed and why.
async fn run_steps(
    app: &AppHandle,
    path: &Path,
    file: &mut HostFile,
    target: &BootTarget,
    plan: &[Step],
) -> Result<(), (Step, HostProblem)> {
    for &step in plan {
        if file.journal.is_some() {
            file.advance(step);
            host_switch::save(path, file).map_err(|err| {
                eprintln!("[cairn-tauri] saving the host change: {err}");
                (step, HostProblem::NotOpened(target.origin().unwrap_or_default()))
            })?;
        }
        host_switch::step(app, step);
        match step {
            Step::Probe => {
                let origin = target.origin().ok_or((step, HostProblem::LocalDidNotStart))?;
                crate::sidecar::probe_remote_host(&origin).await.map_err(|p| (step, p))?;
                if let Some(env_id) = fetch_remote_environment_id(&origin).await {
                    if file.hosts.record_remote_environment_id(&origin, &env_id).unwrap_or(false) {
                        let _ = host_switch::save(path, file);
                    }
                }
            }
            Step::Save => {}
            Step::Stop => {
                crate::sidecar::shutdown_all(app);
                if let Err(err) = host_switch::show_shell_page(app).await {
                    eprintln!("[cairn-tauri] {err}");
                }
            }
            Step::Start => {
                let origin = crate::sidecar::start_local(app).await.map_err(|p| (step, p))?;
                host_switch::set_origin(app, &origin);
            }
            Step::Open => crate::sidecar::open_host(app, target).await.map_err(|p| (step, p))?,
        }
    }
    Ok(())
}

fn record_problem(app: &AppHandle, target: &BootTarget, problem: &HostProblem) -> String {
    let message = problem.say(app);
    let (active_id, host_url) = match target {
        BootTarget::Local => (LOCAL_ID.to_string(), None),
        BootTarget::Remote { id, url } => (id.clone(), Some(url.clone())),
    };
    crate::sidecar::record_boot_error(
        app,
        crate::sidecar::BootErrorPayload { message: message.clone(), active_id, host_url },
    );
    message
}

/// Opens the active host: at launch and on 重试. A change the last run left unfinished is finished here, its seconds
/// still counted from the press of 更换.
pub async fn boot_active(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<host_switch::TransitionState>();
    let _turn = state.turns.open().await;
    let (path, mut file) = load_hosts(app)?;
    let resumed = file.resume();
    if resumed.is_some() {
        host_switch::save(&path, &file)?;
    }
    let target = resolve_target(&file.hosts);
    let plan = host_switch::boot_steps(target.is_local());
    let from = file.hosts.active_id.clone();
    let started_at_ms = resumed.unwrap_or_else(host_switch::now_ms);
    let view = transition_view(app, &file.hosts, &from, &target, resumed.is_some(), &plan, started_at_ms);
    crate::sidecar::clear_boot_error(app);
    crate::sidecar::shutdown_all(app);
    host_switch::begin(app, view, plan.clone());
    match run_steps(app, &path, &mut file, &target, &plan).await {
        Ok(()) => Ok(()),
        Err((_, problem)) => {
            host_switch::end(app);
            Err(record_problem(app, &target, &problem))
        }
    }
}

/// The host's page has loaded: the change that brought it there is done.
pub fn finish_change(app: &AppHandle) {
    let Ok((path, mut file)) = load_hosts(app) else { return };
    if file.journal.is_some() {
        file.finish();
        if let Err(err) = host_switch::save(&path, &file) {
            eprintln!("[cairn-tauri] finishing the host change: {err}");
        }
    }
}

#[tauri::command]
pub fn host_transition(app: AppHandle) -> Option<Transition> {
    host_switch::current(&app)
}

#[tauri::command]
pub fn host_status(app: AppHandle) -> Result<DesktopHostStatus, String> {
    let (_, file) = load_hosts(&app)?;
    Ok(status_from_persisted(&file.hosts))
}

// Saving or removing a host waits for a change under way, which keeps its own copy of the host file and writes it
// at every step.
#[tauri::command]
pub async fn host_add_remote(
    app: AppHandle,
    name: Option<String>,
    url: String,
) -> Result<DesktopHostStatus, String> {
    let _ = name;
    let origin = normalize_origin(&url).map_err(|refusal| HostProblem::Address(refusal).say(&app))?;
    let state = app.state::<host_switch::TransitionState>();
    let _turn = state.turns.open().await;
    let (path, mut file) = load_hosts(&app)?;

    let remotes = &mut file.hosts.remotes;
    if let Some(existing) = remotes.iter_mut().find(|r| r.url == origin) {
        existing.name = origin.clone();
    } else {
        let id = slug_for_remote(&origin, remotes);
        remotes.push(RemoteHost {
            id,
            name: origin.clone(),
            url: origin,
            environment_id: None,
        });
    }
    host_switch::save(&path, &file)?;
    Ok(status_from_persisted(&file.hosts))
}

#[tauri::command]
pub async fn host_remove_remote(
    app: AppHandle,
    id: String,
) -> Result<DesktopHostStatus, String> {
    let (was_active, status) = {
        let state = app.state::<host_switch::TransitionState>();
        let _turn = state.turns.open().await;
        let (path, mut file) = load_hosts(&app)?;
        let was_active = file.hosts.remove_remote_by_id(&id)?;
        host_switch::save(&path, &file)?;
        (was_active, status_from_persisted(&file.hosts))
    };
    if was_active {
        boot_active(&app).await?;
    }
    Ok(status)
}

// Saving or clearing a device token waits for a change under way, like saving a host; reading one does not.
#[tauri::command]
pub async fn host_save_device_token(
    app: AppHandle,
    origin: String,
    token: String,
    environment_id: Option<String>,
) -> Result<(), String> {
    let state = app.state::<host_switch::TransitionState>();
    let _turn = state.turns.open().await;
    let (path, mut file) = load_hosts(&app)?;
    file.hosts.set_device_token_with_env(&origin, &token, environment_id.as_deref())?;
    host_switch::save(&path, &file)
}

// Pairing from the dialog goes through the shell: the page's origin is this computer's service, which the new host
// answers with no CORS headers. The device token the host issues is saved here, so the app opens signed in.
#[tauri::command]
pub async fn host_pair_remote(
    app: AppHandle,
    origin: String,
    code: String,
    environment_id: Option<String>,
    name: String,
) -> Result<String, String> {
    let origin = normalize_origin(&origin).map_err(|refusal| HostProblem::Address(refusal).say(&app))?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("the pairing client: {e}"))?;
    let response = pair_request(&client, &origin, &code, environment_id.as_deref(), &name)
        .send()
        .await
        .map_err(|e| format!("cannot reach {origin}: {e}"))?;
    let status = response.status();
    if status.as_u16() == 401 {
        return Err("The pairing code is invalid or expired.".into());
    }
    if !status.is_success() {
        return Err(format!("pairing failed: {}", status.as_u16()));
    }
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("pairing failed: unreadable answer: {e}"))?;
    let token = pair_response_token(&body)?;
    let resolved_env = pair_response_environment_id(&body).or(environment_id);
    let state = app.state::<host_switch::TransitionState>();
    let _turn = state.turns.open().await;
    let (path, mut file) = load_hosts(&app)?;
    file.hosts.set_device_token_with_env(&origin, &token, resolved_env.as_deref())?;
    host_switch::save(&path, &file)?;
    Ok(token)
}

// The host takes a pairing only with the proof header its own pages send (BROWSER_AUTH_HEADER in
// packages/shared/src/remote-access.ts); without it the pair route answers 403.
fn pair_request(
    client: &reqwest::Client,
    origin: &str,
    code: &str,
    environment_id: Option<&str>,
    name: &str,
) -> reqwest::RequestBuilder {
    client
        .post(format!("{origin}/api/remote/pair"))
        .header("x-cairn-browser-auth", "1")
        .json(&serde_json::json!({ "code": code, "name": name, "environmentId": environment_id }))
}

fn pair_response_token(body: &serde_json::Value) -> Result<String, String> {
    let raw = body
        .get("token")
        .and_then(|value| value.as_str())
        .ok_or_else(|| "pairing failed: no token".to_string())?;
    validate_device_token(raw)
}

fn pair_response_environment_id(body: &serde_json::Value) -> Option<String> {
    normalize_env_id(body.get("environmentId").and_then(|value| value.as_str()))
}

async fn fetch_remote_environment_id(origin: &str) -> Option<String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .ok()?;
    let response = client
        .get(format!("{origin}/api/remote/descriptor"))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body: serde_json::Value = response.json().await.ok()?;
    pair_response_environment_id(&body)
}

#[tauri::command]
pub fn host_get_device_token(
    app: AppHandle,
    origin: String,
    environment_id: Option<String>,
) -> Result<Option<String>, String> {
    let (_, file) = load_hosts(&app)?;
    file.hosts.get_device_token_with_env(&origin, environment_id.as_deref())
}

#[tauri::command]
pub async fn host_clear_device_token(
    app: AppHandle,
    origin: String,
    environment_id: Option<String>,
) -> Result<(), String> {
    let state = app.state::<host_switch::TransitionState>();
    let _turn = state.turns.open().await;
    let (path, mut file) = load_hosts(&app)?;
    if file.hosts.clear_device_token_with_env(&origin, environment_id.as_deref())? {
        host_switch::save(&path, &file)?;
    }
    Ok(())
}

/// 更换: the steps of `host_switch::switch_steps`, each shown and written to disk before it runs. A remote host that
/// cannot be reached leaves the app where it was; a failure after the old host stopped shows on the startup page,
/// where 重试 finishes the change. `pressed_at_ms`: when the owner pressed 更换 (before pairing or moving data in the
/// dialog), so the seconds shown and the times logged start there.
#[tauri::command]
pub async fn host_switch(
    app: AppHandle,
    id: String,
    pressed_at_ms: Option<u64>,
) -> Result<DesktopHostStatus, String> {
    let state = app.state::<host_switch::TransitionState>();
    let Some(_turn) = state.turns.change_to(&id).await else {
        eprintln!("[cairn-tauri] a change to {id} is already under way; this press joins it");
        return host_status(app.clone());
    };
    let (path, mut file) = load_hosts(&app)?;
    let target = if id == LOCAL_ID {
        BootTarget::Local
    } else {
        let remote = file
            .hosts
            .remotes
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| format!("Unknown host id '{id}'."))?;
        validate_remote_url(&remote.url).map_err(|refusal| HostProblem::Address(refusal).say(&app))?;
        BootTarget::Remote { id: remote.id, url: remote.url }
    };
    let plan = host_switch::switch_steps(target.is_local());
    let now = host_switch::now_ms();
    let started_at_ms = pressed_at_ms.filter(|at| *at <= now).unwrap_or(now);
    if started_at_ms < now {
        eprintln!("[cairn-tauri] host change reached the shell {} ms after 更换", now - started_at_ms);
    }
    let from = file.hosts.active_id.clone();
    let view = transition_view(&app, &file.hosts, &from, &target, true, &plan, started_at_ms);
    file.begin(&id, plan[0], started_at_ms);
    host_switch::save(&path, &file)?;
    host_switch::begin(&app, view, plan.clone());
    match run_steps(&app, &path, &mut file, &target, &plan).await {
        Ok(()) => Ok(status_from_persisted(&file.hosts)),
        Err((step, problem)) => {
            host_switch::end(&app);
            if step == Step::Probe {
                file.abandon();
                host_switch::save(&path, &file)?;
                return Err(problem.say(&app));
            }
            Err(record_problem(&app, &target, &problem))
        }
    }
}

#[tauri::command]
pub fn host_set_resident(app: AppHandle, _enabled: bool) -> Result<DesktopHostStatus, String> {
    host_status(app)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pairing_request_carries_the_proof_the_host_requires() {
        let client = reqwest::Client::new();
        let request = pair_request(&client, "http://127.0.0.1:8572", "c0de", Some("env"), "mini")
            .build()
            .unwrap();
        let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
        assert_eq!(request.url().as_str(), "http://127.0.0.1:8572/api/remote/pair");
        assert_eq!(header("x-cairn-browser-auth"), Some("1"));
        assert_eq!(header("content-type"), Some("application/json"));
    }

    #[test]
    fn a_pairing_answer_yields_its_device_token_or_says_none() {
        let ok = serde_json::json!({ "token": "cairn_dev_abc", "deviceId": "d1" });
        assert_eq!(pair_response_token(&ok).unwrap(), "cairn_dev_abc");
        assert!(pair_response_token(&serde_json::json!({ "deviceId": "d1" })).is_err());
        assert!(pair_response_token(&serde_json::json!({ "token": "nope" })).is_err());
    }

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
                environment_id: None,
            }],
            device_tokens: BTreeMap::new(),
            env_device_tokens: BTreeMap::new(),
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
            environment_id: None,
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
                    environment_id: None,
                },
                RemoteHost {
                    id: "remote-dup".to_string(),
                    name: "Duplicate".to_string(),
                    url: "https://cairn.example.com/chat?tab=1#pair=other-code".to_string(),
                    environment_id: None,
                },
            ],
            device_tokens,
            env_device_tokens: BTreeMap::new(),
        };
        assert!(persisted.sanitize());
        assert_eq!(persisted.remotes.len(), 1);
        assert_eq!(persisted.remotes[0].id, "remote-1");
        assert_eq!(persisted.remotes[0].url, "https://cairn.example.com");
        assert_eq!(persisted.remotes[0].name, "https://cairn.example.com");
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

    #[test]
    fn legacy_remote_alias_is_replaced_by_pure_origin_in_status_and_sanitize() {
        let raw = r#"{"activeId":"remote-tw","remotes":[{"id":"remote-tw","name":"Cairn 台湾直连","url":"https://34-80-166-223.sslip.io/app"}]}"#;
        let mut hosts: PersistedHosts = serde_json::from_str(raw).unwrap();
        let status = status_from_persisted(&hosts);
        assert_eq!(status.connections[1].name, "https://34-80-166-223.sslip.io");
        assert_eq!(status.connections[1].url.as_deref(), Some("https://34-80-166-223.sslip.io"));
        assert!(hosts.sanitize());
        assert_eq!(hosts.remotes[0].name, "https://34-80-166-223.sslip.io");
        assert!(!hosts.sanitize());
    }

    #[test]
    fn device_token_reused_across_origins_sharing_environment_id() {
        let mut hosts = PersistedHosts::default();
        hosts
            .set_device_token_with_env(
                "https://gcloud-devbox.tailac09a9.ts.net:8443",
                "cairn_dev_shared_server_tok",
                Some("env-cairn-prod-1"),
            )
            .unwrap();

        assert_eq!(
            hosts
                .get_device_token_with_env(
                    "https://34-80-166-223.sslip.io",
                    Some("env-cairn-prod-1")
                )
                .unwrap()
                .as_deref(),
            Some("cairn_dev_shared_server_tok")
        );
        assert_eq!(
            hosts
                .get_device_token_with_env(
                    "https://34-80-166-223.sslip.io",
                    Some("env-different-server")
                )
                .unwrap(),
            None
        );
    }

    #[test]
    fn origin_fallback_blocked_when_host_environment_id_mismatches() {
        let mut hosts = PersistedHosts {
            active_id: "remote-1".to_string(),
            remotes: vec![RemoteHost {
                id: "remote-1".to_string(),
                name: "Direct".to_string(),
                url: "https://34-80-166-223.sslip.io".to_string(),
                environment_id: Some("env-old-server".to_string()),
            }],
            device_tokens: BTreeMap::new(),
            env_device_tokens: BTreeMap::new(),
        };
        hosts
            .set_device_token_with_env(
                "https://34-80-166-223.sslip.io",
                "cairn_dev_old_tok",
                Some("env-old-server"),
            )
            .unwrap();

        assert_eq!(
            hosts
                .get_device_token_with_env(
                    "https://34-80-166-223.sslip.io",
                    Some("env-new-server")
                )
                .unwrap(),
            None
        );
    }

    #[test]
    fn record_remote_environment_id_backfills_legacy_origin_token() {
        let mut hosts = PersistedHosts {
            active_id: "remote-ts".to_string(),
            remotes: vec![RemoteHost {
                id: "remote-ts".to_string(),
                name: "Tailscale".to_string(),
                url: "https://gcloud-devbox.tailac09a9.ts.net:8443".to_string(),
                environment_id: None,
            }],
            device_tokens: BTreeMap::new(),
            env_device_tokens: BTreeMap::new(),
        };
        hosts
            .set_device_token(
                "https://gcloud-devbox.tailac09a9.ts.net:8443",
                "cairn_dev_legacy_tok",
            )
            .unwrap();
        assert!(hosts
            .record_remote_environment_id(
                "https://gcloud-devbox.tailac09a9.ts.net:8443",
                "env-cairn-prod-1"
            )
            .unwrap());
        assert_eq!(
            hosts
                .get_device_token_with_env(
                    "https://34-80-166-223.sslip.io",
                    Some("env-cairn-prod-1")
                )
                .unwrap()
                .as_deref(),
            Some("cairn_dev_legacy_tok")
        );
    }

    #[test]
    fn clear_device_token_with_env_removes_env_and_matching_origin_entries() {
        let mut hosts = PersistedHosts::default();
        hosts
            .set_device_token_with_env(
                "https://gcloud-devbox.tailac09a9.ts.net:8443",
                "cairn_dev_revoked",
                Some("env-cairn-prod-1"),
            )
            .unwrap();
        assert!(hosts
            .clear_device_token_with_env(
                "https://34-80-166-223.sslip.io",
                Some("env-cairn-prod-1")
            )
            .unwrap());
        assert_eq!(
            hosts
                .get_device_token_with_env(
                    "https://34-80-166-223.sslip.io",
                    Some("env-cairn-prod-1")
                )
                .unwrap(),
            None
        );
        assert_eq!(
            hosts
                .get_device_token("https://gcloud-devbox.tailac09a9.ts.net:8443")
                .unwrap(),
            None
        );
    }

    #[test]
    fn remove_remote_keeps_env_token_when_sibling_remote_shares_environment_id() {
        let mut hosts = PersistedHosts {
            active_id: "remote-direct".to_string(),
            remotes: vec![
                RemoteHost {
                    id: "remote-ts".to_string(),
                    name: "Tailscale".to_string(),
                    url: "https://gcloud-devbox.tailac09a9.ts.net:8443".to_string(),
                    environment_id: Some("env-cairn-prod-1".to_string()),
                },
                RemoteHost {
                    id: "remote-direct".to_string(),
                    name: "Direct".to_string(),
                    url: "https://34-80-166-223.sslip.io".to_string(),
                    environment_id: Some("env-cairn-prod-1".to_string()),
                },
            ],
            device_tokens: BTreeMap::new(),
            env_device_tokens: BTreeMap::new(),
        };
        hosts
            .set_device_token_with_env(
                "https://gcloud-devbox.tailac09a9.ts.net:8443",
                "cairn_dev_shared",
                Some("env-cairn-prod-1"),
            )
            .unwrap();
        assert!(!hosts.remove_remote_by_id("remote-ts").unwrap());
        assert_eq!(
            hosts
                .get_device_token_with_env(
                    "https://34-80-166-223.sslip.io",
                    Some("env-cairn-prod-1")
                )
                .unwrap()
                .as_deref(),
            Some("cairn_dev_shared")
        );
        assert!(hosts.remove_remote_by_id("remote-direct").unwrap());
        assert_eq!(
            hosts
                .get_device_token_with_env(
                    "https://34-80-166-223.sslip.io",
                    Some("env-cairn-prod-1")
                )
                .unwrap(),
            None
        );
    }

    #[test]
    fn pair_response_extracts_environment_id() {
        let ok = serde_json::json!({
            "token": "cairn_dev_abc",
            "deviceId": "d1",
            "environmentId": "env-cairn-prod-1"
        });
        assert_eq!(
            pair_response_environment_id(&ok).as_deref(),
            Some("env-cairn-prod-1")
        );
        assert_eq!(
            pair_response_environment_id(&serde_json::json!({ "environmentId": "  " })),
            None
        );
    }
}
