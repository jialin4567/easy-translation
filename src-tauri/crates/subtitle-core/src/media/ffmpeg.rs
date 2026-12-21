//! FFmpeg/FFprobe 运行期热探测与视频元数据探测。
//!
//! 所有探测都在调用时实时进行，不缓存失效结果；用户运行期把
//! `ffmpeg`/`ffprobe` 放入程序目录或 `bin/` 后可立即识别。

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
use serde_json::Value;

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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

    Ok(VideoMeta {
        width,
        height,
        duration_ms,
        codec,
        container,
        audio_codec,
        audio_stream_index,
        probed_by_ffprobe: true,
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
        }),
        _ => Err(MediaError::FfmpegRequired(
            "未检测到 ffprobe/ffmpeg，仅支持原生 MP4/WebM 播放；如需播放 MKV/HEVC 等格式，请安装 FFmpeg 或将其放入程序 bin/ 目录".into(),
        )),
    }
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
}
