'use client';

import { useEffect, useMemo, useRef } from 'react';
import type { ReplacePreviewItem, ReplaceRule } from '../replaceEngine';
import { InlineDiff, type DiffRange } from './InlineDiff';

const MAX_RENDER_ROWS = 300;

interface ReplaceDiffPreviewProps {
  items: readonly ReplacePreviewItem[];
  selected: ReadonlySet<string>;
  onToggle: (cueId: string) => void;
  onSelectAll: () => void;
  onSelectNone: () => void;
  onInvert: () => void;
  emptyHint: string;
  /** 批量模式可折叠预览区 */
  collapsible?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  computing?: boolean;
  /** 单条模式：命中位点与当前焦点 */
  hitRanges?: ReadonlyMap<string, readonly DiffRange[]>;
  focusedCueId?: string | null;
  focusedHit?: DiffRange | null;
  /** 批量模式：命中规则 chip */
  ruleLookup?: (ruleId: string) => ReplaceRule | undefined;
  showRuleChips?: boolean;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function RuleChips({
  item,
  ruleLookup,
}: {
  item: ReplacePreviewItem;
  ruleLookup?: (ruleId: string) => ReplaceRule | undefined;
}) {
  const shown = item.hitRuleIds.slice(0, 2);
  const rest = item.hitRuleIds.length - shown.length;

  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
      {shown.map((ruleId) => {
        const rule = ruleLookup?.(ruleId);
        const label = rule ? `${rule.find}→${rule.replace}` : ruleId;
        return (
          <span
            key={ruleId}
            title={label}
            className="max-w-[11rem] truncate rounded border border-line bg-elevated px-1.5 py-0.5 font-mono text-[0.66rem] text-fg-dim"
          >
            {rule ? `${rule.find}→${rule.replace}` : '规则'}
          </span>
        );
      })}
      {rest > 0 && (
        <span className="rounded border border-line bg-elevated px-1.5 py-0.5 font-mono text-[0.66rem] text-fg-dim">
          +{rest}
        </span>
      )}
    </div>
  );
}

