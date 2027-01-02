//! 大模型反向代理（对应原 Next.js `/api/llm-proxy`）。
//!
//! 桌面版没有浏览器同源限制，但仍需保留服务端的全部安全约束：
//! - 仅允许 `http` / `https`；
//! - **禁用自动重定向**（`Policy::none()`），任何 3xx 直接拒绝，避免 API Key 被带到
//!   第三方地址；
//! - 请求超时（默认 180s）与响应体上限（默认 20MB），防止慢模型/异常上游拖垮桌面进程；
//! - 透传上游 `status` / `contentType` / `body`，让前端继续识别 413 / 429 / 504 自动重试；
//! - 额外请求头白名单与原版一致，绝不把任意头透传给上游。

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

use crate::paths::AppPaths;

pub const DEFAULT_TIMEOUT_MS: u64 = 180_000;
pub const MIN_TIMEOUT_MS: u64 = 1_000;
pub const MAX_TIMEOUT_MS: u64 = 600_000;
pub const MAX_RESPONSE_BYTES: usize = 20 * 1024 * 1024;
const LLM_PROXY_SETTINGS_FILE_NAME: &str = "llm-proxy-settings.json";
const MAX_PROXY_URL_LEN: usize = 2048;

/// 全局 LLM 代理模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum LlmProxyMode {
    Direct,
    #[default]
    System,
    Custom,
}

/// 全局 LLM 代理配置（内部持久化形态，可能包含代理凭据）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LlmProxySettings {
    #[serde(default)]
    pub mode: LlmProxyMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_url: Option<String>,
}

impl std::fmt::Debug for LlmProxySettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LlmProxySettings")
            .field("mode", &self.mode)
            .field(
                "custom_url",
                &self.custom_url.as_deref().map(redact_proxy_url_for_display),
            )
            .finish()
    }
}

/// IPC 展示视图：剥离代理 URL 中的 userinfo，绝不向前端暴露用户名/密码。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmProxySettingsView {
    pub mode: LlmProxyMode,
    pub custom_url: Option<String>,
    pub has_custom_credentials: bool,
}

/// 自定义代理 URL 的更新意图。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum LlmProxyCustomUrlAction {
    Keep,
    Set { url: String },
    Clear,
}

impl std::fmt::Debug for LlmProxyCustomUrlAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Keep => f.write_str("Keep"),
            Self::Clear => f.write_str("Clear"),
            Self::Set { url } => f
                .debug_struct("Set")
                .field("url", &redact_proxy_url_for_display(url))
                .finish(),
        }
    }
}

/// IPC 更新意图：活动模式与代理 URL 动作分离，支持不丢草稿地切换模式。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmProxySettingsUpdate {
    pub mode: LlmProxyMode,
    #[serde(default)]
    pub custom_url_action: Option<LlmProxyCustomUrlAction>,
}

impl std::fmt::Debug for LlmProxySettingsUpdate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LlmProxySettingsUpdate")
            .field("mode", &self.mode)
            .field("custom_url_action", &self.custom_url_action)
            .finish()
    }
}

const REDACTED_PROXY_URL: &str = "<redacted>";
const INVALID_HOST_MESSAGE: &str = "自定义代理主机必须是合法的 ASCII 域名、IPv4 或 IPv6 地址";

#[derive(Debug, Clone)]
struct ValidatedProxyUrl {
    scheme: String,
    host: String,
    port: Option<u16>,
    username: String,
    password: Option<String>,
}

impl ValidatedProxyUrl {
    fn has_credentials(&self) -> bool {
        !self.username.is_empty() || self.password.is_some()
    }

    fn endpoint(&self) -> String {
        let mut out = format!("{}://{}", self.scheme, self.host);
        if let Some(port) = self.port {
            out.push(':');
            out.push_str(&port.to_string());
        }
        out
    }

    fn to_url_string(&self) -> String {
        let mut out = format!("{}://", self.scheme);
        if self.has_credentials() {
            out.push_str(&self.username);
            if let Some(password) = &self.password {
                out.push(':');
                out.push_str(password);
            }
            out.push('@');
        }
        out.push_str(&self.host);
        if let Some(port) = self.port {
            out.push(':');
            out.push_str(&port.to_string());
        }
        out
    }
}

fn is_valid_rfc3986_uri_ascii(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || !value.is_ascii() {
        return false;
    }
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'%' {
            if index + 2 >= bytes.len()
                || !bytes[index + 1].is_ascii_hexdigit()
                || !bytes[index + 2].is_ascii_hexdigit()
            {
                return false;
            }
            index += 3;
            continue;
        }
        let allowed = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'.'
                    | b'_'
                    | b'~'
                    | b':'
                    | b'/'
                    | b'?'
                    | b'#'
                    | b'['
                    | b']'
                    | b'@'
                    | b'!'
                    | b'$'
                    | b'&'
                    | b'\''
                    | b'('
                    | b')'
                    | b'*'
                    | b'+'
                    | b','
                    | b';'
                    | b'='
            );
        if !allowed {
            return false;
        }
        index += 1;
    }
    true
}

fn validate_proxy_userinfo_component(value: &str) -> Result<(), String> {
    let error = || "自定义代理凭据包含不安全字符".to_string();
    let bytes = value.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'%' {
            if index + 2 >= bytes.len()
                || !bytes[index + 1].is_ascii_hexdigit()
                || !bytes[index + 2].is_ascii_hexdigit()
            {
                return Err(error());
            }
            index += 3;
            continue;
        }
        let allowed = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'.'
                    | b'_'
                    | b'~'
                    | b'!'
                    | b'$'
                    | b'&'
                    | b'\''
                    | b'('
                    | b')'
                    | b'*'
                    | b'+'
                    | b','
                    | b';'
                    | b'='
                    | b':'
            );
        if !allowed {
            return Err(error());
        }
        index += 1;
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ValidatedProxyHost {
    Ipv6(std::net::Ipv6Addr),
    Ipv4(std::net::Ipv4Addr),
    Domain(String),
}

fn validate_raw_proxy_host(
    raw_host_inner: &str,
    expect_ipv6: bool,
) -> Result<ValidatedProxyHost, String> {
    if raw_host_inner.is_empty() {
        return Err("自定义代理地址缺少主机名".to_string());
    }
    if !raw_host_inner.is_ascii() || raw_host_inner.contains('%') {
        return Err(INVALID_HOST_MESSAGE.to_string());
    }
    if expect_ipv6 {
        let ipv6 = raw_host_inner
            .parse::<std::net::Ipv6Addr>()
            .map_err(|_| INVALID_HOST_MESSAGE.to_string())?;
        return Ok(ValidatedProxyHost::Ipv6(ipv6));
    }
    if let Ok(ipv4) = raw_host_inner.parse::<std::net::Ipv4Addr>() {
        return Ok(ValidatedProxyHost::Ipv4(ipv4));
    }
    let domain = raw_host_inner.strip_suffix('.').unwrap_or(raw_host_inner);
    let ok = !domain.is_empty()
        && domain.len() <= 253
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
        && domain
            .split('.')
            .next_back()
            .is_some_and(|tld| !tld.bytes().all(|byte| byte.is_ascii_digit()));
    if !ok {
        return Err(INVALID_HOST_MESSAGE.to_string());
    }
    Ok(ValidatedProxyHost::Domain(raw_host_inner.to_string()))
}

/// 严格解析并校验自定义代理 URL，返回统一规范化字符串（含安全 userinfo）。
fn parse_and_validate_proxy_url(raw: &str) -> Result<ValidatedProxyUrl, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("自定义代理地址不能为空".to_string());
    }
    if trimmed.len() > MAX_PROXY_URL_LEN {
        return Err("自定义代理地址过长".to_string());
    }
    if !trimmed.is_ascii()
        || trimmed.chars().any(|ch| {
            ch.is_control()
                || ch.is_whitespace()
                || matches!(ch, '\\' | '"' | '<' | '>' | '`' | '{' | '}' | '|' | '^')
        })
        || !is_valid_rfc3986_uri_ascii(trimmed)
    {
        return Err("自定义代理地址包含非法字符".to_string());
    }

    // 规范化前先按 RFC 3986 拆分并校验原始组件，防止 HTTP(S) 解析器解码 host 中的 %XX 或折叠 /. 路径。
    let Some((raw_scheme, after_scheme)) = trimmed.split_once("://") else {
        return Err("自定义代理地址不是合法的 URL".to_string());
    };
    let scheme = if raw_scheme.eq_ignore_ascii_case("http") {
        "http"
    } else if raw_scheme.eq_ignore_ascii_case("https") {
        "https"
    } else if raw_scheme.eq_ignore_ascii_case("socks5") {
        "socks5"
    } else if raw_scheme.eq_ignore_ascii_case("socks5h") {
        "socks5h"
    } else {
        return Err(
            "自定义代理地址协议不支持，仅支持 http://、https://、socks5:// 或 socks5h://"
                .to_string(),
        );
    };
    if after_scheme.contains('?') || after_scheme.contains('#') {
        return Err("自定义代理地址不能包含路径、查询参数或片段".to_string());
    }
    if after_scheme.is_empty() || after_scheme.starts_with('/') {
        return Err("自定义代理地址不合法".to_string());
    }
    let (raw_authority, raw_path) = match after_scheme.find('/') {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, ""),
    };
    if !matches!(raw_path, "" | "/") {
        return Err("自定义代理地址不能包含路径、查询参数或片段".to_string());
    }

    let (raw_userinfo, raw_hostport) = match raw_authority.split_once('@') {
        Some((userinfo, hostport)) => (Some(userinfo), hostport),
        None => (None, raw_authority),
    };
    if let Some(userinfo) = raw_userinfo {
        validate_proxy_userinfo_component(userinfo)?;
    }
    if raw_hostport.is_empty() {
        return Err("自定义代理地址缺少主机名".to_string());
    }
    let (raw_host_is_ipv6, raw_host_inner, raw_port_str) = if raw_hostport.starts_with('[') {
        let Some(close_idx) = raw_hostport.find(']') else {
            return Err(INVALID_HOST_MESSAGE.to_string());
        };
        let inner = &raw_hostport[1..close_idx];
        let rest = &raw_hostport[close_idx + 1..];
        let port_str = if rest.is_empty() {
            None
        } else if let Some(port_part) = rest.strip_prefix(':') {
            Some(port_part)
        } else {
            return Err(INVALID_HOST_MESSAGE.to_string());
        };
        (true, inner, port_str)
    } else {
        if raw_hostport.contains('[') || raw_hostport.contains(']') {
            return Err(INVALID_HOST_MESSAGE.to_string());
        }
        match raw_hostport.split_once(':') {
            Some((host_part, port_part)) => (false, host_part, Some(port_part)),
            None => (false, raw_hostport, None),
        }
    };
    let validated_host = validate_raw_proxy_host(raw_host_inner, raw_host_is_ipv6)?;
    let raw_port = match raw_port_str {
        Some(port_str) => {
            if port_str.is_empty() || !port_str.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err("自定义代理地址端口不合法".to_string());
            }
            let port = port_str
                .parse::<u16>()
                .map_err(|_| "自定义代理地址端口不合法".to_string())?;
            Some(port)
        }
        None => None,
    };

    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| "自定义代理地址不是合法的 URL".to_string())?;
    if !parsed.scheme().eq_ignore_ascii_case(scheme) {
        return Err("自定义代理地址不合法".to_string());
    }
    let canonical = if matches!(scheme, "socks5" | "socks5h") {
        reqwest::Url::parse(&format!("http://{after_scheme}"))
            .map_err(|_| "自定义代理地址不合法".to_string())?
    } else {
        parsed.clone()
    };
    for url in [&parsed, &canonical] {
        if !matches!(url.path(), "" | "/") || url.query().is_some() || url.fragment().is_some() {
            return Err("自定义代理地址不能包含路径、查询参数或片段".to_string());
        }
        let parsed_host = url
            .host_str()
            .ok_or_else(|| "自定义代理地址缺少主机名".to_string())?;
        if parsed_host.is_empty() || !parsed_host.is_ascii() || parsed_host.contains('%') {
            return Err(INVALID_HOST_MESSAGE.to_string());
        }
        let host_matches = match &validated_host {
            ValidatedProxyHost::Ipv6(raw_ip) => parsed_host
                .strip_prefix('[')
                .and_then(|inner| inner.strip_suffix(']'))
                .and_then(|inner| inner.parse::<std::net::Ipv6Addr>().ok())
                .is_some_and(|parsed_ip| &parsed_ip == raw_ip),
            ValidatedProxyHost::Ipv4(raw_ip) => parsed_host
                .parse::<std::net::Ipv4Addr>()
                .is_ok_and(|parsed_ip| &parsed_ip == raw_ip),
            ValidatedProxyHost::Domain(raw_domain) => {
                parsed_host.eq_ignore_ascii_case(raw_domain)
            }
        };
        if !host_matches {
            return Err(INVALID_HOST_MESSAGE.to_string());
        }
    }

    let port_matches = match raw_port {
        Some(port) if matches!(scheme, "http" | "https") => {
            parsed.port_or_known_default() == Some(port)
        }
        _ => parsed.port() == raw_port,
    };
    if !port_matches {
        return Err("自定义代理地址端口不合法".to_string());
    }

    let host = match &validated_host {
        ValidatedProxyHost::Ipv6(ip) => format!("[{ip}]"),
        ValidatedProxyHost::Ipv4(ip) => ip.to_string(),
        ValidatedProxyHost::Domain(_) => canonical
            .host_str()
            .ok_or_else(|| "自定义代理地址缺少主机名".to_string())?
            .to_string(),
    };

    if parsed.username() != canonical.username() || parsed.password() != canonical.password() {
        return Err("自定义代理凭据不合法".to_string());
    }
    let username = canonical.username().to_string();
    let password = canonical.password().map(str::to_string);
    if raw_userinfo.is_none() && (!username.is_empty() || password.is_some()) {
        return Err("自定义代理凭据不合法".to_string());
    }
    validate_proxy_userinfo_component(&username)?;
    if let Some(password) = &password {
        validate_proxy_userinfo_component(password)?;
    }
    let port = canonical.port().or_else(|| parsed.port());
    let validated = ValidatedProxyUrl {
        scheme: scheme.to_string(),
        host,
        port,
        username,
        password,
    };
    if !is_valid_rfc3986_uri_ascii(&validated.to_url_string()) {
        return Err("自定义代理地址包含非法字符".to_string());
    }
    Ok(validated)
}

