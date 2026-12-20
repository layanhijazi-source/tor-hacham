/* Owner sign-in with Neon Auth. The browser talks only to this server; the session token is kept in an
   HttpOnly cookie, so page scripts cannot read it. Passwords are passed on to Neon Auth and never stored or logged. */

const COOKIE = 'tor_owner';
const UPSTREAM = '__Secure-neon-auth.session_token';
const TOKEN = /^[\w.%+/=~-]{16,600}$/;

function readToken(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) {
      const v = part.slice(i + 1).trim();
      return TOKEN.test(v) ? v : null;
    }
  }
  return null;
}

/* `secure` is on when the server is hosted: the cookie is then sent over https only */
export function createAuth({ authUrl, origin, db, attempts, secure = false, fetch = globalThis.fetch }) {
  const cookie = (value, extra = '') => `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/api${secure ? '; Secure' : ''}${extra}`;
  const CLEAR = cookie('', '; Max-Age=0');

  const call = (path, { token, body } = {}) => fetch(authUrl + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Origin: origin,
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Cookie: `${UPSTREAM}=${token}` }),
    },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });

  /* Signed in is not enough: anyone can open an account in Neon Auth. The role is set only in the Neon console
     ("Make admin") and is read from the database on every request, so removing it takes effect immediately. */
  async function ownerOf(token) {
    if (!token) return { status: 401 };
    const r = await call('/get-session', { token });
    if (r.status === 401) return { status: 401 };
    if (!r.ok) throw new Error('auth service answered ' + r.status);
    const s = await r.json();
    if (!s?.user?.id) return { status: 401 };
    const { rows } = await db.query(
      `SELECT name, email FROM neon_auth."user"
       WHERE id = $1::uuid AND 'admin' = ANY (string_to_array(replace(coalesce(role, ''), ' ', ''), ','))
         AND NOT (coalesce(banned, false) AND ("banExpires" IS NULL OR "banExpires" > now()))`,
      [s.user.id]);
    return rows.length ? { status: 200, owner: { name: rows[0].name, email: rows[0].email } } : { status: 403 };
  }

  const signOut = token => call('/sign-out', { token, body: {} });

  return {
    /* Slows down password guessing. Attempts are counted per address (`client`), so one visitor cannot lock the owner out,
       and before the password is checked, so sending many at once does not help. Only an owner's sign-in clears the count */
    async signIn({ email, password }, client) {
      if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password
          || email.length > 256 || password.length > 256) return { status: 400, error: 'missing' };
      if (!attempts.take(client)) return { status: 429, error: 'too_many' };
      const r = await call('/sign-in/email', { body: { email: email.trim(), password } });
      if (r.status === 429) return { status: 429, error: 'too_many' };
      if (r.status === 400 || r.status === 401 || r.status === 403) return { status: 401, error: 'bad_credentials' };
      if (!r.ok) throw new Error('auth service answered ' + r.status);
      const set = r.headers.getSetCookie().find(c => c.startsWith(UPSTREAM + '='));
      const token = set && set.slice(UPSTREAM.length + 1).split(';')[0];
      if (!token || !TOKEN.test(token)) throw new Error('auth service returned no session');
      const who = await ownerOf(token);
      if (who.status !== 200) {
        await signOut(token).catch(() => {});
        return { status: 403, error: 'not_owner' };
      }
      attempts.reset(client);
      return { status: 200, owner: who.owner, cookie: cookie(token) };
    },

    owner: req => ownerOf(readToken(req)),

    /* the cookie is always removed here; `ended` says whether Neon Auth closed the session too */
    async signOut(req) {
      const token = readToken(req);
      let ended = true;
      if (token) {
        try { const r = await signOut(token); ended = r.ok || r.status === 401; } catch { ended = false; }
      }
      return { cookie: CLEAR, ended };
    },
  };
}
