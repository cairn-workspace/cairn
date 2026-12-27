use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Mutex, MutexGuard},
};

use nsh_core::{JsonValue, prelude::*};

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

struct Running {
    child: Child,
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
        .env("JITI_FS_CACHE", "false")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    without_console(&mut command);
    command
}

fn launch() -> Result<Running, String> {
    let dir = folder().ok_or("this build carries no local server")?;
    let mut child = command_in(&dir).spawn().map_err(|e| e.to_string())?;
    match read_address(&mut child) {
        Ok(address) => Ok(Running { child, address }),
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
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
fn end_with_children(pid: u32) {
    let mut command = Command::new("taskkill");
    command.args(["/T", "/F", "/PID", &pid.to_string()]);
    command.stdout(Stdio::null()).stderr(Stdio::null());
    without_console(&mut command);
    let _ = command.status();
}

fn read_address(child: &mut Child) -> Result<LocalHostAddress, String> {
    let stdout = child.stdout.take().ok_or("the local server gave no output")?;
    let mut line = String::new();
    BufReader::new(stdout).read_line(&mut line).map_err(|e| e.to_string())?;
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
    if let Some(host) = slot.as_mut()
        && matches!(host.child.try_wait(), Ok(None))
    {
        return Ok(host.address.clone());
    }
    let host = launch()?;
    let address = host.address.clone();
    *slot = Some(host);
    Ok(address)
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
        #[cfg(windows)]
        end_with_children(host.child.id());
        let _ = host.child.kill();
        let _ = host.child.wait();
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
}
