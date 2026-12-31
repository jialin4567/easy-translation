import {
  EnPunctuationRule,
  PunctuationMode,
  SubtitleCleanupRule,
  ZhPunctuationRule,
} from '@/lib/subtitlePunctuationRules';
import { TranslateCue, TranslateOutputMode } from './srtCodec';

export type TranslatorExportMode = TranslateOutputMode | 'both';

export interface TranslatorFileJob {
  id: string;
  name: string;
  encoding: string;
  cues: TranslateCue[];
  createdAt: number;
  updatedAt: number;
}

export interface TranslatorPreferences {
  sourceLanguage: string;
  targetLanguage: string;
  exportMode: TranslatorExportMode;
  /** 双语排列顺序：译文在上 / 原文在上 */
  bilingualOrder: 'targetFirst' | 'originalFirst';
  batchSize: number;
  contextLines: number;
  /** 下文参考行数：紧随当前批次之后的字幕行，仅作上下文提示，默认 3 */
  contextAfterLines: number;
  /** 影片背景与人物备注，仅供理解剧情与人物关系，默认空 */
  storyContext: string;
  /** 是否精简冗余口语助词，默认关闭 */
  stripFillerWords: boolean;
  concurrency: number;
  useCache: boolean;
  exportNameTemplate: string;
  postRemoveChars: string;
  /** 是否启用自定义标点与清理规则；默认关闭以保持旧版导出行为 */
  punctuationRulesEnabled: boolean;
  /** 中文译文标点规则（导出后处理），默认全部保留 */
  zhPunctuationRule: ZhPunctuationRule;
  /** 英文/外语原文标点规则（导出后处理），默认全部保留 */
  enPunctuationRule: EnPunctuationRule;
  /** 字幕清理规则（HTML/ASS 标签与折行折叠），默认全部关闭 */
  cleanupRule: SubtitleCleanupRule;
  /** 双语输出时，带位置标签的行取消双语（仅输出单行） */
  stripBilingualForPositioned: boolean;
  /** 位置标签匹配范围：所有 \an/\pos/\move 或仅 {\an8} */
  positionedTagScope: 'all' | 'an8Only';
  /** 取消双语时保留译文还是原文 */
  positionedLineKeep: 'target' | 'original';
  /** 兼容旧版存储字段（新版以 promptPresets.ts / glossaries 为主） */
  systemPrompt?: string;
  glossary?: string;
}

/** UI 与归一化共同支持的并发档位（4 会就近归一到 3，避免下拉框出现空值）。 */
export const TRANSLATOR_CONCURRENCY_TIERS: readonly number[] = [1, 2, 3, 5];

export const DEFAULT_TRANSLATOR_PREFERENCES: TranslatorPreferences = {
  sourceLanguage: 'auto',
  targetLanguage: '简体中文',
  exportMode: 'bilingual',
  bilingualOrder: 'targetFirst',
  batchSize: 20,
  contextLines: 3,
  contextAfterLines: 3,
  storyContext: '',
  stripFillerWords: false,
  concurrency: 3,
  useCache: true,
  exportNameTemplate: '{name}_{mode}.srt',
  postRemoveChars: '',
  punctuationRulesEnabled: false,
  zhPunctuationRule: { mode: 'keep_all' },
  enPunctuationRule: {
    mode: 'keep_all',
    preserveContractionApostrophe: true,
    replaceSeparatorsWithSpace: true,
  },
  cleanupRule: {
    stripHtmlTags: false,
    stripAssTags: false,
    collapseLines: false,
  },
  stripBilingualForPositioned: false,
  positionedTagScope: 'all',
  positionedLineKeep: 'target',
};

export function normalizeTranslatorConcurrency(value: number | undefined, fallback = 3): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.max(1, Math.floor(value));
  if (floored >= 5) return 5;
  if (floored >= 3) return 3;
  return floored;
}

