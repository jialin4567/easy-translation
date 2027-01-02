//! ASS 文本的纯函数工具：校验、规范化、字体名提取、回退替换与引擎家族名重写。
//!
//! 逐条对齐原 `src/lib/pgs/normalize.ts` / `src/modules/ass-to-pgs/lib/assMeta.ts`：
//! - 所有函数都不修改入参，返回新字符串；
//! - `[V4+ Styles]` 与 `[V4 Styles]` 大小写不敏感；
//! - 行内字体只解析 `[Events]` 中 `Dialogue:` 文本字段里的 `{...}` 覆写块；
//! - 单遍替换、竖排 `@` 前缀保留、颜色列尾部 `&` 归一化；
//! - 支持 UTF-8（含 BOM）与 GB18030 输入解码。

use std::collections::HashMap;
use std::sync::OnceLock;

use regex::Regex;

pub const STANDARD_STYLE_COLUMNS: usize = 23;
pub const STANDARD_EVENT_COLUMNS: usize = 10;

const STYLE_SECTION_NAMES: [&str; 2] = ["v4+ styles", "v4 styles"];
const EVENTS_SECTION_NAME: &str = "events";
const REQUIRED_SECTIONS: [&str; 2] = ["script info", "events"];
const STYLE_COLOR_FIELDS: [&str; 4] = [
    "primarycolour",
    "secondarycolour",
    "outlinecolour",
    "backcolour",
];
const STYLE_COLOR_FALLBACK_INDICES: [usize; 4] = [3, 4, 5, 6];

fn section_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\s*\[([^\]]+)\]\s*$").expect("valid section regex"))
}

fn style_line_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^style\s*:").expect("valid style regex"))
}

fn dialogue_line_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^dialogue\s*:").expect("valid dialogue regex"))
}

fn format_line_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^format\s*:").expect("valid format regex"))
}

/// 仅匹配覆写块内的 `\fn`，名字截止到下一个反斜杠或块结束。
pub fn inline_font_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\\fn\s*([^\\}]*)").expect("valid inline font regex"))
}

fn color_trailing_amp_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^&H([0-9A-Fa-f]{1,8})&$").expect("valid color regex"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssSection {
    pub name: String,
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssFontUsage {
    /// 原始写法（竖排字体保留 `@` 前缀）。
    pub name: String,
    /// 去掉 `@` 前缀并 trim 后的名字。
    pub normalized_name: String,
    pub is_vertical: bool,
    pub usages: FontUsages,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FontUsages {
    pub styles: Vec<String>,
    pub inline_count: usize,
}

impl AssFontUsage {
    /// 转成前端契约 `PgsFontIssue`（missing 列表里的条目）。
    pub fn to_issue(&self) -> crate::pgs::types::PgsFontIssue {
        use crate::pgs::types::PgsFontUsages;
        crate::pgs::types::PgsFontIssue {
            name: self.name.clone(),
            normalized_name: self.normalized_name.clone(),
            is_vertical: self.is_vertical,
            usages: PgsFontUsages {
                styles: self.usages.styles.clone(),
                inline_count: self.usages.inline_count,
            },
        }
    }
}

/// 渲染前把 ASS 里的前端家族名改写成引擎能命中的名字（对应前端 `PgsEngineFontRename`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssFontRename {
    /// ASS / 前端使用的家族名（可带竖排 `@` 前缀）。
    pub from: String,
    /// 交给引擎前替换成的家族名。
    pub to: String,
}

