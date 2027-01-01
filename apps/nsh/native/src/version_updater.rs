//! Native bridge for #7934 C3: stage verified downloads into immutable generations,
//! atomically switch `state/current.json`, prepare `pending-boot.json` and hand off to
//! the outer launcher (never NSH's `installOnQuit` / `installAndRestart` exit-hook swap).

use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use nsh_core::prelude::*;

use crate::version_migration::{activate_generation, stage_generation};
use crate::version_store::{
    BootDecision, BootSignal, CurrentPointer, PendingBoot, UpdateOutcome, UpdateResultRecord,
    acquire_generation_lease, begin_pending_boot, format_generation_id, generation_dir,
    plan_boot_decision, read_leased_generations, read_pointer, retire_stale_generations,
    retry_on_windows_lock, should_back_off_auto_retry, sweep_retired, write_pointer_atomic,
};

const DEFAULT_BOOT_TIMEOUT_MS: u64 = 20_000;
const MACOS_ROLLBACK_BACKUP_DIR: &str = ".Contents-rollback";
static NEXT_SCRATCH_SEQ: AtomicU64 = AtomicU64::new(1);
static STAGE_LOCK: Mutex<()> = Mutex::new(());
static HANDOFF_INTENT_LOCK: Mutex<()> = Mutex::new(());
static MACOS_RELAUNCH_CLAIMED: AtomicBool = AtomicBool::new(false);
static MACOS_QUIT_WATCHER_SPAWNED_PID: AtomicU32 = AtomicU32::new(0);

