//! 权威 LLM 凭据 Vault 与非敏感用户预设同步存储。
//!
//! 设计约束：
//! - 凭据文件 `<data_dir>/llm-profiles-vault.json` 采用与 MCP Token 相同的强化原子 I/O
//!   （Unix `0o600`、`O_NOFOLLOW`、`create_new` 临时文件 + `sync_all` + `rename` + 目录 fsync）；
//! - 任何 `Debug` 输出绝不包含明文 `apiKey`；
//! - 损坏 / 未知 schemaVersion / 符号链接一律进入失败关闭状态，绝不在加载时覆盖原文件；
//! - 对 MCP 只暴露脱敏视图（不含 `apiKey` 与 `apiUrl`），真实执行配置只能由 Rust 内部解析。

use std::fmt;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
#[cfg(test)]
use std::sync::Arc;

#[cfg(unix)]
use std::ffi::CString;
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::path::Component;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::paths::AppPaths;
use crate::presets::{
    builtin_ass_style_preset_display_name, builtin_ass_style_presets,
    builtin_translation_prompt_presets, AssStylePreset, TranslationPromptPreset,
    BUILTIN_ASS_STYLE_PRESET_ORDER,
};

/// 当前 Vault 持久化数据结构版本。
pub const VAULT_SCHEMA_VERSION: u32 = 1;
/// 权威 LLM 凭据 Vault 文件名（位于 `data_dir` 下）。
pub const VAULT_FILE_NAME: &str = "llm-profiles-vault.json";
/// 非敏感预设同步文件名（位于 `data_dir` 下）。
pub const APP_PRESETS_SYNC_FILE_NAME: &str = "app-presets-sync.json";

const REDACTED_API_KEY: &str = "[REDACTED]";
const DEFAULT_TEMPERATURE: f64 = 0.3;

/// Vault 错误。错误消息绝不包含任何明文 API Key。
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum VaultError {
    #[error("读取或写入 Vault 失败：{0}")]
    Io(String),
    #[error("Vault 序列化失败：{0}")]
    Serialization(String),
    #[error("Vault 文件已损坏或不可信，已失败关闭：{0}")]
    Corrupt(String),
    #[error("Vault 尚未完成迁移，无法提供 AI 配置")]
    NotMigrated,
    #[error("Vault revision 冲突：当前为 {current}")]
    RevisionConflict { current: u64 },
    #[error("找不到指定的模型方案：{0}")]
    ProfileNotFound(String),
    #[error("模型方案缺少必填 API Key（profile={profile_id}, provider={provider_id}）")]
    MissingApiKey {
        profile_id: String,
        provider_id: String,
    },
    #[error("无效的 Vault 请求：{0}")]
    InvalidInput(String),
    #[error("{0}")]
    DurabilityUnconfirmed(String),
}

/// 构造时从磁盘加载得到的健康状态。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VaultLoadHealth {
    /// 文件不存在（尚未迁移）。
    Missing,
    /// 已成功加载合法状态。
    Ready,
    /// 文件存在但损坏 / 未知 schemaVersion / 符号链接；必须显式恢复前保持失败关闭。
    Corrupt(String),
}

impl VaultLoadHealth {
    pub fn is_corrupt(&self) -> bool {
        matches!(self, Self::Corrupt(_))
    }
}

/// 与前端 `LlmConfig` 对齐的模型配置（持久化形态，含明文 `apiKey`）。
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VaultLlmConfig {
    pub provider_id: String,
    pub api_url: String,
    pub api_key: String,
    pub model: String,
    pub temperature: f64,
    pub max_tokens: u32,
    pub send_system_prompt: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_latency_mode: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_keep_alive: Option<bool>,
}

impl Default for VaultLlmConfig {
    fn default() -> Self {
        Self {
            provider_id: "deepseek".to_string(),
            api_url: "https://api.deepseek.com/v1/chat/completions".to_string(),
            api_key: String::new(),
            model: "deepseek-chat".to_string(),
            temperature: DEFAULT_TEMPERATURE,
            max_tokens: 0,
            send_system_prompt: true,
            low_latency_mode: None,
            stream_keep_alive: None,
        }
    }
}

impl fmt::Debug for VaultLlmConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut secrets = Vec::new();
        collect_api_secrets(&self.api_key, &self.api_url, &mut secrets);
        let model = scrub_secret_text(&self.model, &secrets);
        f.debug_struct("VaultLlmConfig")
            .field("provider_id", &self.provider_id)
            .field("api_url", &REDACTED_API_KEY)
            .field("api_key", &REDACTED_API_KEY)
            .field("model", &model)
            .field("temperature", &self.temperature)
            .field("max_tokens", &self.max_tokens)
            .field("send_system_prompt", &self.send_system_prompt)
            .field("low_latency_mode", &self.low_latency_mode)
            .field("stream_keep_alive", &self.stream_keep_alive)
            .finish()
    }
}

/// 翻译页模型方案（与前端 `LlmProfile` 对齐）。
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultLlmProfile {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub config: VaultLlmConfig,
}

impl fmt::Debug for VaultLlmProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut secrets = Vec::new();
        collect_config_secrets(&self.config, &mut secrets);
        let name = scrub_secret_text(&self.name, &secrets);
        let model = scrub_secret_text(&self.config.model, &secrets);
        let mut config = self.config.clone();
        config.model = model;
        f.debug_struct("VaultLlmProfile")
            .field("id", &self.id)
            .field("name", &name)
            .field("config", &config)
            .finish()
    }
}

/// 权威 Vault 持久化状态（schema v1）。
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultState {
    pub schema_version: u32,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub migrated: bool,
    #[serde(default)]
    pub active_translation_profile_id: String,
    #[serde(default)]
    pub translation_profiles: Vec<VaultLlmProfile>,
    #[serde(default)]
    pub cleaner_config: VaultLlmConfig,
}

impl Default for VaultState {
    fn default() -> Self {
        Self {
            schema_version: VAULT_SCHEMA_VERSION,
            revision: 0,
            migrated: false,
            active_translation_profile_id: String::new(),
            translation_profiles: Vec::new(),
            cleaner_config: VaultLlmConfig::default(),
        }
    }
}

impl fmt::Debug for VaultState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let secrets = collect_vault_secrets(self);
        let mut redacted = self.clone();
        for profile in &mut redacted.translation_profiles {
            profile.name = scrub_secret_text(&profile.name, &secrets);
            profile.config.model = scrub_secret_text(&profile.config.model, &secrets);
        }
        redacted.cleaner_config.model =
            scrub_secret_text(&redacted.cleaner_config.model, &secrets);
        f.debug_struct("VaultState")
            .field("schema_version", &redacted.schema_version)
            .field("revision", &redacted.revision)
            .field("migrated", &redacted.migrated)
            .field(
                "active_translation_profile_id",
                &redacted.active_translation_profile_id,
            )
            .field("translation_profiles", &redacted.translation_profiles)
            .field("cleaner_config", &redacted.cleaner_config)
            .finish()
    }
}

/// 前端首次迁移到权威 Vault 时提交的载荷。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultMigrationPayload {
    #[serde(default, alias = "activeProfileId")]
    pub active_translation_profile_id: String,
    #[serde(default, alias = "profiles")]
    pub translation_profiles: Vec<VaultLlmProfile>,
    #[serde(default)]
    pub cleaner_config: VaultLlmConfig,
}

/// 配置所属作用域。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VaultScope {
    Translation,
    Cleaner,
}

/// MCP 可见的脱敏方案条目：严格不包含 `apiKey` 与 `apiUrl`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedProfileItem {
    pub id: String,
    pub name: String,
    pub scope: String,
    pub provider_id: String,
    pub model: String,
    pub has_api_key: bool,
    pub is_active: bool,
}

/// 清理页 AI 审阅配置的脱敏条目，字段形状与翻译方案一致。
pub type SanitizedCleanerItem = SanitizedProfileItem;

/// MCP 可见的脱敏方案总览。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedLlmProfilesView {
    pub ready: bool,
    pub revision: u64,
    pub active_translation_profile_id: String,
    pub profiles: Vec<SanitizedProfileItem>,
    pub cleaner: SanitizedCleanerItem,
}

/// Rust 内部 AI 执行器解析出的完整配置（含明文 `apiKey`，绝不直接暴露给 MCP）。
#[derive(Clone, PartialEq)]
pub struct ResolvedLlmConfig {
    pub scope: VaultScope,
    pub profile_id: Option<String>,
    pub profile_name: Option<String>,
    pub provider_id: String,
    pub api_url: String,
    pub api_key: String,
    pub model: String,
    pub temperature: f64,
    pub max_tokens: u32,
    pub send_system_prompt: bool,
    pub low_latency_mode: Option<bool>,
    pub stream_keep_alive: Option<bool>,
    pub revision: u64,
}

impl fmt::Debug for ResolvedLlmConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut secrets = Vec::new();
        collect_api_secrets(&self.api_key, &self.api_url, &mut secrets);
        let profile_name = self
            .profile_name
            .as_deref()
            .map(|name| scrub_secret_text(name, &secrets));
        let model = scrub_secret_text(&self.model, &secrets);
        f.debug_struct("ResolvedLlmConfig")
            .field("scope", &self.scope)
            .field("profile_id", &self.profile_id)
            .field("profile_name", &profile_name)
            .field("provider_id", &self.provider_id)
            .field("api_url", &REDACTED_API_KEY)
            .field("api_key", &REDACTED_API_KEY)
            .field("model", &model)
            .field("temperature", &self.temperature)
            .field("max_tokens", &self.max_tokens)
            .field("send_system_prompt", &self.send_system_prompt)
            .field("low_latency_mode", &self.low_latency_mode)
            .field("stream_keep_alive", &self.stream_keep_alive)
            .field("revision", &self.revision)
            .finish()
    }
}

#[derive(Debug, Clone, Copy)]
struct ProviderPreset {
    id: &'static str,
    api_url: &'static str,
    default_model: &'static str,
    requires_api_key: bool,
}

/// 与前端 `src/lib/llm/configStore.ts` 的 `LLM_PROVIDER_PRESETS` 保持一致。
const LLM_PROVIDER_PRESETS: [ProviderPreset; 8] = [
    ProviderPreset {
        id: "deepseek",
        api_url: "https://api.deepseek.com/v1/chat/completions",
        default_model: "deepseek-chat",
        requires_api_key: true,
    },
    ProviderPreset {
        id: "openrouter",
        api_url: "https://openrouter.ai/api/v1/chat/completions",
        default_model: "google/gemini-2.5-flash",
        requires_api_key: true,
    },
    ProviderPreset {
        id: "gemini",
        api_url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        default_model: "gemini-2.5-flash",
        requires_api_key: true,
    },
    ProviderPreset {
        id: "openai",
        api_url: "https://api.openai.com/v1/chat/completions",
        default_model: "gpt-4o-mini",
        requires_api_key: true,
    },
    ProviderPreset {
        id: "siliconflow",
        api_url: "https://api.siliconflow.cn/v1/chat/completions",
        default_model: "deepseek-ai/DeepSeek-V3",
        requires_api_key: true,
    },
    ProviderPreset {
        id: "ollama",
        api_url: "http://127.0.0.1:11434/v1/chat/completions",
        default_model: "qwen2.5:14b",
        requires_api_key: false,
    },
    ProviderPreset {
        id: "lmstudio",
        api_url: "http://127.0.0.1:1234/v1/chat/completions",
        default_model: "local-model",
        requires_api_key: false,
    },
    ProviderPreset {
        id: "custom",
        api_url: "https://api.openai.com/v1/chat/completions",
        default_model: "gpt-4o-mini",
        requires_api_key: true,
    },
];

fn provider_preset(provider_id: &str) -> Option<ProviderPreset> {
    let needle = provider_id.trim();
    LLM_PROVIDER_PRESETS
        .iter()
        .copied()
        .find(|preset| preset.id.eq_ignore_ascii_case(needle))
}

fn normalize_vault_config(mut config: VaultLlmConfig) -> VaultLlmConfig {
    let preset = provider_preset(&config.provider_id).unwrap_or(LLM_PROVIDER_PRESETS[0]);
    config.provider_id = preset.id.to_string();

    let api_url = config.api_url.trim();
    config.api_url = if api_url.is_empty() {
        preset.api_url.to_string()
    } else {
        api_url.to_string()
    };

    let model = config.model.trim();
    config.model = if model.is_empty() {
        preset.default_model.to_string()
    } else {
        model.to_string()
    };

    if !config.temperature.is_finite() {
        config.temperature = DEFAULT_TEMPERATURE;
    }
    config.temperature = config.temperature.clamp(0.0, 2.0);
    if config.temperature == 0.0 {
        config.temperature = 0.0;
    }
    config
}

fn provider_requires_api_key(provider_id: &str) -> bool {
    provider_preset(provider_id)
        .map(|preset| preset.requires_api_key)
        .unwrap_or(true)
}

fn normalize_profile(profile: VaultLlmProfile, index: usize) -> VaultLlmProfile {
    let id = profile.id.trim().to_string();
    let name = {
        let trimmed = profile.name.trim();
        if trimmed.is_empty() {
            if id.is_empty() {
                format!("配置方案 {}", index + 1)
            } else {
                id.clone()
            }
        } else {
            trimmed.to_string()
        }
    };
    VaultLlmProfile {
        id,
        name,
        config: normalize_vault_config(profile.config),
    }
}

fn validate_translation_store(
    active_profile_id: &str,
    profiles: &[VaultLlmProfile],
) -> Result<String, VaultError> {
    if profiles.is_empty() {
        return Err(VaultError::InvalidInput(
            "翻译模型方案列表不能为空".to_string(),
        ));
    }
    for (index, profile) in profiles.iter().enumerate() {
        if profile.id.is_empty() {
            return Err(VaultError::InvalidInput(format!(
                "第 {} 个模型方案缺少 id",
                index + 1
            )));
        }
        if profiles[..index]
            .iter()
            .any(|existing| existing.id.eq_ignore_ascii_case(&profile.id))
        {
            return Err(VaultError::InvalidInput(format!(
                "模型方案 id 重复：{}",
                profile.id
            )));
        }
    }
    let active = active_profile_id.trim();
    if active.is_empty() {
        return Err(VaultError::InvalidInput(
            "activeTranslationProfileId 不能为空".to_string(),
        ));
    }
    if !profiles
        .iter()
        .any(|profile| profile.id.eq_ignore_ascii_case(active))
    {
        return Err(VaultError::InvalidInput(format!(
            "activeTranslationProfileId 不存在：{active}"
        )));
    }
    Ok(active.to_string())
}

/// 加载已迁移 Vault 时的结构不变量校验；只返回固定错误码，不回显任何原始字段值。
fn validate_loaded_profile_invariants(
    active_profile_id: &str,
    profiles: &[VaultLlmProfile],
) -> Result<(), &'static str> {
    if profiles.is_empty() {
        return Err("empty_profiles");
    }
    for (index, profile) in profiles.iter().enumerate() {
        let id = profile.id.as_str();
        if id.trim().is_empty() {
            return Err("empty_profile_id");
        }
        if id != id.trim() {
            return Err("untrimmed_profile_id");
        }
        if profiles[..index]
            .iter()
            .any(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            return Err("duplicate_profile_id");
        }
    }
    let active = active_profile_id;
    if active.trim().is_empty() {
        return Err("empty_active_profile_id");
    }
    if active != active.trim() {
        return Err("untrimmed_active_profile_id");
    }
    if !profiles
        .iter()
        .any(|profile| profile.id.eq_ignore_ascii_case(active))
    {
        return Err("missing_active_profile_id");
    }
    Ok(())
}

fn ensure_api_key(config: &VaultLlmConfig, profile_id: &str) -> Result<(), VaultError> {
    if provider_requires_api_key(&config.provider_id) && config.api_key.trim().is_empty() {
        return Err(VaultError::MissingApiKey {
            profile_id: profile_id.to_string(),
            provider_id: config.provider_id.clone(),
        });
    }
    Ok(())
}

fn ensure_not_corrupt(health: &VaultLoadHealth) -> Result<(), VaultError> {
    match health {
        VaultLoadHealth::Corrupt(err) => Err(VaultError::Corrupt(err.clone())),
        _ => Ok(()),
    }
}

fn push_secret(secrets: &mut Vec<String>, value: &str) {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return;
    }
    if !secrets.iter().any(|existing| existing == trimmed) {
        secrets.push(trimmed.to_string());
    }
    if value != trimmed && !secrets.iter().any(|existing| existing == value) {
        secrets.push(value.to_string());
    }
}

fn percent_decode_secret(input: &str) -> Option<String> {
    if !input.contains('%') {
        return None;
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    let mut changed = false;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let high = (bytes[index + 1] as char).to_digit(16);
            let low = (bytes[index + 2] as char).to_digit(16);
            if let (Some(high), Some(low)) = (high, low) {
                out.push(((high << 4) | low) as u8);
                index += 3;
                changed = true;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    changed.then(|| String::from_utf8_lossy(&out).into_owned())
}

fn push_url_secret(secrets: &mut Vec<String>, value: &str, _query_form: bool) {
    push_secret(secrets, value);
    if let Some(decoded) = percent_decode_secret(value) {
        push_secret(secrets, &decoded);
    }
    if value.contains('+') {
        let plus_spaced = value.replace('+', " ");
        push_secret(secrets, &plus_spaced);
        if let Some(form_decoded) = percent_decode_secret(&plus_spaced) {
            push_secret(secrets, &form_decoded);
        }
    }
}

fn collect_api_secrets(api_key: &str, api_url: &str, secrets: &mut Vec<String>) {
    push_secret(secrets, api_key);
    let api_url = api_url.trim();
    if api_url.is_empty() {
        return;
    }
    push_secret(secrets, api_url);
    let without_fragment = api_url
        .split_once('#')
        .map(|(before, _)| before)
        .unwrap_or(api_url);
    if let Some((_, query)) = without_fragment.split_once('?') {
        for pair in query.split('&') {
            let value = pair.split_once('=').map(|(_, value)| value).unwrap_or(pair);
            push_url_secret(secrets, value, true);
        }
    }
    if let Some((_, rest)) = without_fragment.split_once("://") {
        let authority = rest
            .split(|ch| ch == '/' || ch == '?')
            .next()
            .unwrap_or(rest);
        if let Some((userinfo, _host)) = authority.rsplit_once('@') {
            push_url_secret(secrets, userinfo, false);
            if let Some((_user, password)) = userinfo.split_once(':') {
                push_url_secret(secrets, password, false);
            }
        }
    }
}

fn collect_config_secrets(config: &VaultLlmConfig, secrets: &mut Vec<String>) {
    collect_api_secrets(&config.api_key, &config.api_url, secrets);
}

fn collect_vault_secrets(state: &VaultState) -> Vec<String> {
    let mut secrets = Vec::new();
    for profile in &state.translation_profiles {
        collect_config_secrets(&profile.config, &mut secrets);
    }
    collect_config_secrets(&state.cleaner_config, &mut secrets);
    secrets
}

fn scrub_secret_text(value: &str, secrets: &[String]) -> String {
    if value.is_empty()
        || secrets
            .iter()
            .any(|secret| !secret.is_empty() && value.contains(secret))
    {
        if value.is_empty() {
            String::new()
        } else {
            REDACTED_API_KEY.to_string()
        }
    } else {
        value.to_string()
    }
}

struct VaultInner {
    state: VaultState,
    health: VaultLoadHealth,
}

/// 线程安全的权威 LLM 凭据 Vault。
pub struct LlmVaultStore {
    path: PathBuf,
    inner: Mutex<VaultInner>,
}

impl fmt::Debug for LlmVaultStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let inner = self.lock_inner();
        f.debug_struct("LlmVaultStore")
            .field("path", &self.path)
            .field("health", &inner.health)
            .field("state", &inner.state)
            .finish()
    }
}

impl LlmVaultStore {
    /// 从 `<data_dir>/llm-profiles-vault.json` 加载；文件缺失为未迁移默认状态，
    /// 损坏 / 未知 schemaVersion / 符号链接进入 `VaultLoadHealth::Corrupt` 且不改写磁盘。
    pub fn new(data_dir: impl AsRef<Path>) -> Self {
        let data_dir = data_dir.as_ref();
        let path = data_dir.join(VAULT_FILE_NAME);
        let (state, health) =
            match read_optional_regular_file(data_dir, VAULT_FILE_NAME, "Vault 文件") {
                Ok(None) => (VaultState::default(), VaultLoadHealth::Missing),
                Ok(Some(raw)) => match parse_vault_raw(&raw) {
                    Ok(parsed) => (parsed, VaultLoadHealth::Ready),
                    Err(err) => (VaultState::default(), VaultLoadHealth::Corrupt(err.to_string())),
                },
                Err(err) => (VaultState::default(), VaultLoadHealth::Corrupt(err.to_string())),
            };
        Self {
            path,
            inner: Mutex::new(VaultInner { state, health }),
        }
    }

    pub fn with_paths(paths: &AppPaths) -> Self {
        Self::new(&paths.data_dir)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load_health(&self) -> VaultLoadHealth {
        self.lock_inner().health.clone()
    }

    pub fn is_ready(&self) -> bool {
        let inner = self.lock_inner();
        inner.health == VaultLoadHealth::Ready && inner.state.migrated
    }

    fn lock_inner(&self) -> MutexGuard<'_, VaultInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn ensure_migrated_ready(inner: &VaultInner) -> Result<(), VaultError> {
        ensure_not_corrupt(&inner.health)?;
        if inner.health != VaultLoadHealth::Ready || !inner.state.migrated {
            return Err(VaultError::NotMigrated);
        }
        Ok(())
    }

