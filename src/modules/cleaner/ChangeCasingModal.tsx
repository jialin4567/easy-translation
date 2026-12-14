'use client';

import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { computeInlineDiff } from './aiReviewProtocol';
import {
  CHANGE_CASING_MODES,
  ChangeCasingMode,
  loadCustomCasingNames,
  parseCustomCasingNames,
  previewChangeCasing,
  saveCustomCasingNames,
} from './changeCasingEngine';
import { getProperNounStats, ProperNounLang } from './properNouns';
import { SubtitleCue } from './cleanEngine';

interface ChangeCasingModalProps {
  fileName: string;
  /** 与查找替换一致：currentResult.replaceInputCues（含拆分与子段手改） */
  cues: readonly SubtitleCue[];
  onClose: () => void;
  /** cueId -> 新文本，统一写入手动修改覆盖层 */
  onApply: (edits: Record<string, string>) => void;
}

interface SelectionState {
  key: string;
  deselected: Set<string>;
}

const EMPTY_DESELECTED: ReadonlySet<string> = new Set<string>();
const ROW_HEIGHT = 52;
const OVERSCAN = 8;
const GRID_COLUMNS = '2.75rem 4rem minmax(0,1fr) minmax(0,1fr)';

function DiffAfter({ before, after }: { before: string; after: string }) {
  const segments = computeInlineDiff(before, after);
  return (
    <span>
      {segments.map((seg, index) => {
        if (seg.type === 'removed') {
          return (
            <s key={index} className="text-danger">
              {seg.text}
            </s>
          );
        }
        if (seg.type === 'added') {
          return (
            <mark key={index} className="rounded bg-ok/28 px-0.5 text-ok-soft">
              {seg.text}
            </mark>
          );
        }
        return <span key={index}>{seg.text}</span>;
      })}
    </span>
  );
}

