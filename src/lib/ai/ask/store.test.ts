import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, CLIENT_A, CLIENT_B, type TestDb } from "@/lib/metrics/__testdb__/harness";

/**
 * The conversation a follow-up carries, against a real Postgres.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
}));

const { threadTurns } = await import("./store");

const GG = "00000000-0000-0000-0000-000000000001";
const THREAD = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";

async function turn(n: number, opts: { clientId?: string; status?: string } = {}) {
  const at = new Date(Date.UTC(2026, 11, 4, 10, n)).toISOString();
  await harness.db.execute(sql`
    INSERT INTO ask_answers (client_id, agency_id, thread_id, question, answer, status, tier, created_at)
    VALUES (${opts.clientId ?? CLIENT_A}, ${GG}, ${THREAD}, ${`Q${n}`}, ${`A${n}`}, ${opts.status ?? "answered"}, 'full', ${at}::timestamptz)
  `);
}

beforeAll(async () => {
  harness = await createTestDb();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  await harness.db.execute(sql`DELETE FROM ask_answers`);
});

describe("threadTurns", () => {
  it("🔴 carries the NEWEST turns of a long conversation, oldest first", async () => {
    for (let n = 1; n <= 24; n++) await turn(n);
    const turns = await threadTurns(CLIENT_A, THREAD);
    expect(turns).toHaveLength(20);
    expect(turns[0]).toEqual({ question: "Q5", answer: "A5" });
    // What the engine keeps — the last three — is what was just asked.
    expect(turns.slice(-3).map((t) => t.question)).toEqual(["Q22", "Q23", "Q24"]);
  });

  it("leaves out failed and can't-answer turns, which give the model nothing to build on", async () => {
    await turn(1);
    await turn(2, { status: "failed" });
    await turn(3, { status: "cannot_answer" });
    await turn(4, { status: "clarify" });
    expect((await threadTurns(CLIENT_A, THREAD)).map((t) => t.question)).toEqual(["Q1", "Q4"]);
  });

  it("brings nothing from another client's conversation, whatever the thread id", async () => {
    await turn(1, { clientId: CLIENT_B });
    expect(await threadTurns(CLIENT_A, THREAD)).toEqual([]);
  });
});
