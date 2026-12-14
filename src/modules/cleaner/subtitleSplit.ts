import { SubtitleCue } from './cleanEngine';
import { splitTimestampParts } from './subtitleQa';

/**
 * 字幕分离纯逻辑：
 * - 单条切分（字符光标 / 行尾）；
 * - 批量检测（斜体混排 / 多人对话）；
 * - 批量预览、编号顺延投影；
 * - 拆分层合成（同时间轴子条目 + 失效检测）。
 *
 * 本模块不依赖任何 React / DOM，可直接被 UI 与单测复用。
 */

export type SplitPresetId = 'italic-mixed' | 'dialogue';

export interface SplitPreset {
  id: SplitPresetId;
  label: string;
  description: string;
  example: string;
}

export const SPLIT_PRESETS: readonly SplitPreset[] = [
  {
    id: 'italic-mixed',
    label: '斜体与正文分离',
    description: '把同一条字幕里混排的斜体对白与正文拆成独立字幕。',
    example: '<i>- So if I am calling the right number</i> Please please please',
  },
  {
    id: 'dialogue',
    label: '多人对话分离',
    description: '按 - / – / — 说话人前缀拆成多条字幕，可保留或移除破折号。',
    example: '- Hello\n- 你好',
  },
] as const;

export type SubtitleSplitMode =
  | 'manual-offset'
  | 'manual-line'
  | 'batch-italic'
  | 'batch-dialogue';

export interface SubtitleSplitSpec {
  /** 父条目 cueId。 */
  cueId: string;
  /** 拆分后的文本片段（父条目被替换为这些子条目，同一时间轴）。 */
  parts: string[];
  /** 拆分时父条目的原始文本行，用于检测父文本是否已变化。 */
  baseLines: string[];
  mode: SubtitleSplitMode;
  /** 切分点落在斜体内，自动补全了 </i> / <i>。 */
  autoClosedItalic?: boolean;
}

/** 按父 cueId 索引的拆分方案。 */
export type FileSplitsMap = Record<string, SubtitleSplitSpec>;

export type SplitCueTextResult =
  | { ok: true; parts: [string, string]; autoClosedItalic: boolean }
  | { ok: false; reason: string };

export interface SplitDetection {
  parts: string[];
  autoClosedItalic: boolean;
}

const EMPTY_SIDE_REASON = '拆分点两侧都需要有文字';
const BROKEN_TAG_REASON = '拆分点不能落在标签内部';

const ITALIC_OPEN_PATTERN = /<i(?:\s[^>]*)?>/gi;
const ITALIC_CLOSE_PATTERN = /<\/i\s*>/gi;
const EMPTY_ITALIC_PATTERN = /<i(?:\s[^>]*)?>\s*<\/i\s*>/gi;
const ITALIC_OPEN_AT_START = /^\s*<i(?:\s[^>]*)?>/i;
const ITALIC_CLOSE_AT_START = /^\s*<\/i\s*>/i;
const INLINE_TAG_PATTERN = /<[^>]*>/g;
const DANGLING_TAG_TAIL_PATTERN = /<\/?[a-zA-Z][^>]*$/;

const LYRIC_SYMBOL_PATTERN = /[♪♫♬♩♭♮♯]/;
/** 片段去标签后是否至少包含 1 个字母或数字（纯标点 / 破折号不算有效内容）。 */
const SEGMENT_WORD_PATTERN = /[\p{L}\p{N}]/u;

function countOpenItalic(text: string): number {
  return (text.match(ITALIC_OPEN_PATTERN) ?? []).length;
}

function countCloseItalic(text: string): number {
  return (text.match(ITALIC_CLOSE_PATTERN) ?? []).length;
}

/** 去掉 HTML / ASS 标签与空白后是否仍有可见文字（纯标签视为空）。 */
function hasVisibleText(text: string): boolean {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/\{[^}]*\}/g, '')
    .trim().length > 0;
}

