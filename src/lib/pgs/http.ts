import { NextResponse } from 'next/server';

/** PGS 路由共用的请求/响应工具。 */

export interface BodyReadError {
  ok: false;
  status: number;
  code: string;
  message: string;
}

export type BodyReadResult = { ok: true; value: unknown } | BodyReadError;

const EMPTY_BODY: BodyReadError = {
  ok: false,
  status: 400,
  code: 'EMPTY_BODY',
  message: '请求体为空',
};

/**
 * 读取 JSON 请求体并做体积限制。
 *
 * 先用 `content-length` 快速拒绝，再**逐块流式累加**实际字节数：
 * chunked 编码或伪造 `content-length` 的请求会在超限的第一块立刻停止读取并 413，
 * 不会把整个大包读进内存。
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<BodyReadResult> {
  const declared = request.headers.get('content-length');
  if (declared) {
    const length = Number.parseInt(declared, 10);
    if (Number.isFinite(length) && length > maxBytes) {
      return { ok: false, status: 413, code: 'BODY_TOO_LARGE', message: '请求体超出大小限制' };
    }
  }

  if (!request.body) return EMPTY_BODY;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, code: 'BODY_TOO_LARGE', message: '请求体超出大小限制' };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return { ok: false, status: 400, code: 'BODY_READ_FAILED', message: '读取请求体失败' };
  }

  if (total === 0) return EMPTY_BODY;

  let text: string;
  try {
    text = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
  } catch {
    return { ok: false, status: 400, code: 'BODY_READ_FAILED', message: '读取请求体失败' };
  }

  if (!text.trim()) return EMPTY_BODY;

  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, status: 400, code: 'INVALID_JSON', message: '请求体不是合法 JSON' };
  }
}

export function pgsErrorResponse(
  status: number,
  message: string,
  code?: string,
): NextResponse {
  return NextResponse.json(
    code ? { error: message, code } : { error: message },
    {
      status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

export function pgsJsonResponse(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
