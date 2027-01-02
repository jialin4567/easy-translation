import {
  syncCleanerConfigToVault,
  syncTranslationStoreToVault,
} from './desktopVaultBridge';

export type LlmProviderId =
  | 'deepseek'
  | 'openrouter'
  | 'gemini'
  | 'openai'
  | 'siliconflow'
  | 'ollama'
  | 'lmstudio'
  | 'custom';

export interface LlmProviderPreset {
  id: LlmProviderId;
  label: string;
  shortLabel: string;
  apiUrl: string;
  defaultModel: string;
  requiresApiKey: boolean;
  note: string;
}

export interface LlmConfig {
  providerId: LlmProviderId;
  apiUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  /** 单次响应最大输出 tokens；0 表示不限制（使用服务商默认） */
  maxTokens: number;
  /** 是否以 system 角色发送系统提示词；关闭时会合并进首条 user 消息（兼容 Gemma 等模型） */
  sendSystemPrompt: boolean;
  /** 低延迟模式：向 OpenAI 兼容端点附带 reasoning_effort=low，尽量减少深度思考耗时（默认 false） */
  lowLatencyMode?: boolean;
  /** SSE 流式保活：请求携带 stream: true，边收分片边保持长连接，收齐后统一解析（默认 false） */
  streamKeepAlive?: boolean;
}

export interface LlmProfile {
  id: string;
  name: string;
  config: LlmConfig;
}

export interface LlmProfileStore {
  activeProfileId: string;
  profiles: LlmProfile[];
}

export const LLM_PROVIDER_PRESETS: readonly LlmProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    shortLabel: 'DeepSeek',
    apiUrl: 'https://api.deepseek.com/v1/chat/completions',
    defaultModel: 'deepseek-chat',
    requiresApiKey: true,
    note: '由桌面端统一发起请求，可在全局代理设置中切换直连、系统代理或自定义代理',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    shortLabel: 'OpenRouter',
    apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
    defaultModel: 'google/gemini-2.5-flash',
    requiresApiKey: true,
    note: '由桌面端统一发起请求，可在全局代理设置中切换直连、系统代理或自定义代理',
  },
  {
    id: 'gemini',
    label: 'Google Gemini (OpenAI 兼容)',
    shortLabel: 'Gemini',
    apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    defaultModel: 'gemini-2.5-flash',
    requiresApiKey: true,
    note: '使用 Gemini OpenAI 兼容端点，由桌面端统一发起请求并遵循全局代理设置',
  },
  {
    id: 'openai',
    label: 'OpenAI 官方',
    shortLabel: 'OpenAI',
    apiUrl: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    requiresApiKey: true,
    note: '由桌面端统一发起请求，可在全局代理设置中切换直连、系统代理或自定义代理',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    shortLabel: '硅基流动',
    apiUrl: 'https://api.siliconflow.cn/v1/chat/completions',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    requiresApiKey: true,
    note: '由桌面端统一发起请求，可在全局代理设置中切换直连、系统代理或自定义代理',
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    shortLabel: 'Ollama',
    apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    defaultModel: 'qwen2.5:14b',
    requiresApiKey: false,
    note: '本地模型由桌面端统一发起请求，遵循全局代理设置；建议设置最大输出 tokens 2048-4096',
  },
  {
    id: 'lmstudio',
    label: '本地 LM Studio',
    shortLabel: 'LM Studio',
    apiUrl: 'http://127.0.0.1:1234/v1/chat/completions',
    defaultModel: 'local-model',
    requiresApiKey: false,
    note: '本地模型由桌面端统一发起请求，遵循全局代理设置；建议按需设置最大输出 tokens',
  },
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容中转站',
    shortLabel: '自定义',
    apiUrl: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    requiresApiKey: true,
    note: '由桌面端统一发起请求，可在全局代理设置中配置自定义代理地址与凭据',
  },
] as const;