const DB_NAME = 'subtitle_pipeline_translator_v1';
const DB_VERSION = 2;
const STORE_NAME = 'jobs';
const CACHE_STORE_NAME = 'translation_cache';
const CACHE_UPDATED_AT_INDEX = 'updatedAt';
export const TRANSLATOR_PREFS_STORAGE_KEY = 'subtitle_pipeline_translator_prefs_v1';

function hasIndexedDb(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openTranslatorDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // v1 -> v2 平滑升级：只新增 translation_cache，原有 jobs store 数据保持不变。
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
        const cacheStore = db.createObjectStore(CACHE_STORE_NAME, { keyPath: 'cacheKey' });
        cacheStore.createIndex(CACHE_UPDATED_AT_INDEX, CACHE_UPDATED_AT_INDEX);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // 其他标签页触发版本升级时主动关闭旧连接，避免阻塞对方升级。
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('无法打开 IndexedDB 缓存库'));
    req.onblocked = () => reject(new Error('IndexedDB 升级被其他标签页阻塞'));
  });
}

/**
 * 读取全部持久化的翻译文件任务；
 * 自动将刷新前停留在 translating 状态的条目还原为 pending，确保断点续传不漏行且不重复计费已完成条。
 */
export async function loadAllTranslatorJobs(): Promise<TranslatorFileJob[]> {
  if (!hasIndexedDb()) return [];
  try {
    const db = await openTranslatorDb();
    try {
      const jobs = await new Promise<TranslatorFileJob[]>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => resolve((req.result as TranslatorFileJob[]) ?? []);
        req.onerror = () => reject(req.error ?? new Error('读取翻译任务缓存失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
      });

      return jobs
        .map((job) => ({
          ...job,
          cues: (job.cues ?? []).map((c) =>
            c.status === 'translating' ? { ...c, status: 'pending' as const } : c,
          ),
        }))
        .sort((a, b) => a.createdAt - b.createdAt);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/**
 * 持久化单个翻译任务。
 * 返回是否真正落盘：IndexedDB 不可用或写入异常时返回 false，供两阶段中继确认判断。
 */
export async function saveTranslatorJob(job: TranslatorFileJob): Promise<boolean> {
  if (!hasIndexedDb()) return false;
  try {
    const db = await openTranslatorDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put({ ...job, updatedAt: Date.now() });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('写入翻译缓存失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
      });
      return true;
    } finally {
      db.close();
    }
  } catch {
    // 浏览器隐私模式或配额限制：如实返回失败，由调用方提示并保留中转文件
    return false;
  }
}

export interface TranslatorJobPersistScheduler {
  /**
   * 排队保存任务：
   * - 非 force：同一 jobId 领先写 + 1500ms 窗口内合并为 trailing 写；
   * - force：立即清除 trailing timer，把最新快照排到串行链队尾并返回可 await 的 Promise。
   */
  persist: (job: TranslatorFileJob, force?: boolean) => Promise<boolean>;
  /** 立即冲刷指定 / 全部 job 的 trailing 快照，并等待串行链完成。 */
  flush: (jobId?: string) => Promise<void>;
  /** 清理所有未触发的 trailing timer（不会中断已在途写入）。 */
  dispose: () => void;
}

export interface TranslatorJobPersistSchedulerOptions {
  save: (job: TranslatorFileJob) => Promise<boolean>;
  /** 节流窗口，默认 1500ms。 */
  throttleMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

interface PendingPersist {
  latest: TranslatorFileJob;
  timer: ReturnType<typeof setTimeout> | null;
  promise: Promise<boolean>;
  resolve: (value: boolean) => void;
  reject: (reason: unknown) => void;
}

/**
 * 为 IndexedDB 落盘提供「按 jobId 串行 + leading/trailing 节流」调度器。
 *
 * 关键保证：
 * 1. 同一 jobId 任意时刻最多 1 个 save 在途（Promise 串行链）；
 * 2. 非 force 在窗口内只保留最新快照并挂 trailing timer，窗口末尾绝不丢进度；
 * 3. force 会清除 trailing timer 并把最新快照排到链尾，旧快照不可能晚提交覆盖 finalJob。
 */
export function createTranslatorJobPersistScheduler(
  options: TranslatorJobPersistSchedulerOptions,
): TranslatorJobPersistScheduler {
  const throttleMs = Math.max(0, options.throttleMs ?? 1500);
  const now = options.now ?? (() => Date.now());
  const setTimer =
    options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));

  const chains = new Map<string, Promise<boolean>>();
  const lastWriteAt = new Map<string, number>();
  const pending = new Map<string, PendingPersist>();

  const enqueue = (job: TranslatorFileJob): Promise<boolean> => {
    const jobId = job.id;
    const previous = chains.get(jobId) ?? Promise.resolve(true);
    const run = previous
      .catch(() => false)
      .then(() => options.save({ ...job, cues: job.cues.slice() }));
    const tracked = run.catch(() => false);
    chains.set(jobId, tracked);
    void tracked.finally(() => {
      if (chains.get(jobId) === tracked) chains.delete(jobId);
    });
    return run;
  };

  const enqueuePending = (jobId: string, entry: PendingPersist): Promise<boolean> => {
    if (entry.timer !== null) {
      clearTimer(entry.timer);
      entry.timer = null;
    }
    pending.delete(jobId);
    lastWriteAt.set(jobId, now());
    const promise = enqueue(entry.latest);
    promise.then(entry.resolve, entry.reject);
    return entry.promise;
  };

  const persist = (job: TranslatorFileJob, force = false): Promise<boolean> => {
    const jobId = job.id;
    const existing = pending.get(jobId);

    if (existing) {
      existing.latest = job;
      if (!force) return existing.promise;
      return enqueuePending(jobId, existing);
    }

    if (force) {
      lastWriteAt.set(jobId, now());
      return enqueue(job);
    }

    const lastWrite = lastWriteAt.get(jobId);
    const elapsed = lastWrite === undefined ? Number.POSITIVE_INFINITY : now() - lastWrite;
    if (elapsed >= throttleMs) {
      lastWriteAt.set(jobId, now());
      return enqueue(job);
    }

    let resolvePromise!: (value: boolean) => void;
    let rejectPromise!: (reason: unknown) => void;
    const promise = new Promise<boolean>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const entry: PendingPersist = {
      latest: job,
      timer: null,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
    };
    const waitMs = Math.max(0, throttleMs - elapsed);
    entry.timer = setTimer(() => {
      if (pending.get(jobId) !== entry) return;
      enqueuePending(jobId, entry);
    }, waitMs);
    pending.set(jobId, entry);
    return promise;
  };

  const flush = async (jobId?: string): Promise<void> => {
    const ids = new Set<string>();
    if (jobId) {
      ids.add(jobId);
    } else {
      for (const id of pending.keys()) ids.add(id);
      for (const id of chains.keys()) ids.add(id);
    }

    const waits: Array<Promise<unknown>> = [];
    for (const id of ids) {
      const entry = pending.get(id);
      if (entry) {
        waits.push(enqueuePending(id, entry));
      }
      const chain = chains.get(id);
      if (chain) waits.push(chain);
    }
    await Promise.allSettled(waits);
  };

  const dispose = () => {
    for (const entry of pending.values()) {
      if (entry.timer !== null) clearTimer(entry.timer);
    }
    pending.clear();
  };

  return { persist, flush, dispose };
}

