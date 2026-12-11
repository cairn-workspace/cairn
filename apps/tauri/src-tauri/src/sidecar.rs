use crate::host::{validate_remote_url, BootTarget};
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

pub async fn probe_remote_host(origin: &str) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(4))
        .build()
        .map_err(|e| format!("Failed to build remote probe client: {e}"))?;
    let version_url = format!("{origin}/api/server/version");
    if let Ok(resp) = client.get(&version_url).send().await {
        if resp.status().is_success() || resp.status().as_u16() == 401 {
            return Ok(());
        }
    }
    match client.get(origin).send().await {
        Ok(resp) if resp.status().as_u16() < 500 => Ok(()),
        Ok(resp) => Err(format!("Remote host {origin} returned HTTP {}", resp.status())),
        Err(err) => Err(format!("Cannot reach remote host {origin}: {err}")),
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
    window
        .navigate(parsed)
        .map_err(|e| format!("Failed to navigate main window: {e}"))
}

pub fn navigate_to_active_origin(app: &AppHandle) -> Result<(), String> {
    let origin = {
        let state = app.state::<SidecarState>();
        let guard = state.0.lock().expect("sidecar mutex poisoned");
        guard.origin.clone()
    };
    let target = origin.ok_or_else(|| "No active host origin.".to_string())?;
    navigate_main_window(app, &target)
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

fn grant_remote_capability(app: &AppHandle, origin: &Url) -> Result<(), String> {
    let pattern = remote_capability_pattern(origin);
    let cap_id = capability_id_for_origin(origin);
    let cap = CapabilityBuilder::new(cap_id)
        .window("main")
        .remote(pattern)
        .permission("core:default")
        .permission("store:default")
        .permission("window-state:default")
        .permission("notification:default")
        .permission("updater:default")
        .permission("process:default")
        .permission("opener:default")
        .permission("allow-cairn-commands");
    app.add_capability(cap)
        .map_err(|e| format!("Failed to register remote capability: {e}"))
}

fn record_boot_error(app: &AppHandle, payload: BootErrorPayload) {
    {
        let state = app.state::<SidecarState>();
        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
        guard.last_boot_error = Some(payload.clone());
    }
    let _ = app.emit("cairn:boot-error", payload);
}

fn clear_boot_error(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    let mut guard = state.0.lock().expect("sidecar mutex poisoned");
    guard.last_boot_error = None;
}

pub fn last_boot_error(app: &AppHandle) -> Option<BootErrorPayload> {
    let state = app.state::<SidecarState>();
    let guard = state.0.lock().expect("sidecar mutex poisoned");
    guard.last_boot_error.clone()
}

pub async fn boot_host(app: &AppHandle, target: &BootTarget) -> Result<String, String> {
    clear_boot_error(app);
    let res = resources_root(app)?;
    let home_dir = app_home_dir(app)?;
    let node_bin = res.join("node");
    let runner_entry = res.join("runner").join("dist").join("cli.mjs");
    let parent_pid = std::process::id().to_string();

    match target {
        BootTarget::Local => {
            let port = allocate_loopback_port()?;
            let origin = format!("http://127.0.0.1:{port}");
            let parsed_origin = Url::parse(&origin).map_err(|e| e.to_string())?;
            let server_dir = res.join("server");
            let server_entry = server_dir.join("dist").join("index.mjs");
            let web_dir = server_dir.join("web");
            let port_str = port.to_string();
            let web_str = web_dir.to_string_lossy().to_string();
            let home_str = home_dir.to_string_lossy().to_string();
            let otel_file = home_dir.join("otel.env");
            let otel_str = otel_file.to_string_lossy().to_string();

            let mut envs = vec![
                ("HOST", "127.0.0.1"),
                ("PORT", port_str.as_str()),
                ("CAIRN_HOME", home_str.as_str()),
                ("CAIRN_AUTH", "off"),
                ("CAIRN_WEB_DIR", web_str.as_str()),
                ("CAIRN_DESKTOP_BUNDLED", "1"),
                ("CAIRN_PARENT_PID", parent_pid.as_str()),
            ];
            if otel_file.exists() {
                envs.push(("CAIRN_OTEL_ENV_FILE", otel_str.as_str()));
            }

            let server = match spawn_node_process(
                &node_bin,
                &server_entry,
                &[],
                &envs,
                &server_dir,
            ) {
                Ok(child) => child,
                Err(err) => {
                    record_boot_error(
                        app,
                        BootErrorPayload {
                            message: err.clone(),
                            active_id: "local".to_string(),
                            host_url: None,
                        },
                    );
                    return Err(err);
                }
            };

            {
                let state = app.state::<SidecarState>();
                let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                guard.server = Some(server);
                guard.origin = Some(origin.clone());
            }

            if let Err(err) = wait_for_server_health(&origin).await {
                record_boot_error(
                    app,
                    BootErrorPayload {
                        message: err.clone(),
                        active_id: "local".to_string(),
                        host_url: Some(origin.clone()),
                    },
                );
                return Err(err);
            }

            if runner_entry.exists() {
                if let Err(err) = ensure_local_runner_enrolled(&origin, &home_dir).await {
                    eprintln!("[cairn-tauri] local runner auto-enroll warning: {err}");
                } else {
                    let mut runner_envs = vec![
                        ("CAIRN_HOME", home_str.as_str()),
                        ("CAIRN_SERVER", origin.as_str()),
                        ("CAIRN_DESKTOP_BUNDLED", "1"),
                        ("CAIRN_PARENT_PID", parent_pid.as_str()),
                    ];
                    if otel_file.exists() {
                        runner_envs.push(("CAIRN_OTEL_ENV_FILE", otel_str.as_str()));
                    }
                    if let Ok(runner) = spawn_node_process(
                        &node_bin,
                        &runner_entry,
                        &["start", "--foreground", "--server", &origin],
                        &runner_envs,
                        &res.join("runner"),
                    ) {
                        let state = app.state::<SidecarState>();
                        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                        guard.runner = Some(runner);
                    }
                }
            }

            grant_remote_capability(app, &parsed_origin)?;
            navigate_main_window(app, &origin)?;
            crate::tray::sync_host_mode(app, true, None);
            Ok(origin)
        }
        BootTarget::Remote { id, url } => {
            // A saved address the shell no longer accepts (plain http to another computer) shows on the boot error
            // page, where the user enters the host's https address or goes back to this computer.
            let parsed = match validate_remote_url(url) {
                Ok(parsed) => parsed,
                Err(err) => {
                    record_boot_error(
                        app,
                        BootErrorPayload {
                            message: err.clone(),
                            active_id: id.clone(),
                            host_url: Some(url.clone()),
                        },
                    );
                    return Err(err);
                }
            };
            let origin = parsed.to_string().trim_end_matches('/').to_string();

            if let Err(err) = probe_remote_host(&origin).await {
                record_boot_error(
                    app,
                    BootErrorPayload {
                        message: err.clone(),
                        active_id: id.clone(),
                        host_url: Some(origin),
                    },
                );
                return Err(err);
            }

            grant_remote_capability(app, &parsed)?;
            {
                let state = app.state::<SidecarState>();
                let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                guard.origin = Some(origin.clone());
            }

            if runner_entry.exists() {
                let remote_runner_home = home_dir.join("remote-runner");
                let _ = fs::create_dir_all(&remote_runner_home);
                let remote_home_str = remote_runner_home.to_string_lossy().to_string();
                if remote_runner_home.join("machine.json").exists() {
                    if let Ok(runner) = spawn_node_process(
                        &node_bin,
                        &runner_entry,
                        &["start", "--foreground", "--server", &origin],
                        &[
                            ("CAIRN_HOME", remote_home_str.as_str()),
                            ("CAIRN_SERVER", origin.as_str()),
                            ("CAIRN_DESKTOP_BUNDLED", "1"),
                            ("CAIRN_PARENT_PID", parent_pid.as_str()),
                        ],
                        &res.join("runner"),
                    ) {
                        let state = app.state::<SidecarState>();
                        let mut guard = state.0.lock().expect("sidecar mutex poisoned");
                        guard.runner = Some(runner);
                    }
                }
            }

            navigate_main_window(app, &origin)?;
            let host_label = parsed.host_str().map(|s| s.to_string());
            crate::tray::sync_host_mode(app, false, host_label.as_deref());
            Ok(origin)
        }
    }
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
}
