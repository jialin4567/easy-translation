import { SubtitleCue } from './cleanEngine';
import {
  BUILTIN_PROPER_NOUNS,
  getBuiltinProperNouns,
  normalizeProperNounKey,
  PROPER_NOUN_LANGS,
  ProperNounLang,
} from './properNouns';

/**
 * 本地「更改大小写」纯逻辑引擎（对齐 Subtitle Edit 的 Change Casing）：
 * - normal：规范为自然句首大小写（可选择仅处理全大写/全小写条目）；
 * - fixNamesOnly：只修正专有名词、缩写与代词 I，不改动句首大小写；
 * - allUpper / allLower：整条文本转为全大写 / 全小写；
 * - 始终保护 HTML / ASS 标签与歌词符号 ♪；
 * - 无 DOM 依赖，SSR 安全，方便单元测试。
 */

export type ChangeCasingMode = 'normal' | 'fixNamesOnly' | 'allUpper' | 'allLower';

export interface ChangeCasingOptions {
  mode: ChangeCasingMode;
  /** normal 模式下仅处理「纯全大写或纯全小写」的字幕条 */
  onlyAllCapsOrLower: boolean;
  /** normal 模式下参考上一条末尾判断是否处于跨条续句 */
  respectCrossCueSentence: boolean;
  /** 自定义专有名词词表（按录入大小写整词还原，优先级高于内置词库） */
  customNames?: readonly string[];
  /** 启用的内置词典语言分组，默认全开；不传时保持旧行为。 */
  enabledDictLangs?: readonly ProperNounLang[];
}

export interface ChangeCasingPreviewItem {
  cueId: string;
  index: number;
  before: string;
  after: string;
  /** 拆分产物子段在父条中的序号（0-based）；非拆分子段为 undefined。 */
  splitPartIndex?: number;
  /** 拆分产物子段总数；非拆分子段为 undefined。 */
  splitPartCount?: number;
}

export const CASING_NAMES_STORAGE_KEY = 'subtitle_pipeline_casing_names_v1';

export const DEFAULT_CHANGE_CASING_OPTIONS: ChangeCasingOptions = {
  mode: 'normal',
  onlyAllCapsOrLower: true,
  respectCrossCueSentence: true,
  enabledDictLangs: PROPER_NOUN_LANGS,
};

export const CHANGE_CASING_MODES: ReadonlyArray<{
  value: ChangeCasingMode;
  label: string;
  hint: string;
}> = [
  {
    value: 'normal',
    label: '正常句首大小写',
    hint: '全大写 / 全小写条目规范为自然句子大小写，保留 I、专有名词与缩写',
  },
  {
    value: 'fixNamesOnly',
    label: '仅修正专有名词',
    hint: '只还原专有名词、缩写与代词 I，不改动其余大小写',
  },
  { value: 'allUpper', label: '全部大写', hint: '将所有英文字符转为大写' },
  { value: 'allLower', label: '全部小写', hint: '将所有英文字符转为小写' },
];

/**
 * 兼容导出：所有内置专有名词的规范写法（含 core / en / ja / ko）。
 * 历史调用方仍可把它当作平铺词表使用。
 */
export const BUILTIN_CASING_NAMES: readonly string[] = BUILTIN_PROPER_NOUNS.map(
  (entry) => entry.canonical,
);

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sgt', 'lt', 'capt', 'col', 'gen',
  'st', 'jr', 'sr', 'vs', 'etc',
]);

const DOTTED_ABBREVIATIONS = new Set(['a.m', 'p.m']);

