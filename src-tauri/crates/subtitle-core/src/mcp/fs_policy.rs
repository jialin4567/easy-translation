//! MCP 统一文件访问安全策略：白名单路径校验、无跟随字幕读取与受控原子导出。
//!
//! 本模块只依赖标准库与 `types::McpPolicySnapshot`，不耦合协议层或进程管理器。
//! 安全约束：
//! 1. 所有路径必须为绝对路径，拒绝空路径、NUL/控制字符、`..` 上级目录段与
//!    `http://` / `file:` / `concat:` 等协议样式字符串；
//! 2. 从根到叶逐级 `symlink_metadata` 检查，拒绝符号链接与 Windows 重解析点；
//! 3. 标准化后的目标必须位于 `allowed_directories` 中经复核仍未发生变化的非符号链接目录之下；
//! 4. Unix 字幕读取从白名单根目录句柄开始，用 `openat(..., O_NOFOLLOW)` 逐级目录遍历，
//!    再相对已验证父目录 `openat` 打开文件，并在同一文件句柄上复核普通文件与大小上限；
//! 5. Unix 导出把已验证目标目录固定为目录句柄，暂存、原子发布、清理与 `fsync` 全部相对
//!    该句柄执行；任何不支持原子发布的场景一律显式失败，绝不降级为渐进覆盖写入。

use std::cell::Cell;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(test)]
use std::cell::RefCell;

use super::types::McpPolicySnapshot;

/// 字幕文本白名单读取扩展名（大小写不敏感）。
pub const SUBTITLE_READ_EXTENSIONS: &[&str] = &[".srt", ".ass"];
/// 单次字幕文件读取上限（10 MiB）。
pub const MAX_SUBTITLE_FILE_BYTES: usize = 10 * 1024 * 1024;
/// 视频规格探测路径白名单扩展名（大小写不敏感）。
pub const VIDEO_PROBE_EXTENSIONS: &[&str] = &[
    ".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v", ".ts", ".m2ts", ".flv", ".wmv",
];
/// 受控导出允许的扩展名（大小写不敏感）。
pub const EXPORT_EXTENSIONS: &[&str] = &[".srt", ".ass", ".sup"];
/// 导出文件名（最终名称）字节上限。
pub const MAX_EXPORT_FILE_NAME_BYTES: usize = 200;
/// 默认导出目录名（位于应用数据目录下）。
pub const DEFAULT_EXPORTS_DIR_NAME: &str = "exports";

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

static EXPORT_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 文件访问策略错误分类。
#[derive(Debug, thiserror::Error)]
pub enum FsPolicyError {
    /// 缺少 `file_access` / `local_process` 等所需权限档位。
    #[error("MCP 权限不足：缺少所需的文件访问权限档位")]
    PermissionDenied,
    /// 路径词法非法（空、相对、`..`、控制字符、协议样式字符串等）。
    #[error("路径非法：{0}")]
    InvalidPath(String),
    /// 路径任一分量（含白名单根）为符号链接或重解析点。
    #[error("路径包含符号链接或重解析点，拒绝访问：{0}")]
    SymlinkNotAllowed(String),
    /// 标准化目标不在任何有效白名单目录内。
    #[error("路径不在 MCP 允许访问目录白名单内：{0}")]
    OutsideAllowedDirectories(String),
    /// 路径不存在。
    #[error("路径不存在：{0}")]
    NotFound(String),
    /// 路径不是普通文件（目录、设备、套接字等）。
    #[error("路径不是普通文件：{0}")]
    NotRegularFile(String),
    /// 扩展名不在调用方允许列表内。
    #[error("文件扩展名不在允许列表内：{0}")]
    DisallowedExtension(String),
    /// 文件字节数超过上限。
    #[error("文件过大（上限 {limit} 字节，实际 {actual} 字节）：{path}")]
    FileTooLarge {
        path: String,
        actual: u64,
        limit: u64,
    },
    /// 文本文件不是合法 UTF-8。
    #[error("文件不是合法 UTF-8 文本：{0}")]
    InvalidUtf8(String),
    /// 导出文件名不合法。
    #[error("文件名非法：{0}")]
    InvalidFileName(String),
    /// 目标文件已存在且未允许覆盖。
    #[error("目标文件已存在，且未允许覆盖")]
    AlreadyExists,
    /// 文件系统不支持原子独占发布（硬链接不可用），禁止降级写入。
    #[error("文件系统不支持原子独占发布（硬链接不可用），已拒绝降级写入")]
    AtomicPublishUnsupported,
    /// 当前平台不支持受控覆盖导出。
    #[error("当前平台不支持受控覆盖导出")]
    OverwriteUnsupported,
    /// 上层提交钩子拒绝/取消提交（例如鉴权闸门未授权或停机取消）。
    #[error("导出提交被拒绝或取消：{0}")]
    CommitRejected(String),
    /// 其余文件系统 I/O 失败。
    #[error("{context}：{source}")]
    Io {
        context: String,
        #[source]
        source: io::Error,
    },
}

impl FsPolicyError {
    fn io(context: impl Into<String>, source: io::Error) -> Self {
        Self::Io {
            context: context.into(),
            source,
        }
    }
}

/// 白名单校验后的导出目标。
///
/// 字段保持私有以确保只能由 [`resolve_export_target`] 构造，避免绕过权限、
/// 白名单与文件名校验直接伪造任意目标路径。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedExportTarget {
    target_path: PathBuf,
    canonical_dir: PathBuf,
    anchor_dir: PathBuf,
    relative_dir: PathBuf,
    #[cfg(unix)]
    expected_anchor_id: unix_fs::FileIdentity,
    #[cfg(unix)]
    expected_dir_id: unix_fs::FileIdentity,
    #[cfg(windows)]
    expected_anchor_id: windows_fs::WinFileIdentity,
    #[cfg(windows)]
    expected_dir_id: windows_fs::WinFileIdentity,
    file_name: String,
    extension: String,
}

impl ResolvedExportTarget {
    /// 最终导出文件路径（位于经校验的目录内）。
    pub fn target_path(&self) -> &Path {
        &self.target_path
    }

    /// 经标准化且通过白名单复核的父目录。
    pub fn canonical_dir(&self) -> &Path {
        &self.canonical_dir
    }

    /// 规范化后的安全文件名（含小写扩展名）。
    pub fn file_name(&self) -> &str {
        &self.file_name
    }

    /// 规范化为小写且带前导点号的扩展名（如 `.sup`）。
    pub fn extension(&self) -> &str {
        &self.extension
    }
}

/// 经白名单校验并读取成功的字幕文本文件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WhitelistedSubtitleFile {
    /// 标准化后的真实文件路径。
    pub canonical_path: PathBuf,
    /// 规范化后的小写扩展名（含前导 `.`，如 `.srt`）。
    pub extension: String,
    /// 严格 UTF-8 解码并去除开头 BOM 后的文本内容。
    pub content: String,
    /// 从磁盘实际读取的原始字节数（若存在 BOM 则包含 BOM 字节）。
    pub size_bytes: u64,
}

fn is_symlink_or_reparse(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn map_metadata_error(context: &str, path: &Path, err: io::Error) -> FsPolicyError {
    if err.kind() == io::ErrorKind::NotFound {
        FsPolicyError::NotFound(path.display().to_string())
    } else {
        FsPolicyError::io(format!("{context}（{}）", path.display()), err)
    }
}

/// 路径词法校验：拒绝空路径、NUL/控制字符、协议样式字符串、相对路径与 `..` 分量。
fn validate_path_lexical(path: &Path) -> Result<(), FsPolicyError> {
    if path.as_os_str().is_empty() {
        return Err(FsPolicyError::InvalidPath("路径不能为空".to_string()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        if path
            .as_os_str()
            .as_bytes()
            .iter()
            .any(|byte| *byte == 0 || *byte < 0x20 || *byte == 0x7f)
        {
            return Err(FsPolicyError::InvalidPath(
                "路径包含 NUL 或控制字符".to_string(),
            ));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        if path
            .as_os_str()
            .encode_wide()
            .any(|unit| unit == 0 || unit < 0x20 || unit == 0x7f)
        {
            return Err(FsPolicyError::InvalidPath(
                "路径包含 NUL 或控制字符".to_string(),
            ));
        }
    }
    let lossy = path.to_string_lossy();
    if lossy.chars().any(|ch| ch.is_control()) {
        return Err(FsPolicyError::InvalidPath(
            "路径包含 NUL 或控制字符".to_string(),
        ));
    }
    let lower = lossy.to_ascii_lowercase();
    if lower.contains("://") || lower.contains("file:") || lower.contains("concat:") {
        return Err(FsPolicyError::InvalidPath(
            "路径不能包含协议样式字符串".to_string(),
        ));
    }
    if !path.is_absolute() {
        return Err(FsPolicyError::InvalidPath(format!(
            "路径必须为绝对路径：{}",
            path.display()
        )));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(FsPolicyError::InvalidPath(format!(
            "路径不能包含上级目录段（..）：{}",
            path.display()
        )));
    }
    Ok(())
}

/// 去除绝对路径中的多余 `.` 与尾部斜杠，纯词法规范化（不跟随符号链接）。
fn lexical_normalize_path(path: &Path) -> Result<PathBuf, FsPolicyError> {
    #[cfg(windows)]
    {
        if let Some(raw) = path.to_str() {
            if raw.starts_with(r"\\?\") && parse_windows_lexical_path(raw).is_none() {
                return Err(FsPolicyError::InvalidPath(format!(
                    "Windows verbatim 路径包含非法分隔符、空分量或点分量：{}",
                    path.display()
                )));
            }
        }
    }
    validate_path_lexical(path)?;
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                normalized.push(component.as_os_str());
            }
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(FsPolicyError::InvalidPath(format!(
                    "路径不能包含上级目录段（..）：{}",
                    path.display()
                )));
            }
        }
    }
    Ok(normalized)
}

/// Win32 标准（非 `\\?\`）路径的最大 UTF-16 长度阈值（`MAX_PATH - 12` 的保守上限）。
#[cfg(any(windows, test))]
const WINDOWS_STANDARD_PATH_MAX_UTF16_LEN: usize = 248;

#[cfg(any(not(unix), test))]
fn is_windows_path_separator(ch: char) -> bool {
    ch == '\\' || ch == '/'
}

#[cfg(any(not(unix), test))]
fn is_windows_path_separator_byte(byte: u8) -> bool {
    byte == b'\\' || byte == b'/'
}

#[cfg(any(windows, test))]
fn is_safe_windows_standard_component(segment: &str) -> bool {
    if segment.is_empty()
        || segment == "."
        || segment == ".."
        || segment.ends_with('.')
        || segment.ends_with(' ')
    {
        return false;
    }
    if segment.chars().any(|ch| {
        ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*')
    }) {
        return false;
    }
    let stem = segment.split('.').next().unwrap_or(segment).trim();
    !is_windows_reserved_dos_device_name(stem)
}

#[cfg(any(windows, test))]
fn is_windows_reserved_dos_device_name(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let suffix = upper
        .strip_prefix("COM")
        .or_else(|| upper.strip_prefix("LPT"));
    let Some(suffix) = suffix else {
        return false;
    };
    let mut chars = suffix.chars();
    match (chars.next(), chars.next()) {
        (
            Some(
                '0'..='9' | '\u{00B9}' | '\u{00B2}' | '\u{00B3}',
            ),
            None,
        ) => true,
        _ => false,
    }
}

/// 安全地把 Windows verbatim 路径（`\\?\F:\...` / `\\?\UNC\srv\sh\...`）简化为标准 Win32 路径。
///
/// 仅在满足以下全部条件时才剥离 `\\?\` 前缀并大写盘符：
/// - 目标路径是合法的盘符绝对路径（`X:\...`）或 UNC 路径（`UNC\srv\sh...`）；
/// - 路径中不包含 `/`、不存在连续 `\\`、不包含 `.` / `..` 分量且不以 `.` 或空格结尾；
/// - 简化后的 UTF-16 长度严格小于 248；
/// - 所有路径分量均不匹配 Windows 保留设备名（含 `COM0`..`COM9`/`COM¹`/`COM²`/`COM³`
///   与 `LPT0`..`LPT9`/`LPT¹`/`LPT²`/`LPT³`），也不包含控制字符或 Win32 非法字符。
///
/// 任何不确定或可能触发 Win32 特殊语义的情况都原样返回，避免引入行为回归。
#[cfg(any(windows, test))]
pub(crate) fn simplify_windows_verbatim_path(path: &str) -> String {
    let Some(parsed) = parse_windows_verbatim_path(path) else {
        return path.to_string();
    };
    if path.ends_with('.') || path.ends_with(' ') {
        return path.to_string();
    }
    let components_safe = match &parsed {
        ParsedWindowsLexicalPath::Drive {
            normal_components, ..
        } => normal_components
            .iter()
            .all(|segment| is_safe_windows_standard_component(segment)),
        ParsedWindowsLexicalPath::Unc {
            server,
            share,
            normal_components,
        } => {
            is_safe_windows_standard_component(server)
                && is_safe_windows_standard_component(share)
                && normal_components
                    .iter()
                    .all(|segment| is_safe_windows_standard_component(segment))
        }
    };
    if !components_safe {
        return path.to_string();
    }
    let rest = &path[4..];
    let candidate = match &parsed {
        ParsedWindowsLexicalPath::Drive { drive, .. } => {
            let tail = &rest[3..];
            format!("{drive}:\\{tail}")
        }
        ParsedWindowsLexicalPath::Unc { .. } => {
            let tail = &rest[4..];
            format!(r"\\{tail}")
        }
    };
    if candidate.encode_utf16().count() < WINDOWS_STANDARD_PATH_MAX_UTF16_LEN {
        candidate
    } else {
        path.to_string()
    }
}

/// 校验传给 `NtSetInformationFile(FileRenameInformation)` 的相对目标名。
///
/// 只允许单一安全文件名分量：禁止空串、`.` / `..`、路径分隔符、NUL 与冒号
/// （防止盘符前缀或 NTFS 备用数据流语法）。重命名始终以已验证目录句柄为
/// `RootDirectory` 解析，不重新解析父路径。
#[cfg(any(windows, test))]
pub(crate) fn validate_windows_relative_rename_name(
    target_name: &str,
) -> Result<&str, String> {
    if target_name.is_empty()
        || target_name == "."
        || target_name == ".."
        || target_name.contains('\\')
        || target_name.contains('/')
        || target_name.contains('\0')
        || target_name.contains(':')
    {
        return Err(format!("导出目标文件名非法：{target_name}"));
    }
    Ok(target_name)
}

/// 计算 `NtFileRenameInformation` 变长缓冲区的字段长度与总字节数。
///
/// 返回 `(FileNameLength 字节数, 传入 NtSetInformationFile 的 length)`；
/// `FileNameLength` 为 UTF-16 字节数且不包含结尾 NUL，`length` 至少覆盖结构体本身。
#[cfg(any(windows, test))]
pub(crate) fn compute_file_rename_buffer_layout(
    header_offset: usize,
    struct_size: usize,
    utf16_len: usize,
) -> Result<(u32, usize), String> {
    if utf16_len == 0 {
        return Err("导出目标文件名为空".to_string());
    }
    let name_bytes = utf16_len
        .checked_mul(std::mem::size_of::<u16>())
        .and_then(|bytes| u32::try_from(bytes).ok())
        .ok_or_else(|| "导出目标文件名过长".to_string())?;
    let total_bytes = header_offset
        .checked_add(name_bytes as usize)
        .map(|bytes| bytes.max(struct_size))
        .ok_or_else(|| "导出目标文件名过长".to_string())?;
    u32::try_from(total_bytes).map_err(|_| "导出目标文件名过长".to_string())?;
    Ok((name_bytes, total_bytes))
}

/// WDK `FILE_RENAME_INFORMATION` 布局，用于 `NtSetInformationFile(FileRenameInformation = 10)`。
///
/// 字段仅通过原始指针写入，因此允许 dead_code 以免 Windows 构建触发告警。
#[cfg(any(windows, test))]
#[allow(dead_code)]
#[repr(C)]
pub(crate) struct NtFileRenameInformation {
    pub(crate) replace_if_exists: u8,
    pub(crate) root_directory: *mut std::ffi::c_void,
    pub(crate) file_name_length: u32,
    pub(crate) file_name: [u16; 1],
}

#[cfg(any(not(unix), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedWindowsLexicalPath {
    Drive {
        drive: char,
        normal_components: Vec<String>,
    },
    Unc {
        server: String,
        share: String,
        normal_components: Vec<String>,
    },
}

#[cfg(any(not(unix), test))]
impl ParsedWindowsLexicalPath {
    fn normal_components(&self) -> &[String] {
        match self {
            Self::Drive {
                normal_components, ..
            }
            | Self::Unc {
                normal_components, ..
            } => normal_components.as_slice(),
        }
    }

    fn normalized_key(&self) -> String {
        match self {
            Self::Drive {
                drive,
                normal_components,
            } => {
                let mut key = String::new();
                key.push(*drive);
                key.push_str(":\\");
                for (index, component) in normal_components.iter().enumerate() {
                    if index > 0 {
                        key.push('\\');
                    }
                    key.push_str(&component.to_ascii_lowercase());
                }
                key
            }
            Self::Unc {
                server,
                share,
                normal_components,
            } => {
                let mut key = String::from(r"\\");
                key.push_str(&server.to_ascii_lowercase());
                key.push('\\');
                key.push_str(&share.to_ascii_lowercase());
                for component in normal_components {
                    key.push('\\');
                    key.push_str(&component.to_ascii_lowercase());
                }
                key
            }
        }
    }
}

#[cfg(any(not(unix), test))]
fn collect_windows_normal_components<'a>(
    segments: impl Iterator<Item = &'a str>,
) -> Option<Vec<String>> {
    let mut components = Vec::new();
    for segment in segments {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return None;
        }
        components.push(segment.to_string());
    }
    Some(components)
}

/// 严格解析 verbatim 路径中根之后的分量：只按 `\` 拆分，不剥离尾部分隔符、
/// 不跳过空分量、`.` 或 `..`；任何空分量（含非根路径末尾的 `\`）都会导致失败。
#[cfg(any(not(unix), test))]
fn collect_windows_verbatim_components(tail: &str) -> Option<Vec<String>> {
    if tail.contains('/') {
        return None;
    }
    if tail.is_empty() {
        return Some(Vec::new());
    }
    let mut components = Vec::new();
    for segment in tail.split('\\') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return None;
        }
        components.push(segment.to_string());
    }
    Some(components)
}

/// 共享的 verbatim 路径结构解析：盘符根 `\\?\X:\` 与 UNC 共享根
/// `\\?\UNC\srv\share\` 允许根自身（0 个普通分量），根之后的非根路径
/// 不允许尾随 `\` 或任何空分量。
#[cfg(any(not(unix), test))]
fn parse_windows_verbatim_path(path: &str) -> Option<ParsedWindowsLexicalPath> {
    let rest = path.strip_prefix(r"\\?\")?;
    if rest.contains('/') {
        return None;
    }
    let rest_bytes = rest.as_bytes();
    if rest_bytes.len() >= 3
        && rest_bytes[0].is_ascii_alphabetic()
        && rest_bytes[1] == b':'
        && rest_bytes[2] == b'\\'
    {
        let drive = rest_bytes[0].to_ascii_uppercase() as char;
        let normal_components = collect_windows_verbatim_components(&rest[3..])?;
        return Some(ParsedWindowsLexicalPath::Drive {
            drive,
            normal_components,
        });
    }
    if rest_bytes.len() >= 4
        && rest_bytes[..3].eq_ignore_ascii_case(b"UNC")
        && rest_bytes[3] == b'\\'
    {
        let tail = &rest[4..];
        if tail.is_empty() {
            return None;
        }
        let (server, after_server) = tail.split_once('\\')?;
        if server.is_empty() || matches!(server, "." | "..") {
            return None;
        }
        if after_server.is_empty() {
            return None;
        }
        let (share, normal_components) = match after_server.split_once('\\') {
            Some((share, remainder)) => {
                if share.is_empty() || matches!(share, "." | "..") {
                    return None;
                }
                let components = if remainder.is_empty() {
                    Vec::new()
                } else {
                    collect_windows_verbatim_components(remainder)?
                };
                (share, components)
            }
            None => {
                if matches!(after_server, "." | "..") {
                    return None;
                }
                (after_server, Vec::new())
            }
        };
        return Some(ParsedWindowsLexicalPath::Unc {
            server: server.to_string(),
            share: share.to_string(),
            normal_components,
        });
    }
    None
}

#[cfg(any(not(unix), test))]
fn parse_windows_lexical_path(path: &str) -> Option<ParsedWindowsLexicalPath> {
    if path.is_empty() {
        return None;
    }
    let bytes = path.as_bytes();
    let starts_with_two_separators = bytes.len() >= 2
        && is_windows_path_separator_byte(bytes[0])
        && is_windows_path_separator_byte(bytes[1]);
    if path.starts_with(r"\\?\") {
        return parse_windows_verbatim_path(path);
    }
    if starts_with_two_separators && bytes.len() >= 3 && bytes[2] == b'?' {
        return None;
    }
    if starts_with_two_separators
        && bytes.len() >= 4
        && bytes[2] == b'.'
        && is_windows_path_separator_byte(bytes[3])
    {
        return None;
    }
    if starts_with_two_separators {
        let rest = &path[2..];
        let mut segments = rest.split(is_windows_path_separator);
        let server = segments.next()?;
        let share = segments.next()?;
        if server.is_empty()
            || share.is_empty()
            || matches!(server, "." | "..")
            || matches!(share, "." | "..")
        {
            return None;
        }
        let normal_components = collect_windows_normal_components(segments)?;
        return Some(ParsedWindowsLexicalPath::Unc {
            server: server.to_string(),
            share: share.to_string(),
            normal_components,
        });
    }
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && is_windows_path_separator_byte(bytes[2])
    {
        let drive = bytes[0].to_ascii_uppercase() as char;
        let normal_components =
            collect_windows_normal_components(path[3..].split(is_windows_path_separator))?;
        return Some(ParsedWindowsLexicalPath::Drive {
            drive,
            normal_components,
        });
    }
    None
}

/// Windows 词法根目录匹配结果：包含归一化后的特异度与目标剩余相对分量。
#[cfg(any(not(unix), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WindowsRootMatch {
    pub root_normal_component_count: usize,
    pub normalized_root_key_len: usize,
    pub relative_components: Vec<String>,
}

#[cfg(any(not(unix), test))]
impl WindowsRootMatch {
    pub(crate) fn specificity(&self) -> (usize, usize) {
        (self.root_normal_component_count, self.normalized_root_key_len)
    }

    pub(crate) fn relative_path(&self) -> PathBuf {
        let mut path = PathBuf::new();
        for component in &self.relative_components {
            path.push(component);
        }
        path
    }
}

