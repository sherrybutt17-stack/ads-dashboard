import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { agencyBilling, stripeEvents } from "./schema";

/**
 * Migration 0038, run for real against a Postgres shaped like production
 * before it: agencies, users and clients exist, nothing about Verispend does.
 *
 * Hand-written migrations are not in drizzle's journal, so nothing else runs
 * this file before it reaches production. What matters there:
 *
 *   - 🔴 it gives every EXISTING agency nothing. No row is how Reflexion and
 *     Growth Guild stay off the self-serve plans, so the file must create the
 *     tables and insert nothing;
 *   - 🔴 it lands BEFORE the code: sign-up writes agency_billing inside its
 *     transaction, so the table it builds has to be the one schema.ts declares;
 *   - it runs twice without complaint, gives way to live traffic
 *     (lock_timeout), and the undo line in its header does what it says;
 *   - the database itself keeps a card number out (card_last4 is 4 digits or
 *     nothing) and keeps one Stripe customer to one agency.
 */

const MIGRATION = readFileSync(join(process.cwd(), "drizzle", "0038_verispend_billing.sql"), "utf8");

const GG = "aaaaaaaa-0000-0000-0000-000000000001"; // the platform team's own agency
const RD = "bbbbbbbb-0000-0000-0000-000000000002"; // Reflexion Digital
const NEWCO = "dddddddd-0000-0000-0000-000000000003"; // signs up after 0038
const OTHERCO = "dddddddd-0000-0000-0000-000000000004"; // signs up after 0038
const SHERRY = "11111111-0000-0000-0000-000000000001"; // superadmin
const RJ = "11111111-0000-0000-0000-000000000002"; // Reflexion's agency login
const OWNER = "11111111-0000-0000-0000-000000000003"; // NEWCO's sign-up
const OTHER_OWNER = "11111111-0000-0000-0000-000000000004"; // OTHERCO's sign-up
const IQ = "cccccccc-0000-0000-0000-000000000001"; // a Reflexion client

/** Production before 0038, as far as 0038 can see it: its two foreign keys and a client. */
const BEFORE = `
CREATE TYPE user_role AS ENUM ('staff', 'client', 'superadmin', 'agency');
CREATE TABLE agencies (
  id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL
);
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  email         text NOT NULL,
  password_hash text NOT NULL,
  role          user_role NOT NULL DEFAULT 'client',
  platform_role text
);
CREATE UNIQUE INDEX users_email_key ON users (email);
CREATE TABLE clients (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id uuid NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  name      text NOT NULL,
  slug      text NOT NULL UNIQUE,
  status    text NOT NULL DEFAULT 'active'
);
INSERT INTO agencies (id, name, slug) VALUES
  ('${GG}', 'Growth Guild', 'growth-guild'),
  ('${RD}', 'Reflexion Digital', 'reflexion-digital');
INSERT INTO users (id, agency_id, email, password_hash, role) VALUES
  ('${SHERRY}', '${GG}', 'sherry@example.com', 'h', 'superadmin'),
  ('${RJ}', '${RD}', 'rj@example.com', 'h', 'agency');
INSERT INTO clients (id, agency_id, name, slug) VALUES
  ('${IQ}', '${RD}', 'IQ Laser Vision', 'iq-laser-vision');
`;

