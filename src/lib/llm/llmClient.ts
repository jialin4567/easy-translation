import { invokeTauri, isTauriRuntime } from '../tauri';
import { LlmConfig, normalizeLlmApiUrl } from './configStore';

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type LlmErrorCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'GATEWAY_TIMEOUT'
  | 'FORBIDDEN'
  | 'AUTH_ERROR'
  | 'RATE_LIMIT'
  | 'UPSTREAM_ERROR'
  | 'NETWORK_ERROR'
  | 'INVALID_RESPONSE'
  | 'ABORTED';

export class LlmRequestError extends Error {
  readonly status: number;
  readonly code: LlmErrorCode;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    code: LlmErrorCode,
    message: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'LlmRequestError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface LlmCompleteOptions {
  modelOverride?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export type LlmUsageField =
  | 'promptTokens'
  | 'completionTokens'
  | 'totalTokens'
  | 'reasoningTokens'
  | 'cachedTokens';

/** 从上游响应中提取的 token 用量（仅包含存在且合法的字段）。 */
export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  /** 某字段累计超过 Number.MAX_SAFE_INTEGER 时，以 BigInt 精确计算的无损十进制字符串。 */
  exactTotals?: Partial<Record<LlmUsageField, string>>;
}

export interface LlmCompleteResult {
  text: string;
  raw?: unknown;
  latencyMs: number;
  usage?: LlmUsage;
}

export function isResponsesEndpoint(url: string): boolean {
  return url.trim().replace(/\/+$/, '').endsWith('/responses');
}

/**
 * 当模型 chat template 不支持 system 角色（如 Gemma 系列）时，将 system 提示词安全合并至首条 user 消息前。
 */
export function normalizeMessagesForSendMode(
  messages: readonly LlmChatMessage[],
  sendSystemPrompt = true,
): LlmChatMessage[] {
  if (sendSystemPrompt) {
    return messages.map((m) => ({ role: m.role, content: m.content }));
  }

  const systemParts: string[] = [];
  const rest: LlmChatMessage[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content.trim()) systemParts.push(m.content.trim());
    } else {
      rest.push({ role: m.role, content: m.content });
    }
  }

  if (systemParts.length === 0) return rest;

  const prefix = `[指令要求]\n${systemParts.join('\n\n')}\n\n`;
  const firstUserIdx = rest.findIndex((m) => m.role === 'user');
  if (firstUserIdx !== -1) {
    rest[firstUserIdx] = {
      role: 'user',
      content: `${prefix}${rest[firstUserIdx].content}`,
    };
    return rest;
  }

  return [{ role: 'user', content: prefix.trim() }, ...rest];
}

/**
 * 根据端点路径构造 OpenAI 兼容请求体（默认使用普通文本回复，不强依赖 JSON mode）。
 */
export function buildLlmPayload(
  endpointUrl: string,
  messages: readonly LlmChatMessage[],
  options: {
    model: string;
    temperature?: number;
    maxTokens?: number;
    sendSystemPrompt?: boolean;
    lowLatencyMode?: boolean;
  },
): Record<string, unknown> {
  const sendSystem = options.sendSystemPrompt ?? true;
  const effectiveMessages = normalizeMessagesForSendMode(messages, sendSystem);

  if (isResponsesEndpoint(endpointUrl)) {
    const systemParts = sendSystem
      ? effectiveMessages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n\n')
      : '';
    const nonSystem = effectiveMessages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role,
        content: m.content,
      }));

    const payload: Record<string, unknown> = {
      model: options.model,
      input: nonSystem,
    };
    if (systemParts) {
      payload.instructions = systemParts;
    }
    if (typeof options.temperature === 'number') {
      payload.temperature = options.temperature;
    }
    if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
      payload.max_output_tokens = options.maxTokens;
    }
    if (options.lowLatencyMode === true) {
      // /responses 端点使用结构化 reasoning 字段，不发送顶层 reasoning_effort。
      payload.reasoning = { effort: 'low' };
    }
    return payload;
  }

  const payload: Record<string, unknown> = {
    model: options.model,
    messages: effectiveMessages.map((m) => ({ role: m.role, content: m.content })),
    stream: false,
  };
  if (typeof options.temperature === 'number') {
    payload.temperature = options.temperature;
  }
  if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
    payload.max_tokens = options.maxTokens;
  }
  if (options.lowLatencyMode === true) {
    // 同时覆盖 OpenAI/Gemini 风格（reasoning_effort）与 Qwen/DeepSeek/GLM 等
    // 支持 enable_thinking 的推理模型；不被支持时由下方 400 分级剥离重试兜底。
    payload.reasoning_effort = 'low';
    payload.enable_thinking = false;
  }
  return payload;
}

