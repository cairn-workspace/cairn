use crate::host::{validate_remote_url, BootTarget};
use crate::locale::HostProblem;
use serde::{Deserialize, Serialize};
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

pub struct ChildHandle {
    pub pid: u32,
    pub child: Child,
    pub _stdin: Option<ChildStdin>,
}

impl ChildHandle {
    fn terminate(mut self) {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.pid as libc::pid_t), libc::SIGTERM);
        }
        drop(self._stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
pub struct RunningSidecars {
    pub server: Option<ChildHandle>,
    pub runner: Option<ChildHandle>,
    pub runner_starting: bool,
    pub runner_disabled_by_user: bool,
    pub origin: Option<String>,
    pub last_boot_error: Option<BootErrorPayload>,
}

#[derive(Default)]
pub struct SidecarState(pub Mutex<RunningSidecars>);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootErrorPayload {
    pub message: String,
    pub active_id: String,
    pub host_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnrollStartResponse {
    enroll_id: String,
}

#[derive(Debug, Deserialize)]
struct EnrollConfirmResponse {
    machine: serde_json::Value,
}

pub fn allocate_loopback_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("Failed to bind 127.0.0.1:0: {e}"))?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|e| format!("Failed to read bound port: {e}"))
}

fn resources_root(app: &AppHandle) -> Result<PathBuf, String> {
    let res_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Failed to resolve resource_dir: {e}"))?;
    Ok(res_dir.join("resources"))
}

fn app_home_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app_data_dir: {e}"))?;
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create app_data_dir {}: {e}", dir.display()))?;
    Ok(dir)
}

fn spawn_node_process(
    node_bin: &Path,
    entry: &Path,
    args: &[&str],
    envs: &[(&str, &str)],
    cwd: &Path,
) -> Result<ChildHandle, String> {
    let mut cmd = Command::new(node_bin);
    cmd.arg(entry)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn {}: {e}", entry.display()))?;
    let pid = child.id();
    let stdin = child.stdin.take();
    Ok(ChildHandle {
        pid,
        child,
        _stdin: stdin,
    })
}

async fn wait_for_server_health(origin: &str) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| format!("Failed to build health check client: {e}"))?;
    let health_url = format!("{origin}/api/server/version");
    for _ in 0..80 {
        if let Ok(resp) = client.get(&health_url).send().await {
            if resp.status().is_success() {
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Err(format!("Local Cairn server did not become healthy at {health_url}"))
}

pub async fn probe_remote_host(origin: &str) -> Result<(), HostProblem> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(4))
        .build()
        .map_err(|e| {
            eprintln!("[cairn-tauri] the remote probe client: {e}");
            HostProblem::Unreachable(origin.to_string())
        })?;
    let version_url = format!("{origin}/api/server/version");
    if let Ok(resp) = client.get(&version_url).send().await {
        if resp.status().is_success() || resp.status().as_u16() == 401 {
            return Ok(());
        }
    }
    match client.get(origin).send().await {
        Ok(resp) if resp.status().as_u16() < 500 => Ok(()),
        Ok(resp) => Err(HostProblem::Answered(origin.to_string(), resp.status().as_u16())),
        Err(err) => {
            eprintln!("[cairn-tauri] cannot reach {origin}: {err}");
            Err(HostProblem::Unreachable(origin.to_string()))
        }
    }
}

