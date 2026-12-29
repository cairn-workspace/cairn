//! Tiny stable outer launcher for versioned Windows installs (#7934 C2).
//!
//! Built directly with `rustc` (no Cargo crate dependencies). Never modified in place.
//! Reads `<install>/state/current.json` and launches `versions/<gen>/Cairn.exe` with
//! inherited args, cwd and environment. Supervises until the inner process exits:
//! - `WM_CLOSE` to this process is forwarded to the inner top-level windows, so
//!   `CloseMainWindow()` / `taskkill` (without `/F`) close the real app cleanly.
//! - A Windows Job Object with `KILL_ON_JOB_CLOSE` ensures force-killing the outer
//!   process never leaves orphan inner processes holding install files.

#![cfg_attr(windows, windows_subsystem = "windows")]

use std::io;
#[cfg(windows)]
use std::sync::atomic::{AtomicU32, Ordering};
#[cfg(windows)]
use std::{fs, path::Path};

fn invalid_data(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

/// Mirrors C1 `version_store::is_valid_generation_id` (ASCII safe chars, no
/// traversal or Windows reserved device stem).
fn is_valid_generation_id(id: &str) -> bool {
    if id.is_empty()
        || id.len() > 120
        || id.starts_with('.')
        || id.starts_with('-')
        || id.contains("..")
    {
        return false;
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return false;
    }
    let stem = id.split('.').next().unwrap_or(id).to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && (b'1'..=b'9').contains(&stem.as_bytes()[3]))
}

/// Minimal strict reader for C1 `state/current.json`: extracts `"generation"`
/// from a flat JSON object of string/number/null fields without any crate.
fn read_generation_from_pointer_json(text: &str) -> io::Result<String> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    let skip_ws = |i: &mut usize| {
        while *i < bytes.len() && matches!(bytes[*i], b' ' | b'\t' | b'\r' | b'\n') {
            *i += 1;
        }
    };
    skip_ws(&mut i);
    if bytes.get(i) != Some(&b'{') {
        return Err(invalid_data("current.json must be a JSON object"));
    }
    i += 1;
    let mut found: Option<String> = None;
    loop {
        skip_ws(&mut i);
        if bytes.get(i) == Some(&b'}') {
            i += 1;
            break;
        }
        if bytes.get(i) != Some(&b'"') {
            return Err(invalid_data("expected JSON string key in current.json"));
        }
        i += 1;
        let key_start = i;
        while i < bytes.len() && bytes[i] != b'"' {
            if bytes[i] == b'\\' {
                return Err(invalid_data("escaped key not expected in current.json"));
            }
            i += 1;
        }
        if i >= bytes.len() {
            return Err(invalid_data("unterminated JSON key"));
        }
        let key = &text[key_start..i];
        i += 1;
        skip_ws(&mut i);
        if bytes.get(i) != Some(&b':') {
            return Err(invalid_data("expected ':' in current.json"));
        }
        i += 1;
        skip_ws(&mut i);
        if key == "generation" {
            if bytes.get(i) != Some(&b'"') {
                return Err(invalid_data("generation must be a JSON string"));
            }
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != b'"' {
                if bytes[i] == b'\\' || bytes[i] < 0x20 {
                    return Err(invalid_data("escaped/control char in generation id"));
                }
                i += 1;
            }
            if i >= bytes.len() {
                return Err(invalid_data("unterminated generation string"));
            }
            found = Some(text[val_start..i].to_string());
            i += 1;
        } else {
            if bytes.get(i) == Some(&b'"') {
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    if bytes[i] == b'\\' {
                        i += 1;
                    }
                    i += 1;
                }
                if i >= bytes.len() {
                    return Err(invalid_data("unterminated string value"));
                }
                i += 1;
            } else {
                while i < bytes.len()
                    && !matches!(bytes[i], b',' | b'}' | b' ' | b'\t' | b'\r' | b'\n')
                {
                    i += 1;
                }
            }
        }
        skip_ws(&mut i);
        match bytes.get(i) {
            Some(b',') => i += 1,
            Some(b'}') => {
                i += 1;
                break;
            }
            _ => return Err(invalid_data("malformed separator in current.json")),
        }
    }
    skip_ws(&mut i);
    if i != bytes.len() {
        return Err(invalid_data("trailing data after current.json object"));
    }
    let generation = found.ok_or_else(|| invalid_data("current.json missing generation"))?;
    if !is_valid_generation_id(&generation) {
        return Err(invalid_data("current.json generation id is unsafe"));
    }
    Ok(generation)
}

