/**
 * Verispend billing: every read and write of `agency_billing` and
 * `stripe_events`, and the client counts the plans are priced on.
 *
 * 🔴 The only module, besides sign-up, that writes `agency_billing`.
 *
 * A row is what puts an agency on the self-serve plans: sign-up inserts it
 * (`src/app/api/auth/signup/route.ts`), and NOTHING here inserts one. Reflexion,
 * Growth Guild and every agency that existed before Verispend have no row, so
 * every gate reads them as exempt. `isolation.test.ts` fails if any other file
 * inserts into the table.
 *
 * Stripe is the record for money; the row is the record for access, kept in
 * step by the webhook and the daily sync (`sync.ts`), which write through
 * `updateAgencyBilling` here.
 *
 * Every compare-and-set below is ONE statement, so two racing callers (the
 * webhook and the return page, or a double click) cannot both win.
 *
 * No Stripe calls and no "server-only": the database only.
 */
import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { agencyBilling, clients, stripeEvents, type AgencyBillingRow } from "@/db/schema";

export type { AgencyBillingRow } from "@/db/schema";

/** Anything but the key and the two timestamps the store keeps itself. */
export type AgencyBillingPatch = Partial<Omit<AgencyBillingRow, "agencyId" | "createdAt" | "updatedAt">>;

/** Statuses with a subscription worth keeping in step (quantity, card, status). */
const SYNCABLE_STATUSES = ["trialing", "active", "past_due", "unpaid", "paused"];

/**
 * Statuses a trial can start from: no plan yet, or a Checkout that never
 * completed (`effectiveStatus` reads `incomplete_expired` as `needs_plan` too).
 */
const PLANLESS_STATUSES = ["needs_plan", "incomplete_expired"];

/** What `claimSetupFee` stores while one caller makes the waived setup-fee item. */
const SETUP_FEE_PENDING = "pending";

