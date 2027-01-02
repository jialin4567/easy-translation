import builtinPresets from '../../../shared/builtin-presets.json';
import {
  appPresetsLoad,
  appPresetsSync,
  isTauriRuntime,
  llmVaultClearApiKey,
  llmVaultLoadDesktop,
  llmVaultMigrate,
  llmVaultSaveCleanerConfig,
  llmVaultSaveTranslationStore,
  type AppPresetsSnapshot,
  type AppPresetsSyncPayload,
  type AppPresetsSyncResult,
  type DesktopAssStylePreset,
  type DesktopCustomStylePreset,
  type DesktopVaultLlmConfig,
  type DesktopVaultLlmProfile,
  type DesktopVaultSnapshot,
  type SyncedGlossaryItem,
  type SyncedPromptTemplate,
  type VaultMigrationPayload,
  type VaultScope,
} from '../tauri';
import type { LlmConfig, LlmProfile, LlmProfileStore } from './configStore';
import {
  hydrateAssPresetsFromBackend,
  loadAssSettingsSnapshot,
} from '@/modules/ass-converter/presets';

/**
 * 桌面端权威 Vault 与本地缓存之间的同步桥。
 *
 * 约束：
 * - 浏览器（非 Tauri）模式所有函数保持无副作用、立即 resolve，完全保留既有 localStorage 行为；
 * - 所有 Vault 写入经过同一条 Promise 队列串行执行，使用已确认的 revision 作为 expected_revision；
 * - 任何日志/错误信息都不得包含明文 apiKey。
 */

const LLM_PROFILES_STORAGE_KEY = 'subtitle_pipeline_llm_profiles_v1';
const LLM_CONFIG_STORAGE_KEY = 'subtitle_pipeline_llm_config_v1';
const CLEANER_LLM_CONFIG_STORAGE_KEY = 'subtitle_pipeline_cleaner_llm_config_v1';
const PROMPT_TEMPLATES_STORAGE_KEY = 'subtitle_pipeline_prompt_templates_v1';
const GLOSSARIES_STORAGE_KEY = 'subtitle_pipeline_glossaries_v1';
export const AI_REVIEW_PROMPT_STORAGE_KEY = 'subtitle_pipeline_ai_review_prompt_v1';

const CONFIG_IMPORTED_EVENT = 'subtitle_pipeline:config-imported';
export const DESKTOP_VAULT_CONFIG_EVENT_SOURCE = 'desktop-vault-bootstrap';

const DEFAULT_PROVIDER_ID = 'deepseek';
const DEFAULT_API_URL = 'https://api.deepseek.com/v1/chat/completions';
const DEFAULT_MODEL = 'deepseek-chat';
const DEFAULT_TEMPERATURE = 0.3;

const CORRUPT_VAULT_WARNING =
  '检测到桌面端权威 LLM Vault 已损坏，已保持失败关闭并跳过覆盖；请先显式恢复数据文件。';

export interface DesktopVaultBridgeIpcClient {
  loadDesktop(): Promise<DesktopVaultSnapshot>;
  migrate(payload: VaultMigrationPayload): Promise<DesktopVaultSnapshot>;
  saveTranslationStore(
    activeTranslationProfileId: string,
    translationProfiles: DesktopVaultLlmProfile[],
    expectedRevision: number,
  ): Promise<DesktopVaultSnapshot>;
  saveCleanerConfig(
    config: DesktopVaultLlmConfig,
    expectedRevision: number,
  ): Promise<DesktopVaultSnapshot>;
  clearApiKey(
    scope: VaultScope,
    profileId: string | null,
    expectedRevision: number,
  ): Promise<DesktopVaultSnapshot>;
  /** 可选：旧测试客户端可能未注入该读取方法。 */
  appPresetsLoad?(): Promise<AppPresetsSnapshot>;
  syncAppPresets(
    payload: AppPresetsSyncPayload,
    expectedRevision: number,
  ): Promise<AppPresetsSyncResult>;
}

export type DesktopVaultSyncScope = 'bootstrap' | 'vault' | 'presets';

export interface DesktopVaultSyncError {
  scope: DesktopVaultSyncScope;
  code?: string;
  message: string;
}

export type DesktopVaultSyncErrorHandler = (error: DesktopVaultSyncError) => void;

export type DesktopVaultBaselineState =
  | 'uninitialized'
  | 'valid'
  | 'conflict_invalidated';

interface LocalBaseSnapshot {
  translation: LlmProfileStore;
  cleaner: LlmConfig;
}

/** 显式的 ASS 自定义预设变更增量（仅记录用户/调用方明确做出的修改）。 */
export interface PendingAssPresetDelta {
  upserts: Map<string, DesktopCustomStylePreset>;
  deletes: Set<string>;
  defaultPresetId: string | null;
  hasDefaultChange: boolean;
}

type NonAssPresetSection = 'promptTemplates' | 'glossaries' | 'cleanerPrompt';

interface BackendPresetsBaseline {
  revision: number;
  customPromptTemplates: SyncedPromptTemplate[];
  glossaries: SyncedGlossaryItem[];
  cleanerCustomPrompt: string | null;
  customStylePresets: DesktopCustomStylePreset[];
  defaultStylePresetId: string | null;
}

interface AssPresetStateLike {
  customPresets?: readonly { id: string; name: string; style: unknown }[];
  defaultPresetId?: string | null;
}

interface BootstrapBaselineCheck {
  migrationOccurred: boolean;
  translationMatchesInitialBase: boolean;
  cleanerMatchesInitialBase: boolean;
}

interface BridgeRuntime {
  bootstrapped: boolean;
  bootstrapPromise: Promise<void> | null;
  vaultReady: boolean;
  vaultCorrupt: boolean;
  vaultRevision: number | null;
  /** 当前 revision 基线状态：未初始化 / 已被权威快照确认 / 冲突或协调失败已作废。 */
  baselineState: DesktopVaultBaselineState;
  /** 是否正在从权威快照重新协调基线；协调期间入队的快照一律视为不可信。 */
  reconciling: boolean;
  /** 每次 revision 冲突/协调完成递增，用于作废旧基线期间入队的完整快照任务。 */
  queueEpoch: number;
  /** 外部配置导入代数：bootstrap 的 loadDesktop 解析后据此判断是否已被显式导入接管。 */
  externalImportGeneration: number;
  /** bootstrap 尚未完成期间发生过外部导入；loadDesktop 返回后不得用旧水合覆盖本地与工作区。 */
  bootstrapExternalImportPending: boolean;
  /** 冷启动（baselineState === 'uninitialized'）期间已入队等待 bootstrap 的写入计数。 */
  pendingColdStartScopes: {
    translation: number;
    cleaner: number;
  };
  /** 冷启动写入者在改写 localStorage 前捕获的编辑前基线（最早一次为准）。 */
  coldStartPreEditBase: {
    translation: LlmProfileStore | null;
    cleaner: LlmConfig | null;
  };
  /** 最近一次 bootstrap 校验结果，供冷启动写入判断远端是否与初始本地基线分歧。 */
  bootstrapBaselineCheck: BootstrapBaselineCheck | null;
  presetsRevision: number;
  /** 最近一次从 Rust 权威预设存储读取或成功写入确认的快照基线。 */
  lastBackendPresetsSnapshot: BackendPresetsBaseline | null;
  /** 尚未同步到后端的显式 ASS 预设变更增量。 */
  pendingAssDelta: PendingAssPresetDelta;
  /** 本地已修改但尚未同步的非 ASS 分节（提示词 / 术语表 / 清理自定义提示词）。 */
  pendingNonAssSections: Set<NonAssPresetSection>;
  vaultQueue: Promise<void>;
  presetsQueue: Promise<void>;
}

function createEmptyPendingAssDelta(): PendingAssPresetDelta {
  return {
    upserts: new Map(),
    deletes: new Set(),
    defaultPresetId: null,
    hasDefaultChange: false,
  };
}

