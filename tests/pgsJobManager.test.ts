import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PgsJobManager,
  PgsQueueFullError,
  type PgsRenderContext,
  type PgsRenderer,
} from '@/lib/pgs/jobManager';
import { PgsEngineError, runProcess } from '@/lib/pgs/engines/common';
import { getPgsLimits } from '@/lib/pgs/config';
import { sanitizeBaseName } from '@/lib/pgs/normalize';
import type { PgsJobInput } from '@/lib/pgs/types';

const ASS = `[Script Info]
Title: unit
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,hi
`;

function jobInput(overrides: Partial<PgsJobInput> = {}): PgsJobInput {
  return {
    assContent: ASS,
    baseName: sanitizeBaseName('EP01.ass'),
    engine: 'mkvtool',
    resolution: '1920x1080',
    fps: '23.976',
    fallbackFont: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 不使用被 mock 的 setTimeout，仅靠 setImmediate 推进事件循环。 */
async function flushTicks(count = 12): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** 等临时目录真正消失（fs.rm 是异步完成的）。 */
async function untilMissing(target: string, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await fs.access(target);
    } catch {
      return;
    }
    if (Date.now() - started > timeoutMs) throw new Error('临时目录未清理');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function writingRenderer(hooks: {
  onStart?: (context: PgsRenderContext, index: number) => void;
  gate?: (index: number) => Promise<void>;
} = {}): PgsRenderer {
  let index = 0;
  return async (context) => {
    const current = index;
    index += 1;
    hooks.onStart?.(context, current);
    if (hooks.gate) await hooks.gate(current);
    const outputPath = path.join(context.workDir, 'output.sup');
    await fs.writeFile(outputPath, Buffer.from([0x50, 0x47]));
    return { outputPath, sizeBytes: 2 };
  };
}

let manager: PgsJobManager;
let rootDir: string;

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pgs-jobs-root-'));
  manager = new PgsJobManager({ rootDir });
  const emptyA = path.join(rootDir, 'builtin');
  const emptyB = path.join(rootDir, 'custom');
  await fs.mkdir(emptyA, { recursive: true });
  await fs.mkdir(emptyB, { recursive: true });
  vi.stubEnv('BUILTIN_FONTS_DIR', emptyA);
  vi.stubEnv('CUSTOM_FONTS_DIR', emptyB);
  vi.stubEnv('PGS_FONT_DIR', '');
  vi.stubEnv('PGS_MAX_QUEUE', '5');
  vi.stubEnv('PGS_MAX_CONCURRENCY', '1');
  vi.stubEnv('PGS_JOB_TIMEOUT_MS', '300000');
  vi.stubEnv('PGS_JOB_TTL_MS', '600000');
});

