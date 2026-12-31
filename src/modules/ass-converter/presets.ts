import builtinPresets from '../../../shared/builtin-presets.json';
import {
  recordPendingAssPresetDelta,
  syncAppPresetsToBackend,
} from '@/lib/llm/desktopVaultBridge';
import { trimRustWhitespace } from '@/lib/tauri';

export interface AssLineStyle {
  font: string;
  fontSize: number;
  /** 横向比例（ScaleX，百分比，默认 100；有效范围 20..=300，UI 滑块 50..=150） */
  scaleX: number;
  color: string;
  outlineColor: string;
  outlineWidth: number;
  shadow: number;
  bold: boolean;
  italic: boolean;
}

export const MIN_SCALE_X = 20;
export const MAX_SCALE_X = 300;

/** 与 Rust `sanitize_scale_x` 保持一致：非有限或非正值回退 100，其余限制在 20..=300。 */
export function sanitizeScaleX(value: unknown, fallback = 100): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(MAX_SCALE_X, Math.max(MIN_SCALE_X, value));
}

export interface AssStyleConfig {
  align: number;
  marginV: number;
  marginL: number;
  marginR: number;
  gap: number;
  resX: number;
  resY: number;
  encoding: number;
  /** 显式覆盖 Default（中文）样式的 MarginV；缺省由转换公式自动计算 */
  primaryMarginV?: number;
  /** 显式覆盖 Secondary（外语）样式的 MarginV；缺省复用 marginV 或自动计算 */
  secondaryMarginV?: number;
  /** 超长行自动微缩（默认 false，保持旧配置输出不变） */
  autoFitLongLine?: boolean;
  /** 双语独立图层：导出 Default/Secondary 双样式并分 Layer 1/0 输出（默认 false） */
  bilingualSeparateLayers?: boolean;
  zh: AssLineStyle;
  other: AssLineStyle;
}

export interface AssLyricPosition {
  align: number;
  marginV: number;
  marginL: number;
  marginR: number;
  gap: number;
}

export interface AssLyricConfig {
  enabled: boolean;
  symbols: string;
  zh: AssLineStyle;
  other: AssLineStyle;
  position: AssLyricPosition;
}

export interface AssConversionConfig {
  style: AssStyleConfig;
  lyric: AssLyricConfig;
}

export type BuiltinAssPresetId = 'default' | 'cinematic' | 'large' | 'box';

/** 内置 ASS 样式预设的固定展示顺序（与 Rust `BUILTIN_ASS_STYLE_PRESET_ORDER` 一致）。 */
export const BUILTIN_ASS_PRESET_IDS: readonly BuiltinAssPresetId[] = [
  'default',
  'cinematic',
  'large',
  'box',
];

/** 内置 ASS 样式预设的中文展示名（与 Rust `builtin_ass_style_preset_display_name` 一致）。 */
export const BUILTIN_ASS_PRESET_LABELS: Readonly<Record<BuiltinAssPresetId, string>> = {
  default: '默认',
  cinematic: '电影感',
  large: '大字号',
  box: '底框',
};

/** 内置预设 id、旧版保留别名 `custom` 或任意自定义预设 id。 */
export type AssPresetId = BuiltinAssPresetId | 'custom' | (string & {});

/** 内置字体池（`fonts-builtin/`）中的默认中文字体与外语字体。 */
export const DEFAULT_ZH_FONT = 'Noto Sans SC';
export const DEFAULT_OTHER_FONT = 'Roboto';

export interface ResolutionFontHint {
  resX: number;
  resY: number;
  zh: number;
  other: number;
}

export const ASS_PRESETS: Record<BuiltinAssPresetId, AssStyleConfig> =
  builtinPresets.assStylePresets as Record<BuiltinAssPresetId, AssStyleConfig>;

export const RES_FONT_HINTS: readonly ResolutionFontHint[] = [
  { resX: 384, resY: 288, zh: 20, other: 15 },
  { resX: 1280, resY: 720, zh: 42, other: 32 },
  { resX: 1920, resY: 1080, zh: 64, other: 48 },
  { resX: 2560, resY: 1440, zh: 86, other: 64 },
  { resX: 3840, resY: 2160, zh: 128, other: 96 },
  // 常见 2.39:1 / 2.35:1 电影片源：字号按 resY 同比缩小，保证观感一致。
  { resX: 1920, resY: 800, zh: 48, other: 36 },
  { resX: 1920, resY: 818, zh: 49, other: 37 },
  { resX: 3840, resY: 1608, zh: 96, other: 72 },
  { resX: 3840, resY: 1634, zh: 97, other: 73 },
];

export interface RecommendedFontHint {
  zh: number;
  other: number;
}

/**
 * 通用推荐字号：先精确命中 `RES_FONT_HINTS`，否则以 1080p（64 / 48）为基准
 * 按 `resY / 1080` 平滑缩放并取整，保证任意自定义高度（如 1920×804）都有推荐值。
 */
