import {
  CLEANER_LLM_CONFIG_STORAGE_KEY,
  getActiveLlmProfile,
  getProviderPreset,
  LLM_CONFIG_STORAGE_KEY,
  LLM_PROFILES_STORAGE_KEY,
  LLM_PROVIDER_PRESETS,
  LlmConfig,
  LlmProfile,
  LlmProfileStore,
  LlmProviderId,
  loadLlmProfileStore,
  normalizeLlmApiUrl,
  readStoredCleanerLlmConfig,
} from '@/lib/llm/configStore';
import {
  CLEANER_INTERJECTIONS_STORAGE_KEY,
  CLEANER_PREFS_STORAGE_KEY,
  CLEANER_SYMBOLS_STORAGE_KEY,
  CleanerPreferencesSnapshot,
  loadCleanerPreferences,
  normalizeCleanerPreferences,
} from '@/modules/cleaner/cleanerPrefs';
import { createCleanOptions } from '@/modules/cleaner/presets';
import {
  CASING_NAMES_STORAGE_KEY,
  loadCustomCasingNames,
} from '@/modules/cleaner/changeCasingEngine';
import {
  flattenReplaceGroupRules,
  loadReplaceRuleGroups,
  loadReplaceRules,
  migrateLegacyReplaceRules,
  REPLACE_RULE_GROUPS_STORAGE_KEY,
  REPLACE_RULE_GROUPS_VERSION,
  REPLACE_RULES_STORAGE_KEY,
  REPLACE_RULES_VERSION,
  ReplaceRule,
  ReplaceRuleGroup,
  sanitizeReplaceRuleGroups,
  sanitizeReplaceRules,
} from '@/modules/cleaner/replaceEngine';
import {
  ASS_PRESETS,
  ASS_SETTINGS_STORAGE_KEY,
  AssLyricConfig,
  AssPresetId,
  AssStyleConfig,
  createDefaultAssConfig,
  loadAssSettingsSnapshot,
  normalizeAssSettings,
} from '@/modules/ass-converter/presets';
import {
  createDefaultGlossaryStore,
  createDefaultPromptTemplateStore,
  GLOSSARIES_STORAGE_KEY,
  GlossaryProfile,
  GlossaryStore,
  loadGlossaryStore,
  loadPromptTemplateStore,
  PROMPT_TEMPLATES_STORAGE_KEY,
  PromptTemplate,
  PromptTemplateStore,
  saveGlossaryStore,
  savePromptTemplateStore,
} from '@/modules/translator/promptPresets';
import {
  DEFAULT_TRANSLATOR_PREFERENCES,
  loadTranslatorPreferences,
  sanitizeTranslatorPreferences,
  TRANSLATOR_PREFS_STORAGE_KEY,
  TranslatorExportMode,
  TranslatorPreferences,
} from '@/modules/translator/resumeStore';

export const CONFIG_SCHEMA_VERSION = 1 as const;
export const CONFIG_FILE_APP_ID = 'subtitle-pipeline' as const;
export const CONFIG_IMPORTED_EVENT = 'subtitle_pipeline:config-imported';
export const CONFIG_FILE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_PROFILES = 50;
const MAX_PROMPT_TEMPLATES = 100;
const MAX_GLOSSARIES = 100;

export interface CleanerConfigSection {
  preferences: CleanerPreferencesSnapshot;
  customInterjections: string[];
  customSymbols: string[];
  /** 批量查找替换规则（可选：旧版备份没有该字段时保持向后兼容） */
  replaceRules?: ReplaceRule[];
  /** 分组化批量替换规则（可选：缺失时回退到旧版平铺规则并迁移） */
  replaceRuleGroups?: ReplaceRuleGroup[];
  /** 自定义大小写专有名词词表原始文本（可选：旧版备份缺失时保留本机设置） */
  casingNames?: string;
  /** 清理页 AI 审阅独立 LLM 配置（可选：旧版备份缺失时保留本机设置） */
  llmConfig?: LlmConfig;
}

export interface TranslatorConfigSection {
  llmProfiles: LlmProfileStore;
  promptTemplates: PromptTemplateStore;
  glossaries: GlossaryStore;
  preferences: TranslatorPreferences;
}

export interface AssConfigSection {
  activePreset: AssPresetId;
  style: AssStyleConfig;
  lyric: AssLyricConfig;
}

export interface PersonalConfigV1 {
  schemaVersion: typeof CONFIG_SCHEMA_VERSION;
  app: typeof CONFIG_FILE_APP_ID;
  exportedAt: string;
  cleaner: CleanerConfigSection;
  translator: TranslatorConfigSection;
  ass: AssConfigSection;
}

export interface CollectPersonalConfigOptions {
  /** 默认 false：强制清空所有方案的 API Key，避免配置备份泄露密钥 */
  includeApiKeys?: boolean;
}

