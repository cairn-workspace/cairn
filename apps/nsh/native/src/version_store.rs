//! Immutable generation store and atomic pointer state machine (#7934 C1).
//!
//! Never overwrite or rename inside a generation a live process may execute from.
//! New payloads publish into a fresh `<install>/versions/<generation>/` directory
//! and become active only when `<install>/state/current.json` is atomically replaced.
//! Boot failures roll the pointer back to its `previous` generation and retain the
//! downloaded archive path in `update-result.json`. There is intentionally no API
//! to mutate an already published generation in place.

use std::{
    collections::BTreeSet,
    fs::{self, OpenOptions},
    io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::Duration,
};

const CURRENT_POINTER_FILE: &str = "current.json";
const MAX_GENERATION_ID_LEN: usize = 120;
const WINDOWS_LOCK_RETRY_ATTEMPTS: usize = 12;
const WINDOWS_LOCK_RETRY_BASE_MS: u64 = 50;
const WINDOWS_LOCK_RETRY_MAX_MS: u64 = 250;

pub(crate) fn is_transient_windows_lock_error(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::PermissionDenied
        || matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

pub(crate) fn retry_on_transient_lock_with<T, F>(
    should_retry: bool,
    attempts: usize,
    base_delay: Duration,
    max_delay: Duration,
    mut op: F,
) -> io::Result<T>
where
    F: FnMut() -> io::Result<T>,
{
    let total = attempts.max(1);
    for attempt in 0..total {
        match op() {
            Ok(value) => return Ok(value),
            Err(err)
                if should_retry
                    && is_transient_windows_lock_error(&err)
                    && attempt + 1 < total =>
            {
                let factor = (attempt as u32).saturating_add(1);
                let delay = base_delay.saturating_mul(factor).min(max_delay);
                if !delay.is_zero() {
                    thread::sleep(delay);
                }
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!()
}

pub(crate) fn retry_on_windows_lock<T, F>(op: F) -> io::Result<T>
where
    F: FnMut() -> io::Result<T>,
{
    retry_on_transient_lock_with(
        crate::platform::current_bridge().uses_windows_lock_retry(),
        WINDOWS_LOCK_RETRY_ATTEMPTS,
        Duration::from_millis(WINDOWS_LOCK_RETRY_BASE_MS),
        Duration::from_millis(WINDOWS_LOCK_RETRY_MAX_MS),
        op,
    )
}

static NEXT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurrentPointer {
    pub generation: String,
    pub previous: Option<String>,
    pub switched_at_unix_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingBoot {
    pub candidate: String,
    pub rollback_to: String,
    pub started_at_unix_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BootSignal {
    Ready,
    ProcessExited,
    ClockNow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateOutcome {
    Checking,
    Downloaded,
    Activated,
    RolledBack,
    Failed,
    Ok,
}

impl UpdateOutcome {
    fn as_str(self) -> &'static str {
        match self {
            Self::Checking => "checking",
            Self::Downloaded => "downloaded",
            Self::Activated => "activated",
            Self::RolledBack => "rolled-back",
            Self::Failed => "failed",
            Self::Ok => "ok",
        }
    }

    fn parse(raw: &str) -> io::Result<Self> {
        match raw {
            "checking" => Ok(Self::Checking),
            "downloaded" => Ok(Self::Downloaded),
            "activated" => Ok(Self::Activated),
            "rolled-back" => Ok(Self::RolledBack),
            "failed" => Ok(Self::Failed),
            "ok" => Ok(Self::Ok),
            _ => Err(invalid_data("unknown update outcome")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateResultRecord {
    pub outcome: UpdateOutcome,
    pub generation: String,
    pub phase: String,
    pub reason: Option<String>,
    pub os_error_code: Option<u32>,
    pub archive_path: PathBuf,
    pub recorded_at_unix_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BootDecision {
    StayPending,
    Commit {
        pointer: CurrentPointer,
        result: UpdateResultRecord,
    },
    Rollback {
        pointer: CurrentPointer,
        result: UpdateResultRecord,
    },
}

fn invalid_input(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}

fn invalid_data(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let bytes = upper.as_bytes();
    bytes.len() == 4
        && (bytes.starts_with(b"COM") || bytes.starts_with(b"LPT"))
        && (b'1'..=b'9').contains(&bytes[3])
}

pub fn is_valid_generation_id(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_GENERATION_ID_LEN {
        return false;
    }
    if id.starts_with('.') || id.starts_with('-') || id.contains("..") {
        return false;
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return false;
    }
    let stem = id.split('.').next().unwrap_or(id);
    !is_windows_reserved_stem(stem)
}

pub fn format_generation_id(version: &str, content_hash: &str) -> io::Result<String> {
    let clean_version = version.trim().trim_start_matches('v');
    if clean_version.is_empty()
        || !clean_version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return Err(invalid_input(
            "version must be alphanumeric semver-like text",
        ));
    }
    let hash: String = content_hash
        .trim()
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if hash.len() < 8 {
        return Err(invalid_input(
            "content_hash must contain at least 8 hex chars",
        ));
    }
    let id = format!("{clean_version}-{}", &hash[..16.min(hash.len())]);
    if !is_valid_generation_id(&id) {
        return Err(invalid_input("formatted generation id is not safe"));
    }
    Ok(id)
}

pub fn generation_dir(install_root: &Path, generation: &str) -> io::Result<PathBuf> {
    if !is_valid_generation_id(generation) {
        return Err(invalid_input("invalid generation id"));
    }
    Ok(install_root.join("versions").join(generation))
}

pub fn staging_dir(install_root: &Path, generation: &str) -> io::Result<PathBuf> {
    if !is_valid_generation_id(generation) {
        return Err(invalid_input("invalid generation id"));
    }
    Ok(install_root
        .join("versions")
        .join(format!(".staging-{generation}")))
}

pub fn publish_staged_generation(install_root: &Path, generation: &str) -> io::Result<PathBuf> {
    let target = generation_dir(install_root, generation)?;
    let staging = staging_dir(install_root, generation)?;
    if target.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "immutable generation already published",
        ));
    }
    let parent = install_root.join("versions");
    fs::create_dir_all(&parent)?;
    retry_on_windows_lock(|| fs::rename(&staging, &target))?;
    Ok(target)
}

pub fn read_pointer(install_root: &Path) -> io::Result<Option<CurrentPointer>> {
    let path = install_root.join("state").join(CURRENT_POINTER_FILE);
    let text = match retry_on_windows_lock(|| fs::read_to_string(&path)) {
        Ok(text) => text,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    parse_pointer(&text).map(Some)
}

fn parse_pointer(text: &str) -> io::Result<CurrentPointer> {
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|_| invalid_data("corrupt current.json"))?;
    let generation = value
        .get("generation")
        .and_then(|v| v.as_str())
        .ok_or_else(|| invalid_data("current.json missing generation"))?;
    if !is_valid_generation_id(generation) {
        return Err(invalid_data("current.json generation is unsafe"));
    }
    let previous = match value.get("previous") {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => {
            let s = v
                .as_str()
                .ok_or_else(|| invalid_data("current.json previous must be string or null"))?;
            if !is_valid_generation_id(s) {
                return Err(invalid_data("current.json previous is unsafe"));
            }
            Some(s.to_string())
        }
    };
    let switched_at_unix_ms = value
        .get("switchedAtUnixMs")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| invalid_data("current.json missing switchedAtUnixMs"))?;
    Ok(CurrentPointer {
        generation: generation.to_string(),
        previous,
        switched_at_unix_ms,
    })
}

pub fn write_pointer_atomic(install_root: &Path, pointer: &CurrentPointer) -> io::Result<()> {
    if !is_valid_generation_id(&pointer.generation)
        || pointer
            .previous
            .as_deref()
            .is_some_and(|p| !is_valid_generation_id(p))
    {
        return Err(invalid_input("refusing to write unsafe current pointer"));
    }
    let state_dir = install_root.join("state");
    fs::create_dir_all(&state_dir)?;
    let seq = NEXT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = state_dir.join(format!(".current.json.tmp-{}-{seq}", std::process::id()));
    let payload = serde_json::json!({
        "generation": pointer.generation,
        "previous": pointer.previous,
        "switchedAtUnixMs": pointer.switched_at_unix_ms,
    })
    .to_string();

    let write_result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        io::Write::write_all(&mut file, payload.as_bytes())?;
        file.sync_all()?;
        drop(file);
        let target = state_dir.join(CURRENT_POINTER_FILE);
        retry_on_windows_lock(|| fs::rename(&tmp_path, &target))
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_result
}

pub fn switch_pointer(
    install_root: &Path,
    candidate: &str,
    now_unix_ms: u64,
) -> io::Result<CurrentPointer> {
    let candidate_dir = generation_dir(install_root, candidate)?;
    if !candidate_dir.is_dir() {
        return Err(invalid_input("candidate generation is not materialized"));
    }
    let current = read_pointer(install_root)?
        .ok_or_else(|| invalid_data("cannot switch pointer before initial current.json exists"))?;
    if current.generation == candidate {
        return Ok(current);
    }
    let next = CurrentPointer {
        generation: candidate.to_string(),
        previous: Some(current.generation),
        switched_at_unix_ms: now_unix_ms,
    };
    write_pointer_atomic(install_root, &next)?;
    Ok(next)
}

pub fn begin_pending_boot(
    pointer: &CurrentPointer,
    fallback_last_good: &str,
    now_unix_ms: u64,
) -> io::Result<PendingBoot> {
    let rollback_to = pointer
        .previous
        .clone()
        .unwrap_or_else(|| fallback_last_good.to_string());
    if !is_valid_generation_id(&rollback_to) || rollback_to == pointer.generation {
        return Err(invalid_input(
            "pending boot requires a distinct valid rollback target",
        ));
    }
    Ok(PendingBoot {
        candidate: pointer.generation.clone(),
        rollback_to,
        started_at_unix_ms: now_unix_ms,
    })
}

pub fn plan_boot_decision(
    pending: &PendingBoot,
    signal: BootSignal,
    now_unix_ms: u64,
    timeout_ms: u64,
    archive_path: &Path,
) -> io::Result<BootDecision> {
    if !is_valid_generation_id(&pending.candidate) || !is_valid_generation_id(&pending.rollback_to)
    {
        return Err(invalid_input("invalid pending boot generation id"));
    }
    if signal == BootSignal::Ready {
        return Ok(BootDecision::Commit {
            pointer: CurrentPointer {
                generation: pending.candidate.clone(),
                previous: Some(pending.rollback_to.clone()),
                switched_at_unix_ms: now_unix_ms,
            },
            result: UpdateResultRecord {
                outcome: UpdateOutcome::Ok,
                generation: pending.candidate.clone(),
                phase: "boot-health".to_string(),
                reason: None,
                os_error_code: None,
                archive_path: archive_path.to_path_buf(),
                recorded_at_unix_ms: now_unix_ms,
            },
        });
    }
    let elapsed = now_unix_ms.saturating_sub(pending.started_at_unix_ms);
    let timed_out = elapsed > timeout_ms;
    if signal == BootSignal::ProcessExited || timed_out {
        let reason = if signal == BootSignal::ProcessExited {
            "candidate-exited-before-healthy"
        } else {
            "boot-health-timeout"
        };
        return Ok(BootDecision::Rollback {
            pointer: CurrentPointer {
                generation: pending.rollback_to.clone(),
                previous: None,
                switched_at_unix_ms: now_unix_ms,
            },
            result: UpdateResultRecord::failed(
                pending.candidate.clone(),
                "boot-health",
                reason,
                None,
                archive_path,
                now_unix_ms,
            ),
        });
    }
    Ok(BootDecision::StayPending)
}

impl UpdateResultRecord {
    pub fn failed(
        generation: String,
        phase: &str,
        reason: &str,
        os_error_code: Option<u32>,
        archive_path: &Path,
        now_unix_ms: u64,
    ) -> Self {
        Self {
            outcome: UpdateOutcome::Failed,
            generation,
            phase: phase.to_string(),
            reason: Some(reason.to_string()),
            os_error_code,
            archive_path: archive_path.to_path_buf(),
            recorded_at_unix_ms: now_unix_ms,
        }
    }

    pub fn to_json_string(&self) -> String {
        serde_json::json!({
            "outcome": self.outcome.as_str(),
            "generation": self.generation,
            "phase": self.phase,
            "reason": self.reason,
            "osErrorCode": self.os_error_code,
            "archivePath": self.archive_path.to_string_lossy(),
            "recordedAtUnixMs": self.recorded_at_unix_ms,
        })
        .to_string()
    }

    pub fn from_json_str(text: &str) -> io::Result<Self> {
        let value: serde_json::Value =
            serde_json::from_str(text).map_err(|_| invalid_data("invalid update result json"))?;
        let outcome = UpdateOutcome::parse(
            value
                .get("outcome")
                .and_then(|v| v.as_str())
                .ok_or_else(|| invalid_data("update result missing outcome"))?,
        )?;
        let generation = value
            .get("generation")
            .and_then(|v| v.as_str())
            .filter(|s| is_valid_generation_id(s))
            .ok_or_else(|| invalid_data("update result invalid generation"))?
            .to_string();
        let phase = value
            .get("phase")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| invalid_data("update result missing phase"))?
            .to_string();
        let archive_path = PathBuf::from(
            value
                .get("archivePath")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid_data("update result must retain archivePath"))?,
        );
        if outcome == UpdateOutcome::Failed || outcome == UpdateOutcome::RolledBack {
            // archivePath non-empty above is already enforced; reason is recorded too.
            if value
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .is_empty()
            {
                return Err(invalid_data("failed update result must record reason"));
            }
        }
        Ok(Self {
            outcome,
            generation,
            phase,
            reason: value
                .get("reason")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            os_error_code: value
                .get("osErrorCode")
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok()),
            archive_path,
            recorded_at_unix_ms: value
                .get("recordedAtUnixMs")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| invalid_data("update result missing timestamp"))?,
        })
    }
}

pub fn should_back_off_auto_retry(
    last_result: Option<&UpdateResultRecord>,
    candidate_generation: &str,
    now_unix_ms: u64,
    cooldown_ms: u64,
) -> bool {
    let Some(last) = last_result else {
        return false;
    };
    if !matches!(
        last.outcome,
        UpdateOutcome::Failed | UpdateOutcome::RolledBack
    ) {
        return false;
    }
    if last.generation != candidate_generation {
        return false;
    }
    now_unix_ms.saturating_sub(last.recorded_at_unix_ms) < cooldown_ms
}

pub fn plan_retirement(
    existing_generations: &[String],
    current: &str,
    last_good: &str,
    leased: &BTreeSet<String>,
) -> Vec<String> {
    let mut out: Vec<String> = existing_generations
        .iter()
        .filter(|g| {
            is_valid_generation_id(g)
                && g.as_str() != current
                && g.as_str() != last_good
                && !leased.contains(g.as_str())
        })
        .cloned()
        .collect();
    out.sort();
    out.dedup();
    out
}

pub fn move_to_retired(
    install_root: &Path,
    generation: &str,
    now_unix_ms: u64,
) -> io::Result<PathBuf> {
    let source = generation_dir(install_root, generation)?;
    let retired_parent = install_root.join("retired");
    fs::create_dir_all(&retired_parent)?;
    let mut target = retired_parent.join(format!("{generation}.{now_unix_ms}"));
    while target.exists() {
        let seq = NEXT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        target = retired_parent.join(format!("{generation}.{now_unix_ms}.{seq}"));
    }
    retry_on_windows_lock(|| fs::rename(&source, &target))?;
    Ok(target)
}

pub fn list_generations(install_root: &Path) -> io::Result<Vec<String>> {
    let versions_dir = install_root.join("versions");
    let entries = match fs::read_dir(&versions_dir) {
        Ok(e) => e,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err),
    };
    let mut gens = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if is_valid_generation_id(&name) {
            gens.push(name);
        }
    }
    gens.sort();
    gens.dedup();
    Ok(gens)
}