/// 统一校验并规范化自定义代理 URL。
pub fn validate_and_normalize_proxy_url(raw: &str) -> Result<String, String> {
    parse_and_validate_proxy_url(raw).map(|validated| validated.to_url_string())
}

/// 仅对可严格解析的代理 URL 返回 `scheme://host[:port]`，否则一律返回 `<redacted>`。
fn redact_proxy_url_for_display(raw: &str) -> String {
    parse_and_validate_proxy_url(raw)
        .map(|validated| validated.endpoint())
        .unwrap_or_else(|_| REDACTED_PROXY_URL.to_string())
}

fn reject_url_chars(value: &str) -> Result<(), String> {
    if value.len() > MAX_PROXY_URL_LEN {
        return Err("自定义代理地址过长".to_string());
    }
    if value.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("自定义代理地址不能包含控制字符或空白字符".to_string());
    }
    Ok(())
}

impl LlmProxySettings {
    /// 规范化并校验代理配置；失败时返回固定安全文案，不触碰运行中配置。
    pub fn normalized_and_validated(&self) -> Result<Self, String> {
        let trimmed = self
            .custom_url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());

        match self.mode {
            LlmProxyMode::Direct | LlmProxyMode::System => {
                let custom_url = match trimmed {
                    Some(value) => {
                        reject_url_chars(value)?;
                        Some(value.to_string())
                    }
                    None => None,
                };
                Ok(Self {
                    mode: self.mode,
                    custom_url,
                })
            }
            LlmProxyMode::Custom => {
                let value = trimmed.ok_or_else(|| {
                    "自定义代理模式下必须填写 customUrl".to_string()
                })?;
                let normalized = validate_and_normalize_proxy_url(value)?;
                Ok(Self {
                    mode: self.mode,
                    custom_url: Some(normalized),
                })
            }
        }
    }

    /// 转为 IPC 展示视图（剥离 userinfo；无法可靠解析时返回 `<redacted>`）。
    pub fn to_view(&self) -> LlmProxySettingsView {
        let parsed = self
            .custom_url
            .as_deref()
            .and_then(|raw| parse_and_validate_proxy_url(raw).ok());
        let custom_url = self.custom_url.as_deref().map(|raw| {
            parsed
                .as_ref()
                .map(ValidatedProxyUrl::endpoint)
                .unwrap_or_else(|| redact_proxy_url_for_display(raw))
        });
        let has_custom_credentials = parsed
            .as_ref()
            .map(ValidatedProxyUrl::has_credentials)
            .unwrap_or_else(|| {
                self.custom_url
                    .as_deref()
                    .is_some_and(|raw| raw.contains('@'))
            });
        LlmProxySettingsView {
            mode: self.mode,
            custom_url,
            has_custom_credentials,
        }
    }

    /// 将更新意图合并到当前配置：Direct/System 下无效草稿会被忽略而不阻断切换；
    /// Custom 下必须合并出合法代理 URL 才允许生效。
    pub fn apply_update(&self, update: LlmProxySettingsUpdate) -> Result<Self, String> {
        match update.mode {
            LlmProxyMode::Direct | LlmProxyMode::System => {
                let candidate = match update.custom_url_action {
                    None | Some(LlmProxyCustomUrlAction::Keep) => self.custom_url.clone(),
                    Some(LlmProxyCustomUrlAction::Clear) => None,
                    Some(LlmProxyCustomUrlAction::Set { url }) => {
                        match validate_and_normalize_proxy_url(&url) {
                            Ok(normalized) => Some(normalized),
                            Err(_) => self.custom_url.clone(),
                        }
                    }
                };
                let merged = Self {
                    mode: update.mode,
                    custom_url: candidate,
                };
                merged.normalized_and_validated().or_else(|_| {
                    Self {
                        mode: update.mode,
                        custom_url: None,
                    }
                    .normalized_and_validated()
                })
            }
            LlmProxyMode::Custom => {
                let candidate = match update.custom_url_action {
                    None | Some(LlmProxyCustomUrlAction::Keep) => self.custom_url.clone(),
                    Some(LlmProxyCustomUrlAction::Clear) => None,
                    Some(LlmProxyCustomUrlAction::Set { url }) => Some(url),
                };
                Self {
                    mode: update.mode,
                    custom_url: candidate,
                }
                .normalized_and_validated()
            }
        }
    }
}

fn proxy_settings_path(paths: &AppPaths) -> PathBuf {
    paths.data_dir.join(LLM_PROXY_SETTINGS_FILE_NAME)
}

/// 读取持久化的代理配置；文件缺失、损坏或校验失败时安全回退到默认 `System`。
pub fn load_proxy_settings(paths: &AppPaths) -> LlmProxySettings {
    let path = proxy_settings_path(paths);
    let Ok(raw) = std::fs::read_to_string(path) else {
        return LlmProxySettings::default();
    };
    let Ok(parsed) = serde_json::from_str::<LlmProxySettings>(&raw) else {
        return LlmProxySettings::default();
    };
    parsed.normalized_and_validated().unwrap_or_default()
}

fn write_settings_file_atomic(path: &Path, settings: &LlmProxySettings) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "代理配置文件路径缺少父目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|error| format!("创建数据目录失败：{error}"))?;

    let payload = serde_json::to_vec_pretty(settings)
        .map_err(|error| format!("序列化代理配置失败：{error}"))?;
    let temp_path = parent.join(format!(
        ".{LLM_PROXY_SETTINGS_FILE_NAME}.{}.tmp",
        uuid::Uuid::new_v4()
    ));

    let mut temp_created = false;
    let write_result = (|| -> Result<(), String> {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temp_path)
            .map_err(|error| format!("创建临时代理配置文件失败：{error}"))?;
        temp_created = true;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|error| format!("设置代理配置文件权限失败：{error}"))?;
        }
        file.write_all(&payload)
            .map_err(|error| format!("写入临时代理配置文件失败：{error}"))?;
        file.sync_all()
            .map_err(|error| format!("同步代理配置文件失败：{error}"))?;
        Ok(())
    })();

    if let Err(error) = write_result {
        if temp_created {
            let _ = std::fs::remove_file(&temp_path);
        }
        return Err(error);
    }

    if let Err(error) = std::fs::rename(&temp_path, path) {
        if temp_created {
            let _ = std::fs::remove_file(&temp_path);
        }
        return Err(format!("原子替换代理配置文件失败：{error}"));
    }
    Ok(())
}

/// 原子保存代理配置（Unix 下权限为 0600，避免泄露可能含账号密码的代理 URL）。
pub fn save_proxy_settings(paths: &AppPaths, settings: &LlmProxySettings) -> Result<(), String> {
    let normalized = settings.normalized_and_validated()?;
    write_settings_file_atomic(&proxy_settings_path(paths), &normalized)
}

fn build_http_client(
    timeout: Duration,
    settings: &LlmProxySettings,
) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .timeout(timeout)
        // 关键：绝不跟随重定向，防止 API Key 泄露到第三方主机。
        .redirect(reqwest::redirect::Policy::none());
    let builder = match settings.mode {
        LlmProxyMode::Direct => builder.no_proxy(),
        LlmProxyMode::System => builder,
        LlmProxyMode::Custom => {
            let url = settings
                .custom_url
                .as_deref()
                .ok_or_else(|| "自定义代理缺少 customUrl".to_string())?;
            let proxy = reqwest::Proxy::all(url)
                .map_err(|_| "初始化自定义代理失败".to_string())?;
            builder.proxy(proxy)
        }
    };
    builder
        .build()
        .map_err(|_| "初始化 HTTP 客户端失败".to_string())
}

fn is_loopback_url(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") || host.eq_ignore_ascii_case("localhost.") {
        return true;
    }
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_loopback(),
        Ok(IpAddr::V6(ip)) => {
            ip.is_loopback()
                || ip
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| mapped.is_loopback())
        }
        Err(_) => false,
    }
}

/// 与原版 `/api/llm-proxy` 一致：只有这些额外请求头允许透传。
pub const ALLOWED_EXTRA_HEADERS: [&str; 4] = [
    "http-referer",
    "x-title",
    "openai-organization",
    "openai-project",
];

/// 前端 `llm_request` 的入参。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmRequest {
    pub target_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    pub payload: serde_json::Value,
    #[serde(default)]
    pub extra_headers: Option<HashMap<String, String>>,
}

/// 上游响应：字段与前端 `LlmProxyResponse` 对齐。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LlmResponse {
    pub status: u16,
    pub content_type: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<String>,
}

/// 代理错误。`status` / `code` 与 Node 版响应体 `{ error: { code, message } }` 对齐，
/// Tauri 命令直接把它作为 `Err` 返回，前端可据 `code` 决定是否重试。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LlmError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl LlmError {
    pub fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.to_string(),
            message: message.into(),
        }
    }

    fn invalid_url(message: impl Into<String>) -> Self {
        Self::new(400, "INVALID_URL", message)
    }

    fn invalid_payload(message: impl Into<String>) -> Self {
        Self::new(400, "INVALID_PAYLOAD", message)
    }
}

impl std::fmt::Display for LlmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}（{}）", self.message, self.code)
    }
}

impl std::error::Error for LlmError {}

struct ProxyRuntime {
    settings: LlmProxySettings,
    client: reqwest::Client,
}

impl std::fmt::Debug for ProxyRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProxyRuntime")
            .field("settings", &self.settings)
            .field("client", &"<reqwest::Client>")
            .finish()
    }
}

/// 判断响应体开头是否像 SSE（而非 JSON 对象/数组）。
///
/// 按顺序扫描尚未拼接的字节片段；返回 `None` 表示当前字节不足
/// （例如 BOM 被拆开或仅有空白），需要继续等待。
fn body_starts_like_sse(parts: &[&[u8]]) -> Option<bool> {
    const BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];
    let mut iter = parts.iter().flat_map(|part| part.iter().copied());
    let mut head = Vec::with_capacity(BOM.len());
    for _ in 0..BOM.len() {
        match iter.next() {
            Some(byte) => head.push(byte),
            None => break,
        }
    }
    if head.len() < BOM.len() && BOM.starts_with(&head) {
        return None;
    }
    let body_prefix = if head.starts_with(&BOM) {
        &head[BOM.len()..]
    } else {
        head.as_slice()
    };
    for byte in body_prefix.iter().copied().chain(iter) {
        if !byte.is_ascii_whitespace() {
            return Some(byte != b'{' && byte != b'[');
        }
    }
    None
}

