//! PGS 渲染专用的字体池（对应原 `src/lib/pgs/fonts.ts`）。
//!
//! 与浏览器字体选择器的口径差异：
//! - 只纳入引擎能读的 `.ttf / .otf / .ttc`，`.woff / .woff2` 一律排除（否则预检会假命中）；
//! - 不做「同家族只留一个文件」的去重，Regular / Bold / Italic 全部保留；
//! - 家族名复用 `serverFonts` 的解析结果（含 manifest 覆盖），
//!   同时保留 nameID 1 的「引擎家族名」，渲染前据此重写 ASS。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};
#[cfg(any(test, feature = "test-hooks"))]
use std::sync::{Arc, Mutex};

use crate::fonts::{
    fallback_family_from_file_name, list_fonts_from_dirs, read_font_name_info, FontSource,
};
use crate::paths::AppPaths;

use super::normalize::{extract_ass_fonts, normalize_font_name, AssFontUsage};
use super::types::{
    PgsAvailableFont, PgsFontCheckResult, PgsFontCounts, PgsFontIssue, PgsFontSource,
    PgsFontUsages, PgsMatchedFontIssue,
};

pub const FONT_EXTENSIONS: [&str; 3] = ["ttf", "otf", "ttc"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgsFontFile {
    pub family: String,
    /// 引擎（mkvtool）实际匹配的家族名（nameID 1）。
    pub engine_family: String,
    pub file_path: PathBuf,
    pub source: PgsFontSource,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgsEngineFontRename {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Default)]
pub struct PgsFontCatalog {
    pub files: Vec<PgsFontFile>,
    pub families: Vec<PgsAvailableFont>,
    pub counts: PgsFontCounts,
    /// 仅包含「前端家族名 ≠ 引擎家族名」的映射，用于渲染前重写 ASS。
    pub engine_renames: Vec<PgsEngineFontRename>,
}

fn is_engine_font_file(file_name: &str) -> bool {
    Path::new(file_name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| FONT_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn family_key(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_lowercase()
}

fn canonical_key(source: PgsFontSource, file_name: &str) -> String {
    format!("{}:{file_name}", source_key(source))
}

fn source_key(source: PgsFontSource) -> &'static str {
    match source {
        PgsFontSource::Builtin => "builtin",
        PgsFontSource::Custom => "custom",
        PgsFontSource::System => "system",
    }
}

struct ScannedFont {
    file_name: String,
    file_path: PathBuf,
    family: String,
    engine_family: String,
    source: PgsFontSource,
}

fn scan_engine_font_dir(dir: &Path, source: PgsFontSource) -> Vec<ScannedFont> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut fonts = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        if file_name.starts_with('.') || !is_engine_font_file(&file_name) {
            continue;
        }
        let file_path = dir.join(&file_name);
        let Ok(metadata) = std::fs::metadata(&file_path) else {
            continue;
        };
        if !metadata.is_file() || metadata.len() == 0 {
            continue;
        }

        // TTC / 损坏字体读不出 name 表时退回文件名，至少保证可被 \fn 命中。
        let info = read_font_name_info(&file_path);
        let fallback = fallback_family_from_file_name(&file_name);
        let family = info
            .as_ref()
            .and_then(|info| info.family.clone())
            .map(|family| family.trim().to_string())
            .filter(|family| !family.is_empty())
            .unwrap_or_else(|| fallback.clone());
        let engine_family = info
            .as_ref()
            .and_then(|info| info.legacy_family.clone())
            .map(|family| family.trim().to_string())
            .filter(|family| !family.is_empty())
            .unwrap_or_else(|| family.clone());
        fonts.push(ScannedFont {
            file_name,
            file_path,
            family,
            engine_family,
            source,
        });
    }
    fonts
}