fn read_lease_generation_with<F>(
    path: &Path,
    should_retry: bool,
    mut read_fn: F,
) -> Option<String>
where
    F: FnMut() -> io::Result<String>,
{
    if let Ok(text) = retry_on_transient_lock_with(
        should_retry,
        WINDOWS_LOCK_RETRY_ATTEMPTS,
        Duration::from_millis(WINDOWS_LOCK_RETRY_BASE_MS),
        Duration::from_millis(WINDOWS_LOCK_RETRY_MAX_MS),
        || read_fn(),
    ) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(g) = v.get("generation").and_then(|x| x.as_str()) {
                if is_valid_generation_id(g) {
                    return Some(g.to_string());
                }
            }
        }
    }
    path.file_stem()
        .and_then(|s| s.to_str())
        .filter(|stem| is_valid_generation_id(stem))
        .map(ToString::to_string)
}

pub struct GenerationLease {
    path: PathBuf,
}

impl GenerationLease {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for GenerationLease {
    fn drop(&mut self) {
        let _ = retry_on_windows_lock(|| match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        });
    }
}

pub fn acquire_generation_lease(
    install_root: &Path,
    generation: &str,
) -> io::Result<GenerationLease> {
    if !is_valid_generation_id(generation) {
        return Err(invalid_input("invalid generation id for lease"));
    }
    let leases_dir = install_root.join("state").join("leases");
    fs::create_dir_all(&leases_dir)?;
    let seq = NEXT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp_path = leases_dir.join(format!(".staging-{pid}-{seq}.tmp"));
    let lease_path = leases_dir.join(format!("staging-{pid}-{seq}.json"));
    let payload = serde_json::json!({ "generation": generation }).to_string();
    let write_res = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        io::Write::write_all(&mut file, payload.as_bytes())?;
        file.sync_all()?;
        drop(file);
        retry_on_windows_lock(|| fs::rename(&tmp_path, &lease_path))
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res?;
    Ok(GenerationLease { path: lease_path })
}