export async function deleteTranslatorJob(id: string): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    const db = await openTranslatorDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('删除翻译缓存失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
      });
    } finally {
      db.close();
    }
  } catch {
    // ignore
  }
}

export async function clearAllTranslatorJobs(): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    const db = await openTranslatorDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('清空翻译缓存失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
      });
    } finally {
      db.close();
    }
  } catch {
    // ignore
  }
}

/* -------------------------------------------------------------------------- */
/* 翻译记忆缓存（translation_cache）                                             */
/* -------------------------------------------------------------------------- */

export const TRANSLATION_CACHE_VERSION = 'v1';
/** 翻译记忆库容量上限；超限时按 updatedAt 清理最旧条目。 */
export const TRANSLATION_CACHE_MAX_ENTRIES = 20_000;

export interface TranslationCacheEntry {
  cacheKey: string;
  fingerprint: string;
  originalText: string;
  rawTranslatedText: string;
  updatedAt: number;
}

export interface TranslationCacheFingerprintParams {
  sourceLang?: string;
  targetLang: string;
  providerId?: string;
  baseUrl?: string;
  model: string;
  /** 实际生效的系统提示词（预设或自定义） */
  systemPrompt?: string;
  glossary?: string;
  /** 影片背景与人物备注；仅非空时写入指纹，保持默认指纹与旧版一致 */
  storyContext?: string;
  /** 是否精简冗余口语助词；仅 true 时写入指纹，保持默认指纹与旧版一致 */
  stripFillerWords?: boolean;
}

