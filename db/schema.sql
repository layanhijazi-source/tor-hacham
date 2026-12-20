-- תור חכם: מבנה מסד הנתונים, גרסה 1
-- הורץ ב-18.12.2026 בענף dev של Neon בלבד, ולא ב-production.
--
-- מיועד ל-Postgres 18, לסכימה public. אינו נוגע בסכימה neon_auth.
-- להריץ קודם בענף פיתוח, לא ב-production.
-- הכול רץ בטרנזקציה אחת: אם טבלה באחד השמות כבר קיימת, הפקודה נכשלת ושום דבר לא נשמר.
-- אין כאן פקודות מחיקה, ואין נתוני לקוחות.

BEGIN;

-- נדרש כדי לשלב staff_id עם טווח זמן בכלל שמונע חפיפות
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

-- ---------- קטלוג, מטפלות וזמינות ----------

CREATE TABLE public.services (
  id           text PRIMARY KEY,                -- אותם מזהים כמו באפליקציה: facial, mani, brows
  name         text NOT NULL,
  duration_min integer NOT NULL CHECK (duration_min > 0),
  price_ils    numeric(8,2) NOT NULL CHECK (price_ils >= 0),
  active       boolean NOT NULL DEFAULT true
);

CREATE TABLE public.staff (
  id           text PRIMARY KEY,
  display_name text NOT NULL,
  active       boolean NOT NULL DEFAULT true
);

-- יום בלי שורה = סגור. השעות הן לפי שעון ישראל (Asia/Jerusalem).
CREATE TABLE public.opening_hours (
  staff_id  text NOT NULL REFERENCES public.staff (id),
  weekday   smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),   -- 0 = ראשון, 6 = שבת
  opens_at  time NOT NULL,
  closes_at time NOT NULL,
  PRIMARY KEY (staff_id, weekday),
  CHECK (closes_at > opens_at)
);

CREATE TABLE public.availability_blocks (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id   text NOT NULL REFERENCES public.staff (id),
  starts_at  timestamptz NOT NULL,
  ends_at    timestamptz NOT NULL,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);

-- ---------- לקוחות ותורים ----------

CREATE TABLE public.customers (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  full_name  text NOT NULL,
  phone      text NOT NULL UNIQUE,              -- השרת שומר בפורמט אחיד, כדי שאותו מספר לא יופיע פעמיים
  created_at timestamptz NOT NULL DEFAULT now(),
  auth_user_id text UNIQUE                      -- המשתמשת ב-Neon Auth. ב-my tor/dev העמודה נוספה ב-my-tor-dev/001_login_and_rls.sql
);

-- held = מועד שמוחזק עבור הצעה; released = החזקה שנדחתה או פקעה
CREATE TABLE public.appointments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id   bigint NOT NULL REFERENCES public.customers (id) ON DELETE CASCADE,
  service_id    text NOT NULL REFERENCES public.services (id),
  staff_id      text NOT NULL REFERENCES public.staff (id),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  busy_until    timestamptz NOT NULL,           -- סוף הטיפול + 10 דקות התארגנות; השרת מחשב
  price_ils     numeric(8,2) NOT NULL CHECK (price_ils >= 0),   -- המחיר בזמן הקביעה
  status        text NOT NULL
                CHECK (status IN ('held', 'confirmed', 'cancelled', 'released')),
  source        text NOT NULL DEFAULT 'chat'
                CHECK (source IN ('chat', 'waitlist', 'owner')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  cancelled_at  timestamptz,
  -- מה קרה למועד אחרי ביטול: ממתין לפתיחה / מוצע / התמלא / חזר לזמינות רגילה
  refill_status text
                CHECK (refill_status IN ('queued', 'offering', 'filled', 'returned')),
  CHECK (ends_at > starts_at),
  CHECK (busy_until >= ends_at),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CHECK (refill_status IS NULL OR status = 'cancelled'),
  -- אין שני תורים או החזקות חופפים אצל אותה מטפלת, גם בבקשות מקבילות
  CONSTRAINT appointments_no_overlap
    EXCLUDE USING gist (
      staff_id WITH =,
      tstzrange(starts_at, busy_until) WITH &&
    ) WHERE (status IN ('held', 'confirmed'))
);

-- ---------- רשימת המתנה והצעות ----------