/// 纯词法剥离 Windows 白名单根目录前缀（同时兼容 `F:\...`、`\\?\F:\...`、
/// `\\server\share\...`、`\\?\UNC\server\share\...` 与 `/`/`\` 混用）。
///
/// 根目录与目标均须为绝对盘符或 UNC 路径，任意 `..` 分量直接拒绝；
/// 根目录必须至少包含一个普通分量（禁止根目录白名单）；verbatim 路径严格仅按 `\\`
/// 分隔且不归一化 `/` 或 `.`；盘符/UNC 根/分量比较使用 ASCII 大小写不敏感匹配
/// （`eq_ignore_ascii_case`，避免 Unicode 大小写多字符展开）并严格按分量边界匹配。
#[cfg(any(not(unix), test))]
pub(crate) fn strip_windows_lexical_root_str(
    root: &str,
    target: &str,
) -> Option<WindowsRootMatch> {
    let root_parsed = parse_windows_lexical_path(root)?;
    let target_parsed = parse_windows_lexical_path(target)?;
    match (&root_parsed, &target_parsed) {
        (
            ParsedWindowsLexicalPath::Drive { drive: rd, .. },
            ParsedWindowsLexicalPath::Drive { drive: td, .. },
        ) if rd == td => {}
        (
            ParsedWindowsLexicalPath::Unc {
                server: rs,
                share: rsh,
                ..
            },
            ParsedWindowsLexicalPath::Unc {
                server: ts,
                share: tsh,
                ..
            },
        ) if rs.eq_ignore_ascii_case(ts) && rsh.eq_ignore_ascii_case(tsh) => {}
        _ => return None,
    }
    let root_components = root_parsed.normal_components();
    if root_components.is_empty() {
        return None;
    }
    let target_components = target_parsed.normal_components();
    if target_components.len() < root_components.len() {
        return None;
    }
    for (root_component, target_component) in root_components
        .iter()
        .zip(target_components.iter())
    {
        if !root_component.eq_ignore_ascii_case(target_component) {
            return None;
        }
    }
    Some(WindowsRootMatch {
        root_normal_component_count: root_components.len(),
        normalized_root_key_len: root_parsed.normalized_key().len(),
        relative_components: target_components[root_components.len()..].to_vec(),
    })
}

/// 纯词法剥离白名单根目录前缀（要求 `normalized_root` 不是文件系统根目录），
/// 同时返回 `(根普通分量数, 归一化根键长度)` 特异度用于最长根选择。
fn strip_lexical_root(
    normalized_root: &Path,
    normalized_target: &Path,
) -> Option<(PathBuf, (usize, usize))> {
    if normalized_root.parent().is_none() {
        return None;
    }
    #[cfg(unix)]
    {
        let relative = normalized_target.strip_prefix(normalized_root).ok()?.to_path_buf();
        let normal_component_count = normalized_root
            .components()
            .filter(|component| matches!(component, Component::Normal(_)))
            .count();
        let normalized_key_len = normalized_root.to_str()?.len();
        Some((relative, (normal_component_count, normalized_key_len)))
    }
    #[cfg(not(unix))]
    {
        let root_str = normalized_root.to_str()?;
        let target_str = normalized_target.to_str()?;
        let root_match = strip_windows_lexical_root_str(root_str, target_str)?;
        let relative = root_match.relative_path();
        Some((relative, root_match.specificity()))
    }
}

/// 逐级检查绝对路径的每个前缀分量（从根到叶）均为非符号链接/非重解析点且存在，
/// 并返回无符号链接解析的真实路径（不依赖 `canonicalize()` 进行授权）。
pub fn validate_no_symlink_components(path: &Path) -> Result<PathBuf, FsPolicyError> {
    let normalized = lexical_normalize_path(path)?;
    #[cfg(unix)]
    {
        unix_fs::validate_path_nofollow(&normalized)?;
        Ok(normalized)
    }
    #[cfg(windows)]
    {
        windows_fs::validate_path_no_reparse(&normalized)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let components: Vec<Component<'_>> = normalized.components().collect();
        let last_normal_index = components
            .iter()
            .rposition(|component| matches!(component, Component::Normal(_)));
        let mut prefix = PathBuf::new();
        for (index, component) in components.into_iter().enumerate() {
            match component {
                Component::Prefix(_) | Component::RootDir => {
                    prefix.push(component.as_os_str());
                }
                Component::CurDir => {}
                Component::ParentDir => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "路径不能包含上级目录段（..）：{}",
                        path.display()
                    )));
                }
                Component::Normal(part) => {
                    prefix.push(part);
                    let metadata = fs::symlink_metadata(&prefix)
                        .map_err(|err| map_metadata_error("检查路径分量失败", &prefix, err))?;
                    if is_symlink_or_reparse(&metadata) {
                        return Err(FsPolicyError::SymlinkNotAllowed(
                            prefix.display().to_string(),
                        ));
                    }
                    if Some(index) != last_normal_index && !metadata.is_dir() {
                        return Err(FsPolicyError::InvalidPath(format!(
                            "路径中间分量不是目录：{}",
                            prefix.display()
                        )));
                    }
                }
            }
        }
        Ok(normalized)
    }
}

/// 纯词法匹配 `normalized_target` 所属的最长配置白名单根目录，返回 `(raw_root, relative_path)`。
///
/// 不调用 `canonicalize()`；根目录及其下的每级目录将在随后通过句柄 / `openat(O_NOFOLLOW)`
/// 直接从文件系统根打开并核对身份。
fn find_matching_raw_allowed_root(
    policy: &McpPolicySnapshot,
    normalized_target: &Path,
) -> Result<(PathBuf, PathBuf), FsPolicyError> {
    let mut matched: Option<(PathBuf, PathBuf, (usize, usize))> = None;
    for allowed_root in policy.allowed_directories.iter() {
        let Ok(norm_root) = lexical_normalize_path(allowed_root) else {
            continue;
        };
        let Some((relative, specificity)) = strip_lexical_root(&norm_root, normalized_target)
        else {
            continue;
        };
        let replace = matched
            .as_ref()
            .map(|(_, _, current_specificity)| specificity > *current_specificity)
            .unwrap_or(true);
        if replace {
            matched = Some((norm_root, relative, specificity));
        }
    }
    matched
        .map(|(raw_root, relative, _)| (raw_root, relative))
        .ok_or_else(|| {
            FsPolicyError::OutsideAllowedDirectories(normalized_target.display().to_string())
        })
}

fn extension_matches_allowed(extension: &str, allowed_extensions: &[&str]) -> Option<String> {
    if !extension.starts_with('.') {
        return None;
    }
    let lower = extension.to_ascii_lowercase();
    for allowed in allowed_extensions {
        if allowed.starts_with('.') && allowed.eq_ignore_ascii_case(&lower) {
            return Some(allowed.to_ascii_lowercase());
        }
    }
    None
}

fn validate_path_extension(
    path: &Path,
    allowed_extensions: &[&str],
) -> Result<String, FsPolicyError> {
    let Some(extension) = path.extension().and_then(|raw| raw.to_str()) else {
        return Err(FsPolicyError::DisallowedExtension(format!(
            "{}（缺少扩展名）",
            path.display()
        )));
    };
    let dot_extension = format!(".{}", extension.to_ascii_lowercase());
    match extension_matches_allowed(&dot_extension, allowed_extensions) {
        Some(canonical) => Ok(canonical),
        None => Err(FsPolicyError::DisallowedExtension(format!(
            "{dot_extension}（{}）",
            path.display()
        ))),
    }
}

