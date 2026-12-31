use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use serde::{Deserialize, Serialize};

/// 便携模式标记文件：放在可执行文件同级目录即进入绿色便携模式。
pub const PORTABLE_FLAG_FILE: &str = "portable.flag";
pub const BUILTIN_FONTS_DIR_NAME: &str = "fonts-builtin";
pub const CUSTOM_FONTS_DIR_NAME: &str = "fonts";
pub const PGS_TMP_DIR_NAME: &str = "pgs-tmp";
pub const WEBVIEW_DATA_DIR_NAME: &str = "webview2";
/// 自定义字体目录覆盖配置文件名（位于 `data_dir`）。
pub const FONT_SETTINGS_FILE_NAME: &str = "font-settings.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FontDirSettings {
    custom_fonts_dir_override: Option<String>,
}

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
#[derive(Debug, Clone)]
pub struct AppPaths {
    pub portable: bool,
    pub data_dir: PathBuf,
    pub custom_fonts_dir: PathBuf,
    /// 安装目录下的自定义字体目录（标准模式下扫描，便携模式为 `None`）。
    pub app_fonts_dir: Option<PathBuf>,
    pub builtin_fonts_dir: PathBuf,
    pub pgs_tmp_dir: PathBuf,
    pub webview_data_dir: Option<PathBuf>,
    /// 用户配置的自定义字体目录覆盖，所有 `AppPaths` 克隆共享同一份实时状态。
    custom_fonts_dir_override: Arc<RwLock<Option<PathBuf>>>,
    /// 串行化配置文件持久化与内存状态更新，避免并发写入乱序。
    font_settings_lock: Arc<Mutex<()>>,
}

impl PartialEq for AppPaths {
    fn eq(&self, other: &Self) -> bool {
        self.portable == other.portable
            && self.data_dir == other.data_dir
            && self.custom_fonts_dir == other.custom_fonts_dir
            && self.app_fonts_dir == other.app_fonts_dir
            && self.builtin_fonts_dir == other.builtin_fonts_dir
            && self.pgs_tmp_dir == other.pgs_tmp_dir
            && self.webview_data_dir == other.webview_data_dir
            && self.current_custom_fonts_dir_override()
                == other.current_custom_fonts_dir_override()
    }
}

impl Eq for AppPaths {}

