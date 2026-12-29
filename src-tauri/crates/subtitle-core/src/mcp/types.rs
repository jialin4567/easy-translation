//! Track B MCP v2 共享类型：配置、状态 DTO、鉴权快照与脱敏纯函数。
//!
//! 本模块不依赖任何 GUI/Tauri 类型，供 `subtitle-core` 与后端 IPC 层复用。

use std::fmt;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};

/// MCP v2 默认监听端口。
pub const DEFAULT_MCP_PORT_V2: u16 = 8901;
/// MCP 监听端口下限（避开特权端口段）。
pub const MCP_PORT_MIN: u16 = 1024;
/// MCP v2 设置结构版本号。
pub const MCP_SETTINGS_SCHEMA_VERSION: u32 = 2;

/// MCP 服务的访问权限模式，支持运行时热切换而无需重启监听。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum McpAccessMode {
    /// 仅允许只读诊断工具。
    #[default]
    ReadOnly,
    /// 允许诊断与控制/写入工具。
    ReadWrite,
}

/// MCP 服务监听绑定模式。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpBindMode {
    /// 仅监听本机回环 `127.0.0.1`。
    #[default]
    LocalOnly,
    /// 绑定到指定网卡的精确 IP。
    InterfaceIp {
        #[serde(default)]
        ip: String,
    },
}

impl McpBindMode {
    /// 解析实际绑定 IP；拒绝空值、非法地址与通配地址（`0.0.0.0` / `::` / `::ffff:0.0.0.0`）。
    pub fn resolve_ip(&self) -> Result<IpAddr, String> {
        match self {
            Self::LocalOnly => Ok(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            Self::InterfaceIp { ip } => {
                let trimmed = ip.trim();
                if trimmed.is_empty() {
                    return Err("MCP 绑定 IP 不能为空".to_string());
                }
                let parsed: IpAddr = trimmed
                    .parse()
                    .map_err(|_| format!("MCP 绑定 IP 非法：{trimmed}"))?;
                if is_unspecified_ip(parsed) {
                    return Err("MCP 绑定 IP 不允许为通配地址（0.0.0.0 / ::）".to_string());
                }
                Ok(parsed)
            }
        }
    }
}

fn is_unspecified_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_unspecified(),
        IpAddr::V6(v6) => {
            v6.is_unspecified() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_unspecified())
        }
    }
}

/// MCP v2 持久化配置（不含 Token 字段）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct McpConfig {
    pub enabled: bool,
    pub bind_mode: McpBindMode,
    pub port: u16,
    pub access_mode: McpAccessMode,
}

impl Default for McpConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bind_mode: McpBindMode::LocalOnly,
            port: DEFAULT_MCP_PORT_V2,
            access_mode: McpAccessMode::ReadOnly,
        }
    }
}

impl McpConfig {
    /// 校验端口范围与绑定模式。
    pub fn validate(&self) -> Result<(), String> {
        if self.port < MCP_PORT_MIN {
            return Err(format!(
                "MCP 端口必须在 {MCP_PORT_MIN}..=65535 之间（当前为 {}）",
                self.port
            ));
        }
        self.bind_mode.resolve_ip().map(|_| ())
    }

    /// 解析实际监听 IP。
    pub fn resolve_bind_ip(&self) -> Result<IpAddr, String> {
        self.bind_mode.resolve_ip()
    }
}

/// MCP 服务生命周期状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum McpServerState {
    #[default]
    Disabled,
    Starting,
    Running,
    Stopping,
    Failed,
}

/// 工具目录条目（供状态 DTO 展示）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolCatalogItem {
    pub name: String,
    pub description: String,
    pub access: McpAccessMode,
}

/// MCP 服务运行状态 DTO（绝不包含 Token 明文）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpStatusDto {
    pub state: McpServerState,
    pub desired_config: McpConfig,
    pub effective_config: Option<McpConfig>,
    pub effective_listen_addr: Option<String>,
    pub access_mode: McpAccessMode,
    pub last_error: Option<String>,
    pub token_configured: bool,
    pub tool_count: usize,
    pub tools: Vec<McpToolCatalogItem>,
}

/// 专用 IPC 返回的 MCP Token DTO；`Debug` 始终脱敏。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTokenDto {
    pub token: String,
}

impl fmt::Debug for McpTokenDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("McpTokenDto")
            .field("token", &"[REDACTED]")
            .finish()
    }
}

/// 网络接口分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkInterfaceKind {
    Loopback,
    Tailscale,
    Lan,
    Other,
}

/// 可绑定网络接口条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterfaceDto {
    pub name: String,
    pub ip: String,
    pub kind: NetworkInterfaceKind,
    pub recommended: bool,
}

