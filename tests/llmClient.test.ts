import { describe, expect, it, vi } from 'vitest';
import { createDefaultLlmConfig } from '@/lib/llm/configStore';
import {
  buildLlmPayload,
  completeLlmText,
  extractLlmUsage,
  LlmRequestError,
} from '@/lib/llm/llmClient';

function config() {
  return createDefaultLlmConfig();
}

function responseWithBodyReadError(error: unknown): typeof fetch {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => {
      throw error;
    },
  })) as unknown as typeof fetch;
}

describe('llmClient - abort during response body read', () => {
  it('maps DOMException AbortError from response.text() to LlmRequestError(ABORTED)', async () => {
    const fetchImpl = responseWithBodyReadError(
      new DOMException('The operation was aborted.', 'AbortError'),
    );

    await expect(
      completeLlmText(config(), [{ role: 'user', content: 'Ping' }], { fetchImpl }),
    ).rejects.toMatchObject({ name: 'LlmRequestError', code: 'ABORTED' });
  });

  it('maps a plain Error named AbortError from response.text() to ABORTED', async () => {
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const fetchImpl = responseWithBodyReadError(abortError);

    await expect(
      completeLlmText(config(), [{ role: 'user', content: 'Ping' }], { fetchImpl }),
    ).rejects.toMatchObject({ name: 'LlmRequestError', code: 'ABORTED' });
  });

  it('maps a pre-aborted signal during body read to ABORTED', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = responseWithBodyReadError(new Error('stream closed'));

    await expect(
      completeLlmText(config(), [{ role: 'user', content: 'Ping' }], {
        fetchImpl,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'LlmRequestError', code: 'ABORTED' });
  });

  it('maps non-abort body read failures to NETWORK_ERROR', async () => {
    const fetchImpl = responseWithBodyReadError(new Error('socket hang up'));

    await expect(
      completeLlmText(config(), [{ role: 'user', content: 'Ping' }], { fetchImpl }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof LlmRequestError && error.code === 'NETWORK_ERROR',
    );
  });
});

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('llmClient - lowLatencyMode', () => {
  it('does not send reasoning_effort when low latency mode is off', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: false },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBody?.reasoning_effort).toBeUndefined();
  });

  it('sends reasoning_effort=low and auto-strips it on HTTP 400 unsupported-param errors', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, {
          error: { message: 'Unrecognized request argument: reasoning_effort' },
        });
      }
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0].reasoning_effort).toBe('low');
    expect(sentBodies[1].reasoning_effort).toBeUndefined();
  });

  it('does not retry unrelated HTTP 400 errors even when low latency mode is on', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, { error: { message: 'Missing required model field' } }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not treat invalid_request_error as an unsupported reasoning parameter', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        error: {
          type: 'invalid_request_error',
          message: 'invalid_request_error: invalid model name or context length exceeded',
        },
      }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    // 真实 400 必须只请求一次，绝不能因裸词 invalid 触发二次无效请求。
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('sends reasoning.effort on /responses and strips it on unsupported 400', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, { error: { message: 'Unknown parameter: reasoning' } });
      }
      return jsonResponse(200, { output_text: 'OK' });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      {
        ...config(),
        apiUrl: 'https://api.openai.com/v1/responses',
        lowLatencyMode: true,
      },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0].reasoning).toEqual({ effort: 'low' });
    expect(sentBodies[0].reasoning_effort).toBeUndefined();
    expect(sentBodies[1].reasoning).toBeUndefined();
    expect(sentBodies[1].reasoning_effort).toBeUndefined();
  });
});


