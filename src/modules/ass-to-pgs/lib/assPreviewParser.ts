/**
 * ASS 真实视频字幕预览解析器（纯函数，无 DOM 依赖）。
 * 负责解析 PlayRes、样式表、对白与常用覆写标签，输出可用于 Canvas 预览的结构化数据。
 */

export interface AssPreviewStyle {
  name: string;
  fontName: string;
  fontSize: number;
  primaryColor: string;
  outlineColor: string;
  backColor: string;
  bold: boolean;
  italic: boolean;
  outline: number;
  shadow: number;
  alignment: number;
  marginL: number;
  marginR: number;
  marginV: number;
  borderStyle: number;
}

export interface AssStyledSegment {
  text: string;
  bold: boolean;
  italic: boolean;
  fontName: string;
  fontSize: number;
  primaryColor: string;
  outlineColor: string;
  outline: number;
  shadow: number;
  alignment: number;
}

export interface AssPreviewCue {
  id: string;
  layer: number;
  startMs: number;
  endMs: number;
  styleName: string;
  marginL: number;
  marginR: number;
  marginV: number;
  plainText: string;
  overrideAlign?: number;
  pos?: { x: number; y: number };
  segments: AssStyledSegment[];
}

export interface ParsedAssPreview {
  playResX: number;
  playResY: number;
  scaledBorderAndShadow: boolean;
  styles: Record<string, AssPreviewStyle>;
  dialogues: AssPreviewCue[];
  /** `dialogues` 的别名，便于按语义取用。 */
  cues: AssPreviewCue[];
}

const DEFAULT_FALLBACK_RGBA = 'rgba(255, 255, 255, 1)';
const DEFAULT_PRIMARY_COLOR = 'rgba(255, 255, 255, 1)';
const DEFAULT_OUTLINE_COLOR = 'rgba(0, 0, 0, 1)';
const DEFAULT_BACK_COLOR = 'rgba(0, 0, 0, 1)';

const ASS_COLOR_RE = /^(?:&H|H)?([0-9a-f]{1,8})&?$/i;
const ASS_TIME_RE = /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/;
const SECTION_RE = /^\s*\[([^\]]+)\]\s*$/;

function makeDefaultStyle(name = 'Default'): AssPreviewStyle {
  return {
    name,
    fontName: 'Arial',
    fontSize: 48,
    primaryColor: DEFAULT_PRIMARY_COLOR,
    outlineColor: DEFAULT_OUTLINE_COLOR,
    backColor: DEFAULT_BACK_COLOR,
    bold: false,
    italic: false,
    outline: 2,
    shadow: 0,
    alignment: 2,
    marginL: 0,
    marginR: 0,
    marginV: 0,
    borderStyle: 1,
  };
}

/**
 * 解析 ASS 颜色（`&HAABBGGRR` / `&HBBGGRR`）为 CSS rgba。
 * ASS 的 alpha 为反相：0x00 完全不透明，0xFF 完全透明。
 */
export function parseAssColorToRgba(assColor: string): string {
  if (typeof assColor !== 'string') return DEFAULT_FALLBACK_RGBA;
  const match = ASS_COLOR_RE.exec(assColor.trim());
  if (!match) return DEFAULT_FALLBACK_RGBA;
  const hex = match[1] ?? '';
  let a = 0;
  let b = 0;
  let g = 0;
  let r = 0;
  if (hex.length <= 6) {
    const padded = hex.padStart(6, '0');
    b = parseInt(padded.slice(0, 2), 16);
    g = parseInt(padded.slice(2, 4), 16);
    r = parseInt(padded.slice(4, 6), 16);
  } else {
    const padded = hex.padStart(8, '0');
    a = parseInt(padded.slice(0, 2), 16);
    b = parseInt(padded.slice(2, 4), 16);
    g = parseInt(padded.slice(4, 6), 16);
    r = parseInt(padded.slice(6, 8), 16);
  }
  const cssAlpha = Math.round(((255 - a) / 255) * 1000) / 1000;
  return `rgba(${r}, ${g}, ${b}, ${cssAlpha})`;
}

