import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultLlmConfig } from '@/lib/llm/configStore';
import {
  parsePersonalConfigJson,
  collectPersonalConfig,
  serializePersonalConfig,
} from '@/lib/configExportImport';
import { runTranslationBatches } from '@/modules/translator/batchRunner';
import { TranslationPromptSettings } from '@/modules/translator/protocol';
import {
  buildTranslationCacheFingerprint,
  buildTranslationCacheKey,
  clearTranslationCache,
  getTranslationCacheBatch,
  putTranslationCacheBatch,
  sanitizeTranslatorPreferences,
  DEFAULT_TRANSLATOR_PREFERENCES,
  TranslationCacheEntry,
  trimTranslationCacheEntries,
} from '@/modules/translator/resumeStore';
import {
  formatTranslatedSrt,
  hasPositionTag,
  TranslateCue,
} from '@/modules/translator/srtCodec';

function cue(partial: Partial<TranslateCue> & Pick<TranslateCue, 'originalText'>): TranslateCue {
  return {
    cueId: partial.cueId ?? 'cue-1',
    index: partial.index ?? 1,
    timecode: partial.timecode ?? '00:00:01,000 --> 00:00:02,000',
    originalText: partial.originalText,
    translatedText: partial.translatedText ?? '',
    rawTranslatedText: partial.rawTranslatedText,
    status: partial.status ?? 'pending',
    errorMessage: partial.errorMessage,
  };
}

describe('hasPositionTag', () => {
  it('matches an1-an9, pos and move only inside ASS override blocks', () => {
    for (let n = 1; n <= 9; n++) {
      expect(hasPositionTag(`{\\an${n}}Hello`, 'all')).toBe(true);
    }
    expect(hasPositionTag('{\\pos(100,200)}Hello', 'all')).toBe(true);
    expect(hasPositionTag('{\\move(1,2,3,4)}Hello', 'all')).toBe(true);
    expect(hasPositionTag('{\\i1\\an8\\fs18}Hello', 'all')).toBe(true);
    expect(hasPositionTag('{\\an8\\fs20}Hello', 'an8Only')).toBe(true);
    expect(hasPositionTag('{\\i1\\an8}Hello', 'an8Only')).toBe(true);
  });

  it('ignores non-position tags and literal text outside blocks', () => {
    expect(hasPositionTag('{\\i1}Hello', 'all')).toBe(false);
    expect(hasPositionTag('Hello \\an8 world', 'all')).toBe(false);
    expect(hasPositionTag('{\\an10}', 'all')).toBe(false);
    expect(hasPositionTag('{\\pos(1,2)}Hello', 'an8Only')).toBe(false);
    expect(hasPositionTag('{\\an9}Hello', 'an8Only')).toBe(false);
  });

  it('matches uppercase position tags', () => {
    expect(hasPositionTag('{\\AN8}Hello', 'all')).toBe(true);
    expect(hasPositionTag('{\\AN8}Hello', 'an8Only')).toBe(true);
    expect(hasPositionTag('{\\Pos(100,200)}Hello', 'all')).toBe(true);
    expect(hasPositionTag('{\\Move(1,2,3,4)}Hello', 'all')).toBe(true);
  });
});

