import { LlmConfig } from '@/lib/llm/configStore';
import { estimateProxyRequestBytes, LlmChatMessage } from '@/lib/llm/llmClient';
import {
  collapseToSingleLine,
  normalizeTranslatedEllipsis,
  protectInlineTags,
  TranslateCue,
  validateAndRestoreInlineTags,
} from './srtCodec';

export { applyPostRemoveChars, finalizeTranslatedText } from './srtCodec';
export { normalizeTranslatedEllipsis };

import { DEFAULT_STYLE_PROMPT } from './promptPresets';

export interface TranslationPromptSettings {
  sourceLanguage?: string;
  targetLanguage: string;
  systemPrompt: string;
  glossary: string;
  contextLines: number;
  /** 翻译完成后自动从译文正文中移除的字符集合（不会破坏内联样式标签） */
  postRemoveChars?: string;
}

export interface PreparedBatchItem {
  localId: number;
  cueId: string;
  originalText: string;
  maskedText: string;
  tokens: string[];
}

export interface PreparedBatch {
  items: PreparedBatchItem[];
  messages: LlmChatMessage[];
}

export type ProtocolErrorType =
  | 'NO_TAGS'
  | 'DUPLICATE_ID'
  | 'ID_MISMATCH'
  | 'COUNT_MISMATCH'
  | 'EMPTY_TRANSLATION'
  | 'PLACEHOLDER_MISMATCH';

export type ParseTranslationResult =
  | {
      ok: true;
      translations: Map<string, string>; // cueId -> restored single-line translation
    }
  | {
      ok: false;
      errorType: ProtocolErrorType;
      message: string;
    };

export const DEFAULT_TRANSLATION_SYSTEM_PROMPT = DEFAULT_STYLE_PROMPT;

/**
 * 引擎强制附加的对齐与标签保护协议（与用户自定义风格提示词解耦，防止切换/自定义提示词破坏批处理解析）。
 */
export const LOCKED_ALIGNMENT_PROTOCOL_RULES = [
  '【输出格式强制协议（引擎自动附加，请严格遵守）】',
  '1. 必须严格按照 <l id="编号">译文</l> 格式逐条输出，返回条数与全部 id 编号必须与输入 100% 一致，禁止合并、拆行、漏翻或输出任何额外说明。',
  '2. 输入中如包含 {{T0}}、{{T1}} 等样式占位符，必须在对应译文中原封不动保留完全相同的占位符与出现次数，禁止删除、改写或重复。',
  '3. 每条译文必须保持单行（禁止在 <l>...</l> 内部插入换行符）。',
  '4. 若提供了「上文参考」，仅用于理解上下文与人称称呼，绝对不要将其翻译或输出。',
].join('\n');

export const PROXY_BODY_WARNING_THRESHOLD_BYTES = Math.floor(1.5 * 1024 * 1024); // 1.5 MB
export const PROXY_BODY_DEFAULT_LIMIT_BYTES = 2 * 1024 * 1024; // 2.0 MB

/**
 * 准备一批待翻译条目，构建消息数组并记录占位符映射。
 */
export function prepareTranslationBatch(
  batchCues: readonly TranslateCue[],
  contextCues: readonly TranslateCue[],
  settings: TranslationPromptSettings,
): PreparedBatch {
  const items: PreparedBatchItem[] = batchCues.map((cue, idx) => {
    const singleSource = collapseToSingleLine(cue.originalText);
    const { maskedText, tokens } = protectInlineTags(singleSource);
    return {
      localId: idx + 1,
      cueId: cue.cueId,
      originalText: cue.originalText,
      maskedText,
      tokens,
    };
  });

  const userStylePrompt = settings.systemPrompt.trim() || DEFAULT_TRANSLATION_SYSTEM_PROMPT;
  const sourceLang = settings.sourceLanguage?.trim();
  const langLine =
    sourceLang && sourceLang !== 'auto' && sourceLang !== '自动检测'
      ? `源语言：${sourceLang} -> 目标语言：${settings.targetLanguage.trim() || '简体中文'}`
      : `目标语言：${settings.targetLanguage.trim() || '简体中文'}`;

  const systemParts: string[] = [userStylePrompt, langLine, LOCKED_ALIGNMENT_PROTOCOL_RULES];

  const trimmedGlossary = settings.glossary.trim();
  if (trimmedGlossary) {
    systemParts.push(`术语与专有名词表（请严格遵循译名）：\n${trimmedGlossary}`);
  }

  const userParts: string[] = [];

  if (contextCues.length > 0 && settings.contextLines > 0) {
    const recentContext = contextCues.slice(-settings.contextLines);
    const ctxText = recentContext
      .map((c, idx) => {
        const transHint = c.translatedText.trim()
          ? ` => ${collapseToSingleLine(c.translatedText)}`
          : '';
        return `(${idx + 1}) ${collapseToSingleLine(c.originalText)}${transHint}`;
      })
      .join('\n');
    userParts.push(`[上文参考（仅供理解上下文，请勿翻译输出）]\n${ctxText}`);
  }

  const linesXml = items.map((item) => `<l id="${item.localId}">${item.maskedText}</l>`).join('\n');
  userParts.push(
    `[待翻译字幕（共 ${items.length} 条，请仅输出对应的 <l id="N">译文</l> 行，不要输出其他任何说明）]\n${linesXml}`,
  );

  const messages: LlmChatMessage[] = [
    { role: 'system', content: systemParts.join('\n\n') },
    { role: 'user', content: userParts.join('\n\n') },
  ];

  return { items, messages };
}

function stripOptionalCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:xml|html|txt|text|srt)?\s*\n([\s\S]*?)\n```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/**
 * 严格解析模型返回的 <l id="N">...</l> 文本：
 * 1. 校验匹配条数与输入条数 100% 一致
 * 2. 校验无重复 id、无缺失 id、无多余 id
 * 3. 校验每条译文非空
 * 4. 校验每条译文的 {{T0}} 等内联标签占位符集合（含出现次数）100% 匹配并还原
 */
export function parseAndValidateTranslationResponse(
  rawResponse: string,
  expectedItems: readonly PreparedBatchItem[],
  targetLanguage?: string,
): ParseTranslationResult {
  const cleaned = stripOptionalCodeFence(rawResponse);
  const tagRe = /<l\s+id=["']?(\d+)["']?\s*>([\s\S]*?)<\/l>/gi;

  const parsedMap = new Map<number, string>();
  let matchCount = 0;

  for (const match of cleaned.matchAll(tagRe)) {
    matchCount++;
    const id = Number.parseInt(match[1], 10);
    if (parsedMap.has(id)) {
      return {
        ok: false,
        errorType: 'DUPLICATE_ID',
        message: `模型返回了重复的字幕编号 <l id="${id}">`,
      };
    }
    parsedMap.set(id, match[2].trim());
  }

  if (matchCount === 0) {
    return {
      ok: false,
      errorType: 'NO_TAGS',
      message: '模型输出未包含任何 <l id="N">...</l> 对齐标签',
    };
  }

  const expectedIds = new Set(expectedItems.map((item) => item.localId));

  // 检查是否包含未请求的 ID
  for (const id of parsedMap.keys()) {
    if (!expectedIds.has(id)) {
      return {
        ok: false,
        errorType: 'ID_MISMATCH',
        message: `模型返回了未请求的编号 <l id="${id}">`,
      };
    }
  }

  // 检查条数是否一致（漏行 / 合并行）
  if (parsedMap.size !== expectedItems.length) {
    const missing = expectedItems
      .filter((item) => !parsedMap.has(item.localId))
      .map((item) => item.localId)
      .slice(0, 6);
    return {
      ok: false,
      errorType: 'COUNT_MISMATCH',
      message: `返回条数不一致：期望 ${expectedItems.length} 条，实际 ${parsedMap.size} 条（缺失 id: ${missing.join(', ')}）`,
    };
  }

  const translations = new Map<string, string>();

  for (const item of expectedItems) {
    const rawLine = parsedMap.get(item.localId);
    if (rawLine === undefined) {
      return {
        ok: false,
        errorType: 'ID_MISMATCH',
        message: `缺失编号 <l id="${item.localId}">`,
      };
    }

    const singleLine = collapseToSingleLine(rawLine);
    if (!singleLine) {
      return {
        ok: false,
        errorType: 'EMPTY_TRANSLATION',
        message: `编号 <l id="${item.localId}"> 的译文为空`,
      };
    }

    const restored = validateAndRestoreInlineTags(singleLine, item.tokens);
    if (!restored.ok) {
      return {
        ok: false,
        errorType: 'PLACEHOLDER_MISMATCH',
        message: `编号 <l id="${item.localId}"> 样式标签校验失败：${restored.reason}`,
      };
    }

    // 行内标签校验还原后立即安全规范化省略号，确保所有批次与单条重试都生效。
    translations.set(
      item.cueId,
      collapseToSingleLine(
        normalizeTranslatedEllipsis(restored.restoredText, item.originalText, targetLanguage),
      ),
    );
  }

  return { ok: true, translations };
}

/**
 * 估算当前参数下最大单批 JSON 请求体大小（UTF-8 字节），用于前端 1.5MB 提前预警。
 */
export function estimateWorstCaseBatchBytes(
  cues: readonly TranslateCue[],
  batchSize: number,
  config: Pick<LlmConfig, 'apiUrl' | 'apiKey' | 'model' | 'temperature'> &
    Partial<Pick<LlmConfig, 'maxTokens' | 'sendSystemPrompt'>>,
  settings: TranslationPromptSettings,
): number {
  const safeBatchSize = Math.max(1, Math.floor(batchSize));
  if (cues.length === 0) {
    const dummyCue: TranslateCue = {
      cueId: 'sample',
      index: 1,
      timecode: '00:00:01,000 --> 00:00:03,000',
      originalText: 'Sample subtitle line for payload estimation.',
      translatedText: '',
      status: 'pending',
    };
    const batch = prepareTranslationBatch([dummyCue], [], settings);
    return estimateProxyRequestBytes(config, batch.messages);
  }

  // 寻找字符总长度最大的连续 batchSize 窗口，给出最坏情况估算
  let worstStart = 0;
  let worstChars = -1;
  let windowChars = 0;

  for (let i = 0; i < cues.length; i++) {
    windowChars += cues[i].originalText.length;
    if (i >= safeBatchSize) {
      windowChars -= cues[i - safeBatchSize].originalText.length;
    }
    const startIdx = Math.max(0, i - safeBatchSize + 1);
    if (windowChars > worstChars) {
      worstChars = windowChars;
      worstStart = startIdx;
    }
  }

  const slice = cues.slice(worstStart, worstStart + safeBatchSize);
  const ctxStart = Math.max(0, worstStart - Math.max(0, settings.contextLines));
  const ctxSlice = cues.slice(ctxStart, worstStart);

  const prepared = prepareTranslationBatch(slice, ctxSlice, settings);
  return estimateProxyRequestBytes(config, prepared.messages);
}