export const LLM_CONFIG_STORAGE_KEY = 'subtitle_pipeline_llm_config_v1';
export const LLM_PROFILES_STORAGE_KEY = 'subtitle_pipeline_llm_profiles_v1';
/** 清理页 AI 审阅独立配置：与翻译页多方案完全解耦，仅共享连接信息时可手动互通。 */
export const CLEANER_LLM_CONFIG_STORAGE_KEY = 'subtitle_pipeline_cleaner_llm_config_v1';
/** 外部（跨页面）更新翻译页方案后通知已挂载工作区热刷新。 */
export const LLM_PROFILES_EXTERNAL_UPDATE_EVENT = 'subtitle_pipeline:llm-profiles-external-update';

export function getProviderPreset(id: LlmProviderId): LlmProviderPreset {
  return LLM_PROVIDER_PRESETS.find((p) => p.id === id) ?? LLM_PROVIDER_PRESETS[0];
}

export function createDefaultLlmConfig(providerId: LlmProviderId = 'deepseek'): LlmConfig {
  const preset = getProviderPreset(providerId);
  return {
    providerId: preset.id,
    apiUrl: preset.apiUrl,
    apiKey: '',
    model: preset.defaultModel,
    temperature: 0.3,
    maxTokens: 0,
    sendSystemPrompt: true,
  };
}

export function createDefaultLlmProfileStore(): LlmProfileStore {
  const defaultProfile: LlmProfile = {
    id: 'default-profile',
    name: '默认配置',
    config: createDefaultLlmConfig('deepseek'),
  };
  return {
    activeProfileId: defaultProfile.id,
    profiles: [defaultProfile],
  };
}

export function sanitizeLlmConfig(raw: Partial<LlmConfig> | undefined, fallback: LlmConfig): LlmConfig {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const providerId: LlmProviderId = LLM_PROVIDER_PRESETS.some((p) => p.id === raw.providerId)
    ? (raw.providerId as LlmProviderId)
    : fallback.providerId;
  const temp =
    typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)
      ? Math.min(2, Math.max(0, raw.temperature))
      : fallback.temperature;
  const maxTokens =
    typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens) && raw.maxTokens >= 0
      ? Math.floor(raw.maxTokens)
      : fallback.maxTokens;
  const sendSystemPrompt =
    typeof raw.sendSystemPrompt === 'boolean' ? raw.sendSystemPrompt : fallback.sendSystemPrompt;
  const lowLatencyMode =
    typeof raw.lowLatencyMode === 'boolean' ? raw.lowLatencyMode : fallback.lowLatencyMode;
  const streamKeepAlive =
    typeof raw.streamKeepAlive === 'boolean' ? raw.streamKeepAlive : fallback.streamKeepAlive;

  return {
    providerId,
    apiUrl: typeof raw.apiUrl === 'string' && raw.apiUrl.trim() ? raw.apiUrl : fallback.apiUrl,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model : fallback.model,
    temperature: temp,
    maxTokens,
    sendSystemPrompt,
    // 可选字段：仅在明确开启时写入，保持旧配置对象形状完全兼容。
    ...(lowLatencyMode === true ? { lowLatencyMode: true } : {}),
    ...(streamKeepAlive === true ? { streamKeepAlive: true } : {}),
  };
}

/**
 * 规范化用户填写的 OpenAI 兼容接口地址：
 * 如果用户只填了基础 URL（如 https://example.com/v1），可自动补齐 /chat/completions；
 * 如果已以 /chat/completions 或 /responses 结尾，则原样保留。
 */
export function normalizeLlmApiUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  const withoutTrailing = trimmed.replace(/\/+$/, '');
  if (withoutTrailing.endsWith('/chat/completions') || withoutTrailing.endsWith('/responses')) {
    return withoutTrailing;
  }
  if (/\/v1$/i.test(withoutTrailing) || /\/v1beta\/openai$/i.test(withoutTrailing)) {
    return `${withoutTrailing}/chat/completions`;
  }
  return withoutTrailing;
}

