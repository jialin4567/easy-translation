import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
}));

const dialogMocks = vi.hoisted(() => ({
  save: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
  isTauri: coreMocks.isTauri,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: dialogMocks.save,
}));

function enableTauri(enable: boolean): void {
  if (enable) {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', {
      invoke: vi.fn(),
    });
  } else {
    coreMocks.isTauri.mockReturnValue(false);
    vi.stubGlobal('__TAURI_INTERNALS__', undefined);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  enableTauri(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.resetModules();
});

describe('src/lib/tauri.ts', () => {
  it('detects Tauri runtime only when isTauri() and __TAURI_INTERNALS__.invoke are valid', async () => {
    const { isTauriRuntime } = await import('@/lib/tauri');

    expect(isTauriRuntime()).toBe(true);

    coreMocks.isTauri.mockReturnValue(false);
    expect(isTauriRuntime()).toBe(false);

    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: 'not-a-function' });
    expect(isTauriRuntime()).toBe(false);

    vi.stubGlobal('__TAURI_INTERNALS__', undefined);
    expect(isTauriRuntime()).toBe(false);
  });

  it('converts valid binary payloads to Uint8Array and ArrayBuffer', async () => {
    const { toUint8Array, toArrayBuffer } = await import('@/lib/tauri');

    const source = new Uint8Array([1, 2, 3]);
    expect(toUint8Array(source)).toBe(source);

    const arrayBuffer = new Uint8Array([4, 5, 6]).buffer;
    expect(Array.from(toUint8Array(arrayBuffer))).toEqual([4, 5, 6]);

    expect(Array.from(toUint8Array([7, 8, 255]))).toEqual([7, 8, 255]);

    const view = new Uint8Array([9, 10, 11, 12]).subarray(1, 3);
    expect(Array.from(toUint8Array(view))).toEqual([10, 11]);

    const copied = toArrayBuffer(view);
    expect(Array.from(new Uint8Array(copied))).toEqual([10, 11]);
    expect(copied).not.toBe(view.buffer);
  });

  it.each([
    ['sparse array', Object.assign(new Array(2), { 0: 1 })],
    ['negative byte', [-1]],
    ['fractional byte', [1.5]],
    ['byte above 255', [256]],
    ['NaN byte', [Number.NaN]],
    ['non-number byte', ['1']],
    ['forged prototype object', Object.create(Uint8Array.prototype)],
    ['plain object', { 0: 1, length: 1 }],
  ])('rejects %s', async (_label, payload) => {
    const { toUint8Array, toArrayBuffer } = await import('@/lib/tauri');

    expect(() => toUint8Array(payload)).toThrow(TypeError);
    expect(() => toArrayBuffer(payload)).toThrow(TypeError);
  });

  it('gets and updates global LLM proxy settings through IPC patch payload', async () => {
    const { getLlmProxySettings, updateLlmProxySettings } = await import('@/lib/tauri');
    const view = { mode: 'system', customUrl: null, hasCustomCredentials: false };
    coreMocks.invoke.mockResolvedValueOnce(view);
    await expect(getLlmProxySettings()).resolves.toEqual(view);
    expect(coreMocks.invoke).toHaveBeenCalledWith('llm_get_proxy_settings', undefined);

    const updated = {
      mode: 'custom',
      customUrl: 'http://127.0.0.1:7890',
      hasCustomCredentials: true,
    };
    coreMocks.invoke.mockResolvedValueOnce(updated);
    const patch = {
      mode: 'custom' as const,
      customUrlAction: { mode: 'set' as const, url: 'http://127.0.0.1:7890' },
    };
    await expect(updateLlmProxySettings(patch)).resolves.toEqual(updated);
    expect(coreMocks.invoke).toHaveBeenCalledWith('llm_update_proxy_settings', { patch });

    coreMocks.isTauri.mockReturnValue(false);
    await expect(getLlmProxySettings()).rejects.toThrow('桌面端');
    await expect(updateLlmProxySettings(patch)).rejects.toThrow('桌面端');
  });
});