fn next_scratch_seq() -> u64 {
    NEXT_SCRATCH_SEQ.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct VersionStageInfo {
    pub generation: String,
    pub root: String,
    pub outer: String,
    pub inner: String,
}

fn invalid_data(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

fn io_other(err: impl std::fmt::Display) -> io::Error {
    io::Error::other(err.to_string())
}

fn io_err_message(err: &io::Error) -> String {
    match err.raw_os_error() {
        Some(code) => format!("{err} (os error {code})"),
        None => err.to_string(),
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn install_root_from_exe_path(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    if dir
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        == Some("versions")
    {
        return dir.parent().and_then(Path::parent).map(Path::to_path_buf);
    }
    Some(dir.to_path_buf())
}

fn running_generation_from_exe_path(exe: &Path) -> Option<String> {
    let dir = exe.parent()?;
    if dir
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        == Some("versions")
    {
        return dir.file_name().and_then(|n| n.to_str()).map(str::to_string);
    }
    None
}

fn resolve_root_or_current(install_root_arg: &str) -> io::Result<PathBuf> {
    if !install_root_arg.trim().is_empty() {
        return Ok(PathBuf::from(install_root_arg));
    }
    let exe = std::env::current_exe()?;
    install_root_from_exe_path(&exe).ok_or_else(|| invalid_data("cannot resolve install root"))
}

fn write_atomic_text(path: &Path, content: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("state.json");
    let tmp = path.with_file_name(format!(
        ".{file_name}.tmp-{}-{}-{}",
        std::process::id(),
        now_unix_ms(),
        next_scratch_seq()
    ));
    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
    }
    if let Err(err) = retry_on_windows_lock(|| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn write_update_result(install_root: &Path, record: &UpdateResultRecord) -> io::Result<()> {
    write_atomic_text(
        &install_root.join("state").join("update-result.json"),
        &record.to_json_string(),
    )
}

fn read_update_result_json_with<F>(mut read_fn: F) -> String
where
    F: FnMut() -> io::Result<String>,
{
    read_fn()
        .ok()
        .filter(|text| UpdateResultRecord::from_json_str(text).is_ok())
        .unwrap_or_default()
}

fn read_update_result(install_root: &Path) -> io::Result<Option<UpdateResultRecord>> {
    let path = install_root.join("state").join("update-result.json");
    match retry_on_windows_lock(|| fs::read_to_string(&path)) {
        Ok(text) => UpdateResultRecord::from_json_str(&text).map(Some),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn write_pending_boot_file(
    install_root: &Path,
    pending: &PendingBoot,
    archive_path: &Path,
    timeout_ms: u64,
) -> io::Result<()> {
    let body = serde_json::json!({
        "candidate": pending.candidate,
        "rollbackTo": pending.rollback_to,
        "startedAtUnixMs": pending.started_at_unix_ms,
        "archivePath": archive_path.to_string_lossy(),
        "timeoutMs": timeout_ms,
    });
    write_atomic_text(
        &install_root.join("state").join("pending-boot.json"),
        &body.to_string(),
    )
}

fn read_pending_boot_entry(install_root: &Path) -> io::Result<Option<(PendingBoot, PathBuf, u64)>> {
    let path = install_root.join("state").join("pending-boot.json");
    let text = match retry_on_windows_lock(|| fs::read_to_string(&path)) {
        Ok(t) => t,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| invalid_data(&format!("bad pending-boot.json: {e}")))?;
    let candidate = v
        .get("candidate")
        .and_then(|x| x.as_str())
        .ok_or_else(|| invalid_data("pending-boot missing candidate"))?
        .to_string();
    let rollback_to = v
        .get("rollbackTo")
        .and_then(|x| x.as_str())
        .ok_or_else(|| invalid_data("pending-boot missing rollbackTo"))?
        .to_string();
    let started_at_unix_ms = v
        .get("startedAtUnixMs")
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let timeout_ms = v
        .get("timeoutMs")
        .and_then(|x| x.as_u64())
        .unwrap_or(DEFAULT_BOOT_TIMEOUT_MS);
    let archive_path = v
        .get("archivePath")
        .and_then(|x| x.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| install_root.join("state"));
    Ok(Some((
        PendingBoot {
            candidate,
            rollback_to,
            started_at_unix_ms,
        },
        archive_path,
        timeout_ms,
    )))
}

fn remove_file_idempotent_with<F>(mut remove_fn: F) -> io::Result<()>
where
    F: FnMut() -> io::Result<()>,
{
    match remove_fn() {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn mark_boot_healthy_with_remover<F>(
    install_root: &Path,
    running_generation: Option<&str>,
    now_ms: u64,
    mut remove_pending: F,
) -> io::Result<bool>
where
    F: FnMut(&Path) -> io::Result<()>,
{
    let _stage_guard = STAGE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some((pending, archive_path, timeout_ms)) = read_pending_boot_entry(install_root)? else {
        return Ok(false);
    };
    let Some(running) = running_generation else {
        return Ok(false);
    };
    if running != pending.candidate {
        return Ok(false);
    }
    let current_pointer = match read_pointer(install_root)? {
        Some(p) => p,
        None => return Ok(false),
    };
    if current_pointer.generation != pending.candidate {
        return Ok(false);
    }
    let decision = plan_boot_decision(
        &pending,
        BootSignal::Ready,
        now_ms,
        timeout_ms,
        &archive_path,
    )?;
    if let BootDecision::Commit { pointer, result } = decision {
        write_pointer_atomic(install_root, &pointer)?;
        write_update_result(install_root, &result)?;
        let pending_path = install_root.join("state").join("pending-boot.json");
        remove_file_idempotent_with(|| remove_pending(&pending_path))?;
        return Ok(true);
    }
    Ok(false)
}

fn retire_stale_generations_after_commit_best_effort(
    install_root: &Path,
    running_generation: Option<&str>,
    now_ms: u64,
) {
    let should_sweep = {
        let _stage_guard = STAGE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Ok(Some(pointer)) = read_pointer(install_root) else {
            return;
        };
        let last_good = pointer.previous.as_deref().unwrap_or(&pointer.generation);
        let mut leased = read_leased_generations(install_root);
        if let Some(running) = running_generation {
            leased.insert(running.to_string());
        }
        let _ = retire_stale_generations(
            install_root,
            &pointer.generation,
            last_good,
            &leased,
            now_ms,
        );
        install_root.join("retired").exists()
    };
    if should_sweep {
        let root_owned = install_root.to_path_buf();
        let _ = std::thread::spawn(move || {
            let _ = sweep_retired(&root_owned);
        });
    }
}

fn mark_boot_healthy_core(
    install_root: &Path,
    running_generation: Option<&str>,
    now_ms: u64,
) -> io::Result<bool> {
    let committed =
        mark_boot_healthy_with_remover(install_root, running_generation, now_ms, |pending_path| {
            retry_on_windows_lock(|| remove_file_idempotent_with(|| fs::remove_file(pending_path)))
        })?;
    if committed {
        retire_stale_generations_after_commit_best_effort(install_root, running_generation, now_ms);
    }
    Ok(committed)
}

pub(crate) fn macos_app_bundle_from_exe(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name().and_then(|n| n.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|n| n.to_str()) != Some("Contents") {
        return None;
    }
    let bundle = contents_dir.parent()?.to_path_buf();
    is_macos_app_bundle(&bundle).then_some(bundle)
}

/// Where this version keeps `state/`. Inside a macOS app bundle it is the data folder `data_dir`:
/// a file in the bundle changes the released app, and a patch update then refuses it.
fn resolve_state_root_for_exe(install_root: &Path, exe: &Path, data_dir: Option<&Path>) -> PathBuf {
    match (macos_app_bundle_from_exe(exe), data_dir) {
        (Some(bundle), Some(data)) if install_root.starts_with(&bundle) => data.to_path_buf(),
        _ => install_root.to_path_buf(),
    }
}

/// Versions up to 0.1.10803 (nsh 0.11 has no `data_dir()` inside `blocking`) wrote the
/// `pending-boot.json` of the version they install into that version's own bundle, and their
/// supervisor watches that file. Take it from there, and leave nothing in the bundle.
fn commit_boot_started_from_bundle(
    bundle_state_root: &Path,
    state_root: &Path,
    app_bundle: &Path,
    now_ms: u64,
) -> io::Result<bool> {
    if bundle_state_root == state_root
        || !mark_macos_boot_healthy_core(bundle_state_root, app_bundle, now_ms)?
    {
        return Ok(false);
    }
    if let Some(result) = read_update_result(bundle_state_root)? {
        write_update_result(state_root, &result)?;
    }
    fs::remove_dir_all(bundle_state_root.join("state"))?;
    Ok(true)
}

fn parse_bundle_short_version(bundle: &Path) -> Option<String> {
    let xml = fs::read_to_string(bundle.join("Contents").join("Info.plist")).ok()?;
    let after_key = xml.split_once("<key>CFBundleShortVersionString</key>")?.1;
    let after_open = after_key.split_once("<string>")?.1;
    let raw = after_open.split_once("</string>")?.0.trim();
    (!raw.is_empty()).then(|| raw.to_string())
}

fn mark_boot_healthy_for_exe(
    install_root: &Path,
    exe: &Path,
    data_dir: Option<&Path>,
    now_ms: u64,
) -> io::Result<bool> {
    if let Some(running) = running_generation_from_exe_path(exe) {
        return mark_boot_healthy_core(install_root, Some(&running), now_ms);
    }
    if let Some(bundle) = macos_app_bundle_from_exe(exe) {
        let state_root = resolve_state_root_for_exe(install_root, exe, data_dir);
        return Ok(
            commit_boot_started_from_bundle(install_root, &state_root, &bundle, now_ms)?
                || mark_macos_boot_healthy_core(&state_root, &bundle, now_ms)?,
        );
    }
    mark_boot_healthy_core(install_root, None, now_ms)
}

fn is_complete_downloaded_archive_name(name: &str) -> bool {
    let is_full_download = name.starts_with("download-")
        && name.len() > "download-".len()
        && !name.ends_with(".part")
        && !name.ends_with(".part.lock");
    let is_delta_tar =
        name.starts_with("delta-") && name.ends_with(".tar") && name.len() > "delta-.tar".len();
    is_full_download || is_delta_tar
}

fn find_downloaded_archive(updates_dir: &Path) -> io::Result<PathBuf> {
    let mut candidates: Vec<(SystemTime, String, PathBuf)> = Vec::new();
    for entry in fs::read_dir(updates_dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_complete_downloaded_archive_name(&name) {
            continue;
        }
        let ft = entry.file_type()?;
        if !ft.is_file() {
            continue;
        }
        let meta = match fs::metadata(entry.path()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.len() == 0 {
            continue;
        }
        let modified = meta.modified().unwrap_or(UNIX_EPOCH);
        candidates.push((modified, name, entry.path()));
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    candidates.pop().map(|(_, _, p)| p).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "no complete downloaded update archive",
        )
    })
}

fn validate_archive_integrity(archive: &Path) -> io::Result<()> {
    let mut header = [0u8; 512];
    let mut f = fs::File::open(archive)?;
    let n = f.read(&mut header)?;
    let h = &header[..n];
    if h.starts_with(b"PK") {
        let file = fs::File::open(archive)?;
        let zip = zip::ZipArchive::new(file).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        if zip.is_empty() {
            return Err(invalid_data("update zip archive is empty"));
        }
        return Ok(());
    }
    if h.starts_with(&[0x1f, 0x8b]) {
        let file = fs::File::open(archive)?;
        let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(file));
        let mut count = 0usize;
        for entry in ar.entries()? {
            let mut entry = entry?;
            io::copy(&mut entry, &mut io::sink())?;
            count += 1;
        }
        if count == 0 {
            return Err(invalid_data("update tar.gz archive is empty"));
        }
        return Ok(());
    }
    if h.len() > 262 && &h[257..262] == b"ustar" {
        let file = fs::File::open(archive)?;
        let mut ar = tar::Archive::new(file);
        let mut count = 0usize;
        for entry in ar.entries()? {
            let mut entry = entry?;
            io::copy(&mut entry, &mut io::sink())?;
            count += 1;
        }
        if count == 0 {
            return Err(invalid_data("update tar archive is empty"));
        }
        return Ok(());
    }
    Err(invalid_data(
        "unrecognized or truncated update archive format (not zip, tar.gz or tar)",
    ))
}

fn verify_downloaded_archive_in_dir(updates_dir: &Path) -> io::Result<PathBuf> {
    let archive = find_downloaded_archive(updates_dir)?;
    validate_archive_integrity(&archive)?;
    Ok(archive)
}

pub(crate) fn is_macos_app_bundle(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub(crate) fn build_macos_relaunch_script(old_pid: u32, bundle_path: &Path) -> String {
    let quoted = shell_single_quote(&bundle_path.to_string_lossy());
    format!(
        "trap '' HUP TERM; i=0; while [ $i -lt 300 ] && kill -0 {old_pid} 2>/dev/null; do sleep 0.1; i=$((i + 1)); done; sleep 0.4; j=0; while [ $j -lt 3 ]; do /usr/bin/open {quoted} && exit 0; j=$((j + 1)); sleep 0.5; done; exit 1"
    )
}

pub(crate) fn macos_quit_handoff_intent_path(updates_dir: &Path, pid: u32) -> PathBuf {
    updates_dir.join(format!("macos-quit-handoff-{pid}.intent"))
}

pub(crate) fn build_macos_quit_handoff_script(
    old_pid: u32,
    bundle_path: &Path,
    intent_path: &Path,
) -> String {
    let bundle_q = shell_single_quote(&bundle_path.to_string_lossy());
    let intent_q = shell_single_quote(&intent_path.to_string_lossy());
    format!(
        concat!(
            "trap '' HUP TERM; ",
            "BUNDLE={bundle_q}; INTENT={intent_q}; ",
            "while kill -0 {old_pid} 2>/dev/null; do ",
            "  [ -f \"$INTENT\" ] || exit 0; ",
            "  IFS= read -r mode < \"$INTENT\" || exit 0; ",
            "  [ \"$mode\" = \"quit\" ] || exit 0; ",
            "  sleep 0.5; ",
            "done; ",
            "[ -f \"$INTENT\" ] || exit 0; ",
            "{{ IFS= read -r mode && IFS= read -r archive; }} < \"$INTENT\" || exit 0; ",
            "[ \"$mode\" = \"quit\" ] || {{ rm -f \"$INTENT\"; exit 0; }}; ",
            "[ -n \"$archive\" ] && [ -f \"$archive\" ] || {{ rm -f \"$INTENT\"; exit 0; }}; ",
            "PARENT=$(dirname \"$BUNDLE\"); ",
            "STAGE=\"$PARENT/.cairn-update-stage-$$\"; ",
            "BACKUP=\"$BUNDLE/.Contents-old-$$\"; ",
            "cleanup() {{ rm -rf \"$STAGE\"; }}; ",
            "trap cleanup EXIT; ",
            "rm -rf \"$STAGE\" && mkdir -p \"$STAGE\" || exit 1; ",
            "/usr/bin/tar -xf \"$archive\" -C \"$STAGE\" || exit 1; ",
            "STAGED=\"\"; COUNT=0; ",
            "if [ -d \"$STAGE/Contents/MacOS\" ]; then ",
            "  STAGED=\"$STAGE/Contents\"; COUNT=1; ",
            "else ",
            "  for d in \"$STAGE\"/*; do ",
            "    [ -d \"$d/Contents/MacOS\" ] || continue; ",
            "    STAGED=\"$d/Contents\"; COUNT=$((COUNT + 1)); ",
            "  done; ",
            "fi; ",
            "[ \"$COUNT\" -eq 1 ] && [ -n \"$STAGED\" ] || exit 1; ",
            "rm -rf \"$BACKUP\"; ",
            "HAD_LIVE=0; ",
            "if [ -d \"$BUNDLE/Contents\" ]; then ",
            "  mv \"$BUNDLE/Contents\" \"$BACKUP\" || exit 1; ",
            "  HAD_LIVE=1; ",
            "fi; ",
            "if ! mv \"$STAGED\" \"$BUNDLE/Contents\"; then ",
            "  if [ \"$HAD_LIVE\" -eq 1 ] && [ -d \"$BACKUP\" ]; then ",
            "    mv \"$BACKUP\" \"$BUNDLE/Contents\"; ",
            "  fi; ",
            "  exit 1; ",
            "fi; ",
            "if [ -d \"$BACKUP\" ]; then rm -rf \"$BACKUP\"; fi; ",
            "rm -rf \"$STAGE\"; ",
            "LSREG='/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'; ",
            "if [ -x \"$LSREG\" ]; then \"$LSREG\" -f \"$BUNDLE\" >/dev/null 2>&1 || true; fi; ",
            "rm -f \"$INTENT\"; ",
            "exit 0"
        ),
        bundle_q = bundle_q,
        intent_q = intent_q,
        old_pid = old_pid,
    )
}

fn spawn_macos_quit_handoff_watcher(
    old_pid: u32,
    bundle_path: &Path,
    intent_path: &Path,
) -> io::Result<()> {
    let script = build_macos_quit_handoff_script(old_pid, bundle_path, intent_path);
    let mut cmd = Command::new("/usr/bin/nohup");
    cmd.arg("/bin/sh")
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    Ok(())
}

fn schedule_macos_quit_handoff_core<F>(
    bundle_path: &Path,
    updates_dir: &Path,
    old_pid: u32,
    archive_override: Option<&Path>,
    relaunch_claimed: &AtomicBool,
    watcher_spawned_pid: &AtomicU32,
    spawn_watcher: F,
) -> io::Result<bool>
where
    F: FnOnce(u32, &Path, &Path) -> io::Result<()>,
{
    let _guard = HANDOFF_INTENT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if relaunch_claimed.load(Ordering::SeqCst) {
        return Ok(false);
    }
    if !is_macos_app_bundle(bundle_path) {
        return Ok(false);
    }
    let archive = match archive_override {
        Some(path) => {
            validate_archive_integrity(path)?;
            path.to_path_buf()
        }
        None => verify_downloaded_archive_in_dir(updates_dir)?,
    };
    let intent_path = macos_quit_handoff_intent_path(updates_dir, old_pid);
    let intent_body = format!("quit\n{}\n", archive.to_string_lossy());
    write_atomic_text(&intent_path, &intent_body)?;
    if watcher_spawned_pid.load(Ordering::SeqCst) != old_pid {
        spawn_watcher(old_pid, bundle_path, &intent_path)?;
        watcher_spawned_pid.store(old_pid, Ordering::SeqCst);
    }
    Ok(true)
}

fn cancel_macos_quit_handoff_core(
    updates_dir: Option<&Path>,
    old_pid: u32,
    relaunch_claimed: &AtomicBool,
) {
    let _guard = HANDOFF_INTENT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    relaunch_claimed.store(true, Ordering::SeqCst);
    if let Some(dir) = updates_dir {
        let intent_path = macos_quit_handoff_intent_path(dir, old_pid);
        let _ = write_atomic_text(&intent_path, "relaunch\n");
    }
}

fn refresh_macos_launch_services(bundle_path: &Path) {
    let lsregister = Path::new(
        "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
    );
    if !lsregister.is_file() {
        return;
    }
    let _ = Command::new(lsregister)
        .arg("-f")
        .arg(bundle_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn find_staged_macos_contents(stage_root: &Path) -> io::Result<PathBuf> {
    let direct = stage_root.join("Contents");
    if direct.join("MacOS").is_dir() {
        return Ok(direct);
    }
    let mut matches = Vec::new();
    for entry in fs::read_dir(stage_root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "__MACOSX" || !entry.file_type()?.is_dir() {
            continue;
        }
        let nested = entry.path().join("Contents");
        if nested.join("MacOS").is_dir() {
            matches.push(nested);
        }
    }
    match matches.len() {
        1 => Ok(matches.pop().expect("len checked")),
        0 => Err(invalid_data("macOS update archive contains no Contents/MacOS payload")),
        _ => Err(invalid_data("macOS update archive contains multiple app bundle payloads")),
    }
}

fn read_macos_pending_boot_meta(
    state_root: &Path,
) -> io::Result<Option<(PendingBoot, PathBuf, u64, Option<PathBuf>)>> {
    let path = state_root.join("state").join("pending-boot.json");
    let text = match retry_on_windows_lock(|| fs::read_to_string(&path)) {
        Ok(t) => t,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| invalid_data(&format!("bad pending-boot.json: {e}")))?;
    let candidate = v
        .get("candidate")
        .and_then(|x| x.as_str())
        .ok_or_else(|| invalid_data("pending-boot missing candidate"))?
        .to_string();
    let rollback_to = v
        .get("rollbackTo")
        .and_then(|x| x.as_str())
        .ok_or_else(|| invalid_data("pending-boot missing rollbackTo"))?
        .to_string();
    let started_at_unix_ms = v
        .get("startedAtUnixMs")
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let timeout_ms = v
        .get("timeoutMs")
        .and_then(|x| x.as_u64())
        .unwrap_or(DEFAULT_BOOT_TIMEOUT_MS);
    let archive_path = v
        .get("archivePath")
        .and_then(|x| x.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| state_root.join("state"));
    let backup_path = v
        .get("backupPath")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    Ok(Some((
        PendingBoot {
            candidate,
            rollback_to,
            started_at_unix_ms,
        },
        archive_path,
        timeout_ms,
        backup_path,
    )))
}

pub(crate) fn write_macos_pending_boot(
    state_root: &Path,
    candidate: &str,
    rollback_to: &str,
    archive_path: &Path,
    app_bundle: &Path,
    backup_path: &Path,
    timeout_ms: u64,
    now_ms: u64,
) -> io::Result<()> {
    let body = serde_json::json!({
        "candidate": candidate,
        "rollbackTo": rollback_to,
        "startedAtUnixMs": now_ms,
        "archivePath": archive_path.to_string_lossy(),
        "timeoutMs": timeout_ms,
        "bundlePath": app_bundle.to_string_lossy(),
        "backupPath": backup_path.to_string_lossy(),
    });
    write_atomic_text(
        &state_root.join("state").join("pending-boot.json"),
        &body.to_string(),
    )
}

pub(crate) fn mark_macos_boot_healthy_core(
    state_root: &Path,
    app_bundle: &Path,
    now_ms: u64,
) -> io::Result<bool> {
    let _stage_guard = STAGE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some((pending, archive_path, _timeout_ms, backup_path)) =
        read_macos_pending_boot_meta(state_root)?
    else {
        return Ok(false);
    };
    if let Some(running_ver) = parse_bundle_short_version(app_bundle) {
        if running_ver != pending.candidate {
            return Ok(false);
        }
    }
    let result = UpdateResultRecord {
        outcome: UpdateOutcome::Ok,
        generation: pending.candidate,
        phase: "boot-health".to_string(),
        reason: None,
        os_error_code: None,
        archive_path,
        recorded_at_unix_ms: now_ms,
    };
    write_update_result(state_root, &result)?;
    let pending_path = state_root.join("state").join("pending-boot.json");
    remove_file_idempotent_with(|| fs::remove_file(&pending_path))?;
    let backup = backup_path.unwrap_or_else(|| app_bundle.join(MACOS_ROLLBACK_BACKUP_DIR));
    if backup.exists() {
        let _ = fs::remove_dir_all(&backup);
    }
    Ok(true)
}

pub(crate) fn rollback_macos_bundle_boot(
    state_root: &Path,
    app_bundle: &Path,
    reason: &str,
    now_ms: u64,
) -> io::Result<bool> {
    let _stage_guard = STAGE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some((pending, archive_path, _timeout_ms, backup_path)) =
        read_macos_pending_boot_meta(state_root)?
    else {
        return Ok(false);
    };
    let backup = backup_path.unwrap_or_else(|| app_bundle.join(MACOS_ROLLBACK_BACKUP_DIR));
    if !backup.is_dir() {
        return Ok(false);
    }
    let live_contents = app_bundle.join("Contents");
    let failed_contents = app_bundle.join(format!(
        ".Contents-failed-{}-{}",
        std::process::id(),
        next_scratch_seq()
    ));
    if failed_contents.exists() {
        let _ = fs::remove_dir_all(&failed_contents);
    }
    if live_contents.exists() {
        fs::rename(&live_contents, &failed_contents)?;
    }
    if let Err(err) = fs::rename(&backup, &live_contents) {
        if failed_contents.exists() {
            let _ = fs::rename(&failed_contents, &live_contents);
        }
        return Err(err);
    }
    if failed_contents.exists() {
        let _ = fs::remove_dir_all(&failed_contents);
    }
    let result = UpdateResultRecord {
        outcome: UpdateOutcome::RolledBack,
        generation: pending.candidate,
        phase: "boot-health".to_string(),
        reason: Some(reason.to_string()),
        os_error_code: None,
        archive_path,
        recorded_at_unix_ms: now_ms,
    };
    write_update_result(state_root, &result)?;
    let pending_path = state_root.join("state").join("pending-boot.json");
    remove_file_idempotent_with(|| fs::remove_file(&pending_path))?;
    Ok(true)
}

pub(crate) fn install_macos_app_bundle_with_rollback_backup(
    app_bundle: &Path,
    archive: &Path,
) -> io::Result<Option<PathBuf>> {
    validate_archive_integrity(archive)?;
    let parent = app_bundle
        .parent()
        .ok_or_else(|| invalid_data("macOS app bundle has no parent directory"))?;
    let seq = next_scratch_seq();
    let pid = std::process::id();
    let stage_dir = parent.join(format!(".cairn-update-stage-{pid}-{seq}"));
    let _stage_cleanup = TempScratch(stage_dir.clone());
    unpack_archive(archive, &stage_dir)?;
    let staged_contents = find_staged_macos_contents(&stage_dir)?;

    let live_contents = app_bundle.join("Contents");
    let backup_contents = app_bundle.join(MACOS_ROLLBACK_BACKUP_DIR);
    if backup_contents.exists() {
        let _ = fs::remove_dir_all(&backup_contents);
    }
    let had_live = live_contents.exists();
    if had_live {
        fs::rename(&live_contents, &backup_contents)?;
    }
    if let Err(err) = fs::rename(&staged_contents, &live_contents) {
        if had_live && backup_contents.exists() {
            let _ = fs::rename(&backup_contents, &live_contents);
        }
        return Err(err);
    }
    Ok(had_live.then_some(backup_contents))
}

#[allow(dead_code)]
pub(crate) fn install_macos_app_bundle_preserving_inode(
    app_bundle: &Path,
    archive: &Path,
) -> io::Result<()> {
    validate_archive_integrity(archive)?;
    let parent = app_bundle.parent().ok_or_else(|| {
        invalid_data("macOS app bundle has no parent directory")
    })?;
    let seq = next_scratch_seq();
    let pid = std::process::id();
    let stage_dir = parent.join(format!(".cairn-update-stage-{pid}-{seq}"));
    let _stage_cleanup = TempScratch(stage_dir.clone());
    unpack_archive(archive, &stage_dir)?;
    let staged_contents = find_staged_macos_contents(&stage_dir)?;

    let live_contents = app_bundle.join("Contents");
    let backup_contents = app_bundle.join(format!(".Contents-old-{pid}-{seq}"));
    if backup_contents.exists() {
        let _ = fs::remove_dir_all(&backup_contents);
    }
    let had_live = live_contents.exists();
    if had_live {
        fs::rename(&live_contents, &backup_contents)?;
    }
    if let Err(err) = fs::rename(&staged_contents, &live_contents) {
        if had_live && backup_contents.exists() {
            let _ = fs::rename(&backup_contents, &live_contents);
        }
        return Err(err);
    }
    if backup_contents.exists() {
        let _ = fs::remove_dir_all(&backup_contents);
    }
    Ok(())
}

pub(crate) fn cleanup_unreferenced_updater_backups(root: &Path, active_exe_paths: &[String]) -> usize {
    let bridge = crate::platform::current_bridge();
    let prefixes = bridge.stale_updater_backup_prefixes();
    let normalized_active: Vec<String> = active_exe_paths
        .iter()
        .map(|p| bridge.normalize_process_path(p))
        .collect();
    let Ok(entries) = fs::read_dir(root) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let norm_name = bridge.normalize_process_path(name_str);
        let is_backup = prefixes.iter().any(|prefix| {
            let norm_prefix = bridge.normalize_process_path(prefix);
            norm_name.starts_with(&norm_prefix)
        });
        if !is_backup {
            continue;
        }
        let path = entry.path();
        let norm_path = bridge.normalize_process_path(&path.to_string_lossy());
        let referenced = normalized_active.iter().any(|exe| {
            exe == &norm_path
                || exe.starts_with(&format!("{norm_path}/"))
                || exe.starts_with(&format!("{norm_path}\\"))
                || exe.contains(&norm_name)
        });
        if referenced {
            continue;
        }
        let ok = if path.is_dir() {
            fs::remove_dir_all(&path).is_ok()
        } else {
            fs::remove_file(&path).is_ok()
        };
        if ok {
            removed += 1;
        }
    }
    removed
}

fn spawn_macos_bundle_relaunch(old_pid: u32, bundle_path: &Path) -> io::Result<()> {
    let script = build_macos_relaunch_script(old_pid, bundle_path);
    let mut cmd = Command::new("/usr/bin/nohup");
    cmd.arg("/bin/sh")
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    Ok(())
}

fn json_escape_shell_value(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', " ")
        .replace('\r', " ")
}

pub(crate) fn build_macos_supervised_relaunch_script(
    old_pid: u32,
    bundle_path: &Path,
    state_root: &Path,
    backup_path: &Path,
    candidate: &str,
    archive_path: &Path,
    timeout_ms: u64,
    open_cmd: &str,
) -> String {
    let bundle_q = shell_single_quote(&bundle_path.to_string_lossy());
    let pending_q = shell_single_quote(
        &state_root
            .join("state")
            .join("pending-boot.json")
            .to_string_lossy(),
    );
    let result_q = shell_single_quote(
        &state_root
            .join("state")
            .join("update-result.json")
            .to_string_lossy(),
    );
    let backup_q = shell_single_quote(&backup_path.to_string_lossy());
    let open_q = shell_single_quote(open_cmd);
    let cand_json_q = shell_single_quote(&json_escape_shell_value(candidate));
    let arch_json_q = shell_single_quote(&json_escape_shell_value(&archive_path.to_string_lossy()));
    let max_ticks = (timeout_ms.max(500) / 250).max(2);
    let grace_ticks = (max_ticks / 4).clamp(1, 8);
    format!(
        concat!(
            "trap '' HUP TERM; ",
            "BUNDLE={bundle_q}; PENDING={pending_q}; RESULT={result_q}; BACKUP={backup_q}; OPEN_CMD={open_q}; ",
            "CAND={cand_json_q}; ARCH={arch_json_q}; ",
            "i=0; while [ $i -lt 300 ] && kill -0 {old_pid} 2>/dev/null; do sleep 0.1; i=$((i + 1)); done; ",
            "sleep 0.2; ",
            r#"j=0; launched=0; while [ $j -lt 3 ]; do if "$OPEN_CMD" "$BUNDLE"; then launched=1; break; fi; j=$((j + 1)); sleep 0.5; done; "#,
            "reason='macos-boot-health-timeout'; ",
            r#"if [ "$launched" -eq 1 ]; then "#,
            "  t=0; while [ $t -lt {max_ticks} ]; do ",
            r#"    [ -f "$PENDING" ] || exit 0; "#,
            r#"    if [ $t -ge {grace_ticks} ] && ! pgrep -f "$BUNDLE/Contents/MacOS/" >/dev/null 2>&1; then "#,
            r#"      [ -f "$PENDING" ] || exit 0; "#,
            "      reason='macos-candidate-exited-before-healthy'; break; ",
            "    fi; ",
            "    sleep 0.25; t=$((t + 1)); ",
            "  done; ",
            "else ",
            "  reason='macos-relaunch-open-failed'; ",
            "fi; ",
            r#"[ -f "$PENDING" ] || exit 0; "#,
            r#"pkill -f "$BUNDLE/Contents/MacOS/" >/dev/null 2>&1 || true; "#,
            "sleep 0.2; ",
            r#"if [ -d "$BACKUP" ]; then "#,
            r#"  FAILED="$BUNDLE/.Contents-failed-$$"; "#,
            r#"  rm -rf "$FAILED"; "#,
            r#"  if [ -d "$BUNDLE/Contents" ]; then mv "$BUNDLE/Contents" "$FAILED" || true; fi; "#,
            r#"  if mv "$BACKUP" "$BUNDLE/Contents"; then "#,
            r#"    rm -rf "$FAILED"; "#,
            "    LSREG='/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'; ",
            r#"    if [ -x "$LSREG" ]; then "$LSREG" -f "$BUNDLE" >/dev/null 2>&1 || true; fi; "#,
            "    TS=$(($(date +%s) * 1000)); ",
            r#"    mkdir -p "$(dirname "$RESULT")"; "#,
            r#"    TMP="$RESULT.tmp-$$"; "#,
            r#"    printf '{{"outcome":"rolled-back","generation":"%s","phase":"boot-health","reason":"%s","archivePath":"%s","recordedAtUnixMs":%s}}' "$CAND" "$reason" "$ARCH" "$TS" > "$TMP" && mv "$TMP" "$RESULT"; "#,
            r#"    rm -f "$PENDING"; "#,
            r#"    "$OPEN_CMD" "$BUNDLE" >/dev/null 2>&1 || true; "#,
            r#"  elif [ -d "$FAILED" ] && [ ! -d "$BUNDLE/Contents" ]; then "#,
            r#"    mv "$FAILED" "$BUNDLE/Contents" || true; "#,
            "  fi; ",
            "fi; ",
            "exit 0"
        ),
        bundle_q = bundle_q,
        pending_q = pending_q,
        result_q = result_q,
        backup_q = backup_q,
        open_q = open_q,
        cand_json_q = cand_json_q,
        arch_json_q = arch_json_q,
        old_pid = old_pid,
        max_ticks = max_ticks,
        grace_ticks = grace_ticks,
    )
}

fn spawn_macos_supervised_relaunch(
    old_pid: u32,
    bundle_path: &Path,
    state_root: &Path,
    backup_path: &Path,
    candidate: &str,
    archive_path: &Path,
    timeout_ms: u64,
) -> io::Result<()> {
    let script = build_macos_supervised_relaunch_script(
        old_pid,
        bundle_path,
        state_root,
        backup_path,
        candidate,
        archive_path,
        timeout_ms,
        "/usr/bin/open",
    );
    let mut cmd = Command::new("/usr/bin/nohup");
    cmd.arg("/bin/sh")
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    Ok(())
}

fn unpack_archive(archive: &Path, dest: &Path) -> io::Result<()> {
    fs::create_dir_all(dest)?;
    let mut header = [0u8; 512];
    let mut f = fs::File::open(archive)?;
    let n = f.read(&mut header)?;
    let h = &header[..n];
    if h.starts_with(b"PK") {
        let file = fs::File::open(archive)?;
        let mut zip = zip::ZipArchive::new(file).map_err(io_other)?;
        zip.extract(dest).map_err(io_other)?;
        return Ok(());
    }
    if h.starts_with(&[0x1f, 0x8b]) {
        let file = fs::File::open(archive)?;
        let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(file));
        ar.unpack(dest)?;
        return Ok(());
    }
    if h.len() > 262 && &h[257..262] == b"ustar" {
        let file = fs::File::open(archive)?;
        let mut ar = tar::Archive::new(file);
        ar.unpack(dest)?;
        return Ok(());
    }
    Err(invalid_data(
        "unrecognized update archive format (not zip, tar.gz or tar)",
    ))
}

fn has_payload_shape(dir: &Path) -> bool {
    dir.join("Cairn.exe").is_file() && dir.join("nsh").is_dir()
}

fn find_payload_root(unpack_root: &Path) -> io::Result<PathBuf> {
    if has_payload_shape(unpack_root) {
        return Ok(unpack_root.to_path_buf());
    }
    let mut matches = Vec::new();
    for entry in fs::read_dir(unpack_root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "__MACOSX" || !entry.file_type()?.is_dir() {
            continue;
        }
        if has_payload_shape(&entry.path()) {
            matches.push(entry.path());
        }
    }
    match matches.len() {
        1 => Ok(matches.pop().expect("len checked")),
        0 => Err(invalid_data(
            "update archive contains no Cairn.exe + nsh/ payload",
        )),
        _ => Err(invalid_data(
            "update archive contains multiple payload roots",
        )),
    }
}

fn hash_file_hex(path: &Path) -> io::Result<String> {
    let bytes = fs::read(path)?;
    Ok(nsh_updater::sha256(&bytes))
}

fn collect_payload_hashes(
    dir: &Path,
    base: &Path,
    out: &mut Vec<(String, String)>,
) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if ft.is_symlink() {
            return Err(invalid_data("payload must not contain symlinks"));
        }
        let path = entry.path();
        if ft.is_dir() {
            if base == dir && matches!(name.as_str(), "state" | "versions" | "retired") {
                continue;
            }
            collect_payload_hashes(&path, base, out)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(base)
                .map_err(|_| invalid_data("bad relative path"))?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, hash_file_hex(&path)?));
        }
    }
    Ok(())
}

fn content_hash_payload(payload_root: &Path) -> io::Result<String> {
    let mut items = Vec::new();
    collect_payload_hashes(payload_root, payload_root, &mut items)?;
    items.sort_by(|a, b| a.0.cmp(&b.0));
    let mut combined = String::new();
    for (rel, hash) in items {
        combined.push_str(&format!("{rel}:{hash}\n"));
    }
    Ok(nsh_updater::sha256(combined.as_bytes()))
}

fn copy_tree_no_symlinks(src: &Path, dst: &Path) -> io::Result<()> {
    let ft = fs::symlink_metadata(src)?.file_type();
    if ft.is_symlink() {
        return Err(invalid_data("refusing to copy symlink in snapshot"));
    }
    if ft.is_file() {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        retry_on_windows_lock(|| fs::copy(src, dst))?;
        return Ok(());
    }
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        copy_tree_no_symlinks(&entry.path(), &dst.join(entry.file_name()))?;
    }
    Ok(())
}

struct TempScratch(PathBuf);

impl Drop for TempScratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn ensure_flat_base_snapshot(install_root: &Path, now_ms: u64) -> io::Result<CurrentPointer> {
    if let Some(existing) = read_pointer(install_root)? {
        return Ok(existing);
    }
    if !has_payload_shape(install_root) {
        return Err(invalid_data(
            "flat install root is missing Cairn.exe or nsh/",
        ));
    }
    let scratch = TempScratch(std::env::temp_dir().join(format!(
        "cairn-flat-snap-{}-{}-{}",
        std::process::id(),
        now_ms,
        next_scratch_seq()
    )));
    fs::create_dir_all(&scratch.0)?;
    copy_tree_no_symlinks(
        &install_root.join("Cairn.exe"),
        &scratch.0.join("Cairn.exe"),
    )?;
    copy_tree_no_symlinks(&install_root.join("nsh"), &scratch.0.join("nsh"))?;
    if install_root.join("local-host").is_dir() {
        copy_tree_no_symlinks(
            &install_root.join("local-host"),
            &scratch.0.join("local-host"),
        )?;
    }
    let hash = content_hash_payload(&scratch.0)?;
    let old_generation = format_generation_id("flat", &hash)?;
    let staged = stage_generation(install_root, &scratch.0, "flat", &hash)?;
    if staged.generation != old_generation {
        return Err(invalid_data("staged flat snapshot generation mismatch"));
    }
    write_pointer_atomic(
        install_root,
        &CurrentPointer {
            generation: old_generation.clone(),
            previous: None,
            switched_at_unix_ms: now_ms,
        },
    )?;
    Ok(CurrentPointer {
        generation: old_generation,
        previous: None,
        switched_at_unix_ms: now_ms,
    })
}

fn stage_and_activate_core(
    install_root: &Path,
    version: &str,
    archive_path_arg: &str,
    updates_dir_opt: Option<&Path>,
    timeout_ms: u64,
) -> io::Result<(CurrentPointer, PathBuf)> {
    stage_and_activate_core_with_hook(
        install_root,
        version,
        archive_path_arg,
        updates_dir_opt,
        timeout_ms,
        |_| {},
    )
}

fn stage_and_activate_core_with_hook<F>(
    install_root: &Path,
    version: &str,
    archive_path_arg: &str,
    updates_dir_opt: Option<&Path>,
    timeout_ms: u64,
    mut after_stage_hook: F,
) -> io::Result<(CurrentPointer, PathBuf)>
where
    F: FnMut(&Path),
{
    let _stage_guard = STAGE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let archive_path = if !archive_path_arg.trim().is_empty() {
        PathBuf::from(archive_path_arg)
    } else if let Some(dir) = updates_dir_opt {
        find_downloaded_archive(dir)?
    } else {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "no archive path supplied and no app updates dir available",
        ));
    };

    let mut failed_generation = version.to_string();
    let mut failed_phase = "stage";
    let attempt = (|| -> io::Result<(CurrentPointer, PathBuf)> {
        if !archive_path.is_file() {
            failed_phase = "input";
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!(
                    "verified archive does not exist: {}",
                    archive_path.display()
                ),
            ));
        }
        let base_pointer = ensure_flat_base_snapshot(install_root, now_unix_ms())?;
        if let Err(err) = validate_archive_integrity(&archive_path) {
            failed_phase = "verify";
            return Err(err);
        }
        failed_phase = "unpack";
        let unpack = TempScratch(std::env::temp_dir().join(format!(
            "cairn-gen-unpack-{}-{}-{}",
            std::process::id(),
            now_unix_ms(),
            next_scratch_seq()
        )));
        unpack_archive(&archive_path, &unpack.0)?;
        let payload_root = find_payload_root(&unpack.0)?;
        let hash = content_hash_payload(&payload_root)?;
        failed_generation = format_generation_id(version, &hash)?;
        failed_phase = "stage";
        let _candidate_lease = acquire_generation_lease(install_root, &failed_generation)?;
        let staged = stage_generation(install_root, &payload_root, version, &hash)?;
        drop(payload_root);
        after_stage_hook(install_root);

        failed_phase = "switch";
        let archive_keep = archive_path.clone();
        let prior_pending_entry = read_pending_boot_entry(install_root).ok().flatten();
        let prior_pending_rollback = prior_pending_entry
            .as_ref()
            .filter(|(p, _, _)| {
                p.candidate == base_pointer.generation
                    && p.rollback_to != staged.generation
                    && super::version_store::generation_dir(install_root, &p.rollback_to)
                        .is_ok_and(|d| d.is_dir())
            })
            .map(|(p, _, _)| p.rollback_to.clone());
        if staged.generation == base_pointer.generation && prior_pending_rollback.is_none() {
            return Ok((base_pointer, archive_keep));
        }
        let switch_now = now_unix_ms();
        let fallback_good = prior_pending_rollback
            .as_deref()
            .unwrap_or(&base_pointer.generation);
        let next_pointer = CurrentPointer {
            generation: staged.generation.clone(),
            previous: Some(fallback_good.to_string()),
            switched_at_unix_ms: switch_now,
        };
        let pending = begin_pending_boot(&next_pointer, fallback_good, switch_now)?;
        write_pending_boot_file(install_root, &pending, &archive_keep, timeout_ms)?;
        let switch_res = if prior_pending_rollback.is_some() {
            if !generation_dir(install_root, &staged.generation)?.is_dir() {
                Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "candidate generation is not materialized",
                ))
            } else {
                write_pointer_atomic(install_root, &next_pointer).map(|()| next_pointer)
            }
        } else {
            activate_generation(install_root, &staged.generation, switch_now)
        };
        let pointer = match switch_res {
            Ok(pointer) => pointer,
            Err(err) => {
                if let Some((ref prev_pending, ref prev_archive, prev_timeout)) =
                    prior_pending_entry
                {
                    let _ = write_pending_boot_file(
                        install_root,
                        prev_pending,
                        prev_archive,
                        prev_timeout,
                    );
                } else {
                    let pending_path = install_root.join("state").join("pending-boot.json");
                    let _ = retry_on_windows_lock(|| {
                        remove_file_idempotent_with(|| fs::remove_file(&pending_path))
                    });
                }
                return Err(err);
            }
        };
        write_update_result(
            install_root,
            &UpdateResultRecord {
                outcome: UpdateOutcome::Activated,
                generation: pointer.generation.clone(),
                phase: "pointer-switched".to_string(),
                reason: None,
                os_error_code: None,
                archive_path: archive_keep.clone(),
                recorded_at_unix_ms: now_unix_ms(),
            },
        )?;
        Ok((pointer, archive_keep))
    })();

    match attempt {
        Ok(ok) => Ok(ok),
        Err(err) => {
            let rec = UpdateResultRecord::failed(
                failed_generation,
                failed_phase,
                &err.to_string(),
                err.raw_os_error().map(|c| c as u32),
                &archive_path,
                now_unix_ms(),
            );
            let _ = write_update_result(install_root, &rec);
            Err(err)
        }
    }
}

