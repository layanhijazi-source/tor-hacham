/* The public part: asks for the access code, serves the page and passes /api/ requests on to the backend.
   The browser talks to one address only, so the sign-in cookies stay SameSite=Strict and no other site is allowed in. */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createGate, createLimiter, gatePage } from './gate.js';

const PAGE = new URL('./index.html', import.meta.url);
const MAX_BODY = 10_000;

class BadRequest extends Error {}

export function createFrontend({ backend, proxySecret, code, origin, origins, hosted, attemptsPerMinute = 5, timeoutMs = 9000 }) {
  const gate = code ? createGate({ code, secret: proxySecret, secure: hosted }) : null;
  const attempts = createLimiter(attemptsPerMinute);
  const ORIGINS = new Set(origins);
  const HOSTS = new Set(origins.map(o => new URL(o).host));

  const SAFE = {
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    ...(hosted && { 'Strict-Transport-Security': 'max-age=31536000' }),
  };

  function json(res, status, body) {
    res.writeHead(status, { ...SAFE, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  function html(res, status, text, csp, headers) {
    res.writeHead(status, {
      ...SAFE, 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': ["default-src 'none'", ...csp, "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"].join('; '),
      ...headers,
    });
    res.end(text);
  }

  /* with no-referrer the browser would send "Origin: null" for this form, and the check in handle() would refuse it */
  const askForCode = (res, status, problem) => html(res, status, gatePage(problem), ["style-src 'unsafe-inline'"], { 'Referrer-Policy': 'same-origin' });

  /* behind Railway every connection comes from its proxy, which puts the visitor's address in X-Real-IP.
     Locally that header could be written by anyone, so it is ignored */
  const client = req => (hosted && req.headers['x-real-ip']) || req.socket.remoteAddress || 'unknown';

  /* the flag tells index.html to book through the server; without it the page stays a browser-only demo.
     Only the scripts marked here may run in the page */
  async function page(res) {
    const text = await readFile(PAGE, 'utf8');
    const mark = '<meta charset="utf-8">';
    if (!text.includes(mark)) throw new Error('index.html: charset line not found');
    const nonce = randomBytes(16).toString('base64');
    html(res, 200, text.replace(mark, mark + '<script>window.TOR_API=true</script>').replaceAll('<script>', `<script nonce="${nonce}">`), [
      `script-src 'nonce-${nonce}'`, "connect-src 'self'", "img-src 'self' data:",
      "style-src 'unsafe-inline' https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com',
    ]);
  }

  async function readBody(req) {
    if (Number(req.headers['content-length']) > MAX_BODY) throw new BadRequest('body too large');
    const parts = [];
    let size = 0;
    for await (const p of req) {
      size += p.length;
      if (size > MAX_BODY) throw new BadRequest('body too large');
      parts.push(p);
    }
    return Buffer.concat(parts);
  }

  async function enter(req, res) {
    const who = client(req);
    if (!attempts.take(who)) return askForCode(res, 429, 'many');
    if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type'] || '')) throw new BadRequest('form only');
    const given = new URLSearchParams((await readBody(req)).toString('utf8')).get('code');
    if (!gate.accepts(given)) return askForCode(res, 401, 'wrong');
    attempts.giveBack(who);                  // only wrong codes count, so people who share one network do not block each other
    res.writeHead(303, { ...SAFE, Location: '/', 'Set-Cookie': gate.cookie() });
    res.end();
  }

  /* Only the headers listed here pass, in both directions. The access cookie stays here. */
  async function forward(req, res, path) {
    const body = await readBody(req);
    const signedIn = (req.headers.cookie || '').split(';').map(c => c.trim()).filter(c => /^tor_(owner|customer)=/.test(c)).join('; ');
    const headers = {
      Host: req.headers.host, 'X-Real-IP': client(req), 'X-Proxy-Secret': proxySecret, 'Content-Length': body.length,
      ...(req.headers['content-type'] && { 'Content-Type': req.headers['content-type'] }),
      ...(req.headers.origin && { Origin: req.headers.origin }),
      ...(signedIn && { Cookie: signedIn }),
    };
    const { status, type, cookies, data } = await new Promise((resolve, reject) => {
      const q = http.request(backend + path, { method: req.method, headers, signal: AbortSignal.timeout(timeoutMs) }, r => {
        const parts = [];
        r.on('data', p => parts.push(p));
        r.on('error', reject);
        r.on('end', () => resolve({ status: r.statusCode, type: r.headers['content-type'], cookies: r.headers['set-cookie'], data: Buffer.concat(parts) }));
      });
      q.on('error', reject);
      q.end(body);
    });
    res.writeHead(status, { ...SAFE, 'Content-Type': type || 'application/json; charset=utf-8', ...(cookies && { 'Set-Cookie': cookies }) });
    res.end(data);
  }

  async function handle(req, res) {
    /* Railway checks this address under its own host name. It says only that the service is up */
    if (req.method === 'GET' && req.url === '/healthz') return json(res, 200, { ok: true });

    /* blocks other websites open in the same browser from using this server */
    if (!HOSTS.has(req.headers.host)) return json(res, 403, { error: 'forbidden' });
    if (req.headers.origin && !ORIGINS.has(req.headers.origin)) return json(res, 403, { error: 'forbidden' });

    let url;
    try { url = new URL(req.url, origin); } catch { throw new BadRequest('invalid address'); }
    const route = req.method + ' ' + url.pathname;

    if (gate && route === 'POST /access') return enter(req, res);
    /* everything below this line needs the code */
    if (gate && !gate.isOpen(req)) {
      return url.pathname.startsWith('/api/') ? json(res, 401, { error: 'no_access' }) : askForCode(res, 401);
    }
    if (route === 'GET /' || route === 'GET /index.html') return page(res);
    if (url.pathname.startsWith('/api/')) return forward(req, res, url.pathname + url.search);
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
