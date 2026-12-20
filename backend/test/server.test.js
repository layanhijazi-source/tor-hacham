/* npm test: settings, booking rules, customer cancellation, owner permissions and protection of a public server */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig, assertBranch, ConfigError } from '../config.js';
import { createLimiter, createKeys } from '../guard.js';
import { MAX_UPCOMING } from '../booking.js';
import { createDb, startApp, nextSunday, ACCOUNTS, HOSTED } from './helpers.js';
import { readFrontendConfig, createFrontend } from '../../frontend/web.js';
import { createAccess } from '../../frontend/access.js';

const DAY = nextSunday();
const quiet = console.log;
before(() => { console.log = (...a) => { if (!String(a[0]).startsWith('תור ')) quiet(...a); }; });
after(() => { console.log = quiet; });

describe('settings', () => {
  const local = {
    DATABASE_URL: 'postgresql://demo@ep-demo-1-pooler.eu.aws.neon.tech/neondb',
    NEON_AUTH_URL: 'https://ep-demo-1.neonauth.eu.aws.neon.tech/neondb/auth',
  };
  const hosted = { ...local, PUBLIC_URL: HOSTED, NEON_BRANCH_ID: 'br-demo-12345', APP_SECRET: 'x'.repeat(32), PORT: '3000' };

  test('local: this computer only, and the team dev branch', () => {
    const c = readConfig(local);
    assert.equal(c.listenOn, '127.0.0.1'); assert.equal(c.hosted, false);
    assert.equal(c.branch, 'br-silent-lab-bhkqxvwm'); assert.equal(c.origin, 'http://localhost:8770');
  });
  test('hosted: open to the network, only for its own address', () => {
    const c = readConfig(hosted);
    assert.equal(c.listenOn, '::'); assert.equal(c.port, 3000); assert.deepEqual(c.origins, [HOSTED]);
  });
  test('the backend never takes its own Railway address as the site address', () => {
    const { PUBLIC_URL, ...rest } = hosted;
    assert.throws(() => readConfig({ ...rest, RAILWAY_PUBLIC_DOMAIN: 'backend.up.railway.app', RAILWAY_ENVIRONMENT_ID: 'e' }), ConfigError);
  });
  test('local: the backend has its own port and accepts the frontend address', () => {
    const c = readConfig(local);
    assert.equal(c.port, 8771); assert.deepEqual(c.origins, ['http://localhost:8770', 'http://127.0.0.1:8770']);
  });
  for (const [name, change] of Object.entries({
    'hosted without a branch': { NEON_BRANCH_ID: '' },
    'hosted without a secret': { APP_SECRET: '' },
    'short secret': { APP_SECRET: 'short' },
    'public address without https': { PUBLIC_URL: 'http://demo.example.test' },
    'public address with a path': { PUBLIC_URL: HOSTED + '/x' },
    'Railway without a public address': { PUBLIC_URL: '', RAILWAY_ENVIRONMENT_ID: 'e' },
    'missing database': { DATABASE_URL: '' },
    'not a Postgres address': { DATABASE_URL: 'mysql://demo@ep-demo-1.eu.aws.neon.tech/neondb' },
    'sign-in service of another site': { NEON_AUTH_URL: 'https://ep-demo-1.example.com/' },
    'database and sign-in of different branches': { NEON_AUTH_URL: 'https://ep-other-2.neonauth.eu.aws.neon.tech/x' },
  })) test('refused: ' + name, () => assert.throws(() => readConfig({ ...hosted, ...change }), ConfigError));

  test('the server does not start on a different database branch', async () => {
    const db = { query: async () => ({ rows: [{ branch: 'br-production' }] }) };
    await assert.rejects(assertBranch(db, 'br-demo-12345'), ConfigError);
    await assertBranch(db, 'br-production');
  });
});

describe('limits and keys', () => {
  test('a window closes, opens again, and is separate for each address', () => {
    let t = 0; const l = createLimiter(2, 1000, () => t);
    assert.deepEqual([l.take('a'), l.take('a'), l.take('a'), l.take('b')], [true, true, false, true]);
    t = 1000; assert.equal(l.take('a'), true);
  });
  test('a key fits one booking and one secret', () => {
    const k = createKeys('s1');
    assert.ok(k.check(7, k.sign(7)));
    for (const bad of [k.sign(8), createKeys('s2').sign(7), '', null, undefined, {}, 'ש'.repeat(43)]) assert.equal(k.check(7, bad), false);
  });
});

