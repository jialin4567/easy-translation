//! 字体目录扫描与解析。
//!
//! 与 Node 版 `src/lib/serverFonts.ts` 对齐：
//! - 同时扫描 `builtin` / `custom` 两个目录，只接受 ttf/otf/ttc/woff2/woff；
//! - TTF/OTF/TTC 用 `ttf-parser` 读取 `name` 表，按平台/语言权重选 nameID 16 → 1 → 4；
//! - `manifest.json` 可覆盖展示名、家族名与语言分组；
//! - 同家族只保留一个文件（自定义优先、Regular 优先），并给出目录计数。
//!
//! 每个字体同时保留 `legacy_family`（nameID 1）与 `full_name`（nameID 4），
//! 供 PGS 预检/渲染做 `\fn` 的引擎侧家族名匹配。

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use ttf_parser::{fonts_in_collection, Face, PlatformId};

use crate::paths::{resolve_safe_file, validate_file_name, AppPaths, SafePathError};

/// 单个字体文件上限 50MB（与 Node 版 `MAX_FONT_BYTES` 一致）。
pub const MAX_FONT_BYTES: u64 = 50 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_NAME_FACES: u32 = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FontSource {
    Builtin,
    Custom,
}

impl FontSource {
    pub fn as_str(self) -> &'static str {
        match self {
            FontSource::Builtin => "builtin",
            FontSource::Custom => "custom",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "builtin" => Some(FontSource::Builtin),
            "custom" => Some(FontSource::Custom),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FontFormat {
    Ttf,
    Otf,
    Ttc,
    Woff2,
    Woff,
}

impl FontFormat {
    pub fn from_file_name(file_name: &str) -> Option<Self> {
        let ext = Path::new(file_name)
            .extension()
            .and_then(|ext| ext.to_str())?
            .to_ascii_lowercase();
        match ext.as_str() {
            "ttf" => Some(FontFormat::Ttf),
            "otf" => Some(FontFormat::Otf),
            "ttc" => Some(FontFormat::Ttc),
            "woff2" => Some(FontFormat::Woff2),
            "woff" => Some(FontFormat::Woff),
            _ => None,
        }
    }

    /// 引擎（mkvtool / fontconfig）可直接读取的轮廓格式。
    pub fn is_engine_supported(self) -> bool {
        matches!(self, FontFormat::Ttf | FontFormat::Otf | FontFormat::Ttc)
    }

    /// `ttf-parser` 能解析的容器格式。
    pub fn is_sfnt(self) -> bool {
        self.is_engine_supported()
    }

    pub fn content_type(self) -> &'static str {
        match self {
            FontFormat::Ttf => "font/ttf",
            FontFormat::Otf => "font/otf",
            FontFormat::Ttc => "font/collection",
            FontFormat::Woff2 => "font/woff2",
            FontFormat::Woff => "font/woff",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LangGroup {
    Zh,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerFontItem {
    pub source: FontSource,
    pub file: String,
    /// ASS / CSS 使用的真实家族名；导出 ASS 时写入该值。
    pub family: String,
    /// 界面展示用标签，可由 manifest.json 覆盖。
    pub label: String,
    pub lang_group: LangGroup,
    pub format: FontFormat,
    pub size: u64,
    pub mtime_ms: u64,
    /// 供前端定位字体文件的受控标识（Tauri 侧由 `read_font_file` 读取）。
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ServerFontDirCounts {
    pub builtin_count: usize,
    pub custom_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ServerFontCatalog {
    pub fonts: Vec<ServerFontItem>,
    pub dirs: ServerFontDirCounts,
}

/// `name` 表中与家族相关的三条记录。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FontNameInfo {
    /// nameID 16 → 1 → 4：与前端字体选择器一致的家族名。
    pub family: Option<String>,
    /// nameID 1：部分渲染引擎（如 mkvtool）按该字段匹配，单字重字体常带字重后缀。
    pub legacy_family: Option<String>,
    /// nameID 4：完整名（`家族 字重`）。
    pub full_name: Option<String>,
    /// 中文本地化名称（仅用于界面展示，绝不写入 ASS `Fontname`）。
    pub localized_zh_name: Option<String>,
}

impl FontNameInfo {
    pub fn family_or<'a>(&'a self, fallback: &'a str) -> &'a str {
        self.family.as_deref().unwrap_or(fallback)
    }
}

/// 字体文件读取错误，字段与 Node 版 `FontFileError` 的 status/code/message 一致。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FontFileError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl FontFileError {
    fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.to_string(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for FontFileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for FontFileError {}

impl From<SafePathError> for FontFileError {
    fn from(error: SafePathError) -> Self {
        FontFileError::new(error.status(), error.code(), error.to_string())
    }
}

impl From<io::Error> for FontFileError {
    fn from(error: io::Error) -> Self {
        FontFileError::new(500, "FONT_READ_FAILED", error.to_string())
    }
}

fn clean_family_name(raw: &str) -> String {
    let filtered: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if filtered.is_empty() || filtered.chars().count() > 200 {
        String::new()
    } else {
        filtered
    }
}

fn weight_suffix_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)[-_.]+(regular|bold|italic|oblique|light|medium|semibold|demibold|black|thin|extrabold|extralight|book)$",
        )
        .expect("valid weight suffix regex")
    })
}

/// 无法解析 name 表时按文件名推断家族名（剥离字重后缀）。
pub fn fallback_family_from_file_name(file_name: &str) -> String {
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(file_name);
    let stripped = weight_suffix_regex().replace(stem, "");
    let cleaned = clean_family_name(&stripped.replace('_', " "));
    if !cleaned.is_empty() {
        return cleaned;
    }
    let from_full = clean_family_name(file_name);
    if from_full.is_empty() {
        "Unknown Font".to_string()
    } else {
        from_full
    }
}

fn zh_font_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)(harmonyos\s*sans\s*sc|harmonyos|source\s*han|noto\s*sans\s*(sc|tc|hk|cjk)|noto\s*serif\s*(sc|tc|hk|cjk)|pingfang|hiragino|microsoft\s*yahei|simhei|simsun|kaiti|fangsong|lxgw|wenquanyi|wqy|alibaba|misans|oppo\s*sans|vivo\s*sans|siyuan|fangzheng|hanyi|fzlth|hyqihei|sarasa|droid\s*sans\s*fallback|heiti|songti|arial\s*unicode|思源|鸿蒙|方正|汉仪|霞鹜|黑体|宋体|楷体|圆体|仿宋|雅黑|微软雅黑|中文|chinese|cjk)",
        )
        .expect("valid zh font regex")
    })
}

fn has_cjk_ideograph(text: &str) -> bool {
    text.chars()
        .any(|ch| matches!(ch as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF))
}

/// 从文件名中提取中文备注（去掉扩展名与字重/样式后缀）；仅当清理后含 CJK 汉字时返回。
pub fn extract_chinese_file_remark(file_name: &str) -> Option<String> {
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(file_name);
    let stripped = weight_suffix_regex().replace(stem, "");
    let cleaned = clean_family_name(&stripped.replace('_', " "));
    if !cleaned.is_empty() && has_cjk_ideograph(&cleaned) {
        Some(cleaned)
    } else {
        None
    }
}

/// 字体语言分组：优先信任 `cmap` 中文覆盖探测；非 SFNT 时退回本地化中文名/汉字/字体名启发式。
pub fn infer_lang_group(
    family: &str,
    file_name: &str,
    supports_zh: Option<bool>,
    localized_zh_name: Option<&str>,
) -> LangGroup {
    match supports_zh {
        Some(true) => return LangGroup::Zh,
        Some(false) => return LangGroup::Other,
        None => {}
    }
    if localized_zh_name.is_some_and(has_cjk_ideograph)
        || has_cjk_ideograph(family)
        || has_cjk_ideograph(file_name)
        || zh_font_regex().is_match(&format!("{family} {file_name}"))
    {
        LangGroup::Zh
    } else {
        LangGroup::Other
    }
}

fn decode_name_bytes(bytes: &[u8], platform_id: u16) -> String {
    // 平台 0（Unicode）与平台 3（Windows）统一按 UTF-16BE 解码，其余按 Latin-1。
    if platform_id == 0 || platform_id == 3 {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        bytes.iter().map(|byte| *byte as char).collect()
    }
}

fn platform_id_raw(platform_id: PlatformId) -> u16 {
    match platform_id {
        PlatformId::Unicode => 0,
        PlatformId::Macintosh => 1,
        PlatformId::Iso => 2,
        PlatformId::Windows => 3,
        PlatformId::Custom => 4,
    }
}

fn platform_score(platform_id: u16, encoding_id: u16) -> u32 {
    if platform_id == 3 && (encoding_id == 1 || encoding_id == 10) {
        3
    } else if platform_id == 0 {
        2
    } else if platform_id == 3 {
        1
    } else {
        0
    }
}

