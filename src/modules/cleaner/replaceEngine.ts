import { createId } from '@/lib/id';
import { SubtitleCue } from './cleanEngine';
import {
  buildManualOverride,
  ManualOverridesMap,
  normalizeCueLines,
  sameManualOverride,
} from './manualOverrides';

/** 与手动覆盖层一致的字幕行规范化：逐行 trim 并丢弃空行。 */
export { normalizeCueLines };

/**
 * 查找替换引擎（纯函数，无 DOM 依赖）：
 * - 单条查找替换与批量规则集共用同一套规则结构与执行顺序；
 * - 规则按数组顺序依次作用于同一条字幕文本；
 * - 非法正则只返回错误信息，绝不 throw，避免输入 `(` 时整页崩溃；
 * - 全词匹配采用「匹配后边界校验」，因此普通文本、标点与 CJK 均可复用同一套判定。
 */

/**
 * 兼容旧数据的模式字段：
 * - `plain`：字面量，默认不区分大小写；
 * - `caseSensitive`：字面量且区分大小写（旧版等价于 `plain + caseSensitive: true`）；
 * - `regex`：正则表达式，默认区分大小写。
 *
 * @deprecated 新代码请使用 `mode: 'plain' | 'regex'` 并显式传 `caseSensitive`。
 */
export type ReplaceMode = 'plain' | 'caseSensitive' | 'regex';

export interface ReplaceRule {
  id: string;
  enabled: boolean;
  find: string;
  replace: string;
  mode: ReplaceMode;
  /** 旧的备注字段，保留以兼容历史数据与现有 UI。 */
  note: string;
  /** 全词匹配；默认 false。 */
  wholeWord?: boolean;
  /** 显式大小写策略；缺省时按 mode 推断（plain 不区分，caseSensitive/regex 区分）。 */
  caseSensitive?: boolean;
  /** 规则描述（新字段），旧数据可回退到 `note`。 */
  description?: string;
}

export interface ReplaceRuleGroup {
  id: string;
  name: string;
  enabled: boolean;
  rules: ReplaceRule[];
}

export interface CompiledReplaceRule {
  re: RegExp | null;
  error?: string;
}

export type ReplaceDiffKind = 'equal' | 'removed' | 'added';

export interface ReplaceDiffSegment {
  type: ReplaceDiffKind;
  text: string;
}

export interface ReplacePreviewItem {
  cueId: string;
  index: number;
  before: string;
  after: string;
  hitRuleIds: string[];
  hitCount: number;
  /** 行内高亮片段（equal / removed / added）。 */
  diff: ReplaceDiffSegment[];
  /** 该字幕内实际发生变化的行数。 */
  changedLineCount: number;
  /** 拆分产物子段在父条中的序号（0-based）；非拆分子段为 undefined。 */
  splitPartIndex?: number;
  /** 拆分产物子段总数；非拆分子段为 undefined。 */
  splitPartCount?: number;
}

export interface ReplacePreviewStats {
  /** 受影响字幕条数。 */
  cueCount: number;
  /** 受影响行数（按字幕内物理行累计）。 */
  lineCount: number;
  /** 总替换次数。 */
  replacementCount: number;
}

export interface ReplacePreviewResult {
  items: ReplacePreviewItem[];
  stats: ReplacePreviewStats;
}

/** 单条查找导航命中的位点。 */
export interface ReplaceMatch {
  cueId: string;
  cueIndex: number;
  /** 同一字幕内的第几个命中（从 0 开始，按位点升序）。 */
  occurrenceIndex: number;
  /** 命中在该字幕文本（多行以 \n 连接）中的起始偏移。 */
  start: number;
  /** 命中结束偏移（不含）。 */
  end: number;
  /** 命中所在的物理行号（从 0 开始）。 */
  lineIndex: number;
  matchedText: string;
  ruleId: string;
}

export interface ReplaceMatchStats {
  /** 总命中数。 */
  matchCount: number;
  /** 受影响字幕条数。 */
  cueCount: number;
  /** 受影响行数。 */
  lineCount: number;
}

/** 查找游标：定位「当前位置」以计算下一处 / 上一处。 */
export interface ReplaceCursor {
  cueId: string;
  start: number;
}

export interface SingleReplaceResult {
  cueId: string;
  before: string;
  after: string;
  /** 替换后光标位置（同一字幕文本内的字符偏移），可直接用于查找下一处。 */
  caret: number;
  replacementText: string;
  match: ReplaceMatch;
}

export interface ReplaceAllResult {
  /** 仅包含确实发生变化的 cueId -> 新文本。 */
  edits: Record<string, string>;
  stats: ReplaceMatchStats;
}

export interface ReplaceRuleFilter {
  /** 关键词，匹配 find / replace / note / description（不区分大小写）。 */
  keyword?: string;
  mode?: ReplaceMode | 'all';
  enabled?: boolean | 'all';
}

export interface ReplaceRuleStore {
  version: number;
  rules: ReplaceRule[];
}

export interface ReplaceRuleGroupStore {
  version: number;
  groups: ReplaceRuleGroup[];
}

