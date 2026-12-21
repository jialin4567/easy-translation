import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PgsVideoPreviewCard,
  buildAssSegmentStyle,
  computeAssCueBoxStyle,
  findPrevTimelineCue,
} from '@/modules/ass-to-pgs/components/PgsVideoPreviewCard';
import { resolveCompletedJobIdForAssFile } from '@/modules/ass-to-pgs/AssToPgsWorkspace';
import { PgsApiError } from '@/modules/ass-to-pgs/lib/api';
import type { VideoSource } from '@/modules/video-preview/ipc';
import type { AssStyledSegment } from '@/modules/ass-to-pgs/lib/assPreviewParser';
import type { PgsTrack } from '@/modules/ass-to-pgs/lib/pgsDecoder';
import type { TimelineCue } from '@/modules/ass-to-pgs/components/PgsVideoPreviewCard';
import { useVideoPreviewStore } from '@/modules/video-preview/store';

const decoderMocks = vi.hoisted(() => ({
  decodePgsSup: vi.fn(),
  findActivePgsDisplaySet: vi.fn(),
  renderPgsDisplaySetToCanvas: vi.fn(),
}));

const apiMocks = vi.hoisted(() => ({
  downloadPgsSup: vi.fn(),
}));

vi.mock('@/modules/ass-to-pgs/lib/pgsDecoder', () => ({
  decodePgsSup: decoderMocks.decodePgsSup,
  findActivePgsDisplaySet: decoderMocks.findActivePgsDisplaySet,
  renderPgsDisplaySetToCanvas: decoderMocks.renderPgsDisplaySetToCanvas,
}));

vi.mock('@/modules/ass-to-pgs/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/ass-to-pgs/lib/api')>();
  return {
    ...actual,
    downloadPgsSup: apiMocks.downloadPgsSup,
  };
});