describe('fontLoader - Tauri IPC', () => {
  function stubFontFaceEnvironment() {
    class FakeFontFace {
      constructor(
        public family: string,
        public source: string | ArrayBuffer,
        public descriptors?: FontFaceDescriptors,
      ) {}
      load = vi.fn(async () => this);
    }
    const fonts = {
      add: vi.fn(),
      delete: vi.fn(),
      has: vi.fn(() => false),
    };
    vi.stubGlobal('FontFace', FakeFontFace);
    vi.stubGlobal('document', { fonts });
    return fonts;
  }

  it('maps list_fonts builtin_count/custom_count into catalog counts', async () => {
    vi.resetModules();
    coreMocks.invoke.mockResolvedValue({
      fonts: [
        {
          source: 'builtin',
          file: 'builtin.ttf',
          family: 'Builtin Sans',
          url: '/api/fonts/file?source=builtin&file=builtin.ttf',
          label: 'Builtin Sans',
          langGroup: 'zh',
          format: 'ttf',
          size: 1024,
          mtimeMs: 1,
        },
        {
          source: 'custom',
          file: 'custom.ttf',
          family: 'Custom Sans',
          url: '/api/fonts/file?source=custom&file=custom.ttf',
          label: 'Custom Sans',
          langGroup: 'zh',
          format: 'ttf',
          size: 1024,
          mtimeMs: 1,
        },
      ],
      dirs: { builtin_count: 5, custom_count: 2 },
    });

    const { fetchServerFonts } = await import('@/modules/ass-converter/fontLoader');
    const catalog = await fetchServerFonts(true);

    expect(coreMocks.invoke).toHaveBeenCalledWith('list_fonts', undefined);
    expect(catalog.dirs).toEqual({ builtinCount: 5, customCount: 2 });
    expect(catalog.fonts).toHaveLength(2);
  });

  it('loads a font via read_font_file and registers it', async () => {
    vi.resetModules();
    const fonts = stubFontFaceEnvironment();
    coreMocks.invoke.mockResolvedValue(new Uint8Array([0, 1, 2, 3]));

    const { ensureServerFontLoadedWithResult } = await import(
      '@/modules/ass-converter/fontLoader'
    );
    const result = await ensureServerFontLoadedWithResult({
      source: 'custom',
      file: 'my-font.ttf',
      family: 'My Font',
      url: '/api/fonts/file?source=custom&file=my-font.ttf',
      label: 'My Font',
      langGroup: 'other',
      format: 'ttf',
      size: 1024,
      mtimeMs: 1,
    });

    expect(result).toEqual({ ok: true, changed: true });
    expect(coreMocks.invoke).toHaveBeenCalledWith('read_font_file', {
      source: 'custom',
      file: 'my-font.ttf',
    });
    expect(fonts.add).toHaveBeenCalledTimes(1);
  });

  it('returns structured FontFileError message for read_font_file failures', async () => {
    vi.resetModules();
    stubFontFaceEnvironment();
    coreMocks.invoke.mockRejectedValue({
      status: 404,
      code: 'FONT_NOT_FOUND',
      message: '字体文件不存在',
    });

    const { ensureServerFontLoadedWithResult } = await import(
      '@/modules/ass-converter/fontLoader'
    );
    const result = await ensureServerFontLoadedWithResult({
      source: 'builtin',
      file: 'missing.ttf',
      family: 'Missing Sans',
      url: '/api/fonts/file?source=builtin&file=missing.ttf',
      label: 'Missing',
      langGroup: 'other',
      format: 'ttf',
      size: 1024,
      mtimeMs: 1,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('字体文件不存在');
      expect(result.error).toContain('FONT_NOT_FOUND');
    }
  });
});

describe('llmClient - Tauri IPC', () => {
  async function makeConfig() {
    const { createDefaultLlmConfig } = await import('@/lib/llm/configStore');
    return { ...createDefaultLlmConfig(), apiKey: 'sk-test' };
  }

  it('passes llm_request payload and parses response with leading UTF-8 BOM', async () => {
    const { completeLlmText } = await import('@/lib/llm/llmClient');
    const config = await makeConfig();
    coreMocks.invoke.mockResolvedValue({
      status: 200,
      contentType: 'application/json',
      body: `\uFEFF${JSON.stringify({ choices: [{ message: { content: '你好' } }] })}`,
    });

    const result = await completeLlmText(config, [{ role: 'user', content: 'Ping' }]);

    expect(result.text).toBe('你好');
    const [command, args] = coreMocks.invoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(command).toBe('llm_request');
    expect(typeof args.requestId).toBe('string');
    expect(args.request).toMatchObject({
      targetUrl: config.apiUrl,
      apiKey: 'sk-test',
      payload: { model: config.model },
    });
  });

  it('routes desktop requests through llm_request even for legacy connectionMode: direct', async () => {
    const { completeLlmText } = await import('@/lib/llm/llmClient');
    const config = {
      ...(await makeConfig()),
      connectionMode: 'direct' as const,
    };
    coreMocks.invoke.mockResolvedValue({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
    });

    const result = await completeLlmText(config, [{ role: 'user', content: 'Ping' }]);

    expect(result.text).toBe('OK');
    const [command, args] = coreMocks.invoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(command).toBe('llm_request');
    expect(args.request).toMatchObject({
      targetUrl: config.apiUrl,
      apiKey: 'sk-test',
    });
  });

  it('propagates retry-after header on 429 to retryAfterMs', async () => {
    const { completeLlmText, LlmRequestError } = await import('@/lib/llm/llmClient');
    const config = await makeConfig();
    coreMocks.invoke.mockResolvedValue({
      status: 429,
      contentType: 'application/json',
      body: JSON.stringify({ error: { message: 'rate limited' } }),
      retryAfter: '3',
    });

    await expect(
      completeLlmText(config, [{ role: 'user', content: 'Ping' }]),
    ).rejects.toMatchObject({
      name: 'LlmRequestError',
      status: 429,
      code: 'RATE_LIMIT',
      retryAfterMs: 3000,
    });

    await expect(
      completeLlmText(config, [{ role: 'user', content: 'Ping' }]),
    ).rejects.toBeInstanceOf(LlmRequestError);
  });

  it('calls llm_cancel and rejects with ABORTED when AbortSignal fires', async () => {
    const { completeLlmText, LlmRequestError } = await import('@/lib/llm/llmClient');
    const config = await makeConfig();
    let resolveRequest: ((value: unknown) => void) | undefined;
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'llm_request') {
        return new Promise((resolve) => {
          resolveRequest = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    const controller = new AbortController();
    const pending = completeLlmText(config, [{ role: 'user', content: 'Ping' }], {
      signal: controller.signal,
    });
    await Promise.resolve();
    await Promise.resolve();

    const requestCall = coreMocks.invoke.mock.calls.find(([command]) => command === 'llm_request');
    expect(requestCall).toBeDefined();
    const requestId = (requestCall?.[1] as { requestId: string }).requestId;

    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(LlmRequestError);
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(coreMocks.invoke).toHaveBeenCalledWith('llm_cancel', { requestId });

    resolveRequest?.({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ choices: [{ message: { content: 'late' } }] }),
    });
  });
});

describe('ass-to-pgs api - Tauri IPC', () => {
  const snapshot = {
    id: 'job-1',
    status: 'done' as const,
    fileName: 'demo.ass',
    outputFileName: 'demo.sup',
    engine: 'mkvtool' as const,
    resolution: '1920x1080' as const,
    fps: '24' as const,
    fallbackFont: null,
    queuePosition: 0,
    createdAt: 1,
    startedAt: 2,
    finishedAt: 3,
    elapsedMs: 1,
    expiresAt: null,
    outputSizeBytes: 10,
    error: null,
    errorCode: null,
  };

  it('fetchPgsCapabilities maps pgs_capabilities result and not_found errors', async () => {
    vi.resetModules();
    const { fetchPgsCapabilities, PgsApiError } = await import('@/modules/ass-to-pgs/lib/api');
    const capabilities = {
      available: false,
      defaultEngine: null,
      engines: [],
      fontCheckAvailable: false,
      fonts: { builtinCount: 0, customCount: 0, totalCount: 0 },
      limits: {
        maxAssBytes: 1,
        maxQueueSize: 1,
        maxConcurrency: 1,
        jobTimeoutMs: 1,
        jobTtlMs: 1,
        metadataTtlMs: 1,
        maxTerminalJobs: 1,
      },
    };
    coreMocks.invoke.mockResolvedValueOnce(capabilities);
    await expect(fetchPgsCapabilities()).resolves.toEqual(capabilities);
    expect(coreMocks.invoke).toHaveBeenCalledWith('pgs_capabilities', undefined);

    coreMocks.invoke.mockRejectedValueOnce({
      status: 404,
      code: 'not_found',
      message: 'PGS API 未就绪',
    });
    await expect(fetchPgsCapabilities()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PgsApiError &&
        error.status === 404 &&
        error.code === 'not_found' &&
        error.message === 'PGS API 未就绪',
    );
  });

  it('cancelPgsJob returns job snapshot carried by a 409 error', async () => {
    vi.resetModules();
    const { cancelPgsJob } = await import('@/modules/ass-to-pgs/lib/api');
    coreMocks.invoke.mockRejectedValue({
      status: 409,
      code: 'JOB_ALREADY_TERMINAL',
      message: '任务已结束',
      job: snapshot,
    });

    await expect(cancelPgsJob('job-1')).resolves.toEqual(snapshot);
    expect(coreMocks.invoke).toHaveBeenCalledWith('pgs_cancel_job', { id: 'job-1' });
  });

  it('exportPgsSup handles cancelled dialog, saves via pgs_save_job_sup, and normalizes errors', async () => {
    vi.resetModules();
    const { exportPgsSup, PgsApiError } = await import('@/modules/ass-to-pgs/lib/api');

    dialogMocks.save.mockResolvedValueOnce(null);
    await expect(exportPgsSup('job-1', 'demo.sup')).resolves.toBe('cancelled');
    expect(coreMocks.invoke).not.toHaveBeenCalled();

    dialogMocks.save.mockResolvedValueOnce('/tmp/demo.sup');
    coreMocks.invoke.mockResolvedValueOnce(123);
    await expect(exportPgsSup('job-1', 'demo.sup')).resolves.toBe('saved');
    expect(coreMocks.invoke).toHaveBeenCalledWith('pgs_save_job_sup', {
      id: 'job-1',
      destPath: '/tmp/demo.sup',
    });

    dialogMocks.save.mockRejectedValueOnce(new Error('dialog crashed'));
    await expect(exportPgsSup('job-1', 'demo.sup')).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PgsApiError &&
        error.status === 0 &&
        error.message === 'dialog crashed',
    );
  });
});
