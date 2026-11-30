/**
 * Verispend billing: keeping an agency's `agency_billing` row, and its Stripe
 * quantity, in step with Stripe.
 *
 * This is the ONE place a row is rewritten from Stripe. The webhook, the
 * Billing page, the return from Checkout and the daily job all come here, and
 * all of them re-read the subscription from Stripe rather than trusting what
 * they were handed — so the order events arrive in never matters.
 *
 * 🔴 Only Stripe objects whose ids are stored in `agency_billing` are read or
 * written, and before any write the subscription's
 * `metadata.verispend_agency_id` must name the row's agency. Nothing here lists
 * `/subscriptions`, so Reflexion's subscription (tagged with Reflexion's own
 * metadata key, billed by its own module with a different Stripe key) is
 * unreachable from this file.
 *
 * Quantity = the agency's non-archived client accounts (`billableClientCount`),
 * set with `proration_behavior=none`: a client added mid-month is first billed
 * on the next 1st, and nothing is ever charged between bills.
 */
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agencyBilling } from "@/db/schema";
import * as audit from "@/lib/audit";
import { StripeApiError } from "@/lib/stripe/client";
import { AGENCY_META, VerispendNotConfigured, planForProductId, verispendMode, type VerispendMode } from "./config";
import { MIN_BILLED_ACCOUNTS } from "./verispend-shared";
import {
  billableClientCount,
  claimSetupFee,
  getAgencyBilling,
  listSyncableBillings,
  setSetupFeeItem,
  updateAgencyBilling,
  type AgencyBillingPatch,
  type AgencyBillingRow,
} from "./store";
import {
  addWaivedSetupFee,
  cancelSubscriptionNow,
  cardFrom,
  ensureDefaultCard,
  getCheckoutSession,
  getSubscription,
  planItem,
  resumeSubscription,
  setItemQuantity,
} from "./billing-ops";
import { loadCatalog, type VerispendCatalog } from "./catalog";
import type { VsCheckoutSession, VsSubscription } from "./stripe";

export type QuantitySyncResult = {
  subscription: string;
  status: "updated" | "unchanged" | "failed" | "skipped";
  from?: number;
  to?: number;
  reason?: string;
};

/** A plan the agency still has: a second Checkout for it is a duplicate. */
export const LIVE_PLAN_STATUSES: ReadonlySet<string> = new Set([
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "paused",
]);

/** A subscription that is over: never cancelled again, never "your plan has started". */
const ENDED_STATUSES: ReadonlySet<string> = new Set(["canceled", "incomplete_expired"]);

/**
 * Whose quantity is kept in step. Not `paused`: a paused subscription creates
 * no invoices, so its quantity bills nothing, and it is set the moment the
 * subscription resumes (below). Leaving it out also keeps a Stripe refusal to
 * edit a paused subscription from failing the daily job every night.
 */
const QUANTITY_STATUSES: ReadonlySet<string> = new Set(["trialing", "active", "past_due", "unpaid"]);

/** How many agencies the daily job works on at once. Stripe allows far more; this is gentle. */
const SYNC_CONCURRENCY = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Postgres refuses a malformed uuid outright, which would fail the whole call. */
export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

/**
 * The agency's row, or null when it has none — and a THROW on a database error.
 *
 * `getAgencyBilling` (store) reads a database error as "no row", which is right
 * for the access gate (fail open: a Verispend fault never locks anyone out) and
 * wrong here. A webhook that read "no row" during a database blip would mark
 * Stripe's event handled and drop it; throwing instead answers 500, and Stripe
 * delivers it again. A read, so it does not break the rule that only the store
 * and sign-up WRITE this table.
 */
export async function readAgencyBillingStrict(agencyId: string): Promise<AgencyBillingRow | null> {
  if (!isUuid(agencyId)) return null;
  const [row] = await db.select().from(agencyBilling).where(eq(agencyBilling.agencyId, agencyId)).limit(1);
  return row ?? null;
}

function requireMode(): VerispendMode {
  const mode = verispendMode();
  if (!mode) throw new VerispendNotConfigured();
  return mode;
}

