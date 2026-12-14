import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
          connectionMode: 'proxy',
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
          connectionMode: 'direct',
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
    connectionMode: 'direct',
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
      connectionMode: 'proxy' as const,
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
      connectionMode: 'proxy',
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
      connectionMode: cleaner.connectionMode,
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
      connectionMode: 'direct',
    });
    expect(updated.model).toBe('cleaner-review-model');
    expect(updated.temperature).toBe(0.2);
    expect(updated.maxTokens).toBe(1024);
    expect(updated.sendSystemPrompt).toBe(true);
    // 翻译页毫发无损
    expect(loadLlmProfileStore()).toEqual(store);
  });
});
