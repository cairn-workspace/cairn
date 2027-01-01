//! Tiny stable outer launcher and A/B boot supervisor for versioned Windows installs (#7934 C2/C3).
//!
//! Built directly with `rustc` (no Cargo crate dependencies) and embedded into `cairn-native`
//! for flat-to-versioned handoff. Never modified in place once installed at `<install>/Cairn.exe`.
//! - Normal mode: reads `<install>/state/current.json`, spawns `versions/<generation>/Cairn.exe` and
//!   supervises it until exit. Owns an off-screen top-level window so `CloseMainWindow` and
//!   `taskkill` (without `/F`) deliver `WM_CLOSE`, which is forwarded to inner windows.
//! - Boot health (`state/pending-boot.json` present): if candidate exits before the bridge
//!   clears `pending-boot.json` (commit) or exceeds `timeoutMs`, outer atomically restores
//!   `current.json` to `rollbackTo`, records `update-result.json` (`rolled-back`) and launches
//!   the rollback generation immediately.
//! - Handoff mode (`--handoff ...`): spawned from `<install>/state/` after flat staging; waits
//!   for old flat process exit, promotes outer `<install>/Cairn.exe`, retires old flat payload
//!   best-effort (keeping Inno `unins*` at root) and optionally starts the outer launcher.

#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
use std::sync::atomic::AtomicU32;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::{io, path::Path};

use std::fs;
use std::path::PathBuf;

#[cfg_attr(not(windows), allow(dead_code))]
static NEXT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[cfg_attr(not(windows), allow(dead_code))]
fn next_tmp_seq() -> u64 {
    NEXT_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
}

#[cfg_attr(not(windows), allow(dead_code))]
const LAYOUT_DIRS: [&str; 4] = ["versions", "state", "retired", "launcher"];

