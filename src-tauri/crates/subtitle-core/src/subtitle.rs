//! SRT 解析/格式化、SRT 清理与 SRT→ASS 转换的纯 Rust 实现。
//!
//! 该模块不依赖任何 GUI/运行时环境，便于 headless 单测与后续本机 HTTP MCP 直接复用。

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

/// 结构化字幕条目。时间单位均为毫秒。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrtCue {
    pub index: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

fn time_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^[ \t]*([0-9]{2,3}):([0-9]{2}):([0-9]{2})[.,]([0-9]{1,3})[ \t]*-->[ \t]*([0-9]{2,3}):([0-9]{2}):([0-9]{2})[.,]([0-9]{1,3})(?:[ \t]+X1:[0-9]+[ \t]+X2:[0-9]+[ \t]+Y1:[0-9]+[ \t]+Y2:[0-9]+)?[ \t]*$",
        )
        .expect("valid srt time regex")
    })
}

fn parse_time_parts(h: &str, m: &str, s: &str, ms: &str) -> Option<u64> {
    let h: u64 = h.parse().ok()?;
    let m: u64 = m.parse().ok()?;
    let s: u64 = s.parse().ok()?;
    if h > 999 || m > 59 || s > 59 {
        return None;
    }
    let ms_val: u64 = match ms.len() {
        1 => ms.parse::<u64>().ok()?.checked_mul(100)?,
        2 => ms.parse::<u64>().ok()?.checked_mul(10)?,
        3 => ms.parse::<u64>().ok()?,
        _ => return None,
    };
    let minutes = h.checked_mul(60)?.checked_add(m)?;
    let seconds = minutes.checked_mul(60)?.checked_add(s)?;
    seconds.checked_mul(1000)?.checked_add(ms_val)
}

/// 解析 SRT 文本为字幕条目列表。
///
/// - 自动去除 UTF-8 BOM，兼容 `\r\n` / `\r` / `\n`。
/// - 时间毫秒支持 `.` 与 `,` 分隔符，1–3 位毫秒按十进制小数位规范化。
/// - 支持多行正文，跳过无时间码或无正文的空块。
pub fn parse_srt(input: &str) -> Vec<SrtCue> {
    let without_bom = input.strip_prefix('\u{feff}').unwrap_or(input);
    let normalized = without_bom
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let mut blocks: Vec<Vec<&str>> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in trimmed.split('\n') {
        if line.trim().is_empty() {
            if !current.is_empty() {
                blocks.push(std::mem::take(&mut current));
            }
        } else {
            current.push(line);
        }
    }
    if !current.is_empty() {
        blocks.push(current);
    }

    let re = time_regex();
    let mut cues = Vec::new();
    for block in blocks {
        let mut time_idx = None;
        let mut captures = None;
        for (i, line) in block.iter().enumerate() {
            if let Some(caps) = re.captures(line) {
                time_idx = Some(i);
                captures = Some(caps);
                break;
            }
        }
        let (Some(time_idx), Some(caps)) = (time_idx, captures) else {
            continue;
        };

        let (Some(start_ms), Some(end_ms)) = (
            parse_time_parts(&caps[1], &caps[2], &caps[3], &caps[4]),
            parse_time_parts(&caps[5], &caps[6], &caps[7], &caps[8]),
        ) else {
            continue;
        };
        if end_ms < start_ms {
            continue;
        }

        let text_lines: Vec<&str> = block[time_idx + 1..]
            .iter()
            .map(|line| line.trim())
            .filter(|line| !line.is_empty())
            .collect();
        if text_lines.is_empty() {
            continue;
        }

        let index = if time_idx > 0 {
            block[..time_idx]
                .iter()
                .rev()
                .find_map(|line| line.trim().parse::<usize>().ok())
                .unwrap_or(cues.len() + 1)
        } else {
            cues.len() + 1
        };

        cues.push(SrtCue {
            index,
            start_ms,
            end_ms,
            text: text_lines.join("\n"),
        });
    }
    cues
}

pub fn format_srt_time(ms: u64) -> String {
    let h = ms / 3_600_000;
    let m = (ms % 3_600_000) / 60_000;
    let s = (ms % 60_000) / 1000;
    let milli = ms % 1000;
    format!("{h:02}:{m:02}:{s:02},{milli:03}")
}

/// 将字幕条目格式化为标准 SRT（重新编号 1..=N）。
pub fn format_srt(cues: &[SrtCue]) -> String {
    let mut out = String::new();
    for (i, cue) in cues.iter().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let text = cue.text.replace("\r\n", "\n").replace('\r', "\n");
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n",
            i + 1,
            format_srt_time(cue.start_ms),
            format_srt_time(cue.end_ms),
            text
        ));
    }
    out
}

/// SRT 清理选项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CleanSrtOptions {
    /// 仅移除高置信 SDH 音效/环境标注与纯音符符号，不删正常对白。
    #[serde(alias = "strip_sdh")]
    pub strip_sdh: bool,
    /// 显式开启时激进删除全部 `[...]`/`(...)` 括号内容。
    #[serde(alias = "strip_all_brackets")]
    pub strip_all_brackets: bool,
    /// 移除空 HTML 标签与常见 `<i>`/`<b>`/`<u>`/`<font>` 标签。
    #[serde(alias = "strip_html_tags")]
    pub strip_html_tags: bool,
    /// 移除混入 SRT 的 ASS 行内覆盖标签 `{\...}`。
    #[serde(alias = "strip_ass_override_tags")]
    pub strip_ass_override_tags: bool,
    /// 移除全大写说话人前缀（在剥离 HTML/ASS 标签之后执行）。
    #[serde(alias = "strip_speaker_labels")]
    pub strip_speaker_labels: bool,
    /// 合并行内多空格、去除行首尾空白和空行。
    #[serde(alias = "normalize_whitespace")]
    pub normalize_whitespace: bool,
    /// 清理后正文为空的字幕条直接剔除并重排编号。
    #[serde(alias = "drop_empty_cues")]
    pub drop_empty_cues: bool,
}

impl Default for CleanSrtOptions {
    fn default() -> Self {
        Self {
            strip_sdh: true,
            strip_all_brackets: false,
            strip_html_tags: true,
            strip_ass_override_tags: true,
            strip_speaker_labels: false,
            normalize_whitespace: true,
            drop_empty_cues: true,
        }
    }
}

