'use client';

import { create } from 'zustand';
import { PipelineFile, PipelineSlot } from './types';

export { createPipelineFile, normalizeBaseName } from './types';

export interface PipelineQueues {
  translate: PipelineFile[];
  'srt-to-ass': PipelineFile[];
  'ass-to-pgs': PipelineFile[];
}

export interface RelayPersistResult {
  persisted: boolean;
}

interface PersistedPipelineState {
  version: 1;
  queues: PipelineQueues;
}

export interface PipelineStoreState {
  queues: PipelineQueues;
  hydrated: boolean;
  /** 从 IndexedDB 懒加载一次中转队列（SSR 与隐私模式下安全降级） */
  ensureHydrated: () => Promise<void>;
  /** 写入目标步骤队列；同 fileName 视为覆盖，避免重复点击造成重复条目（不等待落盘） */
  enqueueFiles: (slot: PipelineSlot, files: readonly PipelineFile[]) => number;
  /** 写入目标步骤队列并等待 IndexedDB 事务完成 */
  stageFilesForStep: (
    slot: PipelineSlot,
    files: readonly PipelineFile[],
  ) => Promise<RelayPersistResult>;
  /** 读取待接收列表但不清理槽位（两阶段确认第一步） */
  getStagedFiles: (slot: PipelineSlot) => PipelineFile[];
  /** 目标页持久化完成后，仅清除已确认 ID（两阶段确认第二步） */
  acknowledgeRelayFiles: (
    slot: PipelineSlot,
    ids: readonly string[],
  ) => Promise<RelayPersistResult>;
  /** 读取并清空目标步骤队列（旧版消费式读取，保留兼容） */
  consumeFiles: (slot: PipelineSlot) => PipelineFile[];
  clearSlot: (slot: PipelineSlot) => void;
}

const DB_NAME = 'subtitle_pipeline_pipeline_v1';
const DB_VERSION = 1;
const STORE_NAME = 'pipeline_state';
const STATE_KEY = 'queues';

const EMPTY_QUEUES: PipelineQueues = {
  translate: [],
  'srt-to-ass': [],
  'ass-to-pgs': [],
};

let hydrationPromise: Promise<void> | null = null;
let persistChain: Promise<unknown> = Promise.resolve();

function emptyQueues(): PipelineQueues {
  return {
    translate: [],
    'srt-to-ass': [],
    'ass-to-pgs': [],
  };
}

function hasIndexedDb(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openPipelineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('无法打开流水线中转缓存'));
  });
}

function isPipelineFile(value: unknown): value is PipelineFile {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<PipelineFile>;
  return (
    typeof item.id === 'string' &&
    typeof item.baseName === 'string' &&
    typeof item.fileName === 'string' &&
    typeof item.content === 'string' &&
    (item.sourceStep === 'clean' ||
      item.sourceStep === 'translate' ||
      item.sourceStep === 'srt-to-ass') &&
    (item.format === undefined || item.format === 'srt' || item.format === 'ass')
  );
}

function sanitizeQueue(value: unknown): PipelineFile[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isPipelineFile).map((file) => ({
    ...file,
    // 旧版持久化数据没有 format 字段，按文件名后缀回退，默认 srt。
    format:
      file.format === 'ass' || (!file.format && /\.ass$/i.test(file.fileName)) ? 'ass' : 'srt',
    cueCount: typeof file.cueCount === 'number' && Number.isFinite(file.cueCount) ? file.cueCount : 0,
    createdAt:
      typeof file.createdAt === 'number' && Number.isFinite(file.createdAt) ? file.createdAt : 0,
  }));
}

function sanitizeQueues(value: unknown): PipelineQueues {
  if (!value || typeof value !== 'object') return emptyQueues();
  const raw = value as Partial<PipelineQueues>;
  return {
    translate: sanitizeQueue(raw.translate),
    'srt-to-ass': sanitizeQueue(raw['srt-to-ass']),
    // 旧版持久化数据缺少第 4 步槽位时平滑补空数组，零破坏性。
    'ass-to-pgs': sanitizeQueue(raw['ass-to-pgs']),
  };
}