pub fn read_leased_generations(install_root: &Path) -> BTreeSet<String> {
    let mut leased = BTreeSet::new();
    let should_retry = crate::platform::current_bridge().uses_windows_lock_retry();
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
            if let Some(gen_id) =
                read_lease_generation_with(&path, should_retry, || fs::read_to_string(&path))
            {
                leased.insert(gen_id);
            }
        }
    }
    let pending_path = install_root.join("state").join("pending-boot.json");
    if let Ok(text) = retry_on_windows_lock(|| fs::read_to_string(&pending_path)) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            for key in ["candidate", "rollbackTo"] {
                if let Some(g) = v.get(key).and_then(|x| x.as_str()) {
                    if is_valid_generation_id(g) {
                        leased.insert(g.to_string());
                    }
                }
            }
        }
    }
    leased
}

pub fn retire_stale_generations(
    install_root: &Path,
    current: &str,
    last_good: &str,
    leased: &BTreeSet<String>,
    now_unix_ms: u64,
) -> io::Result<Vec<PathBuf>> {
    let existing = list_generations(install_root)?;
    let to_retire = plan_retirement(&existing, current, last_good, leased);
    let mut moved = Vec::new();
    for gen_id in to_retire {
        match move_to_retired(install_root, &gen_id, now_unix_ms) {
            Ok(dst) => moved.push(dst),
            Err(err)
                if err.kind() == io::ErrorKind::NotFound
                    || err.kind() == io::ErrorKind::PermissionDenied || matches!(err.raw_os_error(), Some(5 | 32 | 33)) => {}
            Err(err) => return Err(err),
        }
    }
    Ok(moved)
}

