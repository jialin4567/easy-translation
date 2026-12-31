import { stripUtf8Bom } from '@/lib/encoding';
import { createId } from '@/lib/id';
import {
  applyEnPunctuationRule,
  applySubtitleCleanup,
  applyZhPunctuationRule,
  EnPunctuationRule,
  SubtitleCleanupRule,
  ZhPunctuationRule,
} from '@/lib/subtitlePunctuationRules';

export type TranslateCueStatus = 'pending' | 'translating' | 'done' | 'failed';
export type TranslateOutputMode = 'bilingual' | 'targetOnly';

export interface TranslateCue {
  cueId: string;
  index: number;
  timecode: string;
  originalText: string;
  translatedText: string;
  /**
   * 执行「翻译后移除字符」之前的原始译文（已还原占位标签、已规范化省略号）。
   * 用于切换 postRemoveChars / 输出模式时免重翻即时生效；旧数据缺失时回退 translatedText。
   */
  rawTranslatedText?: string;
  status: TranslateCueStatus;
  errorMessage?: string;
}

export interface ProtectedText {
  maskedText: string;
  tokens: string[];
}

export interface RestoreTagsResult {
  ok: boolean;
  restoredText: string;
  reason?: string;
}

const TIME_LINE_RE =
  /^\s*\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}.*$/;

/**
 * 匹配需要占位保护的内联样式标签：
 * - ASS 覆盖标签：{\an8}、{\i1}、{\pos(100,200)} 等
 * - HTML 字幕标签：<i>, </i>, <b>, </b>, <u>, </u>, <s>, </s>, <font ...>, </font>
 */
const INLINE_STYLE_TAG_RE = /\{\\[^}]*\}|<\/?(?:i|b|u|s|font)(?:\s+[^>]*)?>/gi;
const INLINE_TAG_SPLIT_RE = /(\{\\[^}]*\}|<\/?(?:i|b|u|s|font)(?:\s+[^>]*)?>)/gi;
const INLINE_TAG_ONLY_RE = /\{\\[^}]*\}|<\/?(?:i|b|u|s|font)(?:\s+[^>]*)?>/gi;
/** 原文中出现以下任一标点即视为「确实有省略/中断」，译文才允许保留省略号。 */
const SOURCE_INTERRUPTION_MARKER_RE = /\.{3,}|…|-{2,}|[—–]|⋯/;
const PLACEHOLDER_RE = /\{\{T(\d+)\}\}/g;

export type PositionedTagScope = 'all' | 'an8Only';

function defaultIdGenerator(): string {
  return createId();
}

/**
 * 解析 SRT 为翻译队列条目。
 * 忠实保持原始块顺序（绝不按时间戳重排），确保第 1 页 1C 后置的歌词块顺畅透传。
 */
export function parseSrtForTranslation(
  content: string,
  idGenerator: () => string = defaultIdGenerator,
): TranslateCue[] {
  const normalized = stripUtf8Bom(content).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) return [];

  const blocks = normalized.split(/\n\s*\n/);
  const cues: TranslateCue[] = [];

  for (const block of blocks) {
    const lines = block.split('\n');
    let timeIdx = -1;
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      if (TIME_LINE_RE.test(lines[i])) {
        timeIdx = i;
        break;
      }
    }
    if (timeIdx === -1) continue;

    const timecode = lines[timeIdx].trim();
    const textLines = lines
      .slice(timeIdx + 1)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (textLines.length === 0) continue;

    cues.push({
      cueId: idGenerator(),
      index: cues.length + 1,
      timecode,
      originalText: textLines.join('\n'),
      translatedText: '',
      status: 'pending',
    });
  }

  return cues;
}

/**
 * 将单条字幕中的内联样式标签替换为有序占位符 {{T0}}, {{T1}}...
 */
export function protectInlineTags(text: string): ProtectedText {
  const tokens: string[] = [];
  const maskedText = text.replace(INLINE_STYLE_TAG_RE, (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `{{T${idx}}}`;
  });
  return { maskedText, tokens };
}

/**
 * 严格校验模型译文中的占位符集合（含出现次数）与源文本 100% 一致，确认无误后原样回填。
 */