/// 识别 SSE 流中已完整分帧的确定性结束事件（`[DONE]` 或 Responses API 终态事件），
/// 使代理在响应体仍保持打开时也能立即完成请求。
struct SseTerminalDetector {
    line: Vec<u8>,
    data_lines: Vec<String>,
    event_name: Option<String>,
    after_cr: bool,
    pending_terminal_cr: bool,
    bom_pending: Vec<u8>,
    bom_done: bool,
}

impl SseTerminalDetector {
    fn new() -> Self {
        Self {
            line: Vec::new(),
            data_lines: Vec::new(),
            event_name: None,
            after_cr: false,
            pending_terminal_cr: false,
            bom_pending: Vec::new(),
            bom_done: false,
        }
    }

    /// 喂入任意边界的原始字节；若观察到已完整分帧的确定性终态事件
    /// （`[DONE]`、Responses 终态事件或协议层会拒绝的错误帧），返回该帧
    /// 结束空行之后在 `bytes` 内的字节偏移。
    fn feed(&mut self, bytes: &[u8]) -> Option<usize> {
        if self.pending_terminal_cr {
            if bytes.is_empty() {
                return None;
            }
            self.pending_terminal_cr = false;
            self.after_cr = false;
            // 上一块恰好在终态空行的 `\r` 处结束：只有看到下一字节才能区分 CRLF
            // （紧随 `\n`，纳入该字节）与独立 CR（非 `\n`，不吞入下一帧任何字节）。
            return Some(usize::from(bytes[0] == b'\n'));
        }
        let mut start = 0usize;
        if !self.bom_done {
            const BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];
            let pending_before = self.bom_pending.len();
            let mut index = 0usize;
            while index < bytes.len() {
                self.bom_pending.push(bytes[index]);
                index += 1;
                if !BOM.starts_with(&self.bom_pending) {
                    self.bom_done = true;
                    let pending = std::mem::take(&mut self.bom_pending);
                    for (pending_index, &pending_byte) in pending.iter().enumerate() {
                        if self.process_byte(pending_byte) {
                            let current_index = pending_index.saturating_sub(pending_before);
                            let next_index = current_index.min(index - 1) + 1;
                            if pending_byte == b'\r' {
                                return self.finish_terminal_cr(bytes, next_index);
                            }
                            return Some(next_index);
                        }
                    }
                    break;
                }
                if self.bom_pending.len() == BOM.len() {
                    self.bom_done = true;
                    self.bom_pending.clear();
                    break;
                }
            }
            if !self.bom_done {
                return None;
            }
            start = index;
        }
        for (index, &byte) in bytes[start..].iter().enumerate() {
            if self.process_byte(byte) {
                let next_index = start + index + 1;
                if byte == b'\r' {
                    return self.finish_terminal_cr(bytes, next_index);
                }
                return Some(next_index);
            }
        }
        None
    }

    fn finish_terminal_cr(&mut self, bytes: &[u8], next_index: usize) -> Option<usize> {
        match bytes.get(next_index) {
            Some(&b'\n') => {
                self.after_cr = false;
                Some(next_index + 1)
            }
            Some(_) => {
                self.after_cr = false;
                Some(next_index)
            }
            None => {
                // 块在终态空行末尾 `\r` 处结束时等待下一字节或 EOF，确保原始字节
                // 与未拆块完全一致；若连接保持打开且无后续字节，独立 CR 会等至 EOF。
                self.pending_terminal_cr = true;
                None
            }
        }
    }

    fn process_byte(&mut self, byte: u8) -> bool {
        if byte == b'\r' {
            self.after_cr = true;
            return self.finish_line();
        }
        if byte == b'\n' {
            if self.after_cr {
                self.after_cr = false;
                return false;
            }
            return self.finish_line();
        }
        self.after_cr = false;
        self.line.push(byte);
        false
    }

    fn finish_line(&mut self) -> bool {
        let raw_line = std::mem::take(&mut self.line);
        let line = String::from_utf8_lossy(&raw_line).into_owned();
        if line.is_empty() {
            return self.dispatch_event();
        }
        if line.starts_with(':') {
            return false;
        }
        let (field, value) = match line.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (line.as_str(), ""),
        };
        match field {
            "event" => {
                let trimmed = value.trim();
                self.event_name = if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                };
            }
            "data" => self.data_lines.push(value.to_string()),
            _ => {}
        }
        false
    }

    fn dispatch_event(&mut self) -> bool {
        let event_name = self.event_name.take();
        let event_name = event_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty());
        let data_lines = std::mem::take(&mut self.data_lines);
        if matches!(event_name, Some("error") | Some("response.failed")) {
            return true;
        }
        if data_lines.is_empty() {
            return false;
        }
        let data = data_lines.join("\n");
        let data_trimmed = data.trim();
        if data_trimmed.is_empty() {
            return false;
        }
        if data_trimmed == "[DONE]" {
            return true;
        }
        let Ok(serde_json::Value::Object(obj)) =
            serde_json::from_str::<serde_json::Value>(data_trimmed)
        else {
            return false;
        };
        if obj.get("error").is_some_and(|value| !value.is_null()) {
            return true;
        }
        let json_type = obj
            .get("type")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        matches!(json_type, Some("error") | Some("response.failed"))
            || event_name == Some("response.failed")
            || matches!(
                json_type,
                Some("response.completed") | Some("response.incomplete")
            )
            || matches!(
                event_name,
                Some("response.completed") | Some("response.incomplete")
            )
    }
}

/// 代理客户端。保持 `reqwest::Client` 常驻以复用连接池（50+ 批次翻译时效果明显）。
#[derive(Clone)]
pub struct LlmClient {
    direct_client: reqwest::Client,
    proxy: Arc<RwLock<ProxyRuntime>>,
    update_lock: Arc<tokio::sync::Mutex<()>>,
    paths: Option<AppPaths>,
    timeout: Duration,
    max_response_bytes: usize,
}

impl std::fmt::Debug for LlmClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LlmClient")
            .field("direct_client", &"<reqwest::Client>")
            .field("proxy", &self.proxy)
            .field("paths", &self.paths)
            .field("timeout", &self.timeout)
            .field("max_response_bytes", &self.max_response_bytes)
            .finish()
    }
}

impl Default for LlmClient {
    fn default() -> Self {
        Self::from_env()
    }
}

impl LlmClient {
    /// 读取 `LLM_PROXY_TIMEOUT_MS`（1s–10min），默认 180s。
    pub fn from_env() -> Self {
        let timeout_ms = read_timeout_env();
        Self::new(timeout_ms, MAX_RESPONSE_BYTES).expect("默认 reqwest 客户端应当构建成功")
    }

    /// 显式指定超时与响应上限，便于单测构造极小上限。
    pub fn new(timeout_ms: u64, max_response_bytes: usize) -> Result<Self, LlmError> {
        let timeout_ms = timeout_ms.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        let timeout = Duration::from_millis(timeout_ms);
        let direct_client = build_http_client(
            timeout,
            &LlmProxySettings {
                mode: LlmProxyMode::Direct,
                custom_url: None,
            },
        )
        .map_err(client_init_error)?;
        let settings = LlmProxySettings::default();
        let client = build_http_client(timeout, &settings).map_err(client_init_error)?;
        Ok(Self {
            direct_client,
            proxy: Arc::new(RwLock::new(ProxyRuntime { settings, client })),
            update_lock: Arc::new(tokio::sync::Mutex::new(())),
            paths: None,
            timeout,
            max_response_bytes: max_response_bytes.max(1),
        })
    }

    /// 使用应用数据目录持久化代理设置（`<data_dir>/llm-proxy-settings.json`）。
    pub fn with_paths(paths: AppPaths, timeout: Duration) -> Self {
        let timeout = timeout.clamp(
            Duration::from_millis(MIN_TIMEOUT_MS),
            Duration::from_millis(MAX_TIMEOUT_MS),
        );
        let direct_client = build_http_client(
            timeout,
            &LlmProxySettings {
                mode: LlmProxyMode::Direct,
                custom_url: None,
            },
        )
        .expect("直连 reqwest 客户端应当构建成功");

        let loaded = load_proxy_settings(&paths);
        let (settings, client) =
            match build_http_client(timeout, &loaded) {
                Ok(client) => (loaded, client),
                Err(_) => {
                    let fallback = LlmProxySettings::default();
                    let client = build_http_client(timeout, &fallback)
                        .unwrap_or_else(|_| direct_client.clone());
                    (fallback, client)
                }
            };

        Self {
            direct_client,
            proxy: Arc::new(RwLock::new(ProxyRuntime { settings, client })),
            update_lock: Arc::new(tokio::sync::Mutex::new(())),
            paths: Some(paths),
            timeout,
            max_response_bytes: MAX_RESPONSE_BYTES,
        }
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    pub fn max_response_bytes(&self) -> usize {
        self.max_response_bytes
    }

    /// 当前生效的全局代理配置（内部形态，可能包含凭据）。
    pub fn proxy_settings(&self) -> LlmProxySettings {
        self.proxy
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .settings
            .clone()
    }

    /// 当前生效的 IPC 展示视图（剥离 userinfo）。
    pub fn proxy_settings_view(&self) -> LlmProxySettingsView {
        self.proxy_settings().to_view()
    }

    /// 提交代理配置更新：整个串行流程位于独立提交任务中，调用方被取消也不会中断落盘与发布。
    async fn submit_proxy_update<F>(&self, build_next: F) -> Result<LlmProxySettings, String>
    where
        F: FnOnce(&LlmProxySettings) -> Result<LlmProxySettings, String> + Send + 'static,
    {
        let this = self.clone();
        let handle = tokio::spawn(async move {
            let _guard = this.update_lock.lock().await;
            let current = this.proxy_settings();
            let candidate = build_next(&current)?;
            let normalized = candidate.normalized_and_validated()?;
            let client = build_http_client(this.timeout, &normalized)?;

            if let Some(paths) = this.paths.clone() {
                let to_save = normalized.clone();
                tokio::task::spawn_blocking(move || save_proxy_settings(&paths, &to_save))
                    .await
                    .map_err(|error| format!("保存代理配置任务失败：{error}"))??;
            }

            {
                let mut runtime = this
                    .proxy
                    .write()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                runtime.settings = normalized.clone();
                runtime.client = client;
            }
            Ok(normalized)
        });
        handle
            .await
            .map_err(|error| format!("代理配置更新任务异常终止：{error}"))?
    }

    /// 校验、构建新客户端并原子落盘，成功后切换内存状态；任意失败保留原配置。
    pub async fn update_proxy_settings(
        &self,
        next: LlmProxySettings,
    ) -> Result<LlmProxySettings, String> {
        self.submit_proxy_update(move |_| Ok(next)).await
    }

    /// 应用 IPC 更新意图并返回脱敏后的展示视图。
    pub async fn update_proxy_settings_intent(
        &self,
        update: LlmProxySettingsUpdate,
    ) -> Result<LlmProxySettingsView, String> {
        let normalized = self
            .submit_proxy_update(move |current| current.apply_update(update))
            .await?;
        Ok(normalized.to_view())
    }

    fn client_for_url(&self, url: &reqwest::Url) -> reqwest::Client {
        if is_loopback_url(url) {
            return self.direct_client.clone();
        }
        self.proxy
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .client
            .clone()
    }

    /// 校验目标地址：仅允许 http/https，且必须带 host。
    pub fn validate_target(target_url: &str) -> Result<reqwest::Url, LlmError> {
        let trimmed = target_url.trim();
        if trimmed.is_empty() {
            return Err(LlmError::invalid_url("缺少有效的 targetUrl 参数"));
        }
        let url = reqwest::Url::parse(trimmed)
            .map_err(|_| LlmError::invalid_url("targetUrl 不是合法的 URL"))?;
        match url.scheme() {
            "http" | "https" => {}
            scheme => {
                return Err(LlmError::invalid_url(format!(
                    "仅支持 http/https 目标地址（当前为 {scheme}）"
                )))
            }
        }
        if url.host_str().unwrap_or("").is_empty() {
            return Err(LlmError::invalid_url("targetUrl 缺少主机名"));
        }
        Ok(url)
    }

    /// 把前端额外请求头按白名单塞进 HeaderMap。
    fn build_headers(&self, request: &LlmRequest) -> Result<reqwest::header::HeaderMap, LlmError> {
        use reqwest::header::{
            HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE,
        };

        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));

