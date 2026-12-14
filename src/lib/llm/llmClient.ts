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
  proxyEndpoint?: string;
  fetchImpl?: typeof fetch;
}

export interface LlmCompleteResult {
  text: string;
  raw?: unknown;
  latencyMs: number;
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
    payload.reasoning_effort = 'low';
  }
  return payload;
}

/**
 * 估算经 `/api/llm-proxy` 发送的单次请求 JSON 字节大小（UTF-8）。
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

/**
 * 低延迟模式零风险降级判定：仅当 HTTP 400 且错误体明确指向未知/不支持参数时才剥离重试。
 */
function isUnsupportedReasoningEffortError(status: number, bodyText: string): boolean {
  if (status !== 400) return false;
  // 只在错误体明确指向「推理参数本身不受支持」时触发降级重试：
  // 绝不因为裸词 invalid / unknown 把 invalid_request_error、模型名错误、上下文超长等
  // 真实 400 误判为可剥离参数，从而发起第二次必然失败的请求。
  return /reasoning_effort|reasoning|extra_forbidden|unknown[ _-]?(?:field|parameter)|unrecognized request argument|unexpected[ _-]?field|unsupported[ _-]?(?:parameter|field|value)/i.test(
    bodyText,
  );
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

  const sendRequest = async (): Promise<{ response: Response; responseText: string }> => {
    let response: Response;

    try {
      if (config.connectionMode === 'direct') {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        if (config.apiKey.trim()) {
          headers.Authorization = `Bearer ${config.apiKey.trim()}`;
        }
        response = await fetchFn(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: options.signal,
        });
      } else {
        const proxyUrl = options.proxyEndpoint ?? '/api/llm-proxy';
        response = await fetchFn(proxyUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            targetUrl,
            apiKey: config.apiKey.trim(),
            payload,
          }),
          signal: options.signal,
        });
      }
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) {
        throw new LlmRequestError(0, 'ABORTED', '请求已取消');
      }
      const detail = error instanceof Error ? error.message : '网络请求失败';
      throw new LlmRequestError(
        0,
        'NETWORK_ERROR',
        config.connectionMode === 'direct'
          ? `浏览器直连失败（可能是跨域 CORS 限制或网络不可达）：${detail}`
          : `请求本地代理失败：${detail}`,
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

    return { response, responseText };
  };

  let { response, responseText } = await sendRequest();

  // 零风险自动降级：中转站不认识 reasoning_effort 时剥离该字段并立刻重试一次，
  // 绝不因为低延迟开关导致翻译失败。
  const hasLowLatencyField =
    Object.prototype.hasOwnProperty.call(payload, 'reasoning_effort') ||
    Object.prototype.hasOwnProperty.call(payload, 'reasoning');
  if (
    config.lowLatencyMode === true &&
    !response.ok &&
    hasLowLatencyField &&
    isUnsupportedReasoningEffortError(response.status, responseText)
  ) {
    // /chat/completions 是顶层 reasoning_effort，/responses 是 reasoning.effort，两者都要能剥离。
    delete payload.reasoning_effort;
    delete payload.reasoning;
    ({ response, responseText } = await sendRequest());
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
  return {
    text,
    raw: data,
    latencyMs: Date.now() - startedAt,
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
