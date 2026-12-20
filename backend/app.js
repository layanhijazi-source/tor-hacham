/* The request handler of the API: customer accounts and bookings, and the owner's management actions. The page itself is in frontend/.
   It receives the database and the sign-in service from outside, so the tests run it without Neon. */
import { listSlots, createBooking, cancelOwnBooking, BadRequest } from './booking.js';
import { getHours, getCalendar, cancelAppointment, addBlock, removeBlock, setHours } from './admin.js';
import { findCustomer, createCustomer, listBookings, deleteCustomer } from './customers.js';
import { createAuth } from './auth.js';
import { createLimiter, sameText } from './guard.js';

/* requests per minute from one address */
const LIMITS = { api: 120, write: 10, signIn: 5, customerSignIn: 5, signUp: 10 };

/* only for a signed-in customer, and counted as writes */
const CUSTOMER_ONLY = new Set(['POST /api/bookings', 'POST /api/bookings/cancel', 'POST /api/customer/profile', 'POST /api/customer/delete']);

export function createApp({ db, authUrl, origin, origins, hosted, proxySecret, limits = {}, fetch }) {
  const max = { ...LIMITS, ...limits };
  const anyCall = createLimiter(max.api), writes = createLimiter(max.write);
  const auth = createAuth({
    authUrl, origin, db, secure: hosted, attempts: createLimiter(max.signIn),
    customerAttempts: createLimiter(max.customerSignIn), signUps: createLimiter(max.signUp), ...(fetch && { fetch }),
  });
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

  /* the frontend passes on the visitor's address in X-Real-IP, and handle() has already checked that it was the frontend.
     Locally that header could be written by anyone, so it is ignored */
  const client = req => (hosted && req.headers['x-real-ip']) || req.socket.remoteAddress || 'unknown';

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

  /* what the page shows about a signed-in customer. Without a profile she cannot book yet */
  async function mine(user) {
    if (!user) return { user: null, profile: null, bookings: [] };
    const profile = await findCustomer(db, user.id);
    return { user: { name: user.name, email: user.email }, profile, bookings: profile ? await listBookings(db, profile.id) : [] };
  }
  async function answerSignIn(res, r) {
    if (r.status === 202) return json(res, 202, { created: true });
    return r.status === 200 ? json(res, 200, await mine(r.user), r.cookie) : json(res, r.status, { error: r.error });
  }

  /* Reached only with a signed-in customer, see handle(). She is known only from her session:
     no id, name or phone of a customer is accepted from the request */
  async function customer(route, user, req, res) {
    if (route === 'POST /api/customer/profile') {
      const c = await createCustomer(db, user.id, await readJson(req));
      return c ? json(res, 200, await mine(user)) : json(res, 409, { error: 'phone_taken' });
    }
    const me = await findCustomer(db, user.id);
    const body = await readJson(req);
    if (!me) return json(res, 409, { error: 'no_profile' });
    switch (route) {
      case 'POST /api/bookings': {
        const r = await createBooking(db, me.id, body);
        if (r.taken) return json(res, 409, { error: 'taken' });
        if (r.full) return json(res, 409, { error: 'limit' });
        console.log(`תור ${r.id} ${r.repeated ? 'כבר היה שמור' : 'נשמר'}`);
        return json(res, r.repeated ? 200 : 201, { id: r.id });
      }
      case 'POST /api/bookings/cancel': {
        if (!Number.isSafeInteger(body.id) || body.id < 1) throw new BadRequest('invalid id');
        const r = await cancelOwnBooking(db, me.id, body.id);
        return r === 'cancelled' ? json(res, 200, { ok: true })
          : r === 'started' ? json(res, 409, { error: 'started' }) : json(res, 404, { error: 'not found' });
      }
      case 'POST /api/customer/delete':
        return await deleteCustomer(db, me.id) ? json(res, 200, { ok: true }) : json(res, 409, { error: 'started' });
    }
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

    /* when hosted, only the frontend may call: it is the one that checks the access code */
    if (hosted && !sameText(req.headers['x-proxy-secret'], proxySecret)) return json(res, 403, { error: 'forbidden' });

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
      const o = await auth.owner.of(req);
      if (o.status !== 200) return json(res, o.status, { error: o.status === 403 ? 'not_owner' : 'signed_out' });
      return admin(route, req, res, url);
    }
    if (CUSTOMER_ONLY.has(route)) {
      if (!writes.take(who)) return tooMany(res);
      const user = await auth.customer.of(req);
      return user ? customer(route, user, req, res) : json(res, 401, { error: 'signed_out' });
    }
    switch (route) {
      case 'GET /api/hours': return json(res, 200, { hours: await getHours(db) });
      case 'GET /api/slots': {
        const q = url.searchParams;
        return json(res, 200, { days: await listSlots(db, { service: q.get('service'), from: q.get('from'), days: q.get('days') }) });
      }
      case 'GET /api/customer/session': return json(res, 200, await mine(await auth.customer.of(req)));
      case 'POST /api/customer/sign-in': return answerSignIn(res, await auth.customer.signIn(await readJson(req), who));
      case 'POST /api/customer/sign-up': return answerSignIn(res, await auth.customer.signUp(await readJson(req), who));
      case 'POST /api/customer/sign-out': {
        await readJson(req);
        const r = await auth.customer.signOut(req);
        return json(res, 200, { ended: r.ended }, r.cookie);
      }
      case 'GET /api/auth/session': {
        const o = await auth.owner.of(req);
        return json(res, 200, { owner: o.owner || null });
      }
      case 'POST /api/auth/sign-in': {
        const r = await auth.owner.signIn(await readJson(req), who);
        return r.status === 200 ? json(res, 200, { owner: r.owner }, r.cookie) : json(res, r.status, { error: r.error });
      }
      case 'POST /api/auth/sign-out': {
        await readJson(req);
        const r = await auth.owner.signOut(req);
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
