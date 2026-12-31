import { promises as fs } from 'node:fs';
import path from 'node:path';

export type ServerFontSource = 'builtin' | 'custom';
export type ServerFontLangGroup = 'zh' | 'other';
export type ServerFontFormat = 'ttf' | 'otf' | 'ttc' | 'woff2' | 'woff';

export interface ServerFontItem {
  source: ServerFontSource;
  file: string;
  /** ASS / CSS 使用的真实家族名；导出 ASS 时写入该值。 */
  family: string;
  /** 界面展示用标签，可由 manifest.json 覆盖。 */
  label: string;
  langGroup: ServerFontLangGroup;
  format: ServerFontFormat;
  size: number;
  mtimeMs: number;
  /** 供前端 FontFace 加载的受控 URL。 */
  url: string;
}

export interface ServerFontCatalog {
  fonts: ServerFontItem[];
  dirs: {
    builtinCount: number;
    customCount: number;
  };
}

export interface FontDirs {
  builtinDir: string;
  customDir: string;
}

export interface ResolvedFontFile {
  source: ServerFontSource;
  file: string;
  path: string;
  size: number;
  mtimeMs: number;
  format: ServerFontFormat;
  contentType: string;
}

export class FontFileError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'FontFileError';
    this.status = status;
    this.code = code;
  }
}

const ALLOWED_EXTENSIONS: Record<string, ServerFontFormat> = {
  '.ttf': 'ttf',
  '.otf': 'otf',
  '.ttc': 'ttc',
  '.woff2': 'woff2',
  '.woff': 'woff',
};

const CONTENT_TYPES: Record<ServerFontFormat, string> = {
  ttf: 'font/ttf',
  otf: 'font/otf',
  ttc: 'font/collection',
  woff2: 'font/woff2',
  woff: 'font/woff',
};

export const MAX_FONT_BYTES = 50 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_NAME_TABLE_BYTES = 4 * 1024 * 1024;
const MAX_NAME_RECORDS = 4096;

interface ManifestEntry {
  label?: string;
  family?: string;
  langGroup?: ServerFontLangGroup;
}

function resolveDirs(options?: Partial<FontDirs>): FontDirs {
  const builtinDir =
    options?.builtinDir ??
    process.env.BUILTIN_FONTS_DIR?.trim() ??
    path.join(process.cwd(), 'fonts-builtin');
  const customDir =
    options?.customDir ??
    process.env.CUSTOM_FONTS_DIR?.trim() ??
    path.join(process.cwd(), 'fonts');
  return {
    builtinDir: path.resolve(
      /* turbopackIgnore: true */ builtinDir || path.join(process.cwd(), 'fonts-builtin'),
    ),
    customDir: path.resolve(
      /* turbopackIgnore: true */ customDir || path.join(process.cwd(), 'fonts'),
    ),
  };
}

export function getFontDirs(): FontDirs {
  return resolveDirs();
}

function formatFromFileName(fileName: string): ServerFontFormat | null {
  return ALLOWED_EXTENSIONS[path.extname(fileName).toLowerCase()] ?? null;
}

export function contentTypeForFormat(format: ServerFontFormat): string {
  return CONTENT_TYPES[format];
}

function isHiddenName(name: string): boolean {
  return name.startsWith('.');
}

function cleanFamilyName(raw: string): string {
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return text.length > 0 && text.length <= 200 ? text : '';
}

function fallbackFamilyFromFileName(fileName: string): string {
  const ext = path.extname(fileName);
  let base = ext ? fileName.slice(0, -ext.length) : fileName;
  base = base
    .replace(/[-_.]+(regular|bold|italic|oblique|light|medium|semibold|demibold|black|thin|extrabold|extralight|book)$/i, '')
    .replace(/[_]+/g, ' ')
    .trim();
  return cleanFamilyName(base) || cleanFamilyName(fileName) || 'Unknown Font';
}

