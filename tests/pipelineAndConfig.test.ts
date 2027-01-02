import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyPersonalConfig,
  collectPersonalConfig,
  CONFIG_FILE_MAX_BYTES,
  CONFIG_IMPORTED_EVENT,
  mergeImportedLlmProfileStore,
  parsePersonalConfigJson,
  serializePersonalConfig,
  stripApiKeysFromProfileStore,
} from '@/lib/configExportImport';
import {
  CLEANER_LLM_CONFIG_STORAGE_KEY,
  createDefaultLlmConfig,
  LLM_CONFIG_STORAGE_KEY,
  LLM_PROFILES_STORAGE_KEY,
  LlmProfileStore,
  readStoredCleanerLlmConfig,
  saveCleanerLlmConfig,
} from '@/lib/llm/configStore';
import {
  CLEANER_INTERJECTIONS_STORAGE_KEY,
  CLEANER_PREFS_STORAGE_KEY,
  CLEANER_SYMBOLS_STORAGE_KEY,
  normalizeCleanerPreferences,
} from '@/modules/cleaner/cleanerPrefs';
import { createCleanOptions } from '@/modules/cleaner/presets';
import { CASING_NAMES_STORAGE_KEY } from '@/modules/cleaner/changeCasingEngine';
import {
  REPLACE_RULE_GROUPS_STORAGE_KEY,
  REPLACE_RULES_STORAGE_KEY,
} from '@/modules/cleaner/replaceEngine';
import { createDefaultAssConfig } from '@/modules/ass-converter/presets';
import {
  GLOSSARIES_STORAGE_KEY,
  PROMPT_TEMPLATES_STORAGE_KEY,
} from '@/modules/translator/promptPresets';
import { createPipelineFile, normalizeBaseName } from '@/modules/pipeline/types';
import {
  acknowledgeRelayFiles,
  consumePipelineFiles,
  enqueuePipelineFiles,
  getStagedFiles,
  sanitizePipelineQueues,
  stageFilesForStep,
  usePipelineStore,
} from '@/modules/pipeline/store';
import { cleanSubtitleBlocks, parseRawSrtForCleaner } from '@/modules/cleaner/cleanEngine';
import { reorderSubtitleCues } from '@/modules/cleaner/lyricReorderEngine';
import {
  formatTranslatedSrt,
  makeUniqueSrtFilename,
  parseSrtForTranslation,
  TranslateCue,
} from '@/modules/translator/srtCodec';
import {
  exportAssFile,
  isLyricCue,
  parseSRT,
  splitCue,
} from '@/modules/ass-converter/assEngine';
import {
  createTranslatorJobPersistScheduler,
  saveTranslatorJob,
  TranslatorFileJob,
} from '@/modules/translator/resumeStore';

class MemoryStorage {
  protected store = new Map<string, string>();

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.store.entries());
  }
}

function makeFakeWindow() {
  const localStorage = new MemoryStorage();
  const events: string[] = [];
  return {
    localStorage,
    events,
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  };
}

type FakeWindow = ReturnType<typeof makeFakeWindow>;

describe('normalizeBaseName', () => {
  it('strips extensions and repeated pipeline suffixes without stacking', () => {
    expect(normalizeBaseName('Show.S01E01.srt')).toBe('Show.S01E01');
    expect(normalizeBaseName('Show.S01E01_cleaned.srt')).toBe('Show.S01E01');
    expect(normalizeBaseName('Show.S01E01_cleaned_reordered.srt')).toBe('Show.S01E01');
    expect(normalizeBaseName('Show.S01E01_cleaned_bilingual_zh_translated.SRT')).toBe(
      'Show.S01E01',
    );
    expect(normalizeBaseName('Show.S01E01_cleaned_cleaned_zh_zh.ass')).toBe('Show.S01E01');
    expect(normalizeBaseName('/tmp/incoming/Show.S01E01_bilingual.srt')).toBe('Show.S01E01');
  });

  it('is strictly idempotent for repeated extensions, empty names and multi-dot names', () => {
    const samples = [
      'Show.srt_cleaned.srt',
      'Movie.en_clean_bilingual.srt',
      'Movie..en..2024.srt',
      '',
      '   ',
      '_cleaned.srt',
      'A.B.C.ass',
    ];

    for (const sample of samples) {
      const once = normalizeBaseName(sample);
      expect(normalizeBaseName(once)).toBe(once);
    }

    expect(normalizeBaseName('Show.srt_cleaned.srt')).toBe('Show');
    expect(normalizeBaseName('Movie.en_clean_bilingual.srt')).toBe('Movie.en');
    expect(normalizeBaseName('Movie..en..2024.srt')).toBe('Movie..en..2024');
    expect(normalizeBaseName('')).toBe('subtitle');
  });

  it('is idempotent across consecutive clean -> translate -> convert rounds', () => {
    const first = normalizeBaseName('My.Show.S02E03_cleaned_reordered.srt');
    const second = normalizeBaseName(`${first}_bilingual.srt`);
    const third = normalizeBaseName(`${second}_translated.srt`);
    expect(first).toBe('My.Show.S02E03');
    expect(second).toBe('My.Show.S02E03');
    expect(third).toBe('My.Show.S02E03');
  });
});

