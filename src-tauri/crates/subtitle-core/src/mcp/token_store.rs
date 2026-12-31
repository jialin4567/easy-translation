//! MCP 鉴权 Token 独立持久化：系统密码学随机源、原子写入与 Unix `0o600` 权限。
//!
//! Token 不进入普通 `Settings` DTO 广播，也不得写入日志或错误消息。

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Token 持久化文件名（位于应用配置目录下）。
pub const MCP_TOKEN_FILE: &str = "mcp_token";

const TOKEN_MIN_LEN: usize = 32;
const TOKEN_MAX_LEN: usize = 128;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[cfg(windows)]
#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(
        h_algorithm: *mut std::ffi::c_void,
        pb_buffer: *mut u8,
        cb_buffer: u32,
        dw_flags: u32,
    ) -> i32;
}

#[cfg(unix)]
fn os_random_bytes_16() -> Result<[u8; 16], String> {
    let mut file = File::open("/dev/urandom")
        .map_err(|err| format!("打开系统随机源 /dev/urandom 失败：{err}"))?;
    let mut bytes = [0u8; 16];
    file.read_exact(&mut bytes)
        .map_err(|err| format!("读取系统随机源 /dev/urandom 失败：{err}"))?;
    Ok(bytes)
}

#[cfg(windows)]
fn os_random_bytes_16() -> Result<[u8; 16], String> {
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;

    let mut bytes = [0u8; 16];
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(bytes)
    } else {
        Err(format!(
            "调用 BCryptGenRandom 获取系统随机源失败：status=0x{:08x}",
            status as u32
        ))
    }
}

#[cfg(not(any(unix, windows)))]
fn os_random_bytes_16() -> Result<[u8; 16], String> {
    Err("当前平台缺少可用的系统密码学随机源".to_string())
}

fn encode_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;

    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Token 文件在配置目录下的完整路径。
pub fn token_file_path(dir: &Path) -> PathBuf {
    dir.join(MCP_TOKEN_FILE)
}

/// 生成 32 位小写 hex Token（16 字节系统密码学随机数）。
pub fn generate_mcp_token() -> Result<String, String> {
    let bytes = os_random_bytes_16().map_err(|err| format!("生成 MCP Token 失败：{err}"))?;
    Ok(encode_hex(&bytes))
}

/// 校验 Token 格式：32~128 字节且全部为无空白 ASCII 可打印字符。
/// 错误消息不得回显 Token 内容。
pub fn validate_mcp_token(token: &str) -> Result<(), String> {
    if !(TOKEN_MIN_LEN..=TOKEN_MAX_LEN).contains(&token.len()) {
        return Err(format!(
            "MCP Token 长度应在 {TOKEN_MIN_LEN}~{TOKEN_MAX_LEN} 字节"
        ));
    }
    if !token.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err("MCP Token 必须为无空白 ASCII 字符".to_string());
    }
    Ok(())
}

fn validate_token_format(token: &str) -> Result<(), String> {
    validate_mcp_token(token)
}

pub(crate) const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
#[cfg(test)]
const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;

/// 纯分类校验：同时拒绝符号链接、任意重解析点与非普通文件。
pub(crate) fn validate_windows_file_attrs(
    is_symlink: bool,
    is_file: bool,
    file_attributes: u32,
) -> Result<(), String> {
    if is_symlink || (file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err("不允许为符号链接或重解析点".to_string());
    }
    if !is_file {
        return Err("路径不是普通文件".to_string());
    }
    Ok(())
}

pub(crate) fn ensure_regular_file_target_with_label(
    path: &Path,
    meta: &fs::Metadata,
    label: &str,
) -> Result<(), String> {
    let file_attributes = {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            meta.file_attributes()
        }
        #[cfg(not(windows))]
        {
            0
        }
    };
    validate_windows_file_attrs(
        meta.file_type().is_symlink(),
        meta.is_file(),
        file_attributes,
    )
    .map_err(|reason| format!("{label} {reason}：{}", path.display()))
}

fn ensure_regular_file_target(path: &Path, meta: &fs::Metadata) -> Result<(), String> {
    ensure_regular_file_target_with_label(path, meta, "MCP Token")
}

pub(crate) fn open_read_no_follow_if_exists_with_label(
    path: &Path,
    label: &str,
) -> Result<Option<File>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("读取 {label} 元数据失败：{err}")),
    };
    ensure_regular_file_target_with_label(path, &meta, label)?;

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options
        .open(path)
        .map_err(|err| format!("打开 {label} 文件失败：{err}"))?;
    let opened = file
        .metadata()
        .map_err(|err| format!("读取 {label} 文件元数据失败：{err}"))?;
    ensure_regular_file_target_with_label(path, &opened, label)?;
    Ok(Some(file))
}

fn open_read_no_follow(path: &Path) -> Result<File, String> {
    open_read_no_follow_if_exists_with_label(path, "MCP Token")?.ok_or_else(|| {
        format!(
            "读取 MCP Token 元数据失败：文件不存在（{}）",
            path.display()
        )
    })
}

fn create_temp_token_file(dir: &Path) -> Result<(PathBuf, File), String> {
    for attempt in 0..8u32 {
        let random = os_random_bytes_16().map_err(|err| format!("生成临时文件名失败：{err}"))?;
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let suffix = encode_hex(&random[..8]);
        let path = dir.join(format!(
            ".{MCP_TOKEN_FILE}.{}.{seq}.{suffix}.tmp",
            std::process::id()
        ));

        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }

        match options.open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists && attempt < 7 => {
                continue;
            }
            Err(err) => return Err(format!("创建 MCP Token 临时文件失败：{err}")),
        }
    }
    Err("创建 MCP Token 临时文件失败".to_string())
}

