use std::process::Child;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum KeepAwakeMode {
    #[default]
    System,
    ScreenOn,
    LidClosed,
}

impl KeepAwakeMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::ScreenOn => "screen-on",
            Self::LidClosed => "lid-closed",
        }
    }

    pub fn is_awake(self) -> bool {
        !matches!(self, Self::System)
    }

    pub fn from_mode_str(raw: &str) -> Option<Self> {
        match raw.trim() {
            "system" => Some(Self::System),
            "screen-on" => Some(Self::ScreenOn),
            "lid-closed" => Some(Self::LidClosed),
            _ => None,
        }
    }

    pub fn from_item_id(id: &str) -> Option<Self> {
        match id {
            "keep-awake-screen-on" | "keep-awake-awake" => Some(Self::ScreenOn),
            "keep-awake-system" => Some(Self::System),
            "keep-awake-lid-closed" => Some(Self::LidClosed),
            _ => None,
        }
    }

    pub fn caffeinate_args(self, pid: &str) -> Option<Vec<String>> {
        match self {
            Self::System => None,
            Self::ScreenOn => Some(vec![
                "-d".to_string(),
                "-i".to_string(),
                "-w".to_string(),
                pid.to_string(),
            ]),
            Self::LidClosed => Some(vec![
                "-s".to_string(),
                "-i".to_string(),
                "-w".to_string(),
                pid.to_string(),
            ]),
        }
    }
}

#[derive(Default)]
pub struct AwakeInner {
    pub mode: KeepAwakeMode,
    pub child: Option<Child>,
}

#[derive(Default)]
pub struct AwakeState(pub Mutex<AwakeInner>);

#[cfg(target_os = "macos")]
fn spawn_caffeinate_for_mode(mode: KeepAwakeMode) -> Result<Option<Child>, String> {
    let pid = std::process::id().to_string();
    let Some(args) = mode.caffeinate_args(&pid) else {
        return Ok(None);
    };
    let child = std::process::Command::new("/usr/bin/caffeinate")
        .args(&args)
        .spawn()
        .map_err(|e| format!("Failed to start caffeinate: {e}"))?;
    Ok(Some(child))
}

#[cfg(not(target_os = "macos"))]
fn spawn_caffeinate_for_mode(mode: KeepAwakeMode) -> Result<Option<Child>, String> {
    if mode.is_awake() {
        return Err("Keep Awake via caffeinate is only supported on macOS.".into());
    }
    Ok(None)
}

pub fn current_mode(app: &AppHandle) -> KeepAwakeMode {
    let state = app.state::<AwakeState>();
    let guard = state.0.lock().expect("awake mutex poisoned");
    guard.mode
}

pub fn is_awake(app: &AppHandle) -> bool {
    current_mode(app).is_awake()
}

pub fn set_awake_mode(app: &AppHandle, target: KeepAwakeMode) -> Result<KeepAwakeMode, String> {
    let state = app.state::<AwakeState>();
    let mut guard = state.0.lock().expect("awake mutex poisoned");
    if guard.mode == target && (!target.is_awake() || guard.child.is_some()) {
        return Ok(target);
    }
    if let Some(mut child) = guard.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    match spawn_caffeinate_for_mode(target) {
        Ok(child) => {
            guard.mode = target;
            guard.child = child;
            Ok(target)
        }
        Err(err) => {
            guard.mode = KeepAwakeMode::System;
            Err(err)
        }
    }
}

pub fn stop_awake(app: &AppHandle) {
    let _ = set_awake_mode(app, KeepAwakeMode::System);
}

#[tauri::command]
pub fn toggle_keep_awake(
    app: AppHandle,
    enabled: Option<bool>,
    mode: Option<String>,
) -> Result<bool, String> {
    let target = if let Some(raw_mode) = mode {
        KeepAwakeMode::from_mode_str(&raw_mode)
            .ok_or_else(|| format!("Unsupported keep-awake mode '{raw_mode}'."))?
    } else {
        let next = enabled.unwrap_or_else(|| !is_awake(&app));
        if next {
            KeepAwakeMode::ScreenOn
        } else {
            KeepAwakeMode::System
        }
    };
    let applied = set_awake_mode(&app, target)?;
    crate::tray::sync_awake_mode(&app, applied);
    Ok(applied.is_awake())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keep_awake_mode_parses_item_ids_and_mode_strings() {
        assert_eq!(KeepAwakeMode::from_item_id("keep-awake-screen-on"), Some(KeepAwakeMode::ScreenOn));
        assert_eq!(KeepAwakeMode::from_item_id("keep-awake-awake"), Some(KeepAwakeMode::ScreenOn));
        assert_eq!(KeepAwakeMode::from_item_id("keep-awake-system"), Some(KeepAwakeMode::System));
        assert_eq!(KeepAwakeMode::from_item_id("keep-awake-lid-closed"), Some(KeepAwakeMode::LidClosed));
        assert_eq!(KeepAwakeMode::from_item_id("keep-awake"), None);

        assert_eq!(KeepAwakeMode::from_mode_str("screen-on"), Some(KeepAwakeMode::ScreenOn));
        assert_eq!(KeepAwakeMode::from_mode_str("system"), Some(KeepAwakeMode::System));
        assert_eq!(KeepAwakeMode::from_mode_str("lid-closed"), Some(KeepAwakeMode::LidClosed));
        assert_eq!(KeepAwakeMode::from_mode_str("invalid"), None);

        assert_eq!(
            KeepAwakeMode::ScreenOn.caffeinate_args("123"),
            Some(vec!["-d".to_string(), "-i".to_string(), "-w".to_string(), "123".to_string()])
        );
        assert_eq!(
            KeepAwakeMode::LidClosed.caffeinate_args("123"),
            Some(vec!["-s".to_string(), "-i".to_string(), "-w".to_string(), "123".to_string()])
        );
        assert_eq!(KeepAwakeMode::System.caffeinate_args("123"), None);
    }
}
