//! 媒体处理模块：FFmpeg/FFprobe 运行期热探测与视频元数据探测。

pub mod ffmpeg;
pub mod server;

pub use ffmpeg::{
    configure_std_command, configure_tokio_command, parse_probe_json, probe_video, FfmpegTools,
    MediaCapabilities, MediaError, VideoMeta,
};
pub use server::{choose_playback_mode, MediaServer, PlaybackMode};
