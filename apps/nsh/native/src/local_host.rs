use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};

use nsh_core::{JsonValue, prelude::*};

use crate::local_host_reattach::{
    ReattachOutcome, ShutdownIfIdleOutcome, is_pid_alive, read_bundled_client_version,
    read_runtime_metadata, cli_data_dir_override, request_shutdown_if_idle,
    request_shutdown_if_idle_status, resolve_app_data_dir, runtime_file_path,
    try_reattach_or_swap_in,
};
use crate::platform::{
    current_bridge,
    local_host_process::{
        SpawnedChild, configure_local_host_command, force_kill_replaced_host_pid,
        running_process_exe_path, runtime_folder as platform_runtime_folder,
        spawn_local_host, stop_orphaned_hosts, terminate_replaced_host_pid,
    },
};


const FOLDER: &str = "local-host";
const FOLDER_OVERRIDE: &str = "CAIRN_NSH_LOCAL_HOST_DIR";
const HELPER_APP_NAME: &str = "Cairn Helper.app";
const HELPER_EXECUTABLE: &str = "Cairn Helper";
const WINDOWS_HOST_EXE: &str = "cairn-host.exe";
const REPLACED_HOST_TERM_WAIT: Duration = Duration::from_secs(2);
const REPLACED_HOST_KILL_WAIT: Duration = Duration::from_millis(500);
const REPLACED_HOST_POLL_INTERVAL: Duration = Duration::from_millis(50);

struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buffer: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 =
                h.wrapping_add(s1).wrapping_add(ch).wrapping_add(Self::K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buffer[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buffer;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize_hex16(mut self) -> String {
        let bit_len = self.total_len.wrapping_mul(8);
        self.update(&[0x80]);
        if self.buf_len > 56 {
            self.buffer[self.buf_len..64].fill(0);
            let block = self.buffer;
            self.compress(&block);
            self.buf_len = 0;
        }
        self.buffer[self.buf_len..56].fill(0);
        self.buffer[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buffer;
        self.compress(&block);
        format!("{:08x}{:08x}", self.state[0], self.state[1])
    }
}

/// Computes the exact same `<version>+<sha256-16hex>` build identity as
/// `desktopHostRuntimeVersion` in `apps/daemon/src/cli.ts`, so in-place macOS
/// app updates whose daemon `package.json` stays `0.2.3` still trigger a clean
/// host swap instead of silently reattaching to `.nsh-updater-old-*` processes.
fn bundled_client_build_version(dir: &Path) -> Option<String> {
    let base_version = read_bundled_client_version(dir)?;
    let runner_path = dir.join("runner").join("dist").join("cli.mjs");
    let Ok(runner_bytes) = fs::read(&runner_path) else {
        return Some(base_version);
    };
    let mut hasher = Sha256::new();
    hasher.update(b"runner\0");
    hasher.update(&runner_bytes);
    let server_path = dir.join("server").join("dist").join("index.mjs");
    if let Ok(server_bytes) = fs::read(&server_path) {
        hasher.update(b"\0server\0");
        hasher.update(&server_bytes);
    }
    Some(format!("{base_version}+{}", hasher.finalize_hex16()))
}

fn is_replaced_updater_exe_path(path: &str) -> bool {
    current_bridge().is_stale_updater_path(path)
}

fn current_app_version() -> String {
    std::env::current_exe()
        .ok()
        .map(|exe| current_bridge().current_app_bundle_version(&exe))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned())
}

fn sweep_unreferenced_updater_backups(active_exe: Option<&str>) {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(exe_dir) = exe.parent() else {
        return;
    };
    let install_root = current_bridge().update_install_root(&exe, exe_dir);
    let active: Vec<String> = active_exe.into_iter().map(str::to_owned).collect();
    let _ = crate::version_updater::cleanup_unreferenced_updater_backups(&install_root, &active);
}

fn is_cairn_host_executable(path: &str) -> bool {
    is_replaced_updater_exe_path(path)
        || path.contains(HELPER_EXECUTABLE)
        || path.contains(WINDOWS_HOST_EXE)
        || path.contains(FOLDER)
        || path.ends_with("/node")
        || path.ends_with("\\node.exe")
}

fn effective_reattach_client_version(
    base_client_version: Option<&str>,
    running_exe_path: Option<&str>,
) -> Option<String> {
    if running_exe_path.is_some_and(is_replaced_updater_exe_path) {
        return Some(format!("{}+replaced-old-bundle", base_client_version.unwrap_or("unknown")));
    }
    base_client_version.map(str::to_owned)
}


fn wait_until_pid_dead(
    pid: u32,
    timeout: Duration,
    pid_alive: &mut dyn FnMut(u32) -> bool,
    sleep_fn: &mut dyn FnMut(Duration),
) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !pid_alive(pid) {
            return true;
        }
        sleep_fn(REPLACED_HOST_POLL_INTERVAL);
    }
    !pid_alive(pid)
}

