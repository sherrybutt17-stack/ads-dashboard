import { and, eq, gte, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { aiUsage } from "@/db/schema";
import { costMicros, type TokenUsage } from "./usage";
import {
  decideTier,
  poolSize,
  utcDayStart,
  utcMonthStart,
  utcNextDayStart,
  utcNextMonthStart,
  type AskCounts,
} from "./ask/limits";
import {
  DAILY_ASKS_PER_CLIENT,
  MAX_ANSWERS_PER_CLIENT,
  type AskAllowanceView,
  type AskStatus,
  type AskTier,
} from "./ask/shared";

/**
 * The AI cost ledger: one `ai_usage` row per AI request, and the counting the
 * answers allowance is built on.
 *
 * ── 🔴 Why a row is written BEFORE the model is called ──────────────────
 *
 * The allowance is counted from these rows. Write the row only after the call
 * returns and two teammates asking at once both see room for one more full
 * answer, and both get one; a request killed mid-call leaves no trace and the
 * 40-a-day guard never sees it. So Ask reserves first — counts and inserts a
 * `started` row inside one short transaction holding the agency's lock — then
 * calls the model OUTSIDE any transaction (a held transaction would pin a
 * pooled connection for the length of the call), then finishes the row.
 *
 * A row still `started` after `IN_FLIGHT_MINUTES` was killed: it counts toward
 * the day (the call was made) but never toward the month's answers.
 *
 * A row finished `failed` with no call made — the key turned down, the
 * service down or busy before anything ran — counts toward nothing: it cost
 * nothing, and a broken key must not use up a client's day.
 */

/** How long a `started` full answer holds its place in the pool. */
const IN_FLIGHT_MINUTES = 5;

export type AiFeature = "ask" | "summary";

export interface Reservation {
  usageId: string;
  tier: AskTier;
  allowance: AskAllowanceView;
}

export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; reason: "daily_limit"; allowance: AskAllowanceView };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Runner = typeof db | Tx;

/** Every count the allowance needs, in one round trip. */
async function readCounts(
  run: Runner,
  agencyId: string,
  clientId: string,
  now: Date,
): Promise<AskCounts> {
  // ISO strings cast in SQL, not Date parameters: every driver this runs on
  // (Neon, node-postgres, PGlite in tests) reads them the same way.
  const month = utcMonthStart(now).toISOString();
  const day = utcDayStart(now).toISOString();
  const inFlightSince = new Date(now.getTime() - IN_FLIGHT_MINUTES * 60_000).toISOString();

  /*
   * A full answer in flight holds its place, or two requests at the edge of
   * the pool would both see room. One that never finished stops holding it
   * after IN_FLIGHT_MINUTES.
   */
  const result = await run.execute(sql`
    SELECT
      (SELECT COUNT(*)::int FROM ai_usage
        WHERE agency_id = ${agencyId} AND feature = 'ask' AND created_at >= ${month}::timestamptz
          AND (counted OR (status = 'started' AND tier = 'full' AND created_at >= ${inFlightSince}::timestamptz)))
        AS agency_answers,
      (SELECT COUNT(*)::int FROM ai_usage
        WHERE client_id = ${clientId} AND feature = 'ask' AND created_at >= ${month}::timestamptz
          AND (counted OR (status = 'started' AND tier = 'full' AND created_at >= ${inFlightSince}::timestamptz)))
        AS client_answers,
      (SELECT COUNT(*)::int FROM ai_usage
        WHERE client_id = ${clientId} AND feature = 'ask' AND created_at >= ${day}::timestamptz
          AND NOT (status = 'failed' AND calls = 0))
        AS client_today,
      (SELECT COUNT(*)::int FROM clients
        WHERE agency_id = ${agencyId} AND status <> 'archived')
        AS client_accounts
  `);
  // `.rows` on Neon, node-postgres and PGlite alike; an array on none of them,
  // but read defensively, as the summary store does.
  const rows =
    (result as unknown as { rows?: Array<Record<string, number>> }).rows ??
    (result as unknown as Array<Record<string, number>>);
  const r = rows[0] ?? {};
  return {
    agencyAnswers: Number(r.agency_answers ?? 0),
    clientAnswers: Number(r.client_answers ?? 0),
    clientToday: Number(r.client_today ?? 0),
    clientAccounts: Number(r.client_accounts ?? 0),
  };
}

function allowanceView(counts: AskCounts, now: Date): AskAllowanceView {
  const decision = decideTier(counts);
  return {
    pool: poolSize(counts.clientAccounts),
    agencyUsed: counts.agencyAnswers,
    clientUsed: counts.clientAnswers,
    clientCap: MAX_ANSWERS_PER_CLIENT,
    todayUsed: counts.clientToday,
    dailyCap: DAILY_ASKS_PER_CLIENT,
    nextTier: decision.ok ? decision.tier : null,
    resetsAt: utcNextMonthStart(now).toISOString(),
    dayResetsAt: utcNextDayStart(now).toISOString(),
  };
}

/** Where the allowance stands, for the page. Read-only; takes no lock. */
export async function readAllowance(
  agencyId: string,
  clientId: string,
  now: Date = new Date(),
): Promise<AskAllowanceView> {
  return allowanceView(await readCounts(db, agencyId, clientId, now), now);
}

/**
 * Claims a place for one question: decides its tier under the agency's lock
 * and writes the `started` row. Throws if the ledger cannot be written —
 * 🔴 fail closed: an allowance that cannot be counted is not an allowance.
 */