        if let Some(api_key) = request.api_key.as_deref().map(str::trim) {
            if !api_key.is_empty() {
                let value = HeaderValue::from_str(&format!("Bearer {api_key}"))
                    .map_err(|_| LlmError::new(400, "INVALID_API_KEY", "apiKey 含非法字符"))?;
                headers.insert(AUTHORIZATION, value);
            }
        }

        if let Some(extra) = &request.extra_headers {
            for (key, value) in extra {
                let lower = key.trim().to_ascii_lowercase();
                if !ALLOWED_EXTRA_HEADERS.contains(&lower.as_str()) {
                    continue;
                }
                if lower.is_empty() || value.is_empty() {
                    continue;
                }
                let name = HeaderName::from_bytes(lower.as_bytes()).map_err(|_| {
                    LlmError::new(400, "INVALID_HEADER", format!("额外请求头不合法：{key}"))
                })?;
                let value = HeaderValue::from_str(value).map_err(|_| {
                    LlmError::new(
                        400,
                        "INVALID_HEADER",
                        format!("额外请求头取值不合法：{key}"),
                    )
                })?;
                headers.insert(name, value);
            }
        }

        Ok(headers)
    }

    /// 执行一次代理请求，并支持通过 `cancel_rx` 取消在途 HTTP 请求（含响应体读取阶段）。
    ///
    /// 取消是显式信号：发送端发送 `()` 时立即返回 499 `ABORTED`；发送端被丢弃
    /// 不应被误判为取消，此时继续等待上游结果。
    pub async fn send_request_with_cancel(
        &self,
        request: LlmRequest,
        mut cancel_rx: oneshot::Receiver<()>,
    ) -> Result<LlmResponse, LlmError> {
        let request_fut = self.request(request);
        tokio::pin!(request_fut);

        tokio::select! {
            biased;
            cancel = &mut cancel_rx => match cancel {
                Ok(()) => Err(LlmError::new(499, "ABORTED", "请求已取消")),
                Err(_) => request_fut.await,
            },
            result = &mut request_fut => result,
        }
    }

    /// 执行一次代理请求。`payload` 必须是 JSON object（数组/标量直接拒绝，与原版一致）。
    pub async fn request(&self, request: LlmRequest) -> Result<LlmResponse, LlmError> {
        let url = Self::validate_target(&request.target_url)?;
        if !request.payload.is_object() {
            return Err(LlmError::invalid_payload("payload 必须是 JSON 对象"));
        }
        let mut headers = self.build_headers(&request)?;
        let streaming = request
            .payload
            .get("stream")
            .and_then(serde_json::Value::as_bool)
            == Some(true);
        if streaming {
            headers.insert(
                reqwest::header::ACCEPT,
                reqwest::header::HeaderValue::from_static("text/event-stream, application/json"),
            );
        }
        let body = serde_json::to_string(&request.payload)
            .map_err(|error| LlmError::invalid_payload(format!("payload 无法序列化：{error}")))?;

        let client = self.client_for_url(&url);
        let response = client
            .post(url)
            .headers(headers)
            .body(body)
            .send()
            .await
            .map_err(map_request_error)?;

        let status = response.status();

        // 未开启自动重定向时，3xx 会作为普通响应返回；这里主动拦截。
        if status.is_redirection() {
            return Err(LlmError::new(
                403,
                "REDIRECT_BLOCKED",
                "目标接口返回了 HTTP 重定向，代理出于安全策略已拦截",
            ));
        }

        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
            .unwrap_or_else(|| "application/json; charset=utf-8".to_string());

        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);

        if let Some(length) = response.content_length() {
            if length > self.max_response_bytes as u64 {
                return Err(LlmError::new(
                    413,
                    "RESPONSE_TOO_LARGE",
                    "上游响应体超出大小限制",
                ));
            }
        }

        let mut response = response;
        let mut buffer: Vec<u8> = Vec::new();
        let response_is_sse = content_type
            .to_ascii_lowercase()
            .contains("text/event-stream");
        let mut sse_detector = if status.is_success() && response_is_sse {
            Some(SseTerminalDetector::new())
        } else {
            None
        };
        // 仅当请求声明 stream=true 而响应 Content-Type 又不是 SSE 时，
        // 才在首批字节上判定是否为 SSE（避免误伤普通 JSON 响应）。
        let mut sse_undecided = status.is_success() && !response_is_sse && streaming;
        while let Some(chunk) = response.chunk().await.map_err(map_request_error)? {
            let mut take = chunk.len();
            let mut terminal = false;

            if let Some(detector) = sse_detector.as_mut() {
                if let Some(end) = detector.feed(&chunk) {
                    take = end.min(chunk.len());
                    terminal = true;
                }
            } else if sse_undecided {
                match body_starts_like_sse(&[buffer.as_slice(), chunk.as_ref()]) {
                    Some(true) => {
                        sse_undecided = false;
                        let mut detector = SseTerminalDetector::new();
                        if let Some(end) = detector.feed(&buffer) {
                            buffer.truncate(end.min(buffer.len()));
                            take = 0;
                            terminal = true;
                        } else if let Some(end) = detector.feed(&chunk) {
                            take = end.min(chunk.len());
                            terminal = true;
                        }
                        sse_detector = Some(detector);
                    }
                    Some(false) => {
                        sse_undecided = false;
                    }
                    None => {}
                }
            }

            if buffer.len() + take > self.max_response_bytes {
                return Err(LlmError::new(
                    413,
                    "RESPONSE_TOO_LARGE",
                    "上游响应体超出大小限制",
                ));
            }
            if take > 0 {
                buffer.extend_from_slice(&chunk[..take]);
            }
            if terminal {
                break;
            }
        }

        Ok(LlmResponse {
            status: status.as_u16(),
            content_type,
            body: String::from_utf8_lossy(&buffer).into_owned(),
            retry_after,
        })
    }
}

/// 提前到达、尚未与在途请求配对的取消标记保留时长。
pub const EARLY_CANCEL_TTL: Duration = Duration::from_secs(30);
/// 提前取消标记的最大排队长（超出时淘汰最旧条目）。
pub const EARLY_CANCEL_MAX: usize = 256;

/// 在途请求的取消条目。`tx` 被取走并发送后条目仍保留到 guard drop，
/// 从而保证取消期间同 ID 再次注册仍被判定为重复。
pub struct ActiveCancelEntry {
    token: u64,
    tx: Option<oneshot::Sender<()>>,
}

/// 请求取消登记表：同时处理提前取消、在途取消与重复请求 ID 保护。
#[derive(Default)]
pub struct LlmCancelRegistry {
    next_token: u64,
    active: HashMap<String, ActiveCancelEntry>,
    /// 提前到达（尚未 register）的取消标记 -> 到达时刻。
    early_cancels: HashMap<String, Instant>,
}

impl LlmCancelRegistry {
    pub fn new() -> Self {
        Self {
            next_token: 0,
            active: HashMap::new(),
            early_cancels: HashMap::new(),
        }
    }

    pub fn cleanup_expired(&mut self, now: Instant) {
        self.early_cancels
            .retain(|_, arrived| now.saturating_duration_since(*arrived) < EARLY_CANCEL_TTL);
    }

    pub fn record_early_cancel(&mut self, request_id: String, now: Instant) {
        self.cleanup_expired(now);
        if !self.early_cancels.contains_key(&request_id)
            && self.early_cancels.len() >= EARLY_CANCEL_MAX
        {
            if let Some(oldest) = self
                .early_cancels
                .iter()
                .min_by_key(|(_, arrived)| **arrived)
                .map(|(id, _)| id.clone())
            {
                self.early_cancels.remove(&oldest);
            }
        }
        self.early_cancels.insert(request_id, now);
    }

    /// 登记在途请求；提前取消优先于重复检查。
    pub fn register(
        &mut self,
        request_id: &str,
        now: Instant,
    ) -> Result<(u64, oneshot::Receiver<()>), RegisterRejection> {
        self.cleanup_expired(now);
        if self.early_cancels.remove(request_id).is_some() {
            return Err(RegisterRejection::AlreadyCancelled);
        }
        if self.active.contains_key(request_id) {
            return Err(RegisterRejection::Duplicate);
        }
        self.next_token = self.next_token.wrapping_add(1).max(1);
        let token = self.next_token;
        let (tx, rx) = oneshot::channel();
        self.active.insert(
            request_id.to_string(),
            ActiveCancelEntry {
                token,
                tx: Some(tx),
            },
        );
        Ok((token, rx))
    }

    /// 取消请求：命中在途条目则发送取消信号（重复调用幂等返回 `true`），
    /// 条目与 token 保留到 guard drop 才释放；未命中则记录提前取消标记并返回 `true`，
    /// 确保 `cancel -> register` 不丢失。
    pub fn cancel(&mut self, request_id: &str, now: Instant) -> bool {
        self.cleanup_expired(now);
        if let Some(entry) = self.active.get_mut(request_id) {
            if let Some(tx) = entry.tx.take() {
                let _ = tx.send(());
            }
            return true;
        }
        self.record_early_cancel(request_id.to_string(), now);
        true
    }

    pub fn remove_if_token(&mut self, request_id: &str, token: u64) {
        if self
            .active
            .get(request_id)
            .is_some_and(|entry| entry.token == token)
        {
            self.active.remove(request_id);
        }
    }

    #[cfg(test)]
    pub fn active_len(&self) -> usize {
        self.active.len()
    }

    #[cfg(test)]
    pub fn early_cancel_len(&self) -> usize {
        self.early_cancels.len()
    }
}

pub type LlmCancelMap = Arc<Mutex<LlmCancelRegistry>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegisterRejection {
    AlreadyCancelled,
    Duplicate,
}

pub enum RegisterOutcome {
    Registered(LlmCancelGuard, oneshot::Receiver<()>),
    AlreadyCancelled,
    Duplicate,
}

/// RAII 清理：无论请求正常返回、出错还是被取消，都从取消表移除 `request_id`。
/// 仅在 token 匹配时移除，避免旧 guard 误删同 ID 的新注册。
pub struct LlmCancelGuard {
    cancels: LlmCancelMap,
    request_id: String,
    token: u64,
}

impl Drop for LlmCancelGuard {
    fn drop(&mut self) {
        let mut cancels = self
            .cancels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cancels.remove_if_token(&self.request_id, self.token);
    }
}

pub fn register_cancel(
    cancels: &LlmCancelMap,
    request_id: String,
    now: Instant,
) -> RegisterOutcome {
    let mut registry = cancels
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match registry.register(&request_id, now) {
        Ok((token, rx)) => RegisterOutcome::Registered(
            LlmCancelGuard {
                cancels: Arc::clone(cancels),
                request_id,
                token,
            },
            rx,
        ),
        Err(RegisterRejection::AlreadyCancelled) => RegisterOutcome::AlreadyCancelled,
        Err(RegisterRejection::Duplicate) => RegisterOutcome::Duplicate,
    }
}

/// 读取环境变量中的代理请求超时（1s–10min），默认 180s。
pub fn timeout_from_env() -> Duration {
    Duration::from_millis(read_timeout_env())
}

