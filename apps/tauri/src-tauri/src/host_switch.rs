//! A host change as steps. The change is written to the host file before its first step and again before each next
//! one, in one atomic write with the saved hosts, so a quit or crash at any point leaves the file naming one active
//! host and, while the change is unfinished, where it was going; the next launch finishes it (`HostFile::resume`).
//! The owner sees every step with the seconds since 更换 (`cairn:host-transition`), and each step's time is logged.

use crate::host::{PersistedHosts, LOCAL_ID};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

pub const HOST_FILE: &str = "cairn-host.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Step {
    /// Reach the remote host; nothing has stopped yet, so an unreachable host leaves the app where it is.
    Probe,
    /// The chosen host becomes the active one on disk.
    Save,
    /// The old host's services stop and the window shows the shell's own page, never a host page with nothing behind it.
    Stop,
    /// This computer's service starts.
    Start,
    /// The window opens the host's page; the step ends when that page has loaded.
    Open,
}

impl Step {
    pub fn key(self) -> &'static str {
        match self {
            Step::Probe => "probe",
            Step::Save => "save",
            Step::Stop => "stop",
            Step::Start => "start",
            Step::Open => "open",
        }
    }
}

/// The steps of 更换 to `to_local` (this computer) or a remote host.
pub fn switch_steps(to_local: bool) -> Vec<Step> {
    if to_local {
        vec![Step::Save, Step::Stop, Step::Start, Step::Open]
    } else {
        vec![Step::Probe, Step::Save, Step::Stop, Step::Open]
    }
}

