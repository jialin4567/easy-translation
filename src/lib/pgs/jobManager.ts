import { promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createId } from '@/lib/id';
import { getPgsLimits } from './config';
import { getEngineBin, renderWithEngine } from './engines/registry';
import type { EngineRenderResult } from './engines/types';
import { PgsEngineError } from './engines/common';
import { buildEngineFontDir, getPgsFontCatalog } from './fonts';
import { normalizeStyleColors, renameAssFonts } from './normalize';
import type {
  PgsEngineId,
  PgsFps,
  PgsJobInput,
  PgsJobSnapshot,
  PgsJobStatus,
  PgsResolution,
} from './types';

/**
 * 进程内 PGS 渲染队列。
 *
 * - 单例挂在 `globalThis` 上，避免 Next dev 热更新产生多套队列；
 * - FIFO，默认并发 1、排队上限 5，超出直接 503；
 * - 每个任务独立临时目录（UUID），终态后先按 `jobTtlMs` 清理产物，
 *   再按 `metadataTtlMs`（默认 24 小时）淘汰任务元数据；
 * - 取消/超时统一 SIGTERM → 3s → SIGKILL，进程退出时兜底删除临时根目录。
 */

export class PgsQueueFullError extends Error {
  readonly code = 'QUEUE_FULL';

  constructor() {
    super('渲染队列已满，请稍后重试');
    this.name = 'PgsQueueFullError';
  }
}

