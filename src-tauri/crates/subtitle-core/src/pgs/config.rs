//! PGS 队列限制与引擎配置（对应原 `src/lib/pgs/config.ts`）。
//!
//! 桌面版通过环境变量覆盖默认值，便于高级用户调优；所有取值都做范围钳制，
//! 防止异常环境变量把队列/超时设置成危险值。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use super::types::{PgsEngineId, PgsLimits};

const DEFAULT_LIMITS: PgsLimits = PgsLimits {
    max_ass_bytes: 10 * 1024 * 1024,
    max_queue_size: 5,
    max_concurrency: 1,
    job_timeout_ms: 600_000,
    job_ttl_ms: 3_600_000,
    metadata_ttl_ms: 86_400_000,
    max_terminal_jobs: 50,
};

fn read_u64(env: &HashMap<String, String>, name: &str, fallback: u64, min: u64, max: u64) -> u64 {
    env.get(name)
        .map(|raw| raw.trim())
        .filter(|raw| !raw.is_empty())
        .and_then(|raw| raw.parse::<u64>().ok())
        .filter(|value| *value >= min && *value <= max)
        .unwrap_or(fallback)
}

/// 读取当前进程环境变量构造限制；非法值一律回退默认值。
pub fn limits_from_env() -> PgsLimits {
    let env: HashMap<String, String> = std::env::vars().collect();
    limits_from_map(&env)
}

pub fn limits_from_map(env: &HashMap<String, String>) -> PgsLimits {
    PgsLimits {
        max_ass_bytes: read_u64(
            env,
            "PGS_MAX_ASS_BYTES",
            DEFAULT_LIMITS.max_ass_bytes,
            1024,
            512 * 1024 * 1024,
        ),
        max_queue_size: read_u64(
            env,
            "PGS_MAX_QUEUE",
            DEFAULT_LIMITS.max_queue_size as u64,
            0,
            100,
        ) as usize,
        max_concurrency: read_u64(
            env,
            "PGS_MAX_CONCURRENCY",
            DEFAULT_LIMITS.max_concurrency as u64,
            1,
            8,
        ) as usize,
        job_timeout_ms: read_u64(
            env,
            "PGS_JOB_TIMEOUT_MS",
            DEFAULT_LIMITS.job_timeout_ms,
            1_000,
            3_600_000,
        ),
        job_ttl_ms: read_u64(
            env,
            "PGS_JOB_TTL_MS",
            DEFAULT_LIMITS.job_ttl_ms,
            1_000,
            24 * 3_600_000,
        ),
        metadata_ttl_ms: read_u64(
            env,
            "PGS_JOB_METADATA_TTL_MS",
            DEFAULT_LIMITS.metadata_ttl_ms,
            1_000,
            30 * 24 * 3_600_000,
        ),
        max_terminal_jobs: read_u64(
            env,
            "PGS_MAX_TERMINAL_JOBS",
            DEFAULT_LIMITS.max_terminal_jobs as u64,
            1,
            500,
        ) as usize,
    }
}

#[derive(Debug, Clone)]
pub struct PgsEngineConfig {
    /// `PGS_ENABLED_ENGINES` 未配置时返回 `None`，表示“探测到哪个用哪个”。
    pub enabled_engines: Option<Vec<PgsEngineId>>,
    pub default_engine: Option<PgsEngineId>,
    pub mkvtool_bin: PathBuf,
    /// `PGS_FONT_DIR`：额外字体目录，与内置/自定义字体池合并。
    pub extra_font_dirs: Vec<PathBuf>,
    /// 构造时的可执行文件所在目录，供运行期动态重扫（热检测）使用。
    pub exe_dir: Option<PathBuf>,
    /// 构造时显式覆盖 mkvtool 路径（`MKVTOOL_BIN` / `PGS_MKVTOOL_BIN`）。
    pub mkvtool_bin_override: Option<PathBuf>,
    /// 构造时使用的 target triple，用于动态扫描候选文件名。
    pub target_triple: String,
}

impl PgsEngineConfig {
    pub fn from_env(exe_dir: &Path) -> Self {
        let env: HashMap<String, String> = std::env::vars().collect();
        Self::from_map(&env, exe_dir, current_target_triple())
    }