/// 自定义字体目录配置的单次读取快照，保证展示与目录准备使用同一版本配置。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomFontsDirSnapshot {
    pub effective_dir: PathBuf,
    pub default_dir: PathBuf,
    pub overridden: bool,
    pub scan_dirs: Vec<PathBuf>,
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
            custom_fonts_dir_override: Arc::new(RwLock::new(None)),
            font_settings_lock: Arc::new(Mutex::new(())),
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
            custom_fonts_dir_override: Arc::new(RwLock::new(None)),
            font_settings_lock: Arc::new(Mutex::new(())),
        }
    }

    fn current_custom_fonts_dir_override(&self) -> Option<PathBuf> {
        self.custom_fonts_dir_override
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_else(|poisoned| poisoned.into_inner().clone())
    }

    fn font_settings_path(&self) -> PathBuf {
        self.data_dir.join(FONT_SETTINGS_FILE_NAME)
    }

    /// 单次读取锁并生成自定义字体目录配置快照。
    pub fn custom_fonts_dir_snapshot(&self) -> CustomFontsDirSnapshot {
        let override_dir = self.current_custom_fonts_dir_override();
        let overridden = override_dir.is_some();
        let effective_dir = override_dir.unwrap_or_else(|| self.custom_fonts_dir.clone());
        let mut scan_dirs = vec![effective_dir.clone()];
        if let Some(app_dir) = self.app_fonts_dir.as_ref() {
            if !same_font_dir(app_dir, &effective_dir) {
                scan_dirs.push(app_dir.clone());
            }
        }
        CustomFontsDirSnapshot {
            effective_dir,
            default_dir: self.custom_fonts_dir.clone(),
            overridden,
            scan_dirs,
        }
    }

    /// 当前生效的自定义字体目录：优先用户覆盖，否则默认 `<data_dir>/fonts`。
    pub fn effective_custom_fonts_dir(&self) -> PathBuf {
        self.custom_fonts_dir_snapshot().effective_dir
    }

    /// 默认自定义字体目录（不受覆盖影响）。
    pub fn default_custom_fonts_dir(&self) -> &Path {
        &self.custom_fonts_dir
    }

    /// 用户是否设置了非默认的自定义字体目录覆盖。
    pub fn is_custom_fonts_dir_overridden(&self) -> bool {
        self.custom_fonts_dir_snapshot().overridden
    }

    /// 按优先级返回需要扫描的自定义字体目录：生效目录在前，安装目录在后（去重）。
    pub fn custom_font_dirs(&self) -> Vec<PathBuf> {
        self.custom_fonts_dir_snapshot().scan_dirs
    }

    /// 从 `<data_dir>/font-settings.json` 加载自定义字体目录覆盖设置。
    ///
    /// 文件缺失、损坏、相对路径、空值或含 NUL 时记录告警并回退到默认值；
    /// 有效绝对路径会剥离 Windows verbatim 前缀；与默认目录等价时视为未覆盖。
    /// 不校验目录是否存在，避免启动时临时未挂载的盘符导致设置丢失。
    pub fn load_custom_fonts_dir_override(&self) {
        let settings_path = self.font_settings_path();
        let raw = match std::fs::read_to_string(&settings_path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.store_custom_fonts_dir_override(None);
                return;
            }
            Err(error) => {
                eprintln!(
                    "[paths] 读取字体目录设置失败，回退默认目录：{}：{error}",
                    settings_path.display()
                );
                self.store_custom_fonts_dir_override(None);
                return;
            }
        };
        let parsed: FontDirSettings = match serde_json::from_str(&raw) {
            Ok(parsed) => parsed,
            Err(error) => {
                eprintln!(
                    "[paths] 字体目录设置损坏，回退默认目录：{}：{error}",
                    settings_path.display()
                );
                self.store_custom_fonts_dir_override(None);
                return;
            }
        };
        let override_path = match parsed.custom_fonts_dir_override {
            None => None,
            Some(raw) => match normalize_custom_font_dir_candidate(&raw) {
                Ok(path) if same_font_dir(&path, &self.custom_fonts_dir) => None,
                Ok(path) => Some(path),
                Err(error) => {
                    eprintln!(
                        "[paths] 字体目录设置无效，回退默认目录：{}：{error}",
                        settings_path.display()
                    );
                    None
                }
            },
        };
        self.store_custom_fonts_dir_override(override_path);
    }

    fn store_custom_fonts_dir_override(&self, value: Option<PathBuf>) {
        let mut guard = self
            .custom_fonts_dir_override
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = value;
    }

    /// 设置或重置自定义字体目录覆盖。
    ///
    /// 先原子持久化到 `font-settings.json`，成功后才更新内存共享状态；
    /// 返回设置后生效的目录路径。失败时磁盘与内存均保持不变。
    pub fn set_custom_fonts_dir_override(&self, dir: Option<&str>) -> Result<PathBuf, String> {
        let _persist_guard = self
            .font_settings_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let normalized = match dir {
            None => None,
            Some(raw) => {
                let candidate = normalize_custom_font_dir_candidate(raw)?;
                let metadata = std::fs::metadata(&candidate).map_err(|error| {
                    if error.kind() == io::ErrorKind::NotFound {
                        format!("字体目录不存在：{}", candidate.display())
                    } else {
                        format!("无法访问字体目录：{}：{error}", candidate.display())
                    }
                })?;
                if !metadata.is_dir() {
                    return Err(format!("所选路径不是文件夹：{}", candidate.display()));
                }
                if same_font_dir(&candidate, &self.custom_fonts_dir) {
                    None
                } else {
                    Some(candidate)
                }
            }
        };

        let settings = FontDirSettings {
            custom_fonts_dir_override: normalized
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
        };
        let settings_path = self.font_settings_path();
        write_font_settings_atomic(&settings_path, &settings)?;

        self.store_custom_fonts_dir_override(normalized.clone());
        Ok(normalized.unwrap_or_else(|| self.custom_fonts_dir.clone()))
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

/// 剥离 Windows verbatim 路径前缀（`\\?\` 与 `\\?\UNC\`），与 `mcp/fs_policy.rs` 语义对齐。
fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if rest.len() >= 4 && rest.as_bytes()[..4].eq_ignore_ascii_case(b"UNC\\") {
            format!(r"\\{}", &rest[4..])
        } else {
            rest.to_string()
        }
    } else {
        raw.to_string()
    }
}

/// 生成面向展示的路径字符串（去除 Windows verbatim 前缀）。
pub fn display_path_without_verbatim(path: &Path) -> String {
    strip_windows_verbatim_prefix(&path.to_string_lossy())
}