const ZH_FONT_PATTERN =
  /(harmonyos\s*sans\s*sc|harmonyos|source\s*han|noto\s*sans\s*(sc|tc|hk|cjk)|noto\s*serif\s*(sc|tc|hk|cjk)|pingfang|hiragino|microsoft\s*yahei|simhei|simsun|kaiti|fangsong|lxgw|wenquanyi|wqy|alibaba|misans|oppo\s*sans|vivo\s*sans|siyuan|fangzheng|hanyi|fzlth|hyqihei|sarasa|droid\s*sans\s*fallback|heiti|songti|arial\s*unicode|思源|鸿蒙|方正|汉仪|霞鹜|黑体|宋体|楷体|圆体|仿宋|雅黑|微软雅黑|中文|chinese|cjk)/i;

export function inferLangGroup(family: string, fileName = ''): ServerFontLangGroup {
  return ZH_FONT_PATTERN.test(`${family} ${fileName}`) ? 'zh' : 'other';
}

function readU16(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1];
}

function readU32(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) >>> 0) +
    (buf[offset + 1] << 16) +
    (buf[offset + 2] << 8) +
    buf[offset + 3]
  ) >>> 0;
}

function readTag(buf: Uint8Array, offset: number): string {
  if (offset + 4 > buf.length) return '';
  return String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]);
}

/**
 * 从完整 sfnt 字节中提取 name 表。仅支持 TTF / OTF（含 CFF 轮廓的 OTTO），
 * TTC 字体集合不直接暴露给浏览器，因此返回 null 交给文件名回退。
 */
export function extractNameTable(buf: Uint8Array): Uint8Array | null {
  if (buf.length < 12) return null;
  const tag = readTag(buf, 0);
  if (tag === 'ttcf') return null;
  if (tag !== '\u0000\u0001\u0000\u0000' && tag !== 'OTTO' && tag !== 'true' && tag !== 'typ1') {
    return null;
  }
  const numTables = readU16(buf, 4);
  if (numTables <= 0 || numTables > MAX_NAME_RECORDS) return null;
  const dirLength = numTables * 16;
  if (12 + dirLength > buf.length) return null;
  for (let i = 0; i < numTables; i += 1) {
    const record = 12 + i * 16;
    if (readTag(buf, record) !== 'name') continue;
    const offset = readU32(buf, record + 8);
    const length = readU32(buf, record + 12);
    if (length <= 0 || length > MAX_NAME_TABLE_BYTES) return null;
    if (offset + length > buf.length) return null;
    return buf.subarray(offset, offset + length);
  }
  return null;
}