export interface ApplyPersonalConfigResult {
  preservedApiKeyCount: number;
  requiresApiKeyEntryCount: number;
  profileCount: number;
  promptTemplateCount: number;
  glossaryCount: number;
}

export interface MergeProfilesResult {
  store: LlmProfileStore;
  preservedApiKeyCount: number;
  /** 因服务商/端点不一致或同名歧义而未能复用，需要用户重新填写 Key 的方案名称 */
  requiresApiKeyEntryNames: string[];
}

export type ParsePersonalConfigResult =
  | { ok: true; config: PersonalConfigV1 }
  | { ok: false; error: string };

class ConfigValidationError extends Error {}

function fail(message: string): never {
  throw new ConfigValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label}结构无效。`);
  return value;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') fail(`${label}必须是字符串。`);
  return value;
}

function requireNonEmptyString(value: unknown, label: string): string {
  const text = requireString(value, label).trim();
  if (!text) fail(`${label}不能为空。`);
  return text;
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') fail(`${label}必须是布尔值。`);
  return value;
}

function requireFiniteNumber(
  value: unknown,
  label: string,
  min: number,
  max: number,
  integer = false,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${label}必须是有效数字。`);
  }
  if (value < min || value > max) {
    fail(`${label}必须在 ${min} ~ ${max} 范围内（当前为 ${value}）。`);
  }
  if (integer && !Number.isInteger(value)) {
    fail(`${label}必须是整数。`);
  }
  return value;
}

function requireStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) fail(`${label}必须是字符串数组。`);
  return value.map((item, index) => requireString(item, `${label}第 ${index + 1} 项`).trim()).filter(Boolean);
}

function requireHexColor(value: unknown, label: string): string {
  const text = requireString(value, label);
  if (!/^#[0-9a-fA-F]{6}$/.test(text)) fail(`${label}必须是 #RRGGBB 格式的十六进制颜色。`);
  return text;
}

function assertUniqueIds(items: ReadonlyArray<{ id: string }>, label: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) fail(`${label}中存在重复 id「${item.id}」。`);
    seen.add(item.id);
  }
}

function defaultCleanerSection(): CleanerConfigSection {
  const preferences =
    normalizeCleanerPreferences({
      basePreset: 'standard',
      options: createCleanOptions('standard'),
      lyricReorderEnabled: true,
      lyricMarker: '♪',
      lyricAnPosition: 'none',
    }) ?? {
      basePreset: 'standard' as const,
      options: createCleanOptions('standard'),
      lyricReorderEnabled: true,
      lyricMarker: '♪',
      lyricAnPosition: 'none',
    };

  return {
    preferences,
    customInterjections: [...preferences.options.interjections],
    customSymbols: [...preferences.options.customSymbols],
  };
}

function defaultAssSection(): AssConfigSection {
  const base = createDefaultAssConfig('default');
  return {
    activePreset: 'default',
    style: base.style,
    lyric: base.lyric,
  };
}

/** 深拷贝并清空所有方案的 API Key（不修改原对象）。 */
export function stripApiKeysFromProfileStore(store: LlmProfileStore): LlmProfileStore {
  return {
    activeProfileId: store.activeProfileId,
    profiles: store.profiles.map((profile) => ({
      ...profile,
      config: { ...profile.config, apiKey: '' },
    })),
  };
}

/** 收集当前浏览器中的个人配置；默认强制脱敏全部 API Key。 */
export function collectPersonalConfig(
  options: CollectPersonalConfigOptions = {},
): PersonalConfigV1 {
  const includeApiKeys = options.includeApiKeys === true;
  const cleanerPrefs = loadCleanerPreferences() ?? defaultCleanerSection().preferences;
  // 纯只读：导出绝不能因为清理页尚未初始化而偷偷克隆并写入翻译页配置；
  // 未初始化时直接省略可选字段，避免导出凭空生成一份默认清理页配置。
  const cleanerLlmConfig = readStoredCleanerLlmConfig();

  const profiles = loadLlmProfileStore();
  const llmProfiles = includeApiKeys ? profiles : stripApiKeysFromProfileStore(profiles);

  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    app: CONFIG_FILE_APP_ID,
    exportedAt: new Date().toISOString(),
    cleaner: {
      // 自定义词表 / 符号表以 preferences.options 为唯一权威源，避免两份数据不一致。
      preferences: cleanerPrefs,
      customInterjections: [...cleanerPrefs.options.interjections],
      customSymbols: [...cleanerPrefs.options.customSymbols],
      replaceRules: loadReplaceRules(),
      replaceRuleGroups: loadReplaceRuleGroups(),
      casingNames: loadCustomCasingNames(),
      // 清理页审阅配置独立于翻译页多方案；默认同样强制脱敏 API Key。
      ...(cleanerLlmConfig
        ? {
            llmConfig: includeApiKeys
              ? cleanerLlmConfig
              : { ...cleanerLlmConfig, apiKey: '' },
          }
        : {}),
    },
    translator: {
      llmProfiles,
      promptTemplates: loadPromptTemplateStore(),
      glossaries: loadGlossaryStore(),
      // 返回副本，避免调用方修改配置时污染共享的默认偏好对象。
      preferences: { ...loadTranslatorPreferences(DEFAULT_TRANSLATOR_PREFERENCES) },
    },
    ass: loadAssSettingsSnapshot() ?? defaultAssSection(),
  };
}

