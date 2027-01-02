import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog } from '@tauri-apps/plugin-dialog';

/** 与 `src-tauri/src/lib.rs` 中 `AppInfo`（camelCase 序列化）保持一致。 */
export interface AppInfo {
  productName: string;
  version: string;
  portable: boolean;
  dataDir: string;
  customFontsDir: string;
  customFontsDirs?: string[];
  defaultCustomFontsDir?: string;
  customFontsDirOverridden?: boolean;
  builtinFontsDir: string;
  pgsTmpDir: string;
  webviewDataDir: string | null;
}

/** 与 `subtitle_core::mcp::McpAccessMode`（snake_case）保持一致。 */
export type McpAccessMode = 'read_only' | 'read_write';

/** 与 `subtitle_core::mcp::McpPermissionTier`（snake_case）保持一致。 */
export type McpPermissionTier = 'read_info' | 'local_process' | 'ai_tools' | 'file_access';

/** 与 `subtitle_core::mcp::McpPermissions`（camelCase）保持一致。 */
export interface McpPermissions {
  readInfo: boolean;
  localProcess: boolean;
  aiTools: boolean;
  fileAccess: boolean;
}

/** 与 `subtitle_core::mcp::McpBindMode`（serde tag = kind, snake_case）保持一致。 */
export type McpBindMode =
  | { kind: 'local_only' }
  | { kind: 'interface_ip'; ip: string };

/** 与 `subtitle_core::mcp::McpConfig` v3（camelCase）保持一致。 */
export interface McpConfig {
  enabled: boolean;
  bindMode: McpBindMode;
  port: number;
  permissions: McpPermissions;
  allowedDirectories: string[];
}

/** 与 `subtitle_core::mcp::McpServerState`（snake_case）保持一致。 */
export type McpServerState = 'disabled' | 'starting' | 'running' | 'stopping' | 'failed';

/** 与 `subtitle_core::mcp::McpToolCatalogItem`（camelCase）保持一致。 */
export interface McpToolCatalogItem {
  name: string;
  description: string;
  access: McpAccessMode;
  tier: McpPermissionTier;
}

/** 与 `subtitle_core::mcp::McpStatusDto`（camelCase）保持一致。 */
export interface McpStatusDto {
  state: McpServerState;
  desiredConfig: McpConfig;
  effectiveConfig: McpConfig | null;
  effectiveListenAddr: string | null;
  /** 兼容字段：由 `permissions.localProcess` 派生。 */
  accessMode: McpAccessMode;
  permissions: McpPermissions;
  allowedDirectories: string[];
  lastError: string | null;
  tokenConfigured: boolean;
  toolCount: number;
  tools: McpToolCatalogItem[];
}

/** 与 `subtitle_core::mcp::McpTokenDto`（camelCase）保持一致。 */
export interface McpTokenDto {
  token: string;
}

/** 与 `subtitle_core::mcp::NetworkInterfaceKind`（snake_case）保持一致。 */
export type NetworkInterfaceKind = 'loopback' | 'tailscale' | 'lan' | 'other';

/** 与 `subtitle_core::mcp::NetworkInterfaceDto`（camelCase）保持一致。 */
export interface NetworkInterfaceDto {
  name: string;
  ip: string;
  kind: NetworkInterfaceKind;
  recommended: boolean;
}

/** 与 `subtitle_core::llm::LlmProxyMode`（camelCase）保持一致。 */
export type LlmProxyMode = 'direct' | 'system' | 'custom';

/** 与 `subtitle_core::llm::LlmProxySettingsView`（camelCase）保持一致。 */
export interface LlmProxySettingsView {
  mode: LlmProxyMode;
  customUrl: string | null;
  hasCustomCredentials: boolean;
}

/** 与 `subtitle_core::llm::LlmProxyCustomUrlAction`（serde tag = mode）保持一致。 */
export type LlmProxyCustomUrlAction =
  | { mode: 'keep' }
  | { mode: 'set'; url: string }
  | { mode: 'clear' };

/** 与 `subtitle_core::llm::LlmProxySettingsUpdate`（camelCase）保持一致。 */
export interface LlmProxySettingsUpdate {
  mode: LlmProxyMode;
  customUrlAction?: LlmProxyCustomUrlAction;
}

