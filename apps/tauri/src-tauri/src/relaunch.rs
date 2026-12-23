use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
use std::ffi::{OsStr, OsString};
#[cfg(target_os = "macos")]
use std::os::unix::process::CommandExt;
#[cfg(target_os = "macos")]
use std::process::{Child, Command, Stdio};
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(target_os = "macos")]
use tauri::Manager;

#[cfg(target_os = "macos")]
static RELAUNCH_PENDING: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
const RELAUNCH_SETTLE_SECS: &str = "0.15";

#[cfg(target_os = "macos")]
const MACOS_RELAUNCH_SCRIPT: &str = r#"pid=$1
open_bin=$2
lsappinfo_bin=$3
settle_secs=$4
bundle=$5
exe=$6
shift 6
i=0
while /bin/kill -0 "$pid" 2>/dev/null && [ "$i" -lt 200 ]; do
  /bin/sleep 0.05
  i=$((i + 1))
done
if [ -x "$lsappinfo_bin" ]; then
  j=0
  while [ -n "$("$lsappinfo_bin" find "pid=$pid" 2>/dev/null)" ] && [ "$j" -lt 40 ]; do
    /bin/sleep 0.05
    j=$((j + 1))
  done
fi
if [ "$settle_secs" != "0" ]; then
  /bin/sleep "$settle_secs"
fi
if [ "$#" -gt 0 ]; then
  "$open_bin" -g "$bundle" --args "$@" && exit 0
else
  "$open_bin" -g "$bundle" && exit 0
fi
exec "$exe" "$@""#;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn resolve_bundle_from_exe(exe_path: &Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name() != Some(std::ffi::OsStr::new("MacOS")) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name() != Some(std::ffi::OsStr::new("Contents")) {
        return None;
    }
    let bundle_root = contents_dir.parent()?;
    if bundle_root
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    {
        Some(bundle_root.to_path_buf())
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn current_bundle_and_exe() -> Option<(PathBuf, PathBuf)> {
    let current_exe = tauri::utils::platform::current_exe().ok()?;
    let bundle_root = resolve_bundle_from_exe(&current_exe)?;
    Some((bundle_root, current_exe))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn resolve_fallback_executable(bundle_root: &Path, current_binary: &Path) -> PathBuf {
    let plist_path = bundle_root.join("Contents").join("Info.plist");
    if let Ok(plist_text) = std::fs::read_to_string(&plist_path) {
        if let Some(exec_name) =
            crate::icon_cache::extract_plist_string_value(&plist_text, "CFBundleExecutable")
        {
            let trimmed = exec_name.trim();
            if !trimmed.is_empty()
                && !trimmed.contains('/')
                && !trimmed.contains('\\')
                && trimmed != "."
                && trimmed != ".."
            {
                return bundle_root.join("Contents").join("MacOS").join(trimmed);
            }
        }
    }
    current_binary.to_path_buf()
}

#[cfg(target_os = "macos")]
pub(crate) fn filter_relaunch_args<I, S>(args: I) -> Vec<OsString>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.into_iter()
        .map(|arg| arg.as_ref().to_os_string())
        .filter(|arg| !arg.to_string_lossy().starts_with("-psn_"))
        .collect()
}

#[cfg(target_os = "macos")]
fn spawn_macos_relauncher<I, S>(
    open_bin: &Path,
    lsappinfo_bin: &Path,
    settle_secs: &str,
    pid: u32,
    bundle_root: &Path,
    executable: &Path,
    args: I,
) -> std::io::Result<Child>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    Command::new("/bin/sh")
        .arg("-c")
        .arg(MACOS_RELAUNCH_SCRIPT)
        .arg("sh")
        .arg(pid.to_string())
        .arg(open_bin)
        .arg(lsappinfo_bin)
        .arg(settle_secs)
        .arg(bundle_root)
        .arg(executable)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
}

pub(crate) fn request(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    if current_bundle_and_exe().is_some() {
        RELAUNCH_PENDING.store(true, Ordering::SeqCst);
        app.exit(0);
        return;
    }
    app.restart();
}

