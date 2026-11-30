-- Verispend billing, phase 1: which agencies are on the self-serve plans, and
-- which Stripe webhook events have already been handled.
--
--   agency_billing  one row per agency that signed up after this shipped. An
--                   agency with NO row is not on Verispend billing — Reflexion,
--                   Growth Guild and the test agencies have none and never get
--                   one, so nothing here can reach them.
--   stripe_events   the id of each Stripe event already handled, so a repeated
--                   delivery does nothing.
--
-- Purely additive: two new tables, nothing existing is altered, so the currently
-- deployed code is unaffected by it. Safe to re-run.
--
-- 🔴 Apply BEFORE deploying the code that reads it — sign-up writes
-- agency_billing inside its transaction, so without the table every sign-up
-- fails with a 500.
--
-- To undo: deploy the previous code, then
--   DROP TABLE IF EXISTS stripe_events, agency_billing;

-- 🔴 Give way rather than wait, as in 0034–0037: the foreign keys below lock
-- agencies and users against writes while CREATE TABLE runs. This gives up after
-- half a second instead of queueing a sign-in behind it; nothing is applied, and
-- running again is safe.
SET lock_timeout = '500ms';

CREATE TABLE IF NOT EXISTS agency_billing (
  agency_id                 uuid PRIMARY KEY REFERENCES agencies(id) ON DELETE CASCADE,
  owner_user_id             uuid REFERENCES users(id) ON DELETE SET NULL,
  -- 'needs_plan' until a plan starts, then Stripe's subscription status
  -- verbatim. Text, not an enum: Stripe owns these values.
  status                    text NOT NULL DEFAULT 'needs_plan',
  plan                      text,
  livemode                  boolean,
  stripe_customer_id        text,
  stripe_subscription_id    text,
  stripe_price_id           text,
  unit_amount               integer,
  quantity                  integer,
  plan_started_at           timestamptz,
  trial_started_at          timestamptz,
  trial_end                 timestamptz,
  current_period_end        timestamptz,
  cancel_at                 timestamptz,
  -- The card on file: brand, last 4 digits and expiry, and nothing else.
  card_brand                text,
  card_last4                text,
  card_exp_month            integer,
  card_exp_year             integer,
  setup_fee_item_id         text,
  last_checkout_session_id  text,
  stripe_synced_at          timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agency_billing_card_last4_check
    CHECK (card_last4 IS NULL OR card_last4 ~ '^[0-9]{4}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS agency_billing_customer_key
  ON agency_billing (stripe_customer_id);
CREATE UNIQUE INDEX IF NOT EXISTS agency_billing_subscription_key
  ON agency_billing (stripe_subscription_id);

CREATE TABLE IF NOT EXISTS stripe_events (
  event_id      text PRIMARY KEY,
  type          text NOT NULL,
  livemode      boolean NOT NULL,
  -- Diagnostic only, no foreign key: nothing reads it to decide anything.
  agency_id     uuid,
  -- 'processing' while a delivery works on it, 'done' after.
  status        text NOT NULL DEFAULT 'processing',
  attempts      integer NOT NULL DEFAULT 1,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz
);

CREATE INDEX IF NOT EXISTS stripe_events_received_idx ON stripe_events (received_at);