export function getRecommendedFontHint(resX: number, resY: number): RecommendedFontHint {
  const exact = getResolutionFontHint(resX, resY);
  if (exact) return { zh: exact.zh, other: exact.other };
  const safeResY = Number.isFinite(resY) && resY > 0 ? resY : 1080;
  const scale = safeResY / 1080;
  const zh = Math.min(480, Math.max(8, Math.round(64 * scale)));
  const other = Math.min(360, Math.max(6, Math.round(48 * scale)));
  return { zh, other };
}

/**
 * 歌词字号与边距联动。
 *
 * 以 384×288（`DEFAULT_LYRIC_CONFIG`：20/15、marginV 22、gap 6）为锚点按画幅缩放，
 * 同时受当前主字幕字号 / 边距上限约束，保证歌词永远不大于主字幕
 *（1080p 预设下不再出现 40/30 大于主字幕 28/20 的问题）。
 * 384×288 默认配置下与 `DEFAULT_LYRIC_CONFIG` 严格一致。
 */
export interface LyricStyleHintSource {
  zh: { fontSize: number };
  other: { fontSize: number };
  marginV: number;
  marginL: number;
  marginR: number;
  gap: number;
}

export interface LyricStyleHint {
  zh: number;
  other: number;
  marginV: number;
  marginL: number;
  marginR: number;
  gap: number;
}

const LYRIC_HINT_BASE = { zh: 20, other: 15, marginV: 22, marginL: 20, marginR: 20, gap: 6 };
const LYRIC_HINT_BASE_RES_Y = 288;

function capByMain(value: number, mainValue: number | undefined): number {
  if (typeof mainValue !== 'number' || !Number.isFinite(mainValue) || mainValue <= 0) {
    return value;
  }
  return Math.min(value, Math.round(mainValue));
}

export function getLyricStyleHint(
  resY: number,
  mainStyle?: LyricStyleHintSource,
): LyricStyleHint {
  const safeResY = Number.isFinite(resY) && resY > 0 ? resY : 1080;
  const ratio = safeResY / LYRIC_HINT_BASE_RES_Y;
  const scaled = (base: number) => Math.max(1, Math.round(base * ratio));
  return {
    zh: capByMain(scaled(LYRIC_HINT_BASE.zh), mainStyle?.zh.fontSize),
    other: capByMain(scaled(LYRIC_HINT_BASE.other), mainStyle?.other.fontSize),
    marginV: capByMain(scaled(LYRIC_HINT_BASE.marginV), mainStyle?.marginV),
    marginL: capByMain(scaled(LYRIC_HINT_BASE.marginL), mainStyle?.marginL),
    marginR: capByMain(scaled(LYRIC_HINT_BASE.marginR), mainStyle?.marginR),
    gap: capByMain(scaled(LYRIC_HINT_BASE.gap), mainStyle?.gap),
  };
}

/** 按主字幕样式派生歌词字号 / 边距，保留用户已设置的字体、颜色与开关。 */
export function applyLyricHint(
  lyric: AssLyricConfig,
  mainStyle: AssStyleConfig,
): AssLyricConfig {
  const hint = getLyricStyleHint(mainStyle.resY, mainStyle);
  return {
    ...lyric,
    zh: { ...lyric.zh, fontSize: hint.zh },
    other: { ...lyric.other, fontSize: hint.other },
    position: {
      ...lyric.position,
      marginV: hint.marginV,
      marginL: hint.marginL,
      marginR: hint.marginR,
      gap: hint.gap,
    },
  };
}

export const DEFAULT_LYRIC_CONFIG: AssLyricConfig = {
  enabled: true,
  symbols: '♪♩♫♬',
  zh: {
    font: DEFAULT_ZH_FONT,
    fontSize: 20,
    scaleX: 100,
    color: '#7FE8C0',
    outlineColor: '#000000',
    outlineWidth: 2,
    shadow: 1,
    bold: false,
    italic: false,
  },
  other: {
    font: DEFAULT_OTHER_FONT,
    fontSize: 15,
    scaleX: 100,
    color: '#7FE8C0',
    outlineColor: '#000000',
    outlineWidth: 1.5,
    shadow: 1,
    bold: false,
    italic: false,
  },
  position: {
    align: 2,
    marginV: 22,
    marginL: 20,
    marginR: 20,
    gap: 6,
  },
};

export function createDefaultAssConfig(
  presetId: BuiltinAssPresetId = 'default',
): AssConversionConfig {
  const style = structuredClone(ASS_PRESETS[presetId]);
  return structuredClone({
    style,
    lyric: applyLyricHint(DEFAULT_LYRIC_CONFIG, style),
  });
}

export function getResolutionFontHint(
  resX: number,
  resY: number,
): ResolutionFontHint | undefined {
  return RES_FONT_HINTS.find((r) => r.resX === resX && r.resY === resY);
}

