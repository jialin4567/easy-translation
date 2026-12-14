/**
 * SRT→ASS 预览画布的“演示设备”模型。
 *
 * 重要约束：本模块只描述**预览视口**，与导出的 `PlayResX / PlayResY` 完全解耦。
 * 切换设备不会修改 `AssConversionConfig`，也不会影响 `exportAssFile` 的字节内容。
 *
 * 渲染模型（与 libass / VSFilter 一致）：
 * - 字号按「视频画面高 / PlayResY」缩放；
 * - 左右边距按「视频画面宽 / PlayResX」缩放；
 * - 导出固定写入 `ScaledBorderAndShadow: no`，因此描边/阴影是**视频像素**尺寸，
 *   预览时必须按 `预览视频高度 / 模拟设备视频高度` 缩放，否则会偏粗约 2.5 倍。
 */

export type PreviewDeviceId = 'pc' | 'tv' | 'phone-land' | 'phone-port';
export type PreviewFit = 'contain' | 'cover';

/**
 * 字幕画布模式：
 * - `picture`：字幕只在片源画面内排版（旧行为，零回归）；
 * - `letterbox`：字幕以整块设备屏幕（含上下/左右黑边）为画布排版，
 *   用于蓝光原盘烘焙黑边或后续 PGS 烧录等场景。
 *
 * 与 `PlayResX/Y` 完全解耦：切换模式只影响预览与「同步」按钮的目标尺寸。
 */
export type SubtitleCanvasMode = 'picture' | 'letterbox';

export type SubtitlePlacement =
  | 'in-picture'
  | 'top-bar'
  | 'bottom-bar'
  | 'straddle'
  | 'out-of-canvas';

export interface EffectiveCanvas {
  width: number;
  height: number;
  aspect: number;
  mode: SubtitleCanvasMode;
}

export interface PreviewSafeAreas {
  /** 动作安全区占画面比例（如 0.93 = 四周各留 3.5%）。 */
  action: number;
  /** 字幕安全区占画面比例（如 0.90 = 四周各留 5%）。 */
  title: number;
}

export interface PreviewDevice {
  id: PreviewDeviceId;
  /** 分段控件主标签。 */
  label: string;
  /** 第二行小字说明。 */
  sub: string;
  /** 模拟屏幕物理像素 [宽, 高]。 */
  screenPx: readonly [number, number];
  /** 字高占画面高的经验区间（百分比，仅用于读数提示，不是行业标准）。 */
  sizeHint: { min: number; max: number };
  /** 安全区占比，仅 TV 档提供；其余档使用通用经验值。 */
  safeAreas?: PreviewSafeAreas;
  /** 是否支持「适应 / 铺满裁切」切换（仅手机档）。 */
  fitToggle: boolean;
}

export const PREVIEW_VIDEO_ASPECT = 16 / 9;

/* ------------------------------------------------------------------ *
 * 片源画幅 / 分辨率预设
 *
 * 片源只决定“预览里那块视频画面”的宽高比，与导出的 PlayResX/Y 解耦：
 * 切换片源绝不改写 `AssConversionConfig`，只有显式「同步到 PlayRes」才会。
 * ------------------------------------------------------------------ */

export type SourcePresetId =
  | 'fhd-169'
  | 'fhd-239-800'
  | 'fhd-239-818'
  | 'uhd-169'
  | 'uhd-239-1608'
  | 'uhd-239-1634'
  | 'custom';

export interface SourcePreset {
  id: Exclude<SourcePresetId, 'custom'>;
  label: string;
  shortLabel: string;
  width: number;
  height: number;
  aspectLabel: string;
}

export const SOURCE_PRESETS: readonly SourcePreset[] = [
  {
    id: 'fhd-169',
    label: '16:9 1080p',
    shortLabel: '1080p',
    width: 1920,
    height: 1080,
    aspectLabel: '16:9',
  },
  {
    id: 'fhd-239-800',
    label: '2.40:1 1920×800',
    shortLabel: '1920×800',
    width: 1920,
    height: 800,
    aspectLabel: '2.40:1',
  },
  {
    id: 'fhd-239-818',
    label: '2.35:1 1920×818',
    shortLabel: '1920×818',
    width: 1920,
    height: 818,
    aspectLabel: '2.35:1',
  },
  {
    id: 'uhd-169',
    label: '16:9 4K',
    shortLabel: '4K',
    width: 3840,
    height: 2160,
    aspectLabel: '16:9',
  },
  {
    id: 'uhd-239-1608',
    label: '2.39:1 3840×1608',
    shortLabel: '3840×1608',
    width: 3840,
    height: 1608,
    aspectLabel: '2.39:1',
  },
  {
    id: 'uhd-239-1634',
    label: '2.35:1 3840×1634',
    shortLabel: '3840×1634',
    width: 3840,
    height: 1634,
    aspectLabel: '2.35:1',
  },
];

export const DEFAULT_SOURCE_PRESET_ID: SourcePresetId = 'fhd-169';

