import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoPlayerBar } from '@/modules/video-preview/VideoPlayerBar';
import type { VideoPlayerBarProps } from '@/modules/video-preview/VideoPlayerBar';
import {
  SEEK_SLIDER_STEP_MS,
  SEEK_STEP_LARGE_MS,
  SEEK_STEP_SMALL_MS,
} from '@/modules/video-preview/seekControl';
import type { VideoSeekHandlers } from '@/modules/video-preview/seekControl';
import type {
  PrepareVideoPlaybackRequest,
  PrepareVideoPlaybackResponse,
  VideoSource,
} from '@/modules/video-preview/ipc';
import { useVideoPlayback } from '@/modules/video-preview/useVideoPlayback';
import { useVideoPreviewStore } from '@/modules/video-preview/store';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
  isTauri: coreMocks.isTauri,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
}));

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
  style: Record<string, unknown> & {
    setProperty?: (name: string, value: string) => void;
    removeProperty?: (name: string) => void;
  };
  attributes: Map<string, string>;
  childNodes: Array<FakeDomElement | FakeDomTextNode>;
  children: FakeDomElement[];
  parentNode: FakeDomElement | null;
  appendChild(child: FakeDomElement | FakeDomTextNode): FakeDomElement | FakeDomTextNode;
  removeChild(child: FakeDomElement | FakeDomTextNode): FakeDomElement | FakeDomTextNode;
  insertBefore(
    child: FakeDomElement | FakeDomTextNode,
    reference: FakeDomElement | FakeDomTextNode | null,
  ): FakeDomElement | FakeDomTextNode;
  readonly firstChild: FakeDomElement | FakeDomTextNode | null;
  readonly lastChild: FakeDomElement | FakeDomTextNode | null;
  readonly nextSibling: FakeDomElement | FakeDomTextNode | null;
  readonly previousSibling: FakeDomElement | FakeDomTextNode | null;
  textContent: string;
  addEventListener(type: string, listener: unknown): void;
  removeEventListener(type: string, listener: unknown): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  contains(child: unknown): boolean;
  compareDocumentPosition(): number;
  getBoundingClientRect(): { top: number; left: number; width: number; height: number };
  [key: string]: unknown;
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
  createdElements: FakeDomElement[];
}

