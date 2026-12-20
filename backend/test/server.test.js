/* npm test: settings, customer accounts, booking rules, cancellation, owner permissions and protection of a public server */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig, assertBranch, ConfigError } from '../config.js';
import { createLimiter } from '../guard.js';
import { MAX_UPCOMING } from '../booking.js';
import { phoneOf } from '../customers.js';
import { createDb, startApp, nextSunday, ACCOUNTS, HOSTED, DATABASES } from './helpers.js';

const DAY = nextSunday();
const quiet = console.log;
before(() => { console.log = (...a) => { if (!String(a[0]).startsWith('תור ')) quiet(...a); }; });
after(() => { console.log = quiet; });

describe('settings', () => {
  const local = {
    DATABASE_URL: 'postgresql://demo@ep-demo-1-pooler.eu.aws.neon.tech/neondb',
    NEON_AUTH_URL: 'https://ep-demo-1.neonauth.eu.aws.neon.tech/neondb/auth',
  };
  const hosted = { ...local, PUBLIC_URL: HOSTED, NEON_BRANCH_ID: 'br-demo-12345', PROXY_SECRET: 'y'.repeat(32), PORT: '3000' };

  test('local: this computer only, and the team dev branch', () => {
    const c = readConfig(local);
    assert.equal(c.listenOn, '127.0.0.1'); assert.equal(c.hosted, false);
    assert.equal(c.branch, 'br-silent-lab-bhkqxvwm'); assert.equal(c.origin, 'http://localhost:8770');
  });
  test('hosted: open to the network, only for its own address', () => {
    const c = readConfig(hosted);
    assert.equal(c.listenOn, '::'); assert.equal(c.port, 3000); assert.deepEqual(c.origins, [HOSTED]);
  });
  for (const [name, change] of Object.entries({
    'hosted without a branch': { NEON_BRANCH_ID: '' },
    'hosted without the secret shared with the frontend': { PROXY_SECRET: '' },
    'short shared secret': { PROXY_SECRET: 'short' },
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

describe('limits and phone numbers', () => {
  test('a window closes, opens again, and is separate for each address', () => {
    let t = 0; const l = createLimiter(2, 1000, () => t);
    assert.deepEqual([l.take('a'), l.take('a'), l.take('a'), l.take('b')], [true, true, false, true]);
    t = 1000; assert.equal(l.take('a'), true);
  });
  test('an attempt can be given back, but never below zero', () => {
    const l = createLimiter(1); l.giveBack('a');
    assert.equal(l.take('a'), true); l.giveBack('a'); l.giveBack('a');
    assert.deepEqual([l.take('a'), l.take('a')], [true, false]);
  });
  test('one phone number has one form', () => {
    for (const v of ['0505550199', '050-555-0199', '050 5550199']) assert.equal(phoneOf(v), '050-555-0199');
    assert.equal(phoneOf('02-555-0199'), '02-555-0199');
    for (const v of ['', '505550199', '05055501999', '050-555-019x', null, 505550199, {}]) assert.equal(phoneOf(v), null);
  });
});

for (const kind of DATABASES) describe('server, database ' + kind, () => {
  let db, app, c1, c2;
  before(async () => { db = await createDb(kind); });
  beforeEach(async () => {
    await db.exec('TRUNCATE public.appointments, public.customers, public.availability_blocks, public.activity_log CASCADE');
    if (app) await app.close();
    app = await startApp({ db, limits: { api: 1000, write: 1000 } });
    c1 = await app.customer(1); c2 = await app.customer(2);
  });
  after(async () => { await app.close(); await db.close(); });

  const book = (over = {}, who = c1) => who.call('/api/bookings', { body: { service: 'facial', date: DAY, start: 540, ...over } });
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
      assert.equal(r.status, 201); assert.deepEqual(Object.keys(r.json), ['id']);
      const { rows } = await db.query(`SELECT price_ils::int AS p, status, (extract(epoch FROM busy_until - starts_at) / 60)::int AS busy,
        to_char(starts_at AT TIME ZONE 'Asia/Jerusalem', 'YYYY-MM-DD HH24:MI') AS t FROM public.appointments`);
      assert.deepEqual(rows, [{ p: 250, status: 'confirmed', busy: 70, t: DAY + ' 09:00' }]);
      const left = await slots();
      assert.ok(!left.includes(540) && !left.includes(600) && left.includes(630));
    });
    test('20 pairs of parallel requests never confirm the same time twice', async () => {
      const { rows: [{ n: before }] } = await db.query('SELECT count(*)::int AS n FROM public.appointments');
      assert.equal(before, 0);
      const five = [c1, c2, await app.customer(3), await app.customer(4), await app.customer(5)];
      for (let i = 0; i < 20; i++) {
        const date = nextSunday(i % 4), start = 540 + 90 * Math.floor(i / 4);
        const [a, b] = await Promise.all([book({ date, start }, five[i % 5]), book({ date, start }, five[(i + 1) % 5])]);
        assert.deepEqual([a.status, b.status].sort(), [201, 409], `pair ${i}`);
      }
    });
    test('the database itself refuses an overlap', async () => {
      await book();
      await assert.rejects(db.query(`INSERT INTO public.appointments (customer_id, service_id, staff_id, starts_at, ends_at, busy_until, price_ils, status)
        SELECT customer_id, service_id, staff_id, starts_at + interval '30 min', ends_at + interval '30 min', busy_until + interval '30 min', 1, 'confirmed'
        FROM public.appointments`), { code: '23P01' });
    });
    test('a retry is not a second booking', async () => {
      const a = await book(), b = await book();
      assert.equal(b.status, 200); assert.equal(b.json.id, a.json.id);
      assert.equal((await book({}, c2)).status, 409, 'for someone else the time is taken');
    });
    test('refuses bad input, past dates and closed days', async () => {
      for (const bad of [{ service: "x' OR 1=1" }, { date: '2026-02-30' }, { start: '540' }, { start: -1 }]) {
        assert.equal((await book(bad)).status, 400, JSON.stringify(bad));
      }
      const sat = new Date(new Date(DAY) - 864e5).toISOString().slice(0, 10);
      for (const no of [{ date: '2020-01-05' }, { date: sat }, { start: 1110 }, { start: 545 }]) assert.equal((await book(no)).status, 409, JSON.stringify(no));
      assert.equal((await c1.call('/api/bookings', { raw: '{bad' })).status, 400);
      assert.equal((await c1.call('/api/bookings', { raw: 'null' })).status, 400);
      assert.equal((await c1.call('/api/bookings', { raw: JSON.stringify({ x: 'a'.repeat(11_000) }) })).status, 400);
      assert.equal((await c1.call('/api/bookings', { body: {}, headers: { 'Content-Type': 'text/plain' } })).status, 400);
    });
    test(`a customer holds at most ${MAX_UPCOMING} future appointments`, async () => {
      const made = [];
      for (let i = 0; i < MAX_UPCOMING; i++) made.push(await book({ service: 'brows', start: 540 + 30 * i }));
      assert.ok(made.every(r => r.status === 201));
      const r = await book({ service: 'brows', start: 900 });
      assert.equal(r.status, 409); assert.equal(r.json.error, 'limit');
      assert.equal((await book({ service: 'brows', start: 900 }, c2)).status, 201);
      await c1.call('/api/bookings/cancel', { body: made[0].json });
      assert.equal((await book({ service: 'brows', start: 960 })).status, 201);
    });
  });

  describe('cancellation by the customer', () => {
    const cancel = (body, who = c1) => who.call('/api/bookings/cancel', { body });
    test('her own: cancelled in the database, recorded, and the time is free again', async () => {
      const { json } = await book();
      assert.equal((await cancel(json)).status, 200);
      assert.equal(await status(json.id), 'cancelled');
      assert.ok((await slots()).includes(540));
      const { rows } = await db.query('SELECT actor, action, entity_id FROM public.activity_log');
      assert.deepEqual(rows, [{ actor: 'customer', action: 'appointment_cancelled', entity_id: String(json.id) }]);
      assert.equal((await cancel(json)).status, 200, 'a retry is fine');
      assert.equal((await db.query('SELECT 1 FROM public.activity_log')).rows.length, 1);
      assert.equal((await book({}, c2)).status, 201);
    });
    test('someone else, or nobody, cannot cancel it', async () => {
      const { json: a } = await book();
      const r = await cancel(a, c2);
      assert.equal(r.status, 404); assert.deepEqual(r.json, (await cancel({ id: 999999 }, c2)).json, 'the answer does not say that it exists');
      assert.equal((await cancel(a, app)).status, 401);
      for (const id of ['1', 0, -1, 1.5, null]) assert.equal((await cancel({ id })).status, 400);
      assert.equal(await status(a.id), 'confirmed');
    });
    test('after the start only a person decides', async () => {
      const { json } = await book();
      await db.query("UPDATE public.appointments SET starts_at = now() - interval '5 min', ends_at = now() + interval '55 min', busy_until = now() + interval '65 min'");
      const r = await cancel(json);
      assert.equal(r.status, 409); assert.equal(r.json.error, 'started'); assert.equal(await status(json.id), 'confirmed');
    });
  });

  describe('customer account', () => {
    const session = async who => (await who.call('/api/customer/session')).json;
    const PW = 'demo-password-1';
    const up = (over = {}, a = app) => a.call('/api/customer/sign-up', { body: { name: 'בדיקה', email: 'new@example.test', password: PW, ...over } });
    test('sign up, details, sign out, and sign in again to the same appointments', async () => {
      const r = await up(); assert.equal(r.status, 200); assert.deepEqual(r.json, { user: { name: 'בדיקה', email: 'new@example.test' }, profile: null, bookings: [] });
      const at = x => ({ call: (p, o = {}) => app.call(p, { ...o, headers: { Cookie: x.headers['set-cookie'][0].split(';')[0] } }) });
      const a = at(r);
      assert.equal((await book({}, a)).json.error, 'no_profile');
      const saved = await a.call('/api/customer/profile', { body: { name: ' בדיקה ', phone: '0505550199' } });
      assert.deepEqual([saved.json.profile.name, saved.json.profile.phone], ['בדיקה', '050-555-0199']);
      const { json } = await book({}, a);
      const out = await a.call('/api/customer/sign-out', { body: {} });
      assert.deepEqual(out.json, { ended: true }); assert.match(out.headers['set-cookie'][0], /^tor_customer=;.*Max-Age=0/);
      assert.equal((await session(a)).user, null); assert.equal((await book({ start: 900 }, a)).status, 401);
      const again = await app.call('/api/customer/sign-in', { body: { email: 'new@example.test', password: PW } });
      assert.deepEqual(again.json.bookings, [{ id: json.id, svc: 'facial', source: 'chat', date: DAY, start: 540 }]);
      assert.ok(!again.text.includes(PW));
    });
    test('without signing in nothing of a customer can be used', async () => {
      for (const p of ['/api/bookings', '/api/bookings/cancel', '/api/customer/profile', '/api/customer/delete']) {
        assert.equal((await app.call(p, { body: {} })).status, 401, p);
        assert.equal((await app.call(p, { body: {}, headers: { Cookie: 'tor_customer=' + 'a'.repeat(48) } })).status, 401, p);
      }
      assert.deepEqual(await session(app), { user: null, profile: null, bookings: [] });
    });
    test('a customer named in the request is ignored', async () => {
      const id2 = (await session(c2)).profile.id;
      await book({ customer: id2, customer_id: id2, customerId: id2 });
      assert.equal((await session(c1)).bookings.length, 1); assert.equal((await session(c2)).bookings.length, 0);
      await c1.call('/api/customer/delete', { body: { id: id2 } });
      assert.equal((await session(c1)).profile, null); assert.ok((await session(c2)).profile);
    });
    test("someone else's phone gives no access to her details", async () => {
      await book();
      const x = await app.customer(8, { profile: false });
      const r = await x.call('/api/customer/profile', { body: { name: 'אחרת', phone: '0505550201' } });
      assert.equal(r.status, 409); assert.deepEqual(r.json, { error: 'phone_taken' });
      assert.deepEqual([(await session(x)).profile, (await session(c1)).profile.name], [null, 'לקוחה 1']);
      for (const bad of [{ name: '', phone: '0505550188' }, { name: 'x'.repeat(81), phone: '0505550188' }, { name: 'א', phone: '123' }, { name: 5, phone: 5 }]) {
        assert.equal((await x.call('/api/customer/profile', { body: bad })).status, 400);
      }
    });
    test('refuses bad sign-ups, an existing account and a wrong password', async () => {
      for (const bad of [{ name: ' ' }, { name: null }, { email: 'x' }, { email: { a: 1 } }, { password: 'short' }, { password: 'x'.repeat(129) }]) assert.equal((await up(bad)).status, 400, JSON.stringify(bad));
      await up(); const r = await up(); assert.equal(r.status, 409); assert.equal(r.headers['set-cookie'], undefined);
      const w = await app.call('/api/customer/sign-in', { body: { email: 'new@example.test', password: 'wrong' } });
      assert.equal(w.status, 401); assert.equal(w.headers['set-cookie'], undefined);
    });
    test('a customer is not an owner, in either cookie, and an owner cookie is not a customer', async () => {
      const token = c1.Cookie.split('=')[1], cal = '/api/admin/calendar?from=' + DAY + '&days=1';
      assert.equal((await c1.call(cal)).status, 401);
      assert.equal((await app.call(cal, { headers: { Cookie: 'tor_owner=' + token } })).status, 403);
      const { cookie } = await signIn();
      assert.equal((await app.call('/api/bookings', { body: {}, headers: { Cookie: cookie } })).status, 401);
      const asCustomer = await app.call('/api/customer/sign-in', { body: { email: ACCOUNTS.owner.email, password: ACCOUNTS.owner.password } });
      assert.equal((await app.call(cal, { headers: { Cookie: asCustomer.headers['set-cookie'][0].split(';')[0] } })).status, 401);
    });
    test('deleting removes her details and appointments, and only hers', async () => {
      await book(); await book({ start: 660 }, c2);
      assert.equal((await c1.call('/api/customer/delete', { body: {} })).status, 200);
      const { rows } = await db.query('SELECT c.full_name AS n, count(a.id)::int AS k FROM public.customers c LEFT JOIN public.appointments a ON a.customer_id = c.id GROUP BY 1');
      assert.deepEqual(rows, [{ n: 'לקוחה 2', k: 1 }]);
      assert.ok((await slots()).includes(540));
      assert.equal((await db.query("SELECT actor FROM public.activity_log WHERE action = 'customer_deleted'")).rows.length, 1);
      assert.equal((await c1.call('/api/customer/profile', { body: { name: 'שוב', phone: '0505550201' } })).status, 200);
    });
    test('not while her appointment is taking place', async () => {
      await book();
      await db.query("UPDATE public.appointments SET starts_at = now() - interval '5 min', ends_at = now() + interval '55 min', busy_until = now() + interval '65 min'");
      assert.equal((await c1.call('/api/customer/delete', { body: {} })).json.error, 'started');
      assert.equal((await session(c1)).bookings.length, 1);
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
      assert.deepEqual((await cal()).bookings, [{ id: json.id, svc: 'facial', source: 'chat', name: 'לקוחה 1', date: DAY, start: 540 }]);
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
      assert.equal((await pub.call('/api/hours')).status, 200);
      for (const Host of ['localhost', 'evil.example', 'demo.example.test.evil.example']) assert.equal((await pub.call('/api/hours', { headers: { Host } })).status, 403);
      assert.equal((await pub.call('/api/hours', { headers: { Origin: 'https://evil.example' } })).status, 403);
      const h = await pub.call('/healthz', { headers: { Host: 'healthcheck.railway.app' } });
      assert.equal(h.status, 200); assert.deepEqual(h.json, { ok: true });
      assert.equal((await pub.call('/api/hours', { headers: { Host: 'healthcheck.railway.app' } })).status, 403);
      await stop();
    });
    test('when hosted, only the frontend is answered, also with a correct owner cookie', async () => {
      const { cookie } = await signIn('owner', pub);
      const ask = secret => pub.call('/api/admin/calendar?from=' + DAY + '&days=1', { headers: { Cookie: cookie, 'X-Proxy-Secret': secret } });
      assert.equal((await ask(pub.proxySecret)).status, 200);
      for (const bad of ['', 'x', pub.proxySecret + 'x', 'x'.repeat(64)]) assert.equal((await ask(bad)).status, 403);
      await stop();
    });
    test('serves no page and no project files', async () => {
      for (const p of ['/', '/index.html', '/.env', '/../backend/config.js', '/%2e%2e/backend/.env', '/package.json', '//']) {
        assert.ok([400, 404].includes((await pub.call(p)).status), p);
      }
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
      const who = await pub.customer(1, { profile: false, headers: ip(7) });   // the request with her details would count too
      await c1.call('/api/customer/delete', { body: {} });
      await who.call('/api/customer/profile', { body: { name: 'בדיקה', phone: '0505550201' } });
      const body = { service: 'facial', date: DAY, start: 545 };
      const codes = [];
      for (let i = 0; i < 12; i++) codes.push((await who.call('/api/bookings', { body, headers: ip(4) })).status);
      assert.deepEqual(codes, [...Array(10).fill(409), 429, 429]);
      const calls = await Promise.all(Array.from({ length: 125 }, () => pub.call('/api/hours', { headers: ip(5) })));
      assert.equal(calls.filter(r => r.status === 429).length, 5);
      assert.equal((await pub.call('/api/hours', { headers: ip(6) })).status, 200);
      await stop();
    });
    test('customer passwords cannot be guessed, also by someone with her own account', async () => {
      const own = { email: ACCOUNTS.client.email, password: ACCOUNTS.client.password };
      const go = (body, n) => pub.call('/api/customer/sign-in', { body, headers: ip(n) });
      for (let i = 0; i < 8; i++) assert.equal((await go(own, 8)).status, 200, 'people on one network do not block each other');
      const codes = [];
      for (let i = 0; i < 6; i++) { codes.push((await go({ email: 'x@example.test', password: 'wrong' }, 8)).status); await go(own, 8); }
      assert.deepEqual(codes, [401, 401, 401, 401, 401, 429]);
      assert.equal((await signIn('owner', pub)).status, 200, 'the owner is counted separately');
      await stop();
    });
    test('new accounts are limited, and the customer cookie is protected', async () => {
      const r = [];
      for (let i = 0; i < 11; i++) r.push(await pub.call('/api/customer/sign-up', { body: { name: 'א', email: `n${i}@example.test`, password: 'demo-password-1' }, headers: ip(9) }));
      assert.deepEqual(r.map(x => x.status), [...Array(10).fill(200), 429]);
      for (const flag of ['tor_customer=', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/api']) assert.ok(r[0].headers['set-cookie'][0].includes(flag), flag);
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

  test('a database failure is not shown to the visitor', async () => {
    const error = console.error; console.error = () => {};
    const bad = await startApp({ db: { query: async () => { throw new Error('secret detail'); } } });
    const r = await bad.call('/api/hours');
    console.error = error;
    assert.equal(r.status, 503); assert.deepEqual(r.json, { error: 'unavailable' });
    await bad.close();
  });
});
