'use client';

/**
 * ASS → PGS 真实视频预览卡片。
 *
 * 共享视频预览 Store 与播放编排 Hook，支持两种字幕叠加模式：
 * - `ass`：渲染前按解析后的 ASS 样式实时叠加（对齐 PlayRes、字体、描边阴影与九宫格定位）；
 * - `pgs`：读取已完成任务的真实 `.sup` 字节流，按时间轴解码并叠加 PGS 位图帧。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { ServerFontItem } from '@/lib/serverFonts';
import { useVideoPreviewStore } from '@/modules/video-preview/store';
import { useVideoPlayback } from '@/modules/video-preview/useVideoPlayback';
import { VideoPlayerBar } from '@/modules/video-preview/VideoPlayerBar';
import {
  ensureServerFontLoadedWithResult,
  fetchServerFonts,
} from '@/modules/ass-converter/fontLoader';
import { downloadPgsSup, PgsApiError } from '../lib/api';
import { getActiveAssCues, parseAssForPreview } from '../lib/assPreviewParser';
import type { AssPreviewCue, AssStyledSegment } from '../lib/assPreviewParser';
import { decodePgsSup, findActivePgsDisplaySet, renderPgsDisplaySetToCanvas } from '../lib/pgsDecoder';
import type { PgsTrack } from '../lib/pgsDecoder';

type PreviewMode = 'ass' | 'pgs';

interface PgsLoadState {
  jobId: string | null;
  track: PgsTrack | null;
  loading: boolean;
  error: string | null;
}

export interface TimelineCue {
  id: string;
  startMs: number;
  endMs: number;
  label: string;
  meta: string;
  displayIndex?: number;
}

export interface PgsVideoPreviewCardProps {
  /** 当前选中 ASS 文件内容。 */
  assContent: string | null;
  /** 目标渲染分辨率，如 `1920x1080`。 */
  targetResolution: string;
  /** 当前已完成且匹配当前 ASS 的 PGS 任务 ID；为 null 时禁用 `.sup` 预览。 */
  completedJobId: string | null;
  /** 可选文件名（仅用于展示）。 */
  fileName?: string | null;
  /** 拉取 `.sup` 遇到 HTTP 410（产物已按 TTL 清理）时通知上层同步过期态。 */
  onArtifactExpired?: (jobId: string) => void;
}

/** 按 completedJobId 缓存已解码的 .sup，防止重复下载与解码。 */
const pgsTrackCache = new Map<string, PgsTrack>();
const PGS_TRACK_CACHE_LIMIT = 8;