export const ASS_SETTINGS_STORAGE_KEY = 'srt2ass_settings_v1';
export const ASS_PRESETS_SYNCED_EVENT = 'subtitle-master:ass-presets-synced';

export interface CustomAssPreset {
  id: string;
  name: string;
  style: AssStyleConfig;
}

export interface AssSettingsSnapshot {
  activePreset: AssPresetId;
  style: AssStyleConfig;
  lyric: AssLyricConfig;
  customPresets?: CustomAssPreset[];
  defaultPresetId?: string;
  /** 当前样式是否为未保存的本地草稿（不写入 customPresets，也不触发后端同步）。 */
  isDraft?: boolean;
}

const BUILTIN_PRESET_KEY_SET = new Set(
  BUILTIN_ASS_PRESET_IDS.flatMap((id) => [
    foldPresetKey(id),
    foldPresetKey(BUILTIN_ASS_PRESET_LABELS[id]),
  ]),
);

function foldPresetKey(value: string): string {
  return trimRustWhitespace(value).toLowerCase();
}

function resolveBuiltinPresetId(value: unknown): BuiltinAssPresetId | null {
  if (typeof value !== 'string') return null;
  const key = foldPresetKey(value);
  if (!key) return null;
  return (
    BUILTIN_ASS_PRESET_IDS.find((id) => foldPresetKey(id) === key) ?? null
  );
}

function resolveBuiltinPresetIdOrLabel(value: unknown): BuiltinAssPresetId | null {
  if (typeof value !== 'string') return null;
  const key = foldPresetKey(value);
  if (!key) return null;
  return (
    BUILTIN_ASS_PRESET_IDS.find(
      (id) =>
        foldPresetKey(id) === key ||
        foldPresetKey(BUILTIN_ASS_PRESET_LABELS[id]) === key,
    ) ?? null
  );
}

/** 判断值是否为内置 ASS 样式预设 id（忽略 ASCII 大小写与首尾空白）。 */
export function isBuiltinAssPresetId(value: unknown): value is BuiltinAssPresetId {
  return resolveBuiltinPresetId(value) !== null;
}

function resolvePresetReference(
  value: unknown,
  customPresets: readonly CustomAssPreset[],
): string | null {
  if (typeof value !== 'string') return null;
  const key = foldPresetKey(value);
  if (!key) return null;
  const builtin = resolveBuiltinPresetIdOrLabel(value);
  if (builtin) return builtin;
  return customPresets.find((preset) => foldPresetKey(preset.id) === key)?.id ?? null;
}

function resolveDefaultPresetReference(
  value: unknown,
  customPresets: readonly CustomAssPreset[],
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const key = foldPresetKey(value);
  if (!key) return undefined;
  const builtin = resolveBuiltinPresetId(value);
  if (builtin) return builtin;
  return customPresets.find((preset) => foldPresetKey(preset.id) === key)?.id;
}

function isValidCustomPresetId(id: string): boolean {
  return id.length > 0 && id.length <= 64 && /^[A-Za-z0-9_-]+$/.test(id);
}

function isBuiltinPresetConflictKey(key: string): boolean {
  return BUILTIN_PRESET_KEY_SET.has(key);
}

export interface ValidateCustomPresetNameOptions {
  customPresets?: readonly CustomAssPreset[];
  existing?: readonly CustomAssPreset[];
  excludeId?: string;
}

function resolveValidationArgs(
  optionsOrExisting:
    | ValidateCustomPresetNameOptions
    | readonly CustomAssPreset[]
    | undefined
    | string,
  excludeId:
    | string
    | ValidateCustomPresetNameOptions
    | undefined,
): { existing: readonly CustomAssPreset[]; excludeId?: string } {
  if (Array.isArray(optionsOrExisting)) {
    const exclude =
      typeof excludeId === 'string'
        ? excludeId
        : excludeId && typeof excludeId === 'object'
          ? excludeId.excludeId
          : undefined;
    return { existing: optionsOrExisting, excludeId: exclude };
  }
  if (typeof optionsOrExisting === 'string') {
    return { existing: [], excludeId: optionsOrExisting };
  }
  if (optionsOrExisting && typeof optionsOrExisting === 'object') {
    const options = optionsOrExisting as ValidateCustomPresetNameOptions;
    return {
      existing: options.customPresets ?? options.existing ?? [],
      excludeId: options.excludeId,
    };
  }
  if (excludeId && typeof excludeId === 'object') {
    return {
      existing: excludeId.customPresets ?? excludeId.existing ?? [],
      excludeId: excludeId.excludeId,
    };
  }
  return { existing: [], excludeId: typeof excludeId === 'string' ? excludeId : undefined };
}

/**
 * 校验自定义样式预设名称，返回中文错误文案；合法时返回 null。
 * 兼容 `(name, existing, excludeId)`、`(name, { excludeId, existing })` 等调用方式。
 */
