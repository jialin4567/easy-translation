import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  detectCapabilitiesMock,
  createJobMock,
  getJobMock,
  cancelJobMock,
  getDownloadMock,
  checkAssFontsMock,
} = vi.hoisted(() => ({
  detectCapabilitiesMock: vi.fn(),
  createJobMock: vi.fn(),
  getJobMock: vi.fn(),
  cancelJobMock: vi.fn(),
  getDownloadMock: vi.fn(),
  checkAssFontsMock: vi.fn(),
}));

vi.mock('@/lib/pgs/engines/registry', () => ({
  detectCapabilities: detectCapabilitiesMock,
}));

vi.mock('@/lib/pgs/fonts', () => ({
  checkAssFonts: checkAssFontsMock,
  getPgsFontCatalog: vi.fn(),
  buildEngineFontDir: vi.fn(),
}));

vi.mock('@/lib/pgs/jobManager', () => {
  class PgsQueueFullError extends Error {
    readonly code = 'QUEUE_FULL';
  }
  return {
    PgsQueueFullError,
    getPgsJobManager: () => ({
      createJob: createJobMock,
      getJob: getJobMock,
      cancelJob: cancelJobMock,
      getDownload: getDownloadMock,
    }),
  };
});

import { GET as getCapabilities } from '@/app/api/pgs/capabilities/route';
import { POST as postCheckFonts } from '@/app/api/pgs/check-fonts/route';
import { POST as postJob } from '@/app/api/pgs/jobs/route';
import { DELETE as deleteJob, GET as getJobRoute } from '@/app/api/pgs/jobs/[id]/route';
import { GET as getDownload } from '@/app/api/pgs/jobs/[id]/download/route';
import { PgsQueueFullError } from '@/lib/pgs/jobManager';
import type { PgsCapabilities, PgsJobSnapshot } from '@/lib/pgs/types';

const ASS = `[Script Info]
Title: unit
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,hi
`;

const CAPABILITIES: PgsCapabilities = {
  available: true,
  defaultEngine: 'mkvtool',
  engines: [
    {
      id: 'mkvtool',
      label: 'mkvtool（MkvAutoSubset）',
      available: true,
      version: '5.6.4',
      supportedResolutions: ['1920x1080', '3840x2160', '1280x720'],
      supportedFps: ['23.976', '24', '25', '29.97', '30', '50', '59.94', '60'],
    },
    {
      id: 'ass2bdnxml',
      label: 'ass2bdnxml（Masaiki）',
      available: false,
      reason: '未安装',
      supportedResolutions: ['1920x1080', '3840x2160', '1280x720'],
      supportedFps: ['23.976', '24', '25', '29.97', '30', '50', '59.94', '60'],
    },
  ],
  fontCheckAvailable: true,
  fonts: { builtinCount: 5, customCount: 0, totalCount: 5 },
  limits: {
    maxAssBytes: 10 * 1024 * 1024,
    maxQueueSize: 5,
    maxConcurrency: 1,
    jobTimeoutMs: 600_000,
    jobTtlMs: 3_600_000,
    metadataTtlMs: 86_400_000,
    maxTerminalJobs: 50,
  },
};

const SNAPSHOT: PgsJobSnapshot = {
  id: 'job-1',
  status: 'queued',
  fileName: 'EP01.ass',
  outputFileName: 'EP01.sup',
  engine: 'mkvtool',
  resolution: '1920x1080',
  fps: '23.976',
  fallbackFont: null,
  queuePosition: 1,
  createdAt: 1,
  startedAt: null,
  finishedAt: null,
  elapsedMs: 0,
  expiresAt: null,
  outputSizeBytes: null,
  error: null,
  errorCode: null,
  errorDetail: null,
};

function jsonRequest(url: string, method: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function context(id: string) {
  return { params: Promise.resolve({ id }) };
}

let tempDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  detectCapabilitiesMock.mockResolvedValue(CAPABILITIES);
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pgs-routes-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('GET /api/pgs/capabilities', () => {
  it('原样返回探测结果并禁用缓存', async () => {
    const response = await getCapabilities();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual(CAPABILITIES);
  });

  it('探测抛异常时仍返回 HTTP 200 的降级能力对象', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    detectCapabilitiesMock.mockRejectedValueOnce(new Error('boom'));

    const response = await getCapabilities();
    expect(response.status).toBe(200);
    const body = (await response.json()) as PgsCapabilities;
    expect(body.available).toBe(false);
    expect(body.defaultEngine).toBeNull();
    expect(body.engines.length).toBeGreaterThan(0);
    for (const engine of body.engines) {
      expect(engine.available).toBe(false);
      expect(engine.reasonCode).toBe('exec_failed');
      expect(engine.reason).toBeTruthy();
    }
    error.mockRestore();
  });
});