function parseResolution(value: string): { width: number; height: number } | null {
  const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(value.trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatClock(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"
    />
  );
}

export function buildAssSegmentStyle(
  segment: AssStyledSegment,
  scaleY: number,
): CSSProperties {
  const fontSize = Math.max(1, segment.fontSize * scaleY);
  const outline = Math.max(0, segment.outline * scaleY);
  const shadow = Math.max(0, segment.shadow * scaleY);
  const shadows: string[] = [];
  if (outline > 0) {
    shadows.push(
      `-${outline}px -${outline}px 0 ${segment.outlineColor}`,
      `${outline}px -${outline}px 0 ${segment.outlineColor}`,
      `-${outline}px ${outline}px 0 ${segment.outlineColor}`,
      `${outline}px ${outline}px 0 ${segment.outlineColor}`,
      `0 ${outline}px 0 ${segment.outlineColor}`,
      `0 -${outline}px 0 ${segment.outlineColor}`,
      `${outline}px 0 0 ${segment.outlineColor}`,
      `-${outline}px 0 0 ${segment.outlineColor}`,
    );
  }
  if (shadow > 0) {
    shadows.push(`0 ${shadow}px ${shadow * 1.5}px rgba(0, 0, 0, 0.7)`);
  }
  const escapedFont = segment.fontName.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return {
    fontFamily: escapedFont ? `"${escapedFont}", sans-serif` : 'sans-serif',
    fontSize: `${fontSize}px`,
    fontWeight: segment.bold ? 700 : 400,
    fontStyle: segment.italic ? 'italic' : 'normal',
    fontSynthesis: 'weight style',
    color: segment.primaryColor,
    textShadow: shadows.length > 0 ? shadows.join(', ') : undefined,
    lineHeight: 1.25,
  };
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * 计算 ASS 对白容器样式（纯函数，便于单测）。
 * `\pos` 分支禁止折行并保持内容宽度；非 `\pos` 分支夹紧边距，
 * 保证 `left + right <= stageWidth` 且垂直边距不超出舞台高度。
 */
export function computeAssCueBoxStyle(
  cue: Pick<AssPreviewCue, 'overrideAlign' | 'pos' | 'marginL' | 'marginR' | 'marginV' | 'segments'>,
  scaleX: number,
  scaleY: number,
  stageWidth: number,
  stageHeight: number,
): CSSProperties {
  const align = cue.overrideAlign ?? cue.segments[0]?.alignment ?? 2;
  const col = (align - 1) % 3; // 0 左 / 1 中 / 2 右
  const row = Math.floor((align - 1) / 3); // 0 下 / 1 中 / 2 上
  const textAlign: CSSProperties['textAlign'] = col === 0 ? 'left' : col === 2 ? 'right' : 'center';
  const safeStageWidth = Math.max(0, Number.isFinite(stageWidth) ? stageWidth : 0);
  const safeStageHeight = Math.max(0, Number.isFinite(stageHeight) ? stageHeight : 0);
  const style: CSSProperties = {
    position: 'absolute',
    textAlign,
  };

  if (cue.pos) {
    const x = cue.pos.x * scaleX;
    const y = cue.pos.y * scaleY;
    const translateX = col === 0 ? '0%' : col === 1 ? '-50%' : '-100%';
    const translateY = row === 0 ? '-100%' : row === 1 ? '-50%' : '0%';
    style.left = x;
    style.top = y;
    style.transform = `translate(${translateX}, ${translateY})`;
    style.whiteSpace = 'pre';
    style.width = 'max-content';
    style.maxWidth = safeStageWidth;
  } else {
    const rawMarginL = cue.marginL * scaleX;
    const rawMarginR = cue.marginR * scaleX;
    const rawMarginV = cue.marginV * scaleY;
    const marginL = clampNumber(rawMarginL, 0, safeStageWidth);
    const marginR = clampNumber(rawMarginR, 0, Math.max(0, safeStageWidth - marginL));
    const marginV = clampNumber(rawMarginV, 0, safeStageHeight);
    const usableWidth = Math.max(0, safeStageWidth - marginL - marginR);
    style.whiteSpace = 'pre-wrap';
    if (col === 0) {
      style.left = marginL;
      style.maxWidth = usableWidth;
    } else if (col === 2) {
      style.right = marginR;
      style.maxWidth = usableWidth;
    } else {
      style.left = marginL;
      style.right = marginR;
    }
    if (row === 2) {
      style.top = marginV;
    } else if (row === 0) {
      style.bottom = marginV;
    } else {
      style.top = '50%';
      style.transform = 'translateY(-50%)';
    }
    style.maxHeight = safeStageHeight;
  }

  return style;
}

function renderAssCue(
  cue: AssPreviewCue,
  scaleX: number,
  scaleY: number,
  stageWidth: number,
  stageHeight: number,
): ReactNode {
  if (cue.segments.length === 0) return null;
  const style = computeAssCueBoxStyle(cue, scaleX, scaleY, stageWidth, stageHeight);

  return (
    <div key={cue.id} style={style}>
      {cue.segments.map((segment, index) => (
        <span key={index} style={buildAssSegmentStyle(segment, scaleY)}>
          {segment.text}
        </span>
      ))}
    </div>
  );
}

/** 查找「上一条」应回退到的对白条目（纯函数，便于单测）。 */
export function findPrevTimelineCue(
  cues: readonly TimelineCue[],
  effectiveTimeMs: number,
): TimelineCue | null {
  if (cues.length === 0) return null;
  const earliest = cues.reduce((best, cue) => (cue.startMs < best.startMs ? cue : best));
  const active = cues.filter(
    (cue) => cue.startMs <= effectiveTimeMs && effectiveTimeMs < cue.endMs,
  );
  if (active.length > 0) {
    const pivotMs = active.reduce((max, cue) => Math.max(max, cue.startMs), active[0]!.startMs);
    const earlier = cues.filter((cue) => cue.startMs < pivotMs);
    if (earlier.length === 0) return earliest;
    return earlier.reduce((best, cue) => (cue.startMs > best.startMs ? cue : best));
  }
  const earlier = cues.filter((cue) => cue.startMs < effectiveTimeMs - 1);
  if (earlier.length === 0) return earliest;
  return earlier.reduce((best, cue) => (cue.startMs > best.startMs ? cue : best));
}

export function PgsVideoPreviewCard({
  assContent,
  targetResolution,
  completedJobId,
  fileName,
  onArtifactExpired,
}: PgsVideoPreviewCardProps) {
  const [mode, setMode] = useState<PreviewMode>('ass');
  const [hideSubtitles, setHideSubtitles] = useState(false);
  const [localTimeMs, setLocalTimeMs] = useState(0);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [fontVersion, setFontVersion] = useState(0);
  const [pgsReloadNonce, setPgsReloadNonce] = useState(0);
  const [pgsLoad, setPgsLoad] = useState<PgsLoadState>({
    jobId: null,
    track: null,
    loading: false,
    error: null,
  });

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const freezeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pgsCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageObserverRef = useRef<ResizeObserver | null>(null);

  const videoSource = useVideoPreviewStore((state) => state.source);
  const {
    timeMs: videoTimeMs,
    videoWidth,
    videoHeight,
    playbackSession: videoPlaybackSession,
    hasFreezeFrame: hasVideoFreezeFrame,
    togglePlay: toggleVideoPlayback,
    pause: pauseVideoPlayback,
    seekToMs: seekVideoMs,
    seekHandlers: videoSeekHandlers,
    jumpToCueMs: jumpVideoToCueMs,
    onLoadedMetadata: onVideoLoadedMetadata,
    onTimeUpdate: onVideoTimeUpdate,
    onEnded: onVideoEnded,
    onError: onVideoError,
  } = useVideoPlayback({
    videoRef,
    freezeCanvasRef,
    enabledShortcuts: Boolean(videoSource),
  });

  const parsedAss = useMemo(() => parseAssForPreview(assContent ?? ''), [assContent]);
  const targetDims = useMemo(() => parseResolution(targetResolution), [targetResolution]);

  const setStageViewportNode = useCallback((node: HTMLDivElement | null) => {
    stageObserverRef.current?.disconnect();
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const width = Math.max(0, Math.floor(rect.width));
      const height = Math.max(0, Math.floor(rect.height));
      setStageSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    });
    observer.observe(node);
    stageObserverRef.current = observer;
  }, []);

  useEffect(() => () => stageObserverRef.current?.disconnect(), []);

  // completedJobId 清空时平滑回退到 ASS 模式，避免停在空画布。
  const activeMode: PreviewMode = mode === 'pgs' && completedJobId ? 'pgs' : 'ass';
  useEffect(() => {
    if (completedJobId || mode !== 'pgs') return;
    queueMicrotask(() => setMode('ass'));
  }, [completedJobId, mode]);

  // 按需读取并解码 .sup；用 cancelled 标记丢弃过期异步结果。
  useEffect(() => {
    if (!completedJobId) return;
    if (pgsTrackCache.has(completedJobId)) return;
    if (activeMode !== 'pgs') return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setPgsLoad({ jobId: completedJobId, track: null, loading: true, error: null });
    });
    void (async () => {
      try {
        const blob = await downloadPgsSup(completedJobId);
        const buffer = await blob.arrayBuffer();
        if (cancelled) return;
        const track = decodePgsSup(new Uint8Array(buffer));
        if (cancelled) return;
        pgsTrackCache.set(completedJobId, track);
        if (pgsTrackCache.size > PGS_TRACK_CACHE_LIMIT) {
          const oldestKey = pgsTrackCache.keys().next().value;
          if (oldestKey && oldestKey !== completedJobId) pgsTrackCache.delete(oldestKey);
        }
        setPgsLoad({ jobId: completedJobId, track, loading: false, error: null });
      } catch (error) {
        if (cancelled) return;
        if (error instanceof PgsApiError && error.status === 410) {
          // 产物已被 TTL 清理：清除本地缓存并通知上层同步过期态，避免继续展示或重试失效任务。
          pgsTrackCache.delete(completedJobId);
          onArtifactExpired?.(completedJobId);
        }
        setPgsLoad({
          jobId: completedJobId,
          track: null,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [completedJobId, activeMode, pgsReloadNonce, onArtifactExpired]);

  const cachedTrack = completedJobId ? pgsTrackCache.get(completedJobId) ?? null : null;
  const pgsTrack =
    activeMode === 'pgs' && completedJobId
      ? pgsLoad.jobId === completedJobId
        ? pgsLoad.track ?? cachedTrack
        : cachedTrack
      : null;
  const pgsError =
    activeMode === 'pgs' &&
    completedJobId &&
    pgsLoad.jobId === completedJobId &&
    !cachedTrack
      ? pgsLoad.error
      : null;
  const pgsLoading =
    activeMode === 'pgs' &&
    completedJobId !== null &&
    !pgsTrack &&
    !pgsError &&
    (pgsLoad.jobId !== completedJobId || pgsLoad.loading);

  // 按需加载 ASS 使用的服务器字体；失败时回退系统字体。
  const fontFamiliesKey = useMemo(() => {
    const families = new Set<string>();
    for (const style of Object.values(parsedAss.styles)) {
      if (style.fontName.trim()) families.add(style.fontName.trim());
    }
    for (const cue of parsedAss.dialogues) {
      for (const segment of cue.segments) {
        if (segment.fontName.trim()) families.add(segment.fontName.trim());
      }
    }
    return [...families].sort().join('\u0000');
  }, [parsedAss]);

  useEffect(() => {
    const families = fontFamiliesKey ? fontFamiliesKey.split('\u0000') : [];
    if (families.length === 0) return;
    let cancelled = false;
    void (async () => {
      try {
        const catalog = await fetchServerFonts();
        if (cancelled) return;
        const byFamily = new Map(catalog.fonts.map((font) => [font.family, font]));
        const targets = families
          .map((family) => byFamily.get(family))
          .filter((font): font is ServerFontItem => Boolean(font));
        if (targets.length === 0) return;
        const results = await Promise.all(targets.map((font) => ensureServerFontLoadedWithResult(font)));
        if (cancelled) return;
        if (results.some((result) => result.ok && result.changed)) {
          setFontVersion((version) => version + 1);
        }
      } catch {
        // 字体清单不可用时回退标准字体名，不阻断预览。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fontFamiliesKey]);

  const stageAspect = useMemo(() => {
    const resolvedVideoWidth =
      videoWidth > 0 ? videoWidth : (videoPlaybackSession?.width ?? 0);
    const resolvedVideoHeight =
      videoHeight > 0 ? videoHeight : (videoPlaybackSession?.height ?? 0);
    if (resolvedVideoWidth > 0 && resolvedVideoHeight > 0) {
      return resolvedVideoWidth / resolvedVideoHeight;
    }
    if (targetDims) return targetDims.width / targetDims.height;
    if (parsedAss.playResX > 0 && parsedAss.playResY > 0) {
      return parsedAss.playResX / parsedAss.playResY;
    }
    return 16 / 9;
  }, [
    videoWidth,
    videoHeight,
    videoPlaybackSession?.width,
    videoPlaybackSession?.height,
    targetDims,
    parsedAss.playResX,
    parsedAss.playResY,
  ]);

  const stageBox = useMemo(() => {
    if (stageSize.width <= 0 || stageSize.height <= 0 || !(stageAspect > 0)) {
      return { width: 0, height: 0 };
    }
    let width = stageSize.width;
    let height = width / stageAspect;
    if (height > stageSize.height) {
      height = stageSize.height;
      width = height * stageAspect;
    }
    return { width: Math.max(0, Math.floor(width)), height: Math.max(0, Math.floor(height)) };
  }, [stageSize, stageAspect]);
  const stageReady = stageBox.width > 0 && stageBox.height > 0;

  const effectiveTimeMs = videoSource ? videoTimeMs : localTimeMs;
  const activeAssCues = useMemo(
    () => getActiveAssCues(parsedAss.dialogues, effectiveTimeMs),
    [parsedAss.dialogues, effectiveTimeMs],
  );
  const activeAssCueIds = useMemo(
    () => new Set(activeAssCues.map((cue) => cue.id)),
    [activeAssCues],
  );
  const activePgsDisplaySet = useMemo(
    () => (pgsTrack ? findActivePgsDisplaySet(pgsTrack, effectiveTimeMs) : null),
    [pgsTrack, effectiveTimeMs],
  );
  const activePgsIndex =
    pgsTrack && activePgsDisplaySet
      ? pgsTrack.displaySets.indexOf(activePgsDisplaySet)
      : -1;

  const fallbackPgsWidth = targetDims?.width ?? parsedAss.playResX ?? 1920;
  const fallbackPgsHeight = targetDims?.height ?? parsedAss.playResY ?? 1080;

  useEffect(() => {
    if (activeMode !== 'pgs') return;
    const canvas = pgsCanvasRef.current;
    if (!canvas) return;
    renderPgsDisplaySetToCanvas(
      canvas,
      activePgsDisplaySet,
      pgsTrack?.videoWidth || fallbackPgsWidth,
      pgsTrack?.videoHeight || fallbackPgsHeight,
    );
  }, [
    activeMode,
    activePgsDisplaySet,
    pgsTrack,
    fallbackPgsWidth,
    fallbackPgsHeight,
    stageReady,
    stageBox.width,
    stageBox.height,
    hideSubtitles,
  ]);

  const assTimeline = useMemo<TimelineCue[]>(
    () =>
      parsedAss.dialogues.map((cue) => ({
        id: cue.id,
        startMs: cue.startMs,
        endMs: cue.endMs,
        label: cue.plainText.replace(/\n/g, ' ⏎ ').trim() || '(空对白)',
        meta: `${formatClock(cue.startMs)} · ${cue.styleName}`,
      })),
    [parsedAss.dialogues],
  );

  const pgsTimeline = useMemo<TimelineCue[]>(() => {
    if (!pgsTrack) return [];
    const sets = pgsTrack.displaySets;
    const items: TimelineCue[] = [];
    sets.forEach((displaySet, index) => {
      if (displaySet.items.length === 0) return;
      const fallbackEnd =
        displaySet.endMs ??
        (index + 1 < sets.length
          ? sets[index + 1]!.ptsMs
          : pgsTrack.durationMs > displaySet.ptsMs
            ? pgsTrack.durationMs
            : displaySet.ptsMs + 2000);
      const endMs = Math.max(displaySet.ptsMs + 1, fallbackEnd);
      const coords = displaySet.items
        .map((item) => `#${item.objectId} ${item.x},${item.y} ${item.width}×${item.height}`)
        .join(' · ');
      items.push({
        id: `pgs-${index}-${displaySet.ptsMs}`,
        startMs: displaySet.ptsMs,
        endMs,
        label: `${displaySet.items.length} 个对象`,
        meta: `${formatClock(displaySet.ptsMs)} · ${coords}`,
        displayIndex: index,
      });
    });
    return items;
  }, [pgsTrack]);

  const timelineCues = activeMode === 'ass' ? assTimeline : pgsTimeline;
  const totalMs = useMemo(() => {
    const maxCueEnd = timelineCues.reduce((max, cue) => Math.max(max, cue.endMs), 0);
    const pgsDuration = activeMode === 'pgs' && pgsTrack ? pgsTrack.durationMs : 0;
    return Math.max(maxCueEnd, pgsDuration, 1000);
  }, [timelineCues, activeMode, pgsTrack]);

  const jumpToCue = (cue: TimelineCue) => {
    if (videoSource) {
      void jumpVideoToCueMs(cue.startMs, cue.endMs);
      return;
    }
    setLocalTimeMs(Math.max(0, cue.startMs));
  };

  const handlePrevCue = () => {
    const target = findPrevTimelineCue(timelineCues, effectiveTimeMs);
    if (!target) return;
    jumpToCue(target);
  };

  const handleNextCue = () => {
    if (timelineCues.length === 0) return;
    const later = timelineCues.filter((cue) => cue.startMs > effectiveTimeMs + 1);
    const target =
      later.length > 0
        ? later.reduce((best, cue) => (cue.startMs < best.startMs ? cue : best))
        : timelineCues.reduce((best, cue) => (cue.startMs > best.startMs ? cue : best));
    jumpToCue(target);
  };

  const handleSelectMode = (next: PreviewMode) => {
    if (next === 'pgs' && !completedJobId) return;
    setMode(next);
  };

  const hasCues = timelineCues.length > 0;

  return (
    <section
      aria-labelledby="pgs-video-preview-heading"
      className="rounded-xl border border-line bg-panel p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2
            id="pgs-video-preview-heading"
            className="text-[0.9375rem] font-semibold text-fg"
          >
            视频字幕预览
          </h2>
          <p className="mt-0.5 text-[0.72rem] leading-relaxed text-fg-faint">
            {fileName ? <span className="truncate">{fileName} · </span> : null}
            共享第 3 步本地片源；实时叠加 ASS 样式或已渲染的真实 PGS 位图
          </p>
        </div>
        <label className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-line bg-elevated px-2 py-1 text-[0.75rem] text-fg-dim">
          <input
            type="checkbox"
            checked={hideSubtitles}
            onChange={(event) => setHideSubtitles(event.target.checked)}
            className="cursor-pointer"
          />
          隐藏字幕
        </label>
      </div>

      <div
        role="group"
        aria-label="字幕预览模式"
        className="mt-2 flex flex-wrap items-stretch gap-1 rounded-lg border border-line bg-bg p-1"
      >
        <button
          type="button"
          aria-pressed={activeMode === 'ass'}
          onClick={() => handleSelectMode('ass')}
          className={[
            'rounded-md px-2.5 py-1 text-[0.75rem] transition-colors',
            activeMode === 'ass'
              ? 'bg-accent-dim font-semibold text-accent'
              : 'text-fg-dim hover:bg-elevated hover:text-fg',
          ].join(' ')}
        >
          ASS 样式预览
        </button>
        <button
          type="button"
          aria-pressed={activeMode === 'pgs'}
          disabled={!completedJobId}
          title={completedJobId ? '查看渲染后的真实 PGS 位图叠字' : '渲染完成后可对比'}
          onClick={() => handleSelectMode('pgs')}
          className={[
            'flex flex-wrap items-center gap-1 rounded-md px-2.5 py-1 text-[0.75rem] transition-colors',
            activeMode === 'pgs'
              ? 'bg-accent-dim font-semibold text-accent'
              : 'text-fg-dim enabled:hover:bg-elevated enabled:hover:text-fg',
            !completedJobId ? 'cursor-not-allowed opacity-55' : '',
          ].join(' ')}
        >
          <span className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={[
                'h-1.5 w-1.5 rounded-full',
                completedJobId ? 'bg-ok' : 'bg-fg-faint/40',
              ].join(' ')}
            />
            <span>真实 PGS 位图 (.sup)</span>
          </span>
          {!completedJobId && (
            <span className="text-[0.68rem] font-normal opacity-75">渲染完成后可对比</span>
          )}
        </button>
      </div>

      <div
        role="status"
        aria-live="polite"
        className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line-soft bg-elevated px-3 py-1.5 text-[0.72rem] leading-relaxed text-fg-dim"
      >
        {activeMode === 'ass' ? (
          <>
            <span>
              PlayRes{' '}
              <b className="font-mono font-medium text-fg">
                {parsedAss.playResX}×{parsedAss.playResY}
              </b>
            </span>
            <span className="text-fg-faint">·</span>
            <span>
              对白 <b className="font-medium text-fg">{parsedAss.dialogues.length}</b> 条
            </span>
            {activeAssCues.length > 0 && (
              <>
                <span className="text-fg-faint">·</span>
                <span>
                  当前激活 <b className="font-medium text-fg">{activeAssCues.length}</b> 条
                </span>
              </>
            )}
          </>
        ) : pgsTrack ? (
          <>
            <span>
              .sup 画布{' '}
              <b className="font-mono font-medium text-fg">
                {pgsTrack.videoWidth}×{pgsTrack.videoHeight}
              </b>
            </span>
            <span className="text-fg-faint">·</span>
            <span>
              可见位图帧 <b className="font-medium text-fg">{pgsTrack.visibleCueCount}</b>
            </span>
            <span className="text-fg-faint">·</span>
            <span>
              当前帧对象{' '}
              <b className="font-medium text-fg">{activePgsDisplaySet?.items.length ?? 0}</b>
            </span>
            {activePgsDisplaySet && activePgsDisplaySet.items.length > 0 && (
              <span className="font-mono text-[0.68rem] text-fg-dim">
                {activePgsDisplaySet.items
                  .map((item) => `#${item.objectId} ${item.x},${item.y} ${item.width}×${item.height}`)
                  .join(' · ')}
              </span>
            )}
            {pgsTrack.warnings.length > 0 && (
              <span
                title={pgsTrack.warnings.join('\n')}
                className="rounded border border-info/45 bg-info-dim/60 px-1.5 py-0.5 text-[0.68rem] font-medium text-info-soft"
              >
                warnings {pgsTrack.warnings.length}
              </span>
            )}
          </>
        ) : pgsLoading ? (
          <span className="flex items-center gap-1.5 text-fg-dim">
            <Spinner />
            <span>正在读取并解码 .sup…</span>
          </span>
        ) : pgsError ? (
          <span className="text-danger-strong">读取 .sup 失败</span>
        ) : (
          <span className="text-fg-faint">等待加载 .sup 位图数据</span>
        )}
      </div>

      {activeMode === 'pgs' && pgsError && (
        <div
          role="alert"
          className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger/40 bg-danger-dim px-2.5 py-1.5 text-[0.75rem] leading-relaxed text-danger-strong"
        >
          <span className="min-w-0 break-words">读取 .sup 失败：{pgsError}</span>
          <button
            type="button"
            onClick={() => setPgsReloadNonce((nonce) => nonce + 1)}
            className="shrink-0 rounded border border-danger/50 px-2 py-0.5 text-[0.72rem] transition-colors hover:bg-danger/20"
          >
            重试
          </button>
        </div>
      )}

      <div
        ref={setStageViewportNode}
        className="relative mt-2 flex h-72 w-full items-center justify-center overflow-hidden rounded-lg border border-line bg-[var(--stage)] p-2 sm:h-80"
      >
        <div
          className={[
            'relative shrink-0 overflow-hidden bg-black transition-opacity duration-100',
            stageReady ? '' : 'pointer-events-none invisible opacity-0',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ width: `${stageBox.width}px`, height: `${stageBox.height}px` }}
        >
          {!videoSource && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{
                backgroundColor: 'var(--stage)',
                backgroundImage:
                  'linear-gradient(var(--grid-line) 1px, transparent 1px), linear-gradient(90deg, var(--grid-line) 1px, transparent 1px)',
                backgroundSize: '24px 24px',
              }}
            />
          )}

          {videoSource && (
            <video
              ref={videoRef}
              src={videoPlaybackSession?.url}
              playsInline
              preload="auto"
              className={[
                'pointer-events-none absolute inset-0 h-full w-full object-contain',
                hasVideoFreezeFrame && !videoPlaybackSession?.url ? 'hidden' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onLoadedMetadata={onVideoLoadedMetadata}
              onTimeUpdate={onVideoTimeUpdate}
              onEnded={onVideoEnded}
              onError={onVideoError}
            />
          )}

          <canvas
            ref={freezeCanvasRef}
            aria-hidden="true"
            className={[
              'pointer-events-none absolute inset-0 h-full w-full object-contain transition-opacity duration-100',
              hasVideoFreezeFrame ? 'opacity-100' : 'opacity-0',
            ].join(' ')}
          />

          {activeMode === 'pgs' && (
            <canvas
              ref={pgsCanvasRef}
              aria-hidden="true"
              className={[
                'pointer-events-none absolute inset-0 h-full w-full object-contain',
                hideSubtitles ? 'hidden' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            />
          )}

          {activeMode === 'ass' && !hideSubtitles && stageReady && (
            <div
              key={`ass-layer-${fontVersion}`}
              className="pointer-events-none absolute inset-0 overflow-hidden"
            >
              {activeAssCues.map((cue) =>
                renderAssCue(
                  cue,
                  stageBox.width / parsedAss.playResX,
                  stageBox.height / parsedAss.playResY,
                  stageBox.width,
                  stageBox.height,
                ),
              )}
            </div>
          )}

          {activeMode === 'pgs' && pgsLoading && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25">
              <span className="flex items-center gap-2 rounded-md border border-line bg-panel/90 px-3 py-1.5 text-[0.75rem] text-fg-dim">
                <Spinner />
                正在读取并解码 .sup…
              </span>
            </div>
          )}

          {!videoSource && (
            <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
              <span className="rounded bg-black/45 px-2 py-0.5 text-[0.68rem] text-white/55">
                模拟画布 · 加载本地视频后可对齐真实画面
              </span>
            </div>
          )}
        </div>
        {!stageReady && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[0.8125rem] text-fg-dim">
            正在测量预览画布…
          </div>
        )}
      </div>

      <div className="mt-2 flex flex-col gap-2">
        <VideoPlayerBar
          onTogglePlay={toggleVideoPlayback}
          onSeek={seekVideoMs}
          seekHandlers={videoSeekHandlers}
          onPrevCue={handlePrevCue}
          onNextCue={handleNextCue}
          hasCues={hasCues}
          fallbackDurationMs={totalMs}
          onBeforeClear={pauseVideoPlayback}
        />

        {!videoSource && (
          <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-panel/70 p-2.5">
            <input
              type="range"
              aria-label="预览时间轴"
              min={0}
              max={totalMs}
              step={1}
              value={Math.min(localTimeMs, totalMs)}
              onChange={(event) => setLocalTimeMs(Number(event.target.value))}
              className="w-full cursor-pointer"
            />
            <div className="flex flex-wrap items-center gap-2 text-[0.75rem]">
              <button
                type="button"
                title="上一条字幕"
                onClick={handlePrevCue}
                disabled={!hasCues}
                className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-40"
              >
                ‹ 上一条
              </button>
              <button
                type="button"
                title="下一条字幕"
                onClick={handleNextCue}
                disabled={!hasCues}
                className="rounded-md border border-line bg-elevated px-2 py-1 text-[0.75rem] text-fg transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-40"
              >
                下一条 ›
              </button>
              <span className="ml-auto font-mono text-[0.8125rem] text-fg">
                {formatClock(Math.min(localTimeMs, totalMs))} / {formatClock(totalMs)}
              </span>
            </div>
          </div>
        )}
      </div>

      <div className="mt-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[0.75rem] font-medium text-fg-dim">
            {activeMode === 'ass' ? 'ASS 对白列表' : 'PGS 位图帧列表'}
          </h3>
          <span className="text-[0.68rem] text-fg-faint">
            {activeMode === 'ass'
              ? `${assTimeline.length} 条`
              : pgsLoading
                ? '加载中…'
                : `${pgsTimeline.length} 帧`}
          </span>
        </div>
        {timelineCues.length === 0 ? (
          <p className="mt-1.5 rounded-md border border-dashed border-line-soft px-2.5 py-2 text-[0.72rem] text-fg-faint">
            {activeMode === 'ass'
              ? '当前 ASS 未解析到对白。'
              : pgsError
                ? '读取 .sup 失败，请查看上方提示。'
                : pgsLoading
                  ? '正在读取 .sup 位图帧…'
                  : completedJobId
                    ? '该 .sup 中未发现可见位图帧。'
                    : '渲染完成后可在此逐帧检查 PGS 位图。'}
          </p>
        ) : (
          <ul className="mt-1.5 max-h-40 divide-y divide-line-soft overflow-y-auto rounded-md border border-line-soft bg-bg/40">
            {timelineCues.map((item) => {
              const isActive =
                activeMode === 'ass'
                  ? activeAssCueIds.has(item.id)
                  : item.displayIndex !== undefined && item.displayIndex === activePgsIndex;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => jumpToCue(item)}
                    aria-current={isActive ? 'true' : undefined}
                    className={[
                      'flex w-full items-start gap-2 px-2.5 py-1.5 text-left transition-colors',
                      isActive
                        ? 'bg-accent-dim/60 text-fg'
                        : 'text-fg-dim hover:bg-elevated',
                    ].join(' ')}
                  >
                    <span
                      className={[
                        'mt-0.5 shrink-0 font-mono text-[0.68rem]',
                        isActive ? 'text-accent' : 'text-fg-faint',
                      ].join(' ')}
                    >
                      {formatClock(item.startMs)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[0.72rem]">{item.label}</span>
                      <span className="block truncate font-mono text-[0.65rem] text-fg-faint">
                        {item.meta}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
