use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use nsh_core::JsonValue;

use crate::local_host::LocalHostAddress;

const DATA_DIR_OVERRIDE: &str = "CAIRN_DESKTOP_DATA_DIR";
const RUNTIME_FILE_NAME: &str = "desktop-host.runtime.json";
const APP_DIR_NAME: &str = "com.xiechimon.cairn";
const HTTP_TIMEOUT: Duration = Duration::from_secs(2);
const SWAP_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
const SWAP_POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RuntimeMetadata {
    pub(crate) url: String,
    pub(crate) token: String,
    pub(crate) pid: u32,
    pub(crate) runtime_version: Option<String>,
    pub(crate) entry_path: Option<String>,
    pub(crate) app_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ReattachOutcome {
    Attached {
        pid: u32,
        address: LocalHostAddress,
        restart_pending_on_idle: bool,
    },
    FreshLaunchRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ShutdownIfIdleOutcome {
    ShuttingDown,
    BusyPendingDrain { in_flight_count: u64 },
    Unreachable,
}

pub(crate) fn cli_data_dir_from_args(args: &[String]) -> Option<PathBuf> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--data-dir" {
            let next = iter.next()?.trim();
            return (!next.is_empty()).then(|| PathBuf::from(next));
        }
        if let Some(val) = arg.strip_prefix("--data-dir=") {
            let trimmed = val.trim();
            return (!trimmed.is_empty()).then(|| PathBuf::from(trimmed));
        }
    }
    None
}

pub(crate) fn cli_data_dir_override() -> Option<PathBuf> {
    let args: Vec<String> = std::env::args().collect();
    cli_data_dir_from_args(&args)
}

pub(crate) fn resolve_app_data_dir_with_args(
    data_dir_override: Option<&str>,
    cli_args: &[String],
    home: Option<&str>,
    appdata: Option<&str>,
    xdg_config_home: Option<&str>,
    target_os: &str,
) -> Option<PathBuf> {
    if let Some(raw) = data_dir_override.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(raw));
    }
    if let Some(cli_dir) = cli_data_dir_from_args(cli_args) {
        return Some(cli_dir);
    }
    if cli_args.iter().any(|arg| arg == "--headless") {
        return None;
    }
    if target_os == "macos" {
        let h = home.map(str::trim).filter(|s| !s.is_empty())?;
        return Some(PathBuf::from(h).join("Library").join("Application Support").join(APP_DIR_NAME));
    }
    if target_os == "windows"
        && let Some(roaming) = appdata.map(str::trim).filter(|s| !s.is_empty())
    {
        return Some(PathBuf::from(roaming).join(APP_DIR_NAME));
    }
    if let Some(xdg) = xdg_config_home.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(xdg).join(APP_DIR_NAME));
    }
    let h = home.map(str::trim).filter(|s| !s.is_empty())?;
    Some(PathBuf::from(h).join(".config").join(APP_DIR_NAME))
}

#[cfg(test)]
pub(crate) fn resolve_app_data_dir_with(
    data_dir_override: Option<&str>,
    home: Option<&str>,
    appdata: Option<&str>,
    xdg_config_home: Option<&str>,
    target_os: &str,
) -> Option<PathBuf> {
    resolve_app_data_dir_with_args(data_dir_override, &[], home, appdata, xdg_config_home, target_os)
}

pub(crate) fn resolve_app_data_dir() -> Option<PathBuf> {
    let data_override = std::env::var(DATA_DIR_OVERRIDE).ok();
    let cli_args: Vec<String> = std::env::args().collect();
    let home = std::env::var("HOME").ok().or_else(|| std::env::var("USERPROFILE").ok());
    let appdata = std::env::var("APPDATA").ok();
    let xdg = std::env::var("XDG_CONFIG_HOME").ok();
    resolve_app_data_dir_with_args(
        data_override.as_deref(),
        &cli_args,
        home.as_deref(),
        appdata.as_deref(),
        xdg.as_deref(),
        std::env::consts::OS,
    )
}

