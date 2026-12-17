//! mkvtool 引擎探测与调用。
//!
//! 与 Node 版 `src/lib/pgs/engines/{common,mkvtool,registry}.ts` 对齐：
//! - argv 全部来自白名单，`shell: false`，绝不把用户输入拼进命令行；
//! - stdout/stderr 只保留末尾 64KB，失败详情去 ANSI、脱敏临时目录、只留末尾 12 行；
//! - 取消/超时先优雅终止，3 秒后强杀整棵进程树；
//! - 产物必须通过 PGS 魔数（`PG`）校验后才改名为 `output.sup`；
//! - 桌面版仅支持 `mkvtool` 引擎。

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use regex::Regex;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::watch;

use crate::paths::AppPaths;

use super::config::PgsEngineConfig;
use super::fonts::{get_pgs_font_catalog, PgsFsGate};
use super::process_win::ProcessTree;
use super::types::{
    PgsCapabilities, PgsEngineCapability, PgsEngineId, PgsEngineReasonCode, PgsFps, PgsLimits,
    PgsResolution, PGS_FPS, PGS_RESOLUTIONS,
};

pub const MAX_CAPTURE_BYTES: usize = 64 * 1024;
const MAX_DETAIL_BYTES: usize = 800;
const MAX_DETAIL_LINES: usize = 12;
const PROBE_TIMEOUT_MS: u64 = 5_000;
const SIGKILL_DELAY: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PgsEngineErrorCode {
    EngineNotFound,
    EngineSpawnFailed,
    EngineFailed,
    EngineTimeout,
    EngineCancelled,
    EngineOutputMissing,
    EngineOutputInvalid,
}

impl PgsEngineErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            PgsEngineErrorCode::EngineNotFound => "ENGINE_NOT_FOUND",
            PgsEngineErrorCode::EngineSpawnFailed => "ENGINE_SPAWN_FAILED",
            PgsEngineErrorCode::EngineFailed => "ENGINE_FAILED",
            PgsEngineErrorCode::EngineTimeout => "ENGINE_TIMEOUT",
            PgsEngineErrorCode::EngineCancelled => "ENGINE_CANCELLED",
            PgsEngineErrorCode::EngineOutputMissing => "ENGINE_OUTPUT_MISSING",
            PgsEngineErrorCode::EngineOutputInvalid => "ENGINE_OUTPUT_INVALID",
        }
    }
}

#[derive(Debug, Clone)]
pub struct PgsEngineError {
    pub code: PgsEngineErrorCode,
    pub message: String,
    /// 已脱敏的简短细节（只取 stderr/stdout 尾部若干行，不含字幕正文）。
    pub detail: Option<String>,
}

impl PgsEngineError {
    pub fn new(code: PgsEngineErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: None,
        }
    }

    pub fn with_detail(
        code: PgsEngineErrorCode,
        message: impl Into<String>,
        detail: Option<String>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            detail,
        }
    }
}

impl std::fmt::Display for PgsEngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}（{}）", self.message, self.code.as_str())
    }
}

impl std::error::Error for PgsEngineError {}

#[derive(Debug, Clone, Default)]
pub struct EngineProbeResult {
    pub available: bool,
    pub version: Option<String>,
    pub reason: Option<String>,
    pub reason_code: Option<PgsEngineReasonCode>,
    pub reason_detail: Option<String>,
}

#[derive(Clone)]
pub struct EngineRenderRequest {
    pub ass_path: PathBuf,
    pub work_dir: PathBuf,
    pub font_dir: PathBuf,
    pub resolution: PgsResolution,
    pub fps: PgsFps,
    pub timeout_ms: u64,
    pub cancel: Option<watch::Receiver<bool>>,
    pub bin: PathBuf,
    pub fs_gate: Option<Arc<PgsFsGate>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineRenderResult {
    pub output_path: PathBuf,
    pub size_bytes: u64,
}

pub struct RunProcessOptions {
    pub cwd: Option<PathBuf>,
    pub timeout: Duration,
    pub cancel: Option<watch::Receiver<bool>>,
}

#[derive(Debug, Clone, Default)]
pub struct RunProcessOutput {
    pub stdout: String,
    pub stderr: String,
}

fn ansi_regexes() -> &'static (Regex, Regex) {
    static RE: OnceLock<(Regex, Regex)> = OnceLock::new();
    RE.get_or_init(|| {
        (
            // OSC: ESC ] ... BEL / ESC \
            Regex::new(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)").expect("valid osc regex"),
            // CSI: ESC [ ... 终止字母
            Regex::new(r"\x1b\[[0-9;]*[A-Za-z]").expect("valid csi regex"),
        )
    })
}

