/* npm test: settings, the access code, the page and passing requests on. A small stand-in plays the backend. */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createFrontend } from '../app.js';
import { readConfig, ConfigError } from '../config.js';
import { createGate, createLimiter } from '../gate.js';

const SITE = 'https://demo.example.test', CODE = 'demo-code-123', SECRET = 's'.repeat(32);

describe('settings', () => {
  const hosted = { PUBLIC_URL: SITE, BACKEND_URL: 'http://backend.railway.internal:8080', ACCESS_CODE: CODE, PROXY_SECRET: SECRET, PORT: '3000' };
  test('local: this computer only, no code needed', () => {
    const c = readConfig({});
    assert.deepEqual([c.listenOn, c.hosted, c.code, c.origin, c.backend], ['127.0.0.1', false, null, 'http://localhost:8770', 'http://127.0.0.1:8771']);
  });
  test('hosted: the address that Railway sets is enough', () => {
    const { PUBLIC_URL, ...rest } = hosted;
    const c = readConfig({ ...rest, RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app' });
    assert.deepEqual([c.origin, c.listenOn, c.port, c.code], ['https://x.up.railway.app', '::', 3000, CODE]);
  });
  for (const [name, change] of Object.entries({
    'hosted without a code': { ACCESS_CODE: '' }, 'short code': { ACCESS_CODE: '1234' }, 'short code with spaces': { ACCESS_CODE: '1234          ' },
    'hosted without the shared secret': { PROXY_SECRET: '' }, 'short shared secret': { PROXY_SECRET: 'x' },
    'hosted without a backend': { BACKEND_URL: '' }, 'backend on the open internet': { BACKEND_URL: 'http://api.example.com' },
    'backend that only looks internal': { BACKEND_URL: 'http://railway.internal.example.com' }, 'backend with a path': { BACKEND_URL: hosted.BACKEND_URL + '/x' },
    'public address without https': { PUBLIC_URL: 'http://demo.example.test' }, 'Railway without a public address': { PUBLIC_URL: '', RAILWAY_ENVIRONMENT_ID: 'e' },
  })) test('refused: ' + name, () => assert.throws(() => readConfig({ ...hosted, ...change }), ConfigError));
});

test('a window of attempts closes and opens again, separately for each address', () => {
  let t = 0; const l = createLimiter(2, 1000, () => t);
  assert.deepEqual([l.take('a'), l.take('a'), l.take('a'), l.take('b')], [true, true, false, true]);
  t = 1000; assert.equal(l.take('a'), true);
});

test('the access cookie ends after a week, and changing the code or the secret cancels it', () => {
  let t = Date.now(); const now = () => t, gate = createGate({ code: CODE, secret: SECRET, now });
  const req = { headers: { cookie: 'other=1; ' + gate.cookie().split(';')[0] } };
  assert.ok(gate.isOpen(req));
  assert.ok(!createGate({ code: 'another-code-1', secret: SECRET, now }).isOpen(req));
  assert.ok(!createGate({ code: CODE, secret: 'z'.repeat(32), now }).isOpen(req));
  const later = req.headers.cookie.replace(/tor_access=\d{13}/, 'tor_access=' + (t + 900 * 864e5));
  assert.ok(!gate.isOpen({ headers: { cookie: later } }), 'a changed date is refused');
  for (const cookie of ['', 'tor_access=', 'tor_access=1.x', undefined]) assert.ok(!gate.isOpen({ headers: { cookie } }));
  t += 7 * 864e5 + 1; assert.ok(!gate.isOpen(req));
});

describe('site', () => {
  let back, front, got, answer;
  const listen = s => new Promise(r => s.listen(0, '127.0.0.1', r));
  const stop = s => new Promise(r => { s.close(r); s.closeAllConnections(); });
  async function start(over = {}) {
    if (front) await stop(front);
    front = http.createServer(createFrontend({ backend: 'http://127.0.0.1:' + back.address().port, proxySecret: SECRET, code: CODE, origin: SITE, origins: [SITE], hosted: true, timeoutMs: 400, ...over }));
    await listen(front);
  }
  beforeEach(async () => {
    got = []; answer = (q, s) => { s.writeHead(201, { 'Content-Type': 'application/json', 'Set-Cookie': 'tor_owner=abc; HttpOnly', 'X-Internal': 'hidden' }); s.end('{"id":7}'); };
    back = http.createServer((q, s) => { let b = ''; q.on('data', d => { b += d; }); q.on('end', () => { got.push({ method: q.method, url: q.url, headers: q.headers, body: b }); answer(q, s); }); });
    await listen(back); front = null; await start();
  });
  afterEach(async () => { await stop(front); if (back.listening) await stop(back); });

  const call = (path, { method, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: front.address().port, path, method: method || (body === undefined ? 'GET' : 'POST'), headers: { Host: new URL(SITE).host, ...headers } }, s => {
      let text = ''; s.setEncoding('utf8'); s.on('data', c => { text += c; }); s.on('end', () => resolve({ status: s.statusCode, headers: s.headers, text }));
    });
    q.on('error', reject); q.end(body);
  });
  const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: SITE };
  const enter = (code, ip = '203.0.113.1') => call('/access', { body: 'code=' + encodeURIComponent(code), headers: { ...FORM, 'X-Real-IP': ip } });
  const inside = async () => ({ Cookie: (await enter(CODE)).headers['set-cookie'][0].split(';')[0] });

  test('without the code nothing is served and nothing reaches the backend', async () => {
    for (const p of ['/', '/index.html', '/app.js', '/.env', '/%2e%2e/backend/.env']) {
      const r = await call(p); assert.equal(r.status, 401, p); assert.ok(!r.text.includes('TOR_API'), p);
    }
    for (const p of ['/api/hours', '/api/admin/calendar', '/x/../api/hours', '//api/hours']) {
      assert.ok([400, 401].includes((await call(p, { headers: { Cookie: 'tor_owner=' + 'a'.repeat(40) } })).status), p);
    }
    assert.equal((await call('/api/bookings', { body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 401);
    assert.equal(got.length, 0);
  });
  test('the code opens the site with a Secure, HttpOnly cookie that does not contain it', async () => {
    const r = await enter(' ' + CODE + ' ');
    assert.equal(r.status, 303); assert.equal(r.headers.location, '/');
    const c = r.headers['set-cookie'][0];
    for (const flag of ['Secure', 'HttpOnly', 'SameSite=Lax']) assert.ok(c.includes(flag), flag);
    assert.ok(!c.includes(CODE));
    assert.equal((await call('/', { headers: { Cookie: c.split(';')[0] } })).status, 200);
  });
  test('a wrong code is refused, never shown back, and guessing is stopped per address', async () => {
    const bad = '<script>alert(1)</script>';
    const r = await enter(bad); assert.equal(r.status, 401); assert.ok(!r.text.includes('<script')); assert.equal(r.headers['set-cookie'], undefined);
    const all = await Promise.all(Array.from({ length: 8 }, () => enter('wrong', '203.0.113.9')));
    assert.deepEqual([401, 429].map(s => all.filter(x => x.status === s).length), [5, 3]);
    assert.equal((await enter(CODE, '203.0.113.9')).status, 429, 'also the right code has to wait');
    assert.equal((await enter(CODE, '203.0.113.2')).status, 303);
  });
  test('a whole class behind one address can enter, and that does not give extra guesses', async () => {
    for (let i = 0; i < 12; i++) assert.equal((await enter(CODE, '203.0.113.7')).status, 303);
    const all = await Promise.all(Array.from({ length: 8 }, () => enter('wrong', '203.0.113.7')));
    assert.equal(all.filter(x => x.status === 401).length, 5);
  });
  test('the code page: form checks, and a form from another site is refused', async () => {
    assert.equal((await call('/access', { body: 'code=' + CODE, headers: { ...FORM, Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await call('/access', { body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 400);
    assert.equal((await call('/access', { body: 'code=' + 'x'.repeat(20_000), headers: FORM })).status, 400);
    assert.equal((await call('/access', { body: '', headers: FORM })).status, 401);
    assert.match((await call('/')).headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/);
  });
  test('only its own address is answered; the health check works under any', async () => {
    const H = await inside();
    for (const Host of ['localhost', 'evil.example', 'demo.example.test.evil.example']) assert.equal((await call('/', { headers: { ...H, Host } })).status, 403);
    assert.equal((await call('/api/hours', { headers: { ...H, Origin: 'https://evil.example' } })).status, 403);
    const h = await call('/healthz', { headers: { Host: 'healthcheck.railway.app' } });
    assert.equal(h.status, 200); assert.equal(h.text, '{"ok":true}');
  });
  test('the page: security headers, and a different script permission on every load', async () => {
    const H = { headers: await inside() }, a = await call('/', H), b = await call('/', H);
    const nonce = r => /script-src 'nonce-([^']+)'/.exec(r.headers['content-security-policy'])[1];
    assert.notEqual(nonce(a), nonce(b));
    assert.equal(a.text.split(`<script nonce="${nonce(a)}">`).length - 1, 2); assert.ok(!a.text.includes('<script>'));
    assert.equal(a.headers['x-frame-options'], 'DENY'); assert.equal(a.headers['x-content-type-options'], 'nosniff'); assert.ok(a.headers['strict-transport-security']);
    for (const p of ['/server.js', '/.env', '/../backend/config.js', '/package.json', '/access']) assert.equal((await call(p, H)).status, 404, p);
  });
  test('a request is passed on whole, with only the headers that the backend needs', async () => {
    const { Cookie } = await inside();
    const r = await call('/api/x/../bookings?a=1', { body: '{"n":"שלום"}', headers: {
      Cookie: Cookie + '; tor_owner=token123; other=1; tor_customer=token456; xtor_owner=no', Origin: SITE, 'Content-Type': 'application/json', 'X-Real-IP': '203.0.113.5', 'X-Proxy-Secret': 'forged', 'X-Forwarded-For': '1.1.1.1',
    } });
    assert.equal(r.status, 201); assert.equal(r.text, '{"id":7}'); assert.deepEqual(r.headers['set-cookie'], ['tor_owner=abc; HttpOnly']); assert.equal(r.headers['x-internal'], undefined);
    const [q] = got;
    assert.deepEqual([q.method, q.url, q.body], ['POST', '/api/bookings?a=1', '{"n":"שלום"}']);
    assert.deepEqual([q.headers.host, q.headers.origin, q.headers.cookie, q.headers['x-real-ip'], q.headers['x-proxy-secret'], q.headers['x-forwarded-for']],
      ['demo.example.test', SITE, 'tor_owner=token123; tor_customer=token456', '203.0.113.5', SECRET, undefined]);
  });
  test('a backend that is down or slow gives a clear answer without details', async () => {
    const headers = await inside(), error = console.error; console.error = () => {};
    try {
      answer = () => {};
      const slow = await call('/api/hours', { headers }); assert.equal(slow.status, 503); assert.equal(slow.text, '{"error":"unavailable"}');
      await stop(back);
      const down = await call('/api/hours', { headers }); assert.equal(down.status, 503); assert.equal(down.text, '{"error":"unavailable"}');
    } finally { console.error = error; }
  });
  test('locally there is no code, and X-Real-IP is not trusted', async () => {
    await start({ code: null, hosted: false });
    assert.equal((await call('/')).status, 200); assert.equal((await enter(CODE)).status, 404);
    await call('/api/hours', { headers: { 'X-Real-IP': '203.0.113.5' } });
    assert.equal(got[0].headers['x-real-ip'], '127.0.0.1');
  });
});
