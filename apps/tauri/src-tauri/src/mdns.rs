use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::time::{Duration, Instant};

pub const CAIRN_SERVICE_TYPE: &str = "_cairn._tcp.local.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLanHost {
    pub instance_id: String,
    pub host_name: String,
    pub address: String,
    pub port: u16,
    pub url: String,
    pub version: Option<String>,
    pub source: String,
}

fn is_mdns_enabled_value(raw: Option<&str>) -> bool {
    match raw.map(|s| s.trim().to_ascii_lowercase()) {
        Some(v) if v == "0" || v == "false" || v == "off" => false,
        _ => true,
    }
}

pub fn is_mdns_enabled() -> bool {
    let raw = std::env::var("CAIRN_MDNS").ok();
    is_mdns_enabled_value(raw.as_deref())
}

fn read_prop_ci(props: &HashMap<String, String>, target: &str) -> Option<String> {
    if let Some(val) = props.get(target) {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    let lower = target.to_ascii_lowercase();
    for (k, v) in props {
        if k.to_ascii_lowercase() == lower {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub fn build_discovered_host(
    fullname: &str,
    hostname: &str,
    addresses: &[IpAddr],
    port: u16,
    props: &HashMap<String, String>,
) -> Option<DiscoveredLanHost> {
    let resolved_port = if port > 0 {
        port
    } else {
        read_prop_ci(props, "port")
            .and_then(|raw| raw.parse::<u16>().ok())
            .filter(|p| *p > 0)?
    };

    let address = addresses
        .iter()
        .find(|ip| matches!(ip, IpAddr::V4(v4) if !v4.is_loopback()))
        .or_else(|| addresses.iter().find(|ip| !ip.is_loopback()))
        .map(|ip| ip.to_string())
        .or_else(|| {
            let clean = hostname.trim_end_matches('.').trim();
            if clean.is_empty() {
                None
            } else {
                Some(clean.to_string())
            }
        })?;

    let host_name = read_prop_ci(props, "hostName").unwrap_or_else(|| {
        let clean = hostname
            .trim_end_matches('.')
            .trim_end_matches(".local")
            .trim();
        if !clean.is_empty() {
            clean.to_string()
        } else {
            fullname.to_string()
        }
    });

    let instance_id = read_prop_ci(props, "instanceId")
        .unwrap_or_else(|| format!("{host_name}:{resolved_port}"));
    let version = read_prop_ci(props, "version");
    let formatted_addr = if address.contains(':') && !address.starts_with('[') {
        format!("[{address}]")
    } else {
        address.clone()
    };

    Some(DiscoveredLanHost {
        instance_id,
        host_name,
        address,
        port: resolved_port,
        url: format!("http://{formatted_addr}:{resolved_port}"),
        version,
        source: "lan".to_string(),
    })
}

fn from_service_info(info: &ServiceInfo) -> Option<DiscoveredLanHost> {
    let mut props = HashMap::new();
    for prop in info.get_properties().iter() {
        let key = prop.key().to_string();
        let val = prop.val_str().to_string();
        props.insert(key, val);
    }
    let addresses: Vec<IpAddr> = info.get_addresses().iter().copied().collect();
    build_discovered_host(
        info.get_fullname(),
        info.get_hostname(),
        &addresses,
        info.get_port(),
        &props,
    )
}

pub fn deduplicate_by_instance_id(
    hosts: Vec<DiscoveredLanHost>,
    exclude_instance_ids: &HashSet<String>,
) -> Vec<DiscoveredLanHost> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for host in hosts {
        if host.instance_id.is_empty()
            || exclude_instance_ids.contains(&host.instance_id)
            || !seen.insert(host.instance_id.clone())
        {
            continue;
        }
        out.push(host);
    }
    out
}

pub fn discover_lan_hosts_sync(timeout_ms: u64) -> Vec<DiscoveredLanHost> {
    if !is_mdns_enabled() {
        return Vec::new();
    }
    let daemon = match ServiceDaemon::new() {
        Ok(d) => d,
        Err(_) => return Vec::new(),
    };
    let receiver = match daemon.browse(CAIRN_SERVICE_TYPE) {
        Ok(r) => r,
        Err(_) => {
            let _ = daemon.shutdown();
            return Vec::new();
        }
    };

    let clamped = timeout_ms.clamp(150, 5_000);
    let deadline = Instant::now() + Duration::from_millis(clamped);
    let mut found = Vec::new();

    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        let wait = remaining.min(Duration::from_millis(120));
        match receiver.recv_timeout(wait) {
            Ok(ServiceEvent::ServiceResolved(info)) => {
                if let Some(host) = from_service_info(&info) {
                    found.push(host);
                }
            }
            Ok(_) => {}
            Err(_) => {}
        }
    }

    let _ = daemon.stop_browse(CAIRN_SERVICE_TYPE);
    let _ = daemon.shutdown();
    deduplicate_by_instance_id(found, &HashSet::new())
}

#[tauri::command]
pub async fn host_discover_lan(timeout_ms: Option<u64>) -> Result<Vec<DiscoveredLanHost>, String> {
    let ms = timeout_ms.unwrap_or(1_200);
    tokio::task::spawn_blocking(move || discover_lan_hosts_sync(ms))
        .await
        .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn parses_public_txt_metadata_and_prefers_non_loopback_ipv4() {
        let mut props = HashMap::new();
        props.insert("version".into(), "0.9.4".into());
        props.insert("hostName".into(), "studio-mini".into());
        props.insert("instanceId".into(), "env-abc-123".into());
        props.insert("port".into(), "8787".into());

        let addrs = vec![
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42)),
        ];
        let host = build_discovered_host(
            "Cairn._cairn._tcp.local.",
            "studio-mini.local.",
            &addrs,
            8787,
            &props,
        )
        .expect("should parse LAN host");

        assert_eq!(host.instance_id, "env-abc-123");
        assert_eq!(host.host_name, "studio-mini");
        assert_eq!(host.address, "192.168.1.42");
        assert_eq!(host.port, 8787);
        assert_eq!(host.url, "http://192.168.1.42:8787");
        assert_eq!(host.version.as_deref(), Some("0.9.4"));
        assert_eq!(host.source, "lan");
    }

    #[test]
    fn deduplicates_duplicate_and_tailscale_known_instance_ids() {
        let h1 = DiscoveredLanHost {
            instance_id: "env-1".into(),
            host_name: "tw-dev".into(),
            address: "192.168.1.10".into(),
            port: 8787,
            url: "http://192.168.1.10:8787".into(),
            version: Some("1.0.0".into()),
            source: "lan".into(),
        };
        let h1_dup = DiscoveredLanHost {
            address: "192.168.1.11".into(),
            url: "http://192.168.1.11:8787".into(),
            ..h1.clone()
        };
        let h2 = DiscoveredLanHost {
            instance_id: "env-2".into(),
            host_name: "mac-mini".into(),
            address: "192.168.1.20".into(),
            port: 8787,
            url: "http://192.168.1.20:8787".into(),
            version: Some("1.0.0".into()),
            source: "lan".into(),
        };

        let mut tailscale_known = HashSet::new();
        tailscale_known.insert("env-1".to_string());

        let deduped = deduplicate_by_instance_id(vec![h1, h1_dup, h2], &tailscale_known);
        assert_eq!(deduped.len(), 1);
        assert_eq!(deduped[0].instance_id, "env-2");
    }

    #[test]
    fn disables_when_cairn_mdns_is_zero() {
        assert!(!is_mdns_enabled_value(Some("0")));
        assert!(!is_mdns_enabled_value(Some("false")));
        assert!(!is_mdns_enabled_value(Some("OFF")));
        assert!(is_mdns_enabled_value(Some("1")));
        assert!(is_mdns_enabled_value(None));
    }
}
