import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { aiUsage, askAnswers } from "./schema";

/**
 * Migration 0039, run for real against a Postgres shaped like production
 * before it: agencies and clients exist, nothing about AI does.
 *
 * What matters there:
 *   - 🔴 it changes nothing that was there and gives no agency or client a row —
 *     Reflexion and every other agency are untouched by it;
 *   - it builds the two tables exactly as schema.ts declares them, because the
 *     Ask route and the summary ledger write through schema.ts;
 *   - it runs twice without complaint, gives way to live traffic, and its undo
 *     line does what it says;
 *   - the database keeps a usage row tied to a real agency, keeps the cost of
 *     a client that is ever deleted, and drops a deleted client's questions.
 */

const MIGRATION = readFileSync(join(process.cwd(), "drizzle", "0039_ai_ask.sql"), "utf8");

const GG = "00000000-0000-0000-0000-000000000001";
const RD = "bbbbbbbb-0000-0000-0000-000000000002";
const GG_CLIENT = "cccccccc-0000-0000-0000-000000000001";
const RD_CLIENT = "cccccccc-0000-0000-0000-000000000002";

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
  slug      text NOT NULL UNIQUE,
  status    text NOT NULL DEFAULT 'active'
);
INSERT INTO agencies (id, name, slug) VALUES
  ('${GG}', 'Growth Guild', 'growth-guild'),
  ('${RD}', 'Reflexion Digital', 'reflexion-digital');
INSERT INTO clients (id, agency_id, name, slug) VALUES
  ('${GG_CLIENT}', '${GG}', 'GG Client', 'gg-client'),
  ('${RD_CLIENT}', '${RD}', 'IQ Laser Vision', 'iq-laser-vision');
`;

async function existing(pg: PGlite) {
  const tables = await pg.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`,
  );
  const cols = await pg.query<{ col: string }>(
    `SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable AS col
       FROM information_schema.columns WHERE table_name IN ('agencies', 'clients') ORDER BY 1`,
  );
  const rows = await pg.query(
    `SELECT 'agency' AS kind, id, name, NULL::uuid AS agency_id FROM agencies
     UNION ALL SELECT 'client', id, name, agency_id FROM clients ORDER BY 1, 2`,
  );
  return { tables: tables.rows.map((r) => r.table_name), columns: cols.rows.map((r) => r.col), rows: rows.rows };
}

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
    .columns.map((c) => [c.name, c.getSQLType(), c.notNull])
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

describe("0039_ai_ask.sql", () => {
  it("applies, and applies again without complaint", async () => {
    await pg.exec(MIGRATION);
    await pg.exec(MIGRATION);
    const { rows } = await pg.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name IN ('ai_usage', 'ask_answers') ORDER BY 1`,
    );
    expect(rows.map((r) => r.table_name)).toEqual(["ai_usage", "ask_answers"]);
  });

  it("builds both tables the way schema.ts declares them", async () => {
    expect(await builtColumns(pg, "ai_usage")).toEqual(declaredColumns(aiUsage));
    expect(await builtColumns(pg, "ask_answers")).toEqual(declaredColumns(askAnswers));
  });

  it("builds every index schema.ts declares, under its own name", async () => {
    const { rows } = await pg.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename IN ('ai_usage', 'ask_answers') AND indexname NOT LIKE '%_pkey' ORDER BY 1`,
    );
    expect(rows.map((r) => [r.indexname, r.indexdef.replace(/^.* USING btree /, "")])).toEqual([
      ["ai_usage_agency_created_idx", "(agency_id, created_at)"],
      ["ai_usage_client_created_idx", "(client_id, created_at)"],
      ["ask_answers_client_created_idx", "(client_id, created_at)"],
      ["ask_answers_thread_idx", "(thread_id, created_at)"],
    ]);
    const declared = [aiUsage, askAnswers].flatMap((t) => getTableConfig(t).indexes.map((i) => i.config.name));
    expect(rows.map((r) => r.indexname).sort()).toEqual([...declared].sort());
  });

  it("🔴 changes nothing that was already there, and gives no agency or client a row", async () => {
    const after = await existing(pg);
    expect(after.tables).toEqual([...before.tables, "ai_usage", "ask_answers"].sort());
    expect(after.columns).toEqual(before.columns);
    expect(after.rows).toEqual(before.rows);
    for (const t of ["ai_usage", "ask_answers"]) {
      const { rows } = await pg.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${t}`);
      expect(rows[0].n, t).toBe(0);
    }
  });

  it("gives way to live traffic rather than queueing behind it", () => {
    expect(MIGRATION).toMatch(/^SET lock_timeout = '500ms';$/m);
    expect(MIGRATION).not.toMatch(/\bBEGIN\b|\bCOMMIT\b|CONCURRENTLY/);
  });

  it("starts a usage row as 'started', uncounted and costing nothing", async () => {
    await pg.query(`INSERT INTO ai_usage (agency_id, client_id, feature, model) VALUES ($1, $2, 'ask', 'claude-opus-5-5')`, [
      GG,
      GG_CLIENT,
    ]);
    const { rows } = await pg.query<Record<string, unknown>>(`SELECT * FROM ai_usage`);
    expect(rows[0]).toMatchObject({ status: "started", counted: false, calls: 0, input_tokens: 0, finished_at: null });
    expect(Number(rows[0].cost_micros)).toBe(0);
  });

  it("refuses a usage row for an agency that doesn't exist", async () => {
    await expect(
      pg.query(`INSERT INTO ai_usage (agency_id, feature, model) VALUES ('eeeeeeee-0000-0000-0000-000000000009', 'ask', 'm')`),
    ).rejects.toThrow(/foreign key/);
  });

  it("keeps the cost when a client goes, and drops that client's questions", async () => {
    const { rows: usage } = await pg.query<{ id: string }>(`SELECT id FROM ai_usage LIMIT 1`);
    await pg.query(
      `INSERT INTO ask_answers (client_id, agency_id, usage_id, thread_id, question, status, tier)
       VALUES ($1, $2, $3, gen_random_uuid(), 'How did Meta do?', 'answered', 'full')`,
      [GG_CLIENT, GG, usage[0].id],
    );
    await pg.query(`DELETE FROM clients WHERE id = $1`, [GG_CLIENT]);
    const kept = await pg.query<{ client_id: string | null }>(`SELECT client_id FROM ai_usage`);
    expect(kept.rows).toEqual([{ client_id: null }]);
    const answers = await pg.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ask_answers`);
    expect(answers.rows[0].n).toBe(0);
  });

  it("undoes cleanly with the line in its header, and can be applied again after", async () => {
    const undo = MIGRATION.match(/--\s+(DROP TABLE IF EXISTS [^;]+;)/);
    expect(undo).not.toBeNull();
    await pg.exec(undo![1]);
    const { rows } = await pg.query(
      `SELECT table_name FROM information_schema.tables WHERE table_name IN ('ai_usage', 'ask_answers')`,
    );
    expect(rows).toEqual([]);
    await pg.exec(MIGRATION);
    const again = await pg.query(
      `SELECT table_name FROM information_schema.tables WHERE table_name IN ('ai_usage', 'ask_answers')`,
    );
    expect(again.rows).toHaveLength(2);
  });
});