const TERMINAL_PUNCTUATION = /[.!?]/;
// 仅保留左引号 / 左括号；右引号与重复项不再触发句首大写。
const OPENING_MARKS = /["“„「『（(\[]/;
// 只保护真正的 HTML / ASS 标签，避免把 `5 < 10 > 5` 之类比较符吞掉。
const PROTECTED_TOKEN_PATTERN = /<\/?[A-Za-z][^>]*>|\{[^}]*\}|♪+/g;
// 带点首字母缩写（U.S.A. / U.K. / D.C. / L.A. ...），a.m. / p.m. 等保持小写。
const DOTTED_INITIALISM_PATTERN = /(?<![A-Za-z])(?:[A-Za-z]\.){2,}/g;
const LOWERCASE_DOTTED_TOKENS = new Set(['a.m.', 'p.m.', 'e.g.', 'i.e.']);
const DOTTED_INITIALISM_TOKEN_PATTERN = /^(?:[a-z]\.)+[a-z]$/;

interface TextToken {
  protected: boolean;
  text: string;
}

function tokenizeLine(line: string): TextToken[] {
  const tokens: TextToken[] = [];
  let lastIndex = 0;
  PROTECTED_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = PROTECTED_TOKEN_PATTERN.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ protected: false, text: line.slice(lastIndex, match.index) });
    }
    tokens.push({ protected: true, text: match[0] });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < line.length) {
    tokens.push({ protected: false, text: line.slice(lastIndex) });
  }
  return tokens;
}

