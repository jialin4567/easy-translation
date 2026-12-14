import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock, getPgsFontCatalogMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  getPgsFontCatalogMock: vi.fn(),
}));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));
// 默认走真实字体扫描，个别用例可临时 mockRejectedValueOnce 模拟扫描异常。
vi.mock('@/lib/pgs/fonts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/pgs/fonts')>();
  getPgsFontCatalogMock.mockImplementation(actual.getPgsFontCatalog);
  return { ...actual, getPgsFontCatalog: getPgsFontCatalogMock };
});

import { PgsEngineError } from '@/lib/pgs/engines/common';
import {
  ASS2BDNXML_RESOLUTION_ARG,
  buildAss2BdnXmlArgs,
  probeAss2BdnXml,
  renderWithAss2BdnXml,
  writeFontconfigFile,
} from '@/lib/pgs/engines/ass2bdnxml';
import {
  MKVTOOL_RESOLUTION_ARG,
  buildMkvtoolArgs,
  probeMkvtool,
  renderWithMkvtool,
} from '@/lib/pgs/engines/mkvtool';
import { detectCapabilities } from '@/lib/pgs/engines/registry';
import { PGS_FPS, PGS_RESOLUTIONS, type PgsFps, type PgsResolution } from '@/lib/pgs/types';

interface FakeChildOptions {
  code?: number | null;
  stdout?: string;
  stderr?: string;
  onCreate?: () => void | Promise<void>;
  hang?: boolean;
}

function fakeChild(options: FakeChildOptions = {}): EventEmitter {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: (signal: NodeJS.Signals) => boolean;
    killed: boolean;
    signals: NodeJS.Signals[];
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.signals = [];
  child.kill = (signal) => {
    child.killed = true;
    child.signals.push(signal);
    // SIGTERM 不自动关闭：真实进程也可能忽略/延迟响应，必须靠 SIGKILL 兜底。
    if (signal === 'SIGKILL') {
      setImmediate(() => child.emit('close', null, signal));
    }
    return true;
  };

  setImmediate(async () => {
    if (options.onCreate) await options.onCreate();
    if (options.stdout) child.stdout.emit('data', Buffer.from(options.stdout));
    if (options.stderr) child.stderr.emit('data', Buffer.from(options.stderr));
    if (!options.hang) child.emit('close', options.code ?? 0, null);
  });
  return child as EventEmitter;
}

