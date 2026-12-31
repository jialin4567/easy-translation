import {
  act,
  createElement,
  useCallback,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridgeMocks = vi.hoisted(() => ({
  syncAppPresetsToBackend: vi.fn(async () => undefined),
  recordPendingAssPresetDelta: vi.fn(),
  refreshAppPresetsFromBackend: vi.fn(async () => undefined),
}));

vi.mock('@/lib/llm/desktopVaultBridge', () => ({
  syncAppPresetsToBackend: bridgeMocks.syncAppPresetsToBackend,
  recordPendingAssPresetDelta: bridgeMocks.recordPendingAssPresetDelta,
  refreshAppPresetsFromBackend: bridgeMocks.refreshAppPresetsFromBackend,
}));

import {
  ASS_SETTINGS_STORAGE_KEY,
  BUILTIN_ASS_PRESET_IDS,
  BUILTIN_ASS_PRESET_LABELS,
  DEFAULT_LYRIC_CONFIG,
  applyLyricHint,
  createDefaultAssConfig,
  hydrateAssPresetsFromBackend,
  loadAssSettingsSnapshot,
  saveAssSettingsSnapshot,
  type CustomAssPreset,
} from '@/modules/ass-converter/presets';
import type { ServerFontItem } from '@/lib/serverFonts';
import {
  BILINGUAL_MARGIN_OVERRIDE_MAX,
  MISSING_PRESET_MESSAGE,
  LineStyleEditor,
  PresetModal,
  ServerFontOptions,
  buildPresetDelete,
  buildPresetRename,
  buildPresetSaveAs,
  buildPresetStyleUpdate,
  collectModalFocusableElements,
  groupServerFontsForEditor,
  handlePresetModalKeyDown,
  resolveAssPresetStyle,
  resolveDeletePresetSubmit,
  resolveMarginOverrideCommit,
  resolvePresetDialogTriggerTarget,
  resolveRenamePresetSubmit,
  resolveSaveAsPresetSubmit,
  resolveSaveCurrentPresetSubmit,
  resolveSetDefaultPresetSubmit,
  restorePresetModalFocus,
  type ModalFocusableElement,
} from '@/modules/ass-converter/AssWorkspace';

class MemoryStorage {
  private store = new Map<string, string>();

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

function installWindow() {
  const localStorage = new MemoryStorage();
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fakeWindow = {
    localStorage,
    dispatchEvent: (event: Event) => {
      const registered = listeners.get(event.type);
      if (registered) {
        for (const listener of [...registered]) listener(event);
      }
      return true;
    },
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (!listener) return;
      const fn = typeof listener === 'function' ? listener : (event: Event) => listener.handleEvent(event);
      const registered = listeners.get(type) ?? new Set<(event: Event) => void>();
      registered.add(fn);
      listeners.set(type, registered);
    },
    removeEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (!listener) return;
      const fn = typeof listener === 'function' ? listener : (event: Event) => listener.handleEvent(event);
      listeners.get(type)?.delete(fn);
    },
  };
  vi.stubGlobal('window', fakeWindow);
  return fakeWindow;
}

const defaultStyle = () => createDefaultAssConfig('default').style;
const defaultLyric = () => createDefaultAssConfig('default').lyric;

function customPreset(id: string, name: string, marginV: number): CustomAssPreset {
  return { id, name, style: { ...defaultStyle(), marginV } };
}

function staleHarmonyStyle() {
  const base = defaultStyle();
  return {
    ...base,
    resX: 3840,
    resY: 2160,
    primaryMarginV: 120,
    secondaryMarginV: 42,
    zh: { ...base.zh, scaleX: 88 },
  };
}