    pub fn from_map(env: &HashMap<String, String>, exe_dir: &Path, target_triple: &str) -> Self {
        let enabled_raw = env
            .get("PGS_ENABLED_ENGINES")
            .map(|value| value.trim().to_string())
            .unwrap_or_default();
        let enabled_engines = if enabled_raw.is_empty() {
            None
        } else {
            let mut ids: Vec<PgsEngineId> = Vec::new();
            for token in enabled_raw.split(',') {
                let token = token.trim().to_ascii_lowercase();
                if let Some(id) = PgsEngineId::parse(&token) {
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
            }
            Some(ids)
        };

        let default_engine = env
            .get("PGS_DEFAULT_ENGINE")
            .map(|value| value.trim().to_ascii_lowercase())
            .and_then(|value| PgsEngineId::parse(&value));

        let extra_font_dirs = env
            .get("PGS_FONT_DIR")
            .map(|value| std::env::split_paths(value).collect::<Vec<_>>())
            .unwrap_or_default()
            .into_iter()
            .filter(|path| !path.as_os_str().is_empty())
            .collect();

        let exists = |path: &Path| path.is_file();
        let mkvtool_bin_override = mkvtool_bin_override(env);
        Self {
            enabled_engines,
            default_engine,
            mkvtool_bin: resolve_mkvtool_bin(env, exe_dir, target_triple, &exists),
            extra_font_dirs,
            exe_dir: Some(exe_dir.to_path_buf()),
            mkvtool_bin_override,
            target_triple: target_triple.to_string(),
        }
    }

    /// 实时重新解析 mkvtool 路径，识别运行期新放入的可执行文件。
    ///
    /// - 存在构造时的显式覆盖时始终优先返回覆盖路径；
    /// - 否则在构造时的 `exe_dir` 及其 `bin/` 子目录按候选名实时扫描；
    /// - 没有 `exe_dir` 上下文（例如手动构造配置）时回退到启动时路径。
    pub fn resolve_mkvtool_bin_now(&self) -> PathBuf {
        if let Some(path) = &self.mkvtool_bin_override {
            return path.clone();
        }
        if let Some(exe_dir) = &self.exe_dir {
            let groups = mkvtool_name_groups(&self.target_triple);
            let exists = |path: &Path| path.is_file();
            if let Some(found) = scan_mkvtool_candidates(exe_dir, &groups, &exists) {
                return found;
            }
            return mkvtool_path_fallback(&self.target_triple);
        }
        self.mkvtool_bin.clone()
    }

    /// 该引擎是否被 `PGS_ENABLED_ENGINES` 显式禁用。
    pub fn is_enabled(&self, id: PgsEngineId) -> bool {
        match &self.enabled_engines {
            None => true,
            Some(list) => list.contains(&id),
        }
    }
}

fn current_target_triple() -> &'static str {
    // Tauri sidecar 以 target triple 后缀命名；用编译目标推导，避免依赖运行期环境。
    #[cfg(all(target_arch = "x86_64", target_os = "windows"))]
    {
        "x86_64-pc-windows-msvc"
    }
    #[cfg(all(target_arch = "aarch64", target_os = "windows"))]
    {
        "aarch64-pc-windows-msvc"
    }
    #[cfg(all(target_arch = "x86_64", target_os = "macos"))]
    {
        "x86_64-apple-darwin"
    }
    #[cfg(all(target_arch = "aarch64", target_os = "macos"))]
    {
        "aarch64-apple-darwin"
    }
    #[cfg(all(target_arch = "x86_64", target_os = "linux"))]
    {
        "x86_64-unknown-linux-gnu"
    }
    #[cfg(all(target_arch = "aarch64", target_os = "linux"))]
    {
        "aarch64-unknown-linux-gnu"
    }
    #[cfg(not(any(
        all(
            target_arch = "x86_64",
            any(target_os = "windows", target_os = "macos", target_os = "linux")
        ),
        all(
            target_arch = "aarch64",
            any(target_os = "windows", target_os = "macos", target_os = "linux")
        )
    )))]
    {
        ""
    }
}

struct MkvtoolNameGroups {
    /// 通用名与 target-triple Sidecar 名。
    generic: Vec<String>,
    /// 本机架构发行名（macOS 官方名优先，兼容别名随后）。
    native_release: Vec<String>,
    /// 异架构发行名，仅在本机架构完全缺失时回退。
    other_release: Vec<String>,
}

