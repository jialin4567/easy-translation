use std::io;
use std::path::{Component, Path, PathBuf};

/// 便携模式标记文件：放在可执行文件同级目录即进入绿色便携模式。
pub const PORTABLE_FLAG_FILE: &str = "portable.flag";
pub const BUILTIN_FONTS_DIR_NAME: &str = "fonts-builtin";
pub const CUSTOM_FONTS_DIR_NAME: &str = "fonts";
pub const PGS_TMP_DIR_NAME: &str = "pgs-tmp";
pub const WEBVIEW_DATA_DIR_NAME: &str = "webview2";

/// 应用运行期目录布局。
///
/// 便携模式（`<exe_dir>/portable.flag` 存在）：
/// - `data_dir = <exe_dir>/data`
/// - `custom_fonts_dir = <exe_dir>/fonts`
/// - `builtin_fonts_dir = <exe_dir>/fonts-builtin`
/// - `pgs_tmp_dir = <exe_dir>/data/pgs-tmp`
/// - `webview_data_dir = Some(<exe_dir>/data/webview2)`
///
/// 标准安装模式：
/// - `data_dir = <OS AppData>/`
/// - `custom_fonts_dir = <data_dir>/fonts`（用户字体目录，优先级最高）
/// - `app_fonts_dir = Some(<exe_dir>/fonts)`（安装目录随包字体目录，只读回退）
/// - `builtin_fonts_dir = <resource_dir>/fonts-builtin`（开发模式回退到项目根 `fonts-builtin`）
/// - `pgs_tmp_dir = <data_dir>/pgs-tmp`
/// - `webview_data_dir = None`（交给 WebView2 默认用户数据目录）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppPaths {
    pub portable: bool,
    pub data_dir: PathBuf,
    pub custom_fonts_dir: PathBuf,
    /// 安装目录下的自定义字体目录（标准模式下扫描，便携模式为 `None`）。
    pub app_fonts_dir: Option<PathBuf>,
    pub builtin_fonts_dir: PathBuf,
    pub pgs_tmp_dir: PathBuf,
    pub webview_data_dir: Option<PathBuf>,
}

/// 解析 [`AppPaths`] 所需的宿主信息，全部由调用方（Tauri 壳 / 测试）注入。
#[derive(Debug, Clone)]
pub struct AppPathsInput {
    /// 可执行文件所在目录（开发模式下通常是 `target/debug`）。
    pub exe_dir: PathBuf,
    /// 操作系统分配的 AppData 目录，仅标准安装模式使用。
    pub os_data_dir: PathBuf,
    /// Tauri `resource_dir()`，用于定位随包分发的 `fonts-builtin`。
    pub resource_dir: Option<PathBuf>,
    /// 开发模式下的项目根（含 `fonts-builtin`）。
    pub dev_project_root: Option<PathBuf>,
}

impl AppPaths {
    /// 按 `portable.flag` 是否存在自动选择便携 / 标准模式。
    pub fn resolve(input: AppPathsInput) -> Self {
        if input.exe_dir.join(PORTABLE_FLAG_FILE).is_file() {
            Self::portable(&input.exe_dir)
        } else {
            Self::standard(
                input.exe_dir,
                input.os_data_dir,
                input.resource_dir,
                input.dev_project_root,
            )
        }
    }

    /// 显式构造便携模式路径（供测试与 `--portable` 覆盖使用）。
    pub fn portable(exe_dir: &Path) -> Self {
        let data_dir = exe_dir.join("data");
        Self {
            portable: true,
            custom_fonts_dir: exe_dir.join(CUSTOM_FONTS_DIR_NAME),
            app_fonts_dir: None,
            builtin_fonts_dir: exe_dir.join(BUILTIN_FONTS_DIR_NAME),
            pgs_tmp_dir: data_dir.join(PGS_TMP_DIR_NAME),
            webview_data_dir: Some(data_dir.join(WEBVIEW_DATA_DIR_NAME)),
            data_dir,
        }
    }