function createRuntime(): BridgeRuntime {
  return {
    bootstrapped: false,
    bootstrapPromise: null,
    vaultReady: false,
    vaultCorrupt: false,
    vaultRevision: null,
    baselineState: 'uninitialized',
    reconciling: false,
    queueEpoch: 0,
    externalImportGeneration: 0,
    bootstrapExternalImportPending: false,
    pendingColdStartScopes: { translation: 0, cleaner: 0 },
    coldStartPreEditBase: { translation: null, cleaner: null },
    bootstrapBaselineCheck: null,
    presetsRevision: 0,
    lastBackendPresetsSnapshot: null,
    pendingAssDelta: createEmptyPendingAssDelta(),
    pendingNonAssSections: new Set(),
    vaultQueue: Promise.resolve(),
    presetsQueue: Promise.resolve(),
  };
}

let runtime = createRuntime();
let injectedIpcClient: DesktopVaultBridgeIpcClient | null = null;
let injectedRuntimeDetector: (() => boolean) | null = null;
let syncErrorHandler: DesktopVaultSyncErrorHandler | null = null;

/** 注入测试用 IPC 客户端（传 null 恢复真实 Tauri 调用）。 */
export function setDesktopVaultBridgeIpcClient(
  client: DesktopVaultBridgeIpcClient | null,
): void {
  injectedIpcClient = client;
}

/** 注入测试用桌面端判定函数（传 null 恢复真实 isTauriRuntime 判定）。 */
export function setDesktopVaultBridgeRuntimeDetector(
  detector: (() => boolean) | null,
): void {
  injectedRuntimeDetector = detector;
}

/** 注册同步错误上报钩子；配置写入失败时通过此钩子通知 UI，而非抛未捕获异常。 */
export function setDesktopVaultSyncErrorHandler(
  handler: DesktopVaultSyncErrorHandler | null,
): void {
  syncErrorHandler = handler;
}

/** 仅在测试中重置运行时状态（revision / 队列 / 启动标记）。 */
export function resetDesktopVaultBridgeState(): void {
  runtime = createRuntime();
}

/** 仅测试使用：同时重置状态与注入项。 */
export function resetDesktopVaultBridgeForTests(): void {
  runtime = createRuntime();
  injectedIpcClient = null;
  injectedRuntimeDetector = null;
  syncErrorHandler = null;
}

function isDesktopMode(): boolean {
  if (injectedRuntimeDetector) {
    try {
      return injectedRuntimeDetector();
    } catch {
      return false;
    }
  }
  try {
    return isTauriRuntime();
  } catch {
    return false;
  }
}

function resolveIpcClient(): DesktopVaultBridgeIpcClient {
  if (injectedIpcClient) return injectedIpcClient;
  return {
    loadDesktop: () => llmVaultLoadDesktop(),
    migrate: (payload) => llmVaultMigrate(payload),
    saveTranslationStore: (activeId, profiles, expectedRevision) =>
      llmVaultSaveTranslationStore(activeId, profiles, expectedRevision),
    saveCleanerConfig: (config, expectedRevision) =>
      llmVaultSaveCleanerConfig(config, expectedRevision),
    clearApiKey: (scope, profileId, expectedRevision) =>
      llmVaultClearApiKey(scope, profileId, expectedRevision),
    appPresetsLoad: () => appPresetsLoad(),
    syncAppPresets: (payload, expectedRevision) => appPresetsSync(payload, expectedRevision),
  };
}

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function readStorageItem(key: string): string | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorageItem(key: string, value: string): void {
  const storage = getStorage();
  if (!storage) return;
  storage.setItem(key, value);
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// ---------------------------------------------------------------------------
// 配置转换
// ---------------------------------------------------------------------------

function toVaultConfig(config: Partial<LlmConfig> | null | undefined): DesktopVaultLlmConfig {
  const raw = config ?? {};
  const providerId =
    typeof raw.providerId === 'string' && raw.providerId.trim()
      ? raw.providerId
      : DEFAULT_PROVIDER_ID;
  const temperature =
    typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)
      ? Math.min(2, Math.max(0, raw.temperature))
      : DEFAULT_TEMPERATURE;
  const maxTokens =
    typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens) && raw.maxTokens >= 0
      ? Math.floor(raw.maxTokens)
      : 0;
  return {
    providerId,
    apiUrl: typeof raw.apiUrl === 'string' ? raw.apiUrl : '',
    // 显式保留空字符串，确保清除 API Key 能真正传播到 Rust 权威 Vault。
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    temperature,
    maxTokens,
    sendSystemPrompt: typeof raw.sendSystemPrompt === 'boolean' ? raw.sendSystemPrompt : true,
    ...(typeof raw.lowLatencyMode === 'boolean'
      ? { lowLatencyMode: raw.lowLatencyMode }
      : {}),
    ...(typeof raw.streamKeepAlive === 'boolean'
      ? { streamKeepAlive: raw.streamKeepAlive }
      : {}),
  };
}

function toLlmConfig(raw: Partial<DesktopVaultLlmConfig> | null | undefined): LlmConfig {
  const config = raw ?? {};
  const base = toVaultConfig({
    providerId: config.providerId as LlmConfig['providerId'],
    apiUrl: config.apiUrl,
    apiKey: config.apiKey,
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    sendSystemPrompt: config.sendSystemPrompt,
    lowLatencyMode: config.lowLatencyMode,
    streamKeepAlive: config.streamKeepAlive,
  });
  return {
    providerId: (base.providerId || DEFAULT_PROVIDER_ID) as LlmConfig['providerId'],
    apiUrl: base.apiUrl || DEFAULT_API_URL,
    apiKey: base.apiKey,
    model: base.model || DEFAULT_MODEL,
    temperature: base.temperature,
    maxTokens: base.maxTokens,
    sendSystemPrompt: base.sendSystemPrompt,
    // 与前端持久化白名单一致：仅在明确开启时写入可选开关字段。
    ...(base.lowLatencyMode === true ? { lowLatencyMode: true } : {}),
    ...(base.streamKeepAlive === true ? { streamKeepAlive: true } : {}),
  };
}

function toVaultProfile(profile: LlmProfile): DesktopVaultLlmProfile {
  return {
    id: typeof profile.id === 'string' ? profile.id : String(profile.id ?? ''),
    name: typeof profile.name === 'string' ? profile.name : '',
    config: toVaultConfig(profile.config),
  };
}

function readLocalProfileStore(): LlmProfileStore {
  const parsedStore = asRecord(parseJson(readStorageItem(LLM_PROFILES_STORAGE_KEY)));
  if (parsedStore && Array.isArray(parsedStore.profiles)) {
    const rawProfiles = parsedStore.profiles;
    const profiles: LlmProfile[] = [];
    rawProfiles.forEach((entry, index) => {
      const record = asRecord(entry);
      if (!record || typeof record.id !== 'string' || !record.id) return;
      profiles.push({
        id: record.id,
        name:
          typeof record.name === 'string' && record.name.trim()
            ? record.name.trim()
            : `配置方案 ${index + 1}`,
        config: toLlmConfig(asRecord(record.config) as Partial<DesktopVaultLlmConfig> | null),
      });
    });
    if (profiles.length > 0) {
      const requestedActive =
        typeof parsedStore.activeProfileId === 'string' ? parsedStore.activeProfileId : '';
      const activeProfileId = profiles.some((profile) => profile.id === requestedActive)
        ? requestedActive
        : profiles[0].id;
      return { activeProfileId, profiles };
    }
  }

  const legacyConfig = asRecord(parseJson(readStorageItem(LLM_CONFIG_STORAGE_KEY)));
  if (legacyConfig) {
    const config = toLlmConfig(legacyConfig as Partial<DesktopVaultLlmConfig>);
    return {
      activeProfileId: 'default-profile',
      profiles: [{ id: 'default-profile', name: '默认配置', config }],
    };
  }

  return {
    activeProfileId: 'default-profile',
    profiles: [
      {
        id: 'default-profile',
        name: '默认配置',
        config: toLlmConfig(null),
      },
    ],
  };
}

function readLocalCleanerConfig(activeProfileConfig?: LlmConfig): LlmConfig {
  const raw = asRecord(parseJson(readStorageItem(CLEANER_LLM_CONFIG_STORAGE_KEY)));
  if (raw) return toLlmConfig(raw as Partial<DesktopVaultLlmConfig>);
  // 与前端 loadCleanerLlmConfig 首次初始化语义一致：克隆当前激活翻译方案（不落盘）。
  if (activeProfileConfig) return { ...activeProfileConfig };
  const store = readLocalProfileStore();
  const active =
    store.profiles.find((profile) => profile.id === store.activeProfileId) ?? store.profiles[0];
  return { ...active.config };
}

