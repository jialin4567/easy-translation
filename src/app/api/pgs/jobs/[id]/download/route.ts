import { promises as fs } from 'node:fs';
import { Readable } from 'node:stream';
import { NextRequest, NextResponse } from 'next/server';
import { pgsErrorResponse } from '@/lib/pgs/http';
import { getPgsJobManager } from '@/lib/pgs/jobManager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** RFC 5987：ASCII 回退名 + UTF-8 百分号编码，兼容中文文件名。 */
function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export async function GET(_request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const result = await getPgsJobManager().getDownload(id);
  if (result.kind === 'notFound') {
    return pgsErrorResponse(404, '任务不存在或已过期', 'JOB_NOT_FOUND');
  }
  if (result.kind === 'expired') {
    return pgsErrorResponse(
      410,
      '产物文件已超过保留时间被自动清理，请重新渲染',
      'ARTIFACT_EXPIRED',
    );
  }
  if (result.kind === 'notReady') {
    return pgsErrorResponse(409, '任务尚未完成', 'JOB_NOT_READY');
  }

  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(result.filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) {
      await handle.close().catch(() => undefined);
      handle = null;
      return pgsErrorResponse(
        410,
        '产物文件已超过保留时间被自动清理，请重新渲染',
        'ARTIFACT_EXPIRED',
      );
    }

    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(stat.size),
      'Content-Disposition': contentDisposition(result.fileName),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });

    // createReadStream(autoClose) 在 end/error 时自动关闭 fd，所有权随流转移。
    const nodeStream = handle.createReadStream({ start: 0, end: stat.size - 1, autoClose: true });
    const body = Readable.toWeb(nodeStream) as unknown as ReadableStream;
    handle = null;
    return new NextResponse(body, { status: 200, headers });
  } catch {
    return pgsErrorResponse(
      410,
      '产物文件已超过保留时间被自动清理，请重新渲染',
      'ARTIFACT_EXPIRED',
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