    fn commit(
        &self,
        inner: &mut VaultInner,
        next: VaultState,
    ) -> Result<VaultState, VaultError> {
        let payload = serde_json::to_vec_pretty(&next)
            .map_err(|err| VaultError::Serialization(format!("序列化 Vault 失败：{err}")))?;
        let data_dir = self
            .path
            .parent()
            .ok_or_else(|| VaultError::Io("Vault 路径缺少父目录".to_string()))?;
        match write_atomic_private(data_dir, VAULT_FILE_NAME, &payload, "Vault 文件") {
            Ok(()) => {
                inner.state = next.clone();
                inner.health = VaultLoadHealth::Ready;
                Ok(next)
            }
            Err(err @ VaultError::DurabilityUnconfirmed(_)) => {
                // rename 已成功：磁盘已是 r+1，内存必须同步提交新状态，避免密钥/旧 revision 残留。
                inner.state = next.clone();
                inner.health = VaultLoadHealth::Ready;
                Err(err)
            }
            Err(err) => Err(err),
        }
    }

    /// 首次迁移：已是 migrated 时幂等返回当前状态；否则严格校验并原子写入，revision +1。
    pub fn migrate_from_frontend(
        &self,
        payload: VaultMigrationPayload,
    ) -> Result<VaultState, VaultError> {
        let mut inner = self.lock_inner();
        ensure_not_corrupt(&inner.health)?;
        if inner.state.migrated {
            return Ok(inner.state.clone());
        }

        let profiles: Vec<VaultLlmProfile> = payload
            .translation_profiles
            .into_iter()
            .enumerate()
            .map(|(index, profile)| normalize_profile(profile, index))
            .collect();
        let active =
            validate_translation_store(&payload.active_translation_profile_id, &profiles)?;
        let next = VaultState {
            schema_version: VAULT_SCHEMA_VERSION,
            revision: inner
                .state
                .revision
                .checked_add(1)
                .ok_or_else(|| VaultError::InvalidInput("Vault revision 溢出".to_string()))?,
            migrated: true,
            active_translation_profile_id: active,
            translation_profiles: profiles,
            cleaner_config: normalize_vault_config(payload.cleaner_config),
        };
        self.commit(&mut inner, next)
    }

    /// 保存翻译页方案集合与激活方案。
    pub fn save_translation_store(
        &self,
        active_profile_id: &str,
        profiles: Vec<VaultLlmProfile>,
        expected_revision: u64,
    ) -> Result<VaultState, VaultError> {
        let mut inner = self.lock_inner();
        Self::ensure_migrated_ready(&inner)?;
        if inner.state.revision != expected_revision {
            return Err(VaultError::RevisionConflict {
                current: inner.state.revision,
            });
        }

        let normalized_profiles: Vec<VaultLlmProfile> = profiles
            .into_iter()
            .enumerate()
            .map(|(index, profile)| normalize_profile(profile, index))
            .collect();
        let active = validate_translation_store(active_profile_id, &normalized_profiles)?;
        let next = VaultState {
            schema_version: VAULT_SCHEMA_VERSION,
            revision: inner
                .state
                .revision
                .checked_add(1)
                .ok_or_else(|| VaultError::InvalidInput("Vault revision 溢出".to_string()))?,
            migrated: true,
            active_translation_profile_id: active,
            translation_profiles: normalized_profiles,
            cleaner_config: inner.state.cleaner_config.clone(),
        };
        self.commit(&mut inner, next)
    }

    /// 保存清理页 AI 审阅独立配置。
    pub fn save_cleaner_config(
        &self,
        config: VaultLlmConfig,
        expected_revision: u64,
    ) -> Result<VaultState, VaultError> {
        let mut inner = self.lock_inner();
        Self::ensure_migrated_ready(&inner)?;
        if inner.state.revision != expected_revision {
            return Err(VaultError::RevisionConflict {
                current: inner.state.revision,
            });
        }

        let next = VaultState {
            schema_version: VAULT_SCHEMA_VERSION,
            revision: inner
                .state
                .revision
                .checked_add(1)
                .ok_or_else(|| VaultError::InvalidInput("Vault revision 溢出".to_string()))?,
            migrated: true,
            active_translation_profile_id: inner.state.active_translation_profile_id.clone(),
            translation_profiles: inner.state.translation_profiles.clone(),
            cleaner_config: normalize_vault_config(config),
        };
        self.commit(&mut inner, next)
    }

    /// 显式永久清除指定作用域的 API Key（磁盘与内存同时清空）。
    pub fn clear_api_key(
        &self,
        scope: VaultScope,
        profile_id: Option<&str>,
        expected_revision: u64,
    ) -> Result<VaultState, VaultError> {
        let mut inner = self.lock_inner();
        Self::ensure_migrated_ready(&inner)?;
        if inner.state.revision != expected_revision {
            return Err(VaultError::RevisionConflict {
                current: inner.state.revision,
            });
        }

        let mut next = inner.state.clone();
        match scope {
            VaultScope::Translation => {
                let id = profile_id
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        VaultError::InvalidInput(
                            "清除翻译方案 API Key 必须提供 profileId".to_string(),
                        )
                    })?;
                let profile = next
                    .translation_profiles
                    .iter_mut()
                    .find(|profile| profile.id.eq_ignore_ascii_case(id))
                    .ok_or_else(|| VaultError::ProfileNotFound(id.to_string()))?;
                profile.config.api_key.clear();
            }
            VaultScope::Cleaner => {
                next.cleaner_config.api_key.clear();
            }
        }
        next.revision = inner
            .state
            .revision
            .checked_add(1)
            .ok_or_else(|| VaultError::InvalidInput("Vault revision 溢出".to_string()))?;
        self.commit(&mut inner, next)
    }

    /// 本地 Tauri UI 专用完整状态读取（含明文密钥，绝不能透传给 MCP）。
    pub fn load_desktop_snapshot(&self) -> Result<VaultState, VaultError> {
        let inner = self.lock_inner();
        ensure_not_corrupt(&inner.health)?;
        Ok(inner.state.clone())
    }

    /// 显式从损坏状态恢复（只有调用方明确提交一份合法状态时才允许覆盖原损坏文件）。
    pub fn recover_from_corrupt(
        &self,
        replacement: VaultState,
    ) -> Result<VaultState, VaultError> {
        let mut inner = self.lock_inner();
        if !matches!(inner.health, VaultLoadHealth::Corrupt(_)) {
            return Err(VaultError::InvalidInput(
                "Vault 当前未处于损坏状态".to_string(),
            ));
        }
        if replacement.schema_version != VAULT_SCHEMA_VERSION {
            return Err(VaultError::InvalidInput(format!(
                "不支持的 Vault schemaVersion：{}",
                replacement.schema_version
            )));
        }
        let mut next = replacement;
        if next.migrated {
            let profiles: Vec<VaultLlmProfile> = std::mem::take(&mut next.translation_profiles)
                .into_iter()
                .enumerate()
                .map(|(index, profile)| normalize_profile(profile, index))
                .collect();
            let active = validate_translation_store(&next.active_translation_profile_id, &profiles)?;
            next.active_translation_profile_id = active;
            next.translation_profiles = profiles;
        } else {
            next.translation_profiles.clear();
            next.active_translation_profile_id.clear();
        }
        next.cleaner_config = normalize_vault_config(next.cleaner_config);
        next.schema_version = VAULT_SCHEMA_VERSION;
        next.revision = next
            .revision
            .max(inner.state.revision)
            .checked_add(1)
            .ok_or_else(|| VaultError::InvalidInput("Vault revision 溢出".to_string()))?;
        self.commit(&mut inner, next)
    }

    /// MCP 专用脱敏视图：仅返回方案标识、模型与是否已配置密钥，绝不含 `apiKey` / `apiUrl`。
    pub fn list_sanitized_profiles(&self) -> Result<SanitizedLlmProfilesView, VaultError> {
        let inner = self.lock_inner();
        ensure_not_corrupt(&inner.health)?;
        let state = &inner.state;
        let ready = inner.health == VaultLoadHealth::Ready && state.migrated;
        let active_id = state.active_translation_profile_id.clone();
        let secrets = collect_vault_secrets(state);

        let profiles = if ready {
            state
                .translation_profiles
                .iter()
                .map(|profile| SanitizedProfileItem {
                    id: profile.id.clone(),
                    name: scrub_secret_text(&profile.name, &secrets),
                    scope: "translation".to_string(),
                    provider_id: profile.config.provider_id.clone(),
                    model: scrub_secret_text(&profile.config.model, &secrets),
                    has_api_key: !profile.config.api_key.trim().is_empty(),
                    is_active: profile.id.eq_ignore_ascii_case(&active_id),
                })
                .collect()
        } else {
            Vec::new()
        };

        let cleaner = SanitizedProfileItem {
            id: "cleaner".to_string(),
            name: "清理页 AI 审阅".to_string(),
            scope: "cleaner".to_string(),
            provider_id: state.cleaner_config.provider_id.clone(),
            model: scrub_secret_text(&state.cleaner_config.model, &secrets),
            has_api_key: !state.cleaner_config.api_key.trim().is_empty(),
            is_active: ready,
        };

        Ok(SanitizedLlmProfilesView {
            ready,
            revision: state.revision,
            active_translation_profile_id: if ready {
                active_id
            } else {
                String::new()
            },
            profiles,
            cleaner,
        })
    }

    /// Rust 内部 AI 执行配置解析：未迁移 / 损坏 / 缺少必填 API Key 一律失败关闭。
    pub fn resolve_execution_config(
        &self,
        scope: VaultScope,
        profile_id_or_name: Option<&str>,
    ) -> Result<ResolvedLlmConfig, VaultError> {
        let inner = self.lock_inner();
        ensure_not_corrupt(&inner.health)?;
        if inner.health != VaultLoadHealth::Ready || !inner.state.migrated {
            return Err(VaultError::NotMigrated);
        }
        let state = &inner.state;

        match scope {
            VaultScope::Translation => {
                let selector = profile_id_or_name
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                let profile = match selector {
                    Some(needle) => find_translation_profile(&state.translation_profiles, needle)?,
                    None => {
                        let active = state.active_translation_profile_id.trim();
                        state
                            .translation_profiles
                            .iter()
                            .find(|profile| profile.id.trim().eq_ignore_ascii_case(active))
                            .ok_or_else(|| VaultError::ProfileNotFound(active.to_string()))?
                    }
                };
                let config = normalize_vault_config(profile.config.clone());
                ensure_api_key(&config, &profile.id)?;
                Ok(ResolvedLlmConfig {
                    scope,
                    profile_id: Some(profile.id.clone()),
                    profile_name: Some(profile.name.clone()),
                    provider_id: config.provider_id,
                    api_url: config.api_url,
                    api_key: config.api_key,
                    model: config.model,
                    temperature: config.temperature,
                    max_tokens: config.max_tokens,
                    send_system_prompt: config.send_system_prompt,
                    low_latency_mode: config.low_latency_mode,
                    stream_keep_alive: config.stream_keep_alive,
                    revision: state.revision,
                })
            }
            VaultScope::Cleaner => {
                let selector = profile_id_or_name
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                let profile = match selector {
                    None => None,
                    Some(needle)
                        if needle.eq_ignore_ascii_case("cleaner")
                            || needle == "清理页 AI 审阅" =>
                    {
                        None
                    }
                    Some(needle) => {
                        Some(find_translation_profile(&state.translation_profiles, needle)?)
                    }
                };
                if let Some(profile) = profile {
                    let config = normalize_vault_config(profile.config.clone());
                    ensure_api_key(&config, &profile.id)?;
                    return Ok(ResolvedLlmConfig {
                        scope,
                        profile_id: Some(profile.id.clone()),
                        profile_name: Some(profile.name.clone()),
                        provider_id: config.provider_id,
                        api_url: config.api_url,
                        api_key: config.api_key,
                        model: config.model,
                        temperature: config.temperature,
                        max_tokens: config.max_tokens,
                        send_system_prompt: config.send_system_prompt,
                        low_latency_mode: config.low_latency_mode,
                        stream_keep_alive: config.stream_keep_alive,
                        revision: state.revision,
                    });
                }
                let config = normalize_vault_config(state.cleaner_config.clone());
                ensure_api_key(&config, "cleaner")?;
                Ok(ResolvedLlmConfig {
                    scope,
                    profile_id: None,
                    profile_name: Some("清理页 AI 审阅".to_string()),
                    provider_id: config.provider_id,
                    api_url: config.api_url,
                    api_key: config.api_key,
                    model: config.model,
                    temperature: config.temperature,
                    max_tokens: config.max_tokens,
                    send_system_prompt: config.send_system_prompt,
                    low_latency_mode: config.low_latency_mode,
                    stream_keep_alive: config.stream_keep_alive,
                    revision: state.revision,
                })
            }
        }
    }
}

fn ambiguous_profile_name_error(needle: &str) -> VaultError {
    VaultError::InvalidInput(format!(
        "模型方案名称不唯一：{needle}（存在多个同名或大小写近似的方案，请改用方案 ID）"
    ))
}

/// 按方案 ID（忽略 ASCII 大小写）优先、其次按名称精确匹配查找翻译方案；
/// 若精确名称未命中，再尝试唯一的忽略大小写名称匹配，任何歧义都必须显式报错。
fn find_translation_profile<'a>(
    profiles: &'a [VaultLlmProfile],
    needle: &str,
) -> Result<&'a VaultLlmProfile, VaultError> {
    let needle = needle.trim();
    // 两阶段查找：先在整个候选集中做精确 ID 匹配，只有未命中才匹配名称。
    if let Some(profile) = profiles
        .iter()
        .find(|profile| profile.id.eq_ignore_ascii_case(needle))
    {
        return Ok(profile);
    }
    let exact_matches: Vec<&VaultLlmProfile> = profiles
        .iter()
        .filter(|profile| profile.name.trim() == needle)
        .collect();
    match exact_matches.len() {
        1 => return Ok(exact_matches[0]),
        count if count > 1 => return Err(ambiguous_profile_name_error(needle)),
        _ => {}
    }
    let ci_matches: Vec<&VaultLlmProfile> = profiles
        .iter()
        .filter(|profile| profile.name.trim().eq_ignore_ascii_case(needle))
        .collect();
    match ci_matches.len() {
        1 => Ok(ci_matches[0]),
        count if count > 1 => Err(ambiguous_profile_name_error(needle)),
        _ => Err(VaultError::ProfileNotFound(needle.to_string())),
    }
}

fn parse_vault_raw(raw: &str) -> Result<VaultState, VaultError> {
    let parsed: VaultState = serde_json::from_str(raw)
        .map_err(|_| VaultError::Corrupt("Vault 文件 JSON 语法或结构无效".to_string()))?;
    if parsed.schema_version != VAULT_SCHEMA_VERSION {
        return Err(VaultError::Corrupt(format!(
            "不支持的 Vault schemaVersion：{}（期望 {}）",
            parsed.schema_version, VAULT_SCHEMA_VERSION
        )));
    }
    if parsed.migrated {
        validate_loaded_profile_invariants(
            &parsed.active_translation_profile_id,
            &parsed.translation_profiles,
        )
        .map_err(|code| VaultError::Corrupt(format!("Vault 模型方案结构无效：{code}")))?;
    }
    Ok(parsed)
}

#[cfg(test)]
thread_local! {
    static FAIL_NEXT_DIR_SYNC: std::cell::Cell<bool> = std::cell::Cell::new(false);
}

fn take_injected_dir_sync_failure() -> bool {
    #[cfg(test)]
    {
        FAIL_NEXT_DIR_SYNC.with(|flag| flag.replace(false))
    }
    #[cfg(not(test))]
    {
        false
    }
}

#[cfg(test)]
pub(crate) fn arm_dir_sync_failure_for_test() {
    FAIL_NEXT_DIR_SYNC.with(|flag| flag.set(true));
}

fn ensure_regular_file(path: &Path, meta: &fs::Metadata, label: &str) -> Result<(), String> {
    if meta.file_type().is_symlink() {
        return Err(format!(
            "{label} 不允许为符号链接：{}",
            path.display()
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(format!(
                "{label} 不允许为重解析点：{}",
                path.display()
            ));
        }
    }
    if !meta.is_file() {
        return Err(format!(
            "{label} 不是普通文件：{}",
            path.display()
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn map_dir_open_error(label: &str, err: std::io::Error) -> VaultError {
    match err.raw_os_error() {
        Some(code) if code == libc::ELOOP || code == libc::ENOTDIR => VaultError::Corrupt(format!(
            "{label} 目录路径包含符号链接或非目录组件：{}",
            err
        )),
        _ => VaultError::Io(format!("打开 {label} 目录失败：{err}")),
    }
}

/// 从 `/` 逐步 `openat(O_DIRECTORY | O_NOFOLLOW)` 固定整个 `data_dir` 路径链，拒绝任何符号链接祖先与 `..` 路径组件。
#[cfg(unix)]
fn open_pinned_dir(
    data_dir: &Path,
    label: &str,
    create: bool,
) -> Result<Option<OwnedFd>, VaultError> {
    if data_dir
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(VaultError::Corrupt(format!(
            "{label} 目录路径不允许包含 '..' 组件"
        )));
    }
    let absolute = if data_dir.is_absolute() {
        data_dir.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|err| VaultError::Io(format!("获取当前目录失败：{err}")))?
            .join(data_dir)
    };
    let mut parts: Vec<std::ffi::OsString> = Vec::new();
    for component in absolute.components() {
        match component {
            Component::RootDir | Component::Prefix(_) => {}
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(VaultError::Corrupt(format!(
                    "{label} 目录路径不允许包含 '..' 组件"
                )));
            }
            Component::Normal(part) => parts.push(part.to_os_string()),
        }
    }

    let root_c = CString::new("/").expect("root path has no NUL");
    let root_fd = unsafe {
        libc::open(
            root_c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        return Err(VaultError::Io(format!(
            "打开根目录失败：{}",
            std::io::Error::last_os_error()
        )));
    }
    let mut current = unsafe { OwnedFd::from_raw_fd(root_fd) };

    for part in parts {
        let part_c = CString::new(part.as_bytes())
            .map_err(|_| VaultError::Corrupt(format!("{label} 目录路径包含非法字符")))?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let mut fd = unsafe { libc::openat(current.as_raw_fd(), part_c.as_ptr(), flags) };
        if fd < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ENOENT) {
                if !create {
                    return Ok(None);
                }
                let rc = unsafe { libc::mkdirat(current.as_raw_fd(), part_c.as_ptr(), 0o700) };
                if rc < 0 {
                    let mkdir_err = std::io::Error::last_os_error();
                    if mkdir_err.raw_os_error() != Some(libc::EEXIST) {
                        return Err(VaultError::Io(format!(
                            "创建 {label} 目录失败：{mkdir_err}"
                        )));
                    }
                }
                fd = unsafe { libc::openat(current.as_raw_fd(), part_c.as_ptr(), flags) };
                if fd < 0 {
                    let retry_err = std::io::Error::last_os_error();
                    if retry_err.raw_os_error() == Some(libc::ENOENT) {
                        return Err(VaultError::Io(format!(
                            "创建 {label} 目录失败：{retry_err}"
                        )));
                    }
                    return Err(map_dir_open_error(label, retry_err));
                }
            } else {
                return Err(map_dir_open_error(label, err));
            }
        }
        current = unsafe { OwnedFd::from_raw_fd(fd) };
    }
    Ok(Some(current))
}

#[cfg(unix)]
fn read_optional_regular_file_impl(
    data_dir: &Path,
    file_name: &str,
    label: &str,
) -> Result<Option<String>, VaultError> {
    let dir_fd = match open_pinned_dir(data_dir, label, false)? {
        Some(fd) => fd,
        None => return Ok(None),
    };
    let name_c = CString::new(file_name.as_bytes())
        .map_err(|_| VaultError::Io(format!("{label} 文件名无效")))?;
    let fd = unsafe {
        libc::openat(
            dir_fd.as_raw_fd(),
            name_c.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ENOENT) {
            return Ok(None);
        }
        return Err(VaultError::Corrupt(format!("打开 {label} 失败：{err}")));
    }
    let mut file = unsafe { fs::File::from_raw_fd(fd) };
    let logical_path = data_dir.join(file_name);
    let meta = file
        .metadata()
        .map_err(|err| VaultError::Io(format!("读取 {label} 文件元数据失败：{err}")))?;
    ensure_regular_file(&logical_path, &meta, label).map_err(VaultError::Corrupt)?;
    if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } != 0 {
        return Err(VaultError::Io(format!(
            "收紧 {label} 权限失败：{}",
            std::io::Error::last_os_error()
        )));
    }
    let mut raw = String::new();
    file.read_to_string(&mut raw)
        .map_err(|err| VaultError::Io(format!("读取 {label} 失败：{err}")))?;
    Ok(Some(raw))
}

#[cfg(unix)]
struct StagedPrivateFile {
    dir_fd: OwnedFd,
    temp_c: CString,
    target_c: CString,
    label: String,
    committed: bool,
}

#[cfg(unix)]
impl Drop for StagedPrivateFile {
    fn drop(&mut self) {
        if !self.committed {
            unsafe { libc::unlinkat(self.dir_fd.as_raw_fd(), self.temp_c.as_ptr(), 0) };
        }
    }
}

#[cfg(unix)]
impl StagedPrivateFile {
    fn publish_rename(&mut self) -> Result<(), VaultError> {
        if unsafe {
            libc::renameat(
                self.dir_fd.as_raw_fd(),
                self.temp_c.as_ptr(),
                self.dir_fd.as_raw_fd(),
                self.target_c.as_ptr(),
            )
        } != 0
        {
            let err = std::io::Error::last_os_error();
            return Err(VaultError::Io(format!(
                "原子替换 {} 失败：{err}",
                self.label
            )));
        }
        self.committed = true;
        Ok(())
    }

    fn sync_dir(self) -> Result<(), VaultError> {
        if take_injected_dir_sync_failure() {
            return Err(VaultError::DurabilityUnconfirmed(format!(
                "{} 已替换，但目录持久性未确认：注入的目录同步失败",
                self.label
            )));
        }
        if unsafe { libc::fsync(self.dir_fd.as_raw_fd()) } != 0 {
            return Err(VaultError::DurabilityUnconfirmed(format!(
                "{} 已替换，但目录持久性未确认：{}",
                self.label,
                std::io::Error::last_os_error()
            )));
        }
        Ok(())
    }
}

