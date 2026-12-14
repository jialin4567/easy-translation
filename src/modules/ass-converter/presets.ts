export interface AssLineStyle {
  font: string;
  fontSize: number;
  color: string;
  outlineColor: string;
  outlineWidth: number;
  shadow: number;
  bold: boolean;
  italic: boolean;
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

export type AssPresetId = 'default' | 'cinematic' | 'large' | 'box' | 'custom';

/** 内置字体池（`fonts-builtin/`）中的默认中文字体与外语字体。 */
export const DEFAULT_ZH_FONT = 'Noto Sans SC';
export const DEFAULT_OTHER_FONT = 'Roboto';

export interface ResolutionFontHint {
  resX: number;
  resY: number;
  zh: number;
  other: number;
}

export const ASS_PRESETS: Record<Exclude<AssPresetId, 'custom'>, AssStyleConfig> = {
  default: {
    align: 2,
    marginV: 22,
    marginL: 20,
    marginR: 20,
    gap: 6,
    resX: 384,
    resY: 288,
    encoding: 1,
    zh: {
      font: DEFAULT_ZH_FONT,
      fontSize: 20,
      color: '#FFFFFF',
      outlineColor: '#000000',
      outlineWidth: 2,
      shadow: 1,
      bold: false,
      italic: false,
    },
    other: {
      font: DEFAULT_OTHER_FONT,
      fontSize: 15,
      color: '#FFD166',
      outlineColor: '#000000',
      outlineWidth: 1.5,
      shadow: 1,
      bold: false,
      italic: false,
    },
  },
  cinematic: {
    align: 2,
    marginV: 30,
    marginL: 20,
    marginR: 20,
    gap: 8,
    resX: 1920,
    resY: 1080,
    encoding: 1,
    zh: {
      font: DEFAULT_ZH_FONT,
      fontSize: 28,
      color: '#FFFFFF',
      outlineColor: '#000000',
      outlineWidth: 3,
      shadow: 2,
      bold: false,
      italic: false,
    },
    other: {
      font: DEFAULT_OTHER_FONT,
      fontSize: 20,
      color: '#CCCCCC',
      outlineColor: '#000000',
      outlineWidth: 2.5,
      shadow: 2,
      bold: false,
      italic: false,
    },
  },
  large: {
    align: 2,
    marginV: 18,
    marginL: 20,
    marginR: 20,
    gap: 6,
    resX: 1920,
    resY: 1080,
    encoding: 1,
    zh: {
      font: DEFAULT_ZH_FONT,
      fontSize: 38,
      color: '#FFFFFF',
      outlineColor: '#000000',
      outlineWidth: 2.5,
      shadow: 1,
      bold: false,
      italic: false,
    },
    other: {
      font: DEFAULT_OTHER_FONT,
      fontSize: 28,
      color: '#FFD166',
      outlineColor: '#000000',
      outlineWidth: 2,
      shadow: 1,
      bold: false,
      italic: false,
    },
  },
  box: {
    align: 2,
    marginV: 20,
    marginL: 20,
    marginR: 20,
    gap: 4,
    resX: 1920,
    resY: 1080,
    encoding: 1,
    zh: {
      font: DEFAULT_ZH_FONT,
      fontSize: 24,
      color: '#FFFFFF',
      outlineColor: '#1A1A1A',
      outlineWidth: 4,
      shadow: 0,
      bold: false,
      italic: false,
    },
    other: {
      font: DEFAULT_OTHER_FONT,
      fontSize: 18,
      color: '#FFE89A',
      outlineColor: '#1A1A1A',
      outlineWidth: 3.5,
      shadow: 0,
      bold: false,
      italic: false,
    },
  },
};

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
  presetId: Exclude<AssPresetId, 'custom'> = 'default',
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

export interface AssSettingsSnapshot {
  activePreset: AssPresetId;
  style: AssStyleConfig;
  lyric: AssLyricConfig;
}

const ASS_PRESET_IDS: readonly AssPresetId[] = ['default', 'cinematic', 'large', 'box', 'custom'];

function isAssPresetId(value: unknown): value is AssPresetId {
  return typeof value === 'string' && ASS_PRESET_IDS.includes(value as AssPresetId);
}

function mergeLineStyle(base: AssLineStyle, raw: unknown): AssLineStyle {
  if (!raw || typeof raw !== 'object') return base;
  const parsed = raw as Partial<AssLineStyle>;
  return {
    font: typeof parsed.font === 'string' && parsed.font.trim() ? parsed.font : base.font,
    fontSize:
      typeof parsed.fontSize === 'number' && Number.isFinite(parsed.fontSize) && parsed.fontSize > 0
        ? parsed.fontSize
        : base.fontSize,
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
  if (!raw || typeof raw !== 'object') return base;
  const parsed = raw as Partial<AssStyleConfig>;
  const nonNegative = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value
      : fallback;
  return {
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
}

function mergeLyricConfig(base: AssLyricConfig, raw: unknown): AssLyricConfig {
  if (!raw || typeof raw !== 'object') return base;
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

/** 安全还原第 3 页 ASS 样式与预设配置；结构不可识别时返回 null。 */
export function normalizeAssSettings(raw: unknown): AssSettingsSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw as { activePreset?: unknown; style?: unknown; lyric?: unknown };
  const activePreset = isAssPresetId(parsed.activePreset) ? parsed.activePreset : 'custom';
  const base = createDefaultAssConfig(activePreset === 'custom' ? 'default' : activePreset);
  return {
    activePreset,
    style: mergeStyleConfig(base.style, parsed.style),
    lyric: mergeLyricConfig(base.lyric, parsed.lyric),
  };
}

export function loadAssSettingsSnapshot(): AssSettingsSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(ASS_SETTINGS_STORAGE_KEY);
    if (!raw) return null;
    return normalizeAssSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}