async fn ensure_local_runner_enrolled(origin: &str, cairn_home: &Path) -> Result<(), String> {
    let machine_path = cairn_home.join("machine.json");
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| format!("Failed to build enroll client: {e}"))?;

    if let Ok(raw) = fs::read_to_string(&machine_path) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(token) = json.get("token").and_then(|v| v.as_str()) {
                let me_url = format!("{origin}/api/machine/me");
                if let Ok(resp) = client.get(&me_url).bearer_auth(token).send().await {
                    if resp.status().is_success() {
                        return Ok(());
                    }
                }
            }
        }
    }

    let host_name = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "cairn-mac".to_string());
    let start_url = format!("{origin}/api/machine/enroll/start");
    let started: EnrollStartResponse = client
        .post(&start_url)
        .json(&serde_json::json!({ "name": host_name }))
        .send()
        .await
        .map_err(|e| format!("Local runner enroll/start failed: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Local runner enroll/start error: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Invalid enroll/start response: {e}"))?;

    let confirm_url = format!("{origin}/api/machine/enroll/confirm");
    let confirmed: EnrollConfirmResponse = client
        .post(&confirm_url)
        .header("Origin", origin)
        .header("Sec-Fetch-Site", "same-origin")
        .json(&serde_json::json!({ "enrollId": started.enroll_id }))
        .send()
        .await
        .map_err(|e| format!("Local runner enroll/confirm failed: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Local runner enroll/confirm error: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Invalid enroll/confirm response: {e}"))?;

    let encoded = serde_json::to_string_pretty(&confirmed.machine)
        .map_err(|e| format!("Failed to serialize machine.json: {e}"))?;
    fs::write(&machine_path, format!("{encoded}\n"))
        .map_err(|e| format!("Failed to write {}: {e}", machine_path.display()))?;
    #[cfg(unix)]
    let _ = fs::set_permissions(&machine_path, fs::Permissions::from_mode(0o600));

    Ok(())
}

fn navigate_main_window(app: &AppHandle, target_url: &str) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window not found.".to_string())?;
    let parsed = Url::parse(target_url).map_err(|e| format!("Invalid URL '{target_url}': {e}"))?;
    crate::host_switch::replace_page(&window, &parsed)
        .map_err(|e| format!("Failed to navigate main window: {e}"))
}

fn remote_capability_pattern(origin: &Url) -> String {
    let scheme = origin.scheme();
    let host = origin.host_str().unwrap_or_default();
    match origin.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    }
}

fn capability_id_for_origin(origin: &Url) -> String {
    let scheme = origin.scheme();
    let host = origin.host_str().unwrap_or("host");
    let port = origin
        .port_or_known_default()
        .map(|p| p.to_string())
        .unwrap_or_else(|| "0".to_string());
    let sanitized: String = format!("host-{scheme}-{host}-{port}")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    sanitized
}

const REMOTE_CAPABILITY_PERMISSIONS: &[&str] = &[
    "core:default",
    "core:window:allow-start-dragging",
    "store:default",
    "window-state:default",
    "notification:default",
    "updater:default",
    "process:default",
    "opener:default",
    "allow-cairn-commands",
];

fn grant_remote_capability(app: &AppHandle, origin: &Url) -> Result<(), String> {
    let pattern = remote_capability_pattern(origin);
    let cap_id = capability_id_for_origin(origin);
    let mut cap = CapabilityBuilder::new(cap_id)
        .window("main")
        .remote(pattern);
    for permission in REMOTE_CAPABILITY_PERMISSIONS {
        cap = cap.permission(*permission);
    }
    app.add_capability(cap)
        .map_err(|e| format!("Failed to register remote capability: {e}"))
}

pub fn record_boot_error(app: &AppHandle, payload: BootErrorPayload) {
    {
        let state = app.state::<SidecarState>();
        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
        guard.last_boot_error = Some(payload.clone());
    }
    let _ = app.emit("cairn:boot-error", payload);
}

pub fn clear_boot_error(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    let mut guard = state.0.lock().expect("sidecar mutex poisoned");
    guard.last_boot_error = None;
}

pub fn last_boot_error(app: &AppHandle) -> Option<BootErrorPayload> {
    let state = app.state::<SidecarState>();
    let guard = state.0.lock().expect("sidecar mutex poisoned");
    guard.last_boot_error.clone()
}

struct Paths {
    res: PathBuf,
    home: PathBuf,
    node: PathBuf,
    runner_entry: PathBuf,
}

fn paths(app: &AppHandle) -> Result<Paths, String> {
    let res = resources_root(app)?;
    let home = app_home_dir(app)?;
    #[cfg(windows)]
    let node = res.join("node.exe");
    #[cfg(not(windows))]
    let node = res.join("node");
    Ok(Paths {
        node,
        runner_entry: res.join("runner").join("dist").join("cli.mjs"),
        res,
        home,
    })
}