export function serializePersonalConfig(config: PersonalConfigV1): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function exportPersonalConfigJson(options: CollectPersonalConfigOptions = {}): string {
  return serializePersonalConfig(collectPersonalConfig(options));
}

function isLlmProviderId(value: unknown): value is LlmProviderId {
  return typeof value === 'string' && LLM_PROVIDER_PRESETS.some((preset) => preset.id === value);
}

function validateLlmConfigStrict(raw: unknown, label: string): LlmConfig {
  const config = requireRecord(raw, `${label}的 config `);
  const providerId = config.providerId;
  if (!isLlmProviderId(providerId)) {
    fail(`${label}的服务商（providerId）不合法：${String(providerId)}。`);
  }
  // 旧版本备份可能附带 connectionMode（proxy/direct），桌面端统一请求通道后忽略该字段，不校验也不回写。

  return {
    providerId,
    apiUrl: requireNonEmptyString(config.apiUrl, `${label}的接口地址 apiUrl`),
    apiKey: requireString(config.apiKey, `${label}的 API Key`),
    model: requireNonEmptyString(config.model, `${label}的模型 model`),
    temperature: requireFiniteNumber(config.temperature, `${label}的 temperature`, 0, 2),
    maxTokens: requireFiniteNumber(config.maxTokens, `${label}的 maxTokens`, 0, 1_000_000, true),
    sendSystemPrompt: requireBoolean(config.sendSystemPrompt, `${label}的 sendSystemPrompt`),
    ...(config.lowLatencyMode === undefined
      ? {}
      : {
          lowLatencyMode: requireBoolean(
            config.lowLatencyMode,
            `${label}的 lowLatencyMode`,
          ),
        }),
    ...(config.streamKeepAlive === undefined
      ? {}
      : {
          streamKeepAlive: requireBoolean(
            config.streamKeepAlive,
            `${label}的 streamKeepAlive`,
          ),
        }),
  };
}

function normalizeLlmProfiles(raw: unknown): LlmProfileStore {
  const section = requireRecord(raw, '「模型方案」配置');
  if (!Array.isArray(section.profiles) || section.profiles.length === 0) {
    fail('「模型方案」至少需要包含 1 个有效方案。');
  }
  if (section.profiles.length > MAX_PROFILES) {
    fail(`「模型方案」最多支持 ${MAX_PROFILES} 个，当前为 ${section.profiles.length} 个。`);
  }

  const profiles: LlmProfile[] = section.profiles.map((item, index) => {
    const profile = requireRecord(item, `第 ${index + 1} 个模型方案`);
    const id = requireNonEmptyString(profile.id, `第 ${index + 1} 个模型方案的 id`);
    const name = requireNonEmptyString(profile.name, `模型方案「${id}」的名称`);
    return {
      id,
      name,
      config: validateLlmConfigStrict(profile.config, `模型方案「${name}」`),
    };
  });

  assertUniqueIds(profiles, '「模型方案」');

  const activeProfileId = requireNonEmptyString(
    section.activeProfileId,
    '「模型方案」的 activeProfileId',
  );
  if (!profiles.some((profile) => profile.id === activeProfileId)) {
    fail(`「模型方案」的 activeProfileId「${activeProfileId}」不存在于方案列表中。`);
  }

  return { activeProfileId, profiles };
}

