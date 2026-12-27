/* A signed-in customer's own details. The row is linked to her Neon Auth user by auth_user_id, and every function here
   receives an id that app.js read from her session, never from the request. */
import { BadRequest, TZ } from './booking.js';

/* one format for every number, so the same phone cannot be saved twice: 050-555-0199 */
export function phoneOf(v) {
  const d = typeof v === 'string' ? v.replace(/[-\s]/g, '') : '';
  return /^0\d{8,9}$/.test(d) ? `${d.slice(0, -7)}-${d.slice(-7, -4)}-${d.slice(-4)}` : null;
}

export async function findCustomer(db, userId) {
  const { rows } = await db.query('SELECT id, full_name AS name, phone FROM public.customers WHERE auth_user_id = $1::text', [userId]);
  return rows.length ? { ...rows[0], id: Number(rows[0].id) } : null;
}

/* -> null when the phone belongs to another customer. It is never attached to an existing row, so knowing
   someone's phone number gives no access to her appointments */
export async function createCustomer(db, userId, { name, phone }) {
  const n = typeof name === 'string' ? name.trim() : '', p = phoneOf(phone);
  if (!n || n.length > 80) throw new BadRequest('name');
  if (!p) throw new BadRequest('phone');
  await db.query(`INSERT INTO public.customers (full_name, phone, auth_user_id)
    VALUES ($1::text, $2::text, $3::text) ON CONFLICT DO NOTHING`, [n, p, userId]);
  return findCustomer(db, userId);
}

/* her confirmed appointments: the future ones, and those of the last day, because one that has started needs a person */
export async function listBookings(db, customerId) {
  const { rows } = await db.query(`
    SELECT a.id, a.service_id AS svc, a.source, to_char(l.t, 'YYYY-MM-DD') AS date,
           (extract(hour FROM l.t) * 60 + extract(minute FROM l.t))::int AS start
    FROM public.appointments a
    CROSS JOIN LATERAL (SELECT a.starts_at AT TIME ZONE '${TZ}' AS t) l
    WHERE a.customer_id = $1::bigint AND a.status = 'confirmed' AND a.starts_at > now() - interval '1 day'
    ORDER BY a.starts_at`, [customerId]);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/* Deletes her name, phone and appointments; the log keeps only a number. Her sign-in account stays in Neon Auth.
   -> false while one of her appointments is taking place: then a person decides */
export async function deleteCustomer(db, customerId) {
  const { rows } = await db.query(`
    WITH x AS (
      DELETE FROM public.customers c WHERE c.id = $1::bigint AND NOT EXISTS (
        SELECT 1 FROM public.appointments a
        WHERE a.customer_id = c.id AND a.status = 'confirmed' AND a.starts_at <= now() AND a.busy_until > now())
      RETURNING c.id
    )
    INSERT INTO public.activity_log (actor, action, entity_type, entity_id)
    SELECT 'customer', 'customer_deleted', 'customer', id::text FROM x RETURNING entity_id`, [customerId]);
  return rows.length > 0;
}
