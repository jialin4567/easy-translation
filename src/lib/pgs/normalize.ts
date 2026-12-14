/**
 * ASS 文本的纯函数工具：校验、规范化、字体名提取与临时回退替换。
 *
 * 约束：所有导出函数都不修改入参，返回新字符串；调用方负责决定是否落盘。
 * 这里不做任何 I/O，便于单测与并发安全。
 */

export type AssValidationResult =
  | { ok: true; text: string }
  | { ok: false; code: string; message: string };

export interface AssFontUsage {
  /** 原始写法（竖排字体保留 `@` 前缀）。 */
  name: string;
  /** 去掉 `@` 前缀并 trim 后的名字。 */
  normalizedName: string;
  isVertical: boolean;
  usages: {
    styles: string[];
    inlineCount: number;
  };
}

interface AssSection {
  name: string;
  startLine: number;
  endLine: number;
}

/** ASS 同时存在 `[V4+ Styles]`（ASS）与 `[V4 Styles]`（SSA）两种写法，大小写不敏感。 */
const STYLE_SECTION_NAMES = ['v4+ styles', 'v4 styles'] as const;
const EVENTS_SECTION_NAME = 'events';
const STANDARD_STYLE_COLUMNS = 23;
const STANDARD_EVENT_COLUMNS = 10;

const SECTION_RE = /^\s*\[([^\]]+)\]\s*$/;
/** 仅匹配覆写块内的 `\fn`，名字截止到下一个反斜杠或块结束。 */
const INLINE_FONT_RE = /\\fn\s*([^\\}]*)/gi;

export function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 统一换行为 `\n`；输出的 ASS 由引擎自行处理行尾，无需保留 CRLF。 */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function normalizeAssText(raw: string): string {
  return normalizeNewlines(stripUtf8Bom(raw));
}

export function findAssSections(text: string): AssSection[] {
  const lines = text.split('\n');
  const sections: AssSection[] = [];
  let current: AssSection | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const match = SECTION_RE.exec(lines[index]);
    if (!match) continue;
    if (current) {
      current.endLine = index;
      sections.push(current);
    }
    current = { name: match[1].trim().toLowerCase(), startLine: index, endLine: lines.length };
  }
  if (current) sections.push(current);
  return sections;
}

function sectionLines(text: string, sectionName: string): string[] {
  const lines = text.split('\n');
  const section = findAssSections(text).find((item) => item.name === sectionName);
  if (!section) return [];
  return lines.slice(section.startLine + 1, section.endLine);
}

function splitLimited(line: string, limit: number): string[] {
  const parts: string[] = [];
  let cursor = 0;
  for (let index = 0; index < limit - 1; index += 1) {
    const next = line.indexOf(',', cursor);
    if (next === -1) break;
    parts.push(line.slice(cursor, next));
    cursor = next + 1;
  }
  parts.push(line.slice(cursor));
  return parts;
}

function parseFormatColumns(line: string): string[] {
  const separator = line.indexOf(':');
  if (separator === -1) return [];
  return line
    .slice(separator + 1)
    .split(',')
    .map((item) => item.trim().toLowerCase());
}

/** 读取某个区块内 `Format:` 声明的列顺序。 */
function readFormatColumns(lines: readonly string[]): string[] {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!/^format\s*:/i.test(trimmed)) continue;
    return parseFormatColumns(trimmed);
  }
  return [];
}

export function normalizeFontName(raw: string): {
  name: string;
  normalizedName: string;
  isVertical: boolean;
} {
  const trimmed = raw.trim();
  const isVertical = trimmed.startsWith('@');
  const normalizedName = (isVertical ? trimmed.slice(1) : trimmed).trim();
  return { name: trimmed, normalizedName, isVertical };
}

function addUsage(
  map: Map<string, AssFontUsage>,
  rawName: string,
  styleName: string | null,
  inlineCount: number,
): void {
  const { name, normalizedName, isVertical } = normalizeFontName(rawName);
  if (!normalizedName) return;
  const key = `${isVertical ? 'v' : 'h'}:${normalizedName.toLowerCase()}`;
  let entry = map.get(key);
  if (!entry) {
    entry = { name, normalizedName, isVertical, usages: { styles: [], inlineCount: 0 } };
    map.set(key, entry);
  }
  if (styleName && !entry.usages.styles.includes(styleName)) {
    entry.usages.styles.push(styleName);
  }
  entry.usages.inlineCount += inlineCount;
}

