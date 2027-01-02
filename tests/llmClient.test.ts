import { describe, expect, it, vi } from 'vitest';
import { createDefaultLlmConfig } from '@/lib/llm/configStore';
import {
  buildLlmPayload,
  completeLlmText,
  extractLlmUsage,
  LlmRequestError,
  SseTerminalStreamDetector,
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

function sseResponse(body: string, contentType = 'text/event-stream'): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': contentType }),
    text: async () => body,
  } as unknown as Response;
}

function sseFrame(data: string, event?: string): string {
  const lines: string[] = [];
  if (event !== undefined) lines.push(`event: ${event}`);
  lines.push(`data: ${data}`);
  return `${lines.join('\n')}\n\n`;
}

describe('llmClient - streamKeepAlive request payload and headers', () => {
  it('sets chat/completions stream flag only when streamKeepAlive is enabled without stream_options', () => {
    const messages = [{ role: 'user' as const, content: 'Ping' }];
    const off = buildLlmPayload(
      'https://api.deepseek.com/v1/chat/completions',
      messages,
      { model: 'deepseek-chat' },
    );
    const on = buildLlmPayload(
      'https://api.deepseek.com/v1/chat/completions',
      messages,
      { model: 'deepseek-chat', streamKeepAlive: true },
    );

    expect(off.stream).toBe(false);
    expect(off.stream_options).toBeUndefined();
    expect(on.stream).toBe(true);
    expect(on.stream_options).toBeUndefined();
  });

  it('omits /responses stream unless streamKeepAlive is enabled', () => {
    const messages = [{ role: 'user' as const, content: 'Ping' }];
    const off = buildLlmPayload(
      'https://api.openai.com/v1/responses',
      messages,
      { model: 'gpt-5' },
    );
    const on = buildLlmPayload(
      'https://api.openai.com/v1/responses',
      messages,
      { model: 'gpt-5', streamKeepAlive: true },
    );

    expect(off).not.toHaveProperty('stream');
    expect(on.stream).toBe(true);
  });

  it('sends Accept: text/event-stream, application/json only for streamed payloads', async () => {
    const sentHeaders: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentHeaders.push({ ...(init?.headers as Record<string, string>) });
      return jsonResponse(200, { choices: [{ message: { content: 'OK' } }] });
    }) as unknown as typeof fetch;

    await completeLlmText(
      { ...config(), streamKeepAlive: false },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );
    await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(sentHeaders[0].Accept).toBe('application/json');
    expect(sentHeaders[1].Accept).toBe('text/event-stream, application/json');
  });
});