interface HydrationOptions {
  skipTranslation?: boolean;
  skipCleaner?: boolean;
}

function areLlmConfigsEqual(a: LlmConfig, b: LlmConfig): boolean {
  return (
    a.providerId === b.providerId &&
    a.apiUrl === b.apiUrl &&
    a.apiKey === b.apiKey &&
    a.model === b.model &&
    a.temperature === b.temperature &&
    a.maxTokens === b.maxTokens &&
    a.sendSystemPrompt === b.sendSystemPrompt &&
    (a.lowLatencyMode === true) === (b.lowLatencyMode === true) &&
    (a.streamKeepAlive === true) === (b.streamKeepAlive === true)
  );
}

function normalizeSnapshotTranslationStore(
  snapshot: DesktopVaultSnapshot,
): LlmProfileStore | null {
  if (
    !Array.isArray(snapshot.translationProfiles) ||
    snapshot.translationProfiles.length === 0
  ) {
    return null;
  }
  const profiles: LlmProfile[] = snapshot.translationProfiles.map((profile, index) => ({
    id: profile.id,
    name:
      typeof profile.name === 'string' && profile.name.trim()
        ? profile.name.trim()
        : `配置方案 ${index + 1}`,
    config: toLlmConfig(profile.config),
  }));
  const requestedActive = snapshot.activeTranslationProfileId;
  const activeProfileId = profiles.some((profile) => profile.id === requestedActive)
    ? requestedActive
    : profiles[0].id;
  return { activeProfileId, profiles };
}

function cloneProfileStore(store: LlmProfileStore): LlmProfileStore {
  return {
    activeProfileId: store.activeProfileId,
    profiles: store.profiles.map((profile, index) => ({
      id: profile.id,
      name:
        typeof profile.name === 'string' && profile.name.trim()
          ? profile.name.trim()
          : `配置方案 ${index + 1}`,
      config: toLlmConfig(profile.config),
    })),
  };
}

function captureLocalBase(): LocalBaseSnapshot {
  const translation = readLocalProfileStore();
  const activeProfile =
    translation.profiles.find((profile) => profile.id === translation.activeProfileId) ??
    translation.profiles[0];
  const cleaner = readLocalCleanerConfig(activeProfile?.config);
  return { translation, cleaner };
}

function doesSnapshotTranslationMatchLocal(
  snapshot: DesktopVaultSnapshot,
  localStore: LlmProfileStore,
): boolean {
  const remoteStore = normalizeSnapshotTranslationStore(snapshot);
  if (!remoteStore) return false;
  if (remoteStore.activeProfileId !== localStore.activeProfileId) return false;
  if (remoteStore.profiles.length !== localStore.profiles.length) return false;
  return remoteStore.profiles.every((remoteProfile, index) => {
    const localProfile = localStore.profiles[index];
    return (
      remoteProfile.id === localProfile.id &&
      remoteProfile.name === localProfile.name &&
      areLlmConfigsEqual(remoteProfile.config, localProfile.config)
    );
  });
}

function doesSnapshotCleanerMatchLocal(
  snapshot: DesktopVaultSnapshot,
  localCleaner: LlmConfig,
): boolean {
  return areLlmConfigsEqual(toLlmConfig(snapshot.cleanerConfig), toLlmConfig(localCleaner));
}

function toVaultSnapshotHydration(
  snapshot: DesktopVaultSnapshot,
  options: HydrationOptions = {},
): void {
  const store = normalizeSnapshotTranslationStore(snapshot);
  if (!store) return;
  if (!options.skipTranslation) {
    const activeProfile =
      store.profiles.find((profile) => profile.id === store.activeProfileId) ??
      store.profiles[0];
    writeStorageItem(LLM_PROFILES_STORAGE_KEY, JSON.stringify(store));
    writeStorageItem(LLM_CONFIG_STORAGE_KEY, JSON.stringify(activeProfile.config));
  }
  if (!options.skipCleaner) {
    writeStorageItem(
      CLEANER_LLM_CONFIG_STORAGE_KEY,
      JSON.stringify(toLlmConfig(snapshot.cleanerConfig)),
    );
  }
}

function hydrateLocalCacheFromSnapshot(
  snapshot: DesktopVaultSnapshot,
  options?: HydrationOptions,
): void {
  try {
    toVaultSnapshotHydration(snapshot, options);
  } catch {
    reportSyncError('vault', {
      code: 'hydrationFailed',
      message: '从桌面端权威 Vault 水合本地缓存失败',
    });
  }
}

function dispatchConfigImportedFromVault(reason: 'bootstrap' | 'reconcile'): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    const event =
      typeof CustomEvent === 'function'
        ? new CustomEvent(CONFIG_IMPORTED_EVENT, {
            detail: { source: DESKTOP_VAULT_CONFIG_EVENT_SOURCE, reason },
          })
        : new Event(CONFIG_IMPORTED_EVENT);
    window.dispatchEvent(event);
  } catch {
    // 忽略不支持事件派发的运行环境
  }
}

/** 判断 config-imported 事件是否由桌面端 Vault 水合/协调自身触发，避免重入循环。 */
export function isDesktopVaultHydrationEvent(event: Event | null | undefined): boolean {
  if (!event) return false;
  const detail = (event as CustomEvent<unknown>).detail;
  const record = asRecord(detail);
  return record?.source === DESKTOP_VAULT_CONFIG_EVENT_SOURCE;
}

// ---------------------------------------------------------------------------
// 预设同步数据采集
// ---------------------------------------------------------------------------

interface BuiltinPromptEntry {
  id: string;
  name: string;
  description: string;
  content: string;
}

const builtinPromptById = new Map<string, BuiltinPromptEntry>(
  (
    builtinPresets as {
      translationPromptPresets: BuiltinPromptEntry[];
    }
  ).translationPromptPresets.map((preset) => [preset.id, preset]),
);

function collectCustomPromptTemplates(): SyncedPromptTemplate[] {
  const parsed = parseJson(readStorageItem(PROMPT_TEMPLATES_STORAGE_KEY));
  const container = asRecord(parsed);
  const rawList = Array.isArray(parsed)
    ? parsed
    : container && Array.isArray(container.templates)
      ? container.templates
      : null;
  if (!rawList) return [];

  const result: SyncedPromptTemplate[] = [];
  for (const entry of rawList) {
    const record = asRecord(entry);
    if (!record || typeof record.id !== 'string' || !record.id.trim()) continue;
    const id = record.id.trim();
    const builtin = builtinPromptById.get(id);
    const name = typeof record.name === 'string' ? record.name : builtin?.name ?? id;
    const description =
      typeof record.description === 'string'
        ? record.description
        : builtin?.description ?? '';
    const content =
      typeof record.content === 'string' ? record.content : builtin?.content ?? '';
    const isBuiltIn =
      typeof record.isBuiltIn === 'boolean' ? record.isBuiltIn : Boolean(builtin);
    if (isBuiltIn && builtin) {
      const unchanged =
        content === builtin.content &&
        name === builtin.name &&
        description === builtin.description;
      if (unchanged) continue;
    }
    result.push({ id, name, description, content });
  }
  return result;
}

function collectGlossaries(): SyncedGlossaryItem[] {
  const parsed = parseJson(readStorageItem(GLOSSARIES_STORAGE_KEY));
  if (parsed === null) return [];
  const container = asRecord(parsed);
  const rawList = Array.isArray(parsed)
    ? parsed
    : container && Array.isArray(container.glossaries)
      ? container.glossaries
      : [];
  const result: SyncedGlossaryItem[] = [];
  for (const entry of rawList) {
    const record = asRecord(entry);
    if (!record || typeof record.id !== 'string' || !record.id) continue;
    result.push({
      id: record.id,
      name: typeof record.name === 'string' ? record.name : record.id,
      content: typeof record.content === 'string' ? record.content : '',
    });
  }
  return result;
}

function collectCleanerCustomPrompt(): string | null {
  const raw = readStorageItem(AI_REVIEW_PROMPT_STORAGE_KEY);
  if (raw === null) return null;
  return raw.trim().length > 0 ? raw : null;
}

function clonePromptTemplates(
  list: readonly SyncedPromptTemplate[],
): SyncedPromptTemplate[] {
  return list.map((item) => ({
    id: item.id,
    name: item.name,
    description: item.description,
    content: item.content,
  }));
}

