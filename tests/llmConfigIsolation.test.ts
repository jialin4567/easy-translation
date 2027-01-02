import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectPersonalConfig,
  parsePersonalConfigJson,
  serializePersonalConfig,
} from '@/lib/configExportImport';
import {
  applyCleanerConnectionToTranslatorActive,
  applyLlmConnectionOnly,
  applyTranslatorProfileConnectionToCleaner,
  CLEANER_LLM_CONFIG_STORAGE_KEY,
  createDefaultLlmConfig,
  LLM_CONFIG_STORAGE_KEY,
  LLM_PROFILES_STORAGE_KEY,
  LlmConfig,
  LlmProfileStore,
  loadCleanerLlmConfig,
  loadLlmProfileStore,
  saveCleanerLlmConfig,
  saveLlmProfileStore,
} from '@/lib/llm/configStore';

class MemoryStorage {
  private store = new Map<string, string>();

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
}

function makeFakeWindow() {
  return {
    localStorage: new MemoryStorage(),
    events: [] as string[],
    dispatchEvent: () => true,
  };
}

type FakeWindow = ReturnType<typeof makeFakeWindow>;

function translatorStore(): LlmProfileStore {
  const base = createDefaultLlmConfig('deepseek');
  return {
    activeProfileId: 'profile-main',
    profiles: [
      {
        id: 'profile-main',
        name: '翻译主方案',
        config: {
          ...base,
          providerId: 'deepseek',
          apiUrl: 'https://api.deepseek.com/v1/chat/completions',
          apiKey: 'sk-translator-main',
          model: 'deepseek-chat',
          temperature: 1.1,
          maxTokens: 4096,
          sendSystemPrompt: false,
        },
      },
      {
        id: 'profile-backup',
        name: '翻译备用方案',
        config: {
          ...base,
          providerId: 'openrouter',
          apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey: 'sk-translator-backup',
          model: 'google/gemini-2.5-flash',
          temperature: 0.4,
          maxTokens: 2048,
          sendSystemPrompt: true,
        },
      },
    ],
  };
}

function cleanerConfig(): LlmConfig {
  return {
    providerId: 'custom',
    apiUrl: 'https://relay.example.com/v1/chat/completions',
    apiKey: 'sk-cleaner-relay',
    model: 'cleaner-review-model',
    temperature: 0.2,
    maxTokens: 1024,
    sendSystemPrompt: true,
  };
}

