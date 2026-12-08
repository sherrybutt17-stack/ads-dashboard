-- Ask about [client], and a record of what every AI call costs.
--
--   ai_usage     one row per AI request the app makes: which agency and client
--                it was for, which feature, which model served it, the tokens it
--                used and what that cost. The answers allowance and the 40-a-day
--                guard are counted from it, so a row is written BEFORE the model
--                is called (status 'started') and finished after.
--   ask_answers  each question asked in "Ask about [client]" and the answer the
--                team was shown, so teammates see the history and a follow-up
--                can carry the earlier turns.
--
-- Purely additive: two new tables, nothing existing is altered, and no agency
-- or client gets a row, so the currently deployed code is unaffected. Safe to
-- re-run.
--
-- 🔴 Apply BEFORE deploying the code that reads it. Without the tables, Ask
-- answers "not available" and written summaries are drafted as before with
-- their cost unrecorded, but nothing else breaks.
--
-- To undo: deploy the previous code, then
--   DROP TABLE IF EXISTS ask_answers, ai_usage;

-- 🔴 Give way rather than wait, as in 0034–0038: the foreign keys below lock
-- agencies and clients against writes while CREATE TABLE runs. This gives up
-- after half a second instead of queueing behind live traffic; nothing is
-- applied, and running again is safe.
SET lock_timeout = '500ms';

CREATE TABLE IF NOT EXISTS ai_usage (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  -- The CLIENT's agency, never the signed-in person's: a platform login opens
  -- every agency's clients, and the allowance belongs to the client's agency.
  agency_id           uuid NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  -- Clients are archived, not deleted; SET NULL keeps the cost if one ever is.
  client_id           uuid REFERENCES clients(id) ON DELETE SET NULL,
  -- Text, not a foreign key: the shared-password session's id is 'shared'.
  actor               text,
  -- 'ask' | 'summary' — validated in code.
  feature             text NOT NULL,
  -- 'full' | 'quick' for Ask; NULL for features without tiers.
  tier                text,
  -- What was asked for, and what actually served it.
  model               text NOT NULL,
  served_model        text,
  -- 'started' until the call returns, then 'answered' | 'cannot_answer' |
  -- 'clarify' | 'refused' | 'failed'. A row left 'started' belongs to a request
  -- that was killed; it is never counted against the allowance.
  status              text NOT NULL DEFAULT 'started',
  -- Whether it used one of the agency's answers this month.
  counted             boolean NOT NULL DEFAULT false,
  calls               integer NOT NULL DEFAULT 0,
  input_tokens        integer NOT NULL DEFAULT 0,
  output_tokens       integer NOT NULL DEFAULT 0,
  cache_read_tokens   integer NOT NULL DEFAULT 0,
  cache_write_tokens  integer NOT NULL DEFAULT 0,
  -- Millionths of a US dollar, from the price list in the code at the time.
  cost_micros         bigint NOT NULL DEFAULT 0,
  duration_ms         integer,
  error               text,
  finished_at         timestamptz
);

CREATE INDEX IF NOT EXISTS ai_usage_agency_created_idx ON ai_usage (agency_id, created_at);
CREATE INDEX IF NOT EXISTS ai_usage_client_created_idx ON ai_usage (client_id, created_at);

CREATE TABLE IF NOT EXISTS ask_answers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  client_id   uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agency_id   uuid NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  usage_id    uuid REFERENCES ai_usage(id) ON DELETE SET NULL,
  -- A conversation: follow-ups share the first question's thread.
  thread_id   uuid NOT NULL,
  actor       text,
  -- Email addresses and phone numbers are removed before this is stored or sent.
  question    text NOT NULL,
  answer      text NOT NULL DEFAULT '',
  status      text NOT NULL,
  tier        text NOT NULL,
  counted     boolean NOT NULL DEFAULT false,
  -- Figures in the answer that match nothing the dashboard computed.
  flagged     jsonb,
  -- Which platforms and periods the answer was built from.
  sources     jsonb
);

CREATE INDEX IF NOT EXISTS ask_answers_client_created_idx ON ask_answers (client_id, created_at);
CREATE INDEX IF NOT EXISTS ask_answers_thread_idx ON ask_answers (thread_id, created_at);