fn normalize_custom_font_dir_candidate(raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err("字体目录路径不能为空".to_string());
    }
    if raw.contains('\0') {
        return Err("字体目录路径不能包含空字符".to_string());
    }
    let stripped = strip_windows_verbatim_prefix(raw);
    let path = PathBuf::from(stripped);
    if !path.is_absolute() {
        return Err(format!("字体目录必须是绝对路径：{raw}"));
    }
    Ok(path)
}

fn write_font_settings_atomic(path: &Path, settings: &FontDirSettings) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "字体目录设置路径缺少父目录".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("创建数据目录失败：{}：{error}", parent.display()))?;

    let payload = serde_json::to_vec_pretty(settings)
        .map_err(|error| format!("序列化字体目录设置失败：{error}"))?;
    let temp_path = parent.join(format!(
        ".{FONT_SETTINGS_FILE_NAME}.{}.tmp",
        uuid::Uuid::new_v4()
    ));

    let mut temp_created = false;
    let write_result = (|| -> Result<(), String> {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temp_path)
            .map_err(|error| format!("创建临时字体目录设置文件失败：{error}"))?;
        temp_created = true;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|error| format!("设置字体目录设置文件权限失败：{error}"))?;
        }
        file.write_all(&payload)
            .map_err(|error| format!("写入临时字体目录设置文件失败：{error}"))?;
        file.sync_all()
            .map_err(|error| format!("同步字体目录设置文件失败：{error}"))?;
        Ok(())
    })();

    if let Err(error) = write_result {
        if temp_created {
            let _ = std::fs::remove_file(&temp_path);
        }
        return Err(error);
    }

    if let Err(error) = std::fs::rename(&temp_path, path) {
        if temp_created {
            let _ = std::fs::remove_file(&temp_path);
        }
        return Err(format!("原子替换字体目录设置文件失败：{error}"));
    }
    Ok(())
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
        assert_eq!(paths.custom_font_dirs(), vec![paths.custom_fonts_dir.clone()]);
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
                paths.custom_fonts_dir.clone(),
                expected_app_fonts_dir.clone(),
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
        assert_eq!(paths.custom_font_dirs(), vec![paths.custom_fonts_dir.clone()]);
    }

    #[test]
    fn custom_fonts_dir_override_persists_and_reloads() {
        let root = temp_dir();
        let custom = root.path().join("my-fonts");
        fs::create_dir_all(&custom).unwrap();
        let paths = AppPaths::portable(root.path());
        assert!(!paths.is_custom_fonts_dir_overridden());
        assert_eq!(paths.effective_custom_fonts_dir(), paths.custom_fonts_dir);

        let applied = paths
            .set_custom_fonts_dir_override(Some(custom.to_str().unwrap()))
            .unwrap();
        assert_eq!(applied, custom);
        assert!(paths.is_custom_fonts_dir_overridden());
        assert_eq!(paths.effective_custom_fonts_dir(), custom);
        assert_eq!(paths.custom_font_dirs(), vec![custom.clone()]);
        assert_eq!(paths.default_custom_fonts_dir(), paths.custom_fonts_dir.as_path());

        let reloaded = AppPaths::portable(root.path());
        reloaded.load_custom_fonts_dir_override();
        assert!(reloaded.is_custom_fonts_dir_overridden());
        assert_eq!(reloaded.effective_custom_fonts_dir(), custom);

        // 持久化 JSON 使用 camelCase 字段名；解析 JSON 校验，避免 Windows 反斜杠转义误判。
        let raw = fs::read_to_string(root.path().join("data").join(FONT_SETTINGS_FILE_NAME)).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            parsed["customFontsDirOverride"].as_str(),
            Some(custom.to_str().unwrap())
        );

        // 替换为另一个目录后再重置，逐步用全新 AppPaths 重载验证。
        let custom_b = root.path().join("my-fonts-b");
        fs::create_dir_all(&custom_b).unwrap();
        paths
            .set_custom_fonts_dir_override(Some(custom_b.to_str().unwrap()))
            .unwrap();
        let reloaded_b = AppPaths::portable(root.path());
        reloaded_b.load_custom_fonts_dir_override();
        assert!(reloaded_b.is_custom_fonts_dir_overridden());
        assert_eq!(reloaded_b.effective_custom_fonts_dir(), custom_b);
        let raw_b = fs::read_to_string(root.path().join("data").join(FONT_SETTINGS_FILE_NAME)).unwrap();
        let parsed_b: serde_json::Value = serde_json::from_str(&raw_b).unwrap();
        assert_eq!(
            parsed_b["customFontsDirOverride"].as_str(),
            Some(custom_b.to_str().unwrap())
        );

        paths.set_custom_fonts_dir_override(None).unwrap();
        let reloaded_default = AppPaths::portable(root.path());
        reloaded_default.load_custom_fonts_dir_override();
        assert!(!reloaded_default.is_custom_fonts_dir_overridden());
        assert_eq!(
            reloaded_default.effective_custom_fonts_dir(),
            reloaded_default.custom_fonts_dir
        );
        let raw_reset = fs::read_to_string(root.path().join("data").join(FONT_SETTINGS_FILE_NAME)).unwrap();
        let parsed_reset: serde_json::Value = serde_json::from_str(&raw_reset).unwrap();
        assert!(parsed_reset["customFontsDirOverride"].is_null());
    }

    #[test]
    fn custom_fonts_dir_override_reset_and_default_normalization() {
        let root = temp_dir();
        let custom = root.path().join("my-fonts");
        fs::create_dir_all(&custom).unwrap();
        let paths = AppPaths::portable(root.path());
        paths.ensure_runtime_dirs().unwrap();
        let default_dir = paths.custom_fonts_dir.clone();

        paths
            .set_custom_fonts_dir_override(Some(custom.to_str().unwrap()))
            .unwrap();
        assert!(paths.is_custom_fonts_dir_overridden());

        let reset = paths.set_custom_fonts_dir_override(None).unwrap();
        assert_eq!(reset, default_dir);
        assert!(!paths.is_custom_fonts_dir_overridden());
        let reloaded = AppPaths::portable(root.path());
        reloaded.load_custom_fonts_dir_override();
        assert!(!reloaded.is_custom_fonts_dir_overridden());
        assert_eq!(reloaded.effective_custom_fonts_dir(), default_dir);

        // 选择默认目录本身应归一化为未覆盖。
        paths
            .set_custom_fonts_dir_override(Some(custom.to_str().unwrap()))
            .unwrap();
        let normalized = paths
            .set_custom_fonts_dir_override(Some(default_dir.to_str().unwrap()))
            .unwrap();
        assert_eq!(normalized, default_dir);
        assert!(!paths.is_custom_fonts_dir_overridden());
        let reloaded = AppPaths::portable(root.path());
        reloaded.load_custom_fonts_dir_override();
        assert!(!reloaded.is_custom_fonts_dir_overridden());
    }

    #[test]
    fn custom_fonts_dir_override_rejects_invalid_inputs() {
        let root = temp_dir();
        let paths = AppPaths::portable(root.path());
        let file = root.path().join("not-a-dir.txt");
        fs::write(&file, b"x").unwrap();

        for bad in ["", "   ", "relative/fonts", "foo/../bar", "bad\0path"] {
            assert!(
                paths.set_custom_fonts_dir_override(Some(bad)).is_err(),
                "应当拒绝 {bad:?}"
            );
        }
        assert!(paths
            .set_custom_fonts_dir_override(Some(root.path().join("missing").to_str().unwrap()))
            .is_err());
        assert!(paths
            .set_custom_fonts_dir_override(Some(file.to_str().unwrap()))
            .is_err());
        assert!(!paths.is_custom_fonts_dir_overridden());
    }

    #[test]
    fn custom_fonts_dir_override_keeps_install_fonts_compat_and_dedups() {
        let root = temp_dir();
        let exe_dir = root.path().join("app");
        let data_dir = root.path().join("appdata");
        let app_fonts = exe_dir.join(CUSTOM_FONTS_DIR_NAME);
        let external = root.path().join("external-fonts");
        fs::create_dir_all(&app_fonts).unwrap();
        fs::create_dir_all(&external).unwrap();
        let paths = AppPaths::standard(exe_dir, data_dir, None, None);

        paths
            .set_custom_fonts_dir_override(Some(external.to_str().unwrap()))
            .unwrap();
        assert_eq!(
            paths.custom_font_dirs(),
            vec![external.clone(), app_fonts.clone()]
        );

        // 选择安装目录字体目录时，只保留一次扫描。
        paths
            .set_custom_fonts_dir_override(Some(app_fonts.to_str().unwrap()))
            .unwrap();
        assert!(paths.is_custom_fonts_dir_overridden());
        assert_eq!(paths.custom_font_dirs(), vec![app_fonts.clone()]);
    }

    #[test]
    fn load_override_ignores_corrupt_or_invalid_settings() {
        let root = temp_dir();
        let paths = AppPaths::portable(root.path());
        let settings_path = paths.data_dir.join(FONT_SETTINGS_FILE_NAME);
        fs::create_dir_all(&paths.data_dir).unwrap();

        fs::write(&settings_path, b"{not json").unwrap();
        paths.load_custom_fonts_dir_override();
        assert!(!paths.is_custom_fonts_dir_overridden());

        fs::write(
            &settings_path,
            br#"{"customFontsDirOverride":"relative/path"}"#,
        )
        .unwrap();
        paths.load_custom_fonts_dir_override();
        assert!(!paths.is_custom_fonts_dir_overridden());

        fs::write(&settings_path, br#"{"customFontsDirOverride":""}"#).unwrap();
        paths.load_custom_fonts_dir_override();
        assert!(!paths.is_custom_fonts_dir_overridden());

        let nul = "{\"customFontsDirOverride\":\"/tmp/a\\u0000b\"}";
        fs::write(&settings_path, nul).unwrap();
        paths.load_custom_fonts_dir_override();
        assert!(!paths.is_custom_fonts_dir_overridden());
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            display_path_without_verbatim(Path::new(r"\\?\C:\Users\me\fonts")),
            r"C:\Users\me\fonts"
        );
        assert_eq!(
            display_path_without_verbatim(Path::new(r"\\?\UNC\server\share\fonts")),
            r"\\server\share\fonts"
        );
        assert_eq!(
            display_path_without_verbatim(Path::new(r"\\?\unc\server\share\fonts")),
            r"\\server\share\fonts"
        );
        assert_eq!(
            display_path_without_verbatim(Path::new("/home/me/fonts")),
            "/home/me/fonts"
        );
    }

    #[cfg(unix)]
    #[test]
    fn custom_fonts_dir_preserves_leading_and_trailing_spaces() {
        let root = temp_dir();
        let dir = root.path().join("fonts ");
        let plain = root.path().join("fonts");
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&plain).unwrap();
        let paths = AppPaths::portable(root.path());

        let applied = paths
            .set_custom_fonts_dir_override(Some(dir.to_str().unwrap()))
            .unwrap();
        assert_eq!(applied, dir);
        assert_eq!(paths.effective_custom_fonts_dir(), dir);
        assert_eq!(paths.clone().effective_custom_fonts_dir(), dir);

        let raw = fs::read_to_string(root.path().join("data").join(FONT_SETTINGS_FILE_NAME)).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            parsed["customFontsDirOverride"].as_str(),
            Some(dir.to_str().unwrap())
        );

        let reloaded = AppPaths::portable(root.path());
        reloaded.load_custom_fonts_dir_override();
        assert!(reloaded.is_custom_fonts_dir_overridden());
        assert_eq!(reloaded.effective_custom_fonts_dir(), dir);
        assert_ne!(reloaded.effective_custom_fonts_dir(), plain);
    }

    #[test]
    fn custom_fonts_dir_snapshot_is_self_consistent() {
        let root = temp_dir();
        let custom = root.path().join("snapshot-fonts");
        fs::create_dir_all(&custom).unwrap();
        let paths = AppPaths::portable(root.path());

        let initial = paths.custom_fonts_dir_snapshot();
        assert!(!initial.overridden);
        assert_eq!(initial.effective_dir, paths.custom_fonts_dir);
        assert_eq!(initial.default_dir, paths.custom_fonts_dir);
        assert_eq!(initial.scan_dirs, vec![paths.custom_fonts_dir.clone()]);

        paths
            .set_custom_fonts_dir_override(Some(custom.to_str().unwrap()))
            .unwrap();
        let snapshot = paths.custom_fonts_dir_snapshot();
        assert!(snapshot.overridden);
        assert_eq!(snapshot.effective_dir, custom);
        assert_eq!(snapshot.default_dir, paths.custom_fonts_dir);
        assert_eq!(snapshot.scan_dirs[0], snapshot.effective_dir);
    }

    #[test]
    fn shared_clones_observe_live_override_updates() {
        let root = temp_dir();
        let custom = root.path().join("shared-fonts");
        fs::create_dir_all(&custom).unwrap();
        let paths = AppPaths::portable(root.path());
        let clone = paths.clone();
        assert_eq!(clone.effective_custom_fonts_dir(), paths.custom_fonts_dir);

        paths
            .set_custom_fonts_dir_override(Some(custom.to_str().unwrap()))
            .unwrap();
        assert!(clone.is_custom_fonts_dir_overridden());
        assert_eq!(clone.effective_custom_fonts_dir(), custom);
        assert_eq!(clone.custom_font_dirs(), vec![custom.clone()]);

        paths.set_custom_fonts_dir_override(None).unwrap();
        assert!(!clone.is_custom_fonts_dir_overridden());
        assert_eq!(clone.effective_custom_fonts_dir(), paths.custom_fonts_dir);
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