/// 校验白名单字幕/媒体读取路径：要求 `file_access` 权限、全路径无符号链接、
/// 普通文件且扩展名位于调用方允许列表、并位于 `allowed_directories` 之内。
///
/// 返回无符号链接解析后的真实路径。
pub fn validate_whitelisted_read_path(
    policy: &McpPolicySnapshot,
    path: &Path,
    allowed_extensions: &[&str],
) -> Result<PathBuf, FsPolicyError> {
    if !policy.permissions.file_access {
        return Err(FsPolicyError::PermissionDenied);
    }
    let normalized_path = lexical_normalize_path(path)?;
    let (raw_root, relative_path) = find_matching_raw_allowed_root(policy, &normalized_path)?;

    #[cfg(unix)]
    {
        unix_fs::validate_read_target_nofollow(
            &raw_root,
            &relative_path,
            &normalized_path,
            allowed_extensions,
        )?;
        Ok(normalized_path)
    }
    #[cfg(windows)]
    {
        let final_path = windows_fs::validate_read_target_no_reparse(
            &raw_root,
            &relative_path,
            &normalized_path,
            allowed_extensions,
        )?;
        Ok(final_path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (raw_root, relative_path);
        let validated = validate_no_symlink_components(&normalized_path)?;
        let metadata = fs::symlink_metadata(&validated)
            .map_err(|err| map_metadata_error("检查读取目标失败", &validated, err))?;
        if is_symlink_or_reparse(&metadata) {
            return Err(FsPolicyError::SymlinkNotAllowed(
                validated.display().to_string(),
            ));
        }
        if !metadata.is_file() {
            return Err(FsPolicyError::NotRegularFile(
                validated.display().to_string(),
            ));
        }
        validate_path_extension(&validated, allowed_extensions)?;
        Ok(validated)
    }
}

/// 读取白名单内 `.srt` / `.ass` 字幕文本：
/// - Unix 上先纯词法匹配原始白名单根目录并由 `/` 逐级 `openat(..., O_NOFOLLOW)`
///   固定根目录与父目录身份，再从根目录句柄逐级 `openat(..., O_NOFOLLOW)` 到父目录并核对
///   `(st_dev, st_ino)`，最后相对父目录打开文件并在同一文件句柄上 `fstat` 复核普通文件与大小上限；
/// - Windows 使用 `FILE_FLAG_OPEN_REPARSE_POINT` 打开根目录与目标文件并由 `GetFinalPathNameByHandleW`
///   证明目标无重解析点且严格位于已验证白名单根目录内；
/// - 有界读取至多 `MAX_SUBTITLE_FILE_BYTES + 1` 字节，超限即拒绝；
/// - 严格 UTF-8 解码并剥离开头 UTF-8 BOM。
pub fn read_whitelisted_subtitle_text(
    policy: &McpPolicySnapshot,
    path: &Path,
) -> Result<WhitelistedSubtitleFile, FsPolicyError> {
    if !policy.permissions.file_access {
        return Err(FsPolicyError::PermissionDenied);
    }
    let normalized_path = lexical_normalize_path(path)?;
    let (raw_root, relative_path) = find_matching_raw_allowed_root(policy, &normalized_path)?;

    run_read_pre_anchor_test_hook();

    #[cfg(unix)]
    let (canonical_path, extension, expected_dir_ids) = {
        let dir_ids = unix_fs::inspect_read_anchor(
            &raw_root,
            &relative_path,
            &normalized_path,
            SUBTITLE_READ_EXTENSIONS,
        )?;
        let extension = validate_path_extension(&normalized_path, SUBTITLE_READ_EXTENSIONS)?;
        (normalized_path, extension, dir_ids)
    };

    #[cfg(windows)]
    let (canonical_path, extension, expected_dir_ids, final_root_path) = {
        let (final_target, final_root, dir_ids) = windows_fs::inspect_read_anchor_no_reparse(
            &raw_root,
            &relative_path,
            &normalized_path,
            SUBTITLE_READ_EXTENSIONS,
        )?;
        let extension = validate_path_extension(&final_target, SUBTITLE_READ_EXTENSIONS)?;
        (final_target, extension, dir_ids, final_root)
    };

    #[cfg(not(any(unix, windows)))]
    let (canonical_path, extension) = {
        let validated =
            validate_whitelisted_read_path(policy, &normalized_path, SUBTITLE_READ_EXTENSIONS)?;
        let extension = validate_path_extension(&validated, SUBTITLE_READ_EXTENSIONS)?;
        (validated, extension)
    };

    run_read_pre_open_test_hook();

    #[cfg(unix)]
    let file = unix_fs::open_subtitle_file(
        &raw_root,
        &canonical_path,
        &expected_dir_ids,
        &relative_path,
    )?;
    #[cfg(windows)]
    let file = windows_fs::open_subtitle_file(
        &raw_root,
        &canonical_path,
        &expected_dir_ids,
        &final_root_path,
        &relative_path,
    )?;
    #[cfg(not(any(unix, windows)))]
    let file = {
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        options
            .open(&canonical_path)
            .map_err(|err| map_metadata_error("打开字幕文件失败", &canonical_path, err))?
    };

    // 在同一次打开得到的文件句柄上复核类型与尺寸，消除路径检查到打开之间的 TOCTOU。
    let metadata = file
        .metadata()
        .map_err(|err| FsPolicyError::io("读取字幕文件元数据失败", err))?;
    if is_symlink_or_reparse(&metadata) {
        return Err(FsPolicyError::SymlinkNotAllowed(
            canonical_path.display().to_string(),
        ));
    }
    if !metadata.is_file() {
        return Err(FsPolicyError::NotRegularFile(
            canonical_path.display().to_string(),
        ));
    }
    let limit = MAX_SUBTITLE_FILE_BYTES as u64;
    if metadata.len() > limit {
        return Err(FsPolicyError::FileTooLarge {
            path: canonical_path.display().to_string(),
            actual: metadata.len(),
            limit,
        });
    }

    let mut bytes = Vec::with_capacity(metadata.len().min(MAX_SUBTITLE_FILE_BYTES as u64) as usize);
    let mut limited = file.take(limit.saturating_add(1));
    limited
        .read_to_end(&mut bytes)
        .map_err(|err| FsPolicyError::io("读取字幕文件失败", err))?;
    if bytes.len() as u64 > limit {
        return Err(FsPolicyError::FileTooLarge {
            path: canonical_path.display().to_string(),
            actual: bytes.len() as u64,
            limit,
        });
    }
    let size_bytes = bytes.len() as u64;
    let text = std::str::from_utf8(&bytes).map_err(|err| {
        FsPolicyError::InvalidUtf8(format!("{}：{err}", canonical_path.display()))
    })?;
    let content = text.strip_prefix('\u{feff}').unwrap_or(text).to_string();
    Ok(WhitelistedSubtitleFile {
        canonical_path,
        extension,
        content,
        size_bytes,
    })
}

fn is_windows_reserved_name(stem_upper: &str) -> bool {
    if matches!(
        stem_upper,
        "CON" | "PRN" | "AUX" | "NUL" | "CLOCK$" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let Some(suffix) = stem_upper
        .strip_prefix("COM")
        .or_else(|| stem_upper.strip_prefix("LPT"))
    else {
        return false;
    };
    matches!(
        suffix,
        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
    )
}

/// 严格校验受控导出文件名：
/// - 拒绝空名、首尾空白、路径分隔符、`..`、NUL/控制字符、Windows 非法字符、
///   Windows 保留设备名、前导 `.`、尾部 `.`/空格以及超过 200 字节的名称；
/// - 若名称缺少扩展名则追加 `default_ext`；若存在扩展名则必须（大小写不敏感）
///   位于 `allowed_extensions` 中，并规范化为小写扩展名返回。
pub fn validate_export_file_name_with_ext(
    raw: &str,
    allowed_extensions: &[&str],
    default_ext: &str,
) -> Result<String, FsPolicyError> {
    if raw.trim().is_empty() {
        return Err(FsPolicyError::InvalidFileName("文件名不能为空".to_string()));
    }
    if raw.contains('/') || raw.contains('\\') {
        return Err(FsPolicyError::InvalidFileName(
            "不允许包含路径分隔符".to_string(),
        ));
    }
    if raw.contains("..") {
        return Err(FsPolicyError::InvalidFileName("不允许包含 ..".to_string()));
    }
    if raw.contains('\0') {
        return Err(FsPolicyError::InvalidFileName(
            "不允许包含 NUL 字符".to_string(),
        ));
    }
    if raw.chars().any(|ch| ch.is_control()) {
        return Err(FsPolicyError::InvalidFileName(
            "不允许包含控制字符".to_string(),
        ));
    }
    if raw
        .chars()
        .any(|ch| matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Err(FsPolicyError::InvalidFileName(
            "包含 Windows 非法字符".to_string(),
        ));
    }
    if raw != raw.trim() {
        return Err(FsPolicyError::InvalidFileName("首尾不允许空白".to_string()));
    }
    if raw.ends_with('.') || raw.ends_with(' ') {
        return Err(FsPolicyError::InvalidFileName(
            "不允许以 . 或空格结尾".to_string(),
        ));
    }
    if raw.starts_with('.') {
        return Err(FsPolicyError::InvalidFileName(
            "不允许以 . 开头".to_string(),
        ));
    }
    if raw.len() > MAX_EXPORT_FILE_NAME_BYTES {
        return Err(FsPolicyError::InvalidFileName("文件名过长".to_string()));
    }
    let reserved_stem = raw
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if is_windows_reserved_name(&reserved_stem) {
        return Err(FsPolicyError::InvalidFileName(
            "不允许使用 Windows 保留文件名".to_string(),
        ));
    }

    let ensured = match raw.rfind('.') {
        Some(dot_index) => {
            let extension = &raw[dot_index..];
            let canonical_ext = extension_matches_allowed(extension, allowed_extensions)
                .ok_or_else(|| {
                    FsPolicyError::DisallowedExtension(format!(
                        "{extension}（导出仅允许：{}）",
                        allowed_extensions.join("/")
                    ))
                })?;
            format!("{}{}", &raw[..dot_index], canonical_ext)
        }
        None => {
            let canonical_default = extension_matches_allowed(default_ext, allowed_extensions)
                .ok_or_else(|| {
                    FsPolicyError::InvalidPath(format!("默认扩展名不在允许列表内：{default_ext}"))
                })?;
            format!("{raw}{canonical_default}")
        }
    };
    if ensured.len() > MAX_EXPORT_FILE_NAME_BYTES {
        return Err(FsPolicyError::InvalidFileName("文件名过长".to_string()));
    }
    let stem_len = ensured.len().saturating_sub(
        ensured
            .rfind('.')
            .map(|index| ensured.len() - index)
            .unwrap_or(0),
    );
    if stem_len == 0 || ensured[..stem_len].trim().is_empty() {
        return Err(FsPolicyError::InvalidFileName("缺少文件名主体".to_string()));
    }
    Ok(ensured)
}

#[cfg(not(any(unix, windows)))]
/// 校验一个必须已存在的目录：无符号链接/`..`、是目录并返回纯词法规范路径。
fn validate_existing_directory_without_symlinks(dir: &Path) -> Result<PathBuf, FsPolicyError> {
    let canonical = validate_no_symlink_components(dir)?;
    let metadata = fs::symlink_metadata(&canonical)
        .map_err(|err| map_metadata_error("检查导出目录失败", &canonical, err))?;
    if is_symlink_or_reparse(&metadata) {
        return Err(FsPolicyError::SymlinkNotAllowed(
            canonical.display().to_string(),
        ));
    }
    if !metadata.is_dir() {
        return Err(FsPolicyError::InvalidPath(format!(
            "导出路径不是目录：{}",
            dir.display()
        )));
    }
    Ok(canonical)
}

#[cfg(windows)]
fn simplify_windows_export_path(path: PathBuf) -> PathBuf {
    match path.to_str() {
        Some(text) => {
            let simplified = simplify_windows_verbatim_path(text);
            if simplified == text {
                path
            } else {
                PathBuf::from(simplified)
            }
        }
        None => path,
    }
}

/// 解析并校验受控导出目标。
///
/// - `output_dir == None`：使用应用托管目录 `<data_dir>/exports/`，仅要求
///   `local_process` 权限（不要求 `file_access`）；先固定并校验 `<data_dir>` 句柄，
///   再严格相对该句柄创建/打开单层 `exports` 目录（绝不在锚定前对路径调用 `fs::create_dir`）；
/// - `output_dir == Some(dir)`：同时要求 `local_process` 与 `file_access` 权限，
///   `dir` 必须已存在、无符号链接/`..`，且位于原始白名单根目录之下
///   （支持白名单根自身及其下任意已存在子目录）。
pub fn resolve_export_target(
    policy: &McpPolicySnapshot,
    data_dir: &Path,
    output_dir: Option<&Path>,
    file_name: &str,
    allowed_extensions: &[&str],
    default_ext: &str,
) -> Result<ResolvedExportTarget, FsPolicyError> {
    if !policy.permissions.local_process {
        return Err(FsPolicyError::PermissionDenied);
    }
    if output_dir.is_some() && !policy.permissions.file_access {
        return Err(FsPolicyError::PermissionDenied);
    }
    let validated_name =
        validate_export_file_name_with_ext(file_name, allowed_extensions, default_ext)?;

    let dot_index = validated_name
        .rfind('.')
        .ok_or_else(|| FsPolicyError::InvalidFileName("缺少扩展名".to_string()))?;
    let extension = validated_name[dot_index..].to_string();

    match output_dir {
        None => {
            let norm_data_dir = lexical_normalize_path(data_dir)?;
            if norm_data_dir.parent().is_none() {
                return Err(FsPolicyError::InvalidPath(format!(
                    "数据目录不能是文件系统根目录：{}",
                    norm_data_dir.display()
                )));
            }
            #[cfg(unix)]
            let (canonical_dir, anchor_dir, relative_dir, expected_anchor_id, expected_dir_id) =
                unix_fs::resolve_default_exports_dir(&norm_data_dir)?;
            #[cfg(windows)]
            let (canonical_dir, anchor_dir, relative_dir, expected_anchor_id, expected_dir_id) =
                windows_fs::resolve_default_exports_dir(&norm_data_dir)?;
            #[cfg(not(any(unix, windows)))]
            let (canonical_dir, anchor_dir, relative_dir) = {
                let anchor = validate_existing_directory_without_symlinks(&norm_data_dir)?;
                let exports_dir = anchor.join(DEFAULT_EXPORTS_DIR_NAME);
                match fs::symlink_metadata(&exports_dir) {
                    Ok(meta) => {
                        if is_symlink_or_reparse(&meta) {
                            return Err(FsPolicyError::SymlinkNotAllowed(
                                exports_dir.display().to_string(),
                            ));
                        }
                        if !meta.is_dir() {
                            return Err(FsPolicyError::InvalidPath(format!(
                                "导出路径不是目录：{}",
                                exports_dir.display()
                            )));
                        }
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        return Err(FsPolicyError::AtomicPublishUnsupported);
                    }
                    Err(err) => {
                        return Err(map_metadata_error("检查导出目录失败", &exports_dir, err));
                    }
                }
                let canonical = validate_existing_directory_without_symlinks(&exports_dir)?;
                (
                    canonical,
                    anchor,
                    PathBuf::from(DEFAULT_EXPORTS_DIR_NAME),
                )
            };
            let target_path = canonical_dir.join(&validated_name);
            #[cfg(windows)]
            let (canonical_dir, target_path) = (
                simplify_windows_export_path(canonical_dir),
                simplify_windows_export_path(target_path),
            );
            Ok(ResolvedExportTarget {
                target_path,
                canonical_dir,
                anchor_dir,
                relative_dir,
                #[cfg(unix)]
                expected_anchor_id,
                #[cfg(unix)]
                expected_dir_id,
                #[cfg(windows)]
                expected_anchor_id,
                #[cfg(windows)]
                expected_dir_id,
                file_name: validated_name,
                extension,
            })
        }
        Some(dir) => {
            let norm_dir = lexical_normalize_path(dir)?;
            let (raw_root, relative_dir) = find_matching_raw_allowed_root(policy, &norm_dir)?;
            #[cfg(unix)]
            let (canonical_dir, anchor_dir, expected_anchor_id, expected_dir_id) =
                unix_fs::resolve_custom_export_dir(&raw_root, &relative_dir, &norm_dir)?;
            #[cfg(windows)]
            let (canonical_dir, anchor_dir, expected_anchor_id, expected_dir_id) =
                windows_fs::resolve_custom_export_dir(&raw_root, &relative_dir, &norm_dir)?;
            #[cfg(not(any(unix, windows)))]
            let (canonical_dir, anchor_dir) = {
                let _ = validate_existing_directory_without_symlinks(&raw_root)?;
                let canonical = validate_existing_directory_without_symlinks(&norm_dir)?;
                (canonical, raw_root)
            };
            let target_path = canonical_dir.join(&validated_name);
            #[cfg(windows)]
            let (canonical_dir, target_path) = (
                simplify_windows_export_path(canonical_dir),
                simplify_windows_export_path(target_path),
            );
            Ok(ResolvedExportTarget {
                target_path,
                canonical_dir,
                anchor_dir,
                relative_dir,
                #[cfg(unix)]
                expected_anchor_id,
                #[cfg(unix)]
                expected_dir_id,
                #[cfg(windows)]
                expected_anchor_id,
                #[cfg(windows)]
                expected_dir_id,
                file_name: validated_name,
                extension,
            })
        }
    }
}

#[cfg(test)]
thread_local! {
    static READ_PRE_ANCHOR_HOOK: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
    static READ_PRE_OPEN_HOOK: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
    static EXPORT_PRE_MKDIR_HOOK: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
    static EXPORT_POST_STAGE_HOOK: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
}

#[cfg(test)]
#[derive(Clone, Copy)]
enum TestHookSlot {
    ReadPreAnchor,
    ReadPreOpen,
    ExportPreMkdir,
    ExportPostStage,
}

#[cfg(test)]
struct TestHookGuard {
    slot: TestHookSlot,
}

#[cfg(test)]
impl Drop for TestHookGuard {
    fn drop(&mut self) {
        match self.slot {
            TestHookSlot::ReadPreAnchor => {
                READ_PRE_ANCHOR_HOOK.with(|slot| {
                    slot.borrow_mut().take();
                });
            }
            TestHookSlot::ReadPreOpen => {
                READ_PRE_OPEN_HOOK.with(|slot| {
                    slot.borrow_mut().take();
                });
            }
            TestHookSlot::ExportPreMkdir => {
                EXPORT_PRE_MKDIR_HOOK.with(|slot| {
                    slot.borrow_mut().take();
                });
            }
            TestHookSlot::ExportPostStage => {
                EXPORT_POST_STAGE_HOOK.with(|slot| {
                    slot.borrow_mut().take();
                });
            }
        }
    }
}

#[cfg(test)]
fn install_read_pre_anchor_test_hook(hook: impl FnOnce() + 'static) -> TestHookGuard {
    READ_PRE_ANCHOR_HOOK.with(|slot| {
        *slot.borrow_mut() = Some(Box::new(hook));
    });
    TestHookGuard {
        slot: TestHookSlot::ReadPreAnchor,
    }
}

#[cfg(test)]
fn install_read_pre_open_test_hook(hook: impl FnOnce() + 'static) -> TestHookGuard {
    READ_PRE_OPEN_HOOK.with(|slot| {
        *slot.borrow_mut() = Some(Box::new(hook));
    });
    TestHookGuard {
        slot: TestHookSlot::ReadPreOpen,
    }
}

#[cfg(test)]
fn install_export_pre_mkdir_test_hook(hook: impl FnOnce() + 'static) -> TestHookGuard {
    EXPORT_PRE_MKDIR_HOOK.with(|slot| {
        *slot.borrow_mut() = Some(Box::new(hook));
    });
    TestHookGuard {
        slot: TestHookSlot::ExportPreMkdir,
    }
}

#[cfg(test)]
fn install_export_post_stage_test_hook(hook: impl FnOnce() + 'static) -> TestHookGuard {
    EXPORT_POST_STAGE_HOOK.with(|slot| {
        *slot.borrow_mut() = Some(Box::new(hook));
    });
    TestHookGuard {
        slot: TestHookSlot::ExportPostStage,
    }
}

fn run_read_pre_anchor_test_hook() {
    #[cfg(test)]
    {
        let hook = READ_PRE_ANCHOR_HOOK.with(|slot| slot.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }
}

fn run_read_pre_open_test_hook() {
    #[cfg(test)]
    {
        let hook = READ_PRE_OPEN_HOOK.with(|slot| slot.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }
}

fn run_export_pre_mkdir_test_hook() {
    #[cfg(test)]
    {
        let hook = EXPORT_PRE_MKDIR_HOOK.with(|slot| slot.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }
}

fn run_export_post_stage_test_hook() {
    #[cfg(test)]
    {
        let hook = EXPORT_POST_STAGE_HOOK.with(|slot| slot.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }
}

#[cfg(unix)]
mod unix_fs {
    use super::*;
    use std::ffi::{CStr, CString, OsStr};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd, RawFd};

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) struct FileIdentity {
        dev: u64,
        ino: u64,
    }

    fn cstring_from_bytes(value: &[u8], label: &str) -> Result<CString, FsPolicyError> {
        CString::new(value)
            .map_err(|_| FsPolicyError::InvalidPath(format!("{label} 包含非法 NUL 字节")))
    }

    fn cstring_from_os_str(value: &OsStr, label: &str) -> Result<CString, FsPolicyError> {
        cstring_from_bytes(value.as_bytes(), label)
    }

    fn fstat_fd(fd: RawFd) -> io::Result<libc::stat> {
        let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
        let rc = unsafe { libc::fstat(fd, st.as_mut_ptr()) };
        if rc != 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(unsafe { st.assume_init() })
        }
    }

    fn fstatat_no_follow(dir_fd: RawFd, name: &CStr) -> io::Result<Option<libc::stat>> {
        let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
        let rc = unsafe {
            libc::fstatat(
                dir_fd,
                name.as_ptr(),
                st.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc == 0 {
            Ok(Some(unsafe { st.assume_init() }))
        } else {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::NotFound {
                Ok(None)
            } else {
                Err(err)
            }
        }
    }

    fn stat_identity(st: &libc::stat) -> FileIdentity {
        FileIdentity {
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
        }
    }

    fn is_regular_stat(st: &libc::stat) -> bool {
        (st.st_mode & libc::S_IFMT) == libc::S_IFREG
    }

    fn is_symlink_stat(st: &libc::stat) -> bool {
        (st.st_mode & libc::S_IFMT) == libc::S_IFLNK
    }

    fn is_dir_stat(st: &libc::stat) -> bool {
        (st.st_mode & libc::S_IFMT) == libc::S_IFDIR
    }

    fn map_open_dir_error(path: &Path, err: io::Error) -> FsPolicyError {
        if err.raw_os_error() == Some(libc::ELOOP) {
            FsPolicyError::SymlinkNotAllowed(path.display().to_string())
        } else if err.kind() == io::ErrorKind::NotFound {
            FsPolicyError::NotFound(path.display().to_string())
        } else if err.raw_os_error() == Some(libc::ENOTDIR) {
            FsPolicyError::InvalidPath(format!("路径不是目录：{}", path.display()))
        } else {
            FsPolicyError::io("打开目录失败", err)
        }
    }

    fn map_open_file_error(path: &Path, err: io::Error) -> FsPolicyError {
        if err.raw_os_error() == Some(libc::ELOOP) {
            FsPolicyError::SymlinkNotAllowed(path.display().to_string())
        } else if err.raw_os_error() == Some(libc::ENOTDIR) {
            FsPolicyError::InvalidPath(format!("路径中间分量不是目录：{}", path.display()))
        } else {
            map_metadata_error("打开字幕文件失败", path, err)
        }
    }

    fn open_dir_component(
        parent_fd: RawFd,
        name: &OsStr,
        display_path: &Path,
    ) -> Result<OwnedFd, FsPolicyError> {
        let c_name = cstring_from_os_str(name, "目录名")?;
        let fd = unsafe {
            libc::openat(
                parent_fd,
                c_name.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ENOTDIR) {
                if let Ok(Some(st)) = fstatat_no_follow(parent_fd, &c_name) {
                    if is_symlink_stat(&st) {
                        return Err(FsPolicyError::SymlinkNotAllowed(
                            display_path.display().to_string(),
                        ));
                    }
                }
            }
            Err(map_open_dir_error(display_path, err))
        } else {
            Ok(unsafe { OwnedFd::from_raw_fd(fd) })
        }
    }

    /// 无跟随检查任意绝对路径（目录或文件），不调用 `canonicalize()`。
    pub(super) fn validate_path_nofollow(normalized: &Path) -> Result<(), FsPolicyError> {
        let root_c = cstring_from_bytes(b"/", "根目录")?;
        let root_fd = unsafe {
            libc::open(
                root_c.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if root_fd < 0 {
            return Err(FsPolicyError::io(
                "打开根目录失败",
                io::Error::last_os_error(),
            ));
        }
        let mut current = unsafe { OwnedFd::from_raw_fd(root_fd) };
        let normal_parts: Vec<&OsStr> = normalized
            .components()
            .filter_map(|component| match component {
                Component::Normal(part) => Some(part),
                _ => None,
            })
            .collect();
        let Some((last_part, parent_parts)) = normal_parts.split_last() else {
            return Ok(());
        };
        let mut prefix = PathBuf::from("/");
        for part in parent_parts {
            prefix.push(part);
            current = match open_dir_component(current.as_raw_fd(), part, &prefix) {
                Ok(fd) => fd,
                Err(FsPolicyError::InvalidPath(_)) => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "路径中间分量不是目录：{}",
                        prefix.display()
                    )));
                }
                Err(err) => return Err(err),
            };
        }
        prefix.push(last_part);
        let c_last = cstring_from_os_str(last_part, "路径分量")?;
        let st = match fstatat_no_follow(current.as_raw_fd(), &c_last) {
            Ok(Some(st)) => st,
            Ok(None) => return Err(FsPolicyError::NotFound(prefix.display().to_string())),
            Err(err) => {
                return Err(map_metadata_error("检查路径分量失败", &prefix, err));
            }
        };
        if is_symlink_stat(&st) {
            return Err(FsPolicyError::SymlinkNotAllowed(
                prefix.display().to_string(),
            ));
        }
        if is_dir_stat(&st) {
            let _ = open_dir_component(current.as_raw_fd(), last_part, &prefix)?;
        } else if is_regular_stat(&st) {
            let fd = unsafe {
                libc::openat(
                    current.as_raw_fd(),
                    c_last.as_ptr(),
                    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                return Err(map_open_file_error(&prefix, io::Error::last_os_error()));
            }
            let file_fd = unsafe { OwnedFd::from_raw_fd(fd) };
            let opened_st = fstat_fd(file_fd.as_raw_fd())
                .map_err(|err| FsPolicyError::io("检查路径分量元数据失败", err))?;
            if stat_identity(&opened_st) != stat_identity(&st) {
                return Err(FsPolicyError::InvalidPath(format!(
                    "路径在校验期间发生变化：{}",
                    prefix.display()
                )));
            }
        }
        Ok(())
    }

    /// 从文件系统根目录开始逐级 `openat(O_NOFOLLOW)`，确保任意绝对路径分量（包括白名单根与数据目录）
    /// 在校验后即使被替换为符号链接也不会被跟随。
    fn open_absolute_dir_nofollow(path: &Path) -> Result<(OwnedFd, FileIdentity), FsPolicyError> {
        validate_path_lexical(path)?;
        let root_c = cstring_from_bytes(b"/", "根目录")?;
        let root_fd = unsafe {
            libc::open(
                root_c.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if root_fd < 0 {
            return Err(FsPolicyError::io(
                "打开根目录失败",
                io::Error::last_os_error(),
            ));
        }
        let mut current = unsafe { OwnedFd::from_raw_fd(root_fd) };
        let mut prefix = PathBuf::new();
        for component in path.components() {
            match component {
                Component::Prefix(_) => {}
                Component::RootDir => {
                    prefix.push(component.as_os_str());
                }
                Component::CurDir => {}
                Component::ParentDir => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "路径不能包含上级目录段（..）：{}",
                        path.display()
                    )));
                }
                Component::Normal(part) => {
                    prefix.push(part);
                    current = open_dir_component(current.as_raw_fd(), part, &prefix)?;
                }
            }
        }
        let st = fstat_fd(current.as_raw_fd())
            .map_err(|err| FsPolicyError::io("检查目录元数据失败", err))?;
        if !is_dir_stat(&st) {
            return Err(FsPolicyError::InvalidPath(format!(
                "路径不是目录：{}",
                path.display()
            )));
        }
        Ok((current, stat_identity(&st)))
    }

    fn open_dir_relative(
        anchor_fd: OwnedFd,
        anchor_path: &Path,
        relative: &Path,
    ) -> Result<(OwnedFd, FileIdentity), FsPolicyError> {
        let mut current = anchor_fd;
        let mut display = anchor_path.to_path_buf();
        for component in relative.components() {
            match component {
                Component::CurDir => {}
                Component::Normal(part) => {
                    display.push(part);
                    current = open_dir_component(current.as_raw_fd(), part, &display)?;
                }
                _ => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "导出目录相对路径非法：{}",
                        relative.display()
                    )));
                }
            }
        }
        let st = fstat_fd(current.as_raw_fd())
            .map_err(|err| FsPolicyError::io("检查导出目录元数据失败", err))?;
        if !is_dir_stat(&st) {
            return Err(FsPolicyError::InvalidPath(format!(
                "导出路径不是目录：{}",
                display.display()
            )));
        }
        Ok((current, stat_identity(&st)))
    }

    /// 固定原始白名单根目录并逐级 `openat(..., O_NOFOLLOW)` 到目标所在父目录，
    /// 校验叶节点为非符号链接且为普通文件，同时记录从根目录到父目录每层的 `(st_dev, st_ino)`。
    pub(super) fn inspect_read_anchor(
        raw_root: &Path,
        relative: &Path,
        normalized_target: &Path,
        allowed_extensions: &[&str],
    ) -> Result<Vec<FileIdentity>, FsPolicyError> {
        let (root_fd, root_id) = open_absolute_dir_nofollow(raw_root)?;
        let mut components: Vec<&OsStr> = Vec::new();
        for component in relative.components() {
            match component {
                Component::CurDir => {}
                Component::Normal(part) => components.push(part),
                _ => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "目标相对路径非法：{}",
                        relative.display()
                    )));
                }
            }
        }
        let Some((file_name, parent_parts)) = components.split_last() else {
            return Err(FsPolicyError::NotRegularFile(
                normalized_target.display().to_string(),
            ));
        };
        let mut dir_ids = Vec::with_capacity(1 + parent_parts.len());
        dir_ids.push(root_id);
        let mut current = root_fd;
        let mut walked = raw_root.to_path_buf();
        for part in parent_parts {
            walked.push(part);
            current = open_dir_component(current.as_raw_fd(), part, &walked)?;
            let st = fstat_fd(current.as_raw_fd())
                .map_err(|err| FsPolicyError::io("检查父目录元数据失败", err))?;
            dir_ids.push(stat_identity(&st));
        }
        let c_name = cstring_from_os_str(file_name, "字幕文件名")?;
        let st = match fstatat_no_follow(current.as_raw_fd(), &c_name) {
            Ok(Some(st)) => st,
            Ok(None) => {
                return Err(FsPolicyError::NotFound(
                    normalized_target.display().to_string(),
                ));
            }
            Err(err) => {
                return Err(map_metadata_error("检查读取目标失败", normalized_target, err));
            }
        };
        if is_symlink_stat(&st) {
            return Err(FsPolicyError::SymlinkNotAllowed(
                normalized_target.display().to_string(),
            ));
        }
        validate_path_extension(normalized_target, allowed_extensions)?;
        if !is_regular_stat(&st) {
            return Err(FsPolicyError::NotRegularFile(
                normalized_target.display().to_string(),
            ));
        }
        Ok(dir_ids)
    }

    pub(super) fn validate_read_target_nofollow(
        raw_root: &Path,
        relative: &Path,
        normalized_target: &Path,
        allowed_extensions: &[&str],
    ) -> Result<(), FsPolicyError> {
        inspect_read_anchor(raw_root, relative, normalized_target, allowed_extensions).map(|_| ())
    }

    /// 读取路径：从 `/` 逐级 `openat(..., O_NOFOLLOW)` 重新打开原始白名单根目录与每级父目录，
    /// 逐层核对 `(st_dev, st_ino)` 身份一致后，相对父目录 `openat(..., O_NOFOLLOW)` 打开文件。
    pub(super) fn open_subtitle_file(
        raw_root: &Path,
        normalized_target: &Path,
        expected_dir_ids: &[FileIdentity],
        relative: &Path,
    ) -> Result<File, FsPolicyError> {
        let Some((&expected_root_id, expected_parent_ids)) = expected_dir_ids.split_first() else {
            return Err(FsPolicyError::InvalidPath(
                "缺少白名单根目录身份锚点".to_string(),
            ));
        };
        let (root_fd, root_id) = open_absolute_dir_nofollow(raw_root)?;
        if root_id != expected_root_id {
            return Err(FsPolicyError::InvalidPath(format!(
                "白名单根目录在校验后发生变化（设备或 inode 不匹配）：{}",
                raw_root.display()
            )));
        }
        let mut components: Vec<&OsStr> = Vec::new();
        for component in relative.components() {
            match component {
                Component::CurDir => {}
                Component::Normal(part) => components.push(part),
                _ => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "目标相对路径非法：{}",
                        relative.display()
                    )));
                }
            }
        }
        let Some((file_name, parent_parts)) = components.split_last() else {
            return Err(FsPolicyError::InvalidPath(format!(
                "目标路径缺少文件名：{}",
                normalized_target.display()
            )));
        };
        if parent_parts.len() != expected_parent_ids.len() {
            return Err(FsPolicyError::InvalidPath(
                "目标父目录层级与校验锚点不一致".to_string(),
            ));
        }
        let mut current = root_fd;
        let mut walked = raw_root.to_path_buf();
        for (part, &expected_parent_id) in parent_parts.iter().zip(expected_parent_ids.iter()) {
            walked.push(part);
            current = open_dir_component(current.as_raw_fd(), part, &walked)?;
            let st = fstat_fd(current.as_raw_fd())
                .map_err(|err| FsPolicyError::io("检查父目录元数据失败", err))?;
            if stat_identity(&st) != expected_parent_id {
                return Err(FsPolicyError::InvalidPath(format!(
                    "父目录在校验后发生变化（设备或 inode 不匹配）：{}",
                    walked.display()
                )));
            }
        }
        let c_name = cstring_from_os_str(file_name, "字幕文件名")?;
        let fd = unsafe {
            libc::openat(
                current.as_raw_fd(),
                c_name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(map_open_file_error(
                normalized_target,
                io::Error::last_os_error(),
            ));
        }
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    /// 先固定并验证 `<data_dir>` 目录句柄，再严格相对该句柄执行 `mkdirat(..., "exports", 0o700)`
    /// 与 `openat(..., O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)`，并从 `/` 复核无祖先置换。
    pub(super) fn resolve_default_exports_dir(
        norm_data_dir: &Path,
    ) -> Result<(PathBuf, PathBuf, PathBuf, FileIdentity, FileIdentity), FsPolicyError> {
        let (data_dir_fd, data_dir_id) = open_absolute_dir_nofollow(norm_data_dir)?;
        run_export_pre_mkdir_test_hook();

        let c_exports = cstring_from_bytes(DEFAULT_EXPORTS_DIR_NAME.as_bytes(), "导出目录名")?;
        let rc = unsafe { libc::mkdirat(data_dir_fd.as_raw_fd(), c_exports.as_ptr(), 0o700) };
        if rc != 0 {
            let mkdir_err = io::Error::last_os_error();
            if mkdir_err.kind() != io::ErrorKind::AlreadyExists {
                return Err(FsPolicyError::io("创建导出目录失败", mkdir_err));
            }
        }
        let exports_path = norm_data_dir.join(DEFAULT_EXPORTS_DIR_NAME);
        let exports_fd = open_dir_component(
            data_dir_fd.as_raw_fd(),
            OsStr::new(DEFAULT_EXPORTS_DIR_NAME),
            &exports_path,
        )?;
        let exports_st = fstat_fd(exports_fd.as_raw_fd())
            .map_err(|err| FsPolicyError::io("检查导出目录元数据失败", err))?;
        if !is_dir_stat(&exports_st) {
            return Err(FsPolicyError::InvalidPath(format!(
                "导出路径不是目录：{}",
                exports_path.display()
            )));
        }
        let exports_id = stat_identity(&exports_st);

        // 从文件系统根复核 `<data_dir>/exports` 未发生祖先替换。
        let (recheck_data_fd, recheck_data_id) = open_absolute_dir_nofollow(norm_data_dir)?;
        if recheck_data_id != data_dir_id {
            return Err(FsPolicyError::InvalidPath(format!(
                "数据目录在校验后发生变化（设备或 inode 不匹配）：{}",
                norm_data_dir.display()
            )));
        }
        let recheck_exports_fd = open_dir_component(
            recheck_data_fd.as_raw_fd(),
            OsStr::new(DEFAULT_EXPORTS_DIR_NAME),
            &exports_path,
        )?;
        let recheck_exports_st = fstat_fd(recheck_exports_fd.as_raw_fd())
            .map_err(|err| FsPolicyError::io("复核导出目录元数据失败", err))?;
        if stat_identity(&recheck_exports_st) != exports_id {
            return Err(FsPolicyError::InvalidPath(format!(
                "导出目录在校验后发生变化（设备或 inode 不匹配）：{}",
                exports_path.display()
            )));
        }

        Ok((
            exports_path,
            norm_data_dir.to_path_buf(),
            PathBuf::from(DEFAULT_EXPORTS_DIR_NAME),
            data_dir_id,
            exports_id,
        ))
    }

    pub(super) fn resolve_custom_export_dir(
        raw_root: &Path,
        relative_dir: &Path,
        norm_dir: &Path,
    ) -> Result<(PathBuf, PathBuf, FileIdentity, FileIdentity), FsPolicyError> {
        let (anchor_fd, anchor_id) = open_absolute_dir_nofollow(raw_root)?;
        let (_dir_fd, dir_id) = open_dir_relative(anchor_fd, raw_root, relative_dir)?;
        Ok((
            norm_dir.to_path_buf(),
            raw_root.to_path_buf(),
            anchor_id,
            dir_id,
        ))
    }

    struct VerifiedDirFd {
        fd: OwnedFd,
    }

    struct TempExportGuard<'a> {
        dir: &'a VerifiedDirFd,
        c_name: CString,
        file_id: FileIdentity,
        armed: Cell<bool>,
    }

    impl TempExportGuard<'_> {
        fn cleanup(&self) -> Result<(), FsPolicyError> {
            if !self.armed.get() {
                return Ok(());
            }
            let dir_fd = self.dir.fd.as_raw_fd();
            match fstatat_no_follow(dir_fd, &self.c_name) {
                Ok(Some(st)) => {
                    if is_symlink_stat(&st)
                        || !is_regular_stat(&st)
                        || stat_identity(&st) != self.file_id
                    {
                        self.armed.set(false);
                        return Err(FsPolicyError::InvalidPath(
                            "导出临时文件身份异常，拒绝清理".to_string(),
                        ));
                    }
                    let rc = unsafe { libc::unlinkat(dir_fd, self.c_name.as_ptr(), 0) };
                    if rc == 0 {
                        self.armed.set(false);
                        Ok(())
                    } else {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::NotFound {
                            self.armed.set(false);
                            Ok(())
                        } else {
                            Err(FsPolicyError::io("清理导出临时文件失败", err))
                        }
                    }
                }
                Ok(None) => {
                    self.armed.set(false);
                    Ok(())
                }
                Err(err) => Err(FsPolicyError::io("检查导出临时文件失败", err)),
            }
        }
    }

    impl Drop for TempExportGuard<'_> {
        fn drop(&mut self) {
            if self.armed.get() {
                let _ = self.cleanup();
            }
        }
    }

    impl VerifiedDirFd {
        fn open_target(target: &ResolvedExportTarget) -> Result<Self, FsPolicyError> {
            let (anchor_fd, anchor_id) = open_absolute_dir_nofollow(&target.anchor_dir)?;
            if anchor_id != target.expected_anchor_id {
                return Err(FsPolicyError::InvalidPath(format!(
                    "导出锚点目录在校验后发生变化（设备或 inode 不匹配）：{}",
                    target.anchor_dir.display()
                )));
            }
            let (fd, dir_id) =
                open_dir_relative(anchor_fd, &target.anchor_dir, &target.relative_dir)?;
            if dir_id != target.expected_dir_id {
                return Err(FsPolicyError::InvalidPath(format!(
                    "导出目标目录在校验后发生变化（设备或 inode 不匹配）：{}",
                    target.canonical_dir.display()
                )));
            }
            Ok(Self { fd })
        }

        fn create_staging_file(&self) -> Result<(File, TempExportGuard<'_>), FsPolicyError> {
            for _ in 0..64u32 {
                let seq = EXPORT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let name = format!(".export-{}-{seq}.tmp", std::process::id());
                let c_name = cstring_from_bytes(name.as_bytes(), "导出临时文件名")?;
                let fd = unsafe {
                    libc::openat(
                        self.fd.as_raw_fd(),
                        c_name.as_ptr(),
                        libc::O_WRONLY
                            | libc::O_CREAT
                            | libc::O_EXCL
                            | libc::O_NOFOLLOW
                            | libc::O_CLOEXEC,
                        0o600,
                    )
                };
                if fd < 0 {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::AlreadyExists {
                        continue;
                    }
                    return Err(FsPolicyError::io("创建导出临时文件失败", err));
                }
                let file = unsafe { File::from_raw_fd(fd) };
                let st = match fstat_fd(file.as_raw_fd()) {
                    Ok(st) => st,
                    Err(err) => {
                        drop(file);
                        unsafe {
                            libc::unlinkat(self.fd.as_raw_fd(), c_name.as_ptr(), 0);
                        }
                        return Err(FsPolicyError::io("检查导出临时文件失败", err));
                    }
                };
                if !is_regular_stat(&st) {
                    drop(file);
                    unsafe {
                        libc::unlinkat(self.fd.as_raw_fd(), c_name.as_ptr(), 0);
                    }
                    return Err(FsPolicyError::InvalidPath(
                        "导出临时文件不是普通文件".to_string(),
                    ));
                }
                let guard = TempExportGuard {
                    dir: self,
                    c_name,
                    file_id: stat_identity(&st),
                    armed: Cell::new(true),
                };
                return Ok((file, guard));
            }
            Err(FsPolicyError::io(
                "创建导出临时文件失败",
                io::Error::new(io::ErrorKind::AlreadyExists, "临时文件重名次数过多"),
            ))
        }

        fn verify_temp_entry(&self, guard: &TempExportGuard<'_>) -> Result<(), FsPolicyError> {
            match fstatat_no_follow(self.fd.as_raw_fd(), &guard.c_name) {
                Ok(Some(st)) if is_regular_stat(&st) && stat_identity(&st) == guard.file_id => {
                    Ok(())
                }
                Ok(Some(_)) => Err(FsPolicyError::SymlinkNotAllowed(
                    "导出临时文件在提交前发生变化".to_string(),
                )),
                Ok(None) => Err(FsPolicyError::NotFound(
                    "导出临时文件在提交前丢失".to_string(),
                )),
                Err(err) => Err(FsPolicyError::io("检查导出临时文件失败", err)),
            }
        }

        fn publish_create_new(
            &self,
            guard: &TempExportGuard<'_>,
            target_name: &str,
        ) -> Result<(), FsPolicyError> {
            self.verify_temp_entry(guard)?;
            let c_target = cstring_from_bytes(target_name.as_bytes(), "导出文件名")?;
            let rc = unsafe {
                libc::linkat(
                    self.fd.as_raw_fd(),
                    guard.c_name.as_ptr(),
                    self.fd.as_raw_fd(),
                    c_target.as_ptr(),
                    0,
                )
            };
            if rc != 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::AlreadyExists {
                    return Err(FsPolicyError::AlreadyExists);
                }
                return Err(FsPolicyError::AtomicPublishUnsupported);
            }
            match fstatat_no_follow(self.fd.as_raw_fd(), &c_target) {
                Ok(Some(st)) if is_regular_stat(&st) && stat_identity(&st) == guard.file_id => {
                    Ok(())
                }
                Ok(_) => Err(FsPolicyError::InvalidPath(
                    "导出目标在提交后身份异常".to_string(),
                )),
                Err(err) => Err(FsPolicyError::io("校验最终导出文件失败", err)),
            }
        }

        fn publish_overwrite(
            &self,
            guard: &TempExportGuard<'_>,
            target_name: &str,
            target_path: &Path,
        ) -> Result<(), FsPolicyError> {
            self.verify_temp_entry(guard)?;
            let c_target = cstring_from_bytes(target_name.as_bytes(), "导出文件名")?;
            match fstatat_no_follow(self.fd.as_raw_fd(), &c_target) {
                Ok(Some(st)) => {
                    if is_symlink_stat(&st) {
                        return Err(FsPolicyError::SymlinkNotAllowed(
                            target_path.display().to_string(),
                        ));
                    }
                    if !is_regular_stat(&st) {
                        return Err(FsPolicyError::NotRegularFile(
                            target_path.display().to_string(),
                        ));
                    }
                }
                Ok(None) => {}
                Err(err) => return Err(FsPolicyError::io("检查导出目标失败", err)),
            }
            let rc = unsafe {
                libc::renameat(
                    self.fd.as_raw_fd(),
                    guard.c_name.as_ptr(),
                    self.fd.as_raw_fd(),
                    c_target.as_ptr(),
                )
            };
            if rc != 0 {
                return Err(FsPolicyError::io(
                    "原子替换导出文件失败",
                    io::Error::last_os_error(),
                ));
            }
            match fstatat_no_follow(self.fd.as_raw_fd(), &c_target) {
                Ok(Some(st)) if is_regular_stat(&st) && stat_identity(&st) == guard.file_id => {
                    Ok(())
                }
                Ok(_) => Err(FsPolicyError::InvalidPath(
                    "导出目标在替换后身份异常".to_string(),
                )),
                Err(err) => Err(FsPolicyError::io("校验最终导出文件失败", err)),
            }
        }

        fn sync(&self) -> Result<(), FsPolicyError> {
            let rc = unsafe { libc::fsync(self.fd.as_raw_fd()) };
            if rc != 0 {
                Err(FsPolicyError::io(
                    "同步导出目录失败",
                    io::Error::last_os_error(),
                ))
            } else {
                Ok(())
            }
        }
    }

    pub(super) fn write_controlled_export_file<F>(
        target: &ResolvedExportTarget,
        bytes: &[u8],
        overwrite: bool,
        commit_hook: F,
    ) -> Result<(), FsPolicyError>
    where
        F: FnOnce(&dyn Fn() -> Result<(), FsPolicyError>) -> Result<(), FsPolicyError>,
    {
        let dir = VerifiedDirFd::open_target(target)?;
        let (mut file, temp_guard) = dir.create_staging_file()?;
        let write_result = (|| -> io::Result<()> {
            file.write_all(bytes)?;
            file.sync_all()
        })();
        drop(file);
        if let Err(err) = write_result {
            let _ = temp_guard.cleanup();
            return Err(FsPolicyError::io("写入导出临时文件失败", err));
        }

        run_export_post_stage_test_hook();

        struct PublishState {
            attempted: Cell<bool>,
            published: Cell<bool>,
        }
        let publish_state = PublishState {
            attempted: Cell::new(false),
            published: Cell::new(false),
        };
        let publish = || -> Result<(), FsPolicyError> {
            if publish_state.attempted.replace(true) {
                return Err(FsPolicyError::InvalidPath(
                    "导出发布动作不可重复调用".to_string(),
                ));
            }
            if overwrite {
                dir.publish_overwrite(&temp_guard, target.file_name(), target.target_path())?;
            } else {
                dir.publish_create_new(&temp_guard, target.file_name())?;
            }
            publish_state.published.set(true);
            Ok(())
        };

        let hook_result = commit_hook(&publish);
        let published = publish_state.published.get();
        let cleanup_result = temp_guard.cleanup();
        let sync_result = if published { dir.sync() } else { Ok(()) };

        hook_result?;
        cleanup_result?;
        sync_result?;
        Ok(())
    }
}

