import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// Antarmuka web tidak dipakai lagi. Yang tetap dilayani hanya jalur mesin: webhook Telegram, cron, dan integrasi.
const SERVED = [/^\/api\/telegram\/webhook$/, /^\/api\/cron\//, /^\/api\/integrations\//];

export function middleware(request: NextRequest) {
  const path = request.nextUrl.pathname;
  if (process.env.WEB_ENABLED !== 'true' && !SERVED.some(pattern => pattern.test(path))) {
    return new NextResponse('Web RMCS sudah tidak dipakai.', { status: 410, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-pathname', path);
  return NextResponse.next({
    request: { headers: requestHeaders },
  });
}

// Semua jalur diperiksa, termasuk /api; hanya aset build Next yang dilewati.
export const config = {
  matcher: ['/((?!_next/static|_next/image).*)'],
};
