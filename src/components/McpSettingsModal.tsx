'use client';

import { useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from '@/lib/clipboard';
import {
  applyMcpConfig,
  getMcpStatus,
  getMcpToken,
  isTauriRuntime,
  listNetworkInterfaces,
  McpBindMode,
  McpConfig,
  McpServerState,
  McpStatusDto,
  NetworkInterfaceDto,
  rotateMcpToken,
  subscribeMcpStatus,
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

export interface McpBindOption {
  value: string;
  label: string;
}

export const DEFAULT_MCP_PORT = 8901;
export const MIN_MCP_PORT = 1024;
export const MAX_MCP_PORT = 65535;
export const MCP_CLIENT_TOKEN_PLACEHOLDER = '<YOUR_MCP_TOKEN>';

const DEFAULT_MCP_CONFIG: McpConfig = {
  enabled: false,
  bindMode: { kind: 'local_only' },
  port: DEFAULT_MCP_PORT,
  accessMode: 'read_only',
};

const CONTROL_OR_WHITESPACE_PATTERN = /[\s\u0000-\u001f\u007f-\u009f]/;

const STATE_LABEL: Record<McpServerState, string> = {
  disabled: '已停用',
  starting: '启动中',
  running: '运行中',
  stopping: '停止中',
  failed: '异常',
};

function formatErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return '操作失败，请稍后重试';
}

function cloneMcpConfig(config: McpConfig | null | undefined): McpConfig {
  const source = config ?? DEFAULT_MCP_CONFIG;
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_MCP_CONFIG.enabled,
    bindMode:
      source.bindMode?.kind === 'interface_ip'
        ? { kind: 'interface_ip', ip: typeof source.bindMode.ip === 'string' ? source.bindMode.ip : '' }
        : { kind: 'local_only' },
    port:
      typeof source.port === 'number' && Number.isFinite(source.port)
        ? source.port
        : DEFAULT_MCP_CONFIG.port,
    accessMode:
      source.accessMode === 'read_write' || source.accessMode === 'read_only'
        ? source.accessMode
        : DEFAULT_MCP_CONFIG.accessMode,
  };
}

export function validateMcpPort(
  portInput: string,
): { valid: true; port: number } | { valid: false; error: string } {
  const trimmed = portInput.trim();
  if (trimmed === '') {
    return { valid: false, error: '监听端口不能为空' };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, error: '监听端口需为 1024–65535 的整数' };
  }
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < MIN_MCP_PORT || port > MAX_MCP_PORT) {
    return { valid: false, error: '监听端口需在 1024–65535 范围内' };
  }
  return { valid: true, port };
}

export function isLoopbackIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === '::1' || normalized === '127.0.0.1') return true;
  if (normalized.startsWith('127.')) return true;
  if (normalized.startsWith('::ffff:127.')) return true;
  return false;
}

function isValidIpv6Host(host: string): boolean {
  if (!host.includes(':')) return false;
  try {
    new URL(`http://[${host}]/`);
    return true;
  } catch {
    return false;
  }
}

function isValidIpv4Host(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every(
    (part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255,
  );
}

function parseListenPort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

export function buildMcpListenUrl(effectiveListenAddr: string | null): string | null {
  if (typeof effectiveListenAddr !== 'string') return null;
  const trimmed = effectiveListenAddr.trim();
  if (!trimmed) return null;
  if (CONTROL_OR_WHITESPACE_PATTERN.test(trimmed)) return null;

  const cleaned = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('/') || CONTROL_OR_WHITESPACE_PATTERN.test(cleaned)) {
    return null;
  }

  if (cleaned.startsWith('[')) {
    const close = cleaned.indexOf(']');
    if (close <= 1) return null;
    const host = cleaned.slice(1, close);
    const rest = cleaned.slice(close + 1);
    if (!isValidIpv6Host(host)) return null;
    if (rest) {
      if (!rest.startsWith(':')) return null;
      if (parseListenPort(rest.slice(1)) === null) return null;
    }
    return `http://[${host}]${rest}/mcp`;
  }

  // 不含方括号：先判定整串是否为合法裸 IPv6，避免把末尾 hextet 误当端口。
  if (isValidIpv6Host(cleaned)) {
    return `http://[${cleaned}]/mcp`;
  }

  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon <= 0) return null;
  const host = cleaned.slice(0, lastColon);
  const port = parseListenPort(cleaned.slice(lastColon + 1));
  if (port === null) return null;
  if (host === 'localhost' || isValidIpv4Host(host)) {
    return `http://${host}:${port}/mcp`;
  }
  if (host.includes(':') && isValidIpv6Host(host)) {
    return `http://[${host}]:${port}/mcp`;
  }
  return null;
}