let tempRoot: string;
let workDir: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pgs-engines-'));
  workDir = path.join(tempRoot, 'job');
  await fs.mkdir(workDir, { recursive: true });
  spawnMock.mockReset();
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(tempRoot, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function baseRequest(overrides: Partial<Parameters<typeof renderWithMkvtool>[0]> = {}) {
  return {
    assPath: path.join(workDir, 'input.ass'),
    workDir,
    fontDir: path.join(workDir, 'fonts'),
    resolution: '1920x1080' as PgsResolution,
    fps: '23.976' as PgsFps,
    timeoutMs: 5_000,
    bin: '/usr/local/bin/mkvtool',
    ...overrides,
  };
}

/** 等 run() 越过 mkdir 真正调用 spawn（setImmediate 不受 fake timers 影响）。 */
async function waitForSpawn(): Promise<void> {
  for (let tick = 0; tick < 200; tick += 1) {
    if (spawnMock.mock.calls.length > 0) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('spawn 未被调用');
}

describe('mkvtool 参数白名单', () => {
  it('把 3 档分辨率映射为 mkvtool 接受的取值', () => {
    expect(MKVTOOL_RESOLUTION_ARG).toEqual({
      '1920x1080': '1080p',
      '3840x2160': '2160p',
      '1280x720': '720p',
    });
  });

  it('8 档帧率全部原样透传且始终带 PGS 开关', () => {
    for (const resolution of PGS_RESOLUTIONS) {
      for (const fps of PGS_FPS) {
        const args = buildMkvtoolArgs({
          assPath: '/tmp/a.ass',
          fontDir: '/tmp/fonts',
          cacheDir: '/tmp/cache',
          resolution,
          fps,
        });
        expect(args).toContain('--enable-pgs-output');
        expect(args).toContain('--no-font-check');
        expect(args[args.indexOf('--resolution') + 1]).toBe(MKVTOOL_RESOLUTION_ARG[resolution]);
        expect(args[args.indexOf('--framerate') + 1]).toBe(fps);
        expect(args[0]).toBe('s');
      }
    }
  });

  it('拒绝白名单外的帧率，避免把任意字符串拼进 argv', () => {
    expect(() =>
      buildMkvtoolArgs({
        assPath: '/tmp/a.ass',
        fontDir: '/tmp/fonts',
        cacheDir: '/tmp/cache',
        resolution: '1920x1080',
        fps: '120',
      }),
    ).toThrow(PgsEngineError);
  });
});

describe('mkvtool 渲染', () => {
  it('以 shell:false 启动，校验魔数后把 .pgs 改名为 output.sup', async () => {
    spawnMock.mockImplementation(() =>
      fakeChild({
        onCreate: async () => {
          await fs.writeFile(path.join(workDir, 'input.pgs'), Buffer.from([0x50, 0x47, 0x00, 0x01]));
        },
      }),
    );

    const result = await renderWithMkvtool(baseRequest());
    expect(result.outputPath).toBe(path.join(workDir, 'output.sup'));
    expect(result.sizeBytes).toBe(4);
    expect(spawnMock.mock.calls[0][2]).toMatchObject({ shell: false });
    await expect(fs.readFile(result.outputPath)).resolves.toEqual(
      Buffer.from([0x50, 0x47, 0x00, 0x01]),
    );
    await expect(fs.access(path.join(workDir, 'input.pgs'))).rejects.toThrow();
  });

  it('产物魔数不对时拒绝并报 ENGINE_OUTPUT_INVALID', async () => {
    spawnMock.mockImplementation(() =>
      fakeChild({
        onCreate: async () => {
          await fs.writeFile(path.join(workDir, 'input.pgs'), Buffer.from('NOTPGS'));
        },
      }),
    );

    await expect(renderWithMkvtool(baseRequest())).rejects.toMatchObject({
      code: 'ENGINE_OUTPUT_INVALID',
    });
  });

  it('引擎未生成文件时报 ENGINE_OUTPUT_MISSING', async () => {
    spawnMock.mockImplementation(() => fakeChild());
    await expect(renderWithMkvtool(baseRequest())).rejects.toMatchObject({
      code: 'ENGINE_OUTPUT_MISSING',
    });
  });

  it('非 0 退出码映射为 ENGINE_FAILED 且只保留脱敏细节', async () => {
    spawnMock.mockImplementation(() =>
      fakeChild({ code: 1, stderr: 'Missing the font: "X^Regular".' }),
    );
    await expect(renderWithMkvtool(baseRequest())).rejects.toMatchObject({
      code: 'ENGINE_FAILED',
    });
  });

  it('可执行文件不存在时映射为 ENGINE_NOT_FOUND', async () => {
    spawnMock.mockImplementation(() => {
      const child = fakeChild({ hang: true });
      setImmediate(() => {
        const error = new Error('spawn ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        child.emit('error', error);
      });
      return child;
    });
    await expect(renderWithMkvtool(baseRequest())).rejects.toMatchObject({
      code: 'ENGINE_NOT_FOUND',
    });
  });

  it('abort 后先 SIGTERM，等子进程真正 close 才 reject（3s 后 SIGKILL 兜底）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = fakeChild({ hang: true }) as EventEmitter & { signals: NodeJS.Signals[] };
    spawnMock.mockReturnValue(child);

    const controller = new AbortController();
    const request = baseRequest({ signal: controller.signal, timeoutMs: 60_000 });
    const outcome = renderWithMkvtool(request).then(
      () => 'resolved',
      (error: unknown) => (error as { code?: string }).code,
    );

    // 让 run() 真正走到 spawn。
    await waitForSpawn();
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(child.signals).toEqual(['SIGTERM']);

    // SIGTERM 已发出但进程未退出：此时不得 settle。
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(3_000);
    await new Promise<void>((resolve) => setImmediate(resolve));

    await expect(outcome).resolves.toBe('ENGINE_CANCELLED');
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('超时同样等子进程 close 后才 reject', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = fakeChild({ hang: true }) as EventEmitter & { signals: NodeJS.Signals[] };
    spawnMock.mockReturnValue(child);

    const outcome = renderWithMkvtool(baseRequest({ timeoutMs: 1_000 })).then(
      () => 'resolved',
      (error: unknown) => (error as { code?: string }).code,
    );

    await waitForSpawn();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(child.signals).toEqual(['SIGTERM']);

    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(3_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(outcome).resolves.toBe('ENGINE_TIMEOUT');
  });
});

describe('ass2bdnxml 参数与字体配置', () => {
  it('3840x2160 映射为自定义写法 3840*2160', () => {
    expect(ASS2BDNXML_RESOLUTION_ARG).toEqual({
      '1920x1080': '1080p',
      '3840x2160': '3840*2160',
      '1280x720': '720p',
    });
    const args = buildAss2BdnXmlArgs({
      assPath: '/tmp/a.ass',
      outputPath: '/tmp/a.sup',
      resolution: '3840x2160',
      fps: '59.94',
    });
    expect(args).toContain('3840*2160');
    expect(args).toContain('--sup-high-precision');
    expect(args[args.indexOf('-f') + 1]).toBe('59.94');
  });

  it('生成 FONTCONFIG_FILE 并指向聚合字体目录', async () => {
    const configPath = await writeFontconfigFile(workDir, '/data/fonts');
    const content = await fs.readFile(configPath, 'utf8');
    expect(content).toContain('<dir>/data/fonts</dir>');
    expect(content).toContain(path.join(workDir, 'font-cache'));
  });

  it('渲染时通过 env 注入 FONTCONFIG_FILE 并直接输出 .sup', async () => {
    spawnMock.mockImplementation(() =>
      fakeChild({
        onCreate: async () => {
          await fs.writeFile(path.join(workDir, 'output.sup'), Buffer.from([0x50, 0x47, 0x02]));
        },
      }),
    );

    const result = await renderWithAss2BdnXml(baseRequest({ bin: '/opt/ass2bdnxml' }));
    const spawnOptions = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv; shell: boolean };
    expect(spawnOptions.shell).toBe(false);
    expect(spawnOptions.env.FONTCONFIG_FILE).toBe(path.join(workDir, 'fonts.conf'));
    expect(result.sizeBytes).toBe(3);
  });
});

describe('ass2bdnxml 能力探测', () => {
  it('非 0 退出但输出包含 usage 特征时视为可用', async () => {
    spawnMock.mockImplementation(() =>
      fakeChild({ code: 1, stderr: 'Usage: ass2bdnxml [options] <input.ass>' }),
    );
    await expect(probeAss2BdnXml('/opt/ass2bdnxml')).resolves.toMatchObject({
      available: true,
    });
  });

  it('非 0 退出且无 usage 特征时判定为 exec_failed，不误报可用', async () => {
    spawnMock.mockImplementation(() =>
      fakeChild({ code: 1, stderr: 'permission denied: /opt/ass2bdnxml' }),
    );
    const result = await probeAss2BdnXml('/opt/ass2bdnxml');
    expect(result).toMatchObject({
      available: false,
      reasonCode: 'exec_failed',
      reason: 'ass2bdnxml 运行出错',
    });
    expect(result.reasonDetail).toContain('permission denied');
  });
});

describe('能力探测', () => {
  it('只探测启用的引擎，并回填版本号', async () => {
    const emptyBuiltin = path.join(tempRoot, 'builtin');
    const emptyCustom = path.join(tempRoot, 'custom');
    await fs.mkdir(emptyBuiltin, { recursive: true });
    await fs.mkdir(emptyCustom, { recursive: true });
    vi.stubEnv('BUILTIN_FONTS_DIR', emptyBuiltin);
    vi.stubEnv('CUSTOM_FONTS_DIR', emptyCustom);
    vi.stubEnv('PGS_ENABLED_ENGINES', 'mkvtool');

    spawnMock.mockImplementation(() =>
      fakeChild({ stdout: 'MKV Tool v5.6.4 linux/amd64 (powered by mkvlib 3.1.4)' }),
    );

    const capabilities = await detectCapabilities();
    expect(capabilities.available).toBe(true);
    expect(capabilities.defaultEngine).toBe('mkvtool');
    expect(capabilities.engines.find((item) => item.id === 'mkvtool')).toMatchObject({
      available: true,
      version: '5.6.4',
    });
    expect(capabilities.engines.find((item) => item.id === 'ass2bdnxml')).toMatchObject({
      available: false,
      reasonCode: 'disabled',
    });
    // 预检能力与字体目录是否为空无关：目录为空也应可预检（全部 missing）。
    expect(capabilities.fontCheckAvailable).toBe(true);
    expect(capabilities.fonts.totalCount).toBe(0);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('引擎缺失时 available=false 且 defaultEngine 为空', async () => {
    const emptyDir = path.join(tempRoot, 'empty');
    await fs.mkdir(emptyDir, { recursive: true });
    vi.stubEnv('BUILTIN_FONTS_DIR', emptyDir);
    vi.stubEnv('CUSTOM_FONTS_DIR', emptyDir);

    spawnMock.mockImplementation(() => {
      const child = fakeChild({ hang: true });
      setImmediate(() => {
        const error = new Error('spawn ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        child.emit('error', error);
      });
      return child;
    });

    const capabilities = await detectCapabilities();
    expect(capabilities.available).toBe(false);
    expect(capabilities.defaultEngine).toBeNull();
    expect(capabilities.engines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'mkvtool', available: false, reasonCode: 'not_found' }),
      ]),
    );
  });

  it('字体扫描异常只降级字体信息，不污染引擎探测结果', async () => {
    const emptyDir = path.join(tempRoot, 'font-scan-fail');
    await fs.mkdir(emptyDir, { recursive: true });
    vi.stubEnv('BUILTIN_FONTS_DIR', emptyDir);
    vi.stubEnv('CUSTOM_FONTS_DIR', emptyDir);
    vi.stubEnv('PGS_ENABLED_ENGINES', 'mkvtool');

    spawnMock.mockImplementation(() =>
      fakeChild({ stdout: 'MKV Tool v5.6.4 linux/amd64 (powered by mkvlib 3.1.4)' }),
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    getPgsFontCatalogMock.mockRejectedValueOnce(new Error('font scan boom'));

    const capabilities = await detectCapabilities();
    expect(capabilities.engines.find((item) => item.id === 'mkvtool')).toMatchObject({
      available: true,
      version: '5.6.4',
    });
    expect(capabilities.engines.find((item) => item.id === 'mkvtool')?.reasonCode).toBeUndefined();
    expect(capabilities.available).toBe(true);
    expect(capabilities.defaultEngine).toBe('mkvtool');
    expect(capabilities.fontCheckAvailable).toBe(false);
    expect(capabilities.fonts).toEqual({ builtinCount: 0, customCount: 0, totalCount: 0 });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe('probeMkvtool 区分失败原因', () => {
  it('可执行文件不存在时返回 not_found', async () => {
    spawnMock.mockImplementation(() => {
      const child = fakeChild({ hang: true });
      setImmediate(() => {
        const error = new Error('spawn ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        child.emit('error', error);
      });
      return child;
    });

    await expect(probeMkvtool('/missing/mkvtool')).resolves.toMatchObject({
      available: false,
      reasonCode: 'not_found',
      reason: '未找到 mkvtool 可执行文件',
    });
  });

  it('文件存在但非 0 退出时返回 exec_failed，并脱敏任务临时目录路径', async () => {
    spawnMock.mockImplementation(() =>
      fakeChild({
        code: 1,
        stderr:
          'permission denied: /opt/mkvtool\n' +
          '/tmp/subtitle-pipeline-pgs-4242/job/input.ass: cannot open',
      }),
    );

    const result = await probeMkvtool('/opt/mkvtool');
    expect(result).toMatchObject({
      available: false,
      reasonCode: 'exec_failed',
      reason: 'mkvtool 运行出错',
    });
    expect(result.reasonDetail).toContain('permission denied');
    // 引擎二进制路径属于排障必要信息，可保留；任务临时目录必须脱敏。
    expect(result.reasonDetail).toContain('/opt/mkvtool');
    expect(result.reasonDetail).not.toContain('subtitle-pipeline-pgs-4242');
    expect(result.reasonDetail).toContain('<workdir>');
  });

  it('spawn 同步抛错（ENGINE_SPAWN_FAILED）映射为 exec_failed 并带脱敏消息', async () => {
    spawnMock.mockImplementation(() => {
      throw new Error('spawn EACCES');
    });

    const result = await probeMkvtool('/opt/mkvtool');
    expect(result).toMatchObject({
      available: false,
      reasonCode: 'exec_failed',
      reason: 'mkvtool 运行出错',
    });
    expect(result.reasonDetail).toBeTruthy();
  });

  it('探测超时返回 timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = fakeChild({ hang: true }) as EventEmitter & { signals: NodeJS.Signals[] };
    spawnMock.mockReturnValue(child);

    const outcome = probeMkvtool('/opt/mkvtool');
    await waitForSpawn();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.signals).toEqual(['SIGTERM']);

    await vi.advanceTimersByTimeAsync(3_000);
    await new Promise<void>((resolve) => setImmediate(resolve));

    await expect(outcome).resolves.toMatchObject({
      available: false,
      reasonCode: 'timeout',
      reason: '探测 mkvtool 超时',
    });
  });
});
