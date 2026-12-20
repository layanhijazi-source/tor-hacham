/* Settings from backend/.env or from the hosting service, and the check that keeps this server on one chosen Neon branch.
   readConfig() has no side effects, so the tests can call it with any settings. */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';

const DEV_BRANCH = 'br-silent-lab-bhkqxvwm';   // branch "dev" of the Neon project "my tor", used when running locally
const FRONTEND_PORT = 8770;                    // the local port of frontend/

export class ConfigError extends Error {}

const endpoint = u => u.hostname.split('.')[0].replace(/-pooler$/, '');

function address(env, name) {
  try { return new URL(env[name]); }
  catch { throw new ConfigError(`חסרה כתובת תקינה ב-${name}. ראו backend/.env.example.`); }
}

/* the public https address of the frontend, when hosted. The backend has no public address of its own */
function publicOrigin(env) {
  const raw = env.PUBLIC_URL;
  if (!raw) {
    if (env.RAILWAY_ENVIRONMENT_ID) throw new ConfigError('ב-Railway חובה להגדיר PUBLIC_URL, הכתובת הציבורית של השירות frontend.');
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
  const dbUrl = address(env, 'DATABASE_URL');
  const authUrl = address(env, 'NEON_AUTH_URL');
  if (!/^postgres(ql)?:$/.test(dbUrl.protocol) || !dbUrl.username || dbUrl.pathname.length < 2) throw new ConfigError('DATABASE_URL אינה כתובת Postgres מלאה. יש להעתיק אותה מ-Connect ב-Neon.');
  if (authUrl.protocol !== 'https:' || !authUrl.hostname.endsWith('.neon.tech')) throw new ConfigError('NEON_AUTH_URL אינה כתובת של Neon Auth.');
  if (endpoint(dbUrl) !== endpoint(authUrl)) throw new ConfigError('DATABASE_URL ו-NEON_AUTH_URL שייכות לענפים שונים. שתיהן צריכות להיות של אותו ענף.');

  const port = Number(env.PORT) || 8771;
  const origin = publicOrigin(env);
  const hosted = origin !== null;

  /* a hosted server never guesses: the branch and the secret must be chosen explicitly */
  if (hosted && !env.NEON_BRANCH_ID) throw new ConfigError('בשרת מתארח חובה להגדיר NEON_BRANCH_ID, המזהה של ענף ההדגמה ב-Neon.');
  const branch = env.NEON_BRANCH_ID || DEV_BRANCH;
  if (!/^br-[a-z0-9-]{3,60}$/.test(branch)) throw new ConfigError('NEON_BRANCH_ID אינו מזהה ענף תקין (br-...).');
  if (hosted && !env.APP_SECRET) throw new ConfigError('בשרת מתארח חובה להגדיר APP_SECRET.');
  if (env.APP_SECRET && env.APP_SECRET.length < 32) throw new ConfigError('APP_SECRET צריך להיות באורך 32 תווים לפחות.');
  if (hosted && (env.PROXY_SECRET || '').length < 32) throw new ConfigError('בשרת מתארח חובה להגדיר PROXY_SECRET של 32 תווים לפחות, אותו ערך כמו ב-frontend.');

  return {
    port, hosted, branch,
    dbUrl: dbUrl.href,
    authUrl: authUrl.href.replace(/\/+$/, ''),
    /* the address in the browser, which is the frontend's */
    origin: origin || `http://localhost:${FRONTEND_PORT}`,
    origins: hosted ? [origin] : [`http://localhost:${FRONTEND_PORT}`, `http://127.0.0.1:${FRONTEND_PORT}`],
    /* Railway's private network can use IPv6, and '::' accepts both */
    listenOn: hosted ? '::' : '127.0.0.1',
    proxySecret: env.PROXY_SECRET || null,
    /* locally a new secret on every start is enough; it only means that older cancellation keys stop working */
    secret: env.APP_SECRET || randomBytes(32).toString('hex'),
  };
}

/* used by server.js and create-user.js: reads backend/.env if there is one, and stops with a clear message */
export function loadConfig() {
  try { process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url))); } catch { /* missing settings are reported below */ }
  try { return readConfig(process.env); }
  catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(e.message);
    return process.exit(1);
  }
}

/* Neon's driver works over HTTPS, so it also works on networks that block the Postgres port (5432) */
export function connect(dbUrl) {
  const sql = neon(dbUrl, { fullResults: true });
  return { query: (text, params = []) => sql.query(text, params, { fetchOptions: { signal: AbortSignal.timeout(8000) } }) };
}

/* asks the database itself which branch it is, so a wrong address cannot reach another branch */
export async function assertBranch(db, branch) {
  const { rows } = await db.query("SELECT current_setting('neon.branch_id', true) AS branch");
  if (rows[0].branch !== branch) throw new ConfigError('כתובת מסד הנתונים אינה של הענף שהוגדר. השרת לא הופעל.');
}
