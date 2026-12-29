//! 视频播放 IPC：DTO、会话状态、`epoch` 并发仲裁与 `start_ms` 夹紧逻辑。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use subtitle_core::media::server::MAX_START_MS;
use subtitle_core::media::{
    choose_playback_mode, probe_video, FfmpegTools, MediaCapabilities, MediaError, MediaServer,
    PlaybackMode, VideoMeta,
};
use tokio::sync::OnceCell;

/// 统一错误体，与现有 Tauri 命令的 `{ status, code, message }` 风格一致。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaApiError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl MediaApiError {
    pub fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn invalid_path(message: impl Into<String>) -> Self {
        Self::new(400, "invalid_path", message)
    }

    pub fn playback_superseded() -> Self {
        Self::new(409, "playback_superseded", "播放请求已被更新的请求覆盖")
    }

    pub fn service_shutting_down() -> Self {
        Self::new(503, "service_shutting_down", "应用正在退出，无法发起播放")
    }

    pub fn media_server_error(message: impl Into<String>) -> Self {
        Self::new(500, "media_server_error", message)
    }

    fn from_media_error(error: MediaError) -> Self {
        let code = error.code();
        match error {
            MediaError::InvalidPath(_) => Self::new(400, code, error.to_string()),
            MediaError::FileNotFound(_) => Self::new(404, code, error.to_string()),
            MediaError::FfmpegRequired(_) => Self::new(422, code, error.to_string()),
            MediaError::ProbeFailed(_) => Self::new(422, code, error.to_string()),
            MediaError::Io(_) => Self::new(500, "media_server_error", error.to_string()),
        }
    }
}

impl std::fmt::Display for MediaApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}（{}）", self.message, self.code)
    }
}

impl std::error::Error for MediaApiError {}

/// `prepare_video_playback` 入参。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareVideoPlaybackRequest {
    pub path: String,
    #[serde(default)]
    pub force_transcode: bool,
    #[serde(default)]
    pub start_ms: Option<u64>,
}

/// `prepare_video_playback` 返回体。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrepareVideoPlaybackResponse {
    pub media_id: String,
    pub url: String,
    pub mode: String,
    pub seekable: bool,
    pub stream_start_ms: u64,
    pub duration_ms: u64,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub audio_codec: Option<String>,
    pub probed_by_ffprobe: bool,
}

/// `stop_video_playback` 入参；`media_id` 为 `None` 表示全局停止。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopVideoPlaybackRequest {
    #[serde(default)]
    pub media_id: Option<String>,
}

/// 播放会话仲裁状态。
#[derive(Debug, Default)]
pub struct PlaybackSessionState {
    pub epoch: u64,
    pub active_id: Option<String>,
    pub shutting_down: bool,
}

fn lock_session(
    session: &Arc<Mutex<PlaybackSessionState>>,
) -> MutexGuard<'_, PlaybackSessionState> {
    session
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 进入新的 `prepare` 流程：校验未退出并递增 `epoch`。
pub(crate) fn begin_prepare_epoch(
    session: &Arc<Mutex<PlaybackSessionState>>,
) -> Result<u64, MediaApiError> {
    let mut guard = lock_session(session);
    if guard.shutting_down {
        return Err(MediaApiError::service_shutting_down());
    }
    guard.epoch = guard.epoch.wrapping_add(1);
    Ok(guard.epoch)
}

/// 在锁内校验 `epoch` 并切换活跃媒体；过期请求直接返回 `playback_superseded`，
/// 不修改 `active_id`，也不停止或取消保护新会话。
#[allow(clippy::too_many_arguments)]
pub(crate) fn commit_prepare_media(
    server: &MediaServer,
    session: &Arc<Mutex<PlaybackSessionState>>,
    my_epoch: u64,
    path: &str,
    mode: PlaybackMode,
    ffmpeg_bin: Option<PathBuf>,
    audio_stream_index: Option<usize>,
    duration_ms: u64,
) -> Result<String, MediaApiError> {
    let mut guard = lock_session(session);
    if guard.shutting_down || guard.epoch != my_epoch {
        return Err(MediaApiError::playback_superseded());
    }
    if let Some(old_id) = guard.active_id.take() {
        server.stop_media(&old_id);
        server.unmark_active(&old_id);
    }
    let new_id = server.register(path, mode, ffmpeg_bin, audio_stream_index, duration_ms);
    server.mark_active(&new_id);
    guard.active_id = Some(new_id.clone());
    Ok(new_id)
}

