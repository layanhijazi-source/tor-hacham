/* The access code: only someone who received it can open the hosted demo. This is separate from the owner's sign-in. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const COOKIE = 'tor_access', DAYS = 7;

/* at most `max` attempts per key in each window. Kept in memory, so it resets when the service restarts */
export function createLimiter(max, windowMs = 60_000, now = Date.now) {
  const seen = new Map();
  return {
    take(key) {
      const t = now();
      if (seen.size >= 5000) for (const [k, v] of seen) if (v.until <= t) seen.delete(k);
      let e = seen.get(key);
      if (!e || e.until <= t) {
        if (!e && seen.size >= 5000) seen.delete(seen.keys().next().value);   // never grows without a limit
        e = { count: 0, until: t + windowMs };
        seen.set(key, e);
      }
      return ++e.count <= max;
    },
    giveBack(key) { const e = seen.get(key); if (e && e.count > 0) e.count--; },
  };
}

/* The cookie holds only an end date and a signature. The code is part of what is signed, so changing it
   in the settings closes every open visit. */
export function createGate({ code, secret, secure = false, now = Date.now }) {
  const digest = v => createHash('sha256').update(v).digest();
  const sign = until => createHmac('sha256', secret).update(`access:${until}:${code}`).digest('base64url');
  return {
    accepts: given => typeof given === 'string' && timingSafeEqual(digest(given.trim()), digest(code)),
    cookie() {
      const until = now() + DAYS * 864e5;
      /* Lax and not Strict: otherwise the code would be asked for again whenever the link is opened from an email */
      return `${COOKIE}=${until}.${sign(until)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${DAYS * 86400}${secure ? '; Secure' : ''}`;
    },
    isOpen(req) {
      for (const part of (req.headers.cookie || '').split(';')) {
        const m = /^\s*tor_access=(\d{13})\.([\w-]{43})\s*$/.exec(part);
        if (m && Number(m[1]) > now() && timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign(m[1])))) return true;
      }
      return false;
    },
  };
}

const MESSAGES = {
  wrong: 'הקוד אינו נכון. אפשר לנסות שוב.',
  many: 'יותר מדי ניסיונות. יש להמתין דקה ולנסות שוב.',
};

/* `problem` is a key of MESSAGES, never text from the visitor */
export function gatePage(problem) {
  const text = MESSAGES[problem];
  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text ? 'שגיאה: ' : ''}כניסה להדגמה | תור חכם</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#F8F1E7;color:#2B1B1E;font:17px/1.6 'Segoe UI',system-ui,sans-serif}
  main{width:100%;max-width:400px;padding:28px;background:#FFFBF5;border:1px solid #DCC9B1;border-radius:18px}
  h1{margin:0 0 8px;color:#5C1B2D;font-size:28px;line-height:1.2}
  label{display:block;margin:18px 0 6px;font-weight:600}
  input,button{width:100%;min-height:48px;font:inherit;border-radius:12px}
  input{padding:0 14px;border:1px solid #9C7F70;background:#fff;color:inherit}
  button{margin-top:14px;border:0;background:#5C1B2D;color:#FFFBF5;font-weight:600;cursor:pointer}
  button:hover{background:#3F0F1D}
  :focus-visible{outline:3px solid #5C1B2D;outline-offset:3px}
  .err{margin:10px 0 0;color:#8A1C1C;font-weight:600}
</style>
</head>
<body>
<main>
  <h1>תור חכם</h1>
  <p>סביבת הדגמה של פרויקט לימודי. כל הנתונים פיקטיביים.</p>
  <form method="post" action="/access">
    <label for="code">קוד גישה</label>
    <input id="code" name="code" type="password" autocomplete="off" required maxlength="200" autofocus dir="ltr"${text ? ' aria-invalid="true" aria-describedby="err"' : ''}>
    ${text ? `<p class="err" id="err" role="alert">${text}</p>` : ''}
    <button>כניסה</button>
  </form>
</main>
</body>
</html>`;
}