beforeEach(() => {
  bridgeMocks.syncAppPresetsToBackend.mockClear();
  bridgeMocks.recordPendingAssPresetDelta.mockClear();
  bridgeMocks.refreshAppPresetsFromBackend.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ASS preset catalog & CRUD helpers', () => {
  it('resolves all 4 built-in presets and preserves custom preset lookup', () => {
    installWindow();
    expect([...BUILTIN_ASS_PRESET_IDS]).toEqual(['default', 'cinematic', 'large', 'box']);
    expect(BUILTIN_ASS_PRESET_LABELS).toEqual({
      default: '默认',
      cinematic: '电影感',
      large: '大字号',
      box: '底框',
    });
    expect(BUILTIN_ASS_PRESET_LABELS.cinematic).toBe('电影感');
    expect(BUILTIN_ASS_PRESET_LABELS.box).toBe('底框');

    const cinematic = resolveAssPresetStyle('cinematic', []);
    expect(cinematic?.resX).toBe(1920);
    expect(cinematic?.resY).toBe(1080);
    expect(cinematic?.marginV).toBe(30);
    expect(cinematic?.zh.fontSize).toBe(28);
    expect(cinematic?.other.fontSize).toBe(20);

    expect(resolveAssPresetStyle('cinema_4k_harmony', [])).toBeNull();
    expect(resolveAssPresetStyle('cinema_1080p_harmony', [])).toBeNull();

    const custom = customPreset('p1', '方案 A', 50);
    const resolvedCustom = resolveAssPresetStyle('p1', [custom]);
    expect(resolvedCustom?.marginV).toBe(50);
    resolvedCustom!.marginV = 999;
    expect(custom.style.marginV).toBe(50);
    expect(resolveAssPresetStyle('missing', [custom])).toBeNull();
  });

  it('falls back cleanly when old localStorage or backend hydration references removed harmony presets without losing custom presets', () => {
    const fakeWindow = installWindow();
    const p1 = customPreset('p1', '方案 A', 45);
    fakeWindow.localStorage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'cinema_4k_harmony',
        defaultPresetId: 'cinema_4k_harmony',
        style: defaultStyle(),
        lyric: defaultLyric(),
        customPresets: [p1],
      }),
    );

    const loaded = loadAssSettingsSnapshot();
    expect(loaded?.activePreset).toBe('default');
    expect(loaded?.defaultPresetId).toBeUndefined();
    expect(loaded?.customPresets?.map((preset) => preset.id)).toEqual(['p1']);
    expect(loaded?.customPresets?.[0].style.marginV).toBe(45);

    const hydrated = hydrateAssPresetsFromBackend([p1], 'cinema_4k_harmony');
    expect(hydrated?.activePreset).toBe('default');
    expect(hydrated?.defaultPresetId).toBeUndefined();
    expect(hydrated?.customPresets?.map((preset) => preset.id)).toEqual(['p1']);
    expect(hydrated?.customPresets?.[0].style.marginV).toBe(45);
  });

  it('rebuilds default style from fallback when a non-draft snapshot references a removed preset with stale cached style', () => {
    const fakeWindow = installWindow();
    const p1 = customPreset('p1', '方案 A', 45);
    fakeWindow.localStorage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'cinema_4k_harmony',
        defaultPresetId: 'cinema_4k_harmony',
        style: staleHarmonyStyle(),
        lyric: defaultLyric(),
        customPresets: [p1],
      }),
    );

    const loaded = loadAssSettingsSnapshot();
    expect(loaded?.activePreset).toBe('default');
    expect(loaded?.isDraft).toBe(false);
    expect(loaded?.style).toEqual(createDefaultAssConfig('default').style);
    expect(loaded?.customPresets).toEqual([p1]);

    const hydrated = hydrateAssPresetsFromBackend([p1], 'cinema_4k_harmony');
    expect(hydrated?.activePreset).toBe('default');
    expect(hydrated?.isDraft).toBe(false);
    expect(hydrated?.style).toEqual(createDefaultAssConfig('default').style);
    expect(hydrated?.customPresets).toEqual([p1]);
  });

  it('preserves stale cached style for explicit drafts referencing a removed preset', () => {
    const fakeWindow = installWindow();
    const p1 = customPreset('p1', '方案 A', 45);
    fakeWindow.localStorage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'cinema_4k_harmony',
        defaultPresetId: 'cinema_4k_harmony',
        style: staleHarmonyStyle(),
        lyric: defaultLyric(),
        customPresets: [p1],
        isDraft: true,
      }),
    );

    const loaded = loadAssSettingsSnapshot();
    expect(loaded?.isDraft).toBe(true);
    expect(loaded?.style.resX).toBe(3840);
    expect(loaded?.style.primaryMarginV).toBe(120);
    expect(loaded?.style.zh.scaleX).toBe(88);
    expect(loaded?.customPresets).toEqual([p1]);

    const hydrated = hydrateAssPresetsFromBackend([p1], null);
    expect(hydrated?.isDraft).toBe(true);
    expect(hydrated?.style.resX).toBe(3840);
    expect(hydrated?.style.primaryMarginV).toBe(120);
    expect(hydrated?.style.zh.scaleX).toBe(88);
    expect(hydrated?.customPresets).toEqual([p1]);
  });

  it('falls back to a valid custom default preset and rebuilds its style when active preset was removed', () => {
    const fakeWindow = installWindow();
    const p1 = customPreset('p1', '方案 A', 45);
    fakeWindow.localStorage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'cinema_4k_harmony',
        defaultPresetId: 'p1',
        style: staleHarmonyStyle(),
        lyric: defaultLyric(),
        customPresets: [p1],
      }),
    );

    const loaded = loadAssSettingsSnapshot();
    expect(loaded?.activePreset).toBe('p1');
    expect(loaded?.defaultPresetId).toBe('p1');
    expect(loaded?.isDraft).toBe(false);
    expect(loaded?.style).toEqual(p1.style);
    expect(loaded?.customPresets).toEqual([p1]);

    const hydrated = hydrateAssPresetsFromBackend([p1], 'p1');
    expect(hydrated?.activePreset).toBe('p1');
    expect(hydrated?.isDraft).toBe(false);
    expect(hydrated?.style).toEqual(p1.style);
    expect(hydrated?.customPresets).toEqual([p1]);
  });

  it('hydrates authoritative custom default when persisted active preset was removed', () => {
    const fakeWindow = installWindow();
    const p1 = customPreset('p1', '方案 A', 45);
    fakeWindow.localStorage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'cinema_4k_harmony',
        defaultPresetId: 'cinema_4k_harmony',
        style: staleHarmonyStyle(),
        lyric: { ...defaultLyric(), enabled: false },
        customPresets: [p1],
        isDraft: false,
      }),
    );

    const hydrated = hydrateAssPresetsFromBackend([p1], 'p1');
    expect(hydrated?.activePreset).toBe('p1');
    expect(hydrated?.defaultPresetId).toBe('p1');
    expect(hydrated?.isDraft).toBe(false);
    expect(hydrated?.style).toEqual(p1.style);
    expect(hydrated?.lyric).toEqual(applyLyricHint(DEFAULT_LYRIC_CONFIG, p1.style));
    expect(hydrated?.customPresets).toEqual([p1]);
  });

  it('keeps frozen draft style and lyric when persisted active preset was removed during hydration', () => {
    const fakeWindow = installWindow();
    const p1 = customPreset('p1', '方案 A', 45);
    fakeWindow.localStorage.setItem(
      ASS_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        activePreset: 'cinema_4k_harmony',
        defaultPresetId: 'cinema_4k_harmony',
        style: staleHarmonyStyle(),
        lyric: { ...defaultLyric(), enabled: false },
        customPresets: [p1],
        isDraft: true,
      }),
    );

    const hydrated = hydrateAssPresetsFromBackend([p1], 'p1');
    expect(hydrated?.isDraft).toBe(true);
    expect(hydrated?.style.resX).toBe(3840);
    expect(hydrated?.style.primaryMarginV).toBe(120);
    expect(hydrated?.style.zh.scaleX).toBe(88);
    expect(hydrated?.lyric.enabled).toBe(false);
    expect(hydrated?.customPresets).toEqual([p1]);
  });

  it('validates and creates new custom presets via Save As while triggering backend sync', () => {
    installWindow();
    const existing = [customPreset('p1', '已有方案', 40)];

    expect(buildPresetSaveAs('', defaultStyle(), existing)).toMatchObject({
      error: expect.stringContaining('不能为空'),
    });
    expect(buildPresetSaveAs('默认', defaultStyle(), existing)).toMatchObject({
      error: expect.stringContaining('内置预设冲突'),
    });
    expect(buildPresetSaveAs('自定义', defaultStyle(), existing)).toMatchObject({
      error: expect.stringContaining('保留别名'),
    });
    expect(buildPresetSaveAs('已有方案', defaultStyle(), existing)).toMatchObject({
      error: expect.stringContaining('重复'),
    });

    const editedStyle = { ...defaultStyle(), marginV: 77, bilingualSeparateLayers: true };
    const result = buildPresetSaveAs('  4K 影院双语  ', editedStyle, existing);
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.preset.name).toBe('4K 影院双语');
    expect(result.preset.style.marginV).toBe(77);
    expect(result.preset.style.bilingualSeparateLayers).toBe(true);
    expect(result.preset.id).not.toBe('p1');
    expect(result.customPresets.map((preset) => preset.id)).toEqual(['p1', result.preset.id]);

    // 克隆隔离：修改输入不会污染生成方案或原配置。
    editedStyle.marginV = 1;
    expect(result.preset.style.marginV).toBe(77);

    saveAssSettingsSnapshot(
      {
        activePreset: result.preset.id,
        style: result.preset.style,
        lyric: defaultLyric(),
        customPresets: result.customPresets,
        defaultPresetId: 'default',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();

    saveAssSettingsSnapshot(
      {
        activePreset: result.preset.id,
        style: result.preset.style,
        lyric: defaultLyric(),
        customPresets: result.customPresets,
        defaultPresetId: 'default',
        isDraft: false,
      },
      { preserveExisting: false },
    );
    expect(bridgeMocks.syncAppPresetsToBackend).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.recordPendingAssPresetDelta).toHaveBeenCalledTimes(1);
    const saved = loadAssSettingsSnapshot();
    expect(saved?.activePreset).toBe(result.preset.id);
    expect(saved?.isDraft).toBe(false);
    expect(saved?.customPresets?.map((preset) => preset.name)).toEqual(['已有方案', '4K 影院双语']);
  });

  it('saves current modifications into the selected custom preset and syncs catalog', () => {
    installWindow();
    const p1 = customPreset('p1', '方案 A', 40);
    const p2 = customPreset('p2', '方案 B', 60);
    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1, p2],
        defaultPresetId: 'p1',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();

    const draftStyle = { ...defaultStyle(), marginV: 88 };
    saveAssSettingsSnapshot({
      activePreset: 'p1',
      style: draftStyle,
      lyric: defaultLyric(),
      customPresets: [p1, p2],
      defaultPresetId: 'p1',
      isDraft: true,
    });
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();

    const updated = buildPresetStyleUpdate([p1, p2], 'p1', draftStyle);
    expect(updated).not.toBeNull();
    expect(updated?.find((preset) => preset.id === 'p1')?.style.marginV).toBe(88);
    expect(updated?.find((preset) => preset.id === 'p2')?.style.marginV).toBe(60);
    expect(buildPresetStyleUpdate([p1, p2], 'missing', draftStyle)).toBeNull();

    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: draftStyle,
        lyric: defaultLyric(),
        customPresets: updated ?? [],
        defaultPresetId: 'p1',
        isDraft: false,
      },
      { preserveExisting: false },
    );
    expect(bridgeMocks.syncAppPresetsToBackend).toHaveBeenCalledTimes(1);
    const syncCall = bridgeMocks.recordPendingAssPresetDelta.mock.calls.at(-1);
    expect(syncCall?.[1].customPresets.find((preset: CustomAssPreset) => preset.id === 'p1').style.marginV).toBe(88);
    const saved = loadAssSettingsSnapshot();
    expect(saved?.isDraft).toBe(false);
    expect(saved?.style.marginV).toBe(88);
    expect(saved?.customPresets?.find((preset) => preset.id === 'p1')?.style.marginV).toBe(88);
    expect(saved?.customPresets?.find((preset) => preset.id === 'p2')?.style.marginV).toBe(60);
  });

  it('renames a custom preset with validation, syncs catalog, and preserves unsaved draft style', () => {
    installWindow();
    const p1 = customPreset('p1', '方案 A', 40);
    const p2 = customPreset('p2', '方案 B', 60);
    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1, p2],
        defaultPresetId: 'p1',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();

    // 草稿样式保存（目录未变）不应同步。
    saveAssSettingsSnapshot({
      activePreset: 'p1',
      style: { ...defaultStyle(), marginV: 77 },
      lyric: defaultLyric(),
      customPresets: [p1, p2],
      defaultPresetId: 'p1',
      isDraft: true,
    });
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();

    expect(buildPresetRename([p1, p2], 'p1', '')).toMatchObject({
      error: expect.stringContaining('不能为空'),
    });
    expect(buildPresetRename([p1, p2], 'p1', '方案 B')).toMatchObject({
      error: expect.stringContaining('重复'),
    });
    expect(buildPresetRename([p1, p2], 'p1', '默认')).toMatchObject({
      error: expect.stringContaining('内置预设冲突'),
    });
    expect(buildPresetRename([p1, p2], 'missing', '新名称')).toMatchObject({
      error: MISSING_PRESET_MESSAGE,
    });
    // 允许保持自身原名。
    expect(buildPresetRename([p1, p2], 'p1', '方案 A')).not.toHaveProperty('error');

    const renamed = buildPresetRename([p1, p2], 'p1', '  新方案 A  ');
    expect('error' in renamed).toBe(false);
    if ('error' in renamed) return;
    expect(renamed.preset.name).toBe('新方案 A');
    expect(renamed.customPresets.map((preset) => preset.name)).toEqual(['新方案 A', '方案 B']);

    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: { ...defaultStyle(), marginV: 77 },
        lyric: defaultLyric(),
        customPresets: renamed.customPresets,
        defaultPresetId: 'p1',
        isDraft: true,
      },
      { preserveExisting: false },
    );
    expect(bridgeMocks.syncAppPresetsToBackend).toHaveBeenCalledTimes(1);
    const syncCall = bridgeMocks.recordPendingAssPresetDelta.mock.calls.at(-1);
    expect(syncCall?.[1].customPresets.find((preset: CustomAssPreset) => preset.id === 'p1').name).toBe('新方案 A');

    const saved = loadAssSettingsSnapshot();
    expect(saved?.isDraft).toBe(true);
    expect(saved?.activePreset).toBe('p1');
    expect(saved?.style.marginV).toBe(77);
    expect(saved?.customPresets?.find((preset) => preset.id === 'p1')?.name).toBe('新方案 A');
  });

  it('sets default preset while a draft exists, triggers sync, and keeps the draft intact', () => {
    installWindow();
    const p1 = customPreset('p1', '方案 A', 40);
    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1],
        defaultPresetId: 'default',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();

    saveAssSettingsSnapshot({
      activePreset: 'p1',
      style: { ...defaultStyle(), marginV: 88 },
      lyric: defaultLyric(),
      customPresets: [p1],
      defaultPresetId: 'p1',
      isDraft: true,
    });
    expect(bridgeMocks.syncAppPresetsToBackend).toHaveBeenCalledTimes(1);
    const syncCall = bridgeMocks.recordPendingAssPresetDelta.mock.calls.at(-1);
    expect(syncCall?.[1].defaultPresetId).toBe('p1');

    const saved = loadAssSettingsSnapshot();
    expect(saved?.defaultPresetId).toBe('p1');
    expect(saved?.isDraft).toBe(true);
    expect(saved?.activePreset).toBe('p1');
    expect(saved?.style.marginV).toBe(88);
    expect(saved?.customPresets?.find((preset) => preset.id === 'p1')?.style.marginV).toBe(40);

    // 纯草稿保存（目录与默认均未变）不再触发同步。
    bridgeMocks.syncAppPresetsToBackend.mockClear();
    saveAssSettingsSnapshot({
      activePreset: 'p1',
      style: { ...defaultStyle(), marginV: 99 },
      lyric: defaultLyric(),
      customPresets: [p1],
      defaultPresetId: 'p1',
      isDraft: true,
    });
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();
    expect(loadAssSettingsSnapshot()?.style.marginV).toBe(99);
  });

  it('deletes custom presets with default fallback and forbids built-in deletion', () => {
    installWindow();
    const p1 = customPreset('p1', '方案 A', 40);
    const p2 = customPreset('p2', '方案 B', 60);

    expect(buildPresetDelete([p1, p2], 'p1', 'builtin-default', defaultLyric())).toBeNull();

    // 删除当前默认方案：回退到内置 default 并载入其样式。
    const deletedDefault = buildPresetDelete([p1, p2], 'p1', 'p1', defaultLyric());
    expect(deletedDefault).not.toBeNull();
    expect(deletedDefault?.customPresets.map((preset) => preset.id)).toEqual(['p2']);
    expect(deletedDefault?.defaultPresetId).toBe('default');
    expect(deletedDefault?.activePreset).toBe('default');
    expect(deletedDefault?.config.style.resX).toBe(defaultStyle().resX);
    expect(deletedDefault?.config.style.primaryMarginV).toBeUndefined();

    // 删除非默认方案：保留原默认并切换到默认方案样式。
    const deletedOther = buildPresetDelete([p1, p2], 'p1', 'p2', defaultLyric());
    expect(deletedOther?.defaultPresetId).toBe('p1');
    expect(deletedOther?.activePreset).toBe('p1');
    expect(deletedOther?.config.style.marginV).toBe(40);

    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1, p2],
        defaultPresetId: 'p1',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();

    saveAssSettingsSnapshot(
      {
        activePreset: deletedDefault!.activePreset,
        style: deletedDefault!.config.style,
        lyric: deletedDefault!.config.lyric,
        customPresets: deletedDefault!.customPresets,
        defaultPresetId: deletedDefault!.defaultPresetId,
        isDraft: false,
      },
      { preserveExisting: false },
    );
    expect(bridgeMocks.syncAppPresetsToBackend).toHaveBeenCalledTimes(1);
    const syncCall = bridgeMocks.recordPendingAssPresetDelta.mock.calls.at(-1);
    expect(syncCall?.[1].customPresets.map((preset: CustomAssPreset) => preset.id)).toEqual(['p2']);
    expect(syncCall?.[1].defaultPresetId).toBe('default');

    const saved = loadAssSettingsSnapshot();
    expect(saved?.activePreset).toBe('default');
    expect(saved?.defaultPresetId).toBe('default');
    expect(saved?.customPresets?.map((preset) => preset.id)).toEqual(['p2']);
  });

  it('falls back active preset when an active custom preset is deleted during draft hydration', () => {
    installWindow();
    const p1 = customPreset('p1', '方案 A', 40);
    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1],
        defaultPresetId: 'p1',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    saveAssSettingsSnapshot({
      activePreset: 'p1',
      style: { ...defaultStyle(), marginV: 77 },
      lyric: defaultLyric(),
      customPresets: [p1],
      defaultPresetId: 'p1',
      isDraft: true,
    });
    bridgeMocks.syncAppPresetsToBackend.mockClear();

    const hydrated = hydrateAssPresetsFromBackend([], null);
    expect(hydrated?.activePreset).toBe('default');
    expect(hydrated?.isDraft).toBe(true);
    expect(hydrated?.style.marginV).toBe(77);
    expect(hydrated?.customPresets).toEqual([]);
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();
  });

  it('aborts stale preset CRUD submissions after external deletion instead of recreating the preset', () => {
    installWindow();
    const p1 = customPreset('p1', '方案 A', 40);
    const p2 = customPreset('p2', '方案 B', 60);
    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1, p2],
        defaultPresetId: 'p2',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    // 模拟 Rename 弹窗已打开（闭包仍持有 p1），但 MCP 后端随即删除了 p1。
    const staleClosureCatalog = [p1, p2];
    expect('error' in buildPresetRename(staleClosureCatalog, 'p1', '旧闭包会复活 p1')).toBe(false);

    hydrateAssPresetsFromBackend([p2], 'p2');
    bridgeMocks.syncAppPresetsToBackend.mockClear();
    bridgeMocks.recordPendingAssPresetDelta.mockClear();

    const latest = loadAssSettingsSnapshot();
    expect(latest?.customPresets?.map((preset) => preset.id)).toEqual(['p2']);

    // 提交时基于 latest 权威快照校验：不得写入、不得复活 p1。
    const renameResult = resolveRenamePresetSubmit(latest!, 'p1', '新方案 A');
    expect(renameResult.ok).toBe(false);
    if (!renameResult.ok) {
      expect(renameResult.error).toBe(MISSING_PRESET_MESSAGE);
      expect(renameResult.missingTarget).toBe(true);
      expect(renameResult.latest.customPresets?.map((preset) => preset.id)).toEqual(['p2']);
    }

    const saveCurrentResult = resolveSaveCurrentPresetSubmit(latest!, 'p1', {
      ...defaultStyle(),
      marginV: 88,
    });
    expect(saveCurrentResult.ok).toBe(false);
    if (!saveCurrentResult.ok) {
      expect(saveCurrentResult.error).toBe(MISSING_PRESET_MESSAGE);
      expect(saveCurrentResult.missingTarget).toBe(true);
    }

    const deleteResult = resolveDeletePresetSubmit(latest!, 'p1');
    expect(deleteResult.ok).toBe(false);
    if (!deleteResult.ok) expect(deleteResult.error).toBe(MISSING_PRESET_MESSAGE);

    const setDefaultResult = resolveSetDefaultPresetSubmit(latest!, 'p1');
    expect(setDefaultResult.ok).toBe(false);
    if (!setDefaultResult.ok) expect(setDefaultResult.error).toBe(MISSING_PRESET_MESSAGE);

    const afterAborts = loadAssSettingsSnapshot();
    expect(afterAborts?.customPresets?.map((preset) => preset.id)).toEqual(['p2']);
    expect(afterAborts?.activePreset).toBe('p2');
    expect(afterAborts?.isDraft).toBe(false);
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();
    expect(bridgeMocks.recordPendingAssPresetDelta).not.toHaveBeenCalled();
  });

  it('rejects Save As against a remotely added same-name preset without overwriting it', () => {
    installWindow();
    const p1 = customPreset('p1', '方案 A', 40);
    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1],
        defaultPresetId: 'p1',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );

    // 模拟 Save As 弹窗已打开（旧目录只有 p1），随后 MCP 新增同名远端方案。
    const staleClosureCatalog = [p1];
    expect(
      'error' in buildPresetSaveAs('远端新方案', { ...defaultStyle(), marginV: 99 }, staleClosureCatalog),
    ).toBe(false);

    const remotePreset: CustomAssPreset = {
      id: 'remote-1',
      name: '远端新方案',
      style: { ...defaultStyle(), marginV: 55 },
    };
    hydrateAssPresetsFromBackend([p1, remotePreset], 'p1');
    bridgeMocks.syncAppPresetsToBackend.mockClear();
    bridgeMocks.recordPendingAssPresetDelta.mockClear();

    const latest = loadAssSettingsSnapshot();
    const result = resolveSaveAsPresetSubmit(
      latest!,
      '远端新方案',
      { ...defaultStyle(), marginV: 99 },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('重复');
      expect(result.missingTarget).toBe(false);
    }

    const afterSubmit = loadAssSettingsSnapshot();
    expect(afterSubmit?.customPresets?.map((preset) => preset.id)).toEqual(['p1', 'remote-1']);
    const remote = afterSubmit?.customPresets?.find((preset) => preset.id === 'remote-1');
    expect(remote?.name).toBe('远端新方案');
    expect(remote?.style.marginV).toBe(55);
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();
    expect(bridgeMocks.recordPendingAssPresetDelta).not.toHaveBeenCalled();
  });

  it('commits primary/secondary margin overrides within 0..2000 with blank/invalid/unchanged handling', () => {
    installWindow();
    const p1: CustomAssPreset = {
      id: 'p1',
      name: '方案 A',
      style: {
        ...defaultStyle(),
        resX: 1920,
        resY: 1080,
        marginV: 40,
        bilingualSeparateLayers: true,
        primaryMarginV: 420,
        secondaryMarginV: 2000,
      },
    };
    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1],
        defaultPresetId: 'p1',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();
    bridgeMocks.recordPendingAssPresetDelta.mockClear();

    const hydrated = loadAssSettingsSnapshot()!;
    expect(hydrated.style.primaryMarginV).toBe(420);
    expect(hydrated.style.secondaryMarginV).toBe(2000);
    expect(BILINGUAL_MARGIN_OVERRIDE_MAX).toBe(2000);

    // 聚焦/失焦未改值：不写入草稿（isDraft 保持 false，且不触发任何同步）。
    const unchanged = resolveMarginOverrideCommit('420', hydrated.style.primaryMarginV);
    expect(unchanged).toEqual({ action: 'unchanged', value: 420, draft: '420' });
    expect(loadAssSettingsSnapshot()?.isDraft).toBe(false);
    expect(loadAssSettingsSnapshot()?.style.primaryMarginV).toBe(420);

    // 非数字 / 负数：忽略并恢复显示值；超过 2000 clamp 到 2000。
    expect(resolveMarginOverrideCommit('abc', 420)).toEqual({
      action: 'ignored',
      value: 420,
      draft: '420',
    });
    expect(resolveMarginOverrideCommit('-5', 420)).toEqual({
      action: 'ignored',
      value: 420,
      draft: '420',
    });
    expect(resolveMarginOverrideCommit('9999', 420)).toEqual({
      action: 'set',
      value: 2000,
      draft: '2000',
    });
    expect(resolveMarginOverrideCommit('', undefined)).toEqual({
      action: 'unchanged',
      value: undefined,
      draft: '',
    });

    // 420 -> 421 写入草稿，不触发后端同步。
    const edited = resolveMarginOverrideCommit('421', hydrated.style.primaryMarginV);
    expect(edited).toEqual({ action: 'set', value: 421, draft: '421' });
    if (edited.action !== 'set') return;
    saveAssSettingsSnapshot({
      activePreset: hydrated.activePreset,
      style: { ...hydrated.style, primaryMarginV: edited.value },
      lyric: hydrated.lyric,
      isDraft: true,
    });
    const afterEdit = loadAssSettingsSnapshot()!;
    expect(afterEdit.style.primaryMarginV).toBe(421);
    expect(afterEdit.style.secondaryMarginV).toBe(2000);
    expect(afterEdit.isDraft).toBe(true);
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();

    // 清空 secondaryMarginV=2000 -> 删除字段（undefined），回退自动计算。
    const cleared = resolveMarginOverrideCommit('', afterEdit.style.secondaryMarginV);
    expect(cleared).toEqual({ action: 'clear', value: undefined, draft: '' });
    if (cleared.action !== 'clear') return;
    const clearedStyle = { ...afterEdit.style };
    delete clearedStyle.secondaryMarginV;
    saveAssSettingsSnapshot({
      activePreset: afterEdit.activePreset,
      style: clearedStyle,
      lyric: afterEdit.lyric,
      isDraft: true,
    });
    const afterClear = loadAssSettingsSnapshot()!;
    expect(afterClear.style.secondaryMarginV).toBeUndefined();
    expect('secondaryMarginV' in afterClear.style).toBe(false);
    expect(afterClear.style.primaryMarginV).toBe(421);
  });

  it('traps Tab/Shift+Tab in modal focusables and restores trigger or fallback focus', () => {
    installWindow();
    const p1 = customPreset('p1', '方案 A', 40);
    saveAssSettingsSnapshot(
      {
        activePreset: 'p1',
        style: p1.style,
        lyric: defaultLyric(),
        customPresets: [p1],
        defaultPresetId: 'p1',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();
    bridgeMocks.recordPendingAssPresetDelta.mockClear();

    const createFocusable = (
      label: string,
      options?: { disabled?: boolean; isConnected?: boolean; hidden?: boolean },
    ) => {
      let focusCount = 0;
      return {
        label,
        disabled: options?.disabled ?? false,
        hidden: options?.hidden ?? false,
        isConnected: options?.isConnected ?? true,
        tabIndex: 0,
        get focusCount() {
          return focusCount;
        },
        focus() {
          focusCount += 1;
        },
        getAttribute: () => null,
        hasAttribute: () => false,
      };
    };
    const createContainer = (elements: unknown[]) => ({
      querySelectorAll: () => elements,
    });

    // Delete 弹窗：首控件（取消）Shift+Tab -> 末控件；末控件（确认删除）Tab -> 首控件。
    const cancel = createFocusable('取消');
    const confirmDelete = createFocusable('确认删除');
    const backgroundSaveAs = createFocusable('另存为新方案');
    const deleteContainer = createContainer([cancel, confirmDelete]);
    const onClose = vi.fn();
    const preventDefault = vi.fn();

    handlePresetModalKeyDown(
      { key: 'Tab', shiftKey: true, preventDefault },
      deleteContainer,
      cancel,
      onClose,
    );
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(confirmDelete.focusCount).toBe(1);
    expect(cancel.focusCount).toBe(0);
    expect(backgroundSaveAs.focusCount).toBe(0);

    handlePresetModalKeyDown(
      { key: 'Tab', shiftKey: false, preventDefault },
      deleteContainer,
      confirmDelete,
      onClose,
    );
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(cancel.focusCount).toBe(1);
    expect(confirmDelete.focusCount).toBe(1);
    expect(backgroundSaveAs.focusCount).toBe(0);

    // 禁用 / 隐藏控件不进入焦点列表。
    const disabledButton = createFocusable('禁用', { disabled: true });
    const hiddenInput = createFocusable('隐藏输入', { hidden: true });
    expect(
      collectModalFocusableElements(
        createContainer([cancel, disabledButton, hiddenInput, confirmDelete]),
      ),
    ).toEqual([cancel, confirmDelete]);

    // Rename 弹窗 Escape：取消且不写方案目录；关闭后焦点恢复触发按钮。
    const renameTrigger = createFocusable('重命名触发按钮');
    const fallbackButton = createFocusable('另存为新方案');
    const renameInput = createFocusable('方案名称');
    handlePresetModalKeyDown(
      { key: 'Escape', preventDefault },
      createContainer([renameInput]),
      renameInput,
      onClose,
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(loadAssSettingsSnapshot()?.customPresets?.map((preset) => preset.id)).toEqual(['p1']);
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();
    expect(bridgeMocks.recordPendingAssPresetDelta).not.toHaveBeenCalled();

    restorePresetModalFocus(renameTrigger, fallbackButton);
    expect(renameTrigger.focusCount).toBe(1);
    expect(fallbackButton.focusCount).toBe(0);

    const disabledTrigger = createFocusable('重命名', { disabled: true });
    restorePresetModalFocus(disabledTrigger, fallbackButton);
    expect(disabledTrigger.focusCount).toBe(0);
    expect(fallbackButton.focusCount).toBe(1);

    const disconnectedTrigger = createFocusable('重命名', { isConnected: false });
    restorePresetModalFocus(disconnectedTrigger, fallbackButton);
    expect(disconnectedTrigger.focusCount).toBe(0);
    expect(fallbackButton.focusCount).toBe(2);
  });
});

interface FakeListenerEntry {
  listener: (event: FakeDomEvent) => void;
  capture: boolean;
}

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, FakeListenerEntry[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index >= 0 ? (this.parentNode.childNodes[index + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index > 0 ? (this.parentNode.childNodes[index - 1] ?? null) : null;
  }

  get isConnected(): boolean {
    let current: FakeNode | null = this.parentNode;
    if (this.nodeType === 9) return true;
    while (current) {
      if (current.nodeType === 9) return true;
      current = current.parentNode;
    }
    return false;
  }

  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null);
  }

  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (child.nodeType === 11) {
      const items = [...child.childNodes];
      for (const item of items) this.insertBefore(item, refNode);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!refNode) {
      this.childNodes.push(child);
    } else {
      const index = this.childNodes.indexOf(refNode);
      if (index === -1) this.childNodes.push(child);
      else this.childNodes.splice(index, 0, child);
    }
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index !== -1) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(
    type: string,
    listener: ((event: FakeDomEvent) => void) | { handleEvent: (event: FakeDomEvent) => void } | null,
    options?: boolean | { capture?: boolean },
  ) {
    if (!listener) return;
    const fn = typeof listener === 'function' ? listener : (event: FakeDomEvent) => listener.handleEvent(event);
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ listener: fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    listener: ((event: FakeDomEvent) => void) | { handleEvent: (event: FakeDomEvent) => void } | null,
    options?: boolean | { capture?: boolean },
  ) {
    if (!listener) return;
    const fn = typeof listener === 'function' ? listener : (event: FakeDomEvent) => listener.handleEvent(event);
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => !(entry.listener === fn && entry.capture === capture)),
    );
  }

  invokeListeners(type: string, event: FakeDomEvent, capturePhase: boolean) {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.capture !== capturePhase) continue;
      event.currentTarget = this;
      entry.listener(event);
      if (event.stopped) break;
    }
  }

  dispatchEvent(event: FakeDomEvent): boolean {
    event.target = this;
    const path: FakeNode[] = [this];
    let cursor: FakeNode | null = this.parentNode;
    while (cursor) {
      path.push(cursor);
      cursor = cursor.parentNode;
    }
    for (let i = path.length - 1; i >= 0 && !event.stopped; i -= 1) {
      path[i].invokeListeners(event.type, event, true);
    }
    if (event.bubbles) {
      for (let i = 0; i < path.length && !event.stopped; i += 1) {
        path[i].invokeListeners(event.type, event, false);
      }
    } else if (!event.stopped) {
      this.invokeListeners(event.type, event, false);
    }
    return !event.defaultPrevented;
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(next: string) {
    while (this.childNodes.length > 0) {
      this.removeChild(this.childNodes[0]);
    }
    if (next.length > 0) {
      this.appendChild(this.ownerDocument.createTextNode(next));
    }
  }
}