export const DEFAULT_CUSTOM_SOURCE = { width: 1920, height: 800 } as const;

export const SOURCE_MIN_WIDTH = 320;
export const SOURCE_MAX_WIDTH = 7680;
export const SOURCE_MIN_HEIGHT = 180;
export const SOURCE_MAX_HEIGHT = 4320;

export interface SourceDimensions {
  width: number;
  height: number;
}

export interface ResolvedSourceDimensions extends SourceDimensions {
  aspect: number;
  aspectLabel: string;
}

const SOURCE_PRESET_IDS: readonly SourcePresetId[] = [
  ...SOURCE_PRESETS.map((preset) => preset.id),
  'custom',
];

export function isSourcePresetId(value: unknown): value is SourcePresetId {
  return typeof value === 'string' && SOURCE_PRESET_IDS.includes(value as SourcePresetId);
}

const KNOWN_ASPECTS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 16 / 9, label: '16:9' },
  { value: 2.39, label: '2.39:1' },
  { value: 2.4, label: '2.40:1' },
  { value: 2.35, label: '2.35:1' },
  { value: 4 / 3, label: '4:3' },
  { value: 9 / 16, label: '9:16' },
];

/** 宽高比 → 人类可读标签；常见电影比例优先取最近值。 */
export function formatAspectLabel(aspect: number): string {
  if (!Number.isFinite(aspect) || aspect <= 0) return '未知';
  let nearest = KNOWN_ASPECTS[0];
  let nearestDiff = Number.POSITIVE_INFINITY;
  for (const known of KNOWN_ASPECTS) {
    const diff = Math.abs(aspect - known.value);
    if (diff < nearestDiff) {
      nearest = known;
      nearestDiff = diff;
    }
  }
  if (nearestDiff <= 0.02) return nearest.label;
  return aspect >= 1 ? `${aspect.toFixed(2)}:1` : `1:${(1 / aspect).toFixed(2)}`;
}

/** 宽/高单项钳制：非法值回退 fallback，非整数四舍五入。 */
export function clampSourceDimension(
  v: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const lo = Number.isFinite(min) ? min : 0;
  const hi = Number.isFinite(max) ? Math.max(lo, max) : lo;
  const raw = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  const safe = Number.isFinite(raw) ? raw : lo;
  return Math.round(Math.min(hi, Math.max(lo, safe)));
}

/** 把预览偏好解析为真实片源像素尺寸；`custom` 走钳制后的自定义宽高。 */
export function resolveSourceDimensions(pref: {
  sourcePreset?: SourcePresetId;
  customSourceW?: number;
  customSourceH?: number;
}): ResolvedSourceDimensions {
  const preset =
    pref.sourcePreset && pref.sourcePreset !== 'custom'
      ? SOURCE_PRESETS.find((item) => item.id === pref.sourcePreset)
      : undefined;
  if (preset) {
    return {
      width: preset.width,
      height: preset.height,
      aspect: preset.width / preset.height,
      aspectLabel: preset.aspectLabel,
    };
  }
  const width = clampSourceDimension(
    pref.customSourceW,
    SOURCE_MIN_WIDTH,
    SOURCE_MAX_WIDTH,
    DEFAULT_CUSTOM_SOURCE.width,
  );
  const height = clampSourceDimension(
    pref.customSourceH,
    SOURCE_MIN_HEIGHT,
    SOURCE_MAX_HEIGHT,
    DEFAULT_CUSTOM_SOURCE.height,
  );
  return { width, height, aspect: width / height, aspectLabel: formatAspectLabel(width / height) };
}

export interface PlayResAspectCheck {
  matched: boolean;
  /** 相对片源比例的偏差（0.03 = 3%）。 */
  ratioDiff: number;
  sourceAspectLabel: string;
  playResAspectLabel: string;
}

export const PLAY_RES_ASPECT_TOLERANCE = 0.03;

/** PlayRes 与片源比例是否一致；偏差 > 3% 视为播放器会明显拉伸。 */
export function checkPlayResAspectMatch(
  resX: number,
  resY: number,
  sourceW: number,
  sourceH: number,
): PlayResAspectCheck {
  const valid =
    Number.isFinite(resX) &&
    Number.isFinite(resY) &&
    Number.isFinite(sourceW) &&
    Number.isFinite(sourceH) &&
    resX > 0 &&
    resY > 0 &&
    sourceW > 0 &&
    sourceH > 0;
  if (!valid) {
    return {
      matched: false,
      ratioDiff: 1,
      sourceAspectLabel: '未知',
      playResAspectLabel: '未知',
    };
  }
  const sourceAspect = sourceW / sourceH;
  const playResAspect = resX / resY;
  const ratioDiff = Math.abs(playResAspect - sourceAspect) / sourceAspect;
  return {
    matched: ratioDiff <= PLAY_RES_ASPECT_TOLERANCE,
    ratioDiff,
    sourceAspectLabel: formatAspectLabel(sourceAspect),
    playResAspectLabel: formatAspectLabel(playResAspect),
  };
}

