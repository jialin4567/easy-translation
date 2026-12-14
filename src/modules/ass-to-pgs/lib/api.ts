/**
 * ASS → PGS 后端 API 客户端（与冻结契约严格对应）。
 * 所有错误统一抛出 PgsApiError，便于 UI 区分 404 / 413 / 503 等情况。
 */

export type PgsEngineId = 'mkvtool' | 'ass2bdnxml';
export type PgsResolution = '1920x1080' | '3840x2160' | '1280x720';
export type PgsFps =
  | '23.976'
  | '24'
  | '25'
  | '29.97'
  | '30'
  | '50'
  | '59.94'
  | '60';

export type PgsJobStatus = 'queued' | 'rendering' | 'done' | 'failed' | 'cancelled';

export type PgsEngineReasonCode = 'not_found' | 'exec_failed' | 'timeout' | 'disabled';

export interface PgsEngineInfo {
  id: PgsEngineId;
  label: string;
  available: boolean;
  version?: string;
  reason?: string;
  reasonCode?: PgsEngineReasonCode;
  reasonDetail?: string;
  supportedResolutions: PgsResolution[];
  supportedFps: PgsFps[];
}

export interface PgsCapabilities {
  available: boolean;
  defaultEngine: PgsEngineId | null;
  engines: PgsEngineInfo[];
  fontCheckAvailable: boolean;
  fonts: { builtinCount: number; customCount: number; totalCount: number };
  limits: {
    maxAssBytes: number;
    maxQueueSize: number;
    maxConcurrency: number;
    jobTimeoutMs: number;
    jobTtlMs: number;
    metadataTtlMs: number;
    maxTerminalJobs: number;
  };
}

export interface PgsFontUsage {
  name: string;
  normalizedName: string;
  isVertical: boolean;
  usages: { styles: string[]; inlineCount: number };
}

export interface PgsMatchedFont extends PgsFontUsage {
  source: 'builtin' | 'custom' | 'system';
}

export interface PgsAvailableFont {
  family: string;
  source: 'builtin' | 'custom' | 'system';
}

export interface PgsFontCheckResult {
  matched: PgsMatchedFont[];
  missing: PgsFontUsage[];
  availableFonts: PgsAvailableFont[];
}

export interface PgsJobSnapshot {
  id: string;
  status: PgsJobStatus;
  fileName: string;
  outputFileName: string;
  engine: PgsEngineId;
  resolution: PgsResolution;
  fps: PgsFps;
  fallbackFont: string | null;
  queuePosition: number;
  /** epoch 毫秒 */
  createdAt: number;
  /** epoch 毫秒 */
  startedAt: number | null;
  /** epoch 毫秒 */
  finishedAt: number | null;
  elapsedMs: number;
  /** epoch 毫秒 */
  expiresAt: number | null;
  outputSizeBytes: number | null;
  error: string | null;
  errorCode: string | null;
  /** 引擎 stderr/stdout 的脱敏关键行（可能为 null）。 */
  errorDetail?: string | null;
  /** `done` 且 `.sup` 产物已按 TTL 清理时为 true（任务记录仍在）。 */
  artifactExpired?: boolean;
}

export interface CreatePgsJobInput {
  assContent: string;
  fileName: string;
  engine?: PgsEngineId;
  resolution: PgsResolution;
  fps: PgsFps;
  fallbackFont?: string;
}

export class PgsApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly job: PgsJobSnapshot | null;

  constructor(
    status: number,
    message: string,
    options: { code?: string | null; job?: PgsJobSnapshot | null } = {},
  ) {
    super(message);
    this.name = 'PgsApiError';
    this.status = status;
    this.code = options.code ?? null;
    this.job = options.job ?? null;
  }
}

function errorMessageFromBody(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const record = body as { error?: unknown; message?: unknown };
    if (typeof record.error === 'string' && record.error.trim()) return record.error.trim();
    if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
  }
  return fallback;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { error: text.slice(0, 200) };
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const body = await readJson(response);
  if (!response.ok) {
    const record = (body ?? {}) as { code?: unknown; job?: unknown };
    throw new PgsApiError(response.status, errorMessageFromBody(body, `请求失败（HTTP ${response.status}）`), {
      code: typeof record.code === 'string' ? record.code : null,
      job: record.job && typeof record.job === 'object' ? (record.job as PgsJobSnapshot) : null,
    });
  }
  return body as T;
}

export function fetchPgsCapabilities(signal?: AbortSignal): Promise<PgsCapabilities> {
  return requestJson<PgsCapabilities>('/api/pgs/capabilities', { signal });
}

export function checkAssFonts(assContent: string, signal?: AbortSignal): Promise<PgsFontCheckResult> {
  return requestJson<PgsFontCheckResult>('/api/pgs/check-fonts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assContent }),
    signal,
  });
}

export function createPgsJob(input: CreatePgsJobInput): Promise<PgsJobSnapshot> {
  return requestJson<PgsJobSnapshot>('/api/pgs/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export function getPgsJob(id: string, signal?: AbortSignal): Promise<PgsJobSnapshot> {
  return requestJson<PgsJobSnapshot>(`/api/pgs/jobs/${encodeURIComponent(id)}`, { signal });
}

/**
 * 取消任务：200 返回更新后的快照；409 表示已进入终态，直接返回响应中的 job
 * 交给 UI 同步终态，不作为异常处理。
 */
export async function cancelPgsJob(id: string): Promise<PgsJobSnapshot> {
  const response = await fetch(`/api/pgs/jobs/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    cache: 'no-store',
  });
  const body = await readJson(response);
  if (response.ok) return body as PgsJobSnapshot;
  if (response.status === 409) {
    const job = (body as { job?: PgsJobSnapshot } | null)?.job;
    if (job) return job;
  }
  throw new PgsApiError(
    response.status,
    errorMessageFromBody(body, `取消失败（HTTP ${response.status}）`),
  );
}

/** 下载 .sup：必须先校验 res.ok，避免把 404/409 的错误 JSON 当成字幕下载。 */
export async function downloadPgsSup(id: string): Promise<Blob> {
  const response = await fetch(`/api/pgs/jobs/${encodeURIComponent(id)}/download`, {
    cache: 'no-store',
  });
  if (!response.ok) {
    const body = await readJson(response);
    throw new PgsApiError(
      response.status,
      errorMessageFromBody(body, `下载失败（HTTP ${response.status}）`),
    );
  }
  return response.blob();
}