/// 扫描内置 + 自定义（用户目录 → 安装目录）+ 额外目录，并计算引擎家族名重命名表。
pub fn get_pgs_font_catalog(paths: &AppPaths, extra_font_dirs: &[PathBuf]) -> PgsFontCatalog {
    let custom_dirs = paths.custom_font_dirs();
    let custom_dir_refs: Vec<&Path> = custom_dirs.iter().map(PathBuf::as_path).collect();
    let server_catalog = list_fonts_from_dirs(&paths.builtin_fonts_dir, &custom_dir_refs);
    let builtin_fonts = scan_engine_font_dir(&paths.builtin_fonts_dir, PgsFontSource::Builtin);
    let custom_groups: Vec<Vec<ScannedFont>> = custom_dirs
        .iter()
        .map(|dir| scan_engine_font_dir(dir, PgsFontSource::Custom))
        .collect();
    let extra_groups: Vec<Vec<ScannedFont>> = extra_font_dirs
        .iter()
        .map(|dir| scan_engine_font_dir(dir, PgsFontSource::Custom))
        .collect();

    // manifest.json 可以覆盖家族名：优先用 serverFonts 的规范结果，避免两套口径。
    let mut canonical_families: HashMap<String, String> = HashMap::new();
    for item in &server_catalog.fonts {
        canonical_families.insert(
            canonical_key(font_source_to_pgs(item.source), &item.file),
            item.family.clone(),
        );
    }

    let mut files: Vec<PgsFontFile> = Vec::new();
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut family_map: Vec<PgsAvailableFont> = Vec::new();
    let mut family_index: HashMap<String, usize> = HashMap::new();
    let mut builtin_count = 0usize;
    let mut custom_count = 0usize;

    let mut push = |font: ScannedFont, files: &mut Vec<PgsFontFile>| -> bool {
        if !seen_files.insert(font.file_name.clone()) {
            return false;
        }
        let family = canonical_families
            .get(&canonical_key(font.source, &font.file_name))
            .cloned()
            .unwrap_or_else(|| font.family.clone());
        files.push(PgsFontFile {
            family: family.clone(),
            engine_family: font.engine_family,
            file_path: font.file_path,
            source: font.source,
        });

        let key = family_key(&family);
        if !key.is_empty() {
            match family_index.get(&key) {
                Some(index) => {
                    // 同家族冲突时自定义/额外字体优先。
                    if family_map[*index].source != PgsFontSource::Custom {
                        family_map[*index] = PgsAvailableFont {
                            family,
                            source: font.source,
                        };
                    }
                }
                None => {
                    family_index.insert(key, family_map.len());
                    family_map.push(PgsAvailableFont {
                        family,
                        source: font.source,
                    });
                }
            }
        }
        true
    };

    // 先收集自定义（用户目录 → 安装目录）与额外目录，再收集内置：同名文件以用户字体为准。
    for group in custom_groups {
        for font in group {
            if push(font, &mut files) {
                custom_count += 1;
            }
        }
    }
    for group in extra_groups {
        for font in group {
            if push(font, &mut files) {
                custom_count += 1;
            }
        }
    }
    for font in builtin_fonts {
        if push(font, &mut files) {
            builtin_count += 1;
        }
    }

    let mut families: Vec<PgsAvailableFont> = family_map;
    families.sort_by(|a, b| {
        a.family
            .to_lowercase()
            .cmp(&b.family.to_lowercase())
            .then_with(|| a.family.cmp(&b.family))
    });

    // 同一家族下所有文件都指向同一个「引擎家族名」且与前端家族名不同时，才安全重命名。
    let mut by_family: HashMap<String, (String, BTreeSet<String>)> = HashMap::new();
    for file in &files {
        let key = family_key(&file.family);
        if key.is_empty() {
            continue;
        }
        let entry = by_family
            .entry(key)
            .or_insert_with(|| (file.family.clone(), BTreeSet::new()));
        entry.1.insert(family_key(&file.engine_family));
    }
    let mut engine_renames = Vec::new();
    for (key, (family, engine_families)) in by_family {
        if engine_families.len() != 1 {
            continue;
        }
        let Some(target_key) = engine_families.iter().next() else {
            continue;
        };
        if *target_key == key {
            continue;
        }
        let target = files
            .iter()
            .find(|file| family_key(&file.family) == key)
            .map(|file| file.engine_family.trim().to_string());
        if let Some(target) = target {
            if !target.is_empty() {
                engine_renames.push(PgsEngineFontRename {
                    from: family,
                    to: target,
                });
            }
        }
    }

    PgsFontCatalog {
        files,
        families,
        counts: PgsFontCounts {
            builtin_count,
            custom_count,
            total_count: builtin_count + custom_count,
        },
        engine_renames,
    }
}

fn font_source_to_pgs(source: FontSource) -> PgsFontSource {
    match source {
        FontSource::Builtin => PgsFontSource::Builtin,
        FontSource::Custom => PgsFontSource::Custom,
    }
}