/** Postgres refuses a malformed uuid outright; a non-uuid can't own a row anyway. */
function isUuid(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

/* ------------------------------------------------------------------ *
 * agency_billing
 * ------------------------------------------------------------------ */

/**
 * The agency's row, or null when it has none.
 *
 * 🔴 Never throws: a database error reads as "no row" (and is logged), which
 * every gate reads as exempt. That is fail-open on purpose — a Verispend fault
 * must never lock Reflexion or Growth Guild out of their own dashboards.
 */
export async function getAgencyBilling(agencyId: string): Promise<AgencyBillingRow | null> {
  // The shared-password bootstrap session has agencyId "", which Postgres
  // would refuse as a uuid: answered here rather than logged on every request.
  if (!isUuid(agencyId)) return null;
  try {
    const [row] = await db.select().from(agencyBilling).where(eq(agencyBilling.agencyId, agencyId)).limit(1);
    return row ?? null;
  } catch (err) {
    console.error("[verispend] reading agency_billing failed:", err);
    return null;
  }
}

/** The row holding this Stripe customer. Throws on a database error, so the webhook answers 500 and Stripe retries. */
export async function getAgencyBillingByCustomer(customerId: string): Promise<AgencyBillingRow | null> {
  if (!customerId) return null;
  const [row] = await db
    .select()
    .from(agencyBilling)
    .where(eq(agencyBilling.stripeCustomerId, customerId))
    .limit(1);
  return row ?? null;
}

/**
 * Writes the given fields and `updated_at = now()`. Returns the row as it now
 * is, or null when the agency has none (nothing is created). Throws on error.
 */
export async function updateAgencyBilling(
  agencyId: string,
  patch: AgencyBillingPatch,
): Promise<AgencyBillingRow | null> {
  if (!isUuid(agencyId)) return null;
  // The type already forbids these; a whole row passed as a patch would still
  // carry them at runtime, and the key and created_at must never move.
  const fields: Record<string, unknown> = { ...patch };
  delete fields.agencyId;
  delete fields.createdAt;
  delete fields.updatedAt;
  const [row] = await db
    .update(agencyBilling)
    .set({ ...(fields as AgencyBillingPatch), updatedAt: sql`now()` })
    .where(eq(agencyBilling.agencyId, agencyId))
    .returning();
  return row ?? null;
}

/**
 * Stores the agency's Stripe customer — unless it already has one in this
 * mode, in which case that one wins. Returns the customer the row holds
 * afterwards, which is the one to use.
 *
 * Two callers that each created a customer (the creation is idempotent per
 * agency and mode, so normally they got the same one) both learn the single
 * stored winner.
 *
 * A customer stored from the OTHER mode (test-mode leftovers after the switch
 * to live keys) is replaced, and everything that hung off it goes with it
 * (`resetStripeLinks`): its subscription, card and plan belong to the other
 * mode and would otherwise be read as this one's.
 *
 * Throws when the agency has no row, and on a database error.
 */
export async function setCustomerIfUnset(agencyId: string, customerId: string, livemode: boolean): Promise<string> {
  if (!isUuid(agencyId)) throw new Error(`Not an agency id: ${JSON.stringify(agencyId)}`);
  if (!customerId) throw new Error("No Stripe customer id to store");

  // Only a row that is still in the other mode; a no-op for every other row.
  await resetStripeLinks(agencyId, !livemode);

  for (let attempt = 0; attempt < 3; attempt++) {
    const won = await db
      .update(agencyBilling)
      .set({ stripeCustomerId: customerId, livemode, updatedAt: sql`now()` })
      .where(
        and(
          eq(agencyBilling.agencyId, agencyId),
          or(isNull(agencyBilling.stripeCustomerId), sql`${agencyBilling.livemode} IS DISTINCT FROM ${livemode}`),
        ),
      )
      .returning({ customerId: agencyBilling.stripeCustomerId });
    if (won.length > 0) return customerId;

    // Somebody else's customer is stored: read it in a NEW statement, so its
    // commit is visible (one statement would read its own, older snapshot).
    const [row] = await db
      .select({ customerId: agencyBilling.stripeCustomerId, livemode: agencyBilling.livemode })
      .from(agencyBilling)
      .where(eq(agencyBilling.agencyId, agencyId))
      .limit(1);
    if (!row) throw new Error(`Agency ${agencyId} has no agency_billing row`);
    if (row.customerId && row.livemode === livemode) return row.customerId;
    // Cleared between the two statements (a reset): try again.
  }
  throw new Error(`Could not store a Stripe customer for agency ${agencyId}`);
}

/**
 * Forgets everything Stripe-side: customer, subscription, price, plan, card,
 * trial, setup fee, checkout session; status back to 'needs_plan' and
 * livemode NULL. For the switch between test and live keys, where the stored
 * ids belong to the other mode. The trial is offered again in the new mode.
 *
 * Keeps the row itself, its owner and `created_at`.
 *
 * With `onlyIfLivemode`, it resets only a row still stored in that mode — the
 * race-safe form for "reset if stale": a second caller that already reset it
 * and started over in the new mode is left alone.
 */
export async function resetStripeLinks(agencyId: string, onlyIfLivemode?: boolean): Promise<void> {
  if (!isUuid(agencyId)) return;
  await db
    .update(agencyBilling)
    .set({
      status: "needs_plan",
      plan: null,
      livemode: null,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      stripePriceId: null,
      unitAmount: null,
      quantity: null,
      planStartedAt: null,
      trialStartedAt: null,
      trialEnd: null,
      currentPeriodEnd: null,
      cancelAt: null,
      cardBrand: null,
      cardLast4: null,
      cardExpMonth: null,
      cardExpYear: null,
      setupFeeItemId: null,
      lastCheckoutSessionId: null,
      stripeSyncedAt: null,
      updatedAt: sql`now()`,
    })
    .where(
      onlyIfLivemode === undefined
        ? eq(agencyBilling.agencyId, agencyId)
        : and(eq(agencyBilling.agencyId, agencyId), eq(agencyBilling.livemode, onlyIfLivemode)),
    );
}

/**
 * Claims the agency's one free trial: `trial_started_at = now()` where it is
 * still NULL and no plan has started. True for the single caller that won.
 *
 * Release it with `releaseTrial` when Stripe then fails, so the agency can
 * try again. A row from the other mode keeps the other mode's
 * `trial_started_at` — reset it first (`resetStripeLinks`), or this says no.
 */
export async function claimTrial(agencyId: string): Promise<boolean> {
  if (!isUuid(agencyId)) return false;
  const won = await db
    .update(agencyBilling)
    .set({ trialStartedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(agencyBilling.agencyId, agencyId),
        isNull(agencyBilling.trialStartedAt),
        inArray(agencyBilling.status, PLANLESS_STATUSES),
      ),
    )
    .returning({ agencyId: agencyBilling.agencyId });
  return won.length > 0;
}

/**
 * Gives the trial back after a failed start. Only while no plan has started:
 * once the row is trialing, a later failure (the setup-fee line, say) must not
 * hand out a second trial.
 */
export async function releaseTrial(agencyId: string): Promise<void> {
  if (!isUuid(agencyId)) return;
  await db
    .update(agencyBilling)
    .set({ trialStartedAt: null, updatedAt: sql`now()` })
    .where(and(eq(agencyBilling.agencyId, agencyId), inArray(agencyBilling.status, PLANLESS_STATUSES)));
}

/**
 * Claims making the waived setup-fee item: `setup_fee_item_id = 'pending'`
 * where it is NULL. True for the single caller that won — the webhook and the
 * return page both try, and exactly one makes the item.
 */
export async function claimSetupFee(agencyId: string): Promise<boolean> {
  if (!isUuid(agencyId)) return false;
  const won = await db
    .update(agencyBilling)
    .set({ setupFeeItemId: SETUP_FEE_PENDING, updatedAt: sql`now()` })
    .where(and(eq(agencyBilling.agencyId, agencyId), isNull(agencyBilling.setupFeeItemId)))
    .returning({ agencyId: agencyBilling.agencyId });
  return won.length > 0;
}

/**
 * Records the setup-fee item made under the claim. `null` gives the claim back
 * after a failure so a later caller can try — and clears only a 'pending'
 * claim, never an item that was actually made.
 */
export async function setSetupFeeItem(agencyId: string, itemId: string | null): Promise<void> {
  if (!isUuid(agencyId)) return;
  await db
    .update(agencyBilling)
    .set({ setupFeeItemId: itemId, updatedAt: sql`now()` })
    .where(
      itemId === null
        ? and(eq(agencyBilling.agencyId, agencyId), eq(agencyBilling.setupFeeItemId, SETUP_FEE_PENDING))
        : eq(agencyBilling.agencyId, agencyId),
    );
}

/**
 * Rows the daily sync keeps in step: a subscription stored in THIS mode, with a
 * status that still bills or can resume. A test-mode row is never handed to
 * the live sync, nor the other way round.
 */
export async function listSyncableBillings(livemode: boolean): Promise<AgencyBillingRow[]> {
  return db
    .select()
    .from(agencyBilling)
    .where(
      and(
        eq(agencyBilling.livemode, livemode),
        isNotNull(agencyBilling.stripeSubscriptionId),
        inArray(agencyBilling.status, SYNCABLE_STATUSES),
      ),
    )
    .orderBy(agencyBilling.createdAt, agencyBilling.agencyId);
}

/* ------------------------------------------------------------------ *
 * Client accounts — what the plans are priced on
 * ------------------------------------------------------------------ */

/**
 * Billable client accounts per agency: every client that is not archived.
 * Paused ones count; archived ones don't. An agency with none is absent,
 * which reads as 0.
 *
 * 🔴 The Verispend rule only. Reflexion's billing counts ACTIVE clients
 * (`activeClientCounts` in its own module) and is not touched by this.
 */
export async function billableClientCounts(agencyIds: string[]): Promise<Map<string, number>> {
  const ids = [...new Set(agencyIds.filter(isUuid))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ agencyId: clients.agencyId, n: sql<number>`count(*)::int` })
    .from(clients)
    .where(and(inArray(clients.agencyId, ids), ne(clients.status, "archived")))
    .groupBy(clients.agencyId);
  return new Map(rows.map((r) => [r.agencyId, Number(r.n)]));
}

