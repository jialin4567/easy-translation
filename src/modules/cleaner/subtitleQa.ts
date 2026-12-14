import { SubtitleCue } from './cleanEngine';

/**
 * 字幕质量检查（QA）纯逻辑：
 * - 8 个维度：行数过多 / 阅读速度 / 过短 / 过长 / 行过长 / 重叠 / 间隔过短；
 * - 时间戳非法的字幕直接跳过时间类检查，绝不抛异常；
 * - 同一条字幕可同时命中多种错误，按 cueId 去重统计涉及条数。
 */

export interface QaThresholds {
  maxLines: number;
  maxCps: number;
  minDurationMs: number;
  maxDurationMs: number;
  maxLineChars: number;
  minGapMs: number;
}

export const DEFAULT_QA_THRESHOLDS: QaThresholds = {
  maxLines: 2,
  maxCps: 25,
  minDurationMs: 1000,
  maxDurationMs: 7000,
  maxLineChars: 42,
  minGapMs: 24,
};

export type QaErrorKind =
  | 'tooManyLines'
  | 'readingSpeed'
  | 'tooShort'
  | 'tooLong'
  | 'lineTooLong'
  | 'overlap'
  | 'gapTooShort';

export type QaFilterKind = 'all' | QaErrorKind;

export interface QaError {
  /** 稳定复合键（cueId + 类型），便于虚拟列表与选中态在重算后保持。 */
  id: string;
  cueId: string;
  index: number;
  kind: QaErrorKind;
  show: string;
  hide: string;
  detail: string;
  text: string;
}

export interface QaKindMeta {
  key: QaFilterKind;
  label: string;
  color: string;
}

export const QA_KIND_META: readonly QaKindMeta[] = [
  { key: 'all', label: '全部', color: 'var(--text-dim)' },
  { key: 'tooManyLines', label: '行数过多', color: 'var(--danger)' },
  { key: 'readingSpeed', label: '阅读速度', color: 'var(--accent)' },
  { key: 'tooShort', label: '过短', color: 'var(--info)' },
  { key: 'tooLong', label: '过长', color: 'var(--accent-soft)' },
  { key: 'lineTooLong', label: '行过长', color: 'var(--danger-soft)' },
  { key: 'overlap', label: '重叠', color: 'var(--danger-strong)' },
  { key: 'gapTooShort', label: '间隔过短', color: 'var(--ok)' },
] as const;

const KIND_LABELS: Record<QaFilterKind, string> = {
  all: '全部',
  tooManyLines: '行数过多',
  readingSpeed: '阅读速度',
  tooShort: '过短',
  tooLong: '过长',
  lineTooLong: '行过长',
  overlap: '重叠',
  gapTooShort: '间隔过短',
};

export function getQaKindLabel(kind: QaFilterKind): string {
  return KIND_LABELS[kind];
}

const TIMESTAMP_RANGE_PATTERN =
  /^(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{1,3})\s*-->\s*(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{1,3})$/;

function toMs(hours: string, minutes: string, seconds: string, millis: string): number {
  const ms = Number.parseInt(millis.padEnd(3, '0').slice(0, 3), 10);
  return (
    Number.parseInt(hours, 10) * 3_600_000 +
    Number.parseInt(minutes, 10) * 60_000 +
    Number.parseInt(seconds, 10) * 1000 +
    ms
  );
}

/** 解析 `HH:MM:SS,mmm --> HH:MM:SS,mmm`；格式非法返回 null。 */
export function parseSrtTimestamp(timestamp: string): { startMs: number; endMs: number } | null {
  const match = TIMESTAMP_RANGE_PATTERN.exec(timestamp.trim());
  if (!match) return null;
  return {
    startMs: toMs(match[1], match[2], match[3], match[4]),
    endMs: toMs(match[5], match[6], match[7], match[8]),
  };
}

export function splitTimestampParts(timestamp: string): { show: string; hide: string } {
  const parts = timestamp.split('-->');
  if (parts.length !== 2) return { show: timestamp.trim(), hide: '' };
  return { show: parts[0].trim(), hide: parts[1].trim() };
}