    /// 显式构造标准安装模式路径。
    pub fn standard(
        exe_dir: PathBuf,
        os_data_dir: PathBuf,
        resource_dir: Option<PathBuf>,
        dev_project_root: Option<PathBuf>,
    ) -> Self {
        let builtin_fonts_dir = resource_dir
            .as_ref()
            .map(|dir| dir.join(BUILTIN_FONTS_DIR_NAME))
            .filter(|dir| dir.is_dir())
            .or_else(|| dev_project_root.map(|dir| dir.join(BUILTIN_FONTS_DIR_NAME)))
            .unwrap_or_else(|| PathBuf::from(BUILTIN_FONTS_DIR_NAME));

        Self {
            portable: false,
            custom_fonts_dir: os_data_dir.join(CUSTOM_FONTS_DIR_NAME),
            app_fonts_dir: Some(exe_dir.join(CUSTOM_FONTS_DIR_NAME)),
            builtin_fonts_dir,
            pgs_tmp_dir: os_data_dir.join(PGS_TMP_DIR_NAME),
            webview_data_dir: None,
            data_dir: os_data_dir,
        }
    }

    /// 按优先级返回需要扫描的自定义字体目录：用户目录在前，安装目录在后。
    pub fn custom_font_dirs(&self) -> Vec<&Path> {
        let mut dirs = vec![self.custom_fonts_dir.as_path()];
        if let Some(app_dir) = self.app_fonts_dir.as_deref() {
            if !same_font_dir(app_dir, &self.custom_fonts_dir) {
                dirs.push(app_dir);
            }
        }
        dirs
    }

    /// 确保运行期可写目录存在（数据目录、自定义字体目录、PGS 临时目录）。
    ///
    /// 不创建 `app_fonts_dir`：安装目录（如 Program Files / .app）可能只读。
    pub fn ensure_runtime_dirs(&self) -> io::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        std::fs::create_dir_all(&self.custom_fonts_dir)?;
        std::fs::create_dir_all(&self.pgs_tmp_dir)?;
        Ok(())
    }
}

fn same_font_dir(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    #[cfg(windows)]
    {
        let normalize = |path: &Path| {
            let text = path.to_string_lossy().replace('/', "\\");
            let text = text
                .strip_prefix(r"\\?\")
                .map(str::to_string)
                .unwrap_or(text);
            text.trim_end_matches('\\').to_ascii_lowercase()
        };
        normalize(a) == normalize(b)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// `resolve_safe_file` 的失败原因，`code()` 与 Node 版 `/api/fonts/file` 错误码保持一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SafePathError {
    #[error("文件名不合法")]
    InvalidName,
    #[error("字体目录不存在")]
    DirectoryMissing,
    #[error("文件不存在")]
    NotFound,
    #[error("文件位于允许目录之外")]
    OutsideBase,
    #[error("不是普通文件")]
    NotAFile,
}

impl SafePathError {
    pub fn code(self) -> &'static str {
        match self {
            SafePathError::InvalidName => "INVALID_FILE",
            SafePathError::DirectoryMissing => "FONT_NOT_FOUND",
            SafePathError::NotFound => "FONT_NOT_FOUND",
            SafePathError::OutsideBase => "FONT_OUTSIDE_DIR",
            SafePathError::NotAFile => "FONT_NOT_FOUND",
        }
    }

    pub fn status(self) -> u16 {
        match self {
            SafePathError::InvalidName => 400,
            SafePathError::OutsideBase => 403,
            _ => 404,
        }
    }
}

/// 严格校验单个文件名：拒绝空名、NUL、路径分隔符、`..`、隐藏文件与任何目录成分。
pub fn validate_file_name(file_name: &str) -> Result<(), SafePathError> {
    if file_name.is_empty() {
        return Err(SafePathError::InvalidName);
    }
    if file_name.contains('\0') {
        return Err(SafePathError::InvalidName);
    }
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err(SafePathError::InvalidName);
    }
    if file_name.starts_with('.') {
        return Err(SafePathError::InvalidName);
    }
    let mut components = Path::new(file_name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(part)), None) if part == std::ffi::OsStr::new(file_name) => Ok(()),
        _ => Err(SafePathError::InvalidName),
    }
}