function cloneGlossaries(list: readonly SyncedGlossaryItem[]): SyncedGlossaryItem[] {
  return list.map((item) => ({
    id: item.id,
    name: item.name,
    content: item.content,
  }));
}

function cloneCustomStylePreset(preset: {
  id: string;
  name: string;
  style: unknown;
}): DesktopCustomStylePreset {
  return {
    id: preset.id,
    name: preset.name,
    style: structuredClone(preset.style) as DesktopAssStylePreset,
  };
}

function cloneCustomStylePresets(
  list: readonly { id: string; name: string; style: unknown }[],
): DesktopCustomStylePreset[] {
  return list.map(cloneCustomStylePreset);
}

function readLocalAssPresetState(): {
  customStylePresets: DesktopCustomStylePreset[];
  defaultStylePresetId: string | null;
} {
  const snapshot = loadAssSettingsSnapshot();
  return {
    customStylePresets: cloneCustomStylePresets(snapshot?.customPresets ?? []),
    defaultStylePresetId: snapshot?.defaultPresetId ?? null,
  };
}

function collectAppPresetsPayload(): AppPresetsSyncPayload {
  const localAss = readLocalAssPresetState();
  return {
    customPromptTemplates: collectCustomPromptTemplates(),
    glossaries: collectGlossaries(),
    cleanerCustomPrompt: collectCleanerCustomPrompt(),
    // 新版多套自定义方案写入 customStylePresets；旧单槽位固定提交 null。
    customAssStyle: null,
    customStylePresets: localAss.customStylePresets,
    defaultStylePresetId: localAss.defaultStylePresetId,
  };
}

function areAssStylesEqual(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function buildAssPresetDelta(
  prev: AssPresetStateLike,
  next: AssPresetStateLike,
): PendingAssPresetDelta {
  const delta = createEmptyPendingAssDelta();
  const prevList = prev.customPresets ?? [];
  const nextList = next.customPresets ?? [];
  const prevById = new Map(prevList.map((preset) => [preset.id, preset]));
  const nextById = new Map(nextList.map((preset) => [preset.id, preset]));
  for (const [id, preset] of nextById) {
    const old = prevById.get(id);
    if (!old || old.name !== preset.name || !areAssStylesEqual(old.style, preset.style)) {
      delta.upserts.set(id, cloneCustomStylePreset(preset));
      delta.deletes.delete(id);
    }
  }
  for (const id of prevById.keys()) {
    if (!nextById.has(id)) {
      delta.deletes.add(id);
      delta.upserts.delete(id);
    }
  }
  const prevDefault = prev.defaultPresetId ?? null;
  const nextDefault = next.defaultPresetId ?? null;
  if (prevDefault !== nextDefault) {
    delta.hasDefaultChange = true;
    delta.defaultPresetId = nextDefault;
  }
  return delta;
}

function mergeAssDeltaInto(
  target: PendingAssPresetDelta,
  incoming: PendingAssPresetDelta,
): void {
  for (const [id, preset] of incoming.upserts) {
    target.upserts.set(id, preset);
    target.deletes.delete(id);
  }
  for (const id of incoming.deletes) {
    target.deletes.add(id);
    target.upserts.delete(id);
  }
  if (incoming.hasDefaultChange) {
    target.hasDefaultChange = true;
    target.defaultPresetId = incoming.defaultPresetId;
  }
}

/** 将较早失败/未提交的增量合并回当前队列，较新的本地待同步变更优先。 */
function mergeOlderAssDeltaInto(
  target: PendingAssPresetDelta,
  older: PendingAssPresetDelta,
): void {
  for (const [id, preset] of older.upserts) {
    if (target.upserts.has(id) || target.deletes.has(id)) continue;
    target.upserts.set(id, preset);
  }
  for (const id of older.deletes) {
    if (target.upserts.has(id) || target.deletes.has(id)) continue;
    target.deletes.add(id);
  }
  if (older.hasDefaultChange && !target.hasDefaultChange) {
    target.hasDefaultChange = true;
    target.defaultPresetId = older.defaultPresetId;
  }
}

function cloneAssDelta(delta: PendingAssPresetDelta): PendingAssPresetDelta {
  return {
    upserts: new Map(
      Array.from(delta.upserts, ([id, preset]) => [id, cloneCustomStylePreset(preset)]),
    ),
    deletes: new Set(delta.deletes),
    defaultPresetId: delta.defaultPresetId,
    hasDefaultChange: delta.hasDefaultChange,
  };
}

function isAssDeltaEmpty(delta: PendingAssPresetDelta): boolean {
  return delta.upserts.size === 0 && delta.deletes.size === 0 && !delta.hasDefaultChange;
}

/**
 * 记录一次明确的 ASS 预设变更（prev -> next），供后续同步在权威后端基线上重放。
 * 绝不通过全量并集复活被 MCP 删除的方案。
 */
export function recordPendingAssPresetDelta(
  prev: AssPresetStateLike,
  next: AssPresetStateLike,
): void {
  mergeAssDeltaInto(runtime.pendingAssDelta, buildAssPresetDelta(prev, next));
}

function applyPendingAssDelta(
  baseCustomPresets: readonly { id: string; name: string; style: unknown }[],
  baseDefaultPresetId: string | null | undefined,
  delta: PendingAssPresetDelta,
): { customStylePresets: DesktopCustomStylePreset[]; defaultStylePresetId: string | null } {
  const result = baseCustomPresets
    .filter((preset) => !delta.deletes.has(preset.id))
    .map(cloneCustomStylePreset);
  for (const [id, preset] of delta.upserts) {
    if (delta.deletes.has(id)) continue;
    const cloned = cloneCustomStylePreset(preset);
    const index = result.findIndex((entry) => entry.id === id);
    if (index >= 0) result[index] = cloned;
    else result.push(cloned);
  }
  let defaultStylePresetId = delta.hasDefaultChange
    ? delta.defaultPresetId
    : baseDefaultPresetId ?? null;
  if (defaultStylePresetId !== null && delta.deletes.has(defaultStylePresetId)) {
    defaultStylePresetId = null;
  }
  return { customStylePresets: result, defaultStylePresetId };
}

function normalizeBackendPresetsBaseline(
  snapshot: AppPresetsSnapshot | null | undefined,
  fallbackRevision = runtime.presetsRevision,
): BackendPresetsBaseline {
  const rawRevision =
    snapshot && typeof snapshot.revision === 'number' ? snapshot.revision : NaN;
  const revision = Number.isFinite(rawRevision)
    ? Math.max(0, Math.trunc(rawRevision))
    : Math.max(0, Math.trunc(fallbackRevision));
  const customStylePresets = Array.isArray(snapshot?.customStylePresets)
    ? cloneCustomStylePresets(snapshot.customStylePresets)
    : [];
  const customPromptTemplates = Array.isArray(snapshot?.customPromptTemplates)
    ? clonePromptTemplates(snapshot.customPromptTemplates)
    : [];
  const glossaries = Array.isArray(snapshot?.glossaries)
    ? cloneGlossaries(snapshot.glossaries)
    : [];
  const cleanerCustomPrompt =
    typeof snapshot?.cleanerCustomPrompt === 'string' ? snapshot.cleanerCustomPrompt : null;
  const rawDefault = snapshot?.defaultStylePresetId;
  const defaultStylePresetId =
    typeof rawDefault === 'string' && rawDefault.length > 0 ? rawDefault : null;
  return {
    revision,
    customPromptTemplates,
    glossaries,
    cleanerCustomPrompt,
    customStylePresets,
    defaultStylePresetId,
  };
}

function isBackendPresetsFreshEmpty(baseline: BackendPresetsBaseline): boolean {
  return (
    baseline.revision === 0 &&
    baseline.customStylePresets.length === 0 &&
    baseline.customPromptTemplates.length === 0 &&
    baseline.glossaries.length === 0 &&
    baseline.cleanerCustomPrompt === null &&
    baseline.defaultStylePresetId === null
  );
}

function hasLocalPresetsDataToMigrate(): boolean {
  const localAss = readLocalAssPresetState();
  if (localAss.customStylePresets.length > 0 || localAss.defaultStylePresetId !== null) {
    return true;
  }
  if (collectCustomPromptTemplates().length > 0) return true;
  if (collectGlossaries().length > 0) return true;
  if (collectCleanerCustomPrompt() !== null) return true;
  return false;
}

interface ApplyPresetsSnapshotOptions {
  /** 后端 revision=0 且尚无任何自定义方案时，保留本地旧预设等待首次迁移同步。 */
  preserveLocalWhenEmptyAtZero?: boolean;
  fallbackRevision?: number;
}

function applyPresetsSnapshotFromBackend(
  snapshot: AppPresetsSnapshot,
  options: ApplyPresetsSnapshotOptions = {},
): void {
  const baseline = normalizeBackendPresetsBaseline(snapshot, options.fallbackRevision);
  runtime.presetsRevision = baseline.revision;
  runtime.lastBackendPresetsSnapshot = baseline;
  const hasBackendAssData =
    baseline.revision > 0 ||
    baseline.customStylePresets.length > 0 ||
    baseline.defaultStylePresetId !== null;
  if (!hasBackendAssData && options.preserveLocalWhenEmptyAtZero) {
    return;
  }
  const merged = applyPendingAssDelta(
    baseline.customStylePresets,
    baseline.defaultStylePresetId,
    runtime.pendingAssDelta,
  );
  hydrateAssPresetsFromBackend(merged.customStylePresets, merged.defaultStylePresetId);
}

// ---------------------------------------------------------------------------
// 错误与日志（绝不包含明文凭据）
// ---------------------------------------------------------------------------

interface ParsedErrorInfo {
  code?: string;
  currentRevision?: number;
  rawMessage: string;
}

/**
 * 允许出现在日志与 UI 错误回调中的固定错误码与固定文案。
 * 任何不在白名单中的 code / message 一律降级为 unknown，绝不透传原始错误文本。
 */
const SAFE_SYNC_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  io: '桌面端 Vault 读写失败',
  serialization: '桌面端 Vault 数据序列化失败',
  corrupt: '桌面端 Vault 数据已损坏',
  notMigrated: '桌面端 Vault 尚未完成迁移',
  revisionConflict: '桌面端 Vault 版本冲突，已以权威快照重新同步',
  profileNotFound: '指定的模型方案不存在',
  missingApiKey: '指定方案缺少 API Key',
  invalidInput: '提交的桌面端 Vault 配置无效',
  durabilityUnconfirmed: '桌面端 Vault 写入持久化尚未确认',
  hydrationFailed: '从桌面端权威 Vault 水合本地缓存失败',
});

