import { LlmChatMessage } from '@/lib/llm/llmClient';
import { SubtitleCue } from './cleanEngine';

export type AiReviewCategory = 'spelling' | 'grammar' | 'punctuation' | 'casing' | 'other';

export interface AiReviewCategoryMeta {
  key: AiReviewCategory;
  label: string;
  dotColor: string;
  badgeBg: string;
  badgeText: string;
  badgeBorder: string;
}

export const AI_REVIEW_CATEGORIES: readonly AiReviewCategoryMeta[] = [
  {
    key: 'spelling',
    label: '拼写',
    dotColor: 'var(--accent)',
    badgeBg: 'var(--accent-dim)',
    badgeText: 'var(--accent-soft)',
    badgeBorder: 'var(--border-strong)',
  },
  {
    key: 'grammar',
    label: '语法',
    dotColor: 'var(--info)',
    badgeBg: 'var(--info-dim)',
    badgeText: 'var(--info-soft)',
    badgeBorder: 'var(--border-strong)',
  },
  {
    key: 'punctuation',
    label: '标点',
    dotColor: 'var(--ok)',
    badgeBg: 'var(--ok-dim)',
    badgeText: 'var(--ok-soft)',
    badgeBorder: 'var(--border-strong)',
  },
  {
    key: 'casing',
    label: '大小写',
    dotColor: 'var(--danger)',
    badgeBg: 'var(--danger-dim)',
    badgeText: 'var(--danger-soft)',
    badgeBorder: 'var(--border-strong)',
  },
  {
    key: 'other',
    label: '其他',
    dotColor: 'var(--text-dim)',
    badgeBg: 'var(--elevated-2)',
    badgeText: 'var(--text-dim)',
    badgeBorder: 'var(--border)'
  },
] as const;

export const AI_REVIEW_LANGUAGES: readonly string[] = [
  'English',
  'Auto',
  'Japanese',
  'Korean',
  'Chinese',
  'Spanish',
  'French',
  'German',
] as const;

export interface AiReviewSuggestion {
  id: string;
  cueId: string;
  cueIndex: number;
  category: AiReviewCategory;
  before: string;
  after: string;
  originalAiAfter: string;
  reason: string;
  selected: boolean;
  prevContext: string;
  nextContext: string;
}

export interface PreparedReviewCue {
  localId: number;
  cueId: string;
  cueIndex: number;
  text: string;
  prevContext: string;
  nextContext: string;
}

export interface ParseAiReviewResult {
  suggestions: AiReviewSuggestion[];
  rejectedHallucinations: number;
}

export interface InlineDiffSegment {
  type: 'equal' | 'added' | 'removed';
  text: string;
}

export function getCategoryMeta(cat: AiReviewCategory): AiReviewCategoryMeta {
  return AI_REVIEW_CATEGORIES.find((c) => c.key === cat) ?? AI_REVIEW_CATEGORIES[4];
}

export function normalizeReviewCategory(raw: unknown): AiReviewCategory {
  if (typeof raw !== 'string') return 'other';
  // 先折叠分隔符（空格 / 下划线 / 连字符），兼容 "all caps" / "all_caps" / "letter-case" 等变体。
  const v = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (v === 'spelling' || v === 'typo' || v === 'ocr' || v === '拼写') return 'spelling';
  if (v === 'grammar' || v === '语法') return 'grammar';
  if (v === 'punctuation' || v === 'punct' || v === '标点') return 'punctuation';
  if (
    v === 'casing' ||
    v === 'case' ||
    v === 'capitalization' ||
    v === 'capitalisation' ||
    v === 'capitalize' ||
    v === 'uppercase' ||
    v === 'allcaps' ||
    v === 'lettercase' ||
    v === '大小写'
  ) {
    return 'casing';
  }
  return 'other';
}

/**
 * 文本标准化函数（防幻觉 before 比对）：
 * - 合并连续空白（含换行）为单空格并去首尾空格
 * - 统一常见直/弯引号
 * - 统一常见全/半角标点与破折号/省略号
 */
export function normalizeForReviewCompare(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B\uFF07]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\uFF02]/g, '"')
    .replace(/，/g, ',')
    .replace(/。/g, '.')
    .replace(/！/g, '!')
    .replace(/？/g, '?')
    .replace(/：/g, ':')
    .replace(/；/g, ';')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\s+/g, ' ')
    .trim();
}

export function prepareReviewBatch(
  allCues: readonly SubtitleCue[],
  startIdx: number,
  batchSize: number,
): PreparedReviewCue[] {
  const end = Math.min(allCues.length, startIdx + Math.max(1, batchSize));
  const result: PreparedReviewCue[] = [];
  for (let i = startIdx; i < end; i++) {
    const cue = allCues[i];
    const prev = i > 0 ? allCues[i - 1].lines.join(' ') : '';
    const next = i + 1 < allCues.length ? allCues[i + 1].lines.join(' ') : '';
    result.push({
      localId: i - startIdx + 1,
      cueId: cue.cueId,
      cueIndex: cue.index,
      text: cue.lines.join('\n'),
      prevContext: prev,
      nextContext: next,
    });
  }
  return result;
}

