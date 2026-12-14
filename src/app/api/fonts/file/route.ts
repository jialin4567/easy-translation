import { promises as fs } from 'node:fs';
import { Readable } from 'node:stream';
import { NextRequest, NextResponse } from 'next/server';
import { FontFileError, MAX_FONT_BYTES, resolveSafeFontFile } from '@/lib/serverFonts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function errorResponse(status: number, code: string, message: string) {
  return NextResponse.json(
    { error: { code, message } },
    {
      status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch
    .split(',')
    .map((part) => part.trim())
    .some((part) => part === etag || part === '*');
}

export async function GET(request: NextRequest) {
  const source = request.nextUrl.searchParams.get('source');
  const file = request.nextUrl.searchParams.get('file');

  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    const resolved = await resolveSafeFontFile(source, file);

    // 先拿到真实路径再打开，随后用同一 fd 的 stat 复核，避免校验与读取之间的 TOCTOU。
    handle = await fs.open(resolved.path, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new FontFileError(404, 'FONT_NOT_FOUND', '字体文件不存在');
    }
    if (stat.size <= 0) {
      throw new FontFileError(400, 'FONT_EMPTY', '字体文件为空');
    }
    if (stat.size > MAX_FONT_BYTES) {
      throw new FontFileError(413, 'FONT_TOO_LARGE', '字体文件大小超出限制');
    }

    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const headers = new Headers({
      'Content-Type': resolved.contentType,
      'X-Content-Type-Options': 'nosniff',
      ETag: etag,
      'Cache-Control':
        resolved.source === 'builtin'
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
    });

    if (etagMatches(request.headers.get('if-none-match'), etag)) {
      await handle.close().catch(() => undefined);
      handle = null;
      return new NextResponse(null, { status: 304, headers });
    }

    const end = Math.min(stat.size, MAX_FONT_BYTES) - 1;
    headers.set('Content-Length', String(end + 1));
    // createReadStream(autoClose) 在 end/error 时自动关闭 fd，所有权随流转移。
    const nodeStream = handle.createReadStream({ start: 0, end, autoClose: true });
    const body = Readable.toWeb(nodeStream) as unknown as ReadableStream;
    handle = null;
    return new NextResponse(body, { status: 200, headers });
  } catch (error) {
    if (error instanceof FontFileError) {
      return errorResponse(error.status, error.code, error.message);
    }
    return errorResponse(500, 'FONT_READ_FAILED', '读取字体文件失败');
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