/** 去掉 HTML/ASS 标签与歌词符号，仅保留可见文字（用于跨条句末判断）。 */
export function stripCasingFormatting(text: string): string {
  return text.replace(PROTECTED_TOKEN_PATTERN, '').replace(/♪/g, '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CONTRACTION_SUFFIXES = new Set(['t', 're', 've', 'll', 'm', 'd']);
// 纯单词扫描：允许一个撇号所有格 / 缩约后缀，边界单独判断。
const WORD_SCAN_PATTERN = /[A-Za-z]+(?:['’][A-Za-z]+)?/g;

interface NameMatcher {
  /** 多词 / 含空格、连字符、点号、撇号的专名 */
  specialPattern: RegExp | null;
  specialCanonicalByLower: Map<string, string>;
  /** 纯单词专名，O(1) 查找 */
  wordCanonicalByLower: Map<string, string>;
}

function isSingleWordName(name: string): boolean {
  return /^[A-Za-z]+$/.test(name);
}

function escapeNameKey(key: string): string {
  // 撇号兼容直引号与弯引号，避免 `I’m` / `I'm` 两种输入行为不一致。
  return escapeRegExp(key).replace(/'/g, "['’]");
}

function buildNameMatcher(names: readonly string[]): NameMatcher {
  const specialCanonicalByLower = new Map<string, string>();
  const wordCanonicalByLower = new Map<string, string>();

  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const key = normalizeProperNounKey(name);

    if (isSingleWordName(name)) {
      if (!wordCanonicalByLower.has(key)) wordCanonicalByLower.set(key, name);
    } else if (!specialCanonicalByLower.has(key)) {
      specialCanonicalByLower.set(key, name);
    }
  }

  const specialKeys = Array.from(specialCanonicalByLower.keys()).sort(
    (a, b) => b.length - a.length,
  );

  let specialPattern: RegExp | null = null;
  if (specialKeys.length > 0) {
    const source = specialKeys
      .map(
        (key) =>
          `(?<![A-Za-z0-9'’])${escapeNameKey(key)}(?![A-Za-z0-9])(?!(?:['’](?:t|re|ve|ll|m|d)\\b))`,
      )
      .join('|');
    specialPattern = new RegExp(source, 'gi');
  }

  return { specialPattern, specialCanonicalByLower, wordCanonicalByLower };
}

function restoreWords(text: string, matcher: NameMatcher): string {
  if (matcher.wordCanonicalByLower.size === 0) return text;

  WORD_SCAN_PATTERN.lastIndex = 0;
  let result = '';
  let lastIndex = 0;
  let replaced = false;
  let match: RegExpExecArray | null;

  while ((match = WORD_SCAN_PATTERN.exec(text)) !== null) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    const before = start > 0 ? text[start - 1] : '';
    const after = end < text.length ? text[end] : '';

    // 数字 / 字母内部不匹配（14k、k4、1st），与旧正则边界保持一致。
    if (/[A-Za-z0-9'’]/.test(before) || /[A-Za-z0-9]/.test(after)) continue;

    const apostropheIndex = token.search(/['’]/);
    const base = apostropheIndex >= 0 ? token.slice(0, apostropheIndex) : token;
    const suffix = apostropheIndex >= 0 ? token.slice(apostropheIndex) : '';
    const canonical = matcher.wordCanonicalByLower.get(base.toLowerCase());
    if (!canonical) continue;

    // 非 I 代词只放行所有格 's / ’s，避免把 ren'ai / han'guk / un'altra 等
    // 外来词误拆成专名 + 后缀；I'm / I've / I'll / I'd 等缩约仍保持原行为。
    let normalizedSuffix = suffix;
    if (suffix) {
      const apostrophe = suffix[0];
      const suffixBody = suffix.slice(1).toLowerCase();
      const isPossessive = suffixBody === 's';
      const isIContraction =
        base.toLowerCase() === 'i' && CONTRACTION_SUFFIXES.has(suffixBody);
      if (!isPossessive && !isIContraction) continue;
      if (isPossessive) normalizedSuffix = `${apostrophe}s`;
    }

    result += text.slice(lastIndex, start) + canonical + normalizedSuffix;
    lastIndex = end;
    replaced = true;
  }

  if (!replaced) return text;
  return result + text.slice(lastIndex);
}

function restoreNames(text: string, matcher: NameMatcher): string {
  // 先还原纯单词，再用特殊 / 多词词表整体覆盖；
  // 这样 `min-jun` 不会先被拆成 `Min` + `Jun` 再无法复原。
  let result = restoreWords(text, matcher);

  if (matcher.specialPattern) {
    matcher.specialPattern.lastIndex = 0;
    result = result.replace(matcher.specialPattern, (matched) => {
      return (
        matcher.specialCanonicalByLower.get(normalizeProperNounKey(matched)) ?? matched
      );
    });
  }

  return result;
}

/** 还原带点首字母缩写为全大写；a.m. / p.m. / e.g. / i.e. 保持小写。 */
function restoreDottedInitialisms(text: string): string {
  DOTTED_INITIALISM_PATTERN.lastIndex = 0;
  return text.replace(DOTTED_INITIALISM_PATTERN, (matched) =>
    LOWERCASE_DOTTED_TOKENS.has(matched.toLowerCase()) ? matched.toLowerCase() : matched.toUpperCase(),
  );
}

function endsWithAbbreviation(text: string): boolean {
  const match = /([A-Za-z.]+)\.$/.exec(text);
  if (!match) return false;
  const token = match[1].toLowerCase();
  if (ABBREVIATIONS.has(token)) return true;
  if (DOTTED_ABBREVIATIONS.has(token)) return true;
  // U.S.A. / U.K. / D.C. / L.A. 等带点首字母缩写：点在缩写内部，不是句末。
  return DOTTED_INITIALISM_TOKEN_PATTERN.test(token);
}

/** 判断一段可见文本是否以完整句子终结标点收尾（会自动排除 Dr. / a.m. 等缩写点）。 */
export function endsWithSentenceTerminator(text: string): boolean {
  const trimmed = stripCasingFormatting(text).replace(/[\s"'”’)\]】」』]+$/g, '');
  if (!trimmed) return true;
  if (trimmed.endsWith('...') || trimmed.endsWith('…')) return true;

  const last = trimmed[trimmed.length - 1];
  if (!TERMINAL_PUNCTUATION.test(last)) return false;
  if (last === '.' && endsWithAbbreviation(trimmed)) return false;
  return true;
}

interface SentenceCaseState {
  text: string;
  expectUpper: boolean;
}

/** 取指定位置之前最近的可见非空白字符（用于判断冒号等上下文）。 */
function previousNonSpaceChar(text: string, fromIndex: number): string {
  for (let i = fromIndex; i >= 0; i--) {
    if (!/\s/.test(text[i])) return text[i];
  }
  return '';
}

function applySentenceCase(text: string, sentenceStart: boolean): SentenceCaseState {
  let result = '';
  let expectUpper = sentenceStart;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (expectUpper && /[A-Za-z]/.test(ch)) {
      result += ch.toUpperCase();
      expectUpper = false;
      continue;
    }

    result += ch;

    if (ch === '.' || ch === '!' || ch === '?') {
      // 词内点 / 小数点 / 域名点 / 带点缩写内部点：不当作句末。
      if (ch === '.' && next !== undefined && /[A-Za-z0-9]/.test(next)) continue;
      // 缩写点（Mr. / Dr. / a.m. / U.S.A. 等）不是句末
      if (ch === '.' && endsWithAbbreviation(result)) continue;
      expectUpper = true;
      continue;
    }
    if (ch === '…') {
      expectUpper = true;
      continue;
    }
    // 句首数字与 CJK 字符不承接大写状态，避免「30 Minutes」「100% Sure」。
    if (/[0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)) {
      expectUpper = false;
      continue;
    }
    if (OPENING_MARKS.test(ch) && !expectUpper) {
      // 仅冒号后引出的完整句子让开引号触发大写；句中普通短语引号 / 括号不强行大写。
      const prev = previousNonSpaceChar(result, result.length - 2);
      if (prev === ':') expectUpper = true;
    }
  }

  return { text: result, expectUpper };
}

/** normal 模式的过滤：至少 2 个英文字母，且全大写或全小写。 */
export function isAllCapsOrAllLower(text: string): boolean {
  const visible = stripCasingFormatting(text);
  const letters = visible.match(/[A-Za-z]/g) ?? [];
  if (letters.length < 2) return false;
  const hasUpper = letters.some((ch) => ch >= 'A' && ch <= 'Z');
  const hasLower = letters.some((ch) => ch >= 'a' && ch <= 'z');
  return !(hasUpper && hasLower);
}

export function parseCustomCasingNames(raw: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const part of raw.split(/[,，\n\r]+/)) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
    if (names.length >= 500) break;
  }
  return names;
}

export function loadCustomCasingNames(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(CASING_NAMES_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveCustomCasingNames(raw: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CASING_NAMES_STORAGE_KEY, raw);
  } catch {
    // 隐私模式或配额不足时保持内存态可用
  }
}

function transformLineToNormal(
  line: string,
  matcher: NameMatcher,
  sentenceStart: boolean,
): SentenceCaseState {
  const tokens = tokenizeLine(line);
  let result = '';
  let expectUpper = sentenceStart;

  for (const token of tokens) {
    if (token.protected) {
      result += token.text;
      continue;
    }
    const lowered = token.text.toLowerCase();
    const restored = restoreDottedInitialisms(restoreNames(lowered, matcher));
    const cased = applySentenceCase(restored, expectUpper);
    result += cased.text;
    expectUpper = cased.expectUpper;
  }

  return { text: result, expectUpper };
}

function transformLineAllCase(
  line: string,
  mode: 'allUpper' | 'allLower',
): string {
  const tokens = tokenizeLine(line);
  return tokens
    .map((token) => {
      if (token.protected) return token.text;
      return mode === 'allUpper' ? token.text.toUpperCase() : token.text.toLowerCase();
    })
    .join('');
}

/**
 * 计算单条字幕在指定选项下的新文本。
 * `sentenceStart` 仅 normal 模式使用，表示本条开头是否处于新句子。
 */
export function changeCueCasing(
  text: string,
  options: ChangeCasingOptions,
  context: { sentenceStart: boolean; matcher?: NameMatcher } = { sentenceStart: true },
): string {
  const matcher =
    context.matcher ??
    getCachedNameMatcher(options.customNames, options.enabledDictLangs);

  if (options.mode === 'allUpper' || options.mode === 'allLower') {
    return text
      .split('\n')
      .map((line) => transformLineAllCase(line, options.mode as 'allUpper' | 'allLower'))
      .join('\n');
  }

  if (options.mode === 'fixNamesOnly') {
    return text
      .split('\n')
      .map((line) =>
        tokenizeLine(line)
          .map((token) =>
            token.protected
              ? token.text
              : restoreDottedInitialisms(restoreNames(token.text, matcher)),
          )
          .join(''),
      )
      .join('\n');
  }

  if (options.onlyAllCapsOrLower && !isAllCapsOrAllLower(text)) return text;

  let expectUpper = context.sentenceStart;
  const lines = text.split('\n').map((line) => {
    // 双人对话：「- WAIT A SECOND」每行连字符后都是新的句首。
    const startsWithDialogue = /^\s*[-–—]\s*/.test(line);
    const cased = transformLineToNormal(line, matcher, startsWithDialogue || expectUpper);
    expectUpper = cased.expectUpper;
    return cased.text;
  });
  return lines.join('\n');
}

function resolveNames(
  customNames: readonly string[] | undefined,
  enabledLangs: readonly ProperNounLang[] | undefined,
): readonly string[] {
  // 自定义词表优先于内置词表，允许用户覆盖内置条目的规范大小写，
  // 也允许显式启用黑名单里的词（如 Bill / Park）。
  const builtin = getBuiltinProperNouns(enabledLangs ?? PROPER_NOUN_LANGS).map(
    (entry) => entry.canonical,
  );
  return customNames && customNames.length > 0 ? [...customNames, ...builtin] : builtin;
}

const MATCHER_CACHE_LIMIT = 24;
const matcherCache = new Map<string, NameMatcher>();

function getCachedNameMatcher(
  customNames: readonly string[] | undefined,
  enabledLangs: readonly ProperNounLang[] | undefined,
): NameMatcher {
  const langs = enabledLangs ?? PROPER_NOUN_LANGS;
  const key = `${langs.join(',')}\u0000${(customNames ?? [])
    .map((name) => name.trim())
    .filter(Boolean)
    .join('\u0001')}`;

  const cached = matcherCache.get(key);
  if (cached) return cached;

  const matcher = buildNameMatcher(resolveNames(customNames, langs));
  if (matcherCache.size >= MATCHER_CACHE_LIMIT) {
    const oldest = matcherCache.keys().next().value;
    if (oldest !== undefined) matcherCache.delete(oldest);
  }
  matcherCache.set(key, matcher);
  return matcher;
}

function resolveOptions(options: Partial<ChangeCasingOptions> | undefined): ChangeCasingOptions {
  return {
    mode: options?.mode ?? DEFAULT_CHANGE_CASING_OPTIONS.mode,
    onlyAllCapsOrLower:
      options?.onlyAllCapsOrLower ?? DEFAULT_CHANGE_CASING_OPTIONS.onlyAllCapsOrLower,
    respectCrossCueSentence:
      options?.respectCrossCueSentence ?? DEFAULT_CHANGE_CASING_OPTIONS.respectCrossCueSentence,
    customNames: options?.customNames ?? [],
    enabledDictLangs: options?.enabledDictLangs ?? PROPER_NOUN_LANGS,
  };
}

/** 仅返回文本确实发生变化的字幕条，供弹窗预览与写入覆盖层。 */
export function previewChangeCasing(
  cues: readonly SubtitleCue[],
  options: Partial<ChangeCasingOptions> = {},
): ChangeCasingPreviewItem[] {
  const resolved = resolveOptions(options);
  const matcher = getCachedNameMatcher(resolved.customNames, resolved.enabledDictLangs);
  const items: ChangeCasingPreviewItem[] = [];
  let previousVisible = '';

  for (const cue of cues) {
    const before = cue.lines.join('\n');
    const sentenceStart = resolved.respectCrossCueSentence
      ? !previousVisible || endsWithSentenceTerminator(previousVisible)
      : true;

    const after = changeCueCasing(before, resolved, { sentenceStart, matcher });
    if (after !== before) {
      items.push({
        cueId: cue.cueId,
        index: cue.index,
        before,
        after,
        splitPartIndex: cue.splitPartIndex,
        splitPartCount: cue.splitPartCount,
      });
    }

    previousVisible = stripCasingFormatting(cue.lines.join(' '));
  }

  return items;
}