fn sync_directory(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let handle = File::open(dir)?;
        handle.sync_all()
    }
    // Windows/NTFS 不允许对目录句柄调用 FlushFileBuffers（Rust `File::sync_all()`），
    // 与参考实现保持一致，非 Unix 平台目录同步为 no-op。
    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}

fn write_temp_token_file(dir: &Path, token: &str) -> Result<(PathBuf, File), String> {
    let (tmp, mut file) = create_temp_token_file(dir)?;
    let write_result = (|| -> Result<(), String> {
        file.write_all(token.as_bytes())
            .map_err(|err| format!("写入 MCP Token 临时文件失败（尚未发布）：{err}"))?;
        file.sync_all()
            .map_err(|err| format!("同步 MCP Token 临时文件失败（尚未发布）：{err}"))?;
        Ok(())
    })();
    if let Err(err) = write_result {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok((tmp, file))
}

/// 读取已有 Token：
/// - 文件不存在返回 `Ok(None)`；
/// - 普通文件收紧为 `0o600`（Unix）、读取并去除末尾 `\r\n`、校验后返回；
/// - 符号链接、非普通文件、不可读或格式非法一律返回 `Err`。
pub fn load_existing_token(dir: &Path) -> Result<Option<String>, String> {
    let path = token_file_path(dir);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("检查 MCP Token 文件失败：{err}")),
    };
    ensure_regular_file_target(&path, &meta)?;

    let mut file = open_read_no_follow(&path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|err| format!("收紧 MCP Token 文件权限失败：{err}"))?;
    }
    let mut raw = String::new();
    file.read_to_string(&mut raw)
        .map_err(|err| format!("读取 MCP Token 文件失败：{err}"))?;
    let token = raw.trim_end_matches(['\r', '\n']);
    if token.is_empty() {
        return Err("MCP Token 文件为空".to_string());
    }
    validate_token_format(token)?;
    Ok(Some(token.to_string()))
}

enum PublishResult {
    Published,
    AlreadyExists,
}

#[cfg(unix)]
fn publish_temp_no_overwrite(tmp: &Path, target: &Path) -> Result<PublishResult, String> {
    let linked = fs::hard_link(tmp, target);
    let _ = fs::remove_file(tmp);
    match linked {
        Ok(()) => Ok(PublishResult::Published),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            Ok(PublishResult::AlreadyExists)
        }
        Err(err) => Err(format!(
            "发布 MCP Token 文件失败（尚未发布目标文件）：{err}"
        )),
    }
}

#[cfg(windows)]
fn publish_temp_no_overwrite(tmp: &Path, target: &Path) -> Result<PublishResult, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    const ERROR_FILE_EXISTS: i32 = 80;
    const ERROR_ALREADY_EXISTS: i32 = 183;

    let tmp_wide: Vec<u16> = tmp.as_os_str().encode_wide().chain(Some(0)).collect();
    let target_wide: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    // flags=0：绝不替换既有目标；已存在时返回 ERROR_ALREADY_EXISTS / ERROR_FILE_EXISTS。
    let moved = unsafe { MoveFileExW(tmp_wide.as_ptr(), target_wide.as_ptr(), 0) };
    if moved != 0 {
        return Ok(PublishResult::Published);
    }
    let err = std::io::Error::last_os_error();
    let _ = fs::remove_file(tmp);
    match err.raw_os_error() {
        Some(ERROR_FILE_EXISTS) | Some(ERROR_ALREADY_EXISTS) => Ok(PublishResult::AlreadyExists),
        _ => Err(format!(
            "发布 MCP Token 文件失败（尚未发布目标文件）：{err}"
        )),
    }
}

#[cfg(not(any(unix, windows)))]
fn publish_temp_no_overwrite(tmp: &Path, target: &Path) -> Result<PublishResult, String> {
    let linked = fs::hard_link(tmp, target);
    let _ = fs::remove_file(tmp);
    match linked {
        Ok(()) => Ok(PublishResult::Published),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            Ok(PublishResult::AlreadyExists)
        }
        Err(err) => Err(format!(
            "发布 MCP Token 文件失败（尚未发布目标文件）：{err}"
        )),
    }
}

fn find_deepest_existing_ancestor(dir: &Path) -> Option<PathBuf> {
    let mut current = dir.parent();
    while let Some(candidate) = current {
        if candidate.as_os_str().is_empty() {
            break;
        }
        if candidate.exists() {
            return Some(candidate.to_path_buf());
        }
        let parent = candidate.parent();
        match parent {
            Some(parent) if parent != candidate && !parent.as_os_str().is_empty() => {
                current = Some(parent);
            }
            _ => break,
        }
    }
    None
}

fn build_chain_from_ancestor(ancestor: &Path, dir: &Path) -> Vec<PathBuf> {
    let mut chain = Vec::new();
    let mut current = dir.to_path_buf();
    loop {
        chain.push(current.clone());
        if current == ancestor {
            break;
        }
        match current.parent() {
            Some(parent) if parent != current && !parent.as_os_str().is_empty() => {
                current = parent.to_path_buf();
            }
            _ => break,
        }
    }
    chain.reverse();
    if chain.first().map(|path| path.as_path()) != Some(ancestor) {
        chain.insert(0, ancestor.to_path_buf());
    }
    chain
}