fn cleanup_lingering_replaced_host(
    prior_pid: u32,
    runtime_file_removed: bool,
    running_exe_path: Option<&str>,
    pid_alive: &mut dyn FnMut(u32) -> bool,
    terminate: &mut dyn FnMut(u32),
    force_kill: &mut dyn FnMut(u32),
    sleep_fn: &mut dyn FnMut(Duration),
) -> bool {
    if !runtime_file_removed || !pid_alive(prior_pid) {
        return false;
    }
    // Guard against PID reuse: if we can inspect the process executable path and it does not
    // look like a Cairn local-host / Node process, never signal an unrelated process.
    if let Some(exe) = running_exe_path
        && !is_cairn_host_executable(exe)
    {
        return false;
    }
    terminate(prior_pid);
    if !wait_until_pid_dead(prior_pid, REPLACED_HOST_TERM_WAIT, pid_alive, sleep_fn) {
        force_kill(prior_pid);
        let _ = wait_until_pid_dead(prior_pid, REPLACED_HOST_KILL_WAIT, pid_alive, sleep_fn);
    }
    true
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct LocalHostAddress {
    url: String,
    token: String,
}

impl LocalHostAddress {
    pub(crate) fn new(url: String, token: String) -> Self {
        Self { url, token }
    }

    pub(crate) fn url(&self) -> &str {
        &self.url
    }

    pub(crate) fn token(&self) -> &str {
        &self.token
    }
}

struct Running {
    child: Option<SpawnedChild>,
    pid: u32,
    address: LocalHostAddress,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

fn running() -> MutexGuard<'static, Option<Running>> {
    RUNNING.lock().unwrap_or_else(|e| e.into_inner())
}

fn folder() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os(FOLDER_OVERRIDE) {
        return Some(PathBuf::from(dir)).filter(|dir| dir.is_dir());
    }
    let exe = std::env::current_exe().ok()?;
    let beside = exe.parent()?;
    let root = current_bridge().app_resources_dir(beside)?;
    Some(root.join(FOLDER)).filter(|dir| dir.is_dir())
}

fn helper_executable_for(dir: &Path) -> Option<PathBuf> {
    if dir.file_name()?.to_str()? != FOLDER {
        return None;
    }
    let resources = dir.parent()?;
    if resources.file_name()?.to_str()? != "Resources" {
        return None;
    }
    let contents = resources.parent()?;
    if contents.file_name()?.to_str()? != "Contents" {
        return None;
    }
    Some(
        contents
            .join("Helpers")
            .join(HELPER_APP_NAME)
            .join("Contents")
            .join("MacOS")
            .join(HELPER_EXECUTABLE),
    )
}

fn resolve_node_executable(dir: &Path) -> PathBuf {
    let bridge = current_bridge();
    if bridge.prefers_macos_helper_executable()
        && let Some(helper) = helper_executable_for(dir)
        && helper.is_file()
    {
        return helper;
    }
    if let Some(branded_name) = bridge.windows_branded_host_exe() {
        let branded = dir.join(branded_name);
        if branded.is_file() {
            return branded;
        }
    }
    dir.join(bridge.node_binary_name())
}

fn runtime_folder() -> Option<PathBuf> {
    platform_runtime_folder(FOLDER_OVERRIDE, &folder, &read_bundled_client_version, &resolve_app_data_dir)
}

