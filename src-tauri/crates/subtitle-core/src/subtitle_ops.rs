//! 纯 Rust 字幕后处理操作：
//! 1. 严格 SRT 时间轴校验（不跳过空块、不自动重排编号、保留原始行号）；
//! 2. 有理数精确帧率换算与时间轴整体平移；
//! 3. 中文标点/省略号/口语助词后处理与多版本双语派生（SRT / ASS）。
//!
//! 本模块与前端 `src/modules/translator/srtCodec.ts` 的标点处理逻辑保持行为一致。

use crate::presets::{find_ass_style_preset, AssStylePreset};
use crate::subtitle::{format_srt, srt_to_ass, SrtCue, SrtToAssOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;
use thiserror::Error;

/// SRT 时间码允许的最大毫秒值（`99:59:59,999`）。
pub const MAX_SRT_MS: u64 = 359_999_999;

// ============================================================================
// 严格 SRT 时间轴校验
// ============================================================================

/// 严格校验发现的问题类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineIssueKind {
    MalformedIndex,
    DisorderedIndex,
    MalformedTimestamp,
    InvalidDuration,
    EmptyText,
    Overlap,
}

impl TimelineIssueKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TimelineIssueKind::MalformedIndex => "malformed_index",
            TimelineIssueKind::DisorderedIndex => "disordered_index",
            TimelineIssueKind::MalformedTimestamp => "malformed_timestamp",
            TimelineIssueKind::InvalidDuration => "invalid_duration",
            TimelineIssueKind::EmptyText => "empty_text",
            TimelineIssueKind::Overlap => "overlap",
        }
    }

    pub const ALL: [TimelineIssueKind; 6] = [
        TimelineIssueKind::MalformedIndex,
        TimelineIssueKind::DisorderedIndex,
        TimelineIssueKind::MalformedTimestamp,
        TimelineIssueKind::InvalidDuration,
        TimelineIssueKind::EmptyText,
        TimelineIssueKind::Overlap,
    ];
}

/// 单条结构化时间轴问题。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineIssue {
    pub kind: TimelineIssueKind,
    /// 1-based 原始块序号（按空行分块，包含非法块）。
    pub block_index: usize,
    /// 1-based 原始文件行号（问题所在行；优先指向具体字段行）。
    pub line: usize,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_index: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_index: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overlap_ms: Option<u64>,
}

/// 严格 SRT 时间轴校验结果（camelCase 序列化）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineValidationResult {
    pub valid: bool,
    pub total_blocks: usize,
    pub valid_cues: usize,
    pub issue_count: usize,
    pub counts_by_kind: BTreeMap<String, usize>,
    pub issues: Vec<TimelineIssue>,
}

#[derive(Debug, Clone)]
struct RawBlock {
    block_index: usize,
    start_line: usize,
    lines: Vec<(usize, String)>,
}

fn split_raw_blocks(input: &str) -> Vec<RawBlock> {
    let without_bom = input.strip_prefix('\u{feff}').unwrap_or(input);
    let normalized = without_bom.replace("\r\n", "\n").replace('\r', "\n");
    let mut blocks = Vec::new();
    let mut current: Vec<(usize, String)> = Vec::new();
    let mut current_start_line = 0usize;

    for (idx, line) in normalized.split('\n').enumerate() {
        let line_no = idx + 1;
        if line.trim().is_empty() {
            if !current.is_empty() {
                blocks.push(RawBlock {
                    block_index: blocks.len() + 1,
                    start_line: current_start_line,
                    lines: std::mem::take(&mut current),
                });
            }
            continue;
        }
        if current.is_empty() {
            current_start_line = line_no;
        }
        current.push((line_no, line.to_string()));
    }
    if !current.is_empty() {
        blocks.push(RawBlock {
            block_index: blocks.len() + 1,
            start_line: current_start_line,
            lines: current,
        });
    }
    blocks
}

fn strict_time_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^[ \t]*([0-9]{2,3}):([0-9]{2}):([0-9]{2})[.,]([0-9]{1,3})[ \t]*-->[ \t]*([0-9]{2,3}):([0-9]{2}):([0-9]{2})[.,]([0-9]{1,3})(?:[ \t]+X1:[0-9]+[ \t]+X2:[0-9]+[ \t]+Y1:[0-9]+[ \t]+Y2:[0-9]+)?[ \t]*$",
        )
        .expect("valid strict srt time regex")
    })
}

fn parse_time_parts(h: &str, m: &str, s: &str, frac: &str) -> Result<u64, String> {
    let h: u64 = h.parse().map_err(|_| "invalid hour field".to_string())?;
    let m: u64 = m.parse().map_err(|_| "invalid minute field".to_string())?;
    let s: u64 = s.parse().map_err(|_| "invalid second field".to_string())?;
    if h > 999 {
        return Err("hour out of range".to_string());
    }
    if m > 59 {
        return Err("minute out of range".to_string());
    }
    if s > 59 {
        return Err("second out of range".to_string());
    }
    let frac_val: u64 = frac
        .parse()
        .map_err(|_| "invalid millisecond field".to_string())?;
    let ms = match frac.len() {
        1 => frac_val * 100,
        2 => frac_val * 10,
        3 => frac_val,
        _ => return Err("invalid millisecond precision".to_string()),
    };
    let minutes = h
        .checked_mul(60)
        .and_then(|v| v.checked_add(m))
        .ok_or_else(|| "timestamp overflow".to_string())?;
    let seconds = minutes
        .checked_mul(60)
        .and_then(|v| v.checked_add(s))
        .ok_or_else(|| "timestamp overflow".to_string())?;
    seconds
        .checked_mul(1000)
        .and_then(|v| v.checked_add(ms))
        .ok_or_else(|| "timestamp overflow".to_string())
}

fn parse_timestamp_line(line: &str) -> Result<(u64, u64), String> {
    let caps = strict_time_regex()
        .captures(line)
        .ok_or_else(|| "invalid SRT timestamp line".to_string())?;
    let start = parse_time_parts(&caps[1], &caps[2], &caps[3], &caps[4])?;
    let end = parse_time_parts(&caps[5], &caps[6], &caps[7], &caps[8])?;
    Ok((start, end))
}

struct ParsedCue {
    block_index: usize,
    text: String,
    start_ms: u64,
    end_ms: u64,
}

/// 严格按照 SRT 结构解析并校验全部块。
///
/// 与宽松的 `subtitle::parse_srt` 不同：空块、错误索引、错误时间码都会产生结构化问题，
/// 不会静默跳过或自动重编号。
pub fn validate_srt_timeline(input: &str) -> TimelineValidationResult {
    let blocks = split_raw_blocks(input);
    let mut issues: Vec<TimelineIssue> = Vec::new();
    let mut counts_by_kind: BTreeMap<String, usize> = BTreeMap::new();
    for kind in TimelineIssueKind::ALL {
        counts_by_kind.insert(kind.as_str().to_string(), 0);
    }

    let mut valid_cues = 0usize;
    let mut max_valid_end: Option<u64> = None;

    for block in &blocks {
        let before_issue_count = issues.len();

        // 1) 索引行：仅接受非空 ASCII 数字且 > 0（拒绝 "+1" 等符号前缀）
        let index_line_no = block.lines[0].0;
        let raw_index_line = block.lines[0].1.trim().to_string();
        let digits_only = !raw_index_line.is_empty()
            && raw_index_line.bytes().all(|b| b.is_ascii_digit());
        let parsed_index = if digits_only {
            raw_index_line.parse::<u64>().ok()
        } else {
            None
        };
        match parsed_index {
            Some(value) if value > 0 => {
                let expected = block.block_index as u64;
                if value != expected {
                    issues.push(TimelineIssue {
                        kind: TimelineIssueKind::DisorderedIndex,
                        block_index: block.block_index,
                        line: index_line_no,
                        message: format!(
                            "block {} index {} does not match expected monotonic index {}",
                            block.block_index, value, expected
                        ),
                        raw_index: Some(raw_index_line.clone()),
                        raw_timestamp: None,
                        expected_index: Some(expected),
                        actual_index: i64::try_from(value).ok(),
                        overlap_ms: None,
                    });
                }
            }
            _ => {
                issues.push(TimelineIssue {
                    kind: TimelineIssueKind::MalformedIndex,
                    block_index: block.block_index,
                    line: index_line_no,
                    message: format!(
                        "invalid index {:?}: expected a positive integer",
                        raw_index_line
                    ),
                    raw_index: Some(raw_index_line.clone()),
                    raw_timestamp: None,
                    expected_index: Some(block.block_index as u64),
                    actual_index: raw_index_line.parse::<i64>().ok(),
                    overlap_ms: None,
                });
            }
        }

        // 2) 时间码行
        let mut parsed_time: Option<(u64, u64)> = None;
        let mut duration_valid = false;
        let timestamp_line = block.lines.get(1);
        let timestamp_line_no = timestamp_line.map(|(n, _)| *n).unwrap_or(block.start_line);
        let raw_timestamp = timestamp_line.map(|(_, text)| text.trim().to_string());
        match timestamp_line {
            Some((_, text)) => match parse_timestamp_line(text) {
                Ok((start, end)) => {
                    parsed_time = Some((start, end));
                    if end <= start {
                        issues.push(TimelineIssue {
                            kind: TimelineIssueKind::InvalidDuration,
                            block_index: block.block_index,
                            line: timestamp_line_no,
                            message: format!(
                                "invalid duration: end_ms ({}) must be greater than start_ms ({})",
                                end, start
                            ),
                            raw_index: Some(raw_index_line.clone()),
                            raw_timestamp: raw_timestamp.clone(),
                            expected_index: None,
                            actual_index: None,
                            overlap_ms: None,
                        });
                    } else {
                        duration_valid = true;
                    }
                }
                Err(reason) => {
                    issues.push(TimelineIssue {
                        kind: TimelineIssueKind::MalformedTimestamp,
                        block_index: block.block_index,
                        line: timestamp_line_no,
                        message: format!("malformed timestamp: {reason}"),
                        raw_index: Some(raw_index_line.clone()),
                        raw_timestamp: raw_timestamp.clone(),
                        expected_index: None,
                        actual_index: None,
                        overlap_ms: None,
                    });
                }
            },
            None => {
                issues.push(TimelineIssue {
                    kind: TimelineIssueKind::MalformedTimestamp,
                    block_index: block.block_index,
                    line: timestamp_line_no,
                    message: "missing timestamp line".to_string(),
                    raw_index: Some(raw_index_line.clone()),
                    raw_timestamp: None,
                    expected_index: None,
                    actual_index: None,
                    overlap_ms: None,
                });
            }
        }

        // 3) 正文字段
        let text_lines: Vec<String> = block
            .lines
            .iter()
            .skip(2)
            .map(|(_, line)| line.trim().to_string())
            .filter(|line| !line.is_empty())
            .collect();
        let text_empty = text_lines.is_empty();
        if text_empty {
            let text_line_no = block
                .lines
                .get(2)
                .map(|(n, _)| *n)
                .unwrap_or(timestamp_line_no);
            issues.push(TimelineIssue {
                kind: TimelineIssueKind::EmptyText,
                block_index: block.block_index,
                line: text_line_no,
                message: "cue has no non-whitespace text lines".to_string(),
                raw_index: Some(raw_index_line.clone()),
                raw_timestamp: raw_timestamp.clone(),
                expected_index: None,
                actual_index: None,
                overlap_ms: None,
            });
        }

        // 4) 与之前全部有效字幕条的最大结束时间做重叠检查（避免嵌套短条覆盖长条结束时间）
        if let Some((start, end)) = parsed_time {
            if let Some(prev_end) = max_valid_end {
                if start < prev_end {
                    issues.push(TimelineIssue {
                        kind: TimelineIssueKind::Overlap,
                        block_index: block.block_index,
                        line: timestamp_line_no,
                        message: format!(
                            "cue starts at {} ms before preceding valid cues end at {} ms (overlap {} ms)",
                            start,
                            prev_end,
                            prev_end - start
                        ),
                        raw_index: Some(raw_index_line.clone()),
                        raw_timestamp: raw_timestamp.clone(),
                        expected_index: None,
                        actual_index: None,
                        overlap_ms: Some(prev_end - start),
                    });
                }
            }
            if duration_valid && !text_empty {
                max_valid_end = Some(max_valid_end.map_or(end, |prev| prev.max(end)));
            }
        }

        if issues.len() == before_issue_count {
            valid_cues += 1;
        }
    }

    for issue in &issues {
        if let Some(count) = counts_by_kind.get_mut(issue.kind.as_str()) {
            *count += 1;
        } else {
            counts_by_kind.insert(issue.kind.as_str().to_string(), 1);
        }
    }

    let issue_count = issues.len();
    TimelineValidationResult {
        valid: issue_count == 0,
        total_blocks: blocks.len(),
        valid_cues,
        issue_count,
        counts_by_kind,
        issues,
    }
}

/// 在输入已通过严格校验的前提下提取全部字幕条目。
fn parse_validated_cues(input: &str) -> Result<Vec<ParsedCue>, TimelineOpsError> {
    let validation = validate_srt_timeline(input);
    if !validation.valid {
        let detail = validation
            .issues
            .first()
            .map(|issue| {
                format!(
                    "block {} line {}: {} ({})",
                    issue.block_index,
                    issue.line,
                    issue.message,
                    issue.kind.as_str()
                )
            })
            .unwrap_or_else(|| "invalid SRT timeline".to_string());
        return Err(TimelineOpsError::Validation {
            issue_count: validation.issue_count,
            first_issue: detail,
            issues: validation.issues,
        });
    }

    let blocks = split_raw_blocks(input);
    let mut cues = Vec::with_capacity(blocks.len());
    for block in blocks {
        let (start_ms, end_ms) = parse_timestamp_line(&block.lines[1].1)
            .map_err(|reason| TimelineOpsError::Validation {
                issue_count: 1,
                first_issue: format!(
                    "block {} line {}: {reason}",
                    block.block_index, block.lines[1].0
                ),
                issues: Vec::new(),
            })?;
        let text = block
            .lines
            .iter()
            .skip(2)
            .map(|(_, line)| line.trim())
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        cues.push(ParsedCue {
            block_index: block.block_index,
            text,
            start_ms,
            end_ms,
        });
    }
    Ok(cues)
}

// ============================================================================
// 有理数时间轴换算与平移
// ============================================================================

/// 精确有理数帧率。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FpsRational {
    pub num: u64,
    pub den: u64,
}

fn gcd_u64(mut a: u64, mut b: u64) -> u64 {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

fn gcd_u128(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

impl FpsRational {
    /// 构造并约分有理数帧率，拒绝 0 或分母为 0。
    pub fn new(num: u64, den: u64) -> Result<Self, TimelineOpsError> {
        if num == 0 || den == 0 {
            return Err(TimelineOpsError::InvalidFps(format!(
                "fps must be positive with non-zero denominator, got {num}/{den}"
            )));
        }
        let g = gcd_u64(num, den);
        Ok(Self {
            num: num / g,
            den: den / g,
        })
    }

    /// 解析帧率字符串：
    /// - 标准预设：23.976/24/25/29.97/30/50/59.94/60；
    /// - 显式有理数：`num/den`；
    /// - 正的有限十进制数：转换为精确有理数（如 `25.5` -> `51/2`）。
    pub fn parse(input: &str) -> Result<Self, TimelineOpsError> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Err(TimelineOpsError::InvalidFps("empty fps".to_string()));
        }
        if let Some(preset) = match trimmed {
            "23.976" => Some(Self { num: 24000, den: 1001 }),
            "24" => Some(Self { num: 24, den: 1 }),
            "25" => Some(Self { num: 25, den: 1 }),
            "29.97" => Some(Self { num: 30000, den: 1001 }),
            "30" => Some(Self { num: 30, den: 1 }),
            "50" => Some(Self { num: 50, den: 1 }),
            "59.94" => Some(Self { num: 60000, den: 1001 }),
            "60" => Some(Self { num: 60, den: 1 }),
            _ => None,
        } {
            return Ok(preset);
        }

        if trimmed.contains('/') {
            let parts: Vec<&str> = trimmed.split('/').collect();
            if parts.len() != 2 {
                return Err(TimelineOpsError::InvalidFps(format!(
                    "invalid rational fps: {trimmed:?}"
                )));
            }
            let num = parts[0]
                .trim()
                .parse::<u64>()
                .map_err(|_| TimelineOpsError::InvalidFps(format!("invalid fps numerator: {trimmed:?}")))?;
            let den = parts[1]
                .trim()
                .parse::<u64>()
                .map_err(|_| TimelineOpsError::InvalidFps(format!("invalid fps denominator: {trimmed:?}")))?;
            return Self::new(num, den);
        }

        parse_decimal_fps(trimmed)
    }

    /// 从正有限浮点数构造帧率（按最短十进制表示转换，如 `23.976` 命中标准预设）。
    pub fn from_f64(value: f64) -> Result<Self, TimelineOpsError> {
        if !value.is_finite() || value <= 0.0 {
            return Err(TimelineOpsError::InvalidFps(format!(
                "fps must be a positive finite number, got {value}"
            )));
        }
        let text = format!("{value}");
        Self::parse(&text)
    }
}

