'use client';

import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import type { SubtitleCue } from '../cleanEngine';
import {
  buildReplaceEdits,
  collectReplaceMatches,
  compileRule,
  findNextMatch,
  normalizeCueLines,
  previewReplace,
  replaceSingleMatch,
  type ReplaceMatch,
  type ReplaceRule,
} from '../replaceEngine';
import { ReplaceDiffPreview } from './ReplaceDiffPreview';
import type { DiffRange } from './InlineDiff';

interface ReplaceSingleTabProps {
  cues: readonly SubtitleCue[];
  onApply: (edits: Record<string, string>) => void;
}

interface SelectionState {
  key: string;
  deselected: Set<string>;
}

const EMPTY_DESELECTED: ReadonlySet<string> = new Set<string>();

/**
 * 把「原始替换文本 + 原始光标」映射到手动覆盖层使用的规范化文本坐标，
 * 保证逐行 trim / 去空行后推算的下一处偏移与实际落盘文本一致。
 */
function normalizeAfterWithCaret(
  rawAfter: string,
  rawCaret: number,
): { text: string; caret: number } {
  const rawLines = rawAfter.split(/\r?\n/);
  const lines = normalizeCueLines(rawLines);
  const text = lines.join('\n');
  if (lines.length === 0) return { text, caret: 0 };

  const cappedCaret = Math.max(0, Math.min(rawCaret, rawAfter.length));
  const prefix = rawAfter.slice(0, cappedCaret);
  const rawLineIndex = Math.min(prefix.split('\n').length - 1, rawLines.length - 1);
  const rawColumn = cappedCaret - (prefix.lastIndexOf('\n') + 1);
  const rawLine = rawLines[rawLineIndex] ?? '';
  const leading = rawLine.length - rawLine.trimStart().length;

  let normalizedLineIndex = 0;
  for (let i = 0; i < rawLineIndex; i++) {
    if (rawLines[i].trim()) normalizedLineIndex++;
  }

  if (!rawLine.trim()) {
    // 光标落在被丢弃的空白行：退到下一有效行行首（没有则到文本末尾）。
    if (normalizedLineIndex >= lines.length) return { text, caret: text.length };
    const before = lines
      .slice(0, normalizedLineIndex)
      .reduce((sum, line) => sum + line.length + 1, 0);
    return { text, caret: before };
  }

  const line = lines[normalizedLineIndex] ?? '';
  const column = Math.max(0, Math.min(line.length, rawColumn - leading));
  const before = lines
    .slice(0, normalizedLineIndex)
    .reduce((sum, item) => sum + item.length + 1, 0);
  return { text, caret: before + column };
}