describe('formatTranslatedSrt - bilingual order & positioned strip', () => {
  const positioned = cue({
    originalText: '{\\an8}Hello',
    translatedText: '{\\an8}你好',
    status: 'done',
  });

  it('supports targetFirst and originalFirst', () => {
    expect(formatTranslatedSrt([positioned], 'bilingual')).toContain('{\\an8}你好\n{\\an8}Hello');
    expect(
      formatTranslatedSrt([positioned], 'bilingual', { bilingualOrder: 'originalFirst' }),
    ).toContain('{\\an8}Hello\n{\\an8}你好');
  });

  it('strips bilingual for positioned lines while keeping target', () => {
    const missingTag = cue({
      originalText: '{\\an8}Hello',
      translatedText: '你好',
      status: 'done',
    });
    const out = formatTranslatedSrt([missingTag], 'bilingual', {
      stripBilingualForPositioned: true,
      positionedLineKeep: 'target',
    });
    expect(out).toContain('{\\an8}你好');
    expect(out).not.toContain('Hello');

    // 译文已有位置标签时不得重复补回
    const alreadyTagged = cue({
      originalText: '{\\an8}Hello',
      translatedText: '{\\an8}你好',
      status: 'done',
    });
    const taggedOut = formatTranslatedSrt([alreadyTagged], 'bilingual', {
      stripBilingualForPositioned: true,
    });
    expect(taggedOut.match(/\{\\an8\}/g)).toHaveLength(1);
  });

  it('keeps original only when positionedLineKeep=original', () => {
    const out = formatTranslatedSrt([positioned], 'bilingual', {
      stripBilingualForPositioned: true,
      positionedLineKeep: 'original',
    });
    expect(out).toContain('{\\an8}Hello');
    expect(out).not.toContain('你好');
  });

  it('respects positionedTagScope and leaves targetOnly unaffected', () => {
    const pos = cue({
      originalText: '{\\pos(100,200)}Hello',
      translatedText: '你好',
      status: 'done',
    });
    const allOut = formatTranslatedSrt([pos], 'bilingual', {
      stripBilingualForPositioned: true,
      positionedTagScope: 'all',
    });
    expect(allOut).not.toContain('Hello');

    const an8Out = formatTranslatedSrt([pos], 'bilingual', {
      stripBilingualForPositioned: true,
      positionedTagScope: 'an8Only',
    });
    expect(an8Out).toContain('{\\pos(100,200)}Hello');

    expect(
      formatTranslatedSrt([positioned], 'targetOnly', {
        stripBilingualForPositioned: true,
      }),
    ).toContain('{\\an8}你好');
  });

  it('does not duplicate the same position tag when restoring across multiple lines', () => {
    const multiline = cue({
      originalText: '{\\an8}Line 1\n{\\an8}Line 2',
      translatedText: '第一行\n第二行',
      status: 'done',
    });
    const out = formatTranslatedSrt([multiline], 'bilingual', {
      stripBilingualForPositioned: true,
      positionedLineKeep: 'target',
    });
    expect(out).not.toContain('{\\an8}{\\an8}');
    expect(out.match(/\{\\an8\}/g)).toHaveLength(1);
    expect(out).toContain('{\\an8}第一行 第二行');
  });

  it('applies postRemoveChars dynamically on rawTranslatedText', () => {
    const rawCue = cue({
      originalText: 'Hello',
      translatedText: '你好',
      rawTranslatedText: '你好。',
      status: 'done',
    });
    expect(formatTranslatedSrt([rawCue], 'targetOnly')).toContain('你好');
    expect(
      formatTranslatedSrt([rawCue], 'targetOnly', { postRemoveChars: '' }),
    ).toContain('你好。');
    expect(
      formatTranslatedSrt([rawCue], 'targetOnly', { postRemoveChars: '。' }),
    ).toContain('你好');
  });
});

describe('translation cache fingerprint & storage', () => {
  const base = {
    sourceLang: '英语',
    targetLang: '简体中文',
    providerId: 'deepseek',
    baseUrl: 'https://api.example.com/v1/chat/completions',
    model: 'deepseek-chat',
    systemPrompt: '影视翻译',
    glossary: 'B:乙\nA:甲',
  };

  it('is stable for equivalent config and changes with model/lang/prompt/glossary', () => {
    const fp = buildTranslationCacheFingerprint(base);
    expect(buildTranslationCacheFingerprint({ ...base, glossary: 'A:甲\nB:乙' })).toBe(fp);
    expect(buildTranslationCacheFingerprint({ ...base, model: 'other' })).not.toBe(fp);
    expect(buildTranslationCacheFingerprint({ ...base, targetLang: 'English' })).not.toBe(fp);
    expect(buildTranslationCacheFingerprint({ ...base, systemPrompt: '另一提示词' })).not.toBe(fp);
    expect(buildTranslationCacheFingerprint({ ...base, glossary: 'A:甲' })).not.toBe(fp);
    expect(buildTranslationCacheFingerprint({ ...base, providerId: 'openai' })).not.toBe(fp);
  });

  it('keeps newest entries when trimming to capacity', () => {
    const entries: TranslationCacheEntry[] = [1, 2, 3].map((n) => ({
      cacheKey: `k${n}`,
      fingerprint: 'fp',
      originalText: `o${n}`,
      rawTranslatedText: `t${n}`,
      updatedAt: n,
    }));
    expect(trimTranslationCacheEntries(entries, 2).map((e) => e.cacheKey)).toEqual(['k3', 'k2']);
  });

  it('reads and writes cache entries through the in-memory fallback', async () => {
    await clearTranslationCache();
    const entry: TranslationCacheEntry = {
      cacheKey: 'k1',
      fingerprint: 'fp',
      originalText: 'Hello',
      rawTranslatedText: '你好',
      updatedAt: 1,
    };
    await putTranslationCacheBatch([entry, { ...entry, cacheKey: 'k2' }]);
    const hits = await getTranslationCacheBatch(['k1', 'k2', 'missing']);
    expect(hits.get('k1')?.rawTranslatedText).toBe('你好');
    expect(hits.has('missing')).toBe(false);
    await clearTranslationCache();
  });
});