#[cfg(target_os = "macos")]
pub(crate) fn on_exit(app: &tauri::AppHandle) {
    if !RELAUNCH_PENDING.swap(false, Ordering::SeqCst) {
        return;
    }

    tauri_plugin_single_instance::destroy(app);

    let env = app.env();
    let spawned = current_bundle_and_exe()
        .ok_or_else(|| "Cairn is not running from a macOS .app bundle".to_string())
        .and_then(|(bundle_root, current_binary)| {
            let fallback_exe = resolve_fallback_executable(&bundle_root, &current_binary);
            let filtered_args = filter_relaunch_args(env.args_os.iter().skip(1));
            spawn_macos_relauncher(
                Path::new("/usr/bin/open"),
                Path::new("/usr/bin/lsappinfo"),
                RELAUNCH_SETTLE_SECS,
                std::process::id(),
                &bundle_root,
                &fallback_exe,
                filtered_args,
            )
            .map_err(|err| err.to_string())
        });

    if let Err(err) = spawned {
        eprintln!("[cairn-tauri] failed to spawn macOS relauncher: {err}");
        tauri::process::restart(&env);
    }
}

#[cfg(test)]
mod tests {
    use super::{resolve_bundle_from_exe, resolve_fallback_executable};
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_scratch_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn resolve_bundle_from_exe_accepts_app_bundle_and_rejects_dev_binary() {
        assert_eq!(
            resolve_bundle_from_exe(std::path::Path::new(
                "/Applications/Cairn.app/Contents/MacOS/cairn-tauri"
            )),
            Some(PathBuf::from("/Applications/Cairn.app"))
        );
        assert_eq!(
            resolve_bundle_from_exe(std::path::Path::new(
                "/Users/alice/target/debug/cairn-tauri"
            )),
            None
        );
        assert_eq!(
            resolve_bundle_from_exe(std::path::Path::new(
                "/Applications/Cairn/Contents/MacOS/cairn-tauri"
            )),
            None
        );
    }

    #[test]
    fn resolve_fallback_executable_reads_plist_and_rejects_traversal() {
        let root = unique_scratch_dir("cairn-relaunch-plist");
        let app_dir = root.join("Cairn.app");
        let contents = app_dir.join("Contents");
        let macos = contents.join("MacOS");
        std::fs::create_dir_all(&macos).expect("create MacOS dir");
        let current_bin = macos.join("old-bin");

        std::fs::write(
            contents.join("Info.plist"),
            "<dict><key>CFBundleExecutable</key><string>new-cairn</string></dict>",
        )
        .expect("write Info.plist");
        assert_eq!(
            resolve_fallback_executable(&app_dir, &current_bin),
            macos.join("new-cairn")
        );

        std::fs::write(
            contents.join("Info.plist"),
            "<dict><key>CFBundleExecutable</key><string>../evil</string></dict>",
        )
        .expect("write traversal Info.plist");
        assert_eq!(
            resolve_fallback_executable(&app_dir, &current_bin),
            current_bin
        );

        std::fs::write(
            contents.join("Info.plist"),
            "<dict><key>CFBundleExecutable</key><string>..</string></dict>",
        )
        .expect("write dotdot Info.plist");
        assert_eq!(
            resolve_fallback_executable(&app_dir, &current_bin),
            current_bin
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "macos")]
    mod macos_tests {
        use super::super::{filter_relaunch_args, spawn_macos_relauncher};
        use super::unique_scratch_dir;
        use std::ffi::OsString;
        use std::os::unix::fs::PermissionsExt;
        use std::path::Path;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        fn write_exec(path: &Path, body: &str) {
            std::fs::write(path, format!("#!/bin/sh\n{body}\n")).expect("write stub script");
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
                .expect("chmod stub script");
        }

        #[test]
        fn filter_relaunch_args_strips_macos_psn_and_keeps_regular_args() {
            let input = [
                "-psn_0_123456",
                "--host",
                "two words",
                "-psn_1_99",
                "--flag",
            ];
            assert_eq!(
                filter_relaunch_args(input),
                vec![
                    OsString::from("--host"),
                    OsString::from("two words"),
                    OsString::from("--flag"),
                ]
            );
        }