function normalizePromptTemplates(raw: unknown): PromptTemplateStore {
  const section = requireRecord(raw, '「全局提示词模板」配置');
  if (!Array.isArray(section.templates) || section.templates.length === 0) {
    fail('「全局提示词模板」至少需要包含 1 个模板。');
  }
  if (section.templates.length > MAX_PROMPT_TEMPLATES) {
    fail(`「全局提示词模板」最多支持 ${MAX_PROMPT_TEMPLATES} 个，当前为 ${section.templates.length} 个。`);
  }

  const templates: PromptTemplate[] = section.templates.map((item, index) => {
    const template = requireRecord(item, `第 ${index + 1} 个提示词模板`);
    const id = requireNonEmptyString(template.id, `第 ${index + 1} 个提示词模板的 id`);
    return {
      id,
      name: requireNonEmptyString(template.name, `提示词模板「${id}」的名称`),
      category:
        template.category === undefined
          ? '自定义'
          : requireNonEmptyString(template.category, `提示词模板「${id}」的分类`),
      description:
        template.description === undefined
          ? '导入的翻译提示词'
          : requireString(template.description, `提示词模板「${id}」的描述`),
      content: requireString(template.content, `提示词模板「${id}」的内容`),
      isBuiltIn:
        template.isBuiltIn === undefined
          ? false
          : requireBoolean(template.isBuiltIn, `提示词模板「${id}」的 isBuiltIn`),
    };
  });

  assertUniqueIds(templates, '「全局提示词模板」');

  const activePromptId = requireNonEmptyString(
    section.activePromptId,
    '「全局提示词模板」的 activePromptId',
  );
  if (!templates.some((template) => template.id === activePromptId)) {
    fail(`「全局提示词模板」的 activePromptId「${activePromptId}」不存在于模板列表中。`);
  }

  return { activePromptId, templates };
}

function normalizeGlossaries(raw: unknown): GlossaryStore {
  const section = requireRecord(raw, '「术语表」配置');
  if (!Array.isArray(section.glossaries) || section.glossaries.length === 0) {
    fail('「术语表」至少需要包含 1 个有效术语表。');
  }
  if (section.glossaries.length > MAX_GLOSSARIES) {
    fail(`「术语表」最多支持 ${MAX_GLOSSARIES} 个，当前为 ${section.glossaries.length} 个。`);
  }

  const glossaries: GlossaryProfile[] = section.glossaries.map((item, index) => {
    const glossary = requireRecord(item, `第 ${index + 1} 个术语表`);
    const id = requireNonEmptyString(glossary.id, `第 ${index + 1} 个术语表的 id`);
    return {
      id,
      name: requireNonEmptyString(glossary.name, `术语表「${id}」的名称`),
      content: requireString(glossary.content, `术语表「${id}」的内容`),
    };
  });

  assertUniqueIds(glossaries, '「术语表」');

  const activeGlossaryId = requireNonEmptyString(
    section.activeGlossaryId,
    '「术语表」的 activeGlossaryId',
  );
  if (!glossaries.some((glossary) => glossary.id === activeGlossaryId)) {
    fail(`「术语表」的 activeGlossaryId「${activeGlossaryId}」不存在于术语表列表中。`);
  }

  return {
    enabled: requireBoolean(section.enabled, '「术语表」的 enabled'),
    activeGlossaryId,
    glossaries,
  };
}

function normalizeCleanerSection(raw: unknown): CleanerConfigSection {
  const section = requireRecord(raw, '第 1 页清理配置');
  const rawPrefs = requireRecord(section.preferences, '第 1 页清理偏好');

  const presetIds = ['standard', 'keepLyrics', 'pureDialogue'] as const;
  if (typeof rawPrefs.basePreset !== 'string' || !presetIds.includes(rawPrefs.basePreset as never)) {
    fail('第 1 页清理偏好的 basePreset 不合法。');
  }
  requireBoolean(rawPrefs.lyricReorderEnabled, '第 1 页清理偏好的 lyricReorderEnabled');
  requireNonEmptyString(rawPrefs.lyricMarker, '第 1 页清理偏好的 lyricMarker');

  const rawOptions = requireRecord(rawPrefs.options, '第 1 页清理规则 options');
  const defaultOptions = createCleanOptions('standard');
  for (const [key, defaultValue] of Object.entries(defaultOptions)) {
    if (key === 'customChar') {
      if (rawOptions[key] !== undefined) requireString(rawOptions[key], `清理规则 ${key}`);
      continue;
    }
    if (key === 'interjections' || key === 'customSymbols') {
      if (rawOptions[key] !== undefined) {
        requireStringList(rawOptions[key], `清理规则 ${key}`);
      }
      continue;
    }
    if (typeof defaultValue === 'boolean') {
      requireBoolean(rawOptions[key], `清理规则 ${key}`);
    }
  }

  // 兼容旧备份中单独存放的自定义列表字段，但只做类型校验；
  // 实际生效数据统一以 preferences.options 为唯一权威源。
  if (section.customInterjections !== undefined) {
    requireStringList(section.customInterjections, '自定义感叹词列表');
  }
  if (section.customSymbols !== undefined) {
    requireStringList(section.customSymbols, '自定义符号列表');
  }

  // 批量替换规则为可选字段：旧备份缺失时保持向后兼容，导入时由 sanitize 限流/白名单。
  let replaceRules: ReplaceRule[] | undefined;
  if (section.replaceRules !== undefined) {
    if (!Array.isArray(section.replaceRules)) {
      fail('第 1 页批量替换规则必须是数组。');
    }
    replaceRules = sanitizeReplaceRules(section.replaceRules);
  }

  // 分组化替换规则为可选字段：缺失时由 apply 阶段从旧版平铺规则迁移。
  let replaceRuleGroups: ReplaceRuleGroup[] | undefined;
  if (section.replaceRuleGroups !== undefined) {
    if (!Array.isArray(section.replaceRuleGroups)) {
      fail('第 1 页批量替换规则组必须是数组。');
    }
    replaceRuleGroups = sanitizeReplaceRuleGroups(section.replaceRuleGroups);
  }

  // 自定义大小写词表同样为可选字段：旧备份缺失时不覆盖本机现有词表。
  let casingNames: string | undefined;
  if (section.casingNames !== undefined) {
    casingNames = requireString(section.casingNames, '自定义大小写词表 casingNames');
  }

  // 清理页 AI 审阅 LLM 配置为可选字段：旧备份缺失时不覆盖本机独立配置。
  let llmConfig: LlmConfig | undefined;
  if (section.llmConfig !== undefined) {
    llmConfig = validateLlmConfigStrict(section.llmConfig, '第 1 页清理 AI 审阅 LLM 配置');
  }

  const preferences = normalizeCleanerPreferences(rawPrefs);
  if (!preferences) fail('第 1 页清理偏好无法识别。');

  return {
    preferences,
    customInterjections: [...preferences.options.interjections],
    customSymbols: [...preferences.options.customSymbols],
    replaceRules,
    replaceRuleGroups,
    casingNames,
    llmConfig,
  };
}