const UNKNOWN_SYNC_ERROR_CODE = 'unknown';
const UNKNOWN_SYNC_ERROR_MESSAGE = '桌面端同步发生未知错误';

function parseErrorInfo(error: unknown): ParsedErrorInfo {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : undefined;
    const currentRevision =
      typeof record.currentRevision === 'number' && Number.isFinite(record.currentRevision)
        ? record.currentRevision
        : typeof record.current_revision === 'number' && Number.isFinite(record.current_revision)
          ? record.current_revision
          : undefined;
    const rawMessage = typeof record.message === 'string' ? record.message : '';
    return { code, currentRevision, rawMessage };
  }
  return { rawMessage: typeof error === 'string' ? error : '' };
}

function isRevisionConflictError(error: unknown): boolean {
  const info = parseErrorInfo(error);
  if (info.code === 'revisionConflict' || info.code === 'REVISION_CONFLICT') return true;
  return (
    info.code === undefined &&
    /revision/i.test(info.rawMessage) &&
    /conflict/i.test(info.rawMessage)
  );
}

function toSafeSyncError(scope: DesktopVaultSyncScope, error: unknown): DesktopVaultSyncError {
  const info = parseErrorInfo(error);
  const rawCode = info.code;
  if (
    rawCode &&
    Object.prototype.hasOwnProperty.call(SAFE_SYNC_ERROR_MESSAGES, rawCode)
  ) {
    return {
      scope,
      code: rawCode,
      message: SAFE_SYNC_ERROR_MESSAGES[rawCode],
    };
  }
  return {
    scope,
    code: UNKNOWN_SYNC_ERROR_CODE,
    message: UNKNOWN_SYNC_ERROR_MESSAGE,
  };
}

function reportSyncError(scope: DesktopVaultSyncScope, error: unknown): void {
  const payload = toSafeSyncError(scope, error);
  if (syncErrorHandler) {
    try {
      syncErrorHandler(payload);
    } catch {
      // 忽略错误上报钩子自身异常
    }
  }
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(
      `[desktop-vault] ${payload.scope} 同步失败（${payload.code}）：${payload.message}`,
    );
  }
}

function reportCorruptVault(): void {
  const payload: DesktopVaultSyncError = {
    scope: 'bootstrap',
    code: 'corrupt',
    message: CORRUPT_VAULT_WARNING,
  };
  if (syncErrorHandler) {
    try {
      syncErrorHandler(payload);
    } catch {
      // ignore
    }
  }
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(`[desktop-vault] ${CORRUPT_VAULT_WARNING}`);
  }
}

// ---------------------------------------------------------------------------
// 运行时队列
// ---------------------------------------------------------------------------

type VaultWriteScope = 'translation' | 'cleaner';

function isColdStartBaselineConfirmed(
  scope: VaultWriteScope,
  enqueuedImportGeneration: number,
): boolean {
  if (enqueuedImportGeneration !== runtime.externalImportGeneration) {
    return false;
  }
  const check = runtime.bootstrapBaselineCheck;
  if (!check) return false;
  if (check.migrationOccurred) return true;
  return scope === 'translation'
    ? check.translationMatchesInitialBase
    : check.cleanerMatchesInitialBase;
}

function enqueueVaultTask(
  scope: VaultWriteScope,
  enqueuedEpoch: number,
  enqueuedBaselineState: DesktopVaultBaselineState,
  enqueuedImportGeneration: number,
  executeWrite: (
    expectedRevision: number,
    ipc: DesktopVaultBridgeIpcClient,
  ) => Promise<DesktopVaultSnapshot>,
): Promise<void> {
  if (enqueuedBaselineState === 'uninitialized') {
    runtime.pendingColdStartScopes[scope] += 1;
  }
  const next = runtime.vaultQueue
    .then(async () => {
      if (
        enqueuedBaselineState === 'conflict_invalidated' ||
        enqueuedEpoch !== runtime.queueEpoch
      ) {
        // 快照入队于冲突作废/协调中状态或旧 epoch：可做只读恢复以修复 UI/缓存，
        // 但绝不能用该旧快照调用写入 IPC，否则会把冲突前/恢复前的旧 Key 写回权威 Vault。
        if (
          runtime.baselineState !== 'valid' &&
          !runtime.reconciling &&
          !runtime.vaultCorrupt &&
          runtime.bootstrapped
        ) {
          await reconcileAuthoritativeVault(resolveIpcClient());
        }
        reportSyncError('vault', { code: 'revisionConflict' });
        return;
      }

      const ready = await ensureVaultReadyForWrite();
      if (!ready) return;
      if (enqueuedEpoch !== runtime.queueEpoch) {
        reportSyncError('vault', { code: 'revisionConflict' });
        return;
      }
      if (
        enqueuedBaselineState === 'uninitialized' &&
        !isColdStartBaselineConfirmed(scope, enqueuedImportGeneration)
      ) {
        // 冷启动期间远端权威 Vault 与初始本地基线发生分歧（或被外部导入接管）：
        // 绝不盲目用启动前的旧快照覆盖权威远端快照。
        reportSyncError('vault', { code: 'revisionConflict' });
        return;
      }
      const expectedRevision = runtime.vaultRevision;
      if (expectedRevision === null) return;
      const ipc = resolveIpcClient();
      try {
        const confirmed = await executeWrite(expectedRevision, ipc);
        applyConfirmedSnapshot(confirmed);
      } catch (error) {
        await handleVaultWriteError(error, ipc);
      }
    })
    .catch((error) => {
      reportSyncError('vault', error);
    })
    .finally(() => {
      if (enqueuedBaselineState === 'uninitialized') {
        runtime.pendingColdStartScopes[scope] = Math.max(
          0,
          runtime.pendingColdStartScopes[scope] - 1,
        );
      }
    });
  runtime.vaultQueue = next;
  return next;
}