fn command_in(dir: &Path) -> Command {
    let node = resolve_node_executable(dir);
    let runner = dir.join("runner").join("dist").join("cli.mjs");
    let mut command = Command::new(node);
    command
        .arg(&runner)
        .args(["desktop-host", "--local", "--no-boot"])
        .env("CAIRN_LOCAL_SERVER_ENTRY", dir.join("server").join("dist").join("index.mjs"))
        .env("CAIRN_LOCAL_RUNNER_ENTRY", &runner)
        .env("CAIRN_PARENT_PID", std::process::id().to_string())
        .env("CAIRN_APP_VERSION", current_app_version())
        .env("JITI_FS_CACHE", "false");
    if std::env::var_os("CAIRN_DESKTOP_DATA_DIR").is_none()
        && let Some(data_dir) = cli_data_dir_override()
    {
        command.env("CAIRN_DESKTOP_DATA_DIR", data_dir);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_local_host_command(&mut command, dir);
    command
}

fn launch() -> Result<Running, String> {
    let dir = runtime_folder().ok_or("local server runtime outside the install directory is unavailable")?;
    let mut command = command_in(&dir);
    let mut child = spawn_local_host(&mut command)?;
    let pid = child.id();
    match read_address(&mut child) {
        Ok(address) => Ok(Running { child: Some(child), pid, address }),
        Err(error) => {
            child.kill_and_wait();
            Err(error)
        }
    }
}


pub(crate) fn read_address(child: &mut SpawnedChild) -> Result<LocalHostAddress, String> {
    let line = child.read_ready_line()?;
    parse_address(&line).ok_or_else(|| "the local server ended before it was ready".into())
}

fn parse_address(line: &str) -> Option<LocalHostAddress> {
    let ready: JsonValue = serde_json::from_str(line).ok()?;
    let text = |key: &str| Some(ready.get(key)?.as_str()?.to_owned());
    (text("event")? == "ready").then_some(())?;
    Some(LocalHostAddress { url: text("url")?, token: text("token")? })
}

fn start() -> Result<LocalHostAddress, String> {
    let mut slot = running();
    if let Some(host) = slot.as_mut() {
        let alive = match host.child.as_mut() {
            Some(child) => child.is_alive(),
            None => is_pid_alive(host.pid),
        };
        if alive {
            return Ok(host.address.clone());
        }
        *slot = None;
    }

    if let (Some(app_data_dir), Some(dir)) = (resolve_app_data_dir(), runtime_folder()) {
        let entry_path = dir.join("runner").join("dist").join("cli.mjs");
        let runtime_path = runtime_file_path(&app_data_dir);
        let prior_alive_pid = read_runtime_metadata(&runtime_path)
            .map(|meta| meta.pid)
            .filter(|&pid| is_pid_alive(pid));
        let running_exe = prior_alive_pid.and_then(running_process_exe_path);
        let app_version = current_app_version();
        let client_version = effective_reattach_client_version(
            bundled_client_build_version(&dir).as_deref(),
            running_exe.as_deref(),
        );
        if let ReattachOutcome::Attached { pid, address, .. } = try_reattach_or_swap_in(
            &app_data_dir,
            std::process::id(),
            client_version.as_deref(),
            entry_path.to_str(),
            running_exe.as_deref(),
            Some(app_version.as_str()),
            is_pid_alive,
        ) {
            sweep_unreferenced_updater_backups(running_exe.as_deref());
            *slot = Some(Running { child: None, pid, address: address.clone() });
            return Ok(address);
        }
        if let Some(stale_pid) = prior_alive_pid {
            let runtime_file_removed = !runtime_path.is_file();
            let _ = cleanup_lingering_replaced_host(
                stale_pid,
                runtime_file_removed,
                running_exe.as_deref(),
                &mut is_pid_alive,
                &mut terminate_replaced_host_pid,
                &mut force_kill_replaced_host_pid,
                &mut std::thread::sleep,
            );
        }
        sweep_unreferenced_updater_backups(None);
    }

    let host = launch()?;
    let address = host.address.clone();
    *slot = Some(host);
    Ok(address)
}

fn detach() {
    let address = running()
        .take()
        .map(|host| host.address)
        .or_else(|| {
            let dir = resolve_app_data_dir()?;
            let meta = read_runtime_metadata(&runtime_file_path(&dir))?;
            if !is_pid_alive(meta.pid) {
                return None;
            }
            Some(LocalHostAddress::new(meta.url, meta.token))
        });
    if let Some(addr) = address {
        let _ = request_shutdown_if_idle(&addr);
    }
}

fn stop_for_update_should_preserve(outcome: ShutdownIfIdleOutcome) -> bool {
    matches!(outcome, ShutdownIfIdleOutcome::BusyPendingDrain { .. })
}

fn stop() {
    if let Some(mut host) = running().take() {
        if let Some(mut child) = host.child.take() {
            child.kill_and_wait();
        } else {
            let exe = running_process_exe_path(host.pid);
            let _ = cleanup_lingering_replaced_host(
                host.pid, true, exe.as_deref(),
                &mut is_pid_alive, &mut terminate_replaced_host_pid,
                &mut force_kill_replaced_host_pid, &mut std::thread::sleep,
            );
        }
    }
    if let Some(app_data_dir) = resolve_app_data_dir() {
        let runtime_path = runtime_file_path(&app_data_dir);
        if let Some(meta) = read_runtime_metadata(&runtime_path) {
            let _ = fs::remove_file(&runtime_path);
            let exe = running_process_exe_path(meta.pid);
            let _ = cleanup_lingering_replaced_host(
                meta.pid, true, exe.as_deref(),
                &mut is_pid_alive, &mut terminate_replaced_host_pid,
                &mut force_kill_replaced_host_pid, &mut std::thread::sleep,
            );
        }
    }
    stop_orphaned_hosts(folder(), WINDOWS_HOST_EXE);
    sweep_unreferenced_updater_backups(None);
}

pub(crate) fn stop_for_update() -> Option<String> {
    if let Some(mut host) = running().take() {
        let outcome = request_shutdown_if_idle_status(&host.address);
        if stop_for_update_should_preserve(outcome) {
            return running_process_exe_path(host.pid);
        }
        if let Some(mut child) = host.child.take() {
            child.kill_and_wait();
        } else {
            let exe = running_process_exe_path(host.pid);
            let _ = cleanup_lingering_replaced_host(
                host.pid, true, exe.as_deref(),
                &mut is_pid_alive, &mut terminate_replaced_host_pid,
                &mut force_kill_replaced_host_pid, &mut std::thread::sleep,
            );
        }
    }
    if let Some(app_data_dir) = resolve_app_data_dir() {
        let runtime_path = runtime_file_path(&app_data_dir);
        if let Some(meta) = read_runtime_metadata(&runtime_path) {
            let addr = LocalHostAddress::new(meta.url, meta.token);
            let outcome = request_shutdown_if_idle_status(&addr);
            if stop_for_update_should_preserve(outcome) && is_pid_alive(meta.pid) {
                return running_process_exe_path(meta.pid);
            }
            let _ = fs::remove_file(&runtime_path);
            let exe = running_process_exe_path(meta.pid);
            let _ = cleanup_lingering_replaced_host(
                meta.pid, true, exe.as_deref(),
                &mut is_pid_alive, &mut terminate_replaced_host_pid,
                &mut force_kill_replaced_host_pid, &mut std::thread::sleep,
            );
        }
    }
    stop_orphaned_hosts(folder(), WINDOWS_HOST_EXE);
    None
}

#[module]
pub struct LocalHost;

#[module]
impl LocalHost {
    pub fn available() -> bool {
        folder().is_some()
    }

    pub async fn start() -> Result<LocalHostAddress, JsError> {
        on_worker(start).await?.map_err(JsError::Error)
    }

    pub async fn detach() -> Result<(), JsError> {
        on_worker(detach).await
    }

    pub async fn stop() -> Result<(), JsError> {
        on_worker(stop).await
    }
}

async fn on_worker<R: Send + 'static>(work: fn() -> R) -> Result<R, JsError> {
    blocking(work).await.map_err(|e| JsError::Error(e.to_string()))
}