export const PREVIEW_DEVICES: readonly PreviewDevice[] = [
  {
    id: 'pc',
    label: 'PC 桌面',
    sub: '16:9 · 1920×1080',
    screenPx: [1920, 1080],
    sizeHint: { min: 3.5, max: 6 },
    fitToggle: false,
  },
  {
    id: 'tv',
    label: 'TV 客厅',
    sub: '16:9 · 4K / 远距安全区',
    screenPx: [3840, 2160],
    sizeHint: { min: 4.5, max: 7 },
    safeAreas: { action: 0.93, title: 0.9 },
    fitToggle: false,
  },
  {
    id: 'phone-land',
    label: '手机横屏',
    sub: '19.5:9 · 2340×1080',
    screenPx: [2340, 1080],
    sizeHint: { min: 5, max: 8 },
    fitToggle: true,
  },
  {
    id: 'phone-port',
    label: '手机竖屏',
    sub: '9:16 · 1080×1920',
    screenPx: [1080, 1920],
    sizeHint: { min: 5, max: 8 },
    fitToggle: true,
  },
];

export const DEFAULT_PREVIEW_DEVICE_ID: PreviewDeviceId = 'pc';
export const DEFAULT_PREVIEW_FIT: PreviewFit = 'contain';

/** 非 TV 设备开启安全区时使用的通用经验值（TV 使用自身 safeAreas）。 */
export const DEFAULT_SAFE_AREAS: PreviewSafeAreas = { action: 0.93, title: 0.9 };

export const PREVIEW_PREF_STORAGE_KEY = 'srt2ass_preview_device_v1';

const DEVICE_IDS: readonly PreviewDeviceId[] = ['pc', 'tv', 'phone-land', 'phone-port'];
const FIT_MODES: readonly PreviewFit[] = ['contain', 'cover'];

export function isPreviewDeviceId(value: unknown): value is PreviewDeviceId {
  return typeof value === 'string' && DEVICE_IDS.includes(value as PreviewDeviceId);
}

export function isPreviewFit(value: unknown): value is PreviewFit {
  return typeof value === 'string' && FIT_MODES.includes(value as PreviewFit);
}

export function getPreviewDevice(id: PreviewDeviceId): PreviewDevice {
  return PREVIEW_DEVICES.find((device) => device.id === id) ?? PREVIEW_DEVICES[0];
}

export function supportsFitToggle(id: PreviewDeviceId): boolean {
  return getPreviewDevice(id).fitToggle;
}

export function getSafeAreaInsets(device: PreviewDevice): {
  actionInsetPct: number;
  titleInsetPct: number;
} {
  const areas = device.safeAreas ?? DEFAULT_SAFE_AREAS;
  return {
    actionInsetPct: ((1 - areas.action) / 2) * 100,
    titleInsetPct: ((1 - areas.title) / 2) * 100,
  };
}

export interface PreviewBars {
  /** 黑边相对屏幕的占比。 */
  topPct: number;
  bottomPct: number;
  leftPct: number;
  rightPct: number;
  /** 黑边在模拟设备屏幕上的实际像素高度/宽度。 */
  topPx: number;
  bottomPx: number;
  leftPx: number;
  rightPx: number;
}

export interface PreviewLayout {
  deviceId: PreviewDeviceId;
  /** 实际生效的适应/裁切模式（PC / TV 恒为 contain）。 */
  fit: PreviewFit;
  screenPx: readonly [number, number];
  /** 屏幕（舞台容器）宽高比。 */
  screenAspect: number;
  /** 片源原始像素尺寸。 */
  sourcePx: SourceDimensions;
  /** 片源宽高比。 */
  sourceAspect: number;
  /** 视频框相对屏幕的 CSS 占比（铺满裁切时可能 >100%）。 */
  videoBox: { widthPct: number; heightPct: number };
  /** 视频框模拟物理像素尺寸。 */
  videoPx: { width: number; height: number };
  /** 视频框模拟物理像素宽（片源画幅在设备上的映射宽）。 */
  videoPxW: number;
  /** 视频框模拟物理像素高（描边/阴影缩放基准）。 */
  videoPxH: number;
  /** 适应模式下四周黑边的占比与像素值（cover 下恒为 0）。 */
  bars: PreviewBars;
  /** 兼容旧读数：黑边相对屏幕的占比（左右 / 上下）。 */
  blackBars: { horizontalPct: number; verticalPct: number };
  /** 铺满裁切时被裁掉的画面相对**屏幕**的占比。 */
  cropBands: { topPct: number; bottomPct: number; leftPct: number; rightPct: number };
  /** 视频框内可见区（0–100，相对视频框）。 */
  visibleRectPct: { x0: number; y0: number; x1: number; y1: number };
  cropped: boolean;
}

/**
 * 计算某设备 + 适应模式 + 片源画幅的视口布局。
 * - `contain`：完整显示片源画面，屏幕多出的部分为黑边；
 * - `cover`：片源画面铺满屏幕，超出部分被裁切（仅手机档生效）。
 * - `sourceDim` 缺省为 1920×1080（16:9），保持旧调用与断言完全兼容。
 */
