-- Platform team roles and two-step sign-in (emailed codes).
--
--   users.platform_role        superadmin | admin | support_lead | onboarding_specialist |
--                              support_agent | engineer   (users_platform_role_check)
--                              NULL on a platform login reads as "superadmin" — exactly what
--                              every superadmin can do today — so nobody loses access. A value
--                              the code doesn't know grants nothing (lib/platform-roles.ts).
--   users.two_step_at          first completed emailed sign-in code
--   platform_member_agencies   agencies an assigned-scope role may work in
--   login_challenges           pending emailed sign-in codes (HMAC only)
--
-- Additive: new nullable columns, a CHECK on the new column, and new tables.
-- Changes no existing row's meaning: every current platform login has a NULL
-- role, which reads as superadmin. Safe to re-run, including over an earlier
-- draft of this file (whose top role was called "owner" — renamed below).
--
-- 🔴 Apply BEFORE deploying the code that reads it: sign-in writes
-- login_challenges, and every signed-in request reads users.platform_role.
--
-- To undo, in THIS order. The previous code ignores platform_role and treats
-- every superadmin login as all-powerful, so a restricted member (admin,
-- support lead, onboarding specialist, support agent, engineer) would become a
-- full superadmin the moment it is deployed:
--   1. While this code is still live, disable every restricted member:
--        UPDATE users SET status = 'disabled', updated_at = now()
--         WHERE role IN ('superadmin', 'staff') AND platform_role IS NOT NULL
--           AND platform_role <> 'superadmin';
--   2. Deploy the previous code.
--   3. Optionally drop what this file added:
--        DROP TABLE IF EXISTS login_challenges, platform_member_agencies;
--        ALTER TABLE users DROP CONSTRAINT IF EXISTS users_platform_role_check,
--          DROP COLUMN IF EXISTS platform_role, DROP COLUMN IF EXISTS two_step_at;

-- 🔴 Give way rather than wait, as in 0034/0035: the ALTERs need an exclusive
-- lock on users, which every signed-in request reads. If a long transaction
-- holds it, this gives up after half a second instead of queueing every
-- sign-in behind it; nothing is applied, and running again is safe.
SET lock_timeout = '500ms';

ALTER TABLE users ADD COLUMN IF NOT EXISTS platform_role text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS two_step_at timestamptz;

-- An earlier draft called the top role "owner" and had a "billing_finance"
-- role, which no longer exists. Map both before the CHECK, least power first:
-- a billing member had no client access, and a support agent with no agencies
-- assigned has none either.
UPDATE users SET platform_role = 'superadmin' WHERE platform_role = 'owner';
UPDATE users SET platform_role = 'support_agent' WHERE platform_role = 'billing_finance';

DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_platform_role_check CHECK (
    platform_role IS NULL OR platform_role IN
      ('superadmin', 'admin', 'support_lead', 'onboarding_specialist', 'support_agent', 'engineer')
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS platform_member_agencies (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agency_id   uuid NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, agency_id)
);

CREATE TABLE IF NOT EXISTS login_challenges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash    text NOT NULL,
  expires_at   timestamptz NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,
  consumed_at  timestamptz,
  ip           text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz NOT NULL DEFAULT now(),
  password_fp  text
);

-- Over an earlier draft: the table exists without these two. (Its unused
-- via_shared column is harmless and left alone.)
ALTER TABLE login_challenges ADD COLUMN IF NOT EXISTS started_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE login_challenges ADD COLUMN IF NOT EXISTS password_fp text;

CREATE INDEX IF NOT EXISTS login_challenges_user_idx ON login_challenges (user_id, created_at DESC);
