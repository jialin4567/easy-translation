import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/** 与 `src-tauri/src/lib.rs` 中 `AppInfo`（camelCase 序列化）保持一致。 */
export interface AppInfo {
  productName: string;
  version: string;
  portable: boolean;
  dataDir: string;
  customFontsDir: string;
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
  color: string;
  outlineColor: string;
  outlineWidth: number;
  shadow: number;
  bold: boolean;
  italic: boolean;
}

/** 与 `subtitle_core::presets::AssStylePreset`（camelCase）保持一致。 */
export interface DesktopAssStylePreset {
  align: number;
  marginV: number;
  marginL: number;
  marginR: number;
  gap: number;
  resX: number;
  resY: number;
  encoding: number;
  zh: DesktopAssLineStyle;
  other: DesktopAssLineStyle;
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
  customAssStyle: DesktopAssStylePreset | null;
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
