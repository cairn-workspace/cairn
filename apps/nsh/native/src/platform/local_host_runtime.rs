use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

const RUNTIME_ROOT_NAME: &str = "local-host-runtime";
const COMPLETE_MARKER: &str = ".materialized";

static NEXT_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_seq() -> u64 {
    NEXT_SEQ.fetch_add(1, Ordering::Relaxed)
}

pub(crate) fn sanitize_version_dir_name(version: &str) -> String {
    let cleaned: String = version
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if cleaned.is_empty() || cleaned.starts_with('.') {
        "bundled".to_string()
    } else {
        cleaned
    }
}

pub(crate) fn runtime_root_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(RUNTIME_ROOT_NAME)
}

fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn hash_file(hash: &mut u64, path: &Path) -> io::Result<()> {
    let bytes = fs::read(path)?;
    *hash = fnv1a_update(*hash, path.to_string_lossy().as_bytes());
    *hash = fnv1a_update(*hash, &(bytes.len() as u64).to_le_bytes());
    *hash = fnv1a_update(*hash, &bytes);
    Ok(())
}

fn hash_metadata(hash: &mut u64, path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        let modified_nanos = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        *hash = fnv1a_update(*hash, &meta.len().to_le_bytes());
        *hash = fnv1a_update(*hash, &modified_nanos.to_le_bytes());
    }
}

/// Directory name `<sanitized_label>-<fingerprint>` for a bundled `local-host` payload.
///
/// Includes a hash of the server/runner bundles so two desktop builds that share the
/// daemon `package.json` version (`0.2.3`) still get distinct runtime directories and
/// never reuse stale local-host code after an app update.
pub(crate) fn runtime_dir_name(bundled_dir: &Path, version_label: &str) -> io::Result<String> {
    let cli = bundled_dir.join("runner").join("dist").join("cli.mjs");
    let index = bundled_dir.join("server").join("dist").join("index.mjs");
    if !cli.is_file() || !index.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "bundled local-host payload is incomplete",
        ));
    }
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    hash_file(&mut hash, &bundled_dir.join("runner").join("package.json"))?;
    hash_file(&mut hash, &cli)?;
    hash_file(&mut hash, &index)?;
    hash_metadata(&mut hash, &bundled_dir.join("cairn-host.exe"));
    hash_metadata(&mut hash, &bundled_dir.join("node"));
    Ok(format!(
        "{}-{:016x}",
        sanitize_version_dir_name(version_label),
        hash
    ))
}

fn is_complete_runtime(dir: &Path, version_dir_name: &str) -> bool {
    let Ok(marker) = fs::read_to_string(dir.join(COMPLETE_MARKER)) else {
        return false;
    };
    marker.trim() == version_dir_name
        && dir.join("runner").join("dist").join("cli.mjs").is_file()
        && dir.join("server").join("dist").join("index.mjs").is_file()
}

fn copy_dir_all(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        if entry.file_name() == COMPLETE_MARKER {
            continue;
        }
        let from = entry.path();
        let to = target.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_dir_all(&from, &to)?;
        } else if file_type.is_file() {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn retired_sibling(root: &Path, label: &str) -> PathBuf {
    let safe_label: String = label
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .take(48)
        .collect();
    root.join(format!(
        ".retired-{safe_label}-{}-{}",
        std::process::id(),
        next_seq()
    ))
}

fn prune_other_runtime_dirs_with(
    root: &Path,
    keep: &Path,
    rename: &dyn Fn(&Path, &Path) -> io::Result<()>,
) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep || !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let label = entry.file_name().to_string_lossy().into_owned();
        let retired = retired_sibling(root, &label);
        if rename(&path, &retired).is_ok() {
            let _ = fs::remove_dir_all(&retired);
        }
    }
}

pub(crate) fn prune_other_runtime_dirs(root: &Path, keep: &Path) {
    prune_other_runtime_dirs_with(root, keep, &|from, to| fs::rename(from, to));
}