export async function billableClientCount(agencyId: string): Promise<number> {
  return (await billableClientCounts([agencyId])).get(agencyId) ?? 0;
}

/** The billable clients, newest first (for "What you're billed for"), and how many there are in all. */
export async function listBillableClients(
  agencyId: string,
  limit: number,
): Promise<{ total: number; rows: Array<{ id: string; name: string; createdAt: Date }> }> {
  if (!isUuid(agencyId)) return { total: 0, rows: [] };
  const take = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  const billable = and(eq(clients.agencyId, agencyId), ne(clients.status, "archived"));
  const [rows, [counted]] = await Promise.all([
    take > 0
      ? db
          .select({ id: clients.id, name: clients.name, createdAt: clients.createdAt })
          .from(clients)
          .where(billable)
          .orderBy(desc(clients.createdAt), desc(clients.id))
          .limit(take)
      : Promise.resolve([]),
    db.select({ n: sql<number>`count(*)::int` }).from(clients).where(billable),
  ]);
  return { total: Number(counted?.n ?? 0), rows };
}

/* ------------------------------------------------------------------ *
 * stripe_events — each webhook event handled once
 * ------------------------------------------------------------------ */

/**
 * Claims a Stripe event for processing, in one statement:
 *
 *   INSERT … ON CONFLICT (event_id) DO UPDATE SET attempts = attempts + 1, received_at = now()
 *     WHERE status = 'processing' AND received_at < now() - interval '5 minutes'
 *   RETURNING event_id
 *
 * A row back = "claimed": a new event, or an attempt that crashed mid-way more
 * than 5 minutes ago (Stripe's retry takes it over). No row = "duplicate": done
 * already, or another delivery is working on it right now.
 */
