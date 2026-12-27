/* Test doubles: a real Postgres in memory with the project's own SQL, and a stand-in for Neon Auth.
   Nothing here connects to Neon. Passwords are random and exist only while the tests run. */
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { createApp } from '../app.js';

const OWNER = randomUUID(), CLIENT = randomUUID();
export const ACCOUNTS = {
  owner: { id: OWNER, email: 'owner@example.test', password: randomBytes(12).toString('hex') },
  client: { id: CLIENT, email: 'client@example.test', password: randomBytes(12).toString('hex') },
};

/* The two ways the tables are built: 'schema' is db/schema.sql, for a new database. 'my-tor-dev' is what is now on that Neon
   branch, with Layan's access rules and booking trigger. Neon's auth.user_id() is replaced by a stand-in that, like a plain
   connection without a JWT, returns nothing */
export const DATABASES = ['schema', 'my-tor-dev'];
const sql = f => readFile(new URL('../../db/' + f, import.meta.url), 'utf8');
export async function createDb(kind = 'schema') {
  const pg = await PGlite.create({ extensions: { btree_gist } });
  if (kind === 'schema') await pg.exec(await sql('schema.sql'));
  else {
    await pg.exec(`CREATE ROLE authenticated; CREATE SCHEMA auth;
      CREATE FUNCTION auth.user_id() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::json->>'sub' $$`);
    await pg.exec(await sql('my-tor-dev/000_schema.sql'));
    await pg.exec(await sql('my-tor-dev/001_login_and_rls.sql'));
  }
  await pg.exec(`CREATE SCHEMA neon_auth;
    CREATE TABLE neon_auth."user" (id uuid PRIMARY KEY, name text, email text, role text, banned boolean, "banExpires" timestamptz)`);
  await pg.query(`INSERT INTO neon_auth."user" VALUES ($1, 'מנהלת הדגמה', $2, 'admin', false, null), ($3, 'חשבון רגיל', $4, 'user', false, null)`,
    [OWNER, ACCOUNTS.owner.email, CLIENT, ACCOUNTS.client.email]);
  return pg;
}

/* answers like Neon Auth for the five addresses that auth.js uses, and remembers the Origin it received */
export function fakeNeonAuth() {
  const sessions = new Map(), seen = { origins: new Set(), signIns: 0 }, accounts = Object.values(ACCOUNTS).map(a => ({ name: 'חשבון', ...a }));
  const enter = a => {
    const t = randomBytes(24).toString('hex');
    sessions.set(t, a);
    return reply(200, { user: { id: a.id } }, `__Secure-neon-auth.session_token=${t}; Path=/; HttpOnly; Secure`);
  };
  const reply = (status, body, cookie) => new Response(JSON.stringify(body), { status, headers: cookie ? { 'Set-Cookie': cookie } : {} });
  async function fetch(url, { headers, body }) {
    seen.origins.add(headers.Origin);
    const path = new URL(url).pathname;
    const token = /session_token=([^;]+)/.exec(headers.Cookie || '')?.[1];
    if (path.endsWith('/sign-in/email')) {
      seen.signIns++;
      const { email, password } = JSON.parse(body);
      const a = accounts.find(x => x.email === email && x.password === password);
      return a ? enter(a) : reply(401, {});
    }
    if (path.endsWith('/sign-up/email')) {
      const a = { id: randomUUID(), ...JSON.parse(body) };
      if (accounts.some(x => x.email === a.email)) return reply(422, { code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL' });
      accounts.push(a);
      return enter(a);
    }
    if (path.endsWith('/get-session')) return reply(200, sessions.has(token) ? { user: { id: sessions.get(token).id, name: sessions.get(token).name, email: sessions.get(token).email } } : null);
    if (path.endsWith('/sign-out')) { sessions.delete(token); return reply(200, {}); }
    return reply(404, {});
  }
  return { fetch, seen };
}

export const HOSTED = 'https://demo.example.test';

/* starts the app on a free port of this computer. `hosted` behaves as on Railway, for the address HOSTED */
/* `site` is the address in the browser, when a frontend stands in front */
export async function startApp({ db, hosted = false, limits, port = 0, site }) {
  const neon = fakeNeonAuth();
  const server = http.createServer();
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  const at = server.address().port;
  const origin = site || (hosted ? HOSTED : `http://localhost:${at}`);
  const proxySecret = hosted ? randomBytes(32).toString('hex') : null;
  server.on('request', createApp({
    db, hosted, origin, origins: hosted ? [origin] : [origin, origin.replace('localhost', '127.0.0.1')], proxySecret,
    authUrl: 'https://auth.example.test/neondb/auth', limits, fetch: neon.fetch,
  }));

  /* plain http.request, because fetch does not allow choosing the Host header */
  const call = (path, { body, headers = {}, method, raw } = {}) => new Promise((resolve, reject) => {
    const data = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const q = http.request({
      host: '127.0.0.1', port: at, path, method: method || (data === undefined ? 'GET' : 'POST'),
      headers: { Host: new URL(origin).host, ...(hosted && { 'X-Proxy-Secret': proxySecret }), ...(data !== undefined && { 'Content-Type': 'application/json' }), ...headers },
    }, s => {
      let text = '';
      s.setEncoding('utf8'); s.on('data', c => { text += c; });
      s.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* a page */ } resolve({ status: s.statusCode, headers: s.headers, text, json }); });
    });
    q.on('error', reject);
    q.end(data);
  });
  /* a new customer with a made-up name and phone. -> her cookie, and `call` with it */
  async function customer(n, { profile = true, headers } = {}) {
    const r = await call('/api/customer/sign-up', { body: { name: 'לקוחה ' + n, email: `c${n}@example.test`, password: randomBytes(12).toString('hex') }, headers });
    const Cookie = r.headers['set-cookie'][0].split(';')[0];
    const mine = (path, o = {}) => call(path, { ...o, headers: { Cookie, ...headers, ...o.headers } });
    if (profile) await mine('/api/customer/profile', { body: { name: 'לקוחה ' + n, phone: '050-555-02' + String(n).padStart(2, '0') } });
    return { Cookie, call: mine, signedUp: r };
  }
  return { call, customer, origin, port: at, neon, proxySecret, close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }) };
}

/* the next Sunday that is at least two days away, so opening hours are 09:00-19:00 whenever the tests run */
export function nextSunday(weeks = 0) {
  const d = new Date(Date.now() + 2 * 864e5);
  while (d.getUTCDay() !== 0) d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCDate(d.getUTCDate() + 7 * weeks);
  return d.toISOString().slice(0, 10);
}