export interface ReplaceRuleGroupsExportPayload {
  app: typeof REPLACE_GROUP_EXPORT_APP_ID;
  kind: typeof REPLACE_GROUP_EXPORT_KIND;
  version: number;
  exportedAt: string;
  groups: ReplaceRuleGroup[];
}

export type ImportReplaceRuleGroupsResult =
  | {
      ok: true;
      /** 已有分组 + 导入后的合并结果（导入分组追加在末尾）。 */
      groups: ReplaceRuleGroup[];
      importedGroupCount: number;
      importedRuleCount: number;
      skippedRuleCount: number;
      renamedGroupCount: number;
    }
  | { ok: false; error: string };

export const REPLACE_RULES_STORAGE_KEY = 'subtitle_pipeline_replace_rules_v1';
export const REPLACE_RULE_GROUPS_STORAGE_KEY = 'subtitle_pipeline_replace_rule_groups_v1';
export const REPLACE_RULES_VERSION = 1;
export const REPLACE_RULE_GROUPS_VERSION = 1;
export const MAX_REPLACE_RULES = 200;
export const MAX_REPLACE_GROUPS = 20;
export const DEFAULT_REPLACE_GROUP_ID = 'replace-default-group';
export const DEFAULT_REPLACE_GROUP_NAME = '默认规则组';
export const REPLACE_GROUP_EXPORT_APP_ID = 'subtitle-pipeline' as const;
export const REPLACE_GROUP_EXPORT_KIND = 'replace-rule-groups' as const;

const MAX_FIND_LENGTH = 500;
const MAX_REPLACE_LENGTH = 1000;
const MAX_NOTE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 300;
const MAX_GROUP_NAME_LENGTH = 80;
const MAX_GROUP_ID_LENGTH = 80;
const MAX_RULE_ID_LENGTH = 80;
const MAX_MATCHES_PER_RULE = 2000;
const REPLACE_MODES: readonly ReplaceMode[] = ['plain', 'caseSensitive', 'regex'];
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 有效大小写策略：显式字段优先，缺省时按旧 mode 推断。 */
export function isRuleCaseSensitive(rule: ReplaceRule): boolean {
  if (typeof rule.caseSensitive === 'boolean') return rule.caseSensitive;
  return rule.mode !== 'plain';
}

/** 规则描述：新字段优先，回退到旧备注。 */
export function getRuleDescription(rule: ReplaceRule): string {
  return rule.description ?? rule.note;
}

/**
 * 编译单条规则（不内置全词边界，边界在匹配后逐条校验）。
 * find 为空时返回 `{ re: null }`（视为无操作），非法正则返回 `{ re: null, error }`。
 */
export function compileRule(rule: ReplaceRule): CompiledReplaceRule {
  if (!rule.find) return { re: null };
  if (rule.mode === 'regex') {
    const risky = detectCatastrophicBacktracking(rule.find);
    if (risky) {
      return {
        re: null,
        error: `正则可能存在灾难性回溯（嵌套量词 ${risky}），请简化后重试`,
      };
    }
  }
  try {
    const flags = isRuleCaseSensitive(rule) ? 'g' : 'gi';
    const source = rule.mode === 'regex' ? rule.find : escapeRegExp(rule.find);
    return { re: new RegExp(source, flags) };
  } catch (error) {
    return {
      re: null,
      error: error instanceof Error ? error.message : '正则表达式无效',
    };
  }
}

/**
 * 静态检测典型的灾难性回溯写法：被无界量词修饰的分组内部又含无界量词。
 * 覆盖 `(a+)+`、`(.*)*`、`(\w+){2,}` 等；分组内部与字符类会被正确跳过，
 * 有界量词（如 `(\d{1,3}\.){3}` 或 `(a+){2}`）不会被误判。
 */
function detectCatastrophicBacktracking(source: string): string | null {
  type GroupState = { hasInnerQuantifier: boolean };
  const stack: GroupState[] = [];
  let inClass = false;

  const isUnbounded = (quantifier: string): boolean =>
    quantifier === '+' || quantifier === '*' || /^\{\d+,\}$/.test(quantifier);

  const readQuantifierAt = (index: number): string => {
    const char = source[index];
    if (char === '+' || char === '*') return char;
    if (char !== '{') return '';
    const end = source.indexOf('}', index);
    if (end <= index + 1) return '';
    const body = source.slice(index + 1, end);
    if (!/^\d+(,\d*)?$/.test(body)) return '';
    return source.slice(index, end + 1);
  };

  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') {
      inClass = true;
      continue;
    }
    if (char === '(') {
      stack.push({ hasInnerQuantifier: false });
      continue;
    }
    if (char === ')') {
      const group = stack.pop();
      if (!group) continue;
      const outer = readQuantifierAt(i + 1);
      if (outer && group.hasInnerQuantifier && isUnbounded(outer)) {
        return outer;
      }
      // 分组本身被无界量词修饰时，它对父分组而言也是一个「量词化原子」；
      // 内层已有无界量词时同样向上传播，从而识别多层级嵌套。
      if (group.hasInnerQuantifier || (outer && isUnbounded(outer))) {
        const parent = stack[stack.length - 1];
        if (parent) parent.hasInnerQuantifier = true;
      }
      // 跳过已处理的外层量词，避免再次扫描造成重复计数或误判。
      if (outer) i += outer.length;
      continue;
    }
    const quantifier = readQuantifierAt(i);
    if (!quantifier) continue;
    if (isUnbounded(quantifier)) {
      const current = stack[stack.length - 1];
      if (current) current.hasInnerQuantifier = true;
    }
    i += quantifier.length - 1;
  }
  return null;
}