class FakeTextNode extends FakeNode {
  private content: string;

  constructor(nodeType: number, nodeName: string, content: string, ownerDocument: FakeDocument) {
    super(nodeType, nodeName, ownerDocument);
    this.content = content;
  }

  get nodeValue(): string {
    return this.content;
  }

  set nodeValue(next: string) {
    this.content = String(next);
  }

  override get textContent(): string {
    return this.content;
  }

  override set textContent(next: string) {
    this.content = String(next);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, unknown> & {
    setProperty: (name: string, value: string) => void;
    removeProperty: (name: string) => void;
  } = {
    setProperty: () => {},
    removeProperty: () => {},
  };
  selected = false;
  defaultSelected = false;
  private _value = '';
  private _checked = false;
  private _disabled = false;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get value(): string {
    return this._value;
  }

  set value(next: string) {
    this._value = String(next ?? '');
  }

  get checked(): boolean {
    return this._checked;
  }

  set checked(next: boolean) {
    this._checked = Boolean(next);
  }

  get disabled(): boolean {
    return this._disabled;
  }

  set disabled(next: boolean) {
    this._disabled = Boolean(next);
    if (this._disabled) this.attributes.set('disabled', '');
    else this.attributes.delete('disabled');
  }

  get type(): string {
    return this.attributes.get('type') ?? '';
  }

  set type(next: string) {
    this.attributes.set('type', String(next));
  }

  get id(): string {
    return this.attributes.get('id') ?? '';
  }

  set id(next: string) {
    this.attributes.set('id', String(next));
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(next: string) {
    this.attributes.set('class', String(next));
  }

  setAttribute(name: string, value: string) {
    const key = name.toLowerCase();
    if (key === 'disabled') {
      this.disabled = true;
      return;
    }
    this.attributes.set(key, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  removeAttribute(name: string) {
    const key = name.toLowerCase();
    if (key === 'disabled') {
      this.disabled = false;
      return;
    }
    this.attributes.delete(key);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  set innerHTML(next: string) {
    if (next === '') this.textContent = '';
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 };
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesPresetSelector(child, selector)) results.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return results;
  }
}

class FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  key?: string;
  target: FakeNode | null = null;
  currentTarget: FakeNode | null = null;
  defaultPrevented = false;
  stopped = false;

  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean; key?: string } = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.key = init.key;
  }

  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation() {
    this.stopped = true;
  }