export interface BuildAiReviewPromptOptions {
  /** 开启后额外要求把 ALL CAPS（全大写）与 all-lowercase（全小写）字幕改为自然句首大小写。 */
  allCapsToNormal?: boolean;
}

export interface BuildAiReviewMessagesOptions extends BuildAiReviewPromptOptions {
  /** 非空时直接作为 system 内容，完全覆盖默认提示词。 */
  systemPromptOverride?: string | null;
}

/**
 * 构建默认 AI 审阅 system 提示词。
 * 抽成独立导出函数，便于「自定义提示词」折叠区展示当前实际生效内容。
 */
export function buildDefaultAiReviewSystemPrompt(
  language: string,
  options: BuildAiReviewPromptOptions = {},
): string {
  const langLabel = language.trim() || 'English';
  const allCapsToNormal = options.allCapsToNormal === true;
  const rules = [
    'You are a meticulous subtitle proofreader (like Subtitle Edit AI Review).',
    `Inspect the following ${langLabel} subtitle lines for OCR mistakes, spelling errors, grammar mistakes, missing/wrong punctuation (e.g. missing apostrophes, commas, sentence-ending periods), and capitalization errors.`,
    'Rules:',
    '1. DO NOT translate the subtitles. Keep the original language.',
    allCapsToNormal
      ? '2. DO NOT rewrite stylistically correct dialogue; only fix concrete errors. Never accept an ALL-CAPS (all uppercase) or all-lowercase subtitle merely because it looks "stylistically consistent" — casing normalization is mandatory under rule 7.'
      : '2. DO NOT rewrite stylistically correct dialogue; only fix concrete errors.',
    '3. Preserve any inline tags (like <i>, </i>, {\\an8}) and music symbols (♪) intact.',
    '4. Return ONLY a valid JSON array of objects with issues found. If a batch has no issues, return [].',
    '5. Each object MUST have exact keys: {"id": number, "category": "spelling"|"grammar"|"punctuation"|"casing"|"other", "before": string, "after": string, "reason": string}.',
    '6. "before" MUST copy the exact input text of that subtitle id; "after" is the corrected text; "reason" is a concise explanation.',
    '- If one subtitle needs several corrections in different places, merge them into a SINGLE suggestion object for that id instead of emitting multiple entries for the same subtitle.',
  ];

  if (allCapsToNormal) {
    rules.push(
      '7. Report EVERY subtitle line written in ALL-CAPS (all uppercase) OR all-lowercase, and convert each one to natural sentence case (capitalize only the first letter of each sentence). Do not skip any ALL-CAPS or all-lowercase line in the batch.',
      '   - Keep the pronoun "I" (including "I\'m", "I\'ll", "I\'ve", "I\'d"), proper nouns (names, places), and established acronyms/abbreviations (e.g. OK, TV, FBI, NASA, USA) uppercase.',
      '   - Always use category "casing" for these fixes.',
      '   - Examples: "I\'M MOVING ON." -> "I\'m moving on."; "i don\'t think so." -> "I don\'t think so."',
      '   - "before" must still match the input text verbatim.',
    );
  }

  return rules.join('\n');
}

export function buildAiReviewMessages(
  batch: readonly PreparedReviewCue[],
  language: string,
  options: BuildAiReviewMessagesOptions = {},
): LlmChatMessage[] {
  const override = options.systemPromptOverride?.trim();
  const system = override
    ? override
    : buildDefaultAiReviewSystemPrompt(language, {
        allCapsToNormal: options.allCapsToNormal,
      });

  const lines = batch
    .map((item) => `[${item.localId}] ${item.text.replace(/\n/g, '\\n')}`)
    .join('\n');

  const user = [
    `Review these ${batch.length} subtitle lines and return ONLY the JSON array of needed fixes:`,
    lines,
  ].join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function extractJsonArrayString(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBracket = candidate.indexOf('[');
  const lastBracket = candidate.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket !== -1 && lastBracket >= firstBracket) {
    return candidate.slice(firstBracket, lastBracket + 1);
  }
  return candidate;
}

/**
 * 解析 AI 审阅返回的 JSON 建议数组，并执行防幻觉校验：
 * - 校验 id 属于当前批次且不重复
 * - 对 LLM 返回的 before 与当前原文先做 normalizeForReviewCompare() 标准化比对，不命中则丢弃
 * - 仅保留 after 非空且与原文有实际差异的建议，绑定至不可变 cueId
 */
