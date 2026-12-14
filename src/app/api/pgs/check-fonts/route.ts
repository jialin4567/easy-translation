import { NextRequest } from 'next/server';
import { getPgsLimits } from '@/lib/pgs/config';
import { checkAssFonts } from '@/lib/pgs/fonts';
import { pgsErrorResponse, pgsJsonResponse, readJsonBody } from '@/lib/pgs/http';
import { extractAssFonts, validateAssContent } from '@/lib/pgs/normalize';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const BODY_OVERHEAD_BYTES = 64 * 1024;

/**
 * 字体预检：只解析 ASS 文本，不做任何渲染。
 * 返回的 `matched` / `missing` 与 CLI 引擎实际可用字体池同源（内置 + 自定义 + PGS_FONT_DIR）。
 */
export async function POST(request: NextRequest) {
  const limits = getPgsLimits();
  const body = await readJsonBody(request, limits.maxAssBytes * 2 + BODY_OVERHEAD_BYTES);
  if (!body.ok) return pgsErrorResponse(body.status, body.message, body.code);

  const payload = body.value as { assContent?: unknown } | null;
  if (!payload || typeof payload !== 'object') {
    return pgsErrorResponse(400, '请求体结构不合法', 'INVALID_BODY');
  }

  const validation = validateAssContent(payload.assContent, limits.maxAssBytes);
  if (!validation.ok) {
    const status = validation.code === 'ASS_TOO_LARGE' ? 413 : 400;
    return pgsErrorResponse(status, validation.message, validation.code);
  }

  const usages = extractAssFonts(validation.text);
  const result = await checkAssFonts(usages);
  return pgsJsonResponse(result);
}