/** The row's Stripe ids belong to the key's mode (a test-mode row after the switch to live does not). */
export function rowInMode(row: AgencyBillingRow, mode: VerispendMode): boolean {
  return row.livemode !== null && row.livemode === (mode === "live");
}

const toDate = (sec: number | null | undefined): Date | null =>
  typeof sec === "number" && Number.isFinite(sec) ? new Date(sec * 1000) : null;

function productIdOf(product: unknown): string | null {
  if (typeof product === "string") return product;
  if (product && typeof product === "object" && typeof (product as { id?: unknown }).id === "string") {
    return (product as { id: string }).id;
  }
  return null;
}

/** Short, safe-to-log reason for a failed Stripe call. Never the message (it can echo request data). */
function reasonOf(err: unknown): string {
  if (err instanceof StripeApiError) return err.code ?? err.type ?? `stripe ${err.status}`;
  if (err instanceof VerispendNotConfigured) return "not configured";
  return "error";
}

/**
 * Everything the row stores about a subscription, read from it.
 *
 * Item fields are left as they are when the plan item cannot be found, rather
 * than blanked: a subscription without one is a fault to report, not a reason
 * to forget the price the agency was on.
 */
export function patchFromSubscription(sub: VsSubscription): AgencyBillingPatch {
  const patch: AgencyBillingPatch = {
    status: sub.status,
    livemode: sub.livemode,
    trialEnd: toDate(sub.trial_end),
    cancelAt: toDate(sub.cancel_at),
    stripeSyncedAt: new Date(),
  };
  const item = planItem(sub);
  if (item) {
    const plan = planForProductId(productIdOf(item.price.product));
    if (plan) patch.plan = plan;
    patch.stripePriceId = item.price.id;
    patch.unitAmount = item.price.unit_amount ?? null;
    patch.quantity = item.quantity ?? 0;
    patch.currentPeriodEnd = toDate(item.current_period_end);
  }
  /*
   * Brand, last 4 and expiry — nothing else about the card is ever stored. A
   * last4 that is not four digits would break the table's CHECK and fail the
   * webhook on every retry, so it is stored as no card instead.
   */
  const found = cardFrom(sub);
  const card = found && /^[0-9]{4}$/.test(found.last4) ? found : null;
  patch.cardBrand = card?.brand ?? null;
  patch.cardLast4 = card?.last4 ?? null;
  patch.cardExpMonth = card?.expMonth ?? null;
  patch.cardExpYear = card?.expYear ?? null;
  return patch;
}

/**
 * The row's own subscription, if it is really this agency's. Null (and a log
 * line) when the metadata names anyone else: nothing is then written.
 */
async function fetchOwnSubscription(row: AgencyBillingRow): Promise<VsSubscription | null> {
  if (!row.stripeSubscriptionId) return null;
  const sub = await getSubscription(row.stripeSubscriptionId);
  if (sub.metadata?.[AGENCY_META] !== row.agencyId) {
    console.error(
      `[verispend] refusing ${row.stripeSubscriptionId}: its ${AGENCY_META} does not name agency ${row.agencyId}`,
    );
    return null;
  }
  return sub;
}

/** Sets the plan item's quantity to the agency's non-archived accounts, when it differs. */
async function syncQuantityOf(agencyId: string, sub: VsSubscription): Promise<QuantitySyncResult> {
  if (!QUANTITY_STATUSES.has(sub.status)) {
    return { subscription: sub.id, status: "skipped", reason: `status ${sub.status}` };
  }
  const item = planItem(sub);
  if (!item) return { subscription: sub.id, status: "failed", reason: "no plan item" };
  const want = Math.max(MIN_BILLED_ACCOUNTS, await billableClientCount(agencyId));
  const have = item.quantity ?? 0;
  if (have === want) return { subscription: sub.id, status: "unchanged", to: want };
  // No idempotency key: see `setItemQuantity` (a key would replay a stale count).
  await setItemQuantity(item.id, want);
  await updateAgencyBilling(agencyId, { quantity: want });
  return { subscription: sub.id, status: "updated", from: have, to: want };
}

/**
 * The shared body of a refresh: read the subscription, resume it if it is
 * paused and a card is now on file, rewrite the row, optionally sync the
 * quantity. `quantity` is null when no quantity sync was asked for or possible.
 */
