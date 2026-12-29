import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MediaCapabilitiesInfo,
  PrepareVideoPlaybackRequest,
  PrepareVideoPlaybackResponse,
  VideoSource,
} from '@/modules/video-preview/ipc';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
}));

const dialogMocks = vi.hoisted(() => ({
  open: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
  isTauri: coreMocks.isTauri,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: dialogMocks.open,
}));

function enableTauri(enable: boolean): void {
  if (enable) {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
  } else {
    coreMocks.isTauri.mockReturnValue(false);
    vi.stubGlobal('__TAURI_INTERNALS__', undefined);
  }
}

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => (map.has(key) ? (map.get(key) as string) : null)),
    setItem: vi.fn((key: string, value: string) => {
      map.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      map.delete(key);
    }),
    clear: vi.fn(() => {
      map.clear();
    }),
    key: vi.fn((index: number) => Array.from(map.keys())[index] ?? null),
    get length() {
      return map.size;
    },
  };
}

async function loadStore(storage: ReturnType<typeof createMemoryStorage>) {
  vi.resetModules();
  vi.stubGlobal('localStorage', storage);
  const module = await import('@/modules/video-preview/store');
  return module;
}

beforeEach(() => {
  vi.clearAllMocks();
  enableTauri(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.resetModules();
});

describe('video-preview ipc', () => {
  it('toRealTimeMs handles direct and non-seekable sessions', async () => {
    const { toRealTimeMs } = await import('@/modules/video-preview/ipc');

    expect(toRealTimeMs(2.5, { seekable: true, streamStartMs: 9999 })).toBe(2500);
    expect(toRealTimeMs(2.5, { seekable: false, streamStartMs: 10_000 })).toBe(12_500);
    expect(
      toRealTimeMs(1, { seekable: false, streamStartMs: 3_000 }),
    ).toBe(4_000);
  });

  it('toRealTimeMs guards NaN, negative and null sessions', async () => {
    const { toRealTimeMs } = await import('@/modules/video-preview/ipc');

    expect(toRealTimeMs(Number.NaN, { seekable: true, streamStartMs: 0 })).toBe(0);
    expect(toRealTimeMs(Number.POSITIVE_INFINITY, { seekable: true, streamStartMs: 0 })).toBe(0);
    expect(toRealTimeMs(-5, { seekable: true, streamStartMs: 0 })).toBe(0);
    expect(toRealTimeMs(-5, { seekable: false, streamStartMs: 2_000 })).toBe(2_000);
    expect(toRealTimeMs(Number.NaN, { seekable: false, streamStartMs: 2_000 })).toBe(2_000);
    expect(
      toRealTimeMs(1, { seekable: false, streamStartMs: Number.NaN }),
    ).toBe(1000);
    expect(toRealTimeMs(1, null)).toBe(0);
  });

  it('parseMediaError parses MediaApiError objects, Error and strings safely', async () => {
    const { parseMediaError } = await import('@/modules/video-preview/ipc');

    expect(
      parseMediaError({
        status: 409,
        code: 'playback_superseded',
        message: '播放请求已被更新的请求覆盖',
      }),
    ).toEqual({ code: 'playback_superseded', message: '播放请求已被更新的请求覆盖' });

    expect(parseMediaError(new Error('探测失败'))).toEqual({
      code: 'unknown_error',
      message: '探测失败',
    });

    expect(parseMediaError('  网络异常  ')).toEqual({
      code: 'unknown_error',
      message: '网络异常',
    });

    expect(
      parseMediaError('{"status":422,"code":"ffmpeg_required","message":"缺少 FFmpeg"}'),
    ).toEqual({ code: 'ffmpeg_required', message: '缺少 FFmpeg' });

    expect(parseMediaError({ message: '只有消息' })).toEqual({
      code: 'unknown_error',
      message: '只有消息',
    });

    expect(parseMediaError(null)).toEqual({ code: 'unknown_error', message: '未知错误' });
    expect(parseMediaError('')).toEqual({ code: 'unknown_error', message: '未知错误' });
  });

  it('prepareVideoPlayback / stopVideoPlayback match IPC contract', async () => {
    enableTauri(true);
    const { prepareVideoPlayback, stopVideoPlayback } = await import(
      '@/modules/video-preview/ipc'
    );
    const response = {
      mediaId: 'm-1',
      url: 'http://127.0.0.1:12345/media/m-1',
      mode: 'direct' as const,
      seekable: true,
      streamStartMs: 0,
      durationMs: 60_000,
      width: 1920,
      height: 1080,
      codec: 'h264',
      audioCodec: 'aac',
      probedByFfprobe: true,
    };
    coreMocks.invoke.mockResolvedValueOnce(response);

    await expect(
      prepareVideoPlayback({ path: '/videos/demo.mp4', startMs: 1200 }),
    ).resolves.toEqual(response);
    expect(coreMocks.invoke).toHaveBeenCalledWith('prepare_video_playback', {
      req: { path: '/videos/demo.mp4', startMs: 1200 },
    });

    coreMocks.invoke.mockResolvedValueOnce(undefined);
    await expect(stopVideoPlayback()).resolves.toBeUndefined();
    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', { req: null });

    coreMocks.invoke.mockResolvedValueOnce(undefined);
    await expect(stopVideoPlayback({ mediaId: 'm-1' })).resolves.toBeUndefined();
    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'm-1' },
    });
  });

  it('probeMediaCapabilities normalizes snake_case and defaults outside Tauri', async () => {
    const { probeMediaCapabilities } = await import('@/modules/video-preview/ipc');

    await expect(probeMediaCapabilities()).resolves.toEqual({
      ffmpegAvailable: false,
      ffprobeAvailable: false,
      ffmpegPath: null,
      ffprobePath: null,
      remuxTranscodeSupported: false,
    });
    expect(coreMocks.invoke).not.toHaveBeenCalled();

    enableTauri(true);
    coreMocks.invoke.mockResolvedValueOnce({
      ffmpeg_available: true,
      ffprobe_available: true,
      ffmpeg_path: '/usr/bin/ffmpeg',
      ffprobe_path: null,
      remux_transcode_supported: true,
    });
    await expect(probeMediaCapabilities()).resolves.toEqual({
      ffmpegAvailable: true,
      ffprobeAvailable: true,
      ffmpegPath: '/usr/bin/ffmpeg',
      ffprobePath: null,
      remuxTranscodeSupported: true,
    } satisfies MediaCapabilitiesInfo);
    expect(coreMocks.invoke).toHaveBeenCalledWith('media_probe_capabilities', undefined);
  });

  it('pickLocalVideoFile opens video filter and extracts file name for / and \\', async () => {
    const { pickLocalVideoFile } = await import('@/modules/video-preview/ipc');

    await expect(pickLocalVideoFile()).resolves.toBeNull();
    expect(dialogMocks.open).not.toHaveBeenCalled();

    enableTauri(true);
    dialogMocks.open.mockResolvedValueOnce('/home/me/Videos/电影 demo.mp4');
    await expect(pickLocalVideoFile()).resolves.toEqual({
      kind: 'tauri',
      path: '/home/me/Videos/电影 demo.mp4',
      name: '电影 demo.mp4',
    } satisfies VideoSource);
    expect(dialogMocks.open).toHaveBeenCalledWith({
      multiple: false,
      directory: false,
      filters: [
        {
          name: '视频文件',
          extensions: [
            'mp4',
            'm4v',
            'mov',
            'webm',
            'mkv',
            'ts',
            'm2ts',
            'avi',
            'flv',
            'wmv',
          ],
        },
      ],
    });

    dialogMocks.open.mockResolvedValueOnce('C:\\Users\\me\\clip.mkv');
    await expect(pickLocalVideoFile()).resolves.toEqual({
      kind: 'tauri',
      path: 'C:\\Users\\me\\clip.mkv',
      name: 'clip.mkv',
    });

    dialogMocks.open.mockResolvedValueOnce(null);
    await expect(pickLocalVideoFile()).resolves.toBeNull();
  });
});