/// The steps of opening the active host at launch, on 重试, or when finishing a change the last run left.
pub fn boot_steps(to_local: bool) -> Vec<Step> {
    if to_local {
        vec![Step::Start, Step::Open]
    } else {
        vec![Step::Probe, Step::Open]
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Journal {
    pub from_id: String,
    pub to_id: String,
    pub step: Step,
    pub started_at_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFile {
    #[serde(default)]
    pub hosts: PersistedHosts,
    /// The change under way, until the new host's page has loaded.
    #[serde(default, rename = "switch", skip_serializing_if = "Option::is_none")]
    pub journal: Option<Journal>,
}

impl HostFile {
    fn knows(&self, id: &str) -> bool {
        id == LOCAL_ID || self.hosts.remotes.iter().any(|r| r.id == id)
    }

    pub fn begin(&mut self, to_id: &str, first: Step, now_ms: u64) {
        self.journal = Some(Journal {
            from_id: self.hosts.active_id.clone(),
            to_id: to_id.to_string(),
            step: first,
            started_at_ms: now_ms,
        });
    }

    /// The change moves on to `step`; from Save on, the chosen host is the active one.
    pub fn advance(&mut self, step: Step) {
        if let Some(journal) = self.journal.as_mut() {
            journal.step = step;
            if step != Step::Probe {
                self.hosts.active_id = journal.to_id.clone();
            }
        }
    }

    /// The host could not be reached before anything stopped: the app stays on the host it was on.
    pub fn abandon(&mut self) {
        if let Some(journal) = self.journal.take() {
            if journal.step == Step::Probe {
                self.hosts.active_id = journal.from_id;
            }
        }
    }

    pub fn finish(&mut self) {
        self.journal = None;
    }

    /// At launch: a change the last run left unfinished is finished, so its host is the active one. Returns when that
    /// change began.
    pub fn resume(&mut self) -> Option<u64> {
        let journal = self.journal.as_ref()?;
        self.hosts.active_id = journal.to_id.clone();
        Some(journal.started_at_ms)
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn host_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(HOST_FILE))
        .map_err(|e| format!("Failed to resolve app_data_dir: {e}"))
}

/// A file that does not parse reads as no saved hosts; saved addresses read as their origins, one host per origin
/// (PersistedHosts::sanitize); an active host or a change to a host that is no longer saved reads as this computer and
/// no change.
pub fn load(path: &Path) -> HostFile {
    let mut file = fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<HostFile>(&bytes).ok())
        .unwrap_or_default();
    file.hosts.sanitize();
    if let Some(journal) = &file.journal {
        if !file.knows(&journal.to_id) {
            file.journal = None;
        }
    }
    file
}

/// Written whole to a temporary file, flushed, then renamed over the old one: a crash leaves the old file or the new one,
/// never part of either. Only the owner reads it (0600 on Unix): it holds the device tokens paired hosts issued.
pub fn save(path: &Path, file: &HostFile) -> Result<(), String> {
    let dir = path.parent().ok_or("the host file has no folder")?;
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create {}: {e}", dir.display()))?;
    let bytes = serde_json::to_vec_pretty(file).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let mut out = fs::File::create(&tmp).map_err(|e| format!("Failed to write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to protect {}: {e}", tmp.display()))?;
    }
    out.write_all(&bytes)
        .and_then(|()| out.sync_all())
        .map_err(|e| format!("Failed to write {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| format!("Failed to replace {}: {e}", path.display()))
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransitionStep {
    pub key: &'static str,
    pub label: String,
    /// What the step waits for, said once it has made no progress for a while.
    pub waiting: String,
}

/// What the dialog, the startup page and the new host's boot screen show while the host opens or changes.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub switching: bool,
    pub title: String,
    pub host_name: String,
    pub host_origin: Option<String>,
    pub steps: Vec<TransitionStep>,
    pub current: usize,
    pub started_at_ms: u64,
    pub step_started_at_ms: u64,
    pub seconds: String,
}

struct Live {
    view: Transition,
    plan: Vec<Step>,
    began: Instant,
    step_began: Instant,
    times: Vec<String>,
    navigated: Option<Instant>,
    committed: Option<Instant>,
}

#[derive(Default)]
pub struct TransitionState {
    live: Mutex<Option<Live>>,
    shell_page_loaded: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    pub turns: Turns,
}

/// One host change runs at a time: on 12-12 a double press of 更换 ran two at once on the Mac mini, each navigating the
/// window and starting this computer's service over the other. A press for the host a change is already going to
/// joins that change; a change to another host, and every launch or 重试, waits for its turn.
#[derive(Default)]
pub struct Turns {
    turn: tokio::sync::Mutex<()>,
    going_to: Mutex<Option<String>>,
}

pub struct Turn<'a> {
    turns: &'a Turns,
    target: Option<String>,
    _held: tokio::sync::MutexGuard<'a, ()>,
}

impl Turns {
    /// None when a change to `target` is already under way or waiting: this press joins it.
    pub async fn change_to(&self, target: &str) -> Option<Turn<'_>> {
        {
            let mut going_to = self.going_to.lock().expect("turns mutex poisoned");
            if going_to.as_deref() == Some(target) {
                return None;
            }
            *going_to = Some(target.to_string());
        }
        let held = self.turn.lock().await;
        Some(Turn { turns: self, target: Some(target.to_string()), _held: held })
    }

    pub async fn open(&self) -> Turn<'_> {
        let held = self.turn.lock().await;
        Turn { turns: self, target: None, _held: held }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let Some(target) = self.target.as_deref() else { return };
        let mut going_to = self.turns.going_to.lock().expect("turns mutex poisoned");
        if going_to.as_deref() == Some(target) {
            *going_to = None;
        }
    }
}

fn emit(app: &AppHandle, view: Option<&Transition>) {
    let _ = app.emit("cairn:host-transition", view);
}

pub fn current(app: &AppHandle) -> Option<Transition> {
    let state = app.state::<TransitionState>();
    let guard = state.live.lock().expect("transition mutex poisoned");
    guard.as_ref().map(|live| live.view.clone())
}

pub fn begin(app: &AppHandle, view: Transition, plan: Vec<Step>) {
    let now = Instant::now();
    let shown = view.clone();
    *app.state::<TransitionState>().live.lock().expect("transition mutex poisoned") = Some(Live {
        view,
        plan,
        began: now,
        step_began: now,
        times: Vec::new(),
        navigated: None,
        committed: None,
    });
    emit(app, Some(&shown));
}