// The shell's own failures (no port, no resources, the window) read as the host not opening; the detail is logged.
fn failed(target: &BootTarget) -> impl Fn(String) -> HostProblem + '_ {
    move |detail: String| {
        eprintln!("[cairn-tauri] opening the host failed: {detail}");
        match target {
            BootTarget::Local => HostProblem::LocalDidNotStart,
            BootTarget::Remote { url, .. } => HostProblem::NotOpened(url.clone()),
        }
    }
}

fn otel_file(home: &Path) -> Option<String> {
    let file = home.join("otel.env");
    file.exists().then(|| file.to_string_lossy().to_string())
}

/// Starts this computer's Cairn service and waits until it answers. Returns its address.
pub async fn start_local(app: &AppHandle) -> Result<String, HostProblem> {
    let local = BootTarget::Local;
    let failed = failed(&local);
    let p = paths(app).map_err(&failed)?;
    let port = allocate_loopback_port().map_err(&failed)?;
    let origin = format!("http://127.0.0.1:{port}");
    let server_dir = p.res.join("server");
    let server_entry = server_dir.join("dist").join("index.mjs");
    let port_str = port.to_string();
    let web_str = server_dir.join("web").to_string_lossy().to_string();
    let home_str = p.home.to_string_lossy().to_string();
    let otel = otel_file(&p.home);
    let parent_pid = std::process::id().to_string();

    let mut envs = vec![
        ("HOST", "127.0.0.1"),
        ("PORT", port_str.as_str()),
        ("CAIRN_HOME", home_str.as_str()),
        ("CAIRN_AUTH", "off"),
        ("CAIRN_WEB_DIR", web_str.as_str()),
        ("CAIRN_DESKTOP_BUNDLED", "1"),
        ("CAIRN_PARENT_PID", parent_pid.as_str()),
    ];
    if let Some(otel) = otel.as_deref() {
        envs.push(("CAIRN_OTEL_ENV_FILE", otel));
    }
    let server = spawn_node_process(&p.node, &server_entry, &[], &envs, &server_dir).map_err(&failed)?;
    {
        let state = app.state::<SidecarState>();
        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
        guard.server = Some(server);
        guard.origin = Some(origin.clone());
    }
    if let Err(err) = wait_for_server_health(&origin).await {
        eprintln!("[cairn-tauri] {err}");
        return Err(HostProblem::LocalNoAnswer);
    }
    Ok(origin)
}

// This computer's runner joins its own service. It starts after the page opens: the page does not wait on it.
async fn start_local_runner(app: AppHandle, origin: String) {
    let Ok(p) = paths(&app) else { return };
    if !p.runner_entry.exists() {
        return;
    }
    {
        let state = app.state::<SidecarState>();
        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
        if guard.runner.is_some() || guard.runner_disabled_by_user {
            return;
        }
        guard.runner_starting = true;
    }
    crate::tray::sync_runner_indicator(&app);

    if let Err(err) = ensure_local_runner_enrolled(&origin, &p.home).await {
        eprintln!("[cairn-tauri] local runner auto-enroll warning: {err}");
        let state = app.state::<SidecarState>();
        state.0.lock().expect("sidecar mutex poisoned").runner_starting = false;
        crate::tray::sync_runner_indicator(&app);
        return;
    }
    {
        let state = app.state::<SidecarState>();
        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
        if guard.runner_disabled_by_user || guard.origin.as_deref() != Some(origin.as_str()) {
            guard.runner_starting = false;
            drop(guard);
            crate::tray::sync_runner_indicator(&app);
            return;
        }
    }
    let home_str = p.home.to_string_lossy().to_string();
    let otel = otel_file(&p.home);
    let parent_pid = std::process::id().to_string();
    let mut envs = vec![
        ("CAIRN_HOME", home_str.as_str()),
        ("CAIRN_SERVER", origin.as_str()),
        ("CAIRN_DESKTOP_BUNDLED", "1"),
        ("CAIRN_PARENT_PID", parent_pid.as_str()),
    ];
    if let Some(otel) = otel.as_deref() {
        envs.push(("CAIRN_OTEL_ENV_FILE", otel));
    }
    let args = ["start", "--foreground", "--server", origin.as_str()];
    match spawn_node_process(&p.node, &p.runner_entry, &args, &envs, &p.res.join("runner")) {
        Ok(runner) => {
            let state = app.state::<SidecarState>();
            let mut guard = state.0.lock().expect("sidecar mutex poisoned");
            guard.runner_starting = false;
            // The host changed again or user disabled while the runner enrolled: this one is not wanted.
            if guard.origin.as_deref() == Some(origin.as_str()) && !guard.runner_disabled_by_user {
                guard.runner = Some(runner);
            } else {
                runner.terminate();
            }
        }
        Err(err) => {
            eprintln!("[cairn-tauri] failed to start local runner: {err}");
            let state = app.state::<SidecarState>();
            state.0.lock().expect("sidecar mutex poisoned").runner_starting = false;
        }
    }
    crate::tray::sync_runner_indicator(&app);
}