/** 去掉 HTML / ASS 覆盖标签与全部空白后的字符数（换行不计）。 */
export function countQaCharacters(text: string): number {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\s+/g, '').length;
}

function formatSeconds(ms: number): string {
  return (ms / 1000).toFixed(1);
}

interface TimelineEntry {
  cueId: string;
  startMs: number;
  endMs: number;
  /** 字幕分离产生的子条目共享同一非空 splitGroupId（等于父 cueId）。 */
  splitGroupId?: string;
}

interface TimelineIssue {
  kind: 'overlap' | 'gapTooShort';
  detail: string;
}

/**
 * 按时间轴（而非数组顺序）检测相邻条目的重叠/间隔：
 * - 1C 歌词后置会把歌词块移到数组末尾，若仍按数组相邻判断会误报巨额重叠；
 * - 遇到非法/倒置时间段时切断当前分组，下一段从 prevEndMs = null 重新开始；
 * - 组内按 startMs 稳定排序（同起点保持原有相对顺序）。
 */
function computeTimelineIssues(
  cues: readonly SubtitleCue[],
  minGapMs: number,
): Map<string, TimelineIssue> {
  const segments: TimelineEntry[][] = [];
  let current: TimelineEntry[] = [];

  for (const cue of cues) {
    const parsed = parseSrtTimestamp(cue.timestamp);
    if (!parsed || parsed.endMs <= parsed.startMs) {
      // 非法条目视为时间轴断点：重置 prevEndMs，避免跨过损坏条误报
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    current.push({
      cueId: cue.cueId,
      startMs: parsed.startMs,
      endMs: parsed.endMs,
      splitGroupId: cue.splitGroupId,
    });
  }
  if (current.length > 0) segments.push(current);

  const issues = new Map<string, TimelineIssue>();
  for (const segment of segments) {
    const sorted = [...segment].sort((a, b) => a.startMs - b.startMs);
    let prev: TimelineEntry | null = null;
    for (const entry of sorted) {
      if (prev !== null) {
        // 同一条父字幕拆分出的同轴兄弟条目之间的“重叠”是预期行为，豁免报警。
        const sameSplitGroup =
          !!prev.splitGroupId && !!entry.splitGroupId && prev.splitGroupId === entry.splitGroupId;
        if (!sameSplitGroup) {
          const gapMs = entry.startMs - prev.endMs;
          if (gapMs < 0) {
            issues.set(entry.cueId, {
              kind: 'overlap',
              detail: `与上一条重叠 ${Math.abs(gapMs)}ms`,
            });
          } else if (gapMs < minGapMs) {
            issues.set(entry.cueId, {
              kind: 'gapTooShort',
              detail: `与上一条间隔 ${gapMs}ms < ${minGapMs}ms`,
            });
          }
        }
      }
      prev = entry;
    }
  }

  return issues;
}

export function computeQaErrors(
  cues: readonly SubtitleCue[],
  thresholds: QaThresholds = DEFAULT_QA_THRESHOLDS,
): QaError[] {
  const errors: QaError[] = [];
  const timelineIssues = computeTimelineIssues(cues, thresholds.minGapMs);

  for (const cue of cues) {
    const text = cue.lines.join('\n');
    const { show, hide } = splitTimestampParts(cue.timestamp);
    const lineTexts = cue.lines.map((line) => line.trim()).filter(Boolean);
    const charCount = countQaCharacters(text);
    const push = (kind: QaErrorKind, detail: string) => {
      errors.push({
        id: `${cue.cueId}:${kind}`,
        cueId: cue.cueId,
        index: cue.index,
        kind,
        show,
        hide,
        detail,
        text,
      });
    };

    if (lineTexts.length > thresholds.maxLines) {
      push('tooManyLines', `行数 ${lineTexts.length} > ${thresholds.maxLines}`);
    }

    const longestLine = cue.lines.reduce((max, line) => {
      return Math.max(max, countQaCharacters(line));
    }, 0);
    if (longestLine > thresholds.maxLineChars) {
      push('lineTooLong', `行宽 ${longestLine} > ${thresholds.maxLineChars}`);
    }

    const parsed = parseSrtTimestamp(cue.timestamp);
    if (!parsed || parsed.endMs <= parsed.startMs) {
      // 时间戳非法或结束不晚于开始时，跳过全部时间类检查，但仍保留行数/行宽类结果。
      continue;
    }

    const durationMs = parsed.endMs - parsed.startMs;
    if (durationMs < thresholds.minDurationMs) {
      push(
        'tooShort',
        `时长 ${formatSeconds(durationMs)} 秒 < ${formatSeconds(thresholds.minDurationMs)} 秒`,
      );
    }
    if (durationMs > thresholds.maxDurationMs) {
      push(
        'tooLong',
        `时长 ${formatSeconds(durationMs)} 秒 > ${formatSeconds(thresholds.maxDurationMs)} 秒`,
      );
    }

    const cps = charCount / (durationMs / 1000);
    if (cps > thresholds.maxCps) {
      push('readingSpeed', `${cps.toFixed(1)} 字符/秒（上限 ${thresholds.maxCps}）`);
    }

    const timelineIssue = timelineIssues.get(cue.cueId);
    if (timelineIssue) {
      push(timelineIssue.kind, timelineIssue.detail);
    }
  }

  return errors;
}

export function countQaErrorsByKind(
  errors: readonly QaError[],
): Record<QaFilterKind, number> {
  const counts: Record<QaFilterKind, number> = {
    all: errors.length,
    tooManyLines: 0,
    readingSpeed: 0,
    tooShort: 0,
    tooLong: 0,
    lineTooLong: 0,
    overlap: 0,
    gapTooShort: 0,
  };
  for (const error of errors) {
    counts[error.kind]++;
  }
  return counts;
}

export function countInvolvedCues(errors: readonly QaError[]): number {
  return new Set(errors.map((error) => error.cueId)).size;
}

/** 非法 / 空值回退默认值并夹取到合法范围，保证永不产生 NaN。 */
export function normalizeQaThresholds(raw: unknown): QaThresholds {
  const source =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const pick = (key: keyof QaThresholds, min: number): number => {
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return DEFAULT_QA_THRESHOLDS[key];
    }
    return Math.max(min, Math.round(value));
  };

  return {
    maxLines: pick('maxLines', 1),
    maxCps: pick('maxCps', 1),
    minDurationMs: pick('minDurationMs', 0),
    maxDurationMs: pick('maxDurationMs', 1),
    maxLineChars: pick('maxLineChars', 1),
    minGapMs: pick('minGapMs', 0),
  };
}