function enqueuePresetsTask(task: () => Promise<void>): Promise<void> {
  const result = runtime.presetsQueue.then(() => task());
  runtime.presetsQueue = result.then(
    () => undefined,
    (error) => {
      reportSyncError('presets', error);
    },
  );
  return result;
}

function applyConfirmedSnapshot(snapshot: DesktopVaultSnapshot): void {
  if (snapshot.health === 'corrupt') {
    runtime.vaultCorrupt = true;
    runtime.vaultReady = false;
    runtime.baselineState = 'conflict_invalidated';
    runtime.vaultRevision = null;
    reportCorruptVault();
    return;
  }
  runtime.vaultCorrupt = false;
  if (typeof snapshot.revision === 'number' && Number.isFinite(snapshot.revision)) {
    runtime.vaultRevision = snapshot.revision;
    runtime.baselineState = 'valid';
  }
  runtime.reconciling = false;
  runtime.vaultReady = snapshot.health === 'ready' && snapshot.migrated;
}

function invalidateVaultBaseline(): void {
  runtime.baselineState = 'conflict_invalidated';
  runtime.reconciling = false;
  runtime.vaultReady = false;
  runtime.vaultRevision = null;
  runtime.queueEpoch += 1;
}

async function reconcileAuthoritativeVault(
  ipc: DesktopVaultBridgeIpcClient,
): Promise<void> {
  runtime.baselineState = 'conflict_invalidated';
  runtime.reconciling = true;
  try {
    const snapshot = await ipc.loadDesktop();
    if (snapshot.health === 'corrupt') {
      runtime.vaultCorrupt = true;
      runtime.vaultReady = false;
      runtime.baselineState = 'conflict_invalidated';
      runtime.reconciling = false;
      runtime.vaultRevision = null;
      runtime.queueEpoch += 1;
      reportCorruptVault();
      return;
    }
    if (snapshot.health === 'ready' && snapshot.migrated) {
      runtime.vaultCorrupt = false;
      runtime.vaultReady = true;
      runtime.baselineState = 'valid';
      runtime.reconciling = false;
      runtime.vaultRevision = snapshot.revision;
      // 新权威快照落地后再递增一次 epoch：协调期间基于旧缓存入队的快照也必须作废。
      runtime.queueEpoch += 1;
      hydrateLocalCacheFromSnapshot(snapshot);
      dispatchConfigImportedFromVault('reconcile');
      return;
    }
    runtime.vaultCorrupt = false;
    runtime.vaultRevision = snapshot.revision;
    runtime.baselineState = 'valid';
    runtime.reconciling = false;
    runtime.queueEpoch += 1;
    runtime.vaultReady = false;
  } catch (error) {
    // 协调失败：无法确认权威 revision，必须让已入队的旧快照全部作废，且禁止再用旧 revision 提交。
    invalidateVaultBaseline();
    reportSyncError('vault', error);
  }
}

async function handleVaultWriteError(
  error: unknown,
  ipc: DesktopVaultBridgeIpcClient,
): Promise<void> {
  if (isRevisionConflictError(error)) {
    // 冲突发生瞬间立即作废当前基线并递增 epoch，随后协调期间/恢复前入队的快照都不会被信任。
    runtime.baselineState = 'conflict_invalidated';
    runtime.reconciling = true;
    runtime.queueEpoch += 1;
    reportSyncError('vault', { code: 'revisionConflict' });
    await reconcileAuthoritativeVault(ipc);
    return;
  }
  reportSyncError('vault', error);
}

async function ensureVaultReadyForWrite(): Promise<boolean> {
  if (!runtime.bootstrapped) {
    if (!runtime.bootstrapPromise) {
      await bootstrapDesktopVaultAndPresets();
    } else {
      await runtime.bootstrapPromise;
    }
  }
  if (runtime.baselineState !== 'valid' || runtime.vaultRevision === null) {
    if (runtime.bootstrapped && !runtime.vaultCorrupt) {
      await reconcileAuthoritativeVault(resolveIpcClient());
    }
  }
  return (
    runtime.vaultReady &&
    !runtime.vaultCorrupt &&
    runtime.baselineState === 'valid' &&
    runtime.vaultRevision !== null
  );
}

// ---------------------------------------------------------------------------
// 对外 API
// ---------------------------------------------------------------------------

async function runBootstrap(): Promise<void> {
  const ipc = resolveIpcClient();
  const importGenerationAtStart = runtime.externalImportGeneration;
  const importOccurredDuringBootstrap = () =>
    runtime.bootstrapExternalImportPending ||
    runtime.externalImportGeneration !== importGenerationAtStart;
  const capturedLocalBase = captureLocalBase();
  const initialLocalBase: LocalBaseSnapshot = {
    translation: runtime.coldStartPreEditBase.translation ?? capturedLocalBase.translation,
    cleaner: runtime.coldStartPreEditBase.cleaner ?? capturedLocalBase.cleaner,
  };
  runtime.coldStartPreEditBase = { translation: null, cleaner: null };
  try {
    const snapshot = await ipc.loadDesktop();
    if (snapshot.health === 'corrupt') {
      runtime.vaultCorrupt = true;
      runtime.vaultReady = false;
      runtime.baselineState = 'conflict_invalidated';
      runtime.reconciling = false;
      runtime.vaultRevision = null;
      runtime.bootstrapBaselineCheck = null;
      reportCorruptVault();
    } else if (snapshot.health === 'ready' && snapshot.migrated) {
      const translationMatchesInitialBase = doesSnapshotTranslationMatchLocal(
        snapshot,
        initialLocalBase.translation,
      );
      const cleanerMatchesInitialBase = doesSnapshotCleanerMatchLocal(
        snapshot,
        initialLocalBase.cleaner,
      );
      runtime.vaultCorrupt = false;
      runtime.vaultReady = true;
      runtime.baselineState = 'valid';
      runtime.reconciling = false;
      runtime.vaultRevision = snapshot.revision;
      runtime.bootstrapBaselineCheck = {
        migrationOccurred: false,
        translationMatchesInitialBase,
        cleanerMatchesInitialBase,
      };
      if (!importOccurredDuringBootstrap()) {
        const skipTranslation =
          translationMatchesInitialBase && runtime.pendingColdStartScopes.translation > 0;
        const skipCleaner =
          cleanerMatchesInitialBase && runtime.pendingColdStartScopes.cleaner > 0;
        if (!skipTranslation || !skipCleaner) {
          hydrateLocalCacheFromSnapshot(snapshot, { skipTranslation, skipCleaner });
          dispatchConfigImportedFromVault('bootstrap');
        }
      }
      // 若 loadDesktop 在途期间已接受显式外部导入：这里只记录权威 revision/health，
      // 绝不覆盖本地缓存与工作区；等待中的导入任务会基于该 revision 提交 C。
    } else {
      runtime.vaultCorrupt = false;
      const store = readLocalProfileStore();
      const activeProfile =
        store.profiles.find((profile) => profile.id === store.activeProfileId) ??
        store.profiles[0];
      const cleanerConfig = readLocalCleanerConfig(activeProfile?.config);
      const payload: VaultMigrationPayload = {
        activeTranslationProfileId: store.activeProfileId,
        translationProfiles: store.profiles.map(toVaultProfile),
        cleanerConfig: toVaultConfig(cleanerConfig),
      };
      const confirmed = await ipc.migrate(payload);
      if (confirmed.health === 'corrupt') {
        runtime.vaultCorrupt = true;
        runtime.vaultReady = false;
        runtime.baselineState = 'conflict_invalidated';
        runtime.reconciling = false;
        runtime.vaultRevision = null;
        runtime.bootstrapBaselineCheck = null;
        reportCorruptVault();
      } else {
        runtime.vaultCorrupt = false;
        runtime.vaultRevision = confirmed.revision;
        runtime.baselineState = confirmed.migrated ? 'valid' : 'conflict_invalidated';
        runtime.reconciling = false;
        runtime.vaultReady = confirmed.migrated;
        runtime.bootstrapBaselineCheck = confirmed.migrated
          ? {
              migrationOccurred: true,
              translationMatchesInitialBase: true,
              cleanerMatchesInitialBase: true,
            }
          : null;
      }
    }
  } catch (error) {
    runtime.vaultReady = false;
    runtime.baselineState = 'conflict_invalidated';
    runtime.reconciling = false;
    runtime.vaultRevision = null;
    runtime.bootstrapBaselineCheck = null;
    reportSyncError('bootstrap', error);
  }

  if (!importOccurredDuringBootstrap()) {
    let refreshSucceeded = true;
    try {
      await refreshAppPresetsFromBackendTask();
    } catch {
      // 队列已统一上报错误；读取后端失败时绝不回退到盲目全量覆盖。
      refreshSucceeded = false;
    }
    if (refreshSucceeded && !importOccurredDuringBootstrap()) {
      const baseline = runtime.lastBackendPresetsSnapshot;
      const hasPendingChanges =
        !isAssDeltaEmpty(runtime.pendingAssDelta) ||
        runtime.pendingNonAssSections.size > 0;
      let shouldSync = false;
      let syncLocalAss = false;
      let markAllNonAssDirty = false;
      if (baseline === null) {
        // 旧注入客户端缺少 appPresetsLoad：保留旧版全量迁移行为。
        shouldSync = true;
        markAllNonAssDirty = true;
      } else if (
        isBackendPresetsFreshEmpty(baseline) &&
        hasLocalPresetsDataToMigrate()
      ) {
        shouldSync = true;
        syncLocalAss = true;
        markAllNonAssDirty = true;
      } else if (hasPendingChanges) {
        shouldSync = true;
      }
      if (shouldSync) {
        if (markAllNonAssDirty) {
          runtime.pendingNonAssSections.add('promptTemplates');
          runtime.pendingNonAssSections.add('glossaries');
          runtime.pendingNonAssSections.add('cleanerPrompt');
        }
        try {
          await enqueuePresetsTask(() =>
            runAppPresetsSync({ source: 'all', syncLocalAss }),
          );
        } catch {
          // 队列已统一上报错误
        }
      }
    }
  }
}

