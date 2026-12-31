/**
 * 统一字幕清理与中英文标点规则引擎（纯函数）。
 *
 * 与 Rust `src-tauri/crates/subtitle-core/src/subtitle_ops.rs` 中的
 * `PunctuationMode` / `ZhPunctuationRule` / `EnPunctuationRule` /
 * `SubtitleCleanupRule` 及其 `apply_*` 函数保持 100% 语义对齐，
 * 供翻译导出、预览与后续配置持久化共用。
 */

export type PunctuationMode = 'keep_all' | 'strip_all' | 'keep_only';

export interface ZhPunctuationRule {
  mode: PunctuationMode;
  keepChars?: string;
}

export interface EnPunctuationRule {
  mode: PunctuationMode;
  keepChars?: string;
  /** 保留英文词内缩写撇号（如 don't / I'm），默认 true */
  preserveContractionApostrophe?: boolean;
  /** 顿号/逗号/分号/冒号/破折号/省略号在字母数字之间转空格，默认 true */
  replaceSeparatorsWithSpace?: boolean;
}

export interface SubtitleCleanupRule {
  stripHtmlTags?: boolean;
  stripAssTags?: boolean;
  collapseLines?: boolean;
}

const HTML_FORMAT_TAG_RE =
  /<\/?(?:i|b|u|s|em|strong|font|span|br|p|div|small|big|sub|sup|ruby|rt|rp)(?:\p{White_Space}+[^<>]*)?\p{White_Space}*\/?>/giu;
const ASS_OVERRIDE_BLOCK_RE = /\{[^{}]*\}/g;
const PROTECTED_TEXT_RE =
  /(?:\{[^{}]*\}|<\/?(?:i|b|u|s|em|strong|font|span|br|p|div|small|big|sub|sup|ruby|rt|rp)(?:\p{White_Space}+[^<>]*)?\p{White_Space}*\/?>|(?:https?:\/\/|www\.)[^\p{White_Space}<>{}'"`，。！？；：、（）【】《》「」『』…]+)/giu;
const MULTI_SPACE_RE = / {2,}/g;

const WHITE_SPACE_RE = /\p{White_Space}/u;
const ALPHABETIC_RE = /\p{Alphabetic}/u;
const ALPHANUMERIC_RE = /[\p{Alphabetic}\p{N}]/u;

function isWhitespace(ch: string): boolean {
  return WHITE_SPACE_RE.test(ch);
}

function trimUnicodeWhitespace(text: string): string {
  const chars = Array.from(text);
  let start = 0;
  let end = chars.length;
  while (start < end && isWhitespace(chars[start])) start += 1;
  while (end > start && isWhitespace(chars[end - 1])) end -= 1;
  return chars.slice(start, end).join('');
}

function collapseToSingleLine(text: string): string {
  const normalized = text.replace(/\r\n/g, ' ').replace(/[\r\n]/g, ' ');
  const collapsed = normalized.replace(MULTI_SPACE_RE, ' ');
  return trimUnicodeWhitespace(collapsed);
}

/** 应用字幕清理规则：去除 HTML/ASS 标签并按需折叠为单行。 */
export function applySubtitleCleanup(text: string, rule: SubtitleCleanupRule): string {
  if (!text) return '';
  let out = text;
  if (rule.stripHtmlTags) {
    out = out.replace(HTML_FORMAT_TAG_RE, '');
  }
  if (rule.stripAssTags) {
    out = out.replace(ASS_OVERRIDE_BLOCK_RE, '');
  }
  if (rule.collapseLines) {
    out = collapseToSingleLine(out);
  }
  return out;
}

function isAlphabetic(ch: string): boolean {
  return ALPHABETIC_RE.test(ch);
}

function isAlphanumeric(ch: string): boolean {
  return ALPHANUMERIC_RE.test(ch);
}

function isAsciiDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isAsciiPunctuation(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function mapLines(text: string, fn: (line: string) => string): string {
  if (!text) return '';
  return text
    .split('\n')
    .map((line) => fn(line.endsWith('\r') ? line.slice(0, -1) : line))
    .join('\n');
}

function lineCharsWithProtection(line: string): { chars: string[]; protected: boolean[] } {
  const chars = Array.from(line);
  const protectedMask = new Array<boolean>(chars.length).fill(false);
  if (chars.length === 0) return { chars, protected: protectedMask };

  const utf16ToChar = new Array<number>(line.length + 1).fill(0);
  let charIndex = 0;
  for (let i = 0; i < line.length; ) {
    const cp = line.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    for (let w = 0; w < width; w++) utf16ToChar[i + w] = charIndex;
    i += width;
    charIndex += 1;
  }
  utf16ToChar[line.length] = chars.length;

  PROTECTED_TEXT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROTECTED_TEXT_RE.exec(line)) !== null) {
    const start = utf16ToChar[match.index] ?? 0;
    const end = utf16ToChar[match.index + match[0].length] ?? chars.length;
    for (let i = start; i < end && i < protectedMask.length; i++) {
      protectedMask[i] = true;
    }
    if (match[0].length === 0) PROTECTED_TEXT_RE.lastIndex += 1;
  }
  PROTECTED_TEXT_RE.lastIndex = 0;
  return { chars, protected: protectedMask };
}

function collapseSpacesAndTrim(text: string): string {
  let out = '';
  let pendingSpace = false;
  for (const ch of text) {
    if (ch === ' ' || ch === '\t') {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += ' ';
      pendingSpace = false;
    }
    out += ch;
  }
  return trimUnicodeWhitespace(out);
}

function tokensToCollapsedString(tokens: Array<[string, boolean]>): string {
  const out: Array<[string, boolean]> = [];
  let pendingSpace = false;
  for (const [ch, prot] of tokens) {
    if (!prot && (ch === ' ' || ch === '\t')) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out.push([' ', false]);
      pendingSpace = false;
    }
    out.push([ch, prot]);
  }
  return out.map(([ch]) => ch).join('');
}