CREATE TABLE public.waitlist_entries (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id    bigint NOT NULL REFERENCES public.customers (id) ON DELETE CASCADE,
  service_id     text NOT NULL REFERENCES public.services (id),
  preferred_date date,                          -- ריק = כל יום
  time_from      time,                          -- שני השדות ריקים = כל שעה
  time_to        time,
  consent_at     timestamptz NOT NULL,          -- אין הצטרפות בלי הסכמה מפורשת
  joined_at      timestamptz NOT NULL DEFAULT now(),
  status         text NOT NULL DEFAULT 'waiting'
                 CHECK (status IN ('waiting', 'offered', 'booked', 'left')),
  CHECK ((time_from IS NULL) = (time_to IS NULL)),
  CHECK (time_to > time_from)
);

CREATE TABLE public.offers (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  waitlist_entry_id     bigint NOT NULL REFERENCES public.waitlist_entries (id) ON DELETE CASCADE,
  held_appointment_id   bigint NOT NULL UNIQUE REFERENCES public.appointments (id) ON DELETE CASCADE,
  source_appointment_id bigint REFERENCES public.appointments (id) ON DELETE SET NULL,  -- התור שבוטל
  starts_at             timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,   -- 30 דקות מהשליחה; השרת מחשב
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'declined', 'expired')),
  resolved_at           timestamptz,
  UNIQUE (waitlist_entry_id, starts_at),        -- אותו מועד לא מוצע שוב לאותה ממתינה
  CHECK (expires_at > created_at AND expires_at <= starts_at),
  CHECK ((status = 'pending') = (resolved_at IS NULL))
);

-- ---------- פניות, הודעות ותיעוד ----------

CREATE TABLE public.handovers (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES public.customers (id) ON DELETE CASCADE,
  topic       text NOT NULL,
  summary     text,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))
);

-- עלול לכלול מידע רפואי שלקוחה כתבה מיוזמתה. מומלץ למחוק אחרי 30 יום (עדיין לא ממומש).
CREATE TABLE public.messages (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES public.customers (id) ON DELETE CASCADE,
  handover_id bigint REFERENCES public.handovers (id) ON DELETE SET NULL,
  sender      text NOT NULL CHECK (sender IN ('customer', 'agent', 'owner', 'system')),
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- בלי שמות, טלפונים או תוכן הודעות: הרשומות נשארות גם אחרי מחיקת לקוחה
CREATE TABLE public.activity_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor       text NOT NULL CHECK (actor IN ('customer', 'agent', 'owner', 'system')),
  action      text NOT NULL,
  entity_type text,
  entity_id   text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------- אינדקסים ----------

CREATE INDEX availability_blocks_staff_time_idx ON public.availability_blocks (staff_id, starts_at);
CREATE INDEX appointments_customer_idx ON public.appointments (customer_id, starts_at);
CREATE INDEX appointments_refill_queue_idx ON public.appointments (starts_at) WHERE refill_status = 'queued';
CREATE INDEX waitlist_entries_customer_idx ON public.waitlist_entries (customer_id);
CREATE INDEX waitlist_entries_queue_idx ON public.waitlist_entries (joined_at) WHERE status = 'waiting';
CREATE INDEX offers_source_idx ON public.offers (source_appointment_id);
CREATE INDEX offers_expiry_idx ON public.offers (expires_at) WHERE status = 'pending';
CREATE INDEX handovers_customer_idx ON public.handovers (customer_id, status);
CREATE INDEX messages_customer_idx ON public.messages (customer_id, created_at);
CREATE INDEX messages_handover_idx ON public.messages (handover_id);

-- ---------- נתוני בסיס של גרסה 1 (מתוך CLAUDE.md) ----------

INSERT INTO public.services (id, name, duration_min, price_ils) VALUES
  ('facial', 'טיפול פנים', 60, 250),
  ('mani',   'מניקור',     45, 100),
  ('brows',  'עיצוב גבות', 20, 60);

INSERT INTO public.staff (id, display_name) VALUES ('owner', 'בעלת המכון');

INSERT INTO public.opening_hours (staff_id, weekday, opens_at, closes_at) VALUES
  ('owner', 0, '09:00', '19:00'),
  ('owner', 1, '09:00', '19:00'),
  ('owner', 2, '09:00', '19:00'),
  ('owner', 3, '09:00', '19:00'),
  ('owner', 4, '09:00', '19:00'),
  ('owner', 5, '09:00', '13:00');

COMMIT;
