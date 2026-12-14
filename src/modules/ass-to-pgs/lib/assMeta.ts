/**
 * ASS 元信息解析（纯函数，无 DOM 依赖）。
 * 用于第 4 页输入摘要、字体预检回退比对与输入校验。
 */

export interface AssStyleMeta {
  name: string;
  fontName: string;
  isVertical: boolean;
}

export interface AssFontUsage {
  name: string;
  normalizedName: string;
  isVertical: boolean;
  styles: string[];
  inlineCount: number;
}

export interface AssMeta {
  ok: boolean;
  error: string | null;
  byteLength: number;
  hasBom: boolean;
  lineEnding: 'crlf' | 'lf' | 'mixed';
  playResX: number | null;
  playResY: number | null;
  styleCount: number;
  styles: AssStyleMeta[];
  dialogueCount: number;
  totalDurationMs: number;
  fonts: AssFontUsage[];
  previewLines: string[];
}

const SECTION_RE = /^\s*\[([^\]]+)\]\s*$/;
const ASS_TIME_RE = /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/;
const INLINE_FONT_RE = /\\fn([^\\}]*)/g;
const OVERRIDE_BLOCK_RE = /\{([^}]*)\}/g;

/** 字幕字体名归一化：去 `@` 竖排前缀、压缩空白、转小写。 */
export function normalizeAssFontName(name: string): string {
  return name.trim().replace(/^@/, '').replace(/\s+/g, ' ').toLowerCase();
}

export function parseAssTime(value: string): number | null {
  const match = ASS_TIME_RE.exec(value.trim());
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
  return ((hours * 3600 + minutes * 60 + seconds) * 1000 + millis);
}

function stripAssOverrides(text: string): string {
  return text
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N/gi, '\n')
    .replace(/\\h/gi, ' ')
    .trim();
}

function splitAssFields(payload: string, fieldCount: number): string[] {
  const parts = payload.split(',');
  if (fieldCount <= 0 || parts.length <= fieldCount) return parts;
  return [...parts.slice(0, fieldCount - 1), parts.slice(fieldCount - 1).join(',')];
}

function detectLineEnding(text: string): AssMeta['lineEnding'] {
  const lfCount = (text.match(/\n/g) ?? []).length;
  if (lfCount === 0) return 'lf';
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  if (crlfCount === 0) return 'lf';
  return crlfCount === lfCount ? 'crlf' : 'mixed';
}

function setUsage(
  map: Map<string, AssFontUsage>,
  rawName: string,
  usage: { style?: string; inline?: boolean },
): void {
  const name = rawName.trim();
  if (!name) return;
  const key = `${normalizeAssFontName(name)}\u0000${name.startsWith('@') ? 'v' : 'h'}`;
  const existing = map.get(key);
  const entry =
    existing ??
    {
      name: name.replace(/^@/, ''),
      normalizedName: normalizeAssFontName(name),
      isVertical: name.startsWith('@'),
      styles: [],
      inlineCount: 0,
    };
  if (usage.style && !entry.styles.includes(usage.style)) entry.styles.push(usage.style);
  if (usage.inline) entry.inlineCount += 1;
  map.set(key, entry);
}

/** 解析 ASS 文本元信息；缺 `[Script Info]` / `[Events]` 时返回 ok=false。 */
export function parseAssMeta(text: string): AssMeta {
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const raw = hasBom ? text.slice(1) : text;
  const lineEnding = detectLineEnding(raw);
  const byteLength = new TextEncoder().encode(text).length;

  const lines = raw.split(/\r?\n/);
  const sections = new Set<string>();
  let currentSection = '';
  let playResX: number | null = null;
  let playResY: number | null = null;
  let styleFormat: string[] | null = null;
  let eventFormat: string[] | null = null;
  const styles: AssStyleMeta[] = [];
  const previewLines: string[] = [];
  const fontMap = new Map<string, AssFontUsage>();
  let dialogueCount = 0;
  let totalDurationMs = 0;

  for (const line of lines) {
    const sectionMatch = SECTION_RE.exec(line);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim().toLowerCase();
      sections.add(currentSection);
      continue;
    }

    if (currentSection === 'script info') {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key === 'playresx') playResX = Number(value) || null;
      if (key === 'playresy') playResY = Number(value) || null;
      continue;
    }

    if (currentSection === 'v4+ styles' || currentSection === 'v4 styles') {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const payload = line.slice(colon + 1);
      if (key === 'format') {
        styleFormat = payload.split(',').map((item) => item.trim().toLowerCase());
        continue;
      }
      if (key !== 'style') continue;
      const fields = splitAssFields(payload, styleFormat?.length ?? 0).map((item) => item.trim());
      const nameIndex = styleFormat ? styleFormat.indexOf('name') : 0;
      const fontIndex = styleFormat ? styleFormat.indexOf('fontname') : 1;
      const name = fields[nameIndex >= 0 ? nameIndex : 0] ?? '';
      const fontName = fields[fontIndex >= 0 ? fontIndex : 1] ?? '';
      if (!name) continue;
      const meta: AssStyleMeta = {
        name,
        fontName,
        // 竖排由字体名的 @ 前缀决定，与样式名无关。
        isVertical: fontName.startsWith('@'),
      };
      styles.push(meta);
      setUsage(fontMap, fontName, { style: name });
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
      dialogueCount += 1;
      const fields = splitAssFields(payload, eventFormat?.length ?? 0).map((item) => item.trim());
      const startIndex = eventFormat ? eventFormat.indexOf('start') : 1;
      const endIndex = eventFormat ? eventFormat.indexOf('end') : 2;
      const textIndex = eventFormat ? eventFormat.indexOf('text') : 9;
      const start = parseAssTime(fields[startIndex >= 0 ? startIndex : 1] ?? '');
      const end = parseAssTime(fields[endIndex >= 0 ? endIndex : 2] ?? '');
      if (start !== null && end !== null && end > start) totalDurationMs += end - start;

      const rawText = fields[textIndex >= 0 ? textIndex : fields.length - 1] ?? '';
      if (previewLines.length < 5) {
        const plain = stripAssOverrides(rawText);
        if (plain) previewLines.push(plain);
      }
      // 仅在 {...} 覆写块内提取 \fn，避免把正文里的字面量误当字体名。
      OVERRIDE_BLOCK_RE.lastIndex = 0;
      let blockMatch: RegExpExecArray | null;
      while ((blockMatch = OVERRIDE_BLOCK_RE.exec(rawText)) !== null) {
        const block = blockMatch[1] ?? '';
        INLINE_FONT_RE.lastIndex = 0;
        let fontMatch: RegExpExecArray | null;
        while ((fontMatch = INLINE_FONT_RE.exec(block)) !== null) {
          setUsage(fontMap, fontMatch[1] ?? '', { inline: true });
        }
      }
    }
  }

  const missingSections: string[] = [];
  if (!sections.has('script info')) missingSections.push('[Script Info]');
  if (!sections.has('events')) missingSections.push('[Events]');

  const fonts = [...fontMap.values()].sort(
    (a, b) => b.styles.length + b.inlineCount - (a.styles.length + a.inlineCount),
  );

  return {
    ok: missingSections.length === 0,
    error:
      missingSections.length === 0
        ? null
        : `不是有效的 ASS 文件：缺少 ${missingSections.join(' 与 ')}`,
    byteLength,
    hasBom,
    lineEnding,
    playResX,
    playResY,
    styleCount: styles.length,
    styles,
    dialogueCount,
    totalDurationMs,
    fonts,
    previewLines,
  };
}