function charAt(text: string, index: number): string {
  return index >= 0 && index < text.length ? text[index] : '';
}

function isWordChar(char: string): boolean {
  return char.length > 0 && WORD_CHAR_RE.test(char);
}

/**
 * 全词边界判定：
 * - 仅当命中首/尾字符本身是「词字符」（Unicode 字母 / 数字 / 下划线，含 CJK）时才检查相邻字符；
 * - 因此以标点（如 `...`）开头或结尾的查找词不会被误判；
 * - CJK 视为词字符，`苹果` 不会命中 `青苹果` 的内部。
 */
export function isWholeWordMatch(text: string, start: number, end: number): boolean {
  const first = charAt(text, start);
  const last = charAt(text, end - 1);
  if (isWordChar(first) && isWordChar(charAt(text, start - 1))) return false;
  if (isWordChar(last) && isWordChar(charAt(text, end))) return false;
  return true;
}

function collectMatchesForRule(
  text: string,
  rule: ReplaceRule,
  re: RegExp,
): RegExpExecArray[] {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const global = new RegExp(re.source, flags);
  const found: RegExpExecArray[] = [];
  let match: RegExpExecArray | null;
  while ((match = global.exec(text)) !== null) {
    if (match[0].length === 0) {
      // 忽略零宽命中并手动前进，避免死循环。
      global.lastIndex += 1;
      continue;
    }
    if (
      rule.wholeWord &&
      !isWholeWordMatch(text, match.index, match.index + match[0].length)
    ) {
      continue;
    }
    found.push(match);
    if (found.length >= MAX_MATCHES_PER_RULE) break;
  }
  return found;
}

const EXPAND_TOKEN_RE = /\$(\$|&|`|'|<([^>]+)>|\d{1,2})/g;

function expandRegexReplacement(
  template: string,
  match: RegExpExecArray,
  text: string,
): string {
  const groupCount = match.length - 1;
  return template.replace(
    EXPAND_TOKEN_RE,
    (whole: string, token: string, name?: string) => {
      if (token === '$') return '$';
      if (token === '&') return match[0];
      if (token === '`') return text.slice(0, match.index);
      if (token === "'") return text.slice(match.index + match[0].length);
      if (token.startsWith('<')) {
        const key = name ?? token.slice(1, -1);
        return match.groups?.[key] ?? '';
      }
      const index = Number(token);
      if (index === 0) return whole;
      if (token.length === 2 && index > groupCount) {
        const single = Number(token[0]);
        if (single >= 1 && single <= groupCount) {
          return `${match[single] ?? ''}${token[1]}`;
        }
        return whole;
      }
      return index <= groupCount ? (match[index] ?? '') : whole;
    },
  );
}

function buildReplacement(rule: ReplaceRule, match: RegExpExecArray, text: string): string {
  // 正则模式允许 $1 / $& 回溯引用；普通模式按字面量替换，避免 $ 被误解析。
  if (rule.mode === 'regex') return expandRegexReplacement(rule.replace, match, text);
  return rule.replace;
}

function applyRuleToText(
  text: string,
  rule: ReplaceRule,
  re: RegExp,
): { text: string; count: number } {
  const matches = collectMatchesForRule(text, rule, re);
  if (matches.length === 0) return { text, count: 0 };

  let output = '';
  let last = 0;
  for (const match of matches) {
    output += text.slice(last, match.index);
    output += buildReplacement(rule, match, text);
    last = match.index + match[0].length;
  }
  output += text.slice(last);
  return { text: output, count: matches.length };
}

function tokenizeForDiff(text: string): string[] {
  return text.match(/[A-Za-z0-9]+|\s+|[^\sA-Za-z0-9]/g) ?? [];
}

/** 行内 Diff：equal / removed / added，供批量替换预览高亮使用。 */
export function computeReplaceDiff(before: string, after: string): ReplaceDiffSegment[] {
  if (before === after) return before ? [{ type: 'equal', text: before }] : [];
  const a = tokenizeForDiff(before);
  const b = tokenizeForDiff(after);

  if (a.length * b.length > 250_000) {
    return [
      { type: 'removed', text: before },
      { type: 'added', text: after },
    ];
  }

  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const segments: ReplaceDiffSegment[] = [];
  const push = (type: ReplaceDiffKind, text: string) => {
    if (!text) return;
    const last = segments[segments.length - 1];
    if (last && last.type === type) last.text += text;
    else segments.push({ type, text });
  };

  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push('equal', a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push('removed', a[i]);
      i++;
    } else {
      push('added', b[j]);
      j++;
    }
  }
  while (i < a.length) push('removed', a[i++]);
  while (j < b.length) push('added', b[j++]);
  return segments;
}