describe('llmClient - SSE response parsing', () => {
  it('parses chat completions SSE deltas, text parts, usage and [DONE]', async () => {
    const body =
      sseFrame('{"choices":[{"delta":{"content":"你"}}]}') +
      sseFrame('{"choices":[{"delta":{"content":[{"type":"text","text":"好"}]}}]}') +
      sseFrame(
        '{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}',
      ) +
      sseFrame('[DONE]');
    const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

    const result = await completeLlmText(
      config(),
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('你好');
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
    });
  });

  it('parses Responses SSE deltas and stops before trailing junk after response.completed', async () => {
    const body =
      sseFrame(
        '{"type":"response.output_text.delta","delta":"Hello"}',
        'response.output_text.delta',
      ) +
      sseFrame(
        '{"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7}}}',
        'response.completed',
      ) +
      sseFrame(
        '{"type":"response.failed","error":{"status":500,"message":"should be ignored"}}',
        'response.failed',
      ) +
      sseFrame('{"usage":{"prompt_tokens":999,"completion_tokens":999,"total_tokens":1998}}');
    const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

    const result = await completeLlmText(
      config(),
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('Hello');
    expect(result.usage).toEqual({
      promptTokens: 3,
      completionTokens: 4,
      totalTokens: 7,
    });
  });

  it('parses Responses completed fallback text when no deltas were emitted', async () => {
    const body = sseFrame(
      '{"type":"response.completed","response":{"output_text":"Fallback","usage":{"input_tokens":2,"output_tokens":3,"total_tokens":5}}}',
      'response.completed',
    );
    const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

    const result = await completeLlmText(
      config(),
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('Fallback');
    expect(result.usage).toEqual({
      promptTokens: 2,
      completionTokens: 3,
      totalTokens: 5,
    });
  });

  it('handles BOM, mixed CRLF/CR, comments, id/retry, event reset and multi-line data', async () => {
    const body =
      '\uFEFF: keep-alive\r\n' +
      'id: 42\r\n' +
      'retry: 1500\r\n' +
      'event: message\r\n' +
      'event:\r\n' +
      'data: {"choices":[{"delta":\n' +
      'data: {"content":"A"}}]}\r\n' +
      '\r\n' +
      'data: {"choices":[{"delta":{"content":"B"},"finish_reason":"stop"}]}\r' +
      '\r' +
      'data: [DONE]\r\n\r\n';
    const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('AB');
  });

  it('supports SSE sniffing with streamKeepAlive even without event-stream content type', async () => {
    const body = sseFrame('{"choices":[{"delta":{"content":"Sniffed"},"finish_reason":"stop"}]}');
    const fetchImpl = vi.fn(async () =>
      sseResponse(body, 'application/json'),
    ) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('Sniffed');
  });

  it('falls back cleanly to JSON when body starts with { even on text/event-stream content type', async () => {
    const jsonBody = JSON.stringify({ choices: [{ message: { content: 'Plain JSON' } }] });
    const fetchImpl = vi.fn(async () =>
      sseResponse(`\uFEFF  ${jsonBody}`, 'text/event-stream'),
    ) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('Plain JSON');
  });

  it('rejects unframed trailing [DONE] and [DONE]\\n as truncated streams', async () => {
    for (const body of [
      'data: {"choices":[{"delta":{"content":"A"}}]}\n\ndata: [DONE]',
      'data: {"choices":[{"delta":{"content":"A"}}]}\n\ndata: [DONE]\n',
    ]) {
      const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          config(),
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toMatchObject({
        name: 'LlmRequestError',
        status: 502,
        code: 'INVALID_RESPONSE',
        message: expect.stringContaining('结束标记前中断'),
      });
    }
  });

  it('rejects explicit failure events even when carrying [DONE] or empty data', async () => {
    for (const body of [
      'event: response.failed\ndata: [DONE]\n\n',
      'event: response.failed\n\n',
      'event: error\ndata: [DONE]\n\n',
    ]) {
      const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          config(),
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toMatchObject({
        name: 'LlmRequestError',
        code: 'INVALID_RESPONSE',
      });
    }
  });

  it('preserves structured 429/401/403/504 SSE error statuses without leaking raw JSON bodies', async () => {
    const cases = [
      {
        body: sseFrame(
          '{"error":{"status":429,"code":"rate_limit_exceeded","message":"Too many requests"},"debug":"sk-secret-raw"}',
        ),
        status: 429,
        code: 'RATE_LIMIT',
      },
      {
        body: sseFrame(
          '{"error":{"code":"rate_limit_exceeded","message":"Slow down"},"debug":"sk-secret-raw"}',
        ),
        status: 429,
        code: 'RATE_LIMIT',
      },
      {
        body: sseFrame(
          '{"error":{"code":"invalid_api_key","message":"Bad key"},"debug":"sk-secret-raw"}',
        ),
        status: 401,
        code: 'AUTH_ERROR',
      },
      {
        body: sseFrame(
          '{"type":"authentication_error","message":"Auth failed","debug":"sk-secret-raw"}',
          'error',
        ),
        status: 401,
        code: 'AUTH_ERROR',
      },
      {
        body: sseFrame(
          '{"response":{"error":{"status":403,"code":"forbidden","message":"Forbidden"},"debug":"sk-secret-raw"}}',
          'response.failed',
        ),
        status: 403,
        code: 'FORBIDDEN',
      },
      {
        body: sseFrame('{"error":{"status":504,"message":"Gateway timeout"},"debug":"sk-secret-raw"}'),
        status: 504,
        code: 'GATEWAY_TIMEOUT',
      },
    ];

    for (const testCase of cases) {
      const fetchImpl = vi.fn(async () =>
        sseResponse(testCase.body),
      ) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          config(),
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof LlmRequestError)) return false;
        if (error.status !== testCase.status || error.code !== testCase.code) return false;
        if (error.message.includes('sk-secret-raw')) return false;
        if (error.message.includes('"debug"') || error.message.includes('{"error"')) {
          return false;
        }
        return true;
      });
    }
  });

  it('hides raw payload from unparseable explicit error events', async () => {
    const body = sseFrame('upstream failed: {"debug":"private-marker"}', 'error');
    const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        config(),
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toSatisfy((error: unknown) => {
      if (!(error instanceof LlmRequestError)) return false;
      if (error.message.includes('private-marker')) return false;
      if (error.message.includes('{"debug"')) return false;
      return error.status === 502 && error.code === 'INVALID_RESPONSE';
    });
  });

  it('keeps rate limit classification while hiding serialized JSON in error.message', async () => {
    const body = sseFrame(
      JSON.stringify({
        error: {
          code: 'rate_limit_exceeded',
          message: JSON.stringify({ debug: 'private-marker', detail: 'upstream raw' }),
        },
      }),
    );
    const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        config(),
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toSatisfy((error: unknown) => {
      if (!(error instanceof LlmRequestError)) return false;
      if (error.status !== 429 || error.code !== 'RATE_LIMIT') return false;
      if (error.message.includes('private-marker')) return false;
      return !error.message.includes('{');
    });
  });

  it('hides embedded JSON scalar arrays after a plain-text prefix in error.message and detail while preserving classification', async () => {
    const cases = [
      {
        payload: {
          error: {
            code: 'rate_limit_exceeded',
            message: 'upstream failed: [123,"private-marker"]',
          },
        },
        status: 429,
        code: 'RATE_LIMIT',
      },
      {
        payload: {
          error: {
            code: 'rate_limit_exceeded',
            detail: 'upstream failed: [true, false, 456, "private-marker"]',
          },
        },
        status: 429,
        code: 'RATE_LIMIT',
      },
      {
        payload: {
          error: {
            code: 'invalid_api_key',
            message: 'upstream failed: {"debug":"private-marker"}',
          },
        },
        status: 401,
        code: 'AUTH_ERROR',
      },
      {
        payload: {
          error: {
            status: 504,
            message: 'upstream failed: "[123,\\"private-marker\\"]"',
          },
        },
        status: 504,
        code: 'GATEWAY_TIMEOUT',
      },
    ];

    for (const testCase of cases) {
      const fetchImpl = vi.fn(async () =>
        sseResponse(sseFrame(JSON.stringify(testCase.payload))),
      ) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          config(),
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof LlmRequestError)) return false;
        if (error.status !== testCase.status || error.code !== testCase.code) {
          return false;
        }
        if (error.message.includes('private-marker')) return false;
        return !error.message.includes('[') && !error.message.includes('{');
      });
    }
  });

  it('fails closed when JSON scan step budget is exceeded in error.message or error.detail', async () => {
    const oversizedEmbeddedArray = `upstream failed: [123,"private-marker${'x'.repeat(50_001)}"]`;
    const payloads = [
      { error: { code: 'rate_limit_exceeded', message: oversizedEmbeddedArray } },
      { error: { code: 'rate_limit_exceeded', detail: oversizedEmbeddedArray } },
    ];

    for (const payload of payloads) {
      const fetchImpl = vi.fn(async () =>
        sseResponse(sseFrame(JSON.stringify(payload))),
      ) as unknown as typeof fetch;

      await expect(
        completeLlmText(
          config(),
          [{ role: 'user', content: 'Ping' }],
          { fetchImpl },
        ),
      ).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof LlmRequestError)) return false;
        if (error.status !== 429 || error.code !== 'RATE_LIMIT') return false;
        if (error.message.includes('private-marker')) return false;
        return !error.message.includes('[') && !error.message.includes('123');
      });
    }
  });

  it('preserves normal short error messages containing non-JSON brackets or quotes', async () => {
    const body = sseFrame(
      JSON.stringify({
        error: {
          code: 'rate_limit_exceeded',
          message: 'Rate limit exceeded [ERR_TOO_MANY]: retry "soon"',
        },
      }),
    );
    const fetchImpl = vi.fn(async () => sseResponse(body)) as unknown as typeof fetch;

    await expect(
      completeLlmText(
        config(),
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({
      name: 'LlmRequestError',
      status: 429,
      code: 'RATE_LIMIT',
      message: 'Rate limit exceeded [ERR_TOO_MANY]: retry "soon"',
    });
  });
});

