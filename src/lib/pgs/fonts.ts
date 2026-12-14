import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getFontDirs, listServerFonts, readFontNameInfoFromFile } from '@/lib/serverFonts';
import { getPgsEngineConfig } from './config';
import { normalizeFontName, type AssFontUsage } from './normalize';
import type {
  PgsFontCheckResult,
  PgsFontIssue,
  PgsFontSource,
  PgsMatchedFontIssue,
} from './types';

/**
 * PGS 渲染专用的字体池。
 *
 * 与浏览器字体选择器的口径差异：
 * - 只纳入引擎能读的 `.ttf / .otf / .ttc`，`.woff / .woff2` 一律排除（否则预检会假命中）；
 * - 不做「同家族只留一个文件」的去重，Regular / Bold / Italic 全部保留，
 *   否则引擎在渲染粗体/斜体时会退化到合成字形；
 * - 家族名优先复用 `serverFonts.ts` 的解析结果（含 manifest 覆盖），
 *   保证预检返回的名字与前端选择器一致。
 */

const FONT_EXTENSIONS = new Set(['.ttf', '.otf', '.ttc']);
/** 文件名回退时剥离的字重/风格后缀。 */
const WEIGHT_SUFFIX_RE =
  /[-_.]+(regular|bold|italic|oblique|light|medium|semibold|demibold|black|thin|extrabold|extralight|book)$/i;

export interface PgsFontFile {
  family: string;
  /**
   * 引擎（mkvtool）实际匹配的家族名：部分单字重字体把字重写进 nameID 1
   * （例如 `Source Han Sans SC Medium`），与前端展示的 nameID 16 不一致。
   */
  engineFamily: string;
  /** 绝对路径。 */
  filePath: string;
  source: PgsFontSource;
}

export interface PgsEngineFontRename {
  /** ASS / 前端使用的家族名。 */
  from: string;
  /** 交给引擎前替换成的家族名。 */
  to: string;
}

export interface PgsFontCatalog {
  files: PgsFontFile[];
  families: Array<{ family: string; source: PgsFontSource }>;
  counts: { builtinCount: number; customCount: number; totalCount: number };
  /** 仅包含「前端家族名 ≠ 引擎家族名」的映射，用于渲染前重写 ASS。 */
  engineRenames: PgsEngineFontRename[];
}

