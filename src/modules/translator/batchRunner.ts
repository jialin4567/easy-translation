import { LlmConfig } from '@/lib/llm/configStore';
import {
  completeLlmText,
  LlmChatMessage,
  LlmRequestError,
  LlmUsage,
  LlmUsageField,
} from '@/lib/llm/llmClient';
import {
  finalizeTranslatedText,
  parseAndValidateTranslationResponse,
  prepareTranslationBatch,
  TranslationPromptSettings,
} from './protocol';
import { TranslateCue } from './srtCodec';
import {
  buildTranslationCacheKey,
  TranslationCacheAccess,
  TranslationCacheEntry,
} from './resumeStore';

export interface LlmTextCallResult {
  text: string;
  usage?: LlmUsage;
}

export type LlmTextCaller = (
  messages: readonly LlmChatMessage[],
  signal?: AbortSignal,
) => Promise<string | LlmTextCallResult>;

const LLM_USAGE_FIELDS: readonly LlmUsageField[] = [
  'promptTokens',
  'completionTokens',
  'totalTokens',
  'reasoningTokens',
  'cachedTokens',
];

const NON_NEGATIVE_DECIMAL = /^\d+$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function readExactUsageValue(value: unknown): bigint | undefined {
  if (typeof value === 'string' && NON_NEGATIVE_DECIMAL.test(value)) {
    return BigInt(value);
  }
  return undefined;
}

function readSafeUsageValue(value: unknown): bigint | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  return undefined;
}

function formatUsageFieldValue(usage: LlmUsage, field: LlmUsageField): string | undefined {
  const exact = usage.exactTotals?.[field];
  if (typeof exact === 'string' && NON_NEGATIVE_DECIMAL.test(exact)) {
    return exact;
  }
  const value = usage[field];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : undefined;
}

function isPositiveUsageValue(value: string): boolean {
  return !value.startsWith('-') && /[1-9]/.test(value);
}

/**
 * 纯函数：逐批累加模型响应 usage（含 reasoningTokens / cachedTokens）。
 * 仅累加非负安全整数；超过 Number.MAX_SAFE_INTEGER 时用 BigInt 计算精确十进制字符串写入
 * exactTotals，绝不以舍入后的 number 充当精确累计值，也不原地修改调用方对象。
 */
export function accumulateLlmUsage(
  acc: LlmUsage | undefined,
  delta: LlmUsage | undefined,
): LlmUsage | undefined {
  const next: LlmUsage = {};
  const exactTotals: Partial<Record<LlmUsageField, string>> = {};
  let hasValue = false;
  let hasExactTotals = false;
  for (const field of LLM_USAGE_FIELDS) {
    let fieldPresent = false;
    let fieldTotal = 0n;
    for (const source of [acc, delta]) {
      if (!source) continue;
      const exactValue = readExactUsageValue(source.exactTotals?.[field]);
      if (exactValue !== undefined) {
        fieldTotal += exactValue;
        fieldPresent = true;
        continue;
      }
      const safeValue = readSafeUsageValue(source[field]);
      if (safeValue === undefined) continue;
      fieldTotal += safeValue;
      fieldPresent = true;
    }
    if (!fieldPresent) continue;
    next[field] = Number(fieldTotal);
    hasValue = true;
    if (fieldTotal > MAX_SAFE_BIGINT) {
      exactTotals[field] = fieldTotal.toString();
      hasExactTotals = true;
    }
  }
  if (hasExactTotals) next.exactTotals = exactTotals;
  return hasValue ? next : undefined;
}

/**
 * 将累计 usage 格式化为简洁的一行摘要；无任何 token 字段时返回 null。
 * 若字段存在 exactTotals 则优先展示无损精确值；无主统计但明确上报 reasoning/cached（含 0）时
 * 返回非空明细摘要且不虚构总计；存在主统计时仅附注 > 0 的明细。
 */