function isDigitFlanked(chars: string[], protectedMask: boolean[], i: number): boolean {
  const prevDigit = i > 0 && !protectedMask[i - 1] && isAsciiDigit(chars[i - 1]);
  const nextDigit =
    i + 1 < chars.length && !protectedMask[i + 1] && isAsciiDigit(chars[i + 1]);
  return prevDigit && nextDigit;
}

function isZhDigitProtectedPunct(
  chars: string[],
  protectedMask: boolean[],
  i: number,
  ch: string,
): boolean {
  return (
    (ch === '.' || ch === ',' || ch === ':' || ch === '：') &&
    isDigitFlanked(chars, protectedMask, i)
  );
}

function isEnDigitProtectedPunct(
  chars: string[],
  protectedMask: boolean[],
  i: number,
  ch: string,
): boolean {
  return (
    (ch === '.' || ch === ',' || ch === ':') && isDigitFlanked(chars, protectedMask, i)
  );
}

function zhIsVisibleContentChar(
  chars: string[],
  protectedMask: boolean[],
  i: number,
  allowed: Set<string> | null,
): boolean {
  const ch = chars[i];
  if (!zhIsAnyPunct(ch) || (allowed !== null && allowed.has(ch))) return true;
  return zhIsPausePunct(ch) && isZhDigitProtectedPunct(chars, protectedMask, i, ch);
}

function zhHasVisibleTextBefore(
  chars: string[],
  protectedMask: boolean[],
  i: number,
  allowed: Set<string> | null,
): boolean {
  let j = i;
  while (j > 0) {
    j -= 1;
    if (protectedMask[j] || isWhitespace(chars[j])) continue;
    if (zhIsVisibleContentChar(chars, protectedMask, j, allowed)) return true;
  }
  return false;
}

function zhHasVisibleTextAfter(
  chars: string[],
  protectedMask: boolean[],
  i: number,
  allowed: Set<string> | null,
): boolean {
  let j = i + 1;
  while (j < chars.length) {
    if (!protectedMask[j]) {
      const ch = chars[j];
      if (!isWhitespace(ch) && zhIsVisibleContentChar(chars, protectedMask, j, allowed)) {
        return true;
      }
    }
    j += 1;
  }
  return false;
}

const ZH_PAUSE_PUNCT = new Set(Array.from('，,、；;：:。.？?！!—–…⋯'));
const ZH_REMOVED_PUNCT = new Set(Array.from(`《》〈〉“”‘’（）()【】「」『』~～·"'`));

