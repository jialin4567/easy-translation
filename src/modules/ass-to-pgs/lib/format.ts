import type { PgsFps, PgsResolution } from './api';

export const PGS_RESOLUTION_OPTIONS: Array<{ value: PgsResolution; label: string; short: string }> = [
  { value: '1920x1080', label: '1920 × 1080（1080p）', short: '1080p' },
  { value: '3840x2160', label: '3840 × 2160（4K UHD）', short: '4K' },
  { value: '1280x720', label: '1280 × 720（720p）', short: '720p' },
];

export const PGS_FPS_OPTIONS: PgsFps[] = ['23.976', '24', '25', '29.97', '30', '50', '59.94', '60'];

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0:00';
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatDurationLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 秒';
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours} 时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒`;
  return `${seconds} 秒`;
}

/**
 * 统一时间戳解析：后端契约为 epoch 毫秒 number，
 * 同时兼容旧版本地历史里保存的 ISO 字符串。
 */
export function toEpochMs(value: number | string | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function formatDateTime(value: number | string | null | undefined): string {
  const time = toEpochMs(value);
  if (time === null) return '—';
  const date = new Date(time);
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(
    date.getMinutes(),
  ).padStart(2, '0')}`;
}

export function fpsNumber(fps: PgsFps): number {
  const value = Number(fps);
  return Number.isFinite(value) ? value : 24;
}

export function resolutionLabel(resolution: string): string {
  const [w, h] = resolution.split('x');
  if (!w || !h) return resolution;
  return `${w} × ${h}`;
}

/**
 * `.sup` 产物按 TTL 清理后的结果提示。
 *
 * 渲染本身已经成功，只是临时产物被清理，因此文案必须以「渲染已完成」开头，
 * 与 `formatFailureMessage` 的「渲染失败」严格区分；已知耗时/大小时一并展示，
 * 让用户确认结果曾经存在。
 */
export function formatArtifactExpiredMessage(input: {
  elapsedMs?: number | null;
  outputSizeBytes?: number | null;
  withStats?: boolean;
}): string {
  const fallback = '临时 .sup 产物已超过保留期被清理；请重新渲染。';
  if (input.withStats === false) return fallback;
  return `渲染已完成（耗时 ${formatElapsed(input.elapsedMs ?? 0)}，大小 ${formatBytes(
    input.outputSizeBytes,
  )}），但${fallback}`;
}

/**
 * 统一失败文案：服务端 `error` 可能已带「渲染失败：」前缀，避免界面出现
 * 「渲染失败：渲染失败：…」这类重复。
 */
export function formatFailureMessage(input: string | null | undefined): string {
  const raw = (input ?? '').trim();
  if (!raw) return '渲染失败';
  return raw.startsWith('渲染失败') ? raw : `渲染失败：${raw}`;
}