/** 片段去标签后是否包含字母或数字，避免把孤立标点 / 破折号拆成字幕。 */
function hasWordChar(text: string): boolean {
  return SEGMENT_WORD_PATTERN.test(
    text.replace(/<[^>]*>/g, '').replace(/\{[^}]*\}/g, ''),
  );
}

/** 移除 `<i></i>` 这类无内容的斜体标签对，避免自动补标签留下空样式。 */
function dropEmptyItalicTags(text: string): string {
  return text.replace(EMPTY_ITALIC_PATTERN, '');
}

/**
 * 切分点落在 `<...>` 标签内部时吸附到最近的标签外边界，保证不劈断标签。
 */
function snapOffsetOutsideTags(text: string, cut: number): number {
  INLINE_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TAG_PATTERN.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (cut > start && cut < end) {
      return cut - start < end - cut ? start : end;
    }
    if (start >= cut) break;
  }
  return cut;
}

/**
 * 在 A / B 两侧之间补全跨界的 <i>...</i>：
 * - A 段有未闭合的 <i> 时补 </i>；
 * - B 段对应补 <i>，若 B 以 </i> 开头（闭合标签本就属于 A）则吞掉它、不再补开标签；
 * - B 段自身仍有未闭合 <i> 时补 </i>；
 * - 避免重复或空标签。
 */
function balanceItalicSides(
  prefixRaw: string,
  suffixRaw: string,
): { prefix: string; suffix: string; autoClosedItalic: boolean } {
  let prefix = prefixRaw;
  let suffix = suffixRaw;
  let autoClosedItalic = false;

  if (countOpenItalic(prefix) > countCloseItalic(prefix)) {
    prefix = `${prefix}</i>`;
    autoClosedItalic = true;

    const leadingClose = suffix.match(ITALIC_CLOSE_AT_START);
    if (leadingClose) {
      // 这个闭合标签属于 A 段，B 段剩余内容不再是斜体。
      suffix = suffix.slice(leadingClose[0].length);
    } else if (!ITALIC_OPEN_AT_START.test(suffix)) {
      suffix = `<i>${suffix}`;
    }
  }

  if (countOpenItalic(suffix) > countCloseItalic(suffix)) {
    suffix = `${suffix}</i>`;
    autoClosedItalic = true;
  }

  return {
    prefix: dropEmptyItalicTags(prefix),
    suffix: dropEmptyItalicTags(suffix),
    autoClosedItalic,
  };
}

function trimBlankEdgeLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start++;
  while (end > start && !lines[end - 1].trim()) end--;
  return lines.slice(start, end);
}

/**
 * 按字符偏移把一条字幕切成 2 段。
 * 切分点落在斜体内部时自动补全 <i> / </i>；任一侧为空返回失败。
 */
export function splitCueTextAtOffset(text: string, offset: number): SplitCueTextResult {
  if (!Number.isFinite(offset)) {
    return { ok: false, reason: EMPTY_SIDE_REASON };
  }
  let cut = Math.max(0, Math.min(text.length, Math.trunc(offset)));
  cut = snapOffsetOutsideTags(text, cut);

  // 兜底：标签本身未闭合（如 `<i` 缺少 `>`）时拒绝切分，绝不产出破损标签。
  if (DANGLING_TAG_TAIL_PATTERN.test(text.slice(0, cut))) {
    return { ok: false, reason: BROKEN_TAG_REASON };
  }

  const prefixRaw = text.slice(0, cut).trim();
  const suffixRaw = text.slice(cut).trim();

  if (!hasVisibleText(prefixRaw) || !hasVisibleText(suffixRaw)) {
    return { ok: false, reason: EMPTY_SIDE_REASON };
  }

  const balanced = balanceItalicSides(prefixRaw, suffixRaw);
  const prefix = balanced.prefix.trim();
  const suffix = balanced.suffix.trim();
  if (!hasVisibleText(prefix) || !hasVisibleText(suffix)) {
    return { ok: false, reason: EMPTY_SIDE_REASON };
  }

  return {
    ok: true,
    parts: [prefix, suffix],
    autoClosedItalic: balanced.autoClosedItalic,
  };
}

