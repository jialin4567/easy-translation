import type { ServerFontItem } from '@/lib/serverFonts';
import { invokeTauri, isTauriRuntime, toArrayBuffer } from '@/lib/tauri';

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
const catalogInvalidationListeners = new Set<() => void>();

function notifyCatalogInvalidation(): void {
  for (const listener of [...catalogInvalidationListeners]) {
    try {
      listener();
    } catch {
      // 单个监听器异常不应影响其余消费者
    }
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isServerFontItem(value: unknown): value is ServerFontItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ServerFontItem>;
  return (
    (item.source === 'builtin' || item.source === 'custom') &&
    isNonEmptyString(item.file) &&
    isNonEmptyString(item.family) &&
    isNonEmptyString(item.url) &&
    isNonEmptyString(item.label) &&
    isNonEmptyString(item.format)
  );
}

function formatTauriError(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { status?: unknown; code?: unknown; message?: unknown };
    const message = typeof record.message === 'string' ? record.message.trim() : '';
    const code = typeof record.code === 'string' ? record.code.trim() : '';
    if (message && code) return `${message}（${code}）`;
    if (message) return message;
    if (code) return code;
    if (typeof record.status === 'number') return `HTTP ${record.status}`;
  }
  if (typeof error === 'string' && error.trim()) return error;
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function normalizeFontCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function normalizeCatalog(raw: unknown): ServerFontCatalogResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('字体清单响应格式无效');
  }
  const data = raw as {
    fonts?: unknown;
    dirs?: {
      builtinCount?: unknown;
      customCount?: unknown;
      // Rust 侧 `ServerFontDirCounts` 未加 camelCase 重命名，实际序列化为 snake_case。
      builtin_count?: unknown;
      custom_count?: unknown;
    };
  };
  if (!Array.isArray(data.fonts)) {
    throw new Error('字体清单响应缺少 fonts 数组');
  }
  const fonts = data.fonts.filter(isServerFontItem);
  const builtinCount = data.dirs?.builtinCount ?? data.dirs?.builtin_count;
  const customCount = data.dirs?.customCount ?? data.dirs?.custom_count;
  return {
    fonts,
    dirs: {
      builtinCount: normalizeFontCount(builtinCount),
      customCount: normalizeFontCount(customCount),
    },
  };
}