fn close_step(live: &mut Live) {
    let step = live.plan[live.view.current];
    let ms = live.step_began.elapsed().as_millis();
    eprintln!("[cairn-tauri] host step {} {ms} ms", step.key());
    live.times.push(format!("{} {ms}", step.key()));
}

/// The transition reaches `step` of its plan.
pub fn step(app: &AppHandle, step: Step) {
    let shown = {
        let state = app.state::<TransitionState>();
        let mut guard = state.live.lock().expect("transition mutex poisoned");
        let Some(live) = guard.as_mut() else { return };
        let Some(index) = live.plan.iter().position(|s| *s == step) else { return };
        if index != live.view.current {
            close_step(live);
        }
        live.view.current = index;
        live.view.step_started_at_ms = now_ms();
        live.step_began = Instant::now();
        if step == Step::Open {
            live.navigated = Some(Instant::now());
        }
        live.view.clone()
    };
    emit(app, Some(&shown));
}

/// This computer's address is known once its service is up; the Open step waits for that page.
pub fn set_origin(app: &AppHandle, origin: &str) {
    let state = app.state::<TransitionState>();
    let mut guard = state.live.lock().expect("transition mutex poisoned");
    if let Some(live) = guard.as_mut() {
        live.view.host_origin = Some(origin.to_string());
    }
}

/// The host did not open; the startup page says why.
pub fn end(app: &AppHandle) {
    let Some(mut live) = app.state::<TransitionState>().live.lock().expect("transition mutex poisoned").take() else {
        return;
    };
    close_step(&mut live);
    eprintln!(
        "[cairn-tauri] host {} stopped after {} ms: {}",
        if live.view.switching { "change" } else { "open" },
        live.began.elapsed().as_millis(),
        live.times.join(", ")
    );
    emit(app, None);
}