describe('pipeline store', () => {
  beforeEach(() => {
    usePipelineStore.setState({
      queues: { translate: [], 'srt-to-ass': [], 'ass-to-pgs': [] },
      hydrated: true,
    });
  });

  it('enqueues, consumes and clears each target slot independently', () => {
    const file = createPipelineFile({
      fileName: 'Episode01_cleaned_bilingual.srt',
      content: '1\n00:00:01,000 --> 00:00:02,000\nHello\n',
      sourceStep: 'clean',
      cueCount: 1,
    });

    expect(enqueuePipelineFiles('translate', [file])).toBe(1);
    expect(usePipelineStore.getState().queues.translate).toHaveLength(1);
    expect(usePipelineStore.getState().queues['srt-to-ass']).toHaveLength(0);

    // 同名文件再次送入视为覆盖，不重复堆叠
    expect(enqueuePipelineFiles('translate', [file])).toBe(1);
    expect(usePipelineStore.getState().queues.translate).toHaveLength(1);

    const consumed = consumePipelineFiles('translate');
    expect(consumed).toHaveLength(1);
    expect(consumed[0].baseName).toBe('Episode01');
    expect(consumed[0].fileName).toBe('Episode01.srt');
    expect(usePipelineStore.getState().queues.translate).toHaveLength(0);
  });

  it('supports two-phase relay handoff: stage -> read -> acknowledge', async () => {
    const file = createPipelineFile({
      fileName: 'Episode02_cleaned.srt',
      content: '1\n00:00:01,000 --> 00:00:02,000\nHello\n',
      sourceStep: 'clean',
      cueCount: 1,
    });

    const staged = await stageFilesForStep('translate', [file]);
    // Node 环境无 IndexedDB，persisted 应为 false，但内存队列仍可继续流转
    expect(staged.persisted).toBe(false);
    expect(getStagedFiles('translate')).toHaveLength(1);

    // 读取阶段不得清空槽位，避免目标页写入失败时丢文件
    expect(getStagedFiles('translate')[0].id).toBe(file.id);
    expect(getStagedFiles('translate')).toHaveLength(1);

    await acknowledgeRelayFiles('translate', [file.id]);
    expect(getStagedFiles('translate')).toHaveLength(0);
  });

  it('awaits hydration before staging so the other slot is not overwritten', async () => {
    const persistedOther = createPipelineFile({
      fileName: 'Episode09_bilingual.srt',
      content: '1\n00:00:01,000 --> 00:00:02,000\nPersisted\n',
      sourceStep: 'translate',
      cueCount: 1,
    });
    const incoming = createPipelineFile({
      fileName: 'Episode10_cleaned.srt',
      content: '1\n00:00:01,000 --> 00:00:02,000\nIncoming\n',
      sourceStep: 'clean',
      cueCount: 1,
    });

    const originalEnsureHydrated = usePipelineStore.getState().ensureHydrated;
    usePipelineStore.setState({
      hydrated: false,
      queues: { translate: [], 'srt-to-ass': [], 'ass-to-pgs': [] },
      // 模拟水合时从 IndexedDB 读回另一槽位的持久化文件。
      ensureHydrated: async () => {
        await Promise.resolve();
        usePipelineStore.setState({
          hydrated: true,
          queues: { translate: [], 'srt-to-ass': [persistedOther], 'ass-to-pgs': [] },
        });
      },
    });

    try {
      await stageFilesForStep('translate', [incoming]);
      expect(getStagedFiles('srt-to-ass').map((file) => file.id)).toEqual([persistedOther.id]);
      expect(getStagedFiles('translate').map((file) => file.id)).toEqual([incoming.id]);
    } finally {
      usePipelineStore.setState({ ensureHydrated: originalEnsureHydrated });
    }
  });

  it('keeps the ass-to-pgs relay slot independent and preserves .ass format', async () => {
    const ass = createPipelineFile({
      fileName: 'Episode03_cleaned.srt',
      content: '[Script Info]\nTitle: demo\n\n[Events]\n',
      sourceStep: 'srt-to-ass',
      cueCount: 2,
      format: 'ass',
    });

    expect(ass.fileName).toBe('Episode03.ass');
    expect(ass.format).toBe('ass');

    await stageFilesForStep('ass-to-pgs', [ass]);
    expect(getStagedFiles('ass-to-pgs')).toHaveLength(1);
    expect(getStagedFiles('srt-to-ass')).toHaveLength(0);

    await acknowledgeRelayFiles('ass-to-pgs', [ass.id]);
    expect(getStagedFiles('ass-to-pgs')).toHaveLength(0);
  });

  it('normalizes legacy persisted queues missing the ass-to-pgs slot and format field', () => {
    const result = sanitizePipelineQueues({
      translate: [],
      'srt-to-ass': [
        {
          id: 'legacy-srt',
          baseName: 'Legacy',
          fileName: 'Legacy.srt',
          content: '1\n00:00:01,000 --> 00:00:02,000\nHello\n',
          sourceStep: 'clean',
          cueCount: 1,
          createdAt: 1,
        },
        {
          id: 'legacy-ass',
          baseName: 'LegacyAss',
          fileName: 'LegacyAss.ass',
          content: '[Script Info]\n[Events]\n',
          sourceStep: 'srt-to-ass',
          cueCount: 1,
          createdAt: 2,
        },
      ],
    });

    expect(result['ass-to-pgs']).toEqual([]);
    expect(result['srt-to-ass'][0].format).toBe('srt');
    expect(result['srt-to-ass'][1].format).toBe('ass');
  });

  it('deduplicates duplicate file names inside a single incoming batch', () => {
    const first = createPipelineFile({
      fileName: 'Duplicate.srt',
      content: '1\n00:00:01,000 --> 00:00:02,000\nFirst\n',
      sourceStep: 'translate',
      cueCount: 1,
    });
    const second = createPipelineFile({
      fileName: 'Duplicate.srt',
      content: '1\n00:00:01,000 --> 00:00:02,000\nSecond\n',
      sourceStep: 'translate',
      cueCount: 1,
    });

    expect(enqueuePipelineFiles('srt-to-ass', [first, second])).toBe(2);
    const staged = getStagedFiles('srt-to-ass');
    expect(staged).toHaveLength(1);
    expect(staged[0].id).toBe(second.id);
    expect(staged[0].content).toContain('Second');
  });
});

describe('makeUniqueSrtFilename', () => {
  it('deduplicates rendered fixed-template filenames without infinite loops', () => {
    const usedNames = new Set<string>();
    const names = [0, 1, 2].map(() => makeUniqueSrtFilename('output.srt', usedNames));
    expect(names).toEqual(['output.srt', 'output_2.srt', 'output_3.srt']);
  });

  it('keeps the extension intact and handles mixed case', () => {
    const usedNames = new Set<string>(['Episode.SRT']);
    expect(makeUniqueSrtFilename('Episode.SRT', usedNames)).toBe('Episode_2.SRT');
    expect(makeUniqueSrtFilename('no-extension', usedNames)).toBe('no-extension.srt');
  });
});