afterEach(async () => {
  vi.useRealTimers();
  manager.resetForTests();
  vi.unstubAllEnvs();
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('队列与并发', () => {
  it('并发 1 时严格 FIFO，排队任务给出 queuePosition', async () => {
    const gates = [deferred<void>(), deferred<void>()];
    const started: number[] = [];
    const renderer = writingRenderer({
      onStart: (_context, index) => started.push(index),
      gate: (index) => gates[index].promise,
    });

    const first = await manager.createJob(jobInput(), { renderer });
    const second = await manager.createJob(jobInput(), { renderer });

    expect(manager.getJob(first.id)?.status).toBe('rendering');
    const queued = manager.getJob(second.id);
    expect(queued?.status).toBe('queued');
    expect(queued?.queuePosition).toBe(1);

    gates[0].resolve();
    await until(() => started.length === 2);
    expect(started).toEqual([0, 1]);
    await until(() => manager.getJob(first.id)?.status === 'done');

    gates[1].resolve();
    await until(() => manager.getJob(second.id)?.status === 'done');
  });

  it('排队超过上限时抛 PgsQueueFullError', async () => {
    vi.stubEnv('PGS_MAX_QUEUE', '1');
    const gate = deferred<void>();
    const renderer = writingRenderer({ gate: () => gate.promise });

    const running = await manager.createJob(jobInput(), { renderer });
    // 第二个任务占满唯一排队位，第三个才会触发 503。
    await manager.createJob(jobInput(), { renderer });

    await expect(manager.createJob(jobInput(), { renderer })).rejects.toBeInstanceOf(
      PgsQueueFullError,
    );
    gate.resolve();
    await until(() => manager.getJob(running.id)?.status === 'done');
  });
});

describe('取消', () => {
  it('排队中的任务直接取消并退出队列', async () => {
    const gate = deferred<void>();
    const renderer = writingRenderer({ gate: () => gate.promise });

    const running = await manager.createJob(jobInput(), { renderer });
    const queued = await manager.createJob(jobInput(), { renderer });

    const result = await manager.cancelJob(queued.id);
    expect(result.kind).toBe('ok');
    expect(manager.getJob(queued.id)?.status).toBe('cancelled');
    expect(manager.getJob(queued.id)?.finishedAt).not.toBeNull();

    // 取消后渲染槽位仍被第一个任务占用。
    expect(manager.getJob(running.id)?.status).toBe('rendering');
    gate.resolve();
    await until(() => manager.getJob(running.id)?.status === 'done');
  });

  it('渲染中的任务取消会触发 abort 并立即进入 cancelled', async () => {
    const gate = deferred<void>();
    const state: { context: PgsRenderContext | null } = { context: null };
    const renderer = writingRenderer({
      onStart: (context) => {
        state.context = context;
      },
      gate: () => gate.promise,
    });

    const job = await manager.createJob(jobInput(), { renderer });
    await until(() => state.context !== null);

    const result = await manager.cancelJob(job.id);
    expect(result.kind).toBe('ok');
    expect(state.context?.signal.aborted).toBe(true);
    const snapshot = manager.getJob(job.id);
    expect(snapshot?.status).toBe('cancelled');
    expect(snapshot?.expiresAt).not.toBeNull();
    gate.resolve();
  });

  it('运行中取消不提前删目录/释放槽位，等渲染器真正退出后才清理并放行下一个', async () => {
    const started: string[] = [];
    const gate = deferred<void>();
    const renderer: PgsRenderer = async (context) => {
      started.push(context.workDir);
      if (started.length === 1) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        // 模拟子进程收到 SIGTERM 后仍在收尾：此时不能让出并发槽位。
        await gate.promise;
        throw new Error('process exited');
      }
      const outputPath = path.join(context.workDir, 'output.sup');
      await fs.writeFile(outputPath, Buffer.from([0x50, 0x47]));
      return { outputPath, sizeBytes: 2 };
    };

    const first = await manager.createJob(jobInput(), { renderer });
    const second = await manager.createJob(jobInput(), { renderer });
    await until(() => started.length === 1);

    const firstDir = path.join(rootDir, first.id);
    await expect(fs.access(firstDir)).resolves.toBeUndefined();

    expect((await manager.cancelJob(first.id)).kind).toBe('ok');
    await flushTicks(4);

    // 渲染器尚未退出：目录保留，第二个任务仍排队。
    await expect(fs.access(firstDir)).resolves.toBeUndefined();
    expect(manager.getJob(second.id)?.status).toBe('queued');
    expect(started).toHaveLength(1);

    gate.resolve();
    await until(() => started.length === 2);
    await until(() => manager.getJob(second.id)?.status === 'done');
    await untilMissing(firstDir);
  });

  it('终态任务取消返回 terminal', async () => {
    const renderer = writingRenderer();
    const job = await manager.createJob(jobInput(), { renderer });
    await until(() => manager.getJob(job.id)?.status === 'done');

    const result = await manager.cancelJob(job.id);
    expect(result.kind).toBe('terminal');
  });

  it('不存在的任务返回 notFound', async () => {
    await expect(manager.cancelJob('missing')).resolves.toEqual({ kind: 'notFound' });
  });
});

describe('超时与 TTL', () => {
  it('超时终止渲染并标记 JOB_TIMEOUT', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PGS_JOB_TIMEOUT_MS', '1000');

    let started!: () => void;
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    const renderer: PgsRenderer = () => {
      started();
      return new Promise(() => undefined);
    };

    const job = await manager.createJob(jobInput(), { renderer });
    await reached;
    await flushTicks(2);

    // 超时只发 abort；渲染器不响应时由 +5s 看门狗兜底结算。
    await vi.advanceTimersByTimeAsync(6_100);
    await flushTicks(4);

    const snapshot = manager.getJob(job.id);
    expect(snapshot?.status).toBe('failed');
    expect(snapshot?.errorCode).toBe('JOB_TIMEOUT');
    expect(snapshot?.error).toContain('超时');
  });

  it('产物按 TTL 清理后仍保留成功记录并标记 artifactExpired', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PGS_JOB_TTL_MS', '1000');

    const renderer = writingRenderer();
    const job = await manager.createJob(jobInput(), { renderer });
    await until(() => manager.getJob(job.id)?.status === 'done');

    const jobDir = path.join(rootDir, job.id);
    await expect(fs.access(jobDir)).resolves.toBeUndefined();

    await vi.advanceTimersByTimeAsync(1_500);
    await flushTicks(30);
    await untilMissing(jobDir);

    // 产物目录已删除，但任务记录仍在（元数据默认 24 小时）。
    const snapshot = manager.getJob(job.id);
    expect(snapshot?.status).toBe('done');
    expect(snapshot?.artifactExpired).toBe(true);
    expect(snapshot?.outputSizeBytes).toBe(2);

    const download = await manager.getDownload(job.id);
    expect(download.kind).toBe('expired');
  });

  it('失败任务超过产物 TTL 后仍返回完整 error / errorCode / errorDetail', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PGS_JOB_TTL_MS', '1000');

    const renderer: PgsRenderer = async () => {
      throw new PgsEngineError(
        'ENGINE_FAILED',
        '渲染引擎执行失败',
        'Missing the font: "Arial Narrow"',
      );
    };
    const job = await manager.createJob(jobInput(), { renderer });
    await until(() => manager.getJob(job.id)?.status === 'failed');

    await vi.advanceTimersByTimeAsync(1_500);
    await flushTicks(30);

    const snapshot = manager.getJob(job.id);
    expect(snapshot?.status).toBe('failed');
    expect(snapshot?.artifactExpired).toBe(false);
    expect(snapshot?.errorCode).toBe('RENDER_FAILED');
    expect(snapshot?.error).toContain('缺失字体 Arial Narrow');
    expect(snapshot?.errorDetail).toContain('Missing the font');
  });

  it('元数据超过 metadataTtlMs 后才淘汰记录', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PGS_JOB_TTL_MS', '1000');
    manager = new PgsJobManager({ rootDir, metadataTtlMs: 3_000 });

    const job = await manager.createJob(jobInput(), { renderer: writingRenderer() });
    await until(() => manager.getJob(job.id)?.status === 'done');

    await vi.advanceTimersByTimeAsync(2_000);
    await flushTicks(20);
    expect(manager.getJob(job.id)?.artifactExpired).toBe(true);

    await vi.advanceTimersByTimeAsync(1_500);
    await flushTicks(30);
    expect(manager.getJob(job.id)).toBeNull();
  });

  it('终态记录超过上限时按完成时间淘汰最旧的', async () => {
    manager = new PgsJobManager({ rootDir, maxTerminalJobs: 2 });

    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const job = await manager.createJob(jobInput(), {
        renderer: writingRenderer(),
      });
      await until(() => manager.getJob(job.id)?.status === 'done');
      ids.push(job.id);
    }

    expect(manager.getJob(ids[0])).toBeNull();
    expect(manager.getJob(ids[1])?.status).toBe('done');
    expect(manager.getJob(ids[2])?.status).toBe('done');
  });

  it('成功任务产物过期后只保留元数据定时器，不再空转', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PGS_JOB_TTL_MS', '1000');
    manager = new PgsJobManager({ rootDir, metadataTtlMs: 60_000 });

    const job = await manager.createJob(jobInput(), { renderer: writingRenderer() });
    await until(() => manager.getJob(job.id)?.status === 'done');

    await vi.advanceTimersByTimeAsync(1_100);
    await flushTicks(10);
    expect(manager.getJob(job.id)?.artifactExpired).toBe(true);

    // 产物清理后，下一次定时器应直接指向元数据 TTL（约 59s 后），
    // 而不是 0/1ms 的自我重排。
    const before = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - before).toBeGreaterThan(1_000);
  });

  it('失败任务不会因已过期的产物 TTL 产生短定时器空转', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PGS_JOB_TTL_MS', '1000');
    manager = new PgsJobManager({ rootDir, metadataTtlMs: 60_000 });

    const renderer: PgsRenderer = async () => {
      throw new PgsEngineError('ENGINE_FAILED', '渲染引擎执行失败', 'boom');
    };
    const job = await manager.createJob(jobInput(), { renderer });
    await until(() => manager.getJob(job.id)?.status === 'failed');

    await vi.advanceTimersByTimeAsync(1_100);
    await flushTicks(10);
    expect(manager.getJob(job.id)?.status).toBe('failed');

    const before = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - before).toBeGreaterThan(1_000);
  });

  it('超大 metadataTtlMs 的定时器延时不超过 32 位上限', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PGS_JOB_TTL_MS', '1000');
    // 30 天，超过 setTimeout 的 2^31-1 上限。
    manager = new PgsJobManager({ rootDir, metadataTtlMs: 30 * 24 * 3_600_000 });

    const job = await manager.createJob(jobInput(), { renderer: writingRenderer() });
    await until(() => manager.getJob(job.id)?.status === 'done');

    await vi.advanceTimersByTimeAsync(1_000);
    await flushTicks(10);
    expect(manager.getJob(job.id)?.artifactExpired).toBe(true);

    const before = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - before).toBe(2_147_483_647);
  });

  it('终态后释放内存中的 ASS 正文', async () => {
    type RuntimeView = { jobs: Map<string, { assContent: string }> };
    const runtimeOf = (id: string) =>
      (manager as unknown as RuntimeView).jobs.get(id)?.assContent;

    const job = await manager.createJob(jobInput(), { renderer: writingRenderer() });
    await until(() => manager.getJob(job.id)?.status === 'done');
    expect(runtimeOf(job.id)).toBe('');

    const renderer: PgsRenderer = async () => {
      throw new PgsEngineError('ENGINE_FAILED', '渲染引擎执行失败', 'boom');
    };
    const failedJob = await manager.createJob(jobInput(), { renderer });
    await until(() => manager.getJob(failedJob.id)?.status === 'failed');
    expect(runtimeOf(failedJob.id)).toBe('');
  });

  it('默认 TTL 为 60 分钟、默认超时为 10 分钟', async () => {
    vi.stubEnv('PGS_JOB_TTL_MS', '');
    vi.stubEnv('PGS_JOB_TIMEOUT_MS', '');
    vi.stubEnv('PGS_JOB_METADATA_TTL_MS', '');

    const limits = getPgsLimits();
    expect(limits.jobTtlMs).toBe(3_600_000);
    expect(limits.jobTimeoutMs).toBe(600_000);
    expect(limits.metadataTtlMs).toBe(86_400_000);
    expect(limits.maxTerminalJobs).toBe(50);
  });
});