describe('useVideoPreviewStore', () => {
  const VIDEO_PREFS_STORAGE_KEY = 'subtitle_pipeline_video_prefs_v1';
  let restoreRevoke: (() => void) | null = null;

  function stubRevokeObjectURL() {
    const revoke = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    URL.revokeObjectURL = revoke;
    restoreRevoke = () => {
      if (descriptor) Object.defineProperty(URL, 'revokeObjectURL', descriptor);
      else
        delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
    };
    return revoke;
  }

  afterEach(() => {
    restoreRevoke?.();
    restoreRevoke = null;
  });

  it('loads persisted prefs with clamping and falls back on invalid storage', async () => {
    const storage = createMemoryStorage({
      [VIDEO_PREFS_STORAGE_KEY]: JSON.stringify({
        playbackRate: 99,
        volume: -3,
        muted: true,
      }),
    });
    const { useVideoPreviewStore } = await loadStore(storage);
    const state = useVideoPreviewStore.getState();
    expect(state.playbackRate).toBe(4);
    expect(state.volume).toBe(0);
    expect(state.muted).toBe(true);

    const badStorage = createMemoryStorage({ [VIDEO_PREFS_STORAGE_KEY]: '{not-json' });
    const badModule = await loadStore(badStorage);
    expect(badModule.useVideoPreviewStore.getState().playbackRate).toBe(1);
    expect(badModule.useVideoPreviewStore.getState().volume).toBe(1);
    expect(badModule.useVideoPreviewStore.getState().muted).toBe(false);
  });

  it('clamps playbackRate and volume on update and persists prefs', async () => {
    const storage = createMemoryStorage();
    const { useVideoPreviewStore } = await loadStore(storage);
    const store = useVideoPreviewStore.getState();

    store.setPlaybackRate(10);
    expect(useVideoPreviewStore.getState().playbackRate).toBe(4);
    store.setPlaybackRate(0.01);
    expect(useVideoPreviewStore.getState().playbackRate).toBe(0.25);
    store.setPlaybackRate(Number.NaN);
    expect(useVideoPreviewStore.getState().playbackRate).toBe(1);

    store.setVolume(2);
    expect(useVideoPreviewStore.getState().volume).toBe(1);
    store.setVolume(-1);
    expect(useVideoPreviewStore.getState().volume).toBe(0);
    store.setMuted(true);

    const persisted = JSON.parse(
      storage.setItem.mock.calls[storage.setItem.mock.calls.length - 1][1] as string,
    );
    expect(persisted).toEqual({ playbackRate: 1, volume: 0, muted: true });
    expect(storage.setItem).toHaveBeenLastCalledWith(
      VIDEO_PREFS_STORAGE_KEY,
      expect.any(String),
    );
  });

  it('resetPlayback keeps source, timeMs and user prefs', async () => {
    const storage = createMemoryStorage();
    const { useVideoPreviewStore } = await loadStore(storage);
    const store = useVideoPreviewStore.getState();

    const source: VideoSource = { kind: 'tauri', path: '/videos/a.mp4', name: 'a.mp4' };
    store.setVideoSource(source);
    store.setPlaybackRate(1.5);
    store.setVolume(0.4);
    store.setMuted(true);
    store.setPlaybackTimeMs(4321);
    store.setVideoDimensions(1920, 1080);
    store.setDurationMs(60_000);
    store.setPlaybackSession({
      mediaId: 'm-1',
      url: 'http://127.0.0.1/media/m-1',
      mode: 'direct',
      seekable: true,
      streamStartMs: 0,
      durationMs: 60_000,
      width: 1920,
      height: 1080,
      codec: 'h264',
      audioCodec: 'aac',
      probedByFfprobe: true,
    });
    store.setPlaybackLoading(true);
    store.setPlaybackError('boom');

    store.resetPlayback();
    const after = useVideoPreviewStore.getState();
    expect(after.isPlaying).toBe(false);
    expect(after.playbackSession).toBeNull();
    expect(after.playbackLoading).toBe(false);
    expect(after.playbackError).toBeNull();
    expect(after.source).toEqual(source);
    expect(after.timeMs).toBe(4321);
    expect(after.playbackRate).toBe(1.5);
    expect(after.volume).toBe(0.4);
    expect(after.muted).toBe(true);
  });

  it('setVideoSource increments activation, revokes old blob URL and resets playback metadata', async () => {
    const revokeMock = stubRevokeObjectURL();
    const storage = createMemoryStorage();
    const { useVideoPreviewStore } = await loadStore(storage);
    const store = useVideoPreviewStore.getState();

    store.setPlaybackRate(2);
    const first: VideoSource = {
      kind: 'web-blob',
      objectUrl: 'blob:first',
      name: 'first.mp4',
    };
    store.setVideoSource(first);
    const afterFirst = useVideoPreviewStore.getState();
    expect(afterFirst.videoActivationId).toBe(1);
    expect(afterFirst.source).toEqual(first);
    expect(revokeMock).not.toHaveBeenCalled();

    store.setPlaybackTimeMs(1500);
    store.setDurationMs(10_000);
    store.setVideoDimensions(1280, 720);
    store.setPlaybackSession({
      mediaId: 'web-blob-1',
      url: 'blob:first',
      mode: 'direct',
      seekable: true,
      streamStartMs: 0,
      durationMs: 10_000,
      width: 1280,
      height: 720,
      codec: '',
      audioCodec: null,
      probedByFfprobe: false,
    });
    store.setIsPlaying(true);

    const second: VideoSource = { kind: 'tauri', path: '/videos/b.mkv', name: 'b.mkv' };
    store.setVideoSource(second);
    const afterSecond = useVideoPreviewStore.getState();
    expect(revokeMock).toHaveBeenCalledTimes(1);
    expect(revokeMock).toHaveBeenCalledWith('blob:first');
    expect(afterSecond.videoActivationId).toBe(2);
    expect(afterSecond.source).toEqual(second);
    expect(afterSecond.timeMs).toBe(0);
    expect(afterSecond.durationMs).toBe(0);
    expect(afterSecond.videoWidth).toBe(0);
    expect(afterSecond.videoHeight).toBe(0);
    expect(afterSecond.playbackSession).toBeNull();
    expect(afterSecond.isPlaying).toBe(false);
    expect(afterSecond.playbackRate).toBe(2);
  });

  it('clearVideoSource revokes blob URL and clears source metadata while keeping prefs', async () => {
    const revokeMock = stubRevokeObjectURL();
    const storage = createMemoryStorage();
    const { useVideoPreviewStore } = await loadStore(storage);
    const store = useVideoPreviewStore.getState();

    const blob: VideoSource = {
      kind: 'web-blob',
      objectUrl: 'blob:temp',
      name: 'temp.mp4',
    };
    store.setVolume(0.5);
    store.setVideoSource(blob);
    const activationBeforeClear = useVideoPreviewStore.getState().videoActivationId;
    store.setPlaybackTimeMs(900);
    store.setDurationMs(5000);
    store.setVideoDimensions(640, 360);
    store.setPlaybackError('oops');

    store.clearVideoSource();
    const after = useVideoPreviewStore.getState();
    expect(revokeMock).toHaveBeenCalledWith('blob:temp');
    expect(after.source).toBeNull();
    expect(after.videoActivationId).toBe(activationBeforeClear + 1);
    expect(after.timeMs).toBe(0);
    expect(after.durationMs).toBe(0);
    expect(after.videoWidth).toBe(0);
    expect(after.videoHeight).toBe(0);
    expect(after.playbackError).toBeNull();
    expect(after.volume).toBe(0.5);

    store.clearVideoSource();
    expect(revokeMock).toHaveBeenCalledTimes(1);
  });

  it('setPlaybackTimeMs only updates timeMs with defensive sanitization', async () => {
    const storage = createMemoryStorage();
    const { useVideoPreviewStore } = await loadStore(storage);
    const store = useVideoPreviewStore.getState();
    const source: VideoSource = { kind: 'tauri', path: '/v.mp4', name: 'v.mp4' };
    store.setVideoSource(source);
    store.setDurationMs(5000);

    store.setPlaybackTimeMs(1234);
    expect(useVideoPreviewStore.getState().timeMs).toBe(1234);
    expect(useVideoPreviewStore.getState().durationMs).toBe(5000);
    expect(useVideoPreviewStore.getState().source).toEqual(source);

    store.setPlaybackTimeMs(Number.NaN);
    expect(useVideoPreviewStore.getState().timeMs).toBe(0);
    store.setPlaybackTimeMs(-100);
    expect(useVideoPreviewStore.getState().timeMs).toBe(0);
  });
});

