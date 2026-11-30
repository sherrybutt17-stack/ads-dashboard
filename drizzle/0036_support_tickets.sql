-- Support tickets: agencies raise them, the platform team answers them.
--
--   support_tickets   one row per ticket, scoped to the agency that raised it
--   support_messages  the thread, the opening message included
--
-- Purely additive: two new enums, two new tables, nothing existing is altered,
-- so the currently deployed code is unaffected by it. Safe to re-run.
--
-- 🔴 Apply BEFORE deploying the code that reads it — /support and the
-- Support inbox query these tables on load.
--
-- To undo: deploy the previous code, then
--   DROP TABLE IF EXISTS support_messages, support_tickets;
--   DROP TYPE IF EXISTS support_ticket_status, support_ticket_priority;

-- 🔴 Give way rather than wait, as in 0034/0035: the foreign keys below lock
-- agencies and clients against writes while each CREATE TABLE runs. This gives
-- up after half a second instead of queueing a live webhook behind it; nothing
-- is applied, and running again is safe.
SET lock_timeout = '500ms';

DO $$ BEGIN
  CREATE TYPE support_ticket_status AS ENUM ('open', 'in_progress', 'resolved');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE support_ticket_priority AS ENUM ('normal', 'high', 'urgent');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS support_tickets (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number                     serial NOT NULL,
  agency_id                  uuid NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  client_id                  uuid REFERENCES clients(id) ON DELETE SET NULL,
  subject                    text NOT NULL,
  category                   text NOT NULL DEFAULT 'other',
  priority                   support_ticket_priority NOT NULL DEFAULT 'normal',
  status                     support_ticket_status NOT NULL DEFAULT 'open',
  created_by_user_id         text,
  created_by_name            text,
  created_by_email           text,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  last_message_at            timestamptz NOT NULL DEFAULT now(),
  last_message_from_support  boolean NOT NULL DEFAULT false,
  resolved_at                timestamptz
);

-- Ticket numbers start at 1001 so the first one doesn't read as "#1".
SELECT setval(pg_get_serial_sequence('support_tickets', 'number'), 1000, true)
 WHERE NOT EXISTS (SELECT 1 FROM support_tickets);

CREATE UNIQUE INDEX IF NOT EXISTS support_tickets_number_idx ON support_tickets (number);
CREATE INDEX IF NOT EXISTS support_tickets_agency_idx ON support_tickets (agency_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_status_idx ON support_tickets (status, last_message_at DESC);

CREATE TABLE IF NOT EXISTS support_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id       uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_user_id  text,
  author_name     text,
  author_email    text,
  from_support    boolean NOT NULL DEFAULT false,
  body            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_messages_ticket_idx ON support_messages (ticket_id, created_at);