fn workdir_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(?:[A-Za-z]:)?[\\/][^\s"'<>]*(?:subtitle-pipeline-pgs-\d+|pgs-tmp)(?:[\\/][^\s"'<>]*)*"#,
        )
        .expect("valid workdir regex")
    })
}

/// 引擎失败详情：统一换行 → 去 ANSI/OSC → 脱敏临时目录 → 只保留末尾若干行。
pub fn sanitize_detail(text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    let (osc, csi) = ansi_regexes();
    let flat = text.replace("\r\n", "\n").replace('\r', "\n");
    let without_osc = osc.replace_all(&flat, "").into_owned();
    let stripped = csi.replace_all(&without_osc, "");

    let redacted = workdir_regex().replace_all(&stripped, |caps: &regex::Captures| {
        let matched = caps.get(0).map(|item| item.as_str()).unwrap_or("");
        let parts: Vec<&str> = matched
            .split(['/', '\\'])
            .filter(|part| !part.is_empty())
            .collect();
        match parts.last() {
            Some(last) if !last.starts_with("subtitle-pipeline-pgs-") && *last != "pgs-tmp" => {
                format!("<workdir>/{last}")
            }
            _ => "<workdir>".to_string(),
        }
    });

    if redacted.trim().is_empty() {
        return None;
    }

    let lines: Vec<&str> = redacted
        .split('\n')
        .map(str::trim_end)
        .filter(|line| !line.trim().is_empty())
        .collect();
    let start = lines.len().saturating_sub(MAX_DETAIL_LINES);
    let tail = lines[start..].join("\n");
    if tail.is_empty() {
        return None;
    }
    Some(truncate_tail_bytes(&tail, MAX_DETAIL_BYTES))
}

fn truncate_tail_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

/// 合并 stdout / stderr：两者都可能承载真实报错，stdout 放最后，
/// 让「取最后一条有效日志」优先命中真实错误。
fn combine_failure_detail(stdout: &str, stderr: &str) -> Option<String> {
    let parts: Vec<String> = [sanitize_detail(stderr), sanitize_detail(stdout)]
        .into_iter()
        .flatten()
        .collect();
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join("\n");
    Some(truncate_tail_bytes(&joined, MAX_DETAIL_BYTES))
}

fn append_tail(current: &mut Vec<u8>, chunk: &[u8]) {
    current.extend_from_slice(chunk);
    if current.len() > MAX_CAPTURE_BYTES {
        let overflow = current.len() - MAX_CAPTURE_BYTES;
        current.drain(..overflow);
    }
}

async fn read_tail<R: AsyncRead + Unpin>(mut reader: R) -> Vec<u8> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(read) => append_tail(&mut buffer, &chunk[..read]),
            Err(_) => break,
        }
    }
    buffer
}

async fn wait_for_cancel(mut receiver: watch::Receiver<bool>) {
    if *receiver.borrow() {
        return;
    }
    while receiver.changed().await.is_ok() {
        if *receiver.borrow() {
            return;
        }
    }
}

enum StopReason {
    Timeout,
    Cancelled,
}

fn spawn_error(error: std::io::Error) -> PgsEngineError {
    if error.kind() == std::io::ErrorKind::NotFound {
        PgsEngineError::new(
            PgsEngineErrorCode::EngineNotFound,
            "未找到渲染引擎可执行文件",
        )
    } else {
        PgsEngineError::new(
            PgsEngineErrorCode::EngineSpawnFailed,
            format!("启动渲染引擎失败：{error}"),
        )
    }
}