fn mkvtool_name_groups(target_triple: &str) -> MkvtoolNameGroups {
    let windows = target_triple.contains("windows") || (target_triple.is_empty() && cfg!(windows));
    // 同一目录同时存在双架构发行文件时，按 target triple 推荐本机架构，同时保留另一架构回退。
    let prefer_arm64 = target_triple.contains("aarch64") || target_triple.contains("arm64");
    let (native_arch, other_arch) = if prefer_arm64 {
        ("arm64", "amd64")
    } else {
        ("amd64", "arm64")
    };
    let mut generic = Vec::new();
    if windows {
        generic.push("mkvtool.exe".to_string());
        if !target_triple.is_empty() {
            generic.push(format!("mkvtool-{target_triple}.exe"));
        }
        return MkvtoolNameGroups {
            generic,
            native_release: vec![format!("mkvtool-windows-{native_arch}.exe")],
            other_release: vec![format!("mkvtool-windows-{other_arch}.exe")],
        };
    }

    generic.push("mkvtool".to_string());
    if !target_triple.is_empty() {
        generic.push(format!("mkvtool-{target_triple}"));
    }
    let macos = target_triple.contains("macos")
        || target_triple.contains("darwin")
        || (target_triple.is_empty() && cfg!(target_os = "macos"));
    let linux = target_triple.contains("linux")
        || (target_triple.is_empty() && cfg!(target_os = "linux"));
    if macos == linux {
        // 未知 Unix 目标或非标准 triple：保留全部候选名，保持兼容。
        let release_names = |arch: &str| {
            vec![
                format!("mkvtool-linux-{arch}"),
                format!("mkvtool-osx-{arch}"),
                format!("mkvtool-macos-{arch}"),
            ]
        };
        MkvtoolNameGroups {
            generic,
            native_release: release_names(native_arch),
            other_release: release_names(other_arch),
        }
    } else if linux {
        MkvtoolNameGroups {
            generic,
            native_release: vec![format!("mkvtool-linux-{native_arch}")],
            other_release: vec![format!("mkvtool-linux-{other_arch}")],
        }
    } else {
        // 官方 Release 使用 mkvtool-osx-*；mkvtool-macos-* 仅作为兼容别名保留在后面。
        let release_names = |arch: &str| {
            vec![
                format!("mkvtool-osx-{arch}"),
                format!("mkvtool-macos-{arch}"),
            ]
        };
        MkvtoolNameGroups {
            generic,
            native_release: release_names(native_arch),
            other_release: release_names(other_arch),
        }
    }
}

fn mkvtool_bin_override(env: &HashMap<String, String>) -> Option<PathBuf> {
    for key in ["MKVTOOL_BIN", "PGS_MKVTOOL_BIN"] {
        if let Some(value) = env.get(key).map(|value| value.trim()) {
            if !value.is_empty() {
                return Some(PathBuf::from(value));
            }
        }
    }
    None
}

