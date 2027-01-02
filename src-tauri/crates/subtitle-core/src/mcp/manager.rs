//! Track B MCP v2 生命周期管理器。
//!
//! 所有生命周期变更（启动、应用配置、Token 轮换、停服）均由同一把 `op_lock`
//! 串行执行；状态与 Token 使用短锁读取，状态回调始终在释放内部锁之后触发。
//! 持久化设置版本升级为 v2（独立 `mcp_token` 文件保存 Token），并通过
//! `mcp_revocation_guard.json` 在写盘失败时提供跨重启撤权保护。

use std::fs::{self, File, OpenOptions};
#[cfg(test)]
use std::future::Future;
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
#[cfg(test)]
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

use super::auth::default_allowed_hosts;
use super::protocol;
use super::server::{McpHttpServerContext, McpServerControlHandle, RunningMcpHttpServer};
use super::token_store;
use super::types::{
    self, McpAccessMode, McpAuthHandle, McpAuthSnapshot, McpBindMode, McpConfig, McpPermissions,
    McpServerState, McpStatusDto, McpTokenDto, DEFAULT_MCP_PORT_V2, MCP_PORT_MIN,
    MCP_SETTINGS_SCHEMA_VERSION,
};
use super::{McpContext, MCP_SETTINGS_FILE};

/// 跨重启撤权守护记录文件名。
pub const MCP_REVOCATION_GUARD_FILE: &str = "mcp_revocation_guard.json";
/// 停服与切换时的默认优雅等待上限。
pub const MCP_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

const TOKEN_REVOKED_DIAGNOSTIC: &str =
    "上次 MCP Token 轮换未能持久化，旧 Token 已撤权；请重新轮换 Token 并确认落盘后再启用 MCP。";

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// GUI 无关的状态变更回调；只在内部锁释放后调用。
pub type McpStatusCallback = Arc<dyn Fn(McpStatusDto) + Send + Sync>;

/// 跨重启撤权守护记录（v3）：任何写盘失败都保守阻断旧权限/旧 Token/旧目录白名单恢复。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRevocationGuard {
    /// 为 false 时禁止下次启动自动启用 MCP。
    pub enabled: bool,
    /// 允许的权限位上限（与配置按位 AND）。
    pub permissions: McpPermissions,
    /// 允许目录白名单上限；`None` 表示不限制，`Some([])` 表示全部禁止。
    pub allowed_directories: Option<Vec<String>>,
    pub token_revoked_unpersisted: bool,
}

impl Default for McpRevocationGuard {
    fn default() -> Self {
        Self {
            enabled: true,
            permissions: McpPermissions::all(),
            allowed_directories: None,
            token_revoked_unpersisted: false,
        }
    }
}

impl<'de> Deserialize<'de> for McpRevocationGuard {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = serde_json::Value::deserialize(deserializer)?;
        Ok(Self::from_value(&value))
    }
}

impl McpRevocationGuard {
    pub fn conservative() -> Self {
        Self {
            enabled: false,
            permissions: McpPermissions::deny_all(),
            allowed_directories: Some(Vec::new()),
            token_revoked_unpersisted: true,
        }
    }

    /// 读取 v3 或旧版 v2 守护文件内容；任何缺字段/类型错误均按最保守值处理。
    fn from_value(value: &serde_json::Value) -> Self {
        let Some(map) = value.as_object() else {
            return Self::conservative();
        };
        let has_v3_key = map.contains_key("enabled")
            || map.contains_key("permissions")
            || map.contains_key("allowedDirectories");
        let has_v2_key =
            map.contains_key("disableOnStartup") || map.contains_key("forceReadOnly");
        if has_v2_key && has_v3_key {
            // 混合格式无法判定真实意图，按损坏记录保守 fail-closed。
            return Self::conservative();
        }
        if has_v2_key && !has_v3_key {
            let Some(disable_on_startup) = map.get("disableOnStartup").and_then(|v| v.as_bool())
            else {
                return Self::conservative();
            };
            let Some(_force_read_only) = map.get("forceReadOnly").and_then(|v| v.as_bool()) else {
                return Self::conservative();
            };
            let Some(token_revoked) = map
                .get("tokenRevokedUnpersisted")
                .and_then(|v| v.as_bool())
            else {
                return Self::conservative();
            };
            // v2 守护文件无法表达细粒度权限：只保留 read_info，其余档位一律 fail-closed。
            return Self {
                enabled: !disable_on_startup,
                permissions: McpPermissions::from_legacy_access_mode(McpAccessMode::ReadOnly),
                allowed_directories: Some(Vec::new()),
                token_revoked_unpersisted: token_revoked,
            };
        }
        if !has_v3_key {
            return Self::conservative();
        }
        let Some(enabled) = map.get("enabled").and_then(|v| v.as_bool()) else {
            return Self::conservative();
        };
        let Some(permissions_value) = map.get("permissions") else {
            return Self::conservative();
        };
        let Ok(permissions) = serde_json::from_value::<McpPermissions>(permissions_value.clone())
        else {
            return Self::conservative();
        };
        let allowed_directories = match map.get("allowedDirectories") {
            Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::Array(items)) => {
                let mut dirs = Vec::with_capacity(items.len());
                for item in items {
                    let Some(dir) = item.as_str() else {
                        return Self::conservative();
                    };
                    dirs.push(dir.to_string());
                }
                Some(dirs)
            }
            _ => return Self::conservative(),
        };
        let Some(token_revoked_unpersisted) = map
            .get("tokenRevokedUnpersisted")
            .and_then(|v| v.as_bool())
        else {
            return Self::conservative();
        };
        Self {
            enabled,
            permissions,
            allowed_directories,
            token_revoked_unpersisted,
        }
    }

    pub fn merge(&mut self, other: &Self) {
        self.enabled &= other.enabled;
        self.permissions = self.permissions.intersect(other.permissions);
        self.allowed_directories = match (self.allowed_directories.take(), &other.allowed_directories) {
            (Some(left), Some(right)) => Some(intersect_strings(&left, right)),
            (Some(left), None) => Some(left),
            (None, Some(right)) => Some(right.clone()),
            (None, None) => None,
        };
        self.token_revoked_unpersisted |= other.token_revoked_unpersisted;
    }

    fn is_identity(&self) -> bool {
        *self == Self::default()
    }
}

pub fn revocation_guard_path(data_dir: &Path) -> PathBuf {
    data_dir.join(MCP_REVOCATION_GUARD_FILE)
}

fn read_regular_file_no_follow(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let Some(mut file) = token_store::open_read_no_follow_if_exists_with_label(path, "目标文件")?
    else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|err| format!("读取文件失败：{err}"))?;
    Ok(Some(bytes))
}

fn sync_directory(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let handle = File::open(dir)?;
        handle.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}

fn atomic_write_private_file(dir: &Path, file_name: &str, bytes: &[u8]) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|err| format!("创建数据目录失败：{err}"))?;
    let target = dir.join(file_name);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            token_store::ensure_regular_file_target_with_label(&target, &meta, "写入目标")?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("检查写入目标失败：{err}")),
    }

    let temp_path = dir.join(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let write_result = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("写入临时文件失败（尚未替换目标）：{err}"));
    }
    if let Err(err) = fs::rename(&temp_path, &target) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("替换目标文件失败（尚未替换目标）：{err}"));
    }
    sync_directory(dir).map_err(|err| format!("目标文件已替换，但目录持久性未确认：{err}"))?;
    Ok(())
}

/// 仅用于 Windows 旧版 v1.3.0 持久化配置/守护记录兼容的身份键：
/// 将安全的 `\\?\F:\...` 化简为 `F:\...`，使旧格式与新版规范化结果保持比较一致。
#[cfg(any(windows, test))]
fn windows_allowed_directory_identity(dir: &str) -> String {
    super::fs_policy::simplify_windows_verbatim_path(dir)
}

/// 目录白名单字符串的身份归一化键。
///
/// 仅在 Windows 上对 verbatim 路径做简化；Unix/macOS 保持逐字节精确比较，
/// 绝不改写或大小写折叠路径。
#[cfg(windows)]
fn allowed_directory_identity(dir: &str) -> String {
    windows_allowed_directory_identity(dir)
}

#[cfg(not(windows))]
fn allowed_directory_identity(dir: &str) -> String {
    dir.to_string()
}

/// 读取撤权守护记录；缺失视为无额外限制，损坏/不可读/符号链接/旧版不完整按最保守全开处理。
pub fn load_revocation_guard(data_dir: &Path) -> McpRevocationGuard {
    let path = revocation_guard_path(data_dir);
    let mut guard = match read_regular_file_no_follow(&path) {
        Ok(None) => McpRevocationGuard::default(),
        Ok(Some(bytes)) => serde_json::from_slice::<McpRevocationGuard>(&bytes)
            .unwrap_or_else(|_| McpRevocationGuard::conservative()),
        Err(_) => McpRevocationGuard::conservative(),
    };
    if let Some(directories) = guard.allowed_directories.as_mut() {
        for dir in directories.iter_mut() {
            *dir = allowed_directory_identity(dir);
        }
    }
    guard
}

/// 原子保存撤权守护记录（临时文件 `create_new` + Unix `0o600` + fsync + rename + 目录 fsync）。
pub fn save_revocation_guard(data_dir: &Path, guard: &McpRevocationGuard) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(guard)
        .map_err(|err| format!("序列化 MCP 撤权守护记录失败：{err}"))?;
    atomic_write_private_file(data_dir, MCP_REVOCATION_GUARD_FILE, &bytes)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSettingsV3 {
    schema_version: u32,
    #[serde(flatten)]
    config: McpConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSettingsV2 {
    #[allow(dead_code)]
    schema_version: u32,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    bind_mode: McpBindMode,
    #[serde(default = "default_mcp_port")]
    port: u16,
    access_mode: McpAccessMode,
}

fn default_mcp_port() -> u16 {
    DEFAULT_MCP_PORT_V2
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LegacyMcpSettings {
    enabled: bool,
    auto_start: bool,
    port: u16,
    auth_token: Option<String>,
}

impl Default for LegacyMcpSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            auto_start: false,
            port: DEFAULT_MCP_PORT_V2,
            auth_token: None,
        }
    }
}

struct LoadedSettings {
    config: McpConfig,
    legacy_auth_token: Option<String>,
    is_legacy: bool,
    load_error: Option<String>,
}

fn is_symlink_or_reparse_point(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (meta.file_attributes() & token_store::FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

/// 校验并规范化允许访问的目录白名单：必须为绝对路径、存在、是目录、非符号链接且不能是文件系统根。
/// 原始路径不得包含 `..` 上级目录段；逐级检查所有前缀分量（不跟随符号链接），
/// 以防中间符号链接或尾随分隔符伪装绕过。输出使用 canonicalize 后的路径并按原顺序去重。
pub fn validate_and_normalize_allowed_directories(
    directories: &[String],
) -> Result<Vec<String>, String> {
    let mut normalized: Vec<String> = Vec::new();
    for raw in directories {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("MCP 允许访问目录不能为空".to_string());
        }
        let path = PathBuf::from(trimmed);
        if !path.is_absolute() {
            return Err(format!("MCP 允许访问目录必须为绝对路径：{raw}"));
        }
        if path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
        {
            return Err(format!(
                "MCP 允许访问目录不能包含上级目录段（..）：{raw}"
            ));
        }

        let mut prefix = PathBuf::new();
        let mut has_normal_component = false;
        for component in path.components() {
            match component {
                Component::Prefix(_) | Component::RootDir => {
                    prefix.push(component.as_os_str());
                }
                Component::CurDir => {}
                Component::ParentDir => unreachable!("已提前拒绝 .. 分量"),
                Component::Normal(part) => {
                    has_normal_component = true;
                    prefix.push(part);
                    let meta = fs::symlink_metadata(&prefix).map_err(|err| {
                        format!("MCP 允许访问目录不存在或无法访问（{raw}）：{err}")
                    })?;
                    if is_symlink_or_reparse_point(&meta) {
                        return Err(format!("MCP 允许访问目录不能是符号链接：{raw}"));
                    }
                    if !meta.is_dir() {
                        return Err(format!("MCP 允许访问路径不是目录：{raw}"));
                    }
                }
            }
        }
        if !has_normal_component {
            return Err(format!("不允许将文件系统根目录加入 MCP 允许访问目录：{raw}"));
        }

        let canonical = fs::canonicalize(&path)
            .map_err(|err| format!("解析 MCP 允许访问目录失败（{raw}）：{err}"))?;
        if canonical.parent().is_none() {
            return Err(format!("不允许将文件系统根目录加入 MCP 允许访问目录：{raw}"));
        }
        #[cfg(windows)]
        let normalized_dir = {
            let canonical_str = canonical.to_string_lossy();
            super::fs_policy::simplify_windows_verbatim_path(canonical_str.as_ref())
        };
        #[cfg(not(windows))]
        let normalized_dir = canonical.to_string_lossy().into_owned();
        if !normalized.iter().any(|existing| existing == &normalized_dir) {
            normalized.push(normalized_dir);
        }
    }
    Ok(normalized)
}

fn intersect_strings(left: &[String], right: &[String]) -> Vec<String> {
    left.iter()
        .filter(|item| {
            let item_key = allowed_directory_identity(item);
            right
                .iter()
                .any(|other| allowed_directory_identity(other) == item_key)
        })
        .map(|item| allowed_directory_identity(item))
        .collect()
}

fn has_removed_directory(old: &[String], next: &[String]) -> bool {
    old.iter().any(|dir| {
        let dir_key = allowed_directory_identity(dir);
        !next
            .iter()
            .any(|next_dir| allowed_directory_identity(next_dir) == dir_key)
    })
}

fn apply_guard_clamps(config: &mut McpConfig, guard: &McpRevocationGuard) {
    if !guard.enabled {
        config.enabled = false;
    }
    config.permissions = config.permissions.intersect(guard.permissions);
    if let Some(allowed) = guard.allowed_directories.as_ref() {
        let allowed_keys: Vec<String> = allowed
            .iter()
            .map(|dir| allowed_directory_identity(dir))
            .collect();
        config.allowed_directories.retain(|dir| {
            let dir_key = allowed_directory_identity(dir);
            allowed_keys.iter().any(|allowed_key| *allowed_key == dir_key)
        });
    }
}

fn tighten_guard(
    guard: &mut McpRevocationGuard,
    baseline: &McpConfig,
    next: &McpConfig,
    force_disable: bool,
) {
    let permissions_reduced = baseline.permissions.has_reduction_from(next.permissions);
    let directories_reduced =
        has_removed_directory(&baseline.allowed_directories, &next.allowed_directories);
    let disabled = force_disable || (baseline.enabled && !next.enabled);
    if !(permissions_reduced || directories_reduced || disabled) {
        return;
    }
    if disabled {
        guard.enabled = false;
    }
    let tight_permissions = baseline.permissions.intersect(next.permissions);
    guard.permissions = guard.permissions.intersect(tight_permissions);
    let tight_directories = intersect_strings(&baseline.allowed_directories, &next.allowed_directories);
    guard.allowed_directories = Some(match guard.allowed_directories.take() {
        Some(existing) => intersect_strings(&existing, &tight_directories),
        None => tight_directories,
    });
}

fn tight_config(old: &McpConfig, next: &McpConfig) -> McpConfig {
    McpConfig {
        enabled: old.enabled && next.enabled,
        bind_mode: old.bind_mode.clone(),
        port: old.port,
        permissions: old.permissions.intersect(next.permissions),
        allowed_directories: intersect_strings(&old.allowed_directories, &next.allowed_directories),
    }
}

fn load_desired_settings(data_dir: &Path, guard: &McpRevocationGuard) -> LoadedSettings {
    let path = data_dir.join(MCP_SETTINGS_FILE);
    let mut loaded = LoadedSettings {
        config: McpConfig::default(),
        legacy_auth_token: None,
        is_legacy: false,
        load_error: None,
    };

    match read_regular_file_no_follow(&path) {
        Ok(None) => {}
        Ok(Some(bytes)) => match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(serde_json::Value::Object(map)) => {
                if map.contains_key("schemaVersion") {
                    let schema_version = map.get("schemaVersion").and_then(|value| value.as_u64());
                    match schema_version {
                        Some(version) if version == u64::from(MCP_SETTINGS_SCHEMA_VERSION) => {
                            if !map.get("permissions").is_some_and(|value| value.is_object()) {
                                loaded.config = types::fail_closed_mcp_config();
                                loaded.load_error = Some(
                                    "MCP v3 配置缺少 permissions 字段，已按最保守策略禁用".to_string(),
                                );
                            } else {
                                match serde_json::from_value::<PersistedSettingsV3>(
                                    serde_json::Value::Object(map),
                                ) {
                                    Ok(persisted)
                                        if persisted.schema_version == MCP_SETTINGS_SCHEMA_VERSION
                                            && persisted.config.validate().is_ok() =>
                                    {
                                        match validate_and_normalize_allowed_directories(
                                            &persisted.config.allowed_directories,
                                        ) {
                                            Ok(directories) => {
                                                let mut config = persisted.config;
                                                config.allowed_directories = directories;
                                                loaded.config = config;
                                            }
                                            Err(err) => {
                                                loaded.config = types::fail_closed_mcp_config();
                                                loaded.load_error = Some(format!(
                                                    "MCP v3 配置目录白名单校验失败，已按最保守策略禁用：{err}"
                                                ));
                                            }
                                        }
                                    }
                                    Ok(_) => {
                                        loaded.config = types::fail_closed_mcp_config();
                                        loaded.load_error =
                                            Some("MCP v3 配置校验失败，已按最保守策略禁用".to_string());
                                    }
                                    Err(_) => {
                                        loaded.config = types::fail_closed_mcp_config();
                                        loaded.load_error =
                                            Some("MCP v3 配置解析失败，已按最保守策略禁用".to_string());
                                    }
                                }
                            }
                        }
                        Some(2) => {
                            match serde_json::from_value::<PersistedSettingsV2>(
                                serde_json::Value::Object(map),
                            ) {
                                Ok(persisted) if persisted.port >= MCP_PORT_MIN
                                    && persisted.bind_mode.resolve_ip().is_ok() =>
                                {
                                    loaded.config = McpConfig {
                                        enabled: persisted.enabled,
                                        bind_mode: persisted.bind_mode,
                                        port: persisted.port,
                                        permissions: McpPermissions::from_legacy_access_mode(
                                            persisted.access_mode,
                                        ),
                                        allowed_directories: Vec::new(),
                                    };
                                }
                                Ok(_) => {
                                    loaded.config = types::fail_closed_mcp_config();
                                    loaded.load_error = Some(
                                        "MCP v2 配置校验失败，已按最保守策略禁用".to_string(),
                                    );
                                }
                                Err(_) => {
                                    loaded.config = types::fail_closed_mcp_config();
                                    loaded.load_error = Some(
                                        "MCP v2 配置解析失败，已按最保守策略禁用".to_string(),
                                    );
                                }
                            }
                        }
                        _ => {
                            loaded.config = types::fail_closed_mcp_config();
                            loaded.load_error =
                                Some("不支持的 MCP 配置版本，已按最保守策略禁用".to_string());
                        }
                    }
                } else {
                    match serde_json::from_value::<LegacyMcpSettings>(serde_json::Value::Object(
                        map,
                    )) {
                        Ok(legacy) => {
                            loaded.is_legacy = true;
                            loaded.legacy_auth_token = legacy.auth_token;
                            let port = if legacy.port < MCP_PORT_MIN {
                                DEFAULT_MCP_PORT_V2
                            } else {
                                legacy.port
                            };
                            loaded.config = McpConfig {
                                enabled: legacy.enabled && legacy.auto_start,
                                bind_mode: McpBindMode::LocalOnly,
                                port,
                                permissions: McpPermissions::from_legacy_access_mode(
                                    McpAccessMode::ReadOnly,
                                ),
                                allowed_directories: Vec::new(),
                            };
                        }
                        Err(_) => {
                            loaded.config = types::fail_closed_mcp_config();
                            loaded.load_error =
                                Some("旧版 MCP 配置解析失败，已按最保守策略禁用".to_string());
                        }
                    }
                }
            }
            Ok(_) => {
                loaded.config = types::fail_closed_mcp_config();
                loaded.load_error = Some("MCP 配置文件格式非法，已按最保守策略禁用".to_string());
            }
            Err(_) => {
                loaded.config = types::fail_closed_mcp_config();
                loaded.load_error = Some("MCP 配置文件不是合法 JSON，已按最保守策略禁用".to_string());
            }
        },
        Err(_) => {
            loaded.config = types::fail_closed_mcp_config();
            loaded.load_error =
                Some("MCP 配置文件不可读或不是普通文件，已按最保守策略禁用".to_string());
        }
    }

    apply_guard_clamps(&mut loaded.config, guard);
    loaded
}

fn push_unique(secrets: &mut Vec<String>, secret: String) {
    if !secret.is_empty() && !secrets.iter().any(|existing| existing == &secret) {
        secrets.push(secret);
    }
}

fn redact_with_list(input: &str, secrets: &[String]) -> String {
    let refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
    types::redact_secrets(input, &refs)
}

fn set_status_policy_fields(
    status: &mut McpStatusDto,
    permissions: McpPermissions,
    allowed_directories: Vec<String>,
) {
    status.permissions = permissions;
    status.allowed_directories = allowed_directories;
    status.access_mode = permissions.to_access_mode();
}

fn set_status_policy_from_config(status: &mut McpStatusDto, config: &McpConfig) {
    set_status_policy_fields(
        status,
        config.permissions,
        config.allowed_directories.clone(),
    );
}

#[cfg(test)]
type AsyncIoHook =
    Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> + Send>;

#[derive(Default)]
struct StartupFaults {
    fail_legacy_rewrite: bool,
    fail_token_write: bool,
}

struct RunningInstance {
    control_id: u64,
    server: RunningMcpHttpServer,
    ctx: Arc<McpHttpServerContext>,
    config: McpConfig,
    listen_addr: SocketAddr,
}

struct PreparedInstance {
    ctx: Arc<McpHttpServerContext>,
    config: McpConfig,
    listen_addr: SocketAddr,
}

struct StatusState {
    dto: McpStatusDto,
    seq: u64,
}

#[derive(Default)]
struct NotifyQueue {
    pending: Option<(u64, McpStatusDto)>,
    last_delivered: u64,
    draining: bool,
}

struct DrainingResetGuard(Arc<StdMutex<NotifyQueue>>);

impl Drop for DrainingResetGuard {
    fn drop(&mut self) {
        let mut queue = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.draining = false;
    }
}

struct RegisteredServerControl {
    id: u64,
    control: McpServerControlHandle,
}

#[derive(Default)]
struct LifecycleSealState {
    shutting_down: bool,
    next_id: u64,
    active_controls: Vec<RegisteredServerControl>,
}

enum StartInstanceError {
    ShuttingDown,
    Failed(String),
}

