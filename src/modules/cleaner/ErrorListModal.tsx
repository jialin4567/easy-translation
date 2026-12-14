'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { triggerBlobDownload } from '@/lib/download';
import { SubtitleCue } from './cleanEngine';
import {
  buildQaErrorCsv,
  buildQaErrorTxt,
  computeQaErrors,
  countInvolvedCues,
  countQaErrorsByKind,
  DEFAULT_QA_THRESHOLDS,
  getQaKindLabel,
  normalizeQaThresholds,
  QaError,
  QaFilterKind,
  QaThresholds,
  QA_KIND_META,
} from './subtitleQa';

interface ErrorListModalProps {
  open: boolean;
  fileName: string;
  /** currentResult.finalCues：与最终输出预览完全一致 */
  cues: readonly SubtitleCue[];
  onClose: () => void;
  /** 转到 / 双击 / Enter 跳转 */
  onGoToCue: (cueId: string) => void;
}

const ROW_HEIGHT = 36;
const OVERSCAN = 10;
const GRID_COLUMNS = '4rem 9rem 8rem 8rem 12rem 1fr';

const THRESHOLD_FIELDS: ReadonlyArray<{
  key: keyof QaThresholds;
  label: string;
  unit: string;
  min: number;
}> = [
  { key: 'maxLines', label: '最大行数', unit: '行', min: 1 },
  { key: 'maxCps', label: '最大阅读速度', unit: '字符/秒', min: 1 },
  { key: 'minDurationMs', label: '最短时长', unit: '毫秒', min: 0 },
  { key: 'maxDurationMs', label: '最长时长', unit: '毫秒', min: 1 },
  { key: 'maxLineChars', label: '单行最大字符', unit: '字符', min: 1 },
  { key: 'minGapMs', label: '最小间隔', unit: '毫秒', min: 0 },
];

function kindColor(kind: QaFilterKind): string {
  return QA_KIND_META.find((meta) => meta.key === kind)?.color ?? 'var(--text-dim)';
}