#[cfg(windows)]
fn resolve_inner_exe(install_root: &Path) -> io::Result<(String, std::path::PathBuf)> {
    let text = fs::read_to_string(install_root.join("state").join("current.json"))?;
    let generation = read_generation_from_pointer_json(&text)?;
    let inner = install_root
        .join("versions")
        .join(&generation)
        .join("Cairn.exe");
    if !inner.is_file() {
        return Err(invalid_data("active generation Cairn.exe is missing"));
    }
    Ok((generation, inner))
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Command;
    use std::ptr::{null, null_mut};
    use std::thread;
    use std::time::Duration;

    const WM_CLOSE: u32 = 0x0010;
    const WM_DESTROY: u32 = 0x0002;
    const WM_QUIT: u32 = 0x0012;
    const PM_REMOVE: u32 = 0x0001;
    const SW_SHOWNA: i32 = 8;
    const WS_OVERLAPPEDWINDOW: u32 = 0x00CF_0000;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    static CHILD_PID: AtomicU32 = AtomicU32::new(0);

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct Msg {
        hwnd: *mut c_void,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt: Point,
    }

    #[repr(C)]
    struct WndClassW {
        style: u32,
        lpfn_wnd_proc: usize,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: *mut c_void,
        h_icon: *mut c_void,
        h_cursor: *mut c_void,
        hbr_background: *mut c_void,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
    }

    #[repr(C)]
    struct JobBasicLimitInfo {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobExtLimitInfo {
        basic: JobBasicLimitInfo,
        io: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClassW(wc: *const WndClassW) -> u16;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            w: i32,
            h: i32,
            parent: *mut c_void,
            menu: *mut c_void,
            instance: *mut c_void,
            param: *mut c_void,
        ) -> *mut c_void;
        fn ShowWindow(hwnd: *mut c_void, cmd_show: i32) -> i32;
        fn DefWindowProcW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn PeekMessageW(msg: *mut Msg, hwnd: *mut c_void, min: u32, max: u32, remove: u32) -> i32;
        fn TranslateMessage(msg: *const Msg) -> i32;
        fn DispatchMessageW(msg: *const Msg) -> isize;
        fn PostMessageW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn EnumWindows(cb: extern "system" fn(*mut c_void, isize) -> i32, lparam: isize) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, pid: *mut u32) -> u32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetModuleHandleW(name: *const u16) -> *mut c_void;
        fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            class: i32,
            info: *mut c_void,
            len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    extern "system" fn enum_child_windows(hwnd: *mut c_void, target_pid: isize) -> i32 {
        unsafe {
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == target_pid as u32 && IsWindowVisible(hwnd) != 0 {
                PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
        }
        1
    }

    fn forward_close_to_child() {
        let pid = CHILD_PID.load(Ordering::Relaxed);
        if pid != 0 {
            unsafe {
                EnumWindows(enum_child_windows, pid as isize);
            }
        }
    }

    extern "system" fn outer_wnd_proc(
        hwnd: *mut c_void,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        match msg {
            WM_CLOSE => {
                forward_close_to_child();
                0
            }
            WM_DESTROY => 0,
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn create_offscreen_message_window() -> *mut c_void {
        unsafe {
            let hinst = GetModuleHandleW(null());
            let class_name = wide("CairnVersionedOuterLauncherWindow");
            let mut wc: WndClassW = std::mem::zeroed();
            wc.lpfn_wnd_proc = outer_wnd_proc as usize;
            wc.h_instance = hinst;
            wc.lpsz_class_name = class_name.as_ptr();
            RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                0,
                class_name.as_ptr(),
                wide("Cairn").as_ptr(),
                WS_OVERLAPPEDWINDOW,
                -32000,
                -32000,
                160,
                40,
                null_mut(),
                null_mut(),
                hinst,
                null_mut(),
            );
            if !hwnd.is_null() {
                ShowWindow(hwnd, SW_SHOWNA);
            }
            hwnd
        }
    }

    unsafe fn create_job_for_child(child_handle: *mut c_void) -> *mut c_void {
        unsafe {
            let job = CreateJobObjectW(null_mut(), null());
            if job.is_null() {
                return null_mut();
            }
            let mut info: JobExtLimitInfo = std::mem::zeroed();
            info.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of::<JobExtLimitInfo>() as u32,
            ) != 0
                && AssignProcessToJobObject(job, child_handle) != 0;
            if !ok {
                CloseHandle(job);
                return null_mut();
            }
            job
        }
    }

    pub fn run_supervised(inner: PathBuf, launch_cwd: &Path) -> io::Result<i32> {
        let mut child = Command::new(&inner)
            .args(std::env::args_os().skip(1))
            .current_dir(launch_cwd)
            .spawn()?;
        let child_pid = child.id();
        CHILD_PID.store(child_pid, Ordering::Relaxed);

        unsafe {
            let job = create_job_for_child(child.as_raw_handle() as *mut c_void);
            let _hwnd = create_offscreen_message_window();
            let exit_code = loop {
                let mut msg: Msg = std::mem::zeroed();
                while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    if msg.message == WM_QUIT {
                        continue;
                    }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                if let Some(status) = child.try_wait()? {
                    break status.code().unwrap_or(1);
                }
                thread::sleep(Duration::from_millis(50));
            };
            // Child already exited; closing job handle cannot terminate inner work.
            if !job.is_null() {
                CloseHandle(job);
            }
            Ok(exit_code)
        }
    }
}

fn main() {
    #[cfg(windows)]
    {
        let root = match std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
        {
            Some(r) => r,
            None => std::process::exit(2),
        };
        let (_gen, inner) = match resolve_inner_exe(&root) {
            Ok(v) => v,
            Err(err) => {
                eprintln!("cairn-launcher: cannot resolve current generation: {err}");
                std::process::exit(3);
            }
        };
        let cwd = std::env::current_dir().unwrap_or_else(|_| root.clone());
        match win::run_supervised(inner, &cwd) {
            Ok(code) => std::process::exit(code),
            Err(err) => {
                eprintln!("cairn-launcher: failed to supervise inner app: {err}");
                std::process::exit(4);
            }
        }
    }
    #[cfg(not(windows))]
    {
        eprintln!("cairn-launcher is a Windows-only outer launcher");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_json_reader_accepts_c1_format_and_rejects_unsafe_ids() {
        assert_eq!(
            read_generation_from_pointer_json(
                r#"{"generation":"0.1.9999-9f86d081884c","previous":null,"switchedAtUnixMs":123}"#
            )
            .unwrap(),
            "0.1.9999-9f86d081884c"
        );
        assert_eq!(
            read_generation_from_pointer_json(
                "  {\n  \"previous\": \"0.1.9998-aaaaaaaaaaaa\", \"switchedAtUnixMs\": 12, \"generation\" : \"0.1.9999-bbbbbbbbbbbb\" }\n"
            )
            .unwrap(),
            "0.1.9999-bbbbbbbbbbbb"
        );
        for bad in [
            r#"{"generation":"../escape","switchedAtUnixMs":1}"#,
            r#"{"generation":"a/b","switchedAtUnixMs":1}"#,
            r#"{"generation":"CON","switchedAtUnixMs":1}"#,
            r#"{"generation":"a..b","switchedAtUnixMs":1}"#,
            r#"{"previous":"0.1.1-aaaaaaaa","switchedAtUnixMs":1}"#,
            r#"{"generation":"0.1.1-aaaaaaaa","switchedAtUnixMs":1"#,
            r#"{"generation":"0.1.1-aaaaaaaa","switchedAtUnixMs":1} trailing"#,
        ] {
            assert!(
                read_generation_from_pointer_json(bad).is_err(),
                "must reject: {bad}"
            );
        }
    }

    #[test]
    fn generation_id_rules_match_c1_examples() {
        assert!(is_valid_generation_id("0.1.10023-9f86d081884c"));
        assert!(is_valid_generation_id("LPT9-v2"));
        assert!(is_valid_generation_id("COM10"));
        assert!(!is_valid_generation_id(".staging-x"));
        assert!(!is_valid_generation_id("LPT9.txt"));
    }
}