fn to_issue(usage: &AssFontUsage) -> PgsFontIssue {
    PgsFontIssue {
        name: usage.name.clone(),
        normalized_name: usage.normalized_name.clone(),
        is_vertical: usage.is_vertical,
        usages: PgsFontUsages {
            styles: usage.usages.styles.clone(),
            inline_count: usage.usages.inline_count,
        },
    }
}

/// 字体预检：区分命中与缺失，并返回可用字体池。
pub fn check_ass_fonts(usages: &[AssFontUsage], catalog: &PgsFontCatalog) -> PgsFontCheckResult {
    let mut available: HashMap<String, PgsFontSource> = HashMap::new();
    for entry in &catalog.families {
        available
            .entry(family_key(&entry.family))
            .or_insert(entry.source);
    }
    // 同时接受引擎家族名（nameID 1），兼容直接用完整名书写的 ASS。
    for file in &catalog.files {
        let key = family_key(&file.engine_family);
        if !key.is_empty() {
            available.entry(key).or_insert(file.source);
        }
    }

    let mut matched = Vec::new();
    let mut missing = Vec::new();
    for usage in usages {
        let normalized = normalize_font_name(&usage.normalized_name);
        match available.get(&family_key(&normalized.normalized_name)) {
            Some(source) => matched.push(PgsMatchedFontIssue {
                name: usage.name.clone(),
                normalized_name: usage.normalized_name.clone(),
                is_vertical: usage.is_vertical,
                usages: PgsFontUsages {
                    styles: usage.usages.styles.clone(),
                    inline_count: usage.usages.inline_count,
                },
                source: *source,
            }),
            None => missing.push(to_issue(usage)),
        }
    }

    PgsFontCheckResult {
        matched,
        missing,
        available_fonts: catalog.families.clone(),
    }
}

/// 便捷入口：扫描 + 提取 + 预检。
pub fn check_ass_content_fonts(
    ass_content: &str,
    paths: &AppPaths,
    extra_font_dirs: &[PathBuf],
) -> PgsFontCheckResult {
    let catalog = get_pgs_font_catalog(paths, extra_font_dirs);
    check_ass_fonts(&extract_ass_fonts(ass_content), &catalog)
}

/// 协调 PGS 临时目录写入与退出清理的同步门闩。
///
/// - 任何写入操作须先调用 `enter()` 获取读锁并确认未开始退出；
/// - `shutdown_cleanup` 先原子置位 `shutting_down`，再通过 `lock_for_cleanup()` 获取写锁，
///   等待所有已入闸的同步文件写入结束后再删除 `pgs-tmp`。
#[derive(Default)]
pub struct PgsFsGate {
    shutting_down: AtomicBool,
    rw: RwLock<()>,
    #[cfg(any(test, feature = "test-hooks"))]
    pre_font_dir_hook: Mutex<Option<Arc<dyn Fn(&Path) + Send + Sync>>>,
    #[cfg(any(test, feature = "test-hooks"))]
    post_font_dir_hook: Mutex<Option<Arc<dyn Fn(&Path) + Send + Sync>>>,
}

impl PgsFsGate {
    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    pub fn begin_shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
    }

    /// 若未处于退出状态则返回读锁；获取读锁后再次校验，避免与 `lock_for_cleanup()` 竞态。
    pub fn enter(&self) -> Option<RwLockReadGuard<'_, ()>> {
        if self.is_shutting_down() {
            return None;
        }
        let guard = self.rw.read().unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.is_shutting_down() {
            return None;
        }
        Some(guard)
    }

    /// 退出清理专用：置位退出标记并等待所有已入闸的同步写入释放读锁。
    pub fn lock_for_cleanup(&self) -> RwLockWriteGuard<'_, ()> {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.rw.write().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[cfg(any(test, feature = "test-hooks"))]
    pub fn set_font_dir_hooks_for_test(
        &self,
        pre_hook: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
        post_hook: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
    ) {
        *self
            .pre_font_dir_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = pre_hook;
        *self
            .post_font_dir_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = post_hook;
    }

    #[cfg(any(test, feature = "test-hooks"))]
    fn run_pre_font_dir_hook(&self, target_dir: &Path) {
        let hook = self
            .pre_font_dir_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(hook) = hook {
            hook(target_dir);
        }
    }

    #[cfg(any(test, feature = "test-hooks"))]
    fn run_post_font_dir_hook(&self, target_dir: &Path) {
        let hook = self
            .post_font_dir_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(hook) = hook {
            hook(target_dir);
        }
    }
}