/// 多语字体常见 en-US / zh-CN / zh-TW 同表并存：优先英文规范名，避免 ASS Fontname 落到本地化别名。
fn language_score(language_id: u16) -> u32 {
    match language_id {
        0x0409 => 2,
        0x0804 => 1,
        _ => 0,
    }
}

fn zh_language_score(language_id: u16) -> Option<u32> {
    match language_id {
        // zh-CN / zh-SG 优先，其次 zh-TW / zh-HK / zh-MO。
        0x0804 | 0x1004 => Some(3),
        0x0404 | 0x0C04 | 0x1404 => Some(2),
        _ => None,
    }
}

fn collect_name_entries(face: &Face<'_>) -> HashMap<u16, String> {
    let mut best: HashMap<u16, (String, u32)> = HashMap::new();
    for name in face.names() {
        if name.name_id != 16 && name.name_id != 1 && name.name_id != 4 {
            continue;
        }
        if name.name.is_empty() {
            continue;
        }
        let text = clean_family_name(&decode_name_bytes(
            name.name,
            platform_id_raw(name.platform_id),
        ));
        if text.is_empty() {
            continue;
        }
        let score = platform_score(platform_id_raw(name.platform_id), name.encoding_id) * 10
            + language_score(name.language_id);
        match best.get(&name.name_id) {
            Some((_, previous)) if *previous >= score => {}
            _ => {
                best.insert(name.name_id, (text, score));
            }
        }
    }
    best.into_iter().map(|(id, (text, _))| (id, text)).collect()
}

fn collect_zh_name_entries(face: &Face<'_>) -> HashMap<u16, String> {
    let mut best: HashMap<u16, (String, u32)> = HashMap::new();
    for name in face.names() {
        if name.name_id != 16 && name.name_id != 1 && name.name_id != 4 {
            continue;
        }
        if name.name.is_empty() {
            continue;
        }
        let platform_id = platform_id_raw(name.platform_id);
        if platform_id != 3 && platform_id != 0 {
            continue;
        }
        let score = if platform_id == 3 {
            let Some(language) = zh_language_score(name.language_id) else {
                continue;
            };
            let encoding_bonus = if name.encoding_id == 1 || name.encoding_id == 10 {
                1
            } else {
                0
            };
            30 + language * 3 + encoding_bonus
        } else {
            20 + zh_language_score(name.language_id).unwrap_or(0)
        };
        let text = clean_family_name(&decode_name_bytes(name.name, platform_id));
        if text.is_empty() || !has_cjk_ideograph(&text) {
            continue;
        }
        match best.get(&name.name_id) {
            Some((_, previous)) if *previous >= score => {}
            _ => {
                best.insert(name.name_id, (text, score));
            }
        }
    }
    best.into_iter().map(|(id, (text, _))| (id, text)).collect()
}

fn name_info_from_face(face: &Face<'_>) -> FontNameInfo {
    let entries = collect_name_entries(face);
    let zh_entries = collect_zh_name_entries(face);
    let family = entries
        .get(&16)
        .or_else(|| entries.get(&1))
        .or_else(|| entries.get(&4))
        .cloned();
    let localized_zh_name = zh_entries
        .get(&16)
        .or_else(|| zh_entries.get(&1))
        .or_else(|| zh_entries.get(&4))
        .cloned();
    FontNameInfo {
        family,
        legacy_family: entries.get(&1).cloned(),
        full_name: entries.get(&4).cloned(),
        localized_zh_name,
    }
}

fn aggregate_font_name_info(infos: &[FontNameInfo]) -> Option<FontNameInfo> {
    let primary = infos
        .iter()
        .find(|info| {
            info.family.is_some() || info.legacy_family.is_some() || info.full_name.is_some()
        })?
        .clone();
    if primary.localized_zh_name.is_some() || primary.family.is_none() {
        return Some(primary);
    }
    let primary_family = primary
        .family
        .as_deref()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let localized = infos.iter().find_map(|info| {
        let family = info.family.as_deref()?.trim().to_lowercase();
        if family == primary_family {
            info.localized_zh_name.clone()
        } else {
            None
        }
    });
    let mut result = primary;
    result.localized_zh_name = localized;
    Some(result)
}

const ZH_CMAP_PROBE_CHARS: [char; 10] =
    ['中', '文', '的', '一', '是', '不', '了', '人', '国', '在'];

/// 通过 Unicode `cmap` 探测 10 个高频汉字：
/// - 无可用 Unicode `cmap` 子表时返回 `None`（无法探测，应回退启发式）；
/// - 否则至少命中 6 个才返回 `Some(true)`。
pub fn face_supports_chinese(face: &Face<'_>) -> Option<bool> {
    let cmap = face.tables().cmap?;
    let has_unicode_subtable = cmap.subtables.into_iter().any(|subtable| subtable.is_unicode());
    if !has_unicode_subtable {
        return None;
    }
    let hits = ZH_CMAP_PROBE_CHARS
        .iter()
        .filter(|ch| {
            face.glyph_index(**ch)
                .is_some_and(|gid| gid.0 != 0)
        })
        .count();
    Some(hits >= 6)
}

fn parse_font_face_infos(data: &[u8]) -> Vec<(FontNameInfo, Option<bool>)> {
    let count = fonts_in_collection(data)
        .unwrap_or(1)
        .clamp(1, MAX_NAME_FACES);
    let mut faces = Vec::new();
    for index in 0..count {
        if let Ok(face) = Face::parse(data, index) {
            faces.push((
                name_info_from_face(&face),
                face_supports_chinese(&face),
            ));
        }
    }
    faces
}

/// 解析全部 face（TTC 集合字体逐个 face，普通字体只有 1 个）。
pub fn parse_font_faces(data: &[u8]) -> Vec<FontNameInfo> {
    parse_font_face_infos(data)
        .into_iter()
        .map(|(info, _)| info)
        .collect()
}

/// 从内存字节解析首个 face 的家族信息。
pub fn parse_font_name_info_from_bytes(data: &[u8]) -> Option<FontNameInfo> {
    let infos: Vec<FontNameInfo> = parse_font_face_infos(data)
        .into_iter()
        .map(|(info, _)| info)
        .collect();
    aggregate_font_name_info(&infos)
}

fn analyze_sfnt_bytes(data: &[u8]) -> Option<(Option<FontNameInfo>, Option<bool>)> {
    let samples = parse_font_face_infos(data);
    if samples.is_empty() {
        return None;
    }
    let mut supports_chinese = None;
    for (_, supports) in &samples {
        match supports {
            Some(true) => {
                supports_chinese = Some(true);
                break;
            }
            Some(false) => supports_chinese = Some(false),
            None => {}
        }
    }
    let infos: Vec<FontNameInfo> = samples.into_iter().map(|(info, _)| info).collect();
    Some((aggregate_font_name_info(&infos), supports_chinese))
}

fn analyze_sfnt_file(path: &Path) -> Option<(Option<FontNameInfo>, Option<bool>)> {
    let data = std::fs::read(path).ok()?;
    analyze_sfnt_bytes(&data)
}

/// 从文件读取并解析首个 face 的家族信息；非 sfnt（woff/woff2/损坏文件）返回 `None`。
pub fn read_font_name_info(path: &Path) -> Option<FontNameInfo> {
    let data = std::fs::read(path).ok()?;
    parse_font_name_info_from_bytes(&data)
}

#[derive(Debug, Clone, Default)]
struct ManifestEntry {
    label: Option<String>,
    family: Option<String>,
    lang_group: Option<LangGroup>,
}

fn manifest_entry_from_value(value: &serde_json::Value) -> Option<ManifestEntry> {
    if let Some(text) = value.as_str() {
        let label = text.trim();
        return (!label.is_empty()).then(|| ManifestEntry {
            label: Some(label.to_string()),
            ..ManifestEntry::default()
        });
    }
    let object = value.as_object()?;
    let mut entry = ManifestEntry::default();
    if let Some(label) = object.get("label").and_then(|item| item.as_str()) {
        let label = label.trim();
        if !label.is_empty() {
            entry.label = Some(label.to_string());
        }
    }
    if let Some(family) = object.get("family").and_then(|item| item.as_str()) {
        let family = family.trim();
        if !family.is_empty() {
            entry.family = Some(family.to_string());
        }
    }
    entry.lang_group = match object.get("langGroup").and_then(|item| item.as_str()) {
        Some("zh") => Some(LangGroup::Zh),
        Some("other") => Some(LangGroup::Other),
        _ => None,
    };
    if entry.label.is_none() && entry.family.is_none() && entry.lang_group.is_none() {
        return None;
    }
    Some(entry)
}

