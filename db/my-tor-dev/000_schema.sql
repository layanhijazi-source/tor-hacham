-- Tor Hacham: tables and version 1 catalog, as they are in Neon project "my tor", branch dev.
-- Read from the database on 20.12.2026. Run this first on an empty database, then 001_login_and_rls.sql
-- (which adds customers.auth_user_id, RLS, the booking trigger and busy_slots()).
-- 001 needs the Data API's auth schema (auth.user_id()), so turn on the Data API before running it.

BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE staff (
  id           text PRIMARY KEY,
  display_name text NOT NULL,
  active       boolean NOT NULL DEFAULT true
);

CREATE TABLE services (
  id           text PRIMARY KEY,
  name         text NOT NULL,
  duration_min integer NOT NULL CHECK (duration_min > 0),
  price_ils    numeric(8,2) NOT NULL CHECK (price_ils >= 0),
  active       boolean NOT NULL DEFAULT true
);

CREATE TABLE opening_hours (
  staff_id  text NOT NULL REFERENCES staff(id),
  weekday   smallint NOT NULL CHECK (weekday >= 0 AND weekday <= 6),
  opens_at  time NOT NULL,
  closes_at time NOT NULL,
  PRIMARY KEY (staff_id, weekday),
  CONSTRAINT opening_hours_check CHECK (closes_at > opens_at)
);

CREATE TABLE customers (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  full_name  text NOT NULL,
  phone      text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE availability_blocks (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id   text NOT NULL REFERENCES staff(id),
  starts_at  timestamptz NOT NULL,
  ends_at    timestamptz NOT NULL,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT availability_blocks_check CHECK (ends_at > starts_at)
);
CREATE INDEX availability_blocks_staff_time_idx ON availability_blocks (staff_id, starts_at);

CREATE TABLE appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id   bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  service_id    text NOT NULL REFERENCES services(id),
  staff_id      text NOT NULL REFERENCES staff(id),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  busy_until    timestamptz NOT NULL,
  price_ils     numeric(8,2) NOT NULL CHECK (price_ils >= 0),
  status        text NOT NULL CHECK (status = ANY (ARRAY['held','confirmed','cancelled','released'])),
  source        text NOT NULL DEFAULT 'chat' CHECK (source = ANY (ARRAY['chat','waitlist','owner'])),
  created_at    timestamptz NOT NULL DEFAULT now(),
  cancelled_at  timestamptz,
  refill_status text CHECK (refill_status = ANY (ARRAY['queued','offering','filled','returned'])),
  CONSTRAINT appointments_check  CHECK (ends_at > starts_at),
  CONSTRAINT appointments_check1 CHECK (busy_until >= ends_at),
  CONSTRAINT appointments_check2 CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT appointments_check3 CHECK (refill_status IS NULL OR status = 'cancelled'),
  -- no two held or confirmed appointments of one staff member overlap, buffer included
  CONSTRAINT appointments_no_overlap EXCLUDE USING gist (staff_id WITH =, tstzrange(starts_at, busy_until) WITH &&)
    WHERE (status = ANY (ARRAY['held','confirmed']))
);
CREATE INDEX appointments_customer_idx ON appointments (customer_id, starts_at);
CREATE INDEX appointments_refill_queue_idx ON appointments (starts_at) WHERE refill_status = 'queued';

CREATE TABLE waitlist_entries (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id    bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  service_id     text NOT NULL REFERENCES services(id),
  preferred_date date,
  time_from      time,
  time_to        time,
  consent_at     timestamptz NOT NULL,
  joined_at      timestamptz NOT NULL DEFAULT now(),
  status         text NOT NULL DEFAULT 'waiting' CHECK (status = ANY (ARRAY['waiting','offered','booked','left'])),
  CONSTRAINT waitlist_entries_check  CHECK ((time_from IS NULL) = (time_to IS NULL)),
  CONSTRAINT waitlist_entries_check1 CHECK (time_to > time_from)
);
CREATE INDEX waitlist_entries_customer_idx ON waitlist_entries (customer_id);
CREATE INDEX waitlist_entries_queue_idx ON waitlist_entries (joined_at) WHERE status = 'waiting';

CREATE TABLE offers (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  waitlist_entry_id     bigint NOT NULL REFERENCES waitlist_entries(id) ON DELETE CASCADE,
  held_appointment_id   bigint NOT NULL UNIQUE REFERENCES appointments(id) ON DELETE CASCADE,
  source_appointment_id bigint REFERENCES appointments(id) ON DELETE SET NULL,
  starts_at             timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,
  status                text NOT NULL DEFAULT 'pending' CHECK (status = ANY (ARRAY['pending','accepted','declined','expired'])),
  resolved_at           timestamptz,
  UNIQUE (waitlist_entry_id, starts_at),
  CONSTRAINT offers_check  CHECK (expires_at > created_at AND expires_at <= starts_at),
  CONSTRAINT offers_check1 CHECK ((status = 'pending') = (resolved_at IS NULL))
);
CREATE INDEX offers_source_idx ON offers (source_appointment_id);
CREATE INDEX offers_expiry_idx ON offers (expires_at) WHERE status = 'pending';

CREATE TABLE handovers (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  topic       text NOT NULL,
  summary     text,
  status      text NOT NULL DEFAULT 'open' CHECK (status = ANY (ARRAY['open','resolved'])),
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CONSTRAINT handovers_check CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))
);
CREATE INDEX handovers_customer_idx ON handovers (customer_id, status);

CREATE TABLE messages (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  handover_id bigint REFERENCES handovers(id) ON DELETE SET NULL,
  sender      text NOT NULL CHECK (sender = ANY (ARRAY['customer','agent','owner','system'])),
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_customer_idx ON messages (customer_id, created_at);
CREATE INDEX messages_handover_idx ON messages (handover_id);

CREATE TABLE activity_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor       text NOT NULL CHECK (actor = ANY (ARRAY['customer','agent','owner','system'])),
  action      text NOT NULL,
  entity_type text,
  entity_id   text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Version 1 catalog: one practitioner who is also the owner, three services, opening hours (Saturday closed)
INSERT INTO staff (id, display_name) VALUES ('owner', 'בעלת המכון');
INSERT INTO services (id, name, duration_min, price_ils) VALUES
  ('facial', 'טיפול פנים', 60, 250),
  ('mani',   'מניקור',     45, 100),
  ('brows',  'עיצוב גבות', 20, 60);
INSERT INTO opening_hours (staff_id, weekday, opens_at, closes_at) VALUES
  ('owner', 0, '09:00', '19:00'),
  ('owner', 1, '09:00', '19:00'),
  ('owner', 2, '09:00', '19:00'),
  ('owner', 3, '09:00', '19:00'),
  ('owner', 4, '09:00', '19:00'),
  ('owner', 5, '09:00', '13:00');

COMMIT;