function zhIsPausePunct(ch: string): boolean {
  return ZH_PAUSE_PUNCT.has(ch);
}

function zhIsRemovedPunct(ch: string): boolean {
  return ZH_REMOVED_PUNCT.has(ch);
}

function zhIsAnyPunct(ch: string): boolean {
  return zhIsPausePunct(ch) || zhIsRemovedPunct(ch);
}

const ZH_DUPLICATE_COLLAPSE_RE = /[，。、；：？！]/;

function collapseZhDuplicatePunct(
  chars: string[],
  protectedMask: boolean[],
): { chars: string[]; protected: boolean[] } {
  const outChars: string[] = [];
  const outProtected: boolean[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (!protectedMask[i] && ZH_DUPLICATE_COLLAPSE_RE.test(ch)) {
      if (
        outChars.length > 0 &&
        outChars[outChars.length - 1] === ch &&
        !outProtected[outProtected.length - 1]
      ) {
        continue;
      }
    }
    outChars.push(ch);
    outProtected.push(protectedMask[i]);
  }
  return { chars: outChars, protected: outProtected };
}

function stripTrailingZhComma(
  chars: string[],
  protectedMask: boolean[],
): { chars: string[]; protected: boolean[] } {
  const outChars = chars.slice();
  const outProtected = protectedMask.slice();
  let lastNonWs = -1;
  for (let i = outChars.length - 1; i >= 0; i--) {
    if (!isWhitespace(outChars[i])) {
      lastNonWs = i;
      break;
    }
  }
  if (lastNonWs >= 0 && outChars[lastNonWs] === '，' && !outProtected[lastNonWs]) {
    outChars.splice(lastNonWs, 1);
    outProtected.splice(lastNonWs, 1);
    while (outChars.length > 0) {
      const last = outChars[outChars.length - 1];
      if (last === ' ' || last === '\t') {
        outChars.pop();
        outProtected.pop();
      } else {
        break;
      }
    }
  }
  return { chars: outChars, protected: outProtected };
}

function zhAutoNormalize(
  chars: string[],
  protectedMask: boolean[],
): { chars: string[]; protected: boolean[] } {
  const outChars = chars.slice();
  for (let i = 0; i < outChars.length; i++) {
    if (protectedMask[i]) continue;
    if (outChars[i] === '?') outChars[i] = '？';
    else if (outChars[i] === '!') outChars[i] = '！';
    else if (outChars[i] === ',') {
      if (!isDigitFlanked(outChars, protectedMask, i)) outChars[i] = '，';
    }
  }
  const collapsed = collapseZhDuplicatePunct(outChars, protectedMask);
  return stripTrailingZhComma(collapsed.chars, collapsed.protected);
}

function zhAllowedSet(rule: ZhPunctuationRule): Set<string> {
  const allowed = new Set<string>();
  for (const ch of Array.from(rule.keepChars ?? '')) {
    if (ch === ',') allowed.add('，');
    else if (ch === '?') allowed.add('？');
    else if (ch === '!') allowed.add('！');
    else allowed.add(ch);
  }
  return allowed;
}

function zhStripAllLine(chars: string[], protectedMask: boolean[]): string {
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (protectedMask[i] || !zhIsAnyPunct(ch)) {
      out += ch;
      continue;
    }
    if (zhIsPausePunct(ch)) {
      if (isZhDigitProtectedPunct(chars, protectedMask, i, ch)) {
        out += ch;
      } else if (
        zhHasVisibleTextBefore(chars, protectedMask, i, null) &&
        zhHasVisibleTextAfter(chars, protectedMask, i, null)
      ) {
        out += ' ';
      }
    }
  }
  return collapseSpacesAndTrim(out);
}