describe('runTranslationBatches - translation memory cache', () => {
  const BASE_SETTINGS: TranslationPromptSettings = {
    targetLanguage: '简体中文',
    systemPrompt: '你是字幕翻译专家。',
    glossary: '',
    contextLines: 0,
  };

  const fingerprint = buildTranslationCacheFingerprint({
    targetLang: '简体中文',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    systemPrompt: '你是字幕翻译专家。',
  });

  function makeCache() {
    const entries = new Map<string, TranslationCacheEntry>();
    return {
      entries,
      access: {
        fingerprint,
        getBatch: async (keys: readonly string[]) => {
          const result = new Map<string, TranslationCacheEntry>();
          for (const key of keys) {
            const entry = entries.get(key);
            if (entry) result.set(key, entry);
          }
          return result;
        },
        putBatch: async (items: readonly TranslationCacheEntry[]) => {
          for (const item of items) entries.set(item.cacheKey, item);
        },
      },
    };
  }

  function makeCues(): TranslateCue[] {
    return [1, 2].map((n) =>
      cue({
        cueId: `cue-${n}`,
        index: n,
        originalText: `Line ${n}`,
      }),
    );
  }

  it('skips LLM requests on full cache hits and saves fresh translations', async () => {
    const cache = makeCache();
    let calls = 0;
    const first = await runTranslationBatches({
      cues: makeCues(),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      translationCache: cache.access,
      callLlm: async (messages) => {
        calls++;
        const lines = [...messages[messages.length - 1].content.matchAll(/<l id="(\d+)">([\s\S]*?)<\/l>/g)];
        return lines
          .map((m) => `<l id="${m[1]}">译${m[1]}</l>`)
          .join('\n');
      },
    });
    expect(calls).toBe(1);
    expect(first.cues.every((c) => c.status === 'done')).toBe(true);
    expect(cache.entries.size).toBe(2);

    const second = await runTranslationBatches({
      cues: makeCues(),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      translationCache: cache.access,
      callLlm: async () => {
        calls++;
        throw new Error('cache hit must not call LLM');
      },
    });
    expect(calls).toBe(1);
    expect(second.stats.apiCalls).toBe(0);
    expect(second.stats.cacheHits).toBe(2);
    expect(second.cues.map((c) => c.translatedText)).toEqual(['译1', '译2']);
  });

  it('does not re-request cache hits when onlyIncomplete is false', async () => {
    const cache = makeCache();
    let calls = 0;
    const callLlm = async (messages: readonly { content: string }[]) => {
      calls++;
      const lines = [
        ...messages[messages.length - 1].content.matchAll(/<l id="(\d+)">([\s\S]*?)<\/l>/g),
      ];
      return lines.map((m) => `<l id="${m[1]}">译${m[1]}</l>`).join('\n');
    };

    await runTranslationBatches({
      cues: makeCues(),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      translationCache: cache.access,
      callLlm,
    });
    expect(calls).toBe(1);

    const second = await runTranslationBatches({
      cues: makeCues(),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 2,
      translationCache: cache.access,
      onlyIncomplete: false,
      bypassCache: false,
      callLlm: async () => {
        calls++;
        throw new Error('cache hit must not call LLM when onlyIncomplete=false');
      },
    });

    expect(calls).toBe(1);
    expect(second.stats.apiCalls).toBe(0);
    expect(second.stats.cacheHits).toBe(2);
    expect(second.cues.every((c) => c.status === 'done')).toBe(true);
  });

  it('bypassCache forces fresh requests and overwrites the cache entry', async () => {
    const cache = makeCache();
    const key = buildTranslationCacheKey(fingerprint, 'Line 1');
    cache.entries.set(key, {
      cacheKey: key,
      fingerprint,
      originalText: 'Line 1',
      rawTranslatedText: '旧译文',
      updatedAt: 1,
    });

    let calls = 0;
    const result = await runTranslationBatches({
      cues: makeCues().slice(0, 1),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 1,
      translationCache: cache.access,
      bypassCache: true,
      callLlm: async () => {
        calls++;
        return '<l id="1">新译文</l>';
      },
    });

    expect(calls).toBe(1);
    expect(result.stats.cacheHits).toBe(0);
    expect(result.cues[0].translatedText).toBe('新译文');
    expect(cache.entries.get(key)?.rawTranslatedText).toBe('新译文');
  });

  it('keeps batchRunner and formatTranslatedSrt consistent after postRemoveChars exposes a trailing ellipsis', async () => {
    const result = await runTranslationBatches({
      cues: [cue({ originalText: 'Hello' })],
      llmConfig: createDefaultLlmConfig(),
      promptSettings: { ...BASE_SETTINGS, postRemoveChars: '。' },
      batchSize: 1,
      callLlm: async () => '<l id="1">你好……。</l>',
    });

    expect(result.cues[0].translatedText).toBe('你好');
    const srt = formatTranslatedSrt(result.cues, 'targetOnly', {
      postRemoveChars: '。',
      targetLanguage: '简体中文',
    });
    expect(srt).toContain('你好');
    expect(srt).not.toContain('……');
    expect(srt).not.toContain('。');
  });

  it('rejects a cache entry whose originalText does not match (collision guard)', async () => {
    const cache = makeCache();
    const key = buildTranslationCacheKey(fingerprint, 'Line 1');
    cache.entries.set(key, {
      cacheKey: key,
      fingerprint,
      originalText: 'A different line',
      rawTranslatedText: '错误缓存',
      updatedAt: 1,
    });

    let calls = 0;
    const result = await runTranslationBatches({
      cues: makeCues().slice(0, 1),
      llmConfig: createDefaultLlmConfig(),
      promptSettings: BASE_SETTINGS,
      batchSize: 1,
      translationCache: cache.access,
      callLlm: async () => {
        calls++;
        return '<l id="1">正确译文</l>';
      },
    });

    expect(calls).toBe(1);
    expect(result.stats.cacheHits).toBe(0);
    expect(result.cues[0].translatedText).toBe('正确译文');
  });
});