#[cfg(any(test, feature = "test-hooks"))]
struct FontDirPostHookGuard<'a> {
    gate: Option<&'a PgsFsGate>,
    target_dir: &'a Path,
}

#[cfg(any(test, feature = "test-hooks"))]
impl Drop for FontDirPostHookGuard<'_> {
    fn drop(&mut self) {
        if let Some(gate) = self.gate {
            gate.run_post_font_dir_hook(self.target_dir);
        }
    }
}

/// 把字体池聚合到一个临时目录供 CLI 使用。
///
/// `catalog.files` 已按「自定义/额外 → 内置」排序，同名文件先到先得；
/// 默认用 symlink（不复制几十 MB 的中文字体），失败时回退 copy。
pub fn build_engine_font_dir(catalog: &PgsFontCatalog, target_dir: &Path) -> (usize, usize) {
    build_engine_font_dir_with_gate(catalog, target_dir, None)
}

/// 带退出同步门闩的字体目录聚合；若已收到退出信号则直接跳过目录创建与复制。
pub fn build_engine_font_dir_with_gate(
    catalog: &PgsFontCatalog,
    target_dir: &Path,
    gate: Option<&PgsFsGate>,
) -> (usize, usize) {
    #[cfg(any(test, feature = "test-hooks"))]
    let _post_guard = FontDirPostHookGuard { gate, target_dir };
    #[cfg(any(test, feature = "test-hooks"))]
    if let Some(gate) = gate {
        gate.run_pre_font_dir_hook(target_dir);
    }

    let _guard = match gate {
        Some(gate) => match gate.enter() {
            Some(guard) => Some(guard),
            None => return (0, 0),
        },
        None => None,
    };

    let _ = std::fs::create_dir_all(target_dir);
    let mut linked = 0usize;
    let mut copied = 0usize;
    let mut used: HashSet<String> = HashSet::new();

    for font in &catalog.files {
        if gate.is_some_and(PgsFsGate::is_shutting_down) {
            break;
        }
        let Some(file_name) = font.file_path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if file_name.is_empty() || !is_engine_font_file(file_name) {
            continue;
        }
        if !used.insert(file_name.to_string()) {
            continue;
        }
        let destination = target_dir.join(file_name);
        if create_symlink(&font.file_path, &destination).is_ok() {
            linked += 1;
            continue;
        }
        if std::fs::copy(&font.file_path, &destination).is_ok() {
            copied += 1;
        }
    }

    (linked, copied)
}

#[cfg(unix)]
fn create_symlink(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(source, destination)
}