fn parse_decimal_fps(input: &str) -> Result<FpsRational, TimelineOpsError> {
    let lower = input.to_ascii_lowercase();
    if lower == "nan" || lower == "inf" || lower == "+inf" || lower == "-inf" || lower == "infinity" || lower == "+infinity" || lower == "-infinity" {
        return Err(TimelineOpsError::InvalidFps(format!(
            "fps must be finite, got {input:?}"
        )));
    }
    let unsigned = input.strip_prefix('+').unwrap_or(input);
    if unsigned.starts_with('-') {
        return Err(TimelineOpsError::InvalidFps(format!(
            "fps must be positive, got {input:?}"
        )));
    }
    let (mantissa, exp) = if let Some(pos) = unsigned.find(['e', 'E']) {
        (&unsigned[..pos], unsigned[pos + 1..].parse::<i32>().ok())
    } else {
        (unsigned, Some(0))
    };
    let exp = exp.ok_or_else(|| TimelineOpsError::InvalidFps(format!("invalid fps exponent: {input:?}")))?;
    if mantissa.is_empty() {
        return Err(TimelineOpsError::InvalidFps(format!("invalid decimal fps: {input:?}")));
    }
    let (int_part, frac_part_raw) = match mantissa.split_once('.') {
        Some((a, b)) => (a, b),
        None => (mantissa, ""),
    };
    if int_part.is_empty() && frac_part_raw.is_empty() {
        return Err(TimelineOpsError::InvalidFps(format!("invalid decimal fps: {input:?}")));
    }
    if !int_part.chars().all(|c| c.is_ascii_digit())
        || !frac_part_raw.chars().all(|c| c.is_ascii_digit())
    {
        return Err(TimelineOpsError::InvalidFps(format!(
            "invalid decimal fps: {input:?}"
        )));
    }
    // 先去掉小数部分尾部多余的零，避免 "24.000000000000000000" 无谓撑大分子/分母。
    let frac_part = frac_part_raw.trim_end_matches('0');

    let mut digits = String::with_capacity(int_part.len() + frac_part.len());
    digits.push_str(int_part);
    digits.push_str(frac_part);
    let trimmed_digits = digits.trim_start_matches('0');
    if trimmed_digits.is_empty() {
        return Err(TimelineOpsError::InvalidFps(format!(
            "fps must be positive, got {input:?}"
        )));
    }
    let num: u128 = trimmed_digits
        .parse::<u128>()
        .map_err(|_| TimelineOpsError::InvalidFps(format!("fps numerator overflow: {input:?}")))?;
    let den: u128 = 10u128
        .checked_pow(frac_part.len() as u32)
        .ok_or_else(|| TimelineOpsError::InvalidFps(format!("fps denominator overflow: {input:?}")))?;

    let mut num = num;
    let mut den = den;
    let exponent_magnitude = exp.unsigned_abs();
    if exp >= 0 {
        let factor = 10u128
            .checked_pow(exponent_magnitude)
            .ok_or_else(|| TimelineOpsError::InvalidFps(format!("fps exponent overflow: {input:?}")))?;
        num = num
            .checked_mul(factor)
            .ok_or_else(|| TimelineOpsError::InvalidFps(format!("fps numerator overflow: {input:?}")))?;
    } else {
        let factor = 10u128
            .checked_pow(exponent_magnitude)
            .ok_or_else(|| TimelineOpsError::InvalidFps(format!("fps exponent overflow: {input:?}")))?;
        den = den
            .checked_mul(factor)
            .ok_or_else(|| TimelineOpsError::InvalidFps(format!("fps denominator overflow: {input:?}")))?;
    }

    let g = gcd_u128(num, den);
    if g == 0 {
        return Err(TimelineOpsError::InvalidFps(format!(
            "fps must be positive, got {input:?}"
        )));
    }
    num /= g;
    den /= g;

    let num_u64 = u64::try_from(num).map_err(|_| {
        TimelineOpsError::InvalidFps(format!("fps numerator out of range: {input:?}"))
    })?;
    let den_u64 = u64::try_from(den).map_err(|_| {
        TimelineOpsError::InvalidFps(format!("fps denominator out of range: {input:?}"))
    })?;
    FpsRational::new(num_u64, den_u64)
}

/// 负数时间戳处理策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum NegativeTimePolicy {
    #[default]
    #[serde(alias = "clamp_to_zero")]
    ClampToZero,
    #[serde(alias = "drop_cue")]
    DropCue,
    Error,
}

/// 时间轴调整选项。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AdjustTimelineOptions {
    pub source_fps: FpsRational,
    pub target_fps: FpsRational,
    pub offset_ms: i64,
    pub negative_time_policy: NegativeTimePolicy,
}

impl Default for AdjustTimelineOptions {
    fn default() -> Self {
        Self {
            source_fps: FpsRational { num: 24, den: 1 },
            target_fps: FpsRational { num: 24, den: 1 },
            offset_ms: 0,
            negative_time_policy: NegativeTimePolicy::ClampToZero,
        }
    }
}

/// 时间轴调整结果（camelCase 序列化）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustTimelineResult {
    pub srt: String,
    pub total_cues: usize,
    pub output_cues: usize,
    pub clamped_cues: usize,
    pub dropped_cues: usize,
}

#[derive(Debug, Error)]
pub enum TimelineOpsError {
    #[error("invalid fps: {0}")]
    InvalidFps(String),
    #[error("invalid SRT timeline: {issue_count} issue(s), first: {first_issue}")]
    Validation {
        issue_count: usize,
        first_issue: String,
        issues: Vec<TimelineIssue>,
    },
    #[error("negative timestamp in block {block_index}: start={start_ms}ms end={end_ms}ms")]
    NegativeTimestamp {
        block_index: usize,
        start_ms: i128,
        end_ms: i128,
    },
    #[error("timestamp overflow in block {block_index}: start={start_ms}ms end={end_ms}ms exceeds MAX_SRT_MS={max_ms}")]
    TimestampOverflow {
        block_index: usize,
        start_ms: i128,
        end_ms: i128,
        max_ms: u64,
    },
    #[error("arithmetic overflow while scaling timestamp")]
    ArithmeticOverflow,
}

/// 计算 `a * b` 的精确 192 位无符号乘积，返回小端 64 位字 `[low, mid, high]`。
fn mul_u64_u128_192(a: u64, b: u128) -> [u64; 3] {
    const LOW64: u128 = u64::MAX as u128;
    let a = a as u128;
    let b_lo = b & LOW64;
    let b_hi = b >> 64;
    let p0 = a * b_lo;
    let p1 = a * b_hi;
    let w0 = p0 as u64;
    let mid = (p0 >> 64) + (p1 & LOW64);
    let w1 = mid as u64;
    let carry = mid >> 64;
    let w2 = (p1 >> 64) + carry;
    [w0, w1, w2 as u64]
}

/// 精确计算 192 位无符号整数除以 `u128` 的商与余数。
///
/// 商超出 `u128` 时返回 `None`。
fn div_rem_u192_by_u128(value: [u64; 3], den: u128) -> Option<(u128, u128)> {
    if den == 0 {
        return None;
    }
    let mut remainder: u128 = 0;
    let mut quotient: u128 = 0;
    for bit in (0..192).rev() {
        let word = value[bit / 64];
        let incoming = ((word >> (bit % 64)) & 1) as u128;
        let carry = remainder >> 127;
        let shifted = (remainder << 1) | incoming;
        let q_bit;
        if carry == 1 {
            // 真实值 = 2^128 + shifted，必然 >= den；结果仍落在 u128 内。
            remainder = shifted.wrapping_sub(den);
            q_bit = true;
        } else if shifted >= den {
            remainder = shifted - den;
            q_bit = true;
        } else {
            remainder = shifted;
            q_bit = false;
        }
        if q_bit {
            if bit >= 128 {
                return None;
            }
            quotient |= 1u128 << bit;
        }
    }
    Some((quotient, remainder))
}

/// 使用已交叉约分后的精确比例 `ratio_num / ratio_den` 换算毫秒，四舍五入远离零。
fn scale_ms_by_ratio(
    t_ms: u64,
    ratio_num: u128,
    ratio_den: u128,
) -> Result<i128, TimelineOpsError> {
    if ratio_den == 0 {
        return Err(TimelineOpsError::InvalidFps(
            "zero denominator in fps scaling".to_string(),
        ));
    }
    // 拆分整数部分与真分数部分，避免 t_ms * ratio_num 在 u128 中溢出。
    let q0 = ratio_num / ratio_den;
    let r0 = ratio_num % ratio_den;
    let base = (t_ms as u128)
        .checked_mul(q0)
        .ok_or(TimelineOpsError::ArithmeticOverflow)?;
    let product = mul_u64_u128_192(t_ms, r0);
    let (q_rem, remainder) = div_rem_u192_by_u128(product, ratio_den)
        .ok_or(TimelineOpsError::ArithmeticOverflow)?;
    let quotient = base
        .checked_add(q_rem)
        .ok_or(TimelineOpsError::ArithmeticOverflow)?;
    let rounded = if remainder >= ratio_den - remainder {
        quotient
            .checked_add(1)
            .ok_or(TimelineOpsError::ArithmeticOverflow)?
    } else {
        quotient
    };
    i128::try_from(rounded).map_err(|_| TimelineOpsError::ArithmeticOverflow)
}

/// 将 SRT 时间轴从 `source_fps` 精确换算到 `target_fps`，并应用毫秒级整体平移。
pub fn adjust_srt_timeline(
    input: &str,
    options: &AdjustTimelineOptions,
) -> Result<AdjustTimelineResult, TimelineOpsError> {
    let source_fps = FpsRational::new(options.source_fps.num, options.source_fps.den)?;
    let target_fps = FpsRational::new(options.target_fps.num, options.target_fps.den)?;

    // 交叉约分 source.num/target.num 与 source.den/target.den，避免大数相乘导致假溢出。
    let gcd_num = gcd_u64(source_fps.num, target_fps.num);
    let gcd_den = gcd_u64(source_fps.den, target_fps.den);
    let src_num = (source_fps.num / gcd_num) as u128;
    let dst_num = (target_fps.num / gcd_num) as u128;
    let src_den = (source_fps.den / gcd_den) as u128;
    let dst_den = (target_fps.den / gcd_den) as u128;
    let ratio_num = src_num
        .checked_mul(dst_den)
        .ok_or(TimelineOpsError::ArithmeticOverflow)?;
    let ratio_den = src_den
        .checked_mul(dst_num)
        .ok_or(TimelineOpsError::ArithmeticOverflow)?;

    let cues = parse_validated_cues(input)?;
    let total_cues = cues.len();
    let mut output: Vec<SrtCue> = Vec::with_capacity(cues.len());
    let mut clamped_cues = 0usize;
    let mut dropped_cues = 0usize;

    for cue in cues {
        let scaled_start = scale_ms_by_ratio(cue.start_ms, ratio_num, ratio_den)?;
        let scaled_end = scale_ms_by_ratio(cue.end_ms, ratio_num, ratio_den)?;
        let start = scaled_start
            .checked_add(options.offset_ms as i128)
            .ok_or(TimelineOpsError::ArithmeticOverflow)?;
        let end = scaled_end
            .checked_add(options.offset_ms as i128)
            .ok_or(TimelineOpsError::ArithmeticOverflow)?;

        let (new_start, new_end) = match options.negative_time_policy {
            NegativeTimePolicy::ClampToZero => {
                let mut ns = start;
                let mut ne = end;
                let mut clamped = false;
                if ns < 0 {
                    ns = 0;
                    clamped = true;
                }
                if ne < ns + 1 {
                    ne = ns + 1;
                    clamped = true;
                }
                if ns > MAX_SRT_MS as i128 || ne > MAX_SRT_MS as i128 {
                    return Err(TimelineOpsError::TimestampOverflow {
                        block_index: cue.block_index,
                        start_ms: ns,
                        end_ms: ne,
                        max_ms: MAX_SRT_MS,
                    });
                }
                if clamped {
                    clamped_cues += 1;
                }
                (ns as u64, ne as u64)
            }
            NegativeTimePolicy::DropCue => {
                if end <= 0 {
                    dropped_cues += 1;
                    continue;
                }
                let mut ns = start;
                let mut ne = end;
                let mut clamped = false;
                if ns < 0 {
                    ns = 0;
                    clamped = true;
                }
                if ne < ns + 1 {
                    ne = ns + 1;
                }
                if ns > MAX_SRT_MS as i128 || ne > MAX_SRT_MS as i128 {
                    return Err(TimelineOpsError::TimestampOverflow {
                        block_index: cue.block_index,
                        start_ms: ns,
                        end_ms: ne,
                        max_ms: MAX_SRT_MS,
                    });
                }
                if clamped {
                    clamped_cues += 1;
                }
                (ns as u64, ne as u64)
            }
            NegativeTimePolicy::Error => {
                if start < 0 || end < 0 {
                    return Err(TimelineOpsError::NegativeTimestamp {
                        block_index: cue.block_index,
                        start_ms: start,
                        end_ms: end,
                    });
                }
                let ns = start;
                let mut ne = end;
                if ne < ns + 1 {
                    ne = ns + 1;
                }
                if ns > MAX_SRT_MS as i128 || ne > MAX_SRT_MS as i128 {
                    return Err(TimelineOpsError::TimestampOverflow {
                        block_index: cue.block_index,
                        start_ms: ns,
                        end_ms: ne,
                        max_ms: MAX_SRT_MS,
                    });
                }
                (ns as u64, ne as u64)
            }
        };

        output.push(SrtCue {
            index: output.len() + 1,
            start_ms: new_start,
            end_ms: new_end,
            text: cue.text,
        });
    }

    let srt = format_srt(&output);
    Ok(AdjustTimelineResult {
        srt,
        total_cues,
        output_cues: output.len(),
        clamped_cues,
        dropped_cues,
    })
}

/// 便捷入口：直接传入源/目标帧率、偏移量与负数策略。
pub fn adjust_srt_timeline_with_fps(
    input: &str,
    source_fps: FpsRational,
    target_fps: FpsRational,
    offset_ms: i64,
    negative_time_policy: NegativeTimePolicy,
) -> Result<AdjustTimelineResult, TimelineOpsError> {
    adjust_srt_timeline(
        input,
        &AdjustTimelineOptions {
            source_fps,
            target_fps,
            offset_ms,
            negative_time_policy,
        },
    )
}

// ============================================================================
// 中文标点后处理（与前端 srtCodec.ts 行为对齐）
// ============================================================================

const MUSIC_NOTES: [char; 4] = ['♪', '♩', '♫', '♬'];
const PENDING_SPACE: char = '\u{E000}';

fn inline_tag_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\{\\[^}]*\}|</?(?:i|b|u|s|font)(?:\s+[^>]*)?>")
            .expect("valid inline tag regex")
    })
}

fn protected_segment_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\{\\[^}]*\}|</?(?:i|b|u|s|font)(?:\s+[^>]*)?>|(?:https?://|www\.)[^\s<>{}'"`，。！？；：、（）【】《》「」『』…]+"#,
        )
        .expect("valid protected segment regex")
    })
}

fn source_interruption_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\.{3,}|…|-{2,}|[—–]|⋯").expect("valid interruption regex"))
}

fn trailing_ellipsis_decor_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)[ \t]*(?:…+|\.{3,})[ \t]*((?:(?:[♪♩♫♬]|\{\\[^{}\r\n]*\}|</?(?:i|b|u|s|font)(?:\s+[^>]*)?>)[ \t]*)*)$",
        )
        .expect("valid trailing ellipsis regex")
    })
}

fn visible_char_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[\p{L}\p{N}]").expect("valid visible char regex"))
}

fn standalone_filler_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[额呃啊哦嗯哎\s\p{P}\p{S}]+$").expect("valid standalone filler regex")
    })
}

fn multi_space_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r" {2,}").expect("valid multi-space regex"))
}

fn is_visible_char(ch: char) -> bool {
    let mut buf = [0u8; 4];
    visible_char_regex().is_match(ch.encode_utf8(&mut buf))
}

fn is_music_note(ch: char) -> bool {
    MUSIC_NOTES.contains(&ch)
}

fn is_chinese_target_language(target_language: Option<&str>) -> bool {
    let Some(value) = target_language.map(str::trim).filter(|v| !v.is_empty()) else {
        return true;
    };
    if value.contains("中文") || value.contains('繁') || value.contains('简') {
        return true;
    }
    let lower = value.to_ascii_lowercase();
    lower.contains("chinese") || lower.contains("zh")
}

#[derive(Debug, Clone)]
struct Segment {
    text: String,
    protected: bool,
}

impl Segment {
    fn is_style_tag(&self) -> bool {
        self.protected && (self.text.starts_with('<') || self.text.starts_with('{'))
    }
}

fn split_inline_tags(text: &str) -> Vec<Segment> {
    let mut segments = Vec::new();
    let mut cursor = 0usize;
    for m in inline_tag_regex().find_iter(text) {
        if m.start() > cursor {
            segments.push(Segment {
                text: text[cursor..m.start()].to_string(),
                protected: false,
            });
        } else if m.start() == cursor {
            segments.push(Segment {
                text: String::new(),
                protected: false,
            });
        }
        segments.push(Segment {
            text: m.as_str().to_string(),
            protected: true,
        });
        cursor = m.end();
    }
    segments.push(Segment {
        text: text[cursor..].to_string(),
        protected: false,
    });
    segments
}