#[cfg(test)]
mod tests {
    use crate::platform::local_host_process::pick_windows_runtime_dir;
    use super::*;

    fn ok_prepare(_bundled: &Path, root: &Path, version: &str) -> std::io::Result<PathBuf> {
        Ok(root.join(format!("runtime-{version}")))
    }

    #[test]
    fn windows_runtime_dir_uses_prepared_external_dir() {
        let picked = pick_windows_runtime_dir(
            Path::new("/tmp/install/local-host"),
            Path::new("/tmp/install"),
            Some(Path::new("/tmp/appdata/local-host-runtime")),
            "1.2.3",
            &ok_prepare,
        );
        assert_eq!(picked, Some(PathBuf::from("/tmp/appdata/local-host-runtime/runtime-1.2.3")));
    }

    #[test]
    fn windows_runtime_dir_fails_closed_without_app_data_root() {
        let called = std::cell::Cell::new(false);
        let picked = pick_windows_runtime_dir(
            Path::new("/tmp/install/local-host"),
            Path::new("/tmp/install"),
            None,
            "1.2.3",
            &|b, r, v| {
                called.set(true);
                ok_prepare(b, r, v)
            },
        );
        assert_eq!(picked, None, "missing app-data root must not fall back to bundled");
        assert!(!called.get(), "prepare must not run without a runtime root");
    }

