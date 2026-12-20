/* The frontend service: serves index.html and passes /api/* on to the backend service.
   Visitors see one address only, so the owner's cookie and the page's rules ("connect-src 'self'") keep working.
   Without BACKEND_URL the page stays a browser-only demo. No packages are needed. */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createAccess, accessPage, MIN_CODE } from './access.js';

const PAGE = fileURLToPath(new URL('./index.html', import.meta.url));

/* headers that belong to one connection and must not be passed on */
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'content-length']);
/* the backend accepts JSON bodies of up to 10,000 bytes */
const MAX_BODY = 16_384;
class TooLarge extends Error {}
const pass = headers => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k.toLowerCase())));

export function createFrontend({ backendUrl, origin, origins, hosted, accessCode = null, timeoutMs = 15_000 }) {
  if (hosted && !accessCode) throw new Error('a hosted site needs an access code');
  const access = accessCode ? createAccess({ code: accessCode, secure: hosted }) : null;
  const backend = backendUrl ? new URL(backendUrl) : null;
  const HOSTS = new Set(origins.map(o => new URL(o).host));

  const SAFE = {
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    ...(hosted && { 'Strict-Transport-Security': 'max-age=31536000' }),
  };
  function json(res, status, body) {
    res.writeHead(status, { ...SAFE, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  /* behind Railway every connection comes from its proxy, which puts the visitor's address in X-Real-IP.
     Locally that header could be written by anyone, so the real connection address is sent instead */
  const client = req => (hosted && req.headers['x-real-ip']) || req.socket.remoteAddress || 'unknown';

  /* the flag tells index.html to book through the backend. Only the scripts marked here may run in the page */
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
    const flag = backend ? '<script>window.TOR_API=true</script>' : '';
    res.end(html.replace(mark, mark + flag).replaceAll('<script>', `<script nonce="${nonce}">`));
  }

  /* 'same-origin' and not 'no-referrer', because with the latter browsers send "Origin: null" with the form */
  function askForCode(res, status) {
    res.writeHead(status, {
      ...SAFE, 'Referrer-Policy': 'same-origin', 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(accessPage(status));
  }
  async function enter(req, res) {
    if (req.headers.origin && !origins.includes(req.headers.origin)) return json(res, 403, { error: 'forbidden' });
    let data;
    try { data = await body(req); } catch (e) { if (e instanceof TooLarge) return json(res, 413, { error: 'body too large' }); throw e; }
    const r = access.enter(new URLSearchParams(data.toString('utf8')).get('code') || '', client(req));
    if (r.status !== 200) return askForCode(res, r.status);
    res.writeHead(303, { ...SAFE, Location: '/', 'Set-Cookie': r.cookie });
    res.end();
  }

  /* The whole body is read first and sent on with its exact length. Passing a stream on as it arrives could let
     a body of a GET carry a second, hidden request to the backend (request smuggling) */
  async function body(req) {
    const parts = [];
    let size = 0;
    for await (const p of req) {
      size += p.length;
      if (size > MAX_BODY) throw new TooLarge();
      parts.push(p);
    }
    return Buffer.concat(parts);
  }

  /* the visitor's Host and Origin go on unchanged: the backend checks them itself */
  async function proxy(req, res, path) {
    const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] || 0) > 0;
    if (hasBody && (req.method === 'GET' || req.method === 'HEAD')) return json(res, 400, { error: 'invalid request' });
    let data;
    try { data = await body(req); } catch (e) { if (e instanceof TooLarge) return json(res, 413, { error: 'body too large' }); throw e; }
    const q = http.request({
      protocol: backend.protocol, hostname: backend.hostname.replace(/^\[|\]$/g, ''), port: backend.port,
      method: req.method, path, timeout: timeoutMs,
      headers: { ...pass(req.headers), 'content-length': data.length, 'x-real-ip': client(req) },
    }, r => {
      res.writeHead(r.statusCode, pass(r.headers));
      r.pipe(res);
    });
    q.on('timeout', () => q.destroy(new Error('backend timeout')));
    q.on('error', e => {
      console.error('השרת האחורי לא ענה:', e.code || '', e.message);
      if (!res.headersSent) json(res, 503, { error: 'unavailable' }); else res.destroy();
    });
    q.end(data);
  }

  async function handle(req, res) {
    /* Railway checks this address under its own host name. It says only that the frontend is up */
    if (req.method === 'GET' && req.url === '/healthz') return json(res, 200, { ok: true });

    /* blocks other websites open in the same browser from using this address */
    if (!HOSTS.has(req.headers.host)) return json(res, 403, { error: 'forbidden' });

    let url;
    try { url = new URL(req.url, origin); } catch { return json(res, 400, { error: 'invalid address' }); }
    if (url.origin !== new URL(origin).origin) return json(res, 400, { error: 'invalid address' });

    /* everything below, the API included, is only for those who entered the code */
    if (access) {
      if (req.method === 'POST' && url.pathname === '/access') return enter(req, res);
      if (!access.has(req)) {
        if (url.pathname.startsWith('/api/')) return json(res, 401, { error: 'access' });
        return req.method === 'GET' ? askForCode(res, 200) : json(res, 401, { error: 'access' });
      }
    }

    /* the normalised path is passed on, so "/api/../x" never reaches the backend as something else */
    if (url.pathname.startsWith('/api/')) {
      return backend ? proxy(req, res, url.pathname + url.search) : json(res, 404, { error: 'not found' });
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return page(res);
    return json(res, 404, { error: 'not found' });
  }

  return (req, res) => {
    handle(req, res).catch(e => {
      console.error('שגיאה:', e.code || e.name || '', e.message);
      if (res.headersSent) return res.end();
      json(res, 503, { error: 'unavailable' });
    });
  };
}

/* Settings from frontend/.env or from Railway. Locally: this computer only, port 8770 */
export function readFrontendConfig(env) {
  const port = Number(env.PORT) || 8770;
  const raw = env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN);
  if (!raw && env.RAILWAY_ENVIRONMENT_ID) throw new Error('לשירות frontend ב-Railway אין עדיין כתובת ציבורית. יש ליצור אותה (Generate Domain).');
  let backendUrl = null;
  if (env.BACKEND_URL) {
    let b;
    try { b = new URL(env.BACKEND_URL); } catch { throw new Error('BACKEND_URL אינה כתובת תקינה.'); }
    if (!/^https?:$/.test(b.protocol) || b.pathname !== '/' || b.search || b.username) throw new Error('BACKEND_URL צריכה להיות כתובת בלי נתיב, למשל http://backend.railway.internal:8080');
    backendUrl = b.href;
  }
  /* a public site never opens without a code; locally it is optional */
  const accessCode = (env.ACCESS_CODE || '').trim() || null;
  if (raw && !accessCode) throw new Error('בשרת מתארח חובה להגדיר ACCESS_CODE, קוד הגישה לאתר.');
  if (accessCode && accessCode.length < MIN_CODE) throw new Error(`ACCESS_CODE צריך להיות באורך ${MIN_CODE} תווים לפחות.`);
  if (raw) {
    let u;
    try { u = new URL(raw); } catch { throw new Error('PUBLIC_URL אינה כתובת תקינה.'); }
    if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash || u.username) throw new Error('PUBLIC_URL צריכה להיות כתובת https בלי נתיב.');
    return { port, hosted: true, backendUrl, accessCode, origin: u.origin, origins: [u.origin], listenOn: '::' };
  }
  const origin = `http://localhost:${port}`;
  return { port, hosted: false, backendUrl, accessCode, origin, origins: [origin, `http://127.0.0.1:${port}`], listenOn: '127.0.0.1' };
}
