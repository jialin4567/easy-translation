//! AI 审阅 / AI 翻译的纯协议层：LLM 载荷、响应解析、校验与结果格式化。
//!
//! 所有逻辑均与前端 `src/lib/llm/llmClient.ts`、`src/modules/cleaner/aiReviewProtocol.ts`
//! 与 `src/modules/translator/{protocol,srtCodec}.ts` 保持严格协议对齐。

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::ops::Range;
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::presets::{builtin_prompt_rules, builtin_translation_prompt_presets, find_translation_prompt_preset};
use crate::subtitle::{format_srt, SrtCue};
use crate::subtitle_ops::{
    apply_conservative_filler_cleanup_with_language, normalize_chinese_punctuation_with_language,
    normalize_translated_ellipsis_with_language, strip_chinese_punctuation_for_bilingual_with_language,
    BilingualOrder,
};
use crate::vault::ResolvedLlmConfig;

use super::types::{
    AiErrorClass, AiReviewSuggestion, AiTranslateCueEntry, AiTranslateJobInput,
    AiTranslateOutputMode, AiTranslateResult, AiUsageSummary,
};

/// LLM / 协议解析层错误。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AiProtocolError {
    InvalidJson(String),
    InvalidResponseShape(String),
    StreamError(String),
    MissingResponseText,
    InvalidReviewJson(String),
    ReviewTopLevelNotArray,
    InvalidBatchIndex(usize),
    Translation(TranslationParseError),
}

impl fmt::Display for AiProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJson(detail) => write!(f, "上游响应不是合法 JSON：{detail}"),
            Self::InvalidResponseShape(detail) => write!(f, "模型返回了非法响应结构：{detail}"),
            Self::StreamError(detail) => write!(f, "上游流式响应错误：{detail}"),
            Self::MissingResponseText => write!(f, "无法从模型响应中解析文本内容"),
            Self::InvalidReviewJson(detail) => {
                write!(f, "模型返回的 AI 审阅结果不是合法 JSON 数组：{detail}")
            }
            Self::ReviewTopLevelNotArray => write!(f, "AI 审阅响应顶层必须为 JSON 数组"),
            Self::InvalidBatchIndex(index) => write!(f, "无效的字幕批次索引：{index}"),
            Self::Translation(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for AiProtocolError {}

/// 上游 SSE 事件中携带的结构化错误字段（只保留明确字段，不猜测自由文本）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct UpstreamSseError {
    pub status: Option<u16>,
    pub code: Option<String>,
    pub error_type: Option<String>,
    pub message: Option<String>,
}

/// 响应提取失败：保留底层协议错误及可选的结构化上游错误信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LlmResponseExtractError {
    pub protocol: AiProtocolError,
    pub upstream: Option<UpstreamSseError>,
}

impl LlmResponseExtractError {
    pub fn is_upstream_error(&self) -> bool {
        self.upstream.is_some()
    }
}

impl fmt::Display for LlmResponseExtractError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.protocol)
    }
}

impl std::error::Error for LlmResponseExtractError {}

impl From<AiProtocolError> for LlmResponseExtractError {
    fn from(protocol: AiProtocolError) -> Self {
        Self {
            protocol,
            upstream: None,
        }
    }
}

impl From<TranslationParseError> for AiProtocolError {
    fn from(value: TranslationParseError) -> Self {
        Self::Translation(value)
    }
}

/// 翻译协议解析错误类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TranslationParseError {
    NoTags,
    DuplicateId,
    IdMismatch,
    CountMismatch,
    EmptyTranslation,
    PlaceholderMismatch,
}

impl TranslationParseError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoTags => "no_tags",
            Self::DuplicateId => "duplicate_id",
            Self::IdMismatch => "id_mismatch",
            Self::CountMismatch => "count_mismatch",
            Self::EmptyTranslation => "empty_translation",
            Self::PlaceholderMismatch => "placeholder_mismatch",
        }
    }
}

impl fmt::Display for TranslationParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoTags => write!(f, "模型输出未包含任何 <l id=\"N\">...</l> 对齐标签"),
            Self::DuplicateId => write!(f, "模型返回了重复的字幕编号"),
            Self::IdMismatch => write!(f, "模型返回了未请求或缺失的字幕编号"),
            Self::CountMismatch => write!(f, "返回条数与输入条数不一致"),
            Self::EmptyTranslation => write!(f, "存在空译文"),
            Self::PlaceholderMismatch => write!(f, "内联样式占位符校验失败"),
        }
    }
}

impl std::error::Error for TranslationParseError {}

// ============================================================================
// LLM 载荷构造、响应提取与错误分类
// ============================================================================

/// 与前端 `normalizeLlmApiUrl` 保持一致：补齐 `/chat/completions`，保留 `/responses`。
pub fn normalize_llm_api_url(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_trailing = trimmed.trim_end_matches('/');
    if without_trailing.ends_with("/chat/completions") || without_trailing.ends_with("/responses") {
        return without_trailing.to_string();
    }
    let lower = without_trailing.to_ascii_lowercase();
    if lower.ends_with("/v1") || lower.ends_with("/v1beta/openai") {
        return format!("{without_trailing}/chat/completions");
    }
    without_trailing.to_string()
}

pub fn is_responses_endpoint(url: &str) -> bool {
    url.trim()
        .trim_end_matches('/')
        .ends_with("/responses")
}

/// 构造 OpenAI 兼容请求体。
///
/// - `config.send_system_prompt == false` 时，将 system 合并进首条 user 消息前缀。
/// - `config.max_tokens > 0` 时才附带 `max_tokens` / `max_output_tokens`。
/// - `low_latency_mode` 开启时按 `low_latency_strip_level` 降级推理参数：
///   - `0`：完整参数（`/chat/completions` 同时带 `reasoning_effort=low` 与
///     `enable_thinking=false`；`/responses` 带 `reasoning={effort:"low"}`）；
///   - `1`：`/chat/completions` 仅保留 `reasoning_effort=low`（剥离厂商私有
///     `enable_thinking`）；`/responses` 剥离 `reasoning`；
///   - `2`（及以上）：全部推理参数剥离。
pub fn build_llm_payload(
    config: &ResolvedLlmConfig,
    system: &str,
    user: &str,
    temperature_override: Option<f64>,
    low_latency_strip_level: u8,
) -> Value {
    let send_system = config.send_system_prompt;
    let merged_user;
    let effective_user = if send_system {
        user
    } else {
        let trimmed_system = system.trim();
        if trimmed_system.is_empty() {
            user
        } else {
            merged_user = format!("[指令要求]\n{trimmed_system}\n\n{user}");
            merged_user.as_str()
        }
    };

    let temperature = temperature_override.unwrap_or(config.temperature);
    let low_latency = config.low_latency_mode == Some(true);

    if is_responses_endpoint(&config.api_url) {
        let mut payload = Map::new();
        payload.insert("model".to_string(), json!(config.model));
        payload.insert(
            "input".to_string(),
            json!([{ "role": "user", "content": effective_user }]),
        );
        if send_system && !system.is_empty() {
            payload.insert("instructions".to_string(), json!(system));
        }
        if temperature.is_finite() {
            payload.insert("temperature".to_string(), json!(temperature));
        }
        if config.max_tokens > 0 {
            payload.insert("max_output_tokens".to_string(), json!(config.max_tokens));
        }
        if low_latency && low_latency_strip_level == 0 {
            payload.insert("reasoning".to_string(), json!({ "effort": "low" }));
        }
        if config.stream_keep_alive == Some(true) {
            payload.insert("stream".to_string(), json!(true));
        }
        return Value::Object(payload);
    }

    let mut messages = Vec::with_capacity(2);
    if send_system {
        messages.push(json!({ "role": "system", "content": system }));
    }
    messages.push(json!({ "role": "user", "content": effective_user }));

    let mut payload = Map::new();
    payload.insert("model".to_string(), json!(config.model));
    payload.insert("messages".to_string(), Value::Array(messages));
    payload.insert(
        "stream".to_string(),
        json!(config.stream_keep_alive.unwrap_or(false)),
    );
    if temperature.is_finite() {
        payload.insert("temperature".to_string(), json!(temperature));
    }
    if config.max_tokens > 0 {
        payload.insert("max_tokens".to_string(), json!(config.max_tokens));
    }
    if low_latency {
        match low_latency_strip_level {
            0 => {
                payload.insert("reasoning_effort".to_string(), json!("low"));
                payload.insert("enable_thinking".to_string(), json!(false));
            }
            1 => {
                payload.insert("reasoning_effort".to_string(), json!("low"));
            }
            _ => {}
        }
    }
    Value::Object(payload)
}

fn read_non_negative_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_u64)
}

fn read_nested_u64(container: Option<&Value>, key: &str) -> Option<u64> {
    container
        .and_then(Value::as_object)
        .and_then(|obj| read_non_negative_u64(obj.get(key)))
}

fn extract_text_from_content_field(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => {
            let mut out = String::new();
            for part in parts {
                match part {
                    Value::String(text) => out.push_str(text),
                    Value::Object(obj) => {
                        if let Some(text) = obj.get("text").and_then(Value::as_str) {
                            out.push_str(text);
                        }
                    }
                    _ => {}
                }
            }
            out
        }
        _ => String::new(),
    }
}

fn extract_response_text(root: &Map<String, Value>) -> Option<String> {
    if let Some(choices) = root.get("choices").and_then(Value::as_array) {
        if let Some(first) = choices.first().and_then(Value::as_object) {
            if let Some(message) = first.get("message").and_then(Value::as_object) {
                if let Some(content) = message.get("content") {
                    let text = extract_text_from_content_field(content);
                    if !text.trim().is_empty() {
                        return Some(text);
                    }
                }
            }
            if let Some(text) = first.get("text").and_then(Value::as_str) {
                if !text.trim().is_empty() {
                    return Some(text.to_string());
                }
            }
        }
    }

    if let Some(text) = root.get("output_text").and_then(Value::as_str) {
        if !text.trim().is_empty() {
            return Some(text.to_string());
        }
    }

    if let Some(output) = root.get("output").and_then(Value::as_array) {
        let mut chunks = String::new();
        for item in output {
            let Some(entry) = item.as_object() else {
                continue;
            };
            let Some(content) = entry.get("content").and_then(Value::as_array) else {
                continue;
            };
            for part in content {
                let Some(part_obj) = part.as_object() else {
                    continue;
                };
                if let Some(text) = part_obj.get("text").and_then(Value::as_str) {
                    chunks.push_str(text);
                }
            }
        }
        if !chunks.trim().is_empty() {
            return Some(chunks);
        }
    }

    None
}

fn extract_usage(root: &Map<String, Value>) -> AiUsageSummary {
    let usage_obj = root
        .get("usage")
        .and_then(Value::as_object)
        .unwrap_or(root);
    let prompt_tokens = read_non_negative_u64(usage_obj.get("prompt_tokens"))
        .or_else(|| read_non_negative_u64(usage_obj.get("input_tokens")))
        .unwrap_or(0);
    let completion_tokens = read_non_negative_u64(usage_obj.get("completion_tokens"))
        .or_else(|| read_non_negative_u64(usage_obj.get("output_tokens")))
        .unwrap_or(0);
    let total_tokens = read_non_negative_u64(usage_obj.get("total_tokens")).unwrap_or(0);
    let reasoning_tokens = read_nested_u64(usage_obj.get("completion_tokens_details"), "reasoning_tokens")
        .or_else(|| read_nested_u64(usage_obj.get("output_tokens_details"), "reasoning_tokens"))
        .unwrap_or(0);
    let cached_tokens = read_nested_u64(usage_obj.get("prompt_tokens_details"), "cached_tokens")
        .or_else(|| read_nested_u64(usage_obj.get("input_tokens_details"), "cached_tokens"))
        .or_else(|| read_non_negative_u64(usage_obj.get("prompt_cache_hit_tokens")))
        .or_else(|| read_non_negative_u64(usage_obj.get("cache_read_input_tokens")))
        .unwrap_or(0);

    AiUsageSummary {
        prompt_tokens,
        completion_tokens,
        total_tokens,
        reasoning_tokens,
        cached_tokens,
        request_count: 1,
    }
}

fn extract_llm_text_and_usage_json(
    response_body: &str,
) -> Result<(String, AiUsageSummary), AiProtocolError> {
    let trimmed = response_body
        .strip_prefix('\u{feff}')
        .unwrap_or(response_body)
        .trim();
    let parsed: Value = serde_json::from_str(trimmed)
        .map_err(|err| AiProtocolError::InvalidJson(err.to_string()))?;
    let Some(root) = parsed.as_object() else {
        return Err(AiProtocolError::InvalidResponseShape(
            "模型返回了非 JSON 对象响应".to_string(),
        ));
    };
    let text = extract_response_text(root).ok_or(AiProtocolError::MissingResponseText)?;
    let usage = extract_usage(root);
    Ok((text, usage))
}

/// 从上游响应 JSON 文本中提取纯文本内容与 usage 摘要。
pub fn extract_llm_text_and_usage(
    response_body: &str,
) -> Result<(String, AiUsageSummary), AiProtocolError> {
    extract_llm_text_and_usage_json(response_body)
}

fn is_sse_content_type(content_type: Option<&str>) -> bool {
    content_type
        .map(|value| value.to_ascii_lowercase().contains("text/event-stream"))
        .unwrap_or(false)
}