describe('llmClient - buildLlmPayload low latency fields', () => {
  it('injects reasoning_effort=low and enable_thinking=false for chat completions output', () => {
    const payload = buildLlmPayload(
      'https://api.deepseek.com/v1/chat/completions',
      [{ role: 'user', content: 'Ping' }],
      { model: 'deepseek-chat', lowLatencyMode: true },
    );

    expect(payload.reasoning_effort).toBe('low');
    expect(payload.enable_thinking).toBe(false);
    expect(payload.reasoning).toBeUndefined();
  });

  it('injects reasoning.effort=low for /responses and omits chat-only params', () => {
    const payload = buildLlmPayload(
      'https://api.openai.com/v1/responses',
      [{ role: 'user', content: 'Ping' }],
      { model: 'gpt-5', lowLatencyMode: true },
    );

    expect(payload.reasoning).toEqual({ effort: 'low' });
    expect(payload.reasoning_effort).toBeUndefined();
    expect(payload.enable_thinking).toBeUndefined();
  });

  it('omits all reasoning fields when low latency mode is off', () => {
    const payload = buildLlmPayload(
      'https://api.openai.com/v1/chat/completions',
      [{ role: 'user', content: 'Ping' }],
      { model: 'gpt-4o-mini', lowLatencyMode: false },
    );

    expect(payload.reasoning_effort).toBeUndefined();
    expect(payload.enable_thinking).toBeUndefined();
    expect(payload.reasoning).toBeUndefined();
  });
});