/** 桌面端启动时一次性引导：加载/水合或迁移权威 Vault，并同步初始预设。 */
export function bootstrapDesktopVaultAndPresets(): Promise<void> {
  if (!isDesktopMode()) return Promise.resolve();
  if (runtime.bootstrapPromise) return runtime.bootstrapPromise;
  const promise = runBootstrap().finally(() => {
    runtime.bootstrapped = true;
    runtime.bootstrapExternalImportPending = false;
    runtime.coldStartPreEditBase = { translation: null, cleaner: null };
  });
  runtime.bootstrapPromise = promise;
  return promise;
}

/** 串行同步翻译页模型方案到 Rust 权威 Vault。 */
export function syncTranslationStoreToVault(
  store: LlmProfileStore,
  preEditBase?: LlmProfileStore,
): Promise<void> {
  if (!isDesktopMode()) return Promise.resolve();
  const enqueuedEpoch = runtime.queueEpoch;
  const enqueuedBaselineState: DesktopVaultBaselineState = runtime.reconciling
    ? 'conflict_invalidated'
    : runtime.baselineState;
  const enqueuedImportGeneration = runtime.externalImportGeneration;
  if (
    enqueuedBaselineState === 'uninitialized' &&
    !runtime.bootstrapPromise &&
    preEditBase &&
    Array.isArray(preEditBase.profiles) &&
    preEditBase.profiles.length > 0 &&
    runtime.coldStartPreEditBase.translation === null
  ) {
    runtime.coldStartPreEditBase.translation = cloneProfileStore(preEditBase);
  }
  const snapshot: LlmProfileStore = {
    activeProfileId: store.activeProfileId,
    profiles: store.profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      config: { ...profile.config },
    })),
  };
  return enqueueVaultTask(
    'translation',
    enqueuedEpoch,
    enqueuedBaselineState,
    enqueuedImportGeneration,
    (expectedRevision, ipc) =>
      ipc.saveTranslationStore(
        snapshot.activeProfileId,
        snapshot.profiles.map(toVaultProfile),
        expectedRevision,
      ),
  );
}

/** 串行同步清理页 AI 审阅独立配置到 Rust 权威 Vault。 */
export function syncCleanerConfigToVault(
  config: LlmConfig,
  preEditBase?: LlmConfig,
): Promise<void> {
  if (!isDesktopMode()) return Promise.resolve();
  const enqueuedEpoch = runtime.queueEpoch;
  const enqueuedBaselineState: DesktopVaultBaselineState = runtime.reconciling
    ? 'conflict_invalidated'
    : runtime.baselineState;
  const enqueuedImportGeneration = runtime.externalImportGeneration;
  if (
    enqueuedBaselineState === 'uninitialized' &&
    !runtime.bootstrapPromise &&
    preEditBase &&
    runtime.coldStartPreEditBase.cleaner === null
  ) {
    runtime.coldStartPreEditBase.cleaner = toLlmConfig(preEditBase);
  }
  const payloadConfig = toVaultConfig(config);
  return enqueueVaultTask(
    'cleaner',
    enqueuedEpoch,
    enqueuedBaselineState,
    enqueuedImportGeneration,
    (expectedRevision, ipc) => ipc.saveCleanerConfig(payloadConfig, expectedRevision),
  );
}

interface CapturedPresetDelta {
  ass: PendingAssPresetDelta;
  nonAssSections: Set<NonAssPresetSection>;
}

function capturePendingPresetDelta(source: 'ass' | 'all'): CapturedPresetDelta {
  const captured: CapturedPresetDelta = {
    ass: cloneAssDelta(runtime.pendingAssDelta),
    nonAssSections: new Set(),
  };
  runtime.pendingAssDelta = createEmptyPendingAssDelta();
  if (source === 'all') {
    for (const section of runtime.pendingNonAssSections) {
      captured.nonAssSections.add(section);
    }
    runtime.pendingNonAssSections.clear();
  }
  return captured;
}

function restorePresetDelta(
  ass: PendingAssPresetDelta,
  nonAssSections: ReadonlySet<NonAssPresetSection>,
): void {
  mergeOlderAssDeltaInto(runtime.pendingAssDelta, ass);
  for (const section of nonAssSections) {
    runtime.pendingNonAssSections.add(section);
  }
}

function buildPresetsSyncPayload(
  baseline: BackendPresetsBaseline | null,
  assDelta: PendingAssPresetDelta,
  nonAssSections: ReadonlySet<NonAssPresetSection>,
  source: 'ass' | 'all',
): AppPresetsSyncPayload {
  if (baseline === null) {
    return collectAppPresetsPayload();
  }
  const merged = applyPendingAssDelta(
    baseline.customStylePresets,
    baseline.defaultStylePresetId,
    assDelta,
  );
  const hasDirtySection = (section: NonAssPresetSection) =>
    source === 'all' && nonAssSections.has(section);
  return {
    customPromptTemplates: hasDirtySection('promptTemplates')
      ? collectCustomPromptTemplates()
      : clonePromptTemplates(baseline.customPromptTemplates),
    glossaries: hasDirtySection('glossaries')
      ? collectGlossaries()
      : cloneGlossaries(baseline.glossaries),
    cleanerCustomPrompt: hasDirtySection('cleanerPrompt')
      ? collectCleanerCustomPrompt()
      : baseline.cleanerCustomPrompt,
    // 新版多套自定义方案写入 customStylePresets；旧单槽位固定提交 null。
    customAssStyle: null,
    customStylePresets: merged.customStylePresets,
    defaultStylePresetId: merged.defaultStylePresetId,
  };
}

interface RunPresetsSyncOptions {
  source: 'ass' | 'all';
  /** 将当前本地 ASS 快照相对后端基线的差异作为显式增量提交（首次迁移/配置导入）。 */
  syncLocalAss: boolean;
}

