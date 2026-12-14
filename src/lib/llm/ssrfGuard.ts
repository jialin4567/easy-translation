import dns from 'node:dns';
import net from 'node:net';
import { Agent } from 'undici';

export const DEFAULT_PUBLIC_LLM_HOSTS: readonly string[] = [
  'api.deepseek.com',
  'openrouter.ai',
  'generativelanguage.googleapis.com',
  'api.openai.com',
  'api.siliconflow.cn',
  'api.groq.com',
  'api.moonshot.cn',
  'dashscope.aliyuncs.com',
  'ark.cn-beijing.volces.com',
  'api.x.ai',
] as const;

export const ALLOWED_PATH_SUFFIXES: readonly string[] = [
  '/chat/completions',
  '/responses',
] as const;

export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
export const MIN_MAX_BODY_BYTES = 1024; // 1 KB
export const MAX_ALLOWED_BODY_BYTES = 50 * 1024 * 1024; // 50 MB

export const DEFAULT_PROXY_TIMEOUT_MS = 120_000; // 120 s
export const MIN_PROXY_TIMEOUT_MS = 1_000; // 1 s
export const MAX_PROXY_TIMEOUT_MS = 600_000; // 10 min

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupAllFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface ProxyEnvConfig {
  ALLOWED_PUBLIC_LLM_HOSTS?: string;
  ALLOWED_LOCAL_LLM_HOSTS?: string;
  LLM_PROXY_MAX_BODY_BYTES?: string;
  LLM_PROXY_TIMEOUT_MS?: string;
  [key: string]: string | undefined;
}

export interface ParsedProxySecurityConfig {
  allowAllPublicHosts: boolean;
  allowedPublicHosts: Set<string>;
  allowedLocalHosts: Set<string>;
  maxBodyBytes: number;
  timeoutMs: number;
}

export interface ValidatedProxyTarget {
  url: URL;
  isLocalAllowed: boolean;
  resolvedAddresses: ResolvedAddress[];
}

export class ProxyGuardError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ProxyGuardError';
    this.status = status;
    this.code = code;
  }
}

export function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * 解析服务端代理环境变量。
 * - ALLOWED_PUBLIC_LLM_HOSTS 未设置时仅放行内置官方服务商域名
 * - 设置逗号分隔域名时与内置官方域名取并集
 * - 显式设为 "*" 时放行所有通过 SSRF IP 校验的公网 HTTPS 域名
 * - ALLOWED_LOCAL_LLM_HOSTS 精确匹配 host:port（如 192.168.1.10:11434）
 */
export function parseProxySecurityConfig(env: ProxyEnvConfig = process.env): ParsedProxySecurityConfig {
  const allowedPublicHosts = new Set<string>(DEFAULT_PUBLIC_LLM_HOSTS.map((h) => h.toLowerCase()));
  let allowAllPublicHosts = false;

  const rawPublic = env.ALLOWED_PUBLIC_LLM_HOSTS?.trim();
  if (rawPublic) {
    if (rawPublic === '*') {
      allowAllPublicHosts = true;
    } else {
      for (const token of rawPublic.split(',')) {
        const host = token.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        if (!host) continue;
        if (host === '*') {
          allowAllPublicHosts = true;
        } else {
          // 去掉可选端口（公网白名单按 hostname 匹配）
          const cleanHost = host.startsWith('[') ? host : host.split(':')[0];
          if (cleanHost) allowedPublicHosts.add(cleanHost);
        }
      }
    }
  }

  const allowedLocalHosts = new Set<string>();
  const rawLocal = env.ALLOWED_LOCAL_LLM_HOSTS?.trim();
  if (rawLocal) {
    for (const token of rawLocal.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) {
        allowedLocalHosts.add(normalized);
      }
    }
  }

  return {
    allowAllPublicHosts,
    allowedPublicHosts,
    allowedLocalHosts,
    maxBodyBytes: parsePositiveIntEnv(
      env.LLM_PROXY_MAX_BODY_BYTES,
      DEFAULT_MAX_BODY_BYTES,
      MIN_MAX_BODY_BYTES,
      MAX_ALLOWED_BODY_BYTES,
    ),
    timeoutMs: parsePositiveIntEnv(
      env.LLM_PROXY_TIMEOUT_MS,
      DEFAULT_PROXY_TIMEOUT_MS,
      MIN_PROXY_TIMEOUT_MS,
      MAX_PROXY_TIMEOUT_MS,
    ),
  };
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number.parseInt(part, 10);
    if (num < 0 || num > 255) return null;
    value = ((value << 8) | num) >>> 0;
  }
  return value;
}

