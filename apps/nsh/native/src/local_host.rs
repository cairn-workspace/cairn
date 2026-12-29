use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Mutex, MutexGuard},
};

use nsh_core::{JsonValue, prelude::*};

use crate::local_host_reattach::{
    ReattachOutcome, is_pid_alive, read_bundled_client_version, read_runtime_metadata,
    cli_data_dir_override, request_shutdown_if_idle, resolve_app_data_dir, runtime_file_path,
    try_reattach_or_swap_in,
};
#[cfg(unix)]
use crate::local_host_reattach::terminate_pid;
#[cfg(windows)]
use crate::local_host_runtime;

enum SpawnedChild {
    Std(Child),
    #[cfg(target_os = "macos")]
    MacDisclaimed {
        pid: i32,
        stdout: Option<std::fs::File>,
        exited: bool,
    },
}

impl SpawnedChild {
    fn id(&self) -> u32 {
        match self {
            Self::Std(child) => child.id(),
            #[cfg(target_os = "macos")]
            Self::MacDisclaimed { pid, .. } => *pid as u32,
        }
    }

    fn is_alive(&mut self) -> bool {
        match self {
            Self::Std(child) => matches!(child.try_wait(), Ok(None)),
            #[cfg(target_os = "macos")]
            Self::MacDisclaimed { pid, exited, .. } => {
                if *exited {
                    return false;
                }
                let alive = macos_disclaim::try_wait_alive(*pid);
                if !alive {
                    *exited = true;
                }
                alive
            }
        }
    }

    fn read_ready_line(&mut self) -> Result<String, String> {
        let mut line = String::new();
        match self {
            Self::Std(child) => {
                let stdout = child.stdout.take().ok_or("the local server gave no output")?;
                BufReader::new(stdout).read_line(&mut line).map_err(|e| e.to_string())?;
            }
            #[cfg(target_os = "macos")]
            Self::MacDisclaimed { stdout, .. } => {
                let file = stdout.take().ok_or("the local server gave no output")?;
                BufReader::new(file).read_line(&mut line).map_err(|e| e.to_string())?;
            }
        }
        Ok(line)
    }