function zhKeepOnlyLine(
  chars: string[],
  protectedMask: boolean[],
  allowed: Set<string>,
): string {
  const outChars: string[] = [];
  const outProtected: boolean[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (protectedMask[i]) {
      outChars.push(ch);
      outProtected.push(true);
      continue;
    }
    if (!zhIsAnyPunct(ch)) {
      outChars.push(ch);
      outProtected.push(false);
      continue;
    }
    if (allowed.has(ch)) {
      outChars.push(ch);
      outProtected.push(false);
      continue;
    }
    if (isZhDigitProtectedPunct(chars, protectedMask, i, ch)) {
      outChars.push(ch);
      outProtected.push(false);
      continue;
    }
    if (
      zhIsPausePunct(ch) &&
      zhHasVisibleTextBefore(chars, protectedMask, i, allowed) &&
      zhHasVisibleTextAfter(chars, protectedMask, i, allowed)
    ) {
      outChars.push(' ');
      outProtected.push(false);
    }
  }
  const collapsed = collapseZhDuplicatePunct(outChars, outProtected);
  const stripped = stripTrailingZhComma(collapsed.chars, collapsed.protected);
  return collapseSpacesAndTrim(stripped.chars.join(''));
}

/** 应用中文标点规则（逐行处理并保留换行符）。 */
export function applyZhPunctuationRule(text: string, rule: ZhPunctuationRule): string {
  if (!text) return '';
  const allowed = rule.mode === 'keep_only' ? zhAllowedSet(rule) : null;
  return mapLines(text, (line) => {
    const { chars, protected: protectedMask } = lineCharsWithProtection(line);
    const normalized = zhAutoNormalize(chars, protectedMask);
    switch (rule.mode) {
      case 'keep_all':
        return normalized.chars.join('');
      case 'strip_all':
        return zhStripAllLine(normalized.chars, normalized.protected);
      case 'keep_only':
        return zhKeepOnlyLine(
          normalized.chars,
          normalized.protected,
          allowed ?? new Set<string>(),
        );
    }
  });
}

const EN_EXTRA_PUNCT = new Set(Array.from('，。、；：？！“”‘’《》〈〉（）【】「」『』—–…⋯·～'));

function enIsPunctuation(ch: string): boolean {
  return isAsciiPunctuation(ch) || EN_EXTRA_PUNCT.has(ch);
}

function enPrevUnprotectedChar(
  chars: string[],
  protectedMask: boolean[],
  index: number,
): string | null {
  let j = index;
  while (j > 0) {
    j -= 1;
    if (protectedMask[j]) continue;
    return chars[j];
  }
  return null;
}

function enNextUnprotectedChar(
  chars: string[],
  protectedMask: boolean[],
  index: number,
): string | null {
  let j = index + 1;
  while (j < chars.length) {
    if (!protectedMask[j]) return chars[j];
    j += 1;
  }
  return null;
}

function enIsContractionApostrophe(
  chars: string[],
  protectedMask: boolean[],
  i: number,
): boolean {
  const prevAlpha = i > 0 && !protectedMask[i - 1] && isAlphabetic(chars[i - 1]);
  const nextAlpha =
    i + 1 < chars.length && !protectedMask[i + 1] && isAlphabetic(chars[i + 1]);
  return prevAlpha && nextAlpha;
}

function enMatchSeparatorUnit(
  chars: string[],
  protectedMask: boolean[],
  i: number,
): number | null {
  const ch = chars[i];
  if (ch === '-' && i + 1 < chars.length && !protectedMask[i + 1] && chars[i + 1] === '-') {
    let len = 2;
    while (i + len < chars.length && !protectedMask[i + len] && chars[i + len] === '-') len += 1;
    return len;
  }
  if (ch === '.' && i + 1 < chars.length && !protectedMask[i + 1] && chars[i + 1] === '.') {
    let len = 2;
    while (i + len < chars.length && !protectedMask[i + len] && chars[i + len] === '.') len += 1;
    return len;
  }
  if (ch === '—' || ch === '–' || ch === '…') {
    let len = 1;
    while (i + len < chars.length && !protectedMask[i + len] && chars[i + len] === ch) len += 1;
    return len;
  }
  return null;
}

function enSeparatorFlankedByAlnum(
  chars: string[],
  protectedMask: boolean[],
  start: number,
  endExclusive: number,
): boolean {
  const prev = enPrevUnprotectedChar(chars, protectedMask, start);
  const next = enNextUnprotectedChar(chars, protectedMask, endExclusive - 1);
  return (
    prev !== null &&
    isAlphanumeric(prev) &&
    next !== null &&
    isAlphanumeric(next)
  );
}

