import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, CLIENT_A, CLIENT_B, type TestDb } from "@/lib/metrics/__testdb__/harness";
import { askModels } from "./openai";

const ASK_MODELS = askModels();
import { DAILY_ASKS_PER_CLIENT, MAX_ANSWERS_PER_CLIENT } from "./ask/shared";

/**
 * The AI cost ledger against a real Postgres: the counting the answers
 * allowance stands on.
 *
 * 🔴 What only a database can show: that a question is reserved BEFORE the
 * model is called, and that a full answer in flight already holds its place
 * (the rule the agency's lock relies on — PGlite runs one transaction at a
 * time, so the lock itself is Neon's to show); that a request killed mid-call
 * counts toward the day but never the month; and that failed answers use none
 * of the month's answers while still counting toward the day — unless they
 * failed before any call was made, which counts toward nothing.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
}));

const { reserveAsk, finishUsage, readAllowance, recordUsage, monthUsageSummary } = await import("./ledger");

const GG = "00000000-0000-0000-0000-000000000001";
const NOW = new Date("2026-12-04T16:00:00Z");

async function seedClients(n: number) {
  await harness.db.execute(sql`DELETE FROM clients`);
  await harness.db.execute(sql`
    INSERT INTO clients (id, name, slug, agency_id, status)
    VALUES (${CLIENT_A}, 'Client A', 'client-a', ${GG}, 'active'),
           (${CLIENT_B}, 'Client B', 'client-b', ${GG}, 'active')
  `);
  for (let i = 2; i < n; i++) {
    await harness.db.execute(sql`
      INSERT INTO clients (name, slug, agency_id, status)
      VALUES (${`Client ${i}`}, ${`client-${i}`}, ${GG}, 'active')
    `);
  }
}

/** A finished answer from earlier this month, without going through the model. */
async function pastAnswer(opts: {
  clientId?: string;
  counted?: boolean;
  status?: string;
  tier?: "full" | "quick";
  at?: Date;
  /** Model calls made: one by default, as every answer that reached the model made. */
  calls?: number;
}) {
  await harness.db.execute(sql`
    INSERT INTO ai_usage (agency_id, client_id, feature, tier, model, status, counted, calls, created_at)
    VALUES (${GG}, ${opts.clientId ?? CLIENT_A}, 'ask', ${opts.tier ?? "full"}, ${ASK_MODELS.full},
            ${opts.status ?? "answered"}, ${opts.counted ?? true}, ${opts.calls ?? 1},
            ${(opts.at ?? new Date("2026-12-02T10:00:00Z")).toISOString()}::timestamptz)
  `);
}

const reserve = (over: { clientId?: string; now?: Date } = {}) =>
  reserveAsk({
    agencyId: GG,
    clientId: over.clientId ?? CLIENT_A,
    actor: "user-1",
    models: ASK_MODELS,
    now: over.now ?? NOW,
  });

beforeAll(async () => {
  harness = await createTestDb();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  await harness.db.execute(sql`DELETE FROM ai_usage`);
  await seedClients(2);
});

