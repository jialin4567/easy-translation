import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_REVIEW_PROMPT_STORAGE_KEY,
  bootstrapDesktopVaultAndPresets,
  getDesktopVaultBridgeRevisionState,
  isDesktopVaultHydrationEvent,
  refreshAppPresetsFromBackend,
  resetDesktopVaultBridgeForTests,
  resyncLocalConfigToDesktopVault,
  setDesktopVaultBridgeIpcClient,
  setDesktopVaultBridgeRuntimeDetector,
  setDesktopVaultSyncErrorHandler,
  startDesktopVaultConfigSync,
  syncAppPresetsToBackend,
  syncCleanerConfigToVault,
  syncTranslationStoreToVault,
  type DesktopVaultBridgeIpcClient,
} from '@/lib/llm/desktopVaultBridge';
import {
  applyPersonalConfig,
  collectPersonalConfig,
  parsePersonalConfigJson,
  serializePersonalConfig,
} from '@/lib/configExportImport';
import {
  CLEANER_LLM_CONFIG_STORAGE_KEY,
  createDefaultLlmConfig,
  LLM_CONFIG_STORAGE_KEY,
  LLM_PROFILES_STORAGE_KEY,
  LlmConfig,
  LlmProfileStore,
  loadLlmProfileStore,
  saveCleanerLlmConfig,
  saveLlmProfileStore,
} from '@/lib/llm/configStore';
import { createHydrationPersistGuard } from '@/lib/llm/hydrationPersistGuard';
import {
  ASS_SETTINGS_STORAGE_KEY,
  createDefaultAssConfig,
  loadAssSettingsSnapshot,
  saveAssSettingsSnapshot,
} from '@/modules/ass-converter/presets';
import {
  BUILTIN_PROMPT_TEMPLATES,
  GLOSSARIES_STORAGE_KEY,
  loadGlossaryStore,
  loadPromptTemplateStore,
  PROMPT_TEMPLATES_STORAGE_KEY,
  saveGlossaryStore,
  savePromptTemplateStore,
} from '@/modules/translator/promptPresets';
import type {
  AppPresetsSnapshot,
  AppPresetsSyncPayload,
  DesktopVaultLlmConfig,
  DesktopVaultSnapshot,
} from '@/lib/tauri';

const CONFIG_IMPORTED_EVENT = 'subtitle_pipeline:config-imported';

class MemoryStorage {
  private store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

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

function installWindow() {
  const storage = new MemoryStorage();
  const events: Event[] = [];
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fakeWindow = {
    localStorage: storage,
    dispatchEvent: (event: Event) => {
      events.push(event);
      const registered = listeners.get(event.type);
      if (registered) {
        for (const listener of [...registered]) listener(event);
      }
      return true;
    },
    addEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
    ) => {
      if (!listener) return;
      const fn =
        typeof listener === 'function'
          ? listener
          : (event: Event) => listener.handleEvent(event);
      const registered = listeners.get(type) ?? new Set<(event: Event) => void>();
      registered.add(fn);
      listeners.set(type, registered);
    },
    removeEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
    ) => {
      if (!listener) return;
      const registered = listeners.get(type);
      if (!registered) return;
      if (typeof listener === 'function') registered.delete(listener);
    },
  };
  vi.stubGlobal('window', fakeWindow);
  return { storage, events, listeners };
}

function makeConfig(
  overrides: Partial<DesktopVaultLlmConfig> = {},
): DesktopVaultLlmConfig {
  return {
    providerId: 'deepseek',
    apiUrl: 'https://api.deepseek.com/v1/chat/completions',
    apiKey: 'sk-default',
    model: 'deepseek-chat',
    temperature: 0.3,
    maxTokens: 0,
    sendSystemPrompt: true,
    ...overrides,
  };
}

function makeSnapshot(
  revision: number,
  overrides: Partial<DesktopVaultSnapshot> = {},
): DesktopVaultSnapshot {
  return {
    health: 'ready',
    migrated: true,
    revision,
    activeTranslationProfileId: 'p1',
    translationProfiles: [
      { id: 'p1', name: '主力方案', config: makeConfig() },
    ],
    cleanerConfig: makeConfig({
      providerId: 'openai',
      apiUrl: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'sk-cleaner',
      model: 'gpt-4o-mini',
    }),
    ...overrides,
  };
}

function makeIpcClient(): {
  loadDesktop: ReturnType<typeof vi.fn<DesktopVaultBridgeIpcClient['loadDesktop']>>;
  migrate: ReturnType<typeof vi.fn<DesktopVaultBridgeIpcClient['migrate']>>;
  saveTranslationStore: ReturnType<
    typeof vi.fn<DesktopVaultBridgeIpcClient['saveTranslationStore']>
  >;
  saveCleanerConfig: ReturnType<
    typeof vi.fn<DesktopVaultBridgeIpcClient['saveCleanerConfig']>
  >;
  clearApiKey: ReturnType<typeof vi.fn<DesktopVaultBridgeIpcClient['clearApiKey']>>;
  syncAppPresets: ReturnType<typeof vi.fn<DesktopVaultBridgeIpcClient['syncAppPresets']>>;
} {
  return {
    loadDesktop: vi.fn<DesktopVaultBridgeIpcClient['loadDesktop']>(async () =>
      makeSnapshot(0),
    ),
    migrate: vi.fn<DesktopVaultBridgeIpcClient['migrate']>(async () => makeSnapshot(1)),
    saveTranslationStore: vi.fn<DesktopVaultBridgeIpcClient['saveTranslationStore']>(
      async () => makeSnapshot(1),
    ),
    saveCleanerConfig: vi.fn<DesktopVaultBridgeIpcClient['saveCleanerConfig']>(async () =>
      makeSnapshot(1),
    ),
    clearApiKey: vi.fn<DesktopVaultBridgeIpcClient['clearApiKey']>(async () =>
      makeSnapshot(1),
    ),
    syncAppPresets: vi.fn<DesktopVaultBridgeIpcClient['syncAppPresets']>(async () => ({
      revision: 1,
    })),
  };
}

function makeAppPresetsSnapshot(
  revision: number,
  overrides: Partial<AppPresetsSnapshot> = {},
): AppPresetsSnapshot {
  return {
    revision,
    customPromptTemplates: [],
    glossaries: [],
    cleanerCustomPrompt: null,
    customStylePresets: [],
    ...overrides,
  };
}

function makeAssPreset(id: string, name: string, marginV = 40) {
  return {
    id,
    name,
    style: { ...createDefaultAssConfig('default').style, marginV },
  };
}

