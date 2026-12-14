import { describe, expect, it } from 'vitest';
import { createDefaultLlmConfig } from '@/lib/llm/configStore';
import { LlmRequestError } from '@/lib/llm/llmClient';
import { runTranslationBatches } from '@/modules/translator/batchRunner';
import { TranslationPromptSettings } from '@/modules/translator/protocol';
import { TranslateCue } from '@/modules/translator/srtCodec';

const BASE_SETTINGS: TranslationPromptSettings = {
  targetLanguage: '简体中文',
  systemPrompt: '你是字幕翻译专家。',
  glossary: '',
  contextLines: 0,
};

function makeCues(count: number): TranslateCue[] {
  return Array.from({ length: count }, (_, i) => ({
    cueId: `cue-${i + 1}`,
    index: i + 1,
    timecode: `00:00:0${i},000 --> 00:00:0${i},900`,
    originalText: `Line ${i + 1}`,
    translatedText: '',
    status: 'pending' as const,
  }));
}

function extractRequestedLines(userContent: string): Array<{ id: number; text: string }> {
  const lines: Array<{ id: number; text: string }> = [];
  for (const m of userContent.matchAll(/<l id="(\d+)">([\s\S]*?)<\/l>/g)) {
    lines.push({ id: Number.parseInt(m[1], 10), text: m[2] });
  }
  return lines;
}

function translateLines(lines: Array<{ id: number; text: string }>): string {
  return lines
    .map((line) => {
      const matched = line.text.match(/Line (\d+)/);
      const label = matched ? matched[1] : String(line.id);
      return `<l id="${line.id}">译${label}</l>`;
    })
    .join('\n');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 与 TranslatorWorkspace 中一致的共享并发信号量，便于单测严格上限。 */
function createSemaphore(limit: number): () => Promise<() => void> {
  let active = 0;
  const waiters: Array<() => void> = [];
  return () =>
    new Promise<() => void>((resolve) => {
      const grant = () => {
        active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          active--;
          const next = waiters.shift();
          if (next) next();
        });
      };
      if (active < limit) grant();
      else waiters.push(grant);
    });
}

