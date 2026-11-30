import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { loginChallenges, platformMemberAgencies } from "./schema";
import { PLATFORM_ROLES, effectivePlatformRole, type PlatformRole } from "@/lib/platform-roles";

/**
 * Migration 0037, run for real against a Postgres shaped like production
 * before it. Hand-written migrations are not in drizzle's journal, so nothing
 * else runs this file before it reaches production. What matters there:
 *
 *   - 🔴 no existing login gets a stored role. NULL on a platform login reads
 *     as Superadmin (`lib/platform-roles.ts`), so everyone keeps exactly the
 *     power they have today;
 *   - 🔴 the database refuses a role the code doesn't know, the earlier
 *     draft's "owner" and "billing_finance" included. `getSessionUser` refuses
 *     a login holding such a value, so storing one would lock that person out;
 *   - it runs twice without complaint, both on a database that never saw it and
 *     over the earlier draft of it, which may already have run somewhere;
 *   - it gives way to live traffic (lock_timeout) rather than queueing every
 *     sign-in behind its ALTERs;
 *   - the undo steps in its header do what they say.
 */

const MIGRATION = readFileSync(join(process.cwd(), "drizzle", "0037_platform_roles_two_step.sql"), "utf8");

const GG = "aaaaaaaa-0000-0000-0000-000000000001"; // the platform team's own agency
const RD = "bbbbbbbb-0000-0000-0000-000000000002";
const BRIGHT = "cccccccc-0000-0000-0000-000000000003"; // no logins of its own
const SHERRY = "11111111-0000-0000-0000-000000000001"; // superadmin
const LEGACY = "11111111-0000-0000-0000-000000000002"; // legacy staff, disabled
const RJ = "11111111-0000-0000-0000-000000000003"; // agency login
const CLIENT = "11111111-0000-0000-0000-000000000004"; // client login

/** Production's `users` before 0037: the post-tenancy role enum, no platform columns. */
const BEFORE = `
CREATE TYPE user_role AS ENUM ('staff', 'client', 'superadmin', 'agency');
CREATE TYPE user_status AS ENUM ('active', 'disabled');
CREATE TABLE agencies (
  id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL
);
CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id         uuid NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  email             text NOT NULL,
  password_hash     text NOT NULL,
  role              user_role NOT NULL DEFAULT 'client',
  name              text,
  status            user_status NOT NULL DEFAULT 'active',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  last_login_at     timestamptz,
  email_verified_at timestamptz
);
CREATE UNIQUE INDEX users_email_key ON users (email);
INSERT INTO agencies (id, name, slug) VALUES
  ('${GG}', 'Growth Guild', 'growth-guild'),
  ('${RD}', 'Reflexion Digital', 'reflexion-digital'),
  ('${BRIGHT}', 'Bright', 'bright');
INSERT INTO users (id, agency_id, email, password_hash, role, status, last_login_at, email_verified_at) VALUES
  ('${SHERRY}', '${GG}', 'sherry@example.com', 'h', 'superadmin', 'active', now(), now()),
  ('${LEGACY}', '${GG}', 'legacy@example.com', 'h', 'staff', 'disabled', NULL, now()),
  ('${RJ}', '${RD}', 'rj@example.com', 'h', 'agency', 'active', now(), now()),
  ('${CLIENT}', '${RD}', 'client@example.com', 'h', 'client', 'active', NULL, NULL);
`;

/**
 * The colleague's earlier draft of this file, its SQL verbatim. It may already
 * have run somewhere, so the final file has to apply cleanly over it. The
 * differences that matter: its top role was "owner", it had a
 * "billing_finance" role that no longer exists, it had no CHECK, and its
 * login_challenges had `via_shared` but neither `started_at` nor `password_fp`.
 */
const EARLIER_DRAFT = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS platform_role text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS two_step_at timestamptz;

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
  via_shared   boolean NOT NULL DEFAULT false,
  ip           text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS login_challenges_user_idx ON login_challenges (user_id, created_at DESC);