/** 与 `subtitle_core::vault::VaultLlmConfig`（camelCase）保持一致。 */
export interface DesktopVaultLlmConfig {
  providerId: string;
  apiUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  sendSystemPrompt: boolean;
  lowLatencyMode?: boolean;
  streamKeepAlive?: boolean;
}

/** 与 `subtitle_core::vault::VaultLlmProfile`（camelCase）保持一致。 */
export interface DesktopVaultLlmProfile {
  id: string;
  name: string;
  config: DesktopVaultLlmConfig;
}

export type DesktopVaultHealth = 'ready' | 'unmigrated' | 'corrupt';

/** 与 `src-tauri/src/lib.rs` 中 `DesktopVaultSnapshot`（camelCase）保持一致。 */
export interface DesktopVaultSnapshot {
  health: DesktopVaultHealth;
  migrated: boolean;
  revision: number;
  activeTranslationProfileId: string;
  translationProfiles: DesktopVaultLlmProfile[];
  cleanerConfig: DesktopVaultLlmConfig;
}

/** 与 `subtitle_core::vault::VaultMigrationPayload`（camelCase）保持一致。 */
export interface VaultMigrationPayload {
  activeTranslationProfileId: string;
  translationProfiles: DesktopVaultLlmProfile[];
  cleanerConfig: DesktopVaultLlmConfig;
}

/** 与 `subtitle_core::vault::VaultScope`（camelCase）保持一致。 */
export type VaultScope = 'translation' | 'cleaner';

/** 与 `subtitle_core::presets::AssLineStyle`（camelCase）保持一致。 */
export interface DesktopAssLineStyle {
  font: string;
  fontSize: number;
  scaleX?: number;
  color: string;
  outlineColor: string;
  outlineWidth: number;
  shadow: number;
  bold: boolean;
  italic: boolean;
}

/** 与 `subtitle_core::presets::AssStylePreset`（camelCase）保持一致。 */
export interface DesktopAssStylePreset {
  /** 自定义预设展示名；内置预设与旧版持久化 JSON 通常缺省。 */
  name?: string;
  align: number;
  marginV: number;
  /** 显式覆盖 Default（中文）样式的 MarginV；缺省由转换公式自动计算。 */
  primaryMarginV?: number;
  /** 显式覆盖 Secondary（外语）样式的 MarginV；缺省复用 `marginV`。 */
  secondaryMarginV?: number;
  marginL: number;
  marginR: number;
  gap: number;
  resX: number;
  resY: number;
  encoding: number;
  autoFitLongLine?: boolean;
  bilingualSeparateLayers?: boolean;
  zh: DesktopAssLineStyle;
  other: DesktopAssLineStyle;
}

/** 与 `subtitle_core::vault::CustomStylePreset`（camelCase）保持一致。 */
export interface DesktopCustomStylePreset {
  id: string;
  name: string;
  style: DesktopAssStylePreset;
}

export interface SyncedPromptTemplate {
  id: string;
  name: string;
  description: string;
  content: string;
}

export interface SyncedGlossaryItem {
  id: string;
  name: string;
  content: string;
}

/** 与 `subtitle_core::vault::PresetsSyncPayload`（camelCase）保持一致。 */
export interface AppPresetsSyncPayload {
  customPromptTemplates: SyncedPromptTemplate[];
  glossaries: SyncedGlossaryItem[];
  cleanerCustomPrompt: string | null;
  /** 旧版单槽位字段；新版固定提交 null，仅保留向后兼容。 */
  customAssStyle: DesktopAssStylePreset | null;
  /** 多套自定义 ASS 样式方案；省略时后端保留旧版兼容行为。 */
  customStylePresets?: DesktopCustomStylePreset[];
  /** 默认自定义/内置样式预设 id；显式 null 表示清除默认标记。 */
  defaultStylePresetId?: string | null;
}

/** 与 `subtitle_core::vault::PresetsSyncState`（camelCase）保持一致。 */
export interface AppPresetsSnapshot {
  revision: number;
  customPromptTemplates: SyncedPromptTemplate[];
  glossaries: SyncedGlossaryItem[];
  cleanerCustomPrompt: string | null;
  customStylePresets: DesktopCustomStylePreset[];
  defaultStylePresetId?: string;
}

