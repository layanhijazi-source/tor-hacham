/* Protection for a server that anyone can reach: request limits, and the key that proves who made a booking. */
import { createHmac, timingSafeEqual } from 'node:crypto';

export function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/* at most `max` requests per key in each window. Kept in memory, so it resets when the server restarts */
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
    reset(key) { seen.delete(key); },
  };
}

/* Customers do not sign in. Whoever books receives a key for that booking only, and cancelling requires it,
   so knowing or guessing a booking number is not enough. Nothing has to be stored in the database. */
export function createKeys(secret) {
  const sign = id => createHmac('sha256', secret).update('cancel-booking:' + id).digest('base64url');
  return {
    sign,
    check: (id, key) => sameText(key, sign(id)),
  };
}