function decodeNameString(bytes: Uint8Array, platformId: number): string {
  if (platformId === 0 || platformId === 3) {
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

function platformScore(platformId: number, encodingId: number): number {
  if (platformId === 3 && (encodingId === 1 || encodingId === 10)) return 3;
  if (platformId === 0) return 2;
  if (platformId === 3) return 1;
  return 0;
}

/** 多语字体常见 en-US / zh-CN / zh-TW 同表并存：优先英文规范名，避免 ASS Fontname 落到本地化别名。 */
function languageScore(languageId: number): number {
  if (languageId === 0x0409) return 2;
  if (languageId === 0x0804) return 1;
  return 0;
}

/** 一次性取出 name 表中家族相关的三条记录（每个 ID 取平台/语言权重最高者）。 */
function collectNameEntries(table: Uint8Array): Map<number, string> {
  const best = new Map<number, { text: string; score: number }>();
  if (table.length < 6) return new Map();
  const count = readU16(table, 2);
  if (count <= 0 || count > MAX_NAME_RECORDS) return new Map();
  const stringOffset = readU16(table, 4);
  const recordStart = 6;
  if (recordStart + count * 12 > table.length) return new Map();

  for (let i = 0; i < count; i += 1) {
    const record = recordStart + i * 12;
    const platformId = readU16(table, record);
    const encodingId = readU16(table, record + 2);
    const languageId = readU16(table, record + 4);
    const nameId = readU16(table, record + 6);
    const length = readU16(table, record + 8);
    const offset = readU16(table, record + 10);
    if (nameId !== 16 && nameId !== 1 && nameId !== 4) continue;
    if (length === 0) continue;
    const start = stringOffset + offset;
    if (start + length > table.length) continue;
    const text = cleanFamilyName(
      decodeNameString(table.subarray(start, start + length), platformId),
    );
    if (!text) continue;
    // 平台权重优先，同平台内再用 languageId 细分，避免 Mac 记录压过 Windows Unicode。
    const score = platformScore(platformId, encodingId) * 10 + languageScore(languageId);
    const previous = best.get(nameId);
    if (!previous || score > previous.score) best.set(nameId, { text, score });
  }

  const result = new Map<number, string>();
  for (const [nameId, entry] of best) result.set(nameId, entry.text);
  return result;
}

/** 解析 OpenType / TrueType `name` 表中的家族名（优先 nameID 16 → 1 → 4）。 */
export function parseNameTable(table: Uint8Array): string | null {
  const entries = collectNameEntries(table);
  return entries.get(16) ?? entries.get(1) ?? entries.get(4) ?? null;
}

export interface FontNameInfo {
  /** 与前端字体选择器一致的家族名（nameID 16 → 1 → 4）。 */
  family: string | null;
  /**
   * nameID 1 的家族名。部分渲染引擎（如 mkvtool）按该字段匹配字体，
   * 单字重字体常把字重写进 nameID 1（例如 `Source Han Sans SC Medium`）。
   */
  legacyFamily: string | null;
  /** nameID 4 的完整名（`家族 字重`）。 */
  fullName: string | null;
}

export function parseFontNameInfoFromSfnt(buf: Uint8Array): FontNameInfo | null {
  const nameTable = extractNameTable(buf);
  if (!nameTable) return null;
  const entries = collectNameEntries(nameTable);
  return {
    family: entries.get(16) ?? entries.get(1) ?? entries.get(4) ?? null,
    legacyFamily: entries.get(1) ?? null,
    fullName: entries.get(4) ?? null,
  };
}

export function parseFontFamilyFromSfnt(buf: Uint8Array): string | null {
  return parseFontNameInfoFromSfnt(buf)?.family ?? null;
}

/** 只读取 sfnt 头、表目录与 name 表，避免为几十 MB 的中文字体整文件读入内存。 */
async function readFontNameTableFromFile(filePath: string): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 12) return null;

    const header = Buffer.alloc(12);
    await handle.read(header, 0, 12, 0);
    const tag = header.toString('latin1', 0, 4);
    if (tag === 'ttcf') return null;
    if (tag !== '\u0000\u0001\u0000\u0000' && tag !== 'OTTO' && tag !== 'true' && tag !== 'typ1') {
      return null;
    }
    const numTables = header.readUInt16BE(4);
    if (numTables <= 0 || numTables > MAX_NAME_RECORDS) return null;
    const dirLength = numTables * 16;
    if (12 + dirLength > stat.size) return null;

    const tableDir = Buffer.alloc(dirLength);
    await handle.read(tableDir, 0, dirLength, 12);

    for (let i = 0; i < numTables; i += 1) {
      const record = i * 16;
      if (tableDir.toString('latin1', record, record + 4) !== 'name') continue;
      const offset = tableDir.readUInt32BE(record + 8);
      const length = tableDir.readUInt32BE(record + 12);
      if (length <= 0 || length > MAX_NAME_TABLE_BYTES) return null;
      if (offset + length > stat.size) return null;
      const nameTable = Buffer.alloc(length);
      await handle.read(nameTable, 0, length, offset);
      return nameTable;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function readFontNameInfoFromFile(filePath: string): Promise<FontNameInfo | null> {
  const table = await readFontNameTableFromFile(filePath);
  if (!table) return null;
  const entries = collectNameEntries(table);
  return {
    family: entries.get(16) ?? entries.get(1) ?? entries.get(4) ?? null,
    legacyFamily: entries.get(1) ?? null,
    fullName: entries.get(4) ?? null,
  };
}

export async function readFontFamilyFromFile(filePath: string): Promise<string | null> {
  const info = await readFontNameInfoFromFile(filePath);
  return info?.family ?? null;
}

function manifestEntryFromUnknown(value: unknown): ManifestEntry | null {
  if (typeof value === 'string') {
    const label = value.trim();
    return label ? { label } : null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const entry: ManifestEntry = {};
  if (typeof raw.label === 'string' && raw.label.trim()) entry.label = raw.label.trim();
  if (typeof raw.family === 'string' && raw.family.trim()) entry.family = raw.family.trim();
  if (raw.langGroup === 'zh' || raw.langGroup === 'other') entry.langGroup = raw.langGroup;
  return Object.keys(entry).length > 0 ? entry : null;
}

async function readManifest(dir: string): Promise<Map<string, ManifestEntry>> {
  const result = new Map<string, ManifestEntry>();
  try {
    const manifestPath = path.join(dir, 'manifest.json');
    const stat = await fs.stat(manifestPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_MANIFEST_BYTES) return result;
    const raw = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as unknown;

    const addEntry = (file: unknown, value: unknown) => {
      if (typeof file !== 'string' || !file.trim()) return;
      const entry = manifestEntryFromUnknown(value);
      if (entry) result.set(path.basename(file.trim()), entry);
    };

    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        addEntry((item as Record<string, unknown>).file, item);
      }
      return result;
    }

    if (!raw || typeof raw !== 'object') return result;
    const root = raw as Record<string, unknown>;
    const fonts = root.fonts;
    if (Array.isArray(fonts)) {
      for (const item of fonts) {
        if (!item || typeof item !== 'object') continue;
        addEntry((item as Record<string, unknown>).file, item);
      }
    } else if (fonts && typeof fonts === 'object') {
      for (const [file, value] of Object.entries(fonts as Record<string, unknown>)) {
        addEntry(file, value);
      }
    } else {
      for (const [file, value] of Object.entries(root)) {
        if (file === 'fonts' || file === 'version' || file === 'description') continue;
        addEntry(file, value);
      }
    }
  } catch {
    // manifest.json 可选；缺失或格式错误时退回字体自身元数据。
  }
  return result;
}

async function scanFontDir(dir: string, source: ServerFontSource): Promise<ServerFontItem[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const manifest = await readManifest(dir);
  const fonts: ServerFontItem[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = entry.name;
    if (isHiddenName(file)) continue;
    const format = formatFromFileName(file);
    if (!format) continue;

    const fullPath = path.join(dir, file);
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FONT_BYTES) continue;

    const manifestEntry = manifest.get(file);
    const parsedFamily =
      format === 'ttf' || format === 'otf' ? await readFontFamilyFromFile(fullPath) : null;
    const family =
      cleanFamilyName(parsedFamily ?? '') ||
      cleanFamilyName(manifestEntry?.family ?? '') ||
      fallbackFamilyFromFileName(file);
    const label = manifestEntry?.label ?? family;
    const langGroup = manifestEntry?.langGroup ?? inferLangGroup(family, file);
    const version = `&v=${Math.floor(stat.mtimeMs)}-${stat.size}`;
    const url = `/api/fonts/file?source=${source}&file=${encodeURIComponent(file)}${version}`;

    fonts.push({
      source,
      file,
      family,
      label,
      langGroup,
      format,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      url,
    });
  }

  return fonts;
}