interface FakeDomWindow {
  document: FakeDomDocument;
  navigator: { userAgent: string };
  addEventListener(type: string, listener: unknown): void;
  removeEventListener(type: string, listener: unknown): void;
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

type FakeDomNode = FakeDomElement | FakeDomTextNode;

function createFakeElement(tag: string, doc: FakeDomDocument): FakeDomElement {
  const attributes = new Map<string, string>();
  const style: FakeDomElement['style'] = {
    setProperty(name: string, value: string) {
      style[name] = value;
    },
    removeProperty(name: string) {
      delete style[name];
    },
  };
  const element: FakeDomElement = {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    tagName: tag.toUpperCase(),
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: doc,
    style,
    attributes,
    childNodes: [],
    children: [],
    parentNode: null,
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      element.childNodes.push(child);
      if (child.nodeType === 1) element.children.push(child as FakeDomElement);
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
      if (child.parentNode) child.parentNode.removeChild(child);
      const index = reference ? element.childNodes.indexOf(reference) : -1;
      if (index >= 0) {
        element.childNodes.splice(index, 0, child);
        if (child.nodeType === 1) element.children.splice(index, 0, child as FakeDomElement);
      } else {
        element.childNodes.push(child);
        if (child.nodeType === 1) element.children.push(child as FakeDomElement);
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
    get nextSibling() {
      const siblings = element.parentNode?.childNodes;
      if (!siblings) return null;
      const index = siblings.indexOf(element);
      return index >= 0 ? (siblings[index + 1] ?? null) : null;
    },
    get previousSibling() {
      const siblings = element.parentNode?.childNodes;
      if (!siblings) return null;
      const index = siblings.indexOf(element);
      return index > 0 ? (siblings[index - 1] ?? null) : null;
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
    contains(child) {
      let current = (child as FakeDomNode | null)?.parentNode ?? null;
      while (current) {
        if (current === element) return true;
        current = current.parentNode;
      }
      return child === element;
    },
    compareDocumentPosition() {
      return 0;
    },
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 0, height: 0 };
    },
  };

  if (tag.toLowerCase() === 'option') {
    Object.defineProperty(element, 'value', {
      configurable: true,
      get: () => attributes.get('value') ?? element.textContent,
      set: (value: string) => {
        attributes.set('value', String(value));
      },
    });
    element.selected = false;
    element.disabled = false;
    element.defaultSelected = false;
  }

  if (tag.toLowerCase() === 'select') {
    Object.defineProperty(element, 'options', {
      configurable: true,
      get: () => element.children.filter((child) => child.tagName === 'OPTION'),
    });
    element.multiple = false;
    element.size = 0;
  }

  if (tag.toLowerCase() === 'input') {
    element.value = '';
    element.checked = false;
    element.disabled = false;
    element.type = 'text';
  }

  return element;
}

function installFakeDom(): {
  restore: () => void;
  doc: FakeDomDocument;
  dispatchWindowEvent: (type: string) => void;
} {
  const createdElements: FakeDomElement[] = [];
  const windowListeners = new Map<string, Set<unknown>>();
  const doc: FakeDomDocument = {
    nodeType: 9,
    documentElement: undefined as unknown as FakeDomElement,
    head: undefined as unknown as FakeDomElement,
    body: undefined as unknown as FakeDomElement,
    defaultView: null,
    createdElements,
    createElement(tag) {
      const element = createFakeElement(tag, doc);
      createdElements.push(element);
      return element;
    },
    createElementNS(_namespace, tag) {
      const element = createFakeElement(tag, doc);
      createdElements.push(element);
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
  doc.documentElement = createFakeElement('html', doc);
  doc.head = createFakeElement('head', doc);
  doc.body = createFakeElement('body', doc);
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
    addEventListener(type, listener) {
      const set = windowListeners.get(type) ?? new Set<unknown>();
      set.add(listener);
      windowListeners.set(type, set);
    },
    removeEventListener(type, listener) {
      windowListeners.get(type)?.delete(listener);
    },
    setTimeout,
    clearTimeout,
    performance: { now: () => Date.now() },
    HTMLIFrameElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    HTMLElement: FakeHTMLElement,
    Event: FakeEvent,
    requestAnimationFrame: (callback) =>
      setTimeout(() => callback(Date.now()), 0) as unknown as number,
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
  return {
    doc,
    dispatchWindowEvent: (type: string) => {
      const listeners = windowListeners.get(type);
      if (!listeners) return;
      for (const listener of Array.from(listeners)) {
        if (typeof listener === 'function') {
          (listener as (event: { type: string }) => void)({ type });
        }
      }
    },
    restore: () => {
      for (const { key, descriptor } of saved.reverse()) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function findElement(
  root: FakeDomElement,
  predicate: (element: FakeDomElement) => boolean,
): FakeDomElement | null {
  if (predicate(root)) return root;
  for (const child of root.children) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

function getReactProps(element: FakeDomElement): Record<string, unknown> {
  const key = Object.keys(element).find((name) => name.startsWith('__reactProps$'));
  if (!key) throw new Error('未找到 React props');
  return element[key] as Record<string, unknown>;
}

function invokeProp(
  element: FakeDomElement,
  propName: string,
  ...args: unknown[]
): unknown {
  const handler = getReactProps(element)[propName];
  if (typeof handler !== 'function') {
    throw new Error(`元素缺少 ${propName} 处理器`);
  }
  return (handler as (...handlerArgs: unknown[]) => unknown)(...args);
}

function createKeyEvent(
  target: FakeDomElement,
  currentTarget: FakeDomElement,
  overrides: Record<string, unknown> = {},
) {
  return {
    key: '',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    repeat: false,
    target,
    currentTarget,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  };
}

function createSeekHandlers() {
  let tokenSeq = 0;
  return {
    beginScrub: vi.fn(() => {
      tokenSeq += 1;
      return tokenSeq;
    }),
    previewSeekMs: vi.fn(),
    commitSeekMs: vi.fn(async () => {}),
    cancelScrub: vi.fn(),
    seekImmediateMs: vi.fn(async () => {}),
    seekDebouncedMs: vi.fn(),
    flushDebouncedSeek: vi.fn(async () => {}),
  } satisfies VideoSeekHandlers;
}

const SAMPLE_SOURCE: VideoSource = {
  kind: 'web-blob',
  objectUrl: 'blob:demo',
  name: 'demo.mp4',
};

const activeHarnesses: Array<() => Promise<void>> = [];
let fakeWindow: ReturnType<typeof installFakeDom> | null = null;

async function mountBar(
  propsOverrides: Partial<VideoPlayerBarProps> = {},
): Promise<{
  React: typeof import('react');
  container: FakeDomElement;
  onTogglePlay: ReturnType<typeof vi.fn>;
  onSeek: ReturnType<typeof vi.fn>;
  seekHandlers: ReturnType<typeof createSeekHandlers>;
  unmount: () => Promise<void>;
}> {
  const React = await import('react');
  const ReactDomClient = await import('react-dom/client');
  const onTogglePlay = vi.fn();
  const onSeek = vi.fn();
  const seekHandlers = createSeekHandlers();
  const container = document.createElement('div') as unknown as FakeDomElement;
  const root = ReactDomClient.createRoot(container as unknown as Element);
  await React.act(async () => {
    root.render(
      React.createElement(VideoPlayerBar, {
        onTogglePlay,
        onSeek,
        seekHandlers,
        ...propsOverrides,
      }),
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
  return { React, container, onTogglePlay, onSeek, seekHandlers, unmount };
}

function setupStore(timeMs = 5_000, durationMs = 60_000): void {
  useVideoPreviewStore.setState({
    source: SAMPLE_SOURCE,
    isPlaying: false,
    playbackRate: 1,
    volume: 0.5,
    muted: false,
    playbackSession: null,
    playbackLoading: false,
    playbackError: null,
    timeMs,
    durationMs,
    videoWidth: 1920,
    videoHeight: 1080,
    lastDetectedMode: 'direct',
  });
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
  hasAttribute: (name: string) => boolean;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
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
    hasAttribute: (name: string) => attributes.has(name),
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => {
      attributes.set(name, String(value));
    },
    removeAttribute: (name: string) => {
      attributes.delete(name);
      if (name === 'src') {
        src = '';
        currentSrc = '';
      }
    },
  };
  return video;
}

interface PrepareCall {
  request: PrepareVideoPlaybackRequest;
  resolve: (value: PrepareVideoPlaybackResponse) => void;
}

function installPrepareMock(): PrepareCall[] {
  const calls: PrepareCall[] = [];
  coreMocks.invoke.mockImplementation((command: unknown, args?: unknown) => {
    if (command === 'prepare_video_playback') {
      const request = (args as { req: PrepareVideoPlaybackRequest }).req;
      let resolveCall!: (value: PrepareVideoPlaybackResponse) => void;
      const promise = new Promise<PrepareVideoPlaybackResponse>((resolve) => {
        resolveCall = resolve;
      });
      calls.push({ request, resolve: resolveCall });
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

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }
}

const TAURI_SOURCE_A: VideoSource = {
  kind: 'tauri',
  path: '/videos/a.mkv',
  name: 'a.mkv',
};

type PlaybackApi = ReturnType<typeof useVideoPlayback>;

async function mountIntegrated() {
  const React = await import('react');
  const ReactDomClient = await import('react-dom/client');
  const video = createFakeVideo();
  const videoRef = { current: video as unknown as HTMLVideoElement };
  let latestApi: PlaybackApi | null = null;

  function Host() {
    const api = useVideoPlayback({ videoRef, enabledShortcuts: false });
    latestApi = api;
    return React.createElement(VideoPlayerBar, {
      onTogglePlay: api.togglePlay,
      onSeek: api.seekToMs,
      seekHandlers: api.seekHandlers,
    });
  }

  const container = document.createElement('div') as unknown as FakeDomElement;
  const root = ReactDomClient.createRoot(container as unknown as Element);
  await React.act(async () => {
    root.render(React.createElement(Host));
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
    React,
    container,
    video,
    api: () => {
      if (!latestApi) throw new Error('useVideoPlayback 尚未挂载');
      return latestApi;
    },
    unmount,
  };
}

async function settlePrepare(
  React: typeof import('react'),
  call: PrepareCall,
  response: PrepareVideoPlaybackResponse,
  pending?: Promise<void>,
): Promise<void> {
  await React.act(async () => {
    call.resolve(response);
    await flushMicrotasks();
    if (pending) await pending;
  });
  await React.act(async () => {
    await flushMicrotasks();
  });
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

async function mountPlayingIntegratedRemux() {
  const calls = installPrepareMock();
  useVideoPreviewStore.getState().setVideoSource(TAURI_SOURCE_A);
  const harness = await mountIntegrated();
  await settlePrepare(
    harness.React,
    calls[0],
    createMediaResponse({
      mediaId: 'integrated-probe',
      url: 'http://127.0.0.1/media/integrated-probe',
    }),
  );
  const { pending: togglePromise } = await startPendingAction(() =>
    harness.api().togglePlay(),
  );
  await settlePrepare(
    harness.React,
    calls[1],
    createMediaResponse({
      mediaId: 'integrated-play',
      url: 'http://127.0.0.1/media/integrated-play',
      streamStartMs: 0,
    }),
    togglePromise,
  );
  expect(useVideoPreviewStore.getState().isPlaying).toBe(true);
  return { ...harness, calls };
}

async function switchToPlayingSourceB(
  harness: Awaited<ReturnType<typeof mountPlayingIntegratedRemux>>,
): Promise<void> {
  const { React, video, api, calls } = harness;
  const callsBeforeSwitch = calls.length;
  await React.act(async () => {
    useVideoPreviewStore.getState().setVideoSource({
      kind: 'tauri',
      path: '/videos/b.mkv',
      name: 'b.mkv',
    });
    await flushMicrotasks();
  });
  expect(calls).toHaveLength(callsBeforeSwitch + 1);
  expect(calls[callsBeforeSwitch].request.path).toBe('/videos/b.mkv');
  expect(calls[callsBeforeSwitch].request.startMs).toBe(0);
  await settlePrepare(
    React,
    calls[callsBeforeSwitch],
    createMediaResponse({
      mediaId: 'b-probe',
      url: 'http://127.0.0.1/media/b-probe',
    }),
  );

  const { pending: playBPromise } = await startPendingAction(() => api().togglePlay());
  const playBIndex = calls.length - 1;
  expect(calls[playBIndex].request.startMs).toBe(0);
  await settlePrepare(
    React,
    calls[playBIndex],
    createMediaResponse({
      mediaId: 'b-play',
      url: 'http://127.0.0.1/media/b-play',
      streamStartMs: 0,
    }),
    playBPromise,
  );
  expect(useVideoPreviewStore.getState().isPlaying).toBe(true);

  video.currentTime = 3;
  await React.act(async () => {
    api().onTimeUpdate();
  });
  expect(useVideoPreviewStore.getState().timeMs).toBe(3_000);
}

beforeEach(() => {
  vi.clearAllMocks();
  coreMocks.isTauri.mockReturnValue(false);
  fakeWindow = installFakeDom();
  setupStore();
});

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const unmount = activeHarnesses.pop();
    if (unmount) await unmount();
  }
  fakeWindow?.restore();
  fakeWindow = null;
  vi.restoreAllMocks();
});

describe('VideoPlayerBar 进度条与解耦拖动', () => {
  it('进度滑块包含 500ms 步长、timeline-scrubber 标记与无障碍时间文本', async () => {
    const { container, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    );
    expect(slider).not.toBeNull();
    expect(slider?.getAttribute('step')).toBe(String(SEEK_SLIDER_STEP_MS));
    expect(slider?.getAttribute('step')).toBe('500');
    expect(slider?.getAttribute('data-timeline-scrubber')).toBe('true');
    expect(slider?.getAttribute('aria-valuetext')).toBe('00:00:05');
    await unmount();
  });

  it('指针拖动期间仅调用 previewSeekMs，pointerUp 后一次性 commitSeekMs', async () => {
    const { container, onSeek, seekHandlers, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;
    invokeProp(slider, 'onPointerDown', {
      currentTarget: slider,
      pointerId: 1,
    });
    expect(seekHandlers.beginScrub).toHaveBeenCalledTimes(1);

    invokeProp(slider, 'onChange', { target: { value: '12000' } });
    invokeProp(slider, 'onChange', { target: { value: '18000' } });
    expect(seekHandlers.previewSeekMs).toHaveBeenNthCalledWith(1, 12_000, 1);
    expect(seekHandlers.previewSeekMs).toHaveBeenNthCalledWith(2, 18_000, 1);
    expect(seekHandlers.seekDebouncedMs).not.toHaveBeenCalled();
    expect(seekHandlers.commitSeekMs).not.toHaveBeenCalled();
    expect(onSeek).not.toHaveBeenCalled();

    invokeProp(slider, 'onPointerUp');
    expect(seekHandlers.commitSeekMs).toHaveBeenCalledTimes(1);
    expect(seekHandlers.commitSeekMs).toHaveBeenCalledWith(1, 18_000);
    expect(seekHandlers.cancelScrub).not.toHaveBeenCalled();

    // 幂等：重复 pointerUp 不重复提交。
    invokeProp(slider, 'onPointerUp');
    expect(seekHandlers.commitSeekMs).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('pointerCancel 与 window blur 均会提交拖动目标', async () => {
    const { container, seekHandlers, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;

    invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 1 });
    invokeProp(slider, 'onChange', { target: { value: '20000' } });
    invokeProp(slider, 'onPointerCancel');
    expect(seekHandlers.commitSeekMs).toHaveBeenCalledWith(1, 20_000);
    expect(seekHandlers.cancelScrub).not.toHaveBeenCalled();

    invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 2 });
    invokeProp(slider, 'onChange', { target: { value: '25000' } });
    fakeWindow?.dispatchWindowEvent('blur');
    expect(seekHandlers.commitSeekMs).toHaveBeenLastCalledWith(2, 25_000);
    expect(seekHandlers.commitSeekMs).toHaveBeenCalledTimes(2);
    await unmount();
  });

  it('未产生数值变化的点击只调用 cancelScrub，不提交也不触发 onSeek', async () => {
    const { container, onSeek, seekHandlers, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;

    invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 1 });
    invokeProp(slider, 'onPointerUp');

    expect(seekHandlers.cancelScrub).toHaveBeenCalledTimes(1);
    expect(seekHandlers.cancelScrub).toHaveBeenCalledWith(1);
    expect(seekHandlers.commitSeekMs).not.toHaveBeenCalled();
    expect(seekHandlers.previewSeekMs).not.toHaveBeenCalled();
    expect(onSeek).not.toHaveBeenCalled();
    await unmount();
  });

  it('未提供 seekHandlers 时回退到 onSeek', async () => {
    const { container, onSeek, unmount } = await mountBar({ seekHandlers: undefined });
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;

    invokeProp(slider, 'onChange', { target: { value: '7000' } });
    expect(onSeek).toHaveBeenCalledWith(7_000);

    onSeek.mockClear();
    invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 1 });
    invokeProp(slider, 'onChange', { target: { value: '9000' } });
    invokeProp(slider, 'onPointerUp');
    expect(onSeek).toHaveBeenCalledTimes(2);
    expect(onSeek).toHaveBeenNthCalledWith(1, 9_000);
    expect(onSeek).toHaveBeenNthCalledWith(2, 9_000);
    await unmount();
  });
});

describe('VideoPlayerBar 键盘导航', () => {
  it('左右方向键按 1s/10s 步进走防抖并在 keyUp 时 flush', async () => {
    const { container, onSeek, seekHandlers, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;

    const right = createKeyEvent(slider, slider, { key: 'ArrowRight' });
    invokeProp(slider, 'onKeyDown', right);
    expect(right.preventDefault).toHaveBeenCalledTimes(1);
    expect(right.stopPropagation).toHaveBeenCalledTimes(1);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenLastCalledWith(6_000);

    const left = createKeyEvent(slider, slider, { key: 'ArrowLeft' });
    invokeProp(slider, 'onKeyDown', left);
    expect(left.preventDefault).toHaveBeenCalledTimes(1);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenLastCalledWith(4_000);

    const shiftRight = createKeyEvent(slider, slider, {
      key: 'ArrowRight',
      shiftKey: true,
    });
    invokeProp(slider, 'onKeyDown', shiftRight);
    expect(shiftRight.preventDefault).toHaveBeenCalledTimes(1);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenLastCalledWith(15_000);

    const shiftLeft = createKeyEvent(slider, slider, {
      key: 'ArrowLeft',
      shiftKey: true,
    });
    invokeProp(slider, 'onKeyDown', shiftLeft);
    expect(shiftLeft.preventDefault).toHaveBeenCalledTimes(1);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenLastCalledWith(0);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenCalledTimes(4);
    expect(seekHandlers.commitSeekMs).not.toHaveBeenCalled();
    expect(onSeek).not.toHaveBeenCalled();

    const keyUp = createKeyEvent(slider, slider, { key: 'ArrowRight' });
    invokeProp(slider, 'onKeyUp', keyUp);
    expect(seekHandlers.flushDebouncedSeek).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('Home/End 立即提交 0 与总时长', async () => {
    const { container, seekHandlers, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;

    const home = createKeyEvent(slider, slider, { key: 'Home' });
    invokeProp(slider, 'onKeyDown', home);
    expect(home.preventDefault).toHaveBeenCalledTimes(1);
    expect(seekHandlers.seekImmediateMs).toHaveBeenCalledWith(0);

    const end = createKeyEvent(slider, slider, { key: 'End' });
    invokeProp(slider, 'onKeyDown', end);
    expect(end.preventDefault).toHaveBeenCalledTimes(1);
    expect(seekHandlers.seekImmediateMs).toHaveBeenCalledWith(60_000);
    expect(seekHandlers.commitSeekMs).not.toHaveBeenCalled();
    expect(seekHandlers.seekDebouncedMs).not.toHaveBeenCalled();
    await unmount();
  });

  it('Space 切换播放/暂停并阻止默认滚动，长按 repeat 被忽略', async () => {
    const { container, onTogglePlay, seekHandlers, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;

    const space = createKeyEvent(slider, slider, { key: ' ' });
    invokeProp(slider, 'onKeyDown', space);
    expect(space.preventDefault).toHaveBeenCalledTimes(1);
    expect(onTogglePlay).toHaveBeenCalledTimes(1);

    const repeatSpace = createKeyEvent(slider, slider, { key: ' ', repeat: true });
    invokeProp(slider, 'onKeyDown', repeatSpace);
    expect(repeatSpace.preventDefault).toHaveBeenCalledTimes(1);
    expect(onTogglePlay).toHaveBeenCalledTimes(1);
    expect(seekHandlers.seekDebouncedMs).not.toHaveBeenCalled();
    expect(seekHandlers.commitSeekMs).not.toHaveBeenCalled();
    await unmount();
  });

  it('时间轴容器本身聚焦时可响应方向键', async () => {
    const { container, seekHandlers, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;
    const timelineContainer = slider.parentNode as FakeDomElement;
    expect(timelineContainer.tagName).toBe('DIV');
    expect(getReactProps(timelineContainer).tabIndex).toBe(0);

    const event = createKeyEvent(timelineContainer, timelineContainer, {
      key: 'ArrowRight',
    });
    invokeProp(timelineContainer, 'onKeyDown', event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenCalledWith(6_000);
    await unmount();
  });
});

describe('VideoPlayerBar 非进度条控件不拦截键盘', () => {
  it('音量滑块、倍速下拉与按钮上的方向键/Space 不被拦截', async () => {
    const { container, onTogglePlay, onSeek, seekHandlers, unmount } = await mountBar();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;
    const timelineContainer = slider.parentNode as FakeDomElement;
    const volume = findElement(
      container,
      (element) => element.getAttribute('aria-label') === '音量',
    ) as FakeDomElement;
    const rateSelect = findElement(
      container,
      (element) => element.getAttribute('aria-label') === '播放倍速',
    ) as FakeDomElement;
    const playButton = findElement(
      container,
      (element) =>
        element.tagName === 'BUTTON' && element.getAttribute('aria-label') === '播放（Space）',
    ) as FakeDomElement;
    expect(volume).not.toBeNull();
    expect(rateSelect).not.toBeNull();
    expect(playButton).not.toBeNull();

    for (const control of [volume, rateSelect, playButton]) {
      expect(getReactProps(control).onKeyDown).toBeUndefined();
      for (const key of ['ArrowLeft', 'ArrowRight', ' ']) {
        const event = createKeyEvent(control, timelineContainer, { key });
        invokeProp(timelineContainer, 'onKeyDown', event);
        expect(event.preventDefault).not.toHaveBeenCalled();
      }
    }
    expect(seekHandlers.seekDebouncedMs).not.toHaveBeenCalled();
    expect(seekHandlers.commitSeekMs).not.toHaveBeenCalled();
    expect(onTogglePlay).not.toHaveBeenCalled();
    expect(onSeek).not.toHaveBeenCalled();
    expect(seekHandlers.flushDebouncedSeek).not.toHaveBeenCalled();
    await unmount();
  });
});

describe('VideoPlayerBar 紧凑步进按钮', () => {
  it('-10s / -1s / +1s / +10s 走 seekDebouncedMs 并夹紧到时间边界', async () => {
    const { React, container, seekHandlers, unmount } = await mountBar();
    const buttons = {
      back10: findElement(
        container,
        (element) => element.getAttribute('aria-label') === '后退 10 秒 (Shift+←)',
      ) as FakeDomElement,
      back1: findElement(
        container,
        (element) => element.getAttribute('aria-label') === '后退 1 秒 (←)',
      ) as FakeDomElement,
      forward1: findElement(
        container,
        (element) => element.getAttribute('aria-label') === '前进 1 秒 (→)',
      ) as FakeDomElement,
      forward10: findElement(
        container,
        (element) => element.getAttribute('aria-label') === '前进 10 秒 (Shift+→)',
      ) as FakeDomElement,
    };
    for (const button of Object.values(buttons)) {
      expect(button).not.toBeNull();
    }

    invokeProp(buttons.back10, 'onClick');
    invokeProp(buttons.back1, 'onClick');
    invokeProp(buttons.forward1, 'onClick');
    invokeProp(buttons.forward10, 'onClick');
    expect(seekHandlers.seekDebouncedMs).toHaveBeenNthCalledWith(1, 0);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenNthCalledWith(2, 4_000);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenNthCalledWith(3, 6_000);
    expect(seekHandlers.seekDebouncedMs).toHaveBeenNthCalledWith(4, 15_000);

    seekHandlers.seekDebouncedMs.mockClear();
    await React.act(async () => {
      useVideoPreviewStore.setState({ timeMs: 59_500 });
    });
    invokeProp(buttons.forward10, 'onClick');
    expect(seekHandlers.seekDebouncedMs).toHaveBeenLastCalledWith(60_000);

    await React.act(async () => {
      useVideoPreviewStore.setState({ timeMs: 3_000 });
    });
    invokeProp(buttons.back10, 'onClick');
    expect(seekHandlers.seekDebouncedMs).toHaveBeenLastCalledWith(0);
    expect(SEEK_STEP_SMALL_MS).toBe(1_000);
    expect(SEEK_STEP_LARGE_MS).toBe(10_000);
    await unmount();
  });
});

describe('VideoPlayerBar + useVideoPlayback 集成回归', () => {
  it('High 1: 指针拖动中显式跳转后 lostpointercapture/pointerup 不覆盖新定位', async () => {
    const { React, container, video, api, calls, unmount } =
      await mountPlayingIntegratedRemux();
    video.currentTime = 5;
    await React.act(async () => {
      api().onTimeUpdate();
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(5_000);

    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;
    expect(slider).not.toBeNull();
    const callsBefore = calls.length;

    await React.act(async () => {
      invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 1 });
      invokeProp(slider, 'onChange', { target: { value: '18000' } });
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(18_000);
    expect(calls).toHaveLength(callsBefore);

    const { pending: explicitPromise } = await startPendingAction(() =>
      api().seekToMs(30_000),
    );
    expect(useVideoPreviewStore.getState().timeMs).toBe(30_000);
    expect(calls).toHaveLength(callsBefore + 1);
    expect(calls[callsBefore].request.startMs).toBe(30_000);

    await React.act(async () => {
      invokeProp(slider, 'onLostPointerCapture');
      invokeProp(slider, 'onPointerUp');
      await flushMicrotasks();
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(30_000);
    expect(calls).toHaveLength(callsBefore + 1);
    expect(calls[callsBefore].request.startMs).toBe(30_000);

    await settlePrepare(
      React,
      calls[callsBefore],
      createMediaResponse({
        mediaId: 'explicit-30',
        url: 'http://127.0.0.1/media/explicit-30',
        streamStartMs: 30_000,
      }),
      explicitPromise,
    );
    expect(useVideoPreviewStore.getState().playbackSession?.mediaId).toBe('explicit-30');
    expect(useVideoPreviewStore.getState().timeMs).toBe(30_000);
    await unmount();
  });

  it('High 2: 换源后旧拖动释放不影响新片源时间与 prepare', async () => {
    const { React, container, video, api, calls, unmount } =
      await mountPlayingIntegratedRemux();
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;
    expect(slider).not.toBeNull();
    const callsAfterPlay = calls.length;

    await React.act(async () => {
      invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 1 });
      invokeProp(slider, 'onChange', { target: { value: '18000' } });
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(18_000);
    expect(calls).toHaveLength(callsAfterPlay);

    await React.act(async () => {
      useVideoPreviewStore.getState().setVideoSource({
        kind: 'tauri',
        path: '/videos/b.mkv',
        name: 'b.mkv',
      });
      await flushMicrotasks();
    });
    expect(calls).toHaveLength(callsAfterPlay + 1);
    expect(calls[callsAfterPlay].request.path).toBe('/videos/b.mkv');
    expect(calls[callsAfterPlay].request.startMs).toBe(0);
    await settlePrepare(
      React,
      calls[callsAfterPlay],
      createMediaResponse({
        mediaId: 'b-probe',
        url: 'http://127.0.0.1/media/b-probe',
      }),
    );

    const { pending: playBPromise } = await startPendingAction(() =>
      api().togglePlay(),
    );
    const playBIndex = calls.length - 1;
    expect(calls[playBIndex].request.startMs).toBe(0);
    await settlePrepare(
      React,
      calls[playBIndex],
      createMediaResponse({
        mediaId: 'b-play',
        url: 'http://127.0.0.1/media/b-play',
        streamStartMs: 0,
      }),
      playBPromise,
    );
    expect(useVideoPreviewStore.getState().isPlaying).toBe(true);

    video.currentTime = 3;
    await React.act(async () => {
      api().onTimeUpdate();
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(3_000);

    const callsBeforeRelease = calls.length;
    await React.act(async () => {
      invokeProp(slider, 'onLostPointerCapture');
      invokeProp(slider, 'onPointerUp');
      await flushMicrotasks();
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(3_000);
    expect(useVideoPreviewStore.getState().playbackSession?.mediaId).toBe('b-play');
    expect(calls).toHaveLength(callsBeforeRelease);
    expect(calls.some((call) => call.request.startMs === 18_000)).toBe(false);
    await unmount();
  });

  it('High 2 反例①: 换源后旧手势继续 onChange 与释放均被忽略且不触发防抖 prepare', async () => {
    const harness = await mountPlayingIntegratedRemux();
    const { React, container, calls, unmount } = harness;
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;
    expect(slider).not.toBeNull();

    await React.act(async () => {
      invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 1 });
      invokeProp(slider, 'onChange', { target: { value: '18000' } });
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(18_000);

    await switchToPlayingSourceB(harness);
    expect(useVideoPreviewStore.getState().timeMs).toBe(3_000);
    const callsBeforeOldGesture = calls.length;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await React.act(async () => {
        invokeProp(slider, 'onChange', { target: { value: '21000' } });
        invokeProp(slider, 'onLostPointerCapture');
        invokeProp(slider, 'onPointerUp');
        await flushMicrotasks();
      });
      await React.act(async () => {
        vi.advanceTimersByTime(150);
        await flushMicrotasks();
      });
      expect(useVideoPreviewStore.getState().timeMs).toBe(3_000);
      expect(useVideoPreviewStore.getState().playbackSession?.mediaId).toBe('b-play');
      expect(calls).toHaveLength(callsBeforeOldGesture);
    } finally {
      vi.useRealTimers();
    }
    await unmount();
  });

  it('High 2 反例②: 旧手势结束后在 B 上重新拖动可提交一次 25_000', async () => {
    const harness = await mountPlayingIntegratedRemux();
    const { React, container, calls, unmount } = harness;
    const slider = findElement(
      container,
      (element) => element.getAttribute('data-timeline-scrubber') === 'true',
    ) as FakeDomElement;
    expect(slider).not.toBeNull();

    await React.act(async () => {
      invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 1 });
      invokeProp(slider, 'onChange', { target: { value: '18000' } });
    });
    await switchToPlayingSourceB(harness);

    const callsBeforeOldRelease = calls.length;
    await React.act(async () => {
      invokeProp(slider, 'onLostPointerCapture');
      invokeProp(slider, 'onPointerUp');
      await flushMicrotasks();
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(3_000);
    expect(calls).toHaveLength(callsBeforeOldRelease);

    await React.act(async () => {
      invokeProp(slider, 'onPointerDown', { currentTarget: slider, pointerId: 2 });
      invokeProp(slider, 'onChange', { target: { value: '25000' } });
    });
    expect(useVideoPreviewStore.getState().timeMs).toBe(25_000);
    expect(calls).toHaveLength(callsBeforeOldRelease);

    await React.act(async () => {
      invokeProp(slider, 'onPointerUp');
      await flushMicrotasks();
    });
    expect(calls).toHaveLength(callsBeforeOldRelease + 1);
    expect(calls[callsBeforeOldRelease].request.startMs).toBe(25_000);

    await settlePrepare(
      React,
      calls[callsBeforeOldRelease],
      createMediaResponse({
        mediaId: 'b-seek-25',
        url: 'http://127.0.0.1/media/b-seek-25',
        streamStartMs: 25_000,
      }),
    );
    expect(useVideoPreviewStore.getState().timeMs).toBe(25_000);
    expect(useVideoPreviewStore.getState().playbackSession?.mediaId).toBe('b-seek-25');
    await unmount();
  });
});