/**
 * 估算单次 LLM 请求 JSON 字节大小（UTF-8，含消息与低延迟等参数）。
 */
export function estimateProxyRequestBytes(
  config: Pick<LlmConfig, 'apiUrl' | 'apiKey' | 'model' | 'temperature'> &
    Partial<Pick<LlmConfig, 'maxTokens' | 'sendSystemPrompt' | 'lowLatencyMode'>>,
  messages: readonly LlmChatMessage[],
): number {
  const targetUrl = normalizeLlmApiUrl(config.apiUrl);
  const payload = buildLlmPayload(targetUrl, messages, {
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens && config.maxTokens > 0 ? config.maxTokens : undefined,
    sendSystemPrompt: config.sendSystemPrompt ?? true,
    lowLatencyMode: config.lowLatencyMode ?? false,
  });
  const wrapper = JSON.stringify({
    targetUrl,
    apiKey: config.apiKey ? 'sk-placeholder-key-length' : '',
    payload,
  });
  return new TextEncoder().encode(wrapper).byteLength;
}

function extractTextFromContentField(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
      } else if (part && typeof part === 'object') {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === 'string') {
          parts.push(obj.text);
        }
      }
    }
    return parts.join('');
  }
  return '';
}

/**
 * 从 /chat/completions 或 /responses 返回 JSON 中提取纯文本内容。
 */
export function extractLlmResponseText(data: unknown): string {
  if (!data || typeof data !== 'object') {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', '模型返回了非 JSON 对象响应');
  }
  const obj = data as Record<string, unknown>;

  // 1. Standard /chat/completions
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const first = obj.choices[0] as Record<string, unknown> | undefined;
    const message = first?.message as Record<string, unknown> | undefined;
    if (message && message.content !== undefined) {
      const text = extractTextFromContentField(message.content);
      if (text.trim()) return text;
    }
    if (typeof first?.text === 'string' && first.text.trim()) {
      return first.text;
    }
  }

  // 2. OpenAI /responses
  if (typeof obj.output_text === 'string' && obj.output_text.trim()) {
    return obj.output_text;
  }
  if (Array.isArray(obj.output)) {
    const chunks: string[] = [];
    for (const item of obj.output) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (Array.isArray(entry.content)) {
        for (const c of entry.content) {
          if (c && typeof c === 'object') {
            const cObj = c as Record<string, unknown>;
            if (typeof cObj.text === 'string') chunks.push(cObj.text);
          }
        }
      }
    }
    if (chunks.join('').trim()) return chunks.join('');
  }

  throw new LlmRequestError(502, 'INVALID_RESPONSE', '无法从模型响应中解析文本内容');
}

function readNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function readNestedNumber(container: unknown, key: string): number | undefined {
  if (!container || typeof container !== 'object') return undefined;
  return readNonNegativeInteger((container as Record<string, unknown>)[key]);
}

/**
 * 提取 OpenAI Chat Completions / Responses API / 兼容中转站的 usage 字段。
 * 仅接受非负安全整数；小数、负数、非有限值等异常值会被忽略，若无任何合法字段则返回 undefined。
 */
export function extractLlmUsage(data: unknown): LlmUsage | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const root = data as Record<string, unknown>;
  const usageRaw =
    root.usage && typeof root.usage === 'object' && !Array.isArray(root.usage)
      ? (root.usage as Record<string, unknown>)
      : root;

  const promptTokens =
    readNonNegativeInteger(usageRaw.prompt_tokens) ??
    readNonNegativeInteger(usageRaw.input_tokens);
  const completionTokens =
    readNonNegativeInteger(usageRaw.completion_tokens) ??
    readNonNegativeInteger(usageRaw.output_tokens);
  const totalTokens = readNonNegativeInteger(usageRaw.total_tokens);
  const reasoningTokens =
    readNestedNumber(usageRaw.completion_tokens_details, 'reasoning_tokens') ??
    readNestedNumber(usageRaw.output_tokens_details, 'reasoning_tokens');
  const cachedTokens =
    readNestedNumber(usageRaw.prompt_tokens_details, 'cached_tokens') ??
    readNestedNumber(usageRaw.input_tokens_details, 'cached_tokens') ??
    readNonNegativeInteger(usageRaw.prompt_cache_hit_tokens) ??
    readNonNegativeInteger(usageRaw.cache_read_input_tokens);

  const usage: LlmUsage = {};
  if (promptTokens !== undefined) usage.promptTokens = promptTokens;
  if (completionTokens !== undefined) usage.completionTokens = completionTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens;
  if (cachedTokens !== undefined) usage.cachedTokens = cachedTokens;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError';
}

