/**
 * Verispend billing: what the three agency billing routes do — start a free
 * trial, open a buy-now Checkout, open Stripe's billing portal.
 *
 * Each refuses (BillingFlowError, with the status the route answers) before
 * any Stripe call when the agency's state does not allow it, and each works
 * only on the agency's own `agency_billing` row and the Stripe objects stored
 * in it.
 */
import { NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { agencies, users } from "@/db/schema";
import * as audit from "@/lib/audit";
import { appBaseUrl } from "@/lib/app-url";
import { StripeApiError } from "@/lib/stripe/client";
import { VerispendNotConfigured, verispendMode, type VerispendMode } from "./config";
import type { VerispendPlanId } from "./verispend-shared";
import {
  billableClientCount,
  claimTrial,
  releaseTrial,
  resetStripeLinks,
  setCustomerIfUnset,
  updateAgencyBilling,
  type AgencyBillingRow,
} from "./store";
import { effectiveStatus } from "./access";
import {
  createBuyNowCheckout,
  createCustomer,
  createPortalSession,
  createTrialSubscription,
  type PortalFlow,
} from "./billing-ops";
import { loadCatalog, type VerispendCatalog } from "./catalog";
import {
  LIVE_PLAN_STATUSES,
  addSetupFeeOnce,
  isUuid,
  patchFromSubscription,
  readAgencyBillingStrict,
  rowInMode,
} from "./sync";

export class BillingFlowError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BillingFlowError";
  }
}

/** Where the request came from, for the audit log. Optional: the flows work without it. */
export interface FlowAuditContext {
  ip: string | null;
  userAgent: string | null;
}

/** What the agency sees when Stripe fails mid-flow. Nothing it typed is echoed; the detail goes to the log. */
export const STRIPE_DOWN = "Stripe didn't answer. Nothing was set up — try again in a minute.";

/**
 * The response a billing route gives for a failed flow: a refusal at its own
 * status, 501 when Verispend is off, and 502 with a fixed message for anything
 * from Stripe (or anything unforeseen). Stripe's own message can echo request
 * data, so only its status, type and code reach the log.
 */
export function billingFlowFailure(err: unknown, what: string, message = STRIPE_DOWN): NextResponse {
  if (err instanceof BillingFlowError) return NextResponse.json({ error: err.message }, { status: err.status });
  if (err instanceof VerispendNotConfigured) {
    return NextResponse.json({ error: "Billing isn't switched on yet." }, { status: 501 });
  }
  if (err instanceof StripeApiError) {
    console.error(`[verispend] ${what}: Stripe answered ${err.status} (${err.type ?? "?"}/${err.code ?? "?"})`);
  } else {
    console.error(`[verispend] ${what} failed:`, err);
  }
  return NextResponse.json({ error: message }, { status: 502 });
}

const NOT_SET_UP = "Billing isn't set up for this agency.";
const HAS_PLAN = "You already have a plan.";
const HAS_PLAN_CHECKOUT = "You already have a plan. Use Manage billing to change it.";
const TRIAL_USED = "Your free trial has already been used. Choose Buy now.";
const TRIAL_NEW_ONLY = "The free trial is for new plans. Choose Buy now.";
const NO_PLAN = "Choose a plan first.";
const NO_ADDRESS = "The app's address isn't configured.";

/** A plan that is live or waiting on Stripe: neither a trial nor a second Checkout may start. */
const HOLDS_A_PLAN: ReadonlySet<string> = new Set([...LIVE_PLAN_STATUSES, "incomplete"]);

/** Statuses whose plan the portal's "change plan" flow can change. */
const CHANGEABLE: ReadonlySet<string> = new Set(["trialing", "active", "past_due", "unpaid"]);

function requireMode(): VerispendMode {
  const mode = verispendMode();
  if (!mode) throw new VerispendNotConfigured();
  return mode;
}