export function validateCustomPresetName(
  rawName: string,
  optionsOrExisting?:
    | ValidateCustomPresetNameOptions
    | readonly CustomAssPreset[]
    | string,
  excludeIdArg?: string | ValidateCustomPresetNameOptions,
): string | null {
  const { existing, excludeId } = resolveValidationArgs(optionsOrExisting, excludeIdArg);
  const name = trimRustWhitespace(rawName);
  if (!name) return '自定义样式预设名称不能为空';
  if ([...name].length > 64) {
    return `自定义样式预设名称过长（最多 64 个字符）：${name}`;
  }
  const nameKey = foldPresetKey(name);
  if (isBuiltinPresetConflictKey(nameKey)) {
    return `自定义样式预设名称不能与内置预设冲突：${name}`;
  }
  const excludeIdKey = excludeId ? foldPresetKey(excludeId) : null;
  if (nameKey === foldPresetKey('自定义') && excludeIdKey !== foldPresetKey('custom')) {
    return '自定义样式预设名称不能使用保留别名「自定义」';
  }
  for (const other of existing) {
    const otherIdKey = foldPresetKey(other.id);
    if (excludeIdKey !== null && otherIdKey === excludeIdKey) continue;
    const otherNameKey = foldPresetKey(other.name);
    if (nameKey === otherIdKey) {
      return `自定义样式预设名称与已有方案 id 冲突：${name} / ${other.id}`;
    }
    if (nameKey === otherNameKey) {
      return `自定义样式预设名称重复：${name}`;
    }
  }
  return null;
}

function validateCustomPresetMeta(
  rawId: string,
  rawName: string,
  existing: readonly CustomAssPreset[],
  excludeId?: string,
): { id: string; name: string } | null {
  const id = trimRustWhitespace(rawId);
  const name = trimRustWhitespace(rawName);
  if (!id) return null;
  if (id.length > 64) return null;
  if (!isValidCustomPresetId(id)) return null;
  const idKey = foldPresetKey(id);
  if (isBuiltinPresetConflictKey(idKey)) return null;
  const excludeIdKey = excludeId ? foldPresetKey(excludeId) : null;
  for (const other of existing) {
    const otherIdKey = foldPresetKey(other.id);
    if (excludeIdKey !== null && otherIdKey === excludeIdKey) continue;
    if (idKey === otherIdKey) return null;
    if (idKey === foldPresetKey(other.name)) return null;
  }
  const nameError = validateCustomPresetName(name, existing, id);
  if (nameError !== null) return null;
  return { id, name };
}

function normalizeMarginVOverride(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(2000, Math.max(0, Math.round(value)));
}

function mergeLineStyle(base: AssLineStyle, raw: unknown): AssLineStyle {
  if (!raw || typeof raw !== 'object') return structuredClone(base);
  const parsed = raw as Partial<AssLineStyle>;
  return {
    font: typeof parsed.font === 'string' && parsed.font.trim() ? parsed.font : base.font,
    fontSize:
      typeof parsed.fontSize === 'number' && Number.isFinite(parsed.fontSize) && parsed.fontSize > 0
        ? parsed.fontSize
        : base.fontSize,
    scaleX: sanitizeScaleX(parsed.scaleX, sanitizeScaleX(base.scaleX)),
    color: typeof parsed.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed.color) ? parsed.color : base.color,
    outlineColor:
      typeof parsed.outlineColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed.outlineColor)
        ? parsed.outlineColor
        : base.outlineColor,
    outlineWidth:
      typeof parsed.outlineWidth === 'number' && Number.isFinite(parsed.outlineWidth)
        ? Math.max(0, parsed.outlineWidth)
        : base.outlineWidth,
    shadow:
      typeof parsed.shadow === 'number' && Number.isFinite(parsed.shadow)
        ? Math.max(0, parsed.shadow)
        : base.shadow,
    bold: typeof parsed.bold === 'boolean' ? parsed.bold : base.bold,
    italic: typeof parsed.italic === 'boolean' ? parsed.italic : base.italic,
  };
}