#[cfg(unix)]
fn stage_atomic_private_impl(
    data_dir: &Path,
    file_name: &str,
    payload: &[u8],
    label: &str,
) -> Result<StagedPrivateFile, VaultError> {
    let dir_fd = open_pinned_dir(data_dir, label, true)?
        .ok_or_else(|| VaultError::Io(format!("无法定位 {label} 目录")))?;
    let target_c = CString::new(file_name.as_bytes())
        .map_err(|_| VaultError::Io(format!("{label} 文件名无效")))?;

    let mut stat_buf = std::mem::MaybeUninit::<libc::stat>::uninit();
    let rc = unsafe {
        libc::fstatat(
            dir_fd.as_raw_fd(),
            target_c.as_ptr(),
            stat_buf.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc == 0 {
        let stat_buf = unsafe { stat_buf.assume_init() };
        let kind = stat_buf.st_mode & libc::S_IFMT;
        if kind == libc::S_IFLNK {
            return Err(VaultError::Io(format!("{label} 不允许为符号链接")));
        }
        if kind != libc::S_IFREG {
            return Err(VaultError::Io(format!("{label} 不是普通文件")));
        }
    } else {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ENOENT) {
            return Err(VaultError::Io(format!("检查 {label} 目标失败：{err}")));
        }
    }

    let base_name = Path::new(file_name)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("vault");
    let temp_name = format!(".{base_name}.{}.tmp", uuid::Uuid::new_v4());
    let temp_c = CString::new(temp_name.as_bytes())
        .map_err(|_| VaultError::Io(format!("{label} 临时文件名无效")))?;
    let fd = unsafe {
        libc::openat(
            dir_fd.as_raw_fd(),
            temp_c.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600 as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(VaultError::Io(format!(
            "创建临时 {label} 失败：{}",
            std::io::Error::last_os_error()
        )));
    }
    let staged = StagedPrivateFile {
        dir_fd,
        temp_c,
        target_c,
        label: label.to_string(),
        committed: false,
    };
    let mut file = unsafe { fs::File::from_raw_fd(fd) };
    if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } != 0 {
        return Err(VaultError::Io(format!(
            "设置 {label} 权限失败：{}",
            std::io::Error::last_os_error()
        )));
    }
    file.write_all(payload)
        .map_err(|err| VaultError::Io(format!("写入临时 {label} 失败：{err}")))?;
    file.sync_all()
        .map_err(|err| VaultError::Io(format!("同步临时 {label} 失败：{err}")))?;
    drop(file);
    Ok(staged)
}

#[cfg(not(unix))]
fn ensure_no_reparse_points(path: &Path, label: &str) -> Result<(), VaultError> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        let mut cursor = Some(path);
        while let Some(current) = cursor {
            match fs::symlink_metadata(current) {
                Ok(meta) => {
                    if meta.file_type().is_symlink()
                        || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
                    {
                        return Err(VaultError::Corrupt(format!(
                            "{label} 路径包含符号链接或重解析点：{}",
                            current.display()
                        )));
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    return Err(VaultError::Io(format!("检查 {label} 路径失败：{err}")));
                }
            }
            cursor = current.parent();
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (path, label);
    }
    Ok(())
}

#[cfg(not(unix))]
fn read_optional_regular_file_impl(
    data_dir: &Path,
    file_name: &str,
    label: &str,
) -> Result<Option<String>, VaultError> {
    ensure_no_reparse_points(data_dir, label)?;
    let path = data_dir.join(file_name);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(VaultError::Io(format!("读取 {label} 元数据失败：{err}"))),
    };
    ensure_regular_file(&path, &meta, label).map_err(VaultError::Corrupt)?;

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options
        .open(&path)
        .map_err(|err| VaultError::Corrupt(format!("打开 {label} 失败：{err}")))?;
    let opened = file
        .metadata()
        .map_err(|err| VaultError::Io(format!("读取 {label} 文件元数据失败：{err}")))?;
    ensure_regular_file(&path, &opened, label).map_err(VaultError::Corrupt)?;

    let mut raw = String::new();
    file.read_to_string(&mut raw)
        .map_err(|err| VaultError::Io(format!("读取 {label} 失败：{err}")))?;
    Ok(Some(raw))
}

#[cfg(not(unix))]
struct StagedPrivateFile {
    temp_path: PathBuf,
    target_path: PathBuf,
    label: String,
    committed: bool,
}

#[cfg(not(unix))]
impl Drop for StagedPrivateFile {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.temp_path);
        }
    }
}

#[cfg(not(unix))]
impl StagedPrivateFile {
    fn publish_rename(&mut self) -> Result<(), VaultError> {
        if let Err(err) = fs::rename(&self.temp_path, &self.target_path) {
            return Err(VaultError::Io(format!(
                "原子替换 {} 失败：{err}",
                self.label
            )));
        }
        self.committed = true;
        Ok(())
    }

    fn sync_dir(self) -> Result<(), VaultError> {
        if take_injected_dir_sync_failure() {
            return Err(VaultError::DurabilityUnconfirmed(format!(
                "{} 已替换，但目录持久性未确认：注入的目录同步失败",
                self.label
            )));
        }
        Ok(())
    }
}

#[cfg(not(unix))]
fn stage_atomic_private_impl(
    data_dir: &Path,
    file_name: &str,
    payload: &[u8],
    label: &str,
) -> Result<StagedPrivateFile, VaultError> {
    ensure_no_reparse_points(data_dir, label)?;
    let path = data_dir.join(file_name);
    fs::create_dir_all(data_dir)
        .map_err(|err| VaultError::Io(format!("创建数据目录失败：{err}")))?;

    match fs::symlink_metadata(&path) {
        Ok(meta) => ensure_regular_file(&path, &meta, label).map_err(VaultError::Io)?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(VaultError::Io(format!("检查 {label} 目标失败：{err}"))),
    }

    let base_name = Path::new(file_name)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("vault");
    let temp_path = data_dir.join(format!(".{base_name}.{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options
        .open(&temp_path)
        .map_err(|err| VaultError::Io(format!("创建临时 {label} 失败：{err}")))?;
    let staged = StagedPrivateFile {
        temp_path: temp_path.clone(),
        target_path: path,
        label: label.to_string(),
        committed: false,
    };
    let opened = file
        .metadata()
        .map_err(|err| VaultError::Io(format!("读取临时 {label} 元数据失败：{err}")))?;
    ensure_regular_file(&temp_path, &opened, label).map_err(VaultError::Corrupt)?;
    file.write_all(payload)
        .map_err(|err| VaultError::Io(format!("写入临时 {label} 失败：{err}")))?;
    file.sync_all()
        .map_err(|err| VaultError::Io(format!("同步临时 {label} 失败：{err}")))?;
    drop(file);
    Ok(staged)
}

fn read_optional_regular_file(
    data_dir: &Path,
    file_name: &str,
    label: &str,
) -> Result<Option<String>, VaultError> {
    read_optional_regular_file_impl(data_dir, file_name, label)
}

fn write_atomic_private(
    data_dir: &Path,
    file_name: &str,
    payload: &[u8],
    label: &str,
) -> Result<(), VaultError> {
    let mut staged = stage_atomic_private_impl(data_dir, file_name, payload, label)?;
    staged.publish_rename()?;
    staged.sync_dir()
}

// ---------------------------------------------------------------------------
// 非敏感用户预设同步存储
// ---------------------------------------------------------------------------

/// 用户自定义翻译提示词模板（非内置）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomPromptTemplate {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub content: String,
}

/// 用户术语表。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedGlossary {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub content: String,
}

/// 用户自定义 ASS 样式方案（样式本体嵌套在 `style` 下，避免与展示名 `name` 冲突）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomStylePreset {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub style: AssStylePreset,
}

/// 供列表/管理界面使用的统一样式预设条目。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StylePresetEntry {
    pub id: String,
    pub name: String,
    pub built_in: bool,
    pub is_default: bool,
    pub preset: AssStylePreset,
}

/// `<data_dir>/app-presets-sync.json` 持久化状态。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PresetsSyncState {
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub custom_prompt_templates: Vec<CustomPromptTemplate>,
    #[serde(default)]
    pub glossaries: Vec<SyncedGlossary>,
    #[serde(default)]
    pub cleaner_custom_prompt: Option<String>,
    /// 仅用于兼容读取旧版磁盘文件；归一化后始终清空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_ass_style: Option<AssStylePreset>,
    #[serde(default)]
    pub custom_style_presets: Vec<CustomStylePreset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_style_preset_id: Option<String>,
}

/// 前端整体同步预设时提交的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PresetsSyncPayload {
    #[serde(default)]
    pub custom_prompt_templates: Vec<CustomPromptTemplate>,
    #[serde(default)]
    pub glossaries: Vec<SyncedGlossary>,
    #[serde(default)]
    pub cleaner_custom_prompt: Option<String>,
    #[serde(default)]
    pub custom_ass_style: Option<AssStylePreset>,
    #[serde(default)]
    pub custom_style_presets: Option<Vec<CustomStylePreset>>,
    #[serde(default)]
    pub default_style_preset_id: Option<String>,
}

/// 样式预设名称 / ID 的统一比较键：去除首尾空白并做 Unicode 小写折叠。
/// 仅用于比较，持久化与展示始终保留原始裁剪后的文本。
fn style_preset_key(value: &str) -> String {
    value.trim().to_lowercase()
}

fn is_builtin_style_preset_key(key: &str) -> bool {
    let key = style_preset_key(key);
    builtin_ass_style_presets().keys().any(|id| {
        style_preset_key(id) == key
            || builtin_ass_style_preset_display_name(id)
                .is_some_and(|display| style_preset_key(display) == key)
    })
}

fn canonical_builtin_style_preset_id(id: &str) -> Option<&'static str> {
    let key = style_preset_key(id);
    if key.is_empty() {
        return None;
    }
    builtin_ass_style_presets()
        .keys()
        .find(|builtin_id| style_preset_key(builtin_id) == key)
        .map(String::as_str)
}

fn canonical_default_style_preset_id(
    value: Option<&str>,
    custom_presets: &[CustomStylePreset],
) -> Option<String> {
    let key = style_preset_key(value?);
    if key.is_empty() {
        return None;
    }
    if let Some(id) = canonical_builtin_style_preset_id(&key) {
        return Some(id.to_string());
    }
    custom_presets
        .iter()
        .find(|preset| style_preset_key(&preset.id) == key)
        .map(|preset| preset.id.clone())
}

/// 旧版 `customAssStyle` 的名称按新元数据规则可能非法（如与内置名冲突、过长或与已有方案冲突），
/// 迁移时回退到保留名称「自定义」，而不是让旧文件被判损坏。
fn sanitize_legacy_custom_style_preset_name(
    id: &str,
    raw_name: Option<&str>,
    existing: &[CustomStylePreset],
    allow_same_id: bool,
) -> String {
    if let Some(candidate) = raw_name {
        let trimmed = candidate.trim();
        if !trimmed.is_empty()
            && validate_custom_style_preset_meta(id, trimmed, existing, allow_same_id).is_ok()
        {
            return trimmed.to_string();
        }
    }
    "自定义".to_string()
}

/// 将状态归一化为单一事实源：迁移旧 `custom_ass_style`、清理样式内嵌名称、规范化默认预设 ID。
fn normalize_style_presets_state(state: &mut PresetsSyncState) {
    if state.custom_style_presets.is_empty() {
        if let Some(mut legacy) = state.custom_ass_style.take() {
            let raw_name = legacy
                .name
                .take()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let name = sanitize_legacy_custom_style_preset_name(
                "custom",
                raw_name.as_deref(),
                &state.custom_style_presets,
                false,
            );
            legacy.name = None;
            state.custom_style_presets.push(CustomStylePreset {
                id: "custom".to_string(),
                name,
                style: legacy,
            });
        }
    }
    state.custom_ass_style = None;
    for preset in &mut state.custom_style_presets {
        preset.id = preset.id.trim().to_string();
        preset.name = preset.name.trim().to_string();
        preset.style.name = None;
    }
    state.default_style_preset_id = canonical_default_style_preset_id(
        state.default_style_preset_id.as_deref(),
        &state.custom_style_presets,
    );
}

fn validate_custom_style_preset_meta(
    id: &str,
    name: &str,
    existing: &[CustomStylePreset],
    allow_same_id: bool,
) -> Result<(String, String), VaultError> {
    let id = id.trim();
    if id.is_empty() {
        return Err(VaultError::InvalidInput(
            "自定义样式预设 id 不能为空".to_string(),
        ));
    }
    if id.len() > 64 {
        return Err(VaultError::InvalidInput(format!(
            "自定义样式预设 id 过长（最多 64 个字符）：{id}"
        )));
    }
    if !id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err(VaultError::InvalidInput(format!(
            "自定义样式预设 id 仅允许 ASCII 字母、数字、下划线与连字符：{id}"
        )));
    }
    let id_key = style_preset_key(id);
    if is_builtin_style_preset_key(&id_key) {
        return Err(VaultError::InvalidInput(format!(
            "自定义样式预设 id 不能与内置预设冲突：{id}"
        )));
    }

    let name = name.trim();
    if name.is_empty() {
        return Err(VaultError::InvalidInput(
            "自定义样式预设名称不能为空".to_string(),
        ));
    }
    if name.chars().count() > 64 {
        return Err(VaultError::InvalidInput(format!(
            "自定义样式预设名称过长（最多 64 个字符）：{name}"
        )));
    }
    let name_key = style_preset_key(name);
    if is_builtin_style_preset_key(&name_key) {
        return Err(VaultError::InvalidInput(format!(
            "自定义样式预设名称不能与内置预设冲突：{name}"
        )));
    }
    // 「自定义」为旧版 id=custom 方案的保留查找别名，其他方案禁止占用。
    let custom_alias_key = style_preset_key("自定义");
    if name_key == custom_alias_key && id_key != style_preset_key("custom") {
        return Err(VaultError::InvalidInput(format!(
            "自定义样式预设名称不能使用保留别名「自定义」：{name}"
        )));
    }

    for other in existing {
        let other_id_key = style_preset_key(&other.id);
        let other_name_key = style_preset_key(&other.name);
        if other_id_key == id_key {
            if allow_same_id {
                continue;
            }
            return Err(VaultError::InvalidInput(format!(
                "自定义样式预设 id 重复：{id}"
            )));
        }
        if id_key == other_name_key {
            return Err(VaultError::InvalidInput(format!(
                "自定义样式预设 id 与已有方案名称冲突：{id} / {}",
                other.name
            )));
        }
        if name_key == other_id_key {
            return Err(VaultError::InvalidInput(format!(
                "自定义样式预设名称与已有方案 id 冲突：{name} / {}",
                other.id
            )));
        }
        if name_key == other_name_key {
            return Err(VaultError::InvalidInput(format!(
                "自定义样式预设名称重复：{name}"
            )));
        }
    }
    Ok((id.to_string(), name.to_string()))
}

fn validate_custom_style_preset_list(
    list: Vec<CustomStylePreset>,
) -> Result<Vec<CustomStylePreset>, VaultError> {
    let mut normalized = Vec::with_capacity(list.len());
    for preset in list {
        let (id, name) =
            validate_custom_style_preset_meta(&preset.id, &preset.name, &normalized, false)?;
        let mut style = preset.style;
        style.name = None;
        normalized.push(CustomStylePreset { id, name, style });
    }
    Ok(normalized)
}

struct StylePresetCandidate {
    id: String,
    names: Vec<String>,
    preset: AssStylePreset,
}

fn find_style_preset_candidate<'a>(
    candidates: &'a [StylePresetCandidate],
    needle: &str,
) -> Option<&'a AssStylePreset> {
    let needle_key = style_preset_key(needle);
    if needle_key.is_empty() {
        return None;
    }
    if let Some(candidate) = candidates
        .iter()
        .find(|candidate| style_preset_key(&candidate.id) == needle_key)
    {
        return Some(&candidate.preset);
    }
    candidates
        .iter()
        .find(|candidate| {
            candidate
                .names
                .iter()
                .any(|name| style_preset_key(name) == needle_key)
        })
        .map(|candidate| &candidate.preset)
}

struct PresetsInner {
    state: PresetsSyncState,
    health: VaultLoadHealth,
}

/// 授权发布错误：区分存储自身错误与外部鉴权/取消拒绝。
#[derive(Debug)]
pub enum AuthorizedVaultError<E> {
    Vault(VaultError),
    Rejected(E),
}

/// 已完成暂存、等待在鉴权锁内原子发布的预设提交句柄。
pub struct StagedPresetsPublish<'a> {
    inner: &'a mut PresetsInner,
    staged: &'a mut StagedPrivateFile,
    next: Option<PresetsSyncState>,
}

impl StagedPresetsPublish<'_> {
    /// 仅在鉴权锁内执行极快的原子重命名与内存状态提交；目录 fsync 与未提交清理在锁外完成。
    pub fn commit(mut self) -> Result<(), VaultError> {
        self.staged.publish_rename()?;
        if let Some(next) = self.next.take() {
            self.inner.state = next;
            self.inner.health = VaultLoadHealth::Ready;
        }
        Ok(())
    }
}

/// 线程安全的非密钥用户预设同步存储。
pub struct AppPresetsStore {
    path: PathBuf,
    inner: Mutex<PresetsInner>,
    #[cfg(test)]
    before_mutate_lock_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    before_authorize_publish_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    before_sync_dir_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl fmt::Debug for AppPresetsStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let inner = self.lock_inner();
        f.debug_struct("AppPresetsStore")
            .field("path", &self.path)
            .field("health", &inner.health)
            .field("state", &inner.state)
            .finish()
    }
}