export function formatLlmUsageSummary(usage: LlmUsage | undefined): string | null {
  if (!usage) return null;
  const prompt = formatUsageFieldValue(usage, 'promptTokens');
  const completion = formatUsageFieldValue(usage, 'completionTokens');
  const total = formatUsageFieldValue(usage, 'totalTokens');
  const reasoning = formatUsageFieldValue(usage, 'reasoningTokens');
  const cached = formatUsageFieldValue(usage, 'cachedTokens');
  const hasPrompt = prompt !== undefined;
  const hasCompletion = completion !== undefined;

  const parts: string[] = [];
  if (hasPrompt || hasCompletion) {
    parts.push(`输入 ${prompt ?? '-'} / 输出 ${completion ?? '-'}`);
  }
  if (total !== undefined) {
    if (parts.length === 1 && hasPrompt !== hasCompletion) {
      // 只有单边输入/输出时单独展示总计，避免误导为成对统计
      parts.push(`总计 ${total}`);
    } else if (parts.length === 1) {
      parts[0] = `${parts[0]}（总计 ${total}）`;
    } else {
      parts.push(`总计 ${total}`);
    }
  }

  const hasMainStats = parts.length > 0;
  const reasoningShown = hasMainStats
    ? reasoning !== undefined && isPositiveUsageValue(reasoning)
      ? reasoning
      : undefined
    : reasoning;
  const cachedShown = hasMainStats
    ? cached !== undefined && isPositiveUsageValue(cached)
      ? cached
      : undefined
    : cached;
  if (!hasMainStats && reasoningShown === undefined && cachedShown === undefined) {
    return null;
  }

  if (!hasMainStats) {
    const details: string[] = [];
    if (reasoningShown !== undefined) details.push(`思考 ${reasoningShown}`);
    if (cachedShown !== undefined) details.push(`缓存命中 ${cachedShown}`);
    return `Token: ${details.join(' · ')}`;
  }

  let summary = `Token: ${parts.join(' / ')}`;
  if (reasoningShown !== undefined) {
    summary += ` · 思考 ${reasoningShown}`;
  }
  if (cachedShown !== undefined) {
    summary += ` · 缓存命中 ${cachedShown}`;
  }
  return summary;
}

