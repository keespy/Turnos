'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

test('Netlify API proxy forwards API paths, cookies, request bodies and response cookies', async () => {
  const previousUrl = process.env.RENDER_API_URL;
  const received = {};
  const upstream = http.createServer((request, response) => {
    received.path = request.url;
    received.cookie = request.headers.cookie;
    received.forwardedFor = request.headers['x-forwarded-for'];
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      received.body = body;
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'sid=issued; HttpOnly; SameSite=Strict; Path=/',
      });
      response.end(JSON.stringify({ ok: true }));
    });
  });

  try {
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    process.env.RENDER_API_URL = `http://127.0.0.1:${upstream.address().port}`;
    const { default: proxy } = await import('../netlify/functions/api.mjs');
    const response = await proxy(new Request(
      'https://turnos.netlify.app/.netlify/functions/api/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'sid=existing',
          'x-nf-client-connection-ip': '203.0.113.12',
        },
        body: JSON.stringify({ username: 'admin' }),
      },
    ));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(received.path, '/api/login');
    assert.equal(received.cookie, 'sid=existing');
    assert.equal(received.forwardedFor, '203.0.113.12');
    assert.deepEqual(JSON.parse(received.body), { username: 'admin' });
    assert.match(response.headers.get('set-cookie'), /sid=issued/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  } finally {
    if (previousUrl === undefined) delete process.env.RENDER_API_URL;
    else process.env.RENDER_API_URL = previousUrl;
    await new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  }
});
