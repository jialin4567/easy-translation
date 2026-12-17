//! ASS → PGS 渲染子模块。
//!
//! 分层（自底向上，便于单测与替换）：
//! - `types`：前后端共享契约（camelCase，与 `src/lib/pgs/types.ts` 对齐）；
//! - `normalize`：纯文本规则（ASS 校验/提取/替换、颜色规范化、编码解码）；
//! - `config`：环境变量限额与 mkvtool 路径解析；
//! - `fonts`：引擎字体池、字体预检与临时字体目录；
//! - `process_win`：子进程生命周期（Windows Job Object / Unix SIGTERM）；
//! - `engine`：mkvtool 探测、argv 组装、日志脱敏与产物校验；
//! - `manager`：进程内异步队列（FIFO + 并发上限 + TTL 清理）。

pub mod config;
pub mod engine;
pub mod fonts;
pub mod manager;
pub mod normalize;
pub mod process_win;
pub mod types;

pub use config::{limits_from_env, limits_from_map, PgsEngineConfig};
pub use engine::{
    assert_pgs_magic, build_mkvtool_args, detect_capabilities, error_code_map, move_file,
    probe_mkvtool, render_with_mkvtool, run_process, sanitize_detail, EngineProbeResult,
    EngineRenderRequest, EngineRenderResult, PgsEngineError, PgsEngineErrorCode, RunProcessOptions,
    RunProcessOutput,
};
pub use fonts::{
    build_engine_font_dir, build_engine_font_dir_with_gate, check_ass_content_fonts,
    check_ass_fonts, get_pgs_font_catalog, PgsEngineFontRename, PgsFontCatalog, PgsFontFile,
    PgsFsGate,
};
pub use manager::{
    PgsCancelResult, PgsJobManager, PgsRenderContext, PgsRenderer, RenderFuture, SupReadResult,
};
pub use normalize::{
    apply_fallback_fonts, decode_ass_bytes, extract_ass_fonts, find_ass_sections,
    normalize_ass_text, normalize_font_name, normalize_newlines, normalize_style_colors,
    rename_ass_fonts, sanitize_base_name, strip_utf8_bom, validate_ass_content, AssFontRename,
    AssFontUsage, AssSection, AssValidationResult, FontUsages, NormalizedFontName,
};
pub use types::{
    CreatePgsJobRequest, PgsApiError, PgsAvailableFont, PgsCapabilities, PgsEngineCapability,
    PgsEngineId, PgsEngineReasonCode, PgsFontCheckResult, PgsFontCounts, PgsFontIssue,
    PgsFontSource, PgsFontUsages, PgsFps, PgsJobInput, PgsJobSnapshot, PgsJobStatus, PgsLimits,
    PgsMatchedFontIssue, PgsResolution, PGS_ENGINE_IDS, PGS_FPS, PGS_RESOLUTIONS,
};