function enPushToken(
  out: Array<[string, boolean]>,
  ch: string,
  prot: boolean,
  replaceSeparatorsWithSpace: boolean,
): void {
  if (!prot && replaceSeparatorsWithSpace && (ch === '!' || ch === '?')) {
    while (out.length > 0) {
      const [prev, prevProt] = out[out.length - 1];
      if (!prevProt && (prev === ' ' || prev === '\t')) {
        out.pop();
      } else {
        break;
      }
    }
  }
  out.push([ch, prot]);
}

function enKeepAllLine(
  chars: string[],
  protectedMask: boolean[],
  replaceSeparatorsWithSpace: boolean,
): string {
  const out: Array<[string, boolean]> = [];
  for (let i = 0; i < chars.length; i++) {
    enPushToken(out, chars[i], protectedMask[i], replaceSeparatorsWithSpace);
  }
  return tokensToCollapsedString(out);
}

function enApplyStrictLine(
  chars: string[],
  protectedMask: boolean[],
  allowed: Set<string>,
  preserveContractionApostrophe: boolean,
  replaceSeparatorsWithSpace: boolean,
): string {
  const out: Array<[string, boolean]> = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (protectedMask[i]) {
      enPushToken(out, ch, true, replaceSeparatorsWithSpace);
      i += 1;
      continue;
    }
    if (isWhitespace(ch)) {
      enPushToken(out, ch, false, replaceSeparatorsWithSpace);
      i += 1;
      continue;
    }
    if (
      (ch === "'" || ch === '’') &&
      preserveContractionApostrophe &&
      enIsContractionApostrophe(chars, protectedMask, i)
    ) {
      enPushToken(out, ch, false, replaceSeparatorsWithSpace);
      i += 1;
      continue;
    }
    if (allowed.has(ch)) {
      enPushToken(out, ch, false, replaceSeparatorsWithSpace);
      i += 1;
      continue;
    }
    if (isEnDigitProtectedPunct(chars, protectedMask, i, ch)) {
      enPushToken(out, ch, false, replaceSeparatorsWithSpace);
      i += 1;
      continue;
    }
    const unitLen = enMatchSeparatorUnit(chars, protectedMask, i);
    if (unitLen !== null) {
      if (
        replaceSeparatorsWithSpace &&
        enSeparatorFlankedByAlnum(chars, protectedMask, i, i + unitLen)
      ) {
        enPushToken(out, ' ', false, replaceSeparatorsWithSpace);
      }
      i += unitLen;
      continue;
    }
    if (ch === ',' || ch === ';' || ch === ':') {
      if (
        replaceSeparatorsWithSpace &&
        enSeparatorFlankedByAlnum(chars, protectedMask, i, i + 1)
      ) {
        enPushToken(out, ' ', false, replaceSeparatorsWithSpace);
      }
      i += 1;
      continue;
    }
    if (enIsPunctuation(ch)) {
      i += 1;
      continue;
    }
    enPushToken(out, ch, false, replaceSeparatorsWithSpace);
    i += 1;
  }
  return tokensToCollapsedString(out);
}

/** 应用英文/外语标点规则（逐行处理并保留换行符）。 */
export function applyEnPunctuationRule(text: string, rule: EnPunctuationRule): string {
  if (!text) return '';
  const preserveContractionApostrophe = rule.preserveContractionApostrophe !== false;
  const replaceSeparatorsWithSpace = rule.replaceSeparatorsWithSpace !== false;
  const allowed =
    rule.mode === 'keep_all'
      ? null
      : rule.mode === 'strip_all'
        ? new Set<string>()
        : new Set<string>(Array.from(rule.keepChars ?? ''));

  return mapLines(text, (line) => {
    const { chars, protected: protectedMask } = lineCharsWithProtection(line);
    if (rule.mode === 'keep_all') {
      return enKeepAllLine(chars, protectedMask, replaceSeparatorsWithSpace);
    }
    return enApplyStrictLine(
      chars,
      protectedMask,
      allowed ?? new Set<string>(),
      preserveContractionApostrophe,
      replaceSeparatorsWithSpace,
    );
  });
}
