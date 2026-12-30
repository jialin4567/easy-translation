//! AI 审阅 / AI 翻译任务的纯数据契约。
//!
//! 所有对外 DTO 使用 `camelCase` 序列化；快照严格脱敏，绝不包含 API Key 或上游原始响应体。

use serde::{Deserialize, Serialize};

use crate::subtitle_ops::BilingualOrder;

fn default_review_language() -> String {
    "English".to_string()
}

fn default_review_batch_size() -> usize {
    20
}

fn default_concurrency() -> usize {
    3
}

fn default_target_language() -> String {
    "简体中文".to_string()
}

fn default_translate_batch_size() -> usize {
    20
}

fn default_context_lines() -> usize {
    3
}

fn default_context_after_lines() -> usize {
    3
}

/// AI 任务类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiJobKind {
    AiReview,
    AiTranslate,
}

impl AiJobKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AiReview => "ai_review",
            Self::AiTranslate => "ai_translate",
        }
    }
}

/// AI 任务状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiJobStatus {
    Queued,
    Running,
    Cancelling,
    Cancelled,
    Done,
    PartialDone,
    Failed,
}

impl AiJobStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Cancelled | Self::Done | Self::PartialDone | Self::Failed
        )
    }
}

/// 累计 token 用量摘要（全字段饱和累加，避免溢出）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiUsageSummary {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub reasoning_tokens: u64,
    pub cached_tokens: u64,
    pub request_count: u64,
}

impl AiUsageSummary {
    /// 将另一份用量饱和累加到当前摘要。
    pub fn saturating_add(&mut self, other: &Self) {
        self.prompt_tokens = self.prompt_tokens.saturating_add(other.prompt_tokens);
        self.completion_tokens = self
            .completion_tokens
            .saturating_add(other.completion_tokens);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(other.reasoning_tokens);
        self.cached_tokens = self.cached_tokens.saturating_add(other.cached_tokens);
        self.request_count = self.request_count.saturating_add(other.request_count);
    }

    /// 返回合并后的新摘要（不修改入参）。
    pub fn merged(&self, other: &Self) -> Self {
        let mut out = *self;
        out.saturating_add(other);
        out
    }

    pub fn is_empty(&self) -> bool {
        self.prompt_tokens == 0
            && self.completion_tokens == 0
            && self.total_tokens == 0
            && self.reasoning_tokens == 0
            && self.cached_tokens == 0
            && self.request_count == 0
    }
}

/// 严格脱敏的 AI 任务快照（IPC / MCP 展示视图）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiJobSnapshot {
    pub job_id: String,
    pub kind: AiJobKind,
    pub status: AiJobStatus,
    pub completed_items: usize,
    pub total_items: usize,
    pub failed_items: usize,
    pub progress_percent: u8,
    pub profile_name: Option<String>,
    pub model: String,
    pub created_at: u64,
    pub started_at: Option<u64>,
    pub finished_at: Option<u64>,
    pub error: Option<String>,
    pub error_code: Option<String>,
    pub usage: AiUsageSummary,
    pub artifact_id: Option<String>,
    pub result_available: bool,
    pub result_expired: bool,
    pub result_bytes: Option<u64>,
}

impl AiJobSnapshot {
    pub fn compute_progress_percent(completed_items: usize, total_items: usize) -> u8 {
        if total_items == 0 {
            return 0;
        }
        let pct = ((completed_items as u128) * 100 / (total_items as u128)).min(100);
        pct as u8
    }
}

/// AI 审阅任务输入。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiReviewJobInput {
    pub srt: String,
    #[serde(default = "default_review_language")]
    pub language: String,
    pub all_caps_to_normal: bool,
    pub custom_rules: Option<String>,
    pub profile_id_or_name: Option<String>,
    #[serde(default = "default_review_batch_size")]
    pub batch_size: usize,
    #[serde(default = "default_concurrency")]
    pub concurrency: usize,
    pub idempotency_key: Option<String>,
}

impl Default for AiReviewJobInput {
    fn default() -> Self {
        Self {
            srt: String::new(),
            language: default_review_language(),
            all_caps_to_normal: false,
            custom_rules: None,
            profile_id_or_name: None,
            batch_size: default_review_batch_size(),
            concurrency: default_concurrency(),
            idempotency_key: None,
        }
    }
}