#[cfg(windows)]
mod windows_fs {
    use super::*;
    use std::ffi::{c_void, OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
    use windows_sys::Win32::Foundation::{
        GENERIC_READ, GENERIC_WRITE, HANDLE, OBJ_CASE_INSENSITIVE, STATUS_FILE_IS_A_DIRECTORY,
        STATUS_NOT_A_DIRECTORY, STATUS_OBJECT_NAME_COLLISION, STATUS_OBJECT_NAME_NOT_FOUND,
        STATUS_OBJECT_PATH_NOT_FOUND, STATUS_REPARSE_POINT_ENCOUNTERED,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, GetFileInformationByHandle, GetFinalPathNameByHandleW,
        SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ADD_FILE,
        FILE_ADD_SUBDIRECTORY, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL,
        FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, FILE_TRAVERSE, SYNCHRONIZE,
    };

    const FILE_OPEN: u32 = 1;
    const FILE_CREATE: u32 = 2;
    const FILE_OPEN_IF: u32 = 3;
    const FILE_RENAME_INFORMATION_CLASS: u32 = 10;
    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const ERROR_ALREADY_EXISTS: i32 = 183;

    #[repr(C)]
    struct UNICODE_STRING {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }

    #[repr(C)]
    struct OBJECT_ATTRIBUTES {
        length: u32,
        root_directory: HANDLE,
        object_name: *const UNICODE_STRING,
        attributes: u32,
        security_descriptor: *const c_void,
        security_quality_of_service: *const c_void,
    }

    #[repr(C)]
    union IO_STATUS_BLOCK_0 {
        status: i32,
        pointer: *mut c_void,
    }

    #[repr(C)]
    struct IO_STATUS_BLOCK {
        anonymous: IO_STATUS_BLOCK_0,
        information: usize,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtCreateFile(
            file_handle: *mut HANDLE,
            desired_access: u32,
            object_attributes: *const OBJECT_ATTRIBUTES,
            io_status_block: *mut IO_STATUS_BLOCK,
            allocation_size: *const i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *const c_void,
            ea_length: u32,
        ) -> i32;
        fn NtSetInformationFile(
            file_handle: HANDLE,
            io_status_block: *mut IO_STATUS_BLOCK,
            file_information: *const c_void,
            length: u32,
            file_information_class: u32,
        ) -> i32;
        fn RtlNtStatusToDosError(status: i32) -> u32;
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) struct WinFileIdentity {
        volume_serial: u32,
        index_high: u32,
        index_low: u32,
    }

    fn query_handle_info(
        handle: HANDLE,
        label: &str,
    ) -> Result<BY_HANDLE_FILE_INFORMATION, FsPolicyError> {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
        if ok == 0 {
            Err(FsPolicyError::io(
                format!("获取 {label} 句柄信息失败"),
                io::Error::last_os_error(),
            ))
        } else {
            Ok(info)
        }
    }

    fn identity_from_info(info: &BY_HANDLE_FILE_INFORMATION) -> WinFileIdentity {
        WinFileIdentity {
            volume_serial: info.dwVolumeSerialNumber,
            index_high: info.nFileIndexHigh,
            index_low: info.nFileIndexLow,
        }
    }

    fn mark_handle_for_deletion(handle: HANDLE) -> Result<(), io::Error> {
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        let ok = unsafe {
            SetFileInformationByHandle(
                handle,
                FileDispositionInfo,
                (&info as *const FILE_DISPOSITION_INFO).cast::<c_void>(),
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn normalize_windows_path(path: &Path) -> String {
        let raw = path.to_string_lossy().replace('/', "\\").to_lowercase();
        if let Some(rest) = raw.strip_prefix(r"\\?\unc\") {
            format!(r"\\{rest}")
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
            rest.to_string()
        } else {
            raw
        }
    }

    fn final_path_from_handle(handle: HANDLE, label: &str) -> Result<PathBuf, FsPolicyError> {
        let mut buffer = vec![0u16; 1024];
        loop {
            let len = unsafe {
                GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 0)
            };
            if len == 0 {
                return Err(FsPolicyError::io(
                    format!("解析 {label} 句柄真实路径失败"),
                    io::Error::last_os_error(),
                ));
            }
            if len as usize >= buffer.len() {
                buffer.resize(len as usize + 1, 0);
                continue;
            }
            return Ok(PathBuf::from(OsString::from_wide(&buffer[..len as usize])));
        }
    }

    fn nt_create_relative(
        parent: &File,
        segment: &OsStr,
        desired_access: u32,
        file_attributes: u32,
        share_access: u32,
        create_disposition: u32,
        create_options: u32,
    ) -> Result<File, i32> {
        let mut name_utf16: Vec<u16> = segment.encode_wide().collect();
        if name_utf16.is_empty()
            || name_utf16
                .iter()
                .any(|&u| u == 0 || u == b'/' as u16 || u == b'\\' as u16)
        {
            return Err(STATUS_OBJECT_NAME_NOT_FOUND);
        }
        let byte_len = name_utf16.len() * std::mem::size_of::<u16>();
        let Ok(length) = u16::try_from(byte_len) else {
            return Err(STATUS_OBJECT_NAME_NOT_FOUND);
        };
        name_utf16.push(0);
        let Ok(maximum_length) = u16::try_from(name_utf16.len() * std::mem::size_of::<u16>())
        else {
            return Err(STATUS_OBJECT_NAME_NOT_FOUND);
        };
        let unicode_name = UNICODE_STRING {
            length,
            maximum_length,
            buffer: name_utf16.as_mut_ptr(),
        };
        let object_attributes = OBJECT_ATTRIBUTES {
            length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
            root_directory: parent.as_raw_handle() as HANDLE,
            object_name: &unicode_name,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null(),
            security_quality_of_service: std::ptr::null(),
        };
        let mut io_status = IO_STATUS_BLOCK {
            anonymous: IO_STATUS_BLOCK_0 { status: 0 },
            information: 0,
        };
        let mut raw_handle: HANDLE = std::ptr::null_mut();
        let status = unsafe {
            NtCreateFile(
                &mut raw_handle,
                desired_access,
                &object_attributes,
                &mut io_status,
                std::ptr::null(),
                file_attributes,
                share_access,
                create_disposition,
                create_options,
                std::ptr::null(),
                0,
            )
        };
        drop(name_utf16);
        if status < 0 || raw_handle.is_null() {
            Err(status)
        } else {
            Ok(unsafe { File::from_raw_handle(raw_handle as RawHandle) })
        }
    }

    fn map_nt_error(status: i32, context: &str, display_path: &Path) -> FsPolicyError {
        if status == STATUS_REPARSE_POINT_ENCOUNTERED {
            FsPolicyError::SymlinkNotAllowed(display_path.display().to_string())
        } else if status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND {
            FsPolicyError::NotFound(display_path.display().to_string())
        } else if status == STATUS_NOT_A_DIRECTORY {
            FsPolicyError::InvalidPath(format!("路径不是目录：{}", display_path.display()))
        } else if status == STATUS_FILE_IS_A_DIRECTORY {
            FsPolicyError::NotRegularFile(display_path.display().to_string())
        } else {
            let dos_err = unsafe { RtlNtStatusToDosError(status) };
            let err = io::Error::from_raw_os_error(dos_err as i32);
            map_metadata_error(context, display_path, err)
        }
    }

    fn split_windows_root_and_parts<'a>(
        path: &'a Path,
    ) -> Result<(PathBuf, Vec<&'a OsStr>), FsPolicyError> {
        let mut root_path: Option<PathBuf> = None;
        let mut has_root = false;
        let mut parts: Vec<&'a OsStr> = Vec::new();
        for component in path.components() {
            match component {
                Component::Prefix(prefix_comp) => {
                    let root = match prefix_comp.kind() {
                        std::path::Prefix::Disk(drive)
                        | std::path::Prefix::VerbatimDisk(drive) => {
                            if !drive.is_ascii_alphabetic() {
                                return Err(FsPolicyError::InvalidPath(format!(
                                    "不支持的 Windows 盘符路径：{}",
                                    path.display()
                                )));
                            }
                            PathBuf::from(format!(r"\\?\{}:\", drive as char))
                        }
                        std::path::Prefix::UNC(server, share)
                        | std::path::Prefix::VerbatimUNC(server, share) => {
                            if server.is_empty() || share.is_empty() {
                                return Err(FsPolicyError::InvalidPath(format!(
                                    "无效的 Windows UNC 路径：{}",
                                    path.display()
                                )));
                            }
                            let mut unc = OsString::from(r"\\?\UNC\");
                            unc.push(server);
                            unc.push(r"\");
                            unc.push(share);
                            unc.push(r"\");
                            PathBuf::from(unc)
                        }
                        std::path::Prefix::DeviceNS(_) | std::path::Prefix::Verbatim(_) => {
                            return Err(FsPolicyError::InvalidPath(format!(
                                "不支持的 Windows 路径前缀：{}",
                                path.display()
                            )));
                        }
                    };
                    root_path = Some(root);
                }
                Component::RootDir => {
                    has_root = true;
                }
                Component::CurDir => {}
                Component::ParentDir => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "路径不能包含上级目录段（..）：{}",
                        path.display()
                    )));
                }
                Component::Normal(part) => {
                    parts.push(part);
                }
            }
        }
        let Some(root) = root_path else {
            return Err(FsPolicyError::InvalidPath(format!(
                "Windows 路径缺少盘符或 UNC 根前缀：{}",
                path.display()
            )));
        };
        if !has_root {
            return Err(FsPolicyError::InvalidPath(format!(
                "路径必须为绝对路径：{}",
                path.display()
            )));
        }
        Ok((root, parts))
    }

    fn open_windows_volume_root(
        root_path: &Path,
        access_mode: u32,
    ) -> Result<(File, WinFileIdentity), FsPolicyError> {
        let mut options = std::fs::OpenOptions::new();
        options
            .read(true)
            .access_mode(access_mode)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        let handle = options
            .open(root_path)
            .map_err(|err| map_metadata_error("打开卷根目录失败", root_path, err))?;
        let info = query_handle_info(handle.as_raw_handle() as HANDLE, "卷根目录")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsPolicyError::SymlinkNotAllowed(
                root_path.display().to_string(),
            ));
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
            return Err(FsPolicyError::InvalidPath(format!(
                "卷根路径不是目录：{}",
                root_path.display()
            )));
        }
        Ok((handle, identity_from_info(&info)))
    }

    fn open_dir_component_nt(
        parent: &File,
        name: &OsStr,
        desired_access: u32,
        display_path: &Path,
    ) -> Result<(File, WinFileIdentity), FsPolicyError> {
        let dir_file = match nt_create_relative(
            parent,
            name,
            desired_access,
            FILE_ATTRIBUTE_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        ) {
            Ok(file) => file,
            Err(status) => {
                if status == STATUS_NOT_A_DIRECTORY {
                    if let Ok(probe) = nt_create_relative(
                        parent,
                        name,
                        FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                        0,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        FILE_OPEN,
                        FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
                    ) {
                        if let Ok(info) =
                            query_handle_info(probe.as_raw_handle() as HANDLE, "路径分量")
                        {
                            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                                return Err(FsPolicyError::SymlinkNotAllowed(
                                    display_path.display().to_string(),
                                ));
                            }
                        }
                    }
                }
                return Err(map_nt_error(status, "打开目录失败", display_path));
            }
        };
        let info = query_handle_info(dir_file.as_raw_handle() as HANDLE, "目录")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsPolicyError::SymlinkNotAllowed(
                display_path.display().to_string(),
            ));
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
            return Err(FsPolicyError::InvalidPath(format!(
                "路径不是目录：{}",
                display_path.display()
            )));
        }
        Ok((dir_file, identity_from_info(&info)))
    }

    /// 从可信卷/共享根句柄起，用 `NtCreateFile(..., FILE_OPEN, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT)`
    /// 逐级无重解析打开目录，并在每一级检查 `FILE_ATTRIBUTE_REPARSE_POINT` 与记录文件身份。
    fn open_dir_from_root_no_reparse(
        dir_path: &Path,
        final_access: u32,
        label: &str,
    ) -> Result<(File, WinFileIdentity, PathBuf), FsPolicyError> {
        let (root_path, parts) = split_windows_root_and_parts(dir_path)?;
        let root_access = if parts.is_empty() {
            final_access
        } else {
            FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
        };
        let (mut current, mut current_id) = open_windows_volume_root(&root_path, root_access)?;
        let mut walked = root_path;
        let last_index = parts.len().saturating_sub(1);
        for (index, part) in parts.into_iter().enumerate() {
            walked.push(part);
            let step_access = if index == last_index {
                final_access
            } else {
                FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
            };
            let (next_handle, next_id) =
                open_dir_component_nt(&current, part, step_access, &walked)?;
            current = next_handle;
            current_id = next_id;
        }
        let final_dir = final_path_from_handle(current.as_raw_handle() as HANDLE, label)?;
        Ok((current, current_id, final_dir))
    }

    fn open_dir_relative_nt(
        anchor: File,
        anchor_path: &Path,
        relative: &Path,
        final_access: u32,
    ) -> Result<(File, WinFileIdentity, PathBuf), FsPolicyError> {
        let mut parts: Vec<&OsStr> = Vec::new();
        for component in relative.components() {
            match component {
                Component::CurDir => {}
                Component::Normal(part) => parts.push(part),
                _ => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "导出目录相对路径非法：{}",
                        relative.display()
                    )));
                }
            }
        }
        let mut current = anchor;
        let mut walked = anchor_path.to_path_buf();
        let last_index = parts.len().saturating_sub(1);
        for (index, part) in parts.into_iter().enumerate() {
            walked.push(part);
            let step_access = if index == last_index {
                final_access
            } else {
                FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
            };
            let (next_handle, _) = open_dir_component_nt(&current, part, step_access, &walked)?;
            current = next_handle;
        }
        let info = query_handle_info(current.as_raw_handle() as HANDLE, "导出目录")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsPolicyError::SymlinkNotAllowed(
                walked.display().to_string(),
            ));
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
            return Err(FsPolicyError::InvalidPath(format!(
                "导出路径不是目录：{}",
                walked.display()
            )));
        }
        let final_dir = final_path_from_handle(current.as_raw_handle() as HANDLE, "导出目录")?;
        Ok((current, identity_from_info(&info), final_dir))
    }

    fn open_leaf_file_nt(
        parent: &File,
        file_name: &OsStr,
        desired_access: u32,
        display_path: &Path,
    ) -> Result<File, FsPolicyError> {
        let file = match nt_create_relative(
            parent,
            file_name,
            desired_access,
            FILE_ATTRIBUTE_NORMAL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN,
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        ) {
            Ok(file) => file,
            Err(status) => {
                if status == STATUS_FILE_IS_A_DIRECTORY {
                    if let Ok(probe) = nt_create_relative(
                        parent,
                        file_name,
                        FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                        FILE_ATTRIBUTE_DIRECTORY,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        FILE_OPEN,
                        FILE_DIRECTORY_FILE
                            | FILE_SYNCHRONOUS_IO_NONALERT
                            | FILE_OPEN_REPARSE_POINT,
                    ) {
                        if let Ok(info) =
                            query_handle_info(probe.as_raw_handle() as HANDLE, "读取目标")
                        {
                            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                                return Err(FsPolicyError::SymlinkNotAllowed(
                                    display_path.display().to_string(),
                                ));
                            }
                        }
                    }
                    return Err(FsPolicyError::NotRegularFile(
                        display_path.display().to_string(),
                    ));
                }
                return Err(map_nt_error(status, "打开读取目标失败", display_path));
            }
        };
        let info = query_handle_info(file.as_raw_handle() as HANDLE, "文件")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsPolicyError::SymlinkNotAllowed(
                display_path.display().to_string(),
            ));
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
            return Err(FsPolicyError::NotRegularFile(
                display_path.display().to_string(),
            ));
        }
        Ok(file)
    }

    fn is_strict_or_equal_child_windows(parent_final: &Path, child_final: &Path) -> bool {
        let parent_norm = normalize_windows_path(parent_final)
            .trim_end_matches('\\')
            .to_string();
        let child_norm = normalize_windows_path(child_final)
            .trim_end_matches('\\')
            .to_string();
        if parent_norm.is_empty() || child_norm.is_empty() {
            return false;
        }
        child_norm == parent_norm
            || child_norm
                .strip_prefix(&parent_norm)
                .map(|rest| rest.starts_with('\\'))
                .unwrap_or(false)
    }

    pub(super) fn validate_path_no_reparse(normalized: &Path) -> Result<PathBuf, FsPolicyError> {
        let (root_path, parts) = split_windows_root_and_parts(normalized)?;
        let (mut current, _) = open_windows_volume_root(
            &root_path,
            FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        )?;
        let Some((&last_part, parent_parts)) = parts.split_last() else {
            return final_path_from_handle(current.as_raw_handle() as HANDLE, "卷根目录");
        };
        let mut walked = root_path;
        for part in parent_parts {
            walked.push(part);
            let (next_handle, _) = open_dir_component_nt(
                &current,
                part,
                FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                &walked,
            )?;
            current = next_handle;
        }
        walked.push(last_part);
        let leaf_handle = match nt_create_relative(
            &current,
            last_part,
            FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN,
            FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        ) {
            Ok(file) => file,
            Err(status) => return Err(map_nt_error(status, "检查路径分量失败", &walked)),
        };
        let info = query_handle_info(leaf_handle.as_raw_handle() as HANDLE, "路径")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsPolicyError::SymlinkNotAllowed(
                normalized.display().to_string(),
            ));
        }
        final_path_from_handle(leaf_handle.as_raw_handle() as HANDLE, "路径")
    }

    pub(super) fn inspect_read_anchor_no_reparse(
        raw_root: &Path,
        relative: &Path,
        normalized_target: &Path,
        allowed_extensions: &[&str],
    ) -> Result<(PathBuf, PathBuf, Vec<WinFileIdentity>), FsPolicyError> {
        let (root_handle, root_id, final_root) = open_dir_from_root_no_reparse(
            raw_root,
            FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            "白名单根目录",
        )?;
        let mut components: Vec<&OsStr> = Vec::new();
        for comp in relative.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(part) => components.push(part),
                _ => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "目标相对路径非法：{}",
                        relative.display()
                    )));
                }
            }
        }
        let Some((&file_name, parent_parts)) = components.split_last() else {
            return Err(FsPolicyError::NotRegularFile(
                normalized_target.display().to_string(),
            ));
        };
        let mut dir_ids = Vec::with_capacity(1 + parent_parts.len());
        dir_ids.push(root_id);
        let mut current = root_handle;
        let mut walked = raw_root.to_path_buf();
        for part in parent_parts {
            walked.push(part);
            let (next_handle, next_id) = open_dir_component_nt(
                &current,
                part,
                FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                &walked,
            )?;
            current = next_handle;
            dir_ids.push(next_id);
        }
        let expected_depth = final_root.components().count() + 1 + parent_parts.len();
        let file_handle = open_leaf_file_nt(
            &current,
            file_name,
            FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            normalized_target,
        )?;
        let final_target = verify_read_handle_contained_in_depth(
            &file_handle,
            normalized_target,
            &final_root,
            Some(expected_depth),
        )?;
        validate_path_extension(&final_target, allowed_extensions)?;
        Ok((final_target, final_root, dir_ids))
    }

    pub(super) fn validate_read_target_no_reparse(
        raw_root: &Path,
        relative: &Path,
        normalized_target: &Path,
        allowed_extensions: &[&str],
    ) -> Result<PathBuf, FsPolicyError> {
        let (final_target, _, _) = inspect_read_anchor_no_reparse(
            raw_root,
            relative,
            normalized_target,
            allowed_extensions,
        )?;
        Ok(final_target)
    }

    pub(super) fn open_subtitle_file(
        raw_root: &Path,
        normalized_target: &Path,
        expected_dir_ids: &[WinFileIdentity],
        final_root: &Path,
        relative: &Path,
    ) -> Result<File, FsPolicyError> {
        let Some((&expected_root_id, expected_parent_ids)) = expected_dir_ids.split_first() else {
            return Err(FsPolicyError::InvalidPath(
                "缺少白名单根目录身份锚点".to_string(),
            ));
        };
        let (root_handle, root_id, current_final_root) = open_dir_from_root_no_reparse(
            raw_root,
            FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            "白名单根目录",
        )?;
        if root_id != expected_root_id
            || normalize_windows_path(&current_final_root) != normalize_windows_path(final_root)
        {
            return Err(FsPolicyError::InvalidPath(format!(
                "白名单根目录在校验后发生变化：{}",
                raw_root.display()
            )));
        }
        let mut components: Vec<&OsStr> = Vec::new();
        for comp in relative.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(part) => components.push(part),
                _ => {
                    return Err(FsPolicyError::InvalidPath(format!(
                        "目标相对路径非法：{}",
                        relative.display()
                    )));
                }
            }
        }
        let Some((&file_name, parent_parts)) = components.split_last() else {
            return Err(FsPolicyError::InvalidPath(format!(
                "目标路径缺少文件名：{}",
                normalized_target.display()
            )));
        };
        if parent_parts.len() != expected_parent_ids.len() {
            return Err(FsPolicyError::InvalidPath(
                "目标父目录层级与校验锚点不一致".to_string(),
            ));
        }
        let mut current = root_handle;
        let mut walked = raw_root.to_path_buf();
        for (part, &expected_parent_id) in parent_parts.iter().zip(expected_parent_ids.iter()) {
            walked.push(part);
            let (next_handle, next_id) = open_dir_component_nt(
                &current,
                part,
                FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                &walked,
            )?;
            if next_id != expected_parent_id {
                return Err(FsPolicyError::InvalidPath(format!(
                    "父目录在校验后发生变化：{}",
                    walked.display()
                )));
            }
            current = next_handle;
        }
        let expected_depth = final_root.components().count() + 1 + parent_parts.len();
        let file = open_leaf_file_nt(
            &current,
            file_name,
            GENERIC_READ | SYNCHRONIZE,
            normalized_target,
        )?;
        verify_read_handle_contained_in_depth(
            &file,
            normalized_target,
            final_root,
            Some(expected_depth),
        )?;
        Ok(file)
    }

    fn verify_read_handle_contained_in_depth(
        file: &File,
        display_path: &Path,
        final_root: &Path,
        expected_depth: Option<usize>,
    ) -> Result<PathBuf, FsPolicyError> {
        let handle = file.as_raw_handle() as HANDLE;
        let info = query_handle_info(handle, "文件")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsPolicyError::SymlinkNotAllowed(
                display_path.display().to_string(),
            ));
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
            return Err(FsPolicyError::NotRegularFile(
                display_path.display().to_string(),
            ));
        }
        let final_path = final_path_from_handle(handle, "文件")?;
        if !is_strict_or_equal_child_windows(final_root, &final_path)
            || normalize_windows_path(final_root) == normalize_windows_path(&final_path)
        {
            return Err(FsPolicyError::SymlinkNotAllowed(
                display_path.display().to_string(),
            ));
        }
        if let Some(depth) = expected_depth {
            if final_path.components().count() != depth {
                return Err(FsPolicyError::SymlinkNotAllowed(
                    display_path.display().to_string(),
                ));
            }
        }
        Ok(final_path)
    }

    pub(super) fn resolve_default_exports_dir(
        norm_data_dir: &Path,
    ) -> Result<(PathBuf, PathBuf, PathBuf, WinFileIdentity, WinFileIdentity), FsPolicyError> {
        let (data_dir_handle, data_dir_id, final_data_dir) = open_dir_from_root_no_reparse(
            norm_data_dir,
            FILE_LIST_DIRECTORY
                | FILE_ADD_SUBDIRECTORY
                | FILE_TRAVERSE
                | FILE_READ_ATTRIBUTES
                | SYNCHRONIZE,
            "数据目录",
        )?;
        run_export_pre_mkdir_test_hook();

        let exports_os = OsStr::new(DEFAULT_EXPORTS_DIR_NAME);
        let exports_display = norm_data_dir.join(DEFAULT_EXPORTS_DIR_NAME);
        let exports_handle = nt_create_relative(
            &data_dir_handle,
            exports_os,
            FILE_LIST_DIRECTORY | FILE_ADD_FILE | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            FILE_ATTRIBUTE_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN_IF,
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        )
        .map_err(|status| map_nt_error(status, "创建或打开导出目录失败", &exports_display))?;
        let info = query_handle_info(exports_handle.as_raw_handle() as HANDLE, "导出目录")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsPolicyError::SymlinkNotAllowed(
                exports_display.display().to_string(),
            ));
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
            return Err(FsPolicyError::InvalidPath(format!(
                "导出路径不是目录：{}",
                exports_display.display()
            )));
        }
        let exports_id = identity_from_info(&info);
        let final_exports =
            final_path_from_handle(exports_handle.as_raw_handle() as HANDLE, "导出目录")?;
        let expected_exports = final_data_dir.join(DEFAULT_EXPORTS_DIR_NAME);
        if normalize_windows_path(&final_exports) != normalize_windows_path(&expected_exports) {
            return Err(FsPolicyError::SymlinkNotAllowed(
                expected_exports.display().to_string(),
            ));
        }

        // 从卷根句柄复核无祖先置换。
        let (recheck_data_handle, recheck_data_id, _) = open_dir_from_root_no_reparse(
            norm_data_dir,
            FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            "数据目录",
        )?;
        if recheck_data_id != data_dir_id {
            return Err(FsPolicyError::InvalidPath(format!(
                "数据目录在校验后发生变化：{}",
                norm_data_dir.display()
            )));
        }
        let (_recheck_exports_handle, recheck_exports_id) = open_dir_component_nt(
            &recheck_data_handle,
            exports_os,
            FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            &exports_display,
        )?;
        if recheck_exports_id != exports_id {
            return Err(FsPolicyError::InvalidPath(format!(
                "导出目录在校验后发生变化：{}",
                exports_display.display()
            )));
        }

        Ok((
            final_exports,
            final_data_dir,
            PathBuf::from(DEFAULT_EXPORTS_DIR_NAME),
            data_dir_id,
            exports_id,
        ))
    }

    pub(super) fn resolve_custom_export_dir(
        raw_root: &Path,
        relative_dir: &Path,
        norm_dir: &Path,
    ) -> Result<(PathBuf, PathBuf, WinFileIdentity, WinFileIdentity), FsPolicyError> {
        let dir_access = FILE_LIST_DIRECTORY
            | FILE_ADD_FILE
            | FILE_TRAVERSE
            | FILE_READ_ATTRIBUTES
            | SYNCHRONIZE;
        let (root_handle, anchor_id, final_root) =
            open_dir_from_root_no_reparse(raw_root, dir_access, "白名单根目录")?;
        let (_dir_handle, dir_id, final_dir) =
            open_dir_relative_nt(root_handle, raw_root, relative_dir, dir_access)?;
        let expected_depth = final_root.components().count() + relative_dir.components().count();
        if !is_strict_or_equal_child_windows(&final_root, &final_dir)
            || final_dir.components().count() != expected_depth
        {
            return Err(FsPolicyError::SymlinkNotAllowed(
                norm_dir.display().to_string(),
            ));
        }
        Ok((final_dir, final_root, anchor_id, dir_id))
    }

    pub(super) fn verify_handle_path(
        file: &File,
        expected_path: &Path,
    ) -> Result<(), FsPolicyError> {
        let handle = file.as_raw_handle() as HANDLE;
        let info = query_handle_info(handle, "文件")?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsPolicyError::SymlinkNotAllowed(
                expected_path.display().to_string(),
            ));
        }
        let final_path = final_path_from_handle(handle, "文件")?;
        if normalize_windows_path(&final_path) != normalize_windows_path(expected_path) {
            return Err(FsPolicyError::SymlinkNotAllowed(
                expected_path.display().to_string(),
            ));
        }
        Ok(())
    }

    struct TempExportGuard {
        cleanup_handle: Option<File>,
        file_id: WinFileIdentity,
        armed: Cell<bool>,
    }

    impl TempExportGuard {
        fn cleanup(&self) -> Result<(), FsPolicyError> {
            if !self.armed.replace(false) {
                return Ok(());
            }
            let Some(cleanup_file) = self.cleanup_handle.as_ref() else {
                return Ok(());
            };
            let handle = cleanup_file.as_raw_handle() as HANDLE;
            let info = query_handle_info(handle, "导出临时文件")?;
            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
                || identity_from_info(&info) != self.file_id
            {
                return Err(FsPolicyError::InvalidPath(
                    "导出临时文件身份异常，拒绝清理".to_string(),
                ));
            }
            mark_handle_for_deletion(handle)
                .map_err(|err| FsPolicyError::io("清理导出临时文件失败", err))
        }

        fn disarm(&self) {
            self.armed.set(false);
        }
    }

    impl Drop for TempExportGuard {
        fn drop(&mut self) {
            if self.armed.get() {
                let _ = self.cleanup();
            }
        }
    }

    struct VerifiedDirHandle {
        dir_handle: File,
        file_id: WinFileIdentity,
    }

    impl VerifiedDirHandle {
        fn open_target(target: &ResolvedExportTarget) -> Result<Self, FsPolicyError> {
            let dir_access = FILE_LIST_DIRECTORY
                | FILE_ADD_FILE
                | FILE_TRAVERSE
                | FILE_READ_ATTRIBUTES
                | SYNCHRONIZE;
            let (anchor_handle, anchor_id, _) = open_dir_from_root_no_reparse(
                &target.anchor_dir,
                dir_access,
                "导出锚点目录",
            )?;
            if anchor_id != target.expected_anchor_id {
                return Err(FsPolicyError::InvalidPath(format!(
                    "导出锚点目录在校验后发生变化：{}",
                    target.anchor_dir.display()
                )));
            }
            let (dir_handle, dir_id, _) = open_dir_relative_nt(
                anchor_handle,
                &target.anchor_dir,
                &target.relative_dir,
                dir_access,
            )?;
            if dir_id != target.expected_dir_id {
                return Err(FsPolicyError::InvalidPath(format!(
                    "导出目标目录在校验后发生变化：{}",
                    target.canonical_dir.display()
                )));
            }
            verify_handle_path(&dir_handle, &target.canonical_dir)?;
            Ok(Self {
                dir_handle,
                file_id: dir_id,
            })
        }

        fn create_staging_file(&self) -> Result<(File, TempExportGuard), FsPolicyError> {
            for _ in 0..64u32 {
                let seq = EXPORT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let temp_name = format!(".export-{}-{seq}.tmp", std::process::id());
                let file = match nt_create_relative(
                    &self.dir_handle,
                    OsStr::new(&temp_name),
                    GENERIC_WRITE | FILE_READ_ATTRIBUTES | DELETE | SYNCHRONIZE,
                    FILE_ATTRIBUTE_NORMAL,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    FILE_CREATE,
                    FILE_NON_DIRECTORY_FILE
                        | FILE_SYNCHRONOUS_IO_NONALERT
                        | FILE_OPEN_REPARSE_POINT,
                ) {
                    Ok(file) => file,
                    Err(status) => {
                        if status == STATUS_OBJECT_NAME_COLLISION {
                            continue;
                        }
                        let dos_err = unsafe { RtlNtStatusToDosError(status) };
                        let err = io::Error::from_raw_os_error(dos_err as i32);
                        return Err(FsPolicyError::io("创建导出临时文件失败", err));
                    }
                };
                let info = match query_handle_info(file.as_raw_handle() as HANDLE, "导出临时文件")
                {
                    Ok(info) => info,
                    Err(err) => {
                        let _ = mark_handle_for_deletion(file.as_raw_handle() as HANDLE);
                        return Err(err);
                    }
                };
                let cleanup_handle = match file.try_clone() {
                    Ok(cloned) => cloned,
                    Err(error) => {
                        let _ = mark_handle_for_deletion(file.as_raw_handle() as HANDLE);
                        return Err(FsPolicyError::io("复制导出临时文件句柄失败", error));
                    }
                };
                let guard = TempExportGuard {
                    cleanup_handle: Some(cleanup_handle),
                    file_id: identity_from_info(&info),
                    armed: Cell::new(true),
                };
                if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                    || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
                {
                    return Err(FsPolicyError::InvalidPath(
                        "导出临时文件不是普通文件".to_string(),
                    ));
                }
                return Ok((file, guard));
            }
            Err(FsPolicyError::io(
                "创建导出临时文件失败",
                io::Error::new(io::ErrorKind::AlreadyExists, "临时文件重名次数过多"),
            ))
        }

        fn verify_temp_entry(&self, guard: &TempExportGuard) -> Result<(), FsPolicyError> {
            let Some(cleanup_file) = guard.cleanup_handle.as_ref() else {
                return Err(FsPolicyError::InvalidPath(
                    "导出临时文件句柄不可用".to_string(),
                ));
            };
            let info = query_handle_info(cleanup_file.as_raw_handle() as HANDLE, "导出临时文件")?;
            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
            {
                return Err(FsPolicyError::SymlinkNotAllowed(
                    "导出临时文件在提交前发生变化".to_string(),
                ));
            }
            if identity_from_info(&info) != guard.file_id {
                return Err(FsPolicyError::SymlinkNotAllowed(
                    "导出临时文件在提交前发生变化".to_string(),
                ));
            }
            Ok(())
        }

        fn rename_handle_to_target(
            &self,
            file: &File,
            target_name: &str,
            replace_if_exists: bool,
        ) -> Result<(), io::Error> {
            let target_name = validate_windows_relative_rename_name(target_name)
                .map_err(|message| io::Error::new(io::ErrorKind::InvalidInput, message))?;
            let dir_handle = self.dir_handle.as_raw_handle() as HANDLE;
            let dir_info = query_handle_info(dir_handle, "导出目录")
                .map_err(|error| io::Error::new(io::ErrorKind::Other, error.to_string()))?;
            if dir_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || dir_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
                || identity_from_info(&dir_info) != self.file_id
            {
                return Err(io::Error::new(
                    io::ErrorKind::Other,
                    "导出目录在提交前身份异常，拒绝重命名",
                ));
            }
            let utf16_name: Vec<u16> = target_name.encode_utf16().collect();
            let header_offset = std::mem::offset_of!(NtFileRenameInformation, file_name);
            let (name_bytes, total_bytes) = compute_file_rename_buffer_layout(
                header_offset,
                std::mem::size_of::<NtFileRenameInformation>(),
                utf16_name.len(),
            )
            .map_err(|message| io::Error::new(io::ErrorKind::InvalidInput, message))?;
            let u64_len = total_bytes.div_ceil(std::mem::size_of::<u64>());
            let mut buffer = vec![0u64; u64_len];
            unsafe {
                let info_ptr = buffer.as_mut_ptr().cast::<NtFileRenameInformation>();
                (*info_ptr).replace_if_exists = if replace_if_exists { 1 } else { 0 };
                (*info_ptr).root_directory = dir_handle;
                (*info_ptr).file_name_length = name_bytes;
                let dst = buffer
                    .as_mut_ptr()
                    .cast::<u8>()
                    .add(header_offset)
                    .cast::<u16>();
                std::ptr::copy_nonoverlapping(utf16_name.as_ptr(), dst, utf16_name.len());
            }
            let mut io_status = IO_STATUS_BLOCK {
                anonymous: IO_STATUS_BLOCK_0 { status: 0 },
                information: 0,
            };
            let status = unsafe {
                NtSetInformationFile(
                    file.as_raw_handle() as HANDLE,
                    &mut io_status,
                    buffer.as_ptr().cast::<c_void>(),
                    total_bytes as u32,
                    FILE_RENAME_INFORMATION_CLASS,
                )
            };
            if status >= 0 {
                Ok(())
            } else if status == STATUS_OBJECT_NAME_COLLISION {
                Err(io::Error::from_raw_os_error(ERROR_ALREADY_EXISTS))
            } else {
                let dos_err = unsafe { RtlNtStatusToDosError(status) };
                Err(io::Error::from_raw_os_error(dos_err as i32))
            }
        }

        fn publish_create_new(
            &self,
            guard: &TempExportGuard,
            target_name: &str,
        ) -> Result<(), FsPolicyError> {
            self.verify_temp_entry(guard)?;
            let cleanup_file = guard
                .cleanup_handle
                .as_ref()
                .ok_or_else(|| FsPolicyError::InvalidPath("导出临时文件句柄不可用".to_string()))?;
            match self.rename_handle_to_target(cleanup_file, target_name, false) {
                Ok(()) => {}
                Err(err)
                    if err.kind() == io::ErrorKind::AlreadyExists
                        || err.raw_os_error() == Some(ERROR_ALREADY_EXISTS) =>
                {
                    return Err(FsPolicyError::AlreadyExists);
                }
                Err(err) => return Err(FsPolicyError::io("创建导出文件失败", err)),
            }
            let info = query_handle_info(cleanup_file.as_raw_handle() as HANDLE, "最终导出文件")?;
            if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
                || identity_from_info(&info) != guard.file_id
            {
                return Err(FsPolicyError::InvalidPath(
                    "导出目标在提交后身份异常".to_string(),
                ));
            }
            guard.disarm();
            Ok(())
        }
    }

    pub(super) fn write_controlled_export_file<F>(
        target: &ResolvedExportTarget,
        bytes: &[u8],
        overwrite: bool,
        commit_hook: F,
    ) -> Result<(), FsPolicyError>
    where
        F: FnOnce(&dyn Fn() -> Result<(), FsPolicyError>) -> Result<(), FsPolicyError>,
    {
        if overwrite {
            return Err(FsPolicyError::OverwriteUnsupported);
        }
        let dir = VerifiedDirHandle::open_target(target)?;
        let (mut file, temp_guard) = dir.create_staging_file()?;
        let write_result = (|| -> io::Result<()> {
            file.write_all(bytes)?;
            file.sync_all()
        })();
        drop(file);
        if let Err(err) = write_result {
            let _ = temp_guard.cleanup();
            return Err(FsPolicyError::io("写入导出临时文件失败", err));
        }

        run_export_post_stage_test_hook();

        struct PublishState {
            attempted: Cell<bool>,
            published: Cell<bool>,
        }
        let publish_state = PublishState {
            attempted: Cell::new(false),
            published: Cell::new(false),
        };
        let publish = || -> Result<(), FsPolicyError> {
            if publish_state.attempted.replace(true) {
                return Err(FsPolicyError::InvalidPath(
                    "导出发布动作不可重复调用".to_string(),
                ));
            }
            dir.publish_create_new(&temp_guard, target.file_name())?;
            publish_state.published.set(true);
            Ok(())
        };

        let hook_result = commit_hook(&publish);
        let cleanup_result = temp_guard.cleanup();
        hook_result?;
        cleanup_result?;
        Ok(())
    }
}

