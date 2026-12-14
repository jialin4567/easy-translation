import { stripUtf8Bom } from '@/lib/encoding';
import { createId } from '@/lib/id';
import { CleanOptions, DEFAULT_CLEAN_OPTIONS } from './presets';

export type IdGenerator = () => string;

export const defaultIdGenerator: IdGenerator = () => createId();

export interface RawSrtTextItem {
  original: string;
  index: number;
  raw?: string;
}

export interface RawSrtBlock {
  cueId: string;
  number: string;
  timestamp: string;
  texts: RawSrtTextItem[];
  startLine: number;
}

export interface SubtitleCue {
  cueId: string;
  index: number;
  timestamp: string;
  lines: string[];
  /** 字幕分离：同一父条目拆出的兄弟子条目共享，值等于父 cueId。 */
  splitGroupId?: string;
  /** 字幕分离：子条目所属父条目 cueId。 */
  splitParentCueId?: string;
  /** 字幕分离：子条目在父条目中的序号（0-based）。 */
  splitPartIndex?: number;
  /** 字幕分离：父条目拆分出的子条目总数。 */
  splitPartCount?: number;
}

export type CleanChangeKind = 'delete' | 'modify' | 'split' | 'merge';

export interface CleanChange {
  lineNum: number;
  original: string;
  processed: string;
  kind: CleanChangeKind;
  sourceCueId: string;
}

export type BlockDiffStatus = 'unchanged' | 'modified' | 'deleted' | 'split';

export interface BlockCleanDiff {
  sourceCueId: string;
  sourceIndex: number;
  timestamp: string;
  originalLines: string[];
  cleanedCues: SubtitleCue[];
  status: BlockDiffStatus;
  reasons: string[];
}

export interface CleanResult {
  cues: SubtitleCue[];
  processedContent: string;
  changes: CleanChange[];
  blockDiffs: BlockCleanDiff[];
}

interface LineSegment {
  type: 'text' | 'music';
  content: string;
  index?: number;
}

interface InternalWorkingBlock extends RawSrtBlock {
  sourceCueId: string;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const INLINE_MARKUP_REGEX = /<\/?[a-zA-Z][^<>]*>|\{\\[^}{]*\}/g;
const APOSTROPHE_CHARS = ["'", '’', '‘', '`'];
const WORD_CHAR_REGEX = /[A-Za-z0-9\u4e00-\u9fa5]/;
const EMPTY_HTML_TAG_PAIR_REGEX = /<([a-zA-Z][\w-]*)(?:\s[^<>]*)?>[ \t]*<\/\1>/gi;

interface InlineToken {
  type: 'markup' | 'text';
  value: string;
}

/**
 * 将一行拆分为 `markup | text` 令牌。仅识别合法 HTML/SRT 标签与 ASS 覆写块，
 * 孤立的 `<` / `{` 及普通正文仍归入 text，避免跨标签吞并正文。
 */
function tokenizeInlineMarkup(line: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIndex = 0;
  INLINE_MARKUP_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_MARKUP_REGEX.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: line.slice(lastIndex, match.index) });
    }
    tokens.push({ type: 'markup', value: match[0] });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < line.length) {
    tokens.push({ type: 'text', value: line.slice(lastIndex) });
  }
  return tokens;
}

function joinInlineTokens(tokens: readonly InlineToken[]): string {
  return tokens.map((token) => token.value).join('');
}

function replaceInTextTokens(
  line: string,
  replacer: (text: string) => string,
): string {
  const tokens = tokenizeInlineMarkup(line);
  for (const token of tokens) {
    if (token.type === 'text') token.value = replacer(token.value);
  }
  return joinInlineTokens(tokens);
}

/**
 * 仅对首个/末尾包含可见文本的 text 令牌套用行首/行尾短横线规则，
 * 中间文本保留空白包围短横线的既有语义，避免误删词内连字符。
 */