  stopImmediatePropagation() {
    this.stopped = true;
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  head: FakeElement;
  activeElement: FakeElement | null = null;
  defaultView: unknown = null;
  oninput: unknown = null;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(3, '#text', text, this);
  }

  createComment(text: string): FakeTextNode {
    return new FakeTextNode(8, '#comment', text, this);
  }

  createDocumentFragment(): FakeNode {
    return new FakeNode(11, '#document-fragment', this);
  }
}

function matchesPresetSelector(element: FakeElement, selector: string): boolean {
  return selector.split(',').some((raw) => {
    let part = raw.trim();
    if (!part) return false;
    const notMatches = [...part.matchAll(/:not\(\[([a-z0-9-]+)(?:="([^"]*)")?\]\)/gi)];
    for (const match of notMatches) {
      const attr = match[1].toLowerCase();
      const value = match[2];
      if (value === undefined) {
        if (element.hasAttribute(attr)) return false;
      } else if (element.getAttribute(attr) === value) {
        return false;
      }
    }
    part = part.replace(/:not\(\[[^\]]+\]\)/gi, '');
    const match = /^([a-z0-9-]*)(?:\[([a-z0-9-]+)(?:="([^"]*)")?\])?$/i.exec(part);
    if (!match) return false;
    const [, tag, attr, value] = match;
    if (tag && element.tagName !== tag.toUpperCase()) return false;
    if (attr) {
      const key = attr.toLowerCase();
      if (!element.hasAttribute(key)) return false;
      if (value !== undefined && element.getAttribute(key) !== value) return false;
    }
    return true;
  });
}

function collectPresetElements(
  root: FakeNode,
  predicate: (element: FakeElement) => boolean,
): FakeElement[] {
  const results: FakeElement[] = [];
  for (const child of root.childNodes) {
    if (child instanceof FakeElement) {
      if (predicate(child)) results.push(child);
      results.push(...collectPresetElements(child, predicate));
    }
  }
  return results;
}

function installPresetModalTestDom() {
  const doc = new FakeDocument();
  const windowListeners = new Map<string, Set<(event: FakeDomEvent) => void>>();
  const FakeIFrameElement = class {};
  const FakeShadowRoot = class {};
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    location: { protocol: 'http:' },
    localStorage: new MemoryStorage(),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLButtonElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    ShadowRoot: FakeShadowRoot,
    Node: FakeNode,
    Event: FakeDomEvent,
    KeyboardEvent: FakeDomEvent,
    addEventListener: (
      type: string,
      listener: ((event: FakeDomEvent) => void) | { handleEvent: (event: FakeDomEvent) => void } | null,
    ) => {
      if (!listener) return;
      const fn = typeof listener === 'function' ? listener : (event: FakeDomEvent) => listener.handleEvent(event);
      const set = windowListeners.get(type) ?? new Set<(event: FakeDomEvent) => void>();
      set.add(fn);
      windowListeners.set(type, set);
    },
    removeEventListener: (
      type: string,
      listener: ((event: FakeDomEvent) => void) | { handleEvent: (event: FakeDomEvent) => void } | null,
    ) => {
      if (!listener) return;
      const fn = typeof listener === 'function' ? listener : (event: FakeDomEvent) => listener.handleEvent(event);
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: FakeDomEvent) => {
      for (const listener of [...(windowListeners.get(event.type) ?? [])]) listener(event);
      return true;
    },
  };
  doc.defaultView = win;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', win.navigator);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('HTMLInputElement', FakeElement);
  vi.stubGlobal('HTMLButtonElement', FakeElement);
  vi.stubGlobal('HTMLSelectElement', FakeElement);
  vi.stubGlobal('HTMLIFrameElement', FakeIFrameElement);
  vi.stubGlobal('ShadowRoot', FakeShadowRoot);
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('Event', FakeDomEvent);
  vi.stubGlobal('KeyboardEvent', FakeDomEvent);

  const dispatchWindowEvent = (event: FakeDomEvent) => {
    for (const listener of [...(windowListeners.get(event.type) ?? [])]) listener(event);
  };
  return { doc, win, dispatchWindowEvent };
}

function PresetModalTestHarness() {
  const [activeCustomPreset, setActiveCustomPreset] = useState(true);
  const [dialog, setDialog] = useState<'saveAs' | 'rename' | 'delete' | null>(null);
  const [returnFocusTo, setReturnFocusTo] = useState<ModalFocusableElement | null>(null);
  const [saveAsButton, setSaveAsButton] = useState<HTMLButtonElement | null>(null);
  const saveAsButtonRef = useMemo(() => ({ current: saveAsButton }), [saveAsButton]);
  const setSaveAsButtonRef = useCallback((node: HTMLButtonElement | null) => {
    if (node) setSaveAsButton(node);
  }, []);

  const openDialog = (
    kind: 'saveAs' | 'rename' | 'delete',
    event: ReactMouseEvent<HTMLButtonElement>,
  ) => {
    if (kind !== 'saveAs' && !activeCustomPreset) return;
    setReturnFocusTo(resolvePresetDialogTriggerTarget(event));
    setDialog(kind);
  };

  return createElement(
    'div',
    null,
    createElement('button', { type: 'button' }, '其他控件'),
    createElement(
      'button',
      {
        type: 'button',
        ref: setSaveAsButtonRef,
        onClick: (event: ReactMouseEvent<HTMLButtonElement>) => openDialog('saveAs', event),
      },
      '另存为新方案',
    ),
    createElement(
      'button',
      {
        type: 'button',
        disabled: !activeCustomPreset,
        onClick: (event: ReactMouseEvent<HTMLButtonElement>) => openDialog('rename', event),
      },
      '重命名',
    ),
    createElement(
      'button',
      {
        type: 'button',
        disabled: !activeCustomPreset,
        onClick: (event: ReactMouseEvent<HTMLButtonElement>) => openDialog('delete', event),
      },
      '删除',
    ),
    dialog === 'saveAs'
      ? createElement(PresetModal, {
          title: '另存为新方案',
          onClose: () => setDialog(null),
          fallbackFocusRef: saveAsButtonRef,
          returnFocusTo,
          children: createElement(
            'form',
            {
              onSubmit: (event: { preventDefault: () => void }) => {
                event.preventDefault();
                setDialog(null);
              },
            },
            createElement('input', {
              id: 'save-as-preset-name',
              autoFocus: true,
              type: 'text',
            }),
            createElement('button', { type: 'button', onClick: () => setDialog(null) }, '取消'),
            createElement('button', { type: 'submit' }, '保存'),
          ),
        })
      : null,
    dialog === 'rename'
      ? createElement(PresetModal, {
          title: '重命名自定义方案',
          onClose: () => setDialog(null),
          fallbackFocusRef: saveAsButtonRef,
          returnFocusTo,
          children: createElement(
            'form',
            {
              onSubmit: (event: { preventDefault: () => void }) => {
                event.preventDefault();
                setDialog(null);
              },
            },
            createElement('input', {
              id: 'rename-preset-name',
              autoFocus: true,
              type: 'text',
            }),
            createElement('button', { type: 'button', onClick: () => setDialog(null) }, '取消'),
            createElement('button', { type: 'submit' }, '重命名'),
          ),
        })
      : null,
    dialog === 'delete'
      ? createElement(PresetModal, {
          title: '删除自定义方案',
          onClose: () => setDialog(null),
          fallbackFocusRef: saveAsButtonRef,
          returnFocusTo,
          children: [
            createElement('p', { key: 'message' }, '确定要删除自定义方案「方案 A」吗？此操作无法撤销。'),
            createElement(
              'button',
              { key: 'cancel', type: 'button', autoFocus: true, onClick: () => setDialog(null) },
              '取消',
            ),
            createElement(
              'button',
              {
                key: 'confirm',
                type: 'button',
                onClick: () => {
                  setActiveCustomPreset(false);
                  setDialog(null);
                },
              },
              '确认删除',
            ),
          ],
        })
      : null,
  );
}

async function mountPresetModalHarness() {
  const { doc, dispatchWindowEvent } = installPresetModalTestDom();
  const { createRoot } = await import('react-dom/client');
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  let root!: Root;
  await act(async () => {
    root = createRoot(container as unknown as Element);
    root.render(createElement(PresetModalTestHarness));
  });
  await act(async () => {
    await Promise.resolve();
  });

  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => {
      root.unmount();
    });
  };

  return {
    doc,
    container,
    unmount,
    findButton(label: string): FakeElement {
      const matches = collectPresetElements(
        container,
        (element) => element.tagName === 'BUTTON' && element.textContent.trim() === label,
      );
      if (matches.length === 0) throw new Error(`Button not found: ${label}`);
      return matches[0];
    },
    findButtonByTextContaining(label: string): FakeElement {
      const matches = collectPresetElements(
        container,
        (element) => element.tagName === 'BUTTON' && element.textContent.includes(label),
      );
      if (matches.length === 0) throw new Error(`Button containing text not found: ${label}`);
      return matches[0];
    },
    async click(element: FakeElement) {
      if (element.disabled) return;
      await act(async () => {
        element.dispatchEvent(new FakeDomEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
    },
    async pressEscape() {
      await act(async () => {
        dispatchWindowEvent(new FakeDomEvent('keydown', { key: 'Escape', cancelable: true }));
        await Promise.resolve();
      });
    },
  };
}

describe('PresetModal trigger focus restoration', () => {
  it('captures the clicked trigger even when pointer click does not move focus, and restores it on Escape', async () => {
    const harness = await mountPresetModalHarness();
    try {
      const unrelated = harness.findButton('其他控件');
      const renameTrigger = harness.findButton('重命名');
      unrelated.focus();
      expect(harness.doc.activeElement).toBe(unrelated);

      await harness.click(renameTrigger);
      expect(harness.doc.activeElement).not.toBe(unrelated);

      await harness.pressEscape();
      expect(harness.doc.activeElement).toBe(renameTrigger);
    } finally {
      await harness.unmount();
    }
  });

  it('focuses Cancel first in Delete modal and falls back to Save As after the disabled Delete trigger', async () => {
    const harness = await mountPresetModalHarness();
    try {
      const unrelated = harness.findButton('其他控件');
      const saveAsButton = harness.findButton('另存为新方案');
      const deleteTrigger = harness.findButton('删除');
      unrelated.focus();

      await harness.click(deleteTrigger);
      const cancelButton = harness.findButton('取消');
      expect(harness.doc.activeElement).toBe(cancelButton);

      const confirmDelete = harness.findButtonByTextContaining('确认删除');
      await harness.click(confirmDelete);
      expect(deleteTrigger.disabled).toBe(true);
      expect(harness.doc.activeElement).toBe(saveAsButton);
    } finally {
      await harness.unmount();
    }
  });
});

describe('ASS font selector grouping', () => {
  const font = (
    source: ServerFontItem['source'],
    langGroup: ServerFontItem['langGroup'],
    family: string,
    label: string = family,
  ): ServerFontItem => ({
    source,
    file: `${family}.ttf`,
    family,
    label,
    langGroup,
    format: 'ttf',
    size: 123,
    mtimeMs: 1,
    url: `/api/fonts/file?source=${source}&file=${encodeURIComponent(`${family}.ttf`)}`,
  });

  const fonts: ServerFontItem[] = [
    font('builtin', 'other', 'Open Sans SemiCondensed'),
    font('custom', 'zh', 'HarmonyOS Sans SC', '鸿蒙黑体'),
    font('builtin', 'zh', 'Noto Sans SC'),
    font('custom', 'other', 'Custom Latin'),
  ];

  it('orders non-empty groups with the preferred language first for zh and other editors', () => {
    const zhGroups = groupServerFontsForEditor(fonts, 'zh');
    expect(zhGroups.map((group) => group.label)).toEqual([
      '自定义 · 中文字体',
      '内置 · 中文字体',
      '自定义 · 外语字体',
      '内置 · 外语字体',
    ]);
    expect(zhGroups.map((group) => group.key)).toEqual([
      'custom:zh',
      'builtin:zh',
      'custom:other',
      'builtin:other',
    ]);
    expect(zhGroups[0].fonts.map((item) => item.family)).toEqual(['HarmonyOS Sans SC']);
    expect(zhGroups[3].fonts.map((item) => item.family)).toEqual(['Open Sans SemiCondensed']);

    const otherGroups = groupServerFontsForEditor(fonts, 'other');
    expect(otherGroups.map((group) => group.label)).toEqual([
      '自定义 · 外语字体',
      '内置 · 外语字体',
      '自定义 · 中文字体',
      '内置 · 中文字体',
    ]);
    expect(otherGroups.map((group) => group.key)).toEqual([
      'custom:other',
      'builtin:other',
      'custom:zh',
      'builtin:zh',
    ]);

    expect(groupServerFontsForEditor([fonts[2]], 'zh').map((group) => group.label)).toEqual([
      '内置 · 中文字体',
    ]);
  });

  it('keeps option value as family while display shows label — family', () => {
    const markup = renderToStaticMarkup(
      createElement(ServerFontOptions, { fonts: [fonts[1], fonts[2]] }),
    );
    expect(markup).toContain(
      '<option value="HarmonyOS Sans SC">鸿蒙黑体 — HarmonyOS Sans SC（TTF）</option>',
    );
    expect(markup).toContain('<option value="Noto Sans SC">Noto Sans SC（TTF）</option>');
    expect(markup).not.toContain('value="鸿蒙黑体"');
  });
});

describe('ASS font selector legacy langGroup compatibility', () => {
  const legacyFont = {
    source: 'custom',
    file: 'Legacy Sans.ttf',
    family: 'Legacy Sans',
    label: 'Legacy Sans',
    format: 'ttf',
    size: 100,
    mtimeMs: 1,
    url: '/api/fonts/file?source=custom&file=Legacy%20Sans.ttf',
  } as ServerFontItem;
  const unknownLangFont = {
    source: 'builtin',
    file: 'Japanese Sans.ttf',
    family: 'Japanese Sans',
    label: 'Japanese Sans',
    langGroup: 'ja' as unknown as ServerFontItem['langGroup'],
    format: 'ttf',
    size: 100,
    mtimeMs: 1,
    url: '/api/fonts/file?source=builtin&file=Japanese%20Sans.ttf',
  } as ServerFontItem;

  it('normalizes missing or unknown langGroup to other in both editors and renders options', () => {
    const irregularFonts = [legacyFont, unknownLangFont];
    for (const preferredLang of ['zh', 'other'] as const) {
      const groups = groupServerFontsForEditor(irregularFonts, preferredLang);
      const collected = groups.flatMap((group) => group.fonts);
      expect(collected).toHaveLength(2);
      expect(collected.map((item) => item.family).sort()).toEqual([
        'Japanese Sans',
        'Legacy Sans',
      ]);
      expect(groups.find((group) => group.fonts.includes(legacyFont))?.label).toBe(
        '自定义 · 外语字体',
      );
      expect(groups.find((group) => group.fonts.includes(unknownLangFont))?.label).toBe(
        '内置 · 外语字体',
      );
    }

    const styleZh = createDefaultAssConfig('default').style.zh;
    const markup = renderToStaticMarkup(
      createElement(LineStyleEditor, {
        sub: { ...styleZh, font: 'Legacy Sans' },
        serverFonts: irregularFonts,
        customFontDirs: [],
        preferredLang: 'zh' as const,
        onUpdate: () => {},
        onInvalidColor: () => {},
      }),
    );
    expect(markup).toMatch(
      /<select[^>]*aria-label="服务器字体"[^>]*>[\s\S]*<option value="Legacy Sans"[^>]*>Legacy Sans（TTF）<\/option>/,
    );
  });
});