async function requireRow(agencyId: string): Promise<AgencyBillingRow> {
  const row = await readAgencyBillingStrict(agencyId);
  if (!row) throw new BillingFlowError(404, NOT_SET_UP);
  return row;
}

/**
 * A row whose Stripe ids belong to the other mode (a test-mode agency after the
 * switch to live keys) starts again from "needs_plan" — its ids, card and
 * trial are cleared, so the trial is offered again in the new mode.
 */
async function inThisMode(row: AgencyBillingRow, mode: VerispendMode): Promise<AgencyBillingRow> {
  if (row.livemode === null || rowInMode(row, mode)) return row;
  // Only if still in that mode: a racing request that already reset it and started over is left alone.
  await resetStripeLinks(row.agencyId, row.livemode);
  return requireRow(row.agencyId);
}

/** The agency's name and the email Stripe sends receipts to: the owner's, else the caller's. */
async function customerDetails(
  row: AgencyBillingRow,
  userId: string,
): Promise<{ agencyName: string; email: string | null }> {
  const [agency] = await db
    .select({ name: agencies.name })
    .from(agencies)
    .where(eq(agencies.id, row.agencyId))
    .limit(1);
  const ids = [row.ownerUserId, userId].filter(isUuid);
  const found =
    ids.length === 0
      ? []
      : await db
          .select({ id: users.id, email: users.email })
          .from(users)
          .where(and(inArray(users.id, ids), eq(users.agencyId, row.agencyId)));
  const emailOf = (id: string | null) => found.find((u) => u.id === id)?.email ?? null;
  return { agencyName: agency?.name ?? "Agency", email: emailOf(row.ownerUserId) ?? emailOf(userId) };
}

/**
 * The agency's Stripe customer in this mode, made on first use. Two racing
 * calls make one customer: the create carries an idempotency key per agency
 * and mode, and `setCustomerIfUnset` keeps whichever was stored first.
 */
async function ensureCustomer(row: AgencyBillingRow, userId: string, mode: VerispendMode): Promise<string> {
  if (row.stripeCustomerId && rowInMode(row, mode)) return row.stripeCustomerId;
  const { agencyName, email } = await customerDetails(row, userId);
  const customer = await createCustomer({ agencyId: row.agencyId, agencyName, email });
  return setCustomerIfUnset(row.agencyId, customer.id, customer.livemode);
}

function baseUrl(): string {
  const base = appBaseUrl();
  if (!base) throw new BillingFlowError(500, NO_ADDRESS);
  return base;
}

/**
 * The 14-day free trial: no card, created through the Subscriptions API with
 * the first bill anchored to the 1st after the trial ends.
 *
 * Refused (409) when the agency already has a plan or its trial was used. The
 * trial is claimed in the database first, so a double click makes one trial;
 * any failure after the claim releases it, so the agency can simply try again.
 */
export async function startTrial(a: {
  agencyId: string;
  userId: string;
  plan: VerispendPlanId;
  ctx?: FlowAuditContext;
}): Promise<{ redirect: string }> {
  const mode = requireMode();
  const row = await inThisMode(await requireRow(a.agencyId), mode);
  const status = effectiveStatus(row, mode);
  if (HOLDS_A_PLAN.has(status)) throw new BillingFlowError(409, HAS_PLAN);
  if (row.trialStartedAt) throw new BillingFlowError(409, TRIAL_USED);
  // A plan that ended (canceled) never had a trial to give back: buying is the way on.
  if (status !== "needs_plan") throw new BillingFlowError(409, TRIAL_NEW_ONLY);
  if (!(await claimTrial(a.agencyId))) throw new BillingFlowError(409, TRIAL_USED);

  let customerId: string;
  let subscriptionId: string;
  let catalog: VerispendCatalog;
  try {
    catalog = await loadCatalog();
    customerId = await ensureCustomer(row, a.userId, mode);
    const accounts = await billableClientCount(a.agencyId);
    const sub = await createTrialSubscription({
      agencyId: a.agencyId,
      customerId,
      plan: catalog.plans[a.plan],
      accounts,
    });
    subscriptionId = sub.id;
    await updateAgencyBilling(a.agencyId, {
      ...patchFromSubscription(sub),
      plan: a.plan,
      stripeSubscriptionId: sub.id,
      planStartedAt: new Date(),
    });
  } catch (err) {
    await releaseTrial(a.agencyId).catch((e) =>
      console.error(`[verispend] could not release the trial claim for agency ${a.agencyId}:`, e),
    );
    throw err;
  }

  // The trial has started: nothing after this point may report it as failed.
  await addSetupFeeOnce(a.agencyId, customerId, subscriptionId, catalog).catch((err) =>
    console.error(`[verispend] setup-fee line for agency ${a.agencyId}'s trial:`, err),
  );
  void audit.record({
    action: "billing.trial_started",
    targetType: "agency",
    targetId: a.agencyId,
    agencyId: a.agencyId,
    metadata: { plan: a.plan },
    ...(a.ctx ?? {}),
  });
  return { redirect: "/billing?started=trial" };
}