interface FakeDomTextNode {
  nodeType: number;
  nodeValue: string;
  textContent: string;
  ownerDocument: FakeDomDocument | null;
  parentNode: FakeDomElement | null;
}

interface FakeDomElement {
  nodeType: number;
  nodeName: string;
  tagName: string;
  namespaceURI: string;
  ownerDocument: FakeDomDocument | null;
  style: Record<string, string>;
  attributes: Map<string, string>;
  childNodes: FakeDomElement[];
  children: FakeDomElement[];
  parentNode: FakeDomElement | null;
  appendChild(child: FakeDomElement): FakeDomElement;
  removeChild(child: FakeDomElement): FakeDomElement;
  insertBefore(child: FakeDomElement, reference: FakeDomElement | null): FakeDomElement;
  readonly firstChild: FakeDomElement | null;
  readonly lastChild: FakeDomElement | null;
  textContent: string;
  addEventListener(): void;
  removeEventListener(): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  contains(): boolean;
  compareDocumentPosition(): number;
}

interface FakeDomDocument {
  nodeType: number;
  documentElement: FakeDomElement;
  head: FakeDomElement;
  body: FakeDomElement;
  defaultView: FakeDomWindow | null;
  createElement(tag: string): FakeDomElement;
  createElementNS(namespace: string, tag: string): FakeDomElement;
  createTextNode(text: string): FakeDomTextNode;
  createComment(text: string): FakeDomTextNode;
  getElementById(id: string): null;
  querySelector(selector: string): null;
  addEventListener(): void;
  removeEventListener(): void;
  implementation: { createHTMLDocument(): FakeDomDocument };
}

interface FakeDomWindow {
  document: FakeDomDocument;
  navigator: { userAgent: string };
  addEventListener(): void;
  removeEventListener(): void;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  performance: { now(): number };
  HTMLIFrameElement: new () => object;
  Element: new () => object;
  Node: new () => object;
  HTMLElement: new () => object;
  Event: new (type: string) => object;
  requestAnimationFrame: (callback: (time: number) => void) => number;
  cancelAnimationFrame: (id: number) => void;
}

function createFakeElement(tag: string): FakeDomElement {
  const attributes = new Map<string, string>();
  const element: FakeDomElement = {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    tagName: tag.toUpperCase(),
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: null,
    style: {},
    attributes,
    childNodes: [],
    children: [],
    parentNode: null,
    appendChild(child) {
      element.childNodes.push(child);
      element.children.push(child);
      child.parentNode = element;
      return child;
    },
    removeChild(child) {
      element.childNodes = element.childNodes.filter((node) => node !== child);
      element.children = element.children.filter((node) => node !== child);
      child.parentNode = null;
      return child;
    },
    insertBefore(child, reference) {
      const index = reference ? element.childNodes.indexOf(reference) : -1;
      if (index >= 0) {
        element.childNodes.splice(index, 0, child);
        element.children.splice(index, 0, child);
      } else {
        element.childNodes.push(child);
        element.children.push(child);
      }
      child.parentNode = element;
      return child;
    },
    get firstChild() {
      return element.childNodes[0] ?? null;
    },
    get lastChild() {
      return element.childNodes[element.childNodes.length - 1] ?? null;
    },
    textContent: '',
    addEventListener() {},
    removeEventListener() {},
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.has(name) ? (attributes.get(name) as string) : null;
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    hasAttribute(name) {
      return attributes.has(name);
    },
    contains() {
      return false;
    },
    compareDocumentPosition() {
      return 0;
    },
  };
  return element;
}

function installFakeDom(): () => void {
  const doc: FakeDomDocument = {
    nodeType: 9,
    documentElement: createFakeElement('html'),
    head: createFakeElement('head'),
    body: createFakeElement('body'),
    defaultView: null,
    createElement(tag) {
      const element = createFakeElement(tag);
      element.ownerDocument = doc;
      return element;
    },
    createElementNS(_namespace, tag) {
      const element = createFakeElement(tag);
      element.ownerDocument = doc;
      return element;
    },
    createTextNode(text) {
      return {
        nodeType: 3,
        nodeValue: text,
        textContent: text,
        ownerDocument: doc,
        parentNode: null,
      };
    },
    createComment(text) {
      return {
        nodeType: 8,
        nodeValue: text,
        textContent: text,
        ownerDocument: doc,
        parentNode: null,
      };
    },
    getElementById() {
      return null;
    },
    querySelector() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    implementation: {
      createHTMLDocument() {
        return doc;
      },
    },
  };
  doc.documentElement.ownerDocument = doc;
  doc.head.ownerDocument = doc;
  doc.body.ownerDocument = doc;
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  class FakeEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  }
  class FakeNode {}
  class FakeElement {}
  class FakeHTMLElement {}
  const win: FakeDomWindow = {
    document: doc,
    navigator: { userAgent: 'node' },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    performance: { now: () => Date.now() },
    HTMLIFrameElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    HTMLElement: FakeHTMLElement,
    Event: FakeEvent,
    requestAnimationFrame: (callback) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  doc.defaultView = win;

  const values: Array<[string, unknown]> = [
    ['document', doc],
    ['window', win],
    ['navigator', win.navigator],
    ['Node', FakeNode],
    ['Element', FakeElement],
    ['HTMLElement', FakeHTMLElement],
    ['HTMLIFrameElement', FakeElement],
    ['Event', FakeEvent],
    ['requestAnimationFrame', win.requestAnimationFrame],
    ['cancelAnimationFrame', win.cancelAnimationFrame],
    ['IS_REACT_ACT_ENVIRONMENT', true],
  ];
  const saved = values.map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
    return { key, descriptor };
  });
  return () => {
    for (const { key, descriptor } of saved.reverse()) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}

interface FakeVideo {
  currentTime: number;
  duration: number;
  readyState: number;
  paused: boolean;
  videoWidth: number;
  videoHeight: number;
  playbackRate: number;
  volume: number;
  muted: boolean;
  src: string;
  currentSrc: string;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  load: ReturnType<typeof vi.fn>;
  hasAttribute: ReturnType<typeof vi.fn>;
  getAttribute: ReturnType<typeof vi.fn>;
  setAttribute: ReturnType<typeof vi.fn>;
  removeAttribute: ReturnType<typeof vi.fn>;
}

