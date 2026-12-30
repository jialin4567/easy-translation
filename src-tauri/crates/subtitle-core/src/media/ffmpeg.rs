//! FFmpeg/FFprobe 运行期热探测与视频元数据探测。
//!
//! 所有探测都在调用时实时进行，不缓存失效结果；用户运行期把
//! `ffmpeg`/`ffprobe` 放入程序目录或 `bin/` 后可立即识别。

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Child;
use tokio::sync::oneshot;

use crate::pgs::{PgsFps, PgsResolution, PGS_FPS, PGS_RESOLUTIONS};

/// MCP 媒体探测的默认超时时间。
pub const MCP_VIDEO_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
/// MCP 探测允许的 ffprobe stdout 上限。
pub const MAX_FFPROBE_STDOUT_BYTES: usize = 512 * 1024;
/// MCP 探测允许的 ffprobe stderr 上限。
pub const MAX_FFPROBE_STDERR_BYTES: usize = 64 * 1024;

/// 媒体处理相关错误。
#[derive(Debug, thiserror::Error)]
pub enum MediaError {
    #[error("视频路径不合法: {0}")]
    InvalidPath(String),
    #[error("视频文件不存在: {0}")]
    FileNotFound(String),
    #[error("{0}")]
    FfmpegRequired(String),
    #[error("媒体探测失败: {0}")]
    ProbeFailed(String),
    #[error("IO 错误: {0}")]
    Io(#[from] std::io::Error),
}

impl MediaError {
    /// 稳定的机器可读错误码，便于前端/API 映射。
    pub fn code(&self) -> &'static str {
        match self {
            MediaError::InvalidPath(_) => "invalid_path",
            MediaError::FileNotFound(_) => "file_not_found",
            MediaError::FfmpegRequired(_) => "ffmpeg_required",
            MediaError::ProbeFailed(_) => "probe_failed",
            MediaError::Io(_) => "io_error",
        }
    }
}

/// 运行期解析到的 FFmpeg/FFprobe 可执行文件路径。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FfmpegTools {
    pub ffmpeg_bin: Option<PathBuf>,
    pub ffprobe_bin: Option<PathBuf>,
}

/// 当前环境对外暴露的媒体能力快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaCapabilities {
    pub ffmpeg_available: bool,
    pub ffprobe_available: bool,
    pub ffmpeg_path: Option<String>,
    pub ffprobe_path: Option<String>,
    /// 重封装/转码能力依赖 `ffmpeg`。
    pub remux_transcode_supported: bool,
}

impl FfmpegTools {
    /// 实时扫描环境变量、程序目录、`bin/` 与系统 `PATH`。
    pub fn detect() -> Self {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf));
        Self::detect_with(exe_dir.as_deref())
    }

    fn detect_with(exe_dir: Option<&Path>) -> Self {
        let mut ffmpeg_bin = env_binary("FFMPEG_BIN");
        let mut ffprobe_bin = env_binary("FFPROBE_BIN");

        if let Some(dir) = exe_dir {
            let dirs = [dir.to_path_buf(), dir.join("bin")];
            if ffmpeg_bin.is_none() {
                ffmpeg_bin = find_binary_in_dirs(&dirs, "ffmpeg");
            }
            if ffprobe_bin.is_none() {
                ffprobe_bin = find_binary_in_dirs(&dirs, "ffprobe");
            }
        }

        // 找到其中一个时，检查其同目录下的搭档二进制。
        if ffprobe_bin.is_none() {
            if let Some(parent) = ffmpeg_bin.as_deref().and_then(Path::parent) {
                ffprobe_bin = find_binary_in_dir(parent, "ffprobe");
            }
        }
        if ffmpeg_bin.is_none() {
            if let Some(parent) = ffprobe_bin.as_deref().and_then(Path::parent) {
                ffmpeg_bin = find_binary_in_dir(parent, "ffmpeg");
            }
        }

        if ffmpeg_bin.is_none() {
            ffmpeg_bin = find_binary_in_path("ffmpeg");
        }
        if ffprobe_bin.is_none() {
            ffprobe_bin = find_binary_in_path("ffprobe");
        }

        Self {
            ffmpeg_bin,
            ffprobe_bin,
        }
    }

    /// 生成当前工具探测结果的媒体能力快照。
    pub fn capabilities(&self) -> MediaCapabilities {
        MediaCapabilities {
            ffmpeg_available: self.ffmpeg_bin.is_some(),
            ffprobe_available: self.ffprobe_bin.is_some(),
            ffmpeg_path: self
                .ffmpeg_bin
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            ffprobe_path: self
                .ffprobe_bin
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            remux_transcode_supported: self.ffmpeg_bin.is_some(),
        }
    }
}

fn env_binary(key: &str) -> Option<PathBuf> {
    let raw = std::env::var_os(key)?;
    if raw.is_empty() {
        return None;
    }
    let path = PathBuf::from(raw);
    path.is_file().then_some(path)
}

