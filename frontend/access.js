/* The access code: a hosted site opens only for people who received the code (PRD). One shared code, set in ACCESS_CODE.
   After a correct code the browser keeps a signed cookie for a week. Changing the code closes the site for everyone. */
import { createHash, createHmac, scryptSync, timingSafeEqual } from 'node:crypto';

const COOKIE = 'tor_access';
const WEEK = 7 * 24 * 60 * 60;
export const MIN_CODE = 8;

const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export function createAccess({ code, secure, max = 5, windowMs = 60_000, now = Date.now }) {
  const key = scryptSync(code, 'tor-hacham-access', 32);
  const sign = until => createHmac('sha256', key).update('access:' + until).digest('base64url');

  /* wrong guesses are counted per address, before the code is checked, so many at once do not help */
  const tries = new Map();
  function allowed(who) {
    const t = now();
    if (tries.size >= 5000) for (const [k, v] of tries) if (v.until <= t) tries.delete(k);
    let e = tries.get(who);
    if (!e || e.until <= t) {
      if (!e && tries.size >= 5000) tries.delete(tries.keys().next().value);   // never grows without a limit
      e = { count: 0, until: t + windowMs };
      tries.set(who, e);
    }
    return ++e.count <= max;
  }

  return {
    has(req) {
      for (const part of (req.headers.cookie || '').split(';')) {
        const [, until, mac] = /^\s*tor_access=(\d{1,12})\.([\w-]{43})\s*$/.exec(part) || [];
        if (mac && same(mac, sign(until)) && Number(until) * 1000 > now()) return true;
      }
      return false;
    },
    /* -> {status: 200, cookie} | {status: 401} | {status: 429} */
    enter(given, who) {
      if (!allowed(who)) return { status: 429 };
      if (!same(given.trim(), code)) return { status: 401 };
      tries.delete(who);
      const until = Math.floor(now() / 1000) + WEEK;
      /* Lax, so that a link to the site from a message still works. It gives no permission to manage anything */
      return { status: 200, cookie: `${COOKIE}=${until}.${sign(until)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${WEEK}${secure ? '; Secure' : ''}` };
    },
  };
}

const MESSAGE = { 401: 'הקוד לא נכון. אפשר לנסות שוב.', 429: 'היו יותר מדי ניסיונות. אפשר לנסות שוב בעוד דקה.' };

/* only fixed text here: nothing the visitor typed is shown back. No scripts */
export function accessPage(status) {
  const msg = MESSAGE[status];
  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${msg ? 'שגיאה: ' : ''}קוד גישה · תור חכם</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:#F8F1E7;color:#2B1B1E;font:16px/1.55 'Rubik','Segoe UI',system-ui,sans-serif}
main{width:100%;max-width:400px;background:#EDE0CD;border-radius:18px;padding:28px 24px;box-shadow:0 10px 30px -14px rgba(63,15,29,.35)}
h1{margin:0 0 8px;color:#5C1B2D;font:700 28px/1.2 'Frank Ruhl Libre','David Libre',serif}
p{margin:0 0 16px}
label{display:block;font-weight:600;margin-bottom:6px}
input{width:100%;font:inherit;padding:12px;border:1px solid #9C7F70;border-radius:12px;background:#FFFBF5;color:inherit}
button{width:100%;margin-top:14px;padding:12px;border:0;border-radius:999px;background:#5C1B2D;color:#FFFBF5;font:600 16px 'Rubik','Segoe UI',system-ui,sans-serif;cursor:pointer}
:focus-visible{outline:3px solid #5C1B2D;outline-offset:2px;box-shadow:0 0 0 2px #FFFBF5}
.err{margin:8px 0 0;color:#5C1B2D;font-weight:600}
.note{margin:18px 0 0;font-size:14px;color:#684C52}
</style>
<main>
<h1>תור חכם</h1>
<p>האתר פתוח רק למי שקיבלה קוד גישה.</p>
<form method="post" action="/access">
<label for="code">קוד גישה</label>
<input id="code" name="code" type="password" dir="ltr" autocomplete="current-password" maxlength="200" required autofocus${msg ? ' aria-invalid="true" aria-describedby="err"' : ''}>
${msg ? `<p class="err" id="err" role="alert">${msg}</p>` : ''}
<button>כניסה</button>
</form>
<p class="note">פרויקט לימודי. סביבת הדגמה בלבד, כל הנתונים פיקטיביים.</p>
</main>
</html>`;
}
