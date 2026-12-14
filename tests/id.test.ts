import { afterEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@/lib/id';

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createId', () => {
  it('优先使用 crypto.randomUUID', () => {
    const randomUUID = vi.fn(() => '11111111-2222-4333-8444-555555555555');
    vi.stubGlobal('crypto', { randomUUID, getRandomValues: undefined });

    expect(createId()).toBe('11111111-2222-4333-8444-555555555555');
    expect(randomUUID).toHaveBeenCalledTimes(1);
  });

  it('非安全上下文（randomUUID 为 undefined）时降级为合法 v4 UUID', () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      for (let i = 0; i < bytes.length; i++) bytes[i] = i * 17 + 3;
      return bytes;
    });
    vi.stubGlobal('crypto', { randomUUID: undefined, getRandomValues });

    const id = createId();
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(id).toMatch(UUID_V4_RE);
  });

  it('完全没有 crypto 时兜底生成，连续 1000 次不重复', () => {
    vi.stubGlobal('crypto', undefined);

    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) ids.add(createId());

    expect(ids.size).toBe(1000);
    for (const id of ids) expect(id.length).toBeGreaterThan(0);
  });

  it('randomUUID 存在但调用抛错时降级到 getRandomValues', () => {
    const randomUUID = vi.fn(() => {
      throw new TypeError('crypto.randomUUID is not available in insecure context');
    });
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      for (let i = 0; i < bytes.length; i++) bytes[i] = i * 31 + 7;
      return bytes;
    });
    vi.stubGlobal('crypto', { randomUUID, getRandomValues });

    const id = createId();
    expect(randomUUID).toHaveBeenCalledTimes(1);
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(id).toMatch(UUID_V4_RE);
  });

  it('randomUUID 与 getRandomValues 均抛错时降级到第 3 级兜底，前 8 字符不碰撞', () => {
    vi.stubGlobal('crypto', {
      randomUUID: () => {
        throw new TypeError('randomUUID unavailable');
      },
      getRandomValues: () => {
        throw new TypeError('getRandomValues unavailable');
      },
    });

    const prefixes = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const id = createId();
      expect(id).toMatch(UUID_V4_RE);
      prefixes.add(id.slice(0, 8));
    }
    expect(prefixes.size).toBe(1000);
  });
});