pub(crate) fn runtime_file_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(RUNTIME_FILE_NAME)
}

fn canonical_path_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = resolved.to_string_lossy().to_string();
    let trimmed = raw.trim_end_matches(['/', '\\']);
    crate::platform::current_bridge().normalize_process_path(trimmed)
}

pub(crate) fn read_runtime_metadata(path: &Path) -> Option<RuntimeMetadata> {
    let content = fs::read_to_string(path).ok()?;
    let parsed: JsonValue = serde_json::from_str(&content).ok()?;
    let url = parsed.get("url")?.as_str()?.trim().to_owned();
    let token = parsed.get("token")?.as_str()?.trim().to_owned();
    let pid = u32::try_from(parsed.get("pid")?.as_u64()?).ok()?;
    if url.is_empty() || token.is_empty() || pid == 0 {
        return None;
    }
    let opt_str = |key: &str| {
        parsed
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    Some(RuntimeMetadata {
        url,
        token,
        pid,
        runtime_version: opt_str("runtimeVersion"),
        entry_path: opt_str("entryPath"),
        app_version: opt_str("appVersion"),
    })
}

pub(crate) fn read_bundled_client_version(dir: &Path) -> Option<String> {
    let pkg = dir.join("runner").join("package.json");
    let content = fs::read_to_string(pkg).ok()?;
    let parsed: JsonValue = serde_json::from_str(&content).ok()?;
    let version = parsed.get("version")?.as_str()?.trim();
    if version.is_empty() { None } else { Some(version.to_owned()) }
}

pub(crate) use crate::platform::process::is_pid_alive;
#[cfg(unix)]
pub(crate) use crate::platform::process::terminate_pid;

fn parse_loopback_addr(url: &str) -> Option<(SocketAddr, String)> {
    let rest = url.strip_prefix("http://")?;
    let authority = rest.split('/').next()?;
    if authority.is_empty() {
        return None;
    }
    let (host, port_str) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let (h, tail) = after_bracket.split_once(']')?;
        let p = tail.strip_prefix(':')?;
        (h, p)
    } else {
        authority.rsplit_once(':')?
    };
    let port: u16 = port_str.parse().ok()?;
    let addr: SocketAddr = match host {
        "127.0.0.1" | "localhost" => format!("127.0.0.1:{port}").parse().ok()?,
        "::1" => format!("[::1]:{port}").parse().ok()?,
        _ => return None,
    };
    Some((addr, authority.to_owned()))
}

fn decode_chunked_body(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < raw.len() {
        let line_end = raw[pos..].windows(2).position(|w| w == b"\r\n")? + pos;
        let size_str = std::str::from_utf8(&raw[pos..line_end]).ok()?.split(';').next()?.trim();
        let size = usize::from_str_radix(size_str, 16).ok()?;
        pos = line_end + 2;
        if size == 0 {
            return Some(out);
        }
        if pos + size + 2 > raw.len() {
            return None;
        }
        out.extend_from_slice(&raw[pos..pos + size]);
        pos += size + 2;
    }
    Some(out)
}

fn http_json_request(
    url: &str,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&JsonValue>,
) -> Option<(u16, JsonValue)> {
    let (addr, host_header) = parse_loopback_addr(url)?;
    let mut stream = TcpStream::connect_timeout(&addr, HTTP_TIMEOUT).ok()?;
    let _ = stream.set_read_timeout(Some(HTTP_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HTTP_TIMEOUT));
    let body_bytes = match body {
        Some(v) => serde_json::to_vec(v).ok()?,
        None => Vec::new(),
    };
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host_header}\r\nAuthorization: Bearer {token}\r\nAccept: application/json\r\nConnection: close\r\n"
    );
    if body.is_some() {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body_bytes.len()
        ));
    }
    req.push_str("\r\n");
    let mut wire = req.into_bytes();
    wire.extend_from_slice(&body_bytes);
    stream.write_all(&wire).ok()?;
    let _ = stream.flush();

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).ok()?;
    let header_end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let headers_text = std::str::from_utf8(&raw[..header_end]).ok()?;
    let mut lines = headers_text.split("\r\n");
    let status_line = lines.next()?;
    let status: u16 = status_line.split_whitespace().nth(1)?.parse().ok()?;
    let is_chunked = lines.any(|line| {
        line.split_once(':').is_some_and(|(k, v)| {
            k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
        })
    });
    let payload_slice = &raw[header_end + 4..];
    let payload = if is_chunked { decode_chunked_body(payload_slice)? } else { payload_slice.to_vec() };
    let json: JsonValue = serde_json::from_slice(&payload).ok()?;
    Some((status, json))
}