/// AI 审阅单条建议。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiReviewSuggestion {
    /// 对应字幕条目在文档中的稳定 0-based 位置。
    #[serde(default)]
    pub cue_position: usize,
    /// 对应 SRT 条目的原始编号（`SrtCue.index`），仅用于展示。
    pub cue_index: usize,
    pub category: String,
    pub before: String,
    pub after: String,
    pub reason: String,
}

/// AI 审阅结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiReviewResult {
    pub reviewed_srt: String,
    pub suggestions: Vec<AiReviewSuggestion>,
    pub applied_count: usize,
    pub total_cues: usize,
    pub failed_batches: usize,
}

/// AI 翻译输出模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTranslateOutputMode {
    #[default]
    Bilingual,
    #[serde(alias = "targetOnly")]
    TargetOnly,
    Both,
}

impl AiTranslateOutputMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bilingual => "bilingual",
            Self::TargetOnly => "target_only",
            Self::Both => "both",
        }
    }
}

/// AI 翻译任务输入。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiTranslateJobInput {
    pub srt: String,
    pub profile_id_or_name: Option<String>,
    pub prompt_preset: Option<String>,
    pub custom_style_prompt: Option<String>,
    pub glossary_name: Option<String>,
    pub inline_glossary: Option<String>,
    #[serde(default = "default_target_language")]
    pub target_language: String,
    pub output_mode: AiTranslateOutputMode,
    pub bilingual_order: BilingualOrder,
    pub strip_chinese_punctuation: bool,
    pub strip_filler_words: bool,
    #[serde(default = "default_translate_batch_size")]
    pub batch_size: usize,
    #[serde(default = "default_concurrency")]
    pub concurrency: usize,
    #[serde(default = "default_context_lines")]
    pub context_lines: usize,
    #[serde(default = "default_context_after_lines")]
    pub context_after_lines: usize,
    pub idempotency_key: Option<String>,
}

impl Default for AiTranslateJobInput {
    fn default() -> Self {
        Self {
            srt: String::new(),
            profile_id_or_name: None,
            prompt_preset: None,
            custom_style_prompt: None,
            glossary_name: None,
            inline_glossary: None,
            target_language: default_target_language(),
            output_mode: AiTranslateOutputMode::Bilingual,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: true,
            strip_filler_words: false,
            batch_size: default_translate_batch_size(),
            concurrency: default_concurrency(),
            context_lines: default_context_lines(),
            context_after_lines: default_context_after_lines(),
            idempotency_key: None,
        }
    }
}

/// AI 翻译结果中的单条字幕。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTranslateCueEntry {
    pub index: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub original: String,
    pub translated: Option<String>,
    pub failed: bool,
    pub error: Option<String>,
}

/// AI 翻译结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTranslateResult {
    pub target_only_srt: String,
    pub bilingual_srt: String,
    pub primary_srt: String,
    pub output_mode: AiTranslateOutputMode,
    pub translated_count: usize,
    pub failed_count: usize,
    pub total_cues: usize,
    pub cues: Vec<AiTranslateCueEntry>,
}

/// LLM 调用失败的纯分类，用于重试 / 折半拆分 / 致命中止决策。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiErrorClass {
    PayloadTooLarge413,
    ResponseTooLarge,
    GatewayTimeout504,
    TransientRateOr5xx,
    FatalAuthOrForbidden,
    Aborted,
    ProtocolError,
    UpstreamOther,
}

impl AiErrorClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PayloadTooLarge413 => "payload_too_large_413",
            Self::ResponseTooLarge => "response_too_large",
            Self::GatewayTimeout504 => "gateway_timeout_504",
            Self::TransientRateOr5xx => "transient_rate_or_5xx",
            Self::FatalAuthOrForbidden => "fatal_auth_or_forbidden",
            Self::Aborted => "aborted",
            Self::ProtocolError => "protocol_error",
            Self::UpstreamOther => "upstream_other",
        }
    }

    pub fn is_fatal(self) -> bool {
        matches!(self, Self::FatalAuthOrForbidden | Self::Aborted)
    }

    pub fn is_transient(self) -> bool {
        matches!(self, Self::TransientRateOr5xx | Self::GatewayTimeout504)
    }
}