describe('llmClient - graded 400 stripping retry', () => {
  it('strips only enable_thinking when rejected and keeps reasoning_effort on retry', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, {
          error: { message: 'Unsupported parameter: enable_thinking' },
        });
      }
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]).toMatchObject({
      reasoning_effort: 'low',
      enable_thinking: false,
    });
    expect(sentBodies[1].enable_thinking).toBeUndefined();
    expect(sentBodies[1].reasoning_effort).toBe('low');
  });

  it('strips remaining reasoning params in a second round when both are rejected', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, {
          error: { message: 'Unknown parameter: enable_thinking' },
        });
      }
      if (sentBodies.length === 2) {
        return jsonResponse(400, {
          error: { message: 'Unknown parameter: reasoning_effort' },
        });
      }
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[0]).toMatchObject({
      reasoning_effort: 'low',
      enable_thinking: false,
    });
    expect(sentBodies[1].enable_thinking).toBeUndefined();
    expect(sentBodies[1].reasoning_effort).toBe('low');
    expect(sentBodies[2].enable_thinking).toBeUndefined();
    expect(sentBodies[2].reasoning_effort).toBeUndefined();
  });

  it('never retries unrelated 400 errors (temperature parameter or reasoning-preview model name)', async () => {
    for (const message of [
      'Unknown parameter: temperature',
      'Model reasoning-preview not found',
    ]) {
      const fetchImpl = vi.fn(async () =>
        jsonResponse(400, { error: { message } }),
      ) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          { ...config(), lowLatencyMode: true },
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toMatchObject({ status: 400 });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('stops after 2 sends when the 2nd 400 keeps rejecting already-stripped enable_thinking', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse(400, {
        error: { message: 'Unknown parameter: enable_thinking' },
      });
    }) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1].enable_thinking).toBeUndefined();
    expect(sentBodies[1].reasoning_effort).toBe('low');
  });

  it('sends the 3rd request without reasoning fields only when the 2nd 400 rejects reasoning_effort', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, {
          error: { message: 'Unknown parameter: enable_thinking' },
        });
      }
      if (sentBodies.length === 2) {
        return jsonResponse(400, {
          error: { message: 'Unknown parameter: reasoning_effort' },
        });
      }
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[2].enable_thinking).toBeUndefined();
    expect(sentBodies[2].reasoning_effort).toBeUndefined();
  });

  it('uses structured error.param to identify the rejected reasoning field', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, {
          error: { param: 'enable_thinking', message: 'Extra inputs are not permitted' },
        });
      }
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1].enable_thinking).toBeUndefined();
    expect(sentBodies[1].reasoning_effort).toBe('low');
  });

  it('returns the original 400 without retrying when structured param points to metadata.enable_thinking', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        error: { param: 'metadata.enable_thinking', message: 'Extra inputs are not permitted' },
      }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not strip reasoning_effort from a parenthetical mention in an unrelated 400 message', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        error: { message: 'Unknown parameter: temperature (reasoning_effort is supported)' },
      }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('ignores a parenthetical negative mention when the main clause rejects another parameter', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        error: {
          message:
            'Unknown parameter: temperature (reasoning_effort is not supported by legacy models)',
        },
      }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('strips only reasoning_effort from the main clause and ignores a parenthetical remark', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, {
          error: { message: 'Unknown parameter: reasoning_effort (see provider docs)' },
        });
      }
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1].reasoning_effort).toBeUndefined();
    expect(sentBodies[1].enable_thinking).toBe(false);
  });

  it('does not bind Unknown parameter across a newline to a positive reasoning_effort hint', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        error: {
          message: 'Unknown parameter: (temperature)\nreasoning_effort is supported',
        },
      }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('strips reasoning_effort when the Unknown parameter target itself is parenthesized', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, {
          error: { message: 'Unknown parameter: (reasoning_effort)' },
        });
      }
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1].reasoning_effort).toBeUndefined();
    expect(sentBodies[1].enable_thinking).toBe(false);
  });

  it('does not strip reasoning_effort from a bare parenthetical remark attached to another parameter', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        error: { message: 'Unknown parameter: temperature (reasoning_effort)' },
      }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not strip reasoning fields for parenthesized targets whose names share a token prefix or suffix', async () => {
    for (const message of [
      'Unknown parameter: (temperature)',
      'Unknown parameter: (reasoning_effort_backup)',
      'Unknown parameter: (reasoning-effort-extra)',
      'Unknown parameter: (reasoning_effort.backup)',
      'Unknown parameter: (foo_reasoning_effort)',
      'Unknown parameter: (enable_thinking_v2)',
      'Unknown parameter: (foo_enable_thinking)',
    ]) {
      const fetchImpl = vi.fn(async () =>
        jsonResponse(400, { error: { message } }),
      ) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          { ...config(), lowLatencyMode: true },
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toMatchObject({ status: 400 });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('strips reasoning_effort when the parenthesized target is wrapped in quotes', async () => {
    for (const message of [
      'Unknown parameter: ("reasoning_effort")',
      'Unknown parameter: (\'reasoning_effort\')',
      'Unknown parameter: (`reasoning_effort`)',
      'Unknown parameter: (“reasoning_effort”)',
      'Unknown parameter: (‘reasoning_effort’)',
    ]) {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentBodies.push(body);
        if (sentBodies.length === 1) {
          return jsonResponse(400, { error: { message } });
        }
        return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
      }) as unknown as typeof fetch;

      const result = await completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      );

      expect(result.text).toBe('OK');
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[1].reasoning_effort).toBeUndefined();
      expect(sentBodies[1].enable_thinking).toBe(false);
    }
  });

  it('keeps recognizing hyphenated parameter aliases in parenthesized targets', async () => {
    for (const [message, strippedKey, keptKey, keptValue] of [
      ['Unknown parameter: (reasoning-effort)', 'reasoning_effort', 'enable_thinking', false],
      ['Unknown parameter: (enable-thinking)', 'enable_thinking', 'reasoning_effort', 'low'],
    ] as const) {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentBodies.push(body);
        if (sentBodies.length === 1) {
          return jsonResponse(400, { error: { message } });
        }
        return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
      }) as unknown as typeof fetch;

      const result = await completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      );

      expect(result.text).toBe('OK');
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[1][strippedKey]).toBeUndefined();
      expect(sentBodies[1][keptKey]).toBe(keptValue);
    }
  });

  it('strips enable_thinking for Chinese rejection prefixes and quoted full-width targets', async () => {
    for (const message of [
      '未知参数：（“enable_thinking”）',
      'Unknown parameter：（`enable_thinking`）',
      '不支持参数：enable_thinking',
      '未知参数：‘enable_thinking’',
    ]) {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentBodies.push(body);
        if (sentBodies.length === 1) {
          return jsonResponse(400, { error: { message } });
        }
        return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
      }) as unknown as typeof fetch;

      const result = await completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      );

      expect(result.text).toBe('OK');
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[1].enable_thinking).toBeUndefined();
      expect(sentBodies[1].reasoning_effort).toBe('low');
    }
  });

  it('still strips reasoning_effort when rejection and reason are split across lines', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return jsonResponse(400, {
          error: { message: 'Unknown parameter: reasoning_effort\nis not supported' },
        });
      }
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), lowLatencyMode: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1].reasoning_effort).toBeUndefined();
    expect(sentBodies[1].enable_thinking).toBe(false);
  });

  it('does not bind rejection across a newline when the parameter name is on the next line', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, {
        error: { message: 'Unknown parameter:\nreasoning_effort' },
      }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('strips reasoning_effort when a bare or quoted parenthesized target ends with a sentence period', async () => {
    for (const message of [
      'Unknown parameter: reasoning_effort.',
      'Unknown parameter: reasoning_effort. Please remove it',
      'Unknown parameter: ("reasoning_effort").',
    ]) {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentBodies.push(body);
        if (sentBodies.length === 1) {
          return jsonResponse(400, { error: { message } });
        }
        return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
      }) as unknown as typeof fetch;

      const result = await completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      );

      expect(result.text).toBe('OK');
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[0].enable_thinking).toBe(false);
      expect(sentBodies[1].reasoning_effort).toBeUndefined();
      expect(sentBodies[1].enable_thinking).toBe(false);
    }
  });

  it('does not strip reasoning_effort when a period extends the parameter path or name prefix', async () => {
    for (const message of [
      'Unknown parameter: reasoning_effort.backup',
      'Unknown parameter: reasoning_effort. backup',
      'Unknown parameter: reasoning_effort. 0',
      'Unknown parameter: reasoning_effort . backup',
      'Unknown parameter: "reasoning_effort. Backup"',
      'Unknown parameter: ("reasoning_effort").backup',
      'Unknown parameter: .reasoning_effort',
      'Unknown parameter: foo.reasoning_effort',
      'foo . reasoning_effort is not supported',
      'Unknown parameter: enable_thinking . backup',
    ]) {
      const fetchImpl = vi.fn(async () =>
        jsonResponse(400, { error: { message } }),
      ) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          { ...config(), lowLatencyMode: true },
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toMatchObject({ status: 400 });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('strips reasoning on /responses when reasoning or reasoning.effort ends with a sentence period', async () => {
    for (const message of [
      'Unknown parameter: reasoning.effort.',
      'Unknown parameter: reasoning.effort. Please remove it',
      'Unknown parameter: "reasoning.effort". Please remove it',
      'Unknown parameter: reasoning. effort.',
      'Unknown parameter: reasoning. effort. Please remove it',
      'Unknown parameter: ("reasoning. effort")',
      'Unknown parameter: ("reasoning. effort").',
      'Unknown parameter: reasoning. Please remove it',
    ]) {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentBodies.push(body);
        if (sentBodies.length === 1) {
          return jsonResponse(400, { error: { message } });
        }
        return jsonResponse(200, { output_text: 'OK' });
      }) as unknown as typeof fetch;

      const result = await completeLlmText(
        {
          ...config(),
          apiUrl: 'https://api.openai.com/v1/responses',
          lowLatencyMode: true,
        },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      );

      expect(result.text).toBe('OK');
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[0].reasoning).toEqual({ effort: 'low' });
      expect(sentBodies[1].reasoning).toBeUndefined();
    }
  });

  it('does not strip reasoning on /responses for extended or spaced dotted paths', async () => {
    for (const message of [
      'Unknown parameter: reasoning.other',
      'Unknown parameter: reasoning. other',
      'Unknown parameter: reasoning . other',
      'Unknown parameter: reasoning. 0',
      'Unknown parameter: reasoning.effort.backup',
      'Unknown parameter: reasoning.effort. 0',
      'Unknown parameter: reasoning.effort. 12',
      'Unknown parameter: reasoning. effort.backup',
      'Unknown parameter: reasoning. effort_backup',
      'Unknown parameter: reasoning. effort-extra',
      'Unknown parameter: reasoning. effort. backup',
      'Unknown parameter: reasoning. effort. 0',
      'Unknown parameter: reasoning . effort.backup',
      'Unknown parameter: "reasoning. effort. Backup"',
      'Unknown parameter: "reasoning. effort. (Backup)"',
      'Unknown parameter: "reasoning. effort. (Backup is not supported)"',
      String.raw`Unknown parameter: "reasoning. effort. (\"Backup\")"`,
      String.raw`Unknown parameter: "reasoning. effort. \\"`,
      'Unknown parameter: "reasoning. effort.\n Backup"',
      'Unknown parameter: "reasoning. effort.\n Backup',
      "Unknown parameter: 'reasoning. effort. Backup'",
      'Unknown parameter: `reasoning. effort. Backup`',
      'Unknown parameter: “reasoning. effort. Backup”',
      'Unknown parameter: "reasoning. effort. 0"',
      'Unknown parameter: ("reasoning. effort.backup")',
      'Unknown parameter: ("reasoning. effort. Backup")',
      'Unknown parameter: ("reasoning. effort. (Backup)")',
      'Unknown parameter: ("reasoning.effort. 0")',
      'Unknown parameter: ("reasoning. effort").backup',
      'Unknown parameter: ("reasoning. effort"). 0',
      'Unknown parameter: ("reasoning . other")',
      'Unknown parameter: ("reasoning. other")',
    ]) {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonResponse(400, { error: { message } });
      }) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          {
            ...config(),
            apiUrl: 'https://api.openai.com/v1/responses',
            lowLatencyMode: true,
          },
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toMatchObject({ status: 400 });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0].reasoning).toEqual({ effort: 'low' });
    }
  });

  it('preserves apostrophes and full-sentence quoted rejection errors', async () => {
    for (const message of [
      "model's reasoning_effort isn't supported",
      '"Unknown parameter: reasoning_effort"',
      '"Unsupported parameter: reasoning_effort"',
      'API error: "reasoning_effort is not supported"',
      '"reasoning_effort (optional) is not supported"',
      String.raw`"reasoning_effort (default: \"low\") is not supported"`,
      String.raw`"reasoning_effort (path: \\) is not supported"`,
      String.raw`\"prefix \"reasoning_effort (optional) is not supported\"`,
    ]) {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentBodies.push(body);
        if (sentBodies.length === 1) {
          return jsonResponse(400, { error: { message } });
        }
        return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
      }) as unknown as typeof fetch;

      const result = await completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      );

      expect(result.text).toBe('OK');
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[1].reasoning_effort).toBeUndefined();
      expect(sentBodies[1].enable_thinking).toBe(false);
    }

    const responsesBodies: Array<Record<string, unknown>> = [];
    const responsesFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      responsesBodies.push(body);
      if (responsesBodies.length === 1) {
        return jsonResponse(400, {
          error: { message: '“reasoning.effort（可选）is not supported”' },
        });
      }
      return jsonResponse(200, { output_text: 'OK' });
    }) as unknown as typeof fetch;

    const responsesResult = await completeLlmText(
      {
        ...config(),
        apiUrl: 'https://api.openai.com/v1/responses',
        lowLatencyMode: true,
      },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl: responsesFetch },
    );

    expect(responsesResult.text).toBe('OK');
    expect(responsesBodies).toHaveLength(2);
    expect(responsesBodies[0].reasoning).toEqual({ effort: 'low' });
    expect(responsesBodies[1].reasoning).toBeUndefined();
  });
});