/// SRT 清理结果（camelCase 序列化）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanSrtResult {
    pub srt: String,
    pub original_cue_count: usize,
    pub cleaned_cue_count: usize,
    pub removed_cue_count: usize,
    pub modified_cue_count: usize,
}

fn sdh_brackets_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[([^\[\]\n]*)\]|\(([^()\n]*)\)").expect("valid sdh regex"))
}

const SDH_CORE_WORDS: &[&str] = &[
    "music", "sigh", "sighs", "sighing", "laugh", "laughs", "laughing", "laughter", "chuckle",
    "chuckles", "giggle", "giggles", "applause", "clap", "claps", "clapping", "cheer", "cheers",
    "cheering", "cough", "coughs", "coughing", "groan", "groans", "groaning", "pant", "pants",
    "panting", "scream", "screams", "screaming", "whisper", "whispers", "whispering", "silence",
    "door", "doors", "phone", "telephone", "ring", "rings", "ringing", "ringtone", "footstep",
    "footsteps", "thud", "bang", "knock", "knocks", "knocking", "breath", "breathing", "gasp",
    "gasps", "gasping", "sob", "sobs", "sobbing", "crying", "cry", "sniff", "sniffles", "sniffing",
    "bell", "beep", "beeps", "static", "wind", "rain", "thunder", "dog", "dogs", "barking", "bark",
    "siren", "sirens", "gunshot", "gunshots", "explosion", "explosions", "crash", "crashes", "buzz",
    "buzzing", "hum", "humming", "exhale", "exhales", "inhale", "inhales", "slam", "slams",
    "closing", "opens", "opening", "closes", "heartbeat", "radio", "television", "tv",
];

const SDH_MODIFIER_WORDS: &[&str] = &[
    "soft", "softly", "loud", "loudly", "tense", "upbeat", "gentle", "gently", "distant",
    "muffled", "faint", "faintly", "heavy", "heavily", "slow", "slowly", "quick", "quickly",
    "sudden", "suddenly", "background", "bgm", "plays", "playing", "play", "starts", "start",
    "stops", "stop", "continues", "continuous", "in", "the", "and", "or", "with", "then", "as",
    "of", "on", "off", "a", "an", "to", "from", "outside", "inside", "overhead", "nearby",
    "repeated", "repeatedly", "low", "high", "eerie", "dramatic", "sad", "happy", "ominous",
    "light", "brief", "short", "long",
];

const SDH_ZH_PHRASES: &[&str] = &[
    "音乐", "背景音乐", "掌声", "掌声响起", "笑声", "叹气", "脚步声", "电话铃声", "铃声", "咳嗽",
    "呻吟", "尖叫", "低语", "抽泣", "哭泣", "沉默", "寂静", "开门声", "关门声", "敲门声", "呼吸",
    "喘息", "心跳", "雷声", "雨声", "风声", "狗叫", "爆炸", "枪声", "警笛", "音效", "音乐声",
];

fn is_sdh_annotation(inner: &str) -> bool {
    let trimmed = inner
        .trim()
        .trim_matches(|c: char| {
            c.is_whitespace() || matches!(c, '，' | '。' | '！' | '？' | '、' | '…' | '.' | '!' | '?')
        })
        .to_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    if SDH_ZH_PHRASES.contains(&trimmed.as_str()) {
        return true;
    }
    if !trimmed.is_ascii() {
        return false;
    }
    let tokens: Vec<&str> = trimmed
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|token| !token.is_empty())
        .collect();
    if tokens.is_empty() {
        return false;
    }
    let mut has_core = false;
    for token in tokens {
        if SDH_CORE_WORDS.contains(&token) {
            has_core = true;
        } else if !SDH_MODIFIER_WORDS.contains(&token) {
            return false;
        }
    }
    has_core
}

fn remove_sdh_bracket_annotations(line: &str) -> String {
    sdh_brackets_regex()
        .replace_all(line, |caps: &regex::Captures| {
            let inner = caps
                .get(1)
                .or_else(|| caps.get(2))
                .map(|m| m.as_str())
                .unwrap_or("");
            if is_sdh_annotation(inner) {
                String::new()
            } else {
                caps.get(0).map(|m| m.as_str().to_string()).unwrap_or_default()
            }
        })
        .into_owned()
}

fn remove_all_brackets(line: &str) -> String {
    sdh_brackets_regex().replace_all(line, "").into_owned()
}

fn is_pure_note_line(line: &str) -> bool {
    let mut has_note = false;
    for ch in line.chars() {
        if matches!(ch, '♪' | '♫' | '♬' | '♩') {
            has_note = true;
        } else if ch.is_whitespace()
            || ch.is_ascii_punctuation()
            || matches!(
                ch,
                '，' | '。' | '！' | '？' | '、' | '…' | '“' | '”' | '‘' | '’' | '（' | '）'
                    | '【' | '】' | '·' | '—'
            )
        {
        } else {
            return false;
        }
    }
    has_note
}

fn html_tags_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)</?(?:i|b|u|s|font|span)(?:\s[^<>]*)?>").expect("valid html tag regex")
    })
}

fn ass_override_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{\\[^{}\n]*\}").expect("valid ass override regex"))
}

fn inline_spaces_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[ \t]+").expect("valid spaces regex"))
}

const NON_SPEAKER_LABELS: &[&str] = &[
    "warning", "note", "tip", "don't", "dont", "can't", "cant", "reminder", "important",
    "caution", "danger", "info", "todo", "p.s.", "p.s", "ps", "attention", "example",
    "translation", "continued", "cont'd", "n.b.",
];

/// 移除行首全大写说话人前缀（如 `JOHN: `），排除常见非人名词条。
fn strip_speaker_prefix(line: &str) -> String {
    let trimmed_start = line.trim_start_matches([' ', '\t']);
    let leading_len = line.len() - trimmed_start.len();
    let Some(colon_idx) = trimmed_start.find(':') else {
        return line.to_string();
    };
    if colon_idx == 0 || colon_idx > 40 {
        return line.to_string();
    }
    let prefix = &trimmed_start[..colon_idx];
    let normalized_label = prefix.trim().to_lowercase().replace('’', "'");
    if NON_SPEAKER_LABELS.contains(&normalized_label.as_str()) {
        return line.to_string();
    }
    let after_colon = &trimmed_start[colon_idx + 1..];
    if !after_colon.is_empty() && !after_colon.starts_with([' ', '\t']) {
        return line.to_string();
    }
    let has_upper = prefix.chars().any(|c| c.is_ascii_uppercase());
    let valid_prefix = has_upper
        && prefix.chars().all(|c| {
            c.is_ascii_uppercase() || c.is_ascii_digit() || matches!(c, ' ' | '\t' | '.' | '\'' | '&' | '-' | '_')
        });
    if !valid_prefix {
        return line.to_string();
    }
    let rest = after_colon.trim_start_matches([' ', '\t']);
    format!("{}{}", &line[..leading_len], rest)
}