function persistAssPresets(
  customPresets: ReturnType<typeof makeAssPreset>[],
  options: { activePreset?: string; defaultPresetId?: string } = {},
): void {
  const activePreset = options.activePreset ?? customPresets[0]?.id ?? 'default';
  const activePresetEntry = customPresets.find((preset) => preset.id === activePreset);
  saveAssSettingsSnapshot({
    activePreset,
    style: activePresetEntry?.style ?? createDefaultAssConfig('default').style,
    lyric: createDefaultAssConfig('default').lyric,
    customPresets,
    ...(options.defaultPresetId !== undefined
      ? { defaultPresetId: options.defaultPresetId }
      : {}),
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function seedLocalProfiles(store: LlmProfileStore): void {
  const storage = window.localStorage;
  storage.setItem(LLM_PROFILES_STORAGE_KEY, JSON.stringify(store));
  const active =
    store.profiles.find((profile) => profile.id === store.activeProfileId) ??
    store.profiles[0];
  storage.setItem(LLM_CONFIG_STORAGE_KEY, JSON.stringify(active.config));
}

function seedLocalCleaner(config: LlmConfig): void {
  window.localStorage.setItem(CLEANER_LLM_CONFIG_STORAGE_KEY, JSON.stringify(config));
}

beforeEach(() => {
  resetDesktopVaultBridgeForTests();
  setDesktopVaultSyncErrorHandler(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetDesktopVaultBridgeForTests();
});

describe('desktopVaultBridge', () => {
  it('is a clean no-op in browser mode while preserving localStorage behavior', async () => {
    const { storage, events } = installWindow();
    const client = makeIpcClient();
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => false);

    const initialStore: LlmProfileStore = {
      activeProfileId: 'default-profile',
      profiles: [
        {
          id: 'default-profile',
          name: '默认配置',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-browser-local' },
        },
      ],
    };
    saveLlmProfileStore(initialStore);
    const cleaner = saveCleanerLlmConfig({
      ...createDefaultLlmConfig(),
      apiKey: 'sk-browser-cleaner',
    });

    await bootstrapDesktopVaultAndPresets();
    await syncTranslationStoreToVault(initialStore);
    await syncCleanerConfigToVault(cleaner);
    await syncAppPresetsToBackend();

    expect(client.loadDesktop).not.toHaveBeenCalled();
    expect(client.migrate).not.toHaveBeenCalled();
    expect(client.saveTranslationStore).not.toHaveBeenCalled();
    expect(client.saveCleanerConfig).not.toHaveBeenCalled();
    expect(client.syncAppPresets).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);

    // 浏览器模式保留既有 localStorage 行为。
    const savedProfiles = JSON.parse(
      storage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    expect(savedProfiles.profiles[0].config.apiKey).toBe('sk-browser-local');
    expect(
      JSON.parse(storage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}').apiKey,
    ).toBe('sk-browser-cleaner');
  });

  it('migrates localStorage profiles and cleaner config when desktop vault is unmigrated', async () => {
    const { storage } = installWindow();
    const localStore: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '本地主力',
          config: {
            ...createDefaultLlmConfig(),
            providerId: 'deepseek',
            model: 'deepseek-chat',
            apiKey: 'sk-translate-secret',
          },
        },
      ],
    };
    const localCleaner: LlmConfig = {
      ...createDefaultLlmConfig('openai'),
      model: 'gpt-4o-mini',
      apiKey: 'sk-cleaner-secret',
    };
    seedLocalProfiles(localStore);
    seedLocalCleaner(localCleaner);

    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValue(
      makeSnapshot(0, {
        health: 'unmigrated',
        migrated: false,
        activeTranslationProfileId: '',
        translationProfiles: [],
        cleanerConfig: makeConfig({ apiKey: '' }),
      }),
    );
    client.migrate.mockImplementation(async (payload) =>
      makeSnapshot(1, {
        health: 'ready',
        migrated: true,
        activeTranslationProfileId: payload.activeTranslationProfileId,
        translationProfiles: payload.translationProfiles,
        cleanerConfig: payload.cleanerConfig,
      }),
    );
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();

    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.migrate).toHaveBeenCalledTimes(1);
    const payload = client.migrate.mock.calls[0][0];
    expect(payload.activeTranslationProfileId).toBe('p1');
    expect(payload.translationProfiles).toHaveLength(1);
    expect(payload.translationProfiles[0].config.apiKey).toBe('sk-translate-secret');
    expect(payload.cleanerConfig.apiKey).toBe('sk-cleaner-secret');

    const revisionState = getDesktopVaultBridgeRevisionState();
    expect(revisionState.vaultReady).toBe(true);
    expect(revisionState.vaultCorrupt).toBe(false);
    expect(revisionState.vaultRevision).toBe(1);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    expect(client.syncAppPresets.mock.calls[0][1]).toBe(0);
    expect(storage.getItem(LLM_PROFILES_STORAGE_KEY)).toBeTruthy();
  });

  it('hydrates local cache from Rust authoritative snapshot when already migrated', async () => {
    const { storage, events } = installWindow();
    seedLocalProfiles({
      activeProfileId: 'stale-profile',
      profiles: [
        {
          id: 'stale-profile',
          name: '陈旧缓存',
          config: {
            ...createDefaultLlmConfig(),
            model: 'stale-model',
            apiKey: 'sk-stale',
          },
        },
      ],
    });
    seedLocalCleaner({
      ...createDefaultLlmConfig('openai'),
      model: 'stale-cleaner',
      apiKey: 'sk-stale-cleaner',
    });

    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValue(
      makeSnapshot(7, {
        activeTranslationProfileId: 'rust-profile',
        translationProfiles: [
          {
            id: 'rust-profile',
            name: 'Rust 权威方案',
            config: makeConfig({
              model: 'rust-model',
              apiKey: 'sk-rust-secret',
            }),
          },
        ],
        cleanerConfig: makeConfig({
          providerId: 'openai',
          apiUrl: 'https://api.openai.com/v1/chat/completions',
          model: 'gpt-4o-mini',
          apiKey: 'sk-rust-cleaner',
        }),
      }),
    );
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();

    expect(client.migrate).not.toHaveBeenCalled();
    expect(client.saveTranslationStore).not.toHaveBeenCalled();
    expect(client.saveCleanerConfig).not.toHaveBeenCalled();

    const hydratedProfiles = JSON.parse(
      storage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    expect(hydratedProfiles.activeProfileId).toBe('rust-profile');
    expect(hydratedProfiles.profiles).toHaveLength(1);
    expect(hydratedProfiles.profiles[0].id).toBe('rust-profile');
    expect(hydratedProfiles.profiles[0].config.model).toBe('rust-model');
    expect(hydratedProfiles.profiles[0].config.apiKey).toBe('sk-rust-secret');
    expect(
      JSON.parse(storage.getItem(LLM_CONFIG_STORAGE_KEY) ?? '{}').model,
    ).toBe('rust-model');
    expect(
      JSON.parse(storage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}').apiKey,
    ).toBe('sk-rust-cleaner');

    expect(getDesktopVaultBridgeRevisionState().vaultRevision).toBe(7);
    const configEvent = events.find((event) => event.type === CONFIG_IMPORTED_EVENT);
    expect(configEvent).toBeDefined();
    expect(isDesktopVaultHydrationEvent(configEvent)).toBe(true);
  });

  it('round-trips optional streamKeepAlive between localStorage and desktop vault', async () => {
    const { storage } = installWindow();
    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValue(
      makeSnapshot(3, {
        translationProfiles: [
          {
            id: 'p1',
            name: '主力方案',
            config: makeConfig({ streamKeepAlive: true }),
          },
          {
            id: 'p2',
            name: '普通方案',
            config: makeConfig({ streamKeepAlive: false }),
          },
        ],
        cleanerConfig: makeConfig({
          providerId: 'openai',
          apiUrl: 'https://api.openai.com/v1/chat/completions',
          model: 'gpt-4o-mini',
          streamKeepAlive: true,
        }),
      }),
    );
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();

    const hydratedProfiles = JSON.parse(
      storage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    expect(hydratedProfiles.profiles[0].config.streamKeepAlive).toBe(true);
    expect(hydratedProfiles.profiles[1].config).not.toHaveProperty('streamKeepAlive');
    expect(
      JSON.parse(storage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}').streamKeepAlive,
    ).toBe(true);

    // 写回桌面 Vault 时显式携带 streamKeepAlive。
    client.saveTranslationStore.mockClear();
    client.saveCleanerConfig.mockClear();
    await syncTranslationStoreToVault({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '主力方案',
          config: { ...createDefaultLlmConfig('deepseek'), streamKeepAlive: true },
        },
      ],
    });
    await syncCleanerConfigToVault({
      ...createDefaultLlmConfig('openai'),
      model: 'gpt-4o-mini',
      streamKeepAlive: true,
    });
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore.mock.calls[0][1][0].config.streamKeepAlive).toBe(true);
    expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
    expect(
      (client.saveCleanerConfig.mock.calls[0][0] as DesktopVaultLlmConfig).streamKeepAlive,
    ).toBe(true);
  });

  it('logs sanitized warning and never migrates or overwrites when vault is corrupt', async () => {
    const { storage } = installWindow();
    const secret = 'sk-secret-must-not-leak-123456';
    seedLocalProfiles({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '本地方案',
          config: { ...createDefaultLlmConfig(), apiKey: secret },
        },
      ],
    });
    seedLocalCleaner({ ...createDefaultLlmConfig(), apiKey: secret });
    const before = storage.snapshot();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValue(
      makeSnapshot(0, {
        health: 'corrupt',
        migrated: false,
        activeTranslationProfileId: '',
        translationProfiles: [],
        cleanerConfig: makeConfig({ apiKey: '' }),
      }),
    );
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();

    expect(client.migrate).not.toHaveBeenCalled();
    expect(client.saveTranslationStore).not.toHaveBeenCalled();
    expect(client.saveCleanerConfig).not.toHaveBeenCalled();
    expect(storage.snapshot()).toEqual(before);
    expect(warnSpy).toHaveBeenCalled();
    const warned = warnSpy.mock.calls.flat().map(String).join(' ');
    expect(warned).toContain('损坏');
    expect(warned).not.toContain(secret);
    expect(getDesktopVaultBridgeRevisionState().vaultCorrupt).toBe(true);

    // 后续写入也不得覆盖损坏的 Rust Vault。
    await syncTranslationStoreToVault({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '本地方案',
          config: { ...createDefaultLlmConfig(), apiKey: secret },
        },
      ],
    });
    await syncCleanerConfigToVault({ ...createDefaultLlmConfig(), apiKey: secret });
    expect(client.saveTranslationStore).not.toHaveBeenCalled();
    expect(client.saveCleanerConfig).not.toHaveBeenCalled();
  });

  it('serializes rapid saves with monotonic expected_revision and preserves explicit empty apiKey', async () => {
    installWindow();
    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValue(makeSnapshot(5));
    client.syncAppPresets.mockResolvedValue({ revision: 0 });
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();
    client.saveTranslationStore.mockClear();
    client.saveCleanerConfig.mockClear();

    const first = createDeferred<DesktopVaultSnapshot>();
    const second = createDeferred<DesktopVaultSnapshot>();
    const cleaner = createDeferred<DesktopVaultSnapshot>();
    client.saveTranslationStore
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    client.saveCleanerConfig.mockImplementationOnce(() => cleaner.promise);

    const storeA: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '方案 A',
          config: { ...createDefaultLlmConfig('deepseek'), apiKey: '' },
        },
      ],
    };
    const storeB: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '方案 B',
          config: { ...createDefaultLlmConfig('deepseek'), apiKey: 'sk-new-key' },
        },
      ],
    };
    const cleanerConfig: LlmConfig = {
      ...createDefaultLlmConfig('openai'),
      model: 'gpt-4o-mini',
      apiKey: '',
    };

    const p1 = syncTranslationStoreToVault(storeA);
    const p2 = syncTranslationStoreToVault(storeB);
    const p3 = syncCleanerConfigToVault(cleanerConfig);
    await flushAsync();

    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveCleanerConfig).not.toHaveBeenCalled();
    const call1 = client.saveTranslationStore.mock.calls[0];
    expect(call1[0]).toBe('p1');
    expect(call1[2]).toBe(5);
    const firstProfileConfig = call1[1][0].config as DesktopVaultLlmConfig;
    expect(Object.prototype.hasOwnProperty.call(firstProfileConfig, 'apiKey')).toBe(true);
    expect(firstProfileConfig.apiKey).toBe('');

    first.resolve(makeSnapshot(6));
    await flushAsync();
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(2);
    expect(client.saveTranslationStore.mock.calls[1][2]).toBe(6);
    expect(client.saveCleanerConfig).not.toHaveBeenCalled();

    second.resolve(makeSnapshot(7));
    await flushAsync();
    expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
    const cleanerCall = client.saveCleanerConfig.mock.calls[0];
    expect(cleanerCall[1]).toBe(7);
    const cleanerPayload = cleanerCall[0] as DesktopVaultLlmConfig;
    expect(Object.prototype.hasOwnProperty.call(cleanerPayload, 'apiKey')).toBe(true);
    expect(cleanerPayload.apiKey).toBe('');

    cleaner.resolve(makeSnapshot(8));
    await Promise.all([p1, p2, p3]);
    expect(getDesktopVaultBridgeRevisionState().vaultRevision).toBe(8);
  });

  it('forwards custom prompt templates, glossaries, cleaner prompt and multi custom ASS presets', async () => {
    const { storage } = installWindow();
    const customTemplate = {
      id: 'my-custom-prompt',
      name: '我的风格',
      category: '自定义',
      description: 'custom',
      content: '请用简洁中文翻译。',
      isBuiltIn: false,
    };
    const modifiedBuiltin = {
      ...BUILTIN_PROMPT_TEMPLATES[1],
      content: `${BUILTIN_PROMPT_TEMPLATES[1].content}\n额外要求`,
    };
    storage.setItem(
      PROMPT_TEMPLATES_STORAGE_KEY,
      JSON.stringify({
        activePromptId: customTemplate.id,
        templates: [
          BUILTIN_PROMPT_TEMPLATES[0],
          modifiedBuiltin,
          customTemplate,
        ],
      }),
    );
    storage.setItem(
      GLOSSARIES_STORAGE_KEY,
      JSON.stringify({
        enabled: true,
        activeGlossaryId: 'g1',
        glossaries: [{ id: 'g1', name: '人名表', content: 'Alice=爱丽丝' }],
      }),
    );
    storage.setItem(AI_REVIEW_PROMPT_STORAGE_KEY, '请检查标点并返回 JSON');
    const customStyle = {
      ...createDefaultAssConfig('default').style,
      marginV: 42,
    };
    storage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'custom',
        style: customStyle,
        lyric: createDefaultAssConfig('default').lyric,
      }),
    );

    const client = makeIpcClient();
    client.syncAppPresets.mockResolvedValue({ revision: 4 });
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await syncAppPresetsToBackend();

    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    const [payload, expectedRevision] = client.syncAppPresets.mock.calls[0];
    expect(expectedRevision).toBe(0);
    expect(payload.customPromptTemplates).toEqual([
      {
        id: modifiedBuiltin.id,
        name: modifiedBuiltin.name,
        description: modifiedBuiltin.description,
        content: modifiedBuiltin.content,
      },
      {
        id: customTemplate.id,
        name: customTemplate.name,
        description: customTemplate.description,
        content: customTemplate.content,
      },
    ]);
    expect(payload.glossaries).toEqual([
      { id: 'g1', name: '人名表', content: 'Alice=爱丽丝' },
    ]);
    expect(payload.cleanerCustomPrompt).toBe('请检查标点并返回 JSON');
    expect(payload.customAssStyle).toBeNull();
    expect(payload.customStylePresets).toEqual([
      { id: 'custom', name: '自定义', style: customStyle },
    ]);
    expect(payload.defaultStylePresetId).toBeNull();
    expect(getDesktopVaultBridgeRevisionState().presetsRevision).toBe(4);
  });

  it('resyncs current localStorage config to desktop after external config import', async () => {
    installWindow();
    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValue(makeSnapshot(2));
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);
    await bootstrapDesktopVaultAndPresets();

    const importedStore: LlmProfileStore = {
      activeProfileId: 'imported',
      profiles: [
        {
          id: 'imported',
          name: '导入方案',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-imported' },
        },
      ],
    };
    seedLocalProfiles(importedStore);
    seedLocalCleaner({ ...createDefaultLlmConfig('openai'), apiKey: 'sk-imported-cleaner' });
    client.saveTranslationStore.mockClear();
    client.saveCleanerConfig.mockClear();
    client.syncAppPresets.mockClear();

    await resyncLocalConfigToDesktopVault();

    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
  });

  it('keeps authoritative Profile B during delayed bootstrap hydration without stale hydration write-back', async () => {
    const { storage } = installWindow();
    const staleStore: LlmProfileStore = {
      activeProfileId: 'profile-a',
      profiles: [
        {
          id: 'profile-a',
          name: 'Profile A',
          config: {
            ...createDefaultLlmConfig(),
            model: 'stale-model',
            apiKey: 'sk-profile-a',
          },
        },
      ],
    };
    seedLocalProfiles(staleStore);

    const delayed = createDeferred<DesktopVaultSnapshot>();
    const client = makeIpcClient();
    client.loadDesktop.mockImplementationOnce(() => delayed.promise);
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    // 模拟真实桌面端配置导入同步监听 + 已挂载 TranslatorWorkspace 的水合保护消费者流程。
    const stopConfigSync = startDesktopVaultConfigSync();
    const profileGuard = createHydrationPersistGuard<LlmProfileStore>();
    let consumerProfiles = loadLlmProfileStore();
    profileGuard.markHydrated(consumerProfiles);
    const persistIfRealEdit = () => {
      if (profileGuard.shouldPersist(consumerProfiles)) {
        saveLlmProfileStore(consumerProfiles);
      }
    };
    const reloadHydratedProfiles = () => {
      consumerProfiles = loadLlmProfileStore();
      profileGuard.markHydrated(consumerProfiles);
      persistIfRealEdit();
    };
    persistIfRealEdit();
    window.addEventListener(CONFIG_IMPORTED_EVENT, reloadHydratedProfiles);

    const bootstrap = bootstrapDesktopVaultAndPresets();
    await flushAsync();
    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore).not.toHaveBeenCalled();

    delayed.resolve(
      makeSnapshot(7, {
        activeTranslationProfileId: 'profile-b',
        translationProfiles: [
          {
            id: 'profile-b',
            name: 'Profile B',
            config: makeConfig({
              model: 'authoritative-model',
              apiKey: 'sk-profile-b',
            }),
          },
        ],
      }),
    );
    await bootstrap;
    await flushAsync();
    window.removeEventListener(CONFIG_IMPORTED_EVENT, reloadHydratedProfiles);
    stopConfigSync();

    const cached = JSON.parse(
      storage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    expect(cached.activeProfileId).toBe('profile-b');
    expect(cached.profiles[0].name).toBe('Profile B');
    expect(cached.profiles[0].config.apiKey).toBe('sk-profile-b');
    expect(consumerProfiles.activeProfileId).toBe('profile-b');
    expect(consumerProfiles.profiles[0].name).toBe('Profile B');
    expect(client.saveTranslationStore).not.toHaveBeenCalled();
    const state = getDesktopVaultBridgeRevisionState();
    expect(state.vaultRevision).toBe(7);
    expect(state.queueEpoch).toBe(0);
  });

  it('syncs imported Profile C and presets once on config import without redundant write-back loop', async () => {
    const { storage } = installWindow();
    const client = makeIpcClient();
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);
    await bootstrapDesktopVaultAndPresets();
    client.loadDesktop.mockClear();
    client.saveTranslationStore.mockClear();
    client.saveCleanerConfig.mockClear();
    client.syncAppPresets.mockClear();

    // 先构造一份真实配置备份（Profile C + 自定义提示词/术语表/审阅提示词）。
    const importedStore: LlmProfileStore = {
      activeProfileId: 'profile-c',
      profiles: [
        {
          id: 'profile-c',
          name: 'Profile C',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-profile-c' },
        },
      ],
    };
    seedLocalProfiles(importedStore);
    seedLocalCleaner({
      ...createDefaultLlmConfig('openai'),
      model: 'gpt-4o-mini',
      apiKey: 'sk-cleaner-c',
    });
    storage.setItem(
      PROMPT_TEMPLATES_STORAGE_KEY,
      JSON.stringify({
        activePromptId: 'custom-c',
        templates: [
          {
            id: 'custom-c',
            name: 'C 模板',
            category: '自定义',
            description: 'imported',
            content: '请按 C 风格翻译。',
            isBuiltIn: false,
          },
        ],
      }),
    );
    storage.setItem(
      GLOSSARIES_STORAGE_KEY,
      JSON.stringify({
        enabled: true,
        activeGlossaryId: 'glossary-c',
        glossaries: [{ id: 'glossary-c', name: 'C 术语表', content: 'C=丙' }],
      }),
    );
    storage.setItem(AI_REVIEW_PROMPT_STORAGE_KEY, '请检查标点并返回 JSON（C）');
    const backup = collectPersonalConfig({ includeApiKeys: true });
    const parsed = parsePersonalConfigJson(serializePersonalConfig(backup));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // 模拟导入前本机仍是旧配置，随后 ConfigBackupModal 调用 applyPersonalConfig 写入并派发事件。
    seedLocalProfiles({
      activeProfileId: 'profile-a',
      profiles: [
        {
          id: 'profile-a',
          name: 'Profile A',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-profile-a' },
        },
      ],
    });

    const stopConfigSync = startDesktopVaultConfigSync();
    const profileGuard = createHydrationPersistGuard<LlmProfileStore>();
    const promptGuard = createHydrationPersistGuard<ReturnType<typeof loadPromptTemplateStore>>();
    const glossaryGuard = createHydrationPersistGuard<ReturnType<typeof loadGlossaryStore>>();
    let stateProfiles = loadLlmProfileStore();
    let statePrompts = loadPromptTemplateStore();
    let stateGlossaries = loadGlossaryStore();
    profileGuard.markHydrated(stateProfiles);
    promptGuard.markHydrated(statePrompts);
    glossaryGuard.markHydrated(stateGlossaries);
    const persistIfRealEdit = () => {
      if (profileGuard.shouldPersist(stateProfiles)) saveLlmProfileStore(stateProfiles);
      if (promptGuard.shouldPersist(statePrompts)) savePromptTemplateStore(statePrompts);
      if (glossaryGuard.shouldPersist(stateGlossaries)) saveGlossaryStore(stateGlossaries);
    };
    const reloadHydratedState = () => {
      stateProfiles = loadLlmProfileStore();
      statePrompts = loadPromptTemplateStore();
      stateGlossaries = loadGlossaryStore();
      profileGuard.markHydrated(stateProfiles);
      promptGuard.markHydrated(statePrompts);
      glossaryGuard.markHydrated(stateGlossaries);
      persistIfRealEdit();
    };
    persistIfRealEdit();
    window.addEventListener(CONFIG_IMPORTED_EVENT, reloadHydratedState);

    applyPersonalConfig(parsed.config);
    await flushAsync();
    await flushAsync();
    window.removeEventListener(CONFIG_IMPORTED_EVENT, reloadHydratedState);
    stopConfigSync();

    expect(stateProfiles.activeProfileId).toBe('profile-c');
    expect(stateProfiles.profiles[0].name).toBe('Profile C');
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore.mock.calls[0][0]).toBe('profile-c');
    expect(client.saveTranslationStore.mock.calls[0][1][0].name).toBe('Profile C');
    expect(client.saveTranslationStore.mock.calls[0][1][0].config.apiKey).toBe('sk-profile-c');
    expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    const [presetPayload] = client.syncAppPresets.mock.calls[0];
    expect(
      presetPayload.customPromptTemplates.some((template) => template.id === 'custom-c'),
    ).toBe(true);
    expect(presetPayload.glossaries.some((glossary) => glossary.id === 'glossary-c')).toBe(true);
    expect(presetPayload.cleanerCustomPrompt).toBe('请检查标点并返回 JSON（C）');

    // 再等待一轮 microtask/事件传播，确认水合事件没有造成重复写回（循环）。
    await flushAsync();
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
  });

  it('invalidates queued stale snapshots after a revision conflict so cleared apiKey is not resurrected', async () => {
    installWindow();
    const oldKey = 'sk-old-before-conflict';
    const rev5 = makeSnapshot(5, {
      translationProfiles: [
        { id: 'p1', name: 'Scheme', config: makeConfig({ apiKey: oldKey }) },
      ],
      cleanerConfig: makeConfig({ apiKey: '' }),
    });
    const rev6 = makeSnapshot(6, {
      translationProfiles: [
        { id: 'p1', name: 'Scheme', config: makeConfig({ apiKey: '' }) },
      ],
      cleanerConfig: makeConfig({ apiKey: '' }),
    });
    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValueOnce(rev5).mockResolvedValueOnce(rev6);
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);
    await bootstrapDesktopVaultAndPresets();
    client.saveTranslationStore.mockClear();

    const conflict = Object.assign(new Error('revision conflict'), {
      code: 'revisionConflict',
      currentRevision: 6,
    });
    client.saveTranslationStore.mockRejectedValueOnce(conflict);

    const edit1: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        { id: 'p1', name: 'Scheme edit 1', config: { ...createDefaultLlmConfig(), apiKey: oldKey } },
      ],
    };
    const edit2: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        { id: 'p1', name: 'Scheme edit 2', config: { ...createDefaultLlmConfig(), apiKey: oldKey } },
      ],
    };
    const first = syncTranslationStoreToVault(edit1);
    const second = syncTranslationStoreToVault(edit2);
    await Promise.all([first, second]);
    await flushAsync();

    expect(client.loadDesktop).toHaveBeenCalledTimes(2);
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore.mock.calls[0][2]).toBe(5);
    expect(rev6.translationProfiles[0].config.apiKey).toBe('');
    const cached = JSON.parse(
      window.localStorage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    expect(cached.profiles[0].config.apiKey).toBe('');
    const state = getDesktopVaultBridgeRevisionState();
    expect(state.vaultRevision).toBe(6);
    expect(state.baselineValid).toBe(true);
    expect(state.queueEpoch).toBe(2);
  });

  it('never submits stale expectedRevision after revision conflict reconciliation failure', async () => {
    installWindow();
    const oldKey = 'sk-old-before-conflict';
    const rev5 = makeSnapshot(5, {
      translationProfiles: [
        { id: 'p1', name: 'Scheme', config: makeConfig({ apiKey: oldKey }) },
      ],
    });
    const client = makeIpcClient();
    client.loadDesktop
      .mockResolvedValueOnce(rev5)
      .mockRejectedValue(new Error('reconcile load failed'));
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);
    await bootstrapDesktopVaultAndPresets();
    client.saveTranslationStore.mockClear();
    const conflict = Object.assign(new Error('revision conflict'), {
      code: 'revisionConflict',
      currentRevision: 6,
    });
    client.saveTranslationStore.mockRejectedValueOnce(conflict);

    const edit1: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        { id: 'p1', name: 'Edit 1', config: { ...createDefaultLlmConfig(), apiKey: oldKey } },
      ],
    };
    const edit2: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        { id: 'p1', name: 'Edit 2', config: { ...createDefaultLlmConfig(), apiKey: oldKey } },
      ],
    };
    const first = syncTranslationStoreToVault(edit1);
    const second = syncTranslationStoreToVault(edit2);
    await Promise.all([first, second]);
    await flushAsync();

    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(
      client.saveTranslationStore.mock.calls.filter((call) => call[2] === 5),
    ).toHaveLength(1);
    const state = getDesktopVaultBridgeRevisionState();
    expect(state.vaultRevision).toBeNull();
    expect(state.baselineValid).toBe(false);
    expect(state.vaultReady).toBe(false);
    expect(state.queueEpoch).toBeGreaterThanOrEqual(2);

    // 失效基线后新入队任务也必须重新协调成功后才允许提交，绝不沿用旧 expectedRevision。
    const third = syncTranslationStoreToVault(edit2);
    await third;
    await flushAsync();
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(
      client.saveTranslationStore.mock.calls.some((call) => call[2] === 5),
    ).toBe(true);
  });

  it('redacts arbitrary IPC rejection text and unknown codes before console.warn and syncErrorHandler', async () => {
    installWindow();
    const handler = vi.fn();
    setDesktopVaultSyncErrorHandler(handler);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValue(makeSnapshot(2));
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);
    await bootstrapDesktopVaultAndPresets();

    client.saveTranslationStore.mockRejectedValue({
      code: 'vendor-token-42',
      message: 'remote failure leaked vendor-token-42 and sk-abcdef123456',
    });
    await syncTranslationStoreToVault({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Scheme',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-abcdef123456' },
        },
      ],
    });
    await flushAsync();

    expect(handler).toHaveBeenCalled();
    const handlerText = JSON.stringify(handler.mock.calls);
    expect(handlerText).not.toContain('vendor-token-42');
    expect(handlerText).not.toContain('sk-abcdef123456');
    expect(handlerText).toContain('unknown');
    const warnText = warnSpy.mock.calls.flat().map(String).join(' ');
    expect(warnText).not.toContain('vendor-token-42');
    expect(warnText).not.toContain('sk-abcdef123456');
    expect(warnText).toContain('unknown');
  });

  it('keeps imported Profile C authoritative when loadDesktop resolves late during bootstrap hydration', async () => {
    const { storage } = installWindow();

    // 先构造一份真实的外部导入配置（Profile C + Cleaner C），再恢复本机旧缓存 A。
    const profileC: LlmProfileStore = {
      activeProfileId: 'profile-c',
      profiles: [
        {
          id: 'profile-c',
          name: 'Profile C',
          config: {
            ...createDefaultLlmConfig('deepseek'),
            model: 'profile-c-model',
            apiKey: 'sk-profile-c',
          },
        },
      ],
    };
    const cleanerC = {
      ...createDefaultLlmConfig('openai'),
      model: 'cleaner-c-model',
      apiKey: 'sk-cleaner-c',
    };
    seedLocalProfiles(profileC);
    seedLocalCleaner(cleanerC);
    const backupC = collectPersonalConfig({ includeApiKeys: true });
    const parsedC = parsePersonalConfigJson(serializePersonalConfig(backupC));
    expect(parsedC.ok).toBe(true);
    if (!parsedC.ok) return;

    seedLocalProfiles({
      activeProfileId: 'profile-a',
      profiles: [
        {
          id: 'profile-a',
          name: 'Profile A',
          config: { ...createDefaultLlmConfig(), model: 'stale-a-model', apiKey: 'sk-profile-a' },
        },
      ],
    });
    seedLocalCleaner({
      ...createDefaultLlmConfig('openai'),
      model: 'stale-cleaner-a',
      apiKey: 'sk-cleaner-a',
    });

    const delayed = createDeferred<DesktopVaultSnapshot>();
    const client = makeIpcClient();
    client.loadDesktop.mockImplementationOnce(() => delayed.promise);
    let vaultState: DesktopVaultSnapshot = makeSnapshot(7, {
      activeTranslationProfileId: 'profile-b',
      translationProfiles: [
        {
          id: 'profile-b',
          name: 'Profile B',
          config: makeConfig({ model: 'profile-b-model', apiKey: 'sk-profile-b' }),
        },
      ],
      cleanerConfig: makeConfig({
        providerId: 'openai',
        apiUrl: 'https://api.openai.com/v1/chat/completions',
        model: 'cleaner-b-model',
        apiKey: 'sk-cleaner-b',
      }),
    });
    const cloneVault = (snapshot: DesktopVaultSnapshot): DesktopVaultSnapshot => ({
      ...snapshot,
      translationProfiles: snapshot.translationProfiles.map((profile) => ({
        ...profile,
        config: { ...profile.config },
      })),
      cleanerConfig: { ...snapshot.cleanerConfig },
    });
    client.saveTranslationStore.mockImplementation(
      async (activeId, profiles, expectedRevision) => {
        if (expectedRevision !== vaultState.revision) {
          throw Object.assign(new Error('revision conflict'), {
            code: 'revisionConflict',
            currentRevision: vaultState.revision,
          });
        }
        vaultState = {
          ...vaultState,
          revision: vaultState.revision + 1,
          activeTranslationProfileId: activeId,
          translationProfiles: profiles.map((profile) => ({
            ...profile,
            config: { ...profile.config },
          })),
        };
        return cloneVault(vaultState);
      },
    );
    client.saveCleanerConfig.mockImplementation(async (config, expectedRevision) => {
      if (expectedRevision !== vaultState.revision) {
        throw Object.assign(new Error('revision conflict'), {
          code: 'revisionConflict',
          currentRevision: vaultState.revision,
        });
      }
      vaultState = {
        ...vaultState,
        revision: vaultState.revision + 1,
        cleanerConfig: { ...config },
      };
      return cloneVault(vaultState);
    });
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    const stopConfigSync = startDesktopVaultConfigSync();
    const profileGuard = createHydrationPersistGuard<LlmProfileStore>();
    let workspaceProfiles = loadLlmProfileStore();
    profileGuard.markHydrated(workspaceProfiles);
    const onConfigImported = () => {
      const loaded = loadLlmProfileStore();
      profileGuard.markHydrated(loaded);
      workspaceProfiles = loaded;
      if (profileGuard.shouldPersist(workspaceProfiles)) {
        saveLlmProfileStore(workspaceProfiles);
      }
    };
    window.addEventListener(CONFIG_IMPORTED_EVENT, onConfigImported);

    const bootstrap = bootstrapDesktopVaultAndPresets();
    await flushAsync();
    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore).not.toHaveBeenCalled();

    // 真实 ConfigBackupModal 导入发生在 loadDesktop 仍在途期间。
    applyPersonalConfig(parsedC.config);
    await flushAsync();
    expect(workspaceProfiles.activeProfileId).toBe('profile-c');
    expect(client.saveTranslationStore).not.toHaveBeenCalled();

    delayed.resolve(cloneVault(vaultState));
    await bootstrap;
    await flushAsync();
    await flushAsync();
    window.removeEventListener(CONFIG_IMPORTED_EVENT, onConfigImported);
    stopConfigSync();

    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore.mock.calls[0][0]).toBe('profile-c');
    expect(client.saveTranslationStore.mock.calls[0][1][0].name).toBe('Profile C');
    expect(client.saveTranslationStore.mock.calls[0][1][0].config.apiKey).toBe('sk-profile-c');
    expect(client.saveTranslationStore.mock.calls[0][2]).toBe(7);
    expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
    expect(client.saveCleanerConfig.mock.calls[0][0].apiKey).toBe('sk-cleaner-c');
    expect(client.saveCleanerConfig.mock.calls[0][1]).toBe(8);

    // 共享权威 Vault@9 同时保留翻译 C 与清理 C。
    expect(vaultState.revision).toBe(9);
    expect(vaultState.activeTranslationProfileId).toBe('profile-c');
    expect(vaultState.translationProfiles[0].name).toBe('Profile C');
    expect(vaultState.translationProfiles[0].config.model).toBe('profile-c-model');
    expect(vaultState.translationProfiles[0].config.apiKey).toBe('sk-profile-c');
    expect(vaultState.cleanerConfig.model).toBe('cleaner-c-model');
    expect(vaultState.cleanerConfig.apiKey).toBe('sk-cleaner-c');

    const localProfiles = JSON.parse(
      storage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    const localCleaner = JSON.parse(
      storage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}',
    ) as DesktopVaultLlmConfig;
    expect(localProfiles.activeProfileId).toBe('profile-c');
    expect(localProfiles.profiles[0].name).toBe('Profile C');
    expect(localProfiles.profiles[0].config.apiKey).toBe('sk-profile-c');
    expect(localCleaner.apiKey).toBe('sk-cleaner-c');
    expect(workspaceProfiles.activeProfileId).toBe('profile-c');
    expect(workspaceProfiles.profiles[0].name).toBe('Profile C');
    expect(JSON.stringify(localProfiles)).not.toContain('profile-b');
    expect(JSON.stringify(localProfiles)).not.toContain('sk-profile-b');
    expect(JSON.stringify(localCleaner)).not.toContain('sk-cleaner-b');

    // 后续真实用户重命名直接基于 workspaceProfiles 派生，绝不硬编码构造新 C 对象。
    const renamedFromWorkspace: LlmProfileStore = {
      ...workspaceProfiles,
      profiles: workspaceProfiles.profiles.map((profile) =>
        profile.id === workspaceProfiles.activeProfileId
          ? { ...profile, name: 'Profile C renamed' }
          : profile,
      ),
    };
    saveLlmProfileStore(renamedFromWorkspace);
    await flushAsync();
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(2);
    const [activeId, profiles, expectedRevision] = client.saveTranslationStore.mock.calls[1];
    expect(activeId).toBe('profile-c');
    expect(profiles[0].name).toBe('Profile C renamed');
    expect(profiles[0].config.apiKey).toBe('sk-profile-c');
    expect(expectedRevision).toBe(9);
    expect(JSON.stringify(profiles)).not.toContain('sk-profile-b');
    expect(JSON.stringify(profiles)).not.toContain('Profile B');
    expect(vaultState.revision).toBe(10);
    expect(vaultState.activeTranslationProfileId).toBe('profile-c');
    expect(vaultState.translationProfiles[0].name).toBe('Profile C renamed');
    expect(vaultState.translationProfiles[0].config.apiKey).toBe('sk-profile-c');
    expect(vaultState.cleanerConfig.model).toBe('cleaner-c-model');
    expect(vaultState.cleanerConfig.apiKey).toBe('sk-cleaner-c');
  });

  describe.each(['translation', 'cleaner'] as const)(
    'revision conflict recovery for %s scope',
    (scope) => {
      it('discards a save enqueued while reconciliation is still in flight', async () => {
        installWindow();
        const oldKey = 'sk-old-before-conflict';
        const rev5 = makeSnapshot(5, {
          translationProfiles: [
            { id: 'p1', name: 'Scheme', config: makeConfig({ apiKey: oldKey }) },
          ],
          cleanerConfig: makeConfig({
            providerId: 'openai',
            apiUrl: 'https://api.openai.com/v1/chat/completions',
            model: 'gpt-4o-mini',
            apiKey: scope === 'cleaner' ? oldKey : '',
          }),
        });
        const rev6 = makeSnapshot(6, {
          translationProfiles: [
            { id: 'p1', name: 'Scheme', config: makeConfig({ apiKey: '' }) },
          ],
          cleanerConfig: makeConfig({
            providerId: 'openai',
            apiUrl: 'https://api.openai.com/v1/chat/completions',
            model: 'gpt-4o-mini',
            apiKey: '',
          }),
        });
        const reconcileDeferred = createDeferred<DesktopVaultSnapshot>();
        const client = makeIpcClient();
        client.loadDesktop
          .mockResolvedValueOnce(rev5)
          .mockImplementationOnce(() => reconcileDeferred.promise);
        setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
        setDesktopVaultBridgeRuntimeDetector(() => true);
        await bootstrapDesktopVaultAndPresets();
        client.saveTranslationStore.mockClear();
        client.saveCleanerConfig.mockClear();
        const conflict = Object.assign(new Error('revision conflict'), {
          code: 'revisionConflict',
          currentRevision: 6,
        });

        let first: Promise<void>;
        let second: Promise<void>;
        if (scope === 'translation') {
          client.saveTranslationStore.mockRejectedValueOnce(conflict);
          first = syncTranslationStoreToVault({
            activeProfileId: 'p1',
            profiles: [
              {
                id: 'p1',
                name: 'Edit 1',
                config: { ...createDefaultLlmConfig(), apiKey: oldKey },
              },
            ],
          });
          await flushAsync();
          expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
          expect(client.loadDesktop).toHaveBeenCalledTimes(2);
          second = syncTranslationStoreToVault({
            activeProfileId: 'p1',
            profiles: [
              {
                id: 'p1',
                name: 'Edit 2',
                config: { ...createDefaultLlmConfig(), apiKey: oldKey },
              },
            ],
          });
        } else {
          client.saveCleanerConfig.mockRejectedValueOnce(conflict);
          first = syncCleanerConfigToVault({
            ...createDefaultLlmConfig('openai'),
            model: 'gpt-4o-mini',
            apiKey: oldKey,
          });
          await flushAsync();
          expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
          expect(client.loadDesktop).toHaveBeenCalledTimes(2);
          second = syncCleanerConfigToVault({
            ...createDefaultLlmConfig('openai'),
            model: 'gpt-4o-mini',
            apiKey: oldKey,
          });
        }

        reconcileDeferred.resolve(rev6);
        await Promise.all([first, second]);
        await flushAsync();

        expect(client.saveTranslationStore).toHaveBeenCalledTimes(scope === 'translation' ? 1 : 0);
        expect(client.saveCleanerConfig).toHaveBeenCalledTimes(scope === 'cleaner' ? 1 : 0);
        const cachedProfiles = JSON.parse(
          window.localStorage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
        ) as LlmProfileStore;
        const cachedCleaner = JSON.parse(
          window.localStorage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}',
        ) as DesktopVaultLlmConfig;
        expect(cachedCleaner.apiKey).toBe('');
        expect(cachedProfiles.profiles[0].config.apiKey).toBe('');
        const state = getDesktopVaultBridgeRevisionState();
        expect(state.vaultRevision).toBe(6);
        expect(state.baselineValid).toBe(true);
      });

      it('discards a save enqueued after failed reconciliation even after recovery succeeds', async () => {
        installWindow();
        const oldKey = 'sk-old-before-conflict';
        const rev5 = makeSnapshot(5, {
          translationProfiles: [
            { id: 'p1', name: 'Scheme', config: makeConfig({ apiKey: oldKey }) },
          ],
          cleanerConfig: makeConfig({
            providerId: 'openai',
            apiUrl: 'https://api.openai.com/v1/chat/completions',
            model: 'gpt-4o-mini',
            apiKey: scope === 'cleaner' ? oldKey : '',
          }),
        });
        const rev6 = makeSnapshot(6, {
          translationProfiles: [
            { id: 'p1', name: 'Scheme', config: makeConfig({ apiKey: '' }) },
          ],
          cleanerConfig: makeConfig({
            providerId: 'openai',
            apiUrl: 'https://api.openai.com/v1/chat/completions',
            model: 'gpt-4o-mini',
            apiKey: '',
          }),
        });
        const client = makeIpcClient();
        client.loadDesktop
          .mockResolvedValueOnce(rev5)
          .mockRejectedValueOnce(new Error('reconcile failed'))
          .mockResolvedValueOnce(rev6);
        setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
        setDesktopVaultBridgeRuntimeDetector(() => true);
        await bootstrapDesktopVaultAndPresets();
        client.saveTranslationStore.mockClear();
        client.saveCleanerConfig.mockClear();
        const conflict = Object.assign(new Error('revision conflict'), {
          code: 'revisionConflict',
          currentRevision: 6,
        });

        if (scope === 'translation') {
          client.saveTranslationStore.mockRejectedValueOnce(conflict);
          await syncTranslationStoreToVault({
            activeProfileId: 'p1',
            profiles: [
              {
                id: 'p1',
                name: 'Edit 1',
                config: { ...createDefaultLlmConfig(), apiKey: oldKey },
              },
            ],
          });
          await flushAsync();
          // 旧缓存仍保有旧 Key；此时基于旧缓存入队第 3 次写入。
          const cachedAfterFailure = JSON.parse(
            window.localStorage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
          ) as LlmProfileStore;
          expect(cachedAfterFailure.profiles[0].config.apiKey).toBe(oldKey);

          await syncTranslationStoreToVault({
            activeProfileId: 'p1',
            profiles: [
              {
                id: 'p1',
                name: 'Edit 3',
                config: { ...createDefaultLlmConfig(), apiKey: oldKey },
              },
            ],
          });
          await flushAsync();
          expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
          expect(client.saveCleanerConfig).not.toHaveBeenCalled();
        } else {
          client.saveCleanerConfig.mockRejectedValueOnce(conflict);
          await syncCleanerConfigToVault({
            ...createDefaultLlmConfig('openai'),
            model: 'gpt-4o-mini',
            apiKey: oldKey,
          });
          await flushAsync();
          const cachedAfterFailure = JSON.parse(
            window.localStorage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}',
          ) as DesktopVaultLlmConfig;
          expect(cachedAfterFailure.apiKey).toBe(oldKey);

          await syncCleanerConfigToVault({
            ...createDefaultLlmConfig('openai'),
            model: 'gpt-4o-mini',
            apiKey: oldKey,
          });
          await flushAsync();
          expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
          expect(client.saveTranslationStore).not.toHaveBeenCalled();
        }

        expect(client.loadDesktop).toHaveBeenCalledTimes(3);
        const cachedProfiles = JSON.parse(
          window.localStorage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
        ) as LlmProfileStore;
        const cachedCleaner = JSON.parse(
          window.localStorage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}',
        ) as DesktopVaultLlmConfig;
        expect(cachedCleaner.apiKey).toBe('');
        expect(cachedProfiles.profiles[0].config.apiKey).toBe('');
        const state = getDesktopVaultBridgeRevisionState();
        expect(state.vaultRevision).toBe(6);
        expect(state.baselineValid).toBe(true);
        expect(state.vaultReady).toBe(true);
      });
    },
  );

  it('triggers bootstrap once and commits translation save when called before explicit bootstrap with matching base', async () => {
    installWindow();
    const baseStore: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '初始方案',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-base' },
        },
      ],
    };
    seedLocalProfiles(baseStore);

    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValueOnce(
      makeSnapshot(5, {
        activeTranslationProfileId: 'p1',
        translationProfiles: [
          { id: 'p1', name: '初始方案', config: makeConfig({ apiKey: 'sk-base' }) },
        ],
      }),
    );
    client.saveTranslationStore.mockResolvedValueOnce(
      makeSnapshot(6, {
        activeTranslationProfileId: 'p1',
        translationProfiles: [
          { id: 'p1', name: '冷启动修改后', config: makeConfig({ apiKey: 'sk-edited' }) },
        ],
      }),
    );
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await syncTranslationStoreToVault({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '冷启动修改后',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-edited' },
        },
      ],
    });

    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore.mock.calls[0][0]).toBe('p1');
    expect(client.saveTranslationStore.mock.calls[0][1][0].name).toBe('冷启动修改后');
    expect(client.saveTranslationStore.mock.calls[0][1][0].config.apiKey).toBe('sk-edited');
    expect(client.saveTranslationStore.mock.calls[0][2]).toBe(5);
    const state = getDesktopVaultBridgeRevisionState();
    expect(state.vaultRevision).toBe(6);
    expect(state.baselineState).toBe('valid');
    expect(state.baselineValid).toBe(true);
  });

  it('queues cleaner save while loadDesktop is pending and commits after bootstrap resolves with matching base', async () => {
    const { storage } = installWindow();
    const baseCleaner: LlmConfig = {
      ...createDefaultLlmConfig('openai'),
      model: 'gpt-4o-mini',
      apiKey: 'sk-cleaner-base',
    };
    seedLocalCleaner(baseCleaner);

    const delayed = createDeferred<DesktopVaultSnapshot>();
    const client = makeIpcClient();
    client.loadDesktop.mockImplementationOnce(() => delayed.promise);
    client.saveCleanerConfig.mockResolvedValueOnce(
      makeSnapshot(8, {
        cleanerConfig: makeConfig({
          providerId: 'openai',
          apiUrl: 'https://api.openai.com/v1/chat/completions',
          model: 'gpt-4o-mini',
          apiKey: 'sk-cleaner-edited',
        }),
      }),
    );
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    const bootstrap = bootstrapDesktopVaultAndPresets();
    await flushAsync();
    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.saveCleanerConfig).not.toHaveBeenCalled();

    const editedCleaner: LlmConfig = {
      ...baseCleaner,
      apiKey: 'sk-cleaner-edited',
    };
    const savePromise = saveCleanerLlmConfig(editedCleaner);
    expect(savePromise.apiKey).toBe('sk-cleaner-edited');
    await flushAsync();
    expect(client.saveCleanerConfig).not.toHaveBeenCalled();

    delayed.resolve(
      makeSnapshot(7, {
        cleanerConfig: makeConfig({
          providerId: 'openai',
          apiUrl: 'https://api.openai.com/v1/chat/completions',
          model: 'gpt-4o-mini',
          apiKey: 'sk-cleaner-base',
        }),
      }),
    );
    await bootstrap;
    await flushAsync();

    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.saveCleanerConfig).toHaveBeenCalledTimes(1);
    expect(client.saveCleanerConfig.mock.calls[0][0].apiKey).toBe('sk-cleaner-edited');
    expect(client.saveCleanerConfig.mock.calls[0][1]).toBe(7);
    const cachedCleaner = JSON.parse(
      storage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}',
    ) as DesktopVaultLlmConfig;
    expect(cachedCleaner.apiKey).toBe('sk-cleaner-edited');
    const state = getDesktopVaultBridgeRevisionState();
    expect(state.vaultRevision).toBe(8);
    expect(state.baselineState).toBe('valid');
  });

  it('commits cold-start save after unmigrated bootstrap migration completes', async () => {
    installWindow();
    seedLocalProfiles({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '迁移前方案',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-before-migrate' },
        },
      ],
    });
    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValueOnce(
      makeSnapshot(0, {
        health: 'unmigrated',
        migrated: false,
        activeTranslationProfileId: '',
        translationProfiles: [],
        cleanerConfig: makeConfig({ apiKey: '' }),
      }),
    );
    client.migrate.mockResolvedValueOnce(makeSnapshot(1));
    client.saveTranslationStore.mockResolvedValueOnce(makeSnapshot(2));
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await syncTranslationStoreToVault({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: '迁移后编辑',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-after-migrate' },
        },
      ],
    });

    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.migrate).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore.mock.calls[0][2]).toBe(1);
    expect(getDesktopVaultBridgeRevisionState().vaultRevision).toBe(2);
  });

  it('does not overwrite diverged remote vault snapshot with pre-bootstrap local save', async () => {
    const { storage } = installWindow();
    seedLocalProfiles({
      activeProfileId: 'profile-a',
      profiles: [
        {
          id: 'profile-a',
          name: 'Stale A',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-stale-a' },
        },
      ],
    });

    const delayed = createDeferred<DesktopVaultSnapshot>();
    const client = makeIpcClient();
    client.loadDesktop.mockImplementationOnce(() => delayed.promise);
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    const bootstrap = bootstrapDesktopVaultAndPresets();
    await flushAsync();
    const savePromise = syncTranslationStoreToVault({
      activeProfileId: 'profile-a',
      profiles: [
        {
          id: 'profile-a',
          name: 'Stale A Edited',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-stale-a-edited' },
        },
      ],
    });

    delayed.resolve(
      makeSnapshot(7, {
        activeTranslationProfileId: 'profile-b',
        translationProfiles: [
          {
            id: 'profile-b',
            name: 'Authoritative B',
            config: makeConfig({ apiKey: 'sk-authoritative-b' }),
          },
        ],
      }),
    );
    await Promise.all([bootstrap, savePromise]);
    await flushAsync();

    expect(client.saveTranslationStore).not.toHaveBeenCalled();
    const cached = JSON.parse(
      storage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    expect(cached.activeProfileId).toBe('profile-b');
    expect(cached.profiles[0].config.apiKey).toBe('sk-authoritative-b');
    expect(getDesktopVaultBridgeRevisionState().vaultRevision).toBe(7);
  });

  it('fails closed on cold-start save when vault is corrupt', async () => {
    installWindow();
    const client = makeIpcClient();
    client.loadDesktop.mockResolvedValueOnce(
      makeSnapshot(0, {
        health: 'corrupt',
        migrated: false,
        activeTranslationProfileId: '',
        translationProfiles: [],
        cleanerConfig: makeConfig({ apiKey: '' }),
      }),
    );
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await syncTranslationStoreToVault({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Corrupt Edit',
          config: { ...createDefaultLlmConfig(), apiKey: 'sk-corrupt-edit' },
        },
      ],
    });

    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.migrate).not.toHaveBeenCalled();
    expect(client.saveTranslationStore).not.toHaveBeenCalled();
    expect(getDesktopVaultBridgeRevisionState().vaultCorrupt).toBe(true);
  });

  it('commits saveLlmProfileStore(B) before explicit bootstrap when localStorage and Vault@5 both hold A', async () => {
    const { storage } = installWindow();
    const storeA: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Scheme A',
          config: { ...createDefaultLlmConfig(), model: 'model-a', apiKey: 'sk-a' },
        },
      ],
    };
    const storeB: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Scheme B',
          config: { ...createDefaultLlmConfig(), model: 'model-b', apiKey: 'sk-b' },
        },
      ],
    };
    seedLocalProfiles(storeA);

    let vaultState = makeSnapshot(5, {
      activeTranslationProfileId: 'p1',
      translationProfiles: [
        { id: 'p1', name: 'Scheme A', config: makeConfig({ model: 'model-a', apiKey: 'sk-a' }) },
      ],
    });
    const client = makeIpcClient();
    client.loadDesktop.mockImplementationOnce(async () => structuredClone(vaultState));
    client.saveTranslationStore.mockImplementation(
      async (activeId, profiles, expectedRevision) => {
        expect(expectedRevision).toBe(vaultState.revision);
        vaultState = {
          ...vaultState,
          revision: vaultState.revision + 1,
          activeTranslationProfileId: activeId,
          translationProfiles: profiles.map((p) => ({ ...p, config: { ...p.config } })),
        };
        return structuredClone(vaultState);
      },
    );
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    saveLlmProfileStore(storeB);
    await flushAsync();
    await flushAsync();

    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore.mock.calls[0][0]).toBe('p1');
    expect(client.saveTranslationStore.mock.calls[0][1][0].name).toBe('Scheme B');
    expect(client.saveTranslationStore.mock.calls[0][1][0].config.apiKey).toBe('sk-b');
    expect(client.saveTranslationStore.mock.calls[0][2]).toBe(5);

    const cached = JSON.parse(
      storage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    expect(cached.profiles[0].name).toBe('Scheme B');
    expect(cached.profiles[0].config.apiKey).toBe('sk-b');
    expect(vaultState.revision).toBe(6);
    expect(vaultState.translationProfiles[0].name).toBe('Scheme B');
    expect(vaultState.translationProfiles[0].config.apiKey).toBe('sk-b');
  });

  it('rejects saveLlmProfileStore(B) before explicit bootstrap and hydrates C when Vault@5 already holds C !== A', async () => {
    const { storage } = installWindow();
    const storeA: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Scheme A',
          config: { ...createDefaultLlmConfig(), model: 'model-a', apiKey: 'sk-a' },
        },
      ],
    };
    const storeB: LlmProfileStore = {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Scheme B',
          config: { ...createDefaultLlmConfig(), model: 'model-b', apiKey: 'sk-b' },
        },
      ],
    };
    seedLocalProfiles(storeA);

    const vaultState = makeSnapshot(5, {
      activeTranslationProfileId: 'profile-c',
      translationProfiles: [
        {
          id: 'profile-c',
          name: 'Remote C',
          config: makeConfig({ model: 'model-c', apiKey: 'sk-remote-c' }),
        },
      ],
    });
    const client = makeIpcClient();
    client.loadDesktop.mockImplementationOnce(async () => structuredClone(vaultState));
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    saveLlmProfileStore(storeB);
    await flushAsync();
    await flushAsync();

    expect(client.loadDesktop).toHaveBeenCalledTimes(1);
    expect(client.saveTranslationStore).not.toHaveBeenCalled();

    const cached = JSON.parse(
      storage.getItem(LLM_PROFILES_STORAGE_KEY) ?? '{}',
    ) as LlmProfileStore;
    expect(cached.activeProfileId).toBe('profile-c');
    expect(cached.profiles[0].name).toBe('Remote C');
    expect(cached.profiles[0].config.apiKey).toBe('sk-remote-c');
    expect(vaultState.revision).toBe(5);
    expect(getDesktopVaultBridgeRevisionState().vaultRevision).toBe(5);
  });

  it('applies the same pre-edit baseline check for saveCleanerLlmConfig before explicit bootstrap', async () => {
    const { storage } = installWindow();
    const cleanerA: LlmConfig = {
      ...createDefaultLlmConfig('openai'),
      model: 'cleaner-a',
      apiKey: 'sk-cleaner-a',
    };
    const cleanerB: LlmConfig = {
      ...createDefaultLlmConfig('openai'),
      model: 'cleaner-b',
      apiKey: 'sk-cleaner-b',
    };
    seedLocalCleaner(cleanerA);

    let vaultMatching = makeSnapshot(5, {
      cleanerConfig: makeConfig({
        providerId: 'openai',
        apiUrl: 'https://api.openai.com/v1/chat/completions',
        model: 'cleaner-a',
        apiKey: 'sk-cleaner-a',
      }),
    });
    const matchingClient = makeIpcClient();
    matchingClient.loadDesktop.mockImplementationOnce(async () => structuredClone(vaultMatching));
    matchingClient.saveCleanerConfig.mockImplementation(async (config, expectedRevision) => {
      expect(expectedRevision).toBe(vaultMatching.revision);
      vaultMatching = {
        ...vaultMatching,
        revision: vaultMatching.revision + 1,
        cleanerConfig: { ...config },
      };
      return structuredClone(vaultMatching);
    });
    setDesktopVaultBridgeIpcClient(matchingClient as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    saveCleanerLlmConfig(cleanerB);
    await flushAsync();
    await flushAsync();

    expect(matchingClient.loadDesktop).toHaveBeenCalledTimes(1);
    expect(matchingClient.saveCleanerConfig).toHaveBeenCalledTimes(1);
    expect(matchingClient.saveCleanerConfig.mock.calls[0][0].apiKey).toBe('sk-cleaner-b');
    expect(matchingClient.saveCleanerConfig.mock.calls[0][1]).toBe(5);
    expect(vaultMatching.revision).toBe(6);
    expect(vaultMatching.cleanerConfig.apiKey).toBe('sk-cleaner-b');
    expect(
      (JSON.parse(storage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}') as DesktopVaultLlmConfig)
        .apiKey,
    ).toBe('sk-cleaner-b');

    // 对照：若 Vault@5 已是远端 C（!== A），则拒绝覆盖并将本地水合为 C。
    resetDesktopVaultBridgeForTests();
    setDesktopVaultSyncErrorHandler(() => {});
    const { storage: divergedStorage } = installWindow();
    seedLocalCleaner(cleanerA);
    const vaultDiverged = makeSnapshot(5, {
      cleanerConfig: makeConfig({
        providerId: 'openai',
        apiUrl: 'https://api.openai.com/v1/chat/completions',
        model: 'cleaner-c',
        apiKey: 'sk-cleaner-remote-c',
      }),
    });
    const divergedClient = makeIpcClient();
    divergedClient.loadDesktop.mockImplementationOnce(async () => structuredClone(vaultDiverged));
    setDesktopVaultBridgeIpcClient(divergedClient as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    saveCleanerLlmConfig(cleanerB);
    await flushAsync();
    await flushAsync();

    expect(divergedClient.loadDesktop).toHaveBeenCalledTimes(1);
    expect(divergedClient.saveCleanerConfig).not.toHaveBeenCalled();
    expect(vaultDiverged.revision).toBe(5);
    expect(
      (
        JSON.parse(
          divergedStorage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY) ?? '{}',
        ) as DesktopVaultLlmConfig
      ).apiKey,
    ).toBe('sk-cleaner-remote-c');
  });
  it('refreshes backend presets on bootstrap without redundant sync and hydrates MCP custom presets', async () => {
    const { storage } = installWindow();
    const mcpStyle = createDefaultAssConfig('cinematic').style;
    storage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'local-old',
        style: createDefaultAssConfig('default').style,
        lyric: createDefaultAssConfig('default').lyric,
        customPresets: [
          {
            id: 'local-old',
            name: '本地旧方案',
            style: createDefaultAssConfig('default').style,
          },
        ],
      }),
    );
    const callOrder: string[] = [];
    const appPresetsLoad = vi.fn(async () => {
      callOrder.push('load');
      return {
        revision: 5,
        customPromptTemplates: [],
        glossaries: [],
        cleanerCustomPrompt: null,
        customStylePresets: [{ id: 'mcp-4k', name: 'MCP 4K', style: mcpStyle }],
        defaultStylePresetId: 'mcp-4k',
      };
    });
    const client = makeIpcClient();
    client.syncAppPresets.mockImplementation(async () => {
      callOrder.push('sync');
      return { revision: 6 };
    });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();

    expect(callOrder).toEqual(['load']);
    expect(client.syncAppPresets).not.toHaveBeenCalled();
    expect(getDesktopVaultBridgeRevisionState().presetsRevision).toBe(5);

    const cached = JSON.parse(storage.getItem(ASS_SETTINGS_STORAGE_KEY) ?? '{}') as {
      activePreset: string;
      defaultPresetId?: string;
      customPresets: Array<{ id: string; name: string }>;
      style: { resX: number; primaryMarginV?: number };
    };
    expect(cached.activePreset).toBe('mcp-4k');
    expect(cached.defaultPresetId).toBe('mcp-4k');
    expect(cached.customPresets.map((preset) => preset.id)).toEqual(['mcp-4k']);
    expect(cached.style.resX).toBe(1920);
    expect(cached.style.primaryMarginV).toBeUndefined();
  });

  it('preserves local legacy custom preset when backend revision is zero and empty on bootstrap', async () => {
    const { storage } = installWindow();
    const legacyStyle = { ...createDefaultAssConfig('default').style, marginV: 42 };
    storage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'custom',
        style: legacyStyle,
        lyric: createDefaultAssConfig('default').lyric,
      }),
    );
    const appPresetsLoad = vi.fn(async () => ({
      revision: 0,
      customPromptTemplates: [],
      glossaries: [],
      cleanerCustomPrompt: null,
      customStylePresets: [],
    }));
    const client = makeIpcClient();
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();

    expect(appPresetsLoad).toHaveBeenCalledTimes(1);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    const [payload, expectedRevision] = client.syncAppPresets.mock.calls[0];
    expect(expectedRevision).toBe(0);
    expect(payload.customStylePresets).toEqual([
      { id: 'custom', name: '自定义', style: legacyStyle },
    ]);
    expect(payload.defaultStylePresetId).toBeNull();
    const cached = loadAssSettingsSnapshot();
    expect(cached?.activePreset).toBe('custom');
    expect(cached?.customPresets?.[0].id).toBe('custom');
    expect(cached?.customPresets?.[0].style.marginV).toBe(42);
  });

  it('refreshAppPresetsFromBackend is a no-op when injected client lacks appPresetsLoad', async () => {
    installWindow();
    const client = makeIpcClient();
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await refreshAppPresetsFromBackend();

    expect(getDesktopVaultBridgeRevisionState().presetsRevision).toBe(0);
  });

  it('hydrates latest authoritative presets on revision conflict instead of overwriting MCP presets with stale local data', async () => {
    const { storage } = installWindow();
    const staleStyle = { ...createDefaultAssConfig('default').style, marginV: 77 };
    const mcp1080Style = { ...createDefaultAssConfig('cinematic').style, marginV: 55 };
    const mcp4kStyle = { ...createDefaultAssConfig('large').style, marginV: 70 };
    storage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'stale-local',
        style: staleStyle,
        lyric: createDefaultAssConfig('default').lyric,
        customPresets: [{ id: 'stale-local', name: '陈旧本地方案', style: staleStyle }],
      }),
    );
    const conflict = Object.assign(new Error('revision conflict'), {
      code: 'revisionConflict',
      currentRevision: 6,
    });
    const appPresetsLoad = vi
      .fn()
      .mockResolvedValueOnce(
        makeAppPresetsSnapshot(5, {
          customStylePresets: [{ id: 'mcp-1080', name: 'MCP 1080', style: mcp1080Style }],
          defaultStylePresetId: 'mcp-1080',
        }),
      )
      .mockResolvedValueOnce(
        makeAppPresetsSnapshot(6, {
          customStylePresets: [{ id: 'mcp-4k', name: 'MCP 4K', style: mcp4kStyle }],
          defaultStylePresetId: 'mcp-4k',
        }),
      );
    const client = makeIpcClient();
    client.syncAppPresets
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ revision: 7 });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await syncAppPresetsToBackend();

    expect(appPresetsLoad).toHaveBeenCalledTimes(2);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(2);
    const [firstPayload, firstRevision] = client.syncAppPresets.mock.calls[0];
    expect(firstRevision).toBe(5);
    expect(
      firstPayload.customStylePresets?.map((preset: { id: string }) => preset.id),
    ).toEqual(['mcp-1080']);
    const [secondPayload, secondRevision] = client.syncAppPresets.mock.calls[1];
    expect(secondRevision).toBe(6);
    expect(secondPayload.defaultStylePresetId).toBe('mcp-4k');
    expect(secondPayload.customStylePresets).toEqual([
      { id: 'mcp-4k', name: 'MCP 4K', style: mcp4kStyle },
    ]);
    expect(getDesktopVaultBridgeRevisionState().presetsRevision).toBe(7);

    const cached = JSON.parse(storage.getItem(ASS_SETTINGS_STORAGE_KEY) ?? '{}') as {
      activePreset: string;
      defaultPresetId?: string;
      customPresets: Array<{ id: string; name: string }>;
    };
    expect(cached.activePreset).toBe('mcp-4k');
    expect(cached.defaultPresetId).toBe('mcp-4k');
    expect(cached.customPresets.map((preset) => preset.id)).toEqual(['mcp-4k']);
  });

  it('merges concurrent desktop and MCP ASS adds on revision conflict without dropping either', async () => {
    installWindow();
    const a = makeAssPreset('A', '方案 A', 40);
    const b = makeAssPreset('B', '方案 B', 50);
    const c = makeAssPreset('C', '方案 C', 60);
    const conflict = Object.assign(new Error('revision conflict'), {
      code: 'revisionConflict',
      currentRevision: 5,
    });
    const appPresetsLoad = vi
      .fn()
      .mockResolvedValueOnce(
        makeAppPresetsSnapshot(4, { customStylePresets: [a], defaultStylePresetId: 'A' }),
      )
      .mockResolvedValueOnce(
        makeAppPresetsSnapshot(5, { customStylePresets: [a, c], defaultStylePresetId: 'A' }),
      );
    const client = makeIpcClient();
    let committedPayload: AppPresetsSyncPayload | undefined;
    client.syncAppPresets.mockImplementation(async (payload, expectedRevision) => {
      if (expectedRevision === 4) throw conflict;
      committedPayload = payload;
      return { revision: 6 };
    });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();
    expect(client.syncAppPresets).not.toHaveBeenCalled();

    persistAssPresets([a, b], { activePreset: 'B', defaultPresetId: 'A' });
    await flushAsync();
    await flushAsync();

    expect(appPresetsLoad).toHaveBeenCalledTimes(2);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(2);
    expect(client.syncAppPresets.mock.calls[0][1]).toBe(4);
    expect(client.syncAppPresets.mock.calls[1][1]).toBe(5);
    expect(
      committedPayload?.customStylePresets?.map((preset) => preset.id),
    ).toEqual(['A', 'C', 'B']);
    expect(committedPayload?.defaultStylePresetId).toBe('A');
    const cached = loadAssSettingsSnapshot();
    expect(cached?.customPresets?.map((preset) => preset.id)).toEqual([
      'A',
      'C',
      'B',
    ]);
  });

  it('preserves a local ASS save while an earlier appPresetsLoad refresh is in flight', async () => {
    const { storage } = installWindow();
    const a = makeAssPreset('A', '方案 A', 40);
    const b = makeAssPreset('B', '方案 B', 50);
    saveAssSettingsSnapshot(
      {
        activePreset: 'A',
        style: a.style,
        lyric: createDefaultAssConfig('default').lyric,
        customPresets: [a],
        defaultPresetId: 'A',
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    const deferred = createDeferred<AppPresetsSnapshot>();
    const appPresetsLoad = vi.fn(() => deferred.promise);
    const client = makeIpcClient();
    client.syncAppPresets.mockResolvedValue({ revision: 5 });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    const refreshPromise = refreshAppPresetsFromBackend();
    await flushAsync();
    expect(appPresetsLoad).toHaveBeenCalledTimes(1);

    persistAssPresets([a, b], { activePreset: 'B', defaultPresetId: 'A' });

    deferred.resolve(
      makeAppPresetsSnapshot(4, { customStylePresets: [a], defaultStylePresetId: 'A' }),
    );
    await refreshPromise;
    await flushAsync();
    await flushAsync();

    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    const [payload, expectedRevision] = client.syncAppPresets.mock.calls[0];
    expect(expectedRevision).toBe(4);
    expect(payload.customStylePresets?.map((preset: { id: string }) => preset.id).sort()).toEqual(
      ['A', 'B'],
    );
    const cached = JSON.parse(storage.getItem(ASS_SETTINGS_STORAGE_KEY) ?? '{}') as {
      customPresets: Array<{ id: string }>;
    };
    expect(cached.customPresets.map((preset) => preset.id).sort()).toEqual(['A', 'B']);
  });

  it('keeps MCP-deleted ASS presets deleted when merging a concurrent desktop add after conflict', async () => {
    installWindow();
    const a = makeAssPreset('A', '方案 A', 40);
    const b = makeAssPreset('B', '方案 B', 50);
    const c = makeAssPreset('C', '方案 C', 60);
    const conflict = Object.assign(new Error('revision conflict'), {
      code: 'revisionConflict',
      currentRevision: 5,
    });
    const appPresetsLoad = vi
      .fn()
      .mockResolvedValueOnce(
        makeAppPresetsSnapshot(4, { customStylePresets: [a, b], defaultStylePresetId: 'B' }),
      )
      .mockResolvedValueOnce(
        makeAppPresetsSnapshot(5, { customStylePresets: [b], defaultStylePresetId: 'B' }),
      );
    const client = makeIpcClient();
    let committedPayload: AppPresetsSyncPayload | undefined;
    client.syncAppPresets.mockImplementation(async (payload, expectedRevision) => {
      if (expectedRevision === 4) throw conflict;
      committedPayload = payload;
      return { revision: 6 };
    });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();
    expect(client.syncAppPresets).not.toHaveBeenCalled();

    persistAssPresets([a, b, c], { activePreset: 'C', defaultPresetId: 'B' });
    await flushAsync();
    await flushAsync();

    expect(client.syncAppPresets).toHaveBeenCalledTimes(2);
    expect(client.syncAppPresets.mock.calls[1][1]).toBe(5);
    const firstPayload = client.syncAppPresets.mock.calls[0][0] as AppPresetsSyncPayload;
    expect(
      firstPayload.customStylePresets?.map((preset) => preset.id).sort(),
    ).toEqual(['A', 'B', 'C']);
    expect(
      committedPayload?.customStylePresets?.map((preset) => preset.id).sort(),
    ).toEqual(['B', 'C']);
    const cached = loadAssSettingsSnapshot();
    expect(cached?.customPresets?.map((preset) => preset.id).sort()).toEqual(['B', 'C']);
  });

  it('bootstrap preserves backend non-ASS presets without destructive full sync', async () => {
    installWindow();
    const template = { id: 't1', name: '模板 T', description: 'desc', content: 'content' };
    const glossary = { id: 'g1', name: '术语 G', content: 'A=B' };
    const appPresetsLoad = vi.fn(async () =>
      makeAppPresetsSnapshot(5, {
        customPromptTemplates: [template],
        glossaries: [glossary],
        cleanerCustomPrompt: 'P',
      }),
    );
    const client = makeIpcClient();
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();

    expect(appPresetsLoad).toHaveBeenCalledTimes(1);
    expect(client.syncAppPresets).not.toHaveBeenCalled();
    expect(getDesktopVaultBridgeRevisionState().presetsRevision).toBe(5);
  });

  it('ASS-only save preserves backend non-ASS presets verbatim', async () => {
    installWindow();
    const a = makeAssPreset('A', '方案 A', 40);
    const b = makeAssPreset('B', '方案 B', 50);
    const template = { id: 't1', name: '模板 T', description: 'desc', content: 'content' };
    const glossary = { id: 'g1', name: '术语 G', content: 'A=B' };
    const appPresetsLoad = vi.fn(async () =>
      makeAppPresetsSnapshot(5, {
        customPromptTemplates: [template],
        glossaries: [glossary],
        cleanerCustomPrompt: 'P',
        customStylePresets: [a],
        defaultStylePresetId: 'A',
      }),
    );
    const client = makeIpcClient();
    let committedPayload: AppPresetsSyncPayload | undefined;
    client.syncAppPresets.mockImplementation(async (payload, expectedRevision) => {
      expect(expectedRevision).toBe(5);
      committedPayload = payload;
      return { revision: 6 };
    });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();
    expect(client.syncAppPresets).not.toHaveBeenCalled();

    persistAssPresets([a, b], { activePreset: 'B', defaultPresetId: 'A' });
    await flushAsync();
    await flushAsync();

    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    expect(committedPayload?.customPromptTemplates).toEqual([template]);
    expect(committedPayload?.glossaries).toEqual([glossary]);
    expect(committedPayload?.cleanerCustomPrompt).toBe('P');
    expect(committedPayload?.customStylePresets?.map((preset) => preset.id)).toEqual([
      'A',
      'B',
    ]);
  });

  it('preserves backend U+FEFF preset ids and names end-to-end when adding a new ASS preset', async () => {
    installWindow();
    const p1 = makeAssPreset('p1', 'Alpha', 40);
    const p2 = makeAssPreset('p2', '\uFEFFAlpha', 41);
    const p3 = makeAssPreset('p3', '方案 P3', 42);
    const appPresetsLoad = vi.fn(async () =>
      makeAppPresetsSnapshot(4, {
        customStylePresets: [p1, p2],
        defaultStylePresetId: 'p2',
      }),
    );
    const client = makeIpcClient();
    let committedPayload: AppPresetsSyncPayload | undefined;
    client.syncAppPresets.mockImplementation(async (payload, expectedRevision) => {
      expect(expectedRevision).toBe(4);
      committedPayload = payload;
      return { revision: 5 };
    });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();
    expect(client.syncAppPresets).not.toHaveBeenCalled();

    const current = loadAssSettingsSnapshot();
    expect(current?.customPresets?.map((preset) => preset.name)).toEqual([
      'Alpha',
      '\uFEFFAlpha',
    ]);
    saveAssSettingsSnapshot({
      activePreset: 'p3',
      style: p3.style,
      lyric: createDefaultAssConfig('default').lyric,
      customPresets: [...(current?.customPresets ?? []), p3],
      defaultPresetId: current?.defaultPresetId ?? 'p2',
    });
    await flushAsync();
    await flushAsync();

    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    expect(committedPayload?.customStylePresets?.map((preset) => preset.id)).toEqual([
      'p1',
      'p2',
      'p3',
    ]);
    expect(committedPayload?.customStylePresets?.map((preset) => preset.name)).toEqual([
      'Alpha',
      '\uFEFFAlpha',
      '方案 P3',
    ]);
    expect(committedPayload?.defaultStylePresetId).toBe('p2');
    const cached = loadAssSettingsSnapshot();
    expect(cached?.customPresets?.map((preset) => preset.name)).toEqual([
      'Alpha',
      '\uFEFFAlpha',
      '方案 P3',
    ]);
  });

  it('migrates full local ASS presets on first save before bootstrap completes against fresh empty revision 0 backend', async () => {
    installWindow();
    const a = makeAssPreset('A', '方案 A', 40);
    const b = makeAssPreset('B', '方案 B', 50);
    saveAssSettingsSnapshot(
      {
        activePreset: 'A',
        style: a.style,
        lyric: createDefaultAssConfig('default').lyric,
        customPresets: [a],
        defaultPresetId: 'A',
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    const deferredLoadDesktop = createDeferred<DesktopVaultSnapshot>();
    let backend = makeAppPresetsSnapshot(0);
    const appPresetsLoad = vi.fn(async () => backend);
    const client = makeIpcClient();
    client.loadDesktop.mockImplementation(() => deferredLoadDesktop.promise);
    client.syncAppPresets.mockImplementation(async (payload, expectedRevision) => {
      backend = makeAppPresetsSnapshot(expectedRevision + 1, {
        customPromptTemplates: payload.customPromptTemplates,
        glossaries: payload.glossaries,
        cleanerCustomPrompt: payload.cleanerCustomPrompt,
        customStylePresets: payload.customStylePresets ?? [],
        defaultStylePresetId: payload.defaultStylePresetId ?? undefined,
      });
      return { revision: expectedRevision + 1 };
    });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    const bootstrapPromise = bootstrapDesktopVaultAndPresets();
    persistAssPresets([a, b], { activePreset: 'B', defaultPresetId: 'A' });
    await flushAsync();
    await flushAsync();

    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    const [payload, expectedRevision] = client.syncAppPresets.mock.calls[0];
    expect(expectedRevision).toBe(0);
    expect(payload.customStylePresets?.map((preset: { id: string }) => preset.id)).toEqual([
      'A',
      'B',
    ]);
    expect(payload.defaultStylePresetId).toBe('A');
    expect(loadAssSettingsSnapshot()?.customPresets?.map((preset) => preset.id)).toEqual([
      'A',
      'B',
    ]);

    deferredLoadDesktop.resolve(makeSnapshot(1));
    await bootstrapPromise;

    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    const cached = loadAssSettingsSnapshot();
    expect(cached?.customPresets?.map((preset) => preset.id)).toEqual(['A', 'B']);
    expect(cached?.defaultPresetId).toBe('A');
  });

  it('preserves explicit ASS delta when conflict reload fails and commits it on next retry', async () => {
    installWindow();
    const a = makeAssPreset('A', '方案 A', 40);
    const b = makeAssPreset('B', '方案 B', 50);
    const c = makeAssPreset('C', '方案 C', 60);
    const conflict = Object.assign(new Error('revision conflict'), {
      code: 'revisionConflict',
      currentRevision: 5,
    });
    const appPresetsLoad = vi
      .fn()
      .mockResolvedValueOnce(
        makeAppPresetsSnapshot(4, { customStylePresets: [a], defaultStylePresetId: 'A' }),
      )
      .mockRejectedValueOnce(new Error('reload failed'))
      .mockResolvedValueOnce(
        makeAppPresetsSnapshot(5, {
          customStylePresets: [a, c],
          defaultStylePresetId: 'A',
        }),
      );
    const client = makeIpcClient();
    let committedPayload: AppPresetsSyncPayload | undefined;
    client.syncAppPresets
      .mockRejectedValueOnce(conflict)
      .mockImplementation(async (payload, expectedRevision) => {
        expect(expectedRevision).toBe(5);
        committedPayload = payload;
        return { revision: 6 };
      });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();
    expect(client.syncAppPresets).not.toHaveBeenCalled();

    persistAssPresets([a, b], { activePreset: 'B', defaultPresetId: 'A' });
    await flushAsync();
    await flushAsync();

    expect(appPresetsLoad).toHaveBeenCalledTimes(2);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    expect(loadAssSettingsSnapshot()?.customPresets?.map((preset) => preset.id)).toEqual([
      'A',
      'B',
    ]);

    await syncAppPresetsToBackend({ source: 'ass' });

    expect(appPresetsLoad).toHaveBeenCalledTimes(3);
    expect(client.syncAppPresets).toHaveBeenCalledTimes(2);
    expect(committedPayload?.customStylePresets?.map((preset) => preset.id)).toEqual([
      'A',
      'C',
      'B',
    ]);
    expect(committedPayload?.defaultStylePresetId).toBe('A');
    expect(loadAssSettingsSnapshot()?.customPresets?.map((preset) => preset.id)).toEqual([
      'A',
      'C',
      'B',
    ]);
  });

  it('failed full sync does not leak pending non-ASS sections into a subsequent ASS-only sync', async () => {
    installWindow();
    const a = makeAssPreset('A', '方案 A', 40);
    const b = makeAssPreset('B', '方案 B', 50);
    const template = { id: 't1', name: '模板 T', description: 'desc', content: 'content' };
    const glossary = { id: 'g1', name: '术语 G', content: 'A=B' };
    const appPresetsLoad = vi.fn(async () =>
      makeAppPresetsSnapshot(5, {
        customPromptTemplates: [template],
        glossaries: [glossary],
        cleanerCustomPrompt: 'P',
        customStylePresets: [a],
        defaultStylePresetId: 'A',
      }),
    );
    const client = makeIpcClient();
    let committedPayload: AppPresetsSyncPayload | undefined;
    client.syncAppPresets
      .mockRejectedValueOnce(new Error('full sync failed'))
      .mockImplementation(async (payload) => {
        committedPayload = payload;
        return { revision: 6 };
      });
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();
    expect(client.syncAppPresets).not.toHaveBeenCalled();

    await syncAppPresetsToBackend({ source: 'all' });
    expect(client.syncAppPresets).toHaveBeenCalledTimes(1);
    const failedPayload = client.syncAppPresets.mock.calls[0][0] as AppPresetsSyncPayload;
    expect(failedPayload.customPromptTemplates).toEqual([]);
    expect(failedPayload.glossaries).toEqual([]);
    expect(failedPayload.cleanerCustomPrompt).toBeNull();

    persistAssPresets([a, b], { activePreset: 'B', defaultPresetId: 'A' });
    await flushAsync();
    await flushAsync();

    expect(client.syncAppPresets).toHaveBeenCalledTimes(2);
    expect(committedPayload?.customStylePresets?.map((preset) => preset.id)).toEqual([
      'A',
      'B',
    ]);
    expect(committedPayload?.customPromptTemplates).toEqual([template]);
    expect(committedPayload?.glossaries).toEqual([glossary]);
    expect(committedPayload?.cleanerCustomPrompt).toBe('P');
  });

  it('bootstrap does not call syncAppPresets when appPresetsLoad fails', async () => {
    installWindow();
    const a = makeAssPreset('A', '方案 A', 40);
    saveAssSettingsSnapshot(
      {
        activePreset: 'A',
        style: a.style,
        lyric: createDefaultAssConfig('default').lyric,
        customPresets: [a],
        defaultPresetId: 'A',
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    const appPresetsLoad = vi.fn(async () => {
      throw new Error('preset load failed');
    });
    const client = makeIpcClient();
    (client as unknown as Record<string, unknown>).appPresetsLoad = appPresetsLoad;
    setDesktopVaultBridgeIpcClient(client as unknown as DesktopVaultBridgeIpcClient);
    setDesktopVaultBridgeRuntimeDetector(() => true);

    await bootstrapDesktopVaultAndPresets();

    expect(appPresetsLoad).toHaveBeenCalledTimes(1);
    expect(client.syncAppPresets).not.toHaveBeenCalled();
    expect(getDesktopVaultBridgeRevisionState().presetsRevision).toBe(0);
  });

});