function parseErrorMessage(rawText: string, fallback: string): string {
  try {
    const parsed = JSON.parse(rawText) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error;
    if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
      return parsed.error.message;
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message;
  } catch {
    // plain text
  }
  const trimmed = rawText.trim();
  return trimmed ? trimmed.slice(0, 300) : fallback;
}

function mapStatusToErrorCode(status: number): LlmErrorCode {
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 504) return 'GATEWAY_TIMEOUT';
  if (status === 403) return 'FORBIDDEN';
  if (status === 401) return 'AUTH_ERROR';
  if (status === 429) return 'RATE_LIMIT';
  return 'UPSTREAM_ERROR';
}

const REASONING_PAYLOAD_KEYS = [
  'reasoning_effort',
  'enable_thinking',
  'reasoning',
] as const;

type ReasoningPayloadKey = (typeof REASONING_PAYLOAD_KEYS)[number];

function getPresentReasoningPayloadKeys(
  payload: Record<string, unknown>,
): ReasoningPayloadKey[] {
  return REASONING_PAYLOAD_KEYS.filter((key) =>
    Object.prototype.hasOwnProperty.call(payload, key),
  );
}

interface ReasoningRejectionMatch {
  matched: boolean;
  specificKeys: ReasoningPayloadKey[];
}

const LEFT_TOKEN_BOUNDARY = String.raw`(?<![A-Za-z0-9_.-]|[ \t]\.[ \t]*)`;
const RIGHT_TOKEN_BOUNDARY = String.raw`(?![A-Za-z0-9_-]|\.+[A-Za-z0-9_-]|[ \t]+\.[ \t]*[A-Za-z0-9_-])`;

// 右边界区分句末句号与路径/名称扩展：允许 reasoning_effort.，拒绝 reasoning_effort.backup 与空白分隔点路径。
const ENABLE_THINKING_TOKEN = new RegExp(
  `${LEFT_TOKEN_BOUNDARY}enable[_-]?thinking${RIGHT_TOKEN_BOUNDARY}`,
  'i',
);
const REASONING_EFFORT_TOKEN = new RegExp(
  `${LEFT_TOKEN_BOUNDARY}reasoning[_-]?effort${RIGHT_TOKEN_BOUNDARY}`,
  'i',
);
// 独立 reasoning（含同一行内的 reasoning.effort / reasoning. effort / reasoning-effort），
// 若已识别到点号/连字符后的 effort，则禁止在完整候选因扩展失败时回退为裸 reasoning。
const STANDALONE_REASONING_TOKEN = new RegExp(
  String.raw`${LEFT_TOKEN_BOUNDARY}reasoning(?:[.-][ \t]*effort${RIGHT_TOKEN_BOUNDARY}|(?![.-][ \t]*effort)${RIGHT_TOKEN_BOUNDARY})`,
  'i',
);

const REASONING_KEY_TOKEN_PATTERNS: ReadonlyArray<{
  key: ReasoningPayloadKey;
  token: RegExp;
}> = [
  { key: 'enable_thinking', token: ENABLE_THINKING_TOKEN },
  { key: 'reasoning_effort', token: REASONING_EFFORT_TOKEN },
  { key: 'reasoning', token: STANDALONE_REASONING_TOKEN },
];

const REJECTION_BEFORE_TOKEN =
  /(?:(?:\b(?:unknown|unrecognized|unsupported|unexpected|invalid|extra)\s+(?:request\s+)?(?:parameters?|arguments?|fields?)(?:\s+supplied)?)|(?:(?:未知|未识别|不支持|无法识别|无效|多余)(?:的)?(?:请求)?(?:参数名|参数|字段)))\s*(?:[:=：]|is)?\s*['"`[“‘]?\s*$/i;

const REJECTION_AFTER_TOKEN =
  /^['"`\]”’]?\s*(?:(?:(?:is\s+)?not|isn['’]t)\s+(?:a\s+)?(?:supported|allowed|permitted|accepted|recognized|valid|disallowed)|(?:is\s+)?(?:unsupported|unrecognized|disallowed)|is\s+an?\s+(?:unknown|unrecognized|unsupported|invalid|unexpected)\s+(?:parameter|argument|field))\b/i;

// 句末句号后通常接大写开头或中文下一句（如 "reasoning. Please remove it"），
// 而 ". other" / ". 0" / ". backup" 等小写、数字开头或带路径/下划线后缀的续接属于同一参数路径，不得视作句末句号。
const SPACED_DOT_PATH_CONTINUATION =
  /^\.[ \t]+(?:[a-z0-9_]|[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+|_[A-Za-z0-9_-]+))/;