pub(crate) fn prepare_windows_runtime_dir(
    bundled_dir: &Path,
    root: &Path,
    version_label: &str,
) -> io::Result<PathBuf> {
    fs::create_dir_all(root)?;
    let version_dir_name = runtime_dir_name(bundled_dir, version_label)?;
    let target = root.join(&version_dir_name);
    if is_complete_runtime(&target, &version_dir_name) {
        prune_other_runtime_dirs(root, &target);
        return Ok(target);
    }

    let staging = root.join(format!(".staging-{}-{}", std::process::id(), next_seq()));
    let staged_result = (|| {
        copy_dir_all(bundled_dir, &staging)?;
        fs::write(staging.join(COMPLETE_MARKER), &version_dir_name)?;
        Ok(())
    })();
    if let Err(error) = staged_result {
        let _ = fs::remove_dir_all(&staging);
        return Err(error);
    }

    if target.exists() {
        let retired = retired_sibling(root, &version_dir_name);
        if fs::rename(&target, &retired).is_ok() {
            let _ = fs::remove_dir_all(&retired);
        } else {
            let _ = fs::remove_dir_all(&staging);
            return Err(io::Error::new(
                io::ErrorKind::ResourceBusy,
                "previous partial runtime directory is locked",
            ));
        }
    }

    match fs::rename(&staging, &target) {
        Ok(()) => {
            prune_other_runtime_dirs(root, &target);
            Ok(target)
        }
        Err(error) => {
            let _ = fs::remove_dir_all(&staging);
            if is_complete_runtime(&target, &version_dir_name) {
                Ok(target)
            } else {
                Err(error)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::time::Duration;
    use std::time::SystemTime;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "cairn-lhr-{tag}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_bundle(root: &Path, version: &str) {
        fs::create_dir_all(root.join("runner/dist")).unwrap();
        fs::create_dir_all(root.join("server/dist")).unwrap();
        fs::write(
            root.join("runner/package.json"),
            format!("{{\"version\":\"{version}\"}}"),
        )
        .unwrap();
        fs::write(root.join("runner/dist/cli.mjs"), "// runner\n").unwrap();
        fs::write(root.join("server/dist/index.mjs"), "// server\n").unwrap();
        fs::write(root.join("cairn-host.exe"), b"exe-bytes").unwrap();
    }

    #[test]
    fn version_dir_name_rejects_traversal_and_hidden_names() {
        assert_eq!(sanitize_version_dir_name("0.1.123"), "0.1.123");
        assert_eq!(sanitize_version_dir_name("build-1.2+3_4"), "build-1.23_4");
        assert_eq!(sanitize_version_dir_name(".."), "bundled");
        assert_eq!(sanitize_version_dir_name(".hidden"), "bundled");
        assert_eq!(sanitize_version_dir_name("  "), "bundled");
        assert_eq!(sanitize_version_dir_name("a/b\\c"), "abc");
        assert_eq!(sanitize_version_dir_name("../escape"), "bundled");
    }

    fn dir_name_of(path: &Path) -> String {
        path.file_name().unwrap().to_string_lossy().into_owned()
    }

    #[test]
    fn materialized_runtime_is_reused_without_recopy_and_old_sibling_removed() {
        let temp = TempDir::new("reuse");
        let root = runtime_root_dir(&temp.path().join("appdata"));
        let v1_bundle = temp.path().join("bundle-v1");
        let v2_bundle = temp.path().join("bundle-v2");
        write_bundle(&v1_bundle, "1.0.0");
        write_bundle(&v2_bundle, "1.1.0");

        let dir_v1 = prepare_windows_runtime_dir(&v1_bundle, &root, "1.0.0").unwrap();
        assert!(dir_v1.starts_with(&root));
        assert!(dir_v1
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("1.0.0-"));
        assert!(is_complete_runtime(&dir_v1, &dir_name_of(&dir_v1)));

        fs::write(dir_v1.join("runtime-state.log"), "live state").unwrap();
        let dir_v1_again = prepare_windows_runtime_dir(&v1_bundle, &root, "1.0.0").unwrap();
        assert_eq!(dir_v1_again, dir_v1);
        assert_eq!(
            fs::read_to_string(dir_v1.join("runtime-state.log")).unwrap(),
            "live state",
            "reusing a materialized runtime must not overwrite files of a live host"
        );

        let dir_v2 = prepare_windows_runtime_dir(&v2_bundle, &root, "1.1.0").unwrap();
        assert_ne!(dir_v2, dir_v1);
        assert!(is_complete_runtime(&dir_v2, &dir_name_of(&dir_v2)));
        assert!(
            !dir_v1.exists(),
            "old version dir is retired once no process locks it"
        );
    }

    #[test]
    fn changed_bundle_with_unchanged_package_version_gets_fresh_runtime_dir() {
        let temp = TempDir::new("fingerprint");
        let root = temp.path().join("local-host-runtime");
        // Real packaging copies apps/daemon/package.json verbatim (version stays 0.2.3).
        let bundle = temp.path().join("bundled-local-host");
        write_bundle(&bundle, "0.2.3");

        let dir_a = prepare_windows_runtime_dir(&bundle, &root, "0.2.3").unwrap();
        fs::write(
            bundle.join("runner/dist/cli.mjs"),
            "// runner build B (daemon version unchanged)\n",
        )
        .unwrap();
        fs::write(
            bundle.join("server/dist/index.mjs"),
            "// server build B (daemon version unchanged)\n",
        )
        .unwrap();

        let dir_b = prepare_windows_runtime_dir(&bundle, &root, "0.2.3").unwrap();
        assert_ne!(
            dir_a, dir_b,
            "new local-host build must not reuse old runtime dir just because package.json version did not bump"
        );
        assert_eq!(
            fs::read_to_string(dir_b.join("runner/dist/cli.mjs")).unwrap(),
            "// runner build B (daemon version unchanged)\n"
        );
        assert!(!dir_a.exists(), "unlocked previous runtime retired");

        let incomplete = prepare_windows_runtime_dir(&bundle.join("missing"), &root, "0.2.3");
        assert_eq!(incomplete.unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn incomplete_target_dir_is_replaced_cleanly() {
        let temp = TempDir::new("partial");
        let bundle = temp.path().join("bundle");
        write_bundle(&bundle, "2.0.0");
        let root = temp.path().join("local-host-runtime");
        let target_name = runtime_dir_name(&bundle, "2.0.0").unwrap();
        let target = root.join(&target_name);
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("partial-file.tmp"), "cut off").unwrap();

        let prepared = prepare_windows_runtime_dir(&bundle, &root, "2.0.0").unwrap();
        assert_eq!(prepared, target);
        assert!(is_complete_runtime(&prepared, &target_name));
        assert!(!prepared.join("partial-file.tmp").exists());
        assert_eq!(
            fs::read(prepared.join("cairn-host.exe")).unwrap(),
            b"exe-bytes"
        );
    }

    #[test]
    fn prune_keeps_locked_sibling_untouched_and_drops_unlocked_sibling() {
        let temp = TempDir::new("siblings");
        let root = temp.path().join("local-host-runtime");
        let busy = root.join("1.0.0");
        let stale = root.join("1.1.0");
        let current = root.join("1.2.0");
        for dir in [&busy, &stale, &current] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("payload.bin"), b"payload").unwrap();
        }

        prune_other_runtime_dirs_with(&root, &current, &|from, to| {
            if from == busy {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "拒绝访问。 (os error 5)",
                ));
            }
            fs::rename(from, to)
        });

        assert!(
            busy.join("payload.bin").is_file(),
            "when a sibling dir cannot be renamed because a process still holds it, not one file inside it may be deleted"
        );
        assert!(!stale.exists(), "unlocked sibling dir is retired");
        assert!(current.join("payload.bin").is_file(), "current runtime stays intact");
    }

    #[cfg(windows)]
    #[test]
    fn windows_child_hold_until_stopped() {
        let Some(stop_file) = std::env::var_os("CAIRN_LHR_CHILD_STOP") else {
            return;
        };
        let stop_path = PathBuf::from(stop_file);
        if let Some(ready_file) = std::env::var_os("CAIRN_LHR_CHILD_READY") {
            fs::write(ready_file, b"ready").unwrap();
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while !stop_path.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[cfg(windows)]
    struct ChildGuard {
        child: std::process::Child,
        stop_file: PathBuf,
        ready_file: PathBuf,
    }

    #[cfg(windows)]
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = fs::write(&self.stop_file, b"stop");
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while std::time::Instant::now() < deadline {
                if matches!(self.child.try_wait(), Ok(Some(_))) {
                    let _ = fs::remove_file(&self.ready_file);
                    return;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = fs::remove_file(&self.ready_file);
        }
    }

    #[cfg(windows)]
    fn spawn_holder(exe: &Path, cwd: &Path, tag: &str) -> ChildGuard {
        let stop_file = std::env::temp_dir().join(format!(
            "cairn-lhr-stop-{}-{tag}.flag",
            std::process::id()
        ));
        let ready_file = std::env::temp_dir().join(format!(
            "cairn-lhr-ready-{}-{tag}.flag",
            std::process::id()
        ));
        let _ = fs::remove_file(&stop_file);
        let _ = fs::remove_file(&ready_file);
        let mut cmd = std::process::Command::new(exe);
        // Substring filter (no --exact) works both standalone (`tests::...`) and in `cargo test`
        // (`local_host_runtime::tests::...`).
        cmd.arg("windows_child_hold_until_stopped")
            .current_dir(cwd)
            .env("CAIRN_LHR_CHILD_STOP", &stop_file)
            .env("CAIRN_LHR_CHILD_READY", &ready_file)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
        let child = cmd.spawn().expect("spawn holder child");
        let mut guard = ChildGuard {
            child,
            stop_file,
            ready_file,
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while !guard.ready_file.is_file() && std::time::Instant::now() < deadline {
            if let Ok(Some(status)) = guard.child.try_wait() {
                panic!("holder child exited before ready ({status}); tag={tag}");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            guard.ready_file.is_file(),
            "holder child did not report ready within 15s (tag={tag})"
        );
        guard
    }

    #[cfg(windows)]
    fn stop_and_wait(guard: &mut ChildGuard) {
        fs::write(&guard.stop_file, b"stop").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if matches!(guard.child.try_wait(), Ok(Some(_))) {
                let _ = fs::remove_file(&guard.ready_file);
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("holder child did not exit after stop signal");
    }

    #[cfg(windows)]
    #[test]
    fn windows_app_dir_swaps_while_host_runs_outside_it() {
        let temp = TempDir::new("win-swap");
        let install_app = temp.path().join("Programs/Cairn");
        let bundled = install_app.join("local-host");
        write_bundle(&bundled, "1.2.3");
        fs::write(install_app.join("Cairn.exe"), b"app-exe").unwrap();
        let test_exe = std::env::current_exe().unwrap();
        fs::copy(&test_exe, bundled.join("cairn-host.exe")).unwrap();

        // Legacy placement: host and sidecars execute from <install>/local-host.
        let mut legacy_child = spawn_holder(
            &bundled.join("cairn-host.exe"),
            &bundled.join("server"),
            "legacy",
        );
        let probe = install_app.join(".old-local-host-probe");
        let lock_err = fs::rename(&bundled, &probe).unwrap_err();
        assert_eq!(
            lock_err.raw_os_error(),
            Some(5),
            "renaming a directory holding a running exe/CWD must fail with ERROR_ACCESS_DENIED (os error 5), got {lock_err}"
        );
        assert_eq!(lock_err.kind(), io::ErrorKind::PermissionDenied);
        stop_and_wait(&mut legacy_child);

        // Fixed placement: runtime materialized outside <install>; sidecar CWDs and exe live outside <install>.
        let app_data = temp.path().join("appdata/com.xiechimon.cairn");
        let runtime_root = runtime_root_dir(&app_data);
        let runtime_dir =
            prepare_windows_runtime_dir(&bundled, &runtime_root, "1.2.3").unwrap();
        let mut host_child =
            spawn_holder(&runtime_dir.join("cairn-host.exe"), &runtime_dir, "host");
        let mut server_child = spawn_holder(
            &runtime_dir.join("cairn-host.exe"),
            &runtime_dir.join("server"),
            "server",
        );

        // Simulate NSH's swap_entries: stage the next bundle beside <install>, rename each
        // existing top-level entry to .nsh-updater-old-<pid>-<name>, move staged entries into
        // their original paths, then remove the old entries.
        let staging_app = install_app
            .parent()
            .unwrap()
            .join(".staging-Cairn");
        // Keep runner/package.json version unchanged (0.2.3-like) while changing bundle code.
        write_bundle(&staging_app.join("local-host"), "1.2.3");
        fs::write(
            staging_app.join("local-host/runner/dist/cli.mjs"),
            "// runner v1.2.4 app build\n",
        )
        .unwrap();
        fs::write(
            staging_app.join("local-host/server/dist/index.mjs"),
            "// server v1.2.4 app build\n",
        )
        .unwrap();
        fs::write(staging_app.join("Cairn.exe"), b"app-exe-v2").unwrap();

        let old_prefix = format!(".nsh-updater-old-{}-", std::process::id());
        for entry in fs::read_dir(&install_app).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let to = install_app.join(format!("{old_prefix}{name}"));
            fs::rename(&path, &to)
                .expect("old app-dir entry renames while host runs outside install dir");
        }
        for entry in fs::read_dir(&staging_app).unwrap() {
            let path = entry.unwrap().path();
            fs::rename(&path, install_app.join(path.file_name().unwrap()))
                .expect("staged app-dir entry moves into install dir");
        }
        fs::remove_dir_all(&staging_app).unwrap();
        for entry in fs::read_dir(&install_app).unwrap() {
            let path = entry.unwrap().path();
            if path.file_name().unwrap().to_string_lossy().starts_with(&old_prefix) {
                if path.is_dir() {
                    fs::remove_dir_all(&path).unwrap();
                } else {
                    fs::remove_file(&path).unwrap();
                }
            }
        }

        assert_eq!(fs::read(install_app.join("Cairn.exe")).unwrap(), b"app-exe-v2");
        assert_eq!(
            fs::read_to_string(install_app.join("local-host/runner/dist/cli.mjs")).unwrap(),
            "// runner v1.2.4 app build\n"
        );
        assert!(host_child.child.try_wait().unwrap().is_none(), "host stays running");
        assert!(
            server_child.child.try_wait().unwrap().is_none(),
            "sidecar stays running"
        );
        assert!(runtime_dir.join("runner/dist/cli.mjs").is_file());

        // Next launch materializes the updated bundle (package.json version still 1.2.3).
        // Pruning the old runtime while children still run from it must fail at rename and
        // leave every file in it intact.
        let dir_v2 =
            prepare_windows_runtime_dir(&install_app.join("local-host"), &runtime_root, "1.2.3")
                .unwrap();
        assert_ne!(dir_v2, runtime_dir);
        assert_eq!(
            fs::read_to_string(dir_v2.join("runner/dist/cli.mjs")).unwrap(),
            "// runner v1.2.4 app build\n"
        );
        prune_other_runtime_dirs(&runtime_root, &dir_v2);
        assert!(runtime_dir.join(".materialized").is_file());
        assert!(runtime_dir.join("cairn-host.exe").is_file());
        assert!(runtime_dir.join("server/dist/index.mjs").is_file());

        stop_and_wait(&mut host_child);
        stop_and_wait(&mut server_child);
        prune_other_runtime_dirs(&runtime_root, &dir_v2);
        assert!(!runtime_dir.exists(), "old runtime retired once children exited");
        assert!(dir_v2.join("runner/dist/cli.mjs").is_file());
    }
}