impl AppPresetsStore {
    pub fn new(data_dir: impl AsRef<Path>) -> Self {
        let data_dir = data_dir.as_ref();
        let path = data_dir.join(APP_PRESETS_SYNC_FILE_NAME);
        let (state, health) =
            match read_optional_regular_file(data_dir, APP_PRESETS_SYNC_FILE_NAME, "预设同步文件") {
                Ok(None) => (PresetsSyncState::default(), VaultLoadHealth::Missing),
                Ok(Some(raw)) => match serde_json::from_str::<PresetsSyncState>(&raw) {
                    Ok(mut parsed) => {
                        normalize_style_presets_state(&mut parsed);
                        match validate_custom_style_preset_list(parsed.custom_style_presets) {
                            Ok(validated) => {
                                parsed.custom_style_presets = validated;
                                (parsed, VaultLoadHealth::Ready)
                            }
                            Err(err) => (
                                PresetsSyncState::default(),
                                VaultLoadHealth::Corrupt(format!(
                                    "解析预设同步文件失败：自定义样式方案无效（{err}）"
                                )),
                            ),
                        }
                    }
                    Err(_) => (
                        PresetsSyncState::default(),
                        VaultLoadHealth::Corrupt(
                            "解析预设同步文件失败：预设同步文件 JSON 语法或结构无效".to_string(),
                        ),
                    ),
                },
                Err(err) => (
                    PresetsSyncState::default(),
                    VaultLoadHealth::Corrupt(err.to_string()),
                ),
            };
        Self {
            path,
            inner: Mutex::new(PresetsInner { state, health }),
            #[cfg(test)]
            before_mutate_lock_hook: Mutex::new(None),
            #[cfg(test)]
            before_authorize_publish_hook: Mutex::new(None),
            #[cfg(test)]
            before_sync_dir_hook: Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub(crate) fn set_before_mutate_lock_hook(
        &self,
        hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) {
        *self
            .before_mutate_lock_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
    }

    #[cfg(test)]
    pub(crate) fn set_before_authorize_publish_hook(
        &self,
        hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) {
        *self
            .before_authorize_publish_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
    }

    #[cfg(test)]
    pub(crate) fn set_before_sync_dir_hook(
        &self,
        hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) {
        *self
            .before_sync_dir_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
    }

    pub fn with_paths(paths: &AppPaths) -> Self {
        Self::new(&paths.data_dir)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load_health(&self) -> VaultLoadHealth {
        self.lock_inner().health.clone()
    }

    fn lock_inner(&self) -> MutexGuard<'_, PresetsInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn mutate_with_authorized_publish<F, A, E>(
        &self,
        expected_revision: u64,
        mutate: F,
        authorize_publish: A,
        #[cfg_attr(not(test), allow(unused_variables))] run_test_hooks: bool,
    ) -> Result<PresetsSyncState, AuthorizedVaultError<E>>
    where
        F: FnOnce(&mut PresetsSyncState) -> Result<(), VaultError>,
        A: FnOnce(StagedPresetsPublish<'_>) -> Result<Result<(), VaultError>, E>,
    {
        #[cfg(test)]
        if run_test_hooks {
            let hook = self
                .before_mutate_lock_hook
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            if let Some(hook) = hook {
                hook();
            }
        }
        let mut inner = self.lock_inner();
        ensure_not_corrupt(&inner.health).map_err(AuthorizedVaultError::Vault)?;
        if inner.state.revision != expected_revision {
            return Err(AuthorizedVaultError::Vault(VaultError::RevisionConflict {
                current: inner.state.revision,
            }));
        }
        let mut next = inner.state.clone();
        mutate(&mut next).map_err(AuthorizedVaultError::Vault)?;
        normalize_style_presets_state(&mut next);
        next.revision = inner
            .state
            .revision
            .checked_add(1)
            .ok_or_else(|| {
                AuthorizedVaultError::Vault(VaultError::InvalidInput(
                    "预设同步 revision 溢出".to_string(),
                ))
            })?;

        let payload = serde_json::to_vec_pretty(&next).map_err(|err| {
            AuthorizedVaultError::Vault(VaultError::Serialization(format!(
                "序列化预设同步状态失败：{err}"
            )))
        })?;
        let data_dir = self.path.parent().ok_or_else(|| {
            AuthorizedVaultError::Vault(VaultError::Io(
                "预设同步文件路径缺少父目录".to_string(),
            ))
        })?;
        let mut staged = stage_atomic_private_impl(
            data_dir,
            APP_PRESETS_SYNC_FILE_NAME,
            &payload,
            "预设同步文件",
        )
        .map_err(AuthorizedVaultError::Vault)?;

        #[cfg(test)]
        if run_test_hooks {
            let hook = self
                .before_authorize_publish_hook
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            if let Some(hook) = hook {
                hook();
            }
        }

        // 锁序固定：仅在持有 `self.inner` 且完成暂存后进入外部鉴权锁，
        // 鉴权闭包内只执行快速重命名与内存状态更新；拒绝或失败时在锁外 Drop 清理暂存文件。
        match authorize_publish(StagedPresetsPublish {
            inner: &mut inner,
            staged: &mut staged,
            next: Some(next.clone()),
        }) {
            Err(rejected) => Err(AuthorizedVaultError::Rejected(rejected)),
            Ok(Err(err)) => Err(AuthorizedVaultError::Vault(err)),
            Ok(Ok(())) => {
                #[cfg(test)]
                if run_test_hooks {
                    let hook = self
                        .before_sync_dir_hook
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .clone();
                    if let Some(hook) = hook {
                        hook();
                    }
                }
                staged.sync_dir().map_err(AuthorizedVaultError::Vault)?;
                Ok(next)
            }
        }
    }

    fn mutate_with<F>(
        &self,
        expected_revision: u64,
        mutate: F,
    ) -> Result<PresetsSyncState, VaultError>
    where
        F: FnOnce(&mut PresetsSyncState) -> Result<(), VaultError>,
    {
        match self.mutate_with_authorized_publish(
            expected_revision,
            mutate,
            |publish| Ok::<_, std::convert::Infallible>(publish.commit()),
            false,
        ) {
            Ok(state) => Ok(state),
            Err(AuthorizedVaultError::Vault(err)) => Err(err),
            Err(AuthorizedVaultError::Rejected(never)) => match never {},
        }
    }

    fn save_with<F>(
        &self,
        expected_revision: u64,
        mutate: F,
    ) -> Result<PresetsSyncState, VaultError>
    where
        F: FnOnce(&mut PresetsSyncState),
    {
        self.mutate_with(expected_revision, move |state| {
            mutate(state);
            Ok(())
        })
    }

    pub fn load_snapshot(&self) -> Result<PresetsSyncState, VaultError> {
        let inner = self.lock_inner();
        ensure_not_corrupt(&inner.health)?;
        Ok(inner.state.clone())
    }

    pub fn replace_payload(
        &self,
        payload: PresetsSyncPayload,
        expected_revision: u64,
    ) -> Result<PresetsSyncState, VaultError> {
        self.mutate_with(expected_revision, move |state| {
            state.custom_prompt_templates = payload.custom_prompt_templates;
            state.glossaries = payload.glossaries;
            state.cleaner_custom_prompt = payload.cleaner_custom_prompt;
            match payload.custom_style_presets {
                Some(list) => {
                    state.custom_style_presets = validate_custom_style_preset_list(list)?;
                    state.custom_ass_style = None;
                    state.default_style_preset_id = canonical_default_style_preset_id(
                        payload.default_style_preset_id.as_deref(),
                        &state.custom_style_presets,
                    );
                }
                None => {
                    // 旧版调用方：仅 upsert / remove `custom` 槽位，绝不覆盖其他自定义方案，
                    // 也不读取 payload.default_style_preset_id（旧版默认标记保持原样）。
                    state.custom_ass_style = None;
                    match payload.custom_ass_style {
                        Some(mut legacy) => {
                            let raw_name = legacy
                                .name
                                .take()
                                .map(|value| value.trim().to_string())
                                .filter(|value| !value.is_empty());
                            let custom_key = style_preset_key("custom");
                            let existing_index = state
                                .custom_style_presets
                                .iter()
                                .position(|preset| {
                                    style_preset_key(&preset.id) == custom_key
                                });
                            let name = sanitize_legacy_custom_style_preset_name(
                                "custom",
                                raw_name.as_deref(),
                                &state.custom_style_presets,
                                existing_index.is_some(),
                            );
                            let (id, name) = validate_custom_style_preset_meta(
                                "custom",
                                &name,
                                &state.custom_style_presets,
                                existing_index.is_some(),
                            )?;
                            let stored_id = existing_index
                                .map(|index| state.custom_style_presets[index].id.clone())
                                .unwrap_or(id);
                            legacy.name = None;
                            let entry = CustomStylePreset {
                                id: stored_id,
                                name,
                                style: legacy,
                            };
                            if let Some(index) = existing_index {
                                state.custom_style_presets[index] = entry;
                            } else {
                                state.custom_style_presets.push(entry);
                            }
                        }
                        None => {
                            let custom_key = style_preset_key("custom");
                            if let Some(index) = state
                                .custom_style_presets
                                .iter()
                                .position(|preset| {
                                    style_preset_key(&preset.id) == custom_key
                                })
                            {
                                state.custom_style_presets.remove(index);
                            }
                        }
                    }
                    // 旧版调用方忽略 payload.default_style_preset_id，保留既有默认标记；
                    // 随后由 normalize_style_presets_state 校验其是否仍然有效（如 custom 被删则清空）。
                }
            }
            Ok(())
        })
    }

    pub fn save_custom_prompt_templates(
        &self,
        templates: Vec<CustomPromptTemplate>,
        expected_revision: u64,
    ) -> Result<PresetsSyncState, VaultError> {
        self.save_with(expected_revision, move |state| {
            state.custom_prompt_templates = templates;
        })
    }

    pub fn save_glossaries(
        &self,
        glossaries: Vec<SyncedGlossary>,
        expected_revision: u64,
    ) -> Result<PresetsSyncState, VaultError> {
        self.save_with(expected_revision, move |state| {
            state.glossaries = glossaries;
        })
    }

    pub fn save_cleaner_custom_prompt(
        &self,
        prompt: Option<String>,
        expected_revision: u64,
    ) -> Result<PresetsSyncState, VaultError> {
        self.save_with(expected_revision, move |state| {
            state.cleaner_custom_prompt = prompt;
        })
    }

    pub fn save_custom_ass_style(
        &self,
        style: Option<AssStylePreset>,
        expected_revision: u64,
    ) -> Result<PresetsSyncState, VaultError> {
        self.mutate_with(expected_revision, move |state| {
            match style {
                Some(mut style) => {
                    let custom_key = style_preset_key("custom");
                    let existing_index = state
                        .custom_style_presets
                        .iter()
                        .position(|preset| style_preset_key(&preset.id) == custom_key);
                    let existing_name = existing_index
                        .map(|index| state.custom_style_presets[index].name.clone());
                    let raw_name = style
                        .name
                        .take()
                        .map(|value| value.trim().to_string())
                        .filter(|value| !value.is_empty())
                        .or_else(|| existing_name.filter(|value| !value.is_empty()));
                    let name = sanitize_legacy_custom_style_preset_name(
                        "custom",
                        raw_name.as_deref(),
                        &state.custom_style_presets,
                        existing_index.is_some(),
                    );
                    let (id, name) = validate_custom_style_preset_meta(
                        "custom",
                        &name,
                        &state.custom_style_presets,
                        existing_index.is_some(),
                    )?;
                    let id = existing_index
                        .map(|index| state.custom_style_presets[index].id.clone())
                        .unwrap_or(id);
                    style.name = None;
                    let entry = CustomStylePreset { id, name, style };
                    if let Some(index) = existing_index {
                        state.custom_style_presets[index] = entry;
                    } else {
                        state.custom_style_presets.push(entry);
                    }
                }
                None => {
                    let custom_key = style_preset_key("custom");
                    if let Some(index) = state
                        .custom_style_presets
                        .iter()
                        .position(|preset| style_preset_key(&preset.id) == custom_key)
                    {
                        state.custom_style_presets.remove(index);
                    }
                }
            }
            Ok(())
        })
    }

    /// 内置 ASS 样式预设（固定顺序）+ 全部自定义样式方案条目。
    pub fn list_style_preset_entries(&self) -> Result<Vec<StylePresetEntry>, VaultError> {
        let snapshot = self.load_snapshot()?;
        let default_id = canonical_default_style_preset_id(
            Some(
                snapshot
                    .default_style_preset_id
                    .as_deref()
                    .unwrap_or("default"),
            ),
            &snapshot.custom_style_presets,
        )
        .unwrap_or_else(|| "default".to_string());
        let default_key = style_preset_key(&default_id);
        let mut default_marked = false;
        let mut entries = Vec::new();
        let builtin_presets = builtin_ass_style_presets();
        let mut ordered_builtin_ids: Vec<&str> =
            BUILTIN_ASS_STYLE_PRESET_ORDER.to_vec();
        for id in builtin_presets.keys() {
            if !ordered_builtin_ids.contains(&id.as_str()) {
                ordered_builtin_ids.push(id.as_str());
            }
        }
        for id in ordered_builtin_ids {
            let Some(preset) = builtin_presets.get(id) else {
                continue;
            };
            let name = builtin_ass_style_preset_display_name(id)
                .unwrap_or(id)
                .to_string();
            let is_default = !default_marked && style_preset_key(id) == default_key;
            if is_default {
                default_marked = true;
            }
            entries.push(StylePresetEntry {
                id: id.to_string(),
                name,
                built_in: true,
                is_default,
                preset: preset.clone(),
            });
        }
        for custom in &snapshot.custom_style_presets {
            let is_default =
                !default_marked && style_preset_key(&custom.id) == default_key;
            if is_default {
                default_marked = true;
            }
            entries.push(StylePresetEntry {
                id: custom.id.clone(),
                name: custom.name.clone(),
                built_in: false,
                is_default,
                preset: custom.style.clone(),
            });
        }
        if !default_marked {
            if let Some(first) = entries
                .iter_mut()
                .find(|entry| style_preset_key(&entry.id) == "default")
            {
                first.is_default = true;
            }
        }
        Ok(entries)
    }

    /// 内置 ASS 样式预设 + 用户自定义样式合并列表（兼容 Step 2 升级前的调用方）。
    pub fn list_all_style_presets(&self) -> Result<Vec<(String, AssStylePreset)>, VaultError> {
        Ok(self
            .list_style_preset_entries()?
            .into_iter()
            .map(|entry| (entry.id, entry.preset))
            .collect())
    }

    /// 按 id（含中文展示名与旧版 `自定义` 别名）查找内置或自定义 ASS 样式预设。
    pub fn find_style_preset(
        &self,
        id_or_name: &str,
    ) -> Result<Option<AssStylePreset>, VaultError> {
        let snapshot = self.load_snapshot()?;
        let needle = id_or_name.trim();
        if needle.is_empty() {
            return Ok(None);
        }
        let builtin_presets = builtin_ass_style_presets();
        let mut ordered_builtin_ids: Vec<&str> = BUILTIN_ASS_STYLE_PRESET_ORDER.to_vec();
        for id in builtin_presets.keys() {
            if !ordered_builtin_ids.contains(&id.as_str()) {
                ordered_builtin_ids.push(id.as_str());
            }
        }
        let mut candidates: Vec<StylePresetCandidate> = ordered_builtin_ids
            .into_iter()
            .filter_map(|id| {
                builtin_presets.get(id).map(|preset| StylePresetCandidate {
                    id: id.to_string(),
                    names: builtin_ass_style_preset_display_name(id)
                        .map(|name| vec![name.to_string()])
                        .unwrap_or_default(),
                    preset: preset.clone(),
                })
            })
            .collect();
        let custom_key = style_preset_key("custom");
        let custom_alias_key = style_preset_key("自定义");
        for custom in &snapshot.custom_style_presets {
            let mut names = vec![custom.name.clone()];
            if style_preset_key(&custom.id) == custom_key
                && style_preset_key(&custom.name) != custom_alias_key
            {
                names.push("自定义".to_string());
            }
            candidates.push(StylePresetCandidate {
                id: custom.id.clone(),
                names,
                preset: custom.style.clone(),
            });
        }
        Ok(find_style_preset_candidate(&candidates, needle).cloned())
    }

    fn upsert_custom_style_preset_core<A, E>(
        &self,
        preset: CustomStylePreset,
        set_default: Option<bool>,
        expected_revision: u64,
        authorize_publish: A,
        run_test_hooks: bool,
    ) -> Result<(CustomStylePreset, PresetsSyncState), AuthorizedVaultError<E>>
    where
        A: FnOnce(StagedPresetsPublish<'_>) -> Result<Result<(), VaultError>, E>,
    {
        let mut saved: Option<CustomStylePreset> = None;
        let state = self.mutate_with_authorized_publish(
            expected_revision,
            |state| {
                let normalized_id_key = style_preset_key(&preset.id);
                let existing_index = state
                    .custom_style_presets
                    .iter()
                    .position(|existing| {
                        style_preset_key(&existing.id) == normalized_id_key
                    });
                let (id, name) = validate_custom_style_preset_meta(
                    &preset.id,
                    &preset.name,
                    &state.custom_style_presets,
                    existing_index.is_some(),
                )?;
                let stored_id = existing_index
                    .map(|index| state.custom_style_presets[index].id.clone())
                    .unwrap_or(id);
                let mut style = preset.style;
                style.name = None;
                let entry = CustomStylePreset {
                    id: stored_id.clone(),
                    name,
                    style,
                };
                if let Some(index) = existing_index {
                    state.custom_style_presets[index] = entry.clone();
                } else {
                    state.custom_style_presets.push(entry.clone());
                }
                match set_default {
                    Some(true) => {
                        state.default_style_preset_id = Some(stored_id);
                    }
                    Some(false) => {
                        if state
                            .default_style_preset_id
                            .as_deref()
                            .is_some_and(|default_id| {
                                style_preset_key(default_id) == style_preset_key(&stored_id)
                            })
                        {
                            state.default_style_preset_id = None;
                        }
                    }
                    None => {}
                }
                saved = Some(entry);
                Ok(())
            },
            authorize_publish,
            run_test_hooks,
        )?;
        let saved = saved.ok_or_else(|| {
            AuthorizedVaultError::Vault(VaultError::InvalidInput(
                "自定义样式预设保存失败：未生成结果".to_string(),
            ))
        })?;
        Ok((saved, state))
    }

    /// 新建或更新一套自定义 ASS 样式方案；
    /// `set_default` 为 `Some(true)` 时设为默认，为 `Some(false)` 时仅在本方案原为默认时清除默认标记，
    /// 为 `None` 时保持默认标记不变。
    pub fn upsert_custom_style_preset(
        &self,
        preset: CustomStylePreset,
        set_default: Option<bool>,
        expected_revision: u64,
    ) -> Result<(CustomStylePreset, PresetsSyncState), VaultError> {
        match self.upsert_custom_style_preset_core(
            preset,
            set_default,
            expected_revision,
            |publish| Ok::<_, std::convert::Infallible>(publish.commit()),
            false,
        ) {
            Ok(result) => Ok(result),
            Err(AuthorizedVaultError::Vault(err)) => Err(err),
            Err(AuthorizedVaultError::Rejected(never)) => match never {},
        }
    }

    /// 带外部鉴权发布闭包的自定义样式方案写入：锁、校验与临时文件暂存均在鉴权锁外完成，
    /// `authorize_publish` 仅包裹最后的原子重命名与内存状态提交。
    pub fn upsert_custom_style_preset_authorized<A, E>(
        &self,
        preset: CustomStylePreset,
        set_default: Option<bool>,
        expected_revision: u64,
        authorize_publish: A,
    ) -> Result<(CustomStylePreset, PresetsSyncState), AuthorizedVaultError<E>>
    where
        A: FnOnce(StagedPresetsPublish<'_>) -> Result<Result<(), VaultError>, E>,
    {
        self.upsert_custom_style_preset_core(
            preset,
            set_default,
            expected_revision,
            authorize_publish,
            true,
        )
    }

    fn delete_custom_style_preset_core<A, E>(
        &self,
        id: &str,
        expected_revision: u64,
        authorize_publish: A,
        run_test_hooks: bool,
    ) -> Result<(CustomStylePreset, PresetsSyncState), AuthorizedVaultError<E>>
    where
        A: FnOnce(StagedPresetsPublish<'_>) -> Result<Result<(), VaultError>, E>,
    {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Err(AuthorizedVaultError::Vault(VaultError::InvalidInput(
                "删除自定义样式预设必须提供 id".to_string(),
            )));
        }
        if is_builtin_style_preset_key(trimmed) {
            return Err(AuthorizedVaultError::Vault(VaultError::InvalidInput(
                format!("不能删除内置样式预设：{trimmed}"),
            )));
        }
        let mut removed: Option<CustomStylePreset> = None;
        let state = self.mutate_with_authorized_publish(
            expected_revision,
            |state| {
                let id_key = style_preset_key(trimmed);
                let index = state
                    .custom_style_presets
                    .iter()
                    .position(|preset| style_preset_key(&preset.id) == id_key)
                    .ok_or_else(|| {
                        VaultError::InvalidInput(format!("找不到自定义样式预设：{trimmed}"))
                    })?;
                let deleted = state.custom_style_presets.remove(index);
                if state
                    .default_style_preset_id
                    .as_deref()
                    .is_some_and(|default_id| {
                        style_preset_key(default_id) == style_preset_key(&deleted.id)
                    })
                {
                    state.default_style_preset_id = None;
                }
                removed = Some(deleted);
                Ok(())
            },
            authorize_publish,
            run_test_hooks,
        )?;
        let removed = removed.ok_or_else(|| {
            AuthorizedVaultError::Vault(VaultError::InvalidInput(
                "自定义样式预设删除失败：未生成结果".to_string(),
            ))
        })?;
        Ok((removed, state))
    }

    /// 删除指定自定义样式方案；禁止删除内置预设；删除默认方案时自动清空默认标记。
    pub fn delete_custom_style_preset(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<(CustomStylePreset, PresetsSyncState), VaultError> {
        match self.delete_custom_style_preset_core(
            id,
            expected_revision,
            |publish| Ok::<_, std::convert::Infallible>(publish.commit()),
            false,
        ) {
            Ok(result) => Ok(result),
            Err(AuthorizedVaultError::Vault(err)) => Err(err),
            Err(AuthorizedVaultError::Rejected(never)) => match never {},
        }
    }

    /// 带外部鉴权发布闭包的自定义样式方案删除：锁、校验与临时文件暂存均在鉴权锁外完成，
    /// `authorize_publish` 仅包裹最后的原子重命名与内存状态提交。
    pub fn delete_custom_style_preset_authorized<A, E>(
        &self,
        id: &str,
        expected_revision: u64,
        authorize_publish: A,
    ) -> Result<(CustomStylePreset, PresetsSyncState), AuthorizedVaultError<E>>
    where
        A: FnOnce(StagedPresetsPublish<'_>) -> Result<Result<(), VaultError>, E>,
    {
        self.delete_custom_style_preset_core(id, expected_revision, authorize_publish, true)
    }

    /// 将任意已存在的内置或自定义样式方案设为默认启动预设。
    pub fn set_default_style_preset(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<PresetsSyncState, VaultError> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Err(VaultError::InvalidInput(
                "设置默认样式预设必须提供 id".to_string(),
            ));
        }
        self.mutate_with(expected_revision, move |state| {
            let id_key = style_preset_key(trimmed);
            let canonical = canonical_builtin_style_preset_id(trimmed)
                .map(str::to_string)
                .or_else(|| {
                    state
                        .custom_style_presets
                        .iter()
                        .find(|preset| style_preset_key(&preset.id) == id_key)
                        .map(|preset| preset.id.clone())
                })
                .ok_or_else(|| {
                    VaultError::InvalidInput(format!("找不到样式预设：{trimmed}"))
                })?;
            state.default_style_preset_id = Some(canonical);
            Ok(())
        })
    }

    /// 内置翻译提示词预设 + 用户自定义模板合并列表。
    pub fn list_all_prompt_presets(&self) -> Result<Vec<TranslationPromptPreset>, VaultError> {
        let snapshot = self.load_snapshot()?;
        let mut presets: Vec<TranslationPromptPreset> =
            builtin_translation_prompt_presets().to_vec();
        for template in snapshot.custom_prompt_templates {
            let id = template.id.trim();
            if id.is_empty() {
                continue;
            }
            let name = {
                let trimmed = template.name.trim();
                if trimmed.is_empty() {
                    id.to_string()
                } else {
                    trimmed.to_string()
                }
            };
            if let Some(existing) = presets
                .iter_mut()
                .find(|preset| preset.id.eq_ignore_ascii_case(id))
            {
                // 用户修改内置模板时保留其内置分类与标记，仅覆盖用户可编辑字段。
                existing.name = name;
                existing.description = template.description;
                existing.content = template.content;
                continue;
            }
            presets.push(TranslationPromptPreset {
                id: id.to_string(),
                name,
                category: "自定义".to_string(),
                description: template.description,
                content: template.content,
                is_built_in: false,
            });
        }
        Ok(presets)
    }

    /// 按 id 或名称查找内置 / 自定义翻译提示词。
    pub fn find_prompt_preset(
        &self,
        id_or_name: &str,
    ) -> Result<Option<TranslationPromptPreset>, VaultError> {
        let needle = id_or_name.trim();
        if needle.is_empty() {
            return Ok(None);
        }
        let presets = self.list_all_prompt_presets()?;
        if let Some(found) = presets
            .iter()
            .find(|preset| preset.id.eq_ignore_ascii_case(needle))
        {
            return Ok(Some(found.clone()));
        }
        Ok(presets
            .iter()
            .find(|preset| preset.name.trim() == needle)
            .cloned())
    }

    pub fn list_glossaries(&self) -> Result<Vec<SyncedGlossary>, VaultError> {
        Ok(self.load_snapshot()?.glossaries)
    }

    pub fn find_glossary(&self, id_or_name: &str) -> Result<Option<SyncedGlossary>, VaultError> {
        let needle = id_or_name.trim();
        if needle.is_empty() {
            return Ok(None);
        }
        let glossaries = self.list_glossaries()?;
        if let Some(found) = glossaries
            .iter()
            .find(|glossary| glossary.id.eq_ignore_ascii_case(needle))
        {
            return Ok(Some(found.clone()));
        }
        Ok(glossaries
            .iter()
            .find(|glossary| {
                glossary.name.trim() == needle
                    || glossary.name.trim().eq_ignore_ascii_case(needle)
            })
            .cloned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::presets::find_ass_style_preset;
    use serde_json::{json, Value};

    fn sample_config(provider_id: &str, model: &str, api_key: &str) -> VaultLlmConfig {
        let preset = provider_preset(provider_id).expect("known provider");
        VaultLlmConfig {
            provider_id: preset.id.to_string(),
            api_url: preset.api_url.to_string(),
            api_key: api_key.to_string(),
            model: model.to_string(),
            temperature: 0.3,
            max_tokens: 2048,
            send_system_prompt: true,
            low_latency_mode: Some(true),
            stream_keep_alive: None,
        }
    }

    fn sample_profile(id: &str, name: &str, config: VaultLlmConfig) -> VaultLlmProfile {
        VaultLlmProfile {
            id: id.to_string(),
            name: name.to_string(),
            config,
        }
    }

    fn migrated_store() -> (tempfile::TempDir, LlmVaultStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = LlmVaultStore::new(dir.path());
        let state = store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![
                    sample_profile(
                        "p1",
                        "DeepSeek 主力",
                        sample_config("deepseek", "deepseek-chat", "sk-deepseek-secret"),
                    ),
                    sample_profile(
                        "p2",
                        "本地 Ollama",
                        sample_config("ollama", "qwen2.5:14b", ""),
                    ),
                ],
                cleaner_config: sample_config("openai", "gpt-4o-mini", "sk-cleaner-secret"),
            })
            .unwrap();
        assert_eq!(state.revision, 1);
        (dir, store)
    }

    fn assert_no_temp_files(dir: &Path) {
        assert!(!fs::read_dir(dir).unwrap().any(|entry| {
            entry
                .map(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
                .unwrap_or(false)
        }));
    }

    #[test]
    fn debug_redacts_api_keys_for_config_state_and_resolved() {
        let secret_marker = "unique_vault_secret_marker_91f2";
        let (_dir, store) = migrated_store();
        let state = store
            .save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", secret_marker),
                1,
            )
            .unwrap();

        let config = sample_config("deepseek", "deepseek-chat", secret_marker);
        let debug_config = format!("{config:?}");
        assert!(!debug_config.contains(secret_marker));
        assert!(debug_config.contains("[REDACTED]"));

        let debug_state = format!("{state:?}");
        assert!(!debug_state.contains(secret_marker));
        assert!(!debug_state.contains("sk-deepseek-secret"));
        assert!(debug_state.contains("[REDACTED]"));

        let debug_store = format!("{store:?}");
        assert!(!debug_store.contains(secret_marker));
        assert!(!debug_store.contains("sk-deepseek-secret"));

        let resolved = store
            .resolve_execution_config(VaultScope::Translation, Some("p1"))
            .unwrap();
        let debug_resolved = format!("{resolved:?}");
        assert!(!debug_resolved.contains("sk-deepseek-secret"));
        assert!(debug_resolved.contains("[REDACTED]"));
    }

    #[test]
    fn migrated_vault_file_is_0600_and_symlink_is_rejected() {
        let (dir, _store) = migrated_store();
        let vault_path = dir.path().join(VAULT_FILE_NAME);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&vault_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert_no_temp_files(dir.path());

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let dir = tempfile::tempdir().unwrap();
            let outside = dir.path().join("outside-vault.json");
            let sentinel = "{\"schemaVersion\":1,\"revision\":7,\"migrated\":true,\"activeTranslationProfileId\":\"x\",\"translationProfiles\":[],\"cleanerConfig\":{}}";
            fs::write(&outside, sentinel).unwrap();
            symlink(&outside, dir.path().join(VAULT_FILE_NAME)).unwrap();

            let store = LlmVaultStore::new(dir.path());
            assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
            assert!(matches!(
                store.load_desktop_snapshot(),
                Err(VaultError::Corrupt(_))
            ));
            assert!(matches!(
                store.resolve_execution_config(VaultScope::Translation, None),
                Err(VaultError::Corrupt(_))
            ));
            assert!(matches!(
                store.migrate_from_frontend(VaultMigrationPayload {
                    active_translation_profile_id: "p1".to_string(),
                    translation_profiles: vec![sample_profile(
                        "p1",
                        "p",
                        sample_config("deepseek", "deepseek-chat", "sk-x"),
                    )],
                    cleaner_config: sample_config("deepseek", "deepseek-chat", "sk-y"),
                }),
                Err(VaultError::Corrupt(_))
            ));
            assert_eq!(fs::read_to_string(&outside).unwrap(), sentinel);
            assert!(fs::symlink_metadata(dir.path().join(VAULT_FILE_NAME))
                .unwrap()
                .file_type()
                .is_symlink());
        }
    }

    #[test]
    fn revision_is_monotonic_and_stale_expected_revision_conflicts() {
        let (_dir, store) = migrated_store();
        let conflict = store
            .save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", "sk-new"),
                0,
            )
            .unwrap_err();
        assert_eq!(
            conflict,
            VaultError::RevisionConflict { current: 1 }
        );

        // 首次迁移幂等：revision 不变。
        let idempotent = store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "other".to_string(),
                translation_profiles: vec![sample_profile(
                    "other",
                    "other",
                    sample_config("openai", "gpt-4o-mini", "sk-other"),
                )],
                cleaner_config: sample_config("openai", "gpt-4o-mini", "sk-other"),
            })
            .unwrap();
        assert_eq!(idempotent.revision, 1);
        assert_eq!(idempotent.active_translation_profile_id, "p1");

        let saved = store
            .save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", "sk-new"),
                1,
            )
            .unwrap();
        assert_eq!(saved.revision, 2);

        let saved = store
            .save_translation_store(
                "p2",
                saved.translation_profiles.clone(),
                2,
            )
            .unwrap();
        assert_eq!(saved.revision, 3);
        let saved = store
            .clear_api_key(VaultScope::Cleaner, None, 3)
            .unwrap();
        assert_eq!(saved.revision, 4);

        let conflict = store
            .clear_api_key(VaultScope::Cleaner, None, 3)
            .unwrap_err();
        assert_eq!(
            conflict,
            VaultError::RevisionConflict { current: 4 }
        );
    }

    #[test]
    fn clear_api_key_removes_key_from_memory_and_disk_permanently() {
        let (dir, store) = migrated_store();
        let translation_secret = "sk-deepseek-secret";
        let cleaner_secret = "sk-cleaner-secret";
        let vault_path = dir.path().join(VAULT_FILE_NAME);
        let raw = fs::read_to_string(&vault_path).unwrap();
        assert!(raw.contains(translation_secret));
        assert!(raw.contains(cleaner_secret));

        let state = store
            .clear_api_key(
                VaultScope::Translation,
                Some("p1"),
                1,
            )
            .unwrap();
        assert_eq!(state.revision, 2);
        assert_eq!(state.translation_profiles[0].config.api_key, "");
        let raw = fs::read_to_string(&vault_path).unwrap();
        assert!(!raw.contains(translation_secret));
        assert!(raw.contains(cleaner_secret));

        let resolved = store
            .resolve_execution_config(VaultScope::Translation, Some("p1"))
            .unwrap_err();
        assert!(matches!(resolved, VaultError::MissingApiKey { .. }));

        let state = store
            .clear_api_key(VaultScope::Cleaner, None, 2)
            .unwrap();
        assert_eq!(state.revision, 3);
        assert_eq!(state.cleaner_config.api_key, "");
        let raw = fs::read_to_string(&vault_path).unwrap();
        assert!(!raw.contains(cleaner_secret));
        assert!(!raw.contains(translation_secret));

        // 重新加载后仍然为空，不出现残留密钥。
        let reloaded = LlmVaultStore::new(dir.path());
        let snapshot = reloaded.load_desktop_snapshot().unwrap();
        assert_eq!(snapshot.revision, 3);
        assert_eq!(snapshot.translation_profiles[0].config.api_key, "");
        assert_eq!(snapshot.cleaner_config.api_key, "");
        assert_no_temp_files(dir.path());
    }

    #[test]
    fn corrupt_or_unknown_schema_fails_closed_without_overwriting_file() {
        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join(VAULT_FILE_NAME);
        let corrupt_content = "{not valid json";
        fs::write(&vault_path, corrupt_content).unwrap();

        let store = LlmVaultStore::new(dir.path());
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert!(matches!(
            store.load_desktop_snapshot(),
            Err(VaultError::Corrupt(_))
        ));
        assert!(matches!(
            store.list_sanitized_profiles(),
            Err(VaultError::Corrupt(_))
        ));
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Cleaner, None),
            Err(VaultError::Corrupt(_))
        ));
        assert!(matches!(
            store.migrate_from_frontend(VaultMigrationPayload::default()),
            Err(VaultError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&vault_path).unwrap(), corrupt_content);
        assert_no_temp_files(dir.path());

        let unknown_schema = serde_json::json!({
            "schemaVersion": 99,
            "revision": 1,
            "migrated": true,
            "activeTranslationProfileId": "p1",
            "translationProfiles": [],
            "cleanerConfig": {
                "providerId": "deepseek",
                "apiUrl": "https://api.deepseek.com/v1/chat/completions",
                "apiKey": "sk-should-not-leak",
                "model": "deepseek-chat",
                "temperature": 0.3,
                "maxTokens": 0,
                "sendSystemPrompt": true
            }
        })
        .to_string();
        fs::write(&vault_path, &unknown_schema).unwrap();
        let store = LlmVaultStore::new(dir.path());
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Cleaner, None),
            Err(VaultError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&vault_path).unwrap(), unknown_schema);

        // 只有显式恢复调用才允许覆盖损坏文件。
        let recovered = store
            .recover_from_corrupt(VaultState {
                schema_version: VAULT_SCHEMA_VERSION,
                revision: 5,
                migrated: true,
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![sample_profile(
                    "p1",
                    "Restored",
                    sample_config("ollama", "qwen2.5:14b", ""),
                )],
                cleaner_config: sample_config("lmstudio", "local-model", ""),
            })
            .unwrap();
        assert_eq!(recovered.revision, 6);
        assert_eq!(store.load_health(), VaultLoadHealth::Ready);
        assert_eq!(fs::read_to_string(&vault_path).unwrap().contains("sk-should-not-leak"), false);
    }

    #[test]
    fn sanitized_view_contains_zero_api_key_or_api_url() {
        let (_dir, store) = migrated_store();
        let view = store.list_sanitized_profiles().unwrap();
        assert!(view.ready);
        assert_eq!(view.revision, 1);
        assert_eq!(view.active_translation_profile_id, "p1");
        assert_eq!(view.profiles.len(), 2);
        assert!(view.profiles[0].is_active);
        assert!(view.profiles[0].has_api_key);
        assert!(!view.profiles[1].is_active);
        assert!(!view.profiles[1].has_api_key);
        assert_eq!(view.profiles[0].scope, "translation");
        assert_eq!(view.cleaner.scope, "cleaner");
        assert!(view.cleaner.has_api_key);
        assert!(view.cleaner.is_active);

        let json = serde_json::to_value(&view).unwrap();
        let text = serde_json::to_string(&view).unwrap();
        assert!(!text.contains("sk-deepseek-secret"));
        assert!(!text.contains("sk-cleaner-secret"));
        assert!(!text.contains("api.deepseek.com"));
        assert!(!text.contains("api.openai.com"));
        assert!(json.get("apiKey").is_none());
        assert!(json.get("apiUrl").is_none());

        let top_keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            top_keys,
            vec![
                "activeTranslationProfileId",
                "cleaner",
                "profiles",
                "ready",
                "revision"
            ]
        );

        let expected_item_keys = vec![
            "hasApiKey",
            "id",
            "isActive",
            "model",
            "name",
            "providerId",
            "scope",
        ];
        for item in json["profiles"].as_array().unwrap() {
            let mut keys: Vec<&str> = item
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            keys.sort_unstable();
            assert_eq!(keys, expected_item_keys);
            assert!(item.get("apiKey").is_none());
            assert!(item.get("apiUrl").is_none());
        }
        let mut cleaner_keys: Vec<&str> = json["cleaner"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        cleaner_keys.sort_unstable();
        assert_eq!(cleaner_keys, expected_item_keys);
    }

    #[test]
    fn resolve_execution_config_fails_closed_and_allows_local_empty_keys() {
        let dir = tempfile::tempdir().unwrap();
        let store = LlmVaultStore::new(dir.path());
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Translation, None),
            Err(VaultError::NotMigrated)
        ));
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Cleaner, None),
            Err(VaultError::NotMigrated)
        ));
        let sanitized = store.list_sanitized_profiles().unwrap();
        assert!(!sanitized.ready);
        assert!(sanitized.profiles.is_empty());

        let state = store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "cloud".to_string(),
                translation_profiles: vec![
                    sample_profile(
                        "cloud",
                        "云端缺密钥",
                        sample_config("deepseek", "deepseek-chat", ""),
                    ),
                    sample_profile(
                        "ollama",
                        "本地 Ollama",
                        sample_config("ollama", "qwen2.5:14b", ""),
                    ),
                    sample_profile(
                        "lmstudio",
                        "本地 LM Studio",
                        sample_config("lmstudio", "local-model", ""),
                    ),
                    sample_profile(
                        "gemini",
                        "Gemini 云端",
                        sample_config("gemini", "gemini-2.5-flash", "gemini-key"),
                    ),
                ],
                cleaner_config: sample_config("openai", "gpt-4o-mini", ""),
            })
            .unwrap();
        assert_eq!(state.revision, 1);

        // 云端方案缺 Key 必须失败关闭。
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Translation, None),
            Err(VaultError::MissingApiKey { .. })
        ));
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Translation, Some("cloud")),
            Err(VaultError::MissingApiKey { .. })
        ));
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Cleaner, None),
            Err(VaultError::MissingApiKey { .. })
        ));

        // 本地 provider 允许空 Key。
        let ollama = store
            .resolve_execution_config(VaultScope::Translation, Some("ollama"))
            .unwrap();
        assert_eq!(ollama.provider_id, "ollama");
        assert_eq!(ollama.api_key, "");
        let lmstudio = store
            .resolve_execution_config(VaultScope::Translation, Some("本地 LM Studio"))
            .unwrap();
        assert_eq!(lmstudio.provider_id, "lmstudio");
        let gemini = store
            .resolve_execution_config(VaultScope::Translation, Some("Gemini 云端"))
            .unwrap();
        assert_eq!(gemini.api_key, "gemini-key");

        // 云端 Key 补齐后正常解析。
        let state = store
            .save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", "sk-cleaner"),
                1,
            )
            .unwrap();
        let resolved_cleaner = store
            .resolve_execution_config(VaultScope::Cleaner, None)
            .unwrap();
        assert_eq!(resolved_cleaner.api_key, "sk-cleaner");
        assert_eq!(resolved_cleaner.revision, state.revision);

        // 不存在的方案必须明确报错。
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Translation, Some("missing")),
            Err(VaultError::ProfileNotFound(_))
        ));
    }

    #[test]
    fn cleaner_execution_config_resolves_profiles_and_never_silently_falls_back() {
        let (_dir, store) = migrated_store();

        let default_cleaner = store
            .resolve_execution_config(VaultScope::Cleaner, None)
            .unwrap();
        assert_eq!(default_cleaner.scope, VaultScope::Cleaner);
        assert_eq!(default_cleaner.profile_id, None);
        assert_eq!(
            default_cleaner.profile_name.as_deref(),
            Some("清理页 AI 审阅")
        );
        assert_eq!(default_cleaner.model, "gpt-4o-mini");
        assert_eq!(default_cleaner.provider_id, "openai");

        for selector in [
            None,
            Some("   "),
            Some("cleaner"),
            Some(" Cleaner "),
            Some("清理页 AI 审阅"),
        ] {
            let resolved = store
                .resolve_execution_config(VaultScope::Cleaner, selector)
                .unwrap();
            assert_eq!(resolved.scope, VaultScope::Cleaner);
            assert_eq!(resolved.profile_id, None);
            assert_eq!(resolved.profile_name.as_deref(), Some("清理页 AI 审阅"), "{selector:?}");
            assert_eq!(resolved.model, "gpt-4o-mini", "{selector:?}");
            assert_eq!(resolved.api_key, "sk-cleaner-secret", "{selector:?}");
        }

        let by_id = store
            .resolve_execution_config(VaultScope::Cleaner, Some("p1"))
            .unwrap();
        assert_eq!(by_id.scope, VaultScope::Cleaner);
        assert_eq!(by_id.profile_id.as_deref(), Some("p1"));
        assert_eq!(by_id.profile_name.as_deref(), Some("DeepSeek 主力"));
        assert_eq!(by_id.model, "deepseek-chat");
        assert_eq!(by_id.api_key, "sk-deepseek-secret");

        let by_name = store
            .resolve_execution_config(VaultScope::Cleaner, Some("本地 Ollama"))
            .unwrap();
        assert_eq!(by_name.scope, VaultScope::Cleaner);
        assert_eq!(by_name.profile_id.as_deref(), Some("p2"));
        assert_eq!(by_name.profile_name.as_deref(), Some("本地 Ollama"));
        assert_eq!(by_name.provider_id, "ollama");
        assert_eq!(by_name.model, "qwen2.5:14b");

        let missing = store.resolve_execution_config(VaultScope::Cleaner, Some("nonexistent"));
        assert!(matches!(
            missing,
            Err(VaultError::ProfileNotFound(ref needle)) if needle == "nonexistent"
        ));
    }

    #[test]
    fn duplicate_exact_profile_names_error_in_both_list_orders() {
        for reverse in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let store = LlmVaultStore::new(dir.path());
            let p1 = sample_profile(
                "p1",
                "Local",
                sample_config("deepseek", "model-p1", "sk-p1"),
            );
            let p2 = sample_profile(
                "p2",
                "Local",
                sample_config("deepseek", "model-p2", "sk-p2"),
            );
            let profiles = if reverse { vec![p2, p1] } else { vec![p1, p2] };
            store
                .migrate_from_frontend(VaultMigrationPayload {
                    active_translation_profile_id: "p1".to_string(),
                    translation_profiles: profiles,
                    cleaner_config: sample_config("openai", "gpt-cleaner", "sk-cleaner"),
                })
                .unwrap();

            for scope in [VaultScope::Translation, VaultScope::Cleaner] {
                let ambiguous = store.resolve_execution_config(scope, Some(" Local "));
                assert!(
                    matches!(
                        ambiguous,
                        Err(VaultError::InvalidInput(ref message))
                            if message.contains("不唯一") && message.contains("Local")
                    ),
                    "reverse={reverse}, scope={scope:?}: {ambiguous:?}"
                );
            }

            for scope in [VaultScope::Translation, VaultScope::Cleaner] {
                let by_id = store.resolve_execution_config(scope, Some("P2")).unwrap();
                assert_eq!(by_id.profile_id.as_deref(), Some("p2"));
                assert_eq!(by_id.profile_name.as_deref(), Some("Local"));
                assert_eq!(by_id.model, "model-p2");
            }
        }
    }

    #[test]
    fn case_variant_profile_names_use_exact_match_then_unique_ci_ambiguity() {
        let dir = tempfile::tempdir().unwrap();
        let store = LlmVaultStore::new(dir.path());
        store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![
                    sample_profile(
                        "p1",
                        "Local",
                        sample_config("deepseek", "model-p1", "sk-p1"),
                    ),
                    sample_profile(
                        "p2",
                        "LOCAL",
                        sample_config("deepseek", "model-p2", "sk-p2"),
                    ),
                ],
                cleaner_config: sample_config("openai", "gpt-cleaner", "sk-cleaner"),
            })
            .unwrap();

        for scope in [VaultScope::Translation, VaultScope::Cleaner] {
            let p1 = store.resolve_execution_config(scope, Some("Local")).unwrap();
            assert_eq!(p1.profile_id.as_deref(), Some("p1"));
            let p2 = store.resolve_execution_config(scope, Some("LOCAL")).unwrap();
            assert_eq!(p2.profile_id.as_deref(), Some("p2"));
            let ambiguous = store.resolve_execution_config(scope, Some("local"));
            assert!(
                matches!(
                    ambiguous,
                    Err(VaultError::InvalidInput(ref message))
                        if message.contains("不唯一") && message.contains("local")
                ),
                "scope={scope:?}: {ambiguous:?}"
            );
        }
    }

    #[test]
    fn presets_store_persists_monotonic_revision_and_merges_presets() {
        let dir = tempfile::tempdir().unwrap();
        let store = AppPresetsStore::new(dir.path());
        assert_eq!(store.load_snapshot().unwrap().revision, 0);
        assert_eq!(store.load_health(), VaultLoadHealth::Missing);

        // 初始仅含内置样式预设（4 套）。
        let initial_styles = store.list_all_style_presets().unwrap();
        assert_eq!(initial_styles.len(), 4);
        assert!(store.find_style_preset("custom").unwrap().is_none());
        assert_eq!(store.list_all_prompt_presets().unwrap().len(), 6);
        assert!(store.list_glossaries().unwrap().is_empty());

        let custom_prompt = CustomPromptTemplate {
            id: "my-custom-prompt".to_string(),
            name: "我的风格".to_string(),
            description: "custom".to_string(),
            content: "请用简洁中文翻译。".to_string(),
        };
        let glossary = SyncedGlossary {
            id: "g1".to_string(),
            name: "人名表".to_string(),
            content: "Alice=爱丽丝".to_string(),
        };
        let custom_style = find_ass_style_preset("default").unwrap().clone();
        let payload = PresetsSyncPayload {
            custom_prompt_templates: vec![custom_prompt.clone()],
            glossaries: vec![glossary.clone()],
            cleaner_custom_prompt: Some("清理提示词".to_string()),
            custom_ass_style: Some(custom_style.clone()),
            custom_style_presets: None,
            default_style_preset_id: None,
        };
        let saved = store.replace_payload(payload.clone(), 0).unwrap();
        assert_eq!(saved.revision, 1);
        assert!(saved.custom_ass_style.is_none());
        assert_eq!(saved.custom_style_presets.len(), 1);
        assert_eq!(saved.custom_style_presets[0].id, "custom");
        assert_eq!(saved.custom_style_presets[0].name, "自定义");
        assert_eq!(saved.custom_style_presets[0].style, custom_style);

        let file = dir.path().join(APP_PRESETS_SYNC_FILE_NAME);
        assert!(file.is_file());
        let raw: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(raw["revision"], 1);
        assert_eq!(raw["customPromptTemplates"][0]["id"], "my-custom-prompt");
        assert_eq!(raw["glossaries"][0]["name"], "人名表");
        assert_eq!(raw["cleanerCustomPrompt"], "清理提示词");
        assert!(raw.get("customAssStyle").is_none());
        assert!(raw["customStylePresets"][0]["style"].is_object());
        assert_eq!(raw["customStylePresets"][0]["id"], "custom");

        // revision 单调递增与冲突检测。
        assert_eq!(
            store.replace_payload(payload.clone(), 0).unwrap_err(),
            VaultError::RevisionConflict { current: 1 }
        );
        let saved = store
            .save_cleaner_custom_prompt(Some("第二版".to_string()), 1)
            .unwrap();
        assert_eq!(saved.revision, 2);
        assert_eq!(saved.cleaner_custom_prompt.as_deref(), Some("第二版"));
        assert_eq!(saved.custom_prompt_templates, vec![custom_prompt.clone()]);
        assert_eq!(saved.glossaries, vec![glossary.clone()]);

        // 合并查询：内置 + 自定义，按 id 或名称。
        let styles = store.list_all_style_presets().unwrap();
        assert_eq!(styles.len(), 5);
        assert_eq!(
            store.find_style_preset("custom").unwrap(),
            Some(custom_style.clone())
        );
        assert_eq!(
            store.find_style_preset("自定义").unwrap(),
            Some(custom_style)
        );
        assert_eq!(
            store.find_style_preset("大字号").unwrap().unwrap().zh.font_size,
            38.0
        );

        let prompts = store.list_all_prompt_presets().unwrap();
        assert_eq!(prompts.len(), 7);
        assert_eq!(
            store
                .find_prompt_preset("my-custom-prompt")
                .unwrap()
                .unwrap()
                .name,
            "我的风格"
        );
        assert_eq!(
            store
                .find_prompt_preset("我的风格")
                .unwrap()
                .unwrap()
                .content,
            "请用简洁中文翻译。"
        );
        assert_eq!(
            store
                .find_prompt_preset("欧美电影")
                .unwrap()
                .unwrap()
                .id,
            "western-movie"
        );

        assert_eq!(store.list_glossaries().unwrap(), vec![glossary.clone()]);
        assert_eq!(
            store.find_glossary("g1").unwrap(),
            Some(glossary.clone())
        );
        assert_eq!(
            store.find_glossary("人名表").unwrap(),
            Some(glossary)
        );
        assert!(store.find_glossary("missing").unwrap().is_none());

        // 重新加载后数据完全保留。
        let reloaded = AppPresetsStore::new(dir.path());
        assert_eq!(reloaded.load_health(), VaultLoadHealth::Ready);
        let snapshot = reloaded.load_snapshot().unwrap();
        assert_eq!(snapshot.revision, 2);
        assert_eq!(snapshot.cleaner_custom_prompt.as_deref(), Some("第二版"));
        assert_eq!(snapshot.custom_prompt_templates, vec![custom_prompt]);
        assert_eq!(snapshot.glossaries.len(), 1);
        assert!(snapshot.custom_ass_style.is_none());
        assert_eq!(snapshot.custom_style_presets.len(), 1);
        assert_eq!(snapshot.custom_style_presets[0].id, "custom");
        assert_no_temp_files(dir.path());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn presets_store_corrupt_file_fails_closed_without_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(APP_PRESETS_SYNC_FILE_NAME);
        fs::write(&file, "not-json").unwrap();
        let store = AppPresetsStore::new(dir.path());
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert!(matches!(
            store.list_all_prompt_presets(),
            Err(VaultError::Corrupt(_))
        ));
        assert!(matches!(
            store.replace_payload(PresetsSyncPayload::default(), 0),
            Err(VaultError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&file).unwrap(), "not-json");
        assert_no_temp_files(dir.path());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_data_dir_and_parent_are_rejected_without_touching_target() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let root = tempfile::tempdir().unwrap();
        let real_dir = root.path().join("real-data");
        fs::create_dir(&real_dir).unwrap();
        let real_store = LlmVaultStore::new(&real_dir);
        real_store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![sample_profile(
                    "p1",
                    "Real",
                    sample_config("deepseek", "deepseek-chat", "sk-real-secret"),
                )],
                cleaner_config: sample_config("openai", "gpt-4o-mini", "sk-cleaner"),
            })
            .unwrap();
        let real_vault = real_dir.join(VAULT_FILE_NAME);
        fs::set_permissions(&real_vault, fs::Permissions::from_mode(0o640)).unwrap();
        let original_content = fs::read_to_string(&real_vault).unwrap();

        let linked_data_dir = root.path().join("linked-data");
        symlink(&real_dir, &linked_data_dir).unwrap();
        let store = LlmVaultStore::new(&linked_data_dir);
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert!(matches!(
            store.load_desktop_snapshot(),
            Err(VaultError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&real_vault).unwrap(), original_content);
        let mode = fs::metadata(&real_vault).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o640);
        assert_no_temp_files(&real_dir);

        // 父目录链中存在符号链接时，写入失败且目标目录保持为空。
        let empty_target = root.path().join("empty-target");
        fs::create_dir(&empty_target).unwrap();
        let linked_parent = root.path().join("linked-parent");
        symlink(&empty_target, &linked_parent).unwrap();
        let nested_data_dir = linked_parent.join("nested-data");
        let store = LlmVaultStore::new(&nested_data_dir);
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        let result = store.migrate_from_frontend(VaultMigrationPayload {
            active_translation_profile_id: "p1".to_string(),
            translation_profiles: vec![sample_profile(
                "p1",
                "Should Fail",
                sample_config("deepseek", "deepseek-chat", "sk-x"),
            )],
            cleaner_config: sample_config("openai", "gpt-4o-mini", "sk-y"),
        });
        assert!(matches!(result, Err(VaultError::Corrupt(_))));
        assert_eq!(fs::read_dir(&empty_target).unwrap().count(), 0);

        // `link/../data` 不得通过弹出 `link` 绕过符号链接检查。
        let dotdot_data = root.path().join("data");
        fs::create_dir(&dotdot_data).unwrap();
        let dotdot_store = LlmVaultStore::new(&dotdot_data);
        dotdot_store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![sample_profile(
                    "p1",
                    "DotDot Target",
                    sample_config("deepseek", "deepseek-chat", "sk-dotdot"),
                )],
                cleaner_config: sample_config("openai", "gpt-4o-mini", "sk-dotdot-cleaner"),
            })
            .unwrap();
        let dotdot_vault = dotdot_data.join(VAULT_FILE_NAME);
        fs::set_permissions(&dotdot_vault, fs::Permissions::from_mode(0o640)).unwrap();
        let dotdot_content = fs::read_to_string(&dotdot_vault).unwrap();
        let dotdot_link = root.path().join("dotdot-link");
        symlink(&empty_target, &dotdot_link).unwrap();
        let skipped = dotdot_link.join("..").join("data");
        let store = LlmVaultStore::new(&skipped);
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert_eq!(fs::read_to_string(&dotdot_vault).unwrap(), dotdot_content);
        let mode = fs::metadata(&dotdot_vault).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o640);

        // 已 Ready 的 store 在 commit 前祖先目录被替换为符号链接：失败且不创建目标文件、内存 revision 不变。
        let moving_parent = root.path().join("moving-parent");
        let moved_parent = root.path().join("moving-parent-renamed");
        let moving_data_dir = moving_parent.join("data");
        fs::create_dir_all(&moving_data_dir).unwrap();
        let moving_store = LlmVaultStore::new(&moving_data_dir);
        moving_store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![sample_profile(
                    "p1",
                    "Moving",
                    sample_config("deepseek", "deepseek-chat", "sk-moving"),
                )],
                cleaner_config: sample_config("openai", "gpt-4o-mini", "sk-old-cleaner"),
            })
            .unwrap();
        fs::rename(&moving_parent, &moved_parent).unwrap();
        let swap_target = root.path().join("swap-target");
        fs::create_dir(&swap_target).unwrap();
        symlink(&swap_target, &moving_parent).unwrap();
        let err = moving_store
            .save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", "sk-new-secret"),
                1,
            )
            .unwrap_err();
        assert!(matches!(err, VaultError::Corrupt(_)));
        assert_eq!(fs::read_dir(&swap_target).unwrap().count(), 0);
        let snapshot = moving_store.load_desktop_snapshot().unwrap();
        assert_eq!(snapshot.revision, 1);
        assert_eq!(snapshot.cleaner_config.api_key, "sk-old-cleaner");
        let moved_vault =
            fs::read_to_string(moved_parent.join("data").join(VAULT_FILE_NAME)).unwrap();
        assert!(!moved_vault.contains("sk-new-secret"));
    }

    #[test]
    fn corrupt_errors_and_debug_never_leak_keys_or_url_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join(VAULT_FILE_NAME);
        let sentinel = "sentinel_secret_9f3a_query_token";
        let malformed = serde_json::json!({
            "schemaVersion": sentinel,
            "revision": 1,
            "migrated": true,
            "activeTranslationProfileId": "p1",
            "translationProfiles": [{
                "id": "p1",
                "name": "Profile",
                "config": {
                    "providerId": "deepseek",
                    "apiUrl": "https://api.deepseek.com/v1/chat/completions",
                    "apiKey": sentinel,
                    "model": "deepseek-chat",
                    "temperature": 0.3,
                    "maxTokens": 0,
                    "sendSystemPrompt": true
                }
            }],
            "cleanerConfig": {
                "providerId": "openai",
                "apiUrl": "https://api.openai.com/v1/chat/completions",
                "apiKey": sentinel,
                "model": "gpt-4o-mini",
                "temperature": 0.3,
                "maxTokens": 0,
                "sendSystemPrompt": true
            }
        })
        .to_string();
        fs::write(&vault_path, &malformed).unwrap();

        let store = LlmVaultStore::new(dir.path());
        let health = store.load_health();
        assert!(matches!(health, VaultLoadHealth::Corrupt(_)));
        let debug_health = format!("{health:?}");
        assert!(!debug_health.contains(sentinel));
        let err = store.load_desktop_snapshot().unwrap_err();
        assert!(!err.to_string().contains(sentinel));
        assert!(!format!("{err:?}").contains(sentinel));
        let debug_store = format!("{store:?}");
        assert!(!debug_store.contains(sentinel));
        assert_eq!(fs::read_to_string(&vault_path).unwrap(), malformed);

        // 合法配置：apiUrl 查询参数中的密钥 & 完整 URL 出现在 profile name 时均不得回显。
        let valid_dir = tempfile::tempdir().unwrap();
        let store = LlmVaultStore::new(valid_dir.path());
        let full_url =
            format!("https://api.example.com/v1/chat/completions?api_key={sentinel}");
        let mut config = sample_config("custom", "gpt-4o-mini", "sk-other-secret");
        config.api_url = full_url.clone();
        let state = store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![
                    sample_profile(
                        "p1",
                        &format!("接口 {full_url} 密钥 {sentinel}"),
                        config,
                    ),
                    sample_profile(
                        "p2",
                        "正常方案",
                        sample_config("ollama", "qwen2.5:14b", ""),
                    ),
                ],
                cleaner_config: sample_config("lmstudio", "local-model", ""),
            })
            .unwrap();

        let debug_config = format!("{:?}", state.translation_profiles[0].config);
        assert!(!debug_config.contains(sentinel));
        assert!(!debug_config.contains("api.example.com"));
        assert!(debug_config.contains("[REDACTED]"));

        let debug_state = format!("{state:?}");
        assert!(!debug_state.contains(sentinel));
        assert!(!debug_state.contains("api.example.com"));
        let debug_store = format!("{store:?}");
        assert!(!debug_store.contains(sentinel));
        assert!(!debug_store.contains("api.example.com"));

        let resolved = store
            .resolve_execution_config(VaultScope::Translation, Some("p1"))
            .unwrap();
        let debug_resolved = format!("{resolved:?}");
        assert!(!debug_resolved.contains(sentinel));
        assert!(!debug_resolved.contains("api.example.com"));

        let view = store.list_sanitized_profiles().unwrap();
        let json = serde_json::to_value(&view).unwrap();
        let text = serde_json::to_string(&view).unwrap();
        assert!(!text.contains(sentinel));
        assert!(!text.contains("api.example.com"));
        assert_eq!(json["profiles"][0]["name"], "[REDACTED]");
        assert!(json["profiles"][0]["hasApiKey"].as_bool().unwrap());
        assert_eq!(json["profiles"][1]["name"], "正常方案");
        assert_eq!(json["profiles"][1]["model"], "qwen2.5:14b");
        assert!(!json["profiles"][1]["hasApiKey"].as_bool().unwrap());

        // 百分号编码查询参数（含 fragment）与 model/name 同时出现解码后的密钥。
        let encoded_dir = tempfile::tempdir().unwrap();
        let encoded_store = LlmVaultStore::new(encoded_dir.path());
        let decoded_secret = "sentinel-secret";
        let encoded_url = "https://example.test/v1?token=sentinel%2Dsecret#section";
        let mut encoded_config =
            sample_config("custom", &format!("model-{decoded_secret}"), "sk-other-secret");
        encoded_config.api_url = encoded_url.to_string();
        encoded_store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![sample_profile(
                    "p1",
                    &format!("名称-{decoded_secret}"),
                    encoded_config,
                )],
                cleaner_config: sample_config("lmstudio", "local-model", ""),
            })
            .unwrap();
        let encoded_snapshot = encoded_store.load_desktop_snapshot().unwrap();
        let encoded_debug_config =
            format!("{:?}", encoded_snapshot.translation_profiles[0].config);
        assert!(!encoded_debug_config.contains(decoded_secret));
        assert!(!encoded_debug_config.contains("sentinel%2Dsecret"));
        let encoded_view = encoded_store.list_sanitized_profiles().unwrap();
        let encoded_json = serde_json::to_string(&encoded_view).unwrap();
        assert!(!encoded_json.contains(decoded_secret));
        assert!(!encoded_json.contains("sentinel%2Dsecret"));
        assert!(!encoded_json.contains("example.test"));

        let standalone_secret = "standalone_api_key_sentinel_7c1f";
        let standalone = VaultLlmConfig {
            provider_id: "deepseek".to_string(),
            api_url: "https://api.deepseek.com/v1/chat/completions".to_string(),
            api_key: standalone_secret.to_string(),
            model: format!("model-{standalone_secret}"),
            temperature: 0.3,
            max_tokens: 0,
            send_system_prompt: true,
            low_latency_mode: None,
            stream_keep_alive: None,
        };
        let standalone_debug = format!("{standalone:?}");
        assert!(!standalone_debug.contains(standalone_secret));
        assert!(standalone_debug.contains("[REDACTED]"));
    }

    #[test]
    fn post_rename_dir_sync_failure_keeps_memory_and_disk_consistent() {
        let (dir, store) = migrated_store();
        let vault_path = dir.path().join(VAULT_FILE_NAME);
        arm_dir_sync_failure_for_test();
        let err = store
            .clear_api_key(VaultScope::Translation, Some("p1"), 1)
            .unwrap_err();
        assert!(matches!(err, VaultError::DurabilityUnconfirmed(_)));

        let disk: Value =
            serde_json::from_str(&fs::read_to_string(&vault_path).unwrap()).unwrap();
        assert_eq!(disk["revision"], 2);
        assert_eq!(disk["translationProfiles"][0]["config"]["apiKey"], "");

        let snapshot = store.load_desktop_snapshot().unwrap();
        assert_eq!(snapshot.revision, 2);
        assert_eq!(snapshot.translation_profiles[0].config.api_key, "");
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Translation, Some("p1")),
            Err(VaultError::MissingApiKey { .. })
        ));
        let stale = store
            .save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", "sk-new"),
                1,
            )
            .unwrap_err();
        assert_eq!(
            stale,
            VaultError::RevisionConflict { current: 2 }
        );

        let presets_dir = tempfile::tempdir().unwrap();
        let presets = AppPresetsStore::new(presets_dir.path());
        let initial = presets
            .replace_payload(PresetsSyncPayload::default(), 0)
            .unwrap();
        assert_eq!(initial.revision, 1);
        arm_dir_sync_failure_for_test();
        let err = presets
            .save_cleaner_custom_prompt(Some("新提示词".to_string()), 1)
            .unwrap_err();
        assert!(matches!(err, VaultError::DurabilityUnconfirmed(_)));

        let presets_file = presets_dir.path().join(APP_PRESETS_SYNC_FILE_NAME);
        let disk: Value =
            serde_json::from_str(&fs::read_to_string(&presets_file).unwrap()).unwrap();
        assert_eq!(disk["revision"], 2);
        assert_eq!(disk["cleanerCustomPrompt"], "新提示词");

        let snapshot = presets.load_snapshot().unwrap();
        assert_eq!(snapshot.revision, 2);
        assert_eq!(snapshot.cleaner_custom_prompt.as_deref(), Some("新提示词"));
        let stale = presets
            .save_cleaner_custom_prompt(Some("旧 revision".to_string()), 1)
            .unwrap_err();
        assert_eq!(
            stale,
            VaultError::RevisionConflict { current: 2 }
        );
    }

    #[test]
    fn injected_dir_sync_failure_is_isolated_per_thread() {
        let (dir_a, store_a) = migrated_store();
        let (dir_b, store_b) = migrated_store();
        arm_dir_sync_failure_for_test();

        let (store_b, result_b) = std::thread::spawn(move || {
            let result = store_b.save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", "sk-thread-b"),
                1,
            );
            (store_b, result)
        })
        .join()
        .unwrap();
        let saved_b = result_b.unwrap();
        assert_eq!(saved_b.revision, 2);
        assert_eq!(
            store_b.load_desktop_snapshot().unwrap().revision,
            2
        );
        let disk_b: Value = serde_json::from_str(
            &fs::read_to_string(dir_b.path().join(VAULT_FILE_NAME)).unwrap(),
        )
        .unwrap();
        assert_eq!(disk_b["revision"], 2);

        let err_a = store_a
            .save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", "sk-thread-a"),
                1,
            )
            .unwrap_err();
        assert!(matches!(err_a, VaultError::DurabilityUnconfirmed(_)));
        let snapshot_a = store_a.load_desktop_snapshot().unwrap();
        assert_eq!(snapshot_a.revision, 2);
        assert_eq!(snapshot_a.cleaner_config.api_key, "sk-thread-a");
        let disk_a: Value = serde_json::from_str(
            &fs::read_to_string(dir_a.path().join(VAULT_FILE_NAME)).unwrap(),
        )
        .unwrap();
        assert_eq!(disk_a["revision"], 2);
        assert_eq!(disk_a["cleanerConfig"]["apiKey"], "sk-thread-a");
        let retry = store_a
            .save_cleaner_config(
                sample_config("openai", "gpt-4o-mini", "sk-retry"),
                1,
            )
            .unwrap_err();
        assert_eq!(
            retry,
            VaultError::RevisionConflict { current: 2 }
        );
    }

    #[test]
    fn loaded_migrated_vault_validates_profile_invariants() {
        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join(VAULT_FILE_NAME);

        let profile_json = |id: &str| {
            serde_json::json!({
                "id": id,
                "name": "Local",
                "config": {
                    "providerId": "ollama",
                    "apiKey": "",
                    "model": "qwen2.5:14b"
                }
            })
        };
        let missing_active = serde_json::json!({
            "schemaVersion": VAULT_SCHEMA_VERSION,
            "revision": 3,
            "migrated": true,
            "activeTranslationProfileId": "missing",
            "translationProfiles": [profile_json("p1")],
            "cleanerConfig": {
                "providerId": "lmstudio",
                "apiKey": "",
                "model": "local-model"
            }
        })
        .to_string();
        fs::write(&vault_path, &missing_active).unwrap();
        let store = LlmVaultStore::new(dir.path());
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Translation, None),
            Err(VaultError::Corrupt(_))
        ));
        assert!(matches!(
            store.migrate_from_frontend(VaultMigrationPayload::default()),
            Err(VaultError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&vault_path).unwrap(), missing_active);

        let duplicate_ids = serde_json::json!({
            "schemaVersion": VAULT_SCHEMA_VERSION,
            "revision": 3,
            "migrated": true,
            "activeTranslationProfileId": "p1",
            "translationProfiles": [profile_json("p1"), profile_json("P1")],
            "cleanerConfig": {
                "providerId": "lmstudio",
                "apiKey": "",
                "model": "local-model"
            }
        })
        .to_string();
        fs::write(&vault_path, &duplicate_ids).unwrap();
        let store = LlmVaultStore::new(dir.path());
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Translation, None),
            Err(VaultError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&vault_path).unwrap(), duplicate_ids);

        let untrimmed_profile_id = serde_json::json!({
            "schemaVersion": VAULT_SCHEMA_VERSION,
            "revision": 3,
            "migrated": true,
            "activeTranslationProfileId": "p2",
            "translationProfiles": [
                {
                    "id": "a",
                    "name": "p2",
                    "config": {
                        "providerId": "ollama",
                        "apiKey": "",
                        "model": "qwen2.5:14b"
                    }
                },
                {
                    "id": " p2 ",
                    "name": "B",
                    "config": {
                        "providerId": "lmstudio",
                        "apiKey": "",
                        "model": "local-model"
                    }
                }
            ],
            "cleanerConfig": {
                "providerId": "lmstudio",
                "apiKey": "",
                "model": "local-model"
            }
        })
        .to_string();
        fs::write(&vault_path, &untrimmed_profile_id).unwrap();
        let store = LlmVaultStore::new(dir.path());
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert!(matches!(
            store.load_desktop_snapshot(),
            Err(VaultError::Corrupt(_))
        ));
        assert!(matches!(
            store.resolve_execution_config(VaultScope::Translation, None),
            Err(VaultError::Corrupt(_))
        ));
        assert!(matches!(
            store.migrate_from_frontend(VaultMigrationPayload::default()),
            Err(VaultError::Corrupt(_))
        ));
        assert_eq!(
            fs::read_to_string(&vault_path).unwrap(),
            untrimmed_profile_id
        );

        let untrimmed_active_id = serde_json::json!({
            "schemaVersion": VAULT_SCHEMA_VERSION,
            "revision": 3,
            "migrated": true,
            "activeTranslationProfileId": " p2 ",
            "translationProfiles": [profile_json("p2")],
            "cleanerConfig": {
                "providerId": "lmstudio",
                "apiKey": "",
                "model": "local-model"
            }
        })
        .to_string();
        fs::write(&vault_path, &untrimmed_active_id).unwrap();
        let store = LlmVaultStore::new(dir.path());
        assert!(matches!(store.load_health(), VaultLoadHealth::Corrupt(_)));
        assert_eq!(
            fs::read_to_string(&vault_path).unwrap(),
            untrimmed_active_id
        );

        let valid = serde_json::json!({
            "schemaVersion": VAULT_SCHEMA_VERSION,
            "revision": 3,
            "migrated": true,
            "activeTranslationProfileId": "p1",
            "translationProfiles": [profile_json("p1")],
            "cleanerConfig": {
                "providerId": "lmstudio",
                "apiKey": "",
                "model": "local-model"
            }
        })
        .to_string();
        fs::write(&vault_path, &valid).unwrap();
        let store = LlmVaultStore::new(dir.path());
        assert_eq!(store.load_health(), VaultLoadHealth::Ready);
        let resolved = store
            .resolve_execution_config(VaultScope::Translation, None)
            .unwrap();
        assert_eq!(resolved.profile_id.as_deref(), Some("p1"));
        assert_eq!(resolved.provider_id, "ollama");
    }

    #[test]
    fn exact_id_lookup_is_not_shadowed_by_earlier_name_matches() {
        let dir = tempfile::tempdir().unwrap();
        let presets = AppPresetsStore::new(dir.path());
        let custom_prompt = CustomPromptTemplate {
            id: "欧美电影".to_string(),
            name: "我的模板".to_string(),
            description: "custom".to_string(),
            content: "自定义内容".to_string(),
        };
        presets
            .save_custom_prompt_templates(vec![custom_prompt], 0)
            .unwrap();

        let found = presets
            .find_prompt_preset("欧美电影")
            .unwrap()
            .unwrap();
        assert_eq!(found.id, "欧美电影");
        assert_eq!(found.name, "我的模板");
        assert_eq!(found.content, "自定义内容");
        assert!(!found.is_built_in);
        let builtin = presets
            .find_prompt_preset("western-movie")
            .unwrap()
            .unwrap();
        assert_eq!(builtin.name, "欧美电影");
        assert!(builtin.is_built_in);
        assert_eq!(
            presets
                .find_prompt_preset("我的模板")
                .unwrap()
                .unwrap()
                .id,
            "欧美电影"
        );

        let glossary_name_shadow = SyncedGlossary {
            id: "g1".to_string(),
            name: "target-name".to_string(),
            content: "one".to_string(),
        };
        let glossary_exact_id = SyncedGlossary {
            id: "target-name".to_string(),
            name: "other".to_string(),
            content: "two".to_string(),
        };
        presets
            .save_glossaries(vec![glossary_name_shadow, glossary_exact_id], 1)
            .unwrap();
        let found_glossary = presets.find_glossary("target-name").unwrap().unwrap();
        assert_eq!(found_glossary.id, "target-name");
        assert_eq!(found_glossary.content, "two");

        let vault_dir = tempfile::tempdir().unwrap();
        let store = LlmVaultStore::new(vault_dir.path());
        let profile_a = sample_profile(
            "a",
            "p2",
            sample_config("ollama", "qwen2.5:14b", ""),
        );
        let profile_b = sample_profile(
            "p2",
            "方案 B",
            sample_config("lmstudio", "local-model", ""),
        );
        store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p2".to_string(),
                translation_profiles: vec![profile_a.clone(), profile_b.clone()],
                cleaner_config: sample_config("lmstudio", "local-model", ""),
            })
            .unwrap();

        let resolved = store
            .resolve_execution_config(VaultScope::Translation, Some("p2"))
            .unwrap();
        assert_eq!(resolved.profile_id.as_deref(), Some("p2"));
        assert_eq!(resolved.provider_id, "lmstudio");
        let default_resolved = store
            .resolve_execution_config(VaultScope::Translation, None)
            .unwrap();
        assert_eq!(default_resolved.profile_id.as_deref(), Some("p2"));

        store
            .save_translation_store(
                "p2",
                vec![profile_b, profile_a],
                1,
            )
            .unwrap();
        let resolved = store
            .resolve_execution_config(VaultScope::Translation, Some("p2"))
            .unwrap();
        assert_eq!(resolved.profile_id.as_deref(), Some("p2"));
        assert_eq!(resolved.provider_id, "lmstudio");

        // ASS 样式预设查找：某候选名称与另一候选 ID 相同时，精确 ID 必须胜出。
        let custom_style = find_ass_style_preset("default").unwrap().clone();
        presets
            .save_custom_ass_style(Some(custom_style.clone()), 2)
            .unwrap();
        assert_eq!(
            presets.find_style_preset("custom").unwrap(),
            Some(custom_style.clone())
        );
        assert_eq!(
            presets.find_style_preset("大字号").unwrap().unwrap().zh.font_size,
            38.0
        );
        let mut style_b = custom_style.clone();
        style_b.zh.font_size = 99.0;
        let style_candidates = vec![
            StylePresetCandidate {
                id: "candidate-name".to_string(),
                names: vec!["other-id".to_string()],
                preset: custom_style,
            },
            StylePresetCandidate {
                id: "other-id".to_string(),
                names: vec!["candidate-name".to_string()],
                preset: style_b,
            },
        ];
        assert_eq!(
            find_style_preset_candidate(&style_candidates, "other-id")
                .unwrap()
                .zh
                .font_size,
            99.0
        );
    }

    fn sample_custom_style_preset(id: &str, name: &str) -> CustomStylePreset {
        CustomStylePreset {
            id: id.to_string(),
            name: name.to_string(),
            style: find_ass_style_preset("default").unwrap().clone(),
        }
    }

    #[test]
    fn legacy_custom_ass_style_auto_migrates_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(APP_PRESETS_SYNC_FILE_NAME);
        let mut legacy = find_ass_style_preset("default").unwrap().clone();
        legacy.name = Some("  我的旧样式  ".to_string());
        legacy.margin_v = 44;
        let raw = json!({
            "revision": 4,
            "customPromptTemplates": [],
            "glossaries": [],
            "customAssStyle": legacy,
        });
        fs::write(&file, serde_json::to_string(&raw).unwrap()).unwrap();

        let store = AppPresetsStore::new(dir.path());
        assert_eq!(store.load_health(), VaultLoadHealth::Ready);
        let snapshot = store.load_snapshot().unwrap();
        assert_eq!(snapshot.revision, 4);
        assert!(snapshot.custom_ass_style.is_none());
        assert_eq!(snapshot.custom_style_presets.len(), 1);
        let migrated = &snapshot.custom_style_presets[0];
        assert_eq!(migrated.id, "custom");
        assert_eq!(migrated.name, "我的旧样式");
        assert!(migrated.style.name.is_none());
        assert_eq!(migrated.style.margin_v, 44);

        let entries = store.list_style_preset_entries().unwrap();
        assert_eq!(entries.len(), 5);
        let ids: Vec<&str> = entries.iter().map(|entry| entry.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["default", "cinematic", "large", "box", "custom"]
        );
        assert!(entries[0].is_default);
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.is_default)
                .count(),
            1
        );
        let custom_entry = entries.last().unwrap();
        assert!(!custom_entry.built_in);
        assert!(!custom_entry.is_default);
        assert_eq!(custom_entry.name, "我的旧样式");

        assert_eq!(
            store.find_style_preset("custom").unwrap().unwrap(),
            migrated.style
        );
        assert_eq!(
            store.find_style_preset("我的旧样式").unwrap().unwrap(),
            migrated.style
        );
        // 旧版兼容别名：`id == "custom"` 且名称不是「自定义」时仍可按「自定义」查找。
        assert_eq!(
            store.find_style_preset("自定义").unwrap().unwrap(),
            migrated.style
        );

        // 下次写盘时仅保留新格式，不再写回 legacy 字段。
        let saved = store
            .save_cleaner_custom_prompt(Some("新提示词".to_string()), 4)
            .unwrap();
        assert_eq!(saved.revision, 5);
        let written: Value =
            serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert!(written.get("customAssStyle").is_none());
        assert_eq!(written["customStylePresets"][0]["id"], "custom");
        assert_eq!(written["customStylePresets"][0]["name"], "我的旧样式");
        assert_eq!(written["customStylePresets"][0]["style"]["marginV"], 44);

        // 旧版无名样式迁移时回退为「自定义」，并规范化默认预设 ID。
        let dir2 = tempfile::tempdir().unwrap();
        let file2 = dir2.path().join(APP_PRESETS_SYNC_FILE_NAME);
        let raw2 = json!({
            "revision": 1,
            "defaultStylePresetId": " CUSTOM ",
            "customAssStyle": find_ass_style_preset("box").unwrap().clone(),
        });
        fs::write(&file2, serde_json::to_string(&raw2).unwrap()).unwrap();
        let store2 = AppPresetsStore::new(dir2.path());
        assert_eq!(store2.load_health(), VaultLoadHealth::Ready);
        let snapshot2 = store2.load_snapshot().unwrap();
        assert_eq!(snapshot2.revision, 1);
        assert_eq!(snapshot2.default_style_preset_id.as_deref(), Some("custom"));
        assert_eq!(snapshot2.custom_style_presets.len(), 1);
        assert_eq!(snapshot2.custom_style_presets[0].id, "custom");
        assert_eq!(snapshot2.custom_style_presets[0].name, "自定义");
        assert!(snapshot2.custom_style_presets[0].style.name.is_none());
        let entries2 = store2.list_style_preset_entries().unwrap();
        assert_eq!(
            entries2
                .iter()
                .filter(|entry| entry.is_default)
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["custom"]
        );

        // 旧版自定义名称非法（内置名冲突 / 超长）时回退为「自定义」，不得判为 Corrupt。
        for bad_name in ["默认".to_string(), "名".repeat(65)] {
            let dir3 = tempfile::tempdir().unwrap();
            let file3 = dir3.path().join(APP_PRESETS_SYNC_FILE_NAME);
            let mut legacy_bad = find_ass_style_preset("box").unwrap().clone();
            legacy_bad.name = Some(bad_name);
            legacy_bad.margin_v = 46;
            let raw3 = json!({
                "revision": 2,
                "customAssStyle": legacy_bad,
            });
            let raw3_text = serde_json::to_string(&raw3).unwrap();
            fs::write(&file3, &raw3_text).unwrap();

            let store3 = AppPresetsStore::new(dir3.path());
            assert_eq!(store3.load_health(), VaultLoadHealth::Ready);
            let snapshot3 = store3.load_snapshot().unwrap();
            assert_eq!(snapshot3.revision, 2);
            assert!(snapshot3.custom_ass_style.is_none());
            assert_eq!(snapshot3.custom_style_presets.len(), 1);
            let migrated3 = &snapshot3.custom_style_presets[0];
            assert_eq!(migrated3.id, "custom");
            assert_eq!(migrated3.name, "自定义");
            assert!(migrated3.style.name.is_none());
            assert_eq!(migrated3.style.margin_v, 46);
            assert_eq!(
                store3.find_style_preset("custom").unwrap().unwrap(),
                migrated3.style
            );
            assert_eq!(
                store3.find_style_preset("自定义").unwrap().unwrap(),
                migrated3.style
            );
            assert_eq!(fs::read_to_string(&file3).unwrap(), raw3_text);
            assert_no_temp_files(dir3.path());
        }
    }

    #[test]
    fn removed_harmony_default_style_preset_id_falls_back_to_default_on_load() {
        for removed_default in ["cinema_4k_harmony", "cinema_1080p_harmony"] {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join(APP_PRESETS_SYNC_FILE_NAME);
            let mut first = sample_custom_style_preset("p1", "我的方案");
            first.style.margin_v = 61;
            let second = sample_custom_style_preset("p2", "第二个方案");
            let raw = json!({
                "revision": 7,
                "defaultStylePresetId": removed_default,
                "customStylePresets": [
                    serde_json::to_value(&first).unwrap(),
                    serde_json::to_value(&second).unwrap(),
                ],
            });
            fs::write(&file, serde_json::to_string(&raw).unwrap()).unwrap();

            let store = AppPresetsStore::new(dir.path());
            assert_eq!(
                store.load_health(),
                VaultLoadHealth::Ready,
                "removed_default={removed_default}"
            );
            let snapshot = store.load_snapshot().unwrap();
            assert_eq!(snapshot.revision, 7);
            assert_eq!(snapshot.default_style_preset_id, None);
            assert_eq!(snapshot.custom_style_presets.len(), 2);
            assert_eq!(snapshot.custom_style_presets[0].id, "p1");
            assert_eq!(snapshot.custom_style_presets[0].name, "我的方案");
            assert_eq!(snapshot.custom_style_presets[0].style.margin_v, 61);
            assert_eq!(snapshot.custom_style_presets[1].id, "p2");
            assert_eq!(snapshot.custom_style_presets[1].name, "第二个方案");

            let entries = store.list_style_preset_entries().unwrap();
            let ids: Vec<&str> = entries.iter().map(|entry| entry.id.as_str()).collect();
            assert_eq!(
                ids,
                vec!["default", "cinematic", "large", "box", "p1", "p2"]
            );
            assert_eq!(
                entries
                    .iter()
                    .filter(|entry| entry.is_default)
                    .map(|entry| entry.id.as_str())
                    .collect::<Vec<_>>(),
                vec!["default"]
            );
            assert_eq!(
                store.find_style_preset("我的方案").unwrap().unwrap().margin_v,
                61
            );
            assert_eq!(
                store
                    .find_style_preset("第二个方案")
                    .unwrap()
                    .unwrap(),
                second.style
            );
            assert_no_temp_files(dir.path());
        }
    }

    #[test]
    fn disk_load_rejects_conflicting_custom_style_preset_metadata() {
        let style_value =
            serde_json::to_value(find_ass_style_preset("default").unwrap().clone()).unwrap();
        for (first, second) in [
            (("p1", "Alpha"), (" P1 ", "Beta")),
            (("p1", "Local"), ("p2", " local ")),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join(APP_PRESETS_SYNC_FILE_NAME);
            let raw = json!({
                "revision": 5,
                "customStylePresets": [
                    {
                        "id": first.0,
                        "name": first.1,
                        "style": style_value.clone(),
                    },
                    {
                        "id": second.0,
                        "name": second.1,
                        "style": style_value.clone(),
                    },
                ],
            });
            let raw_text = serde_json::to_string(&raw).unwrap();
            fs::write(&file, &raw_text).unwrap();

            let store = AppPresetsStore::new(dir.path());
            assert!(
                matches!(store.load_health(), VaultLoadHealth::Corrupt(_)),
                "case {first:?} / {second:?}"
            );
            assert!(matches!(
                store.load_snapshot(),
                Err(VaultError::Corrupt(_))
            ));
            assert!(matches!(
                store.list_style_preset_entries(),
                Err(VaultError::Corrupt(_))
            ));
            assert!(matches!(
                store.replace_payload(PresetsSyncPayload::default(), 5),
                Err(VaultError::Corrupt(_))
            ));
            assert!(matches!(
                store.save_custom_ass_style(None, 5),
                Err(VaultError::Corrupt(_))
            ));
            assert_eq!(fs::read_to_string(&file).unwrap(), raw_text);
            assert_no_temp_files(dir.path());
        }
    }

    #[test]
    fn multiple_custom_style_presets_crud_and_lookup() {
        let dir = tempfile::tempdir().unwrap();
        let store = AppPresetsStore::new(dir.path());

        let base = find_ass_style_preset("default").unwrap().clone();
        let mut first = sample_custom_style_preset("p1", "4K 影院双语");
        first.style = base.clone();
        let (saved_first, state) = store
            .upsert_custom_style_preset(first, None, 0)
            .unwrap();
        assert_eq!(state.revision, 1);
        assert_eq!(saved_first.id, "p1");
        assert_eq!(saved_first.name, "4K 影院双语");
        assert!(saved_first.style.name.is_none());

        let second = sample_custom_style_preset("p2", "1080p 影院双语");
        let (_, state) = store
            .upsert_custom_style_preset(second, None, 1)
            .unwrap();
        assert_eq!(state.revision, 2);
        let ids: Vec<&str> = state
            .custom_style_presets
            .iter()
            .map(|preset| preset.id.as_str())
            .collect();
        assert_eq!(ids, vec!["p1", "p2"]);

        // 更新已有方案：保留顺序并同时设为默认。
        let mut updated_first = sample_custom_style_preset("p1", "4K 影院双语");
        updated_first.style.margin_v = 99;
        updated_first.style.primary_margin_v = Some(120);
        let (saved_update, state) = store
            .upsert_custom_style_preset(updated_first, Some(true), 2)
            .unwrap();
        assert_eq!(state.revision, 3);
        assert_eq!(saved_update.style.margin_v, 99);
        assert_eq!(state.default_style_preset_id.as_deref(), Some("p1"));
        let ids: Vec<&str> = state
            .custom_style_presets
            .iter()
            .map(|preset| preset.id.as_str())
            .collect();
        assert_eq!(ids, vec!["p1", "p2"]);

        let entries = store.list_style_preset_entries().unwrap();
        assert_eq!(entries.len(), 6);
        let ids: Vec<&str> = entries.iter().map(|entry| entry.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["default", "cinematic", "large", "box", "p1", "p2"]
        );
        assert!(entries
            .iter()
            .filter(|entry| entry.is_default)
            .map(|entry| entry.id.as_str())
            .eq(["p1"]));
        assert!(entries[4].built_in == false && entries[5].built_in == false);
        assert_eq!(entries[4].name, "4K 影院双语");
        assert_eq!(entries[4].preset.margin_v, 99);

        // 重复名称 / 内置 ID 或名称 / 非法 ID / 空名称 / 超长字段必须拒绝。
        let before = store.load_snapshot().unwrap();
        for invalid in [
            sample_custom_style_preset("p3", "1080p 影院双语"),
            sample_custom_style_preset("p3", "4K 影院双语"),
            sample_custom_style_preset("default", "新方案"),
            sample_custom_style_preset("DEFAULT", "新方案"),
            sample_custom_style_preset("p3", "默认"),
            sample_custom_style_preset("p3", "电影感"),
            sample_custom_style_preset("p3", "自定义"),
            sample_custom_style_preset("p3", "default"),
            sample_custom_style_preset("bad id", "新方案"),
            sample_custom_style_preset("bad.id", "新方案"),
            sample_custom_style_preset(&"a".repeat(65), "新方案"),
            sample_custom_style_preset("p3", "   "),
            sample_custom_style_preset("p3", &"名".repeat(65)),
        ] {
            let err = store
                .upsert_custom_style_preset(invalid, None, before.revision)
                .unwrap_err();
            assert!(
                matches!(err, VaultError::InvalidInput(_)),
                "unexpected error: {err:?}"
            );
        }
        assert_eq!(store.load_snapshot().unwrap(), before);

        // 设置默认：内置 ID 规范化大小写；自定义 ID 大小写不敏感并回写规范 ID。
        let state = store
            .set_default_style_preset("CINEMATIC", 3)
            .unwrap();
        assert_eq!(state.revision, 4);
        assert_eq!(state.default_style_preset_id.as_deref(), Some("cinematic"));
        let entries = store.list_style_preset_entries().unwrap();
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.is_default)
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["cinematic"]
        );

        let state = store.set_default_style_preset("P2", 4).unwrap();
        assert_eq!(state.revision, 5);
        assert_eq!(state.default_style_preset_id.as_deref(), Some("p2"));
        assert!(matches!(
            store.set_default_style_preset("missing", 5),
            Err(VaultError::InvalidInput(_))
        ));

        // 内置/不存在不可删除。
        for id in ["default", "CINEMATIC", "默认", "missing"] {
            assert!(matches!(
                store.delete_custom_style_preset(id, 5),
                Err(VaultError::InvalidInput(_))
            ));
        }
        // 删除当前默认自定义方案后自动回退内置 default。
        let (removed, state) = store.delete_custom_style_preset("P2", 5).unwrap();
        assert_eq!(removed.id, "p2");
        assert_eq!(state.revision, 6);
        assert_eq!(state.default_style_preset_id, None);
        let entries = store.list_style_preset_entries().unwrap();
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.is_default)
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["default"]
        );

        // 内置与多个自定义方案按 ID / 中文展示名 / 名称查找。
        assert_eq!(
            store.find_style_preset("大字号").unwrap().unwrap().zh.font_size,
            38.0
        );
        // 已移除的鸿蒙内置预设不再可查。
        assert!(store.find_style_preset("cinema_4k_harmony").unwrap().is_none());
        assert!(store
            .find_style_preset("cinema_1080p_harmony")
            .unwrap()
            .is_none());
        assert!(store
            .find_style_preset("4K 影院双语（鸿蒙）")
            .unwrap()
            .is_none());
        assert!(store
            .find_style_preset("1080p 影院双语（鸿蒙）")
            .unwrap()
            .is_none());
        assert_eq!(
            store.find_style_preset("P1").unwrap().unwrap().margin_v,
            99
        );
        assert_eq!(
            store.find_style_preset("4K 影院双语").unwrap().unwrap().margin_v,
            99
        );
        assert!(store.find_style_preset("p2").unwrap().is_none());
        assert!(store.find_style_preset("1080p 影院双语").unwrap().is_none());

        let (removed, state) = store.delete_custom_style_preset("p1", 6).unwrap();
        assert_eq!(removed.id, "p1");
        assert_eq!(state.revision, 7);
        assert!(state.custom_style_presets.is_empty());
        assert!(store.find_style_preset("custom").unwrap().is_none());

        // 交叉冲突反例 1：p1 名称占用未来 p2 的 ID。
        let dir_cross = tempfile::tempdir().unwrap();
        let store_cross = AppPresetsStore::new(dir_cross.path());
        let mut p1_named_p2 = sample_custom_style_preset("p1", "P2");
        p1_named_p2.style.margin_v = 47;
        store_cross
            .upsert_custom_style_preset(p1_named_p2, None, 0)
            .unwrap();
        let mut p2_named_plan = sample_custom_style_preset("p2", "方案二");
        p2_named_plan.style.margin_v = 88;
        assert!(matches!(
            store_cross.upsert_custom_style_preset(p2_named_plan, None, 1),
            Err(VaultError::InvalidInput(_))
        ));
        let snapshot_cross = store_cross.load_snapshot().unwrap();
        assert_eq!(snapshot_cross.revision, 1);
        assert_eq!(snapshot_cross.custom_style_presets.len(), 1);
        let found_p2 = store_cross.find_style_preset("P2").unwrap().unwrap();
        assert_eq!(found_p2.margin_v, 47);
        assert_eq!(
            store_cross.find_style_preset("p2").unwrap().unwrap().margin_v,
            47
        );

        // 交叉冲突反例 1（逆序）：先保存 (p2, "方案二")，再保存 (p1, "P2") 必须拒绝。
        let dir_cross_rev = tempfile::tempdir().unwrap();
        let store_cross_rev = AppPresetsStore::new(dir_cross_rev.path());
        let mut p2_first = sample_custom_style_preset("p2", "方案二");
        p2_first.style.margin_v = 60;
        store_cross_rev
            .upsert_custom_style_preset(p2_first, None, 0)
            .unwrap();
        let mut p1_second = sample_custom_style_preset("p1", "P2");
        p1_second.style.margin_v = 47;
        assert!(matches!(
            store_cross_rev.upsert_custom_style_preset(p1_second, None, 1),
            Err(VaultError::InvalidInput(_))
        ));
        let snapshot_cross_rev = store_cross_rev.load_snapshot().unwrap();
        assert_eq!(snapshot_cross_rev.revision, 1);
        assert_eq!(snapshot_cross_rev.custom_style_presets.len(), 1);
        assert_eq!(snapshot_cross_rev.custom_style_presets[0].id, "p2");
        assert_eq!(
            store_cross_rev
                .find_style_preset("P2")
                .unwrap()
                .unwrap()
                .margin_v,
            60
        );

        // 交叉冲突反例 2：保留别名「自定义」仅允许 id=custom 使用。
        let dir_alias = tempfile::tempdir().unwrap();
        let store_alias = AppPresetsStore::new(dir_alias.path());
        let mut custom_night = sample_custom_style_preset("custom", "夜间");
        custom_night.style.margin_v = 51;
        store_alias
            .upsert_custom_style_preset(custom_night, None, 0)
            .unwrap();
        let mut p2_alias = sample_custom_style_preset("p2", "自定义");
        p2_alias.style.margin_v = 52;
        assert!(matches!(
            store_alias.upsert_custom_style_preset(p2_alias, None, 1),
            Err(VaultError::InvalidInput(_))
        ));
        assert_eq!(store_alias.load_snapshot().unwrap().revision, 1);
        assert_eq!(
            store_alias.find_style_preset("自定义").unwrap().unwrap().margin_v,
            51
        );
        assert_eq!(
            store_alias.find_style_preset("夜间").unwrap().unwrap().margin_v,
            51
        );

        // 逆序：即使 custom 尚不存在，其他 id 也不能占用「自定义」别名。
        let dir_alias_rev = tempfile::tempdir().unwrap();
        let store_alias_rev = AppPresetsStore::new(dir_alias_rev.path());
        assert!(matches!(
            store_alias_rev.upsert_custom_style_preset(
                sample_custom_style_preset("p2", "自定义"),
                None,
                0,
            ),
            Err(VaultError::InvalidInput(_))
        ));
        let snapshot_alias_rev = store_alias_rev.load_snapshot().unwrap();
        assert_eq!(snapshot_alias_rev.revision, 0);
        assert!(snapshot_alias_rev.custom_style_presets.is_empty());

        assert_no_temp_files(dir.path());
        assert_no_temp_files(dir_cross.path());
        assert_no_temp_files(dir_cross_rev.path());
        assert_no_temp_files(dir_alias.path());
        assert_no_temp_files(dir_alias_rev.path());
    }

    #[test]
    fn replace_payload_supports_multi_presets_clear_and_legacy_fallback() {
        // A: Some(list) 为权威列表，包含 Some(vec![]) 清空。
        let dir = tempfile::tempdir().unwrap();
        let store = AppPresetsStore::new(dir.path());
        let mut first = sample_custom_style_preset("p1", "方案一");
        first.style.name = Some("忽略内嵌名称".to_string());
        let second = sample_custom_style_preset("p2", "方案二");
        let payload = PresetsSyncPayload {
            custom_prompt_templates: Vec::new(),
            glossaries: Vec::new(),
            cleaner_custom_prompt: None,
            custom_ass_style: Some(find_ass_style_preset("box").unwrap().clone()),
            custom_style_presets: Some(vec![first.clone(), second.clone()]),
            default_style_preset_id: Some("P2".to_string()),
        };
        let saved = store.replace_payload(payload, 0).unwrap();
        assert_eq!(saved.revision, 1);
        assert!(saved.custom_ass_style.is_none());
        assert_eq!(saved.custom_style_presets.len(), 2);
        assert_eq!(saved.custom_style_presets[0].id, "p1");
        assert!(saved.custom_style_presets[0].style.name.is_none());
        assert_eq!(saved.custom_style_presets[1].name, "方案二");
        assert_eq!(saved.default_style_preset_id.as_deref(), Some("p2"));

        let cleared = store
            .replace_payload(
                PresetsSyncPayload {
                    custom_style_presets: Some(Vec::new()),
                    default_style_preset_id: None,
                    ..PresetsSyncPayload::default()
                },
                1,
            )
            .unwrap();
        assert_eq!(cleared.revision, 2);
        assert!(cleared.custom_style_presets.is_empty());
        assert_eq!(cleared.default_style_preset_id, None);
        let entries = store.list_style_preset_entries().unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.is_default)
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["default"]
        );

        // B: legacy payload（customStylePresets=None）只增删 custom，不覆盖其他自定义方案。
        let dir2 = tempfile::tempdir().unwrap();
        let store2 = AppPresetsStore::new(dir2.path());
        let legacy_style = find_ass_style_preset("large").unwrap().clone();
        let state = store2
            .replace_payload(
                PresetsSyncPayload {
                    custom_style_presets: Some(vec![
                        sample_custom_style_preset("p1", "方案一"),
                        sample_custom_style_preset("p2", "方案二"),
                    ]),
                    default_style_preset_id: Some("p2".to_string()),
                    ..PresetsSyncPayload::default()
                },
                0,
            )
            .unwrap();
        assert_eq!(state.revision, 1);
        assert_eq!(state.default_style_preset_id.as_deref(), Some("p2"));

        // B1: legacy customAssStyle=None 不得清掉 p1/p2 与默认 p2。
        let state = store2
            .replace_payload(PresetsSyncPayload::default(), 1)
            .unwrap();
        assert_eq!(state.revision, 2);
        assert!(state.custom_ass_style.is_none());
        assert_eq!(
            state
                .custom_style_presets
                .iter()
                .map(|preset| preset.id.as_str())
                .collect::<Vec<_>>(),
            vec!["p1", "p2"]
        );
        assert_eq!(state.default_style_preset_id.as_deref(), Some("p2"));

        // B2: legacy customAssStyle=Some 只追加 custom，保留 p1/p2 与默认 p2。
        let mut legacy_with_name = legacy_style.clone();
        legacy_with_name.name = Some(" 旧版自定义 ".to_string());
        let state = store2
            .replace_payload(
                PresetsSyncPayload {
                    custom_ass_style: Some(legacy_with_name),
                    ..PresetsSyncPayload::default()
                },
                2,
            )
            .unwrap();
        assert_eq!(state.revision, 3);
        assert!(state.custom_ass_style.is_none());
        assert_eq!(
            state
                .custom_style_presets
                .iter()
                .map(|preset| preset.id.as_str())
                .collect::<Vec<_>>(),
            vec!["p1", "p2", "custom"]
        );
        assert_eq!(
            state.custom_style_presets[2].name,
            "旧版自定义"
        );
        assert!(state.custom_style_presets[2].style.name.is_none());
        assert_eq!(state.custom_style_presets[2].style, legacy_style);
        assert_eq!(state.default_style_preset_id.as_deref(), Some("p2"));

        // B3: 权威多方案列表 Some(vec![]) 仍必须清空全部自定义方案。
        let state = store2
            .replace_payload(
                PresetsSyncPayload {
                    custom_style_presets: Some(Vec::new()),
                    ..PresetsSyncPayload::default()
                },
                3,
            )
            .unwrap();
        assert_eq!(state.revision, 4);
        assert!(state.custom_style_presets.is_empty());
        assert_eq!(state.default_style_preset_id, None);

        // B4: 旧载荷删除被设为默认的 custom 后，保留 p1/p2 并清空默认标记。
        let dir2_extra = tempfile::tempdir().unwrap();
        let store2_extra = AppPresetsStore::new(dir2_extra.path());
        let state = store2_extra
            .replace_payload(
                PresetsSyncPayload {
                    custom_style_presets: Some(vec![
                        sample_custom_style_preset("p1", "方案一"),
                        sample_custom_style_preset("p2", "方案二"),
                    ]),
                    default_style_preset_id: Some("p2".to_string()),
                    ..PresetsSyncPayload::default()
                },
                0,
            )
            .unwrap();
        assert_eq!(state.revision, 1);
        let (_, state) = store2_extra
            .upsert_custom_style_preset(
                sample_custom_style_preset("custom", "临时默认"),
                Some(true),
                1,
            )
            .unwrap();
        assert_eq!(state.revision, 2);
        assert_eq!(state.default_style_preset_id.as_deref(), Some("custom"));
        let state = store2_extra
            .replace_payload(PresetsSyncPayload::default(), 2)
            .unwrap();
        assert_eq!(state.revision, 3);
        assert_eq!(
            state
                .custom_style_presets
                .iter()
                .map(|preset| preset.id.as_str())
                .collect::<Vec<_>>(),
            vec!["p1", "p2"]
        );
        assert_eq!(state.default_style_preset_id, None);
        assert_no_temp_files(dir2_extra.path());

        // B5: legacy 载荷携带的 defaultStylePresetId 必须被忽略，保留既有默认 "p2"。
        // Case A: customAssStyle=Some 原位更新 custom，顺序 [p1, custom, p2]，默认仍为 p2。
        let dir2_default = tempfile::tempdir().unwrap();
        let store2_default = AppPresetsStore::new(dir2_default.path());
        let state = store2_default
            .replace_payload(
                PresetsSyncPayload {
                    custom_style_presets: Some(vec![
                        sample_custom_style_preset("p1", "方案一"),
                        sample_custom_style_preset("custom", "初始自定义"),
                        sample_custom_style_preset("p2", "方案二"),
                    ]),
                    default_style_preset_id: Some("p2".to_string()),
                    ..PresetsSyncPayload::default()
                },
                0,
            )
            .unwrap();
        assert_eq!(state.revision, 1);
        assert_eq!(state.default_style_preset_id.as_deref(), Some("p2"));

        let mut updated_legacy = find_ass_style_preset("box").unwrap().clone();
        updated_legacy.name = Some(" 旧版更新 ".to_string());
        updated_legacy.margin_v = 49;
        let state = store2_default
            .replace_payload(
                PresetsSyncPayload {
                    custom_ass_style: Some(updated_legacy.clone()),
                    default_style_preset_id: Some("p1".to_string()),
                    ..PresetsSyncPayload::default()
                },
                1,
            )
            .unwrap();
        assert_eq!(state.revision, 2);
        assert_eq!(
            state
                .custom_style_presets
                .iter()
                .map(|preset| preset.id.as_str())
                .collect::<Vec<_>>(),
            vec!["p1", "custom", "p2"]
        );
        assert_eq!(state.custom_style_presets[1].name, "旧版更新");
        assert!(state.custom_style_presets[1].style.name.is_none());
        assert_eq!(state.custom_style_presets[1].style.margin_v, 49);
        assert_eq!(state.default_style_preset_id.as_deref(), Some("p2"));

        // Case B: customAssStyle=None 仅删除 custom，[p1, p2]，默认仍为 p2（即使 legacy 传入无效默认）。
        let dir2_default_b = tempfile::tempdir().unwrap();
        let store2_default_b = AppPresetsStore::new(dir2_default_b.path());
        let state = store2_default_b
            .replace_payload(
                PresetsSyncPayload {
                    custom_style_presets: Some(vec![
                        sample_custom_style_preset("p1", "方案一"),
                        sample_custom_style_preset("custom", "初始自定义"),
                        sample_custom_style_preset("p2", "方案二"),
                    ]),
                    default_style_preset_id: Some("p2".to_string()),
                    ..PresetsSyncPayload::default()
                },
                0,
            )
            .unwrap();
        assert_eq!(state.revision, 1);
        let state = store2_default_b
            .replace_payload(
                PresetsSyncPayload {
                    default_style_preset_id: Some("missing".to_string()),
                    ..PresetsSyncPayload::default()
                },
                1,
            )
            .unwrap();
        assert_eq!(state.revision, 2);
        assert_eq!(
            state
                .custom_style_presets
                .iter()
                .map(|preset| preset.id.as_str())
                .collect::<Vec<_>>(),
            vec!["p1", "p2"]
        );
        assert_eq!(state.default_style_preset_id.as_deref(), Some("p2"));
        assert_no_temp_files(dir2_default.path());
        assert_no_temp_files(dir2_default_b.path());

        // C: 非法多方案载荷必须整体拒绝且无副作用。
        let dir3 = tempfile::tempdir().unwrap();
        let store3 = AppPresetsStore::new(dir3.path());
        let invalid_lists = [
            vec![
                sample_custom_style_preset("dup", "方案 A"),
                sample_custom_style_preset("DUP", "方案 B"),
            ],
            vec![sample_custom_style_preset("default", "方案 A")],
            vec![sample_custom_style_preset("p1", "默认")],
            vec![sample_custom_style_preset("p1", "电影感")],
            vec![sample_custom_style_preset("p1", "重复名称")],
            vec![sample_custom_style_preset("p1", "   ")],
            vec![sample_custom_style_preset("bad id", "方案 A")],
        ];
        for list in invalid_lists {
            let list = if list.len() == 1 && list[0].id == "p1" && list[0].name == "重复名称" {
                vec![
                    sample_custom_style_preset("p1", "重复名称"),
                    sample_custom_style_preset("p2", "重复名称"),
                ]
            } else {
                list
            };
            let err = store3
                .replace_payload(
                    PresetsSyncPayload {
                        custom_style_presets: Some(list),
                        ..PresetsSyncPayload::default()
                    },
                    0,
                )
                .unwrap_err();
            assert!(
                matches!(err, VaultError::InvalidInput(_)),
                "unexpected error: {err:?}"
            );
            assert_eq!(store3.load_snapshot().unwrap().revision, 0);
        }
        assert_no_temp_files(dir.path());
        assert_no_temp_files(dir2.path());
        assert_no_temp_files(dir3.path());
    }

    #[test]
    fn authorized_style_preset_mutations_cleanup_staged_temp_on_reject_and_preserve_durability_unconfirmed() {
        let dir = tempfile::tempdir().unwrap();
        let store = AppPresetsStore::new(dir.path());
        let initial = sample_custom_style_preset("p1", "方案一");
        let (_, saved) = store
            .upsert_custom_style_preset(initial.clone(), Some(true), 0)
            .unwrap();
        assert_eq!(saved.revision, 1);
        let disk_before = fs::read_to_string(store.path()).unwrap();

        // 1) authorize_publish 拒绝新增：暂存文件已创建随后被 Drop 清理，内存与磁盘保持不变。
        let staged_seen = std::sync::atomic::AtomicBool::new(false);
        let reject_upsert = store.upsert_custom_style_preset_authorized(
            sample_custom_style_preset("p2", "方案二"),
            Some(true),
            1,
            |_publish| {
                let has_tmp = fs::read_dir(dir.path()).unwrap().any(|entry| {
                    entry
                        .map(|e| e.file_name().to_string_lossy().contains(".tmp"))
                        .unwrap_or(false)
                });
                staged_seen.store(has_tmp, std::sync::atomic::Ordering::SeqCst);
                Err("unauthorized")
            },
        );
        assert!(matches!(
            reject_upsert,
            Err(AuthorizedVaultError::Rejected("unauthorized"))
        ));
        assert!(
            staged_seen.load(std::sync::atomic::Ordering::SeqCst),
            "authorize_publish 调用前应已完成临时文件暂存"
        );
        assert_no_temp_files(dir.path());
        assert_eq!(fs::read_to_string(store.path()).unwrap(), disk_before);
        let snap_after_upsert_reject = store.load_snapshot().unwrap();
        assert_eq!(snap_after_upsert_reject.revision, 1);
        assert_eq!(snap_after_upsert_reject.custom_style_presets.len(), 1);
        assert_eq!(
            snap_after_upsert_reject.default_style_preset_id.as_deref(),
            Some("p1")
        );

        // 2) authorize_publish 拒绝删除：暂存文件清理，p1 与 revision 均不变。
        let reject_delete = store.delete_custom_style_preset_authorized("p1", 1, |_publish| {
            Err("cancelled")
        });
        assert!(matches!(
            reject_delete,
            Err(AuthorizedVaultError::Rejected("cancelled"))
        ));
        assert_no_temp_files(dir.path());
        assert_eq!(fs::read_to_string(store.path()).unwrap(), disk_before);
        let snap_after_delete_reject = store.load_snapshot().unwrap();
        assert_eq!(snap_after_delete_reject.revision, 1);
        assert_eq!(snap_after_delete_reject.custom_style_presets.len(), 1);

        // 3) publish.commit() 成功但目录 fsync 失败：返回 DurabilityUnconfirmed 且内存已提交到 r+1。
        arm_dir_sync_failure_for_test();
        let dur_err = store
            .upsert_custom_style_preset_authorized(
                sample_custom_style_preset("p2", "方案二"),
                None,
                1,
                |publish| Ok::<_, &str>(publish.commit()),
            )
            .unwrap_err();
        assert!(matches!(
            dur_err,
            AuthorizedVaultError::Vault(VaultError::DurabilityUnconfirmed(_))
        ));
        assert_no_temp_files(dir.path());
        let snap_after_dur = store.load_snapshot().unwrap();
        assert_eq!(snap_after_dur.revision, 2);
        assert_eq!(snap_after_dur.custom_style_presets.len(), 2);
        let reloaded = AppPresetsStore::new(dir.path());
        assert_eq!(reloaded.load_snapshot().unwrap().revision, 2);
    }

    #[test]
    fn stream_keep_alive_is_omitted_when_none_and_preserved_roundtrip() {
        let mut config = sample_config("deepseek", "deepseek-chat", "sk-secret");
        config.stream_keep_alive = None;
        let serialized = serde_json::to_value(&config).unwrap();
        assert!(serialized.get("streamKeepAlive").is_none());

        let omitted: VaultLlmConfig = serde_json::from_value(serialized).unwrap();
        assert_eq!(omitted.stream_keep_alive, None);

        config.stream_keep_alive = Some(false);
        let serialized = serde_json::to_value(&config).unwrap();
        assert_eq!(serialized["streamKeepAlive"], json!(false));
        let roundtrip: VaultLlmConfig = serde_json::from_value(serialized).unwrap();
        assert_eq!(roundtrip.stream_keep_alive, Some(false));

        config.stream_keep_alive = Some(true);
        let serialized = serde_json::to_value(&config).unwrap();
        assert_eq!(serialized["streamKeepAlive"], json!(true));
        let roundtrip: VaultLlmConfig = serde_json::from_value(serialized).unwrap();
        assert_eq!(roundtrip.stream_keep_alive, Some(true));
    }

    #[test]
    fn stream_keep_alive_resolves_for_translation_and_cleaner_scopes() {
        let dir = tempfile::tempdir().unwrap();
        let store = LlmVaultStore::new(dir.path());
        let mut enabled = sample_config("deepseek", "deepseek-chat", "sk-enabled");
        enabled.stream_keep_alive = Some(true);
        let mut disabled = sample_config("ollama", "qwen2.5:14b", "");
        disabled.stream_keep_alive = Some(false);
        let mut cleaner = sample_config("openai", "gpt-4o-mini", "sk-cleaner");
        cleaner.stream_keep_alive = Some(false);
        store
            .migrate_from_frontend(VaultMigrationPayload {
                active_translation_profile_id: "p1".to_string(),
                translation_profiles: vec![
                    sample_profile("p1", "启用保活", enabled),
                    sample_profile("p2", "禁用保活", disabled),
                    sample_profile(
                        "p3",
                        "默认保活",
                        sample_config("deepseek", "deepseek-chat", "sk-default"),
                    ),
                ],
                cleaner_config: cleaner,
            })
            .unwrap();

        let translation_on = store
            .resolve_execution_config(VaultScope::Translation, Some("p1"))
            .unwrap();
        assert_eq!(translation_on.stream_keep_alive, Some(true));

        let translation_off = store
            .resolve_execution_config(VaultScope::Translation, Some("p2"))
            .unwrap();
        assert_eq!(translation_off.stream_keep_alive, Some(false));

        let translation_default = store
            .resolve_execution_config(VaultScope::Translation, Some("p3"))
            .unwrap();
        assert_eq!(translation_default.stream_keep_alive, None);

        let cleaner_default = store
            .resolve_execution_config(VaultScope::Cleaner, None)
            .unwrap();
        assert_eq!(cleaner_default.stream_keep_alive, Some(false));

        let cleaner_profile = store
            .resolve_execution_config(VaultScope::Cleaner, Some("p1"))
            .unwrap();
        assert_eq!(cleaner_profile.stream_keep_alive, Some(true));
    }
}