/** 与 `src-tauri/src/lib.rs` 中 `AppPresetsSyncResult`（camelCase）保持一致。 */
export interface AppPresetsSyncResult {
  revision: number;
}

/** 与 Rust `VaultIpcError`（camelCase）保持一致。 */
export interface VaultIpcErrorPayload {
  code: string;
  message: string;
  currentRevision?: number;
}

/**
 * 判断当前是否运行在可用的 Tauri WebView 内。
 *
 * 仅在 `isTauri()` 返回 `true` 且宿主对象上的 `__TAURI_INTERNALS__.invoke`
 * 确实为可调用函数时返回 `true`；SSR / jsdom / 普通浏览器或残留的不完整全局对象
 * 一律安全返回 `false`，避免误走 IPC 分支。
 */
export function isTauriRuntime(): boolean {
  try {
    if (typeof isTauri !== 'function' || !isTauri()) return false;
  } catch {
    return false;
  }
  try {
    const host = typeof window !== 'undefined' ? window : globalThis;
    if (!host || typeof host !== 'object') return false;
    const internals = (host as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    if (!internals || typeof internals !== 'object') return false;
    const invokeFn = (internals as { invoke?: unknown }).invoke;
    return typeof invokeFn === 'function';
  } catch {
    return false;
  }
}

/** Tauri IPC `invoke` 的薄封装，便于统一调用与后续 mock。 */
export async function invokeTauri<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  return invoke<T>(command, args);
}

export function getAppInfo(): Promise<AppInfo> {
  return invokeTauri<AppInfo>('app_info');
}

export function openCustomFontsDir(): Promise<void> {
  return invokeTauri<void>('open_custom_fonts_dir');
}

export function setCustomFontsDir(path: string): Promise<AppInfo> {
  return invokeTauri<AppInfo>('set_custom_fonts_dir', { path });
}

export function resetCustomFontsDir(): Promise<AppInfo> {
  return invokeTauri<AppInfo>('reset_custom_fonts_dir');
}

/**
 * 调用桌面端目录选择对话框选择自定义字体目录；非 Tauri 环境明确拒绝。
 * 注意：选中的路径原样返回（不裁剪首尾空白），避免破坏合法目录名。
 */
export async function pickCustomFontsDir(defaultPath?: string): Promise<string | null> {
  if (!isTauriRuntime()) {
    throw new Error('选择字体目录仅在桌面端可用');
  }
  const selected = await openDialog({
    directory: true,
    multiple: false,
    title: '选择自定义字体目录',
    ...(defaultPath ? { defaultPath } : {}),
  });
  if (typeof selected !== 'string') return null;
  if (selected.trim().length === 0) return null;
  return selected;
}

/**
 * 解析实际生效的自定义字体目录列表。
 * 优先使用后端返回的 `customFontsDirs`，缺失或为空时回退到兼容字段 `customFontsDir`。
 */
export function getEffectiveCustomFontDirs(info: AppInfo | null | undefined): string[] {
  if (!info) return [];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const raw of info.customFontsDirs ?? []) {
    if (typeof raw !== 'string') continue;
    const dir = raw.trim();
    if (dir.length === 0 || seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  if (dirs.length > 0) return dirs;
  const fallback = typeof info.customFontsDir === 'string' ? info.customFontsDir.trim() : '';
  return fallback.length > 0 ? [fallback] : [];
}

const MCP_DESKTOP_ONLY_ERROR = 'MCP 服务仅在桌面端可用';

export function getMcpStatus(): Promise<McpStatusDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(MCP_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<McpStatusDto>('get_mcp_status');
}

export function applyMcpConfig(config: McpConfig): Promise<McpStatusDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(MCP_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<McpStatusDto>('apply_mcp_config', { config });
}

export function getMcpToken(): Promise<McpTokenDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(MCP_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<McpTokenDto>('get_mcp_token');
}

export function rotateMcpToken(): Promise<McpTokenDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(MCP_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<McpTokenDto>('rotate_mcp_token');
}

export function listNetworkInterfaces(): Promise<NetworkInterfaceDto[]> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(MCP_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<NetworkInterfaceDto[]>('list_network_interfaces');
}

/**
 * 订阅 MCP 状态推送事件；非 Tauri 环境或监听注册失败时返回无害的空取消函数。
 */
export async function subscribeMcpStatus(
  handler: (status: McpStatusDto) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  try {
    return await listen<McpStatusDto>('mcp://status', (event) => {
      handler(event.payload);
    });
  } catch {
    return () => {};
  }
}

export function getLlmProxySettings(): Promise<LlmProxySettingsView> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error('全局 LLM 代理设置仅在桌面端可用'));
  }
  return invokeTauri<LlmProxySettingsView>('llm_get_proxy_settings');
}