/**
 * 在第 afterLineIndex 行之后切成上下 2 段（0 <= afterLineIndex < lines.length - 1）。
 */
export function splitCueTextAtLine(
  lines: readonly string[],
  afterLineIndex: number,
): SplitCueTextResult {
  if (
    !Number.isInteger(afterLineIndex) ||
    afterLineIndex < 0 ||
    afterLineIndex >= lines.length - 1
  ) {
    return { ok: false, reason: '拆分行位置无效' };
  }

  const top = trimBlankEdgeLines(lines.slice(0, afterLineIndex + 1).map((line) => line.trim()));
  const bottom = trimBlankEdgeLines(lines.slice(afterLineIndex + 1).map((line) => line.trim()));
  const prefixRaw = top.join('\n').trim();
  const suffixRaw = bottom.join('\n').trim();

  if (!hasVisibleText(prefixRaw) || !hasVisibleText(suffixRaw)) {
    return { ok: false, reason: EMPTY_SIDE_REASON };
  }

  const balanced = balanceItalicSides(prefixRaw, suffixRaw);
  const prefix = balanced.prefix.trim();
  const suffix = balanced.suffix.trim();
  if (!hasVisibleText(prefix) || !hasVisibleText(suffix)) {
    return { ok: false, reason: EMPTY_SIDE_REASON };
  }

  return {
    ok: true,
    parts: [prefix, suffix],
    autoClosedItalic: balanced.autoClosedItalic,
  };
}

interface InlineSegment {
  text: string;
  italic: boolean;
}

/**
 * 按斜体标签把文本切成“斜体 / 正文”段；空白片段并入相邻段后，
 * 再合并相邻同类型片段，保证多行连续斜体不会被拆碎。
 */
function parseInlineItalicSegments(text: string): InlineSegment[] {
  const raw: InlineSegment[] = [];
  const pattern = /<i(?:\s[^>]*)?>[\s\S]*?<\/i\s*>/gi;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    raw.push({ text: text.slice(lastIndex, match.index), italic: false });
    raw.push({ text: match[0], italic: true });
    lastIndex = match.index + match[0].length;
  }
  raw.push({ text: text.slice(lastIndex), italic: false });

  // 先过滤仅含空白的片段（空白的换行保留给前一段，供相邻同类型片段拼接），
  // 再合并相邻同类型片段，避免把连续斜体行拆成多段。
  const merged: InlineSegment[] = [];
  for (const segment of raw) {
    if (!segment.text.trim()) {
      const prev = merged[merged.length - 1];
      if (prev) prev.text += segment.text;
      continue;
    }
    const prev = merged[merged.length - 1];
    if (prev && prev.italic === segment.italic) {
      prev.text += segment.text;
    } else {
      merged.push({ text: segment.text, italic: segment.italic });
    }
  }

  return merged.filter((segment) => hasVisibleText(segment.text));
}

/**
 * 识别斜体与正文混排：单行内混排、多行中整行斜体与整行正文混排。
 * 全斜体或全正文返回 null，避免误判。
 */