function normalizeTranslatorPreferencesStrict(raw: unknown): TranslatorPreferences {
  const prefs = requireRecord(raw, '第 2 页翻译偏好');
  const exportMode = prefs.exportMode;
  if (exportMode !== 'bilingual' && exportMode !== 'targetOnly' && exportMode !== 'both') {
    fail('翻译偏好的 exportMode 必须是 bilingual、targetOnly 或 both。');
  }

  requireString(prefs.sourceLanguage, '翻译偏好的 sourceLanguage');
  requireString(prefs.targetLanguage, '翻译偏好的 targetLanguage');
  requireBoolean(prefs.useCache, '翻译偏好的 useCache');
  requireNonEmptyString(prefs.exportNameTemplate, '翻译偏好的 exportNameTemplate');
  requireString(prefs.postRemoveChars, '翻译偏好的 postRemoveChars');
  // 新字段为可选：旧备份缺失时由 sanitize 回退默认值，存在时严格校验枚举。
  if (prefs.bilingualOrder !== undefined) {
    if (prefs.bilingualOrder !== 'targetFirst' && prefs.bilingualOrder !== 'originalFirst') {
      fail('翻译偏好的 bilingualOrder 必须是 targetFirst 或 originalFirst。');
    }
  }
  if (prefs.stripBilingualForPositioned !== undefined) {
    requireBoolean(prefs.stripBilingualForPositioned, '翻译偏好的 stripBilingualForPositioned');
  }
  if (prefs.positionedTagScope !== undefined) {
    if (prefs.positionedTagScope !== 'all' && prefs.positionedTagScope !== 'an8Only') {
      fail('翻译偏好的 positionedTagScope 必须是 all 或 an8Only。');
    }
  }
  if (prefs.positionedLineKeep !== undefined) {
    if (prefs.positionedLineKeep !== 'target' && prefs.positionedLineKeep !== 'original') {
      fail('翻译偏好的 positionedLineKeep 必须是 target 或 original。');
    }
  }
  if (prefs.glossary !== undefined) requireString(prefs.glossary, '翻译偏好的 glossary');
  if (prefs.systemPrompt !== undefined) {
    requireString(prefs.systemPrompt, '翻译偏好的 systemPrompt');
  }

  const batchSize = requireFiniteNumber(prefs.batchSize, '翻译偏好的 batchSize', 1, 100, true);
  const contextLines = requireFiniteNumber(
    prefs.contextLines,
    '翻译偏好的 contextLines',
    0,
    10,
    true,
  );
  const concurrency = requireFiniteNumber(
    prefs.concurrency,
    '翻译偏好的 concurrency',
    1,
    5,
    true,
  );

  return sanitizeTranslatorPreferences(
    {
      ...prefs,
      exportMode: exportMode as TranslatorExportMode,
      batchSize,
      contextLines,
      concurrency,
    } as Partial<TranslatorPreferences>,
    DEFAULT_TRANSLATOR_PREFERENCES,
  );
}

