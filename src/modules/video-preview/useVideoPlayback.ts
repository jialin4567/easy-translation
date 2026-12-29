'use client';

/**
 * 跨页视频预览播放器编排 Hook。
 *
 * 支持两种播放模式：
 * - direct（`seekable: true`）：由浏览器 Range 请求承担拖动，暂停保留会话；
 * - remux / transcode（`seekable: false`）：由 FFmpeg 从 `startMs` 推流，
 *   暂停时冻结当前帧并回收子进程，播放/拖动时按目标时间重连。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
  parseMediaError,
  prepareVideoPlayback,
  probeMediaCapabilities,
  stopVideoPlayback,
  toRealTimeMs,
} from './ipc';
import type {
  ParsedMediaError,
  PrepareVideoPlaybackRequest,
  PrepareVideoPlaybackResponse,
  VideoSource,
} from './ipc';
import { NON_DIRECT_SEEK_DEBOUNCE_MS } from './seekControl';
import type { VideoSeekHandlers } from './seekControl';
import { useVideoPreviewStore } from './store';

export interface UseVideoPlaybackOptions {
  videoRef: RefObject<HTMLVideoElement | null>;
  freezeCanvasRef?: RefObject<HTMLCanvasElement | null>;
  enabledShortcuts?: boolean;
}

interface ActiveScrubState {
  token: number;
  activationId: number;
  hasPreviewed: boolean;
  targetMs: number | null;
}

function createWebBlobSession(
  source: Extract<VideoSource, { kind: 'web-blob' }>,
  activationId: number,
): PrepareVideoPlaybackResponse {
  return {
    mediaId: `web-blob-${activationId}`,
    url: source.objectUrl,
    mode: 'direct',
    seekable: true,
    streamStartMs: 0,
    durationMs: 0,
    width: 0,
    height: 0,
    codec: '',
    audioCodec: null,
    probedByFfprobe: false,
  };
}

function toReadablePlaybackError(parsed: ParsedMediaError): string {
  if (parsed.code === 'ffmpeg_required') {
    return parsed.message || '当前视频需要 FFmpeg 进行重封装或转码，请安装 FFmpeg 后重试';
  }
  if (parsed.message && parsed.message !== '未知错误') return parsed.message;
  return '视频播放失败，请更换视频文件或检查 FFmpeg 环境后重试';
}

function drawVideoFrameToCanvas(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  fallbackWidth: number,
  fallbackHeight: number,
): boolean {
  try {
    const width = video.videoWidth || fallbackWidth;
    const height = video.videoHeight || fallbackHeight;
    if (width <= 0 || height <= 0) return false;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(video, 0, 0, width, height);
    return true;
  } catch {
    return false;
  }
}

export function useVideoPlayback({
  videoRef,
  freezeCanvasRef,
  enabledShortcuts = true,
}: UseVideoPlaybackOptions) {
  const source = useVideoPreviewStore((state) => state.source);
  const videoActivationId = useVideoPreviewStore((state) => state.videoActivationId);
  const isPlaying = useVideoPreviewStore((state) => state.isPlaying);
  const playbackRate = useVideoPreviewStore((state) => state.playbackRate);
  const volume = useVideoPreviewStore((state) => state.volume);
  const muted = useVideoPreviewStore((state) => state.muted);
  const playbackSession = useVideoPreviewStore((state) => state.playbackSession);
  const playbackLoading = useVideoPreviewStore((state) => state.playbackLoading);
  const playbackError = useVideoPreviewStore((state) => state.playbackError);
  const timeMs = useVideoPreviewStore((state) => state.timeMs);
  const durationMs = useVideoPreviewStore((state) => state.durationMs);
  const videoWidth = useVideoPreviewStore((state) => state.videoWidth);
  const videoHeight = useVideoPreviewStore((state) => state.videoHeight);
  const lastDetectedMode = useVideoPreviewStore((state) => state.lastDetectedMode);
  const capabilities = useVideoPreviewStore((state) => state.capabilities);

  const [hasFreezeFrame, setHasFreezeFrame] = useState(false);

  // 5 个核心防竞态 ref：
  // playbackSeqRef：每次 prepare / 播放意图变化递增，丢弃过期异步结果；
  // activeSessionSeqRef：当前已挂载到 <video> 的会话序号（0 表示无活跃异步会话）；
  // pendingSeekOnLoadRef：direct 模式等待 metadata 就绪后要补做的真实时间定位（ms）；
  // unmountedRef：组件卸载标记，阻止卸载后继续写状态；
  // transcodeFallbackUsedRef：每个片源只允许一次 direct/remux -> transcode 自动回退。
  const playbackSeqRef = useRef(0);
  const activeSessionSeqRef = useRef(0);
  const pendingSeekOnLoadRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  const transcodeFallbackUsedRef = useRef(false);

  // 辅助 ref：跟踪后端当前活跃 mediaId、冻结帧标记与待自动播放意图。
  const activeMediaIdRef = useRef<string | null>(null);
  const hasFreezeFrameRef = useRef(false);
  const pendingPlayRef = useRef(false);

  // 拖动 / 防抖定位状态：
  // scrubTokenSeqRef：单调递增的手势身份来源；
  // activeScrubRef：当前有效指针手势（绑定 videoActivationId，可被显式定位/换源/卸载失效）；
  // seekDebounceTimerRef / pendingDebounceTargetMsRef / pendingDebounceActivationIdRef：
  // 非 direct 防抖计时器、目标时间与所属片源激活序号。
  const scrubTokenSeqRef = useRef(0);
  const activeScrubRef = useRef<ActiveScrubState | null>(null);
  const seekDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDebounceTargetMsRef = useRef<number | null>(null);
  const pendingDebounceActivationIdRef = useRef<number | null>(null);

  const updateFreezeFlag = useCallback((value: boolean) => {
    if (hasFreezeFrameRef.current === value) return;
    hasFreezeFrameRef.current = value;
    setHasFreezeFrame(value);
  }, []);

  const clearPendingSeekTimers = useCallback((invalidateScrub: boolean) => {
    if (seekDebounceTimerRef.current !== null) {
      clearTimeout(seekDebounceTimerRef.current);
      seekDebounceTimerRef.current = null;
    }
    pendingDebounceTargetMsRef.current = null;
    pendingDebounceActivationIdRef.current = null;
    if (invalidateScrub) {
      activeScrubRef.current = null;
    }
  }, []);

  const isEventSuppressionActive = useCallback((): boolean => {
    return (
      activeScrubRef.current?.hasPreviewed === true ||
      seekDebounceTimerRef.current !== null
    );
  }, []);

  const isScrubTokenValid = useCallback((token: number): boolean => {
    const scrub = activeScrubRef.current;
    if (!scrub || scrub.token !== token) return false;
    const state = useVideoPreviewStore.getState();
    return Boolean(state.source) && scrub.activationId === state.videoActivationId;
  }, []);

  const isDirectModeNow = useCallback((): boolean => {
    const state = useVideoPreviewStore.getState();
    const currentSource = state.source;
    if (!currentSource) return false;
    const hasPendingPrepare = state.playbackLoading;
    return (
      !hasPendingPrepare &&
      (currentSource.kind === 'web-blob' ||
        state.playbackSession?.seekable === true ||
        (!state.playbackSession && state.lastDetectedMode === 'direct'))
    );
  }, []);

  const clampPreviewMs = useCallback(
    (targetMs: number): number => {
      const state = useVideoPreviewStore.getState();
      const session = state.playbackSession;
      const video = videoRef.current;
      const target = Number.isFinite(targetMs) ? Math.max(0, Math.floor(targetMs)) : 0;
      const duration =
        state.durationMs ||
        session?.durationMs ||
        (video && Number.isFinite(video.duration) && video.duration > 0
          ? video.duration * 1000
          : 0);
      return duration > 0 ? Math.min(target, duration) : target;
    },
    [videoRef],
  );

  const captureFreezeFrame = useCallback(
    (video: HTMLVideoElement): boolean => {
      const canvas = freezeCanvasRef?.current;
      if (!canvas) return false;
      const state = useVideoPreviewStore.getState();
      return drawVideoFrameToCanvas(canvas, video, state.videoWidth, state.videoHeight);
    },
    [freezeCanvasRef],
  );

  const applyPendingSeek = useCallback((video: HTMLVideoElement) => {
    const pending = pendingSeekOnLoadRef.current;
    if (pending === null || !Number.isFinite(pending)) return;
    pendingSeekOnLoadRef.current = null;
    const targetSec = Math.max(0, pending) / 1000;
    const duration = video.duration;
    const safeTarget =
      Number.isFinite(duration) && duration > 0 ? Math.min(targetSec, duration) : targetSec;
    try {
      video.currentTime = safeTarget;
    } catch {
      pendingSeekOnLoadRef.current = pending;
    }
  }, []);

  const stopActiveBackendSession = useCallback(() => {
    const mediaId = activeMediaIdRef.current;
    activeMediaIdRef.current = null;
    if (!mediaId) return;
    void stopVideoPlayback({ mediaId }).catch(() => {});
  }, []);

  // 旧流媒体事件守卫：替换开始后 activeSessionSeqRef 归零，且仅在事件所属
  // <video> 的 src 确实指向当前 playbackSession 时才允许写入状态。
  const isEventForActiveSession = useCallback((video: HTMLVideoElement): boolean => {
    const state = useVideoPreviewStore.getState();
    const session = state.playbackSession;
    if (!session) return false;
    if (
      activeSessionSeqRef.current === 0 ||
      activeSessionSeqRef.current !== playbackSeqRef.current
    ) {
      return false;
    }
    return video.getAttribute('src') === session.url || video.currentSrc === session.url;
  }, []);

  const startStream = useCallback(
    async (startMs: number, forceTranscode: boolean, autoPlay: boolean): Promise<void> => {
      const initial = useVideoPreviewStore.getState();
      const currentSource = initial.source;
      const video = videoRef.current;
      if (!currentSource || currentSource.kind !== 'tauri' || !video) return;

      const activationId = initial.videoActivationId;
      const seq = playbackSeqRef.current + 1;
      playbackSeqRef.current = seq;
      activeSessionSeqRef.current = 0;
      pendingSeekOnLoadRef.current = null;
      pendingPlayRef.current = false;

      stopActiveBackendSession();

      const safeStartMs = Number.isFinite(startMs) ? Math.max(0, Math.floor(startMs)) : 0;
      initial.setPlaybackError(null);
      initial.setPlaybackLoading(true);

      try {
        const req: PrepareVideoPlaybackRequest = {
          path: currentSource.path,
          startMs: safeStartMs,
        };
        if (forceTranscode) req.forceTranscode = true;
        const res = await prepareVideoPlayback(req);

        const latestBeforeAccept = useVideoPreviewStore.getState();
        const stale =
          unmountedRef.current ||
          seq !== playbackSeqRef.current ||
          latestBeforeAccept.videoActivationId !== activationId ||
          latestBeforeAccept.source?.kind !== 'tauri' ||
          latestBeforeAccept.source.path !== currentSource.path;
        if (stale) {
          void stopVideoPlayback({ mediaId: res.mediaId }).catch(() => {});
          return;
        }

        activeMediaIdRef.current = res.mediaId;
        activeSessionSeqRef.current = seq;
        const latest = useVideoPreviewStore.getState();
        latest.setPlaybackLoading(false);
        latest.setPlaybackError(null);
        latest.setLastDetectedMode(res.mode);
        latest.setDurationMs(res.durationMs);
        latest.setVideoDimensions(res.width, res.height);
        latest.setPlaybackSession(res);
        if (res.seekable) {
          // direct 响应固定 streamStartMs=0，真实定位由前端 Range seek 完成。
          const intentMs = Number.isFinite(latest.timeMs)
            ? Math.max(0, Math.floor(latest.timeMs))
            : safeStartMs;
          pendingSeekOnLoadRef.current = intentMs > 0 ? intentMs : null;
        } else {
          pendingSeekOnLoadRef.current = null;
        }
        if (autoPlay) pendingPlayRef.current = true;
      } catch (error) {
        if (unmountedRef.current || seq !== playbackSeqRef.current) return;
        const parsed = parseMediaError(error);
        if (parsed.code === 'playback_superseded') {
          const latest = useVideoPreviewStore.getState();
          if (latest.videoActivationId === activationId) {
            latest.setPlaybackLoading(false);
          }
          return;
        }
        const latest = useVideoPreviewStore.getState();
        if (latest.videoActivationId !== activationId) return;
        latest.setPlaybackLoading(false);
        latest.setIsPlaying(false);
        latest.setPlaybackSession(null);
        latest.setPlaybackError(toReadablePlaybackError(parsed));
      }
    },
    [stopActiveBackendSession, videoRef],
  );

  const handlePlaybackFailure = useCallback(async (): Promise<void> => {
    const state = useVideoPreviewStore.getState();
    const currentSource = state.source;
    const video = videoRef.current;
    if (!currentSource) return;

    const session = state.playbackSession;
    const effectiveMode = session?.mode ?? state.lastDetectedMode ?? 'direct';

    if (
      currentSource.kind === 'tauri' &&
      effectiveMode !== 'transcode' &&
      !transcodeFallbackUsedRef.current
    ) {
      transcodeFallbackUsedRef.current = true;
      let targetMs = state.timeMs;
      if (video && session) {
        const realMs = toRealTimeMs(video.currentTime, session);
        if (Number.isFinite(realMs)) targetMs = realMs;
      }
      if (video) {
        try {
          video.pause();
        } catch {
          // ignore
        }
      }
      stopActiveBackendSession();
      const latest = useVideoPreviewStore.getState();
      latest.setPlaybackSession(null);
      latest.setIsPlaying(false);
      await startStream(targetMs, true, true);
      return;
    }

    playbackSeqRef.current += 1;
    activeSessionSeqRef.current = 0;
    pendingPlayRef.current = false;
    pendingSeekOnLoadRef.current = null;
    if (video) {
      try {
        video.pause();
      } catch {
        // ignore
      }
    }
    stopActiveBackendSession();
    const latest = useVideoPreviewStore.getState();
    latest.setIsPlaying(false);
    latest.setPlaybackLoading(false);
    latest.setPlaybackSession(null);
    latest.setPlaybackError(
      currentSource.kind === 'web-blob'
        ? '本地视频无法播放，请更换视频文件'
        : '视频播放失败，请确认视频文件可正常解码或安装 FFmpeg 后重试',
    );
  }, [startStream, stopActiveBackendSession, videoRef]);

  const playCurrentVideo = useCallback(async (): Promise<void> => {
    const video = videoRef.current;
    if (!video) return;
    const seqAtPlay = playbackSeqRef.current;
    try {
      const result = video.play();
      if (result && typeof result.then === 'function') {
        await result;
      }
      if (unmountedRef.current || seqAtPlay !== playbackSeqRef.current) return;
      const latest = useVideoPreviewStore.getState();
      if (!latest.source) return;
      latest.setIsPlaying(true);
      latest.setPlaybackError(null);
      pendingPlayRef.current = false;
    } catch {
      if (unmountedRef.current || seqAtPlay !== playbackSeqRef.current) return;
      const latest = useVideoPreviewStore.getState();
      if (!latest.source) return;
      await handlePlaybackFailure();
    }
  }, [handlePlaybackFailure, videoRef]);

  const pause = useCallback((): void => {
    // 暂停前先取消待触发的非 direct 防抖定位并清理拖动状态，避免暂停后又被定时器恢复播放。
    clearPendingSeekTimers(true);
    const video = videoRef.current;
    const state = useVideoPreviewStore.getState();
    const session = state.playbackSession;
    const currentSource = state.source;

    const needsRelease = Boolean(
      session && !session.seekable && currentSource?.kind === 'tauri',
    );

    if (needsRelease && session && video) {
      if (captureFreezeFrame(video)) {
        updateFreezeFlag(true);
      }
    }

    if (video) {
      try {
        video.pause();
      } catch {
        // ignore
      }
    }

    if (video && session) {
      const realMs = toRealTimeMs(video.currentTime, session);
      if (Number.isFinite(realMs)) state.setPlaybackTimeMs(realMs);
    }

    if (!session) {
      // 无 session 时仍可能存在待完成的播放准备请求，必须推进序号使其失效。
      playbackSeqRef.current += 1;
      activeSessionSeqRef.current = 0;
      pendingPlayRef.current = false;
      pendingSeekOnLoadRef.current = null;
      const latest = useVideoPreviewStore.getState();
      latest.setIsPlaying(false);
      latest.setPlaybackLoading(false);
      return;
    }

    if (needsRelease && session) {
      playbackSeqRef.current += 1;
      activeSessionSeqRef.current = 0;
      pendingPlayRef.current = false;
      pendingSeekOnLoadRef.current = null;
      const mediaId = session.mediaId;
      activeMediaIdRef.current = null;
      void stopVideoPlayback({ mediaId }).catch(() => {});
      const latest = useVideoPreviewStore.getState();
      latest.setPlaybackSession(null);
      latest.setIsPlaying(false);
      latest.setPlaybackLoading(false);
    } else {
      // direct 模式暂停保留会话与当前帧；推进序号同时保留当前会话事件归属。
      playbackSeqRef.current += 1;
      activeSessionSeqRef.current = playbackSeqRef.current;
      pendingPlayRef.current = false;
      state.setPlaybackLoading(false);
      state.setIsPlaying(false);
    }
  }, [captureFreezeFrame, clearPendingSeekTimers, updateFreezeFlag, videoRef]);

  const togglePlay = useCallback(async (): Promise<void> => {
    const video = videoRef.current;
    const state = useVideoPreviewStore.getState();
    if (!state.source || !video) return;

    // 切换播放前清理防抖定时器与拖动标记；已预览的 store.timeMs 会作为播放起点。
    clearPendingSeekTimers(true);

    const playing = state.isPlaying || !video.paused;
    if (playing) {
      pause();
      return;
    }

    const session = state.playbackSession;

    if (session) {
      if (session.seekable) {
        const duration =
          state.durationMs ||
          session.durationMs ||
          (Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0);
        if (duration > 0 && duration - state.timeMs <= 200) {
          state.setPlaybackTimeMs(0);
          pendingSeekOnLoadRef.current = 0;
          try {
            video.currentTime = 0;
            pendingSeekOnLoadRef.current = null;
          } catch {
            // metadata 未就绪时留给 onLoadedMetadata 处理
          }
        }
      }
      await playCurrentVideo();
      return;
    }

    if (state.source.kind === 'web-blob') {
      const localSession = createWebBlobSession(state.source, state.videoActivationId);
      activeMediaIdRef.current = null;
      activeSessionSeqRef.current = playbackSeqRef.current;
      state.setPlaybackSession(localSession);
      pendingPlayRef.current = true;
      return;
    }

    let targetMs = state.timeMs;
    if (state.durationMs > 0 && state.durationMs - targetMs <= 200) {
      targetMs = 0;
      state.setPlaybackTimeMs(0);
    }
    const forceTranscode =
      transcodeFallbackUsedRef.current || state.lastDetectedMode === 'transcode';
    await startStream(targetMs, forceTranscode, true);
  }, [clearPendingSeekTimers, pause, playCurrentVideo, startStream, videoRef]);

  const executeSeekToMs = useCallback(
    async (targetMs: number): Promise<void> => {
      const video = videoRef.current;
      const state = useVideoPreviewStore.getState();
      const currentSource = state.source;
      const target = Number.isFinite(targetMs) ? Math.max(0, Math.floor(targetMs)) : 0;

      if (!currentSource || !video) {
        state.setPlaybackTimeMs(target);
        return;
      }

      const session = state.playbackSession;
      const hasPendingPrepare = state.playbackLoading;
      const isDirect =
        !hasPendingPrepare &&
        (currentSource.kind === 'web-blob' ||
          session?.seekable === true ||
          (!session && state.lastDetectedMode === 'direct'));

      if (isDirect) {
        const duration =
          state.durationMs ||
          session?.durationMs ||
          (Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0);
        const clamped = duration > 0 ? Math.min(target, duration) : target;
        state.setPlaybackTimeMs(clamped);
        if (video.readyState >= 1) {
          try {
            video.currentTime = clamped / 1000;
            pendingSeekOnLoadRef.current = null;
          } catch {
            pendingSeekOnLoadRef.current = clamped;
          }
        } else {
          pendingSeekOnLoadRef.current = clamped;
        }
        return;
      }

      const isCurrentlyPlaying = state.isPlaying || !video.paused;
      state.setPlaybackTimeMs(target);

      if (!isCurrentlyPlaying) {
        // 未播放时清理/取消当前会话与待完成的播放准备请求，避免旧响应继续生效。
        playbackSeqRef.current += 1;
        activeSessionSeqRef.current = 0;
        pendingPlayRef.current = false;
        pendingSeekOnLoadRef.current = null;
        if (session) {
          const mediaId = session.mediaId;
          activeMediaIdRef.current = null;
          void stopVideoPlayback({ mediaId }).catch(() => {});
          state.setPlaybackSession(null);
        }
        state.setPlaybackLoading(false);
        return;
      }

      const forceTranscode =
        transcodeFallbackUsedRef.current || state.lastDetectedMode === 'transcode';
      await startStream(target, forceTranscode, true);
    },
    [startStream, videoRef],
  );

  const seekToMs = useCallback(
    async (targetMs: number): Promise<void> => {
      // 外部显式定位（如 jumpToCueMs）立即作废旧手势与待触发的防抖定位，避免旧状态覆盖跳转结果。
      clearPendingSeekTimers(true);
      await executeSeekToMs(targetMs);
    },
    [clearPendingSeekTimers, executeSeekToMs],
  );

  const jumpToCueMs = useCallback(
    async (startMs: number, endMs: number): Promise<void> => {
      const start = Number.isFinite(startMs) ? Math.max(0, startMs) : 0;
      const end = Number.isFinite(endMs) ? Math.max(0, endMs) : start;
      const target = start + Math.min(300, Math.floor(Math.max(0, end - start) / 2));
      await seekToMs(target);
    },
    [seekToMs],
  );

  const beginScrub = useCallback((): number => {
    const token = scrubTokenSeqRef.current + 1;
    scrubTokenSeqRef.current = token;
    const state = useVideoPreviewStore.getState();
    const activationId = state.source ? state.videoActivationId : -1;
    // 尚未产生新定位意图：保留已接受的防抖步进，也不开启旧流事件抑制。
    activeScrubRef.current = {
      token,
      activationId,
      hasPreviewed: false,
      targetMs: null,
    };
    return token;
  }, []);

  const previewSeekMs = useCallback(
    (targetMs: number, token: number): void => {
      if (!isScrubTokenValid(token)) return;
      const scrub = activeScrubRef.current;
      if (!scrub) return;
      const state = useVideoPreviewStore.getState();
      if (!state.source) return;
      const video = videoRef.current;
      const clamped = clampPreviewMs(targetMs);
      // 产生真实新定位意图后，先前已接受的防抖步进不得再提交。
      clearPendingSeekTimers(false);
      scrub.hasPreviewed = true;
      scrub.targetMs = clamped;
      // 立即写入 store，让 ASS DOM 与 PGS canvas 覆盖层实时跟随。
      state.setPlaybackTimeMs(clamped);
      if (isDirectModeNow()) {
        if (video) {
          if (video.readyState >= 1) {
            try {
              video.currentTime = clamped / 1000;
              pendingSeekOnLoadRef.current = null;
            } catch {
              pendingSeekOnLoadRef.current = clamped;
            }
          } else {
            pendingSeekOnLoadRef.current = clamped;
          }
        }
        return;
      }
      // 非 direct：保持拖动标记，等待 commitSeekMs；拖动期间绝不重启 FFmpeg。
    },
    [
      clampPreviewMs,
      clearPendingSeekTimers,
      isDirectModeNow,
      isScrubTokenValid,
      videoRef,
    ],
  );

  const commitSeekMs = useCallback(
    async (token: number, targetMs?: number): Promise<void> => {
      if (!isScrubTokenValid(token)) return;
      const scrub = activeScrubRef.current;
      if (!scrub) return;
      if (!scrub.hasPreviewed && targetMs === undefined) {
        // 原位释放：不打断先前已接受的防抖定位，也不新建定位。
        activeScrubRef.current = null;
        return;
      }
      const effective = targetMs !== undefined ? targetMs : scrub.targetMs;
      activeScrubRef.current = null;
      clearPendingSeekTimers(false);
      if (effective === null || !Number.isFinite(effective)) return;
      const state = useVideoPreviewStore.getState();
      if (!state.source) return;
      await executeSeekToMs(effective);
    },
    [clearPendingSeekTimers, executeSeekToMs, isScrubTokenValid],
  );

  const cancelScrub = useCallback((token: number): void => {
    // 只释放仍属于当前手势的标记；迟到的取消不得清掉更新的手势或已接受的防抖定位。
    if (activeScrubRef.current?.token === token) {
      activeScrubRef.current = null;
    }
  }, []);

  const seekImmediateMs = useCallback(
    async (targetMs: number): Promise<void> => {
      await seekToMs(targetMs);
    },
    [seekToMs],
  );

  const seekDebouncedMs = useCallback(
    (targetMs: number): void => {
      const state = useVideoPreviewStore.getState();
      if (!state.source) return;
      const clamped = clampPreviewMs(targetMs);
      if (isDirectModeNow()) {
        void seekToMs(clamped);
        return;
      }
      // 非 direct：字幕/覆盖层立即跟随预览，但延迟合并 FFmpeg 重启。
      state.setPlaybackTimeMs(clamped);
      pendingDebounceTargetMsRef.current = clamped;
      pendingDebounceActivationIdRef.current = state.videoActivationId;
      if (seekDebounceTimerRef.current !== null) {
        clearTimeout(seekDebounceTimerRef.current);
      }
      seekDebounceTimerRef.current = setTimeout(() => {
        seekDebounceTimerRef.current = null;
        const target = pendingDebounceTargetMsRef.current;
        const activationId = pendingDebounceActivationIdRef.current;
        pendingDebounceTargetMsRef.current = null;
        pendingDebounceActivationIdRef.current = null;
        if (target === null || unmountedRef.current) return;
        const latest = useVideoPreviewStore.getState();
        if (!latest.source || latest.videoActivationId !== activationId) return;
        void executeSeekToMs(target);
      }, NON_DIRECT_SEEK_DEBOUNCE_MS);
    },
    [clampPreviewMs, executeSeekToMs, isDirectModeNow, seekToMs],
  );

  const flushDebouncedSeek = useCallback(async (): Promise<void> => {
    if (
      seekDebounceTimerRef.current === null ||
      pendingDebounceTargetMsRef.current === null
    ) {
      return;
    }
    clearTimeout(seekDebounceTimerRef.current);
    seekDebounceTimerRef.current = null;
    const target = pendingDebounceTargetMsRef.current;
    const activationId = pendingDebounceActivationIdRef.current;
    pendingDebounceTargetMsRef.current = null;
    pendingDebounceActivationIdRef.current = null;
    const latest = useVideoPreviewStore.getState();
    if (!latest.source || latest.videoActivationId !== activationId) return;
    await executeSeekToMs(target);
  }, [executeSeekToMs]);

  const seekHandlers = useMemo<VideoSeekHandlers>(
    () => ({
      beginScrub,
      previewSeekMs,
      commitSeekMs,
      cancelScrub,
      seekImmediateMs,
      seekDebouncedMs,
      flushDebouncedSeek,
    }),
    [
      beginScrub,
      previewSeekMs,
      commitSeekMs,
      cancelScrub,
      seekImmediateMs,
      seekDebouncedMs,
      flushDebouncedSeek,
    ],
  );

  const handleLoadedMetadata = useCallback((): void => {
    const video = videoRef.current;
    if (!video) return;
    if (!isEventForActiveSession(video)) return;
    const state = useVideoPreviewStore.getState();
    const session = state.playbackSession;
    if (!session) return;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      state.setVideoDimensions(video.videoWidth, video.videoHeight);
    }
    if (Number.isFinite(video.duration)) {
      const localMs = Math.round(video.duration * 1000);
      if (session.seekable) {
        if (video.duration > 0) state.setDurationMs(localMs);
      } else if (state.durationMs <= 0 && video.duration >= 0) {
        const startMs = Number.isFinite(session.streamStartMs)
          ? Math.max(0, session.streamStartMs)
          : 0;
        state.setDurationMs(startMs + localMs);
      }
    }
    if (session.seekable) {
      applyPendingSeek(video);
    }
  }, [applyPendingSeek, isEventForActiveSession, videoRef]);

  const handleTimeUpdate = useCallback((): void => {
    const video = videoRef.current;
    if (!video) return;
    // 已预览的拖动或防抖等待期间，旧流的 timeupdate 不得覆盖预览中的 timeMs。
    if (isEventSuppressionActive()) return;
    if (!isEventForActiveSession(video)) return;
    const state = useVideoPreviewStore.getState();
    const session = state.playbackSession;
    if (!session) return;
    const realMs = toRealTimeMs(video.currentTime, session);
    if (Number.isFinite(realMs)) {
      state.setPlaybackTimeMs(realMs);
    }
    if (hasFreezeFrameRef.current && !video.paused) {
      updateFreezeFlag(false);
    }
  }, [isEventForActiveSession, isEventSuppressionActive, updateFreezeFlag, videoRef]);

  const handleEnded = useCallback((): void => {
    const video = videoRef.current;
    if (!video) return;
    // 已预览的拖动或防抖等待期间，旧流 EOF 不得提前清除 isPlaying 或回收会话。
    if (isEventSuppressionActive()) return;
    if (!isEventForActiveSession(video)) return;
    const state = useVideoPreviewStore.getState();
    const session = state.playbackSession;
    state.setIsPlaying(false);
    if (session) {
      const realMs = toRealTimeMs(video.currentTime, session);
      if (Number.isFinite(realMs)) state.setPlaybackTimeMs(realMs);
    }
    if (session && !session.seekable) {
      if (captureFreezeFrame(video)) {
        updateFreezeFlag(true);
      }
      playbackSeqRef.current += 1;
      activeSessionSeqRef.current = 0;
      pendingPlayRef.current = false;
      pendingSeekOnLoadRef.current = null;
      const mediaId = session.mediaId;
      activeMediaIdRef.current = null;
      void stopVideoPlayback({ mediaId }).catch(() => {});
      const latest = useVideoPreviewStore.getState();
      latest.setPlaybackSession(null);
      latest.setPlaybackLoading(false);
    }
  }, [
    captureFreezeFrame,
    isEventForActiveSession,
    isEventSuppressionActive,
    updateFreezeFlag,
    videoRef,
  ]);

  const handleError = useCallback((): void => {
    const video = videoRef.current;
    if (!video) return;
    if (!isEventForActiveSession(video)) return;
    const state = useVideoPreviewStore.getState();
    if (!state.source) return;
    if (!video.hasAttribute('src') && !video.currentSrc) return;
    void handlePlaybackFailure();
  }, [handlePlaybackFailure, isEventForActiveSession, videoRef]);

  // 能力快照：挂载时实时探测并写入共享 Store。
  useEffect(() => {
    let cancelled = false;
    void probeMediaCapabilities().then((caps) => {
      if (cancelled || unmountedRef.current) return;
      useVideoPreviewStore.getState().setCapabilities(caps);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 卸载清理：保留共享 source 与 timeMs，仅暂停并停止后端活跃会话。
  useEffect(() => {
    unmountedRef.current = false;
    const video = videoRef.current;
    return () => {
      unmountedRef.current = true;
      clearPendingSeekTimers(true);
      playbackSeqRef.current += 1;
      activeSessionSeqRef.current = 0;
      pendingSeekOnLoadRef.current = null;
      pendingPlayRef.current = false;
      if (video) {
        try {
          video.pause();
        } catch {
          // ignore
        }
        if (video.hasAttribute('src')) {
          video.removeAttribute('src');
          if (typeof video.load === 'function') video.load();
        }
      }
      const mediaId = activeMediaIdRef.current;
      activeMediaIdRef.current = null;
      if (mediaId) {
        void stopVideoPlayback({ mediaId }).catch(() => {});
      }
      useVideoPreviewStore.getState().resetPlayback();
    };
  }, [clearPendingSeekTimers, videoRef]);

  // 按 videoActivationId 驱动片源切换与初始探测。
  useEffect(() => {
    const state = useVideoPreviewStore.getState();
    const currentSource = state.source;
    const activationId = state.videoActivationId;
    const video = videoRef.current;

    clearPendingSeekTimers(true);

    const seq = playbackSeqRef.current + 1;
    playbackSeqRef.current = seq;
    activeSessionSeqRef.current = 0;
    pendingSeekOnLoadRef.current = null;
    pendingPlayRef.current = false;
    transcodeFallbackUsedRef.current = false;
    updateFreezeFlag(false);

    if (video) {
      try {
        video.pause();
      } catch {
        // ignore
      }
      if (video.hasAttribute('src')) {
        video.removeAttribute('src');
        if (typeof video.load === 'function') video.load();
      }
    }
    stopActiveBackendSession();

    if (!currentSource) {
      useVideoPreviewStore.getState().resetPlayback();
      return;
    }

    if (currentSource.kind === 'web-blob') {
      const latest = useVideoPreviewStore.getState();
      activeSessionSeqRef.current = seq;
      pendingSeekOnLoadRef.current = latest.timeMs > 0 ? latest.timeMs : null;
      latest.setPlaybackError(null);
      latest.setPlaybackLoading(false);
      latest.setLastDetectedMode('direct');
      latest.setPlaybackSession(
        createWebBlobSession(currentSource, activationId),
      );
      return;
    }

    const startMs = Number.isFinite(state.timeMs) ? Math.max(0, Math.floor(state.timeMs)) : 0;
    state.setPlaybackError(null);
    state.setPlaybackLoading(true);
    state.setPlaybackSession(null);

    void prepareVideoPlayback({ path: currentSource.path, startMs })
      .then((res) => {
        const latestBeforeAccept = useVideoPreviewStore.getState();
        const stale =
          unmountedRef.current ||
          seq !== playbackSeqRef.current ||
          latestBeforeAccept.videoActivationId !== activationId ||
          latestBeforeAccept.source?.kind !== 'tauri' ||
          latestBeforeAccept.source.path !== currentSource.path;
        if (stale) {
          void stopVideoPlayback({ mediaId: res.mediaId }).catch(() => {});
          return;
        }

        const latest = useVideoPreviewStore.getState();
        latest.setPlaybackLoading(false);
        latest.setPlaybackError(null);
        latest.setLastDetectedMode(res.mode);
        latest.setDurationMs(res.durationMs);
        latest.setVideoDimensions(res.width, res.height);

        if (res.seekable) {
          activeMediaIdRef.current = res.mediaId;
          activeSessionSeqRef.current = seq;
          pendingSeekOnLoadRef.current = latest.timeMs > 0 ? latest.timeMs : null;
          latest.setPlaybackSession(res);
        } else {
          // remux/transcode：探测阶段不提前启动拉流，释放保护槽，播放时再按当前时间推流。
          activeMediaIdRef.current = null;
          activeSessionSeqRef.current = 0;
          pendingSeekOnLoadRef.current = null;
          void stopVideoPlayback({ mediaId: res.mediaId }).catch(() => {});
          latest.setPlaybackSession(null);
        }
      })
      .catch((error) => {
        if (unmountedRef.current || seq !== playbackSeqRef.current) return;
        const parsed = parseMediaError(error);
        if (parsed.code === 'playback_superseded') {
          const latest = useVideoPreviewStore.getState();
          if (latest.videoActivationId === activationId) {
            latest.setPlaybackLoading(false);
          }
          return;
        }
        const latest = useVideoPreviewStore.getState();
        if (latest.videoActivationId !== activationId) return;
        latest.setPlaybackLoading(false);
        latest.setPlaybackError(toReadablePlaybackError(parsed));
      });
  }, [
    clearPendingSeekTimers,
    stopActiveBackendSession,
    updateFreezeFlag,
    videoActivationId,
    videoRef,
  ]);

  // 同步 <video> 的受控 DOM 属性，并在就绪时走双路径恢复。
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    try {
      video.playbackRate = playbackRate;
    } catch {
      // 某些 WebView 对异常倍速会抛错
    }
    try {
      video.volume = volume;
    } catch {
      // ignore
    }
    video.muted = muted;

    if (!playbackSession) {
      if (video.hasAttribute('src')) {
        try {
          video.pause();
        } catch {
          // ignore
        }
        video.removeAttribute('src');
        if (typeof video.load === 'function') video.load();
      }
      return;
    }

    let srcChanged = false;
    if (video.getAttribute('src') !== playbackSession.url) {
      video.src = playbackSession.url;
      srcChanged = true;
      if (typeof video.load === 'function') video.load();
    }

    if (video.readyState >= 1) {
      if (playbackSession.seekable) {
        applyPendingSeek(video);
      } else if (srcChanged) {
        try {
          video.currentTime = 0;
        } catch {
          // ignore
        }
      }
    }

    if (pendingPlayRef.current) {
      pendingPlayRef.current = false;
      void playCurrentVideo();
    }
  }, [
    applyPendingSeek,
    muted,
    playCurrentVideo,
    playbackRate,
    playbackSession,
    videoRef,
    volume,
  ]);

  // 全局快捷键：Space 播放/暂停，M 切换静音。
  useEffect(() => {
    if (!enabledShortcuts || !source) return;
    if (typeof window === 'undefined') return;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (typeof document !== 'undefined' && document.querySelector('[role="dialog"]')) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable) return;
        const tag = target.tagName ? target.tagName.toUpperCase() : '';
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          tag === 'BUTTON' ||
          tag === 'A'
        ) {
          return;
        }
      }

      if (event.key === ' ' || event.key === 'Spacebar' || event.code === 'Space') {
        event.preventDefault();
        void togglePlay();
      } else if (event.key === 'm' || event.key === 'M') {
        event.preventDefault();
        const state = useVideoPreviewStore.getState();
        state.setMuted(!state.muted);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [enabledShortcuts, source, togglePlay]);

  return {
    source,
    videoActivationId,
    isPlaying,
    playbackRate,
    volume,
    muted,
    playbackSession,
    playbackLoading,
    playbackError,
    timeMs,
    durationMs,
    videoWidth,
    videoHeight,
    lastDetectedMode,
    capabilities,
    hasFreezeFrame,
    togglePlay,
    pause,
    seekToMs,
    jumpToCueMs,
    seekHandlers,
    onLoadedMetadata: handleLoadedMetadata,
    onTimeUpdate: handleTimeUpdate,
    onEnded: handleEnded,
    onError: handleError,
  };
}