/// MCP v2 生命周期管理器。
pub struct McpManager {
    ctx: McpContext,
    on_status: McpStatusCallback,
    op_lock: tokio::sync::Mutex<()>,
    notify_queue: Arc<StdMutex<NotifyQueue>>,
    status: RwLock<StatusState>,
    token: RwLock<Option<String>>,
    token_error: RwLock<Option<String>>,
    running: RwLock<Option<RunningInstance>>,
    seal_state: StdMutex<LifecycleSealState>,
    guard: RwLock<McpRevocationGuard>,
    shutting_down: AtomicBool,
    blocking_permits: Arc<Semaphore>,
    known_secrets: StdMutex<Vec<String>>,
    #[cfg(test)]
    dispatch_timeout: StdMutex<Duration>,
    #[cfg(test)]
    persist_settings_hook: StdMutex<Option<AsyncIoHook>>,
    #[cfg(test)]
    write_token_hook: StdMutex<Option<AsyncIoHook>>,
    #[cfg(test)]
    guard_write_hook: StdMutex<Option<AsyncIoHook>>,
    #[cfg(test)]
    before_open_acceptance_hook: StdMutex<Option<AsyncIoHook>>,
    #[cfg(test)]
    clear_guard_hook: StdMutex<Option<AsyncIoHook>>,
    #[cfg(test)]
    before_shutdown_seal_hook: StdMutex<Option<AsyncIoHook>>,
}

impl McpManager {
    pub fn new(ctx: McpContext, on_status: McpStatusCallback) -> Self {
        Self::new_with_faults(ctx, on_status, StartupFaults::default())
    }

    fn new_with_faults(
        ctx: McpContext,
        on_status: McpStatusCallback,
        faults: StartupFaults,
    ) -> Self {
        let data_dir = ctx.paths.data_dir.clone();
        let disk_guard = load_revocation_guard(&data_dir);
        let mut loaded = load_desired_settings(&data_dir, &disk_guard);

        let mut known_secrets = Vec::new();
        if let Some(legacy_token) = loaded.legacy_auth_token.as_deref() {
            if !legacy_token.is_empty() {
                push_unique(&mut known_secrets, legacy_token.to_string());
            }
        }

        let mut token: Option<String> = None;
        let mut token_error: Option<String> = None;
        let mut state = McpServerState::Disabled;
        let mut last_error: Option<String> = None;

        if disk_guard.token_revoked_unpersisted {
            // 不读取、不覆盖、不删除旧 Token 文件。
            let message = TOKEN_REVOKED_DIAGNOSTIC.to_string();
            token_error = Some(message.clone());
            last_error = Some(message);
            state = McpServerState::Disabled;
        } else {
            match token_store::load_existing_token(&data_dir) {
                Ok(Some(existing)) => {
                    push_unique(&mut known_secrets, existing.clone());
                    token = Some(existing);
                }
                Ok(None) => {
                    let legacy_candidate = loaded
                        .legacy_auth_token
                        .as_deref()
                        .filter(|candidate| token_store::validate_mcp_token(candidate).is_ok())
                        .map(str::to_string);
                    let candidate = match legacy_candidate {
                        Some(candidate) => candidate,
                        None => match token_store::generate_mcp_token() {
                            Ok(generated) => generated,
                            Err(err) => {
                                let message = redact_with_list(
                                    &format!("生成 MCP Token 失败：{err}"),
                                    &known_secrets,
                                );
                                token_error = Some(message.clone());
                                last_error = Some(message);
                                state = McpServerState::Failed;
                                String::new()
                            }
                        },
                    };
                    if state != McpServerState::Failed {
                        push_unique(&mut known_secrets, candidate.clone());
                        let write_result = if faults.fail_token_write {
                            Err("模拟 MCP Token 写入失败".to_string())
                        } else {
                            token_store::write_token_if_missing(&data_dir, &candidate)
                        };
                        match write_result {
                            Ok(persisted) => {
                                push_unique(&mut known_secrets, persisted.clone());
                                token = Some(persisted);
                            }
                            Err(err) => {
                                let message = redact_with_list(
                                    &format!("写入 MCP Token 失败：{err}"),
                                    &known_secrets,
                                );
                                token_error = Some(message.clone());
                                last_error = Some(message);
                                state = McpServerState::Failed;
                            }
                        }
                    }
                }
                Err(err) => {
                    let message =
                        redact_with_list(&format!("加载 MCP Token 失败：{err}"), &known_secrets);
                    token_error = Some(message.clone());
                    last_error = Some(message);
                    state = McpServerState::Failed;
                }
            }
        }

        if token.is_none() {
            loaded.config.enabled = false;
        }

        if token.is_some() && loaded.is_legacy {
            let persisted = PersistedSettingsV3 {
                schema_version: MCP_SETTINGS_SCHEMA_VERSION,
                config: loaded.config.clone(),
            };
            let bytes = match serde_json::to_vec_pretty(&persisted) {
                Ok(bytes) => Ok(bytes),
                Err(err) => Err(format!("序列化 MCP v2 设置失败：{err}")),
            };
            let rewrite_result = match bytes {
                Ok(_) if faults.fail_legacy_rewrite => {
                    Err("模拟旧版 MCP 设置迁移写入失败".to_string())
                }
                Ok(bytes) => atomic_write_private_file(&data_dir, MCP_SETTINGS_FILE, &bytes),
                Err(err) => Err(err),
            };
            if let Err(err) = rewrite_result {
                loaded.config.enabled = false;
                state = McpServerState::Failed;
                let message = redact_with_list(
                    &format!("旧版 MCP 设置迁移为 v2 失败，已禁用 MCP 自动启动：{err}"),
                    &known_secrets,
                );
                last_error = Some(message);
            }
        }

        if let Some(load_error) = loaded.load_error {
            if last_error.is_none() {
                let message = redact_with_list(&load_error, &known_secrets);
                loaded.config.enabled = false;
                state = McpServerState::Failed;
                last_error = Some(message);
            }
        }

        let tools = protocol::tool_catalog_items();
        let status = McpStatusDto {
            state,
            desired_config: loaded.config.clone(),
            effective_config: None,
            effective_listen_addr: None,
            access_mode: loaded.config.permissions.to_access_mode(),
            permissions: loaded.config.permissions,
            allowed_directories: loaded.config.allowed_directories.clone(),
            last_error,
            token_configured: token.is_some(),
            tool_count: tools.len(),
            tools,
        };

        Self {
            ctx,
            on_status,
            op_lock: tokio::sync::Mutex::new(()),
            notify_queue: Arc::new(StdMutex::new(NotifyQueue::default())),
            status: RwLock::new(StatusState {
                dto: status,
                seq: 0,
            }),
            token: RwLock::new(token),
            token_error: RwLock::new(token_error),
            running: RwLock::new(None),
            seal_state: StdMutex::new(LifecycleSealState::default()),
            guard: RwLock::new(disk_guard),
            shutting_down: AtomicBool::new(false),
            blocking_permits: Arc::new(Semaphore::new(protocol::MAX_BLOCKING_TASKS)),
            known_secrets: StdMutex::new(known_secrets),
            #[cfg(test)]
            dispatch_timeout: StdMutex::new(super::server::DEFAULT_DISPATCH_TIMEOUT),
            #[cfg(test)]
            persist_settings_hook: StdMutex::new(None),
            #[cfg(test)]
            write_token_hook: StdMutex::new(None),
            #[cfg(test)]
            guard_write_hook: StdMutex::new(None),
            #[cfg(test)]
            before_open_acceptance_hook: StdMutex::new(None),
            #[cfg(test)]
            clear_guard_hook: StdMutex::new(None),
            #[cfg(test)]
            before_shutdown_seal_hook: StdMutex::new(None),
        }
    }

    /// 零阻塞读取当前状态快照。
    pub fn get_status(&self) -> McpStatusDto {
        self.status
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .dto
            .clone()
    }

    /// 读取当前内存 Token；撤权未持久化或 Token 不可用时返回诊断错误。
    pub fn get_token(&self) -> Result<McpTokenDto, String> {
        let guard = self.guard_snapshot();
        if guard.token_revoked_unpersisted {
            return Err(self.redact(TOKEN_REVOKED_DIAGNOSTIC));
        }
        match self.current_token() {
            Some(token) => Ok(McpTokenDto { token }),
            None => Err(self.redact(&self.token_diagnostic())),
        }
    }

    fn current_token(&self) -> Option<String> {
        self.token
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn set_token(&self, token: Option<String>) {
        *self
            .token
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = token;
    }

    fn current_token_error(&self) -> Option<String> {
        self.token_error
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn set_token_error(&self, error: Option<String>) {
        *self
            .token_error
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = error;
    }

    fn token_diagnostic(&self) -> String {
        self.current_token_error()
            .unwrap_or_else(|| "MCP Token 尚未就绪".to_string())
    }

    fn valid_token_for_enable(&self) -> Result<String, String> {
        if self.guard_snapshot().token_revoked_unpersisted {
            return Err(TOKEN_REVOKED_DIAGNOSTIC.to_string());
        }
        self.current_token().ok_or_else(|| self.token_diagnostic())
    }

    fn register_secret(&self, secret: &str) {
        if secret.is_empty() {
            return;
        }
        let mut secrets = self
            .known_secrets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        push_unique(&mut secrets, secret.to_string());
    }

    fn redact(&self, input: &str) -> String {
        let secrets = self
            .known_secrets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        redact_with_list(input, &secrets)
    }

    fn guard_snapshot(&self) -> McpRevocationGuard {
        self.guard
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn commit_status<F: FnOnce(&mut McpStatusDto)>(&self, mutate: F) -> (McpStatusDto, u64) {
        let mut guard = self
            .status
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        mutate(&mut guard.dto);
        guard.seq = guard.seq.saturating_add(1);
        (guard.dto.clone(), guard.seq)
    }

    fn commit_status_unless_shutting_down<F: FnOnce(&mut McpStatusDto)>(
        &self,
        mutate: F,
    ) -> Option<(McpStatusDto, u64)> {
        let seal = self
            .seal_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if seal.shutting_down || self.is_shutting_down() {
            return None;
        }
        let mut guard = self
            .status
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        mutate(&mut guard.dto);
        guard.seq = guard.seq.saturating_add(1);
        Some((guard.dto.clone(), guard.seq))
    }

    fn emit_status(&self, snapshot: McpStatusDto, seq: u64) {
        {
            let mut queue = self
                .notify_queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if seq <= queue.last_delivered {
                return;
            }
            let should_replace = queue
                .pending
                .as_ref()
                .map(|(pending_seq, _)| seq > *pending_seq)
                .unwrap_or(true);
            if should_replace {
                queue.pending = Some((seq, snapshot));
            }
            if queue.draining {
                return;
            }
            queue.draining = true;
        }

        let notify_queue = Arc::clone(&self.notify_queue);
        let on_status = Arc::clone(&self.on_status);
        let drain_task = move || {
            let reset_guard = DrainingResetGuard(Arc::clone(&notify_queue));
            loop {
                let next_dto = {
                    let mut queue = notify_queue
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    match queue.pending.take() {
                        Some((next_seq, dto)) if next_seq > queue.last_delivered => {
                            queue.last_delivered = next_seq;
                            Some(dto)
                        }
                        _ => {
                            queue.draining = false;
                            None
                        }
                    }
                };
                let Some(dto) = next_dto else {
                    std::mem::forget(reset_guard);
                    break;
                };
                on_status(dto);
            }
        };

        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn_blocking(drain_task);
        } else {
            std::thread::spawn(drain_task);
        }
    }

    fn cleanup_running_on_shutdown(&self) {
        if let Some(instance) = self.take_running() {
            let control_id = instance.control_id;
            instance.server.force_cancel();
            drop(instance);
            self.unregister_control(control_id);
        }
    }

    fn commit_status_or_abort<F: FnOnce(&mut McpStatusDto)>(
        &self,
        abort_message: &str,
        mutate: F,
    ) -> Result<(McpStatusDto, u64), String> {
        match self.commit_status_unless_shutting_down(mutate) {
            Some(pending) => Ok(pending),
            None => {
                self.cleanup_running_on_shutdown();
                Err(abort_message.to_string())
            }
        }
    }

    fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    fn has_running(&self) -> bool {
        self.running
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some()
    }

    fn running_snapshot_info(&self) -> Option<(McpConfig, SocketAddr)> {
        self.running
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .map(|instance| (instance.config.clone(), instance.listen_addr))
    }

    fn take_running(&self) -> Option<RunningInstance> {
        self.running
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    fn unregister_control(&self, control_id: u64) {
        let mut seal = self
            .seal_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        seal.active_controls.retain(|entry| entry.id != control_id);
    }

    fn snapshot_active_controls(&self) -> Vec<McpServerControlHandle> {
        self.seal_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .active_controls
            .iter()
            .map(|entry| entry.control.clone())
            .collect()
    }

    fn bind_addr(config: &McpConfig) -> Result<SocketAddr, String> {
        Ok(SocketAddr::new(config.resolve_bind_ip()?, config.port))
    }

    fn prepare_instance(
        &self,
        listen_addr: SocketAddr,
        config: &McpConfig,
        token: &str,
    ) -> PreparedInstance {
        let snapshot = McpAuthSnapshot::new_with_permissions(
            token.to_string(),
            config.permissions,
            config.allowed_directory_paths(),
            default_allowed_hosts(listen_addr),
        );
        let auth_handle: McpAuthHandle = Arc::new(RwLock::new(Arc::new(snapshot)));
        let server_ctx = McpHttpServerContext::new(
            self.ctx.clone(),
            auth_handle,
            Arc::clone(&self.blocking_permits),
        );
        #[cfg(test)]
        let server_ctx = server_ctx.with_dispatch_timeout(self.current_dispatch_timeout_for_test());
        let ctx = Arc::new(server_ctx);
        PreparedInstance {
            ctx,
            config: config.clone(),
            listen_addr,
        }
    }

    async fn start_and_publish_instance(
        &self,
        listener: TcpListener,
        prepared: PreparedInstance,
    ) -> Result<Option<RunningInstance>, StartInstanceError> {
        #[cfg(test)]
        if let Err(err) = self.run_before_open_acceptance_hook().await {
            drop(listener);
            return Err(StartInstanceError::Failed(err));
        }

        let mut seal = self
            .seal_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if seal.shutting_down || self.is_shutting_down() {
            drop(listener);
            return Err(StartInstanceError::ShuttingDown);
        }
        let server =
            match RunningMcpHttpServer::start_on_listener(listener, Arc::clone(&prepared.ctx)) {
                Ok(server) => server,
                Err(err) => return Err(StartInstanceError::Failed(err)),
            };
        seal.next_id = seal.next_id.saturating_add(1);
        let control_id = seal.next_id;
        seal.active_controls.push(RegisteredServerControl {
            id: control_id,
            control: server.control_handle(),
        });
        let mut running = self
            .running
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let old = running.replace(RunningInstance {
            control_id,
            server,
            ctx: prepared.ctx,
            config: prepared.config,
            listen_addr: prepared.listen_addr,
        });
        Ok(old)
    }

    async fn drain_and_unregister_instance(
        &self,
        instance: RunningInstance,
        timeout: Duration,
    ) -> bool {
        let control_id = instance.control_id;
        instance.ctx.stop_accepting();
        let stopped = instance.server.shutdown_and_wait(timeout).await;
        self.unregister_control(control_id);
        stopped
    }

    #[cfg(test)]
    async fn run_async_hook(slot: &StdMutex<Option<AsyncIoHook>>) -> Result<(), String> {
        let hook = slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        match hook {
            Some(hook) => hook().await,
            None => Ok(()),
        }
    }

    #[cfg(test)]
    async fn run_persist_settings_hook(&self) -> Result<(), String> {
        Self::run_async_hook(&self.persist_settings_hook).await
    }

    #[cfg(test)]
    async fn run_write_token_hook(&self) -> Result<(), String> {
        Self::run_async_hook(&self.write_token_hook).await
    }

    #[cfg(test)]
    async fn run_guard_write_hook(&self) -> Result<(), String> {
        Self::run_async_hook(&self.guard_write_hook).await
    }

    #[cfg(test)]
    async fn run_before_open_acceptance_hook(&self) -> Result<(), String> {
        Self::run_async_hook(&self.before_open_acceptance_hook).await
    }

    #[cfg(test)]
    async fn run_clear_guard_hook(&self) -> Result<(), String> {
        Self::run_async_hook(&self.clear_guard_hook).await
    }

    #[cfg(test)]
    async fn run_before_shutdown_seal_hook(&self) -> Result<(), String> {
        Self::run_async_hook(&self.before_shutdown_seal_hook).await
    }

    #[cfg(test)]
    pub fn try_lock_op_for_test(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, ()>, tokio::sync::TryLockError> {
        self.op_lock.try_lock()
    }

    #[cfg(test)]
    fn current_dispatch_timeout_for_test(&self) -> Duration {
        *self
            .dispatch_timeout
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[cfg(test)]
    pub(crate) fn set_dispatch_timeout_for_test(&self, timeout: Duration) {
        *self
            .dispatch_timeout
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = timeout;
    }

    #[cfg(test)]
    pub(crate) fn available_blocking_permits_for_test(&self) -> usize {
        self.blocking_permits.available_permits()
    }

    #[cfg(test)]
    fn try_lock_notify_for_test(
        &self,
    ) -> std::sync::TryLockResult<std::sync::MutexGuard<'_, NotifyQueue>> {
        self.notify_queue.try_lock()
    }

    #[cfg(test)]
    async fn wait_for_notifications_idle(&self) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let idle = {
                let queue = self
                    .notify_queue
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                !queue.draining && queue.pending.is_none()
            };
            if idle {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "等待状态通知队列空闲超时"
            );
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    async fn persist_settings(&self, config: &McpConfig) -> Result<(), String> {
        #[cfg(test)]
        self.run_persist_settings_hook().await?;
        let persisted = PersistedSettingsV3 {
            schema_version: MCP_SETTINGS_SCHEMA_VERSION,
            config: config.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&persisted)
            .map_err(|err| format!("序列化 MCP 设置失败：{err}"))?;
        let data_dir = self.ctx.paths.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            atomic_write_private_file(&data_dir, MCP_SETTINGS_FILE, &bytes)
        })
        .await
        .map_err(|err| format!("保存 MCP 设置任务失败：{err}"))?
    }

    async fn mutate_guard_and_save<F>(&self, mutate: F) -> Result<(), String>
    where
        F: FnOnce(&mut McpRevocationGuard),
    {
        let updated = {
            let mut guard = self
                .guard
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            mutate(&mut guard);
            guard.clone()
        };
        #[cfg(test)]
        self.run_guard_write_hook().await?;
        let data_dir = self.ctx.paths.data_dir.clone();
        tokio::task::spawn_blocking(move || save_revocation_guard(&data_dir, &updated))
            .await
            .map_err(|err| format!("保存 MCP 撤权守护任务失败：{err}"))?
    }

    fn cancel_active_ai_jobs_after_revocation(&self) {
        self.ctx
            .ai_jobs
            .cancel_all_active_jobs(crate::ai_jobs::AiCancelReason::PermissionRevoked);
    }

    async fn clear_policy_guard_for_enabled(&self) {
        self.mutate_policy_guard_and_save(|guard| {
            guard.enabled = true;
            guard.permissions = McpPermissions::all();
            guard.allowed_directories = None;
        })
        .await;
    }

    async fn clear_policy_guard_for_disabled(&self, next: &McpConfig) {
        self.mutate_policy_guard_and_save(|guard| {
            guard.enabled = true;
            guard.permissions = McpPermissions {
                read_info: guard.permissions.read_info || !next.permissions.read_info,
                local_process: guard.permissions.local_process || !next.permissions.local_process,
                ai_tools: guard.permissions.ai_tools || !next.permissions.ai_tools,
                file_access: guard.permissions.file_access || !next.permissions.file_access,
            };
            if let Some(allowed) = guard.allowed_directories.as_ref() {
                if next.allowed_directories.iter().all(|dir| {
                    let dir_key = allowed_directory_identity(dir);
                    allowed
                        .iter()
                        .any(|allowed_dir| allowed_directory_identity(allowed_dir) == dir_key)
                }) {
                    guard.allowed_directories = None;
                }
            }
        })
        .await;
    }

    async fn mutate_policy_guard_and_save<F>(&self, mutate: F)
    where
        F: FnOnce(&mut McpRevocationGuard),
    {
        let changed = {
            let mut guard = self
                .guard
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let prev = guard.clone();
            mutate(&mut guard);
            *guard != prev
        };
        if !changed {
            return;
        }
        #[cfg(test)]
        let _ = self.run_clear_guard_hook().await;
        let guard = self.guard_snapshot();
        if guard.is_identity() {
            // 仍写入空记录，保持与旧版清理路径一致的磁盘持久化语义。
        }
        let data_dir = self.ctx.paths.data_dir.clone();
        let _ = tokio::task::spawn_blocking(move || save_revocation_guard(&data_dir, &guard)).await;
    }

    async fn clear_token_revoked_guard_flag(&self) {
        let changed = {
            let mut guard = self
                .guard
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let changed = guard.token_revoked_unpersisted;
            guard.token_revoked_unpersisted = false;
            changed
        };
        if changed {
            let guard = self.guard_snapshot();
            let data_dir = self.ctx.paths.data_dir.clone();
            let _ =
                tokio::task::spawn_blocking(move || save_revocation_guard(&data_dir, &guard)).await;
        }
    }

    async fn fail_with_revocation_guard<F>(&self, base: String, mutate: F) -> String
    where
        F: FnOnce(&mut McpRevocationGuard),
    {
        let base = self.redact(&base);
        let message = match self.mutate_guard_and_save(mutate).await {
            Ok(()) => format!("{base}；当前进程已立即撤权，并已写入重启撤权守护记录。"),
            Err(guard_err) => {
                let guard_err = self.redact(&guard_err);
                format!(
                    "{base}；本进程已立即撤权，但守护记录的磁盘持久性未确认（重启后可能恢复旧配置或旧凭据）：{guard_err}"
                )
            }
        };
        self.redact(&message)
    }

    /// 应用配置变更并返回最新状态；校验与退出检查先于取得串行锁，状态回调在释放所有内部锁后执行。
    pub async fn apply_config(&self, next: McpConfig) -> Result<McpStatusDto, String> {
        let (outcome, pending_status) = self.apply_config_locked(next).await;
        if let Some((snapshot, seq)) = pending_status {
            self.emit_status(snapshot, seq);
        }
        outcome
    }

    async fn apply_config_locked(
        &self,
        mut next: McpConfig,
    ) -> (Result<McpStatusDto, String>, Option<(McpStatusDto, u64)>) {
        match validate_and_normalize_allowed_directories(&next.allowed_directories) {
            Ok(directories) => next.allowed_directories = directories,
            Err(err) => return (Err(self.redact(&err)), None),
        }
        if let Err(err) = next.validate() {
            return (Err(self.redact(&err)), None);
        }
        if self.is_shutting_down() {
            return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
        }
        let _op_guard = self.op_lock.lock().await;
        if self.is_shutting_down() {
            return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
        }

        if !next.enabled {
            return self.apply_disabled_locked(next).await;
        }

        let token = match self.valid_token_for_enable() {
            Ok(token) => token,
            Err(err) => {
                let err = self.redact(&err);
                let message = err.clone();
                let has_old = self.has_running();
                let token_ok = self.current_token().is_some();
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.desired_config = next.clone();
                        set_status_policy_from_config(status, &next);
                        status.last_error = Some(message.clone());
                        status.token_configured = token_ok;
                        if !has_old {
                            status.state = McpServerState::Failed;
                            status.effective_config = None;
                            status.effective_listen_addr = None;
                            set_status_policy_from_config(status, &next);
                        }
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(err), Some(pending));
            }
        };

        let bind_addr = match Self::bind_addr(&next) {
            Ok(addr) => addr,
            Err(err) => {
                let err = self.redact(&err);
                let has_old = self.has_running();
                let token_ok = self.current_token().is_some();
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.desired_config = next.clone();
                        set_status_policy_from_config(status, &next);
                        status.last_error = Some(err.clone());
                        status.token_configured = token_ok;
                        if !has_old {
                            status.state = McpServerState::Failed;
                            status.effective_config = None;
                            status.effective_listen_addr = None;
                            set_status_policy_from_config(status, &next);
                        }
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(err), Some(pending));
            }
        };

        let current = self.running_snapshot_info();
        if let Some((old_config, _old_addr)) = current.as_ref() {
            if old_config.bind_mode == next.bind_mode && old_config.port == next.port {
                return self.apply_hot_access_mode_locked(next, token).await;
            }
        }

        let mut pre_downgraded_old: Option<McpConfig> = None;
        if current.is_none() {
            // 无运行实例时也要先把收紧后的有效策略写入撤权守护，
            // 保证随后主配置写盘失败并重启时不会复活被撤销的权限或目录。
            let baseline = self.get_status().desired_config;
            let permissions_reduced = baseline.permissions.has_reduction_from(next.permissions);
            let directories_reduced = has_removed_directory(
                &baseline.allowed_directories,
                &next.allowed_directories,
            );
            if permissions_reduced || directories_reduced {
                let guard_res = self
                    .mutate_guard_and_save(|guard| {
                        tighten_guard(guard, &baseline, &next, false);
                    })
                    .await;
                if let Err(err) = guard_res {
                    let message =
                        self.redact(&format!("写入 MCP 重启撤权守护记录失败：{err}"));
                    let token_ok = self.current_token().is_some();
                    let pending = match self.commit_status_or_abort(
                        "应用正在退出，已中止 MCP 配置变更",
                        |status| {
                            status.state = McpServerState::Failed;
                            status.desired_config = next.clone();
                            status.effective_config = None;
                            status.effective_listen_addr = None;
                            set_status_policy_from_config(status, &next);
                            status.last_error = Some(message.clone());
                            status.token_configured = token_ok;
                        },
                    ) {
                        Ok(pending) => pending,
                        Err(abort_err) => return (Err(abort_err), None),
                    };
                    return (Err(message), Some(pending));
                }
            }
        }
        if let Some((old_config, _old_addr)) = current.as_ref() {
            let permissions_reduced = old_config.permissions.has_reduction_from(next.permissions);
            let directories_reduced = has_removed_directory(
                &old_config.allowed_directories,
                &next.allowed_directories,
            );
            if permissions_reduced || directories_reduced {
                let tight = tight_config(old_config, &next);
                // 预写撤权意图：先持久化收紧后的策略守护，再对旧实例进程内降权。
                let guard_res = self
                    .mutate_guard_and_save(|guard| {
                        tighten_guard(guard, old_config, &next, false);
                    })
                    .await;

                let old_ctx = {
                    let running = self
                        .running
                        .read()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    running.as_ref().map(|instance| Arc::clone(&instance.ctx))
                };
                let replace_res = match old_ctx {
                    Some(old_ctx) => {
                        let current_auth = old_ctx.current_auth();
                        let snapshot = McpAuthSnapshot::new_with_permissions(
                            token.clone(),
                            tight.permissions,
                            tight.allowed_directory_paths(),
                            current_auth.allowed_hosts.clone(),
                        )
                        .with_allowed_origins(current_auth.allowed_origins.clone());
                        let res = old_ctx.replace_auth(snapshot).map(|_| ());
                        if res.is_ok() {
                            let mut running = self
                                .running
                                .write()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            if let Some(instance) = running.as_mut() {
                                if Arc::ptr_eq(&instance.ctx, &old_ctx) {
                                    instance.config = tight.clone();
                                }
                            }
                            pre_downgraded_old = Some(tight.clone());
                        } else if let Some(instance) = self.take_running() {
                            let _ = self
                                .drain_and_unregister_instance(instance, MCP_SHUTDOWN_TIMEOUT)
                                .await;
                        }
                        res
                    }
                    None => Err("MCP 运行实例缺失".to_string()),
                };
                if old_config.permissions.ai_tools && !tight.permissions.ai_tools {
                    // 鉴权快照已替换（或旧实例已停纳）后再撤销活动 AI 任务，
                    // 捕获撤权窗口内按旧策略获准创建的任务。
                    self.cancel_active_ai_jobs_after_revocation();
                }

                if let Err(guard_err) = guard_res {
                    let guard_err = self.redact(&guard_err);
                    let message = match replace_res {
                        Ok(()) => self.redact(&format!(
                            "当前进程已立即撤权，但重启撤权守护记录的磁盘持久性未确认（未尝试绑定新监听，重启后可能恢复旧权限）：{guard_err}"
                        )),
                        Err(replace_err) => {
                            let replace_err = self.redact(&replace_err);
                            self.redact(&format!(
                                "切换 MCP 监听地址前撤销旧实例权限失败且已停服（{replace_err}），同时重启撤权守护记录的磁盘持久性未确认：{guard_err}"
                            ))
                        }
                    };
                    let old_now = self.running_snapshot_info();
                    let effective = pre_downgraded_old
                        .clone()
                        .or_else(|| old_now.as_ref().map(|(config, _)| config.clone()));
                    let effective_addr = old_now.as_ref().map(|(_, addr)| addr.to_string());
                    let has_old = effective.is_some();
                    let token_ok = self.current_token().is_some();
                    let pending = match self.commit_status_or_abort(
                        "应用正在退出，已中止 MCP 配置变更",
                        |status| {
                            status.state = if has_old {
                                McpServerState::Running
                            } else {
                                McpServerState::Failed
                            };
                            status.desired_config = next.clone();
                            status.effective_config =
                                if has_old { effective.clone() } else { None };
                            status.effective_listen_addr = if has_old {
                                effective_addr.clone()
                            } else {
                                None
                            };
                            if let Some(config) = effective.as_ref() {
                                set_status_policy_from_config(status, config);
                            } else {
                                set_status_policy_fields(
                                    status,
                                    McpPermissions::from_legacy_access_mode(McpAccessMode::ReadOnly),
                                    Vec::new(),
                                );
                            }
                            status.last_error = Some(message.clone());
                            status.token_configured = token_ok;
                        },
                    ) {
                        Ok(pending) => pending,
                        Err(abort_err) => return (Err(abort_err), None),
                    };
                    return (Err(message), Some(pending));
                }

                if let Err(err) = replace_res {
                    let err = self.redact(&err);
                    let message = self.redact(&format!(
                        "切换 MCP 监听地址前撤销旧实例权限失败：{err}；当前进程已停服，并已写入重启撤权守护记录。"
                    ));
                    let token_ok = self.current_token().is_some();
                    let pending = match self.commit_status_or_abort(
                        "应用正在退出，已中止 MCP 配置变更",
                        |status| {
                            status.state = McpServerState::Failed;
                            status.desired_config = next.clone();
                            status.effective_config = None;
                            status.effective_listen_addr = None;
                            set_status_policy_fields(status, tight.permissions, tight.allowed_directories.clone());
                            status.last_error = Some(message.clone());
                            status.token_configured = token_ok;
                        },
                    ) {
                        Ok(pending) => pending,
                        Err(abort_err) => return (Err(abort_err), None),
                    };
                    return (Err(message), Some(pending));
                }
            }
        }

        let listener = match TcpListener::bind(bind_addr).await {
            Ok(listener) => listener,
            Err(err) => {
                let bind_err = self.redact(&format!("绑定 MCP 监听地址 {bind_addr} 失败：{err}"));
                let old_now = self.running_snapshot_info();
                let effective = pre_downgraded_old
                    .clone()
                    .or_else(|| old_now.as_ref().map(|(config, _)| config.clone()));
                let effective_addr = old_now.as_ref().map(|(_, addr)| addr.to_string());
                let has_old = effective.is_some();
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.state = if has_old {
                            McpServerState::Running
                        } else {
                            McpServerState::Failed
                        };
                        status.desired_config = next.clone();
                        status.effective_config = if has_old { effective.clone() } else { None };
                        status.effective_listen_addr = if has_old {
                            effective_addr.clone()
                        } else {
                            None
                        };
                        if let Some(config) = effective.as_ref() {
                            set_status_policy_from_config(status, config);
                        } else {
                            set_status_policy_from_config(status, &next);
                        }
                        status.last_error = Some(bind_err.clone());
                        status.token_configured = true;
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(bind_err), Some(pending));
            }
        };