async function runAppPresetsSync(options: RunPresetsSyncOptions): Promise<void> {
  const ipc = resolveIpcClient();
  const captured = capturePendingPresetDelta(options.source);
  const nonAssSections = captured.nonAssSections;
  let hasRealBackendBaseline = runtime.lastBackendPresetsSnapshot !== null;
  try {
    if (runtime.lastBackendPresetsSnapshot === null && typeof ipc.appPresetsLoad === 'function') {
      const loaded = await ipc.appPresetsLoad();
      const loadedBaseline = normalizeBackendPresetsBaseline(loaded);
      runtime.lastBackendPresetsSnapshot = loadedBaseline;
      runtime.presetsRevision = loadedBaseline.revision;
      hasRealBackendBaseline = true;
    }
  } catch (error) {
    restorePresetDelta(captured.ass, nonAssSections);
    throw error;
  }

  let baseline = runtime.lastBackendPresetsSnapshot;
  let attempt = 0;
  while (true) {
    const explicitAssDelta = cloneAssDelta(captured.ass);
    let effectiveAssDelta = explicitAssDelta;
    // 首次迁移可在“真正空白的 revision === 0 后端”上提交完整本地 ASS 列表；
    // 冲突重载后的权威基线上只允许重放显式增量，绝不重放陈旧本地全量列表。
    const allowLocalMigration =
      attempt === 0 &&
      baseline !== null &&
      (options.syncLocalAss || isBackendPresetsFreshEmpty(baseline));
    if (allowLocalMigration && baseline !== null) {
      const localAss = readLocalAssPresetState();
      const localDelta = buildAssPresetDelta(
        {
          customPresets: baseline.customStylePresets,
          defaultPresetId: baseline.defaultStylePresetId,
        },
        {
          customPresets: localAss.customStylePresets,
          defaultPresetId: localAss.defaultStylePresetId,
        },
      );
      // 以本地快照的完整顺序为主，显式增量仅补齐尚未反映到本地快照中的旧变更。
      mergeOlderAssDeltaInto(localDelta, explicitAssDelta);
      effectiveAssDelta = localDelta;
    }
    const payload = buildPresetsSyncPayload(
      baseline,
      effectiveAssDelta,
      nonAssSections,
      options.source,
    );
    const expectedRevision = baseline ? baseline.revision : runtime.presetsRevision;
    try {
      const confirmed = await ipc.syncAppPresets(payload, expectedRevision);
      const revision =
        typeof confirmed === 'number'
          ? confirmed
          : confirmed && typeof confirmed.revision === 'number'
            ? confirmed.revision
            : expectedRevision;
      const committedBaseline: BackendPresetsBaseline = {
        revision,
        customPromptTemplates: clonePromptTemplates(payload.customPromptTemplates),
        glossaries: cloneGlossaries(payload.glossaries),
        cleanerCustomPrompt: payload.cleanerCustomPrompt,
        customStylePresets: cloneCustomStylePresets(payload.customStylePresets ?? []),
        defaultStylePresetId: payload.defaultStylePresetId ?? null,
      };
      runtime.lastBackendPresetsSnapshot = committedBaseline;
      runtime.presetsRevision = revision;
      if (hasRealBackendBaseline) {
        const latestAss = applyPendingAssDelta(
          committedBaseline.customStylePresets,
          committedBaseline.defaultStylePresetId,
          runtime.pendingAssDelta,
        );
        hydrateAssPresetsFromBackend(
          latestAss.customStylePresets,
          latestAss.defaultStylePresetId,
        );
      }
      return;
    } catch (error) {
      if (
        !isRevisionConflictError(error) ||
        attempt >= 1 ||
        typeof ipc.appPresetsLoad !== 'function'
      ) {
        restorePresetDelta(captured.ass, nonAssSections);
        throw error;
      }
      attempt += 1;
      try {
        const fresh = await ipc.appPresetsLoad();
        const freshBaseline = normalizeBackendPresetsBaseline(
          fresh,
          parseErrorInfo(error).currentRevision,
        );
        baseline = freshBaseline;
        runtime.lastBackendPresetsSnapshot = freshBaseline;
        runtime.presetsRevision = freshBaseline.revision;
      } catch (reloadError) {
        restorePresetDelta(captured.ass, nonAssSections);
        // 冲突后重载失败：当前基线已确认过期，绝不能供后续重试继续提交。
        runtime.lastBackendPresetsSnapshot = null;
        throw reloadError;
      }
    }
  }
}

function refreshAppPresetsFromBackendTask(): Promise<void> {
  return enqueuePresetsTask(async () => {
    const ipc = resolveIpcClient();
    if (typeof ipc.appPresetsLoad !== 'function') return;
    const snapshot = await ipc.appPresetsLoad();
    applyPresetsSnapshotFromBackend(snapshot, { preserveLocalWhenEmptyAtZero: true });
  });
}

/**
 * 从 Rust 权威预设存储读取最新自定义方案与默认预设并水合到本地缓存。
 * 旧注入客户端缺少 appPresetsLoad 时保持兼容：不水合也不推进 revision。
 */
export function refreshAppPresetsFromBackend(): Promise<void> {
  if (!isDesktopMode()) return Promise.resolve();
  return refreshAppPresetsFromBackendTask().catch(() => {});
}

export interface SyncAppPresetsOptions {
  /** 'ass' 仅提交 ASS 变更并保留后端非 ASS 分节；默认 'all' 同时提交本地非 ASS 分节。 */
  source?: 'ass' | 'all';
}

function enqueueAppPresetsSync(
  options: SyncAppPresetsOptions & { syncLocalAss?: boolean } = {},
): Promise<void> {
  if (!isDesktopMode()) return Promise.resolve();
  const source = options.source ?? 'all';
  if (source === 'all') {
    runtime.pendingNonAssSections.add('promptTemplates');
    runtime.pendingNonAssSections.add('glossaries');
    runtime.pendingNonAssSections.add('cleanerPrompt');
  }
  return enqueuePresetsTask(() =>
    runAppPresetsSync({
      source,
      syncLocalAss: options.syncLocalAss === true,
    }),
  );
}

/** 串行同步非敏感预设（自定义提示词 / 术语表 / 清理自定义提示词 / 自定义 ASS 样式）到 Rust。 */
export function syncAppPresetsToBackend(options?: SyncAppPresetsOptions): Promise<void> {
  if (!isDesktopMode()) return Promise.resolve();
  return enqueueAppPresetsSync(options).catch(() => {});
}

/**
 * 安装配置导入同步监听：外部配置导入（非桌面 Vault 水合）后把 localStorage 新状态重新推送到权威存储。
 * 返回卸载函数。
 */
export function startDesktopVaultConfigSync(): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onConfigImported = (event: Event) => {
    // 桌面端 Vault 水合/协调自身派发的事件已写入本地缓存，绝不能再反向写回权威存储。
    if (isDesktopVaultHydrationEvent(event)) return;
    void resyncLocalConfigToDesktopVault();
  };
  window.addEventListener(CONFIG_IMPORTED_EVENT, onConfigImported);
  return () => {
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener(CONFIG_IMPORTED_EVENT, onConfigImported);
    }
  };
}

/** 将当前 localStorage 中的全部可同步配置重新推送到桌面端权威存储（供外部配置导入后调用）。 */
export function resyncLocalConfigToDesktopVault(): Promise<void> {
  if (!isDesktopMode()) return Promise.resolve();
  // 显式外部导入必须被 bootstrap 感知：若 loadDesktop 仍在途，稍后返回的旧权威快照只记录
  // revision/health，不得水合覆盖本地已导入的 C 与工作区状态。
  runtime.externalImportGeneration += 1;
  if (!runtime.bootstrapped) {
    runtime.bootstrapExternalImportPending = true;
  }
  const run = async (): Promise<void> => {
    if (!runtime.bootstrapped) {
      await bootstrapDesktopVaultAndPresets();
    }
    const store = readLocalProfileStore();
    const activeProfile =
      store.profiles.find((profile) => profile.id === store.activeProfileId) ??
      store.profiles[0];
    const cleaner = readLocalCleanerConfig(activeProfile?.config);
    await Promise.all([
      syncTranslationStoreToVault(store),
      syncCleanerConfigToVault(cleaner),
      enqueueAppPresetsSync({ source: 'all', syncLocalAss: true }).catch(() => {}),
    ]);
  };
  return run();
}

/** 暴露只读状态给测试/诊断使用。 */
export function getDesktopVaultBridgeRevisionState(): {
  vaultRevision: number | null;
  presetsRevision: number;
  vaultReady: boolean;
  vaultCorrupt: boolean;
  baselineState: DesktopVaultBaselineState;
  baselineValid: boolean;
  queueEpoch: number;
} {
  return {
    vaultRevision: runtime.vaultRevision,
    presetsRevision: runtime.presetsRevision,
    vaultReady: runtime.vaultReady,
    vaultCorrupt: runtime.vaultCorrupt,
    baselineState: runtime.baselineState,
    baselineValid: runtime.baselineState === 'valid',
    queueEpoch: runtime.queueEpoch,
  };
}