export function validateAndRestoreInlineTags(
  translatedText: string,
  tokens: readonly string[],
): RestoreTagsResult {
  const seenCounts = new Map<number, number>();
  const matches = translatedText.matchAll(PLACEHOLDER_RE);

  for (const match of matches) {
    const idx = Number.parseInt(match[1], 10);
    if (!Number.isInteger(idx) || idx < 0 || idx >= tokens.length) {
      return {
        ok: false,
        restoredText: '',
        reason: `发现未定义或越界占位符 ${match[0]}`,
      };
    }
    seenCounts.set(idx, (seenCounts.get(idx) ?? 0) + 1);
  }

  for (let i = 0; i < tokens.length; i++) {
    const count = seenCounts.get(i) ?? 0;
    if (count === 0) {
      return {
        ok: false,
        restoredText: '',
        reason: `译文缺失必需的样式占位符 {{T${i}}}`,
      };
    }
    if (count > 1) {
      return {
        ok: false,
        restoredText: '',
        reason: `译文重复输出了样式占位符 {{T${i}}}（出现 ${count} 次）`,
      };
    }
  }

  if (tokens.length === 0) {
    return { ok: true, restoredText: translatedText };
  }

  const restoredText = translatedText.replace(PLACEHOLDER_RE, (_, numStr: string) => {
    const idx = Number.parseInt(numStr, 10);
    return tokens[idx];
  });

  return { ok: true, restoredText };
}

/**
 * 将文本内部的换行折叠为单行，确保双语 SRT 严格为 2 行（第 1 行译文、第 2 行原文）。
 */
export function collapseToSingleLine(text: string): string {
  return text
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 判断文本是否在 ASS 覆盖标签块 `{...}` 内包含位置标签：
 * - `an8Only`：块内含 `\an8`（后不跟数字，兼容 `{\an8\fs20}`、`{\i1\an8}`）；
 * - `all`：块内含 `\an1`~`\an9`、`\pos(` 或 `\move(`。
 * 仅检查 `{...}` 内部，正文中出现的 `\an8` 等字面量不会被误伤。
 */
export function hasPositionTag(text: string, scope: PositionedTagScope = 'all'): boolean {
  if (!text) return false;
  for (const match of text.matchAll(/\{([^}]*)\}/g)) {
    const block = match[1];
    if (scope === 'an8Only') {
      if (/\\an8(?!\d)/i.test(block)) return true;
    } else if (
      /\\an[1-9](?!\d)/i.test(block) ||
      /\\pos\(/i.test(block) ||
      /\\move\(/i.test(block)
    ) {
      return true;
    }
  }
  return false;
}

/** 提取原文中命中的位置标签块，用于将丢失的位置标签补回译文行首。 */
export function extractPositionTagBlocks(
  text: string,
  scope: PositionedTagScope = 'all',
): string {
  if (!text) return '';
  // 按首次出现顺序去重，避免多行相同的 {\an8} 被重复拼接成 {\an8}{\an8}。
  const blocks = new Set<string>();
  for (const match of text.matchAll(/\{[^}]*\}/g)) {
    if (hasPositionTag(match[0], scope)) blocks.add(match[0]);
  }
  return [...blocks].join('');
}

/**
 * 移除译文正文中的指定字符（例如全角句号/特定标点），同时严格保护 ASS/HTML 内联样式标签不被误删。
 * 供表单导出与实时预览共用，避免多处重复实现。
 */
export function applyPostRemoveChars(text: string, charsToRemove?: string): string {
  if (!charsToRemove || !text) return text;
  const removeSet = new Set(Array.from(charsToRemove));
  if (removeSet.size === 0) return text;

  const segments = text.split(INLINE_TAG_SPLIT_RE);
  const cleaned = segments
    .map((seg, idx) => {
      // 奇数索引为正则捕获到的内联样式标签，原样保留
      if (idx % 2 === 1) return seg;
      let out = '';
      for (const ch of seg) {
        if (!removeSet.has(ch)) out += ch;
      }
      return out;
    })
    .join('');

  return collapseToSingleLine(cleaned);
}

/** 去除 ASS/HTML 内联样式标签，仅用于判断正文是否已被显式删除清空。 */
function stripInlineStyleTags(text: string): string {
  return text.replace(INLINE_TAG_ONLY_RE, '');
}

const TRAILING_ELLIPSIS_WITH_DECOR_RE =
  /[ \t]*(?:…+|\.{3,})[ \t]*((?:(?:[♪♩♫♬]|\{\\[^{}\r\n]*\}|<\/?(?:i|b|u|s|font)(?:\s+[^>]*)?>)[ \t]*)*)$/i;

/** 仅中文目标语言才把 `...` 规范化为中文 `……`；英文等保留合法半角省略号。 */
function isChineseTargetLanguage(targetLanguage?: string): boolean {
  const value = targetLanguage?.trim();
  if (!value) return true;
  const lower = value.toLowerCase();
  return (
    value.includes('中文') ||
    value.includes('繁') ||
    value.includes('简') ||
    lower.includes('chinese') ||
    lower.includes('zh')
  );
}

/**
 * 安全规范化译文省略号（纯函数，不修改入参）：
 * 1. 将 3 个及以上英文点号（...、......）及连续中文省略号统一为 `……`；
 * 2. 若原文（剥离 ASS/HTML 行内标签后）完全没有省略/中断标点，
 *    则剥离译文句末、行尾或闭合音符前由模型私自补加的省略号；
 * 3. 原文确实带 `...` / `…` / `--` / `—` / `–` / `⋯` 时保留规范后的 `……`。
 * 行内标签与 `♪`/`♫` 始终原样保留。
 */
export function normalizeTranslatedEllipsis(
  translated: string,
  sourceText: string,
  targetLanguage?: string,
): string {
  if (!translated) return translated;

  const normalizeChineseEllipsis = isChineseTargetLanguage(targetLanguage);
  const protectedUrls: string[] = [];
  const segments = splitProtectedSegments(translated);
  let normalized = segments
    .map((seg, idx) => {
      // 奇数索引为受保护片段：标签原样保留，URL 用占位符隔离，避免被省略号逻辑误改。
      if (idx % 2 === 1) {
        if (isStyleTagSegment(seg)) return seg;
        const placeholder = `\uE000${protectedUrls.length}\uE001`;
        protectedUrls.push(seg);
        return placeholder;
      }
      if (!normalizeChineseEllipsis) return seg;
      return seg.replace(/\.{3,}/g, '……').replace(/…+/g, '……');
    })
    .join('');

  const restoreUrls = (value: string): string =>
    protectedUrls.length === 0
      ? value
      : value.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => {
          const url = protectedUrls[Number.parseInt(index, 10)];
          return url ?? '';
        });

  const plainSource = stripProtectedSegments(sourceText);
  if (SOURCE_INTERRUPTION_MARKER_RE.test(plainSource)) {
    return restoreUrls(normalized);
  }

  // 循环剥离多个尾部省略号（模型偶尔会输出 `…… ……`），但绝不把正文剥空；
  // 闭合音符 ♪/♫ 与闭合内联标签通过捕获组原样保留。
  for (let guard = 0; guard < 8; guard++) {
    const next = normalized.replace(TRAILING_ELLIPSIS_WITH_DECOR_RE, (_match, decor: string) => decor);
    if (next === normalized) break;
    const meaningful = next
      .replace(INLINE_TAG_ONLY_RE, '')
      .replace(/\{\\[^{}\r\n]*\}/g, '')
      .replace(/[♪♩♫♬\s]/g, '');
    if (meaningful.length === 0) break;
    normalized = next;
  }

  return restoreUrls(normalized);
}

