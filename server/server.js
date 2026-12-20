/* Local demo server. It serves the app, saves bookings in Neon and protects the management actions.
   Customers do not sign in yet, so it listens on this computer only (127.0.0.1) and must not be deployed as is. */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { db, AUTH_URL, PORT, assertDevBranch } from './config.js';
import { listSlots, createBooking, BadRequest } from './booking.js';
import { getHours, getCalendar, cancelAppointment, addBlock, removeBlock, setHours } from './admin.js';
import { createAuth } from './auth.js';

const auth = createAuth({ authUrl: AUTH_URL, origin: `http://localhost:${PORT}`, db });
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const ORIGINS = new Set([...HOSTS].map(h => 'http://' + h));

function json(res, status, body, cookie) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    ...(cookie && { 'Set-Cookie': cookie }),
  });
  res.end(JSON.stringify(body));
}

/* the flag tells index.html to book through this server; without it the page stays a browser-only demo */
async function page(res) {
  const html = await readFile(fileURLToPath(new URL('../tor-hacham/index.html', import.meta.url)), 'utf8');
  const mark = '<meta charset="utf-8">';
  if (!html.includes(mark)) throw new Error('index.html: charset line not found');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
  });
  res.end(html.replace(mark, mark + '<script>window.TOR_API=true</script>'));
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
  /* blocks other websites open in the same browser from using this server */
  if (!HOSTS.has(req.headers.host)) return json(res, 403, { error: 'forbidden' });
  if (req.headers.origin && !ORIGINS.has(req.headers.origin)) return json(res, 403, { error: 'forbidden' });

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const route = req.method + ' ' + url.pathname;

  /* every management address goes through this one check, including ones added later */
  if (url.pathname.startsWith('/api/admin/')) {
    const who = await auth.owner(req);
    if (who.status !== 200) return json(res, who.status, { error: who.status === 403 ? 'not_owner' : 'signed_out' });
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
      const r = await createBooking(db, await readJson(req));
      if (r.taken) return json(res, 409, { error: 'taken' });
      console.log(`תור ${r.id} ${r.repeated ? 'כבר היה שמור' : 'נשמר'}`);
      return json(res, r.repeated ? 200 : 201, { id: r.id });
    }
    case 'GET /api/auth/session': {
      const who = await auth.owner(req);
      return json(res, 200, { owner: who.owner || null });
    }
    case 'POST /api/auth/sign-in': {
      const r = await auth.signIn(await readJson(req));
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

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    if (e instanceof BadRequest) return json(res, 400, { error: e.message });
    console.error('שגיאה:', e.code || e.name || '', e.message);
    if (res.headersSent) return res.end();
    json(res, 503, { error: 'unavailable' });
  });
});
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `פורט ${PORT} תפוס. אולי השרת כבר פועל בחלון אחר.` : e.message);
  process.exit(1);
});

try { await assertDevBranch(); }
catch (e) { console.error('אין חיבור ל-Neon, ולכן השרת לא הופעל:', e.code || '', e.message); process.exit(1); }
server.listen(PORT, '127.0.0.1', () => {
  console.log('החיבור ל-Neon תקין, ענף dev.');
  console.log(`האפליקציה: http://localhost:${PORT}`);
});