export function detectItalicMixedSplit(lines: readonly string[]): SplitDetection | null {
  if (lines.length === 0) return null;

  const segments = parseInlineItalicSegments(lines.join('\n'));
  const hasItalic = segments.some((segment) => segment.italic && hasWordChar(segment.text));
  const hasPlain = segments.some((segment) => !segment.italic && hasWordChar(segment.text));
  if (!hasItalic || !hasPlain) return null;

  // 纯标点 / 破折号 / 引号片段不能单独成段，也不能被丢弃：
  // 位于首位时并入后一段开头，否则并入前一段末尾（保留原始空白与换行）。
  const folded: InlineSegment[] = [];
  let leadingPrefix = '';
  for (const segment of segments) {
    if (!hasWordChar(segment.text)) {
      if (folded.length === 0) leadingPrefix += segment.text;
      else folded[folded.length - 1].text += segment.text;
      continue;
    }
    folded.push({ text: leadingPrefix + segment.text, italic: segment.italic });
    leadingPrefix = '';
  }

  // 折叠后再合并相邻同类型片段（保留 \n 与原始空白），避免连续斜体行被标点拆碎。
  const merged: InlineSegment[] = [];
  for (const segment of folded) {
    const prev = merged[merged.length - 1];
    if (prev && prev.italic === segment.italic) prev.text += segment.text;
    else merged.push({ ...segment });
  }

  const parts = merged
    .map((segment) => segment.text.trim())
    .filter((text) => text && hasVisibleText(text));
  if (parts.length < 2) return null;

  return { parts, autoClosedItalic: false };
}

const SPEAKER_LINE_PATTERN = /^\s*(?:<i(?:\s[^>]*)?>\s*)?[-–—]\s*\S/;

function isSpeakerLine(line: string): boolean {
  return SPEAKER_LINE_PATTERN.test(line);
}

function stripSpeakerDash(line: string): string {
  return line.replace(/^(\s*(?:<i(?:\s[^>]*)?>\s*)?)[-–—]\s*/, '$1');
}

/** 逐段闭环：跨段未闭合的 <i> 自动补全，孤立闭合标签去除。 */
function balanceItalicParts(parts: readonly string[]): SplitDetection {
  const result: string[] = [];
  let carryOpen = false;
  let autoClosedItalic = false;

  for (const raw of parts) {
    let part = raw.trim();
    if (!part) continue;

    if (carryOpen) {
      const leadingClose = part.match(ITALIC_CLOSE_AT_START);
      if (leadingClose) {
        part = part.slice(leadingClose[0].length).trimStart();
        carryOpen = false;
      } else if (!ITALIC_OPEN_AT_START.test(part)) {
        part = `<i>${part}`;
        autoClosedItalic = true;
      }
    } else {
      const leadingClose = part.match(ITALIC_CLOSE_AT_START);
      if (leadingClose) {
        part = part.slice(leadingClose[0].length).trimStart();
        autoClosedItalic = true;
      }
    }

    if (countOpenItalic(part) > countCloseItalic(part)) {
      part = `${part}</i>`;
      carryOpen = true;
      autoClosedItalic = true;
    } else {
      carryOpen = false;
    }

    if (hasVisibleText(part)) result.push(part);
  }

  return { parts: result, autoClosedItalic };
}

/**
 * 识别多人对话：≥2 行且至少 2 个说话人行以 - / – / — 开头（允许行首 <i>）。
 * 非说话人行归属上一位说话人。
 */
export function detectDialogueSplit(
  lines: readonly string[],
  options: { stripDash?: boolean } = {},
): SplitDetection | null {
  if (lines.length < 2) return null;

  const stripDash = options.stripDash === true;
  const groups: string[][] = [];
  const leading: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const original = lines[i];
    const content = stripDash && isSpeakerLine(original) ? stripSpeakerDash(original) : original;
    if (isSpeakerLine(original)) {
      groups.push([content]);
    } else if (groups.length > 0) {
      groups[groups.length - 1].push(content);
    } else {
      leading.push(content);
    }
  }

  if (groups.length < 2) return null;
  if (leading.length > 0) groups[0].unshift(...leading);

  const balanced = balanceItalicParts(groups.map((group) => group.join('\n').trim()));
  if (balanced.parts.length < 2) return null;

  return balanced;
}

/** 是否为歌词类字幕（包含项目现有歌词符号 ♪ / ♫ / ♬ / ♩ / ♭ / ♮ / ♯）。 */
export function isLyricLikeCue(lines: readonly string[]): boolean {
  return lines.some((line) =>
    LYRIC_SYMBOL_PATTERN.test(line.replace(/<[^>]*>/g, '').replace(/\{[^}]*\}/g, '')),
  );
}

