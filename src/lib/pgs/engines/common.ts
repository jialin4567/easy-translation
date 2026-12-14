import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';

/**
 * CLI 引擎调用的公共层：严格 argv 数组（`shell: false`）、超时/取消的进程终止、
 * 输出体积上限与 PGS 魔数校验。日志层面只允许出现错误码，绝不输出字幕正文。
 */

export type PgsEngineErrorCode =
  | 'ENGINE_NOT_FOUND'
  | 'ENGINE_SPAWN_FAILED'
  | 'ENGINE_FAILED'
  | 'ENGINE_TIMEOUT'
  | 'ENGINE_CANCELLED'
  | 'ENGINE_OUTPUT_MISSING'
  | 'ENGINE_OUTPUT_INVALID';

export class PgsEngineError extends Error {
  readonly code: PgsEngineErrorCode;
  /** 已脱敏的简短细节（只取 stderr 尾部若干行，不含 stdout / 字幕正文）。 */
  readonly detail?: string;

  constructor(code: PgsEngineErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'PgsEngineError';
    this.code = code;
    this.detail = detail;
  }
}

const MAX_CAPTURE_BYTES = 64 * 1024;
const MAX_DETAIL_BYTES = 800;
const MAX_DETAIL_LINES = 12;
const SIGKILL_DELAY_MS = 3_000;

export interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface RunProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * 引擎失败详情：统一换行 → 去 ANSI/OSC → 脱敏任务临时目录 → 只保留末尾若干行。
 *
 * 只保留尾部：引擎（尤其 mkvtool）会先输出大量进度日志，真正的报错通常在最后；
 * 若保留头部会恰好丢掉报错。服务端临时目录不得出现在响应里。
 */
function sanitizeDetail(text: string): string | undefined {
  const stripped = text
    .replace(/\r\n?/g, '\n')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  if (!stripped.trim()) return undefined;

  const redacted = stripped.replace(
    /(?:[A-Za-z]:)?[\\/][^\s"'<>]*subtitle-pipeline-pgs-\d+(?:[\\/][^\s"'<>]*)*/g,
    (match) => {
      const parts = match.split(/[\\/]+/).filter(Boolean);
      const last = parts[parts.length - 1] ?? '';
      return last && !/^subtitle-pipeline-pgs-\d+$/.test(last)
        ? `<workdir>/${last}`
        : '<workdir>';
    },
  );

  const tail = redacted
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .slice(-MAX_DETAIL_LINES)
    .join('\n');
  return tail.slice(-MAX_DETAIL_BYTES) || undefined;
}

/**
 * 合并 stdout / stderr：两者都可能承载真实报错（mkvtool 常写 stdout），
 * 不能因为 stderr 只有一行无害警告就整段丢弃 stdout。stdout 放最后，
 * 让「取最后一条有效日志」优先命中真实错误。
 */
function combineFailureDetail(stdout: string, stderr: string): string | undefined {
  const parts = [sanitizeDetail(stderr), sanitizeDetail(stdout)].filter(
    (item): item is string => Boolean(item),
  );
  if (parts.length === 0) return undefined;
  return parts.join('\n').slice(-MAX_DETAIL_BYTES);
}

/** 追加输出并只保留末尾 `MAX_CAPTURE_BYTES`，避免只留下头部日志。 */
function appendTail(current: string, chunk: Buffer | string): string {
  const next = current + chunk.toString();
  return next.length > MAX_CAPTURE_BYTES ? next.slice(-MAX_CAPTURE_BYTES) : next;
}

export async function runProcess(
  bin: string,
  args: readonly string[],
  options: RunProcessOptions,
): Promise<RunProcessResult> {
  const { cwd, env, timeoutMs, signal } = options;

  if (signal?.aborted) {
    throw new PgsEngineError('ENGINE_CANCELLED', '渲染任务已取消');
  }

  return await new Promise<RunProcessResult>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, [...args], {
        cwd,
        env: env ?? process.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      reject(new PgsEngineError('ENGINE_SPAWN_FAILED', '无法启动渲染引擎'));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    /** abort / timeout 之后待落地的错误：必须等 `close` 才 reject。 */
    let pendingFailure: PgsEngineError | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      timeoutTimer = null;
      killTimer = null;
      hardTimer = null;
      signal?.removeEventListener('abort', onAbort);
    };

    /**
     * 只发信号、不提前 settle：等子进程真正 `close` 后再 reject，
     * 避免旧进程继续写任务目录、或并发槽位被子进程还在跑时释放。
     */
    const terminate = (code: PgsEngineErrorCode, message: string) => {
      if (settled || pendingFailure) return;
      pendingFailure = new PgsEngineError(code, message, combineFailureDetail(stdout, stderr));
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // 进程可能已经退出。
      }
      // 宽限 3 秒后强杀，保证取消/超时一定落地。
      killTimer = setTimeout(() => {
        killTimer = null;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        // 极端情况下 close 事件也可能等不到（stdio 被孙进程占用），兜底 settle。
        hardTimer = setTimeout(() => {
          hardTimer = null;
          if (settled) return;
          settled = true;
          cleanup();
          reject(pendingFailure);
        }, SIGKILL_DELAY_MS);
        hardTimer.unref?.();
      }, SIGKILL_DELAY_MS);
      killTimer.unref?.();
    };

    function onAbort() {
      terminate('ENGINE_CANCELLED', '渲染任务已取消');
    }

    signal?.addEventListener('abort', onAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      terminate('ENGINE_TIMEOUT', '渲染超时');
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = appendTail(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = appendTail(stderr, chunk);
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (pendingFailure) {
        reject(pendingFailure);
        return;
      }
      const missing = error.code === 'ENOENT';
      reject(
        new PgsEngineError(
          missing ? 'ENGINE_NOT_FOUND' : 'ENGINE_SPAWN_FAILED',
          missing ? '未找到渲染引擎可执行文件' : '启动渲染引擎失败',
        ),
      );
    });

    child.once('close', (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (pendingFailure) {
        reject(pendingFailure);
        return;
      }
      if (code === 0) {
        resolve({ code, signal: sig, stdout, stderr });
        return;
      }
      reject(
        new PgsEngineError(
          'ENGINE_FAILED',
          '渲染引擎执行失败',
          combineFailureDetail(stdout, stderr),
        ),
      );
    });
  });
}

/** 校验产物确实是 PGS（`0x50 0x47` = "PG"）。 */
export async function assertPgsMagic(filePath: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const header = Buffer.alloc(2);
    const { bytesRead } = await handle.read(header, 0, 2, 0);
    if (bytesRead < 2 || header[0] !== 0x50 || header[1] !== 0x47) {
      throw new PgsEngineError('ENGINE_OUTPUT_INVALID', '渲染产物不是合法的 PGS 字幕');
    }
  } catch (error) {
    if (error instanceof PgsEngineError) throw error;
    throw new PgsEngineError('ENGINE_OUTPUT_MISSING', '渲染引擎未生成输出文件');
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** 跨文件系统 rename 会失败，此时退化为 copy + unlink。 */
export async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
    return;
  } catch {
    // EXDEV 等跨设备场景走复制。
  }
  await fs.copyFile(from, to);
  await fs.unlink(from).catch(() => undefined);
}