function mergeStyleConfig(base: AssStyleConfig, raw: unknown): AssStyleConfig {
  if (!raw || typeof raw !== 'object') return structuredClone(base);
  const parsed = raw as Partial<AssStyleConfig>;
  const nonNegative = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value
      : fallback;
  const primaryMarginV =
    normalizeMarginVOverride(parsed.primaryMarginV) ??
    normalizeMarginVOverride(base.primaryMarginV);
  const secondaryMarginV =
    normalizeMarginVOverride(parsed.secondaryMarginV) ??
    normalizeMarginVOverride(base.secondaryMarginV);
  const merged: AssStyleConfig = {
    align: typeof parsed.align === 'number' ? parsed.align : base.align,
    // 允许任意合法非负 MarginV（大画幅/黑边场景可远超 100），仅拒绝负数与 NaN。
    marginV: nonNegative(parsed.marginV, base.marginV),
    marginL: nonNegative(parsed.marginL, base.marginL),
    marginR: nonNegative(parsed.marginR, base.marginR),
    gap: nonNegative(parsed.gap, base.gap),
    resX: typeof parsed.resX === 'number' && parsed.resX > 0 ? parsed.resX : base.resX,
    resY: typeof parsed.resY === 'number' && parsed.resY > 0 ? parsed.resY : base.resY,
    encoding: typeof parsed.encoding === 'number' ? parsed.encoding : base.encoding,
    zh: mergeLineStyle(base.zh, parsed.zh),
    other: mergeLineStyle(base.other, parsed.other),
  };
  const autoFitLongLine =
    typeof parsed.autoFitLongLine === 'boolean' ? parsed.autoFitLongLine : base.autoFitLongLine;
  if (typeof autoFitLongLine === 'boolean') merged.autoFitLongLine = autoFitLongLine;
  const bilingualSeparateLayers =
    typeof parsed.bilingualSeparateLayers === 'boolean'
      ? parsed.bilingualSeparateLayers
      : base.bilingualSeparateLayers;
  if (typeof bilingualSeparateLayers === 'boolean') {
    merged.bilingualSeparateLayers = bilingualSeparateLayers;
  }
  if (primaryMarginV !== undefined) merged.primaryMarginV = primaryMarginV;
  if (secondaryMarginV !== undefined) merged.secondaryMarginV = secondaryMarginV;
  return merged;
}

function mergeLyricConfig(base: AssLyricConfig, raw: unknown): AssLyricConfig {
  if (!raw || typeof raw !== 'object') return structuredClone(base);
  const parsed = raw as Partial<AssLyricConfig>;
  const position =
    parsed.position && typeof parsed.position === 'object'
      ? (parsed.position as Partial<AssLyricPosition>)
      : {};
  return {
    enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : base.enabled,
    symbols:
      typeof parsed.symbols === 'string' && parsed.symbols.trim() ? parsed.symbols : base.symbols,
    zh: mergeLineStyle(base.zh, parsed.zh),
    other: mergeLineStyle(base.other, parsed.other),
    position: {
      align: typeof position.align === 'number' ? position.align : base.position.align,
      marginV:
        typeof position.marginV === 'number' &&
        Number.isFinite(position.marginV) &&
        position.marginV >= 0
          ? position.marginV
          : base.position.marginV,
      marginL:
        typeof position.marginL === 'number' &&
        Number.isFinite(position.marginL) &&
        position.marginL >= 0
          ? position.marginL
          : base.position.marginL,
      marginR:
        typeof position.marginR === 'number' &&
        Number.isFinite(position.marginR) &&
        position.marginR >= 0
          ? position.marginR
          : base.position.marginR,
      gap:
        typeof position.gap === 'number' && Number.isFinite(position.gap) && position.gap >= 0
          ? position.gap
          : base.position.gap,
    },
  };
}

const DEFAULT_ASS_STYLE: AssStyleConfig = ASS_PRESETS.default;

interface SanitizeCustomPresetsOptions {
  /**
   * 保留后端权威快照中的条目：原样保留 id/name，不因名称/冲突校验静默丢弃，
   * 避免后续同步把后端有效方案反向删除。
   */
  preserveAuthoritative?: boolean;
}

function sanitizeCustomPresets(
  rawList: unknown,
  options?: SanitizeCustomPresetsOptions,
): CustomAssPreset[] {
  if (!Array.isArray(rawList)) return [];
  const preserveAuthoritative = options?.preserveAuthoritative === true;
  const result: CustomAssPreset[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== 'string' || typeof record.name !== 'string') continue;
    if (!record.style || typeof record.style !== 'object' || Array.isArray(record.style)) continue;
    if (preserveAuthoritative) {
      if (!trimRustWhitespace(record.id)) continue;
      const name = trimRustWhitespace(record.name) ? record.name : record.id;
      const style = mergeStyleConfig(DEFAULT_ASS_STYLE, record.style);
      result.push({ id: record.id, name, style });
      continue;
    }
    const meta = validateCustomPresetMeta(record.id, record.name, result);
    if (!meta) continue;
    const style = mergeStyleConfig(DEFAULT_ASS_STYLE, record.style);
    result.push({ id: meta.id, name: meta.name, style });
  }
  return result;
}

function baseLyricForPreset(
  builtinId: BuiltinAssPresetId | null,
  customPreset: CustomAssPreset | undefined,
  style: AssStyleConfig,
): AssLyricConfig {
  if (builtinId) return createDefaultAssConfig(builtinId).lyric;
  return applyLyricHint(DEFAULT_LYRIC_CONFIG, customPreset?.style ?? style);
}

