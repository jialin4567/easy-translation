import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultLlmConfig } from '@/lib/llm/configStore';
import { LlmUsage } from '@/lib/llm/llmClient';
import {
  accumulateLlmUsage,
  formatLlmUsageSummary,
  runTranslationBatches,
} from '@/modules/translator/batchRunner';
import { TranslationPromptSettings } from '@/modules/translator/protocol';
import { TranslateCue } from '@/modules/translator/srtCodec';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => false),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
  isTauri: coreMocks.isTauri,
}));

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

describe('accumulateLlmUsage & formatLlmUsageSummary', () => {
  it('accumulates prompt/completion/total/reasoning/cached across batches without mutating inputs', () => {
    const firstDelta: LlmUsage = {
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      reasoningTokens: 5,
      cachedTokens: 40,
    };
    const acc: LlmUsage = {
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      reasoningTokens: 1,
      cachedTokens: 4,
    };
    const accSnapshot = { ...acc };

    const merged = accumulateLlmUsage(acc, firstDelta);
    expect(merged).toEqual({
      promptTokens: 110,
      completionTokens: 22,
      totalTokens: 132,
      reasoningTokens: 6,
      cachedTokens: 44,
    });
    // 纯函数：输入对象不被原地修改
    expect(acc).toEqual(accSnapshot);
    expect(firstDelta).toEqual({
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      reasoningTokens: 5,
      cachedTokens: 40,
    });

    const withUndefinedDelta = accumulateLlmUsage(merged, undefined);
    expect(withUndefinedDelta).toEqual(merged);
    expect(withUndefinedDelta).not.toBe(merged);

    const withZeroDelta = accumulateLlmUsage(merged, {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
    });
    expect(withZeroDelta).toEqual(merged);
  });

  it('handles undefined boundaries and ignores invalid usage values', () => {
    expect(accumulateLlmUsage(undefined, undefined)).toBeUndefined();
    expect(accumulateLlmUsage({}, undefined)).toBeUndefined();
    expect(accumulateLlmUsage({ promptTokens: 8 }, undefined)).toEqual({ promptTokens: 8 });
    expect(accumulateLlmUsage(undefined, { completionTokens: 7 })).toEqual({
      completionTokens: 7,
    });
    expect(
      accumulateLlmUsage({ promptTokens: 3 }, {
        promptTokens: -5,
        completionTokens: Number.NaN,
        totalTokens: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({ promptTokens: 3 });
  });

  it('formats concise token usage including reasoning and cache hits only when > 0', () => {
    expect(
      formatLlmUsageSummary({
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        reasoningTokens: 12,
        cachedTokens: 64,
      }),
    ).toBe('Token: 输入 100 / 输出 50（总计 150） · 思考 12 · 缓存命中 64');
    expect(
      formatLlmUsageSummary({
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        reasoningTokens: 0,
        cachedTokens: 0,
      }),
    ).toBe('Token: 输入 100 / 输出 50（总计 150）');
    expect(formatLlmUsageSummary({ totalTokens: 9 })).toBe('Token: 总计 9');
    expect(formatLlmUsageSummary(undefined)).toBeNull();
    expect(formatLlmUsageSummary({})).toBeNull();
  });

  it('tracks exact totals beyond Number.MAX_SAFE_INTEGER and ignores unsafe or fractional inputs', () => {
    const step1 = accumulateLlmUsage(undefined, { promptTokens: Number.MAX_SAFE_INTEGER });
    const step2 = accumulateLlmUsage(step1, { promptTokens: 2 });
    const step3 = accumulateLlmUsage(step2, { promptTokens: 1 });

    expect(step3?.exactTotals?.promptTokens).toBe('9007199254740994');
    const summary = formatLlmUsageSummary(step3);
    expect(summary).toContain('9007199254740994');
    expect(summary).not.toContain('9007199254740992');

    expect(
      accumulateLlmUsage(undefined, {
        promptTokens: 1.5,
        completionTokens: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toBeUndefined();
  });

  it('formats reasoning and cached details alone without fabricating a total', () => {
    const summary = formatLlmUsageSummary({ reasoningTokens: 12, cachedTokens: 64 });
    expect(summary).not.toBeNull();
    expect(summary).toContain('12');
    expect(summary).toContain('64');
    expect(summary).not.toContain('总计');
  });

  it('formats an explicitly reported zero reasoning detail alone without fabricating a total', () => {
    const summary = formatLlmUsageSummary({ reasoningTokens: 0 });
    expect(summary).not.toBeNull();
    expect(summary).toContain('思考 0');
    expect(summary).not.toContain('总计');
  });

  it('formats an explicitly reported zero cached detail alone without fabricating a total', () => {
    const summary = formatLlmUsageSummary({ cachedTokens: 0 });
    expect(summary).not.toBeNull();
    expect(summary).toContain('缓存命中 0');
    expect(summary).not.toContain('总计');
  });
});

describe('runTranslationBatches usage aggregation', () => {
  it('aggregates usage from each successful batch into progress and final result', async () => {
    const progressUsages: Array<LlmUsage | undefined> = [];
    const usagesByBatch: LlmUsage[] = [
      {
        promptTokens: 100,
        completionTokens: 20,
        totalTokens: 120,
        reasoningTokens: 5,
        cachedTokens: 40,
      },
      {
        promptTokens: 80,
        completionTokens: 30,
        totalTokens: 110,
        reasoningTokens: 3,
        cachedTokens: 10,
      },
    ];
    let callIndex = 0;

    const result = await runTranslationBatches({
      cues: makeCues(4),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      concurrency: 1,
      callLlm: async (messages) => {
        const lines = extractRequestedLines(messages[messages.length - 1].content);
        const usage = usagesByBatch[callIndex++];
        return { text: translateLines(lines), usage };
      },
      onCuesChange: (_cues, stats) => {
        progressUsages.push(stats.usage ? { ...stats.usage } : undefined);
      },
    });

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(callIndex).toBe(2);
    expect(result.cues.length).toBe(4);

    const expectedUsage = {
      promptTokens: 180,
      completionTokens: 50,
      totalTokens: 230,
      reasoningTokens: 8,
      cachedTokens: 50,
    };
    expect(result.usage).toEqual(expectedUsage);
    expect(result.stats.usage).toEqual(expectedUsage);
    expect(progressUsages).toContainEqual(expectedUsage);
  });

  it('keeps usage undefined when callers return plain text without usage', async () => {
    const result = await runTranslationBatches({
      cues: makeCues(2),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      callLlm: async (messages) => {
        const lines = extractRequestedLines(messages[messages.length - 1].content);
        return translateLines(lines);
      },
    });

    expect(result.cues.every((cue) => cue.status === 'done')).toBe(true);
    expect(result.usage).toBeUndefined();
    expect(result.stats.usage).toBeUndefined();
  });
});

describe('shared global LLM proxy state', () => {
  afterEach(() => {
    vi.resetModules();
  });

  async function loadProxyModule() {
    vi.resetModules();
    return await import('@/components/LlmProxySettingsSection');
  }

  it('keeps last confirmed view and notifies no subscriber when update fails', async () => {
    const mod = await loadProxyModule();
    const confirmed = {
      mode: 'system' as const,
      customUrl: 'http://127.0.0.1:7890',
      hasCustomCredentials: true,
    };
    const loaded = await mod.refreshLlmProxySettings(async () => confirmed);
    expect(loaded).toEqual({ ok: true, view: confirmed });
    expect(mod.getConfirmedLlmProxySettingsView()).toEqual(confirmed);

    const listener = vi.fn();
    const unsubscribe = mod.subscribeLlmProxySettings(listener);

    const outcome = await mod.applyLlmProxySettingsUpdate(
      { mode: 'custom', customUrlAction: { mode: 'set', url: 'socks5h://127.0.0.1:1080' } },
      async () => {
        throw new Error('磁盘只读，无法保存代理设置');
      },
    );

    expect(outcome).toEqual({ ok: false, error: '磁盘只读，无法保存代理设置' });
    // 严格不显示未确认模式：共享视图仍是上次服务端确认值
    expect(mod.getConfirmedLlmProxySettingsView()).toEqual(confirmed);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('broadcasts confirmed view to subscribers after successful update and uses keep/set/clear intents', async () => {
    const mod = await loadProxyModule();
    await mod.refreshLlmProxySettings(async () => ({
      mode: 'system',
      customUrl: null,
      hasCustomCredentials: false,
    }));

    const observed: Array<unknown> = [];
    const unsubscribe = mod.subscribeLlmProxySettings(() => {
      observed.push(mod.getConfirmedLlmProxySettingsView());
    });
    const update = vi.fn(async (patch) => {
      if (patch.mode === 'custom') {
        return {
          mode: 'custom' as const,
          customUrl: 'http://proxy.example:8080',
          hasCustomCredentials: true,
        };
      }
      return {
        mode: patch.mode,
        customUrl: null,
        hasCustomCredentials: false,
      };
    });

    const customPatch = mod.buildSetCustomLlmProxyUpdate('http://proxy.example:8080');
    expect(customPatch).toEqual({
      mode: 'custom',
      customUrlAction: { mode: 'set', url: 'http://proxy.example:8080' },
    });
    const outcome = await mod.applyLlmProxySettingsUpdate(customPatch, update);
    const expectedCustomView = {
      mode: 'custom',
      customUrl: 'http://proxy.example:8080',
      hasCustomCredentials: true,
    };
    expect(outcome).toEqual({ ok: true, view: expectedCustomView });
    expect(update).toHaveBeenCalledWith(customPatch);
    expect(observed).toEqual([expectedCustomView]);
    expect(mod.getConfirmedLlmProxySettingsView()).toEqual(expectedCustomView);

    // 切换直连/系统代理始终发送 keep，不清空已保存自定义地址与凭据
    const keepPatch = mod.buildKeepCustomLlmProxyUpdate('system');
    expect(keepPatch).toEqual({ mode: 'system', customUrlAction: { mode: 'keep' } });
    await mod.applyLlmProxySettingsUpdate(keepPatch, update);
    expect(mod.getConfirmedLlmProxySettingsView()).toEqual({
      mode: 'system',
      customUrl: null,
      hasCustomCredentials: false,
    });
    expect(observed).toHaveLength(2);

    // 清除自定义地址显式携带 clear 动作；从 custom 清除时回落到 system
    expect(mod.buildClearCustomLlmProxyUpdate('custom')).toEqual({
      mode: 'system',
      customUrlAction: { mode: 'clear' },
    });
    unsubscribe();
  });

  it('rejects stale initial load result when a newer confirmed update already landed', async () => {
    const mod = await loadProxyModule();
    let resolveLoad: ((view: {
      mode: 'system';
      customUrl: null;
      hasCustomCredentials: false;
    }) => void) | undefined;
    const loadPromise = mod.refreshLlmProxySettings(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const newerView = {
      mode: 'direct' as const,
      customUrl: null,
      hasCustomCredentials: false,
    };
    await mod.applyLlmProxySettingsUpdate(
      { mode: 'direct', customUrlAction: { mode: 'keep' } },
      async () => newerView,
    );
    resolveLoad?.({ mode: 'system', customUrl: null, hasCustomCredentials: false });
    const outcome = await loadPromise;

    expect(outcome).toEqual({ ok: true, view: newerView });
    expect(mod.getConfirmedLlmProxySettingsView()).toEqual(newerView);
  });

  it('serializes concurrent updates and publishes confirmed views without rollback', async () => {
    const mod = await loadProxyModule();
    await mod.refreshLlmProxySettings(async () => ({
      mode: 'system',
      customUrl: null,
      hasCustomCredentials: false,
    }));

    const observedA: Array<unknown> = [];
    const observedB: Array<unknown> = [];
    const unsubscribeA = mod.subscribeLlmProxySettings(() => {
      observedA.push(mod.getConfirmedLlmProxySettingsView());
    });
    const unsubscribeB = mod.subscribeLlmProxySettings(() => {
      observedB.push(mod.getConfirmedLlmProxySettingsView());
    });

    let notifyFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });
    let resolveFirst:
      | ((view: {
          mode: 'direct';
          customUrl: null;
          hasCustomCredentials: false;
        }) => void)
      | undefined;
    const firstUpdate = vi.fn(
      () =>
        new Promise<{
          mode: 'direct';
          customUrl: null;
          hasCustomCredentials: false;
        }>((resolve) => {
          resolveFirst = resolve;
          notifyFirstStarted?.();
        }),
    );
    const secondUpdate = vi.fn(async () => ({
      mode: 'custom' as const,
      customUrl: 'http://127.0.0.1:7890',
      hasCustomCredentials: true,
    }));

    const directOutcome = mod.applyLlmProxySettingsUpdate(
      mod.buildKeepCustomLlmProxyUpdate('direct'),
      firstUpdate,
    );
    const customOutcome = mod.applyLlmProxySettingsUpdate(
      mod.buildSetCustomLlmProxyUpdate('http://127.0.0.1:7890'),
      secondUpdate,
    );

    await firstStarted;
    // 第一笔未结算前第二笔 IPC 尚未发出，且不乐观发布未确认视图
    expect(firstUpdate).toHaveBeenCalledTimes(1);
    expect(secondUpdate).not.toHaveBeenCalled();
    expect(mod.getConfirmedLlmProxySettingsView()).toEqual({
      mode: 'system',
      customUrl: null,
      hasCustomCredentials: false,
    });

    resolveFirst?.({
      mode: 'direct',
      customUrl: null,
      hasCustomCredentials: false,
    });
    const [firstResult, secondResult] = await Promise.all([directOutcome, customOutcome]);

    expect(firstResult.ok).toBe(true);
    expect(secondResult).toEqual({
      ok: true,
      view: {
        mode: 'custom',
        customUrl: 'http://127.0.0.1:7890',
        hasCustomCredentials: true,
      },
    });
    expect(secondUpdate).toHaveBeenCalledTimes(1);

    const expectedViews = [
      { mode: 'direct', customUrl: null, hasCustomCredentials: false },
      {
        mode: 'custom',
        customUrl: 'http://127.0.0.1:7890',
        hasCustomCredentials: true,
      },
    ];
    expect(observedA).toEqual(expectedViews);
    expect(observedB).toEqual(expectedViews);
    expect(mod.getConfirmedLlmProxySettingsView()).toEqual(expectedViews[1]);

    unsubscribeA();
    unsubscribeB();
  });

  it('never persists legacy connectionMode or proxy credentials when saving profiles', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, String(value));
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      },
      dispatchEvent: () => true,
    });
    const configStore = await import('@/lib/llm/configStore');
    const legacyConfig = {
      ...configStore.createDefaultLlmConfig('deepseek'),
      apiKey: 'sk-profile-secret',
      connectionMode: 'proxy',
      proxyUrl: 'http://proxy-user:proxy-pass@proxy.example:8080',
      proxyUsername: 'proxy-user',
      proxyPassword: 'proxy-pass',
    };
    const store = {
      activeProfileId: 'legacy-profile',
      profiles: [{ id: 'legacy-profile', name: '旧方案', config: legacyConfig }],
    } as unknown as import('@/lib/llm/configStore').LlmProfileStore;

    configStore.saveLlmProfileStore(store);

    const rawProfiles = storage.get(configStore.LLM_PROFILES_STORAGE_KEY) ?? '';
    const rawLegacy = storage.get(configStore.LLM_CONFIG_STORAGE_KEY) ?? '';
    for (const raw of [rawProfiles, rawLegacy]) {
      expect(raw).not.toContain('connectionMode');
      expect(raw).not.toContain('proxy-pass');
      expect(raw).not.toContain('proxy-user');
      expect(raw).not.toContain('proxyUrl');
      expect(raw).not.toContain('proxyUsername');
      expect(raw).not.toContain('proxyPassword');
    }
    expect(rawProfiles).toContain('sk-profile-secret');

    const loaded = configStore.loadLlmProfileStore();
    expect(loaded.profiles[0].config).not.toHaveProperty('connectionMode');
    expect(loaded.profiles[0].config).not.toHaveProperty('proxyUrl');
    vi.unstubAllGlobals();
  });
});