function removeDashSymbols(line: string): string {
  const tokens = tokenizeInlineMarkup(line);
  let firstTextIdx = -1;
  let lastTextIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === 'text' && /\S/.test(tokens[i].value)) {
      if (firstTextIdx === -1) firstTextIdx = i;
      lastTextIdx = i;
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== 'text') continue;
    let value = token.value;
    if (i === firstTextIdx) {
      value = value.replace(/^[ \t]*-+[ \t]*/, '');
    }
    if (i === lastTextIdx) {
      value = value.replace(/[ \t]*-+[ \t]*$/, '');
    }
    value = value.replace(/[ \t]+-+[ \t]+/g, ' ').replace(/--+/g, '');
    tokens[i] = { ...token, value };
  }
  return joinInlineTokens(tokens);
}

function stripEmptyHtmlTagPairs(line: string): string {
  let result = line;
  let previous: string;
  do {
    previous = result;
    result = result.replace(EMPTY_HTML_TAG_PAIR_REGEX, '');
  } while (result !== previous);
  return result;
}

/**
 * 清理首个可见 text 令牌的前导水平空白，避免剥离空标签后残留
 * `<b> Text</b>` / `{\an8} Text` 这类标签内前导空格。
 */
function trimLeadingWhitespaceOfFirstVisibleText(line: string): string {
  const tokens = tokenizeInlineMarkup(line);
  const index = tokens.findIndex(
    (token) => token.type === 'text' && /\S/.test(token.value),
  );
  if (index === -1) return line;
  tokens[index] = {
    ...tokens[index],
    value: tokens[index].value.replace(/^[ \t]+/, ''),
  };
  return joinInlineTokens(tokens);
}

/**
 * 撇号保护以“相邻可见字符”为准，跨过中间的 markup 令牌，
 * 使 `<i>don</i>'t`、`it'<i>s</i>` 不被误判为孤立引号。
 */
function removeApostrophesOutsideMarkup(line: string): string {
  const tokens = tokenizeInlineMarkup(line);
  const positions: Array<{ tokenIndex: number; charIndex: number; char: string }> = [];
  tokens.forEach((token, tokenIndex) => {
    if (token.type !== 'text') return;
    for (let charIndex = 0; charIndex < token.value.length; charIndex++) {
      positions.push({ tokenIndex, charIndex, char: token.value[charIndex] });
    }
  });

  const removable = new Set<string>();
  for (let i = 0; i < positions.length; i++) {
    const { char } = positions[i];
    if (!APOSTROPHE_CHARS.includes(char)) continue;
    const previous = positions[i - 1]?.char;
    const next = positions[i + 1]?.char;
    if (
      !previous ||
      !next ||
      !WORD_CHAR_REGEX.test(previous) ||
      !WORD_CHAR_REGEX.test(next)
    ) {
      removable.add(`${positions[i].tokenIndex}:${positions[i].charIndex}`);
    }
  }

  return tokens
    .map((token, tokenIndex) => {
      if (token.type !== 'text') return token.value;
      return token.value
        .split('')
        .map((char, charIndex) =>
          removable.has(`${tokenIndex}:${charIndex}`) ? '' : char,
        )
        .join('');
    })
    .join('');
}

function isEffectivelyEmpty(text: string): boolean {
  const stripped = text
    .replace(/<\/?[a-zA-Z][^<>]*>/g, '')
    .replace(/\{\\[^}{]*\}/g, '')
    .trim();
  if (stripped === '') return true;
  return !/[a-zA-Z\u0080-\uFFFF0-9]/.test(stripped);
}

function classifyAndSegmentLine(line: string): LineSegment[] {
  const segments: LineSegment[] = [];
  const regex = /♪[^♪]*♪/g;
  let match: RegExpExecArray | null;
  let lastEnd = 0;
  let foundPair = false;

  while ((match = regex.exec(line)) !== null) {
    foundPair = true;
    const before = line.slice(lastEnd, match.index).trim();
    if (before) segments.push({ type: 'text', content: before });
    segments.push({ type: 'music', content: match[0].trim() });
    lastEnd = regex.lastIndex;
  }

  const rest = line.slice(lastEnd).trim();
  if (foundPair) {
    if (rest) segments.push({ type: 'text', content: rest });
  } else if (line.includes('♪')) {
    if (line.trim()) segments.push({ type: 'music', content: line.trim() });
  } else if (line.trim()) {
    segments.push({ type: 'text', content: line.trim() });
  }

  return segments;
}