impl AssFontRename {
    pub fn new(from: impl Into<String>, to: impl Into<String>) -> Self {
        Self {
            from: from.into(),
            to: to.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AssValidationResult {
    Ok { text: String },
    Err { code: &'static str, message: String },
}

impl AssValidationResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, AssValidationResult::Ok { .. })
    }

    pub fn ok_text(self) -> Option<String> {
        match self {
            AssValidationResult::Ok { text } => Some(text),
            AssValidationResult::Err { .. } => None,
        }
    }
}

pub fn strip_utf8_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// 统一换行为 `\n`；输出的 ASS 由引擎自行处理行尾，无需保留 CRLF。
pub fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

pub fn normalize_ass_text(raw: &str) -> String {
    normalize_newlines(strip_utf8_bom(raw))
}

/// 优先按 UTF-8 解码（含 BOM），非法时回退 GB18030（国内字幕组常见编码）。
pub fn decode_ass_bytes(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let (decoded, _, _) = encoding_rs::GB18030.decode(bytes);
    decoded.into_owned()
}

pub fn find_ass_sections(text: &str) -> Vec<AssSection> {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut sections: Vec<AssSection> = Vec::new();
    let mut current: Option<AssSection> = None;

    for (index, line) in lines.iter().enumerate() {
        let Some(captures) = section_re().captures(line) else {
            continue;
        };
        if let Some(section) = current.take() {
            sections.push(AssSection {
                end_line: index,
                ..section
            });
        }
        current = Some(AssSection {
            name: captures[1].trim().to_lowercase(),
            start_line: index,
            end_line: lines.len(),
        });
    }
    if let Some(section) = current {
        sections.push(section);
    }
    sections
}

fn section_lines<'a>(lines: &'a [&'a str], sections: &[AssSection], name: &str) -> &'a [&'a str] {
    let Some(section) = sections.iter().find(|item| item.name == name) else {
        return &[];
    };
    let end = section.end_line.min(lines.len());
    if section.start_line + 1 > end {
        return &[];
    }
    &lines[section.start_line + 1..end]
}

fn split_limited(line: &str, limit: usize) -> Vec<String> {
    let limit = limit.max(1);
    let mut parts: Vec<String> = Vec::new();
    let mut cursor = 0usize;
    for _ in 0..limit - 1 {
        let Some(next) = line[cursor..].find(',') else {
            break;
        };
        parts.push(line[cursor..cursor + next].to_string());
        cursor += next + 1;
    }
    parts.push(line[cursor..].to_string());
    parts
}

fn parse_format_columns(line: &str) -> Vec<String> {
    let Some(separator) = line.find(':') else {
        return Vec::new();
    };
    line[separator + 1..]
        .split(',')
        .map(|item| item.trim().to_lowercase())
        .collect()
}

fn read_format_columns(lines: &[&str]) -> Vec<String> {
    for line in lines {
        let trimmed = line.trim();
        if format_line_re().is_match(trimmed) {
            return parse_format_columns(trimmed);
        }
    }
    Vec::new()
}

pub struct NormalizedFontName {
    pub name: String,
    pub normalized_name: String,
    pub is_vertical: bool,
}

pub fn normalize_font_name(raw: &str) -> NormalizedFontName {
    let trimmed = raw.trim();
    let is_vertical = trimmed.starts_with('@');
    let normalized_name = (if is_vertical { &trimmed[1..] } else { trimmed })
        .trim()
        .to_string();
    NormalizedFontName {
        name: trimmed.to_string(),
        normalized_name,
        is_vertical,
    }
}

fn add_usage(
    order: &mut Vec<String>,
    map: &mut HashMap<String, AssFontUsage>,
    raw_name: &str,
    style_name: Option<&str>,
    inline_count: usize,
) {
    let normalized = normalize_font_name(raw_name);
    if normalized.normalized_name.is_empty() {
        return;
    }
    let key = format!(
        "{}:{}",
        if normalized.is_vertical { "v" } else { "h" },
        normalized.normalized_name.to_lowercase()
    );
    if !map.contains_key(&key) {
        order.push(key.clone());
        map.insert(
            key.clone(),
            AssFontUsage {
                name: normalized.name,
                normalized_name: normalized.normalized_name,
                is_vertical: normalized.is_vertical,
                usages: FontUsages::default(),
            },
        );
    }
    if let Some(entry) = map.get_mut(&key) {
        if let Some(style_name) = style_name {
            let style_name = style_name.trim();
            if !style_name.is_empty() && !entry.usages.styles.iter().any(|item| item == style_name)
            {
                entry.usages.styles.push(style_name.to_string());
            }
        }
        entry.usages.inline_count += inline_count;
    }
}

#[derive(Debug, Clone)]
struct OverrideBlock {
    start: usize,
    end: usize,
    inner: String,
}

fn find_override_blocks(body: &str) -> Vec<OverrideBlock> {
    let bytes = body.as_bytes();
    let mut blocks = Vec::new();
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        let Some(start_rel) = body[cursor..].find('{') else {
            break;
        };
        let start = cursor + start_rel;
        let Some(end_rel) = body[start + 1..].find('}') else {
            break;
        };
        let end = start + 1 + end_rel;
        blocks.push(OverrideBlock {
            start,
            end,
            inner: body[start + 1..end].to_string(),
        });
        cursor = end + 1;
    }
    blocks
}

fn dialogue_text(line: &str, format_columns: &[String]) -> String {
    let Some(separator) = line.find(':') else {
        return String::new();
    };
    let rest = &line[separator + 1..];
    let column_count = if format_columns.is_empty() {
        STANDARD_EVENT_COLUMNS
    } else {
        format_columns.len()
    };
    split_limited(rest, column_count).pop().unwrap_or_default()
}

/// 提取 `[V4+ Styles]` / `[V4 Styles]` 的 Fontname 列，以及 `[Events]` 中
/// `Dialogue:` 文本字段里 `{...}` 覆写块内的 `\fn`。
pub fn extract_ass_fonts(text: &str) -> Vec<AssFontUsage> {
    let normalized = normalize_ass_text(text);
    let lines: Vec<&str> = normalized.split('\n').collect();
    let sections = find_ass_sections(&normalized);

    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, AssFontUsage> = HashMap::new();

    for section_name in STYLE_SECTION_NAMES {
        let section = section_lines(&lines, &sections, section_name);
        if section.is_empty() {
            continue;
        }
        let columns = read_format_columns(section);
        let font_column = columns.iter().position(|item| item == "fontname");
        let name_column = columns.iter().position(|item| item == "name");
        let resolved_font_column = font_column.unwrap_or(1);
        let column_count = if columns.is_empty() {
            STANDARD_STYLE_COLUMNS
        } else {
            columns.len()
        };

        for line in section {
            let trimmed = line.trim();
            if !style_line_re().is_match(trimmed) {
                continue;
            }
            let Some(separator) = trimmed.find(':') else {
                continue;
            };
            let payload = &trimmed[separator + 1..];
            let fields = if columns.is_empty() {
                payload.split(',').map(str::to_string).collect::<Vec<_>>()
            } else {
                split_limited(payload, column_count)
            };
            let font_name = fields
                .get(resolved_font_column)
                .cloned()
                .unwrap_or_default();
            let style_name = name_column
                .and_then(|index| fields.get(index))
                .or_else(|| fields.first())
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            add_usage(&mut order, &mut map, &font_name, style_name.as_deref(), 0);
        }
    }

    let event_section = section_lines(&lines, &sections, EVENTS_SECTION_NAME);
    let event_columns = read_format_columns(event_section);
    for line in event_section {
        if !dialogue_line_re().is_match(line.trim()) {
            continue;
        }
        let body = dialogue_text(line, &event_columns);
        for block in find_override_blocks(&body) {
            for captures in inline_font_re().captures_iter(&block.inner) {
                let raw_name = captures.get(1).map(|item| item.as_str()).unwrap_or("");
                if raw_name.trim().is_empty() {
                    continue;
                }
                add_usage(&mut order, &mut map, raw_name, None, 1);
            }
        }
    }

    let mut fonts: Vec<AssFontUsage> = order
        .into_iter()
        .filter_map(|key| map.remove(&key))
        .collect();
    fonts.sort_by(|a, b| {
        a.is_vertical
            .cmp(&b.is_vertical)
            .then_with(|| {
                a.normalized_name
                    .to_lowercase()
                    .cmp(&b.normalized_name.to_lowercase())
            })
            .then_with(|| a.normalized_name.cmp(&b.normalized_name))
    });
    fonts
}

struct FontReplacementTarget {
    replacement: String,
    is_vertical: bool,
}

/// 只把缺失字体替换为 `fallback_font`：保留竖排 `@` 前缀，单遍替换，不触碰正文。
pub fn apply_fallback_fonts(text: &str, missing: &[AssFontUsage], fallback_font: &str) -> String {
    let replacement = fallback_font.trim();
    if replacement.is_empty() || missing.is_empty() {
        return text.to_string();
    }
    let mut targets: HashMap<String, FontReplacementTarget> = HashMap::new();
    for item in missing {
        if item.normalized_name.is_empty() {
            continue;
        }
        targets.insert(
            item.name.to_lowercase(),
            FontReplacementTarget {
                replacement: replacement.to_string(),
                is_vertical: item.is_vertical,
            },
        );
    }
    if targets.is_empty() {
        return text.to_string();
    }
    replace_ass_font_names(text, &targets)
}

/// 把 ASS 中的字体家族名重写为引擎可命中的名字（单遍、保序）。
pub fn rename_ass_fonts(text: &str, renames: &[AssFontRename]) -> String {
    let mut targets: HashMap<String, FontReplacementTarget> = HashMap::new();
    for rename in renames {
        let from = rename.from.trim();
        let to = rename.to.trim().trim_start_matches('@');
        if from.is_empty() || to.is_empty() {
            continue;
        }
        let normalized = normalize_font_name(from);
        if normalized.normalized_name.is_empty() {
            continue;
        }
        let key = normalized.normalized_name.to_lowercase();
        targets.insert(
            key.clone(),
            FontReplacementTarget {
                replacement: to.to_string(),
                is_vertical: false,
            },
        );
        targets.insert(
            format!("@{key}"),
            FontReplacementTarget {
                replacement: to.to_string(),
                is_vertical: true,
            },
        );
    }
    if targets.is_empty() {
        return text.to_string();
    }
    replace_ass_font_names(text, &targets)
}

fn replace_ass_font_names(text: &str, targets: &HashMap<String, FontReplacementTarget>) -> String {
    let normalized = normalize_ass_text(text);
    let mut lines: Vec<String> = normalized.split('\n').map(str::to_string).collect();
    let sections = find_ass_sections(&normalized);

    let style_ranges: Vec<(usize, usize, Vec<String>)> = sections
        .iter()
        .filter(|section| STYLE_SECTION_NAMES.contains(&section.name.as_str()))
        .map(|section| {
            let end = section.end_line.min(lines.len());
            let columns = if section.start_line < end {
                let slice: Vec<&str> = lines[section.start_line + 1..end]
                    .iter()
                    .map(String::as_str)
                    .collect();
                read_format_columns(&slice)
            } else {
                Vec::new()
            };
            (section.start_line, section.end_line, columns)
        })
        .collect();

    let events_range = sections
        .iter()
        .find(|section| section.name == EVENTS_SECTION_NAME)
        .map(|section| {
            let end = section.end_line.min(lines.len());
            let columns = if section.start_line < end {
                let slice: Vec<&str> = lines[section.start_line + 1..end]
                    .iter()
                    .map(String::as_str)
                    .collect();
                read_format_columns(&slice)
            } else {
                Vec::new()
            };
            (section.start_line, section.end_line, columns)
        });

    // 就地改写 `lines[index]`，无法改成迭代器借用形态。
    #[allow(clippy::needless_range_loop)]
    for index in 0..lines.len() {
        let line = lines[index].clone();

        if let Some((_, _, columns)) = style_ranges
            .iter()
            .find(|(start, end, _)| index > *start && index < *end)
        {
            if !style_line_re().is_match(line.trim()) {
                continue;
            }
            let Some(separator) = line.find(':') else {
                continue;
            };
            let prefix = &line[..separator + 1];
            let rest = &line[separator + 1..];
            let font_column = columns
                .iter()
                .position(|item| item == "fontname")
                .unwrap_or(1);
            let mut fields = if columns.is_empty() {
                rest.split(',').map(str::to_string).collect::<Vec<_>>()
            } else {
                split_limited(rest, columns.len())
            };
            let current = fields.get(font_column).cloned().unwrap_or_default();
            let hit = targets.get(&current.trim().to_lowercase());
            if let Some(hit) = hit {
                let value = if hit.is_vertical {
                    format!("@{}", hit.replacement)
                } else {
                    hit.replacement.clone()
                };
                if let Some(field) = fields.get_mut(font_column) {
                    *field = value;
                }
                lines[index] = format!("{prefix}{}", fields.join(","));
            }
            continue;
        }

        if let Some((start, end, columns)) = &events_range {
            if index > *start && index < *end && dialogue_line_re().is_match(line.trim()) {
                let Some(separator) = line.find(':') else {
                    continue;
                };
                let prefix = &line[..separator + 1];
                let rest = &line[separator + 1..];
                let column_count = if columns.is_empty() {
                    STANDARD_EVENT_COLUMNS
                } else {
                    columns.len()
                };
                let mut fields = split_limited(rest, column_count);
                let text_index = fields.len().saturating_sub(1);
                let body = fields.get(text_index).cloned().unwrap_or_default();
                let blocks = find_override_blocks(&body);
                if blocks.is_empty() {
                    continue;
                }

                let mut patched_body = String::new();
                let mut cursor = 0usize;
                for block in &blocks {
                    patched_body.push_str(&body[cursor..block.start + 1]);
                    let patched_inner =
                        inline_font_re().replace_all(&block.inner, |caps: &regex::Captures| {
                            let raw = caps.get(1).map(|item| item.as_str()).unwrap_or("");
                            match targets.get(&raw.trim().to_lowercase()) {
                                Some(hit) => format!(
                                    "\\fn{}",
                                    if hit.is_vertical {
                                        format!("@{}", hit.replacement)
                                    } else {
                                        hit.replacement.clone()
                                    }
                                ),
                                None => caps
                                    .get(0)
                                    .map(|item| item.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                            }
                        });
                    patched_body.push_str(&patched_inner);
                    cursor = block.end;
                }
                patched_body.push_str(&body[cursor..]);
                if patched_body == body {
                    continue;
                }
                if let Some(field) = fields.get_mut(text_index) {
                    *field = patched_body;
                }
                lines[index] = format!("{prefix}{}", fields.join(","));
            }
        }
    }

    lines.join("\n")
}

/// 清理样式区颜色列多余的尾 `&`（`&H00FFFFFF&` → `&H00FFFFFF`）。
pub fn normalize_style_colors(text: &str) -> String {
    let normalized = normalize_ass_text(text);
    let mut lines: Vec<String> = normalized.split('\n').map(str::to_string).collect();
    let sections = find_ass_sections(&normalized);
    let style_sections: Vec<&AssSection> = sections
        .iter()
        .filter(|section| STYLE_SECTION_NAMES.contains(&section.name.as_str()))
        .collect();
    if style_sections.is_empty() {
        return normalized;
    }

    for section in style_sections {
        let end = section.end_line.min(lines.len());
        if section.start_line + 1 > end {
            continue;
        }
        let slice: Vec<&str> = lines[section.start_line + 1..end]
            .iter()
            .map(String::as_str)
            .collect();
        let columns = read_format_columns(&slice);
        let color_indices: Vec<usize> = if columns.is_empty() {
            STYLE_COLOR_FALLBACK_INDICES.to_vec()
        } else {
            STYLE_COLOR_FIELDS
                .iter()
                .filter_map(|name| columns.iter().position(|column| column == name))
                .collect()
        };
        if color_indices.is_empty() {
            continue;
        }
        let column_count = if columns.is_empty() {
            STANDARD_STYLE_COLUMNS
        } else {
            columns.len()
        };

        #[allow(clippy::needless_range_loop)]
        for index in section.start_line + 1..end {
            let line = lines[index].clone();
            if !style_line_re().is_match(line.trim()) {
                continue;
            }
            let Some(separator) = line.find(':') else {
                continue;
            };
            let prefix = &line[..separator + 1];
            let mut fields = split_limited(&line[separator + 1..], column_count);
            let mut changed = false;
            for color_index in &color_indices {
                let Some(field) = fields.get_mut(*color_index) else {
                    continue;
                };
                let trimmed = field.trim().to_string();
                if !color_trailing_amp_re().is_match(&trimmed) {
                    continue;
                }
                *field = trimmed[..trimmed.len() - 1].to_string();
                changed = true;
            }
            if changed {
                lines[index] = format!("{prefix}{}", fields.join(","));
            }
        }
    }

    lines.join("\n")
}

/// 校验 ASS 文本：非字符串 / 空内容 / 超限 / 缺少必备区块分别给出错误码。
pub fn validate_ass_content(raw: Option<&str>, max_bytes: u64) -> AssValidationResult {
    let Some(raw) = raw else {
        return AssValidationResult::Err {
            code: "INVALID_BODY",
            message: "缺少 assContent 字段".to_string(),
        };
    };
    let text = normalize_ass_text(raw);
    if text.trim().is_empty() {
        return AssValidationResult::Err {
            code: "EMPTY_ASS",
            message: "ASS 内容为空".to_string(),
        };
    }
    if text.len() as u64 > max_bytes {
        return AssValidationResult::Err {
            code: "ASS_TOO_LARGE",
            message: "ASS 内容超出大小限制".to_string(),
        };
    }
    let sections: Vec<String> = find_ass_sections(&text)
        .into_iter()
        .map(|item| item.name)
        .collect();
    for required in REQUIRED_SECTIONS {
        if !sections.iter().any(|name| name == required) {
            return AssValidationResult::Err {
                code: "INVALID_ASS",
                message: format!(
                    "ASS 缺少 [{}] 区块",
                    if required == "script info" {
                        "Script Info"
                    } else {
                        "Events"
                    }
                ),
            };
        }
    }
    AssValidationResult::Ok { text }
}

/// 清理用户提供的文件名，仅保留安全的基名（防止路径穿越与超长文件名）。
pub fn sanitize_base_name(file_name: &str) -> String {
    let base = match file_name.rfind(['/', '\\']) {
        Some(index) => &file_name[index + 1..],
        None => file_name,
    };
    let lower = base.to_lowercase();
    let mut stem = base;
    for extension in [".ass", ".ssa", ".sup", ".pgs"] {
        if lower.ends_with(extension) {
            stem = &base[..base.len() - extension.len()];
            break;
        }
    }
    let cleaned: String = stem
        .chars()
        .filter(|ch| {
            !ch.is_control() && !matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
        .collect();
    let clipped: String = cleaned.trim().chars().take(120).collect();
    let clipped = clipped.trim();
    if clipped.is_empty() {
        "subtitle".to_string()
    } else {
        clipped.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_ASS: &str = "\u{feff}[Script Info]
Title: sample
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Noto Sans CJK SC,52,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,60,60,60,1
Style: Vertical,@Noto Sans CJK SC,52,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,60,60,60,1
Style: Sign,Missing Font,40,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,60,60,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\fnMissing Font}hello
Dialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,0,,{\\fnArial}world
Dialogue: 0,0:00:03.00,0:00:04.00,Vertical,,0,0,0,,plain
";

    fn usage(fonts: &[AssFontUsage], vertical: bool, name: &str) -> AssFontUsage {
        fonts
            .iter()
            .find(|item| item.is_vertical == vertical && item.normalized_name == name)
            .unwrap_or_else(|| panic!("缺少字体 {vertical}:{name}"))
            .clone()
    }

    #[test]
    fn accepts_bom_and_normalizes_newlines() {
        let with_crlf = "\u{feff}[Script Info]\r\nTitle: x\r\n\r\n[Events]\r\n";
        let result = validate_ass_content(Some(with_crlf), 1024 * 1024);
        let text = result.ok_text().expect("应当通过校验");
        assert!(text.starts_with("[Script Info]"));
        assert!(!text.contains('\r'));
    }

    #[test]
    fn rejects_missing_sections_empty_and_oversized() {
        assert!(matches!(
            validate_ass_content(Some("[Events]\n"), 1024),
            AssValidationResult::Err {
                code: "INVALID_ASS",
                ..
            }
        ));
        assert!(matches!(
            validate_ass_content(Some("[Script Info]\n"), 1024),
            AssValidationResult::Err {
                code: "INVALID_ASS",
                ..
            }
        ));
        assert!(matches!(
            validate_ass_content(None, 1024),
            AssValidationResult::Err {
                code: "INVALID_BODY",
                ..
            }
        ));
        assert!(matches!(
            validate_ass_content(Some("   "), 1024),
            AssValidationResult::Err {
                code: "EMPTY_ASS",
                ..
            }
        ));
        let text = format!("[Script Info]\n{}\n[Events]\n", "#".repeat(200));
        assert!(matches!(
            validate_ass_content(Some(&text), 64),
            AssValidationResult::Err {
                code: "ASS_TOO_LARGE",
                ..
            }
        ));
    }

    #[test]
    fn sanitizes_base_names() {
        assert_eq!(sanitize_base_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_base_name("EP01.ass"), "EP01");
        assert_eq!(sanitize_base_name("a/b:c*?.ass"), "bc");
        assert_eq!(sanitize_base_name(""), "subtitle");
        assert_eq!(sanitize_base_name("EP01.SUP"), "EP01");
    }

    #[test]
    fn extracts_style_and_inline_fonts_with_vertical_flag() {
        let fonts = extract_ass_fonts(SAMPLE_ASS);
        let default = usage(&fonts, false, "Noto Sans CJK SC");
        assert_eq!(default.usages.styles, vec!["Default"]);
        let vertical = usage(&fonts, true, "Noto Sans CJK SC");
        assert_eq!(vertical.name, "@Noto Sans CJK SC");
        assert_eq!(vertical.usages.styles, vec!["Vertical"]);

        let missing = usage(&fonts, false, "Missing Font");
        assert_eq!(missing.usages.styles, vec!["Sign"]);
        assert_eq!(missing.usages.inline_count, 1);

        let arial = usage(&fonts, false, "Arial");
        assert!(arial.usages.styles.is_empty());
        assert_eq!(arial.usages.inline_count, 1);
    }

    #[test]
    fn counts_styles_once_and_inline_occurrences() {
        let ass = "[Script Info]\n[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,Target Font,40
Style: B,Target Font,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,{\\fnTarget Font}x
Dialogue: 0,0:00:01.00,0:00:02.00,B,,0,0,0,,{\\fnTarget Font}y
";
        let fonts = extract_ass_fonts(ass);
        assert_eq!(fonts.len(), 1);
        assert_eq!(fonts[0].usages.styles, vec!["A", "B"]);
        assert_eq!(fonts[0].usages.inline_count, 2);
    }

    #[test]
    fn fallback_only_replaces_missing_and_preserves_vertical_prefix() {
        let fonts = extract_ass_fonts(SAMPLE_ASS);
        let missing: Vec<AssFontUsage> = fonts
            .into_iter()
            .filter(|item| item.normalized_name == "Missing Font" || item.is_vertical)
            .collect();
        let patched = apply_fallback_fonts(SAMPLE_ASS, &missing, "Fallback Sans");
        assert!(patched.contains("Style: Sign,Fallback Sans,40,"));
        assert!(patched.contains("Style: Vertical,@Fallback Sans,52,"));
        assert!(patched.contains("{\\fnFallback Sans}hello"));
        assert!(patched.contains("{\\fnArial}world"));
        assert!(patched.contains("Style: Default,Noto Sans CJK SC,52,"));
        assert!(!SAMPLE_ASS.contains("Fallback"));
    }

    #[test]
    fn fallback_does_not_clobber_longer_font_names() {
        let ass = "[Script Info]\n[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,Arial,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,{\\fnArial Black}keep
Dialogue: 0,0:00:01.00,0:00:02.00,A,,0,0,0,,{\\fnArial}swap
";
        let fonts = extract_ass_fonts(ass);
        let only_arial: Vec<AssFontUsage> = fonts
            .into_iter()
            .filter(|item| item.name == "Arial")
            .collect();
        let patched = apply_fallback_fonts(ass, &only_arial, "FB");
        assert!(patched.contains("{\\fnArial Black}keep"));
        assert!(patched.contains("{\\fnFB}swap"));
    }

    #[test]
    fn supports_v4_styles_and_missing_format() {
        let ssa = "[Script Info]
ScriptType: v4.00

[V4 Styles]
Format: Name, Fontname, Fontsize, PrimaryColour
Style: SsaStyle,SSA Font,40,&H00FFFFFF

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,SsaStyle,,0,0,0,,hi
";
        let fonts = extract_ass_fonts(ssa);
        assert_eq!(fonts.len(), 1);
        assert_eq!(fonts[0].normalized_name, "SSA Font");
        assert_eq!(fonts[0].usages.styles, vec!["SsaStyle"]);
        let patched = apply_fallback_fonts(ssa, &fonts, "FB");
        assert!(patched.contains("Style: SsaStyle,FB,40,&H00FFFFFF"));

        let no_format = "[Script Info]\n[V4+ Styles]
Style: A,Arial,40,Extra,More Fields
[Events]
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi
";
        let fonts = extract_ass_fonts(no_format);
        assert_eq!(fonts.len(), 1);
        assert_eq!(fonts[0].normalized_name, "Arial");
        let patched = apply_fallback_fonts(no_format, &fonts, "FB");
        assert!(patched.contains("Style: A,FB,40,Extra,More Fields"));
    }

    #[test]
    fn parses_only_dialogue_override_blocks() {
        let ass = "[Script Info]
Title: {\\fn GhostScript}info

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Real Font,40

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn GhostComment}x
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn GhostInline}text \\fn GhostPlain
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,plain \\fn GhostPlain2
";
        let names: Vec<String> = extract_ass_fonts(ass)
            .into_iter()
            .map(|item| item.normalized_name)
            .collect();
        assert!(names.contains(&"Real Font".to_string()));
        assert!(names.contains(&"GhostInline".to_string()));
        for forbidden in ["GhostScript", "GhostComment", "GhostPlain", "GhostPlain2"] {
            assert!(
                !names.contains(&forbidden.to_string()),
                "不应解析 {forbidden}"
            );
        }
    }

    #[test]
    fn supports_whitespace_in_inline_font_and_ignores_plain_text() {
        let ass = "[Script Info]
[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Real Font,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn Arial }hello \\fn Arial
";
        let fonts = extract_ass_fonts(ass);
        assert!(fonts.iter().any(|item| item.normalized_name == "Arial"));
        let arial: Vec<AssFontUsage> = fonts
            .into_iter()
            .filter(|item| item.normalized_name == "Arial")
            .collect();
        let patched = apply_fallback_fonts(ass, &arial, "FB");
        assert!(patched.contains("{\\fnFB}hello"));
        assert!(patched.contains("hello \\fn Arial"));
    }

    #[test]
    fn fallback_replacement_is_single_pass() {
        let ass = "[Script Info]\n[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fnArial}hi
";
        let missing = vec![
            AssFontUsage {
                name: "Arial".into(),
                normalized_name: "Arial".into(),
                is_vertical: false,
                usages: FontUsages {
                    styles: vec!["Default".into()],
                    inline_count: 1,
                },
            },
            AssFontUsage {
                name: "@X".into(),
                normalized_name: "X".into(),
                is_vertical: true,
                usages: FontUsages::default(),
            },
        ];
        let patched = apply_fallback_fonts(ass, &missing, "X");
        assert!(patched.contains("{\\fnX}hi"));
        assert!(!patched.contains("@X"));
    }

    #[test]
    fn renames_styles_and_inline_but_not_plain_text() {
        let ass = "[Script Info]
Title: {\\fn Fancy Family}info

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Fancy Family,40
Style: Vertical,@Fancy Family,40
Style: Other,Keep Font,40

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fnFancy Family}comment
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn Fancy Family}hi \\fn Fancy Family
";
        let patched = rename_ass_fonts(
            ass,
            &[AssFontRename::new("Fancy Family", "Fancy Family Medium")],
        );
        assert!(patched.contains("Style: Default,Fancy Family Medium,40"));
        assert!(patched.contains("Style: Vertical,@Fancy Family Medium,40"));
        assert!(patched.contains("Style: Other,Keep Font,40"));
        assert!(patched.contains("{\\fnFancy Family Medium}hi \\fn Fancy Family"));
        assert!(patched.contains("{\\fnFancy Family}comment"));
        assert!(patched.contains("Title: {\\fn Fancy Family}info"));
        assert_eq!(rename_ass_fonts(ass, &[]), ass);
        assert_eq!(
            rename_ass_fonts(ass, &[AssFontRename::new("Ghost", "X")]),
            ass
        );
    }

