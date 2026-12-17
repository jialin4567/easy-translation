import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  McpClientConfigPreview,
  McpSettingsModal,
  McpSingleFlightGate,
  attemptMcpDialogClose,
  buildApplyAdvancedPatch,
  buildClearTokenPatch,
  buildMcpClientConfig,
  buildToggleAutoStartPatch,
  buildToggleEnabledPatch,
  canCloseMcpDialog,
  generateAuthToken,
  getAuthTokenStatusLabel,
  isCryptoRandomAvailable,
  submitMcpSettingsPatch,
} from '@/components/McpSettingsModal';
import type { McpStatusSnapshot, McpSettingsUpdate } from '@/lib/tauri';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => false),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
  isTauri: coreMocks.isTauri,
}));

function makeSnapshot(overrides: Partial<McpStatusSnapshot> = {}): McpStatusSnapshot {
  return {
    enabled: true,
    autoStart: false,
    port: 8901,
    hasAuthToken: true,
    running: true,
    endpointUrl: 'http://127.0.0.1:8901/mcp',
    lastError: null,
    toolCount: 2,
    tools: [
      { name: 'clean_subtitle', description: '清理字幕' },
      { name: 'render_pgs', description: '渲染 PGS' },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  coreMocks.isTauri.mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('token update intent', () => {
  it('sends only enabled in the patch argument and never includes token clear', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    const updated = makeSnapshot({ enabled: false, running: false });
    coreMocks.invoke.mockResolvedValue(updated);
    const { updateMcpSettings } = await import('@/lib/tauri');

    const patch = buildToggleEnabledPatch(false);
    expect(patch).toEqual({ enabled: false });
    expect(Object.keys(patch)).toEqual(['enabled']);
    expect('authTokenAction' in patch).toBe(false);

    const result = await updateMcpSettings(patch);
    expect(coreMocks.invoke).toHaveBeenCalledWith('mcp_update_settings', {
      patch: { enabled: false },
    });
    expect(result).toEqual(updated);
  });

  it('sends only autoStart for auto-start toggle and keeps saved token untouched', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    coreMocks.invoke.mockResolvedValue(makeSnapshot({ autoStart: true }));
    const { updateMcpSettings } = await import('@/lib/tauri');

    const patch = buildToggleAutoStartPatch(true);
    expect(patch).toEqual({ autoStart: true });
    expect(Object.keys(patch)).toEqual(['autoStart']);
    expect('port' in patch).toBe(false);
    expect('authTokenAction' in patch).toBe(false);

    await updateMcpSettings(patch);
    expect(coreMocks.invoke).toHaveBeenCalledWith('mcp_update_settings', {
      patch: { autoStart: true },
    });
  });

  it('uses explicit keep/set/clear token intents for advanced settings', () => {
    expect(buildApplyAdvancedPatch(9000, '')).toEqual({ port: 9000 });
    expect('authTokenAction' in buildApplyAdvancedPatch(9000, '')).toBe(false);
    expect(buildApplyAdvancedPatch(9000, 'new-token')).toEqual({
      port: 9000,
      authTokenAction: { mode: 'set', token: 'new-token' },
    });
    expect(buildClearTokenPatch()).toEqual({ authTokenAction: { mode: 'clear' } });
    expect(getAuthTokenStatusLabel(true)).toBe('已配置鉴权 Token');
    expect(getAuthTokenStatusLabel(false)).toBe('未配置鉴权 Token');
  });

  it('does not fall back to Math.random when crypto.getRandomValues is unavailable', () => {
    const randomSpy = vi.spyOn(Math, 'random');
    vi.stubGlobal('crypto', undefined);

    expect(isCryptoRandomAvailable()).toBe(false);
    expect(generateAuthToken()).toBeNull();
    expect(randomSpy).not.toHaveBeenCalled();

    vi.stubGlobal('crypto', {});
    expect(generateAuthToken()).toBeNull();
    expect(randomSpy).not.toHaveBeenCalled();
  });

  it('generates a token with crypto.getRandomValues when available', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(0xab);
        return bytes;
      },
    });
    expect(isCryptoRandomAvailable()).toBe(true);
    expect(generateAuthToken()).toBe(`smcp_${'ab'.repeat(24)}`);
  });
});

