import type { PgsEngineId, PgsFps, PgsJobSnapshot, PgsJobStatus, PgsResolution } from './api';

export const PGS_ACTIVE_JOB_KEY = 'subtitle_pipeline_pgs_active_job_v1';
export const PGS_JOB_HISTORY_KEY = 'subtitle_pipeline_pgs_history_v1';
export const PGS_JOB_HISTORY_LIMIT = 5;

export interface PgsHistoryEntry {
  id: string;
  fileName: string;
  outputFileName: string;
  status: PgsJobStatus;
  engine: PgsEngineId;
  resolution: PgsResolution;
  fps: PgsFps;
  /** epoch 毫秒；兼容旧版 ISO 字符串 */
  createdAt: number | string;
  finishedAt: number | string | null;
  outputSizeBytes: number | null;
  /** epoch 毫秒；兼容旧版 ISO 字符串 */
  expiresAt: number | string | null;
  error: string | null;
  errorCode: string | null;
  errorDetail: string | null;
  /** `done` 且产物已按 TTL 清理时为 true。 */
  artifactExpired?: boolean;
}

export function toHistoryEntry(snapshot: PgsJobSnapshot): PgsHistoryEntry {
  return {
    id: snapshot.id,
    fileName: snapshot.fileName,
    outputFileName: snapshot.outputFileName,
    status: snapshot.status,
    engine: snapshot.engine,
    resolution: snapshot.resolution,
    fps: snapshot.fps,
    createdAt: snapshot.createdAt,
    finishedAt: snapshot.finishedAt,
    outputSizeBytes: snapshot.outputSizeBytes,
    expiresAt: snapshot.expiresAt,
    error: snapshot.error,
    errorCode: snapshot.errorCode ?? null,
    errorDetail: snapshot.errorDetail ?? null,
    artifactExpired: snapshot.artifactExpired ?? false,
  };
}

function safeStorage(kind: 'local' | 'session'): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

export function loadActiveJobId(): string | null {
  try {
    return safeStorage('session')?.getItem(PGS_ACTIVE_JOB_KEY) ?? null;
  } catch {
    return null;
  }
}

export function saveActiveJobId(id: string): void {
  try {
    safeStorage('session')?.setItem(PGS_ACTIVE_JOB_KEY, id);
  } catch {
    // 隐私模式下静默降级
  }
}

export function clearActiveJobId(): void {
  try {
    safeStorage('session')?.removeItem(PGS_ACTIVE_JOB_KEY);
  } catch {
    // ignore
  }
}

function isHistoryEntry(value: unknown): value is PgsHistoryEntry {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<PgsHistoryEntry>;
  return typeof item.id === 'string' && typeof item.fileName === 'string';
}

export function loadJobHistory(): PgsHistoryEntry[] {
  try {
    const raw = safeStorage('local')?.getItem(PGS_JOB_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isHistoryEntry).slice(0, PGS_JOB_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

export function saveJobHistory(entries: readonly PgsHistoryEntry[]): void {
  try {
    safeStorage('local')?.setItem(
      PGS_JOB_HISTORY_KEY,
      JSON.stringify(entries.slice(0, PGS_JOB_HISTORY_LIMIT)),
    );
  } catch {
    // ignore
  }
}

/** 最近 5 条：同 id 覆盖并置顶。 */
export function mergeHistory(
  entries: readonly PgsHistoryEntry[],
  next: PgsHistoryEntry,
): PgsHistoryEntry[] {
  return [next, ...entries.filter((entry) => entry.id !== next.id)].slice(0, PGS_JOB_HISTORY_LIMIT);
}

/**
 * 历史记录是否需要覆盖写入：状态变化或 `artifactExpired` 变化（产物被 TTL 清理）
 * 都需要更新，否则 `done` 记录会一直停留在“可下载”。
 */
export function shouldUpdateHistoryEntry(
  existing: PgsHistoryEntry | undefined,
  snapshot: PgsJobSnapshot,
): boolean {
  if (!existing) return true;
  if (existing.status !== snapshot.status) return true;
  return Boolean(existing.artifactExpired) !== Boolean(snapshot.artifactExpired);
}
