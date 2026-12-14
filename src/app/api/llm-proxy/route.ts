import { NextResponse } from 'next/server';
import { fetch as undiciFetch } from 'undici';
import {
  createPinnedUndiciAgent,
  parseProxySecurityConfig,
  ProxyGuardError,
  readBodyTextWithLimit,
  ResolvedAddress,
  validateProxyTarget,
} from '@/lib/llm/ssrfGuard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ProxyRequestBody {
  targetUrl?: unknown;
  apiKey?: unknown;
  extraHeaders?: unknown;
  payload?: unknown;
}

const ALLOWED_EXTRA_HEADERS = new Set(['http-referer', 'x-title', 'openai-organization', 'openai-project']);

/**
 * host 级 keep-alive 连接池：
 * 相同「pinned IP + hostname + port + protocol」复用同一个 undici Agent，
 * 避免 50+ 批次翻译时每批都重新经历 TCP/TLS 握手。
 * 空闲超过 2 分钟或超过容量时按 LRU 淘汰并关闭旧 Agent；绝不在单次请求 finally 里关闭共享 Agent。
 */
const AGENT_POOL_MAX_SIZE = 32;
const AGENT_IDLE_TIMEOUT_MS = 120_000;
const AGENT_KEEP_ALIVE_TIMEOUT_MS = 30_000;

interface PooledAgentEntry {
  agent: ReturnType<typeof createPinnedUndiciAgent>;
  lastUsedAt: number;
  inUse: number;
  /** 容量已满且无空闲条目时，临时创建但绝不入池，用完立即关闭。 */
  pooled: boolean;
}

const agentPool = new Map<string, PooledAgentEntry>();

function buildAgentPoolKey(
  url: URL,
  resolvedAddresses: readonly ResolvedAddress[],
  timeoutMs: number,
): string {
  const pinnedIp = resolvedAddresses
    .map((entry) => entry.address)
    .sort()
    .join(',');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  // 超时参数会固化进 Agent 的连接/请求超时，必须纳入 key，避免复用错误超时的连接。
  return `${pinnedIp}|${url.hostname.toLowerCase()}|${port}|${url.protocol}|timeout=${timeoutMs}`;
}

function closePooledAgent(entry: PooledAgentEntry): void {
  void entry.agent.close().catch(() => {});
}

function pruneAgentPool(now: number): void {
  for (const [key, entry] of agentPool) {
    if (entry.inUse === 0 && now - entry.lastUsedAt > AGENT_IDLE_TIMEOUT_MS) {
      agentPool.delete(key);
      closePooledAgent(entry);
    }
  }

  if (agentPool.size <= AGENT_POOL_MAX_SIZE) return;

  const idleEntries = [...agentPool.entries()]
    .filter(([, entry]) => entry.inUse === 0)
    .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);

  for (const [key, entry] of idleEntries) {
    if (agentPool.size <= AGENT_POOL_MAX_SIZE) break;
    agentPool.delete(key);
    closePooledAgent(entry);
  }
}

/** 淘汰最旧的空闲条目；返回是否成功腾出容量。 */
function evictOldestIdleAgent(): boolean {
  let oldestKey: string | null = null;
  let oldestLastUsed = Number.POSITIVE_INFINITY;
  for (const [key, entry] of agentPool) {
    if (entry.inUse > 0) continue;
    if (entry.lastUsedAt < oldestLastUsed) {
      oldestLastUsed = entry.lastUsedAt;
      oldestKey = key;
    }
  }
  if (oldestKey === null) return false;
  const victim = agentPool.get(oldestKey);
  agentPool.delete(oldestKey);
  if (victim) closePooledAgent(victim);
  return true;
}

function acquirePooledAgent(
  key: string,
  resolvedAddresses: readonly ResolvedAddress[],
  timeoutMs: number,
): PooledAgentEntry {
  const now = Date.now();
  pruneAgentPool(now);

  const existing = agentPool.get(key);
  if (existing) {
    existing.inUse++;
    existing.lastUsedAt = now;
    return existing;
  }

  const entry: PooledAgentEntry = {
    agent: createPinnedUndiciAgent(resolvedAddresses, timeoutMs, {
      keepAliveTimeout: AGENT_KEEP_ALIVE_TIMEOUT_MS,
    }),
    lastUsedAt: now,
    inUse: 0,
    pooled: false,
  };

  // 严格容量上限：入池前先淘汰最旧空闲条目；若全部在途则本请求临时用后即关。
  if (agentPool.size >= AGENT_POOL_MAX_SIZE) {
    while (agentPool.size >= AGENT_POOL_MAX_SIZE && evictOldestIdleAgent()) {
      // 继续淘汰直到有空位或没有空闲条目。
    }
  }

  if (agentPool.size < AGENT_POOL_MAX_SIZE) {
    entry.pooled = true;
    agentPool.set(key, entry);
  }

  entry.inUse++;
  entry.lastUsedAt = now;
  return entry;
}

function releasePooledAgent(entry: PooledAgentEntry): void {
  entry.inUse = Math.max(0, entry.inUse - 1);
  entry.lastUsedAt = Date.now();
  if (!entry.pooled) {
    // 未入池的临时 Agent 用完立即关闭，避免连接泄漏。
    closePooledAgent(entry);
  }
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: string; code?: string; cause?: unknown };
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (
    err.code === 'UND_ERR_HEADERS_TIMEOUT' ||
    err.code === 'UND_ERR_BODY_TIMEOUT' ||
    err.code === 'UND_ERR_CONNECT_TIMEOUT'
  ) {
    return true;
  }
  if (err.cause && err.cause !== error) {
    return isTimeoutError(err.cause);
  }
  return false;
}

