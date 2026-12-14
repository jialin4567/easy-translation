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

use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use ttf_parser::{fonts_in_collection, Face, PlatformId};

use crate::paths::{resolve_safe_file, AppPaths, SafePathError};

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
            r"(?i)(noto\s*sans\s*(sc|tc|hk|cjk)|noto\s*serif\s*(sc|tc|hk|cjk)|source\s*han|sarasa|wenquanyi|wqy|droid\s*sans\s*fallback|microsoft\s*yahei|pingfang|simhei|simsun|fangsong|kaiti|heiti|songti|arial\s*unicode|思源|黑体|宋体|楷体|圆体|仿宋|雅黑|中文|chinese|cjk)",
        )
        .expect("valid zh font regex")
    })
}

/// 与前端一致的中日韩字体判定：家族名或文件名命中中文关键字即归入 `zh`。
pub fn infer_lang_group(family: &str, file_name: &str) -> LangGroup {
    let haystack = format!("{family} {file_name}");
    if zh_font_regex().is_match(&haystack) {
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

fn name_info_from_face(face: &Face<'_>) -> FontNameInfo {
    let entries = collect_name_entries(face);
    let family = entries
        .get(&16)
        .or_else(|| entries.get(&1))
        .or_else(|| entries.get(&4))
        .cloned();
    FontNameInfo {
        family,
        legacy_family: entries.get(&1).cloned(),
        full_name: entries.get(&4).cloned(),
    }
}

/// 解析全部 face（TTC 集合字体逐个 face，普通字体只有 1 个）。
pub fn parse_font_faces(data: &[u8]) -> Vec<FontNameInfo> {
    let count = fonts_in_collection(data)
        .unwrap_or(1)
        .clamp(1, MAX_NAME_FACES);
    let mut faces = Vec::new();
    for index in 0..count {
        if let Ok(face) = Face::parse(data, index) {
            faces.push(name_info_from_face(&face));
        }
    }
    faces
}

/// 从内存字节解析首个 face 的家族信息。
pub fn parse_font_name_info_from_bytes(data: &[u8]) -> Option<FontNameInfo> {
    parse_font_faces(data).into_iter().find(|info| {
        info.family.is_some() || info.legacy_family.is_some() || info.full_name.is_some()
    })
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
        let parsed_family = if format.is_sfnt() {
            read_font_name_info(&full_path)
                .and_then(|info| info.family)
                .map(|family| clean_family_name(&family))
                .filter(|family| !family.is_empty())
        } else {
            None
        };
        let family = parsed_family
            .or_else(|| manifest_entry.and_then(|entry| entry.family.clone()))
            .unwrap_or_else(|| fallback_family_from_file_name(&file));
        let label = manifest_entry
            .and_then(|entry| entry.label.clone())
            .unwrap_or_else(|| family.clone());
        let lang_group = manifest_entry
            .and_then(|entry| entry.lang_group)
            .unwrap_or_else(|| infer_lang_group(&family, &file));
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

/// 扫描内置 + 自定义目录；同 family 时自定义字体优先，避免选择器出现重复项。
pub fn list_fonts(builtin_dir: &Path, custom_dir: &Path) -> ServerFontCatalog {
    let builtin_fonts = scan_font_dir(builtin_dir, FontSource::Builtin);
    let custom_fonts = scan_font_dir(custom_dir, FontSource::Custom);

    let mut ordered_custom = custom_fonts.clone();
    ordered_custom.sort_by(compare_font_files);
    let mut ordered_builtin = builtin_fonts.clone();
    ordered_builtin.sort_by(compare_font_files);

    let mut seen = std::collections::HashSet::new();
    let mut fonts = Vec::new();
    for font in ordered_custom.into_iter().chain(ordered_builtin) {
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

    ServerFontCatalog {
        fonts,
        dirs: ServerFontDirCounts {
            builtin_count: builtin_fonts.len(),
            custom_count: custom_fonts.len(),
        },
    }
}

/// 按当前 [`AppPaths`] 扫描字体目录。
pub fn list_app_fonts(paths: &AppPaths) -> ServerFontCatalog {
    list_fonts(&paths.builtin_fonts_dir, &paths.custom_fonts_dir)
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
    let base_dir = match source {
        FontSource::Builtin => &paths.builtin_fonts_dir,
        FontSource::Custom => &paths.custom_fonts_dir,
    };
    let path = resolve_safe_file(base_dir, file_name)?;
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
    let base_dir = match source {
        FontSource::Builtin => &paths.builtin_fonts_dir,
        FontSource::Custom => &paths.custom_fonts_dir,
    };
    let path = resolve_safe_file(base_dir, file_name)?;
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

    #[test]
    fn infers_zh_and_other_groups() {
        assert_eq!(infer_lang_group("Noto Sans SC", "x.ttf"), LangGroup::Zh);
        assert_eq!(infer_lang_group("Source Han Sans", "x.otf"), LangGroup::Zh);
        assert_eq!(infer_lang_group("思源黑体", "x.otf"), LangGroup::Zh);
        assert_eq!(
            infer_lang_group("Roboto", "Roboto-Medium.ttf"),
            LangGroup::Other
        );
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
        assert_eq!(catalog.dirs.builtin_count, 1);
        assert_eq!(catalog.dirs.custom_count, 1);
        assert_eq!(catalog.fonts.len(), 1);
        assert_eq!(catalog.fonts[0].source, FontSource::Custom);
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