function normalizedFamilyKey(family: string): string {
  return family.trim().toLowerCase();
}

const NON_REGULAR_WEIGHT_PATTERN = /(bold|italic|oblique|light|thin|medium|black|heavy|semibold|demibold|extrabold|extralight)/i;

/** 同家族多字重时优先常规体：文件名含 regular 或不含任何字重关键字者排前面。 */
function fontFileWeight(file: string): number {
  if (/regular/i.test(file)) return 0;
  return NON_REGULAR_WEIGHT_PATTERN.test(file) ? 1 : 0;
}

function compareFontFiles(a: ServerFontItem, b: ServerFontItem): number {
  const weightDiff = fontFileWeight(a.file) - fontFileWeight(b.file);
  if (weightDiff !== 0) return weightDiff;
  return a.file.localeCompare(b.file);
}

export interface ListServerFontsOptions {
  builtinDir?: string;
  customDir?: string;
}

/** 扫描内置 + 自定义目录；同 family 时自定义字体优先，避免选择器出现重复项。 */
export async function listServerFonts(
  options?: ListServerFontsOptions,
): Promise<ServerFontCatalog> {
  const dirs = resolveDirs(options);
  const [builtinFonts, customFonts] = await Promise.all([
    scanFontDir(dirs.builtinDir, 'builtin'),
    scanFontDir(dirs.customDir, 'custom'),
  ]);

  const seen = new Set<string>();
  const fonts: ServerFontItem[] = [];
  // 去重前先做确定性排序，确保同家族多字重稳定选中 Regular 而不是目录返回顺序。
  const orderedCustom = [...customFonts].sort(compareFontFiles);
  const orderedBuiltin = [...builtinFonts].sort(compareFontFiles);
  for (const font of [...orderedCustom, ...orderedBuiltin]) {
    const key = normalizedFamilyKey(font.family);
    if (seen.has(key)) continue;
    seen.add(key);
    fonts.push(font);
  }
  fonts.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { sensitivity: 'base' }));

  const builtinCount = fonts.filter((font) => font.source === 'builtin').length;
  const customCount = fonts.filter((font) => font.source === 'custom').length;

  return {
    fonts,
    dirs: {
      builtinCount,
      customCount,
    },
  };
}