fn clean_cue_text(text: &str, options: &CleanSrtOptions) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = normalized.split('\n').map(str::to_string).collect();

    if options.strip_html_tags {
        lines = lines
            .into_iter()
            .map(|line| html_tags_regex().replace_all(&line, "").into_owned())
            .collect();
    }

    if options.strip_ass_override_tags {
        lines = lines
            .into_iter()
            .map(|line| ass_override_regex().replace_all(&line, "").into_owned())
            .collect();
    }

    if options.strip_sdh || options.strip_all_brackets {
        lines = lines
            .into_iter()
            .filter_map(|line| {
                let line = if options.strip_all_brackets {
                    remove_all_brackets(&line)
                } else {
                    remove_sdh_bracket_annotations(&line)
                };
                if options.strip_sdh && is_pure_note_line(&line) {
                    return None;
                }
                Some(line)
            })
            .collect();
    }

    if options.strip_speaker_labels {
        lines = lines.into_iter().map(|line| strip_speaker_prefix(&line)).collect();
    }

    if options.normalize_whitespace {
        lines = lines
            .into_iter()
            .map(|line| {
                let collapsed = inline_spaces_regex().replace_all(line.trim(), " ");
                collapsed.trim().to_string()
            })
            .filter(|line| !line.is_empty())
            .collect();
    }

    lines.join("\n")
}

/// 清理 SRT 文本并返回清理后的 SRT 与统计信息。
pub fn clean_srt(input: &str, options: &CleanSrtOptions) -> CleanSrtResult {
    let cues = parse_srt(input);
    let original_cue_count = cues.len();
    let mut cleaned: Vec<SrtCue> = Vec::with_capacity(cues.len());
    let mut modified_cue_count = 0usize;

    for cue in cues {
        let cleaned_text = clean_cue_text(&cue.text, options);
        let is_empty = cleaned_text.trim().is_empty();
        if is_empty && options.drop_empty_cues {
            continue;
        }
        if cleaned_text != cue.text {
            modified_cue_count += 1;
        }
        cleaned.push(SrtCue {
            index: cue.index,
            start_ms: cue.start_ms,
            end_ms: cue.end_ms,
            text: cleaned_text,
        });
    }

    let cleaned_cue_count = cleaned.len();
    let srt = format_srt(&cleaned);
    CleanSrtResult {
        srt,
        original_cue_count,
        cleaned_cue_count,
        removed_cue_count: original_cue_count.saturating_sub(cleaned_cue_count),
        modified_cue_count,
    }
}

/// SRT→ASS 转换选项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SrtToAssOptions {
    pub title: Option<String>,
    pub play_res_x: u32,
    pub play_res_y: u32,
    pub primary_font: String,
    pub primary_font_size: u32,
    pub secondary_font: Option<String>,
    pub secondary_font_size: Option<u32>,
    pub primary_color: String,
    /// 次要语言字幕（Secondary 样式）的主色；缺省复用 `primary_color`。
    pub secondary_color: Option<String>,
    pub outline_color: String,
    /// 次要语言字幕（Secondary 样式）的描边颜色；缺省复用 `outline_color`。
    pub secondary_outline_color: Option<String>,
    pub back_color: String,
    pub outline: f32,
    /// 次要语言字幕（Secondary 样式）的描边宽度；缺省复用 `outline`。
    pub secondary_outline: Option<f32>,
    pub shadow: f32,
    /// 次要语言字幕（Secondary 样式）的阴影；缺省复用 `shadow`。
    pub secondary_shadow: Option<f32>,
    pub primary_bold: bool,
    pub primary_italic: bool,
    /// 次要语言字幕（Secondary 样式）的粗体；缺省复用 `primary_bold`。
    pub secondary_bold: Option<bool>,
    /// 次要语言字幕（Secondary 样式）的斜体；缺省复用 `primary_italic`。
    pub secondary_italic: Option<bool>,
    pub margin_l: u32,
    pub margin_r: u32,
    pub margin_v: u32,
    pub alignment: u8,
    pub encoding: u32,
    pub bilingual_split: bool,
}

impl Default for SrtToAssOptions {
    fn default() -> Self {
        Self {
            title: Some("Subtitle Master".to_string()),
            play_res_x: 1920,
            play_res_y: 1080,
            primary_font: "Microsoft YaHei".to_string(),
            primary_font_size: 64,
            secondary_font: None,
            secondary_font_size: None,
            primary_color: "&H00FFFFFF".to_string(),
            secondary_color: None,
            outline_color: "&H00000000".to_string(),
            secondary_outline_color: None,
            back_color: "&H80000000".to_string(),
            outline: 2.5,
            secondary_outline: None,
            shadow: 1.0,
            secondary_shadow: None,
            primary_bold: false,
            primary_italic: false,
            secondary_bold: None,
            secondary_italic: None,
            margin_l: 20,
            margin_r: 20,
            margin_v: 42,
            alignment: 2,
            encoding: 1,
            bilingual_split: false,
        }
    }
}

/// SRT→ASS 转换结果（camelCase 序列化）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SrtToAssResult {
    pub ass: String,
    pub cue_count: usize,
    pub dialogue_count: usize,
    pub fonts_used: Vec<String>,
}

/// 将毫秒格式化为 ASS 厘秒总数（四舍五入，不发生加法溢出）。
fn ms_to_ass_centiseconds(ms: u64) -> u64 {
    let extra = if ms % 10 >= 5 { 1 } else { 0 };
    ms / 10 + extra
}

/// 将厘秒总数格式化为 ASS 时间 `H:MM:SS.cc`。
fn format_ass_time_from_cs(total_cs: u64) -> String {
    let h = total_cs / 360_000;
    let mn = (total_cs % 360_000) / 6000;
    let s = (total_cs % 6000) / 100;
    let c = total_cs % 100;
    format!("{h}:{mn:02}:{s:02}.{c:02}")
}