export function computePreviewLayout(
  id: PreviewDeviceId,
  fit: PreviewFit = 'contain',
  sourceDim?: SourceDimensions,
): PreviewLayout {
  const device = getPreviewDevice(id);
  const [screenW, screenH] = device.screenPx;
  const screenAspect = screenW / screenH;
  const effectiveFit: PreviewFit = device.fitToggle ? fit : 'contain';

  const sourceW =
    sourceDim && Number.isFinite(sourceDim.width) && sourceDim.width > 0
      ? sourceDim.width
      : 1920;
  const sourceH =
    sourceDim && Number.isFinite(sourceDim.height) && sourceDim.height > 0
      ? sourceDim.height
      : 1080;
  const sourceAspect = sourceW / sourceH;

  let videoW: number;
  let videoH: number;

  if (effectiveFit === 'cover') {
    if (screenAspect >= sourceAspect) {
      videoW = screenW;
      videoH = screenW / sourceAspect;
    } else {
      videoH = screenH;
      videoW = screenH * sourceAspect;
    }
  } else if (screenAspect >= sourceAspect) {
    videoH = screenH;
    videoW = screenH * sourceAspect;
  } else {
    videoW = screenW;
    videoH = screenW / sourceAspect;
  }

  const widthPct = (videoW / screenW) * 100;
  const heightPct = (videoH / screenH) * 100;

  const topPx = effectiveFit === 'cover' ? 0 : Math.max(0, (screenH - videoH) / 2);
  const bottomPx = topPx;
  const leftPx = effectiveFit === 'cover' ? 0 : Math.max(0, (screenW - videoW) / 2);
  const rightPx = leftPx;
  const bars: PreviewBars = {
    topPct: (topPx / screenH) * 100,
    bottomPct: (bottomPx / screenH) * 100,
    leftPct: (leftPx / screenW) * 100,
    rightPct: (rightPx / screenW) * 100,
    topPx,
    bottomPx,
    leftPx,
    rightPx,
  };

  const blackBars = {
    horizontalPct: bars.leftPct,
    verticalPct: bars.topPct,
  };

  const cropped = effectiveFit === 'cover' && (widthPct > 100 || heightPct > 100);
  const cropBands = cropped
    ? {
        topPct: Math.max(0, (heightPct - 100) / 2),
        bottomPct: Math.max(0, (heightPct - 100) / 2),
        leftPct: Math.max(0, (widthPct - 100) / 2),
        rightPct: Math.max(0, (widthPct - 100) / 2),
      }
    : { topPct: 0, bottomPct: 0, leftPct: 0, rightPct: 0 };

  const x0 = widthPct > 100 ? ((widthPct - 100) / 2 / widthPct) * 100 : 0;
  const y0 = heightPct > 100 ? ((heightPct - 100) / 2 / heightPct) * 100 : 0;

  return {
    deviceId: device.id,
    fit: effectiveFit,
    screenPx: device.screenPx,
    screenAspect,
    sourcePx: { width: sourceW, height: sourceH },
    sourceAspect,
    videoBox: { widthPct, heightPct },
    videoPx: { width: videoW, height: videoH },
    videoPxW: videoW,
    videoPxH: videoH,
    bars,
    blackBars,
    cropBands,
    visibleRectPct: {
      x0,
      y0,
      x1: 100 - x0,
      y1: 100 - y0,
    },
    cropped,
  };
}

/**
 * 当前字幕画布的有效尺寸：
 * - `picture` → 片源像素尺寸（如 3840×1600）；
 * - `letterbox` → 设备屏幕像素尺寸（如 TV 3840×2160，含黑边）。
 *
 * 该值仅用于预览与「同步到 PlayRes」的目标尺寸，绝不自动改写导出配置。
 */
export function resolveEffectiveCanvas(
  layout: PreviewLayout,
  canvasMode: SubtitleCanvasMode,
): EffectiveCanvas {
  if (canvasMode === 'letterbox') {
    return {
      width: layout.screenPx[0],
      height: layout.screenPx[1],
      aspect: layout.screenPx[0] / layout.screenPx[1],
      mode: 'letterbox',
    };
  }
  return {
    width: layout.sourcePx.width,
    height: layout.sourcePx.height,
    aspect: layout.sourceAspect,
    mode: 'picture',
  };
}

/** 预览缩放比：预览视频高度 / 模拟设备视频高度。 */
export function computePreviewScale(mockHeight: number, videoPxH: number): number {
  if (
    !Number.isFinite(mockHeight) ||
    !Number.isFinite(videoPxH) ||
    mockHeight <= 0 ||
    videoPxH <= 0
  ) {
    return 1;
  }
  return mockHeight / videoPxH;
}