function validateAssLineStyle(raw: unknown, label: string): void {
  const style = requireRecord(raw, label);
  requireNonEmptyString(style.font, `${label}的 font`);
  requireFiniteNumber(style.fontSize, `${label}的 fontSize`, 1, 1000);
  requireHexColor(style.color, `${label}的 color`);
  requireHexColor(style.outlineColor, `${label}的 outlineColor`);
  requireFiniteNumber(style.outlineWidth, `${label}的 outlineWidth`, 0, 100);
  requireFiniteNumber(style.shadow, `${label}的 shadow`, 0, 100);
  requireBoolean(style.bold, `${label}的 bold`);
  requireBoolean(style.italic, `${label}的 italic`);
}

function validateAssPosition(raw: unknown, label: string): void {
  const position = requireRecord(raw, label);
  requireFiniteNumber(position.align, `${label}的 align`, 1, 9, true);
  requireFiniteNumber(position.marginV, `${label}的 marginV`, 0, 10000);
  requireFiniteNumber(position.marginL, `${label}的 marginL`, 0, 10000);
  requireFiniteNumber(position.marginR, `${label}的 marginR`, 0, 10000);
  requireFiniteNumber(position.gap, `${label}的 gap`, 0, 1000);
}

function normalizeAssSection(raw: unknown): AssConfigSection {
  const section = requireRecord(raw, '第 3 页 ASS 配置');
  const presetIds = Object.keys(ASS_PRESETS).concat('custom');
  if (typeof section.activePreset !== 'string' || !presetIds.includes(section.activePreset)) {
    fail('第 3 页 ASS 配置的 activePreset 不合法。');
  }

  const style = requireRecord(section.style, '第 3 页 ASS 样式配置');
  requireFiniteNumber(style.align, 'ASS 样式的 align', 1, 9, true);
  requireFiniteNumber(style.marginV, 'ASS 样式的 marginV', 0, 10000);
  requireFiniteNumber(style.marginL, 'ASS 样式的 marginL', 0, 10000);
  requireFiniteNumber(style.marginR, 'ASS 样式的 marginR', 0, 10000);
  requireFiniteNumber(style.gap, 'ASS 样式的 gap', 0, 1000);
  requireFiniteNumber(style.resX, 'ASS 样式的 resX', 1, 10000);
  requireFiniteNumber(style.resY, 'ASS 样式的 resY', 1, 10000);
  requireFiniteNumber(style.encoding, 'ASS 样式的 encoding', 0, 255, true);
  validateAssLineStyle(style.zh, 'ASS 样式的中文行');
  validateAssLineStyle(style.other, 'ASS 样式的外语行');

  const lyric = requireRecord(section.lyric, '第 3 页 ASS 歌词配置');
  requireBoolean(lyric.enabled, 'ASS 歌词配置的 enabled');
  requireNonEmptyString(lyric.symbols, 'ASS 歌词配置的 symbols');
  validateAssLineStyle(lyric.zh, 'ASS 歌词的中文行');
  validateAssLineStyle(lyric.other, 'ASS 歌词的外语行');
  validateAssPosition(lyric.position, 'ASS 歌词的位置配置');

  const normalized = normalizeAssSettings(section);
  if (!normalized) fail('第 3 页 ASS 配置无法识别。');
  return normalized;
}

/**
 * 严格校验并规范化个人配置 JSON。
 * 任何非法结构都会转换为可读中文错误，绝不抛出未捕获异常。
 */
export function parsePersonalConfigJson(text: string): ParsePersonalConfigResult {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, error: '配置内容为空，请选择有效的 JSON 备份文件。' };
  }

  // UI 已按 file.size 前置拦截；此处按实际字符编码长度兜底，防止绕过 UI 的超大输入。
  if (new TextEncoder().encode(text).length > CONFIG_FILE_MAX_BYTES) {
    return {
      ok: false,
      error: `配置文件过大（超过 ${CONFIG_FILE_MAX_BYTES / (1024 * 1024)} MB 上限），请选择有效的配置备份。`,
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: 'JSON 格式无效，请确认文件为合法的配置备份。' };
  }

  try {
    if (!isRecord(raw)) fail('配置根节点必须是 JSON 对象。');
    if (raw.app !== CONFIG_FILE_APP_ID) {
      fail(`不是本应用的配置备份（缺少 app: "${CONFIG_FILE_APP_ID}" 标识）。`);
    }
    if (raw.schemaVersion !== CONFIG_SCHEMA_VERSION) {
      fail(`配置版本不受支持（期望 schemaVersion: ${CONFIG_SCHEMA_VERSION}）。`);
    }
    if (!isRecord(raw.cleaner)) fail('缺少第 1 页清理配置。');
    if (!isRecord(raw.translator)) fail('缺少第 2 页翻译配置。');
    if (!isRecord(raw.ass)) fail('缺少第 3 页 ASS 配置。');

    const translator = raw.translator;
    const config: PersonalConfigV1 = {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      app: CONFIG_FILE_APP_ID,
      exportedAt: requireString(raw.exportedAt, '导出的 exportedAt'),
      cleaner: normalizeCleanerSection(raw.cleaner),
      translator: {
        llmProfiles: normalizeLlmProfiles(translator.llmProfiles),
        promptTemplates: normalizePromptTemplates(translator.promptTemplates),
        glossaries: normalizeGlossaries(translator.glossaries),
        preferences: normalizeTranslatorPreferencesStrict(translator.preferences),
      },
      ass: normalizeAssSection(raw.ass),
    };

    return { ok: true, config };
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      return { ok: false, error: `配置校验失败：${error.message}` };
    }
    return { ok: false, error: '配置解析失败，请确认文件未损坏。' };
  }
}