/// 将毫秒格式化为 ASS 时间 `H:MM:SS.cc`（centiseconds，四舍五入且不越界）。
pub fn format_ass_time(ms: u64) -> String {
    format_ass_time_from_cs(ms_to_ass_centiseconds(ms))
}

/// 单行字段安全清洗：控制字符与换行归一为空格，防止破坏 ASS 节结构。
fn sanitize_single_line(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}') {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn sanitize_title(title: Option<&str>) -> String {
    let cleaned = title.map(sanitize_single_line).unwrap_or_default();
    if cleaned.is_empty() {
        "Subtitle Master".to_string()
    } else {
        cleaned
    }
}

fn sanitize_font(font: &str, fallback: &str) -> String {
    let cleaned: String = sanitize_single_line(font)
        .chars()
        .map(|c| if c == ',' { ' ' } else { c })
        .collect();
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

/// 校验并规范化 ASS 颜色（`&HAABBGGRR` / `#RRGGBB`），非法时回退默认值。
fn sanitize_ass_color(input: &str, fallback: &str) -> String {
    let fallback_norm = normalize_color_checked(fallback)
        .unwrap_or_else(|| "&H00FFFFFF".to_string());
    let trimmed = input.trim();
    normalize_color_checked(trimmed).unwrap_or(fallback_norm)
}

fn normalize_color_checked(input: &str) -> Option<String> {
    if let Some(rest) = input
        .strip_prefix("&H")
        .or_else(|| input.strip_prefix("&h"))
    {
        let hex = rest.strip_suffix('&').unwrap_or(rest);
        if !(1..=8).contains(&hex.len()) || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let upper = hex.to_ascii_uppercase();
        let padded = format!("{upper:0>8}");
        return Some(format!("&H{padded}"));
    }
    if let Some(hex) = input.strip_prefix('#') {
        if hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
            let r = &hex[0..2];
            let g = &hex[2..4];
            let b = &hex[4..6];
            return Some(format!("&H00{}{}{}", b.to_ascii_uppercase(), g.to_ascii_uppercase(), r.to_ascii_uppercase()));
        }
        return None;
    }
    if (6..=8).contains(&input.len()) && input.chars().all(|c| c.is_ascii_hexdigit()) {
        let upper = input.to_ascii_uppercase();
        return Some(format!("&H{upper:0>8}"));
    }
    None
}

fn sanitize_size(value: u32, min: u32, max: u32) -> u32 {
    value.clamp(min, max)
}

fn sanitize_float(value: f32, fallback: f32, min: f32, max: f32) -> f32 {
    if value.is_finite() {
        value.clamp(min, max)
    } else {
        fallback
    }
}

/// 纯文本 → ASS 对话文本：
/// - 剥离 `\0`；
/// - 字面 `{` / `}` 替换为安全括号，避免形成覆盖标签；
/// - 字面 `\N` / `\n` / `\h` 在反斜杠与字母间插入零宽空格，避免被 libass 解释；
/// - 仅将真实换行符转为 `\N`。
fn escape_ass_text(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let cleaned: Vec<char> = normalized.chars().filter(|&ch| ch != '\0').collect();
    let mut out = String::with_capacity(normalized.len());
    let mut i = 0usize;
    while i < cleaned.len() {
        let ch = cleaned[i];
        match ch {
            '{' => out.push('('),
            '}' => out.push(')'),
            '\n' => out.push_str("\\N"),
            '\\' => {
                if i + 1 < cleaned.len() && matches!(cleaned[i + 1], 'N' | 'n' | 'h') {
                    out.push('\\');
                    out.push('\u{200B}');
                    out.push(cleaned[i + 1]);
                    i += 1;
                } else {
                    out.push('\\');
                }
            }
            _ => out.push(ch),
        }
        i += 1;
    }
    out
}

struct AssStyleSpec<'a> {
    name: &'a str,
    font: &'a str,
    size: u32,
    primary_color: &'a str,
    outline_color: &'a str,
    back_color: &'a str,
    bold: bool,
    italic: bool,
    outline: f32,
    shadow: f32,
    alignment: u8,
    margin_l: u32,
    margin_r: u32,
    margin_v: u32,
    encoding: u32,
}

fn style_line(spec: &AssStyleSpec<'_>) -> String {
    let bold = if spec.bold { -1 } else { 0 };
    let italic = if spec.italic { -1 } else { 0 };
    format!(
        "Style: {name},{font},{size},{primary_color},{primary_color},{outline_color},{back_color},{bold},{italic},0,0,100,100,0,0,1,{outline},{shadow},{alignment},{margin_l},{margin_r},{margin_v},{encoding}",
        name = spec.name,
        font = spec.font,
        size = spec.size,
        primary_color = spec.primary_color,
        outline_color = spec.outline_color,
        back_color = spec.back_color,
        bold = bold,
        italic = italic,
        outline = spec.outline,
        shadow = spec.shadow,
        alignment = spec.alignment,
        margin_l = spec.margin_l,
        margin_r = spec.margin_r,
        margin_v = spec.margin_v,
        encoding = spec.encoding,
    )
}

/// CJK 字符判定：汉字（含扩展区）、假名、谚文、注音等。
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

/// 外语行：不含 CJK，且至少包含一个非 CJK 字母字符（纯标点/符号/数字不算外语行）。
fn contains_foreign_letter(text: &str) -> bool {
    !contains_cjk(text)
        && text
            .chars()
            .any(|ch| ch.is_alphabetic() && !is_cjk_char(ch))
}

/// 仅当同时存在 CJK 行与外语行时视为双语字幕条，避免纯中文/纯外语多行字幕被拆成 Secondary。
fn is_bilingual_lines(lines: &[&str]) -> bool {
    if lines.len() < 2 {
        return false;
    }
    let has_cjk = lines.iter().any(|line| contains_cjk(line));
    let has_foreign = lines.iter().any(|line| contains_foreign_letter(line));
    has_cjk && has_foreign
}

