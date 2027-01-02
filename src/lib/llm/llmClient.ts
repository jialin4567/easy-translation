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
    streamKeepAlive?: boolean;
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
    if (options.streamKeepAlive === true) {
      payload.stream = true;
    }
    return payload;
  }

  const payload: Record<string, unknown> = {
    model: options.model,
    messages: effectiveMessages.map((m) => ({ role: m.role, content: m.content })),
    stream: options.streamKeepAlive === true,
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
    Partial<Pick<LlmConfig, 'maxTokens' | 'sendSystemPrompt' | 'lowLatencyMode' | 'streamKeepAlive'>>,
  messages: readonly LlmChatMessage[],
): number {
  const targetUrl = normalizeLlmApiUrl(config.apiUrl);
  const payload = buildLlmPayload(targetUrl, messages, {
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens && config.maxTokens > 0 ? config.maxTokens : undefined,
    sendSystemPrompt: config.sendSystemPrompt ?? true,
    lowLatencyMode: config.lowLatencyMode ?? false,
    streamKeepAlive: config.streamKeepAlive === true,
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

function tryExtractLlmResponseText(obj: Record<string, unknown>): string | undefined {
  // 1. Standard /chat/completions
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const firstRaw = obj.choices[0];
    const first =
      firstRaw && typeof firstRaw === 'object'
        ? (firstRaw as Record<string, unknown>)
        : undefined;
    const messageRaw = first?.message;
    const message =
      messageRaw && typeof messageRaw === 'object'
        ? (messageRaw as Record<string, unknown>)
        : undefined;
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

  return undefined;
}

/**
 * 从 /chat/completions 或 /responses 返回 JSON 中提取纯文本内容。
 */
export function extractLlmResponseText(data: unknown): string {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', '模型返回了非 JSON 对象响应');
  }
  const text = tryExtractLlmResponseText(data as Record<string, unknown>);
  if (text !== undefined) return text;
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

function stripLeadingBom(body: string): string {
  return body.startsWith('\uFEFF') ? body.slice(1) : body;
}

function normalizeSseNewlines(body: string): string {
  return body.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function splitLogicalLines(normalized: string): string[] {
  const lines = normalized.split('\n');
  if (normalized.endsWith('\n')) lines.pop();
  return lines;
}

function parseSseFieldLine(line: string): [string, string] {
  const index = line.indexOf(':');
  if (index === -1) return [line, ''];
  const field = line.slice(0, index);
  let value = line.slice(index + 1);
  if (value.startsWith(' ')) value = value.slice(1);
  return [field, value];
}

function isSseContentType(contentType: string | null | undefined): boolean {
  return typeof contentType === 'string' && contentType.toLowerCase().includes('text/event-stream');
}

/**
 * 与 Rust `sniff_sse_body` 对齐：仅在规范化后的首个逻辑 SSE 行域为 data/event 时判定为 SSE，
 * 允许 BOM、空行与注释 / id / retry 前导行；其他首行（如 JSON `{`）一律返回 false。
 */
function sniffSseBody(responseBody: string): boolean {
  const normalized = normalizeSseNewlines(stripLeadingBom(responseBody));
  for (const line of splitLogicalLines(normalized)) {
    if (line === '') continue;
    if (line.startsWith(':')) continue;
    const [field] = parseSseFieldLine(line);
    if (field === 'data' || field === 'event') return true;
    if (field === 'id' || field === 'retry') continue;
    return false;
  }
  return false;
}

interface UpstreamSseError {
  status?: number;
  code?: string;
  errorType?: string;
  message?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readSseStatusCode(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= 65535) {
      return value;
    }
    return undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (parsed >= 0 && parsed <= 65535) return parsed;
    }
  }
  return undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function mergeUpstreamSseErrorFields(
  obj: Record<string, unknown>,
  info: UpstreamSseError,
): void {
  if (info.status === undefined) {
    for (const key of ['status', 'status_code', 'statusCode']) {
      const status = readSseStatusCode(obj[key]);
      if (status !== undefined) {
        info.status = status;
        break;
      }
    }
  }
  if (info.code === undefined) {
    for (const key of ['code', 'error_code']) {
      const code = readNonEmptyString(obj[key]);
      if (code !== undefined) {
        info.code = code;
        break;
      }
    }
  }
  if (info.errorType === undefined) {
    for (const key of ['type', 'error_type']) {
      const errorType = readNonEmptyString(obj[key]);
      if (errorType !== undefined) {
        info.errorType = errorType;
        break;
      }
    }
  }
  if (info.message === undefined) {
    for (const key of ['message', 'detail']) {
      const message = readNonEmptyString(obj[key]);
      if (message !== undefined) {
        info.message = message;
        break;
      }
    }
  }
}

function sseErrorMessageFromValue(value: unknown): string | undefined {
  if (typeof value === 'string') return readNonEmptyString(value);
  const obj = asRecord(value);
  if (!obj) return undefined;
  for (const key of ['message', 'detail', 'error']) {
    const found = sseErrorMessageFromValue(obj[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function extractSseErrorMessage(obj: Record<string, unknown>): string | undefined {
  for (const key of ['error', 'message', 'detail']) {
    const found = sseErrorMessageFromValue(obj[key]);
    if (found !== undefined) return found;
  }
  const responseObj = asRecord(obj.response);
  if (responseObj) {
    for (const key of ['error', 'message', 'detail']) {
      const found = sseErrorMessageFromValue(responseObj[key]);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function extractUpstreamSseError(value: unknown): UpstreamSseError {
  const info: UpstreamSseError = {};
  const root = asRecord(value);
  if (!root) return info;

  const errorValue = root.error;
  if (errorValue !== undefined && errorValue !== null) {
    const errorObj = asRecord(errorValue);
    if (errorObj) {
      mergeUpstreamSseErrorFields(errorObj, info);
    } else if (info.message === undefined) {
      info.message = readNonEmptyString(errorValue);
    }
  }

  const responseObj = asRecord(root.response);
  if (responseObj) {
    const responseError = asRecord(responseObj.error);
    if (responseError) {
      mergeUpstreamSseErrorFields(responseError, info);
    }
    if (info.status === undefined) {
      for (const key of ['status', 'status_code', 'statusCode']) {
        const status = readSseStatusCode(responseObj[key]);
        if (status !== undefined) {
          info.status = status;
          break;
        }
      }
    }
    if (info.code === undefined) {
      for (const key of ['code', 'error_code']) {
        const code = readNonEmptyString(responseObj[key]);
        if (code !== undefined) {
          info.code = code;
          break;
        }
      }
    }
  }

  mergeUpstreamSseErrorFields(root, info);
  return info;
}

function upstreamSseErrorFromParsed(
  parsed: unknown,
  fallbackMessage: string,
): UpstreamSseError {
  const info = extractUpstreamSseError(parsed);
  if (info.message === undefined) info.message = fallbackMessage;
  return info;
}

const SSE_AUTH_401_CODES = new Set([
  'INVALID_API_KEY',
  'AUTHENTICATION_ERROR',
  'AUTH_ERROR',
  'UNAUTHORIZED',
]);
const SSE_AUTH_403_CODES = new Set([
  'FORBIDDEN',
  'PERMISSION_ERROR',
  'PERMISSION_DENIED',
  'INSUFFICIENT_QUOTA',
]);
const SSE_RATE_LIMIT_CODES = new Set([
  'RATE_LIMIT',
  'RATE_LIMIT_ERROR',
  'RATE_LIMIT_EXCEEDED',
  'TOO_MANY_REQUESTS',
  'RESOURCE_EXHAUSTED',
]);
const SSE_TIMEOUT_CODES = new Set([
  'GATEWAY_TIMEOUT',
  'GATEWAY_TIMEOUT_ERROR',
  'REQUEST_TIMEOUT',
  'TIMEOUT',
  'TIMEOUT_ERROR',
]);
const SSE_PAYLOAD_TOO_LARGE_CODES = new Set([
  'PAYLOAD_TOO_LARGE',
  'RESPONSE_TOO_LARGE',
]);
const SSE_ABORTED_CODES = new Set(['ABORTED', 'CANCELLED', 'CANCELED']);
const MAX_STREAMING_RESPONSE_BYTES = 20 * 1024 * 1024;
const DEFAULT_SSE_ERROR_MESSAGE = '上游返回流式错误';

function normalizeSseErrorToken(value: string | undefined): string {
  return value ? value.trim().toUpperCase() : '';
}

function resolveSseErrorStatus(upstream: UpstreamSseError): {
  status: number;
  code: LlmErrorCode;
} {
  const rawStatus = upstream.status;
  const codeToken = normalizeSseErrorToken(upstream.code);
  const typeToken = normalizeSseErrorToken(upstream.errorType);
  const hasCode = (set: ReadonlySet<string>): boolean =>
    set.has(codeToken) || set.has(typeToken);

  if (
    rawStatus === 401 ||
    rawStatus === 403 ||
    hasCode(SSE_AUTH_401_CODES) ||
    hasCode(SSE_AUTH_403_CODES)
  ) {
    const status =
      rawStatus === 401 || rawStatus === 403
        ? rawStatus
        : hasCode(SSE_AUTH_403_CODES)
          ? 403
          : 401;
    return { status, code: mapStatusToErrorCode(status) };
  }

  if (rawStatus === 429 || hasCode(SSE_RATE_LIMIT_CODES)) {
    return { status: 429, code: mapStatusToErrorCode(429) };
  }

  if (
    rawStatus === 408 ||
    rawStatus === 504 ||
    hasCode(SSE_TIMEOUT_CODES)
  ) {
    const status = rawStatus === 408 ? 408 : 504;
    return { status, code: 'GATEWAY_TIMEOUT' };
  }

  if (rawStatus === 413 || hasCode(SSE_PAYLOAD_TOO_LARGE_CODES)) {
    return { status: 413, code: mapStatusToErrorCode(413) };
  }

  if (rawStatus === 499 || hasCode(SSE_ABORTED_CODES)) {
    return { status: 499, code: 'ABORTED' };
  }

  if (rawStatus !== undefined && rawStatus >= 0 && rawStatus <= 599) {
    return { status: rawStatus, code: mapStatusToErrorCode(rawStatus) };
  }

  return { status: 502, code: 'INVALID_RESPONSE' };
}

const MAX_JSON_SCAN_STEPS = 50_000;

type BalancedJsonScanResult = 'found' | 'clean' | 'unverified';

function containsBalancedJsonContainer(
  text: string,
  depth: number,
): BalancedJsonScanResult {
  let steps = 0;

  for (let start = 0; start < text.length; start += 1) {
    const opener = text[start];
    if (opener === '{' || opener === '[') {
      const stack: Array<'}' | ']'> = [opener === '{' ? '}' : ']'];
      let inString = false;
      let escaped = false;
      for (let i = start + 1; i < text.length; i += 1) {
        if (++steps > MAX_JSON_SCAN_STEPS) return 'unverified';
        const ch = text[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          stack.push('}');
        } else if (ch === '[') {
          stack.push(']');
        } else if (ch === '}' || ch === ']') {
          if (stack[stack.length - 1] !== ch) break;
          stack.pop();
          if (stack.length === 0) {
            const candidate = text.slice(start, i + 1);
            try {
              const parsed = JSON.parse(candidate) as unknown;
              if (parsed !== null && typeof parsed === 'object') {
                return 'found';
              }
            } catch {
              // 非法 JSON 片段继续向后扫描更内层或后续容器。
            }
            break;
          }
        }
      }
      continue;
    }

    if (opener === '"') {
      if (depth >= 3) return 'unverified';
      let escaped = false;
      for (let i = start + 1; i < text.length; i += 1) {
        if (++steps > MAX_JSON_SCAN_STEPS) return 'unverified';
        const ch = text[i];
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          const candidate = text.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate) as unknown;
            if (
              typeof parsed === 'string' &&
              looksLikeSerializedUpstreamJson(parsed, depth + 1)
            ) {
              return 'found';
            }
          } catch {
            // 非法 JSON 字符串字面量，忽略。
          }
          break;
        }
      }
    }
  }

  return 'clean';
}

function looksLikeSerializedUpstreamJson(message: string, depth = 0): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (/^[[{]/.test(trimmed)) return true;
  if (/^"/.test(trimmed)) {
    if (depth >= 3) return true;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        typeof parsed === 'string' &&
        looksLikeSerializedUpstreamJson(parsed, depth + 1)
      ) {
        return true;
      }
      if (parsed && typeof parsed === 'object') return true;
    } catch {
      // 非法 JSON 引号开头文本继续走下方内嵌 JSON 特征检测。
    }
  }
  if (/[[{]\s*["[\]{}]/.test(trimmed)) return true;
  if (/\\"[^"\\]+\\"\s*:/.test(trimmed)) return true;
  if (/(?:^|[\s:=(])\{[^{}]*"[^"]+"\s*:/.test(trimmed)) return true;
  if (/(?:^|[\s:=(])\[[^[\]]*\{/.test(trimmed)) return true;
  if (/(?:^|[\s:=(])\{[^{}]*\\"/.test(trimmed)) return true;
  if (containsBalancedJsonContainer(trimmed, depth) !== 'clean') return true;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object') return true;
  } catch {
    // 普通短错误文本不是 JSON。
  }
  return false;
}

function sanitizeSseUserMessage(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (looksLikeSerializedUpstreamJson(trimmed)) return undefined;
  return trimmed.slice(0, 300) || undefined;
}

function throwSseUpstreamError(upstream: UpstreamSseError, fallbackMessage: string): never {
  const message =
    sanitizeSseUserMessage(upstream.message) ??
    sanitizeSseUserMessage(fallbackMessage) ??
    DEFAULT_SSE_ERROR_MESSAGE;
  const resolved = resolveSseErrorStatus(upstream);
  throw new LlmRequestError(resolved.status, resolved.code, message);
}

interface SseParseState {
  text: string;
  usage?: LlmUsage;
  sawDone: boolean;
  sawFinishReason: boolean;
  sawResponseCompleted: boolean;
}

function createSseParseState(): SseParseState {
  return {
    text: '',
    sawDone: false,
    sawFinishReason: false,
    sawResponseCompleted: false,
  };
}

function parseSseJsonData(
  data: string,
): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(data) };
  } catch {
    return { ok: false };
  }
}

/**
 * 处理单个已按空行完整分帧的 SSE 事件；返回值表示是否到达确定性终态事件。
 * 与 Rust `ai_jobs/protocol.rs::handle_sse_event` 保持严格顺序与语义一致。
 */
function handleSseEvent(
  eventNameRaw: string | undefined,
  data: string,
  state: SseParseState,
): boolean {
  const eventName = eventNameRaw?.trim() || undefined;
  const dataTrimmed = data.trim();

  if (eventName === 'error' || eventName === 'response.failed') {
    const emptyFallback = `上游返回了 SSE ${eventName} 事件`;
    if (dataTrimmed === '') {
      throwSseUpstreamError({}, emptyFallback);
    }
    const parsedResult = parseSseJsonData(dataTrimmed);
    if (!parsedResult.ok) {
      // 无法结构化解析的显式失败帧永远不回显原始 data，避免上游 JSON 进入用户可见错误。
      throwSseUpstreamError({ message: emptyFallback }, emptyFallback);
    }
    const parsedObj = asRecord(parsedResult.value);
    const fallback = parsedObj
      ? extractSseErrorMessage(parsedObj) ?? emptyFallback
      : emptyFallback;
    const upstream = upstreamSseErrorFromParsed(parsedResult.value, fallback);
    throwSseUpstreamError(upstream, fallback);
  }

  if (dataTrimmed === '') {
    return false;
  }

  if (dataTrimmed === '[DONE]') {
    state.sawDone = true;
    return true;
  }

  const parsedResult = parseSseJsonData(data);
  if (!parsedResult.ok) {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', 'SSE 事件数据不是合法 JSON');
  }
  const parsedObj = asRecord(parsedResult.value);
  if (!parsedObj) {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', 'SSE 事件数据不是 JSON 对象');
  }

  if (parsedObj.error !== undefined && parsedObj.error !== null) {
    const fallback =
      sseErrorMessageFromValue(parsedObj.error) ??
      extractSseErrorMessage(parsedObj) ??
      '上游返回了错误信息';
    const upstream = upstreamSseErrorFromParsed(parsedObj, fallback);
    throwSseUpstreamError(upstream, fallback);
  }

  const jsonTypeRaw = typeof parsedObj.type === 'string' ? parsedObj.type.trim() : '';
  const jsonType = jsonTypeRaw || undefined;
  const effectiveType = jsonType ?? eventName;
  if (jsonType === 'error' || jsonType === 'response.failed' || eventName === 'response.failed') {
    const fallback =
      extractSseErrorMessage(parsedObj) ??
      `上游返回错误事件：${effectiveType ?? 'error'}`;
    const upstream = upstreamSseErrorFromParsed(parsedObj, fallback);
    throwSseUpstreamError(upstream, fallback);
  }

  const usageValue = parsedObj.usage;
  if (usageValue && typeof usageValue === 'object' && !Array.isArray(usageValue)) {
    const nextUsage = extractLlmUsage(parsedObj);
    if (nextUsage) state.usage = nextUsage;
  }

  const choices = parsedObj.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = asRecord(choices[0]);
    if (first) {
      const delta = first.delta;
      const deltaObj = asRecord(delta);
      if (deltaObj) {
        if (deltaObj.content !== undefined) {
          state.text += extractTextFromContentField(deltaObj.content);
        }
      } else if (delta === undefined || delta === null) {
        const message = asRecord(first.message);
        if (message && message.content !== undefined) {
          state.text += extractTextFromContentField(message.content);
        }
      }
      if (
        typeof first.finish_reason === 'string' &&
        first.finish_reason.trim() !== ''
      ) {
        state.sawFinishReason = true;
      }
    }
  }

  if (
    effectiveType === 'response.output_text.delta' &&
    typeof parsedObj.delta === 'string'
  ) {
    state.text += parsedObj.delta;
  }

  const isCompletedType =
    jsonType === 'response.completed' || jsonType === 'response.incomplete';
  const isCompletedEvent =
    eventName === 'response.completed' || eventName === 'response.incomplete';
  if (isCompletedType || isCompletedEvent) {
    state.sawResponseCompleted = true;
    const responseObj = asRecord(parsedObj.response);
    if (responseObj) {
      const responseUsage = responseObj.usage;
      if (
        responseUsage &&
        typeof responseUsage === 'object' &&
        !Array.isArray(responseUsage)
      ) {
        const nextUsage = extractLlmUsage(responseObj);
        if (nextUsage) state.usage = nextUsage;
      }
      if (state.text.trim() === '') {
        const fallback = tryExtractLlmResponseText(responseObj);
        if (fallback !== undefined) state.text += fallback;
      }
    }
    if (state.text.trim() === '') {
      const fallback = tryExtractLlmResponseText(parsedObj);
      if (fallback !== undefined) state.text += fallback;
    }
    return true;
  }

  return false;
}

function extractLlmTextAndUsageSse(
  responseBody: string,
): { text: string; usage?: LlmUsage } {
  const normalized = normalizeSseNewlines(stripLeadingBom(responseBody));
  const state = createSseParseState();
  let currentEvent: string | undefined;
  let currentData: string[] = [];
  let stopped = false;

  for (const line of splitLogicalLines(normalized)) {
    if (line === '') {
      if (currentEvent !== undefined || currentData.length > 0) {
        const eventName = currentEvent;
        const data = currentData.join('\n');
        currentEvent = undefined;
        currentData = [];
        if (handleSseEvent(eventName, data, state)) {
          stopped = true;
          break;
        }
      }
      continue;
    }
    if (line.startsWith(':')) continue;
    const [field, value] = parseSseFieldLine(line);
    if (field === 'data') {
      currentData.push(value);
    } else if (field === 'event') {
      const trimmed = value.trim();
      currentEvent = trimmed === '' ? undefined : trimmed;
    }
  }

  if (!stopped && (currentEvent !== undefined || currentData.length > 0)) {
    // EOF 处未以空行结束的事件属于不完整分帧：不写入文本、usage 或完成标志，
    // 但仍上报其中明确携带的上游错误（与 Rust protocol.rs 一致）。
    handleSseEvent(currentEvent, currentData.join('\n'), createSseParseState());
  }

  if (!state.sawDone && !state.sawFinishReason && !state.sawResponseCompleted) {
    throw new LlmRequestError(
      502,
      'INVALID_RESPONSE',
      '流式响应在收到结束标记前中断，输出可能被截断',
    );
  }
  if (state.text.trim() === '') {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', '无法从模型响应中解析文本内容');
  }
  return {
    text: state.text,
    ...(state.usage ? { usage: state.usage } : {}),
  };
}

interface ParsedLlmResponseBody {
  text: string;
  usage?: LlmUsage;
  raw?: unknown;
}

function extractLlmTextAndUsageFromResponse(
  responseBody: string,
  contentType: string | undefined,
  allowSseSniff: boolean,
): ParsedLlmResponseBody {
  const withoutBom = stripLeadingBom(responseBody);
  const trimmedStart = withoutBom.trimStart();
  const startsWithJsonObject = trimmedStart.startsWith('{');
  const soundsSse =
    isSseContentType(contentType) || (allowSseSniff && sniffSseBody(responseBody));
  if (!startsWithJsonObject && soundsSse) {
    return extractLlmTextAndUsageSse(responseBody);
  }

  let data: unknown;
  try {
    data = JSON.parse(withoutBom.trim());
  } catch {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', '上游返回的响应不是合法 JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new LlmRequestError(502, 'INVALID_RESPONSE', '模型返回了非 JSON 对象响应');
  }
  const text = extractLlmResponseText(data);
  const usage = extractLlmUsage(data);
  return {
    text,
    ...(usage ? { usage } : {}),
    raw: data,
  };
}

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

function isAsciiWhitespaceByte(byte: number): boolean {
  return (
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x0a ||
    byte === 0x0d ||
    byte === 0x0c
  );
}

/**
 * 按顺序扫描尚未拼接的原始字节片段；返回 `null` 表示当前字节不足
 * （例如 BOM 被拆开或仅有空白），需要继续等待。
 */
function bodyStartsLikeSse(
  priorChunks: readonly Uint8Array[],
  nextChunk: Uint8Array,
): boolean | null {
  const head: number[] = [];
  let bodyByteIndexAfterHead = 0;
  const allChunks = [...priorChunks, nextChunk];

  for (const chunk of allChunks) {
    for (let i = 0; i < chunk.length; i += 1) {
      const byte = chunk[i];
      if (head.length < UTF8_BOM.length) {
        head.push(byte);
        continue;
      }
      if (bodyByteIndexAfterHead === 0) {
        const hasBom = UTF8_BOM.every((b, idx) => head[idx] === b);
        if (!hasBom) {
          for (const headByte of head) {
            if (!isAsciiWhitespaceByte(headByte)) {
              return headByte !== 0x7b && headByte !== 0x5b;
            }
          }
        }
      }
      bodyByteIndexAfterHead += 1;
      if (!isAsciiWhitespaceByte(byte)) {
        return byte !== 0x7b && byte !== 0x5b;
      }
    }
  }

  if (head.length < UTF8_BOM.length) {
    const matchesBomPrefix = head.every((b, idx) => b === UTF8_BOM[idx]);
    if (matchesBomPrefix) return null;
    for (const headByte of head) {
      if (!isAsciiWhitespaceByte(headByte)) {
        return headByte !== 0x7b && headByte !== 0x5b;
      }
    }
    return null;
  }

  if (bodyByteIndexAfterHead === 0) {
    const hasBom = UTF8_BOM.every((b, idx) => head[idx] === b);
    if (!hasBom) {
      for (const headByte of head) {
        if (!isAsciiWhitespaceByte(headByte)) {
          return headByte !== 0x7b && headByte !== 0x5b;
        }
      }
    }
  }

  return null;
}

export type SseTerminalFeedResult =
  | { status: 'continue' }
  | { status: 'terminal'; end: number }
  | { status: 'exceeded' };

/**
 * 流式读取原始字节时的确定性终态检测器：仅观察以真实空行完整分帧的事件，
 * 直接在 UTF-8 原始字节上按剩余预算上限判定 BOM、跨块 CRLF 与终态空行偏移，
 * 不会因 finish_reason 提前停止（与 Rust SseTerminalDetector 对齐）。
 */
export class SseTerminalStreamDetector {
  private lineChunks: Uint8Array[] = [];
  private lineByteLength = 0;
  private dataLines: string[] = [];
  private eventName: string | undefined;
  private afterCr = false;
  private pendingTerminalCr = false;
  private bomPending: number[] = [];
  private bomDone = false;
  private totalScannedBytes = 0;
  private readonly lineDecoder = new TextDecoder();

  get scannedBytes(): number {
    return this.totalScannedBytes;
  }

  get bufferedLineBytes(): number {
    return this.lineByteLength;
  }

  /**
   * 喂入任意边界的原始字节并受 `remainingBudgetBytes` 严格约束：
   * 超过预算的字节不会进入行缓冲或解码（仅在终态 CR 恰好落于预算末字节时探测 1 字节是否为 LF）。
   */
  feed(
    bytes: Uint8Array,
    remainingBudgetBytes = Number.POSITIVE_INFINITY,
  ): SseTerminalFeedResult {
    const budgetLimit = Number.isFinite(remainingBudgetBytes)
      ? Math.max(0, Math.floor(remainingBudgetBytes))
      : bytes.length;

    if (this.pendingTerminalCr) {
      if (bytes.length === 0) return { status: 'continue' };
      this.pendingTerminalCr = false;
      this.afterCr = false;
      this.totalScannedBytes += 1;
      // 上一块恰好在终态空行的 `\r` 处结束：只有看到下一字节才能区分 CRLF
      // （紧随 `\n`，纳入该字节）与独立 CR（非 `\n`，不吞入下一帧任何字节）。
      if (bytes[0] === 0x0a) {
        return budgetLimit < 1
          ? { status: 'exceeded' }
          : { status: 'terminal', end: 1 };
      }
      return { status: 'terminal', end: 0 };
    }

    const scanLimit = Math.min(bytes.length, budgetLimit);
    let start = 0;
    if (!this.bomDone) {
      const pendingBefore = this.bomPending.length;
      let index = 0;
      while (index < scanLimit) {
        this.bomPending.push(bytes[index]);
        this.totalScannedBytes += 1;
        index += 1;
        const matchesBomPrefix = this.bomPending.every(
          (b, idx) => b === UTF8_BOM[idx],
        );
        if (!matchesBomPrefix) {
          this.bomDone = true;
          const pending = this.bomPending;
          this.bomPending = [];
          for (
            let pendingIndex = 0;
            pendingIndex < pending.length;
            pendingIndex += 1
          ) {
            const pendingByte = pending[pendingIndex];
            if (pendingByte === 0x0d) {
              this.afterCr = true;
              if (this.finishCurrentLine()) {
                const currentIndex = Math.max(0, pendingIndex - pendingBefore);
                const nextIndex = Math.min(currentIndex, index - 1) + 1;
                return this.finishTerminalCr(bytes, nextIndex, scanLimit);
              }
            } else if (pendingByte === 0x0a) {
              if (this.afterCr) {
                this.afterCr = false;
              } else if (this.finishCurrentLine()) {
                const currentIndex = Math.max(0, pendingIndex - pendingBefore);
                const nextIndex = Math.min(currentIndex, index - 1) + 1;
                return { status: 'terminal', end: nextIndex };
              }
            } else {
              this.afterCr = false;
              this.appendLineChunk(Uint8Array.of(pendingByte));
            }
          }
          break;
        }
        if (this.bomPending.length === UTF8_BOM.length) {
          this.bomDone = true;
          this.bomPending = [];
          break;
        }
      }
      if (!this.bomDone) {
        return bytes.length > scanLimit
          ? { status: 'exceeded' }
          : { status: 'continue' };
      }
      start = index;
    }

    let lineStart = start;
    for (let index = start; index < scanLimit; index += 1) {
      const byte = bytes[index];
      this.totalScannedBytes += 1;
      if (byte === 0x0d) {
        const segment = bytes.subarray(lineStart, index);
        lineStart = index + 1;
        this.afterCr = true;
        if (this.finishCurrentLine(segment)) {
          return this.finishTerminalCr(bytes, index + 1, scanLimit);
        }
      } else if (byte === 0x0a) {
        if (this.afterCr) {
          this.afterCr = false;
          lineStart = index + 1;
        } else {
          const segment = bytes.subarray(lineStart, index);
          lineStart = index + 1;
          if (this.finishCurrentLine(segment)) {
            return { status: 'terminal', end: index + 1 };
          }
        }
      } else {
        this.afterCr = false;
      }
    }

    if (bytes.length > scanLimit) {
      return { status: 'exceeded' };
    }
    if (lineStart < scanLimit) {
      this.appendLineChunk(bytes.slice(lineStart, scanLimit));
    }
    return { status: 'continue' };
  }

  private finishTerminalCr(
    bytes: Uint8Array,
    nextIndex: number,
    scanLimit: number,
  ): SseTerminalFeedResult {
    if (nextIndex < scanLimit) {
      this.afterCr = false;
      return {
        status: 'terminal',
        end: bytes[nextIndex] === 0x0a ? nextIndex + 1 : nextIndex,
      };
    }
    if (scanLimit < bytes.length) {
      // 终态 CR 恰好落在预算末字节且同分片还有后续字节：仅做 1 字节边界探测以区分 CRLF 与独立 CR。
      this.totalScannedBytes += 1;
      this.afterCr = false;
      return bytes[nextIndex] === 0x0a
        ? { status: 'exceeded' }
        : { status: 'terminal', end: nextIndex };
    }
    // 块在终态空行末尾 `\r` 处结束时等待下一字节或 EOF，确保原始字节
    // 与未拆块完全一致；若连接保持打开且无后续字节，独立 CR 会等至 EOF。
    this.pendingTerminalCr = true;
    return { status: 'continue' };
  }

  private appendLineChunk(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.lineChunks.push(chunk);
    this.lineByteLength += chunk.byteLength;
  }

  private finishCurrentLine(segment?: Uint8Array): boolean {
    const segLen = segment?.byteLength ?? 0;
    let rawLine: string;
    if (this.lineChunks.length === 0) {
      rawLine = segLen === 0 ? '' : this.lineDecoder.decode(segment);
    } else {
      const combined = new Uint8Array(this.lineByteLength + segLen);
      let offset = 0;
      for (const chunk of this.lineChunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (segment && segLen > 0) {
        combined.set(segment, offset);
      }
      this.lineChunks = [];
      this.lineByteLength = 0;
      rawLine = this.lineDecoder.decode(combined);
    }
    if (rawLine === '') return this.dispatchEvent();
    if (rawLine.startsWith(':')) return false;
    const [field, value] = parseSseFieldLine(rawLine);
    if (field === 'event') {
      const trimmed = value.trim();
      this.eventName = trimmed === '' ? undefined : trimmed;
    } else if (field === 'data') {
      this.dataLines.push(value);
    }
    return false;
  }

  private dispatchEvent(): boolean {
    const eventName = this.eventName?.trim() || undefined;
    this.eventName = undefined;
    const dataLines = this.dataLines;
    this.dataLines = [];

    if (eventName === 'error' || eventName === 'response.failed') return true;
    if (dataLines.length === 0) return false;
    const dataTrimmed = dataLines.join('\n').trim();
    if (dataTrimmed === '') return false;
    if (dataTrimmed === '[DONE]') return true;

    const parsedResult = parseSseJsonData(dataTrimmed);
    if (!parsedResult.ok) return false;
    const obj = asRecord(parsedResult.value);
    if (!obj) return false;
    if (obj.error !== undefined && obj.error !== null) return true;

    const jsonType = typeof obj.type === 'string' ? obj.type.trim() : '';
    return (
      jsonType === 'error' ||
      jsonType === 'response.failed' ||
      jsonType === 'response.completed' ||
      jsonType === 'response.incomplete' ||
      eventName === 'response.failed' ||
      eventName === 'response.completed' ||
      eventName === 'response.incomplete'
    );
  }
}

function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
  onAbort: () => void,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return Promise.resolve(reader.read());
  if (signal.aborted) {
    onAbort();
    return Promise.reject(new LlmRequestError(0, 'ABORTED', '请求已取消'));
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbortListener);
    const onAbortListener = () => {
      if (settled) return;
      settled = true;
      cleanup();
      onAbort();
      reject(new LlmRequestError(0, 'ABORTED', '请求已取消'));
    };
    signal.addEventListener('abort', onAbortListener, { once: true });
    Promise.resolve(reader.read()).then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function parsePositiveContentLength(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function payloadTooLargeError(): LlmRequestError {
  return new LlmRequestError(413, 'PAYLOAD_TOO_LARGE', '上游响应体超出大小限制');
}

async function readStreamingResponseText(
  response: Response,
  signal?: AbortSignal,
): Promise<string> {
  const body = response.body;
  const declaredLength = parsePositiveContentLength(
    response.headers.get('content-length'),
  );
  if (
    declaredLength !== undefined &&
    declaredLength > MAX_STREAMING_RESPONSE_BYTES
  ) {
    try {
      const cancelResult = body?.cancel();
      if (cancelResult) void Promise.resolve(cancelResult).catch(() => {});
    } catch {
      // 忽略取消阶段异常，确保始终抛出 413。
    }
    throw payloadTooLargeError();
  }
  if (!body || typeof body.getReader !== 'function') {
    return response.text();
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const responseIsSse = isSseContentType(response.headers.get('content-type'));
  let detector: SseTerminalStreamDetector | undefined = responseIsSse
    ? new SseTerminalStreamDetector()
    : undefined;
  let sseUndecided = !responseIsSse;
  const undecidedChunks: Uint8Array[] = [];
  let accumulated = '';
  let totalBytes = 0;
  let cancelRequested = false;
  const cancelReader = () => {
    if (cancelRequested) return;
    cancelRequested = true;
    try {
      void Promise.resolve(reader.cancel()).catch(() => {});
    } catch {
      // 忽略取消阶段异常，避免掩盖原始流读取结果或错误。
    }
  };

  try {
    if (signal?.aborted) {
      cancelReader();
      throw new LlmRequestError(0, 'ABORTED', '请求已取消');
    }
    for (;;) {
      const result = await readChunkWithAbort(reader, signal, cancelReader);
      if (result.done) break;
      const value = result.value as unknown;
      const chunkBytes =
        value instanceof Uint8Array
          ? value
          : typeof value === 'string'
            ? encoder.encode(value)
            : new Uint8Array(0);

      const remainingBudget = MAX_STREAMING_RESPONSE_BYTES - totalBytes;
      let terminalEnd = -1;
      if (detector) {
        const feedResult = detector.feed(chunkBytes, remainingBudget);
        if (feedResult.status === 'exceeded') {
          cancelReader();
          throw payloadTooLargeError();
        }
        if (feedResult.status === 'terminal') {
          terminalEnd = feedResult.end;
        }
      } else if (sseUndecided) {
        const decisionSlice =
          chunkBytes.byteLength > remainingBudget
            ? chunkBytes.subarray(0, Math.max(0, remainingBudget))
            : chunkBytes;
        const decision = bodyStartsLikeSse(undecidedChunks, decisionSlice);
        if (decision === true) {
          sseUndecided = false;
          detector = new SseTerminalStreamDetector();
          for (const prior of undecidedChunks) {
            const priorResult = detector.feed(prior);
            if (prior.byteLength > 0) {
              accumulated += decoder.decode(prior, { stream: true });
            }
            if (priorResult.status === 'terminal') {
              // 仅含 BOM 与空白的前导分片不会触发终态；此处作为防御分支。
              cancelReader();
              accumulated += decoder.decode();
              if (signal?.aborted) {
                throw new LlmRequestError(0, 'ABORTED', '请求已取消');
              }
              return accumulated;
            }
          }
          undecidedChunks.length = 0;
          const feedResult = detector.feed(chunkBytes, remainingBudget);
          if (feedResult.status === 'exceeded') {
            cancelReader();
            throw payloadTooLargeError();
          }
          if (feedResult.status === 'terminal') {
            terminalEnd = feedResult.end;
          }
        } else if (decision === false) {
          sseUndecided = false;
          for (const prior of undecidedChunks) {
            if (prior.byteLength > 0) {
              accumulated += decoder.decode(prior, { stream: true });
            }
          }
          undecidedChunks.length = 0;
        } else {
          if (totalBytes + chunkBytes.byteLength > MAX_STREAMING_RESPONSE_BYTES) {
            cancelReader();
            throw payloadTooLargeError();
          }
          totalBytes += chunkBytes.byteLength;
          if (chunkBytes.byteLength > 0) {
            undecidedChunks.push(chunkBytes);
          }
          continue;
        }
      }

      const retained =
        terminalEnd >= 0 && terminalEnd < chunkBytes.byteLength
          ? chunkBytes.subarray(0, terminalEnd)
          : chunkBytes;
      if (totalBytes + retained.byteLength > MAX_STREAMING_RESPONSE_BYTES) {
        cancelReader();
        throw payloadTooLargeError();
      }
      totalBytes += retained.byteLength;
      if (retained.byteLength > 0) {
        accumulated += decoder.decode(retained, { stream: true });
      }
      if (terminalEnd >= 0) {
        cancelReader();
        break;
      }
    }
    if (undecidedChunks.length > 0) {
      for (const prior of undecidedChunks) {
        if (prior.byteLength > 0) {
          accumulated += decoder.decode(prior, { stream: true });
        }
      }
      undecidedChunks.length = 0;
    }
    accumulated += decoder.decode();
    if (signal?.aborted) {
      cancelReader();
      throw new LlmRequestError(0, 'ABORTED', '请求已取消');
    }
    return accumulated;
  } catch (error) {
    cancelReader();
    if (error instanceof LlmRequestError) throw error;
    if (isAbortError(error) || signal?.aborted) {
      throw new LlmRequestError(0, 'ABORTED', '请求已取消');
    }
    const detail = error instanceof Error ? error.message : '读取响应内容失败';
    throw new LlmRequestError(0, 'NETWORK_ERROR', `读取上游响应失败：${detail}`);
  }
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
  const streamKeepAlive = config.streamKeepAlive === true;

  const payload = buildLlmPayload(targetUrl, messages, {
    model,
    temperature: options.temperature ?? config.temperature,
    maxTokens: effectiveMaxTokens,
    sendSystemPrompt: config.sendSystemPrompt,
    lowLatencyMode: config.lowLatencyMode === true,
    streamKeepAlive,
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
      Accept: payload.stream === true ? 'text/event-stream, application/json' : 'application/json',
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
    const browserContentType = response.headers.get('content-type') ?? '';
    const shouldReadStream =
      response.ok &&
      typeof response.body?.getReader === 'function' &&
      (isSseContentType(browserContentType) || streamKeepAlive);
    let responseText: string;
    try {
      responseText = shouldReadStream
        ? await readStreamingResponseText(response, options.signal)
        : await response.text();
    } catch (error) {
      if (error instanceof LlmRequestError) throw error;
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

  const contentType = response.headers.get('content-type') ?? '';
  const parsed = extractLlmTextAndUsageFromResponse(
    responseText,
    contentType,
    streamKeepAlive,
  );
  return {
    text: parsed.text,
    ...(parsed.raw !== undefined ? { raw: parsed.raw } : {}),
    latencyMs: Date.now() - startedAt,
    ...(parsed.usage ? { usage: parsed.usage } : {}),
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
