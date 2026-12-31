import { stripUtf8Bom } from '@/lib/encoding';
import {
  AssConversionConfig,
  AssLineStyle,
  AssStyleConfig,
  sanitizeScaleX,
} from './presets';

export interface AssCue {
  start: number;
  end: number;
  lines: string[];
}

export interface SplitCueResult {
  zh: string | null;
  other: string | null;
}

export interface AssFileInput {
  name: string;
  cues: readonly AssCue[];
}

export interface FileToAssOptions {
  /** 导出前按开始时间重新排序（默认 false，忠实保留 SRT 原始块顺序） */
  sortByStartTime?: boolean;
  /** 是否输出带 UTF-8 BOM 与 CRLF 换行符（Aegisub/PGS 导出要求） */
  withBomAndCrlf?: boolean;
}

function pad(n: number): string {
  return n.toString().padStart(2, '0');
}

export function toMs(h: string, m: string, s: string, ms: string): number {
  const paddedMs = (ms + '000').slice(0, 3);
  return (parseInt(h, 10) * 3600 + parseInt(m, 10) * 60 + parseInt(s, 10)) * 1000 + parseInt(paddedMs, 10);
}

export function msToAssTime(ms: number): string {
  const safeMs = ms < 0 ? 0 : ms;
  const totalCs = Math.round(safeMs / 10);
  const h = Math.floor(totalCs / 360000);
  const mn = Math.floor((totalCs % 360000) / 6000);
  const s = Math.floor((totalCs % 6000) / 100);
  const c = totalCs % 100;
  return `${h}:${pad(mn)}:${pad(s)}.${pad(c)}`;
}

export function msToClock(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(safeMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/**
 * 解析 SRT 文本为结构化时间码条目。
 * 默认不重排块顺序，确保后置歌词块或非单调时间码片段忠实透传。
 */
export function parseSRT(text: string): AssCue[] {
  const normalized = stripUtf8Bom(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) return [];

  const blocks = normalized.split(/\n\s*\n/);
  const cues: AssCue[] = [];
  const timeRe =
    /(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})/;

  for (const block of blocks) {
    const lines = block.split('\n');
    if (lines.length === 0) continue;

    let timeLineIdx = -1;
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      if (timeRe.test(lines[i])) {
        timeLineIdx = i;
        break;
      }
    }
    if (timeLineIdx === -1) continue;

    const m = lines[timeLineIdx].match(timeRe);
    if (!m) continue;

    const startMs = toMs(m[1], m[2], m[3], m[4]);
    const endMs = toMs(m[5], m[6], m[7], m[8]);
    const textLines = lines
      .slice(timeLineIdx + 1)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (textLines.length === 0) continue;
    cues.push({ start: startMs, end: endMs, lines: textLines });
  }

  return cues;
}

export function hexToAssColor(hex: string, alphaHex?: string): string {
  const clean = hex.replace('#', '');
  const r = clean.substring(0, 2);
  const g = clean.substring(2, 4);
  const b = clean.substring(4, 6);
  const a = alphaHex || '00';
  return `&H${a}${b}${g}${r}`.toUpperCase() + '&';
}

/**
 * `[V4+ Styles]` 的 Style 颜色列：标准写法 `&HAABBGGRR`（**不带**末尾 `&`）。
 * mkvtool/astisub 会拒绝 `&H00FFFFFF&` 这种 SSA 尾 `&` 写法。
 */
export function hexToAssStyleColor(hex: string, alphaHex?: string): string {
  return hexToAssColor(hex, alphaHex).replace(/&$/, '');
}

/**
 * 仅转义非 ASS 覆盖标签的普通花括号（如 {笑声}、{music}、{}）；
 * 合法的 ASS 覆盖标签块（如 {\an8}、{\i1}、{\pos(...)}）原样透传。
 */
function escapePlainBraces(text: string): string {
  // 排除嵌套 `{`：`{\an8 {laugh}}` 不是合法覆盖标签，必须整体转义为普通文本。
  const overrideRe = /\{\\[^{}\r\n]+\}/g;
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = overrideRe.exec(text)) !== null) {
    out += text.slice(last, match.index).replace(/\{/g, '(').replace(/\}/g, ')');
    out += match[0];
    last = overrideRe.lastIndex;
  }
  out += text.slice(last).replace(/\{/g, '(').replace(/\}/g, ')');
  return out;
}

