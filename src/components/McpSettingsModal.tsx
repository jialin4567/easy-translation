'use client';

import { useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from '@/lib/clipboard';
import {
  getMcpStatus,
  isTauriRuntime,
  McpSettingsUpdate,
  McpStatusSnapshot,
  updateMcpSettings,
} from '@/lib/tauri';

interface McpSettingsModalProps {
  open: boolean;
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
}

interface StatusMessage {
  kind: 'ok' | 'err';
  text: string;
}

export interface McpClientConfigModel {
  visibleJson: string;
  copyJson: string;
  copyLabel: string;
  description: string;
}

const DEFAULT_MCP_PORT = 8901;
const MIN_MCP_PORT = 1024;
const MAX_MCP_PORT = 65535;
const TOKEN_FORBIDDEN_PATTERN = /[\s\u0000-\u001f\u007f-\u009f]/;
const MASKED_CONFIRMED_TOKEN = '••••••••';
const TOKEN_PLACEHOLDER = '<YOUR_MCP_TOKEN>';

function formatErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return '操作失败，请稍后重试';
}

export function isCryptoRandomAvailable(): boolean {
  return (
    typeof crypto !== 'undefined' &&
    typeof crypto === 'object' &&
    typeof crypto.getRandomValues === 'function'
  );
}

/** 仅在具备安全随机源时生成 Token；不可用时返回 null，绝不降级到 Math.random。 */
export function generateAuthToken(): string | null {
  if (!isCryptoRandomAvailable()) return null;
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `smcp_${hex}`;
}

export function buildToggleEnabledPatch(enabled: boolean): McpSettingsUpdate {
  return { enabled };
}

export function buildToggleAutoStartPatch(autoStart: boolean): McpSettingsUpdate {
  return { autoStart };
}

export function buildApplyAdvancedPatch(port: number, tokenDraft: string): McpSettingsUpdate {
  if (tokenDraft.length > 0) {
    return { port, authTokenAction: { mode: 'set', token: tokenDraft } };
  }
  return { port };
}

export function buildClearTokenPatch(): McpSettingsUpdate {
  return { authTokenAction: { mode: 'clear' } };
}

export function canCloseMcpDialog(busy: boolean): boolean {
  return !busy;
}

export function attemptMcpDialogClose(busy: boolean, onClose: () => void): boolean {
  if (!canCloseMcpDialog(busy)) return false;
  onClose();
  return true;
}

export async function submitMcpSettingsPatch(
  patch: McpSettingsUpdate,
  update: (next: McpSettingsUpdate) => Promise<McpStatusSnapshot> = updateMcpSettings,
): Promise<
  | { ok: true; snapshot: McpStatusSnapshot }
  | { ok: false; error: string }
> {
  try {
    const snapshot = await update(patch);
    return { ok: true, snapshot };
  } catch (error) {
    return { ok: false, error: formatErrorMessage(error) };
  }
}

export function getAuthTokenStatusLabel(hasAuthToken: boolean): string {
  return hasAuthToken ? '已配置鉴权 Token' : '未配置鉴权 Token';
}

/** 同步单飞门闩：同一时刻只允许一个设置写入请求。 */
export class McpSingleFlightGate {
  private busy = false;

  tryStart(): boolean {
    if (this.busy) return false;
    this.busy = true;
    return true;
  }

  finish(): void {
    this.busy = false;
  }

  get isBusy(): boolean {
    return this.busy;
  }
}

function buildClientConfigJson(endpointUrl: string, authorization: string | null): string {
  const server: Record<string, unknown> = {
    type: 'http',
    url: endpointUrl,
  };
  if (authorization) {
    server.headers = { Authorization: authorization };
  }
  return JSON.stringify(
    {
      mcpServers: {
        'subtitle-master': server,
      },
    },
    null,
    2,
  );
}

/**
 * 基于已确认的服务端快照与会话内已确认 Token 生成客户端配置示例。
 * 未保存的端口/Token 草稿绝不参与生成。
 */