/**
 * Buy now: a Stripe-hosted Checkout that saves the card and charges nothing
 * today; the first bill is on the next 1st. The session id is stored so the
 * plan page can finish the job if the browser never comes back.
 */
export async function startCheckout(a: {
  agencyId: string;
  userId: string;
  plan: VerispendPlanId;
  ctx?: FlowAuditContext;
}): Promise<{ url: string }> {
  const mode = requireMode();
  const row = await inThisMode(await requireRow(a.agencyId), mode);
  if (HOLDS_A_PLAN.has(effectiveStatus(row, mode))) throw new BillingFlowError(409, HAS_PLAN_CHECKOUT);
  const base = baseUrl();

  const catalog = await loadCatalog();
  const customerId = await ensureCustomer(row, a.userId, mode);
  const accounts = await billableClientCount(a.agencyId);
  const session = await createBuyNowCheckout({
    agencyId: a.agencyId,
    customerId,
    plan: catalog.plans[a.plan],
    accounts,
    successUrl: `${base}/billing?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${base}/billing/plan?canceled=1`,
    setupFee: catalog.setupFee,
  });
  if (!session.url) throw new Error(`Checkout session ${session.id} came back without a URL`);
  await updateAgencyBilling(a.agencyId, { lastCheckoutSessionId: session.id });

  void audit.record({
    action: "billing.checkout_started",
    targetType: "agency",
    targetId: a.agencyId,
    agencyId: a.agencyId,
    metadata: { plan: a.plan },
    ...(a.ctx ?? {}),
  });
  return { url: session.url };
}

/**
 * Stripe's billing portal, optionally straight into one flow: adding a card
 * (`payment_method_update`) or changing plan (`subscription_update`).
 */
export async function openPortal(a: {
  agencyId: string;
  flow?: PortalFlow;
  ctx?: FlowAuditContext;
}): Promise<{ url: string }> {
  const mode = requireMode();
  const row = await requireRow(a.agencyId);
  if (!row.stripeCustomerId || !rowInMode(row, mode)) throw new BillingFlowError(409, NO_PLAN);
  if (
    a.flow === "subscription_update" &&
    (!row.stripeSubscriptionId || !CHANGEABLE.has(effectiveStatus(row, mode)))
  ) {
    throw new BillingFlowError(409, NO_PLAN);
  }
  const base = baseUrl();

  const catalog = await loadCatalog();
  const { url } = await createPortalSession({
    customerId: row.stripeCustomerId,
    configurationId: catalog.portalConfigurationId,
    returnUrl: `${base}/billing`,
    flow: a.flow,
    subscriptionId: row.stripeSubscriptionId ?? undefined,
  });

  void audit.record({
    action: "billing.portal_opened",
    targetType: "agency",
    targetId: a.agencyId,
    agencyId: a.agencyId,
    metadata: { flow: a.flow ?? null },
    ...(a.ctx ?? {}),
  });
  return { url };
}