const EXACT_TARGET_CORE = String.raw`(?:enable[_-]?thinking|reasoning[_-]?effort|reasoning(?:[.-][ \t]*effort)?)`;
const EXACT_QUOTED_TARGET = new RegExp(
  String.raw`^${EXACT_TARGET_CORE}\.?$`,
  'i',
);
const TARGET_PREFIX_IN_QUOTES = new RegExp(
  String.raw`^(${EXACT_TARGET_CORE})(.*)$`,
  'is',
);
const TARGET_KEYWORD_IN_QUOTES = /enable[_-]?thinking|reasoning/i;
const REJECTION_BEFORE_QUOTE =
  /(?:(?:\b(?:unknown|unrecognized|unsupported|unexpected|invalid|extra)[ \t]+(?:request[ \t]+)?(?:parameters?|arguments?|fields?)(?:[ \t]+supplied)?)|(?:(?:未知|未识别|不支持|无法识别|无效|多余)(?:的)?(?:请求)?(?:参数名|参数|字段)))[ \t]*(?:[:=：]|is)?[ \t]*$/i;

const OPENING_TO_CLOSING_QUOTE: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  '`': '`',
  '“': '”',
  '‘': '’',
};

function isEscapedAt(text: string, index: number): boolean {
  let backslashCount = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashCount += 1;
  }
  return backslashCount % 2 === 1;
}

function isWordApostrophe(text: string, index: number): boolean {
  const ch = text[index];
  if (ch !== "'" && ch !== '’') return false;
  return index > 0 && /[A-Za-z0-9]/.test(text[index - 1]);
}

function isClosingWordApostrophe(text: string, index: number): boolean {
  const ch = text[index];
  if (ch !== "'" && ch !== '’') return false;
  return (
    index > 0 &&
    index + 1 < text.length &&
    /[A-Za-z0-9]/.test(text[index - 1]) &&
    /[A-Za-z]/.test(text[index + 1])
  );
}

function findMatchingClosingQuote(
  text: string,
  openIndex: number,
  closingQuote: string,
): number {
  for (let i = openIndex + 1; i < text.length; i += 1) {
    if (
      text[i] === closingQuote &&
      !isEscapedAt(text, i) &&
      !isClosingWordApostrophe(text, i)
    ) {
      return i;
    }
  }
  return -1;
}

function maskPreservingNewlines(span: string): string {
  const newlineCount = (span.match(/\r?\n/g) ?? []).length;
  return newlineCount > 0 ? ` __${'\n'.repeat(newlineCount)}__ ` : ' __ ';
}

/**
 * 在剥离括号旁述和按行切分之前，先在原始多行文本上扫描配对引号：
 * - 精准保留精确参数字面量（如 "reasoning.effort"）以及引号包住的完整错误句子（如 "Unsupported parameter: reasoning_effort"）；
 * - 屏蔽紧跟拒绝前缀或以参数字面量开头的扩展目标（如 "reasoning. effort. (Backup)"、"reasoning. effort.\n Backup"），
 *   并在替换跨行引号时保留换行符数量，防止把上下行合并为同一行。
 */
function sanitizeQuotedTargets(text: string): string {
  let result = '';
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    const closingQuote = OPENING_TO_CLOSING_QUOTE[ch];
    if (!closingQuote || isEscapedAt(text, i) || isWordApostrophe(text, i)) {
      result += ch;
      i += 1;
      continue;
    }

    const beforeQuote = result.slice(Math.max(0, result.length - 120));
    const hasRejectionPrefix = REJECTION_BEFORE_QUOTE.test(beforeQuote);
    const closeIndex = findMatchingClosingQuote(text, i, closingQuote);

    if (closeIndex === -1) {
      const rest = text.slice(i + 1);
      if (
        hasRejectionPrefix &&
        TARGET_KEYWORD_IN_QUOTES.test(rest) &&
        (!EXACT_QUOTED_TARGET.test(rest.trim()) || /[\r\n]/.test(rest))
      ) {
        result += maskPreservingNewlines(text.slice(i));
        break;
      }
      result += ch;
      i += 1;
      continue;
    }

    const content = text.slice(i + 1, closeIndex);
    const trimmed = content.trim();
    if (!TARGET_KEYWORD_IN_QUOTES.test(content)) {
      result += text.slice(i, closeIndex + 1);
      i = closeIndex + 1;
      continue;
    }

    if (!/[\r\n]/.test(content) && EXACT_QUOTED_TARGET.test(trimmed)) {
      result += text.slice(i, closeIndex + 1);
      i = closeIndex + 1;
      continue;
    }

    const prefixMatch = TARGET_PREFIX_IN_QUOTES.exec(trimmed);
    const strippedAfterPrefix = prefixMatch
      ? stripParentheticalRemarks(prefixMatch[2])
      : '';
    const isQuotedFullSentenceWithVerb =
      Boolean(prefixMatch) &&
      !/[\r\n]/.test(prefixMatch![2]) &&
      REJECTION_AFTER_TOKEN.test(strippedAfterPrefix);
    const isExtendedQuotedTarget =
      hasRejectionPrefix || (Boolean(prefixMatch) && !isQuotedFullSentenceWithVerb);

    if (isExtendedQuotedTarget) {
      result += maskPreservingNewlines(text.slice(i, closeIndex + 1));
      i = closeIndex + 1;
      continue;
    }

    // 整句错误被外层引号包裹（如 "Unknown parameter: 'reasoning. effort. (Backup)'"）：
    // 保留外层引号并继续向内扫描，避免放过内层扩展目标或误伤整句内的精确参数。
    result += ch;
    i += 1;
  }

  return result;
}