function createFakeVideo(): FakeVideo {
  const attributes = new Map<string, string>();
  let src = '';
  let currentSrc = '';
  const video: FakeVideo = {
    currentTime: 0,
    duration: Number.NaN,
    readyState: 0,
    paused: true,
    videoWidth: 0,
    videoHeight: 0,
    playbackRate: 1,
    volume: 1,
    muted: false,
    get src() {
      return src;
    },
    set src(value: string) {
      src = value;
      attributes.set('src', value);
      currentSrc = value;
    },
    get currentSrc() {
      return currentSrc;
    },
    set currentSrc(value: string) {
      currentSrc = value;
    },
    play: vi.fn(async () => {
      video.paused = false;
    }),
    pause: vi.fn(() => {
      video.paused = true;
    }),
    load: vi.fn(),
    hasAttribute: vi.fn((name: string) => attributes.has(name)),
    getAttribute: vi.fn((name: string) => attributes.get(name) ?? null),
    setAttribute: vi.fn((name: string, value: string) => {
      attributes.set(name, String(value));
    }),
    removeAttribute: vi.fn((name: string) => {
      attributes.delete(name);
      if (name === 'src') {
        src = '';
        currentSrc = '';
      }
    }),
  };
  return video;
}

interface PrepareCall {
  request: PrepareVideoPlaybackRequest;
  resolve: (value: PrepareVideoPlaybackResponse) => void;
  reject: (reason?: unknown) => void;
}

function installPrepareMock(): PrepareCall[] {
  const calls: PrepareCall[] = [];
  coreMocks.invoke.mockImplementation((command: unknown, args?: unknown) => {
    if (command === 'prepare_video_playback') {
      const request = (args as { req: PrepareVideoPlaybackRequest }).req;
      let resolveCall!: (value: PrepareVideoPlaybackResponse) => void;
      let rejectCall!: (reason?: unknown) => void;
      const promise = new Promise<PrepareVideoPlaybackResponse>((resolve, reject) => {
        resolveCall = resolve;
        rejectCall = reject;
      });
      calls.push({ request, resolve: resolveCall, reject: rejectCall });
      return promise;
    }
    return Promise.resolve();
  });
  return calls;
}

function createMediaResponse(
  overrides: Partial<PrepareVideoPlaybackResponse> = {},
): PrepareVideoPlaybackResponse {
  return {
    mediaId: 'media-default',
    url: 'http://127.0.0.1/media/default',
    mode: 'remux',
    seekable: false,
    streamStartMs: 0,
    durationMs: 60_000,
    width: 1920,
    height: 1080,
    codec: 'h264',
    audioCodec: 'aac',
    probedByFfprobe: true,
    ...overrides,
  };
}

type PlaybackApi = ReturnType<
  typeof import('@/modules/video-preview/useVideoPlayback').useVideoPlayback
>;

const activeHarnesses: Array<() => Promise<void>> = [];

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve();
  }
}

async function mountPlayback(options: {
  source: VideoSource;
  timeMs?: number;
  strictMode?: boolean;
}) {
  const React = await import('react');
  const ReactDomClient = await import('react-dom/client');
  const storeModule = await import('@/modules/video-preview/store');
  const playbackModule = await import('@/modules/video-preview/useVideoPlayback');
  const useVideoPreviewStore = storeModule.useVideoPreviewStore;

  useVideoPreviewStore.getState().setVideoSource(options.source);
  if (options.timeMs && options.timeMs > 0) {
    useVideoPreviewStore.getState().setPlaybackTimeMs(options.timeMs);
  }

  const video = createFakeVideo();
  const videoRef = { current: video as unknown as HTMLVideoElement };
  let latestApi: PlaybackApi | null = null;

  function HookHost() {
    const api = playbackModule.useVideoPlayback({
      videoRef,
      enabledShortcuts: false,
    });
    latestApi = api;
    return null;
  }

  const container = document.createElement('div');
  const root = ReactDomClient.createRoot(container);
  await React.act(async () => {
    root.render(
      options.strictMode
        ? React.createElement(React.StrictMode, null, React.createElement(HookHost))
        : React.createElement(HookHost),
    );
  });

  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await React.act(async () => {
      root.unmount();
    });
    const index = activeHarnesses.indexOf(unmount);
    if (index >= 0) activeHarnesses.splice(index, 1);
  };
  activeHarnesses.push(unmount);

  return {
    video,
    videoRef,
    store: useVideoPreviewStore,
    api: () => {
      if (!latestApi) throw new Error('useVideoPlayback 尚未挂载');
      return latestApi;
    },
    unmount,
  };
}

async function startPendingAction(
  action: () => Promise<void>,
): Promise<{ pending: Promise<void> }> {
  const React = await import('react');
  let pending!: Promise<void>;
  await React.act(async () => {
    pending = action();
    await flushMicrotasks();
  });
  return { pending };
}

async function settlePrepare(
  call: PrepareCall,
  response: PrepareVideoPlaybackResponse,
  pending?: Promise<void>,
): Promise<void> {
  const React = await import('react');
  await React.act(async () => {
    call.resolve(response);
    await flushMicrotasks();
    if (pending) await pending;
  });
  await React.act(async () => {
    await flushMicrotasks();
  });
}

const TAURI_SOURCE: VideoSource = {
  kind: 'tauri',
  path: '/videos/demo.mkv',
  name: 'demo.mkv',
};

