'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { SubtitleCue } from './cleanEngine';
import {
  BatchSplitAlreadySplitItem,
  BatchSplitPreviewItem,
  BatchSplitPreviewResult,
  buildSplitProjectionView,
  FileSplitsMap,
  previewBatchSplit,
  SPLIT_PRESETS,
  SplitPresetId,
  SubtitleSplitSpec,
} from './subtitleSplit';

export interface SplitModalProps {
  open: boolean;
  fileName: string;
  cues: readonly SubtitleCue[];
  existingSplits?: FileSplitsMap;
  lyricReorderEnabled?: boolean;
  onApply: (specs: SubtitleSplitSpec[]) => void;
  /** 撤销单条已有拆分（按父 cueId）。 */
  onUndoSplit?: (cueId: string) => void;
  onClose: () => void;
}

const GRID_COLUMNS = '2.5rem 4.5rem minmax(0,1fr) minmax(0,1.4fr) 7rem';
const NUMBERING_HINT = '开启歌词后置时，最终编号以『最终输出预览』为准';
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const DEFAULT_PRESETS: Record<SplitPresetId, boolean> = {
  'italic-mixed': true,
  dialogue: false,
};

function partLetter(index: number): string {
  return String.fromCharCode(65 + (index % 26));
}

function SplitPartCard({ part, index }: { part: string; index: number }) {
  return (
    <div
      className={`min-w-0 rounded-md bg-[var(--elevated)] px-2 py-1.5 ${
        index === 0
          ? 'border border-[var(--border-strong)]'
          : 'border border-dashed border-[var(--border-strong)]'
      }`}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <span
          className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded font-mono text-[0.7rem] font-bold ${
            index === 0
              ? 'bg-accent-dim text-accent'
              : 'bg-[var(--elevated-2)] text-[var(--text-dim)]'
          }`}
        >
          {partLetter(index)}
        </span>
        <span className="min-w-0 whitespace-pre-wrap break-words font-mono text-[0.8125rem] leading-relaxed text-[var(--text)]">
          {part || '（空）'}
        </span>
      </div>
    </div>
  );
}

function AlreadySplitCard({
  item,
  onUndo,
}: {
  item: BatchSplitAlreadySplitItem;
  onUndo?: (cueId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2 border-b border-info/25 bg-info-dim/15 px-3 py-3 last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 font-mono text-[0.8125rem] text-[var(--text-dim)]">
          <span className="rounded border border-info/40 bg-info-dim px-1.5 py-0.5 font-sans text-[0.7rem] font-semibold text-info-soft">
            已拆分
          </span>
          <span>原 #{item.originalIndex}</span>
          <span className="text-[var(--text-faint)]">
            {item.start} → {item.end}
          </span>
          {item.isLyric && (
            <span className="rounded border border-[var(--ok)]/40 bg-ok-dim px-1.5 py-0.5 font-sans text-[0.7rem] text-[var(--lyric)]">
              ♪ 歌词
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={!onUndo}
          onClick={() => onUndo?.(item.cueId)}
          className="h-7 shrink-0 rounded-md border border-danger/45 bg-danger/10 px-2.5 text-[0.75rem] text-danger-soft hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-40"
        >
          撤销此拆分
        </button>
      </div>
      <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
        <div className="min-w-0">
          <div className="mb-1 text-[0.7rem] text-[var(--text-faint)]">拆分前</div>
          <div className="whitespace-pre-wrap break-words font-mono text-[0.8125rem] leading-relaxed text-[var(--text-dim)]">
            {item.beforeLines.join('\n')}
          </div>
        </div>
        <div className="min-w-0">
          <div className="mb-1 text-[0.7rem] text-[var(--text-faint)]">
            当前已拆分为 {item.parts.length} 段
          </div>
          <div className="flex flex-col gap-1.5">
            {item.parts.map((part, index) => (
              <SplitPartCard key={index} part={part} index={index} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function SplitModalContent({
  fileName,
  cues,
  existingSplits,
  lyricReorderEnabled,
  onApply,
  onUndoSplit,
  onClose,
}: Omit<SplitModalProps, 'open'>) {
  const [enabledPresets, setEnabledPresets] =
    useState<Record<SplitPresetId, boolean>>(DEFAULT_PRESETS);
  const [stripDialogueDash, setStripDialogueDash] = useState(false);
  const [selection, setSelection] = useState<{ key: string; selected: Set<string> }>({
    key: '',
    selected: new Set(),
  });

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // 打开：记录触发元素、聚焦首个控件、Tab 焦点陷阱、Esc 关闭；关闭时归还焦点。
  useEffect(() => {
    const previous =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    returnFocusRef.current = previous;

    const dialog = dialogRef.current;
    const firstFocusable = dialog?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    (firstFocusable ?? dialog)?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      const node = dialogRef.current;
      if (!node) return;
      const focusable = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (element) => element.offsetParent !== null && element.getAttribute('aria-hidden') !== 'true',
      );
      if (focusable.length === 0) {
        event.preventDefault();
        node.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !node.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !node.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      previous?.focus?.();
    };
  }, []);

  const activePresets = useMemo(
    () => SPLIT_PRESETS.map((preset) => preset.id).filter((id) => enabledPresets[id]),
    [enabledPresets],
  );

  const previewResult = useMemo<BatchSplitPreviewResult>(() => {
    if (activePresets.length === 0) return { previews: [], alreadySplit: [] };
    return previewBatchSplit(cues, {
      presets: activePresets,
      stripDialogueDash,
      existingSplits,
    });
  }, [cues, activePresets, stripDialogueDash, existingSplits]);
  const preview: BatchSplitPreviewItem[] = previewResult.previews;
  const alreadySplit: BatchSplitAlreadySplitItem[] = previewResult.alreadySplit;

  const previewKey = useMemo(
    () =>
      [
        activePresets.join(','),
        stripDialogueDash ? 'strip' : 'keep',
        preview.map((item) => `${item.cueId}:${item.matchedPreset}:${item.parts.length}:${item.isLyric ? 'lyric' : 'text'}`).join('|'),
      ].join('::'),
    [activePresets, stripDialogueDash, preview],
  );

  // 歌词条目默认不勾选；选项变化时按 previewKey 回落到新的默认选择，避免 effect setState。
  const defaultSelected = useMemo(
    () => new Set(preview.filter((item) => !item.isLyric).map((item) => item.cueId)),
    [preview],
  );
  const selectedIds = selection.key === previewKey ? selection.selected : defaultSelected;

  const projectionView = useMemo(() => {
    const selectedPartsByCueId: Record<string, string[]> = {};
    for (const item of preview) {
      if (selectedIds.has(item.cueId)) selectedPartsByCueId[item.cueId] = item.parts;
    }
    return buildSplitProjectionView(cues, selectedPartsByCueId, existingSplits);
  }, [cues, preview, selectedIds, existingSplits]);

  const projection = projectionView.projection;

  const projectionByCueId = useMemo(
    () => new Map(projection.entries.map((entry) => [entry.cueId, entry])),
    [projection],
  );

  const updateSelected = (next: Set<string>) => {
    setSelection({ key: previewKey, selected: next });
  };

  const toggleOne = (cueId: string) => {
    const next = new Set(selectedIds);
    if (next.has(cueId)) next.delete(cueId);
    else next.add(cueId);
    updateSelected(next);
  };

  const selectAll = () => updateSelected(new Set(preview.map((item) => item.cueId)));
  const selectNone = () => updateSelected(new Set());
  const invertSelection = () =>
    updateSelected(new Set(preview.filter((item) => !selectedIds.has(item.cueId)).map((item) => item.cueId)));

  const togglePreset = (id: SplitPresetId) => {
    setEnabledPresets((current) => ({ ...current, [id]: !current[id] }));
  };

  const handleApply = () => {
    const specs: SubtitleSplitSpec[] = preview
      .filter((item) => selectedIds.has(item.cueId))
      .map((item) => ({
        cueId: item.cueId,
        parts: item.parts,
        baseLines: [...item.beforeLines],
        mode: item.matchedPreset === 'italic-mixed' ? 'batch-italic' : 'batch-dialogue',
        autoClosedItalic: item.autoClosedItalic || undefined,
      }));
    if (specs.length === 0) return;
    onApply(specs);
    onClose();
  };

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // 兜底：焦点在弹窗内且 Esc 时关闭，同时阻止冒泡到外层编辑器。
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
    }
  };

  const selectedCount = selectedIds.size;
  const dialogueEnabled = enabledPresets.dialogue;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-3 sm:p-5 compact:p-0">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="split-modal-title"
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
        className="flex h-[min(88vh,50rem)] w-full max-w-[72rem] flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)] text-[var(--text)] shadow-[var(--shadow-modal)] compact:h-[100dvh] compact:w-full compact:rounded-none compact:border-0"
      >
        {/* 标题栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--elevated)] px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-dim font-mono text-[0.8125rem] font-bold text-accent">
              A/B
            </span>
            <h2 id="split-modal-title" className="min-w-0 truncate text-[1rem] font-semibold">
              字幕分离 - {fileName}
            </h2>
            <span className="shrink-0 rounded-full border border-accent/40 bg-accent-dim px-2 py-0.5 font-mono text-[0.7rem] text-accent-soft">
              命中 {preview.length}
            </span>
            {alreadySplit.length > 0 && (
              <span className="shrink-0 rounded-full border border-info/40 bg-info-dim px-2 py-0.5 font-mono text-[0.7rem] text-info-soft">
                已拆分 {alreadySplit.length}
              </span>
            )}
            {lyricReorderEnabled && (
              <span className="hidden shrink-0 rounded-full border border-ok/40 bg-ok-dim px-2 py-0.5 text-[0.7rem] text-ok-soft sm:inline">
                歌词后置已开启
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭字幕分离弹窗"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-[1.125rem] text-[var(--text-dim)] hover:border-[var(--border)] hover:bg-[var(--panel)] hover:text-[var(--text)]"
          >
            ×
          </button>
        </div>

        {/* 预设模式 */}
        <div className="shrink-0 border-b border-[var(--border)] bg-[var(--panel)] px-5 py-3">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <div className="flex min-w-0 flex-wrap items-start gap-3">
              {SPLIT_PRESETS.map((preset) => {
                const active = enabledPresets[preset.id];
                return (
                  <div key={preset.id} className="flex min-w-0 max-w-[28rem] flex-col gap-1">
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => togglePreset(preset.id)}
                      className={`h-7 w-fit rounded-full border px-3 text-[0.75rem] transition-colors ${
                        active
                          ? 'border-accent bg-accent-dim text-accent-soft'
                          : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)] hover:text-[var(--text)]'
                      }`}
                    >
                      {preset.label}
                    </button>
                    <span className="whitespace-pre-wrap break-words font-mono text-[0.7rem] leading-relaxed text-[var(--text-faint)]">
                      {preset.example}
                    </span>
                  </div>
                );
              })}
            </div>

            {dialogueEnabled && (
              <label className="flex min-h-7 w-fit shrink-0 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)]">
                <input
                  type="checkbox"
                  checked={stripDialogueDash}
                  onChange={(event) => setStripDialogueDash(event.target.checked)}
                />
                拆分后去掉 &quot;- &quot; 前缀（默认关）
              </label>
            )}
          </div>
        </div>

        {/* 统计与选择 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-soft)] bg-[var(--bg)] px-5 py-2 text-[0.8125rem]">
          <div role="status" aria-live="polite" className="min-w-0 text-[var(--text-dim)]">
            命中 <b className="font-mono text-accent">{preview.length}</b> 条 → 新增{' '}
            <b className="font-mono text-accent">{projectionView.newAddedCueCount}</b> 条
            {projectionView.existingAddedCount > 0 && (
              <span className="text-[var(--text-faint)]">
                （已有拆分 +{projectionView.existingAddedCount}）
              </span>
            )}{' '}
            · 总数 <b className="font-mono text-[var(--text)]">{projectionView.totalBefore}</b> →{' '}
            <b className="font-mono text-[var(--text)]">{projection.totalAfter}</b> · 已选{' '}
            <b className="font-mono text-accent">{selectedCount}</b>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['全选', selectAll],
                ['全不选', selectNone],
                ['反选', invertSelection],
              ] as const
            ).map(([label, handler]) => (
              <button
                key={label}
                type="button"
                onClick={handler}
                disabled={preview.length === 0}
                className="h-7 rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* 预览列表 */}
        <div className="mx-5 my-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--bg)]">
          {preview.length > 0 && (
            <div
              className="hidden shrink-0 items-center border-b border-[var(--border)] bg-[var(--elevated)] px-3 py-2 text-[0.75rem] font-medium text-[var(--text-dim)] lg:grid"
              style={{ gridTemplateColumns: GRID_COLUMNS }}
            >
              <span>选择</span>
              <span>原#</span>
              <span>拆分前</span>
              <span>拆分后</span>
              <span title={NUMBERING_HINT}>编号变化</span>
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto">
            {alreadySplit.length > 0 && (
              <div className="border-b border-info/30">
                <div className="flex flex-wrap items-center gap-2 border-b border-info/25 bg-info-dim/25 px-3 py-2 text-[0.75rem] font-semibold text-info-soft">
                  已拆分（{alreadySplit.length} 条）
                  <span className="font-normal text-[var(--text-faint)]">
                    这些条目已应用当前预设的拆分，可逐条撤销
                  </span>
                </div>
                {alreadySplit.map((item) => (
                  <AlreadySplitCard key={item.cueId} item={item} onUndo={onUndoSplit} />
                ))}
              </div>
            )}

            {preview.length === 0 && alreadySplit.length === 0 ? (
              <div className="flex h-full min-h-[8rem] flex-col items-center justify-center gap-1 px-6 py-8 text-center text-[0.8125rem] text-[var(--text-dim)]">
                <span>未检测到可拆分的字幕。</span>
                <span className="text-[0.75rem] text-[var(--text-faint)]">
                  可尝试开启更多预设，或检查字幕中是否存在斜体混排 / 多人对话。
                </span>
              </div>
            ) : (
              preview.map((item) => {
                const checked = selectedIds.has(item.cueId);
                const entry = projectionByCueId.get(item.cueId);
                return (
                  <div
                    key={item.cueId}
                    className={`flex flex-col gap-2 border-b border-[var(--border-soft)] px-3 py-3 last:border-b-0 lg:grid lg:items-start lg:gap-3 ${
                      checked ? 'bg-accent-dim/25' : 'hover:bg-[var(--elevated)]/50'
                    }`}
                    style={{ gridTemplateColumns: GRID_COLUMNS }}
                  >
                    <div className="flex min-w-0 items-center gap-2 lg:contents">
                      <div className="flex items-center justify-center">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleOne(item.cueId)}
                          aria-label={`选择拆分第 ${item.originalIndex} 条字幕`}
                        />
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-[0.8125rem] text-[var(--text-dim)]">
                        <span className="lg:hidden">原</span>
                        <span>#{item.originalIndex}</span>
                        {item.isLyric && (
                          <span className="rounded border border-[var(--ok)]/40 bg-ok-dim px-1.5 py-0.5 font-sans text-[0.7rem] text-[var(--lyric)]">
                            ♪ 歌词
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div className="mb-1 text-[0.7rem] text-[var(--text-faint)] lg:hidden">
                        拆分前
                      </div>
                      <div className="whitespace-pre-wrap break-words text-[0.8125rem] leading-relaxed text-[var(--text-dim)]">
                        {item.beforeLines.join('\n')}
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div className="mb-1 text-[0.7rem] text-[var(--text-faint)] lg:hidden">
                        拆分后
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {item.parts.map((part, index) => (
                          <SplitPartCard key={index} part={part} index={index} />
                        ))}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[0.7rem] text-[var(--text-faint)]">
                        <span>
                          {item.start} → {item.end}
                        </span>
                        {item.autoClosedItalic && (
                          <span className="rounded border border-info/40 bg-info-dim px-1.5 py-0.5 font-sans text-[0.7rem] text-info-soft">
                            已补全斜体
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div className="mb-1 text-[0.7rem] text-[var(--text-faint)] lg:hidden">
                        编号变化
                      </div>
                      <div className="flex flex-wrap items-center gap-1 font-mono text-[0.8125rem]">
                        <span className="text-[var(--text-dim)]">{item.originalIndex}</span>
                        <span className="text-[var(--text-faint)]">→</span>
                        <span className="text-accent">
                          {entry?.projectedIndices.join('、') ?? item.originalIndex}
                        </span>
                      </div>
                      {entry && entry.precedingAddedCount > 0 && (
                        <span className="mt-1 inline-block rounded border border-[var(--border)] bg-[var(--elevated)] px-1.5 py-0.5 font-mono text-[0.7rem] text-[var(--text-faint)]">
                          前增 +{entry.precedingAddedCount}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* 页脚 */}
        <div className="flex shrink-0 flex-col gap-2 border-t border-[var(--border)] bg-[var(--elevated)] px-5 py-3 compact:pb-[max(0.75rem,env(safe-area-inset-bottom))] lg:flex-row lg:items-center lg:justify-between">
          <p className="min-w-0 text-[0.75rem] leading-relaxed text-[var(--text-faint)]">
            写入『拆分层』，在 1C 歌词后置之前生效；开启歌词后置时，最终编号以『最终输出预览』为准
          </p>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={selectedCount === 0}
              onClick={handleApply}
              className="h-8 rounded-lg bg-accent px-4 text-[0.8125rem] font-semibold text-accent-ink hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              应用选中({selectedCount})
            </button>
            <button
              type="button"
              onClick={onClose}
              className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-4 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)]"
            >
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * 批量字幕分离预览弹窗。
 * 关闭时整棵子树卸载，选择状态与焦点归还自然重置，无需在 effect 中 setState。
 */
export function SplitModal({ open, ...props }: SplitModalProps) {
  if (!open) return null;
  return <SplitModalContent {...props} />;
}