/// 将 SRT 文本转换为 ASS 文本。
pub fn srt_to_ass(input: &str, options: &SrtToAssOptions) -> SrtToAssResult {
    let cues = parse_srt(input);
    let cue_count = cues.len();

    let title = sanitize_title(options.title.as_deref());
    let default_opts = SrtToAssOptions::default();
    // 允许 384x288 等小画幅预设原样写入，同时防止 0 与超大值溢出。
    let res_x = options.play_res_x.clamp(240, 7680);
    let res_y = options.play_res_y.clamp(240, 7680);
    let primary_font = sanitize_font(&options.primary_font, "Microsoft YaHei");
    let primary_size = sanitize_size(options.primary_font_size, 8, 300);

    let secondary_font = options
        .secondary_font
        .as_deref()
        .map(|f| sanitize_font(f, &primary_font))
        .unwrap_or_else(|| primary_font.clone());
    let secondary_size = sanitize_size(
        options.secondary_font_size.unwrap_or(primary_size),
        8,
        300,
    );
    let include_secondary_style = options.bilingual_split
        || options.secondary_font.is_some()
        || options.secondary_font_size.is_some();

    let primary_color = sanitize_ass_color(&options.primary_color, "&H00FFFFFF");
    let secondary_color = options
        .secondary_color
        .as_deref()
        .map(|color| sanitize_ass_color(color, &primary_color))
        .unwrap_or_else(|| primary_color.clone());
    let outline_color = sanitize_ass_color(&options.outline_color, "&H00000000");
    let secondary_outline_color = options
        .secondary_outline_color
        .as_deref()
        .map(|color| sanitize_ass_color(color, &outline_color))
        .unwrap_or_else(|| outline_color.clone());
    let back_color = sanitize_ass_color(&options.back_color, "&H80000000");
    let outline = sanitize_float(options.outline, default_opts.outline, 0.0, 20.0);
    let secondary_outline = sanitize_float(
        options.secondary_outline.unwrap_or(outline),
        outline,
        0.0,
        20.0,
    );
    let shadow = sanitize_float(options.shadow, default_opts.shadow, 0.0, 20.0);
    let secondary_shadow = sanitize_float(
        options.secondary_shadow.unwrap_or(shadow),
        shadow,
        0.0,
        20.0,
    );
    let secondary_bold = options.secondary_bold.unwrap_or(options.primary_bold);
    let secondary_italic = options.secondary_italic.unwrap_or(options.primary_italic);
    let margin_v = options.margin_v.min(res_y / 2);
    let alignment = if (1..=9).contains(&options.alignment) {
        options.alignment
    } else {
        default_opts.alignment
    };

    let mut ass = String::new();
    ass.push_str("[Script Info]\n");
    ass.push_str(&format!("Title: {title}\n"));
    ass.push_str("ScriptType: v4.00+\n");
    ass.push_str("WrapStyle: 0\n");
    ass.push_str("ScaledBorderAndShadow: no\n");
    ass.push_str("YCbCr Matrix: TV.601\n");
    ass.push_str(&format!("PlayResX: {res_x}\n"));
    ass.push_str(&format!("PlayResY: {res_y}\n\n"));

    ass.push_str("[V4+ Styles]\n");
    ass.push_str("Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n");
    ass.push_str(&style_line(&AssStyleSpec {
        name: "Default",
        font: &primary_font,
        size: primary_size,
        primary_color: &primary_color,
        outline_color: &outline_color,
        back_color: &back_color,
        bold: options.primary_bold,
        italic: options.primary_italic,
        outline,
        shadow,
        alignment,
        margin_l: options.margin_l,
        margin_r: options.margin_r,
        margin_v,
        encoding: options.encoding,
    }));
    ass.push('\n');
    if include_secondary_style {
        ass.push_str(&style_line(&AssStyleSpec {
            name: "Secondary",
            font: &secondary_font,
            size: secondary_size,
            primary_color: &secondary_color,
            outline_color: &secondary_outline_color,
            back_color: &back_color,
            bold: secondary_bold,
            italic: secondary_italic,
            outline: secondary_outline,
            shadow: secondary_shadow,
            alignment,
            margin_l: options.margin_l,
            margin_r: options.margin_r,
            margin_v,
            encoding: options.encoding,
        }));
        ass.push('\n');
    }
    ass.push('\n');

    ass.push_str("[Events]\n");
    ass.push_str("Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n");

    let mut dialogue_count = 0usize;
    let mut fonts_used: Vec<String> = Vec::new();
    let mut push_font = |font: &str| {
        if !fonts_used.iter().any(|f| f == font) {
            fonts_used.push(font.to_string());
        }
    };

    for cue in &cues {
        let start_cs = ms_to_ass_centiseconds(cue.start_ms);
        let mut end_cs = ms_to_ass_centiseconds(cue.end_ms);
        if end_cs <= start_cs {
            end_cs = start_cs.saturating_add(1);
        }
        let start = format_ass_time_from_cs(start_cs);
        let end = format_ass_time_from_cs(end_cs);
        let lines: Vec<&str> = cue
            .text
            .split('\n')
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }

        if options.bilingual_split && is_bilingual_lines(&lines) {
            // 所有 CJK 行保留原顺序归入 Default，所有非 CJK 行归入 Secondary。
            let cjk_text = lines
                .iter()
                .filter(|line| contains_cjk(line))
                .map(|line| escape_ass_text(line))
                .collect::<Vec<_>>()
                .join("\\N");
            ass.push_str(&format!(
                "Dialogue: 0,{start},{end},Default,,0,0,0,,{cjk_text}\n"
            ));
            dialogue_count += 1;
            push_font(&primary_font);

            let foreign_text = lines
                .iter()
                .filter(|line| !contains_cjk(line))
                .map(|line| escape_ass_text(line))
                .collect::<Vec<_>>()
                .join("\\N");
            ass.push_str(&format!(
                "Dialogue: 0,{start},{end},Secondary,,0,0,0,,{foreign_text}\n"
            ));
            dialogue_count += 1;
            push_font(&secondary_font);
        } else {
            let text = lines
                .iter()
                .map(|l| escape_ass_text(l))
                .collect::<Vec<_>>()
                .join("\\N");
            ass.push_str(&format!(
                "Dialogue: 0,{start},{end},Default,,0,0,0,,{text}\n"
            ));
            dialogue_count += 1;
            push_font(&primary_font);
        }
    }

    SrtToAssResult {
        ass,
        cue_count,
        dialogue_count,
        fonts_used,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_srt_handles_bom_crlf_dot_ms_and_multiline() {
        let input = "\u{feff}1\r\n00:00:01.5 --> 00:00:02,050\r\nHello\r\nWorld\r\n\r\n2\r\n00:00:03,001 --> 00:00:04.999\r\nSecond line\r\n";
        let cues = parse_srt(input);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].index, 1);
        assert_eq!(cues[0].start_ms, 1500);
        assert_eq!(cues[0].end_ms, 2050);
        assert_eq!(cues[0].text, "Hello\nWorld");
        assert_eq!(cues[1].start_ms, 3001);
        assert_eq!(cues[1].end_ms, 4999);
        assert_eq!(cues[1].text, "Second line");
    }

    #[test]
    fn parse_srt_skips_empty_and_invalid_blocks() {
        let input = "\n\nnot a cue\n\n1\n00:00:00,000 --> 00:00:01,000\n\n2\n00:00:02,000 --> 00:00:03,000\nValid\n";
        let cues = parse_srt(input);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].index, 2);
        assert_eq!(cues[0].text, "Valid");
    }

    #[test]
    fn parse_srt_rejects_invalid_timestamps_and_accepts_coordinates() {
        let rejected = [
            // 4 位毫秒
            "1\n00:00:01,0000 --> 00:00:02,000\nA\n",
            // 超过 999 小时
            "1\n1000:00:00,000 --> 1000:00:01,000\nA\n",
            // 分 >= 60
            "1\n00:60:00,000 --> 00:61:00,000\nA\n",
            // 秒 >= 60
            "1\n00:00:60,000 --> 00:00:61,000\nA\n",
            // 非 ASCII 数字
            "1\n٠٠:٠٠:٠١,٠٠٠ --> ٠٠:٠٠:٠٢,٠٠٠\nA\n",
            // 逆序条目
            "1\n00:00:05,000 --> 00:00:04,000\nA\n",
            // 行尾垃圾
            "1\n00:00:01,000 --> 00:00:02,000 trailing\nA\n",
            // 小时仅 1 位
            "1\n0:00:01,000 --> 0:00:02,000\nA\n",
        ];
        for input in rejected {
            assert!(parse_srt(input).is_empty(), "should reject: {input:?}");
        }

        let with_coords =
            "1\n00:00:01,000 --> 00:00:02,500 X1:0 X2:100 Y1:0 Y2:100\nGood\n";
        let cues = parse_srt(with_coords);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].start_ms, 1000);
        assert_eq!(cues[0].end_ms, 2500);
        assert_eq!(cues[0].text, "Good");
    }

    #[test]
    fn format_srt_renumbers_and_formats_time() {
        let cues = vec![
            SrtCue { index: 99, start_ms: 3_723_004, end_ms: 3_723_999, text: "A\nB".to_string() },
            SrtCue { index: 5, start_ms: 0, end_ms: 61_000, text: "C".to_string() },
        ];
        let srt = format_srt(&cues);
        assert!(srt.starts_with("1\n01:02:03,004 --> 01:02:03,999\nA\nB\n\n2\n00:00:00,000 --> 00:01:01,000\nC\n"));
    }

    #[test]
    fn clean_srt_removes_sdh_html_ass_and_drops_empty() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\nJOHN: [music] <i>Hello</i>   world {\\an8}\n\n2\n00:00:03,000 --> 00:00:04,000\n<font color=\"#fff\">♪</font> (laughs)\n\n3\n00:00:05,000 --> 00:00:06,000\nKeep <b>this</b>\n";
        let options = CleanSrtOptions {
            strip_speaker_labels: true,
            ..Default::default()
        };
        let result = clean_srt(input, &options);
        assert_eq!(result.original_cue_count, 3);
        assert_eq!(result.cleaned_cue_count, 2);
        assert_eq!(result.removed_cue_count, 1);
        assert_eq!(result.modified_cue_count, 2);
        assert!(result.srt.contains("1\n00:00:01,000 --> 00:00:02,000\nHello world\n"));
        assert!(result.srt.contains("2\n00:00:05,000 --> 00:00:06,000\nKeep this\n"));
        assert!(!result.srt.contains("laughs"));
        assert!(!result.srt.contains("music"));
    }

    #[test]
    fn clean_srt_default_preserves_normal_dialogue_and_lyrics() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\nI (really) mean it.\n\n2\n00:00:03,000 --> 00:00:04,000\n[别开门]\n\n3\n00:00:05,000 --> 00:00:06,000\n♪ Keep singing\n\n4\n00:00:07,000 --> 00:00:08,000\n[开门！]\n\n5\n00:00:09,000 --> 00:00:10,000\n[door opens] (music) [别开门] [电话铃声]\n";
        let result = clean_srt(input, &CleanSrtOptions::default());
        assert_eq!(result.original_cue_count, 5);
        assert_eq!(result.cleaned_cue_count, 5);
        assert_eq!(result.removed_cue_count, 0);
        assert!(result.srt.contains("1\n00:00:01,000 --> 00:00:02,000\nI (really) mean it.\n"));
        assert!(result.srt.contains("2\n00:00:03,000 --> 00:00:04,000\n[别开门]\n"));
        assert!(result.srt.contains("3\n00:00:05,000 --> 00:00:06,000\n♪ Keep singing\n"));
        assert!(result.srt.contains("4\n00:00:07,000 --> 00:00:08,000\n[开门！]\n"));
        assert!(result.srt.contains("5\n00:00:09,000 --> 00:00:10,000\n[别开门]\n"));
        assert!(!result.srt.contains("door opens"));
        assert!(!result.srt.contains("music"));
        assert!(!result.srt.contains("电话铃声"));
    }

    #[test]
    fn clean_srt_strips_tags_before_sdh_and_brackets() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\n<font color=\"rgb(255,0,0)\">[music]</font> <i>{\\an8}</i>[music] Hello\n";
        let result = clean_srt(input, &CleanSrtOptions::default());
        assert!(result.srt.contains("1\n00:00:01,000 --> 00:00:02,000\nHello\n"));
        assert_eq!(result.modified_cue_count, 1);
    }

    #[test]
    fn clean_srt_strip_all_brackets_removes_normal_parentheses_and_brackets() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\nI (really) mean it [别开门]\n";
        let options = CleanSrtOptions {
            strip_all_brackets: true,
            ..Default::default()
        };
        let result = clean_srt(input, &options);
        assert!(result.srt.contains("I mean it"));
        assert!(!result.srt.contains("really"));
        assert!(!result.srt.contains("别开门"));
    }

    #[test]
    fn clean_srt_speaker_labels_run_after_tags_and_exclude_non_names() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\n<i>JOHN:</i> Hello\n\n2\n00:00:03,000 --> 00:00:04,000\nWARNING: Careful\n\n3\n00:00:05,000 --> 00:00:06,000\nNOTE: remember\n\n4\n00:00:07,000 --> 00:00:08,000\nDON'T: do it\n\n5\n00:00:09,000 --> 00:00:10,000\nCAN'T: stop\n";
        let options = CleanSrtOptions {
            strip_speaker_labels: true,
            ..Default::default()
        };
        let result = clean_srt(input, &options);
        assert!(result.srt.contains("Hello"));
        assert!(!result.srt.contains("JOHN"));
        assert!(result.srt.contains("WARNING: Careful"));
        assert!(result.srt.contains("NOTE: remember"));
        assert!(result.srt.contains("DON'T: do it"));
        assert!(result.srt.contains("CAN'T: stop"));

        let default_result = clean_srt(input, &CleanSrtOptions::default());
        assert!(default_result.srt.contains("JOHN: Hello"));
    }

    #[test]
    fn clean_srt_can_disable_rules() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\n<i>[music]</i>  text\n";
        let options = CleanSrtOptions {
            strip_sdh: false,
            strip_all_brackets: false,
            strip_html_tags: false,
            strip_ass_override_tags: false,
            strip_speaker_labels: false,
            normalize_whitespace: false,
            drop_empty_cues: false,
        };
        let result = clean_srt(input, &options);
        assert_eq!(result.cleaned_cue_count, 1);
        assert_eq!(result.modified_cue_count, 0);
        assert!(result.srt.contains("<i>[music]</i>  text"));
    }

    #[test]
    fn clean_srt_keeps_empty_cue_when_drop_disabled() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\n(music)\n\n2\n00:00:03,000 --> 00:00:04,000\nHello\n";
        let options = CleanSrtOptions { drop_empty_cues: false, ..Default::default() };
        let result = clean_srt(input, &options);
        assert_eq!(result.cleaned_cue_count, 2);
        assert_eq!(result.removed_cue_count, 0);
        assert_eq!(result.modified_cue_count, 1);
        assert!(result.srt.contains("1\n00:00:01,000 --> 00:00:02,000\n\n\n2\n"));
    }

    #[test]
    fn clean_srt_options_deserialize_with_defaults_camel_and_snake() {
        let camel: CleanSrtOptions = serde_json::from_str(r#"{"stripSdh":false}"#).unwrap();
        assert!(!camel.strip_sdh);
        assert!(camel.strip_html_tags);
        assert!(camel.drop_empty_cues);
        assert!(!camel.strip_all_brackets);
        assert!(!camel.strip_speaker_labels);
        let snake: CleanSrtOptions = serde_json::from_str(r#"{"strip_sdh":false}"#).unwrap();
        assert!(!snake.strip_sdh);
        let empty: CleanSrtOptions = serde_json::from_str("{}").unwrap();
        assert!(empty.strip_sdh && empty.normalize_whitespace);
        let explicit: CleanSrtOptions =
            serde_json::from_str(r#"{"stripAllBrackets":true,"stripSpeakerLabels":true}"#)
                .unwrap();
        assert!(explicit.strip_all_brackets && explicit.strip_speaker_labels);
    }

    #[test]
    fn ass_time_rounds_and_handles_boundaries() {
        assert_eq!(format_ass_time(0), "0:00:00.00");
        assert_eq!(format_ass_time(999), "0:00:01.00");
        assert_eq!(format_ass_time(994), "0:00:00.99");
        assert_eq!(format_ass_time(995), "0:00:01.00");
        assert_eq!(format_ass_time(3_600_000), "1:00:00.00");
        assert_eq!(format_ass_time(u64::MAX), format_ass_time(u64::MAX));
    }

    #[test]
    fn srt_to_ass_single_language_default_output() {
        let input = "1\n00:00:01,005 --> 00:00:02,999\nHello\nWorld\n";
        let result = srt_to_ass(input, &SrtToAssOptions::default());
        assert_eq!(result.cue_count, 1);
        assert_eq!(result.dialogue_count, 1);
        assert_eq!(result.fonts_used, vec!["Microsoft YaHei".to_string()]);
        assert!(result.ass.contains("[Script Info]"));
        assert!(result.ass.contains("Title: Subtitle Master"));
        assert!(result.ass.contains("PlayResX: 1920"));
        assert!(result.ass.contains("Style: Default,Microsoft YaHei,64,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,"));
        assert!(!result.ass.contains("Style: Secondary"));
        assert!(result.ass.contains("Dialogue: 0,0:00:01.01,0:00:03.00,Default,,0,0,0,,Hello\\NWorld"));
    }

    #[test]
    fn srt_to_ass_play_res_preserves_288_defaults_1080p_and_clamps_zero() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";

        let default_result = srt_to_ass(input, &SrtToAssOptions::default());
        assert!(default_result
            .ass
            .contains("PlayResX: 1920\nPlayResY: 1080\n"));

        let small = SrtToAssOptions {
            play_res_x: 384,
            play_res_y: 288,
            ..Default::default()
        };
        assert!(srt_to_ass(input, &small)
            .ass
            .contains("PlayResX: 384\nPlayResY: 288\n"));

        let zero = SrtToAssOptions {
            play_res_x: 0,
            play_res_y: 0,
            ..Default::default()
        };
        assert!(srt_to_ass(input, &zero)
            .ass
            .contains("PlayResX: 240\nPlayResY: 240\n"));
    }

    #[test]
    fn srt_to_ass_bilingual_split_outputs_secondary_style_and_fonts() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\n中文行\nEnglish line\nMore\n";
        let options = SrtToAssOptions {
            bilingual_split: true,
            secondary_font: Some("Roboto".to_string()),
            secondary_font_size: Some(40),
            ..Default::default()
        };
        let result = srt_to_ass(input, &options);
        assert_eq!(result.cue_count, 1);
        assert_eq!(result.dialogue_count, 2);
        assert_eq!(result.fonts_used, vec!["Microsoft YaHei".to_string(), "Roboto".to_string()]);
        assert!(result.ass.contains("Style: Secondary,Roboto,40,"));
        assert!(result.ass.contains("Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,中文行"));
        assert!(result.ass.contains("Dialogue: 0,0:00:01.00,0:00:02.00,Secondary,,0,0,0,,English line\\NMore"));
    }

    #[test]
    fn srt_to_ass_sanitizes_injection_and_invalid_fields() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\nLine1\nLine2\n";
        let options = SrtToAssOptions {
            title: Some("Bad\n[V4+ Styles]\nStyle: Evil".to_string()),
            primary_font: "Font,Name\nInjected".to_string(),
            primary_color: "&HFFFFFF\nEvil".to_string(),
            outline: -5.0,
            shadow: f32::NAN,
            alignment: 99,
            ..Default::default()
        };
        let result = srt_to_ass(input, &options);
        assert_eq!(
            result.ass.lines().filter(|l| *l == "[V4+ Styles]").count(),
            1
        );
        assert_eq!(result.ass.lines().filter(|l| l.starts_with("Style: ")).count(), 1);
        assert!(result.ass.contains("Title: Bad [V4+ Styles] Style: Evil\n"));
        assert!(result.ass.contains("Style: Default,Font Name Injected,64,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,"));
        assert!(result.ass.contains(",1,0,1,2,20,20,42,1"));
    }

    #[test]
    fn srt_to_ass_clamps_ranges_and_enforces_min_duration() {
        let input = "1\n00:00:01,001 --> 00:00:01,004\nShort\n\n2\n00:00:02,000 --> 00:00:03,000\nSecond\n";
        let options = SrtToAssOptions {
            play_res_x: 99999,
            play_res_y: 10,
            primary_font_size: 999,
            secondary_font_size: Some(1),
            outline: 99.0,
            shadow: -3.0,
            margin_v: 9999,
            alignment: 2,
            ..Default::default()
        };
        let result = srt_to_ass(input, &options);
        assert!(result.ass.contains("PlayResX: 7680\nPlayResY: 240\n"));
        assert!(result.ass.contains("Style: Default,"));
        assert!(result.ass.contains(",300,&H00FFFFFF,"));
        assert!(result.ass.contains(",1,20,0,2,20,20,120,1"));
        assert!(result.ass.contains(
            "Dialogue: 0,0:00:01.00,0:00:01.01,Default,,0,0,0,,Short"
        ));
        assert!(result.ass.contains("Style: Secondary,Microsoft YaHei,8,"));
    }

    #[test]
    fn srt_to_ass_equal_start_end_extends_to_one_centisecond() {
        let input = "1\n00:00:05,000 --> 00:00:05,000\nSame instant\n";
        let result = srt_to_ass(input, &SrtToAssOptions::default());
        assert_eq!(result.cue_count, 1);
        assert!(result.ass.contains(
            "Dialogue: 0,0:00:05.00,0:00:05.01,Default,,0,0,0,,Same instant"
        ));
    }

    #[test]
    fn escape_ass_text_neutralizes_override_braces_and_escape_sequences() {
        let escaped = escape_ass_text("{\\fnEvil}\\N\\n\\h\0\nNext");
        assert!(!escaped.contains("{\\fnEvil}"));
        assert!(escaped.contains("(\\fnEvil)"));
        assert!(escaped.contains("\\\u{200B}N"));
        assert!(escaped.contains("\\\u{200B}n"));
        assert!(escaped.contains("\\\u{200B}h"));
        assert!(!escaped.contains('\0'));
        assert!(escaped.ends_with("\\NNext"));

        assert_eq!(escape_ass_text("\\\0N"), "\\\u{200B}N");
        assert_eq!(escape_ass_text("\\\0n"), "\\\u{200B}n");
        assert_eq!(escape_ass_text("\\\0h"), "\\\u{200B}h");
    }

    #[test]
    fn srt_to_ass_output_stays_compatible_with_pgs_pipeline() {
        use crate::pgs::normalize::{
            extract_ass_fonts, find_ass_sections, normalize_style_colors, validate_ass_content,
        };

        let input = "1\n00:00:01,001 --> 00:00:01,004\n短字幕, 带逗号\n\n2\n00:00:02,000 --> 00:00:03,000\n{\\fnEvil} 字面标签\n第二行\n";
        let result = srt_to_ass(input, &SrtToAssOptions::default());
        assert_eq!(result.cue_count, 2);
        assert!(result.ass.contains(
            "Dialogue: 0,0:00:01.00,0:00:01.01,Default,,0,0,0,,短字幕, 带逗号"
        ));
        assert!(!result.ass.contains("{\\fnEvil}"));
        assert!(result.ass.contains("(\\fnEvil) 字面标签\\N第二行"));

        assert!(validate_ass_content(Some(&result.ass), 1024 * 1024).is_ok());
        let sections = find_ass_sections(&result.ass);
        let names: Vec<&str> = sections.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"script info"));
        assert!(names.contains(&"v4+ styles"));
        assert!(names.contains(&"events"));

        let fonts = extract_ass_fonts(&result.ass);
        assert!(fonts.iter().any(|f| f.normalized_name == "Microsoft YaHei"));
        assert!(!fonts.iter().any(|f| f.name.contains("Evil")));

        let normalized_colors = normalize_style_colors(&result.ass);
        assert!(validate_ass_content(Some(&normalized_colors), 1024 * 1024).is_ok());
    }

    #[test]
    fn srt_to_ass_respects_custom_colors_and_secondary_without_split() {
        let input = "1\n00:00:01,000 --> 00:00:02,000\n双语\nTranslation\n";
        let options = SrtToAssOptions {
            primary_color: "#FF0000".to_string(),
            outline_color: "&H00FF00FF&".to_string(),
            back_color: "&H66000000".to_string(),
            secondary_font_size: Some(48),
            ..Default::default()
        };
        let result = srt_to_ass(input, &options);
        assert!(result.ass.contains("&H000000FF,&H000000FF,&H00FF00FF,&H66000000"));
        assert!(result.ass.contains("Style: Secondary,Microsoft YaHei,48,"));
        assert_eq!(result.dialogue_count, 1);
        assert!(result.ass.contains("双语\\NTranslation"));
        assert_eq!(result.fonts_used, vec!["Microsoft YaHei".to_string()]);
    }

    #[test]
    fn srt_to_ass_options_defaults_and_camel_case_deserialization() {
        let opts: SrtToAssOptions =
            serde_json::from_str(r#"{"bilingualSplit":true,"playResY":720}"#).unwrap();
        assert!(opts.bilingual_split);
        assert_eq!(opts.play_res_y, 720);
        assert_eq!(opts.title.as_deref(), Some("Subtitle Master"));
        assert_eq!(opts.primary_font_size, 64);
        assert_eq!(opts.outline, 2.5);
    }
}