        #[test]
        fn relauncher_waits_for_pid_and_lsappinfo_then_opens_without_new_instance_flag() {
            let dir = unique_scratch_dir("cairn-relaunch-wait");
            std::fs::create_dir_all(&dir).expect("create temp dir");
            let open_out = dir.join("open.out");
            let lsapp_count = dir.join("lsapp.count");
            let open_stub = dir.join("open");
            let lsapp_stub = dir.join("lsappinfo");

            let mut old = Command::new("/bin/sleep")
                .arg("30")
                .stdout(Stdio::null())
                .spawn()
                .expect("spawn dummy old process");
            let old_pid = old.id();

            write_exec(
                &lsapp_stub,
                &format!(
                    "count=0\nif [ -f '{cnt}' ]; then count=$(cat '{cnt}'); fi\ncount=$((count + 1))\necho \"$count\" > '{cnt}'\nif [ \"$count\" -le 2 ]; then\n  echo 'ASN:0x0-0x1-\"Cairn\":'\nfi\n",
                    cnt = lsapp_count.display()
                ),
            );
            write_exec(
                &open_stub,
                &format!(
                    "if /bin/kill -0 {old_pid} 2>/dev/null; then state=alive; else state=exited; fi\nprintf '%s\\n' \"$state\" \"$@\" > '{out}'\n",
                    out = open_out.display()
                ),
            );

            let mut child = spawn_macos_relauncher(
                &open_stub,
                &lsapp_stub,
                "0.05",
                old_pid,
                Path::new("/Applications/Cairn.app"),
                Path::new("/nonexistent"),
                ["--flag", "two words"],
            )
            .expect("spawn relauncher");

            let child_pid = child.id().to_string();
            let deadline = Instant::now() + Duration::from_secs(10);
            let polling = || {
                Command::new("/usr/bin/pgrep")
                    .args(["-P", &child_pid, "sleep"])
                    .stdout(Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
            };
            while !polling() && child.try_wait().expect("poll child").is_none() {
                assert!(Instant::now() < deadline, "relauncher never started polling");
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(!open_out.exists(), "open must not run while old PID is alive");

            let _ = old.kill();
            let _ = old.wait();
            let status = child.wait().expect("wait for relauncher");
            assert!(status.success());

            let recorded = std::fs::read_to_string(&open_out).expect("read open output");
            assert_eq!(
                recorded,
                "exited\n-g\n/Applications/Cairn.app\n--args\n--flag\ntwo words\n"
            );
            assert!(
                !recorded.lines().any(|line| line == "-n"),
                "relauncher must not pass -n to open"
            );
            let polls: usize = std::fs::read_to_string(&lsapp_count)
                .expect("read lsappinfo poll count")
                .trim()
                .parse()
                .expect("parse poll count");
            assert!(polls >= 3, "expected >=3 lsappinfo polls, got {polls}");

            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn relauncher_omits_args_flag_when_no_extra_args() {
            let dir = unique_scratch_dir("cairn-relaunch-noargs");
            std::fs::create_dir_all(&dir).expect("create temp dir");
            let open_out = dir.join("open.out");
            let open_stub = dir.join("open");

            let mut exited = Command::new("/usr/bin/true")
                .spawn()
                .expect("spawn short-lived process");
            let exited_pid = exited.id();
            let _ = exited.wait();

            write_exec(
                &open_stub,
                &format!("printf '%s\\n' \"$@\" > '{}'", open_out.display()),
            );

            let status = spawn_macos_relauncher(
                &open_stub,
                Path::new("/nonexistent/lsappinfo"),
                "0",
                exited_pid,
                Path::new("/Applications/Cairn.app"),
                Path::new("/nonexistent/exe"),
                std::iter::empty::<&str>(),
            )
            .expect("spawn relauncher")
            .wait()
            .expect("wait relauncher");

            assert!(status.success());
            let recorded = std::fs::read_to_string(&open_out).expect("read open output");
            assert_eq!(recorded, "-g\n/Applications/Cairn.app\n");

            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn relauncher_falls_back_to_bundle_executable_when_open_fails() {
            let dir = unique_scratch_dir("cairn-relaunch-fallback");
            std::fs::create_dir_all(&dir).expect("create temp dir");
            let exe_out = dir.join("exe.out");
            let exe_stub = dir.join("cairn-tauri");

            let mut exited = Command::new("/usr/bin/true")
                .spawn()
                .expect("spawn short-lived process");
            let exited_pid = exited.id();
            let _ = exited.wait();

            write_exec(
                &exe_stub,
                &format!("printf '%s\\n' \"$@\" > '{}'", exe_out.display()),
            );

            let status = spawn_macos_relauncher(
                Path::new("/usr/bin/false"),
                Path::new("/nonexistent/lsappinfo"),
                "0",
                exited_pid,
                Path::new("/Applications/Cairn.app"),
                &exe_stub,
                ["--flag", "two words"],
            )
            .expect("spawn relauncher")
            .wait()
            .expect("wait relauncher");

            assert!(status.success());
            let recorded = std::fs::read_to_string(&exe_out).expect("read exe output");
            assert_eq!(recorded, "--flag\ntwo words\n");

            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