function tokenAdjacentToRejection(text: string, token: RegExp): boolean {
  const globalFlags = token.flags.includes('g') ? token.flags : `${token.flags}g`;
  const globalToken = new RegExp(token.source, globalFlags);
  for (const match of text.matchAll(globalToken)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const before = text.slice(Math.max(0, start - 80), start);
    const after = text.slice(end, end + 80);
    if (SPACED_DOT_PATH_CONTINUATION.test(after)) {
      continue;
    }
    if (REJECTION_BEFORE_TOKEN.test(before) || REJECTION_AFTER_TOKEN.test(after)) {
      return true;
    }
  }
  return false;
}

// 仅当括号内（去除外层空白与配对引号，允许尾部最多一个句号）整体精确等于目标参数名时才解包，
// 如 "Unknown parameter: (reasoning_effort)"；"Unknown parameter: ("reasoning. effort. Backup")"
// 与 "temperature (reasoning_effort)" 一律留给 stripParentheticalRemarks 整体剥离。
const EXACT_PARENTHESIZED_TARGET =
  String.raw`(?:enable[_-]?thinking|reasoning[_-]?effort|reasoning(?:[.-][ \t]*effort)?)\.?`;
const PARENTHESIZED_REJECTED_TARGET = new RegExp(
  String.raw`((?:(?:\b(?:unknown|unrecognized|unsupported|unexpected|invalid|extra)[ \t]+(?:request[ \t]+)?(?:parameters?|arguments?|fields?)(?:[ \t]+supplied)?)|(?:(?:未知|未识别|不支持|无法识别|无效|多余)(?:的)?(?:请求)?(?:参数名|参数|字段)))[ \t]*(?:[:=：]|is)?[ \t]*['"\`[“‘]?[ \t]*)[(（][ \t]*['"\`“‘]?[ \t]*(${EXACT_PARENTHESIZED_TARGET})[ \t]*['"\`”’]?[ \t]*[)）]`,
  'gi',
);

function unwrapParenthesizedRejectedTarget(text: string): string {
  return text.replace(PARENTHESIZED_REJECTED_TARGET, '$1$2');
}

function stripParentheticalRemarks(text: string): string {
  let current = text;
  let previous: string;
  do {
    previous = current;
    current = current.replace(/\([^()]*\)|（[^（）]*）/g, ' ');
  } while (current !== previous);
  return current;
}

function reasoningKeyFromStructuredPath(rawPath: string): ReasoningPayloadKey | null {
  const normalized = rawPath.trim().toLowerCase();
  const path = normalized.startsWith('body.')
    ? normalized.slice('body.'.length)
    : normalized;
  if (path === 'enable_thinking') return 'enable_thinking';
  if (path === 'reasoning_effort') return 'reasoning_effort';
  if (path === 'reasoning' || path === 'reasoning.effort') return 'reasoning';
  return null;
}

interface ParsedErrorBody {
  paramPaths: string[];
  messageText: string;
}

/**
 * 解析上游 JSON 错误体：优先提取结构化参数路径（error.param / detail[].loc 等），
 * 同时收集人类可读错误消息供纯文本回退判定；非 JSON 时整体按纯文本处理。
 */