/** 仅供测试/迁移检查：把任意旧版持久化结构规范化为当前四槽位。 */
export function sanitizePipelineQueues(value: unknown): PipelineQueues {
  return sanitizeQueues(value);
}

async function readPersistedQueues(): Promise<PipelineQueues> {
  if (!hasIndexedDb()) return emptyQueues();

  try {
    const db = await openPipelineDb();
    const result = await new Promise<PersistedPipelineState | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(STATE_KEY);
      req.onsuccess = () => resolve(req.result as PersistedPipelineState | undefined);
      req.onerror = () => reject(req.error ?? new Error('读取流水线中转缓存失败'));
    });
    db.close();
    if (!result || result.version !== 1) return emptyQueues();
    return sanitizeQueues(result.queues);
  } catch {
    return emptyQueues();
  }
}

async function writePersistedQueues(queues: PipelineQueues): Promise<boolean> {
  if (!hasIndexedDb()) return false;

  try {
    const db = await openPipelineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({ version: 1, queues } satisfies PersistedPipelineState, STATE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('写入流水线中转缓存失败'));
    });
    db.close();
    return true;
  } catch {
    // 隐私模式 / 配额限制 / 浏览器差异下返回失败，由调用方提示仅内存有效
    return false;
  }
}

/** 串行化所有 IndexedDB 写入，并返回本次事务是否真正落盘。 */
function persistQueuesStrict(queues: PipelineQueues): Promise<boolean> {
  const run = persistChain.then(() => writePersistedQueues(queues));
  persistChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function mergeQueues(loaded: PipelineQueues, current: PipelineQueues): PipelineQueues {
  const loadedFiles = [
    ...loaded.translate,
    ...loaded['srt-to-ass'],
    ...loaded['ass-to-pgs'],
  ];
  const loadedIds = new Set(loadedFiles.map((file) => file.id));

  const mergeSlot = (loadedSlot: PipelineFile[], currentSlot: PipelineFile[]): PipelineFile[] => {
    const pending = currentSlot.filter((file) => !loadedIds.has(file.id));
    const byName = new Map<string, PipelineFile>();
    for (const file of [...loadedSlot, ...pending]) {
      byName.set(file.fileName, file);
    }
    return [...byName.values()].sort((a, b) => a.createdAt - b.createdAt);
  };

  return {
    translate: mergeSlot(loaded.translate, current.translate),
    'srt-to-ass': mergeSlot(loaded['srt-to-ass'], current['srt-to-ass']),
    'ass-to-pgs': mergeSlot(loaded['ass-to-pgs'], current['ass-to-pgs']),
  };
}

function mergeIncomingFiles(
  slotFiles: readonly PipelineFile[],
  incoming: readonly PipelineFile[],
): PipelineFile[] {
  // 与 mergeQueues 保持一致：按 fileName 去重（含 incoming 自身），后项覆盖前项。
  const byName = new Map<string, PipelineFile>();
  for (const file of [...slotFiles, ...incoming]) {
    byName.set(file.fileName, file);
  }
  return [...byName.values()];
}

/** 同步清空入口（consume/clear）在水合完成后再落盘，避免未水合空快照覆写另一槽位。 */
function clearSlotSafely(slot: PipelineSlot): void {
  const state = usePipelineStore.getState();
  if (state.hydrated) {
    const nextQueues: PipelineQueues = { ...state.queues, [slot]: [] };
    usePipelineStore.setState({ queues: nextQueues });
    void persistQueuesStrict(nextQueues);
    return;
  }

  void state.ensureHydrated().then(() => {
    const latest = usePipelineStore.getState();
    if (latest.queues[slot].length === 0) return;
    const nextQueues: PipelineQueues = { ...latest.queues, [slot]: [] };
    usePipelineStore.setState({ queues: nextQueues });
    void persistQueuesStrict(nextQueues);
  });
}

export const usePipelineStore = create<PipelineStoreState>((set, get) => ({
  queues: { ...EMPTY_QUEUES },
  hydrated: false,

  ensureHydrated: () => {
    if (typeof window === 'undefined') {
      set({ hydrated: true });
      return Promise.resolve();
    }
    if (get().hydrated) return Promise.resolve();
    if (hydrationPromise) return hydrationPromise;

    hydrationPromise = readPersistedQueues()
      .then((loaded) => {
        set({ queues: mergeQueues(loaded, get().queues), hydrated: true });
      })
      .catch(() => {
        set({ hydrated: true });
      });

    return hydrationPromise;
  },

  enqueueFiles: (slot, files) => {
    const incoming = files.filter((file) => file.content.trim().length > 0);
    if (incoming.length === 0) return 0;

    const nextQueues: PipelineQueues = {
      ...get().queues,
      [slot]: mergeIncomingFiles(get().queues[slot], incoming),
    };
    set({ queues: nextQueues });
    void persistQueuesStrict(nextQueues);
    return incoming.length;
  },

  stageFilesForStep: async (slot, files) => {
    const incoming = files.filter((file) => file.content.trim().length > 0);
    if (incoming.length === 0) return { persisted: true };

    // 必须等水合完成，否则用未水合的空槽位写入会覆写另一槽位已持久化的数据。
    await get().ensureHydrated();

    const nextQueues: PipelineQueues = {
      ...get().queues,
      [slot]: mergeIncomingFiles(get().queues[slot], incoming),
    };
    set({ queues: nextQueues });
    return { persisted: await persistQueuesStrict(nextQueues) };
  },

  getStagedFiles: (slot) => [...get().queues[slot]],

  acknowledgeRelayFiles: async (slot, ids) => {
    const idSet = new Set(ids);
    if (idSet.size === 0) return { persisted: true };

    await get().ensureHydrated();

    const remaining = get().queues[slot].filter((file) => !idSet.has(file.id));
    if (remaining.length === get().queues[slot].length) return { persisted: true };

    const nextQueues: PipelineQueues = { ...get().queues, [slot]: remaining };
    set({ queues: nextQueues });
    return { persisted: await persistQueuesStrict(nextQueues) };
  },

  consumeFiles: (slot) => {
    const current = [...get().queues[slot]];
    if (current.length === 0) return [];

    clearSlotSafely(slot);
    return current;
  },

  clearSlot: (slot) => {
    if (get().queues[slot].length === 0) return;
    clearSlotSafely(slot);
  },
}));

/** 便捷函数：供非 React 逻辑与测试直接调用 */
export function enqueuePipelineFiles(slot: PipelineSlot, files: readonly PipelineFile[]): number {
  return usePipelineStore.getState().enqueueFiles(slot, files);
}

export function stageFilesForStep(
  slot: PipelineSlot,
  files: readonly PipelineFile[],
): Promise<RelayPersistResult> {
  return usePipelineStore.getState().stageFilesForStep(slot, files);
}

export function getStagedFiles(slot: PipelineSlot): PipelineFile[] {
  return usePipelineStore.getState().getStagedFiles(slot);
}

export function acknowledgeRelayFiles(
  slot: PipelineSlot,
  ids: readonly string[],
): Promise<RelayPersistResult> {
  return usePipelineStore.getState().acknowledgeRelayFiles(slot, ids);
}

export function consumePipelineFiles(slot: PipelineSlot): PipelineFile[] {
  return usePipelineStore.getState().consumeFiles(slot);
}

export function clearPipelineSlot(slot: PipelineSlot): void {
  usePipelineStore.getState().clearSlot(slot);
}

export function ensurePipelineStoreHydrated(): Promise<void> {
  return usePipelineStore.getState().ensureHydrated();
}