interface OverrideBlock {
  /** `{` 的下标。 */
  start: number;
  /** `}` 的下标。 */
  end: number;
  /** 两个花括号之间的内容。 */
  inner: string;
}

/**
 * 找出文本字段中所有 `{...}` 覆写块。
 * ASS 覆写块不嵌套，遇到未闭合的 `{` 直接丢弃，保证解析对畸形字幕也能终止。
 */
function findOverrideBlocks(body: string): OverrideBlock[] {
  const blocks: OverrideBlock[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    const start = body.indexOf('{', cursor);
    if (start === -1) break;
    const end = body.indexOf('}', start + 1);
    if (end === -1) break;
    blocks.push({ start, end, inner: body.slice(start + 1, end) });
    cursor = end + 1;
  }
  return blocks;
}

function isDialogueLine(line: string): boolean {
  return /^dialogue\s*:/i.test(line.trim());
}

/** 从 `Dialogue:` 行取出文本字段（最后一个字段，允许包含逗号）。 */
function dialogueText(line: string, formatColumns: readonly string[]): string {
  const separator = line.indexOf(':');
  if (separator === -1) return '';
  const rest = line.slice(separator + 1);
  const columnCount = formatColumns.length > 0 ? formatColumns.length : STANDARD_EVENT_COLUMNS;
  const fields = splitLimited(rest, columnCount);
  return fields[fields.length - 1] ?? '';
}

/**
 * 提取 `[V4+ Styles]` / `[V4 Styles]` 的 Fontname 列，以及 `[Events]` 中
 * `Dialogue:` 文本字段里 `{...}` 覆写块内的 `\fn`。
 *
 * 竖排 `@字体` 与同名横排字体视为两个独立条目（ASS 中是两个不同的字面名）。
 */
export function extractAssFonts(text: string): AssFontUsage[] {
  const normalized = normalizeAssText(text);
  const map = new Map<string, AssFontUsage>();

  for (const sectionName of STYLE_SECTION_NAMES) {
    const lines = sectionLines(normalized, sectionName);
    if (lines.length === 0) continue;
    const columns = readFormatColumns(lines);
    const fontColumn = columns.indexOf('fontname');
    const nameColumn = columns.indexOf('name');
    const resolvedFontColumn = fontColumn >= 0 ? fontColumn : 1;
    const columnCount = columns.length > 0 ? columns.length : STANDARD_STYLE_COLUMNS;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!/^style\s*:/i.test(trimmed)) continue;
      // 没有 Format 行时按完整逗号拆分，避免 fields[1] 把整行剩余字段都吃进去。
      const fields =
        columns.length > 0
          ? splitLimited(trimmed.slice(trimmed.indexOf(':') + 1), columnCount)
          : trimmed.slice(trimmed.indexOf(':') + 1).split(',');
      const fontName = fields[resolvedFontColumn] ?? '';
      const styleName = nameColumn >= 0 ? fields[nameColumn] ?? null : fields[0] ?? null;
      addUsage(map, fontName, styleName?.trim() || null, 0);
    }
  }

  const eventLines = sectionLines(normalized, EVENTS_SECTION_NAME);
  const eventColumns = readFormatColumns(eventLines);
  for (const line of eventLines) {
    if (!isDialogueLine(line)) continue;
    const body = dialogueText(line, eventColumns);
    for (const block of findOverrideBlocks(body)) {
      INLINE_FONT_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = INLINE_FONT_RE.exec(block.inner)) !== null) {
        const rawName = match[1] ?? '';
        if (!rawName.trim()) continue;
        addUsage(map, rawName, null, 1);
      }
    }
  }

  return [...map.values()].sort((a, b) => {
    if (a.isVertical !== b.isVertical) return a.isVertical ? 1 : -1;
    return a.normalizedName.localeCompare(b.normalizedName, 'zh-CN', { sensitivity: 'base' });
  });
}

/**
 * 只把缺失字体替换为 `fallbackFont`：
 * - 竖排 `@Name` 保留 `@` 前缀（替换为 `@fallback`）；
 * - 覆盖 `[V4+ Styles]` / `[V4 Styles]` 的 Fontname 列与 `[Events]` 里 `Dialogue:`
 *   文本字段 `{...}` 覆写块内的 `\fn`（支持 `{\fn Arial }` 这类带空白的写法）；
 * - 单遍替换：替换结果不会再被其他缺失字体命中，杜绝链式二次替换；
 * - `[Script Info]`、注释行、普通对白正文一律原样保留。
 */