function parseErrorBody(bodyText: string): ParsedErrorBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { paramPaths: [], messageText: bodyText };
  }

  const paramPaths: string[] = [];
  const messages: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4) return;
    if (typeof value === 'string') {
      if (value.trim()) messages.push(value.trim());
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const obj = value as Record<string, unknown>;
    if (typeof obj.param === 'string' && obj.param.trim()) {
      paramPaths.push(obj.param.trim());
    }
    if (Array.isArray(obj.loc)) {
      const loc = obj.loc
        .filter(
          (part): part is string | number =>
            typeof part === 'string' || typeof part === 'number',
        )
        .map(String);
      if (loc.length > 0) paramPaths.push(loc.join('.'));
    }
    if (typeof obj.msg === 'string' && obj.msg.trim()) messages.push(obj.msg.trim());
    if (typeof obj.message === 'string' && obj.message.trim()) {
      messages.push(obj.message.trim());
    }
    if (typeof obj.error === 'string' && obj.error.trim()) {
      messages.push(obj.error.trim());
    } else if (obj.error !== undefined) {
      visit(obj.error, depth + 1);
    }
    if (obj.detail !== undefined) visit(obj.detail, depth + 1);
    if (obj.details !== undefined) visit(obj.details, depth + 1);
  };
  visit(parsed, 0);
  return { paramPaths, messageText: messages.join('\n') };
}

/**
 * 低延迟模式 400 分级降级判定：仅当 HTTP 400 且错误体明确指向推理参数被拒时才返回对应字段。
 * - 存在结构化参数路径（error.param / detail[].loc）时仅按完整精确路径判定，绝不回退正文文本；
 * - 仅当完全无结构化路径时，才先还原括号包裹的目标参数、剥离独立括号旁述，再逐行做“拒绝语义 + 参数名邻近绑定”的纯文本判定，避免跨换行绑定；
 * - 无关 400（如 Unknown parameter: temperature、Model reasoning-preview not found）
 *   或仅泛化的 invalid_request_error 绝不返回任何字段。
 */
function detectRejectedReasoningFields(
  status: number,
  bodyText: string,
): ReasoningRejectionMatch {
  if (status !== 400) return { matched: false, specificKeys: [] };

  const { paramPaths, messageText } = parseErrorBody(bodyText);
  const specificKeys: ReasoningPayloadKey[] = [];
  const addKey = (key: ReasoningPayloadKey): void => {
    if (!specificKeys.includes(key)) specificKeys.push(key);
  };

  if (paramPaths.length > 0) {
    let hasUnrelatedPath = false;
    for (const path of paramPaths) {
      const key = reasoningKeyFromStructuredPath(path);
      if (key) addKey(key);
      else hasUnrelatedPath = true;
    }
    if (hasUnrelatedPath) return { matched: false, specificKeys: [] };
    return { matched: specificKeys.length > 0, specificKeys };
  }

  const text = stripParentheticalRemarks(
    sanitizeQuotedTargets(unwrapParenthesizedRejectedTarget(messageText)),
  ).trim();
  if (text) {
    for (const line of text.split(/\r?\n/)) {
      const trimmedLine = line.trim();
      if (!trimmedLine) continue;
      for (const { key, token } of REASONING_KEY_TOKEN_PATTERNS) {
        if (tokenAdjacentToRejection(trimmedLine, token)) addKey(key);
      }
    }
  }

  return {
    matched: specificKeys.length > 0,
    specificKeys,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new LlmRequestError(0, 'ABORTED', '请求已取消');
  }
}

interface TauriLlmRequest {
  targetUrl: string;
  apiKey?: string;
  payload: Record<string, unknown>;
}

interface TauriLlmResponse {
  status: number;
  contentType: string;
  body: string;
  retryAfter?: string;
}

/** 将 Rust `LlmError`（`{ status, code, message }`）映射为前端统一错误类型。 */
function mapTauriLlmError(error: unknown): LlmRequestError {
  if (error instanceof LlmRequestError) return error;
  if (isAbortError(error)) {
    return new LlmRequestError(0, 'ABORTED', '请求已取消');
  }
  if (error && typeof error === 'object') {
    const raw = error as { status?: unknown; code?: unknown; message?: unknown };
    const status =
      typeof raw.status === 'number' && Number.isFinite(raw.status) ? raw.status : 0;
    const rustCode = typeof raw.code === 'string' ? raw.code : '';
    const message = typeof raw.message === 'string' ? raw.message.trim() : '';
    if (rustCode || status > 0 || message) {
      let code: LlmErrorCode;
      if (rustCode === 'GATEWAY_TIMEOUT' || status === 504) {
        code = 'GATEWAY_TIMEOUT';
      } else if (rustCode === 'UPSTREAM_FETCH_ERROR') {
        code = 'NETWORK_ERROR';
      } else if (rustCode === 'REDIRECT_BLOCKED' || status === 403) {
        code = 'FORBIDDEN';
      } else if (rustCode === 'RESPONSE_TOO_LARGE' || status === 413) {
        code = 'PAYLOAD_TOO_LARGE';
      } else if (rustCode === 'ABORTED' || status === 499) {
        code = 'ABORTED';
      } else if (status > 0) {
        code = mapStatusToErrorCode(status);
      } else {
        code = 'NETWORK_ERROR';
      }
      return new LlmRequestError(
        status,
        code,
        message || `桌面端请求失败（${rustCode || status}）`,
      );
    }
  }
  const detail =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '未知错误';
  return new LlmRequestError(0, 'NETWORK_ERROR', `请求桌面端网络通道失败：${detail}`);
}

