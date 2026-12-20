/* Settings from server/.env, and the checks that keep this server on the dev branch */
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';

const DEV_BRANCH = 'br-silent-lab-bhkqxvwm';   // branch "dev" of the Neon project "my tor"

try { process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url))); } catch { /* reported below */ }

function stop(msg) { console.error(msg); process.exit(1); }
function parse(name) {
  try { return new URL(process.env[name]); }
  catch { return stop(`חסרה כתובת תקינה ב-${name} בקובץ server/.env. ראו server/.env.example.`); }
}
const endpoint = u => u.hostname.split('.')[0].replace(/-pooler$/, '');

const dbUrl = parse('DATABASE_URL');
const authUrl = parse('NEON_AUTH_URL');
if (authUrl.protocol !== 'https:' || !authUrl.hostname.endsWith('.neon.tech')) stop('NEON_AUTH_URL אינה כתובת של Neon Auth.');
if (endpoint(dbUrl) !== endpoint(authUrl)) stop('DATABASE_URL ו-NEON_AUTH_URL שייכות לענפים שונים. שתיהן צריכות להיות של dev.');

export const PORT = Number(process.env.PORT) || 8770;
export const AUTH_URL = authUrl.href.replace(/\/+$/, '');

/* Neon's driver works over HTTPS, so it also works on networks that block the Postgres port (5432) */
const sql = neon(dbUrl.href, { fullResults: true });
export const db = {
  query: (text, params = []) => sql.query(text, params, { fetchOptions: { signal: AbortSignal.timeout(8000) } }),
};

/* asks the database itself which branch it is, so a wrong address cannot reach production */
export async function assertDevBranch() {
  const { rows } = await db.query("SELECT current_setting('neon.branch_id', true) AS branch");
  if (rows[0].branch !== DEV_BRANCH) stop('הכתובת ב-server/.env אינה של ענף dev. השרת לא הופעל.');
}
