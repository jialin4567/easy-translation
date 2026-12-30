//! 字幕大师核心业务 crate。
//!
//! 约束：这里只放纯 Rust 业务逻辑（路径、字体、LLM 代理、ASS→PGS 渲染），
//! **不允许**依赖 `tauri` / GTK / WebKit，便于在 CI 中以纯 headless 方式编译与单测。

pub mod ai_jobs;
pub mod fonts;
pub mod llm;
pub mod mcp;
pub mod media;
pub mod paths;
pub mod pgs;
pub mod presets;
pub mod subtitle;
pub mod subtitle_ops;
pub mod vault;

pub use fonts::{
    list_fonts, read_font_bytes, FontFileError, FontFormat, FontNameInfo, FontSource,
    ServerFontCatalog, ServerFontDirCounts, ServerFontItem, MAX_FONT_BYTES,
};
pub use llm::{
    LlmClient, LlmError, LlmRequest, LlmResponse, DEFAULT_TIMEOUT_MS, MAX_RESPONSE_BYTES,
};
pub use paths::{resolve_safe_file, AppPaths, AppPathsInput, SafePathError};
pub use pgs::{
    CreatePgsJobRequest, PgsApiError, PgsCapabilities, PgsEngineConfig, PgsEngineError,
    PgsEngineErrorCode, PgsEngineId, PgsFontCheckResult, PgsFontSource, PgsFps, PgsJobInput,
    PgsJobManager, PgsJobSnapshot, PgsJobStatus, PgsLimits, PgsResolution,
};