describe("reserving a question", () => {
  it("writes a started row before any model call, with the tier decided", async () => {
    const out = await reserve();
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.reservation.tier).toBe("full");

    const { rows } = (await harness.db.execute(
      sql`SELECT status, tier, model, counted, actor, agency_id FROM ai_usage`,
    )) as unknown as { rows: Record<string, unknown>[] };
    expect(rows).toEqual([
      { status: "started", tier: "full", model: ASK_MODELS.full, counted: false, actor: "user-1", agency_id: GG },
    ]);
    // The meter shown with it already includes this question.
    expect(out.reservation.allowance).toMatchObject({ pool: 200, agencyUsed: 1, clientUsed: 1, todayUsed: 1 });
  });

  it("sizes the pool on the agency's client accounts, archived ones left out", async () => {
    await seedClients(4);
    await harness.db.execute(sql`UPDATE clients SET status = 'archived' WHERE slug = 'client-3'`);
    const allowance = await readAllowance(GG, CLIENT_A, NOW);
    expect(allowance.pool).toBe(300);
  });

  it("switches to quick answers once the agency's month is used — and never stops for it", async () => {
    for (let i = 0; i < 200; i++) await pastAnswer({ clientId: i % 2 ? CLIENT_A : CLIENT_B });
    const out = await reserve();
    expect(out.ok && out.reservation.tier).toBe("quick");
    if (out.ok) expect(out.reservation.allowance.nextTier).toBe("quick");
  });

  it(`switches one client to quick answers at ${MAX_ANSWERS_PER_CLIENT}, with the pool still open for the rest`, async () => {
    await seedClients(10);
    await harness.db.execute(sql`
      INSERT INTO ai_usage (agency_id, client_id, feature, tier, model, status, counted, created_at)
      SELECT ${GG}, ${CLIENT_A}, 'ask', 'full', 'm', 'answered', true, '2026-12-02T10:00:00Z'::timestamptz
      FROM generate_series(1, ${MAX_ANSWERS_PER_CLIENT})
    `);
    expect((await reserve()).ok && (await reserve({ clientId: CLIENT_B }))).toMatchObject({
      ok: true,
      reservation: { tier: "full" },
    });
    const a = await reserve({ now: new Date(NOW.getTime() + 1000) });
    expect(a.ok && a.reservation.tier).toBe("quick");
  });

  it(`stops for the day at ${DAILY_ASKS_PER_CLIENT} questions about one client, counting every outcome`, async () => {
    const today = new Date("2026-12-04T09:00:00Z");
    for (let i = 0; i < DAILY_ASKS_PER_CLIENT; i++) {
      await pastAnswer({
        at: today,
        counted: false,
        status: ["failed", "cannot_answer", "clarify", "answered"][i % 4],
        tier: i % 2 ? "quick" : "full",
      });
    }
    const out = await reserve();
    expect(out).toMatchObject({ ok: false, reason: "daily_limit" });
    if (!out.ok) expect(out.allowance.nextTier).toBeNull();
    // Another client is unaffected.
    expect((await reserve({ clientId: CLIENT_B })).ok).toBe(true);
    // And tomorrow (UTC) it starts again.
    expect((await reserve({ now: new Date("2026-12-05T00:00:01Z") })).ok).toBe(true);
  });

  it("🔴 doesn't count a failure that never reached the AI toward the day — a broken key must not use it up", async () => {
    const today = new Date("2026-12-04T09:00:00Z");
    for (let i = 0; i < DAILY_ASKS_PER_CLIENT + 5; i++) {
      await pastAnswer({ at: today, counted: false, status: "failed", calls: 0 });
    }
    // One that failed after the model had already worked on it still counts.
    await pastAnswer({ at: today, counted: false, status: "failed", calls: 2 });
    const allowance = await readAllowance(GG, CLIENT_A, NOW);
    expect(allowance).toMatchObject({ todayUsed: 1, agencyUsed: 0, clientUsed: 0 });
    expect((await reserve()).ok).toBe(true);
  });

  it("counts last month's answers toward nothing", async () => {
    for (let i = 0; i < 200; i++) await pastAnswer({ at: new Date("2026-11-30T23:59:00Z") });
    const allowance = await readAllowance(GG, CLIENT_A, NOW);
    expect(allowance).toMatchObject({ agencyUsed: 0, clientUsed: 0, todayUsed: 0 });
  });

  it("🔴 counts a full answer still in flight as taken, so the next question cannot take it too", async () => {
    /*
     * PGlite runs one transaction at a time, so this cannot show the advisory
     * lock itself at work — on Neon the lock is what stops two reservations
     * reading the counts at once. What it does pin is the rule the lock relies
     * on: a `started` full answer already holds its place in the pool.
     */
    // 199 of 200 used: one full answer left.
    for (let i = 0; i < 199; i++) await pastAnswer({});
    const [a, b] = await Promise.all([reserve(), reserve({ clientId: CLIENT_B })]);
    const tiers = [a, b].map((r) => (r.ok ? r.reservation.tier : "refused")).sort();
    expect(tiers).toEqual(["full", "quick"]);
  });
});