async function refreshRow(
  row: AgencyBillingRow,
  mode: VerispendMode,
  opts: { syncQuantity?: boolean },
): Promise<{ row: AgencyBillingRow; quantity: QuantitySyncResult | null }> {
  if (!row.stripeSubscriptionId || !rowInMode(row, mode)) return { row, quantity: null };

  let sub = await fetchOwnSubscription(row);
  if (!sub) {
    return {
      row,
      quantity: { subscription: row.stripeSubscriptionId, status: "failed", reason: "metadata mismatch" },
    };
  }

  /*
   * A trial that ended with no card is `paused` (trial_settings…=pause). Once a
   * card is on file it is resumed with the billing day kept on the 1st and no
   * proration, so nothing is charged for the paused time. A card attached
   * without being made the default is made it first (`ensureDefaultCard`).
   */
  let resumed = false;
  if (sub.status === "paused") {
    if (!cardFrom(sub)) {
      await ensureDefaultCard(sub);
      sub = (await fetchOwnSubscription(row)) ?? sub;
    }
    if (cardFrom(sub)) {
      try {
        await resumeSubscription(sub.id);
      } catch (err) {
        // Two deliveries racing (the card's event and the customer's): the
        // other one resumed it first. Anything else is a real failure.
        const now = await fetchOwnSubscription(row);
        if (!now || now.status === "paused") throw err;
      }
      resumed = true;
      // Re-read with the card expanded: the resume answer is not.
      sub = (await fetchOwnSubscription(row)) ?? sub;
    }
  }

  const patch = patchFromSubscription(sub);
  const updated = (await updateAgencyBilling(row.agencyId, patch)) ?? { ...row, ...patch };

  if (row.status !== updated.status) {
    void audit.record({
      action: "billing.status_changed",
      targetType: "agency",
      targetId: row.agencyId,
      agencyId: row.agencyId,
      metadata: { from: row.status, to: updated.status, plan: updated.plan, ...(resumed ? { resumed: true } : {}) },
    });
  }

  let quantity: QuantitySyncResult | null = null;
  if (opts.syncQuantity || resumed) {
    quantity = await syncQuantityOf(row.agencyId, sub);
    if (quantity.status === "updated") updated.quantity = quantity.to ?? updated.quantity;
  }
  return { row: updated, quantity };
}

/**
 * Re-reads the row's subscription from Stripe and rewrites the row: status,
 * plan, price, unit amount, quantity, trial end, period end, cancel_at, card,
 * livemode, synced-at. Resumes a paused subscription once a card is on file.
 * Audits `billing.status_changed` when the status moved.
 *
 * Returns the row (unchanged when there is no subscription in this mode, or
 * the subscription is not this agency's), or null when the agency has no row.
 * Throws on a Stripe or database error.
 */
export async function refreshAgencyFromStripe(
  agencyId: string,
  opts: { syncQuantity?: boolean } = {},
): Promise<AgencyBillingRow | null> {
  const row = await readAgencyBillingStrict(agencyId);
  if (!row) return null;
  const mode = verispendMode();
  if (!mode) return row;
  return (await refreshRow(row, mode, opts)).row;
}

/**
 * GETs the subscription, compares the plan item's quantity with the agency's
 * non-archived client accounts, and sets it only when different. Never throws.
 */
export async function syncAgencyQuantity(agencyId: string): Promise<QuantitySyncResult> {
  let row: AgencyBillingRow | null = null;
  try {
    row = await readAgencyBillingStrict(agencyId);
    return await syncRowQuantity(row);
  } catch (err) {
    console.error(`[verispend] quantity sync failed for agency ${agencyId}:`, err);
    return { subscription: row?.stripeSubscriptionId ?? "", status: "failed", reason: reasonOf(err) };
  }
}