export interface TranslationCacheAccess {
  fingerprint: string;
  getBatch: (keys: readonly string[]) => Promise<Map<string, TranslationCacheEntry>>;
  putBatch: (entries: readonly TranslationCacheEntry[]) => Promise<void>;
}

/**
 * 术语表规范化：按行去空白、去空行、去重后排序，避免仅换行顺序变化导致缓存失效。
 */
export function normalizeGlossaryForCache(glossary?: string): string {
  if (!glossary) return '';
  return Array.from(
    new Set(
      glossary
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  )
    .sort()
    .join('\n');
}

/** 构建翻译记忆指纹：模型 / 语言 / 提示词 / 术语表任一变化都会产生新指纹。 */
export function buildTranslationCacheFingerprint(
  params: TranslationCacheFingerprintParams,
): string {
  const payload: Record<string, unknown> = {
    v: TRANSLATION_CACHE_VERSION,
    sourceLang: params.sourceLang?.trim() || 'auto',
    targetLang: params.targetLang.trim(),
    providerId: params.providerId?.trim() ?? '',
    baseUrl: params.baseUrl?.trim() ?? '',
    model: params.model.trim(),
    systemPrompt: (params.systemPrompt ?? '').trim(),
    glossary: normalizeGlossaryForCache(params.glossary),
  };
  const trimmedStoryContext = params.storyContext?.trim();
  if (trimmedStoryContext) {
    payload.storyContext = trimmedStoryContext;
  }
  if (params.stripFillerWords === true) {
    payload.stripFillerWords = true;
  }
  return JSON.stringify(payload);
}

/** 稳定短哈希（FNV-1a），仅用于生成紧凑 cacheKey；碰撞由 fingerprint + originalText 双重校验兜底。 */
function hashCacheKeyPart(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function buildTranslationCacheKey(fingerprint: string, originalText: string): string {
  return `${hashCacheKeyPart(fingerprint)}-${originalText.length}-${hashCacheKeyPart(originalText)}`;
}

/**
 * 纯函数：按 updatedAt 从新到旧保留 maxEntries 条，返回应保留的条目。
 * 供内存回退与单测复用，IndexedDB 路径使用 updatedAt 索引游标清理。
 */
export function trimTranslationCacheEntries(
  entries: readonly TranslationCacheEntry[],
  maxEntries: number = TRANSLATION_CACHE_MAX_ENTRIES,
): TranslationCacheEntry[] {
  if (maxEntries <= 0) return [];
  if (entries.length <= maxEntries) return entries.slice();
  return entries
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, maxEntries);
}

// IndexedDB 不可用（SSR / 隐私模式 / 单测）时的进程内回退，保证缓存逻辑仍可运行。
const memoryTranslationCache = new Map<string, TranslationCacheEntry>();

async function readCacheBatchFromDb(
  keys: readonly string[],
): Promise<Map<string, TranslationCacheEntry>> {
  const db = await openTranslatorDb();
  try {
    const result = new Map<string, TranslationCacheEntry>();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CACHE_STORE_NAME, 'readonly');
      const store = tx.objectStore(CACHE_STORE_NAME);
      Promise.all(
        keys.map(
          (key) =>
            new Promise<void>((resolveKey) => {
              const req = store.get(key);
              req.onsuccess = () => {
                const entry = req.result as TranslationCacheEntry | undefined;
                if (entry) result.set(key, entry);
                resolveKey();
              };
              req.onerror = () => resolveKey();
            }),
        ),
      ).then(() => resolve(), reject);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
    });
    return result;
  } finally {
    db.close();
  }
}

