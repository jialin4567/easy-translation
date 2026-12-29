'use client';

/**
 * 可复用的本地真实视频播放控制条（SRT→ASS 与 ASS→PGS 共用）。
 *
 * 状态与播放动作分离：
 * - 片源、会话、时间/时长、倍速/音量/静音等状态统一来自 `useVideoPreviewStore`；
 * - 播放/暂停与拖动定位由调用方通过 `onTogglePlay` / `onSeek` 注入
 *   （来自 `useVideoPlayback`，确保与舞台 `<video>` 生命周期一致）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import { isTauriRuntime } from '@/lib/tauri';
import { parseMediaError, pickLocalVideoFile } from './ipc';
import type { PlaybackMode } from './ipc';
import {
  SEEK_SLIDER_STEP_MS,
  SEEK_STEP_LARGE_MS,
  SEEK_STEP_SMALL_MS,
  clampSeekMs,
  resolveSeekShortcutAction,
} from './seekControl';
import type { VideoSeekHandlers } from './seekControl';
import { useVideoPreviewStore } from './store';

const PLAYBACK_RATES: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2];

const MODE_LABELS: Record<PlaybackMode, string> = {
  direct: '直出',
  remux: '无损换壳',
  transcode: '实时转码',
};

const MODE_BADGE_CLASSES: Record<PlaybackMode, string> = {
  direct: 'border-ok/40 bg-ok-dim text-ok-soft',
  remux: 'border-accent/40 bg-accent-dim text-accent',
  transcode: 'border-info/40 bg-info-dim text-info',
};

export interface VideoPlayerBarProps {
  /** 切换播放/暂停（来自 `useVideoPlayback`）。 */
  onTogglePlay: () => void | Promise<void>;
  /** 跳转到指定毫秒（来自 `useVideoPlayback.seekToMs`）。 */
  onSeek: (ms: number) => void | Promise<void>;
  /** 可选：解耦拖动/提交/防抖定位处理器（来自 `useVideoPlayback.seekHandlers`）。 */
  seekHandlers?: VideoSeekHandlers;
  /** 可选：上一条字幕跳转。 */
  onPrevCue?: () => void;
  /** 可选：下一条字幕跳转。 */
  onNextCue?: () => void;
  /** 可选：当前是否存在可跳转的字幕条目。 */
  hasCues?: boolean;
  /** 后端尚未给出真实时长时的兜底总时长（毫秒）。 */
  fallbackDurationMs?: number;
  /** 移除视频前回调（例如先调用 `pause()` 冻结当前帧）。 */
  onBeforeClear?: () => void;
  className?: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatClock(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

function isTimelineKeyboardTarget(
  target: EventTarget | null,
  currentTarget: EventTarget | null,
): boolean {
  if (!target) return false;
  if (target === currentTarget) return true;
  const element = target as {
    dataset?: { timelineScrubber?: string };
    getAttribute?: (name: string) => string | null;
  };
  return (
    element.dataset?.timelineScrubber === 'true' ||
    element.getAttribute?.('data-timeline-scrubber') === 'true'
  );
}

function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"
    />
  );
}

