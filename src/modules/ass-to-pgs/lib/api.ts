/**
 * ASS → PGS 后端 API 客户端（与冻结契约严格对应）。
 * 所有错误统一抛出 PgsApiError，便于 UI 区分 404 / 413 / 503 等情况。
 */

import { save } from '@tauri-apps/plugin-dialog';
import { triggerBlobDownload } from '@/lib/download';
import { invokeTauri, isTauriRuntime, toArrayBuffer } from '@/lib/tauri';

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

function createAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/** 将 Tauri 命令返回的结构化错误（PgsApiError 序列化体）统一映射为前端 PgsApiError。 */
function mapTauriPgsError(error: unknown, fallbackMessage: string): PgsApiError {
  if (error instanceof PgsApiError) return error;
  if (error && typeof error === 'object') {
    const record = error as {
      status?: unknown;
      code?: unknown;
      message?: unknown;
      error?: unknown;
      job?: unknown;
    };
    const status =
      typeof record.status === 'number' && Number.isFinite(record.status) ? record.status : 0;
    const code = typeof record.code === 'string' ? record.code : null;
    const job =
      record.job && typeof record.job === 'object' ? (record.job as PgsJobSnapshot) : null;
    const message =
      typeof record.message === 'string' && record.message.trim()
        ? record.message.trim()
        : typeof record.error === 'string' && record.error.trim()
          ? record.error.trim()
          : '';
    if (message || status > 0 || code || job) {
      return new PgsApiError(status, message || fallbackMessage, { code, job });
    }
  }
  if (typeof error === 'string' && error.trim()) {
    return new PgsApiError(0, error.trim());
  }
  if (error instanceof Error && error.message) {
    return new PgsApiError(0, error.message);
  }
  return new PgsApiError(0, fallbackMessage);
}

/** 调用 Tauri 命令并兼容 AbortSignal：中止后立即以 AbortError 拒绝，忽略迟到结果。 */
function invokeTauriPgs<T>(
  command: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (!signal) return invokeTauri<T>(command, args);

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    invokeTauri<T>(command, args).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

async function callTauriPgs<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  fallbackMessage: string,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await invokeTauriPgs<T>(command, args, signal);
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw mapTauriPgsError(error, fallbackMessage);
  }
}

export function fetchPgsCapabilities(signal?: AbortSignal): Promise<PgsCapabilities> {
  if (isTauriRuntime()) {
    return callTauriPgs<PgsCapabilities>('pgs_capabilities', undefined, '请求失败', signal);
  }
  return requestJson<PgsCapabilities>('/api/pgs/capabilities', { signal });
}

export function checkAssFonts(assContent: string, signal?: AbortSignal): Promise<PgsFontCheckResult> {
  if (isTauriRuntime()) {
    return callTauriPgs<PgsFontCheckResult>(
      'pgs_check_fonts',
      { assContent },
      '字体预检失败',
      signal,
    );
  }
  return requestJson<PgsFontCheckResult>('/api/pgs/check-fonts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assContent }),
    signal,
  });
}

export function createPgsJob(input: CreatePgsJobInput): Promise<PgsJobSnapshot> {
  if (isTauriRuntime()) {
    return callTauriPgs<PgsJobSnapshot>('pgs_create_job', { request: input }, '提交任务失败');
  }
  return requestJson<PgsJobSnapshot>('/api/pgs/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export function getPgsJob(id: string, signal?: AbortSignal): Promise<PgsJobSnapshot> {
  if (isTauriRuntime()) {
    return callTauriPgs<PgsJobSnapshot>('pgs_get_job', { id }, '查询任务失败', signal);
  }
  return requestJson<PgsJobSnapshot>(`/api/pgs/jobs/${encodeURIComponent(id)}`, { signal });
}

/**
 * 取消任务：200 返回更新后的快照；409 表示已进入终态，直接返回响应中的 job
 * 交给 UI 同步终态，不作为异常处理。
 */
export async function cancelPgsJob(id: string): Promise<PgsJobSnapshot> {
  if (isTauriRuntime()) {
    try {
      return await invokeTauriPgs<PgsJobSnapshot>('pgs_cancel_job', { id });
    } catch (error) {
      const mapped = mapTauriPgsError(error, '取消失败');
      if (mapped.status === 409 && mapped.job) return mapped.job;
      throw mapped;
    }
  }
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

/** 读取 .sup：Tauri 下走 IPC 二进制读取；Web 下先校验 res.ok，避免把错误 JSON 当字幕。 */
export async function downloadPgsSup(id: string): Promise<Blob> {
  if (isTauriRuntime()) {
    try {
      const data = await invokeTauriPgs<unknown>('pgs_read_job_sup', { id });
      return new Blob([toArrayBuffer(data)], { type: 'application/octet-stream' });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw mapTauriPgsError(error, '下载失败');
    }
  }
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

export type PgsSupExportResult = 'saved' | 'cancelled';

/**
 * 统一导出 .sup：
 * - Tauri：弹出原生保存对话框，选定路径后调用 `pgs_save_job_sup`；取消对话框时静默返回 `cancelled`；
 * - Web：下载后通过浏览器触发 Blob 保存。
 */
export async function exportPgsSup(id: string, fileName: string): Promise<PgsSupExportResult> {
  if (isTauriRuntime()) {
    try {
      const destPath = await save({
        defaultPath: fileName,
        filters: [{ name: 'PGS Subtitle', extensions: ['sup'] }],
      });
      if (!destPath) return 'cancelled';
      await invokeTauriPgs<number>('pgs_save_job_sup', { id, destPath });
    } catch (error) {
      throw mapTauriPgsError(error, '保存失败');
    }
    return 'saved';
  }
  const blob = await downloadPgsSup(id);
  triggerBlobDownload(fileName, blob);
  return 'saved';
}