        if self.is_shutting_down() {
            drop(listener);
            return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
        }

        let local_addr = match listener.local_addr() {
            Ok(addr) => addr,
            Err(err) => {
                drop(listener);
                let message = self.redact(&format!("读取 MCP 监听地址失败：{err}"));
                let old_now = self.running_snapshot_info();
                let effective = pre_downgraded_old
                    .clone()
                    .or_else(|| old_now.as_ref().map(|(config, _)| config.clone()));
                let effective_addr = old_now.as_ref().map(|(_, addr)| addr.to_string());
                let has_old = effective.is_some();
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.state = if has_old {
                            McpServerState::Running
                        } else {
                            McpServerState::Failed
                        };
                        status.desired_config = next.clone();
                        status.effective_config = if has_old { effective.clone() } else { None };
                        status.effective_listen_addr = if has_old {
                            effective_addr.clone()
                        } else {
                            None
                        };
                        if let Some(config) = effective.as_ref() {
                            set_status_policy_from_config(status, config);
                        } else {
                            set_status_policy_from_config(status, &next);
                        }
                        status.last_error = Some(message.clone());
                        status.token_configured = true;
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(message), Some(pending));
            }
        };

        // 先写盘再启动 accept 循环；失败仅丢弃新 listener，保留旧实例。
        if let Err(err) = self.persist_settings(&next).await {
            drop(listener);
            if self.is_shutting_down() {
                return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
            }
            let err = self.redact(&err);
            let old_now = self.running_snapshot_info();
            let effective = pre_downgraded_old
                .clone()
                .or_else(|| old_now.as_ref().map(|(config, _)| config.clone()));
            let effective_addr = old_now.as_ref().map(|(_, addr)| addr.to_string());
            let has_old = effective.is_some();
            let pending = match self.commit_status_or_abort(
                "应用正在退出，已中止 MCP 配置变更",
                |status| {
                    status.state = if has_old {
                        McpServerState::Running
                    } else {
                        McpServerState::Failed
                    };
                    status.desired_config = next.clone();
                    status.effective_config = if has_old { effective.clone() } else { None };
                    status.effective_listen_addr = if has_old {
                        effective_addr.clone()
                    } else {
                        None
                    };
                    if let Some(config) = effective.as_ref() {
                        set_status_policy_from_config(status, config);
                    } else {
                        set_status_policy_from_config(status, &next);
                    }
                    status.last_error = Some(err.clone());
                    status.token_configured = true;
                },
            ) {
                Ok(pending) => pending,
                Err(abort_err) => return (Err(abort_err), None),
            };
            return (Err(err), Some(pending));
        }

        if self.is_shutting_down() {
            drop(listener);
            return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
        }

        let prepared = self.prepare_instance(local_addr, &next, &token);
        let old = match self.start_and_publish_instance(listener, prepared).await {
            Ok(old) => old,
            Err(StartInstanceError::ShuttingDown) => {
                return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
            }
            Err(StartInstanceError::Failed(err)) => {
                let message = self.redact(&format!("启动 MCP 服务失败：{err}"));
                let old_now = self.running_snapshot_info();
                let effective = pre_downgraded_old
                    .clone()
                    .or_else(|| old_now.as_ref().map(|(config, _)| config.clone()));
                let effective_addr = old_now.as_ref().map(|(_, addr)| addr.to_string());
                let has_old = effective.is_some();
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.state = if has_old {
                            McpServerState::Running
                        } else {
                            McpServerState::Failed
                        };
                        status.desired_config = next.clone();
                        status.effective_config = if has_old { effective.clone() } else { None };
                        status.effective_listen_addr = if has_old {
                            effective_addr.clone()
                        } else {
                            None
                        };
                        if let Some(config) = effective.as_ref() {
                            set_status_policy_from_config(status, config);
                        } else {
                            set_status_policy_from_config(status, &next);
                        }
                        status.last_error = Some(message.clone());
                        status.token_configured = true;
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(message), Some(pending));
            }
        };

        if let Some(old) = old {
            let _ = self
                .drain_and_unregister_instance(old, MCP_SHUTDOWN_TIMEOUT)
                .await;
        }
        if self.is_shutting_down() {
            self.cleanup_running_on_shutdown();
            return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
        }
        self.clear_policy_guard_for_enabled().await;
        let token_ok = self.current_token().is_some();
        let pending = match self.commit_status_or_abort(
            "应用正在退出，已中止 MCP 配置变更",
            |status| {
                status.state = McpServerState::Running;
                status.desired_config = next.clone();
                status.effective_config = Some(next.clone());
                status.effective_listen_addr = Some(local_addr.to_string());
                set_status_policy_from_config(status, &next);
                status.last_error = None;
                status.token_configured = token_ok;
            },
        ) {
            Ok(pending) => pending,
            Err(abort_err) => return (Err(abort_err), None),
        };
        let status = pending.0.clone();
        (Ok(status), Some(pending))
    }

    async fn apply_disabled_locked(
        &self,
        next: McpConfig,
    ) -> (Result<McpStatusDto, String>, Option<(McpStatusDto, u64)>) {
        let baseline = self
            .running_snapshot_info()
            .map(|(config, _)| config)
            .unwrap_or_else(|| self.get_status().desired_config);
        // 预写停用意图：先持久化收紧后的策略守护，再停服并写主配置。
        let guard_res = self
            .mutate_guard_and_save(|guard| {
                tighten_guard(guard, &baseline, &next, true);
            })
            .await;

        if let Some(instance) = self.take_running() {
            // 先封口停纳再撤销活动 AI 任务，确保停用窗口内刚获准创建的任务也被取消。
            instance.ctx.stop_accepting();
            self.cancel_active_ai_jobs_after_revocation();
            let _ = self
                .drain_and_unregister_instance(instance, MCP_SHUTDOWN_TIMEOUT)
                .await;
        } else {
            self.cancel_active_ai_jobs_after_revocation();
        }

        let token_ok = self.current_token().is_some();
        if let Err(guard_err) = guard_res {
            let guard_err = self.redact(&guard_err);
            let message = self.redact(&format!(
                "当前进程已停服，但重启停用守护记录的磁盘持久性未确认（重启后可能恢复启用）：{guard_err}"
            ));
            let pending = match self.commit_status_or_abort(
                "应用正在退出，已中止 MCP 配置变更",
                |status| {
                    status.state = McpServerState::Disabled;
                    status.desired_config = next.clone();
                    status.effective_config = None;
                    status.effective_listen_addr = None;
                    set_status_policy_from_config(status, &next);
                    status.last_error = Some(message.clone());
                    status.token_configured = token_ok;
                },
            ) {
                Ok(pending) => pending,
                Err(abort_err) => return (Err(abort_err), None),
            };
            return (Err(message), Some(pending));
        }

        match self.persist_settings(&next).await {
            Ok(()) => {
                self.clear_policy_guard_for_disabled(&next).await;
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.state = McpServerState::Disabled;
                        status.desired_config = next.clone();
                        status.effective_config = None;
                        status.effective_listen_addr = None;
                        set_status_policy_from_config(status, &next);
                        status.last_error = None;
                        status.token_configured = token_ok;
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                let status = pending.0.clone();
                (Ok(status), Some(pending))
            }
            Err(err) => {
                let err = self.redact(&err);
                let message = self.redact(&format!(
                    "{err}；当前进程已停服，并已写入重启撤权守护记录。"
                ));
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.state = McpServerState::Disabled;
                        status.desired_config = next.clone();
                        status.effective_config = None;
                        status.effective_listen_addr = None;
                        set_status_policy_from_config(status, &next);
                        status.last_error = Some(message.clone());
                        status.token_configured = token_ok;
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                (Err(message), Some(pending))
            }
        }
    }

    async fn apply_hot_access_mode_locked(
        &self,
        next: McpConfig,
        token: String,
    ) -> (Result<McpStatusDto, String>, Option<(McpStatusDto, u64)>) {
        let (ctx, old_config) = {
            let running = self
                .running
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(instance) = running.as_ref() else {
                return (Err("MCP 运行实例缺失".to_string()), None);
            };
            (Arc::clone(&instance.ctx), instance.config.clone())
        };
        let current_auth = ctx.current_auth();
        let policy_changed = old_config.permissions != next.permissions
            || old_config.allowed_directories != next.allowed_directories;
        let permissions_reduced = old_config.permissions.has_reduction_from(next.permissions);
        let directories_reduced = has_removed_directory(
            &old_config.allowed_directories,
            &next.allowed_directories,
        );
        let is_tightening = permissions_reduced || directories_reduced;
        let tight = tight_config(&old_config, &next);

        if is_tightening {
            // 降权：先预写收紧后的策略守护，再替换鉴权快照进程内撤权，最后持久化主配置。
            let guard_res = self
                .mutate_guard_and_save(|guard| {
                    tighten_guard(guard, &old_config, &next, false);
                })
                .await;

            let snapshot = McpAuthSnapshot::new_with_permissions(
                token.clone(),
                tight.permissions,
                tight.allowed_directory_paths(),
                current_auth.allowed_hosts.clone(),
            )
            .with_allowed_origins(current_auth.allowed_origins.clone());
            let replace_res = ctx.replace_auth(snapshot).map(|_| ());
            if replace_res.is_ok() {
                let mut running = self
                    .running
                    .write()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(instance) = running.as_mut() {
                    if Arc::ptr_eq(&instance.ctx, &ctx) {
                        instance.config = tight.clone();
                    }
                }
            } else if let Some(instance) = self.take_running() {
                let _ = self
                    .drain_and_unregister_instance(instance, MCP_SHUTDOWN_TIMEOUT)
                    .await;
            }
            if old_config.permissions.ai_tools && !tight.permissions.ai_tools {
                // 先完成鉴权快照替换/停纳封口，再撤销窗口内按旧策略创建的活动任务。
                self.cancel_active_ai_jobs_after_revocation();
            }

            if let Err(guard_err) = guard_res {
                let guard_err = self.redact(&guard_err);
                let token_ok = self.current_token().is_some();
                match replace_res {
                    Ok(()) => {
                        let message = self.redact(&format!(
                            "当前进程已立即撤权，但重启撤权守护记录的磁盘持久性未确认（重启后可能恢复旧权限）：{guard_err}"
                        ));
                        let pending = match self.commit_status_or_abort(
                            "应用正在退出，已中止 MCP 配置变更",
                            |status| {
                                status.state = McpServerState::Running;
                                status.desired_config = next.clone();
                                status.effective_config = Some(tight.clone());
                                set_status_policy_from_config(status, &tight);
                                status.last_error = Some(message.clone());
                                status.token_configured = token_ok;
                            },
                        ) {
                            Ok(pending) => pending,
                            Err(abort_err) => return (Err(abort_err), None),
                        };
                        return (Err(message), Some(pending));
                    }
                    Err(replace_err) => {
                        let replace_err = self.redact(&replace_err);
                        let message = self.redact(&format!(
                            "热切换 MCP 降权失败且已停服（{replace_err}），同时重启撤权守护记录的磁盘持久性未确认：{guard_err}"
                        ));
                        let pending = match self.commit_status_or_abort(
                            "应用正在退出，已中止 MCP 配置变更",
                            |status| {
                                status.state = McpServerState::Failed;
                                status.desired_config = next.clone();
                                status.effective_config = None;
                                status.effective_listen_addr = None;
                                set_status_policy_from_config(status, &tight);
                                status.last_error = Some(message.clone());
                                status.token_configured = token_ok;
                            },
                        ) {
                            Ok(pending) => pending,
                            Err(abort_err) => return (Err(abort_err), None),
                        };
                        return (Err(message), Some(pending));
                    }
                }
            }

            if let Err(replace_err) = replace_res {
                let replace_err = self.redact(&replace_err);
                let message = self.redact(&format!(
                    "热切换 MCP 降权失败：{replace_err}；当前进程已停服，并已写入重启撤权守护记录。"
                ));
                let token_ok = self.current_token().is_some();
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.state = McpServerState::Failed;
                        status.desired_config = next.clone();
                        status.effective_config = None;
                        status.effective_listen_addr = None;
                        set_status_policy_from_config(status, &tight);
                        status.last_error = Some(message.clone());
                        status.token_configured = token_ok;
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(message), Some(pending));
            }

            if let Err(err) = self.persist_settings(&next).await {
                if self.is_shutting_down() {
                    self.cleanup_running_on_shutdown();
                    return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
                }
                let err = self.redact(&err);
                let message = self.redact(&format!(
                    "{err}；当前进程已立即撤权，并已写入重启撤权守护记录。"
                ));
                let token_ok = self.current_token().is_some();
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.state = McpServerState::Running;
                        status.desired_config = next.clone();
                        status.effective_config = Some(tight.clone());
                        set_status_policy_from_config(status, &tight);
                        status.last_error = Some(message.clone());
                        status.token_configured = token_ok;
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(message), Some(pending));
            }

            if self.is_shutting_down() {
                self.cleanup_running_on_shutdown();
                return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
            }

            // 磁盘保存成功后再开放本次新增（若有）的权限/目录。
            if next.permissions != tight.permissions
                || next.allowed_directories != tight.allowed_directories
            {
                let snapshot = McpAuthSnapshot::new_with_permissions(
                    token,
                    next.permissions,
                    next.allowed_directory_paths(),
                    current_auth.allowed_hosts.clone(),
                )
                .with_allowed_origins(current_auth.allowed_origins.clone());
                if let Err(err) = ctx.replace_auth(snapshot) {
                    let message = self
                        .fail_with_revocation_guard(
                            format!("热切换 MCP 权限更新失败：{err}"),
                            |guard| {
                                guard.permissions = guard.permissions.intersect(tight.permissions);
                                let tight_dirs = tight.allowed_directories.clone();
                                guard.allowed_directories = Some(match guard.allowed_directories.take()
                                {
                                    Some(existing) => intersect_strings(&existing, &tight_dirs),
                                    None => tight_dirs,
                                });
                            },
                        )
                        .await;
                    let token_ok = self.current_token().is_some();
                    let pending = match self.commit_status_or_abort(
                        "应用正在退出，已中止 MCP 配置变更",
                        |status| {
                            status.state = McpServerState::Running;
                            status.desired_config = next.clone();
                            status.effective_config = Some(tight.clone());
                            set_status_policy_from_config(status, &tight);
                            status.last_error = Some(message.clone());
                            status.token_configured = token_ok;
                        },
                    ) {
                        Ok(pending) => pending,
                        Err(abort_err) => return (Err(abort_err), None),
                    };
                    return (Err(message), Some(pending));
                }
            }
            {
                let mut running = self
                    .running
                    .write()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(instance) = running.as_mut() {
                    if Arc::ptr_eq(&instance.ctx, &ctx) {
                        instance.config = next.clone();
                    }
                }
            }
            self.clear_policy_guard_for_enabled().await;
            let token_ok = self.current_token().is_some();
            let pending = match self.commit_status_or_abort(
                "应用正在退出，已中止 MCP 配置变更",
                |status| {
                    status.state = McpServerState::Running;
                    status.desired_config = next.clone();
                    status.effective_config = Some(next.clone());
                    set_status_policy_from_config(status, &next);
                    status.last_error = None;
                    status.token_configured = token_ok;
                },
            ) {
                Ok(pending) => pending,
                Err(abort_err) => return (Err(abort_err), None),
            };
            let status = pending.0.clone();
            return (Ok(status), Some(pending));
        }

        // 升权或权限不变：先落盘，成功后才替换鉴权快照开放新权限。
        if let Err(err) = self.persist_settings(&next).await {
            if self.is_shutting_down() {
                self.cleanup_running_on_shutdown();
                return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
            }
            let message = self.redact(&err);
            let token_ok = self.current_token().is_some();
            let pending = match self.commit_status_or_abort(
                "应用正在退出，已中止 MCP 配置变更",
                |status| {
                    status.state = McpServerState::Running;
                    status.desired_config = next.clone();
                    status.effective_config = Some(old_config.clone());
                    set_status_policy_from_config(status, &old_config);
                    status.last_error = Some(message.clone());
                    status.token_configured = token_ok;
                },
            ) {
                Ok(pending) => pending,
                Err(abort_err) => return (Err(abort_err), None),
            };
            return (Err(message), Some(pending));
        }

        if self.is_shutting_down() {
            self.cleanup_running_on_shutdown();
            return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
        }

        if policy_changed {
            let snapshot = McpAuthSnapshot::new_with_permissions(
                token,
                next.permissions,
                next.allowed_directory_paths(),
                current_auth.allowed_hosts.clone(),
            )
            .with_allowed_origins(current_auth.allowed_origins.clone());
            if let Err(err) = ctx.replace_auth(snapshot) {
                let old_permissions = old_config.permissions;
                let old_directories = old_config.allowed_directories.clone();
                let message = self
                    .fail_with_revocation_guard(
                        format!("热切换 MCP 升权失败：{err}"),
                        |guard| {
                            guard.permissions = guard.permissions.intersect(old_permissions);
                            guard.allowed_directories = Some(match guard.allowed_directories.take() {
                                Some(existing) => intersect_strings(&existing, &old_directories),
                                None => old_directories,
                            });
                        },
                    )
                    .await;
                let token_ok = self.current_token().is_some();
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP 配置变更",
                    |status| {
                        status.state = McpServerState::Running;
                        status.desired_config = next.clone();
                        status.effective_config = Some(old_config.clone());
                        set_status_policy_from_config(status, &old_config);
                        status.last_error = Some(message.clone());
                        status.token_configured = token_ok;
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(message), Some(pending));
            }
            {
                let mut running = self
                    .running
                    .write()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(instance) = running.as_mut() {
                    if Arc::ptr_eq(&instance.ctx, &ctx) {
                        instance.config = next.clone();
                    }
                }
            }
        } else {
            let mut running = self
                .running
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(instance) = running.as_mut() {
                if Arc::ptr_eq(&instance.ctx, &ctx) {
                    instance.config = next.clone();
                }
            }
        }

        if self.is_shutting_down() {
            self.cleanup_running_on_shutdown();
            return (Err("应用正在退出，已中止 MCP 配置变更".to_string()), None);
        }
        self.clear_policy_guard_for_enabled().await;
        let token_ok = self.current_token().is_some();
        let pending = match self.commit_status_or_abort(
            "应用正在退出，已中止 MCP 配置变更",
            |status| {
                status.state = McpServerState::Running;
                status.desired_config = next.clone();
                status.effective_config = Some(next.clone());
                set_status_policy_from_config(status, &next);
                status.last_error = None;
                status.token_configured = token_ok;
            },
        ) {
            Ok(pending) => pending,
            Err(abort_err) => return (Err(abort_err), None),
        };
        let status = pending.0.clone();
        (Ok(status), Some(pending))
    }

    /// 首次启动时按持久化配置尝试拉起服务；失败仅记录状态，不阻断调用方。
    pub async fn start_initial_if_enabled(&self) -> McpStatusDto {
        let (status, pending_status) = self.start_initial_if_enabled_locked().await;
        if let Some((snapshot, seq)) = pending_status {
            self.emit_status(snapshot, seq);
        }
        status
    }

    async fn start_initial_if_enabled_locked(&self) -> (McpStatusDto, Option<(McpStatusDto, u64)>) {
        if self.is_shutting_down() {
            return (self.get_status(), None);
        }
        let _op_guard = self.op_lock.lock().await;
        if self.is_shutting_down() {
            return (self.get_status(), None);
        }

        let desired = self.get_status().desired_config;
        if !desired.enabled || self.has_running() {
            return (self.get_status(), None);
        }

        let guard = self.guard_snapshot();
        let mut guarded_desired = desired.clone();
        apply_guard_clamps(&mut guarded_desired, &guard);
        if guard.token_revoked_unpersisted || !guard.enabled {
            let token_ok = self.current_token().is_some();
            let diagnostic = if guard.token_revoked_unpersisted {
                Some(self.redact(TOKEN_REVOKED_DIAGNOSTIC))
            } else {
                self.get_status().last_error
            };
            let Some(pending) = self.commit_status_unless_shutting_down(|status| {
                status.state = McpServerState::Disabled;
                status.desired_config = guarded_desired.clone();
                status.effective_config = None;
                status.effective_listen_addr = None;
                set_status_policy_from_config(status, &guarded_desired);
                if diagnostic.is_some() {
                    status.last_error = diagnostic.clone();
                }
                status.token_configured = token_ok;
            }) else {
                self.cleanup_running_on_shutdown();
                return (self.get_status(), None);
            };
            let status = pending.0.clone();
            return (status, Some(pending));
        }

        let token = match self.valid_token_for_enable() {
            Ok(token) => token,
            Err(err) => {
                let message = self.redact(&err);
                let token_ok = self.current_token().is_some();
                let Some(pending) = self.commit_status_unless_shutting_down(|status| {
                    status.state = McpServerState::Disabled;
                    status.desired_config = desired.clone();
                    status.effective_config = None;
                    status.effective_listen_addr = None;
                    set_status_policy_from_config(status, &guarded_desired);
                    status.last_error = Some(message.clone());
                    status.token_configured = token_ok;
                }) else {
                    self.cleanup_running_on_shutdown();
                    return (self.get_status(), None);
                };
                let status = pending.0.clone();
                return (status, Some(pending));
            }
        };

        let start_config = guarded_desired.clone();
        let bind_addr = match Self::bind_addr(&start_config) {
            Ok(addr) => addr,
            Err(err) => {
                let message = self.redact(&err);
                let Some(pending) = self.commit_status_unless_shutting_down(|status| {
                    status.state = McpServerState::Failed;
                    status.desired_config = desired.clone();
                    status.effective_config = None;
                    status.effective_listen_addr = None;
                    set_status_policy_from_config(status, &start_config);
                    status.last_error = Some(message.clone());
                    status.token_configured = true;
                }) else {
                    self.cleanup_running_on_shutdown();
                    return (self.get_status(), None);
                };
                let status = pending.0.clone();
                return (status, Some(pending));
            }
        };
        let listener = match TcpListener::bind(bind_addr).await {
            Ok(listener) => listener,
            Err(err) => {
                let message = self.redact(&format!("绑定 MCP 监听地址 {bind_addr} 失败：{err}"));
                let Some(pending) = self.commit_status_unless_shutting_down(|status| {
                    status.state = McpServerState::Failed;
                    status.desired_config = desired.clone();
                    status.effective_config = None;
                    status.effective_listen_addr = None;
                    set_status_policy_from_config(status, &start_config);
                    status.last_error = Some(message.clone());
                    status.token_configured = true;
                }) else {
                    self.cleanup_running_on_shutdown();
                    return (self.get_status(), None);
                };
                let status = pending.0.clone();
                return (status, Some(pending));
            }
        };
        if self.is_shutting_down() {
            drop(listener);
            return (self.get_status(), None);
        }
        let local_addr = match listener.local_addr() {
            Ok(addr) => addr,
            Err(err) => {
                drop(listener);
                let message = self.redact(&format!("读取 MCP 监听地址失败：{err}"));
                let Some(pending) = self.commit_status_unless_shutting_down(|status| {
                    status.state = McpServerState::Failed;
                    status.desired_config = desired.clone();
                    status.effective_config = None;
                    status.effective_listen_addr = None;
                    set_status_policy_from_config(status, &start_config);
                    status.last_error = Some(message.clone());
                    status.token_configured = true;
                }) else {
                    self.cleanup_running_on_shutdown();
                    return (self.get_status(), None);
                };
                let status = pending.0.clone();
                return (status, Some(pending));
            }
        };

        let prepared = self.prepare_instance(local_addr, &start_config, &token);
        let old = match self.start_and_publish_instance(listener, prepared).await {
            Ok(old) => old,
            Err(StartInstanceError::ShuttingDown) => {
                return (self.get_status(), None);
            }
            Err(StartInstanceError::Failed(err)) => {
                let message = self.redact(&format!("启动 MCP 服务失败：{err}"));
                let Some(pending) = self.commit_status_unless_shutting_down(|status| {
                    status.state = McpServerState::Failed;
                    status.desired_config = desired.clone();
                    status.effective_config = None;
                    status.effective_listen_addr = None;
                    set_status_policy_from_config(status, &start_config);
                    status.last_error = Some(message.clone());
                    status.token_configured = true;
                }) else {
                    self.cleanup_running_on_shutdown();
                    return (self.get_status(), None);
                };
                let status = pending.0.clone();
                return (status, Some(pending));
            }
        };
        if let Some(old) = old {
            let _ = self
                .drain_and_unregister_instance(old, MCP_SHUTDOWN_TIMEOUT)
                .await;
        }
        if self.is_shutting_down() {
            self.cleanup_running_on_shutdown();
            return (self.get_status(), None);
        }

        let Some(pending) = self.commit_status_unless_shutting_down(|status| {
            status.state = McpServerState::Running;
            status.desired_config = desired.clone();
            status.effective_config = Some(start_config.clone());
            status.effective_listen_addr = Some(local_addr.to_string());
            set_status_policy_from_config(status, &start_config);
            status.last_error = None;
            status.token_configured = true;
        }) else {
            self.cleanup_running_on_shutdown();
            return (self.get_status(), None);
        };
        let status = pending.0.clone();
        (status, Some(pending))
    }

    /// 轮换 Token：先预写撤权守护，再撤旧快照与更新内存，最后原子落盘。
    pub async fn rotate_token(&self) -> Result<McpTokenDto, String> {
        let (outcome, pending_status) = self.rotate_token_locked().await;
        if let Some((snapshot, seq)) = pending_status {
            self.emit_status(snapshot, seq);
        }
        outcome
    }

    async fn rotate_token_locked(
        &self,
    ) -> (Result<McpTokenDto, String>, Option<(McpStatusDto, u64)>) {
        if self.is_shutting_down() {
            return (Err("应用正在退出，已中止 MCP Token 轮换".to_string()), None);
        }
        let _op_guard = self.op_lock.lock().await;
        if self.is_shutting_down() {
            return (Err("应用正在退出，已中止 MCP Token 轮换".to_string()), None);
        }

        let new_token = match token_store::generate_mcp_token() {
            Ok(token) => token,
            Err(err) => {
                let message = self.redact(&format!("生成 MCP Token 失败：{err}"));
                let pending = match self.commit_status_or_abort(
                    "应用正在退出，已中止 MCP Token 轮换",
                    |status| {
                        status.last_error = Some(message.clone());
                    },
                ) {
                    Ok(pending) => pending,
                    Err(abort_err) => return (Err(abort_err), None),
                };
                return (Err(message), Some(pending));
            }
        };
        self.register_secret(&new_token);

        // 预写撤权意图：先持久化 token_revoked_unpersisted 守护，再撤旧实例与更新内存。
        let guard_res = self
            .mutate_guard_and_save(|guard| {
                guard.token_revoked_unpersisted = true;
            })
            .await;

        let running_ctx = {
            let running = self
                .running
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            running.as_ref().map(|instance| Arc::clone(&instance.ctx))
        };
        let replace_res = if let Some(ctx) = running_ctx {
            let current = ctx.current_auth();
            let snapshot = current.with_token(new_token.clone());
            let res = ctx.replace_auth(snapshot).map(|_| ());
            if res.is_err() {
                if let Some(instance) = self.take_running() {
                    let _ = self
                        .drain_and_unregister_instance(instance, MCP_SHUTDOWN_TIMEOUT)
                        .await;
                }
            }
            res
        } else {
            Ok(())
        };

        self.set_token(Some(new_token.clone()));
        self.set_token_error(Some(TOKEN_REVOKED_DIAGNOSTIC.to_string()));

        if let Err(guard_err) = guard_res {
            let guard_err = self.redact(&guard_err);
            let token_ok = self.current_token().is_some();
            let message = match replace_res {
                Ok(()) => self.redact(&format!(
                    "当前进程已立即撤权并轮换内存 Token，但重启撤权守护记录的磁盘持久性未确认（重启后可能恢复旧 Token）：{guard_err}"
                )),
                Err(replace_err) => {
                    let replace_err = self.redact(&replace_err);
                    self.redact(&format!(
                        "轮换 MCP Token 时替换鉴权快照失败且已停服（{replace_err}），同时重启撤权守护记录的磁盘持久性未确认：{guard_err}"
                    ))
                }
            };
            let has_running = self.has_running();
            let pending = match self.commit_status_or_abort(
                "应用正在退出，已中止 MCP Token 轮换",
                |status| {
                    if !has_running && status.state == McpServerState::Running {
                        status.state = McpServerState::Failed;
                        status.effective_config = None;
                        status.effective_listen_addr = None;
                    }
                    status.last_error = Some(message.clone());
                    status.token_configured = token_ok;
                },
            ) {
                Ok(pending) => pending,
                Err(abort_err) => return (Err(abort_err), None),
            };
            return (Err(message), Some(pending));
        }

        if let Err(err) = replace_res {
            let err = self.redact(&err);
            let message = self.redact(&format!(
                "轮换 MCP Token 时替换鉴权快照失败：{err}；当前进程已停服，并已写入重启撤权守护记录。"
            ));
            let token_ok = self.current_token().is_some();
            let pending = match self.commit_status_or_abort(
                "应用正在退出，已中止 MCP Token 轮换",
                |status| {
                    status.state = McpServerState::Failed;
                    status.effective_config = None;
                    status.effective_listen_addr = None;
                    status.last_error = Some(message.clone());
                    status.token_configured = token_ok;
                },
            ) {
                Ok(pending) => pending,
                Err(abort_err) => return (Err(abort_err), None),
            };
            return (Err(message), Some(pending));
        }

        #[cfg(test)]
        let hook_res = self.run_write_token_hook().await;
        #[cfg(not(test))]
        let hook_res: Result<(), String> = Ok(());

        let write_result = match hook_res {
            Ok(()) => {
                let data_dir = self.ctx.paths.data_dir.clone();
                let token = new_token.clone();
                tokio::task::spawn_blocking(move || {
                    token_store::write_token_atomic(&data_dir, &token)
                })
                .await
                .map_err(|err| format!("写入 MCP Token 任务失败：{err}"))
                .and_then(|result| result)
            }
            Err(err) => Err(err),
        };

        if let Err(err) = write_result {
            let err = self.redact(&err);
            let message = self.redact(&format!(
                "{err}；当前进程已立即撤权，并已写入重启撤权守护记录。"
            ));
            self.set_token_error(Some(TOKEN_REVOKED_DIAGNOSTIC.to_string()));
            let token_ok = self.current_token().is_some();
            let pending = match self.commit_status_or_abort(
                "应用正在退出，已中止 MCP Token 轮换",
                |status| {
                    status.last_error = Some(message.clone());
                    status.token_configured = token_ok;
                },
            ) {
                Ok(pending) => pending,
                Err(abort_err) => return (Err(abort_err), None),
            };
            return (Err(message), Some(pending));
        }

        self.clear_token_revoked_guard_flag().await;
        self.set_token_error(None);
        let token_ok = self.current_token().is_some();
        let pending = match self.commit_status_or_abort(
            "应用正在退出，已中止 MCP Token 轮换",
            |status| {
                status.last_error = None;
                status.token_configured = token_ok;
            },
        ) {
            Ok(pending) => pending,
            Err(abort_err) => return (Err(abort_err), None),
        };
        (Ok(McpTokenDto { token: new_token }), Some(pending))
    }

    /// 优雅停止运行实例并切回 Disabled；入口立即封口、撤权并发送停服信号，
    /// 超时（含 `op_lock` 仍被占用）必在截止时间前触发强取消。
    pub async fn shutdown_and_wait(&self, timeout: Duration) -> bool {
        let (stopped, pending_status) = self.shutdown_and_wait_locked(timeout).await;
        if let Some((snapshot, seq)) = pending_status {
            self.emit_status(snapshot, seq);
        }
        stopped
    }

    async fn shutdown_and_wait_locked(
        &self,
        timeout: Duration,
    ) -> (bool, Option<(McpStatusDto, u64)>) {
        let deadline = tokio::time::Instant::now() + timeout;
        #[cfg(test)]
        let _ = self.run_before_shutdown_seal_hook().await;
        let controls = {
            let mut seal = self
                .seal_state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            seal.shutting_down = true;
            self.shutting_down.store(true, Ordering::SeqCst);
            seal.active_controls
                .iter()
                .map(|entry| entry.control.clone())
                .collect::<Vec<_>>()
        };
        for control in &controls {
            control.signal_shutdown();
        }
        // 入口封口/停纳完成后无条件撤销活动 AI 任务，捕获封口窗口内获准创建的任务。
        self.cancel_active_ai_jobs_after_revocation();

        let cancel_grace = Duration::from_millis(25).min(timeout / 4);
        let op_wait_deadline = deadline.checked_sub(cancel_grace).unwrap_or(deadline);
        let op_guard = match tokio::time::timeout_at(op_wait_deadline, self.op_lock.lock()).await {
            Ok(guard) => Some(guard),
            Err(_) => {
                let current_controls = self.snapshot_active_controls();
                for control in &current_controls {
                    control.force_cancel();
                }
                match tokio::time::timeout_at(deadline, self.op_lock.lock()).await {
                    Ok(guard) => Some(guard),
                    Err(_) => {
                        let current_controls = self.snapshot_active_controls();
                        for control in &current_controls {
                            control.force_cancel();
                        }
                        None
                    }
                }
            }
        };

        let Some(_op_guard) = op_guard else {
            let pending = self.commit_status(|status| {
                status.state = McpServerState::Disabled;
                status.effective_config = None;
                status.effective_listen_addr = None;
                let desired = status.desired_config.clone();
                set_status_policy_from_config(status, &desired);
                status.last_error = None;
            });
            return (false, Some(pending));
        };

        let removed = self.take_running();
        let stopped = match removed {
            Some(instance) => {
                let control_id = instance.control_id;
                instance.ctx.stop_accepting();
                let stopped = instance.server.shutdown_until(deadline).await;
                self.unregister_control(control_id);
                stopped
            }
            None => true,
        };
        let pending = self.commit_status(|status| {
            status.state = McpServerState::Disabled;
            status.effective_config = None;
            status.effective_listen_addr = None;
            let desired = status.desired_config.clone();
            set_status_policy_from_config(status, &desired);
            status.last_error = None;
        });
        (stopped, Some(pending))
    }

    /// 应用退出专用封口停服：默认 3 秒排空窗口。
    pub async fn shutdown_for_app_exit(&self) -> bool {
        self.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await
    }

    #[cfg(test)]
    fn running_ctx(&self) -> Option<Arc<McpHttpServerContext>> {
        self.running
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .map(|instance| Arc::clone(&instance.ctx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_jobs::{
        AiCancelReason, AiJobLimits, AiJobManager, AiJobStatus, AiLlmExecutor, AiTranslateJobInput,
    };
    use crate::llm::{LlmError, LlmRequest, LlmResponse};
    use crate::paths::AppPaths;
    use crate::pgs::{PgsEngineConfig, PgsJobManager, PgsLimits};
    use crate::vault::{ResolvedLlmConfig, VaultScope};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use tokio::sync::oneshot;

    fn test_context() -> (tempfile::TempDir, McpContext) {
        let dir = tempfile::tempdir().expect("tempdir");
        let paths = AppPaths::portable(dir.path());
        paths.ensure_runtime_dirs().expect("runtime dirs");
        let limits = PgsLimits::default();
        let engine_config = PgsEngineConfig::from_map(
            &HashMap::new(),
            &paths.pgs_tmp_dir,
            "x86_64-unknown-linux-gnu",
        );
        let pgs = Arc::new(PgsJobManager::new(
            paths.clone(),
            paths.pgs_tmp_dir.clone(),
            limits,
            engine_config,
            None,
        ));
        let ctx = McpContext::for_test("1.0.0-test", paths, pgs);
        (dir, ctx)
    }

    struct PendingAiExecutor {
        started: Arc<tokio::sync::Notify>,
    }

    impl AiLlmExecutor for PendingAiExecutor {
        fn execute<'a>(
            &'a self,
            _req: LlmRequest,
            _cancel_rx: oneshot::Receiver<()>,
        ) -> Pin<Box<dyn Future<Output = Result<LlmResponse, LlmError>> + Send + 'a>> {
            Box::pin(async move {
                self.started.notify_one();
                std::future::pending::<Result<LlmResponse, LlmError>>().await
            })
        }
    }

    fn context_with_pending_ai_jobs(
    ) -> (
        tempfile::TempDir,
        McpContext,
        Arc<AiJobManager>,
        Arc<tokio::sync::Notify>,
    ) {
        let (dir, mut ctx) = test_context();
        let started = Arc::new(tokio::sync::Notify::new());
        let ai_jobs = Arc::new(AiJobManager::new(
            Arc::new(PendingAiExecutor {
                started: Arc::clone(&started),
            }),
            AiJobLimits {
                max_concurrent_jobs: 1,
                ..AiJobLimits::default()
            },
        ));
        ctx.ai_jobs = Arc::clone(&ai_jobs);
        (dir, ctx, ai_jobs, started)
    }

    fn create_pending_ai_job(ai_jobs: &Arc<AiJobManager>, srt: &str) -> String {
        let input = AiTranslateJobInput {
            srt: srt.to_string(),
            ..AiTranslateJobInput::default()
        };
        let config = ResolvedLlmConfig {
            scope: VaultScope::Translation,
            profile_id: Some("profile-1".to_string()),
            profile_name: Some("测试方案".to_string()),
            provider_id: "custom".to_string(),
            api_url: "https://api.example.com/v1".to_string(),
            api_key: "sk-test-secret".to_string(),
            model: "test-model".to_string(),
            temperature: 0.3,
            max_tokens: 2048,
            send_system_prompt: true,
            low_latency_mode: None,
            stream_keep_alive: None,
            revision: 1,
        };
        ai_jobs
            .create_translate_job(input, config, None, None)
            .expect("create ai job")
            .job_id
    }

    async fn wait_ai_job_terminal(
        ai_jobs: &Arc<AiJobManager>,
        job_id: &str,
    ) -> crate::ai_jobs::AiJobSnapshot {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let snapshot = ai_jobs.get_job(job_id).expect("job snapshot");
            if snapshot.status.is_terminal() {
                return snapshot;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("等待 AI 任务终态超时：{snapshot:?}");
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn callback_recorder() -> (Arc<StdMutex<Vec<McpStatusDto>>>, McpStatusCallback) {
        let events = Arc::new(StdMutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let callback: McpStatusCallback = Arc::new(move |status| {
            sink.lock().unwrap().push(status);
        });
        (events, callback)
    }

    fn make_manager(ctx: McpContext) -> (McpManager, Arc<StdMutex<Vec<McpStatusDto>>>) {
        let (events, callback) = callback_recorder();
        let manager = McpManager::new(ctx, callback);
        (manager, events)
    }

    fn write_legacy(ctx: &McpContext, value: Value) {
        std::fs::create_dir_all(&ctx.paths.data_dir).unwrap();
        std::fs::write(
            ctx.paths.data_dir.join(MCP_SETTINGS_FILE),
            serde_json::to_vec_pretty(&value).unwrap(),
        )
        .unwrap();
    }

    fn read_settings_json(ctx: &McpContext) -> Value {
        let bytes = std::fs::read(ctx.paths.data_dir.join(MCP_SETTINGS_FILE)).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn valid_token(tag: &str) -> String {
        format!("{tag:0>32}").chars().take(32).collect()
    }

    fn fresh_32_hex(token: &str) -> bool {
        token.len() == 32
            && token
                .chars()
                .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase())
    }

    fn enabled_config(port: u16, access_mode: McpAccessMode) -> McpConfig {
        McpConfig {
            enabled: true,
            bind_mode: McpBindMode::LocalOnly,
            port,
            permissions: McpPermissions::from_legacy_access_mode(access_mode),
            allowed_directories: Vec::new(),
        }
    }

    fn disabled_config(port: u16, access_mode: McpAccessMode) -> McpConfig {
        McpConfig {
            enabled: false,
            bind_mode: McpBindMode::LocalOnly,
            port,
            permissions: McpPermissions::from_legacy_access_mode(access_mode),
            allowed_directories: Vec::new(),
        }
    }

    fn config_with_policy(
        port: u16,
        enabled: bool,
        permissions: McpPermissions,
        allowed_directories: Vec<String>,
    ) -> McpConfig {
        McpConfig {
            enabled,
            bind_mode: McpBindMode::LocalOnly,
            port,
            permissions,
            allowed_directories,
        }
    }

    fn canonical_string(path: &Path) -> String {
        let canonical = fs::canonicalize(path).unwrap();
        #[cfg(windows)]
        {
            let text = canonical.to_string_lossy();
            crate::mcp::fs_policy::simplify_windows_verbatim_path(text.as_ref())
        }
        #[cfg(not(windows))]
        {
            canonical.to_string_lossy().into_owned()
        }
    }

    fn free_port() -> u16 {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.local_addr().unwrap().port()
    }

    fn http_client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap()
    }

    async fn health_request(client: &reqwest::Client, port: u16) -> reqwest::Response {
        client
            .get(format!("http://127.0.0.1:{port}/health"))
            .send()
            .await
            .unwrap()
    }

    async fn post_mcp(
        client: &reqwest::Client,
        port: u16,
        token: &str,
        payload: Value,
    ) -> reqwest::Response {
        client
            .post(format!("http://127.0.0.1:{port}/mcp"))
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(serde_json::to_vec(&payload).unwrap())
            .send()
            .await
            .unwrap()
    }

    async fn call_tool(client: &reqwest::Client, port: u16, token: &str, name: &str) -> Value {
        let response = post_mcp(
            client,
            port,
            token,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": name, "arguments": {}}
            }),
        )
        .await;
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        response.json().await.unwrap()
    }

    fn assert_readonly_denied(body: &Value) {
        assert_eq!(body["result"]["isError"], true, "{body}");
        let text = body["result"]["content"][0]["text"].as_str().unwrap_or("");
        assert!(text.contains("只读"), "{body}");
    }

    fn assert_not_readonly_denied(body: &Value) {
        let text = body["result"]["content"][0]["text"].as_str().unwrap_or("");
        assert!(!text.contains("只读"), "{body}");
    }

    fn assert_statuses_do_not_leak(events: &Arc<StdMutex<Vec<McpStatusDto>>>, secret: &str) {
        for status in events.lock().unwrap().iter() {
            let json = serde_json::to_string(status).unwrap();
            assert!(!json.contains(secret), "status leaked secret: {json}");
            assert!(
                !format!("{status:?}").contains(secret),
                "status debug leaked secret"
            );
        }
    }

    fn fail_async_hook(message: &'static str) -> AsyncIoHook {
        Box::new(move || {
            Box::pin(async move { Err(message.to_string()) })
                as Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
        })
    }

    #[test]
    fn legacy_migration_matrix_enables_clamps_port_preserves_legacy_token_and_rewrites_v2() {
        let (_dir, ctx) = test_context();
        let legacy_token = valid_token("legacy-migration-token-000000");
        write_legacy(
            &ctx,
            json!({
                "enabled": true,
                "autoStart": true,
                "port": 80,
                "authToken": legacy_token
            }),
        );

        let (manager, _events) = make_manager(ctx.clone());
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Disabled);
        assert!(status.desired_config.enabled);
        assert_eq!(status.desired_config.bind_mode, McpBindMode::LocalOnly);
        assert_eq!(status.desired_config.port, DEFAULT_MCP_PORT_V2);
        assert_eq!(status.desired_config.access_mode(), McpAccessMode::ReadOnly);
        assert!(status.token_configured);
        assert_eq!(manager.get_token().unwrap().token, legacy_token);

        let settings = read_settings_json(&ctx);
        assert_eq!(settings["schemaVersion"], 3);
        assert_eq!(settings["enabled"], true);
        assert_eq!(settings["bindMode"]["kind"], "local_only");
        assert_eq!(settings["port"], DEFAULT_MCP_PORT_V2);
        assert_eq!(settings["permissions"]["localProcess"], false);
        assert_eq!(settings["permissions"]["readInfo"], true);
        assert_eq!(settings["allowedDirectories"], json!([]));
        assert!(settings.get("authToken").is_none());
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            legacy_token
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(token_store::token_file_path(&ctx.paths.data_dir))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        // 第二次启动走 v2 路径并幂等复用既有 Token。
        let (second, _) = make_manager(ctx);
        assert_eq!(second.get_status().desired_config, status.desired_config);
        assert_eq!(second.get_token().unwrap().token, legacy_token);
    }

    #[test]
    fn legacy_migration_disables_when_not_enabled_and_auto_start_both_true() {
        for (enabled, auto_start) in [(false, true), (true, false), (false, false)] {
            let (_dir, ctx) = test_context();
            write_legacy(
                &ctx,
                json!({
                    "enabled": enabled,
                    "autoStart": auto_start,
                    "port": 9123,
                    "authToken": valid_token("legacy-disabled-token-0000000")
                }),
            );
            let (manager, _) = make_manager(ctx);
            let status = manager.get_status();
            assert!(!status.desired_config.enabled);
            assert_eq!(status.desired_config.port, 9123);
            assert_eq!(status.desired_config.access_mode(), McpAccessMode::ReadOnly);
            assert!(status.token_configured);
        }
    }

    #[test]
    fn legacy_migration_applies_guard_clamps_before_rewriting_v2() {
        let (_dir, ctx) = test_context();
        write_legacy(
            &ctx,
            json!({
                "enabled": true,
                "autoStart": true,
                "port": 9000,
                "authToken": valid_token("legacy-guard-clamp-token-0000")
            }),
        );
        std::fs::write(
            revocation_guard_path(&ctx.paths.data_dir),
            br#"{"disableOnStartup":true,"forceReadOnly":true,"tokenRevokedUnpersisted":false}"#,
        )
        .unwrap();
        let (manager, _) = make_manager(ctx.clone());
        let status = manager.get_status();
        assert!(!status.desired_config.enabled);
        assert_eq!(status.desired_config.access_mode(), McpAccessMode::ReadOnly);
        let settings = read_settings_json(&ctx);
        assert_eq!(settings["enabled"], false);
        assert_eq!(settings["permissions"]["localProcess"], false);
        assert_eq!(settings["permissions"]["readInfo"], true);
        assert_eq!(settings["allowedDirectories"], json!([]));
    }

    #[test]
    fn existing_valid_token_is_reused_over_legacy_token_and_not_overwritten() {
        let (_dir, ctx) = test_context();
        let existing = valid_token("existing-token-0000000000000000");
        let legacy = valid_token("legacy-ignored-token-0000000000");
        std::fs::create_dir_all(&ctx.paths.data_dir).unwrap();
        std::fs::write(token_store::token_file_path(&ctx.paths.data_dir), &existing).unwrap();
        write_legacy(
            &ctx,
            json!({
                "enabled": true,
                "autoStart": false,
                "port": 8905,
                "authToken": legacy
            }),
        );
        let (manager, _) = make_manager(ctx.clone());
        assert_eq!(manager.get_token().unwrap().token, existing);
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            existing
        );
        assert_eq!(read_settings_json(&ctx)["schemaVersion"], 3);
    }

    #[tokio::test]
    async fn corrupt_token_fails_closed_without_overwrite_or_v2_rewrite() {
        let (_dir, ctx) = test_context();
        std::fs::create_dir_all(&ctx.paths.data_dir).unwrap();
        let token_path = token_store::token_file_path(&ctx.paths.data_dir);
        std::fs::write(&token_path, "corrupt-token").unwrap();
        write_legacy(
            &ctx,
            json!({
                "enabled": true,
                "autoStart": true,
                "port": 9010,
                "authToken": valid_token("legacy-fallback-token-00000000")
            }),
        );
        let (manager, _) = make_manager(ctx.clone());
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Failed);
        assert!(!status.desired_config.enabled);
        assert!(!status.token_configured);
        let err = manager.get_token().unwrap_err();
        assert!(!err.contains("legacy-fallback-token"));
        assert_eq!(
            std::fs::read_to_string(&token_path).unwrap(),
            "corrupt-token"
        );
        assert!(read_settings_json(&ctx).get("schemaVersion").is_none());
        let after_start = manager.start_initial_if_enabled().await;
        assert_ne!(after_start.state, McpServerState::Running);
        assert!(after_start.effective_listen_addr.is_none());
    }

    #[tokio::test]
    async fn token_revoked_guard_skips_token_read_disables_and_does_not_rewrite_legacy() {
        let (_dir, ctx) = test_context();
        std::fs::create_dir_all(&ctx.paths.data_dir).unwrap();
        let old_token = valid_token("old-revoked-token-000000000000");
        std::fs::write(
            token_store::token_file_path(&ctx.paths.data_dir),
            &old_token,
        )
        .unwrap();
        write_legacy(
            &ctx,
            json!({
                "enabled": true,
                "autoStart": true,
                "port": 9001,
                "authToken": old_token
            }),
        );
        std::fs::write(
            revocation_guard_path(&ctx.paths.data_dir),
            br#"{"disableOnStartup":false,"forceReadOnly":false,"tokenRevokedUnpersisted":true}"#,
        )
        .unwrap();
        let (manager, _) = make_manager(ctx.clone());
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Disabled);
        assert!(!status.desired_config.enabled);
        assert!(!status.token_configured);
        assert!(status.last_error.as_deref().unwrap().contains("轮换"));
        assert!(manager.get_token().is_err());
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            old_token
        );
        assert!(read_settings_json(&ctx).get("schemaVersion").is_none());
        let started = manager.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Disabled);
        assert!(started.effective_listen_addr.is_none());
    }

    #[tokio::test]
    async fn missing_token_uses_fresh_32_hex_when_legacy_token_invalid() {
        let (_dir, ctx) = test_context();
        write_legacy(
            &ctx,
            json!({
                "enabled": false,
                "autoStart": false,
                "port": 8901,
                "authToken": "short"
            }),
        );
        let (manager, _) = make_manager(ctx.clone());
        let token = manager.get_token().unwrap().token;
        assert!(fresh_32_hex(&token), "unexpected token: {token}");
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            token
        );
        assert_eq!(
            manager.start_initial_if_enabled().await.state,
            McpServerState::Disabled
        );
    }

    #[test]
    fn fresh_manager_defaults_disabled_and_generates_32_hex_token() {
        let (_dir, ctx) = test_context();
        let (manager, _) = make_manager(ctx);
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Disabled);
        assert_eq!(status.desired_config, McpConfig::default());
        assert!(status.token_configured);
        assert!(fresh_32_hex(&manager.get_token().unwrap().token));
        assert_eq!(status.tool_count, protocol::tool_catalog_items().len());
    }

    #[test]
    fn fresh_install_defaults_and_v2_migration_matrix_are_conservative() {
        // 1. 全新安装（无设置文件）：禁用、默认权限 read_info + local_process、目录为空。
        {
            let (_dir, ctx) = test_context();
            let (manager, _) = make_manager(ctx);
            let status = manager.get_status();
            assert_eq!(status.desired_config, McpConfig::default());
            assert!(!status.desired_config.enabled);
            assert_eq!(
                status.desired_config.permissions,
                McpPermissions {
                    read_info: true,
                    local_process: true,
                    ai_tools: false,
                    file_access: false,
                }
            );
            assert!(status.desired_config.allowed_directories.is_empty());
            assert_eq!(status.allowed_directories, Vec::<String>::new());
        }

        // 2. v2 read_only 迁移：不得提升 local_process / ai_tools / file_access，目录为空。
        {
            let (_dir, ctx) = test_context();
            write_legacy(
                &ctx,
                json!({
                    "schemaVersion": 2,
                    "enabled": true,
                    "bindMode": {"kind": "local_only"},
                    "port": 9001,
                    "accessMode": "read_only"
                }),
            );
            let (manager, _) = make_manager(ctx);
            let status = manager.get_status();
            assert_eq!(status.state, McpServerState::Disabled);
            assert!(status.desired_config.enabled);
            assert_eq!(status.desired_config.port, 9001);
            assert_eq!(
                status.desired_config.permissions,
                McpPermissions {
                    read_info: true,
                    local_process: false,
                    ai_tools: false,
                    file_access: false,
                }
            );
            assert!(status.desired_config.allowed_directories.is_empty());
            assert_eq!(status.access_mode, McpAccessMode::ReadOnly);
            assert!(status.last_error.is_none(), "{:?}", status.last_error);
        }

        // 3. v2 read_write 迁移：只开放 read_info + local_process；旧配置无法伪造 ai/file 权限或目录。
        {
            let (_dir, ctx) = test_context();
            write_legacy(
                &ctx,
                json!({
                    "schemaVersion": 2,
                    "enabled": true,
                    "bindMode": {"kind": "local_only"},
                    "port": 9002,
                    "accessMode": "read_write",
                    "permissions": {
                        "readInfo": true,
                        "localProcess": true,
                        "aiTools": true,
                        "fileAccess": true
                    },
                    "allowedDirectories": ["/"]
                }),
            );
            let (manager, _) = make_manager(ctx);
            let status = manager.get_status();
            assert!(status.desired_config.enabled);
            assert_eq!(
                status.desired_config.permissions,
                McpPermissions {
                    read_info: true,
                    local_process: true,
                    ai_tools: false,
                    file_access: false,
                }
            );
            assert!(status.desired_config.allowed_directories.is_empty());
            assert_eq!(status.access_mode, McpAccessMode::ReadWrite);
            assert!(status.last_error.is_none(), "{:?}", status.last_error);
        }

        // 4. 未知 schemaVersion：fail-closed（禁用 + 全部权限关闭），而非回退到宽松默认值。
        for bad_settings in [
            json!({
                "schemaVersion": 99,
                "enabled": true,
                "port": 9003,
                "permissions": {
                    "readInfo": true,
                    "localProcess": true,
                    "aiTools": true,
                    "fileAccess": true
                }
            }),
            json!({
                "schemaVersion": 3,
                "enabled": true,
                "port": 9003
            }),
            json!({
                "schemaVersion": 3,
                "enabled": true,
                "port": 9003,
                "permissions": {
                    "readInfo": true,
                    "localProcess": true,
                    "aiTools": false,
                    "fileAccess": false
                },
                "allowedDirectories": ["relative/path"]
            }),
        ] {
            let (_dir, ctx) = test_context();
            write_legacy(&ctx, bad_settings);
            let (manager, _) = make_manager(ctx);
            let status = manager.get_status();
            assert_eq!(status.state, McpServerState::Failed);
            assert!(!status.desired_config.enabled);
            assert_eq!(status.desired_config.permissions, McpPermissions::deny_all());
            assert!(status.desired_config.allowed_directories.is_empty());
            assert!(status.last_error.is_some());
        }

        // 5. 损坏 JSON：同样 fail-closed。
        {
            let (_dir, ctx) = test_context();
            fs::create_dir_all(&ctx.paths.data_dir).unwrap();
            fs::write(ctx.paths.data_dir.join(MCP_SETTINGS_FILE), b"{not-json").unwrap();
            let (manager, _) = make_manager(ctx);
            let status = manager.get_status();
            assert_eq!(status.state, McpServerState::Failed);
            assert!(!status.desired_config.enabled);
            assert_eq!(status.desired_config.permissions, McpPermissions::deny_all());
            assert!(status.last_error.is_some());
        }
    }

    #[tokio::test]
    async fn allowed_directories_validation_rejects_invalid_paths_and_normalizes_order() {
        let (dir, ctx) = test_context();
        let root = dir.path();
        let alpha = root.join("allowed-alpha");
        let beta = root.join("allowed-beta");
        let nested = alpha.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(&beta).unwrap();
        let file = root.join("not-a-dir.txt");
        fs::write(&file, b"x").unwrap();

        let alpha_canonical = canonical_string(&alpha);
        let beta_canonical = canonical_string(&beta);

        // 非法输入逐项拒绝并给出清晰原因。
        let relative = "relative/allowed".to_string();
        let err = validate_and_normalize_allowed_directories(&[relative]).unwrap_err();
        assert!(err.contains("绝对路径"), "{err}");

        let missing = root.join("missing-dir").to_string_lossy().into_owned();
        let err = validate_and_normalize_allowed_directories(&[missing]).unwrap_err();
        assert!(err.contains("不存在") || err.contains("无法访问"), "{err}");

        let file_arg = file.to_string_lossy().into_owned();
        let err = validate_and_normalize_allowed_directories(&[file_arg]).unwrap_err();
        assert!(err.contains("不是目录"), "{err}");

        #[cfg(unix)]
        {
            let link = root.join("allowed-link");
            std::os::unix::fs::symlink(&alpha, &link).unwrap();
            let err = validate_and_normalize_allowed_directories(&[
                link.to_string_lossy().into_owned(),
            ])
            .unwrap_err();
            assert!(err.contains("符号链接"), "{err}");

            // 中间符号链接与尾随分隔符伪装都必须拒绝。
            let real = root.join("real");
            let child = real.join("child");
            fs::create_dir_all(&child).unwrap();
            let alias = root.join("alias");
            std::os::unix::fs::symlink(&real, &alias).unwrap();

            let alias_child = alias.join("child").to_string_lossy().into_owned();
            let err = validate_and_normalize_allowed_directories(&[alias_child]).unwrap_err();
            assert!(err.contains("符号链接"), "{err}");

            let alias_slash = format!("{}/", alias.display());
            let err = validate_and_normalize_allowed_directories(&[alias_slash]).unwrap_err();
            assert!(err.contains("符号链接"), "{err}");

            let accepted = validate_and_normalize_allowed_directories(&[
                child.to_string_lossy().into_owned(),
            ])
            .unwrap();
            assert_eq!(accepted, vec![canonical_string(&child)]);
        }

        let temp_canonical = PathBuf::from(canonical_string(root));
        let fs_root: PathBuf = temp_canonical
            .components()
            .take_while(|component| matches!(component, Component::Prefix(_) | Component::RootDir))
            .collect();
        let root_arg = fs_root.to_string_lossy().into_owned();
        let err = validate_and_normalize_allowed_directories(&[root_arg]).unwrap_err();
        assert!(err.contains("根目录"), "{err}");

        #[cfg(windows)]
        {
            let err = validate_and_normalize_allowed_directories(&["/".to_string()]).unwrap_err();
            assert!(err.contains("必须为绝对路径"), "{err}");
        }

        let parent_segment = nested.join("..").to_string_lossy().into_owned();
        let err = validate_and_normalize_allowed_directories(&[parent_segment]).unwrap_err();
        assert!(err.contains("..") || err.contains("上级目录"), "{err}");

        // 规范化：canonicalize、`./` 归一、保持顺序并去重。
        let normalized = validate_and_normalize_allowed_directories(&[
            beta.clone().to_string_lossy().into_owned(),
            format!("{}/", alpha.display()),
            root.join("allowed-alpha/./").to_string_lossy().into_owned(),
        ])
        .unwrap();
        assert_eq!(normalized, vec![beta_canonical.clone(), alpha_canonical.clone()]);

        // apply_config 同样校验并规范化持久化。
        let (manager, _events) = make_manager(ctx.clone());
        let invalid = config_with_policy(
            9123,
            false,
            McpPermissions::default(),
            vec!["relative/allowed".to_string()],
        );
        let err = manager.apply_config(invalid).await.unwrap_err();
        assert!(err.contains("绝对路径"), "{err}");

        let accepted = config_with_policy(
            9123,
            false,
            McpPermissions::default(),
            vec![
                beta.to_string_lossy().into_owned(),
                alpha.to_string_lossy().into_owned(),
                beta.to_string_lossy().into_owned(),
            ],
        );
        let status = manager.apply_config(accepted).await.unwrap();
        assert_eq!(
            status.desired_config.allowed_directories,
            vec![beta_canonical.clone(), alpha_canonical.clone()]
        );
        assert_eq!(
            status.allowed_directories,
            vec![beta_canonical.clone(), alpha_canonical.clone()]
        );
        assert_eq!(
            read_settings_json(&ctx)["allowedDirectories"],
            json!([beta_canonical, alpha_canonical])
        );
    }

    #[test]
    fn windows_allowed_directory_identity_normalizes_legacy_verbatim_paths() {
        let simplified = r"F:\临时目录\字幕".to_string();
        let verbatim = r"\\?\F:\临时目录\字幕".to_string();
        assert_eq!(windows_allowed_directory_identity(&verbatim), simplified);

        #[cfg(not(windows))]
        assert_eq!(allowed_directory_identity(&verbatim), verbatim);

        #[cfg(windows)]
        {
            assert_eq!(allowed_directory_identity(&verbatim), simplified);
            assert_eq!(
                intersect_strings(&[verbatim.clone()], &[simplified.clone()]),
                vec![simplified.clone()]
            );
            assert!(!has_removed_directory(
                &[verbatim.clone()],
                &[simplified.clone()]
            ));

            let mut clamped = McpConfig::default();
            clamped.allowed_directories = vec![simplified.clone()];
            let guard = McpRevocationGuard {
                allowed_directories: Some(vec![verbatim.clone()]),
                ..Default::default()
            };
            apply_guard_clamps(&mut clamped, &guard);
            assert_eq!(clamped.allowed_directories, vec![simplified.clone()]);

            let (_dir, ctx) = test_context();
            fs::create_dir_all(&ctx.paths.data_dir).unwrap();
            save_revocation_guard(
                &ctx.paths.data_dir,
                &McpRevocationGuard {
                    allowed_directories: Some(vec![verbatim]),
                    ..Default::default()
                },
            )
            .unwrap();
            let loaded = load_revocation_guard(&ctx.paths.data_dir);
            assert_eq!(loaded.allowed_directories, Some(vec![simplified]));
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_guard_identity_preserves_verbatim_and_exact_case_sensitive_paths() {
        let verbatim = r"\\?\F:\字幕".to_string();
        assert_eq!(allowed_directory_identity(&verbatim), verbatim);

        let (_dir, ctx) = test_context();
        fs::create_dir_all(&ctx.paths.data_dir).unwrap();
        save_revocation_guard(
            &ctx.paths.data_dir,
            &McpRevocationGuard {
                allowed_directories: Some(vec![verbatim.clone()]),
                ..Default::default()
            },
        )
        .unwrap();
        let loaded = load_revocation_guard(&ctx.paths.data_dir);
        assert_eq!(loaded.allowed_directories, Some(vec![verbatim]));

        let upper = "/tmp/字幕/A".to_string();
        let lower = "/tmp/字幕/a".to_string();
        assert!(intersect_strings(&[upper.clone()], &[lower.clone()]).is_empty());
        assert!(has_removed_directory(&[upper.clone()], &[lower.clone()]));

        let mut clamped = McpConfig::default();
        clamped.allowed_directories = vec![upper];
        let guard = McpRevocationGuard {
            allowed_directories: Some(vec![lower]),
            ..Default::default()
        };
        apply_guard_clamps(&mut clamped, &guard);
        assert!(clamped.allowed_directories.is_empty());
    }

    #[tokio::test]
    async fn persistent_v3_guard_captures_reduction_when_no_instance_running() {
        let (_dir, ctx) = test_context();
        let (manager, _events) = make_manager(ctx.clone());
        let port = free_port();
        *manager.persist_settings_hook.lock().unwrap() =
            Some(fail_async_hook("模拟未运行实例降权写盘失败"));
        let read_only = McpPermissions::from_legacy_access_mode(McpAccessMode::ReadOnly);
        let err = manager
            .apply_config(config_with_policy(port, true, read_only, Vec::new()))
            .await
            .unwrap_err();
        assert!(err.contains("模拟未运行实例降权写盘失败"), "{err}");

        let guard = load_revocation_guard(&ctx.paths.data_dir);
        assert!(guard.enabled);
        assert_eq!(guard.permissions, read_only);
        assert_eq!(guard.allowed_directories, Some(Vec::new()));
        assert!(!guard.token_revoked_unpersisted);

        let (restarted, _events2) = make_manager(ctx.clone());
        let status = restarted.get_status();
        assert!(!status.desired_config.enabled);
        assert_eq!(status.desired_config.permissions, read_only);
        assert_eq!(status.access_mode, McpAccessMode::ReadOnly);
    }

    #[tokio::test]
    async fn persistent_v3_guard_captures_permission_bit_reduction_across_restart() {
        let (_dir, ctx) = test_context();
        let (manager, events) = make_manager(ctx.clone());
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        let full = McpPermissions::all();
        let reduced = McpPermissions {
            read_info: true,
            local_process: true,
            ai_tools: false,
            file_access: true,
        };
        manager
            .apply_config(config_with_policy(port, true, full, Vec::new()))
            .await
            .unwrap();

        *manager.persist_settings_hook.lock().unwrap() =
            Some(fail_async_hook("模拟 v3 权限位降权写盘失败"));
        let err = manager
            .apply_config(config_with_policy(port, true, reduced, Vec::new()))
            .await
            .unwrap_err();
        assert!(err.contains("模拟 v3 权限位降权写盘失败"), "{err}");

        let guard = load_revocation_guard(&ctx.paths.data_dir);
        assert!(guard.enabled);
        assert_eq!(guard.permissions, reduced);
        assert_eq!(guard.allowed_directories, Some(Vec::new()));
        assert!(!guard.token_revoked_unpersisted);
        assert!(read_settings_json(&ctx)["permissions"]["aiTools"] == true);

        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        let (restarted, events2) = make_manager(ctx.clone());
        let restarted_status = restarted.get_status();
        assert!(restarted_status.desired_config.enabled);
        assert_eq!(restarted_status.desired_config.permissions, reduced);
        assert!(restarted_status.desired_config.allowed_directories.is_empty());
        let started = restarted.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Running);
        assert_eq!(
            started.effective_config.as_ref().unwrap().permissions,
            reduced
        );
        assert!(restarted.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        assert_statuses_do_not_leak(&events, &token);
        assert_statuses_do_not_leak(&events2, &token);
    }

    #[tokio::test]
    async fn persistent_v3_guard_captures_directory_removal_and_mixed_changes() {
        for (old_dirs, new_dirs, kept) in [
            (vec!["alpha", "beta"], vec!["alpha"], vec!["alpha"]),
            (vec!["alpha", "beta"], vec!["alpha", "gamma"], vec!["alpha"]),
        ] {
            let (dir, ctx) = test_context();
            let root = dir.path();
            for name in ["alpha", "beta", "gamma"] {
                fs::create_dir_all(root.join(name)).unwrap();
            }
            let to_strings = |names: &[&str]| {
                names
                    .iter()
                    .map(|name| canonical_string(&root.join(name)))
                    .collect::<Vec<_>>()
            };
            let old_paths = to_strings(&old_dirs);
            let new_paths = to_strings(&new_dirs);
            let kept_paths = to_strings(&kept);
            let port = free_port();
            let (manager, events) = make_manager(ctx.clone());
            manager
                .apply_config(config_with_policy(
                    port,
                    true,
                    McpPermissions::all(),
                    old_paths.clone(),
                ))
                .await
                .unwrap();

            *manager.persist_settings_hook.lock().unwrap() =
                Some(fail_async_hook("模拟 v3 目录白名单写盘失败"));
            let err = manager
                .apply_config(config_with_policy(
                    port,
                    true,
                    McpPermissions::all(),
                    new_paths.clone(),
                ))
                .await
                .unwrap_err();
            assert!(err.contains("模拟 v3 目录白名单写盘失败"), "{err}");

            let guard = load_revocation_guard(&ctx.paths.data_dir);
            assert!(guard.enabled);
            assert_eq!(guard.permissions, McpPermissions::all());
            assert_eq!(guard.allowed_directories, Some(kept_paths.clone()));

            let status = manager.get_status();
            assert_eq!(status.desired_config.allowed_directories, new_paths);
            assert_eq!(
                status
                    .effective_config
                    .as_ref()
                    .unwrap()
                    .allowed_directories,
                kept_paths
            );

            assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
            let (restarted, events2) = make_manager(ctx.clone());
            let restarted_status = restarted.get_status();
            assert_eq!(
                restarted_status.desired_config.allowed_directories,
                kept_paths
            );
            let started = restarted.start_initial_if_enabled().await;
            assert_eq!(started.state, McpServerState::Running);
            assert_eq!(
                started
                    .effective_config
                    .as_ref()
                    .unwrap()
                    .allowed_directories,
                kept_paths
            );
            assert!(restarted.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
            assert_statuses_do_not_leak(&events, &manager.get_token().unwrap().token);
            assert_statuses_do_not_leak(
                &events2,
                &restarted.get_token().unwrap().token,
            );
        }
    }

    #[test]
    fn legacy_v2_revocation_guard_file_fails_closed_for_v3_permissions_and_dirs() {
        for (disable_on_startup, force_read_only, token_revoked) in [
            (false, false, false),
            (false, true, false),
            (true, false, true),
        ] {
            let (_dir, ctx) = test_context();
            fs::create_dir_all(&ctx.paths.data_dir).unwrap();
            fs::write(
                revocation_guard_path(&ctx.paths.data_dir),
                serde_json::to_vec(&json!({
                    "disableOnStartup": disable_on_startup,
                    "forceReadOnly": force_read_only,
                    "tokenRevokedUnpersisted": token_revoked
                }))
                .unwrap(),
            )
            .unwrap();
            let guard = load_revocation_guard(&ctx.paths.data_dir);
            assert_eq!(guard.enabled, !disable_on_startup);
            assert_eq!(
                guard.permissions,
                McpPermissions {
                    read_info: true,
                    local_process: false,
                    ai_tools: false,
                    file_access: false,
                }
            );
            assert_eq!(guard.allowed_directories, Some(Vec::new()));
            assert_eq!(guard.token_revoked_unpersisted, token_revoked);
        }

        // 旧版守护文件叠加 v3 设置：只保留 read_info，目录白名单被清空。
        let (dir, ctx) = test_context();
        let allowed = dir.path().join("allowed");
        fs::create_dir_all(&allowed).unwrap();
        write_legacy(
            &ctx,
            json!({
                "schemaVersion": 3,
                "enabled": true,
                "port": 9004,
                "permissions": {
                    "readInfo": true,
                    "localProcess": true,
                    "aiTools": true,
                    "fileAccess": true
                },
                "allowedDirectories": [allowed.to_string_lossy().into_owned()]
            }),
        );
        fs::create_dir_all(&ctx.paths.data_dir).unwrap();
        fs::write(
            revocation_guard_path(&ctx.paths.data_dir),
            br#"{"disableOnStartup":false,"forceReadOnly":false,"tokenRevokedUnpersisted":false}"#,
        )
        .unwrap();
        let (manager, _) = make_manager(ctx);
        let status = manager.get_status();
        assert!(status.desired_config.enabled);
        assert_eq!(
            status.desired_config.permissions,
            McpPermissions {
                read_info: true,
                local_process: false,
                ai_tools: false,
                file_access: false,
            }
        );
        assert!(status.desired_config.allowed_directories.is_empty());
    }

    #[test]
    fn mixed_revocation_guard_fails_closed() {
        for flag in ["disableOnStartup", "forceReadOnly"] {
            let (_dir, ctx) = test_context();
            fs::create_dir_all(&ctx.paths.data_dir).unwrap();
            let mut guard_json = json!({
                "enabled": true,
                "permissions": {
                    "readInfo": true,
                    "localProcess": true,
                    "aiTools": true,
                    "fileAccess": true
                },
                "allowedDirectories": null,
                "tokenRevokedUnpersisted": false
            });
            guard_json
                .as_object_mut()
                .unwrap()
                .insert(flag.to_string(), json!(true));
            fs::write(
                revocation_guard_path(&ctx.paths.data_dir),
                serde_json::to_vec(&guard_json).unwrap(),
            )
            .unwrap();

            let guard = load_revocation_guard(&ctx.paths.data_dir);
            assert_eq!(guard, McpRevocationGuard::conservative(), "flag={flag}");
            assert!(!guard.enabled, "flag={flag}");
            assert_eq!(guard.permissions, McpPermissions::deny_all(), "flag={flag}");
            assert_eq!(guard.allowed_directories, Some(Vec::new()), "flag={flag}");
        }
    }

    #[test]
    fn corrupt_or_symlink_guard_is_conservative_all_true() {
        let (_dir, ctx) = test_context();
        std::fs::create_dir_all(&ctx.paths.data_dir).unwrap();
        let guard_path = revocation_guard_path(&ctx.paths.data_dir);
        std::fs::write(&guard_path, b"not-json").unwrap();
        let loaded = load_revocation_guard(&ctx.paths.data_dir);
        assert_eq!(loaded, McpRevocationGuard::conservative());
        let (manager, _) = make_manager(ctx.clone());
        let status = manager.get_status();
        assert!(!status.desired_config.enabled);
        assert_eq!(status.desired_config.access_mode(), McpAccessMode::ReadOnly);
        assert!(!status.token_configured);
        assert!(manager.get_token().is_err());

        #[cfg(unix)]
        {
            let (_dir2, ctx2) = test_context();
            std::fs::create_dir_all(&ctx2.paths.data_dir).unwrap();
            let outside = ctx2.paths.data_dir.join("outside-guard.json");
            std::fs::write(&outside, b"{}").unwrap();
            std::os::unix::fs::symlink(&outside, revocation_guard_path(&ctx2.paths.data_dir))
                .unwrap();
            assert_eq!(
                load_revocation_guard(&ctx2.paths.data_dir),
                McpRevocationGuard::conservative()
            );
        }
    }

    #[tokio::test]
    async fn legacy_rewrite_failure_forces_disabled_failed_redacted_and_no_autostart() {
        let (_dir, ctx) = test_context();
        let legacy_token = valid_token("legacy-rewrite-token-000000000");
        write_legacy(
            &ctx,
            json!({
                "enabled": true,
                "autoStart": true,
                "port": 9002,
                "authToken": legacy_token
            }),
        );
        let (events, callback) = callback_recorder();
        let manager = McpManager::new_with_faults(
            ctx.clone(),
            callback,
            StartupFaults {
                fail_legacy_rewrite: true,
                fail_token_write: false,
            },
        );
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Failed);
        assert!(!status.desired_config.enabled);
        assert!(status.token_configured);
        let error = status.last_error.as_deref().unwrap();
        assert!(error.contains("迁移"));
        assert_eq!(manager.get_token().unwrap().token, legacy_token);
        assert!(read_settings_json(&ctx).get("schemaVersion").is_none());
        let after = manager.start_initial_if_enabled().await;
        assert_eq!(after.state, McpServerState::Failed);
        assert!(after.effective_listen_addr.is_none());
        assert_statuses_do_not_leak(&events, &legacy_token);
    }

    #[tokio::test]
    async fn token_write_failure_during_startup_fails_closed_without_v2_rewrite() {
        let (_dir, ctx) = test_context();
        let legacy_token = valid_token("startup-write-fail-token-000");
        write_legacy(
            &ctx,
            json!({
                "enabled": true,
                "autoStart": true,
                "port": 9011,
                "authToken": legacy_token
            }),
        );
        let (events, callback) = callback_recorder();
        let manager = McpManager::new_with_faults(
            ctx.clone(),
            callback,
            StartupFaults {
                fail_legacy_rewrite: false,
                fail_token_write: true,
            },
        );
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Failed);
        assert!(!status.desired_config.enabled);
        assert!(!status.token_configured);
        let error = status.last_error.as_deref().unwrap();
        assert!(error.contains("写入 MCP Token 失败"), "{error}");
        assert!(!error.contains(&legacy_token), "{error}");
        assert!(manager.get_token().is_err());
        assert!(read_settings_json(&ctx).get("schemaVersion").is_none());
        assert!(!token_store::token_file_path(&ctx.paths.data_dir).exists());
        let started = manager.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Failed);
        assert!(started.effective_listen_addr.is_none());
        assert_statuses_do_not_leak(&events, &legacy_token);
    }

    #[tokio::test]
    async fn apply_enabled_serves_health_and_mcp_then_disable_releases_listener() {
        let (_dir, ctx) = test_context();
        let (manager, events) = make_manager(ctx.clone());
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        let config = enabled_config(port, McpAccessMode::ReadOnly);
        let status = manager.apply_config(config.clone()).await.unwrap();
        assert_eq!(status.state, McpServerState::Running);
        assert_eq!(status.desired_config, config);
        assert_eq!(status.effective_config, Some(config.clone()));
        assert_eq!(
            status.effective_listen_addr.as_deref(),
            Some(format!("127.0.0.1:{port}").as_str())
        );
        assert!(status.token_configured);
        assert!(status.last_error.is_none());
        let settings = read_settings_json(&ctx);
        assert_eq!(settings["schemaVersion"], 3);
        assert_eq!(settings["enabled"], true);
        assert_eq!(settings["port"], port);
        assert_eq!(settings["permissions"]["localProcess"], false);
        assert_eq!(settings["permissions"]["readInfo"], true);
        assert_eq!(settings["allowedDirectories"], json!([]));
        assert!(settings.get("authToken").is_none());

        let client = http_client();
        let health = health_request(&client, port).await;
        assert_eq!(health.status(), reqwest::StatusCode::OK);
        let ping = post_mcp(
            &client,
            port,
            &token,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(ping.status(), reqwest::StatusCode::OK);
        assert_eq!(ping.json::<Value>().await.unwrap()["result"], json!({}));
        let unauthorized = post_mcp(
            &client,
            port,
            &valid_token("wrong-token"),
            json!({"jsonrpc": "2.0", "id": 2, "method": "ping"}),
        )
        .await;
        assert_eq!(unauthorized.status(), reqwest::StatusCode::UNAUTHORIZED);

        let disabled = disabled_config(port, McpAccessMode::ReadOnly);
        let status = manager.apply_config(disabled.clone()).await.unwrap();
        assert_eq!(status.state, McpServerState::Disabled);
        assert_eq!(status.desired_config, disabled);
        assert!(status.effective_config.is_none());
        assert!(status.effective_listen_addr.is_none());
        assert_eq!(read_settings_json(&ctx)["enabled"], false);
        let stopped_health = client
            .get(format!("http://127.0.0.1:{port}/health"))
            .send()
            .await;
        assert!(stopped_health.is_err(), "停用后 HTTP 不应继续监听");
        let rebound = tokio::net::TcpListener::bind(("127.0.0.1", port)).await;
        assert!(rebound.is_ok(), "停用后端口应释放");
        manager.wait_for_notifications_idle().await;
        let snapshot = events.lock().unwrap().clone();
        assert_eq!(snapshot.last().unwrap().state, McpServerState::Disabled);
        assert_statuses_do_not_leak(&events, &token);
    }

    #[tokio::test]
    async fn prebind_port_conflict_rolls_back_and_preserves_old_listener_and_settings() {
        let (_dir, ctx) = test_context();
        let (manager, events) = make_manager(ctx.clone());
        let token = manager.get_token().unwrap().token;
        let old_port = free_port();
        let old_config = enabled_config(old_port, McpAccessMode::ReadOnly);
        manager.apply_config(old_config.clone()).await.unwrap();

        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();
        let next = enabled_config(occupied_port, McpAccessMode::ReadOnly);
        let err = manager.apply_config(next.clone()).await.unwrap_err();
        assert!(!err.contains(&token), "{err}");

        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Running);
        assert_eq!(status.desired_config, next);
        assert_eq!(status.effective_config, Some(old_config.clone()));
        assert_eq!(
            status.effective_listen_addr.as_deref(),
            Some(format!("127.0.0.1:{old_port}").as_str())
        );
        let last_error = status.last_error.as_deref().unwrap();
        assert!(!last_error.contains(&token), "{last_error}");
        assert_eq!(read_settings_json(&ctx)["port"], old_port);
        assert_eq!(
            load_revocation_guard(&ctx.paths.data_dir),
            McpRevocationGuard::default()
        );

        let client = http_client();
        assert_eq!(
            health_request(&client, old_port).await.status(),
            reqwest::StatusCode::OK
        );
        let ping = post_mcp(
            &client,
            old_port,
            &token,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(ping.status(), reqwest::StatusCode::OK);
        manager.wait_for_notifications_idle().await;
        assert_eq!(
            events.lock().unwrap().last().unwrap().state,
            McpServerState::Running
        );
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        manager.wait_for_notifications_idle().await;
        drop(occupied);
        assert_statuses_do_not_leak(&events, &token);
    }

    #[tokio::test]
    async fn combined_port_switch_and_downgrade_bind_failure_keeps_old_listener_read_only() {
        let (_dir, ctx) = test_context();
        let (manager, events) = make_manager(ctx.clone());
        let token = manager.get_token().unwrap().token;
        let old_port = free_port();
        let read_write = enabled_config(old_port, McpAccessMode::ReadWrite);
        manager.apply_config(read_write.clone()).await.unwrap();
        let client = http_client();
        let rw_call = call_tool(&client, old_port, &token, "subtitle_pgs_create_job").await;
        assert_not_readonly_denied(&rw_call);

        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();
        let next = enabled_config(occupied_port, McpAccessMode::ReadOnly);
        let err = manager.apply_config(next.clone()).await.unwrap_err();
        assert!(!err.contains(&token), "{err}");

        let guard = load_revocation_guard(&ctx.paths.data_dir);
        assert!(!guard.permissions.local_process);
        assert!(guard.enabled);
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Running);
        assert_eq!(status.desired_config, next);
        let expected_old_ro = McpConfig {
            permissions: McpPermissions::from_legacy_access_mode(McpAccessMode::ReadOnly),
            ..read_write.clone()
        };
        assert_eq!(status.effective_config, Some(expected_old_ro));
        assert_eq!(status.access_mode, McpAccessMode::ReadOnly);
        assert_eq!(
            status.effective_listen_addr.as_deref(),
            Some(format!("127.0.0.1:{old_port}").as_str())
        );
        // 预绑定失败前尚未写配置，因此磁盘仍为旧 RW，但守护已强制只读。
        let settings = read_settings_json(&ctx);
        assert_eq!(settings["port"], old_port);
        assert_eq!(settings["permissions"]["localProcess"], true);
        assert_eq!(settings["permissions"]["readInfo"], true);

        assert_eq!(
            health_request(&client, old_port).await.status(),
            reqwest::StatusCode::OK
        );
        let tight_call = call_tool(&client, old_port, &token, "subtitle_pgs_create_job").await;
        assert_readonly_denied(&tight_call);
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        drop(occupied);

        // 重启后守护仍钳制为只读，真实 TCP 写入继续被拒。
        let (restarted, events2) = make_manager(ctx.clone());
        let started = restarted.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Running);
        assert_eq!(
            started.effective_config.as_ref().unwrap().access_mode(),
            McpAccessMode::ReadOnly
        );
        let restarted_token = restarted.get_token().unwrap().token;
        let after_restart = call_tool(
            &client,
            old_port,
            &restarted_token,
            "subtitle_pgs_create_job",
        )
        .await;
        assert_readonly_denied(&after_restart);
        assert!(restarted.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        assert_statuses_do_not_leak(&events, &token);
        assert_statuses_do_not_leak(&events2, &restarted_token);
    }

    #[tokio::test]
    async fn hot_downgrade_blocks_write_tool_without_restarting_listener() {
        let (_dir, ctx) = test_context();
        let (manager, events) = make_manager(ctx.clone());
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        let read_write = enabled_config(port, McpAccessMode::ReadWrite);
        let read_only = enabled_config(port, McpAccessMode::ReadOnly);
        manager.apply_config(read_write.clone()).await.unwrap();
        let ctx_before = manager.running_ctx().expect("应存在运行实例");
        let client = http_client();
        let rw_call = call_tool(&client, port, &token, "subtitle_pgs_create_job").await;
        assert_not_readonly_denied(&rw_call);

        let status = manager.apply_config(read_only.clone()).await.unwrap();
        assert_eq!(status.state, McpServerState::Running);
        assert_eq!(status.desired_config, read_only);
        assert_eq!(status.effective_config, Some(read_only.clone()));
        assert_eq!(status.access_mode, McpAccessMode::ReadOnly);
        assert_eq!(
            status.effective_listen_addr.as_deref(),
            Some(format!("127.0.0.1:{port}").as_str())
        );
        let ctx_after = manager.running_ctx().expect("应存在运行实例");
        assert!(Arc::ptr_eq(&ctx_before, &ctx_after), "热降权不得重建实例");
        assert_eq!(read_settings_json(&ctx)["permissions"]["localProcess"], false);
        assert_eq!(
            health_request(&client, port).await.status(),
            reqwest::StatusCode::OK
        );
        let ro_call = call_tool(&client, port, &token, "subtitle_pgs_create_job").await;
        assert_readonly_denied(&ro_call);
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        assert_statuses_do_not_leak(&events, &token);
    }

    #[tokio::test]
    async fn hot_downgrade_persist_failure_sets_guard_and_never_restores_read_write() {
        let (_dir, ctx) = test_context();
        let (manager, events) = make_manager(ctx.clone());
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        let read_write = enabled_config(port, McpAccessMode::ReadWrite);
        let read_only = enabled_config(port, McpAccessMode::ReadOnly);
        manager.apply_config(read_write.clone()).await.unwrap();
        let ctx_before = manager.running_ctx().expect("应存在运行实例");

        *manager.persist_settings_hook.lock().unwrap() =
            Some(fail_async_hook("模拟同地址降权写盘失败"));
        let err = manager.apply_config(read_only.clone()).await.unwrap_err();
        assert!(err.contains("模拟同地址降权写盘失败"), "{err}");
        assert!(!err.contains(&token), "{err}");
        let guard = load_revocation_guard(&ctx.paths.data_dir);
        assert!(!guard.permissions.local_process);
        assert!(guard.enabled);

        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Running);
        assert_eq!(status.desired_config, read_only);
        assert_eq!(status.access_mode, McpAccessMode::ReadOnly);
        let effective = status.effective_config.as_ref().unwrap();
        assert_eq!(effective.port, port);
        assert_eq!(effective.access_mode(), McpAccessMode::ReadOnly);
        let ctx_after = manager.running_ctx().expect("应存在运行实例");
        assert!(Arc::ptr_eq(&ctx_before, &ctx_after));
        let client = http_client();
        let blocked = call_tool(&client, port, &token, "subtitle_pgs_create_job").await;
        assert_readonly_denied(&blocked);
        // 配置写盘失败保留旧磁盘内容，但守护记录阻止重启后恢复写权限。
        assert_eq!(read_settings_json(&ctx)["permissions"]["localProcess"], true);

        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        let (restarted, events2) = make_manager(ctx.clone());
        let started = restarted.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Running);
        assert_eq!(
            started.effective_config.as_ref().unwrap().access_mode(),
            McpAccessMode::ReadOnly
        );
        let restarted_token = restarted.get_token().unwrap().token;
        let blocked_after =
            call_tool(&client, port, &restarted_token, "subtitle_pgs_create_job").await;
        assert_readonly_denied(&blocked_after);
        assert!(restarted.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        assert_statuses_do_not_leak(&events, &token);
        assert_statuses_do_not_leak(&events2, &restarted_token);
    }

    #[tokio::test]
    async fn rotate_token_invalidates_old_immediately_and_new_token_succeeds() {
        let (_dir, ctx) = test_context();
        let (manager, events) = make_manager(ctx.clone());
        let old_token = manager.get_token().unwrap().token;
        let port = free_port();
        manager
            .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
            .await
            .unwrap();
        let client = http_client();
        let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
        assert_eq!(
            post_mcp(&client, port, &old_token, ping.clone())
                .await
                .status(),
            reqwest::StatusCode::OK
        );

        let new_token = manager.rotate_token().await.unwrap().token;
        assert_ne!(new_token, old_token);
        assert!(fresh_32_hex(&new_token));
        assert_eq!(manager.get_token().unwrap().token, new_token);
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            new_token
        );
        assert_eq!(
            post_mcp(&client, port, &old_token, ping.clone())
                .await
                .status(),
            reqwest::StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            post_mcp(&client, port, &new_token, ping).await.status(),
            reqwest::StatusCode::OK
        );
        let guard = load_revocation_guard(&ctx.paths.data_dir);
        assert!(!guard.token_revoked_unpersisted);
        let status = manager.get_status();
        assert!(status.token_configured);
        assert!(status.last_error.is_none());
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        assert_statuses_do_not_leak(&events, &old_token);
        assert_statuses_do_not_leak(&events, &new_token);
    }

    #[tokio::test]
    async fn rotate_token_disk_failure_writes_guard_and_restart_refuses_stale_token_and_enable() {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let old_token = manager.get_token().unwrap().token;
        let port = free_port();
        manager
            .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
            .await
            .unwrap();

        let captured_new = Arc::new(StdMutex::new(None::<String>));
        let hook_manager = Arc::clone(&manager);
        let hook_captured = Arc::clone(&captured_new);
        *manager.write_token_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let visible = hook_manager
                    .current_token()
                    .expect("切换窗口内内存新 Token 应已更新");
                *hook_captured.lock().unwrap() = Some(visible);
                Err("模拟轮换 Token 写盘失败".to_string())
            })
        }));
        let err = manager.rotate_token().await.unwrap_err();
        let new_token = captured_new
            .lock()
            .unwrap()
            .clone()
            .expect("应捕获新 Token");
        assert_ne!(new_token, old_token);
        assert!(err.contains("模拟轮换 Token 写盘失败"), "{err}");
        assert!(!err.contains(&old_token), "{err}");
        assert!(!err.contains(&new_token), "{err}");

        let guard = load_revocation_guard(&ctx.paths.data_dir);
        assert!(guard.token_revoked_unpersisted);
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            old_token
        );
        assert!(manager.get_token().is_err());
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Running);
        let last_error = status.last_error.as_deref().unwrap();
        assert!(!last_error.contains(&old_token), "{last_error}");
        assert!(!last_error.contains(&new_token), "{last_error}");
        let client = http_client();
        let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
        assert_eq!(
            post_mcp(&client, port, &old_token, ping.clone())
                .await
                .status(),
            reqwest::StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            post_mcp(&client, port, &new_token, ping.clone())
                .await
                .status(),
            reqwest::StatusCode::OK
        );
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);

        let (restarted, events2) = make_manager(ctx.clone());
        let restarted_status = restarted.get_status();
        assert_eq!(restarted_status.state, McpServerState::Disabled);
        assert!(!restarted_status.desired_config.enabled);
        assert!(!restarted_status.token_configured);
        assert!(restarted.get_token().is_err());
        let started = restarted.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Disabled);
        assert!(started.effective_listen_addr.is_none());
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            old_token
        );
        let rebound = std::net::TcpListener::bind(("127.0.0.1", port));
        assert!(rebound.is_ok(), "重启后不得监听旧端口");
        drop(rebound);
        let attempted = client
            .post(format!("http://127.0.0.1:{port}/mcp"))
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("authorization", format!("Bearer {old_token}"))
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await;
        assert!(attempted.is_err());
        assert_statuses_do_not_leak(&events, &old_token);
        assert_statuses_do_not_leak(&events, &new_token);
        assert_statuses_do_not_leak(&events2, &old_token);
    }

    #[tokio::test]
    async fn disable_persist_failure_sets_disable_guard_and_blocks_auto_start_after_restart() {
        let (_dir, ctx) = test_context();
        let (manager, events) = make_manager(ctx.clone());
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        let read_write = enabled_config(port, McpAccessMode::ReadWrite);
        manager.apply_config(read_write.clone()).await.unwrap();

        *manager.persist_settings_hook.lock().unwrap() =
            Some(fail_async_hook("模拟停用配置写盘失败"));
        let disabled = disabled_config(port, McpAccessMode::ReadOnly);
        let err = manager.apply_config(disabled.clone()).await.unwrap_err();
        assert!(err.contains("模拟停用配置写盘失败"), "{err}");
        assert!(!err.contains(&token), "{err}");
        let guard = load_revocation_guard(&ctx.paths.data_dir);
        assert!(!guard.enabled);
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Disabled);
        assert_eq!(status.desired_config, disabled);
        assert!(status.effective_config.is_none());
        assert!(status.effective_listen_addr.is_none());
        let client = http_client();
        assert!(client
            .get(format!("http://127.0.0.1:{port}/health"))
            .send()
            .await
            .is_err());

        let (restarted, events2) = make_manager(ctx.clone());
        let restarted_status = restarted.get_status();
        assert!(!restarted_status.desired_config.enabled);
        assert_eq!(restarted_status.access_mode, McpAccessMode::ReadOnly);
        let started = restarted.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Disabled);
        assert!(started.effective_listen_addr.is_none());
        let rebound = std::net::TcpListener::bind(("127.0.0.1", port));
        assert!(rebound.is_ok(), "守护禁止重启后恢复监听");
        drop(rebound);
        assert_statuses_do_not_leak(&events, &token);
        assert_statuses_do_not_leak(&events2, &token);
    }

    #[tokio::test]
    async fn guard_write_failure_reports_unconfirmed_persistence_and_keeps_in_memory_revocation() {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let old_token = manager.get_token().unwrap().token;
        let port = free_port();
        manager
            .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
            .await
            .unwrap();

        *manager.guard_write_hook.lock().unwrap() = Some(fail_async_hook("模拟守护记录写盘失败"));
        let err = manager.rotate_token().await.unwrap_err();
        let new_token = manager.current_token().expect("进程内新 Token 应已更新");
        assert_ne!(new_token, old_token);
        assert!(err.contains("当前进程已立即撤权"), "{err}");
        assert!(err.contains("磁盘持久性未确认"), "{err}");
        assert!(err.contains("模拟守护记录写盘失败"), "{err}");
        assert!(!err.contains(&old_token), "{err}");
        assert!(!err.contains(&new_token), "{err}");
        assert!(
            manager.guard_snapshot().token_revoked_unpersisted,
            "即使守护写盘失败，内存必须立即撤权"
        );
        assert!(!load_revocation_guard(&ctx.paths.data_dir).token_revoked_unpersisted);
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            old_token
        );
        assert!(manager.get_token().is_err());
        let status = manager.get_status();
        let last_error = status.last_error.as_deref().unwrap();
        assert!(!last_error.contains(&old_token), "{last_error}");
        assert!(!last_error.contains(&new_token), "{last_error}");
        let client = http_client();
        let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
        assert_eq!(
            post_mcp(&client, port, &old_token, ping.clone())
                .await
                .status(),
            reqwest::StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            post_mcp(&client, port, &new_token, ping).await.status(),
            reqwest::StatusCode::OK
        );
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        assert_statuses_do_not_leak(&events, &old_token);
        assert_statuses_do_not_leak(&events, &new_token);
    }

    #[tokio::test]
    async fn shutdown_for_app_exit_seals_late_operations_drains_and_never_leaks_token() {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let token = manager.get_token().unwrap().token;
        let old_port = free_port();
        manager
            .apply_config(enabled_config(old_port, McpAccessMode::ReadOnly))
            .await
            .unwrap();

        let new_port = free_port();
        let next_config = enabled_config(new_port, McpAccessMode::ReadOnly);
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *manager.persist_settings_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let _ = entered_tx.send(());
                let _ = release_rx.await;
                Ok(())
            })
        }));
        let apply_manager = Arc::clone(&manager);
        let apply_next = next_config.clone();
        let apply_task = tokio::spawn(async move { apply_manager.apply_config(apply_next).await });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();

        let shutdown_manager = Arc::clone(&manager);
        let shutdown_task =
            tokio::spawn(async move { shutdown_manager.shutdown_for_app_exit().await });
        for _ in 0..200 {
            if manager.shutting_down.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(manager.shutting_down.load(Ordering::SeqCst));

        let late_apply = manager.apply_config(next_config.clone()).await.unwrap_err();
        assert!(late_apply.contains("正在退出"), "{late_apply}");
        let late_rotate = manager.rotate_token().await.unwrap_err();
        assert!(late_rotate.contains("正在退出"), "{late_rotate}");

        release_tx.send(()).unwrap();
        let apply_result = tokio::time::timeout(Duration::from_secs(3), apply_task)
            .await
            .unwrap()
            .unwrap();
        let apply_err = apply_result.expect_err("退出后不得安装新监听");
        assert!(apply_err.contains("正在退出"), "{apply_err}");
        let stopped = tokio::time::timeout(Duration::from_secs(4), shutdown_task)
            .await
            .unwrap()
            .unwrap();
        assert!(stopped, "退出停服应在默认 3 秒内完成排空");

        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Disabled);
        assert!(status.effective_config.is_none());
        assert!(status.effective_listen_addr.is_none());
        assert!(status.last_error.is_none());
        // 退出后即使 desired 仍为启用，也绝不再接受迟到的启动/配置/轮换。
        let late_start = manager.start_initial_if_enabled().await;
        assert_eq!(late_start.state, McpServerState::Disabled);
        assert!(late_start.effective_listen_addr.is_none());
        assert!(manager.apply_config(next_config).await.is_err());
        assert!(manager.rotate_token().await.is_err());
        manager.wait_for_notifications_idle().await;
        let snapshot = events.lock().unwrap().clone();
        assert!(!snapshot.is_empty());
        assert_eq!(snapshot.last().unwrap().state, McpServerState::Disabled);
        for item in &snapshot {
            if let Some(last_error) = &item.last_error {
                assert!(!last_error.contains(&token), "{last_error}");
            }
        }
        let client = http_client();
        for port in [old_port, new_port] {
            assert!(client
                .get(format!("http://127.0.0.1:{port}/health"))
                .send()
                .await
                .is_err());
            let rebound = tokio::net::TcpListener::bind(("127.0.0.1", port)).await;
            assert!(rebound.is_ok(), "port {port} 应已释放");
        }
        assert_statuses_do_not_leak(&events, &token);
    }

    #[tokio::test]
    async fn revocation_survives_interrupted_commit_read_write_to_read_only() {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        let read_write = enabled_config(port, McpAccessMode::ReadWrite);
        let read_only = enabled_config(port, McpAccessMode::ReadOnly);
        manager.apply_config(read_write.clone()).await.unwrap();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        *manager.persist_settings_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let _ = entered_tx.send(());
                std::future::pending::<Result<(), String>>().await
            })
        }));

        let apply_manager = Arc::clone(&manager);
        let apply_task = tokio::spawn(async move { apply_manager.apply_config(read_only).await });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();

        // 在 mcp-settings.json 替换前直接中止任务（永不进入写盘错误处理分支）。
        apply_task.abort();
        let _ = apply_task.await;

        assert_eq!(read_settings_json(&ctx)["permissions"]["localProcess"], true);
        assert!(!load_revocation_guard(&ctx.paths.data_dir).permissions.local_process);
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);

        let (restarted, events2) = make_manager(ctx.clone());
        let restarted_status = restarted.get_status();
        assert_eq!(
            restarted_status.desired_config.access_mode(),
            McpAccessMode::ReadOnly
        );
        assert_eq!(restarted_status.access_mode, McpAccessMode::ReadOnly);
        let started = restarted.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Running);
        assert_eq!(
            started.effective_config.as_ref().unwrap().access_mode(),
            McpAccessMode::ReadOnly
        );
        let client = http_client();
        let denied = call_tool(&client, port, &token, "subtitle_pgs_create_job").await;
        assert_readonly_denied(&denied);
        assert!(restarted.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        assert_statuses_do_not_leak(&events, &token);
        assert_statuses_do_not_leak(&events2, &token);
    }

    #[tokio::test]
    async fn revocation_survives_interrupted_commit_rotate_token() {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let old_token = manager.get_token().unwrap().token;
        let port = free_port();
        manager
            .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
            .await
            .unwrap();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        *manager.write_token_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let _ = entered_tx.send(());
                std::future::pending::<Result<(), String>>().await
            })
        }));

        let rotate_manager = Arc::clone(&manager);
        let rotate_task = tokio::spawn(async move { rotate_manager.rotate_token().await });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();

        // 在旧快照撤权之后、mcp_token 替换之前：旧 Token 在运行中已失效。
        let client = http_client();
        let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
        assert_eq!(
            post_mcp(&client, port, &old_token, ping).await.status(),
            reqwest::StatusCode::UNAUTHORIZED
        );

        // 直接中止任务（永不进入写盘错误处理分支）。
        rotate_task.abort();
        let _ = rotate_task.await;

        assert!(load_revocation_guard(&ctx.paths.data_dir).token_revoked_unpersisted);
        assert_eq!(
            std::fs::read_to_string(token_store::token_file_path(&ctx.paths.data_dir)).unwrap(),
            old_token
        );
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);

        let (restarted, events2) = make_manager(ctx.clone());
        let restarted_status = restarted.get_status();
        assert!(!restarted_status.token_configured);
        assert!(!restarted_status.desired_config.enabled);
        assert!(restarted.get_token().is_err());
        let started = restarted.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Disabled);
        assert!(started.effective_listen_addr.is_none());
        assert_statuses_do_not_leak(&events, &old_token);
        assert_statuses_do_not_leak(&events2, &old_token);
    }

    #[tokio::test]
    async fn incomplete_revocation_guard_is_conservative() {
        // 1. 空对象 `{}` -> 3 个守护位必须全部保守置 true。
        let (_dir1, ctx1) = test_context();
        std::fs::create_dir_all(&ctx1.paths.data_dir).unwrap();
        std::fs::write(revocation_guard_path(&ctx1.paths.data_dir), b"{}").unwrap();
        assert_eq!(
            load_revocation_guard(&ctx1.paths.data_dir),
            McpRevocationGuard::conservative()
        );

        // 2. 缺少 tokenRevokedUnpersisted 的半残 JSON + 合法启用 v2 配置 + 合法 mcp_token
        //    -> 新建 McpManager 必须阻断自动启动且 get_token() 返回 Err。
        let (_dir2, ctx2) = test_context();
        std::fs::create_dir_all(&ctx2.paths.data_dir).unwrap();
        let valid_disk_token = valid_token("valid-disk-token-0000000000000");
        token_store::write_token_atomic(&ctx2.paths.data_dir, &valid_disk_token).unwrap();
        let port = free_port();
        let persisted_v2 = PersistedSettingsV3 {
            schema_version: MCP_SETTINGS_SCHEMA_VERSION,
            config: enabled_config(port, McpAccessMode::ReadWrite),
        };
        std::fs::write(
            ctx2.paths.data_dir.join(MCP_SETTINGS_FILE),
            serde_json::to_vec_pretty(&persisted_v2).unwrap(),
        )
        .unwrap();
        std::fs::write(
            revocation_guard_path(&ctx2.paths.data_dir),
            br#"{"disableOnStartup":false,"forceReadOnly":false}"#,
        )
        .unwrap();

        assert_eq!(
            load_revocation_guard(&ctx2.paths.data_dir),
            McpRevocationGuard::conservative()
        );
        let (manager, events) = make_manager(ctx2.clone());
        let status = manager.get_status();
        assert_eq!(status.state, McpServerState::Disabled);
        assert!(!status.desired_config.enabled);
        assert_eq!(status.access_mode, McpAccessMode::ReadOnly);
        assert!(!status.token_configured);
        assert!(manager.get_token().is_err());
        let started = manager.start_initial_if_enabled().await;
        assert_eq!(started.state, McpServerState::Disabled);
        assert!(started.effective_listen_addr.is_none());
        assert_statuses_do_not_leak(&events, &valid_disk_token);
    }

    #[tokio::test]
    async fn shutdown_seal_timeout_fires_force_cancel_without_extra_grace_when_op_lock_held() {
        use tokio::io::AsyncWriteExt as _;

        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        manager
            .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
            .await
            .unwrap();
        let server_ctx = manager.running_ctx().expect("应存在运行实例");

        // 建立一个占住 in-flight 额度的慢请求连接（卡在读取 body）。
        let addr: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
        let partial = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: 100\r\n\r\n{{"
        );
        let mut held_stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        held_stream.write_all(partial.as_bytes()).await.unwrap();
        let wait_limit = tokio::time::Instant::now() + Duration::from_secs(2);
        while server_ctx.in_flight_permits.available_permits()
            == crate::mcp::server::DEFAULT_MAX_CONCURRENT_REQUESTS
        {
            assert!(tokio::time::Instant::now() < wait_limit);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // 让另一个配置变更持有 op_lock 超过停服超时。
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *manager.persist_settings_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let _ = entered_tx.send(());
                let _ = release_rx.await;
                Ok(())
            })
        }));
        let new_port = free_port();
        let apply_manager = Arc::clone(&manager);
        let apply_task = tokio::spawn(async move {
            apply_manager
                .apply_config(enabled_config(new_port, McpAccessMode::ReadOnly))
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();

        let timeout = Duration::from_millis(80);
        let start = tokio::time::Instant::now();
        let stopped = manager.shutdown_and_wait(timeout).await;
        let elapsed = start.elapsed();
        assert!(
            !stopped,
            "op_lock 超时占住时 shutdown_and_wait 应返回 false"
        );
        assert!(
            elapsed < timeout + Duration::from_millis(40),
            "不得在 deadline 之后额外再等 50ms 宽限窗：elapsed={elapsed:?}"
        );
        assert!(
            !server_ctx.is_accepting(),
            "shutdown 必须立即停止接纳新请求"
        );
        assert!(
            server_ctx.root_cancel.is_cancelled(),
            "即使 op_lock 仍被占住，deadline 到达时也必须触发 force_cancel"
        );

        let _ = release_tx.send(());
        let apply_err = tokio::time::timeout(Duration::from_secs(2), apply_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(apply_err.contains("正在退出"), "{apply_err}");
        drop(held_stream);
        assert_statuses_do_not_leak(&events, &token);
    }

    #[tokio::test]
    async fn shutdown_seal_barrier_prevents_new_instance_opening_acceptance_or_publishing_running()
    {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        let config = enabled_config(port, McpAccessMode::ReadOnly);

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *manager.before_open_acceptance_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let _ = entered_tx.send(());
                let _ = release_rx.await;
                Ok(())
            })
        }));

        let apply_manager = Arc::clone(&manager);
        let apply_cfg = config.clone();
        let apply_task = tokio::spawn(async move { apply_manager.apply_config(apply_cfg).await });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();

        let shutdown_manager = Arc::clone(&manager);
        let shutdown_task = tokio::spawn(async move {
            shutdown_manager
                .shutdown_and_wait(Duration::from_secs(1))
                .await
        });
        for _ in 0..200 {
            if manager.is_shutting_down() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(manager.is_shutting_down());

        release_tx.send(()).unwrap();
        let apply_err = tokio::time::timeout(Duration::from_secs(2), apply_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(apply_err.contains("正在退出"), "{apply_err}");
        let stopped = tokio::time::timeout(Duration::from_secs(2), shutdown_task)
            .await
            .unwrap()
            .unwrap();
        assert!(stopped);

        assert!(!manager.has_running());
        assert_eq!(manager.get_status().state, McpServerState::Disabled);
        manager.wait_for_notifications_idle().await;
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .all(|status| status.state != McpServerState::Running));
        let rebound = std::net::TcpListener::bind(("127.0.0.1", port));
        assert!(rebound.is_ok(), "封口后新实例绝不能开启监听接纳");
        drop(rebound);
        assert_statuses_do_not_leak(&events, &token);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn callback_runs_without_internal_locks() {
        let (_dir, ctx) = test_context();
        let try_lock_results = Arc::new(StdMutex::new(Vec::<(bool, bool, McpStatusDto)>::new()));
        let manager_holder: Arc<StdMutex<Option<Arc<McpManager>>>> = Arc::new(StdMutex::new(None));
        let reentrant_done = Arc::new(AtomicBool::new(false));
        let port = free_port();

        let results_sink = Arc::clone(&try_lock_results);
        let holder_ref = Arc::clone(&manager_holder);
        let reentrant_flag = Arc::clone(&reentrant_done);
        let rt_handle = tokio::runtime::Handle::current();
        let callback: McpStatusCallback = Arc::new(move |status| {
            let manager = holder_ref
                .lock()
                .unwrap()
                .as_ref()
                .expect("回调触发前应已注入 manager")
                .clone();
            let op_ok = manager.try_lock_op_for_test().is_ok();
            let notify_ok = manager.try_lock_notify_for_test().is_ok();
            results_sink
                .lock()
                .unwrap()
                .push((op_ok, notify_ok, status.clone()));

            // 第一次成功 Running(ReadWrite) 回调中，异步触发并同步等待另一次提交状态的生命周期操作。
            if status.state == McpServerState::Running
                && status.access_mode == McpAccessMode::ReadWrite
                && status.last_error.is_none()
                && !reentrant_flag.swap(true, Ordering::SeqCst)
            {
                let (done_tx, done_rx) = std::sync::mpsc::channel();
                let nested_manager = Arc::clone(&manager);
                rt_handle.spawn(async move {
                    let res = nested_manager
                        .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
                        .await;
                    let _ = done_tx.send(res);
                });
                let nested_res = done_rx
                    .recv_timeout(Duration::from_secs(3))
                    .expect("回调内重入触发生命周期变更不得死锁");
                assert!(nested_res.is_ok(), "{nested_res:?}");
            }
        });

        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        *manager_holder.lock().unwrap() = Some(Arc::clone(&manager));

        // 1. 成功应用配置（并触发重入 ReadOnly 切换），等待异步通知排空完成。
        let rw_cfg = enabled_config(port, McpAccessMode::ReadWrite);
        let ok_status = manager.apply_config(rw_cfg.clone()).await.unwrap();
        manager.wait_for_notifications_idle().await;

        // 2. 写盘失败时，回调内同样必须已释放 op_lock 与 notify_queue 并收到一致状态快照。
        *manager.persist_settings_hook.lock().unwrap() =
            Some(fail_async_hook("模拟回调锁测试写盘失败"));
        let err = manager
            .apply_config(enabled_config(port, McpAccessMode::ReadWrite))
            .await
            .unwrap_err();
        assert!(err.contains("模拟回调锁测试写盘失败"), "{err}");
        let fail_status = manager.get_status();
        manager.wait_for_notifications_idle().await;

        let recorded = try_lock_results.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3, "{recorded:?}");
        assert!(
            recorded[0].0 && recorded[0].1,
            "首次成功回调不得持有任何内部锁"
        );
        assert_eq!(recorded[0].2, ok_status);
        assert!(
            recorded[1].0 && recorded[1].1,
            "重入排空回调不得持有任何内部锁"
        );
        assert_eq!(recorded[1].2.state, McpServerState::Running);
        assert_eq!(recorded[1].2.access_mode, McpAccessMode::ReadOnly);
        assert!(
            recorded[2].0 && recorded[2].1,
            "失败路径回调不得持有任何内部锁"
        );
        assert_eq!(recorded[2].2, fail_status);

        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        manager.wait_for_notifications_idle().await;
    }

    #[tokio::test]
    async fn revocation_guard_preserves_unrelated_intent() {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        manager
            .apply_config(enabled_config(port, McpAccessMode::ReadWrite))
            .await
            .unwrap();

        // 1. 同端口 ReadWrite -> ReadOnly 在主设置写盘失败 -> 磁盘 force_read_only == true。
        *manager.persist_settings_hook.lock().unwrap() = Some(fail_async_hook("模拟降权落盘失败"));
        let err = manager
            .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
            .await
            .unwrap_err();
        assert!(err.contains("模拟降权落盘失败"), "{err}");
        assert!(!load_revocation_guard(&ctx.paths.data_dir).permissions.local_process);

        // 2. 再保存 enabled=false, access_mode=ReadWrite 成功 ->
        //    disable_on_startup 应清除为 false，但未提交的 force_read_only 必须保持为 true！
        let disabled_rw = disabled_config(port, McpAccessMode::ReadWrite);
        let status = manager.apply_config(disabled_rw.clone()).await.unwrap();
        assert_eq!(status.state, McpServerState::Disabled);
        let guard = load_revocation_guard(&ctx.paths.data_dir);
        assert!(guard.enabled);
        assert!(!guard.permissions.local_process);
        assert!(!guard.token_revoked_unpersisted);

        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);

        // 3. 重启后即使 mcp-settings.json 为 accessMode=read_write，仍受 force_read_only 钳制为 ReadOnly。
        let (restarted, events2) = make_manager(ctx.clone());
        let restarted_status = restarted.get_status();
        assert!(!restarted_status.desired_config.enabled);
        assert_eq!(
            restarted_status.desired_config.access_mode(),
            McpAccessMode::ReadOnly
        );
        assert_eq!(restarted_status.access_mode, McpAccessMode::ReadOnly);
        assert_statuses_do_not_leak(&events, &token);
        assert_statuses_do_not_leak(&events2, &token);
    }

    #[tokio::test]
    async fn shutdown_seal_cleanup_after_timeout_does_not_overwrite_disabled() {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let token = manager.get_token().unwrap().token;
        let port = free_port();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        // 先写入一条非空守护，使 clear_config_guard_flags 在最终清理阶段触发 clear_guard_hook。
        save_revocation_guard(
            &ctx.paths.data_dir,
            &McpRevocationGuard {
                enabled: false,
                permissions: McpPermissions::all(),
                allowed_directories: None,
                token_revoked_unpersisted: false,
            },
        )
        .unwrap();
        let (manager2, events2) = make_manager(ctx.clone());
        let manager = Arc::new(manager2);
        *manager.clear_guard_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let _ = entered_tx.send(());
                let _ = release_rx.await;
                Ok(())
            })
        }));

        let apply_manager = Arc::clone(&manager);
        let apply_task = tokio::spawn(async move {
            apply_manager
                .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();

        // shutdown_and_wait 超时并提交 Disabled。
        let stopped = manager.shutdown_and_wait(Duration::from_millis(60)).await;
        assert!(!stopped);
        assert_eq!(manager.get_status().state, McpServerState::Disabled);
        manager.wait_for_notifications_idle().await;
        let events_at_shutdown = events2.lock().unwrap().len();
        assert_eq!(
            events2.lock().unwrap().last().unwrap().state,
            McpServerState::Disabled
        );

        // 放行最终守护清理后，apply_config 绝不能再提交 Running 或发出迟到的 Running 通知。
        release_tx.send(()).unwrap();
        let apply_err = tokio::time::timeout(Duration::from_secs(2), apply_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(apply_err.contains("正在退出"), "{apply_err}");
        assert_eq!(manager.get_status().state, McpServerState::Disabled);
        assert!(!manager.has_running());
        manager.wait_for_notifications_idle().await;
        let all_events = events2.lock().unwrap().clone();
        assert_eq!(all_events.len(), events_at_shutdown, "{all_events:?}");
        assert_eq!(all_events.last().unwrap().state, McpServerState::Disabled);
        assert_statuses_do_not_leak(&events, &token);
        assert_statuses_do_not_leak(&events2, &token);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shutdown_seal_blocked_on_status_callback_still_returns_at_deadline() {
        let (_dir, ctx) = test_context();
        let events = Arc::new(StdMutex::new(Vec::<McpStatusDto>::new()));
        let armed = Arc::new(AtomicBool::new(false));
        let entered = Arc::new(AtomicBool::new(false));
        let barrier = Arc::new(std::sync::Barrier::new(2));

        let callback: McpStatusCallback = {
            let events = Arc::clone(&events);
            let armed = Arc::clone(&armed);
            let entered = Arc::clone(&entered);
            let barrier = Arc::clone(&barrier);
            Arc::new(move |dto| {
                events.lock().unwrap().push(dto.clone());
                if armed.load(Ordering::SeqCst) && dto.state == McpServerState::Disabled {
                    entered.store(true, Ordering::SeqCst);
                    barrier.wait();
                }
            })
        };

        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        manager
            .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
            .await
            .unwrap();
        // 等待 NotifyQueue 完全空闲（draining == false）。
        manager.wait_for_notifications_idle().await;

        // 武装回调：在收到 Disabled 通知时同步阻塞于测试屏障。
        armed.store(true, Ordering::SeqCst);
        let timeout = Duration::from_millis(80);
        let start = tokio::time::Instant::now();
        let stopped = manager.shutdown_and_wait(timeout).await;
        let elapsed = start.elapsed();

        assert!(stopped, "服务本身应正常停服并返回 true");
        assert!(
            elapsed < timeout,
            "shutdown_and_wait 绝不能被阻塞中的 on_status 拖延：elapsed={elapsed:?}"
        );
        assert_eq!(manager.get_status().state, McpServerState::Disabled);

        // 确认后台排空任务已进入 Disabled 回调阻塞态，随后再放行屏障。
        let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !entered.load(Ordering::SeqCst) {
            assert!(
                tokio::time::Instant::now() < wait_deadline,
                "后台通知排空任务应触发 Disabled 回调"
            );
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        barrier.wait();
        manager.wait_for_notifications_idle().await;

        let recorded = events.lock().unwrap().clone();
        assert_eq!(
            recorded
                .iter()
                .filter(|item| item.state == McpServerState::Disabled)
                .count(),
            1,
            "Disabled 通知必须恰好投递一次：{recorded:?}"
        );
        assert_eq!(recorded.last().unwrap().state, McpServerState::Disabled);
        assert_statuses_do_not_leak(&events, &token);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn shutdown_seal_sync_blocked_server_task_returns_at_deadline() {
        let (_dir, ctx) = test_context();
        let (events, callback) = callback_recorder();
        let manager = Arc::new(McpManager::new(ctx.clone(), callback));
        let token = manager.get_token().unwrap().token;
        let port = free_port();
        manager
            .apply_config(enabled_config(port, McpAccessMode::ReadOnly))
            .await
            .unwrap();
        let server_ctx = manager.running_ctx().expect("应存在运行实例");

        let barrier = Arc::new(std::sync::Barrier::new(2));
        let entered = Arc::new(AtomicBool::new(false));
        let hook_barrier = Arc::clone(&barrier);
        let hook_entered = Arc::clone(&entered);
        *server_ctx.sync_shutdown_hook.lock().unwrap() = Some(Arc::new(move || {
            hook_entered.store(true, Ordering::SeqCst);
            hook_barrier.wait();
        }));

        let timeout = Duration::from_millis(80);
        let start = tokio::time::Instant::now();
        let stopped = manager.shutdown_and_wait(timeout).await;
        let elapsed = start.elapsed();

        assert!(!stopped, "同步阻塞超期时必须返回 false");
        assert!(
            elapsed < timeout + Duration::from_millis(40),
            "到达 deadline 后不得被同步阻塞任务拖延：elapsed={elapsed:?}"
        );
        assert!(entered.load(Ordering::SeqCst));
        assert!(server_ctx.root_cancel.is_cancelled());
        assert_eq!(manager.get_status().state, McpServerState::Disabled);

        // 测试结束后释放同步屏障，避免后台线程残留。
        barrier.wait();
        assert_statuses_do_not_leak(&events, &token);
    }

    #[test]
    fn windows_guard_rejects_reparse_points() {
        // 1. 纯分类器校验：Linux 上也可直接验证 FILE_ATTRIBUTE_REPARSE_POINT 被拒绝。
        assert!(token_store::validate_windows_file_attrs(
            false,
            true,
            token_store::FILE_ATTRIBUTE_REPARSE_POINT
        )
        .is_err());
        assert!(token_store::validate_windows_file_attrs(true, true, 0).is_err());
        assert!(token_store::validate_windows_file_attrs(false, false, 0).is_err());
        assert!(token_store::validate_windows_file_attrs(false, true, 0x80).is_ok());

        // 2. Unix 符号链接 / Windows 重解析点拒绝读取与写入，且不得破坏目标文件。
        #[cfg(unix)]
        {
            let (_dir, ctx) = test_context();
            std::fs::create_dir_all(&ctx.paths.data_dir).unwrap();
            let outside_guard = ctx.paths.data_dir.join("outside-guard.json");
            let sentinel = br#"{"disableOnStartup":false,"forceReadOnly":false,"tokenRevokedUnpersisted":false}"#;
            std::fs::write(&outside_guard, sentinel).unwrap();
            let guard_link = revocation_guard_path(&ctx.paths.data_dir);
            std::os::unix::fs::symlink(&outside_guard, &guard_link).unwrap();

            assert_eq!(
                load_revocation_guard(&ctx.paths.data_dir),
                McpRevocationGuard::conservative()
            );
            assert!(
                save_revocation_guard(&ctx.paths.data_dir, &McpRevocationGuard::default()).is_err()
            );
            assert_eq!(std::fs::read(&outside_guard).unwrap(), sentinel);

            let outside_settings = ctx.paths.data_dir.join("outside-settings.json");
            std::fs::write(&outside_settings, b"sentinel").unwrap();
            let settings_link = ctx.paths.data_dir.join(MCP_SETTINGS_FILE);
            std::os::unix::fs::symlink(&outside_settings, &settings_link).unwrap();
            assert!(
                atomic_write_private_file(&ctx.paths.data_dir, MCP_SETTINGS_FILE, b"{}").is_err()
            );
            assert_eq!(std::fs::read(&outside_settings).unwrap(), b"sentinel");
        }

        #[cfg(windows)]
        {
            use std::os::windows::fs::symlink_file;
            let (_dir, ctx) = test_context();
            std::fs::create_dir_all(&ctx.paths.data_dir).unwrap();
            let outside_guard = ctx.paths.data_dir.join("outside-guard.json");
            let sentinel = br#"{"disableOnStartup":false,"forceReadOnly":false,"tokenRevokedUnpersisted":false}"#;
            std::fs::write(&outside_guard, sentinel).unwrap();
            let guard_link = revocation_guard_path(&ctx.paths.data_dir);
            if symlink_file(&outside_guard, &guard_link).is_ok() {
                assert_eq!(
                    load_revocation_guard(&ctx.paths.data_dir),
                    McpRevocationGuard::conservative()
                );
                assert!(
                    save_revocation_guard(&ctx.paths.data_dir, &McpRevocationGuard::default())
                        .is_err()
                );
                assert_eq!(std::fs::read(&outside_guard).unwrap(), sentinel);
            }
        }
    }
    #[tokio::test]
    async fn apply_config_revoking_ai_tools_cancels_active_ai_jobs() {
        let (_dir, ctx, ai_jobs, started) = context_with_pending_ai_jobs();
        let (manager, _events) = make_manager(ctx);
        let port = free_port();
        manager
            .apply_config(config_with_policy(
                port,
                true,
                McpPermissions::all(),
                Vec::new(),
            ))
            .await
            .unwrap();

        let job_id = create_pending_ai_job(
            &ai_jobs,
            "1\n00:00:01,000 --> 00:00:02,000\nHello\n",
        );
        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("AI 任务应开始执行");
        assert_eq!(
            ai_jobs.get_job(&job_id).unwrap().status,
            AiJobStatus::Running
        );

        let mut next_permissions = McpPermissions::all();
        next_permissions.ai_tools = false;
        let status = manager
            .apply_config(config_with_policy(
                port,
                true,
                next_permissions,
                Vec::new(),
            ))
            .await
            .unwrap();
        assert_eq!(status.state, McpServerState::Running);

        let cancelled = wait_ai_job_terminal(&ai_jobs, &job_id).await;
        assert_eq!(cancelled.status, AiJobStatus::Cancelled);
        assert_eq!(
            cancelled.error.as_deref(),
            Some(AiCancelReason::PermissionRevoked.public_message())
        );
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
    }

    #[tokio::test]
    async fn disabling_mcp_cancels_active_ai_jobs_even_when_ai_tools_stays_enabled() {
        let (_dir, ctx, ai_jobs, started) = context_with_pending_ai_jobs();
        let (manager, _events) = make_manager(ctx);
        let port = free_port();
        manager
            .apply_config(config_with_policy(
                port,
                true,
                McpPermissions::all(),
                Vec::new(),
            ))
            .await
            .unwrap();

        let job_id = create_pending_ai_job(
            &ai_jobs,
            "1\n00:00:01,000 --> 00:00:02,000\nHello\n",
        );
        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("AI 任务应开始执行");
        assert_eq!(
            ai_jobs.get_job(&job_id).unwrap().status,
            AiJobStatus::Running
        );

        // 停用 MCP，但保留 ai_tools 权限位：仍必须撤销活动 AI 任务。
        let status = manager
            .apply_config(config_with_policy(
                port,
                false,
                McpPermissions::all(),
                Vec::new(),
            ))
            .await
            .unwrap();
        assert_eq!(status.state, McpServerState::Disabled);

        let cancelled = wait_ai_job_terminal(&ai_jobs, &job_id).await;
        assert_eq!(cancelled.status, AiJobStatus::Cancelled);
        assert_eq!(
            cancelled.error.as_deref(),
            Some(AiCancelReason::PermissionRevoked.public_message())
        );
    }

    #[tokio::test]
    async fn guard_write_window_ai_jobs_are_cancelled_after_auth_snapshot_seal() {
        let (_dir, ctx, ai_jobs, started) = context_with_pending_ai_jobs();
        let (manager, _events) = make_manager(ctx);
        let manager = Arc::new(manager);
        let port = free_port();
        manager
            .apply_config(config_with_policy(
                port,
                true,
                McpPermissions::all(),
                Vec::new(),
            ))
            .await
            .unwrap();

        let first_job = create_pending_ai_job(
            &ai_jobs,
            "1\n00:00:01,000 --> 00:00:02,000\nFirst\n",
        );
        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("首个 AI 任务应开始执行");
        assert_eq!(
            ai_jobs.get_job(&first_job).unwrap().status,
            AiJobStatus::Running
        );

        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        *manager.guard_write_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let _ = entered_tx.send(());
                let _ = release_rx.await;
                Ok(())
            })
        }));

        let mut next_permissions = McpPermissions::all();
        next_permissions.ai_tools = false;
        let manager_task = Arc::clone(&manager);
        let apply = tokio::spawn(async move {
            manager_task
                .apply_config(config_with_policy(
                    port,
                    true,
                    next_permissions,
                    Vec::new(),
                ))
                .await
        });

        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .expect("应进入守护记录写盘窗口")
            .expect("entered");
        // 写盘窗口内旧鉴权快照仍为 ai_tools=true，此时再创建的任务也必须被最终撤销。
        let second_job = create_pending_ai_job(&ai_jobs, "1\n00:00:03,000 --> 00:00:04,000\nSecond\n");
        assert_eq!(
            ai_jobs.get_job(&first_job).unwrap().status,
            AiJobStatus::Running,
            "封口之前不应提前取消活动任务"
        );
        assert_eq!(
            ai_jobs.get_job(&second_job).unwrap().status,
            AiJobStatus::Queued
        );

        let _ = release_tx.send(());
        let status = tokio::time::timeout(Duration::from_secs(3), apply)
            .await
            .expect("apply_config 应在释放后完成")
            .expect("join")
            .unwrap();
        assert_eq!(status.state, McpServerState::Running);

        for job_id in [&first_job, &second_job] {
            let cancelled = wait_ai_job_terminal(&ai_jobs, job_id).await;
            assert_eq!(cancelled.status, AiJobStatus::Cancelled);
            assert_eq!(
                cancelled.error.as_deref(),
                Some(AiCancelReason::PermissionRevoked.public_message())
            );
        }
        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
    }

    #[tokio::test]
    async fn shutdown_cancels_active_ai_jobs_when_effective_ai_tools_enabled() {
        let (_dir, ctx, ai_jobs, started) = context_with_pending_ai_jobs();
        let (manager, _events) = make_manager(ctx);
        let port = free_port();
        manager
            .apply_config(config_with_policy(
                port,
                true,
                McpPermissions::all(),
                Vec::new(),
            ))
            .await
            .unwrap();

        let job_id = create_pending_ai_job(
            &ai_jobs,
            "1\n00:00:01,000 --> 00:00:02,000\nHello\n",
        );
        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("AI 任务应开始执行");

        assert!(manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await);
        let cancelled = wait_ai_job_terminal(&ai_jobs, &job_id).await;
        assert_eq!(cancelled.status, AiJobStatus::Cancelled);
        assert_eq!(
            cancelled.error.as_deref(),
            Some(AiCancelReason::PermissionRevoked.public_message())
        );
        assert!(!ai_jobs.is_shutting_down());
    }

    #[tokio::test]
    async fn shutdown_cancels_active_ai_jobs_admitted_during_preseal_window() {
        let (_dir, ctx, ai_jobs, started) = context_with_pending_ai_jobs();
        ctx.vault
            .migrate_from_frontend(crate::vault::VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![crate::vault::VaultLlmProfile {
                    id: "p1".to_string(),
                    name: "测试方案".to_string(),
                    config: crate::vault::VaultLlmConfig {
                        provider_id: "custom".to_string(),
                        api_url: "https://api.example.com/v1/chat/completions".to_string(),
                        api_key: "sk-test".to_string(),
                        model: "test-model".to_string(),
                        temperature: 0.3,
                        max_tokens: 2048,
                        send_system_prompt: true,
                        low_latency_mode: None,
                        stream_keep_alive: None,
                    },
                }],
                cleaner_config: crate::vault::VaultLlmConfig::default(),
            })
            .expect("seed vault");

        let (manager, _events) = make_manager(ctx.clone());
        let manager = Arc::new(manager);
        let port = free_port();
        let mut start_permissions = McpPermissions::all();
        start_permissions.ai_tools = false;
        manager
            .apply_config(config_with_policy(
                port,
                true,
                start_permissions,
                Vec::new(),
            ))
            .await
            .unwrap();
        let token = manager.get_token().unwrap().token;

        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        *manager.before_shutdown_seal_hook.lock().unwrap() = Some(Box::new(move || {
            Box::pin(async move {
                let _ = entered_tx.send(());
                let _ = release_rx.await;
                Ok(())
            })
        }));

        let shutdown_manager = Arc::clone(&manager);
        let shutdown_task = tokio::spawn(async move {
            shutdown_manager.shutdown_and_wait(MCP_SHUTDOWN_TIMEOUT).await
        });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .expect("shutdown 应停在封口前钩子")
            .expect("entered");

        // 封口前窗口：并发放开 ai_tools 并通过 MCP 提交一个挂起的 AI 任务。
        let enabled_status = manager
            .apply_config(config_with_policy(
                port,
                true,
                McpPermissions::all(),
                Vec::new(),
            ))
            .await
            .unwrap();
        assert_eq!(enabled_status.state, McpServerState::Running);
        assert!(enabled_status.permissions.ai_tools);

        let sample_srt = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
        let client = http_client();
        let response = post_mcp(
            &client,
            port,
            &token,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "subtitle_ai_create_translate_job",
                    "arguments": {"srt": sample_srt}
                }
            }),
        )
        .await;
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["result"]["isError"], false, "{body}");
        let created: Value = serde_json::from_str(
            body["result"]["content"][0]["text"]
                .as_str()
                .expect("create job text"),
        )
        .expect("create job json");
        let job_id = created["jobId"].as_str().expect("jobId").to_string();
        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("AI 任务应开始执行");
        assert_eq!(
            ai_jobs.get_job(&job_id).unwrap().status,
            AiJobStatus::Running
        );

        let _ = release_tx.send(());
        let stopped = tokio::time::timeout(Duration::from_secs(3), shutdown_task)
            .await
            .expect("shutdown 应在释放后完成")
            .unwrap();
        assert!(stopped);

        let cancelled = wait_ai_job_terminal(&ai_jobs, &job_id).await;
        assert_eq!(cancelled.status, AiJobStatus::Cancelled);
        assert_eq!(
            cancelled.error.as_deref(),
            Some(AiCancelReason::PermissionRevoked.public_message())
        );

        // 封口后的 MCP 再次准入必须被拒绝。
        let post_seal = client
            .post(format!("http://127.0.0.1:{port}/mcp"))
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(
                serde_json::to_vec(&json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "subtitle_ai_create_translate_job",
                        "arguments": {"srt": sample_srt}
                    }
                }))
                .unwrap(),
            )
            .send()
            .await;
        assert!(
            match post_seal {
                Ok(response) => !response.status().is_success(),
                Err(_) => true,
            },
            "封口后 MCP 准入必须被拒绝"
        );
        assert!(!ai_jobs.is_shutting_down());
    }
}