fn candidate_names(base: &str) -> Vec<String> {
    let exe = if cfg!(windows) { ".exe" } else { "" };
    let (native_arch, other_arch) = if cfg!(target_arch = "aarch64") {
        ("arm64", "amd64")
    } else {
        ("amd64", "arm64")
    };

    let mut names = vec![format!("{base}{exe}")];
    #[cfg(windows)]
    {
        names.push(format!("{base}-windows-{native_arch}.exe"));
        names.push(format!("{base}-windows-{other_arch}.exe"));
    }
    #[cfg(target_os = "macos")]
    {
        names.push(format!("{base}-osx-{native_arch}"));
        names.push(format!("{base}-osx-{other_arch}"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        names.push(format!("{base}-linux-{native_arch}"));
        names.push(format!("{base}-linux-{other_arch}"));
    }
    names
}

fn find_binary_in_dir(dir: &Path, base: &str) -> Option<PathBuf> {
    for name in candidate_names(base) {
        let candidate = dir.join(&name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn find_binary_in_dirs(dirs: &[PathBuf], base: &str) -> Option<PathBuf> {
    // 候选名按优先级逐个检查：通用名在 bin/ 中也优先于别名。
    for name in candidate_names(base) {
        for dir in dirs {
            let candidate = dir.join(&name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn path_command_names(base: &str) -> Vec<OsString> {
    if cfg!(windows) {
        vec![
            OsString::from(format!("{base}.exe")),
            OsString::from(format!("{base}.cmd")),
            OsString::from(format!("{base}.bat")),
        ]
    } else {
        vec![OsString::from(base)]
    }
}

fn find_binary_in_path(base: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in path_command_names(base) {
            let candidate = dir.join(&name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 统一配置同步子进程：关闭 stdin，Windows 下不弹出控制台窗口。
pub fn configure_std_command(cmd: &mut Command) {
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

/// 统一配置异步子进程：关闭 stdin，Windows 下不弹出控制台窗口。
pub fn configure_tokio_command(cmd: &mut tokio::process::Command) {
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

/// 视频元数据。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VideoMeta {
    pub width: u32,
    pub height: u32,
    pub duration_ms: u64,
    pub codec: String,
    pub container: String,
    pub audio_codec: Option<String>,
    /// 主音轨在所有音频流中的 0-based 序号，用于 `-map 0:a:<idx>?`。
    pub audio_stream_index: Option<usize>,
    pub probed_by_ffprobe: bool,
    /// 精确帧率（fps）；未知时为 `None`，绝不编造默认值。
    #[serde(default)]
    pub fps: Option<f64>,
    #[serde(default)]
    pub fps_num: Option<u64>,
    #[serde(default)]
    pub fps_den: Option<u64>,
    /// 归一化分数形式，例如 `24000/1001`。
    #[serde(default)]
    pub fps_rational: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct ParsedFps {
    num: u64,
    den: u64,
    value: f64,
}

fn parse_positive_u64(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let value = trimmed.parse::<u64>().ok()?;
    if value == 0 {
        return None;
    }
    Some(value)
}

/// 严格解析 `"num/den"`（或正整数 `"24"` -> `24/1`）。
fn parse_rational_fps(raw: &str) -> Option<ParsedFps> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (num, den) = match trimmed.split_once('/') {
        Some((num_part, den_part)) => {
            if den_part.contains('/') {
                return None;
            }
            (
                parse_positive_u64(num_part)?,
                parse_positive_u64(den_part)?,
            )
        }
        None => (parse_positive_u64(trimmed)?, 1),
    };
    // 先用精确整数比较校验 1 <= num/den <= 1000，避免 f64 舍入掩盖边界值。
    let num_wide = u128::from(num);
    let den_wide = u128::from(den);
    if num_wide < den_wide || num_wide > den_wide * 1000 {
        return None;
    }
    let value = num as f64 / den as f64;
    if !value.is_finite() {
        return None;
    }
    Some(ParsedFps { num, den, value })
}

fn parse_stream_fps(stream: &Value) -> Option<ParsedFps> {
    if let Some(parsed) = string_field(stream, "avg_frame_rate").and_then(parse_rational_fps) {
        return Some(parsed);
    }
    string_field(stream, "r_frame_rate").and_then(parse_rational_fps)
}

/// 解析 `ffprobe -print_format json -show_format -show_streams` 的输出。
pub fn parse_probe_json(raw: &str) -> Result<VideoMeta, MediaError> {
    let root: Value = serde_json::from_str(raw)
        .map_err(|err| MediaError::ProbeFailed(format!("ffprobe JSON 解析失败: {err}")))?;
    let streams = root
        .get("streams")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let format = root.get("format");

    let video_streams: Vec<&Value> = streams
        .iter()
        .filter(|stream| stream_codec_type(stream) == Some("video"))
        .collect();
    let video_stream = video_streams
        .iter()
        .copied()
        .find(|stream| !disposition_flag(stream, "attached_pic"))
        .or_else(|| video_streams.first().copied())
        .ok_or_else(|| MediaError::ProbeFailed("未找到视频流".to_string()))?;

    let width = value_u32(video_stream.get("width"));
    let height = value_u32(video_stream.get("height"));
    if width == 0 || height == 0 {
        return Err(MediaError::ProbeFailed(format!(
            "视频流分辨率无效: {width}x{height}"
        )));
    }

    let duration_ms = format
        .and_then(|value| value.get("duration"))
        .and_then(parse_duration_ms)
        .or_else(|| video_stream.get("duration").and_then(parse_duration_ms))
        .unwrap_or(0);

    let codec = string_field(video_stream, "codec_name")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let container = format
        .and_then(|value| value.get("format_name"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();

    let audio_streams: Vec<&Value> = streams
        .iter()
        .filter(|stream| stream_codec_type(stream) == Some("audio"))
        .collect();
    let (audio_stream_index, audio_codec) = if audio_streams.is_empty() {
        (None, None)
    } else {
        let chosen = audio_streams
            .iter()
            .enumerate()
            .find(|(_, stream)| disposition_flag(stream, "default"))
            .or_else(|| audio_streams.first().map(|stream| (0, stream)));
        match chosen {
            Some((index, stream)) => (
                Some(index),
                Some(
                    string_field(stream, "codec_name")
                        .unwrap_or_default()
                        .trim()
                        .to_ascii_lowercase(),
                ),
            ),
            None => (None, None),
        }
    };

    let fps = parse_stream_fps(video_stream);

    Ok(VideoMeta {
        width,
        height,
        duration_ms,
        codec,
        container,
        audio_codec,
        audio_stream_index,
        probed_by_ffprobe: true,
        fps: fps.map(|value| value.value),
        fps_num: fps.map(|value| value.num),
        fps_den: fps.map(|value| value.den),
        fps_rational: fps.map(|value| format!("{}/{}", value.num, value.den)),
    })
}

fn stream_codec_type(stream: &Value) -> Option<&str> {
    stream.get("codec_type").and_then(Value::as_str)
}

fn string_field<'a>(stream: &'a Value, key: &str) -> Option<&'a str> {
    stream.get(key).and_then(Value::as_str)
}

fn disposition_flag(stream: &Value, key: &str) -> bool {
    let value = stream.get("disposition").and_then(|value| value.get(key));
    match value {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_i64() == Some(1),
        Some(Value::String(text)) => text == "1",
        _ => false,
    }
}

fn value_u32(value: Option<&Value>) -> u32 {
    match value {
        Some(Value::Number(number)) => number
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .or_else(|| number.as_f64().filter(|n| *n >= 0.0).map(|n| n as u32))
            .unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<u32>().unwrap_or(0),
        _ => 0,
    }
}

fn parse_duration_ms(value: &Value) -> Option<u64> {
    let seconds = match value {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if !seconds.is_finite() || seconds < 0.0 {
        return None;
    }
    Some((seconds * 1000.0).round() as u64)
}

/// 探测视频元数据（同步，供上层 `spawn_blocking` 调用）。
pub fn probe_video(path: &Path, tools: &FfmpegTools) -> Result<VideoMeta, MediaError> {
    if path.as_os_str().is_empty() || path.to_string_lossy().contains('\0') {
        return Err(MediaError::InvalidPath("视频路径为空或包含非法字符".into()));
    }
    if !path.exists() {
        return Err(MediaError::FileNotFound(format!(
            "视频文件不存在: {}",
            path.display()
        )));
    }
    if !path.is_file() {
        return Err(MediaError::InvalidPath(format!(
            "视频路径不是普通文件: {}",
            path.display()
        )));
    }

    if let Some(ffprobe) = &tools.ffprobe_bin {
        let mut cmd = Command::new(ffprobe);
        cmd.arg("-v")
            .arg("error")
            .arg("-print_format")
            .arg("json")
            .arg("-show_format")
            .arg("-show_streams")
            .arg("-i")
            .arg(path);
        configure_std_command(&mut cmd);
        let output = cmd.output()?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(MediaError::ProbeFailed(format!(
                "ffprobe 退出状态 {}: {}",
                output.status, stderr
            )));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        return parse_probe_json(&stdout);
    }

    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.trim().to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "mp4" | "m4v" | "mov" => Ok(VideoMeta {
            width: 0,
            height: 0,
            duration_ms: 0,
            codec: "h264".into(),
            container: ext,
            audio_codec: Some("aac".into()),
            audio_stream_index: None,
            probed_by_ffprobe: false,
            fps: None,
            fps_num: None,
            fps_den: None,
            fps_rational: None,
        }),
        "webm" => Ok(VideoMeta {
            width: 0,
            height: 0,
            duration_ms: 0,
            codec: "vp9".into(),
            container: "webm".into(),
            audio_codec: Some("opus".into()),
            audio_stream_index: None,
            probed_by_ffprobe: false,
            fps: None,
            fps_num: None,
            fps_den: None,
            fps_rational: None,
        }),
        _ => Err(MediaError::FfmpegRequired(
            "未检测到 ffprobe/ffmpeg，仅支持原生 MP4/WebM 播放；如需播放 MKV/HEVC 等格式，请安装 FFmpeg 或将其放入程序 bin/ 目录".into(),
        )),
    }
}

/// MCP 专用视频探测结果，字段使用 camelCase 序列化。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpVideoProbeResult {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub fps_rational: Option<String>,
    pub duration_ms: Option<u64>,
    pub codec: Option<String>,
    pub container: Option<String>,
    pub audio_codec: Option<String>,
    pub suggested_pgs_resolution: Option<PgsResolution>,
    pub suggested_pgs_fps: Option<PgsFps>,
}

fn pgs_fps_rational(fps: PgsFps) -> (u64, u64) {
    match fps {
        PgsFps::F23_976 => (24000, 1001),
        PgsFps::F24 => (24, 1),
        PgsFps::F25 => (25, 1),
        PgsFps::F29_97 => (30000, 1001),
        PgsFps::F30 => (30, 1),
        PgsFps::F50 => (50, 1),
        PgsFps::F59_94 => (60000, 1001),
        PgsFps::F60 => (60, 1),
    }
}

fn suggest_pgs_fps(num: u64, den: u64) -> Option<PgsFps> {
    if den == 0 {
        return None;
    }
    let num = u128::from(num);
    let den = u128::from(den);
    PGS_FPS.into_iter().find(|candidate| {
        let (std_num, std_den) = pgs_fps_rational(*candidate);
        num * u128::from(std_den) == den * u128::from(std_num)
    })
}

fn pgs_resolution_dimensions(resolution: PgsResolution) -> (u32, u32) {
    match resolution {
        PgsResolution::P1920x1080 => (1920, 1080),
        PgsResolution::P3840x2160 => (3840, 2160),
        PgsResolution::P1280x720 => (1280, 720),
    }
}

fn suggest_pgs_resolution(width: u32, height: u32) -> Option<PgsResolution> {
    PGS_RESOLUTIONS
        .into_iter()
        .find(|candidate| pgs_resolution_dimensions(*candidate) == (width, height))
}

fn non_empty_lowercase(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_ascii_lowercase())
    }
}

/// 容错解析 MCP 探测 JSON（允许分辨率未知为 0）。
pub fn parse_mcp_probe_json(raw: &str) -> Result<McpVideoProbeResult, MediaError> {
    let root: Value = serde_json::from_str(raw)
        .map_err(|err| MediaError::ProbeFailed(format!("ffprobe JSON 解析失败: {err}")))?;
    let streams = root
        .get("streams")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let format = root.get("format");

    let video_streams: Vec<&Value> = streams
        .iter()
        .filter(|stream| stream_codec_type(stream) == Some("video"))
        .collect();
    let video_stream = video_streams
        .iter()
        .copied()
        .find(|stream| !disposition_flag(stream, "attached_pic"))
        .or_else(|| video_streams.first().copied())
        .ok_or_else(|| MediaError::ProbeFailed("未找到视频流".to_string()))?;

    let width = value_u32(video_stream.get("width"));
    let height = value_u32(video_stream.get("height"));
    let width_opt = (width > 0).then_some(width);
    let height_opt = (height > 0).then_some(height);

    let duration_ms = format
        .and_then(|value| value.get("duration"))
        .and_then(parse_duration_ms)
        .filter(|ms| *ms > 0)
        .or_else(|| {
            video_stream
                .get("duration")
                .and_then(parse_duration_ms)
                .filter(|ms| *ms > 0)
        });

    let fps = parse_stream_fps(video_stream);
    let fps_value = fps.map(|value| value.value);
    let fps_rational = fps.map(|value| format!("{}/{}", value.num, value.den));

    let codec = non_empty_lowercase(string_field(video_stream, "codec_name"));
    let container = non_empty_lowercase(
        format
            .and_then(|value| value.get("format_name"))
            .and_then(Value::as_str),
    );

    let audio_streams: Vec<&Value> = streams
        .iter()
        .filter(|stream| stream_codec_type(stream) == Some("audio"))
        .collect();
    let chosen_audio = audio_streams
        .iter()
        .copied()
        .find(|stream| disposition_flag(stream, "default"))
        .or_else(|| audio_streams.first().copied());
    let audio_codec = non_empty_lowercase(
        chosen_audio.and_then(|stream| string_field(stream, "codec_name")),
    );

    let suggested_pgs_resolution =
        width_opt.zip(height_opt).and_then(|(width, height)| suggest_pgs_resolution(width, height));
    let suggested_pgs_fps = fps.and_then(|value| suggest_pgs_fps(value.num, value.den));

    Ok(McpVideoProbeResult {
        width: width_opt,
        height: height_opt,
        fps: fps_value,
        fps_rational,
        duration_ms,
        codec,
        container,
        audio_codec,
        suggested_pgs_resolution,
        suggested_pgs_fps,
    })
}

async fn read_ffprobe_chunk<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut buffer = vec![0u8; 8192];
    let read = reader.read(&mut buffer).await?;
    if read == 0 {
        return Ok(None);
    }
    buffer.truncate(read);
    Ok(Some(buffer))
}

async fn kill_and_reap(child: &mut Child) {
    let _ = child.kill().await;
    let _ = child.wait().await;
}

fn cancelled_probe_error() -> MediaError {
    MediaError::ProbeFailed("ffprobe 探测已取消".into())
}

fn timeout_probe_error(timeout: Duration) -> MediaError {
    MediaError::ProbeFailed(format!(
        "ffprobe 探测超时（{} ms）",
        timeout.as_millis()
    ))
}

#[cfg(test)]
type PreSpawnHook = Box<dyn FnOnce() + Send + 'static>;

#[cfg(test)]
static PRE_SPAWN_HOOKS: std::sync::Mutex<Vec<(PathBuf, PreSpawnHook)>> =
    std::sync::Mutex::new(Vec::new());

#[cfg(test)]
fn register_pre_spawn_hook(path: PathBuf, hook: impl FnOnce() + Send + 'static) {
    let mut hooks = match PRE_SPAWN_HOOKS.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    hooks.push((path, Box::new(hook)));
}

#[cfg(test)]
fn run_pre_spawn_hook(path: &Path) {
    let hook = {
        let mut hooks = match PRE_SPAWN_HOOKS.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        hooks
            .iter()
            .position(|(key, _)| key == path)
            .map(|index| hooks.remove(index).1)
    };
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(not(test))]
fn run_pre_spawn_hook(_path: &Path) {}

fn prepare_probe_inputs(
    video_path: &Path,
    ffprobe_override: Option<&Path>,
) -> Result<(PathBuf, PathBuf), MediaError> {
    if video_path.as_os_str().is_empty() || video_path.to_string_lossy().contains('\0') {
        return Err(MediaError::InvalidPath(
            "视频路径为空或包含非法字符".into(),
        ));
    }
    run_pre_spawn_hook(video_path);
    let metadata = std::fs::metadata(video_path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            MediaError::FileNotFound(format!("视频文件不存在: {}", video_path.display()))
        } else {
            MediaError::Io(err)
        }
    })?;
    if !metadata.is_file() {
        return Err(MediaError::InvalidPath(format!(
            "视频路径不是普通文件: {}",
            video_path.display()
        )));
    }
    let canonical_path = std::fs::canonicalize(video_path).map_err(MediaError::Io)?;
    let ffprobe_bin = match ffprobe_override {
        Some(path) => path.to_path_buf(),
        None => FfmpegTools::detect().ffprobe_bin.ok_or_else(|| {
            MediaError::FfmpegRequired(
                "未检测到 ffprobe，请安装 FFmpeg 或将其放入程序 bin/ 目录".into(),
            )
        })?,
    };
    Ok((canonical_path, ffprobe_bin))
}

fn cancel_requested(cancel_rx: &mut Option<oneshot::Receiver<()>>) -> bool {
    match cancel_rx {
        Some(rx) => match rx.try_recv() {
            Ok(()) => true,
            Err(oneshot::error::TryRecvError::Empty) => false,
            Err(oneshot::error::TryRecvError::Closed) => true,
        },
        None => false,
    }
}

async fn wait_for_cancel(cancel_rx: &mut Option<oneshot::Receiver<()>>) {
    use std::future::Future;
    match cancel_rx {
        Some(rx) => {
            let _ = std::future::poll_fn(|cx| std::pin::Pin::new(&mut *rx).poll(cx)).await;
        }
        None => std::future::pending::<()>().await,
    }
}

/// MCP 专用加固版视频探测：白名单协议、输出上限、超时/取消与子进程回收。
pub async fn probe_video_for_mcp(
    video_path: &Path,
    timeout: Duration,
    cancel_rx: Option<oneshot::Receiver<()>>,
    ffprobe_override: Option<&Path>,
) -> Result<McpVideoProbeResult, MediaError> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut cancel_rx = cancel_rx;

    if cancel_requested(&mut cancel_rx) {
        return Err(cancelled_probe_error());
    }
    if tokio::time::Instant::now() >= deadline {
        return Err(timeout_probe_error(timeout));
    }

    let deadline_sleep = tokio::time::sleep_until(deadline);
    tokio::pin!(deadline_sleep);

    let video_path_owned = video_path.to_path_buf();
    let ffprobe_override_owned = ffprobe_override.map(Path::to_path_buf);
    let setup = tokio::task::spawn_blocking(move || {
        prepare_probe_inputs(&video_path_owned, ffprobe_override_owned.as_deref())
    });
    tokio::pin!(setup);
    let (canonical_path, ffprobe_bin) = tokio::select! {
        biased;
        _ = wait_for_cancel(&mut cancel_rx) => {
            return Err(cancelled_probe_error());
        }
        _ = &mut deadline_sleep => {
            return Err(timeout_probe_error(timeout));
        }
        result = &mut setup => {
            let joined = result.map_err(|err| {
                MediaError::ProbeFailed(format!("ffprobe 探测准备任务失败: {err}"))
            })?;
            joined?
        }
    };

    let mut cmd = tokio::process::Command::new(&ffprobe_bin);
    cmd.arg("-protocol_whitelist")
        .arg("file")
        .arg("-v")
        .arg("error")
        .arg("-print_format")
        .arg("json")
        .arg("-show_format")
        .arg("-show_streams")
        .arg("-i")
        .arg(&canonical_path);
    configure_tokio_command(&mut cmd);
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    // 完成全部命令配置后紧接 spawn 前再次检查取消/超时，消除配置间隔内的可避免竞态。
    if cancel_requested(&mut cancel_rx) {
        return Err(cancelled_probe_error());
    }
    if tokio::time::Instant::now() >= deadline {
        return Err(timeout_probe_error(timeout));
    }

    let mut child = cmd.spawn().map_err(MediaError::Io)?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| MediaError::ProbeFailed("ffprobe stdout 管道未建立".into()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| MediaError::ProbeFailed("ffprobe stderr 管道未建立".into()))?;

    let mut stdout_buf = Vec::new();
    let mut stderr_buf = Vec::new();
    let mut stdout_done = false;
    let mut stderr_done = false;
    let mut exited = false;
    let mut exit_status: Option<ExitStatus> = None;
    let mut failure: Option<MediaError> = None;
    let mut timed_out = false;
    let mut cancelled = false;

    while !(exited && stdout_done && stderr_done) {
        tokio::select! {
            biased;
            _ = &mut deadline_sleep => {
                timed_out = true;
                break;
            }
            _ = wait_for_cancel(&mut cancel_rx) => {
                cancelled = true;
                break;
            }
            result = child.wait(), if !exited => {
                match result {
                    Ok(status) => {
                        exit_status = Some(status);
                        exited = true;
                    }
                    Err(err) => {
                        failure = Some(MediaError::Io(err));
                        break;
                    }
                }
            }
            chunk = read_ffprobe_chunk(&mut stdout), if !stdout_done => {
                match chunk {
                    Ok(Some(bytes)) => {
                        if stdout_buf.len() + bytes.len() > MAX_FFPROBE_STDOUT_BYTES {
                            failure = Some(MediaError::ProbeFailed(format!(
                                "ffprobe stdout 超过大小限制 ({} bytes)",
                                MAX_FFPROBE_STDOUT_BYTES
                            )));
                            break;
                        }
                        stdout_buf.extend_from_slice(&bytes);
                    }
                    Ok(None) => stdout_done = true,
                    Err(err) => {
                        failure = Some(MediaError::Io(err));
                        break;
                    }
                }
            }
            chunk = read_ffprobe_chunk(&mut stderr), if !stderr_done => {
                match chunk {
                    Ok(Some(bytes)) => {
                        if stderr_buf.len() + bytes.len() > MAX_FFPROBE_STDERR_BYTES {
                            failure = Some(MediaError::ProbeFailed(format!(
                                "ffprobe stderr 超过大小限制 ({} bytes)",
                                MAX_FFPROBE_STDERR_BYTES
                            )));
                            break;
                        }
                        stderr_buf.extend_from_slice(&bytes);
                    }
                    Ok(None) => stderr_done = true,
                    Err(err) => {
                        failure = Some(MediaError::Io(err));
                        break;
                    }
                }
            }
        }
    }

    if timed_out || cancelled || failure.is_some() {
        kill_and_reap(&mut child).await;
        if timed_out {
            return Err(timeout_probe_error(timeout));
        }
        if cancelled {
            return Err(cancelled_probe_error());
        }
        return Err(failure.unwrap_or_else(|| MediaError::ProbeFailed("ffprobe 探测失败".into())));
    }

    let Some(status) = exit_status else {
        kill_and_reap(&mut child).await;
        return Err(MediaError::ProbeFailed("ffprobe 未返回退出状态".into()));
    };
    if !status.success() {
        let stderr_text = String::from_utf8_lossy(&stderr_buf).trim().to_string();
        return Err(MediaError::ProbeFailed(format!(
            "ffprobe 退出状态 {}: {}",
            status, stderr_text
        )));
    }
    let stdout_text = String::from_utf8_lossy(&stdout_buf);
    parse_mcp_probe_json(&stdout_text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_probe_json() -> &'static str {
        r#"{
            "streams": [
                {
                    "index": 0,
                    "codec_name": "h264",
                    "codec_type": "video",
                    "width": 1920,
                    "height": 1080,
                    "duration": "12.340000",
                    "disposition": { "default": 1, "attached_pic": 0 }
                },
                {
                    "index": 1,
                    "codec_name": "aac",
                    "codec_type": "audio",
                    "disposition": { "default": 1, "attached_pic": 0 }
                }
            ],
            "format": {
                "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
                "duration": "12.340000"
            }
        }"#
    }

    #[test]
    fn parses_standard_mp4_h264_aac() {
        let meta = parse_probe_json(sample_probe_json()).unwrap();
        assert_eq!(meta.width, 1920);
        assert_eq!(meta.height, 1080);
        assert_eq!(meta.duration_ms, 12_340);
        assert_eq!(meta.codec, "h264");
        assert_eq!(meta.container, "mov,mp4,m4a,3gp,3g2,mj2");
        assert_eq!(meta.audio_codec.as_deref(), Some("aac"));
        assert_eq!(meta.audio_stream_index, Some(0));
        assert!(meta.probed_by_ffprobe);
    }

    #[test]
    fn skips_attached_pic_cover_stream() {
        let raw = r#"{
            "streams": [
                {
                    "codec_name": "mjpeg",
                    "codec_type": "video",
                    "width": 500,
                    "height": 500,
                    "disposition": { "attached_pic": 1 }
                },
                {
                    "codec_name": "hevc",
                    "codec_type": "video",
                    "width": 3840,
                    "height": 2160,
                    "disposition": { "attached_pic": 0 }
                }
            ],
            "format": { "format_name": " matroska,webm ", "duration": "3.5" }
        }"#;
        let meta = parse_probe_json(raw).unwrap();
        assert_eq!(meta.width, 3840);
        assert_eq!(meta.height, 2160);
        assert_eq!(meta.codec, "hevc");
        assert_eq!(meta.container, "matroska,webm");
        assert_eq!(meta.duration_ms, 3500);
    }

    #[test]
    fn falls_back_to_first_video_when_all_are_attached_pic() {
        let raw = r#"{
            "streams": [
                {
                    "codec_name": "mjpeg",
                    "codec_type": "video",
                    "width": 600,
                    "height": 800,
                    "disposition": { "attached_pic": 1 }
                }
            ],
            "format": { "format_name": "mp4", "duration": "1.0" }
        }"#;
        let meta = parse_probe_json(raw).unwrap();
        assert_eq!(meta.width, 600);
        assert_eq!(meta.height, 800);
    }

    #[test]
    fn prefers_default_audio_and_computes_audio_stream_index() {
        let raw = r#"{
            "streams": [
                {
                    "codec_name": "h264",
                    "codec_type": "video",
                    "width": 1280,
                    "height": 720
                },
                {
                    "codec_name": "aac",
                    "codec_type": "audio",
                    "disposition": { "default": 0 }
                },
                {
                    "codec_name": "ac3",
                    "codec_type": "audio",
                    "disposition": { "default": 0 }
                },
                {
                    "codec_name": "opus",
                    "codec_type": "audio",
                    "disposition": { "default": 1 }
                }
            ],
            "format": { "format_name": "mp4", "duration": "5.0" }
        }"#;
        let meta = parse_probe_json(raw).unwrap();
        assert_eq!(meta.audio_codec.as_deref(), Some("opus"));
        assert_eq!(meta.audio_stream_index, Some(2));
    }

    #[test]
    fn uses_first_audio_when_no_default_flag() {
        let raw = r#"{
            "streams": [
                {
                    "codec_name": "h264",
                    "codec_type": "video",
                    "width": 640,
                    "height": 360
                },
                {
                    "codec_name": "aac",
                    "codec_type": "audio",
                    "disposition": { "default": 0 }
                },
                {
                    "codec_name": "mp3",
                    "codec_type": "audio",
                    "disposition": { "default": 0 }
                }
            ],
            "format": { "format_name": "mp4", "duration": "2.0" }
        }"#;
        let meta = parse_probe_json(raw).unwrap();
        assert_eq!(meta.audio_codec.as_deref(), Some("aac"));
        assert_eq!(meta.audio_stream_index, Some(0));
    }

    #[test]
    fn video_without_audio_returns_none_fields() {
        let raw = r#"{
            "streams": [
                {
                    "codec_name": "h264",
                    "codec_type": "video",
                    "width": 640,
                    "height": 360
                }
            ],
            "format": { "format_name": "mp4", "duration": "2.0" }
        }"#;
        let meta = parse_probe_json(raw).unwrap();
        assert_eq!(meta.audio_codec, None);
        assert_eq!(meta.audio_stream_index, None);
    }

    #[test]
    fn rejects_zero_dimensions() {
        let raw = r#"{
            "streams": [
                {
                    "codec_name": "h264",
                    "codec_type": "video",
                    "width": 0,
                    "height": 1080
                }
            ],
            "format": { "format_name": "mp4", "duration": "2.0" }
        }"#;
        let err = parse_probe_json(raw).unwrap_err();
        assert_eq!(err.code(), "probe_failed");
    }

    #[test]
    fn duration_falls_back_to_video_stream_and_handles_invalid() {
        let raw = r#"{
            "streams": [
                {
                    "codec_name": "h264",
                    "codec_type": "video",
                    "width": 640,
                    "height": 360,
                    "duration": "7.5"
                }
            ],
            "format": { "format_name": "mp4", "duration": "N/A" }
        }"#;
        let meta = parse_probe_json(raw).unwrap();
        assert_eq!(meta.duration_ms, 7500);

        let raw = r#"{
            "streams": [
                {
                    "codec_name": "h264",
                    "codec_type": "video",
                    "width": 640,
                    "height": 360,
                    "duration": "not-a-number"
                }
            ],
            "format": { "format_name": "mp4", "duration": "-3" }
        }"#;
        let meta = parse_probe_json(raw).unwrap();
        assert_eq!(meta.duration_ms, 0);
    }

    #[test]
    fn degraded_probe_supports_mp4_and_webm_without_ffprobe() {
        let dir = tempfile::tempdir().unwrap();
        let tools = FfmpegTools {
            ffmpeg_bin: None,
            ffprobe_bin: None,
        };

        let mp4 = dir.path().join("sample.MP4");
        std::fs::write(&mp4, b"fake").unwrap();
        let meta = probe_video(&mp4, &tools).unwrap();
        assert_eq!(meta.codec, "h264");
        assert_eq!(meta.container, "mp4");
        assert_eq!(meta.audio_codec.as_deref(), Some("aac"));
        assert_eq!(meta.audio_stream_index, None);
        assert!(!meta.probed_by_ffprobe);

        let webm = dir.path().join("sample.webm");
        std::fs::write(&webm, b"fake").unwrap();
        let meta = probe_video(&webm, &tools).unwrap();
        assert_eq!(meta.codec, "vp9");
        assert_eq!(meta.container, "webm");
        assert_eq!(meta.audio_codec.as_deref(), Some("opus"));
        assert!(!meta.probed_by_ffprobe);
    }

    #[test]
    fn degraded_probe_requires_ffmpeg_for_mkv() {
        let dir = tempfile::tempdir().unwrap();
        let mkv = dir.path().join("sample.mkv");
        std::fs::write(&mkv, b"fake").unwrap();
        let tools = FfmpegTools {
            ffmpeg_bin: None,
            ffprobe_bin: None,
        };
        let err = probe_video(&mkv, &tools).unwrap_err();
        assert_eq!(err.code(), "ffmpeg_required");
    }

    #[test]
    fn probe_video_validates_path() {
        let dir = tempfile::tempdir().unwrap();
        let tools = FfmpegTools::default();

        let missing = dir.path().join("missing.mp4");
        let err = probe_video(&missing, &tools).unwrap_err();
        assert_eq!(err.code(), "file_not_found");

        let err = probe_video(dir.path(), &tools).unwrap_err();
        assert_eq!(err.code(), "invalid_path");

        let err = probe_video(Path::new(""), &tools).unwrap_err();
        assert_eq!(err.code(), "invalid_path");
    }

    fn fps_probe_json(avg: &str, r: &str, width: u32, height: u32) -> String {
        format!(
            r#"{{
                "streams": [
                    {{
                        "codec_name": "h264",
                        "codec_type": "video",
                        "width": {width},
                        "height": {height},
                        "avg_frame_rate": "{avg}",
                        "r_frame_rate": "{r}",
                        "duration": "10.0",
                        "disposition": {{ "default": 1, "attached_pic": 0 }}
                    }}
                ],
                "format": {{ "format_name": "mp4", "duration": "10.0" }}
            }}"#
        )
    }

    #[test]
    fn parses_exact_rational_avg_frame_rate() {
        let raw = fps_probe_json("24000/1001", "30/1", 1920, 1080);
        let meta = parse_probe_json(&raw).unwrap();
        let fps = meta.fps.unwrap();
        assert!((fps - 23.976).abs() < 0.001, "fps = {fps}");
        assert_eq!(meta.fps_num, Some(24000));
        assert_eq!(meta.fps_den, Some(1001));
        assert_eq!(meta.fps_rational.as_deref(), Some("24000/1001"));

        let result = parse_mcp_probe_json(&raw).unwrap();
        assert_eq!(result.fps_rational.as_deref(), Some("24000/1001"));
        assert_eq!(result.suggested_pgs_fps, Some(PgsFps::F23_976));
        assert_eq!(result.suggested_pgs_resolution, Some(PgsResolution::P1920x1080));
    }

    #[test]
    fn fps_falls_back_to_r_frame_rate_when_avg_is_zero_or_invalid() {
        let raw = fps_probe_json("0/0", "25/1", 1280, 720);
        let meta = parse_probe_json(&raw).unwrap();
        assert_eq!(meta.fps, Some(25.0));
        assert_eq!(meta.fps_num, Some(25));
        assert_eq!(meta.fps_den, Some(1));
        assert_eq!(meta.fps_rational.as_deref(), Some("25/1"));
        let result = parse_mcp_probe_json(&raw).unwrap();
        assert_eq!(result.suggested_pgs_fps, Some(PgsFps::F25));
        assert_eq!(result.suggested_pgs_resolution, Some(PgsResolution::P1280x720));

        let raw = fps_probe_json("not-a-rational", "24", 640, 360);
        let meta = parse_probe_json(&raw).unwrap();
        assert_eq!(meta.fps, Some(24.0));
        assert_eq!(meta.fps_rational.as_deref(), Some("24/1"));
    }

    #[test]
    fn fps_never_fabricates_default_when_unknown() {
        let raw = fps_probe_json("0/0", "0/0", 1920, 1080);
        let meta = parse_probe_json(&raw).unwrap();
        assert_eq!(meta.fps, None);
        assert_eq!(meta.fps_num, None);
        assert_eq!(meta.fps_den, None);
        assert_eq!(meta.fps_rational, None);

        let result = parse_mcp_probe_json(&raw).unwrap();
        assert_eq!(result.fps, None);
        assert_eq!(result.fps_rational, None);
        assert_eq!(result.suggested_pgs_fps, None);
    }

    #[test]
    fn non_standard_fps_keeps_value_but_no_pgs_suggestion() {
        let raw = fps_probe_json("15/1", "15/1", 1920, 1080);
        let meta = parse_probe_json(&raw).unwrap();
        assert_eq!(meta.fps, Some(15.0));
        assert_eq!(meta.fps_rational.as_deref(), Some("15/1"));

        let result = parse_mcp_probe_json(&raw).unwrap();
        assert_eq!(result.fps, Some(15.0));
        assert_eq!(result.suggested_pgs_fps, None);
    }

    #[test]
    fn zero_dimensions_produce_no_pgs_resolution_suggestion() {
        let raw = fps_probe_json("25/1", "25/1", 0, 0);
        let result = parse_mcp_probe_json(&raw).unwrap();
        assert_eq!(result.width, None);
        assert_eq!(result.height, None);
        assert_eq!(result.suggested_pgs_resolution, None);
        assert_eq!(result.suggested_pgs_fps, Some(PgsFps::F25));
    }

    #[test]
    fn rational_fps_parser_rejects_invalid_and_unreasonable_values() {
        assert!(parse_rational_fps("0/1").is_none());
        assert!(parse_rational_fps("24/0").is_none());
        assert!(parse_rational_fps("0/0").is_none());
        assert!(parse_rational_fps("1/2").is_none());
        assert!(parse_rational_fps("1001/1").is_none());
        assert!(parse_rational_fps("999999999999999999999999/1").is_none());
        assert!(parse_rational_fps("-24/1").is_none());
        assert!(parse_rational_fps("23.976").is_none());
        assert!(parse_rational_fps("9007199254740992/9007199254740993").is_none());
        let parsed = parse_rational_fps("24").unwrap();
        assert_eq!((parsed.num, parsed.den), (24, 1));

        let raw = fps_probe_json(
            "1000000000000000001/1000000000000000",
            "25/1",
            1920,
            1080,
        );
        let meta = parse_probe_json(&raw).unwrap();
        assert_eq!(meta.fps_num, Some(25));
        assert_eq!(meta.fps_den, Some(1));
        assert_eq!(meta.fps_rational.as_deref(), Some("25/1"));
        let mcp = parse_mcp_probe_json(&raw).unwrap();
        assert_eq!(mcp.fps_rational.as_deref(), Some("25/1"));
    }

    #[test]
    fn non_standard_resolution_keeps_dimensions_without_pgs_resolution_suggestion() {
        let raw = fps_probe_json("25/1", "25/1", 640, 360);
        let result = parse_mcp_probe_json(&raw).unwrap();
        assert_eq!(result.width, Some(640));
        assert_eq!(result.height, Some(360));
        assert_eq!(result.suggested_pgs_resolution, None);
        assert_eq!(result.suggested_pgs_fps, Some(PgsFps::F25));
    }

    #[test]
    fn non_standard_fractional_fps_keeps_rational_without_pgs_fps_suggestion() {
        let raw = fps_probe_json("2499/100", "2499/100", 1920, 1080);
        let result = parse_mcp_probe_json(&raw).unwrap();
        assert_eq!(result.fps_rational.as_deref(), Some("2499/100"));
        assert_eq!(result.suggested_pgs_fps, None);
        assert_eq!(
            result.suggested_pgs_resolution,
            Some(PgsResolution::P1920x1080)
        );
    }

    #[cfg(unix)]
    fn write_mock_ffprobe(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).unwrap();
        path
    }

    #[cfg(unix)]
    fn process_alive(pid: i32) -> bool {
        let result = unsafe { libc::kill(pid, 0) };
        if result == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    #[cfg(unix)]
    async fn wait_for_pid_file(path: &Path) -> i32 {
        for _ in 0..200 {
            if let Ok(content) = std::fs::read_to_string(path) {
                let trimmed = content.trim();
                if !trimmed.is_empty() {
                    return trimmed.parse::<i32>().expect("pid should be integer");
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("mock ffprobe 未写入 pid 文件: {}", path.display());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_video_for_mcp_happy_path_parses_json() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("sample.mp4");
        std::fs::write(&video, b"fake").unwrap();
        let script = write_mock_ffprobe(
            dir.path(),
            "mock-ffprobe-ok",
            r#"if [ "$1" != "-protocol_whitelist" ] || [ "$2" != "file" ]; then
  echo "missing protocol whitelist" >&2
  exit 64
fi
cat <<'JSON'
{
  "streams": [
    {
      "codec_name": "h264",
      "codec_type": "video",
      "width": 3840,
      "height": 2160,
      "avg_frame_rate": "24000/1001",
      "r_frame_rate": "24000/1001",
      "disposition": { "default": 1, "attached_pic": 0 }
    },
    {
      "codec_name": "aac",
      "codec_type": "audio",
      "disposition": { "default": 1 }
    }
  ],
  "format": {
    "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
    "duration": "12.340000"
  }
}
JSON"#,
        );
        let result = probe_video_for_mcp(&video, Duration::from_secs(3), None, Some(&script))
            .await
            .unwrap();
        assert_eq!(result.width, Some(3840));
        assert_eq!(result.height, Some(2160));
        assert_eq!(result.duration_ms, Some(12_340));
        assert_eq!(result.codec.as_deref(), Some("h264"));
        assert_eq!(result.container.as_deref(), Some("mov,mp4,m4a,3gp,3g2,mj2"));
        assert_eq!(result.audio_codec.as_deref(), Some("aac"));
        assert_eq!(result.fps_rational.as_deref(), Some("24000/1001"));
        let fps = result.fps.unwrap();
        assert!((fps - 23.976).abs() < 0.001);
        assert_eq!(result.suggested_pgs_resolution, Some(PgsResolution::P3840x2160));
        assert_eq!(result.suggested_pgs_fps, Some(PgsFps::F23_976));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_video_for_mcp_timeout_kills_and_reaps_child() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("sample.mp4");
        std::fs::write(&video, b"fake").unwrap();
        let pid_file = dir.path().join("timeout.pid");
        let body = format!(
            "echo $$ > '{}'\nexec sleep 30",
            pid_file.display()
        );
        let script = write_mock_ffprobe(dir.path(), "mock-ffprobe-timeout", &body);

        let started = std::time::Instant::now();
        let err = probe_video_for_mcp(
            &video,
            Duration::from_millis(250),
            None,
            Some(&script),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code(), "probe_failed");
        assert!(started.elapsed() < Duration::from_secs(3));
        let pid = wait_for_pid_file(&pid_file).await;
        assert!(!process_alive(pid), "ffprobe 子进程 {pid} 未被回收");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_video_for_mcp_cancel_kills_and_reaps_child() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("sample.mp4");
        std::fs::write(&video, b"fake").unwrap();
        let pid_file = dir.path().join("cancel.pid");
        let body = format!(
            "echo $$ > '{}'\nexec sleep 30",
            pid_file.display()
        );
        let script = write_mock_ffprobe(dir.path(), "mock-ffprobe-cancel", &body);

        let (tx, rx) = oneshot::channel();
        let video_for_task = video.clone();
        let script_for_task = script.clone();
        let handle = tokio::spawn(async move {
            probe_video_for_mcp(
                &video_for_task,
                Duration::from_secs(5),
                Some(rx),
                Some(&script_for_task),
            )
            .await
        });

        let pid = wait_for_pid_file(&pid_file).await;
        assert!(process_alive(pid), "mock 子进程应仍在运行");
        tx.send(()).unwrap();
        let err = handle.await.unwrap().unwrap_err();
        assert_eq!(err.code(), "probe_failed");
        assert!(!process_alive(pid), "ffprobe 子进程 {pid} 未被回收");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_video_for_mcp_oversize_stdout_aborts_and_reaps_child() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("sample.mp4");
        std::fs::write(&video, b"fake").unwrap();
        let pid_file = dir.path().join("oversize.pid");
        let body = format!(
            "echo $$ > '{}'\nexec dd if=/dev/zero bs=1024 count=1024 2>/dev/null",
            pid_file.display()
        );
        let script = write_mock_ffprobe(dir.path(), "mock-ffprobe-oversize", &body);

        let started = std::time::Instant::now();
        let err = probe_video_for_mcp(&video, Duration::from_secs(5), None, Some(&script))
            .await
            .unwrap_err();
        assert_eq!(err.code(), "probe_failed");
        assert!(started.elapsed() < Duration::from_secs(3));
        let pid = wait_for_pid_file(&pid_file).await;
        assert!(!process_alive(pid), "ffprobe 子进程 {pid} 未被回收");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_video_for_mcp_pre_cancel_signal_never_spawns_ffprobe() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("sample.mp4");
        std::fs::write(&video, b"fake").unwrap();
        let marker = dir.path().join("precancel.started");
        let body = format!("echo started > '{}'\nexec sleep 30", marker.display());
        let script = write_mock_ffprobe(dir.path(), "mock-ffprobe-precancel", &body);

        let (tx, rx) = oneshot::channel();
        tx.send(()).unwrap();
        let err = probe_video_for_mcp(&video, Duration::from_secs(5), Some(rx), Some(&script))
            .await
            .unwrap_err();
        assert_eq!(err.code(), "probe_failed");
        assert!(err.to_string().contains("已取消"), "err = {err}");
        assert!(!marker.exists(), "预取消时不应启动 ffprobe");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_video_for_mcp_pre_spawn_setup_timeout_never_spawns_ffprobe() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("sample.mp4");
        std::fs::write(&video, b"fake").unwrap();
        let marker = dir.path().join("prespawn-timeout.started");
        let body = format!("echo started > '{}'\nexec sleep 30", marker.display());
        let script = write_mock_ffprobe(
            dir.path(),
            "mock-ffprobe-prespawn-timeout",
            &body,
        );

        register_pre_spawn_hook(video.clone(), || {
            std::thread::sleep(Duration::from_millis(300));
        });
        let started = std::time::Instant::now();
        let err = probe_video_for_mcp(&video, Duration::from_millis(50), None, Some(&script))
            .await
            .unwrap_err();
        assert_eq!(err.code(), "probe_failed");
        assert!(err.to_string().contains("超时"), "err = {err}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "elapsed = {:?}",
            started.elapsed()
        );
        assert!(!marker.exists(), "准备阶段超时时不应启动 ffprobe");
    }
}