/** 安全还原第 3 页 ASS 样式与预设配置；结构不可识别时返回 null。 */
export function normalizeAssSettings(raw: unknown): AssSettingsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsed = raw as {
    activePreset?: unknown;
    style?: unknown;
    lyric?: unknown;
    customPresets?: unknown;
    defaultPresetId?: unknown;
    customAssStyle?: unknown;
    isDraft?: unknown;
  };

  let customPresets: CustomAssPreset[];
  let legacyMigration = false;
  if (Array.isArray(parsed.customPresets)) {
    // localStorage 可能来自后端权威快照水合，读取时同样必须无损保留所有条目。
    customPresets = sanitizeCustomPresets(parsed.customPresets, {
      preserveAuthoritative: true,
    });
  } else if (
    parsed.activePreset === 'custom' &&
    parsed.style &&
    typeof parsed.style === 'object' &&
    !Array.isArray(parsed.style)
  ) {
    // 旧版 localStorage 只保存单一 style + activePreset='custom'：平滑迁移为 id=custom 的方案。
    const legacyStyle = mergeStyleConfig(DEFAULT_ASS_STYLE, parsed.style);
    customPresets = [{ id: 'custom', name: '自定义', style: legacyStyle }];
    legacyMigration = true;
  } else {
    customPresets = [];
  }

  const isDraft = !legacyMigration && parsed.isDraft === true;
  const resolvedActive = resolvePresetReference(parsed.activePreset, customPresets);
  const resolvedDefault = resolveDefaultPresetReference(parsed.defaultPresetId, customPresets);
  let activePreset: AssPresetId;
  if (isDraft) {
    // 未保存草稿保留原 activePreset；未命中时留在保留草稿槽位 custom，避免被回退成默认预设。
    if (resolvedActive) {
      activePreset = resolvedActive;
    } else if (
      typeof parsed.activePreset === 'string' &&
      trimRustWhitespace(parsed.activePreset).length > 0
    ) {
      activePreset = parsed.activePreset;
    } else {
      activePreset = 'custom';
    }
  } else {
    activePreset = resolvedActive ?? resolvedDefault ?? 'default';
  }

  const activeBuiltin = resolveBuiltinPresetId(activePreset);
  const activeCustom = customPresets.find((preset) => preset.id === activePreset);
  const staleActiveReference =
    !isDraft &&
    resolvedActive === null &&
    typeof parsed.activePreset === 'string' &&
    trimRustWhitespace(parsed.activePreset).length > 0;
  let style: AssStyleConfig;
  let lyric: AssLyricConfig;
  if (staleActiveReference) {
    // 旧 activePreset 已失效（例如升级后移除的内置预设）：直接从回退目标重建样式与歌词，
    // 避免继续合并旧预设缓存的 style/lyric 导致 UI 预设名与导出画幅不一致。
    if (activeCustom) {
      style = structuredClone(activeCustom.style);
      lyric = applyLyricHint(DEFAULT_LYRIC_CONFIG, style);
    } else {
      const fallback = createDefaultAssConfig(activeBuiltin ?? 'default');
      style = fallback.style;
      lyric = fallback.lyric;
    }
  } else {
    // 草稿必须以自身的冻结样式为准，绝不能被同 id 已保存方案的字段污染。
    const baseStyle = isDraft
      ? DEFAULT_ASS_STYLE
      : activeBuiltin
        ? ASS_PRESETS[activeBuiltin]
        : activeCustom?.style ?? DEFAULT_ASS_STYLE;
    style = mergeStyleConfig(baseStyle, parsed.style);
    const baseLyric = isDraft
      ? applyLyricHint(DEFAULT_LYRIC_CONFIG, style)
      : baseLyricForPreset(activeBuiltin, activeCustom, style);
    lyric = mergeLyricConfig(baseLyric, parsed.lyric);
  }

  const snapshot: AssSettingsSnapshot = {
    activePreset,
    style,
    lyric,
    customPresets,
    isDraft,
  };
  if (resolvedDefault !== undefined) snapshot.defaultPresetId = resolvedDefault;
  return snapshot;
}

function readPersistedAssSettingsRecord(): Record<string, unknown> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(ASS_SETTINGS_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function loadAssSettingsSnapshot(): AssSettingsSnapshot | null {
  return normalizeAssSettings(readPersistedAssSettingsRecord());
}

function dispatchAssPresetsSynced(snapshot: AssSettingsSnapshot): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    const event =
      typeof CustomEvent === 'function'
        ? new CustomEvent(ASS_PRESETS_SYNCED_EVENT, { detail: { snapshot } })
        : new Event(ASS_PRESETS_SYNCED_EVENT);
    window.dispatchEvent(event);
  } catch {
    // 忽略不支持事件派发的运行环境
  }
}

export interface SaveAssSettingsOptions {
  /** 仅写入本地缓存，不触发桌面端同步（水合回写时避免循环）。 */
  skipBackendSync?: boolean;
  /** 是否将快照中省略的自定义方案/默认预设保留为本地既有值（默认 true）。 */
  preserveExisting?: boolean;
}

