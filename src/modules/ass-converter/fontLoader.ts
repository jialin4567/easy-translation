import type { ServerFontItem } from '@/lib/serverFonts';

export interface ServerFontCatalogResponse {
  fonts: ServerFontItem[];
  dirs: {
    builtinCount: number;
    customCount: number;
  };
}

let cachedCatalog: ServerFontCatalogResponse | null = null;
let inflightCatalog: Promise<ServerFontCatalogResponse> | null = null;
let catalogGeneration = 0;

function isServerFontItem(value: unknown): value is ServerFontItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ServerFontItem>;
  return (
    (item.source === 'builtin' || item.source === 'custom') &&
    typeof item.file === 'string' &&
    typeof item.family === 'string' &&
    typeof item.url === 'string'
  );
}

function normalizeCatalog(raw: unknown): ServerFontCatalogResponse {
  if (!raw || typeof raw !== 'object') {
    return { fonts: [], dirs: { builtinCount: 0, customCount: 0 } };
  }
  const data = raw as {
    fonts?: unknown;
    dirs?: { builtinCount?: unknown; customCount?: unknown };
  };
  const fonts = Array.isArray(data.fonts) ? data.fonts.filter(isServerFontItem) : [];
  return {
    fonts,
    dirs: {
      builtinCount:
        typeof data.dirs?.builtinCount === 'number' ? data.dirs.builtinCount : 0,
      customCount: typeof data.dirs?.customCount === 'number' ? data.dirs.customCount : 0,
    },
  };
}

/** 拉取服务器字体清单；默认进程内缓存，force=true 时重新请求。 */
export async function fetchServerFonts(force = false): Promise<ServerFontCatalogResponse> {
  if (!force && cachedCatalog) return cachedCatalog;
  if (!force && inflightCatalog) return inflightCatalog;

  const generation = ++catalogGeneration;
  const request = (async () => {
    const response = await fetch('/api/fonts', { cache: 'no-store' });
    if (!response.ok) throw new Error(`字体清单请求失败（HTTP ${response.status}）`);
    const catalog = normalizeCatalog(await response.json());
    // 并发刷新时只允许最后发起的请求写入缓存，过期返回直接丢弃。
    if (generation !== catalogGeneration) {
      return cachedCatalog ?? catalog;
    }
    cachedCatalog = catalog;
    return catalog;
  })();

  inflightCatalog = request;
  try {
    return await request;
  } finally {
    if (inflightCatalog === request) inflightCatalog = null;
  }
}

export function getCachedServerFonts(): ServerFontCatalogResponse | null {
  return cachedCatalog;
}

export async function refreshServerFonts(): Promise<ServerFontCatalogResponse> {
  cachedCatalog = null;
  return fetchServerFonts(true);
}

const loadedFaces = new Map<string, FontFace>();
const inflightFaces = new Map<string, Promise<boolean>>();
const familyGenerations = new Map<string, number>();

function faceKey(font: ServerFontItem): string {
  return `${font.family}\u0000${font.url}`;
}

function nextFamilyGeneration(family: string): number {
  const generation = (familyGenerations.get(family) ?? 0) + 1;
  familyGenerations.set(family, generation);
  return generation;
}

export function isServerFontLoaded(font: ServerFontItem): boolean {
  return loadedFaces.has(faceKey(font));
}

/**
 * 生成 `new FontFace()` 的 family 参数。
 *
 * CSS 允许 `<custom-ident>+` 形式（如 `Noto Sans SC`、`Roboto`）不加引号，
 * 这种写法与浏览器已安装/已注册字体匹配最稳；只有包含非法字符或某段以数字
 * 开头时才退化为带引号的安全字符串，避免真实浏览器抛 `SyntaxError`。
 */
export function formatCssFontFamily(family: string): string {
  const name = family.trim();
  if (!name) return '""';
  const segments = name.split(/\s+/);
  const isIdent = /^-?[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_\u00A0-\uFFFF-]*$/;
  if (!/[\u0000-\u001F\u007F]/.test(name) && segments.every((segment) => isIdent.test(segment))) {
    return name;
  }
  const escaped = name
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n?|\n/g, '\\a ');
  return `"${escaped}"`;
}

/**
 * 按需下载并注册服务器字体。
 * 仅当用户在样式中真正选中该字体时调用，避免一次性下载所有大体积中文字体。
 */
export async function ensureServerFontLoaded(font: ServerFontItem): Promise<boolean> {
  if (typeof document === 'undefined' || typeof FontFace === 'undefined') return false;

  const key = faceKey(font);
  if (loadedFaces.has(key)) return true;
  const pending = inflightFaces.get(key);
  if (pending) return pending;

  const generation = nextFamilyGeneration(font.family);
  const task = (async () => {
    try {
      // 单字重字体（内置 5 款均为 Medium/Regular）注册为 400 normal，
      // 由浏览器按需合成粗体/斜体；若声明 `400 700` 反而不会合成粗体。
      const face = new FontFace(formatCssFontFamily(font.family), `url("${font.url}")`, {
        weight: '400',
        style: 'normal',
      });
      await face.load();
      // 同 family 在加载期间又发起了新请求：丢弃本次过期结果，不注册也不清理新 face。
      if (familyGenerations.get(font.family) !== generation) return false;
      // 同名 family 的旧 URL（例如替换了自定义字体文件）先注销，避免同族多 face 争用。
      for (const [oldKey, oldFace] of loadedFaces) {
        if (oldKey !== key && oldKey.startsWith(`${font.family}\u0000`)) {
          document.fonts.delete(oldFace);
          loadedFaces.delete(oldKey);
        }
      }
      document.fonts.add(face);
      loadedFaces.set(key, face);
      return true;
    } catch {
      return false;
    } finally {
      inflightFaces.delete(key);
    }
  })();

  inflightFaces.set(key, task);
  return task;
}
