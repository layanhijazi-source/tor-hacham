/* Settings of the public part, from frontend/.env or from the hosting service.
   readConfig() has no side effects, so the tests can call it with any settings. */
import { randomBytes } from 'node:crypto';

export class ConfigError extends Error {}

/* the public https address, when hosted. Railway sets RAILWAY_PUBLIC_DOMAIN by itself */
function publicOrigin(env) {
  const raw = env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN);
  if (!raw) {
    if (env.RAILWAY_ENVIRONMENT_ID) throw new ConfigError('לשירות frontend ב-Railway אין עדיין כתובת ציבורית. יש ליצור אותה (Generate Domain) ולהפעיל שוב.');
    return null;
  }
  let u;
  try { u = new URL(raw); } catch { throw new ConfigError('PUBLIC_URL אינה כתובת תקינה.'); }
  if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash || u.username) {
    throw new ConfigError('PUBLIC_URL צריכה להיות כתובת https בלי נתיב, למשל https://example.com');
  }
  return u.origin;
}

export function readConfig(env) {
  const port = Number(env.PORT) || 8770;
  const origin = publicOrigin(env);
  const hosted = origin !== null;

  let backend;
  try { backend = new URL(env.BACKEND_URL || (hosted ? '' : 'http://127.0.0.1:8771')); }
  catch { throw new ConfigError('חסרה כתובת תקינה ב-BACKEND_URL.'); }
  if (backend.protocol !== 'http:' || backend.pathname !== '/' || backend.search || backend.username) throw new ConfigError('BACKEND_URL צריכה להיות כתובת http בלי נתיב.');
  /* plain http is fine only inside this computer or inside Railway's private network */
  const inside = hosted ? backend.hostname.endsWith('.railway.internal') : ['127.0.0.1', 'localhost'].includes(backend.hostname);
  if (!inside) throw new ConfigError('BACKEND_URL צריכה להיות הכתובת הפנימית של ה-backend.');

  if (hosted && !env.ACCESS_CODE) throw new ConfigError('באתר מתארח חובה להגדיר ACCESS_CODE.');
  if (env.ACCESS_CODE && env.ACCESS_CODE.trim().length < 10) throw new ConfigError('ACCESS_CODE צריך להיות באורך 10 תווים לפחות.');
  if (hosted && !env.PROXY_SECRET) throw new ConfigError('באתר מתארח חובה להגדיר PROXY_SECRET, אותו ערך כמו ב-backend.');
  if (env.PROXY_SECRET && env.PROXY_SECRET.length < 32) throw new ConfigError('PROXY_SECRET צריך להיות באורך 32 תווים לפחות.');

  return {
    port, hosted,
    backend: backend.origin,
    code: env.ACCESS_CODE ? env.ACCESS_CODE.trim() : null,
    proxySecret: env.PROXY_SECRET || randomBytes(32).toString('hex'),
    origin: origin || `http://localhost:${port}`,
    origins: hosted ? [origin] : [`http://localhost:${port}`, `http://127.0.0.1:${port}`],
    listenOn: hosted ? '::' : '127.0.0.1',
  };
}