/**
 * 将 ASS 的 `MarginV` / `LineSpacing` 换算为预览用的垂直像素值。
 *
 * 百分比 padding 在 CSS 中按包含块**宽度**解析，16:9 视频里会让垂直边距被放大
 * 约 1.78 倍；因此这里统一按视频框实测高度 `effectiveH` 计算像素。
 * `MarginV = 0` 必须返回 0，才能让安全区越界告警准确触发。
 */
export function computeSubtitleVerticalSpacing(
  marginV: number,
  gap: number,
  resY: number,
  effectiveH: number,
): { paddingPx: number; gapPx: number } {
  const safeResY = Number.isFinite(resY) && resY > 0 ? resY : 1;
  const safeH = Number.isFinite(effectiveH) && effectiveH > 0 ? effectiveH : safeResY;
  const scale = safeH / safeResY;
  const safeMarginV = Number.isFinite(marginV) && marginV > 0 ? marginV : 0;
  const safeGap = Number.isFinite(gap) && gap > 0 ? gap : 0;
  return {
    paddingPx: safeMarginV * scale,
    gapPx: safeGap * scale,
  };
}

export interface SubtitleCoordStyleInput {
  resX: number;
  resY: number;
  align: number;
  marginL: number;
  marginR: number;
  marginV: number;
  gap: number;
  zhFontSize: number;
  otherFontSize: number;
}

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SubtitleCoordHudInput {
  style: SubtitleCoordStyleInput;
  sourceDim: SourceDimensions;
  /** 当前预览布局；缺省按 PC + contain + 当前片源推导。 */
  layout?: PreviewLayout;
  /** DOM 实测：字幕块外框与视频框在预览页中的 CSS 像素矩形。 */
  measured?: { block: RectLike; video: RectLike } | null;
  /** 当前字幕包含哪些行；缺省按双语两行估算。 */
  lines?: { zh?: boolean; other?: boolean };
  /** 字幕画布模式；缺省 `picture`，与旧调用完全兼容。 */
  canvasMode?: SubtitleCanvasMode;
}

export interface SubtitleCoordHud {
  /** PlayRes 坐标系下字幕块的真实位置与边距。 */
  playRes: {
    x: number;
    y: number;
    width: number;
    height: number;
    marginL: number;
    marginR: number;
    marginV: number;
    align: number;
  };
  /** 映射到片源画面像素坐标。 */
  source: {
    width: number;
    height: number;
    bottomGapPx: number;
    topGapPx: number;
    inPicture: boolean;
  };
  /** 设备屏幕上的黑边像素，以及字幕在「当前画布」坐标下的上下间距。 */
  screen: {
    topBarPx: number;
    bottomBarPx: number;
    leftBarPx: number;
    rightBarPx: number;
    hasLetterbox: boolean;
    /** 当前有效画布尺寸（picture = 片源；letterbox = 设备屏幕）。 */
    canvasW: number;
    canvasH: number;
    /** 字幕块在画布坐标下的上 / 下间距（负数代表顶出画布）。 */
    topGapPx: number;
    bottomGapPx: number;
  };
  /** 字幕在「当前画布」中的区域判定。 */
  placement: SubtitlePlacement;
  /** 是否完全落在当前画布内（letterbox 下为设备屏幕四边，而非片源画面）。 */
  inCanvas: boolean;
}

/**
 * 字幕坐标读数：优先用 DOM 实测矩形映射回 PlayRes / 片源像素，
 * 未实测时按 align + margin 估算字幕块位置（避免首帧空白）。
 */