async function syncRowQuantity(row: AgencyBillingRow | null): Promise<QuantitySyncResult> {
  if (!row?.stripeSubscriptionId) {
    return { subscription: "", status: "skipped", reason: "no subscription" };
  }
  const mode = verispendMode();
  if (!mode) return { subscription: row.stripeSubscriptionId, status: "skipped", reason: "not configured" };
  if (!rowInMode(row, mode)) {
    return { subscription: row.stripeSubscriptionId, status: "skipped", reason: "other mode" };
  }
  const sub = await fetchOwnSubscription(row);
  if (!sub) return { subscription: row.stripeSubscriptionId, status: "failed", reason: "metadata mismatch" };
  return syncQuantityOf(row.agencyId, sub);
}

/**
 * The daily safety net. Every agency with a subscription in this key's mode
 * (`listSyncableBillings`) is refreshed from Stripe and its quantity synced —
 * the refresh is free, it reads the subscription the quantity check needs
 * anyway, and it corrects a row whose webhook was lost. One agency's failure
 * never stops the rest. Throws only if the list itself cannot be read.
 */
export async function syncAllQuantities(): Promise<QuantitySyncResult[]> {
  const mode = verispendMode();
  if (!mode) return [];
  const rows = await listSyncableBillings(mode === "live");
  const results: QuantitySyncResult[] = new Array(rows.length);
  let next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const i = next++;
      const row = rows[i];
      try {
        const { quantity } = await refreshRow(row, mode, { syncQuantity: true });
        results[i] = quantity ?? {
          subscription: row.stripeSubscriptionId ?? "",
          status: "skipped",
          reason: "no subscription in this mode",
        };
      } catch (err) {
        console.error(`[verispend] daily sync failed for agency ${row.agencyId}:`, err);
        results[i] = { subscription: row.stripeSubscriptionId ?? "", status: "failed", reason: reasonOf(err) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, rows.length) }, worker));
  return results;
}

/**
 * For the clients routes' `after()`: a client was added, archived or brought
 * back. A no-op for an agency without a row (every agency that predates
 * Verispend) or without a subscription. Never throws.
 */
export async function onClientCountChanged(agencyId: string): Promise<void> {
  try {
    if (!verispendMode()) return;
    const row = await getAgencyBilling(agencyId);
    if (!row?.stripeSubscriptionId) return;
    const result = await syncRowQuantity(row);
    if (result.status === "failed") {
      console.error(`[verispend] quantity not synced for agency ${agencyId}: ${result.reason ?? "unknown"}`);
    }
  } catch (err) {
    console.error(`[verispend] quantity sync after a client change failed for agency ${agencyId}:`, err);
  }
}

/**
 * The waived setup fee, on the subscription's first invoice, exactly once.
 *
 * `claimSetupFee` lets one caller (the webhook or the return page) make the
 * item; the Stripe call carries `Idempotency-Key verispend-setup-fee-<sub>` as
 * well. A failure is logged and the claim released — the plan has started
 * either way, and the line it would add nets to $0.
 */
export async function addSetupFeeOnce(
  agencyId: string,
  customerId: string,
  subscriptionId: string,
  catalog: VerispendCatalog | null,
): Promise<void> {
  const fee = catalog?.setupFee;
  if (!fee) return;
  if (!(await claimSetupFee(agencyId))) return;
  try {
    const item = await addWaivedSetupFee({ customerId, subscriptionId, setupFee: fee });
    await setSetupFeeItem(agencyId, item.id);
  } catch (err) {
    console.error(`[verispend] waived setup fee not added for agency ${agencyId}:`, err);
    await setSetupFeeItem(agencyId, null).catch((e) =>
      console.error(`[verispend] could not release the setup-fee claim for agency ${agencyId}:`, e),
    );
  }
}

/**
 * The return page and `checkout.session.completed` share this, so either can
 * arrive first and both can arrive.
 *
 * "mismatch": the session is not this agency's (reference, metadata, mode or
 * customer disagree), does not exist, or is an old session whose subscription
 * has since ended. "not_complete": Stripe has not finished it yet. "applied":
 * the agency's plan is the session's (or, for a second Checkout tab, the one it
 * already had — the duplicate is cancelled).
 */