/// `start_ms` 夹紧：
/// - `Direct` 固定返回 0（由 HTTP Range 承担定位）；
/// - `Remux`/`Transcode` 限制在 `MAX_START_MS` 内，且当时长已知时不超过 `duration_ms - 1`。
pub(crate) fn clamp_start_ms(mode: PlaybackMode, requested_ms: u64, duration_ms: u64) -> u64 {
    if mode == PlaybackMode::Direct {
        return 0;
    }
    let mut clamped = requested_ms.min(MAX_START_MS);
    if duration_ms > 0 {
        clamped = clamped.min(duration_ms.saturating_sub(1));
    }
    clamped
}

/// 惰性初始化媒体服务并开启一次视频播放会话。
pub async fn prepare_video_playback(
    media_server: &Arc<OnceCell<MediaServer>>,
    playback_session: &Arc<Mutex<PlaybackSessionState>>,
    req: PrepareVideoPlaybackRequest,
) -> Result<PrepareVideoPlaybackResponse, MediaApiError> {
    if req.path.trim().is_empty() {
        return Err(MediaApiError::invalid_path("视频路径不能为空"));
    }

    let my_epoch = begin_prepare_epoch(playback_session)?;

    let probe_path = req.path.clone();
    let (tools, meta): (FfmpegTools, VideoMeta) = tokio::task::spawn_blocking(move || {
        let tools = FfmpegTools::detect();
        let meta = probe_video(Path::new(&probe_path), &tools)?;
        Ok::<_, MediaError>((tools, meta))
    })
    .await
    .map_err(|error| MediaApiError::media_server_error(format!("视频探测任务失败: {error}")))?
    .map_err(MediaApiError::from_media_error)?;

    let mode = choose_playback_mode(Path::new(&req.path), &meta, req.force_transcode);
    if mode != PlaybackMode::Direct && tools.ffmpeg_bin.is_none() {
        return Err(MediaApiError::new(
            422,
            "ffmpeg_required",
            "当前播放策略需要 FFmpeg，请安装 FFmpeg 或将其放入程序 bin/ 目录",
        ));
    }

    let server = media_server
        .get_or_try_init(|| async { MediaServer::start().await })
        .await
        .map_err(|error| MediaApiError::media_server_error(format!("媒体服务启动失败: {error}")))?;

    let stream_start_ms = clamp_start_ms(mode, req.start_ms.unwrap_or(0), meta.duration_ms);

    let media_id = commit_prepare_media(
        server,
        playback_session,
        my_epoch,
        &req.path,
        mode,
        tools.ffmpeg_bin,
        meta.audio_stream_index,
        meta.duration_ms,
    )?;

    let url = server.build_url(&media_id, mode, stream_start_ms);
    Ok(PrepareVideoPlaybackResponse {
        media_id,
        url,
        mode: mode.as_str().to_string(),
        seekable: mode.seekable(),
        stream_start_ms,
        duration_ms: meta.duration_ms,
        width: meta.width,
        height: meta.height,
        codec: meta.codec,
        audio_codec: meta.audio_codec,
        probed_by_ffprobe: meta.probed_by_ffprobe,
    })
}

/// 停止指定媒体或全局停止播放。
pub fn stop_video_playback(
    media_server: &Arc<OnceCell<MediaServer>>,
    playback_session: &Arc<Mutex<PlaybackSessionState>>,
    req: Option<StopVideoPlaybackRequest>,
) -> Result<(), MediaApiError> {
    let target_id = req.and_then(|request| request.media_id);
    let server = media_server.get();
    let mut guard = lock_session(playback_session);

    match target_id {
        Some(id) => {
            if let Some(server) = server {
                server.stop_media(&id);
                server.unmark_active(&id);
            }
            if guard.active_id.as_deref() == Some(id.as_str()) {
                guard.active_id = None;
            }
        }
        None => {
            guard.epoch = guard.epoch.wrapping_add(1);
            let old_id = guard.active_id.take();
            if let Some(server) = server {
                server.stop_all_active();
                if let Some(old_id) = old_id {
                    server.unmark_active(&old_id);
                }
            }
        }
    }

    Ok(())
}

