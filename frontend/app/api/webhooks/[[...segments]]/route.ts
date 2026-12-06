import type { NextRequest } from 'next/server';

type Context = { params: Promise<{ segments?: string[] }> };

async function forward(request: NextRequest, context: Context, method: 'GET' | 'POST') {
  const { segments = [] } = await context.params;
  const [id, action] = segments;
  const validId = id?.trim() && id !== '.' && id !== '..';
  const listing = method === 'GET' && segments.length === 0;
  const detail = method === 'GET' && segments.length === 1 && validId;
  const retry = method === 'POST' && segments.length === 2 && validId && action === 'retry';
  if (!listing && !detail && !retry) {
    return Response.json({ message: 'Endpoint not found.' }, { status: 404 });
  }

  const headers = new Headers({ 'Cache-Control': 'no-store' });
  try {
    const origin = new URL(process.env.BACKEND_URL ?? 'http://127.0.0.1:3000');
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password) {
      throw new Error('Invalid BACKEND_URL');
    }
    const target = new URL('/webhooks', origin);
    if (!listing) target.pathname += '/' + encodeURIComponent(id);
    if (retry) target.pathname += '/retry';
    if (listing) target.search = request.nextUrl.search;

    const upstream = await fetch(target, {
      method,
      ...(retry && {
        body: await request.text(),
        headers: { 'Content-Type': request.headers.get('content-type') ?? 'application/json' },
      }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(7500)]),
    });
    const contentType = upstream.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return Response.json({ message: 'The webhook API is unavailable.' }, { status: 503, headers });
  }
}

export function GET(request: NextRequest, context: Context) {
  return forward(request, context, 'GET');
}

export function POST(request: NextRequest, context: Context) {
  return forward(request, context, 'POST');
}