describe('server', () => {
  let db, app;
  before(async () => { db = await createDb(); });
  beforeEach(async () => {
    await db.exec('TRUNCATE public.appointments, public.customers, public.availability_blocks, public.activity_log CASCADE');
    if (app) await app.close();
    app = await startApp({ db, limits: { api: 1000, write: 1000 } });
  });
  after(async () => { await app.close(); await db.close(); });

  const book = (over = {}) => app.call('/api/bookings', { body: { customer: 'c1', service: 'facial', date: DAY, start: 540, ...over } });
  const slots = async (service = 'facial') => (await app.call(`/api/slots?service=${service}&from=${DAY}&days=1`)).json.days[0]?.slots || [];
  const status = async id => (await db.query('SELECT status FROM public.appointments WHERE id = $1', [id])).rows[0]?.status;
  async function signIn(who = 'owner', a = app) {
    const r = await a.call('/api/auth/sign-in', { body: { email: ACCOUNTS[who].email, password: ACCOUNTS[who].password } });
    return { ...r, cookie: r.headers['set-cookie']?.[0].split(';')[0] };
  }

  describe('booking (regression)', () => {
    test('saves with price and times from the database, and the slot disappears', async () => {
      assert.ok((await slots()).includes(540));
      const r = await book({ price: 1 });
      assert.equal(r.status, 201); assert.ok(r.json.key);
      const { rows } = await db.query(`SELECT price_ils::int AS p, status, (extract(epoch FROM busy_until - starts_at) / 60)::int AS busy,
        to_char(starts_at AT TIME ZONE 'Asia/Jerusalem', 'YYYY-MM-DD HH24:MI') AS t FROM public.appointments`);
      assert.deepEqual(rows, [{ p: 250, status: 'confirmed', busy: 70, t: DAY + ' 09:00' }]);
      const left = await slots();
      assert.ok(!left.includes(540) && !left.includes(600) && left.includes(630));
    });
    test('20 pairs of parallel requests never confirm the same time twice', async () => {
      const { rows: [{ n: before }] } = await db.query('SELECT count(*)::int AS n FROM public.appointments');
      assert.equal(before, 0);
      for (let i = 0; i < 20; i++) {
        const date = nextSunday(i % 4), start = 540 + 90 * Math.floor(i / 4);
        const [a, b] = await Promise.all([book({ customer: 'c' + (i % 5 + 1), date, start }), book({ customer: 'c' + ((i + 1) % 5 + 1), date, start })]);
        assert.deepEqual([a.status, b.status].sort(), [201, 409], `pair ${i}`);
      }
    });
    test('the database itself refuses an overlap', async () => {
      await book();
      await assert.rejects(db.query(`INSERT INTO public.appointments (customer_id, service_id, staff_id, starts_at, ends_at, busy_until, price_ils, status)
        SELECT customer_id, service_id, staff_id, starts_at + interval '30 min', ends_at + interval '30 min', busy_until + interval '30 min', 1, 'confirmed'
        FROM public.appointments`), { code: '23P01' });
    });
    test('a retry is not a second booking, and gets no cancellation key', async () => {
      const a = await book(), b = await book();
      assert.equal(b.status, 200); assert.equal(b.json.id, a.json.id); assert.equal(b.json.key, undefined);
    });
    test('refuses bad input, past dates, closed days and unknown customers', async () => {
      for (const bad of [{ customer: 'c9' }, { customer: '__proto__' }, { service: "x' OR 1=1" }, { date: '2026-02-30' }, { start: '540' }, { start: -1 }]) {
        assert.equal((await book(bad)).status, 400, JSON.stringify(bad));
      }
      const sat = new Date(new Date(DAY) - 864e5).toISOString().slice(0, 10);
      for (const no of [{ date: '2020-01-05' }, { date: sat }, { start: 1110 }, { start: 545 }]) assert.equal((await book(no)).status, 409, JSON.stringify(no));
      assert.equal((await app.call('/api/bookings', { raw: '{bad' })).status, 400);
      assert.equal((await app.call('/api/bookings', { raw: 'null' })).status, 400);
      assert.equal((await app.call('/api/bookings', { raw: JSON.stringify({ x: 'a'.repeat(11_000) }) })).status, 400);
      assert.equal((await app.call('/api/bookings', { body: {}, headers: { 'Content-Type': 'text/plain' } })).status, 400);
    });
    test(`a customer holds at most ${MAX_UPCOMING} future appointments`, async () => {
      const made = [];
      for (let i = 0; i < MAX_UPCOMING; i++) made.push(await book({ service: 'brows', start: 540 + 30 * i }));
      assert.ok(made.every(r => r.status === 201));
      const r = await book({ service: 'brows', start: 900 });
      assert.equal(r.status, 409); assert.equal(r.json.error, 'limit');
      assert.equal((await book({ customer: 'c2', service: 'brows', start: 900 })).status, 201);
      await app.call('/api/bookings/cancel', { body: made[0].json });
      assert.equal((await book({ service: 'brows', start: 960 })).status, 201);
    });
  });

  describe('cancellation by the customer', () => {
    const cancel = body => app.call('/api/bookings/cancel', { body });
    test('with the key: cancelled in the database, recorded, and the time is free again', async () => {
      const { json } = await book();
      assert.equal((await cancel(json)).status, 200);
      assert.equal(await status(json.id), 'cancelled');
      assert.ok((await slots()).includes(540));
      const { rows } = await db.query('SELECT actor, action, entity_id FROM public.activity_log');
      assert.deepEqual(rows, [{ actor: 'customer', action: 'appointment_cancelled', entity_id: String(json.id) }]);
      assert.equal((await cancel(json)).status, 200, 'a retry is fine');
      assert.equal((await db.query('SELECT 1 FROM public.activity_log')).rows.length, 1);
      assert.equal((await book({ customer: 'c2' })).status, 201);
    });
    test('without the right key nothing changes', async () => {
      const a = (await book()).json, b = (await book({ customer: 'c2', start: 660 })).json;
      for (const body of [{ id: a.id }, { id: a.id, key: b.key }, { id: a.id, key: 'x' }, { id: a.id, key: null }]) assert.equal((await cancel(body)).status, 403);
      for (const id of ['1', 0, -1, 1.5, null]) assert.equal((await cancel({ id, key: a.key })).status, 400);
      assert.equal(await status(a.id), 'confirmed');
    });
    test('after the start only a person decides', async () => {
      const { json } = await book();
      await db.query("UPDATE public.appointments SET starts_at = now() - interval '5 min', ends_at = now() + interval '55 min', busy_until = now() + interval '65 min'");
      const r = await cancel(json);
      assert.equal(r.status, 409); assert.equal(r.json.error, 'started'); assert.equal(await status(json.id), 'confirmed');
    });
  });

  describe('owner (regression)', () => {
    const ACTIONS = [['calendar?from=' + DAY + '&days=7'], ['cancel', { id: 1 }], ['block', { date: DAY, start: 540, end: 600 }], ['unblock', { id: 1 }], ['hours', { weekday: 1, hours: null }], ['anything-new', {}]];
    test('every management address is closed without an owner', async () => {
      for (const [p, body] of ACTIONS) {
        assert.equal((await app.call('/api/admin/' + p, { body })).status, 401, p);
        assert.equal((await app.call('/api/admin/' + p, { body, headers: { Cookie: 'tor_owner=' + 'a'.repeat(48) } })).status, 401, p);
      }
      const plain = await signIn('client');
      assert.equal(plain.status, 403); assert.equal(plain.cookie, undefined);
    });
    test('removing the role takes effect at once, and signing out ends the session', async () => {
      const { cookie } = await signIn(), ask = () => app.call('/api/admin/calendar?from=' + DAY + '&days=1', { headers: { Cookie: cookie } });
      assert.equal((await ask()).status, 200);
      await db.query(`UPDATE neon_auth."user" SET role = 'user' WHERE id = $1`, [ACCOUNTS.owner.id]);
      assert.equal((await ask()).status, 403);
      await db.query(`UPDATE neon_auth."user" SET role = 'admin' WHERE id = $1`, [ACCOUNTS.owner.id]);
      const out = await app.call('/api/auth/sign-out', { body: {}, headers: { Cookie: cookie } });
      assert.deepEqual(out.json, { ended: true }); assert.match(out.headers['set-cookie'][0], /Max-Age=0/);
      assert.equal((await ask()).status, 401);
    });
    test('calendar, cancel, block, unblock and hours', async () => {
      const { cookie } = await signIn(), H = { headers: { Cookie: cookie } };
      const { json } = await book();
      const cal = async () => (await app.call('/api/admin/calendar?from=' + DAY + '&days=1', H)).json;
      assert.deepEqual((await cal()).bookings, [{ id: json.id, svc: 'facial', source: 'chat', name: 'שירה כהן', date: DAY, start: 540 }]);
      const block = { date: DAY, start: 540, end: 600, reason: 'בדיקה' };
      assert.equal((await app.call('/api/admin/block', { body: block, ...H })).status, 409);
      assert.equal((await app.call('/api/admin/cancel', { body: { id: json.id }, ...H })).status, 200);
      assert.equal((await app.call('/api/admin/cancel', { body: { id: json.id }, ...H })).status, 404);
      assert.equal((await app.call('/api/admin/block', { body: block, ...H })).status, 200);
      assert.ok(!(await slots()).includes(540));
      const b = (await cal()).blocks[0];
      assert.equal(b.reason, 'בדיקה');
      assert.equal((await app.call('/api/admin/unblock', { body: { id: b.id }, ...H })).status, 200);
      assert.ok((await slots()).includes(540));
      assert.equal((await app.call('/api/admin/hours', { body: { weekday: 0, hours: null }, ...H })).status, 200);
      assert.deepEqual(await slots(), []);
      assert.equal((await app.call('/api/admin/hours', { body: { weekday: 0, hours: [540, 1140] }, ...H })).status, 200);
      assert.deepEqual((await app.call('/api/hours')).json.hours[0], [540, 1140]);
    });
  });

  describe('a public server', () => {
    let pub;
    const ip = n => ({ 'X-Real-IP': '203.0.113.' + n });
    const wrong = n => pub.call('/api/auth/sign-in', { body: { email: ACCOUNTS.owner.email, password: 'wrong' }, headers: ip(n) });
    beforeEach(async () => { pub = await startApp({ db, hosted: true }); });
    const stop = () => pub.close();

    test('answers only for its own address; the health check says nothing else', async () => {
      assert.equal((await pub.call('/')).status, 200);
      for (const Host of ['localhost', 'evil.example', 'demo.example.test.evil.example']) assert.equal((await pub.call('/', { headers: { Host } })).status, 403);
      assert.equal((await pub.call('/api/hours', { headers: { Origin: 'https://evil.example' } })).status, 403);
      const h = await pub.call('/healthz', { headers: { Host: 'healthcheck.railway.app' } });
      assert.equal(h.status, 200); assert.deepEqual(h.json, { ok: true });
      assert.equal((await pub.call('/api/hours', { headers: { Host: 'healthcheck.railway.app' } })).status, 403);
      await stop();
    });
    test('serves only the page, never the project files', async () => {
      for (const p of ['/server/.env', '/../server/config.js', '/%2e%2e/server/.env', '/package.json', '/CLAUDE.md', '/.git/config', '//']) {
        assert.ok([400, 404].includes((await pub.call(p)).status), p);
      }
      await stop();
    });
    test('security headers, and a different script permission on every load', async () => {
      const a = await pub.call('/'), b = await pub.call('/');
      const nonce = r => /script-src 'nonce-([^']+)'/.exec(r.headers['content-security-policy'])[1];
      assert.notEqual(nonce(a), nonce(b));
      assert.equal(a.text.split(`<script nonce="${nonce(a)}">`).length - 1, 2); assert.ok(!a.text.includes('<script>'));
      assert.equal(a.headers['x-frame-options'], 'DENY'); assert.equal(a.headers['x-content-type-options'], 'nosniff');
      assert.ok(a.headers['strict-transport-security']);
      await stop();
    });
    test('the owner cookie is Secure, HttpOnly and SameSite, and Neon Auth receives the public address', async () => {
      const r = await signIn('owner', pub);
      assert.equal(r.status, 200);
      for (const flag of ['Secure', 'HttpOnly', 'SameSite=Strict']) assert.ok(r.headers['set-cookie'][0].includes(flag), flag);
      assert.deepEqual([...pub.neon.seen.origins], [HOSTED]);
      assert.ok(!(await signIn('owner', app)).headers['set-cookie'][0].includes('Secure'), 'local http still works');
      await stop();
    });
    test('password guessing is stopped, also in parallel, without locking the owner out', async () => {
      const all = await Promise.all(Array.from({ length: 12 }, () => wrong(1)));
      assert.equal(all.filter(r => r.status === 401).length, 5); assert.equal(all.filter(r => r.status === 429).length, 7);
      assert.equal(pub.neon.seen.signIns, 5, 'the rest never reached Neon Auth');
      const owner = await pub.call('/api/auth/sign-in', { body: { email: ACCOUNTS.owner.email, password: ACCOUNTS.owner.password }, headers: ip(2) });
      assert.equal(owner.status, 200);
      await stop();
    });
    test('a regular account cannot be used to clear the count', async () => {
      for (let i = 0; i < 4; i++) await wrong(3);
      await pub.call('/api/auth/sign-in', { body: { email: ACCOUNTS.client.email, password: ACCOUNTS.client.password }, headers: ip(3) });
      assert.equal((await wrong(3)).status, 429);
      await stop();
    });
    test('bookings and all requests are limited per address', async () => {
      const body = { customer: 'c1', service: 'facial', date: DAY, start: 545 };
      const codes = [];
      for (let i = 0; i < 12; i++) codes.push((await pub.call('/api/bookings', { body, headers: ip(4) })).status);
      assert.deepEqual(codes, [...Array(10).fill(409), 429, 429]);
      const calls = await Promise.all(Array.from({ length: 125 }, () => pub.call('/api/hours', { headers: ip(5) })));
      assert.equal(calls.filter(r => r.status === 429).length, 5);
      assert.equal((await pub.call('/api/hours', { headers: ip(6) })).status, 200);
      await stop();
    });
    test('locally, X-Real-IP is not trusted', async () => {
      const l = await startApp({ db });
      const codes = [];
      for (let i = 0; i < 6; i++) codes.push((await l.call('/api/auth/sign-in', { body: { email: 'a@example.test', password: 'x' }, headers: ip(i) })).status);
      assert.equal(codes[5], 429);
      await l.close(); await stop();
    });
  });

  describe('frontend service', () => {
    test('passes /api to the backend, but never a path that leaves /api', async () => {
      assert.equal((await app.call('/api/hours')).status, 200);
      for (const p of ['/api/../server/.env', '/api/%2e%2e/package.json', '/x/../api', '/api']) {
        assert.ok([400, 404].includes((await app.call(p)).status), p);
      }
    });
    test('sends the visitor its cookie from the backend, and the page the flag for the backend', async () => {
      const r = await signIn();
      assert.equal(r.status, 200); assert.ok(r.cookie.startsWith('tor_owner='));
      assert.ok((await app.call('/')).text.includes('window.TOR_API=true</script>'));
    });
    test('a body hidden in a GET never reaches the backend as a second request (request smuggling)', async () => {
      const inner = `GET /api/admin/calendar HTTP/1.1\r\nHost: ${new URL(app.origin).host}\r\n\r\n`;
      const chunked = inner.length.toString(16) + '\r\n' + inner + '\r\n0\r\n\r\n';
      const r = await app.call('/api/hours', { method: 'GET', raw: chunked, headers: { 'Transfer-Encoding': 'chunked' } });
      assert.equal(r.status, 400);
      const big = await app.call('/api/bookings', { raw: JSON.stringify({ x: 'a'.repeat(20_000) }) });
      assert.equal(big.status, 413);
    });
    test('without a backend the page is a browser-only demo', async () => {
      const f = await startApp({ db, backend: false });
      try {
        const p = await f.call('/');
        assert.equal(p.status, 200); assert.ok(!p.text.includes('window.TOR_API=true</script>'));
        assert.equal((await f.call('/api/hours')).status, 404);
      } finally { await f.close(); }
    });
    test('a backend that does not answer is reported without details', async () => {
      const error = console.error; console.error = () => {};
      const f = await startApp({ db });
      try {
        await f.closeBackend();
        const r = await f.call('/api/hours');
        assert.equal(r.status, 503); assert.deepEqual(r.json, { error: 'unavailable' });
      } finally { console.error = error; await f.close(); }
    });
    test('settings: local by default, https only when public, and a backend address without a path', () => {
      assert.deepEqual(readFrontendConfig({}).origins, ['http://localhost:8770', 'http://127.0.0.1:8770']);
      const c = readFrontendConfig({ ACCESS_CODE: 'demo-code', RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app', BACKEND_URL: 'http://backend.railway.internal:8080' });
      assert.equal(c.origin, 'https://x.up.railway.app'); assert.equal(c.listenOn, '::'); assert.equal(c.hosted, true);
      for (const env of [{ RAILWAY_ENVIRONMENT_ID: 'e' }, { PUBLIC_URL: 'http://x.example', ACCESS_CODE: 'demo-code' }, { BACKEND_URL: 'http://b/api' }, { BACKEND_URL: 'ftp://b' }]) {
        assert.throws(() => readFrontendConfig(env), JSON.stringify(env));
      }
    });
  });

  describe('access code', () => {
    const CODE = 'demo code 123';
    let site;
    beforeEach(async () => { site = await startApp({ db, hosted: true, accessCode: CODE }); });
    afterEach(async () => { await site.close(); });
    const enter = (code, headers = {}) => site.call('/access', { raw: new URLSearchParams({ code }).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers } });
    const ip = n => ({ 'X-Real-IP': '203.0.113.' + n });

    test('a public site cannot start without a code, or with a short one', () => {
      for (const ACCESS_CODE of [undefined, '', '   ', 'short']) assert.throws(() => readFrontendConfig({ PUBLIC_URL: HOSTED, ACCESS_CODE }), /ACCESS_CODE/);
      assert.throws(() => createFrontend({ hosted: true, origin: HOSTED, origins: [HOSTED] }));
      assert.equal(readFrontendConfig({}).accessCode, null);
    });
    test('without the code there is only the question: no app, no API', async () => {
      for (const p of ['/', '/index.html', '/x']) {
        const r = await site.call(p);
        assert.ok(r.text.includes('קוד גישה'), p); assert.ok(!r.text.includes('<script'), p); assert.ok(!r.text.includes('TOR_API'), p);
      }
      for (const p of ['/api/hours', '/x/../api/hours', '/api/admin/calendar']) {
        const r = await site.call(p);
        assert.equal(r.status, 401, p); assert.deepEqual(r.json, { error: 'access' }, p);
      }
      assert.equal((await site.call('/api/bookings', { body: { customer: 'c1', service: 'facial', date: DAY, start: 540 } })).status, 401);
      assert.equal((await site.call('/healthz')).status, 200);
    });
    test('a wrong code is refused and not repeated on the page; the right one opens the site', async () => {
      const no = await enter('<b>wrong</b>');
      assert.equal(no.status, 401); assert.ok(!no.text.includes('wrong')); assert.equal(no.headers['set-cookie'], undefined);
      const yes = await enter(' ' + CODE + ' ');
      assert.equal(yes.status, 303); assert.equal(yes.headers.location, '/');
      const set = yes.headers['set-cookie'][0];
      for (const flag of ['Secure', 'HttpOnly', 'SameSite=Lax']) assert.ok(set.includes(flag), flag);
      assert.ok(!set.includes(CODE));
      const H = { headers: { Cookie: set.split(';')[0] } };
      assert.ok((await site.call('/', H)).text.includes('window.TOR_API=true</script>'));
      assert.equal((await site.call('/api/hours', H)).status, 200);
      assert.equal((await site.call('/api/admin/calendar', H)).status, 401, 'the code does not make anyone the owner');
    });
    test('a changed cookie, another site and a hidden second request are refused', async () => {
      const good = (await enter(CODE)).headers['set-cookie'][0].split(';')[0];
      const [until, mac] = good.slice('tor_access='.length).split('.');
      for (const c of [`tor_access=${Number(until) + 1}.${mac}`, `tor_access=${until}.${'A'.repeat(43)}`, 'tor_access=1', 'tor_access=']) {
        assert.equal((await site.call('/api/hours', { headers: { Cookie: c } })).status, 401, c);
      }
      assert.equal((await enter(CODE, { Origin: 'https://evil.example' })).status, 403);
      assert.equal((await enter(CODE, { Host: 'evil.example' })).status, 403);
    });
    test('guessing is stopped per address, also in parallel', async () => {
      const all = await Promise.all(Array.from({ length: 9 }, () => enter('guess', ip(1))));
      assert.equal(all.filter(r => r.status === 401).length, 5); assert.equal(all.filter(r => r.status === 429).length, 4);
      assert.equal((await enter(CODE, ip(1))).status, 429);
      assert.equal((await enter(CODE, ip(2))).status, 303);
    });
    test('the cookie ends after a week, or when the code changes', () => {
      let t = 1_800_000_000_000;
      const a = createAccess({ code: CODE, secure: true, now: () => t }), b = createAccess({ code: 'another code', secure: true, now: () => t });
      const req = { headers: { cookie: a.enter(CODE, 'x').cookie.split(';')[0] } };
      assert.equal(a.has(req), true); assert.equal(b.has(req), false);
      t += 7 * 864e5 - 1000; assert.equal(a.has(req), true);
      t += 2000; assert.equal(a.has(req), false);
    });
  });

  test('a database failure is not shown to the visitor', async () => {
    const error = console.error; console.error = () => {};
    const bad = await startApp({ db: { query: async () => { throw new Error('secret detail'); } } });
    const r = await bad.call('/api/hours');
    console.error = error;
    assert.equal(r.status, 503); assert.deepEqual(r.json, { error: 'unavailable' });
    await bad.close();
  });
});
