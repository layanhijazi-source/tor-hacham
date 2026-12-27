/* Sign-in with Neon Auth, for the owner and for customers. The browser talks only to this server; each session token is
   kept in an HttpOnly cookie, so page scripts cannot read it. Passwords are passed on to Neon Auth and never stored or logged.
   The two sign-ins have separate cookies, so signing in as a customer never opens the management screen. */

const UPSTREAM = '__Secure-neon-auth.session_token';
const TOKEN = /^[\w.%+/=~-]{16,600}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function readToken(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      return TOKEN.test(v) ? v : null;
    }
  }
  return null;
}

function newToken(r) {
  const set = r.headers.getSetCookie().find(c => c.startsWith(UPSTREAM + '='));
  const token = set && set.slice(UPSTREAM.length + 1).split(';')[0];
  return token && TOKEN.test(token) ? token : null;
}

/* `secure` is on when the server is hosted: the cookies are then sent over https only.
   `attempts`, `customerAttempts` and `signUps` are limiters from guard.js */
export function createAuth({ authUrl, origin, db, attempts, customerAttempts, signUps, secure = false, fetch = globalThis.fetch }) {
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

  const cookieFor = name => {
    const cookie = (value, extra = '') => `${name}=${value}; HttpOnly; SameSite=Strict; Path=/api${secure ? '; Secure' : ''}${extra}`;
    return {
      read: req => readToken(req, name),
      set: token => cookie(token),
      /* the cookie is always removed here; `ended` says whether Neon Auth closed the session too */
      async signOut(req) {
        const token = readToken(req, name);
        let ended = true;
        if (token) {
          try { const r = await closeSession(token); ended = r.ok || r.status === 401; } catch { ended = false; }
        }
        return { cookie: cookie('', '; Max-Age=0'), ended };
      },
    };
  };
  const ownerCookie = cookieFor('tor_owner'), customerCookie = cookieFor('tor_customer');
  const closeSession = token => call('/sign-out', { token, body: {} });

  /* the signed-in Neon Auth user, or null */
  async function userOf(token) {
    if (!token) return null;
    const r = await call('/get-session', { token });
    if (r.status === 401) return null;
    if (!r.ok) throw new Error('auth service answered ' + r.status);
    const s = await r.json();
    return s?.user?.id ? { id: String(s.user.id), name: s.user.name || '', email: s.user.email || '' } : null;
  }

  /* Signed in is not enough: anyone can open an account in Neon Auth. The role is set only in the Neon console
     ("Make admin") and is read from the database on every request, so removing it takes effect immediately. */
  async function ownerOf(token) {
    const user = await userOf(token);
    if (!user) return { status: 401 };
    const { rows } = await db.query(
      `SELECT name, email FROM neon_auth."user"
       WHERE id = $1::uuid AND 'admin' = ANY (string_to_array(replace(coalesce(role, ''), ' ', ''), ','))
         AND NOT (coalesce(banned, false) AND ("banExpires" IS NULL OR "banExpires" > now()))`,
      [user.id]);
    return rows.length ? { status: 200, owner: { name: rows[0].name, email: rows[0].email } } : { status: 403 };
  }

  /* Slows down password guessing. Attempts are counted per address (`client`), so one visitor cannot lock anyone else out,
     and before the password is checked, so sending many at once does not help */
  async function checkPassword({ email, password }, client, limiter) {
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password
        || email.length > 256 || password.length > 256) return { status: 400, error: 'missing' };
    if (!limiter.take(client)) return { status: 429, error: 'too_many' };
    const r = await call('/sign-in/email', { body: { email: email.trim(), password } });
    if (r.status === 429) return { status: 429, error: 'too_many' };
    if (r.status === 400 || r.status === 401 || r.status === 403) return { status: 401, error: 'bad_credentials' };
    if (!r.ok) throw new Error('auth service answered ' + r.status);
    const token = newToken(r);
    if (!token) throw new Error('auth service returned no session');
    return { status: 200, token };
  }

  return {
    owner: {
      of: req => ownerOf(ownerCookie.read(req)),
      signOut: ownerCookie.signOut,
      /* only an owner's sign-in clears the count */
      async signIn(body, client) {
        const r = await checkPassword(body, client, attempts);
        if (r.status !== 200) return r;
        const who = await ownerOf(r.token);
        if (who.status !== 200) {
          await closeSession(r.token).catch(() => {});
          return { status: 403, error: 'not_owner' };
        }
        attempts.reset(client);
        return { status: 200, owner: who.owner, cookie: ownerCookie.set(r.token) };
      },
    },

    customer: {
      of: req => userOf(customerCookie.read(req)),
      signOut: customerCookie.signOut,
      /* a correct password returns only its own attempt, so someone with an account cannot use it to keep guessing others */
      async signIn(body, client) {
        const r = await checkPassword(body, client, customerAttempts);
        if (r.status !== 200) return r;
        customerAttempts.giveBack(client);
        const user = await userOf(r.token);
        if (!user) throw new Error('auth service returned no user');
        return { status: 200, user, cookie: customerCookie.set(r.token) };
      },
      /* a new account has no permissions. -> status 202 when Neon Auth opened the account without signing in */
      async signUp({ name, email, password }, client) {
        if (typeof name !== 'string' || !name.trim() || name.length > 80) return { status: 400, error: 'name' };
        if (typeof email !== 'string' || email.length > 256 || !EMAIL.test(email.trim())) return { status: 400, error: 'email' };
        if (typeof password !== 'string' || password.length < 8 || password.length > 128) return { status: 400, error: 'password' };
        if (!signUps.take(client)) return { status: 429, error: 'too_many' };
        const r = await call('/sign-up/email', { body: { name: name.trim(), email: email.trim(), password } });
        if (r.status === 429) return { status: 429, error: 'too_many' };
        if (!r.ok) {
          const code = (await r.json().catch(() => null))?.code || '';
          if (String(code).startsWith('USER_ALREADY_EXISTS')) return { status: 409, error: 'exists' };
          if (r.status === 400 || r.status === 422) return { status: 400, error: 'refused' };
          throw new Error('auth service answered ' + r.status);
        }
        const token = newToken(r), user = await userOf(token);
        return user ? { status: 200, user, cookie: customerCookie.set(token) } : { status: 202 };
      },
    },
  };
}