export function computeSubtitleCoordHud(input: SubtitleCoordHudInput): SubtitleCoordHud {
  const s = input.style;
  const resX = Number.isFinite(s.resX) && s.resX > 0 ? s.resX : 1;
  const resY = Number.isFinite(s.resY) && s.resY > 0 ? s.resY : 1;
  const align = Number.isFinite(s.align) ? Math.round(s.align) : 2;
  const marginL = Number.isFinite(s.marginL) && s.marginL > 0 ? s.marginL : 0;
  const marginR = Number.isFinite(s.marginR) && s.marginR > 0 ? s.marginR : 0;
  const marginV = Number.isFinite(s.marginV) && s.marginV > 0 ? s.marginV : 0;
  const gap = Number.isFinite(s.gap) && s.gap > 0 ? s.gap : 0;
  const zhFontSize = Number.isFinite(s.zhFontSize) && s.zhFontSize > 0 ? s.zhFontSize : 0;
  const otherFontSize = Number.isFinite(s.otherFontSize) && s.otherFontSize > 0 ? s.otherFontSize : 0;
  const canvasMode: SubtitleCanvasMode =
    input.canvasMode === 'letterbox' ? 'letterbox' : 'picture';

  const hasZh = input.lines?.zh ?? true;
  const hasOther = input.lines?.other ?? true;
  const availableWidth = Math.max(0, resX - marginL - marginR);
  const estimatedHeight =
    (hasZh ? zhFontSize * 1.3 : 0) +
    (hasOther ? otherFontSize * 1.3 : 0) +
    (hasZh && hasOther ? gap : 0);

  const sourceW =
    Number.isFinite(input.sourceDim.width) && input.sourceDim.width > 0
      ? input.sourceDim.width
      : 1920;
  const sourceH =
    Number.isFinite(input.sourceDim.height) && input.sourceDim.height > 0
      ? input.sourceDim.height
      : 1080;
  const layout =
    input.layout ??
    computePreviewLayout('pc', 'contain', { width: sourceW, height: sourceH });

  const measured = input.measured;
  const validMeasured =
    measured &&
    measured.video.width > 0 &&
    measured.video.height > 0 &&
    measured.block.width > 0 &&
    measured.block.height > 0;

  let x: number;
  let y: number;
  let width: number;
  let height: number;

  if (validMeasured) {
    if (canvasMode === 'letterbox') {
      // letterbox 下字幕层横跨整块屏幕：先把视频框附近的实测坐标换算成屏幕矩形，
      // 再按「PlayRes → 设备屏幕」映射，避免把黑边区字幕误算进片源画面。
      const cssScale =
        layout.videoPx.width > 0 ? measured.video.width / layout.videoPx.width : 1;
      // 屏幕外框 = 视频框外框 + 居中溢出/黑边的一半；contain 下等价于 -bars.*，
      // cover 居中裁切（videoPx > screenPx）下同样精确，避免把居中字幕误判越界。
      const screenLeft =
        measured.video.left + ((layout.videoPx.width - layout.screenPx[0]) / 2) * cssScale;
      const screenTop =
        measured.video.top + ((layout.videoPx.height - layout.screenPx[1]) / 2) * cssScale;
      const screenCssW = layout.screenPx[0] * cssScale;
      const screenCssH = layout.screenPx[1] * cssScale;
      if (screenCssW > 0 && screenCssH > 0) {
        width = (measured.block.width / screenCssW) * resX;
        height = (measured.block.height / screenCssH) * resY;
        x = ((measured.block.left - screenLeft) / screenCssW) * resX;
        y = ((measured.block.top - screenTop) / screenCssH) * resY;
      } else {
        width = (measured.block.width / measured.video.width) * resX;
        height = (measured.block.height / measured.video.height) * resY;
        x = ((measured.block.left - measured.video.left) / measured.video.width) * resX;
        y = ((measured.block.top - measured.video.top) / measured.video.height) * resY;
      }
    } else {
      width = (measured.block.width / measured.video.width) * resX;
      height = (measured.block.height / measured.video.height) * resY;
      x = ((measured.block.left - measured.video.left) / measured.video.width) * resX;
      y = ((measured.block.top - measured.video.top) / measured.video.height) * resY;
    }
  } else {
    width = availableWidth;
    height = estimatedHeight;
    const isLeft = [1, 4, 7].includes(align);
    const isRight = [3, 6, 9].includes(align);
    x = isLeft ? marginL : isRight ? resX - marginR - width : (resX - width) / 2;
    const vertical = align >= 7 ? 'top' : align >= 4 ? 'middle' : 'bottom';
    y =
      vertical === 'top'
        ? marginV
        : vertical === 'middle'
          ? (resY - height) / 2
          : resY - marginV - height;
  }

  width = Math.max(0, width);
  height = Math.max(0, height);
  // 越界检测必须用未截断的原始坐标，否则负 y 被归零后 topGap / bottomGap 会失真。
  const rawX = x;
  const rawY = y;
  x = Math.max(0, Math.min(resX, x));
  y = Math.max(0, Math.min(resY, y));

  const screenW = layout.screenPx[0] > 0 ? layout.screenPx[0] : sourceW;
  const screenH = layout.screenPx[1] > 0 ? layout.screenPx[1] : sourceH;

  // 字幕块在 PlayRes 坐标下映射到片源画面像素的上下间距（picture 模式语义）。
  const pictureTopGapPx = (rawY / resY) * sourceH;
  const pictureBottomGapPx = sourceH - ((rawY + height) / resY) * sourceH;

  // 字幕块在设备屏幕画布下的上下间距（letterbox 语义）。
  const screenTopGapPx = (rawY / resY) * screenH;
  const screenBottomGapPx = screenH - ((rawY + height) / resY) * screenH;
  const screenLeftGapPx = (rawX / resX) * screenW;
  const screenRightGapPx = screenW - ((rawX + width) / resX) * screenW;

  const inScreenCanvas =
    screenBottomGapPx >= -0.5 &&
    screenTopGapPx >= -0.5 &&
    screenLeftGapPx >= -0.5 &&
    screenRightGapPx >= -0.5;
  const rawRightGapPx = sourceW - ((rawX + width) / resX) * sourceW;
  const inPictureCanvas =
    pictureBottomGapPx >= -0.5 &&
    pictureTopGapPx >= -0.5 &&
    rawX >= -0.5 &&
    rawRightGapPx >= -0.5;
  const inCanvas = canvasMode === 'letterbox' ? inScreenCanvas : inPictureCanvas;

  const pictureTop = layout.bars.topPx;
  const pictureBottom = screenH - layout.bars.bottomPx;
  const pictureLeft = layout.bars.leftPx;
  const pictureRight = screenW - layout.bars.rightPx;
  const subTop = screenTopGapPx;
  const subBottom = screenH - screenBottomGapPx;
  const subLeft = screenLeftGapPx;
  const subRight = screenW - screenRightGapPx;

  let placement: SubtitlePlacement;
  if (!inCanvas) {
    placement = 'out-of-canvas';
  } else if (canvasMode === 'letterbox') {
    const abovePicture = subBottom <= pictureTop + 0.5;
    const belowPicture = subTop >= pictureBottom - 0.5;
    const insideVertically = subTop >= pictureTop - 0.5 && subBottom <= pictureBottom + 0.5;
    const insideHorizontally = subLeft >= pictureLeft - 0.5 && subRight <= pictureRight + 0.5;
    if (abovePicture) placement = 'top-bar';
    else if (belowPicture) placement = 'bottom-bar';
    else if (insideVertically && insideHorizontally) placement = 'in-picture';
    else placement = 'straddle';
  } else {
    const inPicture =
      pictureBottomGapPx >= -0.5 && pictureTopGapPx >= -0.5 && inCanvas;
    placement = inPicture ? 'in-picture' : 'out-of-canvas';
  }

  // letterbox 下把屏幕坐标反推回片源画面像素：落在黑边即产生负 gap。
  const letterboxSourceTopGapPx =
    (subTop - layout.bars.topPx) / (layout.videoPx.height > 0 ? layout.videoPx.height : sourceH) * sourceH;
  const letterboxSourceBottomGapPx =
    sourceH -
    ((subBottom - layout.bars.topPx) /
      (layout.videoPx.height > 0 ? layout.videoPx.height : sourceH)) *
      sourceH;

  const sourceTopGapPx =
    canvasMode === 'letterbox' ? letterboxSourceTopGapPx : pictureTopGapPx;
  const sourceBottomGapPx =
    canvasMode === 'letterbox' ? letterboxSourceBottomGapPx : pictureBottomGapPx;
  const inPicture =
    canvasMode === 'letterbox' ? placement === 'in-picture' : inPictureCanvas;

  return {
    playRes: {
      x,
      y,
      width,
      height,
      marginL,
      marginR,
      marginV,
      align,
    },
    source: {
      width: sourceW,
      height: sourceH,
      bottomGapPx: sourceBottomGapPx,
      topGapPx: sourceTopGapPx,
      inPicture,
    },
    screen: {
      topBarPx: layout.bars.topPx,
      bottomBarPx: layout.bars.bottomPx,
      leftBarPx: layout.bars.leftPx,
      rightBarPx: layout.bars.rightPx,
      hasLetterbox:
        layout.bars.topPx > 0.5 ||
        layout.bars.bottomPx > 0.5 ||
        layout.bars.leftPx > 0.5 ||
        layout.bars.rightPx > 0.5,
      canvasW: canvasMode === 'letterbox' ? screenW : sourceW,
      canvasH: canvasMode === 'letterbox' ? screenH : sourceH,
      topGapPx: screenTopGapPx,
      bottomGapPx: screenBottomGapPx,
    },
    placement,
    inCanvas,
  };
}