#[cfg(windows)]
fn create_symlink(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_file(source, destination)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::AppPaths;

    fn repo_fonts_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../fonts-builtin")
    }

    fn temp_paths() -> (tempfile::TempDir, AppPaths) {
        let dir = tempfile::tempdir().expect("tempdir");
        // portable(exe_dir) 会生成 <exe>/fonts-buildin 等目录布局。
        let paths = AppPaths::portable(dir.path());
        std::fs::create_dir_all(&paths.builtin_fonts_dir).unwrap();
        std::fs::create_dir_all(&paths.custom_fonts_dir).unwrap();
        (dir, paths)
    }

    fn utf16be(text: &str) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(text.len() * 2);
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_be_bytes());
        }
        bytes
    }

    struct NameRecord {
        name_id: u16,
        text: String,
        platform_id: u16,
        encoding_id: u16,
        language_id: u16,
    }

    fn record(name_id: u16, text: &str) -> NameRecord {
        NameRecord {
            name_id,
            text: text.to_string(),
            platform_id: 3,
            encoding_id: 1,
            language_id: 0x0409,
        }
    }

    fn build_name_table(records: &[NameRecord]) -> Vec<u8> {
        let encoded: Vec<Vec<u8>> = records.iter().map(|item| utf16be(&item.text)).collect();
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

    /// 构造 ttf-parser 可解析的最小 sfnt：head/hhea/maxp + name。
    fn build_sfnt(records: &[NameRecord]) -> Vec<u8> {
        let name_table = build_name_table(records);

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
        maxp[4..6].copy_from_slice(&1u16.to_be_bytes());

        let tables: [(&[u8; 4], &[u8]); 4] = [
            (b"head", &head),
            (b"hhea", &hhea),
            (b"maxp", &maxp),
            (b"name", &name_table),
        ];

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

    fn single_weight_font(family: &str, weight: &str) -> Vec<u8> {
        build_sfnt(&[
            record(1, &format!("{family} {weight}")),
            record(4, &format!("{family} {weight}")),
            record(16, family),
        ])
    }

    #[test]
    fn counts_builtin_and_custom_with_file_name_fallback() {
        let (_dir, paths) = temp_paths();
        // 内容不是合法 sfnt 时 listFonts / 扫描都会退回文件名。
        std::fs::write(
            paths.builtin_fonts_dir.join("TestFont-Regular.ttf"),
            vec![1u8; 64],
        )
        .unwrap();
        std::fs::write(paths.builtin_fonts_dir.join("notes.txt"), b"ignore").unwrap();
        std::fs::write(paths.custom_fonts_dir.join("Other.otf"), vec![2u8; 64]).unwrap();

        let catalog = get_pgs_font_catalog(&paths, &[]);
        assert_eq!(catalog.counts.builtin_count, 1);
        assert_eq!(catalog.counts.custom_count, 1);
        assert_eq!(catalog.counts.total_count, 2);
        assert_eq!(catalog.files.len(), 2);
        assert_eq!(catalog.families.len(), 2);
    }

    #[test]
    fn excludes_web_fonts_to_avoid_false_positive_checks() {
        let (_dir, paths) = temp_paths();
        std::fs::write(paths.builtin_fonts_dir.join("Real.ttf"), vec![1u8; 64]).unwrap();
        std::fs::write(paths.builtin_fonts_dir.join("WebOnly.woff2"), vec![2u8; 64]).unwrap();
        std::fs::write(paths.builtin_fonts_dir.join("WebOnly.woff"), vec![3u8; 64]).unwrap();

        let catalog = get_pgs_font_catalog(&paths, &[]);
        assert_eq!(catalog.families.len(), 1);
        assert_eq!(catalog.families[0].family, "Real");
        assert_eq!(catalog.counts.builtin_count, 1);

        let check = check_ass_content_fonts(
            "[Script Info]\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: A,WebOnly,40\n[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi\n",
            &paths,
            &[],
        );
        assert!(check.matched.is_empty());
        assert_eq!(check.missing[0].normalized_name, "WebOnly");
    }

    #[test]
    fn keeps_all_weights_and_links_them_into_engine_dir() {
        let (dir, paths) = temp_paths();
        for name in ["Family-Regular.ttf", "Family-Bold.ttf", "Family-Italic.ttf"] {
            std::fs::write(paths.builtin_fonts_dir.join(name), vec![1u8; 64]).unwrap();
        }
        let catalog = get_pgs_font_catalog(&paths, &[]);
        assert_eq!(catalog.files.len(), 3);
        assert_eq!(catalog.families.len(), 1);
        assert_eq!(catalog.families[0].family, "Family");

        let target = dir.path().join("engine-fonts");
        let (linked, copied) = build_engine_font_dir(&catalog, &target);
        assert_eq!(linked + copied, 3);
        let mut entries: Vec<String> = std::fs::read_dir(&target)
            .unwrap()
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        entries.sort();
        assert_eq!(
            entries,
            vec!["Family-Bold.ttf", "Family-Italic.ttf", "Family-Regular.ttf"]
        );
    }

    #[test]
    fn custom_font_wins_same_file_name() {
        let (_dir, paths) = temp_paths();
        std::fs::write(paths.builtin_fonts_dir.join("Shared.ttf"), vec![1u8; 64]).unwrap();
        std::fs::write(paths.custom_fonts_dir.join("Shared.ttf"), vec![2u8; 64]).unwrap();

        let catalog = get_pgs_font_catalog(&paths, &[]);
        assert_eq!(catalog.files.len(), 1);
        assert_eq!(catalog.files[0].source, PgsFontSource::Custom);
        assert_eq!(catalog.counts.builtin_count, 0);
        assert_eq!(catalog.counts.custom_count, 1);
    }

    #[test]
    fn single_weight_font_exposes_engine_rename_and_matches_both_names() {
        let (_dir, paths) = temp_paths();
        std::fs::write(
            paths.builtin_fonts_dir.join("FancyFamily-Medium.ttf"),
            single_weight_font("Fancy Family", "Medium"),
        )
        .unwrap();

        let catalog = get_pgs_font_catalog(&paths, &[]);
        assert_eq!(
            catalog.engine_renames,
            vec![PgsEngineFontRename {
                from: "Fancy Family".to_string(),
                to: "Fancy Family Medium".to_string(),
            }]
        );

        let ass = "[Script Info]
[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: A,Fancy Family,40
Style: B,Fancy Family Medium,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi
";
        let check = check_ass_content_fonts(ass, &paths, &[]);
        assert!(check.missing.is_empty());
        assert_eq!(check.matched.len(), 2);
        assert!(check
            .matched
            .iter()
            .all(|item| item.source == PgsFontSource::Builtin));
    }

    #[test]
    fn standard_mode_scans_user_and_install_dirs_with_priority() {
        let dir = tempfile::tempdir().unwrap();
        let resource_dir = dir.path().join("resources");
        std::fs::create_dir_all(resource_dir.join("fonts-builtin")).unwrap();
        let paths = AppPaths::standard(
            dir.path().join("exe"),
            dir.path().join("appdata"),
            Some(resource_dir),
            None,
        );
        let install_dir = paths.app_fonts_dir.clone().unwrap();
        std::fs::create_dir_all(&paths.builtin_fonts_dir).unwrap();
        std::fs::create_dir_all(&paths.custom_fonts_dir).unwrap();
        std::fs::create_dir_all(&install_dir).unwrap();

        let user_shared_bytes = single_weight_font("User Shared", "Regular");
        std::fs::write(paths.custom_fonts_dir.join("Shared.ttf"), &user_shared_bytes).unwrap();
        std::fs::write(
            install_dir.join("Shared.ttf"),
            single_weight_font("Install Shared", "Regular"),
        )
        .unwrap();
        std::fs::write(
            install_dir.join("InstallOnly.ttf"),
            single_weight_font("Install Only", "Regular"),
        )
        .unwrap();

        let catalog = get_pgs_font_catalog(&paths, &[]);
        assert_eq!(catalog.counts.custom_count, 2);
        assert_eq!(catalog.counts.builtin_count, 0);
        assert_eq!(catalog.files.len(), 2);
        let shared = catalog
            .files
            .iter()
            .find(|file| file.file_path.ends_with("Shared.ttf"))
            .expect("shared font present");
        assert_eq!(shared.source, PgsFontSource::Custom);
        assert_eq!(shared.family, "User Shared");
        assert!(shared
            .file_path
            .starts_with(paths.custom_fonts_dir.canonicalize().unwrap()));
        assert!(catalog
            .files
            .iter()
            .any(|file| file.file_path.ends_with("InstallOnly.ttf")));

        let target = dir.path().join("engine-fonts");
        let (linked, copied) = build_engine_font_dir(&catalog, &target);
        assert_eq!(linked + copied, 2);
        let mut entries: Vec<String> = std::fs::read_dir(&target)
            .unwrap()
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        entries.sort();
        assert_eq!(entries, vec!["InstallOnly.ttf", "Shared.ttf"]);
        assert_eq!(
            std::fs::read(target.join("Shared.ttf")).unwrap(),
            user_shared_bytes,
            "shared engine font must come from user dir"
        );
    }

    #[test]
    fn real_builtin_fonts_expose_noto_engine_rename() {
        let builtin = repo_fonts_dir();
        if !builtin.join("NotoSansSC-Medium.ttf").is_file() {
            eprintln!("skip: fonts-builtin missing at {}", builtin.display());
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let repo_root = builtin.parent().expect("repo root").to_path_buf();
        let paths = AppPaths::standard(
            dir.path().join("exe"),
            dir.path().to_path_buf(),
            None,
            Some(repo_root),
        );
        std::fs::create_dir_all(&paths.custom_fonts_dir).unwrap();

        let catalog = get_pgs_font_catalog(&paths, &[]);
        assert_eq!(catalog.counts.builtin_count, 5);
        for family in [
            "Noto Sans SC",
            "Noto Sans JP",
            "Pretendard",
            "Roboto",
            "Roboto Condensed",
        ] {
            assert!(
                catalog.families.iter().any(|item| item.family == family),
                "缺少字体家族 {family}"
            );
        }
        assert!(catalog
            .engine_renames
            .iter()
            .any(|item| { item.from == "Noto Sans SC" && item.to == "Noto Sans SC Medium" }));

        let check = check_ass_content_fonts(
            "[Script Info]\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: A,Noto Sans SC,40\nStyle: B,Noto Sans SC Medium,40\n[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,A,,0,0,0,,hi\n",
            &paths,
            &[],
        );
        assert!(check.missing.is_empty());
        assert!(check
            .matched
            .iter()
            .all(|item| item.source == PgsFontSource::Builtin));
    }
}