#[cfg(not(any(unix, windows)))]
mod fallback_fs {
    use super::*;

    pub(super) fn write_controlled_export_file<F>(
        target: &ResolvedExportTarget,
        bytes: &[u8],
        overwrite: bool,
        commit_hook: F,
    ) -> Result<(), FsPolicyError>
    where
        F: FnOnce(&dyn Fn() -> Result<(), FsPolicyError>) -> Result<(), FsPolicyError>,
    {
        if overwrite {
            return Err(FsPolicyError::OverwriteUnsupported);
        }
        let canonical_dir = validate_no_symlink_components(&target.canonical_dir)?;
        if canonical_dir != target.canonical_dir {
            return Err(FsPolicyError::InvalidPath(format!(
                "导出目录在校验后发生变化：{}",
                target.canonical_dir.display()
            )));
        }
        let dir_metadata = fs::symlink_metadata(&canonical_dir)
            .map_err(|err| map_metadata_error("检查导出目录失败", &canonical_dir, err))?;
        if is_symlink_or_reparse(&dir_metadata) || !dir_metadata.is_dir() {
            return Err(FsPolicyError::SymlinkNotAllowed(
                canonical_dir.display().to_string(),
            ));
        }
        let mut staged: Option<(File, PathBuf)> = None;
        for _ in 0..64u32 {
            let seq = EXPORT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let temp_path = canonical_dir.join(format!(".export-{}-{seq}.tmp", std::process::id()));
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            match options.open(&temp_path) {
                Ok(file) => {
                    staged = Some((file, temp_path));
                    break;
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => return Err(FsPolicyError::io("创建导出临时文件失败", err)),
            }
        }
        let Some((mut file, temp_path)) = staged else {
            return Err(FsPolicyError::io(
                "创建导出临时文件失败",
                io::Error::new(io::ErrorKind::AlreadyExists, "临时文件重名次数过多"),
            ));
        };
        let write_result = (|| -> io::Result<()> {
            file.write_all(bytes)?;
            file.sync_all()
        })();
        drop(file);
        if let Err(err) = write_result {
            let _ = fs::remove_file(&temp_path);
            return Err(FsPolicyError::io("写入导出临时文件失败", err));
        }
        run_export_post_stage_test_hook();
        let publish = || -> Result<(), FsPolicyError> {
            match fs::hard_link(&temp_path, &target.target_path) {
                Ok(()) => Ok(()),
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                    Err(FsPolicyError::AlreadyExists)
                }
                Err(_) => Err(FsPolicyError::AtomicPublishUnsupported),
            }
        };
        let hook_result = commit_hook(&publish);
        let cleanup_result = match fs::remove_file(&temp_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(FsPolicyError::io("清理导出临时文件失败", err)),
        };
        hook_result?;
        cleanup_result?;
        Ok(())
    }
}