describe('llmClient - cancellation guards before send and after response.text()', () => {
  it('does not call fetch when the AbortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { choices: [{ message: { content: 'OK' } }] }),
    ) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        config(),
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'LlmRequestError', code: 'ABORTED' });

    expect(fetchImpl).toHaveBeenCalledTimes(0);
  });

  it('throws ABORTED after response.text() when cancellation occurs, even if fetchImpl ignores signal and returns a rejecting 400', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      headers: new Headers(),
      text: async () => {
        controller.abort();
        return JSON.stringify({
          error: { message: 'Unknown parameter: enable_thinking' },
        });
      },
    })) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        { ...config(), lowLatencyMode: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'LlmRequestError', code: 'ABORTED' });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('llmClient - extractLlmUsage', () => {
  it('extracts OpenAI Chat Completions usage with reasoning and cached details', () => {
    const data = {
      choices: [{ message: { content: 'OK' } }],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        total_tokens: 150,
        completion_tokens_details: { reasoning_tokens: 12 },
        prompt_tokens_details: { cached_tokens: 64 },
      },
    };

    expect(extractLlmUsage(data)).toEqual({
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      reasoningTokens: 12,
      cachedTokens: 64,
    });
  });

  it('extracts Responses API usage fields', () => {
    const data = {
      output_text: 'OK',
      usage: {
        input_tokens: 80,
        output_tokens: 20,
        total_tokens: 100,
        output_tokens_details: { reasoning_tokens: 7 },
        input_tokens_details: { cached_tokens: 40 },
      },
    };

    expect(extractLlmUsage(data)).toEqual({
      promptTokens: 80,
      completionTokens: 20,
      totalTokens: 100,
      reasoningTokens: 7,
      cachedTokens: 40,
    });
  });

  it('extracts DeepSeek prompt_cache_hit_tokens and Anthropic cache_read_input_tokens', () => {
    expect(
      extractLlmUsage({
        usage: {
          prompt_tokens: 100,
          completion_tokens: 10,
          total_tokens: 110,
          prompt_cache_hit_tokens: 55,
        },
      }),
    ).toEqual({
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 110,
      cachedTokens: 55,
    });

    expect(
      extractLlmUsage({
        usage: {
          input_tokens: 90,
          output_tokens: 15,
          cache_read_input_tokens: 45,
        },
      }),
    ).toEqual({
      promptTokens: 90,
      completionTokens: 15,
      cachedTokens: 45,
    });
  });

  it('ignores non-finite or negative abnormal usage values', () => {
    expect(
      extractLlmUsage({
        usage: {
          prompt_tokens: Number.NaN,
          completion_tokens: -5,
          total_tokens: Number.POSITIVE_INFINITY,
          prompt_tokens_details: { cached_tokens: -1 },
          completion_tokens_details: { reasoning_tokens: '12' },
        },
      }),
    ).toBeUndefined();

    expect(
      extractLlmUsage({
        usage: {
          prompt_tokens: 10,
          completion_tokens: -1,
          total_tokens: Number.NaN,
          prompt_tokens_details: { cached_tokens: -2 },
        },
      }),
    ).toEqual({ promptTokens: 10 });

    expect(extractLlmUsage({ choices: [] })).toBeUndefined();
    expect(extractLlmUsage(null)).toBeUndefined();
  });

  it('ignores fractional usage values without masking later fallback fields', () => {
    expect(
      extractLlmUsage({
        usage: {
          prompt_tokens: 1.5,
          input_tokens: 2,
          prompt_tokens_details: { cached_tokens: 0 },
          prompt_cache_hit_tokens: 9,
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      }),
    ).toEqual({
      promptTokens: 2,
      cachedTokens: 0,
      reasoningTokens: 0,
    });
  });

  it('returns undefined for empty usage objects or only invalid token values', () => {
    expect(extractLlmUsage({ usage: {} })).toBeUndefined();
    expect(extractLlmUsage({})).toBeUndefined();
    expect(
      extractLlmUsage({
        usage: {
          prompt_tokens: -1,
          completion_tokens: Number.NaN,
          total_tokens: 0.5,
          prompt_tokens_details: { cached_tokens: 0.5 },
        },
      }),
    ).toBeUndefined();
  });

  it('attaches extracted usage to completeLlmText result when present', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        choices: [{ message: { content: 'OK' } }],
        usage: {
          prompt_tokens: 5,
          completion_tokens: 2,
          total_tokens: 7,
          completion_tokens_details: { reasoning_tokens: 1 },
        },
      }),
    ) as unknown as typeof fetch;

    const result = await completeLlmText(
      config(),
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.usage).toEqual({
      promptTokens: 5,
      completionTokens: 2,
      totalTokens: 7,
      reasoningTokens: 1,
    });
  });
});