export function VideoPlayerBar({
  onTogglePlay,
  onSeek,
  seekHandlers,
  onPrevCue,
  onNextCue,
  hasCues,
  fallbackDurationMs,
  onBeforeClear,
  className,
}: VideoPlayerBarProps) {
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

  const setVideoSource = useVideoPreviewStore((state) => state.setVideoSource);
  const clearVideoSource = useVideoPreviewStore((state) => state.clearVideoSource);
  const setPlaybackError = useVideoPreviewStore((state) => state.setPlaybackError);
  const setPlaybackRate = useVideoPreviewStore((state) => state.setPlaybackRate);
  const setVolume = useVideoPreviewStore((state) => state.setVolume);
  const setMuted = useVideoPreviewStore((state) => state.setMuted);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [picking, setPicking] = useState(false);
  const isPointerDraggingRef = useRef(false);
  const isPointerDragInvalidatedRef = useRef(false);
  const hasDragValueChangedRef = useRef(false);
  const latestDragTargetRef = useRef<number | null>(null);
  const activeScrubTokenRef = useRef<number | null>(null);
  const seekHandlersRef = useRef(seekHandlers);

  useEffect(() => {
    seekHandlersRef.current = seekHandlers;
  }, [seekHandlers]);

  const finishPointerDrag = useCallback((): void => {
    if (!isPointerDraggingRef.current) return;
    isPointerDraggingRef.current = false;
    const wasInvalidated = isPointerDragInvalidatedRef.current;
    isPointerDragInvalidatedRef.current = false;
    const changed = hasDragValueChangedRef.current;
    const target = latestDragTargetRef.current;
    const token = activeScrubTokenRef.current;
    hasDragValueChangedRef.current = false;
    latestDragTargetRef.current = null;
    activeScrubTokenRef.current = null;
    if (wasInvalidated) return;
    if (changed && target !== null) {
      if (seekHandlers && token !== null) {
        void seekHandlers.commitSeekMs(token, target);
      } else {
        void onSeek(target);
      }
    } else if (seekHandlers && token !== null) {
      seekHandlers.cancelScrub(token);
    }
  }, [onSeek, seekHandlers]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleWindowBlur = (): void => {
      finishPointerDrag();
    };
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [finishPointerDrag]);

  // 换源后旧片源手势立即失效；若指针仍按住，保留“拖动中但已失效”状态直到本轮指针交互结束。
  useEffect(() => {
    const token = activeScrubTokenRef.current;
    activeScrubTokenRef.current = null;
    hasDragValueChangedRef.current = false;
    latestDragTargetRef.current = null;
    if (isPointerDraggingRef.current) {
      isPointerDragInvalidatedRef.current = true;
    } else {
      isPointerDragInvalidatedRef.current = false;
    }
    if (token !== null) seekHandlersRef.current?.cancelScrub(token);
  }, [videoActivationId]);

  useEffect(
    () => () => {
      const token = activeScrubTokenRef.current;
      isPointerDraggingRef.current = false;
      isPointerDragInvalidatedRef.current = false;
      hasDragValueChangedRef.current = false;
      latestDragTargetRef.current = null;
      activeScrubTokenRef.current = null;
      if (token !== null) seekHandlersRef.current?.cancelScrub(token);
    },
    [],
  );

  const openPicker = async (): Promise<void> => {
    if (isTauriRuntime()) {
      if (picking) return;
      setPicking(true);
      try {
        const picked = await pickLocalVideoFile();
        if (picked) setVideoSource(picked);
      } catch (error) {
        const parsed = parseMediaError(error);
        setPlaybackError(parsed.message || '选择本地视频失败');
      } finally {
        setPicking(false);
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      setPlaybackError('当前环境不支持本地视频预览');
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    setVideoSource({ kind: 'web-blob', objectUrl, name: file.name });
  };

  const handleClear = (): void => {
    onBeforeClear?.();
    clearVideoSource();
  };

  const hiddenFileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept="video/*"
      className="hidden"
      onChange={handleFileInputChange}
    />
  );

  const showFfmpegHint = Boolean(
    playbackError &&
      (playbackError.toLowerCase().includes('ffmpeg') ||
        playbackError.includes('ffmpeg_required')),
  );

  const errorBanner = playbackError ? (
    <div
      role="alert"
      className="flex w-full items-start gap-2 rounded-md border border-danger/40 bg-danger-dim px-2.5 py-1.5 text-[0.75rem] leading-relaxed text-danger-strong"
    >
      <div className="min-w-0 flex-1">
        <div className="break-words">{playbackError}</div>
        {showFfmpegHint && (
          <div className="mt-0.5 text-fg-dim">
            请安装 FFmpeg 并确保其在 PATH 中，或将其放入程序 bin/ 目录后重试。
          </div>
        )}
      </div>
      <button
        type="button"
        aria-label="关闭错误提示"
        title="关闭错误提示"
        onClick={() => setPlaybackError(null)}
        className="shrink-0 rounded px-1.5 py-0.5 leading-none text-danger-strong transition-colors hover:bg-danger/20"
      >
        ×
      </button>
    </div>
  ) : null;

  if (!source) {
    return (
      <div
        className={[
          'flex shrink-0 flex-col gap-1.5',
          className ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {hiddenFileInput}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void openPicker()}
            disabled={picking}
            title="支持 MP4 / WebM 直出；MKV / HEVC 等格式需 FFmpeg 无损换壳或实时转码"
            className="flex items-center gap-1.5 rounded-md border border-accent/60 bg-accent-dim px-3 py-1 text-[0.8125rem] font-semibold text-accent transition-colors hover:bg-accent/20 disabled:cursor-wait disabled:opacity-60"
          >
            {picking ? (
              <Spinner />
            ) : (
              <span aria-hidden="true" className="text-[0.75rem]">
                ▶
              </span>
            )}
            <span>{picking ? '正在选择…' : '加载本地视频'}</span>
          </button>
          <span className="text-[0.72rem] text-fg-faint">
            未加载视频时使用模拟画布预览
          </span>
        </div>
        {errorBanner}
      </div>
    );
  }

  const displayWidth = videoWidth > 0 ? videoWidth : (playbackSession?.width ?? 0);
  const displayHeight = videoHeight > 0 ? videoHeight : (playbackSession?.height ?? 0);
  const resolutionText =
    displayWidth > 0 && displayHeight > 0 ? `${displayWidth}×${displayHeight}` : null;

  const mode: PlaybackMode | null =
    lastDetectedMode ?? playbackSession?.mode ?? null;

  const effectiveDurationMs = Math.max(durationMs, fallbackDurationMs ?? 0, 1);
  const clampedTimeMs = Math.min(Math.max(timeMs, 0), effectiveDurationMs);
  const cueButtonsDisabled = hasCues === false;
  const rateOptions = PLAYBACK_RATES.includes(playbackRate)
    ? PLAYBACK_RATES
    : [...PLAYBACK_RATES, playbackRate].sort((a, b) => a - b);

  const handleSeekPointerDown = (event: ReactPointerEvent<HTMLInputElement>): void => {
    isPointerDraggingRef.current = true;
    isPointerDragInvalidatedRef.current = false;
    hasDragValueChangedRef.current = false;
    latestDragTargetRef.current = null;
    activeScrubTokenRef.current = seekHandlers ? seekHandlers.beginScrub() : null;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleSeekSliderChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const nextMs = clampSeekMs(Number(event.target.value), effectiveDurationMs);
    if (isPointerDraggingRef.current) {
      if (isPointerDragInvalidatedRef.current) return;
      hasDragValueChangedRef.current = true;
      latestDragTargetRef.current = nextMs;
      const token = activeScrubTokenRef.current;
      if (seekHandlers && token !== null) seekHandlers.previewSeekMs(nextMs, token);
      else if (!seekHandlers) void onSeek(nextMs);
      return;
    }
    if (seekHandlers) seekHandlers.seekDebouncedMs(nextMs);
    else void onSeek(nextMs);
  };

  const handleTimelineKeyDown = (event: ReactKeyboardEvent<HTMLElement>): boolean => {
    if (!isTimelineKeyboardTarget(event.target, event.currentTarget)) return false;
    const action = resolveSeekShortcutAction({
      key: event.key,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      repeat: event.repeat,
      currentTimeMs: clampedTimeMs,
      durationMs: effectiveDurationMs,
    });
    if (!action) return false;
    event.preventDefault();
    if (action.type === 'ignore') return true;
    if (action.type === 'togglePlay') {
      void onTogglePlay();
      return true;
    }
    if (action.immediate) {
      if (seekHandlers) void seekHandlers.seekImmediateMs(action.targetMs);
      else void onSeek(action.targetMs);
      return true;
    }
    if (seekHandlers) seekHandlers.seekDebouncedMs(action.targetMs);
    else void onSeek(action.targetMs);
    return true;
  };

  const handleTimelineKeyUp = (event: ReactKeyboardEvent<HTMLElement>): boolean => {
    if (!isTimelineKeyboardTarget(event.target, event.currentTarget)) return false;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      void seekHandlers?.flushDebouncedSeek();
      return true;
    }
    return false;
  };

  const stopKeyboardBubble = (event: ReactKeyboardEvent<HTMLElement>): void => {
    (event as { stopPropagation?: () => void }).stopPropagation?.();
  };

  const handleSliderKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (handleTimelineKeyDown(event)) stopKeyboardBubble(event);
  };

  const handleSliderKeyUp = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (handleTimelineKeyUp(event)) stopKeyboardBubble(event);
  };

  const stepSeekBy = (deltaMs: number): void => {
    const target = clampSeekMs(clampedTimeMs + deltaMs, effectiveDurationMs);
    if (seekHandlers) seekHandlers.seekDebouncedMs(target);
    else void onSeek(target);
  };

  return (
    <div
      className={[
        'flex shrink-0 flex-col gap-1.5 rounded-lg border border-line bg-panel/80 p-2.5 shadow-md backdrop-blur-sm',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {hiddenFileInput}

      {/* 顶行：片源信息与操作 */}
      <div className="flex flex-wrap items-center gap-2 text-[0.75rem]">
        <span
          className="min-w-0 max-w-[18rem] truncate font-medium text-fg"
          title={source.name}
        >
          {source.name}
        </span>
        {resolutionText && (
          <span className="rounded border border-line-soft bg-elevated px-1.5 py-0.5 font-mono text-[0.7rem] text-fg-dim">
            {resolutionText}
          </span>
        )}
        {mode && (
          <span
            className={[
              'rounded border px-1.5 py-0.5 text-[0.7rem] font-semibold',
              MODE_BADGE_CLASSES[mode],
            ].join(' ')}
          >
            {MODE_LABELS[mode]}
          </span>
        )}
        {playbackLoading && (
          <span className="flex items-center gap-1 text-fg-dim" role="status">
            <Spinner />
            <span>加载中…</span>
          </span>
        )}
        <span className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            title="更换本地视频"
            onClick={() => void openPicker()}
            disabled={picking}
            className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:cursor-wait disabled:opacity-60"
          >
            换片
          </button>
          <button
            type="button"
            title="移除视频并切回模拟画布"
            onClick={handleClear}
            className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.75rem] text-fg-dim transition-colors hover:border-danger/50 hover:text-danger-strong"
          >
            移除视频
          </button>
        </span>
      </div>

      {/* 错误提示条 */}
      {errorBanner}

      {/* 进度滑块与步进控制 */}
      <div
        tabIndex={0}
        onKeyDown={handleTimelineKeyDown}
        onKeyUp={handleTimelineKeyUp}
        className="flex flex-col gap-1 rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
      >
        <input
          type="range"
          aria-label="视频播放进度"
          data-timeline-scrubber="true"
          min={0}
          max={effectiveDurationMs}
          step={SEEK_SLIDER_STEP_MS}
          value={clampedTimeMs}
          aria-valuetext={formatClock(clampedTimeMs)}
          onChange={handleSeekSliderChange}
          onPointerDown={handleSeekPointerDown}
          onPointerUp={finishPointerDrag}
          onPointerCancel={finishPointerDrag}
          onLostPointerCapture={finishPointerDrag}
          onKeyDown={handleSliderKeyDown}
          onKeyUp={handleSliderKeyUp}
          className="w-full cursor-pointer"
        />
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            title="后退 10 秒 (Shift+←)"
            aria-label="后退 10 秒 (Shift+←)"
            onClick={() => stepSeekBy(-SEEK_STEP_LARGE_MS)}
            className="rounded-md border border-line bg-elevated px-1.5 py-0.5 text-[0.7rem] text-fg transition-colors hover:border-line-strong"
          >
            -10s
          </button>
          <button
            type="button"
            title="后退 1 秒 (←)"
            aria-label="后退 1 秒 (←)"
            onClick={() => stepSeekBy(-SEEK_STEP_SMALL_MS)}
            className="rounded-md border border-line bg-elevated px-1.5 py-0.5 text-[0.7rem] text-fg transition-colors hover:border-line-strong"
          >
            -1s
          </button>
          <button
            type="button"
            title="前进 1 秒 (→)"
            aria-label="前进 1 秒 (→)"
            onClick={() => stepSeekBy(SEEK_STEP_SMALL_MS)}
            className="rounded-md border border-line bg-elevated px-1.5 py-0.5 text-[0.7rem] text-fg transition-colors hover:border-line-strong"
          >
            +1s
          </button>
          <button
            type="button"
            title="前进 10 秒 (Shift+→)"
            aria-label="前进 10 秒 (Shift+→)"
            onClick={() => stepSeekBy(SEEK_STEP_LARGE_MS)}
            className="rounded-md border border-line bg-elevated px-1.5 py-0.5 text-[0.7rem] text-fg transition-colors hover:border-line-strong"
          >
            +10s
          </button>
        </div>
      </div>

      {/* 控制条 */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[0.75rem]">
        <div className="flex items-center gap-1.5">
          {onPrevCue && (
            <button
              type="button"
              title="上一条字幕"
              onClick={onPrevCue}
              disabled={cueButtonsDisabled}
              className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-40"
            >
              ‹ 上一条
            </button>
          )}
          <button
            type="button"
            title={isPlaying ? '暂停（Space）' : '播放（Space）'}
            aria-label={isPlaying ? '暂停（Space）' : '播放（Space）'}
            aria-pressed={isPlaying}
            onClick={() => void onTogglePlay()}
            className={[
              'rounded-md border px-3 py-1 text-[0.8125rem] transition-colors',
              isPlaying
                ? 'border-accent bg-accent-dim font-semibold text-accent'
                : 'border-line bg-elevated text-fg hover:border-line-strong',
            ].join(' ')}
          >
            {isPlaying ? '暂停' : '播放'}
          </button>
          {onNextCue && (
            <button
              type="button"
              title="下一条字幕"
              onClick={onNextCue}
              disabled={cueButtonsDisabled}
              className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-40"
            >
              下一条 ›
            </button>
          )}
        </div>

        <div className="font-mono text-[0.8125rem] text-fg" aria-live="off">
          {formatClock(clampedTimeMs)} / {formatClock(effectiveDurationMs)}
        </div>

        <span className="ml-auto flex items-center gap-2">
          <select
            aria-label="播放倍速"
            title="播放倍速"
            value={String(playbackRate)}
            onChange={(event) => setPlaybackRate(Number(event.target.value))}
            className="rounded-md border border-line bg-elevated px-1.5 py-1 text-[0.75rem] text-fg"
          >
            {rateOptions.map((rate) => (
              <option key={rate} value={String(rate)}>
                {rate}×
              </option>
            ))}
          </select>

          <button
            type="button"
            aria-label={muted ? '取消静音（M）' : '静音（M）'}
            title={muted ? '取消静音（M）' : '静音（M）'}
            aria-pressed={muted}
            onClick={() => setMuted(!muted)}
            className={[
              'rounded-md border px-2 py-1 text-[0.75rem] transition-colors',
              muted
                ? 'border-accent bg-accent-dim font-semibold text-accent'
                : 'border-line bg-elevated text-fg hover:border-line-strong',
            ].join(' ')}
          >
            {muted ? '取消静音' : '静音'}
          </button>

          <input
            type="range"
            aria-label="音量"
            title="音量"
            min={0}
            max={1}
            step={0.01}
            value={volume}
            onChange={(event) => setVolume(Number(event.target.value))}
            className="w-20 cursor-pointer"
          />
        </span>
      </div>
    </div>
  );
}