/// 按受保护片段（内联样式标签、URL）切分文本，偶数位为普通正文、奇数位为受保护片段。
fn split_protected_segments(text: &str) -> Vec<Segment> {
    let mut segments = Vec::new();
    let mut cursor = 0usize;
    let mut search_from = 0usize;

    while let Some(m) = protected_segment_regex().find_at(text, search_from) {
        let raw = m.as_str();
        let start = m.start();
        let original_end = m.end();
        let is_inline_tag = raw.starts_with('<') || raw.starts_with('{');
        let mut token = raw.to_string();
        let mut end = original_end;

        if !is_inline_tag {
            let trimmed = raw.trim_end_matches(['.', ',', '!', '?', ';', ':', '\'', '"', ')', ']']);
            if trimmed.is_empty() {
                search_from = original_end;
                continue;
            }
            if trimmed.len() < raw.len() {
                token = trimmed.to_string();
                end = start + token.len();
            }
        }

        segments.push(Segment {
            text: text[cursor..start].to_string(),
            protected: false,
        });
        segments.push(Segment {
            text: token,
            protected: true,
        });
        cursor = end;
        search_from = end;
    }

    segments.push(Segment {
        text: text[cursor..].to_string(),
        protected: false,
    });
    segments
}

fn strip_protected_segments(text: &str) -> String {
    split_protected_segments(text)
        .into_iter()
        .filter(|seg| !seg.protected)
        .map(|seg| seg.text)
        .collect::<Vec<_>>()
        .join("")
}

fn strip_inline_tags(text: &str) -> String {
    inline_tag_regex().replace_all(text, "").into_owned()
}

fn is_opening_style_tag(tag: &str) -> bool {
    if tag.starts_with('{') {
        return true;
    }
    if tag.starts_with('<') {
        return !tag.starts_with("</");
    }
    false
}

fn trailing_opening_style_tag_start(text: &str) -> Option<usize> {
    let matches: Vec<_> = inline_tag_regex().find_iter(text).collect();
    let mut current_end = text.len();
    let mut found = false;
    for m in matches.into_iter().rev() {
        if m.end() != current_end {
            break;
        }
        if !is_opening_style_tag(m.as_str()) {
            break;
        }
        current_end = m.start();
        found = true;
    }
    if found && current_end < text.len() {
        Some(current_end)
    } else {
        None
    }
}

/// 在待补空格处插入单个空格；若末尾是紧邻正文的开标签，则把空格放到开标签之外。
fn insert_space_before_content(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let insert_at = match trailing_opening_style_tag_start(text) {
        Some(idx) if idx > 0 => idx,
        _ => text.len(),
    };
    if let Some(before) = text[..insert_at].chars().last() {
        if before.is_whitespace() {
            return text.to_string();
        }
    }
    format!("{} {}", &text[..insert_at], &text[insert_at..])
}

fn restore_url_placeholders(value: &str, urls: &[String]) -> String {
    if urls.is_empty() {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    let marker_len = '\u{E000}'.len_utf8();
    let end_len = '\u{E001}'.len_utf8();
    while let Some(pos) = rest.find('\u{E000}') {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + marker_len..];
        if let Some(end_rel) = after.find('\u{E001}') {
            let digits = &after[..end_rel];
            if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
                if let Ok(index) = digits.parse::<usize>() {
                    if let Some(url) = urls.get(index) {
                        out.push_str(url);
                        rest = &after[end_rel + end_len..];
                        continue;
                    }
                }
            }
        }
        out.push('\u{E000}');
        rest = &rest[pos + marker_len..];
    }
    out.push_str(rest);
    out
}

