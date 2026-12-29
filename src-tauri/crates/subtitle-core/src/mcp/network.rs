//! MCP 监听地址网卡枚举：仅 IPv4，分类 Loopback / Tailscale / RFC1918 LAN / Other。

use std::collections::HashSet;
use std::net::Ipv4Addr;

use super::types::{NetworkInterfaceDto, NetworkInterfaceKind};

/// 枚举本机可用于 MCP 监听的 IPv4 网卡地址；枚举失败时降级为仅回环地址。
pub fn list_network_interfaces() -> Result<Vec<NetworkInterfaceDto>, String> {
    Ok(list_network_interfaces_with(if_addrs::get_if_addrs))
}

fn list_network_interfaces_with<F>(enumerate: F) -> Vec<NetworkInterfaceDto>
where
    F: FnOnce() -> std::io::Result<Vec<if_addrs::Interface>>,
{
    let interfaces = match enumerate() {
        Ok(interfaces) => interfaces,
        Err(_) => return loopback_fallback_interfaces(),
    };
    let mut raw = Vec::new();
    for interface in interfaces {
        if let if_addrs::IfAddr::V4(v4) = interface.addr {
            raw.push((interface.name, v4.ip));
        }
    }
    classify_and_sort_interfaces(&raw)
}

fn loopback_fallback_interfaces() -> Vec<NetworkInterfaceDto> {
    vec![loopback_dto()]
}

fn loopback_dto() -> NetworkInterfaceDto {
    NetworkInterfaceDto {
        name: "lo".to_string(),
        ip: Ipv4Addr::LOCALHOST.to_string(),
        kind: NetworkInterfaceKind::Loopback,
        recommended: false,
    }
}

/// 纯函数：过滤不可绑定地址、按 IP 去重、分类并稳定排序，保底包含 `127.0.0.1`。
pub fn classify_and_sort_interfaces(interfaces: &[(String, Ipv4Addr)]) -> Vec<NetworkInterfaceDto> {
    let mut seen = HashSet::new();
    let mut entries: Vec<(u8, Ipv4Addr, NetworkInterfaceDto)> = Vec::new();

    for (name, ip) in interfaces {
        if ip.is_unspecified() || ip.is_link_local() {
            continue;
        }
        if !seen.insert(*ip) {
            continue;
        }
        let (kind, recommended) = classify_ipv4(*ip);
        entries.push((
            sort_priority(kind),
            *ip,
            NetworkInterfaceDto {
                name: name.clone(),
                ip: ip.to_string(),
                kind,
                recommended,
            },
        ));
    }

    if !seen.contains(&Ipv4Addr::LOCALHOST) {
        entries.push((
            sort_priority(NetworkInterfaceKind::Loopback),
            Ipv4Addr::LOCALHOST,
            loopback_dto(),
        ));
    }

    entries.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then_with(|| left.1.cmp(&right.1))
            .then_with(|| left.2.name.cmp(&right.2.name))
    });
    entries.into_iter().map(|(_, _, dto)| dto).collect()
}

fn classify_ipv4(ip: Ipv4Addr) -> (NetworkInterfaceKind, bool) {
    if ip.is_loopback() {
        (NetworkInterfaceKind::Loopback, false)
    } else if is_tailscale_ipv4(ip) {
        (NetworkInterfaceKind::Tailscale, true)
    } else if is_rfc1918_ipv4(ip) {
        (NetworkInterfaceKind::Lan, false)
    } else {
        (NetworkInterfaceKind::Other, false)
    }
}

fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    let [first, second, _, _] = ip.octets();
    first == 100 && (64..=127).contains(&second)
}

fn is_rfc1918_ipv4(ip: Ipv4Addr) -> bool {
    let [first, second, _, _] = ip.octets();
    first == 10 || (first == 172 && (16..=31).contains(&second)) || (first == 192 && second == 168)
}