/** 越界提示文案：只有支持铺满裁切的手机档才提示「切换适应」。 */
export function resolveClipWarningHint(cropped: boolean): string {
  return cropped
    ? '切换「适应」或调整边距可避免被裁掉。'
    : '调整边距或缩小字号可避免超出可视区。';
}

/**
 * 修正描边宽度：`ScaledBorderAndShadow: no` 时描边是视频像素，
 * 预览需按真实 scale 缩小；0 描边保持 0，任何可见描边不低于 0.5px。
 */
export function scaleOutline(outlineWidth: number, scale: number): number {
  if (!Number.isFinite(outlineWidth) || outlineWidth <= 0) return 0;
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(0.5, outlineWidth * s);
}

export function scaleShadow(shadow: number, scale: number): number {
  if (!Number.isFinite(shadow) || shadow <= 0) return 0;
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(0, shadow * s);
}

export function scaleBorderAndShadow(
  outlineWidth: number,
  shadow: number,
  scale: number,
): { outlineWidth: number; shadow: number } {
  return {
    outlineWidth: scaleOutline(outlineWidth, scale),
    shadow: scaleShadow(shadow, scale),
  };
}

export interface FontMetrics {
  /** 字号占画面高百分比。 */
  ratioPct: number;
  /** 换算到 1080p 视频高度的近似像素。 */
  approxPx1080: number;
}

/** 按 PlayResY 计算字号占比，并换算 1080p 下的近似像素。 */
export function computeFontMetrics(
  fontSize: number,
  resY: number,
  referencePxH = 1080,
): FontMetrics {
  if (!Number.isFinite(fontSize) || !Number.isFinite(resY) || resY <= 0 || fontSize < 0) {
    return { ratioPct: 0, approxPx1080: 0 };
  }
  const ratio = fontSize / resY;
  return { ratioPct: ratio * 100, approxPx1080: ratio * referencePxH };
}