    #[test]
    fn windows_runtime_dir_fails_closed_when_materialize_fails() {
        let picked = pick_windows_runtime_dir(
            Path::new("/tmp/install/local-host"),
            Path::new("/tmp/install"),
            Some(Path::new("/tmp/appdata/local-host-runtime")),
            "1.2.3",
            &|_, _, _| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "locked")),
        );
        assert_eq!(picked, None, "failed copy must not fall back to bundled");
    }

    #[test]
    fn windows_runtime_dir_rejects_prepared_dir_inside_install() {
        let picked = pick_windows_runtime_dir(
            Path::new("/tmp/install/local-host"),
            Path::new("/tmp/install"),
            Some(Path::new("/tmp/install/local-host")),
            "1.2.3",
            &|b, _, _| Ok(b.to_path_buf()),
        );
        assert_eq!(picked, None, "runtime cwd inside <install> locks the directory on Windows");
    }

    #[test]
    fn windows_runtime_dir_allows_sibling_dir_sharing_install_name_prefix() {
        let picked = pick_windows_runtime_dir(
            Path::new("/tmp/install/local-host"),
            Path::new("/tmp/install"),
            Some(Path::new("/tmp/install-runtime")),
            "1.2.3",
            &ok_prepare,
        );
        assert!(picked.is_some(), "Path::starts_with must compare path components, not string prefixes");
    }

    #[test]
    fn command_in_uses_picked_external_runtime_dir() {
        let picked = pick_windows_runtime_dir(
            Path::new("/tmp/install/local-host"),
            Path::new("/tmp/install"),
            Some(Path::new("/tmp/appdata/local-host-runtime")),
            "1.2.3",
            &ok_prepare,
        )
        .expect("external runtime dir must resolve");
        let cmd = command_in(&picked);
        if current_bridge().sets_local_host_current_dir() {
            assert_eq!(cmd.get_current_dir(), Some(picked.as_path()));
        }
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(
            args.first().copied(),
            Some(picked.join("runner").join("dist").join("cli.mjs").as_os_str())
        );
    }

    #[test]
    fn running_a_task_writes_nothing_into_the_signed_app() {
        let command = command_in(Path::new("/Applications/Cairn.app/Contents/Resources/local-host"));
        let cache = command.get_envs().find(|(name, _)| *name == "JITI_FS_CACHE");
        assert_eq!(cache.and_then(|(_, value)| value), Some("false".as_ref()));
    }

    #[test]
    fn only_a_ready_line_gives_an_address() {
        let ready = r#"{"event":"ready","url":"http://127.0.0.1:5","port":5,"token":"k"}"#;
        assert_eq!(
            parse_address(ready),
            Some(LocalHostAddress { url: "http://127.0.0.1:5".into(), token: "k".into() })
        );
        assert_eq!(parse_address(""), None);
        assert_eq!(parse_address(r#"{"event":"other","url":"x","token":"k"}"#), None);
    }

    #[test]
    fn helper_executable_resolves_inside_macos_app_bundle() {
        let dir = Path::new("/Applications/Cairn.app/Contents/Resources/local-host");
        assert_eq!(
            helper_executable_for(dir),
            Some(PathBuf::from(
                "/Applications/Cairn.app/Contents/Helpers/Cairn Helper.app/Contents/MacOS/Cairn Helper"
            ))
        );
        assert_eq!(helper_executable_for(Path::new("/tmp/custom-local-host")), None);
    }

    #[test]
    fn resolve_node_executable_falls_back_when_helper_missing() {
        let dir = Path::new("/tmp/nonexistent-local-host-dir");
        let resolved = resolve_node_executable(dir);
        let expected = dir.join(current_bridge().node_binary_name());
        assert_eq!(resolved, expected);
    }

    #[test]
    fn bundled_client_build_version_matches_cli_sha256_vector_and_detects_in_place_updates() {
        let unique = format!(
            "cairn-build-fp-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("runner").join("dist")).unwrap();
        fs::create_dir_all(dir.join("server").join("dist")).unwrap();
        fs::write(dir.join("runner").join("package.json"), r#"{"version":"0.2.3"}"#).unwrap();
        fs::write(dir.join("runner").join("dist").join("cli.mjs"), "console.log('v1');\n").unwrap();

        // Cross-language SHA-256 test vector matching apps/daemon/src/cli.ts.
        assert_eq!(
            bundled_client_build_version(&dir).as_deref(),
            Some("0.2.3+205de35874eeb669")
        );

        fs::write(dir.join("server").join("dist").join("index.mjs"), "export const s = 1;\n")
            .unwrap();
        assert_eq!(
            bundled_client_build_version(&dir).as_deref(),
            Some("0.2.3+5465b495c07bf646")
        );

        // In-place update at identical path with unchanged 0.2.3 changes fingerprint.
        fs::write(dir.join("runner").join("dist").join("cli.mjs"), "console.log('v2');\n").unwrap();
        assert_ne!(
            bundled_client_build_version(&dir).as_deref(),
            Some("0.2.3+5465b495c07bf646")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_deleted_updater_bundle_paths_and_forces_version_mismatch() {
        assert!(is_replaced_updater_exe_path(
            "/Applications/Cairn.app/.nsh-updater-old-6175-Contents/Helpers/Cairn Helper.app/Contents/MacOS/Cairn Helper"
        ));
        assert!(is_replaced_updater_exe_path("/opt/cairn/local-host/node (deleted)"));
        assert!(is_replaced_updater_exe_path(
            "/Applications/Cairn.app/.Contents-old-34341-1/Resources/local-host/node"
        ));
        assert!(!is_replaced_updater_exe_path(
            "/Applications/Cairn.app/Contents/Helpers/Cairn Helper.app/Contents/MacOS/Cairn Helper"
        ));

        assert_eq!(
            effective_reattach_client_version(
                Some("0.2.3+5465b495c07bf646"),
                Some("/Applications/Cairn.app/.nsh-updater-old-6175-Contents/Helpers/Cairn Helper"),
            )
            .as_deref(),
            Some("0.2.3+5465b495c07bf646+replaced-old-bundle")
        );
        assert_eq!(
            effective_reattach_client_version(
                Some("0.2.3+5465b495c07bf646"),
                Some("/Applications/Cairn.app/Contents/Helpers/Cairn Helper"),
            )
            .as_deref(),
            Some("0.2.3+5465b495c07bf646")
        );
    }

    #[test]
    fn cleanup_lingering_replaced_host_terminates_hung_host_and_skips_unrelated_pids() {
        let mut alive_checks = 0usize;
        let mut terminated = Vec::new();
        let mut killed = Vec::new();
        let acted = cleanup_lingering_replaced_host(
            6199,
            true,
            Some("/Applications/Cairn.app/.nsh-updater-old-6175-Contents/Helpers/Cairn Helper"),
            &mut |_| {
                alive_checks += 1;
                alive_checks <= 2
            },
            &mut |pid| terminated.push(pid),
            &mut |pid| killed.push(pid),
            &mut |_| {},
        );
        assert!(acted);
        assert_eq!(terminated, vec![6199]);
        assert!(killed.is_empty());

        // Must never signal an unrelated recycled process executable.
        let mut unrelated_term = Vec::new();
        let skipped_unrelated = cleanup_lingering_replaced_host(
            7777,
            true,
            Some("/Applications/Safari.app/Contents/MacOS/Safari"),
            &mut |_| true,
            &mut |pid| unrelated_term.push(pid),
            &mut |_| {},
            &mut |_| {},
        );
        assert!(!skipped_unrelated);
        assert!(unrelated_term.is_empty());

        // Must skip if runtime file was not removed or PID already exited.
        let mut skipped_term = Vec::new();
        assert!(!cleanup_lingering_replaced_host(
            6200,
            false,
            Some("/Applications/Cairn.app/Contents/Resources/local-host/node"),
            &mut |_| true,
            &mut |pid| skipped_term.push(pid),
            &mut |_| {},
            &mut |_| {},
        ));
        assert!(!cleanup_lingering_replaced_host(
            6200,
            true,
            Some("/Applications/Cairn.app/Contents/Resources/local-host/node"),
            &mut |_| false,
            &mut |pid| skipped_term.push(pid),
            &mut |_| {},
            &mut |_| {},
        ));
        assert!(skipped_term.is_empty());
    }

    #[test]
    fn stop_for_update_preserves_busy_sidecar_and_stops_idle_or_unreachable() {
        assert!(stop_for_update_should_preserve(ShutdownIfIdleOutcome::BusyPendingDrain {
            in_flight_count: 1,
        }));
        assert!(!stop_for_update_should_preserve(ShutdownIfIdleOutcome::ShuttingDown));
        assert!(!stop_for_update_should_preserve(ShutdownIfIdleOutcome::Unreachable));
    }

}