/// 外层共享的可原子替换鉴权快照句柄。
///
/// 每次请求只在该锁的极短临界区内克隆内部 `Arc`，随后即释放锁；
/// 更新 Token / 权限模式只需原子替换 `Arc<McpAuthSnapshot>`。
pub type McpAuthHandle = Arc<RwLock<Arc<McpAuthSnapshot>>>;

/// 不可变鉴权快照：请求处理期间始终使用同一份快照。
#[derive(Clone, PartialEq, Eq)]
pub struct McpAuthSnapshot {
    pub token: String,
    pub access_mode: McpAccessMode,
    /// 必须匹配的 `Host` header 白名单（ASCII 忽略大小写）。
    pub allowed_hosts: Vec<String>,
    /// 存在 `Origin` header 时必须命中的来源白名单（默认空表示一律拒绝浏览器来源）。
    pub allowed_origins: Vec<String>,
    /// 单调递增的鉴权快照代次；请求在提交工具前必须复核当前代次未变化。
    pub generation: u64,
}

impl fmt::Debug for McpAuthSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("McpAuthSnapshot")
            .field("token", &"<redacted>")
            .field("access_mode", &self.access_mode)
            .field("allowed_hosts", &self.allowed_hosts)
            .field("allowed_origins", &self.allowed_origins)
            .field("generation", &self.generation)
            .finish()
    }
}

impl McpAuthSnapshot {
    pub fn new(
        token: impl Into<String>,
        access_mode: McpAccessMode,
        allowed_hosts: Vec<String>,
    ) -> Self {
        Self {
            token: token.into(),
            access_mode,
            allowed_hosts,
            allowed_origins: Vec::new(),
            generation: 1,
        }
    }

    pub fn with_allowed_origins(mut self, allowed_origins: Vec<String>) -> Self {
        self.allowed_origins = allowed_origins;
        self
    }

    #[cfg(test)]
    pub fn with_generation(mut self, generation: u64) -> Self {
        self.generation = generation.max(1);
        self
    }
}

/// 原子热替换鉴权快照；新快照 `generation` 始终为旧代次 + 1。
///
/// 若旧代次已达 `u64::MAX`，返回错误且不修改句柄中现有快照。
pub fn replace_auth_snapshot(
    handle: &McpAuthHandle,
    mut snapshot: McpAuthSnapshot,
) -> Result<Arc<McpAuthSnapshot>, String> {
    let mut guard = handle
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let next_generation = guard
        .generation
        .checked_add(1)
        .ok_or_else(|| "MCP auth generation exhausted".to_string())?;
    snapshot.generation = next_generation;
    let next = Arc::new(snapshot);
    *guard = Arc::clone(&next);
    Ok(next)
}