#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_handoff_root_key(install_root: &Path) -> String {
    let raw = install_root.to_string_lossy();
    let trimmed = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(&raw);
    let unified = trimmed.replace('/', "\\");
    let without_trailing = unified.trim_end_matches('\\');
    if without_trailing.is_empty() {
        return "\\".to_string();
    }
    if without_trailing.len() == 2 && without_trailing.as_bytes()[1] == b':' {
        return format!("{}\\", without_trailing.to_ascii_lowercase());
    }
    without_trailing.to_ascii_lowercase()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn handoff_mutex_name(install_root: &Path) -> String {
    let key = normalize_handoff_root_key(install_root);
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in key.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("Local\\CairnHandoff-{hash:016x}")
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_transient_lock_err(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::PermissionDenied
        || matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn retry_transient_lock_with<T, F>(
    should_retry: bool,
    attempts: usize,
    sleep_ms: u64,
    mut op: F,
) -> io::Result<T>
where
    F: FnMut() -> io::Result<T>,
{
    let total = attempts.max(1);
    for attempt in 0..total {
        match op() {
            Ok(val) => return Ok(val),
            Err(err) if should_retry && is_transient_lock_err(&err) && attempt + 1 < total => {
                if sleep_ms > 0 {
                    let delay = (((attempt as u64) + 1) * sleep_ms).min(250);
                    std::thread::sleep(std::time::Duration::from_millis(delay));
                }
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_text_with_retry(path: &Path) -> io::Result<String> {
    retry_transient_lock_with(cfg!(windows), 12, 50, || fs::read_to_string(path))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn remove_file_with_retry(path: &Path) -> io::Result<()> {
    retry_transient_lock_with(cfg!(windows), 12, 50, || match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
fn promote_outer_binary_atomic_with<C, R>(
    source: &Path,
    target: &Path,
    mut copy_fn: C,
    mut rename_fn: R,
) -> io::Result<()>
where
    C: FnMut(&Path, &Path) -> io::Result<u64>,
    R: FnMut(&Path, &Path) -> io::Result<()>,
{
    let parent = target
        .parent()
        .ok_or_else(|| invalid_data("target outer binary has no parent directory"))?;
    fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(".Cairn.exe.promote-{}-{}", std::process::id(), next_tmp_seq()));
    let _ = remove_file_with_retry(&tmp);
    if let Err(err) = copy_fn(source, &tmp) {
        let _ = remove_file_with_retry(&tmp);
        return Err(err);
    }
    let res = rename_fn(&tmp, target);
    if res.is_err() {
        let _ = remove_file_with_retry(&tmp);
    }
    res
}

#[cfg_attr(not(windows), allow(dead_code))]
fn promote_outer_binary_atomic(source: &Path, target: &Path) -> io::Result<()> {
    promote_outer_binary_atomic_with(
        source,
        target,
        |src, dst| retry_transient_lock_with(cfg!(windows), 12, 50, || fs::copy(src, dst)),
        |src, dst| retry_transient_lock_with(cfg!(windows), 24, 250, || fs::rename(src, dst)),
    )
}

#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_launch_intent(file_text: Option<&str>, fallback: bool) -> bool {
    match file_text {
        Some(t) => t.trim() == "1",
        None => fallback,
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn consume_handoff_launch_intent_with<R, D>(
    intent_path: &Path,
    fallback: bool,
    mut read_fn: R,
    mut remove_fn: D,
) -> bool
where
    R: FnMut(&Path) -> io::Result<String>,
    D: FnMut(&Path) -> io::Result<()>,
{
    let text = read_fn(intent_path).ok();
    let _ = remove_fn(intent_path);
    resolve_launch_intent(text.as_deref(), fallback)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn consume_handoff_launch_intent(install_root: &Path, fallback: bool) -> bool {
    let intent_path = install_root.join("state").join("handoff-launch");
    consume_handoff_launch_intent_with(
        &intent_path,
        fallback,
        read_text_with_retry,
        remove_file_with_retry,
    )
}

#[cfg_attr(not(windows), allow(dead_code))]
fn boot_watch_timed_out(launched_at_unix_ms: u64, now_ms: u64, timeout_ms: u64) -> bool {
    now_ms.saturating_sub(launched_at_unix_ms) > timeout_ms
}

#[cfg_attr(not(windows), allow(dead_code))]
fn invalid_data(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

#[cfg_attr(not(windows), allow(dead_code))]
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

/// Extract a top-level JSON string field, unescaping standard JSON escapes (`\\`, `\"`,
/// `\/`, `\n`, `\r`, `\t`). Rejects malformed JSON string values.
#[cfg_attr(not(windows), allow(dead_code))]
fn extract_json_string(text: &str, field: &str) -> Option<String> {
    let needle = format!("\"{field}\"");
    let pos = text.find(&needle)?;
    let after_key = text[pos + needle.len()..].trim_start();
    let after_colon = after_key.strip_prefix(':')?.trim_start();
    let mut chars = after_colon.chars();
    if chars.next()? != '"' {
        return None;
    }
    let mut out = String::new();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                '/' => out.push('/'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                _ => return None,
            },
            c if (c as u32) < 0x20 => return None,
            c => out.push(c),
        }
    }
    None
}

#[cfg_attr(not(windows), allow(dead_code))]
fn extract_json_u64(text: &str, field: &str) -> Option<u64> {
    let needle = format!("\"{field}\"");
    let pos = text.find(&needle)?;
    let after_key = text[pos + needle.len()..].trim_start();
    let after_colon = after_key.strip_prefix(':')?.trim_start();
    let digits: String = after_colon
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn escape_json_str(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_generation_from_pointer_json(text: &str) -> io::Result<String> {
    let generation = extract_json_string(text, "generation")
        .ok_or_else(|| invalid_data("missing generation"))?;
    if !is_valid_generation_id(&generation) {
        return Err(invalid_data("unsafe generation id"));
    }
    Ok(generation)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn format_pointer_json(generation: &str, previous: Option<&str>, switched_ms: u64) -> String {
    let prev = match previous {
        Some(p) => format!("\"{p}\""),
        None => "null".to_string(),
    };
    format!(
        "{{\"generation\":\"{generation}\",\"previous\":{prev},\"switchedAtUnixMs\":{switched_ms}}}"
    )
}

#[cfg_attr(not(windows), allow(dead_code))]
fn format_rollback_result_json(
    generation: &str,
    reason: &str,
    archive_path: &str,
    recorded_ms: u64,
) -> String {
    format!(
        "{{\"outcome\":\"rolled-back\",\"generation\":\"{generation}\",\"phase\":\"boot-health\",\"reason\":\"{}\",\"osErrorCode\":null,\"archivePath\":\"{}\",\"recordedAtUnixMs\":{recorded_ms}}}",
        escape_json_str(reason),
        escape_json_str(archive_path),
    )
}

#[cfg_attr(not(windows), allow(dead_code))]
fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn install_root_from_exe(exe: &Path) -> Option<PathBuf> {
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

#[cfg_attr(not(windows), allow(dead_code))]
fn is_inno_uninstaller_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("unins") else {
        return false;
    };
    let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
    digits >= 1 && matches!(&rest[digits..], ".exe" | ".dat" | ".msg")
}

/// Best-effort move of old flat payload directories/files into `retired/` (never fails on locks).
#[cfg_attr(not(windows), allow(dead_code))]
fn retire_old_flat_local(install_root: &Path) -> usize {
    let mut moved = 0;
    if let Ok(entries) = fs::read_dir(install_root) {
        let retired_parent = install_root.join("retired");
        let batch = retired_parent.join(format!("flat-{}", now_unix_ms()));
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name == "Cairn.exe"
                || LAYOUT_DIRS.contains(&name.as_str())
                || is_inno_uninstaller_file(&name)
            {
                continue;
            }
            let _ = fs::create_dir_all(&batch);
            if std::fs::rename(entry.path(), batch.join(&name)).is_ok() {
                moved += 1;
            }
        }
    }
    moved
}

#[allow(dead_code)]
fn write_launcher_manifest(install_root: &Path) -> io::Result<()> {
    let generation = read_text_with_retry(&install_root.join("state").join("current.json"))
        .ok()
        .and_then(|text| read_generation_from_pointer_json(&text).ok())
        .unwrap_or_else(|| "handoff".to_string());
    let json = format!(
        "{{\"generation\":\"{}\"}}",
        escape_json_str(&generation)
    );
    atomic_write_text(&install_root.join("launcher").join("manifest.json"), &json)
}

#[allow(dead_code)]
fn finalize_handoff_promotion(install_root: &Path, launch_after: bool) -> io::Result<bool> {
    write_launcher_manifest(install_root)?;
    retire_old_flat_local(install_root);
    Ok(consume_handoff_launch_intent(install_root, launch_after))
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct HandoffArgs {
    install_root: PathBuf,
    parent_pid: u32,
    launch: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_handoff_args(args: &[String]) -> Option<HandoffArgs> {
    if args.first().map(String::as_str) != Some("--handoff") {
        return None;
    }
    let mut root = None;
    let mut pid = None;
    let mut launch = false;
    let mut i = 1;
    while i + 1 < args.len() {
        let flag = args[i].as_str();
        let val = args[i + 1].as_str();
        match flag {
            "--install-root" => root = Some(PathBuf::from(val)),
            "--parent-pid" => pid = val.parse::<u32>().ok(),
            "--launch" => launch = val == "1",
            _ => return None,
        }
        i += 2;
    }
    Some(HandoffArgs {
        install_root: root?,
        parent_pid: pid?,
        launch,
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
fn atomic_write_text(path: &Path, content: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("state.json");
    let tmp = path.with_file_name(format!(".{file_name}.tmp-{}-{}", std::process::id(), next_tmp_seq()));
    let write_res = (|| -> io::Result<()> {
        let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = remove_file_with_retry(&tmp);
        return Err(err);
    }
    let res = retry_transient_lock_with(cfg!(windows), 12, 50, || fs::rename(&tmp, path));
    if res.is_err() {
        let _ = remove_file_with_retry(&tmp);
    }
    res
}

#[cfg_attr(not(windows), allow(dead_code))]
struct BootWatch {
    candidate: String,
    rollback_to: String,
    timeout_ms: u64,
    archive_path: String,
    started_at_unix_ms: u64,
}

#[cfg_attr(not(windows), allow(dead_code))]
fn load_boot_watch_with<R>(
    root: &Path,
    current_gen: &str,
    launched_at_unix_ms: u64,
    mut read_fn: R,
) -> Option<BootWatch>
where
    R: FnMut(&Path) -> io::Result<String>,
{
    let text = read_fn(&root.join("state/pending-boot.json")).ok()?;
    let candidate = extract_json_string(&text, "candidate")?;
    let rollback_to = extract_json_string(&text, "rollbackTo")?;
    let timeout_ms = extract_json_u64(&text, "timeoutMs").unwrap_or(20_000);
    if candidate != current_gen
        || !is_valid_generation_id(&candidate)
        || !is_valid_generation_id(&rollback_to)
    {
        return None;
    }
    let archive_path = extract_json_string(&text, "archivePath")
        .unwrap_or_else(|| root.join("state").to_string_lossy().into_owned());
    Some(BootWatch {
        candidate,
        rollback_to,
        timeout_ms,
        archive_path,
        started_at_unix_ms: launched_at_unix_ms,
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
fn load_boot_watch(root: &Path, current_gen: &str, launched_at_unix_ms: u64) -> Option<BootWatch> {
    load_boot_watch_with(root, current_gen, launched_at_unix_ms, read_text_with_retry)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn boot_watch_still_active_with<R>(root: &Path, candidate: &str, mut read_fn: R) -> bool
where
    R: FnMut(&Path) -> io::Result<String>,
{
    match read_fn(&root.join("state").join("pending-boot.json")) {
        Ok(text) => extract_json_string(&text, "candidate").as_deref() == Some(candidate),
        Err(err) if err.kind() == io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn boot_watch_still_active(root: &Path, candidate: &str) -> bool {
    boot_watch_still_active_with(root, candidate, read_text_with_retry)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_pointer_generations(install_root: &Path) -> Option<(String, Option<String>)> {
    let text = read_text_with_retry(&install_root.join("state").join("current.json")).ok()?;
    let current = read_generation_from_pointer_json(&text).ok()?;
    let previous = extract_json_string(&text, "previous").filter(|g| is_valid_generation_id(g));
    Some((current, previous))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_lease_generation_with<F>(
    path: &Path,
    should_retry: bool,
    mut read_fn: F,
) -> Option<String>
where
    F: FnMut() -> io::Result<String>,
{
    if let Ok(text) = retry_transient_lock_with(should_retry, 8, 25, || read_fn()) {
        if let Some(g) = extract_json_string(&text, "generation") {
            if is_valid_generation_id(&g) {
                return Some(g);
            }
        }
    }
    path.file_stem()
        .and_then(|s| s.to_str())
        .filter(|stem| is_valid_generation_id(stem))
        .map(ToString::to_string)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_leased_generations(install_root: &Path) -> Vec<String> {
    let mut leased = Vec::new();
    let leases_dir = install_root.join("state").join("leases");
    if let Ok(entries) = fs::read_dir(&leases_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with('.'))
            {
                continue;
            }
            if let Some(g) = read_lease_generation_with(&path, cfg!(windows), || {
                fs::read_to_string(&path)
            }) {
                leased.push(g);
            }
        }
    }
    let pending_path = install_root.join("state").join("pending-boot.json");
    if let Ok(text) = read_text_with_retry(&pending_path) {
        for key in ["candidate", "rollbackTo"] {
            if let Some(g) = extract_json_string(&text, key) {
                if is_valid_generation_id(&g) {
                    leased.push(g);
                }
            }
        }
    }
    leased
}

#[cfg_attr(not(windows), allow(dead_code))]
fn next_retired_target(retired_parent: &Path, name: &str, now_ms: u64) -> PathBuf {
    let mut target = retired_parent.join(format!("{name}.{now_ms}"));
    while target.exists() {
        target = retired_parent.join(format!(
            "{name}.{now_ms}.{}.{}",
            std::process::id(),
            next_tmp_seq()
        ));
    }
    target
}

#[cfg_attr(not(windows), allow(dead_code))]
fn retire_stale_generations_after_commit(
    install_root: &Path,
    running_gen: &str,
    now_ms: u64,
) -> usize {
    let Some((current, previous)) = read_pointer_generations(install_root) else {
        return 0;
    };
    let leased = read_leased_generations(install_root);
    let versions_dir = install_root.join("versions");
    let Ok(entries) = fs::read_dir(&versions_dir) else {
        return 0;
    };
    let retired_parent = install_root.join("retired");
    let mut moved = 0usize;
    for entry in entries.flatten() {
        if !entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !is_valid_generation_id(&name)
            || name == current
            || name == running_gen
            || previous.as_deref() == Some(name.as_str())
            || leased.iter().any(|g| g == &name)
        {
            continue;
        }
        if fs::create_dir_all(&retired_parent).is_err() {
            break;
        }
        let target = next_retired_target(&retired_parent, &name, now_ms);
        if retry_transient_lock_with(cfg!(windows), 6, 40, || fs::rename(entry.path(), &target))
            .is_ok()
        {
            moved += 1;
        }
    }
    moved
}

#[cfg_attr(not(windows), allow(dead_code))]
fn sweep_retired_dir(install_root: &Path) -> usize {
    let retired_dir = install_root.join("retired");
    let Ok(entries) = fs::read_dir(&retired_dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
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

#[cfg_attr(not(windows), allow(dead_code))]
fn trigger_post_commit_gc_async(install_root: &Path, running_gen: &str) {
    let _ = retire_stale_generations_after_commit(install_root, running_gen, now_unix_ms());
    let root_owned = install_root.to_path_buf();
    let _ = std::thread::spawn(move || {
        let _ = sweep_retired_dir(&root_owned);
    });
}

#[cfg_attr(not(windows), allow(dead_code))]
fn rollback_pointer(root: &Path, watch: &BootWatch, reason: &str) -> io::Result<()> {
    let now = now_unix_ms();
    let ptr_json = format_pointer_json(&watch.rollback_to, None, now);
    atomic_write_text(&root.join("state/current.json"), &ptr_json)?;
    let result_json =
        format_rollback_result_json(&watch.candidate, reason, &watch.archive_path, now);
    atomic_write_text(&root.join("state/update-result.json"), &result_json)?;
    let _ = remove_file_with_retry(&root.join("state/pending-boot.json"));
    Ok(())
}

#[cfg_attr(not(windows), allow(dead_code))]
fn rollback_pointer_if_active_with<R>(
    root: &Path,
    watch: &BootWatch,
    reason: &str,
    read_fn: R,
) -> io::Result<bool>
where
    R: FnMut(&Path) -> io::Result<String>,
{
    if !boot_watch_still_active_with(root, &watch.candidate, read_fn) {
        return Ok(false);
    }
    rollback_pointer(root, watch, reason)?;
    Ok(true)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn rollback_pointer_if_active(root: &Path, watch: &BootWatch, reason: &str) -> io::Result<bool> {
    rollback_pointer_if_active_with(root, watch, reason, read_text_with_retry)
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const WAIT_OBJECT_0: u32 = 0x0000_0000;
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const WAIT_TIMEOUT: u32 = 0x0000_0102;
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const WAIT_INFINITE: u32 = 0xFFFF_FFFF;
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const HANDOFF_RESTART_WAIT_TIMEOUT_MS: u32 = 60_000;

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn handoff_parent_wait_timeout_ms(launch_after: bool) -> u32 {
    if launch_after {
        HANDOFF_RESTART_WAIT_TIMEOUT_MS
    } else {
        WAIT_INFINITE
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn wait_for_parent_exit_with<F>(parent_pid: u32, launch_after: bool, mut wait_fn: F) -> bool
where
    F: FnMut(u32, u32) -> Option<u32>,
{
    if parent_pid == 0 {
        return true;
    }
    let timeout_ms = handoff_parent_wait_timeout_ms(launch_after);
    match wait_fn(parent_pid, timeout_ms) {
        None => true,
        Some(WAIT_OBJECT_0) => true,
        Some(_) => false,
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_launch_generation_or_rollback_with<R>(
    install_root: &Path,
    mut read_fn: R,
) -> io::Result<String>
where
    R: FnMut(&Path) -> io::Result<String>,
{
    let text = read_fn(&install_root.join("state").join("current.json"))?;
    let generation = read_generation_from_pointer_json(&text)?;
    if install_root.join("versions").join(&generation).join("Cairn.exe").is_file() {
        return Ok(generation);
    }
    if let Some(watch) = load_boot_watch_with(install_root, &generation, now_unix_ms(), &mut read_fn) {
        if rollback_pointer_if_active_with(
            install_root,
            &watch,
            "candidate-binary-missing",
            &mut read_fn,
        )? {
            if install_root.join("versions").join(&watch.rollback_to).join("Cairn.exe").is_file() {
                return Ok(watch.rollback_to);
            }
        } else if let Ok(latest_text) = read_fn(&install_root.join("state").join("current.json")) {
            if let Ok(latest_gen) = read_generation_from_pointer_json(&latest_text) {
                if install_root.join("versions").join(&latest_gen).join("Cairn.exe").is_file() {
                    return Ok(latest_gen);
                }
            }
        }
    }
    Err(invalid_data("active generation Cairn.exe is missing"))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_launch_generation_or_rollback(install_root: &Path) -> io::Result<String> {
    resolve_launch_generation_or_rollback_with(install_root, read_text_with_retry)
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
#[cfg(test)]
const WS_EX_APPWINDOW: u32 = 0x0004_0000;

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn outer_window_ex_style() -> u32 {
    WS_EX_TOOLWINDOW
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::{Child, Command};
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
    const SYNCHRONIZE: u32 = 0x0010_0000;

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
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, millis: u32) -> u32;
        fn CreateMutexW(attrs: *mut c_void, initial_owner: i32, name: *const u16) -> *mut c_void;
        fn GetLastError() -> u32;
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
                outer_window_ex_style(),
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

    unsafe fn pump_messages() {
        unsafe {
            let mut msg: Msg = std::mem::zeroed();
            while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                if msg.message != WM_QUIT {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
    }

    fn spawn_inner(root: &Path, generation: &str) -> io::Result<Child> {
        Command::new(root.join("versions").join(generation).join("Cairn.exe"))
            .args(std::env::args_os().skip(1))
            .current_dir(root)
            .spawn()
    }

    pub fn run_supervised(root: PathBuf, initial_gen: String) -> io::Result<i32> {
        unsafe {
            let _hwnd = create_offscreen_message_window();
        }
        let mut current_gen = initial_gen;
        'supervise: loop {
            let mut watch = load_boot_watch(&root, &current_gen, now_unix_ms());
            let mut child = match spawn_inner(&root, &current_gen) {
                Ok(c) => c,
                Err(err) => {
                    if let Some(w) = &watch {
                        if rollback_pointer_if_active(&root, w, "candidate-spawn-failed")? {
                            current_gen = w.rollback_to.clone();
                            continue 'supervise;
                        }
                    }
                    eprintln!("cairn-launcher: cannot spawn generation {current_gen}: {err}");
                    return Err(err);
                }
            };
            CHILD_PID.store(child.id(), Ordering::Relaxed);
            let job = unsafe { create_job_for_child(child.as_raw_handle() as *mut c_void) };
            loop {
                unsafe { pump_messages() };
                if let Some(w) = &watch {
                    if !boot_watch_still_active(&root, &w.candidate) {
                        watch = None;
                        trigger_post_commit_gc_async(&root, &current_gen);
                    }
                }
                match child.try_wait()? {
                    Some(status) => {
                        if let Some(w) = &watch {
                            if !boot_watch_still_active(&root, &w.candidate) {
                                watch = None;
                                trigger_post_commit_gc_async(&root, &current_gen);
                            }
                        }
                        if let Some(w) = &watch {
                            if rollback_pointer_if_active(
                                &root,
                                w,
                                "candidate-exited-before-healthy",
                            )? {
                                if !job.is_null() {
                                    unsafe { CloseHandle(job) };
                                }
                                current_gen = w.rollback_to.clone();
                                continue 'supervise;
                            }
                            trigger_post_commit_gc_async(&root, &current_gen);
                        }
                        if !job.is_null() {
                            unsafe { CloseHandle(job) };
                        }
                        return Ok(status.code().unwrap_or(1));
                    }
                    None => {
                        if let Some(w) = &watch {
                            if boot_watch_timed_out(w.started_at_unix_ms, now_unix_ms(), w.timeout_ms) {
                                if !boot_watch_still_active(&root, &w.candidate) {
                                    watch = None;
                                    trigger_post_commit_gc_async(&root, &current_gen);
                                } else {
                                    let _ = child.kill();
                                    let _ = child.wait();
                                    if rollback_pointer_if_active(&root, w, "boot-health-timeout")? {
                                        if !job.is_null() {
                                            unsafe { CloseHandle(job) };
                                        }
                                        current_gen = w.rollback_to.clone();
                                        continue 'supervise;
                                    }
                                    if !job.is_null() {
                                        unsafe { CloseHandle(job) };
                                    }
                                    return Ok(1);
                                }
                            }
                        }
                        thread::sleep(Duration::from_millis(50));
                    }
                }
            }
        }
    }

    pub fn run_handoff(root: PathBuf, parent_pid: u32, launch_after: bool) -> i32 {
        // Single promoter per install root: concurrent promoters exit immediately so two
        // processes never write <install>/Cairn.exe at the same time.
        let mutex_handle = unsafe {
            let name = wide(&handoff_mutex_name(&root));
            CreateMutexW(null_mut(), 1, name.as_ptr())
        };
        struct HandleGuard(*mut c_void);
        impl Drop for HandleGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe { CloseHandle(self.0) };
                }
            }
        }
        if mutex_handle.is_null() {
            return 5;
        }
        let _mutex_guard = HandleGuard(mutex_handle);
        if unsafe { GetLastError() } == 183 {
            // ERROR_ALREADY_EXISTS: another handoff promoter owns this install root.
            return 0;
        }

        let parent_exited = wait_for_parent_exit_with(parent_pid, launch_after, |pid, timeout_ms| {
            unsafe {
                let h = OpenProcess(SYNCHRONIZE, 0, pid);
                if h.is_null() {
                    return None;
                }
                let res = WaitForSingleObject(h, timeout_ms);
                CloseHandle(h);
                Some(res)
            }
        });
        if !parent_exited {
            return 10;
        }
        let cur = match std::env::current_exe() {
            Ok(p) => p,
            Err(_) => return 6,
        };
        let target_outer = root.join("Cairn.exe");
        if promote_outer_binary_atomic(&cur, &target_outer).is_err() {
            return 7;
        }
        let should_launch = match finalize_handoff_promotion(&root, launch_after) {
            Ok(v) => v,
            Err(_) => return 9,
        };
        if should_launch
            && retry_transient_lock_with(cfg!(windows), 12, 100, || {
                Command::new(&target_outer).current_dir(&root).spawn()
            })
            .is_err()
        {
            return 8;
        }
        0
    }
}

fn main() {
    #[cfg(windows)]
    {
        let argv: Vec<String> = std::env::args().collect();
        if let Some(handoff) = parse_handoff_args(&argv[1..]) {
            std::process::exit(win::run_handoff(
                handoff.install_root,
                handoff.parent_pid,
                handoff.launch,
            ));
        }
        let root = match install_root_from_exe(&std::env::current_exe().unwrap_or_default()) {
            Some(r) => r,
            None => std::process::exit(2),
        };
        let generation = match resolve_launch_generation_or_rollback(&root) {
            Ok(v) => v,
            Err(err) => {
                eprintln!("cairn-launcher: cannot resolve current generation: {err}");
                std::process::exit(3);
            }
        };
        match win::run_supervised(root, generation) {
            Ok(code) => std::process::exit(code),
            Err(err) => {
                eprintln!("cairn-launcher: supervisor failed: {err}");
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
    use std::time::{SystemTime, UNIX_EPOCH};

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
                "  {\n \"previous\": \"0.1.9998-aaaaaaaaaaaa\", \"generation\" : \"0.1.9999-bbbbbbbbbbbb\" }\n"
            )
            .unwrap(),
            "0.1.9999-bbbbbbbbbbbb"
        );
        for bad in [
            r#"{"generation":"../escape","switchedAtUnixMs":1}"#,
            r#"{"generation":"a/b"}"#,
            r#"{"generation":"CON"}"#,
            r#"{"generation":"a..b"}"#,
            r#"{"previous":"x"}"#,
            r#"{"generation":"0.1.1-aaaaaaaa"#,
        ] {
            assert!(
                read_generation_from_pointer_json(bad).is_err(),
                "must reject: {bad}"
            );
        }
    }

    #[test]
    fn generation_id_rules_and_install_root_paths() {
        assert!(is_valid_generation_id("0.1.10023-9f86d081884c"));
        assert!(is_valid_generation_id("LPT9-v2"));
        assert!(!is_valid_generation_id(".staging-x"));
        assert!(!is_valid_generation_id("LPT9.txt"));
        assert_eq!(
            install_root_from_exe(Path::new("/c/Apps/Cairn/versions/0.1.2-abcd1234/Cairn.exe")),
            Some(PathBuf::from("/c/Apps/Cairn"))
        );
        assert_eq!(
            install_root_from_exe(Path::new("/c/Apps/Cairn/Cairn.exe")),
            Some(PathBuf::from("/c/Apps/Cairn"))
        );
    }

    #[test]
    fn formatted_rollback_json_and_pointer_roundtrip_fields() {
        let archive = r"C:\Users\Alice\AppData\Local\Temp\download-abc.zip";
        let json =
            format_rollback_result_json("0.1.2-aaaaaaaaaaaa", "boot-health-timeout", archive, 42);
        assert!(json.contains(r#""outcome":"rolled-back""#));
        assert_eq!(
            extract_json_string(&json, "archivePath").as_deref(),
            Some(archive)
        );
        assert_eq!(
            extract_json_string(&json, "reason").as_deref(),
            Some("boot-health-timeout")
        );
        assert_eq!(extract_json_u64(&json, "recordedAtUnixMs"), Some(42));

        let ptr = format_pointer_json("0.1.3-bbbbbbbbbbbb", Some("0.1.2-aaaaaaaaaaaa"), 99);
        assert_eq!(
            read_generation_from_pointer_json(&ptr).unwrap(),
            "0.1.3-bbbbbbbbbbbb"
        );
        assert_eq!(
            extract_json_string(&ptr, "previous").as_deref(),
            Some("0.1.2-aaaaaaaaaaaa")
        );
    }

    #[test]
    fn handoff_args_parse_and_retire_preserves_inno_files() {
        let args = vec![
            "--handoff".to_string(),
            "--install-root".to_string(),
            r"C:\Apps\Cairn".to_string(),
            "--parent-pid".to_string(),
            "4321".to_string(),
            "--launch".to_string(),
            "1".to_string(),
        ];
        let h = parse_handoff_args(&args).unwrap();
        assert_eq!(h.parent_pid, 4321);
        assert!(h.launch);
        assert!(parse_handoff_args(&["--bad".into(), "x".into()]).is_none());

        let dir = std::env::temp_dir().join(format!(
            "cairn-handoff-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(dir.join("nsh")).unwrap();
        fs::write(dir.join("Cairn.exe"), b"exe").unwrap();
        fs::write(dir.join("nsh/lib.dll"), b"dll").unwrap();
        fs::write(dir.join("unins000.exe"), b"u").unwrap();
        fs::write(dir.join("unins000.dat"), b"u").unwrap();
        fs::write(dir.join("unins000.msg"), b"u").unwrap();
        let moved = retire_old_flat_local(&dir);
        assert_eq!(moved, 1);
        assert!(!dir.join("nsh").exists());
        assert!(dir.join("Cairn.exe").exists());
        assert!(dir.join("unins000.exe").exists());
        assert!(dir.join("unins000.dat").exists());
        assert!(dir.join("unins000.msg").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn handoff_mutex_name_is_per_root_and_launch_intent_reads_latest_file() {
        let a = handoff_mutex_name(Path::new("/install-a"));
        let b = handoff_mutex_name(Path::new("/install-b"));
        assert!(a.starts_with("Local\\CairnHandoff-"));
        assert_ne!(a, b);
        assert_eq!(a, handoff_mutex_name(Path::new("/install-a")));
        assert!(resolve_launch_intent(Some("1\n"), false));
        assert!(!resolve_launch_intent(Some("0"), true));
        assert!(resolve_launch_intent(None, true));
        assert!(!resolve_launch_intent(None, false));

        let dir = std::env::temp_dir().join(format!(
            "cairn-handoff-intent-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(dir.join("state")).unwrap();
        fs::write(dir.join("state/handoff-launch"), "1\n").unwrap();
        assert!(consume_handoff_launch_intent(&dir, false));
        assert!(!dir.join("state/handoff-launch").exists());
        assert!(!consume_handoff_launch_intent(&dir, false));
        assert!(consume_handoff_launch_intent(&dir, true));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_candidate_binary_with_pending_boot_rolls_back_pointer_and_records_result() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-launcher-rb-missing-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let good = "0.1.9998-aaaaaaaaaaaa";
        let cand = "0.1.9999-bbbbbbbbbbbb";
        fs::create_dir_all(dir.join("versions").join(good)).unwrap();
        fs::write(dir.join("versions").join(good).join("Cairn.exe"), b"good-exe").unwrap();
        fs::create_dir_all(dir.join("state")).unwrap();
        fs::write(dir.join("state/current.json"), format_pointer_json(cand, Some(good), 100)).unwrap();
        fs::write(
            dir.join("state/pending-boot.json"),
            format!(r#"{{"candidate":"{cand}","rollbackTo":"{good}","timeoutMs":20000,"archivePath":"C:\\tmp\\update.zip"}}"#),
        ).unwrap();
        assert_eq!(resolve_launch_generation_or_rollback(&dir).unwrap(), good);
        let ptr_text = fs::read_to_string(dir.join("state/current.json")).unwrap();
        assert_eq!(read_generation_from_pointer_json(&ptr_text).unwrap(), good);
        assert!(!dir.join("state/pending-boot.json").exists());
        let res_text = fs::read_to_string(dir.join("state/update-result.json")).unwrap();
        assert_eq!(extract_json_string(&res_text, "outcome").as_deref(), Some("rolled-back"));
        assert_eq!(extract_json_string(&res_text, "reason").as_deref(), Some("candidate-binary-missing"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn boot_watch_timeout_measures_from_candidate_launch_time() {
        assert!(!boot_watch_timed_out(100_000, 105_000, 20_000));
        assert!(!boot_watch_timed_out(100_000, 120_000, 20_000));
        assert!(boot_watch_timed_out(100_000, 120_001, 20_000));
    }

    #[test]
    fn finalize_handoff_promotion_writes_launcher_manifest_and_retires_flat_payload() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-handoff-manifest-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let generation = "0.1.9999-bbbbbbbbbbbb";
        fs::create_dir_all(dir.join("nsh")).unwrap();
        fs::create_dir_all(dir.join("state")).unwrap();
        fs::write(dir.join("Cairn.exe"), b"outer-exe").unwrap();
        fs::write(dir.join("nsh/lib.dll"), b"old-dll").unwrap();
        fs::write(dir.join("unins000.exe"), b"inno").unwrap();
        fs::write(
            dir.join("state/current.json"),
            format_pointer_json(generation, None, 100),
        )
        .unwrap();
        fs::write(dir.join("state/handoff-launch"), "1\n").unwrap();

        let should_launch = finalize_handoff_promotion(&dir, false).unwrap();
        assert!(should_launch);
        assert!(!dir.join("state/handoff-launch").exists());
        assert!(!dir.join("nsh").exists());
        assert!(dir.join("Cairn.exe").is_file());
        assert!(dir.join("unins000.exe").is_file());

        let manifest_path = dir.join("launcher/manifest.json");
        assert!(manifest_path.is_file());
        let manifest_text = fs::read_to_string(&manifest_path).unwrap();
        assert_eq!(
            extract_json_string(&manifest_text, "generation").as_deref(),
            Some(generation)
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn handoff_mutex_name_normalizes_windows_case_slashes_and_verbatim_prefix() {
        let canonical = handoff_mutex_name(Path::new(r"C:\Apps\Cairn"));
        assert_eq!(canonical, handoff_mutex_name(Path::new(r"c:\apps\cairn")));
        assert_eq!(canonical, handoff_mutex_name(Path::new(r"C:\Apps\Cairn\")));
        assert_eq!(canonical, handoff_mutex_name(Path::new("C:/Apps/Cairn/")));
        assert_eq!(canonical, handoff_mutex_name(Path::new(r"\\?\C:\Apps\Cairn")));
        assert_ne!(canonical, handoff_mutex_name(Path::new(r"C:\Apps\Other")));
    }

    #[test]
    fn promote_outer_binary_atomic_replaces_target_without_leaving_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-promote-atomic-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("bootstrap.exe");
        let dst = dir.join("Cairn.exe");
        fs::write(&src, b"NEW_OUTER_LAUNCHER").unwrap();
        fs::write(&dst, b"OLD_FLAT_EXE").unwrap();

        promote_outer_binary_atomic(&src, &dst).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"NEW_OUTER_LAUNCHER");
        let leftovers: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.starts_with(".Cairn.exe.promote-"))
            .collect();
        assert!(leftovers.is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn retry_transient_lock_retries_sharing_violation_and_stops_on_permanent_error() {
        let mut attempts = 0usize;
        let ok = retry_transient_lock_with(true, 4, 0, || {
            attempts += 1;
            if attempts < 3 {
                return Err(io::Error::from_raw_os_error(32));
            }
            Ok(42)
        })
        .unwrap();
        assert_eq!(ok, 42);
        assert_eq!(attempts, 3);

        let mut non_retry_attempts = 0usize;
        let err = retry_transient_lock_with(true, 4, 0, || {
            non_retry_attempts += 1;
            Err::<(), _>(io::Error::new(io::ErrorKind::NotFound, "gone"))
        })
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert_eq!(non_retry_attempts, 1);
    }

    #[test]
    fn consume_handoff_launch_intent_retries_transient_lock_on_read_and_remove() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-intent-retry-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let intent_path = dir.join("state").join("handoff-launch");
        fs::create_dir_all(intent_path.parent().unwrap()).unwrap();
        fs::write(&intent_path, "1").unwrap();

        let mut read_attempts = 0usize;
        let mut remove_attempts = 0usize;
        let launch = consume_handoff_launch_intent_with(
            &intent_path,
            false,
            |p| {
                retry_transient_lock_with(true, 4, 0, || {
                    read_attempts += 1;
                    if read_attempts < 3 {
                        return Err(io::Error::from_raw_os_error(32));
                    }
                    fs::read_to_string(p)
                })
            },
            |p| {
                retry_transient_lock_with(true, 4, 0, || {
                    remove_attempts += 1;
                    if remove_attempts < 2 {
                        return Err(io::Error::from_raw_os_error(32));
                    }
                    fs::remove_file(p)
                })
            },
        );
        assert!(launch);
        assert_eq!(read_attempts, 3);
        assert_eq!(remove_attempts, 2);
        assert!(!intent_path.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn load_boot_watch_and_resolve_generation_retry_transient_windows_locks() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-watch-retry-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let generation = "0.2.0-deadbeef1234";
        let prev = "0.1.0-aaaaaaaaaaaa";
        fs::create_dir_all(dir.join("state")).unwrap();
        fs::create_dir_all(dir.join("versions").join(generation)).unwrap();
        fs::write(dir.join("versions").join(generation).join("Cairn.exe"), b"exe").unwrap();
        fs::write(
            dir.join("state").join("current.json"),
            format_pointer_json(generation, Some(prev), 100),
        )
        .unwrap();
        fs::write(
            dir.join("state").join("pending-boot.json"),
            format!(
                r#"{{"candidate":"{generation}","rollbackTo":"{prev}","timeoutMs":20000,"archivePath":"a.zip"}}"#
            ),
        )
        .unwrap();

        let mut watch_attempts = 0usize;
        let watch = load_boot_watch_with(&dir, generation, 500, |p| {
            retry_transient_lock_with(true, 4, 0, || {
                watch_attempts += 1;
                if watch_attempts < 3 {
                    return Err(io::Error::from_raw_os_error(32));
                }
                fs::read_to_string(p)
            })
        })
        .expect("boot watch must survive transient lock");
        assert_eq!(watch_attempts, 3);
        assert_eq!(watch.candidate, generation);
        assert_eq!(watch.rollback_to, prev);

        let mut ptr_attempts = 0usize;
        let resolved = resolve_launch_generation_or_rollback_with(&dir, |p| {
            retry_transient_lock_with(true, 4, 0, || {
                ptr_attempts += 1;
                if ptr_attempts < 3 {
                    return Err(io::Error::from_raw_os_error(32));
                }
                fs::read_to_string(p)
            })
        })
        .expect("pointer read must survive transient lock");
        assert_eq!(ptr_attempts, 3);
        assert_eq!(resolved, generation);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn boot_watch_still_active_disarms_on_missing_or_superseded_and_fails_closed_on_lock() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-watch-active-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let g1 = "0.2.0-deadbeef1234";
        let g2 = "0.3.0-cafebabe5678";
        let prev = "0.1.0-aaaaaaaaaaaa";
        fs::create_dir_all(dir.join("state")).unwrap();
        let pending_path = dir.join("state").join("pending-boot.json");
        fs::write(
            &pending_path,
            format!(r#"{{"candidate":"{g1}","rollbackTo":"{prev}","timeoutMs":20000,"archivePath":"a.zip"}}"#),
        ).unwrap();

        assert!(boot_watch_still_active(&dir, g1));

        let mut lock_attempts = 0usize;
        assert!(boot_watch_still_active_with(&dir, g1, |p| {
            retry_transient_lock_with(true, 4, 0, || {
                lock_attempts += 1;
                if lock_attempts < 3 {
                    return Err(io::Error::from_raw_os_error(32));
                }
                fs::read_to_string(p)
            })
        }));
        assert_eq!(lock_attempts, 3);

        assert!(boot_watch_still_active_with(&dir, g1, |_| {
            Err(io::Error::from_raw_os_error(32))
        }));

        fs::write(
            &pending_path,
            format!(r#"{{"candidate":"{g2}","rollbackTo":"{prev}","timeoutMs":20000,"archivePath":"b.zip"}}"#),
        ).unwrap();
        assert!(!boot_watch_still_active(&dir, g1));
        assert!(boot_watch_still_active(&dir, g2));

        fs::remove_file(&pending_path).unwrap();
        assert!(!boot_watch_still_active(&dir, g2));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn promote_outer_binary_atomic_retries_transient_copy_and_rename_locks() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-promote-retry-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("bootstrap.exe");
        let dst = dir.join("Cairn.exe");
        fs::write(&src, b"NEW_OUTER_LOCK_RETRY").unwrap();
        fs::write(&dst, b"OLD_OUTER").unwrap();

        let mut copy_attempts = 0usize;
        let mut rename_attempts = 0usize;
        promote_outer_binary_atomic_with(
            &src,
            &dst,
            |s, d| retry_transient_lock_with(true, 4, 0, || {
                copy_attempts += 1;
                if copy_attempts < 3 { return Err(io::Error::from_raw_os_error(32)); }
                fs::copy(s, d)
            }),
            |s, d| retry_transient_lock_with(true, 4, 0, || {
                rename_attempts += 1;
                if rename_attempts < 3 { return Err(io::Error::from_raw_os_error(32)); }
                fs::rename(s, d)
            }),
        ).unwrap();

        assert_eq!(copy_attempts, 3);
        assert_eq!(rename_attempts, 3);
        assert_eq!(fs::read(&dst).unwrap(), b"NEW_OUTER_LOCK_RETRY");
        let leftovers: Vec<String> = fs::read_dir(&dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".Cairn.exe.promote-")).collect();
        assert!(leftovers.is_empty(), "leftover promote temp files: {leftovers:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn atomic_write_text_uses_unique_temp_files_across_concurrent_writers() {
        let dir = std::env::temp_dir().join(format!(
            "cairn-atomic-conc-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("current.json");
        let handles: Vec<_> = (0..6).map(|i| {
            let target = target.clone();
            std::thread::spawn(move || {
                for j in 0..40 {
                    atomic_write_text(&target, &format!("{{\"i\":{i},\"j\":{j}}}")).unwrap();
                }
            })
        }).collect();
        for h in handles { h.join().unwrap(); }
        let final_text = fs::read_to_string(&target).unwrap();
        assert!(final_text.starts_with("{\"i\":") && final_text.ends_with('}'));
        let leftovers: Vec<String> = fs::read_dir(&dir).unwrap().filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp-")).collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn post_commit_gc_preserves_current_previous_running_and_leased_and_sweeps_retired() {
        let root = std::env::temp_dir().join(format!(
            "cairn-launcher-gc-{}-{}",
            std::process::id(),
            next_tmp_seq()
        ));
        let _ = fs::remove_dir_all(&root);
        for g in ["0.1.0-aaaa1111", "0.1.1-bbbb2222", "0.1.2-cccc3333", "0.1.3-dddd4444"] {
            fs::create_dir_all(root.join("versions").join(g)).unwrap();
            fs::write(root.join("versions").join(g).join("Cairn.exe"), g).unwrap();
        }
        fs::create_dir_all(root.join("state").join("leases")).unwrap();
        fs::write(
            root.join("state").join("current.json"),
            "{\"generation\":\"0.1.3-dddd4444\",\"previous\":\"0.1.2-cccc3333\",\"switchedAtUnixMs\":1}",
        )
        .unwrap();
        fs::write(
            root.join("state").join("leases").join("sidecar.json"),
            "{\"generation\":\"0.1.1-bbbb2222\"}",
        )
        .unwrap();

        let moved = retire_stale_generations_after_commit(&root, "0.1.3-dddd4444", 999);
        assert_eq!(moved, 1);
        assert!(!root.join("versions").join("0.1.0-aaaa1111").exists());
        assert!(root.join("versions").join("0.1.1-bbbb2222").exists());
        assert!(root.join("versions").join("0.1.2-cccc3333").exists());
        assert!(root.join("versions").join("0.1.3-dddd4444").exists());

        let swept = sweep_retired_dir(&root);
        assert_eq!(swept, 1);
        assert_eq!(fs::read_dir(root.join("retired")).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_lease_generation_retries_transient_windows_lock_for_non_gen_filename() {
        let lease_path = PathBuf::from("state/leases/sidecar-worker.json");
        let mut attempts = 0usize;
        let leased_gen = read_lease_generation_with(&lease_path, true, || {
            attempts += 1;
            if attempts < 3 {
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "sharing violation"))
            } else {
                Ok("{\"generation\":\"0.1.9-abcd1234\"}".to_string())
            }
        });
        assert_eq!(attempts, 3);
        assert_eq!(leased_gen.as_deref(), Some("0.1.9-abcd1234"));
    }

    #[test]
    fn retire_stale_generations_avoids_existing_retired_target_collision() {
        let root = std::env::temp_dir().join(format!(
            "cairn-launcher-gc-collide-{}-{}",
            std::process::id(),
            next_tmp_seq()
        ));
        let _ = fs::remove_dir_all(&root);
        for g in ["0.1.0-aaaa1111", "0.1.2-cccc3333", "0.1.3-dddd4444"] {
            fs::create_dir_all(root.join("versions").join(g)).unwrap();
            fs::write(root.join("versions").join(g).join("Cairn.exe"), g).unwrap();
        }
        fs::create_dir_all(root.join("state")).unwrap();
        fs::write(
            root.join("state").join("current.json"),
            "{\"generation\":\"0.1.3-dddd4444\",\"previous\":\"0.1.2-cccc3333\",\"switchedAtUnixMs\":1}",
        )
        .unwrap();
        let colliding = root.join("retired").join("0.1.0-aaaa1111.777");
        fs::create_dir_all(&colliding).unwrap();

        let moved = retire_stale_generations_after_commit(&root, "0.1.3-dddd4444", 777);
        assert_eq!(moved, 1);
        assert!(!root.join("versions").join("0.1.0-aaaa1111").exists());
        assert!(colliding.exists());
        assert_eq!(fs::read_dir(root.join("retired")).unwrap().count(), 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn outer_window_ex_style_uses_toolwindow_to_stay_off_taskbar() {
        let ex_style = outer_window_ex_style();
        assert_ne!(ex_style & WS_EX_TOOLWINDOW, 0);
        assert_eq!(ex_style & WS_EX_APPWINDOW, 0);
    }

    #[test]
    fn rollback_pointer_if_active_skips_after_healthy_commit_or_restage() {
        let root = std::env::temp_dir().join(format!(
            "cairn-launcher-rb-guard-{}-{}",
            std::process::id(),
            next_tmp_seq()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("state")).unwrap();
        let watch = BootWatch {
            candidate: "0.1.2-bbbb2222".to_string(),
            rollback_to: "0.1.1-aaaa1111".to_string(),
            timeout_ms: 20_000,
            archive_path: "C:\\updates\\0.1.2.zip".to_string(),
            started_at_unix_ms: 1_000,
        };
        let committed_ptr = format_pointer_json("0.1.2-bbbb2222", Some("0.1.1-aaaa1111"), 2_000);
        let committed_res = r#"{"outcome":"ok","generation":"0.1.2-bbbb2222"}"#;
        fs::write(root.join("state/current.json"), &committed_ptr).unwrap();
        fs::write(root.join("state/update-result.json"), committed_res).unwrap();
        assert!(!rollback_pointer_if_active(&root, &watch, "boot-health-timeout").unwrap());
        assert_eq!(fs::read_to_string(root.join("state/current.json")).unwrap(), committed_ptr);
        assert_eq!(fs::read_to_string(root.join("state/update-result.json")).unwrap(), committed_res);

        let restaged_ptr = format_pointer_json("0.1.3-cccc3333", Some("0.1.1-aaaa1111"), 3_000);
        let restaged_pending = r#"{"candidate":"0.1.3-cccc3333","rollbackTo":"0.1.1-aaaa1111","timeoutMs":20000}"#;
        fs::write(root.join("state/current.json"), &restaged_ptr).unwrap();
        fs::write(root.join("state/pending-boot.json"), restaged_pending).unwrap();
        assert!(!rollback_pointer_if_active(&root, &watch, "boot-health-timeout").unwrap());
        assert_eq!(fs::read_to_string(root.join("state/current.json")).unwrap(), restaged_ptr);
        assert_eq!(fs::read_to_string(root.join("state/pending-boot.json")).unwrap(), restaged_pending);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rollback_pointer_if_active_executes_when_pending_boot_matches_candidate() {
        let root = std::env::temp_dir().join(format!(
            "cairn-launcher-rb-exec-{}-{}",
            std::process::id(),
            next_tmp_seq()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("state")).unwrap();
        let watch = BootWatch {
            candidate: "0.1.2-bbbb2222".to_string(),
            rollback_to: "0.1.1-aaaa1111".to_string(),
            timeout_ms: 20_000,
            archive_path: "C:\\updates\\0.1.2.zip".to_string(),
            started_at_unix_ms: 1_000,
        };
        fs::write(
            root.join("state/current.json"),
            format_pointer_json("0.1.2-bbbb2222", Some("0.1.1-aaaa1111"), 2_000),
        ).unwrap();
        fs::write(
            root.join("state/pending-boot.json"),
            r#"{"candidate":"0.1.2-bbbb2222","rollbackTo":"0.1.1-aaaa1111","timeoutMs":20000}"#,
        ).unwrap();
        let mut reads = 0usize;
        let rolled = rollback_pointer_if_active_with(&root, &watch, "boot-health-timeout", |p| {
            reads += 1;
            fs::read_to_string(p)
        }).unwrap();
        assert!(rolled);
        assert_eq!(reads, 1);
        assert_eq!(
            read_generation_from_pointer_json(&fs::read_to_string(root.join("state/current.json")).unwrap()).unwrap(),
            "0.1.1-aaaa1111"
        );
        assert!(!root.join("state/pending-boot.json").exists());
        let res = fs::read_to_string(root.join("state/update-result.json")).unwrap();
        assert_eq!(extract_json_string(&res, "outcome").as_deref(), Some("rolled-back"));
        assert_eq!(extract_json_string(&res, "reason").as_deref(), Some("boot-health-timeout"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn post_commit_gc_preserves_in_flight_staging_lease_and_ignores_temp_files() {
        let root = std::env::temp_dir().join(format!(
            "cairn-launcher-staging-lease-{}-{}",
            std::process::id(),
            next_tmp_seq()
        ));
        let _ = fs::remove_dir_all(&root);
        for g in ["0.1.0-aaaa1111", "0.1.1-bbbb2222", "0.1.2-cccc3333", "0.1.3-dddd4444"] {
            fs::create_dir_all(root.join("versions").join(g)).unwrap();
            fs::write(root.join("versions").join(g).join("Cairn.exe"), g).unwrap();
        }
        fs::create_dir_all(root.join("state").join("leases")).unwrap();
        fs::write(
            root.join("state").join("current.json"),
            "{\"generation\":\"0.1.2-cccc3333\",\"previous\":\"0.1.1-bbbb2222\",\"switchedAtUnixMs\":1}",
        )
        .unwrap();
        fs::write(
            root.join("state").join("leases").join("staging-1234-1.json"),
            "{\"generation\":\"0.1.3-dddd4444\"}",
        )
        .unwrap();
        fs::write(
            root.join("state").join("leases").join(".staging-1234-2.tmp"),
            "{\"generation\":\"0.1.0-aaaa1111\"}",
        )
        .unwrap();

        let moved = retire_stale_generations_after_commit(&root, "0.1.2-cccc3333", 999);
        assert_eq!(moved, 1);
        assert!(!root.join("versions").join("0.1.0-aaaa1111").exists());
        assert!(root.join("versions").join("0.1.1-bbbb2222").exists());
        assert!(root.join("versions").join("0.1.2-cccc3333").exists());
        assert!(root.join("versions").join("0.1.3-dddd4444").exists());
        let _ = fs::remove_dir_all(&root);
    }
    #[test]
    fn missing_candidate_binary_skips_rollback_and_follows_concurrent_restage() {
        let root = std::env::temp_dir().join(format!(
            "cairn-launcher-missing-restage-{}-{}",
            std::process::id(),
            next_tmp_seq()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("state")).unwrap();
        fs::create_dir_all(root.join("versions/0.1.1-aaaa1111")).unwrap();
        fs::write(root.join("versions/0.1.1-aaaa1111/Cairn.exe"), "OLD").unwrap();
        fs::create_dir_all(root.join("versions/0.1.3-cccc3333")).unwrap();
        fs::write(root.join("versions/0.1.3-cccc3333/Cairn.exe"), "NEW").unwrap();

        let restaged_ptr = format_pointer_json("0.1.3-cccc3333", Some("0.1.1-aaaa1111"), 3_000);
        let restaged_pending =
            r#"{"candidate":"0.1.3-cccc3333","rollbackTo":"0.1.1-aaaa1111","timeoutMs":20000}"#;

        fs::write(
            root.join("state/current.json"),
            format_pointer_json("0.1.2-bbbb2222", Some("0.1.1-aaaa1111"), 2_000),
        )
        .unwrap();
        fs::write(
            root.join("state/pending-boot.json"),
            r#"{"candidate":"0.1.2-bbbb2222","rollbackTo":"0.1.1-aaaa1111","timeoutMs":20000}"#,
        )
        .unwrap();

        let mut pending_reads = 0usize;
        let gen_id = resolve_launch_generation_or_rollback_with(&root, |path| {
            let text = fs::read_to_string(path)?;
            if path.file_name().and_then(|n| n.to_str()) == Some("pending-boot.json") {
                pending_reads += 1;
                if pending_reads == 1 {
                    fs::write(root.join("state/current.json"), &restaged_ptr).unwrap();
                    fs::write(root.join("state/pending-boot.json"), restaged_pending).unwrap();
                }
            }
            Ok(text)
        })
        .unwrap();

        assert_eq!(gen_id, "0.1.3-cccc3333");
        assert_eq!(
            fs::read_to_string(root.join("state/current.json")).unwrap(),
            restaged_ptr
        );
        assert_eq!(
            fs::read_to_string(root.join("state/pending-boot.json")).unwrap(),
            restaged_pending
        );
        let _ = fs::remove_dir_all(&root);
    }
    #[test]
    fn handoff_parent_wait_uses_infinite_for_quit_and_refuses_timeout_for_restart() {
        assert_eq!(handoff_parent_wait_timeout_ms(false), WAIT_INFINITE);
        assert_eq!(handoff_parent_wait_timeout_ms(true), HANDOFF_RESTART_WAIT_TIMEOUT_MS);

        let mut seen = Vec::new();
        assert!(wait_for_parent_exit_with(0, false, |pid, tmo| {
            seen.push((pid, tmo));
            Some(WAIT_TIMEOUT)
        }));
        assert!(seen.is_empty());

        assert!(wait_for_parent_exit_with(4242, false, |pid, tmo| {
            seen.push((pid, tmo));
            Some(WAIT_OBJECT_0)
        }));
        assert_eq!(seen, vec![(4242, WAIT_INFINITE)]);

        assert!(wait_for_parent_exit_with(4242, true, |_, _| None));
        assert!(!wait_for_parent_exit_with(4242, true, |pid, tmo| {
            assert_eq!(pid, 4242);
            assert_eq!(tmo, HANDOFF_RESTART_WAIT_TIMEOUT_MS);
            Some(WAIT_TIMEOUT)
        }));
        assert!(!wait_for_parent_exit_with(4242, false, |_, _| Some(WAIT_INFINITE)));
    }
}