export interface FinalizeTranslatedTextOptions {
  outputMode?: TranslateOutputMode;
  stripFillerWords?: boolean;
  /** 启用统一标点规则时跳过旧版省略号/中文标点规范化，避免双重改写。 */
  disablePunctuationNormalization?: boolean;
}

const VISIBLE_CHAR_RE = /[\p{L}\p{N}]/u;
const MUSIC_NOTE_RE = /[♪♩♫♬]/;
const BILINGUAL_CLEAR_PUNCTUATION = new Set(Array.from('?？!！。…"“”「」『』《》〈〉—–'));
const BILINGUAL_SPACE_PUNCTUATION = new Set(Array.from(',，、;；'));
const FILLER_ISOLATED_BOUNDARY = '(^|[\\s，,、；;：:])';
const STANDALONE_FILLER_RE = /^[额呃啊哦嗯哎\s\p{P}\p{S}]+$/u;
const URL_PROTECTED_SOURCE =
  "(?:https?:\\/\\/|www\\.)[^\\s<>{}'\"`，。！？；：、（）【】《》「」『』…]+";
const BILINGUAL_PAUSE_CHAR_RE = /[\s,，、;；:：]/;
const TRAILING_OPENING_STYLE_TAG_RE =
  /(?:(?:<(?!\/)(?:i|b|u|s|font)(?:\s+[^>]*)?>|\{\\[^}]*\}))+$/i;