/// 判断 `target` 是否严格位于 `base` 之内（相等不算）。
pub fn is_inside_dir(base: &Path, target: &Path) -> bool {
    target != base && target.starts_with(base)
}

/// 把用户提供的文件名安全地解析成 `base_dir` 内的真实路径。
///
/// 先做字面校验，再对 `base_dir` 与候选路径分别 `canonicalize()`，
/// 折叠 `..` 与符号链接后复核前缀，杜绝目录穿越与符号链接逃逸。
pub fn resolve_safe_file(base_dir: &Path, file_name: &str) -> Result<PathBuf, SafePathError> {
    validate_file_name(file_name)?;

    let real_base = std::fs::canonicalize(base_dir).map_err(|_| SafePathError::DirectoryMissing)?;
    let candidate = real_base.join(file_name);
    let real_target = std::fs::canonicalize(&candidate).map_err(|_| SafePathError::NotFound)?;
    if !is_inside_dir(&real_base, &real_target) {
        return Err(SafePathError::OutsideBase);
    }
    let metadata = std::fs::metadata(&real_target).map_err(|_| SafePathError::NotFound)?;
    if !metadata.is_file() {
        return Err(SafePathError::NotAFile);
    }
    Ok(real_target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    #[test]
    fn portable_mode_uses_exe_relative_dirs() {
        let root = temp_dir();
        let exe_dir = root.path().join("app");
        fs::create_dir_all(&exe_dir).unwrap();
        fs::write(exe_dir.join(PORTABLE_FLAG_FILE), b"1").unwrap();

        let paths = AppPaths::resolve(AppPathsInput {
            exe_dir: exe_dir.clone(),
            os_data_dir: root.path().join("appdata"),
            resource_dir: Some(root.path().join("resources")),
            dev_project_root: Some(root.path().to_path_buf()),
        });

        assert!(paths.portable);
        assert_eq!(paths.data_dir, exe_dir.join("data"));
        assert_eq!(paths.custom_fonts_dir, exe_dir.join("fonts"));
        assert_eq!(paths.app_fonts_dir, None);
        assert_eq!(paths.builtin_fonts_dir, exe_dir.join("fonts-builtin"));
        assert_eq!(paths.pgs_tmp_dir, exe_dir.join("data").join("pgs-tmp"));
        assert_eq!(
            paths.webview_data_dir,
            Some(exe_dir.join("data").join("webview2"))
        );
        assert_eq!(
            paths.custom_font_dirs(),
            vec![paths.custom_fonts_dir.as_path()]
        );
    }

    #[test]
    fn standard_mode_prefers_resource_dir_for_builtin_fonts() {
        let root = temp_dir();
        let exe_dir = root.path().join("app");
        let resource_dir = root.path().join("resources");
        let dev_root = root.path().join("project");
        fs::create_dir_all(&exe_dir).unwrap();
        fs::create_dir_all(resource_dir.join(BUILTIN_FONTS_DIR_NAME)).unwrap();
        fs::create_dir_all(dev_root.join(BUILTIN_FONTS_DIR_NAME)).unwrap();

        let paths = AppPaths::resolve(AppPathsInput {
            exe_dir,
            os_data_dir: root.path().join("appdata"),
            resource_dir: Some(resource_dir.clone()),
            dev_project_root: Some(dev_root.clone()),
        });

        assert!(!paths.portable);
        assert_eq!(paths.data_dir, root.path().join("appdata"));
        assert_eq!(
            paths.custom_fonts_dir,
            root.path().join("appdata").join("fonts")
        );
        let expected_app_fonts_dir = root.path().join("app").join("fonts");
        assert_eq!(paths.app_fonts_dir, Some(expected_app_fonts_dir.clone()));
        assert_eq!(
            paths.custom_font_dirs(),
            vec![
                paths.custom_fonts_dir.as_path(),
                expected_app_fonts_dir.as_path(),
            ]
        );
        assert_eq!(
            paths.builtin_fonts_dir,
            resource_dir.join(BUILTIN_FONTS_DIR_NAME)
        );
        assert_eq!(
            paths.pgs_tmp_dir,
            root.path().join("appdata").join("pgs-tmp")
        );
        assert_eq!(paths.webview_data_dir, None);

        // 资源目录缺 fonts-builtin 时回退到开发项目根。
        fs::remove_dir_all(resource_dir.join(BUILTIN_FONTS_DIR_NAME)).unwrap();
        let fallback = AppPaths::standard(
            root.path().join("app"),
            root.path().join("appdata"),
            Some(resource_dir),
            Some(dev_root.clone()),
        );
        assert_eq!(
            fallback.builtin_fonts_dir,
            dev_root.join(BUILTIN_FONTS_DIR_NAME)
        );
    }

    #[test]
    fn custom_font_dirs_dedup_when_user_and_install_dirs_match() {
        let root = temp_dir();
        // exe_dir == os_data_dir 时 <exe_dir>/fonts 与 <data_dir>/fonts 相同。
        let paths = AppPaths::standard(
            root.path().to_path_buf(),
            root.path().to_path_buf(),
            None,
            None,
        );
        assert_eq!(
            paths.custom_font_dirs(),
            vec![paths.custom_fonts_dir.as_path()]
        );
    }

    #[test]
    fn ensure_runtime_dirs_creates_writable_directories() {
        let root = temp_dir();
        let paths = AppPaths::portable(root.path());
        paths.ensure_runtime_dirs().unwrap();
        assert!(paths.data_dir.is_dir());
        assert!(paths.custom_fonts_dir.is_dir());
        assert!(paths.pgs_tmp_dir.is_dir());
    }

    #[test]
    fn rejects_traversal_and_hidden_names() {
        for bad in [
            "",
            "..",
            "../secret.ttf",
            "dir/font.ttf",
            "dir\\font.ttf",
            ".hidden.ttf",
            "font\0.ttf",
            "a/../b.ttf",
        ] {
            assert_eq!(
                validate_file_name(bad),
                Err(SafePathError::InvalidName),
                "应当拒绝 {bad:?}"
            );
        }
        assert!(validate_file_name("NotoSansSC-Medium.ttf").is_ok());
        assert!(validate_file_name("思源黑体.otf").is_ok());
    }

    #[test]
    fn resolve_safe_file_happy_path_and_missing() {
        let root = temp_dir();
        fs::write(root.path().join("a.ttf"), b"font").unwrap();

        let resolved = resolve_safe_file(root.path(), "a.ttf").unwrap();
        assert_eq!(resolved, root.path().canonicalize().unwrap().join("a.ttf"));
        assert_eq!(
            resolve_safe_file(root.path(), "missing.ttf"),
            Err(SafePathError::NotFound)
        );
        assert_eq!(
            resolve_safe_file(&root.path().join("nope"), "a.ttf"),
            Err(SafePathError::DirectoryMissing)
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolve_safe_file_blocks_symlink_escape() {
        let root = temp_dir();
        let base = root.path().join("fonts");
        let outside = root.path().join("outside");
        fs::create_dir_all(&base).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("evil.ttf"), b"evil").unwrap();

        std::os::unix::fs::symlink(outside.join("evil.ttf"), base.join("link.ttf")).unwrap();
        assert_eq!(
            resolve_safe_file(&base, "link.ttf"),
            Err(SafePathError::OutsideBase)
        );
    }

    #[test]
    fn resolve_safe_file_rejects_directory() {
        let root = temp_dir();
        fs::create_dir_all(root.path().join("sub")).unwrap();
        assert_eq!(
            resolve_safe_file(root.path(), "sub"),
            Err(SafePathError::NotAFile)
        );
    }
}