function parseTauriLlmResponse(raw: unknown): TauriLlmResponse {
  if (!raw || typeof raw !== 'object') {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', '桌面端请求通道返回了非法响应');
  }
  const obj = raw as {
    status?: unknown;
    contentType?: unknown;
    body?: unknown;
    retryAfter?: unknown;
  };
  if (typeof obj.status !== 'number' || typeof obj.body !== 'string') {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', '桌面端请求通道返回了非法响应');
  }
  // 与 Fetch Response.text() 一致：剥离单个前导 UTF-8 BOM。
  const body = obj.body.startsWith('\uFEFF') ? obj.body.slice(1) : obj.body;
  const retryAfter =
    typeof obj.retryAfter === 'string' && obj.retryAfter.trim()
      ? obj.retryAfter.trim()
      : undefined;
  return {
    status: obj.status,
    contentType: typeof obj.contentType === 'string' ? obj.contentType : '',
    body,
    ...(retryAfter ? { retryAfter } : {}),
  };
}

function createLlmRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `llm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 通过 Tauri IPC 调用 Rust 统一 LLM 请求通道（统一执行全局代理、超时与取消），
 * 支持请求前/请求中 AbortSignal 取消；取消时前端立即以 ABORTED 拒绝，
 * 并 best-effort 通知 Rust 侧中止正在进行的上游请求。
 */
async function invokeTauriLlmRequest(
  request: TauriLlmRequest,
  signal?: AbortSignal,
): Promise<TauriLlmResponse> {
  if (signal?.aborted) {
    throw new LlmRequestError(0, 'ABORTED', '请求已取消');
  }

  const requestId = createLlmRequestId();
  const invokePromise = invokeTauri<unknown>('llm_request', { request, requestId });
  const cancelRemote = () => {
    void invokeTauri<unknown>('llm_cancel', { requestId }).catch(() => {});
  };

  if (!signal) {
    try {
      return parseTauriLlmResponse(await invokePromise);
    } catch (error) {
      throw mapTauriLlmError(error);
    }
  }

  return await new Promise<TauriLlmResponse>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      cancelRemote();
      reject(new LlmRequestError(0, 'ABORTED', '请求已取消'));
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });

    invokePromise.then(
      (result) => {
        cleanup();
        if (settled) return;
        settled = true;
        try {
          resolve(parseTauriLlmResponse(result));
        } catch (error) {
          reject(mapTauriLlmError(error));
        }
      },
      (error) => {
        cleanup();
        if (settled) return;
        settled = true;
        reject(mapTauriLlmError(error));
      },
    );
  });
}

export async function completeLlmText(
  config: LlmConfig,
  messages: readonly LlmChatMessage[],
  options: LlmCompleteOptions = {},
): Promise<LlmCompleteResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const targetUrl = normalizeLlmApiUrl(config.apiUrl);
  const model = (options.modelOverride ?? config.model).trim();

  if (!targetUrl) {
    throw new LlmRequestError(400, 'UPSTREAM_ERROR', '请先填写大模型 API 地址');
  }
  if (!model) {
    throw new LlmRequestError(400, 'UPSTREAM_ERROR', '请先填写模型名称');
  }

  const effectiveMaxTokens =
    options.maxTokens ?? (config.maxTokens > 0 ? config.maxTokens : undefined);

  const payload = buildLlmPayload(targetUrl, messages, {
    model,
    temperature: options.temperature ?? config.temperature,
    maxTokens: effectiveMaxTokens,
    sendSystemPrompt: config.sendSystemPrompt,
    lowLatencyMode: config.lowLatencyMode === true,
  });

  const startedAt = Date.now();
  const isDesktopRuntime = isTauriRuntime();

  type LlmTransportResponse = Pick<Response, 'ok' | 'status' | 'headers'>;

  const sendRequest = async (): Promise<{
    response: LlmTransportResponse;
    responseText: string;
  }> => {
    // 首发与每次重试统一在入口检查取消状态，避免取消后继续发起请求。
    throwIfAborted(options.signal);

    // 桌面端始终走 Rust 统一请求通道（统一执行全局代理、超时与取消）。
    if (isDesktopRuntime) {
      let tauriResponse: TauriLlmResponse;
      try {
        const apiKey = config.apiKey.trim();
        tauriResponse = await invokeTauriLlmRequest(
          {
            targetUrl,
            ...(apiKey ? { apiKey } : {}),
            payload,
          },
          options.signal,
        );
      } catch (error) {
        if (error instanceof LlmRequestError) throw error;
        if (isAbortError(error) || options.signal?.aborted) {
          throw new LlmRequestError(0, 'ABORTED', '请求已取消');
        }
        throw mapTauriLlmError(error);
      }
      throwIfAborted(options.signal);
      const responseHeaders: Record<string, string> = {};
      if (tauriResponse.contentType) {
        responseHeaders['content-type'] = tauriResponse.contentType;
      }
      if (tauriResponse.retryAfter) {
        responseHeaders['retry-after'] = tauriResponse.retryAfter;
      }
      return {
        response: {
          ok: tauriResponse.status >= 200 && tauriResponse.status < 300,
          status: tauriResponse.status,
          headers: new Headers(responseHeaders),
        },
        responseText: tauriResponse.body,
      };
    }

    // 非 Tauri 预览环境（如纯浏览器开发预览）：退回标准 fetch 直接请求目标端点。
    let response: Response;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    const apiKey = config.apiKey.trim();
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    try {
      response = await fetchFn(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: options.signal,
      });
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) {
        throw new LlmRequestError(0, 'ABORTED', '请求已取消');
      }
      const detail = error instanceof Error ? error.message : '网络请求失败';
      throw new LlmRequestError(
        0,
        'NETWORK_ERROR',
        `预览环境请求失败（桌面端请使用应用内统一请求与全局代理，避免浏览器跨域与网络限制）：${detail}`,
      );
    }

    // 读响应体阶段同样可能因用户点「停止」而触发 AbortError：
    // 必须与 fetch 阶段一致映射为 ABORTED，避免误报「审阅出错」。
    let responseText: string;
    try {
      responseText = await response.text();
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) {
        throw new LlmRequestError(0, 'ABORTED', '请求已取消');
      }
      const detail = error instanceof Error ? error.message : '读取响应内容失败';
      throw new LlmRequestError(0, 'NETWORK_ERROR', `读取上游响应失败：${detail}`);
    }

    // 即使 fetchImpl 忽略 signal，读体完成后的取消也必须立即生效，不再处理响应或重试。
    throwIfAborted(options.signal);
    return { response, responseText };
  };

  let { response, responseText } = await sendRequest();
  throwIfAborted(options.signal);

  // 低延迟参数零风险自动降级（最多两轮、每轮仅剥离 payload 中实际存在且明确被拒的字段）：
  // - 错误仍指向已剥离字段或指向无关参数时，交集为空，直接返回本次上游 400，绝不重试；
  // - 只有明确指出剩余推理参数被拒时才继续下一轮剥离（硬上限 2 次重试）。
  if (config.lowLatencyMode === true && !response.ok && response.status === 400) {
    for (let round = 0; round < 2; round += 1) {
      throwIfAborted(options.signal);
      const presentKeys = getPresentReasoningPayloadKeys(payload);
      if (presentKeys.length === 0) break;
      const rejection = detectRejectedReasoningFields(response.status, responseText);
      if (!rejection.matched) break;

      const keysToStrip = presentKeys.filter((key) =>
        rejection.specificKeys.includes(key),
      );
      if (keysToStrip.length === 0) break;
      for (const key of keysToStrip) {
        delete payload[key];
      }
      ({ response, responseText } = await sendRequest());
      throwIfAborted(options.signal);
      if (response.ok || response.status !== 400) break;
    }
  }

  if (!response.ok) {
    const code = mapStatusToErrorCode(response.status);
    const retryAfterHeader = response.headers.get('retry-after');
    const retryAfterSec = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : NaN;
    const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : undefined;
    const msg = parseErrorMessage(responseText, `HTTP ${response.status} 请求失败`);
    throw new LlmRequestError(response.status, code, msg, retryAfterMs);
  }

  let data: unknown;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', '上游返回的响应不是合法 JSON');
  }

  const text = extractLlmResponseText(data);
  const usage = extractLlmUsage(data);
  return {
    text,
    raw: data,
    latencyMs: Date.now() - startedAt,
    ...(usage ? { usage } : {}),
  };
}

export async function testLlmConnection(
  config: LlmConfig,
  signal?: AbortSignal,
): Promise<{ ok: true; reply: string; latencyMs: number }> {
  const result = await completeLlmText(
    config,
    [
      { role: 'system', content: 'You are a connectivity test assistant. Reply briefly with OK.' },
      { role: 'user', content: 'Ping' },
    ],
    { maxTokens: 16, temperature: 0, signal },
  );
  return {
    ok: true,
    reply: result.text.trim().slice(0, 60),
    latencyMs: result.latencyMs,
  };
}