export function ErrorListModal({
  open,
  fileName,
  cues,
  onClose,
  onGoToCue,
}: ErrorListModalProps) {
  const [thresholds, setThresholds] = useState<QaThresholds>(DEFAULT_QA_THRESHOLDS);
  const [debouncedThresholds, setDebouncedThresholds] = useState<QaThresholds>(
    DEFAULT_QA_THRESHOLDS,
  );
  // 输入框字符串草稿：允许先清空再重新输入，不会因 NaN 立刻回弹旧值
  const [thresholdDrafts, setThresholdDrafts] = useState<Partial<Record<keyof QaThresholds, string>>>(
    {},
  );
  const [thresholdsOpen, setThresholdsOpen] = useState(false);
  const [activeKind, setActiveKind] = useState<QaFilterKind>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [scrollState, setScrollState] = useState<{ key: string; top: number }>({ key: '', top: 0 });
  const [viewportH, setViewportH] = useState(420);
  const [exportOpen, setExportOpen] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const exportRef = useRef<HTMLDivElement | null>(null);

  // 阈值输入 200ms 防抖，避免大文件每敲一个数字就全量重算
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedThresholds(thresholds), 200);
    return () => window.clearTimeout(timer);
  }, [thresholds]);

  const errors = useMemo(
    () => computeQaErrors(cues, debouncedThresholds),
    [cues, debouncedThresholds],
  );
  const counts = useMemo(() => countQaErrorsByKind(errors), [errors]);
  const involvedCues = useMemo(() => countInvolvedCues(errors), [errors]);

  const filtered = useMemo(
    () => (activeKind === 'all' ? errors : errors.filter((error) => error.kind === activeKind)),
    [errors, activeKind],
  );

  // 筛选或阈值变化后，若原选中行不存在则回落到第一条（派生值，无需 effect 重置）
  const effectiveSelectedId = useMemo(() => {
    if (selectedId && filtered.some((error) => error.id === selectedId)) return selectedId;
    return filtered[0]?.id ?? null;
  }, [filtered, selectedId]);

  // 列表容器随筛选/阈值变化重新挂载，滚动位置自然归零；据此判定当前滚动状态是否仍有效
  const listKey = [
    activeKind,
    debouncedThresholds.maxLines,
    debouncedThresholds.maxCps,
    debouncedThresholds.minDurationMs,
    debouncedThresholds.maxDurationMs,
    debouncedThresholds.maxLineChars,
    debouncedThresholds.minGapMs,
  ].join('|');
  const scrollTop = scrollState.key === listKey ? scrollState.top : 0;

  // 测量可视高度（窗口缩放 / 布局变化时保持窗口化计算准确）
  useEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (!el) return;
    const update = () => setViewportH(Math.max(120, el.clientHeight));
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, listKey]);

  // 打开时聚焦列表；Esc 关闭
  useEffect(() => {
    if (!open) return;
    listRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  // 导出下拉菜单点击外部关闭
  useEffect(() => {
    if (!exportOpen) return;
    const handler = (event: MouseEvent) => {
      if (!exportRef.current?.contains(event.target as Node)) setExportOpen(false);
    };
    window.addEventListener('mousedown', handler);
    return () => window.removeEventListener('mousedown', handler);
  }, [exportOpen]);

  const selectedError: QaError | null = useMemo(
    () => filtered.find((error) => error.id === effectiveSelectedId) ?? null,
    [filtered, effectiveSelectedId],
  );

  if (!open) return null;

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(
    filtered.length,
    Math.ceil((scrollTop + viewportH) / ROW_HEIGHT) + OVERSCAN,
  );
  const visibleRows = filtered.slice(start, end);

  const ensureRowVisible = (index: number) => {
    const el = listRef.current;
    if (!el) return;
    const top = index * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
  };

  const moveSelection = (delta: number) => {
    if (filtered.length === 0) return;
    const currentIndex = filtered.findIndex((error) => error.id === effectiveSelectedId);
    const baseIndex = currentIndex < 0 ? 0 : currentIndex;
    const nextIndex = Math.min(filtered.length - 1, Math.max(0, baseIndex + delta));
    setSelectedId(filtered[nextIndex].id);
    ensureRowVisible(nextIndex);
  };

  const handleGoTo = () => {
    if (!selectedError) return;
    onGoToCue(selectedError.cueId);
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveSelection(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      handleGoTo();
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (filtered.length > 0) {
        setSelectedId(filtered[0].id);
        ensureRowVisible(0);
      }
    } else if (event.key === 'End') {
      event.preventDefault();
      if (filtered.length > 0) {
        setSelectedId(filtered[filtered.length - 1].id);
        ensureRowVisible(filtered.length - 1);
      }
    }
  };

  const updateThreshold = (key: keyof QaThresholds, rawValue: string, min: number) => {
    setThresholdDrafts((prev) => ({ ...prev, [key]: rawValue }));
    const trimmed = rawValue.trim();
    if (!trimmed) return; // 允许暂时清空，失焦或合法输入时再回写
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) return;
    setThresholds((prev) =>
      normalizeQaThresholds({ ...prev, [key]: Math.max(min, parsed) }),
    );
  };

  const commitThresholdDraft = (key: keyof QaThresholds) => {
    const draft = thresholdDrafts[key];
    if (draft === undefined) return;
    setThresholds((prev) => {
      const parsed = Number.parseInt(draft.trim(), 10);
      return Number.isFinite(parsed)
        ? normalizeQaThresholds({ ...prev, [key]: parsed })
        : prev; // 非法/空值回退到上一个有效值
    });
    setThresholdDrafts((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const resetThresholds = () => {
    setThresholds({ ...DEFAULT_QA_THRESHOLDS });
    setThresholdDrafts({});
  };

  const baseName = fileName.replace(/\.srt$/i, '');

  const exportTxt = () => {
    triggerBlobDownload(
      `${baseName}_errors.txt`,
      new Blob([buildQaErrorTxt(errors, fileName)], { type: 'text/plain;charset=utf-8' }),
    );
    setExportOpen(false);
  };

  const exportCsv = () => {
    triggerBlobDownload(
      `${baseName}_errors.csv`,
      new Blob([buildQaErrorCsv(errors)], { type: 'text/csv;charset=utf-8' }),
    );
    setExportOpen(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-3 sm:p-5">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`错误列表 - ${fileName}`}
        className="flex h-[min(90vh,54rem)] w-full max-w-[78rem] flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)] text-[var(--text)] shadow-[var(--shadow-modal)]"
      >
        {/* 标题栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--elevated)] px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-danger/15 font-mono text-[0.9375rem] font-bold text-danger">
              !
            </span>
            <h2 className="truncate text-[1rem] font-semibold text-[var(--text)]">
              错误列表 - {fileName}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭错误列表弹窗"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[1.125rem] text-[var(--text-dim)] hover:border-[var(--border)] hover:bg-[var(--panel)] hover:text-[var(--text)]"
          >
            ×
          </button>
        </div>

        {/* 摘要 */}
        <div className="shrink-0 border-b border-[var(--border-soft)] bg-[var(--panel)] px-5 py-2 text-[0.8125rem] text-[var(--text-dim)]">
          共 <b className="font-mono text-accent">{errors.length}</b> 个错误，涉及 {cues.length}{' '}
          条中的 <b className="font-mono text-accent">{involvedCues}</b> 条字幕
        </div>

        {/* 折叠：检查阈值设置 */}
        <div className="shrink-0 border-b border-[var(--border)] bg-[var(--panel)] px-5">
          <div className="flex items-center justify-between gap-2 py-2">
            <button
              type="button"
              onClick={() => setThresholdsOpen((value) => !value)}
              aria-expanded={thresholdsOpen}
              className="flex items-center gap-2 text-[0.8125rem] font-medium text-[var(--text)]"
            >
              <span className="text-[0.75rem] text-[var(--text-dim)]">
                {thresholdsOpen ? '▼' : '▶'}
              </span>
              检查阈值设置
            </button>
            <button
              type="button"
              onClick={resetThresholds}
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)]"
            >
              恢复默认阈值
            </button>
          </div>

          {thresholdsOpen && (
            <div className="grid grid-cols-2 gap-2 pb-3 sm:grid-cols-3 lg:grid-cols-6">
              {THRESHOLD_FIELDS.map((field) => (
                <label key={field.key} className="block">
                  <span className="mb-1 block text-[0.7rem] text-[var(--text-dim)]">
                    {field.label}
                    <span className="ml-1 text-[var(--text-faint)]">({field.unit})</span>
                  </span>
                  <input
                    type="number"
                    min={field.min}
                    value={thresholdDrafts[field.key] ?? String(thresholds[field.key])}
                    onChange={(e) => updateThreshold(field.key, e.target.value, field.min)}
                    onBlur={() => commitThresholdDraft(field.key)}
                    className="w-full rounded border border-[var(--border)] bg-[var(--elevated)] px-2 py-1 text-center font-mono text-[0.8125rem] text-[var(--text)] focus:border-accent "
                  />
                </label>
              ))}
            </div>
          )}
        </div>

        {/* 分类卡片 */}
        <div className="grid shrink-0 grid-cols-2 gap-2 border-b border-[var(--border)] bg-[var(--bg)] px-5 py-2.5 sm:grid-cols-4 lg:grid-cols-8">
          {QA_KIND_META.map((meta) => {
            const count = counts[meta.key];
            const isActive = activeKind === meta.key;
            return (
              <button
                key={meta.key}
                type="button"
                aria-pressed={isActive}
                onClick={() => setActiveKind(meta.key)}
                className={[
                  'rounded-lg border border-l-4 px-2.5 py-1.5 text-left transition-colors',
                  isActive
                    ? 'border-accent bg-accent-dim/40'
                    : 'border-[var(--border)] bg-[var(--elevated)] hover:bg-[var(--elevated-2)]',
                  count === 0 ? 'opacity-55' : '',
                ].join(' ')}
                style={{ borderLeftColor: meta.color }}
              >
                <span
                  className="block font-mono text-[1.5rem] font-bold leading-tight"
                  style={{ color: meta.color }}
                >
                  {count}
                </span>
                <span className="block text-[0.75rem] text-[var(--text-dim)]">{meta.label}</span>
              </button>
            );
          })}
        </div>

        {/* 明细表（手写窗口化，1000+ 条错误只渲染可视区附近） */}
        <div
          role="grid"
          aria-rowcount={filtered.length}
          aria-label="字幕错误明细"
          className="mx-5 my-2.5 flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-[var(--border)] bg-bg"
        >
          <div
            role="row"
            className="grid shrink-0 border-b border-[var(--border)] bg-[var(--elevated)] px-3 py-2 text-[0.75rem] font-medium text-[var(--text-dim)]"
            style={{ gridTemplateColumns: GRID_COLUMNS }}
          >
            <div role="columnheader" className="font-mono">#</div>
            <div role="columnheader">错误</div>
            <div role="columnheader">显示</div>
            <div role="columnheader">隐藏</div>
            <div role="columnheader">详情</div>
            <div role="columnheader">文本</div>
          </div>

          <div
            key={listKey}
            ref={listRef}
            tabIndex={0}
            onScroll={(event) =>
              setScrollState({ key: listKey, top: event.currentTarget.scrollTop })
            }
            onKeyDown={handleListKeyDown}
            className="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
          >
            {filtered.length === 0 ? (
              <div className="flex h-full items-center justify-center text-[0.875rem] text-[var(--text-dim)]">
                当前阈值下没有发现错误
              </div>
            ) : (
              <>
                <div style={{ height: start * ROW_HEIGHT }} aria-hidden="true" />
                {visibleRows.map((error) => {
                  const isSelected = error.id === effectiveSelectedId;
                  const color = kindColor(error.kind);
                  return (
                    <div
                      key={error.id}
                      role="row"
                      aria-selected={isSelected}
                      onClick={() => setSelectedId(error.id)}
                      onDoubleClick={() => onGoToCue(error.cueId)}
                      className={[
                        'grid cursor-pointer items-center border-l-2 px-3 text-[0.8125rem]',
                        isSelected
                          ? 'border-l-accent bg-accent-dim/50'
                          : 'border-l-transparent hover:bg-[var(--elevated)]/60',
                      ].join(' ')}
                      style={{ gridTemplateColumns: GRID_COLUMNS, height: ROW_HEIGHT }}
                    >
                      <div role="gridcell" className="font-mono text-[0.75rem] text-[var(--text-dim)]">
                        {error.index}
                      </div>
                      <div role="gridcell" className="flex items-center gap-1.5">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: color }}
                        />
                        <span style={{ color }}>{getQaKindLabel(error.kind)}</span>
                      </div>
                      <div role="gridcell" className="font-mono text-[0.75rem] text-[var(--text-dim)]">
                        {error.show}
                      </div>
                      <div role="gridcell" className="font-mono text-[0.75rem] text-[var(--text-dim)]">
                        {error.hide}
                      </div>
                      <div role="gridcell" className="truncate pr-2 text-[0.75rem] text-[var(--text-dim)]">
                        {error.detail}
                      </div>
                      <div
                        role="gridcell"
                        className="truncate text-[var(--text)]"
                        title={error.text}
                      >
                        {error.text.replace(/\r?\n/g, ' / ')}
                      </div>
                    </div>
                  );
                })}
                <div
                  style={{ height: Math.max(0, (filtered.length - end) * ROW_HEIGHT) }}
                  aria-hidden="true"
                />
              </>
            )}
          </div>
        </div>

        {/* 底栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--elevated)] px-5 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div ref={exportRef} className="relative">
              <button
                type="button"
                disabled={errors.length === 0}
                aria-haspopup="menu"
                aria-expanded={exportOpen}
                onClick={() => setExportOpen((value) => !value)}
                className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-3 py-1.5 text-[0.8125rem] text-[var(--text)] hover:border-accent/60 disabled:cursor-not-allowed disabled:opacity-40"
              >
                导出错误列表 ▾
              </button>
              {exportOpen && (
                <div
                  role="menu"
                  className="absolute bottom-full left-0 z-10 mb-1 w-40 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--elevated)] "
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={exportTxt}
                    className="block w-full px-3 py-2 text-left text-[0.8125rem] text-[var(--text)] hover:bg-[var(--elevated-2)]"
                  >
                    导出为 TXT
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={exportCsv}
                    className="block w-full px-3 py-2 text-left text-[0.8125rem] text-[var(--text)] hover:bg-[var(--elevated-2)]"
                  >
                    导出为 CSV（含 BOM）
                  </button>
                </div>
              )}
            </div>
            <span className="text-[0.75rem] text-[var(--text-faint)]">
              双击某行或按 Enter 跳转至该条字幕
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!selectedError}
              onClick={handleGoTo}
              className="rounded-lg bg-accent hover:bg-accent-hover px-5 py-1.5 text-[0.875rem] font-semibold text-accent-ink disabled:cursor-not-allowed disabled:opacity-40"
            >
              转到
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[var(--border)] bg-[var(--panel)] px-4 py-1.5 text-[0.875rem] text-[var(--text-dim)] hover:text-[var(--text)]"
            >
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