fn read_manifest(dir: &Path) -> HashMap<String, ManifestEntry> {
    let mut result = HashMap::new();
    let manifest_path = dir.join("manifest.json");
    let metadata = match std::fs::metadata(&manifest_path) {
        Ok(metadata) => metadata,
        Err(_) => return result,
    };
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_MANIFEST_BYTES {
        return result;
    }
    let raw = match std::fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    {
        Some(value) => value,
        None => return result,
    };

    let mut add = |file: &str, value: &serde_json::Value| {
        let name = Path::new(file)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(file)
            .to_string();
        if name.is_empty() {
            return;
        }
        if let Some(entry) = manifest_entry_from_value(value) {
            result.insert(name, entry);
        }
    };

    if let Some(items) = raw.as_array() {
        for item in items {
            if let Some(file) = item.get("file").and_then(|value| value.as_str()) {
                add(file, item);
            }
        }
        return result;
    }
    let Some(root) = raw.as_object() else {
        return result;
    };
    match root.get("fonts") {
        Some(serde_json::Value::Array(items)) => {
            for item in items {
                if let Some(file) = item.get("file").and_then(|value| value.as_str()) {
                    add(file, item);
                }
            }
        }
        Some(serde_json::Value::Object(map)) => {
            for (file, value) in map {
                add(file, value);
            }
        }
        _ => {
            for (file, value) in root {
                if matches!(file.as_str(), "fonts" | "version" | "description") {
                    continue;
                }
                add(file, value);
            }
        }
    }
    result
}

