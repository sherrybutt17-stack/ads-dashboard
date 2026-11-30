/**
 * Verispend billing: who has to choose a plan, who is paused, who may add a
 * client. Database and configuration only — no Stripe calls, so a gate costs
 * one primary-key read and never waits on Stripe.
 *
 * ── Exempt unless all three hold ─────────────────────────────────────
 *
 *   1. the session is an `agency` login (never a client, never the platform
 *      team — Growth Guild's own agency has no row anyway);
 *   2. Verispend is switched on (`VERISPEND_STRIPE_SECRET_KEY` is set);
 *   3. the agency has an `agency_billing` row — which only sign-up writes, so
 *      Reflexion, Growth Guild and every agency from before have none.
 *
 * 🔴 Fail-open, on purpose: nothing here throws, and a database error reads as
 * exempt. A Verispend fault must never lock an existing agency out.
 */
import { cache } from "react";
import type { SessionPayload } from "@/lib/session";
import { verispendMode, type VerispendMode } from "./config";
import { TRIAL, isBillingStatus, type BillingStatus } from "./verispend-shared";
import { billableClientCount, getAgencyBilling, type AgencyBillingRow } from "./store";

export type BillingGate =
  | { kind: "exempt" }
  | { kind: "needs_plan"; row: AgencyBillingRow; trialAvailable: boolean }
  | { kind: "ok"; row: AgencyBillingRow; status: BillingStatus }
  | { kind: "blocked"; row: AgencyBillingRow; status: "paused" | "canceled" };

/** What `clientCreationRefusal` answers, word for word. */
export const CLIENT_CREATION_REFUSALS = {
  needsPlan: "Choose a plan first: open Billing to start your free trial or buy a plan.",
  paused: "Your dashboards are paused. Add a card on the Billing page to add clients again.",
  canceled: "Your plan has ended. Choose a plan on the Billing page to add clients again.",
  trialCap: `Free trials cover up to ${TRIAL.maxClientAccounts} client accounts. To add more, contact us from Support.`,
} as const;

/** The row's ids belong to the other Stripe mode (test-mode leftovers after the switch to live keys). */
function inOtherMode(row: AgencyBillingRow, mode: VerispendMode): boolean {
  return row.livemode !== null && row.livemode !== (mode === "live");
}

/**
 * The status the app acts on.
 *
 *   - a row from the other mode → 'needs_plan' (its plan is in the other mode,
 *     so the agency chooses again, trial included);
 *   - 'incomplete_expired' → 'needs_plan' (a Checkout that never completed);
 *   - a value this code doesn't know → 'incomplete' ("Confirming"), never a
 *     lockout.
 */
export function effectiveStatus(row: AgencyBillingRow, mode: VerispendMode): BillingStatus {
  if (inOtherMode(row, mode)) return "needs_plan";
  if (row.status === "incomplete_expired") return "needs_plan";
  return isBillingStatus(row.status) ? row.status : "incomplete";
}

/** Pure. No row, or Verispend off (no mode) → exempt. */
export function gateFor(row: AgencyBillingRow | null, mode: VerispendMode | null): BillingGate {
  if (!row || !mode) return { kind: "exempt" };
  const status = effectiveStatus(row, mode);
  if (status === "needs_plan") {
    return { kind: "needs_plan", row, trialAvailable: row.trialStartedAt === null || inOtherMode(row, mode) };
  }
  if (status === "paused" || status === "canceled") return { kind: "blocked", row, status };
  return { kind: "ok", row, status };
}

/** The agency a session would be gated as, or null for every session that is exempt by role. */
function gatedAgency(session: SessionPayload | null): string | null {
  return session?.role === "agency" && session.agencyId ? session.agencyId : null;
}

async function gateForAgency(agencyId: string, mode: VerispendMode): Promise<BillingGate> {
  try {
    // getAgencyBilling never throws; this catch is for anything unforeseen.
    return gateFor(await getAgencyBilling(agencyId), mode);
  } catch (err) {
    console.error("[verispend] billing gate failed, reading as exempt:", err);
    return { kind: "exempt" };
  }
}

/*
 * Keyed on the agency id and mode, both strings, so the page and AgencyShell
 * share one read per request even when they hold different session objects.
 * Outside a React server render (route handlers, tests) it simply runs.
 */
const gateForAgencyOncePerRequest = cache(gateForAgency);

/**
 * The gate for a signed-in session. `role !== "agency"` → exempt, with no
 * database read. Never throws.
 *
 * Cached for the request: a second call after a write in the same request (an
 * applied Checkout, say) returns the first answer. Use `readBillingGate` to
 * re-read after a write.
 */
export const billingGateForSession = async (session: SessionPayload | null): Promise<BillingGate> => {
  const agencyId = gatedAgency(session);
  const mode = verispendMode();
  if (!agencyId || !mode) return { kind: "exempt" };
  return gateForAgencyOncePerRequest(agencyId, mode);
};

/** `billingGateForSession` without the per-request cache: the row as it is now. Never throws. */
export async function readBillingGate(session: SessionPayload | null): Promise<BillingGate> {
  const agencyId = gatedAgency(session);
  const mode = verispendMode();
  if (!agencyId || !mode) return { kind: "exempt" };
  return gateForAgency(agencyId, mode);
}

/**
 * The refusal `POST /api/clients` and un-archiving give, or null to go ahead.
 *
 * Exempt agencies (no row, or Verispend off) cost one primary-key read — none
 * at all with Verispend off — and are never refused. Paused clients count
 * toward the trial cap; archived ones don't (`billableClientCount`).
 *
 * Never throws: an error answers null. Refusing an existing agency's new
 * client because of a Verispend fault would be the worse failure.
 */
export async function clientCreationRefusal(
  agencyId: string,
  adding = 1,
): Promise<{ status: 403; error: string } | null> {
  try {
    const mode = verispendMode();
    if (!mode) return null;
    const gate = gateFor(await getAgencyBilling(agencyId), mode);
    switch (gate.kind) {
      case "exempt":
        return null;
      case "needs_plan":
        return { status: 403, error: CLIENT_CREATION_REFUSALS.needsPlan };
      case "blocked":
        return {
          status: 403,
          error: gate.status === "paused" ? CLIENT_CREATION_REFUSALS.paused : CLIENT_CREATION_REFUSALS.canceled,
        };
      case "ok": {
        // Only the trial is capped; a paid plan is billed per account instead.
        if (gate.status !== "trialing") return null;
        const more = Math.max(0, Math.floor(Number(adding) || 0));
        const have = await billableClientCount(agencyId);
        return have + more > TRIAL.maxClientAccounts ? { status: 403, error: CLIENT_CREATION_REFUSALS.trialCap } : null;
      }
    }
  } catch (err) {
    console.error("[verispend] client creation check failed, allowing it:", err);
    return null;
  }
}