function countChangedLines(before: string, after: string): number {
  const a = before.split('\n');
  const b = after.split('\n');
  let count = 0;
  const total = Math.max(a.length, b.length);
  for (let i = 0; i < total; i++) {
    if (a[i] !== b[i]) count++;
  }
  return count;
}

interface ExecutableRule {
  rule: ReplaceRule;
  re: RegExp;
}

function compileExecutableRules(rules: readonly ReplaceRule[]): ExecutableRule[] {
  const executable: ExecutableRule[] = [];
  for (const rule of rules) {
    if (!rule.enabled || rule.find.length === 0) continue;
    const compiled = compileRule(rule);
    if (!compiled.re) continue;
    executable.push({ rule, re: compiled.re });
  }
  return executable;
}

/** 详细版批量预览：附带行内 Diff 与统计信息。 */
export function previewReplaceDetailed(
  cues: readonly SubtitleCue[],
  rules: readonly ReplaceRule[],
): ReplacePreviewResult {
  const executable = compileExecutableRules(rules);
  const items: ReplacePreviewItem[] = [];
  let replacementCount = 0;
  let lineCount = 0;

  if (executable.length === 0) {
    return { items, stats: { cueCount: 0, lineCount: 0, replacementCount: 0 } };
  }

  for (const cue of cues) {
    const before = cue.lines.join('\n');
    let current = before;
    const hitRuleIds: string[] = [];
    let hitCount = 0;

    for (const { rule, re } of executable) {
      const applied = applyRuleToText(current, rule, re);
      if (applied.count === 0 || applied.text === current) continue;
      hitRuleIds.push(rule.id);
      hitCount += applied.count;
      current = applied.text;
    }

    if (current === before) continue;

    // 替换后仅剩空白的结果无法作为字幕保存（会把整条删掉），预览阶段直接排除。
    if (normalizeCueLines(current.split(/\r?\n/)).length === 0) continue;

    const changedLineCount = countChangedLines(before, current);
    replacementCount += hitCount;
    lineCount += changedLineCount;
    items.push({
      cueId: cue.cueId,
      index: cue.index,
      before,
      after: current,
      hitRuleIds,
      hitCount,
      diff: computeReplaceDiff(before, current),
      changedLineCount,
      splitPartIndex: cue.splitPartIndex,
      splitPartCount: cue.splitPartCount,
    });
  }

  return {
    items,
    stats: { cueCount: items.length, lineCount, replacementCount },
  };
}

/** 兼容既有 UI：返回预览条目数组。 */
export function previewReplace(
  cues: readonly SubtitleCue[],
  rules: readonly ReplaceRule[],
): ReplacePreviewItem[] {
  return previewReplaceDetailed(cues, rules).items;
}

/** 仅执行启用分组中的启用规则，返回同样的预览条目。 */
export function previewReplaceGroups(
  cues: readonly SubtitleCue[],
  groups: readonly ReplaceRuleGroup[],
): ReplacePreviewItem[] {
  return previewReplaceDetailed(cues, flattenReplaceGroupRules(groups, true)).items;
}

/** 详细版分组预览：附带统计信息。 */
export function previewReplaceGroupsDetailed(
  cues: readonly SubtitleCue[],
  groups: readonly ReplaceRuleGroup[],
): ReplacePreviewResult {
  return previewReplaceDetailed(cues, flattenReplaceGroupRules(groups, true));
}

/** 展平分组内规则；onlyEnabledGroups 为 true 时跳过已停用的分组。 */
export function flattenReplaceGroupRules(
  groups: readonly ReplaceRuleGroup[],
  onlyEnabledGroups = false,
): ReplaceRule[] {
  const rules: ReplaceRule[] = [];
  for (const group of groups) {
    if (onlyEnabledGroups && !group.enabled) continue;
    rules.push(...group.rules);
  }
  return rules;
}