/// 极简 `encodeURIComponent` 等价实现（仅用于生成前端展示用的 url 字段）。
fn url_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn mtime_ms(metadata: &std::fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn scan_font_dir(dir: &Path, source: FontSource) -> Vec<ServerFontItem> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    let manifest = read_manifest(dir);
    let mut fonts = Vec::new();

    for entry in entries.flatten() {
        let file = match entry.file_name().into_string() {
            Ok(name) => name,
            Err(_) => continue,
        };
        if file.starts_with('.') {
            continue;
        }
        let Some(format) = FontFormat::from_file_name(&file) else {
            continue;
        };
        let full_path = dir.join(&file);
        let metadata = match std::fs::metadata(&full_path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_FONT_BYTES {
            continue;
        }

        let manifest_entry = manifest.get(&file);
        let analysis = if format.is_sfnt() {
            analyze_sfnt_file(&full_path)
        } else {
            None
        };
        let parsed_name_info = analysis
            .as_ref()
            .and_then(|(info, _)| info.as_ref());
        let supports_chinese = analysis.as_ref().and_then(|(_, supports)| *supports);
        let parsed_family = parsed_name_info
            .and_then(|info| info.family.as_deref())
            .map(clean_family_name)
            .filter(|family| !family.is_empty());
        let family = parsed_family
            .or_else(|| manifest_entry.and_then(|entry| entry.family.clone()))
            .unwrap_or_else(|| fallback_family_from_file_name(&file));
        let label = manifest_entry
            .and_then(|entry| entry.label.clone())
            .or_else(|| {
                parsed_name_info.and_then(|info| info.localized_zh_name.clone())
            })
            .or_else(|| {
                extract_chinese_file_remark(&file).filter(|remark| remark != &family)
            })
            .unwrap_or_else(|| family.clone());
        let lang_group = manifest_entry
            .and_then(|entry| entry.lang_group)
            .unwrap_or_else(|| {
                infer_lang_group(
                    &family,
                    &file,
                    supports_chinese,
                    parsed_name_info.and_then(|info| info.localized_zh_name.as_deref()),
                )
            });
        let size = metadata.len();
        let mtime = mtime_ms(&metadata);
        let url = format!(
            "/api/fonts/file?source={}&file={}&v={mtime}-{size}",
            source.as_str(),
            url_encode_component(&file)
        );

        fonts.push(ServerFontItem {
            source,
            file,
            family,
            label,
            lang_group,
            format,
            size,
            mtime_ms: mtime,
            url,
        });
    }

    fonts
}

fn font_file_weight(file: &str) -> u8 {
    if file.to_ascii_lowercase().contains("regular") {
        return 0;
    }
    let lower = file.to_ascii_lowercase();
    if [
        "bold",
        "italic",
        "oblique",
        "light",
        "thin",
        "medium",
        "black",
        "heavy",
        "semibold",
        "demibold",
        "extrabold",
        "extralight",
    ]
    .iter()
    .any(|token| lower.contains(token))
    {
        1
    } else {
        0
    }
}

fn compare_font_files(a: &ServerFontItem, b: &ServerFontItem) -> std::cmp::Ordering {
    font_file_weight(&a.file)
        .cmp(&font_file_weight(&b.file))
        .then_with(|| a.file.cmp(&b.file))
}

/// 自定义字体文件名去重键：与宿主文件系统大小写语义保持一致。
fn custom_file_key(file: &str) -> String {
    #[cfg(windows)]
    {
        file.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        file.to_string()
    }
}

/// 扫描内置 + 多个自定义目录（按优先级排序）；同 family 时自定义字体优先，避免选择器出现重复项。
///
/// 自定义目录之间按顺序优先（如用户目录先于安装目录）：先在每个目录内按
/// [`compare_font_files`] 排序，再合并并做与平台文件系统一致的文件名去重与家族去重。
/// 低优先级目录中会被高优先级目录非缺失条目（含非普通文件等错误条目）遮蔽的字体不会列出。
pub fn list_fonts_from_dirs(builtin_dir: &Path, custom_dirs: &[&Path]) -> ServerFontCatalog {
    let builtin_fonts = scan_font_dir(builtin_dir, FontSource::Builtin);

    let mut seen_custom_files: HashSet<String> = HashSet::new();
    let mut custom_fonts: Vec<ServerFontItem> = Vec::new();
    for (dir_index, dir) in custom_dirs.iter().enumerate() {
        let mut dir_fonts = scan_font_dir(dir, FontSource::Custom);
        dir_fonts.sort_by(compare_font_files);
        for font in dir_fonts {
            if dir_index > 0
                && !matches!(
                    resolve_custom_font_path_in_dirs(&custom_dirs[..dir_index], &font.file),
                    Err(SafePathError::NotFound | SafePathError::DirectoryMissing)
                )
            {
                // 高优先级目录中同名条目已命中或存在安全/类型错误，不能回退到本目录。
                continue;
            }
            if !seen_custom_files.insert(custom_file_key(&font.file)) {
                continue;
            }
            custom_fonts.push(font);
        }
    }

    let mut ordered_builtin = builtin_fonts.clone();
    ordered_builtin.sort_by(compare_font_files);

    let mut seen = HashSet::new();
    let mut fonts = Vec::new();
    for font in custom_fonts.iter().cloned().chain(ordered_builtin) {
        let key = font.family.trim().to_lowercase();
        if !seen.insert(key) {
            continue;
        }
        fonts.push(font);
    }
    fonts.sort_by(|a, b| {
        a.label
            .to_lowercase()
            .cmp(&b.label.to_lowercase())
            .then_with(|| a.file.cmp(&b.file))
    });

    let builtin_count = fonts
        .iter()
        .filter(|font| font.source == FontSource::Builtin)
        .count();
    let custom_count = fonts
        .iter()
        .filter(|font| font.source == FontSource::Custom)
        .count();

    ServerFontCatalog {
        fonts,
        dirs: ServerFontDirCounts {
            builtin_count,
            custom_count,
        },
    }
}

/// 扫描内置 + 单个自定义目录；同 family 时自定义字体优先，避免选择器出现重复项。
pub fn list_fonts(builtin_dir: &Path, custom_dir: &Path) -> ServerFontCatalog {
    list_fonts_from_dirs(builtin_dir, &[custom_dir])
}

/// 按当前 [`AppPaths`] 扫描字体目录（标准模式同时扫描用户目录与安装目录）。
pub fn list_app_fonts(paths: &AppPaths) -> ServerFontCatalog {
    let custom_dirs = paths.custom_font_dirs();
    let custom_dir_refs: Vec<&Path> = custom_dirs.iter().map(PathBuf::as_path).collect();
    list_fonts_from_dirs(&paths.builtin_fonts_dir, &custom_dir_refs)
}

/// 按优先级在给定自定义字体目录集合中解析字体路径。
///
/// - 第一处命中即返回（用户目录优先于安装目录）；
/// - 仅 `NotFound` / `DirectoryMissing` 才会尝试下一个目录；
/// - 安全/类型错误（`InvalidName` / `OutsideBase` / `NotAFile`）立即失败，绝不回退。
fn resolve_custom_font_path_in_dirs(
    dirs: &[&Path],
    file_name: &str,
) -> Result<PathBuf, SafePathError> {
    validate_file_name(file_name)?;
    let mut last_missing = SafePathError::NotFound;
    for dir in dirs {
        match resolve_safe_file(dir, file_name) {
            Ok(path) => return Ok(path),
            Err(err @ (SafePathError::NotFound | SafePathError::DirectoryMissing)) => {
                last_missing = err;
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_missing)
}

/// 按优先级在全部自定义字体目录中解析字体路径。
fn resolve_custom_font_path(paths: &AppPaths, file_name: &str) -> Result<PathBuf, FontFileError> {
    let custom_dirs = paths.custom_font_dirs();
    let custom_dir_refs: Vec<&Path> = custom_dirs.iter().map(PathBuf::as_path).collect();
    resolve_custom_font_path_in_dirs(&custom_dir_refs, file_name).map_err(Into::into)
}

/// 读取字体字节：严格校验来源、扩展名、目录归属，并限制单文件 ≤ 50MB。
pub fn read_font_bytes(
    paths: &AppPaths,
    source: FontSource,
    file_name: &str,
) -> Result<Vec<u8>, FontFileError> {
    if FontFormat::from_file_name(file_name).is_none() {
        return Err(FontFileError::new(
            400,
            "INVALID_FORMAT",
            "仅允许 ttf/otf/ttc/woff2/woff 字体文件",
        ));
    }
    let path = match source {
        FontSource::Builtin => resolve_safe_file(&paths.builtin_fonts_dir, file_name)?,
        FontSource::Custom => resolve_custom_font_path(paths, file_name)?,
    };
    let metadata = std::fs::metadata(&path)?;
    if metadata.len() == 0 {
        return Err(FontFileError::new(400, "FONT_EMPTY", "字体文件为空"));
    }
    if metadata.len() > MAX_FONT_BYTES {
        return Err(FontFileError::new(
            413,
            "FONT_TOO_LARGE",
            "字体文件大小超出限制",
        ));
    }
    let bytes = std::fs::read(&path)?;
    if bytes.len() as u64 > MAX_FONT_BYTES {
        return Err(FontFileError::new(
            413,
            "FONT_TOO_LARGE",
            "字体文件大小超出限制",
        ));
    }
    Ok(bytes)
}

/// 字体文件元信息（路径 + 大小 + content-type），供 Tauri 层设置响应头。
#[derive(Debug, Clone)]
pub struct ResolvedFontFile {
    pub source: FontSource,
    pub file: String,
    pub path: PathBuf,
    pub size: u64,
    pub mtime_ms: u64,
    pub format: FontFormat,
    pub content_type: &'static str,
}

pub fn resolve_font_file(
    paths: &AppPaths,
    source: FontSource,
    file_name: &str,
) -> Result<ResolvedFontFile, FontFileError> {
    let format = FontFormat::from_file_name(file_name).ok_or_else(|| {
        FontFileError::new(
            400,
            "INVALID_FORMAT",
            "仅允许 ttf/otf/ttc/woff2/woff 字体文件",
        )
    })?;
    let path = match source {
        FontSource::Builtin => resolve_safe_file(&paths.builtin_fonts_dir, file_name)?,
        FontSource::Custom => resolve_custom_font_path(paths, file_name)?,
    };
    let metadata = std::fs::metadata(&path)?;
    if metadata.len() == 0 {
        return Err(FontFileError::new(400, "FONT_EMPTY", "字体文件为空"));
    }
    if metadata.len() > MAX_FONT_BYTES {
        return Err(FontFileError::new(
            413,
            "FONT_TOO_LARGE",
            "字体文件大小超出限制",
        ));
    }
    Ok(ResolvedFontFile {
        source,
        file: file_name.to_string(),
        path,
        size: metadata.len(),
        mtime_ms: mtime_ms(&metadata),
        format,
        content_type: format.content_type(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo_fonts_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../fonts-builtin")
    }

    struct SyntheticName {
        name_id: u16,
        text: String,
        platform_id: u16,
        encoding_id: u16,
        language_id: u16,
    }

    fn win_name(name_id: u16, language_id: u16, text: &str) -> SyntheticName {
        SyntheticName {
            name_id,
            text: text.to_string(),
            platform_id: 3,
            encoding_id: 1,
            language_id,
        }
    }

    fn utf16be_bytes(text: &str) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(text.len() * 2);
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_be_bytes());
        }
        bytes
    }

    fn build_synthetic_name_table(records: &[SyntheticName]) -> Vec<u8> {
        let encoded: Vec<Vec<u8>> = records
            .iter()
            .map(|item| utf16be_bytes(&item.text))
            .collect();
        let string_offset = 6 + records.len() * 12;
        let total = string_offset + encoded.iter().map(Vec::len).sum::<usize>();
        let mut table = vec![0u8; total];
        table[0..2].copy_from_slice(&0u16.to_be_bytes());
        table[2..4].copy_from_slice(&(records.len() as u16).to_be_bytes());
        table[4..6].copy_from_slice(&(string_offset as u16).to_be_bytes());
        let mut cursor = string_offset;
        for (index, item) in records.iter().enumerate() {
            let offset = 6 + index * 12;
            table[offset..offset + 2].copy_from_slice(&item.platform_id.to_be_bytes());
            table[offset + 2..offset + 4].copy_from_slice(&item.encoding_id.to_be_bytes());
            table[offset + 4..offset + 6].copy_from_slice(&item.language_id.to_be_bytes());
            table[offset + 6..offset + 8].copy_from_slice(&item.name_id.to_be_bytes());
            table[offset + 8..offset + 10]
                .copy_from_slice(&(encoded[index].len() as u16).to_be_bytes());
            table[offset + 10..offset + 12]
                .copy_from_slice(&((cursor - string_offset) as u16).to_be_bytes());
            table[cursor..cursor + encoded[index].len()].copy_from_slice(&encoded[index]);
            cursor += encoded[index].len();
        }
        table
    }

    fn build_cmap_format12(codepoints: &[u32]) -> Vec<u8> {
        let mut sorted = codepoints.to_vec();
        sorted.sort_unstable();
        let groups: Vec<(u32, u32, u32)> = sorted
            .into_iter()
            .enumerate()
            .map(|(index, code_point)| (code_point, code_point, index as u32 + 1))
            .collect();
        let subtable_len = 16 + groups.len() * 12;
        let mut table = Vec::with_capacity(12 + subtable_len);
        table.extend_from_slice(&0u16.to_be_bytes());
        table.extend_from_slice(&1u16.to_be_bytes());
        table.extend_from_slice(&3u16.to_be_bytes());
        table.extend_from_slice(&10u16.to_be_bytes());
        table.extend_from_slice(&12u32.to_be_bytes());
        table.extend_from_slice(&12u16.to_be_bytes());
        table.extend_from_slice(&0u16.to_be_bytes());
        table.extend_from_slice(&(subtable_len as u32).to_be_bytes());
        table.extend_from_slice(&0u32.to_be_bytes());
        table.extend_from_slice(&(groups.len() as u32).to_be_bytes());
        for (start, end, glyph_id) in groups {
            table.extend_from_slice(&start.to_be_bytes());
            table.extend_from_slice(&end.to_be_bytes());
            table.extend_from_slice(&glyph_id.to_be_bytes());
        }
        table
    }

    struct SyntheticFaceSpec<'a> {
        records: &'a [SyntheticName],
        /// `None` 表示不生成 `cmap` 表，`Some(true/false)` 生成中文/Latin-only `cmap`。
        cmap: Option<bool>,
    }

    fn build_synthetic_face_tables(
        records: &[SyntheticName],
        cmap_chinese: Option<bool>,
    ) -> Vec<(&'static [u8; 4], Vec<u8>)> {
        let name_table = build_synthetic_name_table(records);

        let mut head = vec![0u8; 54];
        head[0..4].copy_from_slice(&0x00010000u32.to_be_bytes());
        head[12..16].copy_from_slice(&0x5F0F3CF5u32.to_be_bytes());
        head[18..20].copy_from_slice(&1000u16.to_be_bytes());

        let mut hhea = vec![0u8; 36];
        hhea[0..4].copy_from_slice(&0x00010000u32.to_be_bytes());
        hhea[4..6].copy_from_slice(&800u16.to_be_bytes());
        hhea[6..8].copy_from_slice(&(-200i16).to_be_bytes());
        hhea[34..36].copy_from_slice(&1u16.to_be_bytes());

        let mut maxp = vec![0u8; 6];
        maxp[0..4].copy_from_slice(&0x00005000u32.to_be_bytes());

        let mut tables: Vec<(&'static [u8; 4], Vec<u8>)> = Vec::new();
        if let Some(chinese_cmap) = cmap_chinese {
            let codepoints: Vec<u32> = if chinese_cmap {
                ZH_CMAP_PROBE_CHARS.iter().map(|ch| *ch as u32).collect()
            } else {
                vec![0x0041, 0x0042, 0x0043]
            };
            tables.push((b"cmap", build_cmap_format12(&codepoints)));
            maxp[4..6].copy_from_slice(&(codepoints.len() as u16 + 1).to_be_bytes());
        } else {
            maxp[4..6].copy_from_slice(&1u16.to_be_bytes());
        }
        tables.push((b"head", head));
        tables.push((b"hhea", hhea));
        tables.push((b"maxp", maxp));
        tables.push((b"name", name_table));
        tables
    }

    /// 构造最小 sfnt，供 `ttf-parser` 解析名称与中文覆盖探测。
    fn build_synthetic_sfnt_with_cmap(
        records: &[SyntheticName],
        cmap: Option<bool>,
    ) -> Vec<u8> {
        let tables = build_synthetic_face_tables(records, cmap);
        let directory_size = 12 + tables.len() * 16;
        let mut offset = directory_size;
        let mut header = vec![0u8; directory_size];
        header[0..4].copy_from_slice(&0x00010000u32.to_be_bytes());
        header[4..6].copy_from_slice(&(tables.len() as u16).to_be_bytes());
        header[6..8].copy_from_slice(&16u16.to_be_bytes());

        let mut body = Vec::new();
        for (index, (tag, data)) in tables.iter().enumerate() {
            let record_offset = 12 + index * 16;
            header[record_offset..record_offset + 4].copy_from_slice(*tag);
            header[record_offset + 8..record_offset + 12]
                .copy_from_slice(&(offset as u32).to_be_bytes());
            header[record_offset + 12..record_offset + 16]
                .copy_from_slice(&(data.len() as u32).to_be_bytes());
            body.extend_from_slice(data);
            let padding = (4 - data.len() % 4) % 4;
            body.extend(std::iter::repeat(0u8).take(padding));
            offset += data.len() + padding;
        }

        let mut sfnt = header;
        sfnt.extend_from_slice(&body);
        sfnt
    }

    fn build_synthetic_sfnt(records: &[SyntheticName], chinese_cmap: bool) -> Vec<u8> {
        build_synthetic_sfnt_with_cmap(records, Some(chinese_cmap))
    }

    /// 构造真实 TTC 集合字节（表偏移按 TTC 文件起始绝对定位）。
    fn build_synthetic_ttc(faces: &[SyntheticFaceSpec<'_>]) -> Vec<u8> {
        let face_tables: Vec<Vec<(&'static [u8; 4], Vec<u8>)>> = faces
            .iter()
            .map(|face| build_synthetic_face_tables(face.records, face.cmap))
            .collect();
        let header_size = 12 + face_tables.len() * 4;
        let mut face_offsets = Vec::with_capacity(face_tables.len());
        let mut cursor = header_size;
        for tables in &face_tables {
            face_offsets.push(cursor);
            cursor += 12 + tables.len() * 16;
        }

        let mut table_data: Vec<u8> = Vec::new();
        let mut records_per_face: Vec<Vec<(&'static [u8; 4], u32, u32)>> = Vec::new();
        for tables in &face_tables {
            let mut records = Vec::new();
            for (tag, data) in tables {
                let offset = cursor + table_data.len();
                records.push((*tag, offset as u32, data.len() as u32));
                table_data.extend_from_slice(data);
                let padding = (4 - data.len() % 4) % 4;
                table_data.extend(std::iter::repeat(0u8).take(padding));
            }
            records_per_face.push(records);
        }

        let mut ttc = Vec::new();
        ttc.extend_from_slice(b"ttcf");
        ttc.extend_from_slice(&0x00010000u32.to_be_bytes());
        ttc.extend_from_slice(&(faces.len() as u32).to_be_bytes());
        for offset in &face_offsets {
            ttc.extend_from_slice(&(*offset as u32).to_be_bytes());
        }
        for (face_index, records) in records_per_face.iter().enumerate() {
            assert_eq!(ttc.len(), face_offsets[face_index]);
            ttc.extend_from_slice(&0x00010000u32.to_be_bytes());
            ttc.extend_from_slice(&(records.len() as u16).to_be_bytes());
            ttc.extend_from_slice(&16u16.to_be_bytes());
            ttc.extend_from_slice(&0u16.to_be_bytes());
            ttc.extend_from_slice(&0u16.to_be_bytes());
            for &(tag, offset, length) in records {
                ttc.extend_from_slice(tag);
                ttc.extend_from_slice(&0u32.to_be_bytes());
                ttc.extend_from_slice(&offset.to_be_bytes());
                ttc.extend_from_slice(&length.to_be_bytes());
            }
        }
        ttc.extend_from_slice(&table_data);
        ttc
    }

    fn scan_single_custom_font(file_name: &str, data: &[u8]) -> ServerFontItem {
        let builtin = tempfile::tempdir().unwrap();
        let custom = tempfile::tempdir().unwrap();
        std::fs::write(custom.path().join(file_name), data).unwrap();
        list_fonts(builtin.path(), custom.path())
            .fonts
            .into_iter()
            .find(|font| font.file == file_name)
            .expect("custom font listed")
    }

    #[test]
    fn infers_zh_and_other_groups() {
        assert_eq!(
            infer_lang_group("Noto Sans SC", "x.ttf", None, None),
            LangGroup::Zh
        );
        assert_eq!(
            infer_lang_group("Source Han Sans", "x.otf", None, None),
            LangGroup::Zh
        );
        assert_eq!(
            infer_lang_group("思源黑体", "x.otf", None, None),
            LangGroup::Zh
        );
        assert_eq!(
            infer_lang_group("Roboto", "Roboto-Medium.ttf", None, None),
            LangGroup::Other
        );
    }

    #[test]
    fn heuristic_fallback_classifies_extended_chinese_font_names() {
        for family in [
            "HarmonyOS Sans SC",
            "Source Han Sans SC",
            "LXGW WenKai",
            "Noto Sans CJK SC",
            "Hiragino Sans GB",
            "Alibaba PuHuiTi",
            "OPPO Sans",
            "vivo Sans",
            "思源黑体",
            "鸿蒙黑体",
            "方正兰亭黑",
            "汉仪旗黑",
            "霞鹜文楷",
        ] {
            assert_eq!(
                infer_lang_group(family, "font.ttf", None, None),
                LangGroup::Zh,
                "expected {family} to be classified as zh"
            );
        }
        assert_eq!(
            infer_lang_group("Open Sans SemiCondensed", "OpenSans.ttf", None, None),
            LangGroup::Other
        );
        assert_eq!(
            infer_lang_group("Custom Sans", "x.ttf", None, Some("鸿蒙黑体")),
            LangGroup::Zh
        );
        assert_eq!(
            infer_lang_group("Custom Sans", "中文字体.ttf", None, None),
            LangGroup::Zh
        );
        // 已通过 cmap 验证的不支持中文 SFNT 字体，即便文件名含中文也归入外语组。
        assert_eq!(
            infer_lang_group("Custom Sans", "中文字体.ttf", Some(false), Some("鸿蒙黑体")),
            LangGroup::Other
        );
        assert_eq!(
            infer_lang_group("Custom Sans", "x.ttf", Some(true), None),
            LangGroup::Zh
        );
    }

    #[test]
    fn extracts_chinese_file_remarks_only_when_cjk_present() {
        assert_eq!(
            extract_chinese_file_remark("鸿蒙黑体-Medium.ttf").as_deref(),
            Some("鸿蒙黑体")
        );
        assert_eq!(
            extract_chinese_file_remark("鸿蒙黑体_Regular.otf").as_deref(),
            Some("鸿蒙黑体")
        );
        assert_eq!(
            extract_chinese_file_remark("思源黑体-Bold.ttc").as_deref(),
            Some("思源黑体")
        );
        assert_eq!(
            extract_chinese_file_remark("HarmonyOS Sans SC-Medium.ttf"),
            None
        );
    }

    #[test]
    fn extracts_open_type_chinese_name_and_uses_cmap_for_zh_group() {
        let data = build_synthetic_sfnt(
            &[
                win_name(1, 0x0409, "HarmonyOS Sans SC"),
                win_name(16, 0x0409, "HarmonyOS Sans SC"),
                win_name(1, 0x0404, "鴻蒙黑體"),
                win_name(1, 0x0804, "鸿蒙黑体"),
                win_name(4, 0x0804, "鸿蒙黑体 Regular"),
            ],
            true,
        );
        let info = parse_font_name_info_from_bytes(&data).expect("name info");
        assert_eq!(info.family.as_deref(), Some("HarmonyOS Sans SC"));
        assert_eq!(info.localized_zh_name.as_deref(), Some("鸿蒙黑体"));

        let item = scan_single_custom_font("harmony.ttf", &data);
        assert_eq!(item.family, "HarmonyOS Sans SC");
        assert_eq!(item.label, "鸿蒙黑体");
        assert_eq!(item.lang_group, LangGroup::Zh);
    }

    #[test]
    fn uses_chinese_file_remark_for_english_only_name_table() {
        let data = build_synthetic_sfnt(
            &[
                win_name(1, 0x0409, "Custom Sans"),
                win_name(4, 0x0409, "Custom Sans Medium"),
            ],
            true,
        );
        let item = scan_single_custom_font("鸿蒙黑体-Medium.ttf", &data);
        assert_eq!(item.family, "Custom Sans");
        assert_eq!(item.label, "鸿蒙黑体");
        assert_eq!(item.lang_group, LangGroup::Zh);
    }

    #[test]
    fn ttc_does_not_borrow_chinese_name_from_other_family() {
        let face0_names = [
            win_name(1, 0x0409, "Face A"),
            win_name(4, 0x0409, "Face A Regular"),
        ];
        let face1_names = [
            win_name(1, 0x0409, "Face B"),
            win_name(1, 0x0804, "乙黑体"),
        ];
        let ttc = build_synthetic_ttc(&[
            SyntheticFaceSpec {
                records: &face0_names,
                cmap: Some(false),
            },
            SyntheticFaceSpec {
                records: &face1_names,
                cmap: Some(true),
            },
        ]);
        let item = scan_single_custom_font("Collection.ttc", &ttc);
        assert_eq!(item.format, FontFormat::Ttc);
        assert_eq!(item.family, "Face A");
        assert_eq!(item.label, "Face A");
        assert_eq!(item.lang_group, LangGroup::Zh);
    }

    #[test]
    fn ttc_borrows_chinese_name_from_same_family_face() {
        let face0_names = [win_name(1, 0x0409, "Face A")];
        let face1_names = [
            win_name(1, 0x0409, "Face A"),
            win_name(1, 0x0804, "甲黑体"),
        ];
        let ttc = build_synthetic_ttc(&[
            SyntheticFaceSpec {
                records: &face0_names,
                cmap: Some(false),
            },
            SyntheticFaceSpec {
                records: &face1_names,
                cmap: Some(true),
            },
        ]);
        let item = scan_single_custom_font("Collection.ttc", &ttc);
        assert_eq!(item.family, "Face A");
        assert_eq!(item.label, "甲黑体");
        assert_eq!(item.lang_group, LangGroup::Zh);
    }

    #[test]
    fn missing_cmap_falls_back_to_heuristics_while_latin_cmap_is_other() {
        let records = [
            win_name(1, 0x0409, "HarmonyOS Sans SC"),
            win_name(16, 0x0409, "HarmonyOS Sans SC"),
            win_name(1, 0x0804, "鸿蒙黑体"),
        ];

        let without_cmap = build_synthetic_sfnt_with_cmap(&records, None);
        let item = scan_single_custom_font("harmony-no-cmap.ttf", &without_cmap);
        assert_eq!(item.family, "HarmonyOS Sans SC");
        assert_eq!(item.label, "鸿蒙黑体");
        assert_eq!(item.lang_group, LangGroup::Zh);

        let latin_cmap = build_synthetic_sfnt_with_cmap(&records, Some(false));
        let item = scan_single_custom_font("harmony-latin.ttf", &latin_cmap);
        assert_eq!(item.family, "HarmonyOS Sans SC");
        assert_eq!(item.label, "鸿蒙黑体");
        assert_eq!(item.lang_group, LangGroup::Other);
    }

    #[test]
    fn latin_only_cmap_forces_other_group_even_with_chinese_file_remark() {
        let data = build_synthetic_sfnt(
            &[
                win_name(1, 0x0409, "Open Sans SemiCondensed"),
                win_name(4, 0x0409, "Open Sans SemiCondensed Regular"),
            ],
            false,
        );
        let item = scan_single_custom_font("英文字体-OpenSans.ttf", &data);
        assert_eq!(item.family, "Open Sans SemiCondensed");
        assert_eq!(item.label, "英文字体-OpenSans");
        assert_eq!(item.lang_group, LangGroup::Other);

        let ascii_named = scan_single_custom_font("OpenSans.ttf", &data);
        assert_eq!(ascii_named.family, "Open Sans SemiCondensed");
        assert_eq!(ascii_named.label, "Open Sans SemiCondensed");
        assert_eq!(ascii_named.lang_group, LangGroup::Other);
    }

    #[test]
    fn manifest_label_override_takes_precedence_over_chinese_name() {
        let builtin = tempfile::tempdir().unwrap();
        let custom = tempfile::tempdir().unwrap();
        let data = build_synthetic_sfnt(
            &[
                win_name(1, 0x0409, "HarmonyOS Sans SC"),
                win_name(1, 0x0804, "鸿蒙黑体"),
            ],
            true,
        );
        std::fs::write(custom.path().join("harmony.ttf"), &data).unwrap();
        std::fs::write(
            custom.path().join("manifest.json"),
            r#"{"fonts":[{"file":"harmony.ttf","label":"清单展示名"}]}"#,
        )
        .unwrap();
        let catalog = list_fonts(builtin.path(), custom.path());
        let item = catalog
            .fonts
            .iter()
            .find(|font| font.file == "harmony.ttf")
            .expect("manifest font listed");
        assert_eq!(item.family, "HarmonyOS Sans SC");
        assert_eq!(item.label, "清单展示名");
    }

    #[test]
    fn ttc_localized_name_prefers_face_zero_then_matching_family_and_never_borrows_other_family() {
        let info = |family: Option<&str>, zh: Option<&str>| FontNameInfo {
            family: family.map(str::to_string),
            localized_zh_name: zh.map(str::to_string),
            ..FontNameInfo::default()
        };

        let face0_zh = aggregate_font_name_info(&[
            info(Some("Face A"), Some("甲")),
            info(Some("Face B"), Some("乙")),
        ])
        .expect("aggregated");
        assert_eq!(face0_zh.family.as_deref(), Some("Face A"));
        assert_eq!(face0_zh.localized_zh_name.as_deref(), Some("甲"));

        let matching_family = aggregate_font_name_info(&[
            info(Some("Face A"), None),
            info(Some("Face B"), Some("乙")),
            info(Some("face a"), Some("甲")),
        ])
        .expect("aggregated");
        assert_eq!(matching_family.family.as_deref(), Some("Face A"));
        assert_eq!(matching_family.localized_zh_name.as_deref(), Some("甲"));

        let other_family = aggregate_font_name_info(&[
            info(Some("Face A"), None),
            info(Some("Face B"), None),
            info(Some("Face C"), Some("丙")),
        ])
        .expect("aggregated");
        assert_eq!(other_family.family.as_deref(), Some("Face A"));
        assert_eq!(other_family.localized_zh_name, None);
    }

    #[test]
    fn fallback_family_strips_weight_suffix() {
        assert_eq!(
            fallback_family_from_file_name("NotoSansSC-Medium.ttf"),
            "NotoSansSC"
        );
        assert_eq!(
            fallback_family_from_file_name("RobotoCondensed-Regular.ttf"),
            "RobotoCondensed"
        );
        assert_eq!(
            fallback_family_from_file_name("My_Font_Bold.otf"),
            "My Font"
        );
    }

    #[test]
    fn parses_real_builtin_fonts_with_ttf_parser() {
        let dir = repo_fonts_dir();
        if !dir.join("NotoSansSC-Medium.ttf").is_file() {
            eprintln!("skip: fonts-builtin missing at {}", dir.display());
            return;
        }
        let info = read_font_name_info(&dir.join("NotoSansSC-Medium.ttf")).expect("name info");
        assert_eq!(info.family.as_deref(), Some("Noto Sans SC"));
        // 单字重字体的 nameID 1 通常带字重，用于 mkvtool 匹配。
        assert!(info.legacy_family.is_some());
        assert!(info.full_name.is_some());

        let roboto = read_font_name_info(&dir.join("RobotoCondensed-Regular.ttf")).expect("roboto");
        assert_eq!(roboto.family.as_deref(), Some("Roboto Condensed"));

        let pretendard = read_font_name_info(&dir.join("Pretendard-Medium.otf")).expect("otf");
        assert!(pretendard.family.is_some());
    }

    #[test]
    fn lists_builtin_catalog_with_manifest_overrides() {
        let dir = repo_fonts_dir();
        if !dir.join("NotoSansSC-Medium.ttf").is_file() {
            eprintln!("skip: fonts-builtin missing at {}", dir.display());
            return;
        }
        let custom = tempfile::tempdir().unwrap();
        let catalog = list_fonts(&dir, custom.path());
        assert!(catalog.dirs.builtin_count >= 5);
        assert_eq!(catalog.dirs.custom_count, 0);

        let noto = catalog
            .fonts
            .iter()
            .find(|font| font.file == "NotoSansSC-Medium.ttf")
            .expect("noto sans sc listed");
        assert_eq!(noto.family, "Noto Sans SC");
        assert_eq!(noto.label, "思源黑体 / Noto Sans SC (Medium)");
        assert_eq!(noto.lang_group, LangGroup::Zh);
        assert_eq!(noto.format, FontFormat::Ttf);
        assert!(noto.url.contains("source=builtin"));
        assert!(noto.size > 0);
    }

    #[test]
    fn custom_fonts_win_and_duplicate_families_collapse() {
        let builtin = tempfile::tempdir().unwrap();
        let custom = tempfile::tempdir().unwrap();
        std::fs::copy(
            repo_fonts_dir().join("Roboto-Medium.ttf"),
            builtin.path().join("Roboto-Medium.ttf"),
        )
        .unwrap();
        std::fs::copy(
            repo_fonts_dir().join("Roboto-Medium.ttf"),
            custom.path().join("RobotoFixed.ttf"),
        )
        .unwrap();

        let catalog = list_fonts(builtin.path(), custom.path());
        assert_eq!(catalog.dirs.builtin_count, 0);
        assert_eq!(catalog.dirs.custom_count, 1);
        assert_eq!(catalog.fonts.len(), 1);
        assert_eq!(catalog.fonts[0].source, FontSource::Custom);
    }

    #[test]
    fn dual_custom_dirs_dedup_same_family_fonts_and_report_deduped_counts() {
        let builtin = tempfile::tempdir().unwrap();
        let high = tempfile::tempdir().unwrap();
        let low = tempfile::tempdir().unwrap();
        let repo = repo_fonts_dir();

        // 内置目录：Roboto 与自定义同家族（应被自定义遮蔽），另有独立家族。
        std::fs::copy(
            repo.join("Roboto-Medium.ttf"),
            builtin.path().join("BuiltinRoboto.ttf"),
        )
        .unwrap();
        std::fs::copy(
            repo.join("RobotoCondensed-Regular.ttf"),
            builtin.path().join("BuiltinCondensed.ttf"),
        )
        .unwrap();

        // 高优先级自定义目录：Shared.ttf 与 UserNoto.ttf。
        std::fs::copy(
            repo.join("Roboto-Medium.ttf"),
            high.path().join("Shared.ttf"),
        )
        .unwrap();
        std::fs::copy(
            repo.join("NotoSansSC-Medium.ttf"),
            high.path().join("UserNoto.ttf"),
        )
        .unwrap();

        // 低优先级自定义目录：同名文件 Shared.ttf + 同 OpenType family 不同文件名 InstallNoto.ttf。
        std::fs::copy(
            repo.join("Roboto-Medium.ttf"),
            low.path().join("Shared.ttf"),
        )
        .unwrap();
        std::fs::copy(
            repo.join("NotoSansSC-Medium.ttf"),
            low.path().join("InstallNoto.ttf"),
        )
        .unwrap();

        let catalog = list_fonts_from_dirs(builtin.path(), &[high.path(), low.path()]);
        assert_eq!(catalog.fonts.len(), 3);
        assert_eq!(catalog.dirs.custom_count, 2);
        assert_eq!(catalog.dirs.builtin_count, 1);
        assert_eq!(
            catalog.dirs.custom_count,
            catalog
                .fonts
                .iter()
                .filter(|font| font.source == FontSource::Custom)
                .count()
        );
        assert_eq!(
            catalog.dirs.builtin_count + catalog.dirs.custom_count,
            catalog.fonts.len()
        );
        let roboto = catalog
            .fonts
            .iter()
            .find(|font| font.family == "Roboto")
            .expect("roboto listed");
        assert_eq!(roboto.source, FontSource::Custom);
        assert_eq!(roboto.file, "Shared.ttf");
        let noto = catalog
            .fonts
            .iter()
            .find(|font| font.family == "Noto Sans SC")
            .expect("noto listed");
        assert_eq!(noto.source, FontSource::Custom);
        assert_eq!(noto.file, "UserNoto.ttf");
        assert!(catalog
            .fonts
            .iter()
            .any(|font| font.file == "BuiltinCondensed.ttf"
                && font.source == FontSource::Builtin));
    }

    #[test]
    fn rejects_unsupported_extension_and_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        std::fs::create_dir_all(&paths.builtin_fonts_dir).unwrap();
        std::fs::write(paths.builtin_fonts_dir.join("a.txt"), b"nope").unwrap();

        let err = read_font_bytes(&paths, FontSource::Builtin, "a.txt").unwrap_err();
        assert_eq!(err.code, "INVALID_FORMAT");
        assert_eq!(err.status, 400);

        let err = read_font_bytes(&paths, FontSource::Builtin, "missing.ttf").unwrap_err();
        assert_eq!(err.code, "FONT_NOT_FOUND");

        let err = read_font_bytes(&paths, FontSource::Builtin, "../escape.ttf").unwrap_err();
        assert_eq!(err.code, "INVALID_FILE");
    }

    #[test]
    fn enforces_fifty_megabyte_limit() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        std::fs::create_dir_all(&paths.builtin_fonts_dir).unwrap();
        let big = paths.builtin_fonts_dir.join("big.ttf");
        let file = std::fs::File::create(&big).unwrap();
        file.set_len(MAX_FONT_BYTES + 1).unwrap();
        drop(file);

        let err = read_font_bytes(&paths, FontSource::Builtin, "big.ttf").unwrap_err();
        assert_eq!(err.status, 413);
        assert_eq!(err.code, "FONT_TOO_LARGE");
    }

    #[test]
    fn reads_font_bytes_within_limit() {
        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths::portable(dir.path());
        std::fs::create_dir_all(&paths.custom_fonts_dir).unwrap();
        std::fs::copy(
            repo_fonts_dir().join("Roboto-Medium.ttf"),
            paths.custom_fonts_dir.join("Roboto-Medium.ttf"),
        )
        .unwrap();

        let bytes = read_font_bytes(&paths, FontSource::Custom, "Roboto-Medium.ttf").unwrap();
        assert!(bytes.len() > 1000);
        let resolved = resolve_font_file(&paths, FontSource::Custom, "Roboto-Medium.ttf").unwrap();
        assert_eq!(resolved.content_type, "font/ttf");
        assert_eq!(resolved.format, FontFormat::Ttf);
    }

    fn standard_paths(root: &Path) -> AppPaths {
        let resource_dir = root.join("resources");
        std::fs::create_dir_all(resource_dir.join("fonts-builtin")).unwrap();
        let paths = AppPaths::standard(
            root.join("exe"),
            root.join("appdata"),
            Some(resource_dir),
            None,
        );
        std::fs::create_dir_all(&paths.custom_fonts_dir).unwrap();
        std::fs::create_dir_all(paths.app_fonts_dir.as_ref().unwrap()).unwrap();
        paths
    }

    #[test]
    fn install_dir_fonts_are_listed_and_readable() {
        let root = tempfile::tempdir().unwrap();
        let paths = standard_paths(root.path());
        let install_dir = paths.app_fonts_dir.clone().unwrap();
        std::fs::copy(
            repo_fonts_dir().join("Roboto-Medium.ttf"),
            install_dir.join("InstallOnly.ttf"),
        )
        .unwrap();

        let catalog = list_app_fonts(&paths);
        assert_eq!(catalog.dirs.custom_count, 1);
        assert_eq!(catalog.dirs.builtin_count, 0);
        let item = catalog
            .fonts
            .iter()
            .find(|font| font.file == "InstallOnly.ttf")
            .expect("install-dir font listed");
        assert_eq!(item.source, FontSource::Custom);
        assert_eq!(item.family, "Roboto");

        let bytes = read_font_bytes(&paths, FontSource::Custom, "InstallOnly.ttf").unwrap();
        assert!(bytes.len() > 1000);
        let resolved = resolve_font_file(&paths, FontSource::Custom, "InstallOnly.ttf").unwrap();
        assert_eq!(resolved.format, FontFormat::Ttf);
        assert_eq!(
            resolved.path,
            install_dir.canonicalize().unwrap().join("InstallOnly.ttf")
        );
    }

    #[test]
    fn user_dir_wins_same_file_name_and_family_over_install_dir() {
        let root = tempfile::tempdir().unwrap();
        let paths = standard_paths(root.path());
        let install_dir = paths.app_fonts_dir.clone().unwrap();

        // 同名文件：用户目录胜出，安装目录文件被忽略。
        std::fs::copy(
            repo_fonts_dir().join("Roboto-Medium.ttf"),
            paths.custom_fonts_dir.join("Shared.ttf"),
        )
        .unwrap();
        std::fs::write(install_dir.join("Shared.ttf"), b"install").unwrap();

        // 同家族不同文件名：用户目录文件优先保留。
        std::fs::copy(
            repo_fonts_dir().join("NotoSansSC-Medium.ttf"),
            paths.custom_fonts_dir.join("UserNoto.ttf"),
        )
        .unwrap();
        std::fs::copy(
            repo_fonts_dir().join("NotoSansSC-Medium.ttf"),
            install_dir.join("InstallNoto.ttf"),
        )
        .unwrap();

        let catalog = list_app_fonts(&paths);
        // 去重后自定义条目：Shared.ttf（Roboto）+ UserNoto.ttf（Noto），
        // 安装目录的同名文件与同家族 InstallNoto.ttf 均被遮蔽。
        assert_eq!(catalog.dirs.custom_count, 2);
        assert_eq!(catalog.dirs.builtin_count, 0);
        assert_eq!(catalog.fonts.len(), 2);
        let shared = catalog
            .fonts
            .iter()
            .find(|font| font.file == "Shared.ttf")
            .expect("shared user font listed");
        assert_eq!(shared.source, FontSource::Custom);
        assert_eq!(shared.family, "Roboto");
        let noto = catalog
            .fonts
            .iter()
            .find(|font| font.family == "Noto Sans SC")
            .expect("noto family listed");
        assert_eq!(noto.file, "UserNoto.ttf");

        let bytes = read_font_bytes(&paths, FontSource::Custom, "Shared.ttf").unwrap();
        assert!(bytes.len() > 1000);
        let resolved = resolve_font_file(&paths, FontSource::Custom, "Shared.ttf").unwrap();
        assert!(resolved
            .path
            .starts_with(paths.custom_fonts_dir.canonicalize().unwrap()));
    }

    #[cfg(not(windows))]
    fn dir_is_case_sensitive(dir: &Path) -> bool {
        let probe_dir = dir.join("case-probe");
        if std::fs::create_dir_all(&probe_dir).is_err() {
            return true;
        }
        let probe = probe_dir.join("CaseProbeA");
        if std::fs::write(&probe, b"probe").is_err() {
            let _ = std::fs::remove_dir_all(&probe_dir);
            return true;
        }
        let sensitive = !probe_dir.join("caseprobea").exists();
        let _ = std::fs::remove_dir_all(&probe_dir);
        sensitive
    }

    #[cfg(not(windows))]
    #[test]
    fn case_sensitive_file_names_in_user_dir_are_both_listed_and_resolvable() {
        let root = tempfile::tempdir().unwrap();
        let case_sensitive = dir_is_case_sensitive(root.path());
        let paths = standard_paths(root.path());
        std::fs::copy(
            repo_fonts_dir().join("Roboto-Medium.ttf"),
            paths.custom_fonts_dir.join("Font.ttf"),
        )
        .unwrap();
        std::fs::copy(
            repo_fonts_dir().join("NotoSansSC-Medium.ttf"),
            paths.custom_fonts_dir.join("font.ttf"),
        )
        .unwrap();

        let catalog = list_app_fonts(&paths);
        if !case_sensitive {
            // 大小写不敏感文件系统（如 macOS APFS）上两个名字指向同一文件。
            assert_eq!(catalog.dirs.custom_count, 1);
            assert_eq!(catalog.fonts.len(), 1);
            let resolved = resolve_font_file(&paths, FontSource::Custom, "Font.ttf").unwrap();
            assert!(resolved
                .path
                .starts_with(paths.custom_fonts_dir.canonicalize().unwrap()));
            return;
        }
        assert_eq!(catalog.dirs.custom_count, 2);
        let upper = catalog
            .fonts
            .iter()
            .find(|font| font.file == "Font.ttf")
            .expect("Font.ttf listed");
        assert_eq!(upper.family, "Roboto");
        let lower = catalog
            .fonts
            .iter()
            .find(|font| font.file == "font.ttf")
            .expect("font.ttf listed");
        assert_eq!(lower.family, "Noto Sans SC");

        let upper_resolved = resolve_font_file(&paths, FontSource::Custom, "Font.ttf").unwrap();
        assert_eq!(
            upper_resolved.path,
            paths
                .custom_fonts_dir
                .canonicalize()
                .unwrap()
                .join("Font.ttf")
        );
        let lower_resolved = resolve_font_file(&paths, FontSource::Custom, "font.ttf").unwrap();
        assert_eq!(
            lower_resolved.path,
            paths
                .custom_fonts_dir
                .canonicalize()
                .unwrap()
                .join("font.ttf")
        );
        assert_ne!(
            read_font_bytes(&paths, FontSource::Custom, "Font.ttf").unwrap(),
            read_font_bytes(&paths, FontSource::Custom, "font.ttf").unwrap()
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn case_sensitive_distinct_names_across_user_and_install_dirs_are_both_listed() {
        let root = tempfile::tempdir().unwrap();
        let case_sensitive = dir_is_case_sensitive(root.path());
        let paths = standard_paths(root.path());
        let install_dir = paths.app_fonts_dir.clone().unwrap();
        std::fs::copy(
            repo_fonts_dir().join("Roboto-Medium.ttf"),
            paths.custom_fonts_dir.join("Font.ttf"),
        )
        .unwrap();
        std::fs::copy(
            repo_fonts_dir().join("NotoSansSC-Medium.ttf"),
            install_dir.join("font.ttf"),
        )
        .unwrap();

        let catalog = list_app_fonts(&paths);
        if !case_sensitive {
            // 大小写不敏感文件系统：安装目录的 font.ttf 被用户目录 Font.ttf 遮蔽，
            // 且按 "font.ttf" 解析会命中用户目录。
            assert_eq!(catalog.dirs.custom_count, 1);
            assert_eq!(catalog.fonts.len(), 1);
            let resolved = resolve_font_file(&paths, FontSource::Custom, "font.ttf").unwrap();
            assert!(resolved
                .path
                .starts_with(paths.custom_fonts_dir.canonicalize().unwrap()));
            return;
        }
        assert_eq!(catalog.dirs.custom_count, 2);
        assert!(catalog.fonts.iter().any(|font| font.file == "Font.ttf"));
        assert!(catalog.fonts.iter().any(|font| font.file == "font.ttf"));

        let upper = resolve_font_file(&paths, FontSource::Custom, "Font.ttf").unwrap();
        assert!(upper
            .path
            .starts_with(paths.custom_fonts_dir.canonicalize().unwrap()));
        let lower = resolve_font_file(&paths, FontSource::Custom, "font.ttf").unwrap();
        assert!(lower.path.starts_with(install_dir.canonicalize().unwrap()));
    }

    #[test]
    fn install_font_shadowed_by_non_file_entry_in_user_dir_is_not_listed() {
        let root = tempfile::tempdir().unwrap();
        let paths = standard_paths(root.path());
        let install_dir = paths.app_fonts_dir.clone().unwrap();
        let blocked_dir = paths.custom_fonts_dir.join("Blocked.ttf");
        std::fs::create_dir_all(&blocked_dir).unwrap();
        std::fs::copy(
            repo_fonts_dir().join("Roboto-Medium.ttf"),
            install_dir.join("Blocked.ttf"),
        )
        .unwrap();

        let catalog = list_app_fonts(&paths);
        assert!(!catalog.fonts.iter().any(|font| font.file == "Blocked.ttf"));
        assert_eq!(catalog.dirs.custom_count, 0);

        let err = read_font_bytes(&paths, FontSource::Custom, "Blocked.ttf").unwrap_err();
        assert_eq!(err.code, "FONT_NOT_FOUND");
        assert_eq!(err.status, 404);
        assert_eq!(err.message, "不是普通文件");
        let err = resolve_font_file(&paths, FontSource::Custom, "Blocked.ttf").unwrap_err();
        assert_eq!(err.code, "FONT_NOT_FOUND");
        assert_eq!(err.message, "不是普通文件");

        std::fs::remove_dir_all(&blocked_dir).unwrap();
        let catalog = list_app_fonts(&paths);
        assert_eq!(catalog.dirs.custom_count, 1);
        assert!(catalog.fonts.iter().any(|font| font.file == "Blocked.ttf"));
        let bytes = read_font_bytes(&paths, FontSource::Custom, "Blocked.ttf").unwrap();
        assert!(bytes.len() > 1000);
        let resolved = resolve_font_file(&paths, FontSource::Custom, "Blocked.ttf").unwrap();
        assert!(resolved
            .path
            .starts_with(install_dir.canonicalize().unwrap()));
    }

    #[cfg(unix)]
    #[test]
    fn security_error_is_not_bypassed_by_falling_back_to_install_dir() {
        let root = tempfile::tempdir().unwrap();
        let paths = standard_paths(root.path());
        let install_dir = paths.app_fonts_dir.clone().unwrap();
        let outside = root.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("evil.ttf"), b"evil").unwrap();
        std::os::unix::fs::symlink(
            outside.join("evil.ttf"),
            paths.custom_fonts_dir.join("Evil.ttf"),
        )
        .unwrap();
        std::fs::write(install_dir.join("Evil.ttf"), b"install-has-it").unwrap();

        let err = read_font_bytes(&paths, FontSource::Custom, "Evil.ttf").unwrap_err();
        assert_eq!(err.code, "FONT_OUTSIDE_DIR");
        assert_eq!(err.status, 403);
        let err = resolve_font_file(&paths, FontSource::Custom, "Evil.ttf").unwrap_err();
        assert_eq!(err.code, "FONT_OUTSIDE_DIR");
        assert_eq!(err.status, 403);
    }

    #[test]
    fn woff_is_listed_but_not_sfnt() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("brand.woff2"), vec![0u8; 64]).unwrap();
        let catalog = list_fonts(dir.path(), dir.path());
        let item = catalog
            .fonts
            .iter()
            .find(|font| font.file == "brand.woff2")
            .expect("woff2 listed");
        assert_eq!(item.format, FontFormat::Woff2);
        assert!(!FontFormat::Woff2.is_sfnt());
        assert_eq!(item.family, "brand");
    }
}