export function buildNetworkInterfaceOptions(
  interfaces: NetworkInterfaceDto[],
  currentBindMode: McpBindMode,
): McpBindOption[] {
  const options: McpBindOption[] = [{ value: 'local', label: '127.0.0.1（仅本机）' }];
  const seen = new Set<string>();
  for (const item of interfaces) {
    if (!item || typeof item.ip !== 'string') continue;
    const ip = item.ip.trim();
    if (!ip) continue;
    if (isLoopbackIp(ip) || item.kind === 'loopback') continue;
    if (seen.has(ip)) continue;
    seen.add(ip);
    const kindLabel =
      item.kind === 'tailscale'
        ? 'Tailscale 推荐'
        : item.kind === 'lan'
          ? '局域网 IP'
          : '其他网卡';
    const namePart = typeof item.name === 'string' && item.name.trim() ? ` · ${item.name.trim()}` : '';
    options.push({
      value: `ip:${ip}`,
      label: `${ip}${namePart}（${kindLabel}）`,
    });
  }
  const currentIp = currentBindMode.kind === 'interface_ip' ? currentBindMode.ip.trim() : '';
  if (currentIp && !seen.has(currentIp)) {
    options.push({
      value: `ip:${currentIp}`,
      label: `${currentIp}（当前配置）`,
    });
  }
  return options;
}

export function shouldShowPlaintextLanWarning(
  bindMode: McpBindMode,
  interfaces: NetworkInterfaceDto[],
): boolean {
  if (bindMode.kind !== 'interface_ip') return false;
  const ip = bindMode.ip.trim();
  if (isLoopbackIp(ip)) return false;
  const matched = interfaces.find((item) => typeof item.ip === 'string' && item.ip.trim() === ip);
  if (matched?.kind === 'loopback' || matched?.kind === 'tailscale') return false;
  return true;
}

export function buildMcpClientConfig(url: string, token?: string | null): string {
  const resolvedToken =
    typeof token === 'string' && token.trim().length > 0
      ? token.trim()
      : MCP_CLIENT_TOKEN_PLACEHOLDER;
  return JSON.stringify(
    {
      mcpServers: {
        'subtitle-master': {
          type: 'http',
          url,
          headers: {
            Authorization: `Bearer ${resolvedToken}`,
          },
        },
      },
    },
    null,
    2,
  );
}

export interface DraftRaceController {
  readonly version: number;
  markEdited(): number;
  markSynced(): number;
  snapshot(): number;
  isCurrent(version: number): boolean;
}

/** 草稿版本控制器：提交期间若版本继续推进，返回结果不得覆盖用户新输入。 */
export function createDraftRaceController(): DraftRaceController {
  let version = 0;
  return {
    get version() {
      return version;
    },
    markEdited() {
      version += 1;
      return version;
    },
    markSynced() {
      version += 1;
      return version;
    },
    snapshot() {
      return version;
    },
    isCurrent(candidate: number) {
      return candidate === version;
    },
  };
}

export interface TokenOpRaceController {
  readonly version: number;
  invalidate(): number;
  snapshot(): number;
  isCurrent(version: number): boolean;
}

/** Token 操作代次控制器：重置 Token 时递增，用于作废在途读取结果。 */
export function createTokenOpRaceController(): TokenOpRaceController {
  let version = 0;
  return {
    get version() {
      return version;
    },
    invalidate() {
      version += 1;
      return version;
    },
    snapshot() {
      return version;
    },
    isCurrent(candidate: number) {
      return candidate === version;
    },
  };
}

export interface StatusPushSequencer {
  readonly value: number;
  getPushSeq(): number;
  captureSnapshotSeq(): number;
  recordPush(): number;
  isSnapshotCurrent(snapshotSeq: number): boolean;
}

/** 状态推送序号控制器：迟到快照或旧命令回包不得覆盖已经到达的推送事件。 */
export function createStatusPushSequencer(): StatusPushSequencer {
  let pushSeq = 0;
  return {
    get value() {
      return pushSeq;
    },
    getPushSeq() {
      return pushSeq;
    },
    captureSnapshotSeq() {
      return pushSeq;
    },
    recordPush() {
      pushSeq += 1;
      return pushSeq;
    },
    isSnapshotCurrent(snapshotSeq: number) {
      return snapshotSeq === pushSeq;
    },
  };
}

function isTailscaleIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  if (!parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part))) return false;
  const values = parts.map(Number);
  if (values.some((value) => value > 255)) return false;
  return values[0] === 100 && values[1] >= 64 && values[1] <= 127;
}

function extractListenHost(effectiveListenAddr: string | null): string | null {
  const url = buildMcpListenUrl(effectiveListenAddr);
  if (!url) return null;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (hostname.startsWith('[') && hostname.endsWith(']')) {
      return hostname.slice(1, -1);
    }
    return hostname;
  } catch {
    return null;
  }
}

/**
 * 判定服务当前实际监听地址是否属于需要提示明文 HTTP 风险的非回环 /
 * 非 Tailscale 地址（独立于尚未应用的草稿）。
 */
