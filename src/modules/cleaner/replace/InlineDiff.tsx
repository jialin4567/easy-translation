'use client';

import type { ReplaceDiffSegment } from '../replaceEngine';

export interface DiffRange {
  start: number;
  end: number;
}

interface InlineDiffProps {
  column: 'before' | 'after';
  before: string;
  after?: string;
  /** 批量预览的字符级 diff；单条模式可用 hits/currentHit 代替。 */
  segments?: readonly ReplaceDiffSegment[];
  /** 「之前」列：所有命中位点。 */
  hits?: readonly DiffRange[];
  /** 「之前」列：当前聚焦的命中位点。 */
  currentHit?: DiffRange | null;
}

interface HitChunk {
  text: string;
  kind: 'plain' | 'hit' | 'current';
}

export function splitByHits(
  text: string,
  hits: readonly DiffRange[],
  currentHit?: DiffRange | null,
): HitChunk[] {
  const ranges = hits
    .map((range) => ({
      start: Math.max(0, Math.min(range.start, text.length)),
      end: Math.max(0, Math.min(range.end, text.length)),
    }))
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start);

  const chunks: HitChunk[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    if (range.start > cursor) chunks.push({ text: text.slice(cursor, range.start), kind: 'plain' });
    const isCurrent =
      Boolean(currentHit) && currentHit!.start === range.start && currentHit!.end === range.end;
    chunks.push({ text: text.slice(range.start, range.end), kind: isCurrent ? 'current' : 'hit' });
    cursor = range.end;
  }
  if (cursor < text.length) chunks.push({ text: text.slice(cursor), kind: 'plain' });
  return chunks.length > 0 ? chunks : [{ text, kind: 'plain' }];
}

function HitText({ chunks }: { chunks: HitChunk[] }) {
  return (
    <>
      {chunks.map((chunk, index) => {
        if (chunk.kind === 'current') {
          return (
            <mark
              key={index}
              aria-current="true"
              className="rounded-sm bg-accent-dim px-0.5 text-accent ring-2 ring-accent"
            >
              {chunk.text}
            </mark>
          );
        }
        if (chunk.kind === 'hit') {
          return (
            <mark
              key={index}
              className="rounded-sm bg-info-dim px-0 text-info-soft underline decoration-dotted"
            >
              {chunk.text}
            </mark>
          );
        }
        return <span key={index}>{chunk.text}</span>;
      })}
    </>
  );
}

function DiffText({
  segments,
}: {
  segments: readonly ReplaceDiffSegment[];
}) {
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.type === 'equal') return <span key={index}>{segment.text}</span>;
        if (segment.type === 'removed') {
          return (
            <del
              key={index}
              aria-label={`删除：${segment.text}`}
              title={`删除：${segment.text}`}
              className="rounded-sm bg-danger/20 text-danger-soft line-through decoration-2"
            >
              {segment.text}
            </del>
          );
        }
        return (
          <ins
            key={index}
            aria-label={`新增：${segment.text}`}
            title={`新增：${segment.text}`}
            className="rounded-sm bg-ok/25 text-ok-soft underline decoration-2 underline-offset-2"
          >
            {segment.text}
          </ins>
        );
      })}
    </>
  );
}

/** 色盲友好的行内 Diff：删除用删除线，新增用下划线，不只依赖颜色。 */
export function InlineDiff({
  column,
  before,
  after,
  segments,
  hits,
  currentHit,
}: InlineDiffProps) {
  if (column === 'before') {
    if (hits && hits.length > 0) {
      return <HitText chunks={splitByHits(before, hits, currentHit)} />;
    }
    if (segments && segments.length > 0) {
      const visible = segments.filter((segment) => segment.type !== 'added');
      return <DiffText segments={visible} />;
    }
    return <span>{before}</span>;
  }

  if (segments && segments.length > 0) {
    const visible = segments.filter((segment) => segment.type !== 'removed');
    return <DiffText segments={visible} />;
  }
  return <span>{after ?? ''}</span>;
}