function isStyleTagSegment(segment: string): boolean {
  return /^[<{]/.test(segment);
}

/** 在待补空格处插入单个空格；若末尾是紧邻正文的开标签，则把空格放到开标签之外。 */
function insertSpaceBeforeContent(text: string): string {
  if (!text) return text;
  const match = TRAILING_OPENING_STYLE_TAG_RE.exec(text);
  const insertAt = match && match.index > 0 ? match.index : text.length;
  const before = insertAt > 0 ? text[insertAt - 1] : '';
  if (before && /\s/.test(before)) return text;
  return `${text.slice(0, insertAt)} ${text.slice(insertAt)}`;
}

/**
 * 按受保护片段（ASS/HTML 内联标签、URL）切分文本，返回偶数位为普通正文、
 * 奇数位为受保护片段的交替数组；URL 末尾紧跟的中英文句末标点归入普通正文。
 */
function splitProtectedSegments(text: string): string[] {
  const segments: string[] = [];
  const re = new RegExp(`${INLINE_TAG_ONLY_RE.source}|${URL_PROTECTED_SOURCE}`, 'gi');
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    let end = start + raw.length;
    let token = raw;
    const isInlineTag = /^[<{]/.test(raw);
    if (!isInlineTag) {
      const trimmed = raw.replace(/[.,!?;:'")\]]+$/, '');
      if (trimmed.length === 0) continue;
      if (trimmed.length < raw.length) {
        token = trimmed;
        end = start + token.length;
        // 回退到被剥离的尾随标点，确保其按普通正文继续处理。
        re.lastIndex = end;
      }
    }
    segments.push(text.slice(cursor, start));
    segments.push(token);
    cursor = end;
  }

  segments.push(text.slice(cursor));
  return segments;
}

/** 去掉内联标签与 URL 等受保护片段，仅保留普通正文。 */
function stripProtectedSegments(text: string): string {
  return splitProtectedSegments(text)
    .filter((_, idx) => idx % 2 === 0)
    .join('');
}

/**
 * 规范化中文译文标点（纯函数，不修改入参）：
 * 1. 仅中文目标语言生效；按内联标签与 URL 分段，只处理正文段，保护 ASS/HTML 标签与 URL；
 * 2. 半角 `?` / `!` 统一为全角 `？` / `！`；
 * 3. 原文（剥离内联标签与 URL 后）完全没有问号（含 `¿`）时删除译文所有 `？`，
 *    完全没有叹号（含 `¡`）时删除译文所有 `！`；连续问号/叹号视为一个边界，
 *    若边界前后均为可见汉字/字母数字则替换为单空格，避免粘连；
 * 4. 数字小数点（如 `3.5`）、时间（如 `10:30`）与歌词音符 `♪♫` 不受影响。
 */
export function normalizeChinesePunctuation(
  translated: string,
  originalText: string,
  targetLanguage?: string,
): string {
  if (!translated) return translated;
  if (!isChineseTargetLanguage(targetLanguage)) return translated;

  const plainSource = stripProtectedSegments(originalText);
  const sourceHasQuestion = /[?？¿]/.test(plainSource);
  const sourceHasExclamation = /[!！¡]/.test(plainSource);

  const segments = splitProtectedSegments(translated);
  const PENDING_SPACE = '\uE000';

  const hasVisibleBefore = (segIdx: number): boolean => {
    for (let j = segIdx - 1; j >= 0; j--) {
      const candidate = segments[j];
      if (j % 2 === 1) {
        if (!isStyleTagSegment(candidate)) return false;
        continue;
      }
      if (candidate.length === 0) continue;
      return VISIBLE_CHAR_RE.test(candidate[candidate.length - 1]);
    }
    return false;
  };

  const hasVisibleAfter = (segIdx: number): boolean => {
    for (let j = segIdx + 1; j < segments.length; j++) {
      const candidate = segments[j];
      if (j % 2 === 1) {
        if (!isStyleTagSegment(candidate)) return false;
        continue;
      }
      if (candidate.length === 0) continue;
      return VISIBLE_CHAR_RE.test(candidate[0]);
    }
    return false;
  };

  const removePunctuation = (
    segIdx: number,
    text: string,
    mark: '？' | '！',
  ): string =>
    text.replace(
      new RegExp(`${mark}+`, 'g'),
      (sequence: string, offset: number, full: string) => {
        const prevVisible =
          offset > 0
            ? VISIBLE_CHAR_RE.test(full[offset - 1])
            : hasVisibleBefore(segIdx);
        const end = offset + sequence.length;
        const nextVisible =
          end < full.length ? VISIBLE_CHAR_RE.test(full[end]) : hasVisibleAfter(segIdx);
        return prevVisible && nextVisible ? PENDING_SPACE : '';
      },
    );

  const processed = segments.map((seg, idx) => {
    if (idx % 2 === 1) return seg;
    let out = seg.replace(/\?/g, '？').replace(/!/g, '！');
    if (!sourceHasQuestion) out = removePunctuation(idx, out, '？');
    if (!sourceHasExclamation) out = removePunctuation(idx, out, '！');
    return out;
  });

  let output = '';
  let pendingSpace = false;
  const flushPendingSpace = () => {
    if (!pendingSpace) return;
    pendingSpace = false;
    output = insertSpaceBeforeContent(output);
  };

  for (let idx = 0; idx < processed.length; idx++) {
    const token = processed[idx];
    if (idx % 2 === 1) {
      if (isStyleTagSegment(token)) {
        output += token;
      } else {
        flushPendingSpace();
        output += token;
      }
      continue;
    }

    const parts = token.split(PENDING_SPACE);
    for (let partIdx = 0; partIdx < parts.length; partIdx++) {
      if (partIdx > 0) pendingSpace = true;
      const part = parts[partIdx];
      if (part.length === 0) continue;
      if (pendingSpace) flushPendingSpace();
      output += part;
    }
  }

  return output;
}

function stripBilingualSegment(seg: string, allowLeadingSpace: boolean): string {
  let out = '';
  const pushPauseSpace = () => {
    if (out.length > 0 && !out.endsWith(' ')) out += ' ';
  };
  const pushSourceSpace = () => {
    if (out.length > 0) {
      if (!out.endsWith(' ')) out += ' ';
    } else if (allowLeadingSpace) {
      out += ' ';
    }
  };

  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    const prev = i > 0 ? seg[i - 1] : '';
    const next = i + 1 < seg.length ? seg[i + 1] : '';

    if (/\s/.test(ch)) {
      pushSourceSpace();
      continue;
    }
    if (MUSIC_NOTE_RE.test(ch)) {
      out += ch;
      continue;
    }
    if (ch === '.') {
      // 保护小数点（如 3.5）；其余英文句点（含 ...）一律清除。
      if (/[0-9]/.test(prev) && /[0-9]/.test(next)) out += ch;
      continue;
    }
    if (ch === ':' || ch === '：') {
      // 保护时间格式（如 10:30）；非时间冒号视为句中停顿替为空格。
      if (/[0-9]/.test(prev) && /[0-9]/.test(next)) {
        out += ch;
      } else {
        pushPauseSpace();
      }
      continue;
    }
    if (BILINGUAL_SPACE_PUNCTUATION.has(ch)) {
      pushPauseSpace();
      continue;
    }
    if (BILINGUAL_CLEAR_PUNCTUATION.has(ch)) {
      continue;
    }
    if (ch === "'" || ch === '’') {
      // 保护英文缩写/人名撇号（如 don't / O'Brien）；独立引号一律清除。
      if (/[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next)) out += ch;
      continue;
    }
    out += ch;
  }

  return out;
}

/**
 * 双语模式中文行专用标点清理（纯函数，不修改入参）：
 * - 仅中文目标语言生效；按内联标签分段，保护 ASS/HTML 标签、歌词音符 `♪♩♫♬`；
 * - 句中停顿标点（逗号/顿号/分号/非时间冒号）替换为单个空格；
 * - 句末及独立常规标点（问叹号、句号、省略号、引号、书名号、破折号等）直接清除；
 * - 严格保护小数点 `3.5`、时间冒号 `10:30`、英文撇号 `don't`；
 * - 舞台提示圆括号 `（）` / `()` 统一保留，避免破坏 SDH 舞台提示；
 * - 最后折叠连续空格与首尾空白。
 */
export function stripChinesePunctuationForBilingual(
  text: string,
  targetLanguage?: string,
): string {
  if (!text) return text;
  if (!isChineseTargetLanguage(targetLanguage)) return text;

  const segments = splitProtectedSegments(text);
  let output = '';
  let pendingExternalSpace = false;

  const flushPendingSpace = () => {
    if (!pendingExternalSpace) return;
    pendingExternalSpace = false;
    output = insertSpaceBeforeContent(output);
  };

  const segmentHasVisibleContent = (seg: string): boolean =>
    stripBilingualSegment(seg, true).trim().length > 0;

  const hasVisibleBefore = (segIdx: number): boolean => {
    for (let j = segIdx - 1; j >= 0; j--) {
      const candidate = segments[j];
      if (j % 2 === 1) {
        if (isStyleTagSegment(candidate)) continue;
        return true;
      }
      if (segmentHasVisibleContent(candidate)) return true;
    }
    return false;
  };

  const hasVisibleAfter = (segIdx: number): boolean => {
    for (let j = segIdx + 1; j < segments.length; j++) {
      const candidate = segments[j];
      if (j % 2 === 1) {
        if (isStyleTagSegment(candidate)) continue;
        return true;
      }
      if (segmentHasVisibleContent(candidate)) return true;
    }
    return false;
  };

  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    if (idx % 2 === 1) {
      if (isStyleTagSegment(seg)) {
        output += seg;
      } else {
        flushPendingSpace();
        output += seg;
      }
      continue;
    }

    const cleaned = stripBilingualSegment(seg, idx > 0);
    const trimmed = cleaned.trim();
    if (!trimmed) {
      // 停顿标点独立位于样式标签之间时，只要左右仍有可见正文，也需补一个空格。
      if (
        BILINGUAL_PAUSE_CHAR_RE.test(seg) &&
        hasVisibleBefore(idx) &&
        hasVisibleAfter(idx)
      ) {
        pendingExternalSpace = true;
      }
      continue;
    }

    const leadingWs = cleaned.match(/^\s+/)?.[0] ?? '';
    const trailingWs = cleaned.match(/\s+$/)?.[0] ?? '';
    const content = cleaned.slice(
      leadingWs.length,
      cleaned.length - trailingWs.length,
    );

    if (leadingWs.length > 0) pendingExternalSpace = true;
    if (pendingExternalSpace) flushPendingSpace();
    output += content;
    if (trailingWs.length > 0) pendingExternalSpace = true;
  }

  return output.replace(/^\s+|\s+$/g, '');
}

/**
 * 保守口语助词清理（纯函数，不修改入参）：
 * - 仅中文目标语言生效；按内联标签分段保护标签与歌词行；
 * - 整条仅为 1–2 字独立叹词/短应答时原样保留，绝不误清空；
 * - 清理句首或分句前孤立且后接正文的 `额` / `呃`；
 * - 清理单条内重复出现于分句前的孤立 `啊`，保留紧贴词尾的 `好啊` 等词内用法；
 * - 若清理结果意外为空，回退原文，确保绝不返回空串。
 */
export function applyConservativeFillerCleanup(
  text: string,
  targetLanguage?: string,
): string {
  if (!text) return text;
  if (!isChineseTargetLanguage(targetLanguage)) return text;
  // 歌词行（带音乐符号）保持原样。
  if (MUSIC_NOTE_RE.test(text)) return text;

  const plainAll = text.replace(INLINE_TAG_ONLY_RE, '').trim();
  if (!plainAll) return text;
  // 整条仅为 1–2 字独立叹词/短应答（如「啊」「哦」「嗯」「呃」「啊？」）时不清空。
  if (Array.from(plainAll).length <= 2) return text;
  // 仅含叹词、空白与装饰标点的独立条目（如「呃 ！」）原样保留。
  if (STANDALONE_FILLER_RE.test(plainAll)) return text;

  const fillerTokenRe = new RegExp(
    `${FILLER_ISOLATED_BOUNDARY}[额呃](?:[ \\t]*[，,、；;：:][ \\t]*|[ \\t]+)(?=[\\p{L}\\p{N}])`,
    'gu',
  );
  const isolatedAhRe = new RegExp(
    `${FILLER_ISOLATED_BOUNDARY}啊(?:[ \\t]*[，,、；;：:][ \\t]*|[ \\t]+)(?=[\\p{L}\\p{N}])`,
    'gu',
  );

  const segments = text.split(INLINE_TAG_SPLIT_RE);
  let isolatedAhCount = 0;
  for (let idx = 0; idx < segments.length; idx += 2) {
    const matches = segments[idx].match(isolatedAhRe);
    isolatedAhCount += matches ? matches.length : 0;
  }

  const cleaned = segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      let out = seg.replace(fillerTokenRe, '$1');
      if (isolatedAhCount >= 2) out = out.replace(isolatedAhRe, '$1');
      return out.replace(/ {2,}/g, ' ');
    })
    .join('');

  const cleanedBody = cleaned.replace(INLINE_TAG_ONLY_RE, '');
  return VISIBLE_CHAR_RE.test(cleanedBody) ? cleaned : text;
}