export function loadLlmProfileStore(): LlmProfileStore {
  const fallbackStore = createDefaultLlmProfileStore();
  if (typeof window === 'undefined') return fallbackStore;

  try {
    const rawProfiles = window.localStorage.getItem(LLM_PROFILES_STORAGE_KEY);
    if (rawProfiles) {
      const parsed = JSON.parse(rawProfiles) as Partial<LlmProfileStore>;
      if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
        const defaultCfg = createDefaultLlmConfig();
        const sanitizedProfiles: LlmProfile[] = parsed.profiles
          .filter((p): p is LlmProfile => Boolean(p && typeof p === 'object' && typeof p.id === 'string'))
          .map((p, idx) => ({
            id: p.id,
            name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : `配置方案 ${idx + 1}`,
            config: sanitizeLlmConfig(p.config, defaultCfg),
          }));

        if (sanitizedProfiles.length > 0) {
          const activeId = sanitizedProfiles.some((p) => p.id === parsed.activeProfileId)
            ? (parsed.activeProfileId as string)
            : sanitizedProfiles[0].id;
          return { activeProfileId: activeId, profiles: sanitizedProfiles };
        }
      }
    }

    // 兼容旧版单配置键自动迁移
    const legacyRaw = window.localStorage.getItem(LLM_CONFIG_STORAGE_KEY);
    if (legacyRaw) {
      const legacyParsed = JSON.parse(legacyRaw) as Partial<LlmConfig>;
      const migrated: LlmProfileStore = {
        activeProfileId: 'default-profile',
        profiles: [
          {
            id: 'default-profile',
            name: '默认配置',
            config: sanitizeLlmConfig(legacyParsed, createDefaultLlmConfig()),
          },
        ],
      };
      return migrated;
    }
  } catch {
    // ignore
  }

  return fallbackStore;
}

export function saveLlmProfileStore(store: LlmProfileStore): void {
  if (typeof window === 'undefined') return;
  const preEditBase = loadLlmProfileStore();
  // 只持久化白名单字段：旧版遗留字段或运行时附加的代理凭据绝不落入模型方案。
  const defaultConfig = createDefaultLlmConfig();
  const sanitizedStore: LlmProfileStore = {
    activeProfileId: store.activeProfileId,
    profiles: store.profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      config: sanitizeLlmConfig(profile.config, defaultConfig),
    })),
  };
  try {
    window.localStorage.setItem(LLM_PROFILES_STORAGE_KEY, JSON.stringify(sanitizedStore));
    const active = getActiveLlmProfile(sanitizedStore);
    window.localStorage.setItem(LLM_CONFIG_STORAGE_KEY, JSON.stringify(active.config));
  } catch {
    // ignore storage quota errors
  }
  // 桌面端非阻塞串行同步到 Rust 权威 Vault；浏览器模式下为空操作。
  void syncTranslationStoreToVault(sanitizedStore, preEditBase);
}

export function getActiveLlmProfile(store: LlmProfileStore): LlmProfile {
  return store.profiles.find((p) => p.id === store.activeProfileId) ?? store.profiles[0];
}

export function loadLlmConfig(): LlmConfig {
  const store = loadLlmProfileStore();
  return getActiveLlmProfile(store).config;
}

export function saveLlmConfig(config: LlmConfig): void {
  if (typeof window === 'undefined') return;
  const store = loadLlmProfileStore();
  const nextStore: LlmProfileStore = {
    ...store,
    profiles: store.profiles.map((p) =>
      p.id === store.activeProfileId ? { ...p, config } : p,
    ),
  };
  saveLlmProfileStore(nextStore);
}