export interface BatchSplitPreviewOptions {
  /** 按优先级排列的预设，先命中的生效。 */
  presets: readonly SplitPresetId[];
  stripDialogueDash?: boolean;
  existingSplits?: FileSplitsMap;
}

export interface BatchSplitPreviewItem {
  cueId: string;
  originalIndex: number;
  start: string;
  end: string;
  beforeLines: string[];
  parts: string[];
  matchedPreset: SplitPresetId;
  isLyric: boolean;
  autoClosedItalic: boolean;
}

/** 命中当前预设、但已经应用过有效拆分的原条目（不再静默丢弃）。 */
export interface BatchSplitAlreadySplitItem {
  cueId: string;
  originalIndex: number;
  start: string;
  end: string;
  beforeLines: string[];
  /** 当前已生效的拆分片段。 */
  parts: string[];
  matchedPreset: SplitPresetId;
  isLyric: boolean;
  autoClosedItalic: boolean;
  mode: SubtitleSplitMode;
  /** 原始拆分方案，供「撤销此拆分」使用。 */
  spec: SubtitleSplitSpec;
}

export interface BatchSplitPreviewResult {
  /** 尚未拆分、本次可勾选应用的新候选。 */
  previews: BatchSplitPreviewItem[];
  /** 命中当前预设且已有有效拆分的条目，用于弹窗「已拆分」分组。 */
  alreadySplit: BatchSplitAlreadySplitItem[];
}

/**
 * 批量检测可拆分的父条目。
 *
 * 已存在有效拆分方案的父条目不会再被静默丢弃，而是收集到 `alreadySplit`，
 * 让弹窗在「命中 0」时仍能展示已有拆分及撤销入口；父文本变化的失效方案
 * 会重新进入 `previews` 等待再次应用。
 */
export function previewBatchSplit(
  cues: readonly SubtitleCue[],
  options: BatchSplitPreviewOptions,
): BatchSplitPreviewResult {
  const presets = options.presets.length > 0
    ? options.presets
    : SPLIT_PRESETS.map((preset) => preset.id);
  const existingSplits = options.existingSplits ?? {};
  const previews: BatchSplitPreviewItem[] = [];
  const alreadySplit: BatchSplitAlreadySplitItem[] = [];

  for (const cue of cues) {
    // 先按当前勾选的预设重新检测，确保「已拆分」分组也只展示命中当前预设的条目。
    let matchedPreset: SplitPresetId | null = null;
    let detected: SplitDetection | null = null;
    for (const preset of presets) {
      const candidate =
        preset === 'italic-mixed'
          ? detectItalicMixedSplit(cue.lines)
          : detectDialogueSplit(cue.lines, { stripDash: options.stripDialogueDash });
      if (!candidate) continue;
      matchedPreset = preset;
      detected = candidate;
      break;
    }

    const spec = existingSplits[cue.cueId];
    // 仍然有效的已有拆分：命中当前预设时归入「已拆分」，否则不展示。
    if (isSplitSpecCurrent(cue, spec)) {
      if (!matchedPreset) continue;
      const { show, hide } = splitTimestampParts(cue.timestamp);
      alreadySplit.push({
        cueId: cue.cueId,
        originalIndex: cue.index,
        start: show,
        end: hide,
        beforeLines: [...cue.lines],
        parts: [...spec.parts],
        matchedPreset,
        isLyric: isLyricLikeCue(cue.lines),
        autoClosedItalic: Boolean(spec.autoClosedItalic),
        mode: spec.mode,
        spec,
      });
      continue;
    }

    // 父文本变化的失效方案允许重新检测拆分。
    if (!detected || !matchedPreset) continue;

    const { show, hide } = splitTimestampParts(cue.timestamp);
    previews.push({
      cueId: cue.cueId,
      originalIndex: cue.index,
      start: show,
      end: hide,
      beforeLines: [...cue.lines],
      parts: detected.parts,
      matchedPreset,
      isLyric: isLyricLikeCue(cue.lines),
      autoClosedItalic: detected.autoClosedItalic,
    });
  }

  return { previews, alreadySplit };
}

