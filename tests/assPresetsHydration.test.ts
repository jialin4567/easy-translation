import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridgeMocks = vi.hoisted(() => ({
  syncAppPresetsToBackend: vi.fn(async () => undefined),
}));

vi.mock('@/lib/llm/desktopVaultBridge', () => ({
  syncAppPresetsToBackend: bridgeMocks.syncAppPresetsToBackend,
}));

import {
  ASS_PRESETS_SYNCED_EVENT,
  createDefaultAssConfig,
  hydrateAssPresetsFromBackend,
  loadAssSettingsSnapshot,
  saveAssSettingsSnapshot,
  validateCustomPresetName,
} from '@/modules/ass-converter/presets';
import { trimRustWhitespace } from '@/lib/tauri';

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

interface FakeWindow {
  localStorage: MemoryStorage;
  dispatchEvent: (event: Event) => boolean;
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
  ) => void;
}

function installWindow(): FakeWindow {
  const localStorage = new MemoryStorage();
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fakeWindow: FakeWindow = {
    localStorage,
    dispatchEvent: (event: Event) => {
      const registered = listeners.get(event.type);
      if (registered) {
        for (const listener of [...registered]) listener(event);
      }
      return true;
    },
    addEventListener: (type, listener) => {
      if (!listener) return;
      const fn =
        typeof listener === 'function'
          ? listener
          : (event: Event) => listener.handleEvent(event);
      const registered = listeners.get(type) ?? new Set<(event: Event) => void>();
      registered.add(fn);
      listeners.set(type, registered);
    },
    removeEventListener: (type, listener) => {
      if (!listener) return;
      const registered = listeners.get(type);
      if (!registered) return;
      const fn =
        typeof listener === 'function'
          ? listener
          : (event: Event) => listener.handleEvent(event);
      registered.delete(fn);
    },
  };
  vi.stubGlobal('window', fakeWindow);
  return fakeWindow;
}

const defaultStyle = () => createDefaultAssConfig('default').style;
const defaultLyric = () => createDefaultAssConfig('default').lyric;

beforeEach(() => {
  bridgeMocks.syncAppPresetsToBackend.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  bridgeMocks.syncAppPresetsToBackend.mockClear();
});

