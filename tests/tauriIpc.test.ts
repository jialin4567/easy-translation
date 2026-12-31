import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
}));

const dialogMocks = vi.hoisted(() => ({
  save: vi.fn(),
  open: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
  isTauri: coreMocks.isTauri,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: dialogMocks.save,
  open: dialogMocks.open,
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

  it('invokes app_info and open_custom_fonts_dir IPC commands', async () => {
    const { getAppInfo, openCustomFontsDir } = await import('@/lib/tauri');
    const info = {
      productName: '字幕大师',
      version: '1.3.0',
      portable: false,
      dataDir: '/data',
      customFontsDir: '/user/fonts',
      customFontsDirs: ['/user/fonts', '/install/fonts'],
      builtinFontsDir: '/builtin/fonts',
      pgsTmpDir: '/tmp/pgs',
      webviewDataDir: null,
    };

    coreMocks.invoke.mockResolvedValueOnce(info);
    await expect(getAppInfo()).resolves.toEqual(info);
    expect(coreMocks.invoke).toHaveBeenCalledWith('app_info', undefined);

    coreMocks.invoke.mockResolvedValueOnce(undefined);
    await expect(openCustomFontsDir()).resolves.toBeUndefined();
    expect(coreMocks.invoke).toHaveBeenCalledWith('open_custom_fonts_dir', undefined);

    coreMocks.invoke.mockRejectedValueOnce(new Error('无法打开目录'));
    await expect(openCustomFontsDir()).rejects.toThrow('无法打开目录');
  });

  it('sets and resets custom fonts dir through IPC and returns updated AppInfo', async () => {
    const { setCustomFontsDir, resetCustomFontsDir } = await import('@/lib/tauri');
    const base = {
      productName: '字幕大师',
      version: '1.3.0',
      portable: false,
      dataDir: '/data',
      customFontsDir: '/default/fonts',
      customFontsDirs: ['/default/fonts'],
      defaultCustomFontsDir: '/default/fonts',
      customFontsDirOverridden: false,
      builtinFontsDir: '/builtin/fonts',
      pgsTmpDir: '/tmp/pgs',
      webviewDataDir: null,
    };
    const updated = {
      ...base,
      customFontsDir: '/custom/fonts',
      customFontsDirs: ['/custom/fonts'],
      customFontsDirOverridden: true,
    };

    coreMocks.invoke.mockResolvedValueOnce(updated);
    await expect(setCustomFontsDir('/custom/fonts')).resolves.toEqual(updated);
    expect(coreMocks.invoke).toHaveBeenCalledWith('set_custom_fonts_dir', {
      path: '/custom/fonts',
    });

    coreMocks.invoke.mockResolvedValueOnce(base);
    await expect(resetCustomFontsDir()).resolves.toEqual(base);
    expect(coreMocks.invoke).toHaveBeenCalledWith('reset_custom_fonts_dir', undefined);
  });

  it('picks custom fonts dir via dialog preserving trailing spaces and handling cancel', async () => {
    const { pickCustomFontsDir } = await import('@/lib/tauri');

    dialogMocks.open.mockResolvedValueOnce('/fonts/trailing space ');
    await expect(pickCustomFontsDir('/current/fonts')).resolves.toBe('/fonts/trailing space ');
    expect(dialogMocks.open).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      title: '选择自定义字体目录',
      defaultPath: '/current/fonts',
    });

    dialogMocks.open.mockResolvedValueOnce(null);
    await expect(pickCustomFontsDir()).resolves.toBeNull();
    expect(dialogMocks.open).toHaveBeenLastCalledWith({
      directory: true,
      multiple: false,
      title: '选择自定义字体目录',
    });

    dialogMocks.open.mockResolvedValueOnce('   ');
    await expect(pickCustomFontsDir()).resolves.toBeNull();

    dialogMocks.open.mockResolvedValueOnce(['/wrong/shape']);
    await expect(pickCustomFontsDir()).resolves.toBeNull();

    coreMocks.isTauri.mockReturnValue(false);
    await expect(pickCustomFontsDir()).rejects.toThrow('桌面端');
    expect(dialogMocks.open).toHaveBeenCalledTimes(4);
  });

  it('resolves effective custom font dirs from customFontsDirs or legacy customFontsDir', async () => {
    const { getEffectiveCustomFontDirs } = await import('@/lib/tauri');
    const base = {
      productName: '字幕大师',
      version: '1.3.0',
      portable: false,
      dataDir: '/data',
      customFontsDir: '/user/fonts',
      builtinFontsDir: '/builtin/fonts',
      pgsTmpDir: '/tmp/pgs',
      webviewDataDir: null,
    };

    expect(
      getEffectiveCustomFontDirs({ ...base, customFontsDirs: ['/user/fonts', '/install/fonts'] }),
    ).toEqual(['/user/fonts', '/install/fonts']);
    expect(getEffectiveCustomFontDirs({ ...base, customFontsDirs: [] })).toEqual([
      '/user/fonts',
    ]);
    expect(getEffectiveCustomFontDirs({ ...base, customFontsDirs: undefined })).toEqual([
      '/user/fonts',
    ]);
    expect(getEffectiveCustomFontDirs({ ...base, customFontsDirs: ['', '  '] })).toEqual([
      '/user/fonts',
    ]);

    const messyDirs = [' /user/fonts ', '/user/fonts', '/install/fonts', '  '];
    const originalDirsSnapshot = [...messyDirs];
    expect(
      getEffectiveCustomFontDirs({ ...base, customFontsDirs: messyDirs }),
    ).toStrictEqual(['/user/fonts', '/install/fonts']);
    expect(messyDirs).toStrictEqual(originalDirsSnapshot);

    expect(
      getEffectiveCustomFontDirs({
        ...base,
        customFontsDirs: ['', '  '],
        customFontsDir: ' /legacy/fonts ',
      }),
    ).toStrictEqual(['/legacy/fonts']);

    expect(
      getEffectiveCustomFontDirs({
        ...base,
        customFontsDir: '',
        customFontsDirs: [],
      }),
    ).toEqual([]);
    expect(getEffectiveCustomFontDirs(null)).toEqual([]);
  });

  it('loads and normalizes multi-preset snapshot from app_presets_load', async () => {
    const { appPresetsLoad } = await import('@/lib/tauri');
    coreMocks.invoke.mockResolvedValueOnce({
      revision: 3.9,
      customPromptTemplates: [
        { id: ' t1 ', name: 'T1', description: 'desc', content: 'content' },
        { id: '   ' },
        null,
      ],
      glossaries: [
        { id: ' g1 ', name: '术语表', content: 'A=B' },
        { id: '' },
      ],
      cleanerCustomPrompt: ' 检查标点 ',
      customStylePresets: [
        { id: ' p1 ', name: ' 影院方案 ', style: { marginV: 40 } },
        { id: '', name: '空 id', style: {} },
        { id: 'p2', name: '   ', style: {} },
        { id: 'p3', name: '缺少样式' },
      ],
      defaultStylePresetId: ' p1 ',
    });

    const snapshot = await appPresetsLoad();

    expect(coreMocks.invoke).toHaveBeenCalledWith('app_presets_load', undefined);
    expect(snapshot).toEqual({
      revision: 3,
      customPromptTemplates: [
        { id: 't1', name: 'T1', description: 'desc', content: 'content' },
      ],
      glossaries: [{ id: 'g1', name: '术语表', content: 'A=B' }],
      cleanerCustomPrompt: ' 检查标点 ',
      customStylePresets: [
        { id: ' p1 ', name: ' 影院方案 ', style: { marginV: 40 } },
        { id: 'p2', name: 'p2', style: {} },
      ],
      defaultStylePresetId: ' p1 ',
    });

    coreMocks.invoke.mockResolvedValueOnce({
      revision: -5,
      defaultStylePresetId: '   ',
    });
    await expect(appPresetsLoad()).resolves.toEqual({
      revision: 0,
      customPromptTemplates: [],
      glossaries: [],
      cleanerCustomPrompt: null,
      customStylePresets: [],
    });

    coreMocks.isTauri.mockReturnValue(false);
    await expect(appPresetsLoad()).rejects.toThrow('桌面端');
  });

  it('preserves backend custom preset ids and names verbatim including U+FEFF', async () => {
    const { appPresetsLoad, trimRustWhitespace } = await import('@/lib/tauri');
    expect(trimRustWhitespace('\uFEFF Alpha \t')).toBe('\uFEFF Alpha');
    expect(trimRustWhitespace(' \uFEFF ')).toBe('\uFEFF');

    coreMocks.invoke.mockResolvedValueOnce({
      revision: 1,
      customPromptTemplates: [],
      glossaries: [],
      cleanerCustomPrompt: null,
      customStylePresets: [
        { id: 'p1', name: 'Alpha', style: { marginV: 40 } },
        { id: 'p2', name: '\uFEFFAlpha', style: { marginV: 41 } },
      ],
      defaultStylePresetId: 'p2',
    });

    const snapshot = await appPresetsLoad();
    expect(snapshot.customStylePresets).toEqual([
      { id: 'p1', name: 'Alpha', style: { marginV: 40 } },
      { id: 'p2', name: '\uFEFFAlpha', style: { marginV: 41 } },
    ]);
    expect(snapshot.defaultStylePresetId).toBe('p2');
  });

  it('submits multi-preset payload with expectedRevision through app_presets_sync', async () => {
    vi.resetModules();
    const { appPresetsSync } = await import('@/lib/tauri');
    const { createDefaultAssConfig } = await import('@/modules/ass-converter/presets');
    const payload = {
      customPromptTemplates: [],
      glossaries: [],
      cleanerCustomPrompt: null,
      customAssStyle: null,
      customStylePresets: [
        { id: 'p1', name: '方案', style: createDefaultAssConfig('default').style },
      ],
      defaultStylePresetId: 'p1',
    };
    coreMocks.invoke.mockResolvedValueOnce({ revision: 7 });

    await expect(appPresetsSync(payload, 6)).resolves.toEqual({ revision: 7 });
    expect(coreMocks.invoke).toHaveBeenCalledWith('app_presets_sync', {
      payload,
      expectedRevision: 6,
    });

    coreMocks.isTauri.mockReturnValue(false);
    await expect(appPresetsSync(payload, 7)).rejects.toThrow('桌面端');
  });

  it('caches loadAppInfoOnce and skips app_info IPC outside Tauri runtime', async () => {
    const { loadAppInfoOnce, resetAppInfoCache } = await import('@/lib/useAppInfo');
    resetAppInfoCache();
    const info = {
      productName: '字幕大师',
      version: '1.3.0',
      portable: true,
      dataDir: '/data',
      customFontsDir: '/portable/fonts',
      customFontsDirs: ['/portable/fonts'],
      builtinFontsDir: '/builtin/fonts',
      pgsTmpDir: '/tmp/pgs',
      webviewDataDir: null,
    };
    coreMocks.invoke.mockResolvedValue(info);

    await expect(loadAppInfoOnce()).resolves.toEqual(info);
    await expect(loadAppInfoOnce()).resolves.toEqual(info);
    expect(coreMocks.invoke).toHaveBeenCalledTimes(1);
    expect(coreMocks.invoke).toHaveBeenCalledWith('app_info', undefined);

    resetAppInfoCache();
    enableTauri(false);
    await expect(loadAppInfoOnce()).resolves.toBeNull();
    expect(coreMocks.invoke).toHaveBeenCalledTimes(1);
    resetAppInfoCache();
  });

  it('prevents stale in-flight getAppInfo from clobbering updateAppInfoCache and supports refreshAppInfo', async () => {
    vi.resetModules();
    const { loadAppInfoOnce, resetAppInfoCache, refreshAppInfo, updateAppInfoCache } =
      await import('@/lib/useAppInfo');
    resetAppInfoCache();
    const makeInfo = (dir: string) => ({
      productName: '字幕大师',
      version: '1.3.0',
      portable: false,
      dataDir: '/data',
      customFontsDir: dir,
      customFontsDirs: [dir],
      defaultCustomFontsDir: '/default/fonts',
      customFontsDirOverridden: dir !== '/default/fonts',
      builtinFontsDir: '/builtin/fonts',
      pgsTmpDir: '/tmp/pgs',
      webviewDataDir: null,
    });
    const stale = makeInfo('/stale/fonts');
    const fresh = makeInfo('/fresh/fonts');

    let resolveStale: ((value: unknown) => void) | undefined;
    coreMocks.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
    );
    const pending = loadAppInfoOnce();
    updateAppInfoCache(fresh);
    resolveStale?.(stale);

    await expect(pending).resolves.toEqual(fresh);
    await expect(loadAppInfoOnce()).resolves.toEqual(fresh);
    expect(coreMocks.invoke).toHaveBeenCalledTimes(1);

    const refreshed = makeInfo('/refreshed/fonts');
    coreMocks.invoke.mockResolvedValueOnce(refreshed);
    await expect(refreshAppInfo()).resolves.toEqual(refreshed);
    expect(coreMocks.invoke).toHaveBeenCalledTimes(2);
    expect(coreMocks.invoke).toHaveBeenLastCalledWith('app_info', undefined);
    await expect(loadAppInfoOnce()).resolves.toEqual(refreshed);

    coreMocks.invoke.mockRejectedValueOnce(new Error('boom'));
    await expect(refreshAppInfo()).resolves.toBeNull();
    resetAppInfoCache();
  });

  it('invalidates in-flight loadAppInfoOnce after resetAppInfoCache', async () => {
    vi.resetModules();
    const { loadAppInfoOnce, resetAppInfoCache } = await import('@/lib/useAppInfo');
    resetAppInfoCache();
    const stale = {
      productName: '字幕大师',
      version: '1.3.0',
      portable: false,
      dataDir: '/data',
      customFontsDir: '/stale/fonts',
      builtinFontsDir: '/builtin/fonts',
      pgsTmpDir: '/tmp/pgs',
      webviewDataDir: null,
    };
    let resolveStale: ((value: unknown) => void) | undefined;
    coreMocks.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
    );
    const pending = loadAppInfoOnce();
    resetAppInfoCache();
    resolveStale?.(stale);
    await expect(pending).resolves.toBeNull();

    const next = { ...stale, customFontsDir: '/next/fonts' };
    coreMocks.invoke.mockResolvedValueOnce(next);
    await expect(loadAppInfoOnce()).resolves.toEqual(next);
    resetAppInfoCache();
  });

  it.each(['resolve', 'reject'] as const)(
    'does not publish stale snapshot when initial load A %ss before refresh B',
    async (settle) => {
      vi.resetModules();
      const { getAppInfoSnapshot, loadAppInfoOnce, refreshAppInfo, resetAppInfoCache } =
        await import('@/lib/useAppInfo');
      resetAppInfoCache();
      const initialSnapshot = getAppInfoSnapshot();
      expect(initialSnapshot.loadedOnce).toBe(false);

      const makeInfo = (dir: string) => ({
        productName: '字幕大师',
        version: '1.3.0',
        portable: false,
        dataDir: '/data',
        customFontsDir: dir,
        customFontsDirs: [dir],
        defaultCustomFontsDir: '/default/fonts',
        customFontsDirOverridden: dir !== '/default/fonts',
        builtinFontsDir: '/builtin/fonts',
        pgsTmpDir: '/tmp/pgs',
        webviewDataDir: null,
      });
      const infoA = makeInfo('/a/fonts');
      const infoB = makeInfo('/b/fonts');

      let resolveA: ((value: unknown) => void) | undefined;
      let rejectA: ((reason: unknown) => void) | undefined;
      let resolveB: ((value: unknown) => void) | undefined;
      coreMocks.invoke.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveA = resolve;
            rejectA = reject;
          }),
      );
      coreMocks.invoke.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveB = resolve;
          }),
      );
      const pendingA = loadAppInfoOnce();
      const pendingB = refreshAppInfo();

      if (settle === 'resolve') {
        resolveA?.(infoA);
      } else {
        rejectA?.(new Error('stale failure'));
      }
      await expect(pendingA).resolves.toBeNull();
      expect(getAppInfoSnapshot()).toBe(initialSnapshot);
      expect(getAppInfoSnapshot().loadedOnce).toBe(false);

      resolveB?.(infoB);
      await expect(pendingB).resolves.toEqual(infoB);
      expect(getAppInfoSnapshot().appInfo).toEqual(infoB);
      expect(getAppInfoSnapshot().loadedOnce).toBe(true);
      resetAppInfoCache();
    },
  );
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

  it('invalidates in-flight server font catalog and notifies subscribers on clear', async () => {
    vi.resetModules();
    const fontLoader = await import('@/modules/ass-converter/fontLoader');
    const listener = vi.fn();
    const unsubscribe = fontLoader.subscribeServerFontCatalogInvalidation(listener);
    const initialGeneration = fontLoader.getServerFontCatalogGeneration();

    const catalogA = {
      fonts: [],
      dirs: { builtin_count: 1, custom_count: 1 },
    };
    const catalogB = {
      fonts: [],
      dirs: { builtin_count: 2, custom_count: 3 },
    };
    let resolveA: ((value: unknown) => void) | undefined;
    coreMocks.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveA = resolve;
        }),
    );
    const pendingA = fontLoader.fetchServerFonts();

    fontLoader.clearServerFontCatalogCache();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(fontLoader.getServerFontCatalogGeneration()).toBeGreaterThan(initialGeneration);
    expect(fontLoader.getCachedServerFonts()).toBeNull();

    resolveA?.(catalogA);
    await expect(pendingA).resolves.toMatchObject({
      dirs: { builtinCount: 1, customCount: 1 },
    });
    expect(fontLoader.getCachedServerFonts()).toBeNull();

    coreMocks.invoke.mockResolvedValueOnce(catalogB);
    const fresh = await fontLoader.fetchServerFonts();
    expect(coreMocks.invoke).toHaveBeenCalledTimes(2);
    expect(fresh.dirs).toEqual({ builtinCount: 2, customCount: 3 });
    expect(fontLoader.getCachedServerFonts()).toEqual(fresh);

    unsubscribe();
    const callsBeforeUnsubscribedClear = listener.mock.calls.length;
    fontLoader.clearServerFontCatalogCache();
    expect(listener).toHaveBeenCalledTimes(callsBeforeUnsubscribedClear);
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