describe('runTranslationBatches - 单文件批级并发', () => {
  it('concurrency=3 时实测最大在途请求数 >= 2，乱序返回仍按精确索引写回', async () => {
    const cues = makeCues(6);
    const delays: Record<number, number> = { 1: 40, 3: 5, 5: 20 };
    let inFlight = 0;
    let maxInFlight = 0;

    const result = await runTranslationBatches({
      cues,
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      concurrency: 3,
      callLlm: async (messages) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const lines = extractRequestedLines(messages[messages.length - 1].content);
          await delay(delays[lines[0]?.id] ?? 5);
          return translateLines(lines);
        } finally {
          inFlight--;
        }
      },
    });

    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(result.aborted).toBe(false);
    expect(result.fatalError).toBeUndefined();
    expect(result.cues.map((cue) => cue.status)).toEqual(Array(6).fill('done'));
    // 乱序返回绝不能串行错位：每条译文严格对应自己的编号。
    expect(result.cues.map((cue) => cue.translatedText)).toEqual([
      '译1',
      '译2',
      '译3',
      '译4',
      '译5',
      '译6',
    ]);
  });

  it('共享 acquireSlot 信号量严格限制多批总在途请求数不超过上限', async () => {
    const acquireSlot = createSemaphore(2);
    let inFlight = 0;
    let maxInFlight = 0;

    const result = await runTranslationBatches({
      cues: makeCues(10),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      concurrency: 5,
      acquireSlot,
      callLlm: async (messages) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await delay(15);
          return translateLines(extractRequestedLines(messages[messages.length - 1].content));
        } finally {
          inFlight--;
        }
      },
    });

    expect(maxInFlight).toBe(2);
    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
  });

  it('单批 504 折半拆分只影响当前批，不影响最终完成', async () => {
    let apiCalls = 0;
    const result = await runTranslationBatches({
      cues: makeCues(4),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 4,
      concurrency: 2,
      maxTimeoutRetries: 1,
      timeoutBackoffMs: 0,
      sleep: async () => {},
      callLlm: async (messages) => {
        apiCalls++;
        const lines = extractRequestedLines(messages[messages.length - 1].content);
        if (lines.length > 2) {
          throw new LlmRequestError(504, 'GATEWAY_TIMEOUT', 'Upstream timeout');
        }
        return translateLines(lines);
      },
    });

    expect(apiCalls).toBe(4); // 4 条整批 ×2 次超时重试 + 2 条 ×2 个半批
    expect(result.stats.timeoutRetries).toBe(1);
    expect(result.stats.timeout504Splits).toBe(1);
    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
  });

  it('AbortSignal 触发时所有并发 worker 立即停止并保留已完成结果', async () => {
    const controller = new AbortController();
    let callCount = 0;

    const runPromise = runTranslationBatches({
      cues: makeCues(9),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      concurrency: 3,
      signal: controller.signal,
      callLlm: (_messages, signal) => {
        callCount++;
        return new Promise<string>((_resolve, reject) => {
          const onAbort = () =>
            reject(new LlmRequestError(0, 'ABORTED', '翻译已取消'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    });

    await delay(15);
    controller.abort();
    const result = await runPromise;

    expect(callCount).toBeGreaterThanOrEqual(2);
    expect(result.aborted).toBe(true);
    expect(result.fatalError).toBeUndefined();
    expect(result.cues.some((cue) => cue.status === 'translating')).toBe(false);
  });
});

describe('runTranslationBatches - 递归拆批不持有并发槽（死锁回归）', () => {
  async function runWithSplit(
    fail: (lines: Array<{ id: number; text: string }>) => never | { error: LlmRequestError },
    options: { maxProtocolRetries?: number; maxTimeoutRetries?: number } = {},
  ) {
    const semaphore = createSemaphore(1);
    let active = 0;
    let maxActive = 0;
    let acquired = 0;
    let released = 0;
    const acquireSlot = async () => {
      const release = await semaphore();
      acquired++;
      active++;
      maxActive = Math.max(maxActive, active);
      return () => {
        released++;
        active--;
        release();
      };
    };

    const result = await runTranslationBatches({
      cues: makeCues(4),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 4,
      concurrency: 1,
      acquireSlot,
      sleep: async () => {},
      timeoutBackoffMs: 0,
      ...options,
      callLlm: async (messages) => {
        const lines = extractRequestedLines(messages[messages.length - 1].content);
        if (lines.length > 2) {
          const failure = fail(lines);
          const error = (failure as { error?: LlmRequestError }).error;
          if (error) throw error;
        }
        return translateLines(lines);
      },
    });

    return { result, maxActive, acquired, released };
  }

  it('concurrency=1 时 HTTP 413 折半会先释放槽位，不死锁', async () => {
    const { result, maxActive, acquired, released } = await runWithSplit(() => ({
      error: new LlmRequestError(413, 'PAYLOAD_TOO_LARGE', 'Request entity too large'),
    }));

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(result.stats.payload413Splits).toBe(1);
    expect(maxActive).toBe(1);
    expect(released).toBe(acquired);
  });

  it('concurrency=1 时 HTTP 504 退避与折半都不占用槽位，不死锁', async () => {
    const { result, maxActive, acquired, released } = await runWithSplit(
      () => ({ error: new LlmRequestError(504, 'GATEWAY_TIMEOUT', 'Upstream timeout') }),
      { maxTimeoutRetries: 1 },
    );

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(result.stats.timeoutRetries).toBe(1);
    expect(result.stats.timeout504Splits).toBe(1);
    expect(maxActive).toBe(1);
    expect(released).toBe(acquired);
  });

  it('concurrency=1 时 INVALID_RESPONSE 折半同样释放槽位', async () => {
    const { result, maxActive, acquired, released } = await runWithSplit(
      () => ({ error: new LlmRequestError(502, 'INVALID_RESPONSE', 'bad structure') }),
      { maxProtocolRetries: 0 },
    );

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(result.stats.protocolSplits).toBe(1);
    expect(maxActive).toBe(1);
    expect(released).toBe(acquired);
  });
});

describe('runTranslationBatches - 单文件致命错取消同文件其他批次', () => {
  it('401 时立即 internalAbort 取消同文件在途批次且不再领取新批次', async () => {
    const semaphore = createSemaphore(3);
    let callCount = 0;
    let abortedInFlight = 0;

    const result = await runTranslationBatches({
      cues: makeCues(6),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 1,
      concurrency: 3,
      acquireSlot: semaphore,
      callLlm: async (messages, signal) => {
        callCount++;
        const lines = extractRequestedLines(messages[messages.length - 1].content);
        const lineLabel = lines[0]?.text ?? '';
        if (lineLabel.includes('Line 1')) {
          await delay(10);
          throw new LlmRequestError(401, 'AUTH_ERROR', 'Invalid API key');
        }
        return new Promise<string>((_resolve, reject) => {
          const onAbort = () => {
            abortedInFlight++;
            reject(new LlmRequestError(0, 'ABORTED', '已取消'));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    });

    expect(result.fatalError).toContain('Invalid API key');
    expect(result.aborted).toBe(false);
    // 其余两个在途批次被同文件 internalAbort 取消；不再领取第 4 个批次。
    expect(abortedInFlight).toBe(2);
    expect(callCount).toBe(3);
    expect(result.cues.some((cue) => cue.status === 'translating')).toBe(false);
  });
});