struct HealthInfo {
    runtime_version: Option<String>,
    entry_path: Option<String>,
    app_version: Option<String>,
}

fn json_non_empty_str(json: &JsonValue, key: &str) -> Option<String> {
    json.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn has_stale_updater_path(path: Option<&str>) -> bool {
    path.is_some_and(|p| crate::platform::current_bridge().is_stale_updater_path(p))
}

fn check_health(meta: &RuntimeMetadata, expected_app_data_dir: &Path) -> Option<HealthInfo> {
    let (status, json) = http_json_request(&meta.url, "GET", "/health", &meta.token, None)?;
    if status != 200 || json.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    if json.get("pid").and_then(|v| v.as_u64()) != Some(u64::from(meta.pid)) {
        return None;
    }
    let reported_dir = json.get("appDataDir").and_then(|v| v.as_str())?;
    if canonical_path_key(Path::new(reported_dir)) != canonical_path_key(expected_app_data_dir) {
        return None;
    }
    Some(HealthInfo {
        runtime_version: json_non_empty_str(&json, "runtimeVersion"),
        entry_path: json_non_empty_str(&json, "entryPath"),
        app_version: json_non_empty_str(&json, "appVersion"),
    })
}

fn wait_for_pid_exit(pid: u32, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !is_pid_alive(pid) {
            return;
        }
        thread::sleep(SWAP_POLL_INTERVAL);
    }
}

fn request_graceful_swap_or_defer(meta: &RuntimeMetadata, runtime_path: &Path) -> ReattachOutcome {
    let address = LocalHostAddress::new(meta.url.clone(), meta.token.clone());
    match request_shutdown_if_idle_status(&address) {
        ShutdownIfIdleOutcome::ShuttingDown => {
            wait_for_pid_exit(meta.pid, SWAP_WAIT_TIMEOUT);
            let _ = fs::remove_file(runtime_path);
            ReattachOutcome::FreshLaunchRequired
        }
        ShutdownIfIdleOutcome::BusyPendingDrain { .. } => ReattachOutcome::Attached {
            pid: meta.pid,
            address,
            restart_pending_on_idle: true,
        },
        ShutdownIfIdleOutcome::Unreachable => {
            let _ = fs::remove_file(runtime_path);
            ReattachOutcome::FreshLaunchRequired
        }
    }
}

#[cfg(test)]
fn try_reattach_basic(
    app_data_dir: &Path,
    parent_pid: u32,
    client_version: Option<&str>,
    entry_path: Option<&str>,
    pid_alive: fn(u32) -> bool,
) -> ReattachOutcome {
    try_reattach_or_swap_in(
        app_data_dir, parent_pid, client_version, entry_path, None, None, pid_alive,
    )
}