describe('end-to-end pure pipeline (clean -> lyric reorder -> bilingual -> ASS)', () => {
  it('keeps bilingual cues aligned and routes failed foreign lines to other style', () => {
    const source = `1
00:00:01,000 --> 00:00:03,000
[door slams]
Hello there.

2
00:00:04,000 --> 00:00:06,000
♪ Walking through the rain ♪

3
00:00:07,000 --> 00:00:09,000
We need to leave now.
`;

    const rawBlocks = parseRawSrtForCleaner(source);
    const cleaned = cleanSubtitleBlocks(rawBlocks, createCleanOptions('standard'));
    const reordered = reorderSubtitleCues(cleaned.cues, '♪');

    expect(reordered.text).not.toContain('[door slams]');
    expect(reordered.cues.map((cue) => cue.lines.join(' '))).toEqual([
      'Hello there.',
      'We need to leave now.',
      '♪ Walking through the rain ♪',
    ]);

    const jobs = parseSrtForTranslation(reordered.text);
    expect(jobs).toHaveLength(3);

    const translated: TranslateCue[] = jobs.map((cue, index) => {
      if (index === 0) {
        return { ...cue, translatedText: '你好。', status: 'done' as const };
      }
      if (index === 1) {
        return {
          ...cue,
          translatedText: '',
          status: 'failed' as const,
          errorMessage: 'upstream timeout',
        };
      }
      return { ...cue, translatedText: '♪ 雨中漫步 ♪', status: 'done' as const };
    });

    const bilingual = formatTranslatedSrt(translated, 'bilingual');
    expect(bilingual).toContain('你好。\nHello there.');
    expect(bilingual).toContain('♪ 雨中漫步 ♪\n♪ Walking through the rain ♪');
    // 失败条必须保持单行外语原文，绝不允许出现空行占位
    expect(bilingual).toContain('We need to leave now.');
    expect(bilingual).not.toContain('\n\n\n');

    const cues = parseSRT(bilingual);
    expect(cues).toHaveLength(3);
    expect(splitCue(cues[0])).toEqual({ zh: '你好。', other: 'Hello there.' });
    expect(splitCue(cues[1])).toEqual({ zh: null, other: 'We need to leave now.' });
    expect(splitCue(cues[2])).toEqual({
      zh: '♪ 雨中漫步 ♪',
      other: '♪ Walking through the rain ♪',
    });

    const config = createDefaultAssConfig('default');
    expect(isLyricCue(cues[2], config.lyric.symbols)).toBe(true);
    expect(isLyricCue(cues[1], config.lyric.symbols)).toBe(false);

    const baseName = normalizeBaseName('My.Show.S01E01_cleaned_bilingual.srt');
    const ass = exportAssFile({ name: `${baseName}.srt`, cues }, config, {
      sortByStartTime: false,
    });

    expect(ass.startsWith('\uFEFF')).toBe(true);
    expect(ass).toContain('\r\n');
    expect(ass).not.toMatch(/(^|[^\r])\n/);
    expect(ass).toContain('Title: My.Show.S01E01');
    expect(ass).toContain('Style: Lyric,');

    const failedDialogue = ass
      .split('\r\n')
      .find((line) => line.includes('We need to leave now.'));
    expect(failedDialogue).toBeTruthy();
    // 失败外语条使用 other 覆盖标签，不错误套用中文主样式
    expect(failedDialogue).toContain('\\fnRoboto');
    expect(failedDialogue).toContain('\\c&H0066D1FF&');
  });

  it('keeps multi-line originals and non-English failed cues aligned in step 2 -> 3', () => {
    const source = `1
00:00:01,000 --> 00:00:02,000
一行目
二行目

2
00:00:03,000 --> 00:00:04,000
안녕하세요

3
00:00:05,000 --> 00:00:06,000
こんにちは
`;

    const jobs = parseSrtForTranslation(source);
    expect(jobs).toHaveLength(3);

    const translated: TranslateCue[] = jobs.map((cue, index) => {
      if (index === 0) {
        return { ...cue, translatedText: '第一行 第二行', status: 'done' as const };
      }
      return { ...cue, translatedText: '', status: 'failed' as const };
    });

    const bilingual = formatTranslatedSrt(translated, 'bilingual');
    const cues = parseSRT(bilingual);
    expect(cues).toHaveLength(3);

    // 多行原文折叠为单行，成功条严格两行且不错位
    expect(splitCue(cues[0])).toEqual({ zh: '第一行 第二行', other: '一行目 二行目' });
    // 非英文失败条保持单行原文，归入 other，不与中文行错位
    expect(splitCue(cues[1])).toEqual({ zh: null, other: '안녕하세요' });
    expect(splitCue(cues[2])).toEqual({ zh: null, other: 'こんにちは' });

    const ass = exportAssFile({ name: 'multilingual.srt', cues }, createDefaultAssConfig('default'), {
      sortByStartTime: false,
    });
    const koreanDialogue = ass.split('\r\n').find((line) => line.includes('안녕하세요'));
    expect(koreanDialogue).toBeTruthy();
    expect(koreanDialogue).toContain('\\fnRoboto');
  });
});