describe('下载入口', () => {
  it('未完成时返回 notReady，完成后返回真实文件', async () => {
    const gate = deferred<void>();
    const renderer = writingRenderer({ gate: () => gate.promise });
    const job = await manager.createJob(jobInput(), { renderer });

    const pending = await manager.getDownload(job.id);
    expect(pending.kind).toBe('notReady');

    gate.resolve();
    await until(() => manager.getJob(job.id)?.status === 'done');

    const ready = await manager.getDownload(job.id);
    expect(ready.kind).toBe('ok');
    if (ready.kind === 'ok') {
      expect(ready.fileName).toBe('EP01.sup');
      expect(ready.sizeBytes).toBe(2);
      await expect(fs.readFile(ready.filePath)).resolves.toEqual(Buffer.from([0x50, 0x47]));
    }
  });

  it('未知任务返回 notFound', async () => {
    await expect(manager.getDownload('nope')).resolves.toEqual({ kind: 'notFound' });
  });
});

async function captureRunFailure(stdoutScript: string): Promise<PgsEngineError> {
  try {
    await runProcess(process.execPath, ['-e', stdoutScript], { timeoutMs: 10_000 });
  } catch (error) {
    expect(error).toBeInstanceOf(PgsEngineError);
    return error as PgsEngineError;
  }
  throw new Error('runProcess 未按预期失败');
}