fn spawn_remote_runner(app: &AppHandle, p: &Paths, origin: &str) {
    let remote_runner_home = p.home.join("remote-runner");
    let _ = fs::create_dir_all(&remote_runner_home);
    if !p.runner_entry.exists() || !remote_runner_home.join("machine.json").exists() {
        return;
    }
    let remote_home_str = remote_runner_home.to_string_lossy().to_string();
    let parent_pid = std::process::id().to_string();
    if let Ok(runner) = spawn_node_process(
        &p.node,
        &p.runner_entry,
        &["start", "--foreground", "--server", origin],
        &[
            ("CAIRN_HOME", remote_home_str.as_str()),
            ("CAIRN_SERVER", origin),
            ("CAIRN_DESKTOP_BUNDLED", "1"),
            ("CAIRN_PARENT_PID", parent_pid.as_str()),
        ],
        &p.res.join("runner"),
    ) {
        let state = app.state::<SidecarState>();
        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
        if guard.origin.as_deref() == Some(origin) && !guard.runner_disabled_by_user {
            guard.runner = Some(runner);
        } else {
            runner.terminate();
        }
    }
}

/// Opens the host's page in the window: this computer's service once `start_local` has it up, or a remote host
/// `probe_remote_host` has reached.
pub async fn open_host(app: &AppHandle, target: &BootTarget) -> Result<(), HostProblem> {
    let failed = failed(target);
    match target {
        BootTarget::Local => {
            let origin = {
                let state = app.state::<SidecarState>();
                let guard = state.0.lock().expect("sidecar mutex poisoned");
                guard.origin.clone()
            }
            .ok_or_else(|| failed("this computer's service is not running".into()))?;
            let parsed_origin = Url::parse(&origin).map_err(|e| failed(e.to_string()))?;
            grant_remote_capability(app, &parsed_origin).map_err(&failed)?;
            {
                let state = app.state::<SidecarState>();
                let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                guard.runner_disabled_by_user = false;
                guard.runner_starting = false;
            }
            let target_url = match crate::updater::take_restore_route(app) {
                Some(path) => format!("{origin}{path}"),
                None => origin.clone(),
            };
            navigate_main_window(app, &target_url).map_err(&failed)?;
            crate::tray::sync_host_mode(app, true, None);
            tauri::async_runtime::spawn(start_local_runner(app.clone(), origin));
            Ok(())
        }
        BootTarget::Remote { url, .. } => {
            // A saved address the shell no longer accepts (plain http to another computer) shows on the startup page,
            // where 更换主机 takes the owner to another host.
            let parsed = validate_remote_url(url).map_err(HostProblem::Address)?;
            let origin = parsed.to_string().trim_end_matches('/').to_string();
            grant_remote_capability(app, &parsed).map_err(&failed)?;
            {
                let state = app.state::<SidecarState>();
                let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                guard.origin = Some(origin.clone());
                guard.runner_disabled_by_user = false;
                guard.runner_starting = false;
            }
            let p = paths(app).map_err(&failed)?;
            spawn_remote_runner(app, &p, &origin);
            crate::tray::sync_runner_indicator(app);
            let target_url = match crate::updater::take_restore_route(app) {
                Some(path) => format!("{origin}{path}"),
                None => origin.clone(),
            };
            navigate_main_window(app, &target_url).map_err(&failed)?;
            let host_label = parsed.host_str().map(|s| s.to_string());
            crate::tray::sync_host_mode(app, false, host_label.as_deref());
            Ok(())
        }
    }
}