export async function reserveAsk(opts: {
  agencyId: string;
  clientId: string;
  actor: string | null;
  models: Record<AskTier, string>;
  now?: Date;
}): Promise<ReserveResult> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-ask:${opts.agencyId}`}, 0))`,
    );
    const counts = await readCounts(tx, opts.agencyId, opts.clientId, now);
    const decision = decideTier(counts);
    if (!decision.ok) {
      return { ok: false as const, reason: "daily_limit" as const, allowance: allowanceView(counts, now) };
    }

    const [row] = await tx
      .insert(aiUsage)
      .values({
        createdAt: now,
        agencyId: opts.agencyId,
        clientId: opts.clientId,
        actor: opts.actor,
        feature: "ask",
        tier: decision.tier,
        model: opts.models[decision.tier],
        status: "started",
      })
      .returning({ id: aiUsage.id });

    // The view after this question, so the meter the page shows is current.
    const after: AskCounts = {
      ...counts,
      clientToday: counts.clientToday + 1,
      agencyAnswers: counts.agencyAnswers + (decision.tier === "full" ? 1 : 0),
      clientAnswers: counts.clientAnswers + (decision.tier === "full" ? 1 : 0),
    };
    return {
      ok: true as const,
      reservation: { usageId: row.id, tier: decision.tier, allowance: allowanceView(after, now) },
    };
  });
}

export interface UsageOutcome {
  status: Exclude<AskStatus, never>;
  counted: boolean;
  model: string;
  servedModel: string | null;
  calls: number;
  usage: TokenUsage;
  durationMs: number;
  error?: string | null;
  now?: Date;
}

/** Finishes a reserved row with what the call actually used and cost. */
export async function finishUsage(usageId: string, out: UsageOutcome): Promise<void> {
  await db
    .update(aiUsage)
    .set({
      status: out.status,
      counted: out.counted,
      servedModel: out.servedModel,
      calls: out.calls,
      inputTokens: out.usage.inputTokens,
      outputTokens: out.usage.outputTokens,
      cacheReadTokens: out.usage.cacheReadTokens,
      cacheWriteTokens: out.usage.cacheWriteTokens,
      costMicros: costMicros(out.servedModel ?? out.model, out.usage),
      durationMs: out.durationMs,
      error: out.error ? out.error.slice(0, 500) : null,
      finishedAt: out.now ?? new Date(),
    })
    .where(eq(aiUsage.id, usageId));
}

/**
 * One finished row in one write, for features with no allowance to reserve —
 * the written summary. Never throws: recording the cost of a draft must never
 * cost the draft.
 */
export async function recordUsage(opts: {
  agencyId: string;
  clientId: string | null;
  actor: string | null;
  feature: AiFeature;
  model: string;
  servedModel?: string | null;
  status: AskStatus;
  calls: number;
  usage: TokenUsage;
  durationMs: number;
  error?: string | null;
}): Promise<void> {
  try {
    await db.insert(aiUsage).values({
      agencyId: opts.agencyId,
      clientId: opts.clientId,
      actor: opts.actor,
      feature: opts.feature,
      model: opts.model,
      servedModel: opts.servedModel ?? null,
      status: opts.status,
      counted: false,
      calls: opts.calls,
      inputTokens: opts.usage.inputTokens,
      outputTokens: opts.usage.outputTokens,
      cacheReadTokens: opts.usage.cacheReadTokens,
      cacheWriteTokens: opts.usage.cacheWriteTokens,
      costMicros: costMicros(opts.servedModel ?? opts.model, opts.usage),
      durationMs: opts.durationMs,
      error: opts.error ? opts.error.slice(0, 500) : null,
      finishedAt: new Date(),
    });
  } catch (err) {
    console.error("[ai] could not record usage:", err);
  }
}

export interface UsageSummary {
  answers: number;
  quickAnswers: number;
  notCounted: number;
  summaries: number;
  costMicros: number;
  /** Average cost of a full answer this month, in millionths of a dollar, or null with none yet. */
  avgFullAnswerMicros: number | null;
}

/** This month's AI use and cost for one agency — what the pilot is measuring. */
export async function monthUsageSummary(agencyId: string, now: Date = new Date()): Promise<UsageSummary> {
  const rows = await db
    .select({
      feature: aiUsage.feature,
      tier: aiUsage.tier,
      status: aiUsage.status,
      counted: aiUsage.counted,
      cost: aiUsage.costMicros,
    })
    .from(aiUsage)
    .where(
      and(
        eq(aiUsage.agencyId, agencyId),
        gte(aiUsage.createdAt, utcMonthStart(now)),
        lt(aiUsage.createdAt, utcNextMonthStart(now)),
      ),
    );

  let answers = 0;
  let quickAnswers = 0;
  let notCounted = 0;
  let summaries = 0;
  let cost = 0;
  let fullCost = 0;
  for (const r of rows) {
    cost += Number(r.cost ?? 0);
    if (r.feature === "summary") {
      summaries++;
      continue;
    }
    if (r.counted) {
      answers++;
      fullCost += Number(r.cost ?? 0);
    } else if (r.tier === "quick" && r.status === "answered") {
      quickAnswers++;
    } else if (r.status !== "started") {
      notCounted++;
    }
  }
  return {
    answers,
    quickAnswers,
    notCounted,
    summaries,
    costMicros: cost,
    avgFullAnswerMicros: answers > 0 ? Math.round(fullCost / answers) : null,
  };
}