fn sort_priority(kind: NetworkInterfaceKind) -> u8 {
    match kind {
        NetworkInterfaceKind::Loopback => 0,
        NetworkInterfaceKind::Tailscale => 1,
        NetworkInterfaceKind::Lan => 2,
        NetworkInterfaceKind::Other => 3,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ips(result: &[NetworkInterfaceDto]) -> Vec<&str> {
        result.iter().map(|item| item.ip.as_str()).collect()
    }

    #[test]
    fn classify_and_sort_interfaces_filters_dedups_and_classifies() {
        let input = vec![
            ("lan192-dup".to_string(), "192.168.1.10".parse().unwrap()),
            ("unspec".to_string(), "0.0.0.0".parse().unwrap()),
            ("tailscale0".to_string(), "100.64.0.1".parse().unwrap()),
            ("lan172-out".to_string(), "172.32.0.1".parse().unwrap()),
            ("linklocal".to_string(), "169.254.1.2".parse().unwrap()),
            ("lan10".to_string(), "10.0.0.5".parse().unwrap()),
            ("lan192".to_string(), "192.168.1.10".parse().unwrap()),
            (
                "tailscale-low".to_string(),
                "100.63.255.255".parse().unwrap(),
            ),
            ("lan172".to_string(), "172.16.0.1".parse().unwrap()),
            ("tailscale1".to_string(), "100.127.255.254".parse().unwrap()),
            ("tailscale-out".to_string(), "100.128.0.1".parse().unwrap()),
            ("lan172-hi".to_string(), "172.31.255.254".parse().unwrap()),
            ("lo".to_string(), "127.0.0.1".parse().unwrap()),
        ];

        let result = classify_and_sort_interfaces(&input);
        let listed = ips(&result);

        assert_eq!(result.first().unwrap().ip, "127.0.0.1");
        assert_eq!(result[0].kind, NetworkInterfaceKind::Loopback);
        assert!(!result[0].recommended);

        assert!(!listed.contains(&"0.0.0.0"));
        assert!(!listed.contains(&"169.254.1.2"));
        assert_eq!(listed.iter().filter(|ip| **ip == "192.168.1.10").count(), 1);

        let find = |ip: &str| result.iter().find(|item| item.ip == ip).unwrap();
        assert_eq!(find("192.168.1.10").name, "lan192-dup");
        assert_eq!(find("192.168.1.10").kind, NetworkInterfaceKind::Lan);
        assert_eq!(find("10.0.0.5").kind, NetworkInterfaceKind::Lan);
        assert_eq!(find("172.16.0.1").kind, NetworkInterfaceKind::Lan);
        assert_eq!(find("172.31.255.254").kind, NetworkInterfaceKind::Lan);
        assert_eq!(find("172.32.0.1").kind, NetworkInterfaceKind::Other);
        assert_eq!(find("100.64.0.1").kind, NetworkInterfaceKind::Tailscale);
        assert!(find("100.64.0.1").recommended);
        assert_eq!(
            find("100.127.255.254").kind,
            NetworkInterfaceKind::Tailscale
        );
        assert!(find("100.127.255.254").recommended);
        assert_eq!(find("100.63.255.255").kind, NetworkInterfaceKind::Other);
        assert!(!find("100.63.255.255").recommended);
        assert_eq!(find("100.128.0.1").kind, NetworkInterfaceKind::Other);
        assert!(!find("100.128.0.1").recommended);

        // 排序：loopback 在前，随后 Tailscale（推荐项），再 LAN，最后 Other。
        let positions = [
            listed.iter().position(|ip| *ip == "100.64.0.1").unwrap(),
            listed.iter().position(|ip| *ip == "192.168.1.10").unwrap(),
            listed.iter().position(|ip| *ip == "172.32.0.1").unwrap(),
        ];
        assert!(positions[0] < positions[1] && positions[1] < positions[2]);
    }

    #[test]
    fn classify_and_sort_interfaces_always_includes_loopback_first() {
        let input = vec![
            ("tailscale0".to_string(), "100.64.0.9".parse().unwrap()),
            ("eth0".to_string(), "192.168.0.2".parse().unwrap()),
        ];
        let result = classify_and_sort_interfaces(&input);
        assert_eq!(result[0].ip, "127.0.0.1");
        assert_eq!(result[0].kind, NetworkInterfaceKind::Loopback);
        assert_eq!(result[1].ip, "100.64.0.9");
        assert_eq!(result[1].kind, NetworkInterfaceKind::Tailscale);
        assert!(result[1].recommended);
        assert_eq!(result[2].ip, "192.168.0.2");
    }

    #[test]
    fn classify_and_sort_interfaces_is_deterministic_across_input_order() {
        let forward = vec![
            ("eth1".to_string(), "192.168.1.20".parse().unwrap()),
            ("eth0".to_string(), "192.168.1.3".parse().unwrap()),
            ("tailscale0".to_string(), "100.64.0.2".parse().unwrap()),
            ("eth2".to_string(), "192.168.1.20".parse().unwrap()),
        ];
        let reversed: Vec<_> = forward.iter().rev().cloned().collect();
        let first = classify_and_sort_interfaces(&forward);
        let second = classify_and_sort_interfaces(&reversed);
        let second_ips = ips(&second);
        let first_ips = ips(&first);
        assert_eq!(
            first_ips,
            vec!["127.0.0.1", "100.64.0.2", "192.168.1.3", "192.168.1.20"]
        );
        // 重复 IP 保留先出现的名称，而排序按类别 → IP → 名称稳定确定。
        assert_eq!(first_ips, second_ips);
        assert_eq!(
            first.iter().find(|d| d.ip == "192.168.1.20").unwrap().name,
            "eth1"
        );
        assert_eq!(
            second.iter().find(|d| d.ip == "192.168.1.20").unwrap().name,
            "eth2"
        );
        // 同类别内按 IP 升序，不同网卡名不会打乱 IP 顺序。
        assert_eq!(first[2].ip, "192.168.1.3");
        assert_eq!(first[3].ip, "192.168.1.20");
    }

    #[test]
    fn classify_and_sort_interfaces_handles_empty_and_boundary_addresses() {
        let result = classify_and_sort_interfaces(&[]);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].ip, "127.0.0.1");
        assert_eq!(result[0].kind, NetworkInterfaceKind::Loopback);
        assert!(!result[0].recommended);

        let boundary = vec![
            ("a".to_string(), "172.15.255.255".parse().unwrap()),
            ("b".to_string(), "172.16.0.0".parse().unwrap()),
            ("c".to_string(), "100.63.255.255".parse().unwrap()),
            ("d".to_string(), "100.64.0.0".parse().unwrap()),
            ("e".to_string(), "10.255.255.255".parse().unwrap()),
            ("f".to_string(), "192.168.255.255".parse().unwrap()),
            ("g".to_string(), "8.8.8.8".parse().unwrap()),
            ("h".to_string(), "169.254.255.255".parse().unwrap()),
            ("i".to_string(), "127.255.255.254".parse().unwrap()),
        ];
        let result = classify_and_sort_interfaces(&boundary);
        let find = |ip: &str| result.iter().find(|item| item.ip == ip).unwrap();
        assert_eq!(find("172.15.255.255").kind, NetworkInterfaceKind::Other);
        assert_eq!(find("172.16.0.0").kind, NetworkInterfaceKind::Lan);
        assert_eq!(find("100.63.255.255").kind, NetworkInterfaceKind::Other);
        assert_eq!(find("100.64.0.0").kind, NetworkInterfaceKind::Tailscale);
        assert!(find("100.64.0.0").recommended);
        assert_eq!(find("10.255.255.255").kind, NetworkInterfaceKind::Lan);
        assert_eq!(find("192.168.255.255").kind, NetworkInterfaceKind::Lan);
        assert_eq!(find("8.8.8.8").kind, NetworkInterfaceKind::Other);
        assert!(!ips(&result).contains(&"169.254.255.255"));
        assert_eq!(find("127.255.255.254").kind, NetworkInterfaceKind::Loopback);
        // 127.0.0.1 缺失时自动补齐，且只补一次。
        assert_eq!(
            result.iter().filter(|item| item.ip == "127.0.0.1").count(),
            1
        );
    }

    fn interface_v4(name: &str, ip: &str) -> if_addrs::Interface {
        if_addrs::Interface {
            name: name.to_string(),
            addr: if_addrs::IfAddr::V4(if_addrs::Ifv4Addr {
                ip: ip.parse().unwrap(),
                netmask: "255.255.255.0".parse().unwrap(),
                prefixlen: 24,
                broadcast: None,
            }),
            index: None,
            #[cfg(windows)]
            adapter_name: String::new(),
        }
    }

    #[test]
    fn list_network_interfaces_with_falls_back_to_single_loopback_on_error_or_filtered_list() {
        let errored = list_network_interfaces_with(|| {
            Err(std::io::Error::other("simulated getifaddrs failure"))
        });
        assert_eq!(errored.len(), 1);
        assert_eq!(errored[0].ip, "127.0.0.1");
        assert_eq!(errored[0].kind, NetworkInterfaceKind::Loopback);
        assert!(!errored[0].recommended);

        let filtered = list_network_interfaces_with(|| {
            Ok(vec![
                interface_v4("unspec", "0.0.0.0"),
                interface_v4("linklocal", "169.254.1.2"),
            ])
        });
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].ip, "127.0.0.1");
        assert_eq!(filtered[0].kind, NetworkInterfaceKind::Loopback);
        assert!(!filtered[0].recommended);

        let normal = list_network_interfaces_with(|| {
            Ok(vec![
                interface_v4("eth0", "192.168.1.30"),
                interface_v4("tailscale0", "100.64.0.8"),
            ])
        });
        assert_eq!(
            ips(&normal),
            vec!["127.0.0.1", "100.64.0.8", "192.168.1.30"]
        );
    }

    #[test]
    fn network_interface_dtos_serialize_camel_case_and_snake_case_kind() {
        let dto = NetworkInterfaceDto {
            name: "tailscale0".into(),
            ip: "100.64.0.1".into(),
            kind: NetworkInterfaceKind::Tailscale,
            recommended: true,
        };
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["name"], "tailscale0");
        assert_eq!(json["ip"], "100.64.0.1");
        assert_eq!(json["kind"], "tailscale");
        assert_eq!(json["recommended"], true);
        let back: NetworkInterfaceDto = serde_json::from_value(json).unwrap();
        assert_eq!(back, dto);
        for (kind, expected) in [
            (NetworkInterfaceKind::Loopback, "loopback"),
            (NetworkInterfaceKind::Tailscale, "tailscale"),
            (NetworkInterfaceKind::Lan, "lan"),
            (NetworkInterfaceKind::Other, "other"),
        ] {
            assert_eq!(
                serde_json::to_string(&kind).unwrap(),
                format!("\"{expected}\"")
            );
        }
    }
}
