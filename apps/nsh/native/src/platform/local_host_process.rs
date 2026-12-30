use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command},
};
#[cfg(target_os = "linux")]
use std::fs;
#[cfg(windows)]
use std::process::Stdio;

#[cfg(unix)]
use crate::local_host_reattach::terminate_pid;
#[cfg(windows)]
use super::local_host_runtime;

pub(crate) enum SpawnedChild {
    Std(Child),
    #[cfg(target_os = "macos")]
    MacDisclaimed {
        pid: i32,
        stdout: Option<std::fs::File>,
        exited: bool,
    },
}

impl SpawnedChild {
    pub(crate) fn id(&self) -> u32 {
        match self {
            Self::Std(child) => child.id(),
            #[cfg(target_os = "macos")]
            Self::MacDisclaimed { pid, .. } => *pid as u32,
        }
    }

    pub(crate) fn is_alive(&mut self) -> bool {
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

    pub(crate) fn read_ready_line(&mut self) -> Result<String, String> {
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

    pub(crate) fn kill_and_wait(&mut self) {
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

pub(crate) fn spawn_local_host(command: &mut Command) -> Result<SpawnedChild, String> {
    #[cfg(target_os = "macos")]
    if let Some(child) = macos_disclaim::spawn_disclaimed(command)? {
        return Ok(child);
    }
    command.spawn().map(SpawnedChild::Std).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
pub(crate) fn running_process_exe_path(pid: u32) -> Option<String> {
    use std::ffi::{c_char, c_int, c_void};
    const RTLD_DEFAULT: *mut c_void = (-2isize) as *mut c_void;
    const PROC_PIDPATHINFO_MAXSIZE: u32 = 4096;
    type ProcPidPathFn = unsafe extern "C" fn(c_int, *mut c_void, u32) -> c_int;
    unsafe extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    let sym = unsafe { dlsym(RTLD_DEFAULT, c"proc_pidpath".as_ptr()) };
    if sym.is_null() {
        return None;
    }
    let proc_pidpath = unsafe { std::mem::transmute::<*mut c_void, ProcPidPathFn>(sym) };
    let mut buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE as usize];
    let len = unsafe { proc_pidpath(pid as c_int, buf.as_mut_ptr().cast(), PROC_PIDPATHINFO_MAXSIZE) };
    if len <= 0 {
        return None;
    }
    buf.truncate(len as usize);
    String::from_utf8(buf).ok()
}

#[cfg(target_os = "linux")]
pub(crate) fn running_process_exe_path(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    fs::read_link(format!("/proc/{pid}/exe"))
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

#[cfg(windows)]
pub(crate) fn running_process_exe_path(pid: u32) -> Option<String> {
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    unsafe extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            process: *mut c_void,
            flags: u32,
            exe_name: *mut u16,
            size: *mut u32,
        ) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    if pid == 0 {
        return None;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let mut buf = vec![0u16; 4096];
    let mut size = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) };
    unsafe {
        let _ = CloseHandle(handle);
    }
    if ok == 0 || size == 0 {
        return None;
    }
    buf.truncate(size as usize);
    String::from_utf16(&buf).ok()
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub(crate) fn running_process_exe_path(_pid: u32) -> Option<String> {
    None
}

#[cfg(unix)]
fn force_kill_pid(pid: u32) {
    if pid == 0 || pid > i32::MAX as u32 {
        return;
    }
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe {
        let _ = kill(pid as i32, 9);
    }
}

#[cfg(unix)]
fn direct_child_pids(parent_pid: u32) -> Vec<u32> {
    let Ok(output) = Command::new("ps")
        .args(["-Ao", "pid=,ppid="])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid = parts.next()?.parse::<u32>().ok()?;
            let ppid = parts.next()?.parse::<u32>().ok()?;
            (ppid == parent_pid && pid != parent_pid).then_some(pid)
        })
        .collect()
}

pub(crate) fn terminate_replaced_host_pid(pid: u32) {
    #[cfg(windows)]
    end_with_children(pid);
    #[cfg(unix)]
    {
        for child_pid in direct_child_pids(pid) {
            terminate_pid(child_pid);
        }
        terminate_pid(pid);
    }
}

pub(crate) fn force_kill_replaced_host_pid(pid: u32) {
    #[cfg(windows)]
    end_with_children(pid);
    #[cfg(unix)]
    {
        for child_pid in direct_child_pids(pid) {
            force_kill_pid(child_pid);
        }
        force_kill_pid(pid);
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

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn pick_windows_runtime_dir(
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
pub(crate) fn runtime_folder(
    folder_override: &str,
    bundled_folder: &dyn Fn() -> Option<PathBuf>,
    read_bundled_version: &dyn Fn(&Path) -> Option<String>,
    resolve_app_data: &dyn Fn() -> Option<PathBuf>,
) -> Option<PathBuf> {
    let install_root = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))?;
    if std::env::var_os(folder_override).is_some() {
        let override_dir = std::env::var_os(folder_override)
            .map(PathBuf::from)
            .filter(|dir| dir.is_dir())?;
        return if override_dir.starts_with(&install_root) { None } else { Some(override_dir) };
    }
    let bundled = bundled_folder()?;
    let version = read_bundled_version(&bundled).unwrap_or_else(|| "bundled".to_string());
    let root = resolve_app_data().map(|dir| local_host_runtime::runtime_root_dir(&dir));
    pick_windows_runtime_dir(
        &bundled,
        &install_root,
        root.as_deref(),
        &version,
        &local_host_runtime::prepare_windows_runtime_dir,
    )
}

#[cfg(not(windows))]
pub(crate) fn runtime_folder(
    _folder_override: &str,
    bundled_folder: &dyn Fn() -> Option<PathBuf>,
    _read_bundled_version: &dyn Fn(&Path) -> Option<String>,
    _resolve_app_data: &dyn Fn() -> Option<PathBuf>,
) -> Option<PathBuf> {
    bundled_folder()
}

pub(crate) fn configure_local_host_command(command: &mut Command, dir: &Path) {
    #[cfg(windows)]
    {
        command.current_dir(dir);
        detached_without_console(command);
    }
    #[cfg(not(windows))]
    let _ = (command, dir);
}

pub(crate) fn stop_orphaned_hosts(folder: Option<PathBuf>, windows_host_exe: &str) {
    #[cfg(windows)]
    {
        let Some(dir) = folder else {
            return;
        };
        if !dir.join(windows_host_exe).is_file() {
            return;
        }
        let mut command = Command::new("taskkill");
        command.args(["/T", "/F", "/IM", windows_host_exe]);
        command.stdout(Stdio::null()).stderr(Stdio::null());
        without_console(&mut command);
        let _ = command.status();
    }
    #[cfg(not(windows))]
    let _ = (folder, windows_host_exe);
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use std::process::{Command, Stdio};

    use super::{macos_disclaim, spawn_local_host};
    use crate::local_host::{LocalHostAddress, read_address};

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
            LocalHostAddress::new("http://127.0.0.1:9".into(), "ok-disclaim".into())
        );
    }

}