fn read_timeout_env() -> u64 {
    std::env::var("LLM_PROXY_TIMEOUT_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|value| value.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS))
        .unwrap_or(DEFAULT_TIMEOUT_MS)
}

fn client_init_error(message: String) -> LlmError {
    LlmError::new(500, "CLIENT_INIT_FAILED", message)
}

fn map_request_error(error: reqwest::Error) -> LlmError {
    if error.is_timeout() {
        return LlmError::new(
            504,
            "GATEWAY_TIMEOUT",
            "上游大模型响应超时。如使用本地 Ollama/慢模型，可调大环境变量 LLM_PROXY_TIMEOUT_MS 或减小每批条数",
        );
    }
    if error.is_redirect() {
        return LlmError::new(
            403,
            "REDIRECT_BLOCKED",
            "目标接口返回了 HTTP 重定向，代理出于安全策略已拦截",
        );
    }
    if error.is_connect() {
        return LlmError::new(
            502,
            "UPSTREAM_FETCH_ERROR",
            format!("连接上游服务失败：{error}"),
        );
    }
    LlmError::new(
        502,
        "UPSTREAM_FETCH_ERROR",
        format!("上游请求失败：{error}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[derive(Debug, Clone)]
    struct CapturedRequest {
        head: String,
        body: String,
    }

    /// 极简 mock 上游：读取一个请求（按 Content-Length 读完 body），返回固定响应。
    async fn spawn_mock_binding(
        bind_addr: &str,
        status_line: &'static str,
        headers: &'static str,
        body: &'static str,
        delay_ms: u64,
    ) -> (u16, Arc<Mutex<Option<CapturedRequest>>>) {
        let listener = TcpListener::bind(bind_addr).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let captured = Arc::new(Mutex::new(None));
        let captured_clone = Arc::clone(&captured);

        tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut buffer = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                match socket.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(read) => {
                        buffer.extend_from_slice(&chunk[..read]);
                        if let Some(end) = find_header_end(&buffer) {
                            let head = String::from_utf8_lossy(&buffer[..end]).to_string();
                            let content_length = parse_content_length(&head);
                            if buffer.len() >= end + 4 + content_length {
                                let body = String::from_utf8_lossy(
                                    &buffer[end + 4..end + 4 + content_length],
                                )
                                .to_string();
                                *captured_clone.lock().expect("lock") =
                                    Some(CapturedRequest { head, body });
                                break;
                            }
                        }
                    }
                    Err(_) => return,
                }
            }

            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }

            let response = format!(
                "{status_line}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
        });

        (port, captured)
    }

    async fn spawn_mock(
        status_line: &'static str,
        headers: &'static str,
        body: &'static str,
        delay_ms: u64,
    ) -> (String, Arc<Mutex<Option<CapturedRequest>>>) {
        let (port, captured) =
            spawn_mock_binding("127.0.0.1:0", status_line, headers, body, delay_ms).await;
        (format!("http://127.0.0.1:{port}"), captured)
    }

    fn find_header_end(buffer: &[u8]) -> Option<usize> {
        buffer.windows(4).position(|window| window == b"\r\n\r\n")
    }

    fn parse_content_length(head: &str) -> usize {
        for line in head.lines() {
            if let Some((name, value)) = line.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    return value.trim().parse().unwrap_or(0);
                }
            }
        }
        0
    }

    async fn read_captured_request(
        socket: &mut tokio::net::TcpStream,
    ) -> Option<CapturedRequest> {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match socket.read(&mut chunk).await {
                Ok(0) => return None,
                Ok(read) => {
                    buffer.extend_from_slice(&chunk[..read]);
                    if let Some(end) = find_header_end(&buffer) {
                        let head = String::from_utf8_lossy(&buffer[..end]).to_string();
                        let content_length = parse_content_length(&head);
                        if buffer.len() >= end + 4 + content_length {
                            let body = String::from_utf8_lossy(
                                &buffer[end + 4..end + 4 + content_length],
                            )
                            .to_string();
                            return Some(CapturedRequest { head, body });
                        }
                    }
                }
                Err(_) => return None,
            }
        }
    }

    fn sample_request(url: String) -> LlmRequest {
        LlmRequest {
            target_url: url,
            api_key: Some("sk-test-secret".to_string()),
            payload: serde_json::json!({"model": "x", "messages": []}),
            extra_headers: Some(HashMap::from([
                (
                    "HTTP-Referer".to_string(),
                    "https://example.com".to_string(),
                ),
                ("X-Title".to_string(), "protocol".to_string()),
                ("X-Not-Allowed".to_string(), "leak".to_string()),
            ])),
        }
    }

    #[test]
    fn validates_scheme_and_host() {
        for bad in [
            "",
            "file:///etc/passwd",
            "ftp://example.com",
            "javascript:alert(1)",
        ] {
            let error = LlmClient::validate_target(bad).unwrap_err();
            assert_eq!(error.status, 400);
            assert_eq!(error.code, "INVALID_URL", "应当拒绝 {bad:?}");
        }
        assert!(LlmClient::validate_target("http://127.0.0.1:11434/v1/chat/completions").is_ok());
        assert!(LlmClient::validate_target("https://api.deepseek.com/chat/completions").is_ok());
    }

    #[test]
    fn rejects_non_object_payload() {
        let client = LlmClient::new(5_000, 1024).unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let error = runtime
            .block_on(client.request(LlmRequest {
                target_url: "http://127.0.0.1:1/chat/completions".to_string(),
                api_key: None,
                payload: serde_json::json!([1, 2, 3]),
                extra_headers: None,
            }))
            .unwrap_err();
        assert_eq!(error.code, "INVALID_PAYLOAD");
    }

    #[tokio::test]
    async fn forwards_allowed_headers_and_api_key() {
        let (url, captured) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{\"ok\":true}",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let response = client.request(sample_request(url)).await.unwrap();

        assert_eq!(response.status, 200);
        assert_eq!(response.content_type, "application/json");
        assert_eq!(response.body, "{\"ok\":true}");
        assert_eq!(response.retry_after, None);

        let captured = captured.lock().unwrap().clone().expect("captured request");
        assert!(captured
            .head
            .to_ascii_lowercase()
            .contains("authorization: bearer sk-test-secret"));
        assert!(captured
            .head
            .to_ascii_lowercase()
            .contains("http-referer: https://example.com"));
        assert!(captured
            .head
            .to_ascii_lowercase()
            .contains("x-title: protocol"));
        assert!(!captured.head.to_ascii_lowercase().contains("x-not-allowed"));
        assert!(captured.body.contains("\"model\":\"x\""));
    }

    #[tokio::test]
    async fn passes_through_upstream_status_and_body() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 429 Too Many Requests",
            "Content-Type: application/json; charset=utf-8\r\nRetry-After: 1\r\n",
            "{\"error\":\"rate limited\"}",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let response = client.request(sample_request(url)).await.unwrap();
        assert_eq!(response.status, 429);
        assert_eq!(response.content_type, "application/json; charset=utf-8");
        assert_eq!(response.body, "{\"error\":\"rate limited\"}");
        assert_eq!(response.retry_after.as_deref(), Some("1"));
    }

    #[tokio::test]
    async fn extracts_retry_after_header_and_omits_when_absent() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 429 Too Many Requests",
            "Content-Type: application/json\r\nRetry-After:   7   \r\n",
            "{}",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024).unwrap();
        let response = client.request(sample_request(url)).await.unwrap();
        assert_eq!(response.retry_after.as_deref(), Some("7"));

        let serialized = serde_json::to_value(&LlmResponse {
            status: 200,
            content_type: "application/json".to_string(),
            body: "{}".to_string(),
            retry_after: None,
        })
        .unwrap();
        assert!(serialized.get("retryAfter").is_none());
    }

    #[tokio::test]
    async fn blocks_redirects_to_protect_api_key() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 302 Found",
            "Location: http://evil.example/steal\r\n",
            "",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024).unwrap();
        let error = client.request(sample_request(url)).await.unwrap_err();
        assert_eq!(error.status, 403);
        assert_eq!(error.code, "REDIRECT_BLOCKED");
    }

    #[tokio::test]
    async fn times_out_slow_upstream() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{}",
            2_000,
        )
        .await;
        let client = LlmClient::new(1_000, 1024).unwrap();
        let error = client.request(sample_request(url)).await.unwrap_err();
        assert_eq!(error.status, 504);
        assert_eq!(error.code, "GATEWAY_TIMEOUT");
    }

    #[tokio::test]
    async fn rejects_oversized_response() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "0123456789012345678901234567890123456789",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 16).unwrap();
        let error = client.request(sample_request(url)).await.unwrap_err();
        assert_eq!(error.status, 413);
        assert_eq!(error.code, "RESPONSE_TOO_LARGE");
    }

    #[tokio::test]
    async fn maps_connection_failure_to_502() {
        let client = LlmClient::new(1_000, 1024).unwrap();
        let error = client
            .request(LlmRequest {
                target_url: "http://127.0.0.1:1/chat/completions".to_string(),
                api_key: None,
                payload: serde_json::json!({}),
                extra_headers: None,
            })
            .await
            .unwrap_err();
        assert_eq!(error.status, 502);
        assert_eq!(error.code, "UPSTREAM_FETCH_ERROR");
    }

    #[test]
    fn proxy_settings_validation_accepts_supported_modes_and_schemes() {
        let direct = LlmProxySettings {
            mode: LlmProxyMode::Direct,
            custom_url: Some("  http://127.0.0.1:7890  ".to_string()),
        }
        .normalized_and_validated()
        .unwrap();
        assert_eq!(direct.mode, LlmProxyMode::Direct);
        assert_eq!(direct.custom_url.as_deref(), Some("http://127.0.0.1:7890"));
        assert!(build_http_client(Duration::from_secs(5), &direct).is_ok());

        let system = LlmProxySettings {
            mode: LlmProxyMode::System,
            custom_url: Some("   ".to_string()),
        }
        .normalized_and_validated()
        .unwrap();
        assert_eq!(system.custom_url, None);
        assert!(build_http_client(Duration::from_secs(5), &system).is_ok());

        for url in [
            "http://127.0.0.1:7890",
            "https://proxy.example.com:8443",
            "socks5://127.0.0.1:1080",
            "socks5h://user:pass@127.0.0.1:1080",
        ] {
            let normalized = LlmProxySettings {
                mode: LlmProxyMode::Custom,
                custom_url: Some(format!("  {url}  ")),
            }
            .normalized_and_validated()
            .unwrap();
            assert_eq!(normalized.custom_url.as_deref(), Some(url));
            assert!(
                build_http_client(Duration::from_secs(5), &normalized).is_ok(),
                "应能为 {url} 构建客户端"
            );
        }
    }

    #[test]
    fn proxy_settings_validation_rejects_invalid_inputs() {
        let invalid_custom = [
            None,
            Some("".to_string()),
            Some("   ".to_string()),
            Some("ftp://proxy.example.com:21".to_string()),
            Some("javascript:alert(1)".to_string()),
            Some("http://".to_string()),
            Some("http://exa mple.com:8080".to_string()),
            Some("socks5://127.0.0.1:10\n80".to_string()),
            Some("http://127.0.0.1:78\u{0007}90".to_string()),
        ];
        for custom_url in invalid_custom {
            let result = LlmProxySettings {
                mode: LlmProxyMode::Custom,
                custom_url: custom_url.clone(),
            }
            .normalized_and_validated();
            assert!(result.is_err(), "应拒绝非法自定义代理：{custom_url:?}");
        }

        let draft_with_control = LlmProxySettings {
            mode: LlmProxyMode::System,
            custom_url: Some("http://127.0.0.1:78\u{0000}90".to_string()),
        };
        assert!(draft_with_control.normalized_and_validated().is_err());
    }

    #[test]
    fn proxy_settings_persist_and_fallback_safely() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let settings = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some("socks5h://user:secret@127.0.0.1:1080".to_string()),
        };
        save_proxy_settings(&paths, &settings).unwrap();
        let file = paths.data_dir.join(LLM_PROXY_SETTINGS_FILE_NAME);
        assert!(file.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert_eq!(load_proxy_settings(&paths), settings);

        std::fs::write(&file, "{not valid json").unwrap();
        assert_eq!(load_proxy_settings(&paths), LlmProxySettings::default());
        assert_eq!(
            LlmProxySettings::default().mode,
            LlmProxyMode::System
        );

        std::fs::remove_file(&file).unwrap();
        assert_eq!(load_proxy_settings(&paths), LlmProxySettings::default());
    }

    #[tokio::test]
    async fn update_proxy_settings_is_atomic_on_failure() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let client = LlmClient::with_paths(paths.clone(), Duration::from_secs(5));
        assert_eq!(client.proxy_settings(), LlmProxySettings::default());

        let valid = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some("http://127.0.0.1:7890".to_string()),
        };
        let updated = client.update_proxy_settings(valid.clone()).await.unwrap();
        assert_eq!(updated, valid);
        assert_eq!(client.proxy_settings(), valid);
        assert_eq!(load_proxy_settings(&paths), valid);

        let invalid = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some("ftp://127.0.0.1:21".to_string()),
        };
        assert!(client.update_proxy_settings(invalid).await.is_err());
        assert_eq!(client.proxy_settings(), valid);
        assert_eq!(load_proxy_settings(&paths), valid);
    }

    #[tokio::test]
    async fn loopback_target_bypasses_custom_proxy() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_port = listener.local_addr().unwrap().port();
        drop(listener);

        let (url, _) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{\"ok\":true}",
            0,
        )
        .await;
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let client = LlmClient::with_paths(paths, Duration::from_secs(5));
        client
            .update_proxy_settings(LlmProxySettings {
                mode: LlmProxyMode::Custom,
                custom_url: Some(format!("http://127.0.0.1:{dead_port}")),
            })
            .await
            .unwrap();

        let response = client.request(sample_request(url)).await.unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, "{\"ok\":true}");

        for loopback in [
            "http://localhost:11434/v1",
            "http://127.0.0.1:11434/v1",
            "http://127.0.0.2:11434/v1",
            "http://[::1]:11434/v1",
        ] {
            let parsed = reqwest::Url::parse(loopback).unwrap();
            assert!(is_loopback_url(&parsed), "应识别为本地回环：{loopback}");
        }
        let remote = reqwest::Url::parse("https://api.example.com/v1").unwrap();
        assert!(!is_loopback_url(&remote));
    }

    #[tokio::test]
    async fn update_proxy_settings_cancellation_keeps_disk_and_memory_consistent() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let client = LlmClient::with_paths(paths.clone(), Duration::from_secs(5));

        let first = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some("http://127.0.0.1:7891".to_string()),
        };
        let second = LlmProxySettings {
            mode: LlmProxyMode::Direct,
            custom_url: None,
        };

        let runner = {
            let client = client.clone();
            let first = first.clone();
            tokio::spawn(async move { client.update_proxy_settings(first).await })
        };
        tokio::task::yield_now().await;
        runner.abort();

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if client.proxy_settings() == first && load_proxy_settings(&paths) == first {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("取消等待者后，已提交的落盘与发布任务仍应完成");

        let updated = client.update_proxy_settings(second.clone()).await.unwrap();
        assert_eq!(updated, second);
        assert_eq!(client.proxy_settings(), second);
        assert_eq!(load_proxy_settings(&paths), second);

        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        assert_eq!(client.proxy_settings(), second);
        assert_eq!(load_proxy_settings(&paths), second);
    }

    #[tokio::test]
    async fn custom_proxy_routing_rejects_unicode_host_and_keeps_old_config() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let client = LlmClient::with_paths(paths.clone(), Duration::from_secs(5));
        let initial = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some("socks5h://127.0.0.1:1080".to_string()),
        };
        client.update_proxy_settings(initial.clone()).await.unwrap();

        let rejected = client
            .update_proxy_settings_intent(LlmProxySettingsUpdate {
                mode: LlmProxyMode::Custom,
                custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                    url: "socks5h://代理.example:1080".to_string(),
                }),
            })
            .await;
        assert!(rejected.is_err());
        assert_eq!(client.proxy_settings(), initial);
        assert_eq!(load_proxy_settings(&paths), initial);

        for bad in [
            "socks5://%31%32%37.0.0.1:1080",
            "http://proxy_host.example:8080",
            "http://exa mple.com:8080",
        ] {
            assert!(
                LlmProxySettings {
                    mode: LlmProxyMode::Custom,
                    custom_url: Some(bad.to_string()),
                }
                .normalized_and_validated()
                .is_err(),
                "应拒绝非法代理主机：{bad}"
            );
        }
        assert_eq!(client.proxy_settings(), initial);
    }

    #[tokio::test]
    async fn custom_proxy_routing_fails_non_loopback_target_with_unreachable_proxy() {
        let local_ip = (|| -> Option<std::net::Ipv4Addr> {
            let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
            socket.connect("198.51.100.1:80").ok()?;
            match socket.local_addr().ok()?.ip() {
                IpAddr::V4(ip) if !ip.is_loopback() => Some(ip),
                _ => None,
            }
        })();
        let Some(local_ip) = local_ip else {
            return;
        };
        let bind_addr = format!("{local_ip}:0");
        let (mock_port, _) = spawn_mock_binding(
            &bind_addr,
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{\"ok\":true}",
            0,
        )
        .await;

        let dead = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_port = dead.local_addr().unwrap().port();
        drop(dead);

        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let client = LlmClient::with_paths(paths, Duration::from_secs(2));
        client
            .update_proxy_settings(LlmProxySettings {
                mode: LlmProxyMode::Custom,
                custom_url: Some(format!("http://127.0.0.1:{dead_port}")),
            })
            .await
            .unwrap();

        let error = client
            .request(sample_request(format!(
                "http://{local_ip}:{mock_port}/v1/chat/completions"
            )))
            .await
            .unwrap_err();
        assert_eq!(error.status, 502);
        assert_eq!(error.code, "UPSTREAM_FETCH_ERROR");
    }

    #[test]
    fn loopback_detection_covers_aliases_and_rejects_spoofed_hosts() {
        for allowed in [
            "http://localhost:11434/v1",
            "http://LOCALHOST:11434/v1",
            "http://localhost.:11434/v1",
            "http://127.0.0.1:11434/v1",
            "http://127.0.0.2:11434/v1",
            "http://127.255.255.254:11434/v1",
            "http://[::1]:11434/v1",
            "http://[::ffff:127.0.0.1]:11434/v1",
            "http://[::ffff:127.1.2.3]:11434/v1",
        ] {
            let url = reqwest::Url::parse(allowed).unwrap();
            assert!(is_loopback_url(&url), "应识别为本地回环：{allowed}");
        }

        for denied in [
            "http://localhost.example:11434/v1",
            "http://foo.localhost:11434/v1",
            "http://128.0.0.1:11434/v1",
            "http://[::ffff:192.0.2.1]:11434/v1",
            "http://[2001:db8::1]:11434/v1",
            "https://api.example.com/v1",
        ] {
            let url = reqwest::Url::parse(denied).unwrap();
            assert!(!is_loopback_url(&url), "不应识别为本地回环：{denied}");
        }
    }

    #[tokio::test]
    async fn proxy_settings_credentials_are_redacted_in_debug_view_and_errors() {
        let marker_user = "unique_proxy_user_9f3a";
        let marker_pass = "unique_proxy_pass_7b2c";
        let secret_url = format!("socks5h://{marker_user}:{marker_pass}@127.0.0.1:1080");
        let settings = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some(secret_url.clone()),
        };
        let debug = format!("{settings:?}");
        assert!(!debug.contains(marker_user));
        assert!(!debug.contains(marker_pass));
        assert!(debug.contains("127.0.0.1:1080"));

        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let client = LlmClient::with_paths(paths.clone(), Duration::from_secs(5));
        let view = client
            .update_proxy_settings_intent(LlmProxySettingsUpdate {
                mode: LlmProxyMode::Custom,
                custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                    url: secret_url.clone(),
                }),
            })
            .await
            .unwrap();
        assert_eq!(view.mode, LlmProxyMode::Custom);
        assert_eq!(
            view.custom_url.as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );
        assert!(view.has_custom_credentials);
        let view_json = serde_json::to_string(&view).unwrap();
        assert!(!view_json.contains(marker_user));
        assert!(!view_json.contains(marker_pass));

        let got = client.proxy_settings_view();
        assert_eq!(got, view);
        let got_json = serde_json::to_string(&got).unwrap();
        assert!(!got_json.contains(marker_user));
        assert!(!got_json.contains(marker_pass));

        for debug in [
            format!("{:?}", client),
            format!("{:?}", client.proxy_settings()),
        ] {
            assert!(!debug.contains(marker_user));
            assert!(!debug.contains(marker_pass));
        }

        let pseudo_url = format!("{marker_user}:{marker_pass}@127.0.0.1:1080");
        let direct_error = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some(pseudo_url.clone()),
        }
        .normalized_and_validated()
        .unwrap_err();
        assert!(!direct_error.contains(marker_user));
        assert!(!direct_error.contains(marker_pass));
        let intent_error = client
            .update_proxy_settings_intent(LlmProxySettingsUpdate {
                mode: LlmProxyMode::Custom,
                custom_url_action: Some(LlmProxyCustomUrlAction::Set { url: pseudo_url }),
            })
            .await
            .unwrap_err();
        assert!(!intent_error.contains(marker_user));
        assert!(!intent_error.contains(marker_pass));
        assert_eq!(client.proxy_settings().mode, LlmProxyMode::Custom);

        let invalid_draft = format!("http://127.0.0.1:7890\n{marker_user}:{marker_pass}@bad");
        let switched = client
            .update_proxy_settings_intent(LlmProxySettingsUpdate {
                mode: LlmProxyMode::Direct,
                custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                    url: invalid_draft,
                }),
            })
            .await
            .unwrap();
        assert_eq!(switched.mode, LlmProxyMode::Direct);
        assert_eq!(
            switched.custom_url.as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );
        assert!(switched.has_custom_credentials);

        let loaded = load_proxy_settings(&paths);
        assert_eq!(loaded.mode, LlmProxyMode::Direct);
        assert_eq!(loaded.custom_url, Some(secret_url));
        let raw = std::fs::read_to_string(
            paths.data_dir.join(LLM_PROXY_SETTINGS_FILE_NAME),
        )
        .unwrap();
        assert!(!raw.contains("7890\\n"));
        assert!(!raw.contains("7890\n"));
    }

    #[tokio::test]
    async fn custom_proxy_routing_rejects_unsafe_uri_chars_and_keeps_old_config() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let client = LlmClient::with_paths(paths.clone(), Duration::from_secs(5));
        let initial = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some("http://proxyuser:proxypass@127.0.0.1:7890".to_string()),
        };
        client.update_proxy_settings(initial.clone()).await.unwrap();

        for bad in [
            "http://bad_host.test\\dummy:pass@127.0.0.1:1080",
            "socks5://demo:pa\"ss@127.0.0.1:1080",
            "http:///dummy_user:dummy_pass@127.0.0.1:1080",
            "http://%65xample.test:8080",
            "https://example.test/.",
        ] {
            assert!(validate_and_normalize_proxy_url(bad).is_err(), "应拒绝：{bad}");
            assert_eq!(redact_proxy_url_for_display(bad), "<redacted>");
            let result = client
                .update_proxy_settings_intent(LlmProxySettingsUpdate {
                    mode: LlmProxyMode::Custom,
                    custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                        url: bad.to_string(),
                    }),
                })
                .await;
            assert!(result.is_err(), "应拒绝非法代理 URL：{bad}");
            assert_eq!(client.proxy_settings(), initial);
            assert_eq!(load_proxy_settings(&paths), initial);
        }

        let encoded_cred_url = "http://user%40name:p%3Ass@example.test:8080";
        assert_eq!(
            validate_and_normalize_proxy_url(encoded_cred_url).unwrap(),
            encoded_cred_url
        );
        assert_eq!(
            redact_proxy_url_for_display(encoded_cred_url),
            "http://example.test:8080"
        );
        let accepted = client
            .update_proxy_settings_intent(LlmProxySettingsUpdate {
                mode: LlmProxyMode::Custom,
                custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                    url: encoded_cred_url.to_string(),
                }),
            })
            .await
            .unwrap();
        assert_eq!(accepted.mode, LlmProxyMode::Custom);
        assert_eq!(
            accepted.custom_url.as_deref(),
            Some("http://example.test:8080")
        );
        assert!(accepted.has_custom_credentials);
    }

    #[tokio::test]
    async fn proxy_settings_credentials_malformed_draft_keeps_valid_draft_redacted() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        let client = LlmClient::with_paths(paths.clone(), Duration::from_secs(5));

        let secret_user = "saved_user_marker_4c1d";
        let secret_pass = "saved_pass_marker_8e2f";
        let secret_url = format!("socks5h://{secret_user}:{secret_pass}@127.0.0.1:1080");
        let saved = client
            .update_proxy_settings_intent(LlmProxySettingsUpdate {
                mode: LlmProxyMode::Custom,
                custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                    url: secret_url.clone(),
                }),
            })
            .await
            .unwrap();
        assert_eq!(
            saved.custom_url.as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );
        assert!(saved.has_custom_credentials);

        let dummy_user = "dummy_user_marker_5a6b";
        let dummy_pass = "dummy_pass_marker_7c8d";
        let malformed = format!("http:///{dummy_user}:{dummy_pass}@127.0.0.1:1080");
        assert_eq!(redact_proxy_url_for_display(&malformed), "<redacted>");
        let update = LlmProxySettingsUpdate {
            mode: LlmProxyMode::Direct,
            custom_url_action: Some(LlmProxyCustomUrlAction::Set { url: malformed }),
        };
        let update_debug = format!("{update:?}");
        assert!(!update_debug.contains(dummy_user));
        assert!(!update_debug.contains(dummy_pass));
        assert!(update_debug.contains("<redacted>"));

        let switched = client.update_proxy_settings_intent(update).await.unwrap();
        assert_eq!(switched.mode, LlmProxyMode::Direct);
        assert_eq!(
            switched.custom_url.as_deref(),
            Some("socks5h://127.0.0.1:1080")
        );
        assert!(switched.has_custom_credentials);

        let response_debug = format!("{switched:?}");
        let got = client.proxy_settings_view();
        assert_eq!(got, switched);
        let got_json = serde_json::to_string(&got).unwrap();
        for text in [response_debug.as_str(), got_json.as_str()] {
            assert!(!text.contains(secret_user));
            assert!(!text.contains(secret_pass));
            assert!(!text.contains(dummy_user));
            assert!(!text.contains(dummy_pass));
        }

        let loaded = load_proxy_settings(&paths);
        assert_eq!(loaded.mode, LlmProxyMode::Direct);
        assert_eq!(loaded.custom_url, Some(secret_url.clone()));
        let raw = std::fs::read_to_string(
            paths.data_dir.join(LLM_PROXY_SETTINGS_FILE_NAME),
        )
        .unwrap();
        assert!(!raw.contains(dummy_user));
        assert!(!raw.contains(dummy_pass));

        let valid_draft_settings = LlmProxySettings {
            mode: LlmProxyMode::Custom,
            custom_url: Some(secret_url.clone()),
        };
        for bad in ["http://%65xample.test:8080", "https://example.test/."] {
            client
                .update_proxy_settings(valid_draft_settings.clone())
                .await
                .unwrap();
            assert!(validate_and_normalize_proxy_url(bad).is_err());
            assert_eq!(redact_proxy_url_for_display(bad), "<redacted>");

            let rejected_custom = client
                .update_proxy_settings_intent(LlmProxySettingsUpdate {
                    mode: LlmProxyMode::Custom,
                    custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                        url: bad.to_string(),
                    }),
                })
                .await;
            assert!(rejected_custom.is_err());
            assert_eq!(client.proxy_settings(), valid_draft_settings);
            assert_eq!(load_proxy_settings(&paths), valid_draft_settings);

            for fallback_mode in [LlmProxyMode::Direct, LlmProxyMode::System] {
                let switched_mode = client
                    .update_proxy_settings_intent(LlmProxySettingsUpdate {
                        mode: fallback_mode,
                        custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                            url: bad.to_string(),
                        }),
                    })
                    .await
                    .unwrap();
                assert_eq!(switched_mode.mode, fallback_mode);
                assert_eq!(
                    switched_mode.custom_url.as_deref(),
                    Some("socks5h://127.0.0.1:1080")
                );
                assert!(switched_mode.has_custom_credentials);
                let persisted = load_proxy_settings(&paths);
                assert_eq!(persisted.mode, fallback_mode);
                assert_eq!(persisted.custom_url.as_deref(), Some(secret_url.as_str()));
            }
        }

        let encoded_cred_url = "http://user%40name:p%3Ass@example.test:8080";
        assert_eq!(
            validate_and_normalize_proxy_url(encoded_cred_url).unwrap(),
            encoded_cred_url
        );
        assert_eq!(
            redact_proxy_url_for_display(encoded_cred_url),
            "http://example.test:8080"
        );
        let encoded_view = client
            .update_proxy_settings_intent(LlmProxySettingsUpdate {
                mode: LlmProxyMode::Custom,
                custom_url_action: Some(LlmProxyCustomUrlAction::Set {
                    url: encoded_cred_url.to_string(),
                }),
            })
            .await
            .unwrap();
        assert_eq!(encoded_view.mode, LlmProxyMode::Custom);
        assert_eq!(
            encoded_view.custom_url.as_deref(),
            Some("http://example.test:8080")
        );
        assert!(encoded_view.has_custom_credentials);
        let encoded_debug = format!("{encoded_view:?}");
        let encoded_json = serde_json::to_string(&encoded_view).unwrap();
        for text in [encoded_debug.as_str(), encoded_json.as_str()] {
            assert!(!text.contains("user%40name"));
            assert!(!text.contains("p%3Ass"));
        }
    }

    #[tokio::test]
    async fn send_request_with_cancel_aborts_in_flight_request() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{}",
            2_000,
        )
        .await;
        let client = LlmClient::new(5_000, 1024).unwrap();
        let (tx, rx) = oneshot::channel();
        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            let _ = tx.send(());
        });

        let result = tokio::time::timeout(
            Duration::from_millis(1_000),
            client.send_request_with_cancel(sample_request(url), rx),
        )
        .await
        .expect("取消应立即结束在途请求")
        .unwrap_err();
        cancel_task.await.unwrap();
        assert_eq!(result.status, 499);
        assert_eq!(result.code, "ABORTED");
    }

    #[tokio::test]
    async fn send_request_with_cancel_ignores_dropped_sender() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{\"ok\":true}",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024).unwrap();
        let (tx, rx) = oneshot::channel::<()>();
        drop(tx);

        let response = client
            .send_request_with_cancel(sample_request(url), rx)
            .await
            .unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, "{\"ok\":true}");
    }

    fn new_cancels() -> LlmCancelMap {
        Arc::new(Mutex::new(LlmCancelRegistry::new()))
    }

    #[test]
    fn cancel_before_register_returns_already_cancelled_once() {
        let cancels = new_cancels();
        let now = Instant::now();
        {
            let mut registry = cancels.lock().unwrap();
            assert!(registry.cancel("req-early", now));
            assert_eq!(registry.early_cancel_len(), 1);
        }

        let outcome = register_cancel(&cancels, "req-early".to_string(), now);
        assert!(matches!(outcome, RegisterOutcome::AlreadyCancelled));
        assert_eq!(cancels.lock().unwrap().active_len(), 0);

        // 取消标记已被消费，同 ID 再次注册不会永久卡死。
        let outcome = register_cancel(&cancels, "req-early".to_string(), now);
        match outcome {
            RegisterOutcome::Registered(guard, _rx) => drop(guard),
            other => panic!(
                "expected Registered, got {}",
                match other {
                    RegisterOutcome::AlreadyCancelled => "AlreadyCancelled",
                    RegisterOutcome::Duplicate => "Duplicate",
                    RegisterOutcome::Registered(..) => unreachable!(),
                }
            ),
        }
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
    }

    #[test]
    fn duplicate_in_flight_request_is_rejected_and_old_guard_keeps_new_entry() {
        let cancels = new_cancels();
        let now = Instant::now();
        let (old_guard, mut old_rx) = match register_cancel(&cancels, "req-dup".to_string(), now) {
            RegisterOutcome::Registered(guard, rx) => (guard, rx),
            _ => panic!("expected first register to succeed"),
        };

        let duplicate = register_cancel(&cancels, "req-dup".to_string(), now);
        assert!(matches!(duplicate, RegisterOutcome::Duplicate));
        assert_eq!(cancels.lock().unwrap().active_len(), 1);

        // 取消后条目仍保留到 guard drop：取消幂等，guard 释放前同 ID 仍返回 Duplicate。
        {
            let mut registry = cancels.lock().unwrap();
            assert!(registry.cancel("req-dup", now));
            assert_eq!(registry.active_len(), 1);
            assert!(registry.cancel("req-dup", now));
            assert_eq!(registry.active_len(), 1);
        }
        assert_eq!(old_rx.try_recv(), Ok(()));
        let duplicate = register_cancel(&cancels, "req-dup".to_string(), now);
        assert!(matches!(duplicate, RegisterOutcome::Duplicate));
        assert_eq!(cancels.lock().unwrap().active_len(), 1);

        // guard 释放后才允许同 ID 重新登记。
        drop(old_guard);
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
        let (new_guard, mut new_rx) = match register_cancel(&cancels, "req-dup".to_string(), now) {
            RegisterOutcome::Registered(guard, rx) => (guard, rx),
            _ => panic!("expected re-register to succeed"),
        };
        assert_eq!(cancels.lock().unwrap().active_len(), 1);

        assert!(cancels.lock().unwrap().cancel("req-dup", now));
        assert_eq!(new_rx.try_recv(), Ok(()));
        drop(new_guard);
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
    }

    #[test]
    fn register_then_cancel_sends_signal() {
        let cancels = new_cancels();
        let now = Instant::now();
        let (guard, mut rx) = match register_cancel(&cancels, "req-normal".to_string(), now) {
            RegisterOutcome::Registered(guard, rx) => (guard, rx),
            _ => panic!("expected register to succeed"),
        };
        {
            let mut registry = cancels.lock().unwrap();
            assert!(registry.cancel("req-normal", now));
            assert_eq!(registry.active_len(), 1);
        }
        assert_eq!(rx.try_recv(), Ok(()));
        drop(guard);
        assert_eq!(cancels.lock().unwrap().active_len(), 0);
    }

    #[test]
    fn early_cancels_expire_and_evict_oldest_above_capacity() {
        let mut registry = LlmCancelRegistry::new();
        let start = Instant::now();
        for index in 0..(EARLY_CANCEL_MAX + 10) {
            registry.cancel(
                &format!("req-{index}"),
                start + Duration::from_millis(index as u64),
            );
        }
        assert_eq!(registry.early_cancel_len(), EARLY_CANCEL_MAX);
        // 最早的 10 个条目已被淘汰。
        assert!(!registry.early_cancels.contains_key("req-0"));
        assert!(registry.early_cancels.contains_key("req-10"));

        // TTL 30s 后全部过期并清理。
        let later = start + Duration::from_secs(1) + EARLY_CANCEL_TTL;
        registry.cancel("req-fresh", later);
        assert_eq!(registry.early_cancel_len(), 1);
    }

    #[tokio::test]
    async fn accept_header_negotiates_sse_only_for_boolean_stream_true() {
        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();

        let (url, captured) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{}",
            0,
        )
        .await;
        let mut streaming = sample_request(url);
        streaming.payload = serde_json::json!({
            "model": "x",
            "messages": [],
            "stream": true
        });
        client.request(streaming).await.unwrap();
        let head = captured
            .lock()
            .unwrap()
            .clone()
            .expect("captured request")
            .head
            .to_ascii_lowercase();
        assert!(
            head.contains("accept: text/event-stream, application/json"),
            "stream=true 应协商 SSE：{head}"
        );

        for payload in [
            serde_json::json!({"model": "x", "messages": [], "stream": false}),
            serde_json::json!({"model": "x", "messages": [], "stream": "true"}),
            serde_json::json!({"model": "x", "messages": [], "stream": 1}),
            serde_json::json!({"model": "x", "messages": []}),
        ] {
            let (url, captured) = spawn_mock(
                "HTTP/1.1 200 OK",
                "Content-Type: application/json\r\n",
                "{}",
                0,
            )
            .await;
            let mut request = sample_request(url);
            request.payload = payload;
            client.request(request).await.unwrap();
            let head = captured
                .lock()
                .unwrap()
                .clone()
                .expect("captured request")
                .head
                .to_ascii_lowercase();
            assert!(
                head.contains("accept: application/json"),
                "非 boolean true 应保持 JSON Accept：{head}"
            );
            assert!(
                !head.contains("text/event-stream"),
                "非 boolean true 不应声明 SSE Accept：{head}"
            );
        }
    }

    #[tokio::test]
    async fn reads_chunked_sse_response_body() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let chunks = [
            "data: {\"choices\":[{\"delta\":{\"content\":\"你",
            "好\"}}]}\n\n",
        ];
        let server = tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let _ = read_captured_request(&mut socket).await;
            let mut wire = String::from(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            );
            for chunk in chunks {
                wire.push_str(&format!("{:x}\r\n{chunk}\r\n", chunk.len()));
            }
            wire.push_str("0\r\n\r\n");
            let _ = socket.write_all(wire.as_bytes()).await;
            let _ = socket.shutdown().await;
        });

        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let mut request = sample_request(format!("http://127.0.0.1:{port}/chat/completions"));
        request.payload = serde_json::json!({
            "model": "x",
            "messages": [],
            "stream": true
        });
        let response = client.request(request).await.unwrap();
        server.await.unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.content_type, "text/event-stream");
        assert_eq!(response.body, chunks.concat());
    }

    #[tokio::test]
    async fn returns_on_framed_done_without_chunked_terminator() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let _ = read_captured_request(&mut socket).await;
            let text_chunk = "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n";
            let usage_chunk = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":4,\"total_tokens\":7}}\n\n";
            let done_chunk = "data: [DONE]\n\n";
            let mut wire = String::from(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            );
            for chunk in [text_chunk, usage_chunk, done_chunk] {
                wire.push_str(&format!("{:x}\r\n{chunk}\r\n", chunk.len()));
            }
            let _ = socket.write_all(wire.as_bytes()).await;
            // 保持响应体打开，不发送零长度结束块。
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let mut request = sample_request(format!("http://127.0.0.1:{port}/chat/completions"));
        request.payload = serde_json::json!({
            "model": "x",
            "messages": [],
            "stream": true
        });
        let response = tokio::time::timeout(Duration::from_millis(1_000), client.request(request))
            .await
            .expect("收到完整 [DONE] 帧后应立即返回，无需等待响应体关闭")
            .unwrap();
        server.abort();
        assert_eq!(response.status, 200);
        assert_eq!(response.content_type, "text/event-stream");
        assert!(response.body.contains("你好"));
        assert!(response.body.contains("\"total_tokens\":7"));
        assert!(response.body.ends_with("data: [DONE]\n\n"));
    }

    #[tokio::test]
    async fn detects_done_split_across_chunks_with_bom_and_crlf() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let full = "\u{feff}event: message\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\r\n\r\ndata: [DONE]\r\n\r\n";
        let bytes = full.as_bytes().to_vec();
        let server = tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let _ = read_captured_request(&mut socket).await;
            let mut wire = Vec::from(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n" as &[u8],
            );
            // 故意用不规则小片切分，覆盖 BOM、UTF-8 多字节与 \r\n 被拆到不同 chunk。
            let sizes = [1usize, 2, 3, 5, 4];
            let mut offset = 0usize;
            let mut index = 0usize;
            while offset < bytes.len() {
                let end = (offset + sizes[index % sizes.len()]).min(bytes.len());
                let part = &bytes[offset..end];
                wire.extend_from_slice(format!("{:x}\r\n", part.len()).as_bytes());
                wire.extend_from_slice(part);
                wire.extend_from_slice(b"\r\n");
                offset = end;
                index += 1;
            }
            let _ = socket.write_all(&wire).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let mut request = sample_request(format!("http://127.0.0.1:{port}/chat/completions"));
        request.payload = serde_json::json!({
            "model": "x",
            "messages": [],
            "stream": true
        });
        let response = tokio::time::timeout(Duration::from_millis(1_000), client.request(request))
            .await
            .expect("跨 chunk 拆分的 [DONE] 帧也应立即完成请求")
            .unwrap();
        server.abort();
        assert_eq!(response.body, full);

        // 确定性检测器反例：终态空行 CRLF 在 `\r` 后切块、独立 CR 在 `\r` 后切块与事件名规范化。
        let terminal = "data: [DONE]\r\n\r\n";
        let trailing = "data: {not-json}\r\n\r\n";
        let combined = format!("{terminal}{trailing}");
        let mut detector = SseTerminalDetector::new();
        assert_eq!(detector.feed(combined.as_bytes()), Some(terminal.len()));

        let split_at_cr = "data: [DONE]\r\n\r";
        let after_cr = format!("\n{trailing}");
        let mut detector = SseTerminalDetector::new();
        assert_eq!(detector.feed(split_at_cr.as_bytes()), None);
        assert_eq!(detector.feed(b""), None);
        assert_eq!(detector.feed(after_cr.as_bytes()), Some(1));

        let cr_only_first = "data: [DONE]\r\r";
        let cr_only_second = "data: {not-json}\r\r";
        let mut detector = SseTerminalDetector::new();
        assert_eq!(detector.feed(cr_only_first.as_bytes()), None);
        assert_eq!(detector.feed(cr_only_second.as_bytes()), Some(0));

        for frame in [
            "event: error \ndata: {\"status\":403}\n\n",
            "event: response.failed \n\n",
            "event: response.failed \ndata: [DONE]\n\n",
            "event: response.failed\ndata: {\"type\":\"message\",\"message\":\"boom\"}\n\n",
            "event: response.completed\ndata: {\"type\":\"message\",\"response\":{\"output_text\":\"ok\"}}\n\n",
        ] {
            let with_trailing = format!("{frame}data: {{not-json}}\n\n");
            let mut detector = SseTerminalDetector::new();
            assert_eq!(
                detector.feed(with_trailing.as_bytes()),
                Some(frame.len()),
                "应当在完整终态帧边界精确停止：{frame:?}"
            );
        }
        let mut detector = SseTerminalDetector::new();
        assert_eq!(
            detector.feed(b"event: error\nevent: \ndata: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"),
            None
        );

        // 集成反例：HTTP 200 长连接不关闭，整块喂入与在终态最后一个 `\r` 后切块
        // 均应精确返回 `data: [DONE]\r\n\r\n`，不丢 `\n` 也不吞入尾部垃圾。
        for split_after_cr in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let _ = read_captured_request(&mut socket).await;
                let mut wire = String::from(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                );
                if split_after_cr {
                    for part in ["data: [DONE]\r\n\r", "\ndata: {not-json}\r\n\r\n"] {
                        wire.push_str(&format!("{:x}\r\n{part}\r\n", part.len()));
                    }
                } else {
                    let payload = "data: [DONE]\r\n\r\ndata: {not-json}\r\n\r\n";
                    wire.push_str(&format!("{:x}\r\n{payload}\r\n", payload.len()));
                }
                let _ = socket.write_all(wire.as_bytes()).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            });

            let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
            let mut request = sample_request(format!("http://127.0.0.1:{port}/chat/completions"));
            request.payload = serde_json::json!({
                "model": "x",
                "messages": [],
                "stream": true
            });
            let response =
                tokio::time::timeout(Duration::from_millis(1_000), client.request(request))
                    .await
                    .unwrap_or_else(|_| {
                        panic!("CRLF 终态空行在 \\r 后切块也应立即完成（split_after_cr={split_after_cr}）")
                    })
                    .unwrap();
            server.abort();
            assert_eq!(response.body, "data: [DONE]\r\n\r\n");
        }
    }

    #[tokio::test]
    async fn waits_for_usage_after_finish_reason_before_done() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let _ = read_captured_request(&mut socket).await;
            let finish_chunk = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\n";
            let usage_chunk = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\n";
            let done_chunk = "data: [DONE]\n\n";
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{finish_chunk}\r\n",
                finish_chunk.len()
            );
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            // finish_reason 之后仍可能有 usage 帧，不能提前终止读取。
            tokio::time::sleep(Duration::from_millis(200)).await;
            let tail = format!(
                "{:x}\r\n{usage_chunk}\r\n{:x}\r\n{done_chunk}\r\n",
                usage_chunk.len(),
                done_chunk.len()
            );
            let _ = socket.write_all(tail.as_bytes()).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let mut request = sample_request(format!("http://127.0.0.1:{port}/chat/completions"));
        request.payload = serde_json::json!({
            "model": "x",
            "messages": [],
            "stream": true
        });
        let started = Instant::now();
        let response = tokio::time::timeout(Duration::from_millis(1_500), client.request(request))
            .await
            .expect("应在后续 usage 与 [DONE] 到达后返回")
            .unwrap();
        let elapsed = started.elapsed();
        server.abort();
        assert!(
            elapsed >= Duration::from_millis(150),
            "不应在 finish_reason 处提前返回，实际耗时 {elapsed:?}"
        );
        assert!(response.body.contains("finish_reason"));
        assert!(response.body.contains("\"total_tokens\":3"));
        assert!(response.body.ends_with("data: [DONE]\n\n"));
    }

    #[tokio::test]
    async fn returns_on_responses_api_terminal_event_without_chunked_terminator() {
        let delta_chunk =
            "event: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\r\n\r\n";
        let completed_chunk = "event: response.completed\r\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":2}}}\r\n\r\n";

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let _ = read_captured_request(&mut socket).await;
            let mut wire = String::from(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            );
            for chunk in [delta_chunk, completed_chunk] {
                wire.push_str(&format!("{:x}\r\n{chunk}\r\n", chunk.len()));
            }
            let _ = socket.write_all(wire.as_bytes()).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let mut request = sample_request(format!("http://127.0.0.1:{port}/responses"));
        request.payload = serde_json::json!({
            "model": "x",
            "input": "hi",
            "stream": true
        });
        let response = tokio::time::timeout(Duration::from_millis(1_000), client.request(request))
            .await
            .expect("收到完整 response.completed 帧后应立即返回")
            .unwrap();
        server.abort();
        assert!(response.body.contains("\"delta\":\"ok\""));
        assert!(response.body.contains("response.completed"));

        let terminal = "data: {\"type\":\"response.completed\",\"response\":{\"output_text\":\"ok\",\"usage\":{\"total_tokens\":3}}}\n\n";
        let trailing = "data: {not-json}\n\n";
        for split_chunks in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let _ = read_captured_request(&mut socket).await;
                let mut wire = String::from(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                );
                if split_chunks {
                    for frame in [terminal, trailing] {
                        wire.push_str(&format!("{:x}\r\n{frame}\r\n", frame.len()));
                    }
                } else {
                    let combined = format!("{terminal}{trailing}");
                    wire.push_str(&format!("{:x}\r\n{combined}\r\n", combined.len()));
                }
                let _ = socket.write_all(wire.as_bytes()).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            });

            let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
            let mut request = sample_request(format!("http://127.0.0.1:{port}/responses"));
            request.payload = serde_json::json!({
                "model": "x",
                "input": "hi",
                "stream": true
            });
            let response =
                tokio::time::timeout(Duration::from_millis(1_000), client.request(request))
                    .await
                    .unwrap_or_else(|_| {
                        panic!("终态帧后紧跟尾部垃圾时也应立即返回（split_chunks={split_chunks}）")
                    })
                    .unwrap();
            server.abort();
            assert_eq!(response.body, terminal);
            let (text, usage) =
                crate::ai_jobs::protocol::extract_llm_text_and_usage_from_response(
                    &response.body,
                    Some(response.content_type.as_str()),
                    false,
                )
                .unwrap();
            assert_eq!(text, "ok");
            assert_eq!(usage.total_tokens, 3);
        }
    }

    #[tokio::test]
    async fn send_request_with_cancel_aborts_mid_stream_response_body() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (started_tx, started_rx) = oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let _ = read_captured_request(&mut socket).await;
            let first_chunk = "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n";
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{first_chunk}\r\n",
                first_chunk.len()
            );
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            let _ = started_tx.send(());
            tokio::time::sleep(Duration::from_secs(3)).await;
        });

        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let (tx, rx) = oneshot::channel();
        let cancel_task = tokio::spawn(async move {
            if started_rx.await.is_ok() {
                tokio::time::sleep(Duration::from_millis(20)).await;
                let _ = tx.send(());
            }
        });
        let mut request = sample_request(format!("http://127.0.0.1:{port}/chat/completions"));
        request.payload = serde_json::json!({
            "model": "x",
            "messages": [],
            "stream": true
        });
        let result = tokio::time::timeout(
            Duration::from_millis(1_000),
            client.send_request_with_cancel(request, rx),
        )
        .await
        .expect("SSE 读取阶段取消应立即返回")
        .unwrap_err();
        cancel_task.await.unwrap();
        server.abort();
        assert_eq!(result.status, 499);
        assert_eq!(result.code, "ABORTED");
    }
}