export function shouldShowEffectivePlaintextWarning(
  effectiveListenAddr: string | null,
  interfaces: NetworkInterfaceDto[],
): boolean {
  const host = extractListenHost(effectiveListenAddr);
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || isLoopbackIp(host)) return false;
  if (isTailscaleIpv4(host)) return false;
  const matched = interfaces.find(
    (item) => typeof item.ip === 'string' && item.ip.trim().toLowerCase() === host,
  );
  if (matched?.kind === 'loopback' || matched?.kind === 'tailscale') return false;
  return true;
}

export function canCloseMcpDialog(busy: boolean): boolean {
  return !busy;
}

export function attemptMcpDialogClose(busy: boolean, onClose: () => void): boolean {
  if (!canCloseMcpDialog(busy)) return false;
  onClose();
  return true;
}

/** 同步单飞门闩：同一时刻只允许一个配置应用请求。 */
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
  const [status, setStatus] = useState<McpStatusDto | null>(null);
  const statusRef = useRef<McpStatusDto | null>(null);
  const [draft, setDraft] = useState<McpConfig>(() => cloneMcpConfig(null));
  const [portInput, setPortInput] = useState(String(DEFAULT_MCP_PORT));
  const [dirty, setDirtyState] = useState(false);
  const dirtyRef = useRef(false);
  const [draftRace] = useState(createDraftRaceController);

  const [interfaces, setInterfaces] = useState<NetworkInterfaceDto[]>([]);
  const [interfaceError, setInterfaceError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(() => isTauriRuntime());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<StatusMessage | null>(null);

  const [token, setToken] = useState<string | null>(null);
  const tokenRef = useRef<string | null>(null);
  const [tokenVisible, setTokenVisible] = useState(false);
  const [tokenLoading, setTokenLoading] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const rotatingTokenRef = useRef(false);
  const [tokenOpRace] = useState(createTokenOpRaceController);
  const isMountedRef = useRef(true);
  const [statusSequencer] = useState(createStatusPushSequencer);

  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [toolsExpanded, setToolsExpanded] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  const onBusyChangeRef = useRef(onBusyChange);
  const [gate] = useState(() => new McpSingleFlightGate());

  const busy = applying || rotatingToken;
  const busyRef = useRef(busy);
  const isApplyingRef = useRef(false);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onBusyChangeRef.current = onBusyChange;
  }, [onBusyChange]);

  useEffect(() => {
    onBusyChangeRef.current?.(busy);
  }, [busy]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      // 卸载即作废所有在途 Token 读取，防止迟到 Promise 向剪贴板写入旧 Token。
      isMountedRef.current = false;
      tokenOpRace.invalidate();
      onBusyChangeRef.current?.(false);
    };
  }, [tokenOpRace]);

  const applyStatus = (next: McpStatusDto) => {
    statusRef.current = next;
    setStatus(next);
  };

  const syncDraftFromStatus = (next: McpStatusDto) => {
    if (dirtyRef.current) return;
    const normalized = cloneMcpConfig(next.desiredConfig);
    draftRace.markSynced();
    setDraft(normalized);
    setPortInput(String(normalized.port));
  };

  const markDraftEdited = () => {
    draftRace.markEdited();
    dirtyRef.current = true;
    setDirtyState(true);
    setApplyError(null);
    setStatusMessage(null);
  };

  const updateDraft = (patch: Partial<McpConfig>) => {
    markDraftEdited();
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const commitToken = (value: string | null) => {
    tokenRef.current = value;
    setToken(value);
  };

  useEffect(() => {
    if (!tauriAvailable) return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;

    const acceptPushedStatus = (next: McpStatusDto) => {
      if (cancelled) return;
      statusSequencer.recordPush();
      applyStatus(next);
      setLoadError(null);
      // apply 在途期间只更新运行状态，禁止有争议的推送提前改写提交中的草稿或清除脏标记。
      if (isApplyingRef.current) return;
      syncDraftFromStatus(next);
    };

    void (async () => {
      // 必须先建立事件订阅，再读取初始快照，避免两者之间丢失状态变化。
      try {
        const off = await subscribeMcpStatus(acceptPushedStatus);
        if (cancelled) {
          off();
        } else {
          unsubscribe = off;
        }
      } catch {
        // 订阅失败时仍尝试拉取一次初始快照。
      }
      if (cancelled) return;

      const snapshotSeq = statusSequencer.captureSnapshotSeq();
      setLoading(true);
      try {
        const next = await getMcpStatus();
        if (cancelled || !statusSequencer.isSnapshotCurrent(snapshotSeq)) return;
        applyStatus(next);
        setLoadError(null);
        syncDraftFromStatus(next);
      } catch (error) {
        if (cancelled || !statusSequencer.isSnapshotCurrent(snapshotSeq)) return;
        setLoadError(formatErrorMessage(error));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      const off = unsubscribe;
      unsubscribe = undefined;
      off?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tauriAvailable, reloadNonce, draftRace, statusSequencer]);

  useEffect(() => {
    if (!tauriAvailable) return;
    let cancelled = false;
    listNetworkInterfaces()
      .then((list) => {
        if (cancelled) return;
        setInterfaces(Array.isArray(list) ? list : []);
        setInterfaceError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setInterfaces([]);
        setInterfaceError(formatErrorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [tauriAvailable, reloadNonce]);

  const requestClose = () => {
    attemptMcpDialogClose(busyRef.current, () => {
      onCloseRef.current();
    });
  };

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      attemptMcpDialogClose(busyRef.current, () => onCloseRef.current());
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus?.();
    };
  }, []);

  const controlsDisabled = loading || applying || !status;

  const portValidation = validateMcpPort(portInput);
  const portError = portValidation.valid ? null : portValidation.error;
  const bindOptions = buildNetworkInterfaceOptions(interfaces, draft.bindMode);
  const bindValue = draft.bindMode.kind === 'interface_ip' ? `ip:${draft.bindMode.ip}` : 'local';
  const showPlaintextWarning = shouldShowPlaintextLanWarning(draft.bindMode, interfaces);
  const listenUrl = status ? buildMcpListenUrl(status.effectiveListenAddr) : null;
  const showEffectivePlaintextWarning = shouldShowEffectivePlaintextWarning(
    status?.effectiveListenAddr ?? null,
    interfaces,
  );

  const handleBindChange = (value: string) => {
    if (value === 'local') {
      updateDraft({ bindMode: { kind: 'local_only' } });
      return;
    }
    if (value.startsWith('ip:')) {
      updateDraft({ bindMode: { kind: 'interface_ip', ip: value.slice(3) } });
    }
  };

  const handlePortChange = (raw: string) => {
    markDraftEdited();
    setPortInput(raw);
    const parsed = validateMcpPort(raw);
    if (parsed.valid) {
      setDraft((prev) => ({ ...prev, port: parsed.port }));
    }
  };

  const handleApply = async () => {
    if (applying || !status) return;
    const parsed = validateMcpPort(portInput);
    if (!parsed.valid) {
      setApplyError(parsed.error);
      return;
    }
    if (!gate.tryStart()) return;
    const next: McpConfig = {
      ...draft,
      port: parsed.port,
      bindMode:
        draft.bindMode.kind === 'interface_ip'
          ? { kind: 'interface_ip', ip: draft.bindMode.ip }
          : { kind: 'local_only' },
    };
    const submittedVersion = draftRace.snapshot();
    const pushSeqBeforeApply = statusSequencer.getPushSeq();
    isApplyingRef.current = true;
    setApplying(true);
    setApplyError(null);
    setStatusMessage(null);
    const syncDraftIfUnedited = (config: McpConfig) => {
      if (!draftRace.isCurrent(submittedVersion)) return;
      const normalized = cloneMcpConfig(config);
      draftRace.markSynced();
      setDraft(normalized);
      setPortInput(String(normalized.port));
      dirtyRef.current = false;
      setDirtyState(false);
    };
    try {
      const updated = await applyMcpConfig(next);
      if (!isMountedRef.current) return;
      if (statusSequencer.getPushSeq() === pushSeqBeforeApply) {
        applyStatus(updated);
        syncDraftIfUnedited(updated.desiredConfig);
        setStatusMessage({ kind: 'ok', text: 'MCP 服务配置已应用。' });
      } else {
        // 推送与应用回包竞争：不信任可能迟到的推送或旧回包，做一次受 pushSeq 保护的对账读取。
        const reconcileSeq = statusSequencer.getPushSeq();
        try {
          const fresh = await getMcpStatus();
          if (!isMountedRef.current) return;
          if (statusSequencer.getPushSeq() === reconcileSeq) {
            applyStatus(fresh);
            syncDraftIfUnedited(fresh.desiredConfig);
            if (fresh.state !== 'failed') {
              setStatusMessage({ kind: 'ok', text: 'MCP 服务配置已应用。' });
            }
          } else if (draftRace.isCurrent(submittedVersion)) {
            // 对账期间又有更新的推送：保留最新推送状态，仅在草稿未被继续编辑时对齐期望配置。
            const latest = statusRef.current;
            if (latest) syncDraftIfUnedited(latest.desiredConfig);
          }
        } catch {
          // 对账读取失败时保留当前推送状态，不覆盖已提交的草稿改动。
          if (isMountedRef.current && draftRace.isCurrent(submittedVersion)) {
            syncDraftIfUnedited(next);
          }
        }
      }
    } catch (error) {
      if (isMountedRef.current) setApplyError(formatErrorMessage(error));
    } finally {
      isApplyingRef.current = false;
      gate.finish();
      if (isMountedRef.current) setApplying(false);
    }
  };

  const loadToken = async (): Promise<string | null> => {
    if (!isMountedRef.current || rotatingTokenRef.current) return null;
    if (tokenRef.current !== null) return tokenRef.current;
    const version = tokenOpRace.snapshot();
    setTokenLoading(true);
    try {
      const result = await getMcpToken();
      if (
        !isMountedRef.current ||
        !tokenOpRace.isCurrent(version) ||
        rotatingTokenRef.current
      ) {
        return null;
      }
      if (!result || typeof result.token !== 'string' || result.token.length === 0) {
        setTokenError('读取 MCP Token 失败');
        return null;
      }
      commitToken(result.token);
      setTokenError(null);
      return result.token;
    } catch (error) {
      if (!isMountedRef.current || !tokenOpRace.isCurrent(version)) return null;
      setTokenError(formatErrorMessage(error));
      return null;
    } finally {
      if (isMountedRef.current && tokenOpRace.isCurrent(version)) {
        setTokenLoading(false);
      }
    }
  };

  const handleToggleTokenVisible = async () => {
    if (!isMountedRef.current || rotatingTokenRef.current) return;
    const version = tokenOpRace.snapshot();
    if (!tokenVisible && tokenRef.current === null) {
      const loaded = await loadToken();
      if (
        loaded === null ||
        !isMountedRef.current ||
        !tokenOpRace.isCurrent(version) ||
        rotatingTokenRef.current
      ) {
        return;
      }
    }
    if (!isMountedRef.current || rotatingTokenRef.current) return;
    setTokenVisible((visible) => !visible);
  };

  const handleCopyToken = async () => {
    if (!isMountedRef.current || rotatingTokenRef.current) return;
    const version = tokenOpRace.snapshot();
    const value = tokenRef.current ?? (await loadToken());
    if (
      value === null ||
      !isMountedRef.current ||
      !tokenOpRace.isCurrent(version) ||
      rotatingTokenRef.current
    ) {
      return;
    }
    const ok = await copyTextToClipboard(value);
    if (!isMountedRef.current) return;
    setCopyFeedback(ok ? 'Token 已复制到剪贴板，请妥善保管' : '复制 Token 失败，请手动选择复制');
  };

  const handleConfirmRotate = async () => {
    if (!isMountedRef.current || rotatingTokenRef.current) return;
    rotatingTokenRef.current = true;
    setRotatingToken(true);
    // 重置开始即清空旧 Token、收起显隐、作废所有更早的读取承诺。
    tokenOpRace.invalidate();
    commitToken(null);
    setTokenVisible(false);
    setTokenLoading(false);
    setTokenError(null);
    setCopyFeedback(null);
    try {
      const result = await rotateMcpToken();
      if (!isMountedRef.current) return;
      tokenOpRace.invalidate();
      const nextToken = result && typeof result.token === 'string' ? result.token : '';
      commitToken(nextToken.length > 0 ? nextToken : null);
      setTokenVisible(false);
      setTokenLoading(false);
      setConfirmReset(false);
      const previous = statusRef.current;
      if (previous) {
        applyStatus({ ...previous, tokenConfigured: true });
      }
      setTokenError(null);
      setStatusMessage({
        kind: 'ok',
        text: '旧 Token 已失效，请同步更新客户端配置',
      });
    } catch (error) {
      if (!isMountedRef.current) return;
      setTokenLoading(false);
      const message = formatErrorMessage(error);
      setTokenError(message);
      setStatusMessage({ kind: 'err', text: `重置 Token 失败：${message}` });
    } finally {
      rotatingTokenRef.current = false;
      if (isMountedRef.current) setRotatingToken(false);
    }
  };

  const handleCopyConfig = async (includeToken: boolean) => {
    if (!isMountedRef.current || !listenUrl) return;
    if (includeToken && rotatingTokenRef.current) return;
    let tokenValue = MCP_CLIENT_TOKEN_PLACEHOLDER;
    let opVersion = tokenOpRace.snapshot();
    if (includeToken) {
      const version = tokenOpRace.snapshot();
      opVersion = version;
      const current = tokenRef.current ?? (await loadToken());
      if (
        current === null ||
        !isMountedRef.current ||
        !tokenOpRace.isCurrent(version) ||
        rotatingTokenRef.current
      ) {
        return;
      }
      tokenValue = current;
    }
    if (
      !isMountedRef.current ||
      (includeToken &&
        (!tokenOpRace.isCurrent(opVersion) || rotatingTokenRef.current))
    ) {
      return;
    }
    const ok = await copyTextToClipboard(buildMcpClientConfig(listenUrl, tokenValue));
    if (!isMountedRef.current) return;
    setCopyFeedback(
      ok
        ? includeToken
          ? '已复制含 Token 配置，请勿泄露'
          : '已复制连接配置（不含密钥）'
        : '复制失败，请手动选择复制',
    );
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
              内嵌 Streamable HTTP（/mcp），支持仅本机、Tailscale 或指定网卡监听，向 AI 代理暴露字幕大师能力。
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
                <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/55 bg-danger-dim px-4 py-3 text-[0.8125rem] leading-relaxed text-danger-strong" role="alert">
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
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h4 className="text-[0.875rem] font-semibold text-fg">服务状态</h4>
                  <span
                    role="status"
                    className={[
                      'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[0.75rem] font-medium',
                      status?.state === 'running'
                        ? 'border-ok/55 bg-ok-dim text-ok-soft'
                        : status?.state === 'failed'
                          ? 'border-danger/55 bg-danger-dim text-danger-strong'
                          : 'border-line-strong bg-bg text-fg-dim',
                    ].join(' ')}
                  >
                    <span
                      aria-hidden="true"
                      className={[
                        'inline-block h-1.5 w-1.5 rounded-full',
                        status?.state === 'running'
                          ? 'bg-ok'
                          : status?.state === 'failed'
                            ? 'bg-danger'
                            : 'bg-fg-faint',
                      ].join(' ')}
                    />
                    {status
                      ? STATE_LABEL[status.state]
                      : loading
                        ? '读取中…'
                        : '读取中…'}
                  </span>
                </div>
                {status && (
                  <p className="text-[0.8125rem] leading-relaxed text-fg-dim">
                    实际监听地址：
                    <code className="ml-1 rounded bg-bg px-1.5 py-0.5 font-mono text-[0.75rem] text-fg">
                      {status.effectiveListenAddr ?? '未监听'}
                    </code>
                  </p>
                )}
                {status?.lastError && (
                  <p
                    role="alert"
                    className="rounded-lg border border-danger/55 bg-danger-dim px-3 py-2 text-[0.8125rem] leading-relaxed text-danger-strong"
                  >
                    最近错误：{status.lastError}
                  </p>
                )}
                {statusMessage && (
                  <p
                    role={statusMessage.kind === 'err' ? 'alert' : 'status'}
                    className={[
                      'rounded-lg border px-3 py-2 text-[0.8125rem] leading-relaxed',
                      statusMessage.kind === 'ok'
                        ? 'border-ok/55 bg-ok-dim text-ok-soft'
                        : 'border-danger/55 bg-danger-dim text-danger-strong',
                    ].join(' ')}
                  >
                    {statusMessage.text}
                  </p>
                )}
              </section>

              <section className="space-y-4 rounded-lg border border-line bg-elevated p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h4 className="text-[0.875rem] font-semibold text-fg">服务配置</h4>
                  {dirty && (
                    <span className="inline-flex items-center rounded-md border border-accent/55 bg-accent-dim px-2 py-0.5 text-[0.75rem] font-medium text-accent-soft">
                      有未应用的更改
                    </span>
                  )}
                </div>

                <label className="flex cursor-pointer items-start gap-2.5">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    disabled={controlsDisabled}
                    onChange={(event) => updateDraft({ enabled: event.target.checked })}
                    className="mt-0.5 h-4 w-4 accent-accent disabled:cursor-not-allowed disabled:opacity-45"
                  />
                  <span className="text-[0.875rem] leading-relaxed text-fg">
                    <strong className="font-semibold">启用 MCP 服务</strong>
                    <span className="block text-[0.75rem] text-fg-dim">
                      修改后点击「应用配置」保存并启动或停止服务。
                    </span>
                  </span>
                </label>

                <div className="grid gap-3 border-t border-line-soft pt-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1.5 text-[0.8125rem] text-fg-dim">
                    监听地址
                    <select
                      id="mcp-bind-address"
                      value={bindValue}
                      disabled={controlsDisabled}
                      onChange={(event) => handleBindChange(event.target.value)}
                      className="w-full rounded-lg border border-line bg-panel px-3 py-1.5 text-[0.8125rem] text-fg outline-none transition-colors focus:border-accent disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {bindOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    <span className="text-[0.75rem] leading-relaxed text-fg-faint">
                      仅本机仅绑定 127.0.0.1；跨机接入建议优先选择 Tailscale 地址。
                    </span>
                  </label>

                  <label className="flex flex-col gap-1.5 text-[0.8125rem] text-fg-dim">
                    监听端口（1024–65535）
                    <input
                      id="mcp-port"
                      type="number"
                      min={MIN_MCP_PORT}
                      max={MAX_MCP_PORT}
                      step={1}
                      value={portInput}
                      disabled={controlsDisabled}
                      onChange={(event) => handlePortChange(event.target.value)}
                      className="w-full rounded-lg border border-line bg-panel px-3 py-1.5 font-mono text-[0.8125rem] text-fg outline-none transition-colors focus:border-accent disabled:cursor-not-allowed disabled:opacity-45"
                    />
                    {portError && (
                      <span role="alert" className="text-[0.75rem] leading-relaxed text-danger-strong">
                        {portError}
                      </span>
                    )}
                  </label>
                </div>

                {interfaceError && (
                  <p role="alert" className="text-[0.75rem] leading-relaxed text-danger-strong">
                    读取网卡列表失败：{interfaceError}
                  </p>
                )}

                {showPlaintextWarning && (
                  <div
                    role="alert"
                    className="rounded-lg border border-danger/55 bg-danger-dim px-3 py-2 text-[0.8125rem] leading-relaxed text-danger-strong"
                  >
                    当前选择普通局域网/其他网卡 IP，将使用明文 HTTP 传输，Token 与请求内容可能被同网段监听；建议优先使用 Tailscale 或配置 HTTPS 反向代理。
                  </div>
                )}

                <div className="space-y-2 border-t border-line-soft pt-3">
                  <span className="text-[0.8125rem] text-fg-dim">权限模式</span>
                  <div
                    role="group"
                    aria-label="MCP 权限模式"
                    className="inline-flex overflow-hidden rounded-lg border border-line bg-bg"
                  >
                    <button
                      type="button"
                      aria-pressed={draft.accessMode === 'read_only'}
                      disabled={controlsDisabled}
                      onClick={() => updateDraft({ accessMode: 'read_only' })}
                      className={[
                        'px-3 py-1.5 text-[0.8125rem] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                        draft.accessMode === 'read_only'
                          ? 'bg-accent text-accent-ink'
                          : 'bg-transparent text-fg-dim hover:text-fg',
                      ].join(' ')}
                    >
                      仅只读诊断
                    </button>
                    <button
                      type="button"
                      aria-pressed={draft.accessMode === 'read_write'}
                      disabled={controlsDisabled}
                      onClick={() => updateDraft({ accessMode: 'read_write' })}
                      className={[
                        'border-l border-line px-3 py-1.5 text-[0.8125rem] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                        draft.accessMode === 'read_write'
                          ? 'bg-accent text-accent-ink'
                          : 'bg-transparent text-fg-dim hover:text-fg',
                      ].join(' ')}
                    >
                      诊断 + 写入控制
                    </button>
                  </div>
                  <p className="text-[0.75rem] leading-relaxed text-fg-dim">
                    {draft.accessMode === 'read_only'
                      ? '仅只读诊断：只暴露诊断类工具，不允许修改任务或写入数据。'
                      : '诊断 + 写入控制：额外允许任务控制与写入类工具，请确认已启用 Token 鉴权。'}
                  </p>
                </div>

                {applyError && (
                  <p
                    role="alert"
                    className="rounded-lg border border-danger/55 bg-danger-dim px-3 py-2 text-[0.8125rem] leading-relaxed text-danger-strong"
                  >
                    应用 MCP 配置失败：{applyError}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 border-t border-line-soft pt-3">
                  <button
                    type="button"
                    disabled={controlsDisabled || applying || Boolean(portError)}
                    onClick={() => {
                      void handleApply();
                    }}
                    className="rounded-lg bg-accent px-4 py-1.5 text-[0.875rem] font-semibold text-accent-ink transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {applying ? '正在应用…' : '应用配置'}
                  </button>
                  <span className="text-[0.75rem] text-fg-dim">
                    {applying ? '正在应用并等待服务状态更新…' : '草稿仅保存在本地，点击「应用配置」后生效。'}
                  </span>
                </div>
              </section>

              <section className="space-y-3 rounded-lg border border-line bg-elevated p-4">
                <div>
                  <h4 className="text-[0.875rem] font-semibold text-fg">Token 管理</h4>
                  <p className="mt-1 text-[0.8125rem] leading-relaxed text-fg-dim">
                    Token 独立存储，不随普通设置自动加载；仅在点击显示或复制时按需读取。重置后旧 Token 立即失效。
                  </p>
                </div>
                <label htmlFor="mcp-token-input" className="block text-[0.8125rem] text-fg-dim">
                  MCP Token
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    id="mcp-token-input"
                    type={tokenVisible ? 'text' : 'password'}
                    value={token ?? ''}
                    readOnly
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={
                      tokenLoading
                        ? '读取中…'
                        : tokenError
                          ? 'Token 暂不可用'
                          : status?.tokenConfigured
                            ? '••••••••'
                            : ''
                    }
                    className="min-w-0 flex-1 rounded-lg border border-line bg-panel px-3 py-1.5 font-mono text-[0.8125rem] text-fg outline-none disabled:cursor-not-allowed disabled:opacity-45"
                  />
                  <button
                    type="button"
                    disabled={rotatingToken || tokenLoading}
                    onClick={() => {
                      void handleToggleTokenVisible();
                    }}
                    className="rounded-lg border border-line bg-transparent px-2.5 py-1.5 text-[0.75rem] text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {tokenVisible ? '隐藏' : '显示'}
                  </button>
                </div>
                {tokenError && (
                  <p role="alert" className="text-[0.75rem] leading-relaxed text-danger-strong">
                    读取 MCP Token 失败：{tokenError}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={rotatingToken || tokenLoading}
                    onClick={() => {
                      void handleCopyToken();
                    }}
                    className="rounded-lg border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-medium text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    复制 Token
                  </button>
                  <button
                    type="button"
                    disabled={rotatingToken}
                    onClick={() => setConfirmReset(true)}
                    className="rounded-lg border border-danger/55 bg-transparent px-3 py-1.5 text-[0.8125rem] font-medium text-danger-strong transition-colors hover:bg-danger-dim disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    重置 Token
                  </button>
                </div>
                {confirmReset && (
                  <div
                    role="region"
                    aria-label="确认重置 MCP Token"
                    className="space-y-2 rounded-lg border border-danger/45 bg-danger-dim px-3 py-2.5"
                  >
                    <p className="text-[0.8125rem] leading-relaxed text-danger-strong">
                      确定重置 MCP Token 吗？旧 Token 会立即失效，所有已配置的客户端都需要更新为新的 Token。
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={rotatingToken}
                        onClick={() => setConfirmReset(false)}
                        className="rounded-lg border border-line bg-transparent px-3 py-1 text-[0.8125rem] text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={rotatingToken}
                        onClick={() => {
                          void handleConfirmRotate();
                        }}
                        className="rounded-lg border border-danger/55 bg-transparent px-3 py-1 text-[0.8125rem] font-medium text-danger-strong transition-colors hover:bg-danger-dim disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {rotatingToken ? '正在重置…' : '确认重置'}
                      </button>
                    </div>
                  </div>
                )}
              </section>

              <section className="space-y-3 rounded-lg border border-line bg-elevated p-4">
                <h4 className="text-[0.875rem] font-semibold text-fg">客户端连接配置</h4>
                <p className="text-[0.8125rem] leading-relaxed text-fg-dim">
                  当前监听 URL：
                  <code className="ml-1 break-all rounded bg-bg px-1.5 py-0.5 font-mono text-[0.75rem] text-fg">
                    {listenUrl ?? '未监听（请先启用并应用服务）'}
                  </code>
                </p>
                {showEffectivePlaintextWarning && (
                  <div
                    role="alert"
                    className="rounded-lg border border-danger/55 bg-danger-dim px-3 py-2 text-[0.8125rem] leading-relaxed text-danger-strong"
                  >
                    当前服务正在通过明文 HTTP 在非本机地址监听，客户端配置将明文传输 Token 与请求内容；建议改用 Tailscale 或配置 HTTPS 反向代理。
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!listenUrl}
                    onClick={() => {
                      void handleCopyConfig(false);
                    }}
                    className="rounded-lg border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-medium text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    复制连接配置（不含密钥）
                  </button>
                  <button
                    type="button"
                    disabled={!listenUrl || rotatingToken || !status?.tokenConfigured}
                    onClick={() => {
                      void handleCopyConfig(true);
                    }}
                    className="rounded-lg border border-line bg-transparent px-3 py-1.5 text-[0.8125rem] font-medium text-fg-dim transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    复制含 Token 配置
                  </button>
                </div>
                <p className="text-[0.75rem] leading-relaxed text-danger-strong">
                  含真实密钥，请勿在聊天记录、截图或日志中泄露。
                </p>
                {copyFeedback && <p className="text-[0.75rem] text-fg-dim">{copyFeedback}</p>}
              </section>

              <section className="rounded-lg border border-line bg-elevated p-4">
                <button
                  type="button"
                  aria-expanded={toolsExpanded}
                  onClick={() => setToolsExpanded((expanded) => !expanded)}
                  className="flex w-full items-center justify-between gap-3 text-left"
                >
                  <span className="text-[0.875rem] font-semibold text-fg">
                    已暴露工具（{status?.toolCount ?? 0}）
                  </span>
                  <span className="text-[0.75rem] text-fg-dim">
                    {toolsExpanded ? '收起' : '展开查看'}
                  </span>
                </button>
                {toolsExpanded && (
                  <ul className="mt-3 space-y-2 border-t border-line-soft pt-3">
                    {(status?.tools ?? []).map((tool) => (
                      <li key={tool.name} className="text-[0.8125rem] leading-relaxed">
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="rounded bg-bg px-1.5 py-0.5 font-mono text-[0.75rem] text-fg">
                            {tool.name}
                          </code>
                          <span
                            className={[
                              'inline-flex rounded-md border px-1.5 py-0.5 text-[0.6875rem] font-medium',
                              tool.access === 'read_write'
                                ? 'border-danger/55 bg-danger-dim text-danger-strong'
                                : 'border-line-strong bg-bg text-fg-dim',
                            ].join(' ')}
                          >
                            {tool.access === 'read_write' ? '写入' : '只读'}
                          </span>
                        </div>
                        <span className="mt-1 block text-fg-dim">{tool.description}</span>
                      </li>
                    ))}
                    {(status?.tools?.length ?? 0) === 0 && (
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