function sameProviderAndEndpoint(a: LlmConfig, b: LlmConfig): boolean {
  return (
    a.providerId === b.providerId &&
    normalizeLlmApiUrl(a.apiUrl) === normalizeLlmApiUrl(b.apiUrl)
  );
}

/**
 * 导入方案中 API Key 为空时，仅当本机存在唯一匹配（同 ID 优先，其次同名称）
 * 且服务商与规范化端点完全一致时，才复用本机 Key。
 */
export function mergeImportedLlmProfileStore(
  imported: LlmProfileStore,
  local: LlmProfileStore,
): MergeProfilesResult {
  let preservedApiKeyCount = 0;
  const requiresApiKeyEntryNames: string[] = [];

  const profiles = imported.profiles.map((profile) => {
    if (profile.config.apiKey.trim()) return profile;

    const preset = getProviderPreset(profile.config.providerId);
    const idMatches = local.profiles.filter((item) => item.id === profile.id);
    const nameMatches = local.profiles.filter(
      (item) => item.name.trim() === profile.name.trim(),
    );

    let localMatch: LlmProfile | null = null;
    if (idMatches.length === 1) {
      const candidate = idMatches[0];
      if (sameProviderAndEndpoint(candidate.config, profile.config)) localMatch = candidate;
    } else if (idMatches.length === 0 && nameMatches.length === 1) {
      const candidate = nameMatches[0];
      if (sameProviderAndEndpoint(candidate.config, profile.config)) localMatch = candidate;
    }

    if (!localMatch?.config.apiKey.trim()) {
      // 本地 Ollama / LM Studio 等服务商无需 Key，不应误报为“待填写”。
      if (preset.requiresApiKey) requiresApiKeyEntryNames.push(profile.name);
      return profile;
    }

    preservedApiKeyCount++;
    return {
      ...profile,
      config: { ...profile.config, apiKey: localMatch.config.apiKey },
    };
  });

  const activeProfileId = profiles.some((profile) => profile.id === imported.activeProfileId)
    ? imported.activeProfileId
    : profiles[0].id;

  return {
    store: { activeProfileId, profiles },
    preservedApiKeyCount,
    requiresApiKeyEntryNames,
  };
}

export interface ApplyPersonalConfigOptions {
  /** 允许注入本机现有方案（测试或批量工具场景） */
  localProfiles?: LlmProfileStore;
}

interface StorageWrite {
  key: string;
  value: string;
}

/**
 * 事务化写入：先快照所有涉及键，逐键严格写入；任一失败立即回滚全部旧值。
 * 绝不吞掉配额不足等异常。
 */
function writeAllOrRollback(writes: readonly StorageWrite[]): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    throw new ConfigValidationError('当前环境不支持写入个人配置。');
  }

  const keys = [...new Set(writes.map((item) => item.key))];
  const snapshot = new Map<string, string | null>();

  try {
    for (const key of keys) snapshot.set(key, window.localStorage.getItem(key));
  } catch {
    throw new ConfigValidationError('无法读取当前浏览器本地存储，请检查是否处于隐私模式。');
  }

  try {
    for (const { key, value } of writes) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    for (const key of keys) {
      const previous = snapshot.get(key) ?? null;
      try {
        if (previous === null) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, previous);
      } catch {
        // 回滚尽力而为，不掩盖原始失败原因
      }
    }
    throw new ConfigValidationError(
      '写入浏览器本地存储失败（可能是存储空间不足或被禁用），已自动回滚，原有配置未被修改。',
    );
  }
}