export function escapeCsvCell(value: string): string {
  // 公式注入防护：以 = + - @ 开头的单元格（含前导空白）前置单引号，
  // 避免 Excel / LibreOffice 把普通对话 `- Hello` 或恶意 `=CMD|...` 当公式执行。
  const guarded = /^[\t\r ]*[=+\-@]/.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}

/** 导出 CSV（含 UTF-8 BOM，Excel 直接打开中文不乱码）。 */
export function buildQaErrorCsv(errors: readonly QaError[]): string {
  const header = ['序号', '错误类型', '显示时间', '隐藏时间', '详情', '文本'];
  const rows = [header.map(escapeCsvCell).join(',')];
  for (const error of errors) {
    rows.push(
      [
        String(error.index),
        getQaKindLabel(error.kind),
        error.show,
        error.hide,
        error.detail,
        error.text,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

export function buildQaErrorTxt(
  errors: readonly QaError[],
  fileName?: string,
): string {
  const lines: string[] = [];
  if (fileName) lines.push(`文件：${fileName}`);
  lines.push(`共 ${errors.length} 个错误`, '');

  for (const error of errors) {
    lines.push(
      `#${error.index} [${getQaKindLabel(error.kind)}] ${error.show} --> ${error.hide}`,
      `  详情：${error.detail}`,
      `  文本：${error.text.replace(/\r?\n/g, ' / ')}`,
      '',
    );
  }

  return `${lines.join('\n').trimEnd()}\n`;
}
