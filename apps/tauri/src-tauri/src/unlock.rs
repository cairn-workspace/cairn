use serde::Serialize;
#[cfg(target_os = "macos")]
use std::io::Write;
#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};

#[cfg(target_os = "macos")]
pub const KEYCHAIN_SERVICE: &str = "cairn.desktop.macos-unlock";
#[cfg(target_os = "macos")]
pub const KEYCHAIN_ACCOUNT: &str = "cairn-macos-unlock";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacosUnlockStatus {
    pub supported: bool,
    pub enabled: bool,
    pub username: Option<String>,
    pub default_username: Option<String>,
}

#[cfg(target_os = "macos")]
fn default_macos_username() -> Option<String> {
    std::env::var("USER")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(not(target_os = "macos"))]
fn default_macos_username() -> Option<String> {
    None
}

#[cfg(target_os = "macos")]
fn quote_security_arg(value: &str) -> String {
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

#[cfg(target_os = "macos")]
pub fn status_for_service(service: &str, account: &str) -> MacosUnlockStatus {
    let username = Command::new("/usr/bin/security")
        .args([
            "find-generic-password",
            "-a",
            account,
            "-s",
            service,
            "-w",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw.trim()).ok())
        .and_then(|val| {
            let user = val
                .get("username")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)?;
            let pw = val
                .get("password")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())?;
            if pw.is_empty() {
                return None;
            }
            Some(user)
        });

    MacosUnlockStatus {
        supported: true,
        enabled: username.is_some(),
        username,
        default_username: default_macos_username(),
    }
}

#[cfg(target_os = "macos")]
pub fn save_for_service(
    service: &str,
    account: &str,
    username: Option<String>,
    password: String,
) -> Result<MacosUnlockStatus, String> {
    if password.is_empty() {
        return Err("macOS unlock password must not be empty".to_string());
    }
    let resolved_user = username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(default_macos_username)
        .ok_or_else(|| "macOS username could not be resolved".to_string())?;

    let payload = serde_json::json!({
        "v": 1,
        "username": resolved_user,
        "password": password,
    })
    .to_string();

    let cmd = format!(
        "add-generic-password -U -a {} -s {} -w {}\n",
        quote_security_arg(account),
        quote_security_arg(service),
        quote_security_arg(&payload)
    );

    let mut child = Command::new("/usr/bin/security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to launch /usr/bin/security: {err}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(cmd.as_bytes())
            .map_err(|err| format!("failed to write Keychain command: {err}"))?;
    }

    let output = child
        .wait_with_output()
        .map_err(|err| format!("failed waiting for /usr/bin/security: {err}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("macOS Keychain save failed with status {}", output.status)
        } else {
            stderr
        });
    }

    Ok(status_for_service(service, account))
}

#[cfg(target_os = "macos")]
pub fn clear_for_service(service: &str, account: &str) -> Result<MacosUnlockStatus, String> {
    let _ = Command::new("/usr/bin/security")
        .args(["delete-generic-password", "-a", account, "-s", service])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    Ok(status_for_service(service, account))
}

#[tauri::command]
pub fn macos_unlock_status() -> MacosUnlockStatus {
    #[cfg(target_os = "macos")]
    {
        status_for_service(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
    }
    #[cfg(not(target_os = "macos"))]
    {
        MacosUnlockStatus {
            supported: false,
            enabled: false,
            username: None,
            default_username: default_macos_username(),
        }
    }
}

#[tauri::command]
pub fn macos_unlock_save(
    username: Option<String>,
    password: String,
) -> Result<MacosUnlockStatus, String> {
    #[cfg(target_os = "macos")]
    {
        save_for_service(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, username, password)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (username, password);
        Err("macOS Keychain auto-unlock is only supported on macOS".to_string())
    }
}

#[tauri::command]
pub fn macos_unlock_clear() -> Result<MacosUnlockStatus, String> {
    #[cfg(target_os = "macos")]
    {
        clear_for_service(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(MacosUnlockStatus {
            supported: false,
            enabled: false,
            username: None,
            default_username: None,
        })
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::{clear_for_service, save_for_service, status_for_service, KEYCHAIN_ACCOUNT};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn keychain_round_trip_saves_queries_and_clears_synthetic_entry() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let service = format!("cairn.desktop.macos-unlock.rusttest.{nanos}");

        let initial = status_for_service(&service, KEYCHAIN_ACCOUNT);
        assert!(initial.supported);
        assert!(!initial.enabled);
        assert!(initial.username.is_none());

        let saved = save_for_service(
            &service,
            KEYCHAIN_ACCOUNT,
            Some("testuser".to_string()),
            "s297-Rust#Test\"Pw\\99".to_string(),
        )
        .expect("keychain save should succeed");
        assert!(saved.enabled);
        assert_eq!(saved.username.as_deref(), Some("testuser"));

        let queried = status_for_service(&service, KEYCHAIN_ACCOUNT);
        assert!(queried.enabled);
        assert_eq!(queried.username.as_deref(), Some("testuser"));

        let cleared = clear_for_service(&service, KEYCHAIN_ACCOUNT).expect("clear should succeed");
        assert!(!cleared.enabled);
        assert!(cleared.username.is_none());
    }
}