function areCustomPresetCatalogsEqual(
  a: readonly CustomAssPreset[] | undefined,
  b: readonly CustomAssPreset[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/** 持久化 ASS 样式与预设快照，并在桌面端同步自定义样式到 Rust 预设存储。 */
export function saveAssSettingsSnapshot(
  snapshot: AssSettingsSnapshot,
  options?: SaveAssSettingsOptions,
): void {
  if (typeof window === 'undefined') return;
  const existing = loadAssSettingsSnapshot();
  const isDraft = snapshot.isDraft === true;
  const preserveExisting = options?.preserveExisting !== false;
  const input: Record<string, unknown> = { ...snapshot, isDraft };

  if (snapshot.customPresets !== undefined) {
    if (
      isDraft &&
      preserveExisting &&
      existing?.customPresets !== undefined &&
      areCustomPresetCatalogsEqual(snapshot.customPresets, existing.customPresets)
    ) {
      // 纯草稿样式编辑：方案目录未变时沿用既有目录，避免草稿覆盖已保存方案。
      input.customPresets = existing.customPresets;
    } else {
      // 显式目录变更（新建/重命名/删除/保存修改），即使当前是草稿也要落盘并同步。
      input.customPresets = snapshot.customPresets;
    }
  } else if (isDraft) {
    input.customPresets = existing?.customPresets ?? [];
  } else if (preserveExisting && existing?.customPresets !== undefined) {
    input.customPresets = existing.customPresets;
  }
  if (snapshot.defaultPresetId !== undefined) {
    input.defaultPresetId = snapshot.defaultPresetId;
  } else if (preserveExisting && existing?.defaultPresetId !== undefined) {
    input.defaultPresetId = existing.defaultPresetId;
  }

  const normalized = normalizeAssSettings(input);
  if (!normalized) return;
  try {
    window.localStorage.setItem(ASS_SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // ignore quota errors
  }
  const catalogChanged =
    !areCustomPresetCatalogsEqual(existing?.customPresets, normalized.customPresets) ||
    (existing?.defaultPresetId ?? 'default') !== (normalized.defaultPresetId ?? 'default');
  if (!options?.skipBackendSync && (!isDraft || catalogChanged)) {
    // 记录显式 ASS 变更增量，避免在途刷新/冲突重试/旧缓存覆盖本地保存。
    recordPendingAssPresetDelta(
      {
        customPresets: existing?.customPresets,
        defaultPresetId: existing?.defaultPresetId,
      },
      {
        customPresets: normalized.customPresets,
        defaultPresetId: normalized.defaultPresetId,
      },
    );
    // 桌面端非阻塞串行同步用户预设到 Rust；浏览器模式下为空操作。
    void syncAppPresetsToBackend({ source: 'ass' });
  }
}

/**
 * 使用桌面端后端快照中的自定义方案与默认预设回写本地缓存。
 * 无本地快照时会生成完整快照；活动预设失效时自动回退到默认或 default。
 * 本地若存在未保存草稿（isDraft=true），只更新方案目录/默认预设，绝不覆盖草稿样式。
 */
export function hydrateAssPresetsFromBackend(
  customPresets: unknown,
  defaultPresetId?: string | null,
): AssSettingsSnapshot | null {
  const sanitized = sanitizeCustomPresets(customPresets, { preserveAuthoritative: true });
  const canonicalDefault = resolveDefaultPresetReference(defaultPresetId, sanitized);
  const rawPersisted = readPersistedAssSettingsRecord();
  const rawActivePreset = rawPersisted?.activePreset;
  const rawActivePresetText = typeof rawActivePreset === 'string' ? rawActivePreset : null;
  const rawActivePresetIsNonEmpty =
    rawActivePresetText !== null && trimRustWhitespace(rawActivePresetText).length > 0;
  const rawResolvedActive =
    rawActivePresetIsNonEmpty && rawActivePresetText !== null
      ? resolvePresetReference(rawActivePresetText, sanitized)
      : null;
  const rawActiveUnresolved = rawActivePresetIsNonEmpty && rawResolvedActive === null;
  const existing = normalizeAssSettings(rawPersisted);

  let snapshot: AssSettingsSnapshot;
  if (existing) {
    if (existing.isDraft === true) {
      const activeStillExists =
        isBuiltinAssPresetId(existing.activePreset) ||
        sanitized.some((preset) => preset.id === existing.activePreset);
      snapshot = {
        activePreset: activeStillExists
          ? existing.activePreset
          : (canonicalDefault ?? 'default'),
        style: structuredClone(existing.style),
        lyric: structuredClone(existing.lyric),
        customPresets: sanitized,
        isDraft: true,
      };
    } else {
      let activePreset: AssPresetId;
      let style: AssStyleConfig;
      let lyric: AssLyricConfig;
      if (rawActiveUnresolved) {
        // 原始 activePreset 在后端权威预设与内置预设中均不存在（如升级移除的内置预设）：
        // 落到权威默认预设，并完全重建其样式与歌词，避免保留旧缓存字段。
        activePreset = canonicalDefault ?? 'default';
        const fallbackCustom = sanitized.find((preset) => preset.id === activePreset);
        if (fallbackCustom) {
          style = structuredClone(fallbackCustom.style);
          lyric = applyLyricHint(DEFAULT_LYRIC_CONFIG, style);
        } else {
          const fallbackBuiltin = resolveBuiltinPresetId(activePreset);
          const fallback = createDefaultAssConfig(fallbackBuiltin ?? 'default');
          style = structuredClone(fallback.style);
          lyric = fallback.lyric;
        }
      } else {
        const candidateActive = rawResolvedActive ?? existing.activePreset;
        const existingIsBuiltin = isBuiltinAssPresetId(candidateActive);
        const activeResolved = resolvePresetReference(candidateActive, sanitized);
        if (!existingIsBuiltin && activeResolved === null) {
          // 当前自定义方案已被后端（如 MCP）删除：回退到默认预设。
          activePreset = canonicalDefault ?? 'default';
        } else {
          activePreset = activeResolved ?? canonicalDefault ?? 'default';
        }
        style = existing.style;
        lyric = existing.lyric;
        const activeCustom = sanitized.find((preset) => preset.id === activePreset);
        if (activeCustom) {
          style = structuredClone(activeCustom.style);
          lyric =
            activePreset === existing.activePreset
              ? applyLyricHint(existing.lyric, style)
              : applyLyricHint(DEFAULT_LYRIC_CONFIG, style);
        } else if (activePreset !== existing.activePreset) {
          const builtin = resolveBuiltinPresetId(activePreset);
          const base = createDefaultAssConfig(builtin ?? 'default');
          style = structuredClone(base.style);
          lyric = base.lyric;
        }
      }
      snapshot = {
        activePreset,
        style,
        lyric,
        customPresets: sanitized,
        isDraft: false,
      };
    }
    if (canonicalDefault !== undefined) snapshot.defaultPresetId = canonicalDefault;
  } else {
    const activePreset: AssPresetId = canonicalDefault ?? 'default';
    const builtin = resolveBuiltinPresetId(activePreset);
    const custom = sanitized.find((preset) => preset.id === activePreset);
    let style: AssStyleConfig;
    let lyric: AssLyricConfig;
    if (custom) {
      style = structuredClone(custom.style);
      lyric = applyLyricHint(DEFAULT_LYRIC_CONFIG, style);
    } else {
      const base = createDefaultAssConfig(builtin ?? 'default');
      style = structuredClone(base.style);
      lyric = base.lyric;
    }
    snapshot = {
      activePreset,
      style,
      lyric,
      customPresets: sanitized,
      isDraft: false,
    };
    if (canonicalDefault !== undefined) snapshot.defaultPresetId = canonicalDefault;
  }

  saveAssSettingsSnapshot(snapshot, { skipBackendSync: true, preserveExisting: false });
  const persisted = loadAssSettingsSnapshot() ?? snapshot;
  dispatchAssPresetsSynced(persisted);
  return persisted;
}

/** 按名称/现有 id 生成唯一且合法的自定义方案 id。 */
export function generateCustomPresetId(
  nameOrExisting?:
    | string
    | readonly string[]
    | readonly CustomAssPreset[]
    | Iterable<string>,
  existingArg?: readonly string[] | readonly CustomAssPreset[] | Iterable<string>,
): string {
  let baseName = '';
  let existingSource: typeof existingArg;
  if (typeof nameOrExisting === 'string') {
    baseName = nameOrExisting;
    existingSource = existingArg;
  } else {
    existingSource = nameOrExisting as typeof existingArg;
  }
  const existingKeys = new Set<string>();
  if (existingSource) {
    for (const entry of existingSource as Iterable<unknown>) {
      if (typeof entry === 'string') {
        existingKeys.add(foldPresetKey(entry));
      } else if (entry && typeof entry === 'object') {
        const id = (entry as { id?: unknown }).id;
        if (typeof id === 'string') existingKeys.add(foldPresetKey(id));
      }
    }
  }
  const base = trimRustWhitespace(baseName)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  let seed = base || 'custom';
  if (isBuiltinPresetConflictKey(foldPresetKey(seed))) {
    seed = `custom-${seed}`;
  }
  // 随机后缀确保即使未传入现有列表，多次生成也不会碰撞。
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const random =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
        : `${Date.now().toString(36)}${Math.floor(Math.random() * 0xffffff)
            .toString(36)
            .padStart(4, '0')}`.slice(0, 12);
    const candidate = `${seed}-${random}`.slice(0, 64);
    const key = foldPresetKey(candidate);
    if (!existingKeys.has(key) && !isBuiltinPresetConflictKey(key)) return candidate;
  }
  return `custom-${Date.now().toString(36)}`.slice(0, 64);
}