    fn kill_and_wait(&mut self) {
        match self {
            Self::Std(child) => {
                #[cfg(windows)]
                end_with_children(child.id());
                let _ = child.kill();
                let _ = child.wait();
            }
            #[cfg(target_os = "macos")]
            Self::MacDisclaimed { pid, exited, .. } => {
                if !*exited {
                    macos_disclaim::kill_and_wait(*pid);
                    *exited = true;
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_disclaim {
    use std::{
        collections::BTreeMap,
        ffi::{CStr, CString, OsString, c_char, c_int, c_void},
        fs::File,
        io,
        os::unix::{ffi::OsStrExt, io::FromRawFd},
        process::Command,
        ptr,
    };

    use super::SpawnedChild;

    type PosixSpawnFileActions = *mut c_void;
    type PosixSpawnAttr = *mut c_void;
    type SetDisclaimFn = unsafe extern "C" fn(*mut PosixSpawnAttr, c_int) -> c_int;

    const RTLD_DEFAULT: *mut c_void = (-2isize) as *mut c_void;
    const O_RDONLY: c_int = 0;
    const O_WRONLY: c_int = 1;
    const F_SETFD: c_int = 2;
    const FD_CLOEXEC: c_int = 1;
    const WNOHANG: c_int = 1;
    const SIGKILL: c_int = 9;

    unsafe extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn pipe(fds: *mut c_int) -> c_int;
        fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
        fn close(fd: c_int) -> c_int;
        fn kill(pid: c_int, sig: c_int) -> c_int;
        fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
        fn posix_spawn_file_actions_init(actions: *mut PosixSpawnFileActions) -> c_int;
        fn posix_spawn_file_actions_destroy(actions: *mut PosixSpawnFileActions) -> c_int;
        fn posix_spawn_file_actions_addopen(
            actions: *mut PosixSpawnFileActions,
            fd: c_int,
            path: *const c_char,
            oflag: c_int,
            mode: u16,
        ) -> c_int;
        fn posix_spawn_file_actions_adddup2(
            actions: *mut PosixSpawnFileActions,
            fd: c_int,
            newfd: c_int,
        ) -> c_int;
        fn posix_spawn_file_actions_addclose(
            actions: *mut PosixSpawnFileActions,
            fd: c_int,
        ) -> c_int;
        fn posix_spawnattr_init(attr: *mut PosixSpawnAttr) -> c_int;
        fn posix_spawnattr_destroy(attr: *mut PosixSpawnAttr) -> c_int;
        fn posix_spawn(
            pid: *mut c_int,
            path: *const c_char,
            file_actions: *const PosixSpawnFileActions,
            attrp: *const PosixSpawnAttr,
            argv: *const *mut c_char,
            envp: *const *mut c_char,
        ) -> c_int;
    }

    fn resolve_setdisclaim() -> Option<SetDisclaimFn> {
        let sym = unsafe { dlsym(RTLD_DEFAULT, c"responsibility_spawnattrs_setdisclaim".as_ptr()) };
        if sym.is_null() {
            return None;
        }
        Some(unsafe { std::mem::transmute::<*mut c_void, SetDisclaimFn>(sym) })
    }

    fn cstring_os(value: &std::ffi::OsStr, label: &str) -> Result<CString, String> {
        CString::new(value.as_bytes()).map_err(|_| format!("{label} contains interior NUL byte"))
    }

    fn build_envp(command: &Command) -> Result<Vec<CString>, String> {
        let mut merged: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
        for (key, value) in command.get_envs() {
            match value {
                Some(val) => {
                    merged.insert(key.to_os_string(), val.to_os_string());
                }
                None => {
                    merged.remove(key);
                }
            }
        }
        let mut envp = Vec::with_capacity(merged.len());
        for (key, val) in merged {
            let mut bytes = Vec::with_capacity(key.len() + 1 + val.len());
            bytes.extend_from_slice(key.as_bytes());
            bytes.push(b'=');
            bytes.extend_from_slice(val.as_bytes());
            if let Ok(entry) = CString::new(bytes) {
                envp.push(entry);
            }
        }
        Ok(envp)
    }

    fn check_rc(rc: c_int, op: &str) -> Result<(), String> {
        if rc == 0 {
            return Ok(());
        }
        Err(format!("{op} failed: {}", io::Error::from_raw_os_error(rc)))
    }

    pub fn spawn_disclaimed(command: &Command) -> Result<Option<SpawnedChild>, String> {
        let Some(setdisclaim) = resolve_setdisclaim() else {
            return Ok(None);
        };
        let program = cstring_os(command.get_program(), "program")?;
        let mut argv_c: Vec<CString> = Vec::new();
        argv_c.push(program.clone());
        for arg in command.get_args() {
            argv_c.push(cstring_os(arg, "arg")?);
        }
        let mut argv_ptrs: Vec<*mut c_char> =
            argv_c.iter().map(|s| s.as_ptr().cast_mut()).collect();
        argv_ptrs.push(ptr::null_mut());

        let envp_c = build_envp(command)?;
        let mut envp_ptrs: Vec<*mut c_char> =
            envp_c.iter().map(|s| s.as_ptr().cast_mut()).collect();
        envp_ptrs.push(ptr::null_mut());

        let mut fds = [-1 as c_int; 2];
        if unsafe { pipe(fds.as_mut_ptr()) } != 0 {
            return Err(format!("pipe failed: {}", io::Error::last_os_error()));
        }
        let read_fd = fds[0];
        let write_fd = fds[1];
        unsafe {
            let _ = fcntl(read_fd, F_SETFD, FD_CLOEXEC);
        }

        let devnull: &CStr = c"/dev/null";
        let mut actions: PosixSpawnFileActions = ptr::null_mut();
        let mut attr: PosixSpawnAttr = ptr::null_mut();
        let mut actions_ready = false;
        let mut attr_ready = false;

        let spawned = (|| -> Result<i32, String> {
            check_rc(
                unsafe { posix_spawn_file_actions_init(&mut actions) },
                "posix_spawn_file_actions_init",
            )?;
            actions_ready = true;
            check_rc(
                unsafe { posix_spawn_file_actions_addopen(&mut actions, 0, devnull.as_ptr(), O_RDONLY, 0) },
                "posix_spawn_file_actions_addopen(stdin)",
            )?;
            check_rc(
                unsafe { posix_spawn_file_actions_adddup2(&mut actions, write_fd, 1) },
                "posix_spawn_file_actions_adddup2(stdout)",
            )?;
            check_rc(
                unsafe { posix_spawn_file_actions_addopen(&mut actions, 2, devnull.as_ptr(), O_WRONLY, 0) },
                "posix_spawn_file_actions_addopen(stderr)",
            )?;
            check_rc(
                unsafe { posix_spawn_file_actions_addclose(&mut actions, read_fd) },
                "posix_spawn_file_actions_addclose(read)",
            )?;
            check_rc(
                unsafe { posix_spawn_file_actions_addclose(&mut actions, write_fd) },
                "posix_spawn_file_actions_addclose(write)",
            )?;

            check_rc(unsafe { posix_spawnattr_init(&mut attr) }, "posix_spawnattr_init")?;
            attr_ready = true;
            check_rc(
                unsafe { setdisclaim(&mut attr, 1) },
                "responsibility_spawnattrs_setdisclaim",
            )?;

            let mut pid: c_int = 0;
            check_rc(
                unsafe {
                    posix_spawn(
                        &mut pid,
                        program.as_ptr(),
                        &actions,
                        &attr,
                        argv_ptrs.as_ptr(),
                        envp_ptrs.as_ptr(),
                    )
                },
                "posix_spawn",
            )?;
            Ok(pid)
        })();

        unsafe {
            if actions_ready {
                let _ = posix_spawn_file_actions_destroy(&mut actions);
            }
            if attr_ready {
                let _ = posix_spawnattr_destroy(&mut attr);
            }
            let _ = close(write_fd);
        }

        match spawned {
            Ok(pid) => {
                let stdout = unsafe { File::from_raw_fd(read_fd) };
                Ok(Some(SpawnedChild::MacDisclaimed { pid, stdout: Some(stdout), exited: false }))
            }
            Err(err) => {
                unsafe {
                    let _ = close(read_fd);
                }
                Err(err)
            }
        }
    }

    pub fn try_wait_alive(pid: i32) -> bool {
        let mut status: c_int = 0;
        let rc = unsafe { waitpid(pid, &mut status, WNOHANG) };
        rc == 0
    }

    pub fn kill_and_wait(pid: i32) {
        let mut status: c_int = 0;
        unsafe {
            let _ = kill(pid, SIGKILL);
            let _ = waitpid(pid, &mut status, 0);
        }
    }

    #[cfg(test)]
    pub fn responsible_pid_for(pid: i32) -> Option<i32> {
        type GetResponsibleFn = unsafe extern "C" fn(c_int) -> c_int;
        let sym = unsafe {
            dlsym(RTLD_DEFAULT, c"responsibility_get_pid_responsible_for_pid".as_ptr())
        };
        if sym.is_null() {
            return None;
        }
        let get_responsible = unsafe { std::mem::transmute::<*mut c_void, GetResponsibleFn>(sym) };
        let resp = unsafe { get_responsible(pid) };
        (resp >= 0).then_some(resp)
    }
}

fn spawn_local_host(command: &mut Command) -> Result<SpawnedChild, String> {
    #[cfg(target_os = "macos")]
    if let Some(child) = macos_disclaim::spawn_disclaimed(command)? {
        return Ok(child);
    }
    command.spawn().map(SpawnedChild::Std).map_err(|e| e.to_string())
}

const FOLDER: &str = "local-host";
const FOLDER_OVERRIDE: &str = "CAIRN_NSH_LOCAL_HOST_DIR";
const HELPER_APP_NAME: &str = "Cairn Helper.app";
const HELPER_EXECUTABLE: &str = "Cairn Helper";
const WINDOWS_HOST_EXE: &str = "cairn-host.exe";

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
    let root = if cfg!(target_os = "macos") { beside.parent()?.join("Resources") } else { beside.into() };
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
    if cfg!(target_os = "macos")
        && let Some(helper) = helper_executable_for(dir)
        && helper.is_file()
    {
        return helper;
    }
    if cfg!(windows) {
        let branded = dir.join(WINDOWS_HOST_EXE);
        if branded.is_file() {
            return branded;
        }
        return dir.join("node.exe");
    }
    dir.join("node")
}

/// Picks the external local-host runtime directory on Windows. Never falls back
/// to `bundled_dir` inside `<install>`: a missing app-data root, a failed runtime
/// copy, or a prepared directory inside `<install>` all return `None` so the
/// caller fails closed instead of holding working directories, executables, or
/// DLLs inside the install directory during an update swap.
#[cfg_attr(not(windows), allow(dead_code))]
fn pick_windows_runtime_dir(
    bundled_dir: &Path,
    install_root: &Path,
    runtime_root: Option<&Path>,
    version: &str,
    prepare: &dyn Fn(&Path, &Path, &str) -> std::io::Result<PathBuf>,
) -> Option<PathBuf> {
    let root = runtime_root?;
    let dir = prepare(bundled_dir, root, version).ok()?;
    if dir.starts_with(install_root) { None } else { Some(dir) }
}

#[cfg(windows)]
fn runtime_folder() -> Option<PathBuf> {
    let install_root = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))?;
    if std::env::var_os(FOLDER_OVERRIDE).is_some() {
        let override_dir = std::env::var_os(FOLDER_OVERRIDE)
            .map(PathBuf::from)
            .filter(|dir| dir.is_dir())?;
        return if override_dir.starts_with(&install_root) { None } else { Some(override_dir) };
    }
    let bundled = folder()?;
    let version = read_bundled_client_version(&bundled).unwrap_or_else(|| "bundled".to_string());
    let root = resolve_app_data_dir().map(|dir| local_host_runtime::runtime_root_dir(&dir));
    pick_windows_runtime_dir(
        &bundled,
        &install_root,
        root.as_deref(),
        &version,
        &local_host_runtime::prepare_windows_runtime_dir,
    )
}

#[cfg(not(windows))]
fn runtime_folder() -> Option<PathBuf> {
    folder()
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
    #[cfg(windows)]
    command.current_dir(dir);
    #[cfg(windows)]
    detached_without_console(&mut command);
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

#[cfg(windows)]
fn without_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(windows)]
fn detached_without_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
}