function isInsideDir(baseDir: string, target: string): boolean {
  const relative = path.relative(baseDir, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * 严格校验 /api/fonts/file 的入参，并通过 realpath 阻止目录穿越与符号链接逃逸。
 */
export async function resolveSafeFontFile(
  source: unknown,
  fileName: unknown,
  options?: ListServerFontsOptions,
): Promise<ResolvedFontFile> {
  if (source !== 'builtin' && source !== 'custom') {
    throw new FontFileError(400, 'INVALID_SOURCE', 'source 必须为 builtin 或 custom');
  }
  if (typeof fileName !== 'string' || fileName.length === 0) {
    throw new FontFileError(400, 'INVALID_FILE', '缺少字体文件名');
  }
  if (fileName.includes('\u0000')) {
    throw new FontFileError(400, 'INVALID_FILE', '字体文件名包含非法字符');
  }
  if (
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('..') ||
    fileName.startsWith('.') ||
    path.basename(fileName) !== fileName
  ) {
    throw new FontFileError(400, 'INVALID_FILE', '字体文件名不合法');
  }
  const format = formatFromFileName(fileName);
  if (!format) {
    throw new FontFileError(400, 'INVALID_FORMAT', '仅允许 ttf/otf/ttc/woff2/woff 字体文件');
  }

  const dirs = resolveDirs(options);
  const baseDir = source === 'custom' ? dirs.customDir : dirs.builtinDir;
  let realBase: string;
  try {
    realBase = await fs.realpath(baseDir);
  } catch {
    throw new FontFileError(404, 'FONT_NOT_FOUND', '字体目录不存在');
  }

  const candidate = path.join(baseDir, fileName);
  let realTarget: string;
  try {
    realTarget = await fs.realpath(candidate);
  } catch {
    throw new FontFileError(404, 'FONT_NOT_FOUND', '字体文件不存在');
  }
  if (!isInsideDir(realBase, realTarget)) {
    throw new FontFileError(403, 'FONT_OUTSIDE_DIR', '字体文件位于允许目录之外');
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(realTarget);
  } catch {
    throw new FontFileError(404, 'FONT_NOT_FOUND', '字体文件不存在');
  }
  if (!stat.isFile()) {
    throw new FontFileError(404, 'FONT_NOT_FOUND', '字体文件不存在');
  }
  if (stat.size <= 0) {
    throw new FontFileError(400, 'FONT_EMPTY', '字体文件为空');
  }
  if (stat.size > MAX_FONT_BYTES) {
    throw new FontFileError(413, 'FONT_TOO_LARGE', '字体文件大小超出限制');
  }

  return {
    source,
    file: fileName,
    path: realTarget,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    format,
    contentType: contentTypeForFormat(format),
  };
}