export async function claimStripeEvent(e: { id: string; type: string; livemode: boolean }): Promise<"claimed" | "duplicate"> {
  const rows = await db
    .insert(stripeEvents)
    .values({ eventId: e.id, type: e.type, livemode: e.livemode })
    .onConflictDoUpdate({
      target: stripeEvents.eventId,
      set: { attempts: sql`${stripeEvents.attempts} + 1`, receivedAt: sql`now()` },
      setWhere: sql`${stripeEvents.status} = 'processing' AND ${stripeEvents.receivedAt} < now() - interval '5 minutes'`,
    })
    .returning({ eventId: stripeEvents.eventId });
  return rows.length > 0 ? "claimed" : "duplicate";
}

/** Marks a claimed event handled. `agencyId` is for diagnosis only. */
export async function finishStripeEvent(id: string, agencyId: string | null): Promise<void> {
  await db
    .update(stripeEvents)
    .set({ status: "done", processedAt: sql`now()`, agencyId: isUuid(agencyId) ? agencyId : null })
    .where(eq(stripeEvents.eventId, id));
}

/** Gives a failed claim back (deletes it), so Stripe's retry can claim it. Never a handled one. */
export async function releaseStripeEvent(id: string): Promise<void> {
  await db
    .delete(stripeEvents)
    .where(and(eq(stripeEvents.eventId, id), eq(stripeEvents.status, "processing")));
}

/**
 * Deletes events received more than `olderThanDays` days ago; returns how many.
 * Stripe stops retrying an event after 3 days, so anything older can no longer
 * arrive again. At least 1 day, so a slip can't clear live claims.
 */
export async function pruneStripeEvents(olderThanDays: number): Promise<number> {
  if (!Number.isFinite(olderThanDays) || olderThanDays < 1) {
    throw new RangeError(`pruneStripeEvents needs at least 1 day, got ${olderThanDays}`);
  }
  const days = Math.floor(olderThanDays);
  const gone = await db
    .delete(stripeEvents)
    .where(sql`${stripeEvents.receivedAt} < now() - make_interval(days => ${days}::int)`)
    .returning({ eventId: stripeEvents.eventId });
  return gone.length;
}