function splitMixedBlock(
  block: InternalWorkingBlock,
  idGenerator: IdGenerator,
): InternalWorkingBlock[] {
  if (!block.texts.some((t) => t.original.includes('♪'))) return [block];

  const flatSegments: Array<LineSegment & { index: number }> = [];
  for (const textItem of block.texts) {
    for (const seg of classifyAndSegmentLine(textItem.original)) {
      flatSegments.push({ ...seg, index: textItem.index });
    }
  }
  if (flatSegments.length === 0) return [block];

  const groups: Array<Array<LineSegment & { index: number }>> = [[flatSegments[0]]];
  for (let i = 1; i < flatSegments.length; i++) {
    const lastGroup = groups[groups.length - 1];
    if (flatSegments[i].type === lastGroup[0].type) {
      lastGroup.push(flatSegments[i]);
    } else {
      groups.push([flatSegments[i]]);
    }
  }

  if (groups.length <= 1) return [block];

  // 拆出的新块各自获得独立的新 cueId，同时记录 sourceCueId 以便前后对照与撤销
  return groups.map((g) => ({
    cueId: idGenerator(),
    sourceCueId: block.sourceCueId,
    number: block.number,
    timestamp: block.timestamp,
    texts: g.map((seg) => ({ original: seg.content, index: seg.index })),
    startLine: block.startLine,
  }));
}

/**
 * 阶段 1：导入/解析 SRT 字幕块，并一次性为每个块生成不可变内部 cueId。
 */
export function parseRawSrtForCleaner(
  content: string,
  idGenerator: IdGenerator = defaultIdGenerator,
): RawSrtBlock[] {
  const normalized = stripUtf8Bom(content);
  const lines = normalized.split(/\r?\n/);

  const blocks: RawSrtBlock[] = [];
  let currentBlock: { number: string; timestamp: string; texts: RawSrtTextItem[] } = {
    number: '',
    timestamp: '',
    texts: [],
  };
  let blockStartLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      if (currentBlock.number || currentBlock.timestamp || currentBlock.texts.length > 0) {
        blocks.push({
          cueId: idGenerator(),
          number: currentBlock.number,
          timestamp: currentBlock.timestamp,
          texts: currentBlock.texts,
          startLine: blockStartLine,
        });
        currentBlock = { number: '', timestamp: '', texts: [] };
      }
      continue;
    }

    const isNumber = /^\d+$/.test(trimmed);
    const nextLineIsTime = i + 1 < lines.length && lines[i + 1].includes('-->');

    if (!currentBlock.number && isNumber && nextLineIsTime) {
      currentBlock.number = line;
      blockStartLine = i;
    } else if (!currentBlock.timestamp && line.includes('-->')) {
      currentBlock.timestamp = line;
    } else {
      currentBlock.texts.push({ original: line, index: i });
    }
  }

  if (currentBlock.number || currentBlock.timestamp || currentBlock.texts.length > 0) {
    blocks.push({
      cueId: idGenerator(),
      number: currentBlock.number,
      timestamp: currentBlock.timestamp,
      texts: currentBlock.texts,
      startLine: blockStartLine,
    });
  }

  return blocks;
}

/**
 * 对已解析的字幕块执行听障/杂项清理，保留未拆分块的不可变 cueId，
 * 并为混排拆分产生的新块各自生成独立新 cueId，同时输出按块对齐的前后对比数据。
 */