/** 解析 ASS 时间戳 `H:MM:SS.cc`，厘秒 × 10 转为毫秒。 */
export function parseAssTimestampMs(ts: string): number | null {
  if (typeof ts !== 'string') return null;
  const match = ASS_TIME_RE.exec(ts.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fraction = match[4] ?? '';
  const millis =
    fraction.length === 0
      ? 0
      : fraction.length === 1
        ? Number(fraction) * 100
        : fraction.length === 2
          ? Number(fraction) * 10
          : Number(fraction);
  if ([hours, minutes, seconds].some((value) => !Number.isFinite(value))) return null;
  return (hours * 3600 + minutes * 60 + seconds) * 1000 + millis;
}

function splitAssFields(payload: string, fieldCount: number): string[] {
  const parts = payload.split(',');
  if (fieldCount <= 0 || parts.length <= fieldCount) return parts;
  return [...parts.slice(0, fieldCount - 1), parts.slice(fieldCount - 1).join(',')];
}

function parseNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseAssFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed)) return false;
  return parsed !== 0;
}

function parseAssAlignment(value: string | undefined, fallback = 2): number {
  const parsed = parseNumber(value, fallback);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 9) return fallback;
  return parsed;
}

function parseStyleLine(
  fields: string[],
  format: string[],
): AssPreviewStyle | null {
  const get = (key: string): string | undefined => {
    const index = format.indexOf(key);
    return index >= 0 ? fields[index] : undefined;
  };
  const rawName = get('name');
  if (!rawName || !rawName.trim()) return null;
  const name = rawName.trim();
  const base = makeDefaultStyle(name);
  const primaryRaw = get('primarycolour');
  const outlineRaw = get('outlinecolour');
  const backRaw = get('backcolour');
  return {
    name,
    fontName: (get('fontname') ?? base.fontName).trim() || base.fontName,
    fontSize: parseNumber(get('fontsize'), base.fontSize),
    primaryColor: primaryRaw ? parseAssColorToRgba(primaryRaw) : base.primaryColor,
    outlineColor: outlineRaw ? parseAssColorToRgba(outlineRaw) : base.outlineColor,
    backColor: backRaw ? parseAssColorToRgba(backRaw) : base.backColor,
    bold: parseAssFlag(get('bold')),
    italic: parseAssFlag(get('italic')),
    outline: parseNumber(get('outline'), base.outline),
    shadow: parseNumber(get('shadow'), base.shadow),
    alignment: parseAssAlignment(get('alignment'), base.alignment),
    marginL: parseNumber(get('marginl'), base.marginL),
    marginR: parseNumber(get('marginr'), base.marginR),
    marginV: parseNumber(get('marginv'), base.marginV),
    borderStyle: parseNumber(get('borderstyle'), base.borderStyle),
  };
}

interface StyleState {
  bold: boolean;
  italic: boolean;
  fontName: string;
  fontSize: number;
  primaryColor: string;
  outlineColor: string;
  outline: number;
  shadow: number;
  alignment: number;
}

function stateFromStyle(style: AssPreviewStyle): StyleState {
  return {
    bold: style.bold,
    italic: style.italic,
    fontName: style.fontName,
    fontSize: style.fontSize,
    primaryColor: style.primaryColor,
    outlineColor: style.outlineColor,
    outline: style.outline,
    shadow: style.shadow,
    alignment: style.alignment,
  };
}

function lookupStyle(
  styles: Record<string, AssPreviewStyle>,
  styleName: string,
): AssPreviewStyle | undefined {
  if (Object.prototype.hasOwnProperty.call(styles, styleName)) return styles[styleName];
  const lower = styleName.trim().toLowerCase();
  for (const key of Object.keys(styles)) {
    if (key.toLowerCase() === lower) return styles[key];
  }
  return undefined;
}