describe('useVideoPlayback race conditions', () => {
  let restoreDom: (() => void) | null = null;

  beforeEach(() => {
    restoreDom = installFakeDom();
  });

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      const unmount = activeHarnesses.pop();
      if (unmount) await unmount();
    }
    restoreDom?.();
    restoreDom = null;
  });

  it('R1: pause invalidates a pending playback prepare when no session exists', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'probe-remux',
        url: 'http://127.0.0.1/media/probe-remux',
      }),
    );
    expect(store.getState().playbackSession).toBeNull();
    expect(store.getState().lastDetectedMode).toBe('remux');

    coreMocks.invoke.mockClear();
    const playCallsBefore = video.play.mock.calls.length;
    const { pending: togglePromise } = await startPendingAction(() => api().togglePlay());
    expect(calls).toHaveLength(2);
    expect(calls[1].request.startMs).toBe(0);
    expect(store.getState().playbackLoading).toBe(true);

    await import('react').then((React) =>
      React.act(async () => {
        api().pause();
        await Promise.resolve();
      }),
    );
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().playbackLoading).toBe(false);

    await settlePrepare(
      calls[1],
      createMediaResponse({
        mediaId: 'stale-play',
        url: 'http://127.0.0.1/media/stale-play',
      }),
      togglePromise,
    );

    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'stale-play' },
    });
    expect(store.getState().playbackSession).toBeNull();
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().playbackLoading).toBe(false);
    expect(video.play).toHaveBeenCalledTimes(playCallsBefore);
  });

  it('R1: seek during a pending prepare cancels the stale target instead of adopting it', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'probe-remux',
        url: 'http://127.0.0.1/media/probe-remux',
      }),
    );

    coreMocks.invoke.mockClear();
    const playCallsBefore = video.play.mock.calls.length;
    const { pending: togglePromise } = await startPendingAction(() => api().togglePlay());
    expect(calls).toHaveLength(2);
    expect(calls[1].request.startMs).toBe(0);

    const React = await import('react');
    await React.act(async () => {
      await api().seekToMs(20_000);
    });
    expect(store.getState().timeMs).toBe(20_000);
    expect(store.getState().playbackLoading).toBe(false);

    await settlePrepare(
      calls[1],
      createMediaResponse({
        mediaId: 'stale-zero',
        url: 'http://127.0.0.1/media/stale-zero',
        streamStartMs: 0,
      }),
      togglePromise,
    );

    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'stale-zero' },
    });
    expect(store.getState().playbackSession).toBeNull();
    expect(store.getState().timeMs).toBe(20_000);
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().playbackLoading).toBe(false);
    expect(video.play).toHaveBeenCalledTimes(playCallsBefore);
  });

  it('R2: old stream ended/timeupdate cannot cancel a replacement stream', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'probe-remux',
        url: 'http://127.0.0.1/media/probe-remux',
      }),
    );

    const { pending: togglePromise } = await startPendingAction(() => api().togglePlay());
    expect(calls).toHaveLength(2);
    const oldResponse = createMediaResponse({
      mediaId: 'old-remux',
      url: 'http://127.0.0.1/media/old-remux',
      streamStartMs: 0,
    });
    await settlePrepare(calls[1], oldResponse, togglePromise);
    expect(store.getState().playbackSession?.mediaId).toBe('old-remux');
    expect(store.getState().isPlaying).toBe(true);

    video.currentTime = 2;
    video.paused = false;
    coreMocks.invoke.mockClear();
    const playCallsBefore = video.play.mock.calls.length;
    const { pending: seekPromise } = await startPendingAction(() => api().seekToMs(20_000));
    expect(calls).toHaveLength(3);
    expect(calls[2].request.startMs).toBe(20_000);
    expect(store.getState().timeMs).toBe(20_000);
    expect(store.getState().playbackSession?.mediaId).toBe('old-remux');

    const React = await import('react');
    await React.act(async () => {
      api().onEnded();
      api().onTimeUpdate();
      await Promise.resolve();
    });
    expect(store.getState().timeMs).toBe(20_000);
    expect(store.getState().playbackSession?.mediaId).toBe('old-remux');
    expect(store.getState().playbackLoading).toBe(true);
    expect(calls).toHaveLength(3);

    const newResponse = createMediaResponse({
      mediaId: 'new-remux',
      url: 'http://127.0.0.1/media/new-remux',
      streamStartMs: 20_000,
    });
    await settlePrepare(calls[2], newResponse, seekPromise);

    expect(store.getState().playbackSession).toEqual(newResponse);
    expect(store.getState().timeMs).toBe(20_000);
    expect(store.getState().playbackLoading).toBe(false);
    expect(store.getState().isPlaying).toBe(true);
    expect(video.play.mock.calls.length).toBe(playCallsBefore + 1);
    expect(coreMocks.invoke).not.toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'new-remux' },
    });
  });

  it('R3: direct response accepted by startStream restores real seek target on metadata', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({
      source: TAURI_SOURCE,
      timeMs: 25_000,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].request.startMs).toBe(25_000);

    const { pending: togglePromise } = await startPendingAction(() => api().togglePlay());
    expect(calls).toHaveLength(2);
    expect(calls[1].request.startMs).toBe(25_000);

    await settlePrepare(
      calls[1],
      createMediaResponse({
        mediaId: 'direct-play',
        url: 'http://127.0.0.1/media/direct-play',
        mode: 'direct',
        seekable: true,
        streamStartMs: 0,
      }),
      togglePromise,
    );
    expect(store.getState().playbackSession?.mediaId).toBe('direct-play');
    expect(store.getState().isPlaying).toBe(true);

    video.readyState = 1;
    video.duration = 60;
    const React = await import('react');
    await React.act(async () => {
      api().onLoadedMetadata();
      await Promise.resolve();
    });

    expect(video.currentTime).toBe(25);
    expect(store.getState().durationMs).toBe(60_000);
    expect(store.getState().isPlaying).toBe(true);
    expect(video.play).toHaveBeenCalled();
  });

  it('R4: non-seekable metadata keeps backend total duration', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'probe-remux',
        url: 'http://127.0.0.1/media/probe-remux',
        durationMs: 60_000,
      }),
    );
    const React = await import('react');
    await React.act(async () => {
      await api().seekToMs(20_000);
    });
    const { pending: togglePromise } = await startPendingAction(() => api().togglePlay());
    expect(calls).toHaveLength(2);
    expect(calls[1].request.startMs).toBe(20_000);

    await settlePrepare(
      calls[1],
      createMediaResponse({
        mediaId: 'r4-remux',
        url: 'http://127.0.0.1/media/r4-remux',
        seekable: false,
        streamStartMs: 20_000,
        durationMs: 60_000,
      }),
      togglePromise,
    );
    expect(store.getState().durationMs).toBe(60_000);

    video.readyState = 1;
    video.duration = 40;
    await React.act(async () => {
      api().onLoadedMetadata();
      await Promise.resolve();
    });
    expect(store.getState().durationMs).toBe(60_000);
  });

  it('R4: web-blob metadata fills missing duration', async () => {
    installPrepareMock();
    const { api, store, video } = await mountPlayback({
      source: { kind: 'web-blob', objectUrl: 'blob:demo', name: 'demo.mp4' },
    });
    expect(store.getState().playbackSession?.seekable).toBe(true);
    expect(store.getState().durationMs).toBe(0);

    video.readyState = 1;
    video.duration = 40;
    const React = await import('react');
    await React.act(async () => {
      api().onLoadedMetadata();
      await Promise.resolve();
    });
    expect(store.getState().durationMs).toBe(40_000);
  });

  it('R4: direct metadata fills missing duration', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'direct-probe',
        url: 'http://127.0.0.1/media/direct-probe',
        mode: 'direct',
        seekable: true,
        streamStartMs: 0,
        durationMs: 0,
      }),
    );
    expect(store.getState().playbackSession?.mediaId).toBe('direct-probe');
    expect(store.getState().durationMs).toBe(0);

    video.readyState = 1;
    video.duration = 40;
    const React = await import('react');
    await React.act(async () => {
      api().onLoadedMetadata();
      await Promise.resolve();
    });
    expect(store.getState().durationMs).toBe(40_000);
  });

  it('R1: seek during a pending fallback cancels the stale fallback response', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'direct-fail',
        url: 'http://127.0.0.1/media/direct-fail',
        mode: 'direct',
        seekable: true,
        streamStartMs: 0,
      }),
    );
    expect(store.getState().playbackSession?.mediaId).toBe('direct-fail');
    expect(store.getState().lastDetectedMode).toBe('direct');

    video.play.mockRejectedValueOnce(new Error('play failed'));
    const { pending: playPromise } = await startPendingAction(() => api().togglePlay());
    expect(calls).toHaveLength(2);
    expect(calls[1].request.startMs).toBe(0);
    expect(calls[1].request.forceTranscode).toBe(true);
    expect(store.getState().playbackSession).toBeNull();
    expect(store.getState().playbackLoading).toBe(true);
    expect(store.getState().lastDetectedMode).toBe('direct');

    const React = await import('react');
    await React.act(async () => {
      await api().seekToMs(20_000);
    });
    expect(store.getState().timeMs).toBe(20_000);
    expect(store.getState().playbackLoading).toBe(false);
    const playCallsBeforeOldResponse = video.play.mock.calls.length;

    coreMocks.invoke.mockClear();
    await settlePrepare(
      calls[1],
      createMediaResponse({
        mediaId: 'fallback-old',
        url: 'http://127.0.0.1/media/fallback-old',
        mode: 'transcode',
        seekable: false,
        streamStartMs: 0,
      }),
      playPromise,
    );

    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'fallback-old' },
    });
    expect(store.getState().playbackSession).toBeNull();
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().playbackLoading).toBe(false);
    expect(store.getState().timeMs).toBe(20_000);
    expect(video.play).toHaveBeenCalledTimes(playCallsBeforeOldResponse);
  });

  it('R1: seek then new playback during fallback only accepts the new target response', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'direct-fail',
        url: 'http://127.0.0.1/media/direct-fail',
        mode: 'direct',
        seekable: true,
        streamStartMs: 0,
      }),
    );

    video.play.mockRejectedValueOnce(new Error('play failed'));
    const { pending: failedPlayPromise } = await startPendingAction(() => api().togglePlay());
    expect(calls).toHaveLength(2);
    expect(calls[1].request.forceTranscode).toBe(true);

    const React = await import('react');
    await React.act(async () => {
      await api().seekToMs(20_000);
    });
    expect(store.getState().timeMs).toBe(20_000);
    expect(store.getState().playbackLoading).toBe(false);

    const playCallsBeforeNewPlayback = video.play.mock.calls.length;
    const { pending: newPlayPromise } = await startPendingAction(() => api().togglePlay());
    expect(calls).toHaveLength(3);
    expect(calls[2].request.startMs).toBe(20_000);
    expect(calls[2].request.forceTranscode).toBe(true);
    expect(store.getState().playbackSession).toBeNull();
    expect(store.getState().playbackLoading).toBe(true);

    coreMocks.invoke.mockClear();
    const oldResponse = createMediaResponse({
      mediaId: 'fallback-old',
      url: 'http://127.0.0.1/media/fallback-old',
      mode: 'transcode',
      seekable: false,
      streamStartMs: 0,
    });
    await React.act(async () => {
      calls[1].resolve(oldResponse);
      await flushMicrotasks();
      await failedPlayPromise;
    });
    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'fallback-old' },
    });
    expect(store.getState().playbackSession).toBeNull();
    expect(store.getState().playbackLoading).toBe(true);
    expect(video.play).toHaveBeenCalledTimes(playCallsBeforeNewPlayback);

    const newResponse = createMediaResponse({
      mediaId: 'fallback-new',
      url: 'http://127.0.0.1/media/fallback-new',
      mode: 'transcode',
      seekable: false,
      streamStartMs: 20_000,
    });
    await settlePrepare(calls[2], newResponse, newPlayPromise);

    expect(store.getState().playbackSession).toEqual(newResponse);
    expect(store.getState().timeMs).toBe(20_000);
    expect(store.getState().playbackLoading).toBe(false);
    expect(store.getState().isPlaying).toBe(true);
    expect(video.play).toHaveBeenCalledTimes(playCallsBeforeNewPlayback + 1);
    expect(coreMocks.invoke).not.toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'fallback-new' },
    });
  });

  it('StrictMode setup -> cleanup -> setup only accepts the live probe session', async () => {
    const calls = installPrepareMock();
    const { store, video, unmount } = await mountPlayback({
      source: TAURI_SOURCE,
      strictMode: true,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].request.startMs).toBe(0);
    expect(calls[1].request.startMs).toBe(0);

    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'strict-stale',
        url: 'http://127.0.0.1/media/strict-stale',
        mode: 'direct',
        seekable: true,
        streamStartMs: 0,
      }),
    );
    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'strict-stale' },
    });
    expect(store.getState().playbackSession).toBeNull();

    const liveResponse = createMediaResponse({
      mediaId: 'strict-live',
      url: 'http://127.0.0.1/media/strict-live',
      mode: 'direct',
      seekable: true,
      streamStartMs: 0,
    });
    await settlePrepare(calls[1], liveResponse);
    expect(store.getState().playbackSession).toEqual(liveResponse);
    expect(store.getState().playbackLoading).toBe(false);

    await unmount();
    expect(store.getState().playbackSession).toBeNull();
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().playbackLoading).toBe(false);
    expect(video.pause).toHaveBeenCalled();
  });
});

