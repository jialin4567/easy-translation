import { NextRequest, NextResponse } from 'next/server';
import { pgsErrorResponse, pgsJsonResponse } from '@/lib/pgs/http';
import { getPgsJobManager } from '@/lib/pgs/jobManager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(_request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const job = getPgsJobManager().getJob(id);
  if (!job) {
    // 仅记录脱敏后的 id：URL 参数不能原样进日志，避免换行伪造日志行。
    console.warn(`[pgs] job not_found id=${id.replace(/[^\w.-]/g, '_').slice(0, 64)} route=GET`);
    return pgsErrorResponse(404, '任务不存在或已过期', 'JOB_NOT_FOUND');
  }
  return pgsJsonResponse(job);
}

export async function DELETE(_request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const result = await getPgsJobManager().cancelJob(id);
  if (result.kind === 'notFound') {
    return pgsErrorResponse(404, '任务不存在或已过期', 'JOB_NOT_FOUND');
  }
  if (result.kind === 'terminal') {
    return NextResponse.json(
      { error: '任务已结束，无法取消', job: result.job },
      { status: 409, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  return pgsJsonResponse(result.job);
}