fn normalize_ellipsis_chars(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '.' {
            let start = i;
            while i < chars.len() && chars[i] == '.' {
                i += 1;
            }
            if i - start >= 3 {
                out.push('…');
                out.push('…');
            } else {
                for _ in start..i {
                    out.push('.');
                }
            }
            continue;
        }
        if chars[i] == '…' {
            while i < chars.len() && chars[i] == '…' {
                i += 1;
            }
            out.push('…');
            out.push('…');
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn ass_override_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{\\[^{}\r\n]*\}").expect("valid ass regex"))
}

fn meaningful_after_ellipsis_strip(text: &str) -> bool {
    let without_tags = strip_inline_tags(text);
    let without_ass = ass_override_regex()
        .replace_all(&without_tags, "")
        .into_owned();
    without_ass
        .chars()
        .any(|ch| !is_music_note(ch) && !ch.is_whitespace())
}

/// 安全规范化译文省略号（默认目标语言为中文）。
pub fn normalize_translated_ellipsis(translated: &str, source: &str) -> String {
    normalize_translated_ellipsis_with_language(translated, source, None)
}

/// 带目标语言参数的省略号规范化。
pub fn normalize_translated_ellipsis_with_language(
    translated: &str,
    source: &str,
    target_language: Option<&str>,
) -> String {
    if translated.is_empty() {
        return String::new();
    }
    let normalize_chinese = is_chinese_target_language(target_language);
    let segments = split_protected_segments(translated);
    let mut protected_urls: Vec<String> = Vec::new();
    let mut normalized = String::new();

    for seg in &segments {
        if seg.protected {
            if seg.is_style_tag() {
                normalized.push_str(&seg.text);
            } else {
                let placeholder = format!("\u{E000}{}\u{E001}", protected_urls.len());
                protected_urls.push(seg.text.clone());
                normalized.push_str(&placeholder);
            }
        } else if !normalize_chinese {
            normalized.push_str(&seg.text);
        } else {
            normalized.push_str(&normalize_ellipsis_chars(&seg.text));
        }
    }

    let plain_source = strip_protected_segments(source);
    if source_interruption_regex().is_match(&plain_source) {
        return restore_url_placeholders(&normalized, &protected_urls);
    }

    for _guard in 0..8 {
        let Some(caps) = trailing_ellipsis_decor_regex().captures(&normalized) else {
            break;
        };
        let Some(full) = caps.get(0) else {
            break;
        };
        let decor = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let next = format!("{}{}", &normalized[..full.start()], decor);
        if !meaningful_after_ellipsis_strip(&next) {
            break;
        }
        normalized = next;
    }

    restore_url_placeholders(&normalized, &protected_urls)
}

fn has_visible_before(segments: &[Segment], seg_idx: usize) -> bool {
    let mut j = seg_idx as isize - 1;
    while j >= 0 {
        let candidate = &segments[j as usize];
        if candidate.protected {
            // 受保护的 URL 等非样式片段本身包含可见正文。
            if !candidate.is_style_tag() {
                return true;
            }
        } else if !candidate.text.is_empty() {
            return candidate
                .text
                .chars()
                .last()
                .map(is_visible_char)
                .unwrap_or(false);
        }
        j -= 1;
    }
    false
}

fn has_visible_after(segments: &[Segment], seg_idx: usize) -> bool {
    let mut j = seg_idx + 1;
    while j < segments.len() {
        let candidate = &segments[j];
        if candidate.protected {
            // 受保护的 URL 等非样式片段本身包含可见正文。
            if !candidate.is_style_tag() {
                return true;
            }
        } else if !candidate.text.is_empty() {
            return candidate
                .text
                .chars()
                .next()
                .map(is_visible_char)
                .unwrap_or(false);
        }
        j += 1;
    }
    false
}

fn remove_punctuation_runs(
    segments: &[Segment],
    seg_idx: usize,
    text: &str,
    mark: char,
) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == mark {
            let start = i;
            while i < chars.len() && chars[i] == mark {
                i += 1;
            }
            let prev_visible = if start > 0 {
                is_visible_char(chars[start - 1])
            } else {
                has_visible_before(segments, seg_idx)
            };
            let next_visible = if i < chars.len() {
                is_visible_char(chars[i])
            } else {
                has_visible_after(segments, seg_idx)
            };
            if prev_visible && next_visible {
                out.push(PENDING_SPACE);
            }
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn flush_pending_space(output: &mut String, pending: &mut bool) {
    if !*pending {
        return;
    }
    *pending = false;
    *output = insert_space_before_content(output);
}

/// 规范化中文译文标点（默认目标语言为中文）。
pub fn normalize_chinese_punctuation(translated: &str, original_text: &str) -> String {
    normalize_chinese_punctuation_with_language(translated, original_text, None)
}

/// 带目标语言参数的中文标点规范化。
pub fn normalize_chinese_punctuation_with_language(
    translated: &str,
    original_text: &str,
    target_language: Option<&str>,
) -> String {
    if translated.is_empty() {
        return String::new();
    }
    if !is_chinese_target_language(target_language) {
        return translated.to_string();
    }

    let plain_source = strip_protected_segments(original_text);
    let source_has_question = plain_source
        .chars()
        .any(|ch| matches!(ch, '?' | '？' | '¿'));
    let source_has_exclamation = plain_source
        .chars()
        .any(|ch| matches!(ch, '!' | '！' | '¡'));

    let segments = split_protected_segments(translated);
    let processed: Vec<Segment> = segments
        .iter()
        .enumerate()
        .map(|(idx, seg)| {
            if seg.protected {
                return seg.clone();
            }
            let mut out = seg.text.replace('?', "？").replace('!', "！");
            if !source_has_question {
                out = remove_punctuation_runs(&segments, idx, &out, '？');
            }
            if !source_has_exclamation {
                out = remove_punctuation_runs(&segments, idx, &out, '！');
            }
            Segment {
                text: out,
                protected: false,
            }
        })
        .collect();

    let mut output = String::new();
    let mut pending_space = false;
    for token in &processed {
        if token.protected {
            if token.is_style_tag() {
                output.push_str(&token.text);
            } else {
                flush_pending_space(&mut output, &mut pending_space);
                output.push_str(&token.text);
            }
            continue;
        }
        let parts: Vec<&str> = token.text.split(PENDING_SPACE).collect();
        for (part_idx, part) in parts.iter().enumerate() {
            if part_idx > 0 {
                pending_space = true;
            }
            if part.is_empty() {
                continue;
            }
            if pending_space {
                flush_pending_space(&mut output, &mut pending_space);
            }
            output.push_str(part);
        }
    }

    output
}

fn push_pause_space(out: &mut String, allow_leading_space: bool) {
    if out.is_empty() {
        if allow_leading_space {
            out.push(' ');
        }
    } else if !out.ends_with(' ') {
        out.push(' ');
    }
}

fn push_source_space(out: &mut String, allow_leading_space: bool) {
    if !out.is_empty() {
        if !out.ends_with(' ') {
            out.push(' ');
        }
    } else if allow_leading_space {
        out.push(' ');
    }
}

fn is_bilingual_space_punctuation(ch: char) -> bool {
    matches!(ch, ',' | '，' | '、' | ';' | '；')
}

fn is_bilingual_clear_punctuation(ch: char) -> bool {
    matches!(
        ch,
        '?' | '？'
            | '!'
            | '！'
            | '。'
            | '…'
            | '"'
            | '“'
            | '”'
            | '「'
            | '」'
            | '『'
            | '』'
            | '《'
            | '》'
            | '〈'
            | '〉'
            | '—'
            | '–'
    )
}

fn strip_bilingual_segment(seg: &str, allow_leading_space: bool) -> String {
    let chars: Vec<char> = seg.chars().collect();
    let mut out = String::new();
    for i in 0..chars.len() {
        let ch = chars[i];
        let prev = if i > 0 { Some(chars[i - 1]) } else { None };
        let next = if i + 1 < chars.len() {
            Some(chars[i + 1])
        } else {
            None
        };

        if ch.is_whitespace() {
            push_source_space(&mut out, allow_leading_space);
            continue;
        }
        if is_music_note(ch) {
            out.push(ch);
            continue;
        }
        if ch == '.' {
            if prev.map(|c| c.is_ascii_digit()).unwrap_or(false)
                && next.map(|c| c.is_ascii_digit()).unwrap_or(false)
            {
                out.push(ch);
            }
            continue;
        }
        if ch == ':' || ch == '：' {
            if prev.map(|c| c.is_ascii_digit()).unwrap_or(false)
                && next.map(|c| c.is_ascii_digit()).unwrap_or(false)
            {
                out.push(ch);
            } else {
                push_pause_space(&mut out, allow_leading_space);
            }
            continue;
        }
        if is_bilingual_space_punctuation(ch) {
            push_pause_space(&mut out, allow_leading_space);
            continue;
        }
        if is_bilingual_clear_punctuation(ch) {
            continue;
        }
        if ch == '\'' || ch == '’' {
            if prev.map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
                && next.map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
            {
                out.push(ch);
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn is_bilingual_pause_char(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            ',' | '，' | '、' | ';' | '；' | ':' | '：'
        )
}

/// 双语模式中文行专用标点清理（默认目标语言为中文）。
pub fn strip_chinese_punctuation_for_bilingual(text: &str) -> String {
    strip_chinese_punctuation_for_bilingual_with_language(text, None)
}

/// 带目标语言参数的双语中文行标点清理。
pub fn strip_chinese_punctuation_for_bilingual_with_language(
    text: &str,
    target_language: Option<&str>,
) -> String {
    if text.is_empty() {
        return String::new();
    }
    if !is_chinese_target_language(target_language) {
        return text.to_string();
    }

    let segments = split_protected_segments(text);
    let segment_has_visible_content =
        |seg: &Segment| !strip_bilingual_segment(&seg.text, true).trim().is_empty();

    let has_visible_before_local = |seg_idx: usize| -> bool {
        let mut j = seg_idx as isize - 1;
        while j >= 0 {
            let candidate = &segments[j as usize];
            if candidate.protected {
                if candidate.is_style_tag() {
                    j -= 1;
                    continue;
                }
                return true;
            }
            if segment_has_visible_content(candidate) {
                return true;
            }
            j -= 1;
        }
        false
    };

    let has_visible_after_local = |seg_idx: usize| -> bool {
        let mut j = seg_idx + 1;
        while j < segments.len() {
            let candidate = &segments[j];
            if candidate.protected {
                if candidate.is_style_tag() {
                    j += 1;
                    continue;
                }
                return true;
            }
            if segment_has_visible_content(candidate) {
                return true;
            }
            j += 1;
        }
        false
    };

    let mut output = String::new();
    let mut pending_external_space = false;

    for (idx, seg) in segments.iter().enumerate() {
        if seg.protected {
            if seg.is_style_tag() {
                output.push_str(&seg.text);
            } else {
                flush_pending_space(&mut output, &mut pending_external_space);
                output.push_str(&seg.text);
            }
            continue;
        }

        let cleaned = strip_bilingual_segment(&seg.text, has_visible_before_local(idx));
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            if seg.text.chars().any(is_bilingual_pause_char)
                && has_visible_before_local(idx)
                && has_visible_after_local(idx)
            {
                pending_external_space = true;
            }
            continue;
        }

        let leading_len = cleaned.len() - cleaned.trim_start().len();
        let trailing_len = cleaned.len() - cleaned.trim_end().len();
        let content = &cleaned[leading_len..cleaned.len() - trailing_len];

        if leading_len > 0 {
            pending_external_space = true;
        }
        if pending_external_space {
            flush_pending_space(&mut output, &mut pending_external_space);
        }
        output.push_str(content);
        if trailing_len > 0 {
            pending_external_space = true;
        }
    }

    output.trim().to_string()
}

fn is_filler_boundary_char(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '，' | ',' | '、' | '；' | ';' | '：' | ':'
        )
}

fn is_filler_sep_punct(ch: char) -> bool {
    matches!(
        ch,
        '，' | ',' | '、' | '；' | ';' | '：' | ':'
    )
}

/// 在候选位置 `start`（直接指向助词字符）匹配孤立口语助词：
/// 要求位于行首或前一个字符是边界字符，消费助词及其后的分隔符，返回下一个可见字符位置（不消费该字符）。
fn isolated_filler_match_end(chars: &[char], start: usize, fillers: &[char]) -> Option<usize> {
    if start >= chars.len() || !fillers.contains(&chars[start]) {
        return None;
    }
    if start > 0 && !is_filler_boundary_char(chars[start - 1]) {
        return None;
    }
    let sep_start = start + 1;
    let mut p = sep_start;
    while p < chars.len() && matches!(chars[p], ' ' | '\t') {
        p += 1;
    }
    if p < chars.len() && is_filler_sep_punct(chars[p]) {
        let mut q = p + 1;
        while q < chars.len() && matches!(chars[q], ' ' | '\t') {
            q += 1;
        }
        if q < chars.len() && is_visible_char(chars[q]) {
            return Some(q);
        }
        return None;
    }
    if p == sep_start {
        return None;
    }
    if p < chars.len() && is_visible_char(chars[p]) {
        return Some(p);
    }
    None
}

fn count_isolated_fillers(seg: &str, fillers: &[char]) -> usize {
    let chars: Vec<char> = seg.chars().collect();
    let mut count = 0usize;
    let mut i = 0usize;
    while i < chars.len() {
        if let Some(end) = isolated_filler_match_end(&chars, i, fillers) {
            count += 1;
            i = end;
        } else {
            i += 1;
        }
    }
    count
}

fn replace_isolated_fillers(seg: &str, fillers: &[char]) -> String {
    let chars: Vec<char> = seg.chars().collect();
    let mut out = String::with_capacity(seg.len());
    let mut i = 0usize;
    while i < chars.len() {
        if let Some(end) = isolated_filler_match_end(&chars, i, fillers) {
            // 边界字符已在 out 中，跳过助词及分隔符本身（不消费 end 处的可见字符）。
            i = end;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

/// 保守口语助词清理（默认目标语言为中文）。
pub fn apply_conservative_filler_cleanup(text: &str) -> String {
    apply_conservative_filler_cleanup_with_language(text, None)
}

/// 带目标语言参数的保守口语助词清理。
pub fn apply_conservative_filler_cleanup_with_language(
    text: &str,
    target_language: Option<&str>,
) -> String {
    if text.is_empty() {
        return String::new();
    }
    if !is_chinese_target_language(target_language) {
        return text.to_string();
    }
    if text.chars().any(is_music_note) {
        return text.to_string();
    }

    let plain_all = strip_inline_tags(text).trim().to_string();
    if plain_all.is_empty() {
        return text.to_string();
    }
    if plain_all.chars().count() <= 2 {
        return text.to_string();
    }
    if standalone_filler_regex().is_match(&plain_all) {
        return text.to_string();
    }

    let segments = split_inline_tags(text);
    let isolated_ah_count: usize = segments
        .iter()
        .enumerate()
        .filter(|(idx, seg)| idx % 2 == 0 && !seg.protected)
        .map(|(_, seg)| count_isolated_fillers(&seg.text, &['啊']))
        .sum();

    let cleaned = segments
        .iter()
        .enumerate()
        .map(|(idx, seg)| {
            if seg.protected || idx % 2 == 1 {
                return seg.text.clone();
            }
            let mut out = replace_isolated_fillers(&seg.text, &['额', '呃']);
            if isolated_ah_count >= 2 {
                out = replace_isolated_fillers(&out, &['啊']);
            }
            multi_space_regex().replace_all(&out, " ").into_owned()
        })
        .collect::<Vec<_>>()
        .join("");

    let cleaned_body = strip_inline_tags(&cleaned);
    if visible_char_regex().is_match(&cleaned_body) {
        cleaned
    } else {
        text.to_string()
    }
}

fn collapse_to_single_line(text: &str) -> String {
    let normalized = text.replace("\r\n", " ").replace(['\r', '\n'], " ");
    let collapsed = multi_space_regex().replace_all(&normalized, " ");
    collapsed.trim().to_string()
}

// ============================================================================
// 统一字幕清理与中英文标点规则引擎
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PunctuationMode {
    #[default]
    #[serde(alias = "keepAll")]
    KeepAll,
    #[serde(alias = "stripAll")]
    StripAll,
    #[serde(alias = "keepOnly")]
    KeepOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ZhPunctuationRule {
    #[serde(default)]
    pub mode: PunctuationMode,
    #[serde(default)]
    pub keep_chars: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnPunctuationRule {
    #[serde(default)]
    pub mode: PunctuationMode,
    #[serde(default)]
    pub keep_chars: Option<String>,
    #[serde(default = "default_true")]
    pub preserve_contraction_apostrophe: bool,
    #[serde(default = "default_true")]
    pub replace_separators_with_space: bool,
}

impl Default for EnPunctuationRule {
    fn default() -> Self {
        Self {
            mode: PunctuationMode::KeepAll,
            keep_chars: None,
            preserve_contraction_apostrophe: true,
            replace_separators_with_space: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubtitleCleanupRule {
    #[serde(default)]
    pub strip_html_tags: bool,
    #[serde(default)]
    pub strip_ass_tags: bool,
    #[serde(default)]
    pub collapse_lines: bool,
}

fn default_true() -> bool {
    true
}

fn map_lines(text: &str, mut f: impl FnMut(&str) -> String) -> String {
    if text.is_empty() {
        return String::new();
    }
    text.split('\n')
        .map(|line| f(line.strip_suffix('\r').unwrap_or(line)))
        .collect::<Vec<_>>()
        .join("\n")
}

fn html_format_tag_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)</?(?:i|b|u|s|em|strong|font|span|br|p|div|small|big|sub|sup|ruby|rt|rp)(?:\s+[^<>]*)?\s*/?>",
        )
        .expect("valid html format tag regex")
    })
}

fn ass_override_block_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{[^{}]*\}").expect("valid ass override regex"))
}

/// 应用字幕清理规则：去除 HTML/ASS 标签并按需折叠为单行。
pub fn apply_subtitle_cleanup(text: &str, rule: &SubtitleCleanupRule) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut out = text.to_string();
    if rule.strip_html_tags {
        out = html_format_tag_regex().replace_all(&out, "").into_owned();
    }
    if rule.strip_ass_tags {
        out = ass_override_block_regex().replace_all(&out, "").into_owned();
    }
    if rule.collapse_lines {
        out = collapse_to_single_line(&out);
    }
    out
}

fn protected_text_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\{[^{}]*\}|</?(?:i|b|u|s|em|strong|font|span|br|p|div|small|big|sub|sup|ruby|rt|rp)(?:\s+[^<>]*)?\s*/?>|(?:https?://|www\.)[^\s<>{}'"`，。！？；：、（）【】《》「」『』…]+"#,
        )
        .expect("valid protected text regex")
    })
}

fn line_chars_with_protection(line: &str) -> (Vec<char>, Vec<bool>) {
    let chars: Vec<char> = line.chars().collect();
    let mut protected = vec![false; chars.len()];
    if chars.is_empty() {
        return (chars, protected);
    }
    let mut byte_to_char = vec![usize::MAX; line.len() + 1];
    for (ci, (bi, _)) in line.char_indices().enumerate() {
        byte_to_char[bi] = ci;
    }
    byte_to_char[line.len()] = chars.len();
    for m in protected_text_regex().find_iter(line) {
        let start = byte_to_char[m.start()];
        let end = byte_to_char[m.end()];
        if start == usize::MAX || end == usize::MAX {
            continue;
        }
        for flag in protected.iter_mut().take(end).skip(start) {
            *flag = true;
        }
    }
    (chars, protected)
}

fn collapse_spaces_and_trim(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for ch in text.chars() {
        if ch == ' ' || ch == '\t' {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out.trim().to_string()
}

fn tokens_to_collapsed_string(tokens: Vec<(char, bool)>) -> String {
    let mut out: Vec<(char, bool)> = Vec::with_capacity(tokens.len());
    let mut pending_space = false;
    for (ch, prot) in tokens {
        if !prot && (ch == ' ' || ch == '\t') {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            out.push((' ', false));
            pending_space = false;
        }
        out.push((ch, prot));
    }
    out.into_iter().map(|(ch, _)| ch).collect()
}

fn is_digit_flanked(chars: &[char], protected: &[bool], i: usize) -> bool {
    let prev_digit = i > 0
        && !protected[i - 1]
        && chars[i - 1].is_ascii_digit();
    let next_digit = i + 1 < chars.len()
        && !protected[i + 1]
        && chars[i + 1].is_ascii_digit();
    prev_digit && next_digit
}

fn is_zh_digit_protected_punct(chars: &[char], protected: &[bool], i: usize, ch: char) -> bool {
    matches!(ch, '.' | ',' | ':' | '：') && is_digit_flanked(chars, protected, i)
}

fn is_en_digit_protected_punct(chars: &[char], protected: &[bool], i: usize, ch: char) -> bool {
    matches!(ch, '.' | ',' | ':') && is_digit_flanked(chars, protected, i)
}

fn zh_is_visible_content_char(
    chars: &[char],
    protected: &[bool],
    i: usize,
    allowed: Option<&HashSet<char>>,
) -> bool {
    let ch = chars[i];
    if !zh_is_any_punct(ch) || allowed.map_or(false, |set| set.contains(&ch)) {
        return true;
    }
    zh_is_pause_punct(ch) && is_zh_digit_protected_punct(chars, protected, i, ch)
}

fn zh_has_visible_text_before(
    chars: &[char],
    protected: &[bool],
    i: usize,
    allowed: Option<&HashSet<char>>,
) -> bool {
    let mut j = i;
    while j > 0 {
        j -= 1;
        if protected[j] || chars[j].is_whitespace() {
            continue;
        }
        if zh_is_visible_content_char(chars, protected, j, allowed) {
            return true;
        }
    }
    false
}

fn zh_has_visible_text_after(
    chars: &[char],
    protected: &[bool],
    i: usize,
    allowed: Option<&HashSet<char>>,
) -> bool {
    let mut j = i + 1;
    while j < chars.len() {
        if !protected[j]
            && !chars[j].is_whitespace()
            && zh_is_visible_content_char(chars, protected, j, allowed)
        {
            return true;
        }
        j += 1;
    }
    false
}

fn zh_is_pause_punct(ch: char) -> bool {
    matches!(
        ch,
        '，' | ','
            | '、'
            | '；'
            | ';'
            | '：'
            | ':'
            | '。'
            | '.'
            | '？'
            | '?'
            | '！'
            | '!'
            | '—'
            | '–'
            | '…'
            | '⋯'
    )
}

fn zh_is_removed_punct(ch: char) -> bool {
    matches!(
        ch,
        '《'
            | '》'
            | '〈'
            | '〉'
            | '“'
            | '”'
            | '‘'
            | '’'
            | '（'
            | '）'
            | '('
            | ')'
            | '【'
            | '】'
            | '「'
            | '」'
            | '『'
            | '』'
            | '~'
            | '～'
            | '·'
            | '"'
            | '\''
    )
}

fn zh_is_any_punct(ch: char) -> bool {
    zh_is_pause_punct(ch) || zh_is_removed_punct(ch)
}

fn collapse_zh_duplicate_punct(
    chars: Vec<char>,
    protected: Vec<bool>,
) -> (Vec<char>, Vec<bool>) {
    let mut out_chars = Vec::with_capacity(chars.len());
    let mut out_protected = Vec::with_capacity(protected.len());
    for (i, ch) in chars.into_iter().enumerate() {
        if !protected[i] && matches!(ch, '，' | '。' | '、' | '；' | '：' | '？' | '！') {
            if let Some(&prev) = out_chars.last() {
                if prev == ch && !out_protected.last().copied().unwrap_or(false) {
                    continue;
                }
            }
        }
        out_chars.push(ch);
        out_protected.push(protected[i]);
    }
    (out_chars, out_protected)
}

fn strip_trailing_zh_comma(
    mut chars: Vec<char>,
    mut protected: Vec<bool>,
) -> (Vec<char>, Vec<bool>) {
    let mut last_non_ws: Option<usize> = None;
    for i in (0..chars.len()).rev() {
        if !chars[i].is_whitespace() {
            last_non_ws = Some(i);
            break;
        }
    }
    if let Some(i) = last_non_ws {
        if chars[i] == '，' && !protected[i] {
            chars.remove(i);
            protected.remove(i);
            while let Some(&ch) = chars.last() {
                if ch == ' ' || ch == '\t' {
                    chars.pop();
                    protected.pop();
                } else {
                    break;
                }
            }
        }
    }
    (chars, protected)
}

fn zh_auto_normalize(
    mut chars: Vec<char>,
    protected: Vec<bool>,
) -> (Vec<char>, Vec<bool>) {
    let n = chars.len();
    for i in 0..n {
        if protected[i] {
            continue;
        }
        match chars[i] {
            '?' => chars[i] = '？',
            '!' => chars[i] = '！',
            ',' => {
                if !is_digit_flanked(&chars, &protected, i) {
                    chars[i] = '，';
                }
            }
            _ => {}
        }
    }
    let (chars, protected) = collapse_zh_duplicate_punct(chars, protected);
    strip_trailing_zh_comma(chars, protected)
}

fn zh_allowed_set(rule: &ZhPunctuationRule) -> HashSet<char> {
    let mut allowed = HashSet::new();
    if let Some(keep) = rule.keep_chars.as_deref() {
        for ch in keep.chars() {
            match ch {
                ',' => {
                    allowed.insert('，');
                }
                '?' => {
                    allowed.insert('？');
                }
                '!' => {
                    allowed.insert('！');
                }
                _ => {
                    allowed.insert(ch);
                }
            }
        }
    }
    allowed
}

fn zh_strip_all_line(chars: &[char], protected: &[bool]) -> String {
    let mut out = String::new();
    for i in 0..chars.len() {
        let ch = chars[i];
        if protected[i] || !zh_is_any_punct(ch) {
            out.push(ch);
            continue;
        }
        if zh_is_pause_punct(ch) {
            if is_zh_digit_protected_punct(chars, protected, i, ch) {
                out.push(ch);
            } else if zh_has_visible_text_before(chars, protected, i, None)
                && zh_has_visible_text_after(chars, protected, i, None)
            {
                out.push(' ');
            }
        }
    }
    collapse_spaces_and_trim(&out)
}

fn zh_keep_only_line(
    chars: &[char],
    protected: &[bool],
    allowed: &HashSet<char>,
) -> String {
    let mut out_chars: Vec<char> = Vec::with_capacity(chars.len());
    let mut out_protected: Vec<bool> = Vec::with_capacity(protected.len());
    for i in 0..chars.len() {
        let ch = chars[i];
        if protected[i] {
            out_chars.push(ch);
            out_protected.push(true);
            continue;
        }
        if !zh_is_any_punct(ch) {
            out_chars.push(ch);
            out_protected.push(false);
            continue;
        }
        if allowed.contains(&ch) {
            out_chars.push(ch);
            out_protected.push(false);
            continue;
        }
        if is_zh_digit_protected_punct(chars, protected, i, ch) {
            out_chars.push(ch);
            out_protected.push(false);
            continue;
        }
        if zh_is_pause_punct(ch)
            && zh_has_visible_text_before(chars, protected, i, Some(allowed))
            && zh_has_visible_text_after(chars, protected, i, Some(allowed))
        {
            out_chars.push(' ');
            out_protected.push(false);
        }
    }
    let (out_chars, out_protected) = collapse_zh_duplicate_punct(out_chars, out_protected);
    let (out_chars, _) = strip_trailing_zh_comma(out_chars, out_protected);
    let text: String = out_chars.into_iter().collect();
    collapse_spaces_and_trim(&text)
}

/// 应用中文标点规则（逐行处理并保留换行符）。
pub fn apply_zh_punctuation_rule(text: &str, rule: &ZhPunctuationRule) -> String {
    if text.is_empty() {
        return String::new();
    }
    let allowed = matches!(rule.mode, PunctuationMode::KeepOnly).then(|| zh_allowed_set(rule));
    map_lines(text, |line| {
        let (chars, protected) = line_chars_with_protection(line);
        let (chars, protected) = zh_auto_normalize(chars, protected);
        match rule.mode {
            PunctuationMode::KeepAll => chars.into_iter().collect(),
            PunctuationMode::StripAll => zh_strip_all_line(&chars, &protected),
            PunctuationMode::KeepOnly => {
                let allowed = allowed.as_ref().expect("keep_only allowed set");
                zh_keep_only_line(&chars, &protected, allowed)
            }
        }
    })
}

fn en_is_punctuation(ch: char) -> bool {
    ch.is_ascii_punctuation()
        || matches!(
            ch,
            '，' | '。'
                | '、'
                | '；'
                | '：'
                | '？'
                | '！'
                | '“'
                | '”'
                | '‘'
                | '’'
                | '《'
                | '》'
                | '〈'
                | '〉'
                | '（'
                | '）'
                | '【'
                | '】'
                | '「'
                | '」'
                | '『'
                | '』'
                | '—'
                | '–'
                | '…'
                | '⋯'
                | '·'
                | '～'
        )
}

fn en_prev_unprotected_char(
    chars: &[char],
    protected: &[bool],
    index: usize,
) -> Option<char> {
    let mut j = index;
    while j > 0 {
        j -= 1;
        if protected[j] {
            continue;
        }
        return Some(chars[j]);
    }
    None
}

fn en_next_unprotected_char(
    chars: &[char],
    protected: &[bool],
    index: usize,
) -> Option<char> {
    let mut j = index + 1;
    while j < chars.len() {
        if !protected[j] {
            return Some(chars[j]);
        }
        j += 1;
    }
    None
}

fn en_is_contraction_apostrophe(
    chars: &[char],
    protected: &[bool],
    i: usize,
) -> bool {
    let prev_alpha = i > 0 && !protected[i - 1] && chars[i - 1].is_alphabetic();
    let next_alpha = i + 1 < chars.len() && !protected[i + 1] && chars[i + 1].is_alphabetic();
    prev_alpha && next_alpha
}

fn en_match_separator_unit(chars: &[char], protected: &[bool], i: usize) -> Option<usize> {
    let ch = chars[i];
    if ch == '-' && i + 1 < chars.len() && !protected[i + 1] && chars[i + 1] == '-' {
        let mut len = 2;
        while i + len < chars.len() && !protected[i + len] && chars[i + len] == '-' {
            len += 1;
        }
        return Some(len);
    }
    if ch == '.' && i + 1 < chars.len() && !protected[i + 1] && chars[i + 1] == '.' {
        let mut len = 2;
        while i + len < chars.len() && !protected[i + len] && chars[i + len] == '.' {
            len += 1;
        }
        return Some(len);
    }
    if matches!(ch, '—' | '–' | '…') {
        let mut len = 1;
        while i + len < chars.len() && !protected[i + len] && chars[i + len] == ch {
            len += 1;
        }
        return Some(len);
    }
    None
}

fn en_separator_flanked_by_alnum(
    chars: &[char],
    protected: &[bool],
    start: usize,
    end_exclusive: usize,
) -> bool {
    let prev = en_prev_unprotected_char(chars, protected, start);
    let next = en_next_unprotected_char(chars, protected, end_exclusive.saturating_sub(1));
    prev.is_some_and(|ch| ch.is_alphanumeric())
        && next.is_some_and(|ch| ch.is_alphanumeric())
}

fn en_push_token(
    out: &mut Vec<(char, bool)>,
    ch: char,
    protected: bool,
    rule: &EnPunctuationRule,
) {
    if !protected
        && rule.replace_separators_with_space
        && matches!(ch, '!' | '?')
    {
        while let Some(&(prev, prev_protected)) = out.last() {
            if !prev_protected && (prev == ' ' || prev == '\t') {
                out.pop();
            } else {
                break;
            }
        }
    }
    out.push((ch, protected));
}

fn en_keep_all_line(
    chars: &[char],
    protected: &[bool],
    rule: &EnPunctuationRule,
) -> String {
    let mut out: Vec<(char, bool)> = Vec::with_capacity(chars.len());
    for i in 0..chars.len() {
        en_push_token(&mut out, chars[i], protected[i], rule);
    }
    tokens_to_collapsed_string(out)
}

fn en_apply_strict_line(
    chars: &[char],
    protected: &[bool],
    allowed: &HashSet<char>,
    rule: &EnPunctuationRule,
) -> String {
    let mut out: Vec<(char, bool)> = Vec::with_capacity(chars.len());
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if protected[i] {
            en_push_token(&mut out, ch, true, rule);
            i += 1;
            continue;
        }
        if ch.is_whitespace() {
            en_push_token(&mut out, ch, false, rule);
            i += 1;
            continue;
        }
        if (ch == '\'' || ch == '’')
            && rule.preserve_contraction_apostrophe
            && en_is_contraction_apostrophe(chars, protected, i)
        {
            en_push_token(&mut out, ch, false, rule);
            i += 1;
            continue;
        }
        if allowed.contains(&ch) {
            en_push_token(&mut out, ch, false, rule);
            i += 1;
            continue;
        }
        if is_en_digit_protected_punct(chars, protected, i, ch) {
            en_push_token(&mut out, ch, false, rule);
            i += 1;
            continue;
        }
        if let Some(unit_len) = en_match_separator_unit(chars, protected, i) {
            if rule.replace_separators_with_space
                && en_separator_flanked_by_alnum(chars, protected, i, i + unit_len)
            {
                en_push_token(&mut out, ' ', false, rule);
            }
            i += unit_len;
            continue;
        }
        if matches!(ch, ',' | ';' | ':') {
            if rule.replace_separators_with_space
                && en_separator_flanked_by_alnum(chars, protected, i, i + 1)
            {
                en_push_token(&mut out, ' ', false, rule);
            }
            i += 1;
            continue;
        }
        if en_is_punctuation(ch) {
            i += 1;
            continue;
        }
        en_push_token(&mut out, ch, false, rule);
        i += 1;
    }
    tokens_to_collapsed_string(out)
}

/// 应用英文标点规则（逐行处理并保留换行符）。
pub fn apply_en_punctuation_rule(text: &str, rule: &EnPunctuationRule) -> String {
    if text.is_empty() {
        return String::new();
    }
    let allowed = match rule.mode {
        PunctuationMode::KeepAll => None,
        PunctuationMode::StripAll => Some(HashSet::new()),
        PunctuationMode::KeepOnly => {
            let mut set = HashSet::new();
            if let Some(keep) = rule.keep_chars.as_deref() {
                for ch in keep.chars() {
                    set.insert(ch);
                }
            }
            Some(set)
        }
    };
    map_lines(text, |line| {
        let (chars, protected) = line_chars_with_protection(line);
        match rule.mode {
            PunctuationMode::KeepAll => en_keep_all_line(&chars, &protected, rule),
            PunctuationMode::StripAll | PunctuationMode::KeepOnly => {
                let allowed = allowed.as_ref().expect("allowed set for strict mode");
                en_apply_strict_line(&chars, &protected, allowed, rule)
            }
        }
    })
}

// ============================================================================
// 多版本双语字幕派生
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BilingualFormat {
    Srt,
    Ass,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BilingualMode {
    #[serde(alias = "targetOnly")]
    TargetOnly,
    #[serde(alias = "originalOnly")]
    OriginalOnly,
    #[default]
    Bilingual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BilingualOrder {
    #[default]
    #[serde(alias = "targetFirst")]
    TargetFirst,
    #[serde(alias = "originalFirst")]
    OriginalFirst,
}

/// 单个派生版本配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BilingualVariantSpec {
    #[serde(default)]
    pub id: String,
    pub format: BilingualFormat,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default, alias = "contentMode")]
    pub mode: BilingualMode,
    #[serde(default)]
    pub bilingual_order: BilingualOrder,
    #[serde(default)]
    pub strip_chinese_punctuation: bool,
    #[serde(default)]
    pub normalize_punctuation: bool,
    #[serde(default)]
    pub strip_filler_words: bool,
    #[serde(default)]
    pub style_preset: Option<String>,
    /// ASS 转换选项补丁（camelCase 字段），可覆盖 `style_preset` 的对应字段。
    #[serde(default)]
    pub ass_options: Option<serde_json::Value>,
    #[serde(default)]
    pub cleanup: Option<SubtitleCleanupRule>,
    #[serde(default)]
    pub zh_punctuation: Option<ZhPunctuationRule>,
    #[serde(default)]
    pub en_punctuation: Option<EnPunctuationRule>,
}

/// 派生输入：二选一提供双语 SRT，或显式配对原文/译文 SRT。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeriveBilingualInput {
    #[serde(default)]
    pub bilingual_srt: Option<String>,
    #[serde(default)]
    pub original_srt: Option<String>,
    #[serde(default)]
    pub translated_srt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivedSubtitleVariant {
    pub id: String,
    pub format: BilingualFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    pub suggested_extension: String,
    pub content: String,
    pub cue_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeriveBilingualResult {
    pub cue_count: usize,
    pub variants: Vec<DerivedSubtitleVariant>,
}

#[derive(Debug, Error)]
pub enum BilingualDeriveError {
    #[error("missing subtitle input: provide bilingual_srt or both original_srt and translated_srt")]
    MissingInput,
    #[error(transparent)]
    Timeline(#[from] TimelineOpsError),
    #[error("cue count mismatch: original has {original} cue(s), translated has {translated} cue(s)")]
    CueCountMismatch { original: usize, translated: usize },
    #[error("unknown ASS style preset: {0}")]
    UnknownStylePreset(String),
    #[error("invalid assOptions: {0}")]
    InvalidAssOptions(String),
    #[error("duplicate variant id: {0}")]
    DuplicateVariantId(String),
}

struct BilingualCue {
    start_ms: u64,
    end_ms: u64,
    original: String,
    target: String,
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x1100..=0x11FF
            | 0x3005..=0x3007
            | 0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0x3100..=0x312F
            | 0x3130..=0x318F
            | 0x31F0..=0x31FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0xFF65..=0xFF9F
            | 0xFFA0..=0xFFDC
            | 0x20000..=0x2FA1F
    )
}

fn contains_cjk(text: &str) -> bool {
    text.chars().any(is_cjk_char)
}

fn parse_bilingual_input(input: &DeriveBilingualInput) -> Result<Vec<BilingualCue>, BilingualDeriveError> {
    if let Some(bilingual) = input
        .bilingual_srt
        .as_deref()
        .filter(|text| !text.trim().is_empty())
    {
        let cues = parse_validated_cues(bilingual)?;
        let mut out = Vec::with_capacity(cues.len());
        for cue in cues {
            let mut target_lines: Vec<&str> = Vec::new();
            let mut original_lines: Vec<&str> = Vec::new();
            for line in cue.text.lines().map(str::trim).filter(|line| !line.is_empty()) {
                if contains_cjk(line) {
                    target_lines.push(line);
                } else {
                    original_lines.push(line);
                }
            }
            out.push(BilingualCue {
                start_ms: cue.start_ms,
                end_ms: cue.end_ms,
                original: original_lines.join("\n"),
                target: target_lines.join("\n"),
            });
        }
        return Ok(out);
    }

    let (Some(original_srt), Some(translated_srt)) = (
        input.original_srt.as_deref(),
        input.translated_srt.as_deref(),
    ) else {
        return Err(BilingualDeriveError::MissingInput);
    };
    let original_cues = parse_validated_cues(original_srt)?;
    let translated_cues = parse_validated_cues(translated_srt)?;
    if original_cues.len() != translated_cues.len() {
        return Err(BilingualDeriveError::CueCountMismatch {
            original: original_cues.len(),
            translated: translated_cues.len(),
        });
    }
    let mut out = Vec::with_capacity(original_cues.len());
    for (orig, trans) in original_cues.into_iter().zip(translated_cues.into_iter()) {
        out.push(BilingualCue {
            start_ms: orig.start_ms,
            end_ms: orig.end_ms,
            original: orig.text,
            target: trans.text,
        });
    }
    Ok(out)
}

fn merge_variant_ass_options(
    base: SrtToAssOptions,
    patch: &serde_json::Value,
) -> Result<SrtToAssOptions, BilingualDeriveError> {
    if patch.is_null() {
        return Ok(base);
    }
    let Some(overrides) = patch.as_object() else {
        return Err(BilingualDeriveError::InvalidAssOptions(
            "assOptions 必须是对象".to_string(),
        ));
    };
    let merged_value = serde_json::to_value(&base)
        .map_err(|error| BilingualDeriveError::InvalidAssOptions(format!("序列化基础选项失败：{error}")))?;
    let mut merged = match merged_value {
        serde_json::Value::Object(map) => map,
        _ => {
            return Err(BilingualDeriveError::InvalidAssOptions(
                "基础选项序列化结果不是对象".to_string(),
            ))
        }
    };
    let valid_keys: std::collections::BTreeSet<String> = merged.keys().cloned().collect();
    for (key, value) in overrides {
        if !valid_keys.contains(key) {
            return Err(BilingualDeriveError::InvalidAssOptions(format!(
                "未知的 assOptions 字段：{key}"
            )));
        }
        merged.insert(key.clone(), value.clone());
    }
    serde_json::from_value::<SrtToAssOptions>(serde_json::Value::Object(merged))
        .map_err(|error| BilingualDeriveError::InvalidAssOptions(format!("assOptions 参数无效：{error}")))
}

fn resolve_variant_ass_options(
    variant: &BilingualVariantSpec,
    style_preset_lookup: Option<&dyn Fn(&str) -> Option<AssStylePreset>>,
) -> Result<SrtToAssOptions, BilingualDeriveError> {
    let base = match variant.style_preset.as_deref() {
        Some(preset_id) => {
            let trimmed = preset_id.trim();
            let found = (!trimmed.is_empty())
                .then(|| {
                    style_preset_lookup
                        .and_then(|lookup| lookup(trimmed))
                        .or_else(|| find_ass_style_preset(trimmed).cloned())
                })
                .flatten();
            match found {
                Some(preset) => preset.to_srt_to_ass_options(),
                None if trimmed.eq_ignore_ascii_case("custom") => SrtToAssOptions::default(),
                None => {
                    return Err(BilingualDeriveError::UnknownStylePreset(
                        preset_id.to_string(),
                    ))
                }
            }
        }
        None => SrtToAssOptions::default(),
    };
    match &variant.ass_options {
        Some(patch) => merge_variant_ass_options(base, patch),
        None => Ok(base),
    }
}

fn format_id_slug(format: BilingualFormat) -> &'static str {
    match format {
        BilingualFormat::Srt => "srt",
        BilingualFormat::Ass => "ass",
    }
}

fn mode_id_slug(mode: BilingualMode) -> &'static str {
    match mode {
        BilingualMode::TargetOnly => "target_only",
        BilingualMode::OriginalOnly => "original_only",
        BilingualMode::Bilingual => "bilingual",
    }
}