describe('引擎失败日志采集', () => {
  it('stdout 的真实报错不被 stderr 的无害警告遮蔽', async () => {
    const error = await captureRunFailure(
      'process.stderr.write("warning: fontconfig cache miss\\n");' +
        'process.stdout.write("Missing the font: \\"Arial Narrow\\"\\n");' +
        'process.exit(2);',
    );
    expect(error.code).toBe('ENGINE_FAILED');
    expect(error.detail).toContain('warning: fontconfig cache miss');
    expect(error.detail).toContain('Missing the font: "Arial Narrow"');
  });

  it('超过 64KB 时保留尾部日志而不是头部', async () => {
    const error = await captureRunFailure(
      'process.stdout.write("HEAD_MARKER_99\\n");' +
        'process.stdout.write("x".repeat(70000));' +
        'process.stdout.write("\\nTAIL_MARKER_42\\n");' +
        'process.exit(1);',
    );
    expect(error.detail).toContain('TAIL_MARKER_42');
    expect(error.detail).not.toContain('HEAD_MARKER_99');
    expect((error.detail ?? '').length).toBeLessThanOrEqual(800);
  });

  it('把 \\r 统一为换行并脱敏服务端临时目录', async () => {
    const error = await captureRunFailure(
      'process.stdout.write("/tmp/subtitle-pipeline-pgs-4242/job-1/input.ass: Failed to parse the ass file\\rprogress 99%\\r");' +
        'process.exit(1);',
    );
    expect(error.detail).toContain('<workdir>');
    expect(error.detail).toContain('Failed to parse the ass file');
    expect(error.detail).not.toContain('subtitle-pipeline-pgs-4242');
    expect(error.detail).not.toContain('\r');
  });
});