/// 实时探测 FFmpeg/FFprobe 能力（不缓存）。
pub fn media_probe_capabilities() -> MediaCapabilities {
    FfmpegTools::detect().capabilities()
}

/// 退出时封住新播放请求。
pub fn mark_shutting_down(playback_session: &Arc<Mutex<PlaybackSessionState>>) {
    let mut guard = lock_session(playback_session);
    guard.shutting_down = true;
    guard.epoch = guard.epoch.wrapping_add(1);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_video_path(name: &str) -> String {
        std::env::temp_dir()
            .join(format!(
                "subtitle-master-media-ipc-{}-{name}.mp4",
                std::process::id()
            ))
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn clamp_start_ms_direct_and_policy_limits() {
        assert_eq!(clamp_start_ms(PlaybackMode::Direct, 12_345, 60_000), 0);
        assert_eq!(clamp_start_ms(PlaybackMode::Direct, u64::MAX, 0), 0);

        // 时长未知时只受 MAX_START_MS 限制。
        assert_eq!(clamp_start_ms(PlaybackMode::Remux, 0, 0), 0);
        assert_eq!(clamp_start_ms(PlaybackMode::Transcode, 5_000, 0), 5_000);
        assert_eq!(
            clamp_start_ms(PlaybackMode::Transcode, u64::MAX, 0),
            MAX_START_MS
        );
        assert_eq!(
            clamp_start_ms(PlaybackMode::Remux, MAX_START_MS + 1, 0),
            MAX_START_MS
        );

        // 时长已知时上限为 duration_ms - 1。
        assert_eq!(clamp_start_ms(PlaybackMode::Remux, 5_000, 10_000), 5_000);
        assert_eq!(clamp_start_ms(PlaybackMode::Remux, 10_000, 10_000), 9_999);
        assert_eq!(clamp_start_ms(PlaybackMode::Transcode, 99_999, 100), 99);
        assert_eq!(clamp_start_ms(PlaybackMode::Remux, 50, 1), 0);
    }

    #[tokio::test]
    async fn superseded_epoch_does_not_modify_active_session() {
        let server = MediaServer::start().await.unwrap();
        let session = Arc::new(Mutex::new(PlaybackSessionState::default()));

        let stale_epoch = begin_prepare_epoch(&session).unwrap();
        let newer_epoch = begin_prepare_epoch(&session).unwrap();
        assert_eq!(stale_epoch, 1);
        assert_eq!(newer_epoch, 2);

        let newer_id = commit_prepare_media(
            &server,
            &session,
            newer_epoch,
            &temp_video_path("newer"),
            PlaybackMode::Direct,
            None,
            None,
            0,
        )
        .unwrap();

        // 旧 epoch 在探测完成后提交：必须被拒绝，且不得清空/停止新会话。
        let error = commit_prepare_media(
            &server,
            &session,
            stale_epoch,
            &temp_video_path("stale"),
            PlaybackMode::Direct,
            None,
            None,
            0,
        )
        .unwrap_err();
        assert_eq!(error.code, "playback_superseded");
        assert_eq!(error.status, 409);

        let guard = session.lock().unwrap();
        assert_eq!(guard.epoch, newer_epoch);
        assert_eq!(guard.active_id.as_deref(), Some(newer_id.as_str()));

        let _ = server
            .shutdown_and_wait(std::time::Duration::from_secs(2))
            .await;
    }

    #[tokio::test]
    async fn local_stop_does_not_bump_epoch_or_clear_newer_active_id() {
        let server = MediaServer::start().await.unwrap();
        let cell = Arc::new(OnceCell::new());
        assert!(cell.set(server).is_ok());
        let session = Arc::new(Mutex::new(PlaybackSessionState::default()));

        let epoch1 = begin_prepare_epoch(&session).unwrap();
        let id1 = commit_prepare_media(
            cell.get().unwrap(),
            &session,
            epoch1,
            &temp_video_path("one"),
            PlaybackMode::Direct,
            None,
            None,
            0,
        )
        .unwrap();

        let epoch2 = begin_prepare_epoch(&session).unwrap();
        let id2 = commit_prepare_media(
            cell.get().unwrap(),
            &session,
            epoch2,
            &temp_video_path("two"),
            PlaybackMode::Direct,
            None,
            None,
            0,
        )
        .unwrap();
        assert_ne!(id1, id2);

        // 过期 id 的局部清理不得清空 active_id，也不得递增 epoch。
        stop_video_playback(
            &cell,
            &session,
            Some(StopVideoPlaybackRequest {
                media_id: Some(id1.clone()),
            }),
        )
        .unwrap();
        {
            let guard = session.lock().unwrap();
            assert_eq!(guard.epoch, epoch2);
            assert_eq!(guard.active_id.as_deref(), Some(id2.as_str()));
        }

        // 命中当前 active_id 的局部清理只清空 active_id，仍不递增 epoch。
        stop_video_playback(
            &cell,
            &session,
            Some(StopVideoPlaybackRequest {
                media_id: Some(id2.clone()),
            }),
        )
        .unwrap();
        {
            let guard = session.lock().unwrap();
            assert_eq!(guard.epoch, epoch2);
            assert_eq!(guard.active_id, None);
        }

        let _ = cell
            .get()
            .unwrap()
            .shutdown_and_wait(std::time::Duration::from_secs(2))
            .await;
    }

    #[tokio::test]
    async fn global_stop_bumps_epoch_clears_active_and_supersedes_inflight() {
        let server = MediaServer::start().await.unwrap();
        let cell = Arc::new(OnceCell::new());
        assert!(cell.set(server).is_ok());
        let session = Arc::new(Mutex::new(PlaybackSessionState::default()));

        let epoch = begin_prepare_epoch(&session).unwrap();
        let id = commit_prepare_media(
            cell.get().unwrap(),
            &session,
            epoch,
            &temp_video_path("global"),
            PlaybackMode::Direct,
            None,
            None,
            0,
        )
        .unwrap();
        {
            let guard = session.lock().unwrap();
            assert_eq!(guard.active_id.as_deref(), Some(id.as_str()));
        }

        stop_video_playback(&cell, &session, None).unwrap();
        {
            let guard = session.lock().unwrap();
            assert_eq!(guard.epoch, epoch + 1);
            assert_eq!(guard.active_id, None);
        }

        // 全局停止前已开始的在途 prepare 提交时必须 superseded。
        let error = commit_prepare_media(
            cell.get().unwrap(),
            &session,
            epoch,
            &temp_video_path("inflight"),
            PlaybackMode::Direct,
            None,
            None,
            0,
        )
        .unwrap_err();
        assert_eq!(error.code, "playback_superseded");

        // 带空 media_id 的请求同样按全局停止处理。
        let before = session.lock().unwrap().epoch;
        stop_video_playback(
            &cell,
            &session,
            Some(StopVideoPlaybackRequest { media_id: None }),
        )
        .unwrap();
        assert_eq!(session.lock().unwrap().epoch, before + 1);

        let _ = cell
            .get()
            .unwrap()
            .shutdown_and_wait(std::time::Duration::from_secs(2))
            .await;
    }

    #[test]
    fn empty_path_is_rejected_without_touching_session() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let cell = Arc::new(OnceCell::new());
        let session = Arc::new(Mutex::new(PlaybackSessionState::default()));
        let error = runtime
            .block_on(prepare_video_playback(
                &cell,
                &session,
                PrepareVideoPlaybackRequest {
                    path: "   ".to_string(),
                    force_transcode: false,
                    start_ms: None,
                },
            ))
            .unwrap_err();
        assert_eq!(error.code, "invalid_path");
        assert_eq!(session.lock().unwrap().epoch, 0);
    }

    #[test]
    fn stopping_down_session_rejects_prepare() {
        let session = Arc::new(Mutex::new(PlaybackSessionState::default()));
        mark_shutting_down(&session);
        {
            let guard = session.lock().unwrap();
            assert!(guard.shutting_down);
            assert_eq!(guard.epoch, 1);
        }
        let error = begin_prepare_epoch(&session).unwrap_err();
        assert_eq!(error.code, "service_shutting_down");
    }
}