function inIpv4Cidr(ipUint: number, baseIp: string, prefixLen: number): boolean {
  const base = parseIpv4ToUint32(baseIp);
  if (base === null) return false;
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipUint & mask) === (base & mask);
}

export function isBlockedIpv4(ip: string): boolean {
  const ipUint = parseIpv4ToUint32(ip);
  if (ipUint === null) return true;

  return (
    inIpv4Cidr(ipUint, '0.0.0.0', 8) || // Current network
    inIpv4Cidr(ipUint, '10.0.0.0', 8) || // RFC 1918
    inIpv4Cidr(ipUint, '100.64.0.0', 10) || // CGNAT / Tailscale
    inIpv4Cidr(ipUint, '127.0.0.0', 8) || // Loopback
    inIpv4Cidr(ipUint, '169.254.0.0', 16) || // Link-local / Cloud metadata
    inIpv4Cidr(ipUint, '172.16.0.0', 12) || // RFC 1918
    inIpv4Cidr(ipUint, '192.0.0.0', 24) || // IETF protocol assignments
    inIpv4Cidr(ipUint, '192.0.2.0', 24) || // TEST-NET-1
    inIpv4Cidr(ipUint, '192.168.0.0', 16) || // RFC 1918
    inIpv4Cidr(ipUint, '198.18.0.0', 15) || // Benchmarking
    inIpv4Cidr(ipUint, '198.51.100.0', 24) || // TEST-NET-2
    inIpv4Cidr(ipUint, '203.0.113.0', 24) || // TEST-NET-3
    inIpv4Cidr(ipUint, '224.0.0.0', 4) || // Multicast
    inIpv4Cidr(ipUint, '240.0.0.0', 4) // Reserved / Broadcast
  );
}

/**
 * 将 IPv6 展开为 8 个 16-bit 整数（支持 :: 压缩与末尾点分十进制 IPv4 映射形式）。
 */
function parseIpv6ToHextets(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }

  // 处理 IPv4 尾段（如 ::ffff:127.0.0.1）
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4Str = ip.slice(lastColon + 1);
    const v4Uint = parseIpv4ToUint32(v4Str);
    if (v4Uint === null) return null;
    const hi = ((v4Uint >>> 16) & 0xffff).toString(16);
    const lo = (v4Uint & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(':') : [];

  const missing =
    doubleColonParts.length === 2 ? 8 - (left.length + right.length) : 8 - left.length;
  if (missing < 0 || (doubleColonParts.length === 1 && missing !== 0)) return null;

  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  const hextets: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    hextets.push(Number.parseInt(g, 16));
  }
  return hextets;
}

export function isBlockedIpv6(ip: string): boolean {
  const h = parseIpv6ToHextets(ip);
  if (!h) return true;

  // :: (unspecified)
  if (h.every((v) => v === 0)) return true;
  // ::1 (loopback)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> 提取内嵌 IPv4 检查
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // 64:ff9b::/96 (NAT64) -> 提取内嵌 IPv4 检查
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // fc00::/7 (Unique Local Address)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local)
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (Multicast)
  if ((h[0] & 0xff00) === 0xff00) return true;
  // 100::/64 (Discard-Only)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // 2001:db8::/32 (Documentation)
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) return isBlockedIpv4(clean);
  if (ipVersion === 6) return isBlockedIpv6(clean);
  return true;
}