export interface BatchRunLogEntry {
  id: number;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export interface BatchRunStats {
  total: number;
  completed: number;
  failed: number;
  apiCalls: number;
  /** 命中翻译记忆缓存、跳过模型请求的条数 */
  cacheHits: number;
  protocolRetries: number;
  timeoutRetries: number;
  transientRetries: number;
  protocolSplits: number;
  payload413Splits: number;
  timeout504Splits: number;
  /** 本次运行所有成功模型请求累计的 token 用量（上游未返回 usage 时缺省） */
  usage?: LlmUsage;
}

export interface RunTranslationOptions {
  cues: readonly TranslateCue[];
  llmConfig: LlmConfig;
  promptSettings: TranslationPromptSettings;
  batchSize: number;
  /** 协议/格式错误同批最大重试次数（默认 2） */
  maxProtocolRetries?: number;
  /** HTTP 504 上游超时独立最大重试次数（默认 2，不计入协议重试） */
  maxTimeoutRetries?: number;
  /** 其他临时网络/限流错误重试次数（默认 2） */
  maxTransientRetries?: number;
  /** 超时重试基础退避毫秒数（默认 1500ms；单测可传 0） */
  timeoutBackoffMs?: number;
  /** 仅翻译未完成或失败的条目（默认 true，支持续翻与仅重译失败条） */
  onlyIncomplete?: boolean;
  /** 强制跳过翻译记忆缓存，直接请求大模型（用户点击「重译」时使用） */
  bypassCache?: boolean;
  /** 翻译记忆缓存读写；未提供或 bypassCache 时不读缓存 */
  translationCache?: TranslationCacheAccess;
  signal?: AbortSignal;
  /** 依赖注入：便于单测 Mock LLM 响应与错误分支 */
  callLlm?: LlmTextCaller;
  /** 依赖注入：便于单测跳过真实等待 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 单文件内批级并发上限（默认 1，保持旧行为；多文件时可配合 acquireSlot 共享总预算） */
  concurrency?: number;
  /**
   * 可选共享并发调度器/信号量：每次真正发起 LLM 请求前 acquire，返回释放函数。
   * 用于多文件 + 多批共享用户设定的总并发上限，避免把上游中转站打成 429。
   */
  acquireSlot?: () => Promise<() => void>;
  onCuesChange?: (cues: TranslateCue[], stats: BatchRunStats) => void;
  onLog?: (entry: BatchRunLogEntry) => void;
}

export interface RunTranslationResult {
  cues: TranslateCue[];
  stats: BatchRunStats;
  aborted: boolean;
  fatalError?: string;
  /** 与 stats.usage 相同的累计用量，便于调用方直接读取 */
  usage?: LlmUsage;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LlmRequestError(0, 'ABORTED', '翻译已取消'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LlmRequestError(0, 'ABORTED', '翻译已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isFatalError(err: LlmRequestError): boolean {
  return err.code === 'ABORTED' || err.code === 'AUTH_ERROR' || err.code === 'FORBIDDEN';
}

function abortedError(): LlmRequestError {
  return new LlmRequestError(0, 'ABORTED', '翻译已取消');
}

/**
 * 获取共享并发槽，并在 AbortSignal 触发时立即拒绝等待：
 * 若槽位在取消后才释放，会立刻归还，避免并发预算泄漏。
 */
function acquireSlotWithAbort(
  acquire: () => Promise<() => void>,
  signal?: AbortSignal,
): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(abortedError());

  return new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    acquire().then(
      (release) => {
        signal?.removeEventListener('abort', onAbort);
        if (settled) {
          release();
          return;
        }
        settled = true;
        resolve(release);
      },
      (error) => {
        signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}

/**
 * 批量翻译调度核心：
 * 严格实现设计文档第 2.2 节三分支错误降级：
 * 1. 协议/格式错误（行数/ID/占位符不匹配）-> 同批最多重试 2 次 -> 折半拆分 -> 单条兜底标红
 * 2. HTTP 413（请求体超限）-> 不消耗协议/超时重试次数，直接折半拆分；单条仍 413 则立即中止并给出精简提示
 * 3. HTTP 504（上游超时）-> 走独立超时重试预算（退避）-> 仍超时再折半 -> 单条仍超时标红并提示调大 LLM_PROXY_TIMEOUT_MS
 */
export async function runTranslationBatches(
  options: RunTranslationOptions,
): Promise<RunTranslationResult> {
  const maxProtocolRetries = options.maxProtocolRetries ?? 2;
  const maxTimeoutRetries = options.maxTimeoutRetries ?? 2;
  const maxTransientRetries = options.maxTransientRetries ?? 2;
  const timeoutBackoffMs = options.timeoutBackoffMs ?? 1500;
  const onlyIncomplete = options.onlyIncomplete ?? true;
  const safeBatchSize = Math.max(1, Math.floor(options.batchSize));
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  const sleepFn = options.sleep ?? defaultSleep;

  const callLlm: LlmTextCaller =
    options.callLlm ??
    (async (messages, signal) => {
      const res = await completeLlmText(options.llmConfig, messages, { signal });
      return {
        text: res.text,
        ...(res.usage ? { usage: res.usage } : {}),
      };
    });

  // 单文件内部取消控制器：某个 worker 遇到 401/403 等致命错误时，
  // 立即取消同文件其他在途批次，避免继续向已经失效的中转站发请求。
  const externalSignal = options.signal;
  const internalAbort = new AbortController();
  const signal = internalAbort.signal;
  const onExternalAbort = () => internalAbort.abort();
  if (externalSignal) {
    if (externalSignal.aborted) internalAbort.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const working: TranslateCue[] = options.cues.map((c) => ({ ...c }));
  let logSeq = 1;

  const stats: BatchRunStats = {
    total: working.length,
    completed: working.filter((c) => c.status === 'done').length,
    failed: working.filter((c) => c.status === 'failed').length,
    apiCalls: 0,
    cacheHits: 0,
    protocolRetries: 0,
    timeoutRetries: 0,
    transientRetries: 0,
    protocolSplits: 0,
    payload413Splits: 0,
    timeout504Splits: 0,
  };

  const syncCounts = () => {
    stats.completed = working.filter((c) => c.status === 'done').length;
    stats.failed = working.filter((c) => c.status === 'failed').length;
  };

  const emitProgress = () => {
    syncCounts();
    // 只传浅拷贝数组：working 内每个 cue 对象始终以「替换」而非原地修改的方式更新，
    // 因此快照引用安全，且避免千行字幕每批都做一次全量深拷贝阻塞主线程。
    options.onCuesChange?.(working.slice(), { ...stats });
  };

  const log = (level: BatchRunLogEntry['level'], message: string) => {
    options.onLog?.({ id: logSeq++, level, message });
  };

  const postProcessTranslated = (raw: string, originalText: string): string =>
    finalizeTranslatedText(
      raw,
      originalText,
      options.promptSettings.postRemoveChars,
      options.promptSettings.targetLanguage,
      { stripFillerWords: options.promptSettings.stripFillerWords },
    );

  const translationCache = options.translationCache;
  const useCacheRead = translationCache !== undefined && options.bypassCache !== true;
  // 记录本次运行期已命中缓存的索引：onlyIncomplete=false 时不能再次请求模型。
  const cacheHitIndices = new Set<number>();

  // 运行期缓存命中：在切批请求 LLM 之前批量查询，命中条目直接置为 done 并跳过模型请求。
  if (useCacheRead) {
    const candidates = working
      .map((cue, idx) => ({ cue, idx }))
      .filter(({ cue }) => !onlyIncomplete || cue.status !== 'done');
    if (candidates.length > 0) {
      const keyByIndex = new Map<number, string>();
      for (const { cue, idx } of candidates) {
        keyByIndex.set(idx, buildTranslationCacheKey(translationCache.fingerprint, cue.originalText));
      }
      let cached = new Map<string, TranslationCacheEntry>();
      try {
        cached = await translationCache.getBatch([...keyByIndex.values()]);
      } catch {
        cached = new Map();
      }
      for (const { cue, idx } of candidates) {
        const key = keyByIndex.get(idx);
        if (!key) continue;
        const entry = cached.get(key);
        if (
          !entry ||
          entry.fingerprint !== translationCache.fingerprint ||
          entry.originalText !== cue.originalText
        ) {
          continue;
        }
        working[idx] = {
          ...cue,
          translatedText: postProcessTranslated(entry.rawTranslatedText, cue.originalText),
          rawTranslatedText: entry.rawTranslatedText,
          status: 'done',
          errorMessage: undefined,
        };
        cacheHitIndices.add(idx);
        stats.cacheHits++;
      }
      if (stats.cacheHits > 0) {
        log('info', `命中翻译缓存 ${stats.cacheHits} 条，已跳过对应模型请求`);
        emitProgress();
      }
    }
  }

  const markRangeStatus = (
    indices: readonly number[],
    status: TranslateCue['status'],
    errorMessage?: string,
  ) => {
    for (const idx of indices) {
      working[idx] = {
        ...working[idx],
        status,
        errorMessage: status === 'failed' ? errorMessage : undefined,
      };
    }
    emitProgress();
  };

  // 将目标索引列表作为一批处理，支持递归折半拆分
  const processIndices = async (indices: number[]): Promise<void> => {
    if (indices.length === 0) return;
    if (signal.aborted) {
      throw new LlmRequestError(0, 'ABORTED', '翻译已手动停止');
    }

    const rangeLabel =
      indices.length === 1
        ? `#${working[indices[0]].index}`
        : `#${working[indices[0]].index}-#${working[indices[indices.length - 1]].index}（${indices.length} 条）`;

    let protocolAttempt = 0;
    let timeoutAttempt = 0;
    let transientAttempt = 0;
    // HTTP 413 单条兜底：本次请求携带下文参考导致超限时，允许去掉下文重试最多 1 次。
    let allowFollowingContext = true;

    while (true) {
      if (signal.aborted) {
        throw new LlmRequestError(0, 'ABORTED', '翻译已手动停止');
      }

      markRangeStatus(indices, 'translating');

      const firstIdx = indices[0];
      const ctxCount = Math.max(0, options.promptSettings.contextLines);
      const contextCues =
        ctxCount > 0 ? working.slice(Math.max(0, firstIdx - ctxCount), firstIdx) : [];
      const batchCues = indices.map((i) => working[i]);
      const lastIdx = indices[indices.length - 1];
      const afterCount = Number.isFinite(options.promptSettings.contextAfterLines)
        ? Math.max(0, Math.floor(options.promptSettings.contextAfterLines ?? 0))
        : 0;
      const followingContextCues =
        allowFollowingContext && afterCount > 0
          ? working.slice(lastIdx + 1, lastIdx + 1 + afterCount)
          : [];
      const prepared = prepareTranslationBatch(
        batchCues,
        contextCues,
        options.promptSettings,
        followingContextCues,
      );

      // 并发槽严格只包住「单次 callLlm 网络调用」：无论成功/失败都在 finally 立即归还，
      // 绝不在退避 sleep 或递归折半 processIndices 期间持有槽位，避免 concurrency=1 死锁。
      let rawText = '';
      let callUsage: LlmUsage | undefined;
      let callFailed = false;
      let callError: unknown;
      let releaseSlot: (() => void) | undefined;
      try {
        if (options.acquireSlot) {
          releaseSlot = await acquireSlotWithAbort(options.acquireSlot, signal);
        }
        stats.apiCalls++;
        const callResult = await callLlm(prepared.messages, signal);
        if (typeof callResult === 'string') {
          rawText = callResult;
        } else {
          rawText = callResult.text;
          callUsage = callResult.usage;
        }
      } catch (caught) {
        callFailed = true;
        callError = caught;
      } finally {
        releaseSlot?.();
      }

      // 请求已成功返回时立即累计用量（即使随后协议校验失败需重试，本次 token 已实际消耗）。
      if (!callFailed && callUsage) {
        const nextUsage = accumulateLlmUsage(stats.usage, callUsage);
        if (nextUsage) stats.usage = nextUsage;
      }

      if (callFailed) {
        const err =
          callError instanceof LlmRequestError
            ? callError
            : new LlmRequestError(
                0,
                'NETWORK_ERROR',
                callError instanceof Error ? callError.message : '未知请求错误',
              );

        if (isFatalError(err)) {
          // 恢复正在翻译中的条目为 pending（非 failed，便于修复配置后继续）
          for (const idx of indices) {
            if (working[idx].status === 'translating') {
              working[idx] = { ...working[idx], status: 'pending' };
            }
          }
          emitProgress();
          // 单文件内任一 worker 遇到致命错：立即取消同文件其他在途批次。
          internalAbort.abort();
          throw err;
        }

        // 分支 2：HTTP 413 请求体超限 —— 不计入协议重试，直接折半拆分
        if (err.code === 'PAYLOAD_TOO_LARGE' || err.status === 413) {
          if (indices.length > 1) {
            const mid = Math.ceil(indices.length / 2);
            stats.payload413Splits++;
            log(
              'warn',
              `批次 ${rangeLabel} 触发 HTTP 413（请求体超限），不消耗协议重试，立即折半拆分为 ${mid} + ${indices.length - mid} 条重发`,
            );
            await processIndices(indices.slice(0, mid));
            await processIndices(indices.slice(mid));
            return;
          }

          if (allowFollowingContext && followingContextCues.length > 0) {
            allowFollowingContext = false;
            log(
              'warn',
              `条目 ${rangeLabel} 单条携带下文参考仍触发 HTTP 413，不消耗重试预算，移除下文参考后重试 1 次`,
            );
            continue;
          }

          const singleMsg =
            '单条字幕请求体仍超过代理上限（HTTP 413），请精简提示词、术语表或上下文窗口行数';
          log('error', `条目 ${rangeLabel} 翻译失败：${singleMsg}`);
          markRangeStatus(indices, 'failed', singleMsg);
          return;
        }

        // 分支 3：HTTP 504 上游超时 —— 独立超时重试预算（不计入协议错误），仍超时再折半
        if (err.code === 'GATEWAY_TIMEOUT' || err.status === 504) {
          if (timeoutAttempt < maxTimeoutRetries) {
            timeoutAttempt++;
            stats.timeoutRetries++;
            const waitMs = timeoutBackoffMs * timeoutAttempt;
            log(
              'warn',
              `批次 ${rangeLabel} 上游超时（HTTP 504），执行独立超时重试 ${timeoutAttempt}/${maxTimeoutRetries}`,
            );
            await sleepFn(waitMs, signal);
            continue;
          }

          if (indices.length > 1) {
            const mid = Math.ceil(indices.length / 2);
            stats.timeout504Splits++;
            log(
              'warn',
              `批次 ${rangeLabel} 连续超时（HTTP 504），折半拆分为 ${mid} + ${indices.length - mid} 条以缩短单次生成耗时`,
            );
            await processIndices(indices.slice(0, mid));
            await processIndices(indices.slice(mid));
            return;
          }

          const timeoutMsg =
            '单条字幕仍触发上游超时（HTTP 504），建议调大环境变量 LLM_PROXY_TIMEOUT_MS 或减小每批条数';
          log('error', `条目 ${rangeLabel} 翻译失败：${timeoutMsg}`);
          markRangeStatus(indices, 'failed', timeoutMsg);
          return;
        }

        // 响应体解析错误视为协议层错误
        if (err.code === 'INVALID_RESPONSE') {
          if (protocolAttempt < maxProtocolRetries) {
            protocolAttempt++;
            stats.protocolRetries++;
            log(
              'warn',
              `批次 ${rangeLabel} 响应结构异常（${err.message}），同批协议重试 ${protocolAttempt}/${maxProtocolRetries}`,
            );
            continue;
          }
          if (indices.length > 1) {
            const mid = Math.ceil(indices.length / 2);
            stats.protocolSplits++;
            log('warn', `批次 ${rangeLabel} 响应结构持续异常，折半拆分重试`);
            await processIndices(indices.slice(0, mid));
            await processIndices(indices.slice(mid));
            return;
          }
          log('error', `条目 ${rangeLabel} 翻译失败：${err.message}`);
          markRangeStatus(indices, 'failed', err.message);
          return;
        }

        // 其他临时错误（429 / 5xx / 网络波动）
        if (transientAttempt < maxTransientRetries) {
          transientAttempt++;
          stats.transientRetries++;
          const waitMs = err.retryAfterMs ?? timeoutBackoffMs * transientAttempt;
          log(
            'warn',
            `批次 ${rangeLabel} 临时错误（${err.message}），重试 ${transientAttempt}/${maxTransientRetries}`,
          );
          await sleepFn(waitMs, signal);
          continue;
        }

        if (indices.length > 1) {
          const mid = Math.ceil(indices.length / 2);
          log('warn', `批次 ${rangeLabel} 连续异常（${err.message}），折半降级重试`);
          await processIndices(indices.slice(0, mid));
          await processIndices(indices.slice(mid));
          return;
        }

        log('error', `条目 ${rangeLabel} 翻译失败：${err.message}`);
        markRangeStatus(indices, 'failed', err.message);
        return;
      }

      // 分支 1：协议与占位符严格校验
      const parsed = parseAndValidateTranslationResponse(
        rawText,
        prepared.items,
        options.promptSettings.targetLanguage,
      );
      if (parsed.ok) {
        const cacheEntries: TranslationCacheEntry[] = [];
        for (const idx of indices) {
          const cue = working[idx];
          const rawTranslated = parsed.translations.get(cue.cueId) ?? '';
          const translated = postProcessTranslated(rawTranslated, cue.originalText);
          working[idx] = {
            ...cue,
            translatedText: translated,
            rawTranslatedText: rawTranslated,
            status: 'done',
            errorMessage: undefined,
          };
          if (translationCache) {
            cacheEntries.push({
              cacheKey: buildTranslationCacheKey(translationCache.fingerprint, cue.originalText),
              fingerprint: translationCache.fingerprint,
              originalText: cue.originalText,
              rawTranslatedText: rawTranslated,
              updatedAt: Date.now(),
            });
          }
        }
        if (translationCache && cacheEntries.length > 0) {
          // bypassCache 时同样覆写旧条目，确保「重译」后的新译文成为后续缓存。
          try {
            await translationCache.putBatch(cacheEntries);
          } catch {
            // 缓存写入失败不影响翻译结果
          }
        }
        log('success', `批次 ${rangeLabel} 翻译完成并校验通过`);
        emitProgress();
        return;
      }

      if (protocolAttempt < maxProtocolRetries) {
        protocolAttempt++;
        stats.protocolRetries++;
        log(
          'warn',
          `批次 ${rangeLabel} 协议校验未通过（${parsed.message}），同批重试 ${protocolAttempt}/${maxProtocolRetries}`,
        );
        continue;
      }

      if (indices.length > 1) {
        const mid = Math.ceil(indices.length / 2);
        stats.protocolSplits++;
        log(
          'warn',
          `批次 ${rangeLabel} 协议校验持续失败（${parsed.message}），折半拆分为 ${mid} + ${indices.length - mid} 条`,
        );
        await processIndices(indices.slice(0, mid));
        await processIndices(indices.slice(mid));
        return;
      }

      const failMsg = `协议校验失败（${parsed.message}），已保留原文`;
      log('error', `条目 ${rangeLabel} ${failMsg}`);
      markRangeStatus(indices, 'failed', failMsg);
      return;
    }
  };

  // 收集待翻译索引并按连续切片分组
  const targetIndices: number[] = [];
  for (let i = 0; i < working.length; i++) {
    if (!cacheHitIndices.has(i) && (!onlyIncomplete || working[i].status !== 'done')) {
      targetIndices.push(i);
    }
  }

  // 将待翻译索引划分为每批最多 safeBatchSize 条（遇到不连续段自动切批，保证上下文连贯）
  const chunks: number[][] = [];
  let currentChunk: number[] = [];
  for (const idx of targetIndices) {
    const isDiscontinuous =
      currentChunk.length > 0 && idx !== currentChunk[currentChunk.length - 1] + 1;
    if (isDiscontinuous || currentChunk.length >= safeBatchSize) {
      chunks.push(currentChunk);
      currentChunk = [];
    }
    currentChunk.push(idx);
  }
  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  let aborted = false;
  let fatalError: string | undefined;

  // 有界并发 worker 池：每个 worker 顺序领取 chunk，chunk 内部仍保持单请求串行；
  // 每个 chunk 只写自己的精确索引，504/413/协议折半拆分只影响当前 worker。
  let cursor = 0;
  let stopRequested = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (stopRequested) return;
      if (signal.aborted) throw abortedError();
      const chunkIdx = cursor++;
      if (chunkIdx >= chunks.length) return;
      try {
        await processIndices(chunks[chunkIdx]);
      } catch (error) {
        stopRequested = true;
        throw error;
      }
    }
  };

  const workerCount = Math.min(concurrency, chunks.length);
  if (workerCount > 0) {
    const outcomes = await Promise.allSettled(
      Array.from({ length: workerCount }, () => worker()),
    );
    for (const outcome of outcomes) {
      if (outcome.status !== 'rejected') continue;
      const error = outcome.reason;
      if (error instanceof LlmRequestError && error.code === 'ABORTED') {
        aborted = true;
      } else if (!fatalError) {
        fatalError = error instanceof Error ? error.message : '翻译任务因严重错误中断';
      }
    }
    // 用户主动停止优先于并发的取消异常；若同时出现真实致命错误则保留致命错误。
    if (fatalError) aborted = false;
    if (aborted) log('info', '翻译任务已停止，已完成条目已保留');
    if (fatalError) log('error', `任务中断：${fatalError}`);
  }

  if (externalSignal) {
    externalSignal.removeEventListener('abort', onExternalAbort);
  }

  for (let i = 0; i < working.length; i++) {
    if (working[i].status === 'translating') {
      working[i] = { ...working[i], status: 'pending' };
    }
  }

  syncCounts();
  return {
    cues: working,
    stats,
    aborted,
    fatalError,
    ...(stats.usage ? { usage: stats.usage } : {}),
  };
}