`;

/** Every column production's `users` had before 0037, in order. */
const OLD_USER_COLUMNS = [
  "id",
  "agency_id",
  "email",
  "password_hash",
  "role",
  "name",
  "status",
  "created_at",
  "updated_at",
  "last_login_at",
  "email_verified_at",
];

async function columns(pg: PGlite, table: string): Promise<string[]> {
  const { rows } = await pg.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((r) => r.column_name);
}

/** email → stored platform_role, for every login. */
async function storedRoles(pg: PGlite): Promise<Record<string, string | null>> {
  const { rows } = await pg.query<{ email: string; platform_role: string | null }>(
    `SELECT email, platform_role FROM users ORDER BY email`,
  );
  return Object.fromEntries(rows.map((r) => [r.email, r.platform_role]));
}

/** Everything a login had before 0037, so "nothing changed" can be compared exactly. */
async function oldUserRows(pg: PGlite) {
  const { rows } = await pg.query(
    `SELECT id, agency_id, email, password_hash, role::text AS role, name, status::text AS status,
            created_at, updated_at, last_login_at, email_verified_at
       FROM users ORDER BY email`,
  );
  return rows;
}

async function setRole(pg: PGlite, userId: string, role: string | null) {
  await pg.query(`UPDATE users SET platform_role = $1 WHERE id = $2`, [role, userId]);
}

/**
 * The SQL of one numbered step in the file's "To undo" note, read out of the
 * comment itself — so what this test runs is what a person would paste in an
 * emergency, not a copy that could drift from it.
 */
function undoStep(n: number): string {
  const lines = MIGRATION.split("\n");
  const out: string[] = [];
  let step = 0;
  for (const line of lines.slice(lines.findIndex((l) => l.startsWith("-- To undo")) + 1)) {
    if (!line.startsWith("--")) break;
    const text = line.slice(2);
    const numbered = /^\s+(\d+)\.\s/.exec(text);
    if (numbered) step = Number(numbered[1]);
    else if (step === n && /^\s{5,}\S/.test(text)) out.push(text.trim());
  }
  return out.join("\n");
}

/** Columns as the database built them and as schema.ts declares them: name, type, NOT NULL. */
async function builtColumns(pg: PGlite, table: string) {
  const { rows } = await pg.query<{ column_name: string; data_type: string; udt_name: string; is_nullable: string }>(
    `SELECT column_name, data_type, udt_name, is_nullable FROM information_schema.columns
      WHERE table_name = $1 ORDER BY column_name`,
    [table],
  );
  return rows.map((r) => [r.column_name, r.data_type === "USER-DEFINED" ? r.udt_name : r.data_type, r.is_nullable === "NO"]);
}

function declaredColumns(table: PgTable) {
  return getTableConfig(table)
    .columns.map((c) => [c.name, c.getSQLType() === "serial" ? "integer" : c.getSQLType(), c.notNull])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

describe("0037_platform_roles_two_step.sql, on a database that never saw it", () => {
  let pg: PGlite;
  let before: unknown[];

  beforeAll(async () => {
    pg = await PGlite.create();
    await pg.exec(BEFORE);
    before = await oldUserRows(pg);
  });

  afterAll(async () => {
    await pg.close();
  });

  it("applies, and applies again without complaint", async () => {
    await pg.exec(MIGRATION);
    await pg.exec(MIGRATION);

    expect(await columns(pg, "users")).toEqual([...OLD_USER_COLUMNS, "platform_role", "two_step_at"]);
    expect(await columns(pg, "platform_member_agencies")).toEqual(["user_id", "agency_id", "created_at"]);
    expect(await columns(pg, "login_challenges")).toEqual([
      "id",
      "user_id",
      "code_hash",
      "expires_at",
      "attempts",
      "consumed_at",
      "ip",
      "created_at",
      "started_at",
      "password_fp",
    ]);

    const index = await pg.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'login_challenges_user_idx'`,
    );
    expect(index.rows).toHaveLength(1);
    expect(index.rows[0].indexdef).toMatch(/ON public\.login_challenges USING btree \(user_id, created_at DESC\)$/);

    const keys = await pg.query<{ conname: string; contype: string; def: string }>(
      `SELECT conname, contype, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('users_platform_role_check', 'platform_member_agencies_pkey') ORDER BY conname`,
    );
    expect(keys.rows.map((r) => [r.conname, r.contype])).toEqual([
      ["platform_member_agencies_pkey", "p"],
      ["users_platform_role_check", "c"],
    ]);
    expect(keys.rows[0].def).toBe("PRIMARY KEY (user_id, agency_id)");
  });

  it("builds its two tables the way schema.ts declares them", async () => {
    expect(await builtColumns(pg, "platform_member_agencies")).toEqual(declaredColumns(platformMemberAgencies));
    expect(await builtColumns(pg, "login_challenges")).toEqual(declaredColumns(loginChallenges));
  });

  it("🔴 stores no role for anyone, so every team login stays a Superadmin and nothing else moves", async () => {
    expect(await oldUserRows(pg)).toEqual(before);
    const { rows } = await pg.query<{ role: string; platform_role: string | null; two_step_at: Date | null }>(
      `SELECT role::text AS role, platform_role, two_step_at FROM users ORDER BY email`,
    );
    expect(rows.every((r) => r.platform_role === null && r.two_step_at === null)).toBe(true);
    // ...and that NULL is exactly what the code reads as Superadmin.
    const effective = rows.map((r) =>
      effectivePlatformRole({ role: r.role, platformRole: r.platform_role as PlatformRole | null }),
    );
    expect(effective).toEqual([null, "superadmin", null, "superadmin"]); // client, legacy staff, agency, sherry
  });

  it("🔴 refuses a role the code doesn't know, and takes every role it does", async () => {
    for (const unknown of ["owner", "billing_finance", "god"]) {
      await expect(setRole(pg, SHERRY, unknown)).rejects.toThrow(/users_platform_role_check/);
    }
    for (const role of PLATFORM_ROLES) {
      await setRole(pg, SHERRY, role);
      expect((await storedRoles(pg))["sherry@example.com"]).toBe(role);
    }
    await setRole(pg, SHERRY, null);
    expect((await storedRoles(pg))["sherry@example.com"]).toBeNull();
  });

  it("files a new sign-in code with its start time, and clears up after a login or an agency that goes", async () => {
    const TEMP = "11111111-0000-0000-0000-000000000009";
    await pg.exec(`
      INSERT INTO users (id, agency_id, email, password_hash, role, platform_role)
        VALUES ('${TEMP}', '${GG}', 'temp@example.com', 'h', 'superadmin', 'support_agent');
      INSERT INTO platform_member_agencies (user_id, agency_id) VALUES ('${TEMP}', '${RD}'), ('${TEMP}', '${BRIGHT}');
    `);
    await expect(
      pg.exec(`INSERT INTO platform_member_agencies (user_id, agency_id) VALUES ('${TEMP}', '${RD}')`),
    ).rejects.toThrow(/platform_member_agencies_pkey/);

    const code = await pg.query<{
      attempts: number;
      consumed_at: Date | null;
      started_at: Date | null;
      password_fp: string | null;
    }>(
      `INSERT INTO login_challenges (user_id, code_hash, expires_at)
         VALUES ('${TEMP}', 'hmac', now() + interval '10 minutes')
       RETURNING attempts, consumed_at, started_at, password_fp`,
    );
    expect(code.rows[0]).toMatchObject({ attempts: 0, consumed_at: null, password_fp: null });
    expect(code.rows[0].started_at).toBeInstanceOf(Date);

    await pg.exec(`DELETE FROM agencies WHERE id = '${BRIGHT}'`);
    const left = await pg.query<{ agency_id: string }>(
      `SELECT agency_id FROM platform_member_agencies WHERE user_id = '${TEMP}'`,
    );
    expect(left.rows.map((r) => r.agency_id)).toEqual([RD]);

    await pg.exec(`DELETE FROM users WHERE id = '${TEMP}'`);
    const gone = await pg.query<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM platform_member_agencies) + (SELECT COUNT(*) FROM login_challenges) AS n`,
    );
    expect(Number(gone.rows[0].n)).toBe(0);
  });

  it("gives way to live traffic: the session that ran it waits at most 500ms for a lock", async () => {
    await pg.exec(`RESET lock_timeout`);
    await pg.exec(MIGRATION);
    const { rows } = await pg.query<{ lock_timeout: string }>(`SHOW lock_timeout`);
    expect(rows[0].lock_timeout).toBe("500ms");
  });

  it("🔴 undoes as its header says: restricted members disabled first, then everything it added dropped", async () => {
    const step1 = undoStep(1);
    const step3 = undoStep(3);
    expect(step1).toMatch(/^UPDATE users SET status = 'disabled'/);
    expect(step3).toMatch(/^DROP TABLE IF EXISTS login_challenges, platform_member_agencies;/);

    // One login per role, plus Sherry with no role stored.
    const ids = PLATFORM_ROLES.map((_, i) => `22222222-0000-0000-0000-00000000000${i + 1}`);
    await pg.exec(
      `INSERT INTO users (id, agency_id, email, password_hash, role, platform_role) VALUES ` +
        PLATFORM_ROLES.map((role, i) => `('${ids[i]}', '${GG}', '${role}@example.com', 'h', 'superadmin', '${role}')`).join(", "),
    );

    // Step 1 runs while this code is still live, so the CHECK is still there.
    await pg.exec(step1);
    const { rows } = await pg.query<{ email: string; status: string }>(
      `SELECT email, status::text AS status FROM users ORDER BY email`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.email, r.status]))).toEqual({
      "admin@example.com": "disabled",
      "client@example.com": "active",
      "engineer@example.com": "disabled",
      "legacy@example.com": "disabled", // was already
      "onboarding_specialist@example.com": "disabled",
      "rj@example.com": "active",
      "sherry@example.com": "active", // no role stored = Superadmin
      "superadmin@example.com": "active",
      "support_agent@example.com": "disabled",
      "support_lead@example.com": "disabled",
    });

    // Step 2 is a deploy. Step 3 puts the database back as it was before 0037...
    await pg.exec(step3);
    expect(await columns(pg, "users")).toEqual(OLD_USER_COLUMNS);
    const leftovers = await pg.query<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM information_schema.tables
                WHERE table_name IN ('login_challenges', 'platform_member_agencies'))
            + (SELECT COUNT(*) FROM pg_constraint WHERE conname = 'users_platform_role_check') AS n`,
    );
    expect(Number(leftovers.rows[0].n)).toBe(0);

    // ...from where it applies cleanly again.
    await pg.exec(MIGRATION);
    expect(Object.values(await storedRoles(pg)).every((r) => r === null)).toBe(true);
  });
});