export function updateLlmProxySettings(
  patch: LlmProxySettingsUpdate,
): Promise<LlmProxySettingsView> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error('全局 LLM 代理设置仅在桌面端可用'));
  }
  return invokeTauri<LlmProxySettingsView>('llm_update_proxy_settings', { patch });
}

const VAULT_DESKTOP_ONLY_ERROR = 'LLM Vault 与预设同步仅在桌面端可用';

export function llmVaultLoadDesktop(): Promise<DesktopVaultSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(VAULT_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<DesktopVaultSnapshot>('llm_vault_load_desktop');
}

export function llmVaultMigrate(payload: VaultMigrationPayload): Promise<DesktopVaultSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(VAULT_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<DesktopVaultSnapshot>('llm_vault_migrate', { payload });
}

export function llmVaultSaveTranslationStore(
  activeTranslationProfileId: string,
  translationProfiles: DesktopVaultLlmProfile[],
  expectedRevision: number,
): Promise<DesktopVaultSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(VAULT_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<DesktopVaultSnapshot>('llm_vault_save_translation_store', {
    activeTranslationProfileId,
    translationProfiles,
    expectedRevision,
  });
}

export function llmVaultSaveCleanerConfig(
  config: DesktopVaultLlmConfig,
  expectedRevision: number,
): Promise<DesktopVaultSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(VAULT_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<DesktopVaultSnapshot>('llm_vault_save_cleaner_config', {
    config,
    expectedRevision,
  });
}

export function llmVaultClearApiKey(
  scope: VaultScope,
  profileId: string | null,
  expectedRevision: number,
): Promise<DesktopVaultSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(VAULT_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<DesktopVaultSnapshot>('llm_vault_clear_api_key', {
    scope,
    profileId,
    expectedRevision,
  });
}

/**
 * 仅按 Unicode `White_Space` 裁剪首尾空白，与 Rust `str::trim()` 保持一致。
 * 注意：JS `String.prototype.trim()` 还会裁剪 U+FEFF（BOM），而 Rust 不会。
 */
export function trimRustWhitespace(value: string): string {
  return value.replace(/^[\p{White_Space}]+|[\p{White_Space}]+$/gu, '');
}

function normalizeAppPresetsSnapshot(raw: unknown): AppPresetsSnapshot {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const revision =
    typeof record.revision === 'number' && Number.isFinite(record.revision)
      ? Math.max(0, Math.trunc(record.revision))
      : 0;
  const customPromptTemplates = Array.isArray(record.customPromptTemplates)
    ? record.customPromptTemplates.flatMap((entry): SyncedPromptTemplate[] => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
        const item = entry as Record<string, unknown>;
        if (typeof item.id !== 'string' || !item.id.trim()) return [];
        const id = item.id.trim();
        return [
          {
            id,
            name: typeof item.name === 'string' ? item.name : id,
            description: typeof item.description === 'string' ? item.description : '',
            content: typeof item.content === 'string' ? item.content : '',
          },
        ];
      })
    : [];
  const glossaries = Array.isArray(record.glossaries)
    ? record.glossaries.flatMap((entry): SyncedGlossaryItem[] => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
        const item = entry as Record<string, unknown>;
        if (typeof item.id !== 'string' || !item.id.trim()) return [];
        const id = item.id.trim();
        return [
          {
            id,
            name: typeof item.name === 'string' ? item.name : id,
            content: typeof item.content === 'string' ? item.content : '',
          },
        ];
      })
    : [];
  const customStylePresets = Array.isArray(record.customStylePresets)
    ? record.customStylePresets.flatMap((entry): DesktopCustomStylePreset[] => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
        const item = entry as Record<string, unknown>;
        if (
          typeof item.id !== 'string' ||
          trimRustWhitespace(item.id).length === 0 ||
          !item.style ||
          typeof item.style !== 'object' ||
          Array.isArray(item.style)
        ) {
          return [];
        }
        // 后端权威快照的 id/name 原样保留（包括首尾空白与 U+FEFF），避免写回时被破坏。
        const id = item.id;
        const name =
          typeof item.name === 'string' && trimRustWhitespace(item.name).length > 0
            ? item.name
            : id;
        return [
          {
            id,
            name,
            style: item.style as unknown as DesktopAssStylePreset,
          },
        ];
      })
    : [];
  const cleanerCustomPrompt =
    typeof record.cleanerCustomPrompt === 'string' ? record.cleanerCustomPrompt : null;
  const defaultStylePresetId =
    typeof record.defaultStylePresetId === 'string' &&
    trimRustWhitespace(record.defaultStylePresetId).length > 0
      ? record.defaultStylePresetId
      : undefined;
  return {
    revision,
    customPromptTemplates,
    glossaries,
    cleanerCustomPrompt,
    customStylePresets,
    ...(defaultStylePresetId !== undefined ? { defaultStylePresetId } : {}),
  };
}