#[cfg(windows)]
fn end_with_children(pid: u32) {
    let mut command = Command::new("taskkill");
    command.args(["/T", "/F", "/PID", &pid.to_string()]);
    command.stdout(Stdio::null()).stderr(Stdio::null());
    without_console(&mut command);
    let _ = command.status();
}

fn read_address(child: &mut SpawnedChild) -> Result<LocalHostAddress, String> {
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
        let client_version = read_bundled_client_version(&dir);
        if let ReattachOutcome::Attached { pid, address, .. } = try_reattach_or_swap_in(
            &app_data_dir,
            std::process::id(),
            client_version.as_deref(),
            entry_path.to_str(),
            is_pid_alive,
        ) {
            *slot = Some(Running { child: None, pid, address: address.clone() });
            return Ok(address);
        }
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

#[cfg(windows)]
fn stop_orphaned_windows_hosts() {
    let Some(dir) = folder() else {
        return;
    };
    if !dir.join(WINDOWS_HOST_EXE).is_file() {
        return;
    }
    let mut command = Command::new("taskkill");
    command.args(["/T", "/F", "/IM", WINDOWS_HOST_EXE]);
    command.stdout(Stdio::null()).stderr(Stdio::null());
    without_console(&mut command);
    let _ = command.status();
}

fn stop() {
    if let Some(mut host) = running().take() {
        if let Some(mut child) = host.child.take() {
            child.kill_and_wait();
        } else {
            #[cfg(windows)]
            end_with_children(host.pid);
            #[cfg(unix)]
            terminate_pid(host.pid);
        }
    }
    #[cfg(windows)]
    stop_orphaned_windows_hosts();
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
        #[cfg(windows)]
        assert_eq!(cmd.get_current_dir(), Some(picked.as_path()));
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
        let expected = if cfg!(windows) { dir.join("node.exe") } else { dir.join("node") };
        assert_eq!(resolved, expected);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn disclaimed_child_owns_its_own_tcc_responsibility() {
        let self_resp = macos_disclaim::responsible_pid_for(std::process::id() as i32)
            .expect("responsibility_get_pid_responsible_for_pid must be available on macOS");

        let mut plain = Command::new("/bin/sleep")
            .arg("10")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn plain sleep");
        let plain_resp = macos_disclaim::responsible_pid_for(plain.id() as i32)
            .expect("plain child responsible pid");
        let _ = plain.kill();
        let _ = plain.wait();
        assert_eq!(
            plain_resp, self_resp,
            "plain child inherits parent TCC responsibility without disclaim"
        );

        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("10");
        let mut disclaimed = spawn_local_host(&mut cmd).expect("spawn disclaimed sleep");
        let child_pid = disclaimed.id() as i32;
        let disclaimed_resp = macos_disclaim::responsible_pid_for(child_pid)
            .expect("disclaimed child responsible pid");
        disclaimed.kill_and_wait();
        assert_eq!(
            disclaimed_resp, child_pid,
            "disclaimed child must own its own TCC responsibility"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn disclaimed_spawn_pipes_ready_line_and_env() {
        let mut cmd = Command::new("/bin/sh");
        cmd.args([
            "-c",
            r#"printf '{"event":"ready","url":"http://127.0.0.1:9","token":"%s"}\n' "$CAIRN_TEST_TOKEN""#,
        ])
        .env("CAIRN_TEST_TOKEN", "ok-disclaim");
        let mut child = spawn_local_host(&mut cmd).expect("spawn disclaimed shell");
        let addr = read_address(&mut child).expect("parse ready line from disclaimed child");
        child.kill_and_wait();
        assert_eq!(
            addr,
            LocalHostAddress { url: "http://127.0.0.1:9".into(), token: "ok-disclaim".into() }
        );
    }
}