#[tauri::command]
pub async fn set_runner_enabled(app: AppHandle, enabled: Option<bool>) -> Result<bool, String> {
    let (current_active, existing_runner, has_server, origin) = {
        let state = app.state::<SidecarState>();
        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
        let active = guard.runner.is_some() || guard.runner_starting;
        let target = enabled.unwrap_or(!active);
        if !target {
            guard.runner_disabled_by_user = true;
            guard.runner_starting = false;
            (false, guard.runner.take(), guard.server.is_some(), guard.origin.clone())
        } else {
            guard.runner_disabled_by_user = false;
            (true, None, guard.server.is_some(), guard.origin.clone())
        }
    };
    if let Some(runner) = existing_runner {
        runner.terminate();
    }
    if !current_active {
        crate::tray::sync_runner_indicator(&app);
        return Ok(false);
    }
    if let Some(origin) = origin {
        if has_server {
            start_local_runner(app.clone(), origin).await;
        } else if let Ok(p) = paths(&app) {
            spawn_remote_runner(&app, &p, &origin);
            crate::tray::sync_runner_indicator(&app);
        }
    } else {
        crate::tray::sync_runner_indicator(&app);
    }
    let state = app.state::<SidecarState>();
    let active = {
        let guard = state.0.lock().expect("sidecar mutex poisoned");
        guard.runner.is_some()
    };
    Ok(active)
}

pub fn toggle_runner_from_menu(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = set_runner_enabled(handle, None).await;
    });
}

pub fn shutdown_all(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    let mut guard = state.0.lock().expect("sidecar mutex poisoned");
    if let Some(runner) = guard.runner.take() {
        runner.terminate();
    }
    if let Some(server) = guard.server.take() {
        server.terminate();
    }
    guard.runner_starting = false;
    guard.runner_disabled_by_user = false;
    guard.origin = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allocates_distinct_loopback_port() {
        let port = allocate_loopback_port().expect("ephemeral port allocation");
        assert!(port > 0);
    }

    #[test]
    fn capability_id_is_deterministic_and_alphanumeric() {
        let u = Url::parse("http://100.106.216.59:5173").unwrap();
        assert_eq!(capability_id_for_origin(&u), "host-http-100-106-216-59-5173");
    }

    #[test]
    fn remote_capability_pattern_is_origin_only() {
        let with_port = Url::parse("http://127.0.0.1:60069/app/settings/machines").unwrap();
        assert_eq!(remote_capability_pattern(&with_port), "http://127.0.0.1:60069");

        let without_port = Url::parse("https://cairn.example.com/foo").unwrap();
        assert_eq!(remote_capability_pattern(&without_port), "https://cairn.example.com");
    }

    #[test]
    fn remote_capability_grants_every_default_permission_including_window_drag() {
        assert!(
            REMOTE_CAPABILITY_PERMISSIONS.contains(&"core:window:allow-start-dragging"),
            "remote host origins must allow window dragging"
        );
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("valid default capability");
        let default_perms = default_cap["permissions"]
            .as_array()
            .expect("default permissions array");
        for perm in default_perms {
            let name = perm.as_str().expect("string permission identifier");
            assert!(
                REMOTE_CAPABILITY_PERMISSIONS.contains(&name),
                "grant_remote_capability is missing permission '{name}' from capabilities/default.json"
            );
        }

        let remote_drag_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/remote-drag.json"))
                .expect("valid remote-drag capability");
        let urls: Vec<&str> = remote_drag_cap["remote"]["urls"]
            .as_array()
            .expect("remote drag urls")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        assert!(urls.contains(&"http://127.0.0.1:*"));
        assert!(urls.contains(&"http://localhost:*"));
        assert!(urls.contains(&"https://*"));
        let drag_perms: Vec<&str> = remote_drag_cap["permissions"]
            .as_array()
            .expect("remote drag permissions")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        assert_eq!(drag_perms, vec!["core:window:allow-start-dragging"]);

        let startup_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/startup.json"))
                .expect("valid startup capability");
        let startup_perms: Vec<&str> = startup_cap["permissions"]
            .as_array()
            .expect("startup permissions")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        assert!(startup_perms.contains(&"core:window:allow-start-dragging"));
    }
}