/** Every table, column, type and row that was there before, to prove none of it moved. */
async function existing(pg: PGlite) {
  const tables = await pg.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`,
  );
  const cols = await pg.query<{ col: string }>(
    `SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' ||
            COALESCE(column_default, '-') AS col
       FROM information_schema.columns WHERE table_name IN ('agencies', 'users', 'clients') ORDER BY 1`,
  );
  const constraints = await pg.query<{ c: string }>(
    `SELECT conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS c
       FROM pg_constraint WHERE conrelid::regclass::text IN ('agencies', 'users', 'clients') ORDER BY 1`,
  );
  const rows = await pg.query(
    `SELECT 'agency' AS kind, id, name, slug, NULL::uuid AS agency_id FROM agencies
     UNION ALL SELECT 'user', id, email, role::text, agency_id FROM users
     UNION ALL SELECT 'client', id, name, slug, agency_id FROM clients ORDER BY 1, 2`,
  );
  return {
    tables: tables.rows.map((r) => r.table_name),
    columns: cols.rows.map((r) => r.col),
    constraints: constraints.rows.map((r) => r.c),
    rows: rows.rows,
  };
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

async function count(pg: PGlite, sql: string): Promise<number> {
  const { rows } = await pg.query<{ n: number }>(sql);
  return rows[0].n;
}

/** What a sign-up does after 0038: an agency, its owner, and the row that gates them. */
async function signUp(pg: PGlite, agencyId: string, userId: string, slug: string) {
  await pg.exec(`
    INSERT INTO agencies (id, name, slug) VALUES ('${agencyId}', '${slug}', '${slug}');
    INSERT INTO users (id, agency_id, email, password_hash, role)
      VALUES ('${userId}', '${agencyId}', '${slug}@example.com', 'h', 'agency');
    INSERT INTO agency_billing (agency_id, owner_user_id) VALUES ('${agencyId}', '${userId}');
  `);
}

let pg: PGlite;
let before: Awaited<ReturnType<typeof existing>>;

beforeAll(async () => {
  pg = await PGlite.create();
  await pg.exec(BEFORE);
  before = await existing(pg);
});

afterAll(async () => {
  await pg.close();
});

describe("0038_verispend_billing.sql", () => {
  it("applies, and applies again without complaint", async () => {
    await pg.exec(MIGRATION);
    await pg.exec(MIGRATION);

    const { rows } = await pg.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name IN ('agency_billing', 'stripe_events') ORDER BY 1`,
    );
    expect(rows.map((r) => r.table_name)).toEqual(["agency_billing", "stripe_events"]);
  });

  it("builds both tables the way schema.ts declares them", async () => {
    expect(await builtColumns(pg, "agency_billing")).toEqual(declaredColumns(agencyBilling));
    expect(await builtColumns(pg, "stripe_events")).toEqual(declaredColumns(stripeEvents));
  });

  it("builds the unique indexes plain — never partial — and the event index", async () => {
    const { rows } = await pg.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename IN ('agency_billing', 'stripe_events') AND indexname NOT LIKE '%_pkey' ORDER BY 1`,
    );
    expect(rows.map((r) => [r.indexname, r.indexdef.replace(/^.* USING btree /, "")])).toEqual([
      ["agency_billing_customer_key", "(stripe_customer_id)"],
      ["agency_billing_subscription_key", "(stripe_subscription_id)"],
      ["stripe_events_received_idx", "(received_at)"],
    ]);
    for (const name of ["agency_billing_customer_key", "agency_billing_subscription_key"]) {
      expect(rows.find((r) => r.indexname === name)?.indexdef).toMatch(/^CREATE UNIQUE INDEX/);
    }
    // Every index schema.ts declares on these tables is there under its own name.
    const declared = [agencyBilling, stripeEvents].flatMap((t) => getTableConfig(t).indexes.map((i) => i.config.name));
    expect(rows.map((r) => r.indexname)).toEqual(expect.arrayContaining(declared));
  });

  it("🔴 changes nothing that was already there, and gives no existing agency a row", async () => {
    const after = await existing(pg);
    expect(after.tables).toEqual([...before.tables, "agency_billing", "stripe_events"].sort());
    expect(after.columns).toEqual(before.columns);
    expect(after.constraints).toEqual(before.constraints);
    expect(after.rows).toEqual(before.rows);
    // No row = not on Verispend billing: Reflexion and Growth Guild stay exempt.
    expect(await count(pg, `SELECT COUNT(*)::int AS n FROM agency_billing`)).toBe(0);
    expect(await count(pg, `SELECT COUNT(*)::int AS n FROM stripe_events`)).toBe(0);
  });

  it("starts a new sign-up at needs_plan, with nothing from Stripe yet", async () => {
    await signUp(pg, NEWCO, OWNER, "newco");
    const { rows } = await pg.query<Record<string, unknown>>(`SELECT * FROM agency_billing WHERE agency_id = $1`, [
      NEWCO,
    ]);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({ agency_id: NEWCO, owner_user_id: OWNER, status: "needs_plan" });
    for (const [k, v] of Object.entries(row)) {
      if (["agency_id", "owner_user_id", "status", "created_at", "updated_at"].includes(k)) continue;
      expect(v, k).toBeNull();
    }
    expect(row.created_at).toBeInstanceOf(Date);
    expect(row.updated_at).toBeInstanceOf(Date);
  });

  it("refuses anything but the last 4 digits in card_last4", async () => {
    await expect(
      pg.query(`UPDATE agency_billing SET card_last4 = '42424242' WHERE agency_id = $1`, [NEWCO]),
    ).rejects.toThrow(/agency_billing_card_last4_check/);
    await expect(pg.query(`UPDATE agency_billing SET card_last4 = '42a2' WHERE agency_id = $1`, [NEWCO])).rejects.toThrow(
      /agency_billing_card_last4_check/,
    );
    await pg.query(`UPDATE agency_billing SET card_last4 = '4242' WHERE agency_id = $1`, [NEWCO]);
    await pg.query(`UPDATE agency_billing SET card_last4 = NULL WHERE agency_id = $1`, [NEWCO]);
  });

  it("keeps one Stripe customer and one subscription to one agency, and lets any number have none", async () => {
    await signUp(pg, OTHERCO, OTHER_OWNER, "otherco");
    // Both rows have no customer and no subscription yet: NULLs never collide.
    expect(
      await count(pg, `SELECT COUNT(*)::int AS n FROM agency_billing WHERE stripe_customer_id IS NULL`),
    ).toBe(2);

    await pg.query(
      `UPDATE agency_billing SET stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_1' WHERE agency_id = $1`,
      [NEWCO],
    );
    await expect(
      pg.query(`UPDATE agency_billing SET stripe_customer_id = 'cus_1' WHERE agency_id = $1`, [OTHERCO]),
    ).rejects.toThrow(/agency_billing_customer_key/);
    await expect(
      pg.query(`UPDATE agency_billing SET stripe_subscription_id = 'sub_1' WHERE agency_id = $1`, [OTHERCO]),
    ).rejects.toThrow(/agency_billing_subscription_key/);
    await pg.query(`UPDATE agency_billing SET stripe_customer_id = 'cus_2' WHERE agency_id = $1`, [OTHERCO]);
  });

  it("refuses a row for an agency that doesn't exist", async () => {
    await expect(
      pg.query(`INSERT INTO agency_billing (agency_id) VALUES ('eeeeeeee-0000-0000-0000-000000000009')`),
    ).rejects.toThrow(/foreign key/);
  });

  it("forgets the owner when their login goes, and the whole row when the agency goes", async () => {
    await pg.query(`DELETE FROM users WHERE id = $1`, [OWNER]);
    const kept = await pg.query<{ owner_user_id: string | null; status: string }>(
      `SELECT owner_user_id, status FROM agency_billing WHERE agency_id = $1`,
      [NEWCO],
    );
    expect(kept.rows).toEqual([{ owner_user_id: null, status: "needs_plan" }]);

    await pg.query(`DELETE FROM agencies WHERE id = $1`, [NEWCO]);
    const { rows } = await pg.query<{ agency_id: string }>(`SELECT agency_id FROM agency_billing ORDER BY 1`);
    expect(rows).toEqual([{ agency_id: OTHERCO }]);
  });

  it("records a Stripe event once: a repeated id is refused", async () => {
    await pg.query(`INSERT INTO stripe_events (event_id, type, livemode) VALUES ('evt_1', 'invoice.paid', false)`);
    const { rows } = await pg.query<Record<string, unknown>>(`SELECT * FROM stripe_events`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_id: "evt_1", status: "processing", attempts: 1, agency_id: null });
    await expect(
      pg.query(`INSERT INTO stripe_events (event_id, type, livemode) VALUES ('evt_1', 'invoice.paid', false)`),
    ).rejects.toThrow(/stripe_events_pkey/);
    // livemode is required: an event of unknown mode can't be told apart.
    await expect(pg.query(`INSERT INTO stripe_events (event_id, type) VALUES ('evt_2', 'invoice.paid')`)).rejects.toThrow(
      /livemode/,
    );
  });

  it("re-runs over tables that already hold rows without touching them", async () => {
    const snapshot = async () => ({
      billing: (await pg.query(`SELECT * FROM agency_billing ORDER BY agency_id`)).rows,
      events: (await pg.query(`SELECT * FROM stripe_events ORDER BY event_id`)).rows,
    });
    const was = await snapshot();
    await pg.exec(MIGRATION);
    expect(await snapshot()).toEqual(was);
  });

  it("gives way to live traffic: the session that ran it waits at most 500ms for a lock", async () => {
    await pg.exec(`RESET lock_timeout`);
    await pg.exec(MIGRATION);
    const { rows } = await pg.query<{ lock_timeout: string }>(`SHOW lock_timeout`);
    expect(rows[0].lock_timeout).toBe("500ms");
  });

  it("undoes as its header says, and applies again from there", async () => {
    // The statement in the header, read out of the comment itself.
    const undo = MIGRATION.split("\n")
      .filter((l) => /^--\s+DROP (TABLE|TYPE) IF EXISTS /.test(l))
      .map((l) => l.replace(/^--\s+/, ""));
    expect(undo).toEqual(["DROP TABLE IF EXISTS stripe_events, agency_billing;"]);
    await pg.exec(undo.join("\n"));

    const after = await existing(pg);
    expect(after.tables).toEqual(before.tables);
    expect(after.columns).toEqual(before.columns);
    expect(after.constraints).toEqual(before.constraints);

    await pg.exec(MIGRATION);
    expect(await builtColumns(pg, "agency_billing")).toEqual(declaredColumns(agencyBilling));
    expect(await builtColumns(pg, "stripe_events")).toEqual(declaredColumns(stripeEvents));
    expect(await count(pg, `SELECT COUNT(*)::int AS n FROM agency_billing`)).toBe(0);
  });
});