describe('ASS preset hydration & draft isolation', () => {
  it('keeps Rust-identical whitespace semantics and losslessly preserves authoritative p1/p2', () => {
    installWindow();
    expect(trimRustWhitespace('\uFEFFAlpha')).toBe('\uFEFFAlpha');

    const p1Style = { ...defaultStyle(), marginV: 40 };
    const p2Style = { ...defaultStyle(), marginV: 50 };
    const hydrated = hydrateAssPresetsFromBackend(
      [
        { id: 'p1', name: 'Alpha', style: p1Style },
        { id: 'p2', name: '\uFEFFAlpha', style: p2Style },
      ],
      'p1',
    );

    expect(hydrated?.customPresets?.map((preset) => preset.id)).toEqual(['p1', 'p2']);
    expect(hydrated?.customPresets?.map((preset) => preset.name)).toEqual([
      'Alpha',
      '\uFEFFAlpha',
    ]);
    expect(hydrated?.activePreset).toBe('p1');
    expect(hydrated?.style.marginV).toBe(40);

    const reloaded = loadAssSettingsSnapshot();
    expect(reloaded?.customPresets?.map((preset) => preset.id)).toEqual(['p1', 'p2']);
    expect(reloaded?.customPresets?.map((preset) => preset.name)).toEqual([
      'Alpha',
      '\uFEFFAlpha',
    ]);
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();

    // "\uFEFFAlpha" 与 "Alpha" 按 Rust trim 语义互不冲突。
    expect(
      validateCustomPresetName('\uFEFFAlpha', [
        { id: 'p1', name: 'Alpha', style: p1Style },
      ]),
    ).toBeNull();
  });

  it('updates clean named preset A and falls back to default when A is deleted via MCP', () => {
    const fakeWindow = installWindow();
    const observed: Array<{
      activePreset: string;
      marginV: number;
      isDraft: boolean;
    }> = [];
    fakeWindow.addEventListener(ASS_PRESETS_SYNCED_EVENT, () => {
      const snapshot = loadAssSettingsSnapshot();
      if (!snapshot) return;
      observed.push({
        activePreset: snapshot.activePreset,
        marginV: snapshot.style.marginV,
        isDraft: snapshot.isDraft === true,
      });
    });

    const styleA = { ...defaultStyle(), marginV: 40 };
    saveAssSettingsSnapshot(
      {
        activePreset: 'A',
        style: styleA,
        lyric: defaultLyric(),
        customPresets: [{ id: 'A', name: '方案 A', style: styleA }],
        defaultPresetId: 'A',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();

    const updated = hydrateAssPresetsFromBackend(
      [{ id: 'A', name: '方案 A', style: { ...defaultStyle(), marginV: 90 } }],
      'A',
    );
    expect(updated?.activePreset).toBe('A');
    expect(updated?.style.marginV).toBe(90);
    expect(updated?.isDraft).toBe(false);
    expect(observed[observed.length - 1]).toEqual({
      activePreset: 'A',
      marginV: 90,
      isDraft: false,
    });
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();

    const deleted = hydrateAssPresetsFromBackend([], null);
    expect(deleted?.activePreset).toBe('default');
    expect(deleted?.style.marginV).toBe(defaultStyle().marginV);
    expect(deleted?.customPresets).toEqual([]);
    expect(observed[observed.length - 1]).toEqual({
      activePreset: 'default',
      marginV: defaultStyle().marginV,
      isDraft: false,
    });
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();
  });

  it('keeps unsaved working draft untouched while storing backend custom preset intact', () => {
    const fakeWindow = installWindow();
    const observed: Array<{ marginV: number; isDraft: boolean }> = [];
    fakeWindow.addEventListener(ASS_PRESETS_SYNCED_EVENT, () => {
      const snapshot = loadAssSettingsSnapshot();
      if (!snapshot) return;
      observed.push({
        marginV: snapshot.style.marginV,
        isDraft: snapshot.isDraft === true,
      });
    });

    const savedStyle = { ...defaultStyle(), marginV: 50 };
    saveAssSettingsSnapshot(
      {
        activePreset: 'custom',
        style: savedStyle,
        lyric: defaultLyric(),
        customPresets: [{ id: 'custom', name: '自定义', style: savedStyle }],
        defaultPresetId: 'custom',
        isDraft: false,
      },
      { skipBackendSync: true, preserveExisting: false },
    );
    bridgeMocks.syncAppPresetsToBackend.mockClear();

    // 用户拖动滑块：仅保存本地草稿，不改写已保存 id='custom' 方案，也不触发后端同步。
    saveAssSettingsSnapshot({
      activePreset: 'custom',
      style: { ...defaultStyle(), marginV: 77 },
      lyric: defaultLyric(),
      isDraft: true,
    });
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();
    const afterDraftSave = loadAssSettingsSnapshot();
    expect(afterDraftSave?.style.marginV).toBe(77);
    expect(afterDraftSave?.isDraft).toBe(true);
    expect(
      afterDraftSave?.customPresets?.find((preset) => preset.id === 'custom')?.style.marginV,
    ).toBe(50);

    // 后端水合返回 id='custom' 且 marginV=33：草稿样式保持 77，目录更新为 33。
    const hydrated = hydrateAssPresetsFromBackend(
      [{ id: 'custom', name: '自定义', style: { ...defaultStyle(), marginV: 33 } }],
      'custom',
    );
    expect(hydrated?.style.marginV).toBe(77);
    expect(hydrated?.isDraft).toBe(true);
    expect(
      hydrated?.customPresets?.find((preset) => preset.id === 'custom')?.style.marginV,
    ).toBe(33);
    expect(observed[observed.length - 1]).toEqual({ marginV: 77, isDraft: true });
    expect(bridgeMocks.syncAppPresetsToBackend).not.toHaveBeenCalled();

    const reloaded = loadAssSettingsSnapshot();
    expect(reloaded?.style.marginV).toBe(77);
    expect(reloaded?.isDraft).toBe(true);
    expect(
      reloaded?.customPresets?.find((preset) => preset.id === 'custom')?.style.marginV,
    ).toBe(33);
  });
});