async function trimTranslationCacheDb(db: IDBDatabase): Promise<void> {
  // 单事务内 count + 游标删除，避免多事务并发导致 TOCTOU 多删。
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE_NAME, 'readwrite');
    const store = tx.objectStore(CACHE_STORE_NAME);
    let removeCount = 0;
    const countReq = store.count();
    countReq.onerror = () => reject(countReq.error ?? new Error('统计翻译缓存失败'));
    countReq.onsuccess = () => {
      removeCount = (countReq.result ?? 0) - TRANSLATION_CACHE_MAX_ENTRIES;
      if (removeCount <= 0) return;
      const cursorReq = store.index(CACHE_UPDATED_AT_INDEX).openCursor();
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('清理翻译缓存失败'));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || removeCount <= 0) return;
        cursor.delete();
        removeCount--;
        cursor.continue();
      };
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
  });
}

/** 批量读取翻译缓存；未命中或异常均返回空/部分结果，绝不阻断主流程。 */
export async function getTranslationCacheBatch(
  keys: readonly string[],
): Promise<Map<string, TranslationCacheEntry>> {
  const uniqueKeys = [...new Set(keys)];
  if (uniqueKeys.length === 0) return new Map();

  if (!hasIndexedDb()) {
    const result = new Map<string, TranslationCacheEntry>();
    for (const key of uniqueKeys) {
      const entry = memoryTranslationCache.get(key);
      if (entry) result.set(key, entry);
    }
    return result;
  }

  try {
    return await readCacheBatchFromDb(uniqueKeys);
  } catch {
    return new Map();
  }
}

/** 批量写入翻译缓存，并维护容量上限；清理异常不阻断翻译主流程。 */
export async function putTranslationCacheBatch(
  entries: readonly TranslationCacheEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  const deduped = new Map<string, TranslationCacheEntry>();
  for (const entry of entries) deduped.set(entry.cacheKey, entry);
  const values = [...deduped.values()];

  if (!hasIndexedDb()) {
    for (const entry of values) memoryTranslationCache.set(entry.cacheKey, entry);
    if (memoryTranslationCache.size > TRANSLATION_CACHE_MAX_ENTRIES) {
      const kept = trimTranslationCacheEntries([...memoryTranslationCache.values()]);
      memoryTranslationCache.clear();
      for (const entry of kept) memoryTranslationCache.set(entry.cacheKey, entry);
    }
    return;
  }

  try {
    const db = await openTranslatorDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(CACHE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(CACHE_STORE_NAME);
        for (const entry of values) store.put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('写入翻译缓存失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
      });
      try {
        await trimTranslationCacheDb(db);
      } catch {
        // 容量清理失败不阻断主流程
      }
    } finally {
      db.close();
    }
  } catch {
    // 写入失败不阻断主流程
  }
}