describe('llmClient - browser ReadableStream handling', () => {
  it('stops early on a framed terminal event across split CRLF chunks and ignores trailing data', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"choices":[{"delta":{"content":"A"}}]}\r',
      '\n\r\ndata: [DONE]\r\n\r',
      '\ndata: {"choices":[{"delta":{"content":"LATE"}}]}\r\n\r\n',
    ];
    let canceled = false;
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(encoder.encode(chunks[index++]));
        }
        // 保持长连接打开，验证消费完跨块 \r\n 终态空行后由客户端主动 cancel。
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('A');
    expect(result.text).not.toContain('LATE');
    expect(canceled).toBe(true);
  });

  it('does not stop early on finish_reason and still reads later usage and [DONE]', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"choices":[{"delta":{"content":"A"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ];
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(encoder.encode(chunks[index++]));
        } else {
          controller.close();
        }
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('A');
    expect(result.usage).toEqual({
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    });
  });

  it('cancels the stream reader and rejects ABORTED when AbortSignal fires mid-stream', async () => {
    const encoder = new TextEncoder();
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"A"}}]}\n\n'),
        );
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;
    const abortController = new AbortController();

    const pending = completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl, signal: abortController.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    abortController.abort();

    await expect(pending).rejects.toMatchObject({
      name: 'LlmRequestError',
      code: 'ABORTED',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(canceled).toBe(true);
  });

  it('rejects with 413 PAYLOAD_TOO_LARGE and cancels reader after 20 MiB + 1 heartbeat bytes', async () => {
    const encoder = new TextEncoder();
    const maxBytes = 20 * 1024 * 1024;
    const heartbeat = encoder.encode(`:${'x'.repeat(65536 - 2)}\n`);
    const fullChunks = Math.floor(maxBytes / heartbeat.byteLength);
    let sent = 0;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent < fullChunks) {
          controller.enqueue(heartbeat);
          sent += 1;
        } else if (sent === fullChunks) {
          controller.enqueue(encoder.encode('\n'));
          sent += 1;
        }
        // 达到 20 MiB + 1 后保持连接打开，不 close。
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;

    expect(response.headers.get('content-length')).toBeNull();
    await expect(
      completeLlmText(
        { ...config(), streamKeepAlive: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({
      name: 'LlmRequestError',
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(canceled).toBe(true);
  });

  it('accepts a completed terminal frame when only same-chunk trailing garbage exceeds 20 MiB', async () => {
    const encoder = new TextEncoder();
    const valid =
      'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n' +
      'data: [DONE]\n\n';
    const validBytes = encoder.encode(valid).byteLength;
    const maxBytes = 20 * 1024 * 1024;
    const oversizeChunk = encoder.encode(
      valid + 'x'.repeat(maxBytes + 1 - validBytes),
    );
    expect(oversizeChunk.byteLength).toBeGreaterThan(maxBytes);
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizeChunk);
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;

    const result = await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl },
    );

    expect(result.text).toBe('OK');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(canceled).toBe(true);
  });

  it('counts leading UTF-8 BOM bytes toward the 20 MiB limit on a terminal chunk with trailing garbage', async () => {
    const encoder = new TextEncoder();
    const maxBytes = 20 * 1024 * 1024;
    const bom = Uint8Array.from([0xef, 0xbb, 0xbf]);
    const prefix = 'data: {"choices":[{"delta":{"content":"';
    const suffix = '"}}]}\n\ndata: [DONE]\n\n';
    const fillLength =
      maxBytes +
      1 -
      bom.byteLength -
      encoder.encode(prefix).byteLength -
      encoder.encode(suffix).byteLength;
    expect(fillLength).toBeGreaterThan(0);

    const terminalFrameBytes = encoder.encode(
      `${prefix}${'a'.repeat(fillLength)}${suffix}x`,
    );
    const chunk = new Uint8Array(bom.byteLength + terminalFrameBytes.byteLength);
    chunk.set(bom, 0);
    chunk.set(terminalFrameBytes, bom.byteLength);
    // 含 BOM 到终态空行恰好 20 MiB + 1，额外末尾 'x' 为 1 字节。
    expect(chunk.byteLength).toBe(maxBytes + 2);

    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;

    expect(response.headers.get('content-length')).toBeNull();
    await expect(
      completeLlmText(
        { ...config(), streamKeepAlive: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({
      name: 'LlmRequestError',
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(canceled).toBe(true);
  });

  it('rejects 413 PAYLOAD_TOO_LARGE when terminal CRLF empty line splits with \\r at byte 20 MiB and \\n in next chunk', async () => {
    const encoder = new TextEncoder();
    const maxBytes = 20 * 1024 * 1024;
    const validEvent = 'data: {"choices":[{"delta":{"content":"OK"}}]}\r\n\r\n';
    const doneUntilCr = 'data: [DONE]\r\n\r';
    const paddingSize =
      maxBytes -
      encoder.encode(validEvent).byteLength -
      encoder.encode(doneUntilCr).byteLength;
    expect(paddingSize).toBeGreaterThan(2);
    const heartbeat = `:${'x'.repeat(paddingSize - 3)}\r\n`;
    const firstChunk = encoder.encode(validEvent + heartbeat + doneUntilCr);
    expect(firstChunk.byteLength).toBe(maxBytes);

    const secondChunk = encoder.encode('\ndata: {"choices":[{"delta":{"content":"LATE"}}]}\r\n\r\n');
    let index = 0;
    let canceled = false;
    const chunks = [firstChunk, secondChunk];
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(chunks[index++]);
        }
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;

    expect(response.headers.get('content-length')).toBeNull();
    await expect(
      completeLlmText(
        { ...config(), streamKeepAlive: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({
      name: 'LlmRequestError',
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(canceled).toBe(true);
  });

  it('handles split BOM plain-JSON fallback and CR-only split terminal frame cleanly via ReadableStream', async () => {
    const encoder = new TextEncoder();
    const jsonChunks = [
      Uint8Array.from([0xef, 0xbb]),
      Uint8Array.from([0xbf, 0x20, 0x20]),
      encoder.encode(JSON.stringify({ choices: [{ message: { content: 'Plain JSON' } }] })),
    ];
    let jsonIndex = 0;
    const jsonStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (jsonIndex < jsonChunks.length) {
          controller.enqueue(jsonChunks[jsonIndex++]);
        } else {
          controller.close();
        }
      },
    });
    const jsonFetch = vi.fn(async () =>
      new Response(jsonStream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    const jsonResult = await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl: jsonFetch },
    );
    expect(jsonResult.text).toBe('Plain JSON');

    const sseChunks = [
      encoder.encode('data: {"choices":[{"delta":{"content":"CR"}}]}\r\rdata: [DONE]\r\r'),
      encoder.encode('data: {not-json}\r\r'),
    ];
    let sseIndex = 0;
    let sseCanceled = false;
    const sseStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sseIndex < sseChunks.length) {
          controller.enqueue(sseChunks[sseIndex++]);
        }
      },
      cancel() {
        sseCanceled = true;
      },
    });
    const sseFetch = vi.fn(async () =>
      new Response(sseStream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    ) as unknown as typeof fetch;

    const sseResult = await completeLlmText(
      { ...config(), streamKeepAlive: true },
      [{ role: 'user', content: 'Ping' }],
      { fetchImpl: sseFetch },
    );
    expect(sseResult.text).toBe('CR');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sseCanceled).toBe(true);
  });

  it('rejects a 64 MiB single no-newline chunk with 413 without copying or buffering excess bytes', async () => {
    const detector = new SseTerminalStreamDetector();
    const hugeNoNewline = new Uint8Array(64 * 1024 * 1024).fill(0x61);
    const smallBudget = 128;
    expect(detector.feed(hugeNoNewline, smallBudget)).toEqual({
      status: 'exceeded',
    });
    expect(detector.scannedBytes).toBe(smallBudget);
    expect(detector.bufferedLineBytes).toBeLessThanOrEqual(3);

    const bomPrefixedNoNewline = new Uint8Array(64 * 1024 * 1024).fill(0x61);
    bomPrefixedNoNewline.set([0xef, 0xbb, 0xbf], 0);
    const bomDetector = new SseTerminalStreamDetector();
    expect(bomDetector.feed(bomPrefixedNoNewline, smallBudget)).toEqual({
      status: 'exceeded',
    });
    expect(bomDetector.scannedBytes).toBe(smallBudget);
    expect(bomDetector.bufferedLineBytes).toBe(0);

    // 验证终态 CR 恰好落于预算末字节时仅做 1 字节边界探测以区分 CRLF 与独立 CR。
    const encoder = new TextEncoder();
    const crlfAtLimit = encoder.encode('data: [DONE]\r\n\r\ntrailing');
    const crOffset = 'data: [DONE]\r\n\r'.length;
    const crlfDetector = new SseTerminalStreamDetector();
    expect(crlfDetector.feed(crlfAtLimit, crOffset)).toEqual({
      status: 'exceeded',
    });
    expect(crlfDetector.scannedBytes).toBe(crOffset + 1);

    const standaloneCrAtLimit = encoder.encode('data: [DONE]\r\rxtrailing');
    const standaloneCrOffset = 'data: [DONE]\r\r'.length;
    const standaloneCrDetector = new SseTerminalStreamDetector();
    expect(standaloneCrDetector.feed(standaloneCrAtLimit, standaloneCrOffset)).toEqual({
      status: 'terminal',
      end: standaloneCrOffset,
    });
    expect(standaloneCrDetector.scannedBytes).toBe(standaloneCrOffset + 1);

    let sent = false;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(hugeNoNewline);
        }
        // 保持长连接打开，验证客户端主动 cancel。
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;

    expect(response.headers.get('content-length')).toBeNull();
    await expect(
      completeLlmText(
        { ...config(), streamKeepAlive: true },
        [{ role: 'user', content: 'Ping' }],
        { fetchImpl },
      ),
    ).rejects.toMatchObject({
      name: 'LlmRequestError',
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(canceled).toBe(true);
  });
});