describe("finishing a question", () => {
  it("records what the call used and cost, and counts only a full answered one", async () => {
    const out = await reserve();
    if (!out.ok) throw new Error("expected a reservation");
    await finishUsage(out.reservation.usageId, {
      status: "answered",
      counted: true,
      model: ASK_MODELS.full,
      servedModel: ASK_MODELS.full,
      calls: 2,
      usage: { inputTokens: 6000, outputTokens: 900, cacheReadTokens: 2000, cacheWriteTokens: 1500 },
      durationMs: 8123,
      now: NOW,
    });
    const { rows } = (await harness.db.execute(
      sql`SELECT status, counted, calls, input_tokens, output_tokens, cost_micros, duration_ms, finished_at FROM ai_usage`,
    )) as unknown as { rows: Record<string, unknown>[] };
    expect(rows[0]).toMatchObject({
      status: "answered",
      counted: true,
      calls: 2,
      input_tokens: 6000,
      output_tokens: 900,
      duration_ms: 8123,
    });
    // GPT-6.2 Sol: 6000×2 + 900×10 + 2000×0.1 + 1500×2.5.
    expect(Number(rows[0].cost_micros)).toBe(24_950);
    expect(rows[0].finished_at).not.toBeNull();
  });

  it("gives back the place of a failed full answer", async () => {
    const out = await reserve();
    if (!out.ok) throw new Error("expected a reservation");
    await finishUsage(out.reservation.usageId, {
      status: "failed",
      counted: false,
      model: ASK_MODELS.full,
      servedModel: null,
      calls: 1,
      usage: { inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 300,
      error: "Anthropic 529: overloaded",
    });
    const allowance = await readAllowance(GG, CLIENT_A, NOW);
    // Not toward the month; still toward the day.
    expect(allowance).toMatchObject({ agencyUsed: 0, clientUsed: 0, todayUsed: 1 });
  });

  it("gives back the day's place too when the failure made no call at all", async () => {
    const out = await reserve();
    if (!out.ok) throw new Error("expected a reservation");
    // Reserved and in flight: it holds its place in the day.
    expect((await readAllowance(GG, CLIENT_A, NOW)).todayUsed).toBe(1);
    await finishUsage(out.reservation.usageId, {
      status: "failed",
      counted: false,
      model: ASK_MODELS.full,
      servedModel: null,
      calls: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 120,
      error: "OpenAI 401: Incorrect API key provided",
    });
    expect(await readAllowance(GG, CLIENT_A, NOW)).toMatchObject({ agencyUsed: 0, clientUsed: 0, todayUsed: 0 });
  });

  it("stops holding a place for a request that was killed and never finished", async () => {
    const out = await reserve({ now: new Date(NOW.getTime() - 10 * 60_000) });
    expect(out.ok).toBe(true);
    const allowance = await readAllowance(GG, CLIENT_A, NOW);
    expect(allowance).toMatchObject({ agencyUsed: 0, todayUsed: 1 });
    // While it is recent, it holds its place.
    const fresh = await readAllowance(GG, CLIENT_A, new Date(NOW.getTime() - 9 * 60_000));
    expect(fresh.agencyUsed).toBe(1);
  });
});

describe("recording a written summary's cost", () => {
  it("writes one finished, uncounted row", async () => {
    await recordUsage({
      agencyId: GG,
      clientId: CLIENT_A,
      actor: "shared",
      feature: "summary",
      model: "claude-opus-5",
      status: "answered",
      calls: 1,
      usage: { inputTokens: 3000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 5000,
    });
    const { rows } = (await harness.db.execute(
      sql`SELECT feature, counted, cost_micros, actor FROM ai_usage`,
    )) as unknown as { rows: Record<string, unknown>[] };
    // 3000×5 + 600×25 on Opus 5.
    expect(rows).toEqual([{ feature: "summary", counted: false, cost_micros: 30_000, actor: "shared" }]);
    // A summary never uses an Ask answer.
    expect((await readAllowance(GG, CLIENT_A, new Date())).agencyUsed).toBe(0);
  });

  it("never throws, even with nowhere to write", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      recordUsage({
        agencyId: "not-a-uuid",
        clientId: null,
        actor: null,
        feature: "summary",
        model: "m",
        status: "answered",
        calls: 1,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 1,
      }),
    ).resolves.toBeUndefined();
    spy.mockRestore();
  });
});

describe("the month's usage, for the pilot's measurement", () => {
  it("separates full answers, quick ones, not-counted ones and summaries, with the average cost — this month only", async () => {
    const at = new Date("2026-12-03T10:00:00Z").toISOString();
    await harness.db.execute(sql`
      INSERT INTO ai_usage (agency_id, client_id, feature, tier, model, status, counted, cost_micros, created_at) VALUES
        (${GG}, ${CLIENT_A}, 'ask', 'full', 'm', 'answered', true, 50000, ${at}::timestamptz),
        (${GG}, ${CLIENT_A}, 'ask', 'full', 'm', 'answered', true, 70000, ${at}::timestamptz),
        (${GG}, ${CLIENT_A}, 'ask', 'quick', 'm', 'answered', false, 1200, ${at}::timestamptz),
        (${GG}, ${CLIENT_A}, 'ask', 'full', 'm', 'cannot_answer', false, 30000, ${at}::timestamptz),
        (${GG}, ${CLIENT_A}, 'summary', NULL, 'm', 'answered', false, 30000, ${at}::timestamptz),
        (${GG}, ${CLIENT_A}, 'ask', 'full', 'm', 'answered', true, 99000, '2027-01-01T00:00:00Z'::timestamptz)
    `);
    expect(await monthUsageSummary(GG, NOW)).toEqual({
      answers: 2,
      quickAnswers: 1,
      notCounted: 1,
      summaries: 1,
      costMicros: 181_200,
      avgFullAnswerMicros: 60_000,
    });
  });
});
