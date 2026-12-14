import { stripUtf8Bom } from '@/lib/encoding';
import { createId } from '@/lib/id';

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
  const segments = translated.split(INLINE_TAG_SPLIT_RE);
  let normalized = segments
    .map((seg, idx) => {
      // 奇数索引为 ASS/HTML 内联标签，原样保留，避免误改标签属性。
      if (idx % 2 === 1) return seg;
      if (!normalizeChineseEllipsis) return seg;
      return seg.replace(/\.{3,}/g, '……').replace(/…+/g, '……');
    })
    .join('');

  const plainSource = sourceText.replace(INLINE_TAG_ONLY_RE, '');
  if (SOURCE_INTERRUPTION_MARKER_RE.test(plainSource)) {
    return normalized;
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

  return normalized;
}

/**
 * 统一译文后处理：先按「翻译后移除字符」清理，再规范化省略号。
 * 入库、预览、导出与送入第 3 步必须共用，确保各处输出完全一致。
 */
export function finalizeTranslatedText(
  rawText: string,
  originalText: string,
  postRemoveChars?: string,
  targetLanguage?: string,
): string {
  const postProcessed = postRemoveChars
    ? applyPostRemoveChars(rawText, postRemoveChars)
    : rawText;
  return normalizeTranslatedEllipsis(postProcessed, originalText, targetLanguage);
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

  const blocks: string[] = [];

  cues.forEach((cue, idx) => {
    const singleOrig = collapseToSingleLine(cue.originalText);

    // 实时动态应用「翻译后移除字符」并规范化省略号：有 rawTranslatedText 时以其为准，确保改字符免重翻。
    const rawSource = cue.rawTranslatedText ?? cue.translatedText;
    const rawForDisplay =
      cue.rawTranslatedText !== undefined
        ? finalizeTranslatedText(
            cue.rawTranslatedText,
            cue.originalText,
            postRemoveChars,
            options.targetLanguage,
          )
        : cue.translatedText;
    const singleTrans = collapseToSingleLine(rawForDisplay);
    const hasTranslation = cue.status === 'done' && singleTrans.length > 0;

    const translatedHasPositionTag = hasPositionTag(rawSource, positionedTagScope);
    const positioned =
      stripPositioned &&
      (hasPositionTag(cue.originalText, positionedTagScope) ||
        hasPositionTag(rawSource, positionedTagScope));

    let body: string;
    if (outputMode === 'bilingual' && stripPositioned && positioned) {
      if (positionedLineKeep === 'original' || !hasTranslation) {
        body = singleOrig;
      } else {
        // 确保位置标签不丢失、不重复：译文已有则直接用；缺失则补回原文的位置标签块。
        const missingTags = translatedHasPositionTag
          ? ''
          : extractPositionTagBlocks(cue.originalText, positionedTagScope);
        body = missingTags ? `${missingTags}${singleTrans}` : singleTrans;
      }
    } else if (outputMode === 'bilingual') {
      if (!hasTranslation) {
        body = singleOrig;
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
