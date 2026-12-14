'use client';

import { useMemo, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { splitCueTextAtLine, splitCueTextAtOffset } from './subtitleSplit';

export interface SplitCueInlinePayload {
  parts: [string, string];
  mode: 'manual-offset' | 'manual-line';
  autoClosedItalic: boolean;
}

export interface SplitCueInlineProps {
  start: string;
  end: string;
  draftText: string;
  cursorOffset: number;
  onConfirmSplit: (payload: SplitCueInlinePayload) => void;
  onCancel: () => void;
}

type SplitMode = 'offset' | 'line';

function PartCard({
  label,
  text,
  dashed,
}: {
  label: string;
  text: string;
  dashed: boolean;
}) {
  return (
    <div
      className={`min-w-0 rounded-md bg-[var(--elevated)] p-2 ${
        dashed
          ? 'border border-dashed border-[var(--border-strong)]'
          : 'border border-[var(--border-strong)]'
      }`}
    >
      <div className="mb-1 flex items-center gap-1.5">
        <span
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded font-mono text-[0.7rem] font-bold ${
            dashed ? 'bg-[var(--elevated-2)] text-[var(--text-dim)]' : 'bg-accent-dim text-accent'
          }`}
        >
          {label}
        </span>
        <span className="text-[0.7rem] text-[var(--text-faint)]">
          {dashed ? '虚线 · 后续条目' : '实线 · 首条'}
        </span>
      </div>
      <div className="whitespace-pre-wrap break-words font-mono text-[0.8125rem] leading-relaxed text-[var(--text)]">
        {text}
      </div>
    </div>
  );
}

/**
 * 单条字幕编辑态下的内联拆分面板。
 * 纯派生计算：所有预览都基于 props + 本地模式状态即时计算，不在 effect 中 setState。
 */
export function SplitCueInline({
  start,
  end,
  draftText,
  cursorOffset,
  onConfirmSplit,
  onCancel,
}: SplitCueInlineProps) {
  const [mode, setMode] = useState<SplitMode>('offset');
  const [lineIndex, setLineIndex] = useState(0);

  const lines = draftText.split('\n');
  const canSplitLine = lines.length >= 2;
  const lineBreakCount = Math.max(0, lines.length - 1);
  const effectiveMode: SplitMode = mode === 'line' && canSplitLine ? 'line' : 'offset';
  const effectiveLineIndex = Math.min(Math.max(lineIndex, 0), Math.max(0, lineBreakCount - 1));

  const preview = useMemo(
    () =>
      effectiveMode === 'offset'
        ? splitCueTextAtOffset(draftText, cursorOffset)
        : splitCueTextAtLine(lines, effectiveLineIndex),
    [draftText, cursorOffset, effectiveMode, effectiveLineIndex, lines],
  );

  // 失败时也给出原始两段，方便用户看清拆分点附近的内容。
  const rawParts: [string, string] = useMemo(() => {
    if (effectiveMode === 'offset') {
      return [
        draftText.slice(0, Math.max(0, cursorOffset)).trim(),
        draftText.slice(Math.max(0, cursorOffset)).trim(),
      ];
    }
    return [
      lines.slice(0, effectiveLineIndex + 1).join('\n').trim(),
      lines.slice(effectiveLineIndex + 1).join('\n').trim(),
    ];
  }, [draftText, cursorOffset, effectiveMode, effectiveLineIndex, lines]);

  const parts = preview.ok ? preview.parts : rawParts;
  const canConfirm = preview.ok;

  const confirm = () => {
    if (!preview.ok) return;
    onConfirmSplit({
      parts: preview.parts,
      mode: effectiveMode === 'offset' ? 'manual-offset' : 'manual-line',
      autoClosedItalic: preview.autoClosedItalic,
    });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== 'Enter') return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, select, a, [role="checkbox"]')) return;
    event.preventDefault();
    event.stopPropagation();
    confirm();
  };

  return (
    <div
      role="group"
      aria-label="字幕拆分编辑面板"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className="min-w-0 rounded-lg border border-[var(--border)] bg-[var(--panel)] p-3 text-[var(--text)]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[0.75rem] font-medium text-[var(--text-dim)]">拆分方式</span>
        <div className="inline-flex min-w-0 rounded-lg border border-[var(--border)] bg-[var(--elevated)] p-0.5">
          <button
            type="button"
            aria-pressed={effectiveMode === 'offset'}
            onClick={() => setMode('offset')}
            className={`h-7 rounded-md px-3 text-[0.75rem] transition-colors ${
              effectiveMode === 'offset'
                ? 'bg-accent-dim text-accent-soft'
                : 'text-[var(--text-dim)] hover:text-[var(--text)]'
            }`}
          >
            光标处
          </button>
          <button
            type="button"
            aria-pressed={effectiveMode === 'line'}
            disabled={!canSplitLine}
            title={canSplitLine ? '按换行位置拆分为上下两条' : '当前文本只有一行，无法按换行拆分'}
            onClick={() => setMode('line')}
            className={`h-7 rounded-md px-3 text-[0.75rem] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              effectiveMode === 'line'
                ? 'bg-accent-dim text-accent-soft'
                : 'text-[var(--text-dim)] hover:text-[var(--text)]'
            }`}
          >
            换行处
          </button>
        </div>
        {effectiveMode === 'offset' ? (
          <span className="font-mono text-[0.7rem] text-[var(--text-faint)]">
            光标位置 {Math.max(0, Math.min(draftText.length, cursorOffset))}
          </span>
        ) : lineBreakCount >= 2 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {Array.from({ length: lineBreakCount }, (_, index) => (
              <button
                key={index}
                type="button"
                aria-pressed={effectiveLineIndex === index}
                onClick={() => setLineIndex(index)}
                className={`h-7 rounded-md border px-2 text-[0.7rem] transition-colors ${
                  effectiveLineIndex === index
                    ? 'border-accent bg-accent-dim text-accent-soft'
                    : 'border-[var(--border)] bg-[var(--elevated)] text-[var(--text-dim)] hover:text-[var(--text)]'
                }`}
              >
                第 {index + 1} 行后
              </button>
            ))}
          </div>
        ) : (
          <span className="text-[0.7rem] text-[var(--text-faint)]">在第 1 行后拆分</span>
        )}
      </div>

      <div className="mt-3 grid min-w-0 gap-2 sm:grid-cols-2">
        <PartCard label="A" text={parts[0] || '（空）'} dashed={false} />
        <PartCard label="B" text={parts[1] || '（空）'} dashed />
      </div>

      <div className="my-2 border-t border-[var(--border-soft)]" />

      <div className="min-w-0 font-mono text-[0.7rem] leading-relaxed text-[var(--text-faint)]">
        同时间轴 {start} → {end} · 后续编号自动 +1 重排
      </div>

      <div className="mt-2 min-h-[1.25rem] text-[0.75rem]">
        {!preview.ok ? (
          <span className="text-danger">{preview.reason}</span>
        ) : preview.autoClosedItalic ? (
          <span className="text-info">已自动补全斜体标签</span>
        ) : (
          <span className="text-[var(--text-faint)]">
            确认前可在上方检查 A / B 两段的实际文本。
          </span>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-[0.8125rem] text-[var(--text-dim)] hover:text-[var(--text)]"
        >
          取消
        </button>
        <button
          type="button"
          disabled={!canConfirm}
          onClick={confirm}
          className="h-8 rounded-lg bg-accent px-4 text-[0.8125rem] font-semibold text-accent-ink hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          确认拆分
        </button>
      </div>
    </div>
  );
}