describe('pending save', () => {
  it('rejects Escape, overlay, and close button attempts while busy', () => {
    const onClose = vi.fn();

    expect(canCloseMcpDialog(true)).toBe(false);
    expect(attemptMcpDialogClose(true, onClose)).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    expect(canCloseMcpDialog(false)).toBe(true);
    expect(attemptMcpDialogClose(false, onClose)).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('blocks a second write while the first is pending and allows retry after finish', async () => {
    const gate = new McpSingleFlightGate();
    const writes: McpSettingsUpdate[] = [];
    let resolveFirst!: (snapshot: McpStatusSnapshot) => void;
    const pending = new Promise<McpStatusSnapshot>((resolve) => {
      resolveFirst = resolve;
    });
    const onClose = vi.fn();

    const startWrite = (patch: McpSettingsUpdate) => {
      if (!gate.tryStart()) return 'rejected' as const;
      writes.push(patch);
      void submitMcpSettingsPatch(patch, () => pending).finally(() => gate.finish());
      return 'started' as const;
    };

    expect(startWrite(buildToggleEnabledPatch(false))).toBe('started');
    expect(gate.isBusy).toBe(true);
    expect(startWrite(buildToggleEnabledPatch(true))).toBe('rejected');
    expect(writes).toHaveLength(1);

    expect(attemptMcpDialogClose(gate.isBusy, onClose)).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    resolveFirst(makeSnapshot({ enabled: false, running: false }));
    await pending;
    await Promise.resolve();
    expect(gate.isBusy).toBe(false);
    expect(attemptMcpDialogClose(gate.isBusy, onClose)).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('returns the server-confirmed snapshot on success and error text on failure', async () => {
    const confirmed = makeSnapshot({ enabled: true, running: true });
    const success = await submitMcpSettingsPatch(
      buildToggleEnabledPatch(true),
      vi.fn().mockResolvedValue(confirmed),
    );
    expect(success).toEqual({ ok: true, snapshot: confirmed });

    const failure = await submitMcpSettingsPatch(
      buildToggleEnabledPatch(true),
      vi.fn().mockRejectedValue(new Error('写入失败')),
    );
    expect(failure).toEqual({ ok: false, error: '写入失败' });
    expect('snapshot' in failure).toBe(false);
  });

  it('locks close button, Escape, overlay, and duplicate submits while a save is pending in the rendered modal', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    let resolveSave!: (snapshot: McpStatusSnapshot) => void;
    const pendingSave = new Promise<McpStatusSnapshot>((resolve) => {
      resolveSave = resolve;
    });
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'mcp_get_status') {
        return Promise.resolve(makeSnapshot({ enabled: false, running: false, hasAuthToken: false }));
      }
      if (command === 'mcp_update_settings') {
        return pendingSave;
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const onClose = vi.fn();
    const dom = await mountMcpModal(onClose);
    try {
      const saveButton = dom.findButton('应用并保存');
      const closeButton = dom.findButton('关闭');
      const overlay = dom.findByRole('presentation');

      await dom.click(saveButton);
      expect(closeButton.disabled).toBe(true);
      expect(coreMocks.invoke).toHaveBeenCalledTimes(2); // get_status + 1 update_settings

      // 保存未落盘期间，重复点击保存、点击遮罩、点击关闭按钮、按 Escape 均不得触发二次写入或关闭弹窗。
      await dom.click(saveButton);
      await dom.click(closeButton);
      await dom.click(overlay);
      await dom.pressEscape();
      expect(coreMocks.invoke).toHaveBeenCalledTimes(2);
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => {
        resolveSave(makeSnapshot({ enabled: false, running: false, hasAuthToken: false }));
        await pendingSave;
      });
      expect(closeButton.disabled).toBe(false);

      await dom.pressEscape();
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await dom.unmount();
    }
  });
});

describe('client config', () => {
  it('shows configured status on reopen without confirmed token and never outputs unauthenticated config', () => {
    const snapshot = makeSnapshot({ hasAuthToken: true });
    const model = buildMcpClientConfig(snapshot, null, false);

    expect(model.description).toContain('已启用鉴权，请填入您保存的 Token');
    expect(model.description).not.toContain('无需额外请求头');
    expect(model.copyLabel).toBe('复制 JSON 模板');

    const parsed = JSON.parse(model.visibleJson) as {
      mcpServers: Record<string, { headers?: { Authorization: string } }>;
    };
    expect(parsed.mcpServers['subtitle-master'].headers?.Authorization).toBe(
      'Bearer <YOUR_MCP_TOKEN>',
    );

    const markup = renderToStaticMarkup(
      createElement(McpClientConfigPreview, {
        snapshot,
        confirmedToken: null,
        tokenVisible: false,
        loading: false,
        onCopy: vi.fn(),
      }),
    );
    expect(markup).toContain('已启用鉴权，请填入您保存的 Token');
    expect(markup).not.toContain('无需额外请求头');
  });

  it('outputs standard JSON without headers when no token is configured', () => {
    const snapshot = makeSnapshot({ hasAuthToken: false });
    const model = buildMcpClientConfig(snapshot, 'should-not-leak', false);
    const parsed = JSON.parse(model.visibleJson) as {
      mcpServers: Record<string, { headers?: unknown; url: string }>;
    };
    expect(parsed.mcpServers['subtitle-master'].headers).toBeUndefined();
    expect(model.visibleJson).not.toContain('should-not-leak');
    expect(model.copyLabel).toBe('复制 JSON 配置');
  });

  it('hides confirmed token by default, masks pre output, and keeps copy/template JSON valid', () => {
    const snapshot = makeSnapshot({ hasAuthToken: true });
    const confirmedToken = 'confirmed"secret\\token';
    const draft = 'draft"value\\with\\quotes';
    const hidden = buildMcpClientConfig(snapshot, confirmedToken, false);

    expect(hidden.visibleJson).not.toContain(confirmedToken);
    expect(hidden.visibleJson).not.toContain(draft);
    expect(hidden.visibleJson).toContain('Bearer ••••••••');
    expect(hidden.copyLabel).toBe('复制含 Token 配置');

    const hiddenParsed = JSON.parse(hidden.visibleJson) as {
      mcpServers: Record<string, { headers?: { Authorization: string } }>;
    };
    expect(hiddenParsed.mcpServers['subtitle-master'].headers?.Authorization).toBe(
      'Bearer ••••••••',
    );

    const copyParsed = JSON.parse(hidden.copyJson) as {
      mcpServers: Record<string, { headers?: { Authorization: string } }>;
    };
    expect(copyParsed.mcpServers['subtitle-master'].headers?.Authorization).toBe(
      `Bearer ${confirmedToken}`,
    );

    const markupHidden = renderToStaticMarkup(
      createElement(McpClientConfigPreview, {
        snapshot,
        confirmedToken,
        tokenVisible: false,
        loading: false,
        onCopy: vi.fn(),
      }),
    );
    expect(markupHidden).not.toContain('confirmed&quot;secret');
    expect(markupHidden).not.toContain('confirmed"secret');
    expect(markupHidden).toContain('••••••••');

    const visible = buildMcpClientConfig(snapshot, confirmedToken, true);
    expect(visible.visibleJson).toContain(JSON.stringify(`Bearer ${confirmedToken}`).slice(1, -1));
    expect(() => JSON.parse(visible.visibleJson)).not.toThrow();
    expect(() => JSON.parse(visible.copyJson)).not.toThrow();

    const markupVisible = renderToStaticMarkup(
      createElement(McpClientConfigPreview, {
        snapshot,
        confirmedToken,
        tokenVisible: true,
        loading: false,
        onCopy: vi.fn(),
      }),
    );
    expect(markupVisible).not.toContain('••••••••');
    expect(markupVisible).toContain('secret');
    expect(markupVisible).toContain('token');
  });

  it('never leaks failed draft token and shows loading/no-snapshot preview without default config', () => {
    const snapshot = makeSnapshot({ hasAuthToken: true });
    const failedDraft = 'bad"draft\\token';
    const model = buildMcpClientConfig(snapshot, null, false);
    expect(model.visibleJson).not.toContain(failedDraft);
    expect(() => JSON.parse(model.visibleJson)).not.toThrow();

    const loadingMarkup = renderToStaticMarkup(
      createElement(McpClientConfigPreview, {
        snapshot: null,
        confirmedToken: null,
        tokenVisible: false,
        loading: true,
        onCopy: vi.fn(),
      }),
    );
    expect(loadingMarkup).toContain('正在读取已确认的服务状态');
    expect(loadingMarkup).not.toContain('可直接连接');
    expect(loadingMarkup).not.toContain('<pre');

    const failedMarkup = renderToStaticMarkup(
      createElement(McpClientConfigPreview, {
        snapshot: null,
        confirmedToken: null,
        tokenVisible: false,
        loading: false,
        onCopy: vi.fn(),
      }),
    );
    expect(failedMarkup).toContain('未能读取已确认的服务状态');
    expect(failedMarkup).not.toContain('可直接连接');
    expect(failedMarkup).not.toContain('<pre');
  });

  it('keeps JSON preview masked when clicking draft show after confirmed-A and only reveals via independent preview toggle', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    let currentSnapshot = makeSnapshot({ hasAuthToken: false });
    coreMocks.invoke.mockImplementation((command: string, args?: { patch?: McpSettingsUpdate }) => {
      if (command === 'mcp_get_status') {
        return Promise.resolve(currentSnapshot);
      }
      if (command === 'mcp_update_settings') {
        const patch = args?.patch;
        if (patch?.authTokenAction?.mode === 'set') {
          currentSnapshot = makeSnapshot({ hasAuthToken: true, port: patch.port ?? currentSnapshot.port });
        }
        return Promise.resolve(currentSnapshot);
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const dom = await mountMcpModal(vi.fn());
    try {
      const tokenInput = dom.findInputById('mcp-auth-token');
      await dom.typeInput(tokenInput, 'confirmed-A');
      await dom.click(dom.findButton('应用并保存'));

      // 保存 confirmed-A 后：预览默认脱敏，不含 confirmed-A 明文。
      const preAfterSave = dom.findFirstByTag('pre');
      expect(preAfterSave.textContent).toContain('Bearer ••••••••');
      expect(preAfterSave.textContent).not.toContain('confirmed-A');

      // 输入未保存草稿 draft-B 并点击输入框旁「显示」：仅输入框变为明文，JSON <pre> 仍脱敏且不含 A 或 B。
      await dom.typeInput(tokenInput, 'draft-B');
      await dom.click(dom.findButton('显示'));
      expect(tokenInput.type).toBe('text');
      expect(tokenInput.value).toBe('draft-B');
      expect(preAfterSave.textContent).toContain('Bearer ••••••••');
      expect(preAfterSave.textContent).not.toContain('confirmed-A');
      expect(preAfterSave.textContent).not.toContain('draft-B');

      // 只有点击预览区独立开关「显示预览中的 Token」才显示已确认的 confirmed-A（仍不含 draft-B）。
      await dom.click(dom.findButton('显示预览中的 Token'));
      expect(preAfterSave.textContent).toContain('Bearer confirmed-A');
      expect(preAfterSave.textContent).not.toContain('draft-B');

      // 保持预览区明文展开状态下保存新 Token draft-B，previewTokenVisible 必须自动重置为默认脱敏。
      await dom.click(dom.findButton('应用并保存'));
      expect(preAfterSave.textContent).toContain('Bearer ••••••••');
      expect(preAfterSave.textContent).not.toContain('draft-B');
      expect(dom.findButton('显示预览中的 Token').textContent.trim()).toBe('显示预览中的 Token');

      await dom.click(dom.findButton('显示预览中的 Token'));
      expect(preAfterSave.textContent).toContain('Bearer draft-B');
      await dom.click(dom.findButton('隐藏预览中的 Token'));
      expect(preAfterSave.textContent).toContain('Bearer ••••••••');
      expect(preAfterSave.textContent).not.toContain('draft-B');
    } finally {
      await dom.unmount();
    }
  });

  it('keeps JSON preview masked after saving a revealed draft-B and copies Bearer draft-B without leaking failed drafts', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    let shouldFailSave = false;
    coreMocks.invoke.mockImplementation((command: string, args?: { patch?: McpSettingsUpdate }) => {
      if (command === 'mcp_get_status') {
        return Promise.resolve(makeSnapshot({ hasAuthToken: false }));
      }
      if (command === 'mcp_update_settings') {
        if (shouldFailSave) {
          return Promise.reject(new Error('写入失败'));
        }
        return Promise.resolve(
          makeSnapshot({
            hasAuthToken: true,
            port: args?.patch?.port ?? 8901,
          }),
        );
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const dom = await mountMcpModal(vi.fn());
    try {
      const tokenInput = dom.findInputById('mcp-auth-token');
      await dom.typeInput(tokenInput, 'draft-B');
      await dom.click(dom.findButton('显示'));
      expect(tokenInput.type).toBe('text');

      await dom.click(dom.findButton('应用并保存'));
      const pre = dom.findFirstByTag('pre');
      expect(pre.textContent).toContain('Bearer ••••••••');
      expect(pre.textContent).not.toContain('draft-B');

      await dom.click(dom.findButton('复制含 Token 配置'));
      expect(dom.copiedTexts).toHaveLength(1);
      const copied = JSON.parse(dom.copiedTexts[0]) as {
        mcpServers: Record<string, { headers?: { Authorization: string } }>;
      };
      expect(copied.mcpServers['subtitle-master'].headers?.Authorization).toBe('Bearer draft-B');

      // 失败的草稿既不得覆盖预览，也不得污染复制输出。
      shouldFailSave = true;
      await dom.typeInput(tokenInput, 'failed-draft-C');
      await dom.click(dom.findButton('应用并保存'));
      expect(pre.textContent).toContain('Bearer ••••••••');
      expect(pre.textContent).not.toContain('failed-draft-C');
      await dom.click(dom.findButton('复制含 Token 配置'));
      const copiedAfterFailure = JSON.parse(dom.copiedTexts[1]) as {
        mcpServers: Record<string, { headers?: { Authorization: string } }>;
      };
      expect(copiedAfterFailure.mcpServers['subtitle-master'].headers?.Authorization).toBe(
        'Bearer draft-B',
      );
    } finally {
      await dom.unmount();
    }
  });
});

interface ListenerEntry {
  listener: (event: unknown) => void;
  capture: boolean;
}

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, ListenerEntry[]>();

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

  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null);
  }

  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (child.nodeType === 11) {
      const items = [...child.childNodes];
      for (const item of items) {
        this.insertBefore(item, refNode);
      }
      return child;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    if (!refNode) {
      this.childNodes.push(child);
    } else {
      const index = this.childNodes.indexOf(refNode);
      if (index === -1) {
        this.childNodes.push(child);
      } else {
        this.childNodes.splice(index, 0, child);
      }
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

  addEventListener(type: string, listener: (event: unknown) => void, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ listener, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | { capture?: boolean },
  ) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => !(entry.listener === listener && entry.capture === capture)),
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
    for (let i = path.length - 1; i >= 0 && !event.stopped; i--) {
      path[i].invokeListeners(event.type, event, true);
    }
    if (event.bubbles) {
      for (let i = 0; i < path.length && !event.stopped; i++) {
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
  style: Record<string, string> = {};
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
    if (this._disabled) {
      this.attributes.set('disabled', '');
    } else {
      this.attributes.delete('disabled');
    }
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
    const str = String(value);
    if (key === 'disabled') {
      this.disabled = true;
      return;
    }
    this.attributes.set(key, str);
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
    if (next === '') {
      this.textContent = '';
    }
  }

  focus() {
    this.ownerDocument.activeElement = this;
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
    if (this.cancelable) {
      this.defaultPrevented = true;
    }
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

function collectElements(root: FakeNode, predicate: (el: FakeElement) => boolean): FakeElement[] {
  const results: FakeElement[] = [];
  for (const child of root.childNodes) {
    if (child instanceof FakeElement) {
      if (predicate(child)) results.push(child);
      results.push(...collectElements(child, predicate));
    }
  }
  return results;
}

async function mountMcpModal(onClose: () => void) {
  const fakeDoc = new FakeDocument();
  const copiedTexts: string[] = [];
  const FakeIFrameElement = class {};
  const FakeShadowRoot = class {};
  const fakeWindow = {
    document: fakeDoc,
    __TAURI_INTERNALS__: (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__,
    navigator: {
      userAgent: 'node',
      clipboard: {
        writeText: vi.fn(async (text: string) => {
          copiedTexts.push(text);
        }),
      },
    },
    location: { protocol: 'http:' },
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    ShadowRoot: FakeShadowRoot,
    Node: FakeNode,
    Event: FakeDomEvent,
    KeyboardEvent: FakeDomEvent,
  };
  fakeDoc.defaultView = fakeWindow;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('navigator', fakeWindow.navigator);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('HTMLInputElement', FakeElement);
  vi.stubGlobal('HTMLIFrameElement', FakeIFrameElement);
  vi.stubGlobal('ShadowRoot', FakeShadowRoot);
  vi.stubGlobal('Node', FakeNode);

  const { createRoot } = await import('react-dom/client');
  const container = fakeDoc.createElement('div');
  fakeDoc.body.appendChild(container);
  let root!: Root;
  await act(async () => {
    root = createRoot(container as unknown as Element);
    root.render(createElement(McpSettingsModal, { open: true, onClose }));
  });
  await act(async () => {
    await Promise.resolve();
  });

  return {
    copiedTexts,
    findButton(label: string): FakeElement {
      const matches = collectElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label,
      );
      if (matches.length === 0) {
        throw new Error(`Button not found: ${label}`);
      }
      return matches[0];
    },
    findInputById(id: string): FakeElement {
      const matches = collectElements(
        container,
        (el) => el.tagName === 'INPUT' && el.id === id,
      );
      if (matches.length === 0) {
        throw new Error(`Input not found: ${id}`);
      }
      return matches[0];
    },
    findFirstByTag(tag: string): FakeElement {
      const upper = tag.toUpperCase();
      const matches = collectElements(container, (el) => el.tagName === upper);
      if (matches.length === 0) {
        throw new Error(`Tag not found: ${tag}`);
      }
      return matches[0];
    },
    findByRole(role: string): FakeElement {
      const matches = collectElements(
        container,
        (el) => el.getAttribute('role') === role,
      );
      if (matches.length === 0) {
        throw new Error(`Role not found: ${role}`);
      }
      return matches[0];
    },
    async click(el: FakeElement) {
      if (el.disabled) return;
      await act(async () => {
        el.dispatchEvent(new FakeDomEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
    },
    async typeInput(el: FakeElement, nextValue: string) {
      const descriptor = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value');
      await act(async () => {
        descriptor?.set?.call(el, nextValue);
        el.dispatchEvent(new FakeDomEvent('input', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new FakeDomEvent('change', { bubbles: true, cancelable: true }));
      });
    },
    async pressEscape() {
      await act(async () => {
        fakeDoc.dispatchEvent(
          new FakeDomEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
        );
      });
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
    },
  };
}