export function ChangeCasingModal({
  fileName,
  cues,
  onClose,
  onApply,
}: ChangeCasingModalProps) {
  const [mode, setMode] = useState<ChangeCasingMode>('normal');
  const [onlyAllCapsOrLower, setOnlyAllCapsOrLower] = useState(true);
  const [respectCrossCueSentence, setRespectCrossCueSentence] = useState(true);
  const [customNamesText, setCustomNamesText] = useState<string>(() => loadCustomCasingNames());
  const [namesOpen, setNamesOpen] = useState(false);
  const [dictLangs, setDictLangs] = useState<Record<'en' | 'ja' | 'ko', boolean>>({
    en: true,
    ja: true,
    ko: true,
  });
  const [selection, setSelection] = useState<SelectionState>({ key: '', deselected: new Set() });
  const [appliedHint, setAppliedHint] = useState<{ key: string; message: string } | null>(null);
  const [scrollState, setScrollState] = useState<{ key: string; top: number }>({
    key: '',
    top: 0,
  });
  const [viewportH, setViewportH] = useState(420);

  const listRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const deferredNamesText = useDeferredValue(customNamesText);
  const customNames = useMemo(
    () => parseCustomCasingNames(deferredNamesText),
    [deferredNamesText],
  );
  const enabledDictLangs = useMemo<ProperNounLang[]>(
    () => [
      'core',
      ...(dictLangs.en ? (['en'] as const) : []),
      ...(dictLangs.ja ? (['ja'] as const) : []),
      ...(dictLangs.ko ? (['ko'] as const) : []),
    ],
    [dictLangs],
  );
  const dictStats = useMemo(() => getProperNounStats(), []);

  // 自定义词表持久化（输入即存，SSR 安全）
  useEffect(() => {
    saveCustomCasingNames(customNamesText);
  }, [customNamesText]);

  const preview = useMemo(
    () =>
      previewChangeCasing(cues, {
        mode,
        onlyAllCapsOrLower,
        respectCrossCueSentence,
        customNames,
        enabledDictLangs,
      }),
    [cues, mode, onlyAllCapsOrLower, respectCrossCueSentence, customNames, enabledDictLangs],
  );

  const previewKey = useMemo(
    () => `${mode}|${preview.map((item) => item.cueId).join('|')}`,
    [mode, preview],
  );
  // 勾选状态只随「模式 / 选项」重置，不随部分应用后 preview 变短而清空，
  // 否则用户刻意取消勾选的剩余条目会被重新选中。
  const selectionKey = useMemo(
    () =>
      `${mode}|${onlyAllCapsOrLower}|${respectCrossCueSentence}|${deferredNamesText}|${enabledDictLangs.join(',')}`,
    [mode, onlyAllCapsOrLower, respectCrossCueSentence, deferredNamesText, enabledDictLangs],
  );
  const deselected =
    selection.key === selectionKey ? selection.deselected : EMPTY_DESELECTED;

  const selectedIds = useMemo(
    () =>
      new Set(
        preview.filter((item) => !deselected.has(item.cueId)).map((item) => item.cueId),
      ),
    [preview, deselected],
  );

  const selectedCount = selectedIds.size;
  const allSelected = preview.length > 0 && selectedCount === preview.length;

  // 列表随模式 / 预览内容变化重新挂载，滚动位置自然归零
  const scrollTop = scrollState.key === previewKey ? scrollState.top : 0;

  // 焦点进入与返还
  useEffect(() => {
    returnFocusRef.current =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    listRef.current?.focus();
    const previous = returnFocusRef.current;
    return () => {
      previous?.focus?.();
    };
  }, []);

  // Esc 关闭
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  // 测量可视高度，保证窗口化渲染准确
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const update = () => setViewportH(Math.max(120, el.clientHeight));
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [previewKey]);

  // 上次应用提示仅在当前模式 / 选项 / 词表下展示，切换后自然失效（无需 effect 清空）。
  const appliedHintMessage =
    appliedHint && appliedHint.key === selectionKey ? appliedHint.message : null;

  const setDeselected = (next: Set<string>) =>
    setSelection({ key: selectionKey, deselected: next });

  const toggleOne = (cueId: string) => {
    const next = new Set(deselected);
    if (next.has(cueId)) next.delete(cueId);
    else next.add(cueId);
    setDeselected(next);
  };

  const selectAll = () => setDeselected(new Set());
  const selectNone = () => setDeselected(new Set(preview.map((item) => item.cueId)));
  const invertSelection = () =>
    setDeselected(
      new Set(preview.filter((item) => selectedIds.has(item.cueId)).map((item) => item.cueId)),
    );

  const handleApply = () => {
    if (selectedCount === 0) return;
    const edits: Record<string, string> = {};
    for (const item of preview) {
      if (selectedIds.has(item.cueId)) edits[item.cueId] = item.after;
    }
    onApply(edits);
    setAppliedHint({ key: selectionKey, message: `已提交 ${selectedCount} 项更改` });
    // 应用后仅取消已提交条目的勾选，保留用户此前的未勾选状态，避免重复写入。
    const nextDeselected = new Set(deselected);
    for (const cueId of selectedIds) nextDeselected.add(cueId);
    setDeselected(nextDeselected);
  };

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(
    preview.length,
    Math.ceil((scrollTop + viewportH) / ROW_HEIGHT) + OVERSCAN,
  );
  const visibleRows = preview.slice(start, end);

  const normalMode = mode === 'normal';
  const namesCount = customNames.length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-3 sm:p-5">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`更改大小写 - ${fileName}`}
        className="flex h-[min(90vh,54rem)] w-full max-w-[78rem] flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)] text-[var(--text)] shadow-[var(--shadow-modal)]"
      >
        {/* 标题栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--elevated)] px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-dim font-mono text-[0.8125rem] font-bold text-accent">
              Aa
            </span>
            <h3 className="truncate text-[1rem] font-semibold text-[var(--text)]">
              更改大小写 - {fileName}
            </h3>
            <span className="hidden rounded bg-info-dim px-2 py-0.5 font-mono text-[0.75rem] text-info-soft sm:inline">
              将改动 {preview.length} 条
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭更改大小写弹窗"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[1.125rem] text-[var(--text-dim)] hover:border-[var(--border)] hover:bg-[var(--panel)] hover:text-[var(--text)]"
          >
            ×
          </button>
        </div>

        {/* 模式与选项 */}
        <div className="shrink-0 space-y-2 border-b border-[var(--border)] bg-[var(--panel)] px-5 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[0.8125rem] font-medium text-[var(--text-dim)]">模式</span>
            {CHANGE_CASING_MODES.map((item) => {
              const active = mode === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  title={item.hint}
                  aria-pressed={active}
                  onClick={() => setMode(item.value)}
                  className={[
                    'rounded-full border px-3 py-1 text-[0.8125rem] font-medium transition-colors',
                    active
                      ? 'border-accent bg-info-dim text-info-soft'
                      : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)] hover:text-[var(--text)]',
                  ].join(' ')}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {normalMode && (
            <div className="flex flex-wrap items-center gap-2">
              <label
                className={[
                  'flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[0.8125rem]',
                  onlyAllCapsOrLower
                    ? 'border-accent bg-info-dim text-info-soft'
                    : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)]',
                ].join(' ')}
                title="仅处理纯全大写或纯全小写的字幕条，跳过已经混合大小写的正常字幕"
              >
                <input
                  type="checkbox"
                  checked={onlyAllCapsOrLower}
                  onChange={(e) => setOnlyAllCapsOrLower(e.target.checked)}
                  className="h-3.5 w-3.5 "
                />
                仅处理全大写或全小写条目
              </label>
              <label
                className={[
                  'flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[0.8125rem]',
                  respectCrossCueSentence
                    ? 'border-accent bg-info-dim text-info-soft'
                    : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)]',
                ].join(' ')}
                title="上一条以逗号 / 分号 / 冒号 / 连字符或普通字母结尾时，当前条开头不强制大写；Dr. / Mr. 等缩写点不算句末"
              >
                <input
                  type="checkbox"
                  checked={respectCrossCueSentence}
                  onChange={(e) => setRespectCrossCueSentence(e.target.checked)}
                  className="h-3.5 w-3.5 "
                />
                跨条续句判断
              </label>
            </div>
          )}

          {/* 自定义专有名词词表（默认折叠） */}
          <div>
            <button
              type="button"
              onClick={() => setNamesOpen((value) => !value)}
              aria-expanded={namesOpen}
              className="flex items-center gap-2 py-0.5 text-[0.8125rem] font-medium text-[var(--text)]"
            >
              <span className="text-[0.75rem] text-[var(--text-dim)]">
                {namesOpen ? '▼' : '▶'}
              </span>
              自定义专有名词词表
              <span
                className={[
                  'rounded px-2 py-0.5 text-[0.75rem] font-medium',
                  namesCount > 0
                    ? 'bg-accent-dim text-accent'
                    : 'bg-[var(--elevated-2)] text-[var(--text-dim)]',
                ].join(' ')}
              >
                {namesCount > 0 ? `${namesCount} 项` : '未设置'}
              </span>
            </button>
            {namesOpen && (
              <div className="mt-1.5 space-y-1">
                <textarea
                  value={customNamesText}
                  onChange={(e) => setCustomNamesText(e.target.value)}
                  rows={3}
                  placeholder="Raccoon City, Umbrella Corporation, Mr. Smith&#10;（逗号或换行分隔，按录入大小写整词还原）"
                  aria-label="自定义专有名词词表"
                  className="w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--elevated)] px-3 py-2 font-mono text-[0.8125rem] leading-relaxed text-[var(--text)] focus:border-accent "
                />
                <div className="text-[0.75rem] text-[var(--text-faint)]">
                  支持多词短语（如 Raccoon City），仅按整词匹配，不会破坏 HTML / ASS 标签。
                </div>
              </div>
            )}
          </div>

          {/* 内置词典语言分组（core 始终启用） */}
          <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-soft)] pt-2">
            <span className="mr-1 text-[0.75rem] font-medium text-[var(--text-dim)]">
              内置词典
            </span>
            {(
              [
                ['en', '英文'],
                ['ja', '日文罗马字'],
                ['ko', '韩文罗马字'],
              ] as const
            ).map(([lang, label]) => {
              const active = dictLangs[lang];
              return (
                <label
                  key={lang}
                  title={`启用${label}内置专有名词（${dictStats.byLang[lang]} 条）`}
                  className={[
                    'flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[0.75rem] transition-colors',
                    active
                      ? 'border-accent bg-info-dim text-info-soft'
                      : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)]',
                  ].join(' ')}
                >
                  <input
                    type="checkbox"
                    checked={active}
                    onChange={(e) =>
                      setDictLangs((current) => ({ ...current, [lang]: e.target.checked }))
                    }
                    className="h-3 w-3 "
                  />
                  {label}
                  <span className="font-mono text-[0.6875rem] opacity-70">
                    {dictStats.byLang[lang]}
                  </span>
                </label>
              );
            })}
            <span className="text-[0.75rem] text-[var(--text-faint)]">
              核心始终启用 · 共 {dictStats.total} 条 · 去歧义黑名单{' '}
              {dictStats.blacklistCount} 条
            </span>
          </div>
        </div>

        {/* 选择操作栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-soft)] bg-[var(--panel)] px-5 py-2">
          <span className="text-[0.8125rem] text-[var(--text-dim)]">
            将改动 <b className="font-mono text-accent">{preview.length}</b> 条（已选{' '}
            <b className="font-mono text-info-soft">{selectedCount}</b> 条）
            {appliedHintMessage && (
              <span className="ml-2 text-ok-soft">{appliedHintMessage}</span>
            )}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={selectAll}
              disabled={preview.length === 0}
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-40"
            >
              全选
            </button>
            <button
              type="button"
              onClick={selectNone}
              disabled={preview.length === 0}
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-40"
            >
              全不选
            </button>
            <button
              type="button"
              onClick={invertSelection}
              disabled={preview.length === 0}
              className="rounded-md border border-[var(--border)] bg-[var(--elevated)] px-2.5 py-1 text-[0.75rem] text-[var(--text-dim)] hover:text-[var(--text)] disabled:opacity-40"
            >
              反选
            </button>
          </div>
        </div>

        {/* 预览列表（手写窗口化，900+ 条也保持流畅） */}
        <div
          role="grid"
          aria-rowcount={preview.length}
          aria-label="更改大小写预览"
          className="mx-5 my-2.5 flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-[var(--border)] bg-bg"
        >
          <div
            role="row"
            className="grid shrink-0 border-b border-[var(--border)] bg-[var(--elevated)] px-3 py-2 text-[0.75rem] font-medium text-[var(--text-dim)]"
            style={{ gridTemplateColumns: GRID_COLUMNS }}
          >
            <div role="columnheader" className="text-center">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={() => (allSelected ? selectNone() : selectAll())}
                disabled={preview.length === 0}
                aria-label="全选/取消全选预览条目"
                className="h-4 w-4 cursor-pointer "
              />
            </div>
            <div role="columnheader" className="font-mono">#</div>
            <div role="columnheader">之前</div>
            <div role="columnheader">之后</div>
          </div>

          <div
            key={previewKey}
            ref={listRef}
            tabIndex={0}
            onScroll={(event) =>
              setScrollState({ key: previewKey, top: event.currentTarget.scrollTop })
            }
            className="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
          >
            {preview.length === 0 ? (
              <div className="flex h-full items-center justify-center px-4 text-center text-[0.875rem] text-[var(--text-dim)]">
                当前模式下没有需要更改的字幕
              </div>
            ) : (
              <>
                <div style={{ height: start * ROW_HEIGHT }} aria-hidden="true" />
                {visibleRows.map((item) => {
                  const checked = selectedIds.has(item.cueId);
                  return (
                    <div
                      key={item.cueId}
                      role="row"
                      aria-selected={checked}
                      onClick={() => toggleOne(item.cueId)}
                      className={[
                        'grid cursor-pointer items-center overflow-hidden border-l-2 px-3 text-[0.8125rem]',
                        checked
                          ? 'border-l-accent bg-accent-dim/35'
                          : 'border-l-transparent hover:bg-[var(--elevated)]/65',
                      ].join(' ')}
                      style={{ gridTemplateColumns: GRID_COLUMNS, height: ROW_HEIGHT }}
                    >
                      <div
                        role="gridcell"
                        className="text-center"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleOne(item.cueId)}
                          aria-label={`选择第 ${item.index} 条更改`}
                          className="h-4 w-4 cursor-pointer "
                        />
                      </div>
                      <div
                        role="gridcell"
                        className="flex flex-wrap items-center gap-1 font-mono text-[0.75rem] text-[var(--text-dim)]"
                      >
                        <span>{item.index}</span>
                        {item.splitPartIndex !== undefined &&
                          item.splitPartCount !== undefined && (
                            <span
                              title={`拆分第 ${item.splitPartIndex + 1} / ${item.splitPartCount} 段`}
                              className="rounded border border-info/40 bg-info-dim px-1 py-0.5 font-sans text-[0.66rem] font-semibold text-info-soft"
                            >
                              {item.splitPartIndex + 1}/{item.splitPartCount}
                            </span>
                          )}
                      </div>
                      <div
                        role="gridcell"
                        className="truncate pr-2 leading-relaxed text-[var(--text-dim)]"
                        title={item.before}
                      >
                        {item.before.replace(/\r?\n/g, ' / ')}
                      </div>
                      <div
                        role="gridcell"
                        className="truncate pr-2 text-[var(--text)]"
                        title={item.after}
                      >
                        <DiffAfter
                          before={item.before.replace(/\r?\n/g, ' / ')}
                          after={item.after.replace(/\r?\n/g, ' / ')}
                        />
                      </div>
                    </div>
                  );
                })}
                <div
                  style={{ height: Math.max(0, (preview.length - end) * ROW_HEIGHT) }}
                  aria-hidden="true"
                />
              </>
            )}
          </div>
        </div>

        {/* 底栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--elevated)] px-5 py-3">
          <div className="text-[0.75rem] text-[var(--text-dim)]">
            所有更改统一写入「手动修改」覆盖层，可单条恢复或清空手改；不会改动 HTML / ASS 标签
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={selectedCount === 0}
              onClick={handleApply}
              className="rounded-lg bg-accent hover:bg-accent-hover px-5 py-1.5 text-[0.875rem] font-semibold text-accent-ink disabled:cursor-not-allowed disabled:opacity-40"
            >
              应用 {selectedCount} 项更改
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