export async function countTranslationCache(): Promise<number> {
  if (!hasIndexedDb()) return memoryTranslationCache.size;
  try {
    const db = await openTranslatorDb();
    try {
      return await new Promise<number>((resolve, reject) => {
        const tx = db.transaction(CACHE_STORE_NAME, 'readonly');
        const req = tx.objectStore(CACHE_STORE_NAME).count();
        req.onsuccess = () => resolve(req.result ?? 0);
        req.onerror = () => reject(req.error ?? new Error('统计翻译缓存失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
      });
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}

export async function clearTranslationCache(): Promise<void> {
  memoryTranslationCache.clear();
  if (!hasIndexedDb()) return;
  try {
    const db = await openTranslatorDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(CACHE_STORE_NAME, 'readwrite');
        tx.objectStore(CACHE_STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('清空翻译缓存失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务已中止'));
      });
    } finally {
      db.close();
    }
  } catch {
    // ignore
  }
}

function normalizePunctuationMode(value: unknown, fallback: PunctuationMode): PunctuationMode {
  return value === 'keep_all' || value === 'strip_all' || value === 'keep_only'
    ? value
    : fallback;
}

export function sanitizeZhPunctuationRule(
  raw: unknown,
  fallback: ZhPunctuationRule = { mode: 'keep_all' },
): ZhPunctuationRule {
  if (!raw || typeof raw !== 'object') {
    return { mode: fallback.mode, ...(fallback.keepChars !== undefined ? { keepChars: fallback.keepChars } : {}) };
  }
  const record = raw as Record<string, unknown>;
  const mode = normalizePunctuationMode(record.mode, fallback.mode);
  const keepChars =
    typeof record.keepChars === 'string'
      ? record.keepChars.slice(0, 200)
      : fallback.keepChars;
  return { mode, ...(keepChars !== undefined ? { keepChars } : {}) };
}

export function sanitizeEnPunctuationRule(
  raw: unknown,
  fallback: EnPunctuationRule = {
    mode: 'keep_all',
    preserveContractionApostrophe: true,
    replaceSeparatorsWithSpace: true,
  },
): EnPunctuationRule {
  const defaults: EnPunctuationRule = {
    mode: fallback.mode,
    preserveContractionApostrophe: fallback.preserveContractionApostrophe ?? true,
    replaceSeparatorsWithSpace: fallback.replaceSeparatorsWithSpace ?? true,
    ...(fallback.keepChars !== undefined ? { keepChars: fallback.keepChars } : {}),
  };
  if (!raw || typeof raw !== 'object') return defaults;
  const record = raw as Record<string, unknown>;
  const keepChars =
    typeof record.keepChars === 'string' ? record.keepChars.slice(0, 200) : defaults.keepChars;
  return {
    mode: normalizePunctuationMode(record.mode, defaults.mode),
    preserveContractionApostrophe:
      typeof record.preserveContractionApostrophe === 'boolean'
        ? record.preserveContractionApostrophe
        : defaults.preserveContractionApostrophe,
    replaceSeparatorsWithSpace:
      typeof record.replaceSeparatorsWithSpace === 'boolean'
        ? record.replaceSeparatorsWithSpace
        : defaults.replaceSeparatorsWithSpace,
    ...(keepChars !== undefined ? { keepChars } : {}),
  };
}

export function sanitizeSubtitleCleanupRule(
  raw: unknown,
  fallback: SubtitleCleanupRule = {
    stripHtmlTags: false,
    stripAssTags: false,
    collapseLines: false,
  },
): SubtitleCleanupRule {
  const defaults = {
    stripHtmlTags: fallback.stripHtmlTags ?? false,
    stripAssTags: fallback.stripAssTags ?? false,
    collapseLines: fallback.collapseLines ?? false,
  };
  if (!raw || typeof raw !== 'object') return defaults;
  const record = raw as Record<string, unknown>;
  return {
    stripHtmlTags:
      typeof record.stripHtmlTags === 'boolean'
        ? record.stripHtmlTags
        : defaults.stripHtmlTags,
    stripAssTags:
      typeof record.stripAssTags === 'boolean' ? record.stripAssTags : defaults.stripAssTags,
    collapseLines:
      typeof record.collapseLines === 'boolean' ? record.collapseLines : defaults.collapseLines,
  };
}

export function sanitizeTranslatorPreferences(
  parsed: (Partial<TranslatorPreferences> & { outputMode?: TranslateOutputMode }) | null | undefined,
  defaults: TranslatorPreferences,
): TranslatorPreferences {
  if (!parsed || typeof parsed !== 'object') return defaults;

  const rawMode = parsed.exportMode ?? parsed.outputMode;
  const exportMode: TranslatorExportMode =
    rawMode === 'targetOnly' || rawMode === 'both' || rawMode === 'bilingual'
      ? rawMode
      : defaults.exportMode;

  return {
    sourceLanguage:
      typeof parsed.sourceLanguage === 'string' && parsed.sourceLanguage.trim()
        ? parsed.sourceLanguage
        : defaults.sourceLanguage,
    targetLanguage:
      typeof parsed.targetLanguage === 'string' && parsed.targetLanguage.trim()
        ? parsed.targetLanguage
        : defaults.targetLanguage,
    exportMode,
    batchSize:
      typeof parsed.batchSize === 'number' && Number.isFinite(parsed.batchSize)
        ? Math.min(100, Math.max(1, Math.floor(parsed.batchSize)))
        : defaults.batchSize,
    contextLines:
      typeof parsed.contextLines === 'number' && Number.isFinite(parsed.contextLines)
        ? Math.min(10, Math.max(0, Math.floor(parsed.contextLines)))
        : defaults.contextLines,
    contextAfterLines:
      typeof parsed.contextAfterLines === 'number' && Number.isFinite(parsed.contextAfterLines)
        ? Math.min(10, Math.max(0, Math.floor(parsed.contextAfterLines)))
        : 3,
    storyContext:
      typeof parsed.storyContext === 'string'
        ? parsed.storyContext.trim().slice(0, 2000)
        : '',
    stripFillerWords:
      typeof parsed.stripFillerWords === 'boolean' ? parsed.stripFillerWords : false,
    concurrency: normalizeTranslatorConcurrency(parsed.concurrency, defaults.concurrency),
    useCache: typeof parsed.useCache === 'boolean' ? parsed.useCache : defaults.useCache,
    bilingualOrder:
      parsed.bilingualOrder === 'originalFirst' || parsed.bilingualOrder === 'targetFirst'
        ? parsed.bilingualOrder
        : defaults.bilingualOrder,
    exportNameTemplate:
      typeof parsed.exportNameTemplate === 'string' && parsed.exportNameTemplate.trim()
        ? parsed.exportNameTemplate
        : defaults.exportNameTemplate,
    postRemoveChars:
      typeof parsed.postRemoveChars === 'string'
        ? parsed.postRemoveChars
        : defaults.postRemoveChars,
    punctuationRulesEnabled:
      typeof parsed.punctuationRulesEnabled === 'boolean'
        ? parsed.punctuationRulesEnabled
        : false,
    zhPunctuationRule: sanitizeZhPunctuationRule(
      parsed.zhPunctuationRule,
      defaults.zhPunctuationRule,
    ),
    enPunctuationRule: sanitizeEnPunctuationRule(
      parsed.enPunctuationRule,
      defaults.enPunctuationRule,
    ),
    cleanupRule: sanitizeSubtitleCleanupRule(parsed.cleanupRule, defaults.cleanupRule),
    stripBilingualForPositioned:
      typeof parsed.stripBilingualForPositioned === 'boolean'
        ? parsed.stripBilingualForPositioned
        : defaults.stripBilingualForPositioned,
    positionedTagScope:
      parsed.positionedTagScope === 'all' || parsed.positionedTagScope === 'an8Only'
        ? parsed.positionedTagScope
        : defaults.positionedTagScope,
    positionedLineKeep:
      parsed.positionedLineKeep === 'target' || parsed.positionedLineKeep === 'original'
        ? parsed.positionedLineKeep
        : defaults.positionedLineKeep,
    glossary: typeof parsed.glossary === 'string' ? parsed.glossary : undefined,
  };
}

export function loadTranslatorPreferences(
  defaults: TranslatorPreferences,
): TranslatorPreferences {
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(TRANSLATOR_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<TranslatorPreferences> & {
      outputMode?: TranslateOutputMode;
    };
    return sanitizeTranslatorPreferences(parsed, defaults);
  } catch {
    return defaults;
  }
}

export function saveTranslatorPreferences(prefs: TranslatorPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TRANSLATOR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}