export function ReplaceSingleTab({ cues, onApply }: ReplaceSingleTabProps) {
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [focus, setFocus] = useState<{ cueId: string; start: number } | null>(null);
  const [wrapNotice, setWrapNotice] = useState('');
  const [selection, setSelection] = useState<SelectionState>({ key: '', deselected: new Set() });

  const deferredFind = useDeferredValue(find);
  const deferredReplace = useDeferredValue(replace);

  const rule: ReplaceRule = useMemo(
    () => ({
      id: '__single__',
      enabled: true,
      find,
      replace,
      mode: useRegex ? 'regex' : 'plain',
      note: '',
      caseSensitive,
      wholeWord,
    }),
    [find, replace, useRegex, caseSensitive, wholeWord],
  );

  const deferredRule: ReplaceRule = useMemo(
    () => ({
      ...rule,
      find: deferredFind,
      replace: deferredReplace,
    }),
    [rule, deferredFind, deferredReplace],
  );

  const compiled = useMemo(() => compileRule(rule), [rule]);
  const deferredCompiled = useMemo(() => compileRule(deferredRule), [deferredRule]);
  const computing = deferredFind !== find || deferredReplace !== replace;

  const matches = useMemo(
    () => (deferredCompiled.re ? collectReplaceMatches(cues, [deferredRule]) : []),
    [cues, deferredRule, deferredCompiled.re],
  );

  const preview = useMemo(
    () => (deferredCompiled.re ? previewReplace(cues, [deferredRule]) : []),
    [cues, deferredRule, deferredCompiled.re],
  );

  const currentMatch = useMemo(() => {
    const exact =
      focus &&
      matches.find((match) => match.cueId === focus.cueId && match.start === focus.start);
    return exact ?? matches[0] ?? null;
  }, [matches, focus]);

  const currentIndex = currentMatch ? matches.indexOf(currentMatch) : -1;

  const hitRanges = useMemo(() => {
    const map = new Map<string, DiffRange[]>();
    for (const match of matches) {
      const list = map.get(match.cueId) ?? [];
      list.push({ start: match.start, end: match.end });
      map.set(match.cueId, list);
    }
    return map;
  }, [matches]);

  const previewKey = preview.map((item) => item.cueId).join('|');
  const deselected =
    selection.key === previewKey ? selection.deselected : EMPTY_DESELECTED;
  const selected = useMemo(
    () =>
      new Set(
        preview.filter((item) => !deselected.has(item.cueId)).map((item) => item.cueId),
      ),
    [preview, deselected],
  );

  const focusMatch = (match: ReplaceMatch | null, notice = '') => {
    setFocus(match ? { cueId: match.cueId, start: match.start } : null);
    setWrapNotice(notice);
  };

  const goNext = () => {
    if (matches.length === 0) return;
    const next = findNextMatch(
      matches,
      currentMatch ? { cueId: currentMatch.cueId, start: currentMatch.start } : null,
    );
    const wrapped = Boolean(
      next && currentMatch && currentIndex === matches.length - 1 && next === matches[0],
    );
    focusMatch(next, wrapped ? '已回到第一处' : '');
  };

  const goPrevious = () => {
    if (matches.length === 0) return;
    const index = currentIndex <= 0 ? matches.length - 1 : currentIndex - 1;
    const wrapped = currentIndex <= 0 && matches.length > 1;
    focusMatch(matches[index], wrapped ? '已回到最后一处' : '');
  };

  const toggleSelected = (cueId: string) =>
    setSelection((prev) => {
      const next = new Set(prev.key === previewKey ? prev.deselected : []);
      if (next.has(cueId)) next.delete(cueId);
      else next.add(cueId);
      return { key: previewKey, deselected: next };
    });

  const selectAll = () => setSelection({ key: previewKey, deselected: new Set() });
  const selectNone = () =>
    setSelection({
      key: previewKey,
      deselected: new Set(preview.map((item) => item.cueId)),
    });
  const invert = () =>
    setSelection({
      key: previewKey,
      deselected: new Set(
        preview.filter((item) => selected.has(item.cueId)).map((item) => item.cueId),
      ),
    });

  const findApplicableAfter = (fromIndex: number): ReplaceMatch | null => {
    if (matches.length === 0) return null;
    const start = fromIndex >= 0 ? fromIndex : matches.length - 1;
    for (let offset = 1; offset < matches.length; offset++) {
      const candidate = matches[(start + offset) % matches.length];
      const trial = replaceSingleMatch(cues, deferredRule, {
        cueId: candidate.cueId,
        start: candidate.start,
      });
      if (trial && trial.after.trim()) return candidate;
    }
    return null;
  };

  const applyCurrent = () => {
    if (computing || !currentMatch || !deferredCompiled.re) return;
    const result = replaceSingleMatch(cues, deferredRule, {
      cueId: currentMatch.cueId,
      start: currentMatch.start,
    });
    if (!result) return;

    // 空结果无法写入覆盖层；跳过该处继续向后找，全部为空时明确停止。
    if (!result.after.trim()) {
      const nextApplicable = findApplicableAfter(matches.indexOf(currentMatch));
      if (nextApplicable) {
        focusMatch(nextApplicable, '该处替换为空，已跳到下一处');
      } else {
        setWrapNotice('所有剩余命中的替换结果均为空，已停止');
      }
      return;
    }

    onApply({ [result.cueId]: result.after });

    const applied = normalizeAfterWithCaret(result.after, result.caret);
    const updatedCues = cues.map((cue) =>
      cue.cueId === result.cueId
        ? { ...cue, lines: applied.text.split('\n') }
        : cue,
    );
    const nextMatches = collectReplaceMatches(updatedCues, [deferredRule]);
    const cueIndex = result.match.cueIndex;

    let next: ReplaceMatch | null =
      nextMatches.find(
        (match) => match.cueIndex === cueIndex && match.start >= applied.caret,
      ) ?? null;
    let wrapped = false;
    if (!next) next = nextMatches.find((match) => match.cueIndex > cueIndex) ?? null;
    if (!next) {
      next = nextMatches[0] ?? null;
      wrapped = Boolean(next);
    }

    // 仅在文本未变化或命中数没有减少时跳过同位点；删除类替换会让后续命中
    // 左移到同一起点（如 abab 删除 ab），此时必须保留，避免漏掉相邻命中。
    if (
      next &&
      next.cueId === result.cueId &&
      next.start === currentMatch.start &&
      (result.after === result.before || nextMatches.length >= matches.length)
    ) {
      const index = nextMatches.indexOf(next);
      const advanced = nextMatches[(index + 1) % nextMatches.length] ?? null;
      wrapped = index === nextMatches.length - 1;
      next = advanced === next ? null : advanced;
    }

    if (next) focusMatch(next, wrapped ? '已回到第一处' : '');
    else setFocus({ cueId: result.cueId, start: applied.caret });
  };

  const selectedHitCount = preview
    .filter((item) => selected.has(item.cueId))
    .reduce((sum, item) => sum + item.hitCount, 0);

  const applyAllSelected = () => {
    if (computing) return;
    const edits = buildReplaceEdits(preview, selected);
    if (Object.keys(edits).length === 0) return;
    onApply(edits);
    setSelection({ key: '', deselected: new Set() });
  };

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== 'F3') return;
      event.preventDefault();
      if (event.shiftKey) goPrevious();
      else goNext();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });

  const statusText = compiled.error
    ? '正则表达式无效'
    : !find
      ? '输入查找内容'
      : matches.length === 0
        ? '0 处'
        : `${currentIndex + 1} / ${matches.length} 处 · 影响 ${preview.length} 条`;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-4">
      <div className="grid shrink-0 gap-2 sm:grid-cols-2">
        <label className="block min-w-0">
          <span className="mb-1 block text-[0.75rem] text-fg-dim">查找</span>
          <input
            data-autofocus
            type="text"
            value={find}
            onChange={(event) => {
              setFind(event.target.value);
              setWrapNotice('');
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              if (event.shiftKey) goPrevious();
              else goNext();
            }}
            placeholder="要查找的文本或正则表达式"
            aria-invalid={compiled.error ? 'true' : undefined}
            className={[
              'h-8 w-full rounded-lg border bg-elevated px-3 font-mono text-[0.8125rem] text-fg',
              compiled.error ? 'border-danger' : 'border-line focus:border-accent',
            ].join(' ')}
          />
        </label>
        <label className="block min-w-0">
          <span className="mb-1 block text-[0.75rem] text-fg-dim">替换为</span>
          <input
            type="text"
            value={replace}
            onChange={(event) => setReplace(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              applyCurrent();
            }}
            placeholder="留空表示删除匹配内容"
            className="h-8 w-full rounded-lg border border-line bg-elevated px-3 font-mono text-[0.8125rem] text-fg focus:border-accent"
          />
        </label>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <button
          type="button"
          aria-pressed={caseSensitive}
          onClick={() => {
            setCaseSensitive((value) => !value);
            setWrapNotice('');
          }}
          className={[
            'h-7 rounded-full border px-3 text-[0.75rem] transition-colors',
            caseSensitive
              ? 'border-accent bg-accent-dim text-accent'
              : 'border-line bg-elevated text-fg-dim hover:text-fg',
          ].join(' ')}
        >
          区分大小写
        </button>
        <button
          type="button"
          aria-pressed={wholeWord}
          onClick={() => {
            setWholeWord((value) => !value);
            setWrapNotice('');
          }}
          title="按词边界匹配：英文不命中单词内部，CJK 不命中更长词组内部；以标点开头或结尾的查找词不受影响"
          className={[
            'h-7 rounded-full border px-3 text-[0.75rem] transition-colors',
            wholeWord
              ? 'border-accent bg-accent-dim text-accent'
              : 'border-line bg-elevated text-fg-dim hover:text-fg',
          ].join(' ')}
        >
          全词匹配
        </button>
        <button
          type="button"
          aria-pressed={useRegex}
          onClick={() => {
            setUseRegex((value) => !value);
            setWrapNotice('');
          }}
          className={[
            'h-7 rounded-full border px-3 text-[0.75rem] transition-colors',
            useRegex
              ? 'border-accent bg-accent-dim text-accent'
              : 'border-line bg-elevated text-fg-dim hover:text-fg',
          ].join(' ')}
        >
          正则表达式
        </button>
        <span
          role="status"
          aria-live="polite"
          className={[
            'ml-auto rounded-md border px-2 py-1 font-mono text-[0.72rem]',
            compiled.error
              ? 'border-danger/50 bg-danger/12 text-danger-soft'
              : 'border-line bg-elevated text-fg-dim',
          ].join(' ')}
        >
          {statusText}
          {wrapNotice && <span className="ml-2 text-accent">{wrapNotice}</span>}
        </span>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={goPrevious}
          disabled={matches.length === 0}
          className="h-7 rounded-md border border-line bg-elevated px-2.5 text-[0.75rem] text-fg-dim transition-colors hover:text-fg disabled:opacity-40"
        >
          上一处
        </button>
        <button
          type="button"
          onClick={goNext}
          disabled={matches.length === 0}
          className="h-7 rounded-md border border-line bg-elevated px-2.5 text-[0.75rem] text-fg-dim transition-colors hover:text-fg disabled:opacity-40"
        >
          查找下一处
        </button>
        <button
          type="button"
          onClick={applyCurrent}
          disabled={computing || !currentMatch}
          className="h-7 rounded-md border border-accent/45 bg-accent-dim/50 px-2.5 text-[0.75rem] font-medium text-accent transition-colors hover:bg-accent-dim/80 disabled:opacity-40"
        >
          替换并查找下一个
        </button>
        <button
          type="button"
          onClick={applyAllSelected}
          disabled={computing || selectedHitCount === 0}
          className="h-7 rounded-md border border-line bg-elevated px-2.5 text-[0.75rem] text-fg-dim transition-colors hover:text-fg disabled:opacity-40"
        >
          全部替换（已选 {selected.size} 条 / {selectedHitCount} 处）
        </button>
        <span className="ml-auto hidden text-[0.7rem] text-fg-faint sm:inline">
          Enter 下一处 · Shift+Enter 上一处 · F3 / Shift+F3
        </span>
      </div>

      {compiled.error && (
        <div className="shrink-0 rounded-md border border-danger/45 bg-danger/12 px-3 py-1.5 text-[0.75rem] text-danger-soft">
          正则表达式无效：{compiled.error}
        </div>
      )}

      <ReplaceDiffPreview
        items={preview}
        selected={selected}
        onToggle={toggleSelected}
        onSelectAll={selectAll}
        onSelectNone={selectNone}
        onInvert={invert}
        emptyHint={
          find
            ? '当前查找内容没有命中任何字幕'
            : '输入查找内容后，这里会实时预览将被修改的字幕'
        }
        computing={computing}
        hitRanges={hitRanges}
        focusedCueId={currentMatch?.cueId ?? null}
        focusedHit={
          currentMatch ? { start: currentMatch.start, end: currentMatch.end } : null
        }
      />
    </div>
  );
}