function applyOverrideTag(
  tag: string,
  state: StyleState,
  baseStyle: AssPreviewStyle,
  styles: Record<string, AssPreviewStyle>,
  cue: { overrideAlign?: number; pos?: { x: number; y: number } },
  drawing: { active: boolean },
): void {
  const trimmed = tag.trim();
  if (!trimmed) return;

  const resetMatch = /^r(.*)$/i.exec(trimmed);
  if (resetMatch) {
    // \r 或 \rStyleName：重置为基准样式（或指定样式）。
    const named = (resetMatch[1] ?? '').trim();
    const target = named ? lookupStyle(styles, named) ?? baseStyle : baseStyle;
    Object.assign(state, stateFromStyle(target));
    return;
  }

  const stripColorValue = (value: string): string =>
    value.trim().replace(/^&?H/i, '').replace(/&$/, '');

  const anMatch = /^an(.*)$/i.exec(trimmed);
  if (anMatch) {
    const align = parseAssAlignment(anMatch[1], 0);
    if (align >= 1 && align <= 9) {
      state.alignment = align;
      cue.overrideAlign = align;
    }
    return;
  }
  const legacyAlignMatch = /^a(\d+)$/i.exec(trimmed);
  if (legacyAlignMatch) {
    // 旧版 \aN 对齐标签映射到 numpad 对齐。
    const legacy = Number(legacyAlignMatch[1]);
    const legacyMap: Record<number, number> = {
      1: 1,
      2: 2,
      3: 3,
      5: 7,
      6: 8,
      7: 9,
      9: 4,
      10: 5,
      11: 6,
    };
    const mapped = legacyMap[legacy];
    if (mapped) {
      state.alignment = mapped;
      cue.overrideAlign = mapped;
    }
    return;
  }
  const posMatch = /^pos\((.*)\)$/i.exec(trimmed);
  if (posMatch) {
    const coords = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(posMatch[1] ?? '');
    if (coords) {
      cue.pos = { x: Number(coords[1]), y: Number(coords[2]) };
    }
    return;
  }
  const borderMatch = /^bord(.*)$/i.exec(trimmed);
  if (borderMatch) {
    const value = Number(borderMatch[1]);
    if (Number.isFinite(value) && value >= 0) state.outline = value;
    return;
  }
  const boldMatch = /^b(.*)$/i.exec(trimmed);
  if (boldMatch) {
    const value = (boldMatch[1] ?? '').trim();
    state.bold = value !== '' && Number(value) !== 0;
    return;
  }
  const italicMatch = /^i(.*)$/i.exec(trimmed);
  if (italicMatch) {
    const value = (italicMatch[1] ?? '').trim();
    state.italic = value !== '' && Number(value) !== 0;
    return;
  }
  const fontNameMatch = /^fn(.*)$/i.exec(trimmed);
  if (fontNameMatch) {
    state.fontName = (fontNameMatch[1] ?? '').trim() || baseStyle.fontName;
    return;
  }
  const fontSizeMatch = /^fs(.*)$/i.exec(trimmed);
  if (fontSizeMatch) {
    const size = Number(fontSizeMatch[1]);
    state.fontSize = Number.isFinite(size) && size > 0 ? size : baseStyle.fontSize;
    return;
  }
  const outlineColorMatch = /^3c(.*)$/i.exec(trimmed);
  if (outlineColorMatch) {
    state.outlineColor = parseAssColorToRgba(stripColorValue(outlineColorMatch[1] ?? ''));
    return;
  }
  const primaryColorMatch = /^(?:1)?c(.*)$/i.exec(trimmed);
  if (primaryColorMatch) {
    state.primaryColor = parseAssColorToRgba(stripColorValue(primaryColorMatch[1] ?? ''));
    return;
  }
  const shadowMatch = /^shad(.*)$/i.exec(trimmed);
  if (shadowMatch) {
    const value = Number(shadowMatch[1]);
    if (Number.isFinite(value) && value >= 0) state.shadow = value;
    return;
  }
  const drawingMatch = /^p(\d+)$/i.exec(trimmed);
  if (drawingMatch) {
    drawing.active = Number(drawingMatch[1]) > 0;
    return;
  }
}