export interface SplitProjectionEntry {
  cueId: string;
  /** 拆分前绝对编号。 */
  originalIndex: number;
  /** 本条目之前累计新增的字幕条数。 */
  precedingAddedCount: number;
  /** 拆分后第一条的绝对编号。 */
  projectedStartIndex: number;
  /** 拆分后占用的绝对编号列表（未拆分时为单元素）。 */
  projectedIndices: number[];
}

export interface SplitIndexProjection {
  entries: SplitProjectionEntry[];
  /** 命中且勾选了拆分的父条目数。 */
  hitCount: number;
  /** 勾选后保留的字幕片段总数。 */
  selectedCount: number;
  /** 净新增字幕条数。 */
  addedCueCount: number;
  totalBefore: number;
  totalAfter: number;
}

/**
 * 实时计算勾选拆分的绝对编号映射：每条拆前编号 → 拆后编号数组，及后续顺延。
 */
export function computeSplitIndexProjection(
  cues: readonly SubtitleCue[],
  selectedPartsByCueId: Record<string, readonly string[]>,
): SplitIndexProjection {
  const entries: SplitProjectionEntry[] = [];
  let precedingAddedCount = 0;
  let hitCount = 0;
  let selectedCount = 0;

  for (const cue of cues) {
    const selectedParts = selectedPartsByCueId[cue.cueId];
    const splitCount =
      Array.isArray(selectedParts) && selectedParts.length >= 2 ? selectedParts.length : 0;

    if (splitCount > 0) {
      hitCount++;
      selectedCount += splitCount;
    }

    const projectedStartIndex = cue.index + precedingAddedCount;
    entries.push({
      cueId: cue.cueId,
      originalIndex: cue.index,
      precedingAddedCount,
      projectedStartIndex,
      projectedIndices: Array.from(
        { length: splitCount || 1 },
        (_, offset) => projectedStartIndex + offset,
      ),
    });

    if (splitCount > 0) {
      precedingAddedCount += splitCount - 1;
    }
  }

  return {
    entries,
    hitCount,
    selectedCount,
    addedCueCount: precedingAddedCount,
    totalBefore: cues.length,
    totalAfter: cues.length + precedingAddedCount,
  };
}

export interface BatchSplitProjectionView {
  /** 合并已有有效拆分后的真实编号投影。 */
  projection: SplitIndexProjection;
  /** 未失效的已有拆分：cueId → 片段。 */
  existingPartsByCueId: Record<string, string[]>;
  /** 已有拆分带来的净新增条数。 */
  existingAddedCount: number;
  /** 本次勾选带来的净新增条数。 */
  newAddedCueCount: number;
  /** 应用前当前真实条数（含已有拆分新增）。 */
  totalBefore: number;
}

/** 收集未失效的已有拆分片段（baseLines 与当前 cue.lines 一致）。 */
export function collectExistingSplitParts(
  cues: readonly SubtitleCue[],
  splits: FileSplitsMap | undefined,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (!splits) return result;
  for (const cue of cues) {
    const spec = splits[cue.cueId];
    if (isSplitSpecCurrent(cue, spec)) {
      result[cue.cueId] = [...spec.parts];
    }
  }
  return result;
}

/**
 * 批量弹窗真实投影：把未失效的已有拆分与本次勾选合并，
 * 使编号变化、累计新增与总数均反映应用后的真实状态。
 */