describe('失败任务详情与渲染前规范化', () => {
  const ASS_WITH_SSA_COLORS = `[Script Info]
Title: unit
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,20,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H80000000&,0,0,0,0,100,100,0,0,1,2,1,2,10,10,10,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,hi
`;

  it('error/errorCode/errorDetail 生成，且落盘前清理 Style 颜色尾 &', async () => {
    let written = '';
    const renderer: PgsRenderer = async (context) => {
      written = await fs.readFile(context.assPath, 'utf8');
      throw new PgsEngineError(
        'ENGINE_FAILED',
        '渲染引擎执行失败',
        'Missing the font: "Arial Narrow"\nMissing dependency: libass.so.9',
      );
    };

    const job = await manager.createJob(
      jobInput({ assContent: ASS_WITH_SSA_COLORS }),
      { renderer },
    );
    await until(() => manager.getJob(job.id)?.status === 'failed');

    const snapshot = manager.getJob(job.id);
    expect(snapshot?.errorCode).toBe('RENDER_FAILED');
    expect(snapshot?.error).toContain('缺失字体 Arial Narrow');
    expect(snapshot?.errorDetail).toContain('Missing the font: "Arial Narrow"');
    expect(written).toContain(
      'Style: Default,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000',
    );
    expect(written).not.toMatch(/Style: [^\n]*&H[0-9A-Fa-f]{8}&/);
  });

  it('无明确关键字时摘要取最后一条有效日志并过滤噪音行', async () => {
    const renderer: PgsRenderer = async () => {
      throw new PgsEngineError(
        'ENGINE_FAILED',
        '渲染引擎执行失败',
        'Not found item in the ass file: [Fonts]\nlast meaningful hint\nMissing dependency: x',
      );
    };
    const job = await manager.createJob(jobInput(), { renderer });
    await until(() => manager.getJob(job.id)?.status === 'failed');
    expect(manager.getJob(job.id)?.error).toBe('渲染失败：last meaningful hint');
  });
});

describe('生命周期日志', () => {
  it('创建/完成日志包含任务信息且不含字幕正文与临时路径', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const job = await manager.createJob(jobInput(), { renderer: writingRenderer() });
    await until(() => manager.getJob(job.id)?.status === 'done');

    const output = info.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('[pgs] job created');
    expect(output).toContain(`id=${job.id}`);
    expect(output).toContain('engine=mkvtool');
    expect(output).toContain('assBytes=');
    expect(output).toContain('[pgs] job done');
    expect(output).not.toContain('Dialogue:');
    expect(output).not.toContain('/tmp/');
    expect(output).not.toContain(rootDir);
    info.mockRestore();
  });

  it('失败与产物过期日志脱敏路径并保留错误码', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PGS_JOB_TTL_MS', '1000');
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let attempts = 0;
    const renderer: PgsRenderer = async (context) => {
      attempts += 1;
      if (attempts === 1) {
        throw new PgsEngineError(
          'ENGINE_FAILED',
          '渲染引擎执行失败',
          '/tmp/subtitle-pipeline-pgs-777/job/input.ass: Failed to parse the ass file',
        );
      }
      const outputPath = path.join(context.workDir, 'output.sup');
      await fs.writeFile(outputPath, Buffer.from([0x50, 0x47]));
      return { outputPath, sizeBytes: 2 };
    };
    const job = await manager.createJob(jobInput(), { renderer });
    await until(() => manager.getJob(job.id)?.status === 'failed');

    const failureLog = error.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(failureLog).toContain('[pgs] job failed');
    expect(failureLog).toContain('errorCode=RENDER_FAILED');
    expect(failureLog).not.toContain('/tmp/');
    expect(failureLog).not.toContain('subtitle-pipeline-pgs-777');

    const doneJob = await manager.createJob(jobInput(), { renderer });
    await until(() => manager.getJob(doneJob.id)?.status === 'done');
    await vi.advanceTimersByTimeAsync(1_500);
    await flushTicks(30);

    const allLogs = info.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(allLogs).toContain('[pgs] job artifact_expired');
    expect(allLogs).not.toContain('/tmp/');
    expect(manager.getJob(doneJob.id)?.artifactExpired).toBe(true);

    info.mockRestore();
    error.mockRestore();
  });
});