export function applyFallbackFonts(
  text: string,
  missing: readonly AssFontUsage[],
  fallbackFont: string,
): string {
  const replacement = fallbackFont.trim();
  if (!replacement || missing.length === 0) return text;

  const targets = new Map<string, FontReplacementTarget>();
  for (const item of missing) {
    if (!item.normalizedName) continue;
    targets.set(item.name.toLowerCase(), { replacement, isVertical: item.isVertical });
  }
  if (targets.size === 0) return text;
  return replaceAssFontNames(text, targets);
}

export interface AssFontRename {
  /** ASS 中的家族名（可含竖排 `@` 前缀，也可不带）。 */
  from: string;
  /** 替换后的家族名（不含 `@`）。 */
  to: string;
}

/**
 * 把 ASS 中指定的字体家族名重写为另一个名字（单遍、保序）。
 *
 * 用于「前端家族名 ≠ 引擎家族名」的单字重字体：例如 mkvtool 按 nameID 1 匹配，
 * `Source Han Sans SC` 需要以 `Source Han Sans SC Medium` 交给引擎，才能命中同一字重。
 * 竖排 `@Name` 会保留 `@` 前缀，`[Script Info]` 与正文不受影响。
 */
export function renameAssFonts(text: string, renames: readonly AssFontRename[]): string {
  const targets = new Map<string, FontReplacementTarget>();
  for (const item of renames) {
    const from = item.from.trim();
    const to = item.to.trim().replace(/^@/, '');
    if (!from || !to) continue;
    const { normalizedName } = normalizeFontName(from);
    if (!normalizedName) continue;
    targets.set(normalizedName.toLowerCase(), { replacement: to, isVertical: false });
    targets.set(`@${normalizedName}`.toLowerCase(), { replacement: to, isVertical: true });
  }
  if (targets.size === 0) return text;
  return replaceAssFontNames(text, targets);
}

interface FontReplacementTarget {
  replacement: string;
  isVertical: boolean;
}

function replaceAssFontNames(
  text: string,
  targets: Map<string, FontReplacementTarget>,
): string {
  const normalized = normalizeAssText(text);
  const lines = normalized.split('\n');
  const sections = findAssSections(normalized);

  const styleRanges = sections
    .filter((item) => (STYLE_SECTION_NAMES as readonly string[]).includes(item.name))
    .map((section) => ({
      section,
      columns: readFormatColumns(lines.slice(section.startLine + 1, section.endLine)),
    }));

  const eventsRange = sections.find((item) => item.name === EVENTS_SECTION_NAME);
  const eventColumns = eventsRange
    ? readFormatColumns(lines.slice(eventsRange.startLine + 1, eventsRange.endLine))
    : [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    const styleEntry = styleRanges.find(
      ({ section }) => index > section.startLine && index < section.endLine,
    );
    if (styleEntry && /^style\s*:/i.test(line.trim())) {
      const { columns } = styleEntry;
      const fontColumn = columns.indexOf('fontname');
      const resolvedFontColumn = fontColumn >= 0 ? fontColumn : 1;
      const prefix = line.slice(0, line.indexOf(':') + 1);
      const rest = line.slice(prefix.length);
      const fields = columns.length > 0 ? splitLimited(rest, columns.length) : rest.split(',');
      const current = fields[resolvedFontColumn] ?? '';
      const hit = targets.get(current.trim().toLowerCase());
      if (hit) {
        fields[resolvedFontColumn] = hit.isVertical ? `@${hit.replacement}` : hit.replacement;
        lines[index] = `${prefix}${fields.join(',')}`;
      }
      continue;
    }

    if (
      eventsRange &&
      index > eventsRange.startLine &&
      index < eventsRange.endLine &&
      isDialogueLine(line)
    ) {
      const separator = line.indexOf(':');
      if (separator === -1) continue;
      const prefix = line.slice(0, separator + 1);
      const rest = line.slice(prefix.length);
      const columnCount = eventColumns.length > 0 ? eventColumns.length : STANDARD_EVENT_COLUMNS;
      const fields = splitLimited(rest, columnCount);
      const textIndex = fields.length - 1;
      const body = fields[textIndex] ?? '';
      const blocks = findOverrideBlocks(body);
      if (blocks.length === 0) continue;

      let patchedBody = '';
      let cursor = 0;
      for (const block of blocks) {
        const patchedInner = block.inner.replace(INLINE_FONT_RE, (match: string, raw: string) => {
          const hit = targets.get(String(raw).trim().toLowerCase());
          if (!hit) return match;
          return `\\fn${hit.isVertical ? `@${hit.replacement}` : hit.replacement}`;
        });
        patchedBody += body.slice(cursor, block.start + 1) + patchedInner;
        cursor = block.end;
      }
      patchedBody += body.slice(cursor);
      if (patchedBody === body) continue;
      fields[textIndex] = patchedBody;
      lines[index] = `${prefix}${fields.join(',')}`;
    }
  }

  return lines.join('\n');
}