describe('personal config export / import', () => {
  let fakeWindow: FakeWindow;

  beforeEach(() => {
    fakeWindow = makeFakeWindow();
    vi.stubGlobal('window', fakeWindow);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function seedProfiles(store: LlmProfileStore) {
    fakeWindow.localStorage.setItem(LLM_PROFILES_STORAGE_KEY, JSON.stringify(store));
  }

  function profileStoreWithKeys(): LlmProfileStore {
    const base = createDefaultLlmConfig('deepseek');
    return {
      activeProfileId: 'profile-a',
      profiles: [
        { id: 'profile-a', name: '工作 DeepSeek', config: { ...base, apiKey: 'sk-secret-a' } },
        { id: 'profile-b', name: '备用中转', config: { ...base, apiKey: 'sk-secret-b' } },
      ],
    };
  }

  function validConfig() {
    return collectPersonalConfig();
  }

  it('default export strips 100% of API keys', () => {
    seedProfiles(profileStoreWithKeys());

    const config = collectPersonalConfig();
    expect(config.translator.llmProfiles.profiles.map((profile) => profile.config.apiKey)).toEqual([
      '',
      '',
    ]);

    const json = serializePersonalConfig(config);
    expect(json).not.toContain('sk-secret-a');
    expect(json).not.toContain('sk-secret-b');

    const stripped = stripApiKeysFromProfileStore(profileStoreWithKeys());
    expect(stripped.profiles.every((profile) => profile.config.apiKey === '')).toBe(true);
    // 原始对象不得被修改
    expect(profileStoreWithKeys().profiles[0].config.apiKey).toBe('sk-secret-a');
  });

  it('round-trips optional streamKeepAlive through export/import and strips only API keys', () => {
    const store: LlmProfileStore = {
      activeProfileId: 'profile-a',
      profiles: [
        {
          id: 'profile-a',
          name: '工作 DeepSeek',
          config: {
            ...createDefaultLlmConfig('deepseek'),
            apiKey: 'sk-secret-a',
            streamKeepAlive: true,
          },
        },
        {
          id: 'profile-b',
          name: '备用中转',
          config: { ...createDefaultLlmConfig('deepseek'), apiKey: 'sk-secret-b' },
        },
      ],
    };
    seedProfiles(store);

    const stripped = stripApiKeysFromProfileStore(store);
    expect(stripped.profiles[0].config.streamKeepAlive).toBe(true);
    expect(stripped.profiles[1].config).not.toHaveProperty('streamKeepAlive');

    const config = collectPersonalConfig();
    expect(config.translator.llmProfiles.profiles[0].config.streamKeepAlive).toBe(true);
    const parsed = parsePersonalConfigJson(serializePersonalConfig(config));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.config.translator.llmProfiles.profiles[0].config.streamKeepAlive).toBe(true);
      expect(parsed.config.translator.llmProfiles.profiles[1].config).not.toHaveProperty(
        'streamKeepAlive',
      );
    }

    // 旧备份不含该字段时保持兼容；非布尔值严格拒绝。
    const legacy = JSON.parse(serializePersonalConfig(config)) as {
      translator: { llmProfiles: { profiles: Array<{ config: Record<string, unknown> }> } };
    };
    delete legacy.translator.llmProfiles.profiles[0].config.streamKeepAlive;
    expect(parsePersonalConfigJson(JSON.stringify(legacy)).ok).toBe(true);

    const bad = JSON.parse(serializePersonalConfig(config)) as typeof legacy;
    bad.translator.llmProfiles.profiles[0].config.streamKeepAlive = 1;
    const badResult = parsePersonalConfigJson(JSON.stringify(bad));
    expect(badResult.ok).toBe(false);
    if (!badResult.ok) expect(badResult.error).toContain('streamKeepAlive');
  });

  it('keeps API keys only when explicitly requested', () => {
    seedProfiles(profileStoreWithKeys());
    const config = collectPersonalConfig({ includeApiKeys: true });
    expect(config.translator.llmProfiles.profiles[0].config.apiKey).toBe('sk-secret-a');
    expect(config.translator.llmProfiles.profiles[1].config.apiKey).toBe('sk-secret-b');
  });

  it('reuses local keys only for same id/name with identical provider and endpoint', () => {
    const local = profileStoreWithKeys();
    const imported: LlmProfileStore = {
      activeProfileId: 'profile-a',
      profiles: [
        {
          id: 'profile-a',
          name: '完全不同的名称',
          config: { ...createDefaultLlmConfig('deepseek'), apiKey: '' },
        },
        {
          id: 'new-profile',
          name: '备用中转',
          config: { ...createDefaultLlmConfig('deepseek'), apiKey: '' },
        },
        {
          id: 'new-profile-2',
          name: '新方案',
          config: { ...createDefaultLlmConfig('deepseek'), apiKey: '' },
        },
      ],
    };

    const merged = mergeImportedLlmProfileStore(imported, local);
    expect(merged.preservedApiKeyCount).toBe(2);
    expect(merged.store.profiles[0].config.apiKey).toBe('sk-secret-a');
    expect(merged.store.profiles[1].config.apiKey).toBe('sk-secret-b');
    expect(merged.store.profiles[2].config.apiKey).toBe('');
    expect(merged.requiresApiKeyEntryNames).toEqual(['新方案']);
  });

  it('does not reuse keys when provider or endpoint changed', () => {
    const local = profileStoreWithKeys();

    const changedEndpoint = mergeImportedLlmProfileStore(
      {
        activeProfileId: 'profile-a',
        profiles: [
          {
            id: 'profile-a',
            name: '工作 DeepSeek',
            config: {
              ...createDefaultLlmConfig('deepseek'),
              apiUrl: 'https://evil.example.com/v1/chat/completions',
              apiKey: '',
            },
          },
        ],
      },
      local,
    );
    expect(changedEndpoint.preservedApiKeyCount).toBe(0);
    expect(changedEndpoint.store.profiles[0].config.apiKey).toBe('');
    expect(changedEndpoint.requiresApiKeyEntryNames).toEqual(['工作 DeepSeek']);

    const changedProvider = mergeImportedLlmProfileStore(
      {
        activeProfileId: 'profile-a',
        profiles: [
          {
            id: 'profile-a',
            name: '工作 DeepSeek',
            config: { ...createDefaultLlmConfig('openrouter'), apiKey: '' },
          },
        ],
      },
      local,
    );
    expect(changedProvider.preservedApiKeyCount).toBe(0);
    expect(changedProvider.store.profiles[0].config.apiKey).toBe('');
  });

  it('does not reuse keys when the same name is ambiguous', () => {
    const ambiguousLocal: LlmProfileStore = {
      activeProfileId: 'a',
      profiles: [
        {
          id: 'a',
          name: '同名方案',
          config: { ...createDefaultLlmConfig('deepseek'), apiKey: 'sk-a' },
        },
        {
          id: 'b',
          name: '同名方案',
          config: { ...createDefaultLlmConfig('deepseek'), apiKey: 'sk-b' },
        },
      ],
    };

    const merged = mergeImportedLlmProfileStore(
      {
        activeProfileId: 'c',
        profiles: [
          {
            id: 'c',
            name: '同名方案',
            config: { ...createDefaultLlmConfig('deepseek'), apiKey: '' },
          },
        ],
      },
      ambiguousLocal,
    );

    expect(merged.preservedApiKeyCount).toBe(0);
    expect(merged.store.profiles[0].config.apiKey).toBe('');
  });

  it('rejects duplicate profile ids and malformed schema', () => {
    const duplicate = validConfig();
    duplicate.translator.llmProfiles.profiles.push({
      ...duplicate.translator.llmProfiles.profiles[0],
    });
    const duplicateResult = parsePersonalConfigJson(serializePersonalConfig(duplicate));
    expect(duplicateResult.ok).toBe(false);
    if (!duplicateResult.ok) expect(duplicateResult.error).toContain('重复 id');

    const missingApp: Partial<ReturnType<typeof validConfig>> = { ...validConfig() };
    delete missingApp.app;
    const missingAppResult = parsePersonalConfigJson(JSON.stringify(missingApp));
    expect(missingAppResult.ok).toBe(false);
    if (!missingAppResult.ok) expect(missingAppResult.error).toContain('不是本应用的配置备份');

    const badType = validConfig();
    (badType.translator.preferences as unknown as { batchSize: unknown }).batchSize = 'many';
    const badTypeResult = parsePersonalConfigJson(serializePersonalConfig(badType));
    expect(badTypeResult.ok).toBe(false);
    if (!badTypeResult.ok) expect(badTypeResult.error).toContain('batchSize');
  });

  it('rejects out-of-range ASS numeric fields instead of falling back', () => {
    const badAss = validConfig();
    badAss.ass.style.zh.fontSize = 0;
    const fontSizeResult = parsePersonalConfigJson(serializePersonalConfig(badAss));
    expect(fontSizeResult.ok).toBe(false);
    if (!fontSizeResult.ok) expect(fontSizeResult.error).toContain('fontSize');

    const badAlign = validConfig();
    badAlign.ass.style.align = 99;
    const alignResult = parsePersonalConfigJson(serializePersonalConfig(badAlign));
    expect(alignResult.ok).toBe(false);
    if (!alignResult.ok) expect(alignResult.error).toContain('align');
  });

  it('does not report keyless local providers as missing API keys', () => {
    const merged = mergeImportedLlmProfileStore(
      {
        activeProfileId: 'local-ollama',
        profiles: [
          {
            id: 'local-ollama',
            name: '本机 Ollama',
            config: createDefaultLlmConfig('ollama'),
          },
          {
            id: 'local-lmstudio',
            name: '本机 LM Studio',
            config: createDefaultLlmConfig('lmstudio'),
          },
        ],
      },
      { activeProfileId: 'none', profiles: [] },
    );

    expect(merged.requiresApiKeyEntryNames).toEqual([]);
    expect(merged.preservedApiKeyCount).toBe(0);
  });

  it('rejects oversized config text even when the UI size guard is bypassed', () => {
    const oversized = 'x'.repeat(CONFIG_FILE_MAX_BYTES + 1);
    const result = parsePersonalConfigJson(oversized);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('过大');
  });

  it('returns readable Chinese errors for invalid JSON or unsupported schema', () => {
    const broken = parsePersonalConfigJson('{ not json');
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.error).toContain('JSON 格式无效');

    const wrongVersion = parsePersonalConfigJson(
      JSON.stringify({ app: 'subtitle-pipeline', schemaVersion: 99 }),
    );
    expect(wrongVersion.ok).toBe(false);
    if (!wrongVersion.ok) expect(wrongVersion.error).toContain('配置版本不受支持');

    const missingSections = parsePersonalConfigJson(
      JSON.stringify({
        app: 'subtitle-pipeline',
        schemaVersion: 1,
        cleaner: {},
        ass: {},
      }),
    );
    expect(missingSections.ok).toBe(false);
    if (!missingSections.ok) expect(missingSections.error).toContain('第 2 页翻译配置');
  });

  it('applies a valid export, preserves local keys and dispatches hot-refresh event', () => {
    seedProfiles(profileStoreWithKeys());
    const config = collectPersonalConfig();
    config.cleaner = {
      preferences:
        normalizeCleanerPreferences({
          basePreset: 'keepLyrics',
          options: { ...createCleanOptions('keepLyrics'), removeItalicTags: true },
          lyricReorderEnabled: false,
          lyricMarker: '♫',
          lyricAnPosition: 'an8',
        }) ?? config.cleaner.preferences,
      // 故意与 preferences.options 不一致，验证导入以 options 为唯一权威源
      customInterjections: ['Ah', 'Hmm'],
      customSymbols: ['...', '~'],
    };

    const parsed = parsePersonalConfigJson(serializePersonalConfig(config));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = applyPersonalConfig(parsed.config);
    expect(result.preservedApiKeyCount).toBe(2);
    expect(fakeWindow.events).toContain(CONFIG_IMPORTED_EVENT);
    expect(fakeWindow.localStorage.getItem(CLEANER_PREFS_STORAGE_KEY)).toBeTruthy();

    const restored = JSON.parse(
      fakeWindow.localStorage.getItem(CLEANER_PREFS_STORAGE_KEY) ?? '{}',
    ) as {
      basePreset?: string;
      lyricMarker?: string;
      lyricAnPosition?: string;
      options?: { interjections?: string[] };
    };
    expect(restored.basePreset).toBe('keepLyrics');
    expect(restored.lyricMarker).toBe('♫');
    expect(restored.lyricAnPosition).toBe('an8');

    // 独立列表键必须回写为 preferences.options 的值，不能与权威源漂移
    expect(JSON.parse(fakeWindow.localStorage.getItem(CLEANER_INTERJECTIONS_STORAGE_KEY) ?? '[]')).toEqual(
      restored.options?.interjections,
    );
    expect(fakeWindow.localStorage.getItem(CLEANER_SYMBOLS_STORAGE_KEY)).toBeTruthy();
  });

  it('normalizes lyricAnPosition and keeps older backups backward compatible', () => {
    const base = {
      basePreset: 'standard',
      options: createCleanOptions('standard'),
      lyricReorderEnabled: true,
      lyricMarker: '♪',
    } as const;

    expect(normalizeCleanerPreferences({ ...base, lyricAnPosition: 'an9' })?.lyricAnPosition).toBe(
      'an9',
    );
    expect(normalizeCleanerPreferences(base)?.lyricAnPosition).toBe('none');
    expect(
      normalizeCleanerPreferences({ ...base, lyricAnPosition: 'an99' })?.lyricAnPosition,
    ).toBe('none');
    expect(
      normalizeCleanerPreferences({ ...base, lyricAnPosition: 8 })?.lyricAnPosition,
    ).toBe('none');

    seedProfiles(profileStoreWithKeys());
    const config = collectPersonalConfig();
    config.cleaner.preferences =
      normalizeCleanerPreferences({ ...base, lyricAnPosition: 'an2' }) ??
      config.cleaner.preferences;

    const legacy = JSON.parse(serializePersonalConfig(config)) as {
      cleaner: { preferences: Record<string, unknown> };
    };
    delete legacy.cleaner.preferences.lyricAnPosition;

    const parsed = parsePersonalConfigJson(JSON.stringify(legacy));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    applyPersonalConfig(parsed.config);
    const restored = JSON.parse(
      fakeWindow.localStorage.getItem(CLEANER_PREFS_STORAGE_KEY) ?? '{}',
    ) as { lyricAnPosition?: string };
    expect(restored.lyricAnPosition).toBe('none');
  });

  it('round-trips batch replace rules and preserves local rules for older backups', () => {
    const exportRules = [
      { id: 'r1', enabled: true, find: 'teh', replace: 'the', mode: 'plain' as const, note: 'typo' },
      { id: 'r2', enabled: false, find: '(', replace: 'x', mode: 'regex' as const, note: '' },
    ];
    fakeWindow.localStorage.setItem(
      REPLACE_RULES_STORAGE_KEY,
      JSON.stringify({ version: 1, rules: exportRules }),
    );

    const config = collectPersonalConfig();
    expect(config.cleaner.replaceRules?.map((item) => item.id)).toEqual(['r1', 'r2']);
    // 仅有旧版平铺规则时，导出会自动补出默认分组
    expect(config.cleaner.replaceRuleGroups?.[0].rules.map((item) => item.id)).toEqual([
      'r1',
      'r2',
    ]);

    // 旧版备份既没有 groups 也没有 replaceRules 字段：本机规则必须原样保留
    const legacy = JSON.parse(serializePersonalConfig(config)) as {
      cleaner: { replaceRules?: unknown; replaceRuleGroups?: unknown } & Record<string, unknown>;
    };
    delete legacy.cleaner.replaceRules;
    delete legacy.cleaner.replaceRuleGroups;
    fakeWindow.localStorage.setItem(
      REPLACE_RULES_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        rules: [
          { id: 'local', enabled: true, find: 'keep', replace: 'ok', mode: 'plain', note: '' },
        ],
      }),
    );

    const legacyParsed = parsePersonalConfigJson(JSON.stringify(legacy));
    expect(legacyParsed.ok).toBe(true);
    if (!legacyParsed.ok) return;
    applyPersonalConfig(legacyParsed.config);

    const afterLegacy = JSON.parse(
      fakeWindow.localStorage.getItem(REPLACE_RULES_STORAGE_KEY) ?? '{}',
    ) as { rules: Array<{ id: string }> };
    expect(afterLegacy.rules.map((item) => item.id)).toEqual(['local']);
    expect(fakeWindow.localStorage.getItem(REPLACE_RULE_GROUPS_STORAGE_KEY)).toBeNull();

    // 旧版备份只含平铺 replaceRules：导入时自动迁入默认分组
    legacy.cleaner.replaceRules = exportRules;
    const migratedParsed = parsePersonalConfigJson(JSON.stringify(legacy));
    expect(migratedParsed.ok).toBe(true);
    if (!migratedParsed.ok) return;
    applyPersonalConfig(migratedParsed.config);

    const migratedGroups = JSON.parse(
      fakeWindow.localStorage.getItem(REPLACE_RULE_GROUPS_STORAGE_KEY) ?? '{}',
    ) as { groups: Array<{ id: string; rules: Array<{ id: string }> }> };
    expect(migratedGroups.groups).toHaveLength(1);
    expect(migratedGroups.groups[0].id).toBe('replace-default-group');
    expect(migratedGroups.groups[0].rules.map((item) => item.id)).toEqual(['r1', 'r2']);

    // 新版备份：未知 mode 归一为 plain，空查找规则被丢弃
    legacy.cleaner.replaceRules = [
      { id: 'bad', enabled: true, find: 'x', replace: 'y', mode: 'weird' },
      { id: 'empty', enabled: true, find: '', replace: 'y', mode: 'plain' },
    ];
    const modernParsed = parsePersonalConfigJson(JSON.stringify(legacy));
    expect(modernParsed.ok).toBe(true);
    if (!modernParsed.ok) return;
    applyPersonalConfig(modernParsed.config);

    const afterModern = JSON.parse(
      fakeWindow.localStorage.getItem(REPLACE_RULES_STORAGE_KEY) ?? '{}',
    ) as { version: number; rules: Array<{ id: string; mode: string }> };
    expect(afterModern.version).toBe(1);
    expect(afterModern.rules).toEqual([{ id: 'bad', enabled: true, find: 'x', replace: 'y', mode: 'plain', note: '' }]);
  });

  it('round-trips grouped replace rules and preserves local groups for older backups', () => {
    const groups = [
      {
        id: 'g1',
        name: 'OCR 修正',
        enabled: true,
        rules: [
          {
            id: 'r1',
            enabled: true,
            find: 'l',
            replace: 'I',
            mode: 'plain' as const,
            note: '',
            wholeWord: true,
          },
        ],
      },
      { id: 'g2', name: '停用组', enabled: false, rules: [] },
    ];
    fakeWindow.localStorage.setItem(
      REPLACE_RULE_GROUPS_STORAGE_KEY,
      JSON.stringify({ version: 1, groups }),
    );

    const config = collectPersonalConfig();
    expect(config.cleaner.replaceRuleGroups?.map((item) => item.id)).toEqual(['g1', 'g2']);
    expect(config.cleaner.replaceRuleGroups?.[0].rules[0].wholeWord).toBe(true);

    // 新版备份：分组完整写回，并同步旧版平铺镜像
    const parsed = parsePersonalConfigJson(serializePersonalConfig(config));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    applyPersonalConfig(parsed.config);

    const restored = JSON.parse(
      fakeWindow.localStorage.getItem(REPLACE_RULE_GROUPS_STORAGE_KEY) ?? '{}',
    ) as { groups: Array<{ id: string; enabled: boolean; rules: Array<{ id: string }> }> };
    expect(restored.groups.map((item) => item.id)).toEqual(['g1', 'g2']);
    expect(restored.groups[1].enabled).toBe(false);
    const mirror = JSON.parse(
      fakeWindow.localStorage.getItem(REPLACE_RULES_STORAGE_KEY) ?? '{}',
    ) as { rules: Array<{ id: string }> };
    expect(mirror.rules.map((item) => item.id)).toEqual(['r1']);

    // 旧版备份既无 groups 也无 rules：本机分组必须原样保留
    const legacy = JSON.parse(serializePersonalConfig(config)) as {
      cleaner: { replaceRules?: unknown; replaceRuleGroups?: unknown } & Record<string, unknown>;
    };
    delete legacy.cleaner.replaceRules;
    delete legacy.cleaner.replaceRuleGroups;
    fakeWindow.localStorage.setItem(
      REPLACE_RULE_GROUPS_STORAGE_KEY,
      JSON.stringify({ version: 1, groups: [{ id: 'local', name: '本机', rules: [] }] }),
    );
    const legacyParsed = parsePersonalConfigJson(JSON.stringify(legacy));
    expect(legacyParsed.ok).toBe(true);
    if (!legacyParsed.ok) return;
    applyPersonalConfig(legacyParsed.config);

    const afterLegacy = JSON.parse(
      fakeWindow.localStorage.getItem(REPLACE_RULE_GROUPS_STORAGE_KEY) ?? '{}',
    ) as { groups: Array<{ id: string }> };
    expect(afterLegacy.groups.map((item) => item.id)).toEqual(['local']);
  });

  it('round-trips custom casing names and preserves local names for older backups', () => {
    fakeWindow.localStorage.setItem(CASING_NAMES_STORAGE_KEY, 'Raccoon City, Bill');
    const config = collectPersonalConfig();
    expect(config.cleaner.casingNames).toBe('Raccoon City, Bill');

    // 旧版备份没有 casingNames 字段：本机词表必须原样保留
    const legacy = JSON.parse(serializePersonalConfig(config)) as {
      cleaner: { casingNames?: unknown } & Record<string, unknown>;
    };
    delete legacy.cleaner.casingNames;
    fakeWindow.localStorage.setItem(CASING_NAMES_STORAGE_KEY, 'Local Only');
    const legacyParsed = parsePersonalConfigJson(JSON.stringify(legacy));
    expect(legacyParsed.ok).toBe(true);
    if (!legacyParsed.ok) return;
    applyPersonalConfig(legacyParsed.config);
    expect(fakeWindow.localStorage.getItem(CASING_NAMES_STORAGE_KEY)).toBe('Local Only');

    // 新版备份：完整写回导入词表
    const modernParsed = parsePersonalConfigJson(serializePersonalConfig(config));
    expect(modernParsed.ok).toBe(true);
    if (!modernParsed.ok) return;
    applyPersonalConfig(modernParsed.config);
    expect(fakeWindow.localStorage.getItem(CASING_NAMES_STORAGE_KEY)).toBe(
      'Raccoon City, Bill',
    );

    // 类型错误必须在导入阶段被拒绝
    const invalid = JSON.parse(serializePersonalConfig(config)) as {
      cleaner: { casingNames: unknown } & Record<string, unknown>;
    };
    invalid.cleaner.casingNames = 123;
    const invalidParsed = parsePersonalConfigJson(JSON.stringify(invalid));
    expect(invalidParsed.ok).toBe(false);
  });

  it('readStoredCleanerLlmConfig is read-only and returns null when unset', () => {
    seedProfiles(profileStoreWithKeys());
    const before = fakeWindow.localStorage.snapshot();

    expect(readStoredCleanerLlmConfig()).toBeNull();
    // 绝不能偷偷克隆翻译页配置并写入清理页键。
    expect(fakeWindow.localStorage.snapshot()).toEqual(before);
    expect(fakeWindow.localStorage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY)).toBeNull();
  });

  it('preserves the local cleaner API key when the imported config has an empty key', () => {
    const localCleaner = saveCleanerLlmConfig({
      ...createDefaultLlmConfig('deepseek'),
      apiKey: 'sk-cleaner-local',
    });
    const config = collectPersonalConfig();
    expect(config.cleaner.llmConfig).toBeDefined();
    config.cleaner.llmConfig = { ...config.cleaner.llmConfig!, apiKey: '' };

    const parsed = parsePersonalConfigJson(serializePersonalConfig(config));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    applyPersonalConfig(parsed.config);
    expect(readStoredCleanerLlmConfig()?.apiKey).toBe(localCleaner.apiKey);
  });

  it('rolls back every key when localStorage.setItem throws mid-import', () => {
    seedProfiles(profileStoreWithKeys());
    fakeWindow.localStorage.setItem(CLEANER_PREFS_STORAGE_KEY, JSON.stringify({ marker: 'old' }));
    fakeWindow.localStorage.setItem(LLM_CONFIG_STORAGE_KEY, JSON.stringify({ model: 'old' }));
    fakeWindow.localStorage.setItem(CLEANER_LLM_CONFIG_STORAGE_KEY, JSON.stringify({ model: 'old-cleaner' }));
    fakeWindow.localStorage.setItem(PROMPT_TEMPLATES_STORAGE_KEY, JSON.stringify({ old: true }));
    fakeWindow.localStorage.setItem(GLOSSARIES_STORAGE_KEY, JSON.stringify({ old: true }));

    const config = validConfig();
    config.cleaner.preferences.basePreset = 'pureDialogue';

    // collectPersonalConfig 会触发清理页配置的一次性迁移落盘，故以收集完成后的状态作为回滚基线。
    const before = fakeWindow.localStorage.snapshot();

    const originalSetItem = fakeWindow.localStorage.setItem.bind(fakeWindow.localStorage);
    fakeWindow.localStorage.setItem = (key: string, value: string) => {
      if (key === GLOSSARIES_STORAGE_KEY) {
        throw new Error('QuotaExceededError');
      }
      originalSetItem(key, value);
    };

    expect(() => applyPersonalConfig(config)).toThrow(/已自动回滚/);
    expect(fakeWindow.localStorage.snapshot()).toEqual(before);
    expect(fakeWindow.events).not.toContain(CONFIG_IMPORTED_EVENT);
  });
});