fn origin_of(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// A page in the window began showing (`finished` false) or finished loading. The shell's own page loading lets the Stop
/// step go on; the target host's page loading ends the Open step. Returns whether a change ended there.
pub fn page_loaded(app: &AppHandle, url: &Url, finished: bool) -> Option<bool> {
    let state = app.state::<TransitionState>();
    if finished && is_shell_page(url) {
        if let Some(tx) = state.shell_page_loaded.lock().expect("transition mutex poisoned").take() {
            let _ = tx.send(());
        }
        return None;
    }
    let done = {
        let mut guard = state.live.lock().expect("transition mutex poisoned");
        let Some(live) = guard.as_mut() else { return None };
        let at_open = live.plan.get(live.view.current) == Some(&Step::Open);
        if !at_open || live.view.host_origin.as_deref() != Some(origin_of(url).as_str()) {
            return None;
        }
        if !finished {
            live.committed = Some(Instant::now());
            return None;
        }
        guard.take()
    };
    let Some(mut live) = done else { return None };
    close_step(&mut live);
    let since = |from: Option<Instant>, to: Instant| from.map(|t| (to - t).as_millis().to_string());
    let now = Instant::now();
    eprintln!(
        "[cairn-tauri] host {} done in {} ms: {} (page answered after {} ms, then loaded in {} ms)",
        if live.view.switching { "change" } else { "open" },
        live.began.elapsed().as_millis(),
        live.times.join(", "),
        live.committed.and_then(|c| since(live.navigated, c)).unwrap_or_else(|| "?".into()),
        since(live.committed, now).unwrap_or_else(|| "?".into()),
    );
    emit(app, None);
    Some(live.view.switching)
}

#[cfg(any(windows, target_os = "android"))]
const SHELL_PAGE: &str = "http://tauri.localhost/index.html";
#[cfg(not(any(windows, target_os = "android")))]
const SHELL_PAGE: &str = "tauri://localhost/index.html";

fn is_shell_page(url: &Url) -> bool {
    Url::parse(SHELL_PAGE).is_ok_and(|page| origin_of(&page) == origin_of(url))
}

/// The window shows the shell's own page (apps/tauri/dist/index.html), which carries the change from here on.
pub async fn show_shell_page(app: &AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window not found.".to_string())?;
    if window.url().is_ok_and(|url| is_shell_page(&url)) {
        return Ok(());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    *app.state::<TransitionState>()
        .shell_page_loaded
        .lock()
        .expect("transition mutex poisoned") = Some(tx);
    let page = Url::parse(SHELL_PAGE).map_err(|e| e.to_string())?;
    replace_page(&window, &page).map_err(|e| format!("Failed to show the startup page: {e}"))?;
    rx.await.map_err(|_| "The startup page did not load.".to_string())
}

/// The window moves to `url` in place of the page it shows, so its history only ever holds the page it is on: no
/// Back (Backspace in WebKit, ⌘[, a mouse back button, `history.back()`) reaches the startup page or another host.
pub fn replace_page(window: &tauri::WebviewWindow, url: &Url) -> Result<(), String> {
    window.eval(handover_script(url)).map_err(|e| e.to_string())
}

fn handover_script(url: &Url) -> String {
    format!("location.replace({})", serde_json::Value::String(url.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{resolve_target, BootTarget, RemoteHost};
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    const REMOTE: &str = "remote-gcloud";

    #[test]
    fn a_second_press_for_the_same_host_joins_the_change_and_any_other_change_waits_its_turn() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        runtime.block_on(async {
            let turns = std::sync::Arc::new(Turns::default());
            let first = turns.change_to(LOCAL_ID).await.expect("the first press runs");
            assert!(turns.change_to(LOCAL_ID).await.is_none(), "a double press joins the change under way");

            let (to_remote, launch) = (turns.clone(), turns.clone());
            let remote = tokio::spawn(async move { to_remote.change_to(REMOTE).await.is_some() });
            let relaunch = tokio::spawn(async move {
                let _turn = launch.open().await;
            });
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            assert!(!remote.is_finished() && !relaunch.is_finished(), "nothing else runs during a change");

            drop(first);
            assert!(remote.await.unwrap(), "the change to another host runs once the first is done");
            relaunch.await.unwrap();
            let again = turns.change_to(LOCAL_ID).await;
            assert!(again.is_some(), "a later press for the same host is a new change");
        });
    }

    fn saved_hosts() -> HostFile {
        HostFile {
            hosts: PersistedHosts {
                active_id: LOCAL_ID.to_string(),
                remotes: vec![RemoteHost {
                    id: REMOTE.to_string(),
                    name: "gcloud-devbox".to_string(),
                    url: "https://gcloud-devbox.tailac09a9.ts.net:8443".to_string(),
                    environment_id: None,
                }],
                device_tokens: Default::default(),
                env_device_tokens: Default::default(),
            },
            journal: None,
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cairn-host-switch-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    // What `host_switch` writes, step by step (host.rs `run_steps`), for a change from this computer to the remote host.
    // The child process below runs it and is killed between two writes.
    fn write_change(path: &Path, mut stop_after: impl FnMut(usize) -> bool) {
        let mut file = load(path);
        let steps = switch_steps(false);
        file.begin(REMOTE, steps[0], now_ms());
        save(path, &file).unwrap();
        if stop_after(0) {
            return;
        }
        for (index, step) in steps.iter().enumerate() {
            file.advance(*step);
            save(path, &file).unwrap();
            if stop_after(index + 1) {
                return;
            }
        }
        file.finish();
        save(path, &file).unwrap();
        stop_after(steps.len() + 1);
    }

    const CHILD_ENV: &str = "CAIRN_HOST_SWITCH_CHILD";

    // Re-entered in a child process: writes the change, says where it is after each write, and waits there to be killed.
    #[test]
    fn host_switch_child() {
        let Ok(spec) = std::env::var(CHILD_ENV) else { return };
        let (path, park_at) = spec.split_once('|').unwrap();
        let park_at: usize = park_at.parse().unwrap();
        write_change(Path::new(path), |at| {
            println!("host-switch-child at {at}");
            if at == park_at {
                println!("host-switch-child parked");
                std::thread::sleep(std::time::Duration::from_secs(60));
            }
            false
        });
    }

    #[test]
    fn a_change_killed_between_any_two_steps_leaves_one_host_and_the_next_launch_finishes_it() {
        let dir = temp_dir("kill");
        let steps = switch_steps(false);
        for park_at in 0..=steps.len() {
            let path = dir.join(format!("{park_at}-{HOST_FILE}"));
            save(&path, &saved_hosts()).unwrap();
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["host_switch::tests::host_switch_child", "--exact", "--nocapture", "--test-threads=1"])
                .env(CHILD_ENV, format!("{}|{park_at}", path.display()))
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let lines = BufReader::new(child.stdout.take().unwrap()).lines();
            for line in lines {
                if line.unwrap().contains("host-switch-child parked") {
                    break;
                }
            }
            child.kill().unwrap();
            child.wait().unwrap();

            let mut after = load(&path);
            let journal = after.journal.clone().expect("an unfinished change stays on disk");
            let stopped_at = if park_at == 0 { steps[0] } else { steps[park_at - 1] };
            assert_eq!(journal.step, stopped_at, "killed after write {park_at}");
            assert_eq!(journal.to_id, REMOTE);
            let expected_active = if stopped_at == Step::Probe { LOCAL_ID } else { REMOTE };
            assert_eq!(after.hosts.active_id, expected_active, "one active host after write {park_at}");

            let began = after.resume().expect("the next launch finishes the change");
            assert_eq!(began, journal.started_at_ms, "the seconds count on from the press");
            assert!(matches!(resolve_target(&after.hosts), BootTarget::Remote { id, .. } if id == REMOTE));
        }

        // Run to the end, the change leaves only its host behind.
        let path = dir.join(HOST_FILE);
        save(&path, &saved_hosts()).unwrap();
        write_change(&path, |_| false);
        let done = load(&path);
        assert_eq!(done.journal, None);
        assert_eq!(done.hosts.active_id, REMOTE);
        assert!(!path.with_extension("json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unreachable_host_leaves_the_app_where_it_was() {
        let mut file = saved_hosts();
        file.begin(REMOTE, Step::Probe, 1);
        file.advance(Step::Probe);
        assert_eq!(file.hosts.active_id, LOCAL_ID);
        file.abandon();
        assert_eq!(file, saved_hosts());
    }

    #[test]
    fn the_host_file_keeps_the_saved_hosts_format_and_a_torn_temporary_file_is_ignored() {
        let dir = temp_dir("format");
        let path = dir.join(HOST_FILE);
        // Written by tauri-plugin-store before this module: the same file, one key.
        fs::write(
            &path,
            r#"{"hosts":{"activeId":"remote-gcloud","remotes":[{"id":"remote-gcloud","name":"gcloud-devbox","url":"https://gcloud-devbox.tailac09a9.ts.net:8443"}]}}"#,
        )
        .unwrap();
        fs::write(path.with_extension("json.tmp"), b"{\"hosts\":{\"activeId\":").unwrap();
        let file = load(&path);
        assert_eq!(file.hosts.active_id, REMOTE);
        assert_eq!(file.hosts.remotes.len(), 1);
        assert_eq!(file.journal, None);

        // A change to a host removed since reads as no change.
        let mut stale = file.clone();
        stale.begin("remote-gone", Step::Probe, 1);
        save(&path, &stale).unwrap();
        assert_eq!(load(&path).journal, None);

        // A paired host's device token survives the next launch, and only the owner can read the file.
        let mut paired = load(&path);
        paired
            .hosts
            .set_device_token("https://gcloud-devbox.tailac09a9.ts.net:8443", "cairn_dev_abc123")
            .unwrap();
        save(&path, &paired).unwrap();
        assert_eq!(
            load(&path).hosts.get_device_token("https://gcloud-devbox.tailac09a9.ts.net:8443/app/").unwrap(),
            Some("cairn_dev_abc123".to_string())
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_remote_host_is_reached_before_anything_stops_and_this_computer_starts_after_the_old_host_stops() {
        assert_eq!(switch_steps(false), [Step::Probe, Step::Save, Step::Stop, Step::Open]);
        assert_eq!(switch_steps(true), [Step::Save, Step::Stop, Step::Start, Step::Open]);
        assert_eq!(boot_steps(false), [Step::Probe, Step::Open]);
        assert_eq!(boot_steps(true), [Step::Start, Step::Open]);
    }
}