fn scan_names_in_exe_dir_and_bin(
    exe_dir: &Path,
    names: &[String],
    file_exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    for name in names {
        let candidate = exe_dir.join(name);
        if file_exists(&candidate) {
            return Some(candidate);
        }
    }
    for name in names {
        let candidate = exe_dir.join("bin").join(name);
        if file_exists(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn scan_names_in_name_order(
    exe_dir: &Path,
    names: &[String],
    file_exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    // 发行名按候选名优先级逐个检查：同名候选先 exe_dir 再 bin，
    // 确保官方名在 bin/ 时也优先于 exe_dir/ 里的兼容别名。
    for name in names {
        let candidate = exe_dir.join(name);
        if file_exists(&candidate) {
            return Some(candidate);
        }
        let candidate = exe_dir.join("bin").join(name);
        if file_exists(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn scan_mkvtool_candidates(
    exe_dir: &Path,
    groups: &MkvtoolNameGroups,
    file_exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    // 通用名与 sidecar 保持先扫 exe_dir 全部候选，再扫 exe_dir/bin。
    if let Some(found) = scan_names_in_exe_dir_and_bin(exe_dir, &groups.generic, file_exists) {
        return Some(found);
    }
    for names in [&groups.native_release, &groups.other_release] {
        if let Some(found) = scan_names_in_name_order(exe_dir, names, file_exists) {
            return Some(found);
        }
    }
    None
}

fn mkvtool_path_fallback(target_triple: &str) -> PathBuf {
    if target_triple.contains("windows") || (target_triple.is_empty() && cfg!(windows)) {
        PathBuf::from("mkvtool.exe")
    } else {
        PathBuf::from("mkvtool")
    }
}

/// 解析 mkvtool 可执行文件：
/// 1. `MKVTOOL_BIN` / `PGS_MKVTOOL_BIN` 显式覆盖（原样返回，交给运行期报错）；
/// 2. 可执行文件同级目录的 `mkvtool(.exe)` 与 target-triple Sidecar；
/// 3. 同级 `bin/` 目录中的平台相关文件名；
/// 4. 回退到 PATH 中的 `mkvtool` / `mkvtool.exe`。
pub fn resolve_mkvtool_bin(
    env: &HashMap<String, String>,
    exe_dir: &Path,
    target_triple: &str,
    file_exists: &dyn Fn(&Path) -> bool,
) -> PathBuf {
    if let Some(path) = mkvtool_bin_override(env) {
        return path;
    }

    let groups = mkvtool_name_groups(target_triple);
    if let Some(found) = scan_mkvtool_candidates(exe_dir, &groups, file_exists) {
        return found;
    }
    mkvtool_path_fallback(target_triple)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn defaults_match_node_config() {
        let limits = limits_from_map(&HashMap::new());
        assert_eq!(limits.max_ass_bytes, 10 * 1024 * 1024);
        assert_eq!(limits.max_queue_size, 5);
        assert_eq!(limits.max_concurrency, 1);
        assert_eq!(limits.job_timeout_ms, 600_000);
        assert_eq!(limits.job_ttl_ms, 3_600_000);
        assert_eq!(limits.metadata_ttl_ms, 86_400_000);
        assert_eq!(limits.max_terminal_jobs, 50);
    }

    #[test]
    fn clamps_invalid_env_values() {
        let limits = limits_from_map(&env(&[
            ("PGS_MAX_QUEUE", "999"),
            ("PGS_MAX_CONCURRENCY", "0"),
            ("PGS_JOB_TIMEOUT_MS", "10"),
            ("PGS_JOB_TTL_MS", "abc"),
        ]));
        assert_eq!(limits.max_queue_size, 5);
        assert_eq!(limits.max_concurrency, 1);
        assert_eq!(limits.job_timeout_ms, 600_000);
        assert_eq!(limits.job_ttl_ms, 3_600_000);
    }

    #[test]
    fn explicit_env_override_wins_even_if_missing() {
        let dir = Path::new("/srv/app");
        let resolved = resolve_mkvtool_bin(
            &env(&[("MKVTOOL_BIN", "  /opt/custom/mkvtool  ")]),
            dir,
            "x86_64-unknown-linux-gnu",
            &|_| false,
        );
        assert_eq!(resolved, PathBuf::from("/opt/custom/mkvtool"));

        let resolved = resolve_mkvtool_bin(
            &env(&[("PGS_MKVTOOL_BIN", "/legacy/mkvtool")]),
            dir,
            "x86_64-unknown-linux-gnu",
            &|_| false,
        );
        assert_eq!(resolved, PathBuf::from("/legacy/mkvtool"));
    }

    #[test]
    fn prefers_plain_sidecar_then_target_triple() {
        let dir = Path::new("/srv/app");
        let resolved = resolve_mkvtool_bin(&HashMap::new(), dir, "aarch64-apple-darwin", &|path| {
            path == Path::new("/srv/app/mkvtool-aarch64-apple-darwin")
        });
        assert_eq!(
            resolved,
            PathBuf::from("/srv/app/mkvtool-aarch64-apple-darwin")
        );

        let resolved =
            resolve_mkvtool_bin(&HashMap::new(), dir, "x86_64-pc-windows-msvc", &|path| {
                path == Path::new("/srv/app/mkvtool.exe")
            });
        assert_eq!(resolved, PathBuf::from("/srv/app/mkvtool.exe"));
    }

    #[test]
    fn falls_back_to_path_command() {
        assert_eq!(
            resolve_mkvtool_bin(
                &HashMap::new(),
                Path::new("/srv/app"),
                "x86_64-unknown-linux-gnu",
                &|_| false
            ),
            PathBuf::from("mkvtool")
        );
        assert_eq!(
            resolve_mkvtool_bin(
                &HashMap::new(),
                Path::new("/srv/app"),
                "x86_64-pc-windows-msvc",
                &|_| false
            ),
            PathBuf::from("mkvtool.exe")
        );
    }

    #[test]
    fn resolve_mkvtool_bin_now_rescans_dynamic_candidates() {
        let dir = tempfile::tempdir().unwrap();
        let config = PgsEngineConfig::from_map(
            &HashMap::new(),
            dir.path(),
            "x86_64-unknown-linux-gnu",
        );
        assert_eq!(config.resolve_mkvtool_bin_now(), PathBuf::from("mkvtool"));

        // 新放入同级目录：无需重建配置即可识别。
        let plain = dir.path().join("mkvtool-linux-amd64");
        std::fs::write(&plain, b"fake").unwrap();
        assert_eq!(config.resolve_mkvtool_bin_now(), plain);

        std::fs::remove_file(&plain).unwrap();
        assert_eq!(config.resolve_mkvtool_bin_now(), PathBuf::from("mkvtool"));

        // 新放入 bin/ 子目录同样实时生效。
        let nested_dir = dir.path().join("bin");
        std::fs::create_dir_all(&nested_dir).unwrap();
        let nested = nested_dir.join("mkvtool-linux-arm64");
        std::fs::write(&nested, b"fake").unwrap();
        assert_eq!(config.resolve_mkvtool_bin_now(), nested);

        // 删除后回退到 PATH 裸名。
        std::fs::remove_file(&nested).unwrap();
        assert_eq!(config.resolve_mkvtool_bin_now(), PathBuf::from("mkvtool"));
    }

    #[test]
    fn resolve_mkvtool_bin_now_prefers_override_and_keeps_fallback() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("bin")).unwrap();
        std::fs::write(dir.path().join("bin/mkvtool"), b"fake").unwrap();

        let config = PgsEngineConfig::from_map(
            &env(&[("MKVTOOL_BIN", " /custom/mkvtool ")]),
            dir.path(),
            "x86_64-unknown-linux-gnu",
        );
        assert_eq!(
            config.resolve_mkvtool_bin_now(),
            PathBuf::from("/custom/mkvtool")
        );

        let manual = PgsEngineConfig {
            enabled_engines: None,
            default_engine: None,
            mkvtool_bin: PathBuf::from("/manual/mkvtool"),
            extra_font_dirs: Vec::new(),
            exe_dir: None,
            mkvtool_bin_override: None,
            target_triple: "x86_64-unknown-linux-gnu".to_string(),
        };
        assert_eq!(
            manual.resolve_mkvtool_bin_now(),
            PathBuf::from("/manual/mkvtool")
        );
    }

    #[test]
    fn resolves_official_macos_release_names() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let exists = |path: &Path| path.is_file();

        let arm64 = bin_dir.join("mkvtool-osx-arm64");
        std::fs::write(&arm64, b"fake").unwrap();
        assert_eq!(
            resolve_mkvtool_bin(
                &HashMap::new(),
                dir.path(),
                "aarch64-apple-darwin",
                &exists
            ),
            arm64
        );

        std::fs::remove_file(&arm64).unwrap();
        let amd64 = bin_dir.join("mkvtool-osx-amd64");
        std::fs::write(&amd64, b"fake").unwrap();
        assert_eq!(
            resolve_mkvtool_bin(
                &HashMap::new(),
                dir.path(),
                "x86_64-apple-darwin",
                &exists
            ),
            amd64
        );
    }

    #[test]
    fn prefers_matching_architecture_when_both_release_files_exist() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let exists = |path: &Path| path.is_file();

        let mac_arm = bin_dir.join("mkvtool-osx-arm64");
        let mac_intel = bin_dir.join("mkvtool-osx-amd64");
        std::fs::write(&mac_arm, b"fake").unwrap();
        std::fs::write(&mac_intel, b"fake").unwrap();
        assert_eq!(
            resolve_mkvtool_bin(
                &HashMap::new(),
                dir.path(),
                "aarch64-apple-darwin",
                &exists
            ),
            mac_arm
        );
        assert_eq!(
            resolve_mkvtool_bin(
                &HashMap::new(),
                dir.path(),
                "x86_64-apple-darwin",
                &exists
            ),
            mac_intel
        );

        let win_arm = bin_dir.join("mkvtool-windows-arm64.exe");
        let win_x64 = bin_dir.join("mkvtool-windows-amd64.exe");
        std::fs::write(&win_arm, b"fake").unwrap();
        std::fs::write(&win_x64, b"fake").unwrap();
        assert_eq!(
            resolve_mkvtool_bin(
                &HashMap::new(),
                dir.path(),
                "aarch64-pc-windows-msvc",
                &exists
            ),
            win_arm
        );
        assert_eq!(
            resolve_mkvtool_bin(
                &HashMap::new(),
                dir.path(),
                "x86_64-pc-windows-msvc",
                &exists
            ),
            win_x64
        );
    }

    #[test]
    fn prefers_native_architecture_alias_over_other_architecture_official() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let other_official = bin_dir.join("mkvtool-osx-amd64");
        let native_alias = bin_dir.join("mkvtool-macos-arm64");
        std::fs::write(&other_official, b"fake").unwrap();
        std::fs::write(&native_alias, b"fake").unwrap();

        let config = PgsEngineConfig::from_map(
            &HashMap::new(),
            dir.path(),
            "aarch64-apple-darwin",
        );
        assert_eq!(config.resolve_mkvtool_bin_now(), native_alias);
    }

    #[test]
    fn finds_native_architecture_in_bin_before_other_architecture_in_exe_dir() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let other_arch = dir.path().join("mkvtool-osx-amd64");
        let native_arch = bin_dir.join("mkvtool-osx-arm64");
        std::fs::write(&other_arch, b"fake").unwrap();
        std::fs::write(&native_arch, b"fake").unwrap();

        let config = PgsEngineConfig::from_map(
            &HashMap::new(),
            dir.path(),
            "aarch64-apple-darwin",
        );
        assert_eq!(config.resolve_mkvtool_bin_now(), native_arch);
    }

    #[test]
    fn prefers_official_name_in_bin_over_alias_in_exe_dir() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let alias_in_exe_dir = dir.path().join("mkvtool-macos-arm64");
        let official_in_bin = bin_dir.join("mkvtool-osx-arm64");
        std::fs::write(&alias_in_exe_dir, b"fake").unwrap();
        std::fs::write(&official_in_bin, b"fake").unwrap();

        let config = PgsEngineConfig::from_map(
            &HashMap::new(),
            dir.path(),
            "aarch64-apple-darwin",
        );
        assert_eq!(config.resolve_mkvtool_bin_now(), official_in_bin);
    }

    #[test]
    fn resolves_windows_candidates_dynamically() {
        let dir = tempfile::tempdir().unwrap();
        let config = PgsEngineConfig::from_map(
            &HashMap::new(),
            dir.path(),
            "x86_64-pc-windows-msvc",
        );
        assert_eq!(
            config.resolve_mkvtool_bin_now(),
            PathBuf::from("mkvtool.exe")
        );

        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let exe = bin_dir.join("mkvtool-windows-amd64.exe");
        std::fs::write(&exe, b"fake").unwrap();
        assert_eq!(config.resolve_mkvtool_bin_now(), exe);

        std::fs::remove_file(&exe).unwrap();
        assert_eq!(
            config.resolve_mkvtool_bin_now(),
            PathBuf::from("mkvtool.exe")
        );
    }

    #[test]
    fn parses_enabled_engines_and_extra_font_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let font_a = dir.path().join("a");
        let font_b = dir.path().join("b");
        let joined = std::env::join_paths([font_a.clone(), font_b.clone()])
            .unwrap()
            .to_string_lossy()
            .to_string();
        let config = PgsEngineConfig::from_map(
            &env(&[
                ("PGS_ENABLED_ENGINES", "mkvtool, mkvtool ,nope"),
                ("PGS_DEFAULT_ENGINE", "mkvtool"),
                ("PGS_FONT_DIR", &joined),
            ]),
            dir.path(),
            "x86_64-unknown-linux-gnu",
        );
        assert_eq!(config.enabled_engines, Some(vec![PgsEngineId::Mkvtool]));
        assert_eq!(config.default_engine, Some(PgsEngineId::Mkvtool));
        assert_eq!(config.extra_font_dirs, vec![font_a, font_b]);
        assert!(config.is_enabled(PgsEngineId::Mkvtool));
        assert!(!config.is_enabled(PgsEngineId::Ass2bdnxml));
    }
}