export function lineToAssText(raw: string): string {
  let t = escapePlainBraces(raw);
  t = t.replace(
    /<font[^>]*color=["']?#?([0-9a-fA-F]{6})["']?[^>]*>/gi,
    (_, hex: string) => `{\\c${hexToAssColor(hex)}}`,
  );
  t = t.replace(/<\/font>/gi, '{\\c}');
  t = t.replace(/<b>/gi, '{\\b1}').replace(/<\/b>/gi, '{\\b0}');
  t = t.replace(/<i>/gi, '{\\i1}').replace(/<\/i>/gi, '{\\i0}');
  t = t.replace(/<u>/gi, '{\\u1}').replace(/<\/u>/gi, '{\\u0}');
  t = t.replace(/<s>/gi, '{\\s1}').replace(/<\/s>/gi, '{\\s0}');
  t = t.replace(/<[^>]+>/g, '');
  return t;
}

export function stripTagsPlain(raw: string): string {
  return raw.replace(/<[^>]+>/g, '');
}

export function containsChinese(str: string): boolean {
  return /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/.test(str);
}

/**
 * 双行：默认第 1 行为中文、其余行为外语；
 * 单行：根据是否含中文自动归类，避免纯外语单行（如歌词或翻译失败原文）套用到中文样式。
 */
export function splitCue(cue: AssCue): SplitCueResult {
  const lines = cue.lines;
  if (lines.length === 0) return { zh: null, other: null };
  if (lines.length === 1) {
    return containsChinese(lines[0])
      ? { zh: lines[0], other: null }
      : { zh: null, other: lines[0] };
  }
  return { zh: lines[0], other: lines.slice(1).join('\\N') };
}

export function isLyricCue(cue: AssCue, lyricSymbols = '♪'): boolean {
  const syms = lyricSymbols || '♪';
  return cue.lines.some((l) => [...syms].some((ch) => l.includes(ch)));
}

function safeNonNegativeInt(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : fallback;
}

interface ResolvedStyleMargins {
  primaryMarginV: number;
  secondaryMarginV: number;
}

/**
 * 显式 `primaryMarginV` / `secondaryMarginV` 模式：与 Rust `subtitle.rs` 的样式边距解析保持一致。
 * 两个字段均未设置时返回 null，确保旧配置导出结果 100% 不变。
 */
function resolveExplicitStyleMargins(
  style: AssStyleConfig,
  bilingualSplit: boolean,
): ResolvedStyleMargins | null {
  const hasPrimary = style.primaryMarginV !== undefined && style.primaryMarginV !== null;
  const hasSecondary = style.secondaryMarginV !== undefined && style.secondaryMarginV !== null;
  if (!hasPrimary && !hasSecondary) return null;

  const resY = safeNonNegativeInt(style.resY, 288);
  const maxMarginV = Math.floor(resY / 2);
  const baseRaw = safeNonNegativeInt(style.marginV, 0);
  const baseMarginV = Math.min(baseRaw, maxMarginV);
  const primarySize = safeNonNegativeInt(style.zh.fontSize, 0);
  const secondarySize = safeNonNegativeInt(style.other.fontSize, 0);
  const gap = safeNonNegativeInt(style.gap, 0);
  const primary = hasPrimary
    ? safeNonNegativeInt(style.primaryMarginV, 0)
    : undefined;
  const secondary = hasSecondary
    ? safeNonNegativeInt(style.secondaryMarginV, 0)
    : undefined;
  const isTopAlignment = style.align >= 7 && style.align <= 9;

  if (!bilingualSplit) {
    return {
      primaryMarginV: Math.min(primary ?? baseMarginV, maxMarginV),
      secondaryMarginV: Math.min(secondary ?? baseMarginV, maxMarginV),
    };
  }

  if (primary !== undefined && secondary !== undefined) {
    return {
      primaryMarginV: Math.min(primary, maxMarginV),
      secondaryMarginV: Math.min(secondary, maxMarginV),
    };
  }
  if (primary !== undefined) {
    const resolvedPrimary = Math.min(primary, maxMarginV);
    let resolvedSecondary: number;
    if (isTopAlignment) {
      const desired = resolvedPrimary + primarySize + gap;
      const ceiling = Math.min(resY, Math.max(resY - secondarySize, resolvedPrimary + 1));
      resolvedSecondary = Math.min(
        resY,
        Math.max(resolvedPrimary + 1, Math.min(desired, ceiling)),
      );
    } else {
      resolvedSecondary = baseMarginV;
    }
    return { primaryMarginV: resolvedPrimary, secondaryMarginV: resolvedSecondary };
  }
  const resolvedSecondary = Math.min(secondary as number, maxMarginV);
  let resolvedPrimary: number;
  if (isTopAlignment) {
    resolvedPrimary = baseMarginV;
  } else {
    const desired = resolvedSecondary + secondarySize + gap;
    const ceiling = Math.min(resY, Math.max(resY - primarySize, resolvedSecondary + 1));
    resolvedPrimary = Math.min(
      resY,
      Math.max(resolvedSecondary + 1, Math.min(desired, ceiling)),
    );
  }
  return { primaryMarginV: resolvedPrimary, secondaryMarginV: resolvedSecondary };
}

interface ExplicitMiddlePositions {
  x: number;
  primaryY: number;
  secondaryY: number;
}

/** 中部对齐（4..6）在显式边距模式下按 Rust 语义输出分离的 `\pos(x,y)`。 */
function resolveExplicitMiddlePositions(style: AssStyleConfig): ExplicitMiddlePositions | null {
  if (!(style.align >= 4 && style.align <= 6)) return null;
  const hasPrimary = style.primaryMarginV !== undefined && style.primaryMarginV !== null;
  const hasSecondary = style.secondaryMarginV !== undefined && style.secondaryMarginV !== null;
  if (!hasPrimary && !hasSecondary) return null;

  const resX = Math.max(1, safeNonNegativeInt(style.resX, 384));
  const resY = safeNonNegativeInt(style.resY, 288);
  const primarySize = safeNonNegativeInt(style.zh.fontSize, 0);
  const secondarySize = safeNonNegativeInt(style.other.fontSize, 0);
  const gap = safeNonNegativeInt(style.gap, 0);
  const marginL = Math.min(safeNonNegativeInt(style.marginL, 0), resX);
  const marginR = Math.min(safeNonNegativeInt(style.marginR, 0), resX);
  const x =
    style.align === 4
      ? marginL
      : style.align === 6
        ? Math.max(0, resX - marginR)
        : Math.trunc(resX / 2);

  const separation = Math.max(
    1,
    Math.min(resY, Math.floor((primarySize + secondarySize) / 2) + gap),
  );
  const maxStartY = Math.max(0, resY - separation);
  let primaryY: number;
  let secondaryY: number;
  if (hasPrimary) {
    primaryY = Math.min(safeNonNegativeInt(style.primaryMarginV, 0), maxStartY);
    secondaryY = primaryY + separation;
  } else {
    const secondaryRaw = safeNonNegativeInt(style.secondaryMarginV, 0);
    secondaryY = Math.min(resY, Math.max(secondaryRaw, separation));
    primaryY = secondaryY - separation;
  }
  return { x, primaryY, secondaryY };
}

export function buildStyleLine(
  name: string,
  sub: AssLineStyle,
  marginV: number,
  shared: Pick<AssStyleConfig, 'align' | 'marginL' | 'marginR' | 'encoding'>,
): string {
  const primary = hexToAssStyleColor(sub.color);
  const outline = hexToAssStyleColor(sub.outlineColor);
  const back = hexToAssStyleColor('000000', '80');
  const boldVal = sub.bold ? -1 : 0;
  const italicVal = sub.italic ? -1 : 0;
  const scaleX = sanitizeScaleX(sub.scaleX);
  return (
    `Style: ${name},${sub.font},${sub.fontSize},${primary},${primary},${outline},${back},` +
    `${boldVal},${italicVal},0,0,${scaleX},100,0,0,1,${sub.outlineWidth},${sub.shadow},` +
    `${shared.align},${shared.marginL},${shared.marginR},${Math.round(marginV)},${shared.encoding}`
  );
}

export function buildAssHeader(config: AssConversionConfig, title: string): string {
  const { style, lyric } = config;
  const lyricPos = lyric.position;
  const lyricShared = {
    align: lyricPos.align,
    marginL: lyricPos.marginL,
    marginR: lyricPos.marginR,
    encoding: style.encoding,
  };
  const lyricStyleLine = lyric.enabled
    ? '\n' + buildStyleLine('Lyric', lyric.zh, lyricPos.marginV, lyricShared)
    : '';

  const separateLayers = Boolean(style.bilingualSeparateLayers);
  const explicitMargins = resolveExplicitStyleMargins(style, separateLayers);
  const primaryMarginV = explicitMargins
    ? explicitMargins.primaryMarginV
    : style.marginV;
  const secondaryMarginV = explicitMargins
    ? explicitMargins.secondaryMarginV
    : style.marginV;
  const mainStyleLines = separateLayers
    ? [
        buildStyleLine('Default', style.zh, primaryMarginV, style),
        buildStyleLine('Secondary', style.other, secondaryMarginV, style),
      ].join('\n')
    : buildStyleLine('Bilingual', style.zh, primaryMarginV, style);

  const ycbcrMatrix =
    style.resX >= 1280 || style.resY >= 720 ? 'TV.709' : 'TV.601';

  return `[Script Info]
Title: ${title}
ScriptType: v4.00+
WrapStyle: 0
ScaledBorderAndShadow: no
YCbCr Matrix: ${ycbcrMatrix}
PlayResX: ${style.resX}
PlayResY: ${style.resY}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${mainStyleLines}${lyricStyleLine}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
}

export function otherOverrideTag(sub: AssLineStyle, baseScaleX = 100): string {
  const primary = hexToAssColor(sub.color);
  const b = sub.bold ? 1 : 0;
  const i = sub.italic ? 1 : 0;
  const scaleX = sanitizeScaleX(sub.scaleX);
  const inheritedScaleX = sanitizeScaleX(baseScaleX);
  const scaleTag =
    scaleX !== 100 || scaleX !== inheritedScaleX ? `\\fscx${scaleX}` : '';
  return `{\\fn${sub.font}\\fs${sub.fontSize}${scaleTag}\\b${b}\\i${i}\\c${primary}\\bord${sub.outlineWidth}\\shad${sub.shadow}\\blur0}`;
}

function isFullwidthPunctuation(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  );
}

/** 估计单个可见字符的相对宽度（单位为字号倍数，与 Rust 端算法保持一致）。 */
function estimatedCharWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x2e80 || isFullwidthPunctuation(code)) return 1.0;
  if (ch === ' ') return 0.3;
  if ("iIljft1.,!|:;'".includes(ch)) return 0.28;
  if (code >= 0x41 && code <= 0x5a) return 0.62;
  if ((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39)) return 0.52;
  return 0.58;
}

/** 仅测量可见文本宽度：忽略成对 `{...}` 覆盖标签块（未闭合 `{` 视为普通可见文本），`\h` 视作空格。 */
export function estimateAssLineWidth(lineText: string, fontSize: number): number {
  let width = 0;
  const chars = Array.from(lineText);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === '{') {
      const closeIdx = chars.indexOf('}', i + 1);
      if (closeIdx !== -1) {
        i = closeIdx;
        continue;
      }
    }
    if (ch === '\\' && chars[i + 1] === 'h') {
      i += 1;
      width += 0.3 * fontSize;
      continue;
    }
    width += estimatedCharWidth(ch) * fontSize;
  }
  return width;
}

/**
 * 计算超长行自动微缩的 ASS 覆盖标签。
 * 正常行返回 null，不注入任何额外标签。
 */
export function computeAutoFitOverride(
  lineText: string,
  fontSize: number,
  playResX: number,
  marginL: number,
  marginR: number,
  baseScaleX = 100,
): string | null {
  if (
    !Number.isFinite(fontSize) ||
    fontSize <= 0 ||
    !Number.isFinite(playResX) ||
    playResX <= 0
  ) {
    return null;
  }
  const availWidth = playResX - marginL - marginR;
  if (availWidth <= 0) return null;
  const safeWidth = availWidth * 0.85;
  const safeBaseScaleX = sanitizeScaleX(baseScaleX);
  const estimatedWidth = estimateAssLineWidth(lineText, fontSize);
  const effectiveWidth = estimatedWidth * (safeBaseScaleX / 100);
  if (effectiveWidth <= safeWidth) return null;

  const ratio = safeWidth / effectiveWidth;
  const minFscx = Math.max(20, Math.floor(safeBaseScaleX * 0.78));
  const targetFscx = Math.floor(safeBaseScaleX * ratio);
  if (
    targetFscx >= minFscx &&
    targetFscx < safeBaseScaleX &&
    estimatedWidth * (targetFscx / 100) <= safeWidth
  ) {
    return `{\\fscx${targetFscx}}`;
  }

  const fscx = Math.min(
    safeBaseScaleX,
    Math.max(20, Math.floor(safeBaseScaleX * 0.8)),
  );
  const actualWidthAtFscx = estimatedWidth * (fscx / 100);
  let fs = fontSize;
  if (actualWidthAtFscx > safeWidth) {
    const minFs = Math.max(12, Math.floor(fontSize * 0.8));
    fs = Math.max(
      minFs,
      Math.min(fontSize, Math.floor(fontSize * (safeWidth / actualWidthAtFscx))),
    );
  }
  const tags: string[] = [];
  if (fscx !== safeBaseScaleX) tags.push(`\\fscx${fscx}`);
  if (fs < fontSize) tags.push(`\\fs${fs}`);
  if (tags.length === 0) return null;
  return `{${tags.join('')}}`;
}

/** 把覆盖标签合并进行首已有的 `{...}` 块（不破坏 `{\an8}` / `otherOverrideTag`），否则前置新块。 */
function appendOverrideTags(segment: string, innerTags: string): string {
  if (!innerTags) return segment;
  if (segment.startsWith('{')) {
    const closeIdx = segment.indexOf('}');
    if (closeIdx !== -1) {
      return `{${segment.slice(1, closeIdx)}${innerTags}}${segment.slice(closeIdx + 1)}`;
    }
  }
  return `{${innerTags}}${segment}`;
}

/** 把覆盖标签插入行首已有 `{...}` 块最前（如 `\pos(...)`），否则前置新块。 */
function prependOverrideTags(segment: string, innerTags: string): string {
  if (!innerTags) return segment;
  if (segment.startsWith('{')) {
    const closeIdx = segment.indexOf('}');
    if (closeIdx !== -1) {
      return `{${innerTags}${segment.slice(1, closeIdx)}}${segment.slice(closeIdx + 1)}`;
    }
  }
  return `{${innerTags}}${segment}`;
}

interface AutoFitState {
  prevScaled: boolean;
  prevSetFs: boolean;
}

function createAutoFitState(): AutoFitState {
  return { prevScaled: false, prevSetFs: false };
}

/**
 * 对单行 ASS 文本（可含 `\N` 多视觉行）做自动微缩：
 * 每个视觉行独立测量；上一行被缩放时在下一行显式复位，防止 `\fscx` / `\fs` 跨 `\N` 泄漏。
 */
function applyAutoFitToLine(
  assLineText: string,
  fontSize: number,
  playResX: number,
  marginL: number,
  marginR: number,
  state: AutoFitState,
  baseScaleX = 100,
): string {
  const safeBaseScaleX = sanitizeScaleX(baseScaleX);
  const parts = assLineText.split(/(\\N)/);
  for (let i = 0; i < parts.length; i += 2) {
    const segment = parts[i];
    const override = computeAutoFitOverride(
      segment,
      fontSize,
      playResX,
      marginL,
      marginR,
      safeBaseScaleX,
    );
    const overrideInner = override ? override.slice(1, -1) : '';
    const resetInner =
      (state.prevScaled ? `\\fscx${safeBaseScaleX}` : '') +
      (state.prevSetFs ? `\\fs${fontSize}` : '');
    const innerTags = `${resetInner}${overrideInner}`;
    if (innerTags) {
      parts[i] = appendOverrideTags(segment, innerTags);
    }
    state.prevScaled = override !== null;
    state.prevSetFs = override !== null && /\\fs\d/.test(override);
  }
  return parts.join('');
}

/** 统计已转换 ASS 文本的视觉行数：只计闭合 `{...}` 覆盖块之外的硬换行 `\N`。 */
function countAssVisualLines(assText: string): number {
  let lines = 1;
  for (let i = 0; i < assText.length; i += 1) {
    const ch = assText[i];
    if (ch === '{') {
      const closeIdx = assText.indexOf('}', i + 1);
      if (closeIdx !== -1) {
        i = closeIdx;
        continue;
      }
    }
    if (ch === '\\' && assText[i + 1] === 'N') {
      lines += 1;
      i += 1;
    }
  }
  return lines;
}

export function cueToDialogues(cue: AssCue, config: AssConversionConfig): string[] {
  const { zh, other } = splitCue(cue);
  const start = msToAssTime(cue.start);
  const end = msToAssTime(cue.end);
  const out: string[] = [];

  const isLyric = config.lyric.enabled && isLyricCue(cue, config.lyric.symbols);
  const separateLayers = Boolean(config.style.bilingualSeparateLayers) && !isLyric;
  const styleName = isLyric ? 'Lyric' : 'Bilingual';
  const zhStyle = isLyric ? config.lyric.zh : config.style.zh;
  const otherStyle = isLyric ? config.lyric.other : config.style.other;

  const autoFit = Boolean(config.style.autoFitLongLine);
  const marginL = isLyric ? config.lyric.position.marginL : config.style.marginL;
  const marginR = isLyric ? config.lyric.position.marginR : config.style.marginR;
  const fitLine = (
    text: string,
    fontSize: number,
    state: AutoFitState,
    baseScaleX: number,
  ): string =>
    autoFit
      ? applyAutoFitToLine(
          text,
          fontSize,
          config.style.resX,
          marginL,
          marginR,
          state,
          baseScaleX,
        )
      : text;

  if (separateLayers) {
    const align = config.style.align;
    const resX = config.style.resX;
    const resY = config.style.resY;
    const baseMarginV = config.style.marginV;
    const gap = config.style.gap;
    const explicitMargins = resolveExplicitStyleMargins(config.style, true);
    if (zh !== null && other !== null) {
      const zhAssText = lineToAssText(zh);
      const otherAssText = lineToAssText(other);
      const zhBlockH = countAssVisualLines(zhAssText) * zhStyle.fontSize;
      const otherBlockH = countAssVisualLines(otherAssText) * otherStyle.fontSize;
      let zhEventMarginV = 0;
      let otherEventMarginV = 0;
      let zhPosTag = '';
      let otherPosTag = '';
      if (explicitMargins) {
        const middlePositions = resolveExplicitMiddlePositions(config.style);
        if (middlePositions) {
          zhPosTag = `\\pos(${middlePositions.x},${middlePositions.primaryY})`;
          otherPosTag = `\\pos(${middlePositions.x},${middlePositions.secondaryY})`;
        }
      } else if (align >= 7 && align <= 9) {
        otherEventMarginV = Math.min(resY, Math.round(baseMarginV + zhBlockH + gap));
      } else if (align >= 1 && align <= 3) {
        zhEventMarginV = Math.min(resY, Math.round(baseMarginV + otherBlockH + gap));
      } else {
        const x =
          align === 4 ? config.style.marginL : align === 6 ? resX - config.style.marginR : Math.round(resX / 2);
        const zhY = Math.round(resY / 2 - (otherBlockH + gap) / 2);
        const otherY = Math.round(resY / 2 + (zhBlockH + gap) / 2);
        zhPosTag = `\\pos(${x},${zhY})`;
        otherPosTag = `\\pos(${x},${otherY})`;
      }
      const zhFitState = createAutoFitState();
      const fittedZh = prependOverrideTags(
        fitLine(zhAssText, zhStyle.fontSize, zhFitState, zhStyle.scaleX),
        zhPosTag,
      );
      out.push(
        `Dialogue: 1,${start},${end},Default,,0,0,${zhEventMarginV},,${fittedZh}`,
      );
      const otherFitState = createAutoFitState();
      const fittedOther = prependOverrideTags(
        fitLine(otherAssText, otherStyle.fontSize, otherFitState, otherStyle.scaleX),
        otherPosTag,
      );
      out.push(
        `Dialogue: 0,${start},${end},Secondary,,0,0,${otherEventMarginV},,${fittedOther}`,
      );
    } else if (zh !== null) {
      const fitState = createAutoFitState();
      const text = fitLine(lineToAssText(zh), zhStyle.fontSize, fitState, zhStyle.scaleX);
      out.push(`Dialogue: 0,${start},${end},Default,,0,0,0,,${text}`);
    } else if (other !== null) {
      const fitState = createAutoFitState();
      const text = fitLine(
        lineToAssText(other),
        otherStyle.fontSize,
        fitState,
        otherStyle.scaleX,
      );
      out.push(`Dialogue: 0,${start},${end},Secondary,,0,0,0,,${text}`);
    }
    return out;
  }

  if (zh !== null && other !== null) {
    const zhText = isLyric
      ? `{\\fn${zhStyle.font}\\fs${zhStyle.fontSize}\\b${zhStyle.bold ? 1 : 0}\\i${zhStyle.italic ? 1 : 0}\\c${hexToAssColor(zhStyle.color)}\\bord${zhStyle.outlineWidth}\\shad${zhStyle.shadow}}${lineToAssText(zh)}`
      : lineToAssText(zh);
    const fitState = createAutoFitState();
    const fittedZh = fitLine(zhText, zhStyle.fontSize, fitState, zhStyle.scaleX);
    const fittedOther = fitLine(
      `${otherOverrideTag(otherStyle, zhStyle.scaleX)}${lineToAssText(other)}`,
      otherStyle.fontSize,
      fitState,
      otherStyle.scaleX,
    );
    const text = `${fittedZh}\\N${fittedOther}`;
    out.push(`Dialogue: 0,${start},${end},${styleName},,0,0,0,,${text}`);
  } else if (zh !== null) {
    const fitState = createAutoFitState();
    const text = fitLine(lineToAssText(zh), zhStyle.fontSize, fitState, zhStyle.scaleX);
    out.push(`Dialogue: 0,${start},${end},${styleName},,0,0,0,,${text}`);
  } else if (other !== null) {
    const fitState = createAutoFitState();
    const text = fitLine(
      `${otherOverrideTag(otherStyle, zhStyle.scaleX)}${lineToAssText(other)}`,
      otherStyle.fontSize,
      fitState,
      otherStyle.scaleX,
    );
    out.push(`Dialogue: 0,${start},${end},${styleName},,0,0,0,,${text}`);
  }
  return out;
}

export function sortCuesByStartTime(cues: readonly AssCue[]): AssCue[] {
  return cues
    .map((cue, originalIndex) => ({ cue, originalIndex }))
    .sort((a, b) => {
      if (a.cue.start !== b.cue.start) return a.cue.start - b.cue.start;
      if (a.cue.end !== b.cue.end) return a.cue.end - b.cue.end;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.cue);
}

/**
 * 强制添加 UTF-8 BOM 并统一换行为 CRLF (\r\n)，满足 Aegisub 与 PGS 工具兼容性要求。
 */
export function formatAssForExport(content: string): string {
  const withoutBom = stripUtf8Bom(content);
  const crlf = withoutBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
  return `\uFEFF${crlf}`;
}

export function fileToAss(
  file: AssFileInput,
  config: AssConversionConfig,
  options?: FileToAssOptions,
): string {
  const cues = options?.sortByStartTime ? sortCuesByStartTime(file.cues) : file.cues;
  const title = file.name.replace(/\.srt$/i, '');
  const header = buildAssHeader(config, title);
  const body = cues.map((c) => cueToDialogues(c, config).join('\n')).join('\n');
  const raw = `${header}${body}\n`;

  if (options?.withBomAndCrlf) {
    return formatAssForExport(raw);
  }
  return raw;
}

/**
 * 生成直接可落盘/打包下载的 .ass 文本（强制 UTF-8 BOM + CRLF）。
 */
export function exportAssFile(
  file: AssFileInput,
  config: AssConversionConfig,
  options?: Omit<FileToAssOptions, 'withBomAndCrlf'>,
): string {
  return fileToAss(file, config, { ...options, withBomAndCrlf: true });
}