/**
 * 统一译文后处理：依次完成移除字符、省略号规范化、中文标点规范化，
 * 并按需执行保守口语清理与双语模式中文行标点清理。
 */
export function finalizeTranslatedText(
  rawText: string,
  originalText: string,
  postRemoveChars?: string,
  targetLanguage?: string,
  options?: FinalizeTranslatedTextOptions,
): string {
  const postProcessed = postRemoveChars
    ? applyPostRemoveChars(rawText, postRemoveChars)
    : rawText;
  // 用户显式删除字符清空整行（含仅剩样式标签/空白）时直接返回空串，交由上层回退原文。
  if (
    postRemoveChars &&
    stripInlineStyleTags(postProcessed).trim().length === 0
  ) {
    return '';
  }
  let result = postProcessed;
  if (!options?.disablePunctuationNormalization) {
    result = normalizeTranslatedEllipsis(result, originalText, targetLanguage);
    result = normalizeChinesePunctuation(result, originalText, targetLanguage);
  }

  if (options?.stripFillerWords) {
    const cleaned = applyConservativeFillerCleanup(result, targetLanguage);
    if (cleaned.trim() || !result.trim()) result = cleaned;
  }

  if (options?.outputMode === 'bilingual') {
    const stripped = stripChinesePunctuationForBilingual(result, targetLanguage);
    if (stripped.trim() || !result.trim()) result = stripped;
  }

  const collapsed = collapseToSingleLine(result);
  if (collapsed.length === 0 && postProcessed.length > 0) {
    // 极端兜底：自动清理意外清空时回退到显式删除字符后的结果，绝不撤销用户的显式删除。
    const fallback = collapseToSingleLine(postProcessed);
    if (fallback.length > 0) return fallback;
  }
  return collapsed;
}