export function appPresetsLoad(): Promise<AppPresetsSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(VAULT_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<unknown>('app_presets_load').then(normalizeAppPresetsSnapshot);
}

export function appPresetsSync(
  payload: AppPresetsSyncPayload,
  expectedRevision: number,
): Promise<AppPresetsSyncResult> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error(VAULT_DESKTOP_ONLY_ERROR));
  }
  return invokeTauri<AppPresetsSyncResult>('app_presets_sync', {
    payload,
    expectedRevision,
  });
}

const typedArrayToStringTagGetter = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)?.get;

/** 使用原生 `%TypedArray%.prototype[@@toStringTag]` 品牌检查识别真正的 `Uint8Array`。 */
function isNativeUint8Array(value: unknown): value is Uint8Array {
  if (typeof typedArrayToStringTagGetter !== 'function') return false;
  try {
    return Reflect.apply(typedArrayToStringTagGetter, value, []) === 'Uint8Array';
  } catch {
    return false;
  }
}

function hasNativeByteLength(prototype: object, value: unknown): boolean {
  try {
    const getter = Object.getOwnPropertyDescriptor(prototype, 'byteLength')?.get;
    if (!getter) return false;
    Reflect.apply(getter, value, []);
    return true;
  } catch {
    return false;
  }
}

function isArrayBufferLike(value: unknown): value is ArrayBufferLike {
  if (hasNativeByteLength(ArrayBuffer.prototype, value)) return true;
  if (
    typeof SharedArrayBuffer !== 'undefined' &&
    hasNativeByteLength(SharedArrayBuffer.prototype, value)
  ) {
    return true;
  }
  return false;
}

/**
 * 将 Tauri v2 `tauri::ipc::Response` 返回的二进制载荷统一转为 `Uint8Array`。
 *
 * - `Uint8Array` 直接返回；
 * - `ArrayBuffer` / 共享缓冲以及任意 `ArrayBufferView`（含带 `byteOffset` 的视图）
 *   零拷贝包装为对应字节范围的 `Uint8Array`；
 * - `number[]` 按索引单次遍历，要求不存在稀疏项且每一项都是 `0..=255` 的整数
 *   （拒绝负数、小数、NaN、越界值及非数字），校验通过后复制为新的 `Uint8Array`。
 */
export function toUint8Array(data: unknown): Uint8Array {
  if (Array.isArray(data)) {
    const length = data.length;
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(data, index)) {
        throw new TypeError('无法解析 Tauri 返回的二进制数据：包含稀疏项');
      }
      const item: unknown = data[index];
      if (
        typeof item !== 'number' ||
        !Number.isInteger(item) ||
        item < 0 ||
        item > 255
      ) {
        throw new TypeError('无法解析 Tauri 返回的二进制数据：字节值必须为 0..255 的整数');
      }
      bytes[index] = item;
    }
    return bytes;
  }
  if (isNativeUint8Array(data)) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (isArrayBufferLike(data)) return new Uint8Array(data);
  throw new TypeError('无法解析 Tauri 返回的二进制数据');
}

/** 转为独立 `ArrayBuffer`（复制字节，避免共享底层缓冲或带 `byteOffset` 的视图影响 `FontFace`）。 */
export function toArrayBuffer(data: unknown): ArrayBuffer {
  const bytes = toUint8Array(data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}