const REQUIRED_SECTIONS = ['script info', 'events'] as const;

const STYLE_COLOR_FIELDS = [
  'primarycolour',
  'secondarycolour',
  'outlinecolour',
  'backcolour',
] as const;
/** 无 Format 行时的标准 ASS 样式列位置：Name, Fontname, Fontsize, 4 个颜色列。 */
const STYLE_COLOR_FALLBACK_INDICES = [3, 4, 5, 6] as const;
const STYLE_COLOR_TRAILING_AMP_RE = /^&H([0-9A-Fa-f]{1,8})&$/i;

/**
 * 清理 `[V4+ Styles]` / `[V4 Styles]` 里 `Style:` 行的颜色列：
 * 仅处理 PrimaryColour / SecondaryColour / OutlineColour / BackColour
 * （有 Format 时按列名定位，否则按 0-based 3..6），去掉 SSA 写法多余的尾 `&`
 * （`&H00FFFFFF&` → `&H00FFFFFF`，兼容 `&h` 与短色值）。
 * Style Name 等非颜色列即使形如 `&H..&` 也不会被误伤；行内覆写标签保持原样。
 */
export function normalizeStyleColors(text: string): string {
  const normalized = normalizeAssText(text);
  const lines = normalized.split('\n');
  const sections = findAssSections(normalized);
  const styleSections = sections.filter((section) =>
    (STYLE_SECTION_NAMES as readonly string[]).includes(section.name),
  );
  if (styleSections.length === 0) return normalized;

  for (const section of styleSections) {
    const sectionLines = lines.slice(section.startLine + 1, section.endLine);
    const columns = readFormatColumns(sectionLines);
    const colorIndices =
      columns.length > 0
        ? STYLE_COLOR_FIELDS.map((name) => columns.indexOf(name)).filter((index) => index >= 0)
        : [...STYLE_COLOR_FALLBACK_INDICES];
    if (colorIndices.length === 0) continue;
    const columnCount = columns.length > 0 ? columns.length : STANDARD_STYLE_COLUMNS;

    for (let index = section.startLine + 1; index < section.endLine; index += 1) {
      const line = lines[index];
      if (!/^style\s*:/i.test(line.trim())) continue;
      const separator = line.indexOf(':');
      if (separator === -1) continue;
      const prefix = line.slice(0, separator + 1);
      const fields = splitLimited(line.slice(separator + 1), columnCount);
      let changed = false;
      for (const colorIndex of colorIndices) {
        const field = fields[colorIndex];
        if (field === undefined) continue;
        const trimmed = field.trim();
        if (!STYLE_COLOR_TRAILING_AMP_RE.test(trimmed)) continue;
        fields[colorIndex] = trimmed.slice(0, -1);
        changed = true;
      }
      if (changed) lines[index] = `${prefix}${fields.join(',')}`;
    }
  }
  return lines.join('\n');
}

export function validateAssContent(raw: unknown, maxBytes: number): AssValidationResult {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_BODY', message: '缺少 assContent 字段' };
  }
  const text = normalizeAssText(raw);
  if (!text.trim()) {
    return { ok: false, code: 'EMPTY_ASS', message: 'ASS 内容为空' };
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, code: 'ASS_TOO_LARGE', message: 'ASS 内容超出大小限制' };
  }
  const sections = new Set(findAssSections(text).map((item) => item.name));
  for (const required of REQUIRED_SECTIONS) {
    if (!sections.has(required)) {
      return {
        ok: false,
        code: 'INVALID_ASS',
        message: `ASS 缺少 [${required === 'script info' ? 'Script Info' : 'Events'}] 区块`,
      };
    }
  }
  return { ok: true, text };
}

/** 清理用户提供的文件名，仅保留安全的基名（防止路径穿越与超长文件名）。 */
export function sanitizeBaseName(fileName: string): string {
  const base = fileName
    .replace(/^.*[\\/]/, '')
    .replace(/\.(ass|ssa|sup|pgs)$/i, '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
    .trim();
  const clipped = base.slice(0, 120).trim();
  return clipped || 'subtitle';
}
