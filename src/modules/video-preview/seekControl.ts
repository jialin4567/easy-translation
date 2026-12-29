/**
 * 视频预览拖动/步进控制纯工具。
 *
 * 与 React 组件解耦，便于单测与 UI 层复用。
 */

export const NON_DIRECT_SEEK_DEBOUNCE_MS = 150;
export const SEEK_SLIDER_STEP_MS = 500;
export const SEEK_STEP_SMALL_MS = 1_000;
export const SEEK_STEP_LARGE_MS = 10_000;

export interface VideoSeekHandlers {
  beginScrub: () => number;
  previewSeekMs: (targetMs: number, token: number) => void;
  commitSeekMs: (token: number, targetMs?: number) => Promise<void>;
  cancelScrub: (token: number) => void;
  seekImmediateMs: (targetMs: number) => Promise<void>;
  seekDebouncedMs: (targetMs: number) => void;
  flushDebouncedSeek: () => Promise<void>;
}

export type SeekShortcutAction =
  | { type: 'seek'; targetMs: number; immediate?: boolean }
  | { type: 'togglePlay' }
  | { type: 'ignore' };

export interface SeekShortcutParams {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat: boolean;
  currentTimeMs: number;
  durationMs: number;
}

/**
 * 将目标毫秒限制在 `[0, durationMs]` 内。
 * - 非有限值或 `<= 0` 归零；
 * - 存在有限正时长时上限为 `durationMs`；
 * - 否则仅做非负取整。
 */
export function clampSeekMs(targetMs: number, durationMs: number): number {
  if (!Number.isFinite(targetMs) || targetMs <= 0) return 0;
  if (Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(Math.round(targetMs), durationMs);
  }
  return Math.max(0, Math.round(targetMs));
}

/**
 * 将键盘事件解析为纯动作描述：
 * - Ctrl/Meta/Alt 组合一律忽略；
 * - 左右方向键按 Shift 区分 1s / 10s 步进；
 * - Home/End 立即跳转；
 * - Space 播放/暂停，长按重复返回 `ignore` 供 UI 阻止页面滚动。
 */
export function resolveSeekShortcutAction(
  params: SeekShortcutParams,
): SeekShortcutAction | null {
  const { key, shiftKey, ctrlKey, metaKey, altKey, repeat, currentTimeMs, durationMs } =
    params;
  if (ctrlKey || metaKey || altKey) return null;

  const stepMs = shiftKey ? SEEK_STEP_LARGE_MS : SEEK_STEP_SMALL_MS;

  if (key === 'ArrowLeft') {
    return {
      type: 'seek',
      targetMs: clampSeekMs(currentTimeMs - stepMs, durationMs),
    };
  }
  if (key === 'ArrowRight') {
    return {
      type: 'seek',
      targetMs: clampSeekMs(currentTimeMs + stepMs, durationMs),
    };
  }
  if (key === 'Home' && !shiftKey) {
    return { type: 'seek', targetMs: 0, immediate: true };
  }
  if (key === 'End' && !shiftKey) {
    return {
      type: 'seek',
      targetMs: clampSeekMs(durationMs, durationMs),
      immediate: true,
    };
  }
  if ((key === ' ' || key === 'Spacebar') && !shiftKey) {
    if (repeat) return { type: 'ignore' };
    return { type: 'togglePlay' };
  }
  return null;
}
