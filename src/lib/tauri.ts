import { invoke, isTauri } from '@tauri-apps/api/core';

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

/** 与 `subtitle_core::mcp::McpSettings`（camelCase）保持一致。 */
export interface McpSettings {
  enabled: boolean;
  autoStart: boolean;
  port: number;
  authToken: string | null;
}

/** 与 `subtitle_core::mcp::McpToolSummary`（camelCase）保持一致。 */
export interface McpToolSummary {
  name: string;
  description: string;
}

/** 与 `subtitle_core::mcp::McpStatusSnapshot`（camelCase）保持一致。 */
export interface McpStatusSnapshot {
  enabled: boolean;
  autoStart: boolean;
  port: number;
  hasAuthToken: boolean;
  running: boolean;
  endpointUrl: string;
  lastError: string | null;
  toolCount: number;
  tools: McpToolSummary[];
}

/** 与 `subtitle_core::mcp::McpAuthTokenAction`（serde tag = mode）保持一致。 */
export type McpAuthTokenAction =
  | { mode: 'keep' }
  | { mode: 'set'; token: string }
  | { mode: 'clear' };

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

/** 与 `subtitle_core::mcp::McpSettingsUpdate`（camelCase，字段级合并）保持一致。 */
export interface McpSettingsUpdate {
  enabled?: boolean;
  autoStart?: boolean;
  port?: number;
  authTokenAction?: McpAuthTokenAction;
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

export function getMcpStatus(): Promise<McpStatusSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error('MCP 服务仅在桌面端可用'));
  }
  return invokeTauri<McpStatusSnapshot>('mcp_get_status');
}

export function updateMcpSettings(patch: McpSettingsUpdate): Promise<McpStatusSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(new Error('MCP 服务仅在桌面端可用'));
  }
  return invokeTauri<McpStatusSnapshot>('mcp_update_settings', { patch });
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