export function clearLlmConfig(): LlmConfig {
  const freshStore = createDefaultLlmProfileStore();
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(LLM_CONFIG_STORAGE_KEY);
      window.localStorage.removeItem(LLM_PROFILES_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  return freshStore.profiles[0].config;
}

/**
 * 仅复制服务商连接信息（服务商类型、接口地址、API Key），
 * 严格保留目标配置自身的模型、温度、最大输出与 system 提示词设置；
 * 显式重建字段，确保旧配置中已废弃的连接模式字段不会被展开回写。
 */
export function applyLlmConnectionOnly(
  target: LlmConfig,
  source: Pick<LlmConfig, 'providerId' | 'apiUrl' | 'apiKey'>,
): LlmConfig {
  return {
    providerId: source.providerId,
    apiUrl: source.apiUrl,
    apiKey: source.apiKey,
    model: target.model,
    temperature: target.temperature,
    maxTokens: target.maxTokens,
    sendSystemPrompt: target.sendSystemPrompt,
    ...(target.lowLatencyMode === true ? { lowLatencyMode: true } : {}),
    ...(target.streamKeepAlive === true ? { streamKeepAlive: true } : {}),
  };
}

/**
 * 纯只读：读取清理页已落盘的独立配置。
 * 键不存在（清理页尚未初始化）时返回 null，绝不偷偷写入 localStorage 或克隆翻译页配置。
 * 供导出、导入回滚与「从翻译页套用」前的非空校验使用。
 */
export function readStoredCleanerLlmConfig(): LlmConfig | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(CLEANER_LLM_CONFIG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LlmConfig>;
    return sanitizeLlmConfig(parsed, createDefaultLlmConfig());
  } catch {
    return null;
  }
}

/**
 * 读取清理页 AI 审阅独立配置。
 * 首次升级（该键不存在）时克隆一次翻译页当前激活方案作为初始值，之后彻底解耦。
 */
export function loadCleanerLlmConfig(): LlmConfig {
  if (typeof window === 'undefined') return createDefaultLlmConfig();

  const stored = readStoredCleanerLlmConfig();
  if (stored) return stored;

  const cloned = { ...loadLlmConfig() };
  try {
    window.localStorage.setItem(CLEANER_LLM_CONFIG_STORAGE_KEY, JSON.stringify(cloned));
  } catch {
    // 存储不可用时仅返回内存初始值
  }
  return cloned;
}

/** 仅写入清理页独立配置键，绝不影响翻译页的多方案配置。 */
export function saveCleanerLlmConfig(config: LlmConfig): LlmConfig {
  const preEditBase =
    typeof window !== 'undefined'
      ? (readStoredCleanerLlmConfig() ?? { ...loadLlmConfig() })
      : undefined;
  const normalized = sanitizeLlmConfig(config, createDefaultLlmConfig());
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        CLEANER_LLM_CONFIG_STORAGE_KEY,
        JSON.stringify(normalized),
      );
    } catch {
      // ignore storage quota errors
    }
  }
  // 桌面端非阻塞串行同步到 Rust 权威 Vault；浏览器模式下为空操作。
  void syncCleanerConfigToVault(normalized, preEditBase);
  return normalized;
}

/**
 * 将清理页当前连接信息（中转站地址 / API Key / 服务商类型）
 * 套用到翻译页当前激活方案，保留翻译页原模型与全部采样参数。
 */
export function applyCleanerConnectionToTranslatorActive(source?: LlmConfig): LlmProfileStore {
  const store = loadLlmProfileStore();
  const connection = source ?? loadCleanerLlmConfig();
  const nextStore: LlmProfileStore = {
    ...store,
    profiles: store.profiles.map((profile) =>
      profile.id === store.activeProfileId
        ? { ...profile, config: applyLlmConnectionOnly(profile.config, connection) }
        : profile,
    ),
  };
  saveLlmProfileStore(nextStore);

  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(LLM_PROFILES_EXTERNAL_UPDATE_EVENT));
    }
  } catch {
    // 忽略不支持 CustomEvent 的运行环境
  }

  return nextStore;
}

/**
 * 从翻译页指定方案（缺省为当前激活方案）只同步连接信息到清理页独立配置，
 * 保留清理页原有模型与采样参数。
 */
export function applyTranslatorProfileConnectionToCleaner(profileId?: string): LlmConfig {
  const store = loadLlmProfileStore();
  const source =
    store.profiles.find((profile) => profile.id === (profileId ?? store.activeProfileId)) ??
    getActiveLlmProfile(store);
  const current = loadCleanerLlmConfig();
  return saveCleanerLlmConfig(applyLlmConnectionOnly(current, source.config));
}