vi.mock('@/modules/ass-converter/fontLoader', () => ({
  ensureServerFontLoadedWithResult: vi.fn(),
  fetchServerFonts: vi.fn(async () => ({ fonts: [] })),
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
  dispatchEvent?(event: unknown): boolean;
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

type FakeDomNode = FakeDomElement | FakeDomTextNode;

function createFakeElement(tag: string, doc: FakeDomDocument): FakeDomElement {
  const attributes = new Map<string, string>();
  const listeners = new Map<string, Set<unknown>>();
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
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set<unknown>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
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

  if (tag.toLowerCase() === 'video') {
    let src = '';
    let currentSrc = '';
    const video = element;
    video.currentTime = 0;
    video.duration = Number.NaN;
    video.readyState = 0;
    video.paused = true;
    video.videoWidth = 0;
    video.videoHeight = 0;
    video.playbackRate = 1;
    video.volume = 1;
    video.muted = false;
    video.play = vi.fn(async () => {
      video.paused = false;
    });
    video.pause = vi.fn(() => {
      video.paused = true;
    });
    video.load = vi.fn();
    Object.defineProperty(video, 'src', {
      configurable: true,
      get: () => src,
      set: (value: string) => {
        src = value;
        attributes.set('src', value);
        currentSrc = value;
      },
    });
    Object.defineProperty(video, 'currentSrc', {
      configurable: true,
      get: () => currentSrc,
      set: (value: string) => {
        currentSrc = value;
      },
    });
    const originalRemoveAttribute = element.removeAttribute.bind(element);
    element.removeAttribute = (name: string) => {
      originalRemoveAttribute(name);
      if (name === 'src') {
        src = '';
        currentSrc = '';
      }
    };
  }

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
      get: () =>
        element.children.filter((child) => child.tagName === 'OPTION'),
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

  if (tag.toLowerCase() === 'canvas') {
    const canvas = element;
    canvas.width = 300;
    canvas.height = 150;
    canvas.getContext = vi.fn(() => null);
  }

  return element;
}

function installFakeDom(): { restore: () => void; doc: FakeDomDocument } {
  const createdElements: FakeDomElement[] = [];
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
  return {
    doc,
    restore: () => {
      for (const { key, descriptor } of saved.reverse()) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function isElement(node: FakeDomNode): node is FakeDomElement {
  return node.nodeType === 1;
}

function collectText(node: FakeDomNode): string {
  if (!isElement(node)) return node.nodeValue;
  const childText = node.childNodes.map((child) => collectText(child)).join('');
  return childText || (typeof node.textContent === 'string' ? node.textContent : '');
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

function findElements(
  root: FakeDomElement,
  predicate: (element: FakeDomElement) => boolean,
): FakeDomElement[] {
  const results: FakeDomElement[] = [];
  if (predicate(root)) results.push(root);
  for (const child of root.children) {
    results.push(...findElements(child, predicate));
  }
  return results;
}

function getReactProps(element: FakeDomElement): Record<string, unknown> {
  const key = Object.keys(element).find((name) => name.startsWith('__reactProps$'));
  if (!key) throw new Error('未找到 React props');
  return element[key] as Record<string, unknown>;
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
  }
}

const activeHarnesses: Array<() => Promise<void>> = [];

async function mountCard(props: {
  assContent: string | null;
  targetResolution: string;
  completedJobId: string | null;
  onArtifactExpired?: (jobId: string) => void;
}) {
  const React = await import('react');
  const ReactDomClient = await import('react-dom/client');
  const container = document.createElement('div') as unknown as FakeDomElement;
  const root = ReactDomClient.createRoot(container as unknown as Element);
  await React.act(async () => {
    root.render(React.createElement(PgsVideoPreviewCard, props));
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
  return { React, container, unmount };
}

beforeEach(() => {
  vi.clearAllMocks();
  useVideoPreviewStore.getState().clearVideoSource();
  useVideoPreviewStore.setState({
    isPlaying: false,
    playbackRate: 1,
    volume: 1,
    muted: false,
    playbackLoading: false,
    playbackError: null,
    timeMs: 0,
    durationMs: 0,
    videoWidth: 0,
    videoHeight: 0,
    lastDetectedMode: null,
  });
});

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const unmount = activeHarnesses.pop();
    if (unmount) await unmount();
  }
  vi.restoreAllMocks();
});

const SAMPLE_SEGMENT: AssStyledSegment = {
  text: 'Hello',
  bold: false,
  italic: false,
  fontName: 'Arial',
  fontSize: 48,
  primaryColor: 'rgba(255, 255, 255, 1)',
  outlineColor: 'rgba(0, 0, 0, 1)',
  outline: 2,
  shadow: 1,
  alignment: 2,
};

describe('PgsVideoPreviewCard ASS 布局反例', () => {
  it('buildAssSegmentStyle 不再强制 whiteSpace: pre-wrap', () => {
    const style = buildAssSegmentStyle(SAMPLE_SEGMENT, 1);
    expect(style.whiteSpace).toBeUndefined();
  });

  it('\\pos(1900,50) 右侧锚点保持 pre 且 width: max-content', () => {
    const style = computeAssCueBoxStyle(
      {
        overrideAlign: 9,
        pos: { x: 1900, y: 50 },
        marginL: 0,
        marginR: 0,
        marginV: 0,
        segments: [SAMPLE_SEGMENT],
      },
      1,
      1,
      1920,
      1080,
    );
    expect(style.whiteSpace).toBe('pre');
    expect(style.whiteSpace).not.toBe('pre-wrap');
    expect(style.width).toBe('max-content');
    expect(style.left).toBe(1900);
    expect(style.top).toBe(50);
    expect(style.maxWidth).toBe(1920);
  });

  it('非 pos 异常边距夹紧且 left + right <= stageWidth、bottom 夹紧', () => {
    const overflowLeft = computeAssCueBoxStyle(
      {
        overrideAlign: 2,
        marginL: 5000,
        marginR: -50,
        marginV: 9999,
        segments: [SAMPLE_SEGMENT],
      },
      1,
      1,
      1280,
      720,
    );
    expect(overflowLeft.whiteSpace).toBe('pre-wrap');
    expect(overflowLeft.left).toBe(1280);
    expect(overflowLeft.right).toBe(0);
    expect(Number(overflowLeft.left) + Number(overflowLeft.right)).toBeLessThanOrEqual(1280);
    expect(overflowLeft.bottom).toBe(720);

    const overflowBoth = computeAssCueBoxStyle(
      {
        overrideAlign: 2,
        marginL: 900,
        marginR: 900,
        marginV: -20,
        segments: [SAMPLE_SEGMENT],
      },
      1,
      1,
      1280,
      720,
    );
    expect(overflowBoth.left).toBe(900);
    expect(overflowBoth.right).toBe(380);
    expect(Number(overflowBoth.left) + Number(overflowBoth.right)).toBe(1280);
    expect(overflowBoth.bottom).toBe(0);
  });
});

describe('PgsVideoPreviewCard 上一条回退反例', () => {
  const cues: TimelineCue[] = [
    { id: 'cue-1', startMs: 1000, endMs: 3000, label: '1', meta: '' },
    { id: 'cue-2', startMs: 5000, endMs: 8000, label: '2', meta: '' },
  ];

  it('5300ms（带 +300 偏移）回退命中第 1 条 1000ms', () => {
    expect(findPrevTimelineCue(cues, 5300)?.id).toBe('cue-1');
    expect(findPrevTimelineCue(cues, 5300)?.startMs).toBe(1000);
  });

  it('间隙 4000ms 回退命中第 1 条', () => {
    const target = findPrevTimelineCue(cues, 4000);
    expect(target?.id).toBe('cue-1');
    expect(target?.startMs).toBe(1000);
  });

  it('首条内 1300ms 停在首条而不是死锁', () => {
    const target = findPrevTimelineCue(cues, 1300);
    expect(target?.id).toBe('cue-1');
    expect(target?.startMs).toBe(1000);
  });

  it('连续回退到首条后保持稳定且空列表返回 null', () => {
    const first = findPrevTimelineCue(cues, 5300);
    expect(first?.id).toBe('cue-1');
    const afterJumpWithOffset = findPrevTimelineCue(cues, (first?.startMs ?? 0) + 300);
    expect(afterJumpWithOffset?.id).toBe('cue-1');
    expect(findPrevTimelineCue([], 1000)).toBeNull();
  });

  it('重叠活跃条目取最大 startMs 作为 pivot', () => {
    const overlapping: TimelineCue[] = [
      { id: 'a', startMs: 1000, endMs: 9000, label: 'a', meta: '' },
      { id: 'b', startMs: 2000, endMs: 9000, label: 'b', meta: '' },
      { id: 'c', startMs: 6000, endMs: 9000, label: 'c', meta: '' },
    ];
    const target = findPrevTimelineCue(overlapping, 6500);
    expect(target?.id).toBe('b');
    expect(target?.startMs).toBe(2000);
  });
});

describe('resolveCompletedJobIdForAssFile 同名改内容隔离反例', () => {
  const job1 = { id: 'job-1', fileName: 'ep01.ass', status: 'done', expiresAt: null };
  const legacy = { id: 'job-legacy', fileName: 'ep01.ass', status: 'done', expiresAt: null };
  const bindings = { 'job-1': { fileId: 'f1', content: 'v1' } };
  const fileA = { id: 'f1', fileName: 'ep01.ass', content: 'v1' };
  const fileB = { id: 'f2', fileName: 'ep01.ass', content: 'v2' };

  it('同名不同内容不命中已绑定旧任务，切回原文件仍可命中', () => {
    expect(resolveCompletedJobIdForAssFile(fileB, job1, [job1], 1000, bindings)).toBeNull();
    expect(resolveCompletedJobIdForAssFile(fileA, job1, [job1], 1000, bindings)).toBe('job-1');
  });

  it('无会话绑定的跨刷新历史任务仍按 fileName 兜底匹配', () => {
    expect(resolveCompletedJobIdForAssFile(fileB, legacy, [legacy], 1000, bindings)).toBe(
      'job-legacy',
    );
    expect(resolveCompletedJobIdForAssFile(fileA, null, [legacy], 1000, {})).toBe('job-legacy');
  });
});

describe('PgsVideoPreviewCard 产物过期联动反例', () => {
  let restoreDom: (() => void) | null = null;

  beforeEach(() => {
    const installed = installFakeDom();
    restoreDom = installed.restore;
  });

  afterEach(() => {
    restoreDom?.();
    restoreDom = null;
  });

  async function switchToPgs(
    React: typeof import('react'),
    container: FakeDomElement,
  ) {
    const pgsButton = findElement(
      container,
      (element) =>
        element.tagName === 'BUTTON' && collectText(element).includes('真实 PGS 位图'),
    );
    expect(pgsButton).not.toBeNull();
    const onClick = getReactProps(pgsButton as FakeDomElement).onClick as
      | (() => void)
      | undefined;
    expect(onClick).toBeTypeOf('function');
    await React.act(async () => {
      onClick?.();
      await flushMicrotasks();
    });
    await React.act(async () => {
      await flushMicrotasks();
    });
  }

  it('downloadPgsSup 返回 410 时回调 onArtifactExpired(jobId)', async () => {
    apiMocks.downloadPgsSup.mockRejectedValueOnce(new PgsApiError(410, '产物已过期'));
    const onArtifactExpired = vi.fn();
    const { React, container, unmount } = await mountCard({
      assContent: '',
      targetResolution: '1920x1080',
      completedJobId: 'job-old-410',
      onArtifactExpired,
    });

    await switchToPgs(React, container);

    expect(onArtifactExpired).toHaveBeenCalledTimes(1);
    expect(onArtifactExpired).toHaveBeenCalledWith('job-old-410');
    await unmount();
  });

  it('downloadPgsSup 返回非 410 瞬时错误时保留错误提示与重试且不回调过期', async () => {
    apiMocks.downloadPgsSup.mockRejectedValueOnce(new PgsApiError(500, '临时错误'));
    const onArtifactExpired = vi.fn();
    const { React, container, unmount } = await mountCard({
      assContent: '',
      targetResolution: '1920x1080',
      completedJobId: 'job-old-500',
      onArtifactExpired,
    });

    await switchToPgs(React, container);

    expect(onArtifactExpired).not.toHaveBeenCalled();
    expect(collectText(container)).toContain('读取 .sup 失败：临时错误');
    expect(collectText(container)).toContain('重试');
    await unmount();
  });
});

describe('PgsVideoPreviewCard 舞台挂载与层级反例', () => {
  const TAURI_SOURCE: VideoSource = {
    kind: 'web-blob',
    objectUrl: 'blob:demo',
    name: 'demo.mp4',
  };
  let restoreDom: (() => void) | null = null;
  let fakeDoc: FakeDomDocument | null = null;

  beforeEach(() => {
    const installed = installFakeDom();
    restoreDom = installed.restore;
    fakeDoc = installed.doc;
  });

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      const unmount = activeHarnesses.pop();
      if (unmount) await unmount();
    }
    restoreDom?.();
    restoreDom = null;
    fakeDoc = null;
  });

  it('DOM 顺序：<video> 位于 freezeCanvas 之前，首帧 0×0 时仍挂载', async () => {
    useVideoPreviewStore.getState().setVideoSource(TAURI_SOURCE);
    const { container, unmount } = await mountCard({
      assContent: '',
      targetResolution: '1920x1080',
      completedJobId: null,
    });
    const elements = findElements(container, () => true);
    const videoIndex = elements.findIndex((element) => element.tagName === 'VIDEO');
    const freezeCanvasIndex = elements.findIndex((element) => element.tagName === 'CANVAS');
    expect(videoIndex).toBeGreaterThanOrEqual(0);
    expect(freezeCanvasIndex).toBeGreaterThan(videoIndex);
    expect(collectText(container)).toContain('正在测量预览画布…');
    await unmount();
  });

  it('首帧 0×0 时 <video> 即挂载并同步 muted/volume/playbackRate', async () => {
    useVideoPreviewStore.setState({
      playbackRate: 1.5,
      volume: 0.4,
      muted: true,
    });
    useVideoPreviewStore.getState().setVideoSource(TAURI_SOURCE);
    const { container, unmount } = await mountCard({
      assContent: '',
      targetResolution: '1920x1080',
      completedJobId: null,
    });

    const video = findElement(container, (element) => element.tagName === 'VIDEO');
    expect(video).not.toBeNull();
    expect(video?.playbackRate).toBe(1.5);
    expect(video?.volume).toBe(0.4);
    expect(video?.muted).toBe(true);
    expect(video?.parentNode).not.toBeNull();
    expect(collectText(container)).toContain('正在测量预览画布…');
    await unmount();
  });

  it('首帧 0×0 进入 PGS 模式时画布仍渲染并调用 renderPgsDisplaySetToCanvas', async () => {
    const fakeTrack = {
      videoWidth: 1920,
      videoHeight: 1080,
      visibleCueCount: 1,
      warnings: [],
      durationMs: 5000,
      displaySets: [
        {
          ptsMs: 0,
          endMs: null,
          videoWidth: 1920,
          videoHeight: 1080,
          items: [],
          palette: [],
        },
      ],
    } as unknown as PgsTrack;
    decoderMocks.decodePgsSup.mockReturnValue(fakeTrack);
    decoderMocks.findActivePgsDisplaySet.mockImplementation(
      (_track: PgsTrack, timeMs: number) =>
        timeMs < 2000 ? (fakeTrack.displaySets[0] ?? null) : null,
    );
    apiMocks.downloadPgsSup.mockResolvedValue(new Blob([new Uint8Array([0])]));

    useVideoPreviewStore.getState().setVideoSource(TAURI_SOURCE);
    const { React, container, unmount } = await mountCard({
      assContent: '',
      targetResolution: '1920x1080',
      completedJobId: 'job-pgs-1',
    });

    const pgsButton = findElement(
      container,
      (element) =>
        element.tagName === 'BUTTON' && collectText(element).includes('真实 PGS 位图'),
    );
    expect(pgsButton).not.toBeNull();
    const onClick = getReactProps(pgsButton as FakeDomElement).onClick as
      | (() => void)
      | undefined;
    expect(onClick).toBeTypeOf('function');

    await React.act(async () => {
      onClick?.();
      await flushMicrotasks();
    });
    await React.act(async () => {
      await flushMicrotasks();
    });

    const canvases = findElements(container, (element) => element.tagName === 'CANVAS');
    expect(canvases.length).toBeGreaterThanOrEqual(2);
    expect(fakeDoc?.createdElements.some((element) => element.tagName === 'CANVAS')).toBe(true);
    expect(decoderMocks.renderPgsDisplaySetToCanvas).toHaveBeenCalled();
    const lastCall = decoderMocks.renderPgsDisplaySetToCanvas.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe(canvases[canvases.length - 1] ?? canvases[1]);
    expect(lastCall?.[1]).toBe(fakeTrack.displaySets[0]);
    expect(lastCall?.[2]).toBe(1920);
    expect(lastCall?.[3]).toBe(1080);

    await React.act(async () => {
      useVideoPreviewStore.getState().setPlaybackTimeMs(9999);
      await flushMicrotasks();
    });
    const clearCall = decoderMocks.renderPgsDisplaySetToCanvas.mock.calls.at(-1);
    expect(clearCall?.[1]).toBeNull();

    await unmount();
  });
});