export function ReplaceDiffPreview({
  items,
  selected,
  onToggle,
  onSelectAll,
  onSelectNone,
  onInvert,
  emptyHint,
  collapsible = false,
  expanded = true,
  onToggleExpanded,
  computing = false,
  hitRanges,
  focusedCueId,
  focusedHit,
  ruleLookup,
  showRuleChips = false,
}: ReplaceDiffPreviewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const changedLines = useMemo(
    () => items.reduce((sum, item) => sum + item.changedLineCount, 0),
    [items],
  );
  const allSelected = items.length > 0 && items.every((item) => selected.has(item.cueId));
  const visibleItems = items.slice(0, MAX_RENDER_ROWS);

  useEffect(() => {
    if (!focusedCueId || !expanded) return;
    const container = scrollRef.current;
    const row = container?.querySelector<HTMLElement>(
      `[data-cue-id="${CSS.escape(focusedCueId)}"]`,
    );
    row?.scrollIntoView({
      block: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  }, [focusedCueId, focusedHit?.start, focusedHit?.end, expanded]);

  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-line bg-panel">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-elevated px-3 py-2">
        <span className="text-[0.75rem] text-fg-dim">
          影响 <b className="font-mono text-accent">{items.length}</b> 条 · 变更{' '}
          <b className="font-mono text-info-soft">{changedLines}</b> 行 · 已选{' '}
          <b className="font-mono text-ok-soft">{selected.size}</b> 条
          {computing && <span className="ml-2 text-fg-faint">计算中…</span>}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={onSelectAll}
            disabled={items.length === 0}
            className="h-7 rounded-md border border-line bg-panel px-2.5 text-[0.75rem] text-fg-dim transition-colors hover:text-fg disabled:opacity-40"
          >
            全选
          </button>
          <button
            type="button"
            onClick={onSelectNone}
            disabled={items.length === 0}
            className="h-7 rounded-md border border-line bg-panel px-2.5 text-[0.75rem] text-fg-dim transition-colors hover:text-fg disabled:opacity-40"
          >
            全不选
          </button>
          <button
            type="button"
            onClick={onInvert}
            disabled={items.length === 0}
            className="h-7 rounded-md border border-line bg-panel px-2.5 text-[0.75rem] text-fg-dim transition-colors hover:text-fg disabled:opacity-40"
          >
            反选
          </button>
          {collapsible && (
            <button
              type="button"
              onClick={onToggleExpanded}
              aria-expanded={expanded}
              className="h-7 rounded-md border border-line bg-panel px-2.5 text-[0.75rem] text-fg-dim transition-colors hover:text-fg"
            >
              {expanded ? '收起预览' : '展开预览'}
            </button>
          )}
        </div>
      </div>

      {(!collapsible || expanded) && (
        <div
          ref={scrollRef}
          className={[
            'min-h-0 flex-1 overflow-auto transition-opacity',
            computing ? 'opacity-60' : '',
          ].join(' ')}
        >
          <table className="w-full border-collapse text-left">
            <thead className="sticky top-0 z-10 border-b border-line bg-elevated text-[0.75rem] text-fg-dim">
              <tr>
                <th scope="col" className="w-12 px-2 py-2 text-center font-medium">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={() => (allSelected ? onSelectNone() : onSelectAll())}
                    disabled={items.length === 0}
                    aria-label="全选/取消全选预览条目"
                    className="h-4 w-4 cursor-pointer"
                  />
                </th>
                <th scope="col" className="w-12 px-2 py-2 font-mono font-medium">
                  #
                </th>
                <th scope="col" className="w-[42%] px-3 py-2 font-medium">
                  之前
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  之后
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-soft text-[0.8125rem]">
              {visibleItems.map((item) => {
                const focused = focusedCueId === item.cueId;
                return (
                  <tr
                    key={item.cueId}
                    data-cue-id={item.cueId}
                    aria-current={focused ? 'location' : undefined}
                    className={[
                      'align-top transition-colors',
                      focused
                        ? 'border-l-2 border-accent bg-accent-dim/40'
                        : 'hover:bg-elevated/65',
                    ].join(' ')}
                  >
                    <td className="px-2 py-2 text-center">
                      <input
                        type="checkbox"
                        checked={selected.has(item.cueId)}
                        onChange={() => onToggle(item.cueId)}
                        aria-label={`选择第 ${item.index} 条替换`}
                        className="h-4 w-4 cursor-pointer"
                      />
                    </td>
                    <td className="px-2 py-2 font-mono text-[0.75rem] text-fg-dim">
                      <div className="flex flex-wrap items-center gap-1">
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
                    </td>
                    <td className="min-w-0 px-3 py-2 leading-relaxed text-fg-dim">
                      <div className="whitespace-pre-wrap break-words">
                        <InlineDiff
                          column="before"
                          before={item.before}
                          after={item.after}
                          segments={hitRanges ? undefined : item.diff}
                          hits={hitRanges?.get(item.cueId)}
                          currentHit={focused ? focusedHit : null}
                        />
                      </div>
                      {showRuleChips && (
                        <RuleChips item={item} ruleLookup={ruleLookup} />
                      )}
                    </td>
                    <td className="min-w-0 px-3 py-2 leading-relaxed text-fg">
                      <div className="whitespace-pre-wrap break-words">
                        <InlineDiff column="after" before={item.before} after={item.after} segments={item.diff} />
                      </div>
                    </td>
                  </tr>
                );
              })}
              {items.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-12 text-center text-[0.8125rem] text-fg-dim">
                    {emptyHint}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {items.length > MAX_RENDER_ROWS && (
            <p className="border-t border-line px-3 py-2 text-[0.72rem] text-fg-faint">
              仅显示前 {MAX_RENDER_ROWS} 条，共 {items.length} 条；应用选中仍作用于全部已选。
            </p>
          )}
        </div>
      )}
    </div>
  );
}