fn parse_sse_field_line(line: &str) -> (&str, &str) {
    match line.find(':') {
        Some(index) => {
            let field = &line[..index];
            let raw_value = &line[index + 1..];
            let value = raw_value.strip_prefix(' ').unwrap_or(raw_value);
            (field, value)
        }
        None => (line, ""),
    }
}

fn error_message_from_value(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Object(map) => {
            for key in ["message", "detail", "error"] {
                if let Some(found) = map.get(key).and_then(error_message_from_value) {
                    return Some(found);
                }
            }
            Some(value.to_string())
        }
        other => Some(other.to_string()),
    }
}

fn extract_sse_error_message(obj: &Map<String, Value>) -> Option<String> {
    for key in ["error", "message", "detail"] {
        if let Some(found) = obj.get(key).and_then(error_message_from_value) {
            return Some(found);
        }
    }
    if let Some(response) = obj.get("response").and_then(Value::as_object) {
        for key in ["error", "message", "detail"] {
            if let Some(found) = response.get(key).and_then(error_message_from_value) {
                return Some(found);
            }
        }
    }
    None
}

fn read_status_code(value: Option<&Value>) -> Option<u16> {
    match value? {
        Value::Number(number) => number
            .as_u64()
            .and_then(|raw| u16::try_from(raw).ok())
            .or_else(|| {
                number
                    .as_f64()
                    .filter(|raw| raw.is_finite() && *raw >= 0.0 && raw.fract() == 0.0)
                    .and_then(|raw| u16::try_from(raw as u64).ok())
            }),
        Value::String(text) => text.trim().parse::<u16>().ok(),
        _ => None,
    }
}

