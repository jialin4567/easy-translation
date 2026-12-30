//! 媒体处理模块：FFmpeg/FFprobe 运行期热探测与视频元数据探测。

pub mod ffmpeg;
pub mod server;

pub use ffmpeg::{
    configure_std_command, configure_tokio_command, parse_mcp_probe_json, parse_probe_json,
    probe_video, probe_video_for_mcp, FfmpegTools, McpVideoProbeResult, MediaCapabilities,
    MediaError, VideoMeta, MAX_FFPROBE_STDERR_BYTES, MAX_FFPROBE_STDOUT_BYTES,
    MCP_VIDEO_PROBE_TIMEOUT,
};
pub use server::{choose_playback_mode, MediaServer, PlaybackMode};