export function buildMcpClientConfig(
  snapshot: McpStatusSnapshot,
  confirmedToken: string | null,
  tokenVisible: boolean,
): McpClientConfigModel {
  if (!snapshot.hasAuthToken) {
    const json = buildClientConfigJson(snapshot.endpointUrl, null);
    return {
      visibleJson: json,
      copyJson: json,
      copyLabel: '复制 JSON 配置',
      description: '当前未配置 Bearer Token，本机客户端可直接连接，无需额外请求头。',
    };
  }

  if (!confirmedToken) {
    const template = buildClientConfigJson(
      snapshot.endpointUrl,
      `Bearer ${TOKEN_PLACEHOLDER}`,
    );
    return {
      visibleJson: template,
      copyJson: template,
      copyLabel: '复制 JSON 模板',
      description: '已启用鉴权，请填入您保存的 Token（下方 Authorization 为占位符）。',
    };
  }

  const confirmedJson = buildClientConfigJson(
    snapshot.endpointUrl,
    `Bearer ${confirmedToken}`,
  );
  const maskedJson = buildClientConfigJson(
    snapshot.endpointUrl,
    `Bearer ${MASKED_CONFIRMED_TOKEN}`,
  );
  return {
    visibleJson: tokenVisible ? confirmedJson : maskedJson,
    copyJson: confirmedJson,
    copyLabel: '复制含 Token 配置',
    description: tokenVisible
      ? '当前已配置 Bearer Token，下方 JSON 示例已同步包含本次会话确认的 Authorization: Bearer 请求头。'
      : '当前已配置 Bearer Token；已确认 Token 默认隐藏，下方为脱敏示例，复制将得到含已确认 Token 的配置。',
  };
}

export function McpClientConfigPreview({
  snapshot,
  confirmedToken,
  tokenVisible,
  loading,
  copyFeedback,
  onToggleTokenVisible,
  onCopy,
}: {
  snapshot: McpStatusSnapshot | null;
  confirmedToken: string | null;
  tokenVisible: boolean;
  loading: boolean;
  copyFeedback?: string | null;
  onToggleTokenVisible?: () => void;
  onCopy: (text: string, label: string) => void;
}) {
  if (!snapshot) {
    return (
      <section className="rounded-lg border border-line bg-elevated p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h4 className="text-[0.875rem] font-semibold text-fg">
              MCP 客户端配置示例
            </h4>
            <p className="mt-1 text-[0.8125rem] leading-relaxed text-fg-dim">
              {loading
                ? '正在读取已确认的服务状态，读取完成后生成客户端配置示例。'
                : '未能读取已确认的服务状态，暂不生成客户端配置示例。'}
            </p>
          </div>
          <button
            type="button"
            disabled
            className="rounded-lg border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-medium text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
          >
            复制 JSON 配置
          </button>
        </div>
      </section>
    );
  }

  const config = buildMcpClientConfig(snapshot, confirmedToken, tokenVisible);
  return (
    <section className="rounded-lg border border-line bg-elevated p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="text-[0.875rem] font-semibold text-fg">
            MCP 客户端配置示例
          </h4>
          <p className="mt-1 text-[0.8125rem] leading-relaxed text-fg-dim">
            {config.description}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {snapshot.hasAuthToken && confirmedToken && onToggleTokenVisible && (
            <button
              type="button"
              onClick={onToggleTokenVisible}
              className="rounded-lg border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-medium text-fg-dim transition-colors hover:border-line-strong hover:text-fg"
            >
              {tokenVisible ? '隐藏预览中的 Token' : '显示预览中的 Token'}
            </button>
          )}
          <button
            type="button"
            onClick={() => onCopy(config.copyJson, config.copyLabel)}
            className="rounded-lg border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-medium text-fg-dim transition-colors hover:border-line-strong hover:text-fg"
          >
            {config.copyLabel}
          </button>
        </div>
      </div>
      <pre className="mt-3 max-h-60 overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[0.75rem] leading-relaxed text-fg">
        {config.visibleJson}
      </pre>
      {copyFeedback && (
        <p className="mt-2 text-[0.75rem] text-fg-dim">{copyFeedback}</p>
      )}
    </section>
  );
}

export function McpSettingsModal({ open, onClose, onBusyChange }: McpSettingsModalProps) {
  if (!open) return null;
  return <McpSettingsDialog onClose={onClose} onBusyChange={onBusyChange} />;
}