function isEngineFontFile(fileName: string): boolean {
  return FONT_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

function fallbackFamilyFromFileName(fileName: string): string {
  const ext = path.extname(fileName);
  const base = (ext ? fileName.slice(0, -ext.length) : fileName)
    .replace(WEIGHT_SUFFIX_RE, '')
    .replace(/[_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base || fileName;
}

interface ScannedFont {
  fileName: string;
  filePath: string;
  family: string;
  engineFamily: string;
  source: PgsFontSource;
}

async function scanEngineFontDir(dir: string, source: PgsFontSource): Promise<ScannedFont[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const fonts: ScannedFont[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    if (!isEngineFontFile(entry.name)) continue;

    const filePath = path.join(dir, entry.name);
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size <= 0) continue;
    } catch {
      continue;
    }

    // TTC / 损坏字体读不出 name 表时退回文件名，至少保证可被 \fn 命中。
    const info = await readFontNameInfoFromFile(filePath);
    const fallback = fallbackFamilyFromFileName(entry.name);
    const family = (info?.family ?? '').trim() || fallback;
    const engineFamily = (info?.legacyFamily ?? '').trim() || family;
    fonts.push({ fileName: entry.name, filePath, family, engineFamily, source });
  }
  return fonts;
}

function familyKey(name: string): string {
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}

function canonicalKey(source: PgsFontSource, fileName: string): string {
  return `${source}:${fileName}`;
}

export async function getPgsFontCatalog(): Promise<PgsFontCatalog> {
  const dirs = getFontDirs();
  const config = getPgsEngineConfig();

  const [serverCatalog, builtinFonts, customFonts, extraGroups] = await Promise.all([
    listServerFonts(),
    scanEngineFontDir(dirs.builtinDir, 'builtin'),
    scanEngineFontDir(dirs.customDir, 'custom'),
    Promise.all(
      config.extraFontDirs.map(async (dir) => ({
        dir,
        fonts: await scanEngineFontDir(dir, 'custom'),
      })),
    ),
  ]);

  // manifest.json 可以覆盖家族名：优先用 serverFonts 的规范结果，避免两套口径。
  const canonicalFamilies = new Map<string, string>();
  for (const item of serverCatalog.fonts) {
    canonicalFamilies.set(canonicalKey(item.source, item.file), item.family);
  }

  const files: PgsFontFile[] = [];
  const seenFiles = new Set<string>();
  const familyMap = new Map<string, { family: string; source: PgsFontSource }>();
  let builtinCount = 0;
  let customCount = 0;

  const push = (font: ScannedFont): boolean => {
    if (seenFiles.has(font.fileName)) return false;
    seenFiles.add(font.fileName);

    const family =
      canonicalFamilies.get(canonicalKey(font.source, font.fileName)) ?? font.family;
    files.push({
      family,
      engineFamily: font.engineFamily,
      filePath: font.filePath,
      source: font.source,
    });

    const key = familyKey(family);
    if (key) {
      const previous = familyMap.get(key);
      // 同家族冲突时自定义/额外字体优先，与引擎字体目录的覆盖顺序保持一致。
      if (!previous || previous.source !== 'custom') {
        familyMap.set(key, { family, source: font.source });
      }
    }
    return true;
  };

  // 先收集自定义与额外目录，再收集内置：同名文件以用户字体为准。
  for (const font of customFonts) {
    if (push(font)) customCount += 1;
  }
  for (const group of extraGroups) {
    for (const font of group.fonts) {
      if (push(font)) customCount += 1;
    }
  }
  for (const font of builtinFonts) {
    if (push(font)) builtinCount += 1;
  }

  const families = [...familyMap.values()].sort((a, b) =>
    a.family.localeCompare(b.family, 'zh-CN', { sensitivity: 'base' }),
  );

  // 同一家族下所有文件都指向同一个「引擎家族名」且与前端家族名不同时，才安全重命名；
  // 否则保持 ASS 原样，交给引擎自身做同家族回退。
  const byFamily = new Map<string, { family: string; engineFamilies: Set<string> }>();
  for (const file of files) {
    const key = familyKey(file.family);
    if (!key) continue;
    const entry = byFamily.get(key) ?? { family: file.family, engineFamilies: new Set<string>() };
    entry.engineFamilies.add(familyKey(file.engineFamily));
    byFamily.set(key, entry);
  }
  const engineRenames: PgsEngineFontRename[] = [];
  for (const [key, entry] of byFamily) {
    if (entry.engineFamilies.size !== 1) continue;
    const [targetKey] = [...entry.engineFamilies];
    if (!targetKey || targetKey === key) continue;
    const target = files.find((file) => familyKey(file.family) === key)?.engineFamily.trim();
    if (target) engineRenames.push({ from: entry.family, to: target });
  }

  return {
    files,
    families,
    engineRenames,
    counts: {
      builtinCount,
      customCount,
      totalCount: builtinCount + customCount,
    },
  };
}

function toIssue(usage: AssFontUsage): PgsFontIssue {
  return {
    name: usage.name,
    normalizedName: usage.normalizedName,
    isVertical: usage.isVertical,
    usages: {
      styles: [...usage.usages.styles],
      inlineCount: usage.usages.inlineCount,
    },
  };
}

export async function checkAssFonts(
  usages: readonly AssFontUsage[],
): Promise<PgsFontCheckResult> {
  const catalog = await getPgsFontCatalog();
  const available = new Map<string, PgsFontSource>();
  for (const entry of catalog.families) {
    available.set(familyKey(entry.family), entry.source);
  }
  // 同时接受引擎家族名（nameID 1），兼容直接用完整名书写的 ASS。
  for (const file of catalog.files) {
    const key = familyKey(file.engineFamily);
    if (key && !available.has(key)) available.set(key, file.source);
  }

  const matched: PgsMatchedFontIssue[] = [];
  const missing: PgsFontIssue[] = [];
  for (const usage of usages) {
    const { normalizedName } = normalizeFontName(usage.normalizedName);
    const source = available.get(familyKey(normalizedName));
    if (source) matched.push({ ...toIssue(usage), source });
    else missing.push(toIssue(usage));
  }

  return {
    matched,
    missing,
    availableFonts: catalog.families.map((entry) => ({
      family: entry.family,
      source: entry.source,
    })),
  };
}

/**
 * 把字体池聚合到一个临时目录供 CLI 使用。
 *
 * `catalog.files` 已按「自定义/额外 → 内置」排序，同名文件先到先得；
 * 默认用 symlink（不复制几十 MB 的中文字体），失败时回退 copy；
 * 只接受 `basename` 与文件名一致且扩展名白名单内的条目，杜绝目录穿越。
 */
export async function buildEngineFontDir(
  catalog: PgsFontCatalog,
  targetDir: string,
): Promise<{ dir: string; linked: number; copied: number }> {
  await fs.mkdir(targetDir, { recursive: true });
  let linked = 0;
  let copied = 0;
  const used = new Set<string>();

  for (const font of catalog.files) {
    const fileName = path.basename(font.filePath);
    if (!fileName || fileName !== path.basename(fileName)) continue;
    if (!isEngineFontFile(fileName)) continue;
    if (used.has(fileName)) continue;
    used.add(fileName);

    const destination = path.join(targetDir, fileName);
    try {
      await fs.symlink(font.filePath, destination);
      linked += 1;
      continue;
    } catch {
      // Windows / 受限文件系统不支持 symlink 时回退到复制。
    }
    try {
      await fs.copyFile(font.filePath, destination);
      copied += 1;
    } catch {
      // 单个字体不可读时跳过，不影响其余字体与整体渲染。
    }
  }

  return { dir: targetDir, linked, copied };
}
