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
        Self {
            enabled_engines,
            default_engine,
            mkvtool_bin: resolve_mkvtool_bin(env, exe_dir, target_triple, &exists),
            extra_font_dirs,
        }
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

fn mkvtool_names(target_triple: &str) -> Vec<String> {
    let windows = target_triple.contains("windows") || cfg!(windows);
    let mut names = Vec::new();
    if windows {
        names.push("mkvtool.exe".to_string());
        if !target_triple.is_empty() {
            names.push(format!("mkvtool-{target_triple}.exe"));
        }
        names.push("mkvtool-windows-amd64.exe".to_string());
        names.push("mkvtool-windows-arm64.exe".to_string());
    } else {
        names.push("mkvtool".to_string());
        if !target_triple.is_empty() {
            names.push(format!("mkvtool-{target_triple}"));
        }
        names.push("mkvtool-linux-amd64".to_string());
        names.push("mkvtool-linux-arm64".to_string());
        names.push("mkvtool-macos-amd64".to_string());
        names.push("mkvtool-macos-arm64".to_string());
    }
    names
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
    for key in ["MKVTOOL_BIN", "PGS_MKVTOOL_BIN"] {
        if let Some(value) = env.get(key).map(|value| value.trim()) {
            if !value.is_empty() {
                return PathBuf::from(value);
            }
        }
    }

    let names = mkvtool_names(target_triple);
    for name in &names {
        let candidate = exe_dir.join(name);
        if file_exists(&candidate) {
            return candidate;
        }
    }
    for name in &names {
        let candidate = exe_dir.join("bin").join(name);
        if file_exists(&candidate) {
            return candidate;
        }
    }

    if target_triple.contains("windows") || cfg!(windows) {
        PathBuf::from("mkvtool.exe")
    } else {
        PathBuf::from("mkvtool")
    }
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