/// 创建配置目录并建立显式持久性边界：
/// - 显式 `durable_ancestor`：从该祖先逐级同步到 `dir`（含两端）；
/// - 默认模式：若 `dir` 创建前不存在，则从最深已存在祖先同步到 `dir`；
///   若 `dir` 已存在（含重试/并发输家），始终同步 `dir.parent()`（若存在且非空）与 `dir`。
fn sync_dir_chain<F>(
    dir: &Path,
    durable_ancestor: Option<&Path>,
    sync_dir: &mut F,
) -> Result<(), String>
where
    F: FnMut(&Path) -> std::io::Result<()>,
{
    let dir_existed = dir.exists();
    let existing_ancestor = if durable_ancestor.is_none() && !dir_existed {
        find_deepest_existing_ancestor(dir)
    } else {
        None
    };

    fs::create_dir_all(dir)
        .map_err(|err| format!("创建 MCP 配置目录失败（{}）：{err}", dir.display()))?;

    let chain = if let Some(ancestor) = durable_ancestor {
        build_chain_from_ancestor(ancestor, dir)
    } else if !dir_existed {
        match existing_ancestor {
            Some(ancestor) => build_chain_from_ancestor(&ancestor, dir),
            None => vec![dir.to_path_buf()],
        }
    } else {
        let mut chain = Vec::new();
        if let Some(parent) = dir.parent() {
            if !parent.as_os_str().is_empty() && parent != dir {
                chain.push(parent.to_path_buf());
            }
        }
        chain.push(dir.to_path_buf());
        chain
    };

    for path in chain {
        sync_dir(&path)
            .map_err(|err| format!("MCP 配置目录持久性未确认（{}）：{err}", path.display()))?;
    }
    Ok(())
}

fn publish_new_token_with<S, H>(
    dir: &Path,
    token: &str,
    durable_ancestor: Option<&Path>,
    sync_dir: &mut S,
    before_publish: H,
) -> Result<String, String>
where
    S: FnMut(&Path) -> std::io::Result<()>,
    H: FnOnce(&Path, &Path) -> Result<(), String>,
{
    let path = token_file_path(dir);
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            ensure_regular_file_target(&path, &meta)?;
            let existing =
                load_existing_token(dir)?.ok_or_else(|| "读取 MCP Token 失败".to_string())?;
            sync_dir_chain(dir, durable_ancestor, sync_dir)?;
            return Ok(existing);
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("检查 MCP Token 目标失败：{err}")),
    }

    let (tmp, file) = write_temp_token_file(dir, token)?;
    drop(file);
    if let Err(err) = before_publish(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    match publish_temp_no_overwrite(&tmp, &path)? {
        PublishResult::Published => {
            sync_dir_chain(dir, durable_ancestor, sync_dir)?;
            Ok(token.to_string())
        }
        PublishResult::AlreadyExists => {
            // 并发创建或崩溃重试：不覆盖已持久化 Token，重新读取既有结果并确认目录持久性。
            let existing =
                load_existing_token(dir)?.ok_or_else(|| "读取 MCP Token 失败".to_string())?;
            sync_dir_chain(dir, durable_ancestor, sync_dir)?;
            Ok(existing)
        }
    }
}

fn write_token_if_missing_hooked_ancestor<S, H>(
    dir: &Path,
    token: &str,
    mut sync_dir: S,
    durable_ancestor: Option<&Path>,
    before_publish: H,
) -> Result<String, String>
where
    S: FnMut(&Path) -> std::io::Result<()>,
    H: FnOnce(&Path, &Path) -> Result<(), String>,
{
    validate_token_format(token)?;
    sync_dir_chain(dir, durable_ancestor, &mut sync_dir)?;
    publish_new_token_with(dir, token, durable_ancestor, &mut sync_dir, before_publish)
}

#[cfg(test)]
fn write_token_if_missing_hooked<S, H>(
    dir: &Path,
    token: &str,
    sync_dir: S,
    before_publish: H,
) -> Result<String, String>
where
    S: FnMut(&Path) -> std::io::Result<()>,
    H: FnOnce(&Path, &Path) -> Result<(), String>,
{
    write_token_if_missing_hooked_ancestor(dir, token, sync_dir, None, before_publish)
}

fn write_token_if_missing_with_ancestor<S>(
    dir: &Path,
    token: &str,
    sync_dir: S,
    durable_ancestor: Option<&Path>,
) -> Result<String, String>
where
    S: FnMut(&Path) -> std::io::Result<()>,
{
    write_token_if_missing_hooked_ancestor(dir, token, sync_dir, durable_ancestor, |_, _| Ok(()))
}

fn write_token_if_missing_with<S>(dir: &Path, token: &str, sync_dir: S) -> Result<String, String>
where
    S: FnMut(&Path) -> std::io::Result<()>,
{
    write_token_if_missing_with_ancestor(dir, token, sync_dir, None)
}

/// 仅在 Token 文件不存在时原子发布给定 Token。
/// 目标已存在时绝不覆盖：返回已持久化的既有 Token；既有目标损坏或为符号链接时失败关闭。
pub fn write_token_if_missing(dir: &Path, token: &str) -> Result<String, String> {
    write_token_if_missing_with(dir, token, sync_directory)
}