fn is_versioned_outer_installed(install_root: &Path) -> bool {
    install_root
        .join("launcher")
        .join("manifest.json")
        .is_file()
}

fn write_embedded_bootstrap_exe_bytes(install_root: &Path, bytes: &[u8]) -> io::Result<PathBuf> {
    if bytes.is_empty() {
        return Err(invalid_data(
            "embedded outer launcher is empty on non-Windows builds",
        ));
    }
    let dir = install_root.join("state");
    fs::create_dir_all(&dir)?;
    let out = dir.join(format!(
        ".bootstrap-outer-{}-{}.exe",
        std::process::id(),
        next_scratch_seq()
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&out)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(out)
}

fn write_embedded_bootstrap_exe(install_root: &Path) -> io::Result<PathBuf> {
    let bytes: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/cairn-outer-launcher.exe"));
    write_embedded_bootstrap_exe_bytes(install_root, bytes)
}

fn backoff_matches(
    last: Option<&UpdateResultRecord>,
    query: &str,
    now_ms: u64,
    cooldown_ms: u64,
) -> bool {
    let q = query.trim().trim_start_matches('v');
    if q.is_empty() {
        return false;
    }
    if should_back_off_auto_retry(last, q, now_ms, cooldown_ms) {
        return true;
    }
    let Some(rec) = last else {
        return false;
    };
    if !matches!(
        rec.outcome,
        UpdateOutcome::Failed | UpdateOutcome::RolledBack
    ) {
        return false;
    }
    let prefix = format!("{q}-");
    rec.generation.starts_with(&prefix)
        && now_ms.saturating_sub(rec.recorded_at_unix_ms) < cooldown_ms
}

fn next_handoff_intent(existing: Option<&str>, requested_launch: bool) -> &'static str {
    if requested_launch || existing.map(|t| t.trim() == "1").unwrap_or(false) {
        "1"
    } else {
        "0"
    }
}