export function isAllowedLlmPathname(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, '');
  return ALLOWED_PATH_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function getCanonicalHostPort(url: URL): string {
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.hostname.toLowerCase()}:${port}`;
}

export async function defaultDnsLookupAll(hostname: string): Promise<ResolvedAddress[]> {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records
    .filter((r) => r.family === 4 || r.family === 6)
    .map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
}

/**
 * 校验目标 LLM 请求 URL 是否满足服务端安全基线，并返回固定解析后的 IP 列表（防 DNS Rebinding）。
 */
export async function validateProxyTarget(
  rawUrl: string,
  options?: {
    method?: string;
    env?: ProxyEnvConfig;
    dnsLookup?: DnsLookupAllFn;
  },
): Promise<ValidatedProxyTarget> {
  const method = (options?.method ?? 'POST').toUpperCase();
  if (method !== 'POST') {
    throw new ProxyGuardError(405, 'METHOD_NOT_ALLOWED', '代理接口仅允许 POST 请求');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProxyGuardError(400, 'INVALID_URL', '目标 API URL 格式无效');
  }

  if (parsed.username || parsed.password) {
    throw new ProxyGuardError(400, 'INVALID_URL', '目标 URL 不允许包含用户名或密码');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ProxyGuardError(403, 'PROTOCOL_FORBIDDEN', '仅支持 HTTPS（及白名单内网 HTTP）协议');
  }

  if (!isAllowedLlmPathname(parsed.pathname)) {
    throw new ProxyGuardError(
      403,
      'PATH_FORBIDDEN',
      `目标路径必须以 ${ALLOWED_PATH_SUFFIXES.join(' 或 ')} 结尾`,
    );
  }

  const securityConfig = parseProxySecurityConfig(options?.env);
  const hostLower = parsed.hostname.toLowerCase();
  const bareHost = hostLower.startsWith('[') && hostLower.endsWith(']') ? hostLower.slice(1, -1) : hostLower;
  const canonicalHostPort = getCanonicalHostPort(parsed);
  const isLocalAllowed = securityConfig.allowedLocalHosts.has(canonicalHostPort);

  if (isLocalAllowed) {
    // 命中内网/本地模型白名单（精确 host:port）：放行 http/https 与内网地址
    const ipVersion = net.isIP(bareHost);
    if (ipVersion === 4 || ipVersion === 6) {
      return {
        url: parsed,
        isLocalAllowed: true,
        resolvedAddresses: [{ address: bareHost, family: ipVersion }],
      };
    }

    const lookup = options?.dnsLookup ?? defaultDnsLookupAll;
    let addresses: ResolvedAddress[];
    try {
      addresses = await lookup(bareHost);
    } catch {
      throw new ProxyGuardError(502, 'DNS_LOOKUP_FAILED', `无法解析本地白名单主机：${bareHost}`);
    }
    if (addresses.length === 0) {
      throw new ProxyGuardError(502, 'DNS_LOOKUP_FAILED', `主机 ${bareHost} 未返回任何 IP 记录`);
    }
    return {
      url: parsed,
      isLocalAllowed: true,
      resolvedAddresses: addresses,
    };
  }

  // 非本地白名单目标：强制 HTTPS + 公网白名单 + 严格禁止私网/回环/元数据 IP
  if (parsed.protocol !== 'https:') {
    throw new ProxyGuardError(
      403,
      'HTTPS_REQUIRED',
      `非本地白名单目标必须使用 HTTPS；若需访问本地模型，请将 ${canonicalHostPort} 加入环境变量 ALLOWED_LOCAL_LLM_HOSTS`,
    );
  }

  if (!securityConfig.allowAllPublicHosts && !securityConfig.allowedPublicHosts.has(bareHost)) {
    throw new ProxyGuardError(
      403,
      'HOST_NOT_ALLOWED',
      `目标域名 ${bareHost} 未在公网白名单中。请在环境变量 ALLOWED_PUBLIC_LLM_HOSTS 中追加该域名`,
    );
  }

  // 如果目标直接写成 IP 字面量，先校验其是否属于受限网段
  const literalVersion = net.isIP(bareHost);
  if (literalVersion === 4 || literalVersion === 6) {
    if (isBlockedIp(bareHost)) {
      throw new ProxyGuardError(403, 'PRIVATE_IP_BLOCKED', '禁止代理请求访问私网、回环或云元数据 IP 地址');
    }
    return {
      url: parsed,
      isLocalAllowed: false,
      resolvedAddresses: [{ address: bareHost, family: literalVersion }],
    };
  }

  const lookup = options?.dnsLookup ?? defaultDnsLookupAll;
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(bareHost);
  } catch {
    throw new ProxyGuardError(502, 'DNS_LOOKUP_FAILED', `无法解析目标域名：${bareHost}`);
  }

  if (addresses.length === 0) {
    throw new ProxyGuardError(502, 'DNS_LOOKUP_FAILED', `域名 ${bareHost} 未解析到有效 IP 地址`);
  }

  for (const record of addresses) {
    if (isBlockedIp(record.address)) {
      throw new ProxyGuardError(
        403,
        'PRIVATE_IP_BLOCKED',
        `域名 ${bareHost} 解析到受限内网或保留 IP，已拦截（SSRF 防护）`,
      );
    }
  }

  return {
    url: parsed,
    isLocalAllowed: false,
    resolvedAddresses: addresses,
  };
}

/**
 * 检查 Content-Length 并按流式字节上限读取请求体，超限时抛出 413 ProxyGuardError。
 */
export async function readBodyTextWithLimit(
  stream: ReadableStream<Uint8Array> | null,
  contentLengthHeader: string | null,
  maxBytes: number,
): Promise<string> {
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new ProxyGuardError(
        413,
        'PAYLOAD_TOO_LARGE',
        `请求体大小（${declared} 字节）超过服务端上限（${maxBytes} 字节）`,
      );
    }
  }

  if (!stream) return '';

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ProxyGuardError(
          413,
          'PAYLOAD_TOO_LARGE',
          `请求体实际大小超过服务端上限（${maxBytes} 字节）`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder('utf-8').decode(merged);
}

/**
 * 构建绑定到已校验 IP 的 npm undici Agent，保留原始 Host 与 TLS SNI，防止 DNS Rebinding。
 * 注意：必须与同一 npm undici 导入的 fetch 配套使用。
 */
export function createPinnedUndiciAgent(
  resolvedAddresses: readonly ResolvedAddress[],
  timeoutMs: number,
  options: { keepAliveTimeout?: number } = {},
): Agent {
  const pinnedList = resolvedAddresses.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));

  return new Agent({
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
    keepAliveTimeout: options.keepAliveTimeout ?? 30_000,
    connectTimeout: Math.min(timeoutMs, 30_000),
    connect: {
      lookup: (_hostname, options, callback) => {
        const requestedFamily =
          typeof options === 'number'
            ? options
            : options && typeof options === 'object' && typeof options.family === 'number'
              ? options.family
              : 0;

        const filtered =
          requestedFamily === 4 || requestedFamily === 6
            ? pinnedList.filter((a) => a.family === requestedFamily)
            : pinnedList;
        const candidates = filtered.length > 0 ? filtered : pinnedList;

        const wantsAll =
          typeof options === 'object' && options !== null && Boolean(options.all);

        if (wantsAll) {
          (
            callback as (
              err: NodeJS.ErrnoException | null,
              addresses: Array<{ address: string; family: number }>,
            ) => void
          )(null, candidates);
          return;
        }

        const primary = candidates[0];
        (
          callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void
        )(null, primary.address, primary.family);
      },
    },
  });
}
