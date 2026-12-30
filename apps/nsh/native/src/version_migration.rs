//! Flat-to-versioned migration planner and non-destructive generation staging (#7934 C2).
//!
//! Staging copies a verified NSH payload into `<install>/versions/.staging-<gen>` and
//! publishes it through C1 `publish_staged_generation`. It never overwrites root
//! `Cairn.exe`, `nsh/`, or Inno-owned `unins*` files while old processes may run.
//! Activation only replaces `state/current.json` via C1 atomic pointer writes.

use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use super::version_store::{
    CurrentPointer, format_generation_id, generation_dir, is_valid_generation_id, read_pointer,
    retry_on_windows_lock, switch_pointer, write_pointer_atomic,
};

static NEXT_STAGE_SEQ: AtomicU64 = AtomicU64::new(1);

const LAYOUT_DIRS: [&str; 4] = ["versions", "state", "retired", "launcher"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallLayout {
    Flat,
    Versioned,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlatCleanupPlan {
    pub inno_owned_at_root: Vec<String>,
    pub layout_dirs: Vec<String>,
    pub retire_entries: Vec<String>,
    pub root_exe: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedGeneration {
    pub generation: String,
    pub generation_dir: PathBuf,
}

fn invalid_data(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

fn invalid_input(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}

pub fn detect_layout(install_root: &Path) -> io::Result<InstallLayout> {
    if install_root.join("state").join("current.json").exists() {
        let pointer =
            read_pointer(install_root)?.ok_or_else(|| invalid_data("current.json is missing"))?;
        if !generation_dir(install_root, &pointer.generation)?.is_dir() {
            return Err(invalid_data(
                "current.json points to missing generation directory",
            ));
        }
        return Ok(InstallLayout::Versioned);
    }
    if install_root.join("Cairn.exe").is_file() {
        return Ok(InstallLayout::Flat);
    }
    Err(invalid_data(
        "install root has neither current.json nor root Cairn.exe",
    ))
}

fn is_inno_uninstaller_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let rest = match lower.strip_prefix("unins") {
        Some(r) => r,
        None => return false,
    };
    let digit_count = rest.chars().take_while(|c| c.is_ascii_digit()).count();
    digit_count >= 1 && matches!(&rest[digit_count..], ".exe" | ".dat" | ".msg")
}

pub fn plan_flat_cleanup(install_root: &Path) -> io::Result<FlatCleanupPlan> {
    let mut inno_owned_at_root = Vec::new();
    let mut layout_dirs = Vec::new();
    let mut retire_entries = Vec::new();
    for entry in fs::read_dir(install_root)? {
        let name = entry?
            .file_name()
            .into_string()
            .map_err(|_| invalid_data("non-UTF8 file name in install root"))?;
        if LAYOUT_DIRS.contains(&name.as_str()) {
            layout_dirs.push(name);
        } else if is_inno_uninstaller_file(&name) {
            inno_owned_at_root.push(name);
        } else if name != "Cairn.exe" {
            retire_entries.push(name);
        }
    }
    inno_owned_at_root.sort();
    layout_dirs.sort();
    retire_entries.sort();
    Ok(FlatCleanupPlan {
        inno_owned_at_root,
        layout_dirs,
        retire_entries,
        root_exe: "Cairn.exe".to_string(),
    })
}

fn copy_dir_fresh(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if file_type.is_symlink() {
            return Err(invalid_input("refusing symlink inside generation payload"));
        } else if file_type.is_dir() {
            copy_dir_fresh(&entry.path(), &target)?;
        } else if file_type.is_file() {
            let src_file = entry.path();
            retry_on_windows_lock(|| fs::copy(&src_file, &target))?;
        }
    }
    Ok(())
}

/// Materialize an immutable `<install>/versions/<gen>/` from a verified NSH payload
/// without touching any file a running flat or previous-generation process uses.
pub fn stage_generation(
    install_root: &Path,
    payload_dir: &Path,
    version: &str,
    content_hash: &str,
) -> io::Result<StagedGeneration> {
    if !payload_dir.join("Cairn.exe").is_file() || !payload_dir.join("nsh").is_dir() {
        return Err(invalid_input(
            "payload_dir must be a full NSH app directory with Cairn.exe and nsh/",
        ));
    }
    let generation = format_generation_id(version, content_hash)?;
    let target = generation_dir(install_root, &generation)?;
    if !target.is_dir() {
        let versions_dir = install_root.join("versions");
        fs::create_dir_all(&versions_dir)?;
        let seq = NEXT_STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
        let staging = versions_dir.join(format!(
            ".staging-{generation}-{}-{seq}",
            std::process::id()
        ));
        if let Err(err) = copy_dir_fresh(payload_dir, &staging) {
            let _ = retry_on_windows_lock(|| fs::remove_dir_all(&staging));
            return Err(err);
        }
        if let Err(err) = retry_on_windows_lock(|| fs::rename(&staging, &target)) {
            let _ = retry_on_windows_lock(|| fs::remove_dir_all(&staging));
            if !target.is_dir() {
                return Err(err);
            }
        }
    }
    Ok(StagedGeneration {
        generation,
        generation_dir: target,
    })
}

/// Switch `state/current.json` to a materialized generation using only C1 atomic
/// pointer primitives. Initial flat->versioned switch writes an initial pointer
/// with `previous: None`; subsequent switches go through C1 `switch_pointer`.
pub fn activate_generation(
    install_root: &Path,
    generation: &str,
    now_unix_ms: u64,
) -> io::Result<CurrentPointer> {
    if !is_valid_generation_id(generation) {
        return Err(invalid_input("invalid generation id"));
    }
    match read_pointer(install_root)? {
        Some(_existing) => switch_pointer(install_root, generation, now_unix_ms),
        None => {
            if !generation_dir(install_root, generation)?.is_dir() {
                return Err(invalid_input("candidate generation is not materialized"));
            }
            let pointer = CurrentPointer {
                generation: generation.to_string(),
                previous: None,
                switched_at_unix_ms: now_unix_ms,
            };
            write_pointer_atomic(install_root, &pointer)?;
            Ok(pointer)
        }
    }
}

/// Best-effort retirement of old flat payload files into `<install>/retired/`.
/// Locked files are skipped and never fail the update; Inno `unins*` stay at root.
pub fn retire_old_flat_entries(install_root: &Path, now_unix_ms: u64) -> io::Result<usize> {
    let plan = plan_flat_cleanup(install_root)?;
    let retired_dir = install_root
        .join("retired")
        .join(format!("flat-{now_unix_ms}"));
    let mut moved = 0;
    for name in plan.retire_entries {
        let from = install_root.join(&name);
        if !from.exists() {
            continue;
        }
        fs::create_dir_all(&retired_dir)?;
        if fs::rename(&from, retired_dir.join(&name)).is_ok() {
            moved += 1;
        }
    }
    Ok(moved)
}

/// Open a persistent handle used only by tests to hold a Windows file lock.
#[cfg(test)]
pub(crate) fn hold_file_lock(path: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new().write(true).open(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("cairn-vmig-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_fake_payload(root: &Path, marker: &str) {
        fs::create_dir_all(root.join("nsh/assets")).unwrap();
        fs::create_dir_all(root.join("local-host")).unwrap();
        fs::write(root.join("Cairn.exe"), format!("inner-exe-{marker}")).unwrap();
        fs::write(root.join("nsh/assets/nsh-updater.json"), "{}").unwrap();
        fs::write(
            root.join("local-host/runner.bin"),
            format!("runner-{marker}"),
        )
        .unwrap();
    }

    #[test]
    fn concurrent_stage_generation_for_same_candidate_never_clobbers_or_leaks() {
        for round in 0..8 {
            let tmp = TempRoot::new(&format!("conc-stage-{round}"));
            let root = tmp.path().join("install");
            let payload = tmp.path().join("payload");
            fs::create_dir_all(&root).unwrap();
            write_fake_payload(&payload, "conc");
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
            let mut handles = Vec::new();
            for _ in 0..4 {
                let b = std::sync::Arc::clone(&barrier);
                let r = root.clone();
                let p = payload.clone();
                handles.push(std::thread::spawn(move || {
                    b.wait();
                    stage_generation(&r, &p, "0.1.99", "deadbeef12345678")
                }));
            }
            for h in handles {
                let res = h.join().expect("thread panicked");
                assert!(res.is_ok(), "round {round} concurrent stage_generation failed: {res:?}");
            }
            let target = root.join("versions/0.1.99-deadbeef12345678");
            assert_eq!(fs::read(target.join("Cairn.exe")).unwrap(), b"inner-exe-conc");
            assert_eq!(fs::read(target.join("local-host/runner.bin")).unwrap(), b"runner-conc");
            let leftovers: Vec<String> = fs::read_dir(root.join("versions"))
                .unwrap()
                .filter_map(|e| e.ok())
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.starts_with(".staging-"))
                .collect();
            assert!(leftovers.is_empty(), "leftover staging dirs: {leftovers:?}");
        }
    }

    #[test]
    fn cleanup_plan_keeps_inno_files_and_layout_dirs_at_root() {
        let tmp = TempRoot::new("cleanup");
        let root = tmp.path();
        for name in [
            "unins000.exe",
            "unins000.dat",
            "unins000.msg",
            "UNINS001.EXE",
        ] {
            fs::write(root.join(name), b"inno").unwrap();
        }
        fs::write(root.join("Cairn.exe"), b"old-inner").unwrap();
        fs::create_dir_all(root.join("nsh")).unwrap();
        for d in LAYOUT_DIRS {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        fs::write(root.join("nsh.dll"), b"dll").unwrap();

        let plan = plan_flat_cleanup(root).unwrap();
        assert_eq!(
            plan.inno_owned_at_root,
            vec![
                "UNINS001.EXE",
                "unins000.dat",
                "unins000.exe",
                "unins000.msg"
            ]
        );
        assert_eq!(
            plan.layout_dirs,
            vec!["launcher", "retired", "state", "versions"]
        );
        assert_eq!(plan.retire_entries, vec!["nsh", "nsh.dll"]);
        assert!(!plan.retire_entries.contains(&"Cairn.exe".to_string()));
    }

    #[test]
    fn flat_staging_and_pointer_switch_succeed_while_old_flat_files_are_locked() {
        let tmp = TempRoot::new("flat-live");
        let root = tmp.path();
        write_fake_payload(root, "old");
        for ext in ["exe", "dat", "msg"] {
            fs::write(root.join(format!("unins000.{ext}")), b"inno-owned").unwrap();
        }
        assert_eq!(detect_layout(root).unwrap(), InstallLayout::Flat);

        // Hold an open write handle inside flat `<install>/nsh` (denies delete/rename on Windows).
        let locked = hold_file_lock(&root.join("nsh/assets/nsh-updater.json")).unwrap();

        let new_payload = TempRoot::new("payload");
        write_fake_payload(new_payload.path(), "new");
        let staged =
            stage_generation(root, new_payload.path(), "0.1.9999", "9f86d081884c").unwrap();
        assert_eq!(staged.generation, "0.1.9999-9f86d081884c");
        assert!(
            staged
                .generation_dir
                .join("nsh/assets/nsh-updater.json")
                .is_file()
        );

        // Pointer activation touches only state/current.json, never locked dirs.
        let ptr = activate_generation(root, &staged.generation, 10_000).unwrap();
        assert_eq!(ptr.generation, staged.generation);
        assert_eq!(ptr.previous, None);
        assert_eq!(read_pointer(root).unwrap(), Some(ptr));
        assert_eq!(detect_layout(root).unwrap(), InstallLayout::Versioned);

        // Best-effort cleanup never errors and never touches root exe, Inno files or new gen.
        retire_old_flat_entries(root, 10_001).unwrap();
        assert!(
            !root.join("local-host").exists(),
            "unlocked payload dir is retired"
        );
        if crate::platform::current_bridge().uses_windows_lock_retry() {
            assert!(
                root.join("nsh").is_dir(),
                "on Windows an open child handle locks its parent directory from rename"
            );
        }
        assert_eq!(
            fs::read(root.join("Cairn.exe")).unwrap(),
            b"inner-exe-old".to_vec()
        );
        for ext in ["exe", "dat", "msg"] {
            assert!(root.join(format!("unins000.{ext}")).exists());
        }
        assert!(
            staged
                .generation_dir
                .join("local-host/runner.bin")
                .is_file()
        );

        // Once old handle is released, a later retry retires the previously locked dir.
        drop(locked);
        retire_old_flat_entries(root, 10_002).unwrap();
        assert!(!root.join("nsh").exists());
    }

    #[test]
    fn versioned_staging_is_immutable_and_sets_previous_pointer() {
        let tmp = TempRoot::new("v2v");
        let root = tmp.path();
        let g1_payload = TempRoot::new("p1");
        write_fake_payload(g1_payload.path(), "g1");
        let g1 = stage_generation(root, g1_payload.path(), "0.1.10", "aaaaaaaa1111").unwrap();
        activate_generation(root, &g1.generation, 1_000).unwrap();

        let g2_payload = TempRoot::new("p2");
        write_fake_payload(g2_payload.path(), "g2");
        let g2 = stage_generation(root, g2_payload.path(), "0.1.11", "bbbbbbbb2222").unwrap();
        // Idempotent re-stage of the same content-addressed generation never overwrites.
        fs::write(g2_payload.path().join("Cairn.exe"), b"tampered").unwrap();
        let again = stage_generation(root, g2_payload.path(), "0.1.11", "bbbbbbbb2222").unwrap();
        assert_eq!(
            fs::read(again.generation_dir.join("Cairn.exe")).unwrap(),
            b"inner-exe-g2".to_vec()
        );

        let ptr = activate_generation(root, &g2.generation, 2_000).unwrap();
        assert_eq!(ptr.generation, g2.generation);
        assert_eq!(ptr.previous.as_deref(), Some(g1.generation.as_str()));
        assert!(g1.generation_dir.is_dir(), "old generation stays untouched");
    }

    #[test]
    fn broken_versioned_pointer_fails_closed_instead_of_falling_back_to_flat() {
        let tmp = TempRoot::new("broken");
        let root = tmp.path();
        fs::write(root.join("Cairn.exe"), b"exe").unwrap();
        fs::create_dir_all(root.join("state")).unwrap();
        fs::write(
            root.join("state/current.json"),
            r#"{"generation":"../escape","switchedAtUnixMs":1}"#,
        )
        .unwrap();
        assert!(detect_layout(root).is_err());
    }

    #[test]
    fn windows_prep_script_compiles_version_resource_into_pe_launcher_with_real_rc() {
        if !crate::platform::current_bridge().uses_windows_lock_retry() {
            return;
        }
        use std::process::Command;

        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir
            .ancestors()
            .nth(3)
            .expect("repo root above apps/nsh/native");
        let script = repo_root.join("scripts/release/prepare-windows-versioned-layout.mjs");
        assert!(script.is_file(), "missing {}", script.display());

        let tmp = TempRoot::new("rc-include-smoke");
        let out_exe = tmp.path().join("outer-launcher.exe");
        let code = concat!(
            "import { pathToFileURL } from 'node:url';\n",
            "const scriptPath = process.env.CAIRN_RC_SCRIPT;\n",
            "const outExe = process.env.CAIRN_RC_OUT_EXE;\n",
            "const m = await import(pathToFileURL(scriptPath).href);\n",
            "const r = m.compileOuterLauncher({ version: '0.1.9999', outExe });\n",
            "console.log('COMPILED_OK=' + r.size);\n",
        );
        let output = Command::new("node")
            .args(["--input-type=module", "-e", code])
            .env("CAIRN_RC_SCRIPT", &script)
            .env("CAIRN_RC_OUT_EXE", &out_exe)
            .env_remove("INCLUDE")
            .output()
            .expect("spawn node to run compileOuterLauncher");
        assert!(
            output.status.success(),
            "compileOuterLauncher failed on Windows (status={:?})\nstdout:\n{}\nstderr:\n{}",
            output.status.code(),
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        let bytes = fs::read(&out_exe).expect("outer launcher PE file written");
        assert!(bytes.len() > 0 && bytes.len() <= 3 * 1024 * 1024);
        assert_eq!(
            &bytes[..2],
            b"MZ",
            "compiled outer launcher is not a PE binary"
        );
    }
}
