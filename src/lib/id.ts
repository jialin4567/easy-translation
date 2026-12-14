/**
 * 跨环境唯一 ID 生成器。
 *
 * 背景：局域网 HTTP 访问属于非安全上下文（insecure context），此时浏览器不暴露
 * `crypto.randomUUID()`，直接调用会抛 TypeError。这里按能力逐级降级，保证任何环境都能拿到 ID：
 *
 * 1. 优先 `crypto.randomUUID()`；
 * 2. 有 `crypto.getRandomValues()` 时手写 RFC 4122 v4 UUID；
 * 3. 完全没有 `crypto` 时用时间戳 + 自增计数 + 随机串兜底。
 */

let fallbackCounter = 0;

function formatUuidV4(bytes: Uint8Array): string {
  // 版本位固定为 4，variant 位固定为 RFC 4122（10xx）。
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    hex.push(bytes[i].toString(16).padStart(2, '0'));
  }
  const joined = hex.join('');
  return [
    joined.slice(0, 8),
    joined.slice(8, 12),
    joined.slice(12, 16),
    joined.slice(16, 20),
    joined.slice(20, 32),
  ].join('-');
}

export function createId(): string {
  const cryptoObj = globalThis.crypto;

  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    try {
      return cryptoObj.randomUUID();
    } catch {
      // 某些非安全上下文会暴露函数但调用即抛错，继续走降级分支。
    }
  }

  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    try {
      const bytes = new Uint8Array(16);
      cryptoObj.getRandomValues(bytes);
      return formatUuidV4(bytes);
    } catch {
      // 继续走无 crypto 兜底。
    }
  }

  // 第 3 级兜底：没有可用 crypto 时，用自增计数填前 4 字节保证同毫秒不碰撞，
  // 其余字节由 Math.random() 填充，整体仍走同一 formatUuidV4 输出，前 8 字符即计数，天然唯一。
  fallbackCounter = (fallbackCounter + 1) % 0x100000000;
  const fallbackBytes = new Uint8Array(16);
  const view = new DataView(fallbackBytes.buffer);
  view.setUint32(0, fallbackCounter);
  view.setUint32(4, Math.floor(Math.random() * 0x100000000));
  view.setUint32(8, Math.floor(Math.random() * 0x100000000));
  view.setUint32(12, Date.now() >>> 0);
  return formatUuidV4(fallbackBytes);
}