/// 受控原子导出写入。
///
/// Unix 上先把白名单根目录或 `<data_dir>` 固定为目录句柄，再逐级 `openat` 到目标目录并
/// 以该目录句柄执行暂存、发布、清理与目录 `fsync`，即使路径上的目录在校验后被替换为
/// 指向外部的符号链接也不会跟随。非 Unix 的 Windows 使用句柄相对创建/重命名与句柄真实
/// 路径复核；不支持原子覆盖的平台继续显式返回 [`FsPolicyError::OverwriteUnsupported`]。
pub fn write_controlled_export_file<F>(
    target: &ResolvedExportTarget,
    bytes: &[u8],
    overwrite: bool,
    commit_hook: F,
) -> Result<(), FsPolicyError>
where
    F: FnOnce(&dyn Fn() -> Result<(), FsPolicyError>) -> Result<(), FsPolicyError>,
{
    #[cfg(unix)]
    {
        unix_fs::write_controlled_export_file(target, bytes, overwrite, commit_hook)
    }
    #[cfg(windows)]
    {
        windows_fs::write_controlled_export_file(target, bytes, overwrite, commit_hook)
    }
    #[cfg(not(any(unix, windows)))]
    {
        fallback_fs::write_controlled_export_file(target, bytes, overwrite, commit_hook)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::types::McpPermissions;
    use std::fs;
    use tempfile::tempdir;

    fn snapshot(
        local_process: bool,
        file_access: bool,
        allowed_directories: Vec<PathBuf>,
    ) -> McpPolicySnapshot {
        McpPolicySnapshot::new(
            McpPermissions {
                read_info: true,
                local_process,
                ai_tools: false,
                file_access,
            },
            allowed_directories,
            1,
        )
    }

    fn file_access_snapshot(allowed_root: &Path) -> McpPolicySnapshot {
        snapshot(true, true, vec![allowed_root.to_path_buf()])
    }

    fn expected_export_path(path: PathBuf) -> PathBuf {
        #[cfg(windows)]
        {
            let text = path.to_string_lossy();
            PathBuf::from(simplify_windows_verbatim_path(text.as_ref()))
        }
        #[cfg(not(windows))]
        {
            path
        }
    }

    #[test]
    fn read_requires_file_access_permission() {
        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        fs::create_dir_all(&allowed).unwrap();
        let file = allowed.join("sample.srt");
        fs::write(&file, "1\n00:00:00,000 --> 00:00:01,000\nhello\n").unwrap();

        let policy = snapshot(true, false, vec![allowed.clone()]);
        let err = read_whitelisted_subtitle_text(&policy, &file).unwrap_err();
        assert!(matches!(err, FsPolicyError::PermissionDenied));
        let err =
            validate_whitelisted_read_path(&policy, &file, SUBTITLE_READ_EXTENSIONS).unwrap_err();
        assert!(matches!(err, FsPolicyError::PermissionDenied));
        let err =
            validate_whitelisted_read_path(&policy, &file, VIDEO_PROBE_EXTENSIONS).unwrap_err();
        assert!(matches!(err, FsPolicyError::PermissionDenied));
    }

    #[test]
    fn read_rejects_paths_outside_whitelist_and_invalid_lexical_paths() {
        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&allowed).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let inside_file = allowed.join("ok.srt");
        fs::write(&inside_file, "ok").unwrap();
        let outside_file = outside.join("evil.srt");
        fs::write(&outside_file, "evil").unwrap();
        let policy = file_access_snapshot(&allowed);

        let err = read_whitelisted_subtitle_text(&policy, &outside_file).unwrap_err();
        assert!(matches!(err, FsPolicyError::OutsideAllowedDirectories(_)));

        let parent_traversal = allowed.join("nested").join("..").join("ok.srt");
        assert!(matches!(
            validate_no_symlink_components(&parent_traversal),
            Err(FsPolicyError::InvalidPath(_))
        ));

        for bad in [
            PathBuf::new(),
            PathBuf::from("relative/ok.srt"),
            PathBuf::from("http://example.com/ok.srt"),
            PathBuf::from("https://example.com/ok.srt"),
            PathBuf::from("file:///tmp/ok.srt"),
            PathBuf::from("file:/tmp/ok.srt"),
            PathBuf::from("concat:segment.srt"),
            allowed.join("nul\0byte.srt"),
            allowed.join("line\nbreak.srt"),
        ] {
            let err = validate_no_symlink_components(&bad).unwrap_err();
            assert!(
                matches!(err, FsPolicyError::InvalidPath(_)),
                "路径应被词法拒绝 {bad:?}: {err}"
            );
        }

        // 即使绝对路径以合法白名单目录开头，包含协议样式子串也拒绝。
        let protocol_component = allowed.join("http://evil.srt");
        assert!(matches!(
            validate_no_symlink_components(&protocol_component),
            Err(FsPolicyError::InvalidPath(_))
        ));
        assert!(matches!(
            validate_whitelisted_read_path(&policy, &inside_file, &[".txt"]),
            Err(FsPolicyError::DisallowedExtension(_))
        ));
    }

    #[test]
    fn read_rejects_non_regular_disallowed_extension_oversize_and_invalid_utf8() {
        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        fs::create_dir_all(&allowed).unwrap();
        let policy = file_access_snapshot(&allowed);

        for (name, content) in [("a.txt", "txt"), ("a.exe", "exe")] {
            let path = allowed.join(name);
            fs::write(&path, content).unwrap();
            assert!(matches!(
                read_whitelisted_subtitle_text(&policy, &path),
                Err(FsPolicyError::DisallowedExtension(_))
            ));
        }
        let no_extension = allowed.join("noext");
        fs::write(&no_extension, "x").unwrap();
        assert!(matches!(
            read_whitelisted_subtitle_text(&policy, &no_extension),
            Err(FsPolicyError::DisallowedExtension(_))
        ));

        let subdir = allowed.join("dir.srt");
        fs::create_dir_all(&subdir).unwrap();
        assert!(matches!(
            validate_whitelisted_read_path(&policy, &subdir, SUBTITLE_READ_EXTENSIONS),
            Err(FsPolicyError::NotRegularFile(_))
        ));

        let oversize = allowed.join("big.srt");
        let big_file = File::create(&oversize).unwrap();
        big_file
            .set_len(MAX_SUBTITLE_FILE_BYTES as u64 + 1)
            .unwrap();
        let err = read_whitelisted_subtitle_text(&policy, &oversize).unwrap_err();
        match err {
            FsPolicyError::FileTooLarge { limit, .. } => {
                assert_eq!(limit, MAX_SUBTITLE_FILE_BYTES as u64);
            }
            other => panic!("应返回 FileTooLarge，实际：{other}"),
        }

        let invalid_utf8 = allowed.join("bad.srt");
        fs::write(&invalid_utf8, [0xff, 0xfe, 0xfd]).unwrap();
        assert!(matches!(
            read_whitelisted_subtitle_text(&policy, &invalid_utf8),
            Err(FsPolicyError::InvalidUtf8(_))
        ));
    }

    #[test]
    fn read_valid_srt_and_ass_strips_utf8_bom() {
        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        fs::create_dir_all(&allowed).unwrap();
        let policy = file_access_snapshot(&allowed);

        let srt_path = allowed.join("Episode.SRT");
        let srt_bytes = b"\xEF\xBB\xBF1\n00:00:00,000 --> 00:00:01,000\nhello\n";
        fs::write(&srt_path, srt_bytes).unwrap();
        let srt = read_whitelisted_subtitle_text(&policy, &srt_path).unwrap();
        assert_eq!(srt.extension, ".srt");
        assert_eq!(srt.canonical_path, fs::canonicalize(&srt_path).unwrap());
        assert_eq!(srt.content, "1\n00:00:00,000 --> 00:00:01,000\nhello\n");
        assert_eq!(srt.size_bytes, srt_bytes.len() as u64);

        let ass_path = allowed.join("Episode.ass");
        let ass_text = "[Script Info]\nTitle: sample\n";
        fs::write(&ass_path, ass_text).unwrap();
        let ass = read_whitelisted_subtitle_text(&policy, &ass_path).unwrap();
        assert_eq!(ass.extension, ".ass");
        assert_eq!(ass.content, ass_text);
        assert_eq!(ass.size_bytes, ass_text.len() as u64);
    }

    #[test]
    fn video_probe_path_validation_accepts_whitelisted_extensions() {
        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        fs::create_dir_all(&allowed).unwrap();
        let policy = file_access_snapshot(&allowed);

        for name in ["clip.MKV", "clip.mp4", "clip.m2ts", "clip.wmv"] {
            let path = allowed.join(name);
            fs::write(&path, b"fake-video").unwrap();
            let canonical =
                validate_whitelisted_read_path(&policy, &path, VIDEO_PROBE_EXTENSIONS).unwrap();
            assert_eq!(canonical, fs::canonicalize(&path).unwrap());
        }
        let unsupported = allowed.join("clip.txt");
        fs::write(&unsupported, b"x").unwrap();
        assert!(matches!(
            validate_whitelisted_read_path(&policy, &unsupported, VIDEO_PROBE_EXTENSIONS),
            Err(FsPolicyError::DisallowedExtension(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn read_rejects_symlink_file_and_symlink_parent_directory() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&allowed).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.srt");
        fs::write(&secret, "secret").unwrap();
        let policy = file_access_snapshot(&allowed);

        let link_file = allowed.join("link.srt");
        symlink(&secret, &link_file).unwrap();
        assert!(matches!(
            validate_whitelisted_read_path(&policy, &link_file, SUBTITLE_READ_EXTENSIONS),
            Err(FsPolicyError::SymlinkNotAllowed(_))
        ));
        assert!(matches!(
            read_whitelisted_subtitle_text(&policy, &link_file),
            Err(FsPolicyError::SymlinkNotAllowed(_))
        ));

        let link_dir = allowed.join("link-dir");
        symlink(&outside, &link_dir).unwrap();
        let through_link = link_dir.join("secret.srt");
        assert!(matches!(
            read_whitelisted_subtitle_text(&policy, &through_link),
            Err(FsPolicyError::SymlinkNotAllowed(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn whitelist_root_replaced_by_symlink_is_not_trusted() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let moved = dir.path().join("allowed-real");
        fs::create_dir_all(&allowed).unwrap();
        let file = allowed.join("ok.srt");
        fs::write(&file, "ok").unwrap();

        let policy = file_access_snapshot(&allowed);
        fs::rename(&allowed, &moved).unwrap();
        symlink(&moved, &allowed).unwrap();

        let real_file = moved.join("ok.srt");
        assert!(matches!(
            read_whitelisted_subtitle_text(&policy, &real_file),
            Err(FsPolicyError::OutsideAllowedDirectories(_))
        ));
        assert!(matches!(
            read_whitelisted_subtitle_text(&policy, &allowed.join("ok.srt")),
            Err(FsPolicyError::SymlinkNotAllowed(_))
        ));
    }

    #[test]
    fn export_file_name_validation_enforces_rules_and_extension_handling() {
        assert_eq!(
            validate_export_file_name_with_ext("EP01", EXPORT_EXTENSIONS, ".sup").unwrap(),
            "EP01.sup"
        );
        assert_eq!(
            validate_export_file_name_with_ext("EP01.SRT", EXPORT_EXTENSIONS, ".ass").unwrap(),
            "EP01.srt"
        );
        assert_eq!(
            validate_export_file_name_with_ext("custom-name.ass", EXPORT_EXTENSIONS, ".sup")
                .unwrap(),
            "custom-name.ass"
        );
        assert_eq!(
            validate_export_file_name_with_ext("caption", EXPORT_EXTENSIONS, ".srt").unwrap(),
            "caption.srt"
        );

        for bad in [
            "",
            "   ",
            "../evil.sup",
            "a/b.sup",
            "a\\b.sup",
            "..",
            "a..b.sup",
            ".hidden.sup",
            "foo.",
            "foo ",
            " foo.sup",
            "CON",
            "con",
            "CON.sup",
            "NUL.txt",
            "COM1.sup",
            "COM¹.sup",
            "LPT²",
            "COM³",
            "LPT9",
            "foo\0bar.sup",
            "foo\nbar.sup",
            "a:b.sup",
            "a*b.sup",
            "a?b.sup",
            "a\"b.sup",
            "a<b.sup",
            "a>b.sup",
            "a|b.sup",
            "plain.txt",
            "plain.exe",
        ] {
            let err =
                validate_export_file_name_with_ext(bad, EXPORT_EXTENSIONS, ".sup").unwrap_err();
            assert!(
                matches!(
                    err,
                    FsPolicyError::InvalidFileName(_) | FsPolicyError::DisallowedExtension(_)
                ),
                "非法文件名应被拒绝 {bad:?}: {err}"
            );
        }

        let max_allowed = format!("{}.srt", "a".repeat(MAX_EXPORT_FILE_NAME_BYTES - 4));
        assert_eq!(max_allowed.len(), MAX_EXPORT_FILE_NAME_BYTES);
        assert_eq!(
            validate_export_file_name_with_ext(&max_allowed, EXPORT_EXTENSIONS, ".srt").unwrap(),
            max_allowed
        );
        let too_long_raw = format!("{}.srt", "a".repeat(MAX_EXPORT_FILE_NAME_BYTES - 3));
        assert!(matches!(
            validate_export_file_name_with_ext(&too_long_raw, EXPORT_EXTENSIONS, ".srt"),
            Err(FsPolicyError::InvalidFileName(_))
        ));
        let too_long_after_append = "a".repeat(MAX_EXPORT_FILE_NAME_BYTES - 2);
        assert!(matches!(
            validate_export_file_name_with_ext(&too_long_after_append, EXPORT_EXTENSIONS, ".sup"),
            Err(FsPolicyError::InvalidFileName(_))
        ));
    }

    #[test]
    fn default_export_dir_requires_only_local_process_and_enforces_atomic_overwrite() {
        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let policy = snapshot(true, false, Vec::new());

        let target =
            resolve_export_target(&policy, &data_dir, None, "EP01", EXPORT_EXTENSIONS, ".sup")
                .unwrap();
        let canonical_exports_dir = fs::canonicalize(data_dir.join("exports")).unwrap();
        let exports_dir = expected_export_path(canonical_exports_dir.clone());
        assert_eq!(target.canonical_dir(), exports_dir);
        assert_eq!(target.file_name(), "EP01.sup");
        assert_eq!(target.extension(), ".sup");
        assert_eq!(
            target.target_path(),
            expected_export_path(canonical_exports_dir.join("EP01.sup"))
        );

        write_controlled_export_file(&target, b"SUP-DATA", false, |publish| publish()).unwrap();
        assert_eq!(fs::read(target.target_path()).unwrap(), b"SUP-DATA");
        assert_no_export_temp_leftovers(&exports_dir);

        // overwrite=false 对已存在文件原子拒绝且保留原字节。
        let duplicate =
            write_controlled_export_file(&target, b"NEW-DATA", false, |publish| publish())
                .unwrap_err();
        assert!(matches!(duplicate, FsPolicyError::AlreadyExists));
        assert_eq!(fs::read(target.target_path()).unwrap(), b"SUP-DATA");
        assert_no_export_temp_leftovers(&exports_dir);

        #[cfg(unix)]
        {
            // overwrite=true 原子替换常规文件。
            write_controlled_export_file(&target, b"NEW-DATA", true, |publish| publish()).unwrap();
            assert_eq!(fs::read(target.target_path()).unwrap(), b"NEW-DATA");
            assert_no_export_temp_leftovers(&exports_dir);
        }
        #[cfg(not(unix))]
        {
            let err =
                write_controlled_export_file(&target, b"NEW-DATA", true, |publish| publish())
                    .unwrap_err();
            assert!(matches!(err, FsPolicyError::OverwriteUnsupported));
            assert_eq!(fs::read(target.target_path()).unwrap(), b"SUP-DATA");
            assert_no_export_temp_leftovers(&exports_dir);
        }
    }

    #[test]
    fn default_export_target_requires_local_process_permission() {
        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let no_local_process = snapshot(false, true, vec![data_dir.clone()]);
        assert!(matches!(
            resolve_export_target(
                &no_local_process,
                &data_dir,
                None,
                "EP01",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::PermissionDenied)
        ));
    }

    #[test]
    fn custom_output_dir_requires_both_permissions_and_whitelist_containment() {
        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let nested = allowed.join("nested");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let allowed_policy = file_access_snapshot(&allowed);
        let root_target = resolve_export_target(
            &allowed_policy,
            dir.path(),
            Some(&allowed),
            "root-file",
            EXPORT_EXTENSIONS,
            ".srt",
        )
        .unwrap();
        let canonical_allowed = fs::canonicalize(&allowed).unwrap();
        assert_eq!(
            root_target.canonical_dir(),
            expected_export_path(canonical_allowed.clone())
        );
        assert_eq!(
            root_target.target_path(),
            expected_export_path(canonical_allowed.join("root-file.srt"))
        );
        write_controlled_export_file(&root_target, b"ROOT", false, |publish| publish()).unwrap();
        assert_eq!(fs::read(root_target.target_path()).unwrap(), b"ROOT");

        let nested_target = resolve_export_target(
            &allowed_policy,
            dir.path(),
            Some(&nested),
            "nested.ass",
            EXPORT_EXTENSIONS,
            ".ass",
        )
        .unwrap();
        assert_eq!(
            nested_target.target_path(),
            expected_export_path(fs::canonicalize(&nested).unwrap().join("nested.ass"))
        );
        write_controlled_export_file(&nested_target, b"NESTED", false, |publish| publish())
            .unwrap();
        assert_eq!(fs::read(nested_target.target_path()).unwrap(), b"NESTED");

        // 缺少 file_access 时自定义目录一律拒绝。
        let no_file_access = snapshot(true, false, vec![allowed.clone()]);
        assert!(matches!(
            resolve_export_target(
                &no_file_access,
                dir.path(),
                Some(&allowed),
                "x",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::PermissionDenied)
        ));

        // 缺少 local_process 时同样拒绝。
        let no_local_process = snapshot(false, true, vec![allowed.clone()]);
        assert!(matches!(
            resolve_export_target(
                &no_local_process,
                dir.path(),
                Some(&allowed),
                "x",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::PermissionDenied)
        ));

        // 白名单为空或目录在允许根之外都拒绝。
        let empty_whitelist = snapshot(true, true, Vec::new());
        assert!(matches!(
            resolve_export_target(
                &empty_whitelist,
                dir.path(),
                Some(&allowed),
                "x",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::OutsideAllowedDirectories(_))
        ));
        assert!(matches!(
            resolve_export_target(
                &allowed_policy,
                dir.path(),
                Some(&outside),
                "x",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::OutsideAllowedDirectories(_))
        ));

        // 含 .. 的目录、缺失目录与普通文件目录均拒绝。
        let traversal_dir = allowed.join("nested").join("..");
        assert!(matches!(
            resolve_export_target(
                &allowed_policy,
                dir.path(),
                Some(&traversal_dir),
                "x",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::InvalidPath(_))
        ));
        assert!(matches!(
            resolve_export_target(
                &allowed_policy,
                dir.path(),
                Some(&allowed.join("missing")),
                "x",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::NotFound(_))
        ));
        let file_as_dir = allowed.join("not-a-dir");
        fs::write(&file_as_dir, b"x").unwrap();
        assert!(matches!(
            resolve_export_target(
                &allowed_policy,
                dir.path(),
                Some(&file_as_dir),
                "x",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::InvalidPath(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn custom_export_dir_and_default_exports_dir_reject_symlinks() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&allowed).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let allowed_policy = file_access_snapshot(&allowed);

        let link_dir = allowed.join("link-dir");
        symlink(&outside, &link_dir).unwrap();
        assert!(matches!(
            resolve_export_target(
                &allowed_policy,
                dir.path(),
                Some(&link_dir),
                "x",
                EXPORT_EXTENSIONS,
                ".srt"
            ),
            Err(FsPolicyError::SymlinkNotAllowed(_))
        ));

        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let exports_link = data_dir.join("exports");
        symlink(&outside, &exports_link).unwrap();
        let default_policy = snapshot(true, false, Vec::new());
        assert!(matches!(
            resolve_export_target(
                &default_policy,
                &data_dir,
                None,
                "EP01",
                EXPORT_EXTENSIONS,
                ".sup"
            ),
            Err(FsPolicyError::SymlinkNotAllowed(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn overwrite_refuses_target_symlink_and_preserves_link_and_target_bytes() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        fs::create_dir_all(&allowed).unwrap();
        let outside = dir.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        let policy = file_access_snapshot(&allowed);

        let outside_file = outside.join("victim.sup");
        fs::write(&outside_file, b"ORIGINAL-OUTSIDE").unwrap();
        let link_target = allowed.join("link.sup");
        symlink(&outside_file, &link_target).unwrap();

        let target = resolve_export_target(
            &policy,
            dir.path(),
            Some(&allowed),
            "link.sup",
            EXPORT_EXTENSIONS,
            ".sup",
        )
        .unwrap();
        let err = write_controlled_export_file(&target, b"REPLACED", true, |publish| publish())
            .unwrap_err();
        assert!(matches!(err, FsPolicyError::SymlinkNotAllowed(_)));
        assert!(fs::symlink_metadata(&link_target)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read(&outside_file).unwrap(), b"ORIGINAL-OUTSIDE");
        assert_no_export_temp_leftovers(&allowed);

        let err = write_controlled_export_file(&target, b"REPLACED", false, |publish| publish())
            .unwrap_err();
        assert!(matches!(err, FsPolicyError::AlreadyExists));
        assert_eq!(fs::read(&outside_file).unwrap(), b"ORIGINAL-OUTSIDE");
        assert_no_export_temp_leftovers(&allowed);
    }

    #[test]
    fn write_stages_before_commit_hook_and_cleans_up_after_hook_returns() {
        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let policy = snapshot(true, false, Vec::new());
        let target = resolve_export_target(
            &policy,
            &data_dir,
            None,
            "hook-test",
            EXPORT_EXTENSIONS,
            ".srt",
        )
        .unwrap();
        let exports_dir = target.canonical_dir().to_path_buf();
        let target_path = target.target_path().to_path_buf();

        let hook_entered = Cell::new(false);
        write_controlled_export_file(&target, b"STAGED", false, |publish| {
            hook_entered.set(true);
            let entries: Vec<String> = fs::read_dir(&exports_dir)
                .unwrap()
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect();
            assert!(
                entries.iter().any(|name| name.starts_with(".export-")),
                "提交钩子执行前应已暂存临时文件：{entries:?}"
            );
            assert!(!target_path.exists(), "提交钩子内发布前目标不应存在");
            publish()
        })
        .unwrap();
        assert!(hook_entered.get());
        assert_eq!(fs::read(&target_path).unwrap(), b"STAGED");
        assert_no_export_temp_leftovers(&exports_dir);

        // 钩子拒绝提交时不得发布目标，且必须清理暂存临时文件。
        let rejected_target = resolve_export_target(
            &policy,
            &data_dir,
            None,
            "rejected",
            EXPORT_EXTENSIONS,
            ".srt",
        )
        .unwrap();
        let err =
            write_controlled_export_file(&rejected_target, b"NEVER-PUBLISHED", false, |_publish| {
                Err(FsPolicyError::CommitRejected("测试拒绝提交".to_string()))
            })
            .unwrap_err();
        assert!(matches!(err, FsPolicyError::CommitRejected(_)));
        assert!(!rejected_target.target_path().exists());
        assert_no_export_temp_leftovers(&exports_dir);
    }

    #[cfg(unix)]
    #[test]
    fn read_rejects_parent_dir_swap_after_validation() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let nested = allowed.join("a");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let target = nested.join("file.srt");
        fs::write(&target, "INSIDE-CONTENT").unwrap();
        fs::write(outside.join("file.srt"), "OUTSIDE-SECRET").unwrap();
        let policy = file_access_snapshot(&allowed);

        assert_eq!(
            read_whitelisted_subtitle_text(&policy, &target)
                .unwrap()
                .content,
            "INSIDE-CONTENT"
        );

        let hook_ran = std::rc::Rc::new(Cell::new(false));
        let hook_ran_for_closure = hook_ran.clone();
        let allowed_for_hook = allowed.clone();
        let outside_for_hook = outside.clone();
        let _hook = install_read_pre_open_test_hook(move || {
            hook_ran_for_closure.set(true);
            let nested_path = allowed_for_hook.join("a");
            let moved = allowed_for_hook.join("a-real");
            fs::rename(&nested_path, &moved).unwrap();
            symlink(&outside_for_hook, &nested_path).unwrap();
        });

        let result = read_whitelisted_subtitle_text(&policy, &target);
        assert!(hook_ran.get());
        match result {
            Ok(file) => panic!(
                "父目录被替换为外部符号链接后不得读取成功，实际读到：{}",
                file.content
            ),
            Err(err) => assert!(
                matches!(&err, FsPolicyError::SymlinkNotAllowed(_)),
                "应拒绝符号链接父目录，实际：{err}"
            ),
        }
    }

    #[cfg(unix)]
    #[test]
    fn read_rejects_whitelisted_root_swap_after_validation() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&allowed).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let target = allowed.join("file.srt");
        fs::write(&target, "INSIDE-CONTENT").unwrap();
        fs::write(outside.join("file.srt"), "OUTSIDE-SECRET").unwrap();
        let policy = file_access_snapshot(&allowed);

        assert_eq!(
            read_whitelisted_subtitle_text(&policy, &target)
                .unwrap()
                .content,
            "INSIDE-CONTENT"
        );

        let hook_ran = std::rc::Rc::new(Cell::new(false));
        let hook_ran_for_closure = hook_ran.clone();
        let allowed_for_hook = allowed.clone();
        let outside_for_hook = outside.clone();
        let _hook = install_read_pre_open_test_hook(move || {
            hook_ran_for_closure.set(true);
            let moved = allowed_for_hook.with_file_name("allowed-real");
            fs::rename(&allowed_for_hook, &moved).unwrap();
            symlink(&outside_for_hook, &allowed_for_hook).unwrap();
        });

        let result = read_whitelisted_subtitle_text(&policy, &target);
        assert!(hook_ran.get());
        match result {
            Ok(file) => panic!(
                "白名单根被替换为外部符号链接后不得读取成功，实际读到：{}",
                file.content
            ),
            Err(err) => assert!(
                matches!(&err, FsPolicyError::SymlinkNotAllowed(_)),
                "应拒绝被替换的白名单根，实际：{err}"
            ),
        }
    }

    #[cfg(unix)]
    #[test]
    fn write_pins_exports_dir_fd_when_path_swapped_after_staging() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let policy = snapshot(true, false, Vec::new());
        let target =
            resolve_export_target(&policy, &data_dir, None, "EP01", EXPORT_EXTENSIONS, ".sup")
                .unwrap();
        let exports_path = target.canonical_dir().to_path_buf();
        let exports_real = exports_path.with_file_name("exports-real");

        let hook_ran = std::rc::Rc::new(Cell::new(false));
        let hook_ran_for_closure = hook_ran.clone();
        let exports_for_hook = exports_path.clone();
        let exports_real_for_hook = exports_real.clone();
        let outside_for_hook = outside.clone();
        let _hook = install_export_post_stage_test_hook(move || {
            hook_ran_for_closure.set(true);
            fs::rename(&exports_for_hook, &exports_real_for_hook).unwrap();
            symlink(&outside_for_hook, &exports_for_hook).unwrap();
        });

        write_controlled_export_file(&target, b"SUP-DATA", false, |publish| publish()).unwrap();
        assert!(hook_ran.get());
        assert!(
            !outside.join("EP01.sup").exists(),
            "发布不得跟随被替换到外部的 exports 符号链接"
        );
        assert!(
            !target.target_path().exists(),
            "新符号链接路径下不应出现导出文件"
        );
        assert_eq!(
            fs::read(exports_path.with_file_name("exports-real").join("EP01.sup")).unwrap(),
            b"SUP-DATA"
        );
        assert_no_export_temp_leftovers(&fs::canonicalize(exports_real).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn write_overwrite_pins_exports_dir_fd_when_path_swapped_after_staging() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let outside = dir.path().join("outside");
        fs::create_dir_all(data_dir.join("exports")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(
            data_dir.join("exports").join("existing.srt"),
            b"ORIGINAL-INSIDE",
        )
        .unwrap();
        fs::write(outside.join("existing.srt"), b"ORIGINAL-OUTSIDE").unwrap();
        let policy = snapshot(true, false, Vec::new());
        let target = resolve_export_target(
            &policy,
            &data_dir,
            None,
            "existing.srt",
            EXPORT_EXTENSIONS,
            ".srt",
        )
        .unwrap();
        let exports_path = target.canonical_dir().to_path_buf();
        let exports_real = exports_path.with_file_name("exports-real");

        let hook_ran = std::rc::Rc::new(Cell::new(false));
        let hook_ran_for_closure = hook_ran.clone();
        let exports_for_hook = exports_path.clone();
        let exports_real_for_hook = exports_real.clone();
        let outside_for_hook = outside.clone();
        let _hook = install_export_post_stage_test_hook(move || {
            hook_ran_for_closure.set(true);
            fs::rename(&exports_for_hook, &exports_real_for_hook).unwrap();
            symlink(&outside_for_hook, &exports_for_hook).unwrap();
        });

        write_controlled_export_file(&target, b"REPLACED", true, |publish| publish()).unwrap();
        assert!(hook_ran.get());
        assert_eq!(
            fs::read(outside.join("existing.srt")).unwrap(),
            b"ORIGINAL-OUTSIDE"
        );
        let mut outside_entries: Vec<String> = fs::read_dir(&outside)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        outside_entries.sort();
        assert_eq!(outside_entries, vec!["existing.srt".to_string()]);
        assert_eq!(
            fs::read(
                exports_path
                    .with_file_name("exports-real")
                    .join("existing.srt")
            )
            .unwrap(),
            b"REPLACED"
        );
        assert_no_export_temp_leftovers(&fs::canonicalize(exports_real).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn write_custom_output_dir_pins_whitelisted_root_when_swapped_after_staging() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let output_dir = allowed.join("out");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&output_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let policy = file_access_snapshot(&allowed);
        let target = resolve_export_target(
            &policy,
            dir.path(),
            Some(&output_dir),
            "custom.sup",
            EXPORT_EXTENSIONS,
            ".sup",
        )
        .unwrap();
        let output_path = target.canonical_dir().to_path_buf();
        let output_real = output_path.with_file_name("out-real");

        let hook_ran = std::rc::Rc::new(Cell::new(false));
        let hook_ran_for_closure = hook_ran.clone();
        let output_for_hook = output_path.clone();
        let output_real_for_hook = output_real.clone();
        let outside_for_hook = outside.clone();
        let _hook = install_export_post_stage_test_hook(move || {
            hook_ran_for_closure.set(true);
            fs::rename(&output_for_hook, &output_real_for_hook).unwrap();
            symlink(&outside_for_hook, &output_for_hook).unwrap();
        });

        write_controlled_export_file(&target, b"CUSTOM", false, |publish| publish()).unwrap();
        assert!(hook_ran.get());
        assert!(!outside.join("custom.sup").exists());
        assert_eq!(
            fs::read(output_path.with_file_name("out-real").join("custom.sup")).unwrap(),
            b"CUSTOM"
        );
        assert_no_export_temp_leftovers(&fs::canonicalize(output_real).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn read_rejects_dir_swap_between_prefix_inspection_and_root_resolution() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let parent = dir.path().join("parent");
        let allowed = parent.join("allowed");
        let sub = allowed.join("sub");
        let outside = dir.path().join("outside");
        let outside_sub = outside.join("allowed").join("sub");
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&outside_sub).unwrap();

        let target = sub.join("file.srt");
        fs::write(&target, "INSIDE-CONTENT").unwrap();
        fs::write(outside_sub.join("file.srt"), "OUTSIDE-SECRET").unwrap();
        fs::write(outside.join("file.srt"), "OUTSIDE-SECRET").unwrap();

        let policy = file_access_snapshot(&allowed);
        assert_eq!(
            read_whitelisted_subtitle_text(&policy, &target)
                .unwrap()
                .content,
            "INSIDE-CONTENT"
        );

        let hook_ran = std::rc::Rc::new(Cell::new(false));
        let hook_ran_for_closure = hook_ran.clone();
        let parent_for_hook = parent.clone();
        let parent_real = dir.path().join("parent-real");
        let outside_for_hook = outside.clone();
        let _hook = install_read_pre_anchor_test_hook(move || {
            hook_ran_for_closure.set(true);
            fs::rename(&parent_for_hook, &parent_real).unwrap();
            symlink(&outside_for_hook, &parent_for_hook).unwrap();
        });

        let result = read_whitelisted_subtitle_text(&policy, &target);
        assert!(hook_ran.get());
        match result {
            Ok(file) => panic!(
                "前缀检查与根目录解析之间发生目录替换时不得读取外部文件，实际读到：{}",
                file.content
            ),
            Err(err) => assert!(
                matches!(&err, FsPolicyError::SymlinkNotAllowed(_)),
                "应拒绝置换后的符号链接祖先目录，实际：{err}"
            ),
        }

        // 未被置换的合法字幕仍应正常读取。
        let clean_allowed = dir.path().join("clean-allowed");
        fs::create_dir_all(&clean_allowed).unwrap();
        let clean_file = clean_allowed.join("ok.srt");
        fs::write(&clean_file, "VALID-CONTENT").unwrap();
        let clean_policy = file_access_snapshot(&clean_allowed);
        assert_eq!(
            read_whitelisted_subtitle_text(&clean_policy, &clean_file)
                .unwrap()
                .content,
            "VALID-CONTENT"
        );
    }

    #[cfg(unix)]
    #[test]
    fn read_rejects_plain_directory_replacement_by_device_inode_mismatch() {
        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let sub = allowed.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let target = sub.join("file.srt");
        fs::write(&target, "INSIDE-CONTENT").unwrap();
        let policy = file_access_snapshot(&allowed);

        assert_eq!(
            read_whitelisted_subtitle_text(&policy, &target)
                .unwrap()
                .content,
            "INSIDE-CONTENT"
        );

        // 1. 白名单根目录本身被替换为新的普通目录（非符号链接）-> Unix 通过 (st_dev, st_ino) 检测并拒绝。
        let root_hook_ran = std::rc::Rc::new(Cell::new(false));
        let root_hook_flag = root_hook_ran.clone();
        let allowed_for_hook = allowed.clone();
        let allowed_moved = dir.path().join("allowed-moved");
        let _root_hook = install_read_pre_open_test_hook(move || {
            root_hook_flag.set(true);
            fs::rename(&allowed_for_hook, &allowed_moved).unwrap();
            let replaced_sub = allowed_for_hook.join("sub");
            fs::create_dir_all(&replaced_sub).unwrap();
            fs::write(replaced_sub.join("file.srt"), "HIJACKED-PLAIN-ROOT").unwrap();
        });
        let root_err = read_whitelisted_subtitle_text(&policy, &target).unwrap_err();
        assert!(root_hook_ran.get());
        assert!(
            matches!(&root_err, FsPolicyError::InvalidPath(_)),
            "白名单根被替换为新普通目录后应因设备/inode 不匹配被拒绝，实际：{root_err}"
        );

        // 2. 中间子目录被替换为新的普通目录（非符号链接）-> 同样因 (st_dev, st_ino) 不匹配被拒绝。
        let allowed2 = dir.path().join("allowed2");
        let sub2 = allowed2.join("sub");
        let external_plain = dir.path().join("external-plain");
        fs::create_dir_all(&sub2).unwrap();
        fs::create_dir_all(&external_plain).unwrap();
        let target2 = sub2.join("file.srt");
        fs::write(&target2, "INSIDE-CONTENT-2").unwrap();
        fs::write(external_plain.join("file.srt"), "HIJACKED-PLAIN-SUB").unwrap();
        let policy2 = file_access_snapshot(&allowed2);

        let sub_hook_ran = std::rc::Rc::new(Cell::new(false));
        let sub_hook_flag = sub_hook_ran.clone();
        let sub2_for_hook = sub2.clone();
        let sub2_moved = allowed2.join("sub-moved");
        let external_plain_for_hook = external_plain.clone();
        let _sub_hook = install_read_pre_open_test_hook(move || {
            sub_hook_flag.set(true);
            fs::rename(&sub2_for_hook, &sub2_moved).unwrap();
            fs::rename(&external_plain_for_hook, &sub2_for_hook).unwrap();
        });
        let sub_err = read_whitelisted_subtitle_text(&policy2, &target2).unwrap_err();
        assert!(sub_hook_ran.get());
        assert!(
            matches!(&sub_err, FsPolicyError::InvalidPath(_)),
            "中间普通目录被替换后应因设备/inode 不匹配被拒绝，实际：{sub_err}"
        );

        // 未发生目录替换的正常字幕仍可成功读取。
        let clean = dir.path().join("clean");
        fs::create_dir_all(&clean).unwrap();
        let clean_file = clean.join("ok.srt");
        fs::write(&clean_file, "CLEAN-OK").unwrap();
        let clean_policy = file_access_snapshot(&clean);
        assert_eq!(
            read_whitelisted_subtitle_text(&clean_policy, &clean_file)
                .unwrap()
                .content,
            "CLEAN-OK"
        );
    }

    #[cfg(unix)]
    #[test]
    fn export_rejects_ancestor_swap_before_first_time_exports_creation() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let parent = dir.path().join("parent");
        let data_dir = parent.join("data");
        let outside = dir.path().join("outside");
        let outside_data = outside.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&outside_data).unwrap();
        let policy = snapshot(true, false, Vec::new());

        // 1. 首次创建 exports 前（已固定 <data_dir> 句柄、即将 mkdirat 时）祖先被替换为指向外部的符号链接。
        let hook_ran = std::rc::Rc::new(Cell::new(false));
        let hook_flag = hook_ran.clone();
        let parent_for_hook = parent.clone();
        let parent_real = dir.path().join("parent-real");
        let outside_for_hook = outside.clone();
        let _hook = install_export_pre_mkdir_test_hook(move || {
            hook_flag.set(true);
            fs::rename(&parent_for_hook, &parent_real).unwrap();
            symlink(&outside_for_hook, &parent_for_hook).unwrap();
        });

        let err =
            resolve_export_target(&policy, &data_dir, None, "EP01", EXPORT_EXTENSIONS, ".sup")
                .unwrap_err();
        assert!(hook_ran.get());
        assert!(
            matches!(&err, FsPolicyError::SymlinkNotAllowed(_)),
            "首次创建 exports 前祖先目录被替换应拒绝，实际：{err}"
        );
        assert!(
            !outside_data.join("exports").exists(),
            "外部目录绝不能出现 exports 目录"
        );
        assert!(
            fs::read_dir(&outside_data).unwrap().next().is_none(),
            "外部目录绝不能残留任何临时文件或最终文件"
        );

        // 2. 正常情况下首次导出仍应成功创建 exports 并写入最终文件。
        let normal_data = dir.path().join("normal-data");
        fs::create_dir_all(&normal_data).unwrap();
        let target = resolve_export_target(
            &policy,
            &normal_data,
            None,
            "EP01",
            EXPORT_EXTENSIONS,
            ".sup",
        )
        .unwrap();
        write_controlled_export_file(&target, b"NORMAL-SUP", false, |publish| publish()).unwrap();
        assert_eq!(
            fs::read(normal_data.join("exports").join("EP01.sup")).unwrap(),
            b"NORMAL-SUP"
        );
        assert_no_export_temp_leftovers(&normal_data.join("exports"));
    }

    #[test]
    fn windows_simplify_verbatim_path_safe_and_unsafe_cases() {
        assert_eq!(
            simplify_windows_verbatim_path(r"\\?\F:\临时目录\字幕"),
            r"F:\临时目录\字幕"
        );
        assert_eq!(simplify_windows_verbatim_path(r"\\?\f:\a"), r"F:\a");
        assert_eq!(
            simplify_windows_verbatim_path(r"\\?\UNC\srv\sh\a"),
            r"\\srv\sh\a"
        );
        assert_eq!(simplify_windows_verbatim_path(r"\\?\UNC\srv\sh"), r"\\srv\sh");
        assert_eq!(simplify_windows_verbatim_path(r"\\?\F:\"), r"F:\");
        assert_eq!(
            simplify_windows_verbatim_path(r"\\?\F:\.hidden"),
            r"F:\.hidden"
        );
        for reserved in [
            r"\\?\F:\COM¹.srt",
            r"\\?\F:\COM².srt",
            r"\\?\F:\COM³.srt",
            r"\\?\F:\LPT¹.srt",
            r"\\?\F:\LPT².srt",
            r"\\?\F:\LPT³.srt",
            r"\\?\F:\COM0.srt",
            r"\\?\F:\LPT0.srt",
        ] {
            assert_eq!(simplify_windows_verbatim_path(reserved), reserved);
        }

        for unchanged in [
            r"F:\a",
            r"f:/a",
            r"\\server\share\a",
            r"\\?\F:\字幕/sub\a.srt",
            r"\\?\F:\字幕\.\a.srt",
            r"\\?\F:\字幕\\a.srt",
            r"\\?\F:\字幕\a\\b.srt",
            r"\\?\F:\字幕\a/",
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\foo",
            r"\\?\GLOBALROOT\Device\None",
            r"\\?\F:relative",
            r"\\?\UNC\srv",
            r"\\?\",
            r"\\?\F:\CON\a",
            r"\\?\F:\NUL.txt\a",
            r"\\?\F:\con.srt",
            r"\\?\F:\COM1\a",
            r"\\?\F:\LPT9.log\a",
            r"\\?\F:\dir.\a",
            r"\\?\F:\dir \a",
            r"\\?\F:\.\a",
            r"\\?\F:\..\a",
            r"\\?\F:\a:b",
            r"\\?\F:\a?b",
        ] {
            assert_eq!(
                simplify_windows_verbatim_path(unchanged),
                unchanged,
                "应保持原样：{unchanged}"
            );
        }

        let long_candidate = format!(r"F:\{}", "a".repeat(300));
        let long_verbatim = format!(r"\\?\{long_candidate}");
        assert_eq!(
            simplify_windows_verbatim_path(&long_verbatim),
            long_verbatim
        );

        let make = |total_utf16: usize| -> (String, String) {
            let rest = "a".repeat(total_utf16 - 3);
            let candidate = format!(r"F:\{rest}");
            let verbatim = format!(r"\\?\{candidate}");
            (verbatim, candidate)
        };
        let (verbatim_247, candidate_247) = make(247);
        assert_eq!(
            simplify_windows_verbatim_path(&verbatim_247),
            candidate_247
        );
        let (verbatim_248, _) = make(248);
        assert_eq!(simplify_windows_verbatim_path(&verbatim_248), verbatim_248);

        let short_dir = format!(r"F:\{}", "a".repeat(230));
        assert!(short_dir.encode_utf16().count() < 248);
        let short_verbatim = format!(r"\\?\{short_dir}");
        assert_eq!(
            simplify_windows_verbatim_path(&short_verbatim),
            short_dir
        );
        let joined_target = format!(
            r"{short_dir}\long_subtitle_export_target_name.srt"
        );
        assert!(joined_target.encode_utf16().count() >= 248);
        let joined_verbatim = format!(r"\\?\{joined_target}");
        assert_eq!(
            simplify_windows_verbatim_path(&joined_verbatim),
            joined_verbatim
        );
    }

    #[test]
    fn windows_lexical_root_matches_verbatim_normal_case_and_separators() {
        let m = strip_windows_lexical_root_str(
            r"\\?\F:\临时目录\字幕",
            r"F:\临时目录\字幕\a.srt",
        )
        .expect("verbatim root 应匹配普通目标路径");
        assert_eq!(m.root_normal_component_count, 2);
        assert_eq!(m.relative_components, vec!["a.srt"]);
        assert_eq!(m.relative_path(), PathBuf::from("a.srt"));

        let m = strip_windows_lexical_root_str(
            r"F:\临时目录\字幕",
            r"\\?\F:\临时目录\字幕\sub\b.srt",
        )
        .expect("普通 root 应匹配 verbatim 目标路径");
        assert_eq!(m.root_normal_component_count, 2);
        assert_eq!(m.relative_components, vec!["sub", "b.srt"]);

        let m = strip_windows_lexical_root_str(
            r"f:/临时目录/字幕",
            r"\\?\F:\临时目录\字幕\c.srt",
        )
        .expect("盘符大小写与正斜杠应兼容");
        assert_eq!(m.relative_components, vec!["c.srt"]);

        assert!(
            strip_windows_lexical_root_str(r"F:\Äpfel", r"f:\äpfel\d.srt").is_none(),
            "ASCII 折叠不得匹配 Unicode 大小写差异"
        );
        assert!(
            strip_windows_lexical_root_str("F:\\İ", "F:\\i\u{0307}\\x.srt").is_none(),
            "不得因 Unicode 多字符小写展开而误匹配"
        );

        let m = strip_windows_lexical_root_str(r"F:\字幕\", r"F:\字幕\e.srt")
            .expect("普通 Win32 路径尾部斜杠应被忽略");
        assert_eq!(m.relative_components, vec!["e.srt"]);

        let m = strip_windows_lexical_root_str(
            r"\\?\UNC\Server\Share\Dir",
            r"\\server\share\dir\a.srt",
        )
        .expect("UNC verbatim root 应匹配普通 UNC 目标");
        assert_eq!(m.root_normal_component_count, 1);
        assert_eq!(m.relative_components, vec!["a.srt"]);

        let m = strip_windows_lexical_root_str(
            r"\\server\share\Dir",
            r"\\?\UNC\SERVER\SHARE\DIR\b.srt",
        )
        .expect("普通 UNC root 应匹配 verbatim UNC 目标");
        assert_eq!(m.relative_components, vec!["b.srt"]);

        let m = strip_windows_lexical_root_str(
            r"//server/share/dir",
            r"\\server\SHARE\Dir\c.srt",
        )
        .expect("正斜杠 UNC 应兼容");
        assert_eq!(m.relative_components, vec!["c.srt"]);

        // `.` 与 lexical_normalize_path 一致归一化丢弃。
        let m = strip_windows_lexical_root_str(r"F:\.\字幕", r"F:\字幕\a.srt")
            .expect("根目录中的 . 应被归一化");
        assert_eq!(m.relative_components, vec!["a.srt"]);
        let m = strip_windows_lexical_root_str(r"F:\字幕", r"F:\.\字幕\a.srt")
            .expect("目标路径中的 . 应被归一化");
        assert_eq!(m.relative_components, vec!["a.srt"]);
    }

    #[test]
    fn windows_verbatim_rejects_trailing_separator_on_non_root_paths() {
        for (root, target) in [
            (r"\\?\F:\字幕\", r"F:\字幕\sub\a.srt"),
            (r"\\?\UNC\srv\share\字幕\", r"\\srv\share\字幕\sub\a.srt"),
        ] {
            assert!(
                strip_windows_lexical_root_str(root, target).is_none(),
                "verbatim 非根路径尾随分隔符必须拒绝：{root}"
            );
            assert_eq!(simplify_windows_verbatim_path(root), root);
        }

        for (root, target, simplified) in [
            (r"\\?\F:\字幕", r"F:\字幕\sub\a.srt", r"F:\字幕"),
            (
                r"\\?\UNC\srv\share\字幕",
                r"\\srv\share\字幕\sub\a.srt",
                r"\\srv\share\字幕",
            ),
        ] {
            assert!(
                strip_windows_lexical_root_str(root, target).is_some(),
                "无尾随分隔符的 verbatim 路径仍应匹配：{root}"
            );
            assert_eq!(simplify_windows_verbatim_path(root), simplified);
        }
    }

    #[test]
    fn windows_lexical_root_rejects_verbatim_slash_dot_and_consecutive_separators() {
        for target in [
            r"\\?\F:\字幕/sub\a.srt",
            r"\\?\F:\字幕\.\a.srt",
            r"\\?\F:\字幕\\a.srt",
        ] {
            assert!(
                strip_windows_lexical_root_str(r"F:\字幕", target).is_none(),
                "verbatim 目标不得被归一化：{target}"
            );
            assert_eq!(simplify_windows_verbatim_path(target), target);
        }
        for root in [
            r"\\?\F:\字幕/sub",
            r"\\?\F:\字幕\.\sub",
            r"\\?\F:\字幕\\sub",
        ] {
            assert!(
                strip_windows_lexical_root_str(root, r"\\?\F:\字幕\sub\a.srt").is_none(),
                "verbatim 根不得被归一化：{root}"
            );
        }
    }

    #[test]
    fn windows_lexical_root_rejects_root_only_boundaries_and_invalid_prefixes() {
        // 严格分量边界：F:\字幕 不得匹配 F:\字幕2 或 F:\字幕-other。
        for target in [
            r"F:\字幕2\x.srt",
            r"F:\字幕-other\x.srt",
            r"F:\字幕\x.srt", // 深度反向：root 比目标更深
        ] {
            let root = if target == r"F:\字幕\x.srt" {
                r"F:\字幕\sub"
            } else {
                r"F:\字幕"
            };
            assert!(
                strip_windows_lexical_root_str(root, target).is_none(),
                "不应跨分量匹配：root={root}, target={target}"
            );
        }

        // 根目录自身（0 个普通分量）禁止作为白名单根。
        assert!(strip_windows_lexical_root_str(r"F:\", r"F:\a.srt").is_none());
        assert!(strip_windows_lexical_root_str(r"\\?\F:\", r"F:\a.srt").is_none());
        assert!(strip_windows_lexical_root_str(r"\\server\share\", r"\\server\share\a.srt").is_none());
        assert!(strip_windows_lexical_root_str(r"\\?\UNC\server\share\", r"\\server\share\a.srt").is_none());
        assert!(strip_windows_lexical_root_str(r"\\server\share", r"\\server\share\a.srt").is_none());
        assert!(strip_windows_lexical_root_str(r"\\?\UNC\server\share", r"\\server\share\a.srt").is_none());

        // 无效前缀、相对盘符、设备命名空间、非盘符/UNC verbatim 与 `..` 均拒绝。
        for bad in [
            r"F:foo",
            r"F:",
            r"\\.\C:\foo",
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\foo",
            r"relative\path",
            r"\rooted-only\path",
            r"\\server",
            r"\\?\UNC\server",
            r"F:\a\..\b",
            r"F:\a\.\..\b",
            "",
        ] {
            assert!(
                strip_windows_lexical_root_str(bad, r"F:\a\b.srt").is_none(),
                "root 应被拒绝：{bad:?}"
            );
            assert!(
                strip_windows_lexical_root_str(r"F:\a", bad).is_none(),
                "target 应被拒绝：{bad:?}"
            );
        }
    }

    #[test]
    fn windows_lexical_root_longest_specificity_wins_over_raw_prefix_len() {
        let target = r"F:\a\b\x.srt";
        let verbatim_root = r"\\?\F:\a";
        let deeper_root = r"F:\a\b";
        assert!(
            verbatim_root.len() > deeper_root.len(),
            "原始字节长度会误判 verbatim 根更长"
        );
        let verbatim_match = strip_windows_lexical_root_str(verbatim_root, target).unwrap();
        let deeper_match = strip_windows_lexical_root_str(deeper_root, target).unwrap();
        assert_eq!(verbatim_match.root_normal_component_count, 1);
        assert_eq!(deeper_match.root_normal_component_count, 2);
        assert!(deeper_match.specificity() > verbatim_match.specificity());

        let target = r"F:\字幕\sub\x.srt";
        let best = [r"\\?\F:\字幕", r"F:\字幕\sub"]
            .into_iter()
            .filter_map(|root| strip_windows_lexical_root_str(root, target))
            .max_by_key(|matched| matched.specificity())
            .expect("应匹配至少一个根");
        assert_eq!(best.root_normal_component_count, 2);
        assert_eq!(best.relative_components, vec!["x.srt"]);
    }

    #[cfg(windows)]
    #[test]
    fn windows_lexical_normalize_rejects_trailing_separator_on_non_root_verbatim_paths() {
        for raw in [r"\\?\F:\字幕\", r"\\?\UNC\srv\share\字幕\"] {
            assert!(
                lexical_normalize_path(Path::new(raw)).is_err(),
                "lexical_normalize_path 必须拒绝非根 verbatim 尾随分隔符：{raw}"
            );
        }
        assert!(lexical_normalize_path(Path::new(r"F:\字幕\")).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_lexical_root_fails_closed_on_unpaired_surrogate() {
        use std::ffi::OsString;
        use std::os::windows::ffi::OsStringExt;

        let mut wide: Vec<u16> = r"F:\字幕\".encode_utf16().collect();
        wide.push(0xD800);
        let unpaired_target = PathBuf::from(OsString::from_wide(&wide));
        let replacement_root = PathBuf::from("F:\\字幕\\\u{FFFD}");
        let normal_root = PathBuf::from(r"F:\字幕");
        let replacement_target = PathBuf::from("F:\\字幕\\\u{FFFD}\\a.srt");

        assert!(strip_lexical_root(&normal_root, &unpaired_target).is_none());
        assert!(strip_lexical_root(&replacement_root, &unpaired_target).is_none());
        assert!(strip_lexical_root(&unpaired_target, &replacement_target).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn windows_accepts_normal_and_verbatim_paths_and_rejects_outside_paths() {
        use crate::mcp::manager::validate_and_normalize_allowed_directories;

        let dir = tempdir().unwrap();
        let allowed = dir.path().join("字幕");
        let sub = allowed.join("sub");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let file = sub.join("a.srt");
        let content = "1\n00:00:00,000 --> 00:00:01,000\nhello\n";
        fs::write(&file, content).unwrap();
        let outside_file = outside.join("evil.srt");
        fs::write(&outside_file, "evil").unwrap();

        let normal_str = allowed.to_string_lossy().into_owned();
        let verbatim_str = format!(r"\\?\{normal_str}");
        let canonical_allowed = fs::canonicalize(&allowed).unwrap();
        let expected_root = {
            let canonical_str = canonical_allowed.to_string_lossy();
            simplify_windows_verbatim_path(canonical_str.as_ref())
        };

        let normalized_verbatim =
            validate_and_normalize_allowed_directories(&[verbatim_str.clone()]).unwrap();
        let normalized_normal =
            validate_and_normalize_allowed_directories(&[normal_str.clone()]).unwrap();
        assert_eq!(normalized_verbatim, normalized_normal);
        assert_eq!(normalized_verbatim, vec![expected_root.clone()]);

        let normal_policy = snapshot(true, true, vec![PathBuf::from(&normalized_verbatim[0])]);
        let legacy_verbatim_policy = snapshot(true, true, vec![PathBuf::from(&verbatim_str)]);
        let file_normal = file.to_string_lossy().into_owned();
        let file_verbatim = format!(r"\\?\{file_normal}");
        for policy in [&normal_policy, &legacy_verbatim_policy] {
            for path in [&file_normal, &file_verbatim] {
                let read = read_whitelisted_subtitle_text(policy, Path::new(path)).unwrap();
                assert_eq!(read.content, content);
                validate_whitelisted_read_path(policy, Path::new(path), SUBTITLE_READ_EXTENSIONS)
                    .unwrap();
            }
        }

        let outside_normal = outside_file.to_string_lossy().into_owned();
        let outside_verbatim = format!(r"\\?\{outside_normal}");
        for path in [&outside_normal, &outside_verbatim] {
            assert!(matches!(
                read_whitelisted_subtitle_text(&normal_policy, Path::new(path)),
                Err(FsPolicyError::OutsideAllowedDirectories(_))
            ));
        }

        let target_normal = resolve_export_target(
            &normal_policy,
            dir.path(),
            Some(Path::new(&normal_str)),
            "out",
            EXPORT_EXTENSIONS,
            ".srt",
        )
        .unwrap();
        let target_verbatim = resolve_export_target(
            &normal_policy,
            dir.path(),
            Some(Path::new(&verbatim_str)),
            "out2",
            EXPORT_EXTENSIONS,
            ".srt",
        )
        .unwrap();
        let expected_target_normal = expected_export_path(canonical_allowed.join("out.srt"));
        let expected_target_verbatim = expected_export_path(canonical_allowed.join("out2.srt"));
        assert_eq!(target_normal.canonical_dir(), Path::new(&expected_root));
        assert_eq!(target_verbatim.canonical_dir(), Path::new(&expected_root));
        assert_eq!(target_normal.target_path(), expected_target_normal);
        assert_eq!(target_verbatim.target_path(), expected_target_verbatim);
        write_controlled_export_file(&target_normal, b"DATA", false, |publish| publish()).unwrap();
        write_controlled_export_file(&target_verbatim, b"DATA2", false, |publish| publish())
            .unwrap();
        assert_eq!(fs::read(target_normal.target_path()).unwrap(), b"DATA");
        assert_eq!(fs::read(target_verbatim.target_path()).unwrap(), b"DATA2");
    }

    #[test]
    fn windows_simplify_verbatim_path_dir_and_joined_file_utf16_boundary() {
        let dir_240 = format!(r"F:\{}", "a".repeat(240 - 3));
        assert_eq!(dir_240.encode_utf16().count(), 240);
        let dir_240_verbatim = format!(r"\\?\{dir_240}");
        let file_248 = format!(r"{dir_240}\out.srt");
        assert_eq!(file_248.encode_utf16().count(), 248);
        let file_248_verbatim = format!(r"\\?\{file_248}");

        let simplified_dir_240 = simplify_windows_verbatim_path(&dir_240_verbatim);
        assert_eq!(simplified_dir_240, dir_240);
        assert!(!simplified_dir_240.starts_with(r"\\?\"));

        let simplified_file_248 = simplify_windows_verbatim_path(&file_248_verbatim);
        assert_eq!(simplified_file_248, file_248_verbatim);
        assert!(simplified_file_248.starts_with(r"\\?\"));

        let dir_239 = format!(r"F:\{}", "a".repeat(239 - 3));
        assert_eq!(dir_239.encode_utf16().count(), 239);
        let dir_239_verbatim = format!(r"\\?\{dir_239}");
        let file_247 = format!(r"{dir_239}\out.srt");
        assert_eq!(file_247.encode_utf16().count(), 247);
        let file_247_verbatim = format!(r"\\?\{file_247}");

        let simplified_dir_239 = simplify_windows_verbatim_path(&dir_239_verbatim);
        assert_eq!(simplified_dir_239, dir_239);
        assert!(!simplified_dir_239.starts_with(r"\\?\"));

        let simplified_file_247 = simplify_windows_verbatim_path(&file_247_verbatim);
        assert_eq!(simplified_file_247, file_247);
        assert!(!simplified_file_247.starts_with(r"\\?\"));
    }

    #[test]
    fn windows_relative_rename_name_rejects_separators_colons_and_dot_components() {
        for valid in ["a.srt", "中文.sup", "EP01.final.ass"] {
            assert_eq!(validate_windows_relative_rename_name(valid).unwrap(), valid);
        }
        for bad in [
            "",
            ".",
            "..",
            r"a\b",
            "a/b",
            "a:stream",
            ":ads",
            "C:file.srt",
            "out\0.srt",
        ] {
            assert!(
                validate_windows_relative_rename_name(bad).is_err(),
                "应拒绝非法相对目标名：{bad:?}"
            );
        }
    }

    #[test]
    fn windows_rename_buffer_layout_matches_nt_set_information_file() {
        assert_eq!(
            compute_file_rename_buffer_layout(20, 24, 10).unwrap(),
            (20, 40)
        );
        assert_eq!(
            compute_file_rename_buffer_layout(20, 24, 1).unwrap(),
            (2, 24)
        );
        assert_eq!(
            compute_file_rename_buffer_layout(10, 24, 1).unwrap(),
            (2, 24)
        );
        assert!(
            compute_file_rename_buffer_layout(20, 24, 0).is_err(),
            "UTF-16 长度必须大于 0"
        );
        assert!(
            compute_file_rename_buffer_layout(20, 24, (u32::MAX as usize / 2) + 1).is_err(),
            "UTF-16 长度超过 u32 字节上限应拒绝"
        );
        assert!(
            compute_file_rename_buffer_layout(usize::MAX, 24, 1).is_err(),
            "头部偏移溢出应拒绝"
        );
    }

    #[test]
    fn nt_file_rename_information_layout_matches_wdk_pointer_width() {
        let pointer_width = std::mem::size_of::<usize>();
        let expected_header = match pointer_width {
            8 => (20, 24),
            4 => (12, 16),
            other => panic!("unexpected pointer width: {other}"),
        };
        assert_eq!(
            std::mem::size_of::<NtFileRenameInformation>(),
            expected_header.1
        );
        assert_eq!(std::mem::align_of::<NtFileRenameInformation>(), pointer_width);
        assert_eq!(
            std::mem::offset_of!(NtFileRenameInformation, replace_if_exists),
            0
        );
        assert_eq!(
            std::mem::offset_of!(NtFileRenameInformation, root_directory),
            pointer_width
        );
        assert_eq!(
            std::mem::offset_of!(NtFileRenameInformation, file_name_length),
            pointer_width * 2
        );
        assert_eq!(
            std::mem::offset_of!(NtFileRenameInformation, file_name),
            expected_header.0
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_publish_create_new_succeeds_and_rejects_duplicate() {
        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let policy = snapshot(true, false, Vec::new());
        let target =
            resolve_export_target(&policy, &data_dir, None, "EP01", EXPORT_EXTENSIONS, ".sup")
                .unwrap();
        let exports_dir = target.canonical_dir().to_path_buf();

        write_controlled_export_file(&target, b"WINDOWS-SUP", false, |publish| publish()).unwrap();
        assert_eq!(fs::read(target.target_path()).unwrap(), b"WINDOWS-SUP");
        assert_no_export_temp_leftovers(&exports_dir);

        let duplicate = write_controlled_export_file(
            &target,
            b"WINDOWS-DUPLICATE",
            false,
            |publish| publish(),
        )
        .unwrap_err();
        assert!(matches!(duplicate, FsPolicyError::AlreadyExists));
        assert_eq!(fs::read(target.target_path()).unwrap(), b"WINDOWS-SUP");
        assert_no_export_temp_leftovers(&exports_dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_publish_create_new_stays_bound_to_verified_dir_on_path_swap() {
        let dir = tempdir().unwrap();
        let allowed = dir.path().join("allowed");
        let output_dir = allowed.join("out");
        fs::create_dir_all(&output_dir).unwrap();
        let policy = file_access_snapshot(&allowed);
        let target = resolve_export_target(
            &policy,
            dir.path(),
            Some(&output_dir),
            "EP01",
            EXPORT_EXTENSIONS,
            ".sup",
        )
        .unwrap();
        let original_dir = target.canonical_dir().to_path_buf();
        let moved_dir = original_dir.with_file_name("out-original");
        let moved_for_hook = moved_dir.clone();
        let original_for_hook = original_dir.clone();

        write_controlled_export_file(&target, b"BOUND", false, |publish| {
            fs::rename(&original_for_hook, &moved_for_hook).unwrap();
            fs::create_dir_all(&original_for_hook).unwrap();
            publish()
        })
        .unwrap();

        assert!(
            !original_dir.join("EP01.sup").exists(),
            "被替换的新目录绝不能收到导出文件"
        );
        assert_eq!(
            fs::read(moved_dir.join("EP01.sup")).unwrap(),
            b"BOUND",
            "句柄相对重命名必须落在原已验证目录"
        );
        assert_no_export_temp_leftovers(&moved_dir);
        assert_no_export_temp_leftovers(&original_dir);
    }

    fn assert_no_export_temp_leftovers(dir: &Path) {
        let leftovers: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".export-"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留导出临时文件：{leftovers:?}");
    }
}