function isRedirectError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { message?: string; cause?: unknown };
  if (typeof err.message === 'string' && /redirect/i.test(err.message)) return true;
  if (err.cause && err.cause !== error) return isRedirectError(err.cause);
  return false;
}

export async function GET() {
  return NextResponse.json(
    { error: { code: 'METHOD_NOT_ALLOWED', message: '代理接口仅支持 POST 请求' } },
    { status: 405 },
  );
}

export async function POST(request: Request) {
  const securityConfig = parseProxySecurityConfig(process.env);

  // 1. 严格限制请求体字节数（检查 Content-Length + 流式读取），超限返回 413
  let rawText: string;
  try {
    rawText = await readBodyTextWithLimit(
      request.body,
      request.headers.get('content-length'),
      securityConfig.maxBodyBytes,
    );
  } catch (error) {
    if (error instanceof ProxyGuardError) {
      return NextResponse.json(
        { error: { code: error.code, message: error.message } },
        { status: error.status },
      );
    }
    return NextResponse.json(
      { error: { code: 'BAD_REQUEST', message: '读取请求体失败' } },
      { status: 400 },
    );
  }

  let parsedBody: ProxyRequestBody;
  try {
    parsedBody = JSON.parse(rawText) as ProxyRequestBody;
  } catch {
    return NextResponse.json(
      { error: { code: 'INVALID_JSON', message: '请求体必须为合法 JSON' } },
      { status: 400 },
    );
  }

  if (typeof parsedBody.targetUrl !== 'string' || !parsedBody.targetUrl.trim()) {
    return NextResponse.json(
      { error: { code: 'INVALID_URL', message: '缺少有效的 targetUrl 参数' } },
      { status: 400 },
    );
  }

  if (!parsedBody.payload || typeof parsedBody.payload !== 'object' || Array.isArray(parsedBody.payload)) {
    return NextResponse.json(
      { error: { code: 'INVALID_PAYLOAD', message: '缺少合法的 payload 对象' } },
      { status: 400 },
    );
  }

  // 2. SSRF 与白名单校验（含 DNS 解析与 IP 网段检查）
  let validated;
  try {
    validated = await validateProxyTarget(parsedBody.targetUrl.trim(), {
      method: 'POST',
      env: process.env,
    });
  } catch (error) {
    if (error instanceof ProxyGuardError) {
      return NextResponse.json(
        { error: { code: error.code, message: error.message } },
        { status: error.status },
      );
    }
    return NextResponse.json(
      { error: { code: 'FORBIDDEN', message: '目标地址未通过安全校验' } },
      { status: 403 },
    );
  }

  // 3. 构造上游请求头（绝不记录 apiKey 或请求体日志）
  const upstreamHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  if (typeof parsedBody.apiKey === 'string' && parsedBody.apiKey.trim()) {
    upstreamHeaders.Authorization = `Bearer ${parsedBody.apiKey.trim()}`;
  }

  if (
    parsedBody.extraHeaders &&
    typeof parsedBody.extraHeaders === 'object' &&
    !Array.isArray(parsedBody.extraHeaders)
  ) {
    for (const [k, v] of Object.entries(parsedBody.extraHeaders as Record<string, unknown>)) {
      if (typeof v === 'string' && ALLOWED_EXTRA_HEADERS.has(k.toLowerCase())) {
        upstreamHeaders[k] = v;
      }
    }
  }

  const upstreamBody = JSON.stringify(parsedBody.payload);
  const poolKey = buildAgentPoolKey(
    validated.url,
    validated.resolvedAddresses,
    securityConfig.timeoutMs,
  );
  const pooledAgent = acquirePooledAgent(
    poolKey,
    validated.resolvedAddresses,
    securityConfig.timeoutMs,
  );

  try {
    const upstreamRes = await undiciFetch(validated.url.toString(), {
      method: 'POST',
      headers: upstreamHeaders,
      body: upstreamBody,
      redirect: 'error',
      dispatcher: pooledAgent.agent,
      signal: AbortSignal.timeout(securityConfig.timeoutMs),
    });

    const contentType = upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8';
    const responseText = await upstreamRes.text();

    return new NextResponse(responseText, {
      status: upstreamRes.status,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      return NextResponse.json(
        {
          error: {
            code: 'GATEWAY_TIMEOUT',
            message: `上游大模型响应超时（当前上限 ${Math.round(securityConfig.timeoutMs / 1000)} 秒）。如使用本地 Ollama/慢模型，可调大环境变量 LLM_PROXY_TIMEOUT_MS 或减小每批条数`,
          },
        },
        { status: 504 },
      );
    }

    if (isRedirectError(error)) {
      return NextResponse.json(
        {
          error: {
            code: 'REDIRECT_BLOCKED',
            message: '目标接口返回了 HTTP 重定向，代理出于安全策略已拦截',
          },
        },
        { status: 403 },
      );
    }

    const detail = error instanceof Error ? error.message : '未知上游网络错误';
    return NextResponse.json(
      {
        error: {
          code: 'UPSTREAM_FETCH_ERROR',
          message: `连接上游服务失败：${detail}`,
        },
      },
      { status: 502 },
    );
  } finally {
    // 仅归还并发引用，绝不关闭共享池中的 Agent；关闭只发生在空闲淘汰或 LRU 溢出时。
    releasePooledAgent(pooledAgent);
  }
}
