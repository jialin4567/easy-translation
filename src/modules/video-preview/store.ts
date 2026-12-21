/**
 * 跨页共享的视频预览 Store（SRT→ASS 与 ASS→PGS 共用当前片源与播放偏好）。
 */

import { create } from 'zustand';
import type {
  MediaCapabilitiesInfo,
  PlaybackMode,
  PrepareVideoPlaybackResponse,
  VideoSource,
} from './ipc';

export const VIDEO_PREFS_STORAGE_KEY = 'subtitle_pipeline_video_prefs_v1';

const MIN_PLAYBACK_RATE = 0.25;
const MAX_PLAYBACK_RATE = 4;
const DEFAULT_PLAYBACK_RATE = 1;
const DEFAULT_VOLUME = 1;

interface PersistedVideoPrefs {
  playbackRate: number;
  volume: number;
  muted: boolean;
}

export interface VideoPreviewState {
  source: VideoSource | null;
  videoActivationId: number;
  isPlaying: boolean;
  playbackRate: number;
  volume: number;
  muted: boolean;
  playbackSession: PrepareVideoPlaybackResponse | null;
  playbackLoading: boolean;
  playbackError: string | null;
  timeMs: number;
  durationMs: number;
  videoWidth: number;
  videoHeight: number;
  lastDetectedMode: PlaybackMode | null;
  capabilities: MediaCapabilitiesInfo | null;

  setVideoSource: (source: VideoSource | null) => void;
  clearVideoSource: () => void;
  setPlaybackTimeMs: (ms: number) => void;
  setVideoDimensions: (width: number, height: number) => void;
  setDurationMs: (ms: number) => void;
  resetPlayback: () => void;

  setIsPlaying: (isPlaying: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  setVolume: (volume: number) => void;
  setMuted: (muted: boolean) => void;
  setPlaybackSession: (session: PrepareVideoPlaybackResponse | null) => void;
  setPlaybackLoading: (loading: boolean) => void;
  setPlaybackError: (error: string | null) => void;
  setLastDetectedMode: (mode: PlaybackMode | null) => void;
  setCapabilities: (capabilities: MediaCapabilitiesInfo | null) => void;
}

function clampPlaybackRate(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PLAYBACK_RATE;
  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, value));
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUME;
  return Math.min(1, Math.max(0, value));
}

function sanitizeMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, value);
}

function sanitizeDimension(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, value);
}

function readPersistedPrefs(): Partial<PersistedVideoPrefs> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(VIDEO_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const obj = parsed as Record<string, unknown>;
    const prefs: Partial<PersistedVideoPrefs> = {};
    if (typeof obj.playbackRate === 'number') {
      prefs.playbackRate = clampPlaybackRate(obj.playbackRate);
    }
    if (typeof obj.volume === 'number') {
      prefs.volume = clampVolume(obj.volume);
    }
    if (typeof obj.muted === 'boolean') {
      prefs.muted = obj.muted;
    }
    return prefs;
  } catch {
    return {};
  }
}

function persistPrefs(prefs: PersistedVideoPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(VIDEO_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式 / 配额限制 / 测试环境无 localStorage 时静默降级
  }
}

function revokeObjectUrl(source: VideoSource | null | undefined): void {
  if (!source || source.kind !== 'web-blob' || !source.objectUrl) return;
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(source.objectUrl);
    }
  } catch {
    // 忽略 URL 释放异常
  }
}

const initialPrefs = readPersistedPrefs();

export const useVideoPreviewStore = create<VideoPreviewState>((set, get) => ({
  source: null,
  videoActivationId: 0,
  isPlaying: false,
  playbackRate: initialPrefs.playbackRate ?? DEFAULT_PLAYBACK_RATE,
  volume: initialPrefs.volume ?? DEFAULT_VOLUME,
  muted: initialPrefs.muted ?? false,
  playbackSession: null,
  playbackLoading: false,
  playbackError: null,
  timeMs: 0,
  durationMs: 0,
  videoWidth: 0,
  videoHeight: 0,
  lastDetectedMode: null,
  capabilities: null,

  setVideoSource: (source) => {
    const prev = get().source;
    if (prev?.kind === 'web-blob') {
      const nextUrl = source?.kind === 'web-blob' ? source.objectUrl : null;
      if (prev.objectUrl !== nextUrl) revokeObjectUrl(prev);
    }
    set({
      source,
      videoActivationId: get().videoActivationId + 1,
      isPlaying: false,
      playbackSession: null,
      playbackLoading: false,
      playbackError: null,
      timeMs: 0,
      durationMs: 0,
      videoWidth: 0,
      videoHeight: 0,
      lastDetectedMode: null,
    });
  },

  clearVideoSource: () => {
    const prev = get().source;
    if (prev) revokeObjectUrl(prev);
    set({
      source: null,
      videoActivationId: get().videoActivationId + 1,
      isPlaying: false,
      playbackSession: null,
      playbackLoading: false,
      playbackError: null,
      timeMs: 0,
      durationMs: 0,
      videoWidth: 0,
      videoHeight: 0,
      lastDetectedMode: null,
    });
  },

  setPlaybackTimeMs: (ms) => {
    set({ timeMs: sanitizeMs(ms) });
  },

  setVideoDimensions: (width, height) => {
    set({
      videoWidth: sanitizeDimension(width),
      videoHeight: sanitizeDimension(height),
    });
  },

  setDurationMs: (ms) => {
    set({ durationMs: sanitizeMs(ms) });
  },

  resetPlayback: () => {
    set({
      isPlaying: false,
      playbackSession: null,
      playbackLoading: false,
      playbackError: null,
    });
  },

  setIsPlaying: (isPlaying) => set({ isPlaying }),

  setPlaybackRate: (rate) => {
    const next = clampPlaybackRate(rate);
    set({ playbackRate: next });
    const state = get();
    persistPrefs({
      playbackRate: next,
      volume: state.volume,
      muted: state.muted,
    });
  },

  setVolume: (volume) => {
    const next = clampVolume(volume);
    set({ volume: next });
    const state = get();
    persistPrefs({
      playbackRate: state.playbackRate,
      volume: next,
      muted: state.muted,
    });
  },

  setMuted: (muted) => {
    set({ muted });
    const state = get();
    persistPrefs({
      playbackRate: state.playbackRate,
      volume: state.volume,
      muted,
    });
  },

  setPlaybackSession: (playbackSession) => set({ playbackSession }),

  setPlaybackLoading: (playbackLoading) => set({ playbackLoading }),

  setPlaybackError: (playbackError) => set({ playbackError }),

  setLastDetectedMode: (lastDetectedMode) => set({ lastDetectedMode }),

  setCapabilities: (capabilities) => set({ capabilities }),
}));