describe('POST /api/pgs/check-fonts', () => {
  it('返回 matched / missing / availableFonts 三段结构', async () => {
    checkAssFontsMock.mockResolvedValue({
      matched: [
        {
          name: 'Default Font',
          normalizedName: 'Default Font',
          isVertical: false,
          usages: { styles: ['Default'], inlineCount: 0 },
          source: 'builtin',
        },
      ],
      missing: [],
      availableFonts: [{ family: 'Default Font', source: 'builtin' }],
    });

    const response = await postCheckFonts(jsonRequest('http://x/api/pgs/check-fonts', 'POST', { assContent: ASS }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      matched: Array<{ source?: string }>;
      missing: unknown[];
      availableFonts: unknown[];
    };
    expect(Object.keys(body).sort()).toEqual(['availableFonts', 'matched', 'missing']);
    expect(body.matched[0].source).toBe('builtin');
  });

  it('非法 ASS 返回 400 INVALID_ASS', async () => {
    const response = await postCheckFonts(
      jsonRequest('http://x/api/pgs/check-fonts', 'POST', { assContent: 'nope' }),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'INVALID_ASS' });
  });
});

describe('POST /api/pgs/jobs', () => {
  it('成功入队返回 202 + 快照', async () => {
    createJobMock.mockResolvedValue(SNAPSHOT);
    const response = await postJob(
      jsonRequest('http://x/api/pgs/jobs', 'POST', {
        assContent: ASS,
        fileName: '../EP01.ass',
        resolution: '1920x1080',
        fps: '23.976',
      }),
    );
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual(SNAPSHOT);
    expect(createJobMock).toHaveBeenCalledWith(
      expect.objectContaining({ baseName: 'EP01', engine: 'mkvtool', fallbackFont: null }),
    );
  });

  it('白名单外的分辨率/帧率/引擎返回 400', async () => {
    for (const payload of [
      { assContent: ASS, resolution: '1024x768', fps: '23.976' },
      { assContent: ASS, resolution: '1920x1080', fps: '120' },
      { assContent: ASS, resolution: '1920x1080', fps: '24', engine: 'ffmpeg' },
    ]) {
      const response = await postJob(jsonRequest('http://x/api/pgs/jobs', 'POST', payload));
      expect(response.status).toBe(400);
    }
    expect(createJobMock).not.toHaveBeenCalled();
  });

  it('队列已满返回 503 QUEUE_FULL', async () => {
    createJobMock.mockRejectedValue(new PgsQueueFullError());
    const response = await postJob(
      jsonRequest('http://x/api/pgs/jobs', 'POST', {
        assContent: ASS,
        resolution: '1920x1080',
        fps: '23.976',
      }),
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'QUEUE_FULL' });
  });

  it('请求体过大直接 413', async () => {
    const response = await postJob(
      new NextRequest('http://x/api/pgs/jobs', {
        method: 'POST',
        headers: { 'content-content-length': '1', 'content-length': String(64 * 1024 * 1024) },
        body: '{}',
      }),
    );
    expect(response.status).toBe(413);
  });

  it('无可用引擎时返回 503 ENGINE_UNAVAILABLE', async () => {
    detectCapabilitiesMock.mockResolvedValue({
      ...CAPABILITIES,
      available: false,
      defaultEngine: null,
      engines: CAPABILITIES.engines.map((item) => ({ ...item, available: false })),
    });
    const response = await postJob(
      jsonRequest('http://x/api/pgs/jobs', 'POST', {
        assContent: ASS,
        resolution: '1920x1080',
        fps: '23.976',
      }),
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  });

  it('所选引擎不可用时 503 带回具体 reason', async () => {
    detectCapabilitiesMock.mockResolvedValue({
      ...CAPABILITIES,
      available: false,
      defaultEngine: 'mkvtool',
      engines: CAPABILITIES.engines.map((item) =>
        item.id === 'mkvtool'
          ? { ...item, available: false, reasonCode: 'not_found', reason: '未找到 mkvtool 可执行文件' }
          : item,
      ),
    });
    const response = await postJob(
      jsonRequest('http://x/api/pgs/jobs', 'POST', {
        assContent: ASS,
        resolution: '1920x1080',
        fps: '23.976',
      }),
    );
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: string; code?: string };
    expect(body.code).toBe('ENGINE_UNAVAILABLE');
    expect(body.error).toContain('未找到 mkvtool 可执行文件');
  });

  it('能力探测抛错时返回 503 ENGINE_UNAVAILABLE 兜底', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    detectCapabilitiesMock.mockRejectedValueOnce(new Error('probe boom'));

    const response = await postJob(
      jsonRequest('http://x/api/pgs/jobs', 'POST', {
        assContent: ASS,
        resolution: '1920x1080',
        fps: '23.976',
      }),
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
      error: '渲染引擎能力探测失败，请稍后重试',
    });
    expect(createJobMock).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('字体检查抛错时返回 500 FONT_CHECK_FAILED 兜底', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    checkAssFontsMock.mockRejectedValueOnce(new Error('font boom'));

    const response = await postJob(
      jsonRequest('http://x/api/pgs/jobs', 'POST', {
        assContent: ASS,
        resolution: '1920x1080',
        fps: '23.976',
        fallbackFont: 'Noto Sans SC',
      }),
    );
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      code: 'FONT_CHECK_FAILED',
      error: '字体检查失败',
    });
    expect(checkAssFontsMock).toHaveBeenCalled();
    expect(createJobMock).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('chunked 超限请求边读边截断并返回 413（不依赖 content-length）', async () => {
    vi.stubEnv('PGS_MAX_ASS_BYTES', '1024');
    let pulls = 0;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        // 无限流：读取方必须主动 cancel，否则测试会超时。
        controller.enqueue(encoder.encode('x'.repeat(4 * 1024)));
      },
    });
    const request = new Request('http://x/api/pgs/jobs', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(request.headers.get('content-length')).toBeNull();

    const response = await postJob(request as unknown as NextRequest);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: 'BODY_TOO_LARGE' });
    // 上限约 66KB，4KB 一块，必须远早于把整个流读完。
    expect(pulls).toBeLessThan(40);
    expect(createJobMock).not.toHaveBeenCalled();
  });
});

