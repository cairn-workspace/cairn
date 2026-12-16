use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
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

fn is_ghost_ipv4(v4: &Ipv4Addr) -> bool {
    let [a, b, _, _] = v4.octets();
    a == 0 || a == 127 || (a == 198 && (b == 18 || b == 19))
}

pub fn is_mdns_ghost_ip(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_ghost_ipv4(v4),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.to_ipv4_mapped().is_some_and(|v4| is_ghost_ipv4(&v4))
        }
    }
}

fn is_ghost_host_name(host: &str) -> bool {
    let bare = host
        .trim()
        .trim_end_matches('.')
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if bare.is_empty() || bare == "localhost" || bare.ends_with(".localhost") {
        return true;
    }
    bare.split('%')
        .next()
        .and_then(|literal| literal.parse::<IpAddr>().ok())
        .is_some_and(|ip| is_mdns_ghost_ip(&ip))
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
        .filter(|ip| !is_mdns_ghost_ip(ip))
        .find(|ip| ip.is_ipv4())
        .or_else(|| addresses.iter().find(|ip| !is_mdns_ghost_ip(ip)))
        .map(|ip| ip.to_string())
        .or_else(|| {
            let clean = hostname.trim_end_matches('.').trim();
            if is_ghost_host_name(clean) {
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
    use std::net::{Ipv4Addr, Ipv6Addr};

    fn ip(text: &str) -> IpAddr {
        text.parse().expect("valid ip literal")
    }

    fn lan_props() -> HashMap<String, String> {
        let mut props = HashMap::new();
        props.insert("instanceId".into(), "env-ghost".into());
        props.insert("hostName".into(), "peer".into());
        props
    }

    #[test]
    fn classifies_loopback_unspecified_and_fake_ip_as_ghost() {
        for ghost in [
            "127.0.0.1",
            "127.255.255.254",
            "0.0.0.0",
            "0.1.2.3",
            "198.18.0.1",
            "198.18.255.255",
            "198.19.0.0",
            "198.19.255.254",
            "::1",
            "::",
            "::ffff:127.0.0.1",
            "::ffff:198.18.0.1",
            "::ffff:c612:1",
            "::ffff:0.0.0.0",
        ] {
            assert!(is_mdns_ghost_ip(&ip(ghost)), "{ghost} should be a ghost");
        }
        for lan in [
            "192.168.1.42",
            "10.0.0.5",
            "172.16.3.4",
            "198.17.255.255",
            "198.20.0.1",
            "1.0.0.1",
            "100.83.149.60",
            "fe80::2",
            "fd7a:115c:a1e0::3b3a:953f",
            "::ffff:192.168.1.42",
            "::2",
        ] {
            assert!(!is_mdns_ghost_ip(&ip(lan)), "{lan} should stay routable");
        }
    }

    #[test]
    fn prefers_lan_ipv4_over_fake_ip_and_unspecified_addresses() {
        let addrs = vec![ip("198.18.0.1"), ip("0.0.0.0"), ip("192.168.1.42")];
        let host = build_discovered_host(
            "Cairn._cairn._tcp.local.",
            "peer.local.",
            &addrs,
            8787,
            &lan_props(),
        )
        .expect("LAN address should win");
        assert_eq!(host.address, "192.168.1.42");
        assert_eq!(host.url, "http://192.168.1.42:8787");
    }

    #[test]
    fn falls_back_to_routable_ipv6_when_only_fake_ip_ipv4_is_announced() {
        let addrs = vec![
            ip("198.19.0.2"),
            ip("::ffff:198.18.0.3"),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            ip("fe80::9"),
        ];
        let host = build_discovered_host(
            "Cairn._cairn._tcp.local.",
            "peer.local.",
            &addrs,
            8787,
            &lan_props(),
        )
        .expect("routable IPv6 should win");
        assert_eq!(host.address, "fe80::9");
        assert_eq!(host.url, "http://[fe80::9]:8787");
    }

    #[test]
    fn rejects_ghost_only_announcements() {
        let cases: Vec<(Vec<IpAddr>, &str)> = vec![
            (vec![ip("127.0.0.1")], "localhost."),
            (vec![ip("::1")], "localhost."),
            (vec![], "localhost."),
            (vec![], "tw-dev.localhost."),
            (vec![ip("198.18.0.1")], ""),
            (vec![ip("198.19.255.254")], "198.18.0.9."),
            (vec![ip("::ffff:198.18.0.1")], "0.0.0.0"),
            (vec![ip("0.0.0.0"), ip("::")], "[::]"),
            (vec![], "127.0.0.1"),
        ];
        for (addrs, hostname) in cases {
            assert_eq!(
                build_discovered_host(
                    "Cairn._cairn._tcp.local.",
                    hostname,
                    &addrs,
                    8787,
                    &lan_props(),
                ),
                None,
                "{addrs:?} / {hostname:?} must not surface a ghost host"
            );
        }
    }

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