describe('video-preview seekControl helpers', () => {
  it('clampSeekMs handles non-finite, negative, duration and rounding', async () => {
    const { clampSeekMs } = await import('@/modules/video-preview/seekControl');

    expect(clampSeekMs(Number.NaN, 60_000)).toBe(0);
    expect(clampSeekMs(Number.POSITIVE_INFINITY, 60_000)).toBe(0);
    expect(clampSeekMs(-10, 60_000)).toBe(0);
    expect(clampSeekMs(0, 60_000)).toBe(0);
    expect(clampSeekMs(12_345, 60_000)).toBe(12_345);
    expect(clampSeekMs(70_000, 60_000)).toBe(60_000);
    expect(clampSeekMs(1234.6, 0)).toBe(1235);
    expect(clampSeekMs(70_000, Number.NaN)).toBe(70_000);
  });

  it('resolveSeekShortcutAction maps arrows, Home/End, Space and modifiers', async () => {
    const { resolveSeekShortcutAction } = await import(
      '@/modules/video-preview/seekControl'
    );
    const base = {
      key: 'ArrowLeft',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      currentTimeMs: 25_000,
      durationMs: 60_000,
    };

    expect(resolveSeekShortcutAction(base)).toEqual({
      type: 'seek',
      targetMs: 24_000,
    });
    expect(resolveSeekShortcutAction({ ...base, key: 'ArrowRight' })).toEqual({
      type: 'seek',
      targetMs: 26_000,
    });
    expect(
      resolveSeekShortcutAction({ ...base, key: 'ArrowLeft', shiftKey: true }),
    ).toEqual({ type: 'seek', targetMs: 15_000 });
    expect(
      resolveSeekShortcutAction({ ...base, key: 'ArrowRight', shiftKey: true }),
    ).toEqual({ type: 'seek', targetMs: 35_000 });
    expect(
      resolveSeekShortcutAction({ ...base, key: 'ArrowLeft', currentTimeMs: 5_000 }),
    ).toEqual({ type: 'seek', targetMs: 4_000 });
    expect(
      resolveSeekShortcutAction({ ...base, key: 'ArrowRight', currentTimeMs: 60_000 }),
    ).toEqual({ type: 'seek', targetMs: 60_000 });

    expect(resolveSeekShortcutAction({ ...base, key: 'Home' })).toEqual({
      type: 'seek',
      targetMs: 0,
      immediate: true,
    });
    expect(resolveSeekShortcutAction({ ...base, key: 'Home', shiftKey: true })).toBeNull();
    expect(resolveSeekShortcutAction({ ...base, key: 'End' })).toEqual({
      type: 'seek',
      targetMs: 60_000,
      immediate: true,
    });
    expect(resolveSeekShortcutAction({ ...base, key: 'End', shiftKey: true })).toBeNull();

    expect(resolveSeekShortcutAction({ ...base, key: ' ' })).toEqual({
      type: 'togglePlay',
    });
    expect(resolveSeekShortcutAction({ ...base, key: 'Spacebar' })).toEqual({
      type: 'togglePlay',
    });
    expect(resolveSeekShortcutAction({ ...base, key: ' ', repeat: true })).toEqual({
      type: 'ignore',
    });
    expect(resolveSeekShortcutAction({ ...base, key: ' ', shiftKey: true })).toBeNull();

    expect(resolveSeekShortcutAction({ ...base, key: 'ArrowRight', ctrlKey: true })).toBeNull();
    expect(resolveSeekShortcutAction({ ...base, key: 'ArrowRight', metaKey: true })).toBeNull();
    expect(resolveSeekShortcutAction({ ...base, key: 'ArrowRight', altKey: true })).toBeNull();
    expect(resolveSeekShortcutAction({ ...base, key: 'k' })).toBeNull();
  });
});