export type FontRatioVerdict = 'small' | 'ok' | 'large';

export function classifyFontRatio(
  id: PreviewDeviceId,
  ratioPct: number,
): FontRatioVerdict {
  const { min, max } = getPreviewDevice(id).sizeHint;
  if (!Number.isFinite(ratioPct)) return 'ok';
  if (ratioPct < min) return 'small';
  if (ratioPct > max) return 'large';
  return 'ok';
}

export interface PreviewPreference {
  device: PreviewDeviceId;
  fit: PreviewFit;
  /** `null` 表示跟随设备默认（仅 TV 自动开启安全区）。 */
  safe: boolean | null;
  /** 预览片源画幅预设；与导出 PlayRes 解耦。 */
  sourcePreset: SourcePresetId;
  customSourceW: number;
  customSourceH: number;
  /** 是否显示坐标 HUD / 标尺。 */
  showCoords: boolean;
  /** 字幕画布模式；默认只在片源画面内排版。 */
  canvasMode: SubtitleCanvasMode;
}

export const DEFAULT_PREVIEW_PREFERENCE: PreviewPreference = {
  device: DEFAULT_PREVIEW_DEVICE_ID,
  fit: DEFAULT_PREVIEW_FIT,
  safe: null,
  sourcePreset: DEFAULT_SOURCE_PRESET_ID,
  customSourceW: DEFAULT_CUSTOM_SOURCE.width,
  customSourceH: DEFAULT_CUSTOM_SOURCE.height,
  showCoords: true,
  canvasMode: 'picture',
};

export function isSubtitleCanvasMode(value: unknown): value is SubtitleCanvasMode {
  return value === 'picture' || value === 'letterbox';
}

export function resolveSafeArea(pref: {
  device: PreviewDeviceId;
  safe: boolean | null;
  fit?: PreviewFit;
}): boolean {
  return pref.safe ?? pref.device === 'tv';
}

/**
 * 容忍坏数据：未知设备回退 PC，未知模式回退适应，非法 safe 回退自动；
 * 旧版持久化缺少片源字段时优雅补默认值（16:9 1080p / 自定义 1920×800 / 坐标开）。
 */
export function normalizePreviewPreference(raw: unknown): PreviewPreference {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_PREVIEW_PREFERENCE };
  const parsed = raw as {
    device?: unknown;
    fit?: unknown;
    safe?: unknown;
    sourcePreset?: unknown;
    customSourceW?: unknown;
    customSourceH?: unknown;
    showCoords?: unknown;
    canvasMode?: unknown;
  };
  const device = isPreviewDeviceId(parsed.device)
    ? parsed.device
    : DEFAULT_PREVIEW_DEVICE_ID;
  return {
    device,
    // PC / TV 不支持裁切，统一归一为适应，避免持久化中的脏值让读数自相矛盾。
    fit: supportsFitToggle(device) && isPreviewFit(parsed.fit) ? parsed.fit : DEFAULT_PREVIEW_FIT,
    safe: typeof parsed.safe === 'boolean' ? parsed.safe : null,
    sourcePreset: isSourcePresetId(parsed.sourcePreset)
      ? parsed.sourcePreset
      : DEFAULT_SOURCE_PRESET_ID,
    customSourceW: clampSourceDimension(
      parsed.customSourceW,
      SOURCE_MIN_WIDTH,
      SOURCE_MAX_WIDTH,
      DEFAULT_CUSTOM_SOURCE.width,
    ),
    customSourceH: clampSourceDimension(
      parsed.customSourceH,
      SOURCE_MIN_HEIGHT,
      SOURCE_MAX_HEIGHT,
      DEFAULT_CUSTOM_SOURCE.height,
    ),
    showCoords: typeof parsed.showCoords === 'boolean' ? parsed.showCoords : true,
    canvasMode: isSubtitleCanvasMode(parsed.canvasMode) ? parsed.canvasMode : 'picture',
  };
}

export interface PreviewStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function resolveStorage(storage?: PreviewStorageLike | null): PreviewStorageLike | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** SSR 安全：无 window 或存储不可用时返回默认 PC。 */
export function loadPreviewPreference(
  storage?: PreviewStorageLike | null,
): PreviewPreference {
  const store = resolveStorage(storage);
  if (!store) return { ...DEFAULT_PREVIEW_PREFERENCE };
  try {
    const raw = store.getItem(PREVIEW_PREF_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREVIEW_PREFERENCE };
    return normalizePreviewPreference(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PREVIEW_PREFERENCE };
  }
}

export function savePreviewPreference(
  pref: PreviewPreference,
  storage?: PreviewStorageLike | null,
): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(PREVIEW_PREF_STORAGE_KEY, JSON.stringify(normalizePreviewPreference(pref)));
  } catch {
    // 隐私模式 / 配额满时静默失败，不影响预览。
  }
}