fn read_non_empty_string(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

fn merge_upstream_error_fields(obj: &Map<String, Value>, info: &mut UpstreamSseError) {
    if info.status.is_none() {
        info.status = ["status", "status_code", "statusCode"]
            .iter()
            .find_map(|key| read_status_code(obj.get(*key)));
    }
    if info.code.is_none() {
        info.code = ["code", "error_code"]
            .iter()
            .find_map(|key| read_non_empty_string(obj.get(*key)));
    }
    if info.error_type.is_none() {
        info.error_type = ["type", "error_type"]
            .iter()
            .find_map(|key| read_non_empty_string(obj.get(*key)));
    }
    if info.message.is_none() {
        info.message = ["message", "detail"]
            .iter()
            .find_map(|key| read_non_empty_string(obj.get(*key)));
    }
}

fn extract_upstream_sse_error(value: &Value) -> UpstreamSseError {
    let mut info = UpstreamSseError::default();
    let Some(obj) = value.as_object() else {
        return info;
    };
    if let Some(error_value) = obj.get("error").filter(|value| !value.is_null()) {
        if let Some(error_obj) = error_value.as_object() {
            merge_upstream_error_fields(error_obj, &mut info);
        } else if info.message.is_none() {
            info.message = read_non_empty_string(Some(error_value));
        }
    }
    if let Some(response_obj) = obj.get("response").and_then(Value::as_object) {
        if let Some(error_obj) = response_obj.get("error").and_then(Value::as_object) {
            merge_upstream_error_fields(error_obj, &mut info);
        }
        if info.status.is_none() {
            info.status = ["status", "status_code", "statusCode"]
                .iter()
                .find_map(|key| read_status_code(response_obj.get(*key)));
        }
        if info.code.is_none() {
            info.code = ["code", "error_code"]
                .iter()
                .find_map(|key| read_non_empty_string(response_obj.get(*key)));
        }
    }
    merge_upstream_error_fields(obj, &mut info);
    info
}

fn upstream_error_from_parsed(
    parsed: &Value,
    fallback_message: Option<String>,
) -> UpstreamSseError {
    let mut info = extract_upstream_sse_error(parsed);
    if info.message.is_none() {
        info.message = fallback_message;
    }
    info
}

fn upstream_stream_error(message: String, upstream: UpstreamSseError) -> LlmResponseExtractError {
    LlmResponseExtractError {
        protocol: AiProtocolError::StreamError(message),
        upstream: Some(upstream),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_sse_event(
    event_name: Option<&str>,
    data: &str,
    text: &mut String,
    usage: &mut Option<AiUsageSummary>,
    saw_done: &mut bool,
    saw_finish_reason: &mut bool,
    saw_response_completed: &mut bool,
) -> Result<bool, LlmResponseExtractError> {
    let event_name = event_name.map(str::trim).filter(|name| !name.is_empty());
    let data_trimmed = data.trim();

    if matches!(event_name, Some("error") | Some("response.failed")) {
        if data_trimmed.is_empty() {
            return Err(upstream_stream_error(
                format!(
                    "上游返回了 SSE {} 事件",
                    event_name.unwrap_or("error")
                ),
                UpstreamSseError::default(),
            ));
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(data_trimmed) {
            let fallback = parsed
                .as_object()
                .and_then(extract_sse_error_message)
                .unwrap_or_else(|| data_trimmed.to_string());
            let upstream = upstream_error_from_parsed(&parsed, Some(fallback.clone()));
            let message = upstream.message.clone().unwrap_or(fallback);
            return Err(upstream_stream_error(message, upstream));
        }
        let message = data_trimmed.to_string();
        let upstream = UpstreamSseError {
            message: Some(message.clone()),
            ..UpstreamSseError::default()
        };
        return Err(upstream_stream_error(message, upstream));
    }

    if data_trimmed.is_empty() {
        return Ok(false);
    }

    if data_trimmed == "[DONE]" {
        *saw_done = true;
        return Ok(true);
    }

    let parsed: Value = serde_json::from_str(data).map_err(|err| {
        AiProtocolError::InvalidJson(format!("SSE 事件数据不是合法 JSON：{err}"))
    })?;
    let Some(obj) = parsed.as_object() else {
        return Err(AiProtocolError::InvalidResponseShape(
            "SSE 事件数据不是 JSON 对象".to_string(),
        )
        .into());
    };

    if let Some(error_value) = obj.get("error").filter(|value| !value.is_null()) {
        let message = error_message_from_value(error_value)
            .unwrap_or_else(|| "上游返回了错误信息".to_string());
        let upstream = upstream_error_from_parsed(&parsed, Some(message.clone()));
        return Err(upstream_stream_error(message, upstream));
    }

    let json_type = obj
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let effective_type = json_type.or(event_name);
    if matches!(json_type, Some("error") | Some("response.failed"))
        || event_name == Some("response.failed")
    {
        let message = extract_sse_error_message(obj)
            .unwrap_or_else(|| format!("上游返回错误事件：{}", effective_type.unwrap_or("error")));
        let upstream = upstream_error_from_parsed(&parsed, Some(message.clone()));
        return Err(upstream_stream_error(message, upstream));
    }

    if let Some(usage_value) = obj.get("usage").filter(|value| !value.is_null()) {
        if usage_value.is_object() {
            *usage = Some(extract_usage(obj));
        }
    }

    if let Some(choices) = obj.get("choices").and_then(Value::as_array) {
        if let Some(first) = choices.first().and_then(Value::as_object) {
            let delta = first.get("delta");
            if let Some(delta_obj) = delta.and_then(Value::as_object) {
                if let Some(content) = delta_obj.get("content") {
                    text.push_str(&extract_text_from_content_field(content));
                }
            } else if delta.is_none() || delta.is_some_and(Value::is_null) {
                if let Some(message) = first.get("message").and_then(Value::as_object) {
                    if let Some(content) = message.get("content") {
                        text.push_str(&extract_text_from_content_field(content));
                    }
                }
            }
            if let Some(reason) = first.get("finish_reason").and_then(Value::as_str) {
                if !reason.trim().is_empty() {
                    *saw_finish_reason = true;
                }
            }
        }
    }

    if effective_type == Some("response.output_text.delta") {
        if let Some(delta) = obj.get("delta").and_then(Value::as_str) {
            text.push_str(delta);
        }
    }

    if matches!(
        json_type,
        Some("response.completed") | Some("response.incomplete")
    ) || matches!(
        event_name,
        Some("response.completed") | Some("response.incomplete")
    ) {
        *saw_response_completed = true;
        if let Some(response_obj) = obj.get("response").and_then(Value::as_object) {
            if let Some(usage_value) = response_obj.get("usage").filter(|value| !value.is_null()) {
                if usage_value.is_object() {
                    *usage = Some(extract_usage(response_obj));
                }
            }
            if text.trim().is_empty() {
                if let Some(fallback) = extract_response_text(response_obj) {
                    text.push_str(&fallback);
                }
            }
        }
        if text.trim().is_empty() {
            if let Some(fallback) = extract_response_text(obj) {
                text.push_str(&fallback);
            }
        }
        return Ok(true);
    }

    Ok(false)
}

fn sniff_sse_body(response_body: &str) -> bool {
    let body = response_body
        .strip_prefix('\u{feff}')
        .unwrap_or(response_body);
    let normalized = body.replace("\r\n", "\n").replace('\r', "\n");
    for line in normalized.lines() {
        if line.is_empty() {
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        let (field, _) = parse_sse_field_line(line);
        match field {
            "data" | "event" => return true,
            "id" | "retry" => continue,
            _ => return false,
        }
    }
    false
}

fn extract_llm_text_and_usage_sse_detailed(
    response_body: &str,
) -> Result<(String, AiUsageSummary), LlmResponseExtractError> {
    let body = response_body
        .strip_prefix('\u{feff}')
        .unwrap_or(response_body);
    let normalized = body.replace("\r\n", "\n").replace('\r', "\n");

    let mut text = String::new();
    let mut usage: Option<AiUsageSummary> = None;
    let mut saw_done = false;
    let mut saw_finish_reason = false;
    let mut saw_response_completed = false;

    let mut current_event: Option<String> = None;
    let mut current_data: Vec<String> = Vec::new();
    let mut stopped = false;

    for line in normalized.lines() {
        if line.is_empty() {
            if current_event.is_some() || !current_data.is_empty() {
                let event_name = current_event.take();
                let data = current_data.join("\n");
                current_data.clear();
                if handle_sse_event(
                    event_name.as_deref(),
                    &data,
                    &mut text,
                    &mut usage,
                    &mut saw_done,
                    &mut saw_finish_reason,
                    &mut saw_response_completed,
                )? {
                    stopped = true;
                    break;
                }
            }
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        let (field, value) = parse_sse_field_line(line);
        match field {
            "data" => current_data.push(value.to_string()),
            "event" => {
                let trimmed = value.trim();
                if trimmed.is_empty() {
                    current_event = None;
                } else {
                    current_event = Some(trimmed.to_string());
                }
            }
            "id" | "retry" => {}
            _ => {}
        }
    }

    if !stopped && (current_event.is_some() || !current_data.is_empty()) {
        let event_name = current_event.take();
        let data = current_data.join("\n");
        // EOF 处未由空行结束的事件属于不完整分帧，不得写入文本、usage 或完成标志；
        // 但仍上报其中明确携带的上游错误，便于按结构化字段分类。
        let mut ignored_text = String::new();
        let mut ignored_usage: Option<AiUsageSummary> = None;
        let mut ignored_done = false;
        let mut ignored_finish_reason = false;
        let mut ignored_response_completed = false;
        let _ = handle_sse_event(
            event_name.as_deref(),
            &data,
            &mut ignored_text,
            &mut ignored_usage,
            &mut ignored_done,
            &mut ignored_finish_reason,
            &mut ignored_response_completed,
        )?;
    }

    if !saw_done && !saw_finish_reason && !saw_response_completed {
        return Err(AiProtocolError::StreamError(
            "流式响应在收到结束标记前中断，输出可能被截断".to_string(),
        )
        .into());
    }
    if text.trim().is_empty() {
        return Err(AiProtocolError::MissingResponseText.into());
    }
    let usage = usage.unwrap_or(AiUsageSummary {
        request_count: 1,
        ..AiUsageSummary::default()
    });
    Ok((text, usage))
}

/// 解析上游响应文本并保留结构化错误信息；按 `Content-Type` 或 SSE 嗅探决定走 SSE 或 JSON 提取。
pub fn extract_llm_text_and_usage_from_response_detailed(
    response_body: &str,
    content_type: Option<&str>,
    allow_sse_sniff: bool,
) -> Result<(String, AiUsageSummary), LlmResponseExtractError> {
    let without_bom = response_body
        .strip_prefix('\u{feff}')
        .unwrap_or(response_body);
    let trimmed = without_bom.trim_start();
    let starts_with_json_object = trimmed.starts_with('{');
    let sounds_sse = is_sse_content_type(content_type)
        || (allow_sse_sniff && sniff_sse_body(response_body));
    if !starts_with_json_object && sounds_sse {
        extract_llm_text_and_usage_sse_detailed(response_body)
    } else {
        extract_llm_text_and_usage_json(response_body).map_err(LlmResponseExtractError::from)
    }
}

/// 解析上游响应文本；按 `Content-Type` 或 SSE 嗅探决定走 SSE 或 JSON 提取。
pub fn extract_llm_text_and_usage_from_response(
    response_body: &str,
    content_type: Option<&str>,
    allow_sse_sniff: bool,
) -> Result<(String, AiUsageSummary), AiProtocolError> {
    extract_llm_text_and_usage_from_response_detailed(
        response_body,
        content_type,
        allow_sse_sniff,
    )
    .map_err(|error| error.protocol)
}

/// 将响应提取错误归类为稳定错误类别；仅依据结构化状态码 / 错误码，不猜测自由文本。
pub fn classify_llm_extract_error(error: &LlmResponseExtractError) -> AiErrorClass {
    let Some(upstream) = error.upstream.as_ref() else {
        return AiErrorClass::ProtocolError;
    };
    let code = upstream
        .code
        .as_deref()
        .map(|value| value.trim().to_ascii_uppercase())
        .unwrap_or_default();
    let error_type = upstream
        .error_type
        .as_deref()
        .map(|value| value.trim().to_ascii_uppercase())
        .unwrap_or_default();

    if matches!(upstream.status, Some(401) | Some(403))
        || matches!(
            code.as_str(),
            "INVALID_API_KEY"
                | "AUTHENTICATION_ERROR"
                | "AUTH_ERROR"
                | "UNAUTHORIZED"
                | "FORBIDDEN"
                | "INSUFFICIENT_QUOTA"
        )
        || matches!(
            error_type.as_str(),
            "AUTHENTICATION_ERROR"
                | "INVALID_API_KEY"
                | "PERMISSION_ERROR"
                | "INSUFFICIENT_QUOTA"
        )
    {
        return AiErrorClass::FatalAuthOrForbidden;
    }
    if upstream.status == Some(429)
        || matches!(
            code.as_str(),
            "RATE_LIMIT"
                | "RATE_LIMIT_EXCEEDED"
                | "TOO_MANY_REQUESTS"
                | "RESOURCE_EXHAUSTED"
        )
        || matches!(
            error_type.as_str(),
            "RATE_LIMIT_ERROR"
                | "RATE_LIMIT_EXCEEDED"
                | "TOO_MANY_REQUESTS"
                | "RESOURCE_EXHAUSTED"
        )
    {
        return AiErrorClass::TransientRateOr5xx;
    }
    if matches!(upstream.status, Some(408) | Some(504))
        || matches!(
            code.as_str(),
            "GATEWAY_TIMEOUT" | "REQUEST_TIMEOUT" | "TIMEOUT"
        )
        || matches!(
            error_type.as_str(),
            "TIMEOUT_ERROR" | "GATEWAY_TIMEOUT_ERROR"
        )
    {
        return AiErrorClass::GatewayTimeout504;
    }
    if upstream.status == Some(413)
        || matches!(code.as_str(), "PAYLOAD_TOO_LARGE" | "RESPONSE_TOO_LARGE")
    {
        return if code == "RESPONSE_TOO_LARGE" {
            AiErrorClass::ResponseTooLarge
        } else {
            AiErrorClass::PayloadTooLarge413
        };
    }
    if upstream.status == Some(499)
        || matches!(code.as_str(), "ABORTED" | "CANCELLED" | "CANCELED")
    {
        return AiErrorClass::Aborted;
    }
    if upstream
        .status
        .is_some_and(|status| (500..=599).contains(&status))
    {
        return AiErrorClass::TransientRateOr5xx;
    }
    AiErrorClass::ProtocolError
}

/// 将 HTTP 状态码与本地错误码归类为稳定错误类别。
pub fn classify_llm_http_error(status: Option<u16>, error_code: Option<&str>) -> AiErrorClass {
    let code = error_code.map(|c| c.trim().to_ascii_uppercase()).unwrap_or_default();

    if code == "RESPONSE_TOO_LARGE" {
        return AiErrorClass::ResponseTooLarge;
    }
    if code == "ABORTED" || code == "CANCELLED" || code == "CANCELED" || status == Some(499) {
        return AiErrorClass::Aborted;
    }
    if code == "GATEWAY_TIMEOUT" || status == Some(504) {
        return AiErrorClass::GatewayTimeout504;
    }
    if code == "PAYLOAD_TOO_LARGE" || status == Some(413) {
        return AiErrorClass::PayloadTooLarge413;
    }
    if status == Some(401)
        || status == Some(403)
        || matches!(
            code.as_str(),
            "AUTH_ERROR" | "FORBIDDEN" | "UNAUTHORIZED" | "REDIRECT_BLOCKED"
        )
    {
        return AiErrorClass::FatalAuthOrForbidden;
    }
    if matches!(
        code.as_str(),
        "PROTOCOL_ERROR"
            | "INVALID_RESPONSE"
            | "INVALID_JSON"
            | "MISSING_RESPONSE_TEXT"
            | "NO_TAGS"
            | "DUPLICATE_ID"
            | "ID_MISMATCH"
            | "COUNT_MISMATCH"
            | "EMPTY_TRANSLATION"
            | "PLACEHOLDER_MISMATCH"
            | "INVALID_REVIEW_JSON"
    ) {
        return AiErrorClass::ProtocolError;
    }
    if code == "RATE_LIMIT"
        || status == Some(429)
        || status.is_none()
        || status.is_some_and(|s| (500..=599).contains(&s))
        || matches!(
            code.as_str(),
            "NETWORK_ERROR" | "UPSTREAM_FETCH_ERROR" | "UPSTREAM_ERROR"
        )
    {
        return AiErrorClass::TransientRateOr5xx;
    }
    AiErrorClass::UpstreamOther
}

// ============================================================================
// AI 审阅协议
// ============================================================================

const AI_REVIEW_DEFAULT_REASON: &str = "建议修正";

/// 标准化审阅文本用于防幻觉 `before` 比对（与 TS `normalizeForReviewCompare` 对齐）。
pub fn normalize_for_review_compare(text: &str) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            pending_space = true;
            continue;
        }
        let mapped = match ch {
            '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' | '\u{FF07}' => '\'',
            '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' | '\u{FF02}' => '"',
            '，' => ',',
            '。' => '.',
            '！' => '!',
            '？' => '?',
            '：' => ':',
            '；' => ';',
            '（' => '(',
            '）' => ')',
            '\u{2013}' | '\u{2014}' | '\u{2212}' => '-',
            _ => ch,
        };
        if pending_space && !out.is_empty() {
            out.push(' ');
        }
        pending_space = false;
        if ch == '\u{2026}' {
            out.push_str("...");
        } else {
            out.push(mapped);
        }
    }
    out
}

/// 归一化审阅类别（兼容空格 / 下划线 / 连字符与中英文别名）。
pub fn normalize_review_category(raw: &str) -> String {
    let folded: String = raw
        .trim()
        .to_lowercase()
        .chars()
        .filter(|ch| !ch.is_whitespace() && !matches!(ch, '_' | '-'))
        .collect();
    let category = match folded.as_str() {
        "spelling" | "typo" | "ocr" | "拼写" => "spelling",
        "grammar" | "语法" => "grammar",
        "punctuation" | "punct" | "标点" => "punctuation",
        "casing" | "case" | "capitalization" | "capitalisation" | "capitalize" | "uppercase"
        | "allcaps" | "lettercase" | "大小写" => "casing",
        _ => "other",
    };
    category.to_string()
}

/// 构建默认 AI 审阅 system 提示词（与 TS `buildDefaultAiReviewSystemPrompt` 对齐）。
pub fn build_default_ai_review_system_prompt(language: &str, all_caps_to_normal: bool) -> String {
    let trimmed = language.trim();
    let lang_label = if trimmed.is_empty() {
        "English"
    } else {
        trimmed
    };
    let mut rules = vec![
        "You are a meticulous subtitle proofreader (like Subtitle Edit AI Review).".to_string(),
        format!(
            "Inspect the following {lang_label} subtitle lines for OCR mistakes, spelling errors, grammar mistakes, missing/wrong punctuation (e.g. missing apostrophes, commas, sentence-ending periods), and capitalization errors."
        ),
        "Rules:".to_string(),
        "1. DO NOT translate the subtitles. Keep the original language.".to_string(),
        if all_caps_to_normal {
            "2. DO NOT rewrite stylistically correct dialogue; only fix concrete errors. Never accept an ALL-CAPS (all uppercase) or all-lowercase subtitle merely because it looks \"stylistically consistent\" — casing normalization is mandatory under rule 7.".to_string()
        } else {
            "2. DO NOT rewrite stylistically correct dialogue; only fix concrete errors.".to_string()
        },
        "3. Preserve any inline tags (like <i>, </i>, {\\an8}) and music symbols (♪) intact.".to_string(),
        "4. Return ONLY a valid JSON array of objects with issues found. If a batch has no issues, return [].".to_string(),
        "5. Each object MUST have exact keys: {\"id\": number, \"category\": \"spelling\"|\"grammar\"|\"punctuation\"|\"casing\"|\"other\", \"before\": string, \"after\": string, \"reason\": string}.".to_string(),
        "6. \"before\" MUST copy the exact input text of that subtitle id; \"after\" is the corrected text; \"reason\" is a concise explanation.".to_string(),
        "- If one subtitle needs several corrections in different places, merge them into a SINGLE suggestion object for that id instead of emitting multiple entries for the same subtitle.".to_string(),
    ];

    if all_caps_to_normal {
        rules.push("7. Report EVERY subtitle line written in ALL-CAPS (all uppercase) OR all-lowercase, and convert each one to natural sentence case (capitalize only the first letter of each sentence). Do not skip any ALL-CAPS or all-lowercase line in the batch.".to_string());
        rules.push("   - Keep the pronoun \"I\" (including \"I'm\", \"I'll\", \"I've\", \"I'd\"), proper nouns (names, places), and established acronyms/abbreviations (e.g. OK, TV, FBI, NASA, USA) uppercase.".to_string());
        rules.push("   - Always use category \"casing\" for these fixes.".to_string());
        rules.push("   - Examples: \"I'M MOVING ON.\" -> \"I'm moving on.\"; \"i don't think so.\" -> \"I don't think so.\"".to_string());
        rules.push("   - \"before\" must still match the input text verbatim.".to_string());
    }

    rules.join("\n")
}

/// 批次区间接口：支持 `Range<usize>` 与 `(start, end)` 元组。
pub trait ReviewBatchRange {
    fn bounds(self, len: usize) -> (usize, usize);
}

impl ReviewBatchRange for Range<usize> {
    fn bounds(self, len: usize) -> (usize, usize) {
        let start = self.start.min(len);
        let end = self.end.min(len).max(start);
        (start, end)
    }
}

impl ReviewBatchRange for (usize, usize) {
    fn bounds(self, len: usize) -> (usize, usize) {
        let start = self.0.min(len);
        let end = self.1.min(len).max(start);
        (start, end)
    }
}

/// 已准备的审阅批次条目（用于本地编号与上下文展示）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedReviewCue {
    pub local_id: usize,
    pub cue_position: usize,
    pub cue_index: usize,
    pub text: String,
    pub prev_context: String,
    pub next_context: String,
}

fn cue_lines_joined(cue: &SrtCue) -> String {
    cue.text
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// 生成审阅批次的条目元数据（localId 从 1 开始，带前后上下文）。
pub fn prepare_review_batch_cues<R: ReviewBatchRange>(
    cues: &[SrtCue],
    batch_range: R,
) -> Vec<PreparedReviewCue> {
    let (start, end) = batch_range.bounds(cues.len());
    let mut batch = Vec::with_capacity(end.saturating_sub(start));
    for i in start..end {
        let prev_context = if i > 0 {
            cue_lines_joined(&cues[i - 1])
        } else {
            String::new()
        };
        let next_context = if i + 1 < cues.len() {
            cue_lines_joined(&cues[i + 1])
        } else {
            String::new()
        };
        batch.push(PreparedReviewCue {
            local_id: i - start + 1,
            cue_position: i,
            cue_index: cues[i].index,
            text: cues[i].text.clone(),
            prev_context,
            next_context,
        });
    }
    batch
}

/// 准备审阅批次提示词，返回 `(system, user)`。
pub fn prepare_review_batch<R: ReviewBatchRange>(
    cues: &[SrtCue],
    batch_range: R,
    language: &str,
    all_caps_to_normal: bool,
    custom_rules: Option<&str>,
) -> (String, String) {
    let batch = prepare_review_batch_cues(cues, batch_range);
    let mut system = build_default_ai_review_system_prompt(language, all_caps_to_normal);
    if let Some(trimmed) = custom_rules.map(str::trim).filter(|value| !value.is_empty()) {
        system.push_str("\n\n[自定义审阅规则]\n");
        system.push_str(trimmed);
    }

    let lines = batch
        .iter()
        .map(|item| format!("[{}] {}", item.local_id, item.text.replace('\n', "\\n")))
        .collect::<Vec<_>>()
        .join("\n");
    let user = format!(
        "Review these {} subtitle lines and return ONLY the JSON array of needed fixes:\n\n{}",
        batch.len(),
        lines
    );
    (system, user)
}

/// 从模型返回文本中提取 JSON 数组片段（支持代码围栏与前后说明文字）。
pub fn extract_review_json_array_string(raw: &str) -> String {
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    let re = FENCE_RE
        .get_or_init(|| Regex::new(r"(?is)```(?:json)?\s*\n?(.*?)\n?```").expect("valid fence regex"));
    let trimmed = raw.trim();
    let candidate = match re.captures(trimmed) {
        Some(caps) => caps.get(1).map(|m| m.as_str().trim()).unwrap_or(trimmed),
        None => trimmed,
    };
    if let (Some(first), Some(last)) = (candidate.find('['), candidate.rfind(']')) {
        if last >= first {
            return candidate[first..=last].to_string();
        }
    }
    candidate.to_string()
}

fn parse_review_id(value: Option<&Value>, max_id: usize) -> Option<usize> {
    match value {
        Some(Value::Number(num)) => {
            let value = num.as_f64()?;
            if !value.is_finite()
                || value < 1.0
                || value.fract() != 0.0
                || value > max_id as f64
            {
                return None;
            }
            Some(value as usize)
        }
        Some(Value::String(text)) => text.trim().parse::<usize>().ok(),
        _ => None,
    }
}

/// 解析并校验 AI 审阅响应 JSON 数组，执行防幻觉校验。
///
/// 校验规则：
/// - `id` 必须对应当前批次内条目（1-based localId），重复建议丢弃；
/// - `before` 与当前原文标准化后必须一致，否则视为幻觉丢弃；
/// - `after` 非空且与原文不同才保留；
/// - 每条字幕最多保留一条建议。
pub fn parse_and_validate_review_response(
    raw_text: &str,
    batch_cues: &[PreparedReviewCue],
) -> Result<Vec<AiReviewSuggestion>, AiProtocolError> {
    let json_str = extract_review_json_array_string(raw_text);
    let parsed: Value = serde_json::from_str(&json_str).map_err(|err| {
        AiProtocolError::InvalidReviewJson(err.to_string())
    })?;
    let Some(entries) = parsed.as_array() else {
        return Err(AiProtocolError::ReviewTopLevelNotArray);
    };

    let mut seen_cue_positions = HashSet::new();
    let mut suggestions = Vec::new();
    for entry in entries {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let Some(raw_id) = parse_review_id(obj.get("id"), batch_cues.len()) else {
            continue;
        };
        if raw_id == 0 || raw_id > batch_cues.len() {
            continue;
        }
        let target = &batch_cues[raw_id - 1];
        let cue_position = target.cue_position;
        let cue_index = target.cue_index;
        if seen_cue_positions.contains(&cue_position) {
            continue;
        }

        let before_raw = obj
            .get("before")
            .and_then(Value::as_str)
            .map(|text| text.replace("\\n", "\n"))
            .unwrap_or_default();
        let after_raw = obj
            .get("after")
            .and_then(Value::as_str)
            .map(|text| text.replace("\\n", "\n").trim().to_string())
            .unwrap_or_default();
        let reason = obj
            .get("reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or(AI_REVIEW_DEFAULT_REASON)
            .to_string();

        if before_raw.is_empty() || after_raw.is_empty() {
            continue;
        }

        let target_text = target.text.as_str();
        if normalize_for_review_compare(&before_raw) != normalize_for_review_compare(target_text)
        {
            continue;
        }
        if after_raw == target_text.trim() {
            continue;
        }
        seen_cue_positions.insert(cue_position);

        suggestions.push(AiReviewSuggestion {
            cue_position,
            cue_index,
            category: normalize_review_category(
                obj.get("category").and_then(Value::as_str).unwrap_or(""),
            ),
            before: target_text.to_string(),
            after: after_raw,
            reason,
        });
    }

    Ok(suggestions)
}

/// 将审阅建议应用到字幕条目并格式化 SRT，返回 `(reviewed_srt, applied_count)`。
pub fn apply_review_suggestions(
    cues: &[SrtCue],
    suggestions: &[AiReviewSuggestion],
) -> (String, usize) {
    let mut overrides: HashMap<usize, String> = HashMap::new();
    for suggestion in suggestions {
        let cleaned = suggestion.after.trim();
        if cleaned.is_empty() || cleaned == suggestion.before.trim() {
            continue;
        }
        overrides.insert(suggestion.cue_position, cleaned.to_string());
    }

    let mut applied_count = 0usize;
    let mut output_cues = Vec::with_capacity(cues.len());
    for (cue_position, cue) in cues.iter().enumerate() {
        let mut next_text = cue.text.clone();
        if let Some(replacement) = overrides.get(&cue_position) {
            let normalized = replacement.replace("\r\n", "\n").replace('\r', "\n");
            let lines: Vec<&str> = normalized
                .split('\n')
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .collect();
            if !lines.is_empty() {
                let candidate = lines.join("\n");
                if candidate != cue.text {
                    applied_count += 1;
                    next_text = candidate;
                }
            }
        }
        output_cues.push(SrtCue {
            index: cue.index,
            start_ms: cue.start_ms,
            end_ms: cue.end_ms,
            text: next_text,
        });
    }

    (format_srt(&output_cues), applied_count)
}

// ============================================================================
// AI 翻译协议
// ============================================================================

/// 引擎强制附加的对齐与标签保护协议（与 TS `LOCKED_ALIGNMENT_PROTOCOL_RULES` 逐字一致）。
pub const LOCKED_ALIGNMENT_PROTOCOL_RULES: &str = "【输出格式强制协议（引擎自动附加，请严格遵守）】\n1. 必须严格按照 <l id=\"编号\">译文</l> 格式逐条输出，返回条数与全部 id 编号必须与输入 100% 一致，禁止合并、拆行、漏翻或输出任何额外说明。\n2. 输入中如包含 {{T0}}、{{T1}} 等样式占位符，必须在对应译文中原封不动保留完全相同的占位符与出现次数，禁止删除、改写或重复。\n3. 每条译文必须保持单行（禁止在 <l>...</l> 内部插入换行符）。\n4. 若用户消息中提供了「上文参考」或「下文参考」，均仅供理解语境与人物主语，严禁将其翻译或输出参考区中的任何内容。";

/// 当前内置默认翻译风格提示词（`builtin-presets.json` 首个翻译模板）。
pub fn default_translation_system_prompt() -> &'static str {
    builtin_translation_prompt_presets()
        .first()
        .map(|preset| preset.content.as_str())
        .unwrap_or("")
}

fn inline_style_tag_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)\{\\[^}]*\}|</?(?:i|b|u|s|font)(?:\s+[^>]*)?>"#)
            .expect("valid inline tag regex")
    })
}