fn load_or_create_token_with_ancestor<F, S>(
    dir: &Path,
    before_publish: F,
    mut sync_dir: S,
    durable_ancestor: Option<&Path>,
) -> Result<String, String>
where
    F: FnOnce(),
    S: FnMut(&Path) -> std::io::Result<()>,
{
    let path = token_file_path(dir);
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            ensure_regular_file_target(&path, &meta)?;
            let existing =
                load_existing_token(dir)?.ok_or_else(|| "读取 MCP Token 失败".to_string())?;
            sync_dir_chain(dir, durable_ancestor, &mut sync_dir)?;
            Ok(existing)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            before_publish();
            let token = generate_mcp_token()?;
            write_token_if_missing_hooked_ancestor(
                dir,
                &token,
                sync_dir,
                durable_ancestor,
                |_, _| Ok(()),
            )
        }
        Err(err) => Err(format!("检查 MCP Token 文件失败：{err}")),
    }
}

fn load_or_create_token_with<F, S>(
    dir: &Path,
    before_publish: F,
    sync_dir: S,
) -> Result<String, String>
where
    F: FnOnce(),
    S: FnMut(&Path) -> std::io::Result<()>,
{
    load_or_create_token_with_ancestor(dir, before_publish, sync_dir, None)
}

/// 读取已有 Token；不存在时生成随机 Token 并原子发布（不覆盖并发写入结果）。
pub fn load_or_create_token(dir: &Path) -> Result<String, String> {
    load_or_create_token_with(dir, || {}, sync_directory)
}

fn write_token_atomic_with_ancestor<S>(
    dir: &Path,
    token: &str,
    mut sync_dir: S,
    durable_ancestor: Option<&Path>,
) -> Result<(), String>
where
    S: FnMut(&Path) -> std::io::Result<()>,
{
    validate_token_format(token)?;
    sync_dir_chain(dir, durable_ancestor, &mut sync_dir)?;

    let path = token_file_path(dir);
    match fs::symlink_metadata(&path) {
        Ok(meta) => ensure_regular_file_target(&path, &meta)?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("检查 MCP Token 目标失败：{err}")),
    }

    let (tmp, file) = write_temp_token_file(dir, token)?;
    drop(file);

    if let Err(err) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("替换 MCP Token 文件失败（尚未替换目标）：{err}"));
    }
    sync_dir(dir).map_err(|err| format!("MCP Token 文件已替换，但目录持久性未确认：{err}"))?;
    Ok(())
}

fn write_token_atomic_with<S>(dir: &Path, token: &str, sync_dir: S) -> Result<(), String>
where
    S: FnMut(&Path) -> std::io::Result<()>,
{
    write_token_atomic_with_ancestor(dir, token, sync_dir, None)
}