/** 拉取服务器字体清单；默认进程内缓存，force=true 时重新请求。 */
export async function fetchServerFonts(force = false): Promise<ServerFontCatalogResponse> {
  if (!force && cachedCatalog) return cachedCatalog;
  if (!force && inflightCatalog) return inflightCatalog;

  const generation = ++catalogGeneration;
  const request = (async () => {
    let raw: unknown;
    try {
      if (isTauriRuntime()) {
        try {
          raw = await invokeTauri<unknown>('list_fonts');
        } catch (error) {
          throw new Error(`字体清单请求失败：${formatTauriError(error)}`);
        }
      } else {
        const response = await fetch('/api/fonts', { cache: 'no-store' });
        if (!response.ok) throw new Error(`字体清单请求失败（HTTP ${response.status}）`);
        raw = await response.json();
      }
    } catch (error) {
      // 过期请求晚到失败时，不把旧错误抛给已刷新出新结果的调用方。
      if (generation !== catalogGeneration && cachedCatalog) return cachedCatalog;
      throw error;
    }
    const catalog = normalizeCatalog(raw);
    // 并发刷新时只允许最后发起的请求写入缓存；过期请求晚到时只能复用当前缓存，不能覆盖新结果。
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

export function getServerFontCatalogGeneration(): number {
  return catalogGeneration;
}

/** 订阅服务器字体清单失效事件；取消订阅时返回清理函数。 */
export function subscribeServerFontCatalogInvalidation(listener: () => void): () => void {
  catalogInvalidationListeners.add(listener);
  return () => {
    catalogInvalidationListeners.delete(listener);
  };
}

/** 清除服务器字体清单缓存并递增 generation，使在途旧请求无法回填缓存。 */
export function clearServerFontCatalogCache(): void {
  catalogGeneration += 1;
  cachedCatalog = null;
  inflightCatalog = null;
  notifyCatalogInvalidation();
}

export async function refreshServerFonts(): Promise<ServerFontCatalogResponse> {
  cachedCatalog = null;
  return fetchServerFonts(true);
}

export type EnsureServerFontLoadResult =
  | { ok: true; changed: boolean }
  | { ok: false; stale?: boolean; error?: string };

const loadedFaces = new Map<string, FontFace>();
const inflightFaces = new Map<string, Promise<EnsureServerFontLoadResult>>();
const desiredKeyByFamily = new Map<string, string>();
const activeKeyByFamily = new Map<string, string>();

function faceKey(font: ServerFontItem): string {
  return `${font.family}\u0000${font.url}`;
}

function activateFamilyFace(family: string, key: string, face: FontFace): boolean {
  const prefix = `${family}\u0000`;
  let changed = false;
  // 同名 family 的旧 URL（例如替换了自定义字体文件）先注销，避免同族多 face 争用。
  for (const [oldKey, oldFace] of loadedFaces) {
    if (oldKey !== key && oldKey.startsWith(prefix)) {
      document.fonts.delete(oldFace);
      loadedFaces.delete(oldKey);
      if (activeKeyByFamily.get(family) === oldKey) activeKeyByFamily.delete(family);
      changed = true;
    }
  }
  const alreadyActive =
    activeKeyByFamily.get(family) === key &&
    loadedFaces.get(key) === face &&
    (typeof document.fonts.has === 'function' ? document.fonts.has(face) : true);
  // 幂等确保当前期望的 FontFace 处于已注册生效状态。
  document.fonts.add(face);
  activeKeyByFamily.set(family, key);
  if (!alreadyActive) changed = true;
  return changed;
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

async function loadFontFace(
  font: ServerFontItem,
  key: string,
): Promise<EnsureServerFontLoadResult> {
  const familyKey = font.family;
  try {
    // 单字重字体（内置 5 款均为 Medium/Regular）注册为 400 normal，
    // 由浏览器按需合成粗体/斜体；若声明 `400 700` 反而不会合成粗体。
    const descriptors: FontFaceDescriptors = { weight: '400', style: 'normal' };
    let face: FontFace;
    if (isTauriRuntime()) {
      let raw: unknown;
      try {
        raw = await invokeTauri<unknown>('read_font_file', {
          source: font.source,
          file: font.file,
        });
      } catch (error) {
        throw new Error(`字体文件读取失败：${formatTauriError(error)}`);
      }
      const buffer = toArrayBuffer(raw);
      if (buffer.byteLength === 0) throw new Error('字体文件为空');
      // Tauri 模式下直接传入二进制数据，不再请求 /api/fonts/file HTTP URL。
      face = new FontFace(formatCssFontFamily(font.family), buffer, descriptors);
    } else {
      face = new FontFace(formatCssFontFamily(font.family), `url("${font.url}")`, descriptors);
    }
    await face.load();
    // 下载期间同族切换到了其他字体：丢弃过期结果，不注册也不清理新的 face。
    if (desiredKeyByFamily.get(familyKey) !== key) {
      return { ok: false, stale: true };
    }
    const changed = activateFamilyFace(font.family, key, face);
    loadedFaces.set(key, face);
    return { ok: true, changed };
  } catch (error) {
    if (desiredKeyByFamily.get(familyKey) !== key) {
      return { ok: false, stale: true };
    }
    return { ok: false, error: formatTauriError(error) };
  }
}

/**
 * 按需下载并注册服务器字体，并返回结构化结果。
 * 仅当用户在样式中真正选中该字体时调用，避免一次性下载所有大体积中文字体。
 */
export async function ensureServerFontLoadedWithResult(
  font: ServerFontItem,
): Promise<EnsureServerFontLoadResult> {
  if (typeof document === 'undefined' || typeof FontFace === 'undefined') {
    return { ok: false, error: '当前环境不支持字体加载' };
  }

  const familyKey = font.family;
  const key = faceKey(font);
  // 每次请求（含缓存命中/复用进行中任务）都先声明同族当前期望的字体键。
  desiredKeyByFamily.set(familyKey, key);

  const loaded = loadedFaces.get(key);
  if (loaded) {
    try {
      const changed = activateFamilyFace(familyKey, key, loaded);
      return { ok: true, changed };
    } catch (error) {
      return { ok: false, error: formatTauriError(error) };
    }
  }

  const pending = inflightFaces.get(key);
  if (pending) return pending;

  const task = (async () => {
    try {
      // 先让出同步阶段，确保 `inflightFaces.set` 一定早于 `finally` 清理执行，
      // 即使 `FontFace` 构造等同步步骤抛错也不会残留永久在途记录。
      await Promise.resolve();
      return await loadFontFace(font, key);
    } finally {
      // 同一 cacheKey 同时只存在一个在途任务，此处删除必然对应本次任务。
      inflightFaces.delete(key);
    }
  })();
  inflightFaces.set(key, task);
  return task;
}

/** 按需下载并注册服务器字体；向后兼容的布尔返回值封装。 */
export async function ensureServerFontLoaded(font: ServerFontItem): Promise<boolean> {
  const result = await ensureServerFontLoadedWithResult(font);
  return result.ok;
}
