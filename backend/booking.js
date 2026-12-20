/* Booking rules and SQL. `db` is anything with query(sql, params) -> {rows}, so this file does not depend on a driver. */

export const STAFF = 'owner';            // version 1 has one therapist
export const TZ = 'Asia/Jerusalem';
const BUF = 10;                   // minutes between treatments, same as BUF in index.html
const STEP = 30;                  // a slot every 30 minutes from opening time

/* Customers do not sign in, so a visitor could otherwise fill the calendar. With 5 demo customers this leaves at most
   25 future appointments. Two requests at the same moment may pass it by one; the rule against overlaps still holds */
export const MAX_UPCOMING = 5;

/* fictional demo customers, same ids as CUSTOMERS in index.html. The browser sends only the id */
const CUSTOMERS = {
  c1: { name: 'שירה כהן', phone: '050-555-0101' },
  c2: { name: 'דנה מזרחי', phone: '050-555-0102' },
  c3: { name: 'רונית לוי', phone: '050-555-0103' },
  c4: { name: 'מאיה דהן', phone: '050-555-0104' },
  c5: { name: "נועה אברמוביץ'", phone: '050-555-0105' },
};

export class BadRequest extends Error {}

export function validDate(s) {
  if (typeof s !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function validService(s) { return typeof s === 'string' && /^[a-z]{1,20}$/.test(s); }

/* Every bookable slot of service $1, for $3 days from date $2: inside opening hours, in the future,
   and not overlapping an appointment, a held slot or a block. Used both to list slots and to book one. */
const SLOTS = `
  SELECT s.id AS service_id, s.price_ils, d.day, m.start_min, x.starts_at,
         x.starts_at + make_interval(mins => s.duration_min) AS ends_at,
         x.starts_at + make_interval(mins => s.duration_min + ${BUF}) AS busy_until
  FROM public.services s
  CROSS JOIN LATERAL (
    SELECT $2::date + n AS day FROM generate_series(0, $3::int - 1) AS n
  ) d
  JOIN public.opening_hours h
    ON h.staff_id = '${STAFF}' AND h.weekday = extract(dow FROM d.day)::int
  CROSS JOIN LATERAL generate_series(
    (extract(epoch FROM h.opens_at) / 60)::int,
    (extract(epoch FROM h.closes_at) / 60)::int - s.duration_min,
    ${STEP}
  ) AS m(start_min)
  CROSS JOIN LATERAL (
    SELECT (d.day + make_interval(mins => m.start_min)) AT TIME ZONE '${TZ}' AS starts_at
  ) x
  WHERE s.id = $1::text AND s.active
    AND x.starts_at > now()
    AND NOT EXISTS (
      SELECT 1 FROM public.appointments a
      WHERE a.staff_id = '${STAFF}' AND a.status IN ('held', 'confirmed')
        AND tstzrange(a.starts_at, a.busy_until)
            && tstzrange(x.starts_at, x.starts_at + make_interval(mins => s.duration_min + ${BUF})))
    AND NOT EXISTS (
      SELECT 1 FROM public.availability_blocks b
      WHERE b.staff_id = '${STAFF}'
        AND tstzrange(b.starts_at, b.ends_at)
            && tstzrange(x.starts_at, x.starts_at + make_interval(mins => s.duration_min + ${BUF})))`;

/* -> [{date:'2026-12-20', slots:[540, 570, ...]}], minutes from midnight; days with no free slot are left out */
export async function listSlots(db, { service, from, days }) {
  const n = Number(days);
  if (!validService(service) || !validDate(from) || !Number.isInteger(n) || n < 1 || n > 31) {
    throw new BadRequest('invalid slots request');
  }
  const { rows } = await db.query(
    `SELECT to_char(day, 'YYYY-MM-DD') AS date, start_min FROM (${SLOTS}) f ORDER BY day, start_min`,
    [service, from, n]);
  const out = [];
  for (const r of rows) {
    if (!out.length || out[out.length - 1].date !== r.date) out.push({ date: r.date, slots: [] });
    out[out.length - 1].slots.push(r.start_min);
  }
  return out;
}

const UPCOMING = phone => `SELECT count(*)::int AS n FROM public.appointments a JOIN public.customers c ON c.id = a.customer_id
        WHERE c.phone = ${phone}::text AND a.status = 'confirmed' AND a.starts_at > now()`;

/* Saves one confirmed booking. Price, duration and times come from the database, never from the browser.
   -> {id} when saved, {id, repeated:true} when this exact booking was already saved,
      {full:true} when this customer has too many future appointments, {taken:true} otherwise */
export async function createBooking(db, { customer, service, date, start }) {
  const c = Object.hasOwn(CUSTOMERS, customer) ? CUSTOMERS[customer] : null;
  if (!c || !validService(service) || !validDate(date) || !Number.isInteger(start) || start < 0 || start > 1439) {
    throw new BadRequest('invalid booking request');
  }
  try {
    /* one statement, so the customer and the appointment are saved together or not at all */
    const { rows } = await db.query(`
      WITH slot AS (
        SELECT * FROM (${SLOTS}) f WHERE f.start_min = $4::int AND (${UPCOMING('$6')}) < ${MAX_UPCOMING}
      ), cust AS (
        INSERT INTO public.customers (full_name, phone)
        SELECT $5::text, $6::text FROM slot
        ON CONFLICT (phone) DO UPDATE SET full_name = EXCLUDED.full_name
        RETURNING id
      )
      INSERT INTO public.appointments
        (customer_id, service_id, staff_id, starts_at, ends_at, busy_until, price_ils, status, source)
      SELECT cust.id, slot.service_id, '${STAFF}', slot.starts_at, slot.ends_at, slot.busy_until,
             slot.price_ils, 'confirmed', 'chat'
      FROM slot CROSS JOIN cust
      RETURNING id`,
      [service, date, 1, start, c.name, c.phone]);
    if (rows.length) return { id: Number(rows[0].id) };
  } catch (e) {
    /* two requests at the same moment: the database lets only one of them through */
    if (e.code !== '23P01') throw e;
  }
  /* a retry after a lost reply must not look like a failure if the first attempt was saved */
  const { rows } = await db.query(`
    SELECT a.id FROM public.appointments a JOIN public.customers c ON c.id = a.customer_id
    WHERE c.phone = $1::text AND a.service_id = $2::text AND a.status = 'confirmed'
      AND a.starts_at = ($3::date + make_interval(mins => $4::int)) AT TIME ZONE '${TZ}'`,
    [c.phone, service, date, start]);
  if (rows.length) return { id: Number(rows[0].id), repeated: true };
  const upcoming = await db.query(UPCOMING('$1'), [c.phone]);
  return upcoming.rows[0].n >= MAX_UPCOMING ? { full: true } : { taken: true };
}

/* Cancels a booking for the customer who made it; app.js checks her key first. After the start a person decides.
   A repeated request for a booking that is already cancelled also answers 'cancelled'.
   -> 'cancelled' | 'started' | 'missing' */
export async function cancelOwnBooking(db, id) {
  const done = await db.query(`
    WITH x AS (
      UPDATE public.appointments SET status = 'cancelled', cancelled_at = now()
      WHERE id = $1::bigint AND status = 'confirmed' AND starts_at > now() RETURNING id
    )
    INSERT INTO public.activity_log (actor, action, entity_type, entity_id)
    SELECT 'customer', 'appointment_cancelled', 'appointment', id::text FROM x RETURNING entity_id`, [id]);
  if (done.rows.length) return 'cancelled';
  const { rows } = await db.query('SELECT status FROM public.appointments WHERE id = $1::bigint', [id]);
  return !rows.length ? 'missing' : rows[0].status === 'cancelled' ? 'cancelled' : 'started';
}