describe("0037_platform_roles_two_step.sql, over its earlier draft", () => {
  const ADMIN = "11111111-0000-0000-0000-000000000005";
  const AGENT = "11111111-0000-0000-0000-000000000006";
  const NOROLE = "11111111-0000-0000-0000-000000000007";
  let pg: PGlite;

  beforeAll(async () => {
    pg = await PGlite.create();
    await pg.exec(BEFORE);
    await pg.exec(EARLIER_DRAFT);
    // What the draft's code could have stored.
    await pg.exec(`
      UPDATE users SET platform_role = 'owner' WHERE id = '${SHERRY}';
      UPDATE users SET platform_role = 'billing_finance' WHERE id = '${LEGACY}';
      INSERT INTO users (id, agency_id, email, password_hash, role, platform_role, two_step_at) VALUES
        ('${ADMIN}', '${GG}', 'admin@example.com', 'h', 'superadmin', 'admin', now()),
        ('${AGENT}', '${GG}', 'agent@example.com', 'h', 'superadmin', 'support_agent', NULL),
        ('${NOROLE}', '${GG}', 'norole@example.com', 'h', 'superadmin', NULL, NULL);
      INSERT INTO platform_member_agencies (user_id, agency_id) VALUES ('${AGENT}', '${RD}');
      INSERT INTO login_challenges (user_id, code_hash, expires_at, consumed_at, via_shared) VALUES
        ('${SHERRY}', 'used', now() - interval '1 day', now() - interval '1 day', false),
        ('${ADMIN}', 'pending', now() + interval '10 minutes', NULL, true);
    `);
  });

  afterAll(async () => {
    await pg.close();
  });

  it("🔴 stops on a role value nobody knows, and changes nothing", async () => {
    await setRole(pg, NOROLE, "god"); // a hand edit: the draft had no CHECK
    await expect(pg.exec(MIGRATION)).rejects.toThrow(/users_platform_role_check/);
    // One round trip, one transaction: the renames before the CHECK went back too.
    expect(await storedRoles(pg)).toMatchObject({
      "sherry@example.com": "owner",
      "legacy@example.com": "billing_finance",
    });
    expect(await columns(pg, "login_challenges")).not.toContain("password_fp");
    await setRole(pg, NOROLE, null);
  });

  it("applies over it, and again, without complaint", async () => {
    await pg.exec(MIGRATION);
    await pg.exec(MIGRATION);
    const check = await pg.query(`SELECT 1 FROM pg_constraint WHERE conname = 'users_platform_role_check'`);
    expect(check.rows).toHaveLength(1);
  });

  it("🔴 renames the draft's roles — owner to superadmin, billing_finance to support agent — and moves nothing else", async () => {
    expect(await storedRoles(pg)).toEqual({
      "admin@example.com": "admin",
      "agent@example.com": "support_agent",
      "client@example.com": null,
      "legacy@example.com": "support_agent", // was billing_finance
      "norole@example.com": null, // reads as Superadmin
      "rj@example.com": null,
      "sherry@example.com": "superadmin", // was owner
    });
    const kept = await pg.query<{ user_id: string; agency_id: string }>(
      `SELECT user_id, agency_id FROM platform_member_agencies`,
    );
    expect(kept.rows).toEqual([{ user_id: AGENT, agency_id: RD }]);
    const twoStep = await pg.query<{ email: string }>(`SELECT email FROM users WHERE two_step_at IS NOT NULL`);
    expect(twoStep.rows).toEqual([{ email: "admin@example.com" }]);
  });

  it("adds started_at and password_fp to the codes already there, and leaves via_shared alone", async () => {
    expect(await columns(pg, "login_challenges")).toEqual([
      "id",
      "user_id",
      "code_hash",
      "expires_at",
      "attempts",
      "consumed_at",
      "via_shared",
      "ip",
      "created_at",
      "started_at",
      "password_fp",
    ]);
    const { rows } = await pg.query<{
      code_hash: string;
      via_shared: boolean;
      started_at: Date | null;
      password_fp: string | null;
    }>(`SELECT code_hash, via_shared, started_at, password_fp FROM login_challenges ORDER BY code_hash`);
    expect(rows.map((r) => [r.code_hash, r.via_shared, r.password_fp])).toEqual([
      ["pending", true, null],
      ["used", false, null],
    ]);
    expect(rows.every((r) => r.started_at instanceof Date)).toBe(true);

    // The new code's insert names no via_shared; the draft's default fills it.
    const added = await pg.query<{ via_shared: boolean }>(
      `INSERT INTO login_challenges (user_id, code_hash, expires_at, started_at, password_fp)
         VALUES ('${NOROLE}', 'new', now() + interval '10 minutes', now(), 'fp')
       RETURNING via_shared`,
    );
    expect(added.rows).toEqual([{ via_shared: false }]);
  });

  it("now refuses the draft's role names", async () => {
    await expect(setRole(pg, ADMIN, "owner")).rejects.toThrow(/users_platform_role_check/);
    await expect(setRole(pg, ADMIN, "billing_finance")).rejects.toThrow(/users_platform_role_check/);
    expect((await storedRoles(pg))["admin@example.com"]).toBe("admin");
  });
});