function computeLineIndex(text: string, start: number): number {
  let line = 0;
  for (let i = 0; i < start && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

/**
 * 收集全部命中位点（规则之间独立作用于原始字幕文本，不做规则链式改写）。
 * 返回顺序：按字幕顺序，同一字幕内按位点升序。
 */
export function collectReplaceMatches(
  cues: readonly SubtitleCue[],
  rules: readonly ReplaceRule[],
): ReplaceMatch[] {
  const executable = compileExecutableRules(rules);
  if (executable.length === 0) return [];

  const matches: ReplaceMatch[] = [];
  for (const cue of cues) {
    const text = cue.lines.join('\n');
    const cueMatches: Omit<ReplaceMatch, 'occurrenceIndex'>[] = [];

    for (const { rule, re } of executable) {
      for (const match of collectMatchesForRule(text, rule, re)) {
        cueMatches.push({
          cueId: cue.cueId,
          cueIndex: cue.index,
          start: match.index,
          end: match.index + match[0].length,
          lineIndex: computeLineIndex(text, match.index),
          matchedText: match[0],
          ruleId: rule.id,
        });
      }
    }

    cueMatches.sort(
      (a, b) => a.start - b.start || a.end - b.end || a.ruleId.localeCompare(b.ruleId),
    );
    cueMatches.forEach((item, occurrenceIndex) => {
      matches.push({ ...item, occurrenceIndex });
    });
  }
  return matches;
}

export function summarizeReplaceMatches(
  matches: readonly ReplaceMatch[],
): ReplaceMatchStats {
  const cues = new Set<string>();
  const lines = new Set<string>();
  for (const match of matches) {
    cues.add(match.cueId);
    lines.add(`${match.cueId}:${match.lineIndex}`);
  }
  return { matchCount: matches.length, cueCount: cues.size, lineCount: lines.size };
}

/** 查找下一处（循环）。cursor 为空时返回第一处。 */
export function findNextMatch(
  matches: readonly ReplaceMatch[],
  cursor?: ReplaceCursor | null,
): ReplaceMatch | null {
  if (matches.length === 0) return null;
  if (!cursor) return matches[0];

  const exact = matches.findIndex(
    (match) => match.cueId === cursor.cueId && match.start === cursor.start,
  );
  if (exact >= 0) return matches[(exact + 1) % matches.length];

  const after = matches.find(
    (match) => match.cueId === cursor.cueId && match.start >= cursor.start,
  );
  return after ?? matches[0];
}

/** 查找上一处（循环）。 */
export function findPreviousMatch(
  matches: readonly ReplaceMatch[],
  cursor?: ReplaceCursor | null,
): ReplaceMatch | null {
  if (matches.length === 0) return null;
  if (!cursor) return matches[matches.length - 1];

  const exact = matches.findIndex(
    (match) => match.cueId === cursor.cueId && match.start === cursor.start,
  );
  if (exact >= 0) return matches[(exact - 1 + matches.length) % matches.length];

  const before = [...matches]
    .reverse()
    .find((match) => match.cueId === cursor.cueId && match.start <= cursor.start);
  return before ?? matches[matches.length - 1];
}

/** 仅替换指定位置的单个命中；位置失效时返回 null。 */
export function replaceSingleMatch(
  cues: readonly SubtitleCue[],
  rule: ReplaceRule,
  target: { cueId: string; start: number },
): SingleReplaceResult | null {
  const cue = cues.find((item) => item.cueId === target.cueId);
  if (!cue) return null;
  const compiled = compileRule(rule);
  if (!compiled.re) return null;

  const text = cue.lines.join('\n');
  const match = collectMatchesForRule(text, rule, compiled.re).find(
    (item) => item.index === target.start,
  );
  if (!match) return null;

  const replacementText = buildReplacement(rule, match, text);
  const after =
    text.slice(0, match.index) + replacementText + text.slice(match.index + match[0].length);
  const replaceMatch: ReplaceMatch = {
    cueId: cue.cueId,
    cueIndex: cue.index,
    occurrenceIndex: 0,
    start: match.index,
    end: match.index + match[0].length,
    lineIndex: computeLineIndex(text, match.index),
    matchedText: match[0],
    ruleId: rule.id,
  };

  return {
    cueId: cue.cueId,
    before: text,
    after,
    caret: match.index + replacementText.length,
    replacementText,
    match: replaceMatch,
  };
}

/**
 * 全部替换单条规则。
 * 空白结果（整条删空）会被忽略，避免直接删掉字幕。
 */
export function replaceAllMatches(
  cues: readonly SubtitleCue[],
  rule: ReplaceRule,
): ReplaceAllResult {
  const edits: Record<string, string> = {};
  const compiled = compileRule(rule);
  if (!compiled.re) {
    return { edits, stats: { matchCount: 0, cueCount: 0, lineCount: 0 } };
  }

  let matchCount = 0;
  let cueCount = 0;
  let lineCount = 0;
  for (const cue of cues) {
    const before = cue.lines.join('\n');
    const applied = applyRuleToText(before, rule, compiled.re);
    if (applied.count === 0 || applied.text === before) continue;
    if (normalizeCueLines(applied.text.split(/\r?\n/)).length === 0) continue;

    edits[cue.cueId] = applied.text;
    matchCount += applied.count;
    cueCount++;
    lineCount += countChangedLines(before, applied.text);
  }

  return { edits, stats: { matchCount, cueCount, lineCount } };
}

/** 从预览结果中提取已勾选项的 `cueId -> 新文本` 覆盖表。 */
export function buildReplaceEdits(
  items: readonly ReplacePreviewItem[],
  selectedIds: ReadonlySet<string>,
): Record<string, string> {
  const edits: Record<string, string> = {};
  for (const item of items) {
    if (!selectedIds.has(item.cueId)) continue;
    edits[item.cueId] = item.after;
  }
  return edits;
}

/**
 * 把替换结果合并进手动覆盖层：
 * - 与「未手改基准」比对，替换回基准文本时删除该 cue 的覆盖，避免残留脏「手改」徽章；
 * - 空白结果直接忽略，绝不会写出会把字幕删空的覆盖；
 * - appliedCount 只统计覆盖内容确实发生变化的条数。
 */
export function applyReplaceTextEdits(
  baseCues: readonly SubtitleCue[],
  existing: Readonly<ManualOverridesMap>,
  edits: Record<string, string>,
): { overrides: ManualOverridesMap; appliedCount: number } {
  const baseById = new Map(baseCues.map((cue) => [cue.cueId, cue]));
  const overrides: ManualOverridesMap = { ...existing };
  let appliedCount = 0;

  for (const [cueId, text] of Object.entries(edits)) {
    const base = baseById.get(cueId);
    if (!base) continue;
    const lines = normalizeCueLines(text.split(/\r?\n/));
    if (lines.length === 0) continue;

    const previous = existing[cueId];
    const override = buildManualOverride(base, {
      lines,
      timestamp: previous?.timestamp ?? base.timestamp,
    });

    if (sameManualOverride(previous, override ?? undefined)) continue;
    appliedCount++;

    if (override) overrides[cueId] = override;
    else delete overrides[cueId];
  }

  return { overrides, appliedCount };
}

export function createEmptyReplaceRule(
  patch: Partial<Omit<ReplaceRule, 'id'>> = {},
): ReplaceRule {
  return {
    id: createId(),
    enabled: true,
    find: '',
    replace: '',
    mode: 'plain',
    note: '',
    ...patch,
  };
}

export function createEmptyReplaceRuleGroup(
  patch: Partial<Omit<ReplaceRuleGroup, 'id'>> & { id?: string } = {},
): ReplaceRuleGroup {
  const { id, ...rest } = patch;
  return {
    id: id ?? createId(),
    name: DEFAULT_REPLACE_GROUP_NAME,
    enabled: true,
    rules: [],
    ...rest,
  };
}

/**
 * 内置示例规则：少而克制，默认全部不启用，避免误伤用户字幕。
 */
export function createDefaultReplaceRules(): ReplaceRule[] {
  return [
    createEmptyReplaceRule({
      find: '\\bl\\b',
      replace: 'I',
      mode: 'regex',
      note: 'OCR 常见：小写字母 l 被识别为 I',
      enabled: false,
    }),
    createEmptyReplaceRule({
      find: '[ \\t]{2,}',
      replace: ' ',
      mode: 'regex',
      note: '压缩连续空格',
      enabled: false,
    }),
    createEmptyReplaceRule({
      find: '’',
      replace: "'",
      mode: 'caseSensitive',
      note: '统一弯引号为直引号',
      enabled: false,
    }),
  ];
}

/**
 * 宽松但安全地规范化规则集（用于 localStorage 与配置备份导入）：
 * 最多 200 条，字段截断，mode 白名单，跳过空查找与重复 id。
 */
export function sanitizeReplaceRules(raw: unknown): ReplaceRule[] {
  const source = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.rules)
      ? raw.rules
      : [];

  const rules: ReplaceRule[] = [];
  const seenIds = new Set<string>();

  for (const item of source.slice(0, MAX_REPLACE_RULES)) {
    if (!isRecord(item)) continue;
    const find = typeof item.find === 'string' ? item.find.slice(0, MAX_FIND_LENGTH) : '';
    if (!find) continue;

    const rawId = typeof item.id === 'string' ? item.id.trim().slice(0, MAX_RULE_ID_LENGTH) : '';
    const id = rawId || createId();
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const mode = REPLACE_MODES.includes(item.mode as ReplaceMode)
      ? (item.mode as ReplaceMode)
      : 'plain';

    const rule: ReplaceRule = {
      id,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
      find,
      replace:
        typeof item.replace === 'string' ? item.replace.slice(0, MAX_REPLACE_LENGTH) : '',
      mode,
      note: typeof item.note === 'string' ? item.note.slice(0, MAX_NOTE_LENGTH) : '',
    };
    if (item.wholeWord === true) rule.wholeWord = true;
    if (typeof item.caseSensitive === 'boolean') rule.caseSensitive = item.caseSensitive;
    if (typeof item.description === 'string' && item.description) {
      rule.description = item.description.slice(0, MAX_DESCRIPTION_LENGTH);
    }
    rules.push(rule);
  }

  // 输入先截断（限制工作量），输出再截断一次（跳过无效项后仍不超过上限）
  return rules.slice(0, MAX_REPLACE_RULES);
}

/** 旧版平铺规则 → 单个默认分组；无有效规则时返回空数组。 */
export function migrateLegacyReplaceRules(raw: unknown): ReplaceRuleGroup[] {
  const rules = sanitizeReplaceRules(raw);
  if (rules.length === 0) return [];
  return [
    {
      id: DEFAULT_REPLACE_GROUP_ID,
      name: DEFAULT_REPLACE_GROUP_NAME,
      enabled: true,
      rules,
    },
  ];
}

function isGroupLike(value: unknown): boolean {
  return isRecord(value) && (Array.isArray(value.rules) || typeof value.name === 'string');
}

/**
 * 规范化分组：
 * - 支持 `{ groups: [...] }`、`ReplaceRuleGroup[]`；
 * - 兼容旧版 `{ rules: [...] }` 或 `ReplaceRule[]` 并自动迁入默认分组；
 * - 组名/规则字段截断，组 id 与规则 id 全局去重，总量限流。
 */
export function sanitizeReplaceRuleGroups(raw: unknown): ReplaceRuleGroup[] {
  let source: unknown[];
  if (Array.isArray(raw)) {
    if (raw.length === 0) return [];
    source = raw.some(isGroupLike) ? raw : migrateLegacyReplaceRules(raw);
  } else if (isRecord(raw) && Array.isArray(raw.groups)) {
    source = raw.groups;
  } else if (isRecord(raw) && Array.isArray(raw.rules)) {
    return migrateLegacyReplaceRules(raw);
  } else {
    return [];
  }

  const groups: ReplaceRuleGroup[] = [];
  const seenGroupIds = new Set<string>();
  const seenRuleIds = new Set<string>();
  let totalRules = 0;

  source.slice(0, MAX_REPLACE_GROUPS).forEach((item, index) => {
    if (!isRecord(item)) return;

    const rawId =
      typeof item.id === 'string' ? item.id.trim().slice(0, MAX_GROUP_ID_LENGTH) : '';
    const id = rawId || createId();
    if (seenGroupIds.has(id)) return;
    seenGroupIds.add(id);

    const rawName = typeof item.name === 'string' ? item.name.trim() : '';
    const name = (rawName || `规则组 ${index + 1}`).slice(0, MAX_GROUP_NAME_LENGTH);

    const rules: ReplaceRule[] = [];
    for (const rule of sanitizeReplaceRules(item.rules)) {
      if (totalRules >= MAX_REPLACE_RULES) break;
      if (seenRuleIds.has(rule.id)) continue;
      seenRuleIds.add(rule.id);
      rules.push(rule);
      totalRules++;
    }

    groups.push({
      id,
      name,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
      rules,
    });
  });

  return groups;
}

export function loadReplaceRules(): ReplaceRule[] {
  if (typeof window === 'undefined') return createDefaultReplaceRules();
  try {
    const raw = window.localStorage.getItem(REPLACE_RULES_STORAGE_KEY);
    if (!raw) return createDefaultReplaceRules();
    return sanitizeReplaceRules(JSON.parse(raw));
  } catch {
    return createDefaultReplaceRules();
  }
}

export function saveReplaceRules(rules: readonly ReplaceRule[]): void {
  if (typeof window === 'undefined') return;
  try {
    const store: ReplaceRuleStore = {
      version: REPLACE_RULES_VERSION,
      rules: sanitizeReplaceRules(rules),
    };
    window.localStorage.setItem(REPLACE_RULES_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // 存储配额或隐私模式失败时保持内存态可用
  }
}

/**
 * 读取分组；分组存储缺失时自动把旧版平铺规则迁入默认分组。
 * 注意：这里不注入内置示例规则，空存储返回空数组，避免导出/导入产生幽灵数据。
 */
export function loadReplaceRuleGroups(): ReplaceRuleGroup[] {
  if (typeof window === 'undefined') return [];
  try {
    const rawGroups = window.localStorage.getItem(REPLACE_RULE_GROUPS_STORAGE_KEY);
    if (rawGroups) {
      const groups = sanitizeReplaceRuleGroups(JSON.parse(rawGroups));
      if (groups.length > 0) return groups;
    }
    const rawLegacy = window.localStorage.getItem(REPLACE_RULES_STORAGE_KEY);
    if (!rawLegacy) return [];
    return migrateLegacyReplaceRules(JSON.parse(rawLegacy));
  } catch {
    return [];
  }
}

/**
 * 写入分组，并同步旧版平铺规则镜像，保证旧弹窗与配置备份仍可读取。
 */
export function saveReplaceRuleGroups(groups: readonly ReplaceRuleGroup[]): void {
  if (typeof window === 'undefined') return;
  try {
    const sanitized = sanitizeReplaceRuleGroups(groups);
    const groupStore: ReplaceRuleGroupStore = {
      version: REPLACE_RULE_GROUPS_VERSION,
      groups: sanitized,
    };
    window.localStorage.setItem(
      REPLACE_RULE_GROUPS_STORAGE_KEY,
      JSON.stringify(groupStore),
    );
    const ruleStore: ReplaceRuleStore = {
      version: REPLACE_RULES_VERSION,
      rules: flattenReplaceGroupRules(sanitized),
    };
    window.localStorage.setItem(REPLACE_RULES_STORAGE_KEY, JSON.stringify(ruleStore));
  } catch {
    // 存储配额或隐私模式失败时保持内存态可用
  }
}

/** 按关键词 / 模式 / 启用状态筛选规则。 */
export function filterReplaceRules(
  rules: readonly ReplaceRule[],
  filter: ReplaceRuleFilter = {},
): ReplaceRule[] {
  const keyword = filter.keyword?.trim().toLowerCase() ?? '';
  return rules.filter((rule) => {
    if (typeof filter.enabled === 'boolean' && rule.enabled !== filter.enabled) return false;
    if (filter.mode && filter.mode !== 'all') {
      if (filter.mode === 'regex') {
        if (rule.mode !== 'regex') return false;
      } else if (rule.mode === 'regex') {
        return false;
      } else {
        const sensitive = isRuleCaseSensitive(rule);
        if (filter.mode === 'caseSensitive' && !sensitive) return false;
        if (filter.mode === 'plain' && sensitive) return false;
      }
    }
    if (!keyword) return true;
    return [rule.find, rule.replace, rule.note, rule.description ?? '']
      .join('\n')
      .toLowerCase()
      .includes(keyword);
  });
}

/** 按筛选结果裁剪分组（保留组级元数据，空组会被移除）。 */
export function filterReplaceRuleGroups(
  groups: readonly ReplaceRuleGroup[],
  filter: ReplaceRuleFilter = {},
): ReplaceRuleGroup[] {
  return groups
    .map((group) => ({ ...group, rules: filterReplaceRules(group.rules, filter) }))
    .filter((group) => group.rules.length > 0);
}

export interface BuildReplaceRuleGroupsExportOptions {
  /** 仅导出指定分组 id；省略则导出全部。 */
  groupIds?: readonly string[];
}

/** 构建分组导出载荷（已清洗；可导出单个或全部分组）。 */
export function buildReplaceRuleGroupsExport(
  groups: readonly ReplaceRuleGroup[],
  options: BuildReplaceRuleGroupsExportOptions = {},
): ReplaceRuleGroupsExportPayload {
  const sanitized = sanitizeReplaceRuleGroups(groups);
  const ids = options.groupIds ? new Set(options.groupIds) : null;
  const selected = ids ? sanitized.filter((group) => ids.has(group.id)) : sanitized;
  return {
    app: REPLACE_GROUP_EXPORT_APP_ID,
    kind: REPLACE_GROUP_EXPORT_KIND,
    version: REPLACE_RULE_GROUPS_VERSION,
    exportedAt: new Date().toISOString(),
    groups: selected,
  };
}

export function exportReplaceRuleGroupsJson(
  groups: readonly ReplaceRuleGroup[],
  options: BuildReplaceRuleGroupsExportOptions = {},
): string {
  return `${JSON.stringify(buildReplaceRuleGroupsExport(groups, options), null, 2)}\n`;
}

function uniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix++;
  const id = `${base}-${suffix}`;
  used.add(id);
  return id;
}

function countRuleEntries(raw: unknown): number {
  if (Array.isArray(raw)) {
    if (raw.some(isGroupLike)) {
      return raw.reduce<number>(
        (total, group) =>
          total + (isRecord(group) && Array.isArray(group.rules) ? group.rules.length : 0),
        0,
      );
    }
    return raw.length;
  }
  if (isRecord(raw)) {
    if (Array.isArray(raw.groups)) return countRuleEntries(raw.groups);
    if (Array.isArray(raw.rules)) return raw.rules.length;
  }
  return 0;
}

/**
 * 导入分组 JSON：校验格式、清洗字段与非法正则，处理 id 冲突后追加到已有分组。
 * 非法分组/规则会被跳过，不会抛异常。
 */
export function importReplaceRuleGroupsJson(
  rawJson: string,
  existing: readonly ReplaceRuleGroup[] = [],
): ImportReplaceRuleGroupsResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: '文件不是合法的 JSON。' };
  }

  if (!Array.isArray(parsed) && !isRecord(parsed)) {
    return { ok: false, error: '文件格式不支持：需要分组数组或包含 groups 的对象。' };
  }

  const sanitized = sanitizeReplaceRuleGroups(parsed);
  if (sanitized.length === 0) {
    return { ok: false, error: '未找到有效的替换规则组。' };
  }

  // 导入时额外清洗非法正则：正则规则无法编译则跳过，避免带病规则落盘。
  const imported = sanitized.map((group) => ({
    ...group,
    rules: group.rules.filter(
      (rule) => rule.mode !== 'regex' || compileRule(rule).re !== null,
    ),
  }));

  const base = sanitizeReplaceRuleGroups(existing);
  const usedGroupIds = new Set(base.map((group) => group.id));
  const usedRuleIds = new Set(
    base.flatMap((group) => group.rules.map((rule) => rule.id)),
  );

  const merged: ReplaceRuleGroup[] = base.map((group) => ({
    ...group,
    rules: group.rules.map((rule) => ({ ...rule })),
  }));
  let renamedGroupCount = 0;
  let importedGroupCount = 0;
  let importedRuleCount = 0;
  let remainingRules = Math.max(
    0,
    MAX_REPLACE_RULES - merged.reduce((sum, group) => sum + group.rules.length, 0),
  );

  for (const group of imported) {
    if (merged.length >= MAX_REPLACE_GROUPS) break;
    // 规则已满时仍允许导入空分组（分组本身不占规则额度）。
    if (remainingRules === 0 && group.rules.length > 0) continue;

    const groupId = uniqueId(group.id, usedGroupIds);
    if (groupId !== group.id) renamedGroupCount++;

    const rules: ReplaceRule[] = [];
    for (const rule of group.rules) {
      if (remainingRules <= 0) break;
      const id = uniqueId(rule.id, usedRuleIds);
      rules.push(id === rule.id ? rule : { ...rule, id });
      remainingRules--;
    }

    merged.push({ ...group, id: groupId, rules });
    importedGroupCount++;
    importedRuleCount += rules.length;
  }

  return {
    ok: true,
    groups: merged,
    importedGroupCount,
    importedRuleCount,
    skippedRuleCount: Math.max(0, countRuleEntries(parsed) - importedRuleCount),
    renamedGroupCount,
  };
}
