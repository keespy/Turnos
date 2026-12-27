const API_PATH = '/.netlify/functions/api';

export default async (request) => {
  const apiUrl = process.env.RENDER_API_URL;
  if (!apiUrl) {
    return Response.json(
      { error: 'Falta configurar RENDER_API_URL en Netlify.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let upstreamBase;
  try {
    upstreamBase = new URL(apiUrl);
  } catch {
    return Response.json(
      { error: 'La configuración de la API no es válida.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(upstreamBase.hostname);
  if (upstreamBase.protocol !== 'https:' && !isLocalhost) {
    return Response.json(
      { error: 'La API debe usar HTTPS.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const incoming = new URL(request.url);
  const functionPath = incoming.pathname.startsWith(API_PATH)
    ? incoming.pathname.slice(API_PATH.length)
    : incoming.pathname.replace(/^\/api(?=\/|$)/, '');
  const forwardedPath = `/api${functionPath || '/'}`;
  const target = new URL(`${forwardedPath}${incoming.search}`, upstreamBase);
  const headers = new Headers();
  for (const name of ['accept', 'content-type', 'cookie']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const clientIp = request.headers.get('x-nf-client-connection-ip');
  if (clientIp) headers.set('x-forwarded-for', clientIp);

  try {
    const body = ['GET', 'HEAD'].includes(request.method)
      ? undefined
      : await request.arrayBuffer();
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.set('Cache-Control', 'no-store');
    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error('Netlify API proxy failed:', error);
    return Response.json(
      { error: 'No fue posible conectar con el servidor de la aplicación.' },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    );
  }
};