export function parseAndValidateAiReviewResponse(
  rawText: string,
  batch: readonly PreparedReviewCue[],
): ParseAiReviewResult {
  const jsonStr = extractJsonArrayString(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    throw new Error('模型返回的 AI 审阅结果不是合法 JSON 数组');
  }

  if (!Array.isArray(parsed)) {
    throw new Error('AI 审阅响应顶层必须为 JSON 数组');
  }

  const byLocalId = new Map<number, PreparedReviewCue>();
  for (const item of batch) {
    byLocalId.set(item.localId, item);
  }

  const seenCueIds = new Set<string>();
  const suggestions: AiReviewSuggestion[] = [];
  let rejectedHallucinations = 0;

  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      rejectedHallucinations++;
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const rawId = typeof obj.id === 'number' ? obj.id : Number.parseInt(String(obj.id ?? ''), 10);
    const target = byLocalId.get(rawId);
    if (!target || seenCueIds.has(target.cueId)) {
      rejectedHallucinations++;
      continue;
    }

    const beforeRaw = typeof obj.before === 'string' ? obj.before.replace(/\\n/g, '\n') : '';
    const afterRaw = typeof obj.after === 'string' ? obj.after.replace(/\\n/g, '\n').trim() : '';
    const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : '建议修正';

    if (!beforeRaw || !afterRaw) {
      rejectedHallucinations++;
      continue;
    }

    // 防幻觉核心校验：标准化比对 before 与当前真实原文
    const normBefore = normalizeForReviewCompare(beforeRaw);
    const normActual = normalizeForReviewCompare(target.text);
    if (normBefore !== normActual) {
      rejectedHallucinations++;
      continue;
    }

    // 如果修改后和原文完全一致则忽略（不算幻觉，只是无效建议）
    if (afterRaw === target.text.trim()) {
      continue;
    }

    seenCueIds.add(target.cueId);
    suggestions.push({
      id: `${target.cueId}:${target.cueIndex}`,
      cueId: target.cueId,
      cueIndex: target.cueIndex,
      category: normalizeReviewCategory(obj.category),
      before: target.text,
      after: afterRaw,
      originalAiAfter: afterRaw,
      reason,
      selected: true,
      prevContext: target.prevContext,
      nextContext: target.nextContext,
    });
  }

  return { suggestions, rejectedHallucinations };
}

/**
 * 将已勾选（含用户预览内手动编辑后的 after）的审阅建议提取为按不可变 cueId 索引的覆盖表。
 */
export function buildCueOverrideMapFromSuggestions(
  suggestions: readonly AiReviewSuggestion[],
): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const s of suggestions) {
    if (!s.selected) continue;
    const cleaned = s.after.trim();
    if (!cleaned || cleaned === s.before.trim()) continue;
    overrides[s.cueId] = cleaned;
  }
  return overrides;
}

/**
 * 按不可变 cueId 原位应用审阅修改，保留 cueId、timestamp 与块顺序不变。
 */
export function applyAiReviewOverrides(
  cues: readonly SubtitleCue[],
  overrides: Readonly<Record<string, string>>,
): SubtitleCue[] {
  const keys = Object.keys(overrides);
  if (keys.length === 0) return cues.map((c) => ({ ...c, lines: [...c.lines] }));

  return cues.map((cue) => {
    const replacement = overrides[cue.cueId];
    if (replacement === undefined) {
      return { ...cue, lines: [...cue.lines] };
    }
    const nextLines = replacement
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return {
      ...cue,
      lines: nextLines.length > 0 ? nextLines : [...cue.lines],
    };
  });
}

function tokenizeForDiff(text: string): string[] {
  // 将英文单词、空白、标点与单个中日韩字符拆分，便于精准高亮标点/撇号/拼写改动
  return text.match(/[A-Za-z0-9]+|\s+|[^\sA-Za-z0-9]/g) ?? [];
}

/**
 * 计算字符/词级行内 Diff，用于在「之后」列中以绿色高亮标出精确改动处（仿 Subtitle Edit）。
 */
export function computeInlineDiff(before: string, after: string): InlineDiffSegment[] {
  const a = tokenizeForDiff(before);
  const b = tokenizeForDiff(after);

  const m = a.length;
  const n = b.length;

  // 超长保护：避免极端超长字符串 O(m*n) 内存暴涨
  if (m * n > 250_000) {
    return [{ type: 'added', text: after }];
  }

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const raw: InlineDiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ type: 'equal', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ type: 'removed', text: a[i] });
      i++;
    } else {
      raw.push({ type: 'added', text: b[j] });
      j++;
    }
  }
  while (i < m) {
    raw.push({ type: 'removed', text: a[i++] });
  }
  while (j < n) {
    raw.push({ type: 'added', text: b[j++] });
  }

  // 合并相邻同类型片段
  const merged: InlineDiffSegment[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && last.type === seg.type) {
      last.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}