/// 运行 CLI 引擎：严格 argv、无 shell、超时/取消终止整棵进程树。
pub async fn run_process(
    bin: &Path,
    args: &[OsString],
    options: RunProcessOptions,
) -> Result<RunProcessOutput, PgsEngineError> {
    if options
        .cancel
        .as_ref()
        .map(|receiver| *receiver.borrow())
        .unwrap_or(false)
    {
        return Err(PgsEngineError::new(
            PgsEngineErrorCode::EngineCancelled,
            "渲染任务已取消",
        ));
    }

    let mut command = Command::new(bin);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = &options.cwd {
        command.current_dir(cwd);
    }

    #[cfg(unix)]
    {
        // 独立进程组：取消时可以向整棵进程树发信号。
        unsafe {
            command.pre_exec(|| {
                libc::setpgid(0, 0);
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        // 不弹出控制台窗口；真实桌面应用不应闪黑框。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command.spawn().map_err(spawn_error)?;
    let tree = ProcessTree::attach(child.id());

    let stdout_task = child
        .stdout
        .take()
        .map(|stdout| tokio::spawn(read_tail(stdout)));
    let stderr_task = child
        .stderr
        .take()
        .map(|stderr| tokio::spawn(read_tail(stderr)));

    let cancel_receiver = options.cancel;
    let cancel_future = async move {
        match cancel_receiver {
            Some(receiver) => wait_for_cancel(receiver).await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(cancel_future);

    let sleep = tokio::time::sleep(options.timeout);
    tokio::pin!(sleep);

    let mut stop_reason: Option<StopReason> = None;
    let wait_result = tokio::select! {
        result = child.wait() => Some(result),
        _ = &mut sleep => {
            stop_reason = Some(StopReason::Timeout);
            None
        }
        _ = &mut cancel_future => {
            stop_reason = Some(StopReason::Cancelled);
            None
        }
    };

    if stop_reason.is_some() {
        tree.terminate();
        // 宽限 3 秒等待进程真正退出，随后强杀整个进程组。
        match tokio::time::timeout(SIGKILL_DELAY, child.wait()).await {
            Ok(_) => {}
            Err(_) => {
                tree.kill();
                let _ = child.wait().await;
            }
        }
    }

    let stdout_bytes = match stdout_task {
        Some(task) => tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .ok()
            .and_then(|result| result.ok())
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let stderr_bytes = match stderr_task {
        Some(task) => tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .ok()
            .and_then(|result| result.ok())
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();

    if let Some(reason) = stop_reason {
        let detail = combine_failure_detail(&stdout, &stderr);
        return Err(match reason {
            StopReason::Timeout => {
                PgsEngineError::with_detail(PgsEngineErrorCode::EngineTimeout, "渲染超时", detail)
            }
            StopReason::Cancelled => PgsEngineError::with_detail(
                PgsEngineErrorCode::EngineCancelled,
                "渲染任务已取消",
                detail,
            ),
        });
    }

    let status = match wait_result {
        Some(Ok(status)) => status,
        Some(Err(error)) => {
            return Err(PgsEngineError::new(
                PgsEngineErrorCode::EngineFailed,
                format!("等待渲染引擎退出失败：{error}"),
            ))
        }
        None => {
            return Err(PgsEngineError::new(
                PgsEngineErrorCode::EngineFailed,
                "渲染引擎状态未知",
            ))
        }
    };

    if status.success() {
        return Ok(RunProcessOutput { stdout, stderr });
    }

    Err(PgsEngineError::with_detail(
        PgsEngineErrorCode::EngineFailed,
        "渲染引擎执行失败",
        combine_failure_detail(&stdout, &stderr),
    ))
}

/// 探测 mkvtool：只运行 `version`，不接触用户字幕。
pub async fn probe_mkvtool(bin: &Path) -> EngineProbeResult {
    let result = run_process(
        bin,
        &[OsString::from("version")],
        RunProcessOptions {
            cwd: None,
            timeout: Duration::from_millis(PROBE_TIMEOUT_MS),
            cancel: None,
        },
    )
    .await;

    match result {
        Ok(output) => {
            let version = version_regex()
                .captures(&output.stdout)
                .and_then(|captures| captures.get(1))
                .map(|item| item.as_str().to_string());
            EngineProbeResult {
                available: true,
                version,
                ..EngineProbeResult::default()
            }
        }
        Err(error) => match error.code {
            PgsEngineErrorCode::EngineNotFound => EngineProbeResult {
                available: false,
                reason_code: Some(PgsEngineReasonCode::NotFound),
                reason: Some("未找到 mkvtool 可执行文件".to_string()),
                ..EngineProbeResult::default()
            },
            PgsEngineErrorCode::EngineTimeout => EngineProbeResult {
                available: false,
                reason_code: Some(PgsEngineReasonCode::Timeout),
                reason: Some("探测 mkvtool 超时".to_string()),
                reason_detail: error.detail,
                ..EngineProbeResult::default()
            },
            PgsEngineErrorCode::EngineSpawnFailed | PgsEngineErrorCode::EngineFailed => {
                EngineProbeResult {
                    available: false,
                    reason_code: Some(PgsEngineReasonCode::ExecFailed),
                    reason: Some("mkvtool 运行出错".to_string()),
                    reason_detail: error.detail.or(Some(error.message)),
                    ..EngineProbeResult::default()
                }
            }
            _ => EngineProbeResult {
                available: false,
                reason_code: Some(PgsEngineReasonCode::ExecFailed),
                reason: Some(error.message.clone()),
                reason_detail: error.detail,
                ..EngineProbeResult::default()
            },
        },
    }
}

fn version_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"v(\d+\.\d+\.\d+)").expect("valid version regex"))
}

/// 纯函数：argv 全部来自白名单。
pub fn build_mkvtool_args(
    ass_path: &Path,
    font_dir: &Path,
    cache_dir: &Path,
    resolution: PgsResolution,
    fps: PgsFps,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = Vec::with_capacity(16);
    args.push(OsString::from("s"));
    args.push(ass_path.as_os_str().to_os_string());
    args.push(OsString::from("-f"));
    args.push(font_dir.as_os_str().to_os_string());
    args.push(OsString::from("--enable-pgs-output"));
    args.push(OsString::from("--resolution"));
    args.push(OsString::from(resolution.mkvtool_arg()));
    args.push(OsString::from("--framerate"));
    args.push(OsString::from(fps.as_str()));
    args.push(OsString::from("--font-cache-dir"));
    args.push(cache_dir.as_os_str().to_os_string());
    args.push(OsString::from("--no-font-check"));
    args
}

/// 校验产物确实是 PGS（`0x50 0x47` = "PG"）。
pub fn assert_pgs_magic(file_path: &Path) -> Result<(), PgsEngineError> {
    use std::io::Read;
    let mut file = std::fs::File::open(file_path).map_err(|_| {
        PgsEngineError::new(
            PgsEngineErrorCode::EngineOutputMissing,
            "渲染引擎未生成输出文件",
        )
    })?;
    let mut header = [0u8; 2];
    let read = file.read(&mut header).unwrap_or(0);
    if read < 2 || header[0] != 0x50 || header[1] != 0x47 {
        return Err(PgsEngineError::new(
            PgsEngineErrorCode::EngineOutputInvalid,
            "渲染产物不是合法的 PGS 字幕",
        ));
    }
    Ok(())
}

/// 跨文件系统 rename 会失败，此时退化为 copy + remove。
pub fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    std::fs::copy(from, to)?;
    let _ = std::fs::remove_file(from);
    Ok(())
}

/// 渲染 ASS → PGS，并返回已校验的 `output.sup`。
pub async fn render_with_mkvtool(
    request: EngineRenderRequest,
) -> Result<EngineRenderResult, PgsEngineError> {
    let cache_dir = request.work_dir.join("font-cache");
    {
        let _fs_guard = match request.fs_gate.as_deref() {
            Some(gate) => match gate.enter() {
                Some(guard) => Some(guard),
                None => {
                    return Err(PgsEngineError::new(
                        PgsEngineErrorCode::EngineCancelled,
                        "应用正在退出，渲染任务已取消",
                    ));
                }
            },
            None => None,
        };
        std::fs::create_dir_all(&cache_dir).map_err(|error| {
            PgsEngineError::new(
                PgsEngineErrorCode::EngineSpawnFailed,
                format!("创建字体缓存目录失败：{error}"),
            )
        })?;
    }

    if request.fs_gate.as_deref().is_some_and(PgsFsGate::is_shutting_down) {
        return Err(PgsEngineError::new(
            PgsEngineErrorCode::EngineCancelled,
            "应用正在退出，渲染任务已取消",
        ));
    }

    let args = build_mkvtool_args(
        &request.ass_path,
        &request.font_dir,
        &cache_dir,
        request.resolution,
        request.fps,
    );
    run_process(
        &request.bin,
        &args,
        RunProcessOptions {
            cwd: Some(request.work_dir.clone()),
            timeout: Duration::from_millis(request.timeout_ms),
            cancel: request.cancel.clone(),
        },
    )
    .await?;

    // mkvtool 以“输入同名 + .pgs”落到输入文件旁。
    let stem = request
        .ass_path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("input");
    let produced = request.work_dir.join(format!("{stem}.pgs"));
    let output_path = request.work_dir.join("output.sup");
    let size_bytes = {
        let _fs_guard = match request.fs_gate.as_deref() {
            Some(gate) => match gate.enter() {
                Some(guard) => Some(guard),
                None => {
                    return Err(PgsEngineError::new(
                        PgsEngineErrorCode::EngineCancelled,
                        "应用正在退出，渲染任务已取消",
                    ));
                }
            },
            None => None,
        };
        assert_pgs_magic(&produced)?;
        move_file(&produced, &output_path).map_err(|error| {
            PgsEngineError::new(
                PgsEngineErrorCode::EngineOutputMissing,
                format!("移动渲染产物失败：{error}"),
            )
        })?;
        std::fs::metadata(&output_path)
            .map(|metadata| metadata.len())
            .unwrap_or(0)
    };
    Ok(EngineRenderResult {
        output_path,
        size_bytes,
    })
}

/// 探测引擎能力。字体扫描放在阻塞线程池，避免几十 MB 的中文字体阻塞 async runtime。
pub async fn detect_capabilities(
    config: &PgsEngineConfig,
    paths: &AppPaths,
    limits: &PgsLimits,
) -> PgsCapabilities {
    let enabled = config.is_enabled(PgsEngineId::Mkvtool);
    let probe = if enabled {
        let bin = config.resolve_mkvtool_bin_now();
        Some(probe_mkvtool(&bin).await)
    } else {
        None
    };

    let paths_clone = paths.clone();
    let extra_dirs = config.extra_font_dirs.clone();
    let catalog =
        tokio::task::spawn_blocking(move || get_pgs_font_catalog(&paths_clone, &extra_dirs))
            .await
            .ok();

    let engine = match probe {
        Some(probe) => PgsEngineCapability {
            id: PgsEngineId::Mkvtool,
            label: PgsEngineId::Mkvtool.label().to_string(),
            available: probe.available,
            version: probe.version,
            reason: probe.reason,
            reason_code: probe.reason_code,
            reason_detail: probe.reason_detail,
            supported_resolutions: PGS_RESOLUTIONS.to_vec(),
            supported_fps: PGS_FPS.to_vec(),
        },
        None => PgsEngineCapability {
            id: PgsEngineId::Mkvtool,
            label: PgsEngineId::Mkvtool.label().to_string(),
            available: false,
            version: None,
            reason: Some("已通过 PGS_ENABLED_ENGINES 禁用".to_string()),
            reason_code: Some(PgsEngineReasonCode::Disabled),
            reason_detail: None,
            supported_resolutions: PGS_RESOLUTIONS.to_vec(),
            supported_fps: PGS_FPS.to_vec(),
        },
    };

    let available = engine.available;
    let default_engine = match config.default_engine {
        Some(id) if id == PgsEngineId::Mkvtool && available => Some(id),
        Some(_) => None,
        None if available => Some(PgsEngineId::Mkvtool),
        None => None,
    };

    let fonts = catalog
        .as_ref()
        .map(|catalog| crate::pgs::types::PgsFontCounts {
            builtin_count: catalog.counts.builtin_count,
            custom_count: catalog.counts.custom_count,
            total_count: catalog.counts.total_count,
        })
        .unwrap_or_default();

    PgsCapabilities {
        available,
        default_engine,
        engines: vec![engine],
        // 预检能力只取决于服务端能否解析 ASS 并比对字体池，与字体目录是否为空无关。
        font_check_available: catalog.is_some(),
        fonts,
        limits: limits.clone(),
    }
}

/// 供测试与日志使用的错误码映射。
pub fn error_code_map() -> HashMap<&'static str, u16> {
    HashMap::from([
        ("ENGINE_NOT_FOUND", 503),
        ("ENGINE_SPAWN_FAILED", 503),
        ("ENGINE_FAILED", 500),
        ("ENGINE_TIMEOUT", 504),
        ("ENGINE_CANCELLED", 499),
        ("ENGINE_OUTPUT_MISSING", 500),
        ("ENGINE_OUTPUT_INVALID", 500),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    fn sh(script: &str) -> Vec<OsString> {
        vec![OsString::from("-c"), OsString::from(script)]
    }

    #[test]
    fn maps_resolutions_and_fps_to_whitelisted_args() {
        let args = build_mkvtool_args(
            Path::new("/tmp/a.ass"),
            Path::new("/tmp/fonts"),
            Path::new("/tmp/cache"),
            PgsResolution::P3840x2160,
            PgsFps::F59_94,
        );
        let strings: Vec<String> = args
            .iter()
            .map(|item| item.to_string_lossy().to_string())
            .collect();
        assert_eq!(strings[0], "s");
        assert_eq!(strings[1], "/tmp/a.ass");
        assert_eq!(strings[2], "-f");
        assert_eq!(strings[3], "/tmp/fonts");
        assert!(strings.contains(&"--enable-pgs-output".to_string()));
        assert!(strings.contains(&"--no-font-check".to_string()));
        assert_eq!(
            strings[strings.iter().position(|v| v == "--resolution").unwrap() + 1],
            "2160p"
        );
        assert_eq!(
            strings[strings.iter().position(|v| v == "--framerate").unwrap() + 1],
            "59.94"
        );
        assert_eq!(
            strings[strings
                .iter()
                .position(|v| v == "--font-cache-dir")
                .unwrap()
                + 1],
            "/tmp/cache"
        );
    }

    #[test]
    fn sanitizes_ansi_and_redacts_workdir() {
        let raw = "warning \u{1b}[31mred\u{1b}[0m\r\n/tmp/subtitle-pipeline-pgs-4242/job-1/input.ass: Failed to parse the ass file\rprogress 99%\r";
        let detail = sanitize_detail(raw).expect("detail");
        assert!(detail.contains("<workdir>/input.ass"));
        assert!(detail.contains("Failed to parse the ass file"));
        assert!(!detail.contains("subtitle-pipeline-pgs-4242"));
        assert!(!detail.contains('\r'));
        assert!(!detail.contains('\u{1b}'));
    }

    #[test]
    fn sanitize_keeps_only_tail_lines_and_bytes() {
        let mut text = String::new();
        for index in 0..40 {
            text.push_str(&format!("line-{index}-{}\n", "x".repeat(100)));
        }
        let detail = sanitize_detail(&text).expect("detail");
        assert!(detail.len() <= MAX_DETAIL_BYTES);
        assert!(detail.contains("line-39"));
        assert!(!detail.contains("line-0-"));
    }

    #[tokio::test]
    async fn nonzero_exit_reports_engine_failed_with_detail() {
        let error = run_process(
            Path::new("/bin/sh"),
            &sh(
                "echo 'warning: cache miss' >&2; echo 'Missing the font: \"Arial Narrow\"'; exit 2",
            ),
            RunProcessOptions {
                cwd: None,
                timeout: Duration::from_secs(10),
                cancel: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, PgsEngineErrorCode::EngineFailed);
        let detail = error.detail.expect("detail");
        assert!(detail.contains("cache miss"));
        assert!(detail.contains("Missing the font"));
    }

    #[tokio::test]
    async fn output_capture_keeps_tail_not_head() {
        let error = run_process(
            Path::new("/bin/sh"),
            &sh("printf 'HEAD_MARKER_99\\n'; head -c 70000 /dev/zero | tr '\\0' x; printf '\\nTAIL_MARKER_42\\n'; exit 1"),
            RunProcessOptions {
                cwd: None,
                timeout: Duration::from_secs(10),
                cancel: None,
            },
        )
        .await
        .unwrap_err();
        let detail = error.detail.expect("detail");
        assert!(detail.contains("TAIL_MARKER_42"));
        assert!(!detail.contains("HEAD_MARKER_99"));
        assert!(detail.len() <= MAX_DETAIL_BYTES);
    }

    #[tokio::test]
    async fn missing_binary_maps_to_not_found() {
        let error = run_process(
            Path::new("/definitely/missing/mkvtool"),
            &[],
            RunProcessOptions {
                cwd: None,
                timeout: Duration::from_secs(2),
                cancel: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, PgsEngineErrorCode::EngineNotFound);
    }

    #[tokio::test]
    async fn timeout_terminates_process_tree() {
        let started = std::time::Instant::now();
        let error = run_process(
            Path::new("/bin/sh"),
            &sh("sleep 30"),
            RunProcessOptions {
                cwd: None,
                timeout: Duration::from_millis(150),
                cancel: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, PgsEngineErrorCode::EngineTimeout);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn cancellation_stops_running_process() {
        let (sender, receiver) = watch::channel(false);
        let handle = tokio::spawn(async move {
            run_process(
                Path::new("/bin/sh"),
                &sh("sleep 30"),
                RunProcessOptions {
                    cwd: None,
                    timeout: Duration::from_secs(30),
                    cancel: Some(receiver),
                },
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        sender.send(true).unwrap();
        let error = handle.await.unwrap().unwrap_err();
        assert_eq!(error.code, PgsEngineErrorCode::EngineCancelled);
    }

    #[test]
    fn validates_pgs_magic() {
        let dir = tempfile::tempdir().unwrap();
        let valid = dir.path().join("valid.sup");
        std::fs::write(&valid, [0x50u8, 0x47, 0x00, 0x01]).unwrap();
        assert!(assert_pgs_magic(&valid).is_ok());

        let invalid = dir.path().join("invalid.sup");
        std::fs::write(&invalid, b"NOTPGS").unwrap();
        assert_eq!(
            assert_pgs_magic(&invalid).unwrap_err().code,
            PgsEngineErrorCode::EngineOutputInvalid
        );

        assert_eq!(
            assert_pgs_magic(&dir.path().join("missing.sup"))
                .unwrap_err()
                .code,
            PgsEngineErrorCode::EngineOutputMissing
        );
    }

    #[tokio::test]
    async fn probes_version_from_executable() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("mkvtool");
        std::fs::write(
            &script,
            "#!/bin/sh\nif [ \"$1\" = version ]; then echo 'MKV Tool v5.6.4 linux/amd64'; exit 0; fi\nexit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let probe = probe_mkvtool(&script).await;
        assert!(probe.available);
        assert_eq!(probe.version.as_deref(), Some("5.6.4"));
    }

    #[tokio::test]
    async fn renders_and_renames_pgs_output() {
        let dir = tempfile::tempdir().unwrap();
        let work_dir = dir.path().join("job");
        std::fs::create_dir_all(&work_dir).unwrap();
        let ass_path = work_dir.join("input.ass");
        std::fs::write(&ass_path, "[Script Info]\n[Events]\n").unwrap();

        let script = dir.path().join("mkvtool");
        std::fs::write(
            &script,
            "#!/bin/sh\nout=\"${2%.ass}.pgs\"\nprintf 'PG\\000\\001' > \"$out\"\nexit 0\n",
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let result = render_with_mkvtool(EngineRenderRequest {
            ass_path: ass_path.clone(),
            work_dir: work_dir.clone(),
            font_dir: work_dir.join("fonts"),
            resolution: PgsResolution::P1920x1080,
            fps: PgsFps::F23_976,
            timeout_ms: 10_000,
            cancel: None,
            bin: script,
            fs_gate: None,
        })
        .await
        .expect("render");
        assert_eq!(result.output_path, work_dir.join("output.sup"));
        assert_eq!(result.size_bytes, 4);
        assert!(!work_dir.join("input.pgs").exists());
        assert_eq!(
            std::fs::read(result.output_path).unwrap(),
            vec![0x50, 0x47, 0x00, 0x01]
        );
    }
}
