import {
  ANSWERS_PER_CLIENT_ACCOUNT,
  DAILY_ASKS_PER_CLIENT,
  MAX_ANSWERS_PER_CLIENT,
  type AskTier,
} from "./shared";

/**
 * Who gets a full answer, who gets a quick one, and when Ask stops for the day.
 *
 * Pure: the counts arrive from the ledger (`ledger.ts`), already taken under
 * the agency's lock.
 *
 * ── The rules, as agreed ───────────────────────────────────────────────
 *
 *   · 100 full answers per client account a month, pooled across the agency.
 *   · At most 300 of them for any one client, so one busy client cannot use
 *     the whole agency's month.
 *   · Past either line, QUICK answers (a smaller model, shorter replies) —
 *     never a stop, and never a charge. Nothing here bills anyone.
 *   · 40 questions per client per day, whatever happened to them. A failed,
 *     refused or "can't answer" reply uses none of the month's answers, but it
 *     still cost a call, so it counts here — unless it failed before any call
 *     was made (a bad key, an outage): that cost nothing and counts nowhere.
 *     This is the only hard stop.
 *
 * Months and days are UTC calendar months and days, the boundaries Stripe
 * bills on, so "resets on the 1st" means the same instant for every client.
 */

export interface AskCounts {
  /** Full answers the agency has used this month (including ones in flight). */
  agencyAnswers: number;
  /** Full answers this client has used this month (including ones in flight). */
  clientAnswers: number;
  /** Questions about this client today, of every outcome but a failure that made no call. */
  clientToday: number;
  /** Client accounts the pool is sized on. */
  clientAccounts: number;
}

export type AskTierDecision =
  | { ok: true; tier: AskTier; reason: "pool" | "agency_pool_used" | "client_cap_reached" }
  | { ok: false; reason: "daily_limit" };

/** The agency's full answers for the month. Never zero, so a pilot with one client still works. */
export function poolSize(clientAccounts: number): number {
  return ANSWERS_PER_CLIENT_ACCOUNT * Math.max(1, Math.floor(clientAccounts));
}

export function decideTier(counts: AskCounts): AskTierDecision {
  if (counts.clientToday >= DAILY_ASKS_PER_CLIENT) return { ok: false, reason: "daily_limit" };
  if (counts.clientAnswers >= MAX_ANSWERS_PER_CLIENT) {
    return { ok: true, tier: "quick", reason: "client_cap_reached" };
  }
  if (counts.agencyAnswers >= poolSize(counts.clientAccounts)) {
    return { ok: true, tier: "quick", reason: "agency_pool_used" };
  }
  return { ok: true, tier: "full", reason: "pool" };
}

/** 00:00 UTC on the 1st of the month `now` falls in. */
export function utcMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** 00:00 UTC on the 1st of the next month — when the pool starts again. */
export function utcNextMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/** 00:00 UTC today. */
export function utcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** 00:00 UTC tomorrow — when the daily limit starts again. */
export function utcNextDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}
