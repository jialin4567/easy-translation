//! ASS → PGS 的共享契约，字段名/取值与前端 `src/lib/pgs/types.ts` 完全一致。
//!
//! 所有结构体使用 `camelCase` 序列化，Tauri 命令返回值可直接被前端消费。

use serde::{Deserialize, Serialize};

pub const PGS_ENGINE_IDS: [PgsEngineId; 2] = [PgsEngineId::Mkvtool, PgsEngineId::Ass2bdnxml];
pub const PGS_RESOLUTIONS: [PgsResolution; 3] = [
    PgsResolution::P1920x1080,
    PgsResolution::P3840x2160,
    PgsResolution::P1280x720,
];
pub const PGS_FPS: [PgsFps; 8] = [
    PgsFps::F23_976,
    PgsFps::F24,
    PgsFps::F25,
    PgsFps::F29_97,
    PgsFps::F30,
    PgsFps::F50,
    PgsFps::F59_94,
    PgsFps::F60,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PgsEngineId {
    #[serde(rename = "mkvtool")]
    Mkvtool,
    #[serde(rename = "ass2bdnxml")]
    Ass2bdnxml,
}

impl PgsEngineId {
    pub fn as_str(self) -> &'static str {
        match self {
            PgsEngineId::Mkvtool => "mkvtool",
            PgsEngineId::Ass2bdnxml => "ass2bdnxml",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "mkvtool" => Some(PgsEngineId::Mkvtool),
            "ass2bdnxml" => Some(PgsEngineId::Ass2bdnxml),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            PgsEngineId::Mkvtool => "mkvtool（MkvAutoSubset）",
            PgsEngineId::Ass2bdnxml => "ass2bdnxml（Masaiki）",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PgsResolution {
    #[serde(rename = "1920x1080")]
    P1920x1080,
    #[serde(rename = "3840x2160")]
    P3840x2160,
    #[serde(rename = "1280x720")]
    P1280x720,
}

impl PgsResolution {
    pub fn as_str(self) -> &'static str {
        match self {
            PgsResolution::P1920x1080 => "1920x1080",
            PgsResolution::P3840x2160 => "3840x2160",
            PgsResolution::P1280x720 => "1280x720",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "1920x1080" => Some(PgsResolution::P1920x1080),
            "3840x2160" => Some(PgsResolution::P3840x2160),
            "1280x720" => Some(PgsResolution::P1280x720),
            _ => None,
        }
    }

    /// mkvtool 的 `--resolution` 取值。
    pub fn mkvtool_arg(self) -> &'static str {
        match self {
            PgsResolution::P1920x1080 => "1080p",
            PgsResolution::P3840x2160 => "2160p",
            PgsResolution::P1280x720 => "720p",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PgsFps {
    #[serde(rename = "23.976")]
    F23_976,
    #[serde(rename = "24")]
    F24,
    #[serde(rename = "25")]
    F25,
    #[serde(rename = "29.97")]
    F29_97,
    #[serde(rename = "30")]
    F30,
    #[serde(rename = "50")]
    F50,
    #[serde(rename = "59.94")]
    F59_94,
    #[serde(rename = "60")]
    F60,
}

impl PgsFps {
    pub fn as_str(self) -> &'static str {
        match self {
            PgsFps::F23_976 => "23.976",
            PgsFps::F24 => "24",
            PgsFps::F25 => "25",
            PgsFps::F29_97 => "29.97",
            PgsFps::F30 => "30",
            PgsFps::F50 => "50",
            PgsFps::F59_94 => "59.94",
            PgsFps::F60 => "60",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "23.976" => Some(PgsFps::F23_976),
            "24" => Some(PgsFps::F24),
            "25" => Some(PgsFps::F25),
            "29.97" => Some(PgsFps::F29_97),
            "30" => Some(PgsFps::F30),
            "50" => Some(PgsFps::F50),
            "59.94" => Some(PgsFps::F59_94),
            "60" => Some(PgsFps::F60),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PgsJobStatus {
    Queued,
    Rendering,
    Done,
    Failed,
    Cancelled,
}

/// 引擎不可用的结构化原因（与前端 `PgsEngineReasonCode` 对齐）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PgsEngineReasonCode {
    NotFound,
    ExecFailed,
    Timeout,
    Disabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PgsFontSource {
    Builtin,
    Custom,
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsJobSnapshot {
    pub id: String,
    pub status: PgsJobStatus,
    pub file_name: String,
    pub output_file_name: String,
    pub engine: PgsEngineId,
    pub resolution: PgsResolution,
    pub fps: PgsFps,
    pub fallback_font: Option<String>,
    pub queue_position: usize,
    pub created_at: u64,
    pub started_at: Option<u64>,
    pub finished_at: Option<u64>,
    pub elapsed_ms: u64,
    pub expires_at: Option<u64>,
    pub output_size_bytes: Option<u64>,
    pub error: Option<String>,
    pub error_code: Option<String>,
    pub error_detail: Option<String>,
    pub artifact_expired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsEngineCapability {
    pub id: PgsEngineId,
    pub label: String,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<PgsEngineReasonCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_detail: Option<String>,
    pub supported_resolutions: Vec<PgsResolution>,
    pub supported_fps: Vec<PgsFps>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsLimits {
    pub max_ass_bytes: u64,
    pub max_queue_size: usize,
    pub max_concurrency: usize,
    pub job_timeout_ms: u64,
    pub job_ttl_ms: u64,
    pub metadata_ttl_ms: u64,
    pub max_terminal_jobs: usize,
}

impl Default for PgsLimits {
    fn default() -> Self {
        Self {
            max_ass_bytes: 10 * 1024 * 1024,
            max_queue_size: 5,
            max_concurrency: 1,
            job_timeout_ms: 600_000,
            job_ttl_ms: 3_600_000,
            metadata_ttl_ms: 86_400_000,
            max_terminal_jobs: 50,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsCapabilities {
    pub available: bool,
    pub default_engine: Option<PgsEngineId>,
    pub engines: Vec<PgsEngineCapability>,
    pub font_check_available: bool,
    pub fonts: PgsFontCounts,
    pub limits: PgsLimits,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsFontCounts {
    pub builtin_count: usize,
    pub custom_count: usize,
    pub total_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsFontUsages {
    pub styles: Vec<String>,
    pub inline_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsFontIssue {
    pub name: String,
    pub normalized_name: String,
    pub is_vertical: bool,
    pub usages: PgsFontUsages,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsMatchedFontIssue {
    pub name: String,
    pub normalized_name: String,
    pub is_vertical: bool,
    pub usages: PgsFontUsages,
    pub source: PgsFontSource,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsAvailableFont {
    pub family: String,
    pub source: PgsFontSource,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsFontCheckResult {
    pub matched: Vec<PgsMatchedFontIssue>,
    pub missing: Vec<PgsFontIssue>,
    pub available_fonts: Vec<PgsAvailableFont>,
}

/// 已通过路由层校验的任务创建入参。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsJobInput {
    pub ass_content: String,
    /// 已清洗的基名（不含扩展名）。
    pub base_name: String,
    pub engine: PgsEngineId,
    pub resolution: PgsResolution,
    pub fps: PgsFps,
    pub fallback_font: Option<String>,
}

/// Tauri `pgs_create_job` 的原始入参（尚未校验，字段与前端 `CreatePgsJobInput` 对齐）。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePgsJobRequest {
    pub ass_content: String,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub engine: Option<String>,
    pub resolution: String,
    pub fps: String,
    #[serde(default)]
    pub fallback_font: Option<String>,
}

/// 统一错误体：与 Node API 的 `{ error, code, status, job? }` 语义对齐。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PgsApiError {
    pub status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub message: String,
    /// `pgs_cancel_job` 对已终态任务返回 409 时附带当前快照。
    /// 用 `Box` 装箱：错误体常驻调用栈，避免把 300+ 字节的快照塞进每个 `Result`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job: Option<Box<PgsJobSnapshot>>,
}

impl PgsApiError {
    pub fn new(status: u16, code: Option<&str>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.map(str::to_string),
            message: message.into(),
            job: None,
        }
    }

    pub fn with_code(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self::new(status, Some(code), message)
    }

    pub fn bad_request(code: &str, message: impl Into<String>) -> Self {
        Self::with_code(400, code, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::with_code(404, "JOB_NOT_FOUND", message)
    }

    pub fn unavailable(code: &str, message: impl Into<String>) -> Self {
        Self::with_code(503, code, message)
    }

    pub fn with_job(mut self, job: PgsJobSnapshot) -> Self {
        self.job = Some(Box::new(job));
        self
    }
}

impl std::fmt::Display for PgsApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.code {
            Some(code) => write!(f, "{}（{}）", self.message, code),
            None => write!(f, "{}", self.message),
        }
    }
}

impl std::error::Error for PgsApiError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enums_roundtrip_frontend_values() {
        for resolution in PGS_RESOLUTIONS {
            assert_eq!(PgsResolution::parse(resolution.as_str()), Some(resolution));
            assert_eq!(
                serde_json::to_string(&resolution).unwrap(),
                format!("\"{}\"", resolution.as_str())
            );
        }
        for fps in PGS_FPS {
            assert_eq!(PgsFps::parse(fps.as_str()), Some(fps));
            assert_eq!(
                serde_json::to_string(&fps).unwrap(),
                format!("\"{}\"", fps.as_str())
            );
        }
        assert_eq!(PgsEngineId::parse("mkvtool"), Some(PgsEngineId::Mkvtool));
        assert_eq!(PgsEngineId::parse("nope"), None);
    }

    #[test]
    fn snapshot_serializes_camel_case() {
        let snapshot = PgsJobSnapshot {
            id: "job-1".into(),
            status: PgsJobStatus::Queued,
            file_name: "EP01.ass".into(),
            output_file_name: "EP01.sup".into(),
            engine: PgsEngineId::Mkvtool,
            resolution: PgsResolution::P1920x1080,
            fps: PgsFps::F23_976,
            fallback_font: None,
            queue_position: 1,
            created_at: 1,
            started_at: None,
            finished_at: None,
            elapsed_ms: 0,
            expires_at: None,
            output_size_bytes: None,
            error: None,
            error_code: None,
            error_detail: None,
            artifact_expired: false,
        };
        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(value["fileName"], "EP01.ass");
        assert_eq!(value["outputFileName"], "EP01.sup");
        assert_eq!(value["queuePosition"], 1);
        assert_eq!(value["artifactExpired"], false);
        assert_eq!(value["status"], "queued");
    }

    #[test]
    fn engine_reason_codes_serialize_snake_case() {
        let cases = [
            (PgsEngineReasonCode::NotFound, "\"not_found\""),
            (PgsEngineReasonCode::ExecFailed, "\"exec_failed\""),
            (PgsEngineReasonCode::Timeout, "\"timeout\""),
            (PgsEngineReasonCode::Disabled, "\"disabled\""),
        ];
        for (code, expected) in cases {
            assert_eq!(serde_json::to_string(&code).unwrap(), expected);
            let parsed: PgsEngineReasonCode = serde_json::from_str(expected).unwrap();
            assert_eq!(parsed, code);
        }
    }
}