function pushTextSegments(
  rawText: string,
  state: StyleState,
  segments: AssStyledSegment[],
): void {
  if (!rawText) return;
  const normalized = rawText.replace(/\\N/g, '\n').replace(/\\n/g, '\n').replace(/\\h/g, ' ');
  if (!normalized) return;
  segments.push({
    text: normalized,
    bold: state.bold,
    italic: state.italic,
    fontName: state.fontName,
    fontSize: state.fontSize,
    primaryColor: state.primaryColor,
    outlineColor: state.outlineColor,
    outline: state.outline,
    shadow: state.shadow,
    alignment: state.alignment,
  });
}

function parseCueText(
  rawText: string,
  baseStyle: AssPreviewStyle,
  styles: Record<string, AssPreviewStyle>,
): {
  plainText: string;
  overrideAlign?: number;
  pos?: { x: number; y: number };
  segments: AssStyledSegment[];
} {
  const state = stateFromStyle(baseStyle);
  const cue: { overrideAlign?: number; pos?: { x: number; y: number } } = {};
  const drawing = { active: false };
  const segments: AssStyledSegment[] = [];
  let cursor = 0;

  while (cursor < rawText.length) {
    const open = rawText.indexOf('{', cursor);
    if (open < 0) {
      if (!drawing.active) pushTextSegments(rawText.slice(cursor), state, segments);
      break;
    }
    if (open > cursor && !drawing.active) {
      pushTextSegments(rawText.slice(cursor, open), state, segments);
    }
    const close = rawText.indexOf('}', open + 1);
    if (close < 0) {
      const rest = rawText.slice(open + 1);
      if (!drawing.active) pushTextSegments(rest, state, segments);
      break;
    }
    const block = rawText.slice(open + 1, close);
    if (block.includes('\\')) {
      const tags = block.split('\\');
      for (const tag of tags) {
        if (tag.trim()) applyOverrideTag(tag, state, baseStyle, styles, cue, drawing);
      }
    }
    cursor = close + 1;
  }

  const plainText = segments.map((segment) => segment.text).join('');
  return { plainText, overrideAlign: cue.overrideAlign, pos: cue.pos, segments };
}

interface ParsedEventHeader {
  layer: number;
  startMs: number;
  endMs: number;
  styleName: string;
  marginL: number;
  marginR: number;
  marginV: number;
  text: string;
}

function parseEventFields(
  fields: string[],
  format: string[],
): ParsedEventHeader | null {
  const get = (key: string): string | undefined => {
    const index = format.indexOf(key);
    return index >= 0 ? fields[index] : undefined;
  };
  const startMs = parseAssTimestampMs(get('start') ?? '');
  const endMs = parseAssTimestampMs(get('end') ?? '');
  if (startMs === null || endMs === null || !(startMs < endMs)) return null;
  return {
    layer: parseNumber(get('layer'), 0),
    startMs,
    endMs,
    styleName: (get('style') ?? 'Default').trim() || 'Default',
    marginL: parseNumber(get('marginl'), 0),
    marginR: parseNumber(get('marginr'), 0),
    marginV: parseNumber(get('marginv'), 0),
    text: get('text') ?? '',
  };
}