pub(crate) fn try_reattach_or_swap_in(
    app_data_dir: &Path,
    parent_pid: u32,
    client_version: Option<&str>,
    entry_path: Option<&str>,
    running_exe_path: Option<&str>,
    expected_app_version: Option<&str>,
    pid_alive: fn(u32) -> bool,
) -> ReattachOutcome {
    let runtime_path = runtime_file_path(app_data_dir);
    if !runtime_path.is_file() {
        return ReattachOutcome::FreshLaunchRequired;
    }
    let Some(meta) = read_runtime_metadata(&runtime_path) else {
        let _ = fs::remove_file(&runtime_path);
        return ReattachOutcome::FreshLaunchRequired;
    };
    if !pid_alive(meta.pid) {
        let _ = fs::remove_file(&runtime_path);
        return ReattachOutcome::FreshLaunchRequired;
    }
    let Some(health) = check_health(&meta, app_data_dir) else {
        let _ = fs::remove_file(&runtime_path);
        return ReattachOutcome::FreshLaunchRequired;
    };

    let stale_path = has_stale_updater_path(running_exe_path)
        || has_stale_updater_path(meta.entry_path.as_deref())
        || has_stale_updater_path(health.entry_path.as_deref());
    let reported_app_version = health.app_version.as_deref().or(meta.app_version.as_deref());
    let app_version_mismatch = match (expected_app_version, reported_app_version) {
        (Some(expected), Some(reported)) => expected != reported,
        _ => false,
    };
    let health_runtime_mismatch = match (client_version, health.runtime_version.as_deref()) {
        (Some(expected), Some(reported)) => expected != reported,
        _ => false,
    };
    let mut attach_body = serde_json::Map::new();
    attach_body.insert("parentPid".into(), JsonValue::from(parent_pid));
    if let Some(version) = client_version {
        attach_body.insert("clientVersion".into(), JsonValue::from(version));
    }
    if let Some(entry) = entry_path {
        attach_body.insert("entryPath".into(), JsonValue::from(entry));
    }
    if let Some(app_ver) = expected_app_version {
        attach_body.insert("appVersion".into(), JsonValue::from(app_ver));
    }
    let Some((status, attach_json)) = http_json_request(
        &meta.url,
        "POST",
        "/host/attach",
        &meta.token,
        Some(&JsonValue::Object(attach_body)),
    ) else {
        let _ = fs::remove_file(&runtime_path);
        return ReattachOutcome::FreshLaunchRequired;
    };
    if status != 200 || attach_json.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let _ = fs::remove_file(&runtime_path);
        return ReattachOutcome::FreshLaunchRequired;
    }

    let version_mismatch =
        attach_json.get("versionMismatch").and_then(|v| v.as_bool()).unwrap_or(false);
    let restart_recommended =
        attach_json.get("restartRecommended").and_then(|v| v.as_bool()).unwrap_or(false);
    let restart_pending_on_idle =
        attach_json.get("restartPendingOnIdle").and_then(|v| v.as_bool()).unwrap_or(false);
    if stale_path || app_version_mismatch || health_runtime_mismatch || version_mismatch || restart_recommended {
        return request_graceful_swap_or_defer(&meta, &runtime_path);
    }

    ReattachOutcome::Attached {
        pid: meta.pid,
        address: LocalHostAddress::new(meta.url, meta.token),
        restart_pending_on_idle,
    }
}

pub(crate) fn request_shutdown_if_idle_status(address: &LocalHostAddress) -> ShutdownIfIdleOutcome {
    let body = serde_json::json!({ "markPendingIfBusy": true });
    let Some((status, json)) = http_json_request(
        address.url(),
        "POST",
        "/host/shutdown-if-idle",
        address.token(),
        Some(&body),
    ) else {
        return ShutdownIfIdleOutcome::Unreachable;
    };
    if status != 200 {
        return ShutdownIfIdleOutcome::Unreachable;
    }
    if json.get("shuttingDown").and_then(|v| v.as_bool()) == Some(true) {
        return ShutdownIfIdleOutcome::ShuttingDown;
    }
    let in_flight_count = json.get("inFlightCount").and_then(|v| v.as_u64()).unwrap_or(0);
    let restart_pending =
        json.get("restartPendingOnIdle").and_then(|v| v.as_bool()).unwrap_or(false);
    if in_flight_count > 0 || restart_pending {
        return ShutdownIfIdleOutcome::BusyPendingDrain { in_flight_count };
    }
    ShutdownIfIdleOutcome::Unreachable
}