fn placeholder_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{\{T(\d+)\}\}").expect("valid placeholder regex"))
}

fn translation_tag_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?is)<l\s+id=["']?(\d+)["']?\s*>(.*?)</l>"#)
            .expect("valid translation tag regex")
    })
}

fn translation_fence_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)^```(?:xml|html|txt|text|srt)?\s*\n(.*?)\n```$")
            .expect("valid translation fence regex")
    })
}

/// 将多行文本折叠为单行（连续空白折叠为单空格并去首尾空白）。
pub fn collapse_to_single_line(text: &str) -> String {
    let normalized = text.replace("\r\n", " ").replace(['\r', '\n'], " ");
    let mut out = String::with_capacity(normalized.len());
    let mut pending_space = false;
    for ch in normalized.chars() {
        if ch.is_whitespace() {
            pending_space = true;
        } else {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push(ch);
        }
    }
    out
}

/// 把 ASS 覆盖标签与 HTML 内联标签替换为 `{{T0}}`、`{{T1}}`...
pub fn mask_inline_tags(text: &str) -> (String, Vec<String>) {
    let mut tokens: Vec<String> = Vec::new();
    let re = inline_style_tag_regex();
    let masked = re
        .replace_all(text, |caps: &regex::Captures| {
            let matched = caps
                .get(0)
                .map(|m| m.as_str().to_string())
                .unwrap_or_default();
            let idx = tokens.len();
            tokens.push(matched);
            format!("{{{{T{idx}}}}}")
        })
        .into_owned();
    (masked, tokens)
}

/// 严格校验占位符集合与出现次数完全一致后，将占位符还原为原始内联标签。
pub fn restore_inline_tags(
    text: &str,
    tokens: &[String],
) -> Result<String, TranslationParseError> {
    let re = placeholder_regex();
    let mut counts: HashMap<usize, usize> = HashMap::new();
    for caps in re.captures_iter(text) {
        let Some(index_cap) = caps.get(1) else {
            continue;
        };
        let Ok(idx) = index_cap.as_str().parse::<usize>() else {
            return Err(TranslationParseError::PlaceholderMismatch);
        };
        if idx >= tokens.len() {
            return Err(TranslationParseError::PlaceholderMismatch);
        }
        *counts.entry(idx).or_insert(0) += 1;
    }

    for idx in 0..tokens.len() {
        let count = counts.get(&idx).copied().unwrap_or(0);
        if count == 0 || count > 1 {
            return Err(TranslationParseError::PlaceholderMismatch);
        }
    }

    if tokens.is_empty() {
        return Ok(text.to_string());
    }

    let restored = re
        .replace_all(text, |caps: &regex::Captures| {
            let idx = caps
                .get(1)
                .and_then(|m| m.as_str().parse::<usize>().ok())
                .unwrap_or(0);
            tokens.get(idx).cloned().unwrap_or_default()
        })
        .into_owned();
    Ok(restored)
}

/// 翻译批次条目及其占位符映射。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedTranslationItem {
    pub local_id: usize,
    pub cue_index: usize,
    pub original_text: String,
    pub masked_text: String,
    pub tokens: Vec<String>,
}

/// 根据批次在全部字幕中的位置索引生成条目与占位符映射。
pub fn prepare_translation_items(
    cues: &[SrtCue],
    batch_indices: &[usize],
) -> Result<Vec<PreparedTranslationItem>, AiProtocolError> {
    let mut items = Vec::with_capacity(batch_indices.len());
    for &index in batch_indices {
        let Some(cue) = cues.get(index) else {
            return Err(AiProtocolError::InvalidBatchIndex(index));
        };
        let single_source = collapse_to_single_line(&cue.text);
        let (masked_text, tokens) = mask_inline_tags(&single_source);
        items.push(PreparedTranslationItem {
            local_id: items.len() + 1,
            cue_index: cue.index,
            original_text: cue.text.clone(),
            masked_text,
            tokens,
        });
    }
    Ok(items)
}

/// 为 `parse_and_validate_translation_response` 构建 `localId -> tokens` 映射。
pub fn build_translation_placeholder_maps(
    cues: &[SrtCue],
    batch_indices: &[usize],
) -> Result<HashMap<usize, Vec<String>>, AiProtocolError> {
    let items = prepare_translation_items(cues, batch_indices)?;
    Ok(items
        .into_iter()
        .map(|item| (item.local_id, item.tokens))
        .collect())
}

fn resolve_translation_style_prompt(opts: &AiTranslateJobInput) -> String {
    if let Some(custom) = opts
        .custom_style_prompt
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return custom.to_string();
    }
    if let Some(preset_selector) = opts
        .prompt_preset
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if let Some(found) = find_translation_prompt_preset(preset_selector) {
            return found.content.trim().to_string();
        }
        return preset_selector.to_string();
    }
    default_translation_system_prompt().trim().to_string()
}

