import { NextResponse } from 'next/server';
import { listServerFonts } from '@/lib/serverFonts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const catalog = await listServerFonts();
  return NextResponse.json(catalog, {
    headers: {
      'Cache-Control': 'no-store',
    },
  });
}
