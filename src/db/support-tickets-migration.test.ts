import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { supportMessages, supportTickets } from "./schema";

/**
 * Migration 0036, run for real against a Postgres shaped like production
 * before it: agencies and clients exist, nothing about support does.
 *
 * Hand-written migrations are not in drizzle's journal, so nothing else runs
 * this file before it reaches production. What matters there: it runs twice
 * without complaint, touches nothing that already exists, numbers the first
 * ticket #1001 — and never restarts that count on a re-run, which would hand
 * out a number that is already taken.
 */

const MIGRATION = readFileSync(join(process.cwd(), "drizzle", "0036_support_tickets.sql"), "utf8");

const GG = "aaaaaaaa-0000-0000-0000-000000000001";
const RD = "bbbbbbbb-0000-0000-0000-000000000002";
const IQ = "cccccccc-0000-0000-0000-000000000001"; // a Reflexion client
const GG_ADS = "cccccccc-0000-0000-0000-000000000002"; // a Growth Guild client

const BEFORE = `
CREATE TABLE agencies (
  id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL
);
CREATE TABLE clients (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id uuid NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  name      text NOT NULL,
  slug      text NOT NULL UNIQUE
);
INSERT INTO agencies (id, name, slug) VALUES
  ('${GG}', 'Growth Guild', 'growth-guild'),
  ('${RD}', 'Reflexion Digital', 'reflexion-digital');
INSERT INTO clients (id, agency_id, name, slug) VALUES
  ('${IQ}', '${RD}', 'IQ Laser Vision', 'iq-laser-vision'),
  ('${GG_ADS}', '${GG}', 'GG ads', 'gg-ads');
`;

