-- Tor Hacham: let signed-in users (Neon Auth) use the Data API safely.
-- Neon project "my tor" (wispy-sound-47473162), branch dev, database neondb.
-- Applied on 20.12.2026 after enabling the Data API without default grants.
--
-- What a signed-in user (role "authenticated") can do:
--   * read the catalog: services, staff, opening_hours
--   * read, create and update her own row in customers (linked by auth_user_id)
--   * read her own appointments, book one for herself, and cancel her own confirmed one
--   * see when the calendar is busy (busy_slots), without names or prices
-- Every other table has RLS on and no policy, so the Data API returns nothing from it.

BEGIN;

-- 1. Link a customer to her Neon Auth user (the JWT "sub" claim)
ALTER TABLE customers ADD COLUMN IF NOT EXISTS auth_user_id text UNIQUE DEFAULT auth.user_id();

-- 2. RLS on every table in public
ALTER TABLE activity_log        ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments        ENABLE ROW LEVEL SECURITY;
ALTER TABLE availability_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers           ENABLE ROW LEVEL SECURITY;
ALTER TABLE handovers           ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages            ENABLE ROW LEVEL SECURITY;
ALTER TABLE offers              ENABLE ROW LEVEL SECURITY;
ALTER TABLE opening_hours       ENABLE ROW LEVEL SECURITY;
ALTER TABLE services            ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff               ENABLE ROW LEVEL SECURITY;
ALTER TABLE waitlist_entries    ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA public TO authenticated;

-- 3. Catalog: read only
GRANT SELECT ON services, staff, opening_hours TO authenticated;
CREATE POLICY catalog_read ON services      FOR SELECT TO authenticated USING (true);
CREATE POLICY catalog_read ON staff         FOR SELECT TO authenticated USING (true);
CREATE POLICY catalog_read ON opening_hours FOR SELECT TO authenticated USING (true);

-- 4. Customers: only her own row
GRANT SELECT ON customers TO authenticated;
GRANT INSERT (full_name, phone) ON customers TO authenticated;
GRANT UPDATE (full_name, phone) ON customers TO authenticated;
CREATE POLICY own_customer ON customers FOR ALL TO authenticated
  USING (auth_user_id = auth.user_id())
  WITH CHECK (auth_user_id = auth.user_id());

-- 5. Appointments: her own only; book as confirmed from the chat, change only to cancelled
CREATE OR REPLACE FUNCTION my_customer_ids() RETURNS SETOF bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT id FROM customers WHERE auth_user_id = auth.user_id() $$;

GRANT SELECT ON appointments TO authenticated;
GRANT INSERT (customer_id, service_id, starts_at) ON appointments TO authenticated;
GRANT UPDATE (status) ON appointments TO authenticated;
CREATE POLICY own_appointments_read ON appointments FOR SELECT TO authenticated
  USING (customer_id IN (SELECT my_customer_ids()));
CREATE POLICY own_appointments_book ON appointments FOR INSERT TO authenticated
  WITH CHECK (customer_id IN (SELECT my_customer_ids()) AND status = 'confirmed' AND source = 'chat');
CREATE POLICY own_appointments_cancel ON appointments FOR UPDATE TO authenticated
  USING (customer_id IN (SELECT my_customer_ids()) AND status = 'confirmed')
  WITH CHECK (customer_id IN (SELECT my_customer_ids()) AND status = 'cancelled');

-- 6. The server, not the browser, sets length, buffer, price and staff, and checks hours and blocks.
--    Overlaps are already stopped by the appointments_no_overlap exclusion constraint.
--    No "in the past" check: the app runs on a demo clock that can differ from real time.
CREATE OR REPLACE FUNCTION appointments_fill() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d int; p numeric; loc timestamp; loc_end timestamp;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT duration_min, price_ils INTO d, p FROM services WHERE id = NEW.service_id AND active;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown service' USING ERRCODE = '22023'; END IF;
    NEW.staff_id   := COALESCE(NEW.staff_id, 'owner');
    NEW.ends_at    := NEW.starts_at + make_interval(mins => d);
    NEW.busy_until := NEW.ends_at + interval '10 minutes';
    NEW.price_ils  := p;
    IF auth.user_id() IS NOT NULL THEN           -- request from the app (Data API), not the owner in SQL
      NEW.status := 'confirmed';
      NEW.source := 'chat';
      loc := NEW.starts_at AT TIME ZONE 'Asia/Jerusalem';
      loc_end := NEW.ends_at AT TIME ZONE 'Asia/Jerusalem';
      IF NOT EXISTS (SELECT 1 FROM opening_hours h
                     WHERE h.staff_id = NEW.staff_id AND h.weekday = extract(dow FROM loc)
                       AND loc::date = loc_end::date AND loc::time >= h.opens_at AND loc_end::time <= h.closes_at) THEN
        RAISE EXCEPTION 'outside opening hours' USING ERRCODE = '22023';
      END IF;
      IF EXISTS (SELECT 1 FROM availability_blocks b
                 WHERE b.staff_id = NEW.staff_id AND tstzrange(b.starts_at, b.ends_at) && tstzrange(NEW.starts_at, NEW.busy_until)) THEN
        RAISE EXCEPTION 'time is blocked' USING ERRCODE = '23P01';
      END IF;
    END IF;
  ELSIF TG_OP = 'UPDATE' AND NEW.status = 'cancelled' AND OLD.status <> 'cancelled' THEN
    NEW.cancelled_at := now();
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS appointments_fill ON appointments;
CREATE TRIGGER appointments_fill BEFORE INSERT OR UPDATE ON appointments
  FOR EACH ROW EXECUTE FUNCTION appointments_fill();

-- 7. Busy times for the calendar, without who or what
CREATE OR REPLACE FUNCTION busy_slots(from_ts timestamptz, to_ts timestamptz)
RETURNS TABLE (starts_at timestamptz, busy_until timestamptz, kind text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT a.starts_at, a.busy_until, 'booking' FROM appointments a
   WHERE a.status IN ('held', 'confirmed') AND a.starts_at < to_ts AND a.busy_until > from_ts
     AND a.customer_id NOT IN (SELECT my_customer_ids())
  UNION ALL
  SELECT b.starts_at, b.ends_at, 'block' FROM availability_blocks b
   WHERE b.starts_at < to_ts AND b.ends_at > from_ts
$$;

REVOKE ALL ON FUNCTION my_customer_ids(), appointments_fill(), busy_slots(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_customer_ids(), busy_slots(timestamptz, timestamptz) TO authenticated;

COMMIT;