/** 日志里的路径/长文本脱敏：不泄露 /tmp 绝对路径，也避免刷屏。 */
function logBrief(text: string | null | undefined, maxLength = 240): string {
  if (!text) return '-';
  const flattened = text.replace(/\s+/g, ' ').trim();
  const redacted = flattened
    .replace(/[^\s"']*subtitle-pipeline-pgs-[^\s"']*/g, '<workdir>')
    .replace(/\/tmp\/[^\s"']*/g, '<workdir>');
  if (!redacted) return '-';
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
}

/** URL 参数进入日志前去掉换行等可伪造日志格式的字符。 */
function logSafeId(id: string): string {
  return id.replace(/[^\w.-]/g, '_').slice(0, 64);
}

/**
 * `setTimeout` 的延时上限是 32 位有符号整数。超过后会触发
 * `TimeoutOverflowWarning` 并退化为 1ms，形成高频空转，因此必须显式封顶。
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface PgsRenderContext {
  engine: PgsEngineId;
  assPath: string;
  workDir: string;
  fontDir: string;
  resolution: PgsResolution;
  fps: PgsFps;
  timeoutMs: number;
  signal: AbortSignal;
}

export type PgsRenderer = (context: PgsRenderContext) => Promise<EngineRenderResult>;

/** 超时 abort 之后，留给引擎 SIGTERM→SIGKILL→close 的兜底宽限。 */
const RENDER_STOP_GRACE_MS = 5_000;

export type PgsCancelResult =
  | { kind: 'ok'; job: PgsJobSnapshot }
  | { kind: 'terminal'; job: PgsJobSnapshot }
  | { kind: 'notFound' };

export type PgsDownloadResult =
  | { kind: 'ok'; filePath: string; fileName: string; sizeBytes: number }
  | { kind: 'notReady'; job: PgsJobSnapshot }
  | { kind: 'expired'; job: PgsJobSnapshot }
  | { kind: 'notFound' };

class JobTimeoutError extends Error {}

interface JobRuntime {
  id: string;
  status: PgsJobStatus;
  fileName: string;
  outputFileName: string;
  engine: PgsEngineId;
  resolution: PgsResolution;
  fps: PgsFps;
  fallbackFont: string | null;
  assContent: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** 产物（.sup + 临时目录）保留到期时间；终态后才有值。 */
  expiresAt: number | null;
  /** 任务元数据淘汰时间；终态后才有值。 */
  metadataExpiresAt: number | null;
  /** 临时目录是否已释放（失败/取消后立即释放，成功任务按 TTL 释放）。 */
  artifactReleased: boolean;
  /** 成功任务的产物是否已因 TTL 被清理。 */
  artifactExpired: boolean;
  outputSizeBytes: number | null;
  error: string | null;
  errorCode: string | null;
  errorDetail: string | null;
  tempDir: string;
  outputPath: string | null;
  controller: AbortController | null;
  timeoutTimer: NodeJS.Timeout | null;
  /** 产物清理 + 元数据淘汰共用的定时器。 */
  ttlTimer: NodeJS.Timeout | null;
}

const defaultRenderer: PgsRenderer = async (context) => {
  const bin = getEngineBin(context.engine);
  return renderWithEngine(context.engine, {
    assPath: context.assPath,
    workDir: context.workDir,
    fontDir: context.fontDir,
    resolution: context.resolution,
    fps: context.fps,
    timeoutMs: context.timeoutMs,
    signal: context.signal,
    bin,
  });
};

function describeFailure(error: unknown): {
  errorCode: string;
  message: string;
  errorDetail?: string;
} {
  if (error instanceof JobTimeoutError) {
    return { errorCode: 'JOB_TIMEOUT', message: '渲染超时，请降低分辨率或缩短字幕时长' };
  }
  if (error instanceof PgsEngineError) {
    switch (error.code) {
      case 'ENGINE_NOT_FOUND':
        return { errorCode: 'ENGINE_UNAVAILABLE', message: '渲染引擎不可用' };
      case 'ENGINE_TIMEOUT':
        return { errorCode: 'JOB_TIMEOUT', message: '渲染超时，请降低分辨率或缩短字幕时长' };
      case 'ENGINE_CANCELLED':
        return { errorCode: 'JOB_CANCELLED', message: '渲染任务已取消' };
      case 'ENGINE_OUTPUT_INVALID':
        return { errorCode: 'ENGINE_OUTPUT_INVALID', message: '渲染产物校验失败' };
      case 'ENGINE_OUTPUT_MISSING':
        return { errorCode: 'ENGINE_OUTPUT_MISSING', message: '渲染引擎未生成输出文件' };
      default: {
        const reason = summarizeEngineDetail(error.detail);
        return {
          errorCode: 'RENDER_FAILED',
          message: reason ? `渲染失败：${reason}` : '渲染失败',
          errorDetail: error.detail?.slice(-800),
        };
      }
    }
  }
  return { errorCode: 'RENDER_FAILED', message: '渲染失败' };
}

/**
 * 从引擎输出里提取一句可读原因：ASS 解析失败 / 缺失字体 / 其他最后一条有效日志。
 * 引擎日志（尤其是 mkvtool）可能写到 stdout，向上只透出脱敏后的短句。
 */
function summarizeEngineDetail(detail: string | undefined): string | null {
  if (!detail) return null;
  if (/Failed to parse the ass file/i.test(detail)) return 'ASS 样式解析失败';

  const fonts = [...detail.matchAll(/Missing the font:\s*"([^"\r\n]+)"/gi)]
    .map((match) => match[1].trim())
    .filter(Boolean);
  if (fonts.length > 0) {
    const unique = [...new Set(fonts)].slice(0, 3);
    return `缺失字体 ${unique.join('、')}`;
  }

  const meaningful = detail
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/Missing dependency|Not found item in the ass file/i.test(line));
  // 优先取明确的错误行，避免被末尾的进度/统计行覆盖真实原因。
  const errorLine = [...meaningful]
    .reverse()
    .find((line) => /\b(error|failed|failure|cannot|unable|invalid|not found|missing)\b/i.test(line));
  const last = errorLine ?? meaningful[meaningful.length - 1];
  return last ? last.slice(0, 160) : null;
}

function isJobCancelled(job: JobRuntime): boolean {
  return job.status === 'cancelled';
}

export class PgsJobManager {
  private readonly jobs = new Map<string, JobRuntime>();
  private readonly queue: string[] = [];
  private running = 0;
  private readonly rootDir: string;
  private readonly metadataTtlOverride: number | null;
  private readonly maxTerminalJobsOverride: number | null;
  private exitHookInstalled = false;

  constructor(options?: {
    rootDir?: string;
    /** 仅供测试/嵌入方覆盖终态元数据保留时长。 */
    metadataTtlMs?: number;
    /** 仅供测试/嵌入方覆盖终态元数据条数上限。 */
    maxTerminalJobs?: number;
  }) {
    this.rootDir =
      options?.rootDir ?? path.join(os.tmpdir(), `subtitle-pipeline-pgs-${process.pid}`);
    this.metadataTtlOverride = options?.metadataTtlMs ?? null;
    this.maxTerminalJobsOverride = options?.maxTerminalJobs ?? null;
  }

  /** 队列满时抛 `PgsQueueFullError`（路由层映射为 503）。 */
  async createJob(input: PgsJobInput, options?: { renderer?: PgsRenderer }): Promise<PgsJobSnapshot> {
    this.prune();
    const limits = getPgsLimits();
    if (this.queue.length >= limits.maxQueueSize) {
      throw new PgsQueueFullError();
    }

    const id = createId();
    const job: JobRuntime = {
      id,
      status: 'queued',
      fileName: `${input.baseName}.ass`,
      outputFileName: `${input.baseName}.sup`,
      engine: input.engine,
      resolution: input.resolution,
      fps: input.fps,
      fallbackFont: input.fallbackFont,
      assContent: input.assContent,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      expiresAt: null,
      metadataExpiresAt: null,
      artifactReleased: false,
      artifactExpired: false,
      outputSizeBytes: null,
      error: null,
      errorCode: null,
      errorDetail: null,
      tempDir: path.join(this.rootDir, id),
      outputPath: null,
      controller: null,
      timeoutTimer: null,
      ttlTimer: null,
    };

    this.jobs.set(id, job);
    this.queue.push(id);
    this.installExitHook();
    this.pump(options?.renderer ?? defaultRenderer);
    console.info(
      `[pgs] job created id=${logSafeId(id)} engine=${input.engine} resolution=${input.resolution} fps=${input.fps} assBytes=${Buffer.byteLength(input.assContent, 'utf8')}`,
    );
    return this.toSnapshot(job);
  }

  getJob(id: string): PgsJobSnapshot | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.metadataExpiresAt !== null && Date.now() >= job.metadataExpiresAt) {
      this.removeRecord(id);
      return null;
    }
    // 定时器被事件循环拖延时，读接口也顺手完成产物清理（记录保留）。
    if (job.expiresAt !== null && !job.artifactReleased && Date.now() >= job.expiresAt) {
      this.markArtifactExpired(job);
      this.scheduleCleanup(job);
    }
    return this.toSnapshot(job);
  }

  async cancelJob(id: string): Promise<PgsCancelResult> {
    const job = this.jobs.get(id);
    if (!job) return { kind: 'notFound' };
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      return { kind: 'terminal', job: this.toSnapshot(job) };
    }

    const now = Date.now();
    job.status = 'cancelled';
    this.markTerminal(job, now);

    const notStarted = job.startedAt === null;
    if (notStarted) {
      // 仍在排队：直接从队列移除，不会再被 pump 取到。
      const index = this.queue.indexOf(job.id);
      if (index >= 0) this.queue.splice(index, 1);
    }

    if (job.timeoutTimer) {
      clearTimeout(job.timeoutTimer);
      job.timeoutTimer = null;
    }
    job.controller?.abort();
    this.scheduleCleanup(job);
    // 已开始渲染的任务不在这里删目录：必须等子进程真正退出，
    // 由 run() 的 finally 统一清理并释放并发槽位。
    if (notStarted) {
      job.artifactReleased = true;
      void this.removeTempDir(job);
    }
    console.info(
      `[pgs] job cancelled id=${logSafeId(job.id)} started=${notStarted ? 'no' : 'yes'} elapsedMs=${job.startedAt === null ? 0 : now - job.startedAt}`,
    );
    return { kind: 'ok', job: this.toSnapshot(job) };
  }

  async getDownload(id: string): Promise<PgsDownloadResult> {
    const job = this.jobs.get(id);
    if (!job) return { kind: 'notFound' };
    if (job.metadataExpiresAt !== null && Date.now() >= job.metadataExpiresAt) {
      this.removeRecord(id);
      return { kind: 'notFound' };
    }
    if (job.expiresAt !== null && !job.artifactReleased && Date.now() >= job.expiresAt) {
      this.markArtifactExpired(job);
      this.scheduleCleanup(job);
    }
    if (job.status === 'done' && job.artifactExpired) {
      return { kind: 'expired', job: this.toSnapshot(job) };
    }
    if (job.status !== 'done' || !job.outputPath || job.artifactReleased) {
      return { kind: 'notReady', job: this.toSnapshot(job) };
    }
    try {
      const stat = await fs.stat(job.outputPath);
      if (!stat.isFile() || stat.size <= 0) {
        return { kind: 'notReady', job: this.toSnapshot(job) };
      }
      return {
        kind: 'ok',
        filePath: job.outputPath,
        fileName: job.outputFileName,
        sizeBytes: stat.size,
      };
    } catch {
      // 文件被外部清掉：按“产物过期”处理，但保留任务元数据。
      this.markArtifactExpired(job);
      this.scheduleCleanup(job);
      return { kind: 'expired', job: this.toSnapshot(job) };
    }
  }

  /** 仅供测试：清空队列、计时器与临时目录。 */
  resetForTests(): void {
    for (const job of this.jobs.values()) {
      if (job.timeoutTimer) clearTimeout(job.timeoutTimer);
      if (job.ttlTimer) clearTimeout(job.ttlTimer);
      job.controller?.abort();
    }
    this.jobs.clear();
    this.queue.length = 0;
    this.running = 0;
    try {
      rmSync(this.rootDir, { recursive: true, force: true });
    } catch {
      // 临时目录可能已被清理。
    }
  }

  private pump(renderer: PgsRenderer): void {
    const { maxConcurrency } = getPgsLimits();
    while (this.running < maxConcurrency && this.queue.length > 0) {
      const id = this.queue.shift();
      if (!id) break;
      const job = this.jobs.get(id);
      if (!job || job.status !== 'queued') continue;
      this.running += 1;
      void this.run(job, renderer);
    }
  }

  private async run(job: JobRuntime, renderer: PgsRenderer): Promise<void> {
    const limits = getPgsLimits();
    job.status = 'rendering';
    job.startedAt = Date.now();
    job.controller = new AbortController();

    const timeoutMs = limits.jobTimeoutMs;
    const controller = job.controller;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let timedOut = false;

    try {
      if (isJobCancelled(job)) return;
      await fs.mkdir(job.tempDir, { recursive: true });
      if (isJobCancelled(job)) return;

      const assPath = path.join(job.tempDir, 'input.ass');
      const catalog = await getPgsFontCatalog();
      if (isJobCancelled(job)) return;

      // 单字重字体（如 Noto Sans SC Medium）前端家族名与引擎匹配名不同，
      // 渲染前统一改写成引擎可命中的名字；同时清理 Style 颜色列多余的尾 `&`
      //（历史 SSA 写法会让 astisub 直接解析失败）。产物 PGS 不内嵌字体名。
      const renamed =
        catalog.engineRenames.length > 0
          ? renameAssFonts(job.assContent, catalog.engineRenames)
          : job.assContent;
      const assContent = normalizeStyleColors(renamed);
      await fs.writeFile(assPath, assContent, 'utf8');
      // 已落盘：立刻释放内存中的 ASS 正文，避免终态记录长期滞留大字符串。
      job.assContent = '';
      if (isJobCancelled(job)) return;

      const fontDir = path.join(job.tempDir, 'fonts');
      await buildEngineFontDir(catalog, fontDir);
      if (isJobCancelled(job)) return;

      const context: PgsRenderContext = {
        engine: job.engine,
        assPath,
        workDir: job.tempDir,
        fontDir,
        resolution: job.resolution,
        fps: job.fps,
        timeoutMs,
        signal: controller.signal,
      };

      const renderPromise = renderer(context);
      // 看门狗先结算时 renderPromise 仍可能稍后拒绝，先挂一个空 catch 避免未处理拒绝。
      renderPromise.catch(() => undefined);

      // 超时只负责 abort：引擎收到 SIGTERM 后在子进程真正 close 时才 reject。
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      timeoutTimer.unref?.();
      job.timeoutTimer = timeoutTimer;

      // 引擎完全不响应 abort 时的兜底（正常情况下走不到这里）。
      let watchdog: NodeJS.Timeout | null = null;
      const watchdogPromise = new Promise<never>((_, reject) => {
        watchdog = setTimeout(
          () => reject(new JobTimeoutError()),
          timeoutMs + RENDER_STOP_GRACE_MS,
        );
        watchdog.unref?.();
      });

      let result: EngineRenderResult;
      try {
        result = await Promise.race([renderPromise, watchdogPromise]);
      } finally {
        if (watchdog) clearTimeout(watchdog);
      }

      // 取消后即使渲染器最终失败/成功，也不再改写任务状态。
      if (isJobCancelled(job)) return;

      job.status = 'done';
      job.outputPath = result.outputPath;
      job.outputSizeBytes = result.sizeBytes;
      this.markTerminal(job, Date.now());
      this.scheduleCleanup(job);
      console.info(
        `[pgs] job done id=${logSafeId(job.id)} elapsedMs=${job.startedAt === null ? 0 : job.finishedAt! - job.startedAt} outputBytes=${result.sizeBytes}`,
      );
    } catch (error) {
      if (isJobCancelled(job)) return;
      const failure = timedOut
        ? { errorCode: 'JOB_TIMEOUT', message: '渲染超时，请降低分辨率或缩短字幕时长' }
        : describeFailure(error);
      job.status = 'failed';
      job.error = failure.message;
      job.errorCode = failure.errorCode;
      job.errorDetail = failure.errorDetail ?? null;
      this.markTerminal(job, Date.now());
      this.scheduleCleanup(job);
      console.error(
        `[pgs] job failed id=${logSafeId(job.id)} errorCode=${failure.errorCode} elapsedMs=${job.startedAt === null ? 0 : job.finishedAt! - job.startedAt} error=${logBrief(failure.message)} detail=${logBrief(failure.errorDetail)}`,
      );
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      job.timeoutTimer = null;
      job.controller = null;
      // 子进程彻底退出后才删目录、才释放并发槽位。
      if (job.status !== 'done') {
        job.artifactReleased = true;
        await this.removeTempDir(job);
      }
      this.running = Math.max(0, this.running - 1);
      this.pump(renderer);
    }
  }

  /** 终态时间戳：产物保留 `jobTtlMs`，元数据保留 `metadataTtlMs`。 */
  private markTerminal(job: JobRuntime, now: number): void {
    const limits = getPgsLimits();
    job.finishedAt = now;
    job.expiresAt = now + limits.jobTtlMs;
    job.metadataExpiresAt = now + (this.metadataTtlOverride ?? limits.metadataTtlMs);
    // 终态记录会保留较长时间：ASS 正文此时已无用途（成功任务已落盘、失败任务不再重试），
    // 必须释放，否则 50 条记录可能长期占用数百 MB 堆内存。
    job.assContent = '';
    this.enforceTerminalLimit(limits.maxTerminalJobs);
  }

  /** 产物到期：只删临时目录/`.sup`，任务记录继续保留到元数据 TTL。 */
  private markArtifactExpired(job: JobRuntime): void {
    if (job.artifactReleased) return;
    job.artifactReleased = true;
    if (job.status === 'done') {
      job.artifactExpired = true;
      job.outputPath = null;
      console.info(
        `[pgs] job artifact_expired id=${logSafeId(job.id)} outputBytes=${job.outputSizeBytes ?? 0}`,
      );
    }
    void this.removeTempDir(job);
  }

  /** 下一次清理：先到期的是产物清理，再到期的是元数据淘汰。 */
  private scheduleCleanup(job: JobRuntime): void {
    if (job.ttlTimer) clearTimeout(job.ttlTimer);
    const deadlines: number[] = [];
    // 只有成功且产物尚未释放的任务才需要为 `.sup` 到期单独调度；
    // failed/cancelled 的临时目录已在 run()/cancelJob 中立即释放，
    // 若仍把已过期的 expiresAt 放进 deadlines，会变成 0ms 定时器高频空转。
    if (job.status === 'done' && !job.artifactReleased && job.expiresAt !== null) {
      deadlines.push(job.expiresAt);
    }
    if (job.metadataExpiresAt !== null) deadlines.push(job.metadataExpiresAt);
    if (deadlines.length === 0) return;
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, Math.min(...deadlines) - Date.now()));
    const timer = setTimeout(() => {
      void this.runCleanup(job.id);
    }, delay);
    timer.unref?.();
    job.ttlTimer = timer;
  }

  private async runCleanup(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    const now = Date.now();
    if (job.expiresAt !== null && !job.artifactReleased && now >= job.expiresAt) {
      this.markArtifactExpired(job);
    }
    if (job.metadataExpiresAt !== null && now >= job.metadataExpiresAt) {
      this.removeRecord(id);
      return;
    }
    this.scheduleCleanup(job);
  }

  /** 终态记录超过上限时，按完成时间淘汰最旧的，避免内存无限增长。 */
  private enforceTerminalLimit(limit: number): void {
    const cap = this.maxTerminalJobsOverride ?? limit;
    const terminal = [...this.jobs.values()].filter((job) => job.metadataExpiresAt !== null);
    if (terminal.length <= cap) return;
    terminal.sort((a, b) => (a.finishedAt ?? a.createdAt) - (b.finishedAt ?? b.createdAt));
    for (const job of terminal.slice(0, terminal.length - cap)) {
      console.info(`[pgs] job metadata_evicted id=${logSafeId(job.id)} reason=limit`);
      this.removeRecord(job.id);
    }
  }

  private removeRecord(id: string): void {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.timeoutTimer) clearTimeout(job.timeoutTimer);
    if (job.ttlTimer) clearTimeout(job.ttlTimer);
    job.timeoutTimer = null;
    job.ttlTimer = null;
    this.jobs.delete(id);
    const index = this.queue.indexOf(id);
    if (index >= 0) this.queue.splice(index, 1);
    void this.removeTempDir(job);
  }

  private async removeTempDir(job: JobRuntime): Promise<void> {
    try {
      await fs.rm(job.tempDir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响任务状态。
    }
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (job.metadataExpiresAt !== null && now >= job.metadataExpiresAt) {
        this.removeRecord(id);
      }
    }
  }

  private toSnapshot(job: JobRuntime): PgsJobSnapshot {
    const elapsedMs =
      job.startedAt === null ? 0 : Math.max(0, (job.finishedAt ?? Date.now()) - job.startedAt);
    const status = job.status;
    return {
      id: job.id,
      status,
      fileName: job.fileName,
      outputFileName: job.outputFileName,
      engine: job.engine,
      resolution: job.resolution,
      fps: job.fps,
      fallbackFont: job.fallbackFont,
      queuePosition: status === 'queued' ? this.queue.indexOf(job.id) + 1 : 0,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      elapsedMs,
      expiresAt: job.expiresAt,
      outputSizeBytes: job.outputSizeBytes,
      error: job.error,
      errorCode: job.errorCode,
      errorDetail: job.errorDetail,
      artifactExpired: job.artifactExpired,
    };
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once('exit', () => {
      try {
        rmSync(this.rootDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });
  }
}

interface PgsGlobalStore {
  __pgsJobManager__?: PgsJobManager;
}

export function getPgsJobManager(): PgsJobManager {
  const store = globalThis as unknown as PgsGlobalStore;
  if (!store.__pgsJobManager__) {
    store.__pgsJobManager__ = new PgsJobManager();
  }
  return store.__pgsJobManager__;
}