export function cleanSubtitleBlocks(
  rawBlocks: readonly RawSrtBlock[],
  partialOptions?: Partial<CleanOptions>,
  idGenerator: IdGenerator = defaultIdGenerator,
): CleanResult {
  const options: CleanOptions = {
    ...DEFAULT_CLEAN_OPTIONS,
    ...partialOptions,
    interjections: partialOptions?.interjections
      ? [...partialOptions.interjections]
      : [...DEFAULT_CLEAN_OPTIONS.interjections],
    customSymbols: partialOptions?.customSymbols
      ? [...partialOptions.customSymbols]
      : [...DEFAULT_CLEAN_OPTIONS.customSymbols],
  };

  // 建立按原始块归集的对比追踪表
  const diffMap = new Map<string, BlockCleanDiff>();
  const diffOrder: string[] = [];

  let blocks: InternalWorkingBlock[] = rawBlocks.map((b, idx) => {
    diffOrder.push(b.cueId);
    diffMap.set(b.cueId, {
      sourceCueId: b.cueId,
      sourceIndex: idx + 1,
      timestamp: b.timestamp,
      originalLines: b.texts.map((t) => t.original),
      cleanedCues: [],
      status: 'unchanged',
      reasons: [],
    });
    return {
      cueId: b.cueId,
      sourceCueId: b.cueId,
      number: b.number,
      timestamp: b.timestamp,
      startLine: b.startLine,
      texts: b.texts.map((t) => ({ ...t })),
    };
  });

  const addReason = (sourceCueId: string, reason: string) => {
    const entry = diffMap.get(sourceCueId);
    if (entry && reason && !entry.reasons.includes(reason)) {
      entry.reasons.push(reason);
    }
  };

  const interjectionList = [
    ...new Set(options.interjections.map((w) => w.trim().toLowerCase()).filter(Boolean)),
  ];
  const interjectionRegex =
    interjectionList.length > 0
      ? new RegExp(`^(${interjectionList.map(escapeRegExp).join('|')})[.,?!\\s-]*$`, 'i')
      : null;

  const changes: CleanChange[] = [];

  // --- 阶段 1.2：删除 <i></i> 斜体标签 ---
  if (options.removeItalicTags) {
    const italicRegex = /<\/?i(\s[^>]*)?>/gi;
    for (const block of blocks) {
      for (const t of block.texts) {
        italicRegex.lastIndex = 0;
        if (italicRegex.test(t.original)) {
          italicRegex.lastIndex = 0;
          t.raw = t.original;
          t.original = t.original.replace(italicRegex, '');
          addReason(block.sourceCueId, '删除斜体标签');
        }
      }
    }
  }

  // --- 阶段 1.5：拆分对白与歌词混排块 ---
  const splitSourceIds = new Set<string>();
  if (options.splitMixedLyricLines) {
    const expandedBlocks: InternalWorkingBlock[] = [];
    for (const block of blocks) {
      const splitResult = splitMixedBlock(block, idGenerator);
      if (splitResult.length > 1) {
        splitSourceIds.add(block.sourceCueId);
        addReason(block.sourceCueId, `拆分为 ${splitResult.length} 块`);
        changes.push({
          lineNum: block.startLine + 1,
          original: `[字幕块 ${block.number.trim()}] 对白与歌词混排`,
          processed: `已拆分为 ${splitResult.length} 个独立字幕块 (沿用同一时间轴)`,
          kind: 'split',
          sourceCueId: block.sourceCueId,
        });
      }
      expandedBlocks.push(...splitResult);
    }
    blocks = expandedBlocks;
  }

  // --- 阶段 2：逐块跨行预处理 + 逐行规则处理 ---
  const processedLines: string[] = [];
  const cues: SubtitleCue[] = [];
  let newBlockNumber = 1;

  for (const block of blocks) {
    const processedTexts: string[] = [];
    let blockHasContent = false;

    let workingLines = block.texts.map((t) => t.original);
    if (options.removeBrackets || options.removeParentheses || options.removeMusicNotesBetween) {
      let blockJoined = workingLines.join('\n');
      const collapseMatch = (m: string) => '\n'.repeat((m.match(/\n/g) || []).length);
      if (options.removeBrackets) {
        blockJoined = blockJoined.replace(/\[[\s\S]*?\]/g, collapseMatch);
      }
      if (options.removeParentheses) {
        blockJoined = blockJoined.replace(/\([\s\S]*?\)/g, collapseMatch);
      }
      if (options.removeMusicNotesBetween) {
        blockJoined = blockJoined.replace(/♪[\s\S]*?♪/g, collapseMatch);
      }
      workingLines = blockJoined.split('\n');
    }

    for (let ti = 0; ti < block.texts.length; ti++) {
      const textItem = block.texts[ti];
      const originalLine = textItem.original;
      const rawLine = textItem.raw !== undefined ? textItem.raw : textItem.original;
      let currentLine = workingLines[ti];
      let reason = '';
      let shouldDeleteLine = false;
      const trimmedLine = originalLine.trim();

      if (options.removeMusicNotesLine) {
        const stripped = trimmedLine
          .replace(/<[^>]*>/g, '')
          .replace(/\{[^\}]*?\}/g, '')
          .trim();
        if (/^[♪♫♬♩♭♮♯\s\u00A0\u3000]+$/.test(stripped)) {
          shouldDeleteLine = true;
          reason = '纯音乐符号';
        }
      }

      if (!shouldDeleteLine) {
        if (
          options.removeAllCapsLine &&
          trimmedLine.length > 2 &&
          !/[a-z]/.test(trimmedLine) &&
          /[A-Z]/.test(trimmedLine)
        ) {
          shouldDeleteLine = true;
          reason = '全大写';
        } else if (
          options.removeLineWithChar &&
          options.customChar &&
          trimmedLine.includes(options.customChar)
        ) {
          shouldDeleteLine = true;
          reason = `包含'${options.customChar}'`;
        } else if (options.removeEnclosedOnlyIfAlone) {
          if (
            (options.removeBrackets && trimmedLine.startsWith('[') && trimmedLine.endsWith(']')) ||
            (options.removeParentheses && trimmedLine.startsWith('(') && trimmedLine.endsWith(')')) ||
            (options.removeBraces && /^\{[^\\]*?\}$/.test(trimmedLine))
          ) {
            shouldDeleteLine = true;
            reason = '独立括号内容';
          }
        } else if (options.speakerOnlyIfAlone && /^[A-Z\s]+[:：]\s*$/.test(trimmedLine)) {
          shouldDeleteLine = true;
          reason = '独立说话人';
        } else if (
          options.removeInterjections &&
          options.interjectionsOnlyIfAlone &&
          interjectionRegex &&
          interjectionRegex.test(trimmedLine)
        ) {
          shouldDeleteLine = true;
          reason = '感叹词';
        }
      }

      if (shouldDeleteLine) {
        addReason(block.sourceCueId, reason);
        changes.push({
          lineNum: textItem.index + 1,
          original: rawLine,
          processed: `[已删除 (规则: ${reason})]`,
          kind: 'delete',
          sourceCueId: block.sourceCueId,
        });
        continue;
      }

      if (options.removeSpeakerLabels) {
        if (!options.speakerOnlyIfAlone) {
          if (options.speakerOnlyIfUppercase) {
            currentLine = currentLine.replace(/^[A-Z\s]+[:：]\s*/, '');
          } else {
            currentLine = currentLine.replace(/^[^:：\n]+?[:：]\s*/, '');
          }
        }
      }

      if (options.removeBraces) {
        currentLine = currentLine.replace(/\{[^\\]*?\}/g, '');
      }

      if (options.removeSymbols) {
        const lineBeforeSymbols = currentLine;
        for (const symbol of options.customSymbols) {
          const escapedSymbol = escapeRegExp(symbol);
          if (symbol === '-') {
            currentLine = removeDashSymbols(currentLine);
          } else if (APOSTROPHE_CHARS.includes(symbol)) {
            currentLine = removeApostrophesOutsideMarkup(currentLine);
          } else {
            const regex = new RegExp(escapedSymbol, 'g');
            currentLine = replaceInTextTokens(currentLine, (text) =>
              text.replace(regex, ''),
            );
          }
        }
        // 仅当符号规则实际改动过包含标签的行时，才清理因此产生的空标签对
        if (currentLine !== lineBeforeSymbols && /<[a-zA-Z]/.test(currentLine)) {
          const withoutEmptyTags = stripEmptyHtmlTagPairs(currentLine);
          if (withoutEmptyTags !== currentLine) {
            currentLine = replaceInTextTokens(withoutEmptyTags, (text) =>
              text.replace(/[ \t]{2,}/g, ' '),
            );
            currentLine = trimLeadingWhitespaceOfFirstVisibleText(currentLine);
          }
        }
      }

      currentLine = currentLine.trim();

      const isLineDeleted = currentLine === '' || isEffectivelyEmpty(currentLine);
      if (rawLine.trim() !== currentLine) {
        addReason(block.sourceCueId, isLineDeleted ? '清除杂项行' : '文本清理');
        changes.push({
          lineNum: textItem.index + 1,
          original: rawLine,
          processed: isLineDeleted ? '[已删除]' : currentLine,
          kind: isLineDeleted ? 'delete' : 'modify',
          sourceCueId: block.sourceCueId,
        });
      }

      if (!isLineDeleted) {
        processedTexts.push(currentLine);
        blockHasContent = true;
      }
    }

    // --- 阶段 3：输出块 ---
    if (!blockHasContent && options.removeEmptyBlocks) {
      addReason(block.sourceCueId, '空字幕块');
      changes.push({
        lineNum: block.startLine + 1,
        original: `[字幕块 ${block.number.trim()}]`,
        processed: '[已删除 (规则: 空字幕块)]',
        kind: 'delete',
        sourceCueId: block.sourceCueId,
      });
      continue;
    }

    const assignedIndex = newBlockNumber;
    processedLines.push(String(assignedIndex));
    newBlockNumber++;

    if (block.timestamp) processedLines.push(block.timestamp);

    let outputLines: string[];
    if (blockHasContent) {
      if (options.removeLineBreaks && processedTexts.length > 1) {
        let merged: string;
        const match = processedTexts[0].match(/^<(\w+)[^>]*>(.*)<\/\1>$/);
        if (
          match &&
          processedTexts.every((line) => {
            const m = line.match(/^<(\w+)[^>]*>(.*)<\/\1>$/);
            return Boolean(m && m[1] === match[1]);
          })
        ) {
          const tagName = match[1];
          const innerTexts = processedTexts.map((line) => {
            const m = line.match(/^<\w+[^>]*>(.*)<\/\w+>$/);
            return m ? m[1] : line;
          });
          merged = `<${tagName}>${innerTexts.join(' ')}</${tagName}>`;
        } else {
          merged = processedTexts.join(' ');
        }
        processedLines.push(merged);
        outputLines = [merged];
        addReason(block.sourceCueId, '合并多行');
        changes.push({
          lineNum: block.startLine + 1,
          original: `[${processedTexts.length}行合并]`,
          processed: merged,
          kind: 'merge',
          sourceCueId: block.sourceCueId,
        });
      } else {
        processedLines.push(...processedTexts);
        outputLines = [...processedTexts];
      }
    } else {
      processedLines.push('');
      outputLines = [''];
    }

    const cueObj: SubtitleCue = {
      cueId: block.cueId,
      index: assignedIndex,
      timestamp: block.timestamp,
      lines: outputLines,
    };
    cues.push(cueObj);
    diffMap.get(block.sourceCueId)?.cleanedCues.push(cueObj);

    processedLines.push('');
  }

  // 汇总每个原始块的最终对比状态
  const blockDiffs: BlockCleanDiff[] = diffOrder.map((id) => {
    const entry = diffMap.get(id)!;
    if (entry.cleanedCues.length === 0) {
      entry.status = 'deleted';
    } else if (splitSourceIds.has(id) || entry.cleanedCues.length > 1) {
      entry.status = 'split';
    } else {
      const origTrimmed = entry.originalLines.map((l) => l.trim());
      const cleanedTrimmed = entry.cleanedCues[0].lines.map((l) => l.trim());
      const identical =
        origTrimmed.length === cleanedTrimmed.length &&
        origTrimmed.every((l, i) => l === cleanedTrimmed[i]);
      entry.status = identical ? 'unchanged' : 'modified';
    }
    return entry;
  });

  return {
    cues,
    processedContent: processedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    changes,
    blockDiffs,
  };
}

/**
 * 一步式清理辅助函数：先解析并分配 cueId，再执行清理。
 */
export function cleanSrtContent(
  content: string,
  options?: Partial<CleanOptions>,
  idGenerator: IdGenerator = defaultIdGenerator,
): CleanResult {
  const blocks = parseRawSrtForCleaner(content, idGenerator);
  return cleanSubtitleBlocks(blocks, options, idGenerator);
}

/**
 * 将结构化字幕块序列化为标准 SRT 文本（按当前顺序重新编号 1..N）。
 */
export function serializeSubtitleCues(cues: readonly SubtitleCue[]): string {
  return cues
    .map((cue, idx) => {
      const header = [String(idx + 1)];
      if (cue.timestamp) header.push(cue.timestamp);
      return [...header, ...cue.lines].join('\n');
    })
    .join('\n\n')
    .trim();
}