describe('translator resume store', () => {
  it('reports persistence failure instead of silently swallowing it', async () => {
    const job: TranslatorFileJob = {
      id: 'stage3-job-1',
      name: 'Episode11.srt',
      encoding: 'UTF-8',
      cues: [],
      createdAt: 1,
      updatedAt: 1,
    };

    // Node 测试环境无 IndexedDB：必须返回 false，供两阶段中继保留槽位文件。
    await expect(saveTranslatorJob(job)).resolves.toBe(false);
  });
});

describe('translator job persist scheduler', () => {
  function job(marker: string, id = 'job-1'): TranslatorFileJob {
    return {
      id,
      name: 'Episode.srt',
      encoding: 'UTF-8',
      cues: [
        {
          cueId: 'cue-1',
          index: 1,
          timecode: '00:00:01,000 --> 00:00:02,000',
          originalText: 'Hello',
          translatedText: marker,
          status: 'done',
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    };
  }

  function manualClock() {
    let current = 0;
    let seq = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    return {
      now: () => current,
      setTimer: (fn: () => void, ms: number) => {
        const id = ++seq;
        timers.set(id, { at: current + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle: ReturnType<typeof setTimeout>) => {
        timers.delete(handle as unknown as number);
      },
      advance: (ms: number) => {
        current += ms;
        while (true) {
          let nextId: number | null = null;
          let nextAt = Number.POSITIVE_INFINITY;
          for (const [id, timer] of timers) {
            if (timer.at <= current && timer.at < nextAt) {
              nextAt = timer.at;
              nextId = id;
            }
          }
          if (nextId === null) break;
          const entry = timers.get(nextId);
          timers.delete(nextId);
          entry?.fn();
        }
      },
      pendingTimerCount: () => timers.size,
    };
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  it('serializes saves per jobId and force clears trailing timer so old snapshots never win', async () => {
    const clock = manualClock();
    const saves: Array<{ marker: string; resolve: (value: boolean) => void }> = [];
    const scheduler = createTranslatorJobPersistScheduler({
      save: (next) =>
        new Promise<boolean>((resolve) => {
          saves.push({ marker: next.cues[0].translatedText, resolve });
        }),
      throttleMs: 1500,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const p1 = scheduler.persist(job('v1'));
    await flushMicrotasks();
    expect(saves.map((item) => item.marker)).toEqual(['v1']);

    // 窗口内只挂 trailing，不立即写，也不并发第二个 save。
    const p2 = scheduler.persist(job('v2'));
    expect(saves.map((item) => item.marker)).toEqual(['v1']);

    // force 清除 v2 的 trailing timer，把 v3 排到串行链队尾。
    const p3 = scheduler.persist(job('v3'), true);
    await flushMicrotasks();
    expect(saves.map((item) => item.marker)).toEqual(['v1']);
    expect(clock.pendingTimerCount()).toBe(0);

    saves[0].resolve(true);
    await p1;
    await flushMicrotasks();
    expect(saves.map((item) => item.marker)).toEqual(['v1', 'v3']);

    saves[1].resolve(true);
    await Promise.all([p2, p3]);
    clock.advance(5000);
    expect(saves.map((item) => item.marker)).toEqual(['v1', 'v3']);
  });

  it('keeps the latest snapshot through the trailing timer without losing the final batch', async () => {
    const clock = manualClock();
    const saved: string[] = [];
    const scheduler = createTranslatorJobPersistScheduler({
      save: async (next) => {
        saved.push(next.cues[0].translatedText);
        return true;
      },
      throttleMs: 1500,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    await scheduler.persist(job('v1'));
    const p2 = scheduler.persist(job('v2'));
    const p3 = scheduler.persist(job('v3'));
    expect(saved).toEqual(['v1']);

    clock.advance(1499);
    await flushMicrotasks();
    expect(saved).toEqual(['v1']);

    clock.advance(1);
    await Promise.all([p2, p3]);
    expect(saved).toEqual(['v1', 'v3']);
    await scheduler.flush();
  });
});