export function buildSplitProjectionView(
  cues: readonly SubtitleCue[],
  selectedPartsByCueId: Record<string, readonly string[]>,
  existingSplits?: FileSplitsMap,
): BatchSplitProjectionView {
  const existingPartsByCueId = collectExistingSplitParts(cues, existingSplits);
  const mergedPartsByCueId: Record<string, readonly string[]> = { ...existingPartsByCueId };
  let existingAddedCount = 0;
  for (const cue of cues) {
    const parts = existingPartsByCueId[cue.cueId];
    if (parts) existingAddedCount += parts.length - 1;
  }

  for (const [cueId, parts] of Object.entries(selectedPartsByCueId)) {
    if (Array.isArray(parts) && parts.length >= 2) {
      mergedPartsByCueId[cueId] = parts;
    }
  }

  const projection = computeSplitIndexProjection(cues, mergedPartsByCueId);

  return {
    projection,
    existingPartsByCueId,
    existingAddedCount,
    newAddedCueCount: Math.max(0, projection.addedCueCount - existingAddedCount),
    totalBefore: cues.length + existingAddedCount,
  };
}

export interface ApplySubtitleSplitsResult {
  cues: SubtitleCue[];
  /** 实际展开的父条目数。 */
  appliedCount: number;
  /** 净新增字幕条数。 */
  addedCount: number;
  /** 父文本已变化、拆分方案失效的父条目 cueId。 */
  staleCueIds: string[];
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

/** 拆分方案是否仍与当前父条目文本一致（未失效）。 */
export function isSplitSpecCurrent(
  cue: SubtitleCue,
  spec: SubtitleSplitSpec | undefined,
): spec is SubtitleSplitSpec {
  return Boolean(spec && spec.parts.length >= 2 && sameLines(cue.lines, spec.baseLines));
}

export interface ReviewBlockActions {
  /** 是否展示「↶ 恢复原文 / 重新应用清理」。 */
  canRestore: boolean;
  /** 是否展示「撤销此拆分」。 */
  canUndoSplit: boolean;
}

/**
 * 对照视图单块操作按钮的判定。
 *
 * 纯 1C.5 拆分块（1A 没改动、未恢复原文）只能撤销拆分；
 * 若同时存在 1A 清洗改动，仍以「恢复原文 / 重新应用清理」为主，
 * 避免出现「恢复原文」把拆分块状态改乱的冲突。
 */
export function resolveReviewBlockActions(input: {
  isSplit: boolean;
  hasCleanChange: boolean;
  isRestored: boolean;
}): ReviewBlockActions {
  return {
    canRestore: input.hasCleanChange || input.isRestored,
    canUndoSplit: input.isSplit && !input.hasCleanChange && !input.isRestored,
  };
}

/**
 * 把拆分方案套用到 cue 列表：命中父条目展开为同时间轴的多个子条目，
 * 父文本已变化的方案跳过并列入 staleCueIds；输出统一重排 index 为 1..N。
 */
export function applySubtitleSplits(
  cues: readonly SubtitleCue[],
  splits: FileSplitsMap,
): ApplySubtitleSplitsResult {
  const output: SubtitleCue[] = [];
  const staleCueIds: string[] = [];
  let appliedCount = 0;
  let addedCount = 0;

  for (const cue of cues) {
    const spec = splits[cue.cueId];
    if (!spec || spec.parts.length < 2) {
      output.push({ ...cue });
      continue;
    }
    if (!sameLines(cue.lines, spec.baseLines)) {
      staleCueIds.push(cue.cueId);
      output.push({ ...cue });
      continue;
    }

    appliedCount++;
    addedCount += spec.parts.length - 1;
    spec.parts.forEach((part, partIndex) => {
      output.push({
        ...cue,
        cueId: `${cue.cueId}~s${partIndex}`,
        lines: part.split('\n'),
        splitGroupId: cue.cueId,
        splitParentCueId: cue.cueId,
        splitPartIndex: partIndex,
        splitPartCount: spec.parts.length,
      });
    });
  }

  return {
    cues: output.map((cue, index) => ({ ...cue, index: index + 1 })),
    appliedCount,
    addedCount,
    staleCueIds,
  };
}