/** 将校验后的配置事务化写入 localStorage，全部成功后才派发事件通知工作区热刷新。 */
export function applyPersonalConfig(
  config: PersonalConfigV1,
  options: ApplyPersonalConfigOptions = {},
): ApplyPersonalConfigResult {
  if (typeof window === 'undefined') {
    throw new ConfigValidationError('当前环境不支持写入个人配置。');
  }

  const localProfiles = options.localProfiles ?? loadLlmProfileStore();
  const merged = mergeImportedLlmProfileStore(config.translator.llmProfiles, localProfiles);
  const activeConfig = getActiveLlmProfile(merged.store).config;

  const writes: StorageWrite[] = [
    { key: CLEANER_PREFS_STORAGE_KEY, value: JSON.stringify(config.cleaner.preferences) },
    {
      key: CLEANER_INTERJECTIONS_STORAGE_KEY,
      value: JSON.stringify(config.cleaner.preferences.options.interjections),
    },
    {
      key: CLEANER_SYMBOLS_STORAGE_KEY,
      value: JSON.stringify(config.cleaner.preferences.options.customSymbols),
    },
    { key: LLM_PROFILES_STORAGE_KEY, value: JSON.stringify(merged.store) },
    { key: LLM_CONFIG_STORAGE_KEY, value: JSON.stringify(activeConfig) },
    {
      key: PROMPT_TEMPLATES_STORAGE_KEY,
      value: JSON.stringify(config.translator.promptTemplates),
    },
    { key: GLOSSARIES_STORAGE_KEY, value: JSON.stringify(config.translator.glossaries) },
    {
      key: TRANSLATOR_PREFS_STORAGE_KEY,
      value: JSON.stringify(config.translator.preferences),
    },
    {
      key: ASS_SETTINGS_STORAGE_KEY,
      value: JSON.stringify({
        activePreset: config.ass.activePreset,
        style: config.ass.style,
        lyric: config.ass.lyric,
      }),
    },
  ];

  // 批量替换规则：
  // - 新版备份含分组 → 写入分组并同步旧版平铺镜像；
  // - 旧版备份仅含平铺规则 → 自动迁入默认分组，同时保留平铺镜像；
  // - 两者都缺失 → 不覆盖本机现有规则。
  const replaceGroups =
    config.cleaner.replaceRuleGroups !== undefined
      ? sanitizeReplaceRuleGroups(config.cleaner.replaceRuleGroups)
      : config.cleaner.replaceRules !== undefined
        ? migrateLegacyReplaceRules(config.cleaner.replaceRules)
        : undefined;

  if (replaceGroups !== undefined) {
    writes.push({
      key: REPLACE_RULE_GROUPS_STORAGE_KEY,
      value: JSON.stringify({
        version: REPLACE_RULE_GROUPS_VERSION,
        groups: replaceGroups,
      }),
    });
    writes.push({
      key: REPLACE_RULES_STORAGE_KEY,
      value: JSON.stringify({
        version: REPLACE_RULES_VERSION,
        rules: flattenReplaceGroupRules(replaceGroups),
      }),
    });
  }

  // 旧版备份不含自定义大小写词表时，不覆盖本机现有词表。
  if (config.cleaner.casingNames !== undefined) {
    writes.push({ key: CASING_NAMES_STORAGE_KEY, value: config.cleaner.casingNames });
  }

  // 清理页审阅 LLM 配置：旧备份缺失时保持本机；空 Key 仅在服务商与端点一致时复用本机 Key。
  if (config.cleaner.llmConfig !== undefined) {
    let cleanerConfig = config.cleaner.llmConfig;
    if (!cleanerConfig.apiKey.trim()) {
      const localCleaner = readStoredCleanerLlmConfig();
      if (localCleaner && sameProviderAndEndpoint(localCleaner, cleanerConfig)) {
        cleanerConfig = { ...cleanerConfig, apiKey: localCleaner.apiKey };
      }
    }
    writes.push({
      key: CLEANER_LLM_CONFIG_STORAGE_KEY,
      value: JSON.stringify(cleanerConfig),
    });
  }

  writeAllOrRollback(writes);

  // 全部键写入成功后才派发事件，避免半成功状态污染已挂载页面。
  try {
    if (typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(CONFIG_IMPORTED_EVENT, { detail: config }));
    }
  } catch {
    // 忽略不支持 CustomEvent 的运行环境
  }

  return {
    preservedApiKeyCount: merged.preservedApiKeyCount,
    requiresApiKeyEntryCount: merged.requiresApiKeyEntryNames.length,
    profileCount: merged.store.profiles.length,
    promptTemplateCount: config.translator.promptTemplates.templates.length,
    glossaryCount: config.translator.glossaries.glossaries.length,
  };
}

/** 读取 localStorage 中的清理偏好，供配置弹窗预览或测试使用。 */
export function readCleanerPreferencesSnapshot(): CleanerPreferencesSnapshot | null {
  return loadCleanerPreferences();
}

// 保留常用默认值导出，方便外部脚本生成合法配置。
export { createDefaultGlossaryStore, createDefaultPromptTemplateStore, saveGlossaryStore, savePromptTemplateStore };