function McpSettingsDialog({
  onClose,
  onBusyChange,
}: {
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const tauriAvailable = isTauriRuntime();
  const [snapshot, setSnapshot] = useState<McpStatusSnapshot | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [autoStart, setAutoStart] = useState(false);
  const [portInput, setPortInput] = useState(String(DEFAULT_MCP_PORT));
  const [tokenInput, setTokenInput] = useState('');
  const [draftTokenVisible, setDraftTokenVisible] = useState(false);
  const [previewTokenVisible, setPreviewTokenVisible] = useState(false);
  const [confirmedToken, setConfirmedToken] = useState<string | null>(null);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [loading, setLoading] = useState<boolean>(() => isTauriRuntime());
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [statusMessage, setStatusMessage] = useState<StatusMessage | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  const onBusyChangeRef = useRef(onBusyChange);
  const busyRef = useRef(false);
  const gateRef = useRef<McpSingleFlightGate>(new McpSingleFlightGate());
  const randomAvailable = isCryptoRandomAvailable();

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onBusyChangeRef.current = onBusyChange;
  }, [onBusyChange]);

  const requestClose = () => {
    attemptMcpDialogClose(busyRef.current, () => {
      onCloseRef.current();
    });
  };

  const beginSave = () => {
    if (!gateRef.current.tryStart()) return false;
    busyRef.current = true;
    setBusy(true);
    onBusyChangeRef.current?.(true);
    return true;
  };

  const endSave = () => {
    gateRef.current.finish();
    busyRef.current = false;
    setBusy(false);
    onBusyChangeRef.current?.(false);
  };

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!canCloseMcpDialog(busyRef.current)) return;
      onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (!tauriAvailable) return;

    let cancelled = false;
    getMcpStatus()
      .then((next) => {
        if (cancelled) return;
        setSnapshot(next);
        setEnabled(next.enabled);
        setAutoStart(next.autoStart);
        setPortInput(String(next.port));
        // 状态快照只暴露 hasAuthToken；草稿输入框保持空白，已确认 Token 仅存于本次会话。
        setTokenInput('');
        setConfirmedToken(null);
        setPreviewTokenVisible(false);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(formatErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tauriAvailable, reloadNonce]);

  const controlsDisabled = loading || busy || !snapshot;

  const handleCopy = async (text: string, label: string) => {
    const copied = await copyTextToClipboard(text);
    setCopyFeedback(copied ? `${label}已复制到剪贴板` : `复制${label}失败，请手动选择复制`);
  };

  const handleToggleEnabled = async (checked: boolean) => {
    const current = snapshot;
    if (!current || !beginSave()) return;
    const previous = current.enabled;
    setEnabled(checked);
    setStatusMessage(null);
    try {
      const result = await submitMcpSettingsPatch(buildToggleEnabledPatch(checked));
      if (!result.ok) throw new Error(result.error);
      const updated = result.snapshot;
      setSnapshot(updated);
      setEnabled(updated.enabled);
      setAutoStart(updated.autoStart);
      setStatusMessage({
        kind: 'ok',
        text: updated.running
          ? 'MCP 服务已开启并运行中。'
          : updated.enabled
            ? '已开启 MCP，但服务当前未运行，请查看下方错误提示。'
            : 'MCP 服务已关闭。',
      });
    } catch (error) {
      setEnabled(previous);
      setStatusMessage({
        kind: 'err',
        text: `更新 MCP 设置失败：${formatErrorMessage(error)}`,
      });
    } finally {
      endSave();
    }
  };

  const handleToggleAutoStart = async (checked: boolean) => {
    const current = snapshot;
    if (!current || !beginSave()) return;
    const previous = current.autoStart;
    setAutoStart(checked);
    setStatusMessage(null);
    try {
      const result = await submitMcpSettingsPatch(buildToggleAutoStartPatch(checked));
      if (!result.ok) throw new Error(result.error);
      const updated = result.snapshot;
      setSnapshot(updated);
      setEnabled(updated.enabled);
      setAutoStart(updated.autoStart);
      setStatusMessage({
        kind: 'ok',
        text: checked ? '已开启启动时自动开启 MCP。' : '已关闭启动时自动开启 MCP。',
      });
    } catch (error) {
      setAutoStart(previous);
      setStatusMessage({
        kind: 'err',
        text: `更新 MCP 设置失败：${formatErrorMessage(error)}`,
      });
    } finally {
      endSave();
    }
  };

  const handleApplyAdvanced = async () => {
    const current = snapshot;
    if (!current) return;
    const trimmedPort = portInput.trim();
    if (!/^\d+$/.test(trimmedPort)) {
      setStatusMessage({ kind: 'err', text: '端口必须是 1024–65535 之间的整数。' });
      return;
    }
    const port = Number(trimmedPort);
    if (!Number.isInteger(port) || port < MIN_MCP_PORT || port > MAX_MCP_PORT) {
      setStatusMessage({ kind: 'err', text: '端口必须在 1024–65535 之间。' });
      return;
    }
    const tokenDraft = tokenInput;
    if (tokenDraft.length > 0 && TOKEN_FORBIDDEN_PATTERN.test(tokenDraft)) {
      setStatusMessage({ kind: 'err', text: 'Bearer Token 不能包含空白或控制字符。' });
      return;
    }
    if (!beginSave()) return;
    setStatusMessage(null);
    try {
      const result = await submitMcpSettingsPatch(buildApplyAdvancedPatch(port, tokenDraft));
      if (!result.ok) throw new Error(result.error);
      const updated = result.snapshot;
      setSnapshot(updated);
      setEnabled(updated.enabled);
      setAutoStart(updated.autoStart);
      setPortInput(String(updated.port));
      setTokenInput('');
      if (tokenDraft.length > 0) {
        setConfirmedToken(tokenDraft);
        setPreviewTokenVisible(false);
        setStatusMessage({ kind: 'ok', text: '端口与 Token 设置已保存。' });
      } else {
        setStatusMessage({ kind: 'ok', text: '端口设置已保存。' });
      }
    } catch (error) {
      setStatusMessage({
        kind: 'err',
        text: `保存 MCP 设置失败：${formatErrorMessage(error)}`,
      });
    } finally {
      endSave();
    }
  };

  const handleClearToken = async () => {
    const current = snapshot;
    if (!current || !current.hasAuthToken || !beginSave()) return;
    setStatusMessage(null);
    try {
      const result = await submitMcpSettingsPatch(buildClearTokenPatch());
      if (!result.ok) throw new Error(result.error);
      const updated = result.snapshot;
      setSnapshot(updated);
      setEnabled(updated.enabled);
      setAutoStart(updated.autoStart);
      setConfirmedToken(null);
      setPreviewTokenVisible(false);
      setTokenInput('');
      setStatusMessage({ kind: 'ok', text: '鉴权 Token 已清除。' });
    } catch (error) {
      setStatusMessage({
        kind: 'err',
        text: `清除鉴权 Token 失败：${formatErrorMessage(error)}`,
      });
    } finally {
      endSave();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-3 sm:p-5"
      role="presentation"
      onClick={requestClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-settings-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-y-auto rounded-xl border border-line bg-panel shadow-[var(--shadow-modal)]"
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            <h3 id="mcp-settings-title" className="text-[1rem] font-semibold text-fg">
              MCP 服务
            </h3>
            <p className="mt-1 text-[0.8125rem] leading-relaxed text-fg-dim">
              在本机启动 MCP 服务，通过 HTTP 向 AI 代理暴露字幕大师的核心功能，使其能够帮助您操作本软件（仅监听本机 127.0.0.1）。
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={requestClose}
            className="shrink-0 rounded-lg border border-line bg-transparent px-2.5 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
          >
            关闭
          </button>
        </div>

        <div className="space-y-5 px-5 py-4">
          {!tauriAvailable ? (
            <section className="rounded-lg border border-info/55 bg-info-dim px-4 py-3 text-[0.8125rem] leading-relaxed text-info-soft">
              MCP 本机服务仅在桌面端可用，当前浏览器环境无法启动或管理该服务。请使用字幕大师桌面应用打开此设置。
            </section>
          ) : (
            <>
              {loadError && (
                <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/55 bg-danger-dim px-4 py-3 text-[0.8125rem] leading-relaxed text-danger-strong">
                  <span>读取 MCP 状态失败：{loadError}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setLoadError(null);
                      setLoading(true);
                      setReloadNonce((value) => value + 1);
                    }}
                    className="rounded-lg border border-danger/45 bg-transparent px-3 py-1 text-[0.8125rem] text-danger-strong transition-colors hover:bg-danger-dim"
                  >
                    重试
                  </button>
                </section>
              )}

              <section className="space-y-3 rounded-lg border border-line bg-elevated p-4">
                <label className="flex cursor-pointer items-start gap-2.5">
                  <input
                    type="checkbox"
                    checked={enabled}
                    disabled={controlsDisabled}
                    onChange={(event) => {
                      void handleToggleEnabled(event.target.checked);
                    }}
                    className="mt-0.5 h-4 w-4 accent-accent disabled:cursor-not-allowed disabled:opacity-45"
                  />
                  <span className="text-[0.875rem] leading-relaxed text-fg">
                    <strong className="font-semibold">开启 MCP</strong>
                    <span className="block text-[0.75rem] text-fg-dim">
                      切换后立即保存并启动或停止本机 MCP 服务。
                    </span>
                  </span>
                </label>

                <label className="flex cursor-pointer items-start gap-2.5 border-t border-line-soft pt-3">
                  <input
                    type="checkbox"
                    checked={autoStart}
                    disabled={controlsDisabled}
                    onChange={(event) => {
                      void handleToggleAutoStart(event.target.checked);
                    }}
                    className="mt-0.5 h-4 w-4 accent-accent disabled:cursor-not-allowed disabled:opacity-45"
                  />
                  <span className="text-[0.875rem] leading-relaxed text-fg">
                    <strong className="font-semibold">启动时自动开启 MCP</strong>
                    <span className="block text-[0.75rem] text-fg-dim">
                      应用下次启动时若已开启 MCP，将自动监听配置的端口。
                    </span>
                  </span>
                </label>

                {busy && (
                  <p className="text-[0.75rem] text-fg-dim">正在保存并更新服务状态…</p>
                )}
              </section>

              <section className="rounded-lg border border-line bg-elevated p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h4 className="text-[0.875rem] font-semibold text-fg">MCP 状态</h4>
                  <span
                    className={[
                      'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[0.75rem] font-medium',
                      snapshot?.running
                        ? 'border-ok/55 bg-ok-dim text-ok-soft'
                        : 'border-line-strong bg-bg text-fg-dim',
                    ].join(' ')}
                    role="status"
                  >
                    <span
                      aria-hidden="true"
                      className={[
                        'inline-block h-1.5 w-1.5 rounded-full',
                        snapshot?.running ? 'bg-ok' : 'bg-fg-faint',
                      ].join(' ')}
                    />
                    {loading && !snapshot
                      ? '正在读取状态…'
                      : snapshot?.running
                        ? '运行中'
                        : '未运行'}
                  </span>
                </div>
                {snapshot?.lastError && (
                  <p className="mt-3 rounded-lg border border-danger/55 bg-danger-dim px-3 py-2 text-[0.8125rem] leading-relaxed text-danger-strong">
                    错误：{snapshot.lastError}
                  </p>
                )}
                {statusMessage && (
                  <p
                    className={[
                      'mt-3 rounded-lg border px-3 py-2 text-[0.8125rem] leading-relaxed',
                      statusMessage.kind === 'ok'
                        ? 'border-ok/55 bg-ok-dim text-ok-soft'
                        : 'border-danger/55 bg-danger-dim text-danger-strong',
                    ].join(' ')}
                  >
                    {statusMessage.text}
                  </p>
                )}
              </section>

              <section className="rounded-lg border border-line bg-elevated p-4">
                <h4 className="text-[0.875rem] font-semibold text-fg">MCP 连接地址</h4>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-line bg-bg px-3 py-2 font-mono text-[0.8125rem] text-fg">
                    {snapshot
                      ? snapshot.endpointUrl
                      : loading
                        ? '正在读取已确认的连接地址…'
                        : '状态不可用，无法显示连接地址'}
                  </code>
                  <button
                    type="button"
                    disabled={!snapshot}
                    onClick={() => {
                      if (snapshot) void handleCopy(snapshot.endpointUrl, '连接地址');
                    }}
                    className="rounded-lg border border-line bg-transparent px-3 py-2 text-[0.8125rem] font-medium text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    复制地址
                  </button>
                </div>
                {copyFeedback && (
                  <p className="mt-2 text-[0.75rem] text-fg-dim">{copyFeedback}</p>
                )}
              </section>

              <section className="rounded-lg border border-line bg-elevated p-4">
                <h4 className="text-[0.875rem] font-semibold text-fg">高级设置</h4>
                <p className="mt-1 text-[0.8125rem] leading-relaxed text-fg-dim">
                  默认端口 8901；若配置了非空 Bearer Token，AI 代理请求需携带对应的 Authorization 请求头。
                </p>
                <div className="mt-3 grid gap-3 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
                  <label className="flex flex-col gap-1.5 text-[0.8125rem] text-fg-dim">
                    监听端口（1024–65535）
                    <input
                      type="number"
                      min={MIN_MCP_PORT}
                      max={MAX_MCP_PORT}
                      step={1}
                      value={portInput}
                      disabled={controlsDisabled}
                      onChange={(event) => setPortInput(event.target.value)}
                      className="w-full rounded-lg border border-line bg-panel px-3 py-1.5 font-mono text-[0.8125rem] text-fg outline-none transition-colors focus:border-accent disabled:cursor-not-allowed disabled:opacity-45"
                    />
                  </label>
                  <div className="flex flex-col gap-1.5 text-[0.8125rem] text-fg-dim">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label htmlFor="mcp-auth-token" className="text-[0.8125rem]">
                        Bearer Token（可选）
                      </label>
                      <span
                        className="text-[0.75rem] font-medium text-fg-dim"
                        role="status"
                      >
                        {snapshot
                          ? getAuthTokenStatusLabel(snapshot.hasAuthToken)
                          : loading
                            ? '正在读取鉴权状态…'
                            : '鉴权状态不可用'}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        id="mcp-auth-token"
                        type={draftTokenVisible ? 'text' : 'password'}
                        value={tokenInput}
                        disabled={controlsDisabled}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          snapshot?.hasAuthToken
                            ? '输入新 Token 以替换已保存的 Token'
                            : '留空表示不启用鉴权'
                        }
                        onChange={(event) => setTokenInput(event.target.value)}
                        className="min-w-0 flex-1 rounded-lg border border-line bg-panel px-3 py-1.5 font-mono text-[0.8125rem] text-fg outline-none transition-colors focus:border-accent disabled:cursor-not-allowed disabled:opacity-45"
                      />
                      <button
                        type="button"
                        disabled={controlsDisabled}
                        onClick={() => setDraftTokenVisible((visible) => !visible)}
                        className="rounded-lg border border-line bg-transparent px-2.5 py-1.5 text-[0.75rem] text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {draftTokenVisible ? '隐藏' : '显示'}
                      </button>
                      <button
                        type="button"
                        disabled={controlsDisabled || !randomAvailable}
                        onClick={() => {
                          const generated = generateAuthToken();
                          if (generated) setTokenInput(generated);
                        }}
                        className="rounded-lg border border-line bg-transparent px-2.5 py-1.5 text-[0.75rem] text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        随机生成
                      </button>
                      <button
                        type="button"
                        disabled={controlsDisabled}
                        onClick={() => setTokenInput('')}
                        className="rounded-lg border border-line bg-transparent px-2.5 py-1.5 text-[0.75rem] text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        清空输入
                      </button>
                    </div>
                    {!randomAvailable && (
                      <p className="text-[0.75rem] leading-relaxed text-danger-strong">
                        当前环境不支持安全随机数生成，已禁用随机生成，请手动输入 Token。
                      </p>
                    )}
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={() => {
                      void handleApplyAdvanced();
                    }}
                    className="rounded-lg bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    应用并保存
                  </button>
                  {snapshot?.hasAuthToken && (
                    <button
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() => {
                        void handleClearToken();
                      }}
                      className="rounded-lg border border-danger/55 bg-transparent px-3 py-1.5 text-[0.8125rem] font-medium text-danger-strong transition-colors hover:bg-danger-dim disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      清除鉴权 Token
                    </button>
                  )}
                </div>
              </section>

              <McpClientConfigPreview
                snapshot={snapshot}
                confirmedToken={confirmedToken}
                tokenVisible={previewTokenVisible}
                loading={loading}
                copyFeedback={copyFeedback}
                onToggleTokenVisible={() =>
                  setPreviewTokenVisible((visible) => !visible)
                }
                onCopy={(text, label) => {
                  void handleCopy(text, label);
                }}
              />

              <section className="rounded-lg border border-line bg-elevated p-4">
                <button
                  type="button"
                  aria-expanded={toolsExpanded}
                  onClick={() => setToolsExpanded((expanded) => !expanded)}
                  className="flex w-full items-center justify-between gap-3 text-left"
                >
                  <span className="text-[0.875rem] font-semibold text-fg">
                    已暴露工具（{snapshot?.toolCount ?? 0}）
                  </span>
                  <span className="text-[0.75rem] text-fg-dim">
                    {toolsExpanded ? '收起' : '展开查看'}
                  </span>
                </button>
                {toolsExpanded && (
                  <ul className="mt-3 space-y-2 border-t border-line-soft pt-3">
                    {(snapshot?.tools ?? []).map((tool) => (
                      <li key={tool.name} className="text-[0.8125rem] leading-relaxed">
                        <code className="rounded bg-bg px-1.5 py-0.5 font-mono text-[0.75rem] text-fg">
                          {tool.name}
                        </code>
                        <span className="mt-1 block text-fg-dim">{tool.description}</span>
                      </li>
                    ))}
                    {(snapshot?.tools.length ?? 0) === 0 && (
                      <li className="text-[0.8125rem] text-fg-dim">
                        {loading ? '正在读取工具列表…' : '暂无可用工具信息。'}
                      </li>
                    )}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
