import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_PROXY_TIMEOUT_MS,
  DnsLookupAllFn,
  isAllowedLlmPathname,
  isBlockedIp,
  parseProxySecurityConfig,
  ProxyGuardError,
  readBodyTextWithLimit,
  validateProxyTarget,
} from '@/lib/llm/ssrfGuard';

const PUBLIC_DNS: DnsLookupAllFn = async () => [{ address: '93.184.216.34', family: 4 }];

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('ssrfGuard - IP & CIDR blocklist', () => {
  it('blocks private, loopback, link-local, metadata, and ULA IPv4/IPv6 addresses', () => {
    const blocked = [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '100.64.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:192.168.1.20',
      '64:ff9b::10.0.0.1',
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it('allows public IPv4 and IPv6 addresses', () => {
    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '172.15.255.255',
      '172.32.0.1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
    ];
    for (const ip of allowed) {
      expect(isBlockedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });
});

describe('ssrfGuard - path, method, allowlist, and local HTTP exceptions', () => {
  it('accepts only /chat/completions and /responses path suffixes', () => {
    expect(isAllowedLlmPathname('/v1/chat/completions')).toBe(true);
    expect(isAllowedLlmPathname('/v1beta/openai/chat/completions')).toBe(true);
    expect(isAllowedLlmPathname('/api/v1/chat/completions/')).toBe(true);
    expect(isAllowedLlmPathname('/v1/responses')).toBe(true);

    expect(isAllowedLlmPathname('/v1/models')).toBe(false);
    expect(isAllowedLlmPathname('/v1/chat/completions/extra')).toBe(false);
    expect(isAllowedLlmPathname('/latest/meta-data/')).toBe(false);
  });

  it('allows built-in official providers by default and rejects unlisted public hosts', async () => {
    const ok = await validateProxyTarget('https://api.deepseek.com/v1/chat/completions', {
      env: {},
      dnsLookup: PUBLIC_DNS,
    });
    expect(ok.isLocalAllowed).toBe(false);
    expect(ok.resolvedAddresses[0].address).toBe('93.184.216.34');

    const geminiOk = await validateProxyTarget(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      { env: {}, dnsLookup: PUBLIC_DNS },
    );
    expect(geminiOk.url.hostname).toBe('generativelanguage.googleapis.com');

    await expect(
      validateProxyTarget('https://relay.example.com/v1/chat/completions', {
        env: {},
        dnsLookup: PUBLIC_DNS,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'HOST_NOT_ALLOWED' });
  });

  it('merges ALLOWED_PUBLIC_LLM_HOSTS with built-in hosts and supports wildcard "*" with SSRF still active', async () => {
    const relayOk = await validateProxyTarget('https://relay.example.com/v1/responses', {
      env: { ALLOWED_PUBLIC_LLM_HOSTS: 'relay.example.com' },
      dnsLookup: PUBLIC_DNS,
    });
    expect(relayOk.url.hostname).toBe('relay.example.com');

    // Built-in host still works when custom host is appended
    const deepseekOk = await validateProxyTarget('https://api.deepseek.com/v1/chat/completions', {
      env: { ALLOWED_PUBLIC_LLM_HOSTS: 'relay.example.com' },
      dnsLookup: PUBLIC_DNS,
    });
    expect(deepseekOk.url.hostname).toBe('api.deepseek.com');

    // Wildcard allows public host
    const anyPublicOk = await validateProxyTarget('https://any-public.example.org/v1/chat/completions', {
      env: { ALLOWED_PUBLIC_LLM_HOSTS: '*' },
      dnsLookup: PUBLIC_DNS,
    });
    expect(anyPublicOk.url.hostname).toBe('any-public.example.org');

    // Wildcard STILL blocks DNS resolving to private/metadata IP
    await expect(
      validateProxyTarget('https://rebind.example.org/v1/chat/completions', {
        env: { ALLOWED_PUBLIC_LLM_HOSTS: '*' },
        dnsLookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    ).rejects.toMatchObject({ status: 403, code: 'PRIVATE_IP_BLOCKED' });
  });

  it('allows local HTTP only when exact host:port matches ALLOWED_LOCAL_LLM_HOSTS', async () => {
    // Reject HTTP when not in local allowlist
    await expect(
      validateProxyTarget('http://192.168.1.10:11434/v1/chat/completions', {
        env: {},
        dnsLookup: PUBLIC_DNS,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'HTTPS_REQUIRED' });

    // Allow exact host:port match
    const localOk = await validateProxyTarget('http://192.168.1.10:11434/v1/chat/completions', {
      env: { ALLOWED_LOCAL_LLM_HOSTS: '192.168.1.10:11434,host.docker.internal:1234' },
    });
    expect(localOk.isLocalAllowed).toBe(true);
    expect(localOk.resolvedAddresses).toEqual([{ address: '192.168.1.10', family: 4 }]);

    // Reject different port on the same LAN IP
    await expect(
      validateProxyTarget('http://192.168.1.10:11435/v1/chat/completions', {
        env: { ALLOWED_LOCAL_LLM_HOSTS: '192.168.1.10:11434' },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'HTTPS_REQUIRED' });
  });

  it('enforces POST method and blocks invalid paths or credentials in URL', async () => {
    await expect(
      validateProxyTarget('https://api.deepseek.com/v1/chat/completions', {
        method: 'GET',
        env: {},
        dnsLookup: PUBLIC_DNS,
      }),
    ).rejects.toMatchObject({ status: 405, code: 'METHOD_NOT_ALLOWED' });

    await expect(
      validateProxyTarget('https://api.deepseek.com/v1/models', {
        env: {},
        dnsLookup: PUBLIC_DNS,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'PATH_FORBIDDEN' });

    await expect(
      validateProxyTarget('https://user:pass@api.deepseek.com/v1/chat/completions', {
        env: {},
        dnsLookup: PUBLIC_DNS,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_URL' });
  });
});

describe('ssrfGuard - 413 body limit and timeout env parsing', () => {
  it('parses default and overridden maxBodyBytes & timeoutMs safely', () => {
    const defaults = parseProxySecurityConfig({});
    expect(defaults.maxBodyBytes).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(defaults.timeoutMs).toBe(DEFAULT_PROXY_TIMEOUT_MS);

    const custom = parseProxySecurityConfig({
      LLM_PROXY_MAX_BODY_BYTES: '4194304',
      LLM_PROXY_TIMEOUT_MS: '300000',
    });
    expect(custom.maxBodyBytes).toBe(4194304);
    expect(custom.timeoutMs).toBe(300000);

    const invalid = parseProxySecurityConfig({
      LLM_PROXY_MAX_BODY_BYTES: 'abc',
      LLM_PROXY_TIMEOUT_MS: '-5',
    });
    expect(invalid.maxBodyBytes).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(invalid.timeoutMs).toBe(DEFAULT_PROXY_TIMEOUT_MS);
  });

  it('rejects oversized Content-Length and oversized streamed body with 413', async () => {
    await expect(
      readBodyTextWithLimit(streamFromChunks(['hello']), '5000', 1024),
    ).rejects.toBeInstanceOf(ProxyGuardError);

    await expect(
      readBodyTextWithLimit(streamFromChunks(['hello']), '5000', 1024),
    ).rejects.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });

    // Without Content-Length, streaming bytes exceed limit
    await expect(
      readBodyTextWithLimit(streamFromChunks(['a'.repeat(600), 'b'.repeat(600)]), null, 1024),
    ).rejects.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });

    // Within limit succeeds
    const text = await readBodyTextWithLimit(streamFromChunks(['{"ok":', 'true}']), '11', 1024);
    expect(text).toBe('{"ok":true}');
  });
});