fn resolve_derived_variant_id(
    variant: &BilingualVariantSpec,
    index: usize,
    reserved_ids: &HashSet<String>,
    used_ids: &mut HashSet<String>,
) -> String {
    if !variant.id.trim().is_empty() {
        let id = variant.id.clone();
        used_ids.insert(id.clone());
        return id;
    }
    let file_stem = variant
        .file_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| {
            let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
            match base.rfind('.') {
                Some(dot) if dot > 0 => &base[..dot],
                _ => base,
            }
        })
        .filter(|stem| !stem.is_empty());
    let base = match file_stem {
        Some(stem) => stem.to_string(),
        None => format!(
            "{}_{}_{}",
            format_id_slug(variant.format),
            mode_id_slug(variant.mode),
            index
        ),
    };
    let mut candidate = base.clone();
    let mut suffix = 2usize;
    while reserved_ids.contains(&candidate) || used_ids.contains(&candidate) {
        candidate = format!("{base}_{suffix}");
        suffix += 1;
    }
    used_ids.insert(candidate.clone());
    candidate
}

/// 根据输入双语字幕按多个版本配置派生 SRT / ASS 输出。
///
/// `style_preset_lookup` 允许调用方提供自定义 ASS 样式预设；返回 `None` 时回退内置预设。
pub fn derive_bilingual_subtitles(
    input: &DeriveBilingualInput,
    variants: &[BilingualVariantSpec],
    style_preset_lookup: Option<&dyn Fn(&str) -> Option<AssStylePreset>>,
) -> Result<DeriveBilingualResult, BilingualDeriveError> {
    let cues = parse_bilingual_input(input)?;
    let cue_count = cues.len();
    let mut derived = Vec::with_capacity(variants.len());
    let mut reserved_ids: HashSet<String> = HashSet::new();
    for variant in variants {
        if !variant.id.trim().is_empty() {
            let explicit = variant.id.clone();
            if !reserved_ids.insert(explicit.clone()) {
                return Err(BilingualDeriveError::DuplicateVariantId(explicit));
            }
        }
    }
    let mut used_ids: HashSet<String> = HashSet::new();

    for (variant_index, variant) in variants.iter().enumerate() {
        let variant_id =
            resolve_derived_variant_id(variant, variant_index, &reserved_ids, &mut used_ids);
        let collapse_lines = match variant.mode {
            BilingualMode::Bilingual => true,
            BilingualMode::TargetOnly | BilingualMode::OriginalOnly => variant
                .cleanup
                .as_ref()
                .map(|cleanup| cleanup.collapse_lines)
                .unwrap_or(true),
        };
        let mut srt_cues: Vec<SrtCue> = Vec::with_capacity(cues.len());
        for cue in &cues {
            let mut target = cue.target.clone();
            let mut original = cue.original.clone();

            if let Some(cleanup) = &variant.cleanup {
                target = apply_subtitle_cleanup(&target, cleanup);
                original = apply_subtitle_cleanup(&original, cleanup);
            }

            if let Some(rule) = &variant.zh_punctuation {
                target = apply_zh_punctuation_rule(&target, rule);
                if variant.strip_filler_words {
                    let cleaned = apply_conservative_filler_cleanup(&target);
                    if !cleaned.trim().is_empty() || target.trim().is_empty() {
                        target = cleaned;
                    }
                }
            } else {
                if variant.normalize_punctuation {
                    target = normalize_translated_ellipsis(&target, &cue.original);
                    target = normalize_chinese_punctuation(&target, &cue.original);
                }
                if variant.strip_filler_words {
                    let cleaned = apply_conservative_filler_cleanup(&target);
                    if !cleaned.trim().is_empty() || target.trim().is_empty() {
                        target = cleaned;
                    }
                }
                if variant.strip_chinese_punctuation {
                    let stripped = strip_chinese_punctuation_for_bilingual(&target);
                    if !stripped.trim().is_empty() || target.trim().is_empty() {
                        target = stripped;
                    }
                }
            }

            if let Some(rule) = &variant.en_punctuation {
                original = apply_en_punctuation_rule(&original, rule);
            }

            let target_line = if collapse_lines {
                collapse_to_single_line(&target)
            } else {
                target
            };
            let original_line = if collapse_lines {
                collapse_to_single_line(&original)
            } else {
                original
            };
            let target_has = !target_line.trim().is_empty();
            let original_has = !original_line.trim().is_empty();

            let body = match variant.mode {
                BilingualMode::TargetOnly => {
                    if target_has {
                        target_line
                    } else {
                        original_line
                    }
                }
                BilingualMode::OriginalOnly => {
                    if original_has {
                        original_line
                    } else {
                        target_line
                    }
                }
                BilingualMode::Bilingual => match (original_has, target_has) {
                    (true, true) => match variant.bilingual_order {
                        BilingualOrder::TargetFirst => format!("{target_line}\n{original_line}"),
                        BilingualOrder::OriginalFirst => format!("{original_line}\n{target_line}"),
                    },
                    (true, false) => original_line,
                    (false, true) => target_line,
                    (false, false) => String::new(),
                },
            };

            srt_cues.push(SrtCue {
                index: srt_cues.len() + 1,
                start_ms: cue.start_ms,
                end_ms: cue.end_ms,
                text: body,
            });
        }

        let srt_content = format_srt(&srt_cues);
        let (content, output_cue_count) = match variant.format {
            BilingualFormat::Srt => (srt_content, srt_cues.len()),
            BilingualFormat::Ass => {
                let options = resolve_variant_ass_options(variant, style_preset_lookup)?;
                let result = srt_to_ass(&srt_content, &options);
                (result.ass, result.cue_count)
            }
        };

        let suggested_extension = match variant.format {
            BilingualFormat::Srt => "srt",
            BilingualFormat::Ass => "ass",
        }
        .to_string();

        derived.push(DerivedSubtitleVariant {
            id: variant_id,
            format: variant.format,
            file_name: variant.file_name.clone(),
            suggested_extension,
            content,
            cue_count: output_cue_count,
        });
    }

    Ok(DeriveBilingualResult {
        cue_count,
        variants: derived,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn simple_srt(cues: &[(&str, &str)]) -> String {
        let mut out = String::new();
        for (i, (timing, text)) in cues.iter().enumerate() {
            out.push_str(&format!("{}\n{}\n{}\n", i + 1, timing, text));
            if i + 1 < cues.len() {
                out.push('\n');
            }
        }
        out
    }

    // ------------------------------------------------------------------
    // 1) 严格 SRT 时间轴校验
    // ------------------------------------------------------------------

    #[test]
    fn validate_accepts_clean_srt() {
        let input = simple_srt(&[
            ("00:00:01,000 --> 00:00:03,000", "Hello"),
            ("00:00:04,000 --> 00:00:05,500", "World"),
        ]);
        let result = validate_srt_timeline(&input);
        assert!(result.valid, "issues: {:?}", result.issues);
        assert_eq!(result.total_blocks, 2);
        assert_eq!(result.valid_cues, 2);
        assert_eq!(result.issue_count, 0);
        assert!(result.issues.is_empty());
        for kind in TimelineIssueKind::ALL {
            assert_eq!(result.counts_by_kind.get(kind.as_str()), Some(&0));
        }
    }

    #[test]
    fn validate_reports_disordered_index_1_3_2() {
        let input = r#"1
00:00:01,000 --> 00:00:02,000
one

3
00:00:02,000 --> 00:00:03,000
two

2
00:00:03,000 --> 00:00:04,000
three
"#;
        let result = validate_srt_timeline(input);
        assert!(!result.valid);
        assert_eq!(result.total_blocks, 3);
        assert_eq!(
            result.counts_by_kind.get("disordered_index"),
            Some(&2),
            "issues: {:?}",
            result.issues
        );
        let disordered: Vec<_> = result
            .issues
            .iter()
            .filter(|i| i.kind == TimelineIssueKind::DisorderedIndex)
            .collect();
        assert_eq!(disordered.len(), 2);
        assert_eq!(disordered[0].block_index, 2);
        assert_eq!(disordered[0].expected_index, Some(2));
        assert_eq!(disordered[0].actual_index, Some(3));
        assert_eq!(disordered[1].block_index, 3);
        assert_eq!(disordered[1].expected_index, Some(3));
        assert_eq!(disordered[1].actual_index, Some(2));
    }

    #[test]
    fn validate_reports_malformed_index_and_empty_text() {
        let input = r#"abc
00:00:01,000 --> 00:00:02,000
one

0
00:00:03,000 --> 00:00:04,000

2
00:00:05,000 --> 00:00:06,000
three
"#;
        let result = validate_srt_timeline(input);
        assert!(!result.valid);
        assert!(
            result
                .issues
                .iter()
                .any(|i| i.kind == TimelineIssueKind::MalformedIndex && i.block_index == 1)
        );
        assert!(
            result
                .issues
                .iter()
                .any(|i| i.kind == TimelineIssueKind::MalformedIndex && i.block_index == 2)
        );
        assert!(
            result
                .issues
                .iter()
                .any(|i| i.kind == TimelineIssueKind::EmptyText && i.block_index == 2)
        );
        assert_eq!(result.total_blocks, 3);
    }

    #[test]
    fn validate_reports_overlap_with_ms() {
        let input = simple_srt(&[
            ("00:00:01,000 --> 00:00:03,000", "first"),
            ("00:00:02,500 --> 00:00:04,000", "second"),
        ]);
        let result = validate_srt_timeline(&input);
        assert!(!result.valid);
        let overlap: Vec<_> = result
            .issues
            .iter()
            .filter(|i| i.kind == TimelineIssueKind::Overlap)
            .collect();
        assert_eq!(overlap.len(), 1);
        assert_eq!(overlap[0].block_index, 2);
        assert_eq!(overlap[0].overlap_ms, Some(500));
        assert_eq!(result.counts_by_kind.get("overlap"), Some(&1));
    }

    #[test]
    fn validate_reports_zero_and_negative_duration() {
        let input = simple_srt(&[
            ("00:00:01,000 --> 00:00:01,000", "zero"),
            ("00:00:03,000 --> 00:00:02,500", "negative"),
        ]);
        let result = validate_srt_timeline(&input);
        assert!(!result.valid);
        let invalid: Vec<_> = result
            .issues
            .iter()
            .filter(|i| i.kind == TimelineIssueKind::InvalidDuration)
            .collect();
        assert_eq!(invalid.len(), 2);
        assert_eq!(result.counts_by_kind.get("invalid_duration"), Some(&2));
        assert_eq!(result.valid_cues, 0);
    }

    #[test]
    fn validate_reports_malformed_timestamp() {
        let input = r#"1
00:00:01 --> 00:00:02,000
bad timing

2
00:00:03,000 --> 00:00:04,000
ok
"#;
        let result = validate_srt_timeline(input);
        assert!(!result.valid);
        let malformed: Vec<_> = result
            .issues
            .iter()
            .filter(|i| i.kind == TimelineIssueKind::MalformedTimestamp)
            .collect();
        assert_eq!(malformed.len(), 1);
        assert_eq!(malformed[0].block_index, 1);
        assert_eq!(malformed[0].line, 2);
        assert_eq!(result.valid_cues, 1);
    }

    // ------------------------------------------------------------------
    // 2) 有理数 FPS 换算与时间轴平移
    // ------------------------------------------------------------------

    #[test]
    fn fps_rational_parses_presets_rationals_and_decimals() {
        assert_eq!(FpsRational::parse("23.976").unwrap(), FpsRational { num: 24000, den: 1001 });
        assert_eq!(FpsRational::parse("24").unwrap(), FpsRational { num: 24, den: 1 });
        assert_eq!(FpsRational::parse("25").unwrap(), FpsRational { num: 25, den: 1 });
        assert_eq!(FpsRational::parse("29.97").unwrap(), FpsRational { num: 30000, den: 1001 });
        assert_eq!(FpsRational::parse("30").unwrap(), FpsRational { num: 30, den: 1 });
        assert_eq!(FpsRational::parse("50").unwrap(), FpsRational { num: 50, den: 1 });
        assert_eq!(FpsRational::parse("59.94").unwrap(), FpsRational { num: 60000, den: 1001 });
        assert_eq!(FpsRational::parse("60").unwrap(), FpsRational { num: 60, den: 1 });
        assert_eq!(FpsRational::parse("24000/1001").unwrap(), FpsRational { num: 24000, den: 1001 });
        assert_eq!(FpsRational::parse("25.5").unwrap(), FpsRational { num: 51, den: 2 });
        assert_eq!(FpsRational::from_f64(23.976).unwrap(), FpsRational { num: 24000, den: 1001 });
        assert_eq!(FpsRational::new(50, 2).unwrap(), FpsRational { num: 25, den: 1 });
    }

    #[test]
    fn fps_rational_rejects_invalid_values() {
        for invalid in ["", "0", "-1", "24/0", "24/-1", "24/1/1", "NaN", "inf", "-inf", "abc", "0/25"] {
            assert!(
                FpsRational::parse(invalid).is_err(),
                "expected invalid fps: {invalid:?}"
            );
        }
        assert!(FpsRational::new(0, 1).is_err());
        assert!(FpsRational::new(24, 0).is_err());
        assert!(FpsRational::from_f64(0.0).is_err());
        assert!(FpsRational::from_f64(-24.0).is_err());
        assert!(FpsRational::from_f64(f64::NAN).is_err());
        assert!(FpsRational::from_f64(f64::INFINITY).is_err());
    }

    #[test]
    fn adjust_fps_23_976_to_24_moves_1001ms_to_1000ms() {
        let input = simple_srt(&[("00:00:01,001 --> 00:00:02,002", "clip")]);
        let options = AdjustTimelineOptions {
            source_fps: FpsRational::parse("23.976").unwrap(),
            target_fps: FpsRational::parse("24").unwrap(),
            offset_ms: 0,
            negative_time_policy: NegativeTimePolicy::ClampToZero,
        };
        let result = adjust_srt_timeline(&input, &options).unwrap();
        assert_eq!(result.total_cues, 1);
        assert_eq!(result.output_cues, 1);
        assert_eq!(result.clamped_cues, 0);
        assert_eq!(result.dropped_cues, 0);
        assert!(
            result.srt.contains("00:00:01,000 --> 00:00:02,000"),
            "srt was: {}",
            result.srt
        );
    }

    #[test]
    fn adjust_fps_24_to_25_moves_1000000ms_to_960000ms() {
        // 1_000_000 ms = 00:16:40,000 -> 960_000 ms = 00:16:00,000
        let input = simple_srt(&[("00:16:40,000 --> 00:16:41,000", "clip")]);
        let options = AdjustTimelineOptions {
            source_fps: FpsRational::parse("24").unwrap(),
            target_fps: FpsRational::parse("25").unwrap(),
            offset_ms: 0,
            negative_time_policy: NegativeTimePolicy::ClampToZero,
        };
        let result = adjust_srt_timeline(&input, &options).unwrap();
        assert!(
            result.srt.contains("00:16:00,000 --> 00:16:00,960"),
            "srt was: {}",
            result.srt
        );
    }

    #[test]
    fn adjust_rejects_malformed_timestamp_and_invalid_cue_strictly() {
        let options = AdjustTimelineOptions::default();
        let malformed = "1\n00:00:01 --> 00:00:02,000\nbad\n";
        assert!(matches!(
            adjust_srt_timeline(malformed, &options),
            Err(TimelineOpsError::Validation { .. })
        ));
        let empty_text = "1\n00:00:01,000 --> 00:00:02,000\n\n";
        assert!(matches!(
            adjust_srt_timeline(empty_text, &options),
            Err(TimelineOpsError::Validation { .. })
        ));
        let overlap = simple_srt(&[
            ("00:00:01,000 --> 00:00:03,000", "a"),
            ("00:00:02,000 --> 00:00:04,000", "b"),
        ]);
        assert!(matches!(
            adjust_srt_timeline(&overlap, &options),
            Err(TimelineOpsError::Validation { .. })
        ));
    }

    #[test]
    fn adjust_negative_policy_clamp_to_zero() {
        let input = simple_srt(&[
            ("00:00:00,200 --> 00:00:00,400", "first"),
            ("00:00:00,500 --> 00:00:01,000", "second"),
        ]);
        let result = adjust_srt_timeline_with_fps(
            &input,
            FpsRational::new(24, 1).unwrap(),
            FpsRational::new(24, 1).unwrap(),
            -600,
            NegativeTimePolicy::ClampToZero,
        )
        .unwrap();
        assert_eq!(result.total_cues, 2);
        assert_eq!(result.output_cues, 2);
        assert_eq!(result.clamped_cues, 2);
        assert_eq!(result.dropped_cues, 0);
        assert!(result.srt.contains("00:00:00,000 --> 00:00:00,001"));
        assert!(result.srt.contains("00:00:00,000 --> 00:00:00,400"));
    }

    #[test]
    fn adjust_negative_policy_drop_cue() {
        let input = simple_srt(&[
            ("00:00:00,200 --> 00:00:00,400", "first"),
            ("00:00:00,500 --> 00:00:01,000", "second"),
        ]);
        let result = adjust_srt_timeline_with_fps(
            &input,
            FpsRational::new(24, 1).unwrap(),
            FpsRational::new(24, 1).unwrap(),
            -600,
            NegativeTimePolicy::DropCue,
        )
        .unwrap();
        assert_eq!(result.total_cues, 2);
        assert_eq!(result.output_cues, 1);
        assert_eq!(result.clamped_cues, 1);
        assert_eq!(result.dropped_cues, 1);
        assert!(!result.srt.contains("first"));
        assert!(result.srt.contains("second"));
        assert!(result.srt.contains("00:00:00,000 --> 00:00:00,400"));
    }

    #[test]
    fn adjust_negative_policy_error() {
        let input = simple_srt(&[("00:00:00,500 --> 00:00:01,000", "clip")]);
        let result = adjust_srt_timeline_with_fps(
            &input,
            FpsRational::new(24, 1).unwrap(),
            FpsRational::new(24, 1).unwrap(),
            -501,
            NegativeTimePolicy::Error,
        );
        assert!(matches!(result, Err(TimelineOpsError::NegativeTimestamp { .. })));
    }

    #[test]
    fn adjust_rejects_overflow_above_max_srt_ms() {
        let input = simple_srt(&[("99:59:59,000 --> 99:59:59,900", "near max")]);
        let result = adjust_srt_timeline_with_fps(
            &input,
            FpsRational::new(24, 1).unwrap(),
            FpsRational::new(24, 1).unwrap(),
            200,
            NegativeTimePolicy::ClampToZero,
        );
        assert!(matches!(result, Err(TimelineOpsError::TimestampOverflow { .. })));
    }

    // ------------------------------------------------------------------
    // 3) 标点 / 省略号 / 口语助词（对标前端测试）
    // ------------------------------------------------------------------

    #[test]
    fn chinese_punctuation_golden_cases() {
        assert_eq!(
            normalize_chinese_punctuation("你好? 真的!", "Hello? Really!"),
            "你好？ 真的！"
        );
        assert_eq!(normalize_chinese_punctuation("你好?", "Hello"), "你好");
        assert_eq!(normalize_chinese_punctuation("走吧！", "Let us go"), "走吧");
        assert_eq!(
            normalize_chinese_punctuation("你好？世界", "Hello world"),
            "你好 世界"
        );
        assert_eq!(
            normalize_chinese_punctuation("3.5?10:30", "3.5 10:30"),
            "3.5 10:30"
        );
        assert_eq!(
            normalize_chinese_punctuation("你还好吗？", "Are you ok?"),
            "你还好吗？"
        );
        assert_eq!(
            normalize_chinese_punctuation("太好了！", "Great!"),
            "太好了！"
        );
        assert_eq!(
            normalize_chinese_punctuation("¿Qué tal? ¿Sí?", "¿Qué tal? ¿Sí?"),
            "¿Qué tal？ ¿Sí？"
        );
        assert_eq!(
            normalize_chinese_punctuation(
                "{\\an8}<i>你好?</i> ♪ 世界! ♪ 3.5 / 10:30",
                "{\\an8}<i>Hello?</i> ♪ World! ♪ 3.5 / 10:30"
            ),
            "{\\an8}<i>你好？</i> ♪ 世界！ ♪ 3.5 / 10:30"
        );
        assert_eq!(
            normalize_chinese_punctuation(
                "打开 https://example.com/a?q=1 现在？",
                "Open https://example.com/a?q=1 now"
            ),
            "打开 https://example.com/a?q=1 现在"
        );
        assert_eq!(
            normalize_chinese_punctuation(
                "看 https://example.com/a?q=1！",
                "See https://example.com/a?q=1!"
            ),
            "看 https://example.com/a?q=1！"
        );
        assert_eq!(
            normalize_chinese_punctuation("你好？？世界", "Hello world"),
            "你好 世界"
        );
        assert_eq!(
            normalize_chinese_punctuation("你好！！世界", "Hello world"),
            "你好 世界"
        );
        assert_eq!(
            normalize_chinese_punctuation("<i>你好？？</i>世界", "Hello world"),
            "<i>你好</i> 世界"
        );
        assert_eq!(
            normalize_chinese_punctuation_with_language("你好?", "Hello", Some("English")),
            "你好?"
        );
        assert_eq!(
            normalize_chinese_punctuation_with_language("Hello!?", "Hello", Some("en")),
            "Hello!?"
        );
    }

    #[test]
    fn ellipsis_golden_cases() {
        assert_eq!(
            normalize_translated_ellipsis("你好...", "Hello"),
            "你好"
        );
        assert_eq!(
            normalize_translated_ellipsis("你好...", "Wait..."),
            "你好……"
        );
        assert_eq!(
            normalize_translated_ellipsis("你好......", "Wait..."),
            "你好……"
        );
        assert_eq!(
            normalize_translated_ellipsis("看链接……", "See https://example.com/a...b"),
            "看链接"
        );
        assert_eq!(
            normalize_translated_ellipsis(
                "打开 https://example.com/a...b！",
                "Open https://example.com/a...b"
            ),
            "打开 https://example.com/a...b！"
        );
        assert_eq!(
            normalize_translated_ellipsis_with_language("Hello...", "Hi", Some("English")),
            "Hello"
        );
        assert_eq!(
            normalize_translated_ellipsis_with_language("Hello...", "Hi...", Some("English")),
            "Hello..."
        );
    }

    #[test]
    fn strip_chinese_punctuation_bilingual_golden_cases() {
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("你好，世界。真的吗？太好了！"),
            "你好 世界真的吗太好了"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual(
                "这是一个,测试：包括；所有、标点;以及:更多，内容"
            ),
            "这是一个 测试 包括 所有 标点 以及 更多 内容"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("「引号」『单引』《书名》〈篇名〉“双引”"),
            "引号单引书名篇名双引"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("等等……我来了"),
            "等等我来了"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual(
                "{\\an8}<i>你好，世界！</i> 3.5 10:30 don't O'Brien \"quoted\""
            ),
            "{\\an8}<i>你好 世界</i> 3.5 10:30 don't O'Brien quoted"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("♪ 雨中，漫步 ♫ 你好！"),
            "♪ 雨中 漫步 ♫ 你好"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("（敲门声）你好，世界"),
            "（敲门声）你好 世界"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual(
                "打开 https://example.com/a?q=1！ 3.5 10:30"
            ),
            "打开 https://example.com/a?q=1 3.5 10:30"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("<i>Hello，</i>world"),
            "<i>Hello</i> world"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("<i>Hello，</i><b>world</b>"),
            "<i>Hello</i> <b>world</b>"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual_with_language("Hello, world!", Some("English")),
            "Hello, world!"
        );
    }

    #[test]
    fn conservative_filler_cleanup_golden_cases() {
        assert_eq!(
            apply_conservative_filler_cleanup("额 我觉得他走了"),
            "我觉得他走了"
        );
        assert_eq!(
            apply_conservative_filler_cleanup("对 呃 就是这样"),
            "对 就是这样"
        );
        assert_eq!(apply_conservative_filler_cleanup("呃，马上到"), "马上到");
        assert_eq!(
            apply_conservative_filler_cleanup("啊 您要这么做吗？ 啊 那感情好啊 好的"),
            "您要这么做吗？ 那感情好啊 好的"
        );
        assert_eq!(
            apply_conservative_filler_cleanup("啊 你来了"),
            "啊 你来了"
        );
        for standalone in ["啊", "哦", "嗯", "呃", "啊？"] {
            assert_eq!(
                apply_conservative_filler_cleanup(standalone),
                standalone,
                "standalone interjection must be preserved"
            );
        }
        assert!(!apply_conservative_filler_cleanup("额 呃").is_empty());
        assert_eq!(apply_conservative_filler_cleanup("呃 ！"), "呃 ！");
        assert_eq!(apply_conservative_filler_cleanup(""), "");
        assert_eq!(
            apply_conservative_filler_cleanup("金额 额度 啊哈 好啊"),
            "金额 额度 啊哈 好啊"
        );
        assert_eq!(
            apply_conservative_filler_cleanup("♪ 啊 啊 你好 ♪"),
            "♪ 啊 啊 你好 ♪"
        );
        assert_eq!(
            apply_conservative_filler_cleanup("<i>额 我觉得他走了</i>"),
            "<i>我觉得他走了</i>"
        );
        assert_eq!(
            apply_conservative_filler_cleanup_with_language("额 我觉得他走了", Some("English")),
            "额 我觉得他走了"
        );
    }

    // ------------------------------------------------------------------
    // 4) 多版本双语派生
    // ------------------------------------------------------------------

    #[test]
    fn derive_multi_version_srt_and_ass_in_single_call() {
        let input = DeriveBilingualInput {
            bilingual_srt: Some(
                r#"1
00:00:01,000 --> 00:00:02,000
你好? 真的!
Hello? Really!

2
00:00:02,000 --> 00:00:03,000
额 走吧...
Let's go...
"#
                .to_string(),
            ),
            original_srt: None,
            translated_srt: None,
        };

        let variants = vec![
            BilingualVariantSpec {
                id: "zh-punctuated-srt".to_string(),
                format: BilingualFormat::Srt,
                mode: BilingualMode::TargetOnly,
                bilingual_order: BilingualOrder::TargetFirst,
                strip_chinese_punctuation: false,
                normalize_punctuation: true,
                strip_filler_words: false,
                style_preset: None,
                ass_options: None,
                file_name: None,
                cleanup: None,
                zh_punctuation: None,
                en_punctuation: None,
            },
            BilingualVariantSpec {
                id: "bilingual-no-punct-ass".to_string(),
                format: BilingualFormat::Ass,
                mode: BilingualMode::Bilingual,
                bilingual_order: BilingualOrder::TargetFirst,
                strip_chinese_punctuation: true,
                normalize_punctuation: true,
                strip_filler_words: true,
                style_preset: Some("box".to_string()),
                ass_options: None,
                file_name: None,
                cleanup: None,
                zh_punctuation: None,
                en_punctuation: None,
            },
            BilingualVariantSpec {
                id: "bilingual-default-ass".to_string(),
                format: BilingualFormat::Ass,
                mode: BilingualMode::Bilingual,
                bilingual_order: BilingualOrder::OriginalFirst,
                strip_chinese_punctuation: false,
                normalize_punctuation: true,
                strip_filler_words: false,
                style_preset: Some("default".to_string()),
                ass_options: None,
                file_name: None,
                cleanup: None,
                zh_punctuation: None,
                en_punctuation: None,
            },
        ];

        let result = derive_bilingual_subtitles(&input, &variants, None).unwrap();
        assert_eq!(result.cue_count, 2);
        assert_eq!(result.variants.len(), 3);

        let zh_srt = &result.variants[0];
        assert_eq!(zh_srt.id, "zh-punctuated-srt");
        assert_eq!(zh_srt.format, BilingualFormat::Srt);
        assert_eq!(zh_srt.suggested_extension, "srt");
        assert_eq!(zh_srt.cue_count, 2);
        assert!(zh_srt.content.contains("你好？ 真的！"), "{}", zh_srt.content);
        assert!(zh_srt.content.contains("走吧……"), "{}", zh_srt.content);
        assert!(!zh_srt.content.contains("Hello"), "{}", zh_srt.content);

        let ass_box = &result.variants[1];
        assert_eq!(ass_box.id, "bilingual-no-punct-ass");
        assert_eq!(ass_box.format, BilingualFormat::Ass);
        assert_eq!(ass_box.suggested_extension, "ass");
        assert_eq!(ass_box.cue_count, 2);
        assert!(ass_box.content.contains("[Script Info]"));
        assert!(ass_box.content.contains("Style: Secondary"), "{}", ass_box.content);
        assert!(ass_box.content.contains("PlayResX: 1920"));
        assert!(ass_box.content.contains("你好 真的"), "{}", ass_box.content);
        assert!(!ass_box.content.contains("你好？"), "{}", ass_box.content);
        assert!(ass_box.content.contains("走吧"), "{}", ass_box.content);
        assert!(ass_box.content.contains("额 走吧") == false, "{}", ass_box.content);
        assert!(ass_box.content.contains("Hello? Really!"), "{}", ass_box.content);
        // 双语条应拆分为 Default（中文，Layer 1）+ Secondary（外语，Layer 0）两条对话。
        assert_eq!(ass_box.content.matches("Dialogue: 1,").count(), 2, "{}", ass_box.content);
        assert_eq!(ass_box.content.matches("Dialogue: 0,").count(), 2, "{}", ass_box.content);

        let ass_default = &result.variants[2];
        assert_eq!(ass_default.id, "bilingual-default-ass");
        assert_eq!(ass_default.format, BilingualFormat::Ass);
        assert!(ass_default.content.contains("Style: Secondary"));
        assert!(
            ass_default.content.contains("Hello? Really?") == false
                && ass_default.content.contains("Hello? Really!")
        );
        // original_first 顺序：ASS 拆分时仍是中文 Default / 外语 Secondary，时间一致。
        assert_eq!(ass_default.cue_count, 2);
    }

    #[test]
    fn derive_accepts_explicit_paired_srt_and_validates_counts() {
        let original = simple_srt(&[
            ("00:00:01,000 --> 00:00:02,000", "Hello"),
        ]);
        let translated = simple_srt(&[
            ("00:00:01,000 --> 00:00:02,000", "你好"),
        ]);
        let input = DeriveBilingualInput {
            bilingual_srt: None,
            original_srt: Some(original.clone()),
            translated_srt: Some(translated),
        };
        let variants = vec![BilingualVariantSpec {
            id: "bi".to_string(),
            format: BilingualFormat::Srt,
            mode: BilingualMode::Bilingual,
            bilingual_order: BilingualOrder::OriginalFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: false,
            strip_filler_words: false,
            style_preset: None,
            ass_options: None,
            file_name: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        }];
        let result = derive_bilingual_subtitles(&input, &variants, None).unwrap();
        assert_eq!(result.cue_count, 1);
        assert!(result.variants[0].content.contains("Hello\n你好"));

        let mismatch = DeriveBilingualInput {
            bilingual_srt: None,
            original_srt: Some(original),
            translated_srt: Some(simple_srt(&[
                ("00:00:01,000 --> 00:00:02,000", "一"),
                ("00:00:02,000 --> 00:00:03,000", "二"),
            ])),
        };
        assert!(matches!(
            derive_bilingual_subtitles(&mismatch, &variants, None),
            Err(BilingualDeriveError::CueCountMismatch { original: 1, translated: 2 })
        ));
    }

    #[test]
    fn derive_supports_custom_preset_lookup_and_rejects_unknown_preset() {
        let input = DeriveBilingualInput {
            bilingual_srt: Some(simple_srt(&[
                ("00:00:01,000 --> 00:00:02,000", "你好\nHello"),
            ])),
            original_srt: None,
            translated_srt: None,
        };
        let custom_base = find_ass_style_preset("default").unwrap().clone();
        let mut custom = custom_base;
        custom.res_x = 1280;
        custom.res_y = 720;
        let lookup = |id: &str| -> Option<AssStylePreset> {
            if id == "custom" {
                Some(custom.clone())
            } else {
                None
            }
        };
        let variants = vec![BilingualVariantSpec {
            id: "custom-ass".to_string(),
            format: BilingualFormat::Ass,
            mode: BilingualMode::Bilingual,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: false,
            strip_filler_words: false,
            style_preset: Some("custom".to_string()),
            ass_options: None,
            file_name: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        }];
        let result = derive_bilingual_subtitles(&input, &variants, Some(&lookup)).unwrap();
        assert!(result.variants[0].content.contains("PlayResX: 1280"));
        assert!(result.variants[0].content.contains("PlayResY: 720"));

        let unknown = vec![BilingualVariantSpec {
            id: "missing".to_string(),
            format: BilingualFormat::Ass,
            mode: BilingualMode::TargetOnly,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: false,
            strip_filler_words: false,
            style_preset: Some("does-not-exist".to_string()),
            ass_options: None,
            file_name: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        }];
        assert!(matches!(
            derive_bilingual_subtitles(&input, &unknown, None),
            Err(BilingualDeriveError::UnknownStylePreset(_))
        ));
    }

    #[test]
    fn derive_merges_style_preset_and_ass_options_patch() {
        let input = DeriveBilingualInput {
            bilingual_srt: Some(simple_srt(&[
                ("00:00:01,000 --> 00:00:02,000", "中文\nEnglish line"),
            ])),
            original_srt: None,
            translated_srt: None,
        };
        let variants = vec![BilingualVariantSpec {
            id: "merged-ass".to_string(),
            format: BilingualFormat::Ass,
            mode: BilingualMode::Bilingual,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: false,
            strip_filler_words: false,
            style_preset: Some("default".to_string()),
            ass_options: Some(serde_json::json!({
                "primaryMarginV": 88,
                "secondaryMarginV": 24,
                "secondaryOutline": 5.5,
                "secondaryShadow": 3.0,
                "autoFitLongLine": true
            })),
            file_name: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        }];
        let result = derive_bilingual_subtitles(&input, &variants, None).unwrap();
        let content = &result.variants[0].content;
        assert!(content.contains("Style: Default,Noto Sans SC,20,"), "{content}");
        assert!(content.contains("Style: Secondary,Roboto,15,"), "{content}");

        let default_line = content
            .lines()
            .find(|line| line.starts_with("Style: Default,"))
            .unwrap();
        let default_cols: Vec<&str> = default_line.split(',').collect();
        assert_eq!(default_cols[21], "88");
        let secondary_line = content
            .lines()
            .find(|line| line.starts_with("Style: Secondary,"))
            .unwrap();
        let secondary_cols: Vec<&str> = secondary_line.split(',').collect();
        assert_eq!(secondary_cols[16], "5.5");
        assert_eq!(secondary_cols[17], "3");
        assert_eq!(secondary_cols[21], "24");

        // stylePreset "custom" 无自定义预设时回退默认选项，并叠加 assOptions。
        let custom_variants = vec![BilingualVariantSpec {
            id: "custom-ass".to_string(),
            format: BilingualFormat::Ass,
            mode: BilingualMode::Bilingual,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: false,
            strip_filler_words: false,
            style_preset: Some("CUSTOM".to_string()),
            ass_options: Some(serde_json::json!({
                "playResX": 1280,
                "primaryMarginV": 77
            })),
            file_name: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        }];
        let custom_result =
            derive_bilingual_subtitles(&input, &custom_variants, None).unwrap();
        let custom_content = &custom_result.variants[0].content;
        assert!(custom_content.contains("PlayResX: 1280"), "{custom_content}");
        let custom_default = custom_content
            .lines()
            .find(|line| line.starts_with("Style: Default,"))
            .unwrap();
        assert_eq!(custom_default.split(',').nth(21), Some("77"));

        // 反序列化 JSON 时允许部分 assOptions 字段。
        let parsed: Vec<BilingualVariantSpec> = serde_json::from_value(serde_json::json!([
            {
                "id": "parsed-ass",
                "format": "ass",
                "stylePreset": "default",
                "assOptions": { "secondaryMarginV": 30 }
            }
        ]))
        .unwrap();
        assert_eq!(parsed[0].style_preset.as_deref(), Some("default"));
        let parsed_result = derive_bilingual_subtitles(&input, &parsed, None).unwrap();
        let parsed_secondary = parsed_result.variants[0]
            .content
            .lines()
            .find(|line| line.starts_with("Style: Secondary,"))
            .unwrap();
        assert_eq!(parsed_secondary.split(',').nth(21), Some("30"));

        // 非法类型或未知字段需明确失败。
        let bad_type = vec![BilingualVariantSpec {
            id: "bad".to_string(),
            format: BilingualFormat::Ass,
            mode: BilingualMode::TargetOnly,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: false,
            strip_filler_words: false,
            style_preset: Some("default".to_string()),
            ass_options: Some(serde_json::json!("not-an-object")),
            file_name: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        }];
        assert!(matches!(
            derive_bilingual_subtitles(&input, &bad_type, None),
            Err(BilingualDeriveError::InvalidAssOptions(_))
        ));
        let unknown_key = vec![BilingualVariantSpec {
            id: "bad-key".to_string(),
            format: BilingualFormat::Ass,
            mode: BilingualMode::TargetOnly,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: false,
            strip_filler_words: false,
            style_preset: Some("default".to_string()),
            ass_options: Some(serde_json::json!({"notARealField": 1})),
            file_name: None,
            cleanup: None,
            zh_punctuation: None,
            en_punctuation: None,
        }];
        assert!(matches!(
            derive_bilingual_subtitles(&input, &unknown_key, None),
            Err(BilingualDeriveError::InvalidAssOptions(_))
        ));
    }

    // ------------------------------------------------------------------
    // 审阅反例回归测试
    // ------------------------------------------------------------------

    #[test]
    fn review_decimal_fps_handles_min_exponent_and_trailing_zero_decimals() {
        let result = std::panic::catch_unwind(|| FpsRational::parse("1e-2147483648"));
        assert!(result.is_ok(), "parse must not panic on i32::MIN exponent");
        assert!(matches!(result.unwrap(), Err(TimelineOpsError::InvalidFps(_))));
        assert_eq!(
            FpsRational::parse("24.000000000000000000").unwrap(),
            FpsRational { num: 24, den: 1 }
        );
    }

    #[test]
    fn review_adjust_uses_reduced_and_cross_reduced_fps_rationals() {
        let input = simple_srt(&[("03:00:00,000 --> 03:00:01,000", "clip")]);
        let result = adjust_srt_timeline_with_fps(
            &input,
            FpsRational {
                num: 24_000_000_000_000_000,
                den: 1_000_000_000_000_000,
            },
            FpsRational {
                num: 25_000_000_000_000_000,
                den: 1_000_000_000_000_000,
            },
            0,
            NegativeTimePolicy::ClampToZero,
        )
        .unwrap();
        assert!(
            result.srt.contains("02:52:48,000 --> 02:52:48,960"),
            "srt was: {}",
            result.srt
        );

        let fps = FpsRational::from_f64(24000.0 / 1001.0).unwrap();
        let identity_input = simple_srt(&[("10:00:00,000 --> 10:00:01,000", "clip")]);
        let identity = adjust_srt_timeline_with_fps(
            &identity_input,
            fps,
            fps,
            0,
            NegativeTimePolicy::ClampToZero,
        )
        .unwrap();
        assert!(
            identity
                .srt
                .contains("10:00:00,000 --> 10:00:01,000"),
            "srt was: {}",
            identity.srt
        );

        let m = u64::MAX;
        let large_input = simple_srt(&[("10:00:00,000 --> 10:00:01,000", "clip")]);
        let large = adjust_srt_timeline_with_fps(
            &large_input,
            FpsRational::new(m, m - 1).unwrap(),
            FpsRational::new(m - 2, m - 3).unwrap(),
            0,
            NegativeTimePolicy::ClampToZero,
        )
        .unwrap();
        assert!(
            large
                .srt
                .contains("10:00:00,000 --> 10:00:01,000"),
            "srt was: {}",
            large.srt
        );
        assert_eq!(large.output_cues, 1);
        assert_eq!(large.clamped_cues, 0);
    }

    #[test]
    fn review_validator_tracks_nested_overlaps_and_rejects_plus_index() {
        let nested = simple_srt(&[
            ("00:00:01,000 --> 00:00:10,000", "outer"),
            ("00:00:02,000 --> 00:00:03,000", "inner1"),
            ("00:00:04,000 --> 00:00:05,000", "inner2"),
        ]);
        let result = validate_srt_timeline(&nested);
        assert!(!result.valid);
        assert_eq!(result.counts_by_kind.get("overlap"), Some(&2));
        let overlaps: Vec<_> = result
            .issues
            .iter()
            .filter(|i| i.kind == TimelineIssueKind::Overlap)
            .collect();
        assert_eq!(overlaps[0].overlap_ms, Some(8000));
        assert_eq!(overlaps[1].overlap_ms, Some(6000));
        assert_eq!(result.valid_cues, 1);

        let plus_index = "+1\n00:00:01,000 --> 00:00:02,000\nHello\n";
        let plus_result = validate_srt_timeline(plus_index);
        assert!(!plus_result.valid);
        assert!(plus_result
            .issues
            .iter()
            .any(|i| i.kind == TimelineIssueKind::MalformedIndex));
    }

    #[test]
    fn review_pause_space_at_tag_and_url_boundaries() {
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("<i>你好</i>，世界"),
            "<i>你好</i> 世界"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("打开 https://example.com，然后继续"),
            "打开 https://example.com 然后继续"
        );
        assert_eq!(
            strip_chinese_punctuation_for_bilingual("<i>，你好</i>"),
            "<i>你好</i>"
        );
        assert_eq!(
            normalize_chinese_punctuation(
                "看 https://example.com？世界",
                "See https://example.com world"
            ),
            "看 https://example.com 世界"
        );
    }

    #[test]
    fn review_filler_cleanup_after_boundary_and_consecutive_fillers() {
        assert_eq!(
            apply_conservative_filler_cleanup("<i> 额 我觉得他走了</i>"),
            "<i> 我觉得他走了</i>"
        );
        assert_eq!(
            apply_conservative_filler_cleanup("，呃，马上到"),
            "，马上到"
        );
        assert_eq!(
            apply_conservative_filler_cleanup("额，呃，马上到"),
            "马上到"
        );
        assert_eq!(
            apply_conservative_filler_cleanup("啊 啊 我觉得他走了"),
            "我觉得他走了"
        );
    }

    // ------------------------------------------------------------------
    // 5) 统一字幕清理与中英文标点规则引擎
    // ------------------------------------------------------------------

    #[test]
    fn zh_punctuation_keep_all_normalizes_and_collapses_duplicates() {
        let rule = ZhPunctuationRule {
            mode: PunctuationMode::KeepAll,
            keep_chars: None,
        };
        assert_eq!(
            apply_zh_punctuation_rule("你好,世界?!", &rule),
            "你好，世界？！"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你好，，世界？？真的！！", &rule),
            "你好，世界？真的！"
        );
        assert_eq!(
            apply_zh_punctuation_rule("等等……我来了。。", &rule),
            "等等……我来了。"
        );
        assert_eq!(apply_zh_punctuation_rule("你好，", &rule), "你好");
        assert_eq!(
            apply_zh_punctuation_rule("价格 1,000 元, 时间 12:30", &rule),
            "价格 1,000 元， 时间 12:30"
        );
        assert_eq!(
            apply_zh_punctuation_rule("第一行，\n第二行", &rule),
            "第一行\n第二行"
        );
    }

    #[test]
    fn zh_punctuation_strip_all_replaces_pauses_and_protects_numbers() {
        let rule = ZhPunctuationRule {
            mode: PunctuationMode::StripAll,
            keep_chars: None,
        };
        assert_eq!(
            apply_zh_punctuation_rule("你好，世界。真的吗？太好了！", &rule),
            "你好 世界 真的吗 太好了"
        );
        assert_eq!(
            apply_zh_punctuation_rule("喂，布莱恩！“别慌。”", &rule),
            "喂 布莱恩 别慌"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你知道吗？快点。", &rule),
            "你知道吗 快点"
        );
        assert_eq!(apply_zh_punctuation_rule("“喂！”", &rule), "喂");
        assert_eq!(apply_zh_punctuation_rule("你好？！世界", &rule), "你好 世界");
        assert_eq!(apply_zh_punctuation_rule("你好！", &rule), "你好");
        assert_eq!(
            apply_zh_punctuation_rule("喂,布莱恩!\"别慌.\"", &rule),
            "喂 布莱恩 别慌"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你知道吗?快点.", &rule),
            "你知道吗 快点"
        );
        assert_eq!(
            apply_zh_punctuation_rule("<i>“喂！”</i>", &rule),
            "<i>喂</i>"
        );
        assert_eq!(
            apply_zh_punctuation_rule("<i>“喂，布莱恩！”“别慌。”</i>", &rule),
            "<i>喂 布莱恩 别慌</i>"
        );
        assert_eq!(
            apply_zh_punctuation_rule("<i>“！喂”</i>", &rule),
            "<i>喂</i>"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你好,世界;再见:好的", &rule),
            "你好 世界 再见 好的"
        );
        assert_eq!(
            apply_zh_punctuation_rule("圆周率 3.14，时间 12:30，数字 1,000", &rule),
            "圆周率 3.14 时间 12:30 数字 1,000"
        );
        assert_eq!(
            apply_zh_punctuation_rule("《书名》“引号”（注释）【标签】", &rule),
            "书名引号注释标签"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你好。\n世界，再见", &rule),
            "你好\n世界 再见"
        );
    }

    #[test]
    fn zh_punctuation_keep_only_supports_full_and_half_width_keep_chars() {
        let full = ZhPunctuationRule {
            mode: PunctuationMode::KeepOnly,
            keep_chars: Some("，？！".to_string()),
        };
        assert_eq!(
            apply_zh_punctuation_rule("你好，世界？！", &full),
            "你好，世界？！"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你好。世界《书》", &full),
            "你好 世界书"
        );
        assert_eq!(apply_zh_punctuation_rule("你好，", &full), "你好");
        let excluded_marks = ZhPunctuationRule {
            mode: PunctuationMode::KeepOnly,
            keep_chars: Some("，".to_string()),
        };
        assert_eq!(
            apply_zh_punctuation_rule("你好？世界！", &excluded_marks),
            "你好 世界"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你好？", &excluded_marks),
            "你好"
        );
        assert_eq!(
            apply_zh_punctuation_rule("{\\i1}（快点?）{\\i0}", &excluded_marks),
            "{\\i1}快点{\\i0}"
        );
        let protected_only = ZhPunctuationRule {
            mode: PunctuationMode::KeepOnly,
            keep_chars: Some("？！".to_string()),
        };
        assert_eq!(
            apply_zh_punctuation_rule("3.14，12:30，1,000", &protected_only),
            "3.14 12:30 1,000"
        );

        let half = ZhPunctuationRule {
            mode: PunctuationMode::KeepOnly,
            keep_chars: Some(",?!".to_string()),
        };
        assert_eq!(
            apply_zh_punctuation_rule("你好,世界?!", &half),
            "你好，世界？！"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你好,世界,,真的??", &half),
            "你好，世界，真的？"
        );
        assert_eq!(
            apply_zh_punctuation_rule("你好,世界", &half),
            "你好，世界"
        );
    }

    #[test]
    fn en_punctuation_keep_all_strip_all_and_keep_only() {
        let keep_all = EnPunctuationRule::default();
        assert_eq!(
            apply_en_punctuation_rule("What ?  Really !", &keep_all),
            "What? Really!"
        );
        assert_eq!(
            apply_en_punctuation_rule("don't  stop", &keep_all),
            "don't stop"
        );

        let strip_all = EnPunctuationRule {
            mode: PunctuationMode::StripAll,
            ..Default::default()
        };
        assert_eq!(
            apply_en_punctuation_rule("Hello, world!", &strip_all),
            "Hello world"
        );
        assert_eq!(
            apply_en_punctuation_rule("don't ask, I'm sure", &strip_all),
            "don't ask I'm sure"
        );
        assert_eq!(
            apply_en_punctuation_rule("wait--what", &strip_all),
            "wait what"
        );
        assert_eq!(apply_en_punctuation_rule("a,b", &strip_all), "a b");
        assert_eq!(
            apply_en_punctuation_rule("no...way", &strip_all),
            "no way"
        );
        assert_eq!(apply_en_punctuation_rule("'hello'", &strip_all), "hello");
        assert_eq!(
            apply_en_punctuation_rule("3.14 at 12:30 costs 1,000", &strip_all),
            "3.14 at 12:30 costs 1,000"
        );
        assert_eq!(
            apply_en_punctuation_rule("Hello! Really?\nNext, line", &strip_all),
            "Hello Really\nNext line"
        );

        let keep_only = EnPunctuationRule {
            mode: PunctuationMode::KeepOnly,
            keep_chars: Some("!?".to_string()),
            ..Default::default()
        };
        assert_eq!(
            apply_en_punctuation_rule("Hello ! Really ?", &keep_only),
            "Hello! Really?"
        );
        assert_eq!(
            apply_en_punctuation_rule("don't,stop! now;go?", &keep_only),
            "don't stop! now go?"
        );

        let no_preserve = EnPunctuationRule {
            mode: PunctuationMode::StripAll,
            preserve_contraction_apostrophe: false,
            ..Default::default()
        };
        assert_eq!(
            apply_en_punctuation_rule("don't", &no_preserve),
            "dont"
        );

        let no_space = EnPunctuationRule {
            mode: PunctuationMode::StripAll,
            replace_separators_with_space: false,
            ..Default::default()
        };
        assert_eq!(
            apply_en_punctuation_rule("wait--what a,b", &no_space),
            "waitwhat ab"
        );
        let keep_all_no_space = EnPunctuationRule {
            mode: PunctuationMode::KeepAll,
            replace_separators_with_space: false,
            ..Default::default()
        };
        assert_eq!(
            apply_en_punctuation_rule("What ?  yes", &keep_all_no_space),
            "What ? yes"
        );
    }

    #[test]
    fn cleanup_strips_html_ass_and_collapses_lines() {
        let html = SubtitleCleanupRule {
            strip_html_tags: true,
            strip_ass_tags: false,
            collapse_lines: false,
        };
        assert_eq!(
            apply_subtitle_cleanup("<i>Hi</i> <b>there</b>", &html),
            "Hi there"
        );
        assert_eq!(
            apply_subtitle_cleanup("<font color=\"red\">x</font>", &html),
            "x"
        );
        assert_eq!(apply_subtitle_cleanup("a < b", &html), "a < b");
        assert_eq!(
            apply_subtitle_cleanup("<s>old</s><u>new</u><br/>next", &html),
            "oldnewnext"
        );

        let ass = SubtitleCleanupRule {
            strip_html_tags: false,
            strip_ass_tags: true,
            collapse_lines: false,
        };
        assert_eq!(
            apply_subtitle_cleanup("{\\an8}Text {\\i1}tail", &ass),
            "Text tail"
        );
        assert_eq!(
            apply_subtitle_cleanup("{\\pos(100,200)}x", &ass),
            "x"
        );

        let collapse = SubtitleCleanupRule {
            strip_html_tags: false,
            strip_ass_tags: false,
            collapse_lines: true,
        };
        assert_eq!(
            apply_subtitle_cleanup("第一行\n第二行", &collapse),
            "第一行 第二行"
        );
        assert_eq!(
            apply_subtitle_cleanup("line one\r\n  line two ", &collapse),
            "line one line two"
        );

        let zh_strip = ZhPunctuationRule {
            mode: PunctuationMode::StripAll,
            keep_chars: None,
        };
        assert_eq!(
            apply_zh_punctuation_rule("<i>你好</i>，世界", &zh_strip),
            "<i>你好</i> 世界"
        );
        assert_eq!(
            apply_zh_punctuation_rule("{\\an8}你好，世界", &zh_strip),
            "{\\an8}你好 世界"
        );
    }

    #[test]
    fn derive_cleanup_and_punctuation_rules_end_to_end() {
        let input = DeriveBilingualInput {
            bilingual_srt: Some(simple_srt(&[(
                "00:00:01,000 --> 00:00:02,000",
                "{\\an8}<i>你好，</i>\n<i>世界！</i>\n<i>Hello,</i>\n<i>world!</i>",
            )])),
            ..Default::default()
        };
        let variants = vec![
            BilingualVariantSpec {
                id: "collapsed".to_string(),
                format: BilingualFormat::Srt,
                file_name: Some("collapsed.srt".to_string()),
                mode: BilingualMode::Bilingual,
                bilingual_order: BilingualOrder::TargetFirst,
                strip_chinese_punctuation: false,
                normalize_punctuation: false,
                strip_filler_words: false,
                style_preset: None,
                ass_options: None,
                cleanup: Some(SubtitleCleanupRule {
                    strip_html_tags: true,
                    strip_ass_tags: true,
                    collapse_lines: true,
                }),
                zh_punctuation: Some(ZhPunctuationRule {
                    mode: PunctuationMode::KeepAll,
                    keep_chars: None,
                }),
                en_punctuation: Some(EnPunctuationRule {
                    mode: PunctuationMode::KeepOnly,
                    keep_chars: Some("!?".to_string()),
                    ..Default::default()
                }),
            },
            BilingualVariantSpec {
                id: "preserved".to_string(),
                format: BilingualFormat::Srt,
                file_name: None,
                mode: BilingualMode::TargetOnly,
                bilingual_order: BilingualOrder::TargetFirst,
                strip_chinese_punctuation: false,
                normalize_punctuation: false,
                strip_filler_words: false,
                style_preset: None,
                ass_options: None,
                cleanup: Some(SubtitleCleanupRule {
                    strip_html_tags: true,
                    strip_ass_tags: true,
                    collapse_lines: false,
                }),
                zh_punctuation: Some(ZhPunctuationRule {
                    mode: PunctuationMode::KeepAll,
                    keep_chars: None,
                }),
                en_punctuation: None,
            },
        ];
        let result = derive_bilingual_subtitles(&input, &variants, None).unwrap();
        assert_eq!(result.variants[0].file_name.as_deref(), Some("collapsed.srt"));
        let collapsed_content = &result.variants[0].content;
        assert!(
            collapsed_content.contains("你好， 世界！\nHello world!"),
            "{collapsed_content}"
        );
        let preserved_content = &result.variants[1].content;
        assert!(
            preserved_content.contains("你好\n世界！"),
            "{preserved_content}"
        );
    }

    fn first_srt_cue_text(content: &str) -> String {
        let block = content.split("\n\n").next().unwrap_or("");
        block.lines().skip(2).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn derive_bilingual_always_collapses_languages_while_monolingual_respects_flag() {
        let input = DeriveBilingualInput {
            bilingual_srt: None,
            original_srt: Some(simple_srt(&[(
                "00:00:01,000 --> 00:00:02,000",
                "line one\nline two",
            )])),
            translated_srt: Some(simple_srt(&[(
                "00:00:01,000 --> 00:00:02,000",
                "第一行\n第二行",
            )])),
        };
        let cleanup = SubtitleCleanupRule {
            strip_html_tags: false,
            strip_ass_tags: false,
            collapse_lines: false,
        };
        let make_variant = |id: &str, mode: BilingualMode| BilingualVariantSpec {
            id: id.to_string(),
            format: BilingualFormat::Srt,
            file_name: None,
            mode,
            bilingual_order: BilingualOrder::TargetFirst,
            strip_chinese_punctuation: false,
            normalize_punctuation: false,
            strip_filler_words: false,
            style_preset: None,
            ass_options: None,
            cleanup: Some(cleanup.clone()),
            zh_punctuation: None,
            en_punctuation: None,
        };
        let variants = vec![
            make_variant("bi", BilingualMode::Bilingual),
            make_variant("zh", BilingualMode::TargetOnly),
        ];
        let result = derive_bilingual_subtitles(&input, &variants, None).unwrap();
        let bilingual_text = first_srt_cue_text(&result.variants[0].content);
        assert_eq!(bilingual_text, "第一行 第二行\nline one line two");
        assert_eq!(bilingual_text.lines().count(), 2);
        let monolingual_text = first_srt_cue_text(&result.variants[1].content);
        assert_eq!(monolingual_text, "第一行\n第二行");
    }

    #[test]
    fn derive_ids_auto_generation_avoids_reserved_explicit_ids() {
        let input = DeriveBilingualInput {
            bilingual_srt: Some(simple_srt(&[(
                "00:00:01,000 --> 00:00:02,000",
                "你好\nHello",
            )])),
            ..Default::default()
        };
        let variants: Vec<BilingualVariantSpec> = serde_json::from_value(serde_json::json!([
            {"format": "srt", "mode": "bilingual"},
            {"id": "srt_bilingual_0", "format": "srt", "mode": "bilingual"}
        ]))
        .unwrap();
        let result = derive_bilingual_subtitles(&input, &variants, None).unwrap();
        assert_eq!(result.variants[1].id, "srt_bilingual_0");
        assert_eq!(result.variants[0].id, "srt_bilingual_0_2");
        assert_ne!(result.variants[0].id, result.variants[1].id);

        let variants: Vec<BilingualVariantSpec> = serde_json::from_value(serde_json::json!([
            {"fileName": "movie.srt", "format": "srt"},
            {"id": "movie", "format": "srt"},
            {"id": "movie_2", "format": "srt"}
        ]))
        .unwrap();
        let result = derive_bilingual_subtitles(&input, &variants, None).unwrap();
        assert_eq!(result.variants[0].id, "movie_3");
        assert_eq!(result.variants[1].id, "movie");
        assert_eq!(result.variants[2].id, "movie_2");
        let unique: HashSet<&str> = result.variants.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(unique.len(), 3);
    }

    #[test]
    fn derive_rejects_duplicate_explicit_variant_ids() {
        let input = DeriveBilingualInput {
            bilingual_srt: Some(simple_srt(&[(
                "00:00:01,000 --> 00:00:02,000",
                "你好\nHello",
            )])),
            ..Default::default()
        };
        let variants: Vec<BilingualVariantSpec> = serde_json::from_value(serde_json::json!([
            {"id": "dup", "format": "srt"},
            {"id": "dup", "format": "ass"}
        ]))
        .unwrap();
        let error = derive_bilingual_subtitles(&input, &variants, None).unwrap_err();
        assert!(
            matches!(error, BilingualDeriveError::DuplicateVariantId(ref id) if id == "dup"),
            "unexpected error: {error}"
        );
    }
}
