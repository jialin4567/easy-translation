import { stripUtf8Bom } from '@/lib/encoding';
import {
  AssConversionConfig,
  AssLineStyle,
  AssStyleConfig,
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
  return (
    `Style: ${name},${sub.font},${sub.fontSize},${primary},${primary},${outline},${back},` +
    `${boldVal},${italicVal},0,0,100,100,0,0,1,${sub.outlineWidth},${sub.shadow},` +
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

  return `[Script Info]
Title: ${title}
ScriptType: v4.00+
WrapStyle: 0
ScaledBorderAndShadow: no
YCbCr Matrix: TV.601
PlayResX: ${style.resX}
PlayResY: ${style.resY}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${buildStyleLine('Bilingual', style.zh, style.marginV, style)}${lyricStyleLine}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
}

export function otherOverrideTag(sub: AssLineStyle): string {
  const primary = hexToAssColor(sub.color);
  const b = sub.bold ? 1 : 0;
  const i = sub.italic ? 1 : 0;
  return `{\\fn${sub.font}\\fs${sub.fontSize}\\b${b}\\i${i}\\c${primary}\\bord${sub.outlineWidth}\\shad${sub.shadow}\\blur0}`;
}

export function cueToDialogues(cue: AssCue, config: AssConversionConfig): string[] {
  const { zh, other } = splitCue(cue);
  const start = msToAssTime(cue.start);
  const end = msToAssTime(cue.end);
  const out: string[] = [];

  const isLyric = config.lyric.enabled && isLyricCue(cue, config.lyric.symbols);
  const styleName = isLyric ? 'Lyric' : 'Bilingual';
  const zhStyle = isLyric ? config.lyric.zh : config.style.zh;
  const otherStyle = isLyric ? config.lyric.other : config.style.other;

  if (zh !== null && other !== null) {
    const zhText = isLyric
      ? `{\\fn${zhStyle.font}\\fs${zhStyle.fontSize}\\b${zhStyle.bold ? 1 : 0}\\i${zhStyle.italic ? 1 : 0}\\c${hexToAssColor(zhStyle.color)}\\bord${zhStyle.outlineWidth}\\shad${zhStyle.shadow}}${lineToAssText(zh)}`
      : lineToAssText(zh);
    const text = `${zhText}\\N${otherOverrideTag(otherStyle)}${lineToAssText(other)}`;
    out.push(`Dialogue: 0,${start},${end},${styleName},,0,0,0,,${text}`);
  } else if (zh !== null) {
    out.push(`Dialogue: 0,${start},${end},${styleName},,0,0,0,,${lineToAssText(zh)}`);
  } else if (other !== null) {
    out.push(
      `Dialogue: 0,${start},${end},${styleName},,0,0,0,,${otherOverrideTag(otherStyle)}${lineToAssText(other)}`,
    );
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
