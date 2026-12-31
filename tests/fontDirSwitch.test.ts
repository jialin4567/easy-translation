import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppInfo } from '@/lib/tauri';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
}));

const dialogMocks = vi.hoisted(() => ({
  open: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  pushToast: vi.fn(),
}));

const pipelineUiMocks = vi.hoisted(() => ({
  markStepStatus: vi.fn(),
  setHeaderActions: vi.fn(),
  clearHeaderActions: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
  isTauri: coreMocks.isTauri,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: dialogMocks.open,
  save: vi.fn(),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    toasts: [],
    pushToast: toastMocks.pushToast,
    dismissToast: vi.fn(),
  }),
  ToastContainer: () => null,
}));

vi.mock('@/components/PipelineUiContext', () => ({
  usePipelineUi: () => ({
    markStepStatus: pipelineUiMocks.markStepStatus,
    setHeaderActions: pipelineUiMocks.setHeaderActions,
    clearHeaderActions: pipelineUiMocks.clearHeaderActions,
  }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('@/modules/pipeline/store', () => ({
  acknowledgeRelayFiles: vi.fn(async () => ({ persisted: true })),
  ensurePipelineStoreHydrated: vi.fn(async () => undefined),
  getStagedFiles: vi.fn(() => []),
  stageFilesForStep: vi.fn(async () => ({ persisted: true })),
  usePipelineStore: (selector: (state: { hydrated: boolean }) => unknown) =>
    selector({ hydrated: true }),
}));

vi.mock('@/lib/llm/desktopVaultBridge', () => ({
  refreshAppPresetsFromBackend: vi.fn(async () => undefined),
}));

vi.mock('@/modules/video-preview/useVideoPlayback', () => ({
  useVideoPlayback: () => ({
    timeMs: 0,
    videoWidth: 0,
    videoHeight: 0,
    playbackSession: null,
    hasFreezeFrame: false,
    togglePlay: vi.fn(),
    pause: vi.fn(),
    seekToMs: vi.fn(),
    seekHandlers: {},
    jumpToCueMs: vi.fn(),
    onLoadedMetadata: vi.fn(),
    onTimeUpdate: vi.fn(),
    onEnded: vi.fn(),
    onError: vi.fn(),
  }),
}));

vi.mock('@/modules/video-preview/VideoPlayerBar', () => ({
  VideoPlayerBar: () => null,
}));

import { AssWorkspace } from '@/modules/ass-converter/AssWorkspace';
import { clearServerFontCatalogCache } from '@/modules/ass-converter/fontLoader';
import { FontCheckCard } from '@/modules/ass-to-pgs/components/FontCheckCard';
import { resetAppInfoCache } from '@/lib/useAppInfo';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
  dispatchEvent(event: unknown): boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  contains(child: unknown): boolean;
  compareDocumentPosition(): number;
  getBoundingClientRect(): { top: number; left: number; width: number; height: number };
  focus(): void;
  blur(): void;
  remove(): void;
  disabled?: boolean;
  value?: string;
  checked?: boolean;
  type?: string;
  [key: string]: unknown;
}

interface FakeDomDocument {
  nodeType: number;
  documentElement: FakeDomElement;
  head: FakeDomElement;
  body: FakeDomElement;
  activeElement: FakeDomElement | null;
  defaultView: FakeDomWindow | null;
  createElement(tag: string): FakeDomElement;
  createElementNS(namespace: string, tag: string): FakeDomElement;
  createTextNode(text: string): FakeDomTextNode;
  createComment(text: string): FakeDomTextNode;
  createDocumentFragment(): FakeDomElement;
  getElementById(id: string): null;
  querySelector(selector: string): null;
  querySelectorAll(selector: string): [];
  addEventListener(): void;
  removeEventListener(): void;
  implementation: { createHTMLDocument(): FakeDomDocument };
}

interface FakeDomWindow {
  document: FakeDomDocument;
  navigator: { userAgent: string };
  localStorage: MemoryStorage;
  addEventListener(type: string, listener: unknown): void;
  removeEventListener(type: string, listener: unknown): void;
  dispatchEvent(event: { type: string }): boolean;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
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

function isTextNode(node: FakeDomNode): node is FakeDomTextNode {
  return node.nodeType === 3 || node.nodeType === 8;
}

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
      return element.insertBefore(child, null);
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
        if (!isTextNode(child)) element.children.splice(index, 0, child);
      } else {
        element.childNodes.push(child);
        if (!isTextNode(child)) element.children.push(child);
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
      if (!listener) return;
      const set = listeners.get(type) ?? new Set<unknown>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent() {
      return true;
    },
    setAttribute(name, value) {
      const key = name.toLowerCase();
      attributes.set(key, String(value));
      if (key === 'disabled') element.disabled = true;
    },
    getAttribute(name) {
      return attributes.has(name.toLowerCase()) ? (attributes.get(name.toLowerCase()) as string) : null;
    },
    removeAttribute(name) {
      const key = name.toLowerCase();
      attributes.delete(key);
      if (key === 'disabled') element.disabled = false;
    },
    hasAttribute(name) {
      return attributes.has(name.toLowerCase());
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
    focus() {
      doc.activeElement = element;
    },
    blur() {
      if (doc.activeElement === element) doc.activeElement = null;
    },
    remove() {
      element.parentNode?.removeChild(element);
    },
  };

  if (tag.toLowerCase() === 'input') {
    element.value = '';
    element.checked = false;
    element.disabled = false;
    element.type = 'text';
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
      get: () => element.children.filter((child) => child.tagName === 'OPTION'),
    });
    element.multiple = false;
    element.size = 0;
  }
  if (tag.toLowerCase() === 'canvas') {
    element.width = 300;
    element.height = 150;
    element.getContext = vi.fn(() => null);
  }
  return element;
}

function installFakeDom(): { doc: FakeDomDocument; win: FakeDomWindow } {
  const doc: FakeDomDocument = {
    nodeType: 9,
    documentElement: undefined as unknown as FakeDomElement,
    head: undefined as unknown as FakeDomElement,
    body: undefined as unknown as FakeDomElement,
    activeElement: null,
    defaultView: null,
    createElement(tag) {
      return createFakeElement(tag, doc);
    },
    createElementNS(_namespace, tag) {
      return createFakeElement(tag, doc);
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
    createDocumentFragment() {
      const fragment = createFakeElement('#document-fragment', doc);
      fragment.nodeType = 11;
      return fragment;
    },
    getElementById() {
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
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

  class FakeNode {}
  class FakeElement {}
  class FakeHTMLElement {}
  class FakeEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  }
  const windowListeners = new Map<string, Set<(event: { type: string }) => void>>();
  const win: FakeDomWindow = {
    document: doc,
    navigator: { userAgent: 'node' },
    localStorage: new MemoryStorage(),
    addEventListener(type, listener) {
      if (typeof listener !== 'function') return;
      const set = windowListeners.get(type) ?? new Set<(event: { type: string }) => void>();
      set.add(listener as (event: { type: string }) => void);
      windowListeners.set(type, set);
    },
    removeEventListener(type, listener) {
      if (typeof listener !== 'function') return;
      windowListeners.get(type)?.delete(listener as (event: { type: string }) => void);
    },
    dispatchEvent(event) {
      for (const listener of [...(windowListeners.get(event.type) ?? [])]) listener(event);
      return true;
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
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

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', win.navigator);
  vi.stubGlobal('localStorage', win.localStorage);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeHTMLElement);
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('Event', FakeEvent);
  vi.stubGlobal('KeyboardEvent', FakeEvent);
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);
  return { doc, win };
}

function collectText(node: FakeDomNode): string {
  if (isTextNode(node)) return node.nodeValue;
  const childText = node.childNodes.map((child) => collectText(child)).join('');
  return childText || (typeof node.textContent === 'string' ? node.textContent : '');
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function findElements(
  root: FakeDomNode,
  predicate: (element: FakeDomElement) => boolean,
): FakeDomElement[] {
  const results: FakeDomElement[] = [];
  if (isTextNode(root)) return results;
  if (predicate(root)) results.push(root);
  for (const child of root.childNodes) {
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
  for (let index = 0; index < 30; index += 1) {
    await Promise.resolve();
  }
}

const activeUnmounts: Array<() => Promise<void>> = [];

async function mountComponent(
  component: React.ComponentType<Record<string, unknown>>,
  props: Record<string, unknown>,
) {
  const ReactDomClient = await import('react-dom/client');
  const doc = (globalThis as unknown as { document: FakeDomDocument }).document;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = ReactDomClient.createRoot(container as unknown as Element);
  await React.act(async () => {
    root.render(React.createElement(component, props));
    await flushMicrotasks();
  });
  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await React.act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
    const index = activeUnmounts.indexOf(unmount);
    if (index >= 0) activeUnmounts.splice(index, 1);
  };
  activeUnmounts.push(unmount);
  return { container, unmount };
}

async function clickButtonByText(container: FakeDomElement, label: string): Promise<void> {
  const button = findElements(
    container,
    (element) => element.tagName === 'BUTTON' && normalizeText(collectText(element)) === label,
  )[0];
  if (!button) {
    throw new Error(`未找到按钮「${label}」：${normalizeText(collectText(container))}`);
  }
  const props = getReactProps(button);
  const onClick = props.onClick;
  if (typeof onClick !== 'function') throw new Error(`按钮「${label}」没有 onClick`);
  await React.act(async () => {
    (onClick as (event: unknown) => void)({
      preventDefault() {},
      stopPropagation() {},
      currentTarget: button,
      target: button,
    });
    await flushMicrotasks();
  });
}

function makeInfo(overrides: Partial<AppInfo> = {}): AppInfo {
  return {
    productName: '字幕大师',
    version: '1.3.1',
    portable: false,
    dataDir: '/data',
    customFontsDir: '/old/fonts',
    customFontsDirs: ['/old/fonts', '/install/fonts'],
    defaultCustomFontsDir: '/default/fonts',
    customFontsDirOverridden: false,
    builtinFontsDir: '/builtin/fonts',
    pgsTmpDir: '/tmp/pgs',
    webviewDataDir: null,
    ...overrides,
  };
}

function rawFont(source: 'builtin' | 'custom', family: string) {
  return {
    source,
    file: `${family}.ttf`,
    family,
    url: `/api/fonts/file?source=${source}&file=${encodeURIComponent(`${family}.ttf`)}`,
    label: family,
    langGroup: source === 'custom' ? 'zh' : 'other',
    format: 'ttf',
    size: 1024,
    mtimeMs: 1,
  };
}

function rawCatalog(
  fonts: ReturnType<typeof rawFont>[],
  builtinCount: number,
  customCount: number,
) {
  return {
    fonts,
    dirs: { builtin_count: builtinCount, custom_count: customCount },
  };
}

function makeCardProps(onRecheck: () => void) {
  return {
    status: 'idle',
    result: null,
    source: null,
    error: null,
    rescanning: false,
    serverCheckAvailable: true,
    onRecheck,
    onRescanFonts: vi.fn(),
    strategy: 'guide',
    onStrategyChange: vi.fn(),
    fallbackFont: '',
    onFallbackChange: vi.fn(),
    ignoreConfirmed: false,
    onIgnoreConfirmedChange: vi.fn(),
  };
}

const oldCatalogResponse = rawCatalog([rawFont('custom', 'Old Font')], 9, 9);

beforeEach(() => {
  coreMocks.invoke.mockReset();
  coreMocks.isTauri.mockReset();
  coreMocks.isTauri.mockReturnValue(true);
  dialogMocks.open.mockReset();
  toastMocks.pushToast.mockClear();
  pipelineUiMocks.markStepStatus.mockClear();
  pipelineUiMocks.setHeaderActions.mockClear();
  pipelineUiMocks.clearHeaderActions.mockClear();
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
  const { win } = installFakeDom();
  (win as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: vi.fn() };
  resetAppInfoCache();
  clearServerFontCatalogCache();
});

afterEach(async () => {
  while (activeUnmounts.length > 0) {
    const unmount = activeUnmounts.pop();
    if (unmount) await unmount();
  }
  resetAppInfoCache();
  clearServerFontCatalogCache();
  vi.unstubAllGlobals();
});

describe('自定义字体目录切换跨页一致性', () => {
  it('FontCheckCard 卸载后延迟完成的目录切换仍会提交失效与 AppInfo，并自动忽略旧 list_fonts A', async () => {
    const baseInfo = makeInfo();
    const nextInfo = makeInfo({
      customFontsDir: '/new/fonts',
      customFontsDirs: ['/new/fonts', '/install/fonts'],
      customFontsDirOverridden: true,
    });
    const newCatalogResponse = rawCatalog(
      [rawFont('custom', 'New Font A'), rawFont('builtin', 'New Font B')],
      5,
      2,
    );
    const setDeferred = createDeferred<AppInfo>();
    const listDeferreds: Deferred<unknown>[] = [];
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'app_info') return Promise.resolve(baseInfo);
      if (command === 'set_custom_fonts_dir') return setDeferred.promise;
      if (command === 'list_fonts') {
        const deferred = createDeferred<unknown>();
        listDeferreds.push(deferred);
        return deferred.promise;
      }
      return Promise.resolve(undefined);
    });
    dialogMocks.open.mockResolvedValueOnce('/new/fonts');
    const onRecheck = vi.fn();
    const card = await mountComponent(
      FontCheckCard as unknown as React.ComponentType<Record<string, unknown>>,
      makeCardProps(onRecheck),
    );

    await clickButtonByText(card.container, '更改目录');
    expect(coreMocks.invoke).toHaveBeenCalledWith('set_custom_fonts_dir', {
      path: '/new/fonts',
    });
    await card.unmount();

    const workspace = await mountComponent(
      AssWorkspace as unknown as React.ComponentType<Record<string, unknown>>,
      {},
    );
    expect(listDeferreds).toHaveLength(1);

    await React.act(async () => {
      setDeferred.resolve(nextInfo);
      await flushMicrotasks();
    });
    expect(onRecheck).not.toHaveBeenCalled();
    expect(listDeferreds).toHaveLength(2);

    await React.act(async () => {
      listDeferreds[0].resolve(oldCatalogResponse);
      await flushMicrotasks();
    });
    let text = normalizeText(collectText(workspace.container));
    expect(text).toContain('/new/fonts');
    expect(text).not.toContain('内置 9 · 自定义 9');
    expect(text).not.toContain('Old Font');

    await React.act(async () => {
      listDeferreds[1].resolve(newCatalogResponse);
      await flushMicrotasks();
    });
    text = normalizeText(collectText(workspace.container));
    expect(text).toContain('内置 5 · 自定义 2');
    expect(text).toContain('New Font A');
    expect(text).not.toContain('Old Font');
  });

  it('AssWorkspace 目录写入成功但 list_fonts 刷新失败时保留新路径、清空旧字体计数并提示刷新失败', async () => {
    const baseInfo = makeInfo();
    const nextInfo = makeInfo({
      customFontsDir: '/new/fonts',
      customFontsDirs: ['/new/fonts', '/install/fonts'],
      customFontsDirOverridden: true,
    });
    const oldResponse = rawCatalog([rawFont('custom', 'Old Dir Font')], 8, 4);
    let listFontsCalls = 0;
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'app_info') return Promise.resolve(baseInfo);
      if (command === 'set_custom_fonts_dir') return Promise.resolve(nextInfo);
      if (command === 'list_fonts') {
        listFontsCalls += 1;
        if (listFontsCalls === 1) return Promise.resolve(oldResponse);
        return Promise.reject(new Error('list fonts exploded'));
      }
      return Promise.resolve(undefined);
    });
    dialogMocks.open.mockResolvedValueOnce('/new/fonts');
    const workspace = await mountComponent(
      AssWorkspace as unknown as React.ComponentType<Record<string, unknown>>,
      {},
    );
    await React.act(async () => {
      await flushMicrotasks();
    });

    let text = normalizeText(collectText(workspace.container));
    expect(text).toContain('内置 8 · 自定义 4');
    expect(text).toContain('Old Dir Font');

    await clickButtonByText(workspace.container, '更改目录');
    await React.act(async () => {
      await flushMicrotasks();
    });

    expect(listFontsCalls).toBe(2);
    text = normalizeText(collectText(workspace.container));
    expect(text).toContain('/new/fonts');
    expect(text).toContain('内置 0 · 自定义 0');
    expect(text).not.toContain('内置 8 · 自定义 4');
    expect(text).not.toContain('Old Dir Font');

    const refreshFailureToast = toastMocks.pushToast.mock.calls.find(
      ([message, kind]) =>
        kind === 'err' &&
        typeof message === 'string' &&
        message.includes('字体目录已更新为 /new/fonts，但刷新字体清单失败：'),
    );
    expect(refreshFailureToast).toBeDefined();
    expect(String(refreshFailureToast?.[0])).toContain('list fonts exploded');
    expect(
      toastMocks.pushToast.mock.calls.some(([message]) =>
        String(message).includes('更改字体目录失败'),
      ),
    ).toBe(false);
  });
});
