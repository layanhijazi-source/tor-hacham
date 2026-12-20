/* The request handler: serves the app, saves bookings and protects the management actions.
   It receives the database and the sign-in service from outside, so the tests run it without Neon. */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { listSlots, createBooking, cancelOwnBooking, BadRequest } from './booking.js';
import { getHours, getCalendar, cancelAppointment, addBlock, removeBlock, setHours } from './admin.js';
import { createAuth } from './auth.js';
import { createKeys, createLimiter } from './guard.js';

const PAGE = fileURLToPath(new URL('../tor-hacham/index.html', import.meta.url));

/* requests per minute from one address */
const LIMITS = { api: 120, write: 10, signIn: 5 };

export function createApp({ db, authUrl, origin, origins, hosted, secret, limits = {}, fetch }) {
  const max = { ...LIMITS, ...limits };
  const anyCall = createLimiter(max.api), writes = createLimiter(max.write);
  const auth = createAuth({ authUrl, origin, db, secure: hosted, attempts: createLimiter(max.signIn), ...(fetch && { fetch }) });
  const keys = createKeys(secret);
  const ORIGINS = new Set(origins);
  const HOSTS = new Set(origins.map(o => new URL(o).host));

  const SAFE = {
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    ...(hosted && { 'Strict-Transport-Security': 'max-age=31536000' }),
  };

  function json(res, status, body, cookie) {
    res.writeHead(status, { ...SAFE, 'Content-Type': 'application/json; charset=utf-8', ...(cookie && { 'Set-Cookie': cookie }) });
    res.end(JSON.stringify(body));
  }
  const tooMany = res => json(res, 429, { error: 'too_many' });

  /* behind Railway every connection comes from its proxy, which puts the visitor's address in X-Real-IP.
     Locally that header could be written by anyone, so it is ignored */
  const client = req => (hosted && req.headers['x-real-ip']) || req.socket.remoteAddress || 'unknown';

  /* the flag tells index.html to book through this server; without it the page stays a browser-only demo.
     Only the scripts marked here may run in the page */
  async function page(res) {
    const html = await readFile(PAGE, 'utf8');
    const mark = '<meta charset="utf-8">';
    if (!html.includes(mark)) throw new Error('index.html: charset line not found');
    const nonce = randomBytes(16).toString('base64');
    res.writeHead(200, {
      ...SAFE, 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': [
        "default-src 'none'", `script-src 'nonce-${nonce}'`, "connect-src 'self'", "img-src 'self' data:",
        "style-src 'unsafe-inline' https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com',
        "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
      ].join('; '),
    });
    res.end(html.replace(mark, mark + '<script>window.TOR_API=true</script>').replaceAll('<script>', `<script nonce="${nonce}">`));
  }

  async function readJson(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new BadRequest('JSON only');
    const parts = [];
    let size = 0;
    for await (const p of req) {
      size += p.length;
      if (size > 10_000) throw new BadRequest('body too large');
      parts.push(p);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new BadRequest('invalid JSON'); }
    if (!body || typeof body !== 'object') throw new BadRequest('invalid JSON');
    return body;
  }

  /* reached only with a confirmed owner, see handle() */
  async function admin(route, req, res, url) {
    const done = (ok, status, error) => ok ? json(res, 200, { ok: true }) : json(res, status, { error });
    switch (route) {
      case 'GET /api/admin/calendar':
        return json(res, 200, await getCalendar(db, { from: url.searchParams.get('from'), days: url.searchParams.get('days') }));
      case 'POST /api/admin/cancel': return done(await cancelAppointment(db, await readJson(req)), 404, 'not found');
      case 'POST /api/admin/block': return done(await addBlock(db, await readJson(req)), 409, 'busy');
      case 'POST /api/admin/unblock': return done(await removeBlock(db, await readJson(req)), 404, 'not found');
      case 'POST /api/admin/hours': await setHours(db, await readJson(req)); return done(true);
    }
    return json(res, 404, { error: 'not found' });
  }

  async function handle(req, res) {
    /* Railway checks this address under its own host name. It says only that the server is up */
    if (req.method === 'GET' && req.url === '/healthz') return json(res, 200, { ok: true });

    /* blocks other websites open in the same browser from using this server */
    if (!HOSTS.has(req.headers.host)) return json(res, 403, { error: 'forbidden' });
    if (req.headers.origin && !ORIGINS.has(req.headers.origin)) return json(res, 403, { error: 'forbidden' });

    let url;
    try { url = new URL(req.url, origin); } catch { throw new BadRequest('invalid address'); }
    const route = req.method + ' ' + url.pathname;
    const who = client(req);
    if (url.pathname.startsWith('/api/') && !anyCall.take(who)) return tooMany(res);

    /* every management address goes through this one check, including ones added later */
    if (url.pathname.startsWith('/api/admin/')) {
      const o = await auth.owner(req);
      if (o.status !== 200) return json(res, o.status, { error: o.status === 403 ? 'not_owner' : 'signed_out' });
      return admin(route, req, res, url);
    }
    switch (route) {
      case 'GET /': case 'GET /index.html': return page(res);
      case 'GET /api/hours': return json(res, 200, { hours: await getHours(db) });
      case 'GET /api/slots': {
        const q = url.searchParams;
        return json(res, 200, { days: await listSlots(db, { service: q.get('service'), from: q.get('from'), days: q.get('days') }) });
      }
      case 'POST /api/bookings': {
        if (!writes.take(who)) return tooMany(res);
        const r = await createBooking(db, await readJson(req));
        if (r.taken) return json(res, 409, { error: 'taken' });
        if (r.full) return json(res, 409, { error: 'limit' });
        console.log(`תור ${r.id} ${r.repeated ? 'כבר היה שמור' : 'נשמר'}`);
        /* a repeated request gets no key: it may come from someone else who chose the same demo customer */
        return r.repeated ? json(res, 200, { id: r.id }) : json(res, 201, { id: r.id, key: keys.sign(r.id) });
      }
      case 'POST /api/bookings/cancel': {
        if (!writes.take(who)) return tooMany(res);
        const { id, key } = await readJson(req);
        if (!Number.isSafeInteger(id) || id < 1) throw new BadRequest('invalid id');
        if (!keys.check(id, key)) return json(res, 403, { error: 'forbidden' });
        const r = await cancelOwnBooking(db, id);
        return r === 'cancelled' ? json(res, 200, { ok: true })
          : r === 'started' ? json(res, 409, { error: 'started' }) : json(res, 404, { error: 'not found' });
      }
      case 'GET /api/auth/session': {
        const o = await auth.owner(req);
        return json(res, 200, { owner: o.owner || null });
      }
      case 'POST /api/auth/sign-in': {
        const r = await auth.signIn(await readJson(req), who);
        return r.status === 200 ? json(res, 200, { owner: r.owner }, r.cookie) : json(res, r.status, { error: r.error });
      }
      case 'POST /api/auth/sign-out': {
        await readJson(req);
        const r = await auth.signOut(req);
        return json(res, 200, { ended: r.ended }, r.cookie);
      }
    }
    return json(res, 404, { error: 'not found' });
  }

  return (req, res) => {
    handle(req, res).catch(e => {
      if (e instanceof BadRequest) return json(res, 400, { error: e.message });
      console.error('שגיאה:', e.code || e.name || '', e.message);
      if (res.headersSent) return res.end();
      json(res, 503, { error: 'unavailable' });
    });
  };
}