/// 显式轮换替换 Token：同目录随机临时文件（`create_new` + `0o600`）→ `sync_all` → `rename` → 目录 fsync。
pub fn write_token_atomic(dir: &Path, token: &str) -> Result<(), String> {
    write_token_atomic_with(dir, token, sync_directory)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    use std::thread;

    fn temp_config_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "subtitle-core-mcp-token-{tag}-{}-{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cleanup(dir: &Path) {
        let _ = fs::remove_dir_all(dir);
    }

    fn assert_hex_32_lower(token: &str) {
        assert_eq!(token.len(), 32, "{token}");
        assert!(
            token
                .chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
            "{token}"
        );
    }

    fn assert_no_temp_files(dir: &Path) {
        assert!(!fs::read_dir(dir).unwrap().any(|entry| {
            entry
                .map(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
                .unwrap_or(false)
        }));
    }

    #[test]
    fn token_file_path_joins_expected_name() {
        let dir = Path::new("/tmp/config");
        assert_eq!(token_file_path(dir), dir.join(MCP_TOKEN_FILE));
    }

    #[test]
    fn generate_mcp_token_is_32_hex_and_unique() {
        let first = generate_mcp_token().unwrap();
        let second = generate_mcp_token().unwrap();
        assert_hex_32_lower(&first);
        assert_hex_32_lower(&second);
        assert_ne!(first, second);
    }

    #[test]
    fn validate_accepts_min_and_max_length() {
        let min = "a".repeat(TOKEN_MIN_LEN);
        let max = "b".repeat(TOKEN_MAX_LEN);
        assert!(validate_mcp_token(&min).is_ok());
        assert!(validate_mcp_token(&max).is_ok());
    }

    #[test]
    fn validate_rejects_out_of_range_lengths() {
        assert!(validate_mcp_token(&"a".repeat(TOKEN_MIN_LEN - 1)).is_err());
        assert!(validate_mcp_token(&"a".repeat(TOKEN_MAX_LEN + 1)).is_err());
        assert!(validate_mcp_token("").is_err());
    }

    #[test]
    fn validate_rejects_whitespace_control_and_non_ascii() {
        let base = "a".repeat(TOKEN_MIN_LEN - 1);
        assert!(validate_mcp_token(&format!("{base} ")).is_err());
        assert!(validate_mcp_token(&format!("{base}\n")).is_err());
        assert!(validate_mcp_token(&format!("{base}\t")).is_err());
        assert!(validate_mcp_token(&format!("{base}\x7f")).is_err());
        assert!(validate_mcp_token(&format!("{base}中")).is_err());
    }

    #[test]
    fn validate_errors_never_echo_token() {
        let secret_prefix = "SECRET_TOKEN_MARKER_0123456789";
        let with_space = format!("{secret_prefix} abc");
        let err = validate_mcp_token(&with_space).unwrap_err();
        assert!(!err.contains(secret_prefix), "{err}");
        assert!(!err.contains("SECRET"), "{err}");

        let too_short = "LEAKME-short";
        let err = validate_mcp_token(too_short).unwrap_err();
        assert!(!err.contains(too_short), "{err}");
        assert!(!err.contains("LEAKME"), "{err}");
    }

    #[test]
    fn load_existing_token_returns_none_when_missing() {
        let dir = temp_config_dir("missing");
        assert_eq!(load_existing_token(&dir).unwrap(), None);
        cleanup(&dir);
    }

    #[test]
    fn load_existing_token_reads_valid_and_trims_trailing_newlines() {
        let dir = temp_config_dir("read-valid");
        let token = generate_mcp_token().unwrap();
        let path = token_file_path(&dir);
        fs::write(&path, format!("{token}\r\n")).unwrap();
        assert_eq!(load_existing_token(&dir).unwrap(), Some(token));
        cleanup(&dir);
    }

    #[test]
    fn load_existing_token_rejects_corrupt_and_short() {
        let dir = temp_config_dir("corrupt");
        let path = token_file_path(&dir);
        fs::write(&path, "").unwrap();
        assert!(load_existing_token(&dir).is_err());
        fs::write(&path, "too-short").unwrap();
        assert!(load_existing_token(&dir).is_err());
        fs::write(&path, format!("{} has space", "a".repeat(32))).unwrap();
        assert!(load_existing_token(&dir).is_err());
        cleanup(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn load_existing_token_rejects_symlink() {
        use std::os::unix::fs::symlink;

        let dir = temp_config_dir("read-symlink");
        let outside = dir.join("outside-token");
        let token = generate_mcp_token().unwrap();
        fs::write(&outside, &token).unwrap();
        symlink(&outside, token_file_path(&dir)).unwrap();

        assert!(load_existing_token(&dir).is_err());
        cleanup(&dir);
    }

    #[test]
    fn load_existing_token_rejects_non_regular_file() {
        let dir = temp_config_dir("read-dir");
        fs::create_dir(token_file_path(&dir)).unwrap();
        assert!(load_existing_token(&dir).is_err());
        cleanup(&dir);
    }

    #[test]
    fn load_or_create_creates_private_token_then_reloads_same() {
        let dir = temp_config_dir("create");
        let token = load_or_create_token(&dir).unwrap();
        assert_hex_32_lower(&token);

        let path = token_file_path(&dir);
        assert_eq!(fs::read_to_string(&path).unwrap(), token);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "mode={mode:o}");
        }
        assert_no_temp_files(&dir);

        let reloaded = load_or_create_token(&dir).unwrap();
        assert_eq!(reloaded, token);
        cleanup(&dir);
    }

    #[test]
    fn load_or_create_tightens_existing_file_permissions() {
        let dir = temp_config_dir("tighten");
        let token = generate_mcp_token().unwrap();
        let path = token_file_path(&dir);
        fs::write(&path, format!("{token}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        }

        let loaded = load_or_create_token(&dir).unwrap();
        assert_eq!(loaded, token);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "mode={mode:o}");
        }
        cleanup(&dir);
    }

    #[test]
    fn concurrent_first_create_converges_on_one_token_and_permissions() {
        let dir = temp_config_dir("concurrent");
        let barrier = Arc::new(Barrier::new(2));
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let dir = dir.clone();
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    load_or_create_token_with(
                        &dir,
                        || {
                            barrier.wait();
                        },
                        sync_directory,
                    )
                })
            })
            .collect();

        let results: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        let first = results[0].as_ref().unwrap();
        let second = results[1].as_ref().unwrap();
        assert_eq!(first, second);
        assert_hex_32_lower(first);

        let path = token_file_path(&dir);
        assert_eq!(fs::read_to_string(&path).unwrap(), first.as_str());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "mode={mode:o}");
        }
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[test]
    fn write_token_if_missing_preserves_existing_valid_token() {
        let dir = temp_config_dir("if-missing-existing");
        let existing = generate_mcp_token().unwrap();
        let replacement = generate_mcp_token().unwrap();
        fs::write(token_file_path(&dir), &existing).unwrap();

        let returned = write_token_if_missing(&dir, &replacement).unwrap();
        assert_eq!(returned, existing);
        assert_eq!(load_existing_token(&dir).unwrap(), Some(existing));
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[test]
    fn write_token_if_missing_fails_closed_on_corrupt_existing() {
        let dir = temp_config_dir("if-missing-corrupt");
        let path = token_file_path(&dir);
        fs::write(&path, "corrupt").unwrap();
        let replacement = generate_mcp_token().unwrap();

        assert!(write_token_if_missing(&dir, &replacement).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "corrupt");
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn write_token_if_missing_fails_closed_on_symlink_existing() {
        use std::os::unix::fs::symlink;

        let dir = temp_config_dir("if-missing-symlink");
        let sentinel = dir.join("external-sentinel");
        let sentinel_content = generate_mcp_token().unwrap();
        fs::write(&sentinel, &sentinel_content).unwrap();
        symlink(&sentinel, token_file_path(&dir)).unwrap();

        let replacement = generate_mcp_token().unwrap();
        assert!(write_token_if_missing(&dir, &replacement).is_err());
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), sentinel_content);
        assert!(fs::symlink_metadata(token_file_path(&dir))
            .unwrap()
            .file_type()
            .is_symlink());
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[test]
    fn write_token_if_missing_rejects_invalid_token() {
        let dir = temp_config_dir("if-missing-invalid");
        assert!(write_token_if_missing(&dir, "short").is_err());
        assert_eq!(load_existing_token(&dir).unwrap(), None);
        cleanup(&dir);
    }

    #[test]
    fn write_token_atomic_rotates_and_preserves_on_invalid_input() {
        let dir = temp_config_dir("atomic");
        let first = generate_mcp_token().unwrap();
        let second = generate_mcp_token().unwrap();
        write_token_atomic(&dir, &first).unwrap();
        assert_eq!(load_or_create_token(&dir).unwrap(), first);

        write_token_atomic(&dir, &second).unwrap();
        assert_eq!(load_or_create_token(&dir).unwrap(), second);

        let before = fs::read_to_string(token_file_path(&dir)).unwrap();
        assert!(write_token_atomic(&dir, "short-token").is_err());
        assert!(write_token_atomic(&dir, &format!("{second} white")).is_err());
        assert_eq!(fs::read_to_string(token_file_path(&dir)).unwrap(), before);
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn write_token_atomic_rejects_symlink_without_destroying_link() {
        use std::os::unix::fs::symlink;

        let dir = temp_config_dir("atomic-symlink");
        let sentinel = dir.join("external-sentinel");
        let sentinel_content = generate_mcp_token().unwrap();
        fs::write(&sentinel, &sentinel_content).unwrap();
        let link = token_file_path(&dir);
        symlink(&sentinel, &link).unwrap();

        let replacement = generate_mcp_token().unwrap();
        assert!(write_token_atomic(&dir, &replacement).is_err());
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), sentinel_content);
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[test]
    fn directory_sync_failure_is_reported_as_unconfirmed_persistence() {
        use std::sync::atomic::AtomicUsize;

        let dir = temp_config_dir("dirsync");
        let create_sync_calls = Arc::new(AtomicUsize::new(0));
        let create_sync = {
            let create_sync_calls = Arc::clone(&create_sync_calls);
            move |_path: &Path| -> std::io::Result<()> {
                // 入口创建目录链（parent + dir）成功，发布后的返回路径同步失败。
                let call = create_sync_calls.fetch_add(1, Ordering::SeqCst);
                if call < 2 {
                    Ok(())
                } else {
                    Err(std::io::Error::other("simulated dir fsync failure"))
                }
            }
        };

        let err = load_or_create_token_with(&dir, || {}, create_sync).unwrap_err();
        assert!(
            err.contains("目录持久性未确认"),
            "unexpected message: {err}"
        );
        let first = fs::read_to_string(token_file_path(&dir)).unwrap();
        assert_hex_32_lower(&first);

        let replacement = generate_mcp_token().unwrap();
        let atomic_sync_calls = Arc::new(AtomicUsize::new(0));
        let atomic_sync = {
            let atomic_sync_calls = Arc::clone(&atomic_sync_calls);
            move |_path: &Path| -> std::io::Result<()> {
                // 入口目录链（parent + dir）成功，rename 后的目录同步失败。
                let call = atomic_sync_calls.fetch_add(1, Ordering::SeqCst);
                if call < 2 {
                    Ok(())
                } else {
                    Err(std::io::Error::other("simulated dir fsync failure"))
                }
            }
        };
        let err = write_token_atomic_with(&dir, &replacement, atomic_sync).unwrap_err();
        assert!(
            err.contains("已替换") && err.contains("目录持久性未确认"),
            "unexpected message: {err}"
        );
        assert_eq!(
            fs::read_to_string(token_file_path(&dir)).unwrap(),
            replacement
        );
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[test]
    fn sync_directory_succeeds_on_temp_dir() {
        let dir = temp_config_dir("sync-dir");
        sync_directory(&dir).unwrap();
        cleanup(&dir);
    }

    #[test]
    fn windows_file_attr_classifier_rejects_reparse_points() {
        assert!(validate_windows_file_attrs(false, true, FILE_ATTRIBUTE_REPARSE_POINT).is_err());
        assert!(validate_windows_file_attrs(true, true, 0).is_err());
        assert!(validate_windows_file_attrs(false, false, 0).is_err());
        assert!(validate_windows_file_attrs(false, true, FILE_ATTRIBUTE_NORMAL).is_ok());
        assert!(validate_windows_file_attrs(false, true, 0).is_ok());
    }

    #[test]
    fn creators_pause_before_publish_without_exposing_target_file() {
        use std::sync::atomic::AtomicUsize;

        let dir = temp_config_dir("pause-before-publish");
        let barrier = Arc::new(Barrier::new(2));
        let hook_invocations = Arc::new(AtomicUsize::new(0));
        let candidates = [generate_mcp_token().unwrap(), generate_mcp_token().unwrap()];

        let handles: Vec<_> = candidates
            .clone()
            .into_iter()
            .map(|candidate| {
                let dir = dir.clone();
                let barrier = Arc::clone(&barrier);
                let hook_invocations = Arc::clone(&hook_invocations);
                thread::spawn(move || {
                    write_token_if_missing_hooked(
                        &dir,
                        &candidate,
                        sync_directory,
                        move |tmp_path, target_path| {
                            assert!(tmp_path.exists(), "temp file must exist before publish");
                            assert!(
                                !target_path.exists(),
                                "final target must not be published before hook resumes"
                            );
                            hook_invocations.fetch_add(1, Ordering::SeqCst);
                            barrier.wait();
                            Ok(())
                        },
                    )
                })
            })
            .collect();

        let results: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        let first = results[0].as_ref().unwrap();
        let second = results[1].as_ref().unwrap();
        assert_eq!(first, second);
        assert_hex_32_lower(first);
        assert!(candidates.iter().any(|candidate| candidate == first));
        assert_eq!(hook_invocations.load(Ordering::SeqCst), 2);

        let path = token_file_path(&dir);
        assert_eq!(fs::read_to_string(&path).unwrap(), first.as_str());
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[test]
    fn abort_before_publish_leaves_no_token_and_retry_succeeds() {
        let dir = temp_config_dir("abort-before-publish");
        let aborted = generate_mcp_token().unwrap();
        let err = write_token_if_missing_hooked(
            &dir,
            &aborted,
            sync_directory,
            |tmp_path, target_path| {
                assert!(tmp_path.exists());
                assert!(!target_path.exists());
                Err("simulated abort before atomic publish".to_string())
            },
        )
        .unwrap_err();
        assert!(err.contains("simulated abort"), "{err}");
        assert!(!token_file_path(&dir).exists());
        assert_no_temp_files(&dir);
        assert_eq!(load_existing_token(&dir).unwrap(), None);

        let retry = generate_mcp_token().unwrap();
        let created = write_token_if_missing(&dir, &retry).unwrap();
        assert_eq!(created, retry);
        assert_eq!(fs::read_to_string(token_file_path(&dir)).unwrap(), retry);
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[test]
    fn retry_after_directory_sync_failure_must_reconfirm_and_keeps_first_token() {
        use std::sync::atomic::AtomicUsize;

        let dir = temp_config_dir("retry-durability");
        let first = generate_mcp_token().unwrap();
        let second = generate_mcp_token().unwrap();
        let third = generate_mcp_token().unwrap();

        // Attempt 1: 入口目录链同步成功，发布后返回路径同步失败 -> Err。
        let attempt1_calls = Arc::new(AtomicUsize::new(0));
        let attempt1_sync = {
            let attempt1_calls = Arc::clone(&attempt1_calls);
            move |_dir: &Path| -> std::io::Result<()> {
                let call = attempt1_calls.fetch_add(1, Ordering::SeqCst);
                if call < 2 {
                    Ok(())
                } else {
                    Err(std::io::Error::other("simulated dir fsync failure"))
                }
            }
        };
        let err = write_token_if_missing_with(&dir, &first, attempt1_sync).unwrap_err();
        assert!(err.contains("目录持久性未确认"), "{err}");
        assert_eq!(attempt1_calls.load(Ordering::SeqCst), 3);
        assert_eq!(fs::read_to_string(token_file_path(&dir)).unwrap(), first);

        // Attempt 2: target exists; must still invoke sync hook and fail.
        let sync_calls = Arc::new(AtomicUsize::new(0));
        let failing_sync = {
            let sync_calls = Arc::clone(&sync_calls);
            move |_dir: &Path| -> std::io::Result<()> {
                sync_calls.fetch_add(1, Ordering::SeqCst);
                Err(std::io::Error::other("simulated dir fsync failure"))
            }
        };
        let err = write_token_if_missing_with(&dir, &second, failing_sync).unwrap_err();
        assert!(err.contains("目录持久性未确认"), "{err}");
        assert_eq!(sync_calls.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read_to_string(token_file_path(&dir)).unwrap(), first);

        // Attempt 3: sync succeeds -> returns Attempt 1 token, ignores new candidate.
        let success_calls = Arc::new(AtomicUsize::new(0));
        let success_sync = {
            let success_calls = Arc::clone(&success_calls);
            move |_dir: &Path| -> std::io::Result<()> {
                success_calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        };
        let returned = write_token_if_missing_with(&dir, &third, success_sync).unwrap();
        assert_eq!(returned, first);
        assert_eq!(success_calls.load(Ordering::SeqCst), 4);
        assert_eq!(fs::read_to_string(token_file_path(&dir)).unwrap(), first);
        assert_eq!(load_existing_token(&dir).unwrap(), Some(first));
        assert_no_temp_files(&dir);
        cleanup(&dir);
    }

    #[test]
    fn load_or_create_existing_token_propagates_directory_sync_failure() {
        use std::sync::atomic::AtomicUsize;

        let dir = temp_config_dir("load-existing-sync");
        let existing = generate_mcp_token().unwrap();
        fs::write(token_file_path(&dir), &existing).unwrap();
        let sync_calls = Arc::new(AtomicUsize::new(0));
        let failing_sync = {
            let sync_calls = Arc::clone(&sync_calls);
            move |_dir: &Path| -> std::io::Result<()> {
                sync_calls.fetch_add(1, Ordering::SeqCst);
                Err(std::io::Error::other("simulated dir fsync failure"))
            }
        };

        let err = load_or_create_token_with(&dir, || {}, failing_sync).unwrap_err();
        assert!(err.contains("目录持久性未确认"), "{err}");
        assert_eq!(sync_calls.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read_to_string(token_file_path(&dir)).unwrap(), existing);
        cleanup(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn retry_after_parent_sync_failure_rechecks_parent_even_when_dir_visible() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Mutex;

        let root = temp_config_dir("parent-retry-root");
        let cfg = root.join("cfg");
        let first = generate_mcp_token().unwrap();
        let second = generate_mcp_token().unwrap();
        let third = generate_mcp_token().unwrap();
        let root_fail_calls = Arc::new(AtomicUsize::new(0));

        let make_failing_root_sync = || {
            let root = root.clone();
            let calls = Arc::clone(&root_fail_calls);
            move |path: &Path| -> std::io::Result<()> {
                if path == root.as_path() {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Err(std::io::Error::other("simulated root fsync failure"))
                } else {
                    Ok(())
                }
            }
        };

        // Attempt 1: create_dir_all 已让 cfg 可见，但 sync_dir(root) 失败 -> Err。
        let err = write_token_if_missing_with(&cfg, &first, make_failing_root_sync()).unwrap_err();
        assert!(err.contains("目录持久性未确认"), "{err}");
        assert!(cfg.exists(), "cfg should already be visible on disk");
        assert_eq!(root_fail_calls.load(Ordering::SeqCst), 1);
        assert!(!token_file_path(&cfg).exists());

        // Attempt 2: cfg 已存在，仍必须再次调用 sync_dir(root) 并失败 -> Err。
        let err = write_token_if_missing_with(&cfg, &second, make_failing_root_sync()).unwrap_err();
        assert!(err.contains("目录持久性未确认"), "{err}");
        assert_eq!(root_fail_calls.load(Ordering::SeqCst), 2);
        assert!(!token_file_path(&cfg).exists());

        // Attempt 3: 允许同步 -> 返回一致 Token。
        let synced = Arc::new(Mutex::new(Vec::<PathBuf>::new()));
        let record_sync = {
            let synced = Arc::clone(&synced);
            move |path: &Path| -> std::io::Result<()> {
                synced.lock().unwrap().push(path.to_path_buf());
                Ok(())
            }
        };
        let returned = write_token_if_missing_with(&cfg, &third, record_sync).unwrap();
        assert_eq!(returned, third);
        let paths = synced.lock().unwrap().clone();
        assert!(paths.iter().any(|path| path == &root), "{paths:?}");
        assert!(paths.iter().any(|path| path == &cfg), "{paths:?}");
        assert_eq!(fs::read_to_string(token_file_path(&cfg)).unwrap(), third);
        assert_no_temp_files(&cfg);
        cleanup(&root);
    }

    #[cfg(unix)]
    #[test]
    fn first_create_multi_level_config_syncs_full_ancestor_chain() {
        use std::sync::Mutex;

        let root = temp_config_dir("chain-record-root");
        let dir = root.join("a").join("b");
        let token = generate_mcp_token().unwrap();
        let synced = Arc::new(Mutex::new(Vec::<PathBuf>::new()));
        let record_sync = {
            let synced = Arc::clone(&synced);
            move |path: &Path| -> std::io::Result<()> {
                synced.lock().unwrap().push(path.to_path_buf());
                Ok(())
            }
        };

        let returned = write_token_if_missing_with(&dir, &token, record_sync).unwrap();
        assert_eq!(returned, token);
        let paths = synced.lock().unwrap().clone();
        let ancestor = root.clone();
        let middle = root.join("a");
        let root_pos = paths
            .iter()
            .position(|path| path == &ancestor)
            .unwrap_or_else(|| panic!("missing root sync in {paths:?}"));
        let middle_pos = paths
            .iter()
            .position(|path| path == &middle)
            .unwrap_or_else(|| panic!("missing root/a sync in {paths:?}"));
        let dir_pos = paths
            .iter()
            .position(|path| path == &dir)
            .unwrap_or_else(|| panic!("missing root/a/b sync in {paths:?}"));
        assert!(
            root_pos < middle_pos && middle_pos < dir_pos,
            "ancestor chain must be synced top-down: {paths:?}"
        );
        assert_no_temp_files(&dir);
        cleanup(&root);

        for fail_index in 0..3 {
            let root = temp_config_dir(&format!("chain-fail-{fail_index}"));
            let middle = root.join("a");
            let dir = middle.join("b");
            let fail_path = match fail_index {
                0 => root.clone(),
                1 => middle.clone(),
                _ => dir.clone(),
            };
            let token = generate_mcp_token().unwrap();
            let fail_sync = move |path: &Path| -> std::io::Result<()> {
                if path == fail_path.as_path() {
                    Err(std::io::Error::other("simulated chain fsync failure"))
                } else {
                    Ok(())
                }
            };
            let err = write_token_if_missing_with(&dir, &token, fail_sync).unwrap_err();
            assert!(err.contains("目录持久性未确认"), "{err}");
            assert_no_temp_files(&dir);
            cleanup(&root);
        }
    }

    #[cfg(unix)]
    #[test]
    fn explicit_durable_ancestor_chain_is_enforced_for_existing_dir() {
        use std::sync::Mutex;

        let root = temp_config_dir("explicit-ancestor-root");
        let middle = root.join("a");
        let dir = middle.join("b");
        fs::create_dir_all(&dir).unwrap();
        let token = generate_mcp_token().unwrap();
        let synced = Arc::new(Mutex::new(Vec::<PathBuf>::new()));
        let record_sync = {
            let synced = Arc::clone(&synced);
            move |path: &Path| -> std::io::Result<()> {
                synced.lock().unwrap().push(path.to_path_buf());
                Ok(())
            }
        };

        let returned =
            write_token_if_missing_with_ancestor(&dir, &token, record_sync, Some(&root)).unwrap();
        assert_eq!(returned, token);
        let paths = synced.lock().unwrap().clone();
        assert!(paths.iter().any(|path| path == &root), "{paths:?}");
        assert!(paths.iter().any(|path| path == &middle), "{paths:?}");
        assert!(paths.iter().any(|path| path == &dir), "{paths:?}");
        assert_no_temp_files(&dir);
        cleanup(&root);
    }
}