/**
 * 预览用源语言行格式化：与导出共用 cleanup + enPunctuation 语义。
 * 未传入任何规则时原样返回，保持旧版预览与原文数据不被改动。
 */
export function formatPreviewSourceText(
  originalText: string,
  options: FormatTranslatedSrtOptions = {},
): string {
  const { cleanup, enPunctuation } = options;
  if (!cleanup && !enPunctuation) return originalText;
  let text = cleanup ? applySubtitleCleanup(originalText, cleanup) : originalText;
  if (enPunctuation) {
    text = applyEnPunctuationRule(text, enPunctuation);
  }
  return collapseToSingleLine(text);
}

export interface FormatTranslatedSrtOptions {
  /** 双语排列顺序：译文在上（默认） / 原文在上 */
  bilingualOrder?: 'targetFirst' | 'originalFirst';
  /** 双语输出时，命中位置标签的行取消双语（仅输出单行） */
  stripBilingualForPositioned?: boolean;
  positionedTagScope?: PositionedTagScope;
  /** 取消双语时保留译文（默认）还是原文 */
  positionedLineKeep?: 'target' | 'original';
  /**
   * 若传入，优先基于 cue.rawTranslatedText 动态应用移除字符并规范化省略号；
   * 未传或无 rawTranslatedText 时回退 cue.translatedText。
   */
  postRemoveChars?: string;
  /** 目标语言；用于省略号规范化（中文 `……` / 英文保留 `...`）。 */
  targetLanguage?: string;
  /** 开启后，在中文译文中保守清理孤立口语助词。 */
  stripFillerWords?: boolean;
  /** 字幕清理规则（HTML/ASS 标签、折行折叠），同时作用于译文与原文 */
  cleanup?: SubtitleCleanupRule;
  /** 中文译文标点规则；传入时替代旧版双语标点清理 */
  zhPunctuation?: ZhPunctuationRule;
  /** 英文/外语原文标点规则 */
  enPunctuation?: EnPunctuationRule;
}