fn read_handoff_launch_intent(path: &Path) -> io::Result<Option<String>> {
    match retry_on_windows_lock(|| fs::read_to_string(path)) {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn write_handoff_launch_intent(install_root: &Path, requested_launch: bool) -> io::Result<()> {
    let _guard = HANDOFF_INTENT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = install_root.join("state").join("handoff-launch");
    let existing = read_handoff_launch_intent(&path)?;
    let next = next_handoff_intent(existing.as_deref(), requested_launch);
    write_atomic_text(&path, next)
}

/// Bridge for immutable generation staging, activation and boot health (#7934 C3).
#[module]
pub struct VersionUpdater;

#[module]
impl VersionUpdater {
    /// Absolute `<install>` root of the running Cairn process (`state/` parent).
    pub fn current_install_root() -> Result<String, JsError> {
        let exe = std::env::current_exe().map_err(|e| JsError::Error(e.to_string()))?;
        install_root_from_exe_path(&exe)
            .map(|p| p.to_string_lossy().into_owned())
            .ok_or_else(|| JsError::Error("cannot resolve install root".to_string()))
    }

    /// Returns raw `state/update-result.json` content, or `""` when none exists.
    pub fn last_update_result_json(install_root: String) -> String {
        let Ok(root) = resolve_root_or_current(&install_root) else {
            return String::new();
        };
        let state_root = std::env::current_exe()
            .map(|exe| resolve_state_root_for_exe(&root, &exe, nsh_core::data_dir().as_deref()))
            .unwrap_or(root);
        let path = state_root.join("state").join("update-result.json");
        read_update_result_json_with(|| retry_on_windows_lock(|| fs::read_to_string(&path)))
    }

    /// Whether automatic retry of this generation should back off after a failure/rollback.
    pub fn should_back_off(install_root: String, generation: String, cooldown_ms: f64) -> bool {
        let root = match resolve_root_or_current(&install_root) {
            Ok(r) => r,
            Err(_) => return false,
        };
        let state_root = std::env::current_exe()
            .map(|exe| resolve_state_root_for_exe(&root, &exe, nsh_core::data_dir().as_deref()))
            .unwrap_or(root);
        let last = match read_update_result(&state_root) {
            Ok(r) => r,
            Err(_) => return false,
        };
        backoff_matches(
            last.as_ref(),
            &generation,
            now_unix_ms(),
            cooldown_ms.max(0.0) as u64,
        )
    }

    /// Unpacks the verified downloaded archive into an immutable generation and switches
    /// `current.json` atomically (snapshotting flat payload first on initial migration).
    pub async fn stage_and_activate(
        install_root: String,
        version: String,
        archive_path: String,
        timeout_ms: f64,
    ) -> Result<VersionStageInfo, JsError> {
        let updates_dir = nsh_core::data_dir().map(|d| d.join("updates"));
        let tmo = if timeout_ms.is_finite() && timeout_ms >= 1000.0 {
            timeout_ms as u64
        } else {
            DEFAULT_BOOT_TIMEOUT_MS
        };
        let info: Result<(PathBuf, CurrentPointer, PathBuf), String> = blocking(move || {
            let root = resolve_root_or_current(&install_root).map_err(|e| e.to_string())?;
            let (pointer, archive) = stage_and_activate_core(
                &root,
                &version,
                &archive_path,
                updates_dir.as_deref(),
                tmo,
            )
            .map_err(|e| io_err_message(&e))?;
            Ok((root, pointer, archive))
        })
        .await
        .map_err(|e| JsError::Error(e.to_string()))?;
        let (root, pointer, _) = info.map_err(JsError::Error)?;
        let inner = root
            .join("versions")
            .join(&pointer.generation)
            .join("Cairn.exe");
        let outer = root.join("Cairn.exe");
        Ok(VersionStageInfo {
            generation: pointer.generation,
            root: root.to_string_lossy().into_owned(),
            outer: outer.to_string_lossy().into_owned(),
            inner: inner.to_string_lossy().into_owned(),
        })
    }

    /// Starts the outer launcher (or versioned outer directly for already-versioned installs),
    /// or on non-Windows installs the verified archive via `nsh_updater` and starts the new binary.
    /// Caller invokes app quit after this resolves.
    pub async fn launch_staged(
        install_root: String,
        generation: String,
        archive_path: String,
    ) -> Result<(), JsError> {
        let data_dir = nsh_core::data_dir();
        let updates_dir = data_dir.as_ref().map(|d| d.join("updates"));
        let work: Result<(), String> = blocking(move || {
            let root = resolve_root_or_current(&install_root).map_err(|e| e.to_string())?;
            let bridge = crate::platform::current_bridge();
            if bridge.uses_windows_update_handoff() {
                let _ = crate::local_host::stop_for_update();
                let spawn_result = if is_versioned_outer_installed(&root) {
                    let outer_exe = root.join("Cairn.exe");
                    retry_on_windows_lock(|| Command::new(&outer_exe).current_dir(&root).spawn())
                } else {
                    write_handoff_launch_intent(&root, true).map_err(|e| e.to_string())?;
                    let bootstrap =
                        write_embedded_bootstrap_exe(&root).map_err(|e| e.to_string())?;
                    let pid_arg = std::process::id().to_string();
                    retry_on_windows_lock(|| {
                        Command::new(&bootstrap)
                            .arg("--handoff")
                            .arg("--install-root")
                            .arg(&root)
                            .arg("--parent-pid")
                            .arg(&pid_arg)
                            .arg("--launch")
                            .arg("1")
                            .spawn()
                    })
                };
                spawn_result.map_err(|e| format!("failed to spawn outer launcher: {e}"))?;
                return Ok(());
            }

            // Non-Windows (macOS/Linux): install the verified NSH archive into the directory
            // bundle via nsh-updater's own installation primitive (no exit-hook callback).
            let archive = if !archive_path.trim().is_empty() {
                PathBuf::from(&archive_path)
            } else if let Some(dir) = updates_dir.as_deref() {
                find_downloaded_archive(dir).map_err(|e| e.to_string())?
            } else {
                return Err("no archive available for non-Windows update".to_string());
            };
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let dir_root = bridge.update_install_root(&exe, &root);
            let exe_for_inst = bridge.update_install_exe(&exe, &dir_root);
            let _ = generation;
            let active_sidecar_exes: Vec<String> =
                crate::local_host::stop_for_update().into_iter().collect();
            if bridge.uses_macos_app_bundle_relaunch() && is_macos_app_bundle(&dir_root) {
                cancel_macos_quit_handoff_core(
                    updates_dir.as_deref(),
                    std::process::id(),
                    &MACOS_RELAUNCH_CLAIMED,
                );
                let prev_version = parse_bundle_short_version(&dir_root)
                    .unwrap_or_else(|| "previous".to_string());
                let backup_opt = install_macos_app_bundle_with_rollback_backup(&dir_root, &archive)
                    .map_err(|e| format!("install failed: {e}"))?;
                let _ = cleanup_unreferenced_updater_backups(&dir_root, &active_sidecar_exes);
                refresh_macos_launch_services(&dir_root);
                if let Some(backup_path) = backup_opt {
                    let state_root = resolve_state_root_for_exe(&root, &exe, data_dir.as_deref());
                    let candidate_ver = parse_bundle_short_version(&dir_root)
                        .or_else(|| (!generation.trim().is_empty()).then(|| generation.clone()))
                        .unwrap_or_else(|| "candidate".to_string());
                    if let Err(err) = write_macos_pending_boot(
                        &state_root,
                        &candidate_ver,
                        &prev_version,
                        &archive,
                        &dir_root,
                        &backup_path,
                        DEFAULT_BOOT_TIMEOUT_MS,
                        now_unix_ms(),
                    ) {
                        let _ = fs::remove_dir_all(dir_root.join("Contents"));
                        let _ = fs::rename(&backup_path, dir_root.join("Contents"));
                        return Err(format!("pending-boot write failed: {err}"));
                    }
                    if let Err(err) = spawn_macos_supervised_relaunch(
                        std::process::id(),
                        &dir_root,
                        &state_root,
                        &backup_path,
                        &candidate_ver,
                        &archive,
                        DEFAULT_BOOT_TIMEOUT_MS,
                    ) {
                        let _ = rollback_macos_bundle_boot(
                            &state_root,
                            &dir_root,
                            "macos-relaunch-spawn-failed",
                            now_unix_ms(),
                        );
                        return Err(format!("relaunch failed: {err}"));
                    }
                } else {
                    spawn_macos_bundle_relaunch(std::process::id(), &dir_root)
                        .map_err(|e| format!("relaunch failed: {e}"))?;
                }
            } else {
                let new_exe = crate::platform::install_updater_directory_archive(
                    &dir_root,
                    &exe_for_inst,
                    &archive,
                )?;
                let _ = cleanup_unreferenced_updater_backups(&dir_root, &active_sidecar_exes);
                Command::new(&new_exe)
                    .spawn()
                    .map_err(|e| format!("relaunch failed: {e}"))?;
            }
            Ok(())
        })
        .await
        .map_err(|e| JsError::Error(e.to_string()))?;
        work.map_err(JsError::Error)
    }

    /// Schedules background installation after a voluntary app quit without relaunching:
    /// Windows flat installs use the out-of-process `--handoff --launch 0` promoter;
    /// macOS `.app` bundles use a detached PID-exit waiter that atomically swaps `Contents`.
    pub async fn schedule_quit_handoff(install_root: String) -> Result<(), JsError> {
        let bridge = crate::platform::current_bridge();
        if bridge.uses_windows_update_handoff() {
            let work: io::Result<()> = (move || {
                let root = resolve_root_or_current(&install_root)?;
                if is_versioned_outer_installed(&root) || !root.join("state/current.json").is_file()
                {
                    return Ok(());
                }
                let bootstrap = write_embedded_bootstrap_exe(&root)?;
                write_handoff_launch_intent(&root, false)?;
                let pid_arg = std::process::id().to_string();
                retry_on_windows_lock(|| {
                    Command::new(&bootstrap)
                        .arg("--handoff")
                        .arg("--install-root")
                        .arg(&root)
                        .arg("--parent-pid")
                        .arg(&pid_arg)
                        .arg("--launch")
                        .arg("0")
                        .spawn()
                })
                .map_err(|e| io::Error::other(e.to_string()))?;
                Ok(())
            })();
            let _ = work.map_err(|e| JsError::Error(e.to_string()))?;
            return Ok(());
        }
        if bridge.uses_macos_quit_handoff() {
            let updates_dir = nsh_core::data_dir().map(|d| d.join("updates"));
            let work: Result<(), String> = blocking(move || {
                let Some(dir) = updates_dir else {
                    return Ok(());
                };
                let root = resolve_root_or_current(&install_root).map_err(|e| e.to_string())?;
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let dir_root = bridge.update_install_root(&exe, &root);
                if !is_macos_app_bundle(&dir_root) {
                    return Ok(());
                }
                let _ = schedule_macos_quit_handoff_core(
                    &dir_root,
                    &dir,
                    std::process::id(),
                    None,
                    &MACOS_RELAUNCH_CLAIMED,
                    &MACOS_QUIT_WATCHER_SPAWNED_PID,
                    spawn_macos_quit_handoff_watcher,
                )
                .map_err(|e| e.to_string())?;
                Ok(())
            })
            .await
            .map_err(|e| JsError::Error(e.to_string()))?;
            work.map_err(JsError::Error)?;
        }
        Ok(())
    }

    pub async fn verify_downloaded_archive() -> Result<String, JsError> {
        let updates_dir = nsh_core::data_dir().map(|d| d.join("updates"));
        let path: Result<String, String> = blocking(move || {
            let dir = updates_dir
                .as_deref()
                .ok_or_else(|| "no app updates dir available".to_string())?;
            let archive = verify_downloaded_archive_in_dir(dir).map_err(|e| e.to_string())?;
            Ok(archive.to_string_lossy().into_owned())
        })
        .await
        .map_err(|e| JsError::Error(e.to_string()))?;
        path.map_err(JsError::Error)
    }

    /// Commits candidate boot as healthy (`update-result.json` outcome `ok`, `previous`
    /// preserved for rollback, `pending-boot.json` removed so outer stops rollback watch).
    pub async fn mark_boot_healthy(install_root: String) -> Result<bool, JsError> {
        let data_dir = nsh_core::data_dir();
        let res: io::Result<bool> = blocking(move || {
            let root = resolve_root_or_current(&install_root)?;
            let exe = std::env::current_exe()?;
            mark_boot_healthy_for_exe(&root, &exe, data_dir.as_deref(), now_unix_ms())
        })
        .await
        .map_err(|e| JsError::Error(e.to_string()))?;
        res.map_err(|e| JsError::Error(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "cairn-c3-test-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn make_flat_install(root: &Path) {
        fs::create_dir_all(root.join("nsh")).unwrap();
        fs::create_dir_all(root.join("local-host/1")).unwrap();
        fs::write(root.join("Cairn.exe"), b"OLD_INNER_EXE").unwrap();
        fs::write(root.join("nsh/app.js"), b"OLD_PAYLOAD").unwrap();
        fs::write(root.join("unins000.exe"), b"INNO_UNINS").unwrap();
    }

    fn make_zip_archive(path: &Path, inner_payload: &str) {
        let file = fs::File::create(path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        zw.start_file("Cairn.exe", opts).unwrap();
        zw.write_all(format!("NEW_INNER:{inner_payload}").as_bytes())
            .unwrap();
        zw.add_directory("nsh/", opts).unwrap();
        zw.start_file("nsh/app.js", opts).unwrap();
        zw.write_all(inner_payload.as_bytes()).unwrap();
        zw.finish().unwrap();
    }

    #[test]
    fn flat_to_versioned_switch_keeps_snapshot_previous_and_commits_healthy() {
        let root = temp_dir("switch");
        make_flat_install(&root);
        let archive = root.join("download-abc123");
        make_zip_archive(&archive, "NEW_PAYLOAD_V2");

        let (ptr, archived_out) =
            stage_and_activate_core(&root, "0.1.2", archive.to_str().unwrap(), None, 20_000)
                .unwrap();
        assert_eq!(archived_out, archive);
        let prev = ptr
            .previous
            .clone()
            .expect("flat snapshot must be previous generation");
        assert_ne!(ptr.generation, prev);
        assert!(
            root.join("versions")
                .join(&prev)
                .join("Cairn.exe")
                .is_file()
        );
        assert_eq!(
            fs::read_to_string(root.join("versions").join(&prev).join("nsh/app.js")).unwrap(),
            "OLD_PAYLOAD"
        );
        assert_eq!(
            fs::read_to_string(
                root.join("versions")
                    .join(&ptr.generation)
                    .join("nsh/app.js")
            )
            .unwrap(),
            "NEW_PAYLOAD_V2"
        );
        // Root old exe untouched before handoff; Inno uninstaller untouched.
        assert_eq!(
            fs::read_to_string(root.join("Cairn.exe")).unwrap(),
            "OLD_INNER_EXE"
        );
        assert!(root.join("unins000.exe").is_file());
        assert!(root.join("state/pending-boot.json").is_file());

        // Idempotent re-stage of same payload reuses generation directory.
        let again =
            stage_and_activate_core(&root, "0.1.2", archive.to_str().unwrap(), None, 20_000)
                .unwrap()
                .0;
        assert_eq!(again.generation, ptr.generation);

        assert!(mark_boot_healthy_core(&root, Some(&ptr.generation), now_unix_ms()).unwrap());
        assert!(!root.join("state/pending-boot.json").exists());
        let committed = read_update_result(&root).unwrap().unwrap();
        assert_eq!(committed.outcome, UpdateOutcome::Ok);
        assert_eq!(committed.archive_path, archive);
        assert!(archive.exists(), "archive is retained for diagnosis");
        assert!(!mark_boot_healthy_core(&root, Some(&ptr.generation), now_unix_ms()).unwrap());

        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn second_switch_sets_previous_to_last_good_generation() {
        let root = temp_dir("second");
        make_flat_install(&root);
        let a1 = root.join("archive1.zip");
        make_zip_archive(&a1, "V2");
        let p1 = stage_and_activate_core(&root, "0.1.2", a1.to_str().unwrap(), None, 20_000)
            .unwrap()
            .0;
        mark_boot_healthy_core(&root, Some(&p1.generation), now_unix_ms()).unwrap();
        let a2 = root.join("archive2.zip");
        make_zip_archive(&a2, "V3");
        let p2 = stage_and_activate_core(&root, "0.1.3", a2.to_str().unwrap(), None, 20_000)
            .unwrap()
            .0;
        assert_eq!(p1.generation, p2.previous.unwrap());
        assert_ne!(p1.generation, p2.generation);
        assert_eq!(
            read_pointer(&root).unwrap().unwrap().generation,
            p2.generation
        );
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn failed_unpack_retains_archive_keeps_pointer_and_sets_backoff() {
        let root = temp_dir("fail");
        make_flat_install(&root);
        let bad = root.join("download-corrupt");
        fs::write(&bad, b"this is not a zip or tar archive").unwrap();

        let err = stage_and_activate_core(&root, "0.1.99", bad.to_str().unwrap(), None, 20_000)
            .unwrap_err();
        assert!(bad.exists(), "corrupt archive must be retained on failure");
        // Base pointer unchanged: current.json still points to old flat snapshot, not failed candidate.
        let cur = read_pointer(&root).unwrap().unwrap();
        assert!(!cur.generation.contains("0.1.99"));

        let last = read_update_result(&root)
            .unwrap()
            .expect("failed result recorded");
        let text = fs::read_to_string(root.join("state/update-result.json")).unwrap();
        let reparsed = UpdateResultRecord::from_json_str(&text).unwrap();
        assert_eq!(reparsed.outcome, UpdateOutcome::Failed);
        assert_eq!(last.archive_path, bad);
        assert!(last.reason.is_some());
        assert!(should_back_off_auto_retry(
            Some(&last),
            &last.generation,
            last.recorded_at_unix_ms + 5_000,
            60_000
        ));
        assert!(!should_back_off_auto_retry(
            Some(&last),
            &last.generation,
            last.recorded_at_unix_ms + 61_000,
            60_000
        ));
        assert!(!should_back_off_auto_retry(
            Some(&last),
            "other-gen",
            last.recorded_at_unix_ms + 5_000,
            60_000
        ));
        assert!(err.kind() == io::ErrorKind::InvalidData || err.kind() == io::ErrorKind::Other);
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn missing_archive_records_failure_and_leaves_pointer() {
        let root = temp_dir("missing");
        make_flat_install(&root);
        let missing = root.join("does-not-exist.zip");
        assert!(
            stage_and_activate_core(&root, "0.1.5", missing.to_str().unwrap(), None, 20_000)
                .is_err()
        );
        assert_eq!(
            read_pointer(&root).unwrap(),
            None,
            "pointer never created on missing input"
        );
        let last = read_update_result(&root).unwrap().unwrap();
        assert_eq!(last.outcome, UpdateOutcome::Failed);
        assert_eq!(last.archive_path, missing);
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn find_downloaded_archive_ignores_part_files_and_picks_newest_complete() {
        let dir = temp_dir("updates");
        let updates = dir.join("updates");
        fs::create_dir_all(&updates).unwrap();
        assert!(find_downloaded_archive(&updates).is_err());

        fs::write(updates.join("download-aaa"), b"FIRST").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        fs::write(updates.join("download-ccc.part"), b"INCOMPLETE_PART").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        fs::write(updates.join("download-zzz.part.lock"), b"LOCK").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        fs::write(updates.join("download-bbb"), b"SECOND_COMPLETE").unwrap();
        let found = find_downloaded_archive(&updates).unwrap();
        assert!(found.file_name().unwrap() == "download-bbb");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn find_downloaded_archive_accepts_delta_tar_and_ignores_delta_partials() {
        let dir = temp_dir("delta-updates");
        let updates = dir.join("updates");
        fs::create_dir_all(&updates).unwrap();
        fs::write(updates.join("delta-abc.base"), b"BASE").unwrap();
        fs::write(updates.join("delta-abc.patch"), b"PATCH").unwrap();
        fs::write(updates.join("delta-abc.patch.part"), b"PART").unwrap();
        fs::write(updates.join("delta-abc.patch.part.lock"), b"LOCK").unwrap();
        fs::write(updates.join("delta-abc.tar"), b"").unwrap();
        assert!(find_downloaded_archive(&updates).is_err());

        fs::write(updates.join("delta-abc.tar"), b"DELTA_TAR_ARCHIVE").unwrap();
        let found = find_downloaded_archive(&updates).unwrap();
        assert_eq!(found.file_name().unwrap(), "delta-abc.tar");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn find_downloaded_archive_prefers_newest_between_download_and_delta_tar() {
        let dir = temp_dir("delta-order");
        let updates = dir.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let download_old = updates.join("download-old");
        let delta_new = updates.join("delta-new.tar");
        let download_newer = updates.join("download-newer");
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let write_at = |p: &Path, data: &[u8], secs: u64| {
            let f = fs::File::create(p).unwrap();
            let mut f = f;
            f.write_all(data).unwrap();
            f.set_modified(t0 + Duration::from_secs(secs)).unwrap();
        };
        write_at(&download_old, b"OLD_FULL", 10);
        write_at(&delta_new, b"NEW_DELTA", 20);
        assert_eq!(
            find_downloaded_archive(&updates).unwrap().file_name().unwrap(),
            "delta-new.tar"
        );
        write_at(&download_newer, b"NEWER_FULL", 30);
        assert_eq!(
            find_downloaded_archive(&updates).unwrap().file_name().unwrap(),
            "download-newer"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn stage_and_activate_unpacks_delta_tar_archive() {
        let root = temp_dir("delta-stage");
        make_flat_install(&root);
        let updates = root.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let archive = updates.join("delta-deadbeef.tar");
        let f = fs::File::create(&archive).unwrap();
        let mut tb = tar::Builder::new(f);
        let mut hdr1 = tar::Header::new_ustar();
        hdr1.set_path("Cairn.exe").unwrap();
        hdr1.set_size(9);
        hdr1.set_mode(0o755);
        hdr1.set_cksum();
        tb.append(&hdr1, &b"DELTA_EXE"[..]).unwrap();
        let mut hdr2 = tar::Header::new_ustar();
        hdr2.set_path("nsh/app.js").unwrap();
        hdr2.set_size(11);
        hdr2.set_mode(0o644);
        hdr2.set_cksum();
        tb.append(&hdr2, &b"DELTA_JS_V2"[..]).unwrap();
        let mut inner_file = tb.into_inner().unwrap();
        inner_file.flush().unwrap();
        drop(inner_file);

        let (ptr, picked) =
            stage_and_activate_core(&root, "0.1.10168", "", Some(&updates), 20_000).unwrap();
        assert_eq!(picked, archive);
        assert_eq!(
            fs::read_to_string(
                root.join("versions")
                    .join(&ptr.generation)
                    .join("nsh/app.js")
            )
            .unwrap(),
            "DELTA_JS_V2"
        );
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn unpack_tar_gz_and_single_top_level_dir_payload() {
        let root = temp_dir("targz");
        make_flat_install(&root);
        let archive = root.join("pkg.tar.gz");
        let f = fs::File::create(&archive).unwrap();
        let enc = flate2::write::GzEncoder::new(f, flate2::Compression::default());
        let mut tb = tar::Builder::new(enc);
        let mut hdr1 = tar::Header::new_gnu();
        hdr1.set_path("Cairn-0.1.2/Cairn.exe").unwrap();
        hdr1.set_size(3);
        hdr1.set_mode(0o755);
        hdr1.set_cksum();
        tb.append(&hdr1, &b"EXE"[..]).unwrap();
        let mut hdr2 = tar::Header::new_gnu();
        hdr2.set_path("Cairn-0.1.2/nsh/app.js").unwrap();
        hdr2.set_size(4);
        hdr2.set_mode(0o644);
        hdr2.set_cksum();
        tb.append(&hdr2, &b"main"[..]).unwrap();
        let enc2 = tb.into_inner().unwrap();
        enc2.finish().unwrap();

        let unpack_to = root.join("unpacked");
        unpack_archive(&archive, &unpack_to).unwrap();
        let payload = find_payload_root(&unpack_to).unwrap();
        assert_eq!(payload, unpack_to.join("Cairn-0.1.2"));
        assert!(has_payload_shape(&payload));
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn c1_plan_boot_decision_rollback_restores_previous_pointer_on_disk() {
        let root = temp_dir("rollback");
        make_flat_install(&root);
        let a1 = root.join("good.zip");
        make_zip_archive(&a1, "GOOD_LAST");
        let p_good = stage_and_activate_core(&root, "0.1.2", a1.to_str().unwrap(), None, 20_000)
            .unwrap()
            .0;
        mark_boot_healthy_core(&root, Some(&p_good.generation), now_unix_ms()).unwrap();

        let a2 = root.join("bad-candidate.zip");
        make_zip_archive(&a2, "BAD_CANDIDATE");
        let p_cand = stage_and_activate_core(&root, "0.1.3", a2.to_str().unwrap(), None, 20_000)
            .unwrap()
            .0;
        assert_eq!(p_cand.previous.as_deref(), Some(p_good.generation.as_str()));
        assert_eq!(
            read_pointer(&root).unwrap().unwrap().generation,
            p_cand.generation
        );

        // Outer supervisor observes candidate exited before pending-boot.json cleared:
        let (_, archive_keep, _) = read_pending_boot_entry(&root).unwrap().unwrap();
        let pend = crate::version_store::PendingBoot {
            candidate: p_cand.generation.clone(),
            rollback_to: p_good.generation.clone(),
            started_at_unix_ms: now_unix_ms(),
        };
        let decision = plan_boot_decision(
            &pend,
            BootSignal::ProcessExited,
            now_unix_ms(),
            20_000,
            &archive_keep,
        )
        .unwrap();
        if let BootDecision::Rollback {
            pointer,
            mut result,
        } = decision
        {
            result.outcome = UpdateOutcome::RolledBack;
            write_pointer_atomic(&root, &pointer).unwrap();
            write_update_result(&root, &result).unwrap();
        } else {
            panic!("expected C1 Rollback decision on ProcessExited");
        }
        fs::remove_file(root.join("state/pending-boot.json")).unwrap();

        assert_eq!(
            read_pointer(&root).unwrap().unwrap().generation,
            p_good.generation
        );
        assert_eq!(
            fs::read_to_string(
                root.join("versions")
                    .join(&p_good.generation)
                    .join("nsh/app.js")
            )
            .unwrap(),
            "GOOD_LAST"
        );
        let last = read_update_result(&root).unwrap().unwrap();
        assert_eq!(last.outcome, UpdateOutcome::RolledBack);
        assert_eq!(last.generation, p_cand.generation);
        assert_eq!(last.archive_path, a2);
        assert!(should_back_off_auto_retry(
            Some(&last),
            &p_cand.generation,
            now_unix_ms() + 1000,
            60_000
        ));
        assert!(a2.exists(), "failed candidate archive retained");
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn backoff_matches_version_prefix_for_failed_and_rolled_back_generation() {
        let now = now_unix_ms();
        let rec = UpdateResultRecord {
            outcome: UpdateOutcome::RolledBack,
            generation: "0.1.3-9f86d081884c".to_string(),
            phase: "boot-health".to_string(),
            reason: Some("candidate-exited-before-healthy".to_string()),
            os_error_code: None,
            archive_path: PathBuf::from("/tmp/archive.zip"),
            recorded_at_unix_ms: now,
        };
        assert!(backoff_matches(Some(&rec), "0.1.3", now + 10_000, 60_000));
        assert!(backoff_matches(Some(&rec), "v0.1.3", now + 10_000, 60_000));
        assert!(backoff_matches(
            Some(&rec),
            "0.1.3-9f86d081884c",
            now + 10_000,
            60_000
        ));
        assert!(!backoff_matches(Some(&rec), "0.1.30", now + 10_000, 60_000));
        assert!(!backoff_matches(Some(&rec), "0.1.4", now + 10_000, 60_000));
        assert!(!backoff_matches(Some(&rec), "0.1.3", now + 61_000, 60_000));
        let ok_rec = UpdateResultRecord {
            outcome: UpdateOutcome::Ok,
            reason: None,
            ..rec
        };
        assert!(!backoff_matches(
            Some(&ok_rec),
            "0.1.3",
            now + 10_000,
            60_000
        ));
    }

    #[test]
    fn windows_outer_launcher_restores_pointer_and_relaunches_good_generation_on_early_exit() {
        if !crate::platform::current_bridge().uses_windows_update_handoff() {
            return;
        }
        let root = temp_dir("outer-e2e");
        let good_gen = "0.1.1-goodgen001";
        let bad_gen = "0.1.2-badgen002";
        let good_dir = root.join("versions").join(good_gen);
        let bad_dir = root.join("versions").join(bad_gen);
        fs::create_dir_all(&good_dir).unwrap();
        fs::create_dir_all(bad_dir.as_path()).unwrap();
        fs::create_dir_all(root.join("state")).unwrap();

        // hostname.exe ships in System32 on every Windows host and exits immediately with code 0.
        let system32 = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let stand_in_exe = PathBuf::from(system32)
            .join("System32")
            .join("hostname.exe");
        assert!(
            stand_in_exe.is_file(),
            "expected hostname.exe at {}",
            stand_in_exe.display()
        );
        fs::copy(&stand_in_exe, good_dir.join("Cairn.exe")).unwrap();
        fs::copy(&stand_in_exe, bad_dir.join("Cairn.exe")).unwrap();

        let archive = root.join("download-candidate.zip");
        fs::write(&archive, b"KEEP_ME_ARCHIVE").unwrap();

        write_pointer_atomic(
            &root,
            &CurrentPointer {
                generation: bad_gen.to_string(),
                previous: Some(good_gen.to_string()),
                switched_at_unix_ms: now_unix_ms(),
            },
        )
        .unwrap();
        write_pending_boot_file(
            &root,
            &PendingBoot {
                candidate: bad_gen.to_string(),
                rollback_to: good_gen.to_string(),
                started_at_unix_ms: now_unix_ms(),
            },
            &archive,
            20_000,
        )
        .unwrap();

        let outer_exe = PathBuf::from(env!("OUT_DIR")).join("cairn-outer-launcher.exe");
        assert!(
            outer_exe.is_file(),
            "embedded outer launcher must be built by build.rs"
        );
        // Outer resolves install root from its location under versions/<gen>/, so run a copy there.
        let outer_in_version = bad_dir.join("outer-supervisor.exe");
        fs::copy(&outer_exe, &outer_in_version).unwrap();

        let mut child = Command::new(&outer_in_version)
            .spawn()
            .expect("spawn outer supervisor");
        let start = std::time::Instant::now();
        let status = loop {
            if let Some(st) = child.try_wait().unwrap() {
                break st;
            }
            if start.elapsed() > std::time::Duration::from_secs(30) {
                let _ = child.kill();
                let _ = child.wait();
                panic!("outer supervisor did not finish after rolling back early-exit candidate");
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        };
        assert!(
            status.success(),
            "fallback generation should exit 0, outer returned {status:?}"
        );

        let cur = read_pointer(&root).unwrap().unwrap();
        assert_eq!(
            cur.generation, good_gen,
            "outer must restore current.json to rollbackTo"
        );
        assert!(
            !root.join("state/pending-boot.json").exists(),
            "pending-boot.json removed on rollback"
        );
        let last = read_update_result(&root).unwrap().unwrap();
        assert_eq!(last.outcome, UpdateOutcome::RolledBack);
        assert_eq!(last.generation, bad_gen);
        assert_eq!(last.archive_path, archive);
        assert_eq!(
            last.reason.as_deref(),
            Some("candidate-exited-before-healthy")
        );
        assert!(
            archive.is_file(),
            "candidate archive retained for retry/diagnosis"
        );

        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn handoff_intent_concurrent_writers_never_downgrade_from_one_to_zero() {
        let base = std::env::temp_dir().join(format!(
            "cairn-handoff-race-{}-{}",
            std::process::id(),
            now_unix_ms()
        ));
        let _guard = TempScratch(base.clone());
        let mut downgraded = 0usize;
        for round in 0..200usize {
            let root = base.join(format!("r{round}"));
            fs::create_dir_all(root.join("state")).expect("mkdir state");
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
            let r1 = root.clone();
            let b1 = barrier.clone();
            let t1 = std::thread::spawn(move || {
                b1.wait();
                write_handoff_launch_intent(&r1, true).expect("write true");
            });
            let r2 = root.clone();
            let b2 = barrier.clone();
            let t2 = std::thread::spawn(move || {
                b2.wait();
                write_handoff_launch_intent(&r2, false).expect("write false");
            });
            t1.join().expect("join t1");
            t2.join().expect("join t2");
            let final_val = fs::read_to_string(root.join("state/handoff-launch"))
                .expect("read handoff-launch");
            if final_val.trim() != "1" {
                downgraded += 1;
            }
        }
        assert_eq!(downgraded, 0, "concurrent quit handoff downgraded launch intent from 1 to 0 in {downgraded}/200 rounds");
    }

    #[test]
    fn handoff_intent_is_monotonic_zero_to_one_never_downgrade() {
        assert_eq!(next_handoff_intent(None, false), "0");
        assert_eq!(next_handoff_intent(Some("0"), false), "0");
        assert_eq!(next_handoff_intent(Some("0"), true), "1");
        assert_eq!(next_handoff_intent(Some("1"), false), "1");
        assert_eq!(next_handoff_intent(Some("1"), true), "1");
    }

    #[test]
    fn embedded_bootstrap_exe_uses_distinct_paths_across_consecutive_calls() {
        let root = std::env::temp_dir().join(format!(
            "cairn-bootstrap-distinct-{}-{}",
            std::process::id(),
            next_scratch_seq()
        ));
        let first = write_embedded_bootstrap_exe_bytes(&root, b"MZ-first").unwrap();
        let second = write_embedded_bootstrap_exe_bytes(&root, b"MZ-second").unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read(&first).unwrap(), b"MZ-first");
        assert_eq!(fs::read(&second).unwrap(), b"MZ-second");
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn verify_downloaded_archive_rejects_truncated_and_corrupt_archives_and_accepts_valid_zip() {
        let dir = temp_dir("verify-archive");
        fs::write(dir.join("download-0.1.2.zip.part"), b"partial").unwrap();
        assert!(verify_downloaded_archive_in_dir(&dir).is_err());

        let corrupt = dir.join("download-0.1.2.zip");
        fs::write(&corrupt, b"PK\x03\x04truncated-corrupt-payload").unwrap();
        assert!(verify_downloaded_archive_in_dir(&dir).is_err());

        make_zip_archive(&corrupt, "VALID_PAYLOAD");
        let verified = verify_downloaded_archive_in_dir(&dir).unwrap();
        assert_eq!(verified, corrupt);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn macos_relaunch_script_waits_for_pid_and_uses_open_without_minus_n() {
        assert!(is_macos_app_bundle(Path::new("/Applications/Cairn.app")));
        assert!(!is_macos_app_bundle(Path::new("/opt/cairn")));
        let script = build_macos_relaunch_script(4242, Path::new("/Applications/Cairn App.app"));
        assert!(script.contains("trap '' HUP TERM"));
        assert!(script.contains("kill -0 4242"));
        assert!(script.contains("i -lt 300"));
        assert!(script.contains("sleep 0.4"));
        assert!(script.contains("j -lt 3"));
        assert!(script.contains("/usr/bin/open '/Applications/Cairn App.app'"));
        assert!(script.contains("sleep 0.5"));
        assert!(!script.contains(" -n "));
        assert!(!script.contains("Contents/MacOS"));
    }

    #[cfg(unix)]
    #[test]
    fn macos_relaunch_helper_detaches_into_own_process_group() {
        use std::os::unix::process::CommandExt;
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c")
            .arg("trap '' HUP TERM; ps -o pgid= -p $$")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0);
        let out = cmd.output().unwrap();
        assert!(out.status.success());
        let child_pgid = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        assert!(!child_pgid.is_empty());
        assert_ne!(child_pgid, std::process::id().to_string());
    }

    #[cfg(unix)]
    #[test]
    fn macos_app_bundle_install_preserves_root_directory_inode() {
        use std::os::unix::fs::MetadataExt;

        let dir = temp_dir("macos-inode");
        let app_dir = dir.join("Cairn.app");
        let exe_path = app_dir.join("Contents/MacOS/Cairn");
        fs::create_dir_all(exe_path.parent().unwrap()).unwrap();
        fs::write(&exe_path, b"OLD_MAC_BIN").unwrap();
        let inode_before = fs::metadata(&app_dir).unwrap().ino();

        let archive = dir.join("download-macos.zip");
        {
            let file = fs::File::create(&archive).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default().unix_permissions(0o755);
            zip.start_file("Cairn.app/Contents/MacOS/Cairn", opts)
                .unwrap();
            zip.write_all(b"NEW_MAC_BIN").unwrap();
            zip.finish().unwrap();
        }

        install_macos_app_bundle_preserving_inode(&app_dir, &archive).unwrap();
        let inode_after = fs::metadata(&app_dir).unwrap().ino();

        assert_eq!(inode_before, inode_after);
        assert_eq!(fs::read(&exe_path).unwrap(), b"NEW_MAC_BIN");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn stage_and_activate_succeeds_while_old_generation_file_is_open() {
        let root = temp_dir("locked-old-gen");
        make_flat_install(&root);
        let a1 = root.join("download-0.1.2.zip");
        make_zip_archive(&a1, "GEN_1");
        let (p1, _) =
            stage_and_activate_core(&root, "0.1.2", a1.to_str().unwrap(), None, 20_000).unwrap();
        assert!(mark_boot_healthy_core(&root, Some(&p1.generation), now_unix_ms()).unwrap());
        let old_exe = root.join("versions").join(&p1.generation).join("Cairn.exe");
        let _held_handle = fs::File::open(&old_exe).unwrap();

        let a2 = root.join("download-0.1.3.zip");
        make_zip_archive(&a2, "GEN_2");
        let (p2, _) =
            stage_and_activate_core(&root, "0.1.3", a2.to_str().unwrap(), None, 20_000).unwrap();
        assert_ne!(p2.generation, p1.generation);
        assert_eq!(p2.previous.as_deref(), Some(p1.generation.as_str()));
        assert_eq!(
            fs::read(root.join("versions").join(&p2.generation).join("nsh/app.js")).unwrap(),
            b"GEN_2"
        );
        drop(_held_handle);
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn cleanup_unreferenced_updater_backups_removes_stale_dirs_and_preserves_referenced_ones() {
        let root = std::env::temp_dir().join(format!(
            "cairn-updater-cleanup-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let live_contents = root.join("Contents");
        let stale_nsh = root.join(".nsh-updater-old-34341-Contents");
        let stale_contents = root.join(".Contents-old-34341-1");
        let busy_nsh = root.join(".nsh-updater-old-99999-Contents");
        fs::create_dir_all(live_contents.join("MacOS")).unwrap();
        fs::create_dir_all(stale_nsh.join("Resources/local-host")).unwrap();
        fs::create_dir_all(stale_contents.join("Resources/local-host")).unwrap();
        fs::create_dir_all(busy_nsh.join("Resources/local-host")).unwrap();

        let active_exe = busy_nsh
            .join("Resources/local-host/server")
            .to_string_lossy()
            .into_owned();
        let removed = cleanup_unreferenced_updater_backups(&root, &[active_exe]);
        assert_eq!(removed, 2);
        assert!(live_contents.is_dir());
        assert!(!stale_nsh.exists());
        assert!(!stale_contents.exists());
        assert!(busy_nsh.is_dir());

        let removed_after = cleanup_unreferenced_updater_backups(&root, &[]);
        assert_eq!(removed_after, 1);
        assert!(!busy_nsh.exists());
        assert!(live_contents.is_dir());

        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn restaging_newer_candidate_while_pending_boot_preserves_last_good_rollback_target() {
        let root = temp_dir("pending-restage");
        make_flat_install(&root);
        let a1 = root.join("archive-v2.zip");
        make_zip_archive(&a1, "V2_UNBOOTED");
        let p1 = stage_and_activate_core(&root, "0.1.2", a1.to_str().unwrap(), None, 20_000)
            .unwrap()
            .0;
        let last_good = p1
            .previous
            .clone()
            .expect("flat snapshot must be last known good");

        let a2 = root.join("archive-v3.zip");
        make_zip_archive(&a2, "V3_HOTFIX");
        let p2 = stage_and_activate_core(&root, "0.1.3", a2.to_str().unwrap(), None, 20_000)
            .unwrap()
            .0;

        assert_ne!(p2.generation, p1.generation);
        assert_eq!(p2.previous.as_deref(), Some(last_good.as_str()));
        let (pending, archive_out, _) = read_pending_boot_entry(&root).unwrap().unwrap();
        assert_eq!(pending.candidate, p2.generation);
        assert_eq!(pending.rollback_to, last_good);
        assert_eq!(archive_out, a2);

        let decision = plan_boot_decision(
            &pending,
            BootSignal::ProcessExited,
            pending.started_at_unix_ms + 500,
            20_000,
            &archive_out,
        )
        .unwrap();
        match decision {
            BootDecision::Rollback { pointer, .. } => {
                assert_eq!(pointer.generation, last_good);
            }
            other => panic!("expected rollback to last good, got {other:?}"),
        }

        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[cfg(unix)]
    #[test]
    fn handoff_intent_never_downgrades_when_existing_file_is_unreadable() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("handoff-unreadable");
        write_handoff_launch_intent(&root, true).unwrap();
        let intent_path = root.join("state").join("handoff-launch");
        assert_eq!(fs::read_to_string(&intent_path).unwrap().trim(), "1");

        fs::set_permissions(&intent_path, fs::Permissions::from_mode(0o000)).unwrap();
        let err = write_handoff_launch_intent(&root, false);
        fs::set_permissions(&intent_path, fs::Permissions::from_mode(0o644)).unwrap();

        assert!(err.is_err());
        assert_eq!(fs::read_to_string(&intent_path).unwrap().trim(), "1");
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn mark_boot_healthy_retries_transient_pending_boot_removal_and_fails_closed() {
        let root = temp_dir("healthy-remove-retry");
        make_flat_install(&root);
        let archive = root.join("v2.zip");
        make_zip_archive(&archive, "v2");
        let (pointer, _) =
            stage_and_activate_core(&root, "0.2.0", &archive.to_string_lossy(), None, 20_000)
                .unwrap();
        let pending_path = root.join("state").join("pending-boot.json");
        assert!(pending_path.is_file());

        let err = mark_boot_healthy_with_remover(&root, Some(&pointer.generation), pointer.switched_at_unix_ms + 50, |_| {
            Err(io::Error::from_raw_os_error(32))
        });
        assert!(err.is_err());
        assert!(pending_path.is_file());

        let mut attempts = 0usize;
        let committed = mark_boot_healthy_with_remover(&root, Some(&pointer.generation), pointer.switched_at_unix_ms + 100, |p| {
            crate::version_store::retry_on_transient_lock_with(
                true,
                4,
                std::time::Duration::ZERO,
                std::time::Duration::ZERO,
                || {
                    attempts += 1;
                    if attempts < 3 {
                        return Err(io::Error::from_raw_os_error(32));
                    }
                    remove_file_idempotent_with(|| fs::remove_file(p))
                },
            )
        })
        .unwrap();
        assert!(committed);
        assert_eq!(attempts, 3);
        assert!(!pending_path.exists());
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn flat_or_old_generation_cannot_commit_unbooted_candidate_healthy() {
        let root = temp_dir("boot-identity");
        make_flat_install(&root);
        let a1 = root.join("v1.zip");
        make_zip_archive(&a1, "v1");
        let (p1, _) =
            stage_and_activate_core(&root, "0.1.0", &a1.to_string_lossy(), None, 20_000).unwrap();

        let flat_exe = root.join("Cairn.exe");
        assert!(!mark_boot_healthy_for_exe(&root, &flat_exe, None, p1.switched_at_unix_ms + 50).unwrap());
        assert!(root.join("state/pending-boot.json").is_file());

        let v1_exe = root.join("versions").join(&p1.generation).join("Cairn.exe");
        assert!(mark_boot_healthy_for_exe(&root, &v1_exe, None, p1.switched_at_unix_ms + 60).unwrap());
        assert!(!root.join("state/pending-boot.json").exists());

        let a2 = root.join("v2.zip");
        make_zip_archive(&a2, "v2");
        let (p2, _) =
            stage_and_activate_core(&root, "0.2.0", &a2.to_string_lossy(), None, 20_000).unwrap();
        assert!(!mark_boot_healthy_for_exe(&root, &v1_exe, None, p2.switched_at_unix_ms + 50).unwrap());
        assert!(root.join("state/pending-boot.json").is_file());
        assert_eq!(read_pointer(&root).unwrap().unwrap().generation, p2.generation);

        let v2_exe = root.join("versions").join(&p2.generation).join("Cairn.exe");
        assert!(mark_boot_healthy_for_exe(&root, &v2_exe, None, p2.switched_at_unix_ms + 100).unwrap());
        assert!(!root.join("state/pending-boot.json").exists());
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn concurrent_stage_and_mark_boot_healthy_never_clobbers_new_candidate() {
        let root = temp_dir("conc-stage-health");
        make_flat_install(&root);
        let a1 = root.join("v1.zip");
        make_zip_archive(&a1, "v1");
        let (p1, _) =
            stage_and_activate_core(&root, "0.1.0", &a1.to_string_lossy(), None, 20_000).unwrap();
        let a2 = root.join("v2.zip");
        make_zip_archive(&a2, "v2");

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let b1 = std::sync::Arc::clone(&barrier);
        let r1 = root.clone();
        let g1 = p1.generation.clone();
        let h_health = std::thread::spawn(move || {
            b1.wait();
            mark_boot_healthy_core(&r1, Some(&g1), now_unix_ms())
        });

        let b2 = std::sync::Arc::clone(&barrier);
        let r2 = root.clone();
        let a2_str = a2.to_string_lossy().into_owned();
        let h_stage = std::thread::spawn(move || {
            b2.wait();
            stage_and_activate_core(&r2, "0.2.0", &a2_str, None, 20_000)
        });

        let _ = h_health.join().unwrap().unwrap();
        let (p2, _) = h_stage.join().unwrap().unwrap();
        assert_eq!(read_pointer(&root).unwrap().unwrap().generation, p2.generation);
        let (pending, _, _) = read_pending_boot_entry(&root).unwrap().expect("v2 pending boot must survive");
        assert_eq!(pending.candidate, p2.generation);
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn read_update_result_json_retries_transient_lock_before_succeeding() {
        let root = temp_dir("result-json-retry");
        let rec = UpdateResultRecord {
            outcome: UpdateOutcome::Ok,
            generation: "0.2.0-deadbeef1234".to_string(),
            phase: "boot-health".to_string(),
            reason: None,
            os_error_code: None,
            archive_path: root.join("v2.zip"),
            recorded_at_unix_ms: 12345,
        };
        write_update_result(&root, &rec).unwrap();
        let path = root.join("state").join("update-result.json");
        let mut attempts = 0usize;
        let json = read_update_result_json_with(|| {
            crate::version_store::retry_on_transient_lock_with(
                true,
                4,
                Duration::ZERO,
                Duration::ZERO,
                || {
                    attempts += 1;
                    if attempts < 3 {
                        return Err(io::Error::from_raw_os_error(32));
                    }
                    fs::read_to_string(&path)
                },
            )
        });
        assert_eq!(attempts, 3);
        assert_eq!(UpdateResultRecord::from_json_str(&json).unwrap().generation, rec.generation);
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn restaging_already_active_healthy_generation_is_idempotent_without_poisoning_result() {
        let root = temp_dir("idempotent-active-restage");
        fs::create_dir_all(root.join("nsh")).unwrap();
        fs::write(root.join("Cairn.exe"), b"flat-v1").unwrap();
        fs::write(root.join("nsh").join("app.js"), b"v1").unwrap();

        let archive = root.join("v2.zip");
        make_zip_archive(&archive, "v2");

        let (p1, _) = stage_and_activate_core(
            &root,
            "0.2.0",
            archive.to_str().unwrap(),
            None,
            20_000,
        )
        .unwrap();
        let active_gen = p1.generation.clone();
        write_pointer_atomic(
            &root,
            &CurrentPointer {
                generation: active_gen.clone(),
                previous: None,
                switched_at_unix_ms: now_unix_ms(),
            },
        )
        .unwrap();
        let _ = fs::remove_file(root.join("state").join("pending-boot.json"));
        let _ = fs::remove_file(root.join("state").join("update-result.json"));

        let (p2, _) = stage_and_activate_core(
            &root,
            "0.2.0",
            archive.to_str().unwrap(),
            None,
            20_000,
        )
        .expect("restaging already-active healthy generation must succeed idempotently");
        assert_eq!(p2.generation, active_gen);
        assert!(read_pending_boot_entry(&root).unwrap().is_none());
        assert!(read_update_result(&root).unwrap().is_none());
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn pending_boot_write_failure_leaves_current_pointer_unchanged() {
        let root = temp_dir("pending-boot-before-pointer");
        fs::create_dir_all(root.join("nsh")).unwrap();
        fs::write(root.join("Cairn.exe"), b"flat-v1").unwrap();
        fs::write(root.join("nsh").join("app.js"), b"v1").unwrap();

        let archive_v2 = root.join("v2.zip");
        make_zip_archive(&archive_v2, "v2");
        let (p1, _) = stage_and_activate_core(
            &root,
            "0.2.0",
            archive_v2.to_str().unwrap(),
            None,
            20_000,
        )
        .unwrap();
        let active_gen = p1.generation.clone();
        write_pointer_atomic(
            &root,
            &CurrentPointer {
                generation: active_gen.clone(),
                previous: None,
                switched_at_unix_ms: now_unix_ms(),
            },
        )
        .unwrap();
        let pending_path = root.join("state").join("pending-boot.json");
        let _ = fs::remove_file(&pending_path);
        fs::create_dir_all(&pending_path).unwrap();

        let archive_v3 = root.join("v3.zip");
        make_zip_archive(&archive_v3, "v3");
        let err = stage_and_activate_core(
            &root,
            "0.3.0",
            archive_v3.to_str().unwrap(),
            None,
            20_000,
        );
        assert!(err.is_err(), "activation must fail when pending-boot.json cannot be written");
        let after = read_pointer(&root).unwrap().unwrap();
        assert_eq!(
            after.generation, active_gen,
            "current.json must remain on active generation when pending-boot.json write fails"
        );
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[cfg(unix)]
    fn make_macos_bundle_tar_gz(archive_path: &Path, version: &str) {
        let stage = archive_path
            .parent()
            .unwrap()
            .join(format!("bundle-src-{}-{}", version, next_scratch_seq()));
        let app_contents = stage.join("Cairn.app").join("Contents");
        fs::create_dir_all(app_contents.join("MacOS")).unwrap();
        fs::write(app_contents.join("MacOS").join("Cairn"), format!("BIN:{version}")).unwrap();
        fs::write(
            app_contents.join("Info.plist"),
            format!("<plist><dict><key>CFBundleShortVersionString</key><string>{version}</string></dict></plist>"),
        )
        .unwrap();
        let file = fs::File::create(archive_path).unwrap();
        let gz = flate2::write::GzEncoder::new(file, flate2::Compression::default());
        let mut tar = tar::Builder::new(gz);
        tar.append_dir_all("Cairn.app", stage.join("Cairn.app")).unwrap();
        tar.finish().unwrap();
        drop(tar);
        let _ = fs::remove_dir_all(&stage);
    }

    #[cfg(unix)]
    fn make_fake_macos_app_bundle(bundle: &Path, version: &str) {
        let contents = bundle.join("Contents");
        fs::create_dir_all(contents.join("MacOS")).unwrap();
        fs::write(contents.join("MacOS").join("Cairn"), format!("BIN:{version}")).unwrap();
        fs::write(
            contents.join("Info.plist"),
            format!("<plist><dict><key>CFBundleShortVersionString</key><string>{version}</string></dict></plist>"),
        )
        .unwrap();
    }

    #[cfg(unix)]
    fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
        let start = std::time::Instant::now();
        while start.elapsed() < timeout {
            if pred() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn macos_quit_handoff_installs_after_parent_exit_without_relaunching() {
        use std::os::unix::fs::MetadataExt;
        let root = temp_dir("mac-quit-basic");
        let bundle = root.join("Cairn.app");
        let updates = root.join("updates");
        fs::create_dir_all(&updates).unwrap();
        make_fake_macos_app_bundle(&bundle, "0.1.1");
        let ino_before = fs::metadata(&bundle).unwrap().ino();
        let archive_v2 = updates.join("download-v2.tar.gz");
        make_macos_bundle_tar_gz(&archive_v2, "0.1.2");

        let mut parent = Command::new("/bin/sleep").arg("2").spawn().unwrap();
        let parent_pid = parent.id();
        let relaunch_claimed = AtomicBool::new(false);
        let spawned_pid = AtomicU32::new(0);
        let scheduled = schedule_macos_quit_handoff_core(
            &bundle,
            &updates,
            parent_pid,
            Some(&archive_v2),
            &relaunch_claimed,
            &spawned_pid,
            spawn_macos_quit_handoff_watcher,
        )
        .unwrap();
        assert!(scheduled);
        assert_eq!(spawned_pid.load(Ordering::SeqCst), parent_pid);
        let intent = macos_quit_handoff_intent_path(&updates, parent_pid);
        assert!(intent.is_file());
        // While parent is alive, bundle must stay on 0.1.1 (never interrupt running app).
        std::thread::sleep(Duration::from_millis(600));
        assert!(
            fs::read_to_string(bundle.join("Contents/Info.plist"))
                .unwrap()
                .contains("0.1.1")
        );

        let _ = parent.kill();
        let _ = parent.wait();
        assert!(
            wait_until(Duration::from_secs(10), || {
                fs::read_to_string(bundle.join("Contents/Info.plist"))
                    .is_ok_and(|s| s.contains("0.1.2"))
                    && !intent.exists()
            }),
            "expected macOS quit handoff to swap Contents to 0.1.2 after parent exit"
        );
        let ino_after = fs::metadata(&bundle).unwrap().ino();
        assert_eq!(ino_before, ino_after, ".app bundle inode must be preserved");
        assert_eq!(
            fs::read_to_string(bundle.join("Contents/MacOS/Cairn")).unwrap(),
            "BIN:0.1.2"
        );
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".cairn-update-stage-"))
            .collect();
        assert!(leftovers.is_empty(), "stage directory must be cleaned up");
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[cfg(unix)]
    #[test]
    fn macos_quit_handoff_upgrades_to_latest_staged_archive_before_exit() {
        let root = temp_dir("mac-quit-upgrade");
        let bundle = root.join("Cairn.app");
        let updates = root.join("updates");
        fs::create_dir_all(&updates).unwrap();
        make_fake_macos_app_bundle(&bundle, "0.1.1");
        let archive_v2 = updates.join("download-v2.tar.gz");
        let archive_v3 = updates.join("download-v3.tar.gz");
        make_macos_bundle_tar_gz(&archive_v2, "0.1.2");
        make_macos_bundle_tar_gz(&archive_v3, "0.1.3");

        let mut parent = Command::new("/bin/sleep").arg("5").spawn().unwrap();
        let parent_pid = parent.id();
        let relaunch_claimed = AtomicBool::new(false);
        let spawned_pid = AtomicU32::new(0);
        let spawns = AtomicU32::new(0);
        let spawn_once = |pid: u32, b: &Path, i: &Path| {
            spawns.fetch_add(1, Ordering::SeqCst);
            spawn_macos_quit_handoff_watcher(pid, b, i)
        };
        assert!(
            schedule_macos_quit_handoff_core(
                &bundle,
                &updates,
                parent_pid,
                Some(&archive_v2),
                &relaunch_claimed,
                &spawned_pid,
                spawn_once,
            )
            .unwrap()
        );
        assert!(
            schedule_macos_quit_handoff_core(
                &bundle,
                &updates,
                parent_pid,
                Some(&archive_v3),
                &relaunch_claimed,
                &spawned_pid,
                spawn_once,
            )
            .unwrap()
        );
        assert_eq!(spawns.load(Ordering::SeqCst), 1, "must spawn only one watcher per PID");

        let _ = parent.kill();
        let _ = parent.wait();
        let intent = macos_quit_handoff_intent_path(&updates, parent_pid);
        assert!(
            wait_until(Duration::from_secs(10), || {
                fs::read_to_string(bundle.join("Contents/Info.plist"))
                    .is_ok_and(|s| s.contains("0.1.3"))
                    && !intent.exists()
            }),
            "watcher must install the latest staged archive (0.1.3), not stale 0.1.2"
        );
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[cfg(unix)]
    #[test]
    fn macos_relaunch_cancels_pending_quit_handoff_without_double_install() {
        let root = temp_dir("mac-quit-cancel");
        let bundle = root.join("Cairn.app");
        let updates = root.join("updates");
        fs::create_dir_all(&updates).unwrap();
        make_fake_macos_app_bundle(&bundle, "0.1.1");
        let archive_v2 = updates.join("download-v2.tar.gz");
        make_macos_bundle_tar_gz(&archive_v2, "0.1.2");

        let mut parent = Command::new("/bin/sleep").arg("5").spawn().unwrap();
        let parent_pid = parent.id();
        let relaunch_claimed = AtomicBool::new(false);
        let spawned_pid = AtomicU32::new(0);
        assert!(
            schedule_macos_quit_handoff_core(
                &bundle,
                &updates,
                parent_pid,
                Some(&archive_v2),
                &relaunch_claimed,
                &spawned_pid,
                spawn_macos_quit_handoff_watcher,
            )
            .unwrap()
        );
        cancel_macos_quit_handoff_core(Some(&updates), parent_pid, &relaunch_claimed);
        let _ = parent.kill();
        let _ = parent.wait();
        std::thread::sleep(Duration::from_millis(900));
        assert!(
            fs::read_to_string(bundle.join("Contents/Info.plist"))
                .unwrap()
                .contains("0.1.1"),
            "canceled quit handoff must not overwrite bundle after parent exits"
        );
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn macos_schedule_quit_handoff_ignored_after_relaunch_claimed() {
        let root = temp_dir("mac-quit-monotonic");
        let bundle = root.join("Cairn.app");
        let updates = root.join("updates");
        fs::create_dir_all(&updates).unwrap();
        fs::create_dir_all(bundle.join("Contents/MacOS")).unwrap();
        let relaunch_claimed = AtomicBool::new(false);
        let spawned_pid = AtomicU32::new(0);
        cancel_macos_quit_handoff_core(Some(&updates), 4242, &relaunch_claimed);
        let called = AtomicBool::new(false);
        let scheduled = schedule_macos_quit_handoff_core(
            &bundle,
            &updates,
            4242,
            None,
            &relaunch_claimed,
            &spawned_pid,
            |_, _, _| {
                called.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .unwrap();
        assert!(!scheduled, "relaunch claim must monotonically reject late quit handoff");
        assert!(!called.load(Ordering::SeqCst));
        let _ = retry_on_windows_lock(|| fs::remove_dir_all(&root));
    }

    #[test]
    fn macos_quit_handoff_script_never_invokes_open_relaunch() {
        let script = build_macos_quit_handoff_script(
            9999,
            Path::new("/Applications/My Cairn.app"),
            Path::new("/tmp/updates/macos-quit-handoff-9999.intent"),
        );
        assert!(script.contains("'/Applications/My Cairn.app'"));
        assert!(script.contains("kill -0 9999"));
        assert!(!script.contains("/usr/bin/open"), "quit handoff must not relaunch the app");
    }

    #[test]
    fn mark_boot_healthy_core_retires_stale_generations_preserving_current_last_good_and_leased() {
        let root = temp_dir("boot-commit-gc");
        let updates = root.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let archive = updates.join("download-0.1.3.zip");
        make_zip_archive(&archive, "v3");

        let g0 = "0.1.0-000000000000";
        let g1 = "0.1.1-111111111111";
        let g2 = "0.1.2-222222222222";
        let g3 = "0.1.3-333333333333";
        for g in [g0, g1, g2, g3] {
            fs::create_dir_all(root.join("versions").join(g)).unwrap();
            fs::write(root.join("versions").join(g).join("Cairn.exe"), g).unwrap();
        }
        fs::create_dir_all(root.join("state").join("leases")).unwrap();
        fs::write(
            root.join("state").join("leases").join("active.json"),
            format!("{{\"generation\":\"{g1}\"}}"),
        )
        .unwrap();
        write_pointer_atomic(
            &root,
            &CurrentPointer {
                generation: g3.to_string(),
                previous: Some(g2.to_string()),
                switched_at_unix_ms: 100,
            },
        )
        .unwrap();
        write_pending_boot_file(
            &root,
            &PendingBoot {
                candidate: g3.to_string(),
                rollback_to: g2.to_string(),
                started_at_unix_ms: 100,
            },
            &archive,
            20_000,
        )
        .unwrap();

        let committed = mark_boot_healthy_core(&root, Some(g3), 200).unwrap();
        assert!(committed);
        assert!(!root.join("versions").join(g0).exists());
        assert!(root.join("versions").join(g1).exists());
        assert!(root.join("versions").join(g2).exists());
        assert!(root.join("versions").join(g3).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn macos_post_boot_healthy_commit_clears_pending_and_removes_rollback_backup() {
        let root = temp_dir("macos-boot-healthy");
        let bundle = root.join("Cairn.app");
        let state_root = root.join("data");
        let archive = root.join("download-0.2.0.tar.gz");
        make_fake_macos_app_bundle(&bundle, "0.1.0");
        make_macos_bundle_tar_gz(&archive, "0.2.0");

        let backup = install_macos_app_bundle_with_rollback_backup(&bundle, &archive)
            .unwrap()
            .expect("rollback backup preserved");
        assert!(backup.is_dir());
        assert_eq!(parse_bundle_short_version(&bundle).as_deref(), Some("0.2.0"));

        write_macos_pending_boot(
            &state_root,
            "0.2.0",
            "0.1.0",
            &archive,
            &bundle,
            &backup,
            20_000,
            1000,
        )
        .unwrap();

        let committed = mark_macos_boot_healthy_core(&state_root, &bundle, 2000).unwrap();
        assert!(committed);
        assert!(!state_root.join("state").join("pending-boot.json").exists());
        assert!(!backup.exists());
        let res = read_update_result(&state_root).unwrap().unwrap();
        assert_eq!(res.outcome, UpdateOutcome::Ok);
        assert_eq!(res.generation, "0.2.0");
        let _ = fs::remove_dir_all(&root);
    }

    /// The new version starts while the supervisor of the version that installed it watches
    /// `pending-boot.json` in `started_from`.
    #[cfg(unix)]
    fn macos_start_after_update(tag: &str, started_from: impl Fn(&Path, &Path) -> PathBuf) {
        let root = temp_dir(tag);
        let bundle = root.join("Cairn.app");
        let data = root.join("data");
        let archive = root.join("download-0.2.0.tar.gz");
        make_fake_macos_app_bundle(&bundle, "0.1.0");
        make_macos_bundle_tar_gz(&archive, "0.2.0");
        let backup = install_macos_app_bundle_with_rollback_backup(&bundle, &archive)
            .unwrap()
            .expect("rollback backup preserved");
        let install_root = bundle.join("Contents").join("MacOS");
        let watched = started_from(&install_root, &data);
        write_macos_pending_boot(
            &watched, "0.2.0", "0.1.0", &archive, &bundle, &backup, 20_000, 1000,
        )
        .unwrap();

        let exe = install_root.join("Cairn");
        assert!(
            mark_boot_healthy_for_exe(&install_root, &exe, Some(&data), 2000).unwrap(),
            "the new version must report its healthy start where the old one looks"
        );

        assert!(!watched.join("state").join("pending-boot.json").exists());
        assert!(!install_root.join("state").exists(), "nothing stays in the released app");
        let result = read_update_result(&data).unwrap().unwrap();
        assert_eq!(result.outcome, UpdateOutcome::Ok);
        assert_eq!(result.generation, "0.2.0");
        assert!(!mark_boot_healthy_for_exe(&install_root, &exe, Some(&data), 3000).unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn macos_update_from_a_version_that_keeps_its_state_in_the_bundle_stays() {
        macos_start_after_update("macos-from-bundle", |install_root, _| install_root.to_path_buf());
    }

    #[cfg(unix)]
    #[test]
    fn macos_update_from_a_version_that_keeps_its_state_in_the_data_folder_stays() {
        macos_start_after_update("macos-from-data", |_, data| data.to_path_buf());
    }

    #[cfg(unix)]
    #[test]
    fn macos_post_boot_rollback_restores_n_minus_1_and_retains_archive() {
        let root = temp_dir("macos-boot-rollback");
        let bundle = root.join("Cairn.app");
        let state_root = root.join("data");
        let archive = root.join("download-0.2.0.tar.gz");
        make_fake_macos_app_bundle(&bundle, "0.1.0");
        make_macos_bundle_tar_gz(&archive, "0.2.0");

        let backup = install_macos_app_bundle_with_rollback_backup(&bundle, &archive)
            .unwrap()
            .expect("rollback backup preserved");
        write_macos_pending_boot(
            &state_root,
            "0.2.0",
            "0.1.0",
            &archive,
            &bundle,
            &backup,
            20_000,
            1000,
        )
        .unwrap();

        let rolled_back = rollback_macos_bundle_boot(
            &state_root,
            &bundle,
            "macos-candidate-exited-before-healthy",
            2500,
        )
        .unwrap();
        assert!(rolled_back);
        assert_eq!(parse_bundle_short_version(&bundle).as_deref(), Some("0.1.0"));
        assert!(!backup.exists());
        assert!(!state_root.join("state").join("pending-boot.json").exists());
        assert!(archive.is_file());
        let res = read_update_result(&state_root).unwrap().unwrap();
        assert_eq!(res.outcome, UpdateOutcome::RolledBack);
        assert_eq!(res.generation, "0.2.0");
        assert_eq!(res.archive_path, archive);
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn macos_supervised_relaunch_script_rolls_back_to_n_minus_1_on_candidate_crash() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let root = temp_dir("macos-watchdog-crash");
        let bundle = root.join("Cairn.app");
        let state_root = root.join("data");
        let archive = root.join("download-0.2.0.tar.gz");
        make_fake_macos_app_bundle(&bundle, "0.1.0");
        make_macos_bundle_tar_gz(&archive, "0.2.0");

        let backup = install_macos_app_bundle_with_rollback_backup(&bundle, &archive)
            .unwrap()
            .expect("rollback backup preserved");
        write_macos_pending_boot(
            &state_root,
            "0.2.0",
            "0.1.0",
            &archive,
            &bundle,
            &backup,
            1_000,
            1000,
        )
        .unwrap();

        let open_log = root.join("open.log");
        let fake_open = root.join("fake-open.sh");
        fs::write(
            &fake_open,
            format!("#!/bin/sh\necho \"$1\" >> \'{}\'\nexit 0\n", open_log.display()),
        )
        .unwrap();
        fs::set_permissions(&fake_open, fs::Permissions::from_mode(0o755)).unwrap();

        let script = build_macos_supervised_relaunch_script(
            999_999,
            &bundle,
            &state_root,
            &backup,
            "0.2.0",
            &archive,
            1_000,
            &fake_open.to_string_lossy(),
        );
        let status = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .status()
            .unwrap();
        assert!(status.success());
        assert!(wait_until(Duration::from_secs(2), || {
            parse_bundle_short_version(&bundle).as_deref() == Some("0.1.0")
        }));
        assert!(!state_root.join("state").join("pending-boot.json").exists());
        let res = read_update_result(&state_root).unwrap().unwrap();
        assert_eq!(res.outcome, UpdateOutcome::RolledBack);
        assert_eq!(res.generation, "0.2.0");
        let launches = fs::read_to_string(&open_log).unwrap();
        assert!(launches.lines().count() >= 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn stage_and_activate_protects_candidate_from_concurrent_post_commit_gc() {
        let root = std::env::temp_dir().join(format!(
            "cairn-vu-stage-gc-race-{}-{}",
            std::process::id(),
            next_scratch_seq()
        ));
        let _ = fs::remove_dir_all(&root);
        let g1 = "0.1.1-111111111111";
        let g2 = "0.1.2-222222222222";
        for g in [g1, g2] {
            fs::create_dir_all(root.join("versions").join(g)).unwrap();
            fs::write(root.join("versions").join(g).join("Cairn.exe"), g).unwrap();
        }
        write_pointer_atomic(
            &root,
            &CurrentPointer {
                generation: g2.to_string(),
                previous: Some(g1.to_string()),
                switched_at_unix_ms: 100,
            },
        )
        .unwrap();

        let updates = root.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let archive = updates.join("download-0.1.3.zip");
        make_zip_archive(&archive, "v3-candidate");

        let mut retired_during_stage = Vec::new();
        let (ptr, _) = stage_and_activate_core_with_hook(
            &root,
            "0.1.3",
            &archive.to_string_lossy(),
            None,
            20_000,
            |install_root| {
                let leased = read_leased_generations(install_root);
                retired_during_stage =
                    retire_stale_generations(install_root, g2, g1, &leased, 500).unwrap();
            },
        )
        .expect("staging must survive concurrent post-commit GC");

        assert!(retired_during_stage.is_empty());
        assert!(ptr.generation.starts_with("0.1.3-"));
        assert_eq!(ptr.previous.as_deref(), Some(g2));
        assert!(root.join("versions").join(&ptr.generation).is_dir());
        assert!(read_leased_generations(&root).contains(&ptr.generation));
        let leases_dir = root.join("state").join("leases");
        let remaining_leases = fs::read_dir(&leases_dir)
            .map(|rd| rd.flatten().count())
            .unwrap_or(0);
        assert_eq!(remaining_leases, 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn restage_while_pending_boot_protects_new_candidate_from_concurrent_gc() {
        let root = std::env::temp_dir().join(format!(
            "cairn-vu-restage-gc-race-{}-{}",
            std::process::id(),
            next_scratch_seq()
        ));
        let _ = fs::remove_dir_all(&root);
        let g1 = "0.1.1-111111111111";
        let g2 = "0.1.2-222222222222";
        for g in [g1, g2] {
            fs::create_dir_all(root.join("versions").join(g)).unwrap();
            fs::write(root.join("versions").join(g).join("Cairn.exe"), g).unwrap();
        }
        write_pointer_atomic(
            &root,
            &CurrentPointer {
                generation: g2.to_string(),
                previous: Some(g1.to_string()),
                switched_at_unix_ms: 100,
            },
        )
        .unwrap();
        let updates = root.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let archive2 = updates.join("download-0.1.2.zip");
        make_zip_archive(&archive2, "v2-pending");
        write_pending_boot_file(
            &root,
            &PendingBoot {
                candidate: g2.to_string(),
                rollback_to: g1.to_string(),
                started_at_unix_ms: 100,
            },
            &archive2,
            20_000,
        )
        .unwrap();

        let archive3 = updates.join("download-0.1.3.zip");
        make_zip_archive(&archive3, "v3-restaged");

        let mut retired_during_restage = Vec::new();
        let (ptr, _) = stage_and_activate_core_with_hook(
            &root,
            "0.1.3",
            &archive3.to_string_lossy(),
            None,
            20_000,
            |install_root| {
                let leased = read_leased_generations(install_root);
                retired_during_restage =
                    retire_stale_generations(install_root, g2, g1, &leased, 500).unwrap();
            },
        )
        .expect("restage must survive concurrent post-commit GC");

        assert!(retired_during_restage.is_empty());
        assert!(ptr.generation.starts_with("0.1.3-"));
        assert_eq!(ptr.previous.as_deref(), Some(g1));
        assert!(root.join("versions").join(&ptr.generation).is_dir());
        let (pending, _, _) = read_pending_boot_entry(&root).unwrap().unwrap();
        assert_eq!(pending.candidate, ptr.generation);
        assert_eq!(pending.rollback_to, g1);
        let _ = fs::remove_dir_all(&root);
    }
}