    #[test]
    fn normalizes_style_color_trailing_ampersand_only() {
        let source = "[Script Info]
Title: &H00FFFFFF&

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour
Style: Default,Arial,20,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H80000000&

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\c&H0000FF&}hi
";
        let cleaned = normalize_style_colors(source);
        assert!(
            cleaned.contains("Style: Default,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000")
        );
        // 只清理样式区颜色列，Script Info 里的同形文本与内联标签必须原样保留。
        let style_line = cleaned
            .lines()
            .find(|line| line.trim_start().starts_with("Style:"))
            .expect("style line");
        assert!(!style_line.contains("&H00FFFFFF&"));
        assert!(!style_line.contains("&H00000000&"));
        assert!(cleaned.contains("Title: &H00FFFFFF&"));
        assert!(cleaned.contains("{\\c&H0000FF&}hi"));
        assert_eq!(normalize_style_colors(&cleaned), cleaned);
    }

    #[test]
    fn handles_lowercase_short_colors_and_leaves_non_color_columns() {
        let source = "[Script Info]
Title: &H00FFFFFF&

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour
Style: &HABCD&,Arial,20,&h0&,&h00ffffff&,&H80000000&,&H12345678&

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\c&H0000FF&}hi
";
        let cleaned = normalize_style_colors(source);
        assert!(cleaned.contains("Style: &HABCD&,Arial,20,&h0,&h00ffffff,&H80000000,&H12345678"));
        assert!(cleaned.contains("Style: &HABCD&"));
        assert!(cleaned.contains("{\\c&H0000FF&}hi"));
    }

    #[test]
    fn decodes_gb18030_and_strips_bom() {
        let (encoded, _, _) = encoding_rs::GB18030.encode("你好，字幕");
        let decoded = decode_ass_bytes(&encoded);
        assert_eq!(decoded, "你好，字幕");
        assert_eq!(
            decode_ass_bytes(b"\xef\xbb\xbf[Script Info]"),
            "\u{feff}[Script Info]"
        );
        assert_eq!(normalize_ass_text("\u{feff}a\r\nb"), "a\nb");
    }

    #[test]
    fn supports_cjk_font_names_vertical_prefix_and_inline_fallback() {
        let ass = r#"[Script Info]
Title: 中文字体

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: 正文,思源黑体 CN,40
Style: 竖排,@思源宋体,40
Style: 标题,微软雅黑,40

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,正文,,0,0,0,,{\an8\fn苹方-简}你好，{\fn@宋体测试\an8}世界
"#;
        let fonts = extract_ass_fonts(ass);
        assert_eq!(
            usage(&fonts, false, "思源黑体 CN").usages.styles,
            vec!["正文"]
        );
        let vertical = usage(&fonts, true, "思源宋体");
        assert_eq!(vertical.name, "@思源宋体");
        assert_eq!(vertical.usages.styles, vec!["竖排"]);
        assert_eq!(usage(&fonts, false, "微软雅黑").usages.styles, vec!["标题"]);
        assert_eq!(usage(&fonts, false, "苹方-简").usages.inline_count, 1);
        let inline_vertical = usage(&fonts, true, "宋体测试");
        assert_eq!(inline_vertical.name, "@宋体测试");
        assert_eq!(inline_vertical.usages.inline_count, 1);

        let patched = apply_fallback_fonts(ass, &fonts, "回退字体");
        assert!(patched.contains("Style: 正文,回退字体,40"));
        assert!(patched.contains("Style: 竖排,@回退字体,40"));
        assert!(patched.contains("Style: 标题,回退字体,40"));
        assert!(patched.contains("{\\an8\\fn回退字体}你好，{\\fn@回退字体\\an8}世界"));
    }

    #[test]
    fn normalizes_bom_mixed_crlf_and_cr_newlines_with_spaced_case_insensitive_sections() {
        let raw = "\u{feff}[ script info ] \r\nTitle: 测试\r\r[ v4+ STYLES ]\r\nFormat: Name, Fontname, Fontsize\rStyle: Default,宋体,40\r\n[ EvEnTs ]\rDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fn楷体}你好\r";
        let result = validate_ass_content(Some(raw), 1024 * 1024);
        let text = result.ok_text().expect("应当通过校验");
        assert!(!text.contains('\u{feff}'));
        assert!(!text.contains('\r'));
        assert!(text.starts_with("[ script info ]"));

        let fonts = extract_ass_fonts(raw);
        assert_eq!(usage(&fonts, false, "宋体").usages.styles, vec!["Default"]);
        assert_eq!(usage(&fonts, false, "楷体").usages.inline_count, 1);
        let patched = apply_fallback_fonts(raw, &fonts, "FB");
        assert!(patched.contains("Style: Default,FB,40"));
        assert!(patched.contains("{\\fnFB}你好"));
    }

    #[test]
    fn decodes_gb18030_ass_with_cjk_fonts_and_newlines() {
        let source = "[Script Info]\r\nTitle: 中文字幕𠀀\r\n[V4+ Styles]\r\nFormat: Name, Fontname, Fontsize\r\nStyle: 默认,黑体,40\r\n[Events]\r\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\nDialogue: 0,0:00:00.00,0:00:01.00,默认,,0,0,0,,{\\fn楷体}你好\r\n";
        let (encoded, _, had_errors) = encoding_rs::GB18030.encode(source);
        assert!(!had_errors);
        let decoded = decode_ass_bytes(&encoded);
        assert_eq!(decoded, source);
        let text = validate_ass_content(Some(&decoded), 1024 * 1024)
            .ok_text()
            .expect("GB18030 ASS 应当通过校验");
        assert!(!text.contains('\r'));
        let fonts = extract_ass_fonts(&decoded);
        assert_eq!(usage(&fonts, false, "黑体").usages.styles, vec!["默认"]);
        assert_eq!(usage(&fonts, false, "楷体").usages.inline_count, 1);
    }

    #[test]
    fn cleans_trailing_color_ampersands_in_lowercase_spaced_v4_plus_section() {
        let source = "[ script info ]\rTitle: &H00FFFFFF&\r\r[ v4+ styles ]\rStyle: Default,宋体,20,&H00FFFFFF&, &H000000FF&,&H00000000&,&H80000000&\r\r[Events]\rDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\c&H0000FF&}hi\r";
        let cleaned = normalize_style_colors(source);
        assert!(
            cleaned.contains("Style: Default,宋体,20,&H00FFFFFF,&H000000FF,&H00000000,&H80000000")
        );
        assert!(cleaned.contains("Title: &H00FFFFFF&"));
        assert!(cleaned.contains("{\\c&H0000FF&}hi"));
        assert!(!cleaned.contains('\r'));
        assert_eq!(normalize_style_colors(&cleaned), cleaned);
    }

    #[test]
    fn inline_fallback_preserves_other_override_tags_and_plain_text() {
        let ass = r#"[Script Info]
[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\an8}标题{\an8\fnArial\b1}上层{\fnArial Black\an8}另一行{\i1}Arial{\i0}
"#;
        let fonts = extract_ass_fonts(ass);
        assert_eq!(usage(&fonts, false, "Arial").usages.inline_count, 1);
        assert_eq!(usage(&fonts, false, "Arial Black").usages.inline_count, 1);
        let patched = apply_fallback_fonts(ass, &fonts, "FB");
        assert!(patched
            .contains("{\\an8}标题{\\an8\\fnFB\\b1}上层{\\fnFB\\an8}另一行{\\i1}Arial{\\i0}"));
        assert!(!patched.contains("{\\fnFB Black}"));
        assert!(!patched.contains("{\\anFB"));
    }
}