/// 准备翻译批次提示词，返回 `(system, user)`。
///
/// `batch_indices` 为条目在 `cues` 切片中的位置索引；`existing_translations` 以
/// `cue.index` 为键，用于在上文参考中附带已有译文提示。
pub fn prepare_translation_batch(
    cues: &[SrtCue],
    batch_indices: &[usize],
    existing_translations: &HashMap<usize, String>,
    opts: &AiTranslateJobInput,
) -> (String, String) {
    let items: Vec<PreparedTranslationItem> = batch_indices
        .iter()
        .filter_map(|&index| cues.get(index))
        .map(|cue| {
            let single_source = collapse_to_single_line(&cue.text);
            let (masked_text, tokens) = mask_inline_tags(&single_source);
            (cue, single_source, masked_text, tokens)
        })
        .enumerate()
        .map(|(pos, (cue, _single, masked_text, tokens))| PreparedTranslationItem {
            local_id: pos + 1,
            cue_index: cue.index,
            original_text: cue.text.clone(),
            masked_text,
            tokens,
        })
        .collect();

    let target_language = {
        let trimmed = opts.target_language.trim();
        if trimmed.is_empty() {
            "简体中文"
        } else {
            trimmed
        }
    };
    let lang_line = format!("目标语言：{target_language}");

    let mut system_parts: Vec<String> = Vec::new();
    system_parts.push(resolve_translation_style_prompt(opts));
    system_parts.push(lang_line);
    system_parts.push(LOCKED_ALIGNMENT_PROTOCOL_RULES.to_string());
    if opts.strip_filler_words {
        system_parts.push(builtin_prompt_rules().strip_filler_words_prompt_rule.clone());
    }
    if let Some(glossary) = opts
        .inline_glossary
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        system_parts.push(format!("术语与专有名词表（请严格遵循译名）：\n{glossary}"));
    }

    let mut user_parts: Vec<String> = Vec::new();
    let valid_positions: Vec<usize> = batch_indices
        .iter()
        .copied()
        .filter(|&index| index < cues.len())
        .collect();
    let start = valid_positions.iter().copied().min().unwrap_or(0);
    let end = valid_positions
        .iter()
        .copied()
        .max()
        .map(|value| value.saturating_add(1).min(cues.len()))
        .unwrap_or(start);

    if start > 0 && opts.context_lines > 0 {
        let ctx_start = start.saturating_sub(opts.context_lines);
        let ctx_text = cues[ctx_start..start]
            .iter()
            .enumerate()
            .map(|(idx, cue)| {
                let trans_hint = existing_translations
                    .get(&cue.index)
                    .map(|text| text.trim())
                    .filter(|text| !text.is_empty())
                    .map(|text| format!(" => {}", collapse_to_single_line(text)))
                    .unwrap_or_default();
                format!(
                    "({}) {}{}",
                    idx + 1,
                    collapse_to_single_line(&cue.text),
                    trans_hint
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        user_parts.push(format!(
            "[上文参考（仅供理解上下文，请勿翻译输出）]\n{ctx_text}"
        ));
    }

    let lines_xml = items
        .iter()
        .map(|item| format!("<l id=\"{}\">{}</l>", item.local_id, item.masked_text))
        .collect::<Vec<_>>()
        .join("\n");
    user_parts.push(format!(
        "[待翻译字幕（共 {} 条，请仅输出对应的 <l id=\"N\">译文</l> 行，不要输出其他任何说明）]\n{}",
        items.len(),
        lines_xml
    ));

    if end < cues.len() && opts.context_after_lines > 0 {
        let after_end = end.saturating_add(opts.context_after_lines).min(cues.len());
        let after_text = cues[end..after_end]
            .iter()
            .enumerate()
            .map(|(idx, cue)| format!("({}) {}", idx + 1, collapse_to_single_line(&cue.text)))
            .collect::<Vec<_>>()
            .join("\n");
        user_parts.push(format!(
            "[下文参考（仅供理解后续对话与主语指代，请勿翻译输出）]\n{after_text}"
        ));
    }

    (system_parts.join("\n\n"), user_parts.join("\n\n"))
}

fn strip_optional_translation_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    let re = translation_fence_regex();
    match re.captures(trimmed) {
        Some(caps) => caps
            .get(1)
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_else(|| trimmed.to_string()),
        None => trimmed.to_string(),
    }
}

/// 严格解析并校验 `<l id="N">...</l>` 译文响应。
///
/// `expected_ids` 与 `placeholder_maps` 均以 localId 为键；返回值同样以 localId 为键，
/// 内容为折叠单行并还原内联标签后的译文。
pub fn parse_and_validate_translation_response(
    raw_response: &str,
    expected_ids: &[usize],
    placeholder_maps: &HashMap<usize, Vec<String>>,
) -> Result<HashMap<usize, String>, TranslationParseError> {
    let cleaned = strip_optional_translation_fence(raw_response);
    let tag_re = translation_tag_regex();
    let mut parsed_map: HashMap<usize, String> = HashMap::new();
    let mut match_count = 0usize;

    for caps in tag_re.captures_iter(&cleaned) {
        match_count += 1;
        let id = caps
            .get(1)
            .and_then(|m| m.as_str().parse::<usize>().ok())
            .ok_or(TranslationParseError::IdMismatch)?;
        if parsed_map.contains_key(&id) {
            return Err(TranslationParseError::DuplicateId);
        }
        let content = caps.get(2).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
        parsed_map.insert(id, content);
    }

    if match_count == 0 {
        return Err(TranslationParseError::NoTags);
    }

    let expected_set: HashSet<usize> = expected_ids.iter().copied().collect();
    for id in parsed_map.keys() {
        if !expected_set.contains(id) {
            return Err(TranslationParseError::IdMismatch);
        }
    }
    if parsed_map.len() != expected_ids.len() {
        return Err(TranslationParseError::CountMismatch);
    }

    let mut translations = HashMap::with_capacity(expected_ids.len());
    for &id in expected_ids {
        let Some(raw_line) = parsed_map.get(&id) else {
            return Err(TranslationParseError::IdMismatch);
        };
        let single_line = collapse_to_single_line(raw_line);
        if single_line.is_empty() {
            return Err(TranslationParseError::EmptyTranslation);
        }
        let empty_tokens = Vec::new();
        let tokens = placeholder_maps.get(&id).unwrap_or(&empty_tokens);
        let restored = restore_inline_tags(&single_line, tokens)
            .map_err(|_| TranslationParseError::PlaceholderMismatch)?;
        translations.insert(id, collapse_to_single_line(&restored));
    }

    Ok(translations)
}

fn finalize_base_translation(raw: &str, original: &str, opts: &AiTranslateJobInput) -> String {
    let language = Some(opts.target_language.as_str());
    let mut result = normalize_translated_ellipsis_with_language(raw, original, language);
    result = normalize_chinese_punctuation_with_language(&result, original, language);
    if opts.strip_filler_words {
        let cleaned = apply_conservative_filler_cleanup_with_language(&result, language);
        if !cleaned.trim().is_empty() || result.trim().is_empty() {
            result = cleaned;
        }
    }
    let collapsed = collapse_to_single_line(&result);
    if collapsed.is_empty() && !raw.is_empty() {
        let fallback = collapse_to_single_line(raw);
        if !fallback.is_empty() {
            return fallback;
        }
    }
    collapsed
}

fn finalize_bilingual_line(base: &str, opts: &AiTranslateJobInput) -> String {
    if !opts.strip_chinese_punctuation {
        return base.to_string();
    }
    let stripped = strip_chinese_punctuation_for_bilingual_with_language(
        base,
        Some(opts.target_language.as_str()),
    );
    if stripped.trim().is_empty() && !base.trim().is_empty() {
        base.to_string()
    } else {
        collapse_to_single_line(&stripped)
    }
}

/// 将批次译文合并、后处理并格式化为 `AiTranslateResult`。
///
/// `translations` 与 `failed_map` 均以 `cue.index` 为键。
pub fn finalize_and_format_translation_result(
    cues: &[SrtCue],
    translations: &HashMap<usize, String>,
    failed_map: &HashMap<usize, String>,
    opts: &AiTranslateJobInput,
) -> AiTranslateResult {
    let mut entries = Vec::with_capacity(cues.len());
    let mut target_cues = Vec::with_capacity(cues.len());
    let mut bilingual_cues = Vec::with_capacity(cues.len());

    let mut translated_count = 0usize;
    let mut failed_count = 0usize;

    for cue in cues {
        let original_single = collapse_to_single_line(&cue.text);
        let raw_translation = translations
            .get(&cue.index)
            .map(String::as_str)
            .filter(|text| !text.trim().is_empty());

        let finalized_target = raw_translation
            .map(|raw| finalize_base_translation(raw, &cue.text, opts))
            .filter(|text| !text.trim().is_empty());

        let (translated, failed, error) = match finalized_target {
            Some(text) => (Some(text), false, None),
            None => (
                None,
                true,
                failed_map.get(&cue.index).cloned(),
            ),
        };

        if failed {
            failed_count += 1;
        } else {
            translated_count += 1;
        }

        entries.push(AiTranslateCueEntry {
            index: cue.index,
            start_ms: cue.start_ms,
            end_ms: cue.end_ms,
            original: cue.text.clone(),
            translated: translated.clone(),
            failed,
            error,
        });

        let target_body = translated
            .as_deref()
            .map(str::to_string)
            .unwrap_or_else(|| original_single.clone());
        target_cues.push(SrtCue {
            index: cue.index,
            start_ms: cue.start_ms,
            end_ms: cue.end_ms,
            text: target_body,
        });

        let bilingual_body = match translated.as_deref() {
            Some(base) => {
                let target_line = finalize_bilingual_line(base, opts);
                match opts.bilingual_order {
                    BilingualOrder::OriginalFirst => format!("{original_single}\n{target_line}"),
                    BilingualOrder::TargetFirst => format!("{target_line}\n{original_single}"),
                }
            }
            None => original_single.clone(),
        };
        bilingual_cues.push(SrtCue {
            index: cue.index,
            start_ms: cue.start_ms,
            end_ms: cue.end_ms,
            text: bilingual_body,
        });
    }

    let target_only_srt = format_srt(&target_cues);
    let bilingual_srt = format_srt(&bilingual_cues);
    let primary_srt = match opts.output_mode {
        AiTranslateOutputMode::TargetOnly => target_only_srt.clone(),
        AiTranslateOutputMode::Bilingual | AiTranslateOutputMode::Both => bilingual_srt.clone(),
    };

    AiTranslateResult {
        target_only_srt,
        bilingual_srt,
        primary_srt,
        output_mode: opts.output_mode,
        translated_count,
        failed_count,
        total_cues: cues.len(),
        cues: entries,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_jobs::AiReviewJobInput;
    use crate::subtitle::parse_srt;
    use crate::vault::VaultScope;

    fn test_config(api_url: &str) -> ResolvedLlmConfig {
        ResolvedLlmConfig {
            scope: VaultScope::Translation,
            profile_id: Some("p1".to_string()),
            profile_name: Some("测试方案".to_string()),
            provider_id: "custom".to_string(),
            api_url: api_url.to_string(),
            api_key: "sk-secret-should-never-leak".to_string(),
            model: "test-model".to_string(),
            temperature: 0.3,
            max_tokens: 2048,
            send_system_prompt: true,
            low_latency_mode: None,
            stream_keep_alive: None,
            revision: 1,
        }
    }

    fn test_cues() -> Vec<SrtCue> {
        parse_srt(
            "1\n00:00:01,000 --> 00:00:02,000\n{\\an8}Hello <i>world</i>.\n\n\
             2\n00:00:03,000 --> 00:00:04,000\nIt's a test?\n\n\
             3\n00:00:05,000 --> 00:00:06,000\nThird line.\n",
        )
    }

    // ------------------------------------------------------------------
    // LLM payload / response / error classification
    // ------------------------------------------------------------------

    #[test]
    fn build_llm_payload_chat_completions_full_and_low_latency_levels() {
        let mut config = test_config("https://api.example.com/v1/chat/completions");
        let payload = build_llm_payload(&config, "sys", "usr", Some(0.1), 0);
        assert_eq!(payload["model"], "test-model");
        assert_eq!(payload["messages"][0]["role"], "system");
        assert_eq!(payload["messages"][0]["content"], "sys");
        assert_eq!(payload["messages"][1]["content"], "usr");
        assert_eq!(payload["temperature"], 0.1);
        assert_eq!(payload["max_tokens"], 2048);
        assert_eq!(payload["stream"], false);
        assert!(payload.get("reasoning_effort").is_none());

        config.low_latency_mode = Some(true);
        let level0 = build_llm_payload(&config, "sys", "usr", None, 0);
        assert_eq!(level0["reasoning_effort"], "low");
        assert_eq!(level0["enable_thinking"], false);
        assert_eq!(level0["temperature"], 0.3);

        let level1 = build_llm_payload(&config, "sys", "usr", None, 1);
        assert_eq!(level1["reasoning_effort"], "low");
        assert!(level1.get("enable_thinking").is_none());

        let level2 = build_llm_payload(&config, "sys", "usr", None, 2);
        assert!(level2.get("reasoning_effort").is_none());
        assert!(level2.get("enable_thinking").is_none());

        config.max_tokens = 0;
        let no_max = build_llm_payload(&config, "sys", "usr", None, 2);
        assert!(no_max.get("max_tokens").is_none());
    }

    #[test]
    fn build_llm_payload_responses_and_send_system_prompt_folding() {
        let mut config = test_config("https://api.example.com/v1/responses/");
        config.low_latency_mode = Some(true);
        let payload = build_llm_payload(&config, "sys instructions", "usr input", Some(0.2), 0);
        assert_eq!(payload["model"], "test-model");
        assert_eq!(payload["instructions"], "sys instructions");
        assert_eq!(payload["input"][0]["role"], "user");
        assert_eq!(payload["input"][0]["content"], "usr input");
        assert_eq!(payload["max_output_tokens"], 2048);
        assert_eq!(payload["temperature"], 0.2);
        assert_eq!(payload["reasoning"]["effort"], "low");
        assert!(payload.get("messages").is_none());

        let downgraded = build_llm_payload(&config, "sys instructions", "usr input", None, 1);
        assert!(downgraded.get("reasoning").is_none());
        assert_eq!(downgraded["instructions"], "sys instructions");

        config.send_system_prompt = false;
        let mut chat_config = test_config("https://api.example.com/v1/chat/completions");
        chat_config.send_system_prompt = false;
        let chat = build_llm_payload(&chat_config, "  sys instructions  ", "usr input", None, 0);
        assert_eq!(chat["messages"].as_array().unwrap().len(), 1);
        assert_eq!(chat["messages"][0]["role"], "user");
        assert_eq!(
            chat["messages"][0]["content"],
            "[指令要求]\nsys instructions\n\nusr input"
        );
        let resp = build_llm_payload(&config, "sys instructions", "usr input", None, 2);
        assert!(resp.get("instructions").is_none());
        assert_eq!(
            resp["input"][0]["content"],
            "[指令要求]\nsys instructions\n\nusr input"
        );
    }

    #[test]
    fn extract_llm_text_and_usage_supports_chat_and_responses_shapes() {
        let chat = r#"{
            "choices": [{"message": {"content": "  hello world  "}}],
            "usage": {
                "prompt_tokens": 10,
                "completion_tokens": 20,
                "total_tokens": 30,
                "completion_tokens_details": {"reasoning_tokens": 7},
                "prompt_tokens_details": {"cached_tokens": 4}
            }
        }"#;
        let (text, usage) = extract_llm_text_and_usage(chat).unwrap();
        assert_eq!(text, "  hello world  ");
        assert_eq!(
            usage,
            AiUsageSummary {
                prompt_tokens: 10,
                completion_tokens: 20,
                total_tokens: 30,
                reasoning_tokens: 7,
                cached_tokens: 4,
                request_count: 1,
            }
        );

        let content_array = r#"{"choices":[{"message":{"content":[{"type":"text","text":"A"},{"text":"B"}]}}],"usage":{"input_tokens":3,"output_tokens":4,"output_tokens_details":{"reasoning_tokens":2},"input_tokens_details":{"cached_tokens":1}}}"#;
        let (text, usage) = extract_llm_text_and_usage(content_array).unwrap();
        assert_eq!(text, "AB");
        assert_eq!(usage.prompt_tokens, 3);
        assert_eq!(usage.completion_tokens, 4);
        assert_eq!(usage.reasoning_tokens, 2);
        assert_eq!(usage.cached_tokens, 1);

        let responses_output_text = r#"{"output_text":"plain output","usage":{"input_tokens":5,"output_tokens":6,"total_tokens":11,"input_tokens_details":{"cached_tokens":3}}}"#;
        let (text, usage) = extract_llm_text_and_usage(responses_output_text).unwrap();
        assert_eq!(text, "plain output");
        assert_eq!(usage.total_tokens, 11);
        assert_eq!(usage.cached_tokens, 3);

        let responses_output = r#"{"output":[{"content":[{"type":"output_text","text":"part1 "},{"type":"output_text","text":"part2"}]}],"usage":{"prompt_cache_hit_tokens":9}}"#;
        let (text, usage) = extract_llm_text_and_usage(responses_output).unwrap();
        assert_eq!(text, "part1 part2");
        assert_eq!(usage.total_tokens, 0);
        assert_eq!(usage.cached_tokens, 9);

        assert!(matches!(
            extract_llm_text_and_usage("not json"),
            Err(AiProtocolError::InvalidJson(_))
        ));
        assert_eq!(
            extract_llm_text_and_usage("[]"),
            Err(AiProtocolError::InvalidResponseShape(
                "模型返回了非 JSON 对象响应".to_string()
            ))
        );
        assert_eq!(
            extract_llm_text_and_usage(r#"{"choices":[]}"#),
            Err(AiProtocolError::MissingResponseText)
        );
    }

    #[test]
    fn build_llm_payload_stream_keep_alive_flags() {
        let mut chat = test_config("https://api.example.com/v1/chat/completions");
        chat.stream_keep_alive = None;
        let none_payload = build_llm_payload(&chat, "sys", "usr", None, 0);
        assert_eq!(none_payload["stream"], false);
        assert!(none_payload.get("stream_options").is_none());

        chat.stream_keep_alive = Some(false);
        let false_payload = build_llm_payload(&chat, "sys", "usr", None, 0);
        assert_eq!(false_payload["stream"], false);
        assert!(false_payload.get("stream_options").is_none());

        chat.stream_keep_alive = Some(true);
        let true_payload = build_llm_payload(&chat, "sys", "usr", None, 0);
        assert_eq!(true_payload["stream"], true);
        assert!(true_payload.get("stream_options").is_none());

        let mut responses = test_config("https://api.example.com/v1/responses");
        responses.stream_keep_alive = None;
        assert!(build_llm_payload(&responses, "sys", "usr", None, 0)
            .get("stream")
            .is_none());
        responses.stream_keep_alive = Some(false);
        assert!(build_llm_payload(&responses, "sys", "usr", None, 0)
            .get("stream")
            .is_none());
        responses.stream_keep_alive = Some(true);
        assert_eq!(
            build_llm_payload(&responses, "sys", "usr", None, 0)["stream"],
            true
        );
    }

    #[test]
    fn extract_sse_chat_deltas_usage_and_done() {
        let body = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":[{\"type\":\"text\",\"text\":\"世界\"}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"total_tokens\":15,\"completion_tokens_details\":{\"reasoning_tokens\":2},\"prompt_tokens_details\":{\"cached_tokens\":1}}}\n\n",
            "data: {\"choices\":[{\"delta\":{}}],\"usage\":null}\n\n",
            "data: [DONE]\n\n",
        );
        let (text, usage) = extract_llm_text_and_usage_from_response(
            body,
            Some("TEXT/EVENT-STREAM; charset=utf-8"),
            false,
        )
        .unwrap();
        assert_eq!(text, "你好世界");
        assert_eq!(usage.prompt_tokens, 10);
        assert_eq!(usage.completion_tokens, 5);
        assert_eq!(usage.total_tokens, 15);
        assert_eq!(usage.reasoning_tokens, 2);
        assert_eq!(usage.cached_tokens, 1);
        assert_eq!(usage.request_count, 1);
    }

    #[test]
    fn extract_sse_responses_events_and_fallback_usage() {
        let body = concat!(
            "event: response.output_text.delta\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hello \"}\n\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"world\"}\n\n",
            "event: response.completed\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":7,\"output_tokens\":3,\"total_tokens\":10,\"input_tokens_details\":{\"cached_tokens\":2}}}}\n\n",
        );
        let (text, usage) =
            extract_llm_text_and_usage_from_response(body, None, true).unwrap();
        assert_eq!(text, "Hello world");
        assert_eq!(usage.prompt_tokens, 7);
        assert_eq!(usage.completion_tokens, 3);
        assert_eq!(usage.total_tokens, 10);
        assert_eq!(usage.cached_tokens, 2);

        let fallback = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"output_text\":\"fallback text\",\"usage\":{\"input_tokens\":1,\"output_tokens\":2,\"total_tokens\":3}}}\n\n";
        let (text, usage) = extract_llm_text_and_usage_from_response(
            fallback,
            Some("text/event-stream"),
            false,
        )
        .unwrap();
        assert_eq!(text, "fallback text");
        assert_eq!(usage.prompt_tokens, 1);
        assert_eq!(usage.completion_tokens, 2);
        assert_eq!(usage.total_tokens, 3);

        let incomplete = "data: {\"type\":\"response.incomplete\",\"usage\":{\"input_tokens\":4,\"output_tokens\":5,\"total_tokens\":9},\"response\":{\"output\":[{\"content\":[{\"type\":\"output_text\",\"text\":\"partial\"}]}]}}\n\n";
        let (text, usage) = extract_llm_text_and_usage_from_response(
            incomplete,
            Some("text/event-stream"),
            false,
        )
        .unwrap();
        assert_eq!(text, "partial");
        assert_eq!(usage.prompt_tokens, 4);
        assert_eq!(usage.completion_tokens, 5);
        assert_eq!(usage.total_tokens, 9);
    }

    #[test]
    fn extract_sse_stops_at_first_terminal_frame() {
        let body = concat!(
            "data: {\"type\":\"response.completed\",\"response\":{\"output_text\":\"ok\",\"usage\":{\"total_tokens\":3}}}\n\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"trailing\"}\n\n",
            "data: {\"usage\":{\"total_tokens\":999}}\n\n",
            "data: {not-json}\n\n",
        );
        let (text, usage) =
            extract_llm_text_and_usage_from_response(body, None, true).unwrap();
        assert_eq!(text, "ok");
        assert_eq!(usage.total_tokens, 3);
    }

    #[test]
    fn extract_sse_handles_comments_crlf_bom_and_multiline_data() {
        let body = "\u{feff}: keep-alive\r\n\r\nid: 42\r\nretry: 1000\r\nevent: message\r\ndata: {\"choices\":[{\"delta\":\r\ndata: {\"content\":\"Hi\"}}]}\r\n\r\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\r\n\r\n";
        let (text, usage) =
            extract_llm_text_and_usage_from_response(body, None, true).unwrap();
        assert_eq!(text, "Hi");
        assert_eq!(usage.request_count, 1);
    }

    #[test]
    fn extract_sse_requires_blank_line_to_complete_done_frame() {
        let delta = "data: {\"choices\":[{\"delta\":{\"content\":\"[]\"}}]}\n\n";
        for (tail, should_succeed) in [
            ("data: [DONE]", false),
            ("data: [DONE]\n", false),
            ("data: [DONE]\n\n", true),
            ("data: [DONE]\r\r", true),
        ] {
            let body = format!("{delta}{tail}");
            let result =
                extract_llm_text_and_usage_from_response(&body, None, true);
            if should_succeed {
                let (text, _) = result.unwrap();
                assert_eq!(text, "[]");
            } else {
                assert!(
                    matches!(result, Err(AiProtocolError::StreamError(_))),
                    "未由空行结束的 [DONE] 必须判定为截断：{result:?}"
                );
            }
        }

        let unframed_finish = format!(
            "{delta}{}",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}"
        );
        assert!(matches!(
            extract_llm_text_and_usage_from_response(
                &unframed_finish,
                Some("text/event-stream"),
                false
            ),
            Err(AiProtocolError::StreamError(_))
        ));
    }

    #[test]
    fn sniff_sse_accepts_valid_preamble_fields_before_data() {
        let body = "id: 42\rretry: 1000\rdata: {\"choices\":[{\"delta\":{\"content\":\"lead\"},\"finish_reason\":\"stop\"}]}\r\r";
        let (text, _) = extract_llm_text_and_usage_from_response(
            body,
            Some("application/json"),
            true,
        )
        .unwrap();
        assert_eq!(text, "lead");

        let err = extract_llm_text_and_usage_from_response(
            body,
            Some("application/json"),
            false,
        )
        .unwrap_err();
        assert!(matches!(err, AiProtocolError::InvalidJson(_)));
    }

    #[test]
    fn classify_llm_extract_error_uses_only_structured_fields() {
        let body = "data: {\"error\":{\"status\":429,\"code\":\"rate_limit_exceeded\",\"message\":\"quota text\"}}\n\n";
        let err = extract_llm_text_and_usage_from_response_detailed(
            body,
            Some("text/event-stream"),
            false,
        )
        .unwrap_err();
        assert!(err.is_upstream_error());
        assert_eq!(err.upstream.as_ref().unwrap().status, Some(429));
        assert_eq!(classify_llm_extract_error(&err), AiErrorClass::TransientRateOr5xx);

        let auth_body = "event: error\ndata: {\"error\":{\"status\":401,\"code\":\"invalid_api_key\",\"message\":\"bad key\"}}\n\n";
        let err = extract_llm_text_and_usage_from_response_detailed(
            auth_body,
            Some("text/event-stream"),
            false,
        )
        .unwrap_err();
        assert_eq!(
            classify_llm_extract_error(&err),
            AiErrorClass::FatalAuthOrForbidden
        );

        let free_text = "data: {\"error\":{\"message\":\"rate limited but unstructured\"}}\n\n";
        let err = extract_llm_text_and_usage_from_response_detailed(
            free_text,
            Some("text/event-stream"),
            false,
        )
        .unwrap_err();
        assert_eq!(classify_llm_extract_error(&err), AiErrorClass::ProtocolError);
    }

    #[test]
    fn extract_llm_response_falls_back_to_json_for_plain_json_body() {
        let json_body = r#"{"choices":[{"message":{"content":"plain"}}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}"#;
        for (content_type, allow_sse_sniff) in [
            (Some("application/json"), false),
            (Some("text/event-stream"), false),
            (None, true),
        ] {
            let (text, usage) =
                extract_llm_text_and_usage_from_response(json_body, content_type, allow_sse_sniff)
                    .unwrap();
            assert_eq!(text, "plain");
            assert_eq!(usage.total_tokens, 5);
        }

        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"x\"},\"finish_reason\":\"stop\"}]}\n\n";
        assert!(extract_llm_text_and_usage_from_response(body, None, false).is_err());
    }

    #[test]
    fn extract_sse_chat_accepts_finish_reason_without_done_and_message_fallback() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\n";
        let (text, _) =
            extract_llm_text_and_usage_from_response(body, Some("text/event-stream"), false)
                .unwrap();
        assert_eq!(text, "done");

        let message_absent_delta = "data: {\"choices\":[{\"message\":{\"content\":\"full\"},\"finish_reason\":\"stop\"}]}\n\n";
        let (text, _) = extract_llm_text_and_usage_from_response(
            message_absent_delta,
            Some("text/event-stream"),
            false,
        )
        .unwrap();
        assert_eq!(text, "full");

        let message_null_delta = "data: {\"choices\":[{\"delta\":null,\"message\":{\"content\":\"full\"},\"finish_reason\":\"stop\"}]}\n\n";
        let (text, _) = extract_llm_text_and_usage_from_response(
            message_null_delta,
            Some("text/event-stream"),
            false,
        )
        .unwrap();
        assert_eq!(text, "full");
    }

    #[test]
    fn extract_sse_reports_embedded_errors_invalid_json_and_truncation() {
        let cases = [
            (
                "event: error\ndata: {\"message\":\"upstream boom\"}\n\n",
                "upstream boom",
            ),
            (
                "event: error \ndata: {\"message\":\"trimmed boom\"}\n\n",
                "trimmed boom",
            ),
            (
                "data: {\"error\":{\"message\":\"rate limited\"}}\n\n",
                "rate limited",
            ),
            (
                "data: {\"type\":\"error\",\"message\":\"bad event\"}\n\n",
                "bad event",
            ),
            (
                "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"response failed\"}}}\n\n",
                "response failed",
            ),
            (
                "event: response.failed \ndata: {\"type\":\"message\",\"message\":\"shadowed failed\"}\n\n",
                "shadowed failed",
            ),
            (
                "event: response.failed\ndata: {\"type\":\"response.completed\",\"error\":{\"message\":\"error wins over completed\"}}\n\n",
                "error wins over completed",
            ),
        ];
        for (body, expected) in cases {
            let err = extract_llm_text_and_usage_from_response(
                body,
                Some("text/event-stream"),
                false,
            )
            .unwrap_err();
            assert!(
                matches!(err, AiProtocolError::StreamError(_)),
                "应当识别嵌入错误：{err:?}"
            );
            assert!(
                err.to_string().contains(expected),
                "错误信息应包含 {expected}：{err}"
            );
        }

        let completed_shadowed = "event: response.completed \ndata: {\"type\":\"message\",\"response\":{\"output_text\":\"ok\",\"usage\":{\"total_tokens\":3}}}\n\n";
        let (text, usage) = extract_llm_text_and_usage_from_response(
            completed_shadowed,
            Some("text/event-stream"),
            false,
        )
        .unwrap();
        assert_eq!(text, "ok");
        assert_eq!(usage.total_tokens, 3);

        // 反例 ①：`event: response.failed` 与 `data: [DONE]` 同帧时仍应判为带上游错误的 StreamError。
        let failed_with_done =
            "data: {\"choices\":[{\"delta\":{\"content\":\"[]\"}}]}\n\nevent: response.failed \ndata: [DONE]\n\n";
        let err = extract_llm_text_and_usage_from_response_detailed(
            failed_with_done,
            Some("text/event-stream"),
            false,
        )
        .unwrap_err();
        assert!(err.is_upstream_error());
        assert!(matches!(err.protocol, AiProtocolError::StreamError(_)));

        // 反例 ②：无数据的 `event: response.failed` 也必须立即判为带上游错误的 StreamError。
        let err = extract_llm_text_and_usage_from_response_detailed(
            "event: response.failed \n\n",
            Some("text/event-stream"),
            false,
        )
        .unwrap_err();
        assert!(err.is_upstream_error());
        assert!(matches!(err.protocol, AiProtocolError::StreamError(_)));

        // 空 `event:` 仍会重置之前的 `event: response.failed`，使后续 `[DONE]` 正常成功。
        let reset_event_done =
            "data: {\"choices\":[{\"delta\":{\"content\":\"[]\"}}]}\n\nevent: response.failed\nevent: \ndata: [DONE]\n\n";
        let (text, _) = extract_llm_text_and_usage_from_response(
            reset_event_done,
            Some("text/event-stream"),
            false,
        )
        .unwrap();
        assert_eq!(text, "[]");

        let invalid_json = "data: {not valid json}\n\n";
        assert!(matches!(
            extract_llm_text_and_usage_from_response(
                invalid_json,
                Some("text/event-stream"),
                false,
            ),
            Err(AiProtocolError::InvalidJson(_))
        ));

        let truncated = "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\" tail\",\"finish_reason\":null}}]}\n\n";
        let err = extract_llm_text_and_usage_from_response(
            truncated,
            Some("text/event-stream"),
            false,
        )
        .unwrap_err();
        assert!(matches!(err, AiProtocolError::StreamError(_)));

        let no_text = "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n";
        assert_eq!(
            extract_llm_text_and_usage_from_response(
                no_text,
                Some("text/event-stream"),
                false,
            ),
            Err(AiProtocolError::MissingResponseText)
        );
    }

    #[test]
    fn classify_llm_http_error_distinguishes_all_categories() {
        assert_eq!(
            classify_llm_http_error(Some(413), None),
            AiErrorClass::PayloadTooLarge413
        );
        assert_eq!(
            classify_llm_http_error(Some(413), Some("RESPONSE_TOO_LARGE")),
            AiErrorClass::ResponseTooLarge
        );
        assert_eq!(
            classify_llm_http_error(Some(504), None),
            AiErrorClass::GatewayTimeout504
        );
        assert_eq!(
            classify_llm_http_error(Some(504), Some("GATEWAY_TIMEOUT")),
            AiErrorClass::GatewayTimeout504
        );
        assert_eq!(
            classify_llm_http_error(Some(429), None),
            AiErrorClass::TransientRateOr5xx
        );
        assert_eq!(
            classify_llm_http_error(Some(502), Some("UPSTREAM_FETCH_ERROR")),
            AiErrorClass::TransientRateOr5xx
        );
        assert_eq!(
            classify_llm_http_error(None, Some("NETWORK_ERROR")),
            AiErrorClass::TransientRateOr5xx
        );
        assert_eq!(
            classify_llm_http_error(Some(401), Some("AUTH_ERROR")),
            AiErrorClass::FatalAuthOrForbidden
        );
        assert_eq!(
            classify_llm_http_error(Some(403), Some("FORBIDDEN")),
            AiErrorClass::FatalAuthOrForbidden
        );
        assert_eq!(
            classify_llm_http_error(Some(499), Some("ABORTED")),
            AiErrorClass::Aborted
        );
        assert_eq!(
            classify_llm_http_error(None, Some("ABORTED")),
            AiErrorClass::Aborted
        );
        assert_eq!(
            classify_llm_http_error(Some(422), Some("INVALID_REVIEW_JSON")),
            AiErrorClass::ProtocolError
        );
        assert_eq!(
            classify_llm_http_error(Some(400), None),
            AiErrorClass::UpstreamOther
        );
    }

    // ------------------------------------------------------------------
    // AI Review protocol
    // ------------------------------------------------------------------

    #[test]
    fn review_prepare_batch_has_context_escaped_lines_and_custom_rules() {
        let cues = test_cues();
        let (system, user) = prepare_review_batch(&cues, 1..3, "English", true, Some("只修拼写"));
        assert!(system.contains("Inspect the following English subtitle lines"));
        assert!(system.contains("ALL-CAPS"));
        assert!(system.contains("[自定义审阅规则]\n只修拼写"));
        assert!(user.starts_with("Review these 2 subtitle lines"));
        assert!(user.contains("[1] It's a test?"));
        assert!(user.contains("[2] Third line."));
    }

    #[test]
    fn review_parse_accepts_code_fenced_json_and_rejects_hallucinations() {
        let cues = parse_srt(
            "1\n00:00:01,000 --> 00:00:02,000\nHello wrold\n\n\
             2\n00:00:03,000 --> 00:00:04,000\nWorld!\n",
        );
        let batch = prepare_review_batch_cues(&cues, 0..cues.len());
        let raw = "```json\n[\n  {\"id\":1,\"category\":\"spelling\",\"before\":\"Hello wrold\",\"after\":\"Hello world\",\"reason\":\"typo\"},\n  {\"id\":2,\"category\":\"grammar\",\"before\":\"Hallucinated before\",\"after\":\"World.\",\"reason\":\"bad\"},\n  {\"id\":1,\"category\":\"spelling\",\"before\":\"Hello wrold\",\"after\":\"Hello world\",\"reason\":\"duplicate\"},\n  {\"id\":2,\"category\":\"casing\",\"before\":\"World!\",\"after\":\"   \",\"reason\":\"empty\"},\n  {\"id\":2,\"category\":\"punctuation\",\"before\":\"World!\",\"after\":\"World!\",\"reason\":\"unchanged\"}\n]\n```";
        let suggestions = parse_and_validate_review_response(raw, &batch).unwrap();
        assert_eq!(suggestions.len(), 1);
        assert_eq!(suggestions[0].cue_position, 0);
        assert_eq!(suggestions[0].cue_index, 1);
        assert_eq!(suggestions[0].category, "spelling");
        assert_eq!(suggestions[0].before, "Hello wrold");
        assert_eq!(suggestions[0].after, "Hello world");
        assert_eq!(suggestions[0].reason, "typo");

        let outer_text = "Here you go:\n[{\"id\":1,\"category\":\"all-caps\",\"before\":\"Hello wrold\",\"after\":\"Hello world\",\"reason\":\"fix\"}]\nDone.";
        let outer = parse_and_validate_review_response(outer_text, &batch).unwrap();
        assert_eq!(outer.len(), 1);
        assert_eq!(outer[0].category, "casing");

        let invalid = parse_and_validate_review_response("not json", &batch);
        assert!(matches!(invalid, Err(AiProtocolError::InvalidReviewJson(_))));
        let not_array = parse_and_validate_review_response(r#"{"id":1}"#, &batch);
        assert_eq!(not_array, Err(AiProtocolError::ReviewTopLevelNotArray));
    }

    #[test]
    fn review_apply_suggestions_updates_srt_cleanly() {
        let cues = parse_srt(
            "1\n00:00:01,000 --> 00:00:02,000\nHello wrold\n\n\
             2\n00:00:03,000 --> 00:00:04,000\nSecond line\n",
        );
        let suggestions = vec![
            AiReviewSuggestion {
                cue_position: 0,
                cue_index: 1,
                category: "spelling".to_string(),
                before: "Hello wrold".to_string(),
                after: "Hello world".to_string(),
                reason: "typo".to_string(),
            },
            AiReviewSuggestion {
                cue_position: 1,
                cue_index: 2,
                category: "other".to_string(),
                before: "Second line".to_string(),
                after: "Second line".to_string(),
                reason: "unchanged".to_string(),
            },
        ];
        let (srt, applied) = apply_review_suggestions(&cues, &suggestions);
        assert_eq!(applied, 1);
        assert!(srt.contains("1\n00:00:01,000 --> 00:00:02,000\nHello world\n"));
        assert!(srt.contains("2\n00:00:03,000 --> 00:00:04,000\nSecond line\n"));
    }

    #[test]
    fn review_duplicate_srt_indices() {
        let cues = parse_srt(
            "7\n00:00:01,000 --> 00:00:02,000\nA\n\n\
             7\n00:00:03,000 --> 00:00:04,000\nB\n",
        );
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].index, 7);
        assert_eq!(cues[1].index, 7);

        let first_batch = prepare_review_batch_cues(&cues, 0..1);
        assert_eq!(first_batch.len(), 1);
        assert_eq!(first_batch[0].cue_position, 0);
        assert_eq!(first_batch[0].cue_index, 7);
        let first_suggestions = parse_and_validate_review_response(
            r#"[{"id":1,"before":"A","after":"A!"}]"#,
            &first_batch,
        )
        .unwrap();
        assert_eq!(first_suggestions.len(), 1);
        assert_eq!(first_suggestions[0].cue_position, 0);
        assert_eq!(first_suggestions[0].cue_index, 7);
        let (first_srt, first_applied) =
            apply_review_suggestions(&cues, &first_suggestions);
        assert_eq!(first_applied, 1);
        assert!(first_srt.contains("00:00:01,000 --> 00:00:02,000\nA!\n"));
        assert!(first_srt.contains("00:00:03,000 --> 00:00:04,000\nB\n"));

        let second_batch = prepare_review_batch_cues(&cues, 1..2);
        assert_eq!(second_batch.len(), 1);
        assert_eq!(second_batch[0].cue_position, 1);
        assert_eq!(second_batch[0].cue_index, 7);
        let second_suggestions = parse_and_validate_review_response(
            r#"[{"id":1,"before":"B","after":"B!"}]"#,
            &second_batch,
        )
        .unwrap();
        assert_eq!(second_suggestions.len(), 1);
        assert_eq!(second_suggestions[0].cue_position, 1);
        assert_eq!(second_suggestions[0].cue_index, 7);
        let (second_srt, second_applied) =
            apply_review_suggestions(&cues, &second_suggestions);
        assert_eq!(second_applied, 1);
        assert!(second_srt.contains("00:00:01,000 --> 00:00:02,000\nA\n"));
        assert!(second_srt.contains("00:00:03,000 --> 00:00:04,000\nB!\n"));

        let both_batch = prepare_review_batch_cues(&cues, 0..2);
        let both_suggestions = parse_and_validate_review_response(
            r#"[{"id":1,"before":"A","after":"A!"},{"id":2,"before":"B","after":"B!"}]"#,
            &both_batch,
        )
        .unwrap();
        assert_eq!(both_suggestions.len(), 2);
        assert_eq!(both_suggestions[0].cue_position, 0);
        assert_eq!(both_suggestions[1].cue_position, 1);
        let (both_srt, both_applied) =
            apply_review_suggestions(&cues, &both_suggestions);
        assert_eq!(both_applied, 2);
        assert!(both_srt.contains("00:00:01,000 --> 00:00:02,000\nA!\n"));
        assert!(both_srt.contains("00:00:03,000 --> 00:00:04,000\nB!\n"));
    }

    #[test]
    fn review_numeric_id_parity() {
        let cues = parse_srt("1\n00:00:01,000 --> 00:00:02,000\nA\n");
        let batch = prepare_review_batch_cues(&cues, 0..1);

        let decimal = parse_and_validate_review_response(
            r#"[{"id":1.0,"before":"A","after":"B"}]"#,
            &batch,
        )
        .unwrap();
        assert_eq!(decimal.len(), 1);
        assert_eq!(decimal[0].after, "B");

        let exponent = parse_and_validate_review_response(
            r#"[{"id":1e0,"before":"A","after":"B"}]"#,
            &batch,
        )
        .unwrap();
        assert_eq!(exponent.len(), 1);
        assert_eq!(exponent[0].after, "B");

        let mixed = parse_and_validate_review_response(
            r#"[{"id":1.5,"before":"A","after":"BAD"},{"id":1,"before":"A","after":"GOOD"}]"#,
            &batch,
        )
        .unwrap();
        assert_eq!(mixed.len(), 1);
        assert_eq!(mixed[0].after, "GOOD");
    }

    // ------------------------------------------------------------------
    // AI Translate protocol
    // ------------------------------------------------------------------

    #[test]
    fn translation_mask_and_restore_inline_tags() {
        let source = "{\\an8}Hello <i>world</i> <b>bold</b>";
        let (masked, tokens) = mask_inline_tags(source);
        assert_eq!(masked, "{{T0}}Hello {{T1}}world{{T2}} {{T3}}bold{{T4}}");
        assert_eq!(
            tokens,
            vec!["{\\an8}", "<i>", "</i>", "<b>", "</b>"]
        );
        let restored = restore_inline_tags(
            "{{T0}}你好 {{T1}}世界{{T2}} {{T3}}粗体{{T4}}",
            &tokens,
        )
        .unwrap();
        assert_eq!(restored, "{\\an8}你好 <i>世界</i> <b>粗体</b>");

        assert_eq!(
            restore_inline_tags("{{T0}}你好", &tokens),
            Err(TranslationParseError::PlaceholderMismatch)
        );
        assert_eq!(
            restore_inline_tags("{{T9}}你好", &tokens),
            Err(TranslationParseError::PlaceholderMismatch)
        );
        assert_eq!(
            restore_inline_tags("{{T0}}{{T0}}你好", &tokens),
            Err(TranslationParseError::PlaceholderMismatch)
        );
    }

    #[test]
    fn translation_prepare_batch_assembles_system_and_user_parts() {
        let cues = parse_srt(
            "1\n00:00:01,000 --> 00:00:02,000\n{\\an8}Hello <i>world</i>.\n\n\
             2\n00:00:03,000 --> 00:00:04,000\nIt's a test?\n\n\
             3\n00:00:05,000 --> 00:00:06,000\nThird line.\n\n\
             4\n00:00:07,000 --> 00:00:08,000\nFourth line.\n",
        );
        let mut existing = HashMap::new();
        existing.insert(1, "已有译文".to_string());
        let mut opts = AiTranslateJobInput {
            custom_style_prompt: Some("自定义风格".to_string()),
            inline_glossary: Some("Alice=爱丽丝".to_string()),
            context_lines: 1,
            context_after_lines: 1,
            strip_filler_words: true,
            ..Default::default()
        };
        let (system, user) = prepare_translation_batch(&cues, &[1, 2], &existing, &opts);
        assert!(system.starts_with("自定义风格\n\n目标语言：简体中文\n\n"));
        assert!(system.contains(LOCKED_ALIGNMENT_PROTOCOL_RULES));
        assert!(system.contains("冗余口语助词精简规则"));
        assert!(system.contains("术语与专有名词表（请严格遵循译名）：\nAlice=爱丽丝"));
        assert!(user.contains("[上文参考（仅供理解上下文，请勿翻译输出）]\n(1) {\\an8}Hello <i>world</i>. => 已有译文"));
        assert!(user.contains("<l id=\"1\">It's a test?</l>"));
        assert!(user.contains("<l id=\"2\">Third line.</l>"));
        assert!(user.contains("[下文参考（仅供理解后续对话与主语指代，请勿翻译输出）]\n(1) Fourth line."));

        opts.prompt_preset = Some("未知预设文本风格".to_string());
        opts.custom_style_prompt = None;
        let (system2, _) = prepare_translation_batch(&cues, &[0], &existing, &opts);
        assert!(system2.starts_with("未知预设文本风格\n\n目标语言：简体中文"));
    }

    #[test]
    fn translation_context_after_saturates() {
        let cues = parse_srt(
            "1\n00:00:01,000 --> 00:00:02,000\nFirst line.\n\n\
             2\n00:00:03,000 --> 00:00:04,000\nSecond line.\n",
        );
        let opts = AiTranslateJobInput {
            context_after_lines: usize::MAX,
            ..Default::default()
        };
        let existing = HashMap::new();
        let (_, user) = prepare_translation_batch(&cues, &[0], &existing, &opts);
        assert!(user.contains(
            "[下文参考（仅供理解后续对话与主语指代，请勿翻译输出）]\n(1) Second line."
        ));
        assert_eq!(user.matches("Second line.").count(), 1);
    }

    #[test]
    fn translation_parse_happy_path_restores_inline_tags() {
        let cues = test_cues();
        let maps = build_translation_placeholder_maps(&cues, &[0, 1]).unwrap();
        let raw = "<l id=\"1\">{{T0}}你好 {{T1}}世界{{T2}}</l>\n<l id=\"2\">这是一个测试？</l>";
        let parsed = parse_and_validate_translation_response(raw, &[1, 2], &maps).unwrap();
        assert_eq!(
            parsed.get(&1).map(String::as_str),
            Some("{\\an8}你好 <i>世界</i>")
        );
        assert_eq!(parsed.get(&2).map(String::as_str), Some("这是一个测试？"));
    }

    #[test]
    fn translation_parse_returns_typed_errors() {
        let cues = test_cues();
        let maps = build_translation_placeholder_maps(&cues, &[0, 1]).unwrap();

        assert_eq!(
            parse_and_validate_translation_response("plain text", &[1, 2], &maps),
            Err(TranslationParseError::NoTags)
        );
        assert_eq!(
            parse_and_validate_translation_response(
                "<l id=\"1\">甲</l><l id=\"1\">乙</l><l id=\"2\">丙</l>",
                &[1, 2],
                &maps
            ),
            Err(TranslationParseError::DuplicateId)
        );
        assert_eq!(
            parse_and_validate_translation_response(
                "<l id=\"1\">甲</l>\n<l id=\"2\">{{T0}}乙{{T1}}{{T2}}</l>",
                &[1],
                &maps
            ),
            Err(TranslationParseError::IdMismatch)
        );
        assert_eq!(
            parse_and_validate_translation_response(
                "<l id=\"1\">{{T0}}甲{{T1}}{{T2}}</l>",
                &[1, 2],
                &maps
            ),
            Err(TranslationParseError::CountMismatch)
        );
        assert_eq!(
            parse_and_validate_translation_response(
                "<l id=\"1\">{{T0}}甲{{T1}}{{T2}}</l><l id=\"2\">   </l>",
                &[1, 2],
                &maps
            ),
            Err(TranslationParseError::EmptyTranslation)
        );
        assert_eq!(
            parse_and_validate_translation_response(
                "<l id=\"1\">{{T0}}甲{{T1}}</l><l id=\"2\">乙</l>",
                &[1, 2],
                &maps
            ),
            Err(TranslationParseError::PlaceholderMismatch)
        );
        assert_eq!(
            parse_and_validate_translation_response(
                "<l id=\"1\">{{T0}}甲{{T0}}{{T1}}{{T2}}</l><l id=\"2\">乙</l>",
                &[1, 2],
                &maps
            ),
            Err(TranslationParseError::PlaceholderMismatch)
        );
    }

    #[test]
    fn translation_finalize_formats_bilingual_target_only_and_both() {
        let cues = parse_srt(
            "1\n00:00:01,000 --> 00:00:02,000\n{\\an8}Hello?\n\n\
             2\n00:00:03,000 --> 00:00:04,000\nAre you ready?\n\n\
             3\n00:00:05,000 --> 00:00:06,000\nFailed line.\n",
        );
        let mut translations = HashMap::new();
        translations.insert(1, "{\\an8}你好？".to_string());
        translations.insert(2, "额 你准备好了吗？".to_string());

        let mut failed = HashMap::new();
        failed.insert(3, "上游超时".to_string());

        let base_opts = AiTranslateJobInput {
            strip_filler_words: true,
            ..Default::default()
        };

        let target_result =
            finalize_and_format_translation_result(&cues, &translations, &failed, &base_opts);
        assert_eq!(target_result.total_cues, 3);
        assert_eq!(target_result.translated_count, 2);
        assert_eq!(target_result.failed_count, 1);
        assert!(target_result.target_only_srt.contains("{\\an8}你好？"));
        assert!(target_result.target_only_srt.contains("你准备好了吗？"));
        assert!(target_result.target_only_srt.contains("Failed line."));
        assert_eq!(target_result.primary_srt, target_result.bilingual_srt);
        assert!(target_result.bilingual_srt.contains("{\\an8}你好\n{\\an8}Hello?"));
        assert!(target_result.bilingual_srt.contains("你准备好了吗\nAre you ready?"));

        let preserve_opts = AiTranslateJobInput {
            strip_chinese_punctuation: false,
            ..base_opts.clone()
        };
        let preserved =
            finalize_and_format_translation_result(&cues, &translations, &failed, &preserve_opts);
        assert!(preserved
            .bilingual_srt
            .contains("{\\an8}你好？\n{\\an8}Hello?"));
        assert!(preserved
            .bilingual_srt
            .contains("你准备好了吗？\nAre you ready?"));

        let mut strip_opts = base_opts.clone();
        strip_opts.strip_chinese_punctuation = true;
        strip_opts.bilingual_order = BilingualOrder::OriginalFirst;
        strip_opts.output_mode = AiTranslateOutputMode::Both;
        let stripped =
            finalize_and_format_translation_result(&cues, &translations, &failed, &strip_opts);
        assert!(stripped.target_only_srt.contains("{\\an8}你好？"));
        assert!(stripped.bilingual_srt.contains("{\\an8}Hello?\n{\\an8}你好"));
        assert!(stripped.bilingual_srt.contains("Are you ready?\n你准备好了吗"));
        assert_eq!(stripped.primary_srt, stripped.bilingual_srt);
        assert!(stripped.cues[2].failed);
        assert_eq!(stripped.cues[2].error.as_deref(), Some("上游超时"));
        assert_eq!(stripped.cues[2].translated, None);

        let mut target_only_opts = strip_opts.clone();
        target_only_opts.output_mode = AiTranslateOutputMode::TargetOnly;
        let target_only =
            finalize_and_format_translation_result(&cues, &translations, &failed, &target_only_opts);
        assert_eq!(target_only.primary_srt, target_only.target_only_srt);
        assert!(target_only.primary_srt.contains("你好？"));
        assert!(!target_only.primary_srt.contains("Are you ready?"));
        assert!(target_only.primary_srt.contains("Failed line."));

        let simple_cues = parse_srt(
            "1\n00:00:01,000 --> 00:00:02,000\nHello?\n",
        );
        let mut simple_translations = HashMap::new();
        simple_translations.insert(1, "你好？".to_string());
        let empty_failed = HashMap::new();

        let default_opts = AiTranslateJobInput::default();
        let default_bilingual = finalize_and_format_translation_result(
            &simple_cues,
            &simple_translations,
            &empty_failed,
            &default_opts,
        );
        assert!(default_bilingual.bilingual_srt.contains("你好\nHello?"));
        assert!(default_bilingual.target_only_srt.contains("你好？"));

        let target_only_opts = AiTranslateJobInput {
            output_mode: AiTranslateOutputMode::TargetOnly,
            ..Default::default()
        };
        let default_target_only = finalize_and_format_translation_result(
            &simple_cues,
            &simple_translations,
            &empty_failed,
            &target_only_opts,
        );
        assert!(default_target_only.primary_srt.contains("你好？"));

        let both_opts = AiTranslateJobInput {
            output_mode: AiTranslateOutputMode::Both,
            ..Default::default()
        };
        let default_both = finalize_and_format_translation_result(
            &simple_cues,
            &simple_translations,
            &empty_failed,
            &both_opts,
        );
        assert!(default_both.target_only_srt.contains("你好？"));
        assert!(default_both.bilingual_srt.contains("你好\nHello?"));
        assert_eq!(default_both.primary_srt, default_both.bilingual_srt);

        let preserve_simple_opts = AiTranslateJobInput {
            strip_chinese_punctuation: false,
            ..Default::default()
        };
        let preserved_simple = finalize_and_format_translation_result(
            &simple_cues,
            &simple_translations,
            &empty_failed,
            &preserve_simple_opts,
        );
        assert!(preserved_simple.bilingual_srt.contains("你好？\nHello?"));
    }

    #[test]
    fn types_serde_contract_and_usage_saturating_add() {
        let mut total = AiUsageSummary {
            prompt_tokens: u64::MAX - 1,
            completion_tokens: 1,
            total_tokens: 2,
            reasoning_tokens: 3,
            cached_tokens: 4,
            request_count: 1,
        };
        total.saturating_add(&AiUsageSummary {
            prompt_tokens: 10,
            completion_tokens: 9,
            total_tokens: 1,
            reasoning_tokens: 1,
            cached_tokens: 1,
            request_count: 2,
        });
        assert_eq!(total.prompt_tokens, u64::MAX);
        assert_eq!(total.completion_tokens, 10);
        assert_eq!(total.request_count, 3);

        let json = serde_json::to_value(&total).unwrap();
        assert_eq!(json["promptTokens"], u64::MAX);
        assert_eq!(json["requestCount"], 3);

        let input: AiReviewJobInput = serde_json::from_str(r#"{"srt":"x"}"#).unwrap();
        assert_eq!(input.language, "English");
        assert_eq!(input.batch_size, 20);
        assert_eq!(input.concurrency, 3);

        let translate: AiTranslateJobInput = serde_json::from_str(r#"{"srt":"x"}"#).unwrap();
        assert_eq!(translate.target_language, "简体中文");
        assert_eq!(translate.output_mode, AiTranslateOutputMode::Bilingual);
        assert_eq!(translate.bilingual_order, BilingualOrder::TargetFirst);
        assert!(translate.strip_chinese_punctuation);

        let mode: AiTranslateOutputMode = serde_json::from_str("\"target_only\"").unwrap();
        assert_eq!(mode, AiTranslateOutputMode::TargetOnly);
        let job_kind: crate::ai_jobs::AiJobKind = serde_json::from_str("\"ai_translate\"").unwrap();
        assert_eq!(job_kind, crate::ai_jobs::AiJobKind::AiTranslate);
    }
}
