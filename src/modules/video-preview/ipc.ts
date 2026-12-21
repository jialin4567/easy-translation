/**
 * 视频预览 IPC 封装与纯工具函数。
 *
 * 字段名与 `src-tauri/src/media_ipc.rs`（camelCase）保持严格一致；
 * `MediaCapabilities` 在 Rust 侧为 snake_case，这里统一归一化为 camelCase。
 */

import { open } from '@tauri-apps/plugin-dialog';
import { invokeTauri, isTauriRuntime } from '@/lib/tauri';

export type PlaybackMode = 'direct' | 'remux' | 'transcode';

export interface PrepareVideoPlaybackRequest {
  path: string;
  forceTranscode?: boolean;
  startMs?: number;
}

export interface PrepareVideoPlaybackResponse {
  mediaId: string;
  url: string;
  mode: PlaybackMode;
  seekable: boolean;
  streamStartMs: number;
  durationMs: number;
  width: number;
  height: number;
  codec: string;
  audioCodec: string | null;
  probedByFfprobe: boolean;
}

export interface StopVideoPlaybackRequest {
  mediaId?: string | null;
}

/** 归一化后的媒体处理能力（对应 Rust `MediaCapabilities` 的 snake_case 字段）。 */
export interface MediaCapabilitiesInfo {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  remuxTranscodeSupported: boolean;
}

export interface ParsedMediaError {
  code: string;
  message: string;
}

export type VideoSource =
  | { kind: 'tauri'; path: string; name: string }
  | { kind: 'web-blob'; objectUrl: string; name: string };

interface RawMediaCapabilities {
  ffmpeg_available?: unknown;
  ffprobe_available?: unknown;
  ffmpeg_path?: unknown;
  ffprobe_path?: unknown;
  remux_transcode_supported?: unknown;
}

const UNAVAILABLE_CAPABILITIES: MediaCapabilitiesInfo = {
  ffmpegAvailable: false,
  ffprobeAvailable: false,
  ffmpegPath: null,
  ffprobePath: null,
  remuxTranscodeSupported: false,
};

const VIDEO_EXTENSIONS = [
  'mp4',
  'm4v',
  'mov',
  'webm',
  'mkv',
  'ts',
  'm2ts',
  'avi',
  'flv',
  'wmv',
];

function normalizeCapabilities(raw: unknown): MediaCapabilitiesInfo {
  if (!raw || typeof raw !== 'object') {
    return { ...UNAVAILABLE_CAPABILITIES };
  }
  const value = raw as RawMediaCapabilities;
  return {
    ffmpegAvailable: value.ffmpeg_available === true,
    ffprobeAvailable: value.ffprobe_available === true,
    ffmpegPath: typeof value.ffmpeg_path === 'string' ? value.ffmpeg_path : null,
    ffprobePath: typeof value.ffprobe_path === 'string' ? value.ffprobe_path : null,
    remuxTranscodeSupported: value.remux_transcode_supported === true,
  };
}

export function prepareVideoPlayback(
  req: PrepareVideoPlaybackRequest,
): Promise<PrepareVideoPlaybackResponse> {
  return invokeTauri<PrepareVideoPlaybackResponse>('prepare_video_playback', { req });
}

export function stopVideoPlayback(req?: StopVideoPlaybackRequest | null): Promise<void> {
  return invokeTauri<void>('stop_video_playback', { req: req ?? null });
}

export async function probeMediaCapabilities(): Promise<MediaCapabilitiesInfo> {
  if (!isTauriRuntime()) {
    return { ...UNAVAILABLE_CAPABILITIES };
  }
  try {
    const raw = await invokeTauri<unknown>('media_probe_capabilities');
    return normalizeCapabilities(raw);
  } catch {
    return { ...UNAVAILABLE_CAPABILITIES };
  }
}

function extractFileName(path: string): string {
  const segments = path.split(/[\\/]/).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1];
  return last ?? path;
}

export async function pickLocalVideoFile(): Promise<VideoSource | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    directory: false,
    filters: [{ name: '视频文件', extensions: VIDEO_EXTENSIONS }],
  });
  const path = Array.isArray(selected) ? selected[0] : selected;
  if (typeof path !== 'string' || path.trim().length === 0) return null;
  return {
    kind: 'tauri',
    path,
    name: extractFileName(path),
  };
}

function parseErrorObject(value: Record<string, unknown>): ParsedMediaError | null {
  const code =
    typeof value.code === 'string' && value.code.trim().length > 0 ? value.code : null;
  const message =
    typeof value.message === 'string' && value.message.trim().length > 0
      ? value.message
      : null;
  if (!code && !message) return null;
  return {
    code: code ?? 'unknown_error',
    message: message ?? '未知错误',
  };
}

/** 安全解析 MediaApiError 对象、Error 或字符串，永不抛出。 */
export function parseMediaError(err: unknown): ParsedMediaError {
  if (err && typeof err === 'object') {
    const parsed = parseErrorObject(err as Record<string, unknown>);
    if (parsed) return parsed;
    try {
      const text = String(err);
      if (text && text !== '[object Object]') {
        return { code: 'unknown_error', message: text };
      }
    } catch {
      // fall through
    }
    return { code: 'unknown_error', message: '未知错误' };
  }

  if (typeof err === 'string') {
    const trimmed = err.trim();
    if (!trimmed) return { code: 'unknown_error', message: '未知错误' };
    if (trimmed.startsWith('{')) {
      try {
        const parsedJson: unknown = JSON.parse(trimmed);
        if (parsedJson && typeof parsedJson === 'object') {
          const parsed = parseErrorObject(parsedJson as Record<string, unknown>);
          if (parsed) return parsed;
        }
      } catch {
        // 不是 JSON，按普通字符串处理
      }
    }
    return { code: 'unknown_error', message: trimmed };
  }

  if (err === null || err === undefined) {
    return { code: 'unknown_error', message: '未知错误' };
  }
  try {
    const text = String(err);
    return { code: 'unknown_error', message: text.trim() || '未知错误' };
  } catch {
    return { code: 'unknown_error', message: '未知错误' };
  }
}

/**
 * 把 `<video>.currentTime`（本地流时间）换算为视频真实时间。
 *
 * - direct（`seekable: true`）：本地时间即文件时间；
 * - remux / transcode（`seekable: false`）：流从 `streamStartMs` 开始，需要加偏移。
 */
export function toRealTimeMs(
  videoCurrentTimeSec: number,
  session: Pick<PrepareVideoPlaybackResponse, 'seekable' | 'streamStartMs'> | null | undefined,
): number {
  if (!session) return 0;
  const safeSec = Number.isFinite(videoCurrentTimeSec)
    ? Math.max(0, videoCurrentTimeSec)
    : 0;
  const localMs = safeSec * 1000;
  if (session.seekable) return localMs;
  const startMs = Number.isFinite(session.streamStartMs)
    ? Math.max(0, session.streamStartMs)
    : 0;
  return startMs + localMs;
}
