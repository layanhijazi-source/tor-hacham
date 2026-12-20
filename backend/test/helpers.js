/* Test doubles: a real Postgres in memory with db/schema.sql, and a stand-in for Neon Auth.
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

export async function createDb() {
  const pg = await PGlite.create({ extensions: { btree_gist } });
  await pg.exec(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'));
  await pg.exec(`CREATE SCHEMA neon_auth;
    CREATE TABLE neon_auth."user" (id uuid PRIMARY KEY, name text, email text, role text, banned boolean, "banExpires" timestamptz)`);
  await pg.query(`INSERT INTO neon_auth."user" VALUES ($1, 'מנהלת הדגמה', $2, 'admin', false, null), ($3, 'חשבון רגיל', $4, 'user', false, null)`,
    [OWNER, ACCOUNTS.owner.email, CLIENT, ACCOUNTS.client.email]);
  return pg;
}

/* answers like Neon Auth for the four addresses that auth.js uses, and remembers the Origin it received */
export function fakeNeonAuth() {
  const sessions = new Map(), seen = { origins: new Set(), signIns: 0 };
  const reply = (status, body, cookie) => new Response(JSON.stringify(body), { status, headers: cookie ? { 'Set-Cookie': cookie } : {} });
  async function fetch(url, { headers, body }) {
    seen.origins.add(headers.Origin);
    const path = new URL(url).pathname;
    const token = /session_token=([^;]+)/.exec(headers.Cookie || '')?.[1];
    if (path.endsWith('/sign-in/email')) {
      seen.signIns++;
      const { email, password } = JSON.parse(body);
      const a = Object.values(ACCOUNTS).find(x => x.email === email && x.password === password);
      if (!a) return reply(401, {});
      const t = randomBytes(24).toString('hex');
      sessions.set(t, a.id);
      return reply(200, {}, `__Secure-neon-auth.session_token=${t}; Path=/; HttpOnly; Secure`);
    }
    if (path.endsWith('/get-session')) return reply(200, sessions.has(token) ? { user: { id: sessions.get(token) } } : null);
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
    authUrl: 'https://auth.example.test/neondb/auth', secret: randomBytes(32).toString('hex'), limits, fetch: neon.fetch,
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
  return { call, origin, port: at, neon, proxySecret, close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }) };
}

/* the next Sunday that is at least two days away, so opening hours are 09:00-19:00 whenever the tests run */
export function nextSunday(weeks = 0) {
  const d = new Date(Date.now() + 2 * 864e5);
  while (d.getUTCDay() !== 0) d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCDate(d.getUTCDate() + 7 * weeks);
  return d.toISOString().slice(0, 10);
}