/** 解析完整 ASS 内容用于真实视频字幕预览。 */
export function parseAssForPreview(content: string): ParsedAssPreview {
  const raw = typeof content === 'string' ? content : '';
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const lines = withoutBom.split(/\r?\n/);

  let playResX = 1920;
  let playResY = 1080;
  let scaledBorderAndShadow = true;
  let currentSection = '';
  let styleFormat: string[] = [];
  let eventFormat: string[] = [];
  const styles: Record<string, AssPreviewStyle> = {};
  const rawDialogues: ParsedEventHeader[] = [];
  let dialogueCounter = 0;

  for (const line of lines) {
    const sectionMatch = SECTION_RE.exec(line);
    if (sectionMatch) {
      const name = (sectionMatch[1] ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
      currentSection = name === 'v4 styles' ? 'v4+ styles' : name;
      continue;
    }

    if (currentSection === 'script info') {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key === 'playresx') {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed > 0) playResX = parsed;
      } else if (key === 'playresy') {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed > 0) playResY = parsed;
      } else if (key === 'scaledborderandshadow') {
        const lower = value.toLowerCase();
        scaledBorderAndShadow = !(lower === 'no' || lower === '0' || lower === 'false');
      }
      continue;
    }

    if (currentSection === 'v4+ styles') {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const payload = line.slice(colon + 1);
      if (key === 'format') {
        styleFormat = payload.split(',').map((item) => item.trim().toLowerCase());
        continue;
      }
      if (key !== 'style') continue;
      const effectiveFormat = styleFormat.length > 0 ? styleFormat : ['name', 'fontname', 'fontsize'];
      const fields = splitAssFields(payload, effectiveFormat.length).map((item) => item.trim());
      const style = parseStyleLine(fields, effectiveFormat);
      if (style) styles[style.name] = style;
      continue;
    }

    if (currentSection === 'events') {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const payload = line.slice(colon + 1);
      if (key === 'format') {
        eventFormat = payload.split(',').map((item) => item.trim().toLowerCase());
        continue;
      }
      if (key !== 'dialogue') continue;
      const effectiveFormat =
        eventFormat.length > 0
          ? eventFormat
          : ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
      const fields = splitAssFields(payload, effectiveFormat.length).map((item) => item.trim());
      const parsedEvent = parseEventFields(fields, effectiveFormat);
      if (parsedEvent) rawDialogues.push(parsedEvent);
    }
  }

  const defaultStyle = makeDefaultStyle();
  const resolveStyle = (styleName: string): AssPreviewStyle =>
    lookupStyle(styles, styleName) ?? styles.Default ?? defaultStyle;

  rawDialogues.sort((a, b) => a.startMs - b.startMs || a.layer - b.layer);

  const dialogues: AssPreviewCue[] = rawDialogues.map((event) => {
    dialogueCounter += 1;
    const baseStyle = resolveStyle(event.styleName);
    const parsed = parseCueText(event.text, baseStyle, styles);
    return {
      id: `cue-${dialogueCounter}`,
      layer: event.layer,
      startMs: event.startMs,
      endMs: event.endMs,
      styleName: event.styleName,
      marginL: event.marginL > 0 ? event.marginL : baseStyle.marginL,
      marginR: event.marginR > 0 ? event.marginR : baseStyle.marginR,
      marginV: event.marginV > 0 ? event.marginV : baseStyle.marginV,
      plainText: parsed.plainText,
      overrideAlign: parsed.overrideAlign,
      pos: parsed.pos,
      segments: parsed.segments,
    };
  });

  return {
    playResX,
    playResY,
    scaledBorderAndShadow,
    styles,
    dialogues,
    cues: dialogues,
  };
}

/** 返回 `startMs <= timeMs < endMs` 的活动对白，按 `layer` 升序。 */
export function getActiveAssCues(
  dialogues: readonly AssPreviewCue[],
  timeMs: number,
): AssPreviewCue[] {
  return dialogues
    .map((cue, index) => ({ cue, index }))
    .filter(({ cue }) => cue.startMs <= timeMs && timeMs < cue.endMs)
    .sort((a, b) => a.cue.layer - b.cue.layer || a.index - b.index)
    .map(({ cue }) => cue);
}