export async function applyCheckoutSession(
  agencyId: string,
  sessionId: string,
): Promise<"applied" | "not_complete" | "mismatch"> {
  const mode = requireMode();
  const row = await readAgencyBillingStrict(agencyId);
  if (!row) return "mismatch";

  let session: VsCheckoutSession;
  try {
    session = await getCheckoutSession(sessionId);
  } catch (err) {
    if (err instanceof StripeApiError && err.status === 404) return "mismatch";
    throw err;
  }
  if (
    session.client_reference_id !== agencyId ||
    session.metadata?.[AGENCY_META] !== agencyId ||
    session.livemode !== (mode === "live") ||
    session.mode !== "subscription"
  ) {
    return "mismatch";
  }
  if (session.status === "expired") {
    // Abandoned: it will never complete, so the plan page stops asking about it.
    await clearCheckoutSession(row, sessionId);
    return "mismatch";
  }
  if (session.status !== "complete" || !session.subscription || !session.customer) return "not_complete";
  // The customer was stored before Checkout opened (`startCheckout`); another one is not ours.
  if (row.stripeCustomerId && rowInMode(row, mode) && row.stripeCustomerId !== session.customer) {
    return "mismatch";
  }

  const sessionSubId = session.subscription;
  const fresh = row.stripeSubscriptionId !== sessionSubId;

  if (fresh && row.stripeSubscriptionId && rowInMode(row, mode)) {
    /*
     * The row already holds a different subscription. Two Checkout tabs opened
     * before either was paid, both paid: keep the first and cancel the second
     * — but only after Stripe confirms the first is still a live plan and the
     * second is really this agency's.
     */
    // Only "it no longer exists" lets it be replaced. Any other error retries
    // later: guessing wrong here would leave two subscriptions billing.
    const existing = await getSubscription(row.stripeSubscriptionId).catch((err) => {
      if (err instanceof StripeApiError && err.status === 404) return null;
      throw err;
    });
    if (existing && existing.metadata?.[AGENCY_META] === agencyId && LIVE_PLAN_STATUSES.has(existing.status)) {
      const dup = await getSubscription(sessionSubId);
      if (dup.metadata?.[AGENCY_META] === agencyId && !ENDED_STATUSES.has(dup.status)) {
        await cancelSubscriptionNow(dup.id);
        void audit.record({
          action: "billing.duplicate_canceled",
          targetType: "agency",
          targetId: agencyId,
          agencyId,
          metadata: { kept: existing.id, canceled: dup.id },
        });
      }
      await clearCheckoutSession(row, sessionId);
      return "applied";
    }
  }

  if (fresh) {
    await updateAgencyBilling(agencyId, {
      stripeCustomerId: session.customer,
      stripeSubscriptionId: sessionSubId,
      livemode: session.livemode,
      planStartedAt: new Date(),
    });
  }

  // Checkout saves the card but may not make it the default the 1st's invoice is charged to.
  const sub = await getSubscription(sessionSubId);
  if (sub.metadata?.[AGENCY_META] !== agencyId) return "mismatch";
  await ensureDefaultCard(sub);

  const refreshed = await refreshAgencyFromStripe(agencyId, { syncQuantity: true });
  // An old session whose subscription has since ended is not "your plan has started".
  const live = refreshed !== null && !ENDED_STATUSES.has(refreshed.status);

  if (live) {
    // Tried on every apply, not only the first: the claim makes it once, and a
    // failed first attempt (claim released) gets another go from the second caller.
    const catalog = await loadCatalog().catch((err) => {
      console.error("[verispend] catalog unavailable for the setup fee:", err);
      return null;
    });
    await addSetupFeeOnce(agencyId, session.customer, sessionSubId, catalog);
  }
  if (fresh && live) {
    void audit.record({
      action: "billing.plan_started",
      targetType: "agency",
      targetId: agencyId,
      agencyId,
      metadata: { mode: "buy", plan: refreshed?.plan ?? session.metadata?.verispend_plan ?? null },
    });
  }
  await clearCheckoutSession(refreshed ?? row, sessionId);

  return live ? "applied" : "mismatch";
}

/** Forget the stored session once applied, so the plan page never re-applies a finished one. */
async function clearCheckoutSession(row: AgencyBillingRow, sessionId: string): Promise<void> {
  if (row.lastCheckoutSessionId === sessionId) {
    await updateAgencyBilling(row.agencyId, { lastCheckoutSessionId: null });
  }
}