describe('GET / DELETE /api/pgs/jobs/[id]', () => {
  it('存在时返回快照', async () => {
    getJobMock.mockReturnValue(SNAPSHOT);
    const response = await getJobRoute(new NextRequest('http://x/api/pgs/jobs/job-1'), context('job-1'));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(SNAPSHOT);
  });

  it('不存在返回 404', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    getJobMock.mockReturnValue(null);
    const response = await getJobRoute(new NextRequest('http://x/api/pgs/jobs/x'), context('x'));
    expect(response.status).toBe(404);
    expect(warn).toHaveBeenCalledWith('[pgs] job not_found id=x route=GET');
    warn.mockRestore();
  });

  it('not_found 日志对 URL 参数做脱敏，不能伪造日志行', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    getJobMock.mockReturnValue(null);
    await getJobRoute(
      new NextRequest('http://x/api/pgs/jobs/bad'),
      context('bad\n[pgs] fake line'),
    );
    const logged = warn.mock.calls[0]?.[0] as string;
    expect(logged).toContain('[pgs] job not_found');
    expect(logged).not.toContain('\n');
    expect(logged).toContain('bad_');
    warn.mockRestore();
  });

  it('取消返回 200；终态返回 409 + job；不存在 404', async () => {
    cancelJobMock.mockResolvedValueOnce({ kind: 'ok', job: { ...SNAPSHOT, status: 'cancelled' } });
    let response = await deleteJob(new NextRequest('http://x', { method: 'DELETE' }), context('job-1'));
    expect(response.status).toBe(200);

    cancelJobMock.mockResolvedValueOnce({ kind: 'terminal', job: { ...SNAPSHOT, status: 'done' } });
    response = await deleteJob(new NextRequest('http://x', { method: 'DELETE' }), context('job-1'));
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string; job: PgsJobSnapshot };
    expect(body.error).toBeTruthy();
    expect(body.job.status).toBe('done');

    cancelJobMock.mockResolvedValueOnce({ kind: 'notFound' });
    response = await deleteJob(new NextRequest('http://x', { method: 'DELETE' }), context('missing'));
    expect(response.status).toBe(404);
  });
});

describe('GET /api/pgs/jobs/[id]/download', () => {
  it('未完成返回 409', async () => {
    getDownloadMock.mockResolvedValue({ kind: 'notReady', job: SNAPSHOT });
    const response = await getDownload(new NextRequest('http://x'), context('job-1'));
    expect(response.status).toBe(409);
  });

  it('完成后以附件流式返回并带 RFC 5987 文件名', async () => {
    const filePath = path.join(tempDir, 'output.sup');
    await fs.writeFile(filePath, Buffer.from([0x50, 0x47, 0x01]));
    getDownloadMock.mockResolvedValue({
      kind: 'ok',
      filePath,
      fileName: '第01集.sup',
      sizeBytes: 3,
    });

    const response = await getDownload(new NextRequest('http://x'), context('job-1'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const disposition = response.headers.get('content-disposition') ?? '';
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).toContain(encodeURIComponent('第01集.sup'));
    const buffer = Buffer.from(await response.arrayBuffer());
    expect(buffer).toEqual(Buffer.from([0x50, 0x47, 0x01]));
  });

  it('过期返回 404', async () => {
    getDownloadMock.mockResolvedValue({ kind: 'notFound' });
    const response = await getDownload(new NextRequest('http://x'), context('gone'));
    expect(response.status).toBe(404);
  });

  it('产物按 TTL 清理后返回 410 ARTIFACT_EXPIRED', async () => {
    getDownloadMock.mockResolvedValue({
      kind: 'expired',
      job: { ...SNAPSHOT, status: 'done', artifactExpired: true },
    });
    const response = await getDownload(new NextRequest('http://x'), context('job-1'));
    expect(response.status).toBe(410);
    const body = (await response.json()) as { error: string; code?: string };
    expect(body.code).toBe('ARTIFACT_EXPIRED');
    expect(body.error).toContain('重新渲染');
  });
});