pub(crate) fn request_shutdown_if_idle(address: &LocalHostAddress) -> bool {
    matches!(request_shutdown_if_idle_status(address), ShutdownIfIdleOutcome::ShuttingDown)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex as StdMutex};

    fn make_temp_dir(label: &str) -> PathBuf {
        let unique = format!(
            "cairn-local-host-test-{label}-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn spawn_mock_host(
        expected_token: &str,
        responses: Vec<(u16, JsonValue)>,
    ) -> (String, Arc<StdMutex<Vec<(String, String, Option<JsonValue>)>>>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://127.0.0.1:{}", addr.port());
        let recorded = Arc::new(StdMutex::new(Vec::new()));
        let recorded_bg = Arc::clone(&recorded);
        let token = expected_token.to_owned();
        let handle = thread::spawn(move || {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let text = String::from_utf8_lossy(&buf[..n]);
                let (head, payload) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
                let first = head.lines().next().unwrap_or("");
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("").to_owned();
                let path = parts.next().unwrap_or("").to_owned();
                let auth_ok = head
                    .lines()
                    .any(|line| line.eq_ignore_ascii_case(&format!("Authorization: Bearer {token}")));
                let json_body = if payload.trim().is_empty() {
                    None
                } else {
                    serde_json::from_str::<JsonValue>(payload.trim()).ok()
                };
                recorded_bg.lock().unwrap().push((method, path, json_body));
                let (code, resp_json) = if auth_ok {
                    (status, body)
                } else {
                    (401, serde_json::json!({ "error": "unauthorized" }))
                };
                let bytes = serde_json::to_vec(&resp_json).unwrap();
                let resp = format!(
                    "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(&bytes);
                let _ = stream.flush();
            }
        });
        (url, recorded, handle)
    }

    fn write_runtime(dir: &Path, url: &str, token: &str, pid: u32) -> PathBuf {
        let file = runtime_file_path(dir);
        let payload = serde_json::json!({
            "url": url,
            "token": token,
            "pid": pid,
            "appDataDir": dir.to_string_lossy(),
            "runtimeVersion": "1.0.0",
            "entryPath": "/old/cli.mjs",
        });
        fs::write(&file, serde_json::to_vec(&payload).unwrap()).unwrap();
        file
    }

    fn always_alive(_pid: u32) -> bool { true }
    fn always_dead(_pid: u32) -> bool { false }

    #[test]
    fn resolve_app_data_dir_honors_override_and_platform_defaults() {
        assert_eq!(
            resolve_app_data_dir_with(Some("/tmp/custom-data"), Some("/home/u"), None, None, "macos"),
            Some(PathBuf::from("/tmp/custom-data"))
        );
        assert_eq!(
            resolve_app_data_dir_with(None, Some("/Users/alice"), None, None, "macos"),
            Some(PathBuf::from("/Users/alice/Library/Application Support/com.xiechimon.cairn"))
        );
        assert_eq!(
            resolve_app_data_dir_with(None, None, Some("C:\\Users\\alice\\AppData\\Roaming"), None, "windows"),
            Some(PathBuf::from("C:\\Users\\alice\\AppData\\Roaming").join("com.xiechimon.cairn"))
        );
    }

    #[test]
    fn reattaches_to_healthy_detached_host_via_runtime_file() {
        let dir = make_temp_dir("reattach");
        let pid = std::process::id();
        let (url, recorded, handle) = spawn_mock_host(
            "secret-tok",
            vec![
                (200, serde_json::json!({ "ok": true, "pid": pid, "appDataDir": dir.to_string_lossy(), "hostState": "parent_exited_draining", "inFlightCount": 1 })),
                (200, serde_json::json!({ "ok": true, "hostState": "running", "parentPid": 9999, "inFlightCount": 1, "versionMismatch": false, "restartPendingOnIdle": false, "restartRecommended": false })),
            ],
        );
        write_runtime(&dir, &url, "secret-tok", pid);
        let outcome = try_reattach_basic(&dir, 9999, Some("1.0.0"), Some("/old/cli.mjs"), always_alive);
        handle.join().unwrap();
        assert_eq!(
            outcome,
            ReattachOutcome::Attached {
                pid,
                address: LocalHostAddress::new(url, "secret-tok".into()),
                restart_pending_on_idle: false,
            }
        );
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!((calls[0].0.as_str(), calls[0].1.as_str()), ("GET", "/health"));
        assert_eq!((calls[1].0.as_str(), calls[1].1.as_str()), ("POST", "/host/attach"));
        assert_eq!(calls[1].2.as_ref().unwrap()["parentPid"], 9999);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleans_up_stale_runtime_file_when_pid_dead_or_health_unauthorized() {
        let dir = make_temp_dir("stale");
        let file = write_runtime(&dir, "http://127.0.0.1:9", "tok", 424242);
        assert_eq!(try_reattach_basic(&dir, 1234, None, None, always_dead), ReattachOutcome::FreshLaunchRequired);
        assert!(!file.exists());

        let (url, _recorded, handle) = spawn_mock_host("expected-tok", vec![(200, serde_json::json!({ "ok": true }))]);
        let file2 = write_runtime(&dir, &url, "wrong-tok", 424242);
        assert_eq!(try_reattach_basic(&dir, 1234, None, None, always_alive), ReattachOutcome::FreshLaunchRequired);
        handle.join().unwrap();
        assert!(!file2.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn version_mismatch_idle_swaps_cleanly_while_busy_defers_restart() {
        let dir = make_temp_dir("upgrade");
        let pid = 999_999_991;
        let (url_idle, recorded_idle, handle_idle) = spawn_mock_host(
            "tok-idle",
            vec![
                (200, serde_json::json!({ "ok": true, "pid": pid, "appDataDir": dir.to_string_lossy(), "inFlightCount": 0 })),
                (200, serde_json::json!({ "ok": true, "versionMismatch": true, "restartPendingOnIdle": false, "restartRecommended": true })),
                (200, serde_json::json!({ "ok": true, "shuttingDown": true, "inFlightCount": 0 })),
            ],
        );
        let file_idle = write_runtime(&dir, &url_idle, "tok-idle", pid);
        assert_eq!(
            try_reattach_basic(&dir, 2000, Some("2.0.0"), Some("/new/cli.mjs"), always_alive),
            ReattachOutcome::FreshLaunchRequired
        );
        handle_idle.join().unwrap();
        assert!(!file_idle.exists());
        assert_eq!(recorded_idle.lock().unwrap()[2].1, "/host/shutdown-if-idle");

        let (url_busy, recorded_busy, handle_busy) = spawn_mock_host(
            "tok-busy",
            vec![
                (200, serde_json::json!({ "ok": true, "pid": pid, "appDataDir": dir.to_string_lossy(), "inFlightCount": 2 })),
                (200, serde_json::json!({ "ok": true, "versionMismatch": true, "restartPendingOnIdle": true, "restartRecommended": false })),
                (200, serde_json::json!({ "ok": true, "shuttingDown": false, "inFlightCount": 2, "restartPendingOnIdle": true })),
            ],
        );
        let file_busy = write_runtime(&dir, &url_busy, "tok-busy", pid);
        assert_eq!(
            try_reattach_basic(&dir, 2001, Some("2.0.0"), Some("/new/cli.mjs"), always_alive),
            ReattachOutcome::Attached {
                pid,
                address: LocalHostAddress::new(url_busy.clone(), "tok-busy".into()),
                restart_pending_on_idle: true,
            }
        );
        handle_busy.join().unwrap();
        assert!(file_busy.exists());
        assert_eq!(recorded_busy.lock().unwrap().len(), 3);
        assert_eq!(recorded_busy.lock().unwrap()[2].1, "/host/shutdown-if-idle");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn request_shutdown_if_idle_sends_mark_pending_and_respects_busy_refusal() {
        let (url, recorded, handle) = spawn_mock_host(
            "tok-detach",
            vec![(200, serde_json::json!({ "ok": true, "shuttingDown": false, "inFlightCount": 1, "restartPendingOnIdle": true }))],
        );
        assert!(!request_shutdown_if_idle(&LocalHostAddress::new(url, "tok-detach".into())));
        handle.join().unwrap();
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!((calls[0].0.as_str(), calls[0].1.as_str()), ("POST", "/host/shutdown-if-idle"));
        assert_eq!(calls[0].2.as_ref().unwrap()["markPendingIfBusy"], true);
    }

    #[test]
    fn resolve_app_data_dir_isolates_nsh_test_data_dir_and_headless_runs() {
        let space_args = vec![
            "nsh-host".into(),
            "--data-dir".into(),
            "/tmp/nsh-test-isolated".into(),
        ];
        assert_eq!(
            resolve_app_data_dir_with_args(None, &space_args, Some("/Users/alice"), None, None, "macos"),
            Some(PathBuf::from("/tmp/nsh-test-isolated")),
        );

        let eq_args = vec!["nsh-host".into(), "--data-dir=/tmp/nsh-test-eq".into()];
        assert_eq!(
            resolve_app_data_dir_with_args(None, &eq_args, Some("/Users/alice"), None, None, "macos"),
            Some(PathBuf::from("/tmp/nsh-test-eq")),
        );

        let headless_args = vec!["nsh-host".into(), "--headless".into()];
        assert_eq!(
            resolve_app_data_dir_with_args(None, &headless_args, Some("/Users/alice"), None, None, "macos"),
            None,
        );

        assert_eq!(
            resolve_app_data_dir_with_args(
                Some("/tmp/explicit-env"),
                &space_args,
                Some("/Users/alice"),
                None,
                None,
                "macos",
            ),
            Some(PathBuf::from("/tmp/explicit-env")),
        );
    }

    #[test]
    fn custom_data_dir_never_reads_or_shuts_down_live_workstation_runtime_file() {
        let live_home = make_temp_dir("live-home");
        let live_app_dir = live_home.join("Library").join("Application Support").join(APP_DIR_NAME);
        fs::create_dir_all(&live_app_dir).unwrap();
        let isolated_dir = make_temp_dir("isolated-test");

        let (url, recorded, handle) = spawn_mock_host("tok-live", vec![]);
        write_runtime(&live_app_dir, &url, "tok-live", std::process::id());

        let args = vec![
            "nsh-host".into(),
            "--data-dir".into(),
            isolated_dir.to_string_lossy().into_owned(),
        ];
        let resolved = resolve_app_data_dir_with_args(
            None,
            &args,
            Some(live_home.to_string_lossy().as_ref()),
            None,
            None,
            "macos",
        )
        .expect("isolated data dir must resolve");
        assert_eq!(resolved, isolated_dir);

        let outcome = try_reattach_basic(
            &resolved,
            std::process::id(),
            Some("9.9.9-test"),
            Some("/tmp/test-entry.mjs"),
            always_alive,
        );
        assert_eq!(outcome, ReattachOutcome::FreshLaunchRequired);
        handle.join().unwrap();
        assert!(recorded.lock().unwrap().is_empty());
        assert!(runtime_file_path(&live_app_dir).is_file());
        let _ = fs::remove_dir_all(&live_home);
        let _ = fs::remove_dir_all(&isolated_dir);
    }

    #[test]
    fn defers_busy_stale_updater_sidecar_and_swaps_immediately_when_idle() {
        let dir = make_temp_dir("drain-stale-sidecar");
        let pid = 999_999_992;
        let (url_busy, recorded_busy, handle_busy) = spawn_mock_host(
            "tok-busy-stale",
            vec![
                (200, serde_json::json!({ "ok": true, "pid": pid, "appDataDir": dir.to_string_lossy(), "inFlightCount": 2 })),
                (200, serde_json::json!({ "ok": true, "versionMismatch": true, "restartPendingOnIdle": true, "restartRecommended": false })),
                (200, serde_json::json!({ "ok": true, "shuttingDown": false, "inFlightCount": 2, "restartPendingOnIdle": true })),
            ],
        );
        let file_busy = write_runtime(&dir, &url_busy, "tok-busy-stale", pid);
        let outcome_busy = try_reattach_or_swap_in(
            &dir, 2002, Some("2.0.0"),
            Some("/Applications/Cairn.app/Contents/Resources/local-host/runner/dist/cli.mjs"),
            Some("/Applications/Cairn.app/.nsh-updater-old-34341-Contents/Resources/local-host/server"),
            Some("0.1.10341"), always_alive,
        );
        assert_eq!(outcome_busy, ReattachOutcome::Attached {
            pid,
            address: LocalHostAddress::new(url_busy.clone(), "tok-busy-stale".into()),
            restart_pending_on_idle: true,
        });
        assert!(file_busy.exists());
        handle_busy.join().unwrap();
        assert_eq!(recorded_busy.lock().unwrap()[1].1, "/host/attach");
        assert_eq!(recorded_busy.lock().unwrap()[2].1, "/host/shutdown-if-idle");

        let (url_stale, recorded_stale, handle_stale) = spawn_mock_host(
            "tok-stale-exe",
            vec![
                (200, serde_json::json!({ "ok": true, "pid": pid, "appDataDir": dir.to_string_lossy(), "inFlightCount": 0 })),
                (200, serde_json::json!({ "ok": true, "versionMismatch": false, "restartPendingOnIdle": false, "restartRecommended": false })),
                (200, serde_json::json!({ "ok": true, "shuttingDown": true, "inFlightCount": 0 })),
            ],
        );
        let file_stale = write_runtime(&dir, &url_stale, "tok-stale-exe", pid);
        assert_eq!(
            try_reattach_or_swap_in(
                &dir, 2003, Some("1.0.0"),
                Some("/Applications/Cairn.app/Contents/Resources/local-host/runner/dist/cli.mjs"),
                Some("/Applications/Cairn.app/.nsh-updater-old-34341-Contents/Resources/local-host/server"),
                Some("0.1.10341"), always_alive,
            ),
            ReattachOutcome::FreshLaunchRequired
        );
        handle_stale.join().unwrap();
        assert!(!file_stale.exists());
        assert_eq!(recorded_stale.lock().unwrap()[2].1, "/host/shutdown-if-idle");

        let (url_ver, recorded_ver, handle_ver) = spawn_mock_host(
            "tok-app-ver",
            vec![
                (200, serde_json::json!({ "ok": true, "pid": pid, "appDataDir": dir.to_string_lossy(), "appVersion": "0.1.10340" })),
                (200, serde_json::json!({ "ok": true, "versionMismatch": false, "restartPendingOnIdle": false, "restartRecommended": false })),
                (200, serde_json::json!({ "ok": true, "shuttingDown": true, "inFlightCount": 0 })),
            ],
        );
        let file_ver = write_runtime(&dir, &url_ver, "tok-app-ver", pid);
        assert_eq!(
            try_reattach_or_swap_in(
                &dir, 2004, Some("1.0.0"),
                Some("/Applications/Cairn.app/Contents/Resources/local-host/runner/dist/cli.mjs"),
                Some("/Applications/Cairn.app/Contents/Resources/local-host/node"),
                Some("0.1.10341"), always_alive,
            ),
            ReattachOutcome::FreshLaunchRequired
        );
        handle_ver.join().unwrap();
        assert!(!file_ver.exists());
        assert_eq!(recorded_ver.lock().unwrap()[2].1, "/host/shutdown-if-idle");
        let _ = fs::remove_dir_all(&dir);
    }
}