/// 纯函数：将输入中任意非空 secret 子串替换为 `[REDACTED]`。
///
/// 收集原始输入上所有非空 secret 的匹配区间（含重叠匹配），合并严格重叠区间后
/// 按区间输出，不会二次扫描已写入的脱敏标记。
pub fn redact_secrets(input: &str, secrets: &[&str]) -> String {
    let mut unique: Vec<&str> = secrets.iter().copied().filter(|s| !s.is_empty()).collect();
    if unique.is_empty() {
        return input.to_string();
    }
    unique.sort_unstable();
    unique.dedup();

    let mut intervals: Vec<(usize, usize)> = Vec::new();
    for secret in unique {
        for (start, _) in input.char_indices() {
            if input[start..].starts_with(secret) {
                intervals.push((start, start + secret.len()));
            }
        }
    }
    if intervals.is_empty() {
        return input.to_string();
    }

    intervals.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(intervals.len());
    for (start, end) in intervals {
        if let Some(last) = merged.last_mut() {
            if start < last.1 {
                last.1 = last.1.max(end);
                continue;
            }
        }
        merged.push((start, end));
    }

    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    for (start, end) in merged {
        out.push_str(&input[cursor..start]);
        out.push_str("[REDACTED]");
        cursor = end;
    }
    out.push_str(&input[cursor..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_spec() {
        let config = McpConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.bind_mode, McpBindMode::LocalOnly);
        assert_eq!(config.port, DEFAULT_MCP_PORT_V2);
        assert_eq!(config.port, 8901);
        assert_eq!(config.access_mode, McpAccessMode::ReadOnly);
        assert_eq!(MCP_PORT_MIN, 1024);
        assert_eq!(MCP_SETTINGS_SCHEMA_VERSION, 2);
        assert_eq!(McpAccessMode::default(), McpAccessMode::ReadOnly);
        assert_eq!(McpBindMode::default(), McpBindMode::LocalOnly);
        assert_eq!(McpServerState::default(), McpServerState::Disabled);
    }

    #[test]
    fn config_serde_uses_camel_case_fields_and_snake_case_enums() {
        let config = McpConfig {
            enabled: true,
            bind_mode: McpBindMode::InterfaceIp {
                ip: "192.168.1.20".into(),
            },
            port: 8902,
            access_mode: McpAccessMode::ReadWrite,
        };
        let json = serde_json::to_value(&config).unwrap();
        assert_eq!(json["enabled"], true);
        assert_eq!(json["bindMode"]["kind"], "interface_ip");
        assert_eq!(json["bindMode"]["ip"], "192.168.1.20");
        assert_eq!(json["port"], 8902);
        assert_eq!(json["accessMode"], "read_write");

        let parsed: McpConfig = serde_json::from_value(serde_json::json!({
            "port": 9000,
            "bindMode": { "kind": "local_only" }
        }))
        .unwrap();
        assert_eq!(parsed.port, 9000);
        assert_eq!(parsed.bind_mode, McpBindMode::LocalOnly);
        assert!(!parsed.enabled);
        assert_eq!(parsed.access_mode, McpAccessMode::ReadOnly);

        let defaulted: McpConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(defaulted, McpConfig::default());
        assert_eq!(
            serde_json::to_string(&McpBindMode::LocalOnly).unwrap(),
            r#"{"kind":"local_only"}"#
        );
    }

    #[test]
    fn config_validation_rejects_privileged_ports_and_bad_bind_mode() {
        let mut config = McpConfig::default();
        assert!(config.validate().is_ok());
        assert_eq!(
            config.resolve_bind_ip().unwrap(),
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        );

        config.port = MCP_PORT_MIN - 1;
        assert!(config.validate().is_err());

        config.port = MCP_PORT_MIN;
        assert!(config.validate().is_ok());

        for ip in ["", "   ", "not-an-ip", "0.0.0.0", "::", "::ffff:0.0.0.0"] {
            config.bind_mode = McpBindMode::InterfaceIp { ip: ip.into() };
            assert!(
                config.resolve_bind_ip().is_err(),
                "bind ip should be rejected: {ip:?}"
            );
            assert!(config.validate().is_err());
        }

        config.bind_mode = McpBindMode::InterfaceIp {
            ip: " 192.168.1.20 ".into(),
        };
        assert_eq!(
            config.resolve_bind_ip().unwrap(),
            "192.168.1.20".parse::<IpAddr>().unwrap()
        );
        assert!(config.validate().is_ok());

        config.bind_mode = McpBindMode::InterfaceIp {
            ip: "fe80::1".into(),
        };
        assert!(config.validate().is_ok());
    }

    #[test]
    fn status_and_catalog_dto_serde_is_camel_case() {
        let status = McpStatusDto {
            state: McpServerState::Running,
            desired_config: McpConfig::default(),
            effective_config: Some(McpConfig::default()),
            effective_listen_addr: Some("127.0.0.1:8901".into()),
            access_mode: McpAccessMode::ReadWrite,
            last_error: None,
            token_configured: true,
            tool_count: 1,
            tools: vec![McpToolCatalogItem {
                name: "ping".into(),
                description: "health check".into(),
                access: McpAccessMode::ReadOnly,
            }],
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["state"], "running");
        assert!(json["desiredConfig"].is_object());
        assert_eq!(json["desiredConfig"]["bindMode"]["kind"], "local_only");
        assert_eq!(json["effectiveListenAddr"], "127.0.0.1:8901");
        assert_eq!(json["accessMode"], "read_write");
        assert_eq!(json["tokenConfigured"], true);
        assert_eq!(json["toolCount"], 1);
        assert_eq!(json["tools"][0]["access"], "read_only");
        let back: McpStatusDto = serde_json::from_value(json).unwrap();
        assert_eq!(back, status);

        for (state, expected) in [
            (McpServerState::Disabled, "disabled"),
            (McpServerState::Starting, "starting"),
            (McpServerState::Running, "running"),
            (McpServerState::Stopping, "stopping"),
            (McpServerState::Failed, "failed"),
        ] {
            assert_eq!(
                serde_json::to_string(&state).unwrap(),
                format!("\"{expected}\"")
            );
        }
    }

    #[test]
    fn token_and_auth_snapshot_debug_redact_token() {
        let dto = McpTokenDto {
            token: "super-secret-token".into(),
        };
        let rendered = format!("{dto:?}");
        assert!(!rendered.contains("super-secret-token"));
        assert!(rendered.contains("[REDACTED]"));
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["token"], "super-secret-token");

        let snapshot = McpAuthSnapshot::new(
            "another-secret-token",
            McpAccessMode::ReadOnly,
            vec!["127.0.0.1:8901".into()],
        );
        assert_eq!(snapshot.allowed_origins, Vec::<String>::new());
        assert_eq!(snapshot.generation, 1);
        let rendered = format!("{snapshot:?}");
        assert!(!rendered.contains("another-secret-token"));
        assert!(rendered.contains("<redacted>"));
    }

    #[test]
    fn replace_auth_snapshot_monotonically_increments_generation() {
        let handle: McpAuthHandle = Arc::new(RwLock::new(Arc::new(McpAuthSnapshot::new(
            "token-1",
            McpAccessMode::ReadOnly,
            vec!["127.0.0.1:8901".into()],
        ))));
        let first = replace_auth_snapshot(
            &handle,
            McpAuthSnapshot::new("token-2", McpAccessMode::ReadWrite, vec![]),
        )
        .unwrap();
        assert_eq!(first.generation, 2);
        assert_eq!(first.token, "token-2");

        // 调用方注入的 generation 会被忽略，始终严格从当前代次 +1。
        let second = replace_auth_snapshot(
            &handle,
            McpAuthSnapshot::new("token-3", McpAccessMode::ReadOnly, vec![]).with_generation(1),
        )
        .unwrap();
        assert_eq!(second.generation, 3);

        let third = replace_auth_snapshot(
            &handle,
            McpAuthSnapshot::new("token-4", McpAccessMode::ReadOnly, vec![]).with_generation(99),
        )
        .unwrap();
        assert_eq!(third.generation, 4);
        assert_eq!(handle.read().unwrap().generation, 4);
    }

    #[test]
    fn redact_secrets_replaces_all_non_empty_secrets() {
        assert_eq!(
            redact_secrets("token=abc123 and Bearer xyz789", &["", "abc123", "xyz789"]),
            "token=[REDACTED] and Bearer [REDACTED]"
        );
        assert_eq!(redact_secrets("no secrets here", &[]), "no secrets here");
        assert_eq!(redact_secrets("no secrets here", &[""]), "no secrets here");
        // 重叠密钥优先匹配更长者，且不会二次替换标记。
        assert_eq!(redact_secrets("abcdef", &["abc", "abcdef"]), "[REDACTED]");
        assert_eq!(
            redact_secrets("value=supersecret", &["supersecret", "REDACTED"]),
            "value=[REDACTED]"
        );
        // 多字节字符边界保持完整。
        assert_eq!(
            redact_secrets("密钥=尾巴尾巴", &["尾巴"]),
            "密钥=[REDACTED][REDACTED]"
        );
        // 重叠匹配必须合并为完整脱敏区间，不能留下未脱敏尾部。
        assert_eq!(redact_secrets("abcdef", &["abc", "bcdef"]), "[REDACTED]");
        assert_eq!(
            redact_secrets("甲乙丙丁", &["甲乙", "乙丙"]),
            "[REDACTED]丁"
        );
        assert_eq!(redact_secrets("aaa", &["aa"]), "[REDACTED]");
        // 相邻但不重叠的密钥各自保留独立标记。
        assert_eq!(
            redact_secrets("abcdef", &["abc", "def"]),
            "[REDACTED][REDACTED]"
        );
    }

    #[test]
    fn generation_overflow_is_rejected_without_overwriting() {
        let handle: McpAuthHandle = Arc::new(RwLock::new(Arc::new(
            McpAuthSnapshot::new("token-max", McpAccessMode::ReadOnly, vec![])
                .with_generation(u64::MAX),
        )));
        let original = handle.read().unwrap().clone();
        let error = replace_auth_snapshot(
            &handle,
            McpAuthSnapshot::new("token-new", McpAccessMode::ReadWrite, vec![]),
        )
        .unwrap_err();
        assert_eq!(error, "MCP auth generation exhausted");
        let current = handle.read().unwrap().clone();
        assert!(Arc::ptr_eq(&original, &current));
        assert_eq!(current.token, "token-max");
        assert_eq!(current.generation, u64::MAX);

        let handle: McpAuthHandle = Arc::new(RwLock::new(Arc::new(
            McpAuthSnapshot::new("token-max-1", McpAccessMode::ReadOnly, vec![])
                .with_generation(u64::MAX - 1),
        )));
        let published = replace_auth_snapshot(
            &handle,
            McpAuthSnapshot::new("token-max-published", McpAccessMode::ReadOnly, vec![]),
        )
        .unwrap();
        assert_eq!(published.generation, u64::MAX);
        assert_eq!(published.token, "token-max-published");
        assert!(Arc::ptr_eq(&published, &handle.read().unwrap().clone()));

        let error = replace_auth_snapshot(
            &handle,
            McpAuthSnapshot::new("token-second-max", McpAccessMode::ReadWrite, vec![]),
        )
        .unwrap_err();
        assert_eq!(error, "MCP auth generation exhausted");
        let current = handle.read().unwrap().clone();
        assert!(Arc::ptr_eq(&published, &current));
        assert_eq!(current.generation, u64::MAX);
        assert_eq!(current.token, "token-max-published");
    }
}