/**
 * 生成导出用 SRT 文本：
 * - bilingual 模式：成功条严格输出 2 行（默认第 1 行译文、第 2 行原文）；失败/未译条仅输出单行原文。
 *   可通过 bilingualOrder 切换原文在上；开启 stripBilingualForPositioned 后，命中位置标签的行只输出单行。
 * - targetOnly 模式：成功条输出单行译文；失败/未译条保留单行原文。
 */
export function formatTranslatedSrt(
  cues: readonly TranslateCue[],
  outputMode: TranslateOutputMode = 'bilingual',
  options: FormatTranslatedSrtOptions = {},
): string {
  const bilingualOrder = options.bilingualOrder ?? 'targetFirst';
  const stripPositioned = options.stripBilingualForPositioned === true;
  const positionedTagScope = options.positionedTagScope ?? 'all';
  const positionedLineKeep = options.positionedLineKeep ?? 'target';
  const postRemoveChars = options.postRemoveChars;
  const cleanup = options.cleanup;
  const zhPunctuation = options.zhPunctuation;
  const enPunctuation = options.enPunctuation;

  const blocks: string[] = [];

  cues.forEach((cue, idx) => {
    const singleOrig =
      cleanup || enPunctuation
        ? formatPreviewSourceText(cue.originalText, { cleanup, enPunctuation })
        : collapseToSingleLine(cue.originalText);

    // 实时动态应用「翻译后移除字符」并规范化省略号：有 rawTranslatedText 时以其为准，确保改字符免重翻。
    const rawSource = cue.rawTranslatedText ?? cue.translatedText;
    let rawForDisplay =
      cue.rawTranslatedText !== undefined
        ? finalizeTranslatedText(
            cue.rawTranslatedText,
            cue.originalText,
            postRemoveChars,
            options.targetLanguage,
            {
              outputMode: zhPunctuation ? 'targetOnly' : outputMode,
              stripFillerWords: options.stripFillerWords,
              disablePunctuationNormalization: zhPunctuation !== undefined,
            },
          )
        : cue.translatedText;
    if (cleanup) {
      rawForDisplay = applySubtitleCleanup(rawForDisplay, cleanup);
    }
    if (zhPunctuation) {
      rawForDisplay = applyZhPunctuationRule(rawForDisplay, zhPunctuation);
    }
    const singleTrans = collapseToSingleLine(rawForDisplay);
    const hasTranslation = cue.status === 'done' && singleTrans.length > 0;

    const translatedHasPositionTag = hasPositionTag(rawSource, positionedTagScope);
    const positioned =
      stripPositioned &&
      (hasPositionTag(cue.originalText, positionedTagScope) ||
        hasPositionTag(rawSource, positionedTagScope));

    let body: string;
    if (outputMode === 'bilingual' && stripPositioned && positioned) {
      if (positionedLineKeep === 'original') {
        body = singleOrig || singleTrans;
      } else if (!hasTranslation) {
        body = singleOrig || singleTrans;
      } else {
        // 确保位置标签不丢失、不重复：译文已有则直接用；缺失则补回原文的位置标签块。
        // 显式开启 ASS 标签清理时绝不把已清理的标签重新回填。
        const missingTags =
          translatedHasPositionTag || cleanup?.stripAssTags === true
            ? ''
            : extractPositionTagBlocks(cue.originalText, positionedTagScope);
        body = missingTags ? `${missingTags}${singleTrans}` : singleTrans;
      }
    } else if (outputMode === 'bilingual') {
      if (!hasTranslation) {
        body = singleOrig;
      } else if (!singleOrig) {
        // 原文经清理/标点清空后降级为单行译文，绝不在时间码后输出空行。
        body = singleTrans;
      } else {
        body =
          bilingualOrder === 'originalFirst'
            ? `${singleOrig}\n${singleTrans}`
            : `${singleTrans}\n${singleOrig}`;
      }
    } else {
      body = hasTranslation ? singleTrans : singleOrig;
    }

    blocks.push(`${idx + 1}\n${cue.timecode}\n${body}`);
  });

  return blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}

/**
 * 在 `buildExportFilename` 完成模板渲染之后对最终文件名去重：
 * 固定模板（如 `output.srt`）批量导出时依次得到 `output.srt`、`output_2.srt`、`output_3.srt`，
 * 绝不再通过修改原始文件名反复套模板，从而消除不含 `{name}` 模板导致的死循环。
 */
export function makeUniqueSrtFilename(
  renderedFilename: string,
  usedNames: Set<string>,
): string {
  const trimmed = renderedFilename.trim() || 'subtitle.srt';
  const hasSrtExt = /\.srt$/i.test(trimmed);
  const stem = hasSrtExt ? trimmed.slice(0, -4) : trimmed;
  const extension = hasSrtExt ? trimmed.slice(-4) : '.srt';

  let candidate = hasSrtExt ? trimmed : `${trimmed}${extension}`;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    candidate = `${stem}_${suffix++}${extension}`;
  }
  usedNames.add(candidate);
  return candidate;
}