describe('LLM config isolation between cleaner review and translator', () => {
  let fakeWindow: FakeWindow;

  beforeEach(() => {
    fakeWindow = makeFakeWindow();
    vi.stubGlobal('window', fakeWindow);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clones the translator active config once on first upgrade, then decouples', () => {
    const store = translatorStore();
    saveLlmProfileStore(store);

    expect(fakeWindow.localStorage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY)).toBeNull();
    const cloned = loadCleanerLlmConfig();

    expect(cloned).toEqual(store.profiles[0].config);
    expect(fakeWindow.localStorage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY)).toBeTruthy();

    // 翻译页之后的变化不再影响清理页已落盘的独立配置
    const changedStore: LlmProfileStore = {
      ...store,
      profiles: store.profiles.map((profile) =>
        profile.id === 'profile-main'
          ? { ...profile, config: { ...profile.config, apiKey: 'sk-new', model: 'deepseek-reasoner' } }
          : profile,
      ),
    };
    saveLlmProfileStore(changedStore);
    expect(loadCleanerLlmConfig()).toEqual(cloned);
  });

  it('cleaner edits never touch translator profiles or legacy config keys', () => {
    const store = translatorStore();
    saveLlmProfileStore(store);
    const profilesRaw = fakeWindow.localStorage.getItem(LLM_PROFILES_STORAGE_KEY);
    const legacyRaw = fakeWindow.localStorage.getItem(LLM_CONFIG_STORAGE_KEY);

    saveCleanerLlmConfig({
      ...cleanerConfig(),
      providerId: 'siliconflow',
      model: 'cleaner-only-model',
      apiKey: 'sk-cleaner-only',
    });

    expect(fakeWindow.localStorage.getItem(LLM_PROFILES_STORAGE_KEY)).toBe(profilesRaw);
    expect(fakeWindow.localStorage.getItem(LLM_CONFIG_STORAGE_KEY)).toBe(legacyRaw);
    expect(loadLlmProfileStore()).toEqual(store);
    expect(loadCleanerLlmConfig().model).toBe('cleaner-only-model');
  });

  it('translator edits never touch cleaner config', () => {
    const store = translatorStore();
    saveLlmProfileStore(store);
    const cleaner = saveCleanerLlmConfig(cleanerConfig());

    const changedStore: LlmProfileStore = {
      ...store,
      activeProfileId: 'profile-backup',
      profiles: [
        store.profiles[0],
        {
          ...store.profiles[1],
          config: { ...store.profiles[1].config, model: 'gemini-2.5-pro', apiKey: 'sk-changed' },
        },
      ],
    };
    saveLlmProfileStore(changedStore);

    expect(loadCleanerLlmConfig()).toEqual(cleaner);
    expect(loadLlmProfileStore().profiles[1].config.model).toBe('gemini-2.5-pro');
  });

  it('applyLlmConnectionOnly copies only connection fields', () => {
    const target = cleanerConfig();
    const source = {
      ...createDefaultLlmConfig('openrouter'),
      providerId: 'openrouter' as const,
      apiUrl: 'https://relay.other.com/v1/chat/completions',
      apiKey: 'sk-source',
      model: 'should-not-copy',
      temperature: 1.9,
      maxTokens: 65536,
      sendSystemPrompt: false,
    };

    expect(applyLlmConnectionOnly(target, source)).toEqual({
      ...target,
      providerId: 'openrouter',
      apiUrl: source.apiUrl,
      apiKey: 'sk-source',
    });
    expect(applyLlmConnectionOnly(target, source).model).toBe(target.model);
    expect(applyLlmConnectionOnly(target, source).temperature).toBe(target.temperature);
    expect(applyLlmConnectionOnly(target, source).maxTokens).toBe(target.maxTokens);
    expect(applyLlmConnectionOnly(target, source).sendSystemPrompt).toBe(target.sendSystemPrompt);
  });

  it('applies cleaner connection to the active translator profile without changing models', () => {
    const store = translatorStore();
    saveLlmProfileStore(store);
    const cleaner = saveCleanerLlmConfig(cleanerConfig());

    const next = applyCleanerConnectionToTranslatorActive(cleaner);

    expect(next.profiles[0].config).toEqual({
      ...store.profiles[0].config,
      providerId: cleaner.providerId,
      apiUrl: cleaner.apiUrl,
      apiKey: cleaner.apiKey,
    });
    expect(next.profiles[0].config.model).toBe('deepseek-chat');
    expect(next.profiles[0].config.temperature).toBe(1.1);
    expect(next.profiles[0].config.maxTokens).toBe(4096);
    expect(next.profiles[0].config.sendSystemPrompt).toBe(false);
    // 非激活方案完全不变
    expect(next.profiles[1]).toEqual(store.profiles[1]);
    // 清理页配置不受影响
    expect(loadCleanerLlmConfig()).toEqual(cleaner);
    expect(loadLlmProfileStore()).toEqual(next);
  });

  it('applies a selected translator profile connection to cleaner without changing its model', () => {
    const store = translatorStore();
    saveLlmProfileStore(store);
    saveCleanerLlmConfig(cleanerConfig());

    const updated = applyTranslatorProfileConnectionToCleaner('profile-backup');

    expect(updated).toEqual({
      ...cleanerConfig(),
      providerId: 'openrouter',
      apiUrl: store.profiles[1].config.apiUrl,
      apiKey: 'sk-translator-backup',
    });
    expect(updated.model).toBe('cleaner-review-model');
    expect(updated.temperature).toBe(0.2);
    expect(updated.maxTokens).toBe(1024);
    expect(updated.sendSystemPrompt).toBe(true);
    // 翻译页毫发无损
    expect(loadLlmProfileStore()).toEqual(store);
  });

  it('preserves optional streamKeepAlive through sanitize, connection-only apply and export/import', () => {
    const store = translatorStore();
    const withStream: LlmProfileStore = {
      ...store,
      profiles: [
        {
          ...store.profiles[0],
          config: { ...store.profiles[0].config, streamKeepAlive: true },
        },
        store.profiles[1],
      ],
    };
    saveLlmProfileStore(withStream);
    const loaded = loadLlmProfileStore();
    expect(loaded.profiles[0].config.streamKeepAlive).toBe(true);
    // 关闭时不写入字段，保持旧配置对象形状兼容。
    expect(loaded.profiles[1].config).not.toHaveProperty('streamKeepAlive');

    // 非法类型按 fallback 处理，不落盘。
    fakeWindow.localStorage.setItem(
      LLM_PROFILES_STORAGE_KEY,
      JSON.stringify({
        activeProfileId: 'p1',
        profiles: [
          {
            id: 'p1',
            name: '非法类型',
            config: {
              ...createDefaultLlmConfig('deepseek'),
              streamKeepAlive: 'yes',
            },
          },
        ],
      }),
    );
    expect(loadLlmProfileStore().profiles[0].config).not.toHaveProperty('streamKeepAlive');

    // applyLlmConnectionOnly 保留目标配置自身的 streamKeepAlive。
    const target: LlmConfig = { ...cleanerConfig(), streamKeepAlive: true };
    const source = { ...createDefaultLlmConfig('openrouter'), streamKeepAlive: false };
    const applied = applyLlmConnectionOnly(target, source);
    expect(applied.streamKeepAlive).toBe(true);
    const targetOff = cleanerConfig();
    expect(applyLlmConnectionOnly(targetOff, source)).not.toHaveProperty('streamKeepAlive');

    // 导出 / 导入往返保留开关，拒绝非布尔值。
    saveLlmProfileStore(withStream);
    const exported = collectPersonalConfig({ includeApiKeys: true });
    expect(exported.translator.llmProfiles.profiles[0].config.streamKeepAlive).toBe(true);
    const parsed = parsePersonalConfigJson(serializePersonalConfig(exported));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.config.translator.llmProfiles.profiles[0].config.streamKeepAlive).toBe(true);
    }

    const badBackup = JSON.parse(serializePersonalConfig(exported)) as {
      translator: { llmProfiles: { profiles: Array<{ config: Record<string, unknown> }> } };
    };
    badBackup.translator.llmProfiles.profiles[0].config.streamKeepAlive = 'true';
    const badParsed = parsePersonalConfigJson(JSON.stringify(badBackup));
    expect(badParsed.ok).toBe(false);
    if (!badParsed.ok) expect(badParsed.error).toContain('streamKeepAlive');
  });

  it('drops legacy connectionMode from stored config on load and apply', () => {
    fakeWindow.localStorage.setItem(
      LLM_CONFIG_STORAGE_KEY,
      JSON.stringify({
        ...createDefaultLlmConfig('deepseek'),
        apiKey: 'sk-legacy',
        connectionMode: 'direct',
      }),
    );

    const migrated = loadLlmProfileStore();
    expect(migrated.profiles[0].config).not.toHaveProperty('connectionMode');
    expect(migrated.profiles[0].config.apiKey).toBe('sk-legacy');

    fakeWindow.localStorage.setItem(
      LLM_PROFILES_STORAGE_KEY,
      JSON.stringify({
        activeProfileId: 'p1',
        profiles: [
          {
            id: 'p1',
            name: '旧方案',
            config: {
              ...createDefaultLlmConfig('deepseek'),
              apiKey: 'sk-profile',
              connectionMode: 'proxy',
            },
          },
        ],
      }),
    );
    const profiles = loadLlmProfileStore();
    expect(profiles.profiles[0].config).not.toHaveProperty('connectionMode');

    const target = { ...cleanerConfig(), connectionMode: 'proxy' as const };
    const updated = applyLlmConnectionOnly(target, profiles.profiles[0].config);
    expect(updated).not.toHaveProperty('connectionMode');
    expect(updated.providerId).toBe(profiles.profiles[0].config.providerId);
  });

  it('exports configs without connectionMode and imports legacy backups ignoring it', () => {
    const store = translatorStore();
    // 故意写入带旧 connectionMode 的原始数据，验证导出清洗后不再输出该字段。
    fakeWindow.localStorage.setItem(
      LLM_PROFILES_STORAGE_KEY,
      JSON.stringify({
        activeProfileId: 'profile-main',
        profiles: store.profiles.map((profile) => ({
          ...profile,
          config: { ...profile.config, connectionMode: 'direct' },
        })),
      }),
    );

    const exported = collectPersonalConfig();
    expect(JSON.stringify(exported)).not.toContain('connectionMode');

    // 不含 connectionMode 的新备份可正常解析。
    const currentParsed = parsePersonalConfigJson(serializePersonalConfig(exported));
    expect(currentParsed.ok).toBe(true);

    // 旧备份附带合法或非法 connectionMode 均被忽略且不报错。
    const legacyBackup = JSON.parse(serializePersonalConfig(exported)) as {
      translator: {
        llmProfiles: {
          profiles: Array<{ config: Record<string, unknown> }>;
        };
      };
      cleaner: Record<string, unknown>;
    };
    legacyBackup.translator.llmProfiles.profiles[0].config.connectionMode = 'direct';
    legacyBackup.cleaner.llmConfig = {
      ...legacyBackup.translator.llmProfiles.profiles[0].config,
      apiKey: 'sk-cleaner-legacy',
      connectionMode: 'not-a-valid-mode',
    };

    const legacyParsed = parsePersonalConfigJson(JSON.stringify(legacyBackup));
    expect(legacyParsed.ok).toBe(true);
    if (legacyParsed.ok) {
      expect(legacyParsed.config.translator.llmProfiles.profiles[0].config).not.toHaveProperty(
        'connectionMode',
      );
      expect(legacyParsed.config.cleaner.llmConfig).not.toHaveProperty('connectionMode');
    }
  });
});