describe('translator preferences - new fields backward compatibility', () => {
  it('falls back to defaults when old prefs are missing new fields', () => {
    const sanitized = sanitizeTranslatorPreferences(
      {
        sourceLanguage: '英语',
        targetLanguage: '简体中文',
        exportMode: 'bilingual',
        batchSize: 20,
        contextLines: 3,
        concurrency: 3,
        useCache: true,
        exportNameTemplate: '{name}_{mode}.srt',
        postRemoveChars: '',
      },
      DEFAULT_TRANSLATOR_PREFERENCES,
    );
    expect(sanitized.bilingualOrder).toBe('targetFirst');
    expect(sanitized.stripBilingualForPositioned).toBe(false);
    expect(sanitized.positionedTagScope).toBe('all');
    expect(sanitized.positionedLineKeep).toBe('target');
  });
});

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

describe('config export/import - bilingual & positioned fields', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      localStorage: new MemoryStorage(),
      dispatchEvent: () => true,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('round-trips new preference fields', () => {
    const config = collectPersonalConfig();
    config.translator.preferences = {
      ...config.translator.preferences,
      bilingualOrder: 'originalFirst',
      stripBilingualForPositioned: true,
      positionedTagScope: 'an8Only',
      positionedLineKeep: 'original',
    };

    const parsed = parsePersonalConfigJson(serializePersonalConfig(config));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.translator.preferences).toMatchObject({
      bilingualOrder: 'originalFirst',
      stripBilingualForPositioned: true,
      positionedTagScope: 'an8Only',
      positionedLineKeep: 'original',
    });
  });

  it('rejects invalid values for the four new preference fields', () => {
    const makeRaw = () =>
      JSON.parse(serializePersonalConfig(collectPersonalConfig())) as {
        translator: { preferences: Record<string, unknown> };
      };
    const cases: Array<[string, unknown]> = [
      ['bilingualOrder', 'invalid'],
      ['stripBilingualForPositioned', 'yes'],
      ['positionedTagScope', 'posOnly'],
      ['positionedLineKeep', 'both'],
    ];
    for (const [field, value] of cases) {
      const raw = makeRaw();
      raw.translator.preferences[field] = value;
      const parsed = parsePersonalConfigJson(JSON.stringify(raw));
      expect(parsed.ok, field).toBe(false);
    }
  });

  it('falls back to defaults for legacy configs missing new fields', () => {
    const raw = JSON.parse(serializePersonalConfig(collectPersonalConfig())) as {
      translator: { preferences: Record<string, unknown> };
    };
    delete raw.translator.preferences.bilingualOrder;
    delete raw.translator.preferences.stripBilingualForPositioned;
    delete raw.translator.preferences.positionedTagScope;
    delete raw.translator.preferences.positionedLineKeep;

    const parsed = parsePersonalConfigJson(JSON.stringify(raw));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.translator.preferences).toMatchObject({
      bilingualOrder: 'targetFirst',
      stripBilingualForPositioned: false,
      positionedTagScope: 'all',
      positionedLineKeep: 'target',
    });
  });
});
