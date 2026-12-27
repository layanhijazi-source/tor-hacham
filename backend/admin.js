/* Management actions on the database. server.js calls these only after auth.js confirmed the owner.
   Each write is one statement that also records the action in activity_log (no names or phone numbers there). */
import { BadRequest, validDate, STAFF, TZ } from './booking.js';

const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const rowId = v => { if (!int(v, 1, Number.MAX_SAFE_INTEGER)) throw new BadRequest('invalid id'); return v; };
const log = (action, entity, from) => `
  INSERT INTO public.activity_log (actor, action, entity_type, entity_id)
  SELECT 'owner', '${action}', '${entity}', id::text FROM ${from} RETURNING entity_id`;

/* opening hours in minutes from midnight, by weekday (0 = Sunday); null = closed. Public: customers see them too */
export async function getHours(db) {
  const { rows } = await db.query(`
    SELECT weekday, (extract(epoch FROM opens_at) / 60)::int AS opens, (extract(epoch FROM closes_at) / 60)::int AS closes
    FROM public.opening_hours WHERE staff_id = '${STAFF}'`);
  const hours = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, null]));
  for (const r of rows) hours[r.weekday] = [r.opens, r.closes];
  return hours;
}

/* confirmed appointments and blocks for `days` days from `from`, with times as minutes of the local day */
export async function getCalendar(db, { from, days }) {
  const n = Number(days);
  if (!validDate(from) || !int(n, 1, 62)) throw new BadRequest('invalid calendar request');
  const [bookings, blocks, hours] = await Promise.all([
    db.query(`
      SELECT a.id, a.service_id AS svc, a.source, c.full_name AS name, to_char(l.t, 'YYYY-MM-DD') AS date,
             (extract(hour FROM l.t) * 60 + extract(minute FROM l.t))::int AS start
      FROM public.appointments a
      JOIN public.customers c ON c.id = a.customer_id
      CROSS JOIN LATERAL (SELECT a.starts_at AT TIME ZONE '${TZ}' AS t) l
      WHERE a.staff_id = '${STAFF}' AND a.status = 'confirmed'
        AND l.t >= $1::date AND l.t < $1::date + $2::int
      ORDER BY a.starts_at`, [from, n]),
    /* a block that covers several days is returned once per day, cut to that day */
    db.query(`
      SELECT b.id, b.reason, to_char(d.day, 'YYYY-MM-DD') AS date,
             (extract(epoch FROM greatest(l.s, d.day::timestamp) - d.day::timestamp) / 60)::int AS start,
             (extract(epoch FROM least(l.e, (d.day + 1)::timestamp) - d.day::timestamp) / 60)::int AS "end"
      FROM public.availability_blocks b
      CROSS JOIN LATERAL (SELECT b.starts_at AT TIME ZONE '${TZ}' AS s, b.ends_at AT TIME ZONE '${TZ}' AS e) l
      CROSS JOIN LATERAL (SELECT $1::date + i AS day FROM generate_series(0, $2::int - 1) AS i) d
      WHERE b.staff_id = '${STAFF}' AND l.s < (d.day + 1)::timestamp AND l.e > d.day::timestamp
      ORDER BY d.day, l.s`, [from, n]),
    getHours(db),
  ]);
  const num = r => ({ ...r, id: Number(r.id) });
  return { bookings: bookings.rows.map(num), blocks: blocks.rows.map(num), hours };
}

export async function cancelAppointment(db, { id }) {
  const { rows } = await db.query(`
    WITH x AS (
      UPDATE public.appointments SET status = 'cancelled', cancelled_at = now()
      WHERE id = $1::bigint AND staff_id = '${STAFF}' AND status = 'confirmed' RETURNING id
    ) ${log('appointment_cancelled', 'appointment', 'x')}`, [rowId(id)]);
  return rows.length > 0;
}

/* -> false when an appointment or a held slot (with its 10 minutes) is in that time */
export async function addBlock(db, { date, start, end, reason }) {
  if (!validDate(date) || !int(start, 0, 1439) || !int(end, 1, 1439) || end <= start
      || (reason != null && typeof reason !== 'string')) throw new BadRequest('invalid block');
  const { rows } = await db.query(`
    WITH t AS (
      SELECT ($1::date + make_interval(mins => $2::int)) AT TIME ZONE '${TZ}' AS s,
             ($1::date + make_interval(mins => $3::int)) AT TIME ZONE '${TZ}' AS e
    ), x AS (
      INSERT INTO public.availability_blocks (staff_id, starts_at, ends_at, reason)
      SELECT '${STAFF}', t.s, t.e, $4::text FROM t
      WHERE NOT EXISTS (
        SELECT 1 FROM public.appointments a
        WHERE a.staff_id = '${STAFF}' AND a.status IN ('held', 'confirmed')
          AND tstzrange(a.starts_at, a.busy_until) && tstzrange(t.s, t.e))
      RETURNING id
    ) ${log('block_added', 'block', 'x')}`, [date, start, end, (reason || '').trim().slice(0, 100) || 'חסימה']);
  return rows.length > 0;
}

export async function removeBlock(db, { id }) {
  const { rows } = await db.query(`
    WITH x AS (DELETE FROM public.availability_blocks WHERE id = $1::bigint AND staff_id = '${STAFF}' RETURNING id)
    ${log('block_removed', 'block', 'x')}`, [rowId(id)]);
  return rows.length > 0;
}

/* existing appointments are kept when hours change */
export async function setHours(db, { weekday, hours }) {
  if (!int(weekday, 0, 6)) throw new BadRequest('invalid weekday');
  if (hours === null) {
    await db.query(`
      WITH x AS (DELETE FROM public.opening_hours WHERE staff_id = '${STAFF}' AND weekday = $1::int RETURNING weekday AS id)
      ${log('day_closed', 'opening_hours', 'x')}`, [weekday]);
    return;
  }
  if (!Array.isArray(hours) || hours.length !== 2 || !hours.every(h => int(h, 0, 1439)) || hours[1] <= hours[0]) {
    throw new BadRequest('invalid hours');
  }
  await db.query(`
    WITH x AS (
      INSERT INTO public.opening_hours (staff_id, weekday, opens_at, closes_at)
      VALUES ('${STAFF}', $1::int, make_time($2::int / 60, $2::int % 60, 0), make_time($3::int / 60, $3::int % 60, 0))
      ON CONFLICT (staff_id, weekday) DO UPDATE SET opens_at = EXCLUDED.opens_at, closes_at = EXCLUDED.closes_at
      RETURNING weekday AS id
    ) ${log('hours_changed', 'opening_hours', 'x')}`, [weekday, hours[0], hours[1]]);
}
