import { describe, expect, it, vi } from 'vitest';
import { createDefaultLlmConfig } from '@/lib/llm/configStore';
import { completeLlmText, LlmRequestError } from '@/lib/llm/llmClient';

function config() {
  return { ...createDefaultLlmConfig(), connectionMode: 'direct' as const };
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