/** Every table, column, type and row in the database, to prove what didn't move. */
async function existing(pg: PGlite) {
  const tables = await pg.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`,
  );
  const cols = await pg.query<{ col: string }>(
    `SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable AS col
       FROM information_schema.columns WHERE table_name IN ('agencies', 'clients') ORDER BY 1`,
  );
  const rows = await pg.query(
    `SELECT 'agency' AS kind, id, name, slug, NULL::uuid AS agency_id FROM agencies
     UNION ALL SELECT 'client', id, name, slug, agency_id FROM clients ORDER BY 1, 2`,
  );
  return { tables: tables.rows.map((r) => r.table_name), columns: cols.rows.map((r) => r.col), rows: rows.rows };
}

async function columns(pg: PGlite, table: string): Promise<string[]> {
  const { rows } = await pg.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((r) => r.column_name);
}

async function enumValues(pg: PGlite, type: string): Promise<string[]> {
  const { rows } = await pg.query<{ v: string }>(
    `SELECT e.enumlabel AS v FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = $1 ORDER BY e.enumsortorder`,
    [type],
  );
  return rows.map((r) => r.v);
}

async function openTicket(pg: PGlite, agencyId: string, clientId: string | null = null) {
  const { rows } = await pg.query<{
    id: string;
    number: number;
    category: string;
    priority: string;
    status: string;
    last_message_from_support: boolean;
  }>(
    `INSERT INTO support_tickets (agency_id, client_id, subject) VALUES ($1, $2, 'Leads missing')
     RETURNING id, number, category, priority::text AS priority, status::text AS status, last_message_from_support`,
    [agencyId, clientId],
  );
  return rows[0];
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

describe("0036_support_tickets.sql", () => {
  it("applies, and applies again without complaint", async () => {
    await pg.exec(MIGRATION);
    await pg.exec(MIGRATION);

    expect(await enumValues(pg, "support_ticket_status")).toEqual(["open", "in_progress", "resolved"]);
    expect(await enumValues(pg, "support_ticket_priority")).toEqual(["normal", "high", "urgent"]);
    expect(await columns(pg, "support_tickets")).toEqual([
      "id",
      "number",
      "agency_id",
      "client_id",
      "subject",
      "category",
      "priority",
      "status",
      "created_by_user_id",
      "created_by_name",
      "created_by_email",
      "created_at",
      "updated_at",
      "last_message_at",
      "last_message_from_support",
      "resolved_at",
    ]);
    expect(await columns(pg, "support_messages")).toEqual([
      "id",
      "ticket_id",
      "author_user_id",
      "author_name",
      "author_email",
      "from_support",
      "body",
      "created_at",
    ]);

    const { rows } = await pg.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename IN ('support_tickets', 'support_messages') AND indexname NOT LIKE '%_pkey' ORDER BY 1`,
    );
    expect(rows.map((r) => [r.indexname, r.indexdef.replace(/^.* USING btree /, "")])).toEqual([
      ["support_messages_ticket_idx", "(ticket_id, created_at)"],
      ["support_tickets_agency_idx", "(agency_id, last_message_at DESC)"],
      ["support_tickets_number_idx", "(number)"],
      ["support_tickets_status_idx", "(status, last_message_at DESC)"],
    ]);
    expect(rows.find((r) => r.indexname === "support_tickets_number_idx")?.indexdef).toMatch(/^CREATE UNIQUE INDEX/);
  });

  it("builds both tables the way schema.ts declares them", async () => {
    expect(await builtColumns(pg, "support_tickets")).toEqual(declaredColumns(supportTickets));
    expect(await builtColumns(pg, "support_messages")).toEqual(declaredColumns(supportMessages));
    const declared = [supportTickets, supportMessages].flatMap((t) => getTableConfig(t).indexes.map((i) => i.config.name));
    const { rows } = await pg.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename IN ('support_tickets', 'support_messages')`,
    );
    expect(rows.map((r) => r.indexname)).toEqual(expect.arrayContaining(declared));
  });

  it("changes nothing that was already there", async () => {
    const after = await existing(pg);
    expect(after.tables).toEqual([...before.tables, "support_messages", "support_tickets"]);
    expect(after.columns).toEqual(before.columns);
    expect(after.rows).toEqual(before.rows);
  });

  it("numbers the first ticket #1001, and a re-run never restarts the count", async () => {
    const first = await openTicket(pg, RD, IQ);
    expect(first).toMatchObject({
      number: 1001,
      category: "other",
      priority: "normal",
      status: "open",
      last_message_from_support: false,
    });
    expect((await openTicket(pg, GG)).number).toBe(1002);

    // Run again once tickets exist: the count carries on rather than starting
    // over at 1001, which the unique index would refuse.
    await pg.exec(MIGRATION);
    expect((await openTicket(pg, RD)).number).toBe(1003);
  });

  it("keeps a ticket when its client goes, and removes it with its thread when its agency goes", async () => {
    const ticket = await openTicket(pg, RD, IQ);
    await pg.query(`INSERT INTO support_messages (ticket_id, body) VALUES ($1, 'First message')`, [ticket.id]);

    await pg.exec(`DELETE FROM clients WHERE id = '${IQ}'`);
    const kept = await pg.query<{ client_id: string | null }>(`SELECT client_id FROM support_tickets WHERE id = $1`, [
      ticket.id,
    ]);
    expect(kept.rows).toEqual([{ client_id: null }]);

    await pg.exec(`DELETE FROM agencies WHERE id = '${RD}'`);
    const { rows } = await pg.query<{ agency_id: string; messages: number }>(
      `SELECT agency_id, (SELECT COUNT(*)::int FROM support_messages) AS messages FROM support_tickets`,
    );
    expect(rows).toEqual([{ agency_id: GG, messages: 0 }]);
  });

  it("gives way to live traffic: the session that ran it waits at most 500ms for a lock", async () => {
    await pg.exec(`RESET lock_timeout`);
    await pg.exec(MIGRATION);
    const { rows } = await pg.query<{ lock_timeout: string }>(`SHOW lock_timeout`);
    expect(rows[0].lock_timeout).toBe("500ms");
  });

  it("undoes as its header says, and applies again from there", async () => {
    // The two statements in the header, read out of the comment itself.
    const undo = MIGRATION.split("\n")
      .filter((l) => /^--\s+DROP (TABLE|TYPE) IF EXISTS /.test(l))
      .map((l) => l.replace(/^--\s+/, ""));
    expect(undo).toHaveLength(2);
    await pg.exec(undo.join("\n"));

    const after = await existing(pg);
    expect(after.tables).toEqual(before.tables);
    const types = await pg.query(
      `SELECT typname FROM pg_type WHERE typname IN ('support_ticket_status', 'support_ticket_priority')`,
    );
    expect(types.rows).toEqual([]);

    await pg.exec(MIGRATION);
    expect((await openTicket(pg, GG)).number).toBe(1001);
  });
});