pub fn sweep_retired(install_root: &Path) -> usize {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("cairn-vstore-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).expect("create temp root");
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

    fn make_published_gen(root: &Path, version: &str, hash: &str, body: &str) -> String {
        let id = format_generation_id(version, hash).expect("format id");
        let staging = staging_dir(root, &id).expect("staging dir");
        fs::create_dir_all(&staging).expect("mkdir staging");
        fs::write(staging.join("payload.txt"), body).expect("write payload");
        publish_staged_generation(root, &id).expect("publish generation");
        id
    }

    #[test]
    fn generation_ids_reject_traversal_and_windows_reserved_names() {
        for bad in [
            "",
            ".hidden",
            ".staging-x",
            "-dash",
            "..",
            "../escape",
            "a/b",
            "a\\b",
            "a:b",
            "a..b",
            "CON",
            "con.txt",
            "COM1",
            "LPT9.txt",
        ] {
            assert!(!is_valid_generation_id(bad), "expected invalid: {bad}");
            assert!(generation_dir(Path::new("/tmp/install"), bad).is_err());
        }
        assert!(is_valid_generation_id("0.1.10023-9f86d081884c"));
        assert!(is_valid_generation_id("LPT9-v2"));
        assert!(is_valid_generation_id("COM10"));
        assert!(generation_dir(Path::new("/tmp/install"), "0.1.10023-9f86d081884c").is_ok());
    }

    #[test]
    fn format_generation_id_is_deterministic_and_strict() {
        let id = format_generation_id("v0.1.10023", "9F86D081884C29D3ABCDEF").unwrap();
        assert_eq!(id, "0.1.10023-9f86d081884c29d3");
        assert!(format_generation_id("bad/version", "9f86d081884c").is_err());
        assert!(format_generation_id("0.1.1", "short").is_err());
    }

    #[test]
    fn atomic_pointer_survives_crash_mid_write_and_rejects_corrupt_target() {
        let tmp = TempRoot::new("atomic");
        let root = tmp.path();
        let g1 = make_published_gen(root, "0.1.1", "aaaaaaaa1111", "one");
        let g2 = make_published_gen(root, "0.1.2", "bbbbbbbb2222", "two");
        let initial = CurrentPointer {
            generation: g1.clone(),
            previous: None,
            switched_at_unix_ms: 100,
        };
        write_pointer_atomic(root, &initial).unwrap();
        assert_eq!(read_pointer(root).unwrap(), Some(initial.clone()));

        // Simulate a crashed writer that never reached rename and left a partial temp file.
        let stray = root
            .join("state")
            .join(format!(".current.json.tmp-{}-99999", std::process::id()));
        fs::write(&stray, "{ \"generation\": \"incomple").unwrap();
        assert_eq!(read_pointer(root).unwrap(), Some(initial));

        let switched = switch_pointer(root, &g2, 200).unwrap();
        assert_eq!(switched.generation, g2);
        assert_eq!(switched.previous.as_deref(), Some(g1.as_str()));
        assert_eq!(read_pointer(root).unwrap(), Some(switched));
        // Another writer's temp files are never deleted by our writes.
        assert!(stray.exists());
        fs::remove_file(&stray).unwrap();

        // Corrupt or traversal target fails closed rather than guessing a path.
        fs::write(
            root.join("state").join("current.json"),
            "{ \"generation\": \"../../outside\", \"switchedAtUnixMs\": 1 }",
        )
        .unwrap();
        let err = read_pointer(root).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn switch_refuses_unmaterialized_candidate_without_touching_pointer() {
        let tmp = TempRoot::new("switch-guard");
        let root = tmp.path();
        let g1 = make_published_gen(root, "0.1.1", "aaaaaaaa1111", "one");
        write_pointer_atomic(
            root,
            &CurrentPointer {
                generation: g1.clone(),
                previous: None,
                switched_at_unix_ms: 10,
            },
        )
        .unwrap();
        assert!(switch_pointer(root, "0.1.9-deadbeefcafe", 20).is_err());
        assert_eq!(read_pointer(root).unwrap().unwrap().generation, g1);
    }

    #[test]
    fn failed_boot_rolls_back_to_last_good_and_retains_archive_result() {
        let tmp = TempRoot::new("rollback");
        let root = tmp.path();
        let g1 = make_published_gen(root, "0.1.1", "aaaaaaaa1111", "one");
        let g2 = make_published_gen(root, "0.1.2", "bbbbbbbb2222", "two");
        write_pointer_atomic(
            root,
            &CurrentPointer {
                generation: g1.clone(),
                previous: None,
                switched_at_unix_ms: 10,
            },
        )
        .unwrap();
        let active = switch_pointer(root, &g2, 1000).unwrap();
        assert_eq!(active.previous.as_deref(), Some(g1.as_str()));
        let pending = begin_pending_boot(&active, &g1, 1000).unwrap();
        let archive = Path::new("/cache/archive-0.1.2.zip");

        let still_booting =
            plan_boot_decision(&pending, BootSignal::ClockNow, 25_000, 30_000, archive).unwrap();
        assert_eq!(still_booting, BootDecision::StayPending);

        let decision =
            plan_boot_decision(&pending, BootSignal::ClockNow, 31_001, 30_000, archive).unwrap();
        let BootDecision::Rollback { pointer, result } = decision else {
            panic!("expected rollback on boot timeout");
        };
        assert_eq!(pointer.generation, g1);
        assert_eq!(result.outcome, UpdateOutcome::Failed);
        assert_eq!(result.generation, g2);
        assert_eq!(result.archive_path, archive);

        write_pointer_atomic(root, &pointer).unwrap();
        let persisted_result_path = root.join("state").join("update-result.json");
        fs::write(&persisted_result_path, result.to_json_string()).unwrap();
        let read_back =
            UpdateResultRecord::from_json_str(&fs::read_to_string(&persisted_result_path).unwrap())
                .unwrap();
        assert_eq!(read_back.archive_path, archive);
        assert_eq!(read_back.reason.as_deref(), Some("boot-health-timeout"));
        assert!(should_back_off_auto_retry(
            Some(&read_back),
            &g2,
            32_000,
            300_000
        ));

        let direct_failed = UpdateResultRecord::failed(
            g2.clone(),
            "materialize",
            "os error 5",
            Some(5),
            archive,
            31_000,
        );
        assert!(should_back_off_auto_retry(
            Some(&direct_failed),
            &g2,
            32_000,
            300_000
        ));
        assert!(!should_back_off_auto_retry(
            Some(&direct_failed),
            &g2,
            400_000,
            300_000
        ));
        assert!(!should_back_off_auto_retry(
            Some(&direct_failed),
            &g1,
            32_000,
            300_000
        ));
    }

    #[test]
    fn boot_ready_commits_and_records_ok_without_rollback() {
        let tmp = TempRoot::new("commit");
        let root = tmp.path();
        let g1 = make_published_gen(root, "0.1.1", "aaaaaaaa1111", "one");
        let g2 = make_published_gen(root, "0.1.2", "bbbbbbbb2222", "two");
        write_pointer_atomic(
            root,
            &CurrentPointer {
                generation: g1.clone(),
                previous: None,
                switched_at_unix_ms: 10,
            },
        )
        .unwrap();
        let active = switch_pointer(root, &g2, 1000).unwrap();
        let pending = begin_pending_boot(&active, &g1, 1000).unwrap();
        let decision = plan_boot_decision(
            &pending,
            BootSignal::Ready,
            4000,
            30_000,
            Path::new("/c/a.zip"),
        )
        .unwrap();
        let BootDecision::Commit { pointer, result } = decision else {
            panic!("expected commit on ready");
        };
        assert_eq!(pointer.generation, g2);
        assert_eq!(result.outcome, UpdateOutcome::Ok);
        assert_eq!(
            UpdateResultRecord::from_json_str(&result.to_json_string())
                .unwrap()
                .outcome,
            UpdateOutcome::Ok
        );
    }

    #[test]
    fn gc_never_selects_current_lastgood_or_leased_and_retired_never_blocks() {
        let tmp = TempRoot::new("gc");
        let root = tmp.path();
        let g0 = make_published_gen(root, "0.1.0", "000000001111", "zero");
        let g1 = make_published_gen(root, "0.1.1", "111111112222", "one");
        let g2 = make_published_gen(root, "0.1.2", "222222223333", "two");
        let g3 = make_published_gen(root, "0.1.3", "333333334444", "three");

        // Pre-existing non-empty retired folder with junk from an older run.
        let junk = root.join("retired").join("old.1");
        fs::create_dir_all(&junk).unwrap();
        fs::write(junk.join("locked.txt"), "busy").unwrap();

        let mut leased = BTreeSet::new();
        leased.insert(g1.clone());
        let candidates = vec![g0.clone(), g1.clone(), g2.clone(), g3.clone()];
        let plan = plan_retirement(&candidates, &g3, &g2, &leased);
        assert_eq!(plan, vec![g0.clone()]);

        let retired_path = move_to_retired(root, &g0, 50_000).unwrap();
        assert!(retired_path.starts_with(root.join("retired")));
        assert!(!generation_dir(root, &g0).unwrap().exists());
        for keep in [&g1, &g2, &g3] {
            assert!(generation_dir(root, keep).unwrap().exists());
        }

        // Non-empty retired/ never blocks publishing or activating a new generation.
        let g4 = make_published_gen(root, "0.1.4", "444444445555", "four");
        write_pointer_atomic(
            root,
            &CurrentPointer {
                generation: g3,
                previous: None,
                switched_at_unix_ms: 10,
            },
        )
        .unwrap();
        let next = switch_pointer(root, &g4, 60_000).unwrap();
        assert_eq!(read_pointer(root).unwrap().unwrap(), next);
        assert!(generation_dir(root, &g1).unwrap().exists());
    }

    mod windows_lock_tests {
        use super::*;
        use std::process::{Child, Command, Stdio};
        use std::time::{Duration, Instant};

        struct ChildGuard(Child);

        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        #[test]
        fn pointer_switch_and_publish_succeed_while_child_cwd_locks_old_generation() {
            if !crate::platform::current_bridge().uses_windows_lock_retry() {
                return;
            }
            let tmp = TempRoot::new("win-lock");
            let root = tmp.path();
            let g_old = make_published_gen(root, "0.1.10", "aaaaaaaaaaaa", "old-bytes");
            let old_dir = generation_dir(root, &g_old).unwrap();

            write_pointer_atomic(
                root,
                &CurrentPointer {
                    generation: g_old.clone(),
                    previous: None,
                    switched_at_unix_ms: 1,
                },
            )
            .unwrap();

            // Spawn the CWD-holding process directly (no cmd.exe wrapper that would
            // orphan a grandchild ping.exe still holding CWD after cmd.exe is killed).
            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 120",
            ])
            .current_dir(&old_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
            let child = cmd.spawn().expect("spawn child with CWD in old generation");
            let mut child_guard = ChildGuard(child);

            // Give child a moment to acquire CWD inside old_dir.
            thread::sleep(Duration::from_millis(400));

            // Hold an open file handle too; Windows denies delete-share by default in std.
            let open_handle = fs::File::open(old_dir.join("payload.txt")).unwrap();

            // Prove NTFS actually refuses renaming the live directory right now.
            let direct_rename = fs::rename(
                &old_dir,
                root.join("versions").join("inplace-attempt-must-fail"),
            );
            assert!(
                direct_rename.is_err(),
                "live directory rename must fail on Windows"
            );

            // Materialize and publish a fresh immutable generation while old is locked.
            let staging_new = staging_dir(root, "0.1.11-bbbbbbbbbbbb").unwrap();
            fs::create_dir_all(&staging_new).unwrap();
            fs::write(staging_new.join("payload.txt"), "new-bytes").unwrap();
            let new_id = "0.1.11-bbbbbbbbbbbb".to_string();
            publish_staged_generation(root, &new_id).unwrap();

            // Atomic pointer switch succeeds and never touches the locked directory.
            let next = switch_pointer(root, &new_id, 2_000).unwrap();
            assert_eq!(next.generation, new_id);
            assert_eq!(next.previous.as_deref(), Some(g_old.as_str()));
            assert_eq!(read_pointer(root).unwrap().unwrap(), next);
            assert_eq!(
                fs::read_to_string(old_dir.join("payload.txt")).unwrap(),
                "old-bytes"
            );

            // Running old process is still alive (never force-killed by update).
            assert!(child_guard.0.try_wait().unwrap().is_none());

            // Leased generation is excluded from GC while locked.
            let mut leased = BTreeSet::new();
            leased.insert(g_old.clone());
            assert!(
                plan_retirement(&[g_old.clone(), new_id.clone()], &new_id, &new_id, &leased)
                    .is_empty()
            );

            drop(open_handle);
            let _ = child_guard.0.kill();
            let _ = child_guard.0.wait();
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                match move_to_retired(root, &g_old, 3_000) {
                    Ok(_) => break,
                    Err(err) => {
                        assert!(
                            Instant::now() < deadline,
                            "old dir should be movable after CWD holder exit: {err}"
                        );
                    }
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
    }

    #[test]
    fn transient_windows_lock_error_matches_sharing_and_lock_violations() {
        assert!(is_transient_windows_lock_error(&io::Error::from_raw_os_error(5)));
        assert!(is_transient_windows_lock_error(&io::Error::from_raw_os_error(32)));
        assert!(is_transient_windows_lock_error(&io::Error::from_raw_os_error(33)));
        assert!(is_transient_windows_lock_error(&io::Error::new(
            io::ErrorKind::PermissionDenied,
            "denied",
        )));
        assert!(!is_transient_windows_lock_error(&io::Error::new(
            io::ErrorKind::NotFound,
            "missing",
        )));
    }

    #[test]
    fn retry_on_transient_lock_recovers_from_os_error_32_and_stops_on_non_lock() {
        let mut calls = 0usize;
        let recovered = retry_on_transient_lock_with(
            true,
            5,
            Duration::from_millis(0),
            Duration::from_millis(0),
            || {
                calls += 1;
                if calls < 3 {
                    Err(io::Error::from_raw_os_error(32))
                } else {
                    Ok("ok")
                }
            },
        )
        .expect("should recover after transient os error 32");
        assert_eq!(recovered, "ok");
        assert_eq!(calls, 3);

        let mut non_lock_calls = 0usize;
        let err = retry_on_transient_lock_with(
            true,
            5,
            Duration::from_millis(0),
            Duration::from_millis(0),
            || -> io::Result<()> {
                non_lock_calls += 1;
                Err(io::Error::new(io::ErrorKind::NotFound, "missing"))
            },
        )
        .expect_err("non-lock error must not retry");
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert_eq!(non_lock_calls, 1);
    }

    #[test]
    fn retire_stale_generations_keeps_current_last_good_and_leased_and_sweeps_retired() {
        let tmp = TempRoot::new("retire-gc");
        let root = tmp.path();
        let g0 = make_published_gen(root, "0.1.0", "000000000000", "zero");
        let g1 = make_published_gen(root, "0.1.1", "111111111111", "one");
        let g2 = make_published_gen(root, "0.1.2", "222222222222", "two");
        let g3 = make_published_gen(root, "0.1.3", "333333333333", "three");

        let leases_dir = root.join("state").join("leases");
        fs::create_dir_all(&leases_dir).unwrap();
        fs::write(
            leases_dir.join("worker.json"),
            format!("{{\"generation\":\"{g1}\"}}"),
        )
        .unwrap();

        let leased = read_leased_generations(root);
        assert!(leased.contains(&g1));

        let moved = retire_stale_generations(root, &g3, &g2, &leased, 12345).unwrap();
        assert_eq!(moved.len(), 1);
        assert!(moved[0].exists());
        assert!(!generation_dir(root, &g0).unwrap().exists());
        assert!(generation_dir(root, &g1).unwrap().exists());
        assert!(generation_dir(root, &g2).unwrap().exists());
        assert!(generation_dir(root, &g3).unwrap().exists());

        let removed = sweep_retired(root);
        assert_eq!(removed, 1);
        assert!(!moved[0].exists());
    }

    #[test]
    fn retire_stale_generations_handles_preexisting_retired_target_collision() {
        let tmp = TempRoot::new("retire-collision");
        let root = tmp.path();
        let g0 = make_published_gen(root, "0.1.0", "000000000000", "zero");
        let g1 = make_published_gen(root, "0.1.1", "111111111111", "one");
        let g2 = make_published_gen(root, "0.1.2", "222222222222", "two");
        let g3 = make_published_gen(root, "0.1.3", "333333333333", "three");

        let colliding = root.join("retired").join(format!("{g0}.12345"));
        fs::create_dir_all(&colliding).unwrap();
        fs::write(colliding.join("locked.txt"), "still-busy").unwrap();

        let moved = retire_stale_generations(root, &g3, &g2, &BTreeSet::new(), 12345).unwrap();
        assert_eq!(moved.len(), 2);
        assert!(colliding.join("locked.txt").is_file());
        assert!(!generation_dir(root, &g0).unwrap().exists());
        assert!(!generation_dir(root, &g1).unwrap().exists());
        assert!(generation_dir(root, &g2).unwrap().exists());
        assert!(generation_dir(root, &g3).unwrap().exists());
        for dst in &moved {
            assert!(dst.starts_with(root.join("retired")));
            assert!(dst.is_dir());
        }
    }

    #[test]
    fn read_lease_generation_retries_transient_windows_lock_for_non_gen_filename() {
        let lease_path = Path::new("worker.json");
        let gen_id = format_generation_id("0.1.9", "abcdef123456").unwrap();
        let payload = format!("{{\"generation\":\"{gen_id}\"}}");
        let mut attempts = 0usize;
        let recovered = read_lease_generation_with(lease_path, true, || {
            attempts += 1;
            if attempts < 3 {
                Err(io::Error::from_raw_os_error(32))
            } else {
                Ok(payload.clone())
            }
        });
        assert_eq!(recovered.as_deref(), Some(gen_id.as_str()));
        assert_eq!(attempts, 3);
    }

    #[test]
    fn acquire_generation_lease_protects_candidate_and_cleans_up_on_drop() {
        let tmp = TempRoot::new("gen-lease");
        let root = tmp.path();
        let g1 = make_published_gen(root, "0.1.1", "111111111111", "one");
        let g2 = make_published_gen(root, "0.1.2", "222222222222", "two");
        let g3 = make_published_gen(root, "0.1.3", "333333333333", "three");

        assert!(acquire_generation_lease(root, "../escape").is_err());

        let lease_path = {
            let lease = acquire_generation_lease(root, &g3).unwrap();
            let path = lease.path().to_path_buf();
            assert!(path.is_file());
            let leased = read_leased_generations(root);
            assert!(leased.contains(&g3));
            let moved = retire_stale_generations(root, &g2, &g1, &leased, 12345).unwrap();
            assert!(moved.is_empty());
            assert!(generation_dir(root, &g3).unwrap().is_dir());
            path
        };

        assert!(!lease_path.exists());
        assert!(!read_leased_generations(root).contains(&g3));
    }
}