describe('useVideoPlayback seek helpers', () => {
  let restoreDom: (() => void) | null = null;

  beforeEach(() => {
    restoreDom = installFakeDom();
  });

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      const unmount = activeHarnesses.pop();
      if (unmount) await unmount();
    }
    restoreDom?.();
    restoreDom = null;
  });

  async function mountPlayingRemux() {
    const calls = installPrepareMock();
    const harness = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'probe-remux',
        url: 'http://127.0.0.1/media/probe-remux',
      }),
    );
    const { pending: togglePromise } = await startPendingAction(() =>
      harness.api().togglePlay(),
    );
    await settlePrepare(
      calls[1],
      createMediaResponse({
        mediaId: 'play-remux',
        url: 'http://127.0.0.1/media/play-remux',
        streamStartMs: 0,
      }),
      togglePromise,
    );
    return { ...harness, calls };
  }

  it('Direct mode: previewSeekMs and seekDebouncedMs update immediately without prepare', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'direct-probe',
        url: 'http://127.0.0.1/media/direct-probe',
        mode: 'direct',
        seekable: true,
        streamStartMs: 0,
        durationMs: 60_000,
      }),
    );
    video.readyState = 1;
    video.duration = 60;
    const callsBefore = calls.length;
    const React = await import('react');

    let token = 0;
    await React.act(async () => {
      token = api().seekHandlers.beginScrub();
      api().seekHandlers.previewSeekMs(12_345, token);
    });
    expect(store.getState().timeMs).toBe(12_345);
    expect(video.currentTime).toBe(12.345);

    await React.act(async () => {
      api().seekHandlers.cancelScrub(token);
      api().seekHandlers.seekDebouncedMs(25_000);
      await flushMicrotasks();
    });
    expect(store.getState().timeMs).toBe(25_000);
    expect(video.currentTime).toBe(25);
    expect(calls).toHaveLength(callsBefore);
  });

  it('Non-Direct playing: scrub previews immediately, suppresses timeupdate and commits one stream', async () => {
    const { api, store, video, calls } = await mountPlayingRemux();
    expect(store.getState().isPlaying).toBe(true);
    expect(store.getState().playbackSession?.mediaId).toBe('play-remux');
    const callsBefore = calls.length;
    const React = await import('react');

    let token = 0;
    await React.act(async () => {
      token = api().seekHandlers.beginScrub();
      api().seekHandlers.previewSeekMs(10_000, token);
      api().seekHandlers.previewSeekMs(20_000, token);
      api().seekHandlers.previewSeekMs(15_000, token);
      video.currentTime = 2;
      api().onTimeUpdate();
    });
    expect(store.getState().timeMs).toBe(15_000);
    expect(calls).toHaveLength(callsBefore);

    const { pending: commitPromise } = await startPendingAction(() =>
      api().seekHandlers.commitSeekMs(token),
    );
    expect(calls).toHaveLength(callsBefore + 1);
    expect(calls[callsBefore].request.startMs).toBe(15_000);
    expect(store.getState().timeMs).toBe(15_000);

    await settlePrepare(
      calls[callsBefore],
      createMediaResponse({
        mediaId: 'seek-remux',
        url: 'http://127.0.0.1/media/seek-remux',
        streamStartMs: 15_000,
      }),
      commitPromise,
    );
    expect(store.getState().playbackSession?.mediaId).toBe('seek-remux');
    expect(store.getState().timeMs).toBe(15_000);
  });

  it('Non-Direct playing: seekDebouncedMs coalesces at 150ms and flushDebouncedSeek commits once', async () => {
    const { api, store, calls } = await mountPlayingRemux();
    const React = await import('react');
    const { NON_DIRECT_SEEK_DEBOUNCE_MS } = await import(
      '@/modules/video-preview/seekControl'
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const callsBefore = calls.length;
      await React.act(async () => {
        api().seekHandlers.seekDebouncedMs(5_000);
        api().seekHandlers.seekDebouncedMs(8_000);
        api().seekHandlers.seekDebouncedMs(12_000);
      });
      expect(store.getState().timeMs).toBe(12_000);
      expect(calls).toHaveLength(callsBefore);

      await React.act(async () => {
        vi.advanceTimersByTime(NON_DIRECT_SEEK_DEBOUNCE_MS - 1);
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(callsBefore);

      await React.act(async () => {
        vi.advanceTimersByTime(1);
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(callsBefore + 1);
      expect(calls[callsBefore].request.startMs).toBe(12_000);

      await settlePrepare(
        calls[callsBefore],
        createMediaResponse({
          mediaId: 'debounced-remux',
          url: 'http://127.0.0.1/media/debounced-remux',
          streamStartMs: 12_000,
        }),
      );
      expect(store.getState().playbackSession?.mediaId).toBe('debounced-remux');

      const beforeFlush = calls.length;
      await React.act(async () => {
        api().seekHandlers.seekDebouncedMs(18_000);
        api().seekHandlers.seekDebouncedMs(22_000);
      });
      expect(calls).toHaveLength(beforeFlush);

      let flushPromise!: Promise<void>;
      await React.act(async () => {
        flushPromise = api().seekHandlers.flushDebouncedSeek();
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(beforeFlush + 1);
      expect(calls[beforeFlush].request.startMs).toBe(22_000);

      await settlePrepare(
        calls[beforeFlush],
        createMediaResponse({
          mediaId: 'flush-remux',
          url: 'http://127.0.0.1/media/flush-remux',
          streamStartMs: 22_000,
        }),
        flushPromise,
      );

      await React.act(async () => {
        vi.advanceTimersByTime(NON_DIRECT_SEEK_DEBOUNCE_MS * 2);
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(beforeFlush + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Non-Direct playing: pause cancels a pending debounce timer', async () => {
    const { api, store, calls } = await mountPlayingRemux();
    const React = await import('react');
    const { NON_DIRECT_SEEK_DEBOUNCE_MS } = await import(
      '@/modules/video-preview/seekControl'
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const callsBefore = calls.length;
      await React.act(async () => {
        api().seekHandlers.seekDebouncedMs(18_000);
      });
      await React.act(async () => {
        api().pause();
        await Promise.resolve();
      });
      expect(store.getState().isPlaying).toBe(false);

      await React.act(async () => {
        vi.advanceTimersByTime(NON_DIRECT_SEEK_DEBOUNCE_MS * 2);
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(callsBefore);
      expect(store.getState().playbackSession).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Non-Direct paused: scrub commit updates time, stops lingering session and starts no prepare', async () => {
    const calls = installPrepareMock();
    const { api, store, video } = await mountPlayback({ source: TAURI_SOURCE });
    await settlePrepare(
      calls[0],
      createMediaResponse({
        mediaId: 'probe-remux',
        url: 'http://127.0.0.1/media/probe-remux',
      }),
    );
    store.getState().setPlaybackSession(
      createMediaResponse({
        mediaId: 'lingering-remux',
        url: 'http://127.0.0.1/media/lingering-remux',
        streamStartMs: 0,
      }),
    );
    store.getState().setIsPlaying(false);
    video.paused = true;
    coreMocks.invoke.mockClear();
    const React = await import('react');

    let token = 0;
    await React.act(async () => {
      token = api().seekHandlers.beginScrub();
      api().seekHandlers.previewSeekMs(12_000, token);
      api().seekHandlers.previewSeekMs(18_000, token);
    });
    expect(store.getState().timeMs).toBe(18_000);
    expect(calls).toHaveLength(1);

    await React.act(async () => {
      await api().seekHandlers.commitSeekMs(token);
      await flushMicrotasks();
    });
    expect(store.getState().timeMs).toBe(18_000);
    expect(store.getState().playbackSession).toBeNull();
    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'lingering-remux' },
    });
    expect(calls).toHaveLength(1);
  });

  it('High 1: stale scrub preview/release cannot override explicit seekToMs', async () => {
    const { api, store, calls } = await mountPlayingRemux();
    const React = await import('react');
    const callsBefore = calls.length;
    let token = 0;

    await React.act(async () => {
      token = api().seekHandlers.beginScrub();
      api().seekHandlers.previewSeekMs(18_000, token);
    });
    expect(store.getState().timeMs).toBe(18_000);

    const { pending: explicitPromise } = await startPendingAction(() =>
      api().seekToMs(30_000),
    );
    expect(store.getState().timeMs).toBe(30_000);
    expect(calls).toHaveLength(callsBefore + 1);
    expect(calls[callsBefore].request.startMs).toBe(30_000);

    await React.act(async () => {
      api().seekHandlers.previewSeekMs(18_000, token);
      await api().seekHandlers.commitSeekMs(token, 18_000);
      api().seekHandlers.cancelScrub(token);
    });
    expect(store.getState().timeMs).toBe(30_000);
    expect(calls).toHaveLength(callsBefore + 1);
    expect(calls[callsBefore].request.startMs).toBe(30_000);

    await settlePrepare(
      calls[callsBefore],
      createMediaResponse({
        mediaId: 'explicit-30',
        url: 'http://127.0.0.1/media/explicit-30',
        streamStartMs: 30_000,
      }),
      explicitPromise,
    );
    expect(store.getState().playbackSession?.mediaId).toBe('explicit-30');
    expect(store.getState().timeMs).toBe(30_000);
  });

  it('High 2: old source scrub release after source switch leaves new source untouched', async () => {
    const { api, store, video, calls } = await mountPlayingRemux();
    const React = await import('react');
    let token = 0;

    await React.act(async () => {
      token = api().seekHandlers.beginScrub();
      api().seekHandlers.previewSeekMs(18_000, token);
    });
    expect(store.getState().timeMs).toBe(18_000);

    await React.act(async () => {
      store.getState().setVideoSource({
        kind: 'tauri',
        path: '/videos/other.mkv',
        name: 'other.mkv',
      });
      await flushMicrotasks();
    });
    const bProbeCall = calls[calls.length - 1];
    expect(bProbeCall.request.startMs).toBe(0);
    await settlePrepare(
      bProbeCall,
      createMediaResponse({
        mediaId: 'b-probe',
        url: 'http://127.0.0.1/media/b-probe',
      }),
    );

    const { pending: playB } = await startPendingAction(() => api().togglePlay());
    const bPlayCall = calls[calls.length - 1];
    expect(bPlayCall.request.startMs).toBe(0);
    await settlePrepare(
      bPlayCall,
      createMediaResponse({
        mediaId: 'b-play',
        url: 'http://127.0.0.1/media/b-play',
        streamStartMs: 0,
      }),
      playB,
    );
    expect(store.getState().isPlaying).toBe(true);

    video.currentTime = 3;
    await React.act(async () => {
      api().onTimeUpdate();
    });
    expect(store.getState().timeMs).toBe(3_000);

    const callsBeforeRelease = calls.length;
    await React.act(async () => {
      api().seekHandlers.previewSeekMs(18_000, token);
      await api().seekHandlers.commitSeekMs(token, 18_000);
      api().seekHandlers.cancelScrub(token);
    });
    expect(store.getState().timeMs).toBe(3_000);
    expect(calls).toHaveLength(callsBeforeRelease);
  });

  it('Medium 1: no-change scrub click preserves pending debounced step', async () => {
    const { api, store, calls } = await mountPlayingRemux();
    const React = await import('react');
    const { NON_DIRECT_SEEK_DEBOUNCE_MS } = await import(
      '@/modules/video-preview/seekControl'
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const callsBefore = calls.length;
      await React.act(async () => {
        api().seekHandlers.seekDebouncedMs(6_000);
      });
      expect(store.getState().timeMs).toBe(6_000);

      await React.act(async () => {
        const token = api().seekHandlers.beginScrub();
        api().seekHandlers.cancelScrub(token);
      });

      await React.act(async () => {
        vi.advanceTimersByTime(NON_DIRECT_SEEK_DEBOUNCE_MS);
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(callsBefore + 1);
      expect(calls[callsBefore].request.startMs).toBe(6_000);

      await settlePrepare(
        calls[callsBefore],
        createMediaResponse({
          mediaId: 'step-6',
          url: 'http://127.0.0.1/media/step-6',
          streamStartMs: 6_000,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('Medium 1: drag preview supersedes pending debounced step', async () => {
    const { api, store, calls } = await mountPlayingRemux();
    const React = await import('react');
    const { NON_DIRECT_SEEK_DEBOUNCE_MS } = await import(
      '@/modules/video-preview/seekControl'
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const callsBefore = calls.length;
      await React.act(async () => {
        api().seekHandlers.seekDebouncedMs(6_000);
      });

      let token = 0;
      await React.act(async () => {
        token = api().seekHandlers.beginScrub();
        api().seekHandlers.previewSeekMs(9_000, token);
      });
      expect(store.getState().timeMs).toBe(9_000);

      const { pending: commitPromise } = await startPendingAction(() =>
        api().seekHandlers.commitSeekMs(token, 9_000),
      );
      expect(calls).toHaveLength(callsBefore + 1);
      expect(calls[callsBefore].request.startMs).toBe(9_000);

      await React.act(async () => {
        vi.advanceTimersByTime(NON_DIRECT_SEEK_DEBOUNCE_MS * 2);
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(callsBefore + 1);

      await settlePrepare(
        calls[callsBefore],
        createMediaResponse({
          mediaId: 'drag-9',
          url: 'http://127.0.0.1/media/drag-9',
          streamStartMs: 9_000,
        }),
        commitPromise,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('Medium 2: untouched scrub lets current session ended recycle without new prepare', async () => {
    const { api, store, video, calls } = await mountPlayingRemux();
    const React = await import('react');
    const callsBefore = calls.length;
    let token = 0;

    await React.act(async () => {
      token = api().seekHandlers.beginScrub();
      video.currentTime = 59;
      api().onEnded();
    });
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().playbackSession).toBeNull();
    expect(coreMocks.invoke).toHaveBeenCalledWith('stop_video_playback', {
      req: { mediaId: 'play-remux' },
    });

    await React.act(async () => {
      api().seekHandlers.cancelScrub(token);
    });
    expect(calls).toHaveLength(callsBefore);
  });

  it('Medium 2: previewed scrub suppresses old ended and commits single replacement', async () => {
    const { api, store, calls } = await mountPlayingRemux();
    const React = await import('react');
    const callsBefore = calls.length;
    let token = 0;

    await React.act(async () => {
      token = api().seekHandlers.beginScrub();
      api().seekHandlers.previewSeekMs(18_000, token);
      api().onEnded();
    });
    expect(store.getState().isPlaying).toBe(true);
    expect(store.getState().playbackSession?.mediaId).toBe('play-remux');
    expect(store.getState().timeMs).toBe(18_000);
    expect(calls).toHaveLength(callsBefore);

    const { pending: commitPromise } = await startPendingAction(() =>
      api().seekHandlers.commitSeekMs(token, 18_000),
    );
    expect(calls).toHaveLength(callsBefore + 1);
    expect(calls[callsBefore].request.startMs).toBe(18_000);

    await settlePrepare(
      calls[callsBefore],
      createMediaResponse({
        mediaId: 'seek-18',
        url: 'http://127.0.0.1/media/seek-18',
        streamStartMs: 18_000,
      }),
      commitPromise,
    );
    expect(store.getState().playbackSession?.mediaId).toBe('seek-18');
    expect(store.getState().isPlaying).toBe(true);
  });
});
